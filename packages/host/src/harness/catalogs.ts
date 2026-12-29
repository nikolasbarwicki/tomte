import { tmpdir } from "node:os";

import type { HarnessCatalog, HarnessModel } from "@tomte/contract/api";
import {
  ClaudeModel,
  DEFAULT_EFFORT,
  DEFAULT_MODEL,
  EffortLevel,
  HarnessId,
} from "@tomte/contract/events";

import { discoverCatalog } from "./acp.ts";
import { antigravityProfile } from "./antigravity.ts";
import type { ClaudeAccess } from "./claude-access.ts";
import type { ResolvedCli } from "./cli.ts";
import { harnessHome } from "./home.ts";

/** What each harness offers a bot, as `/api/harnesses` and the model, effort and harness pickers read it. */
export interface HarnessCatalogSource {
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
 * The catalogs of the harnesses. Claude's is fixed: its models are the CLI's aliases, and it is available unless the sign-in
 * is known to be gone. Antigravity's is what `agy` offers, asked once and kept after the first answer; a failed ask (no `agy`,
 * signed out) is reported and asked again next time.
 */
export function createHarnessCatalogs(o: {
  claude: ClaudeAccess;
  cli: ResolvedCli;
  dataRoot: string;
  /** Where `agy` is; undefined while it is not installed. */
  antigravity: () => string | undefined;
  log: (line: string) => void;
}): HarnessCatalogSource {
  let antigravity: HarnessCatalog | undefined;
  let asking: Promise<HarnessCatalog> | undefined;
  const unavailable = (detail: string): HarnessCatalog => ({
    id: "antigravity",
    name: antigravityProfile.name,
    available: false,
    detail,
    models: [],
    defaultModel: null,
    backgroundTasks: false,
  });

  async function askAntigravity(): Promise<HarnessCatalog> {
    const path = o.antigravity();
    if (!path) return unavailable(`agy is not installed. ${antigravityProfile.connect}`);
    try {
      const { models, defaultModel } = await discoverCatalog({
        name: antigravityProfile.name,
        path,
        args: antigravityProfile.args(harnessHome(o.dataRoot, "antigravity")),
        env: antigravityProfile.env(),
        cwd: tmpdir(),
        log: o.log,
      });
      if (models.length === 0) return unavailable(`${path} offers no models`);
      antigravity = { ...unavailable(path), available: true, models, defaultModel };
      return antigravity;
    } catch (e) {
      return unavailable(`${(e as Error).message}. ${antigravityProfile.connect}`);
    }
  }

  const catalogs: Record<HarnessId, () => Promise<HarnessCatalog>> = {
    claude: async () => ({
      id: "claude",
      name: "Claude",
      available: o.claude.status().state !== "signed-out",
      detail: `${o.cli.path} (${o.cli.source})`,
      models: CLAUDE_MODELS,
      defaultModel: DEFAULT_MODEL,
      backgroundTasks: true,
    }),
    antigravity: () => {
      if (antigravity) return Promise.resolve(antigravity);
      asking ??= askAntigravity().finally(() => (asking = undefined));
      return asking;
    },
  };
  return {
    get: (id) => catalogs[id](),
    list: () => Promise.all(HarnessId.options.map((id) => catalogs[id]())),
  };
}
