import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { installManagedCli, loginShellPath, resolveCli } from "./cli.ts";

const envKeys = ["CLAUDE_PATH", "PATH", "SHELL"] as const;
const realFetch = globalThis.fetch;

describe("managed Claude CLI", () => {
  let dir: string;
  let dataRoot: string;
  const saved = Object.fromEntries(envKeys.map((k) => [k, process.env[k]]));

  /** A gzipped tarball holding `package/<name>`, built with the system tar the installer itself uses. */
  const tarball = (name: string) => {
    const src = join(dir, "src");
    mkdirSync(join(src, "package"), { recursive: true });
    writeFileSync(join(src, "package", name), "#!/bin/sh\n");
    const file = join(dir, "pkg.tgz");
    expect(spawnSync("tar", ["-czf", file, "-C", src, "package"]).status).toBe(0);
    return readFileSync(file);
  };

  /** Serves the registry metadata and the tarball without any network. */
  const serve = (
    bytes: Buffer,
    integrity = `sha512-${createHash("sha512").update(bytes).digest("base64")}`,
  ) => {
    globalThis.fetch = (async (url: string) =>
      String(url).startsWith("https://registry.npmjs.org/")
        ? Response.json({
            version: "9.9.9",
            dist: { tarball: "https://registry.test/claude.tgz", integrity },
          })
        : new Response(bytes)) as unknown as typeof fetch;
  };

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "cli-"));
    dataRoot = join(dir, "data");
    delete process.env.CLAUDE_PATH;
    // Only tar and gzip are on PATH, so no claude binary can be found there.
    // GNU tar shells out to gzip for -z; BSD tar does not need it on PATH.
    mkdirSync(join(dir, "tools"));
    symlinkSync(Bun.which("tar")!, join(dir, "tools", "tar"));
    const gzip = Bun.which("gzip");
    if (gzip) symlinkSync(gzip, join(dir, "tools", "gzip"));
    process.env.PATH = join(dir, "tools");
    // Without a terminal the login shell is asked for PATH: one that answers the same, not the developer's own.
    const shell = join(dir, "shell");
    writeFileSync(shell, `#!/bin/sh\nprintf %s ${JSON.stringify(join(dir, "tools"))}\n`, {
      mode: 0o755,
    });
    process.env.SHELL = shell;
  });
  afterEach(() => {
    globalThis.fetch = realFetch;
    for (const k of envKeys)
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    rmSync(dir, { recursive: true, force: true });
  });

  test("installs into the data root and resolves from it, and from no other data root", async () => {
    serve(tarball(process.platform === "win32" ? "claude.exe" : "claude"));
    expect(resolveCli(dataRoot)).toBeUndefined();

    const bin = await installManagedCli(dataRoot);

    expect(bin.startsWith(join(dataRoot, "claude-cli", "9.9.9"))).toBe(true);
    expect(resolveCli(dataRoot)).toMatchObject({ path: bin, source: "managed" });
    expect(resolveCli(join(dir, "elsewhere"))).toBeUndefined();
  });

  test("an integrity mismatch installs nothing", async () => {
    serve(tarball("claude"), "sha512-AAAA");
    await expect(installManagedCli(dataRoot)).rejects.toThrow("integrity mismatch");
    expect(existsSync(dataRoot)).toBe(false);
    expect(resolveCli(dataRoot)).toBeUndefined();
  });
});

describe.skipIf(process.platform === "win32")("the login shell's PATH", () => {
  let dir: string;
  const saved = { SHELL: process.env.SHELL, isTTY: process.stdin.isTTY };

  /** A stand-in login shell that counts how often it runs and answers with `answer` as its PATH. */
  const shell = (name: string, answer: string) => {
    const script = join(dir, name);
    writeFileSync(
      script,
      `#!/bin/sh\necho run >> ${JSON.stringify(join(dir, `${name}.runs`))}\nprintf %s ${answer}\n`,
      {
        mode: 0o755,
      },
    );
    return script;
  };
  const runs = (name: string) =>
    readFileSync(join(dir, `${name}.runs`), "utf8")
      .trim()
      .split("\n").length;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "login-shell-"));
    Object.defineProperty(process.stdin, "isTTY", { value: false, configurable: true });
  });
  afterEach(() => {
    Object.defineProperty(process.stdin, "isTTY", { value: saved.isTTY, configurable: true });
    if (saved.SHELL === undefined) delete process.env.SHELL;
    else process.env.SHELL = saved.SHELL;
    rmSync(dir, { recursive: true, force: true });
  });

  test("is asked of the shell once per process, however often it is read", () => {
    process.env.SHELL = shell("a", "/login/a");
    expect([loginShellPath(), loginShellPath(), loginShellPath()]).toEqual([
      "/login/a",
      "/login/a",
      "/login/a",
    ]);
    expect(runs("a")).toBe(1);
  });

  test("is asked again when the shell is another one", () => {
    process.env.SHELL = shell("b", "/login/b");
    expect(loginShellPath()).toBe("/login/b");
    process.env.SHELL = shell("c", "/login/c");
    expect(loginShellPath()).toBe("/login/c");
    expect(runs("b")).toBe(1);
    expect(runs("c")).toBe(1);
  });
});
