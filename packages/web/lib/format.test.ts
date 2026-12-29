import { expect, test } from "bun:test";

import { clockTime, dateTime, duration, fileSize, kTokens, shortTime } from "./format.ts";

test("a duration rounds to the unit that matters, and never shows 60 of the smaller one", () => {
  expect(duration(45_400)).toBe("45 s");
  expect(duration(59_600)).toBe("1 min");
  expect(duration(12 * 60_000)).toBe("12 min");
  expect(duration(59.6 * 60_000)).toBe("1 h");
  expect(duration(185 * 60_000)).toBe("3 h 5 min");
});

test("a file size changes its unit at each power of 1024", () => {
  expect(fileSize(1023)).toBe("1023 B");
  expect(fileSize(1024)).toBe("1.0 KB");
  expect(fileSize(5 * 1024 ** 2)).toBe("5.0 MB");
  expect(fileSize(1.5 * 1024 ** 3)).toBe("1.5 GB");
  expect(kTokens(12_400)).toBe("12k");
});

test("a time shows as the clock today, as a weekday within the week, and as a date before that", () => {
  const now = new Date();
  const at = (daysAgo: number) =>
    new Date(now.getFullYear(), now.getMonth(), now.getDate() - daysAgo, 12).getTime();
  expect(shortTime(at(0))).toBe(clockTime(at(0)));
  expect(shortTime(at(3))).toBe(new Date(at(3)).toLocaleDateString([], { weekday: "short" }));
  const old = new Date(now.getFullYear() - 2, 5, 15, 12).getTime();
  expect(shortTime(old)).toContain(String(now.getFullYear() - 2));
  expect(dateTime(old)).toContain(String(now.getFullYear() - 2));
  expect(dateTime(at(0))).not.toContain(String(now.getFullYear()));
});
