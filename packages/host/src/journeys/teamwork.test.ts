import { expect } from "bun:test";

import { setChatMode } from "../bots/index.ts";
import { journey, until, type JourneyHost } from "../testing/journey.ts";

const BRIEF =
  "Goal: find the cheapest flight. Context: none. Constraints: none. Deliverable: a price. Done when: you have it.";

journey("a background task gets its brief and reports once", async (start) => {
  const host = await start();
  const botId = host.createBot("Dev");
  setChatMode(host.dataRoot, botId, "background_tasks");
  await host.ok("/api/open", { botId });
  const page = await host.page();
  host.world.script = async (t) => {
    if (t.session !== botId) return t.say("EUR 120 via Lisbon");
    if (t.text.startsWith("find a flight")) {
      await t.use("loop", "start_task", { goal: "flight", brief: BRIEF, agent: "researcher" });
      t.say("On it.");
    }
  };
  await host.ok("/api/send", { text: "find a flight" });
  expect(await page.next("report")).toMatchObject({ text: "EUR 120 via Lisbon" });
  const front = () => host.world.heard.filter((h) => h.session === botId).map((h) => h.text);
  await until(() => front().length === 2);
  await host.idle(botId);

  expect(page.of("report")).toHaveLength(1);
  expect(front()).toEqual([
    expect.stringMatching(/^find a flight/),
    expect.stringMatching(/^<task-ended/),
  ]);
  const task = host.world.heard.filter((h) => h.session !== botId);
  expect(task).toHaveLength(1);
  expect(task[0]?.text).toContain(BRIEF);
});

/** Each bot, by the letter it is named, hands off once to those in `plan`, `A` first; resolves with what came of each. */
async function handOffs(host: JourneyHost, plan: Record<string, string[]>) {
  const ids = new Map(
    ["A", "B", "C", "D", "E", "F", "G"].map((name) => [name, host.createBot(name)]),
  );
  const names = new Map([...ids].map(([name, id]) => [id, name]));
  const left = new Map(Object.entries(plan));
  const outcomes: string[] = [];
  host.world.script = async (t) => {
    const from = names.get(t.session) ?? "";
    const targets = left.get(from) ?? [];
    left.delete(from);
    for (const name of targets) {
      const args = { to: ids.get(name), title: "Next", brief: BRIEF };
      const { text } = await t.use("bots", "hand_off", args);
      outcomes.push(`${from}>${name} ${/loop|chain|5 open/.exec(text)?.[0] ?? "sent"}`);
    }
  };
  await host.ok("/api/open", { botId: ids.get("A") });
  await host.ok("/api/send", { text: "go" });
  await until(() => outcomes.length === Object.values(plan).flat().length);
  return outcomes;
}

journey("handoffs cannot loop or run deep", async (start) => {
  expect(
    await handOffs(await start(), { A: ["B"], B: ["A", "C"], C: ["A", "D"], D: ["E"] }),
  ).toEqual(["A>B sent", "B>A loop", "B>C sent", "C>A loop", "C>D sent", "D>E chain"]);
});

journey("a bot has at most five open handoffs", async (start) => {
  expect((await handOffs(await start(), { A: ["B", "C", "D", "E", "F", "G"] })).slice(-2)).toEqual([
    "A>F sent",
    "A>G 5 open",
  ]);
});

journey("a handoff reaches the other bot once, and its result comes back once", async (start) => {
  const host = await start();
  const alice = host.createBot("Alice", "plans trips");
  const bob = host.createBot("Bob", "finds flights");
  await host.ok("/api/open", { botId: alice });
  host.world.script = async (t) => {
    if (t.text === "plan a trip")
      await t.use("bots", "hand_off", { to: bob, title: "Flights", brief: BRIEF });
    const id = /<handoff id="([^"]+)"/.exec(t.text)?.[1];
    if (id)
      await t.use("bots", "complete_handoff", { handoff_id: id, result: "EUR 120 via Lisbon" });
  };
  const heardBy = (bot: string) =>
    host.world.heard.filter((h) => h.session === bot).map((h) => h.text);

  await host.ok("/api/send", { text: "plan a trip" });
  await until(() => heardBy(alice).length === 2);
  await host.idle(alice);
  await host.idle(bob);

  expect(heardBy(bob)).toEqual([expect.stringContaining(BRIEF)]);
  expect(heardBy(alice)).toEqual([
    "plan a trip",
    expect.stringMatching(/<handoff-update [^>]*status="completed">[^]*EUR 120 via Lisbon/),
  ]);
});
