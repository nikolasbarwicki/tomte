import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { JsonRpcChild } from "./json-rpc-child.ts";

/** A launcher, as npm installs one: it starts the program that answers, and passes no signal on to it. */
const LAUNCHER = `
const { spawn } = require("node:child_process");
spawn(process.execPath, [process.argv[2]], { stdio: "inherit" });
`;

const TEXT = "one\u2028two … three";

/** Answers `text` with `TEXT`, in pieces cut inside a character, and `pid` with its own; it ignores its stdin ending. */
const PROGRAM = `
const TEXT = ${JSON.stringify(TEXT)};
setInterval(() => {}, 1000);
require("node:readline").createInterface({ input: process.stdin }).on("line", (line) => {
  const m = JSON.parse(line);
  if (m.method === "pid") console.log(JSON.stringify({ id: m.id, result: process.pid }));
  if (m.method === "text") {
    const bytes = Buffer.from(JSON.stringify({ id: m.id, result: TEXT }) + "\\n");
    const cut = bytes.indexOf(0xe2) + 1;
    process.stdout.write(bytes.subarray(0, cut));
    setTimeout(() => process.stdout.write(bytes.subarray(cut)), 20);
  }
});
`;

/**
 * Stands for Codex's app server: it runs a tool command in a session of its own, outside its group, and ends it only when its stdin
 * ends. SIGTERM, which it does not handle, ends it at once.
 */
const HOUSEKEEPER = `
const { spawn } = require("node:child_process");
const tool = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { detached: true, stdio: "ignore" });
require("node:readline")
  .createInterface({ input: process.stdin })
  .on("line", (line) => console.log(JSON.stringify({ id: JSON.parse(line).id, result: tool.pid })))
  .on("close", () => {
    process.kill(-tool.pid, "SIGKILL");
    process.exit(0);
  });
`;

let dir: string;
const children: JsonRpcChild[] = [];
beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "json-rpc-child-"));
  writeFileSync(join(dir, "launcher.cjs"), LAUNCHER);
  writeFileSync(join(dir, "program.cjs"), PROGRAM);
  writeFileSync(join(dir, "housekeeper.cjs"), HOUSEKEEPER);
});
afterAll(async () => {
  await Promise.all(children.map((c) => c.close()));
  rmSync(dir, { recursive: true, force: true });
});

function start(args = ["launcher.cjs", "program.cjs"]) {
  const child = new JsonRpcChild(
    {
      name: "Agent",
      path: process.execPath,
      args: args.map((file) => join(dir, file)),
      env: process.env,
      cwd: dir,
      log: () => {},
      ownsGroup: true,
    },
    { notified: () => {}, asked: () => undefined },
  );
  children.push(child);
  return child;
}

const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

describe("a JSON-RPC child", () => {
  test("may send a line separator inside a string, and a character in two pieces", async () => {
    expect(await start().request("text", {})).toBe(TEXT);
  });

  test.skipIf(process.platform === "win32")(
    "behind a launcher ends together with it",
    async () => {
      const child = start();
      const pid = Number(await child.request("pid", {}));
      expect(alive(pid)).toBe(true);
      // The program ignores its stdin ending, so it takes the signal; `close` resolves only once the whole group is gone.
      await child.close();
      expect(alive(pid)).toBe(false);
    },
    10_000,
  );

  test.skipIf(process.platform === "win32")(
    "is given the time to end what runs outside its group",
    async () => {
      const child = start(["housekeeper.cjs"]);
      const tool = Number(await child.request("tool", {}));
      try {
        await child.close();
        for (let i = 0; i < 100 && alive(tool); i++) await Bun.sleep(20);
        expect(alive(tool)).toBe(false);
      } finally {
        if (alive(tool)) process.kill(tool, "SIGKILL");
      }
    },
  );

  // `left` is a process the CLI leaves behind, which keeps its stderr open. Its delays are real, as no fake clock reaches a process.
  const exits = (left: string) => {
    const child = new JsonRpcChild(
      {
        name: "Agent",
        path: "/bin/sh",
        args: ["-c", `(${left}) & exit 3`],
        env: process.env,
        cwd: dir,
        log: () => {},
      },
      { notified: () => {}, asked: () => undefined },
    );
    children.push(child);
    return child.request("text", {});
  };

  test.skipIf(process.platform === "win32")(
    "that exits is reported with words that arrive after its exit",
    async () => {
      await expect(exits("sleep 0.1; echo out of quota >&2")).rejects.toThrow(
        "Agent exited (3): out of quota",
      );
    },
  );

  test.skipIf(process.platform === "win32")(
    "that exits is reported although a process it left keeps its output open",
    async () => {
      const started = Date.now();
      await expect(exits("sleep 4")).rejects.toThrow("Agent exited (3)");
      expect(Date.now() - started).toBeLessThan(3000);
    },
  );
});
