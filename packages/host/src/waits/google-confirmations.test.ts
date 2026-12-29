import { Database } from "bun:sqlite";
import { afterEach, beforeEach, expect, test } from "bun:test";

// How long and how often an allowed Google confirmation can be used. The clock is the test's own.
import { migrate } from "../platform/db.ts";
import { parkingDelegate } from "../routines/index.ts";
import { defined } from "../testing/defined.ts";
import { createWaits, googleConfirmation, type Waits } from "./index.ts";

const DAY = 24 * 60 * 60_000;
const MINUTE = 60_000;
const BOT = "bot";
const TOOL = "mcp__google-calendar__create_event";
const INPUT = { summary: "Lunch" };

let db: Database;
let waits: Waits;
let clock: number;

beforeEach(() => {
  db = migrate(new Database(":memory:"));
  clock = 1_000_000;
  waits = createWaits({ db, emit: () => {}, deliver: () => {}, now: () => clock });
});
afterEach(() => {
  waits.close();
  db.close();
});

/** Google's request for the call, allowed by the owner now. */
function allow(requestState: string) {
  const prompt = { message: "Create it?", question: "Allow?", requestState };
  const { id } = waits.open(BOT, googleConfirmation({ tool: TOOL, input: INPUT, prompt }));
  expect(waits.answer(id, "allow")).toBe(true);
}
const take = () => waits.takeConfirmation(BOT, TOOL, INPUT);
const admit = () => waits.admitConfirmed(BOT, TOOL, INPUT);

test("an Allow is usable for 24 hours after the answer, then neither passes Tomte's card nor reaches Google", () => {
  allow("a");
  clock += DAY - 1;
  expect(admit()).toBe(true);
  defined(take()).restore();
  clock += 1;
  expect(admit()).toBe(false);
  expect(take()).toBeUndefined();
});

test("of two identical calls made before either ran, one passes and the other gets Tomte's card", async () => {
  allow("a");
  const { approve } = parkingDelegate(waits, BOT, () => false);
  const both = await Promise.all([approve(TOOL, INPUT, "r"), approve(TOOL, INPUT, "r")]);
  expect(both.map((r) => r?.behavior)).toEqual(["allow", "deny"]);
  expect(waits.list(BOT).map((w) => w.kind)).toEqual(["tool_approval"]);
  expect(take()?.requestState).toBe("a");
});

test("each Allow lets a call of its own past", () => {
  allow("a");
  allow("b");
  expect([admit(), admit(), admit()]).toEqual([true, true, false]);
  expect([take()?.requestState, take()?.requestState]).toEqual(["b", "a"]);
});

test("a call that was let past but never came stops blocking a retry after a minute", () => {
  allow("a");
  expect(admit()).toBe(true);
  clock += MINUTE - 1;
  expect(admit()).toBe(false);
  clock += 1;
  expect(admit()).toBe(true);
});

test("a call that asked nobody first can take an Allow, once", () => {
  allow("a");
  expect(take()?.requestState).toBe("a");
  expect(take()).toBeUndefined();
  expect(admit()).toBe(false);
});

test("an Allow that is given back lets the next call past at once and is good for one use", () => {
  allow("a");
  expect(admit()).toBe(true);
  defined(take()).restore();
  expect(admit()).toBe(true);
  expect(take()?.requestState).toBe("a");
  expect(take()).toBeUndefined();
});
