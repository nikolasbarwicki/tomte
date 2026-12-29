import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { HARNESSES, type AdapterId } from "../harness/index.ts";
import {
  CONFORMANCE,
  FAKE_PAUSE_MS,
  type FakeTurn,
  type HarnessRig,
} from "./harness-conformance.ts";

/** The fake CLI of each adapter: its script, the picks its models allow, and how it is told what to do. */
const FAKES: Record<
  AdapterId,
  {
    script: string;
    /** What the CLI\'s documentation says bills an API key. */ billing: string[];
    picks: HarnessRig["picks"];
    fake: (dir: string) => NonNullable<HarnessRig["fake"]>;
  }
> = {
  antigravity: {
    script: "fake-acp.ts",
    billing: [
      "GEMINI_API_KEY",
      "GOOGLE_API_KEY",
      "GOOGLE_GENAI_USE_VERTEXAI",
      "GOOGLE_GEMINI_BASE_URL",
      "AGY_ADC_AUTH",
    ],
    picks: [
      { model: "fake-flash", effort: "low" },
      { model: "fake-pro", effort: "xhigh" },
    ],
    fake: (dir) => ({
      next: (turn: FakeTurn) =>
        writeFileSync(
          join(dir, "script.json"),
          JSON.stringify({
            once: true,
            ...("say" in turn && { reply: turn.say, pauseMs: FAKE_PAUSE_MS }),
            ...("run" in turn && { before: "Sure.", shell: turn.run }),
            ...("call" in turn && {
              mcp: {
                server: "notes",
                tool: turn.call,
                args: turn.args,
                ...(turn.asks === false && { asks: false }),
              },
              reply: "Done.",
            }),
            ...("crash" in turn && { crash: turn.crash }),
          }),
        ),
      ranWith() {
        const [last = ""] = readdirSync(join(dir, "sessions"))
          .map((f) => join(dir, "sessions", f))
          .sort((a, b) => statSync(b).mtimeMs - statSync(a).mtimeMs);
        return JSON.parse(readFileSync(last, "utf8")) as { model: string; effort: string };
      },
    }),
  },
};

// The checks put a shell script in front of the CLI.
describe.skipIf(process.platform === "win32").each(Object.keys(FAKES) as AdapterId[])(
  "%s conforms",
  (id) => {
    let dir: string;
    let rig: HarnessRig;
    beforeAll(() => {
      dir = mkdtempSync(join(tmpdir(), "conformance-"));
      const { script, picks, fake } = FAKES[id];
      const state = join(dir, "state");
      const home = join(dir, "home");
      for (const d of [state, home]) mkdirSync(d);
      const path = join(dir, HARNESSES[id].cli.binary);
      writeFileSync(
        path,
        `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(join(import.meta.dir, script))} ${JSON.stringify(state)} "$@"\n`,
      );
      chmodSync(path, 0o755);
      rig = { adapter: HARNESSES[id], path, home, picks, fake: fake(state) };
    });
    afterAll(() => rmSync(dir, { recursive: true, force: true }));

    for (const check of CONFORMANCE)
      test(check.name, async () => {
        await check.run(rig);
      });

    test("the variables that would bill an API key are the ones known for it", () => {
      expect(HARNESSES[id].billingEnv.slice().sort()).toEqual(FAKES[id].billing.slice().sort());
    });
  },
);
