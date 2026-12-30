import { isAbsolute, relative, resolve, sep } from "node:path";

import { createSdkMcpServer, tool, type SDKUserMessage } from "@anthropic-ai/claude-agent-sdk";
import type { MemoryScope } from "@tomte/contract/events";
import { z } from "zod";

import { VERSION, type CallDecision, type ToolCall } from "../harness/index.ts";
import type { GoogleConfirmations, IntegrationsSource } from "../integrations/index.ts";
import { expandHome, realTarget, realTargets } from "../platform/real-path.ts";
import { firstChars, showInvisible } from "../platform/untrusted-text.ts";
import { ALWAYS_ASK_TOOLS } from "../waits/index.ts";
import { appendMemory, readMemory, writeMemory, type MemoryPaths } from "./memory.ts";

/** Decisions the host (its UI/user) owns. */
export interface HostDelegate {
  /** `eventId` is the external event the bot says the question is about; the host decides whether to believe it. */
  askUser(question: string, options?: string[], eventId?: string): Promise<string>;
  /** Bash, or file writes outside the thread's roots. With `once` no lasting rule is offered, because none would be read. */
  approve(
    toolName: string,
    input: Record<string, unknown>,
    reason: string,
    once?: boolean,
  ): Promise<CallDecision>;
  /** False while nobody watches the session (a scheduled run). Absent means someone does. */
  attended?(): boolean;
  /** Google's own approval requests for calls of its tools. Absent where they cannot be shown: such a call is then an error. */
  confirmations?: GoogleConfirmations;
}

const ASK_INSTRUCTIONS = [
  "You are embedded in a local host application.",
  "When you need a decision or information from the user, call the mcp__host__ask_user tool instead of guessing.",
  "When you ask because of an external event delivered to you (an <<<EXTERNAL_EVENT ... id=ID ...>>> message), pass that ID as event_id so the user's answer closes the event.",
].join("\n");

export const MEMORY_INSTRUCTIONS = [
  "## Memory",
  "Two memory files are loaded into this prompt whenever the session opens:",
  '- user memory (scope "user"): shared by every bot. Durable facts about the user: who they are, their background, environment, and general preferences that apply to any task.',
  '- bot memory (scope "bot"): only this bot. How this bot should operate: directions, workflow, rules, output format, tone, priorities and boundaries for its job.',
  'When the user tells you how to do your work (do/don\'t, always/never, format, process, style, which tools or sources to use), save it right away with mcp__host__remember scope "bot"; do not ask first. When they reveal a durable fact or general preference about themselves, save it with scope "user". If unsure whether a preference is general or specific to this bot\'s job, use "bot".',
  "Write each entry as one concise, self-contained line. Do not save one-off task details or anything already in memory. When a direction changes or contradicts an existing entry, call mcp__host__rewrite_memory with the complete corrected file for that scope instead of appending.",
  "Routines are their own single source of truth: never save a routine, its schedule, instruction or state to memory, and remove any memory entry that restates one (rewrite_memory). Read routines with mcp__routines__list_routines when you need them.",
  "When the owner asks how you operate or work, answer from all of it: your bot memory below (directions, rules, workflow), the user memory that shapes your work, and your routines (call mcp__routines__list_routines).",
  "Mention briefly what you saved.",
].join("\n");

/** The memory files as prompt sections, empty ones left out. */
export function memorySections(memory: MemoryPaths): string {
  const section = (title: string, path: string) => {
    const text = readMemory(path).trim();
    return text ? `\n\n# ${title}\n${text}` : "";
  };
  return (
    section("User memory (about the user)", memory.user) +
    section("Bot memory (how you operate)", memory.bot)
  );
}

/** What a session's system prompt is made of besides its own instructions. */
export interface PromptParts {
  leaseInstructions?: string | undefined;
  integrationInstructions?: string | undefined;
  skills?: string | undefined;
  persona?: string | undefined;
  memory: MemoryPaths;
  /** False when the bot's isolation disables its shell. */
  shell: boolean;
}

/**
 * What a bot session's system prompt gets appended, whatever its harness: how to ask the user and keep memory, what the leased
 * host servers and the integrations say about themselves, who the bot is, and the memory files as they are now.
 */
export function systemPromptAppend(o: PromptParts): string {
  return (
    `${ASK_INSTRUCTIONS}\n\n${MEMORY_INSTRUCTIONS}` +
    (o.leaseInstructions ? `\n\n${o.leaseInstructions}` : "") +
    (o.integrationInstructions ? `\n\n${o.integrationInstructions}` : "") +
    (o.skills ? `\n\n${o.skills}` : "") +
    (o.persona ? `\n\n${o.persona}` : "") +
    memorySections(o.memory)
  );
}

/** Push-based async iterable feeding messages into one live query. */
export class Inbox implements AsyncIterable<SDKUserMessage> {
  private queue: SDKUserMessage[] = [];
  private wake?: (() => void) | undefined;
  private done = false;
  push(m: SDKUserMessage) {
    this.queue.push(m);
    this.wake?.();
  }
  end() {
    this.done = true;
    this.wake?.();
  }
  async *[Symbol.asyncIterator]() {
    while (true) {
      while (this.queue.length) yield this.queue.shift()!;
      if (this.done) return;
      await new Promise<void>((r) => (this.wake = r));
      this.wake = undefined;
    }
  }
}

const READ_TOOLS = new Set(["Read", "Glob", "Grep", "LS", "NotebookRead"]);
const WRITE_TOOLS = new Set(["Edit", "Write", "MultiEdit", "NotebookEdit"]);

/** A header of OpenCode's patch format that names a file. Matched loosely: a line too many only adds a check. */
const PATCH_FILE = /^\s*\*\*\* (?:(?:Add|Update|Delete) File|Move to):(.*)$/gm;

/** The files a change to several touches; undefined for any other call, and for a patch that does not say which. */
function changedFiles({ name, input, files }: ToolCall): readonly string[] | undefined {
  if (files) return files;
  // OpenCode decodes a `value` wrapper and runs what is in it.
  if (name !== "patch" || typeof input.patchText !== "string" || "value" in input) return undefined;
  const paths = [...input.patchText.matchAll(PATCH_FILE)].map((m) => (m[1] ?? "").trim());
  // A path that names another machine or a URL is no file here.
  if (paths.length === 0 || paths.some((p) => !p || /^[^/\\]{2,}:/.test(p))) return undefined;
  return paths;
}

/** Whether a tool belongs to one of the host's own MCP servers rather than to an integration. */
export const isHostTool = (name: string) =>
  ["mcp__host__", "mcp__browser__", "mcp__bots__", "mcp__routines__"].some((p) =>
    name.startsWith(p),
  );

/** The directory part of a glob pattern that holds no wildcard, which is where the pattern starts looking. */
function globBase(pattern: string): string {
  const parts = pattern.split(/[\\/]/);
  const end = parts.findIndex((p) => /[*?[\]{}]/.test(p));
  return (
    parts.slice(0, end === -1 ? parts.length : end).join("/") ||
    (pattern.startsWith("/") ? "/" : ".")
  );
}

/** As macOS and Windows look a name up; the round trip also folds letters such as `ſ`. */
const foldCase = (name: string) => name.toUpperCase().toLowerCase();

/**
 * Tomte's permission rules for one session: host tools run freely, integration tools follow their setting, and files outside the
 * session's roots and shell commands need the user. A tool the owner always allows for the bot (`allows`) skips the question; a
 * tool switched off in Integrations is denied whatever `allows` says. A locked integration tool (`integrations.locked`) asks on
 * every call, whatever `allows` says. A tool in `ALWAYS_ASK_TOOLS` asks on every call, whatever
 * `allows` and `approveAll` say, and is refused outright where nobody watches (no approval is parked for a scheduled run). So does
 * a tool of an MCP server that is not Tomte's, whatever its name.
 */
export function createToolRules(o: {
  cwd: string;
  roots: string[];
  /** Folders the session may read, but not write, without asking. */
  readable?: (() => string[]) | undefined;
  /** Names of folders in which a write asks even inside the roots. */
  guarded?: string[] | undefined;
  /** The session's own tools, by the prefix of their names, which run freely like the host's. */
  own?: string | undefined;
  /** What a session that may use only the host's tools is told when it calls another. */
  only?: string | undefined;
  /** Tools that run without a question. */
  free?: readonly string[] | undefined;
  /** Refuses the file tools whatever is outside the roots instead of asking, also with approvals off. */
  confined?: boolean | undefined;
  integrations?: IntegrationsSource | undefined;
  approveAll?: boolean | undefined;
  allows?: ((tool: string) => boolean) | undefined;
  delegate: HostDelegate;
}): (call: ToolCall) => Promise<CallDecision> {
  const inside = (p: unknown, roots: string[], from = o.cwd): boolean => {
    if (typeof p !== "string") return false;
    try {
      // A link in the workspace can lead anywhere, and the CLIs follow it.
      const written = expandHome(p);
      if (written === undefined) return false;
      const real = roots.map((r) => realTarget(resolve(r)));
      return realTargets(from, written).every((target) =>
        real.some((root) => {
          const rel = relative(root, target);
          return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
        }),
      );
    } catch {
      return false;
    }
  };
  const ask: HostDelegate["approve"] = async (...call) => {
    const decision = await o.delegate.approve(...call);
    return decision.allow ? { ...decision, byOwner: true } : decision;
  };
  /** Whether a path goes through one of the guarded folders, in whatever case. */
  const guarded = (path: string) => {
    const folders = (o.guarded ?? []).map(foldCase);
    if (folders.length === 0) return false;
    const written = expandHome(path) ?? path;
    let targets: string[];
    try {
      targets = realTargets(o.cwd, written);
    } catch {
      return true;
    }
    return [resolve(o.cwd, written), ...targets].some((p) => {
      const parts = foldCase(p).split(sep);
      return folders.some((dir) => parts.includes(dir));
    });
  };
  /** Whether a file tool stays inside `roots`; a glob pattern names a place too, below the tool's `path` when it has one. */
  const within = (name: string, input: Record<string, unknown>, path: unknown, roots: string[]) => {
    if (path === undefined ? !READ_TOOLS.has(name) : !inside(path, roots)) return false;
    if (name !== "Glob" || typeof input.pattern !== "string") return true;
    const from = typeof path === "string" ? resolve(o.cwd, expandHome(path) ?? path) : o.cwd;
    return inside(globBase(input.pattern), roots, from);
  };
  const isOwn = (name: string) =>
    isHostTool(name) || (o.own !== undefined && name.startsWith(o.own));
  const decide = async ({ name, input, foreign }: ToolCall): Promise<CallDecision> => {
    if (ALWAYS_ASK_TOOLS.has(name)) {
      if (o.delegate.attended?.() === false)
        return {
          allow: false,
          message: "scheduled runs cannot create bots; ask the user in chat",
        };
      if (!foreign) return ask(name, input, "creates a bot");
    }
    if (o.only !== undefined && (foreign || !(isOwn(name) || o.free?.includes(name))))
      return { allow: false, message: o.only };
    // Asked about under a name of its own, so that neither a lasting rule nor an Allow for a real tool of that name covers it.
    if (foreign)
      return ask(
        `${showInvisible(firstChars(name, 200))} (unknown server)`,
        input,
        "tool of an MCP server Tomte does not know",
        true,
      );
    if (isOwn(name) || o.free?.includes(name)) return { allow: true, input };
    switch (o.integrations?.decide(name)) {
      case "allow":
        return { allow: true, input };
      case "deny":
        return { allow: false, message: "this tool is switched off in Integrations" };
      case "ask": {
        if (o.allows?.(name) && !o.integrations.locked(name)) return { allow: true, input };
        // What the owner approves is what runs: the delegates allow with the input they were given.
        const prepared = await o.integrations.prepareApproval(name, input);
        return "refused" in prepared
          ? { allow: false, message: prepared.refused }
          : ask(name, prepared.input, "integration tool");
      }
    }
    const path = input.file_path ?? input.notebook_path ?? input.path;
    const isRead = READ_TOOLS.has(name);
    const isFile = isRead || WRITE_TOOLS.has(name);
    const allowed =
      isFile &&
      (within(name, input, path, o.roots) ||
        (isRead && within(name, input, path, o.readable?.() ?? [])));
    const place = path ?? input.pattern;
    const shown = typeof place === "string" ? place : JSON.stringify(place);
    if (o.confined && isFile && !allowed)
      return {
        allow: false,
        message: `${shown} is outside the places you may work in. Use paths inside your working directory or your files folder.`,
      };
    if (o.approveAll) return { allow: true, input };
    if (WRITE_TOOLS.has(name) && typeof path === "string" && guarded(path))
      return ask(name, input, `write to a folder whose files the agent CLI runs: ${path}`, true);
    if (o.allows?.(name)) return { allow: true, input };
    if (isFile) {
      if (allowed) return { allow: true, input };
      return ask(name, input, `${isRead ? "read" : "write"} outside workspace: ${shown}`);
    }
    if (name === "Bash") return ask(name, input, "shell command");
    return ask(name, input, "tool requires approval");
  };
  return async (call) => {
    const files = call.foreign ? undefined : changedFiles(call);
    if (!files) return decide(call);
    // One `Write` of each, as Codex's changes are judged, so that the folders of a task and the guarded ones hold for all. After a
    // part that is parked the others are still asked about.
    let refused: CallDecision | undefined;
    for (const file_path of files) {
      const d = await decide({ name: "Write", input: { ...call.input, file_path } });
      if (d.allow) continue;
      if (!d.parked) return d;
      refused = d;
    }
    return refused ?? { allow: true, input: call.input };
  };
}

/** The in-process `host` MCP server: `ask_user` when `delegate` is given, `remember` and `rewrite_memory` when `memory` is. */
export function createHostMcpServer(o: {
  /** Absent for a session that must never block on the user. */
  delegate?: HostDelegate | undefined;
  memory?: MemoryPaths | undefined;
  onMemory?: ((scope: MemoryScope, text: string) => void) | undefined;
  log: (line: string) => void;
}) {
  const { delegate, memory, onMemory, log } = o;
  const scope = z
    .enum(["user", "bot"])
    .describe('"user": about the user, shared by all bots; "bot": how this bot should operate');
  const askUser = delegate
    ? [
        tool(
          "ask_user",
          "Ask the human user a question and wait for their answer. The user can always answer in free text; options adds up to 6 suggested answers they can pick with one click.",
          {
            question: z.string(),
            options: z
              .array(z.string().min(1))
              .max(6)
              .optional()
              .describe("Suggested answers, shown as buttons; a click answers with the label"),
            event_id: z
              .string()
              .optional()
              .describe(
                "The id of the external event this question is about, from its <<<EXTERNAL_EVENT>>> header; answering then closes that event",
              ),
          },
          async ({ question, options, event_id }) => {
            log(`[host] ask_user invoked in-process: ${JSON.stringify(question)}`);
            const answer = await delegate.askUser(question, options, event_id);
            return { content: [{ type: "text" as const, text: answer }] };
          },
        ),
      ]
    : [];
  const keep = memory
    ? [
        tool(
          "remember",
          "Append one line to user or bot memory.",
          { scope, line: z.string() },
          async ({ scope, line }) => {
            appendMemory(memory[scope], line);
            onMemory?.(scope, readMemory(memory[scope]));
            return { content: [{ type: "text" as const, text: `saved to ${scope} memory` }] };
          },
        ),
        tool(
          "rewrite_memory",
          "Replace the whole user or bot memory file, to revise or drop entries. Pass the complete new content, one entry per line.",
          { scope, text: z.string() },
          async ({ scope, text }) => {
            writeMemory(memory[scope], text);
            onMemory?.(scope, readMemory(memory[scope]));
            return { content: [{ type: "text" as const, text: `${scope} memory rewritten` }] };
          },
        ),
      ]
    : [];
  return createSdkMcpServer({ name: "host", version: VERSION, tools: [...askUser, ...keep] });
}
