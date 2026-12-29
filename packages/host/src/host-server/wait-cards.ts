import type { Answered, CardItem, CardSource } from "../channels/index.ts";
import { showInvisible } from "../platform/untrusted-text.ts";
import type { Wait, Waits } from "../waits/index.ts";
import type { Chats } from "./chats.ts";

/**
 * How much of what an approval covers a card shows: the input, or Google's question and message with the input. Below the channel's own
 * card budget, which also holds the bot's name, the tool, the reason and the hint.
 */
const SHOWN_BUDGET = 2400;
const REASON_BUDGET = 400;
const QUESTION_BUDGET = 300;
/** How much of Google's message a card that cannot show everything keeps; the input gets the rest. */
const CUT_MESSAGE_BUDGET = 1200;
const NAME_BUDGET = 100;
const ANSWER_BUDGET = 200;

const TOO_LONG = "Input too long to show here. Open the web UI to approve.";
const CONFIRMATION_TOO_LONG =
  "This request is too long to show here in full. Open Tomte to allow it.";
const USE_BUTTONS = "use the buttons";
const GONE = "that wait is gone";

/** `text` cut to `max` characters with an ellipsis, never inside a surrogate pair; as it is when it fits. */
function cut(text: string, max: number): string {
  if (text.length <= max) return text;
  let end = max - 1;
  const last = text.charCodeAt(end - 1);
  if (last >= 0xd800 && last <= 0xdbff) end--;
  return `${text.slice(0, end)}…`;
}

const refused = (reason: string): Answered => ({ outcome: "refused", reason });

/**
 * A backslash escape; code; an image or a link; a bare address, which stays as it is; then bold and italic text with stars, and with
 * underscores, where those inside a word are the word's own.
 */
const INLINE_MARKDOWN = new RegExp(
  [
    /\\([!-/:-@[-`{-~])/,
    /`([^`]+)`/,
    /!?\[([^\]]*)\]\(([^()\s]+)\)/,
    /https?:\/\/[^\s*]+/,
    /\*\*(?=\S)(.+?)(?<=\S)\*\*(?!\*)/,
    /\*(?=[^\s*])(.+?)(?<=[^\s*])\*(?!\*)/,
    /(?<!\w)__(?=\S)(.+?)(?<=\S)__(?!\w)/,
    /(?<!\w)_(?=[^\s_])(.+?)(?<=[^\s_])_(?!\w)/,
  ]
    .map((r) => r.source)
    .join("|"),
  "g",
);

/**
 * Markdown as text for a channel that shows it as it is: the marks of headings, emphasis and code are dropped, a code fence leaves its
 * label, and a link shows its address after its label. Nothing else is, so no content is hidden, and the text is never longer than the
 * Markdown.
 */
function plainText(markdown: string): string {
  const inline = (s: string): string =>
    s.replace(
      INLINE_MARKDOWN,
      (all, escaped, code, label, url, bold, italic, boldScored, italicScored) => {
        if (escaped !== undefined) return escaped;
        if (code !== undefined) return code;
        if (url !== undefined)
          return label === "" || label === url ? url : `${inline(label)} (${url})`;
        const emphasized = bold ?? italic ?? boldScored ?? italicScored;
        return emphasized === undefined ? all : inline(emphasized);
      },
    );
  return markdown
    .split("\n")
    .filter((line) => !/^\s*`{3,}\s*$/.test(line))
    .map((line) =>
      inline(
        line
          .replace(/^\s*`{3,}\s*(?=[^`]+$)/, "")
          .replace(/^\s{0,3}#{1,6}\s+/, "")
          .replace(/^(\s*)[*+]\s+/, "$1- "),
      ),
    )
    .join("\n")
    .trim();
}

type Confirmation = Extract<Wait, { kind: "google_confirmation" }>;

/** The exact input an approval or a Google confirmation covers, as the web UI shows it. */
const inputOf = (w: Extract<Wait, { kind: "tool_approval" }> | Confirmation) =>
  showInvisible(JSON.stringify(w.payload.input, null, 2));

/**
 * What the owner is told when the card cannot show all of what they would allow: the input of an approval, or Google's question and
 * message together with the input. Nothing that lets the tool run is then offered. Undefined when the card shows it all.
 */
function tooLong(w: Wait): string | undefined {
  switch (w.kind) {
    case "tool_approval":
      return inputOf(w).length > SHOWN_BUDGET ? TOO_LONG : undefined;
    case "google_confirmation": {
      const { question, message } = w.payload;
      return question.length > QUESTION_BUDGET ||
        question.length + message.length + inputOf(w).length > SHOWN_BUDGET
        ? CONFIRMATION_TOO_LONG
        : undefined;
    }
    case "question":
    case "takeover":
      return undefined;
  }
}

/** Google's message and the call's input: in full when the card can show both, else each cut so that both fit. */
function confirmationText(w: Confirmation, full: boolean): string {
  const { question, tool, task } = w.payload;
  const message = full ? w.payload.message : cut(w.payload.message, CUT_MESSAGE_BUDGET);
  const input = full
    ? inputOf(w)
    : cut(inputOf(w), SHOWN_BUDGET - Math.min(question.length, QUESTION_BUDGET) - message.length);
  return `${plainText(message)}\n\nTool: ${tool}${task === undefined ? "" : `\nTask: ${task}`}\n\nInput:\n${input}`;
}

/** A question linked to an external event is answered by that event's own card (through `pendingAskFor`), so it gets none. */
const hasCard = (w: Wait) => !(w.kind === "question" && w.payload.eventId !== undefined);

/** Why a wait that is not open cannot be answered. */
function closedReason(w: Wait): string {
  if (w.state === "expired") return "that wait expired";
  if (w.state === "cancelled") return "that wait was cancelled";
  return "that wait is already handled";
}

/** What a card is edited to once its wait is closed. */
function outcomeOf(w: Wait): string {
  if (w.state === "expired") return "Expired";
  if (w.state === "cancelled") return "Cancelled";
  if (w.outcome === "timeout") return "Timed out";
  const label =
    w.actions.find((a) => a.id === w.outcome)?.label ?? cut(w.outcome ?? "", ANSWER_BUDGET);
  return `Answered: ${label}`;
}

/** The card's first line, which a closed card keeps. */
function headingOf(w: Wait, botName: string | undefined): string {
  const who = cut(botName ?? "A bot", NAME_BUDGET);
  switch (w.kind) {
    case "tool_approval":
      return `${who} · Allow ${w.payload.tool}?`;
    case "google_confirmation":
      return `${who} · Google asks: ${cut(w.payload.question, QUESTION_BUDGET)}`;
    case "question":
      return `${who} asks: ${w.payload.question}`;
    case "takeover":
      return `${who} needs you: ${w.payload.reason}`;
  }
}

function bodyOf(w: Wait): string | undefined {
  const long = tooLong(w);
  const closing = `${long === undefined ? "" : `\n\n${long}`}\n\nReply to this message to deny with a note.`;
  switch (w.kind) {
    case "tool_approval":
      return `Reason: ${cut(w.payload.reason, REASON_BUDGET)}\n\nInput:\n${cut(inputOf(w), SHOWN_BUDGET)}${closing}`;
    case "google_confirmation":
      return `${confirmationText(w, long === undefined)}${closing}`;
    case "takeover":
    case "question":
      return undefined;
  }
}

/** The buttons of a card. Each carries an index into the wait's stored actions or options, never their text. */
function buttonsOf(w: Wait): CardItem["buttons"] {
  if (w.kind === "question")
    return (w.payload.options ?? []).map((label, i) => ({ label, arg: String(i) }));
  const all = w.actions.map((a, i) => ({ label: a.label, arg: String(i), id: a.id }));
  const offered = tooLong(w) === undefined ? all : all.filter((b) => b.id === "deny");
  return offered.map(({ label, arg }) => ({ label, arg }));
}

/**
 * Human waits as card items (`wait`): a tool approval, a Google confirmation, an `ask_user` question and a takeover. The items are the
 * rows of `human_waits`, so a wait that opened while the host or a channel was down is sent when it is back, and one that closes any way
 * (answered here or on the web, cancelled, expired) has its card edited. An answer goes through the same function the web UI's routes use:
 * the host, not the channel, resumes a parked run.
 */
export function createWaitCards(d: {
  waits: Pick<Waits, "list" | "get" | "answer">;
  chats: Pick<Chats, "answer">;
  botName?: (botId: string) => string | undefined;
}): CardSource {
  const cardOf = (w: Wait): CardItem => {
    const body = bodyOf(w);
    return {
      id: w.id,
      botId: w.botId,
      openedAt: w.createdAt,
      heading: headingOf(w, d.botName?.(w.botId)),
      ...(body !== undefined && { body }),
      buttons: buttonsOf(w),
      reply: w.kind === "question",
      ...(w.kind === "takeover" && { panel: "browser" }),
    };
  };

  /** Answers as the web UI's routes do: a takeover straight to the waits, the others through the chats, which also acknowledge an event a question is about. */
  function answer(w: Wait, value: string, note?: string): Answered {
    const done = (w.kind === "takeover" ? d.waits : d.chats).answer(w.id, value, note);
    if (done) return { outcome: "answered" };
    const now = d.waits.get(w.id);
    return refused(now && now.state !== "open" ? closedReason(now) : GONE);
  }

  /** The open wait a card stands for, or the refusal to give when it is gone or closed. */
  function openWait(id: string): { wait: Wait } | { refusal: Answered } {
    const w = d.waits.get(id);
    if (!w || !hasCard(w)) return { refusal: refused(GONE) };
    return w.state === "open" ? { wait: w } : { refusal: refused(closedReason(w)) };
  }

  return {
    kind: "wait",
    prefix: "w",
    open: () => d.waits.list().filter(hasCard).map(cardOf),
    view(id) {
      const w = d.waits.get(id);
      if (!w || !hasCard(w)) return undefined;
      return w.state === "open"
        ? { open: true, item: cardOf(w) }
        : { open: false, heading: headingOf(w, d.botName?.(w.botId)), outcome: outcomeOf(w) };
    },
    async press(id, arg) {
      const found = openWait(id);
      if ("refusal" in found) return found.refusal;
      const { wait: w } = found;
      const index = /^\d+$/.test(arg) ? Number(arg) : -1;
      if (w.kind === "question") {
        const option = w.payload.options?.[index];
        return option === undefined ? refused("that button is out of date") : answer(w, option);
      }
      const action = w.actions[index];
      if (!action) return refused("that button is out of date");
      // A card that cut what it shows never had a button that lets the tool run, so one pressed anyway is a stale or forged callback.
      const long = tooLong(w);
      if (long !== undefined && action.id !== "deny") return refused(long);
      return answer(w, action.id);
    },
    async reply(id, text) {
      const found = openWait(id);
      if ("refusal" in found) return found.refusal;
      const { wait: w } = found;
      switch (w.kind) {
        // The owner's words are the note the bot receives with the denial; an approval is never changed from a channel.
        case "tool_approval":
        case "google_confirmation":
          return answer(w, "deny", text);
        case "question":
          return answer(w, text);
        case "takeover":
          return refused(USE_BUTTONS);
      }
    },
  };
}
