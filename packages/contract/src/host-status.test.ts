import { describe, expect, test } from "bun:test";

import {
  harnessReady,
  needsYou,
  problemsOf,
  updateFailedText,
  type HarnessState,
  HostStatus,
  type UpdateStatus,
} from "./host-status.ts";

const harnesses = (
  claude: HarnessState,
  rest: HarnessState = "missing",
): HostStatus["harnesses"] => ({
  claude: { name: "Claude", state: claude, checkedAt: 1 },
  codex: { name: "Codex", state: rest },
  antigravity: { name: "Antigravity", state: rest },
  opencode: { name: "OpenCode", state: "missing" },
  pi: { name: "Pi", state: "missing" },
});
const used = new Set(["claude"]);
const calm: UpdateStatus = { status: "unmanaged", reason: "none" };
const status = (state: HarnessState): HostStatus => ({
  version: "1.0.0",
  mode: "remote",
  harnesses: harnesses(state),
  update: calm,
  autoUpdate: false,
  problems: problemsOf(harnesses(state), used, calm),
});
const bot = (needsYou: number) => ({ needsYou });

describe("problemsOf", () => {
  test("a signed-out harness is a problem only while a bot runs on it", () => {
    const signedOut = harnesses("ready", "signed-out");
    expect(problemsOf(signedOut, used, calm)).toEqual([]);
    expect(problemsOf(signedOut, new Set(["claude", "codex"]), calm)).toEqual([
      { kind: "harness-signed-out", harness: "codex", name: "Codex" },
    ]);
    for (const state of ["ready", "unknown"] satisfies HarnessState[])
      expect(problemsOf(harnesses(state), used, calm)).toEqual([]);
  });

  test("a harness that bots run on and that is missing or failed is a problem", () => {
    for (const state of ["missing", "failed"] as const) {
      expect(problemsOf(harnesses(state), used, calm)).toEqual([
        { kind: "harness-unavailable", harness: "claude", name: "Claude", state },
      ]);
      expect(problemsOf(harnesses(state), new Set(), calm)).toEqual([]);
    }
  });

  test("a failed update is a problem that names the version and what was put back; no other update state is one", () => {
    const failed: UpdateStatus = {
      status: "failed",
      version: "0.4.2",
      reason: "the health gate failed",
      rolledBackTo: "0.4.1",
    };
    expect(problemsOf(harnesses("ready"), used, failed)).toEqual([
      { kind: "update-failed", version: "0.4.2", rolledBackTo: "0.4.1" },
    ]);
    expect(
      problemsOf(harnesses("signed-out"), used, {
        status: "failed",
        version: "0.4.2",
        reason: "x",
      }),
    ).toHaveLength(2);
    for (const update of [
      calm,
      { status: "current", checkedAt: 1 },
      { status: "draining", version: "0.4.2", running: 1, since: 1, overdue: true },
      { status: "applying", version: "0.4.2" },
    ] satisfies UpdateStatus[])
      expect(problemsOf(harnesses("ready"), used, update)).toEqual([]);
  });

  test("the failed update's wording says what was rolled back to only when something was", () => {
    expect(updateFailedText({ version: "0.4.2", rolledBackTo: "0.4.1" })).toBe(
      "Update to 0.4.2 failed, rolled back to 0.4.1",
    );
    expect(updateFailedText({ version: "0.4.2" })).toBe("Update to 0.4.2 failed");
  });

  test("a failed rollback is its own problem, worded as a rollback", () => {
    const failed: UpdateStatus = {
      status: "failed",
      version: "0.4.1",
      reason: "no previous version is kept",
      rollback: true,
    };
    expect(problemsOf(harnesses("ready"), used, failed)).toEqual([
      { kind: "update-failed", version: "0.4.1", rollback: true },
    ]);
    expect(updateFailedText({ version: "0.4.1", rollback: true })).toBe("Rollback to 0.4.1 failed");
  });
});

describe("needsYou", () => {
  test("counts the bots' items plus the host's problems", () => {
    expect(needsYou([bot(2), bot(1)], status("signed-out"))).toBe(4);
    expect(needsYou([bot(2), bot(1)], status("ready"))).toBe(3);
  });

  test("a host with no bots, or no status yet, still counts what it knows", () => {
    expect(needsYou([], status("signed-out"))).toBe(1);
    expect(needsYou([bot(2)], undefined)).toBe(2);
    expect(needsYou([], undefined)).toBe(0);
  });
});

describe("harnessReady", () => {
  test("is true with one ready harness, false with none, and undefined while one may still turn out ready", () => {
    const ready = (h: HostStatus["harnesses"]) => harnessReady({ harnesses: h });
    expect(ready(harnesses("missing", "ready"))).toBe(true);
    expect(ready(harnesses("signed-out", "failed"))).toBe(false);
    expect(ready(harnesses("signed-out", "unknown"))).toBeUndefined();
    // Claude's `unknown` after a check is a sign-in that cannot be told, which the host lets bots try.
    expect(ready(harnesses("unknown"))).toBe(true);
  });
});

test("a status from an older host still reads: no `harnesses`, its `claude-signed-out` counted once, an unknown problem left out", () => {
  const parsed = HostStatus.parse({
    version: "0.1.0",
    mode: "remote",
    claude: { state: "signed-out", ignoredEnv: [], checkedAt: 1 },
    update: { status: "bundled" },
    autoUpdate: false,
    problems: [
      { kind: "claude-signed-out" },
      { kind: "of-a-later-host" },
      { kind: "update-failed", version: "0.4.2" },
    ],
  });
  expect(parsed.harnesses.claude).toEqual({ name: "Claude", state: "unknown" });
  expect(parsed.problems).toEqual([
    { kind: "harness-signed-out", harness: "claude", name: "Claude" },
    { kind: "update-failed", version: "0.4.2" },
  ]);
  expect(needsYou([], parsed)).toBe(2);
});
