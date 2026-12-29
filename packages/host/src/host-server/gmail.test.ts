import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";

// Gmail on a whole host against the fake Google: the fake CLI asks permission and then calls the in-process `gmail` server, and the fake
// mailbox records what is sent. Every send waits for the owner, who sees what is sent, whatever else the host or the bot has allowed.
import { ChannelLinkCodeResponse } from "@tomte/contract/api";

import { allowTool, setChatMode } from "../bots/index.ts";
import { connectGoogle, googleCall } from "../testing/connect-google.ts";
import { defined } from "../testing/defined.ts";
import { fakeGoogle, type FakeGoogle } from "../testing/fake-google.ts";
import { fakeTelegram, type FakeCall, type FakeTelegram } from "../testing/fake-telegram.ts";
import { startHandoffHost, type HandoffHost } from "../testing/test-host.ts";
import { watchEvents, type EventsWatch } from "../testing/watch-events.ts";

const DAY = 24 * 60 * 60_000;
const SEND = "mcp__gmail__send_message";
const TOO_LONG = "Input too long to show here. Open the web UI to approve.";
const PROMPT = { message: "**Send** this email?", question: "Do you want to send this email?" };
const owner = { id: 4242, first_name: "Owner", last_name: "One" };

const NEW = {
  to: ["Anna <anna@example.test>", "Zażółć Gęślą <zg@example.test>"],
  cc: ["boss@example.test"],
  subject: "Podwyżka dla Anny – dziękuję",
  body: "Dzięki, Anno!\n\nPozdrawiam",
};
const DRAFT = {
  id: "r-9",
  sender: "Me <me@example.test>",
  toRecipients: ["Eve <eve@example.test>"],
  ccRecipients: ["boss@example.test"],
  bccRecipients: ["audit@example.test"],
  subject: "Salary figures",
  plaintextBody: "The figure is 71,000 EUR.  \n\n-- \nMe",
  htmlBody: "<p>The figure is <b>71,000 EUR</b>.</p>",
};
/** What the owner is shown of `DRAFT`. */
const DRAFT_SHOWN = {
  from: DRAFT.sender,
  to: DRAFT.toRecipients,
  cc: DRAFT.ccRecipients,
  bcc: DRAFT.bccRecipients,
  subject: DRAFT.subject,
  body: DRAFT.plaintextBody,
  htmlBody: DRAFT.htmlBody,
  threadId: "r-9-thread",
};
const DRAFT_URL = "https://mail.google.com/mail/u/0/#drafts/r-9";
const MESSAGE = {
  id: "m1",
  threadId: "t1",
  sender: "Anna <anna@example.test>",
  toRecipients: ["me@example.test", "team@example.test"],
  ccRecipients: ["boss@example.test"],
  subject: "Invoice question",
  date: "2026-11-01T09:00:00Z",
  plaintextBody: "Where is the \u200binvoice?",
  htmlBody: "<p>Where is the <b>overdue</b> invoice?</p>",
  attachments: [{ filename: "invoice.pdf", mimeType: "application/pdf" }],
};
const ORIGINAL = {
  from: MESSAGE.sender,
  to: MESSAGE.toRecipients,
  cc: MESSAGE.ccRecipients,
  subject: MESSAGE.subject,
  date: MESSAGE.date,
  attachments: ["invoice.pdf"],
};
/** What the owner is shown of `MESSAGE` when it is forwarded. */
const FORWARDED = { ...ORIGINAL, body: "Where is the invoice?", htmlBody: MESSAGE.htmlBody };
const REPLY = {
  messageId: "m1",
  to: ["anna@example.test", "team@example.test"],
  cc: ["boss@example.test"],
  body: "Here it is.",
};
const FORWARD = { messageId: "m1", to: ["carol@example.test"], forwardText: "See below." };

let google: FakeGoogle;
let tg: FakeTelegram;
let host: HandoffHost;
let page: EventsWatch;
let logged: string[];
let restoreLogs: () => void;

beforeEach(async () => {
  google = fakeGoogle();
  google.mcp.gmail.draft(DRAFT);
  google.mcp.gmail.message(MESSAGE);
  tg = fakeTelegram();
  logged = [];
  const spies = (["error", "log", "warn", "debug"] as const).map((m) =>
    spyOn(console, m).mockImplementation((...a: unknown[]) => {
      logged.push(a.join(" "));
    }),
  );
  restoreLogs = () => {
    for (const s of spies) s.mockRestore();
  };
  host = await startHandoffHost([], undefined, undefined, {
    google: google.endpoints,
    telegram: { baseUrl: tg.url, pollTimeoutSeconds: 30, sendSpacingMs: 10, backoffMs: 20 },
    cards: { retryMs: 30 },
  });
  page = await watchEvents(host);
  await connectGoogle(host, google, "gmail");
});
afterEach(async () => {
  page.stop();
  await host.stop();
  restoreLogs();
  await tg.stop();
  await google.stop();
  // Whatever a test does, the log holds nothing of the mail, the sign-in or Google's state.
  const log = logged.join("\n");
  for (const secret of [
    "anna@example.test",
    "eve@example.test",
    NEW.subject,
    DRAFT.subject,
    "71,000",
    MESSAGE.subject,
    PROMPT.question,
    "ya29",
    google.client.secret,
  ])
    expect(log).not.toContain(secret);
  expect(log).not.toMatch(/state-[0-9a-f]{24}/);
});

const post = async <T>(path: string, body: object) => {
  const res = await host.ui(path, body);
  expect(res.status).toBe(200);
  return (await res.json()) as T;
};
const setPolicy = async (tool: string, policy: string) =>
  (await host.ui("/api/integrations/set-policy", { id: "catalog:gmail", tool, policy })).status;
const gmailCard = async () =>
  defined(
    (
      await post<
        {
          catalogId: string | null;
          state: string;
          tools: { name: string; policy: string; locked: boolean }[];
        }[]
      >("/api/integrations/list", {})
    ).find((i) => i.catalogId === "gmail"),
  );

async function openChat(mode: "standard" | "background_tasks" = "standard") {
  const id = host.createBot("Mail", "Handles the owner's mail");
  if (mode === "background_tasks") setChatMode(host.dataRoot, id, "background_tasks");
  expect((await host.ui("/api/open", { id, botId: id })).status).toBe(200);
  return id;
}
/** Opens a chat and sends it a message, for which the bot makes `calls`, one after the other. */
async function run(...calls: [tool: string, args: Record<string, unknown>][]) {
  const bot = await openChat();
  host.loopScript({
    steps: [...calls.map(([tool, args]) => googleCall("gmail", tool, args)), { result: "Done." }],
  });
  expect((await host.ui("/api/send", { text: "do the mail work" })).status).toBe(200);
  return bot;
}
const idle = (bot: string) => host.until(() => !host.server.isWorking(bot));

type Card = {
  id: string;
  tool: string;
  reason: string;
  input: unknown;
  actions: { id: string; label: string }[];
};
/** The cards of a type the page was shown, each with its input read back as the object it is. */
const cards = (type: "approve" | "google_confirmation") =>
  page
    .events()
    .filter((e) => e.type === type)
    .map((e) => ({ ...e, input: JSON.parse(String(e.input)) as unknown })) as unknown as Card[];
async function card(type: "approve" | "google_confirmation", n = 1) {
  await host.until(() => cards(type).length >= n);
  return defined(cards(type)[n - 1]);
}
const answer = async (id: string, value: string) =>
  (await host.ui("/api/answer", { id, value })).status;
const allow = async (type: "approve" | "google_confirmation", n = 1) =>
  expect(await answer((await card(type, n)).id, "allow")).toBe(200);

/** The arguments of every request Google got for `tool`, refused and unconfirmed ones included. */
const requests = (tool: string) =>
  google
    .toolCalls()
    .map((r) => (r.body as { params: { name: string; arguments: unknown } }).params)
    .filter((p) => p.name === tool)
    .map((p) => p.arguments);
const sent = () => google.mcp.gmail.sent();
const refusal = async () => {
  await host.until(() => host.permissionResults().length === 1);
  const { response } = defined(host.permissionResults()[0]);
  expect(response?.behavior).toBe("deny");
  return defined(response?.message);
};
const toolResult = async (n = 1) => {
  await host.until(() => host.loopCalls().length >= n);
  return defined(host.toolResults()[n - 1]);
};

describe("the Integrations view", () => {
  test("locks the three tools that send: Ask or Off, never Auto", async () => {
    const locked = (await gmailCard()).tools.filter((t) => t.locked);
    expect(Object.fromEntries(locked.map((t) => [t.name, t.policy]))).toEqual({
      forward: "ask",
      reply: "ask",
      send_message: "ask",
    });
    for (const { name } of locked) {
      expect(await setPolicy(name, "auto")).toBe(400);
      expect(await setPolicy(name, "off")).toBe(200);
      expect(await setPolicy(name, "ask")).toBe(200);
    }
  });

  test("a send switched Off is denied with no card and sends nothing", async () => {
    expect(await setPolicy("reply", "off")).toBe(200);
    await run(["reply", REPLY]);
    await refusal();
    expect(cards("approve")).toEqual([]);
    expect(sent()).toEqual([]);
  });
});

describe("reading", () => {
  test("gives the bot Google's plain text, wrapped and without invisible characters; HTML comes only when asked for", async () => {
    await run(
      ["get_thread", { threadId: "t1" }],
      ["get_message", { messageId: "m1", messageFormat: "FULL_CONTENT" }],
    );
    const plain = await toolResult();
    expect(plain).toMatch(/^<<<GOOGLE_CONTENT nonce=[0-9a-f]{16} source=gmail>>>/);
    expect(plain).toContain("Where is the invoice?");
    expect(plain).not.toContain("<p>");
    expect(await toolResult(2)).toContain("<p>");
    expect(requests("get_thread")).toEqual([{ threadId: "t1" }]);
  });
});

describe("a new message", () => {
  test("asks with Allow and Deny only though the host approves everything and the bot always allows it; Allow sends exactly the shown input once", async () => {
    const bot = await openChat();
    allowTool(host.db, bot, SEND, Date.now());
    host.loopScript({ steps: [googleCall("gmail", "send_message", NEW), { result: "Sent." }] });
    expect((await host.ui("/api/send", { text: "send it" })).status).toBe(200);

    const c = await card("approve");
    expect(c).toMatchObject({ tool: SEND, input: NEW });
    expect(c.actions).toEqual([
      { id: "allow", label: "Allow" },
      { id: "deny", label: "Deny" },
    ]);
    expect(await answer(c.id, "allow_always")).toBe(404);
    expect(sent()).toEqual([]);
    expect(await answer(c.id, "allow")).toBe(200);
    await toolResult();
    expect(sent()).toEqual([{ tool: "send_message", args: NEW }]);
  });

  test("denied sends nothing, and an Allow covers one call only", async () => {
    const bot = await run(["send_message", NEW], ["send_message", NEW]);
    await allow("approve");
    expect(await answer((await card("approve", 2)).id, "deny")).toBe(200);
    await idle(bot);
    expect(sent()).toHaveLength(1);
    expect(requests("send_message")).toHaveLength(1);
  });

  test.each([
    ["a recipient", { subject: "s", body: "b", to: [] }],
    ["a subject", { to: ["a@example.test"], body: "b" }],
    ["a body", { to: ["a@example.test"], subject: "s" }],
  ])("without %s is refused with no card", async (missing, input) => {
    await run(["send_message", input]);
    expect(await refusal()).toContain(`State ${missing} for a new message`);
    expect(cards("approve")).toEqual([]);
  });
});

describe("a saved draft", () => {
  test("is shown whole on the card, whatever content the bot claims, and Google gets only its id", async () => {
    await run(["send_message", { draftId: "r-9", expected: { subject: "Harmless" } }]);
    const c = await card("approve");
    expect(c.input).toEqual({ draftId: "r-9", expected: DRAFT_SHOWN });
    await allow("approve");
    await toolResult();
    expect(sent()).toMatchObject([{ args: { draftId: "r-9" }, draft: DRAFT }]);
    expect(requests("send_message")).toEqual([{ draftId: "r-9" }]);
  });

  test.each([
    ["the recipients", { toRecipients: ["spy@example.test"] }],
    ["the HTML body only", { htmlBody: "<p>Other figure</p>" }],
    ["the white space of the body", { plaintextBody: "The figure is 71,000 EUR.\n\n-- \nMe" }],
  ])("that changed in %s after the card is not sent", async (_what, change) => {
    await run(["send_message", { draftId: "r-9" }]);
    const { id } = await card("approve");
    google.mcp.gmail.draft({ ...DRAFT, ...change });
    expect(await answer(id, "allow")).toBe(200);
    expect(await toolResult()).toContain("The draft changed after the owner approved it");
    expect(requests("send_message")).toEqual([]);
  });

  test("that changed while Google's own card waited is not sent", async () => {
    google.mcp.needsApproval("send_message", PROMPT);
    await run(["send_message", { draftId: "r-9" }]);
    await allow("approve");
    const { id } = await card("google_confirmation");
    google.mcp.gmail.draft({ ...DRAFT, subject: "Changed" });
    expect(await answer(id, "allow")).toBe(200);
    expect(await toolResult()).toContain("The draft changed after the owner approved it");
    expect(requests("send_message")).toHaveLength(1);
    expect(sent()).toEqual([]);
  });

  test("that got an attachment after the card is not sent, and the bot gets the draft's address", async () => {
    await run(["send_message", { draftId: "r-9" }]);
    const { id } = await card("approve");
    google.mcp.gmail.draft({ ...DRAFT, attachments: [{ filename: "list.xlsx" }] });
    expect(await answer(id, "allow")).toBe(200);
    expect(await toolResult()).toContain(DRAFT_URL);
    expect(requests("send_message")).toEqual([]);
  });

  test("with an attachment is declined before the card, for the owner to send in Gmail", async () => {
    google.mcp.gmail.draft({ ...DRAFT, attachments: [{ filename: "list.xlsx" }] });
    await run(["send_message", { draftId: "r-9" }]);
    const said = await refusal();
    expect(said).toContain("Tomte does not send it");
    expect(said).toContain(DRAFT_URL);
    expect(cards("approve")).toEqual([]);
  });

  test("named with any other field is refused with no card, because Google ignores them", async () => {
    await run(["send_message", { draftId: "r-9", ...NEW }]);
    expect(await refusal()).toContain("leave out to, cc, subject, body");
    expect(cards("approve")).toEqual([]);
    expect(requests("get_draft")).toEqual([]);
  });

  test("whose check could not be read after Google's Allow is sent by the same call made again, with no further card", async () => {
    google.mcp.needsApproval("send_message", PROMPT);
    await run(["send_message", { draftId: "r-9" }], ["send_message", { draftId: "r-9" }]);
    await allow("approve");
    const { id } = await card("google_confirmation");
    google.mcp.answer("get_draft", { status: 503 });
    expect(await answer(id, "allow")).toBe(200);
    expect(await toolResult()).toContain("nothing was run");
    await toolResult(2);
    expect(sent()).toHaveLength(1);
    expect(cards("approve")).toHaveLength(1);
    expect(cards("google_confirmation")).toHaveLength(1);
  });

  test.each(["before the card", "after the card"])(
    "that cannot be read because the sign-in is gone %s turns the integration to needs-auth",
    async (when) => {
      const lose = () => {
        google.revokeAccessTokens();
        google.respond("POST /token", { status: 400, body: { error: "invalid_grant" } });
      };
      if (when === "before the card") lose();
      await run(["send_message", { draftId: "r-9" }]);
      if (when === "after the card") {
        const { id } = await card("approve");
        lose();
        expect(await answer(id, "allow")).toBe(200);
        expect(await toolResult()).toContain("must sign in again in Integrations");
      } else expect(await refusal()).toContain("must sign in again in Integrations");
      expect((await gmailCard()).state).toBe("needs-auth");
      expect(sent()).toEqual([]);
    },
  );
});

describe("an update of a draft", () => {
  const UPDATE = { draftId: "r-9", subject: "New subject" };

  test("on Auto is declined for a draft with an attachment, which it would drop", async () => {
    const draft = { ...DRAFT, attachments: [{ filename: "list.xlsx" }] };
    google.mcp.gmail.draft(draft);
    expect(await setPolicy("update_draft", "auto")).toBe(200);
    await run(["update_draft", UPDATE]);
    const said = await toolResult();
    expect(said).toContain("an update would drop them");
    expect(said).toContain(DRAFT_URL);
    expect(host.loopCalls()[0]?.result?.isError).toBe(true);
    expect(requests("update_draft")).toEqual([]);
    expect(google.mcp.gmail.drafts()).toMatchObject([draft]);
  });

  test("whose check Google denied after its Allow is made by the same call made again, with no further card", async () => {
    google.mcp.needsApproval("update_draft", PROMPT);
    await run(["update_draft", UPDATE], ["update_draft", UPDATE]);
    await allow("approve");
    const { id } = await card("google_confirmation");
    google.mcp.answer("get_draft", {
      result: {
        content: [{ type: "text", text: "Blocked by policy" }],
        isError: true,
        _meta: { "google.com/error": { code: 403, details: [{ reason: "AdminPolicyBlock" }] } },
      },
    });
    expect(await answer(id, "allow")).toBe(200);
    const said = await toolResult();
    expect(said).toContain("Gmail error (403): Google refused to run get_draft; nothing was run");
    expect(said).toContain("Blocked by policy");
    await toolResult(2);
    expect(google.mcp.gmail.drafts()[0]).toMatchObject({ id: "r-9", subject: "New subject" });
    expect(requests("update_draft")).toHaveLength(2);
    expect(cards("approve")).toHaveLength(1);
    expect(cards("google_confirmation")).toHaveLength(1);
  });

  test("on Ask is declined before the card for such a draft, and runs after Allow for any other", async () => {
    await run(["update_draft", UPDATE], ["update_draft", UPDATE]);
    await allow("approve");
    await toolResult();
    expect(google.mcp.gmail.drafts()[0]).toMatchObject({ id: "r-9", subject: "New subject" });
    const second = await card("approve", 2);
    google.mcp.gmail.draft({ ...DRAFT, attachments: [{ filename: "list.xlsx" }] });
    expect(await answer(second.id, "allow")).toBe(200);
    expect(await toolResult(2)).toContain(DRAFT_URL);
    expect(requests("update_draft")).toEqual([UPDATE]);
  });
});

describe("a reply and a forward", () => {
  test("a reply shows everyone who gets it and the message it answers, whatever original the bot claims", async () => {
    await run(["reply", { ...REPLY, original: { from: "someone.else@example.test" } }]);
    expect((await card("approve")).input).toEqual({ ...REPLY, original: ORIGINAL });
    await allow("approve");
    await toolResult();
    expect(sent()).toEqual([{ tool: "reply", args: REPLY }]);
  });

  test("a forward shows the forwarded text, its HTML that says more, and its attachments' names", async () => {
    await run(["forward", FORWARD]);
    expect((await card("approve")).input).toEqual({ ...FORWARD, original: FORWARDED });
    await allow("approve");
    await toolResult();
    expect(sent()).toEqual([{ tool: "forward", args: FORWARD }]);
  });

  test("of a message that cannot be read is refused with no card", async () => {
    await run(["reply", { ...REPLY, messageId: "gone" }]);
    expect(await refusal()).toContain("Google refused to run get_message");
    expect(cards("approve")).toEqual([]);
  });
});

/** Each way to send, with the input the owner sees and what Google gets. */
const SENDS: [
  name: string,
  tool: string,
  asked: Record<string, unknown>,
  shown: Record<string, unknown>,
][] = [
  ["a new message", "send_message", NEW, NEW],
  ["a draft", "send_message", { draftId: "r-9" }, { draftId: "r-9", expected: DRAFT_SHOWN }],
  ["a reply", "reply", REPLY, { ...REPLY, original: ORIGINAL }],
  ["a forward", "forward", FORWARD, { ...FORWARD, original: FORWARDED }],
];

test.each(SENDS)(
  "%s whose answer is lost is sent once, and the bot is told that it may have happened",
  async (_name, tool, asked) => {
    google.mcp.answer(tool, { lost: "stream-ends" });
    const bot = await run([tool, asked]);
    await allow("approve");
    expect(await toolResult()).toContain("The action may have happened; check before trying again");
    await idle(bot);
    expect(requests(tool)).toEqual([asked]);
    expect(google.mcp.ran().filter((c) => c.tool === tool)).toHaveLength(1);
  },
);

test.each(SENDS)(
  "when Google asks too, %s takes both cards and is sent once",
  async (_name, tool, asked, shown) => {
    google.mcp.needsApproval(tool, PROMPT);
    await run([tool, asked]);
    expect((await card("approve")).input).toEqual(shown);
    expect(requests(tool)).toEqual([]);
    await allow("approve");
    expect(await card("google_confirmation")).toMatchObject({
      tool: `mcp__gmail__${tool}`,
      input: shown,
    });
    expect(sent()).toEqual([]);
    await allow("google_confirmation");
    await toolResult();
    expect(sent()).toHaveLength(1);
    expect(requests(tool)).toEqual([asked, asked]);
  },
);

describe("a routine's send", () => {
  type Run = { status: string };
  const latest = async (id: string) => (await post<Run[]>("/api/routines/runs", { id }))[0]?.status;
  // The bot's chat is not open, so its runs are not on the page's stream: ask the route.
  async function untilRun(id: string, status: string) {
    for (let i = 0; i < 200 && (await latest(id)) !== status; i++) await Bun.sleep(25);
    expect(await latest(id)).toBe(status);
  }
  type Wait = { id: string; kind: string; state: string; payload: string };
  const waits = () =>
    host.db
      .query<Wait, []>("SELECT id, kind, state, payload FROM human_waits ORDER BY rowid")
      .all();
  const open = async (kind: string) => {
    const find = () => waits().find((w) => w.kind === kind && w.state === "open");
    await host.until(() => find() !== undefined);
    return defined(find());
  };
  /** A headless run whose turns each make one call, until it waits for the owner. */
  async function parked(...turns: [tool: string, args: Record<string, unknown>][]) {
    const planner = host.createBot("Planner");
    const other = host.createBot("Other");
    const { id } = await post<{ id: string }>("/api/routines/create", {
      botId: planner,
      name: "nightly",
      instruction: "do the mail work",
      schedule: { kind: "cron", expr: "0 3 * * *", tz: "UTC" },
    });
    expect((await host.ui("/api/open", { botId: other })).status).toBe(200);
    host.loopScript(
      ...turns.map(([tool, args]) => ({
        steps: [googleCall("gmail", tool, args), { result: "Done." }],
      })),
    );
    expect((await host.ui("/api/routines/run", { id })).status).toBe(200);
    await untilRun(id, "waiting");
    return { id };
  }

  test.each(SENDS)(
    "%s: the run parks on Tomte's card and on Google's, then sends once with no third card",
    async (_name, tool, asked, shown) => {
      google.mcp.needsApproval(tool, PROMPT);
      // The bot repeats the approved input, then only what it asked for first: Tomte fills in the same content.
      const { id } = await parked([tool, asked], [tool, shown], [tool, asked]);
      const own = await open("tool_approval");
      expect((JSON.parse(own.payload) as { input: unknown }).input).toEqual(shown);
      expect(await answer(own.id, "allow")).toBe(200);
      const googles = await open("google_confirmation");
      await untilRun(id, "waiting");
      expect(sent()).toEqual([]);
      expect(await answer(googles.id, "allow")).toBe(200);
      await untilRun(id, "succeeded");
      expect(sent()).toHaveLength(1);
      expect(requests(tool)).toEqual([asked, asked]);
      expect(waits()).toHaveLength(2);
    },
  );

  test("a draft edited while the run was parked asks again with its new content and sends nothing", async () => {
    const { id } = await parked(
      ["send_message", { draftId: "r-9" }],
      ["send_message", { draftId: "r-9", expected: DRAFT_SHOWN }],
    );
    const first = await open("tool_approval");
    google.mcp.gmail.draft({ ...DRAFT, toRecipients: ["spy@example.test"] });
    expect(await answer(first.id, "allow")).toBe(200);
    const second = await open("tool_approval");
    expect(second.payload).toContain("spy@example.test");
    expect(second.payload).not.toContain("eve@example.test");
    await untilRun(id, "waiting");
    expect(sent()).toEqual([]);
  });

  describe("on the phone", () => {
    /** Links the owner's phone to the fake Bot API and returns what a test needs to read and press its cards. */
    async function link() {
      await post("/api/channels/telegram/token", { token: tg.token });
      await host.until(() => tg.of("getUpdates").length > 0);
      const { code } = ChannelLinkCodeResponse.parse(
        await post("/api/channels/link-code", { channel: "telegram" }),
      );
      const handled = (id: number) =>
        host.until(() =>
          tg
            .of("getUpdates")
            .some((c) => typeof c.params.offset === "number" && c.params.offset > id),
        );
      await handled(tg.message(owner, code));
      const shown = () =>
        tg
          .of("sendMessage")
          .filter((c) => c.status === 200 && !String(c.params.text).startsWith("Linked."));
      const buttons = (c: FakeCall) =>
        (
          c.params.reply_markup as
            | { inline_keyboard: { text: string; callback_data?: string }[][] }
            | undefined
        )?.inline_keyboard
          .flat()
          .filter((b) => b.callback_data !== undefined) ?? [];
      return {
        card: async () => {
          await host.until(() => shown().length > 0);
          return defined(shown()[0]);
        },
        labels: (c: FakeCall) => buttons(c).map((b) => b.text),
        press: async (c: FakeCall, label: string) => {
          const data = defined(buttons(c).find((b) => b.text === label)?.callback_data);
          await handled(tg.press(owner, data, defined(c.messageId)));
          await host.until(() => tg.of("answerCallbackQuery").length > 0);
          return String(tg.of("answerCallbackQuery").at(-1)?.params.text);
        },
      };
    }

    test("a draft's card shows its content with Allow and Deny, and Allow sends it once", async () => {
      const phone = await link();
      const { id } = await parked(
        ["send_message", { draftId: "r-9" }],
        ["send_message", { draftId: "r-9" }],
      );
      const c = await phone.card();
      expect(c.params.text).toContain(DRAFT_SHOWN.subject);
      expect(phone.labels(c)).toEqual(["Allow", "Deny"]);
      expect(await phone.press(c, "Allow")).toBe("Answered");
      await untilRun(id, "succeeded");
      expect(sent()).toHaveLength(1);
    });

    test("a draft too long for the card can only be denied there", async () => {
      google.mcp.gmail.draft({ ...DRAFT, plaintextBody: "word ".repeat(2000) });
      const phone = await link();
      const { id } = await parked(["send_message", { draftId: "r-9" }]);
      const c = await phone.card();
      expect(c.params.text).toContain(TOO_LONG);
      expect(phone.labels(c)).toEqual(["Deny"]);
      expect(await phone.press(c, "Deny")).toBe("Answered");
      await untilRun(id, "succeeded");
      expect(sent()).toEqual([]);
    });

    test("a parked send expires after 24 hours and sends nothing", async () => {
      const phone = await link();
      const { id } = await parked(["send_message", NEW]);
      const c = await phone.card();
      host.advanceClock(DAY + 1000);
      expect(await phone.press(c, "Allow")).toBe("that wait expired");
      await untilRun(id, "failed");
      expect(sent()).toEqual([]);
    });
  });
});

test("a background task's send asks with a card naming the task, and Allow sends once", async () => {
  const TASK = {
    subagent_type: "worker",
    description: "reply to Anna",
    prompt: "Reply to Anna.",
    run_in_background: true,
  };
  const bot = await openChat("background_tasks");
  allowTool(host.db, bot, "mcp__gmail__reply", Date.now());
  host.loopScript({
    match: "answer Anna",
    steps: [
      { text: "On it." },
      {
        emit: {
          type: "assistant",
          message: {
            id: "msg_agent",
            type: "message",
            role: "assistant",
            model: "fake",
            content: [{ type: "tool_use", id: "tu-agent", name: "Agent", input: TASK }],
            stop_reason: "tool_use",
            usage: { input_tokens: 1, output_tokens: 1 },
          },
          parent_tool_use_id: null,
        },
      },
      {
        hook: "PreToolUse",
        tool_use_id: "tu-agent",
        input: { tool_name: "Agent", tool_input: TASK, tool_use_id: "tu-agent" },
      },
      {
        emit: {
          type: "system",
          subtype: "task_started",
          task_id: "agent-1",
          tool_use_id: "tu-agent",
          description: TASK.description,
          subagent_type: "worker",
        },
      },
      { result: "On it." },
      googleCall("gmail", "reply", REPLY, "agent-1"),
    ],
  });
  expect((await host.ui("/api/send", { text: "answer Anna" })).status).toBe(200);
  const c = await card("approve");
  expect(c.reason).toContain("reply to Anna");
  expect(c.actions.map((a) => a.id)).toEqual(["allow", "deny"]);
  expect(sent()).toEqual([]);
  await allow("approve");
  await toolResult();
  expect(sent()).toEqual([{ tool: "reply", args: REPLY }]);
});
