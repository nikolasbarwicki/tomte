import { expect } from "bun:test";

import { journey, until } from "../testing/journey.ts";
import { asDevice } from "../testing/paired-device.ts";

journey(
  "no token, a foreign origin and a wrong host are refused before any route",
  async (start) => {
    const host = await start();
    const botId = host.createBot("Ada");
    await host.ok("/api/open", { botId });
    const send = (headers: Record<string, string>) =>
      fetch(`${host.clientUrl}/api/send`, {
        method: "POST",
        headers: { "content-type": "application/json", ...headers },
        body: JSON.stringify({ text: "let me in" }),
      });
    const own = { origin: host.clientUrl, ...host.authHeaders };

    expect((await send({ origin: host.clientUrl })).status).toBe(401);
    expect((await send({ ...own, ...asDevice("not-a-token") })).status).toBe(401);
    expect((await fetch(`${host.clientUrl}/api/events`)).status).toBe(401);
    expect((await send({ ...own, origin: "https://evil.example" })).status).toBe(403);
    expect((await send({ ...own, host: "evil.example" })).status).toBe(403);
    expect(host.world.heard).toEqual([]);

    expect((await send(own)).status).toBe(200);
    await host.idle(botId);
    expect(host.world.heard.map((h) => h.text)).toEqual(["let me in"]);
  },
);

journey("the owner's Claude token reaches the CLI on a descriptor only", async (start) => {
  const token = "sk-ant-oat01-fake_synthetic-long-lived-token";
  const host = await start();
  await host.ok("/api/providers/claude/token", { token });
  const botId = host.createBot("Ada");
  await host.ok("/api/open", { botId });
  await host.ok("/api/send", { text: "hello" });
  await until(() => host.world.heard.length === 1);
  await host.idle(botId);

  const chat = host.world.starts.find((s) => s.args.join(" ").includes(botId));
  expect(chat?.handed).toBe(token);
  const seen = host.world.starts.map(({ args, env }) => ({ args, env }));
  expect(JSON.stringify(seen)).not.toContain(token);
});

journey("a chat goes on in the same session after a host restart", async (start) => {
  const host = await start();
  host.world.script = (t) => t.say(`echo ${t.text}`);
  const botId = host.createBot("Ada");
  await host.ok("/api/open", { botId });
  await host.ok("/api/harness", { harness: "codex" });
  await host.ok("/api/send", { text: "one" });
  await host.idle(botId);

  await host.restart();
  await host.ok("/api/open", { botId });
  // The page gets the chat from before the restart.
  expect(await (await host.page()).next("user")).toMatchObject({ text: "one" });
  await host.ok("/api/send", { text: "two" });
  await host.idle(botId);
  expect(host.world.resumed).toEqual(["thread-1"]);
  expect(host.world.heard).toEqual([
    { session: "thread-1", text: "one" },
    { session: "thread-1", text: "two" },
  ]);
});
