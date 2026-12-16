import { expect, test } from "bun:test";

import { fileSize } from "./format.ts";

test("fileSize keeps bytes under 1 KB and one decimal at a round unit", () => {
  expect(fileSize(1023)).toBe("1023 B");
  expect(fileSize(1024)).toBe("1.0 KB");
  expect(fileSize(1024 ** 2)).toBe("1.0 MB");
});

test("fileSize steps up when rounding would print 1024.0 KB", () => {
  expect(fileSize(1_048_575)).toBe("1.0 MB");
});
