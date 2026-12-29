import type { GoogleService } from "@tomte/contract/events";

import type { DiscoveredTool } from "../store.ts";
import { VERBS, type VerbClass } from "../verbs.ts";
import { GoogleError, type GoogleCall, type GoogleTool } from "./client.ts";

/** The whole definition of one Google service. */
interface GoogleServiceSpec {
  /** Google's hosted MCP server. A token of the service is sent here and nowhere else. */
  url: string;
  /** The scopes the sign-in asks for, space-separated, without the `https://www.googleapis.com/auth/` prefix. */
  scope: string;
  /** Every tool a bot may see, with what it does to the owner's data. A tool Google adds stays hidden until it is listed here. */
  tools: Record<string, VerbClass>;
  /** A read that proves the sign-in works; throws when it does not. */
  verify(call: GoogleCall): Promise<void>;
}

export const GOOGLE_SERVICES: Record<GoogleService, GoogleServiceSpec> = {
  "google-calendar": {
    url: "https://calendarmcp.googleapis.com/mcp/v1",
    scope: "calendar.calendarlist.readonly calendar.events.freebusy calendar.events",
    tools: {
      list_events: "read",
      get_event: "read",
      list_calendars: "read",
      suggest_time: "read",
      search_events: "read",
      create_event: "organize",
      update_event: "organize",
      respond_to_event: "organize",
      delete_event: "delete",
    },
    verify: (call) => readOnce(call, "list_calendars", { pageSize: 1 }),
  },
};

async function readOnce(call: GoogleCall, tool: string, args: Record<string, unknown>) {
  const r = await call(tool, args);
  if (r.type === "complete" && r.isError)
    throw new GoogleError(400, `Google accepted the sign-in but refused to run ${tool}`);
}

const toolsOf = (service: GoogleService) => Object.entries(GOOGLE_SERVICES[service].tools);

/** Whether a tool of the service only reads; false for a tool that is not in its table. */
export const googleReadOnly = (service: GoogleService) => (tool: string) =>
  GOOGLE_SERVICES[service].tools[tool] === "read";

/**
 * The tools of a service as the tool store records them: the table decides which exist and what they do, `live` gives the
 * descriptions. A tool without one is stored with an empty description, which keeps the description stored before.
 */
export const googleTools = (
  service: GoogleService,
  live: readonly GoogleTool[] = [],
): DiscoveredTool[] =>
  toolsOf(service).map(([name, verb]) => ({
    name,
    description: live.find((t) => t.name === name)?.description ?? "",
    readOnly: VERBS[verb].readOnly,
    destructive: VERBS[verb].destructive,
    policy: VERBS[verb].policy,
  }));

/** The Google tools that are locked, as `mcp__<server>__<tool>` names; see `BUILTIN_LOCKED_TOOLS`. */
export const GOOGLE_LOCKED_TOOLS: readonly string[] = (
  Object.keys(GOOGLE_SERVICES) as GoogleService[]
).flatMap((service) =>
  toolsOf(service)
    .filter(([, verb]) => VERBS[verb].locked)
    .map(([name]) => `mcp__${service}__${name}`),
);
