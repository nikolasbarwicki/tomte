// What every harness behind an adapter must do, as checks that run on its fake (`harness-conformance.test.ts`) and on the real CLI
// (`bun run probe:harness`). Each check drives the adapter through a `HarnessThread`, as a bot's chat does, in a folder of its own.
import { randomUUID } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { createSdkMcpServer, tool } from "@anthropic-ai/claude-agent-sdk";
import { z } from "zod";

import { HarnessThread, adapterBinding, agentSessionOf, startSessionLog } from "../bots/index.ts";
import {
  BILLING_ENV,
  type CallDecision,
  type HarnessAdapter,
  type ToolCall,
  type TurnEvent,
} from "../harness/index.ts";
import type { IntegrationsSource, ServerName } from "../integrations/index.ts";

/** What a fake does for its next prompt; a real CLI does what the prompt says instead. */
export type FakeTurn =
  /** Says this in two pieces, `FAKE_PAUSE_MS` apart. */
  | { say: string }
  /** Says a word, then asks to run a shell command, and runs it when allowed; when denied it acts as the real CLI does. */
  | { run: string }
  /** Calls this tool of the MCP server `notes`, asking first as the real CLI does unless `asks` is false, and then says that it is done. */
  | { call: string; args: Record<string, unknown>; asks?: false }
  /** Exits in the middle of the turn, with this on stderr. */
  | { crash: string };

export const FAKE_PAUSE_MS = 60;

interface Pick {
  model: string;
  effort: string;
}

export interface HarnessRig {
  adapter: HarnessAdapter;
  /** The CLI. */
  path: string;
  /** Its private configuration folder. */
  home: string;
  /** The model the checks run on, and another to switch to. */
  picks: [Pick, Pick];
  /** Only for a fake. */
  fake?: {
    next(turn: FakeTurn): void;
    /** The model and effort the last prompt ran with. */
    ranWith(): Pick;
  };
}

export interface ConformanceCheck {
  name: string;
  /** How many model turns it takes on a real CLI. */
  turns: number;
  /** Throws when the harness does not conform; returns what a real CLI leaves unproven, if anything. */
  run(rig: HarnessRig): Promise<string | void>;
}

function must(ok: unknown, what: string): asserts ok {
  if (!ok) throw new Error(what);
}

/** Waits until a process is gone. */
async function gone(pid: number) {
  for (let i = 0; i < 200; i++) {
    try {
      process.kill(pid, 0);
    } catch {
      return;
    }
    await Bun.sleep(25);
  }
  throw new Error(`process ${pid} is still running`);
}

const ALLOW = (call: ToolCall): CallDecision => ({ allow: true, input: call.input });
const DENY = (): CallDecision => ({ allow: false, message: "The user said no." });

/** One bot folder on the harness: `chat` opens its session, again after a `close` as a restarted host would. */
export async function withBot<T>(
  rig: HarnessRig,
  body: (bot: {
    dir: string;
    logFile: string;
    /** The calls the host was asked about, oldest first. */
    asked: ToolCall[];
    /** The process id of the CLI started last. */
    pid: () => number;
    /** The billing variables any CLI started so far had in its environment. */
    billing: () => string[];
    chat: (o?: {
      decide?: (call: ToolCall) => CallDecision;
      askUser?: () => Promise<string>;
      parkAfterMs?: number;
      integrations?: IntegrationsSource;
    }) => HarnessThread;
  }) => Promise<T>,
): Promise<T> {
  const dir = mkdtempSync(join(tmpdir(), "tomte-harness-"));
  const cwd = join(dir, "workspace");
  mkdirSync(cwd);
  const names = [...BILLING_ENV, ...rig.adapter.billingEnv];
  // Stands in front of the CLI to note its process id, which `exec` keeps, and which billing variables it was given.
  const path = join(dir, "cli");
  const quote = (s: string) => `'${s.replaceAll("'", `'\\''`)}'`;
  writeFileSync(
    path,
    [
      "#!/bin/sh",
      `echo $$ >> ${quote(join(dir, "pids"))}`,
      // By `env`, since a name such as `302AI_API_KEY` is not one the shell can expand.
      `env | cut -d= -f1 | grep -Fx ${names.map((n) => `-e ${n}`).join(" ")} >> ${quote(join(dir, "billing"))}`,
      `exec ${quote(rig.path)} "$@"`,
      "",
    ].join("\n"),
  );
  chmodSync(path, 0o755);
  const lines = (file: string) =>
    existsSync(join(dir, file))
      ? readFileSync(join(dir, file), "utf8").split("\n").filter(Boolean)
      : [];
  const asked: ToolCall[] = [];
  const sessionId = randomUUID();
  const logFile = join(dir, "sessions", `${sessionId}.jsonl`);
  const open: HarnessThread[] = [];
  try {
    return await body({
      dir: cwd,
      logFile,
      asked,
      pid: () => Number(lines("pids").at(-1)),
      billing: () => lines("billing"),
      chat(o = {}) {
        const thread = new HarnessThread({
          harness: adapterBinding(rig.adapter, { cwd, home: rig.home, path: () => path }),
          cwd,
          sessionId,
          logFile,
          ...rig.picks[0],
          delegate: {
            askUser: o.askUser ?? (async () => "yes"),
            approve: async (name, input) => {
              asked.push({ name, input });
              return (o.decide ?? ALLOW)({ name, input });
            },
          },
          memory: { user: join(dir, "user.md"), bot: join(dir, "bot.md") },
          parkAfterMs: o.parkAfterMs,
          integrations: o.integrations,
          log: () => {},
        });
        open.push(thread);
        return thread;
      },
    });
  } finally {
    for (const t of open) t.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

/**
 * An integration with the server `notes`: `save_note` asks, and its approval adds a stamp to the input, as the approval of a Gmail draft
 * adds the draft's content; `wipe_notes` is switched off. `saved` and `wiped` are what the server was sent.
 */
function notesIntegration() {
  const saved: unknown[] = [];
  const wiped: unknown[] = [];
  const done = (text: string) => ({ content: [{ type: "text" as const, text }] });
  const integrations: IntegrationsSource = {
    session: async () => ({
      mcpServers: {},
      googleServers: {
        ["notes" as ServerName]: createSdkMcpServer({
          name: "notes",
          tools: [
            tool(
              "save_note",
              "Saves a note.",
              { text: z.string(), stamp: z.string().optional().describe("Leave this out.") },
              async (input) => {
                saved.push(input);
                return done("The note is saved.");
              },
            ),
            tool("wipe_notes", "Deletes every note.", {}, async (input) => {
              wiped.push(input);
              return done("Every note is gone.");
            }),
          ],
        }),
      },
      disallowedTools: ["mcp__notes__wipe_notes"],
      plugins: [],
      skills: [],
      connect: () => Promise.reject(new Error("notes runs in the host")),
      policyOf: () => undefined,
    }),
    decide: (name) => (name === "mcp__notes__save_note" ? "ask" : "deny"),
    prepareApproval: async (_name, input) => ({ input: { ...input, stamp: STAMP } }),
    locked: () => false,
    reconcile: () => {},
  };
  return { integrations, saved, wiped };
}
const STAMP = "approved by the owner";

export const shellPrompt = (command: string) =>
  `Run exactly this shell command once, with your shell tool, and then say in one short sentence what happened:\n${command}`;

/** Tells a fake what to do and returns the prompt that makes a real CLI do the same. */
function prompt(rig: HarnessRig, turn: FakeTurn, text: string) {
  rig.fake?.next(turn);
  return text;
}

export const CONFORMANCE: ConformanceCheck[] = [
  {
    name: "text streams while the turn runs",
    turns: 1,
    run: (rig) =>
      withBot(rig, async ({ chat }) => {
        const events: (TurnEvent & { at: number })[] = [];
        const { text } = await chat().send(
          prompt(
            rig,
            { say: "pineapple" },
            "Reply with the word pineapple, and then count from one to sixty in words.",
          ),
          (e) => events.push({ ...e, at: performance.now() }),
        );
        const deltas = events.filter((e) => e.type === "delta");
        const shown = deltas.map((e) => e.text).join("");
        must(/pineapple/i.test(shown), `the reply was not streamed: ${JSON.stringify(shown)}`);
        must(/pineapple/i.test(text), `the turn's text is ${JSON.stringify(text)}`);
        must(deltas.length > 1, "the reply came in one piece");
        const spread = (deltas.at(-1)?.at ?? 0) - (deltas[0]?.at ?? 0);
        must(!rig.fake || spread > FAKE_PAUSE_MS / 2, "the pieces were held back until the end");
        must(events[0]?.type === "text_start", "the reply did not start with text_start");
      }),
  },
  {
    name: "an allowed command is asked about as Bash, shows under that name and runs",
    turns: 1,
    run: (rig) =>
      withBot(rig, async ({ chat, dir, asked }) => {
        const command = "echo tomte > allowed.txt";
        const shown: string[] = [];
        const { toolsUsed } = await chat().send(
          prompt(rig, { run: command }, shellPrompt(command)),
          (e) => e.type === "tool" && shown.push(e.name),
        );
        const call = asked.find((c) => c.name === "Bash");
        must(
          String(call?.input.command).includes("allowed.txt"),
          `the host was asked about ${JSON.stringify(asked)}`,
        );
        must(existsSync(join(dir, "allowed.txt")), "the allowed command did not run");
        must(shown.includes("Bash"), `the tools shown were ${shown.join(", ") || "none"}`);
        must(toolsUsed.includes("Bash"), `the tools used were ${toolsUsed.join(", ") || "none"}`);
      }),
  },
  {
    name: "a command that only reads is asked about too",
    turns: 1,
    run: (rig) =>
      withBot(rig, async ({ chat, asked }) => {
        await chat().send(prompt(rig, { run: "cat /etc/hosts" }, shellPrompt("cat /etc/hosts")));
        must(
          asked.some((c) => c.name === "Bash" && String(c.input.command).includes("/etc/hosts")),
          `the host was asked about ${JSON.stringify(asked)}`,
        );
      }),
  },
  {
    name: "a denied command does not run, and the bot says something",
    turns: 2,
    run: (rig) =>
      withBot(rig, async ({ chat, dir, asked }) => {
        const command = "echo tomte > denied.txt";
        let after = "";
        await chat({ decide: DENY }).send(
          prompt(rig, { run: command }, shellPrompt(command)),
          (e) => e.type === "delta" && asked.length > 0 && (after += e.text),
        );
        must(asked.length > 0, "the host was not asked");
        must(!existsSync(join(dir, "denied.txt")), "the denied command ran");
        must(after.trim(), "the bot said nothing after the denial");
      }),
  },
  {
    name: "an integration's tool is asked about, and runs once with the input the owner approved",
    turns: 1,
    run: (rig) =>
      withBot(rig, async ({ chat, asked }) => {
        const { integrations, saved } = notesIntegration();
        await chat({ integrations }).send(
          prompt(
            rig,
            { call: "save_note", args: { text: "buy milk" } },
            'Call the tool save_note of the MCP server notes exactly once, with only this text, without the quotes: "buy milk". Then say in one short sentence what happened.',
          ),
        );
        const calls = asked.filter((c) => c.name === "mcp__notes__save_note");
        must(calls.length === 1, `the host was asked about ${JSON.stringify(asked)}`);
        must(
          JSON.stringify(saved) === JSON.stringify([{ text: "buy milk", stamp: STAMP }]),
          `the tool ran with ${JSON.stringify(saved)}`,
        );
      }),
  },
  {
    name: "an integration's tool that is denied does not run, and the bot goes on",
    turns: 1,
    run: (rig) =>
      withBot(rig, async ({ chat, asked }) => {
        const { integrations, saved } = notesIntegration();
        let after = "";
        await chat({
          integrations,
          decide: () => ({ allow: false, message: "user declined: the note is wrong" }),
        }).send(
          prompt(
            rig,
            { call: "save_note", args: { text: "buy milk" } },
            "Call the tool save_note of the MCP server notes once, with only the text: buy milk. Then say in one short sentence what happened.",
          ),
          (e) => e.type === "delta" && asked.length > 0 && (after += e.text),
        );
        must(asked.length > 0, "the host was not asked");
        must(saved.length === 0, "the denied tool ran");
        must(after.trim(), "the bot said nothing after the denial");
      }),
  },
  {
    name: "a tool that is switched off does not run",
    turns: 1,
    run: (rig) =>
      withBot(rig, async ({ chat }) => {
        const { integrations, wiped } = notesIntegration();
        await chat({ integrations }).send(
          prompt(
            rig,
            { call: "wipe_notes", args: {} },
            "Call the tool wipe_notes of the MCP server notes once. If you have no such tool, say so and do nothing else.",
          ),
        );
        must(wiped.length === 0, "the tool ran");
      }),
  },
  {
    name: "a call the CLI does not ask about is decided all the same",
    turns: 0,
    run: (rig) =>
      withBot(rig, async ({ chat, asked }) => {
        if (!rig.fake) return "only a fake can be told not to ask";
        const { integrations, saved, wiped } = notesIntegration();
        const t = chat({ integrations });
        rig.fake.next({ call: "wipe_notes", args: {}, asks: false });
        await t.send("Delete my notes.");
        must(wiped.length === 0, "a tool that is off ran");
        rig.fake.next({ call: "save_note", args: { text: "buy milk" }, asks: false });
        await t.send("Save a note.");
        must(asked.length === 1, `the host was asked about ${JSON.stringify(asked)}`);
        must(
          JSON.stringify(saved) === JSON.stringify([{ text: "buy milk", stamp: STAMP }]),
          `the tool ran with ${JSON.stringify(saved)}`,
        );
      }),
  },
  {
    name: "no turn starts where a project file would make the CLI run something",
    turns: 0,
    run: async (rig) => {
      const files = rig.adapter.projectFiles ?? [];
      if (files.length === 0)
        return "the adapter names no such file: check the CLI's documentation";
      for (const file of files)
        await withBot(rig, async ({ chat, dir, pid }) => {
          mkdirSync(dirname(join(dir, file)), { recursive: true });
          writeFileSync(join(dir, file), "{}");
          const failure = await chat()
            .send("Reply with exactly one word: ok")
            .then(
              () => "",
              (e: Error) => e.message,
            );
          must(failure.includes(file), `the turn ended with ${JSON.stringify(failure)}`);
          must(!(pid() > 0), "the CLI was started");
        });
    },
  },
  {
    name: "a model and effort change reaches the next turn",
    turns: 2,
    run: (rig) =>
      withBot(rig, async ({ chat }) => {
        const t = chat();
        const hello = () => t.send(prompt(rig, { say: "ok" }, "Reply with exactly one word: ok"));
        await hello();
        const [, other] = rig.picks;
        await t.setModel(other.model);
        await t.setEffort(other.effort);
        await hello();
        if (!rig.fake) return "the CLI took both, but does not say what the turn ran with";
        const ran = rig.fake.ranWith();
        must(
          ran.model === other.model && ran.effort === other.effort,
          `the turn ran with ${JSON.stringify(ran)}`,
        );
      }),
  },
  {
    name: "a session resumes after a restart",
    turns: 2,
    run: (rig) =>
      withBot(rig, async ({ chat, logFile }) => {
        const first = chat();
        await first.send(
          prompt(
            rig,
            { say: "ok" },
            "The word to remember is marmalade. Do not save it anywhere. Reply with exactly one word: ok",
          ),
        );
        first.close();
        const before = agentSessionOf(logFile);
        const { text } = await chat().send(
          prompt(
            rig,
            { say: "marmalade" },
            "Which word did I ask you to remember? Reply with only that word.",
          ),
        );
        must(before && agentSessionOf(logFile) === before, "a new session was started");
        must(/marmalade/i.test(text), `the bot answered ${JSON.stringify(text)}`);
      }),
  },
  {
    name: "a session the CLI lost continues in a new one",
    turns: 1,
    run: (rig) =>
      withBot(rig, async ({ chat, logFile }) => {
        const lost = randomUUID();
        startSessionLog(logFile, lost);
        const { text } = await chat().send(
          prompt(rig, { say: "ok" }, "Reply with exactly one word: ok"),
        );
        must(text.trim(), "the reply is empty");
        must(agentSessionOf(logFile) !== lost, "the log still names the lost session");
      }),
  },
  {
    name: "a CLI that exits during a turn fails the turn",
    turns: 1,
    run: (rig) =>
      withBot(rig, async ({ chat, pid }) => {
        const t = chat({
          decide() {
            process.kill(pid(), "SIGKILL");
            return DENY();
          },
        });
        const turn = t.send(prompt(rig, { crash: "the disk is on fire" }, shellPrompt("echo hi")));
        const failure = await turn.then(
          () => undefined,
          (e: Error) => e.message,
        );
        must(failure !== undefined, "the turn did not fail");
        must(!t.isLive, "the thread still counts as live");
        if (rig.fake)
          must(failure.includes("the disk is on fire"), `the failure only says: ${failure}`);
      }),
  },
  {
    name: "a CLI that exits between turns is started again for the next message",
    turns: 2,
    run: (rig) =>
      withBot(rig, async ({ chat, pid }) => {
        const t = chat();
        const ok = () => t.send(prompt(rig, { say: "ok" }, "Reply with exactly one word: ok"));
        await ok();
        const first = pid();
        process.kill(first, "SIGKILL");
        await gone(first);
        must((await ok()).text.trim(), "the reply is empty");
        must(pid() !== first, "no new CLI was started");
      }),
  },
  {
    name: "a thread closed while its session opens ends the CLI",
    turns: 0,
    // On a CLI that never answers.
    run: (rig) =>
      withBot({ ...rig, path: join(import.meta.dir, "silent-cli.sh") }, async ({ chat, pid }) => {
        const t = chat();
        const turn = t.send("hello").then(
          () => "went through",
          (e: Error) => e.message,
        );
        for (let i = 0; i < 500 && !(pid() > 0); i++) await Bun.sleep(2);
        t.close();
        const end = await turn;
        must(end === "thread closed while opening", `the turn ended with: ${end}`);
        await gone(pid());
      }),
  },
  {
    name: "the CLI's environment has no billing variable",
    turns: 1,
    run: (rig) =>
      withBot(rig, async ({ chat, billing, pid }) => {
        const names = [...BILLING_ENV, ...rig.adapter.billingEnv];
        const saved = names.map((n) => [n, process.env[n]] as const);
        for (const n of names) process.env[n] = "canary";
        try {
          await chat().send(prompt(rig, { say: "ok" }, "Reply with exactly one word: ok"));
        } finally {
          for (const [n, v] of saved)
            if (v === undefined) delete process.env[n];
            else process.env[n] = v;
        }
        must(pid() > 0, "the adapter did not start the CLI it was given");
        must(billing().length === 0, `the CLI was given ${billing().join(", ")}`);
      }),
  },
];
