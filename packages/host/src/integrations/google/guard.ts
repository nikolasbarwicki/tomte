import type { GoogleCall } from "./client.ts";

/** The call cannot be made as asked. The message is Tomte's own words for the bot, which can put its input right. */
export class ToolInputError extends Error {}

/** What Tomte does around the calls of one Google tool, so that the owner sees what a call will do and nothing else happens. */
export interface GoogleGuard {
  /** Arguments only Tomte fills in, with their JSON schemas. A bot sees them and may repeat them; they never go to Google. */
  adds?: Record<string, object>;
  /** Google's arguments that would do something the owner's card does not show. A bot does not see them, and a call with one is refused. */
  hides?: {
    arguments: readonly string[];
    /** One sentence after Google's description, which still names the arguments: what to do instead. */
    instead: string;
  };
  /** Before Tomte's card: the input the owner sees and approves. Throws ToolInputError when the call must not be offered. */
  prepare(call: GoogleCall, input: Record<string, unknown>): Promise<Record<string, unknown>>;
  /** Immediately before EVERY tools/call, the one after Google's prompt included: the arguments Google gets. */
  check(call: GoogleCall, input: Record<string, unknown>): Promise<Record<string, unknown>>;
}
