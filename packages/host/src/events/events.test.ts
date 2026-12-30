import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { type EventAccess } from "@tomte/contract/api";

import { listBots } from "../bots/index.ts";
import { startHandoffHost, type HandoffHost } from "../testing/test-host.ts";
import { eventsOf } from "../testing/watch-events.ts";

let host: HandoffHost;
let scratch: string;
const savedConfig = process.env.CLAUDE_CONFIG_DIR;

/**
 * A host on the in-memory database; `file` puts it on a file database, which a test can read with `rows`. A test that
 * reads rows posts nothing that wakes a bot: a turn still running when the test ends would outlive its data root.
 */
async function start(file = false) {
  host = await startHandoffHost(file ? ["--data-root", join(scratch, "state")] : []);
}

beforeEach(() => {
  scratch = mkdtempSync(join(tmpdir(), "events-"));
  process.env.CLAUDE_CONFIG_DIR = join(scratch, "claude-config");
});
afterEach(async () => {
  await host.stop();
  if (savedConfig === undefined) delete process.env.CLAUDE_CONFIG_DIR;
  else process.env.CLAUDE_CONFIG_DIR = savedConfig;
  rmSync(scratch, { recursive: true, force: true });
});

const event = (over: Record<string, unknown> = {}) => ({
  kind: "question",
  key: "k1",
  source: { id: "wave-runner", label: "Wave runner" },
  title: "Ship it?",
  ...over,
});

async function accessOf(botId: string): Promise<EventAccess> {
  const res = await host.ui("/api/bots/events-token", { botId });
  expect(res.status).toBe(200);
  return (await res.json()) as EventAccess;
}

/** What an external script sends: JSON, a bearer token and no Origin. */
const post = (botId: string, token: string | undefined, body: unknown, headers = {}) =>
  fetch(`${host.clientUrl}/api/bots/${botId}/events`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      ...(token !== undefined && { authorization: `Bearer ${token}` }),
      ...headers,
    },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });

const rows = <T>(query: string, ...params: string[]) => {
  const db = new Database(join(host.dataRoot, "tomte.db"), { readonly: true });
  try {
    return db.query(query).all(...params) as T[];
  } finally {
    db.close();
  }
};

describe("posting an event", () => {
  test("a source keeps its latest label and work snapshot, and a duplicate key changes nothing", async () => {
    await start(true);
    const a = host.createBot("Planner");
    const { token } = await accessOf(a);
    const work = { step: "Wave 1", items: [{ id: "t1", label: "Ticket 1", state: "queued" }] };
    await post(a, token, event({ kind: "progress", key: "p1", work }));
    await post(
      a,
      token,
      event({ kind: "progress", key: "p2", source: { id: "wave-runner", label: "Wave runner 2" } }),
    );
    await post(a, token, event({ kind: "progress", key: "p1", work: { step: "late", items: [] } }));

    const [source] = rows<{ label: string; work: string }>(
      "SELECT label, work FROM event_sources WHERE bot_id = ?",
      a,
    );
    expect(source?.label).toBe("Wave runner 2");
    expect(JSON.parse(source?.work ?? "null")).toEqual(work);
    expect(rows("SELECT 1 FROM external_events WHERE bot_id = ?", a)).toHaveLength(2);
  });

  test("events and the token survive a host restart", async () => {
    await start();
    const a = host.createBot("Planner");
    const before = await accessOf(a);
    const first = await post(a, before.token, event());
    const { id } = (await first.json()) as { id: string };

    await host.restart();
    const after = await accessOf(a);
    expect(after.token).toBe(before.token);
    const retry = await post(a, after.token, event());
    expect(retry.status).toBe(200);
    expect(await retry.json()).toEqual({ id, duplicate: true });
  });
});

describe("who may post", () => {
  test("an event token is no credential for the rest of the API", async () => {
    await start();
    const a = host.createBot("A");
    const { token } = await accessOf(a);
    const res = await fetch(`${host.clientUrl}/api/bots/new`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        origin: host.clientUrl,
        authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({ name: "Intruder" }),
    });
    expect(res.status).toBe(401);
    expect(listBots(host.dataRoot).map((b) => b.name)).toEqual(["A"]);

    const read = await fetch(`${host.clientUrl}/api/bots/events-token`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        origin: host.clientUrl,
        authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({ botId: a }),
    });
    expect(read.status).toBe(401);
  });

  test("rotating replaces the token at once, and reading it again shows the new one", async () => {
    await start();
    const a = host.createBot("A");
    const old = await accessOf(a);
    expect((await post(a, old.token, event({ key: "one" }))).status).toBe(202);

    const rotated = (await (
      await host.ui("/api/bots/events-token/rotate", { botId: a })
    ).json()) as EventAccess;
    expect(rotated.token).not.toBe(old.token);
    expect(rotated.url).toBe(old.url);
    expect((await post(a, old.token, event({ key: "two" }))).status).toBe(401);
    expect((await post(a, rotated.token, event({ key: "two" }))).status).toBe(202);
    expect(await accessOf(a)).toEqual(rotated);
  });

  test("the token routes refuse an unknown bot, and are for paired devices only", async () => {
    await start();
    const unknown = "00000000-0000-4000-8000-000000000000";
    expect((await host.ui("/api/bots/events-token", { botId: unknown })).status).toBe(404);
    expect((await host.ui("/api/bots/events-token/rotate", { botId: unknown })).status).toBe(404);
    expect(host.secretNames().filter((n) => n.startsWith("events-token:"))).toEqual([]);

    const res = await fetch(`${host.clientUrl}/api/bots/events-token`, {
      method: "POST",
      headers: { "content-type": "application/json", origin: host.clientUrl },
      body: JSON.stringify({ botId: unknown }),
    });
    expect(res.status).toBe(401);
  });
});

describe("the route's boundary", () => {
  test("only POST reaches the route, and the body must be JSON", async () => {
    await start();
    const a = host.createBot("A");
    const { token } = await accessOf(a);

    const get = await fetch(`${host.clientUrl}/api/bots/${a}/events`, {
      headers: host.authHeaders,
    });
    expect(get.ok).toBe(false);
    expect(host.messagesOf(a)).toEqual([]);
    const anonymous = await fetch(`${host.clientUrl}/api/bots/${a}/events`);
    expect(anonymous.status).toBe(401);

    const text = await post(a, token, JSON.stringify(event()), { "content-type": "text/plain" });
    expect(text.status).toBe(415);
  });
});

describe("what an event may contain", () => {
  test.each([
    ["not JSON", "{nope", "request body is not valid JSON"],
    ["an array", "[]", "request body must be a JSON object"],
    ["an unknown kind", event({ kind: "nope" }), "kind:"],
    ["a missing key", event({ key: undefined }), "key:"],
    ["an empty source label", event({ source: { id: "s", label: "" } }), "source.label:"],
    ["a title over 200", event({ title: "t".repeat(201) }), "title:"],
    ["more than 6 options", event({ options: ["1", "2", "3", "4", "5", "6", "7"] }), "options:"],
    ["options on a done", event({ kind: "done", options: ["Yes"] }), "options:"],
    [
      "a work item in an unknown state",
      event({ work: { step: "s", items: [{ id: "a", label: "A", state: "lost" }] } }),
      "work.items.0.state:",
    ],
  ])("%s is refused with 400 naming the problem", async (_name, body, error) => {
    await start(true);
    const a = host.createBot("A");
    const { token } = await accessOf(a);
    const res = await post(a, token, body);
    expect(res.status).toBe(400);
    const body400 = (await res.json()) as { error: string };
    expect(body400.error).toStartWith(error);
    expect(rows("SELECT 1 FROM external_events")).toEqual([]);
  });
});

describe("deleting a bot", () => {
  test("removes its token, sources and events and leaves other bots' alone", async () => {
    await start(true);
    const gone = host.createBot("Gone");
    const keep = host.createBot("Keep");
    const goneToken = (await accessOf(gone)).token;
    const keepToken = (await accessOf(keep)).token;
    for (const [id, token] of [
      [gone, goneToken],
      [keep, keepToken],
    ] as const)
      expect((await post(id, token, event({ kind: "progress", key: "d" }))).status).toBe(202);
    expect(rows("SELECT 1 FROM external_events")).toHaveLength(2);

    expect((await host.ui("/api/bots/delete", { botId: gone })).status).toBe(200);

    for (const table of ["external_events", "event_sources"]) {
      expect(rows(`SELECT 1 FROM ${table} WHERE bot_id = ?`, gone)).toHaveLength(0);
      expect(rows(`SELECT 1 FROM ${table} WHERE bot_id = ?`, keep)).toHaveLength(1);
    }
    expect(host.secretNames().filter((n) => n.startsWith("events-token:"))).toEqual([
      `events-token:${keep}`,
    ]);
    const after = event({ kind: "progress", key: "after" });
    expect((await post(gone, goneToken, after)).status).toBe(401);
    expect((await post(keep, keepToken, after)).status).toBe(202);
  });
});

type PageEvent = { type: string; botId?: string; [k: string]: unknown };
type WorkView = {
  type: "work";
  botId: string;
  sources: {
    id: string;
    label: string;
    status: string;
    lastEventAt: number;
    work: { step: string; items: { id: string; state: string }[] } | null;
    events: { id: string; kind: string; title: string; state: string }[];
  }[];
};

const streams: AbortController[] = [];
afterEach(() => streams.splice(0).forEach((s) => s.abort()));

/** A page's `/api/events` stream from now on: what it was replayed on connecting, then what the host broadcasts. */
async function watch() {
  const stop = new AbortController();
  streams.push(stop);
  const res = await fetch(`${host.clientUrl}/api/events`, {
    signal: stop.signal,
    headers: host.authHeaders,
  });
  const seen: PageEvent[] = [];
  void (async () => {
    const reader = res.body!.getReader();
    let text = "";
    try {
      for (;;) {
        const r = await reader.read();
        if (r.done) return;
        text += new TextDecoder().decode(r.value);
        const parts = text.split("\n\n");
        text = parts.pop() ?? "";
        for (const p of parts) if (p.startsWith("data: ")) seen.push(...eventsOf(p.slice(6)));
      }
    } catch {
      // The test ended the stream.
    }
  })();
  return {
    /** The newest work event the page received for a bot. */
    work: (botId: string) =>
      seen.filter((e): e is WorkView & PageEvent => e.type === "work" && e.botId === botId).at(-1),
  };
}

const openBot = (botId: string) => host.ui("/api/open", { botId });

describe("the work snapshot", () => {
  test("a source's status follows its open events and its latest ending", async () => {
    await start();
    const a = host.createBot("Planner");
    await openBot(a);
    const page = await watch();
    const { token } = await accessOf(a);
    const from = (id: string, kind: string, key = `${id}-${kind}`) =>
      post(a, token, event({ kind, key, source: { id, label: id } }));

    await from("asking", "question");
    await from("asking", "failed");
    await from("broken", "failed");
    await from("broken", "progress");
    await from("finished", "done");
    await from("finished", "progress");
    await from("dead", "stopped");
    await from("quiet", "progress");
    await host.until(() => page.work(a)?.sources.length === 5);
    await host.until(
      () => page.work(a)?.sources.find((s) => s.id === "broken")?.events.length === 2,
    );
    await host.until(
      () => page.work(a)?.sources.find((s) => s.id === "finished")?.events.length === 2,
    );

    const status = Object.fromEntries(page.work(a)?.sources.map((s) => [s.id, s.status]) ?? []);
    expect(status).toEqual({
      asking: "needs_you",
      broken: "failed",
      finished: "done",
      dead: "stopped",
      quiet: "running",
    });
  });

  test("a source keeps its newest 200 events and every open one", async () => {
    await start();
    const a = host.createBot("Planner");
    await openBot(a);
    const page = await watch();
    const { token } = await accessOf(a);
    expect((await post(a, token, event({ key: "asked" }))).status).toBe(202);
    for (let i = 0; i <= 200; i++)
      expect(
        (await post(a, token, event({ kind: "progress", key: `p${i}`, title: `p${i}` }))).status,
      ).toBe(202);
    await host.until(() => page.work(a)?.sources[0]?.events.at(-1)?.title === "p200");

    // The page is sent the open question and the newest events, not the whole history.
    const events = page.work(a)?.sources[0]?.events ?? [];
    expect(events.length).toBeLessThan(100);
    expect(events[0]).toMatchObject({ kind: "question", state: "open" });

    // A key that is still stored is a duplicate; one that was pruned is new again.
    expect((await post(a, token, event({ key: "asked" }))).status).toBe(200);
    expect((await post(a, token, event({ kind: "progress", key: "p1" }))).status).toBe(200);
    expect((await post(a, token, event({ kind: "progress", key: "p0" }))).status).toBe(202);
  });

  test("a page is sent the open bot's sources when it connects, and when another bot opens", async () => {
    await start();
    const a = host.createBot("Planner");
    const b = host.createBot("Builder");
    await openBot(a);
    const page = await watch();
    const ta = (await accessOf(a)).token;
    const tb = (await accessOf(b)).token;
    const work = { step: "wave 1", items: [{ id: "t1", label: "Ticket 1", state: "review" }] };
    await post(a, ta, event({ kind: "progress", key: "a1", work }));
    await post(
      b,
      tb,
      event({ kind: "progress", key: "b1", source: { id: "other", label: "Other" } }),
    );
    await host.until(() => page.work(a)?.sources.length === 1);
    // Bot B is not shown, so nothing about it is broadcast.
    expect(page.work(b)).toBeUndefined();

    await openBot(b);
    await host.until(() => page.work(b)?.sources.length === 1);
    expect(page.work(b)?.sources[0]).toMatchObject({ id: "other", work: null });

    await host.restart();
    await openBot(a);
    const reloaded = await watch();
    await host.until(() => reloaded.work(a) !== undefined);
    expect(reloaded.work(a)?.sources).toHaveLength(1);
    expect(reloaded.work(a)?.sources[0]).toMatchObject({ id: "wave-runner", work });
  });
});

describe("archiving a source", () => {
  const archive = (botId: string, sourceId: string) =>
    host.ui("/api/bots/events/archive", { botId, sourceId });

  test("a source with nothing open leaves the list on every page, and one with an open item stays", async () => {
    await start();
    const a = host.createBot("Planner");
    await openBot(a);
    const first = await watch();
    const second = await watch();
    const { token } = await accessOf(a);
    const from = (id: string, kind: string) =>
      post(a, token, event({ kind, key: `${id}-${kind}`, source: { id, label: id } }));
    await from("quiet", "progress");
    await from("asking", "question");
    await host.until(() => first.work(a)?.sources.length === 2);

    const refused = await archive(a, "asking");
    expect(refused.status).toBe(409);
    expect(((await refused.json()) as { error: string }).error).toContain("open");
    expect(first.work(a)?.sources.map((s) => s.id)).toContain("asking");

    expect((await archive(a, "quiet")).status).toBe(200);
    for (const page of [first, second])
      await host.until(
        () =>
          page
            .work(a)
            ?.sources.map((s) => s.id)
            .join() === "asking",
      );
    // Archiving again, from another device, agrees.
    expect((await archive(a, "quiet")).status).toBe(200);
  });

  test("an archived source stays archived across a restart until it posts again", async () => {
    await start();
    const a = host.createBot("Planner");
    await openBot(a);
    const { token } = await accessOf(a);
    const quiet = (key: string) =>
      post(a, token, event({ kind: "progress", key, source: { id: "quiet", label: "Quiet" } }));
    await quiet("q1");
    expect((await archive(a, "quiet")).status).toBe(200);

    await host.restart();
    await openBot(a);
    const reloaded = await watch();
    await host.until(() => reloaded.work(a) !== undefined);
    expect(reloaded.work(a)?.sources).toEqual([]);

    expect((await quiet("q2")).status).toBe(202);
    await host.until(() => reloaded.work(a)?.sources.length === 1);
    expect(reloaded.work(a)?.sources[0]).toMatchObject({ id: "quiet", label: "Quiet" });
  });

  test("an unknown bot or source is a 404, and the event token cannot archive", async () => {
    await start();
    const a = host.createBot("Planner");
    const { token } = await accessOf(a);
    await post(a, token, event({ kind: "progress", key: "p1" }));
    expect((await archive("nope", "wave-runner")).status).toBe(404);
    expect((await archive(a, "nope")).status).toBe(404);
    const withEventToken = await fetch(`${host.clientUrl}/api/bots/events/archive`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        origin: host.clientUrl,
        authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({ botId: a, sourceId: "wave-runner" }),
    });
    expect(withEventToken.status).toBe(401);
  });
});
