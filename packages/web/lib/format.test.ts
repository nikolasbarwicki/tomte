import { afterEach, expect, test } from "bun:test";

import {
  clockTime,
  dateTime,
  duration,
  fileSize,
  kTokens,
  shortTime,
  tokenCount,
} from "./format.ts";

const realDate = Date;

/** `new Date()` and `Date.now()` stay on `now`; `new Date(time)` still means that time. */
function freeze(now: number) {
  class FrozenDate extends realDate {
    constructor(...args: ConstructorParameters<typeof Date>) {
      if (args.length === 0) super(now);
      else super(...args);
    }

    static override now() {
      return now;
    }
  }
  globalThis.Date = FrozenDate as DateConstructor;
}

afterEach(() => {
  globalThis.Date = realDate;
});

test("kTokens and tokenCount round the way the interface reads them", () => {
  expect(kTokens(840)).toBe("1k");
  expect(kTokens(12_000)).toBe("12k");
  const compact = new Intl.NumberFormat([], { notation: "compact", maximumFractionDigits: 1 });
  expect(tokenCount(840)).toBe(compact.format(840));
  expect(tokenCount(12_000)).toBe(compact.format(12_000));
  expect(tokenCount(1_200_000)).toBe(compact.format(1_200_000));
});

test("duration keeps the unit that matters", () => {
  expect(duration(0)).toBe("0 s");
  expect(duration(45_000)).toBe("45 s");
  expect(duration(59_600)).toBe("1 min");
  expect(duration(12 * 60_000)).toBe("12 min");
  expect(duration(3 * 3_600_000)).toBe("3 h");
  expect(duration((3 * 60 + 5) * 60_000)).toBe("3 h 5 min");
});

test("fileSize keeps bytes under 1 KB and one decimal at a round unit", () => {
  expect(fileSize(1023)).toBe("1023 B");
  expect(fileSize(1024)).toBe("1.0 KB");
  expect(fileSize(1024 ** 2)).toBe("1.0 MB");
  expect(fileSize(1024 ** 3)).toBe("1.0 GB");
});

test("fileSize steps up when rounding would print 1024.0 of the current unit", () => {
  expect(fileSize(1_048_575)).toBe("1.0 MB");
  expect(fileSize(1024 ** 4)).toBe("1024.0 GB");
});

test("shortTime and dateTime follow a fixed clock, not the machine's", () => {
  const now = new realDate(2026, 5, 15, 15, 30).getTime();
  freeze(now);
  const clock = { hour: "2-digit" as const, minute: "2-digit" as const };
  expect(shortTime(now)).toBe(new realDate(now).toLocaleTimeString([], clock));
  expect(clockTime(now)).toBe(new realDate(now).toLocaleTimeString([], clock));

  const yesterday = new realDate(2026, 5, 14, 9, 0).getTime();
  expect(shortTime(yesterday)).toBe(
    new realDate(yesterday).toLocaleDateString([], { weekday: "short" }),
  );

  const lastMonth = new realDate(2026, 4, 6, 9, 30).getTime();
  expect(shortTime(lastMonth)).toBe(
    new realDate(lastMonth).toLocaleDateString([], { day: "numeric", month: "short" }),
  );
  expect(dateTime(lastMonth)).toBe(
    new realDate(lastMonth).toLocaleString([], { day: "numeric", month: "short", ...clock }),
  );

  const lastYear = new realDate(2025, 10, 6, 9, 30).getTime();
  expect(shortTime(lastYear)).toBe(
    new realDate(lastYear).toLocaleDateString([], {
      day: "numeric",
      month: "short",
      year: "numeric",
    }),
  );
  expect(dateTime(lastYear)).toBe(
    new realDate(lastYear).toLocaleString([], {
      day: "numeric",
      month: "short",
      year: "numeric",
      ...clock,
    }),
  );
});
