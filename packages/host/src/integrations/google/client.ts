import {
  Client,
  ProtocolErrorCode,
  SdkError,
  SdkErrorCode,
  StreamableHTTPClientTransport,
  isInputRequiredResult,
} from "@modelcontextprotocol/client";
import type { GoogleService } from "@tomte/contract/events";
import { z } from "zod";

import { firstChars } from "../../platform/untrusted-text.ts";

const PROTOCOL_VERSION = "2026-07-28";
const CONNECT_TIMEOUT_MS = 15_000;
const CALL_TIMEOUT_MS = 60_000;

/** Google's own approval request for one call. */
export interface GooglePrompt {
  /** Google's Markdown. */
  message: string;
  question: string;
  /** Opaque; it goes back to Google unchanged. */
  requestState: string;
}

export type GoogleResult =
  | {
      type: "complete";
      text: string;
      isError: boolean;
      /** Google's error code of an error that carries one, such as 400 for an invalid argument. */
      code?: number;
      /** The structured content, or else the text parsed as JSON; undefined when it is neither. For checks the host makes. */
      readonly data?: unknown;
    }
  | { type: "confirm"; prompt: GooglePrompt };

export interface GoogleTool {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

/** `approved` is the requestState of a prompt the owner answered with Allow once; it is sent back unchanged with ALLOW_ONCE. */
export type GoogleCall = (
  tool: string,
  args: Record<string, unknown>,
  approved?: string,
) => Promise<GoogleResult>;

export interface GoogleClient {
  call: GoogleCall;
  listTools(): Promise<GoogleTool[]>;
  close(): Promise<void>;
}

/** Google's machine-readable reasons for a grant that lacks a scope, from its MCP servers and its REST APIs. */
const MISSING_SCOPE = new Set([
  "ACCESS_TOKEN_SCOPE_INSUFFICIENT",
  "insufficient_scope",
  "insufficientPermissions",
]);

/** The codes of a JSON-RPC error that refuse the caller: HTTP's 401 and 403, and gRPC's PERMISSION_DENIED and UNAUTHENTICATED. */
const RPC_CALLER_REFUSED = new Set([401, 403, 7, 16]);

/**
 * A failure of a Google call. `message` and `detail` are safe to show a bot. `status` is 0 when no answer came; for a JSON-RPC error over
 * HTTP 200 it is the client's own, 400 when nothing can have run and else 500.
 */
export class GoogleError extends Error {
  /** The call failed before it was sent, so Google never saw it or the approval it carried. */
  readonly unsent: boolean = false;

  constructor(
    readonly status: number,
    message: string,
    /** Google's machine-readable reason, such as `rateLimitExceeded`. */
    readonly reason?: string,
    /** Google's own words, without URLs and token-like strings; untrusted text. */
    readonly detail?: string,
    /** Google answered this call itself with INVALID_ARGUMENT. Other failures can have status 400 too. */
    readonly invalidArgument = false,
    /** The code of a JSON-RPC error that came over HTTP 200. Undefined for a failure of HTTP, of the network or of the tool. */
    readonly rpcCode?: number,
  ) {
    super(message);
  }

  /** Google refused the caller: the token, its scopes or the client. */
  get callerRefused(): boolean {
    return (
      this.status === 401 ||
      this.status === 403 ||
      (this.rpcCode !== undefined && RPC_CALLER_REFUSED.has(this.rpcCode)) ||
      (this.reason !== undefined && MISSING_SCOPE.has(this.reason))
    );
  }

  /** The sign-in itself is the problem: the token was rejected, or the grant lacks a scope a tool needs. Only a new sign-in helps. */
  get signInLost(): boolean {
    return (
      this.status === 401 ||
      (this.status === 403 && this.reason !== undefined && MISSING_SCOPE.has(this.reason))
    );
  }
}

const URL_OR_TOKEN = /https?:\/\/\S+|\bya29\.[\w.-]+|\b[\w-]{40,}\b/g;

/** Google's error text without URLs and token-like strings, which never reach a bot through an error. */
export const safeGoogleText = (text: string) =>
  firstChars(text.replace(URL_OR_TOKEN, "[removed]"), 300);

/** The parts of Google's error shape the client reads: an HTTP error body, a JSON-RPC error and `google.com/error` share it. */
const GoogleErrorBody = z.object({
  code: z.number().optional().catch(undefined),
  message: z.string().optional().catch(undefined),
  details: z
    .array(z.object({ reason: z.string().optional().catch(undefined) }))
    .optional()
    .catch(undefined),
  errors: z
    .array(z.object({ reason: z.string().optional().catch(undefined) }))
    .optional()
    .catch(undefined),
});
type GoogleErrorBody = z.infer<typeof GoogleErrorBody>;

const reasonOf = (e: GoogleErrorBody | undefined) =>
  [...(e?.details ?? []), ...(e?.errors ?? [])].find((d) => d.reason !== undefined)?.reason;

/** The metadata of a tool result, as far as it holds Google's error. */
const ResultMeta = z
  .object({ "google.com/error": GoogleErrorBody.optional().catch(undefined) })
  .optional()
  .catch(undefined);

/** A JSON-RPC answer, or Google's plain HTTP error body, as far as the client looks into it before the MCP library does. */
const Answer = z.object({
  result: z
    .looseObject({
      isError: z.boolean().optional().catch(undefined),
      tools: z.array(z.unknown()).optional().catch(undefined),
      _meta: ResultMeta,
    })
    .optional()
    .catch(undefined),
  error: GoogleErrorBody.optional().catch(undefined),
});
type Answer = z.infer<typeof Answer>;

const parseJson = (text: string): unknown => {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
};

/** The JSON-RPC answer in a body: the body itself, or the first event of an event stream that is an answer and not a notification. */
function answerIn(contentType: string | null, body: string): unknown {
  if (!contentType?.startsWith("text/event-stream")) return parseJson(body);
  for (const event of body.split(/\r?\n\r?\n/)) {
    const data = event
      .split(/\r?\n/)
      .filter((l) => l.startsWith("data:"))
      .map((l) => l.slice(5))
      .join("\n");
    const message = data ? parseJson(data) : undefined;
    if (typeof message === "object" && message && ("result" in message || "error" in message))
      return message;
  }
  return undefined;
}

/** Denials that say nothing about the sign-in, whatever code they carry. */
const POLICY_REASONS = new Set(["UserDeniedAction", "AdminPolicyBlock"]);

/** The 401 or 403 a tool error carries in its metadata, for a server that answers those over HTTP 200. */
function authErrorIn(answer: Answer | undefined): GoogleErrorBody | undefined {
  const e = answer?.result?.isError ? answer.result._meta?.["google.com/error"] : undefined;
  if (e?.code !== 401 && e?.code !== 403) return undefined;
  return POLICY_REASONS.has(reasonOf(e) ?? "") ? undefined : e;
}

/** The protocol's code for headers that contradict the body; the client library does not export it. */
const HEADER_MISMATCH = -32020;

/** The JSON-RPC errors a server answers before it runs anything. After any other a write may have happened. */
const REFUSED_UNRUN: ReadonlySet<number | undefined> = new Set([
  ProtocolErrorCode.ParseError,
  ProtocolErrorCode.InvalidRequest,
  ProtocolErrorCode.MethodNotFound,
  ProtocolErrorCode.InvalidParams,
  ProtocolErrorCode.MissingRequiredClientCapability,
  ProtocolErrorCode.UnsupportedProtocolVersion,
  HEADER_MISMATCH,
]);

/** One HTTP exchange with Google: the parsed answer to hand to the MCP library, or the failure. */
type Exchange = { message: unknown } | { error: GoogleError };

/** An answer the client has parsed, for the MCP library to read. A result can be megabytes, so it is not encoded and parsed again. */
const parsedResponse = (message: unknown): Response =>
  Object.assign(new Response(null, { headers: { "content-type": "application/json" } }), {
    json: () => Promise.resolve(message),
  });

async function readExchange(service: GoogleService, res: Response): Promise<Exchange> {
  const message = answerIn(res.headers.get("content-type"), await res.text());
  const answer = Answer.safeParse(message).data;
  const meta = authErrorIn(answer);
  if (res.ok && !meta && !answer?.error) {
    // An event stream that ended early or a body that is no JSON: Google had the request, its answer is lost.
    return answer?.result ? { message } : { error: new GoogleError(0, "Google's answer was lost") };
  }
  const body = meta ?? answer?.error;
  const status =
    meta?.code ?? (res.ok ? (REFUSED_UNRUN.has(answer?.error?.code) ? 400 : 500) : res.status);
  const reason =
    reasonOf(body) ??
    /\berror="?(insufficient_scope)\b/.exec(res.headers.get("www-authenticate") ?? "")?.[1];
  // For a service that is off, Google sends the whole tool list as the body of the 403.
  if (status === 403 && (answer?.result?.tools || reason === "SERVICE_DISABLED"))
    return {
      error: new GoogleError(
        403,
        `The MCP service or API for ${service} is off in the Google Cloud project of the owner's OAuth client; the owner must enable it there`,
      ),
    };
  const text =
    status === 401
      ? "Google rejected the sign-in; the owner must sign in again in Integrations"
      : status === 403 && reason !== undefined && MISSING_SCOPE.has(reason)
        ? "The Google sign-in lacks a permission this tool needs; the owner must sign in again in Integrations"
        : status === 429
          ? "Google's rate limit was reached; try again later"
          : `Google refused the request (${status})`;
  return {
    error: new GoogleError(
      status,
      text,
      reason,
      body?.message ? safeGoogleText(body.message) : undefined,
      body?.code === ProtocolErrorCode.InvalidParams || (body?.code ?? status) === 400,
      res.ok ? answer?.error?.code : undefined,
    ),
  };
}

/** A failure before Google ran anything: no token to send, no connection, or an approval request Tomte cannot show. */
class NotRun extends GoogleError {
  constructor(cause: GoogleError) {
    super(
      cause.status,
      cause.signInLost || cause instanceof NotRun
        ? cause.message
        : `${cause.message}; nothing was run`,
      cause.reason,
      cause.detail,
      undefined,
      cause.rpcCode,
    );
  }
}

/** A failure before the call was sent: no connection, no token to send it with, or a read before it that failed. */
export class Unsent extends NotRun {
  override readonly unsent = true;
}

/** Google's approval form, exactly: one `approval_choice` that can be answered with Allow once, and the state to send back. */
const Prompt = z.object({
  requestState: z.string().min(1),
  inputRequests: z.strictObject({
    approval_choice: z.object({
      method: z.literal("elicitation/create"),
      params: z.object({
        mode: z.literal("form"),
        message: z.string().min(1),
        requestedSchema: z.object({
          properties: z.strictObject({
            approval_choice: z.object({
              title: z.string().min(1),
              enum: z.array(z.string()).refine((c) => c.includes("ALLOW_ONCE")),
            }),
          }),
        }),
      }),
    }),
  }),
});

const cannotShow = () =>
  new NotRun(new GoogleError(400, "Google asked for an approval in a form Tomte cannot show"));

function promptOf(result: unknown): GooglePrompt {
  const p = Prompt.safeParse(result);
  if (!p.success) throw cannotShow();
  const { params } = p.data.inputRequests.approval_choice;
  return {
    message: params.message,
    question: params.requestedSchema.properties.approval_choice.title,
    requestState: p.data.requestState,
  };
}

/** How the library marks an approval request with neither a form nor a state, which it rejects itself instead of handing it over. */
const EMPTY_REQUEST = "input-required-missing-both";

/** The failure of a call as a GoogleError: one the fetch wrapper raised (the library may wrap it as a cause), or the library's own. */
function toGoogleError(e: unknown): GoogleError {
  if (e instanceof GoogleError) return e;
  if (e instanceof Error && e.cause instanceof GoogleError) return e.cause;
  if (SdkError.isInstance(e) && e.code === SdkErrorCode.RequestTimeout)
    return new GoogleError(0, "Google did not answer in time");
  if (
    SdkError.isInstance(e) &&
    (e.data as { violation?: unknown } | undefined)?.violation === EMPTY_REQUEST
  )
    return cannotShow();
  return new GoogleError(0, "Google's answer could not be read");
}

/** `e`, saying that the action may have happened when Google may have had the request: no answer came, or the server failed or timed out. */
const unsure = (e: GoogleError) =>
  e instanceof NotRun || (e.status !== 0 && e.status !== 408 && e.status < 500)
    ? e
    : new GoogleError(
        e.status,
        `${e.message}. The action may have happened; check before trying again`,
        e.reason,
        e.detail,
        undefined,
        e.rpcCode,
      );

/**
 * A client of one of Google's hosted MCP servers. It connects on the first use. Every request goes to `url` and nowhere else, redirects
 * included, and only a request Google answered with 401 is sent a second time, once, with a new token.
 */
export function createGoogleClient(o: {
  url: string;
  service: GoogleService;
  /** The token to present, or a new one when `rejected` was refused. Absent for listing tools, which Google answers without a sign-in. */
  accessToken?: (rejected?: string) => Promise<string>;
  /** Whether a tool changes nothing, so that a call whose answer was lost needs no check before it is made again. */
  readOnly: (tool: string) => boolean;
  log: (line: string) => void;
  /** How long a call may take, for tests. */
  timeoutMs?: number;
}): GoogleClient {
  const url = new URL(o.url);
  const timeout = o.timeoutMs ?? CALL_TIMEOUT_MS;

  /** Without a token nothing is sent, or nothing after a request Google answered with 401. */
  const tokenFor = async (rejected?: string) => {
    try {
      return await o.accessToken?.(rejected);
    } catch (e) {
      const cause =
        e instanceof GoogleError
          ? e
          : new GoogleError(0, "The stored Google sign-in could not be read");
      throw rejected === undefined ? new Unsent(cause) : new NotRun(cause);
    }
  };

  // The library reads an event stream itself, but never tells a waiting call that the stream ended without an answer. Reading the whole
  // answer here turns a lost one into an error at once, and leaves the library no stream to resume.
  const request = async (_url: string | URL, init?: RequestInit): Promise<Response> => {
    const exchange = async (token?: string): Promise<Exchange> => {
      const headers = new Headers(init?.headers);
      if (token !== undefined) headers.set("authorization", `Bearer ${token}`);
      try {
        const res = await fetch(url, { ...init, headers, redirect: "manual" });
        return await readExchange(o.service, res);
      } catch {
        return { error: new GoogleError(0, "The connection to Google failed") };
      }
    };
    const token = await tokenFor();
    let r = await exchange(token);
    if (token !== undefined && "error" in r && r.error.status === 401)
      r = await exchange(await tokenFor(token));
    if ("message" in r) return parsedResponse(r.message);
    throw r.error;
  };

  const connect = async (): Promise<Client> => {
    const client = new Client(
      { name: "Tomte", version: "0.1.0" },
      {
        capabilities: { elicitation: { form: {} } },
        versionNegotiation: { mode: { pin: PROTOCOL_VERSION } },
        inputRequired: { autoFulfill: false },
        // The library's own diagnostics may quote the server; the host logs its one line per call instead.
        logger: {},
      },
    );
    const transport = new StreamableHTTPClientTransport(url, {
      fetch: request,
      requestInit: { redirect: "manual" },
      reconnectionOptions: {
        maxRetries: 0,
        initialReconnectionDelay: 0,
        maxReconnectionDelay: 0,
        reconnectionDelayGrowFactor: 1,
      },
    });
    try {
      await client.connect(transport, { timeout: CONNECT_TIMEOUT_MS });
    } catch (e) {
      await transport.close();
      const cause = toGoogleError(e);
      throw cause instanceof Unsent ? cause : new Unsent(cause);
    }
    return client;
  };
  let connection: Promise<Client> | undefined;
  /** Concurrent first calls share one connection; a failed one is forgotten, so the next call tries again. */
  const connected = () => {
    connection ??= connect().catch((e: unknown) => {
      connection = undefined;
      throw e;
    });
    return connection;
  };

  const logged = async <T>(op: string, run: () => Promise<[outcome: string, T]>): Promise<T> => {
    try {
      const [outcome, value] = await run();
      o.log(`[google] ${o.service} ${op} -> ${outcome}`);
      return value;
    } catch (e) {
      const error = toGoogleError(e);
      o.log(`[google] ${o.service} ${op} -> ${error.status}`);
      throw error;
    }
  };

  return {
    call: (tool, args, approved) =>
      logged(tool, async (): Promise<[string, GoogleResult]> => {
        const client = await connected();
        let result;
        try {
          // `callTool` sends a call again after a header mismatch, so the request goes out without it.
          result = await client.request(
            {
              method: "tools/call",
              params: {
                name: tool,
                arguments: args,
                ...(approved !== undefined && {
                  requestState: approved,
                  inputResponses: {
                    approval_choice: {
                      action: "accept",
                      content: { approval_choice: "ALLOW_ONCE" },
                    },
                  },
                }),
              },
            },
            { timeout, allowInputRequired: true },
          );
        } catch (e) {
          const error = toGoogleError(e);
          throw o.readOnly(tool) ? error : unsure(error);
        }
        if (isInputRequiredResult(result))
          return ["confirm", { type: "confirm", prompt: promptOf(result) }];
        const { structuredContent } = result;
        const text =
          result.content.length === 0 && structuredContent !== undefined
            ? JSON.stringify(structuredContent)
            : result.content
                .map((c) => (c.type === "text" ? c.text : `[${c.type} not shown]`))
                .join("\n");
        const isError = result.isError === true;
        const code = isError
          ? ResultMeta.parse(result._meta)?.["google.com/error"]?.code
          : undefined;
        return [
          isError ? "error" : "ok",
          {
            type: "complete",
            text,
            isError,
            ...(code !== undefined && { code }),
            get data() {
              return structuredContent ?? parseJson(text);
            },
          },
        ];
      }),

    listTools: () =>
      logged("tools/list", async () => {
        const client = await connected();
        const { tools } = await client.listTools(undefined, { timeout: CONNECT_TIMEOUT_MS });
        return [
          "ok",
          tools.map((t) => ({
            name: t.name,
            description: t.description ?? "",
            inputSchema: t.inputSchema,
          })),
        ];
      }),

    async close() {
      const open = connection;
      connection = undefined;
      await open?.then(
        (c) => c.close(),
        () => {},
      );
    },
  };
}
