import { expect, test } from "bun:test";
import type { Socket } from "node:net";
import { join } from "node:path";
import { PassThrough } from "node:stream";

import { createEgressProxy, type SandboxStatus } from "../browser/index.ts";
import { request, serverAt } from "../testing/hermetic.ts";
import { journey, until, type JourneyHost } from "../testing/journey.ts";

const KEY_FILE = "/etc/tomte-test/secrets.key";

/** The settings and switched-off tools the CLI got for a message to the bot. */
async function launchOf(host: JourneyHost, botId: string) {
  await host.ok("/api/open", { botId });
  await host.ok("/api/send", { text: "hello" });
  await host.idle(botId);
  const { args } = host.world.starts.filter((s) => s.args.some((a) => a.includes(botId))).at(-1)!;
  const at = args.indexOf("--settings");
  const settings = (at < 0 ? {} : JSON.parse(args[at + 1]!)) as {
    sandbox?: { filesystem: { denyRead: string[] } };
  };
  const off = args.find((a) => a.startsWith("--disallowedTools=")) ?? "";
  return { sandbox: settings.sandbox, off: off.slice("--disallowedTools=".length).split(",") };
}

journey("a bot on a remote host never runs with an unconfined shell", async (start) => {
  let sandbox: SandboxStatus = { status: "available" };
  const host = await start({
    flags: ["--mode", "remote", "--secrets-key-file", KEY_FILE],
    options: { sandbox: () => sandbox },
  });
  const ada = host.createBot("Ada");
  const grace = host.createBot("Grace");
  const hidden = [
    join(host.dataRoot, "tomte.db"),
    join(host.dataRoot, "secrets.enc"),
    KEY_FILE,
    join(host.dataRoot, "claude"),
  ];

  const confined = await launchOf(host, ada);
  expect(confined.sandbox).toMatchObject({
    enabled: true,
    failIfUnavailable: true,
    allowUnsandboxedCommands: false,
  });
  const denied = confined.sandbox!.filesystem.denyRead;
  expect(denied).toEqual(expect.arrayContaining([...hidden, join(host.dataRoot, "bots", grace)]));
  expect(denied).not.toContain(join(host.dataRoot, "bots", ada));
  for (const path of hidden) expect(confined.off).toContain(`Read(/${path})`);

  sandbox = { status: "unavailable", reason: "no sandbox in this test" };
  const { off } = await launchOf(host, grace);
  expect(off).toEqual(expect.arrayContaining(["Bash", "PowerShell", "Monitor"]));
  for (const path of hidden) expect(off).toContain(`Read(/${path})`);
});

test("the browser's proxy refuses loopback and metadata addresses, also behind a name", async () => {
  const dns: Record<string, string[]> = {
    "public.test": ["93.184.216.34"],
    "rebind.test": ["127.0.0.1"],
    "mixed.test": ["93.184.216.34", "169.254.169.254"],
  };
  const dialed: string[] = [];
  const proxy = createEgressProxy({
    resolve: async (name) => dns[name] ?? [],
    dial: (address) => {
      dialed.push(address);
      const upstream = new PassThrough();
      setImmediate(() => upstream.emit("connect"));
      return upstream as unknown as Socket;
    },
  });
  await proxy.start();
  const server = serverAt(proxy.url);
  /** What the proxy answers to CONNECT, which is how a browser asks for https. */
  const connect = async (url: string) => {
    const client = new PassThrough();
    // Only what the proxy writes: nothing the client sent comes back.
    let answer = "";
    client.on("data", (d: Buffer) => (answer += d.toString()));
    server.emit("connect", { url }, client, Buffer.alloc(0));
    return Number(await until(() => /^HTTP\/1\.1 (\d+)/.exec(answer)?.[1]));
  };
  try {
    for (const name of [
      "127.0.0.1",
      "[::1]",
      "[::ffff:127.0.0.1]",
      "169.254.169.254",
      "0.0.0.0",
      "rebind.test",
      "mixed.test",
    ]) {
      expect([name, await connect(`${name}:443`)]).toEqual([name, 403]);
      const plain = await request(server, {
        method: "GET",
        target: `http://${name}/latest/meta-data/`,
        headers: { host: name },
      });
      expect([name, plain.status]).toEqual([name, 403]);
    }
    expect(dialed).toEqual([]);
    expect(await connect("public.test:443")).toBe(200);
    expect(dialed).toEqual(["93.184.216.34"]);
  } finally {
    await proxy.stop();
  }
});
