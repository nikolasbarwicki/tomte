import { expect, test } from "bun:test";

import type { Handoff, HandoffStore } from "../store.ts";
import { sentCardsFromTool, showSent } from "./card.ts";
import type { BotsToolContext } from "./context.ts";

const handoff = (over: Partial<Handoff> = {}): Handoff => ({
  id: "h1",
  requesterId: "req",
  assigneeId: "asg",
  title: "Export",
  brief: "Do it",
  status: "working",
  result: null,
  createdAt: 1,
  updatedAt: 2,
  ...over,
});

const names = (id: string) => (id === "asg" ? "Ada" : id === "req" ? "Bea" : undefined);

test("a sent card names the other bot, and an unknown bot is just a bot", () => {
  const shown: unknown[] = [];
  const ctx = {
    botId: "req",
    botName: names,
    show: (_botId: string, card: unknown) => shown.push([_botId, card]),
  } as BotsToolContext;
  showSent(ctx, handoff(), "please");
  showSent({ ...ctx, botId: "asg", botName: () => undefined }, handoff(), "done");
  expect(shown).toEqual([
    [
      "req",
      {
        type: "handoff",
        direction: "sent",
        bot: "Ada",
        botId: "asg",
        title: "Export",
        status: "working",
        text: "please",
      },
    ],
    [
      "asg",
      {
        type: "handoff",
        direction: "sent",
        bot: "A bot",
        botId: "req",
        title: "Export",
        status: "working",
        text: "done",
      },
    ],
  ]);
});

const deps = (
  found: Handoff | undefined,
  messages: { kind: "brief" | "message" | "result" | "failure" | "cancel"; text: string }[] = [],
) => ({
  handoffs: {
    get: () => found,
    messages: () => messages,
  } as unknown as HandoffStore,
  botName: names,
});

test("a hand-off tool call reads back as the card that was sent", () => {
  expect(
    sentCardsFromTool(
      "mcp__bots__hand_off",
      { to: "asg", title: "Export", brief: "Do it" },
      "req",
      deps(undefined),
    ),
  ).toEqual([
    {
      type: "handoff",
      direction: "sent",
      bot: "Ada",
      botId: "asg",
      title: "Export",
      status: "submitted",
      text: "Do it",
    },
  ]);
  expect(sentCardsFromTool("mcp__bots__hand_off", {}, "req", deps(undefined))[0]).toMatchObject({
    bot: "A bot",
    title: "",
    text: "",
  });
});

test("later tool calls use the stored handoff, and a missing one leaves no card", () => {
  const h = handoff();
  const withResult = deps(h, [
    { kind: "message", text: "working" },
    { kind: "result", text: "first" },
    { kind: "result", text: "final" },
  ]);
  expect(
    sentCardsFromTool("mcp__bots__complete_handoff", { handoff_id: "h1" }, "asg", withResult)[0],
  ).toMatchObject({
    bot: "Bea",
    status: "completed",
    text: "final",
  });
  expect(
    sentCardsFromTool(
      "mcp__bots__complete_handoff",
      { handoff_id: "h1", result: "fallback" },
      "asg",
      deps(h),
    )[0],
  ).toMatchObject({ text: "fallback" });
  expect(
    sentCardsFromTool(
      "mcp__bots__fail_handoff",
      { handoff_id: "h1", reason: "no" },
      "asg",
      deps(h),
    )[0],
  ).toMatchObject({
    status: "failed",
    text: "no",
  });
  expect(
    sentCardsFromTool("mcp__bots__cancel_handoff", { handoff_id: "h1" }, "req", deps(h))[0],
  ).toMatchObject({
    bot: "Ada",
    status: "canceled",
    text: "",
  });
  expect(
    sentCardsFromTool(
      "mcp__bots__handoff_message",
      { handoff_id: "h1", text: "ping" },
      "asg",
      deps(h),
    )[0],
  ).toMatchObject({ bot: "Bea", status: "input-required", text: "ping" });
  expect(
    sentCardsFromTool(
      "mcp__bots__handoff_message",
      { handoff_id: "h1", text: "pong" },
      "req",
      deps(h),
    )[0],
  ).toMatchObject({ bot: "Ada", status: "working", text: "pong" });
  expect(
    sentCardsFromTool("mcp__bots__complete_handoff", { handoff_id: "h1" }, "asg", deps(h))[0],
  ).toMatchObject({ text: "" });
  expect(sentCardsFromTool("mcp__bots__complete_handoff", {}, "asg", deps(undefined))).toEqual([]);
  expect(sentCardsFromTool("mcp__bots__other", { handoff_id: "h1" }, "req", deps(h))).toEqual([]);
});
