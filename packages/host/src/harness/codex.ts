import { existsSync, readdirSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";

import type { HarnessModel } from "@tomte/contract/api";
import type { z } from "zod";

import { adapterEnv } from "./adapter-env.ts";
import type { HarnessAdapter, HarnessProbe, SessionSpec } from "./adapter.ts";
import {
  Account,
  AnyItem,
  CommandApproval,
  Config,
  Delta,
  FileApproval,
  Initialized,
  Item,
  ItemNotice,
  ModelPage,
  Requirements,
  SkillList,
  StdinNotice,
  Thread,
  TokenUsage,
  type Tokens,
  TurnCompleted,
  type TurnError,
  TurnStarted,
} from "./codex-protocol.ts";
import { JsonRpcChild, RpcError } from "./json-rpc-child.ts";
import type {
  CallDecision,
  HarnessSession,
  SessionHost,
  ToolCall,
  TurnEnd,
  TurnUsage,
} from "./session.ts";

const VERSION = "0.180.0";
const PROBE_MS = 15_000;
/** Where Codex reads machine-wide exec rules; an `allow` there runs a command without asking. */
const SYSTEM_RULES = "/etc/codex/rules";

const BILLING = [
  "OPENAI_API_KEY",
  "CODEX_API_KEY",
  "CODEX_ACCESS_TOKEN",
  "OPENAI_BASE_URL",
  "OPENAI_ORGANIZATION",
  "OPENAI_PROJECT",
  "OPENAI_IDENTITY_TOKEN_FILE",
  "AZURE_OPENAI_API_KEY",
  "CODEX_AUTHAPI_BASE_URL",
  "CODEX_REFRESH_TOKEN_URL_OVERRIDE",
  "CODEX_REVOKE_TOKEN_URL_OVERRIDE",
  "CODEX_OSS_BASE_URL",
];

/** Every feature that offers the model a tool Tomte cannot decide, runs something by itself, or leaves a process behind. */
const OFF = [
  "apps",
  "plugins",
  "remote_plugin",
  "hooks",
  "goals",
  "memories",
  "multi_agent",
  "multi_agent_v2",
  "image_generation",
  "view_image",
  "browser_use",
  "browser_use_external",
  "in_app_browser",
  "computer_use",
  "standalone_web_search",
  "request_permissions_tool",
  "exec_permission_approvals",
  "sleep_tool",
  "tool_suggest",
  "shell_snapshot",
  // With a terminal, what is written to a running command's stdin runs with no question.
  "unified_exec_tty",
  "skill_mcp_dependency_install",
  "daemon_auto_start",
  "daemon_updates",
  "workspace_dependencies",
  // A model that cannot be reached fails the turn instead of being retried for ever.
  "unbounded_connection_retries",
  "enable_request_compression",
];

/** `cwd` and every folder above it, as written and as the file system resolves it: the folders Codex may look up trust for. */
function untrustedProjects(cwd: string): string {
  const dirs = new Set<string>();
  for (let dir of [resolve(cwd), realpathSync(cwd)])
    for (; !dirs.has(dir); dir = dirname(dir)) dirs.add(dir);
  const entries = [...dirs].map((d) => `${JSON.stringify(d)}={trust_level="untrusted"}`);
  return `projects={${entries.join(",")}}`;
}

/**
 * The launch's `-c` overrides, which outrank every config file. An untrusted project's `.codex` (config, hooks, exec rules) is not
 * loaded; without the entry, `thread/start` would trust the workspace by itself.
 */
const launchArgs = (cwd: string) => [
  "app-server",
  ...[
    untrustedProjects(cwd),
    'sandbox_mode="danger-full-access"',
    'approvals_reviewer="user"',
    'web_search="disabled"',
    "agents.enabled=false",
    "project_doc_max_bytes=0",
    "allow_login_shell=false",
    "notify=[]",
    "skills.include_instructions=false",
    "skills.bundled.enabled=false",
    "tools.experimental_request_user_input={enabled=false}",
    "tools.update_plan={enabled=false}",
    "analytics.enabled=false",
    "feedback.enabled=false",
    "check_for_update_on_startup=false",
    ...OFF.map((f) => `features.${f}=false`),
  ].flatMap((o) => ["-c", o]),
];

function codexEnv(home: string) {
  const env = adapterEnv(BILLING, { CODEX_HOME: home, CODEX_SQLITE_HOME: home });
  delete env.CODEX_APP_SERVER_MANAGED_CONFIG_PATH;
  delete env.CODEX_PERMISSION_PROFILE;
  return env;
}

/**
 * The private folder is Tomte's: what Codex or a bot left there that would widen or redirect a session is removed. `config.toml`
 * can name the model provider the sign-in is sent to, `environments.toml` a program to run commands through.
 */
function cleanHome(home: string) {
  for (const name of [
    "config.toml",
    "environments.toml",
    "hooks.json",
    "rules",
    ".env",
    "AGENTS.md",
    "AGENTS.override.md",
  ])
    rmSync(join(home, name), { recursive: true, force: true });
}

/** Starts an app server and checks that it is the version whose behavior this adapter was written against. */
async function connect(rpc: JsonRpcChild, path: string) {
  const { userAgent } = Initialized.parse(
    await rpc.request("initialize", {
      clientInfo: { name: "tomte", title: "Tomte", version: "1" },
      capabilities: { experimentalApi: true },
    }),
  );
  rpc.notify("initialized");
  const version = /^[^/]*\/(\S+)/.exec(userAgent)?.[1];
  // 0.162.1 runs commands it considers safe (`cat`, `ls`, `git status`) without asking.
  if (version !== VERSION)
    throw new Error(
      `${path} is Codex ${version ?? userAgent}, and Tomte only knows that ${VERSION} asks before every command. Install Codex ${VERSION} from Settings, or point CODEX_PATH at it.`,
    );
}

const signedOut = async (rpc: JsonRpcChild) => {
  const a = Account.parse(await rpc.request("account/read", {}));
  return a.account === null && a.requiresOpenaiAuth;
};

const effortName = (id: string) =>
  id === "xhigh" ? "Extra high" : id.charAt(0).toUpperCase() + id.slice(1);

async function listModels(rpc: JsonRpcChild) {
  const models: HarnessModel[] = [];
  let defaultModel: string | null = null;
  let cursor: string | null = null;
  do {
    const page: z.infer<typeof ModelPage> = ModelPage.parse(
      await rpc.request("model/list", { cursor }),
    );
    for (const m of page.data) {
      if (m.hidden) continue;
      if (m.isDefault) defaultModel = m.model;
      const efforts = m.supportedReasoningEfforts.map(({ reasoningEffort: id }) => ({
        id,
        name: effortName(id),
      }));
      models.push({
        id: m.model,
        name: m.displayName,
        efforts,
        defaultEffort: efforts.length > 0 ? m.defaultReasoningEffort : null,
      });
    }
    cursor = page.nextCursor;
  } while (cursor !== null);
  return { models, defaultModel };
}

async function probe(o: {
  path: string;
  home: string;
  log: (line: string) => void;
}): Promise<HarnessProbe> {
  cleanHome(o.home);
  const rpc = new JsonRpcChild(
    {
      name: "Codex",
      path: o.path,
      args: launchArgs(tmpdir()),
      env: codexEnv(o.home),
      cwd: tmpdir(),
      log: o.log,
      ownsGroup: true,
    },
    { notified: () => {}, asked: () => undefined },
  );
  let late = false;
  const timer = setTimeout(() => {
    late = true;
    void rpc.close();
  }, PROBE_MS);
  try {
    await connect(rpc, o.path);
    if (await signedOut(rpc)) return { state: "signed-out", detail: "Codex is not signed in" };
    return { state: "ready", ...(await listModels(rpc)) };
  } catch (e) {
    const detail = late ? `Codex did not answer in ${PROBE_MS / 1000} s` : (e as Error).message;
    return { state: "failed", detail };
  } finally {
    clearTimeout(timer);
    void rpc.close();
  }
}

/**
 * Refuses a session in which something could run without the host: managed settings, a config layer besides the launch's flags that
 * says something, or an enabled project layer.
 */
async function refuseForeignConfig(rpc: JsonRpcChild, cwd: string) {
  const refuse = (what: string) => {
    throw new Error(
      `Tomte does not start Codex here: ${what}, which could run something without asking you.`,
    );
  };
  if (existsSync(SYSTEM_RULES) && readdirSync(SYSTEM_RULES).some((f) => f.endsWith(".rules")))
    refuse(`${SYSTEM_RULES} holds exec rules`);
  const { requirements } = Requirements.parse(await rpc.request("configRequirements/read"));
  if (requirements !== null) refuse("this computer has managed Codex requirements");
  const { layers } = Config.parse(await rpc.request("config/read", { cwd, includeLayers: true }));
  for (const { name, config, disabledReason } of layers) {
    if (name.type === "sessionFlags" || disabledReason) continue;
    if (name.type === "project") refuse("Codex trusts the project's own configuration");
    if (Object.keys(config).length > 0) refuse(`there is a ${name.type} Codex configuration`);
  }
}

/** The script of `/bin/zsh -c '<script>'`, which is how Codex words a command; anything else is shown whole. */
export function shellScript(command: string): string {
  const script = /^\/(?:usr\/)?bin\/(?:zsh|bash|sh) -l?c (.+)$/s.exec(command)?.[1];
  if (script === undefined) return command;
  let word = "";
  const part = /'([^']*)'|"((?:\\.|[^"\\])*)"|\\(.)|([^\s'"\\]+)/sy;
  while (part.lastIndex < script.length) {
    const m = part.exec(script);
    if (!m) return command;
    word += m[1] ?? m[2]?.replace(/\\([$`"\\\n])/g, "$1") ?? m[3] ?? m[4] ?? "";
  }
  return word;
}

/** A command as Tomte's rules see it; one that runs outside the workspace says where. */
function bashCall(
  command: string,
  cwd: string | null | undefined,
  workspace: readonly string[],
): ToolCall {
  const script = shellScript(command);
  const elsewhere = cwd && !workspace.includes(resolve(cwd));
  return {
    name: "Bash",
    input: { command: elsewhere ? `cd ${JSON.stringify(cwd)} || exit\n${script}` : script },
  };
}

type FileChange = Extract<Item, { type: "fileChange" }>;

/**
 * One `Write` for every path a change touches, with what is written: an approval is remembered by its input, so it must not cover
 * other content. A move is asked about at both ends.
 */
const fileCalls = (item: FileChange): ToolCall[] =>
  item.changes.flatMap(({ path, kind: { type: change, move_path: to }, diff }) => {
    const write = (file_path: string, written: string) => ({
      name: "Write",
      input: { file_path, change, diff: written },
    });
    return to ? [write(path, diff), write(to, `Moved from ${path}\n${diff}`)] : [write(path, diff)];
  });

const usageOf = (from: Tokens, to: Tokens): TurnUsage => {
  const cacheReadTokens = to.cachedInputTokens - from.cachedInputTokens;
  const cacheCreationTokens = to.cacheWriteInputTokens - from.cacheWriteInputTokens;
  return {
    inputTokens: to.inputTokens - from.inputTokens - cacheReadTokens - cacheCreationTokens,
    outputTokens: to.outputTokens - from.outputTokens,
    cacheReadTokens,
    cacheCreationTokens,
    costUsd: null,
  };
};

/** What a failed turn says, with what to do where the user can do something. */
function failureText({ message, codexErrorInfo: info }: TurnError): string {
  if (typeof info === "string" && /(usage|Spend)LimitExceeded$|^usageLimit/.test(info))
    return `Codex's usage limit is reached: ${message} Wait until it resets or change your ChatGPT plan, then send the message again.`;
  const status =
    typeof info === "object" && info !== null
      ? (Object.values(info)[0] as { httpStatusCode?: number | null } | undefined)?.httpStatusCode
      : undefined;
  if (info === "unauthorized" || status === 401) return `Codex needs a new sign-in: ${message}`;
  return message;
}

interface Turn {
  id: string | undefined;
  /** The thread's total when the turn began. */
  from: Tokens | undefined;
  to: Tokens | undefined;
  resolve: (end: TurnEnd) => void;
  reject: (e: Error) => void;
}

class CodexSession implements HarnessSession {
  nativeId = "";
  resumed = false;
  get ended() {
    return this.failed !== undefined;
  }
  private rpc: JsonRpcChild;
  /** The workspace as given and as the file system resolves it. */
  private readonly workspace: readonly string[];
  /** The skills the thread was opened with, all switched off. */
  private skillsOff = new Set<string>();
  private turn: Turn | undefined;
  private total: Tokens | undefined;
  private context: { tokens: number; max: number } | undefined;
  private models: HarnessModel[] = [];
  private model: string;
  private effort: string;
  /** The message whose text is streaming. */
  private block: string | undefined;
  /** The messages whose text arrived as deltas. */
  private readonly streamed = new Set<string>();
  /** The items Codex asked about; a command or change that ran without being here ends the session. */
  private readonly askedItems = new Set<string>();
  private readonly changes = new Map<string, FileChange>();
  private failed: Error | undefined;

  constructor(
    private readonly spec: SessionSpec,
    private readonly host: SessionHost,
  ) {
    this.model = spec.model;
    this.effort = spec.effort;
    this.workspace = [resolve(spec.cwd), realpathSync(spec.cwd)];
    this.rpc = this.launch();
  }

  /** An app server for this session; what an earlier one still says is ignored. */
  private launch(): JsonRpcChild {
    const { spec, host } = this;
    cleanHome(spec.home);
    const rpc: JsonRpcChild = new JsonRpcChild(
      {
        name: "Codex",
        path: spec.path,
        args: launchArgs(spec.cwd),
        env: { ...codexEnv(spec.home), ...spec.env },
        cwd: spec.cwd,
        log: host.log,
        ownsGroup: true,
      },
      {
        notified: (method, params) => {
          if (rpc !== this.rpc) return;
          // What cannot be read cannot be checked, and a throw here would reach the host's stdout handler.
          try {
            this.notified(method, params);
          } catch (e) {
            this.abort(
              new Error(`Codex sent a ${method} Tomte cannot read: ${(e as Error).message}`),
            );
          }
        },
        asked: (method, params) => this.asked(method, params),
        ended: (e) => {
          if (rpc === this.rpc) this.fail(e);
        },
      },
    );
    return rpc;
  }

  private async listSkills() {
    const { data } = SkillList.parse(
      await this.rpc.request("skills/list", { cwds: [this.spec.cwd], forceReload: true }),
    );
    return data.flatMap((d) => d.skills.map((s) => s.path));
  }

  /** Opens the thread on the running app server: the one to `resume`, else a new one, also when that one is lost and `orNew`. */
  async start(resume = this.spec.resume, orNew = true) {
    const { spec, rpc } = this;
    await connect(rpc, spec.path);
    if (await signedOut(rpc)) throw new Error("Codex is not signed in: it needs a sign-in");
    await refuseForeignConfig(rpc, spec.cwd);
    this.models = (await listModels(rpc)).models;
    // A `$name` in a message loads that skill, from the project or the user's own `~/.agents`, so every one is switched off.
    this.skillsOff = new Set(await this.listSkills());
    const params = {
      cwd: spec.cwd,
      model: spec.model,
      approvalPolicy: "untrusted",
      approvalsReviewer: "user",
      sandbox: "danger-full-access",
      developerInstructions: spec.instructions,
      config: {
        mcp_servers: Object.fromEntries(
          spec.servers.map((s) => [
            s.name,
            {
              url: s.url,
              http_headers: { Authorization: `Bearer ${s.token}` },
              // The gateway decides every call itself.
              default_tools_approval_mode: "approve",
              tool_timeout_sec: 86_400,
            },
          ]),
        ),
        "skills.config": [...this.skillsOff].map((path) => ({ path, enabled: false })),
      },
    };
    let opened: unknown;
    if (resume !== undefined)
      try {
        opened = await rpc.request("thread/resume", {
          ...params,
          threadId: resume,
          excludeTurns: true,
        });
        this.resumed = true;
      } catch (e) {
        if (!(orNew && e instanceof RpcError && e.message.includes("no rollout found"))) throw e;
        this.host.log(`[host] Codex has lost session ${resume}; starting a new one`);
      }
    opened ??= await rpc.request("thread/start", params);
    const thread = Thread.parse(opened);
    if (
      thread.approvalPolicy !== "untrusted" ||
      thread.approvalsReviewer !== "user" ||
      thread.instructionSources.length > 0
    )
      throw new Error(
        `Tomte does not start Codex here: the session opened with approval policy ${JSON.stringify(thread.approvalPolicy)}, reviewer ${thread.approvalsReviewer} and instruction files [${thread.instructionSources.join(", ")}].`,
      );
    this.nativeId = thread.thread.id;
  }

  private fail(e: Error) {
    this.failed ??= e;
    this.turn?.reject(this.failed);
    this.turn = undefined;
  }

  /** Ends the session: nothing more of it runs. */
  private abort(e: Error) {
    this.host.log(`[host] ${e.message}`);
    this.fail(e);
    void this.rpc.close();
  }

  /** Codex did something the host was not asked about. */
  private breach(what: string) {
    this.abort(new Error(`Codex ${what} without asking Tomte, so the session was ended.`));
  }

  private show(name: string, input: unknown) {
    this.block = undefined;
    this.host.emit({ type: "tool", name, input: JSON.stringify(input) });
  }

  private say(itemId: string, text: string) {
    if (this.block !== itemId) {
      this.block = itemId;
      this.host.emit({ type: "text_start" });
    }
    this.host.emit({ type: "delta", text });
  }

  private item(phase: "started" | "completed", raw: unknown) {
    const parsed = Item.safeParse(raw);
    if (!parsed.success) return this.breach(`ran a ${AnyItem.parse(raw).type} item`);
    const item = parsed.data;
    switch (item.type) {
      case "agentMessage":
        if (phase === "completed" && !this.streamed.delete(item.id) && item.text)
          this.say(item.id, item.text);
        return;
      case "commandExecution":
        if (phase === "started") {
          const { name, input } = bashCall(item.command, item.cwd, this.workspace);
          this.show(name, input);
        } else if (item.exitCode !== null && !this.askedItems.has(item.id))
          this.breach("ran a command");
        return;
      case "fileChange":
        if (phase === "started") {
          this.changes.set(item.id, item);
          for (const { name, input } of fileCalls(item)) this.show(name, input);
        } else if (item.status === "completed" && !this.askedItems.has(item.id))
          this.breach("changed a file");
        return;
      case "mcpToolCall": {
        if (phase !== "started") return;
        if (this.spec.servers.some((s) => s.name === item.server))
          return this.show(`mcp__${item.server}__${item.tool}`, item.arguments ?? {});
        // Codex's own listing of MCP resources names no server.
        if (item.server === "codex" && /^(list|read)_mcp_resource/.test(item.tool))
          return this.show(item.tool, item.arguments ?? {});
        return this.breach(`called the MCP server ${item.server}`);
      }
      case "contextCompaction":
        if (phase === "completed" && this.context)
          this.host.emit({ type: "compacted", trigger: "auto", preTokens: this.context.tokens });
        return;
      default:
        return;
    }
  }

  private notified(method: string, params: unknown) {
    if (this.failed) return;
    switch (method) {
      case "turn/started": {
        const n = TurnStarted.parse(params);
        if (n.threadId === this.nativeId && this.turn) this.turn.id = n.turn.id;
        return;
      }
      case "item/started":
      case "item/completed": {
        const n = ItemNotice.parse(params);
        if (n.threadId === this.nativeId)
          this.item(method === "item/started" ? "started" : "completed", n.item);
        return;
      }
      case "item/agentMessage/delta": {
        const n = Delta.parse(params);
        if (n.threadId !== this.nativeId) return;
        this.streamed.add(n.itemId);
        this.say(n.itemId, n.delta);
        return;
      }
      case "item/commandExecution/terminalInteraction": {
        const n = StdinNotice.parse(params);
        if (n.threadId === this.nativeId && n.stdin !== "" && n.stdin !== "\u0003")
          this.breach("wrote to a running command");
        return;
      }
      case "thread/tokenUsage/updated": {
        const n = TokenUsage.parse(params);
        if (n.threadId !== this.nativeId) return;
        const { total, last, modelContextWindow } = n.tokenUsage;
        // After a resume Codex sends the last request's usage again, under the turn it belonged to.
        if (this.turn && n.turnId === this.turn.id) {
          this.turn.from ??= this.total ?? {
            totalTokens: total.totalTokens - last.totalTokens,
            inputTokens: total.inputTokens - last.inputTokens,
            cachedInputTokens: total.cachedInputTokens - last.cachedInputTokens,
            cacheWriteInputTokens: total.cacheWriteInputTokens - last.cacheWriteInputTokens,
            outputTokens: total.outputTokens - last.outputTokens,
          };
          this.turn.to = total;
        }
        this.total = total;
        if (modelContextWindow !== null)
          this.context = { tokens: last.totalTokens, max: modelContextWindow };
        return;
      }
      case "turn/completed": {
        const n = TurnCompleted.parse(params);
        const turn = this.turn;
        if (n.threadId !== this.nativeId || !turn) return;
        this.turn = undefined;
        const usage = turn.from && turn.to ? usageOf(turn.from, turn.to) : null;
        const { status, error } = n.turn;
        turn.resolve(
          status === "completed"
            ? { end: "done", usage }
            : {
                end: "failed",
                reason: error ? failureText(error) : `turn ended: ${status}`,
                usage,
              },
        );
      }
    }
  }

  private asked(method: string, params: unknown): Promise<unknown> | undefined {
    switch (method) {
      case "item/commandExecution/requestApproval": {
        const a = CommandApproval.parse(params);
        this.askedItems.add(a.itemId);
        // `writeStdin` cannot happen without a terminal; a kind added later is refused with it.
        if (
          a.threadId !== this.nativeId ||
          !a.command ||
          (a.kind !== "command" && a.kind !== "humanCommand")
        )
          return Promise.resolve({ decision: "decline" });
        return this.decide(a.turnId, [bashCall(a.command, a.cwd, this.workspace)]);
      }
      case "item/fileChange/requestApproval": {
        const a = FileApproval.parse(params);
        this.askedItems.add(a.itemId);
        const item = this.changes.get(a.itemId);
        if (a.threadId !== this.nativeId || !item) return Promise.resolve({ decision: "decline" });
        return this.decide(a.turnId, fileCalls(item));
      }
      case "mcpServer/elicitation/request":
        return Promise.resolve({ action: "decline", content: null, _meta: null });
      default:
        return undefined;
    }
  }

  /**
   * Allows one call, this once, when the host allows every part of it. After a part that is parked the others are still asked about:
   * the owner then answers all at once, where a part at a time would use up each answer on a call that is declined. Codex's answer has no place for a reason, so the reason of a
   * denial is added to the running turn, ahead of the model's next request.
   */
  private async decide(turnId: string, calls: ToolCall[]) {
    let refused: Extract<CallDecision, { allow: false }> | undefined;
    for (const call of calls) {
      const d = await this.host.decide(call);
      if (!d.allow) refused = d;
      if (refused && !refused.parked) break;
    }
    if (refused) {
      await this.rpc
        .request("turn/steer", {
          threadId: this.nativeId,
          expectedTurnId: turnId,
          input: [{ type: "text", text: `Your tool call was denied. ${refused.message}` }],
        })
        .catch((e: Error) => this.host.log(`[host] Codex did not take the reason: ${e.message}`));
      return { decision: "decline" };
    }
    return { decision: "accept" };
  }

  async prompt(text: string): Promise<TurnEnd> {
    if (this.failed) throw this.failed;
    await this.switchOffNewSkills();
    this.block = undefined;
    this.streamed.clear();
    const { promise, resolve, reject } = Promise.withResolvers<TurnEnd>();
    const turn: Turn = { id: undefined, from: undefined, to: undefined, resolve, reject };
    this.turn = turn;
    const efforts = this.models.find((m) => m.id === this.model)?.efforts ?? [];
    this.rpc
      .request("turn/start", {
        threadId: this.nativeId,
        input: [{ type: "text", text }],
        model: this.model,
        ...(efforts.some((e) => e.id === this.effort) && { effort: this.effort }),
        approvalPolicy: "untrusted",
        approvalsReviewer: "user",
        sandboxPolicy: { type: "dangerFullAccess" },
      })
      .catch(reject);
    return promise;
  }

  /**
   * A skill made since the thread opened is on. The list of skills that are off is read only when a thread is loaded, so a new
   * app server resumes it.
   */
  private async switchOffNewSkills() {
    if ((await this.listSkills()).every((path) => this.skillsOff.has(path))) return;
    const old = this.rpc;
    this.rpc = this.launch();
    // The old one is gone before the thread is opened again: it may still be writing to it.
    await old.close();
    try {
      await this.start(this.nativeId, false);
    } catch (e) {
      // A thread without a turn is not saved yet, so there is nothing to resume.
      if (!(e instanceof RpcError && e.message.includes("no rollout found"))) throw e;
      throw new Error(
        "A skill appeared while Codex was starting, so Tomte did not send the message. Send it again.",
        { cause: e },
      );
    }
  }

  async configure(o: { model: string; effort: string }) {
    this.model = o.model;
    this.effort = o.effort;
  }

  async contextUsage() {
    return this.context && this.context.max > 0 ? this.context : undefined;
  }

  close() {
    void this.rpc.close();
  }
}

/** OpenAI's Codex over `codex app-server`, signed in with the user's ChatGPT plan in a private `CODEX_HOME`. */
export const codex: HarnessAdapter & { id: "codex" } = {
  id: "codex",
  name: "Codex",
  vendor: "OpenAI",
  traits: {
    confinesShell: false,
    searchesWeb: false,
    reportsPlanLimits: false,
    mcpCallLimitMs: null,
    denial: "continues",
  },
  // The one its catalog calls fast and affordable.
  frontModel: { id: "gpt-6-luna", effort: "low" },
  cli: {
    binary: "codex",
    pathVar: "CODEX_PATH",
    version: VERSION,
    source: {
      kind: "npm",
      package: ({ os, arch }) => ({ name: "@openai/codex", version: `${VERSION}-${os}-${arch}` }),
    },
  },
  loginArgs: ["login"],
  loginEnv(home) {
    cleanHome(home);
    return { CODEX_HOME: home };
  },
  billingEnv: BILLING,
  notes: {
    billing: "Billed to your ChatGPT plan: bots use its Codex limits.",
    terms:
      "Terms risk: sign-in uses your own ChatGPT plan on this computer. OpenAI allows that for personal, local use and not for a hosted or shared service. Whether your use is covered is your decision.",
  },
  connect: "Install Codex, then sign in with the command shown here.",
  probe,
  async open(spec, host) {
    spec.signal.throwIfAborted();
    const session = new CodexSession(spec, host);
    const stop = () => session.close();
    spec.signal.addEventListener("abort", stop);
    try {
      await session.start();
      return session;
    } catch (e) {
      session.close();
      throw e;
    } finally {
      spec.signal.removeEventListener("abort", stop);
    }
  },
};
