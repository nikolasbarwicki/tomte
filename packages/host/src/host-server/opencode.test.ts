import { afterEach, describe, expect, test } from "bun:test";

import { startHandoffHost, type HandoffHost } from "../testing/test-host.ts";
import { watchEvents, type EventsWatch } from "../testing/watch-events.ts";

let host: HandoffHost | undefined;
let page: EventsWatch | undefined;

afterEach(async () => {
  page?.stop();
  page = undefined;
  await host?.stop();
  host = undefined;
});

describe("an OpenCode bot", () => {
  test.each(["grep", "glob"])(
    "a %s whose input is encoded twice asks the owner, and does not run when they refuse",
    async (name) => {
      host = await startHandoffHost(
        [],
        undefined,
        undefined,
        undefined,
        { TOMTE_ASK_APPROVAL: "1" },
        { installed: ["opencode"] },
      );
      const botId = host.createBot("Ada");
      expect((await host.ui("/api/open", { botId })).status).toBe(200);
      page = await watchEvents(host, { chatOf: botId });
      expect((await host.ui("/api/harness", { harness: "opencode" })).status).toBe(200);
      const value = JSON.stringify({ pattern: "key", path: "~/.ssh" });
      host.harnessScript("opencode", { requests: [{ name, kind: "search", rawInput: { value } }] });
      const cards = () => page!.events().filter((e) => e.type === "approve");

      expect((await host.ui("/api/send", { text: "look" })).status).toBe(200);
      await host.until(() => cards().length === 1, 8000);
      const card = cards()[0]!;
      expect(JSON.stringify(card)).toContain("~/.ssh");
      expect((await host.ui("/api/answer", { id: card.id, value: "deny" })).status).toBe(200);
      const outcome = () =>
        host!.harnessCalls("opencode").find((c) => c.type === "permission")?.outcome;
      await host.until(() => outcome() !== undefined, 8000);
      expect(outcome()).toEqual({ outcome: "selected", optionId: "reject" });
    },
  );
});
