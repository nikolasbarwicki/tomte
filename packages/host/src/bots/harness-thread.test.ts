import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { HarnessSession, SessionHost } from "../harness/index.ts";
import { HarnessThread, type SessionOpening } from "./harness-thread.ts";

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "harness-thread-"));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

/** A thread on a harness whose session opens when `start` is called; `configured` is what the session was last set to. */
function thread(logFile?: string, projectFiles?: readonly string[]) {
  const starting = Promise.withResolvers<void>();
  const asked = Promise.withResolvers<void>();
  const state = {
    configured: {},
    closed: false,
    decide: undefined as SessionHost["decide"] | undefined,
  };
  const session = (o: SessionOpening): HarnessSession => {
    state.configured = { model: o.model, effort: o.effort };
    return {
      nativeId: "native",
      resumed: false,
      ended: false,
      prompt: async () => ({ end: "done", usage: null }),
      configure: async (c) => void (state.configured = c),
      contextUsage: async () => undefined,
      close: () => void (state.closed = true),
    };
  };
  const t = new HarnessThread({
    harness: {
      name: "Stub",
      traits: {
        confinesShell: false,
        searchesWeb: false,
        reportsPlanLimits: false,
        mcpCallLimitMs: null,
        denial: "continues",
      },
      takesIntegrations: true,
      projectFiles,
      ready: async () => {},
      open: async (o, host) => {
        state.decide = host.decide;
        const opened = session(o);
        asked.resolve();
        await starting.promise;
        return opened;
      },
      failed: (e) => e,
    },
    cwd: dir,
    model: "small",
    effort: "low",
    delegate: {
      askUser: async () => "",
      approve: async () => ({ allow: false, message: "no" }),
    },
    memory: { user: join(dir, "user.md"), bot: join(dir, "bot.md") },
    log: () => {},
    logFile,
  });
  return { t, state, asked: asked.promise, start: () => starting.resolve() };
}

test("a model and effort picked while the session opens apply to it", async () => {
  const { t, state, asked, start } = thread();
  const turn = t.send("hi");
  await asked;
  await t.setModel("large");
  await t.setEffort("high");
  start();
  await turn;
  expect(state.configured).toEqual({ model: "large", effort: "high" });
  t.close();
});

test("a session whose log cannot be written is closed", async () => {
  writeFileSync(join(dir, "file"), "");
  const { t, state, start } = thread(join(dir, "file", "log.jsonl"));
  start();
  await expect(t.send("hi")).rejects.toThrow();
  expect(state.closed).toBe(true);
  expect(t.isLive).toBe(false);
});

test("a write into a folder of the harness's project files asks, though it is in the workspace", async () => {
  const { t, state, start } = thread(undefined, [".stub/hooks.json"]);
  start();
  await t.send("hi");
  const write = (file_path: string) => state.decide?.({ name: "Write", input: { file_path } });
  expect(await write(".stub/notes.md")).toMatchObject({ allow: false });
  expect(await write("notes.md")).toMatchObject({ allow: true });
  t.close();
});
