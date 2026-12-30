// The five agent CLIs as in-memory programs (`hermetic.ts`), each speaking its real protocol to the real adapter. What a bot does with a
// message is a `Script`, the same on every CLI; only how it asks and answers differs. `fake-*.ts` are the same CLIs as real processes,
// with many more of their details; the browser smokes run on those.
import { randomUUID } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import type { HarnessId } from "@tomte/contract/events";

import { HARNESSES } from "../harness/index.ts";
import { defined } from "./defined.ts";
import type { Program, Running } from "./hermetic.ts";

/** What became of a tool call: `text` is the tool's answer, or why the host refused. */
interface ToolOutcome {
  allowed: boolean;
  text: string;
}

/** One message a CLI was sent, and what the bot can do before its turn ends. */
export interface Turn {
  text: string;
  /** The session the CLI was started for. Claude Code only: the host names it on the command line. */
  session: string;
  say(text: string): void;
  /** Ends the turn in an error that says `error`, once the script returns. Claude Code only. */
  fail(error: string): void;
  /**
   * Asks to run a shell command, as this CLI asks; when allowed it goes to `CliWorld.ran`. OpenCode may then ask again on the same call:
   * it does so for each of `again`, up to the first refusal.
   */
  run(command: string, ...again: string[]): Promise<boolean>;
  /** Changes files in one step, Codex only: asks first, or with `asks` false reports it as done. */
  edit(files: string[], asks?: boolean): Promise<boolean>;
  /** Calls an MCP tool. Claude Code asks first; Antigravity and OpenCode call at once, as a CLI does that never asks. The others cannot. */
  use(server: string, tool: string, args: Record<string, unknown>): Promise<ToolOutcome>;
}
type Script = (turn: Turn) => Promise<void> | void;

/** What the CLIs of one test share. */
export interface CliWorld {
  script: Script;
  /** Every start, version and sign-in checks included. */
  starts: {
    harness: HarnessId;
    args: string[];
    env: Record<string, string | undefined>;
    /** What the host handed over on descriptor 3. */
    handed: string | undefined;
  }[];
  /** Every message a CLI was sent, oldest first. */
  heard: { session: string; text: string }[];
  /** The commands that ran. */
  ran: string[];
  /** The Codex threads that were resumed. */
  resumed: string[];
  /** The MCP servers each Antigravity or OpenCode session was given. */
  servers: unknown[];
  /** When Codex says it asks; the adapter wants "untrusted". */
  codexPolicy: string;
  /** Whether Pi has the gate extension running. */
  piGate: boolean;
}

/** Where the adapter tells the gate extension to find its configuration. */
const PI_GATE_ENV = "TOMTE_PI_GATE";

const noTools = () => Promise.reject(new Error("this scripted CLI calls no MCP tools"));
const noEdits = () => Promise.reject(new Error("only the scripted Codex changes files"));
const noFailures = () => {
  throw new Error("only the scripted Claude Code fails a turn");
};

/** Requests a CLI sent and waits for the answer of, by id. */
class Asked<T> {
  private readonly waiting = new Map<string, (answer: T) => void>();
  ask(send: (id: string) => void): Promise<T> {
    const id = randomUUID();
    const { promise, resolve } = Promise.withResolvers<T>();
    this.waiting.set(id, resolve);
    send(id);
    return promise;
  }
  answer(id: string, answer: T) {
    this.waiting.get(id)?.(answer);
    this.waiting.delete(id);
  }
}

const after = (args: string[], flag: string) => {
  const joined = args.find((a) => a.startsWith(`${flag}=`));
  if (joined) return joined.slice(flag.length + 1);
  const at = args.indexOf(flag);
  return at < 0 ? undefined : args[at + 1];
};

type Permission = {
  behavior: "allow" | "deny";
  updatedInput?: Record<string, unknown>;
  message?: string;
};
type McpAnswer = {
  result?: { content: { text?: string }[]; isError?: boolean };
  error?: { message: string };
};

/** One JSON-RPC message to an MCP server over HTTP. */
async function post(
  url: string,
  headers: Record<string, string>,
  message: object,
): Promise<McpAnswer> {
  const res = await fetch(url, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      ...headers,
    },
    body: JSON.stringify(message),
  });
  const text = await res.text();
  return JSON.parse(text.startsWith("{") ? text : (/^data: (.*)$/m.exec(text)?.[1] ?? "{}"));
}
const toolCall = (name: string, args: Record<string, unknown>) => ({
  jsonrpc: "2.0",
  id: randomUUID(),
  method: "tools/call",
  params: { name, arguments: args },
});
const textOf = ({ result, error }: McpAnswer) =>
  error?.message ?? result?.content.map((c) => c.text ?? "").join("\n") ?? "";
type ClaudeMessage =
  | { type: "control_request"; request_id: string }
  | { type: "control_response"; response: { request_id: string; response: unknown } }
  | { type: "user"; message: { content: string | object } };

const claude =
  (world: CliWorld): Program =>
  (p) => {
    if (p.args[0] === "auth") {
      p.print({ loggedIn: true, authMethod: "claude.ai", subscriptionType: "max" });
      return p.exit(0);
    }
    const session = after(p.args, "--session-id") ?? after(p.args, "--resume") ?? "";
    const config = after(p.args, "--mcp-config");
    const { mcpServers = {} } = (
      config && existsSync(config) ? JSON.parse(readFileSync(config, "utf8")) : {}
    ) as { mcpServers?: Record<string, { url: string; headers: Record<string, string> }> };
    const asked = new Asked<unknown>();
    const control = <T>(request: object) =>
      asked.ask((request_id) =>
        p.print({ type: "control_request", request_id, request }),
      ) as Promise<T>;
    const permission = (tool_name: string, input: Record<string, unknown>) =>
      control<Permission>({
        subtype: "can_use_tool",
        tool_name,
        input,
        tool_use_id: randomUUID(),
      });

    /** One JSON-RPC message to a server: over HTTP when the configuration file has it, else to the host's own process. */
    async function mcp(server: string, message: object): Promise<McpAnswer> {
      const body = { jsonrpc: "2.0", ...message };
      const entry = mcpServers[server];
      if (!entry) {
        const answer = await control<{ mcp_response: McpAnswer }>({
          subtype: "mcp_message",
          server_name: server,
          message: body,
        });
        return answer.mcp_response;
      }
      return post(entry.url, entry.headers, body);
    }

    const initialized = new Set<string>();
    async function call(server: string, tool: string, args: Record<string, unknown>) {
      if (!mcpServers[server] && !initialized.has(server)) {
        initialized.add(server);
        const params = {
          protocolVersion: "2025-03-26",
          capabilities: {},
          clientInfo: { name: "scripted-claude", version: "0" },
        };
        await mcp(server, { id: randomUUID(), method: "initialize", params });
        await mcp(server, { method: "notifications/initialized" });
      }
      return textOf(await mcp(server, toolCall(tool, args)));
    }

    const emit = (message: object) =>
      p.print({ parent_tool_use_id: null, uuid: randomUUID(), session_id: session, ...message });
    async function turn(text: string) {
      let said = "";
      let error: string | undefined;
      world.heard.push({ session, text });
      await world.script({
        text,
        session,
        edit: noEdits,
        fail(why) {
          error = why;
        },
        say(words) {
          said += words;
          const stream = (event: object) => emit({ type: "stream_event", event });
          stream({
            type: "content_block_start",
            index: 0,
            content_block: { type: "text", text: "" },
          });
          stream({
            type: "content_block_delta",
            index: 0,
            delta: { type: "text_delta", text: words },
          });
          stream({ type: "content_block_stop", index: 0 });
          emit({
            type: "assistant",
            message: {
              id: randomUUID(),
              type: "message",
              role: "assistant",
              model: "scripted",
              content: [{ type: "text", text: words }],
              stop_reason: "end_turn",
              usage: { input_tokens: 1, output_tokens: 1 },
            },
          });
        },
        async run(command) {
          const answer = await permission("Bash", { command });
          if (answer.behavior !== "allow") return false;
          world.ran.push((answer.updatedInput as { command: string }).command);
          return true;
        },
        async use(server, tool, args) {
          const answer = await permission(`mcp__${server}__${tool}`, args);
          if (answer.behavior !== "allow") return { allowed: false, text: answer.message ?? "" };
          return { allowed: true, text: await call(server, tool, answer.updatedInput ?? args) };
        },
      });
      emit({
        type: "result",
        ...(error === undefined
          ? { subtype: "success", is_error: false, result: said }
          : { subtype: "error_during_execution", is_error: true, errors: [error] }),
        duration_ms: 1,
        duration_api_ms: 1,
        num_turns: 1,
        total_cost_usd: 0,
        usage: {},
        modelUsage: {},
        permission_denials: [],
      });
    }
    p.onMessage((m: ClaudeMessage) => {
      if (m.type === "control_response") asked.answer(m.response.request_id, m.response.response);
      else if (m.type === "control_request")
        p.print({
          type: "control_response",
          response: {
            subtype: "success",
            request_id: m.request_id,
            response: { commands: [], models: [], mcpServers: [], account: {} },
          },
        });
      else {
        const { content } = m.message;
        void turn(typeof content === "string" ? content : JSON.stringify(content));
      }
    });
  };

type RpcMessage = {
  id?: number | string;
  method?: string;
  params?: Record<string, unknown>;
  result?: unknown;
};

const codex =
  (world: CliWorld): Program =>
  (p) => {
    const asked = new Asked<{ decision?: string }>();
    let turns = 0;
    const thread = (id: string) => ({
      thread: { id },
      approvalPolicy: world.codexPolicy,
      approvalsReviewer: "user",
      instructionSources: [],
    });
    const answers: Record<string, (params: Record<string, unknown>) => unknown> = {
      initialize: () => ({ userAgent: `tomte/${HARNESSES.codex.cli.version} (scripted)` }),
      "account/read": () => ({ account: { type: "chatgpt" }, requiresOpenaiAuth: true }),
      "configRequirements/read": () => ({ requirements: null }),
      "config/read": () => ({ config: {}, layers: [] }),
      "skills/list": () => ({ data: [] }),
      "model/list": () => ({
        data: [
          {
            model: "scripted",
            displayName: "Scripted",
            hidden: false,
            isDefault: true,
            supportedReasoningEfforts: [{ reasoningEffort: "low" }],
            defaultReasoningEffort: "low",
          },
        ],
        nextCursor: null,
      }),
      "thread/start": () => thread("thread-1"),
      "thread/resume": ({ threadId }) => {
        world.resumed.push(String(threadId));
        return thread(String(threadId));
      },
    };
    async function turn(threadId: string, turnId: string, text: string) {
      const at = { threadId, turnId };
      const notify = (method: string, params: object) =>
        p.print({ method, params: { ...at, ...params } });
      world.heard.push({ session: threadId, text });
      notify("turn/started", { turn: { id: turnId } });
      await world.script({
        text,
        session: threadId,
        use: noTools,
        fail: noFailures,
        say: (delta) => notify("item/agentMessage/delta", { itemId: randomUUID(), delta }),
        async run(command) {
          const itemId = randomUUID();
          const wrapped = `/bin/zsh -c '${command}'`;
          const item = { type: "commandExecution", command: wrapped, cwd: p.cwd, exitCode: null };
          notify("item/started", { item: { ...item, id: itemId, status: "inProgress" } });
          const { decision } = await asked.ask((id) =>
            p.print({
              id,
              method: "item/commandExecution/requestApproval",
              params: { kind: "command", ...at, itemId, command: wrapped, cwd: p.cwd },
            }),
          );
          if (decision === "accept") world.ran.push(command);
          return decision === "accept";
        },
        async edit(files, asks = true) {
          const itemId = randomUUID();
          const changes = files.map((f) => ({
            path: join(p.cwd, f),
            kind: { type: "add" },
            diff: "x\n",
          }));
          const item = { type: "fileChange", id: itemId, changes };
          notify("item/started", { item: { ...item, status: "inProgress" } });
          const { decision } = asks
            ? await asked.ask((id) =>
                p.print({
                  id,
                  method: "item/fileChange/requestApproval",
                  params: { ...at, itemId },
                }),
              )
            : { decision: "accept" };
          const done = decision === "accept";
          notify("item/completed", { item: { ...item, status: done ? "completed" : "declined" } });
          return done;
        },
      });
      notify("turn/completed", { turn: { id: turnId, status: "completed", error: null } });
    }
    p.onMessage((m: RpcMessage) => {
      const { id, method, params = {} } = m;
      if (method === undefined) return asked.answer(String(id), m.result as { decision?: string });
      if (id === undefined) return;
      if (method !== "turn/start") return p.print({ id, result: answers[method]?.(params) ?? {} });
      const turnId = `turn-${++turns}`;
      p.print({ id, result: { turn: { id: turnId } } });
      const input = params.input as { text?: string }[];
      void turn(String(params.threadId), turnId, input.map((i) => i.text ?? "").join(""));
    });
  };

/** Antigravity and OpenCode, which both speak ACP. */
const acp =
  (id: "antigravity" | "opencode") =>
  (world: CliWorld): Program =>
  (p) => {
    const isOpenCode = id === "opencode";
    const asked = new Asked<{ outcome: { optionId?: string } }>();
    type Entry = { name: string; url: string; headers: { name: string; value: string }[] };
    let servers: Entry[] = [];
    const given = (mcpServers: unknown) => {
      servers = mcpServers as Entry[];
      world.servers.push(servers);
    };
    // A new session of the owner's account may stand in a mode that does not ask.
    let mode = isOpenCode ? "plan" : "auto";
    const options = () => ({
      configOptions: [
        {
          id: "model",
          category: "model",
          currentValue: "scripted",
          options: [{ value: "scripted", name: "Scripted" }],
        },
        {
          id: "mode",
          category: "mode",
          currentValue: mode,
          options: ["build", "plan", "default", "auto"].map((value) => ({ value, name: value })),
        },
      ],
    });
    const update = (sessionId: string, u: object) =>
      p.print({ jsonrpc: "2.0", method: "session/update", params: { sessionId, update: u } });
    const answers: Record<string, (params: Record<string, unknown>) => unknown> = {
      initialize: () => ({
        protocolVersion: 1,
        agentCapabilities: { loadSession: true, sessionCapabilities: { resume: {}, close: {} } },
        agentInfo: { name: id, version: HARNESSES[id].cli.version },
      }),
      "session/new": ({ mcpServers }) => {
        given(mcpServers);
        return { sessionId: randomUUID(), ...options() };
      },
      "session/resume": ({ mcpServers }) => {
        given(mcpServers);
        return options();
      },
      "session/set_config_option": ({ configId, value }) => {
        if (configId === "mode") mode = String(value);
        return options();
      },
      async "session/prompt"(params) {
        const sessionId = String(params.sessionId);
        const text = (params.prompt as { text?: string }[]).map((x) => x.text ?? "").join("");
        world.heard.push({ session: sessionId, text });
        await world.script({
          text,
          session: sessionId,
          edit: noEdits,
          fail: noFailures,
          async use(server, tool, args) {
            const { url, headers } = defined(
              servers.find((s) => s.name === server),
              server,
            );
            const answer = await post(
              url,
              Object.fromEntries(headers.map((h) => [h.name, h.value])),
              toolCall(tool, args),
            );
            return {
              allowed: !answer.error && answer.result?.isError !== true,
              text: textOf(answer),
            };
          },
          say: (words) =>
            update(sessionId, {
              sessionUpdate: "agent_message_chunk",
              messageId: randomUUID(),
              content: { type: "text", text: words },
            }),
          async run(command, ...again) {
            const toolCallId = randomUUID();
            const callOf = (line: string) => ({
              toolCallId,
              kind: "execute",
              ...(isOpenCode
                ? { name: "shell", title: "shell", rawInput: { command: line, cwd: p.cwd } }
                : {
                    name: "run_command",
                    title: line,
                    rawInput: { CommandLine: line, Cwd: p.cwd },
                  }),
            });
            update(sessionId, {
              sessionUpdate: "tool_call",
              status: "pending",
              ...callOf(command),
            });
            // It asks only in the mode the adapter has to choose.
            const asks = mode === (isOpenCode ? "build" : "default");
            for (const line of [command, ...again]) {
              const answer = asks
                ? await asked.ask((requestId) =>
                    p.print({
                      jsonrpc: "2.0",
                      id: requestId,
                      method: "session/request_permission",
                      params: {
                        sessionId,
                        toolCall: callOf(line),
                        options: [
                          { optionId: "once", name: "Allow", kind: "allow_once" },
                          { optionId: "always", name: "Always allow", kind: "allow_always" },
                          { optionId: "no", name: "Deny", kind: "reject_once" },
                        ],
                      },
                    }),
                  )
                : { outcome: { optionId: "once" } };
              if (answer.outcome.optionId !== "once") return false;
              world.ran.push(line);
            }
            return true;
          },
        });
        return { stopReason: "end_turn", usage: null };
      },
    };
    p.onMessage((m: RpcMessage) => {
      const { id: requestId, method, params = {} } = m;
      if (method === undefined)
        return asked.answer(String(requestId), m.result as { outcome: { optionId?: string } });
      if (requestId === undefined) return;
      void Promise.resolve(answers[method]?.(params) ?? {}).then((result) =>
        p.print({ jsonrpc: "2.0", id: requestId, result }),
      );
    });
  };

type PiCommand = { id: string; type: string; message?: string; value?: string };
type PiHandler = (
  event: { toolName: string; input: Record<string, unknown> },
  ctx: { cwd: string; ui: { input(title: string): Promise<string | undefined> } },
) => Promise<{ block?: boolean } | undefined>;

const pi =
  (world: CliWorld): Program =>
  (p) =>
    void runPi(world, p);

/** Pi asks nothing itself: it runs the gate extension the adapter wrote, here the real one, before each tool call. */
async function runPi(world: CliWorld, p: Running) {
  if (p.args[0] === "auth") {
    p.print({ status: "not_ready", provider: "anthropic", reason: "credentials_not_configured" });
    return p.exit(1);
  }
  const asked = new Asked<string | undefined>();
  const handlers: PiHandler[] = [];
  const commands: string[] = [];
  const sessionId = randomUUID();
  const model = { provider: "scripted", id: "scripted", name: "Scripted", reasoning: false };
  async function turn(text: string) {
    world.heard.push({ session: sessionId, text });
    const event = (type: string, delta?: string) =>
      p.print({ type: "message_update", assistantMessageEvent: { type, delta } });
    await world.script({
      text,
      session: sessionId,
      use: noTools,
      edit: noEdits,
      fail: noFailures,
      say(words) {
        event("text_start");
        event("text_delta", words);
      },
      async run(command) {
        const call = { toolName: "bash", input: { command } };
        p.print({ type: "tool_execution_start", toolName: "bash", args: call.input });
        const input = (title: string) =>
          asked.ask((id) => p.print({ type: "extension_ui_request", id, method: "input", title }));
        for (const handler of handlers)
          if ((await handler(call, { cwd: p.cwd, ui: { input } }))?.block) return false;
        world.ran.push(command);
        return true;
      },
    });
    p.print({ type: "message_end", message: { role: "assistant", stopReason: "stop" } });
    p.print({ type: "agent_settled" });
  }
  const answers: Record<string, () => unknown> = {
    get_commands: () => ({
      commands: world.piGate ? commands.map((name) => ({ name, source: "extension" })) : [],
    }),
    get_state: () => ({ sessionId, model }),
    get_available_models: () => ({ models: [model] }),
    get_session_stats: () => ({
      tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      cost: 0,
    }),
    set_model: () => model,
    prompt: () => ({ disposition: "started" }),
  };
  // Before the gate loads, as Pi reads its stdin only once every extension has.
  const early: PiCommand[] = [];
  let ready = false;
  const receive = (m: PiCommand) => {
    if (m.type === "extension_ui_response") return asked.answer(m.id, m.value);
    p.print({ id: m.id, type: "response", success: true, data: answers[m.type]?.() });
    if (m.type === "prompt") void turn(m.message ?? "");
  };
  p.onMessage((m: PiCommand) => (ready ? receive(m) : void early.push(m)));
  for (const [i, path] of p.args.entries()) {
    if (p.args[i - 1] !== "-e" || path.startsWith("builtin:")) continue;
    const { default: extension } = (await import(path)) as { default: (pi: object) => void };
    // The gate reads its own process's environment, which here is the host's.
    process.env[PI_GATE_ENV] = defined(p.env[PI_GATE_ENV], PI_GATE_ENV);
    extension({
      on: (_event: string, handler: PiHandler) => handlers.push(handler),
      registerCommand: (name: string) => commands.push(name),
      registerMcpServer: () => {},
      getAllTools: () => [],
    });
  }
  ready = true;
  for (const m of early) receive(m);
}

const CLIS = { claude, codex, antigravity: acp("antigravity"), opencode: acp("opencode"), pi };

/** Puts the five CLIs in `dir`, each an empty file the host can find, and returns the program behind each path. */
export function installClis(dir: string, world: CliWorld) {
  const paths = {} as Record<HarnessId, string>;
  const installed = new Map<string, Program>();
  for (const harness of Object.keys(CLIS) as HarnessId[]) {
    const path = join(dir, harness);
    writeFileSync(path, "");
    const run = CLIS[harness](world);
    paths[harness] = path;
    installed.set(path, (p) => {
      world.starts.push({ harness, args: p.args, env: p.env, handed: p.handed });
      if (p.args[0] !== "--version") return run(p);
      p.print(harness === "claude" ? "2.1.0 (Claude Code)" : HARNESSES[harness].cli.version);
      p.exit(0);
    });
  }
  return { paths, installed };
}
