import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { HarnessAdapter, HarnessProbe } from "./adapter.ts";
import { antigravity } from "./antigravity.ts";
import type { ClaudeAccess } from "./claude-access.ts";
import { createHarnessDirectory, type HarnessDirectory } from "./directory.ts";
import { cliRoot, installCli, managedBinary, type CliSource } from "./install.ts";
import { HARNESSES } from "./registry.ts";

const BINARY = "tomte-fake-cli";

/** A gzipped tar holding exactly `entries`, written by hand so that an entry can name any path. */
function tgz(entries: Record<string, string>): Buffer {
  const blocks: Buffer[] = [];
  for (const [name, body] of Object.entries(entries)) {
    const data = Buffer.from(body);
    const header = Buffer.alloc(512);
    header.write(name, 0);
    header.write("0000755\0", 100);
    header.write("0000000\0", 108);
    header.write("0000000\0", 116);
    header.write(`${data.length.toString(8).padStart(11, "0")}\0`, 124);
    header.write("00000000000\0", 136);
    header.fill(" ", 148, 156);
    header.write("0", 156);
    header.write("ustar\x0000", 257);
    const sum = header.reduce((a, b) => a + b, 0);
    header.write(`${sum.toString(8).padStart(6, "0")}\0 `, 148);
    blocks.push(header, data, Buffer.alloc((512 - (data.length % 512)) % 512));
  }
  return Buffer.from(Bun.gzipSync(Buffer.concat([...blocks, Buffer.alloc(1024)])));
}

const script = (version: string) => `#!/bin/sh\necho "fake-cli ${version}"\n`;
const sha256 = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");

const npm: CliSource = { kind: "npm", package: () => ({ name: "fake-pkg", version: "1.0.0" }) };
const github = (asset: string): CliSource => ({
  kind: "github",
  repo: "o/r",
  tag: "v1.0.0",
  asset: () => asset,
});

/** Serves each URL ending in a key with its value, without any network; anything else is a 404. */
const serving = (files: Record<string, Buffer | string | object>) =>
  (async (url: string) => {
    const hit = Object.entries(files).find(([suffix]) => url.endsWith(suffix))?.[1];
    if (hit === undefined) return new Response("no", { status: 404 });
    return typeof hit === "string" || Buffer.isBuffer(hit) ? new Response(hit) : Response.json(hit);
  }) as unknown as typeof fetch;

const npmRelease = (bytes: Buffer, signed = bytes, version = "1.0.0") =>
  serving({
    "fake-pkg/1.0.0": {
      version,
      dist: {
        tarball: "https://registry.test/p.tgz",
        integrity: `sha512-${createHash("sha512").update(signed).digest("base64")}`,
      },
    },
    "/p.tgz": bytes,
  });

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "install-"));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const good = () => tgz({ [`package/bin/${BINARY}`]: script("1.0.0") });

describe.skipIf(process.platform === "win32")("installing a release", () => {
  const install = (source: CliSource, fetch: typeof globalThis.fetch) =>
    installCli({ binary: BINARY, source }, join(dir, "root"), { fetch });
  /** No lookup finds anything, and no half-unpacked folder is left. */
  const expectNothing = () => {
    expect(managedBinary(join(dir, "root"))).toBeUndefined();
    expect(existsSync(join(dir, "root")) ? readdirSync(join(dir, "root")) : []).toEqual([]);
  };

  test("a tampered npm tarball is refused", async () => {
    const tampered = tgz({ [`package/bin/${BINARY}`]: script("6.6.6") });
    await expect(install(npm, npmRelease(tampered, good()))).rejects.toThrow("integrity mismatch");
    expectNothing();
  });

  test("a tampered GitHub asset and a missing checksum entry are refused", async () => {
    const bytes = tgz({ [BINARY]: script("2.0.0") });
    const release = (sums: string) => serving({ SHA256SUMS: sums, "/v1.0.0/cli.tgz": bytes });
    await expect(
      install(github("cli.tgz"), release(`${sha256(good())}  cli.tgz\n`)),
    ).rejects.toThrow("checksum mismatch");
    await expect(
      install(github("cli.tgz"), release(`${sha256(bytes)}  other.tgz\n`)),
    ).rejects.toThrow("no entry");
    expectNothing();
  });
});

describe.skipIf(process.platform === "win32")("an adapter's CLI in the directory", () => {
  const saved = { TOMTE_FAKE_CLI: process.env.TOMTE_FAKE_CLI, SHELL: process.env.SHELL };
  let answer: () => Promise<HarnessProbe>;
  let data: string;

  const ready: HarnessProbe = { state: "ready", defaultModel: "m", models: [] };
  const withModels: HarnessProbe = {
    ...ready,
    models: [{ id: "m", name: "M", efforts: [], defaultEffort: null }],
  };
  const fake = (source?: CliSource): HarnessAdapter & { id: "antigravity" } => ({
    ...antigravity,
    cli: {
      binary: BINARY,
      pathVar: "TOMTE_FAKE_CLI",
      version: "1.0.0",
      ...(source && { source }),
    },
    probe: () => answer(),
  });
  const directory = (source: CliSource | undefined, fetch?: typeof globalThis.fetch) =>
    createHarnessDirectory({
      claude: {} as ClaudeAccess,
      dataRoot: data,
      paths: undefined,
      log: () => {},
      harnesses: { ...HARNESSES, antigravity: fake(source) },
      ...(fetch && { fetch }),
    });
  /** The card once nothing is being checked or installed. */
  const settled = async (d: HarnessDirectory) => {
    for (;;) {
      const card = d.card("antigravity");
      if (!card.checking && card.install.state !== "installing") return card;
      await Bun.sleep(10);
    }
  };
  const place = (file: string, version: string) => {
    mkdirSync(join(file, ".."), { recursive: true });
    writeFileSync(file, script(version));
    chmodSync(file, 0o755);
    return file;
  };
  /** A login shell whose PATH is the folder `onPath`. */
  const loginShell = () => {
    const shell = place(join(dir, "shell"), "");
    writeFileSync(shell, `#!/bin/sh\nprintf %s ${JSON.stringify(join(dir, "onPath"))}\n`);
    process.env.SHELL = shell;
  };

  beforeEach(() => {
    data = join(dir, "data");
    delete process.env.TOMTE_FAKE_CLI;
    answer = async () => withModels;
    loginShell();
  });
  afterEach(() => {
    for (const [k, v] of Object.entries(saved))
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
  });

  test("says why an install failed until it is retried or the CLI is found", async () => {
    const d = directory(npm, npmRelease(good(), Buffer.from("other")));
    d.install("antigravity");
    const failed = await settled(d);
    expect(failed.install).toMatchObject({ state: "failed", canInstall: true });
    expect(failed.install.error).toContain("integrity mismatch");
    // What opening the page again, Refresh and "Check again" do.
    for (const which of ["unready", "all"] as const) {
      d.forget(which);
      expect(d.card("antigravity").install).toEqual(failed.install);
    }
    place(join(dir, "onPath", BINARY), "1.0.0");
    process.env.TOMTE_FAKE_CLI = join(dir, "onPath", BINARY);
    expect((await settled(d)).install).toMatchObject({ state: "installed", error: null });
    delete process.env.TOMTE_FAKE_CLI;
  });

  test("a failed install of another version stays beside the copy that works", async () => {
    const managed = place(
      join(cliRoot(join(dir, "data"), "antigravity"), "0.9.0", BINARY),
      "0.9.0",
    );
    writeFileSync(join(cliRoot(data, "antigravity"), "current"), managed);
    const d = directory(npm, npmRelease(good(), Buffer.from("other")));
    await settled(d);
    expect(d.install("antigravity")).toBe(true);
    await settled(d);
    d.forget("all");
    expect((await settled(d)).install).toMatchObject({ state: "failed" });
  });

  test("cannot be installed without a source", () => {
    const d = directory(undefined);
    expect(d.install("antigravity")).toBe(false);
    expect(d.card("antigravity").install.canInstall).toBe(false);
  });
});
