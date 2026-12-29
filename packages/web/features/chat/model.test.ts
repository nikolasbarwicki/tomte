import { expect, test } from "bun:test";

import type { HarnessCatalog } from "@tomte/contract/api";
import type { WorkEvent } from "@tomte/contract/events";

import type { Item } from "@/host/transcript.ts";

import {
  approvalAnswerLabel,
  approvalButtons,
  modelLabel,
  needsYouItems,
  needsYouRows,
  recipientsLine,
  rowLabels,
} from "./model.ts";

const work = (kind: "question" | "blocked" | "failed"): WorkEvent => ({
  type: "work",
  botId: "b1",
  sources: [
    {
      id: "s1",
      label: "tomte · 04-notify",
      status: "blocked",
      lastEventAt: 2,
      work: null,
      events: [
        {
          id: "e1",
          kind,
          title: "waiting for the API key",
          receivedAt: 2,
          state: "open",
        },
        { id: "e2", kind, title: "handled one", receivedAt: 1, state: "acted" },
      ],
    },
  ],
});

test("an open blocked report is a needs-you item, a handled one is not", () => {
  expect(needsYouItems(work("blocked"), "b1").map((i) => [i.id, i.kind])).toEqual([
    ["e1", "blocked"],
  ]);
});

const approve: Item = {
  kind: "approve",
  id: "a1",
  tool: "Mail__send",
  reason: "",
  input: "{}",
  actions: [
    { id: "allow", label: "Allow" },
    { id: "allow_always", label: "Always allow Mail__send for this bot" },
    { id: "deny", label: "Deny" },
  ],
};
const takeover: Item = {
  kind: "wait",
  id: "w1",
  waitKind: "takeover",
  title: "Needs you",
  detail: "A CAPTCHA blocks the page",
  actions: [
    { id: "done", label: "Done" },
    { id: "cancel", label: "Cancel" },
  ],
};
const ask = (extra: Partial<Extract<Item, { kind: "ask" }>> = {}): Item => ({
  kind: "ask",
  id: "q1",
  question: "Which database?",
  options: ["Postgres", "SQLite"],
  ...extra,
});

test("the bar lists external items first, then unresolved request cards in the order they came", () => {
  const rows = needsYouRows(work("blocked"), "b1", [
    takeover,
    { kind: "assistant", text: "hi" },
    approve,
  ]);
  expect(
    rows.map((r) =>
      r.type === "event" ? `event:${r.item.id}` : `${r.request.kind}:${r.request.id}`,
    ),
  ).toEqual(["event:e1", "wait:w1", "approve:a1"]);
  expect(rowLabels(rows)).toEqual(["tomte · 04-notify", "Takeover", "Approval"]);
});

test("a request row carries its card's own buttons", () => {
  const requests = needsYouRows(undefined, "b1", [takeover, approve, ask()]).flatMap((r) =>
    r.type === "request" ? [r.request] : [],
  );
  expect(requests.map((r) => r.actions)).toEqual([
    [
      { label: "Done", value: "done" },
      { label: "Cancel", value: "cancel" },
    ],
    [
      { label: "Allow", value: "allow" },
      { label: "Always allow Mail__send for this bot", value: "allow_always" },
      { label: "Deny", value: "deny" },
    ],
    [
      { label: "Postgres", value: "Postgres" },
      { label: "SQLite", value: "SQLite" },
    ],
  ]);
  expect(requests[0]?.title).toBe("A CAPTCHA blocks the page");
});

const google: Item = {
  kind: "google_confirmation",
  id: "g1",
  tool: "mcp__google-calendar__create_event",
  question: "Do you want to create this event?",
  message: "**Create** the event?",
  input: "{}",
  actions: [
    { id: "allow", label: "Allow once" },
    { id: "deny", label: "Don't allow" },
  ],
};

test("Google's own approval request is an Approval row with Google's question and the card's two buttons, until it is answered", () => {
  expect(needsYouRows(undefined, "b1", [google])).toEqual([
    {
      type: "request",
      request: {
        kind: "google_confirmation",
        id: "g1",
        label: "Approval",
        title: "Google asks: Do you want to create this event?",
        actions: [
          { label: "Allow once", value: "allow" },
          { label: "Don't allow", value: "deny" },
        ],
      },
    },
  ]);
  expect(needsYouRows(undefined, "b1", [{ ...google, answer: "deny" } as Item])).toEqual([]);
});

test("the row of an approval names who gets the mail, also for a saved draft", () => {
  const recipients = (item: object) =>
    needsYouRows(undefined, "b1", [item as Item]).map(
      (r) => r.type === "request" && r.request.recipients,
    );
  const draft = JSON.stringify({ draftId: "r1", expected: { to: ["a@example.test"] } });
  expect(recipients({ ...approve, input: draft })).toEqual(["To: a@example.test"]);
  expect(recipients({ ...google, input: draft })).toEqual(["To: a@example.test"]);
  expect(recipients({ ...google, input: "{}" })).toEqual([undefined]);
});

test("answered, resolved and expired cards are not rows", () => {
  expect(
    needsYouRows(undefined, "b1", [
      { ...approve, answer: "allow" } as Item,
      { ...takeover, resolved: "Done" } as Item,
      ask({ expired: true }),
      ask({ id: "q2", answer: "SQLite" }),
    ]),
  ).toEqual([]);
});

test("a question about an open external item is that item's row, not a second one", () => {
  const linked = ask({ eventId: "e1" });
  expect(needsYouRows(work("question"), "b1", [linked]).map((r) => r.type)).toEqual(["event"]);
  // Once the item is handled the question is the only thing left to answer.
  expect(needsYouRows(undefined, "b1", [linked]).map((r) => r.type)).toEqual(["request"]);
});

test("an approval card's buttons come from the host's actions, the first is the main one, only Deny takes a note, and Always allow leaves out the tool the title names", () => {
  const actions = [
    { id: "allow", label: "Allow" },
    { id: "allow_always", label: "Always allow Bash for this bot" },
    { id: "deny", label: "Deny" },
  ];
  expect(approvalButtons(actions)).toEqual([
    { id: "allow", label: "Allow", main: true, takesNote: false },
    {
      id: "allow_always",
      label: "Always allow for this bot",
      main: false,
      takesNote: false,
    },
    { id: "deny", label: "Deny", main: false, takesNote: true },
  ]);
});

test.each<[string, unknown, string | undefined]>([
  [
    "a new mail, Bcc included",
    { to: ["a@example.test", "d@example.test"], cc: ["b@example.test"], bcc: ["c@example.test"] },
    "To: a@example.test, d@example.test · Cc: b@example.test · Bcc: c@example.test",
  ],
  ["only a Bcc", { bcc: ["c@example.test"], body: "Hi" }, "Bcc: c@example.test"],
  ["an address that is no list", { to: "a@example.test" }, "To: a@example.test"],
  [
    "a saved draft",
    { draftId: "r1", expected: { to: ["a@example.test"], bcc: ["c@example.test"] } },
    "To: a@example.test · Bcc: c@example.test",
  ],
  [
    "a reply, without the people of the message it is about",
    { to: ["a@example.test"], original: { to: ["me@example.test"], cc: ["x@example.test"] } },
    "To: a@example.test",
  ],
  ["empty fields", { to: [], cc: "", bcc: [" "] }, undefined],
  ["a call without recipients", { summary: "Lunch", expected: "text" }, undefined],
  ["an input that is no object", null, undefined],
])("the recipients of %s", (_name, input, line) => {
  expect(recipientsLine(JSON.stringify(input, null, 2))).toBe(line);
});

test("an input that is not JSON has no recipients line", () => {
  expect(recipientsLine('{"to": ["a@example.test"')).toBeUndefined();
});

test("an answered approval card reads Allowed, Always allowed or Denied, and the host's words otherwise", () => {
  expect(
    ["allow", "allow_always", "deny", "expired", "cancelled"].map(approvalAnswerLabel),
  ).toEqual(["Allowed", "Always allowed", "Denied", "expired", "cancelled"]);
});

const neon: HarnessCatalog = {
  id: "antigravity",
  name: "Antigravity",
  available: true,
  detail: "",
  models: [
    {
      id: "gemini-4-neon",
      name: "Gemini 4 Neon",
      efforts: [
        { id: "high", name: "High" },
        { id: "xhigh", name: "Extra" },
      ],
      defaultEffort: "high",
    },
    {
      id: "gemini-pro-orchestrator",
      name: "Gemini Pro Orchestrator",
      efforts: [],
      defaultEffort: null,
    },
  ],
  defaultModel: "gemini-4-neon",
  backgroundTasks: false,
};

test("the model chip names the model and effort from the catalog, and shows raw ids until it lists them", () => {
  expect(modelLabel({ model: "gemini-4-neon", effort: "xhigh" }, neon)).toBe(
    "Gemini 4 Neon · Extra",
  );
  expect(modelLabel({ model: "gemini-4-neon", effort: "xhigh" })).toBe("gemini-4-neon · xhigh");
  expect(modelLabel({ model: "gemini-9", effort: "high" }, neon)).toBe("gemini-9 · high");
});

test("a model without efforts is named alone, whatever effort the bot kept", () => {
  expect(modelLabel({ model: "gemini-pro-orchestrator", effort: "high" }, neon)).toBe(
    "Gemini Pro Orchestrator",
  );
});
