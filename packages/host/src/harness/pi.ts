import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { HarnessModel } from "@tomte/contract/api";
import { z } from "zod";

import { adapterEnv } from "./adapter-env.ts";
import type { HarnessAdapter, HarnessProbe, SessionSpec } from "./adapter.ts";
import { writeAtomic } from "./home.ts";
import { JsonLinesChild } from "./json-rpc-child.ts";
import type { HostMcpServer } from "./mcp-gateway.ts";
import { PI_GATE_ENV, PI_GATE_SOURCE, type PiGateConfig } from "./pi-gate.ts";
import { PROVIDER_ENV } from "./provider-env.ts";
import type { HarnessSession, SessionHost, ToolCall, TurnEnd, TurnEvent } from "./session.ts";

const NAME = "Pi";
const PROBE_MS = 15_000;
// Pi's version check is the one request it makes of its own that no session needs.
const env = () => adapterEnv(PROVIDER_ENV, { PI_SKIP_VERSION_CHECK: "1" });

/** Everything Pi would otherwise take from a folder or from the owner; `builtin:mcp` and the gate come back by `-e`. */
const isolated = (home: string) => [
  "--mode",
  "rpc",
  "--agent-dir",
  home,
  "--no-approve",
  "--no-context-files",
  "--no-skills",
  "--no-prompt-templates",
  "--no-themes",
  "--no-extensions",
];

// Tools of Pi's that could reach MCP servers or call other tools; none of them is needed.
const EXCLUDED = [
  "codemode",
  "tool_search",
  "list_mcp_resources",
  "list_mcp_resource_templates",
  "read_mcp_resource",
];

/**
 * Makes the private folder hold nothing that adds to a session but the accounts and models the owner connected: `settings.json` can name
 * a shell, a command prefix, extensions and tools; `mcp.json` replaces a server the gate registers; the two prompt files change what
 * the model is told; programs in `bin` and `tools` run instead of the system's. The bot's shell can write all of them.
 */
function prepareHome(home: string) {
  mkdirSync(home, { recursive: true, mode: 0o700 });
  for (const f of ["mcp.json", "SYSTEM.md", "APPEND_SYSTEM.md", "bin", "tools"])
    rmSync(join(home, f), { recursive: true, force: true });
  writeAtomic(join(home, "settings.json"), "{}\n");
  refuseCommands(home);
}

/** Pi's `stripJsonComments`, so that what Tomte reads in `models.json` is what Pi reads. */
const stripJsonComments = (text: string) =>
  text
    .replace(/"(?:\\.|[^"\\])*"|\/\/[^\n]*/g, (m) => (m.startsWith('"') ? m : ""))
    .replace(
      /"(?:\\.|[^"\\])*"|,(\s*[}\]])/g,
      (m, tail: string | undefined) => tail ?? (m.startsWith('"') ? m : ""),
    );

const holdsCommand = (value: unknown): boolean =>
  typeof value === "string"
    ? value.startsWith("!")
    : typeof value === "object" && value !== null && Object.values(value).some(holdsCommand);

/**
 * Pi runs a key or header in `models.json` or `auth.json` that starts with `!` as a shell command, which no rule would see. The bot's
 * shell can write both files.
 */
function refuseCommands(home: string) {
  for (const name of ["models.json", "auth.json"]) {
    const file = join(home, name);
    let value: unknown;
    try {
      const text = readFileSync(file, "utf8").replace(/^\uFEFF/, "");
      value = JSON.parse(name === "models.json" ? stripJsonComments(text) : text);
    } catch {
      // Missing or unreadable: Pi takes nothing from it either.
      continue;
    }
    if (holdsCommand(value))
      throw new Error(
        `${file} holds a value that starts with "!", which Pi would run as a shell command. Remove it; write the key itself or $NAME.`,
      );
  }
}

const Model = z.object({
  provider: z.string(),
  id: z.string(),
  name: z.string(),
  reasoning: z.boolean().optional(),
  thinkingLevelMap: z.record(z.string(), z.string().nullable()).optional(),
  cost: z.record(z.string(), z.unknown()).optional(),
});
type Model = z.infer<typeof Model>;

const State = z.object({
  sessionId: z.string(),
  model: Model.optional().nullable(),
});
const Stats = z.object({
  tokens: z.object({
    input: z.number(),
    output: z.number(),
    cacheRead: z.number(),
    cacheWrite: z.number(),
  }),
  cost: z.number(),
  contextUsage: z
    .object({
      tokens: z.number().nullable(),
      contextWindow: z.number(),
      percent: z.number().nullable(),
    })
    .optional(),
});
type Stats = z.infer<typeof Stats>;
const Commands = z.object({
  commands: z.array(z.object({ name: z.string(), source: z.string() })),
});
const Models = z.object({ models: z.array(Model) });
const Prompted = z.object({ disposition: z.string() });

const Incoming = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("response"),
    id: z.string().optional(),
    success: z.boolean(),
    data: z.unknown().optional(),
    error: z.string().optional(),
  }),
  z.object({
    type: z.literal("extension_ui_request"),
    id: z.string(),
    method: z.string(),
    title: z.string().optional(),
  }),
  z.object({
    type: z.literal("message_update"),
    assistantMessageEvent: z.object({ type: z.string(), delta: z.string().optional() }),
  }),
  z.object({
    type: z.literal("message_end"),
    message: z.object({
      role: z.string(),
      stopReason: z.string().optional(),
      errorMessage: z.string().optional(),
    }),
  }),
  z.object({
    type: z.literal("tool_execution_start"),
    toolName: z.string(),
    args: z.record(z.string(), z.unknown()).catch({}),
  }),
  z.object({
    type: z.literal("compaction_end"),
    reason: z.string(),
    result: z.object({ tokensBefore: z.number() }).nullish(),
  }),
  z.object({ type: z.literal("agent_settled") }),
]);
type Incoming = z.infer<typeof Incoming>;
type Notice = Exclude<Incoming, { type: "response" }>;

/** `pi --mode rpc`: one JSON record a line, commands answered by id, everything else an event. */
class PiRpc {
  private readonly child: JsonLinesChild;
  private nextId = 0;
  private readonly pending = new Map<
    string,
    { resolve: (v: unknown) => void; reject: (e: Error) => void }
  >();
  private readonly exit = Promise.withResolvers<never>();
  /** Rejects once Pi is gone. */
  readonly gone = this.exit.promise;
  on: (m: Notice) => void = () => {};

  constructor(o: {
    path: string;
    args: string[];
    env: Record<string, string | undefined>;
    cwd: string;
    log: (line: string) => void;
  }) {
    this.gone.catch(() => {});
    this.child = new JsonLinesChild(
      { name: NAME, ...o, ownsGroup: true },
      {
        message: (raw) => {
          const m = Incoming.safeParse(raw);
          // Pi sends many more records than the host reads.
          if (!m.success) return;
          if (m.data.type !== "response") {
            try {
              this.on(m.data);
            } catch (e) {
              // What it says can no longer be followed, and thrown here it would stop the host.
              o.log(`[${NAME}] ${m.data.type} failed: ${(e as Error).message}`);
              void this.close();
            }
            return;
          }
          const p = this.pending.get(m.data.id ?? "");
          if (!p) return;
          this.pending.delete(m.data.id ?? "");
          if (m.data.success) p.resolve(m.data.data);
          else p.reject(new PiRefused(m.data.error ?? "the command failed"));
        },
        ended: (e) => {
          for (const p of this.pending.values()) p.reject(e);
          this.pending.clear();
          this.exit.reject(e);
        },
      },
    );
  }

  request(type: string, args: Record<string, unknown> = {}): Promise<unknown> {
    if (this.child.ended) return Promise.reject(this.child.ended);
    const id = String(this.nextId++);
    const { promise, resolve, reject } = Promise.withResolvers<unknown>();
    this.pending.set(id, { resolve, reject });
    this.child.send({ id, type, ...args });
    return promise;
  }

  get ended() {
    return this.child.ended !== undefined;
  }

  answer(id: string, response: { value: string } | { cancelled: true }) {
    this.child.send({ type: "extension_ui_response", id, ...response });
  }

  close() {
    return this.child.close();
  }
}

/** A command Pi answered with an error, as opposed to Pi being gone. */
class PiRefused extends Error {}

const AuthCheck = z.object({ status: z.string(), authType: z.string().optional() });

/**
 * Whether Pi would call Anthropic with a Claude plan's sign-in, which Anthropic does not let other apps do. True too when Pi does not
 * say.
 */
async function usesClaudePlan(path: string, home: string) {
  const { promise, resolve } = Promise.withResolvers<string>();
  execFile(
    path,
    ["auth", "check", "--provider", "anthropic", "--json", "--no-refresh", "--agent-dir", home],
    { env: env(), cwd: tmpdir(), timeout: PROBE_MS },
    // It exits with 1 or 2 for a provider that is not ready, and still says so.
    (_error, stdout) => resolve(stdout),
  );
  try {
    const { status, authType } = AuthCheck.parse(JSON.parse(await promise));
    // Anything else, such as `invalid` for a broken `models.json`, leaves open that Pi has a plan's sign-in and would use it.
    return !(status === "not_ready" || (status === "ready" && authType === "api_key"));
  } catch {
    return true;
  }
}

const CLAUDE_PLAN =
  "Tomte does not run a Claude plan through Pi, as Anthropic does not let other apps use one. Sign Pi out of Anthropic, or connect it with an API key.";

const LEVEL_NAMES = {
  off: "Off",
  minimal: "Minimal",
  low: "Low",
  medium: "Medium",
  high: "High",
  xhigh: "Extra high",
  max: "Max",
};
type Level = keyof typeof LEVEL_NAMES;

/** The thinking levels a model takes, as Pi itself counts them (`getSupportedThinkingLevels`). */
function levelsOf(model: Model): Level[] {
  if (!model.reasoning) return [];
  return (Object.keys(LEVEL_NAMES) as Level[]).filter((level) => {
    const mapped = model.thinkingLevelMap?.[level];
    if (mapped === null) return false;
    return mapped !== undefined || (level !== "xhigh" && level !== "max");
  });
}

const modelId = (m: Model) => `${m.provider}/${m.id}`;

function catalogModel(m: Model): HarnessModel {
  const levels = levelsOf(m);
  return {
    id: modelId(m),
    name: m.name,
    efforts: levels.map((id) => ({ id, name: LEVEL_NAMES[id] })),
    // Pi starts at `medium` and takes the closest level a model has.
    defaultEffort: levels.includes("medium") ? "medium" : (levels.at(-1) ?? null),
  };
}

async function probe(o: {
  path: string;
  home: string;
  log: (line: string) => void;
}): Promise<HarnessProbe> {
  let rpc: PiRpc | undefined;
  let timer: Timer | undefined;
  try {
    prepareHome(o.home);
    // Without `--offline`, so that Pi's model lists stay current.
    rpc = new PiRpc({
      path: o.path,
      args: [...isolated(o.home), "--no-session", "--no-tools"],
      env: env(),
      cwd: tmpdir(),
      log: o.log,
    });
    const late = Promise.withResolvers<never>();
    timer = setTimeout(
      () => late.reject(new Error(`Pi did not list its models within ${PROBE_MS / 1000} s`)),
      PROBE_MS,
    );
    const ask = async () => {
      const { models } = Models.parse(await rpc!.request("get_available_models"));
      const { model } = State.parse(await rpc!.request("get_state"));
      const plan =
        models.some((m) => m.provider === "anthropic") && (await usesClaudePlan(o.path, o.home));
      return { models: models.filter((m) => !plan || m.provider !== "anthropic"), model };
    };
    const { models, model } = await Promise.race([ask(), late.promise]);
    if (models.length === 0)
      return { state: "signed-out", detail: "Pi has no provider connected." };
    const picked = model && modelId(model);
    return {
      state: "ready",
      models: models.map(catalogModel),
      defaultModel: models.some((m) => modelId(m) === picked) ? (picked ?? null) : null,
    };
  } catch (e) {
    return { state: "failed", detail: (e as Error).message };
  } finally {
    clearTimeout(timer);
    void rpc?.close();
  }
}

/** A server's name as Pi keeps it, and unlike every other: Pi counts `-` as `_` and drops the second of two equal names. */
function piNames(servers: HostMcpServer[]): (HostMcpServer & { alias: string })[] {
  const taken = new Set<string>();
  return servers.map((s) => {
    // No `__` and no `_` at either end, so that `mcp__<server>__<tool>` splits one way only.
    const base = s.name.replace(/[^A-Za-z0-9]+/g, "_").replace(/^_|_$/g, "") || "server";
    let alias = base;
    for (let n = 2; taken.has(alias); n++) alias = `${base}_${n}`;
    taken.add(alias);
    return { ...s, alias };
  });
}

/**
 * What Pi calls each tool of the session's servers, to the name Tomte knows it by: Pi replaces characters such as `-` and shortens long
 * names (`createMcpToolName`). Only for what a turn shows; the gateway decides on the call it gets.
 */
async function toolNames(
  servers: (HostMcpServer & { alias: string })[],
  log: (line: string) => void,
) {
  const names = new Map<string, string>();
  await Promise.all(
    servers.map(async (s) => {
      const client = new Client({ name: "tomte", version: "1" });
      try {
        await client.connect(
          new StreamableHTTPClientTransport(new URL(s.url), {
            requestInit: { headers: { Authorization: `Bearer ${s.token}` } },
          }),
        );
        const { tools } = await client.listTools();
        const plain = tools.map((t) => `mcp__${s.alias}__${t.name}`.replace(/[^A-Za-z0-9_]/g, "_"));
        tools.forEach((t, i) => {
          let name = plain[i]!;
          if (name.length > 64 || plain.indexOf(name) !== plain.lastIndexOf(name))
            name = `${name.slice(0, 55)}_${createHash("sha256").update(`${s.alias}\0${t.name}`).digest("hex").slice(0, 8)}`;
          names.set(name, `mcp__${s.name}__${t.name}`);
        });
      } catch (e) {
        log(`[host] could not list the tools of ${s.name}: ${(e as Error).message}`);
      } finally {
        await client.close();
      }
    }),
  );
  return names;
}

const FILE_TOOLS: Record<string, string> = {
  read: "Read",
  grep: "Read",
  find: "Read",
  ls: "Read",
  write: "Write",
  edit: "Write",
};

/** A call as a turn shows it, under Tomte's names. */
function shownTool(
  toolName: string,
  args: Record<string, unknown>,
  mcp: Map<string, string>,
): TurnEvent {
  let name = mcp.get(toolName) ?? toolName;
  let input = args;
  // The model names the tool, also one there is none of, such as `constructor`.
  if (Object.hasOwn(FILE_TOOLS, toolName)) {
    const { path, ...rest } = args;
    name = FILE_TOOLS[toolName]!;
    input = { file_path: path ?? ".", ...rest };
  } else if (toolName === "bash" || toolName === "powershell") name = "Bash";
  return { type: "tool", name, input: JSON.stringify(input) };
}

const Call = z.object({ name: z.string(), input: z.record(z.string(), z.unknown()) });

/** A provider that refused the account says so in its own words; this adds the ones that read as a sign-in problem. */
const failure = (message: string) =>
  /^40[13]\b|api.?key/i.test(message) ? `Pi's provider authentication failed: ${message}` : message;

class LivePi implements HarnessSession {
  private model: Model | undefined;
  private context: { tokens: number; max: number; percentage?: number } | undefined;
  private turn: { settled: () => void; error: string | undefined } | undefined;

  constructor(
    private readonly rpc: PiRpc,
    private readonly o: {
      path: string;
      home: string;
      nonce: string;
      nativeId: string;
      resumed: boolean;
      model: Model | undefined;
      tools: Map<string, string>;
      host: SessionHost;
    },
  ) {
    this.model = o.model;
    rpc.on = (m) => this.receive(m);
  }

  get nativeId() {
    return this.o.nativeId;
  }

  get resumed() {
    return this.o.resumed;
  }

  get ended() {
    return this.rpc.ended;
  }

  private receive(m: Notice) {
    const { host } = this.o;
    switch (m.type) {
      case "extension_ui_request":
        if (["select", "confirm", "input", "editor"].includes(m.method)) void this.dialog(m);
        return;
      case "message_update": {
        const { type, delta } = m.assistantMessageEvent;
        if (type === "text_start") host.emit({ type: "text_start" });
        else if (type === "text_delta" && delta) host.emit({ type: "delta", text: delta });
        return;
      }
      case "message_end":
        // A retry's answer replaces the error before it.
        if (this.turn && m.message.role === "assistant") {
          const { stopReason, errorMessage } = m.message;
          this.turn.error =
            stopReason === "stop" || stopReason === "toolUse"
              ? undefined
              : (errorMessage ?? `turn ended: ${stopReason}`);
        }
        return;
      case "tool_execution_start":
        host.emit(shownTool(m.toolName, m.args, this.o.tools));
        return;
      case "compaction_end":
        if (m.result)
          host.emit({
            type: "compacted",
            trigger: m.reason === "manual" ? "manual" : "auto",
            preTokens: m.result.tokensBefore,
          });
        return;
      case "agent_settled":
        this.turn?.settled();
    }
  }

  /** The gate's question about a call. Anything else that asks, and a call the host could not decide, gets `cancelled`, which blocks. */
  private async dialog(m: { id: string; method: string; title?: string | undefined }) {
    const prefix = `tomte-gate:${this.o.nonce}:`;
    try {
      if (m.method !== "input" || !m.title?.startsWith(prefix)) throw new Error("not the gate's");
      const call: ToolCall = Call.parse(JSON.parse(m.title.slice(prefix.length)));
      // The gate lets the gateway's own tools pass without asking, so an `mcp__` name here is nobody's.
      if (call.name.startsWith("mcp__")) call.foreign = true;
      const decision = await this.o.host.decide(call);
      this.rpc.answer(m.id, {
        value: JSON.stringify(
          decision.allow ? { allow: true } : { allow: false, message: decision.message },
        ),
      });
    } catch (e) {
      this.o.host.log(`[host] ${NAME} dialog refused: ${(e as Error).message}`);
      this.rpc.answer(m.id, { cancelled: true });
    }
  }

  private async stats(): Promise<Stats> {
    return Stats.parse(await this.rpc.request("get_session_stats"));
  }

  async prompt(text: string): Promise<TurnEnd> {
    // Pi looks for its programs and reads `auth.json` again later, so what was written since the session opened would still run.
    prepareHome(this.o.home);
    // Before every turn, so that nothing that replaced Pi's extensions since the last one gets a prompt.
    await requireGate(this.rpc, this.o.nonce);
    const before = await this.stats();
    const settled = Promise.withResolvers<void>();
    const turn = { settled: settled.resolve, error: undefined as string | undefined };
    this.turn = turn;
    try {
      // Pi runs a message that starts with `/` as one of its commands; after a space it is text.
      const { disposition } = Prompted.parse(
        await this.rpc.request("prompt", { message: text.startsWith("/") ? ` ${text}` : text }),
      );
      if (disposition !== "started") throw new PiRefused(`the message was ${disposition}, not run`);
      await Promise.race([settled.promise, this.rpc.gone]);
    } catch (e) {
      if (!(e instanceof PiRefused)) throw e;
      return { end: "failed", reason: failure(e.message), usage: null };
    } finally {
      this.turn = undefined;
    }
    const after = await this.stats();
    const c = after.contextUsage;
    this.context =
      c && c.tokens !== null
        ? {
            tokens: c.tokens,
            max: c.contextWindow,
            ...(c.percent !== null && { percentage: c.percent }),
          }
        : undefined;
    const spent = after.cost - before.cost;
    const priced = Object.values(this.model?.cost ?? {}).some(
      (v) => typeof v === "number" && v > 0,
    );
    const usage = {
      inputTokens: after.tokens.input - before.tokens.input,
      outputTokens: after.tokens.output - before.tokens.output,
      cacheReadTokens: after.tokens.cacheRead - before.tokens.cacheRead,
      cacheCreationTokens: after.tokens.cacheWrite - before.tokens.cacheWrite,
      costUsd: spent > 0 ? spent : priced ? 0 : null,
    };
    return turn.error === undefined
      ? { end: "done", usage }
      : { end: "failed", reason: failure(turn.error), usage };
  }

  async configure(o: { model: string; effort: string }) {
    const slash = o.model.indexOf("/");
    const provider = o.model.slice(0, slash);
    // Also when the session already stands on it: the sign-in can have changed since.
    if (provider === "anthropic" && (await usesClaudePlan(this.o.path, this.o.home)))
      throw new Error(CLAUDE_PLAN);
    if (!this.model || modelId(this.model) !== o.model) {
      try {
        this.model = Model.parse(
          await this.rpc.request("set_model", { provider, modelId: o.model.slice(slash + 1) }),
        );
      } catch (e) {
        if (!(e instanceof PiRefused)) throw e;
        throw new Error(
          `Pi cannot use the model ${o.model} (${e.message}). Sign in to its provider, or pick another model.`,
          { cause: e },
        );
      }
    }
    if ((levelsOf(this.model) as string[]).includes(o.effort))
      await this.rpc.request("set_thinking_level", { level: o.effort });
  }

  async contextUsage() {
    return this.context;
  }

  close() {
    void this.rpc.close();
  }
}

/** Throws unless the gate of this session is running: its command carries the nonce only it was given. */
async function requireGate(rpc: PiRpc, nonce: string) {
  const { commands } = Commands.parse(await rpc.request("get_commands"));
  if (!commands.some((c) => c.name === `tomte-gate-${nonce}` && c.source === "extension"))
    throw new Error(
      "Pi did not load Tomte's rules for its tools, without which it runs every tool unasked. No turn was run.",
    );
}

/** The session's file, if Pi still has it and it is of this workspace: tools run in the folder the file names. */
function sessionFile(dir: string, id: string, cwd: string): string | undefined {
  const file = readdirSync(dir).find((f) => f.endsWith(`_${id}.jsonl`));
  if (!file) return undefined;
  const path = join(dir, file);
  try {
    const [header = ""] = readFileSync(path, "utf8").split("\n", 1);
    const at = z.object({ cwd: z.string() }).parse(JSON.parse(header)).cwd;
    return realpathSync(at) === realpathSync(cwd) ? path : undefined;
  } catch {
    // Empty or cut off, or of a folder that is gone.
    return undefined;
  }
}

async function open(spec: SessionSpec, host: SessionHost): Promise<HarnessSession> {
  const { home, cwd } = spec;
  prepareHome(home);
  const sessions = join(home, "sessions");
  mkdirSync(sessions, { recursive: true, mode: 0o700 });
  const file = spec.resume === undefined ? undefined : sessionFile(sessions, spec.resume, cwd);
  if (spec.resume !== undefined && !file)
    host.log(`[host] ${NAME} has no session ${spec.resume} for this folder; starting a new one`);
  const gate = join(home, "tomte-gate.ts");
  writeAtomic(gate, PI_GATE_SOURCE);
  // A file, as the command line is readable by every process and holds only so much.
  const instructions = join(home, `instructions-${randomUUID()}.md`);
  writeAtomic(instructions, spec.instructions);
  const nonce = randomUUID();
  const handover = join(home, `gate-${randomUUID()}.json`);
  const servers = piNames(spec.servers);
  const config: PiGateConfig = {
    nonce,
    servers: servers.map((s) => ({ name: s.alias, url: s.url, token: s.token })),
    mcpJson: join(home, "mcp.json"),
  };
  let rpc: PiRpc | undefined;
  const stop = () => void rpc?.close();
  spec.signal.addEventListener("abort", stop);
  try {
    spec.signal.throwIfAborted();
    writeFileSync(handover, JSON.stringify(config), { mode: 0o600, flag: "wx" });
    rpc = new PiRpc({
      path: spec.path,
      args: [
        ...isolated(home),
        "--offline",
        "--session-dir",
        sessions,
        ...(file ? ["--session", file] : []),
        "--exclude-tools",
        EXCLUDED.join(","),
        "-e",
        "builtin:mcp",
        "-e",
        gate,
        "--append-system-prompt",
        instructions,
      ],
      env: { ...env(), ...spec.env, [PI_GATE_ENV]: handover },
      cwd,
      log: host.log,
    });
    await requireGate(rpc, nonce);
    const state = State.parse(await rpc.request("get_state"));
    const live = new LivePi(rpc, {
      path: spec.path,
      home,
      nonce,
      nativeId: state.sessionId,
      resumed: file !== undefined,
      model: state.model ?? undefined,
      tools: await toolNames(servers, host.log),
      host,
    });
    await live.configure(spec);
    return live;
  } catch (e) {
    void rpc?.close();
    throw e;
  } finally {
    spec.signal.removeEventListener("abort", stop);
    // Pi has read both by the time it answers; the gate deletes its own, unless it never ran.
    rmSync(instructions, { force: true });
    rmSync(handover, { force: true });
  }
}

/** Pi (`pi --mode rpc`), on whatever providers the owner connected to its private folder. */
export const pi: HarnessAdapter & { id: "pi" } = {
  id: "pi",
  name: NAME,
  vendor: "Earendil Works",
  traits: {
    confinesShell: false,
    searchesWeb: false,
    reportsPlanLimits: false,
    mcpCallLimitMs: null,
    denial: "continues",
  },
  cli: {
    binary: "pi",
    pathVar: "PI_PATH",
    version: "1.12.0",
    source: {
      kind: "github",
      repo: "earendil-works/pi",
      tag: "v1.12.0",
      asset: ({ os, arch }) =>
        `pi-${os === "win32" ? "windows" : os}-${arch}.${os === "win32" ? "zip" : "tar.gz"}`,
    },
  },
  loginArgs: ["auth", "login"],
  loginEnv: (home) => ({ PI_CODING_AGENT_DIR: home }),
  billingEnv: PROVIDER_ENV,
  notes: {
    billing: "Billed by the provider you connect to Pi, by API key or by plan.",
    terms:
      "Each provider's own terms apply. Do not connect a Claude plan here: Anthropic does not let other apps use it.",
  },
  connect: "Install Pi, then sign in to a provider with the command shown here.",
  providers: {
    example: "openai",
    hint: "Put your provider's name in place of `openai`. Run it again for another provider.",
  },
  probe,
  open,
};
