import { expect, test } from "bun:test";

import { noticeMessage } from "./notices.ts";

const result = {
  kind: "routine_result",
  botId: "b1",
  routine: "Digest",
  output: "3 new items",
} as const;

test("the link goes to the routines panel, and a loopback http public URL has none", () => {
  expect(noticeMessage(result, "https://c.example/").link?.url).toBe(
    "https://c.example/bots/b1?panel=routines",
  );
  expect(noticeMessage(result, "http://127.0.0.1:5173").link).toBeUndefined();
});

test("a routine's result is its name and its output", () => {
  expect(noticeMessage(result, "https://c.example").text).toBe("Digest: 3 new items");
});

test("a result's output is cut to about 800 characters", () => {
  const { text } = noticeMessage({ ...result, output: "x".repeat(2000) }, "https://c.example");
  expect(text.length).toBeLessThan(830);
  expect(text.endsWith("…")).toBe(true);
});

test("a run with no output is told as finished, with no summary", () => {
  expect(noticeMessage({ ...result, output: "" }, "https://c.example").text).toBe(
    "Digest finished",
  );
  expect(noticeMessage({ ...result, output: " \n " }, "https://c.example").text).toBe(
    "Digest finished",
  );
});

test("a failed update names the host, the version and what was put back, and links to About", () => {
  const message = noticeMessage(
    {
      kind: "host_problem",
      hostName: "my-vps",
      problem: { kind: "update-failed", version: "0.4.2", rolledBackTo: "0.4.1" },
    },
    "https://c.example",
  );
  expect(message.text).toBe(
    "my-vps: Update to 0.4.2 failed, rolled back to 0.4.1. Details are in Settings, About.",
  );
  expect(message.link?.url).toBe("https://c.example/settings/about");
});

test("a harness that cannot be used names the host and the harness, and links to Models", () => {
  const told = (state: "missing" | "failed") =>
    noticeMessage(
      {
        kind: "host_problem",
        hostName: "my-vps",
        problem: { kind: "harness-unavailable", harness: "codex", name: "Codex", state },
      },
      "https://c.example",
    );
  expect(told("missing").text).toBe(
    "my-vps: Codex is not installed, so its bots there cannot run. Install it in Settings, Models.",
  );
  expect(told("failed").text).toBe(
    "my-vps: Codex cannot be used, so its bots there cannot run. Details are in Settings, Models.",
  );
  expect(told("failed").link?.url).toBe("https://c.example/settings/models");
});
