import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { ModelProviders } from "@tomte/contract/api";
import { Bot } from "@tomte/contract/events";

import { getBot, listBots } from "../bots/index.ts";
import { parse, startHandoffHost, type HandoffHost } from "../testing/test-host.ts";
import { watchEvents, type EventsWatch } from "../testing/watch-events.ts";

// Each test starts a whole host and runs a CLI several times.
setDefaultTimeout(60_000);

let host: HandoffHost | undefined;
let watcher: EventsWatch | undefined;
afterEach(async () => {
  watcher?.stop();
  watcher = undefined;
  await host?.stop();
  host = undefined;
});

async function start(clis: Parameters<typeof startHandoffHost>[5], flags: string[] = []) {
  host = await startHandoffHost(flags, undefined, undefined, undefined, undefined, clis);
  watcher = await watchEvents(host);
  return { h: host, w: watcher };
}

const create = (h: HandoffHost, name: string) =>
  h.ui("/api/bots/new", { name, shape: "ball", color: "ink" });
const created = async (h: HandoffHost, name: string) => {
  const res = await create(h, name);
  expect(res.status).toBe(200);
  return Bot.parse(await res.json());
};
const states = (w: EventsWatch) =>
  Object.fromEntries(
    Object.entries(w.hostStatus()?.harnesses ?? {}).map(([id, s]) => [id, s.state]),
  );
const errorsOf = (w: EventsWatch) =>
  w.events().flatMap((e) => (e.type === "error" ? [String(e.message)] : []));
const say = async (h: HandoffHost, botId: string, text: string) => {
  expect((await h.ui("/api/open", { botId })).status).toBe(200);
  expect((await h.ui("/api/send", { text })).status).toBe(200);
};

describe("a host with no CLI at all", () => {
  test("starts, says every harness is missing, and refuses a new bot with the reason", async () => {
    const { h, w } = await start({ claude: "missing", agy: "missing" });
    await h.until(() => w.hostStatus() !== undefined);
    expect(states(w)).toEqual({
      claude: "missing",
      codex: "missing",
      antigravity: "missing",
      opencode: "missing",
      pi: "missing",
    });

    const refused = await create(h, "Ada");

    expect(refused.status).toBe(409);
    expect(await refused.json()).toEqual({ error: expect.stringContaining("Settings, Models") });
    expect(listBots(h.dataRoot)).toEqual([]);
  });

  test("shows Claude's card with the install, and a Claude CLI that appears later is used without a restart", async () => {
    const { h, w } = await start({ claude: "missing", agy: "missing" });
    const card = async () =>
      ModelProviders.parse(await (await h.ui("/api/providers", { check: "none" })).json())
        .providers[0];
    expect(await card()).toMatchObject({
      status: "disconnected",
      install: { state: "missing", canInstall: true },
      loginCommand: null,
    });

    h.installClaude();

    const bot = await created(h, "Ada");
    expect(bot.harness).toBe("claude");
    await h.until(() => states(w).claude === "ready");
    expect((await card())?.install.state).toBe("installed");
  });

  test("keeps a bot listed and answers its message with the step that fixes it", async () => {
    const { h, w } = await start({ claude: "missing", agy: "missing" });
    const claudeBot = h.createBot("Ada");

    await say(h, claudeBot, "hello");

    await h.until(() => errorsOf(w).length === 1);
    expect(errorsOf(w)[0]).toContain("Claude Code is not installed");
    expect(errorsOf(w)[0]).toContain("Settings, then Models: the Claude row");
    expect(listBots(h.dataRoot).map((b) => b.id)).toEqual([claudeBot]);
    // The bot was made behind the host's back, so the problem is what a page opened now is told.
    watcher = await watchEvents(h);
    await h.until(() => watcher?.hostStatus() !== undefined);
    expect(watcher.hostStatus()?.problems).toEqual([
      { kind: "harness-unavailable", harness: "claude", name: "Claude", state: "missing" },
    ]);
    w.stop();
  });
});

test("a page opened after a CLI was installed learns that a bot can run", async () => {
  const { h } = await start({ claude: "missing", agy: "missing" });
  h.setHarnessInstalled("antigravity", true);

  const later = await watchEvents(h);
  try {
    await h.until(() => states(later).antigravity === "ready");
  } finally {
    later.stop();
  }
});

test("a harness whose private home cannot be made does not keep another from a new bot", async () => {
  const { h } = await start({ claude: "missing" });
  mkdirSync(join(h.dataRoot, "harness"), { recursive: true });
  writeFileSync(join(h.dataRoot, "harness", "codex"), "");
  h.setHarnessInstalled("codex", true);

  expect((await created(h, "Ada")).harness).toBe("antigravity");
});

describe("a host with only agy", () => {
  test("creates a bot on agy with its catalog's defaults, which answers", async () => {
    const { h, w } = await start({ claude: "missing" });

    const bot = await created(h, "Ada");

    expect(bot).toMatchObject({ harness: "antigravity", model: "fake-flash", effort: "high" });
    await h.until(() => states(w).antigravity === "ready");
    await say(h, bot.id, "hello there");
    await h.until(() => w.events().some((e) => e.type === "done"));
    expect(errorsOf(w)).toEqual([]);
  });

  test("answers a bot whose harness is not installed with how to get it", async () => {
    const { h, w } = await start({ claude: "missing" });
    const id = h.createBot("Cody");
    const file = join(h.dataRoot, "bots", id, "bot.json");
    const stored = JSON.parse(readFileSync(file, "utf8"));
    writeFileSync(file, JSON.stringify({ ...stored, harness: "codex" }));

    await say(h, id, "hello");

    await h.until(() => errorsOf(w).length === 1);
    expect(errorsOf(w)[0]).toContain("Codex is not installed");
  });

  test("gives a bot that a bot creates the same default, background tasks included", async () => {
    const { h } = await start({ claude: "missing" });
    const maker = await created(h, "Maker");
    const { call } = await h.actAs(maker.id);

    const runner = parse<{ bot_id: string }>(
      await call("create_bot", {
        name: "Runner",
        purpose: "runs",
        chat_mode: "background_tasks",
      }),
    );
    expect(getBot(h.dataRoot, runner.bot_id)).toMatchObject({
      harness: "antigravity",
      chatMode: "background_tasks",
    });

    const made = parse<{ bot_id: string }>(
      await call("create_bot", { name: "Helper", purpose: "helps" }),
    );
    expect(getBot(h.dataRoot, made.bot_id)?.harness).toBe("antigravity");
    const mode = await h.ui("/api/bots/chat-mode", {
      botId: made.bot_id,
      chatMode: "background_tasks",
    });
    expect(mode.status).toBe(200);
  });
});

test("two create_bot calls at once cannot pass the limit of 20 bots", async () => {
  const { h } = await start({ claude: "missing" });
  const maker = await created(h, "Maker");
  for (let i = 0; i < 18; i++) h.createBot(`Bot ${i}`);
  const { call } = await h.actAs(maker.id);

  const made = await Promise.all(
    ["One", "Two"].map((name) => call("create_bot", { name, purpose: "p" })),
  );

  expect(made.filter((r) => r.isError)).toHaveLength(1);
  expect(listBots(h.dataRoot)).toHaveLength(20);
});

describe("Claude signed out while agy is ready", () => {
  test("a new bot runs on agy, and nobody is told about a Claude no bot uses", async () => {
    const { h, w } = await start({ signedOut: true });

    expect((await created(h, "Ada")).harness).toBe("antigravity");

    await h.until(() => states(w).claude === "signed-out");
    expect(w.hostStatus()?.problems).toEqual([]);
  });

  test("the notice appears once a bot runs on it, and goes with that bot", async () => {
    const { h, w } = await start({ signedOut: true });
    const claudeBot = h.createBot("Ada");
    // The bot was written behind the host's back, so a change of bots it knows of makes it look.
    await created(h, "Other");

    await h.until(() => w.hostStatus()?.problems.length === 1);
    expect(w.hostStatus()?.problems).toEqual([
      { kind: "harness-signed-out", harness: "claude", name: "Claude" },
    ]);

    expect((await h.ui("/api/bots/delete", { botId: claudeBot })).status).toBe(200);
    await h.until(() => w.hostStatus()?.problems.length === 0);
  });

  test("an adapter's notice goes with the first turn that works again", async () => {
    const { h, w } = await start({ claude: "missing" });
    const bot = (await created(h, "Ada")).id;
    const signedIn = (yes: boolean) => h.setHarnessSignedIn("antigravity", yes);
    signedIn(false);
    expect((await h.ui("/api/providers", { check: "all" })).status).toBe(200);
    await h.until(() => w.hostStatus()?.problems.length === 1);

    signedIn(true);
    await say(h, bot, "hello");

    await h.until(() => w.hostStatus()?.problems.length === 0);
  });

  test("a Claude bot's failed turn says how to sign in", async () => {
    const { h, w } = await start({ signedOut: true });
    const claudeBot = h.createBot("Ada");
    h.setUsage({ cost: 0, error: "Not logged in · Please run /login" });

    await say(h, claudeBot, "hello");

    await h.until(() => errorsOf(w).length === 1);
    expect(errorsOf(w)[0]).toContain("the Claude row says how to sign in");
  });
});

describe("the default of a new bot", () => {
  /** A bot newer than any, on agy, that the owner never wrote to. */
  const addAgyBot = (h: HandoffHost) => {
    const file = join(h.dataRoot, "bots", h.createBot("Agnes"), "bot.json");
    const stored = JSON.parse(readFileSync(file, "utf8"));
    writeFileSync(
      file,
      JSON.stringify({ ...stored, harness: "antigravity", createdAt: Date.now() + 60_000 }),
    );
  };

  test("is the harness of the newest bot while the owner has written to none", async () => {
    const { h } = await start({});
    await created(h, "Claudia");
    addAgyBot(h);

    expect((await created(h, "Next")).harness).toBe("antigravity");
  });

  test("is the harness of the bot the owner last wrote to, whatever was created since", async () => {
    const { h } = await start({});
    const claudia = await created(h, "Claudia");
    await say(h, claudia.id, "hello");
    addAgyBot(h);

    expect((await created(h, "Next")).harness).toBe("claude");
  });

  test("an old bot.json without a harness loads as a Claude bot", async () => {
    const { h } = await start({});
    const id = "11111111-1111-4111-8111-111111111111";
    mkdirSync(join(h.dataRoot, "bots", id), { recursive: true });
    writeFileSync(
      join(h.dataRoot, "bots", id, "bot.json"),
      JSON.stringify({ id, name: "Old", purpose: "", createdAt: 1, lastActive: 1 }),
    );

    expect(getBot(h.dataRoot, id)).toMatchObject({
      harness: "claude",
      model: "sonnet",
      effort: "medium",
    });
  });
});

describe("remote mode", () => {
  const REMOTE = ["--mode", "remote", "--secrets-key-file", "/etc/tomte-test/secrets.key"];

  test("does not start without Claude, and says why", async () => {
    await expect(
      startHandoffHost(REMOTE, undefined, undefined, undefined, undefined, { claude: "missing" }),
    ).rejects.toThrow("remote mode runs bots on Claude Code only");
  });

  test("offers no other harness, installed or not, as something to check again", async () => {
    const { h, w } = await start({}, REMOTE);
    await h.until(() => w.hostStatus() !== undefined);
    expect(states(w).antigravity).toBe("failed");
    const card = ModelProviders.parse(
      await (await h.ui("/api/providers", {})).json(),
    ).providers.find((p) => p.id === "antigravity");
    // The CLI is installed, but a page says "Not available" only of a failed card that is also missing.
    expect(card).toMatchObject({
      status: "failed",
      checking: false,
      install: { state: "missing", canInstall: false },
    });
  });

  test("refuses a new bot while Claude is signed out, whatever else is installed", async () => {
    const { h } = await start({ signedOut: true }, REMOTE);

    expect((await create(h, "Ada")).status).toBe(409);
  });
});
