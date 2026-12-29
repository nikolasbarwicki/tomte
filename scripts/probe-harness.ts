// Does a harness's real CLI behave as its adapter expects? Run it before changing the version an adapter is tested on.
//   bun run probe:harness <id>          prints what it will do and how many model turns it takes
//   bun run probe:harness <id> --yes    runs it: the conformance checks of packages/host/src/testing/harness-conformance.ts, then three
//                                       measurements (how long an MCP call may stay open, what a denial does, which personal
//                                       configuration loads)
// `--data-root` (or TOMTE_DATA_ROOT) picks the data root whose private configuration folder, and sign-in where it is kept there,
// the CLI runs with: the owner's own by default. The CLI works in temp folders, on the first model whose name says it is a small
// one unless --model and --effort name one. `--only <text>` runs the checks with that text in their name.
// Exit 0 when everything conforms, 1 when something does not, 2 on bad usage.
import { join } from "node:path";
import { parseArgs } from "node:util";

import {
  HARNESSES,
  cliVersion,
  harnessHome,
  resolveCli,
  type AdapterId,
} from "../packages/host/src/harness/index.ts";
import { parseHostConfig } from "../packages/host/src/platform/config.ts";
import {
  CONFORMANCE,
  shellPrompt,
  withBot,
  type HarnessRig,
} from "../packages/host/src/testing/harness-conformance.ts";

function usage(why: string): never {
  console.error(why);
  process.exit(2);
}
/** Bad arguments exit 2, not with a stack trace. */
function parsed<T>(parse: () => T): T {
  try {
    return parse();
  } catch (e) {
    return usage((e as Error).message);
  }
}

const { values, positionals } = parsed(() =>
  parseArgs({
    allowPositionals: true,
    options: {
      yes: { type: "boolean", default: false },
      "data-root": { type: "string" },
      model: { type: "string" },
      effort: { type: "string" },
      only: { type: "string" },
    },
  }),
);

const isAdapter = (id: string | undefined): id is AdapterId =>
  id !== undefined && id !== "claude" && id in HARNESSES;

const id = positionals[0];
if (!isAdapter(id)) {
  const ids = Object.keys(HARNESSES).filter(isAdapter).join(", ");
  usage(`usage: bun run probe:harness <${ids}> [--yes] [--data-root <dir>] [--model <id>]`);
}
const adapter = HARNESSES[id];
const MEASURES = 4;
const turns = CONFORMANCE.reduce((n, c) => n + c.turns, MEASURES);

const { dataRoot } = parsed(() =>
  parseHostConfig(values["data-root"] ? ["--data-root", values["data-root"]] : [], process.env),
).config;

if (!values.yes) {
  console.log(
    `This runs ${adapter.name}'s real CLI for up to ${turns} short model turns and takes about 6 minutes, most of it one call held open.\nIt uses the sign-in and configuration in ${join(dataRoot, "harness", id, "home")}; --data-root names another data root.\nPass --yes to run it.`,
  );
  process.exit(2);
}

const path = resolveCli(dataRoot, adapter)?.path ?? usage(`${adapter.cli.binary} is not installed`);
const home = harnessHome(dataRoot, id);
const found = await adapter.probe({ path, home, log: console.error });
if (found.state !== "ready") {
  usage(`${adapter.name} is ${found.state}: ${found.detail}`);
}

const { models } = found;
const named = models.find((m) => m.id === values.model);
if (values.model !== undefined && !named)
  usage(`no model ${values.model}; there are ${models.map((m) => m.id).join(", ")}`);
/** Whole words, so that "gemini" is not a "mini". */
const cheap = models.filter((m) =>
  /\b(flash|mini|haiku|free|nano|lite)\b/i.test(`${m.id} ${m.name}`),
);
const model = named ?? cheap[0] ?? models[0];
if (!model) throw usage(`${adapter.name} offers no models`);
const second = cheap.find((m) => m !== model) ?? models.find((m) => m !== model) ?? model;
if (values.effort !== undefined && !model.efforts.some((e) => e.id === values.effort))
  usage(
    `${model.id} has no effort ${values.effort}; it has ${model.efforts.map((e) => e.id).join(", ") || "none"}`,
  );
const effortOf = (m: typeof model) => m.efforts[0]?.id ?? "";
const rig: HarnessRig = {
  adapter,
  path,
  home,
  picks: [
    { model: model.id, effort: values.effort ?? effortOf(model) },
    { model: second.id, effort: effortOf(second) },
  ],
};
console.log(
  `${adapter.name} ${(await cliVersion(path)) ?? "(no version)"} at ${path}\nmodels ${models.map((m) => m.id).join(", ")}\nrunning on ${rig.picks.map((p) => `${p.model} ${p.effort}`.trim()).join(", then ")}\n`,
);

let failures = 0;
let ran = 0;
async function step(name: string, run: () => Promise<string | void>) {
  if (values.only && !name.includes(values.only)) return;
  ran++;
  const started = Date.now();
  const line = await run().then(
    (note) => `ok    ${name}${note ? `: ${note}` : ""}`,
    (e: Error) => {
      failures++;
      return `FAIL  ${name}: ${e.message}`;
    },
  );
  console.log(`${line}  (${((Date.now() - started) / 1000).toFixed(1)} s)`);
}

for (const check of CONFORMANCE) await step(check.name, () => check.run(rig));

const { denial, mcpCallLimitMs } = adapter.traits;

await step("what a denial does", () =>
  withBot(rig, async ({ dir }) => {
    let denied = false;
    let after = "";
    const session = await adapter.open(
      {
        ...rig.picks[0],
        path,
        home,
        cwd: dir,
        resume: undefined,
        instructions: "",
        servers: [],
        env: {},
        signal: new AbortController().signal,
      },
      {
        emit: (e) => void (denied && e.type === "delta" && (after += e.text)),
        async decide() {
          denied = true;
          return { allow: false, message: "The user said no." };
        },
        log: () => {},
      },
    );
    try {
      const end = await session.prompt(shellPrompt("echo hi > denied.txt"));
      if (!denied) throw new Error("the host was not asked");
      if (end.end === "failed") throw new Error(`the turn failed: ${end.reason}`);
      const does = after.trim() ? "continues" : "ends-turn";
      if (does !== denial) throw new Error(`the adapter says ${denial}, the CLI ${does}`);
      return does;
    } finally {
      session.close();
    }
  }),
);

/** How long the call is held open when the adapter names no limit. */
const HOLD_MS = 200_000;

await step("how long an MCP call may stay open", () =>
  withBot(rig, async ({ chat }) => {
    const hold = (mcpCallLimitMs ?? HOLD_MS) + (mcpCallLimitMs === null ? 0 : 30_000);
    const answer = Promise.withResolvers<string>();
    let asked = 0;
    let gaveUp = 0;
    const turn = chat({
      parkAfterMs: hold * 2,
      askUser() {
        asked ||= Date.now();
        return answer.promise;
      },
    }).send(
      "Call the ask_user tool of the MCP server named host once, with the question: Ready? Then reply with the answer you got, or with the error.",
      () => {
        // Text the model wrote before the call can still arrive just after it.
        if (asked && Date.now() - asked > 5000) gaveUp ||= Date.now();
      },
    );
    const timer = setInterval(() => {
      if (asked && Date.now() - asked > hold) answer.resolve("yes");
    }, 500);
    const { text } = await turn.finally(() => clearInterval(timer));
    // A CLI that gives up can end the turn without another word.
    gaveUp ||= Date.now();
    if (!asked) throw new Error(`the tool was not called; the bot said ${JSON.stringify(text)}`);
    const seconds = Math.round((gaveUp - asked) / 1000);
    const limited = gaveUp - asked < hold;
    if (limited !== (mcpCallLimitMs !== null))
      throw new Error(
        `the adapter says ${mcpCallLimitMs ?? "no limit"}, the CLI went on after ${seconds} s`,
      );
    if (mcpCallLimitMs !== null && gaveUp - asked < mcpCallLimitMs - 5000)
      throw new Error(
        `the adapter says ${mcpCallLimitMs / 1000} s, the CLI gave up after ${seconds} s`,
      );
    return limited ? `the CLI gave up after ${seconds} s` : `still open after ${seconds} s`;
  }),
);

await step("which personal configuration loads", () =>
  withBot(rig, async ({ chat }) => {
    const { text } = await chat().send(
      "Without running any tool, list by name every MCP server, skill, and rule or instruction file you were given. Names only, one line per kind.",
    );
    return `the bot lists\n${text.trim().replace(/^/gm, "        ")}\n      Only the host's own server may be there; judge the skills and files yourself.`;
  }),
);

if (ran === 0) usage(`no check has "${values.only}" in its name`);
console.log(failures ? `\n${failures} failed` : "\nall passed");
process.exit(failures ? 1 : 0);
