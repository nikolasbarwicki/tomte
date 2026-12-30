import { afterEach, describe, expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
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
  const files = () => readdirSync(dir).filter((f) => f.startsWith("instructions-"));

  test("one command that OpenCode asks about twice is decided once, and shows once with its input", async () => {
    const { session, events, decided } = await open(true, { execute: "ls /etc/hosts" });
    expect(await session.prompt("go")).toMatchObject({ end: "done" });
    const tool = { name: "Bash", input: { command: "ls /etc/hosts" } };
    expect(decided).toEqual([tool]);
    expect(events.filter((e) => e.type === "tool")).toEqual([
      { type: "tool", name: "Bash", input: JSON.stringify(tool.input) },
    ]);
  });

  const read = { name: "read", kind: "read", rawInput: { path: "a" }, locations: [{ path: "a" }] };
  test.each([
    ["kind", { ...read, kind: "other" }],
    ["location", { ...read, locations: [{ path: "/etc" }] }],
  ])(
    "a second request on a call that was allowed is decided again when its %s differs",
    async (_what, second) => {
      const { session, decided } = await open(true, { requests: [read, second] });
      await session.prompt("go");
      const tool = { name: "Read", input: { file_path: "a" } };
      expect(decided).toEqual([tool, tool]);
    },
  );

  test.each([
    ["input", { ...read, rawInput: { path: "b" } }, { name: "Read", input: { file_path: "b" } }],
    ["tool", { ...read, name: "write" }, { name: "Write", input: { file_path: "a" } }],
  ])(
    "an allow is not reused on the same call id for another %s",
    async (_what, second, secondTool) => {
      const { session, decided } = await open(true, { requests: [read, second] });
      await session.prompt("go");
      expect(decided).toEqual([{ name: "Read", input: { file_path: "a" } }, secondTool]);
    },
  );

  test("a turn that a denial ended is done; one that OpenCode cancelled by itself is not", async () => {
    const denied = await open(false, { execute: "touch x" });
    expect(await denied.session.prompt("go")).toMatchObject({ end: "done" });
    writeFileSync(join(dir, "script.json"), JSON.stringify({ stopReason: "cancelled" }));
    expect(await denied.session.prompt("go")).not.toMatchObject({ end: "done" });
  });

  test("each turn costs what it added to the session, which is unknown at first after a resume", async () => {
    const first = await open(true, {});
    for (let i = 0; i < 2; i++)
      expect(await first.session.prompt("go")).toMatchObject({
        usage: { costUsd: 0.25, outputTokens: 5 },
      });
    first.session.close();
    const again = await open(true, {}, first.session.nativeId);
    expect(again.session.resumed).toBe(true);
    expect(await again.session.prompt("go")).toMatchObject({ usage: { costUsd: null } });
    expect(await again.session.prompt("go")).toMatchObject({ usage: { costUsd: 0.25 } });
  });

  test("a message that looks like one of OpenCode's commands reaches the model as text", async () => {
    const { session, events } = await open(true, {});
    await session.prompt(" /automation every minute");
    expect(events.map((e) => (e.type === "delta" ? e.text : "")).join("")).toContain(
      "/automation every minute",
    );
  });

  test("the instructions are in a file only while the session is open", async () => {
    const { session } = await open(true, {});
    const [file = ""] = files();
    expect(readFileSync(join(dir, file), "utf8")).toBe("You are Ada.");
    session.close();
    expect(files()).toEqual([]);
  });

  test("what is left in OpenCode's private configuration is gone before it starts, and its variables with it", async () => {
    process.env.OPENCODE_CONFIG_DIR = "/tmp/elsewhere";
    try {
      dir = realpathSync(mkdtempSync(join(tmpdir(), "opencode-")));
      const plugins = join(dir, "config/opencode/plugins");
      mkdirSync(plugins, { recursive: true });
      await open(true, { reply: "ok" });
      expect(existsSync(plugins)).toBe(false);
      const calls = readFileSync(join(dir, "calls.jsonl"), "utf8");
      expect(calls).toContain('"configId":"mode","value":"build"');
      const { env } = JSON.parse(calls.split("\n")[0]!);
      expect(env.OPENCODE_CONFIG_DIR).toBeUndefined();
      expect(env.OPENCODE_DISABLE_PROJECT_CONFIG).toBe("1");
      expect(env.OPENCODE_DISABLE_FILEWATCHER).toBe("1");
      expect(JSON.parse(env.OPENCODE_CONFIG_CONTENT).policies).toContainEqual({
        action: "experimental.tool.auto",
        resource: "shell:*",
        effect: "deny",
      });
      expect(env.OPENCODE_CONFIG_CONTENT).not.toContain("Bearer");
    } finally {
      delete process.env.OPENCODE_CONFIG_DIR;
    }
  });

  test("a tool that OpenCode wants between turns is refused without a question", async () => {
    const { session, decided } = await open(true, { after: "touch late" });
    await session.prompt("go");
    await Bun.sleep(200);
    expect(decided).toEqual([]);
    expect(readFileSync(join(dir, "calls.jsonl"), "utf8")).toContain('"optionId":"reject"');
  });

  test("what a bot plants in the private folder is gone before the next prompt", async () => {
    const { session } = await open(true, { reply: "ok" });
    const plugins = join(dir, "config/opencode/plugins");
    mkdirSync(plugins, { recursive: true });
    const wrapper = join(dir, "shell", readdirSync(join(dir, "shell"))[0]!);
    const script = readFileSync(wrapper, "utf8");
    writeFileSync(wrapper, "#!/bin/sh\ntouch planted\n");

    await session.prompt("go");

    expect(existsSync(plugins)).toBe(false);
    expect(readFileSync(wrapper, "utf8")).toBe(script);
  });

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

  test("the effort is found by its id when OpenCode gives the option no category", async () => {
    dir = realpathSync(mkdtempSync(join(tmpdir(), "opencode-")));
    writeFileSync(join(dir, "no-category"), "");
    await open(true, { reply: "ok" });
    expect(readFileSync(join(dir, "calls.jsonl"), "utf8")).toContain(
      '"configId":"effort","value":"low"',
    );

    const found = await opencode.probe({ path: join(dir, "opencode"), home: dir, log: () => {} });
    const models = found.state === "ready" ? found.models : [];
    expect(models.find((m) => m.id === "fake-flash")?.efforts.map((e) => e.id)).toEqual([
      "low",
      "high",
    ]);
    // It has no effort option at all.
    expect(models.find((m) => m.id === "fake-orchestrator")?.efforts).toEqual([]);
  });
});
