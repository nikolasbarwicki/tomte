import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { userInfo } from "node:os";
import { basename, join, resolve } from "node:path";

import { z } from "zod";

import { expandHome } from "../platform/real-path.ts";
import { openAcpSession, probeAcp } from "./acp-session.ts";
import { acpMcpServers, type AcpProfile, type AcpToolCall } from "./acp.ts";
import { adapterEnv } from "./adapter-env.ts";
import type { HarnessAdapter, SessionSpec } from "./adapter.ts";
import { writeAtomic } from "./home.ts";
import { OPENCODE_PROVIDER_ENV, PROVIDER_ENV } from "./provider-env.ts";
import type { ToolCall } from "./session.ts";

const ToolInput = z
  .object({
    path: z.string().optional().catch(undefined),
    pattern: z.string().optional().catch(undefined),
    include: z.string().optional().catch(undefined),
    command: z.string().optional().catch(undefined),
    /** Absent when the command runs in the session's folder; `cwd` is then there and says so. */
    workdir: z.string().optional().catch(undefined),
    /** OpenCode takes it for `workdir` too. */
    cwd: z.string().optional().catch(undefined),
    background: z.boolean().optional().catch(undefined),
  })
  .loose()
  .catch({});

/**
 * A search input that can be read as it is. OpenCode unwraps and decodes an input sent as `{ value: "<JSON>" }` before it runs it, so
 * one with that wrapper, or without the fields the tool requires, may search somewhere its visible fields do not say.
 */
const Search = z.looseObject({
  pattern: z.string(),
  path: z.string().optional(),
  include: z.string().optional(),
  value: z.never().optional(),
});

/** Whether a glob can reach out of the folder it is searched in. */
const leaves = (glob: string) => /(^|[{,])[/\\~]|\.\.|:/.test(glob);

/** A path that names another machine or a URL (`gpu:~/x`, `file://…`), and not a Windows drive. */
const elsewhere = (path: string) => /^[^/\\]{2,}:/.test(path);

/**
 * OpenCode's tool calls under the names the host decides on, with the path as the model wrote it: `locations` has it wrong for `~`.
 * A search counts as a read of the folder it searches, unless its pattern leaves that folder. A command that runs in another folder or
 * in the background says so. Anything else keeps OpenCode's name and is asked about, except a `patch`: the rules judge it as one `Write`
 * of each file it names (`createToolRules`), and ask about one whose files cannot be told.
 */
export function opencodeTool(call: AcpToolCall, cwd: string): ToolCall {
  const input = ToolInput.parse(call.rawInput);
  const { path } = input;
  const own = { name: call.name ?? "tool", input };
  if (path !== undefined && elsewhere(path)) return own;
  switch (call.name) {
    case "shell": {
      const { command, background } = input;
      if (command === undefined) return own;
      const folder = input.workdir ?? input.cwd ?? cwd;
      const dir = resolve(cwd, expandHome(folder) ?? folder);
      const there = dir === resolve(cwd) ? "" : `cd ${JSON.stringify(dir)} || exit\n`;
      return {
        name: "Bash",
        input: { command: `${background ? "# in the background\n" : ""}${there}${command}` },
      };
    }
    case "read":
      if (path !== undefined) return { name: "Read", input: { file_path: path } };
      break;
    case "grep":
    case "glob": {
      if (!Search.safeParse(call.rawInput).success) break;
      const files = call.name === "glob" ? input.pattern : input.include;
      if (files === undefined || !leaves(files))
        return { name: "Read", input: { file_path: path ?? cwd } };
      break;
    }
    case "write":
    case "edit": {
      const { path: _, ...change } = input;
      // Last, as the model could send a `file_path` of its own.
      if (path !== undefined) return { name: "Write", input: { ...change, file_path: path } };
      break;
    }
    case "websearch":
      return { name: "WebSearch", input };
  }
  return own;
}

/** The tools a bot may use when the host allows it. Any other is off, so one that a new version adds is too. */
const ASKED = ["read", "edit", "glob", "grep", "shell", "websearch", "external_directory"];

/** OpenCode names an MCP tool `<server>_<tool>`, so this server's tools are called what Tomte calls them. */
const serverId = (name: string) => `mcp__${name}_`;
const DAY_MS = 24 * 60 * 60_000;

/** The last matching rule wins. The gateway decides an MCP call when it arrives, so OpenCode asks nothing about it. */
const config = (servers: SessionSpec["servers"], more: Record<string, unknown> = {}) =>
  JSON.stringify({
    update: "disable",
    share: "disabled",
    automations: false,
    // It would run Claude Code on the owner's Claude plan, which Anthropic does not let other apps offer.
    policies: [
      { action: "provider.use", resource: "claude-agent", effect: "deny" },
      // Asks whatever else allows the call: an approval saved in OpenCode's database, or rules of the session or its agent.
      ...ASKED.map((action) => ({
        action: "experimental.tool.auto",
        resource: `${action}:*`,
        effect: "deny",
      })),
    ],
    permissions: [
      { action: "*", resource: "*", effect: "deny" },
      ...ASKED.map((action) => ({ action, resource: "*", effect: "ask" })),
      ...servers.map((s) => ({ action: `${serverId(s.name)}_*`, resource: "*", effect: "allow" })),
    ],
    mcp: { timeout: { execution: DAY_MS } },
    ...more,
  });

/** For `sh`. */
const quoted = (s: string) => `'${s.replaceAll("'", `'\\''`)}'`;

const BILLING = [...PROVIDER_ENV, ...OPENCODE_PROVIDER_ENV];

const XDG = ["DATA", "CONFIG", "CACHE", "STATE"].map((kind) => `XDG_${kind}_HOME`);

const folders = (home: string): Record<string, string> =>
  Object.fromEntries(XDG.map((name) => [name, join(home, name.slice(4, -5).toLowerCase())]));

/**
 * The shell OpenCode runs commands with: the owner's, after giving back the folders that OpenCode itself had to be pointed away from
 * (`gh` and `git` keep their settings there) and removing its configuration. OpenCode tells the kind
 * of shell by the file's name.
 */
function shell(home: string): string | undefined {
  if (process.platform === "win32") return undefined;
  const own = process.env.SHELL ?? "";
  const real = /\/(bash|zsh)$/.test(own) ? own : "/bin/sh";
  const dir = join(home, "shell");
  mkdirSync(dir, { recursive: true });
  const file = join(dir, basename(real));
  const script = [
    "#!/bin/sh",
    "unset OPENCODE_CONFIG_CONTENT",
    ...XDG.map((name) => {
      const value = process.env[name];
      return value === undefined ? `unset ${name}` : `export ${name}=${quoted(value)}`;
    }),
    `exec ${quoted(real)} "$@"`,
    "",
  ].join("\n");
  // Every session runs its commands through this one, and a bot's shell can change it.
  if (contentOf(file) !== script) writeAtomic(file, script, 0o755);
  return file;
}

/** What an administrator set for this computer loads after Tomte's configuration, so it could allow what Tomte wants asked, or add plugins. */
export const MANAGED = [
  "/etc/opencode",
  "/Library/Application Support/opencode",
  "/Library/Managed Preferences/ai.opencode.managed.plist",
  `/Library/Managed Preferences/${userInfo().username}/ai.opencode.managed.plist`,
  join(process.env.ProgramData ?? "C:\\ProgramData", "opencode"),
];

export function refuseManaged(paths: string[] = MANAGED) {
  const found = paths.find((path) => existsSync(path));
  if (found)
    throw new Error(
      `OpenCode has settings for this whole computer in ${found}, which could switch Tomte's questions off, so Tomte does not run it`,
    );
}

function contentOf(file: string): string | undefined {
  try {
    return readFileSync(file, "utf8");
  } catch {
    return undefined;
  }
}

/** Plugins, rules and policies in `config` would apply to every session, and the bot's shell can write them. Sign-ins are kept elsewhere. */
function tidy(home: string) {
  refuseManaged();
  rmSync(join(home, "config"), { recursive: true, force: true });
  shell(home);
}

const VERSION = "2.7.0";

const profile: AcpProfile = {
  name: "OpenCode",
  onlyVersion: VERSION,
  effortOption: "effort",
  tidy,
  args: () => ["acp"],
  env: (home) => ({
    ...Object.fromEntries(
      Object.entries(adapterEnv(BILLING, {})).filter(([name]) => !name.startsWith("OPENCODE_")),
    ),
    ...folders(home),
    OPENCODE_DISABLE_PROJECT_CONFIG: "1",
    OPENCODE_DISABLE_CLAUDE_CODE: "1",
    // It would load what a bot writes to `config` at once, and its rules would win.
    OPENCODE_DISABLE_FILEWATCHER: "1",
    OPENCODE_CONFIG_CONTENT: config([]),
  }),
  askMode: "build",
  lateInput: true,
  // The first ones to start both create the database, and one of them fails.
  startsAlone: true,
  // `opencode acp` starts a server of its own, which outlives it when it is killed.
  ownsGroup: true,
  setup({ home, instructions, servers }) {
    const file = join(home, `instructions-${randomUUID()}.md`);
    writeFileSync(file, instructions, { mode: 0o600 });
    const sh = shell(home);
    return {
      env: {
        OPENCODE_CONFIG_CONTENT: config(servers, {
          instructions: [file],
          ...(sh !== undefined && { shell: sh }),
        }),
      },
      mcpServers: acpMcpServers(servers.map((s) => ({ ...s, name: serverId(s.name) }))),
      dispose: () => rmSync(file, { force: true }),
    };
  },
  canonicalTool: opencodeTool,
  // `/automation` and `/goal` would make OpenCode work on its own, also at the word of someone in a channel.
  promptText: (text) => (text.trimStart().startsWith("/") ? `\u200b${text.trimStart()}` : text),
};

/** OpenCode over ACP (`opencode acp`), on its free models or the providers the user connected to it for Tomte. */
export const opencode: HarnessAdapter & { id: "opencode" } = {
  id: "opencode",
  name: profile.name,
  vendor: "Anomaly",
  traits: {
    confinesShell: false,
    searchesWeb: true,
    reportsPlanLimits: false,
    mcpCallLimitMs: null,
    denial: "ends-turn",
  },
  cli: {
    binary: "opencode",
    pathVar: "OPENCODE_PATH",
    version: VERSION,
    source: {
      kind: "npm",
      package: ({ os, arch, musl }) => ({
        name: `@opencode/cli-${os === "win32" ? "windows" : os}-${arch}${musl ? "-musl" : ""}`,
        version: VERSION,
      }),
    },
  },
  // Without `--standalone` it leaves a server running in the background.
  loginArgs: ["auth", "login", "--standalone"],
  loginEnv(home) {
    tidy(home);
    return folders(home);
  },
  billingEnv: BILLING,
  notes: {
    billing:
      "Billed by the provider you connect to OpenCode. Its free models need no sign-in; read their privacy terms first.",
    terms:
      "Each provider's own terms apply. A Claude plan cannot be used here: Anthropic does not let other apps offer it.",
  },
  connect: "Install OpenCode. Its free models work at once.",
  providers: { hint: "It asks which provider to connect. Run it again for another." },
  probe: (o) => probeAcp(profile, o),
  open: (spec, host) => openAcpSession(profile, spec, host),
};
