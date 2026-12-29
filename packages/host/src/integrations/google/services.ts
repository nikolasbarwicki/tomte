import type { GoogleService } from "@tomte/contract/events";

import type { DiscoveredTool } from "../store.ts";
import { VERBS, type VerbClass } from "../verbs.ts";
import { GoogleError, type GoogleCall, type GoogleTool } from "./client.ts";
import { GMAIL_GUARDS } from "./gmail.ts";
import type { GoogleGuard } from "./guard.ts";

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
  /** What Tomte does around the calls of single tools, by tool name. */
  guards?: Record<string, GoogleGuard>;
}

export const GOOGLE_SERVICES: Record<GoogleService, GoogleServiceSpec> = {
  gmail: {
    url: "https://gmailmcp.googleapis.com/mcp/v1",
    scope: "gmail.modify",
    tools: {
      search_threads: "read",
      get_thread: "read",
      get_message: "read",
      list_drafts: "read",
      get_draft: "read",
      list_labels: "read",
      create_draft: "draft",
      update_draft: "draft",
      label_thread: "organize",
      unlabel_thread: "organize",
      label_message: "organize",
      unlabel_message: "organize",
      update_message_labels: "organize",
      create_label: "organize",
      update_label: "organize",
      untrash_thread: "organize",
      untrash_message: "organize",
      mark_thread_spam: "organize",
      unmark_thread_spam: "organize",
      mark_message_spam: "organize",
      unmark_message_spam: "organize",
      trash_thread: "delete",
      trash_message: "delete",
      send_message: "send",
      reply: "send",
      forward: "send",
    },
    verify: (call) => readOnce(call, "list_labels", {}),
    guards: GMAIL_GUARDS,
  },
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
  "google-drive": {
    url: "https://drivemcp.googleapis.com/mcp/v1",
    scope: "drive.readonly drive.file",
    tools: {
      search_files: "read",
      list_recent_files: "read",
      get_file_metadata: "read",
      get_file_permissions: "read",
      get_shared_drive_metadata: "read",
      list_file_revisions: "read",
      list_shared_drives: "read",
      read_file_content: "read",
      download_file_content: "read",
      create_file: "organize",
      copy_file: "organize",
      update_file: "delete",
      upload_file_revision: "delete",
      add_comment_reply: "organize",
      resolve_comment_thread: "organize",
      request_access: "organize",
      share_file: "organize",
      trash_file: "delete",
    },
    verify: (call) => readOnce(call, "list_recent_files", { pageSize: 1 }),
  },
  "google-docs": {
    url: "https://docsmcp.googleapis.com/mcp/v1",
    scope: "drive.readonly drive.file documents",
    tools: { read_doc: "read", update_doc: "delete" },
    verify: (call) => readMissing(call, "read_doc", "documentId"),
  },
  "google-sheets": {
    url: "https://sheetsmcp.googleapis.com/mcp/v1",
    scope: "drive.readonly drive.file spreadsheets",
    tools: {
      get_spreadsheet: "read",
      get_values: "read",
      update_spreadsheet: "delete",
      update_values: "organize",
      update_formulas: "organize",
      append_values: "organize",
      insert_dimension: "organize",
      copy_sheet_to_another_spreadsheet: "organize",
      batch_clear_values: "delete",
    },
    verify: (call) => readMissing(call, "get_spreadsheet", "spreadsheetId"),
  },
};

const refusedToRun = (status: number, tool: string) =>
  new GoogleError(status, `Google accepted the sign-in but refused to run ${tool}`);

async function readOnce(call: GoogleCall, tool: string, args: Record<string, unknown>) {
  const r = await call(tool, args);
  if (r.type === "complete" && r.isError) throw refusedToRun(400, tool);
}

/** Shaped like the id of a Google file; no file has it. */
const MISSING_FILE_ID = "1TomteSignInCheckNoFileHasThisId000000000000";
/** The statuses that say nothing for the sign-in: no answer, a rejected token, a refusal, a timeout, a rate limit and a server failure. */
const provesNothing = (status: number) => [0, 401, 403, 408, 429].includes(status) || status >= 500;

/**
 * The sign-in check of a service without a tool that lists anything: every read needs a file's id, and the host knows none. It reads a
 * file that does not exist. Google checks the token, its scopes and the client before it runs a tool, so an answer of the tool itself,
 * such as "not found", proves the sign-in; ADR-0016 lists that as not yet confirmed with a signed-in account. So does a JSON-RPC error
 * over HTTP 200, whatever its code, unless it refuses the caller. A 403 stays a failure even if Google means the file by it, because a
 * missing scope, a refused client and a service that is off are 403 too.
 */
async function readMissing(call: GoogleCall, tool: string, idArgument: string) {
  try {
    const r = await call(tool, { [idArgument]: MISSING_FILE_ID });
    if (r.type === "complete" && r.code !== undefined && provesNothing(r.code))
      throw refusedToRun(r.code, tool);
  } catch (e) {
    if (!(e instanceof GoogleError) || e.unsent || e.callerRefused) throw e;
    if (e.rpcCode === undefined && provesNothing(e.status)) throw e;
  }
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

/**
 * The locked tools, as `mcp__<server>__<tool>` names: every call asks the owner, whatever the policy or the bot's always-allow rules
 * say. Derived from the tables, so no catalog entry or custom integration can lock one.
 */
export const GOOGLE_LOCKED_TOOLS: readonly string[] = (
  Object.keys(GOOGLE_SERVICES) as GoogleService[]
).flatMap((service) =>
  toolsOf(service)
    .filter(([, verb]) => VERBS[verb].locked)
    .map(([name]) => `mcp__${service}__${name}`),
);
