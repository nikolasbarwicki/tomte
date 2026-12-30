import { afterEach, expect, setDefaultTimeout, test } from "bun:test";

import { HostStatusEvent, needsYou } from "@tomte/contract/host-status";

import { createBot } from "../bots/index.ts";
import { HostStatusEvent as MasterEvent } from "../testing/master-host-status.ts";
import { startHandoffHost, type HandoffHost } from "../testing/test-host.ts";
import { pageEvents } from "../testing/watch-events.ts";

// The test starts a whole host and runs a CLI several times.
setDefaultTimeout(60_000);

let host: HandoffHost | undefined;
afterEach(async () => {
  await host?.stop();
  host = undefined;
});

test("a desktop app one release older still reads the status, and a current one counts each problem once", async () => {
  host = await startHandoffHost([], undefined, undefined, undefined, undefined, {
    signedOut: true,
  });
  const h = host;
  h.setHarnessSignedIn("antigravity", false);
  h.createBot("Ada");
  createBot(h.dataRoot, "Bo", "", undefined, undefined, "", {
    harness: "antigravity",
    model: "fake-flash",
    effort: "high",
  });

  const problemsOfEvent = (e: unknown) => HostStatusEvent.safeParse(e).data?.status.problems;
  const events = await pageEvents(h, (seen) =>
    seen.some((e) => e.type === "host-status" && problemsOfEvent(e)?.length === 2),
  );
  const sent = events.filter((e) => e.type === "host-status").at(-1);

  const older = MasterEvent.parse(sent).status;
  expect(older.claude.state).toBe("signed-out");
  expect(older.problems).toEqual([{ kind: "claude-signed-out" }]);

  const current = HostStatusEvent.parse(sent).status;
  expect(current.problems).toEqual([
    { kind: "harness-signed-out", harness: "claude", name: "Claude" },
    { kind: "harness-signed-out", harness: "antigravity", name: "Antigravity" },
  ]);
  expect(needsYou([], current)).toBe(2);
});
