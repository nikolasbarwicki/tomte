import { expect } from "bun:test";
import { mkdirSync, readdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { botFilesPath } from "../bots/index.ts";
import { journey } from "../testing/journey.ts";
import { uploadFile } from "../testing/upload-file.ts";

journey("uploads and downloads cannot leave the bot's files folder", async (start) => {
  const host = await start();
  const botId = host.createBot("Ada");
  await host.ok("/api/open", { botId });
  const files = botFilesPath(host.dataRoot, botId);
  const outside = join(host.root, "outside");
  mkdirSync(files, { recursive: true });
  mkdirSync(outside);
  writeFileSync(join(outside, "secret.txt"), "TOP-SECRET");
  symlinkSync(outside, join(files, "linked"));
  symlinkSync(join(outside, "secret.txt"), join(files, "alias.txt"));
  const download = (path: string) =>
    fetch(`${host.clientUrl}/api/files/download?path=${encodeURIComponent(path)}`, {
      headers: host.authHeaders,
    });

  expect((await uploadFile(host, "notes/a.txt", "hello")).status).toBe(200);
  const own = await download("notes/a.txt");
  expect([own.status, await own.text()]).toEqual([200, "hello"]);

  const memory = join(files, "..", "memory.md");
  writeFileSync(memory, "TOP-SECRET");
  for (const path of [
    "../memory.md",
    "notes/../../memory.md",
    join(outside, "secret.txt"),
    "linked/secret.txt",
    "alias.txt",
  ]) {
    const res = await download(path);
    expect([path, res.status]).toEqual([path, 404]);
    expect(await res.text()).not.toContain("TOP-SECRET");
  }

  for (const path of ["../memory.md", "notes/../../evil.txt", "/etc/evil.txt", "linked/evil.txt"])
    expect([path, (await uploadFile(host, path, "evil")).status]).toEqual([path, 400]);
  // A link in place of the file itself is not written through: the upload gets another name.
  expect(await (await uploadFile(host, "alias.txt", "new")).json()).toEqual({
    path: "alias 2.txt",
    renamedFrom: "alias.txt",
  });
  expect(readFileSync(memory, "utf8")).toBe("TOP-SECRET");
  expect(readdirSync(outside)).toEqual(["secret.txt"]);
  expect(readFileSync(join(outside, "secret.txt"), "utf8")).toBe("TOP-SECRET");
});
