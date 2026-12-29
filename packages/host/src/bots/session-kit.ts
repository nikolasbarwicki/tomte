import { isAbsolute, relative, resolve } from "node:path";

import {
  createSdkMcpServer,
  tool,
  type CanUseTool,
  type PermissionResult,
  type SDKUserMessage,
} from "@anthropic-ai/claude-agent-sdk";
import type { MemoryScope } from "@tomte/contract/events";
import { z } from "zod";

import { VERSION } from "../harness/index.ts";
import type { GoogleConfirmations, IntegrationsSource } from "../integrations/index.ts";
import { ALWAYS_ASK_TOOLS } from "../waits/index.ts";
import { appendMemory, readMemory, writeMemory, type MemoryPaths } from "./memory.ts";

/** Decisions the host (its UI/user) owns. */
export interface HostDelegate {
  /**
   * `eventId` is the external event the bot says the question is about; the host decides whether to believe it. `toolUseId` is
   * the tool use that asked, when the CLI says which, so a session running several agents can tell who is asking. Once `parked`
   * aborts the call returns at once: the question stays open and its answer reaches the bot as a message.
   */
  askUser(
    question: string,
    options?: string[],
    eventId?: string,
    toolUseId?: string,
    parked?: AbortSignal,
  ): Promise<string>;
  /** Bash, or file writes outside the thread's roots. */
  approve(
    toolName: string,
    input: Record<string, unknown>,
    reason: string,
  ): Promise<PermissionResult>;
  /** False while nobody watches the session (a scheduled run). Absent means someone does. */
  attended?(): boolean;
  /** Google's own approval requests for calls of its tools. Absent where they cannot be shown: such a call is then an error. */
  confirmations?: GoogleConfirmations;
}

/** The CLI passes the id of the tool use that called an in-process MCP tool in the call's metadata. */
export function toolUseIdOf(extra: unknown): string | undefined {
  const id = (extra as { _meta?: Record<string, unknown> } | undefined)?._meta?.[
    "claudecode/toolUseId"
  ];
  return typeof id === "string" ? id : undefined;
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

/**
 * What a bot session's system prompt gets appended, whatever its harness: how to ask the user and keep memory, what the leased
 * host servers and the integrations say about themselves, who the bot is, and the memory files as they are now.
 */
export function systemPromptAppend(o: {
  leaseInstructions?: string | undefined;
  integrationInstructions?: string | undefined;
  persona?: string | undefined;
  memory: MemoryPaths;
}): string {
  return (
    `${ASK_INSTRUCTIONS}\n\n${MEMORY_INSTRUCTIONS}` +
    (o.leaseInstructions ? `\n\n${o.leaseInstructions}` : "") +
    (o.integrationInstructions ? `\n\n${o.integrationInstructions}` : "") +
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

/**
 * Tomte's permission rules for one session: host tools run freely, integration tools follow their setting, and files outside the
 * session's roots and shell commands need the user. A tool the owner always allows for the bot (`allows`) skips the question; a
 * tool switched off in Integrations is denied whatever `allows` says. A locked integration tool (`integrations.locked`) asks on
 * every call, whatever `allows` says. A tool in `ALWAYS_ASK_TOOLS` asks on every call, whatever
 * `allows` and `approveAll` say, and is refused outright where nobody watches (no approval is parked for a scheduled run).
 */
export function createCanUseTool(o: {
  cwd: string;
  roots: string[];
  integrations?: IntegrationsSource | undefined;
  approveAll?: boolean | undefined;
  allows?: ((tool: string) => boolean) | undefined;
  delegate: HostDelegate;
}): CanUseTool {
  const inRoots = (p: unknown): boolean => {
    if (typeof p !== "string") return false;
    const abs = resolve(o.cwd, p);
    return o.roots.some((r) => {
      const rel = relative(r, abs);
      return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
    });
  };
  return async (name, input) => {
    if (ALWAYS_ASK_TOOLS.has(name)) {
      if (o.delegate.attended?.() === false)
        return {
          behavior: "deny",
          message: "scheduled runs cannot create bots; ask the user in chat",
        };
      return o.delegate.approve(name, input, "creates a bot");
    }
    if (
      name.startsWith("mcp__host__") ||
      name.startsWith("mcp__browser__") ||
      name.startsWith("mcp__bots__") ||
      name.startsWith("mcp__routines__")
    )
      return { behavior: "allow", updatedInput: input };
    switch (o.integrations?.decide(name)) {
      case "allow":
        return { behavior: "allow", updatedInput: input };
      case "deny":
        return { behavior: "deny", message: "this tool is switched off in Integrations" };
      case "ask": {
        if (o.allows?.(name) && !o.integrations.locked(name))
          return { behavior: "allow", updatedInput: input };
        // What the owner approves is what runs: the delegates allow with the input they were given.
        const prepared = await o.integrations.prepareApproval(name, input);
        return "refused" in prepared
          ? { behavior: "deny", message: prepared.refused }
          : o.delegate.approve(name, prepared.input, "integration tool");
      }
    }
    if (o.approveAll || o.allows?.(name)) return { behavior: "allow", updatedInput: input };
    const path = input.file_path ?? input.notebook_path ?? input.path;
    if (READ_TOOLS.has(name) || WRITE_TOOLS.has(name)) {
      if (path === undefined || inRoots(path)) return { behavior: "allow", updatedInput: input };
      const shown = typeof path === "string" ? path : JSON.stringify(path);
      if (READ_TOOLS.has(name))
        return o.delegate.approve(name, input, `read outside workspace: ${shown}`);
      return o.delegate.approve(name, input, `write outside workspace: ${shown}`);
    }
    if (name === "Bash") return o.delegate.approve(name, input, "shell command");
    return o.delegate.approve(name, input, "tool requires approval");
  };
}

/** The in-process `host` MCP server: `remember` and `rewrite_memory`, and `ask_user` when `delegate` is given. */
export function createHostMcpServer(o: {
  /** Absent for a session that must never block on the user, which therefore has no `ask_user`. */
  delegate?: HostDelegate | undefined;
  memory: MemoryPaths;
  onMemory?: ((scope: MemoryScope, text: string) => void) | undefined;
  /** How long `ask_user` may stay open; without it, for as long as the user takes. */
  parkQuestionsAfterMs?: number | undefined;
  log: (line: string) => void;
}) {
  const { delegate, memory, onMemory, log, parkQuestionsAfterMs: parkAfter } = o;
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
          async ({ question, options, event_id }, extra) => {
            log(`[host] ask_user invoked in-process: ${JSON.stringify(question)}`);
            const answer = await delegate.askUser(
              question,
              options,
              event_id,
              toolUseIdOf(extra),
              parkAfter === undefined ? undefined : AbortSignal.timeout(parkAfter),
            );
            return { content: [{ type: "text" as const, text: answer }] };
          },
        ),
      ]
    : [];
  return createSdkMcpServer({
    name: "host",
    version: VERSION,
    tools: [
      ...askUser,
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
    ],
  });
}
