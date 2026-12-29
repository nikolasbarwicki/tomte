// A fake Google for tests (prior art: fake-telegram.ts): the OAuth consent page and token endpoint, and the hosted MCP servers (`mcp`, in
// `fake-google-mcp.ts`), on one loopback origin. `HostServerOptions.google` takes `endpoints`; nothing here ever reaches
// accounts.google.com, oauth2.googleapis.com or a hosted MCP server. It records every request (`requests`), so a test can say what the
// host asked for and with which bearer token. To make a route misbehave (a token refusal, a 503) script it with `respond`, and a tool
// with `mcp.answer`.

import { createHash, randomBytes } from "node:crypto";

import { GoogleService } from "@tomte/contract/events";

import { fakeGoogleMcp, isFakeMcpPath, type FakeMcp } from "./fake-google-mcp.ts";

export interface FakeRequest {
  /** `unknown` is a path the fake does not serve; it answers 404. */
  kind: "authorize" | "token" | "mcp" | "unknown";
  method: string;
  /** The path below the origin, such as `/token` or `/mcp/gmail`. */
  path: string;
  query: Record<string, string[]>;
  /** The form a token request carried; test credentials only. */
  form?: Record<string, string>;
  /** The `Authorization` header, if any. */
  authorization?: string;
  /** The JSON body of an MCP request. */
  body?: unknown;
  /** Whether it carried an access token this server issued and has not revoked. */
  authorized: boolean;
  status: number;
}

export interface FakeGoogle {
  /** The origin, and the endpoints for `HostServerOptions.google`. */
  readonly url: string;
  readonly endpoints: {
    authorizationUrl: string;
    tokenUrl: string;
    mcpUrls: Record<GoogleService, string>;
  };
  /** The OAuth client the server accepts. */
  readonly client: { id: string; secret: string };
  stop(): Promise<void>;

  /** What the browser does at the consent page: approves the authorization URL and returns the code and state Google redirects back with. */
  approve: typeof approve;
  /** Makes the next `times` requests whose `"<METHOD> <path>"` starts with `route` answer `status` and `body` instead. */
  respond(route: string, answer: { status: number; body?: unknown }, times?: number): void;
  /** An access token as a sign-in gives, for tests of a client on its own. */
  issueAccessToken(): string;
  /** From now on every access token issued so far is refused with 401, as for tokens that expired or were revoked. */
  revokeAccessTokens(): void;
  /** The lifetime in seconds of the access tokens issued from now on; an hour by default. */
  lifetime(seconds: number): void;
  /** What a sign-in from now on is granted, given the scope it asked for; undefined leaves the scope out of the answer. All of it by default. */
  grant(scope: (requested: string) => string | undefined): void;

  /** The hosted MCP servers. */
  readonly mcp: FakeMcp;
  /** The `tools/call` requests, refused ones included, oldest first. */
  toolCalls(): FakeRequest[];

  readonly requests: FakeRequest[];
}

/** `FakeGoogle.approve` for a process that has only the fake's URLs. */
export async function approve(
  authorizeUrl: string,
): Promise<{ code: string; state: string; redirectUri: string }> {
  const res = await fetch(authorizeUrl, { redirect: "manual" });
  const location = res.headers.get("location");
  if (res.status !== 302 || !location)
    throw new Error(`the fake consent page refused the request (${res.status})`);
  const back = new URL(location);
  return {
    code: back.searchParams.get("code")!,
    state: back.searchParams.get("state")!,
    redirectUri: `${back.origin}${back.pathname}`,
  };
}

export function fakeGoogle(o: { clientId?: string; clientSecret?: string } = {}): FakeGoogle {
  const client = {
    id: o.clientId ?? "fake-client.apps.googleusercontent.com",
    secret: o.clientSecret ?? "GOCSPX-fake-secret",
  };
  const requests: FakeRequest[] = [];
  const codes = new Map<string, { challenge: string; redirectUri: string; scope: string }>();
  /** The scope each refresh token was granted. */
  const refreshTokens = new Map<string, string | undefined>();
  const accessTokens = new Set<string>();
  const scripted: { route: string; status: number; body: unknown; left: number }[] = [];
  const mcp = fakeGoogleMcp();
  let granted: (requested: string) => string | undefined = (requested) => requested;
  let expiresIn = 3600;
  let issued = 0;

  const newAccessToken = () => {
    const token = `ya29.fake-access-${++issued}`;
    accessTokens.add(token);
    return token;
  };
  /** An authorization-code answer carries the refresh token; a refresh answer leaves it out, as Google's does. */
  const issue = (scope: string | undefined, refresh?: string) => {
    return Response.json({
      access_token: newAccessToken(),
      expires_in: expiresIn,
      ...(refresh !== undefined && { refresh_token: refresh }),
      ...(scope !== undefined && { scope }),
      token_type: "Bearer",
    });
  };
  const failure = (status: number, error: string) => Response.json({ error }, { status });

  function token(form: Record<string, string>): Response {
    if (form.client_id !== client.id || form.client_secret !== client.secret)
      return failure(401, "invalid_client");
    if (form.grant_type === "refresh_token") {
      const refresh = form.refresh_token ?? "";
      return refreshTokens.has(refresh)
        ? issue(refreshTokens.get(refresh))
        : failure(400, "invalid_grant");
    }
    const code = codes.get(form.code ?? "");
    codes.delete(form.code ?? "");
    const verified =
      code &&
      form.redirect_uri === code.redirectUri &&
      createHash("sha256")
        .update(form.code_verifier ?? "")
        .digest("base64url") === code.challenge;
    if (!verified) return failure(400, "invalid_grant");
    const refresh = `1//fake-refresh-${++issued}`;
    const scope = granted(code.scope);
    refreshTokens.set(refresh, scope);
    return issue(scope, refresh);
  }

  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      const u = new URL(req.url);
      const form: Record<string, string> =
        req.method === "POST" && u.pathname === "/token"
          ? Object.fromEntries(new URLSearchParams(await req.text()))
          : {};
      const query: Record<string, string[]> = {};
      for (const [k, v] of u.searchParams) (query[k] ??= []).push(v);
      const bearer = req.headers.get("authorization") ?? undefined;
      let json: unknown;
      if (req.method === "POST" && u.pathname !== "/token") {
        const text = await req.text();
        json = text ? JSON.parse(text) : undefined;
      }
      const kind =
        u.pathname === "/token"
          ? "token"
          : u.pathname === "/o/oauth2/v2/auth"
            ? "authorize"
            : isFakeMcpPath(u.pathname)
              ? "mcp"
              : "unknown";
      const entry: FakeRequest = {
        kind,
        method: req.method,
        path: u.pathname,
        query,
        ...(kind === "token" && { form }),
        ...(json !== undefined && { body: json }),
        ...(bearer !== undefined && { authorization: bearer }),
        authorized: bearer !== undefined && accessTokens.has(bearer.replace(/^Bearer /, "")),
        status: 0,
      };
      requests.push(entry);
      const script = scripted.find(
        (s) => s.left > 0 && `${req.method} ${u.pathname}`.startsWith(s.route),
      );
      let res: Response;
      if (script) {
        script.left--;
        res = Response.json(script.body ?? {}, { status: script.status });
      } else if (kind === "token") res = token(form);
      else if (kind === "authorize") {
        const ok =
          u.searchParams.get("client_id") === client.id &&
          u.searchParams.get("response_type") === "code" &&
          u.searchParams.get("code_challenge_method") === "S256" &&
          u.searchParams.has("code_challenge");
        const redirectUri = u.searchParams.get("redirect_uri") ?? "";
        if (!ok || !redirectUri) res = new Response("bad authorization request", { status: 400 });
        else {
          const code = `fake-code-${randomBytes(6).toString("hex")}`;
          codes.set(code, {
            challenge: u.searchParams.get("code_challenge")!,
            redirectUri,
            scope: u.searchParams.get("scope") ?? "",
          });
          const back = new URL(redirectUri);
          back.searchParams.set("code", code);
          back.searchParams.set("state", u.searchParams.get("state") ?? "");
          res = new Response(null, { status: 302, headers: { location: back.toString() } });
        }
      } else if (kind === "mcp") res = await mcp.handle(req, u.pathname, json, entry.authorized);
      else res = new Response(null, { status: 404 });
      entry.status = res.status;
      return res;
    },
  });

  const url = `http://127.0.0.1:${server.port}`;
  return {
    url,
    endpoints: {
      authorizationUrl: `${url}/o/oauth2/v2/auth`,
      tokenUrl: `${url}/token`,
      mcpUrls: Object.fromEntries(
        GoogleService.options.map((s) => [s, `${url}/mcp/${s}`]),
      ) as Record<GoogleService, string>,
    },
    client,
    stop: () => server.stop(true),
    approve,
    respond(route, answer, times = 1) {
      scripted.push({ route, status: answer.status, body: answer.body, left: times });
    },
    issueAccessToken: newAccessToken,
    revokeAccessTokens: () => accessTokens.clear(),
    lifetime(seconds) {
      expiresIn = seconds;
    },
    grant(scope) {
      granted = scope;
    },
    mcp,
    toolCalls: () =>
      requests.filter(
        (r) => r.kind === "mcp" && (r.body as { method: string }).method === "tools/call",
      ),
    requests,
  };
}
