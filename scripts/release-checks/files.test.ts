// The two places where the host leaves files to a real `sh` or `tar`, and a mistake loses data or writes outside a folder.
import { afterEach, beforeEach, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { installCli, managedBinary } from "../../packages/host/src/harness/install.ts";
import { serviceUser } from "../../packages/host/src/update-helper/system.ts";

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "release-files-"));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

test("restoring the database replaces it and removes the write-ahead files", async () => {
  const db = join(dir, "tomte.db");
  writeFileSync(db, "new");
  writeFileSync(`${db}-wal`, "wal");
  writeFileSync(join(dir, "snap.db"), "old");
  await serviceUser([]).restoreDatabase(join(dir, "snap.db"), [db, `${db}-wal`, `${db}-shm`]);
  expect(readFileSync(db, "utf8")).toBe("old");
  expect(existsSync(`${db}-wal`)).toBe(false);
  expect(existsSync(`${db}.restore`)).toBe(false);
});

test("a missing snapshot leaves the database alone", async () => {
  const db = join(dir, "tomte.db");
  writeFileSync(db, "new");
  await expect(serviceUser([]).restoreDatabase(join(dir, "none.db"), [db])).rejects.toThrow();
  expect(readFileSync(db, "utf8")).toBe("new");
});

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

/** Installs a CLI from an npm registry that has only this archive. */
function install(archive: Buffer) {
  const integrity = `sha512-${createHash("sha512").update(archive).digest("base64")}`;
  const registry = async (url: string) =>
    url.endsWith(".tgz")
      ? new Response(new Uint8Array(archive))
      : Response.json({
          version: "1.0.0",
          dist: { tarball: "https://registry.test/p.tgz", integrity },
        });
  return installCli(
    {
      binary: "fake-cli",
      source: { kind: "npm", package: () => ({ name: "fake", version: "1.0.0" }) },
    },
    join(dir, "root"),
    { fetch: registry as unknown as typeof fetch },
  );
}

test("a CLI's archive is unpacked, and one with an entry that climbs out of its folder is refused", async () => {
  const cli = { "package/fake-cli": "#!/bin/sh\n" };
  await expect(install(tgz({ ...cli, "../../escaped": "x" }))).rejects.toThrow("outside");
  expect(existsSync(join(dir, "escaped"))).toBe(false);
  expect(managedBinary(join(dir, "root"))).toBeUndefined();

  const installed = await install(tgz(cli));
  expect(managedBinary(join(dir, "root"))).toBe(installed);
});
