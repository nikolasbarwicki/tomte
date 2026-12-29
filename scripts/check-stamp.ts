// Remembers the files a green `bun run check` passed on, so the pre-push hook skips a check that already passed on what is pushed.
//   bun scripts/check-stamp.ts begin   records the files `check` starts on (its first step)
//   bun scripts/check-stamp.ts write   marks them green, unless they changed while `check` ran (its last step)
//   bun scripts/check-stamp.ts push    reads git's pre-push lines on stdin; exits 0 when every pushed commit holds exactly the
//                                      green files, 1 otherwise (no stamp, a commit with other files, nothing but deletions)
// The working tree is hashed as git would commit it with every change and untracked file added (ignored files are left out), in a
// throwaway index, so the real index and the stash are never touched. That hash is the tree of a commit of those files, which is
// what `push` compares each pushed commit's tree with.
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

const read = (path: string) => readFile(path, "utf8").catch(() => "");
const green = await git(["rev-parse", "--git-path", "tomte-check-green"]);
const started = await git(["rev-parse", "--git-path", "tomte-check-started"]);
const DELETION = /^0+$/;

switch (process.argv[2]) {
  case "begin":
    await writeFile(started, await workingTree());
    break;
  case "write": {
    const tree = await workingTree();
    if ((await read(started)) === tree) await writeFile(green, tree);
    else console.error("check-stamp: files changed while check ran; not marking them green");
    await rm(started, { force: true });
    break;
  }
  case "push": {
    const stamp = await read(green);
    const pushed = (await Bun.stdin.text())
      .split("\n")
      .map((line) => line.split(" ")[1])
      .filter((sha): sha is string => sha !== undefined && !DELETION.test(sha));
    if (stamp === "" || pushed.length === 0) process.exit(1);
    for (const sha of pushed)
      if ((await git(["rev-parse", `${sha}^{tree}`])) !== stamp) process.exit(1);
    console.log(
      `check already passed on the pushed files (tree ${stamp.slice(0, 12)}); skipping it`,
    );
    break;
  }
  default:
    console.error("usage: bun scripts/check-stamp.ts begin|write|push");
    process.exit(2);
}
