import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { GoogleService, ToolPolicy } from "@tomte/contract/events";

import { migrate } from "../platform/db.ts";
import { memorySecrets, secretName, type SecretStore } from "../platform/secrets.ts";
import { defined } from "../testing/defined.ts";
import type { FakeMcpAnswer } from "../testing/fake-google-mcp.ts";
import { fakeGoogle, type FakeGoogle } from "../testing/fake-google.ts";
import docs from "../testing/google-docs-tools.json" with { type: "json" };
import drive from "../testing/google-drive-tools.json" with { type: "json" };
import sheets from "../testing/google-sheets-tools.json" with { type: "json" };
import { createIntegrations, type Integrations, type ServerName } from "./index.ts";

// Google Drive, Docs and Sheets at the integrations-module seam. What every Google service shares is in `google-calendar.test.ts`; here
// is what these three add: their scopes and tools, the sign-in check of a service that cannot list anything, and results of megabytes.

type Shown = (ToolPolicy | boolean)[];
const READ: Shown = ["auto", false, false];
const WRITE: Shown = ["ask", false, false];
const DELETE: Shown = ["ask", true, false];
/** Each service with the scopes it asks for, its recorded tool list, and the policy, destructive mark and lock of every tool. */
const SERVICES: [GoogleService, string[], string[], Record<string, Shown>][] = [
  [
    "google-drive",
    ["drive.readonly", "drive.file"],
    drive.tools.map((t) => t.name),
    {
      search_files: READ,
      list_recent_files: READ,
      get_file_metadata: READ,
      get_file_permissions: READ,
      get_shared_drive_metadata: READ,
      list_file_revisions: READ,
      list_shared_drives: READ,
      read_file_content: READ,
      download_file_content: READ,
      create_file: WRITE,
      copy_file: WRITE,
      update_file: DELETE,
      upload_file_revision: DELETE,
      add_comment_reply: WRITE,
      resolve_comment_thread: WRITE,
      request_access: WRITE,
      share_file: WRITE,
      trash_file: DELETE,
    },
  ],
  [
    "google-docs",
    ["drive.readonly", "drive.file", "documents"],
    docs.tools.map((t) => t.name),
    { read_doc: READ, update_doc: DELETE },
  ],
  [
    "google-sheets",
    ["drive.readonly", "drive.file", "spreadsheets"],
    sheets.tools.map((t) => t.name),
    {
      get_spreadsheet: READ,
      get_values: READ,
      update_spreadsheet: DELETE,
      update_values: WRITE,
      update_formulas: WRITE,
      append_values: WRITE,
      insert_dimension: WRITE,
      copy_sheet_to_another_spreadsheet: WRITE,
      batch_clear_values: DELETE,
    },
  ],
];

let scratch: string;
let google: FakeGoogle;
let secrets: SecretStore;
let integrations: Integrations;
const clients: Client[] = [];

beforeEach(() => {
  scratch = mkdtempSync(join(tmpdir(), "google-files-"));
  google = fakeGoogle();
  secrets = memorySecrets();
  integrations = createIntegrations({
    db: migrate(new Database(":memory:")),
    secrets,
    hostDir: scratch,
    onChange: () => {},
    oauthRedirectUrl: "http://127.0.0.1:9/oauth/callback",
    google: google.endpoints,
    log: () => {},
  });
});
afterEach(async () => {
  await Promise.all(clients.splice(0).map((c) => c.close()));
  await google.stop();
  rmSync(scratch, { recursive: true, force: true });
});

const idOf = (service: GoogleService) => `catalog:${service}`;

async function signIn(service: GoogleService) {
  const { authorizeUrl } = await integrations.connectOAuth(idOf(service), {
    clientId: google.client.id,
    clientSecret: google.client.secret,
  });
  const x = await google.approve(authorizeUrl);
  return integrations.finishOAuth(x.state, { code: x.code });
}

/** Opens a session, as a chat does, with the service's server connected to a client in the CLI's place. */
async function openSession(service: GoogleService) {
  const { googleServers } = await integrations.session();
  const [near, far] = InMemoryTransport.createLinkedPair();
  await defined(googleServers[service as string as ServerName]).instance.connect(far);
  const client = new Client({ name: "test", version: "1.0.0" });
  clients.push(client);
  await client.connect(near);
  return client;
}

describe.each(SERVICES)("%s", (service, scopes, recorded, tools) => {
  test("asks for its scopes, and its tools are the recorded ones with their policies, none locked", async () => {
    const connected = await signIn(service);
    expect(connected).toMatchObject({
      state: "connected",
      error: null,
      transport: { type: "google", service },
    });
    expect(google.requests[0]?.query.scope).toEqual([
      scopes.map((s) => `https://www.googleapis.com/auth/${s}`).join(" "),
    ]);
    expect(
      Object.fromEntries(connected.tools.map((t) => [t.name, [t.policy, t.destructive, t.locked]])),
    ).toEqual(tools);

    const listed = (await (await openSession(service)).listTools()).tools.map((t) => t.name);
    expect(listed.sort()).toEqual(Object.keys(tools).sort());
    expect([...recorded].sort()).toEqual(Object.keys(tools).sort());
  });
});

test("Drive proves the sign-in with one recent file, and a refusal of that read fails it", async () => {
  await signIn("google-drive");
  expect(google.mcp.ran()).toEqual([{ tool: "list_recent_files", args: { pageSize: 1 } }]);
  google.mcp.answer("list_recent_files", {
    result: { content: [{ type: "text", text: "no" }], isError: true },
  });
  expect(await integrations.probe(idOf("google-drive"))).toMatchObject({ state: "failed" });
});

const NOT_FOUND = "Requested entity was not found.";
const toolError = (error?: object) => ({
  result: {
    content: [{ type: "text", text: NOT_FOUND }],
    isError: true,
    ...(error && { _meta: { "google.com/error": error } }),
  },
});

describe.each([
  ["google-docs", "read_doc", "documentId"],
  ["google-sheets", "get_spreadsheet", "spreadsheetId"],
] as const)(
  "the sign-in check of %s reads a file that does not exist",
  (service, tool, argument) => {
    test.each<[string, FakeMcpAnswer]>([
      ["a tool error with code 404", toolError({ code: 404, status: "NOT_FOUND" })],
      ["a tool error without a code", toolError()],
      ["HTTP 404", { status: 404, body: { error: { code: 404, message: NOT_FOUND } } }],
      ["an invalid argument", { rpcError: { code: -32602, message: "Invalid id" } }],
      ...[404, 5, -32000, -32603, -32002].map((code): [string, FakeMcpAnswer] => [
        `JSON-RPC error ${code}`,
        { rpcError: { code, message: NOT_FOUND } },
      ]),
    ])("%s proves the sign-in", async (_name, answer) => {
      google.mcp.answer(tool, answer);
      expect(await signIn(service)).toMatchObject({ state: "connected", error: null });
      expect(google.toolCalls()).toHaveLength(1);
      expect(google.toolCalls()[0]).toMatchObject({
        authorized: true,
        body: {
          params: { name: tool, arguments: { [argument]: expect.stringMatching(/^1\w{43}$/) } },
        },
      });
      expect(await secrets.get(secretName(idOf(service)))).toContain("ya29");
    });

    const denied = { code: 403, message: "The caller does not have permission" };
    test.each<[string, string, FakeMcpAnswer, string]>([
      ["HTTP 401", tool, { status: 401 }, "rejected the sign-in"],
      ["HTTP 403", tool, { status: 403, body: { error: denied } }, denied.message],
      ["a tool error with code 403", tool, toolError(denied), "(403)"],
      ...[401, 403, 7, 16].map((code): [string, string, FakeMcpAnswer, string] => [
        `JSON-RPC error ${code}`,
        tool,
        { rpcError: { ...denied, code } },
        denied.message,
      ]),
      [
        "a JSON-RPC error about a missing scope",
        tool,
        {
          rpcError: {
            code: -32603,
            message: "Request had insufficient authentication scopes.",
            details: [{ reason: "ACCESS_TOKEN_SCOPE_INSUFFICIENT" }],
          },
        },
        "insufficient authentication scopes",
      ],
      [
        "a block by the administrator",
        tool,
        toolError({ ...denied, details: [{ reason: "AdminPolicyBlock" }] }),
        `refused to run ${tool}`,
      ],
      [
        "a service that is off",
        tool,
        { status: 403, body: { jsonrpc: "2.0", id: 1, result: { tools: [] } } },
        "is off in the Google Cloud project",
      ],
      ["a lost answer", tool, { lost: "stream-ends" }, "answer was lost"],
      ["HTTP 408", tool, { status: 408 }, "(408)"],
      ["HTTP 429", tool, { status: 429 }, "rate limit"],
      ["HTTP 500", tool, { status: 500 }, "(500)"],
      ["HTTP 503", tool, { status: 503 }, "(503)"],
      ["a tool error with code 408", tool, toolError({ code: 408 }), `refused to run ${tool}`],
      ["a tool error with code 429", tool, toolError({ code: 429 }), `refused to run ${tool}`],
      ["a tool error with code 504", tool, toolError({ code: 504 }), `refused to run ${tool}`],
      ["no connection to the server", "server/discover", { status: 503 }, "nothing was run"],
    ])("%s does not", async (_name, op, answer, error) => {
      google.mcp.answer(op, answer);
      expect(await signIn(service)).toMatchObject({
        state: "failed",
        error: expect.stringContaining(error),
      });
      expect(await secrets.get(secretName(idOf(service)))).not.toContain("ya29");
    });
  },
);

test.each([false, true])(
  "a download of several megabytes is cut with a marker (as an event stream: %p)",
  async (stream) => {
    await signIn("google-drive");
    const client = await openSession("google-drive");
    const content = Buffer.alloc(3 * 1024 * 1024, "tomte").toString("base64");
    google.mcp.answer("download_file_content", {
      result: { content: [{ type: "text", text: content }] },
      stream,
    });
    const r = await client.callTool({
      name: "download_file_content",
      arguments: { fileId: "large" },
    });
    expect(r.isError).toBe(false);
    const [head, body, marker, tail, ...more] = defined(
      (r.content as { text: string }[])[0],
    ).text.split("\n");
    expect(head).toStartWith("<<<GOOGLE_CONTENT");
    expect(body === content.slice(0, 100_000)).toBe(true);
    expect(marker).toBe(`[… ${4 * 1024 * 1024 - 100_000} more characters not shown]`);
    expect(tail).toStartWith("<<<END_GOOGLE_CONTENT");
    expect(more).toEqual([]);
  },
);
