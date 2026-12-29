import type { HarnessId } from "@tomte/contract/events";

import type { HarnessAdapter, HarnessInfo } from "./adapter.ts";
import { antigravity } from "./antigravity.ts";
import { claude } from "./claude.ts";
import { codex } from "./codex.ts";
import { opencode } from "./opencode.ts";
import { pi } from "./pi.ts";

/** The harnesses the host drives through an adapter: every one but Claude Code. */
export type AdapterId = Exclude<HarnessId, "claude">;

/** Every harness, once. Adding one adds its id to `HarnessId` and its adapter here. */
export type Harnesses = { claude: HarnessInfo } & {
  [K in AdapterId]: HarnessAdapter & { id: K };
};

export const HARNESSES: Harnesses = { claude, codex, antigravity, opencode, pi };
