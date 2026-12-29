import type { HarnessCatalog } from "@tomte/contract/api";
import type {
  Bot,
  ChatMode,
  Presence,
  SourceEvent,
  WaitAction,
  WorkEvent,
} from "@tomte/contract/events";

import type { Item } from "@/host/transcript.ts";

/**
 * What the model chip says the bot runs on: the catalog's names ("Gemini 4 Neon · High"), just the model's name when it has no
 * efforts, and the raw ids while the catalog is not loaded or does not list the model.
 */
export function modelLabel(bot: Pick<Bot, "model" | "effort">, catalog?: HarnessCatalog): string {
  const model = catalog?.models.find((m) => m.id === bot.model);
  if (!model) return `${bot.model} · ${bot.effort}`;
  if (model.efforts.length === 0) return model.name;
  return `${model.name} · ${model.efforts.find((e) => e.id === bot.effort)?.name ?? bot.effort}`;
}

/** What the bot is doing for the chat: a background-tasks bot says it itself, a standard bot is working while its turn runs. */
export const livePresence = (
  mode: ChatMode,
  chat: { busy: boolean; presence: Presence },
): Presence => (mode === "background_tasks" ? chat.presence : chat.busy ? "working" : "idle");

type ItemKind = Exclude<SourceEvent["kind"], "progress">;

/** An open `question`, `blocked`, `failed`, `done`, `stopped` or `notice` event of one source: something that waits for the user. */
export type NeedsYouItem = {
  id: string;
  kind: ItemKind;
  /** The source's label. */
  source: string;
  title: string;
  options: string[];
  receivedAt: number;
};

/** The open bot's open items, oldest first. `undefined` work, or work of another bot (a switch still arriving), has none. */
export function needsYouItems(work: WorkEvent | undefined, botId: string): NeedsYouItem[] {
  if (work?.botId !== botId) return [];
  return work.sources
    .flatMap((s) =>
      s.events.flatMap((e) =>
        e.state === "open" && e.kind !== "progress"
          ? [
              {
                id: e.id,
                kind: e.kind,
                source: s.label,
                title: e.title,
                options: e.options ?? [],
                receivedAt: e.receivedAt,
              },
            ]
          : [],
      ),
    )
    .sort((a, b) => a.receivedAt - b.receivedAt);
}

/** A button of a request card: `value` is what the host's answer route takes (a wait's action id, "allow" or "deny", or an option's text). */
export type RequestAction = { label: string; value: string };

/** A card in the chat the bot is blocked on, unresolved: a `wait`, an `approve`, a `google_confirmation` or an `ask`. */
export type RequestRow = {
  kind: "wait" | "approve" | "google_confirmation" | "ask";
  /** The card's id, also its wait's id on the host. */
  id: string;
  /** What kind of request it is: "Takeover", "Approval" or "Question". */
  label: string;
  title: string;
  /** Who gets what an approval sends (`recipientsLine`), because the row can be allowed without its card in view. */
  recipients?: string | undefined;
  /** The card's own buttons. A question without options has none: it is answered in its card. */
  actions: RequestAction[];
};

/** One row of the Needs you bar: an external item, or a request card of the chat. */
export type NeedsYouRow =
  | { type: "event"; item: NeedsYouItem }
  | { type: "request"; request: RequestRow };

const WAIT_LABELS: Record<string, string> = { takeover: "Takeover", approval: "Approval" };

/** The request a transcript item is while it is unresolved; none for a resolved or expired card, or any other item. */
function requestOf(item: Item): RequestRow | undefined {
  switch (item.kind) {
    case "approve":
      return item.answer !== undefined
        ? undefined
        : {
            kind: "approve",
            id: item.id,
            label: "Approval",
            title: `Allow ${item.tool}?`,
            recipients: recipientsLine(item.input),
            actions: item.actions.map((a) => ({ label: a.label, value: a.id })),
          };
    case "google_confirmation":
      return item.answer !== undefined
        ? undefined
        : {
            kind: "google_confirmation",
            id: item.id,
            label: "Approval",
            title: `Google asks: ${item.question}`,
            recipients: recipientsLine(item.input),
            actions: item.actions.map((a) => ({ label: a.label, value: a.id })),
          };
    case "ask":
      return item.answer !== undefined || item.expired
        ? undefined
        : {
            kind: "ask",
            id: item.id,
            label: "Question",
            title: item.question,
            actions: (item.options ?? []).map((o) => ({ label: o, value: o })),
          };
    case "wait":
      return item.resolved !== undefined
        ? undefined
        : {
            kind: "wait",
            id: item.id,
            label: WAIT_LABELS[item.waitKind] ?? item.waitKind,
            title: (item.waitKind === "takeover" && item.detail) || item.title,
            actions: item.actions.map((a) => ({ label: a.label, value: a.id })),
          };
    default:
      return undefined;
  }
}

/**
 * What the Needs you bar lists: the open external items, oldest first, then the unresolved request cards of the chat in the
 * order they came. A question about an external event is that event's item and is not listed again while the item is open.
 */
export function needsYouRows(
  work: WorkEvent | undefined,
  botId: string,
  chat: Item[],
): NeedsYouRow[] {
  const events = needsYouItems(work, botId);
  const open = new Set(events.map((i) => i.id));
  const requests = chat.flatMap((item): RequestRow[] => {
    if (item.kind === "ask" && item.eventId !== undefined && open.has(item.eventId)) return [];
    const request = requestOf(item);
    return request ? [request] : [];
  });
  return [
    ...events.map((item): NeedsYouRow => ({ type: "event", item })),
    ...requests.map((request): NeedsYouRow => ({ type: "request", request })),
  ];
}

/** The id of the transcript element that holds a request card, which the bar scrolls to. */
export const cardElementId = (requestId: string) => `card-${requestId}`;

/** The labels of what the rows are, each once, in row order: an item's source, a request's kind. */
export const rowLabels = (rows: NeedsYouRow[]): string[] => [
  ...new Set(rows.map((r) => (r.type === "event" ? r.item.source : r.request.label))),
];

/** What an answered approval card reads: the past tense of the button picked. `cancelled` and `expired` are the host's own words. */
export function approvalAnswerLabel(answer: string): string {
  switch (answer) {
    case "allow":
      return "Allowed";
    case "allow_always":
      return "Always allowed";
    case "deny":
      return "Denied";
    default:
      return answer;
  }
}

const RECIPIENT_FIELDS = [
  ["to", "To"],
  ["cc", "Cc"],
  ["bcc", "Bcc"],
] as const;

const parseJson = (text: string): unknown => {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
};

const fieldsOf = (v: unknown): Record<string, unknown> =>
  typeof v === "object" && v !== null ? (v as Record<string, unknown>) : {};

/**
 * Who gets what a call sends, in one line, such as `To: a@example.test · Bcc: b@example.test`: from the card's input, a call's arguments
 * as JSON, and from the content of a saved draft, which the host puts under `expected`. The people of the message a reply is about
 * (`original`) are not among them. Undefined when the input names nobody.
 */
export function recipientsLine(input: string): string | undefined {
  const call = fieldsOf(parseJson(input));
  const sources = [call, fieldsOf(call.expected)];
  const parts = RECIPIENT_FIELDS.flatMap(([field, label]) => {
    const names = sources
      .flatMap((s) => s[field] ?? [])
      .filter((v): v is string => typeof v === "string" && v.trim() !== "");
    return names.length ? [`${label}: ${names.join(", ")}`] : [];
  });
  return parts.length ? parts.join(" · ") : undefined;
}

export type ApprovalButton = WaitAction & {
  /** The card's main button, the one the host listed first. */
  main: boolean;
  /** A Deny carries the one-line note the user typed beside it. */
  takesNote: boolean;
};

/**
 * The card's buttons, from the actions the host stored with the wait. The host's "Always allow <tool> for this bot" repeats the
 * tool the card's title already names, and a tool name can be long enough to crowd the row, so the card says it without the name.
 */
export const approvalButtons = (actions: WaitAction[]): ApprovalButton[] =>
  actions.map((a, i) => ({
    ...a,
    ...(a.id === "allow_always" && { label: "Always allow for this bot" }),
    main: i === 0,
    takesNote: a.id === "deny",
  }));
