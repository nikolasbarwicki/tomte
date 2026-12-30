import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { buildArgv, readRelayConfig, refuseTarget, type RelayAdapter } from "./relay-config.ts";
import { createRelay } from "./relay.ts";

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "relay-config-"));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const adapter = (over: Record<string, unknown> = {}) => ({
  command: "/bin/echo",
  args: ["{agent}", "{message}"],
  ...over,
});

function write(config: unknown, mode = 0o600): string {
  const path = join(dir, "relay.json");
  writeFileSync(path, typeof config === "string" ? config : JSON.stringify(config));
  chmodSync(path, mode);
  return path;
}

const reasonOf = (path: string, remote = false) => {
  const result = readRelayConfig(path, remote);
  return result.ok ? undefined : result.reason;
};

describe("reading the relay configuration", () => {
  test("a valid file gives its adapters with the defaults filled in", () => {
    const result = readRelayConfig(write({ adapters: { herdr: adapter() } }), false);
    expect(result.ok && result.config.adapters.herdr).toEqual({
      command: "/bin/echo",
      args: ["{agent}", "{message}"],
      defaultSession: "default",
      timeoutMs: 10_000,
    });
  });

  test.each([
    ["a missing file", () => join(dir, "nope.json"), "no relay is configured on this host"],
    ["a directory", () => dir, "not a file"],
    [
      "a file others can write",
      () => write({ adapters: {} }, 0o666),
      "writable by group or others",
    ],
    [
      "a file the group can write",
      () => write({ adapters: {} }, 0o620),
      "writable by group or others",
    ],
    ["invalid JSON", () => write("{nope"), "not valid JSON"],
    ["an unknown top-level field", () => write({ adapters: {}, extra: 1 }), "extra"],
    [
      "a relative command",
      () => write({ adapters: { a: adapter({ command: "echo" }) } }),
      "absolute path",
    ],
    [
      "a command with arguments in one string",
      () => write({ adapters: { a: adapter({ command: "echo hi" }) } }),
      "absolute path",
    ],
    [
      "a placeholder inside a longer argument",
      () => write({ adapters: { a: adapter({ args: ["--to={agent}"] }) } }),
      "whole argument",
    ],
    [
      "an unknown placeholder",
      () => write({ adapters: { a: adapter({ args: ["{shell}"] }) } }),
      "whole argument",
    ],
    [
      "an unknown adapter field",
      () => write({ adapters: { a: adapter({ shell: true }) } }),
      "shell",
    ],
    [
      "an agent name starting with a dash",
      () => write({ adapters: { a: adapter({ allowAgents: ["-x"] }) } }),
      "allowAgents",
    ],
    [
      "a timeout that is too short",
      () => write({ adapters: { a: adapter({ timeoutMs: 5 }) } }),
      "timeoutMs",
    ],
    [
      "an adapter name that is not a word",
      () => write({ adapters: { "A B": adapter() } }),
      "adapters",
    ],
  ])("%s is refused with a reason that names no path", (_name, make, why) => {
    const path = make();
    const reason = reasonOf(path);
    expect(reason).toContain(why);
    expect(reason).not.toContain(dir);
  });

  test("remote mode refuses an adapter that does not restrict its agents, local mode does not", () => {
    const path = write({ adapters: { a: adapter() } });
    expect(reasonOf(path, true)).toContain('"a" needs allowAgents in remote mode');
    expect(reasonOf(path, false)).toBeUndefined();
    expect(
      reasonOf(write({ adapters: { a: adapter({ allowAgents: ["coord"] }) } }), true),
    ).toBeUndefined();
  });
});

describe("what an adapter lets through", () => {
  const parsed = (over: Record<string, unknown>): RelayAdapter => {
    const result = readRelayConfig(write({ adapters: { a: adapter(over) } }), false);
    if (!result.ok) throw new Error(result.reason);
    return result.config.adapters.a!;
  };

  test("without allow lists every well-formed target passes", () => {
    expect(
      refuseTarget(parsed({}), { kind: "a", agent: "anyone", session: "any" }),
    ).toBeUndefined();
  });

  test("an agent outside allowAgents and a session outside allowSessions are refused, the default session never is", () => {
    const a = parsed({ allowAgents: ["coord"], allowSessions: ["s1"], defaultSession: "main" });
    expect(refuseTarget(a, { kind: "a", agent: "coord", session: "s1" })).toBeUndefined();
    expect(refuseTarget(a, { kind: "a", agent: "coord" })).toBeUndefined();
    expect(refuseTarget(a, { kind: "a", agent: "coord", session: "main" })).toBeUndefined();
    expect(refuseTarget(a, { kind: "a", agent: "x" })).toContain('agent "x" is not allowed');
    expect(refuseTarget(a, { kind: "a", agent: "coord", session: "s2" })).toContain(
      'session "s2" is not allowed',
    );
  });

  test("the argument list keeps every value whole, whatever it holds", () => {
    const a = parsed({
      args: ["send", "--to", "{agent}", "--", "{message}", "{answer}", "{questionId}", "{session}"],
    });
    const answer = "a b\n$(x) 'q' \"d\" \\ ; | & *";
    expect(
      buildArgv(a, { reply: { kind: "a", agent: "c", session: "s" }, questionId: "Q 1", answer }),
    ).toEqual(["send", "--to", "c", "--", `${answer} (Q 1)`, answer, "Q 1", "s"]);
    expect(
      buildArgv(a, { reply: { kind: "a", agent: "c" }, questionId: undefined, answer: "y" }),
    ).toEqual(["send", "--to", "c", "--", "y", "y", "", "default"]);
  });
});

describe("running an adapter", () => {
  test("a program that is not there is reported as not startable, without its path", async () => {
    const job = { reply: { kind: "a", agent: "coord" }, questionId: undefined, answer: "hi" };
    const config = write({ adapters: { a: adapter({ command: join(dir, "missing"), args: [] }) } });
    const result = await createRelay({ configPath: config, remote: false }).run(job);
    expect(result).toEqual({ error: "missing could not be started (ENOENT)" });
  });
});
