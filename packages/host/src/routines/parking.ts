import type { HostDelegate } from "../bots/index.ts";
import type { CallDecision } from "../harness/index.ts";
import { canonicalInput } from "../platform/canonical.ts";
import { approvalActions, googleConfirmation, type Waits } from "../waits/index.ts";

/** What of the human waits a parked request needs. */
export type ParkingWaits = Pick<
  Waits,
  "open" | "consumeApproval" | "takeConfirmation" | "admitConfirmed"
>;

/**
 * Answers a bot's question, tool approval or Google confirmation during a routine run, when nobody is watching: it stores the request
 * as a human wait and returns at once. The run's turn then ends on its own (`createRoutines`), the run parks, and the owner's answer
 * reaches the session as a message. A tool the owner already allowed for exactly this input is allowed once, which is how a resumed run
 * gets past the approval it parked on. So is one call for each usable Google confirmation of exactly this input: the owner saw this
 * tool's card before Google asked, and the call that follows uses the confirmation up.
 */
export function parkingDelegate(
  waits: ParkingWaits,
  botId: string,
  locked: (tool: string) => boolean,
): Required<HostDelegate> {
  return {
    askUser: async (question, options) => {
      waits.open(botId, {
        kind: "question",
        payload: { question, ...(options && { options }) },
        actions: [],
      });
      return "Your question was sent to the owner, who is not watching this run. The answer will arrive later as a message in this conversation. End your turn now: do not guess, do not ask again and do not wait.";
    },
    approve: async (tool, input, reason, once): Promise<CallDecision> => {
      if (waits.consumeApproval(botId, tool, input) || waits.admitConfirmed(botId, tool, input))
        return { allow: true, input };
      waits.open(botId, {
        kind: "tool_approval",
        payload: { tool, input, canonical: canonicalInput(input), reason },
        actions: approvalActions(tool, once === true || locked(tool)),
      });
      return {
        allow: false,
        parked: true,
        message: `The request to use ${tool} was sent to the owner, who is not watching this run. It was not allowed yet. End your turn now: do not retry and do not work around it. The answer will arrive later as a message in this conversation.`,
      };
    },
    attended: () => false,
    confirmations: {
      take: (tool, input) => waits.takeConfirmation(botId, tool, input),
      ask: async (c) => {
        waits.open(botId, googleConfirmation(c));
        return {
          allowed: false,
          message: `Google wants the owner's approval for ${c.tool}. The request was sent to the owner, who is not watching this run. Nothing was run. End your turn now: do not retry and do not work around it. The answer will arrive later as a message in this conversation.`,
        };
      },
    },
  };
}
