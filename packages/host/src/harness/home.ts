import { mkdirSync } from "node:fs";
import { join } from "node:path";

import type { HarnessId } from "@tomte/contract/events";

/**
 * The private configuration folder of a harness's CLI under the data root, created readable by the owner only. The CLI runs with it
 * instead of the owner's own, so a bot inherits none of the owner's MCP servers, rules, hooks or skills.
 */
export function harnessHome(dataRoot: string, id: HarnessId): string {
  const home = join(dataRoot, "harness", id, "home");
  mkdirSync(home, { recursive: true, mode: 0o700 });
  return home;
}
