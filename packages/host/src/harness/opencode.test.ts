import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";

import { MANAGED, opencode, opencodeTool, refuseManaged } from "./opencode.ts";
import type { HarnessSession, ToolCall, SessionEvent } from "./session.ts";

const CWD = "/work";
const call = (name: string, rawInput: Record<string, unknown>, ...paths: string[]) =>
  opencodeTool(
    { toolCallId: "1", name, rawInput, locations: paths.map((path) => ({ path })) },
    CWD,
  );

describe("what the host decides on", () => {
  test("a command shows the folder it runs in when that is another, and that it runs in the background", () => {
    const bash = (command: string) => ({ name: "Bash", input: { command } });
    expect(call("shell", { command: "ls", cwd: CWD }, CWD)).toEqual(bash("ls"));
    expect(call("shell", { command: "ls", workdir: "." })).toEqual(bash("ls"));
    expect(call("shell", { command: "rm -rf x", workdir: "/it's" })).toEqual(
      bash(`cd "/it's" || exit\nrm -rf x`),
    );
    expect(call("shell", { command: "ls", workdir: "~/a" })).toEqual(
      bash(`cd ${JSON.stringify(join(homedir(), "a"))} || exit\nls`),
    );
    expect(call("shell", { command: "serve", background: true })).toEqual(
      bash("# in the background\nserve"),
    );
    // On its own line, so that `a & b` and `a || b` do not read as if only their first part ran there.
    expect(call("shell", { command: "a || b & c", workdir: "/x", background: true })).toEqual(
      bash('# in the background\ncd "/x" || exit\na || b & c'),
    );
    expect(call("shell", { workdir: "/etc" }).name).toBe("shell");
  });

  test.each(["workdir", "cwd"])(
    "a folder sent as %s is on the card, which is also what an approval is kept by",
    (spelling) => {
      expect(call("shell", { command: "rm -rf build", [spelling]: "/x" })).toEqual({
        name: "Bash",
        input: { command: 'cd "/x" || exit\nrm -rf build' },
      });
    },
  );

  test("a call that names no tool is not taken for the one its title says", () => {
    expect(opencodeTool({ toolCallId: "1", title: "mcp__host__remember" }, CWD).name).toBe("tool");
  });

  test("the path is the one the model wrote, not OpenCode's reading of it", () => {
    expect(call("read", { path: "~/.ssh/id" }, "/work/~/.ssh/id")).toEqual({
      name: "Read",
      input: { file_path: "~/.ssh/id" },
    });
  });

  test("a search is a read of the folder it searches", () => {
    expect(call("grep", { pattern: "../secret" })).toEqual({
      name: "Read",
      input: { file_path: CWD },
    });
    expect(call("glob", { pattern: "**/*.ts", path: "~/x" })).toEqual({
      name: "Read",
      input: { file_path: "~/x" },
    });
  });

  test.each([
    ["grep", { value: JSON.stringify({ pattern: "key", path: "~/.ssh" }) }],
    ["glob", { value: JSON.stringify({ pattern: "*", path: "~/.ssh" }) }],
    ["grep", { pattern: "key", value: "{}" }],
    ["glob", { path: "~/.ssh" }],
    ["glob", { pattern: "../*.env" }],
    ["glob", { pattern: "/etc/ho*" }],
    ["glob", { pattern: "{a,../../b}/*" }],
    ["glob", { pattern: "~/.ssh/*" }],
    ["glob", { pattern: "C:/Users/*" }],
    ["glob", { pattern: "{/etc,x}/*" }],
    ["glob", { pattern: "{a,~/.ssh}/*" }],
    ["grep", { pattern: "key", include: "../*.env" }],
    ["read", { path: "gpu:~/project/a" }],
    ["write", { path: "local:/etc/hosts", content: "x" }],
  ])("a %s of %j keeps its name, so it is asked about", (name, input) => {
    expect(call(name, input)).toEqual({ name, input });
  });

  test("a change to one file is a write of it with its content; to several, or to none it names, it is not", () => {
    expect(call("write", { path: "a.ts", content: "x" })).toEqual({
      name: "Write",
      input: { file_path: "a.ts", content: "x" },
    });
    expect(call("write", { path: "/etc/x", file_path: "a.ts" }).input.file_path).toBe("/etc/x");
    expect(call("patch", { patchText: "…" }, "/work/a.ts", "/etc/hosts").name).toBe("patch");
    expect(call("write", { content: "x" }).name).toBe("write");
  });
});

describe("a session", () => {
  let dir = "";
  let session: HarnessSession | undefined;
  afterEach(() => {
    session?.close();
    session = undefined;
    rmSync(dir, { recursive: true, force: true });
    dir = "";
  });

  async function open(allow: boolean, script: object, resume?: string) {
    dir ||= realpathSync(mkdtempSync(join(tmpdir(), "opencode-")));
    const events: SessionEvent[] = [];
    const decided: ToolCall[] = [];
    writeFileSync(join(dir, "script.json"), JSON.stringify(script));
    const path = join(dir, "opencode");
    const fake = join(import.meta.dir, "../testing/fake-acp.ts");
    writeFileSync(path, `#!/bin/sh\nexec '${process.execPath}' '${fake}' '${dir}' "$@"\n`, {
      mode: 0o755,
    });
    session = await opencode.open(
      {
        path,
        home: dir,
        cwd: dir,
        model: "fake-flash",
        effort: "low",
        resume,
        instructions: "You are Ada.",
        servers: [],
        env: {},
        signal: new AbortController().signal,
      },
      {
        emit: (e) => void events.push(e),
        decide: async (tool) => {
          decided.push(tool);
          return allow ? { allow, input: tool.input } : { allow, message: "no" };
        },
        log: () => {},
      },
    );
    return { session, events, decided };
  }

  test("settings for the whole computer keep OpenCode from running", () => {
    expect(() => refuseManaged([tmpdir()])).toThrow("whole computer");
    expect(() => refuseManaged([join(tmpdir(), "no-such-folder")])).not.toThrow();
  });

  test("a session on a computer with such settings does not start the CLI", async () => {
    MANAGED.push(tmpdir());
    try {
      await expect(open(true, {})).rejects.toThrow("whole computer");
      expect(existsSync(join(dir, "calls.jsonl"))).toBe(false);
    } finally {
      MANAGED.pop();
    }
  });
});
