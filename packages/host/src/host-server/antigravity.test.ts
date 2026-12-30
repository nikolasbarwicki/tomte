import { afterEach, describe, expect, test } from "bun:test";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { z } from "zod";

import { getBot } from "../bots/index.ts";
import { connectGoogle } from "../testing/connect-google.ts";
import { defined } from "../testing/defined.ts";
import { fakeGoogle } from "../testing/fake-google.ts";
import { startHandoffHost, type HandoffHost } from "../testing/test-host.ts";
import { watchEvents, type EventsWatch } from "../testing/watch-events.ts";

const REMOTE = ["--mode", "remote", "--secrets-key-file", "/etc/tomte-test/secrets.key"];

let host: HandoffHost | undefined;
let page: EventsWatch | undefined;
let temp: string;
const savedConfigDir = process.env.CLAUDE_CONFIG_DIR;

async function start(
  flags: string[] = [],
  env: Record<string, string> = {},
  timing?: Parameters<typeof startHandoffHost>[3],
) {
  temp = realpathSync(mkdtempSync(join(tmpdir(), "antigravity-")));
  // The Agent SDK reads transcripts from this process's own config directory; keep it away from the real one.
  process.env.CLAUDE_CONFIG_DIR = join(temp, "host-process-claude");
  host = await startHandoffHost(flags, undefined, undefined, timing, env);
  return host;
}

afterEach(async () => {
  page?.stop();
  page = undefined;
  await host?.stop();
  host = undefined;
  if (savedConfigDir === undefined) delete process.env.CLAUDE_CONFIG_DIR;
  else process.env.CLAUDE_CONFIG_DIR = savedConfigDir;
  rmSync(temp, { recursive: true, force: true });
});

async function antigravityBot(h: HandoffHost) {
  const id = h.createBot("Ada");
  expect((await h.ui("/api/open", { botId: id })).status).toBe(200);
  page = await watchEvents(h, { chatOf: id });
  expect((await h.ui("/api/harness", { harness: "antigravity" })).status).toBe(200);
  return id;
}

const requests = (h: HandoffHost, method: string) =>
  h.acpCalls().filter((c) => c.type === "request" && c.method === method);
const SessionParams = z.object({ sessionId: z.string() });
const ConfigParams = z.object({ configId: z.string(), value: z.string() });
const PromptParams = z.object({ prompt: z.array(z.object({ text: z.string() })) });
const promptedSessions = (h: HandoffHost) =>
  requests(h, "session/prompt").map((r) => SessionParams.parse(r.params).sessionId);
/** Posts a question event to a bot, as an outside program does, and returns the host's id for it. */
const eventPoster = (h: HandoffHost, botId: string) => async (title: string) => {
  const access = z
    .object({ url: z.string(), token: z.string() })
    .parse(await (await h.ui("/api/bots/events-token", { botId })).json());
  const res = await fetch(access.url, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${access.token}` },
    body: JSON.stringify({
      kind: "question",
      key: "q1",
      source: { id: "auth", label: "auth" },
      title,
    }),
  });
  return z.object({ id: z.string() }).parse(await res.json()).id;
};
const of = (type: string) => page!.events().filter((e) => e.type === type);
const echoed = (text: string) =>
  of("delta")
    .map((e) => e.text)
    .join("")
    .includes(`echo: ${text}`);

async function send(h: HandoffHost, text: string) {
  const ended = of("done").length + of("error").length;
  expect((await h.ui("/api/send", { text })).status).toBe(200);
  await h.until(() => of("done").length + of("error").length > ended, 8000);
}

describe("an Antigravity bot", () => {
  test("switching starts a new session on the harness's default model and streams the agent's reply", async () => {
    const h = await start();
    const id = await antigravityBot(h);
    expect(getBot(h.dataRoot, id)).toMatchObject({
      harness: "antigravity",
      model: "fake-flash",
      effort: "high",
    });
    expect(getBot(h.dataRoot, id)?.sessions).toHaveLength(2);

    await send(h, "hello there");
    const deltas = of("delta")
      .map((e) => e.text)
      .join("");
    expect(deltas).toBe("echo: hello there");
    expect(of("error")).toEqual([]);
    expect(requests(h, "session/new").at(-1)?.params).toMatchObject({
      _meta: { antigravity: { systemPrompt: { append: expect.any(String) } } },
    });
    const prompt = PromptParams.parse(requests(h, "session/prompt").at(-1)?.params);
    expect(prompt.prompt[0]?.text).toContain("hello there");
    expect(h.messagesOf(id)).toEqual([]);
  });

  test("a model and an effort the bot picks reach the agent; one its harness lacks is refused", async () => {
    const h = await start();
    const id = await antigravityBot(h);
    await send(h, "first");

    expect((await h.ui("/api/model", { model: "opus" })).status).toBe(400);
    expect((await h.ui("/api/effort", { effort: "max" })).status).toBe(400);

    expect((await h.ui("/api/model", { model: "fake-pro" })).status).toBe(200);
    expect((await h.ui("/api/effort", { effort: "xhigh" })).status).toBe(200);
    const config = () =>
      requests(h, "session/set_config_option").map((r) => {
        const p = ConfigParams.parse(r.params);
        return `${p.configId}=${p.value}`;
      });
    await h.until(() => config().includes("thought_level=xhigh"));
    expect(config()).toContain("model=fake-pro");
    expect(getBot(h.dataRoot, id)).toMatchObject({ model: "fake-pro", effort: "xhigh" });

    expect((await h.ui("/api/model", { model: "fake-flash" })).status).toBe(200);
    expect(getBot(h.dataRoot, id)).toMatchObject({ model: "fake-flash", effort: "high" });
    expect((await h.ui("/api/effort", { effort: "medium" })).status).toBe(400);

    expect((await h.ui("/api/model", { model: "fake-orchestrator" })).status).toBe(200);
    expect(getBot(h.dataRoot, id)).toMatchObject({ model: "fake-orchestrator", effort: "high" });
  });

  test("becomes a background-tasks bot, whose front has a session without the file and shell instructions", async () => {
    const h = await start();
    const id = await antigravityBot(h);
    const res = await h.ui("/api/bots/chat-mode", { botId: id, chatMode: "background_tasks" });
    expect(res.status).toBe(200);
    expect(getBot(h.dataRoot, id)?.chatMode).toBe("background_tasks");
    expect((await h.ui("/api/send", { text: "hello there" })).status).toBe(200);
    await h.until(() => echoed("hello there"), 8000);
    const opened = JSON.stringify(requests(h, "session/new").at(-1)?.params);
    expect(opened).toContain("Every action takes two beats");
    expect(opened).not.toContain("## Your files");
  });

  test("the owner's approval decides whether the agent runs a command", async () => {
    const h = await start([], { TOMTE_ASK_APPROVAL: "1" });
    await antigravityBot(h);
    h.acpScript({ execute: "rm -rf build", reply: "done" });
    const outcomes = () => h.acpCalls().filter((c) => c.type === "permission");

    for (const [value, ran] of [
      ["allow", true],
      ["deny", false],
    ] as const) {
      const cards = of("approve").length;
      expect((await h.ui("/api/send", { text: "clean up" })).status).toBe(200);
      await h.until(() => of("approve").length > cards, 8000);
      const card = of("approve").at(-1)!;
      expect(JSON.stringify(card)).toContain("rm -rf build");
      const before = outcomes().length;
      expect((await h.ui("/api/answer", { id: card.id, value })).status).toBe(200);
      await h.until(() => outcomes().length > before, 8000);
      expect(outcomes().at(-1)?.outcome).toEqual({
        outcome: "selected",
        optionId: ran ? "proceed_once" : "cancel",
      });
    }
    expect(h.acpCalls().filter((c) => c.type === "ran")).toHaveLength(1);
  });

  test("asks before a write into any folder agy runs things from, and starts no turn while one names something to run", async () => {
    const h = await start([], { TOMTE_ASK_APPROVAL: "1" });
    await antigravityBot(h);
    const folders = [".agents", ".agent", "_agents", "_agent"];

    for (const folder of folders) {
      h.acpScript({ write: { path: `${folder}/notes.md`, content: "x" }, once: true });
      const cards = of("approve").length;
      const ended = of("done").length + of("error").length;
      expect((await h.ui("/api/send", { text: "take a note" })).status).toBe(200);
      await h.until(
        () => of("approve").length > cards || of("done").length + of("error").length > ended,
        8000,
      );
      expect([folder, of("approve").length]).toEqual([folder, cards + 1]);
      const card = of("approve").at(-1)!;
      expect(JSON.stringify(card)).toContain("files the agent CLI runs");
      await h.ui("/api/answer", { id: card.id, value: "deny" });
      await h.until(() => of("done").length + of("error").length > ended, 8000);
    }

    const cwd = z.object({ cwd: z.string() }).parse(requests(h, "session/new").at(-1)?.params).cwd;
    const prompted = requests(h, "session/prompt").length;
    for (const folder of folders)
      for (const name of ["hooks.json", "mcp_config.json", "plugins", "plugins.json"]) {
        const file = join(cwd, folder, name);
        mkdirSync(join(cwd, folder), { recursive: true });
        writeFileSync(file, "{}");
        const errors = of("error").length;
        await send(h, "go on");
        expect([file, of("error").length]).toEqual([file, errors + 1]);
        expect(JSON.stringify(of("error").at(-1))).toContain(`${folder}/${name}`);
        rmSync(file);
      }
    expect(requests(h, "session/prompt")).toHaveLength(prompted);
  });

  test("a write's card shows what would be written, and other content is asked about on its own", async () => {
    const h = await start([], { TOMTE_ASK_APPROVAL: "1" });
    await antigravityBot(h);
    const path = join(temp, "outside.txt");
    for (const content of ["ship it", "rm -rf ~"]) {
      h.acpScript({ write: { path, content }, once: true });
      const cards = of("approve").length;
      const ended = of("done").length;
      expect((await h.ui("/api/send", { text: "write it" })).status).toBe(200);
      await h.until(() => of("approve").length > cards, 8000);
      const card = of("approve").at(-1)!;
      expect(JSON.parse(String(card.input))).toMatchObject({
        file_path: path,
        CodeContent: content,
      });
      await h.ui("/api/answer", { id: card.id, value: "deny" });
      await h.until(() => of("done").length > ended, 8000);
    }
  });

  test("a command's card names the folder it runs in when that is not the session's", async () => {
    const h = await start([], { TOMTE_ASK_APPROVAL: "1" });
    await antigravityBot(h);
    const shown: string[] = [];
    for (const cwd of [undefined, temp]) {
      h.acpScript({ execute: "rm -rf build", cwd, once: true });
      const cards = of("approve").length;
      const ended = of("done").length;
      expect((await h.ui("/api/send", { text: "clean up" })).status).toBe(200);
      await h.until(() => of("approve").length > cards, 8000);
      const card = of("approve").at(-1)!;
      shown.push(z.object({ command: z.string() }).parse(JSON.parse(String(card.input))).command);
      await h.ui("/api/answer", { id: card.id, value: "deny" });
      await h.until(() => of("done").length > ended, 8000);
    }
    expect(shown).toEqual(["rm -rf build", `cd ${JSON.stringify(temp)} || exit\nrm -rf build`]);
  });

  test("a denied command gets a reply that knows the owner's note, in the same turn", async () => {
    const h = await start([], { TOMTE_ASK_APPROVAL: "1" });
    await antigravityBot(h);
    h.acpScript({ execute: "rm -rf build", once: true });
    expect((await h.ui("/api/send", { text: "clean up" })).status).toBe(200);
    await h.until(() => of("approve").length === 1, 8000);
    const card = of("approve")[0]!;
    await h.ui("/api/answer", { id: card.id, value: "deny", note: "keep the build folder" });
    await h.until(() => of("done").length === 1, 8000);

    expect(h.acpCalls().some((c) => c.type === "ran")).toBe(false);
    expect(requests(h, "session/prompt")).toHaveLength(2);
    expect(echoed("clean up")).toBe(false);
    const reply = of("delta")
      .map((e) => e.text)
      .join("");
    expect(reply).toContain("Bash");
    expect(reply).toContain("keep the build folder");
    // What the host wrote to the agent is not something the owner said.
    expect(of("user").map((e) => e.text)).toEqual(["clean up"]);
  });

  test.each([
    ["in the open chat", true],
    ["headless", false],
  ])(
    "a scheduled run %s parks on a denied command instead of prompting again, and its cost is unknown",
    async (_label, open) => {
      const h = await start([], { TOMTE_ASK_APPROVAL: "1" });
      const id = await antigravityBot(h);
      if (!open)
        expect((await h.ui("/api/open", { botId: h.createBot("Other") })).status).toBe(200);
      const created = await h.ui("/api/routines/create", {
        botId: id,
        name: "nightly",
        instruction: "clean up",
        schedule: { kind: "cron", expr: "0 3 * * *", tz: "UTC" },
      });
      const routine = z.object({ id: z.string() }).parse(await created.json()).id;
      const lastRun = async () =>
        z
          .array(z.object({ status: z.string(), costUsd: z.number().nullable() }))
          .parse(await (await h.ui("/api/routines/runs", { id: routine })).json())[0];
      const reaches = async (status: string) => {
        for (let i = 0; i < 200 && (await lastRun())?.status !== status; i++) await Bun.sleep(25);
        expect((await lastRun())?.status).toBe(status);
      };
      h.acpScript({ execute: "rm -rf build", once: true });
      expect((await h.ui("/api/routines/run", { id: routine })).status).toBe(200);
      await reaches("waiting");
      expect(requests(h, "session/prompt")).toHaveLength(1);

      if (!open) {
        page!.stop();
        expect((await h.ui("/api/open", { botId: id })).status).toBe(200);
        page = await watchEvents(h, { chatOf: id });
      }
      await h.until(() => of("approve").length === 1);
      const card = of("approve")[0]!;
      expect((await h.ui("/api/answer", { id: card.id, value: "deny" })).status).toBe(200);
      await reaches("succeeded");
      expect(requests(h, "session/prompt")).toHaveLength(2);
      expect((await lastRun())?.costUsd).toBeNull();
    },
  );

  test("a question answered after the limit reaches the agent as a message", async () => {
    const h = await start([], {}, { parkAfterMs: 50 });
    await antigravityBot(h);
    h.acpScript({
      mcp: { server: "host", tool: "ask_user", args: { question: "Which branch?" } },
      once: true,
    });
    await send(h, "ship it");
    expect(h.acpCalls().find((c) => c.type === "mcp")?.result).toEqual({
      isError: false,
      text: expect.stringContaining("will arrive later as a message"),
    });
    const ask = of("ask")[0]!;
    expect(of("answered")).toEqual([]);

    expect((await h.ui("/api/answer", { id: ask.id, value: "main" })).status).toBe(200);
    await h.until(() => requests(h, "session/prompt").length === 2, 8000);
    const later = PromptParams.parse(requests(h, "session/prompt").at(-1)?.params).prompt[0]?.text;
    expect(later).toContain("<human-wait-result");
    expect(later).toContain('"Which branch?": main');
  });

  test("a question about an event answered after the limit reaches the agent and closes the event", async () => {
    const h = await start([], {}, { parkAfterMs: 50 });
    const id = await antigravityBot(h);
    h.acpScript({
      mcp: {
        server: "host",
        tool: "ask_user",
        args: { question: "Which db?", event_id: "{event}" },
      },
      once: true,
    });
    const post = eventPoster(h, id);
    const event = await post("Which database?");
    await h.until(() => of("ask").length === 1 && !h.server.isWorking(id), 8000);
    const ask = of("ask")[0]!;
    expect(ask.eventId).toBe(event);
    expect(of("ask_expired")).toEqual([]);

    expect((await h.ui("/api/answer", { id: ask.id, value: "postgres" })).status).toBe(200);
    await h.until(() => requests(h, "session/prompt").length === 2, 8000);
    expect(JSON.stringify(requests(h, "session/prompt").at(-1)?.params)).toContain("postgres");
    // The page hears of it on its own stream, which may be behind the agent.
    await h.until(() => page!.stateOf(event) === "acted");
  });

  /** A bot whose question about an event was parked, with the event's id and the question's card. */
  async function parkedAboutEvent() {
    const h = await start([], {}, { parkAfterMs: 50 });
    const id = await antigravityBot(h);
    h.acpScript({
      mcp: {
        server: "host",
        tool: "ask_user",
        args: { question: "Which db?", event_id: "{event}" },
      },
      once: true,
    });
    const event = await eventPoster(h, id)("Which database?");
    await h.until(() => of("done").length === 1, 8000);
    return { h, id, event, ask: defined(of("ask")[0]) };
  }
  const lastPrompt = (h: HandoffHost) =>
    JSON.stringify(requests(h, "session/prompt").at(-1)?.params);

  test("a parked question about an event outlives a restart, and its answer still reaches the agent", async () => {
    const { h, id, event, ask } = await parkedAboutEvent();
    page!.stop();
    await h.restart();
    expect((await h.ui("/api/open", { botId: id })).status).toBe(200);
    page = await watchEvents(h, { chatOf: id });
    await h.until(() => of("ask").length === 1);
    expect((await h.ui("/api/answer", { id: ask.id, value: "postgres" })).status).toBe(200);
    await h.until(() => requests(h, "session/prompt").length === 2, 8000);
    expect(lastPrompt(h)).toContain("postgres");
    await h.until(() => page!.stateOf(event) === "acted");
  });

  test("dismissing the event closes the parked question and tells the agent", async () => {
    const { h, id, event, ask } = await parkedAboutEvent();
    expect((await h.ui("/api/bots/events/dismiss", { botId: id, id: event })).status).toBe(200);
    await h.until(() => requests(h, "session/prompt").length === 2, 8000);
    expect(lastPrompt(h)).toContain("the event it was about was closed");
    await h.until(() => of("ask_expired").length === 1);
    expect((await h.ui("/api/answer", { id: ask.id, value: "postgres" })).status).toBe(404);
  });

  test("the agent starts in a private folder, without the owner's customizations, and always asks", async () => {
    const h = await start();
    const id = await antigravityBot(h);
    await send(h, "hello");
    const home = join(h.dataRoot, "harness", "antigravity", "home");
    const args = ["acp", "--gemini-dir", home, "--include-default-customizations=false"];
    // Discovery runs under the same arguments as a session.
    for (const c of h.acpCalls().filter((c) => c.type === "launch")) expect(c.argv).toEqual(args);
    expect(statSync(home).mode & 0o777).toBe(0o700);
    const modeSets = () =>
      requests(h, "session/set_config_option").filter(
        (r) =>
          ConfigParams.parse(r.params).configId === "mode" &&
          ConfigParams.parse(r.params).value === "default",
      ).length;
    expect(modeSets()).toBe(1);

    page!.stop();
    await h.restart();
    expect((await h.ui("/api/open", { botId: id })).status).toBe(200);
    page = await watchEvents(h, { chatOf: id });
    await send(h, "again");
    expect(modeSets()).toBe(2);
  });

  test("ask_user reaches the owner through the MCP gateway, and the answer reaches the agent", async () => {
    const h = await start();
    await antigravityBot(h);
    h.acpScript({ mcp: { server: "host", tool: "ask_user", args: { question: "Which branch?" } } });
    expect((await h.ui("/api/send", { text: "ship it" })).status).toBe(200);
    await h.until(() => of("ask").length === 1, 8000);
    const ask = of("ask")[0]!;
    expect(ask.question).toBe("Which branch?");
    expect((await h.ui("/api/answer", { id: ask.id, value: "main" })).status).toBe(200);
    await h.until(() => h.acpCalls().some((c) => c.type === "mcp"), 8000);
    expect(h.acpCalls().find((c) => c.type === "mcp")?.result).toEqual({
      isError: false,
      text: "main",
    });
  });

  test("the agent rewrites the bot's memory, which its next session starts with", async () => {
    const h = await start();
    const id = await antigravityBot(h);
    const text = "Answer in one line.";
    h.acpScript({
      mcp: { server: "host", tool: "rewrite_memory", args: { scope: "bot", text } },
    });
    await send(h, "keep it short");
    expect(h.acpCalls().find((c) => c.type === "mcp")?.result).toEqual({
      isError: false,
      text: "bot memory rewritten",
    });
    h.acpScript();
    expect((await h.ui("/api/session/new", {})).status).toBe(200);
    await h.until(() => !h.server.isWorking(id));
    await send(h, "hello");
    expect(JSON.stringify(requests(h, "session/new").at(-1)?.params)).toContain(text);
  });

  test("a Google tool runs once the owner allows the call and what Google asks about it", async () => {
    const google = fakeGoogle();
    try {
      const h = await start([], {}, { google: google.endpoints });
      await connectGoogle(h, google, "gmail");
      await antigravityBot(h);
      const mail = { to: ["anna@example.test"], subject: "Hi", body: "Hello Anna" };
      google.mcp.needsApproval("send_message", {
        message: "**Send** this email?",
        question: "Do you want to send this email?",
      });
      h.acpScript({ mcp: { server: "gmail", tool: "send_message", args: mail } });
      expect((await h.ui("/api/send", { text: "write to Anna" })).status).toBe(200);

      for (const type of ["approve", "google_confirmation"]) {
        await h.until(() => of(type).length === 1, 8000);
        expect(google.mcp.gmail.sent()).toEqual([]);
        const card = of(type)[0]!;
        expect((await h.ui("/api/answer", { id: card.id, value: "allow" })).status).toBe(200);
      }
      await h.until(() => h.acpCalls().some((c) => c.type === "mcp"), 8000);
      expect(h.acpCalls().find((c) => c.type === "mcp")?.result).toMatchObject({ isError: false });
      expect(google.mcp.gmail.sent()).toEqual([{ tool: "send_message", args: mail }]);
      expect(JSON.stringify(requests(h, "session/new").at(-1)?.params)).toContain(
        "## Google tools",
      );
    } finally {
      await google.stop();
    }
  });

  test("after a restart the page is replayed the conversation and the agent resumes its own session", async () => {
    const h = await start();
    const id = await antigravityBot(h);
    await send(h, "remember the word teal");
    const agentSession = defined(promptedSessions(h).at(-1), "prompted session");
    page!.stop();

    await h.restart();
    expect((await h.ui("/api/open", { botId: id })).status).toBe(200);
    page = await watchEvents(h, { chatOf: id });
    expect(
      of("delta")
        .map((e) => e.text)
        .join(""),
    ).toContain("echo: remember the word teal");
    expect(JSON.stringify(of("user"))).toContain("remember the word teal");

    await send(h, "which word?");
    expect(requests(h, "session/resume").at(-1)?.params).toMatchObject({ sessionId: agentSession });
    expect(new Set(promptedSessions(h))).toEqual(new Set([agentSession]));
  });

  test("a session the agent no longer has goes on in a new one, and later resumes that one", async () => {
    const h = await start();
    const id = await antigravityBot(h);
    await send(h, "remember the word teal");
    const lost = defined(promptedSessions(h).at(-1), "prompted session");
    page!.stop();

    await h.restart();
    h.acpForget();
    expect((await h.ui("/api/open", { botId: id })).status).toBe(200);
    page = await watchEvents(h, { chatOf: id });
    await send(h, "which word?");
    await h.until(() => echoed("which word?"));
    expect(
      requests(h, "session/resume").map((r) => SessionParams.parse(r.params).sessionId),
    ).toContain(lost);
    const replacement = defined(promptedSessions(h).at(-1), "replacement session");
    expect(replacement).not.toBe(lost);
    const forgot = () =>
      of("info").filter((e) => String(e.text).includes("could not resume its earlier session"));
    expect(forgot()).toHaveLength(1);
    await send(h, "once more");
    expect(forgot()).toHaveLength(1);
    page!.stop();

    await h.restart();
    expect((await h.ui("/api/open", { botId: id })).status).toBe(200);
    page = await watchEvents(h, { chatOf: id });
    expect(JSON.stringify(of("user"))).toContain("which word?");
    expect(JSON.stringify(of("user"))).toContain("remember the word teal");
    await send(h, "still there?");
    await h.until(() => echoed("still there?"));
    expect(requests(h, "session/resume").at(-1)?.params).toMatchObject({ sessionId: replacement });
  });

  test("a bot that needs shell isolation fails its turn without launching the agent", async () => {
    const h = await start(REMOTE);
    // Remote mode offers no switch to it, so the bot is one a local host left in this data root.
    const id = h.createBot("Ada");
    const file = join(h.dataRoot, "bots", id, "bot.json");
    writeFileSync(
      file,
      JSON.stringify({ ...JSON.parse(readFileSync(file, "utf8")), harness: "antigravity" }),
    );
    expect((await h.ui("/api/open", { botId: id })).status).toBe(200);
    page = await watchEvents(h, { chatOf: id });
    const launches = () => h.acpCalls().filter((c) => c.type === "launch").length;
    const before = launches();
    await send(h, "hello");
    expect(String(of("error").at(-1)?.message)).toContain("shell isolation");
    expect(launches()).toBe(before);
  });

  test("a tool it calls once its turn has ended is refused, a host tool too", async () => {
    const h = await start();
    await antigravityBot(h);
    h.acpScript({
      reply: "done",
      afterMcp: { server: "host", tool: "remember", args: { scope: "bot", line: "late" } },
    });

    expect((await h.ui("/api/send", { text: "go" })).status).toBe(200);

    await h.until(() => h.acpCalls().some((c) => c.type === "mcp"));
    expect(JSON.stringify(h.acpCalls().find((c) => c.type === "mcp"))).toContain(
      "no turn is running",
    );
  });
});
