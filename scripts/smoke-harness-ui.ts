// Browser regression for running bots on several harnesses, against the fake CLIs:
//   bun scripts/smoke-harness-ui.ts          (CHROME_PATH names a Chrome/Chromium binary; macOS's Google Chrome by default)
//   SMOKE_SHOTS_DIR=<dir> bun scripts/smoke-harness-ui.ts   also saves every state, light and dark, wide and narrow
// Same harness as the other smokes (scripts/smoke-kit.ts). The host runs the fake Claude, Codex, ACP (Antigravity, OpenCode) and Pi
// CLIs of packages/host/src/testing; an install is answered by a local fake download, so nothing reaches the network.
// Each state is asserted and, with SMOKE_SHOTS_DIR, saved as `<state>-<light|dark>-<wide|narrow>.png` (1440x900 and 390x844, reduced
// motion); a state whose page scrolls is also saved whole as `<state>-full-…`. Without it each state is asserted once, wide and light.
// Exits non-zero on the first failed check.
import { mkdir } from "node:fs/promises";
import { join } from "node:path";

import type { Locator } from "playwright-core";

import { frontCalls } from "../packages/host/src/testing/background-tasks.ts";
import { sendWithEnter, startSmoke } from "./smoke-kit.ts";

const OUT = process.env.SMOKE_SHOTS_DIR;

// The host runs in this process, so a release it downloads comes from here: held until the smoke lets go, then refused.
const download = Promise.withResolvers<void>();
const asked: string[] = [];
const realFetch = globalThis.fetch;
globalThis.fetch = Object.assign(
  async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : input);
    if (url.hostname === "127.0.0.1" || url.hostname === "localhost") return realFetch(input, init);
    asked.push(url.href);
    await download.promise;
    return new Response("unavailable", { status: 503 });
  },
  { preconnect: realFetch.preconnect },
);

const smoke = await startSmoke("harness-ui", {
  env: { TOMTE_ASK_APPROVAL: "1" },
  clis: { claude: "missing", agy: "missing" },
});
const { host, page, check, pageErrors } = smoke;

const ADAPTERS = ["codex", "antigravity", "opencode", "pi"] as const;
const HARNESSES = ["claude", ...ADAPTERS] as const;
type Harness = (typeof HARNESSES)[number];
const NAMES: Record<Harness, string> = {
  claude: "Claude",
  codex: "Codex",
  antigravity: "Antigravity",
  opencode: "OpenCode",
  pi: "Pi",
};
const BOTS: Record<Harness, string> = {
  claude: "Clara",
  codex: "Cody",
  antigravity: "Gemma",
  opencode: "Otto",
  pi: "Pia",
};

const WIDE = { width: 1440, height: 900 };
const NARROW = { width: 390, height: 844 };
const VIEWS = OUT
  ? (["light", "dark"] as const).flatMap((theme) => [
      { theme, view: "wide", size: WIDE },
      { theme, view: "narrow", size: NARROW },
    ])
  : [{ theme: "light" as const, view: "wide", size: WIDE }];

const main = page.getByRole("main").first();
const goto = (path: string) => page.goto(`${host.clientUrl}${path}`);

/** Asserts one state in every view, and saves it there. `show` brings the state up in the view and asserts it. */
async function state(name: string, show: (narrow: boolean) => Promise<void>) {
  console.log(name);
  for (const { theme, view, size } of VIEWS) {
    await page.setViewportSize(size);
    await page.emulateMedia({ colorScheme: theme, reducedMotion: "reduce" });
    await show(view === "narrow");
    const wider = await page.evaluate(
      () => document.documentElement.scrollWidth - window.innerWidth,
    );
    check(
      wider <= 0,
      `${name} ${view} ${theme}: the page is not wider than the window (${wider}px)`,
    );
    if (!OUT) continue;
    // Popups and drawers move in even with reduced motion.
    await Bun.sleep(300);
    await page.screenshot({ path: join(OUT, `${name}-${theme}-${view}.png`) });
    // A page that scrolls inside the window is also saved whole.
    const below = await page.evaluate(() =>
      Math.max(
        0,
        ...[...document.querySelectorAll("main .overflow-y-auto")].map(
          (e) => e.scrollHeight - e.clientHeight,
        ),
      ),
    );
    if (below > 0 && name.startsWith("models-")) {
      await page.setViewportSize({ width: size.width, height: size.height + below });
      await Bun.sleep(200);
      await page.screenshot({ path: join(OUT, `${name}-full-${theme}-${view}.png`) });
      await page.setViewportSize(size);
    }
  }
  await page.setViewportSize(WIDE);
}

/** Opens a harness's row, or closes the open one. */
const toggleRow = (id: Harness) =>
  main.getByRole("button", { name: NAMES[id], exact: true }).click();
/** The status of a harness's row, which a screen reader hears in every state. */
const badge = (id: Harness, label: string) =>
  page.getByRole("status").filter({ hasText: new RegExp(`^${NAMES[id]}: ${label}$`) });
const badges = async (labels: Partial<Record<Harness, string>>) => {
  for (const [id, label] of Object.entries(labels)) await badge(id as Harness, label).waitFor();
};
const all = (label: string) => Object.fromEntries(HARNESSES.map((id) => [id, label]));

const models = async () => {
  await goto("/settings/models");
  await page.getByRole("button", { name: "Refresh", exact: true }).waitFor();
};
/** Asks every CLI again, as the Refresh button does. */
const refresh = () => page.getByRole("button", { name: "Refresh", exact: true }).click();
const signIn = (signedIn: Partial<Record<Harness, boolean>>) => {
  for (const [id, on] of Object.entries(signedIn))
    if (id === "claude") host.setSignedIn(on);
    else host.setHarnessSignedIn(id as Exclude<Harness, "claude">, on);
};
const everyone = (on: boolean) => Object.fromEntries(HARNESSES.map((id) => [id, on]));

const openBot = async (botId: string) => {
  expect200(await host.ui("/api/open", { botId }), "open");
};
function expect200(res: Response, what: string) {
  if (res.status !== 200) throw new Error(`smoke failed: ${what} answered ${res.status}`);
}

const box = (id: Harness) =>
  page.getByRole("textbox", { name: `Message ${BOTS[id]}`, exact: true });
const bots = {} as Record<Harness, string>;
const chat = async (id: Harness) => {
  await goto(`/bots/${bots[id]}`);
  await box(id).waitFor();
};
const send = async (id: Harness, text: string) => {
  await box(id).fill(text);
  await sendWithEnter(box(id));
};
const seen = (text: string | RegExp) => main.getByText(text).last().waitFor();
/** No bot is working any more, so the next message is not queued. */
const idle = () =>
  page.getByRole("img", { name: "Working" }).first().waitFor({ state: "detached" });
/** Sends `text` and waits for the reply that ends the turn. */
const turn = async (id: Harness, text: string, reply: string | RegExp) => {
  await send(id, text);
  await seen(reply);
  await idle();
};

const STREAM = "Here is the plan for the build folder: first list it, then remove the stale files.";
const DENIED = "I left the build folder as it is.";
const LATE = "Thanks. I will tidy the docs folder.";
const QUESTION = {
  question: "Which folder should I tidy?",
  options: ["src", "docs"],
};
const REMEMBER = { server: "host", tool: "remember", args: { scope: "bot", line: "Tidy build/" } };
const ASK = { server: "host", tool: "ask_user", args: QUESTION };

/** Tells an adapter's fake what its next turn does. */
const script = (id: Exclude<Harness, "claude">, next: object) => {
  if (id === "antigravity") host.acpScript({ ...next, once: true });
  else host.harnessScript(id, { ...next, once: true });
};
const reply = (id: Exclude<Harness, "claude">, text: string, more: object = {}) =>
  script(id, { ...(id === "codex" ? { say: text } : { reply: text }), ...more });

/** What the fake Claude streams as one reply that waits for the file `stream-go` halfway. */
function claudeStream() {
  const half = Math.ceil(STREAM.length / 2);
  const stream = (event: object) => ({
    emit: { type: "stream_event", event, parent_tool_use_id: null },
  });
  const delta = (text: string) =>
    stream({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text } });
  return [
    stream({ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } }),
    delta(STREAM.slice(0, half)),
    { waitFor: "stream-go" },
    delta(STREAM.slice(half)),
    stream({ type: "content_block_stop", index: 0 }),
  ];
}

try {
  if (OUT) await mkdir(OUT, { recursive: true });

  await models();
  await state("models-missing", async () => {
    await badges(all("Not installed"));
    await seen("Set up one of these to create a bot");
  });

  // First run lands on Settings, Models; leaving it shows the welcome that sends the owner back.
  await goto("/");
  await badges(all("Not installed"));
  await page.getByRole("link", { name: "Back to app" }).click();
  await state("first-run-none", async () => {
    await seen("Set up an agent first");
    await main.getByRole("link", { name: "Open Models" }).waitFor();
  });

  await models();
  for (const id of ["claude", "codex", "opencode", "pi"] as const) {
    await main.getByRole("button", { name: `Install ${NAMES[id]}`, exact: true }).click();
    await badge(id, "Installing").waitFor();
  }
  await state("models-installing", async () => {
    await badges({
      claude: "Installing",
      codex: "Installing",
      opencode: "Installing",
      pi: "Installing",
      antigravity: "Not installed",
    });
  });
  download.resolve();
  await state("models-install-failed", async () => {
    await badges({
      claude: "Install failed",
      codex: "Install failed",
      opencode: "Install failed",
      pi: "Install failed",
    });
    // The row installed last is the open one; it stays open in the group it moved to.
    await seen(/answered 503/);
    await main.getByRole("region", { name: "Needs attention" }).getByText("Pi").first().waitFor();
    await main.getByRole("button", { name: "Try again: Codex", exact: true }).waitFor();
  });
  check(
    asked.some((u) => u.startsWith("https://registry.npmjs.org/")) &&
      asked.some((u) => u.startsWith("https://github.com/")),
    "the installs asked for their releases, and got the fake download",
  );

  host.installClaude();
  for (const id of ADAPTERS) host.setHarnessInstalled(id, true);
  signIn(everyone(false));
  await refresh();
  await state("models-signed-out", async () => {
    await badges(all("Not signed in"));
    await main.getByRole("button", { name: "Copy the Pi sign-in command" }).waitFor();
  });
  await main.getByRole("button", { name: "Sign in to Claude", exact: true }).click();
  // The button is gone with the row open, so the panel has its focus.
  await page.waitForFunction(() => document.activeElement?.getAttribute("aria-label") === "Claude");
  await state("models-claude-sign-in", async () => {
    await main.getByRole("button", { name: "Sign in", exact: true }).waitFor();
    // One row is open at a time.
    await main
      .getByRole("button", { name: "Copy the Pi sign-in command" })
      .waitFor({ state: "detached" });
  });
  await main.getByRole("button", { name: "Long-lived token", exact: true }).click();
  await main.getByLabel("Token", { exact: true }).fill("not-a-token");
  await state("models-claude-token", async () => {
    await main.getByRole("alert").waitFor();
    check(
      await main.getByRole("button", { name: "Save", exact: true }).isDisabled(),
      "a token of the wrong shape cannot be saved",
    );
  });
  await main.getByRole("button", { name: "Custom provider", exact: true }).click();
  await state("models-claude-gateway", async () => {
    await main.getByLabel("Base URL").waitFor();
  });
  await toggleRow("claude");

  signIn(everyone(true));
  for (const id of ADAPTERS) host.setHarnessVersion(id, "99.0.0");
  await refresh();
  await badges(all("Ready"));
  await toggleRow("codex");
  await state("models-untested", async () => {
    await main
      .getByText(/99\.0\.0 is untested/)
      .nth(ADAPTERS.length - 1)
      .waitFor();
    await seen(/you have 99\.0\.0/);
    await main.getByRole("button", { name: /^Install Codex \d/ }).waitFor();
  });

  for (const id of ADAPTERS) host.setHarnessVersion(id);
  await refresh();
  await state("models-ready", async () => {
    await badges(all("Ready"));
    await main.getByText(/99/).first().waitFor({ state: "detached" });
    await main.getByRole("list", { name: "Codex models" }).waitFor();
  });
  await toggleRow("claude");
  await main.getByRole("button", { name: "Change how Claude signs in" }).click();
  await state("models-claude-ready", async () => {
    await main.getByRole("button", { name: "Sign in again", exact: true }).waitFor();
  });
  // The URL names the open row, so a reload keeps it.
  await page.reload();
  await main.getByRole("list", { name: "Claude models" }).waitFor();

  signIn({ ...everyone(false), codex: true });
  await refresh();
  await badges({ ...all("Not signed in"), codex: "Ready" });
  await goto("/");
  await state("first-run-one", async () => {
    await seen("Create your first bot");
  });

  signIn(everyone(true));
  await models();
  await refresh();
  await badges(all("Ready"));
  await goto("/");
  await main.getByRole("button", { name: "New bot" }).click();
  const dialog = page.getByRole("dialog");
  await dialog.getByLabel("Name").fill("Nova");
  await dialog.getByLabel("Purpose").fill("Keeps the build folder tidy");
  await state("new-bot", async () => {
    await dialog.getByRole("button", { name: "Create bot" }).waitFor();
  });
  await page.keyboard.press("Escape");

  for (const id of HARNESSES) {
    bots[id] = host.createBot(BOTS[id]);
    await openBot(bots[id]);
    if (id !== "claude") expect200(await host.ui("/api/harness", { harness: id }), `switch ${id}`);
  }

  const settings = page.getByTestId("model-settings");
  for (const id of HARNESSES) {
    await chat(id);
    await state(`picker-${id}`, async () => {
      // Opened anew in each view: it takes its place when it opens.
      await page.keyboard.press("Escape");
      await settings.waitFor({ state: "detached" });
      await page.getByRole("button", { name: "Model and chat" }).click();
      const group = settings.getByRole("group", { name: "Harness" });
      await group.getByRole("button", { name: NAMES[id], exact: true, pressed: true }).waitFor();
      for (const label of ["Model", "Reasoning effort"])
        check(
          (await settings.getByRole("group", { name: label, exact: true }).count()) === 1,
          `${NAMES[id]}: the picker offers ${label.toLowerCase()}`,
        );
      await fits(settings, `${NAMES[id]}'s picker`);
    });
    await page.keyboard.press("Escape");
  }

  // The fake Claude counts the scripts it has used by their place, so what comes later is added at the end.
  const claudeScripts: Parameters<typeof host.loopScript> = [];
  const scriptClaude = (...more: typeof claudeScripts) => {
    claudeScripts.push(...more);
    host.loopScript(...claudeScripts);
  };
  // The fake Claude takes one script per message that contains its `match`. As the real CLI does, it ends a turn on the text it
  // streamed last, which the sidebar then shows.
  const says = (text: string) => [{ text }, { result: text }];
  scriptClaude(
    { match: "hello", steps: says("Hello! I can help with your build folder.") },
    { match: "plan it", steps: [...claudeStream(), { result: STREAM }] },
    {
      match: "look around",
      steps: [
        {
          emit: {
            type: "assistant",
            parent_tool_use_id: null,
            message: {
              id: "msg_tool",
              type: "message",
              role: "assistant",
              model: "fake",
              content: [
                { type: "tool_use", id: "tool_1", name: "Read", input: { file_path: "README.md" } },
              ],
              stop_reason: "tool_use",
              usage: { input_tokens: 1, output_tokens: 1 },
            },
          },
        },
        ...says("I read the README."),
      ],
    },
    {
      match: "clean the build",
      steps: [
        {
          canUseTool: {
            tool_name: "Bash",
            input: { command: "rm -rf build" },
            ifAllowed: says("Removed."),
            ifDenied: says(DENIED),
          },
        },
      ],
    },
    { match: "answered your question", steps: says(LATE) },
  );

  await chat("claude");
  await turn("claude", "hello", "Hello! I can help with your build folder.");
  await state("chat-claude", async () => {
    await seen("Hello! I can help with your build folder.");
  });

  for (const id of HARNESSES) {
    await chat(id);

    if (id !== "claude") reply(id, STREAM, { pauseMs: OUT ? 7000 : 2000 });
    await send(id, "plan it");
    await state(`chat-${id}-streaming`, async () => {
      await seen(/Here is the plan for the build/);
      check(
        (await main.getByText(/stale files/).count()) === 0,
        `${NAMES[id]}: the reply shows while the rest of it is still to come`,
      );
    });
    if (id === "claude") host.allow("stream-go");
    await seen(/stale files/);
    await idle();

    if (id === "codex") script(id, { call: REMEMBER, say: "I noted that." });
    else if (id !== "claude") script(id, { mcp: REMEMBER, reply: "I noted that." });
    const done = id === "claude" ? "I read the README." : "I noted that.";
    await turn(id, "look around", done);
    const row = id === "claude" ? /README\.md/ : /memory|remember/i;
    await state(`chat-${id}-tool`, async () => {
      await seen(row);
    });

    if (id === "codex") script(id, { run: "rm -rf build", say: DENIED });
    else if (id === "pi") script(id, { shell: "rm -rf build" });
    else if (id !== "claude") script(id, { execute: "rm -rf build" });
    await send(id, "clean the build");
    const deny = main.getByRole("button", { name: "Deny", exact: true });
    await state(`chat-${id}-approval`, async () => {
      await deny.waitFor();
      await seen("rm -rf build");
    });
    // The ACP agents' turn ends with the denial and the host prompts again, which runs what is scripted now.
    if (id === "antigravity" || id === "opencode") reply(id, DENIED);
    await deny.click();
    const refused = id === "pi" ? /The command said: blocked/ : DENIED;
    await seen(refused);
    await idle();
    await state(`chat-${id}-denied`, async () => {
      await seen("Denied");
      await seen(refused);
    });

    if (id === "claude") host.askOnMessage(QUESTION.question, QUESTION.options);
    else if (id === "codex") script(id, { call: ASK });
    else script(id, { mcp: ASK });
    await send(id, "tidy up");
    const option = main.getByRole("button", { name: "docs", exact: true });
    await state(`chat-${id}-question`, async () => {
      await option.waitFor();
      await seen(QUESTION.question);
    });
    host.stopAsking();

    // The host restarts with the question open: no call waits for it any more, so the answer reaches the bot as a message.
    await host.restart();
    if (id !== "claude") reply(id, LATE);
    await chat(id);
    await openBot(bots[id]);
    await option.click();
    await seen(LATE);
    await idle();
    await state(`chat-${id}-answered-late`, async () => {
      await seen(QUESTION.question);
      await seen(LATE);
    });
  }

  console.log("background tasks");
  const RELEASE = { goal: "Tidy the release folder", report: "The release folder is tidy." };
  const NOTES = { goal: "Draft the release notes", report: "The notes are in notes.md." };
  const COMMAND = "rm -rf release/old";
  const startRelease = {
    ...RELEASE,
    brief: "Remove what is stale in release/.",
    agent: "worker",
  };
  const queueNotes = {
    goal: NOTES.goal,
    brief: "Write notes.md from the changes.",
    agent: "worker",
    after: "{task}",
  };
  const taskScripts = {
    claude: [
      frontCalls("tidy the release", "start_task", startRelease),
      {
        match: startRelease.brief,
        steps: [
          { waitFor: "release-go" },
          { canUseTool: { tool_name: "Bash", input: { command: COMMAND } } },
          { result: RELEASE.report },
        ],
      },
      frontCalls("then the notes", "queue_task", queueNotes),
      { match: queueNotes.brief, steps: [{ result: NOTES.report }] },
      { match: "<task-ended", steps: says("The old release files are gone.") },
      { match: "<task-ended", steps: says("Read notes.md before you publish.") },
    ],
    codex: [
      {
        match: "tidy the release",
        call: { server: "loop", tool: "start_task", args: startRelease },
        say: "On it.",
      },
      {
        match: startRelease.brief,
        waitFor: "release-go",
        run: COMMAND,
        say: RELEASE.report,
      },
      {
        match: "then the notes",
        call: { server: "loop", tool: "queue_task", args: queueNotes },
        say: "On it.",
      },
      { match: queueNotes.brief, say: NOTES.report },
      { match: "<task-ended", say: "The old release files are gone." },
      { match: "<task-ended", say: "Read notes.md before you publish." },
    ],
  };
  for (const id of ["claude", "codex"] as const) {
    const mode = { botId: bots[id], chatMode: "background_tasks" };
    expect200(await host.ui("/api/bots/chat-mode", mode), "background tasks mode");
    if (id === "claude") scriptClaude(...taskScripts.claude);
    else host.harnessScript("codex", taskScripts.codex);
    const tasks = page.locator('[data-panel-section="tasks"]');
    /** The chat, with the Tasks section beside it, or in a narrow window one of the two. */
    const show = async (narrow: boolean, over: "chat" | "tasks") => {
      const panelOpen = !narrow || over === "tasks";
      await goto(`/bots/${bots[id]}${panelOpen ? "?panel=tasks" : ""}`);
      await (panelOpen ? tasks : box(id)).waitFor();
    };
    await chat(id);
    await send(id, "tidy the release");
    await seen("On it.");
    await state(`tasks-${id}-running`, async (narrow) => {
      await show(narrow, "tasks");
      await tasks.getByText(RELEASE.goal).first().waitFor();
      await tasks.getByText("Starting").first().waitFor();
    });
    await chat(id);
    await send(id, "then the notes");
    await state(`tasks-${id}-queued`, async (narrow) => {
      await show(narrow, "tasks");
      await tasks.getByText(NOTES.goal).first().waitFor();
      await tasks
        .getByText(/queued|waits for/i)
        .first()
        .waitFor();
    });
    if (id === "claude") host.allow("release-go");
    else host.harnessAllow("codex", "release-go");
    await state(`tasks-${id}-approval`, async (narrow) => {
      await show(narrow, "chat");
      await main.getByRole("button", { name: "Allow", exact: true }).waitFor();
      await seen(new RegExp(`for the task .${RELEASE.goal}`));
    });
    await main.getByRole("button", { name: "Allow", exact: true }).click();
    await state(`tasks-${id}-reported`, async (narrow) => {
      await show(narrow, "chat");
      for (const { report: text } of [RELEASE, NOTES]) {
        await seen(text);
        check((await main.getByText(text).count()) === 1, `"${text}" is reported once`);
      }
      await seen("Read notes.md before you publish.");
    });
    await idle();
    expect200(await host.ui("/api/bots/chat-mode", { ...mode, chatMode: "standard" }), "standard");
  }

  console.log("the context meter");
  await chat("pi");
  await turn("pi", "how full are you?", /^ok$/);
  const meter = page.getByRole("button", { name: /^(\d+%|–)( ?context)?$/ });
  const hover = async (text: RegExp) => {
    await page.mouse.move(0, 0);
    await meter.hover();
    await page.getByText(text).waitFor();
  };
  await state("context-known", () => hover(/^\d+k \/ 1k$/));
  const fresh = host.createBot("Uma");
  await openBot(fresh);
  await goto(`/bots/${fresh}`);
  await state("context-unknown", () => hover(/Context usage appears after the next reply/));

  console.log("usage");
  host.setUsage({ cost: 0.42, input: 12_400, output: 900, cacheRead: 3000 });
  const runRoutine = async (id: Harness) => {
    const created = await host.ui("/api/routines/create", {
      botId: bots[id],
      name: "Daily digest",
      instruction: "Summarise the news",
      schedule: { kind: "cron", expr: "0 9 * * *", tz: "UTC" },
    });
    expect200(created, "create routine");
    const { id: routine } = (await created.json()) as { id: string };
    expect200(await host.ui("/api/routines/run", { id: routine }), "run routine");
    let status = "";
    for (let i = 0; i < 200 && status !== "succeeded"; i++) {
      await Bun.sleep(50);
      const res = await host.ui("/api/routines/runs", { id: routine });
      status = ((await res.json()) as { status: string }[])[0]?.status ?? "";
    }
    check(status === "succeeded", `${NAMES[id]}'s routine run succeeds (${status})`);
  };
  const panel = page.locator('[data-panel-section="routines"]');
  const usage = async (name: string, id: Harness, priced: boolean) => {
    await runRoutine(id);
    await state(name, async () => {
      // The panel is opened from the address, which a narrower window does not carry over.
      await goto(`/bots/${bots[id]}?panel=routines`);
      await panel.waitFor();
      await panel.getByRole("button", { name: "Run history" }).click();
      await panel.getByText(/ in · .* out/).waitFor();
      check(
        (await panel.getByText(/est\. \$/).count()) === (priced ? 1 : 0),
        `${NAMES[id]}'s run ${priced ? "shows its estimated cost" : "shows no cost"}`,
      );
    });
  };
  await usage("usage", "claude", true);
  await usage("usage-unknown-price", "codex", false);

  console.log("a harness that is gone or signed out");
  const failing = async (name: string, error: RegExp) => {
    // A restart ends the session the bot has open, so its next message opens one.
    await host.restart();
    await chat("codex");
    await openBot(bots.codex);
    await send("codex", "are you there?");
    await state(name, async () => {
      await seen(error);
    });
    await idle();
  };
  host.setHarnessInstalled("codex", false);
  await failing("chat-harness-missing", /Codex is not installed/);
  await models();
  await state("models-bot-held-up", async () => {
    await main
      .getByRole("region", { name: "Needs attention" })
      .getByText(`1 bot can't run: ${BOTS.codex}`)
      .first()
      .waitFor();
  });
  host.setHarnessInstalled("codex", true);
  host.setHarnessSignedIn("codex", false);
  await failing("chat-harness-signed-out", /Codex.*(not signed in|sign-in)/);

  await state("sidebar-signed-out", async (narrow) => {
    // Loaded anew in each view: a narrow window keeps the sidebar in a drawer, which starts closed.
    await chat("claude");
    await page.locator("[data-host-problem]").filter({ hasText: "Codex" }).waitFor();
    if (narrow) await page.getByRole("button", { name: "Toggle Sidebar" }).first().click();
    await (narrow ? page.getByRole("dialog") : page).getByLabel("Codex: not signed in").waitFor();
  });

  check(pageErrors.length === 0, `no page errors (${pageErrors.join("; ")})`);
  await smoke.pass();
} catch (e) {
  await smoke.fail(e);
} finally {
  download.resolve();
  globalThis.fetch = realFetch;
}

/** A popup lies inside the window: none of it is past an edge where it cannot be reached. */
async function fits(popup: Locator, what: string) {
  const size = page.viewportSize()!;
  // The popup around the settings, which is what scrolls when they do not fit.
  const frame = await popup.locator("xpath=..").boundingBox();
  check(
    !!frame &&
      frame.x >= 0 &&
      frame.y >= 0 &&
      frame.x + frame.width <= size.width &&
      frame.y + frame.height <= size.height,
    `${what} lies inside the window (${JSON.stringify(frame)} in ${size.width}x${size.height})`,
  );
}
