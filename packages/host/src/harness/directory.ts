import type { HarnessCatalog, HarnessModel } from "@tomte/contract/api";
import {
  ClaudeModel,
  DEFAULT_EFFORT,
  DEFAULT_MODEL,
  EffortLevel,
  HarnessId,
} from "@tomte/contract/events";

import type { HarnessProbe } from "./adapter.ts";
import type { ClaudeAccess } from "./claude-access.ts";
import { findCli, type ResolvedCli } from "./cli.ts";
import { harnessHome } from "./home.ts";
import { HARNESSES, type AdapterId } from "./registry.ts";

/** Where each harness is and what it offers a bot, as `/api/harnesses` and the model, effort and harness pickers read it. */
export interface HarnessDirectory {
  /** The adapter's CLI; undefined while it is not installed. */
  path(id: AdapterId): string | undefined;
  get(id: HarnessId): Promise<HarnessCatalog>;
  /** Every harness's catalog, in `HarnessId` order. */
  list(): Promise<HarnessCatalog[]>;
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

/**
 * The harnesses as this host has them. Claude's catalog is fixed: its models are the CLI's aliases, and it is available unless
 * the sign-in is known to be gone. Any other is what its CLI offers, asked once and kept after the first answer; a failed ask
 * (not installed, signed out) is reported and asked again next time.
 */
export function createHarnessDirectory(o: {
  claude: ClaudeAccess;
  cli: ResolvedCli;
  dataRoot: string;
  /** The adapters' CLIs, in place of the installed ones; one left out counts as not installed. */
  paths: Partial<Record<AdapterId, string>> | undefined;
  log: (line: string) => void;
}): HarnessDirectory {
  const path = (id: AdapterId) => (o.paths ? o.paths[id] : findCli(HARNESSES[id].cli));

  const claudeCatalog = async (): Promise<HarnessCatalog> => ({
    id: "claude",
    name: HARNESSES.claude.name,
    available: o.claude.status().state !== "signed-out",
    detail: `${o.cli.path} (${o.cli.source})`,
    models: CLAUDE_MODELS,
    defaultModel: DEFAULT_MODEL,
    backgroundTasks: HARNESSES.claude.traits.backgroundTasks,
  });

  const known = new Map<AdapterId, HarnessCatalog>();
  const asking = new Map<AdapterId, Promise<HarnessCatalog>>();

  async function ask(id: AdapterId): Promise<HarnessCatalog> {
    const adapter = HARNESSES[id];
    const { name, cli, connect, traits } = adapter;
    const catalog = (detail: string): HarnessCatalog => ({
      id,
      name,
      available: false,
      detail,
      models: [],
      defaultModel: null,
      backgroundTasks: traits.backgroundTasks,
    });
    const file = path(id);
    if (!file) return catalog(`${cli.binary} is not installed. ${connect}`);
    // A home that cannot be created makes this harness unavailable, not the whole list.
    const found = await (async () =>
      adapter.probe({ path: file, home: harnessHome(o.dataRoot, id), log: o.log }))().catch(
      (e: Error): HarnessProbe => ({ state: "failed", detail: e.message }),
    );
    if (found.state !== "ready") return catalog(`${found.detail}. ${connect}`);
    const { models, defaultModel } = found;
    if (models.length === 0) return catalog(`${file} offers no models`);
    const ready = { ...catalog(file), available: true, models, defaultModel };
    known.set(id, ready);
    return ready;
  }

  const get = (id: HarnessId): Promise<HarnessCatalog> => {
    if (id === "claude") return claudeCatalog();
    const ready = known.get(id);
    if (ready) return Promise.resolve(ready);
    const pending = asking.get(id) ?? ask(id).finally(() => asking.delete(id));
    asking.set(id, pending);
    return pending;
  };
  return { path, get, list: () => Promise.all(HarnessId.options.map(get)) };
}
