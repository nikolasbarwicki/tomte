import type { HarnessCatalog, HarnessModel, ModelProvider } from "@tomte/contract/api";
import {
  ClaudeModel,
  DEFAULT_EFFORT,
  DEFAULT_MODEL,
  EffortLevel,
  HarnessId,
} from "@tomte/contract/events";
import type { HarnessState } from "@tomte/contract/host-status";

import { harnessEnv } from "./adapter-env.ts";
import type { HarnessProbe } from "./adapter.ts";
import type { ClaudeAccess } from "./claude-access.ts";
import { cliVersion, forgetCliVersions, resolveCli } from "./cli.ts";
import { fixStep } from "./fix-step.ts";
import { harnessHome } from "./home.ts";
import { cliRoot, installCli } from "./install.ts";
import { HARNESSES, type AdapterId, type Harnesses } from "./registry.ts";

/** What an adapter's card in Settings shows of its CLI. */
type HarnessCard = Pick<
  ModelProvider,
  "status" | "detail" | "models" | "cliVersion" | "install" | "untested" | "checking"
> & {
  /** Whether a CLI was found, so there is something to sign in. */
  found: boolean;
};

/** Where each harness is and what it offers a bot, as `/api/harnesses`, the pickers and the Settings cards read it. */
export interface HarnessDirectory {
  /** The adapter's CLI; undefined while it is not installed. */
  path(id: AdapterId): string | undefined;
  get(id: HarnessId): Promise<HarnessCatalog>;
  /** Every harness's catalog, in `HarnessId` order. */
  list(): Promise<HarnessCatalog[]>;
  /** The card's state as known now: it never waits, and starts the probe it says it is `checking`. */
  card(id: AdapterId): HarnessCard;
  /** Forgets the kept answers of the harnesses that were not ready, or of all, so the next ask really checks. */
  forget(which: "unready" | "all"): void;
  /** Starts installing the harness's pinned CLI, or joins the install that runs; false when the harness cannot be installed. */
  install(id: HarnessId): boolean;
  /** Claude's `install` as its card shows it. */
  claudeInstall(): ModelProvider["install"];
  /** What is known of an adapter's harness now, without asking its CLI; `unknown` until a probe has answered. */
  state(id: AdapterId): HarnessState;
  /** Asks each of `ids` that has a CLI no probe has answered for. */
  probe(ids: Iterable<AdapterId>): void;
  /** Drops the answer kept for a harness and asks again, after its sign-in seemed to be gone. */
  recheck(id: AdapterId): void;
  /** Calls `listener` after every probe that answered; returns the way to stop. */
  onChange(listener: () => void): () => void;
}

const CLAUDE_MODEL_NAMES: Record<ClaudeModel, string> = {
  opus: "Opus",
  sonnet: "Sonnet",
  haiku: "Haiku",
};

const EFFORT_NAMES: Record<EffortLevel, string> = {
  low: "Low",
  medium: "Medium",
  high: "High",
  xhigh: "X-high",
  max: "Max",
};

/** Every Claude model takes every effort level. */
export const CLAUDE_MODELS: HarnessModel[] = ClaudeModel.options.map((id) => ({
  id,
  name: CLAUDE_MODEL_NAMES[id],
  efforts: EffortLevel.options.map((e) => ({ id: e, name: EFFORT_NAMES[e] })),
  defaultEffort: DEFAULT_EFFORT,
}));

const SETTINGS = "Its row in Settings, under Models, has the details.";

const LOCAL_ONLY =
  "Remote mode runs bots on Claude Code only: no other harness can confine a bot's shell";

/** The version number inside a `--version` line such as `codex-cli 0.180.0`, else the line. */
const versionNumber = (line: string) => /\d+\.\d+\.\d+(-[\w.]+)?/.exec(line)?.[0] ?? line;

/** The last probe of an installed CLI. */
interface Answer {
  path: string;
  /** What `--version` printed, as `versionNumber` reads it; null when it did not answer. */
  version: string | null;
  status: "connected" | "disconnected" | "failed";
  /** The reason it is not ready, else the CLI's path. */
  detail: string;
  catalog: HarnessCatalog;
}

/**
 * The harnesses as this host has them. Claude's catalog is fixed: its models are the CLI's aliases, and it is available unless
 * the sign-in is known to be gone. Any other is what its CLI offers, asked once and kept after it is ready; a failed ask
 * (not installed, signed out) is reported and asked again next time.
 */
export function createHarnessDirectory(o: {
  claude: ClaudeAccess;
  dataRoot: string;
  /** The adapters' CLIs, in place of the installed ones; one left out counts as not installed. */
  paths: Partial<Record<AdapterId, string>> | undefined;
  log: (line: string) => void;
  /** The harnesses offered; the registry's when omitted. */
  harnesses?: Harnesses;
  /** How releases are downloaded; the global `fetch` when omitted. */
  fetch?: typeof fetch;
  /** Remote mode: every adapter is unavailable, and none is probed or installed. */
  remote?: boolean;
}): HarnessDirectory {
  const harnesses = o.harnesses ?? HARNESSES;
  const path = (id: AdapterId) =>
    o.paths ? o.paths[id] : resolveCli(o.dataRoot, harnesses[id])?.path;

  const claudeCatalog = async (): Promise<HarnessCatalog> => {
    const cli = o.claude.cli();
    const state = cli && (await o.claude.checked()).state;
    const { name, frontModel = null } = harnesses.claude;
    return {
      id: "claude",
      name,
      available: cli !== undefined && state !== "signed-out",
      detail: !cli
        ? `claude is not installed. ${fixStep(name, "install it")}`
        : state === "signed-out"
          ? `Claude is not signed in. ${fixStep(name, "sign in")}`
          : `${cli.path} (${cli.source})`,
      models: CLAUDE_MODELS,
      defaultModel: DEFAULT_MODEL,
      // Not one of the aliases a bot may pick, so it is not looked for among them.
      frontModel: frontModel && { ...frontModel, name: "Haiku" },
    };
  };

  const unavailable = (id: AdapterId, detail: string): HarnessCatalog => ({
    id,
    name: harnesses[id].name,
    available: false,
    detail,
    models: [],
    defaultModel: null,
    frontModel: null,
  });

  const answers = new Map<AdapterId, Answer>();
  /** The last answer of each, kept while it is asked again, so its state does not flicker to `unknown`. */
  const seen = new Map<AdapterId, Answer>();
  const asking = new Map<AdapterId, Promise<HarnessCatalog>>();
  const installing = new Set<HarnessId>();
  /** Why the last install failed, and the CLI found then: it stands until the install is retried or another CLI is found. */
  const failures = new Map<HarnessId, { reason: string; path: string | undefined }>();
  const failureOf = (id: HarnessId, found: string | undefined) => {
    const failure = failures.get(id);
    if (!failure || found === undefined || found === failure.path) return failure?.reason ?? null;
    failures.delete(id);
    return null;
  };
  const listeners = new Set<() => void>();

  async function probe(id: AdapterId, file: string): Promise<Answer> {
    const adapter = harnesses[id];
    // A home that cannot be created makes this harness unavailable, not the whole list.
    const [line, found] = await (async () =>
      Promise.all([
        cliVersion(file, harnessEnv(o.dataRoot, adapter)),
        adapter.probe({ path: file, home: harnessHome(o.dataRoot, id), log: o.log }),
      ]))().catch((e: Error): [null, HarnessProbe] => [
      null,
      { state: "failed", detail: e.message },
    ]);
    const answer = (status: Answer["status"], detail: string, catalog: HarnessCatalog): Answer => ({
      path: file,
      version: line === null ? null : versionNumber(line),
      status,
      detail,
      catalog,
    });
    if (found.state !== "ready")
      return answer(
        found.state === "failed" ? "failed" : "disconnected",
        found.detail,
        unavailable(
          id,
          `${found.detail.replace(/\.$/, "")}. ${
            found.state === "failed" ? SETTINGS : fixStep(adapter.name, "sign in")
          }`,
        ),
      );
    const { models, defaultModel } = found;
    if (models.length === 0) {
      const detail = `${file} offers no models`;
      return answer("failed", detail, unavailable(id, detail));
    }
    const fast = adapter.frontModel;
    const front = models.find((m) => m.id === fast?.id);
    return answer("connected", file, {
      ...unavailable(id, file),
      available: true,
      models,
      defaultModel,
      frontModel: front && fast ? { ...fast, name: front.name } : null,
    });
  }

  /** Probes `file`, or joins the probe that runs. An answer to a forgotten ask is not kept. */
  function ask(id: AdapterId, file: string): Promise<HarnessCatalog> {
    const running = asking.get(id);
    if (running) return running;
    const pending: Promise<HarnessCatalog> = probe(id, file).then((answer) => {
      if (asking.get(id) === pending) {
        asking.delete(id);
        answers.set(id, answer);
        seen.set(id, answer);
        for (const l of listeners) l();
      }
      return answer.catalog;
    });
    asking.set(id, pending);
    return pending;
  }

  const get = (id: HarnessId): Promise<HarnessCatalog> => {
    if (id === "claude") return claudeCatalog();
    if (o.remote) return Promise.resolve(unavailable(id, LOCAL_ONLY));
    const file = path(id);
    const kept = answers.get(id);
    if (kept?.path === file && kept?.catalog.available) return Promise.resolve(kept.catalog);
    if (file) return ask(id, file);
    const { cli, name } = harnesses[id];
    return Promise.resolve(
      unavailable(id, `${cli.binary} is not installed. ${fixStep(name, "install it")}`),
    );
  };

  /** A path variable names the CLI, so a managed copy would never be used. */
  const installable = (id: AdapterId) => {
    const { source, pathVar } = harnesses[id].cli;
    return !o.remote && source !== undefined && !process.env[pathVar];
  };

  const state = (id: AdapterId): HarnessState => {
    if (o.remote) return "failed";
    const file = path(id);
    if (file === undefined) return "missing";
    const answer = answers.get(id) ?? seen.get(id);
    if (answer?.path !== file) return "unknown";
    if (answer.status === "connected") return "ready";
    return answer.status === "disconnected" ? "signed-out" : "failed";
  };

  const installState = (
    id: HarnessId,
    found: boolean,
    error: string | null,
  ): ModelProvider["install"]["state"] => {
    if (installing.has(id)) return "installing";
    if (error !== null) return "failed";
    return found ? "installed" : "missing";
  };

  const card = (id: AdapterId): HarnessCard => {
    const { cli } = harnesses[id];
    const file = path(id);
    // Installed or not, it is not available here: nothing about the CLI is told, so no page offers to check or install it.
    if (o.remote)
      return {
        found: false,
        status: "failed",
        detail: LOCAL_ONLY,
        models: [],
        cliVersion: null,
        checking: false,
        untested: false,
        install: { state: "missing", canInstall: false, version: cli.version, error: null },
      };
    const kept = answers.get(id);
    const answer = file !== undefined && kept?.path === file ? kept : undefined;
    if (file !== undefined && !answer) void ask(id, file);
    const checking = file !== undefined && !answer;
    const version = answer?.version ?? null;
    const error = failureOf(id, file);
    return {
      found: file !== undefined,
      status: answer?.status ?? (checking ? "unknown" : "disconnected"),
      detail: answer?.detail ?? file ?? "",
      models: answer?.catalog.models ?? [],
      cliVersion: version,
      checking,
      untested: version !== null && version !== cli.version,
      install: {
        state: installState(id, file !== undefined, error),
        canInstall:
          installable(id) && (file === undefined || (!checking && version !== cli.version)),
        version: cli.version,
        error,
      },
    };
  };

  /** Claude's managed copy follows the newest release, so it is installed only while there is no CLI at all, and has no version. */
  const claudeInstall = (): ModelProvider["install"] => {
    const file = o.claude.cli()?.path;
    const error = failureOf("claude", file);
    return {
      state: installState("claude", file !== undefined, error),
      canInstall: file === undefined,
      version: null,
      error,
    };
  };

  /** Drops what was learnt about a CLI that may have been replaced. */
  const replaced = (id: AdapterId) => {
    forgetCliVersions();
    answers.delete(id);
    seen.delete(id);
    asking.delete(id);
  };

  const install = (id: HarnessId): boolean => {
    if (id === "claude" ? o.claude.cli() !== undefined : !installable(id)) return false;
    if (installing.has(id)) return true;
    const { cli } = harnesses[id];
    const before = id === "claude" ? undefined : path(id);
    installing.add(id);
    failures.delete(id);
    void installCli({ ...cli, source: cli.source! }, cliRoot(o.dataRoot, id), { fetch: o.fetch })
      .then(
        () => {
          if (id === "claude") {
            installing.delete(id);
            void o.claude.recheck("installed");
            return;
          }
          replaced(id);
          const file = path(id);
          if (file) void ask(id, file);
        },
        (e: Error) => {
          const reason = e.message.split("\n")[0]!.slice(0, 200);
          o.log(`[harness] installing ${id} failed: ${reason}`);
          failures.set(id, { reason, path: before });
        },
      )
      .finally(() => installing.delete(id));
    return true;
  };

  return {
    path,
    get,
    list: () => Promise.all(HarnessId.options.map(get)),
    card,
    claudeInstall,
    state,
    probe(ids) {
      if (o.remote) return;
      for (const id of ids) {
        const file = path(id);
        if (file && answers.get(id)?.path !== file) void ask(id, file);
      }
    },
    recheck(id) {
      if (o.remote) return;
      answers.delete(id);
      const file = path(id);
      if (file) void ask(id, file);
    },
    onChange(listener) {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },
    forget(which) {
      if (which === "all") {
        forgetCliVersions();
        answers.clear();
        asking.clear();
      } else for (const [id, a] of answers) if (!a.catalog.available) answers.delete(id);
    },
    install,
  };
}
