// A fake `pi --mode rpc`, acting as Pi 1.12.0 did against a scripted model: it runs the gate it is given with `-e` (and exits when
// that fails to load), asks nothing by itself, runs a tool unless a `tool_call` handler blocks it, and answers `auth check`.
//
// `bun fake-pi.ts <stateDir> <pi's arguments>`. In `stateDir`: `script.json` says what the next turn does (`reply` in two pieces
// `pauseMs` apart, `before` and `shell`, `mcp`, `tool` for any other tool call, `crash`), `accounts.json` adds Anthropic models under
// `{"anthropic": "oauth" | "api_key" | "invalid"}` (invalid: `auth check` cannot say) or takes every model away under `{"none": true}`, `fault.json` says
// `{"gate": "throws" | "silent" | "lost"}` (lost: it is gone after the first turn, as after a reload that failed),
// `env.json` gets the environment it started with, `prompts.log` gets every message the model was sent, `results.log` every tool result, `sessions/<id>` the model and effort last used.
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
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";

interface Script {
  reply?: string;
  pauseMs?: number;
  before?: string;
  shell?: string;
  mcp?: { server: string; tool: string; args?: Record<string, unknown> };
  tool?: { name: string; args: Record<string, unknown> };
  crash?: string;
}

const [stateDir = "", ...argv] = process.argv.slice(2);
const state = (file: string) => join(stateDir, file);
const readJson = <T>(file: string): T | undefined =>
  existsSync(file) ? (JSON.parse(readFileSync(file, "utf8")) as T) : undefined;
const flag = (name: string) => {
  const at = argv.indexOf(name);
  return at < 0 ? undefined : argv[at + 1];
};

const accounts = readJson<{ anthropic?: string; none?: true }>(state("accounts.json")) ?? {};
const price = { input: 1, output: 2, cacheRead: 0.1, cacheWrite: 1 };
const MODELS = [
  { provider: "fake", id: "fake-flash", name: "Fake Flash", reasoning: true, cost: price },
  {
    provider: "fake",
    id: "org/fake-pro",
    name: "Fake Pro",
    reasoning: true,
    thinkingLevelMap: { minimal: null, xhigh: "xhigh" },
    cost: price,
  },
  { provider: "fake", id: "plain", name: "Plain", reasoning: false, cost: { input: 0, output: 0 } },
  ...(accounts.anthropic
    ? [{ provider: "anthropic", id: "claude", name: "Claude", reasoning: true, cost: price }]
    : []),
];

if (argv[0] === "auth" && argv[1] === "login") {
  if (argv[2]) console.log(`signed in to ${argv[2]}`);
  else console.error("Usage: pi auth login <provider> [--api-key] [--no-browser]");
  process.exit(argv[2] ? 0 : 1);
}
if (argv[0] === "auth") {
  const type = accounts.anthropic;
  console.log(
    JSON.stringify(
      type
        ? type === "invalid"
          ? { status: "invalid", provider: "anthropic", reason: "invalid_state" }
          : { status: "ready", provider: "anthropic", authType: type }
        : { status: "not_ready", provider: "anthropic", reason: "credentials_not_configured" },
    ),
  );
  process.exit(type ? 0 : 1);
}

writeFileSync(state("env.json"), JSON.stringify(process.env));
const send = (m: unknown) => process.stdout.write(JSON.stringify(m) + "\n");
const home = flag("--agent-dir") ?? "";
const sessionDir = flag("--session-dir") ?? join(home, "sessions");
const resumed = flag("--session");
const sessionId = resumed
  ? (JSON.parse(readFileSync(resumed, "utf8").split("\n")[0]!) as { id: string }).id
  : randomUUID();
const sessionFile =
  resumed ??
  join(sessionDir, `${new Date().toISOString().replaceAll(":", "-")}_${sessionId}.jsonl`);
let model = MODELS[0]!;
let thinking = "medium";

// The extension API, as far as the gate uses it.
type Block = { block?: boolean; reason?: string } | undefined;
type Event = { toolName: string; input: Record<string, unknown> };
type Ctx = { cwd: string; ui: { input: (title: string) => Promise<string | undefined> } };
const handlers: ((e: Event, ctx: Ctx) => Promise<Block>)[] = [];
const commands: string[] = ["mcp"];
const servers = new Map<string, { url: string; headers: Record<string, string> }>();
const mcpTools: { name: string; sourceInfo: { path: string } }[] = [];
const fault = readJson<{ gate?: string }>(state("fault.json"))?.gate;
for (const [i, path] of argv.entries()) {
  if (argv[i - 1] !== "-e" || path.startsWith("builtin:")) continue;
  try {
    if (fault === "throws") throw new Error("boom");
    const factory = ((await import(path)) as { default: (pi: unknown) => void }).default;
    if (fault === "silent") continue;
    factory({
      on: (name: string, handler: (typeof handlers)[number]) =>
        name === "tool_call" && handlers.push(handler),
      registerCommand: (name: string) => commands.push(name),
      registerMcpServer: (name: string, config: { url: string; headers: Record<string, string> }) =>
        servers.set(name, config),
      getAllTools: () => mcpTools,
    });
  } catch (e) {
    process.stderr.write(`Error: Failed to load extension "${path}": ${(e as Error).message}\n`);
    process.exit(1);
  }
}

const dialogs = new Map<string, (value: string | undefined) => void>();
const ctx: Ctx = {
  cwd: process.cwd(),
  ui: {
    input(title) {
      const id = randomUUID();
      const { promise, resolve: answer } = Promise.withResolvers<string | undefined>();
      dialogs.set(id, answer);
      send({ type: "extension_ui_request", id, method: "input", title });
      return promise;
    },
  },
};

const totals = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
let cost = 0;

function say(text: string) {
  send({ type: "message_update", assistantMessageEvent: { type: "text_start" } });
  send({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: text } });
}

/** Pi's steps for one call: the event, the handlers in order (a throw blocks), then the tool. */
async function call(toolName: string, args: Record<string, unknown>, run: (input: any) => unknown) {
  send({ type: "tool_execution_start", toolCallId: randomUUID(), toolName, args });
  const input = structuredClone(args);
  let result: unknown;
  try {
    let blocked: Block;
    for (const h of handlers) blocked ??= await h({ toolName, input }, ctx);
    result = blocked?.block ? `blocked: ${blocked.reason}` : await run(input);
  } catch (e) {
    result = `error: ${(e as Error).message}`;
  }
  appendFileSync(state("results.log"), JSON.stringify(result) + "\n");
  return String(result);
}

async function callMcp({ server, tool, args = {} }: NonNullable<Script["mcp"]>) {
  const config = servers.get(server);
  if (!config) return say(`I have no server ${server}.`);
  const client = new Client({ name: "fake-pi", version: "1.12.0" });
  await client.connect(
    new StreamableHTTPClientTransport(new URL(config.url), {
      requestInit: { headers: config.headers },
    }),
  );
  const name = `mcp__${server}__${tool}`.replace(/[^A-Za-z0-9_]/g, "_");
  const { tools } = await client.listTools();
  if (!tools.some((t) => t.name === tool)) say(`Tool ${name} not found`);
  else {
    mcpTools.push({ name, sourceInfo: { path: "builtin:mcp" } });
    await call(name, args, async (input) => {
      const r = await client.callTool({ name: tool, arguments: input });
      return (r.content as { text?: string }[]).map((c) => c.text).join("");
    });
  }
  await client.close();
}

const FILE: Record<string, (input: any) => unknown> = {
  read: (i) => readFileSync(resolve(i.path), "utf8"),
  write: (i) => {
    writeFileSync(resolve(i.path), i.content);
    return "written";
  },
};

async function turn(message: string) {
  const script = readJson<Script>(state("script.json")) ?? {};
  rmSync(state("script.json"), { force: true });
  appendFileSync(state("prompts.log"), JSON.stringify(message) + "\n");
  mkdirSync(state("sessions"), { recursive: true });
  writeFileSync(
    state(join("sessions", sessionId)),
    JSON.stringify({ model: `${model.provider}/${model.id}`, effort: thinking }),
  );
  if (!existsSync(sessionFile))
    writeFileSync(
      sessionFile,
      JSON.stringify({ type: "session", id: sessionId, cwd: process.cwd() }) + "\n",
    );
  if (fault === "lost") commands.length = 1;
  send({ type: "agent_start" });
  if (script.crash) {
    process.stderr.write(script.crash + "\n");
    process.exit(1);
  }
  if (script.before) say(script.before);
  if (script.shell) {
    const out = await call(
      "bash",
      { command: script.shell },
      (input) => spawnSync("/bin/sh", ["-c", input.command], { encoding: "utf8" }).stdout,
    );
    say(`The command said: ${out}`);
  }
  if (script.mcp) await callMcp(script.mcp);
  if (script.tool) {
    const { name, args } = script.tool;
    say(await call(name, args, (input) => FILE[name]?.(input) ?? "ran"));
  }
  if (!script.shell && !script.tool) {
    const reply = script.reply ?? "ok";
    const half = Math.ceil(reply.length / 2);
    send({ type: "message_update", assistantMessageEvent: { type: "text_start" } });
    for (const [i, delta] of [reply.slice(0, half), reply.slice(half)].entries()) {
      if (i && script.pauseMs) await Bun.sleep(script.pauseMs);
      send({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta } });
    }
  }
  totals.input += 60;
  totals.output += 10;
  totals.cacheRead += 40;
  cost += model.cost.input ? 0.001 : 0;
  send({ type: "message_end", message: { role: "assistant", stopReason: "stop" } });
  send({ type: "agent_settled" });
}

createInterface({ input: process.stdin }).on("line", (line) => {
  const m = JSON.parse(line) as Record<string, any>;
  const respond = (data?: unknown, error?: string) =>
    send({ id: m.id, type: "response", command: m.type, success: !error, data, error });
  switch (m.type) {
    case "extension_ui_response":
      dialogs.get(m.id)?.(m.cancelled ? undefined : m.value);
      return;
    case "get_commands":
      return respond({ commands: commands.map((name) => ({ name, source: "extension" })) });
    case "get_state":
      return respond({ sessionId, model, thinkingLevel: thinking });
    case "get_available_models":
      return respond({ models: accounts.none ? [] : MODELS });
    case "get_session_stats":
      return respond({
        tokens: totals,
        cost,
        contextUsage: { tokens: 110, contextWindow: 1000, percent: 11 },
      });
    case "set_model": {
      const found = MODELS.find((x) => x.provider === m.provider && x.id === m.modelId);
      if (!found) return respond(undefined, `Model not found: ${m.provider}/${m.modelId}`);
      model = found;
      return respond(model);
    }
    case "set_thinking_level":
      thinking = m.level;
      return respond();
    case "prompt": {
      const command = /^\/(\S*)/.exec(m.message)?.[1];
      if (command !== undefined && commands.includes(command))
        return respond({ disposition: "handled" });
      respond({ disposition: "started" });
      return void turn(m.message);
    }
    default:
      return respond(undefined, `Unknown command: ${m.type}`);
  }
});
process.stdin.on("end", () => process.exit(0));
