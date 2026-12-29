// Signing a whole-host test in to a hosted Google service of the fake Google, and the steps of a fake CLI turn that calls its tools.
import type { GoogleService } from "@tomte/contract/events";

import { defined } from "./defined.ts";
import type { FakeGoogle } from "./fake-google.ts";
import type { HandoffHost } from "./test-host.ts";

/** Does what the web page does on Connect, then what Google's redirect does. Returns the integration's id. */
export async function connectGoogle(
  host: HandoffHost,
  google: FakeGoogle,
  service: GoogleService,
): Promise<string> {
  const started = await host.ui("/api/integrations/connect-oauth", {
    id: `catalog:${service}`,
    clientId: google.client.id,
    clientSecret: google.client.secret,
  });
  const { authorizeUrl } = (await started.json()) as { authorizeUrl: string };
  const x = await google.approve(authorizeUrl);
  const back = await fetch(
    `${host.clientUrl}/oauth/callback?code=${x.code}&state=${encodeURIComponent(x.state)}`,
  );
  const listed = (await (await host.ui("/api/integrations/list", {})).json()) as {
    id: string;
    catalogId: string | null;
    state: string;
  }[];
  const card = defined(
    listed.find((i) => i.catalogId === service),
    `integration ${service}`,
  );
  if (back.status !== 200 || card.state !== "connected")
    throw new Error(`${service} did not connect: HTTP ${back.status}, ${card.state}`);
  return card.id;
}

/**
 * The fake CLI's step for a tool call as the real CLI makes it: it asks for permission and calls only once allowed. `agent` is the
 * background agent that calls.
 */
export const googleCall = (
  service: GoogleService,
  tool: string,
  args: Record<string, unknown>,
  agent?: string,
) => ({
  canUseTool: {
    tool_name: `mcp__${service}__${tool}`,
    input: args,
    ...(agent !== undefined && { agent_id: agent }),
    ifAllowed: [{ mcp: { server: service, tool, args } }],
  },
});
