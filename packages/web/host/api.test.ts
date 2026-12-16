import { afterEach, beforeEach, describe, expect, test } from "bun:test";

import { HostEvent, LiveMessage } from "@tomte/contract/events";
import { toast } from "sonner";
import { z } from "zod";

import {
  act,
  deleteBot,
  downloadUrl,
  errorOf,
  InvalidPayload,
  markSeen,
  openBot,
  parseJson,
  readJson,
  reorderBots,
  sendMessage,
} from "./api.ts";
import { sessionStore } from "./session.ts";
import { hostStore } from "./store.ts";

describe("parseJson", () => {
  test("returns a payload that matches its schema", () => {
    expect(parseJson('{"type":"delta","text":"hi"}', HostEvent, "/api/events")).toEqual({
      type: "delta",
      text: "hi",
    });
  });

  test.each([
    ["an unknown event type", '{"type":"nope"}'],
    ["a field of the wrong type", '{"type":"delta","text":1}'],
    ["text that is not JSON", "data: {"],
  ])("rejects %s with InvalidPayload naming the source", (_, raw) => {
    expect(() => parseJson(raw, HostEvent, "/api/events")).toThrow(InvalidPayload);
    expect(() => parseJson(raw, HostEvent, "/api/events")).toThrow("/api/events");
  });

  test("rejects a live-view frame without its size", () => {
    expect(() => parseJson('{"type":"frame","data":"x"}', LiveMessage, "live")).toThrow(
      InvalidPayload,
    );
  });
});

describe("readJson", () => {
  const Created = z.object({ id: z.string() });

  test("parses a response body", async () => {
    expect(await readJson(Response.json({ id: "a" }), Created)).toEqual({ id: "a" });
  });

  test("rejects a response body that does not match", async () => {
    await expect(readJson(Response.json({ id: 1 }), Created)).rejects.toBeInstanceOf(
      InvalidPayload,
    );
  });
});

describe("errorOf", () => {
  test("reads the host's error", async () => {
    expect(await errorOf(Response.json({ error: "nope" }, { status: 400 }))).toBe("nope");
  });

  test("falls back to the status when the body has no error", async () => {
    expect(await errorOf(new Response("oops", { status: 500 }))).toBe("Request failed (500)");
  });
});

const realFetch = globalThis.fetch;
const realToast = toast.error;
let requests: { path: string; body: unknown }[] = [];
let toasts: unknown[] = [];

function host(respond: (path: string) => Response) {
  globalThis.fetch = (async (input: string, init?: RequestInit) => {
    requests.push({
      path: input,
      body: JSON.parse(typeof init?.body === "string" ? init.body : ""),
    });
    return respond(input);
  }) as unknown as typeof fetch;
}

beforeEach(() => {
  requests = [];
  toasts = [];
  sessionStore.set("unknown");
  toast.error = ((message: unknown) => {
    toasts.push(message);
    return "";
  }) as typeof toast.error;
});
afterEach(() => {
  globalThis.fetch = realFetch;
  toast.error = realToast;
});

describe("actions the page posts", () => {
  test("an accepted action reports success and shows no toast", async () => {
    host(() => Response.json({}));
    expect(await act("/api/bots/order", { botIds: ["a"] })).toBe(true);
    expect(toasts).toEqual([]);
    expect(requests).toEqual([{ path: "/api/bots/order", body: { botIds: ["a"] } }]);
  });

  test("a refused action shows the host's error and a revoked session goes back to login", async () => {
    host(() => Response.json({ error: "pair this device first" }, { status: 401 }));
    expect(await deleteBot("bot-1")).toBe(false);
    expect(toasts).toEqual(["pair this device first"]);
    expect(sessionStore.get()).toBe("unpaired");
  });

  test("a refusal with no error line names the status", async () => {
    host(() => new Response("nope", { status: 409 }));
    expect(await reorderBots(["b", "a"])).toBe(false);
    expect(toasts).toEqual(["Request failed (409)"]);
  });

  test("mark seen tells the host which bot was looked at", async () => {
    host(() => Response.json({}));
    await markSeen("bot-1");
    expect(requests).toEqual([{ path: "/api/seen", body: { botId: "bot-1" } }]);
  });
});

describe("sendMessage", () => {
  test("sends the text, mentions, answer, and attachments, and reports what the host did", async () => {
    host(() => Response.json({ outcome: "queued" }));
    expect(
      await sendMessage("hi", ["other"], "event-1", "yes", [
        { path: "notes/a.txt", folder: false },
      ]),
    ).toBe("queued");
    expect(requests).toEqual([
      {
        path: "/api/send",
        body: {
          text: "hi",
          mentions: ["other"],
          eventId: "event-1",
          answer: "yes",
          attachments: [{ path: "notes/a.txt", folder: false }],
        },
      },
    ]);
    expect(toasts).toEqual([]);
  });

  test("omits the optional fields, and a refusal is a toast instead of an outcome", async () => {
    host(() => Response.json({ error: "bot is busy" }, { status: 400 }));
    expect(await sendMessage("hi", [])).toBeUndefined();
    expect(requests[0]?.body).toEqual({ text: "hi", mentions: [] });
    expect(toasts).toEqual(["bot is busy"]);
  });
});

describe("opening a bot and downloading a file", () => {
  test("asks the host to open a bot once, and encodes the download path", () => {
    host(() => Response.json({}));
    openBot("bot-1");
    hostStore.dispatch({ type: "chat", botId: "bot-1", events: [] });
    openBot("bot-1");
    openBot("bot-2");
    expect(requests.map((r) => r.body)).toEqual([{ botId: "bot-1" }, { botId: "bot-2" }]);
    expect(downloadUrl("dir/my file.txt")).toBe("/api/files/download?path=dir%2Fmy%20file.txt");
  });
});
