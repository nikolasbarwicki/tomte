import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, realpathSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";

import { HarnessId } from "@tomte/contract/events";
import { z } from "zod";

import {
  botContext,
  botFilesPath,
  createBot,
  currentSession,
  getBot,
  hasSession,
  newSession,
  openClaudeThread,
  sessionsPath,
  touchBot,
  type HostDelegate,
} from "./bots/index.ts";
import { installManagedEngine } from "./browser/index.ts";
import { createDeviceAuth } from "./device-auth/index.ts";
import {
  HARNESSES,
  adoptClaudeConfigDir,
  authCommand,
  claudeConfigDir,
  cliRoot,
  createClaudeAccess,
  harnessEnv,
  installCli,
  installManagedCli,
  resolveCli,
  type ClaudeAccess,
  type ResolvedCli,
} from "./harness/index.ts";
import { openDb } from "./platform/db.ts";
import { openSecrets } from "./platform/file-secrets.ts";
import { hostCommand, parseStartupConfig } from "./platform/launch.ts";
import { ensureWorkspace } from "./platform/workspace.ts";

const { config, positionals } = parseStartupConfig();
adoptClaudeConfigDir(config);

const log = (l: string) => console.error(l);

const PackageVersion = z.object({ version: z.string() });

function sdkVersion(): string {
  const require = createRequire(import.meta.url);
  const entry = require.resolve("@anthropic-ai/claude-agent-sdk");
  return PackageVersion.parse(
    JSON.parse(readFileSync(join(dirname(entry), "package.json"), "utf8")),
  ).version;
}

/** Non-interactive host policy for this script: answers come from the host, never CLI stdin. */
function delegate(answer: string): HostDelegate {
  return {
    askUser: async (q) => {
      log(`[host] answering ask_user from host: ${JSON.stringify(answer)} (question: ${q})`);
      return answer;
    },
    approve: async (tool, input, reason) => {
      log(`[host] approval request: ${tool} (${reason}) -> allow`);
      return { allow: true, input };
    },
  };
}

function preflight(): { cli: ResolvedCli; claude: ClaudeAccess } {
  const cli = resolveCli(config.dataRoot);
  if (!cli) {
    log(
      `refusing to start: no claude binary resolved (CLAUDE_PATH, managed copy, PATH); set CLAUDE_PATH or run \`${hostCommand("install-cli", "--data-root", config.dataRoot)}\``,
    );
    process.exit(2);
  }
  return { cli, claude: createClaudeAccess(config, cli) };
}

function banner(cli: ResolvedCli, sessionId: string) {
  console.log(`sdk=@anthropic-ai/claude-agent-sdk@${sdkVersion()}`);
  console.log(`cli=${cli.path} (${cli.source})`);
  console.log(`session=${sessionId}`);
}

/** Acceptance bots keep their state in the throwaway workspace's own `.host/`, away from the real data root. */
const acceptanceRoot = (cwd: string) => join(cwd, ".host");
const testBot = (cwd: string, sessionId: string) => {
  const root = acceptanceRoot(cwd);
  return botContext(root, getBot(root, sessionId) ?? createBot(root, "acceptance", "", sessionId));
};

async function phaseCreate(cwd: string, sessionId: string) {
  const { cli, claude } = preflight();
  banner(cli, sessionId);
  const t = openClaudeThread({
    claude,
    cwd,
    ...testBot(cwd, sessionId),
    delegate: delegate("yes"),
    log,
  });
  const r = await t.send("create hello.txt containing hello");
  t.close();
  const file = join(botFilesPath(acceptanceRoot(cwd), sessionId), "hello.txt");
  if (!existsSync(file)) throw new Error("hello.txt was not created");
  console.log(
    `tools=${r.toolsUsed.join(",")} hello.txt=${JSON.stringify(readFileSync(file, "utf8"))}`,
  );
}

async function phaseResume(cwd: string, sessionId: string) {
  const { cli, claude } = preflight();
  banner(cli, sessionId);
  const t = openClaudeThread({
    claude,
    cwd,
    ...testBot(cwd, sessionId),
    resume: true,
    idleMs: 5 * 60_000,
    delegate: delegate("notes.txt"),
    log,
  });
  const r1 = await t.send("what file did you create?");
  console.log(`answer=${r1.text}`);
  if (!/hello\.txt/.test(r1.text)) throw new Error("resumed answer did not name hello.txt");

  await t.setModel("haiku");
  await t.setEffort("low");

  const r2 = await t.send(
    "Create one more text file. Before writing anything, you must ask the user for the filename with the ask_user tool, then create that file containing 'ok'.",
  );
  t.close();
  if (!r2.toolsUsed.includes("mcp__host__ask_user")) throw new Error("model did not call ask_user");
  if (!existsSync(join(botFilesPath(acceptanceRoot(cwd), sessionId), "notes.txt")))
    throw new Error("file named by the host answer was not created");
  console.log(`ask_user ok: tools=${r2.toolsUsed.join(",")}`);
}

function runPhase(phase: string, cwd: string, sessionId: string) {
  const r = spawnSync(
    process.execPath,
    [...process.execArgv, ...process.argv.slice(1, 2), phase, cwd, sessionId],
    { stdio: "inherit", env: { ...process.env, TOMTE_DATA_ROOT: config.dataRoot } },
  );
  if (r.status !== 0) {
    log(`phase ${phase} failed with exit ${r.status}`);
    process.exit(1);
  }
}

async function chat(botArg?: string) {
  const { cli, claude } = preflight();
  const cwd = ensureWorkspace(config.dataRoot);
  const bot = botArg ? getBot(config.dataRoot, botArg) : createBot(config.dataRoot, "CLI chat");
  if (!bot) throw new Error(`no bot ${botArg} in ${config.dataRoot}`);
  if (bot.harness !== "claude")
    throw new Error(
      `${bot.name} runs on ${bot.harness}; this command only chats with Claude Code bots`,
    );
  const rl = createInterface({ input: process.stdin, terminal: false });
  const lines: string[] = [];
  const waiters: ((l: string | null) => void)[] = [];
  let closed = false;
  rl.on("line", (l) => (waiters.length ? waiters.shift()!(l) : lines.push(l)));
  rl.on("close", () => {
    closed = true;
    for (const w of waiters.splice(0)) w(null);
  });
  const ask = (prompt: string): Promise<string | null> => {
    process.stdout.write(prompt);
    if (lines.length) return Promise.resolve(lines.shift()!);
    if (closed) return Promise.resolve(null);
    return new Promise((r) => waiters.push(r));
  };
  const ui: HostDelegate = {
    askUser: async (q) => (await ask(`\n[claude asks] ${q}\n> `)) ?? "(no answer)",
    approve: async (tool, input, reason) => {
      const a =
        (await ask(
          `\n[approve ${tool}? ${reason}] ${JSON.stringify(input).slice(0, 300)}\n(y/N) `,
        )) ?? "";
      return /^y/i.test(a) ? { allow: true, input } : { allow: false, message: "user declined" };
    },
  };
  const current = currentSession(bot);
  const resume =
    current !== undefined &&
    (await hasSession(cwd, sessionsPath(config.dataRoot, bot.id), current));
  const open = (resume: boolean) =>
    openClaudeThread({
      claude,
      cwd,
      ...botContext(config.dataRoot, bot),
      resume,
      idleMs: 10 * 60_000,
      delegate: ui,
      log: () => {},
    });
  let t = open(resume);
  banner(cli, t.sessionId);
  console.log(
    `bot=${bot.name}\ncwd=${cwd}\ncommands: /model <name>  /effort <low|medium|high|max>  /new  /quit`,
  );
  while (true) {
    const raw = await ask("\nyou> ");
    if (raw === null || raw.trim() === "/quit") break;
    const line = raw.trim();
    if (!line) continue;
    const [c, arg] = line.split(/\s+/, 2);
    try {
      if (c === "/model" && arg) await t.setModel(arg);
      else if (c === "/effort" && arg) await t.setEffort(arg);
      else if (c === "/new") {
        t.close("new session");
        newSession(config.dataRoot, bot);
        t = open(false);
        console.log(`new session started: ${t.sessionId}`);
      } else {
        touchBot(config.dataRoot, bot);
        process.stdout.write("claude> ");
        await t.send(line, (e) => {
          if (e.type === "delta") process.stdout.write(e.text);
          if (e.type === "tool") process.stdout.write(`\n  [tool ${e.name}]\n`);
        });
        process.stdout.write("\n");
      }
    } catch (e) {
      console.log(`\n[error] ${(e as Error).message}`);
    }
  }
  t.close();
  rl.close();
  console.log(`resume later with: bun packages/host/src/host.ts chat ${bot.id}`);
}
/** The harness a subcommand names, Claude when it names none; an unknown name ends the process. */
function namedHarness(name: string | undefined): HarnessId {
  const id = HarnessId.safeParse(name ?? "claude");
  if (id.success) return id.data;
  log(`error: unknown harness "${name}": expected one of ${HarnessId.options.join(", ")}`);
  process.exit(2);
}

async function installHarness(name: string | undefined) {
  const id = namedHarness(name);
  if (id === "claude") return console.log(`installed ${await installManagedCli(config.dataRoot)}`);
  const { cli, connect } = HARNESSES[id];
  if (!cli.source) {
    log(connect);
    process.exit(1);
  }
  console.log(
    `installed ${await installCli({ ...cli, source: cli.source }, cliRoot(config.dataRoot, id))}`,
  );
}

/** The Claude CLI's sign-in or its status, in the foreground. */
async function claudeAuth(sub: "status" | "login") {
  const { cli, claude } = preflight();
  const code = await authCommand(cli, sub, claude.spawnSpec().env);
  if (sub === "status" || code !== 0) process.exit(code);
  // A sign-in can land where the host's children do not look, such as a keyring that exists only in this terminal session.
  const { state } = await claude.recheck("host-command");
  if (state === "signed-out") {
    log(
      `error: the sign-in is not visible to the host: after login, \`auth status\` in ${claudeConfigDir(config)} reports signed out`,
    );
    process.exit(1);
  }
  if (state === "unknown")
    log(`warning: could not confirm the sign-in in ${claudeConfigDir(config)}`);
}

/** A harness's own sign-in with the caller's terminal, pointed at its private home (`loginEnv`); exits with its code. */
async function loginHarness(name: string | undefined, provider: string | undefined) {
  const id = namedHarness(name);
  if (id === "claude") return claudeAuth("login");
  const harness = HARNESSES[id];
  const example = harness.providers?.example;
  if (example && !provider)
    throw new Error(`name the provider to sign in to, such as \`login ${id} ${example}\``);
  const cli = resolveCli(config.dataRoot, harness);
  if (!cli) {
    log(
      harness.cli.source
        ? `${harness.name} is not installed; run \`${hostCommand("install-cli", id, "--data-root", config.dataRoot)}\``
        : harness.connect,
    );
    process.exit(1);
  }
  const child = spawnSync(
    cli.path,
    [...harness.loginArgs, ...(example && provider ? [provider] : [])],
    {
      stdio: "inherit",
      env: harnessEnv(config.dataRoot, harness),
    },
  );
  if (child.error) throw child.error;
  process.exit(child.status ?? 1);
}

const [cmd, a1, a2] = positionals;
try {
  switch (cmd) {
    case "create":
      if (!a1 || !a2) throw new Error("usage: create <cwd> <sessionId>");
      await phaseCreate(a1, a2);
      break;
    case "chat":
      await chat(a1);
      break;
    case "resume":
      if (!a1 || !a2) throw new Error("usage: resume <cwd> <sessionId>");
      await phaseResume(a1, a2);
      break;
    case "install-cli":
      await installHarness(a1);
      break;
    case "login":
      await loginHarness(a1, a2);
      break;
    case "install-browser":
      console.log(`installed ${await installManagedEngine(config.dataRoot, a1)}`);
      break;
    case "pair":
      // Database only: no data root lock, so it runs next to a running host.
      console.log(
        createDeviceAuth({
          db: await openDb(config.dataRoot, openSecrets(config)),
        }).createPairingCode(),
      );
      break;
    case "browser-smoke":
      await (await import("./browser/smoke.ts")).runBrowserSmoke(config);
      break;
    case "auth-status":
      await claudeAuth("status");
      break;
    case "auth-login":
      await claudeAuth("login");
      break;
    default: {
      preflight();
      const cwd = realpathSync(mkdtempSync(join(tmpdir(), "tomte-ws-")));
      const sessionId = randomUUID();
      log(`[host] workspace=${cwd}`);
      runPhase("create", cwd, sessionId); // process exits: the CLI goes with it
      runPhase("resume", cwd, sessionId);
      console.log("acceptance: ok");
    }
  }
  process.exit(0);
} catch (e) {
  log(`error: ${(e as Error).message}`);
  process.exit(1);
}
