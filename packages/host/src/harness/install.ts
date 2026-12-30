import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { chmod, mkdir, mkdtemp, readdir, rename, rm, writeFile } from "node:fs/promises";
import { isAbsolute, join, relative } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { promisify } from "node:util";

import type { HarnessId } from "@tomte/contract/events";
import { z } from "zod";

import { acquireDataRootLock, DataRootLocked } from "../platform/data-root-lock.ts";

/** What a release is built for. */
export interface CliPlatform {
  os: "darwin" | "linux" | "win32";
  arch: "x64" | "arm64";
  musl: boolean;
}

/** Where a CLI's release comes from and how its checksum is known. */
export type CliSource =
  | { kind: "npm"; package(platform: CliPlatform): { name: string; version: string } }
  | { kind: "github"; repo: string; tag: string; asset(platform: CliPlatform): string };

/** musl ships its loader as `/lib/ld-musl-<arch>.so.1`; glibc's lives in `/lib64` on x86_64, so absence of a glibc path proves nothing. */
export function isMusl(): boolean {
  return (
    process.platform === "linux" &&
    existsSync(`/lib/ld-musl-${process.arch === "arm64" ? "aarch64" : "x86_64"}.so.1`)
  );
}

function hostPlatform(): CliPlatform {
  return {
    os: process.platform === "win32" || process.platform === "darwin" ? process.platform : "linux",
    arch: process.arch === "arm64" ? "arm64" : "x64",
    musl: isMusl(),
  };
}

/** Where a harness's managed copy lives: Claude's in `claude-cli/` in the data root, any other in `harness/<id>/cli/`. */
export const cliRoot = (dataRoot: string, id: HarnessId) =>
  id === "claude" ? join(dataRoot, "claude-cli") : join(dataRoot, "harness", id, "cli");

/** The binary the last finished install of `root` points at. */
export function managedBinary(root: string): string | undefined {
  const marker = join(root, "current");
  if (!existsSync(marker)) return undefined;
  const p = readFileSync(marker, "utf8").trim();
  return existsSync(p) ? p : undefined;
}

/** The fields of an npm registry version document the install reads. */
const NpmVersion = z.object({
  version: z.string(),
  dist: z.object({ tarball: z.string(), integrity: z.string() }),
});

type Fetch = typeof fetch;

/** A release file whose checksum matched. */
interface Release {
  version: string;
  file: string;
  bytes: Buffer;
}

const DOWNLOAD_TIMEOUT_MS = 10 * 60_000;

async function get(fetcher: Fetch, url: string): Promise<Response> {
  const res = await fetcher(url, { signal: AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS) });
  if (!res.ok) throw new Error(`${url} answered ${res.status}`);
  return res;
}

const bytesOf = async (fetcher: Fetch, url: string) =>
  Buffer.from(await (await get(fetcher, url)).arrayBuffer());

async function download(
  source: CliSource,
  platform: CliPlatform,
  fetcher: Fetch,
): Promise<Release> {
  if (source.kind === "npm") {
    const wanted = source.package(platform);
    const meta = NpmVersion.parse(
      await (
        await get(fetcher, `https://registry.npmjs.org/${wanted.name}/${wanted.version}`)
      ).json(),
    );
    const expected = meta.dist.integrity.split(" ").find((h) => h.startsWith("sha512-"));
    if (!expected) throw new Error(`no SHA-512 published for ${wanted.name}@${meta.version}`);
    const bytes = await bytesOf(fetcher, meta.dist.tarball);
    if (`sha512-${createHash("sha512").update(bytes).digest("base64")}` !== expected)
      throw new Error(`integrity mismatch for ${wanted.name}@${meta.version}`);
    return { version: meta.version, file: "package.tgz", bytes };
  }
  const file = source.asset(platform);
  const base = `https://github.com/${source.repo}/releases/download/${source.tag}`;
  const sums = await (await get(fetcher, `${base}/SHA256SUMS`)).text();
  const expected = sums
    .split("\n")
    .map((line) => line.trim().split(/\s+/))
    .find(([, name]) => name?.replace(/^\*?(\.\/)?/, "") === file)?.[0];
  if (!expected) throw new Error(`SHA256SUMS of ${source.tag} has no entry for ${file}`);
  const bytes = await bytesOf(fetcher, `${base}/${file}`);
  if (createHash("sha256").update(bytes).digest("hex") !== expected.toLowerCase())
    throw new Error(`checksum mismatch for ${file}`);
  return { version: source.tag, file, bytes };
}

const run = promisify(execFile);
const ARCHIVE = /\.(tgz|tar\.gz|zip)$/i;

/** Unpacks `archive` into `dir`, after refusing any entry that names a place outside it. */
async function extract(archive: string, dir: string): Promise<void> {
  // GNU tar, the usual one on Linux, reads no zip.
  const unzip = process.platform === "linux" && archive.endsWith(".zip");
  const options = { maxBuffer: 64 * 1024 * 1024 };
  const { stdout } = unzip
    ? await run("unzip", ["-Z1", archive], options)
    : await run("tar", ["-tf", archive], options);
  const outside = stdout
    .split(/\r?\n/)
    .find((entry) => isAbsolute(entry) || entry.split(/[\\/]/).includes(".."));
  if (outside !== undefined) throw new Error(`the archive holds an entry outside it: ${outside}`);
  if (unzip) await run("unzip", ["-q", archive, "-d", dir], options);
  else await run("tar", ["-xf", archive, "-C", dir], options);
}

async function findFile(dir: string, name: string): Promise<string | undefined> {
  for (const e of await readdir(dir, { withFileTypes: true })) {
    const p = join(dir, e.name);
    if (e.isDirectory()) {
      const found = await findFile(p, name);
      if (found) return found;
    } else if (e.isFile() && e.name === name) return p;
  }
  return undefined;
}

const LOCK_WAIT_MS = 5 * 60_000;

/** Holds `root` against every other install of it, in this process or another, as the command line's beside the host's. */
async function lockRoot(root: string) {
  const deadline = Date.now() + LOCK_WAIT_MS;
  for (;;) {
    try {
      return acquireDataRootLock(root);
    } catch (e) {
      if (!(e instanceof DataRootLocked)) throw e;
      if (Date.now() >= deadline)
        throw new Error(`another install into ${root} has not ended`, { cause: e });
      await sleep(50);
    }
  }
}

/**
 * Downloads a release, checks it against its published checksum and makes it `root`'s managed copy; resolves with the binary.
 * Nothing a lookup would find is written unless the checksum matched and the release holds the binary: it is unpacked next to
 * its place, renamed into it, and only then named by the `current` marker.
 */
export async function installCli(
  cli: { binary: string; source: CliSource },
  root: string,
  o: { fetch?: Fetch | undefined; platform?: CliPlatform } = {},
): Promise<string> {
  const platform = o.platform ?? hostPlatform();
  const release = await download(cli.source, platform, o.fetch ?? fetch);
  const exe = platform.os === "win32" ? `${cli.binary}.exe` : cli.binary;
  // Also creates `root`.
  const lock = await lockRoot(root);
  try {
    return await place(root, exe, release);
  } finally {
    lock.release();
  }
}

/** Makes `release` the managed copy of `root`, which the caller holds. */
async function place(root: string, exe: string, release: Release): Promise<string> {
  // What an install that was killed left behind.
  for (const name of await readdir(root))
    if (name.startsWith(".tmp-")) await rm(join(root, name), { recursive: true, force: true });
  const tmp = await mkdtemp(join(root, ".tmp-"));
  try {
    const out = join(tmp, "out");
    await mkdir(out);
    if (ARCHIVE.test(release.file)) {
      const archive = join(tmp, release.file);
      await writeFile(archive, release.bytes);
      await extract(archive, out);
    } else await writeFile(join(out, exe), release.bytes);

    const found = await findFile(out, exe);
    if (!found) throw new Error(`no ${exe} inside ${release.file}`);
    await chmod(found, 0o755);

    const dest = join(root, release.version.replace(/[^\w.+-]/g, "_"));
    // A copy of the same version is moved aside, so the new one takes its place whole.
    await rename(dest, join(tmp, "old")).catch((e: NodeJS.ErrnoException) => {
      if (e.code !== "ENOENT") throw e;
    });
    await rename(out, dest).catch(async (e: Error) => {
      await rename(join(tmp, "old"), dest).catch(() => {});
      throw e;
    });
    const binary = join(dest, relative(out, found));
    await writeFile(join(tmp, "current"), binary);
    await rename(join(tmp, "current"), join(root, "current"));
    return binary;
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
}
