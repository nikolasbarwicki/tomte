import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { z } from "zod";

import { getBot, setBrowserEnabled } from "../bots/index.ts";
import { say, tasksOf } from "../testing/background-tasks.ts";
import { defined } from "../testing/defined.ts";
import { startHandoffHost, type HandoffHost } from "../testing/test-host.ts";
import { watchEvents, type EventsWatch } from "../testing/watch-events.ts";

// The same behaviour as on Claude Code, on a harness the host drives over its app server: see the other background-tasks tests.

let host: HandoffHost;
let scratch: string;
let watch: EventsWatch;
let bot: string;
let session: string;

const tasks = () => tasksOf(host, bot, session);
const of = (type: string) => watch.events().filter((e) => e.type === type);

beforeEach(async () => {
  scratch = mkdtempSync(join(tmpdir(), "background-tasks-codex-"));
  host = await startHandoffHost(
    ["--data-root", join(scratch, "state")],
    undefined,
    undefined,
    undefined,
    { TOMTE_ASK_APPROVAL: "1" },
    { installed: ["codex"] },
  );
  bot = host.createBot("Ada");
  expect((await host.ui("/api/open", { botId: bot })).status).toBe(200);
  watch = await watchEvents(host, { chatOf: bot });
  expect((await host.ui("/api/harness", { harness: "codex" })).status).toBe(200);
  expect(
    (await host.ui("/api/bots/chat-mode", { botId: bot, chatMode: "background_tasks" })).status,
  ).toBe(200);
  session = defined(getBot(host.dataRoot, bot)?.sessions.at(-1));
});
afterEach(async () => {
  watch.stop();
  await host.stop();
  rmSync(scratch, { recursive: true, force: true });
});

const Turn = z.object({
  threadId: z.string(),
  model: z.string(),
  input: z.array(z.object({ text: z.string() })),
});
/** Every message the fake was given, by Codex thread; the brief or an instruction makes one a task's. */
const turns = () =>
  host
    .harnessCalls("codex")
    .filter((c) => c.type === "request" && c.method === "turn/start")
    .map((c) => Turn.parse(c.params))
    .map((t) => ({ ...t, text: t.input.map((i) => i.text).join("") }));
const frontHeard = () => turns().filter((t) => t.text.includes("<work_state>"));
const tasksHeard = () => turns().filter((t) => !t.text.includes("<work_state>"));

const starts = (goal: string, agent = "worker") => ({
  match: goal,
  call: {
    server: "loop",
    tool: "start_task",
    args: { goal, brief: `BRIEF(${goal})`, agent },
  },
  say: "On it.",
});
const does = (goal: string, script: Record<string, unknown>) => ({
  match: `BRIEF(${goal})`,
  ...script,
});

test("the front answers while a task runs, and the task's one report is posted once it ends", async () => {
  host.harnessScript("codex", [
    starts("research X"),
    does("research X", {
      waitFor: "finish",
      call: {
        server: "loop",
        tool: "record_progress",
        args: { phase: "Pricing", finding: "X costs $20.", next: "Report." },
      },
      say: "X costs $20 on every plan.",
    }),
    { match: "status?", say: "Still on it." },
    { match: "<task-ended", say: "That is the research." },
  ]);
  await say(host, "research X");
  const id = await tasks().running("research X");
  await host.until(() => tasksHeard().length === 1);
  await say(host, "status?");
  await host.until(() => of("delta").some((e) => String(e.text).includes("Still on it.")));
  expect(of("report")).toEqual([]);
  expect(of("task").at(-1)).toMatchObject({ taskId: id, state: "running" });

  host.harnessAllow("codex", "finish");
  await host.until(() => of("delta").some((e) => String(e.text).includes("That is the research.")));
  expect(of("report")).toMatchObject([{ taskId: id, text: "X costs $20 on every plan." }]);
  expect(tasks().log.events("progress")).toMatchObject([{ progress: { phase: "Pricing" } }]);
  expect(tasks().status("research X")).toBe("done");
  // The front and the task are threads of their own.
  expect(new Set(turns().map((t) => t.threadId)).size).toBe(2);
  expect(frontHeard()).toHaveLength(3);
  // What the front of a harness is shown again after a restart holds no message of the app's.
  await host.restart();
  watch.stop();
  watch = await watchEvents(host, { chatOf: bot });
  await host.until(() => of("report").length === 1);
  expect(of("user").map((e) => e.text)).toEqual(["research X", "status?"]);
});

test("a running task is steered in its own thread, a queued one starts by itself, and a stopped one posts nothing", async () => {
  host.harnessScript("codex", [
    starts("research X"),
    does("research X", { waitFor: "finish", say: "First answer." }),
    {
      match: "focus",
      call: { server: "loop", tool: "steer_task", args: { id: "{task}", instruction: "Only EU." } },
    },
    {
      match: "then compare",
      call: {
        server: "loop",
        tool: "queue_task",
        args: { goal: "compare", brief: "BRIEF(compare)", agent: "worker", after: "{task}" },
      },
    },
    { match: "Only EU.", say: "In the EU it costs 20 euros." },
    does("compare", { waitFor: "never" }),
  ]);
  await say(host, "research X");
  await tasks().running("research X");
  await host.until(() => tasksHeard().length === 1);
  await say(host, "focus");
  await host.until(() => tasks().log.events("steer").length === 1);
  await say(host, "then compare");
  await host.until(() => tasks().status("compare") === "queued");

  host.harnessAllow("codex", "finish");
  await host.until(() => of("report").length === 1);
  expect(of("report")[0]?.text).toBe("First answer.\n\nIn the EU it costs 20 euros.");
  const [brief, instruction] = tasksHeard();
  expect(instruction).toMatchObject({ text: "Only EU.", threadId: brief?.threadId });
  await host.until(() => tasksHeard().some((t) => t.text.includes("BRIEF(compare)")));

  const id = defined(tasks().find("compare")).taskId;
  host.harnessScript("codex", [
    { match: "drop it", call: { server: "loop", tool: "stop_task", args: { id } } },
  ]);
  await say(host, "drop it");
  await host.until(() => tasks().status("compare") === "cancelled");
  await Bun.sleep(100);
  expect(of("report")).toHaveLength(1);
});

test("the front may use no tool but the host's, and a worker's command asks with a card that names the task", async () => {
  host.harnessScript("codex", [
    { match: "run it yourself", run: "touch front-ran" },
    starts("tidy", "worker"),
    does("tidy", { run: "touch worker-ran", say: "Tidied." }),
  ]);
  await say(host, "run it yourself");
  await host.until(() => of("done").length > 0 || of("presence").at(-1)?.state === "idle");
  await host.until(() => host.harnessCalls("codex").some((c) => c.type === "answer"));
  expect(host.harnessCalls("codex").find((c) => c.type === "answer")?.result).not.toMatchObject({
    decision: "accept",
  });
  expect(of("approve")).toEqual([]);

  await say(host, "tidy");
  await host.until(() => of("approve").length === 1);
  const card = defined(of("approve")[0]);
  expect(card.reason).toContain('for the task "tidy"');
  expect((await host.ui("/api/answer", { id: String(card.id), value: "allow" })).status).toBe(200);
  await host.until(() => of("report").length === 1);
  expect(host.harnessCalls("codex").flatMap((c) => (c.type === "ran" ? [c.command] : []))).toEqual([
    "touch worker-ran",
  ]);
});

test("a task a restart cut off goes on in its own thread when the front resumes it", async () => {
  host.harnessScript("codex", [starts("research X"), does("research X", { waitFor: "never" })]);
  await say(host, "research X");
  await host.until(() => tasksHeard().length === 1);
  const id = await tasks().running("research X");
  const thread = defined(tasksHeard()[0]).threadId;

  host.harnessScript("codex", [
    {
      match: "<app-restarted>",
      call: { server: "loop", tool: "steer_task", args: { id: "{task}", instruction: "Go on." } },
    },
    { match: "Go on.", say: "X costs $20." },
  ]);
  await host.restart();
  // After the restart two CLIs start one after the other, the front's and then the task's; a loaded CI runner once took over 4 s.
  await host.until(() => tasks().status("research X") === "done", 15_000);
  expect(tasks().log.events("report")).toMatchObject([{ taskId: id, text: "X costs $20." }]);
  expect(turns().find((t) => t.text.includes("Go on."))?.threadId).toBe(thread);
}, 30_000);

test("offers no research task, as Codex has no web tools", async () => {
  host.harnessScript("codex", [{ ...starts("research X", "researcher"), say: "Hm." }]);
  await say(host, "research X");
  await host.until(() => of("report").length + of("delta").length > 0);
  expect(tasks().status("research X")).toBeUndefined();
  expect(tasksHeard()).toEqual([]);
});

test("a bot with the browser on, or with a queued task, does not change its harness", async () => {
  expect((await host.ui("/api/bots/browser", { botId: bot, enabled: true })).status).toBe(409);
  const other = host.createBot("Eve");
  setBrowserEnabled(host.dataRoot, other, true);
  await host.ui("/api/open", { botId: other });
  const refused = await host.ui("/api/harness", { harness: "codex" });
  expect(refused.status).toBe(409);
  expect(await refused.text()).toContain("web browser");
  await host.ui("/api/open", { botId: bot });
  host.db.run(
    "INSERT INTO loop_tasks (task_id, bot_id, session_id, goal, brief, agent_type, status, started_at, updated_at) VALUES ('q', ?, ?, 'g', 'b', 'worker', 'queued', 0, 0)",
    [bot, session],
  );
  const busy = await host.ui("/api/harness", { harness: "claude" });
  expect(busy.status).toBe(409);
  expect(await busy.text()).toContain("running tasks");
});
