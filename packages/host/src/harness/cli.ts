import { execFile, spawn, spawnSync, type ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import { delimiter, dirname, join } from "node:path";
import { promisify } from "node:util";

import type { SpawnOptions, SpawnedProcess } from "@anthropic-ai/claude-agent-sdk";

import type { HarnessInfo } from "./adapter.ts";
import { claude } from "./claude.ts";
import { cliRoot, installCli, managedBinary } from "./install.ts";

const isWin = process.platform === "win32";

export type ResolvedCli = {
  path: string;
  /** `managed`, `PATH`, or the name of the path variable, such as `CLAUDE_PATH`. */
  source: string;
  /** Set only when the resolved path is an npm .cmd wrapper we could not unwrap. */
  needsShell: boolean;
};

/** npm on Windows installs claude.cmd; the SDK spawns non-.js paths without a shell, which fails with EINVAL. */
function unwrapNpmShim(p: string): string | undefined {
  const pkg = join(dirname(p), "node_modules", "@anthropic-ai", "claude-code");
  for (const c of [join(pkg, "bin", "claude.exe"), join(pkg, "cli.js")])
    if (existsSync(c)) return c;
  return undefined;
}

function onPath(names: string[]): string | undefined {
  for (const dir of (loginShellPath() ?? "").split(delimiter)) {
    for (const n of names) {
      const p = join(dir, n);
      if (dir && existsSync(p)) return p;
    }
  }
  return undefined;
}

/**
 * Where a harness's CLI is: what its path variable names, else the managed copy, else the first on the login shell's `PATH`;
 * undefined while it is not installed. Looked up on every call, so an install made while the host runs is found. A path variable
 * that names no file means not found, except `CLAUDE_PATH`, which the other places then stand in for.
 */
export function resolveCli(
  dataRoot: string,
  harness: Pick<HarnessInfo, "id" | "cli"> = claude,
): ResolvedCli | undefined {
  const { binary, pathVar } = harness.cli;
  const isClaude = harness.id === "claude";
  const pick = (path: string | undefined, source: string): ResolvedCli | undefined => {
    if (!path || !existsSync(path)) return undefined;
    if (isWin && /\.(cmd|bat|ps1)$/i.test(path)) {
      const real = isClaude ? unwrapNpmShim(path) : undefined;
      return real ? { path: real, source, needsShell: false } : { path, source, needsShell: true };
    }
    return { path, source, needsShell: false };
  };
  const named = process.env[pathVar];
  if (named && !isClaude) return pick(named, pathVar);
  // Only Claude's npm wrapper can be run; the adapters start their CLI without a shell.
  const names = isWin ? [`${binary}.exe`, ...(isClaude ? [`${binary}.cmd`] : [])] : [binary];
  return (
    pick(named, pathVar) ??
    pick(managedBinary(cliRoot(dataRoot, harness.id)), "managed") ??
    pick(onPath(names), "PATH")
  );
}

/** Installs the managed Claude CLI: Anthropic's newest platform package from npm, checked against `dist.integrity`. */
export const installManagedCli = (dataRoot: string): Promise<string> =>
  installCli(claude.cli, cliRoot(dataRoot, "claude"));

/** Fallback only: run a .cmd wrapper through cmd.exe and kill the whole tree on kill(). */
export function cmdExeSpawner(opts: SpawnOptions): SpawnedProcess {
  const child: ChildProcess = spawn(
    "cmd.exe",
    ["/d", "/s", "/c", `"${[opts.command, ...opts.args].map((a) => `"${a}"`).join(" ")}"`],
    {
      cwd: opts.cwd,
      env: opts.env as NodeJS.ProcessEnv,
      stdio: ["pipe", "pipe", "inherit"],
      windowsVerbatimArguments: true,
    },
  );
  const killTree = () => {
    if (child.pid && child.exitCode === null)
      spawnSync("taskkill", ["/pid", String(child.pid), "/T", "/F"]);
    return true;
  };
  opts.signal?.addEventListener("abort", killTree);
  return Object.assign(child, { kill: killTree }) as unknown as SpawnedProcess;
}

const loginPaths = new Map<string, string | undefined>();

/**
 * PATH from the login shell when the host was not launched from a terminal (e.g. a GUI/launchd). The shell is interactive, so it runs the
 * owner's rc files, and the call blocks the event loop: it runs once per shell and process, since the answer cannot change while the host runs.
 */
export function loginShellPath(): string | undefined {
  if (process.stdin.isTTY || isWin) return process.env.PATH;
  const sh = process.env.SHELL ?? "/bin/zsh";
  if (!loginPaths.has(sh)) {
    const r = spawnSync(sh, ["-ilc", 'printf "%s" "$PATH"'], { encoding: "utf8", timeout: 5000 });
    loginPaths.set(sh, r.status === 0 && r.stdout ? r.stdout : process.env.PATH);
  }
  return loginPaths.get(sh);
}

/** `claude auth status` or `claude auth login` in the foreground with the caller's terminal, in `env`; resolves with its exit code. */
export function authCommand(
  cli: ResolvedCli,
  sub: "status" | "login",
  env: Record<string, string | undefined>,
): Promise<number> {
  return new Promise((res) => {
    const p = spawn(cli.path, ["auth", sub], {
      stdio: "inherit",
      shell: cli.needsShell,
      env: env as NodeJS.ProcessEnv,
    });
    p.on("exit", (c) => res(c ?? 1));
  });
}

const versions = new Map<string, string>();

/** What a CLI prints for `--version` in `env`, the host's when omitted; kept per path until `forgetCliVersions`. Null when it does not answer. */
export async function cliVersion(
  path: string,
  env: Record<string, string | undefined> = process.env,
): Promise<string | null> {
  const known = versions.get(path);
  if (known !== undefined) return known;
  const out = await promisify(execFile)(path, ["--version"], {
    timeout: 5000,
    env: env as NodeJS.ProcessEnv,
  }).then(
    (r) => r.stdout.trim().split("\n")[0] || null,
    () => null,
  );
  if (out !== null) versions.set(path, out);
  return out;
}

/** Asks again the next time, for a binary that may have been replaced. */
export const forgetCliVersions = () => versions.clear();
