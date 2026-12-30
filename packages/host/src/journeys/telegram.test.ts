import { expect } from "bun:test";

import { fakeTelegram, type FakeCall } from "../testing/fake-telegram.ts";
import { journey, until } from "../testing/journey.ts";

const owner = { id: 4242, first_name: "Owner" };
const stranger = { id: 999, first_name: "Stranger" };
type Keyboard = { inline_keyboard: { text: string; callback_data?: string }[][] };

journey("Telegram hears the linked owner and nobody else", async (start) => {
  const tg = fakeTelegram();
  const host = await start({
    options: { telegram: { baseUrl: tg.url, sendSpacingMs: 0 } },
  });
  const botId = host.createBot("Ada");
  await host.ok("/api/open", { botId });
  host.world.script = async (t) => {
    t.say((await t.run("rm notes.txt")) ? "ran it" : "was refused");
  };
  const sent = (text: string) =>
    until(() =>
      tg.of("sendMessage").find((c) => c.status === 200 && String(c.params.text).includes(text)),
    );

  await host.ok("/api/channels/telegram/token", { token: tg.token });
  const { code } = await host.ok<{ code: string }>("/api/channels/link-code", {
    channel: "telegram",
  });
  tg.message(stranger, "@Ada hello");
  tg.message(owner, code);
  await sent("Linked.");

  tg.message(stranger, "@Ada clean up");
  tg.message(owner, "@Ada tidy up");
  const card: FakeCall = await sent("rm notes.txt");
  const allow = (card.params.reply_markup as Keyboard).inline_keyboard
    .flat()
    .find((b) => b.text === "Allow")!.callback_data!;
  // Updates are handled in order, so once the owner's press that means nothing was handled, the stranger's were too.
  tg.press(stranger, allow, card.messageId!);
  tg.message(stranger, "@Ada yes, do it");
  const seen = tg.press(owner, "nothing", card.messageId!);
  await until(() => tg.of("getUpdates").some((c) => Number(c.params.offset) > seen));
  expect(host.world.ran).toEqual([]);
  tg.press(owner, allow, card.messageId!);
  await sent("ran it");

  expect(host.world.ran).toEqual(["rm notes.txt"]);
  expect(host.world.heard.map((h) => h.text)).toEqual(["tidy up"]);
  expect(tg.outgoing().filter((c) => c.params.chat_id === stranger.id)).toEqual([]);
});
