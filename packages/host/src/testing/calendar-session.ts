// The host's integrations module signed in to the loopback fake Google, and its Google Calendar server called over an in-memory MCP
// link, as the Claude CLI calls it: what `scripts/smoke-google-mcp.ts` compiles into a binary and `scripts/probe-google-mcp.ts` times.
// It imports nothing of `bun:test`, which a compiled binary does not have.
import { Database } from "bun:sqlite";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";

import { createIntegrations, type ServerName } from "../integrations/index.ts";
import { migrate } from "../platform/db.ts";
import { memorySecrets } from "../platform/secrets.ts";
import { defined } from "./defined.ts";
import { fakeGoogle } from "./fake-google.ts";

export async function startCalendarSession(log: (line: string) => void) {
  const google = fakeGoogle();
  const dir = await mkdtemp(join(tmpdir(), "tomte-calendar-"));
  const db = migrate(new Database(":memory:"));
  const client = new Client({ name: "calendar-session", version: "1" });
  const stop = async () => {
    await client.close();
    await google.stop();
    db.close();
    await rm(dir, { recursive: true, force: true });
  };
  try {
    const integrations = createIntegrations({
      db,
      secrets: memorySecrets(),
      hostDir: dir,
      google: google.endpoints,
      log,
      onChange: () => {},
      oauthRedirectUrl: "http://127.0.0.1:9/oauth/callback",
    });
    const { authorizeUrl } = await integrations.connectOAuth("catalog:google-calendar", {
      clientId: google.client.id,
      clientSecret: google.client.secret,
    });
    const x = await google.approve(authorizeUrl);
    const card = await integrations.finishOAuth(x.state, { code: x.code });
    if (card.state !== "connected") throw new Error(`Calendar is ${card.state}: ${card.error}`);
    const { builtinServers } = await integrations.session();
    const [near, far] = InMemoryTransport.createLinkedPair();
    await defined(builtinServers["google-calendar" as ServerName]).instance.connect(far);
    await client.connect(near);
  } catch (e) {
    await stop();
    throw e;
  }
  return {
    google,
    /** Calls a Calendar tool; throws when the call is an error. */
    async call(tool: string, args: Record<string, unknown>): Promise<string> {
      const r = await client.callTool({ name: tool, arguments: args });
      const text = (r.content as { text: string }[]).map((c) => c.text).join("\n");
      if (r.isError === true) throw new Error(text);
      return text;
    },
    stop,
  };
}
