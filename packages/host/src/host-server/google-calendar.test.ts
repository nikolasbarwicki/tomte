import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";

// Google Calendar on a whole host: Connect through the HTTP routes against a loopback fake Google, then the fake Claude CLI calls the
// in-process `google-calendar` server the way the real CLI does (a permission request, then the MCP call).
import { setChatMode } from "../bots/index.ts";
import { startsTask, taskDoes } from "../testing/background-tasks.ts";
import { connectGoogle, googleCall } from "../testing/connect-google.ts";
import { defined } from "../testing/defined.ts";
import { fakeGoogle, type FakeGoogle } from "../testing/fake-google.ts";
import { startHandoffHost, type HandoffHost } from "../testing/test-host.ts";
import { watchEvents } from "../testing/watch-events.ts";

const SERVER = "google-calendar";
const SECRET_SUMMARY = "Salary talk with Anna";
const CREATE = {
  summary: SECRET_SUMMARY,
  startTime: "2026-11-02T10:00:00Z",
  endTime: "2026-11-02T11:00:00Z",
};

let host: HandoffHost;
let google: FakeGoogle;
let logged: string[];
let restoreLogs: () => void;

beforeEach(async () => {
  google = fakeGoogle();
  google.mcp.result("list_events", JSON.stringify({ events: [{ summary: SECRET_SUMMARY }] }));
  host = await startHandoffHost([], undefined, undefined, { google: google.endpoints });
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
  await host.stop();
  restoreLogs();
  await google.stop();
});

const post = async <T>(path: string, body: object) => {
  const res = await host.ui(path, body);
  expect(res.status).toBe(200);
  return (await res.json()) as T;
};
const card = async () =>
  defined(
    (
      await post<{ catalogId: string | null; state: string; transport: object }[]>(
        "/api/integrations/list",
        {},
      )
    ).find((i) => i.catalogId === SERVER),
  );

const connectCalendar = () => connectGoogle(host, google, SERVER);

const calling = (tool: string, args: Record<string, unknown>) => googleCall(SERVER, tool, args);

async function send(text: string, step: Record<string, unknown>, mode?: "background_tasks") {
  const id = host.createBot("Calendar", "Keeps the owner's calendar");
  if (mode) setChatMode(host.dataRoot, id, mode);
  expect((await host.ui("/api/open", { id, botId: id })).status).toBe(200);
  // In a background-tasks chat it is a task's worker that has the calendar.
  if (mode) host.loopScript(startsTask(text, { agent: "worker" }), taskDoes(text, [step]));
  else host.loopScript({ steps: [step, { result: "Done." }] });
  expect((await host.ui("/api/send", { text })).status).toBe(200);
  return id;
}

for (const mode of [undefined, "background_tasks"] as const)
  test(`a bot reads the calendar in-process in a ${mode ?? "standard"} chat; the sign-in never reaches the CLI and the log holds no content`, async () => {
    await connectCalendar();
    const id = await send(
      "what is on tomorrow?",
      calling("list_events", { calendarId: "primary" }),
      mode,
    );
    const read = () => host.loopCalls().find((c) => c.tool === "list_events");
    await host.until(() => read() !== undefined);
    await host.until(() => !host.server.isWorking(id));

    expect(host.permissionResults()[0]?.response?.behavior).toBe("allow");
    const text = defined(read()?.result?.content[0]).text;
    expect(text).toMatch(/^<<<GOOGLE_CONTENT nonce=[0-9a-f]{16} source=google-calendar>>>/);
    expect(text).toContain(SECRET_SUMMARY);
    expect(google.toolCalls().at(-1)).toMatchObject({ authorized: true, status: 200 });

    expect(host.launches()).toHaveLength(mode ? 2 : 1);
    for (const launch of host.launches()) {
      expect(Object.keys(launch.mcpServers)).not.toContain(SERVER);
      expect(JSON.stringify(launch)).not.toContain("ya29");
    }

    expect(logged.filter((l) => l.startsWith("[google]"))).toEqual([
      "[google] google-calendar list_calendars -> ok",
      "[google] google-calendar tools/list -> ok",
      "[google] google-calendar list_events -> ok",
    ]);
    for (const secret of ["ya29", "fake-refresh", google.client.secret, SECRET_SUMMARY])
      expect(logged.join("\n")).not.toContain(secret);
  });

test("a write waits for the owner's Allow; its answer lost, it is not repeated and the bot is told it may have happened", async () => {
  await connectCalendar();
  google.mcp.answer("create_event", { lost: "stream-ends" });
  const page = await watchEvents(host);
  try {
    await send("plan the talk", calling("create_event", CREATE));
    await host.until(() => page.events().some((e) => e.type === "approve"));
    const approval = defined(page.events().find((e) => e.type === "approve")) as unknown as {
      id: string;
      tool: string;
    };
    expect(approval.tool).toBe("mcp__google-calendar__create_event");
    expect(google.mcp.ran().map((c) => c.tool)).toEqual(["list_calendars"]);

    expect((await host.ui("/api/answer", { id: approval.id, value: "allow" })).status).toBe(200);
    await host.until(() => host.loopCalls().length === 1);
    expect(host.loopCalls()[0]?.result).toMatchObject({ isError: true });
    expect(host.toolResults()[0]).toContain("The action may have happened");
    expect(google.mcp.ran().slice(1)).toEqual([{ tool: "create_event", args: CREATE }]);
  } finally {
    page.stop();
  }
});

test("a call with an argument that sends files is refused without a card", async () => {
  await connectCalendar();
  const page = await watchEvents(host);
  try {
    await send("attach the file", calling("create_event", { ...CREATE, attachments: [] }));
    await host.until(() => host.permissionResults().length === 1);
    expect(host.permissionResults()[0]?.response).toMatchObject({
      behavior: "deny",
      message: "This tool has no argument attachments. Nothing was run.",
    });
    expect(page.events().some((e) => e.type === "approve")).toBe(false);
  } finally {
    page.stop();
  }
});

test("a sign-in Google rejects mid-chat turns the card to needs-auth", async () => {
  await connectCalendar();
  google.mcp.answer("list_events", { status: 401 }, 2);
  await send("what is on?", calling("list_events", {}));
  await host.until(() => host.loopCalls().length === 1);
  expect(host.toolResults()[0]).toContain("must sign in again");
  expect((await card()).state).toBe("needs-auth");
});
