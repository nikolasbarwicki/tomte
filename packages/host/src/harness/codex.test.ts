import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { looksSignedOut } from "./adapter.ts";
import { codex, shellScript } from "./codex.ts";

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

describe("a Codex sign-in", () => {
  test("is probed only after what would widen or redirect it left the private folder", async () => {
    const home = mkdtempSync(join(tmpdir(), "codex-test-"));
    try {
      const stale = ["config.toml", "environments.toml", "hooks.json", ".env", "AGENTS.md"];
      mkdirSync(join(home, "rules"));
      writeFileSync(join(home, "rules", "default.rules"), "allow");
      for (const f of [...stale, "auth.json"]) writeFileSync(join(home, f), "x");
      await codex.probe({ path: join(home, "codex"), home, log: () => {} });
      for (const f of [...stale, "rules"]) expect(existsSync(join(home, f))).toBe(false);
      expect(existsSync(join(home, "auth.json"))).toBe(true);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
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
});
