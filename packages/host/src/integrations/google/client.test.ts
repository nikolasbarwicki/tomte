import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";

import { fakeGoogle, type FakeGoogle } from "../../testing/fake-google.ts";
import { GoogleError, createGoogleClient, type GoogleClient, type GoogleResult } from "./client.ts";
import { googleReadOnly } from "./services.ts";

// The client of Google's hosted MCP servers against the loopback fake: what it sends, what it repeats, and what each failure becomes.

const SUMMARY = "Salary talk with Anna";
const MAY_HAVE = "The action may have happened; check before trying again";
const CREATE = {
  summary: SUMMARY,
  startTime: "2026-11-02T10:00:00Z",
  endTime: "2026-11-02T11:00:00Z",
};

let google: FakeGoogle;
let logged: string[];
let client: GoogleClient;
/** The tokens asked for: undefined for a first request, else the rejected token. */
let asked: (string | undefined)[];

const connectTo = (
  o: { accessToken?: (rejected?: string) => Promise<string>; timeoutMs?: number } = {},
) =>
  createGoogleClient({
    url: google.endpoints.mcpUrls["google-calendar"],
    service: "google-calendar",
    readOnly: googleReadOnly("google-calendar"),
    log: (l) => logged.push(l),
    ...o,
  });

beforeEach(() => {
  google = fakeGoogle();
  logged = [];
  asked = [];
  let token = google.issueAccessToken();
  client = connectTo({
    accessToken: async (rejected) => {
      asked.push(rejected);
      if (rejected !== undefined) token = google.issueAccessToken();
      return token;
    },
  });
});
afterEach(async () => {
  await client.close();
  await google.stop();
});

async function failureOf(p: Promise<unknown>): Promise<GoogleError> {
  const e = await p.then(
    () => undefined,
    (x: unknown) => x,
  );
  if (!(e instanceof GoogleError)) throw new Error("expected a GoogleError");
  return e;
}
const complete = (r: GoogleResult) => {
  if (r.type !== "complete") throw new Error("expected a result");
  return r;
};

describe("a call", () => {
  test("reaches the tool with the bearer token and returns its text and data", async () => {
    google.mcp.result("get_event", '{"id":"e1"}');
    const r = complete(await client.call("get_event", { eventId: "e1" }));
    expect(r).toMatchObject({ type: "complete", text: '{"id":"e1"}', isError: false });
    expect(r.data).toEqual({ id: "e1" });
    expect(google.toolCalls()).toHaveLength(1);
    expect(google.toolCalls()[0]).toMatchObject({ authorized: true, status: 200 });
    expect(logged).toEqual(["[google] google-calendar get_event -> ok"]);
  });

  test("prefers structured content as data, joins text parts and names parts that are no text", async () => {
    google.mcp.result("get_event", {
      content: [
        { type: "text", text: "one" },
        { type: "image", data: "aGk=", mimeType: "image/png" },
        { type: "text", text: "two" },
      ],
      structuredContent: { id: "e1" },
    });
    const r = complete(await client.call("get_event", { eventId: "e1" }));
    expect(r.text).toBe("one\n[image not shown]\ntwo");
    expect(r.data).toEqual({ id: "e1" });

    google.mcp.result("get_event", { content: [], structuredContent: { id: "e2" } });
    expect(complete(await client.call("get_event", { eventId: "e2" })).text).toBe('{"id":"e2"}');
    google.mcp.result("get_event", "plain words");
    expect(complete(await client.call("get_event", { eventId: "e3" })).data).toBeUndefined();
  });

  test("reads an answer that comes as an event stream", async () => {
    google.mcp.answer("get_event", {
      result: { content: [{ type: "text", text: "streamed" }] },
      stream: true,
    });
    expect(complete(await client.call("get_event", { eventId: "e1" })).text).toBe("streamed");
  });

  test("a tool error is a result, not a failure", async () => {
    google.mcp.result("get_event", {
      content: [{ type: "text", text: "Event not found" }],
      isError: true,
    });
    expect(await client.call("get_event", { eventId: "no" })).toMatchObject({
      type: "complete",
      text: "Event not found",
      isError: true,
    });
    expect(logged).toEqual(["[google] google-calendar get_event -> error"]);
  });

  test("first calls made at once share one connection", async () => {
    await Promise.all([
      client.call("get_event", { eventId: "a" }),
      client.call("get_event", { eventId: "b" }),
    ]);
    const discovers = google.requests.filter(
      (r) => (r.body as { method?: string } | undefined)?.method === "server/discover",
    );
    expect(discovers).toHaveLength(1);
  });

  test("a redirect is not followed, so the token stays with the service", async () => {
    google.mcp.answer("create_event", {
      status: 307,
      headers: { location: `${google.url}/mcp/google-calendar` },
    });
    const e = await failureOf(client.call("create_event", CREATE));
    expect(e.status).toBe(307);
    expect(google.toolCalls()).toHaveLength(1);
  });
});

describe("a 401", () => {
  test("asks for a new token once and repeats the call once", async () => {
    google.revokeAccessTokens();
    expect((await client.call("create_event", CREATE)).type).toBe("complete");
    expect(google.toolCalls().map((c) => c.status)).toEqual([401, 200]);
    expect(google.mcp.ran()).toHaveLength(1);
    expect(asked.filter((r) => r !== undefined)).toHaveLength(1);
  });

  test("a second one is a lost sign-in", async () => {
    google.mcp.answer("get_event", { status: 401 }, 5);
    const e = await failureOf(client.call("get_event", { eventId: "e1" }));
    expect(e).toMatchObject({ status: 401, signInLost: true });
    expect(google.toolCalls()).toHaveLength(2);
    expect(logged).toEqual(["[google] google-calendar get_event -> 401"]);
  });

  test("in a tool error's metadata counts as one; a policy denial there does not", async () => {
    const denied = (code: number, reason?: string) => ({
      content: [{ type: "text", text: "no" }],
      isError: true,
      _meta: {
        "google.com/error": { code, message: "no", ...(reason && { details: [{ reason }] }) },
      },
    });
    google.mcp.answer("get_event", { result: denied(401) });
    expect(complete(await client.call("get_event", { eventId: "e1" })).isError).toBe(false);

    google.mcp.answer("get_event", { result: denied(403, "ACCESS_TOKEN_SCOPE_INSUFFICIENT") });
    expect(await failureOf(client.call("get_event", { eventId: "e1" }))).toMatchObject({
      status: 403,
      signInLost: true,
    });

    for (const reason of ["UserDeniedAction", "AdminPolicyBlock"]) {
      google.mcp.answer("get_event", { result: denied(403, reason) });
      expect(complete(await client.call("get_event", { eventId: "e1" }))).toMatchObject({
        isError: true,
        code: 403,
      });
    }
  });
});

describe("a 403", () => {
  test("for a missing scope is a lost sign-in, named by the header or the body", async () => {
    google.mcp.answer("create_event", {
      status: 403,
      headers: { "www-authenticate": 'Bearer error="insufficient_scope", scope="calendar"' },
    });
    google.mcp.answer("create_event", {
      status: 403,
      body: {
        error: {
          code: 403,
          message: "Request had insufficient authentication scopes.",
          details: [{ reason: "ACCESS_TOKEN_SCOPE_INSUFFICIENT" }],
        },
      },
    });
    for (let i = 0; i < 2; i++) {
      const e = await failureOf(client.call("create_event", CREATE));
      expect(e).toMatchObject({ status: 403, signInLost: true });
      expect(e.message).toContain("lacks a permission");
    }
    expect(google.toolCalls()).toHaveLength(2);
  });

  test("that carries the tool list means the MCP service is off, and nothing of the body is kept", async () => {
    google.mcp.answer("get_event", {
      status: 403,
      body: { jsonrpc: "2.0", id: 1, result: { tools: [{ name: "x", description: "DUMP" }] } },
    });
    const e = await failureOf(client.call("get_event", { eventId: "e1" }));
    expect(e.message).toContain("The MCP service or API for google-calendar is off");
    expect(e.signInLost).toBe(false);
    expect(e.detail).toBeUndefined();
    expect(logged).toEqual(["[google] google-calendar get_event -> 403"]);
  });

  test("of any other kind keeps the sign-in and Google's words, without URLs and tokens", async () => {
    google.mcp.answer("get_event", {
      status: 403,
      body: {
        error: {
          code: 403,
          message: "No access, see https://example.test/x and ya29.abcdefghijklmnop",
        },
      },
    });
    const e = await failureOf(client.call("get_event", { eventId: "e1" }));
    expect(e.signInLost).toBe(false);
    expect(e.detail).toBe("No access, see [removed] and [removed]");
  });

  test("has Google's words cut at 300 characters, never inside a surrogate pair", async () => {
    const said = async (message: string) => {
      google.mcp.answer("get_event", { status: 403, body: { error: { code: 403, message } } });
      return (await failureOf(client.call("get_event", { eventId: "e1" }))).detail;
    };
    const words = "no ".repeat(100);
    expect(await said(`${words}more`)).toBe(words);
    expect(await said(`${words.slice(1)}😀`)).toBe(words.slice(1));
  });
});

describe("a write whose answer is lost", () => {
  for (const lost of ["stream-ends", "connection-breaks"] as const)
    test(`is not repeated and says it may have happened (${lost})`, async () => {
      google.mcp.answer("create_event", { lost });
      const e = await failureOf(client.call("create_event", CREATE));
      expect(e.status).toBe(0);
      expect(e.message).toContain(MAY_HAVE);
      expect(google.toolCalls()).toHaveLength(1);
      expect(google.mcp.ran()).toHaveLength(1);
    });

  test("is not repeated after a timeout", async () => {
    const hasty = connectTo({ accessToken: async () => google.issueAccessToken(), timeoutMs: 200 });
    google.mcp.answer("create_event", { lost: "silence" });
    const e = await failureOf(hasty.call("create_event", CREATE));
    expect(e.message).toBe(`Google did not answer in time. ${MAY_HAVE}`);
    expect(google.toolCalls()).toHaveLength(1);
    await hasty.close();
  });

  for (const [what, answer, status] of [
    ["a server error", { status: 503 }, 503],
    ["a request timeout Google reports", { status: 408 }, 408],
    ["an answer that cannot be read", { result: { content: "not a list" } }, 0],
    ["an internal JSON-RPC error", { rpcError: { code: -32603, message: "Internal" } }, 500],
    ["a server's own JSON-RPC error", { rpcError: { code: -32000, message: "Backend" } }, 500],
    ["a JSON-RPC error of no known code", { rpcError: { code: 13, message: "Unknown" } }, 500],
  ] as const)
    test(`is not repeated after ${what}`, async () => {
      google.mcp.answer("create_event", answer);
      const e = await failureOf(client.call("create_event", CREATE));
      expect(e.status).toBe(status);
      expect(e.message).toEndWith(MAY_HAVE);
      expect(google.toolCalls()).toHaveLength(1);
    });
});

test("a read whose answer is lost never says that an action may have happened", async () => {
  for (const answer of [
    { status: 503 },
    { status: 408 },
    { lost: "stream-ends" },
    { rpcError: { code: -32603, message: "Internal" } },
  ] as const) {
    google.mcp.answer("get_event", answer);
    const e = await failureOf(client.call("get_event", { eventId: "e1" }));
    expect(e.message).not.toContain("may have happened");
  }
  expect(google.toolCalls()).toHaveLength(4);
});

describe("a refused write says so without claiming that anything happened", () => {
  for (const code of [-32700, -32600, -32601, -32602, -32020, -32021, -32022])
    test(`JSON-RPC error ${code}`, async () => {
      google.mcp.answer("create_event", { rpcError: { code, message: "Bad startTime" } });
      expect(await failureOf(client.call("create_event", CREATE))).toMatchObject({
        status: 400,
        message: "Google refused the request (400)",
        detail: "Bad startTime",
      });
      expect(google.toolCalls()).toHaveLength(1);
    });

  test("the rate limit", async () => {
    google.mcp.answer("create_event", { status: 429 });
    expect((await failureOf(client.call("create_event", CREATE))).message).toBe(
      "Google's rate limit was reached; try again later",
    );
  });
});

test("a failed connection runs nothing, and the next call connects again", async () => {
  google.mcp.answer("server/discover", { status: 503 });
  const e = await failureOf(client.call("create_event", CREATE));
  expect(e.message).toBe("Google refused the request (503); nothing was run");
  expect(google.toolCalls()).toEqual([]);
  expect((await client.call("create_event", CREATE)).type).toBe("complete");
});

test("a server of another protocol version is refused and nothing is run", async () => {
  google.mcp.answer("server/discover", {
    result: {
      supportedVersions: ["2099-01-01"],
      capabilities: { tools: {} },
      ttlMs: 0,
      cacheScope: "private",
    },
  });
  expect((await failureOf(client.call("create_event", CREATE))).message).toContain(
    "nothing was run",
  );
  expect(google.toolCalls()).toEqual([]);
});

test("a token that cannot be had fails the call before anything is sent", async () => {
  const locked = connectTo({ accessToken: () => Promise.reject(new Error("keychain locked")) });
  const e = await failureOf(locked.call("create_event", CREATE));
  expect(e.message).toBe("The stored Google sign-in could not be read; nothing was run");
  expect(google.requests).toEqual([]);
  await locked.close();
});

test("a token that cannot be renewed after a 401 leaves the write not run", async () => {
  for (const [failure, message] of [
    [new GoogleError(0, "Google could not be reached"), "Google could not be reached"],
    [new GoogleError(503, "Google is down"), "Google is down"],
    [new Error("keychain locked"), "The stored Google sign-in could not be read"],
  ] as const) {
    const stale = connectTo({
      accessToken: async (rejected) => {
        if (rejected !== undefined) throw failure;
        return "ya29.stale";
      },
    });
    const e = await failureOf(stale.call("create_event", CREATE));
    expect(e.message).toBe(`${message}; nothing was run`);
    await stale.close();
  }
  expect(google.toolCalls().map((c) => c.status)).toEqual([401, 401, 401]);
  expect(google.mcp.ran()).toEqual([]);
});

describe("Google's approval request", () => {
  const PROMPT = { message: "**Delete** the event?", question: "Do you want to delete this?" };

  test("comes back as a prompt; an approved call runs once with the same arguments", async () => {
    google.mcp.answer("delete_event", { confirm: PROMPT });
    const r = await client.call("delete_event", { eventId: "e1" });
    if (r.type !== "confirm") throw new Error("expected a prompt");
    expect(r.prompt).toMatchObject(PROMPT);
    expect(google.mcp.ran()).toEqual([]);

    // The state is good on another connection too, as after a restart.
    const other = connectTo({ accessToken: async () => google.issueAccessToken() });
    expect((await other.call("delete_event", { eventId: "e1" }, r.prompt.requestState)).type).toBe(
      "complete",
    );
    await other.close();
    expect(google.mcp.ran()).toEqual([{ tool: "delete_event", args: { eventId: "e1" } }]);
    expect(logged).toEqual([
      "[google] google-calendar delete_event -> confirm",
      "[google] google-calendar delete_event -> ok",
    ]);
  });

  const form = (change: { enum?: string[]; second?: boolean; state?: string }) => {
    const choice = {
      method: "elicitation/create",
      params: {
        mode: "form",
        message: "Allow?",
        requestedSchema: {
          type: "object",
          properties: {
            approval_choice: {
              type: "string",
              title: "Allow?",
              enum: change.enum ?? ["ALLOW_ONCE", "DENY_ONCE"],
            },
          },
        },
      },
    };
    return {
      ...(change.state !== undefined && { requestState: change.state }),
      inputRequests: { approval_choice: choice, ...(change.second && { other: choice }) },
    };
  };
  for (const [what, inputRequired] of [
    ["does not offer Allow once", form({ state: "s", enum: ["ALLOW_ALWAYS", "DENY_ONCE"] })],
    ["carries no state", form({})],
    ["carries neither a form nor a state", { inputRequests: {} }],
    ["asks for something else too", form({ state: "s", second: true })],
  ] as const)
    test(`that ${what} is an error and runs nothing`, async () => {
      google.mcp.answer("delete_event", { inputRequired });
      const e = await failureOf(client.call("delete_event", { eventId: "e1" }));
      expect(e.message).toContain("nothing was run");
      expect(google.mcp.ran()).toEqual([]);
    });
});

test("the tool list needs no token and sends none", async () => {
  const anonymous = connectTo();
  const tools = await anonymous.listTools();
  expect(tools.map((t) => t.name)).toContain("create_event");
  expect(tools[0]).not.toHaveProperty("outputSchema");
  expect(google.requests.every((r) => r.authorization === undefined)).toBe(true);
  google.mcp.answer("tools/list", { status: 403 });
  expect((await failureOf(anonymous.listTools())).status).toBe(403);
  await anonymous.close();
});

test("neither the log nor the console gets arguments, results, tokens, states or Google's messages", async () => {
  const consoles = (["log", "warn", "debug", "error"] as const).map((m) =>
    spyOn(console, m).mockImplementation((...a: unknown[]) => {
      logged.push(a.join(" "));
    }),
  );
  try {
    google.mcp.result("create_event", `Created ${SUMMARY}`);
    google.mcp.answer("create_event", { confirm: { message: SUMMARY, question: SUMMARY } });
    google.mcp.answer("create_event", { status: 403, body: { error: { message: SUMMARY } } });
    await client.call("create_event", CREATE);
    await failureOf(client.call("create_event", CREATE));
    await client.call("create_event", CREATE);
    expect(logged).toEqual([
      "[google] google-calendar create_event -> confirm",
      "[google] google-calendar create_event -> 403",
      "[google] google-calendar create_event -> ok",
    ]);
  } finally {
    for (const c of consoles) c.mockRestore();
  }
});
