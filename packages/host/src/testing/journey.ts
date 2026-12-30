// A journey drives the real host through its HTTP API, on the in-memory world of `hermetic.ts` with the scripted CLIs.
import { Database } from "bun:sqlite";
import { test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { createBot } from "../bots/index.ts";
import { createHostServer, type HostServerOptions } from "../host-server/index.ts";
import { parseHostConfig } from "../platform/config.ts";
import { migrate } from "../platform/db.ts";
import { memorySecrets } from "../platform/secrets.ts";
import { programs } from "./hermetic.ts";
import { asDevice, clientPost, pairDevice } from "./paired-device.ts";
import { installClis, type CliWorld } from "./scripted-clis.ts";
import { watchEvents, type EventsWatch } from "./watch-events.ts";

export type JourneyHost = Awaited<ReturnType<typeof startHost>>;
type StartOptions = {
  flags?: string[];
  options?: Partial<HostServerOptions>;
};

/** Counts the journeys, so that a wait of one that timed out ends when the next begins. */
let current = 0;

/** Resolves with what `check` returns once that is something. No clock: a wait for what never comes ends at the test's own timeout. */
export async function until<T>(
  check: () => T | undefined | false | Promise<T | undefined | false>,
) {
  const at = current;
  for (;;) {
    const found = await check();
    if (found !== undefined && found !== false) return found;
    await Bun.sleep(0);
    if (current !== at) throw new Error("the journey is over");
  }
}

async function startHost({ flags = [], options = {} }: StartOptions, stops: (() => unknown)[]) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "journey-")));
  stops.push(() => rmSync(root, { recursive: true, force: true }));
  // The Agent SDK looks for transcripts there; never in the developer's own folder.
  const claudeConfig = join(root, "claude-config");
  process.env.CLAUDE_CONFIG_DIR = claudeConfig;
  stops.push(() => {
    if (process.env.CLAUDE_CONFIG_DIR === claudeConfig) delete process.env.CLAUDE_CONFIG_DIR;
  });

  const world: CliWorld = {
    script: () => {},
    starts: [],
    heard: [],
    ran: [],
    resumed: [],
    servers: [],
    codexPolicy: "untrusted",
    piGate: true,
  };
  const bin = join(root, "bin");
  mkdirSync(bin);
  const { paths, installed } = installClis(bin, world);
  for (const [path, program] of installed) programs.set(path, program);
  stops.push(() => installed.forEach((_, path) => programs.delete(path)));

  const dataRoot = join(root, "data");
  const { config } = parseHostConfig(
    ["--data-root", dataRoot, ...flags],
    { TOMTE_ASK_APPROVAL: "true" },
    { platform: "linux", home: root },
  );
  const db = migrate(new Database(":memory:"));
  const secrets = memorySecrets();
  const { claude, ...harnessPaths } = paths;
  const boot = () =>
    createHostServer({
      config,
      cli: { path: claude, source: "CLAUDE_PATH", needsShell: false },
      harnessPaths,
      db,
      secrets,
      sandbox: () => ({ status: "available" }),
      browser: { env: {} },
      ...options,
    });
  let server = await boot();
  stops.push(() => server.close());
  const token = pairDevice(server);
  const pages: EventsWatch[] = [];
  stops.push(() => pages.forEach((p) => p.stop()));

  const host = {
    /** What the bots do, on whichever CLI, and what the CLIs saw. */
    world,
    root,
    dataRoot,
    db,
    secrets,
    get server() {
      return server;
    },
    get clientUrl() {
      return server.clientUrl;
    },
    authHeaders: asDevice(token),
    createBot: (name: string, purpose?: string) => createBot(dataRoot, name, purpose).id,
    /** POSTs as the web page does, from the paired device. */
    ui: (path: string, body: object = {}) => clientPost(server, token, path, body),
    /** The JSON a route answered; throws unless the answer is 200. */
    async ok<T = unknown>(path: string, body: object = {}): Promise<T> {
      const res = await host.ui(path, body);
      if (res.status !== 200) throw new Error(`${path}: ${res.status} ${await res.text()}`);
      return (await res.json()) as T;
    },
    /** What a page that connects now is sent. */
    async page() {
      const watch = await watchEvents(host);
      pages.push(watch);
      const events = () => watch.events();
      return {
        events,
        of: (type: string) => events().filter((e) => e.type === type),
        /** The `n`-th event of a type, once it came. */
        next: (type: string, n = 1) => until(() => events().filter((e) => e.type === type)[n - 1]),
      };
    },
    /**
     * Resolves once the bot has had nothing to do for a few turns of the event loop. In memory a whole exchange fits in one turn, so a test
     * that only looked would miss what the host put off to the next, a second delivery for one.
     */
    async idle(bot: string) {
      let quiet = 0;
      await until(async () => {
        await new Promise((resolve) => setTimeout(resolve, 0));
        quiet = server.isWorking(bot) ? 0 : quiet + 1;
        return quiet === 3;
      });
    },
    async restart() {
      await server.close();
      server = await boot();
    },
  };
  return host;
}

/** A test that gets `start`; every host it starts is stopped and removed when it ends. */
export const journey = (
  name: string,
  run: (start: (o?: StartOptions) => Promise<JourneyHost>) => Promise<void>,
) =>
  test(name, async () => {
    current++;
    const stops: (() => unknown)[] = [];
    try {
      await run((o = {}) => startHost(o, stops));
    } finally {
      for (const stop of stops.reverse()) await stop();
    }
  });
