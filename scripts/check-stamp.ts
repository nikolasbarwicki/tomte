// Remembers the files a green `bun run check` passed on, so the pre-push hook skips a check that already passed on the same files.
//   bun scripts/check-stamp.ts write   records the working tree as green (the last step of `check`)
//   bun scripts/check-stamp.ts         exits 0 when the working tree is the one last recorded, 1 otherwise
// The working tree is hashed as git would commit it with every change and untracked file added (ignored files are left out), in a
// throwaway index, so the real index and the stash are never touched.
import { copyFile, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

async function git(args: string[], env: Record<string, string> = {}): Promise<string> {
  const child = Bun.spawn(["git", ...args], {
    env: { ...process.env, ...env },
    stdout: "pipe",
    stderr: "inherit",
  });
  const out = await new Response(child.stdout).text();
  if ((await child.exited) !== 0) throw new Error(`git ${args.join(" ")} failed`);
  return out.trim();
}

async function workingTree(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "tomte-check-stamp-"));
  try {
    const index = join(dir, "index");
    await copyFile(await git(["rev-parse", "--git-path", "index"]), index).catch(() => {});
    const env = { GIT_INDEX_FILE: index };
    await git(["add", "--all"], env);
    return await git(["write-tree"], env);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

const stamp = await git(["rev-parse", "--git-path", "tomte-check-green"]);
const tree = await workingTree();
if (process.argv[2] === "write") {
  await writeFile(stamp, tree);
} else {
  const green = await readFile(stamp, "utf8").catch(() => "");
  if (green !== tree) process.exit(1);
  console.log(`check already passed on these files (tree ${tree.slice(0, 12)}); skipping it`);
}
