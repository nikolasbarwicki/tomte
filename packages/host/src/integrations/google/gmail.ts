import { isDeepStrictEqual } from "node:util";

import { z } from "zod";

import { stripInvisible } from "../../platform/untrusted-text.ts";
import { GoogleError, safeGoogleText, type GoogleCall, type GoogleResult } from "./client.ts";
import { ToolInputError, type GoogleGuard } from "./guard.ts";

const addresses = z.array(z.string()).optional();

/** Google leaves out a field that is empty. */
const Draft = z.object({
  id: z.string().min(1),
  threadId: z.string().optional(),
  sender: z.string().optional(),
  toRecipients: addresses,
  ccRecipients: addresses,
  bccRecipients: addresses,
  subject: z.string().optional(),
  plaintextBody: z.string().optional(),
  htmlBody: z.string().optional(),
  viewUrl: z
    .string()
    .regex(/^https:\/\/\S+$/)
    .optional()
    .catch(undefined),
});
type Draft = z.infer<typeof Draft>;

const RawDraft = z.object({ raw: z.string().min(1) });

const Message = z.object({
  id: z.string().min(1),
  sender: z.string().optional(),
  toRecipients: addresses,
  ccRecipients: addresses,
  subject: z.string().optional(),
  date: z.string().optional(),
  plaintextBody: z.string().optional(),
  htmlBody: z.string().optional(),
  attachments: z.array(z.object({ filename: z.string().optional() })).optional(),
});

/** The structured answer of a read; throws a GoogleError when there is none. */
function answerOf<T>(r: GoogleResult, tool: string, shape: z.ZodType<T>): T {
  if (r.type === "confirm")
    throw new GoogleError(400, `Google wants an approval to run ${tool}, which only reads`);
  if (r.isError)
    throw new GoogleError(
      // The client throws every 401 about the sign-in itself; one that is left is a policy denial, which a new sign-in does not fix.
      r.code === 401 ? 403 : (r.code ?? 400),
      `Google refused to run ${tool}`,
      undefined,
      safeGoogleText(r.text),
    );
  const parsed = shape.safeParse(r.data);
  if (!parsed.success) throw new GoogleError(0, `Google's answer to ${tool} could not be read`);
  return parsed.data;
}

const readDraft = async (call: GoogleCall, draftId: string) =>
  answerOf(await call("get_draft", { draftId, messageFormat: "FULL_CONTENT" }), "get_draft", Draft);

/**
 * Whether the draft is its text and nothing more. `get_draft` never lists attachments, but Google hands out the RAW form only of a
 * draft without attachments, inline images or a complex body, and refuses it as an invalid argument for any other. Any other failure
 * says nothing about the draft and is thrown.
 */
async function isTextOnly(call: GoogleCall, draftId: string): Promise<boolean> {
  let r: GoogleResult;
  try {
    r = await call("get_draft", { draftId, messageFormat: "RAW" });
  } catch (e) {
    if (e instanceof GoogleError && e.invalidArgument) return false;
    throw e;
  }
  if (r.type === "complete" && r.isError && (r.code ?? 400) === 400) return false;
  answerOf(r, "get_draft", RawDraft);
  return true;
}

const notTextOnly = (draft: Draft, outcome: string) =>
  new ToolInputError(
    `This draft has attachments, inline images or a body Tomte cannot read in full, so ${outcome} Ask the owner to do it in Gmail: ${draft.viewUrl ?? "the draft is under Drafts"}`,
  );

/** What the owner approves when a draft is sent, as Google gives it: nothing is cut or tidied. */
async function draftToSend(call: GoogleCall, draftId: string): Promise<Record<string, unknown>> {
  const [draft, textOnly] = await Promise.all([
    readDraft(call, draftId),
    isTextOnly(call, draftId),
  ]);
  if (!textOnly) throw notTextOnly(draft, "Tomte does not send it.");
  const shown = {
    from: draft.sender,
    to: draft.toRecipients,
    cc: draft.ccRecipients,
    bcc: draft.bccRecipients,
    subject: draft.subject,
    body: draft.plaintextBody,
    htmlBody: draft.htmlBody,
    threadId: draft.threadId,
  };
  return Object.fromEntries(Object.entries(shown).filter(([, v]) => v !== undefined));
}

const without = (input: Record<string, unknown>, name: string) =>
  Object.fromEntries(Object.entries(input).filter(([k]) => k !== name));

const isText = (v: unknown): v is string => typeof v === "string" && v.trim() !== "";

function idIn(input: Record<string, unknown>, name: string): string {
  const id = input[name];
  if (!isText(id)) throw new ToolInputError(`Give the ${name}. Nothing was run.`);
  return id;
}

/** Google ignores every other field next to a draftId, so a card that showed one would show what is not sent. */
function onlyDraftId(message: Record<string, unknown>): string {
  const others = Object.keys(message).filter((k) => k !== "draftId");
  if (others.length)
    throw new ToolInputError(
      `A draft is sent as it is saved: leave out ${others.join(", ")}, or change the draft with update_draft first. Nothing was sent.`,
    );
  return idIn(message, "draftId");
}

const namesSomeone = (input: Record<string, unknown>, fields: readonly string[]) =>
  fields.some((k) => {
    const list = input[k];
    return Array.isArray(list) && list.some(isText);
  });

function requireNewMessage(message: Record<string, unknown>) {
  const missing = [
    ...(namesSomeone(message, ["to", "cc", "bcc"]) ? [] : ["a recipient"]),
    ...(isText(message.subject) ? [] : ["a subject"]),
    ...(isText(message.body) || isText(message.htmlBody) ? [] : ["a body"]),
  ];
  if (missing.length)
    throw new ToolInputError(
      `State ${missing.join(", ")} for a new message, or give only the draftId of a saved draft. Nothing was sent.`,
    );
}

const filledIn = (what: string) => ({
  type: "object",
  description: `${what} Tomte fills this in for the owner's approval. Leave it out, or repeat it unchanged when you were told to repeat an approved call.`,
});

const sendMessage: GoogleGuard = {
  takes: [
    "draftId",
    "to",
    "cc",
    "bcc",
    "subject",
    "body",
    "htmlBody",
    "replyThreadId",
    "replyToMessageId",
  ],
  instead: "Tomte does not offer includeSignature: write any signature into the body yourself.",
  adds: { expected: filledIn("The content of the draft that draftId names.") },
  async prepare(call, input) {
    const message = without(input, "expected");
    if (message.draftId === undefined) {
      requireNewMessage(message);
      return message;
    }
    return { ...message, expected: await draftToSend(call, onlyDraftId(message)) };
  },
  async check(call, input) {
    const message = without(input, "expected");
    if (message.draftId === undefined) {
      requireNewMessage(message);
      return message;
    }
    const draftId = onlyDraftId(message);
    if (input.expected === undefined)
      throw new ToolInputError(
        "The owner has not seen what this draft says. Nothing was sent. Call send_message again with only the draftId.",
      );
    if (!isDeepStrictEqual(input.expected, await draftToSend(call, draftId)))
      throw new ToolInputError(
        "The draft changed after the owner approved it. Nothing was sent. Call send_message again with only the draftId, so the owner sees the draft as it is now.",
      );
    return { draftId };
  },
};

/** Who gets a reply or a forward must be in the call: Google's own choice of recipients is not on the card. */
function requireRecipient(input: Record<string, unknown>, fields: readonly string[]) {
  if (!namesSomeone(input, fields))
    throw new ToolInputError(`Name who gets this mail in ${fields.join(", ")}. Nothing was sent.`);
}

/** The text of a message as a forward sends it on. An HTML body can say something else than the plain text, so both are shown. */
const forwardedText = ({ plaintextBody, htmlBody }: z.infer<typeof Message>) => ({
  ...((plaintextBody !== undefined || htmlBody === undefined) && {
    body: stripInvisible(plaintextBody ?? "(Google gave no text)"),
  }),
  ...(htmlBody !== undefined && { htmlBody: stripInvisible(htmlBody) }),
});

/** For a tool whose input names the message it works on only by id. A message never changes, so it is read once, for the card. */
const showsOriginal = (o: {
  takes: readonly string[];
  instead: string;
  /** The arguments of which one has to name a recipient. */
  recipients: readonly string[];
  /** Whether the message itself is sent on, so that the card shows its text too. */
  forwards: boolean;
}): GoogleGuard => ({
  takes: o.takes,
  instead: o.instead,
  adds: { original: filledIn("The message that messageId names.") },
  async prepare(call, input) {
    const rest = without(input, "original");
    requireRecipient(rest, o.recipients);
    const m = answerOf(
      await call("get_message", {
        messageId: idIn(rest, "messageId"),
        messageFormat: o.forwards ? "FULL_CONTENT" : "PLAIN_TEXT",
      }),
      "get_message",
      Message,
    );
    const visible = (text = "") => stripInvisible(text);
    return {
      ...rest,
      original: {
        from: visible(m.sender),
        to: (m.toRecipients ?? []).map(visible),
        cc: (m.ccRecipients ?? []).map(visible),
        subject: visible(m.subject),
        date: visible(m.date),
        attachments: (m.attachments ?? []).map((a) => visible(a.filename ?? "(no name)")),
        ...(o.forwards && forwardedText(m)),
      },
    };
  },
  async check(_call, input) {
    requireRecipient(input, o.recipients);
    if (typeof input.original !== "object" || input.original === null)
      throw new ToolInputError(
        "The owner has not seen the message this is about. Nothing was sent. Call the tool again without original.",
      );
    return without(input, "original");
  },
});

/** An update writes the whole draft again without its attachments, so it is made only for a draft that has none. */
async function keepsAttachments(call: GoogleCall, input: Record<string, unknown>) {
  const draftId = idIn(input, "draftId");
  if (!(await isTextOnly(call, draftId)))
    throw notTextOnly(await readDraft(call, draftId), "an update would drop them.");
  return input;
}

export const GMAIL_GUARDS: Record<string, GoogleGuard> = {
  send_message: sendMessage,
  reply: showsOriginal({
    takes: ["messageId", "to", "cc", "bcc", "body", "htmlBody"],
    instead:
      "Tomte does not offer replyAll or includeSignature: name everyone who gets the reply in to and cc, and write any signature into the body yourself.",
    recipients: ["to"],
    forwards: false,
  }),
  forward: showsOriginal({
    takes: ["messageId", "to", "cc", "bcc", "forwardText", "htmlBody"],
    instead:
      "Tomte does not offer includeSignature: write any signature into forwardText or htmlBody yourself.",
    recipients: ["to", "cc", "bcc"],
    forwards: true,
  }),
  update_draft: {
    takes: ["draftId", "to", "cc", "bcc", "subject", "body", "htmlBody"],
    prepare: keepsAttachments,
    check: keepsAttachments,
  },
};
