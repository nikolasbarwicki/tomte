// The MCP half of the fake Google (`fake-google.ts`): one endpoint per hosted service at `/mcp/<service>`, speaking protocol 2026-07-28.
// `server/discover` and `tools/list` answer without a sign-in, as Google's do; `tools/call` needs a token the fake issued. The tool
// lists are Google's own, recorded 2026-12-29 and cut to names, first sentences and input schemas (`google-<service>-tools.json`).
// Gmail's drafts and messages are kept in `fake-gmail.ts`. Any other tool answers `{"ok":true}`. `result` sets another answer for a tool,
// and `answer` scripts the next answers of one tool or method.

import { randomBytes } from "node:crypto";
import { isDeepStrictEqual } from "node:util";

import type { GoogleService } from "@tomte/contract/events";

import { fakeGmail, type FakeGmail } from "./fake-gmail.ts";
import calendar from "./google-calendar-tools.json" with { type: "json" };
import docs from "./google-docs-tools.json" with { type: "json" };
import drive from "./google-drive-tools.json" with { type: "json" };
import gmail from "./google-gmail-tools.json" with { type: "json" };
import sheets from "./google-sheets-tools.json" with { type: "json" };

const PROTOCOL_VERSION = "2026-07-28";

/** How the fake answers one request instead of doing what the request asks. */
export type FakeMcpAnswer =
  /** A plain HTTP answer. */
  | { status: number; body?: unknown; headers?: Record<string, string> }
  | { rpcError: { code: number; message: string; details?: object[] } }
  /** The tool result, over an event stream when `stream` is set. */
  | { result: object; stream?: boolean }
  /** The tool runs, and then its answer never comes: the stream ends, the connection breaks, or nothing happens at all. */
  | { lost: "stream-ends" | "connection-breaks" | "silence" }
  /** Google's approval form. The tool runs once the form is answered with the same arguments and the state it carried. */
  | { confirm: { message: string; question: string } }
  /** An `input_required` result as given, for forms Google does not send. */
  | { inputRequired: object };

export interface FakeMcpCall {
  tool: string;
  args: Record<string, unknown>;
}

export interface FakeMcp {
  /** Scripts the next `times` answers to `op`, a tool name or a method such as `tools/list`. */
  answer(op: string, a: FakeMcpAnswer, times?: number): void;
  /** From now on every call of `tool` gets Google's approval form with this text, until it carries the answer to one. */
  needsApproval(tool: string, form: { message: string; question: string }): void;
  /** What a tool answers from now on: its text, or a whole tool result. */
  result(tool: string, r: string | object): void;
  /** Adds a tool to the list of every service. */
  addTool(tool: { name: string; description: string; inputSchema: object }): void;
  /** The calls that ran, oldest first. A refused call and a call waiting for an approval did not. */
  ran(): FakeMcpCall[];
  /** The mailbox of the Gmail server. */
  readonly gmail: FakeGmail;
}

const TOOLS: Record<GoogleService, readonly object[]> = {
  gmail: gmail.tools,
  "google-calendar": calendar.tools,
  "google-drive": drive.tools,
  "google-docs": docs.tools,
  "google-sheets": sheets.tools,
};

export const isFakeMcpPath = (path: string) =>
  path.startsWith("/mcp/") && path.slice("/mcp/".length) in TOOLS;

type RpcRequest = {
  id: number | string;
  method: string;
  params?: {
    name?: string;
    arguments?: Record<string, unknown>;
    requestState?: string;
    inputResponses?: unknown;
  };
};

const ALLOWED = {
  approval_choice: { action: "accept", content: { approval_choice: "ALLOW_ONCE" } },
};

export function fakeGoogleMcp(): FakeMcp & {
  handle(req: Request, path: string, body: unknown, authorized: boolean): Promise<Response>;
} {
  const scripts: { op: string; answer: FakeMcpAnswer; left: number }[] = [];
  const results = new Map<string, object>();
  /** The approval form each call of a tool gets, by tool. */
  const approvals = new Map<string, { message: string; question: string }>();
  const extra: object[] = [];
  const ran: FakeMcpCall[] = [];
  const mailbox = fakeGmail();
  /** The approval forms sent and not answered yet, by requestState. */
  const forms = new Map<string, FakeMcpCall>();

  const text = (t: string) => ({ content: [{ type: "text", text: t }] });

  function form(call: FakeMcpCall, p: { message: string; question: string }) {
    const requestState = `state-${randomBytes(12).toString("hex")}`;
    forms.set(requestState, call);
    return {
      resultType: "input_required",
      requestState,
      inputRequests: {
        approval_choice: {
          method: "elicitation/create",
          params: {
            mode: "form",
            message: p.message,
            requestedSchema: {
              type: "object",
              properties: {
                approval_choice: {
                  type: "string",
                  title: p.question,
                  enum: ["ALLOW_ONCE", "DENY_ONCE"],
                },
              },
              required: ["approval_choice"],
            },
          },
        },
      },
    };
  }

  function lost(how: "stream-ends" | "connection-breaks" | "silence"): Response | Promise<never> {
    if (how === "silence") return new Promise<never>(() => {});
    const head = new TextEncoder().encode(": working\n\n");
    return new Response(
      new ReadableStream({
        start(c) {
          c.enqueue(head);
          if (how === "stream-ends") c.close();
        },
        async pull(c) {
          await Bun.sleep(20);
          c.error(new Error("the fake broke the connection"));
        },
      }),
      { headers: { "content-type": "text/event-stream" } },
    );
  }

  return {
    answer(op, answer, times = 1) {
      scripts.push({ op, answer, left: times });
    },
    needsApproval: (tool, form) => void approvals.set(tool, form),
    result(tool, r) {
      results.set(tool, typeof r === "string" ? text(r) : r);
    },
    addTool: (tool) => void extra.push(tool),
    ran: () => ran,
    gmail: mailbox,

    async handle(req, path, body, authorized) {
      if (req.method !== "POST") return new Response(null, { status: 405 });
      const { id, method, params } = body as RpcRequest;
      const reply = (result: object) =>
        Response.json({ jsonrpc: "2.0", id, result: { resultType: "complete", ...result } });
      const rpcError = (error: { code: number; message: string }, status = 200) =>
        Response.json({ jsonrpc: "2.0", id, error }, { status });
      if (req.headers.get("mcp-protocol-version") !== PROTOCOL_VERSION)
        return rpcError({ code: -32600, message: "Unsupported protocol version" }, 400);

      if (method === "tools/call" && !authorized)
        return Response.json(
          {
            error: {
              code: 401,
              message: "Request had invalid authentication credentials.",
              status: "UNAUTHENTICATED",
            },
          },
          { status: 401 },
        );
      const call = { tool: params?.name ?? "", args: params?.arguments ?? {} };
      const script = scripts.find(
        (s) => s.left > 0 && s.op === (method === "tools/call" ? call.tool : method),
      );
      if (script) script.left--;
      const a = script?.answer;
      if (a) {
        if ("status" in a)
          return Response.json(a.body ?? {}, {
            status: a.status,
            ...(a.headers && { headers: a.headers }),
          });
        if ("rpcError" in a) return rpcError(a.rpcError);
        if ("inputRequired" in a)
          return reply({ resultType: "input_required", ...a.inputRequired });
        if ("confirm" in a) return reply(form(call, a.confirm));
        if (method === "tools/call") ran.push(call);
        if ("lost" in a) return lost(a.lost);
        if (!a.stream) return reply(a.result);
        const message = { jsonrpc: "2.0", id, result: { resultType: "complete", ...a.result } };
        const note = { jsonrpc: "2.0", method: "notifications/message", params: {} };
        return new Response(
          `event: message\ndata: ${JSON.stringify(note)}\n\nevent: message\ndata: ${JSON.stringify(message)}\n\n`,
          { headers: { "content-type": "text/event-stream" } },
        );
      }

      if (method === "server/discover")
        return reply({
          supportedVersions: [PROTOCOL_VERSION],
          capabilities: { tools: {} },
          serverInfo: { name: "fake-google", version: "1" },
          ttlMs: 0,
          cacheScope: "private",
        });
      if (method === "tools/list")
        return reply({
          tools: [...TOOLS[path.slice("/mcp/".length) as GoogleService], ...extra],
          ttlMs: 0,
          cacheScope: "private",
        });
      if (method !== "tools/call") return rpcError({ code: -32601, message: "Method not found" });

      const needed = approvals.get(call.tool);
      if (params?.requestState === undefined) {
        if (needed) return reply(form(call, needed));
      } else {
        const asked = forms.get(params.requestState);
        // Changed arguments or an unknown state make Google ask again.
        if (
          !asked ||
          !isDeepStrictEqual(asked, call) ||
          !isDeepStrictEqual(params.inputResponses, ALLOWED)
        )
          return reply(form(call, needed ?? { message: "**Changed**", question: "Allow?" }));
        forms.delete(params.requestState);
      }
      ran.push(call);
      const kept = path === "/mcp/gmail" ? mailbox.run(call.tool, call.args) : undefined;
      return reply(results.get(call.tool) ?? kept ?? text('{"ok":true}'));
    },
  };
}
