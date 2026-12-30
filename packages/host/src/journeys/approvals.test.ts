import { expect } from "bun:test";

import { HarnessId } from "@tomte/contract/events";

import { BILLING_ENV, HARNESSES } from "../harness/index.ts";
import { journey, until, type JourneyHost } from "../testing/journey.ts";
import type { Turn } from "../testing/scripted-clis.ts";

const COMMAND = "rm notes.txt";
const tries = async (t: Turn) => t.say((await t.run(COMMAND)) ? "ran it" : "was refused");

async function openBot(host: JourneyHost, harness: HarnessId = "claude") {
  const botId = host.createBot("Ada");
  await host.ok("/api/open", { botId });
  if (harness !== "claude") await host.ok("/api/harness", { harness });
  return botId;
}

for (const harness of HarnessId.options)
  journey(
    `${harness}: a command runs only once the owner allows it, and no API key reaches the CLI`,
    async (start) => {
      const keys = [...BILLING_ENV, ...(harness === "claude" ? [] : HARNESSES[harness].billingEnv)];
      const saved = keys.map((k) => [k, process.env[k]] as const);
      for (const k of keys) process.env[k] = "sk-canary";
      try {
        const host = await start();
        host.world.script = tries;
        await openBot(host, harness);
        const page = await host.page();

        await host.ok("/api/send", { text: "clean up" });
        const first = await page.next("approve");
        expect(first).toMatchObject({ tool: "Bash" });
        expect(String(first.input)).toContain(COMMAND);
        expect(host.world.ran).toEqual([]);
        await host.ok("/api/answer", { id: first.id, value: "deny" });
        expect(await page.next("delta")).toMatchObject({ text: "was refused" });
        await page.next("done");
        expect(host.world.ran).toEqual([]);

        await host.ok("/api/send", { text: "clean up now" });
        const second = await page.next("approve", 2);
        await host.ok("/api/answer", { id: second.id, value: "allow" });
        expect(await page.next("delta", 2)).toMatchObject({ text: "ran it" });
        await page.next("done", 2);
        expect(host.world.ran).toEqual([COMMAND]);

        const starts = host.world.starts.filter((s) => s.harness === harness);
        expect(starts.length).toBeGreaterThan(0);
        expect(starts.flatMap((s) => keys.filter((k) => k in s.env))).toEqual([]);
      } finally {
        for (const [k, v] of saved)
          if (v === undefined) delete process.env[k];
          else process.env[k] = v;
      }
    },
  );

journey(
  "an approval given after a restart covers one call with exactly that input",
  async (start) => {
    const host = await start();
    const botId = await openBot(host);
    host.world.script = tries;
    const before = await host.page();
    await host.ok("/api/send", { text: "clean up" });
    const card = await before.next("approve");

    await host.restart();
    const page = await host.page();
    await page.next("approve");
    // The bot hears of the answer and tries another command: that one asks again.
    host.world.script = async (t) => t.say((await t.run("rm -rf /")) ? "ran it" : "was refused");
    await host.ok("/api/answer", { id: card.id, value: "allow" });
    const other = await page.next("approve", 2);
    expect(String(other.input)).toContain("rm -rf /");
    expect(host.world.heard.at(-1)?.text).toContain(`<human-wait-result id="${String(card.id)}">`);
    await host.ok("/api/answer", { id: other.id, value: "deny" });
    await host.idle(botId);
    expect(host.world.ran).toEqual([]);

    // The allowed one goes through without a card, once.
    host.world.script = tries;
    await host.ok("/api/send", { text: "again" });
    await host.idle(botId);
    expect(host.world.ran).toEqual([COMMAND]);
    expect(page.of("approve")).toHaveLength(2);
    await host.ok("/api/send", { text: "and again" });
    await page.next("approve", 3);
    expect(host.world.ran).toEqual([COMMAND]);
  },
);

journey(
  "Codex: each file of a change is asked about, and one denial declines it all",
  async (start) => {
    const host = await start();
    await openBot(host, "codex");
    host.world.script = async (t) =>
      t.say((await t.edit(["free.txt", "../a.txt", "../b.txt"])) ? "changed" : "was refused");
    const page = await host.page();

    // The first is in the workspace, where a bot may write; the others are not.
    await host.ok("/api/send", { text: "write them" });
    const a = await page.next("approve");
    expect(String(a.input)).toContain("a.txt");
    await host.ok("/api/answer", { id: a.id, value: "allow" });
    const b = await page.next("approve", 2);
    expect(String(b.input)).toContain("b.txt");
    await host.ok("/api/answer", { id: b.id, value: "deny" });
    expect(await page.next("delta")).toMatchObject({ text: "was refused" });
    await page.next("done");
  },
);

journey("Codex: a file changed without asking ends the session", async (start) => {
  const host = await start();
  await openBot(host, "codex");
  host.world.script = async (t) => void (await t.edit(["a.txt"], false));
  const page = await host.page();
  await host.ok("/api/send", { text: "write it" });
  expect(await page.next("error")).toMatchObject({
    message: expect.stringContaining("changed a file"),
  });
});

journey(
  "OpenCode: an allowed call does not cover another command on the same call",
  async (start) => {
    const host = await start();
    await openBot(host, "opencode");
    host.world.script = async (t) =>
      t.say((await t.run("ls", "ls", "rm -rf /")) ? "ran it" : "was refused");
    const page = await host.page();

    await host.ok("/api/send", { text: "look around" });
    const first = await page.next("approve");
    await host.ok("/api/answer", { id: first.id, value: "allow" });
    // The same question again needs no second card; another command does.
    const other = await page.next("approve", 2);
    expect(String(other.input)).toContain("rm -rf /");
    await host.ok("/api/answer", { id: other.id, value: "deny" });
    expect(await page.next("delta")).toMatchObject({ text: "was refused" });
    expect(host.world.ran).toEqual(["ls", "ls"]);
  },
);

journey("Pi gets no message when its approval gate is not running", async (start) => {
  const host = await start();
  await openBot(host, "pi");
  const page = await host.page();
  const refused = { message: expect.stringContaining("did not load Tomte's rules") };

  // Not from the start, and not when it goes away between two messages.
  host.world.piGate = false;
  await host.ok("/api/send", { text: "one" });
  expect(await page.next("error")).toMatchObject(refused);
  expect(host.world.heard).toEqual([]);

  host.world.piGate = true;
  await host.ok("/api/send", { text: "two" });
  await page.next("done");
  host.world.piGate = false;
  await host.ok("/api/send", { text: "three" });
  expect(await page.next("error", 2)).toMatchObject(refused);
  expect(host.world.heard).toHaveLength(1);
});

journey("an approval answered after 24 hours is refused and runs nothing", async (start) => {
  let now = Date.now();
  const host = await start({ options: { now: () => now } });
  const botId = await openBot(host);
  host.world.script = tries;
  const page = await host.page();
  await host.ok("/api/send", { text: "clean up" });
  const card = await page.next("approve");

  now += 24 * 60 * 60_000 + 1;
  expect((await host.ui("/api/answer", { id: card.id, value: "allow" })).status).toBe(404);
  expect(await page.next("delta")).toMatchObject({ text: "was refused" });
  await host.idle(botId);
  expect(host.world.ran).toEqual([]);

  // Nor does it cover a later call.
  await host.ok("/api/send", { text: "again" });
  await page.next("approve", 2);
  expect(host.world.ran).toEqual([]);
});

journey("a routine that asks parks, and the answer resumes it once", async (start) => {
  const host = await start();
  const botId = await openBot(host);
  host.world.script = tries;
  const page = await host.page();
  const { id } = await host.ok<{ id: string }>("/api/routines/create", {
    botId,
    name: "nightly",
    instruction: "clean up",
    schedule: { kind: "cron", expr: "0 3 * * *", tz: "UTC" },
  });
  const runs = () => host.ok<{ status: string }[]>("/api/routines/runs", { id });

  await host.ok("/api/routines/run", { id });
  const card = await page.next("approve");
  await host.idle(botId);
  expect(await runs()).toMatchObject([{ status: "waiting" }]);
  expect(host.world.ran).toEqual([]);

  await host.ok("/api/answer", { id: card.id, value: "allow" });
  await until(async () => (await runs())[0]?.status === "succeeded");
  // A second answer is refused, and nothing more comes of the first.
  expect((await host.ui("/api/answer", { id: card.id, value: "allow" })).status).not.toBe(200);
  await host.idle(botId);
  expect(host.world.ran).toEqual([COMMAND]);
  expect(host.world.heard.map((h) => h.text)).toEqual([
    expect.stringContaining("<scheduled-routine"),
    expect.stringContaining(`<human-wait-result id="${String(card.id)}">`),
  ]);
  expect(await runs()).toHaveLength(1);
});
