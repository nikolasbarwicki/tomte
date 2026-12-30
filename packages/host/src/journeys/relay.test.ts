import { expect } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";

import type { EventAccess } from "@tomte/contract/api";

import { programs, type Running } from "../testing/hermetic.ts";
import { journey, until } from "../testing/journey.ts";

const NASTY = `$(touch PWNED); echo \`id\` && rm -rf / 'one' "two" \\ three\n--flag ✓`;

journey("an answer is relayed once, unchanged, and its item takes no other", async (start) => {
  const host = await start();
  const command = join(host.root, "relay");
  const calls: Pick<Running, "args" | "env">[] = [];
  programs.set(command, ({ args, env, exit }) => {
    calls.push({ args, env });
    exit(0);
  });
  writeFileSync(
    join(host.dataRoot, "relay.json"),
    JSON.stringify({ adapters: { fake: { command, args: ["prompt", "{agent}", "{message}"] } } }),
    { mode: 0o600 },
  );
  const botId = host.createBot("Planner");
  await host.ok("/api/open", { botId });
  const page = await host.page();
  const { token } = await host.ok<EventAccess>("/api/bots/events-token", { botId });
  const posted = await fetch(`${host.clientUrl}/api/bots/${botId}/events`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
    body: JSON.stringify({
      kind: "question",
      key: "k1",
      source: { id: "auth", label: "auth" },
      title: "Which database?",
      reply: { kind: "fake", agent: "coord" },
    }),
  });
  expect(posted.status).toBe(202);
  const { id } = (await posted.json()) as { id: string };
  await until(() => host.world.heard.length === 1);
  await host.idle(botId);
  expect(calls).toEqual([]);

  process.env.TOMTE_TEST_SECRET = "must-not-leak";
  try {
    await host.ok("/api/send", { text: NASTY, eventId: id });
    await until(() =>
      page.of("external_state").some((e) => (e.relay as { state?: string })?.state === "relayed"),
    );
  } finally {
    delete process.env.TOMTE_TEST_SECRET;
  }
  // Asking for it again changes nothing, and neither does a second answer.
  await host.ui("/api/bots/events/relay/retry", { botId, id });
  await host.idle(botId);
  const heard = host.world.heard.length;
  expect((await host.ui("/api/send", { text: "SQLite", eventId: id })).status).toBe(409);
  await host.idle(botId);
  expect(host.world.heard).toHaveLength(heard);
  expect(calls.map((c) => c.args)).toEqual([["prompt", "coord", NASTY]]);
  expect(calls[0]?.env).not.toContainKey("TOMTE_TEST_SECRET");
});
