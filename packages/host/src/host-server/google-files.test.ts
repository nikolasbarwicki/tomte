import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";

import type { GoogleService } from "@tomte/contract/events";

// Google Drive, Docs and Sheets on a whole host against the fake Google: a bot reads and writes with each in one turn. A read runs at
// once, a write waits for Tomte's card, and moving a file to the trash or sharing it waits for Google's card too.
import { connectGoogle, googleCall } from "../testing/connect-google.ts";
import { defined } from "../testing/defined.ts";
import { fakeGoogle, type FakeGoogle } from "../testing/fake-google.ts";
import { startHandoffHost, type HandoffHost } from "../testing/test-host.ts";
import { watchEvents } from "../testing/watch-events.ts";

const CONTENT = "Salaries 2027: Anna 71,000 EUR";
const PROMPT = { message: "**Change** the file *Salaries*?", question: "Do you want to do this?" };

type Call = [tool: string, args: Record<string, unknown>];
const CASES: { service: GoogleService; read: Call; write: Call; googleAsks: boolean }[] = [
  {
    service: "google-drive",
    read: ["search_files", { query: "title contains 'Budget'" }],
    write: ["trash_file", { fileId: "f1" }],
    googleAsks: true,
  },
  {
    service: "google-drive",
    read: ["read_file_content", { fileId: "f1" }],
    write: ["share_file", { fileId: "f1", emailAddress: "anna@example.test", role: "reader" }],
    googleAsks: true,
  },
  {
    service: "google-docs",
    read: ["read_doc", { documentId: "d1" }],
    write: [
      "update_doc",
      { documentId: "d1", requests: [{ insertText: { text: "Hi", location: { index: 1 } } }] },
    ],
    googleAsks: false,
  },
  {
    service: "google-sheets",
    read: ["get_values", { spreadsheetId: "s1", range: "Sheet1!A1:B2" }],
    write: ["append_values", { spreadsheetId: "s1", range: "Sheet1!A1", values: [["Lunch", 12]] }],
    googleAsks: false,
  },
];

let host: HandoffHost;
let google: FakeGoogle;
let logged: string[];
let restoreLogs: () => void;

beforeEach(async () => {
  google = fakeGoogle();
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

test.each(CASES.map((c) => [`${c.service} ${c.read[0]}, ${c.write[0]}`, c] as const))(
  "%s: the read runs at once, the write once after every card is allowed",
  async (_name, { service, read, write, googleAsks }) => {
    await connectGoogle(host, google, service);
    google.mcp.result(read[0], CONTENT);
    if (googleAsks) google.mcp.needsApproval(write[0], PROMPT);
    /** The calls that ran after the sign-in's own check. */
    const ran = () => google.mcp.ran().slice(1);
    const did = ([tool, args]: Call) => ({ tool, args });

    const page = await watchEvents(host);
    try {
      const bot = host.createBot("Files", "Keeps the owner's files");
      expect((await host.ui("/api/open", { botId: bot })).status).toBe(200);
      host.loopScript({
        steps: [googleCall(service, ...read), googleCall(service, ...write), { result: "Done." }],
      });
      expect((await host.ui("/api/send", { text: "update my files" })).status).toBe(200);

      const allow = async (type: "approve" | "google_confirmation") => {
        const shown = () => page.events().find((e) => e.type === type);
        await host.until(() => shown() !== undefined);
        const card = defined(shown());
        expect(card).toMatchObject({
          tool: `mcp__${service}__${write[0]}`,
          input: JSON.stringify(write[1], null, 2),
        });
        expect(ran()).toEqual([did(read)]);
        expect((await host.ui("/api/answer", { id: card.id, value: "allow" })).status).toBe(200);
      };
      await allow("approve");
      if (googleAsks) await allow("google_confirmation");

      await host.until(() => host.loopCalls().length === 2);
      expect(ran()).toEqual([did(read), did(write)]);
      expect(host.loopCalls().map((c) => c.result?.isError)).toEqual([false, false]);
      expect(host.toolResults()[0]).toContain(`source=${service}>>>`);
      expect(host.toolResults()[0]).toContain(CONTENT);
      if (!googleAsks)
        expect(page.events().some((e) => e.type === "google_confirmation")).toBe(false);
    } finally {
      page.stop();
    }

    const launch = defined(host.launches()[0]);
    expect(Object.keys(launch.mcpServers)).not.toContain(service);
    expect(JSON.stringify(launch)).not.toContain("ya29");
    for (const secret of [CONTENT, PROMPT.question, "anna@example.test", "ya29"])
      expect(logged.join("\n")).not.toContain(secret);
  },
);
