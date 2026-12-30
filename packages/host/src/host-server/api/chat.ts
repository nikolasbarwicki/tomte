import { Attachment, HarnessId } from "@tomte/contract/events";
import { z } from "zod";

import {
  attachmentExists,
  attachmentTags,
  botFilesPath,
  getBot,
  recordOwnerMessage,
} from "../../bots/index.ts";
import { withMentions, type Mention } from "../../handoffs/index.ts";
import { json } from "../http.ts";
import type { ApiContext, OpenChatRoutes } from "./context.ts";

const Send = z.object({
  text: z.string(),
  mentions: z.array(z.string()).default([]),
  /** Files and folders saved through `/api/files/attach` that the message carries. */
  attachments: z.array(Attachment).default([]),
  /** The needs-you item this message answers. The host resolves the bot's pending question about it, or else sends the message and closes the item once it reaches the bot. */
  eventId: z.string().min(1).optional(),
  /** With `eventId`: what a pending question about the item receives, when it is not the message itself (a chip's option). */
  answer: z.string().optional(),
});
const Id = z.object({ id: z.string() });
/** `note`: a line for the bot with the answer, which a Deny carries as the reason. */
const Answer = Id.extend({ value: z.string(), note: z.string().trim().max(500).optional() });
const Model = z.object({ model: z.string().min(1) });
const Effort = z.object({ effort: z.string().min(1) });
const Harness = z.object({ harness: HarnessId });

/** Routes that act on the chat the page shows. */
export function chatRoutes({
  dataRoot,
  db,
  chats,
  browser,
  routines,
  statusChanged,
}: ApiContext): OpenChatRoutes {
  return {
    "/api/send": async ({ res, parse }, chat) => {
      const { text, mentions: ids, attachments, eventId, answer } = parse(Send);
      const files = botFilesPath(dataRoot, chat.bot.id);
      const gone = attachments.find((a) => !attachmentExists(files, a));
      if (gone) return json(res, { error: `${gone.path} is not in the bot's files any more` }, 400);
      const mentions: Mention[] = [];
      for (const id of ids) {
        const target = id !== chat.bot.id ? getBot(dataRoot, id) : undefined;
        if (!target)
          return json(res, { error: `cannot mention ${id}: unknown bot or the open bot` }, 400);
        if (!mentions.some((m) => m.id === target.id))
          mentions.push({ id: target.id, name: target.name });
      }
      const sent = chats.send(
        chat.bot.id,
        [withMentions(text, mentions), ...attachmentTags(files, attachments)]
          .filter(Boolean)
          .join("\n"),
        text,
        { mentions, attachments },
        eventId,
        answer,
      );
      if (sent.outcome === "refused") return json(res, { error: sent.reason }, 409);
      // When the owner last wrote to each bot chooses the harness of a new one.
      recordOwnerMessage(db, chat.bot.id, Date.now());
      if (sent.outcome === "queued")
        return json(res, { ok: true, outcome: "queued", queued: sent.queued });
      json(res, { ok: true, outcome: sent.outcome });
    },
    "/api/send/cancel": async ({ res, parse }) => {
      if (chats.cancelQueued(parse(Id).id)) return json(res, { ok: true });
      return json(res, { error: "that message already reached the bot" }, 404);
    },
    "/api/answer": async ({ res, parse }) => {
      const { id, value, note } = parse(Answer);
      if (chats.answer(id, value, note || undefined)) return json(res, { ok: true });
      return json(res, { error: "no such question" }, 404);
    },
    "/api/model": async ({ res, parse }, chat) => {
      const refused = await chat.setModel(parse(Model).model);
      return refused ? json(res, { error: refused }, 400) : json(res, { ok: true });
    },
    "/api/effort": async ({ res, parse }, chat) => {
      const refused = await chat.setEffort(parse(Effort).effort);
      return refused ? json(res, { error: refused }, 400) : json(res, { ok: true });
    },
    "/api/harness": async ({ res, parse }, chat) => {
      const { harness } = parse(Harness);
      if (harness === chat.bot.harness) return json(res, { ok: true });
      const refused = await chat.setHarness(harness);
      if (refused) return json(res, { error: refused }, 409);
      statusChanged();
      routines.sessionEnded(chat.bot.id);
      browser.cancelTakeover(chat.bot.id, "a new session started");
      return json(res, { ok: true });
    },
    "/api/session/new": async ({ res }, chat) => {
      if (!chat.newSession())
        return json(res, { error: "a turn is running; wait for it to finish" }, 409);
      routines.sessionEnded(chat.bot.id);
      browser.cancelTakeover(chat.bot.id, "a new session started");
      return json(res, { ok: true });
    },
  };
}
