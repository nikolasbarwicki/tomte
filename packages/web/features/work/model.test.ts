import { expect, test } from "bun:test";

import type {
  ExternalEventState,
  FeatureStatus,
  SourceEvent,
  WorkItem,
  WorkSource,
} from "@tomte/contract/events";

import {
  ago,
  groupItems,
  hasOpenItems,
  itemMessage,
  progressOf,
  sortSources,
  sourceMessage,
  timelineOf,
} from "./model.ts";

const source = (status: FeatureStatus, lastEventAt = 1): WorkSource => ({
  id: status,
  label: status,
  status,
  lastEventAt,
  work: null,
  events: [],
});

test("sources that need the user come first: a question, then a blocked report, then a failure", () => {
  const sorted = sortSources([
    source("done"),
    source("failed"),
    source("running"),
    source("blocked"),
    source("stopped"),
    source("needs_you"),
  ]);
  expect(sorted.map((s) => s.status)).toEqual([
    "needs_you",
    "blocked",
    "failed",
    "running",
    "stopped",
    "done",
  ]);
});

test("within one status the source heard from most recently comes first", () => {
  const sorted = sortSources([
    { ...source("blocked", 1), id: "old" },
    { ...source("blocked", 5), id: "new" },
  ]);
  expect(sorted.map((s) => s.id)).toEqual(["new", "old"]);
});

const item = (id: string, group?: string): WorkItem => ({
  id,
  label: id,
  state: "queued",
  ...(group === undefined ? {} : { group }),
});

test("ago uses the largest whole unit, and a future time reads as just now", () => {
  const now = 1_700_000_000_000;
  expect(ago(now, now)).toBe("just now");
  expect(ago(now + 5_000, now)).toBe("just now");
  expect(ago(now - 9_400, now)).toBe("just now");
  expect(ago(now - 10_000, now)).toBe("10s ago");
  expect(ago(now - 59_000, now)).toBe("59s ago");
  expect(ago(now - 60_000, now)).toBe("1m ago");
  expect(ago(now - 59 * 60_000, now)).toBe("59m ago");
  expect(ago(now - 60 * 60_000, now)).toBe("1h ago");
  expect(ago(now - 23 * 60 * 60_000, now)).toBe("23h ago");
  expect(ago(now - 24 * 60 * 60_000, now)).toBe("1d ago");
  expect(ago(now - 3 * 24 * 60 * 60_000, now)).toBe("3d ago");
});

test("groupItems keeps the order each group first appears, and items with no group stay together", () => {
  expect(groupItems([])).toEqual([]);
  const grouped = groupItems([
    item("b1", "beta"),
    item("loose"),
    item("a1", "alpha"),
    item("b2", "beta"),
    item("loose-2"),
  ]);
  expect(grouped).toEqual([
    { group: "beta", items: [item("b1", "beta"), item("b2", "beta")] },
    { group: undefined, items: [item("loose"), item("loose-2")] },
    { group: "alpha", items: [item("a1", "alpha")] },
  ]);
});

test("progress counts finished items, and an open event keeps the source from being archived", () => {
  expect(progressOf([item("a"), { ...item("b"), state: "done" }])).toEqual({ done: 1, total: 2 });
  expect(progressOf([])).toEqual({ done: 0, total: 0 });
  const event = (id: string, state: ExternalEventState): SourceEvent => ({
    id,
    kind: "question",
    title: id,
    receivedAt: 1,
    state,
  });
  const open = { ...source("needs_you"), events: [event("old", "resolved"), event("new", "open")] };
  expect(hasOpenItems(open)).toBe(true);
  expect(hasOpenItems({ ...source("done"), events: [event("old", "acted")] })).toBe(false);
  expect(timelineOf(open.events).map((e) => e.id)).toEqual(["new", "old"]);
});

test("a button's chat message names the source, and an item button names the item too", () => {
  const report = { ...source("blocked"), id: "src", label: "export-csv" };
  expect(sourceMessage("Focus", report)).toBe("Focus export-csv");
  expect(itemMessage("Retry", report, item("t04"))).toBe("Retry export-csv t04");
});
