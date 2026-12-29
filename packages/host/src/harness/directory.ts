import type { HarnessCatalog, HarnessModel, ModelProvider } from "@tomte/contract/api";
import {
  ClaudeModel,
  DEFAULT_EFFORT,
  DEFAULT_MODEL,
  EffortLevel,
  HarnessId,
} from "@tomte/contract/events";

import { harnessEnv } from "./adapter-env.ts";
import type { HarnessProbe } from "./adapter.ts";
import type { ClaudeAccess } from "./claude-access.ts";
import { cliVersion, forgetCliVersions, resolveCli, type ResolvedCli } from "./cli.ts";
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
  /** Forgets the kept answers of the harnesses that were not ready, or of all, and failed installs, so the next ask really checks. */
  forget(which: "unready" | "all"): void;
  /** Starts installing the harness's pinned CLI, or joins the install that runs; false when the harness cannot be installed. */
  install(id: HarnessId): boolean;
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
const CLAUDE_MODELS: HarnessModel[] = ClaudeModel.options.map((id) => ({
  id,
  name: CLAUDE_MODEL_NAMES[id],
  efforts: EffortLevel.options.map((e) => ({ id: e, name: EFFORT_NAMES[e] })),
  defaultEffort: DEFAULT_EFFORT,
}));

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
  cli: ResolvedCli;
  dataRoot: string;
  /** The adapters' CLIs, in place of the installed ones; one left out counts as not installed. */
  paths: Partial<Record<AdapterId, string>> | undefined;
  log: (line: string) => void;
  /** The harnesses offered; the registry's when omitted. */
  harnesses?: Harnesses;
  /** How releases are downloaded; the global `fetch` when omitted. */
  fetch?: typeof fetch;
}): HarnessDirectory {
  const harnesses = o.harnesses ?? HARNESSES;
  const path = (id: AdapterId) =>
    o.paths ? o.paths[id] : resolveCli(o.dataRoot, harnesses[id])?.path;

  const claudeCatalog = async (): Promise<HarnessCatalog> => ({
    id: "claude",
    name: harnesses.claude.name,
    available: o.claude.status().state !== "signed-out",
    detail: `${o.cli.path} (${o.cli.source})`,
    models: CLAUDE_MODELS,
    defaultModel: DEFAULT_MODEL,
    backgroundTasks: harnesses.claude.traits.backgroundTasks,
  });

  const unavailable = (id: AdapterId, detail: string): HarnessCatalog => ({
    id,
    name: harnesses[id].name,
    available: false,
    detail,
    models: [],
    defaultModel: null,
    backgroundTasks: harnesses[id].traits.backgroundTasks,
  });

  const answers = new Map<AdapterId, Answer>();
  const asking = new Map<AdapterId, Promise<HarnessCatalog>>();
  const installing = new Set<AdapterId>();
  const failures = new Map<AdapterId, string>();

  async function probe(id: AdapterId, file: string): Promise<Answer> {
    const adapter = harnesses[id];
    const { connect } = adapter;
    const version = cliVersion(file, harnessEnv(o.dataRoot, adapter));
    // A home that cannot be created makes this harness unavailable, not the whole list.
    const found = await (async () =>
      adapter.probe({ path: file, home: harnessHome(o.dataRoot, id), log: o.log }))().catch(
      (e: Error): HarnessProbe => ({ state: "failed", detail: e.message }),
    );
    const line = await version;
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
        unavailable(id, `${found.detail}. ${connect}`),
      );
    const { models, defaultModel } = found;
    if (models.length === 0) {
      const detail = `${file} offers no models`;
      return answer("failed", detail, unavailable(id, detail));
    }
    return answer("connected", file, {
      ...unavailable(id, file),
      available: true,
      models,
      defaultModel,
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
      }
      return answer.catalog;
    });
    asking.set(id, pending);
    return pending;
  }

  const get = (id: HarnessId): Promise<HarnessCatalog> => {
    if (id === "claude") return claudeCatalog();
    const file = path(id);
    const kept = answers.get(id);
    if (kept?.path === file && kept?.catalog.available) return Promise.resolve(kept.catalog);
    if (file) return ask(id, file);
    const { cli, connect } = harnesses[id];
    return Promise.resolve(unavailable(id, `${cli.binary} is not installed. ${connect}`));
  };

  /** A path variable names the CLI, so a managed copy would never be used. */
  const installable = (id: AdapterId) => {
    const { source, pathVar } = harnesses[id].cli;
    return source !== undefined && !process.env[pathVar];
  };

  const card = (id: AdapterId): HarnessCard => {
    const { cli } = harnesses[id];
    const file = path(id);
    const kept = answers.get(id);
    const answer = file !== undefined && kept?.path === file ? kept : undefined;
    if (file !== undefined && !answer) void ask(id, file);
    const checking = file !== undefined && !answer;
    const version = answer?.version ?? null;
    const error = failures.get(id) ?? null;
    return {
      found: file !== undefined,
      status: answer?.status ?? (checking ? "unknown" : "disconnected"),
      detail: answer?.detail ?? file ?? "",
      models: answer?.catalog.models ?? [],
      cliVersion: version,
      checking,
      untested: version !== null && version !== cli.version,
      install: {
        state: installing.has(id)
          ? "installing"
          : error !== null
            ? "failed"
            : file === undefined
              ? "missing"
              : "installed",
        canInstall:
          installable(id) && (file === undefined || (!checking && version !== cli.version)),
        version: cli.version,
        error,
      },
    };
  };

  /** Drops what was learnt about a CLI that may have been replaced. */
  const replaced = (id: AdapterId) => {
    forgetCliVersions();
    answers.delete(id);
    asking.delete(id);
  };

  const install = (id: HarnessId): boolean => {
    if (id === "claude" || !installable(id)) return false;
    if (installing.has(id)) return true;
    const { cli } = harnesses[id];
    installing.add(id);
    failures.delete(id);
    void installCli({ ...cli, source: cli.source! }, cliRoot(o.dataRoot, id), { fetch: o.fetch })
      .then(
        () => {
          replaced(id);
          const file = path(id);
          if (file) void ask(id, file);
        },
        (e: Error) => {
          const reason = e.message.split("\n")[0]!.slice(0, 200);
          o.log(`[harness] installing ${id} failed: ${reason}`);
          failures.set(id, reason);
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
    forget(which) {
      failures.clear();
      if (which === "all") {
        forgetCliVersions();
        answers.clear();
        asking.clear();
      } else for (const [id, a] of answers) if (!a.catalog.available) answers.delete(id);
    },
    install,
  };
}
