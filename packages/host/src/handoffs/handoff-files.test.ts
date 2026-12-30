import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

import { botFilesPath } from "../bots/index.ts";
import { startHandoffHost, parse, type HandoffHost } from "../testing/test-host.ts";

let host: HandoffHost;
beforeEach(async () => void (host = await startHandoffHost()));
afterEach(() => host.stop());

const BRIEF =
  "Goal: a report. Context: none. Constraints: none. Deliverable: a file. Done when: written.";

async function started() {
  const a = host.createBot("Alice");
  const b = host.createBot("Bob");
  const alice = await host.actAs(a);
  const bob = await host.actAs(b);
  const { handoff_id } = parse<{ handoff_id: string }>(
    await alice.call("hand_off", { to: b, title: "t", brief: BRIEF }),
  );
  const bobDir = botFilesPath(host.dataRoot, b);
  const aliceDir = botFilesPath(host.dataRoot, a);
  const put = (dir: string, name: string, text: string) => {
    mkdirSync(dirname(join(dir, name)), { recursive: true });
    writeFileSync(join(dir, name), text);
  };
  return { a, alice, bob, id: handoff_id, bobDir, aliceDir, put };
}

describe("files as handoff results", () => {
  test("a name escaping the files folder is refused, nothing is copied, and the handoff stays open", async () => {
    const { bob, id, bobDir, aliceDir, put } = await started();
    put(bobDir, "ok.md", "fine");
    const outside = join(host.dataRoot, "secret.txt");
    writeFileSync(outside, "secret");
    symlinkSync(outside, join(bobDir, "link.txt"));
    for (const bad of ["../secret.txt", outside, "link.txt"]) {
      const r = await bob.call("complete_handoff", {
        handoff_id: id,
        result: "done",
        files: ["ok.md", bad],
      });
      expect(r.isError).toBe(true);
      expect(existsSync(join(aliceDir, "handoffs", id))).toBe(false);
    }
    expect(
      (await bob.call("complete_handoff", { handoff_id: id, result: "done", files: ["ok.md"] }))
        .isError,
    ).toBe(false);
  });

  test("a missing file is refused and the handoff stays open", async () => {
    const { bob, id, aliceDir } = await started();
    const r = await bob.call("complete_handoff", {
      handoff_id: id,
      result: "done",
      files: ["nope.md"],
    });
    expect(r.isError).toBe(true);
    expect(r.text).toContain("nope.md");
    expect(existsSync(join(aliceDir, "handoffs", id))).toBe(false);
    expect((await bob.call("complete_handoff", { handoff_id: id, result: "done" })).isError).toBe(
      false,
    );
  });
});
