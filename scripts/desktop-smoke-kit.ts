// Shared by the packaged-desktop smokes (smoke-desktop.ts, smoke-desktop-profiles.ts): check/log helpers, process
// bookkeeping, the temp root that holds a run's data root, user-data folder, secrets key and fake Claude CLI, and the
// launcher that starts the packaged app on it under the isolation rules in the DESK brief (file secrets backend, mock
// keychain, fake CLAUDE_PATH, no default folders).
import { randomBytes } from "node:crypto";
import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";

import { _electron, type ElectronApplication, type Page } from "playwright-core";

import { LOCAL_HOST_QUESTION_ENV } from "../packages/desktop/src/local-policy.ts";
import { UPDATES_ENV } from "../packages/desktop/src/updates.ts";
import { HARNESSES } from "../packages/host/src/harness/registry.ts";
import {
  outsideLineage,
  type ProcessRow,
  processes,
  processesUnder,
  refusal,
} from "./process-guard.ts";

export const ROOT = join(import.meta.dir, "..");
export const FAKE_CLAUDE = join(ROOT, "packages/host/src/testing/fake-claude.ts");
export const EVIDENCE_DIR = join(ROOT, ".scratch");
const DEFAULT_APP = join(
  ROOT,
  `dist/desktop/Tomte-${process.platform}-${process.arch}/${process.arch === "arm64" ? "mac-arm64" : "mac"}/Tomte.app`,
);

/** The variables that name a harness's CLI: a developer's would hand a smoke a real, signed-in one. */
const PATH_VARS = new Set<string>(Object.values(HARNESSES).map((h) => h.cli.pathVar));

export const CLIENT_URL = /^http:\/\/127\.0\.0\.1:\d+\//;
export const FIRST_LAUNCH_TIMEOUT_MS = 240_000;
export const LAUNCH_TIMEOUT_MS = 60_000;

export const fail = (message: string): never => {
  throw new Error(`smoke failed: ${message}`);
};
export const check = (ok: boolean, message: string) => {
  if (!ok) fail(message);
  console.log(`  ok: ${message}`);
};
export const info = (message: string) => console.log(`  ${message}`);
export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export async function until<T>(
  what: string,
  timeoutMs: number,
  probe: () => T | undefined | false | Promise<T | undefined | false>,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const found = await probe();
    if (found) return found;
    if (Date.now() > deadline) return fail(`timed out waiting for ${what}`);
    await sleep(100);
  }
}

export const alive = (pid: number) => processes().some((p) => p.pid === pid);

/** Every process whose command line names the temp root, the packaged app (so its helpers and its host), or the fake CLI. Never this script or the `bun run` that started it, whose command lines may name the app. */
export function leftovers(needles: string[]): ProcessRow[] {
  return outsideLineage(processes(), process.pid).filter(
    (p) => !p.command.startsWith("ps ") && needles.some((n) => p.command.includes(n)),
  );
}

export function describeProcess(p: ProcessRow): string {
  return `pid ${p.pid} ppid ${p.ppid} tty ${p.tty}  ${p.command.replace(/\s+--(?:inspect|remote-debugging-port)\S*/g, "").slice(0, 110)}`;
}

/** The files under `dir` as `path size mtimeMs` rows, two levels deep, or `[]` when it does not exist. */
export function listing(dir: string, depth = 2): string[] {
  if (!existsSync(dir)) return [];
  const rows: string[] = [];
  const walk = (d: string, level: number) => {
    for (const e of readdirSync(d, { withFileTypes: true })) {
      const p = join(d, e.name);
      const s = statSync(p, { throwIfNoEntry: false });
      if (!s) continue;
      rows.push(`${p} ${s.size} ${Math.round(s.mtimeMs)}`);
      if (e.isDirectory() && level < depth) walk(p, level + 1);
    }
  };
  walk(dir, 1);
  return rows.sort();
}

/** Everything under ~/Library, three levels deep, whose name mentions tomte: where a default user-data folder, cache, preferences file or saved state would be. */
export function libraryTraces(): string[] {
  const library = join(homedir(), "Library");
  const out = Bun.spawnSync(
    ["find", library, "-maxdepth", "3", "-iname", "*tomte*", "-not", "-path", "*/Containers/*"],
    { stderr: "ignore" },
  ).stdout.toString();
  return out
    .split("\n")
    .filter(Boolean)
    .map((p) => `${p} ${Math.round(statSync(p).mtimeMs)}`)
    .sort();
}

export const defaultFolders = [
  join(homedir(), "Library/Application Support/tomte"),
  join(homedir(), "Library/Application Support/Tomte Desktop"),
];

export interface Launched {
  app: ElectronApplication;
  page: Page;
  pid: number;
  clientUrl: string;
}

/** The tray as the app's main process holds it: the real `Tray` object's tooltip and menu items, and the window. */
interface DesktopHook {
  supervisor: { state(): { status: string } };
  tray: {
    snapshot(): {
      tooltip: string;
      items: { label?: string; type?: string; enabled?: boolean; checked?: boolean }[];
    };
  };
  background: { visible(): boolean };
}
type MainModule = { mainModule: { exports: { desktop: DesktopHook } } };

export const trayView = (l: Launched) =>
  l.app.evaluate(({ app, BrowserWindow }) => {
    const d = (process as unknown as MainModule).mainModule.exports.desktop;
    const snap = d.tray.snapshot();
    return {
      status: d.supervisor.state().status,
      tooltip: snap.tooltip,
      items: snap.items.map((i) => ({
        label: i.label ?? "",
        enabled: i.enabled ?? true,
        checked: i.checked ?? false,
      })),
      visible: d.background.visible(),
      dock: app.dock?.isVisible() ?? false,
      windows: BrowserWindow.getAllWindows().length,
    };
  });

/** Calls the `click` handler of the tray menu item with this label: the function the real menu item runs. */
export const clickTray = (l: Launched, label: string) =>
  l.app.evaluate((_electron, label) => {
    const d = (process as unknown as MainModule).mainModule.exports.desktop;
    const item = d.tray.snapshot().items.find((i) => i.label === label) as
      | { click?: () => void }
      | undefined;
    if (!item?.click) throw new Error(`no tray item "${label}" with a click handler`);
    item.click();
  }, label);

/** A fresh temp root with its isolation files, and the functions that launch and inspect the packaged app on it. */
export interface SmokeRun {
  appBundle: string;
  root: string;
  /** Substrings that identify every process of this run in `ps`. */
  needles: string[];
  dataRoot: string;
  userData: string;
  keyFile: string;
  /** The launches' `$HOME`: the engine's Chrome download, sockets and session state go here, never into the real home. */
  homeDir: string;
  /** Where the app records Start at login instead of asking the OS (`TOMTE_DESKTOP_LOGIN_ITEM_FILE`). */
  loginItemFile: string;
  /** The desktop settings file the app writes in its user-data folder. */
  settingsFile: string;
  fakeStateDir: string;
  fakeCli: string;
  /** Every app started by `launch`, so the `finally` block can close them. */
  launched: ElectronApplication[];
  launchEnv: (extra: Record<string, string>) => Record<string, string>;
  launch: (
    env: Record<string, string>,
    timeoutMs: number,
    extraArgs?: string[],
  ) => Promise<Launched>;
  devices: (page: Page) => Promise<{
    status: number;
    body: { id: string; name: string; current: boolean }[];
  }>;
  hostOf: (mainPid: number) => ProcessRow | undefined;
  gone: (pid: number, what: string, timeoutMs?: number) => Promise<number>;
  /** Waits until no process of the run remains, except those in `ignorePids` (a fixture the script itself keeps running). */
  nothingRemains: (label: string, ignorePids?: number[]) => Promise<void>;
  hostLog: () => string;
  quit: (l: Launched) => Promise<void>;
  /** SIGKILLs the processes of the run that are still there and that this run saw appear (never one that was already running or that it did not see) and returns them. */
  sweep: () => ProcessRow[];
  /** Deletes the temp root and the temp home. */
  cleanup: () => Promise<void>;
}

/** Creates the temp root (data root, user-data directory, 0600 file-secrets key, fake Claude CLI wrapper) and the launcher for the packaged app at `appArg` (default: this machine's package output). */
export async function createSmokeRun(
  appArg: string | undefined,
  rootPrefix: string,
): Promise<SmokeRun> {
  if (process.platform !== "darwin") fail("only the macOS package is smoke-tested here");
  const appBundle = resolve(appArg ?? DEFAULT_APP);
  const executable = join(appBundle, "Contents/MacOS/Tomte");
  if (!existsSync(executable))
    fail(`no packaged app at ${appBundle}; run \`bun run package:desktop\``);
  // The `finally` of every smoke kills what is left under the bundle path, so a copy somebody is using must never be there.
  const rows = outsideLineage(processes(), process.pid);
  const running = [...new Set([appBundle, realpathSync(appBundle)])].flatMap((b) =>
    processesUnder(b, rows),
  );
  if (running.length > 0) fail(refusal("smoke-test", appBundle, running));

  const root = await mkdtemp(join(tmpdir(), rootPrefix));
  // The engine's socket paths must stay under 104 bytes, so the home is short and apart from the root.
  const homeDir = await mkdtemp("/tmp/tomte-desktop-home-");
  const needles = [root, realpathSync(root), homeDir, realpathSync(homeDir), appBundle];
  const dataRoot = join(root, "data");
  const userData = join(root, "user-data");
  const keyFile = join(root, "secrets.key");
  const loginItemFile = join(root, "login-item.json");
  const settingsFile = join(userData, "settings.json");
  const fakeStateDir = join(root, "fake-claude");
  await mkdir(fakeStateDir, { recursive: true });
  await writeFile(keyFile, randomBytes(32), { mode: 0o600 });
  await chmod(keyFile, 0o600);
  const fakeCli = join(root, "claude-wrapper");
  await writeFile(
    fakeCli,
    `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(FAKE_CLAUDE)} ${JSON.stringify(fakeStateDir)} "$@"\n`,
  );
  await chmod(fakeCli, 0o755);
  const launched: ElectronApplication[] = [];
  // Every pid of the run that was ever seen; `sweep` kills only those.
  const seen = new Set<number>();
  const sampler = setInterval(() => {
    for (const p of leftovers(needles)) seen.add(p.pid);
  }, 200);
  sampler.unref();

  /** The environment of a launch: this process's, minus any tomte or Claude setting of the developer's. */
  function launchEnv(extra: Record<string, string>): Record<string, string> {
    const base = Object.fromEntries(
      Object.entries(process.env).filter(
        (e): e is [string, string] =>
          e[1] !== undefined &&
          !e[0].startsWith("TOMTE_") &&
          !e[0].startsWith("ELECTRON_") &&
          !PATH_VARS.has(e[0]) &&
          e[0] !== "CLAUDE_CONFIG_DIR",
      ),
    );
    return {
      ...base,
      HOME: homeDir,
      TOMTE_DATA_ROOT: dataRoot,
      TOMTE_SECRETS: "file",
      TOMTE_SECRETS_KEY_FILE: keyFile,
      TOMTE_DESKTOP_LOGIN_ITEM_FILE: loginItemFile,
      // No smoke asks an update feed for anything; a launch that wants the check on says so through `extra`.
      [UPDATES_ENV]: "off",
      // No smoke opens the one-time "keep this Mac's bots running" dialog; the one that exercises the question replaces it in the main process.
      [LOCAL_HOST_QUESTION_ENV]: "off",
      ...extra,
    };
  }

  async function launch(
    env: Record<string, string>,
    timeoutMs: number,
    extraArgs: string[] = [],
  ): Promise<Launched> {
    const app = await _electron.launch({
      executablePath: executable,
      args: ["--use-mock-keychain", `--user-data-dir=${userData}`, ...extraArgs],
      env: launchEnv(env),
      timeout: LAUNCH_TIMEOUT_MS,
    });
    launched.push(app);
    // Not `firstWindow()`: when the saved host is down the app also opens the Connections window at once, and Playwright may list it first.
    const page = await until("the main window to show a host's UI", timeoutMs, () =>
      app.windows().find((w) => CLIENT_URL.test(w.url())),
    ).catch((error: unknown) => {
      const urls = app.windows().map((w) => w.url().slice(0, 120));
      info(`windows when it gave up: ${JSON.stringify(urls)}`);
      for (const name of ["desktop.log", "host.log"]) {
        const file = join(userData, "logs", name);
        if (existsSync(file))
          info(`${name} tail:\n${readFileSync(file, "utf8").split("\n").slice(-25).join("\n")}`);
      }
      throw error;
    });
    return {
      app,
      page,
      pid: app.process().pid ?? fail("no pid"),
      clientUrl: new URL(page.url()).origin + "/",
    };
  }

  const devices: SmokeRun["devices"] = (page) =>
    page.evaluate(async () => {
      const r = await fetch("/api/devices/list", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: "{}",
      });
      return {
        status: r.status,
        body: (await r.json()) as { id: string; name: string; current: boolean }[],
      };
    });

  const hostOf = (mainPid: number) =>
    processes().find(
      (p) => p.ppid === mainPid && p.command.includes("Contents/Resources/tomte-host"),
    );

  /** Waits for the process to be gone and returns how long it took. */
  async function gone(pid: number, what: string, timeoutMs = 30_000): Promise<number> {
    const started = Date.now();
    await until(`${what} to exit`, timeoutMs, () => !alive(pid));
    return Date.now() - started;
  }

  async function nothingRemains(label: string, ignorePids: number[] = []): Promise<void> {
    await until(
      `no process from ${label} to remain`,
      30_000,
      () => leftovers(needles).filter((p) => !ignorePids.includes(p.pid)).length === 0,
    );
    check(
      true,
      `ps shows no process from ${label} (temp root, packaged app, host, Claude CLI, engine, Chrome, Electron helpers)`,
    );
  }

  function hostLog(): string {
    return readFileSync(join(userData, "logs/host.log"), "utf8");
  }

  /** Quits through `app.quit()` and waits for the Electron process to end with exit code 0. */
  async function quit(l: Launched): Promise<void> {
    const proc = l.app.process();
    const exit = new Promise<number | null>((res) => proc.once("exit", (code) => res(code)));
    await l.app.evaluate(({ app }) => app.quit()).catch(() => {});
    const code = await Promise.race([exit, sleep(60_000).then(() => "timeout" as const)]);
    check(code === 0, `app.quit() ended the app with exit code ${code}`);
  }

  function sweep(): ProcessRow[] {
    const stray = leftovers(needles).filter((p) => seen.has(p.pid));
    for (const p of stray) {
      try {
        process.kill(p.pid, "SIGKILL");
      } catch {
        // Already gone.
      }
    }
    return stray;
  }

  return {
    appBundle,
    root,
    needles,
    dataRoot,
    userData,
    keyFile,
    homeDir,
    loginItemFile,
    settingsFile,
    fakeStateDir,
    fakeCli,
    launched,
    launchEnv,
    launch,
    devices,
    hostOf,
    gone,
    nothingRemains,
    hostLog,
    quit,
    sweep,
    async cleanup() {
      clearInterval(sampler);
      await rm(root, { recursive: true, force: true });
      await rm(homeDir, { recursive: true, force: true });
      info(`removed ${root} and ${homeDir}`);
    },
  };
}
