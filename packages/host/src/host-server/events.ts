import type { IncomingMessage, ServerResponse } from "node:http";

import type { HostEvent } from "@tomte/contract/events";
import type { SentHostStatus } from "@tomte/contract/host-status";

/** A `HostEvent` as the host writes it: the status goes in the shape an older desktop app can also read. */
export type SentEvent = HostEvent | { type: "host-status"; status: SentHostStatus };

/** The page's server-sent event stream: every connected page gets every event. */
export interface EventStream {
  broadcast: (e: SentEvent) => void;
  /** Opens a stream that starts with `snapshot`, then follows every broadcast until the page disconnects. */
  subscribe(req: IncomingMessage, res: ServerResponse, snapshot: SentEvent[]): void;
}

export function createEventStream(): EventStream {
  const clients = new Set<ServerResponse>();
  return {
    broadcast(e) {
      for (const c of clients) c.write(`data: ${JSON.stringify(e)}\n\n`);
    },
    subscribe(req, res, snapshot) {
      res.writeHead(200, {
        "content-type": "text/event-stream",
        "cache-control": "no-cache",
        connection: "keep-alive",
      });
      for (const e of snapshot) res.write(`data: ${JSON.stringify(e)}\n\n`);
      clients.add(res);
      req.on("close", () => clients.delete(res));
    },
  };
}
