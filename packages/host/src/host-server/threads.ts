import type { Bot, MemoryScope } from "@tomte/contract/events";

import { openThread, type BotThread, type HostDelegate, type ThreadEnv } from "../bots/index.ts";
import { servedCall, type CallDecision } from "../harness/index.ts";
import type { GoogleConfirmations } from "../integrations/index.ts";

export interface ThreadHooks {
  onMemory: (scope: MemoryScope, text: string) => void;
  /** True while a routine turn runs: questions, approvals and Google's confirmations then park the run (`park`) instead of waiting for the user. */
  unattended(): boolean;
  /** Answers a question, an approval or a Google confirmation during a routine turn, which parks the run. */
  park: Required<HostDelegate>;
  /** The external event a question is about: `claimed` when this bot's session was given it and it is still open, else undefined. */
  ownedEvent(claimed: string | undefined): string | undefined;
  /**
   * Shows the user a question and resolves with their answer, or with word that it comes later once `parked` aborts. `eventId` links
   * the question to the external event its answer closes.
   */
  askQuestion(
    q: { question: string; options?: string[]; eventId?: string },
    parked?: AbortSignal,
  ): Promise<string>;
  /** Shows the user a tool call to approve; an approval allows exactly the input shown. */
  askApproval(a: {
    tool: string;
    input: Record<string, unknown>;
    reason: string;
    /** Offers no lasting rule. */
    once: boolean;
    parked: AbortSignal | undefined;
  }): Promise<CallDecision>;
  /** Shows the user Google's own approval request for a call and resolves with their answer. */
  askConfirmation(
    c: Parameters<GoogleConfirmations["ask"]>[0],
    parked?: AbortSignal,
  ): ReturnType<GoogleConfirmations["ask"]>;
}

/** Decisions a bot session hands the host: a question, approval or Google confirmation becomes a card for the user, or is answered at once when no one is watching. */
export function hostDelegate(hooks: ThreadHooks): HostDelegate {
  return {
    askUser: (question, options, claimed) => {
      if (hooks.unattended()) return hooks.park.askUser(question, options);
      const eventId = hooks.ownedEvent(claimed);
      return hooks.askQuestion(
        { question, ...(options && { options }), ...(eventId && { eventId }) },
        servedCall(),
      );
    },
    approve: async (tool, input, reason, once): Promise<CallDecision> => {
      if (hooks.unattended()) return hooks.park.approve(tool, input, reason, once);
      return hooks.askApproval({ tool, input, reason, once: once === true, parked: servedCall() });
    },
    attended: () => !hooks.unattended(),
    confirmations: {
      take: (tool, input) => hooks.park.confirmations.take(tool, input),
      ask: (c) =>
        hooks.unattended()
          ? hooks.park.confirmations.ask(c)
          : hooks.askConfirmation(c, servedCall()),
    },
  };
}

export function openBotThread(
  env: ThreadEnv,
  bot: Bot,
  resume: boolean,
  hooks: ThreadHooks,
): BotThread {
  return openThread(env, bot, {
    resume,
    idleMs: 10 * 60_000,
    log: (l) => console.error(l),
    onMemory: hooks.onMemory,
    delegate: hostDelegate(hooks),
  });
}
