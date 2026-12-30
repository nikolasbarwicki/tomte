// Shared whole-host setup for handoff tests: the real host server, the fake Claude CLI and MCP clients acting as bots.
// Each test file starts its own host with `startHandoffHost()` and stops it with `stop()`; `hostFlags` are command-line flags for the host's config and `ui` is the built web UI the client listener serves.
// The data root is a temp directory and the database is in memory, unless `hostFlags` carries `--data-root`: then the database is a file in that data root. `cwd` is the host's workspace directory inside the data root.
// The host runs the fake CLI through a wrapper script that names the fake's state directory on its command line, so the fake needs nothing from its environment.
// Antigravity bots run the fake ACP agent (`fake-acp.ts`) the same way, as do the Codex (`fake-codex.ts`), OpenCode
// (`fake-acp.ts`) and Pi (`fake-pi.ts`) a test asks for with `clis.installed`; each fake has a state directory of its own.
import { Database } from "bun:sqlite";
import { expect } from "bun:test";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";

import { createBot } from "../bots/index.ts";
import { HARNESSES, type AdapterId } from "../harness/index.ts";
import { createHostServer, type HostServer, type HostServerOptions } from "../host-server/index.ts";
import { parseHostConfig, type HostSystem } from "../platform/config.ts";
import { acquireDataRootLock, type DataRootLock } from "../platform/data-root-lock.ts";
import { migrate, openDb } from "../platform/db.ts";
import { memorySecrets } from "../platform/secrets.ts";
import { ensureWorkspace } from "../platform/workspace.ts";
import type { UiAssets } from "../ui/index.ts";
import { defined } from "./defined.ts";
import { asDevice, pairDevice } from "./paired-device.ts";

const FAKE_ENGINE = join(import.meta.dir, "fake-agent-browser.ts");
const FAKE_CLAUDE = join(import.meta.dir, "fake-claude.ts");
const FAKE_ACP = join(import.meta.dir, "fake-acp.ts");
/** The fake that stands in for each adapter's CLI. */
const FAKE_CLIS: Record<AdapterId, string> = {
  codex: join(import.meta.dir, "fake-codex.ts"),
  antigravity: FAKE_ACP,
  opencode: FAKE_ACP,
  pi: join(import.meta.dir, "fake-pi.ts"),
};
const ENV_KEYS = ["AGENT_BROWSER_PATH", "AGENT_BROWSER_EXECUTABLE_PATH"] as const;

/** Remote mode parses on Linux only; the data root is explicit, so tests on any OS can name it. */
const LINUX: HostSystem = { platform: "linux", home: tmpdir() };

export type ToolResult = { isError: boolean; text: string };
export type BotCaller = (name: string, args?: Record<string, unknown>) => Promise<ToolResult>;

/** An MCP call the fake Antigravity CLI makes; with `asks: false` it asks for no permission first. */
type AcpMcpCall = { server: string; tool: string; args?: Record<string, unknown>; asks?: false };

export interface HandoffHost {
  server: HostServer;
  /** The workspace directory the host runs every bot's Claude CLI in. */
  cwd: string;
  /** The data root the host runs on. */
  dataRoot: string;
  /** The host's database. */
  db: Database;
  /** Creates a bot; its first session id is its bot id. */
  createBot(name: string, purpose?: string): string;
  /** Names of the secrets the host holds in its (in-memory) secret store. */
  secretNames(): string[];
  /** An MCP client connected to the `bots` (default) or `routines` endpoint with a token from a fresh lease of it for `botId`. */
  actAs(
    botId: string,
    server?: "bots" | "routines",
  ): Promise<{ call: BotCaller; token: string; url: string; revoke(): void }>;
  /** Texts the fake CLI received for the bot's first session, oldest first. */
  messagesOf(botId: string): string[];
  /**
   * Every turn the fake CLI was given, oldest first: `task` when it was one of a session other than the bot's first, as each background
   * task has one of its own.
   */
  turns(botId: string): { sessionId: string; text: string; task: boolean }[];
  /** CLI launches the fake CLI recorded: the directory it ran in, the system prompt addition, the MCP servers it was given, the whole environment it started with, the credential it read from a descriptor, and its command line. */
  launches(): {
    pid: number;
    cwd: string;
    appendSystemPrompt?: string;
    mcpServers: Record<string, { url: string; headers: { Authorization: string } }>;
    env: Record<string, string>;
    /** What the fake CLI read from the descriptor the host named in the environment; absent when none was named. */
    credential?: { variable: string; token?: string; error?: string };
    argv: string[];
  }[];
  /** The `set_model` and `apply_flag_settings` control requests the fake CLI received, oldest first. */
  controls(): { subtype: string; model?: string; settings?: { effortLevel?: string } }[];
  /** The browser engine invocations the fake engine recorded, oldest first. */
  engineCalls(): { argv: string[] }[];
  /** From now on, every message the fake CLI receives makes it call the host's `remember` tool with this line. */
  rememberOnMessage(scope: "user" | "bot", line: string): void;
  /**
   * From now on, every message the fake CLI receives makes it call the host's `ask_user` tool with these arguments.
   * `claim.eventId` is the `event_id` it passes, `claim.delivered` makes it pass the external event wrapped in the message that triggered the call (as a bot following the host's instructions would), `claim.afterHold` makes the call wait until `release()`, and `claim.crash` makes the CLI exit with the question unanswered.
   */
  askOnMessage(
    question: string,
    options?: string[],
    claim?: { eventId?: string; delivered?: boolean; afterHold?: boolean; crash?: boolean },
  ): void;
  /** From now on, messages the fake CLI receives no longer make it call `ask_user`. */
  stopAsking(): void;
  /**
   * From now on, every message the fake CLI receives makes it call `tool` with `args` on the HTTP MCP server `server` of its own MCP config (`routines`, `bots`, `browser`), with the URL and bearer token that config holds, and record the result text in `toolResults()`.
   * Unlike `actAs`, this goes through what the host wrote for the CLI, so a passing call proves the lease carries the server and its token.
   */
  callOnMessage(server: string, tool: string, args?: Record<string, unknown>): void;
  /** From now on, messages the fake CLI receives no longer make it call an HTTP MCP server. */
  stopCalling(): void;
  /** An MCP client for server `server` of the launch-th CLI launch's own MCP config: the token that session was given. Closed on `restart()` and `stop()`. */
  asLaunched(launch: number, server: string): Promise<BotCaller>;
  /** From now on, every message the fake CLI receives makes it ask the host for permission to run `tool` with `input`, and record the host's answer (see `permissionResults`). */
  approveOnMessage(tool: string, input?: Record<string, unknown>): void;
  /** From now on, messages the fake CLI receives no longer ask for a tool permission. */
  stopApproving(): void;
  /** The text of each `ask_user`, `remember` or `callOnMessage` result the fake CLI got back from the host, oldest first. */
  toolResults(): string[];
  /**
   * Scripts what the fake CLI emits per user message (see the header of `fake-claude.ts` for the steps). Each script runs for one message; a message takes the first unused script whose `match` it contains.
   */
  loopScript(...scripts: { match?: string; steps: Record<string, unknown>[] }[]): void;
  /** Lets a script step `waitFor` the file `name` stop waiting. */
  allow(name: string): void;
  /** What the host's in-process MCP servers answered to the script's tool calls, oldest first. */
  loopCalls(): {
    server: string;
    tool: string;
    result?: { content: { text: string }[]; isError?: boolean };
  }[];
  /** What the host answered to the script's `canUseTool` steps, oldest first. */
  permissionResults(): {
    tool_name: string;
    response: { behavior?: string; message?: string; error?: string } | null;
  }[];
  /** Makes the Claude CLI findable on a host started with `clis.claude: "missing"`, as installing it or putting it on PATH would. */
  installClaude(): void;
  /** The executable the host runs as its Claude CLI, and what its `auth status` reports from now on. */
  readonly cliPath: string;
  setSignedIn(signedIn: boolean): void;
  /** The one long-lived token the fake CLI's pretend API refuses from now on (its turns fail `401 Invalid bearer token`, `auth status` still says signed in); undefined accepts every token again. */
  setInvalidToken(token: string | undefined): void;
  /** The exit code the fake's `auth login` returns from now on. */
  setLoginExit(code: number): void;
  /** Completes a waiting `auth login` the way the real CLI's local callback does, without a pasted code. */
  completeLoginCallback(): void;
  /** Whether the host finds the shell sandbox usable from now on; it starts out usable. */
  setSandboxAvailable(available: boolean): void;
  /** While held, a message the fake CLI receives keeps its turn running. */
  hold(): void;
  release(): void;
  /**
   * The cumulative session totals every result of the fake CLI carries from now on, as the real CLI's `total_cost_usd` and `modelUsage`
   * are: set a larger total before each turn, a smaller one to mimic `/clear`. With `error` the turn ends in an error result.
   */
  setUsage(usage: {
    cost: number;
    input?: number;
    output?: number;
    cacheRead?: number;
    cacheCreation?: number;
    error?: string;
  }): void;
  /** What the fake CLI answers to the experimental `get_usage` request from now on: the SDK's own answer shape, or `{ error }` to fail it. */
  setPlanUsage(answer: Record<string, unknown>): void;
  /** The client listener's URL: the web UI and `/api/*`. Follows `restart()`. */
  readonly clientUrl: string;
  /** The agent listener's URL: the browser and bots endpoints. Follows `restart()`. */
  readonly agentUrl: string;
  /** The device token of a device paired with this host; it survives `restart()`. */
  readonly deviceToken: string;
  /** Request headers that authenticate as that device, for `fetch` calls to the client listener. */
  readonly authHeaders: { authorization: string };
  /** POST to a host UI route on the client listener, as the web page does, from the paired device. */
  ui(path: string, body: object): Promise<Response>;
  /** Waits until `check` holds, then asserts it. */
  until(check: () => boolean, ms?: number): Promise<void>;
  /** Moves the clock that pairing codes expire by forward; nothing sleeps. It survives `restart()`. */
  advanceClock(ms: number): void;
  /** What the fake Antigravity CLI recorded, oldest first: launches, requests, permission outcomes and MCP tool results, by `type`. */
  acpCalls(): { type: string; [k: string]: unknown }[];
  /** What a harness's fake recorded, like `acpCalls`. */
  harnessCalls(id: AdapterId): { type: string; [k: string]: unknown }[];
  /** Lets a harness's fake go on from a script's `waitFor`. */
  harnessAllow(id: AdapterId, name: string): void;
  /** Scripts what the fake Antigravity CLI does per prompt (see the header of `fake-acp.ts`); `undefined` goes back to echoing. */
  acpScript(script?: {
    execute?: string;
    /** The folder the command names; the session's when left out. */
    cwd?: string | undefined;
    write?: { path: string; content: string };
    mcp?: AcpMcpCall | AcpMcpCall[];
    afterMcp?: AcpMcpCall;
    reply?: string;
    stopReason?: string;
    error?: string;
    /** Runs for one prompt only. */
    once?: boolean;
  }): void;
  /** Deletes the sessions the fake Antigravity CLI saved, as clearing `agy`'s history would. */
  acpForget(): void;
  /** Scripts the fake of an adapter's harness (see the header of its file); `undefined` goes back to echoing. */
  harnessScript(id: AdapterId, script?: object): void;
  /** Whether the host finds that adapter's CLI from now on. */
  setHarnessInstalled(id: AdapterId, installed: boolean): void;
  /** Whether that adapter's fake is signed in (Pi: has a provider) from now on; the host sees it when it next asks. */
  setHarnessSignedIn(id: AdapterId, signedIn: boolean): void;
  /** What that adapter's `--version` prints from now on; the pinned version when left out. */
  setHarnessVersion(id: AdapterId, version?: string): void;
  /** Closes the host and starts a new one on the same database and data root; `server` is replaced. `hostFlags` replaces the flags the host started with. */
  restart(hostFlags?: string[]): Promise<void>;
  stop(): Promise<void>;
}

export async function startHandoffHost(
  hostFlags: string[] = [],
  ui?: UiAssets,
  /** Stands in for the OS file manager, so a test sees what the host would reveal and never launches one. */
  reveal?: HostServerOptions["reveal"],
  /** Overrides for the host's timing, so a test need not wait out the defaults, the channel adapters it runs and where Telegram's API is. */
  timing?: Pick<
    HostServerOptions,
    | "frontIdleMs"
    | "channelAdapters"
    | "telegram"
    | "cards"
    | "notices"
    | "absenceCheckMs"
    | "lockedTools"
    | "google"
    | "claudeRecheckMs"
    | "parkAfterMs"
    | "upkeep"
  >,
  /** The environment the host's configuration is read from, such as `TOMTE_ASK_APPROVAL`. */
  env: Record<string, string> = {},
  /** Which CLIs the host finds: Claude and the fake `agy` when omitted, plus the adapters in `installed`. */
  clis: {
    claude?: "missing";
    agy?: "missing";
    signedOut?: boolean;
    installed?: Exclude<AdapterId, "antigravity">[];
  } = {},
): Promise<HandoffHost> {
  const saved = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
  const root = realpathSync(mkdtempSync(join(tmpdir(), "handoffs-test-")));
  const dataRoot = join(root, "ws");
  const fakeDir = join(root, "fake");
  const claudeDir = join(root, "claude");
  const acpDir = join(root, "acp");
  for (const d of [dataRoot, fakeDir, claudeDir, acpDir]) mkdirSync(d, { recursive: true });
  const chrome = join(root, "chrome");
  writeFileSync(chrome, "");
  process.env.AGENT_BROWSER_PATH = FAKE_ENGINE;
  process.env.AGENT_BROWSER_EXECUTABLE_PATH = chrome;
  const cliPath = join(root, "claude-wrapper");
  writeFileSync(
    cliPath,
    `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(FAKE_CLAUDE)} ${JSON.stringify(claudeDir)} "$@"\n`,
  );
  chmodSync(cliPath, 0o755);
  const fakes = {} as Record<AdapterId, { path: string; dir: string }>;
  for (const id of Object.keys(FAKE_CLIS) as AdapterId[]) {
    const dir = id === "antigravity" ? acpDir : join(root, id);
    const path = join(root, `${id}-wrapper`);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "version"), `${HARNESSES[id].cli.version}\n`);
    // An ACP agent says it is signed out by failing to start; Codex and Pi answer it themselves.
    writeFileSync(
      path,
      `#!/bin/sh\n[ "$1" = --version ] && exec cat ${JSON.stringify(join(dir, "version"))}\n` +
        `[ -e ${JSON.stringify(join(dir, "signed-out"))} ] && { echo "Error: not signed in; log in first" >&2; exit 1; }\n` +
        `exec ${JSON.stringify(process.execPath)} ${JSON.stringify(FAKE_CLIS[id])} ${JSON.stringify(dir)} "$@"\n`,
    );
    chmodSync(path, 0o755);
    fakes[id] = { path, dir };
  }
  // The host reads this object at every lookup, so a harness can be installed and removed while it runs.
  const harnessPaths: Partial<Record<AdapterId, string>> = {};
  const setHarnessInstalled = (id: AdapterId, installed: boolean) => {
    if (installed) harnessPaths[id] = fakes[id].path;
    else delete harnessPaths[id];
  };
  if (clis.agy !== "missing") setHarnessInstalled("antigravity", true);
  for (const id of clis.installed ?? []) setHarnessInstalled(id, true);
  const state = (id: AdapterId, file: string) => join(fakes[id].dir, file);

  let config = parseHostConfig(["--data-root", dataRoot, ...hostFlags], env, LINUX).config;
  const restoreEnv = () => {
    for (const k of ENV_KEYS)
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
  };
  let lock: DataRootLock;
  try {
    lock = acquireDataRootLock(config.dataRoot);
  } catch (e) {
    restoreEnv();
    rmSync(root, { recursive: true, force: true });
    throw e;
  }
  const cwd = ensureWorkspace(config.dataRoot);
  const secrets = memorySecrets();
  const db = hostFlags.includes("--data-root")
    ? await openDb(config.dataRoot, secrets)
    : migrate(new Database(":memory:"));
  let clock = Date.now();
  let sandboxAvailable = true;
  let claudeInstalled = clis.claude !== "missing";
  if (clis.signedOut) writeFileSync(join(claudeDir, "signed-out"), "");
  const startServer = () =>
    createHostServer({
      config,
      cli: () =>
        claudeInstalled ? { path: cliPath, source: "CLAUDE_PATH", needsShell: false } : undefined,
      harnessPaths,
      db,
      secrets,
      browser: { env: { FAKE_AGENT_BROWSER_DIR: fakeDir } },
      sandbox: () =>
        sandboxAvailable
          ? { status: "available" }
          : { status: "unavailable", reason: "no sandbox in this test" },
      ...(reveal !== undefined && { reveal }),
      ...timing,
      now: () => clock,
      ...(ui !== undefined && { ui }),
    });
  let server = await startServer().catch((e: unknown) => {
    lock.release();
    restoreEnv();
    rmSync(root, { recursive: true, force: true });
    throw e;
  });
  const deviceToken = pairDevice(server);
  const clients: Client[] = [];
  const lines = (file: string) =>
    existsSync(file)
      ? readFileSync(file, "utf8")
          .trim()
          .split("\n")
          .filter(Boolean)
          .map((l) => JSON.parse(l))
      : [];
  const connect = async (url: string, authorization: string): Promise<BotCaller> => {
    const client = new Client({ name: "test", version: "1.0.0" });
    await client.connect(
      new StreamableHTTPClientTransport(new URL(url), {
        requestInit: { headers: { Authorization: authorization } },
      }),
    );
    clients.push(client);
    return (name, args = {}) =>
      client.callTool({ name, arguments: args }).then((r) => ({
        isError: r.isError === true,
        text: (r.content as { text: string }[]).map((c) => c.text).join("\n"),
      }));
  };

  const host: HandoffHost = {
    get server() {
      return server;
    },
    get clientUrl() {
      return server.clientUrl;
    },
    get agentUrl() {
      return server.agentUrl;
    },
    deviceToken,
    secretNames: () => [...secrets.entries.keys()],
    authHeaders: asDevice(deviceToken),
    cwd,
    dataRoot: config.dataRoot,
    db,
    createBot: (name, purpose) => createBot(config.dataRoot, name, purpose).id,
    async actAs(botId, endpoint = "bots") {
      const lease = server[endpoint].lease(botId);
      const s = defined(lease.servers[0], "server");
      const call = await connect(s.url, `Bearer ${s.token}`);
      return { call, token: s.token, url: s.url, revoke: lease.release };
    },
    async asLaunched(launch, name) {
      const entry = defined(
        defined(host.launches()[launch], "launch").mcpServers[name],
        `${name} server`,
      );
      return connect(entry.url, entry.headers.Authorization);
    },
    messagesOf: (botId) =>
      lines(join(claudeDir, "messages.jsonl"))
        .filter((m: { sessionId: string }) => m.sessionId === botId)
        .map((m: { text: string }) => m.text),
    turns: (botId) =>
      lines(join(claudeDir, "messages.jsonl")).map((m: { sessionId: string; text: string }) => ({
        sessionId: m.sessionId,
        text: m.text,
        task: m.sessionId !== botId,
      })),
    launches: () => lines(join(claudeDir, "launches.jsonl")),
    controls: () => lines(join(claudeDir, "controls.jsonl")),
    engineCalls: () => lines(join(fakeDir, "calls.jsonl")),
    acpCalls: () => lines(join(acpDir, "calls.jsonl")),
    acpScript: (script) =>
      script === undefined
        ? rmSync(join(acpDir, "script.json"), { force: true })
        : writeFileSync(join(acpDir, "script.json"), JSON.stringify(script)),
    acpForget: () => rmSync(join(acpDir, "sessions"), { recursive: true, force: true }),
    harnessScript: (id, script) =>
      script === undefined
        ? rmSync(state(id, "script.json"), { force: true })
        : writeFileSync(state(id, "script.json"), JSON.stringify(script)),
    harnessCalls: (id) => lines(state(id, "calls.jsonl")),
    harnessAllow: (id, name) => writeFileSync(state(id, name), ""),
    setHarnessInstalled,
    setHarnessSignedIn(id, signedIn) {
      if (id === "codex")
        writeFileSync(state(id, "world.json"), JSON.stringify({ signedOut: !signedIn }));
      else if (id === "pi")
        writeFileSync(state(id, "accounts.json"), JSON.stringify(signedIn ? {} : { none: true }));
      else if (signedIn) rmSync(state(id, "signed-out"), { force: true });
      else writeFileSync(state(id, "signed-out"), "");
    },
    setHarnessVersion: (id, version) =>
      writeFileSync(state(id, "version"), `${version ?? HARNESSES[id].cli.version}\n`),
    rememberOnMessage: (scope, line) =>
      writeFileSync(join(claudeDir, "remember.json"), JSON.stringify({ scope, line })),
    askOnMessage: (question, options, claim) =>
      writeFileSync(
        join(claudeDir, "ask.json"),
        JSON.stringify({
          question,
          ...(options && { options }),
          ...(claim?.eventId !== undefined && { event_id: claim.eventId }),
          ...(claim?.delivered && { linkDelivered: true }),
          ...(claim?.afterHold && { afterHold: true }),
          ...(claim?.crash && { crash: true }),
        }),
      ),
    stopAsking: () => rmSync(join(claudeDir, "ask.json"), { force: true }),
    callOnMessage: (server, tool, args = {}) =>
      writeFileSync(join(claudeDir, "call.json"), JSON.stringify({ server, tool, args })),
    stopCalling: () => rmSync(join(claudeDir, "call.json"), { force: true }),
    approveOnMessage: (tool, input = {}) =>
      writeFileSync(join(claudeDir, "approve.json"), JSON.stringify({ tool, input })),
    stopApproving: () => rmSync(join(claudeDir, "approve.json"), { force: true }),
    toolResults: () =>
      lines(join(claudeDir, "tool-results.jsonl")).map(
        (m: { result: { content: { text: string }[] } }) => m.result.content[0]?.text ?? "",
      ),
    loopScript: (...scripts) =>
      writeFileSync(join(claudeDir, "loop.json"), JSON.stringify({ scripts })),
    allow: (name) => writeFileSync(join(claudeDir, name), ""),
    loopCalls: () => lines(join(claudeDir, "tool-results.jsonl")),
    permissionResults: () => lines(join(claudeDir, "permission-results.jsonl")),
    installClaude: () => {
      claudeInstalled = true;
    },
    cliPath,
    setSignedIn: (signedIn) =>
      signedIn
        ? rmSync(join(claudeDir, "signed-out"), { force: true })
        : writeFileSync(join(claudeDir, "signed-out"), ""),
    setLoginExit: (code) => writeFileSync(join(claudeDir, "login-exit"), String(code)),
    setInvalidToken: (token) =>
      token === undefined
        ? rmSync(join(claudeDir, "invalid-token"), { force: true })
        : writeFileSync(join(claudeDir, "invalid-token"), token),
    completeLoginCallback: () => writeFileSync(join(claudeDir, "login-callback"), ""),
    setSandboxAvailable: (available) => {
      sandboxAvailable = available;
    },
    hold: () => writeFileSync(join(claudeDir, "hold"), ""),
    setUsage: (usage) =>
      writeFileSync(
        join(claudeDir, "usage.json"),
        JSON.stringify({
          total_cost_usd: usage.cost,
          modelUsage: {
            fake: {
              inputTokens: usage.input ?? 0,
              outputTokens: usage.output ?? 0,
              cacheReadInputTokens: usage.cacheRead ?? 0,
              cacheCreationInputTokens: usage.cacheCreation ?? 0,
              costUSD: usage.cost,
            },
          },
          ...(usage.error !== undefined && { error: usage.error }),
        }),
      ),
    setPlanUsage: (answer) =>
      writeFileSync(join(claudeDir, "plan-usage.json"), JSON.stringify(answer)),
    release: () => rmSync(join(claudeDir, "hold"), { force: true }),
    advanceClock: (ms) => {
      clock += ms;
    },
    ui: (path, body) =>
      fetch(`${server.clientUrl}${path}`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          origin: server.clientUrl,
          ...asDevice(deviceToken),
        },
        body: JSON.stringify(body),
      }),
    async until(check, ms = 4000) {
      for (let i = 0; i < ms / 25 && !check(); i++) await Bun.sleep(25);
      expect(check()).toBe(true);
    },
    async restart(flags) {
      await Promise.all(clients.splice(0).map((c) => c.close()));
      await server.close();
      if (flags)
        config = parseHostConfig(["--data-root", config.dataRoot, ...flags], env, LINUX).config;
      server = await startServer();
    },
    async stop() {
      rmSync(join(claudeDir, "hold"), { force: true });
      await Promise.all(clients.splice(0).map((c) => c.close()));
      await server.close();
      lock.release();
      restoreEnv();
      rmSync(root, { recursive: true, force: true });
    },
  };
  return host;
}

/** The JSON a tool returned. */
export const parse = <T = Record<string, unknown>>(r: ToolResult) => JSON.parse(r.text) as T;
