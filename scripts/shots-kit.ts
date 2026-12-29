// The demo bots' scripts for the fake Claude CLI's `loop.json` (see the header of packages/host/src/testing/fake-claude.ts for the steps):
// background tasks for the background-tasks bot, a reply for the hero animation and the routine runs. A message takes the first unused script
// whose `match` it contains, so the matches are distinctive and each script runs once.
// What the fake CLI does per message: the replies, the background tasks and the routine runs.
import { calls, startsTask, taskDoes } from "../packages/host/src/testing/background-tasks.ts";

/** The front answers the message that holds `match` and starts a researcher. */
const starts = (match: string, goal: string, text: string) => {
  const { steps } = startsTask(goal);
  return { match, steps: [{ text }, ...steps.slice(1, -1), { result: text }] };
};
export const REPORT =
  "Pgvector is enough up to about 5M rows; past that, Qdrant has the better latency.";
const reply = (match: string, text: string) => ({
  match,
  steps: [{ text }, { result: text }],
});

export const DEMO_SCRIPTS = [
  starts(
    "vector databases",
    "Compare three vector databases",
    "On it. I'll compare them and report back.",
  ),
  taskDoes("Compare three vector databases", [
    calls("record_progress", {
      phase: "Benchmarking query latency",
      finding: "Qdrant answers in 12 ms at 5M rows; pgvector needs 41 ms.",
      next: "Check the cost of each.",
    }),
    { waitFor: "never" },
  ]),
  starts("pricing page", "Summarize the pricing page changes", "Looking at the pricing page now."),
  taskDoes("Summarize the pricing page changes", [
    calls("record_progress", {
      phase: "Reading the changelog",
      finding: null,
      next: "Compare the tiers.",
    }),
    { waitFor: "never" },
  ]),
  starts("pgvector", "Is pgvector enough at our size?", "Checking pgvector against our numbers."),
  taskDoes("Is pgvector enough at our size?", [{ sleep: 200 }], REPORT),
  // The hero animation: Inbox answers one message.
  reply(
    "what needs me today",
    "Three things need you today:\n\n1. **Invoice from Lumen**, due Friday. I drafted a reply.\n2. **Dana** asked to move Thursday's call.\n3. **The Q3 budget** needs your sign-off.\n\nWant me to send the drafts?",
  ),
  // Routine runs (a scheduled run is a fresh session; the instruction is the match).
  reply("Check last night's deploys", "All 4 deploys went green. No rollbacks."),
  reply("Check last night's deploys", "3 of 4 deploys green; billing-api was rolled back."),
  reply("Check last night's deploys", "All 3 deploys went green. No rollbacks."),
];
