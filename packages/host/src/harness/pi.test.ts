import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { PI_GATE_ENV, PI_GATE_SOURCE } from "./pi-gate.ts";
import type { HarnessSession } from "./session.ts";

let dir: string;
let home: string;
let cwd: string;
let cli: string;
const open: HarnessSession[] = [];

beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), "pi-")));
  home = join(dir, "home");
  cwd = join(dir, "work");
  cli = join(dir, "pi");
  for (const d of [home, cwd]) mkdirSync(d);
  const fake = join(import.meta.dir, "..", "testing", "fake-pi.ts");
  writeFileSync(
    cli,
    `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(fake)} ${JSON.stringify(dir)} "$@"\n`,
  );
  chmodSync(cli, 0o755);
});

afterEach(() => {
  for (const s of open.splice(0)) s.close();
  rmSync(dir, { recursive: true, force: true });
});

describe("Pi's gate", () => {
  /** The gate alone, with `answer` standing for the host's answer to its dialog. */
  async function gate(answer: string | undefined, mcpJson = "") {
    const file = join(dir, "tomte-gate.ts");
    writeFileSync(file, PI_GATE_SOURCE);
    const handover = join(dir, "gate.json");
    writeFileSync(handover, JSON.stringify({ nonce: "n", servers: [], mcpJson }));
    process.env[PI_GATE_ENV] = handover;
    const factory = ((await import(file)) as { default: (api: unknown) => void }).default;
    let handler!: (event: unknown, ctx: unknown) => Promise<{ block: boolean } | undefined>;
    factory({ on: (_: string, h: typeof handler) => (handler = h), registerCommand: () => {} });
    return (input: Record<string, unknown>, toolName = "bash") =>
      handler({ toolName, input }, { cwd, ui: { input: async () => answer } });
  }

  test.each([undefined, "", "yes", "true", "null", "{}", '{"allow":"true"}', '{"allow":1}'])(
    "the answer %p runs nothing",
    async (answer) => {
      const call = await gate(answer);
      // A handler that throws blocks the call too.
      const outcome = await call({ command: "rm -rf /" }).catch(() => ({ block: true }));
      expect(outcome?.block).toBe(true);
      expect(process.env[PI_GATE_ENV]).toBeUndefined();
      expect(existsSync(join(dir, "gate.json"))).toBe(false);
    },
  );

  test("an allowed call runs with the input the host was asked about", async () => {
    const call = await gate('{"allow":true}');
    const input = { command: "ls", nested: [{ a: 1 }] };
    expect(await call(input)).toBeUndefined();
    expect(() => (input.command = "rm")).toThrow();
    expect(() => (input.nested[0]!.a = 2)).toThrow();
  });

  test("it does not load where Pi's mcp.json could replace a server", async () => {
    writeFileSync(join(dir, "mcp.json"), "{}");
    await expect(gate("", join(dir, "mcp.json"))).rejects.toThrow(/appeared/);
  });

  test("a file tool without a path it can read is blocked", async () => {
    const call = await gate('{"allow":true}');
    expect((await call({ path: 1 }, "read"))?.block).toBe(true);
    expect((await call({}, "write"))?.block).toBe(true);
  });
});
