// A fake Antigravity CLI (`agy`) for tests: an ACP agent over newline-delimited JSON-RPC on stdin and stdout.
// Usage: bun fake-acp.ts <state-dir> acp | --version. The state directory holds what it records and how a test scripts it:
//   calls.jsonl    every launch (argv, cwd, env), request (method, params), permission outcome and MCP tool result, each with a `type`
//   sessions/<id>  each session's model and effort, so a later launch can resume it
//   script.json    what a prompt does, in this order (see `Script`): exit with `crash` on stderr, say `before`, ask to run `execute` (only recorded)
//                  or `shell` (really run in the working directory when allowed), call the MCP tool `mcp` (a list: all at once; with `asks: false`
//                  without a permission request, as a CLI that never asks), reply `reply`
//                  (`echo: <message>` when left out) in two pieces `pauseMs` apart, end on `stopReason` (`end_turn`) or fail with `error`. `once` runs the script
//                  for one prompt only
// A rejected permission ends the turn with `end_turn` and no text, as agy 1.6.3 and 1.6.5 do.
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
import { join } from "node:path";
import { createInterface } from "node:readline";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";

const [dir = ".", ...args] = process.argv.slice(2);
if (args[0] === "--version") {
  console.log("1.6.5");
  process.exit(0);
}
mkdirSync(join(dir, "sessions"), { recursive: true });

type McpCall = { server: string; tool: string; args?: Record<string, unknown>; asks?: false };
type Script = {
  crash?: string;
  shell?: string;
  before?: string;
  pauseMs?: number;
  execute?: string;
  mcp?: McpCall | McpCall[];
  reply?: string;
  stopReason?: string;
  error?: string;
  once?: boolean;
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
  outputTokens: 5,
  cachedReadTokens: 2,
  cachedWriteTokens: 1,
  totalTokens: 18,
};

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
      options: ["default", "accept-edits", "auto", "plan"].map((value) => ({ value, name: value })),
    },
    ...(model.efforts.length
      ? [
          {
            id: "thought_level",
            category: "thought_level",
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

async function callTool(servers: McpEntry[], { server, tool, args = {} }: McpCall) {
  const entry = servers.find((s) => s.name === server);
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
  const command = script.shell ?? script.execute;
  if (command !== undefined) {
    const allowed = await permitted(sessionId, {
      toolCallId: randomUUID(),
      name: "run_command",
      title: command,
      kind: "execute",
      rawInput: { CommandLine: command },
    });
    if (!allowed) return { stopReason: "end_turn", usage: USAGE };
    if (script.shell !== undefined) spawnSync("sh", ["-c", script.shell]);
    record({ type: "ran", command });
  }
  const calls = script.mcp ? [script.mcp].flat() : [];
  const refused = await Promise.all(
    calls.map(async (call) => {
      const allowed =
        call.asks === false ||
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
  if (refused.includes(true)) return { stopReason: "end_turn", usage: USAGE };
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
  update(sessionId, { sessionUpdate: "usage_update", used: 1200, size: 100_000 });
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
    agentInfo: { name: "fake-acp", version: "1.6.5" },
  }),
  "session/new": (p: { mcpServers: McpEntry[] }) => {
    const id = randomUUID();
    return {
      sessionId: id,
      ...open(id, { model: "fake-flash", effort: "high", mode: "auto" }, p.mcpServers),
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
    } else if (p.configId === "thought_level") {
      if (!MODELS[s.state.model]!.efforts.includes(p.value))
        throw new Error(`unknown effort ${p.value}`);
      s.state = { ...s.state, effort: p.value };
    } else if (p.configId === "mode") s.state = { ...s.state, mode: p.value };
    else throw new Error(`unknown option ${p.configId}`);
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
