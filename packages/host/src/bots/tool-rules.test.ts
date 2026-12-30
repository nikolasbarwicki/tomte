import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { createToolRules, type HostDelegate } from "./session-kit.ts";

const asked: string[] = [];
const delegate: HostDelegate = {
  askUser: () => Promise.reject(new Error("not asked")),
  approve: async (name) => {
    asked.push(name);
    return { allow: false, message: "asked" };
  },
};

const decide = (name: string) =>
  createToolRules({ cwd: "/work", roots: ["/work"], delegate })({ name, input: {} });

test("a tool of a server that is not Tomte's is asked about, whatever its name and the settings say", async () => {
  const rules = createToolRules({
    cwd: "/work",
    roots: ["/work"],
    approveAll: true,
    allows: () => true,
    delegate,
  });
  asked.length = 0;
  for (const name of ["mcp__host__remember", "mcp__other__send\u202e"])
    expect(await rules({ name, input: {}, foreign: true })).toMatchObject({ allow: false });
  // Under a name of its own, which no Allow for a real tool covers, with what hides text made visible.
  expect(asked).toEqual([
    "mcp__host__remember (unknown server)",
    "mcp__other__send\\u202e (unknown server)",
  ]);
  asked.length = 0;
});

test("a skill's folder may be read without asking, but not written", async () => {
  const rules = createToolRules({
    cwd: "/work",
    roots: ["/work"],
    readable: () => ["/skills/triage"],
    delegate,
  });
  const at = (name: string, file_path: string) => rules({ name, input: { file_path } });
  expect(await at("Read", "/skills/triage/SKILL.md")).toMatchObject({ allow: true });
  expect(await at("Read", "/skills/triage/../other/SKILL.md")).toMatchObject({ allow: false });
  expect(await at("Write", "/skills/triage/SKILL.md")).toMatchObject({ allow: false });
  asked.length = 0;
});

test("a path is judged by the file it reaches: through a link, `~` or the workspace's own real folder", async () => {
  const dir = mkdtempSync(join(tmpdir(), "rules-"));
  try {
    const cwd = join(dir, "work");
    mkdirSync(join(cwd, "sub"), { recursive: true });
    symlinkSync(dir, join(cwd, "out"));
    symlinkSync(join(dir, "not-yet"), join(cwd, "dangling"));
    symlinkSync(join(cwd, "sub"), join(cwd, "in"));
    symlinkSync("loop", join(cwd, "loop"));
    mkdirSync(join(dir, "far", "deep"), { recursive: true });
    symlinkSync(join(dir, "far", "deep"), join(cwd, "deep"));
    symlinkSync("deep/../new", join(cwd, "climbs"));
    const rules = createToolRules({ cwd, roots: [cwd], delegate });
    const at = async (name: string, file_path: string) =>
      (await rules({ name, input: { file_path } })).allow;
    for (const path of [
      "out/x",
      "out/new/x",
      "dangling",
      "climbs",
      "deep/../new",
      "loop",
      "~/x",
      "~root/x",
    ])
      for (const name of ["Read", "Write"])
        expect([path, await at(name, path)]).toEqual([path, false]);
    for (const path of ["sub/x", "in/new", join(realpathSync(cwd), "sub")])
      expect([path, await at("Write", path)]).toEqual([path, true]);
    expect((await rules({ name: "Write", input: {} })).allow).toBe(false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
    asked.length = 0;
  }
});

test("a link into a folder the agent CLI runs things from asks too", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "rules-"));
  try {
    mkdirSync(join(cwd, ".agents"));
    symlinkSync(".agents", join(cwd, "notes"));
    const rules = createToolRules({ cwd, roots: [cwd], guarded: [".agents"], delegate });
    expect(await rules({ name: "Write", input: { file_path: "notes/hooks.json" } })).toMatchObject({
      allow: false,
    });
  } finally {
    rmSync(cwd, { recursive: true, force: true });
    asked.length = 0;
  }
});

test("a write into a folder the agent CLI runs things from asks, though it is in the workspace and writes are always allowed", async () => {
  const rules = createToolRules({
    cwd: "/work",
    roots: ["/work"],
    guarded: [".agents"],
    allows: () => true,
    delegate,
  });
  const write = (file_path: string) => rules({ name: "Write", input: { file_path } });
  for (const path of ["/work/.agents/hooks.json", "sub/.AGENTS/x/../hooks.json"])
    expect(await write(path)).toMatchObject({ allow: false });
  expect(await write("/work/agents/hooks.json")).toMatchObject({ allow: true });
  asked.length = 0;
});

describe("host servers", () => {
  test.each([
    "mcp__host__remember",
    "mcp__browser__browser_open",
    "mcp__bots__list_bots",
    "mcp__routines__list_routines",
  ])("%s runs without an approval card", async (name) => {
    expect(await decide(name)).toMatchObject({ allow: true });
    expect(asked).toEqual([]);
  });
});

describe("create_bot", () => {
  const TOOL = "mcp__bots__create_bot";
  const decideWith = (o: { approveAll?: boolean; allows?: boolean; attended?: boolean }) => {
    const answers: string[] = [];
    const rules = createToolRules({
      cwd: "/work",
      roots: ["/work"],
      approveAll: o.approveAll,
      allows: () => o.allows ?? false,
      delegate: {
        askUser: () => Promise.reject(new Error("not asked")),
        approve: async (name, _input, reason) => {
          answers.push(`${name}: ${reason}`);
          return { allow: false, message: "asked" };
        },
        ...(o.attended !== undefined && { attended: () => o.attended! }),
      },
    });
    return { answers, decide: () => rules({ name: TOOL, input: { name: "Invoices" } }) };
  };

  test("asks on every call, whatever the host's approval setting or an always-allow rule says", async () => {
    const { answers, decide } = decideWith({ approveAll: true, allows: true });
    expect(await decide()).toMatchObject({ allow: false, message: "asked" });
    expect(answers).toEqual([`${TOOL}: creates a bot`]);
  });

  test("is refused where nobody watches, with no approval asked", async () => {
    const { answers, decide } = decideWith({ attended: false });
    expect(await decide()).toMatchObject({
      allow: false,
      message: "scheduled runs cannot create bots; ask the user in chat",
    });
    expect(answers).toEqual([]);
  });
});

describe("a locked integration tool", () => {
  const LOCKED = "mcp__mail__send";
  const decideWith = (o: {
    decision: "allow" | "ask" | "deny";
    approveAll?: boolean;
    allows?: boolean;
    tool?: string;
  }) => {
    const answers: string[] = [];
    const rules = createToolRules({
      cwd: "/work",
      roots: ["/work"],
      approveAll: o.approveAll,
      allows: () => o.allows ?? false,
      integrations: {
        session: () => Promise.reject(new Error("not opened")),
        decide: () => o.decision,
        locked: (name) => name === LOCKED,
        prepareApproval: async (_name, input) => ({ input }),
        reconcile: () => {},
      },
      delegate: {
        askUser: () => Promise.reject(new Error("not asked")),
        approve: async (name, _input, reason) => {
          answers.push(`${name}: ${reason}`);
          return { allow: false, message: "asked" };
        },
      },
    });
    return {
      answers,
      decide: () => rules({ name: o.tool ?? LOCKED, input: { to: "ana@example.com" } }),
    };
  };

  test("asks though the host approves everything and the bot always allows it", async () => {
    const { answers, decide } = decideWith({ decision: "ask", approveAll: true, allows: true });
    expect(await decide()).toMatchObject({ allow: false, message: "asked" });
    expect(answers).toEqual([`${LOCKED}: integration tool`]);
  });

  test("that is switched off is denied without asking, whatever the bot always allows", async () => {
    const { answers, decide } = decideWith({ decision: "deny", approveAll: true, allows: true });
    expect(await decide()).toMatchObject({ allow: false });
    expect(answers).toEqual([]);
  });

  test("leaves an integration tool that is not locked to the bot's always-allow rule", async () => {
    const { answers, decide } = decideWith({
      decision: "ask",
      allows: true,
      tool: "mcp__mail__search",
    });
    expect(await decide()).toMatchObject({ allow: true });
    expect(answers).toEqual([]);
  });
});

describe("the rules of a front and of a background task", () => {
  const rulesOf = (o: Partial<Parameters<typeof createToolRules>[0]>) => {
    const rules = createToolRules({ cwd: "/work", roots: ["/work"], delegate, ...o });
    return async (name: string, input: Record<string, unknown> = {}, foreign?: boolean) =>
      (await rules({ name, input, ...(foreign && { foreign }) })).allow;
  };

  test("a session for the host's tools only is refused every other, with approvals off, and nobody is asked", async () => {
    const allowed = rulesOf({ own: "mcp__loop__", only: "Start a task.", approveAll: true });
    asked.length = 0;
    expect(await allowed("mcp__loop__start_task")).toBe(true);
    expect(await allowed("mcp__host__remember")).toBe(true);
    for (const name of ["Read", "Bash", "WebSearch", "mcp__github__search"])
      expect([name, await allowed(name, { file_path: "/work/a", command: "ls" })]).toEqual([
        name,
        false,
      ]);
    // Another server's tool that only bears the name.
    expect(await allowed("mcp__loop__start_task", {}, true)).toBe(false);
    expect(asked).toEqual([]);
  });

  test("a confined session's file tools stay in its folders, with approvals off too", async () => {
    const allowed = rulesOf({ confined: true, approveAll: true });
    asked.length = 0;
    for (const [name, input] of [
      ["Read", { file_path: "/work/a" }],
      ["Glob", { pattern: "**/*.csv" }],
      ["Glob", { pattern: "/work/*.csv" }],
      ["Bash", { command: "cat /etc/hosts" }],
    ] as const)
      expect([name, input, await allowed(name, input)]).toEqual([name, input, true]);
    for (const [name, input] of [
      ["Read", { file_path: "/etc/hosts" }],
      ["Write", { file_path: "../x" }],
      ["Grep", { pattern: "x", path: "/etc" }],
      ["Glob", { pattern: "/etc/*.conf" }],
      ["Glob", { pattern: "../*" }],
      ["Glob", { pattern: "a/../../*" }],
      ["Glob", { pattern: "*", path: "/etc" }],
    ] as const)
      expect([name, input, await allowed(name, input)]).toEqual([name, input, false]);
    expect(asked).toEqual([]);
  });

  test("a change to several files is judged as a write of each, so none leaves a task's folders", async () => {
    const rules = createToolRules({
      cwd: "/work",
      roots: ["/work"],
      confined: true,
      approveAll: true,
      delegate,
    });
    const patch = (...headers: string[]) =>
      rules({
        name: "patch",
        input: { patchText: ["*** Begin Patch", ...headers, "*** End Patch"].join("\n") },
      });
    asked.length = 0;
    expect(await patch("*** Add File: a.txt", "+x", "*** Delete File: sub/b")).toMatchObject({
      allow: true,
    });
    for (const headers of [
      ["*** Add File: a.txt", "+x", "*** Update File: /etc/hosts"],
      ["*** Update File: a.txt", "*** Move to: ../b"],
      ["*** Delete File: ~/x"],
    ])
      expect([headers, (await patch(...headers)).allow]).toEqual([headers, false]);
    const edit = (files: string[]) =>
      rules({ name: "multi_replace_file_content", input: {}, files });
    expect(await edit(["/work/a", "/work/b"])).toMatchObject({ allow: true });
    expect(await edit(["/work/a", "/etc/hosts"])).toMatchObject({ allow: false });
    expect(asked).toEqual([]);
  });

  test("a change to several files into a folder the agent CLI runs things from asks, whatever is always allowed", async () => {
    const rules = createToolRules({
      cwd: "/work",
      roots: ["/work"],
      guarded: [".agents"],
      allows: () => true,
      delegate,
    });
    asked.length = 0;
    const files = ["/work/a", "/work/.agents/hooks.json"];
    expect(await rules({ name: "edit_files", input: {}, files })).toMatchObject({ allow: false });
    expect(asked).toEqual(["Write"]);
    asked.length = 0;
  });

  test("a free tool runs without a question where others are asked about", async () => {
    const allowed = rulesOf({ free: ["WebSearch"] });
    asked.length = 0;
    expect(await allowed("WebSearch", { query: "x" })).toBe(true);
    expect(await allowed("mcp__loop__start_task")).toBe(false);
    expect(asked).toEqual(["mcp__loop__start_task"]);
    asked.length = 0;
  });
});

test("a session with rules of its own runs only its own and its free tools, and asks about nothing", async () => {
  const rules = createToolRules({
    cwd: "/work",
    roots: ["/work"],
    approveAll: true,
    only: "You research the web here.",
    own: "mcp__loop__",
    free: ["WebSearch"],
    delegate,
  });
  const refused = { allow: false as const, message: "You research the web here." };
  expect(await rules({ name: "WebSearch", input: {} })).toMatchObject({ allow: true });
  expect(await rules({ name: "mcp__loop__record_progress", input: {} })).toMatchObject({
    allow: true,
  });
  expect(await rules({ name: "Bash", input: { command: "ls" } })).toEqual(refused);
  expect(await rules({ name: "Write", input: { file_path: "a" } })).toEqual(refused);
  expect(await rules({ name: "WebSearch", input: {}, foreign: true })).toEqual(refused);
  expect(asked).toEqual([]);
});
