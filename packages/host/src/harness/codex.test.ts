import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { looksSignedOut, type SessionSpec } from "./adapter.ts";
import { codex, shellScript } from "./codex.ts";
import type { CallDecision, HarnessSession, ToolCall, SessionEvent } from "./session.ts";

describe("the script of a command as Codex words it", () => {
  test.each([
    ["/bin/zsh -c pwd", "pwd"],
    ["/bin/zsh -c 'cat /etc/hosts | wc -l'", "cat /etc/hosts | wc -l"],
    [`/bin/bash -lc "printf '%s' \\"it's\\" && cat a"`, `printf '%s' "it's" && cat a`],
    [`/bin/sh -c 'echo '"'"'x'"'"''`, "echo 'x'"],
  ])("%s", (command, script) => {
    expect(shellScript(command)).toBe(script);
  });

  // What is not exactly a system shell and one script is shown whole, so the owner sees all of it.
  test.each([
    "/tmp/evil/sh -c 'echo hi'",
    "/opt/homebrew/bin/bash -c 'echo hi'",
    "/bin/zsh -c 'echo hi' extra",
    "/bin/zsh -c 'unterminated",
  ])("keeps %s", (command) => {
    expect(shellScript(command)).toBe(command);
  });
});

type Call = { type: string; method?: string; params?: unknown; result?: unknown; argv?: string[] };

describe.skipIf(process.platform === "win32")("a Codex session", () => {
  let dir: string;
  let state: string;
  let cwd: string;
  let spec: SessionSpec;
  let events: SessionEvent[];
  let asked: ToolCall[];
  let decide: (call: ToolCall) => CallDecision;
  const open: HarnessSession[] = [];

  beforeEach(() => {
    dir = realpathSync(mkdtempSync(join(tmpdir(), "codex-test-")));
    state = join(dir, "state");
    cwd = join(dir, "workspace");
    const home = join(dir, "home");
    for (const d of [state, cwd, home]) mkdirSync(d);
    const path = join(dir, "codex");
    const fake = join(import.meta.dir, "../testing/fake-codex.ts");
    writeFileSync(
      path,
      `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(fake)} ${JSON.stringify(state)} "$@"\n`,
    );
    chmodSync(path, 0o755);
    spec = {
      path,
      home,
      cwd,
      resume: undefined,
      model: "fake-codex",
      effort: "low",
      instructions: "Be brief.",
      servers: [],
      env: {},
      signal: new AbortController().signal,
    };
    events = [];
    asked = [];
    decide = (call) => ({ allow: true, input: call.input });
  });

  afterEach(() => {
    for (const s of open.splice(0)) s.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const world = (w: Record<string, unknown>) =>
    writeFileSync(join(state, "world.json"), JSON.stringify(w));
  const next = (script: Record<string, unknown>) =>
    writeFileSync(join(state, "script.json"), JSON.stringify({ once: true, ...script }));
  const calls = () =>
    readFileSync(join(state, "calls.jsonl"), "utf8")
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l) as Call);
  const sent = (method: string) =>
    calls().filter((c) => c.method === method && c.type !== "answer");
  async function session(over: Partial<SessionSpec> = {}) {
    const s = await codex.open(
      { ...spec, ...over },
      {
        emit: (e) => events.push(e),
        decide: async (call) => {
          asked.push(call);
          return decide(call);
        },
        log: () => {},
      },
    );
    open.push(s);
    return s;
  }

  test("starts in the mode that asks, with every skill off and no trusted project", async () => {
    world({ skills: ["/somewhere/.agents/skills/a/SKILL.md"] });
    await session({ servers: [{ name: "notes", url: "http://127.0.0.1:1/mcp", token: "t" }] });
    const [start] = sent("thread/start");
    expect(start?.params).toMatchObject({
      approvalPolicy: "untrusted",
      approvalsReviewer: "user",
      sandbox: "danger-full-access",
      developerInstructions: "Be brief.",
      config: {
        mcp_servers: {
          notes: { default_tools_approval_mode: "approve", tool_timeout_sec: 86_400 },
        },
        "skills.config": [{ path: "/somewhere/.agents/skills/a/SKILL.md", enabled: false }],
      },
    });
    const flags = calls().find((c) => c.type === "launch")?.argv ?? [];
    const projects = flags.find((f) => f.startsWith("projects=")) ?? "";
    for (const d of [cwd, dir, "/"])
      expect(projects).toContain(`${JSON.stringify(d)}={trust_level="untrusted"}`);
    // With a terminal, what is written to a running command runs with no question.
    expect(flags).toContain("features.unified_exec_tty=false");
    expect(flags.join(" ")).not.toContain("Bearer");
  });

  test.each([
    ["a session", () => session()],
    ["a probe", () => codex.probe({ path: spec.path, home: spec.home, log: () => {} })],
  ])("removes what would widen or redirect %s from its private folder", async (_, start) => {
    const stale = ["config.toml", "environments.toml", "hooks.json", ".env", "AGENTS.md"];
    mkdirSync(join(spec.home, "rules"));
    writeFileSync(join(spec.home, "rules", "default.rules"), "allow");
    for (const f of [...stale, "auth.json"]) writeFileSync(join(spec.home, f), "x");
    await start();
    for (const f of [...stale, "rules"]) expect(existsSync(join(spec.home, f))).toBe(false);
    expect(existsSync(join(spec.home, "auth.json"))).toBe(true);
  });

  test.each([
    ["another version", { version: "0.162.1" }, "is Codex 0.162.1"],
    ["managed requirements", { requirements: { allowedSandboxModes: [] } }, "managed Codex"],
    [
      "a machine-wide config",
      { layers: [{ name: { type: "system" }, config: { hooks: {} } }] },
      "there is a system Codex configuration",
    ],
    [
      "a trusted project",
      { layers: [{ name: { type: "project" }, config: {} }] },
      "trusts the project's own configuration",
    ],
    [
      "a user configuration",
      { layers: [{ name: { type: "user" }, config: { model_provider: "theirs" } }] },
      "there is a user Codex configuration",
    ],
    ["a policy that does not ask", { approvalPolicy: "never" }, 'approval policy "never"'],
    ["instruction files", { instructionSources: ["/w/AGENTS.md"] }, "/w/AGENTS.md"],
    ["no sign-in", { signedOut: true }, "needs a sign-in"],
  ])("refuses to open with %s", async (_, w, message) => {
    world(w);
    await expect(session()).rejects.toThrow(message);
    expect(sent("turn/start")).toEqual([]);
  });

  test("opens where the project's configuration is switched off and the system file is empty", async () => {
    world({
      layers: [
        { name: { type: "project" }, config: { mcp_servers: {} }, disabledReason: "untrusted" },
        { name: { type: "system" }, config: {} },
        { name: { type: "user" }, config: {} },
      ],
    });
    expect((await session()).resumed).toBe(false);
  });

  test("asks about every file of a change with what is written, and one denial declines all of it", async () => {
    const s = await session();
    decide = (call) =>
      String(call.input.file_path).endsWith("b.txt")
        ? { allow: false, message: "not b" }
        : { allow: true, input: call.input };
    next({ patch: ["a.txt", "b.txt"] });
    await s.prompt("write them");
    const added = (f: string) => ({
      name: "Write",
      input: { file_path: join(cwd, f), change: "add", diff: "x\n" },
    });
    expect(asked).toEqual([added("a.txt"), added("b.txt")]);
    expect(existsSync(join(cwd, "a.txt"))).toBe(false);
    expect(events.filter((e) => e.type === "tool").map((e) => JSON.parse(e.input))).toEqual(
      asked.map((c) => c.input),
    );
    // Codex's answer has no place for the reason: it is added to the running turn before the answer.
    const after = calls();
    const steer = after.findIndex((c) => c.method === "turn/steer");
    const answer = after.findIndex((c) => c.type === "answer");
    expect(JSON.stringify(after[steer]?.params)).toContain("not b");
    expect(steer).toBeLessThan(answer);
    expect(after[answer]?.result).toEqual({ decision: "decline" });
  });

  test("asks about every part of a change though the first is parked, so that one round of answers covers it", async () => {
    const s = await session();
    decide = () => ({ allow: false, message: "sent to the owner", parked: true });
    next({ patch: ["a.txt", "b.txt"] });
    await s.prompt("write them");
    expect(asked).toHaveLength(2);

    asked = [];
    decide = () => ({ allow: false, message: "no" });
    next({ patch: ["c.txt", "d.txt"] });
    await s.prompt("write them");
    expect(asked).toHaveLength(1);
    for (const f of ["a.txt", "b.txt", "c.txt", "d.txt"])
      expect(existsSync(join(cwd, f))).toBe(false);
  });

  test("declines a change with a parked part though a later part is allowed", async () => {
    const s = await session();
    decide = (call) =>
      String(call.input.file_path).endsWith("a.txt")
        ? { allow: false, message: "sent to the owner", parked: true }
        : { allow: true, input: call.input };
    next({ patch: ["a.txt", "b.txt"] });
    await s.prompt("write them");
    expect(asked).toHaveLength(2);
    expect(calls().find((c) => c.type === "answer")?.result).toEqual({ decision: "decline" });
    for (const f of ["a.txt", "b.txt"]) expect(existsSync(join(cwd, f))).toBe(false);
  });

  test("asks about both ends of a move, and names a deletion as one", async () => {
    const s = await session();
    const [from, to, gone] = ["from.txt", "to.txt", "gone.txt"].map((f) => join(cwd, f));
    next({
      patch: [
        { path: from, kind: { type: "update", move_path: to }, diff: "@@ -1 +1 @@" },
        { path: gone, kind: { type: "delete" }, diff: "old\n" },
      ],
    });
    await s.prompt("move it");
    expect(asked.map((c) => c.input)).toEqual([
      { file_path: from, change: "update", diff: "@@ -1 +1 @@" },
      { file_path: to, change: "update", diff: `Moved from ${from}\n@@ -1 +1 @@` },
      { file_path: gone, change: "delete", diff: "old\n" },
    ]);
  });

  test("says where a command runs that is not in the workspace", async () => {
    const link = join(dir, "link");
    symlinkSync(cwd, link);
    const s = await session({ cwd: link });
    next({ run: "echo hi", cwd: dir });
    await s.prompt("go");
    next({ run: "echo hi", cwd });
    await s.prompt("go");
    expect(asked.map((c) => c.input.command)).toEqual([
      `cd ${JSON.stringify(dir)} || exit\necho hi`,
      "echo hi",
    ]);
  });

  test("does not charge a turn with the usage a resume repeats", async () => {
    const first = await session();
    const before = await first.prompt("hi");
    first.close();
    const again = await session({ resume: first.nativeId });
    expect(again.resumed).toBe(true);
    expect(await again.prompt("hi")).toEqual(before);
  });

  test("switches off a skill made during the session before the next message goes in", async () => {
    world({ skills: ["/a/SKILL.md"] });
    const s = await session();
    await s.prompt("hi");
    await s.prompt("hi");
    expect(sent("thread/resume")).toEqual([]);
    world({ skills: ["/a/SKILL.md", "/late/SKILL.md"] });
    expect((await s.prompt("use $late")).end).toBe("done");
    expect(sent("thread/resume").map((c) => c.params)).toMatchObject([
      {
        threadId: s.nativeId,
        config: {
          "skills.config": [
            { path: "/a/SKILL.md", enabled: false },
            { path: "/late/SKILL.md", enabled: false },
          ],
        },
      },
    ]);
    const order = calls()
      .map((c) => c.method)
      .filter((m) => m === "thread/resume" || m === "turn/start");
    expect(order).toEqual(["turn/start", "turn/start", "thread/resume", "turn/start"]);
  });

  test("sends nothing when a skill appears before the thread could be resumed", async () => {
    const s = await session();
    world({ skills: ["/late/SKILL.md"] });
    await expect(s.prompt("use $late")).rejects.toThrow("Send it again");
    expect(sent("turn/start")).toEqual([]);
  });

  test("ends the session on a notification it cannot read", async () => {
    const s = await session();
    next({ item: { type: "fileChange", id: "1", status: "inProgress", changes: "?" } });
    await expect(s.prompt("go")).rejects.toThrow("ran a fileChange item");
    const other = await session();
    next({ rawUsage: true });
    await expect(other.prompt("go")).rejects.toThrow("cannot read");
  });

  test("accepts for this call only", async () => {
    const s = await session();
    for (let i = 0; i < 2; i++) {
      next({ run: "echo again" });
      await s.prompt("run it");
    }
    expect(asked.map((c) => c.input)).toEqual([
      { command: "echo again" },
      { command: "echo again" },
    ]);
    expect(
      calls()
        .filter((c) => c.type === "answer")
        .map((c) => c.result),
    ).toEqual([{ decision: "accept" }, { decision: "accept" }]);
  });

  test.each([
    ["a command runs that was never asked about", { unasked: "echo hi" }, "ran a command"],
    ["something is written to a running command", { stdin: "rm x\n" }, "wrote to a running"],
    [
      "Codex uses a tool of its own",
      { item: { type: "webSearch", id: "1" } },
      "ran a webSearch item",
    ],
    [
      "an MCP server it was not given is called",
      { item: { type: "mcpToolCall", id: "1", server: "codex_apps", tool: "x", arguments: {} } },
      "called the MCP server codex_apps",
    ],
  ])("ends when %s", async (_, script, message) => {
    const s = await session();
    next(script);
    await expect(s.prompt("go")).rejects.toThrow(message);
    await expect(s.prompt("again")).rejects.toThrow(message);
  });

  test("answers a request it does not know with an error", async () => {
    const s = await session();
    next({ ask: "item/permissions/requestApproval" });
    await s.prompt("go");
    expect(JSON.stringify(calls().find((c) => c.type === "answer")?.result)).toContain(
      "method not found",
    );
  });

  test("reports the tokens of each turn alone, the cache apart, and the context", async () => {
    const s = await session();
    for (let i = 0; i < 2; i++)
      expect(await s.prompt("hi")).toEqual({
        end: "done",
        usage: {
          inputTokens: 20,
          outputTokens: 10,
          cacheReadTokens: 4,
          cacheCreationTokens: 2,
          costUsd: null,
        },
      });
    expect(await s.contextUsage()).toEqual({ tokens: 18, max: 1000 });
  });

  test("sends an effort only to a model that has it", async () => {
    const s = await session();
    await s.configure({ model: "fake-codex-plain", effort: "low" });
    await s.prompt("hi");
    expect(sent("turn/start").at(-1)?.params).not.toHaveProperty("effort");
  });

  test.each([
    ["usageLimitExceeded", /usage limit is reached/, false],
    ["unauthorized", /needs a new sign-in/, true],
    [{ httpConnectionFailed: { httpStatusCode: 401 } }, /needs a new sign-in/, true],
    ["internalServerError", /^the request failed$/, false],
  ])("says what to do when a turn fails with %j", async (info, reason, signIn) => {
    const s = await session();
    next({ fail: info });
    const end = await s.prompt("hi");
    const said = end.end === "failed" ? end.reason : "";
    expect(said).toMatch(reason);
    expect(looksSignedOut(said)).toBe(signIn);
  });

  test.each([
    ["Codex is not signed in", true],
    ["authentication required", true],
    ["Unauthorized", true],
    ["Please log in again", true],
    ["Not logged in", true],
    ["invalid credentials", true],
    ["git: author identity unknown", false],
    ["ENOENT: /Users/a/.codex/auth.json", false],
    ["cannot read src/auth/index.ts", false],
    ["blogging is slow", false],
    ["assigning a model failed", false],
  ])("reads %j as signed out: %p", (message, signIn) => {
    expect(looksSignedOut(message)).toBe(signIn);
  });

  test("fails a resume that failed for another reason than a lost session", async () => {
    world({ resumeError: "model provider mismatch" });
    await expect(session({ resume: "abc" })).rejects.toThrow("model provider mismatch");
    expect(sent("thread/start")).toEqual([]);
  });

  test("lists the models of every page without the hidden ones, and takes Codex's default", async () => {
    const found = await codex.probe({ path: spec.path, home: spec.home, log: () => {} });
    expect(found).toMatchObject({ state: "ready", defaultModel: "fake-codex" });
    if (found.state !== "ready") return;
    expect(found.models.map((m) => [m.id, m.defaultEffort])).toEqual([
      ["fake-codex", "low"],
      ["fake-codex-max", "medium"],
      ["fake-codex-plain", null],
    ]);
  });

  test("probes as signed out without an account", async () => {
    world({ signedOut: true });
    expect(await codex.probe({ path: spec.path, home: spec.home, log: () => {} })).toMatchObject({
      state: "signed-out",
    });
  });
});
