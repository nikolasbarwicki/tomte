import { expect, test } from "bun:test";

import type { ComponentProps } from "react";
import { renderToStaticMarkup } from "react-dom/server";

import { ApproveCard, AskCard, GoogleConfirmationCard, WaitCard } from "./request-cards.tsx";

type Confirmation = ComponentProps<typeof GoogleConfirmationCard>["item"];
type Approval = ComponentProps<typeof ApproveCard>["item"];
type Question = ComponentProps<typeof AskCard>["item"];
type Wait = ComponentProps<typeof WaitCard>["item"];

const DRAFT = JSON.stringify({
  draftId: "r1",
  expected: { to: ["a@example.test"], bcc: ["c@example.test"] },
});

const confirmation = (over: Partial<Confirmation> = {}) =>
  renderToStaticMarkup(
    <GoogleConfirmationCard
      item={{
        kind: "google_confirmation",
        id: "w1",
        tool: "mcp__gmail__send_message",
        question: "Send this mail?",
        message: "Send it?",
        input: DRAFT,
        actions: [{ id: "allow", label: "Allow once" }],
        ...over,
      }}
    />,
  );

const approval = (over: Partial<Approval> = {}) =>
  renderToStaticMarkup(
    <ApproveCard
      item={{
        kind: "approve",
        id: "w2",
        tool: "mcp__gmail__send_message",
        reason: "integration tool",
        input: DRAFT,
        actions: [
          { id: "allow", label: "Allow" },
          { id: "deny", label: "Deny" },
        ],
        ...over,
      }}
    />,
  );

const question = (over: Partial<Question> = {}) =>
  renderToStaticMarkup(
    <AskCard item={{ kind: "ask", id: "q1", question: "Which database?", ...over }} />,
  );

const wait = (over: Partial<Wait> = {}) =>
  renderToStaticMarkup(
    <WaitCard
      item={{
        kind: "wait",
        id: "w3",
        waitKind: "takeover",
        title: "Sign in to the bank",
        actions: [{ id: "done", label: "I'm done" }],
        ...over,
      }}
      onShowBrowser={() => {}}
    />,
  );

test("both approval cards name the recipients between the input and the buttons, only while they are open", () => {
  const line = "To: a@example.test · Bcc: c@example.test";
  expect(confirmation()).toMatch(new RegExp(`</details>.*${line}.*Allow once`, "s"));
  expect(approval()).toMatch(new RegExp(`</pre>.*${line}.*Allow</button>`, "s"));
  expect(confirmation({ answer: "allow" })).not.toContain(line);
  expect(approval({ answer: "allow" })).not.toContain(line);
});

test("an open approval card shows its whole input, and an answered one caps it", () => {
  expect(approval()).not.toContain("max-h-60");
  expect(approval({ answer: "allow" })).toContain("max-h-60");
  expect(confirmation()).not.toContain("max-h-");
  expect(confirmation({ answer: "allow" })).toContain("max-h-60");
});

test("an answered approval card has its answer in place of the buttons and the note", () => {
  expect(approval()).toContain("Note for the bot if you deny");
  const answered = approval({ answer: "deny" });
  expect(answered).toContain("Denied");
  expect(answered).not.toContain("<button");
  expect(answered).not.toContain("Note for the bot if you deny");
});

test("the card of a Google confirmation shows the call's input without a click", () => {
  expect(confirmation({ input: "the exact input" })).toMatch(
    /<details[^>]* open=""[^>]*>.*the exact input/s,
  );
});

test("a question offers its options and a free answer until it is answered or its turn ended", () => {
  const open = question({ options: ["Postgres", "SQLite"] });
  expect(open).toMatch(/Postgres<\/button>.*SQLite<\/button>.*placeholder="Your answer"/s);
  expect(question({ answer: "Postgres" })).not.toContain("<form");
  const expired = question({ options: ["Postgres"], expired: true });
  expect(expired).toContain("No longer waiting");
  expect(expired).not.toContain("<button");
});

test("a wait shows its actions until it is resolved", () => {
  expect(wait()).toMatch(/Sign in to the bank.*I&#x27;m done<\/button>/s);
  expect(wait({ resolved: "done" })).not.toContain("done</button>");
});
