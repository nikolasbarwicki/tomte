import type { Database } from "bun:sqlite";

import { DEFAULT_EFFORT, HarnessId, type Bot } from "@tomte/contract/events";

import { listBots, ownerMessageTimes } from "../bots/index.ts";
import type { HarnessDirectory } from "../harness/index.ts";

/** Why no bot can be created now, in words for the owner. */
export class NoHarness extends Error {}

/** What a new bot runs on, waiting for the CLIs it has to ask; throws `NoHarness` when none can run it. */
export type NewBotSettings = (need?: {
  backgroundTasks: boolean;
}) => Promise<Pick<Bot, "harness" | "model" | "effort">>;

/** The harness of the bot the owner last wrote to; while they have written to none, of the newest bot. */
function lastUsed(dataRoot: string, db: Database): HarnessId | undefined {
  const written = ownerMessageTimes(db);
  const bots = listBots(dataRoot);
  const writtenTo = bots.filter((b) => written.has(b.id));
  const at = (b: Bot) => written.get(b.id) ?? b.createdAt;
  return (writtenTo.length > 0 ? writtenTo : bots).sort((a, b) => at(b) - at(a))[0]?.harness;
}

export function createNewBotSettings(o: {
  dataRoot: string;
  db: Database;
  harnesses: HarnessDirectory;
}): NewBotSettings {
  return async (need) => {
    const claudeOnly = need?.backgroundTasks === true;
    // The last used harness first; when it is ready no other is asked, or waited for.
    const [first = "claude", ...others] = claudeOnly
      ? (["claude"] as const)
      : new Set([lastUsed(o.dataRoot, o.db) ?? "claude", ...HarnessId.options]);
    let catalog = await o.harnesses.get(first);
    if (!catalog.available) {
      const asked = others.map((id) => o.harnesses.get(id));
      for (const next of asked) {
        catalog = await next;
        if (catalog.available) break;
      }
    }
    const model = catalog.models.find((m) => m.id === catalog.defaultModel) ?? catalog.models[0];
    if (!catalog.available || !model)
      throw new NoHarness(
        need?.backgroundTasks
          ? "Background tasks need Claude, installed and signed in. Set it up in Settings, Models, then try again."
          : "No agent is ready on this host, so a bot could not run. Set one up in Settings, Models, then try again.",
      );
    return { harness: catalog.id, model: model.id, effort: model.defaultEffort ?? DEFAULT_EFFORT };
  };
}
