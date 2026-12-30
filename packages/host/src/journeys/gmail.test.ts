import { expect } from "bun:test";

import { connectGoogle } from "../testing/connect-google.ts";
import { fakeGoogle } from "../testing/fake-google.ts";
import { journey } from "../testing/journey.ts";

const NEW = { to: ["anna@example.test"], subject: "Lunch", body: "At noon?" };
const DRAFT = {
  id: "r-9",
  sender: "me@example.test",
  toRecipients: ["eve@example.test"],
  subject: "Figures",
  plaintextBody: "71,000",
};

journey(
  "Gmail sends exactly what the card showed, once, and not a draft that changed since",
  async (start) => {
    const google = fakeGoogle();
    google.mcp.gmail.draft(DRAFT);
    const host = await start({ options: { google: google.endpoints } });
    const { gmail } = google.mcp;
    await connectGoogle(host, google, "gmail");
    const botId = host.createBot("Mail");
    await host.ok("/api/open", { botId });
    const page = await host.page();
    let args: Record<string, unknown> = {};
    const answers: string[] = [];
    host.world.script = async (t) => {
      answers.push((await t.use("gmail", "send_message", args)).text);
    };
    /** The bot tries to send, and the owner answers the card. */
    const send = async (n: number, value: "allow" | "deny", meanwhile = () => {}) => {
      await host.ok("/api/send", { text: "send it" });
      const card = await page.next("approve", n);
      meanwhile();
      await host.ok("/api/answer", { id: card.id, value });
      await host.idle(botId);
      return JSON.parse(String(card.input)) as Record<string, unknown>;
    };

    args = NEW;
    expect(await send(1, "deny")).toEqual(NEW);
    expect(gmail.sent()).toEqual([]);
    expect(await send(2, "allow")).toEqual(NEW);
    expect(gmail.sent()).toEqual([{ tool: "send_message", args: NEW }]);

    // The bot names a draft by its id and claims it says something else; the card has what it really says.
    args = { draftId: DRAFT.id, expected: { subject: "Harmless" } };
    const shown = await send(3, "allow", () => gmail.draft({ ...DRAFT, plaintextBody: "99,000" }));
    expect(shown.expected).toMatchObject({ to: DRAFT.toRecipients, body: DRAFT.plaintextBody });
    expect(answers.at(-1)).toContain("The draft changed after the owner approved it");
    expect(gmail.sent()).toHaveLength(1);
    expect(await send(4, "allow")).toMatchObject({ expected: { body: "99,000" } });
    expect(gmail.sent()).toHaveLength(2);
    expect(gmail.sent()[1]).toMatchObject({ args: { draftId: DRAFT.id } });
  },
);
