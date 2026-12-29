// The host's integrations module signed in to one service of a loopback fake Google, and that service's in-process server called over an
// in-memory MCP link, as the Claude CLI calls it: what `scripts/smoke-google-mcp.ts` compiles into a binary and the probes
// `scripts/probe-google-mcp.ts` and `scripts/probe-google-mcp-memory.ts` measure. It imports nothing of `bun:test`, which a compiled
// binary does not have.
import { Database } from "bun:sqlite";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { GoogleService } from "@tomte/contract/events";

import { createIntegrations, type ServerName } from "../integrations/index.ts";
import { migrate } from "../platform/db.ts";
import { memorySecrets } from "../platform/secrets.ts";
import { defined } from "./defined.ts";
import { approve, fakeGoogle, type FakeGoogle } from "./fake-google.ts";

/** A session on a fake Google, which may run in another process. */
export async function startGoogleSession(
  service: GoogleService,
  google: Pick<FakeGoogle, "endpoints" | "client">,
  log: (line: string) => void,
) {
  const dir = await mkdtemp(join(tmpdir(), "tomte-google-session-"));
  const db = migrate(new Database(":memory:"));
  const client = new Client({ name: "google-session", version: "1" });
  const stop = async () => {
    await client.close();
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
    const { authorizeUrl } = await integrations.connectOAuth(`catalog:${service}`, {
      clientId: google.client.id,
      clientSecret: google.client.secret,
    });
    const x = await approve(authorizeUrl);
    const card = await integrations.finishOAuth(x.state, { code: x.code });
    if (card.state !== "connected") throw new Error(`${service} is ${card.state}: ${card.error}`);
    const { googleServers } = await integrations.session();
    const [near, far] = InMemoryTransport.createLinkedPair();
    await defined(googleServers[service as string as ServerName]).instance.connect(far);
    await client.connect(near);
  } catch (e) {
    await stop();
    throw e;
  }
  return {
    /** Calls a tool of the service; throws when the call is an error. */
    async call(tool: string, args: Record<string, unknown>): Promise<string> {
      const r = await client.callTool({ name: tool, arguments: args });
      const text = (r.content as { text: string }[]).map((c) => c.text).join("\n");
      if (r.isError === true) throw new Error(text);
      return text;
    },
    stop,
  };
}

/** A Google Calendar session with a fake Google of its own. */
export async function startCalendarSession(log: (line: string) => void) {
  const google = fakeGoogle();
  try {
    const session = await startGoogleSession("google-calendar", google, log);
    return {
      ...session,
      google,
      async stop() {
        await session.stop();
        await google.stop();
      },
    };
  } catch (e) {
    await google.stop();
    throw e;
  }
}
