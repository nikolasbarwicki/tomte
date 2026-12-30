import type { Routine } from "@tomte/contract/events";
import { HostStatus } from "@tomte/contract/host-status";

import type { HandoffHost } from "./test-host.ts";

type PageEvent = { type: string; [k: string]: unknown };

/**
 * The events of one `/api/events` frame's data. The host sends the open chat whole, as one `chat` event; it is read as a `chat`
 * marker with its bot id followed by the rows it holds, the order a page applies them in.
 */
export function eventsOf(data: string): PageEvent[] {
  const e = JSON.parse(data) as PageEvent;
  return e.type === "chat" ? [{ type: "chat", botId: e.botId }, ...(e.events as PageEvent[])] : [e];
}

/** What a page saw on its event stream, by event id and bot id. */
export interface EventsWatch {
  stop(): void;
  /** Every event the stream carried, in order. */
  events(): { type: string; [k: string]: unknown }[];
  rowOf(id: string): { [k: string]: unknown } | undefined;
  stateOf(id: string): unknown;
  /** Source id to Work status, as of the latest `work` event of the bot. */
  status(botId: string): Record<string, string>;
  needsYou(botId: string): number | undefined;
  /** The routines of the latest `routines` event of the bot: what its Routines panel shows now; undefined before the first. */
  routines(botId: string): Routine[] | undefined;
  /** The status of the latest `host-status` event: what the page shows of the host now; undefined before the first. */
  hostStatus(): HostStatus | undefined;
}

/**
 * One page's `/api/events` stream from now on, read as the events it was sent. `stop()` ends it. With `chatOf`, it resolves once the
 * page holds that bot's whole chat, so events counted afterwards are new ones and not the replayed transcript.
 */
export async function watchEvents(
  host: Pick<HandoffHost, "clientUrl" | "authHeaders">,
  { chatOf }: { chatOf?: string } = {},
): Promise<EventsWatch> {
  const abort = new AbortController();
  const res = await fetch(`${host.clientUrl}/api/events`, {
    signal: abort.signal,
    headers: host.authHeaders,
  });
  const seen: PageEvent[] = [];
  let shown = () => {};
  const chatShown = new Promise<void>((resolve) => (shown = resolve));
  void (async () => {
    const reader = res.body!.getReader();
    let text = "";
    try {
      for (;;) {
        const r = await reader.read();
        if (r.done) return;
        text += new TextDecoder().decode(r.value);
        const parts = text.split("\n\n");
        text = parts.pop() ?? "";
        for (const p of parts) {
          if (!p.startsWith("data: ")) continue;
          const events = eventsOf(p.slice(6));
          seen.push(...events);
          if (events[0]?.type === "chat" && events[0].botId === chatOf) shown();
        }
      }
    } catch {
      // The test ended the stream.
    }
  })();
  if (chatOf !== undefined) await chatShown;
  return {
    stop: () => abort.abort(),
    events: () => [...seen],
    rowOf: (id: string) => seen.find((e) => e.type === "external" && e.id === id),
    stateOf: (id: string) =>
      seen
        .filter((e) => (e.type === "external" || e.type === "external_state") && e.id === id)
        .at(-1)?.state,
    status(botId: string) {
      const work = seen.filter((e) => e.type === "work" && e.botId === botId).at(-1) as
        | { sources: { id: string; status: string }[] }
        | undefined;
      return Object.fromEntries(work?.sources.map((s) => [s.id, s.status]) ?? []);
    },
    needsYou(botId: string) {
      const bots = seen.filter((e) => e.type === "bots").at(-1) as
        | { bots: { id: string; needsYou: number }[] }
        | undefined;
      return bots?.bots.find((b) => b.id === botId)?.needsYou;
    },
    routines(botId: string) {
      const event = seen.filter((e) => e.type === "routines" && e.botId === botId).at(-1) as
        | { routines: Routine[] }
        | undefined;
      return event?.routines;
    },
    // Read as the page reads it.
    hostStatus: () => {
      const event = seen.filter((e) => e.type === "host-status").at(-1);
      return event && HostStatus.parse(event.status);
    },
  };
}

/**
 * What a page connecting now is sent, up to when `enough` holds: by default the open bot's chat, the last of what every page is sent
 * on connecting. With no bot open there is no chat, so pass what to wait for.
 */
export async function pageEvents(
  host: Pick<HandoffHost, "clientUrl" | "authHeaders">,
  enough = (events: PageEvent[]) => events.some((e) => e.type === "chat"),
): Promise<PageEvent[]> {
  const page = await watchEvents(host);
  try {
    const deadline = Date.now() + 4000;
    while (!enough(page.events())) {
      if (Date.now() >= deadline) throw new Error("the page was not sent what the test waits for");
      await Bun.sleep(5);
    }
    return page.events();
  } finally {
    page.stop();
  }
}
