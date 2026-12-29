import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// Google's own approval requests on a whole host, against the fake Google: the bot calls a tool, Tomte's card comes first, then Google
// answers the call with its form, and the owner's answer decides whether the call is sent again.
import { setChatMode } from "../bots/index.ts";
import { connectGoogle, googleCall } from "../testing/connect-google.ts";
import { defined } from "../testing/defined.ts";
import { fakeGoogle, type FakeGoogle } from "../testing/fake-google.ts";
import { asDevice, clientPost, pairDevice } from "../testing/paired-device.ts";
import { startHandoffHost, type HandoffHost } from "../testing/test-host.ts";
import { watchEvents, type EventsWatch } from "../testing/watch-events.ts";

const DAY = 24 * 60 * 60_000;
const SERVER = "google-calendar";
const TOOL = "mcp__google-calendar__create_event";
const CREATE = {
  summary: "Salary talk with Anna",
  startTime: "2026-11-02T10:00:00Z",
  endTime: "2026-11-02T11:00:00Z",
};
const CHANGED = { ...CREATE, startTime: "2026-11-02T10:30:00Z" };
const PROMPT = {
  message: "**Create** the event *Salary talk with Anna*?",
  question: "Do you want to create this event?",
};
const ALLOWED = {
  approval_choice: { action: "accept", content: { approval_choice: "ALLOW_ONCE" } },
};
const call = (args: Record<string, unknown> = CREATE, agent?: string) =>
  googleCall(SERVER, "create_event", args, agent);

type Card = { type: string; id: string; tool: string; input: string };
type Call = {
  name: string;
  arguments: unknown;
  requestState?: string;
  inputResponses?: unknown;
};

let host: HandoffHost;
let google: FakeGoogle;
let integration: string;
let scratch: string;
let logged: string[];
let restoreLogs: () => void;
const pages: EventsWatch[] = [];
const savedConfig = process.env.CLAUDE_CONFIG_DIR;

beforeEach(() => {
  scratch = mkdtempSync(join(tmpdir(), "google-confirmations-"));
  process.env.CLAUDE_CONFIG_DIR = join(scratch, "claude-config");
  google = fakeGoogle();
  google.mcp.needsApproval("create_event", PROMPT);
  logged = [];
  const spies = (["error", "log", "warn", "debug"] as const).map((m) =>
    spyOn(console, m).mockImplementation((...a: unknown[]) => {
      logged.push(a.join(" "));
    }),
  );
  restoreLogs = () => {
    for (const s of spies) s.mockRestore();
  };
});
afterEach(async () => {
  for (const p of pages.splice(0)) p.stop();
  await host.stop();
  restoreLogs();
  await google.stop();
  if (savedConfig === undefined) delete process.env.CLAUDE_CONFIG_DIR;
  else process.env.CLAUDE_CONFIG_DIR = savedConfig;
  rmSync(scratch, { recursive: true, force: true });
  // Whatever a test does, the log holds neither the call, nor Google's text, nor its requestState.
  const log = logged.join("\n");
  for (const secret of [CREATE.summary, PROMPT.question]) expect(log).not.toContain(secret);
  expect(log).not.toMatch(/state-[0-9a-f]{24}/);
});

async function start(o: { lockedTools?: ReadonlySet<string> } = {}) {
  host = await startHandoffHost([], undefined, undefined, { google: google.endpoints, ...o });
  integration = await connectGoogle(host, google, SERVER);
}

const watch = async (as: Parameters<typeof watchEvents>[0] = host) => {
  const page = await watchEvents(as);
  pages.push(page);
  return page;
};
const cards = (page: EventsWatch, type: "approve" | "google_confirmation") =>
  page.events().filter((e) => e.type === type) as unknown as Card[];
/** The `n`th card of a type the page was sent, once it is there. */
async function card(page: EventsWatch, type: "approve" | "google_confirmation", n = 1) {
  await host.until(() => cards(page, type).length >= n);
  return defined(cards(page, type)[n - 1]);
}
const answer = async (id: string, value: string, note?: string) =>
  (await host.ui("/api/answer", { id, value, ...(note !== undefined && { note }) })).status;
const setPolicy = async (policy: "off" | "auto") =>
  expect(
    (
      await host.ui("/api/integrations/set-policy", {
        id: integration,
        tool: "create_event",
        policy,
      })
    ).status,
  ).toBe(200);

/** The create_event requests Google got, refused ones included, and the events it created. */
const requests = () =>
  google
    .toolCalls()
    .map((r) => (r.body as { params: Call }).params)
    .filter((p) => p.name === "create_event");
const created = () =>
  google.mcp
    .ran()
    .filter((c) => c.tool === "create_event")
    .map((c) => c.args);

/** A bot with its chat open that is sent `text`. Each of `turns` is the calls the bot makes for one message, in order. */
async function send(text: string, ...turns: Record<string, unknown>[][]) {
  const bot = host.createBot("Calendar", "Keeps the owner's calendar");
  expect((await host.ui("/api/open", { botId: bot })).status).toBe(200);
  host.loopScript(...turns.map((steps) => ({ steps: [...steps, { result: "Done." }] })));
  expect((await host.ui("/api/send", { text })).status).toBe(200);
  return bot;
}
const idle = (bot: string) => host.until(() => !host.server.isWorking(bot));

describe("while the call waits", () => {
  test("Tomte's card comes first, then Google's; Allow once sends the same call again with Google's state", async () => {
    await start();
    const page = await watch();
    const bot = await send("plan the talk", [call()]);

    const own = await card(page, "approve");
    expect(requests()).toEqual([]);
    expect(await answer(own.id, "allow")).toBe(200);

    const shown = await card(page, "google_confirmation");
    expect(shown).toMatchObject({
      tool: TOOL,
      question: PROMPT.question,
      message: PROMPT.message,
      input: JSON.stringify(CREATE, null, 2),
      actions: [
        { id: "allow", label: "Allow once" },
        { id: "deny", label: "Don't allow" },
      ],
    });
    await host.until(() => page.needsYou(bot) === 1);
    expect(created()).toEqual([]);
    expect(await answer(shown.id, "allow")).toBe(200);

    await host.until(() => host.loopCalls().length === 1);
    expect(host.toolResults()[0]).toContain('{"ok":true}');
    expect(created()).toEqual([CREATE]);
    const [first, second, ...more] = requests();
    expect(more).toEqual([]);
    expect(first?.requestState).toBeUndefined();
    const requestState = defined(second?.requestState);
    expect(requestState).toMatch(/^state-/);
    expect(second).toMatchObject({
      name: "create_event",
      arguments: CREATE,
      inputResponses: ALLOWED,
    });
    await idle(bot);
    await host.until(() => page.needsYou(bot) === 0);
    // The call that waited got the answer, so the bot is sent no message, and nothing is left to use.
    expect(host.messagesOf(bot)).toEqual(["plan the talk"]);
    expect(JSON.stringify(page.events())).not.toContain(requestState);
  });

  test("Don't allow ends the call with nothing sent, and the card takes no other answer", async () => {
    await start();
    const page = await watch();
    await send("plan the talk", [call()]);
    await answer((await card(page, "approve")).id, "allow");
    const { id } = await card(page, "google_confirmation");

    expect(await answer(id, "allow_always")).toBe(404);
    expect((await host.ui("/api/waits/answer", { id, action: "allow" })).status).not.toBe(200);
    expect(await answer(id, "deny", "wrong day")).toBe(200);

    await host.until(() => host.loopCalls().length === 1);
    expect(host.loopCalls()[0]?.result).toMatchObject({ isError: true });
    expect(host.toolResults()[0]).toContain("refused");
    expect(host.toolResults()[0]).toContain("wrong day");
    expect(await answer(id, "allow")).toBe(404);
    expect(requests()).toHaveLength(1);
    expect(created()).toEqual([]);
  });

  test("a tool switched off while Google's card waits does not run after Allow", async () => {
    await start();
    await setPolicy("auto");
    const page = await watch();
    await send("plan the talk", [call()]);
    const { id } = await card(page, "google_confirmation");
    await setPolicy("off");
    expect(await answer(id, "allow")).toBe(200);
    await host.until(() => host.loopCalls().length === 1);
    expect(host.toolResults()[0]).toContain("The owner switched this tool off");
    expect(requests()).toHaveLength(1);
    expect(created()).toEqual([]);
  });

  test("an Allow whose call could not be sent covers the same call made again, with no further card", async () => {
    // Every request needs a new access token, so a refresh that fails stops the call before it is sent.
    google.lifetime(1);
    await start();
    const page = await watch();
    await send("plan the talk", [call(), call()]);
    await answer((await card(page, "approve")).id, "allow");
    const { id } = await card(page, "google_confirmation");
    google.respond("POST /token", { status: 503, body: { error: "unavailable" } });
    expect(await answer(id, "allow")).toBe(200);
    await host.until(() => host.loopCalls().length === 2);
    expect(host.toolResults()[0]).toContain("nothing was run");
    expect(created()).toEqual([CREATE]);
    expect(requests()).toHaveLength(2);
    expect(cards(page, "approve")).toHaveLength(1);
    expect(cards(page, "google_confirmation")).toHaveLength(1);
  });

  test("each round Google asks for is its own card", async () => {
    await start();
    await setPolicy("auto");
    google.mcp.answer("create_event", { confirm: PROMPT }, 2);
    const page = await watch();
    await send("plan the talk", [call()]);
    const first = await card(page, "google_confirmation");
    await answer(first.id, "allow");
    const second = await card(page, "google_confirmation", 2);
    expect(second.id).not.toBe(first.id);
    expect(created()).toEqual([]);
    await answer(second.id, "allow");
    await host.until(() => host.loopCalls().length === 1);
    expect(created()).toEqual([CREATE]);
    expect(cards(page, "approve")).toEqual([]);
  });

  test("a fourth round is an error and no card", async () => {
    await start();
    await setPolicy("auto");
    google.mcp.answer("create_event", { confirm: PROMPT }, 4);
    const page = await watch();
    await send("plan the talk", [call()]);
    for (const n of [1, 2, 3])
      expect(await answer((await card(page, "google_confirmation", n)).id, "allow")).toBe(200);
    await host.until(() => host.loopCalls().length === 1);
    expect(host.toolResults()[0]).toContain("keeps asking for approval. Nothing was run.");
    expect(cards(page, "google_confirmation")).toHaveLength(3);
    expect(requests()).toHaveLength(4);
    expect(created()).toEqual([]);
  });

  test("a second device can answer, and the card closes on both", async () => {
    await start();
    await setPolicy("auto");
    const token = pairDevice(host.server, "phone");
    const page = await watch();
    const other = await watch({ clientUrl: host.clientUrl, authHeaders: asDevice(token) });
    await send("plan the talk", [call()]);
    const { id } = await card(other, "google_confirmation");
    const res = await clientPost(host.server, token, "/api/answer", { id, value: "allow" });
    expect(res.status).toBe(200);
    const closed = (p: EventsWatch) =>
      p.events().some((e) => e.type === "answered" && e.id === id && e.value === "allow");
    await host.until(() => closed(page) && closed(other));
    await host.until(() => host.loopCalls().length === 1);
    expect(created()).toEqual([CREATE]);
    expect(await answer(id, "allow")).toBe(404);
  });

  test("24 hours without an answer end the call, and an Allow after that is refused", async () => {
    await start();
    await setPolicy("auto");
    const page = await watch();
    await send("plan the talk", [call()]);
    const { id } = await card(page, "google_confirmation");
    host.advanceClock(DAY + 1000);
    expect(await answer(id, "allow")).toBe(404);
    await host.until(() => host.loopCalls().length === 1);
    expect(host.toolResults()[0]).toContain("expired after 24 hours");
    expect(requests()).toHaveLength(1);
    expect(created()).toEqual([]);
  });
});

describe("after the host restarted with the card open", () => {
  /** The card of a call that lost its host, on a page of the new one. `turns` are the bot's calls once it hears the answer. */
  async function restarted(...turns: Record<string, unknown>[][]) {
    await start();
    const before = await watch();
    const bot = await send("plan the talk", [call()], ...turns);
    await answer((await card(before, "approve")).id, "allow");
    const { id } = await card(before, "google_confirmation");
    await host.restart();
    const page = await watch();
    expect((await host.ui("/api/open", { botId: bot })).status).toBe(200);
    expect((await card(page, "google_confirmation")).id).toBe(id);
    return { bot, page, id };
  }
  const told = async (bot: string) => {
    await host.until(() => host.messagesOf(bot).length === 2);
    return defined(host.messagesOf(bot)[1]);
  };

  test("Allow is stored and the bot is told the exact input; that call runs without Tomte's card, once", async () => {
    const { bot, page, id } = await restarted([call()], [call()]);
    expect(await answer(id, "allow")).toBe(200);
    const text = await told(bot);
    expect(text).toContain("<human-wait-result");
    expect(text).toContain(`Call ${TOOL} again with exactly that input`);
    expect(text).toContain(JSON.stringify(CREATE.summary));

    await host.until(() => host.loopCalls().length === 1);
    expect(created()).toEqual([CREATE]);
    expect(cards(page, "approve")).toEqual([]);
    expect(requests()).toHaveLength(2);
    expect(requests()[1]).toMatchObject({ arguments: CREATE, inputResponses: ALLOWED });

    // The Allow is used up: the same call again starts with Tomte's card.
    await idle(bot);
    expect((await host.ui("/api/send", { text: "once more" })).status).toBe(200);
    await answer((await card(page, "approve")).id, "deny");
    await idle(bot);
    expect(requests()).toHaveLength(2);
  });

  test("a changed input gets Tomte's card again and does not use the Allow", async () => {
    const { bot, page, id } = await restarted([call(CHANGED), call()]);
    await answer(id, "allow");
    const own = await card(page, "approve");
    expect(own.input).toBe(JSON.stringify(CHANGED, null, 2));
    expect(requests()).toHaveLength(1);
    await answer(own.id, "deny");
    await host.until(() => host.loopCalls().length === 1);
    expect(created()).toEqual([CREATE]);
    expect(cards(page, "approve")).toHaveLength(1);
    await idle(bot);
  });

  test("a tool switched off since stays refused", async () => {
    const { page, id } = await restarted([call()]);
    await setPolicy("off");
    await answer(id, "allow");
    await host.until(() => host.permissionResults().length === 2);
    expect(host.permissionResults()[1]?.response?.behavior).toBe("deny");
    expect(cards(page, "approve")).toEqual([]);
    expect(requests()).toHaveLength(1);
    expect(created()).toEqual([]);
  });

  test("Don't allow tells the bot to stop, and a call it makes anyway starts over with Tomte's card", async () => {
    const { bot, page, id } = await restarted([call()]);
    expect(await answer(id, "deny", "not this week")).toBe(200);
    const text = await told(bot);
    expect(text).toContain("refused");
    expect(text).toContain("do not reach the same result another way");
    expect(text).toContain("not this week");
    await answer((await card(page, "approve")).id, "deny");
    await idle(bot);
    expect(requests()).toHaveLength(1);
    expect(created()).toEqual([]);
  });

  test("24 hours later the bot is told it expired, and nothing is stored", async () => {
    const { bot, page, id } = await restarted([call()]);
    host.advanceClock(DAY + 1000);
    expect(await answer(id, "allow")).toBe(404);
    expect(await told(bot)).toContain("expired after 24 hours");
    await answer((await card(page, "approve")).id, "deny");
    await idle(bot);
    expect(requests()).toHaveLength(1);
    expect(created()).toEqual([]);
  });
});

describe("in a routine run", () => {
  type Wait = { id: string; kind: string; state: string; consumed_at: number | null };
  const waits = () =>
    host.db
      .query<Wait, []>("SELECT id, kind, state, consumed_at FROM human_waits ORDER BY rowid")
      .all();
  const open = async (kind: string) => {
    const find = () => waits().find((w) => w.kind === kind && w.state === "open");
    await host.until(() => find() !== undefined);
    return defined(find()).id;
  };
  const latest = async (routine: string) =>
    (
      (await (await host.ui("/api/routines/runs", { id: routine })).json()) as {
        status: string;
        error: string | null;
      }[]
    )[0];
  async function untilRun(routine: string, status: string) {
    for (let i = 0; i < 200 && (await latest(routine))?.status !== status; i++) await Bun.sleep(25);
    expect((await latest(routine))?.status).toBe(status);
  }

  /** A run that parked on Google's card, past Tomte's. In the bot's own chat when `inChat`, else headless. */
  async function parked(
    o: { inChat: boolean; lockedTools?: ReadonlySet<string> },
    ...turns: Record<string, unknown>[][]
  ) {
    await start(o.lockedTools && { lockedTools: o.lockedTools });
    const page = await watch();
    const bot = host.createBot("Planner");
    const other = host.createBot("Other");
    const res = await host.ui("/api/routines/create", {
      botId: bot,
      name: "nightly",
      instruction: "plan the talk",
      schedule: { kind: "cron", expr: "0 3 * * *", tz: "UTC" },
    });
    const { id: routine } = (await res.json()) as { id: string };
    expect((await host.ui("/api/open", { botId: o.inChat ? bot : other })).status).toBe(200);
    host.loopScript(
      ...[[call()], [call()], ...turns].map((steps) => ({
        steps: [...steps, { result: "Done." }],
      })),
    );
    expect((await host.ui("/api/routines/run", { id: routine })).status).toBe(200);
    await untilRun(routine, "waiting");
    expect(requests()).toEqual([]);
    expect(await answer(await open("tool_approval"), "allow")).toBe(200);
    const id = await open("google_confirmation");
    await untilRun(routine, "waiting");
    expect(created()).toEqual([]);
    expect(host.toolResults()[0]).toContain("Nothing was run. End your turn now");
    return { page, bot, routine, id };
  }

  test.each([
    ["an Ask tool, in the bot's chat", { inChat: true }],
    ["an Ask tool, headless", { inChat: false }],
    ["a locked tool, headless", { inChat: false, lockedTools: new Set([TOOL]) }],
  ])(
    "%s: the run parks on Tomte's card and on Google's, then runs the call once",
    async (_l, o) => {
      const { page, bot, routine, id } = await parked(o, [call()]);
      if (o.inChat) expect((await card(page, "google_confirmation")).id).toBe(id);
      await host.until(() => page.needsYou(bot) === 1);

      expect(await answer(id, "allow")).toBe(200);
      await untilRun(routine, "succeeded");

      expect(created()).toEqual([CREATE]);
      expect(requests()).toHaveLength(2);
      expect(requests()[1]).toMatchObject({ arguments: CREATE, inputResponses: ALLOWED });
      expect(waits()).toMatchObject([
        { kind: "tool_approval", state: "answered", consumed_at: expect.any(Number) },
        { kind: "google_confirmation", state: "answered", consumed_at: expect.any(Number) },
      ]);
    },
  );

  test("an answer after a restart resumes the parked run", async () => {
    const { routine, id } = await parked({ inChat: false }, [call()]);
    await host.restart();
    expect(await answer(id, "allow")).toBe(200);
    await untilRun(routine, "succeeded");
    expect(created()).toEqual([CREATE]);
    expect(waits()).toHaveLength(2);
  });

  test("Don't allow resumes the run with the refusal, and Google hears nothing", async () => {
    const { bot, routine, id } = await parked({ inChat: false }, []);
    expect(await answer(id, "deny")).toBe(200);
    await untilRun(routine, "succeeded");
    expect(host.messagesOf(bot).at(-1)).toContain("refused");
    expect(requests()).toHaveLength(1);
    expect(created()).toEqual([]);
  });

  test("24 hours without an answer fail the run, and Google hears nothing", async () => {
    const { routine, id } = await parked({ inChat: false }, []);
    host.advanceClock(DAY + 1000);
    expect(await answer(id, "allow")).toBe(404);
    await untilRun(routine, "failed");
    expect((await latest(routine))?.error).toBe("approval expired");
    expect(requests()).toHaveLength(1);
    expect(created()).toEqual([]);
  });

  test("a cancelled run takes its card with it, and Google hears nothing", async () => {
    const { routine, id } = await parked({ inChat: false });
    expect((await host.ui("/api/routines/delete", { id: routine })).status).toBe(200);
    expect(await answer(id, "allow")).toBe(404);
    expect(waits().at(-1)?.state).toBe("cancelled");
    expect(requests()).toHaveLength(1);
    expect(created()).toEqual([]);
  });
});

describe("in a background-tasks chat", () => {
  /** A background agent's call that waits on Google's card, after the front answered. `next` is what the front does for the second message. */
  async function working(next: { match: string; steps: Record<string, unknown>[] }) {
    await start();
    const page = await watch();
    const bot = host.createBot("Calendar");
    setChatMode(host.dataRoot, bot, "background_tasks");
    expect((await host.ui("/api/open", { botId: bot })).status).toBe(200);
    host.loopScript(
      { match: "plan", steps: [{ result: "On it." }, call(CREATE, "agent-1")] },
      next,
    );
    expect((await host.ui("/api/send", { text: "plan the talk" })).status).toBe(200);
    await answer((await card(page, "approve")).id, "allow");
    const { id } = await card(page, "google_confirmation");
    expect((await host.ui("/api/send", { text: next.match })).status).toBe(200);
    return { page, bot, id };
  }
  const says = (page: EventsWatch, text: string) =>
    host.until(() =>
      page.events().some((e) => e.type === "delta" && String(e.text).includes(text)),
    );

  test("the front answers while an agent's call waits, and Allow runs the call", async () => {
    const { page, id } = await working({
      match: "status",
      steps: [{ text: "Planning." }, { result: "Planning." }],
    });
    await says(page, "Planning");
    expect(created()).toEqual([]);
    expect(await answer(id, "allow")).toBe(200);
    await host.until(() => host.loopCalls().length === 1);
    expect(created()).toEqual([CREATE]);
  });

  test.each([
    [
      "the CLI died",
      { match: "crash", steps: [{ exit: 1 }] },
      (page: EventsWatch) => host.until(() => page.events().some((e) => e.type === "error")),
    ],
    [
      "the CLI gave the call up",
      {
        match: "stop",
        steps: [
          {
            emit: {
              type: "control_request",
              request_id: "cancel-1",
              request: {
                subtype: "mcp_message",
                server_name: SERVER,
                // The launch's first request to a server is `initialize`, id 1; the call is id 2.
                message: {
                  jsonrpc: "2.0",
                  method: "notifications/cancelled",
                  params: { requestId: 2 },
                },
              },
            },
          },
          { text: "Stopped." },
          { result: "Stopped." },
        ],
      },
      (page: EventsWatch) => says(page, "Stopped"),
    ],
  ])("once %s, Allow does not run the call but tells the bot", async (_label, next, gone) => {
    const { page, bot, id } = await working(next);
    await gone(page);
    expect(await answer(id, "allow")).toBe(200);
    await host.until(() =>
      host
        .messageRecords(bot)
        .some(
          (m) => m.text.includes("<human-wait-result") && m.text.includes("Nothing has run yet"),
        ),
    );
    expect(requests()).toHaveLength(1);
    expect(created()).toEqual([]);
  });
});

test("Google's rules are in the prompt of whoever has its tools: a standard bot and a front's worker, not the front", async () => {
  await start();
  const rules = "## Google tools";
  const bot = await send("hello", []);
  await idle(bot);
  expect(host.launches()[0]?.appendSystemPrompt).toContain(rules);

  const front = host.createBot("Front");
  setChatMode(host.dataRoot, front, "background_tasks");
  expect((await host.ui("/api/open", { botId: front })).status).toBe(200);
  expect((await host.ui("/api/send", { text: "hello" })).status).toBe(200);
  await host.until(() => host.launches().length === 2);
  const launch = defined(host.launches()[1]);
  expect(launch.appendSystemPrompt).not.toContain(rules);
  expect(launch.agents?.worker?.prompt).toContain(rules);
  expect(launch.agents?.researcher?.prompt).not.toContain(rules);
});

test("a bot without a Google service has none of its rules", async () => {
  host = await startHandoffHost([], undefined, undefined, { google: google.endpoints });
  await idle(await send("hello", []));
  expect(host.launches()[0]?.appendSystemPrompt).not.toContain("## Google tools");
});
