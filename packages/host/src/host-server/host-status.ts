import { HarnessId } from "@tomte/contract/events";
import {
  problemsOf,
  sentHostStatus,
  type HarnessStatus,
  type HostStatus,
  type SentHostStatus,
} from "@tomte/contract/host-status";

import { HARNESSES, VERSION, type ClaudeAccess, type HarnessDirectory } from "../harness/index.ts";
import type { HostConfig } from "../platform/config.ts";
import type { Upkeep } from "../upkeep/index.ts";

/** The one value that says what this host is and what is wrong with it, composed from the facts their owners keep. It asks no CLI. */
export function createHostStatus(o: {
  config: HostConfig;
  claude: ClaudeAccess;
  harnesses: Pick<HarnessDirectory, "state">;
  /** The harnesses the host's bots run on. */
  used: () => ReadonlySet<HarnessId>;
  upkeep: Upkeep;
}): {
  current(): HostStatus;
  /** A status, by default the current one, as the page's stream carries it. */
  event(status?: HostStatus): { type: "host-status"; status: SentHostStatus };
} {
  const claudeStatus = (): HarnessStatus => {
    const { state, ...rest } = o.claude.status();
    return {
      name: HARNESSES.claude.name,
      ...rest,
      state: !o.claude.cli() ? "missing" : state === "signed-in" ? "ready" : state,
    };
  };
  const harnessStatus = (id: HarnessId): HarnessStatus =>
    id === "claude" ? claudeStatus() : { name: HARNESSES[id].name, state: o.harnesses.state(id) };
  const current = (): HostStatus => {
    const harnesses = Object.fromEntries(
      HarnessId.options.map((id) => [id, harnessStatus(id)]),
    ) as Record<HarnessId, HarnessStatus>;
    const update = o.upkeep.status();
    const offer = o.upkeep.rollbackOffer();
    return {
      version: VERSION,
      mode: o.config.mode,
      harnesses,
      update,
      autoUpdate: o.upkeep.autoUpdate(),
      problems: problemsOf(harnesses, o.used(), update),
      ...(offer?.kind === "rollback" && { rollbackTo: offer.version }),
      ...(offer?.kind === "restore" && {
        restoreTo: { version: offer.version, snapshotAt: offer.snapshotAt },
      }),
    };
  };
  return {
    current,
    event: (status = current()) => ({
      type: "host-status",
      status: sentHostStatus(status, o.claude.status()),
    }),
  };
}
