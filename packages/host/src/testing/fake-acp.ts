// A fake Antigravity CLI (`agy`) or, started without `--gemini-dir`, a fake OpenCode for tests: an ACP agent over newline-delimited
// JSON-RPC on stdin and stdout.
// Usage: bun fake-acp.ts <state-dir> acp | --version. The state directory holds what it records and how a test scripts it:
//   calls.jsonl    every launch (argv, cwd, env), request (method, params), permission outcome and MCP tool result, each with a `type`
//   sessions/<id>  each session's model and effort, so a later launch can resume it
//   no-category    when it exists, the effort option comes without a category
//   script.json    what a prompt does (`cwd`: the folder a command names, the session's when left out), in this order (see `Script`): exit with `crash` on stderr, say `before`, ask to run `execute` (only recorded)
//                  or `shell` (really run in the working directory when allowed), as Antigravity
//                  ask to write `write` (really written when allowed), call the MCP tool `mcp` (a list: all at once; with `asks: false`
//                  without a permission request, as a CLI that never asks), reply `reply`
//                  (`echo: <message>` when left out) in two pieces `pauseMs` apart, end on `stopReason` (`end_turn`) or fail with `error`. `once` runs the script
//                  for one prompt only; `after` is a command an OpenCode wants once the turn has ended, `afterMcp` an MCP tool
//                  called then without asking. `requests` (OpenCode) are permission requests about one tool call, asked in turn until one is refused
// A rejected permission ends the turn with no text: with `end_turn`, as agy 1.6.3 and 1.6.5 do, or with `cancelled`, as OpenCode 2.7.0 does.
// OpenCode 2.7.0 also takes its permission rules from its configuration, announces a tool call before its input, asks twice
// about a command that names a path outside its folder, runs a message that starts with `/` as a command of its own, and reports what
// the session has cost.
// Models: fake-flash (low, high; high by default), fake-pro (low to xhigh; medium by default) and fake-orchestrator, which has no efforts.
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import { createInterface } from "node:readline";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";

const [dir = ".", ...args] = process.argv.slice(2);
if (args[0] === "--version") {
  console.log("1.6.5");
  process.exit(0);
}
mkdirSync(join(dir, "sessions"), { recursive: true });
const isOpenCode = !args.includes("--gemini-dir");
const config = JSON.parse(process.env.OPENCODE_CONFIG_CONTENT ?? "{}") as {
  permissions?: { action: string; effect: "allow" | "ask" | "deny" }[];
};
/** What OpenCode's rules say about an action: the last match wins, and without one it asks. */
const effectOf = (action: string) =>
  [...(config.permissions ?? [])]
    .reverse()
    .find((r) => new RegExp(`^${r.action.replaceAll("*", ".*")}$`).test(action))?.effect ?? "ask";
const COST = 0.25;
let cost = 0;

type McpCall = { server: string; tool: string; args?: Record<string, unknown>; asks?: false };
type Script = {
  crash?: string;
  shell?: string;
  cwd?: string;
  before?: string;
  pauseMs?: number;
  execute?: string;
  write?: { path: string; content: string };
  mcp?: McpCall | McpCall[];
  reply?: string;
  stopReason?: string;
  error?: string;
  once?: boolean;
  after?: string;
  afterMcp?: McpCall;
  requests?: { name: string; kind?: string; rawInput: object; locations?: { path: string }[] }[];
};
type Session = { model: string; effort: string | null; mode: string };
type McpEntry = { name: string; url?: string; headers?: { name: string; value: string }[] };

const MODELS: Record<string, { name: string; efforts: string[]; effort: string | null }> = {
  "fake-flash": { name: "Fake Flash", efforts: ["low", "high"], effort: "high" },
  "fake-pro": { name: "Fake Pro", efforts: ["low", "medium", "high", "xhigh"], effort: "medium" },
  "fake-orchestrator": { name: "Fake Orchestrator", efforts: [], effort: null },
};

/** What every turn reports it used. */
const USAGE = {
  inputTokens: 10,
  // OpenCode counts its reasoning apart.
  ...(isOpenCode ? { outputTokens: 3, thoughtTokens: 2 } : { outputTokens: 5 }),
  cachedReadTokens: 2,
  cachedWriteTokens: 1,
  totalTokens: 18,
};

const DENIED = { stopReason: isOpenCode ? "cancelled" : "end_turn", usage: USAGE };

const record = (entry: Record<string, unknown>) =>
  appendFileSync(join(dir, "calls.jsonl"), JSON.stringify(entry) + "\n");
const sessionFile = (id: string) => join(dir, "sessions", id);
const save = (id: string, s: Session) => writeFileSync(sessionFile(id), JSON.stringify(s));
const sessions = new Map<string, { state: Session; mcpServers: McpEntry[] }>();

record({ type: "launch", argv: args, cwd: process.cwd(), env: process.env });

const send = (m: Record<string, unknown>) =>
  process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...m }) + "\n");
const update = (sessionId: string, u: Record<string, unknown>) =>
  send({ method: "session/update", params: { sessionId, update: u } });

let nextId = 0;
const waiting = new Map<number, (result: unknown) => void>();
function ask(method: string, params: unknown): Promise<unknown> {
  const id = nextId++;
  const { promise, resolve } = Promise.withResolvers<unknown>();
  waiting.set(id, resolve);
  send({ id, method, params });
  return promise;
}

const MODES = isOpenCode ? ["build", "plan"] : ["default", "accept-edits", "auto", "plan"];
const EFFORT = isOpenCode ? "effort" : "thought_level";

const configOptions = (s: Session) => {
  const model = MODELS[s.model]!;
  return [
    {
      id: "model",
      category: "model",
      currentValue: s.model,
      options: Object.entries(MODELS).map(([value, m]) => ({ value, name: m.name })),
    },
    {
      id: "mode",
      category: "mode",
      currentValue: s.mode,
      options: MODES.map((value) => ({ value, name: value })),
    },
    ...(model.efforts.length
      ? [
          {
            id: EFFORT,
            ...(!existsSync(join(dir, "no-category")) && { category: "thought_level" }),
            currentValue: s.effort,
            options: model.efforts.map((value) => ({ value, name: value.toUpperCase() })),
          },
        ]
      : []),
  ];
};

async function permitted(sessionId: string, toolCall: Record<string, unknown>) {
  update(sessionId, { sessionUpdate: "tool_call", status: "pending", ...toolCall });
  const answer = (await ask("session/request_permission", {
    sessionId,
    toolCall,
    options: [
      { optionId: "proceed_once", name: "Allow", kind: "allow_once" },
      { optionId: "proceed_always", name: "Always allow", kind: "allow_always" },
      { optionId: "cancel", name: "Deny", kind: "reject_once" },
    ],
  })) as { outcome: { outcome: string; optionId?: string } };
  record({ type: "permission", tool: toolCall.name, outcome: answer.outcome });
  return answer.outcome.optionId === "proceed_once";
}

/** OpenCode's way to a tool call: announced, then its input, then a question if its rules say so. */
async function opencodeAsks(sessionId: string, tool: string, kind: string, rawInput: object) {
  const effect = effectOf(tool);
  if (effect === "deny") return false;
  const call = { toolCallId: randomUUID(), kind, title: tool, locations: [] };
  update(sessionId, {
    sessionUpdate: "tool_call",
    ...call,
    name: tool,
    status: "pending",
    rawInput: {},
  });
  update(sessionId, {
    sessionUpdate: "tool_call_update",
    ...call,
    status: "in_progress",
    rawInput,
  });
  if (effect === "allow") return true;
  const times = / \/(etc|tmp)\//.test(JSON.stringify(rawInput)) ? 2 : 1;
  for (let i = 0; i < times; i++)
    if (!(await opencodeRequest(sessionId, { ...call, name: tool, rawInput }))) return false;
  return true;
}

async function opencodeRequest(
  sessionId: string,
  toolCall: { name: string; [field: string]: unknown },
) {
  const answer = (await ask("session/request_permission", {
    sessionId,
    toolCall: { ...toolCall, status: "pending" },
    options: [
      { optionId: "once", name: "Allow once", kind: "allow_once" },
      { optionId: "always", name: "Always allow", kind: "allow_always" },
      { optionId: "reject", name: "Reject", kind: "reject_once" },
    ],
  })) as { outcome: { outcome: string; optionId?: string } };
  record({ type: "permission", tool: toolCall.name, outcome: answer.outcome });
  return answer.outcome.optionId === "once";
}

async function callTool(servers: McpEntry[], { server, tool, args = {} }: McpCall) {
  const entry = servers.find((s) => s.name === (isOpenCode ? `mcp__${server}_` : server));
  if (!entry?.url) return { isError: true, text: `no MCP server ${server}` };
  const client = new Client({ name: "fake-acp", version: "1.0.0" });
  await client.connect(
    new StreamableHTTPClientTransport(new URL(entry.url), {
      requestInit: {
        headers: Object.fromEntries((entry.headers ?? []).map((h) => [h.name, h.value])),
      },
    }),
  );
  try {
    const r = await client.callTool({ name: tool, arguments: args });
    return {
      isError: r.isError === true,
      text: (r.content as { text?: string }[]).map((c) => c.text ?? "").join("\n"),
    };
  } finally {
    await client.close();
  }
}

async function prompt(params: { sessionId: string; prompt: { text?: string }[] }) {
  const { sessionId } = params;
  const session = sessions.get(sessionId);
  if (!session) throw new Error(`unknown session ${sessionId}`);
  const text = params.prompt.map((p) => p.text ?? "").join("");
  if (isOpenCode && text.trim().startsWith("/")) return { stopReason: "end_turn" };
  const scriptFile = join(dir, "script.json");
  const script: Script = existsSync(scriptFile) ? JSON.parse(readFileSync(scriptFile, "utf8")) : {};
  // `{event}` in a script is the id of the external event the message delivers.
  const event = /<<<EXTERNAL_EVENT[^>]*\bid=(\S+)/.exec(text)?.[1];
  if (event && script.mcp)
    script.mcp = JSON.parse(JSON.stringify(script.mcp).replaceAll("{event}", event)) as McpCall;
  if (script.once) rmSync(scriptFile);
  if (script.error) throw new Error(script.error);
  if (script.crash !== undefined) {
    console.error(script.crash);
    process.exit(1);
  }
  if (script.before !== undefined)
    update(sessionId, {
      sessionUpdate: "agent_message_chunk",
      messageId: randomUUID(),
      content: { type: "text", text: script.before },
    });
  if (script.requests) {
    const toolCallId = randomUUID();
    for (const request of script.requests)
      if (!(await opencodeRequest(sessionId, { toolCallId, ...request }))) return DENIED;
  }
  const command = script.shell ?? script.execute;
  if (command !== undefined) {
    const allowed = isOpenCode
      ? await opencodeAsks(sessionId, "shell", "execute", { command, cwd: process.cwd() })
      : await permitted(sessionId, {
          toolCallId: randomUUID(),
          name: "run_command",
          title: command,
          kind: "execute",
          rawInput: { CommandLine: command, Cwd: script.cwd ?? process.cwd() },
        });
    if (!allowed) return DENIED;
    if (script.shell !== undefined) spawnSync("sh", ["-c", script.shell]);
    record({ type: "ran", command });
  }
  if (script.write !== undefined) {
    const { content } = script.write;
    const file = resolve(script.write.path);
    const allowed = await permitted(sessionId, {
      toolCallId: randomUUID(),
      name: "write_to_file",
      title: script.write.path,
      kind: "edit",
      locations: [{ path: file }],
      rawInput: { TargetFile: file, CodeContent: content },
    });
    if (!allowed) return DENIED;
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, content);
  }
  const calls = script.mcp ? [script.mcp].flat() : [];
  const refused = await Promise.all(
    calls.map(async (call) => {
      const allowed = isOpenCode
        ? await opencodeAsks(
            sessionId,
            `mcp__${call.server}__${call.tool}`,
            "other",
            call.args ?? {},
          )
        : call.asks === false ||
          (await permitted(sessionId, {
            toolCallId: randomUUID(),
            name: "call_mcp_tool",
            title: `${call.server}/${call.tool}`,
            kind: "other",
            rawInput: { ServerName: call.server, ToolName: call.tool, Arguments: call.args ?? {} },
          }));
      if (allowed)
        record({ type: "mcp", ...call, result: await callTool(session.mcpServers, call) });
      return !allowed;
    }),
  );
  if (refused.includes(true)) return DENIED;
  const reply = script.reply ?? `echo: ${text}`;
  const half = Math.ceil(reply.length / 2);
  const messageId = randomUUID();
  for (const [i, piece] of [reply.slice(0, half), reply.slice(half)].entries()) {
    if (i > 0 && script.pauseMs) await Bun.sleep(script.pauseMs);
    if (piece)
      update(sessionId, {
        sessionUpdate: "agent_message_chunk",
        messageId,
        content: { type: "text", text: piece },
      });
  }
  cost += COST;
  update(sessionId, {
    sessionUpdate: "usage_update",
    used: 1200,
    size: 100_000,
    ...(isOpenCode && { cost: { amount: cost, currency: "USD" } }),
  });
  const { after, afterMcp } = script;
  if (afterMcp)
    setTimeout(() => {
      void callTool(session.mcpServers, afterMcp).then((result) =>
        record({ type: "mcp", ...afterMcp, result }),
      );
    }, 50);
  if (after !== undefined)
    setTimeout(() => void opencodeAsks(sessionId, "shell", "execute", { command: after }), 50);
  return {
    stopReason: script.stopReason ?? "end_turn",
    usage: USAGE,
  };
}

function open(id: string, state: Session, mcpServers: McpEntry[]) {
  sessions.set(id, { state, mcpServers });
  save(id, state);
  return { configOptions: configOptions(state) };
}

function resumed(params: { sessionId: string; mcpServers: McpEntry[] }) {
  if (!existsSync(sessionFile(params.sessionId)))
    throw new Error(`session ${params.sessionId} not found`);
  return open(
    params.sessionId,
    JSON.parse(readFileSync(sessionFile(params.sessionId), "utf8")),
    params.mcpServers,
  );
}

const handlers: Record<string, (params: never) => unknown> = {
  initialize: () => ({
    protocolVersion: 1,
    agentCapabilities: { loadSession: true, sessionCapabilities: { resume: {}, close: {} } },
    agentInfo: { name: "fake-acp", version: isOpenCode ? "2.7.0" : "1.6.5" },
  }),
  "session/new": (p: { mcpServers: McpEntry[] }) => {
    const id = randomUUID();
    return {
      sessionId: id,
      ...open(
        id,
        { model: "fake-flash", effort: "high", mode: isOpenCode ? "plan" : "auto" },
        p.mcpServers,
      ),
    };
  },
  "session/resume": resumed,
  "session/load": resumed,
  "session/close": (p: { sessionId: string }) => {
    sessions.delete(p.sessionId);
    return {};
  },
  "session/set_config_option": (p: { sessionId: string; configId: string; value: string }) => {
    const s = sessions.get(p.sessionId);
    if (!s) throw new Error(`unknown session ${p.sessionId}`);
    if (p.configId === "model") {
      const model = MODELS[p.value];
      if (!model) throw new Error(`unknown model ${p.value}`);
      s.state = { ...s.state, model: p.value, effort: model.effort };
    } else if (p.configId === EFFORT) {
      if (!MODELS[s.state.model]!.efforts.includes(p.value))
        throw new Error(`unknown effort ${p.value}`);
      s.state = { ...s.state, effort: p.value };
    } else if (p.configId === "mode") {
      if (!MODES.includes(p.value)) throw new Error(`mode not found: ${p.value}`);
      s.state = { ...s.state, mode: p.value };
    } else throw new Error(`unknown option ${p.configId}`);
    save(p.sessionId, s.state);
    return { configOptions: configOptions(s.state) };
  },
  "session/prompt": prompt,
};

createInterface({ input: process.stdin }).on("line", (line) => {
  if (!line.trim()) return;
  const m = JSON.parse(line) as {
    id?: number;
    method?: string;
    params?: unknown;
    result?: unknown;
  };
  if (m.method === undefined) {
    waiting.get(m.id ?? -1)?.(m.result);
    waiting.delete(m.id ?? -1);
    return;
  }
  record({ type: "request", method: m.method, params: m.params });
  const handler = handlers[m.method];
  if (m.id === undefined) return;
  if (!handler)
    return send({ id: m.id, error: { code: -32601, message: `method not found: ${m.method}` } });
  Promise.resolve()
    .then(() => handler(m.params as never))
    .then(
      (result) => send({ id: m.id, result }),
      (e: Error) => send({ id: m.id, error: { code: -32603, message: e.message } }),
    );
});
process.stdin.on("end", () => process.exit(0));
