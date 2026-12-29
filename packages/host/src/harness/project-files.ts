import { existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

/**
 * The first of `files` that applies to a session in `cwd`: looked for there and in every folder above it up to the repository's root,
 * as the CLIs do. Without a repository only `cwd` counts.
 */
export function projectFile(cwd: string, files: readonly string[]): string | undefined {
  const dirs = [resolve(cwd)];
  while (!existsSync(join(dirs.at(-1)!, ".git"))) {
    const up = dirname(dirs.at(-1)!);
    if (up === dirs.at(-1)) {
      dirs.length = 1;
      break;
    }
    dirs.push(up);
  }
  for (const dir of dirs) for (const f of files) if (existsSync(join(dir, f))) return join(dir, f);
  return undefined;
}
