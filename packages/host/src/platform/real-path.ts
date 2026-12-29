import { readlinkSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, parse, resolve, sep } from "node:path";

/** The file that opening the absolute `path` reaches once links are followed, also through a link to something that does not exist yet. Throws on a loop of links. */
export function realTarget(path: string, depth = 0): string {
  if (depth > 40) throw new Error(`too many symbolic links: ${path}`);
  try {
    return realpathSync(path);
  } catch {
    // It or a folder above it does not exist, or is a link to what does not.
  }
  const parent = dirname(path);
  if (parent === path) return path;
  const folder = realTarget(parent, depth + 1);
  let link: string;
  try {
    link = readlinkSync(path);
  } catch {
    return join(folder, basename(path));
  }
  return follow(folder, link, depth + 1);
}

/** Walks a part at a time, as the system does: `..` after a link leaves the folder the link leads to. */
function follow(from: string, path: string, depth: number): string {
  const { root } = parse(path);
  let at = root || from;
  for (const part of path.slice(root.length).split(sep)) {
    if (part === "" || part === ".") continue;
    at = part === ".." ? dirname(at) : realTarget(join(at, part), depth);
  }
  return at;
}

/** What `path`, relative to `cwd`, can reach. With `link/../x` that is two files: some CLIs drop `link/..` as text, others follow the link. */
export function realTargets(cwd: string, path: string): string[] {
  const asText = realTarget(resolve(cwd, path));
  return path.includes("..") ? [asText, follow(realTarget(cwd), path, 0)] : [asText];
}

/** `~` and `~/…` are the home directory, as the CLI's file tools read them; `~name` is somebody else's, which nothing allows. */
export function expandHome(path: string): string | undefined {
  if (path === "~") return homedir();
  if (path.startsWith("~/") || path.startsWith("~\\")) return join(homedir(), path.slice(2));
  return path.startsWith("~") ? undefined : path;
}
