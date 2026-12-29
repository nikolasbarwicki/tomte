// A fake of `codex app-server` for tests, acting as Codex 0.180.0 did against a scripted model server: JSON-RPC in lines on stdin and
// stdout, without the `jsonrpc` field.
// Usage: bun fake-codex.ts <state-dir> app-server -c … | --version. The state directory holds what it records and how a test scripts it:
//   calls.jsonl    every launch (argv, cwd, env), request (method, params) and answer to a request of its own, each with a `type`
//   sessions/<id>  each thread's model, effort and token total, written by its turns, so a later launch can resume it
//   script.json    what the next turn does (see `Script`, or a list to pick from by `match`); without one it replies `echo: <message>`
//   world.json     what the app server says about itself and the computer (see `World`)
// A command or change is announced as an item, then asked about, and runs only on `accept`; declined, the turn goes on. An MCP tool of
// a server with `default_tools_approval_mode: "approve"` is called without any question. A resumed thread's next turn first repeats the
// token usage of the last request, under the turn it belonged to.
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

const [dir = ".", ...args] = process.argv.slice(2);
if (args[0] === "--version") {
  console.log("codex-cli 0.180.0");
  process.exit(0);
}
mkdirSync(join(dir, "sessions"), { recursive: true });

type Script = {
  crash?: string;
  say?: string;
  pauseMs?: number;
  /** Asks about this command, and runs it in the working directory when accepted. */
  run?: string;
  /** Asks about one change, and writes it when accepted; a string adds that file. */
  patch?: (string | { path: string; kind: { type: string; move_path?: string }; diff: string })[];
  /** `server` is `notes` when left out. */
  call?: { server?: string; tool: string; args?: Record<string, unknown> };
  /** A command that runs with no question, as Codex does when an exec rule allows it. */
  unasked?: string;
  /** The directory `run` is asked about in; the workspace when left out. */
  cwd?: string;
  /** Sends token usage in a shape Tomte does not know. */
  rawUsage?: boolean;
  /** Text written to the terminal of a running command. */
  stdin?: string;
  /** An item of a tool of Codex's own, such as `webSearch`. */
  item?: Record<string, unknown>;
  /** Sends this request to the host. */
  ask?: string;
  /** The turn fails with this `codexErrorInfo`. */
  fail?: unknown;
  /** The turn goes on once a file of this name is in the state directory. */
  waitFor?: string;
  /** Runs for one turn only. */
  once?: boolean;
  /** Runs for the first message not yet scripted that holds this text, and once; `script.json` is then a list of such. `{task}` in it is the first background-task id of the message. */
  match?: string;
};
type World = {
  version?: string;
  signedOut?: boolean;
  requirements?: unknown;
  /** Config layers besides the session flags. */
  layers?: { name: { type: string }; config: Record<string, unknown>; disabledReason?: string }[];
  approvalPolicy?: string;
  instructionSources?: string[];
  skills?: string[];
  /** Answers no `thread/resume`, with this error. */
  resumeError?: string;
  /** Never answers `initialize`. */
  silent?: boolean;
};
type Server = { url: string; http_headers: Record<string, string> };

const read = <T>(file: string): T =>
  existsSync(join(dir, file))
    ? (JSON.parse(readFileSync(join(dir, file), "utf8")) as T)
    : ({} as T);
const world = read<World>("world.json");
const record = (entry: Record<string, unknown>) =>
  appendFileSync(join(dir, "calls.jsonl"), JSON.stringify(entry) + "\n");
record({ type: "launch", argv: args, cwd: process.cwd(), env: process.env });

const send = (m: Record<string, unknown>) => process.stdout.write(JSON.stringify(m) + "\n");

let nextId = 0;
const waiting = new Map<number, (result: unknown) => void>();
async function ask(method: string, params: unknown) {
  const id = nextId++;
  const { promise, resolve: answered } = Promise.withResolvers<unknown>();
  waiting.set(id, answered);
  send({ id, method, params });
  const result = (await promise) as { decision?: string } | undefined;
  record({ type: "answer", method, result });
  return result;
}

const MODELS = [
  { model: "fake-codex", efforts: ["low", "medium", "high"], effort: "low", isDefault: true },
  { model: "fake-hidden", efforts: ["low"], effort: "low", hidden: true },
  { model: "fake-codex-max", efforts: ["medium", "high", "xhigh"], effort: "medium" },
  { model: "fake-codex-plain", efforts: [], effort: "medium" },
];

type Thread = {
  servers: Record<string, Server>;
  cwd: string;
  /** The turn whose usage a resume repeats. */
  replay?: string;
};
const threads = new Map<string, Thread>();
const steered: string[] = [];
const ZERO = {
  totalTokens: 0,
  inputTokens: 0,
  cachedInputTokens: 0,
  cacheWriteInputTokens: 0,
  outputTokens: 0,
};
type Saved = { model?: string; effort?: string; total: typeof ZERO; turnId: string };
const LAST = {
  totalTokens: 18,
  inputTokens: 13,
  cachedInputTokens: 2,
  cacheWriteInputTokens: 1,
  outputTokens: 5,
};

async function callTool(server: Server, name: string, input: Record<string, unknown>) {
  const client = new Client({ name: "fake-codex", version: "1.0.0" });
  await client.connect(
    new StreamableHTTPClientTransport(new URL(server.url), {
      requestInit: { headers: server.http_headers },
    }),
  );
  try {
    const listed = await client.listTools();
    if (!listed.tools.some((t) => t.name === name)) return { listed: false };
    record({ type: "tool_result", result: await client.callTool({ name, arguments: input }) });
    return { listed: true };
  } finally {
    await client.close();
  }
}

function scriptFor(message: string): Script {
  const file = join(dir, "script.json");
  const script = read<Script | Script[]>("script.json");
  if (!Array.isArray(script)) {
    if (script.once) rmSync(file);
    return script;
  }
  const at = script.findIndex((s) => message.includes(s.match ?? ""));
  const [picked = {}] = at < 0 ? [] : script.splice(at, 1);
  writeFileSync(file, JSON.stringify(script));
  const task = /\bt-[0-9a-f]{8}\b/.exec(message)?.[0] ?? "";
  return JSON.parse(JSON.stringify(picked).replaceAll("{task}", task)) as Script;
}

async function turn(threadId: string, turnId: string, message: string) {
  const session = threads.get(threadId)!;
  const script = scriptFor(message);
  if (script.crash !== undefined) {
    console.error(script.crash);
    process.exit(1);
  }
  const notify = (method: string, params: Record<string, unknown>) =>
    send({ method, params: { threadId, turnId, ...params } });
  const item = async (body: Record<string, unknown>, run: () => Promise<object>) => {
    notify("item/started", { item: { status: "inProgress", ...body } });
    const done = await run();
    notify("item/completed", { item: { ...body, ...done } });
  };
  const say = async (text: string, pauseMs = 0) => {
    const id = randomUUID();
    notify("item/started", { item: { type: "agentMessage", id, text: "" } });
    const half = Math.ceil(text.length / 2);
    for (const [i, delta] of [text.slice(0, half), text.slice(half)].entries()) {
      if (i > 0) await Bun.sleep(pauseMs);
      notify("item/agentMessage/delta", { itemId: id, delta });
    }
    notify("item/completed", { item: { type: "agentMessage", id, text } });
  };
  const usage = () => {
    const saved = read<Saved>(join("sessions", threadId));
    const total = { ...saved.total };
    for (const k of Object.keys(ZERO) as (keyof typeof ZERO)[]) total[k] += LAST[k];
    writeFileSync(join(dir, "sessions", threadId), JSON.stringify({ ...saved, total, turnId }));
    notify("thread/tokenUsage/updated", {
      tokenUsage: { total, last: LAST, modelContextWindow: 1000 },
    });
  };
  const fail = (codexErrorInfo: unknown) => {
    const error = { message: "the request failed", codexErrorInfo };
    notify("error", { error, willRetry: false });
    send({
      method: "turn/completed",
      params: { threadId, turn: { id: turnId, status: "failed", error } },
    });
  };

  send({ method: "turn/started", params: { threadId, turn: { id: turnId } } });
  if (session.replay !== undefined) {
    notify("thread/tokenUsage/updated", {
      turnId: session.replay,
      tokenUsage: {
        total: read<Saved>(join("sessions", threadId)).total,
        last: LAST,
        modelContextWindow: 1000,
      },
    });
    delete session.replay;
  }
  while (script.waitFor !== undefined && !existsSync(join(dir, script.waitFor)))
    await Bun.sleep(10);
  if (script.fail !== undefined) return fail(script.fail);
  if (script.ask !== undefined) await ask(script.ask, { threadId, turnId, itemId: "x" });
  if (script.item !== undefined) notify("item/started", { item: script.item });
  const command = script.run ?? script.unasked;
  if (command !== undefined) {
    const id = `call_${randomUUID()}`;
    const shown = {
      type: "commandExecution",
      id,
      command: `/bin/zsh -c '${command.replaceAll("'", `'"'"'`)}'`,
      cwd: script.cwd ?? session.cwd,
      exitCode: null,
    };
    await item(shown, async () => {
      const allowed =
        script.unasked !== undefined ||
        (
          await ask("item/commandExecution/requestApproval", {
            kind: "command",
            threadId,
            turnId,
            itemId: id,
            command: shown.command,
            cwd: shown.cwd,
          })
        )?.decision === "accept";
      if (!allowed) return { status: "declined" };
      const r = spawnSync("sh", ["-c", command], { cwd: session.cwd });
      record({ type: "ran", command });
      return { status: r.status === 0 ? "completed" : "failed", exitCode: r.status };
    });
  }
  if (script.patch !== undefined) {
    const id = `call_${randomUUID()}`;
    const changes = script.patch.map((p) =>
      typeof p === "string"
        ? { path: resolve(session.cwd, p), kind: { type: "add" }, diff: "x\n" }
        : p,
    );
    await item({ type: "fileChange", id, changes }, async () => {
      const answer = await ask("item/fileChange/requestApproval", { threadId, turnId, itemId: id });
      if (answer?.decision !== "accept") return { status: "declined" };
      for (const c of changes) writeFileSync(c.path, c.diff);
      return { status: "completed" };
    });
  }
  if (script.rawUsage) notify("thread/tokenUsage/updated", { tokenUsage: "?" });
  if (script.stdin !== undefined)
    notify("item/commandExecution/terminalInteraction", { itemId: "x", stdin: script.stdin });
  if (script.call !== undefined) {
    const { server: name = "notes", tool, args: input = {} } = script.call;
    const server = session.servers[name];
    if (server) {
      const id = `call_${randomUUID()}`;
      const shown = { type: "mcpToolCall", id, server: name, tool, arguments: input };
      // A tool the server does not list is not one the model can call.
      let listed = true;
      await item(shown, async () => {
        ({ listed } = await callTool(server, tool, input));
        return { status: listed ? "completed" : "failed" };
      });
    }
  }
  usage();
  const acted = script.run !== undefined || script.call !== undefined || script.patch !== undefined;
  const answered =
    script.say ?? (steered.length > 0 ? "I did not do it." : acted ? "Done." : `echo: ${message}`);
  await say(answered, script.pauseMs);
  usage();
  send({
    method: "turn/completed",
    params: { threadId, turn: { id: turnId, status: "completed", error: null } },
  });
}

const opened = (id: string) => ({
  thread: { id },
  approvalPolicy: world.approvalPolicy ?? "untrusted",
  approvalsReviewer: "user",
  instructionSources: world.instructionSources ?? [],
});

type Params = {
  threadId?: string;
  cwd?: string;
  cursor?: string | null;
  model?: string;
  effort?: string;
  input?: { text?: string }[];
  config?: { mcp_servers?: Record<string, Server> };
};

/** The result of a request; a thrown error is its error. */
function handle(method: string, params: Params): unknown {
  switch (method) {
    case "initialize":
      return { userAgent: `tomte/${world.version ?? "0.180.0"} (fake)` };
    case "account/read":
      return world.signedOut
        ? { account: null, requiresOpenaiAuth: true }
        : { account: { type: "chatgpt" }, requiresOpenaiAuth: true };
    case "configRequirements/read":
      return { requirements: world.requirements ?? null };
    case "config/read":
      return {
        config: {},
        layers: [
          { name: { type: "sessionFlags" }, config: { agents: {} } },
          ...(world.layers ?? []),
        ],
      };
    case "model/list": {
      const at = Number(params.cursor ?? 0);
      return {
        data: MODELS.slice(at, at + 2).map((m) => ({
          model: m.model,
          displayName: m.model.toUpperCase(),
          hidden: m.hidden ?? false,
          isDefault: m.isDefault ?? false,
          supportedReasoningEfforts: m.efforts.map((reasoningEffort) => ({ reasoningEffort })),
          defaultReasoningEffort: m.effort,
        })),
        nextCursor: at + 2 < MODELS.length ? String(at + 2) : null,
      };
    }
    case "skills/list": {
      // Read afresh: skills appear while the app server runs.
      const { skills = [] } = read<World>("world.json");
      return { data: [{ skills: skills.map((path) => ({ path })) }] };
    }
    case "thread/start": {
      const id = randomUUID();
      threads.set(id, { servers: params.config?.mcp_servers ?? {}, cwd: params.cwd! });
      return opened(id);
    }
    case "thread/resume": {
      const id = params.threadId!;
      if (world.resumeError !== undefined) throw new Error(world.resumeError);
      if (!existsSync(join(dir, "sessions", id)))
        throw new Error(`no rollout found for thread id ${id}`);
      const { turnId } = read<Saved>(join("sessions", id));
      threads.set(id, {
        servers: params.config?.mcp_servers ?? {},
        cwd: params.cwd!,
        replay: turnId,
      });
      return opened(id);
    }
    case "turn/start": {
      const id = params.threadId!;
      writeFileSync(
        join(dir, "sessions", id),
        JSON.stringify({
          total: ZERO,
          ...read<Partial<Saved>>(join("sessions", id)),
          model: params.model,
          effort: params.effort ?? "",
        }),
      );
      const turnId = randomUUID();
      steered.length = 0;
      setImmediate(
        () => void turn(id, turnId, (params.input ?? []).map((i) => i.text ?? "").join("")),
      );
      return { turn: { id: turnId } };
    }
    case "turn/steer":
      steered.push((params.input ?? []).map((i) => i.text ?? "").join(""));
      return {};
    default:
      throw new Error(`unknown method ${method}`);
  }
}

createInterface({ input: process.stdin })
  .on("line", (line) => {
    const m = JSON.parse(line) as {
      id?: number;
      method?: string;
      params?: Params;
      result?: unknown;
      error?: unknown;
    };
    if (m.method === undefined) return waiting.get(m.id!)?.(m.result ?? { error: m.error });
    record({ type: "request", method: m.method, params: m.params });
    if (m.id === undefined || (world.silent && m.method === "initialize")) return;
    try {
      send({ id: m.id, result: handle(m.method, m.params ?? {}) });
    } catch (e) {
      send({ id: m.id, error: { code: -32600, message: (e as Error).message } });
    }
  })
  .on("close", () => process.exit(0));
