// The mailbox behind the fake Google's Gmail server (`fake-google-mcp.ts`): drafts and messages that `get_draft`, `get_message` and the
// tools that write and send read and change, in the shapes and formats Google's tools answer with. A tool it does not know has no answer
// here, and the server gives its default one.

interface FakeMail {
  id: string;
  threadId?: string;
  sender?: string;
  toRecipients?: string[];
  ccRecipients?: string[];
  bccRecipients?: string[];
  subject?: string;
  date?: string;
  plaintextBody?: string;
  htmlBody?: string;
  attachments?: { filename?: string; mimeType?: string }[];
  viewUrl?: string;
}

/** A mail as its recipients got it: a draft's content, or what the call said. */
export interface FakeSent {
  tool: string;
  args: Record<string, unknown>;
  draft?: FakeMail;
}

export interface FakeGmail {
  /** Saves a draft, in place of one with its id. */
  draft(d: FakeMail): void;
  message(m: FakeMail): void;
  drafts(): FakeMail[];
  sent(): FakeSent[];
}

const viewUrl = (kind: string, id: string) => `https://mail.google.com/mail/u/0/#${kind}/${id}`;

/** `mail` in one of Google's message formats. PLAIN_TEXT is the default: no HTML body, but its text when the mail has no other. */
function inFormat(mail: FakeMail, format: unknown): object {
  const { plaintextBody, htmlBody, attachments, ...headers } = mail;
  if (format === "RAW")
    return { id: mail.id, raw: `Subject: ${mail.subject ?? ""}\r\n\r\n${plaintextBody ?? ""}` };
  if (format === "MINIMAL" || format === "METADATA_ONLY") return headers;
  const full = format === "FULL_CONTENT";
  const text = plaintextBody ?? (full ? undefined : htmlBody?.replace(/<[^>]+>/g, ""));
  return {
    ...headers,
    ...(text !== undefined && { plaintextBody: text }),
    ...(full && htmlBody !== undefined && { htmlBody }),
    ...(attachments && { attachments }),
  };
}

const answer = (data: object) => ({
  content: [{ type: "text", text: JSON.stringify(data) }],
  structuredContent: data,
});
const refusal = (code: number, status: string, message: string) => ({
  content: [{ type: "text", text: message }],
  isError: true,
  _meta: { "google.com/error": { code, status, message } },
});
const NOT_FOUND = refusal(404, "NOT_FOUND", "Requested entity was not found.");

export function fakeGmail(): FakeGmail & {
  run(tool: string, args: Record<string, unknown>): object | undefined;
} {
  const drafts = new Map<string, FakeMail>();
  const messages = new Map<string, FakeMail>();
  const sent: FakeSent[] = [];
  let made = 0;

  const saved = (d: FakeMail) => {
    drafts.set(d.id, d);
    return answer({ id: d.id, threadId: d.threadId, viewUrl: d.viewUrl });
  };
  const withUrl = (kind: string, m: FakeMail): FakeMail => ({
    threadId: `${m.id}-thread`,
    viewUrl: viewUrl(kind, m.id),
    ...m,
  });
  /** The fields a draft tool was given, under the names a draft has. */
  const written = (args: Record<string, unknown>) =>
    Object.fromEntries(
      [
        ["toRecipients", args.to],
        ["ccRecipients", args.cc],
        ["bccRecipients", args.bcc],
        ["subject", args.subject],
        ["plaintextBody", args.body],
        ["htmlBody", args.htmlBody],
      ].filter(([, v]) => v !== undefined),
    ) as Partial<FakeMail>;

  return {
    draft: (d) => void drafts.set(d.id, withUrl("drafts", d)),
    message: (m) => void messages.set(m.id, withUrl("all", m)),
    drafts: () => [...drafts.values()],
    sent: () => sent,

    run(tool, args) {
      switch (tool) {
        case "list_labels":
          return answer({ labels: [{ id: "INBOX", name: "INBOX", type: "SYSTEM" }] });
        case "list_drafts":
          return answer({ drafts: [...drafts.values()].map((d) => inFormat(d, "PLAIN_TEXT")) });
        case "get_draft": {
          const d = drafts.get(String(args.draftId));
          if (!d) return NOT_FOUND;
          if (args.messageFormat === "RAW" && d.attachments?.length)
            return refusal(400, "INVALID_ARGUMENT", "RAW is not supported for this draft.");
          // A draft's attachments are not part of Google's answer.
          const { attachments: _, ...shown } = d;
          return answer(inFormat(shown, args.messageFormat));
        }
        case "create_draft":
          return saved(withUrl("drafts", { id: `r-made-${++made}`, ...written(args) }));
        case "update_draft": {
          const d = drafts.get(String(args.draftId));
          if (!d) return NOT_FOUND;
          const { attachments: _, ...kept } = d;
          return saved({ ...kept, ...written(args) });
        }
        case "get_message": {
          const m = messages.get(String(args.messageId));
          return m ? answer(inFormat(m, args.messageFormat)) : NOT_FOUND;
        }
        case "get_thread": {
          const found = [...messages.values()].filter((m) => m.threadId === args.threadId);
          return found.length
            ? answer({
                id: args.threadId,
                messages: found.map((m) => inFormat(m, args.messageFormat)),
              })
            : NOT_FOUND;
        }
        case "send_message": {
          const draft = drafts.get(String(args.draftId));
          if (args.draftId !== undefined && !draft) return NOT_FOUND;
          if (draft) drafts.delete(draft.id);
          sent.push({ tool, args, ...(draft && { draft }) });
          return answer({ id: `sent-${sent.length}` });
        }
        case "reply":
        case "forward":
          sent.push({ tool, args });
          return answer({ id: `sent-${sent.length}` });
        default:
          return undefined;
      }
    },
  };
}
