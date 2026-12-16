import { expect, test } from "bun:test";

import type { CatalogCategory, Integration, IntegrationTool } from "@tomte/contract/events";

import {
  ago,
  byCategory,
  canProbe,
  effort,
  endpoint,
  health,
  host,
  isOneClick,
  listSections,
  needsAttention,
  policyCounts,
  toolGroups,
} from "./model.ts";

const tool = (
  name: string,
  kind: Partial<Pick<IntegrationTool, "readOnly" | "destructive" | "policy">> = {},
): IntegrationTool => ({
  name,
  description: "",
  readOnly: false,
  destructive: false,
  policy: "ask",
  locked: false,
  lastSeen: 0,
  ...kind,
});

const integration = (label: string, over: Partial<Integration> = {}): Integration => ({
  id: label,
  catalogId: label.toLowerCase(),
  catalog: null,
  label,
  name: label.toLowerCase(),
  transport: { type: "http", url: "https://x.test/mcp" },
  auth: { kind: "none" },
  redirectUrl: "",
  enabled: true,
  state: "disconnected",
  error: null,
  tools: [],
  skills: [],
  createdAt: 0,
  updatedAt: 0,
  ...over,
});

test("set-up integrations list broken ones first, the same ones the sidebar badge counts", () => {
  const all = [
    integration("Alpha", { state: "connected" }),
    integration("Beta", { state: "failed" }),
    integration("Gamma", { state: "needs-auth", enabled: false }),
    integration("Delta", { state: "needs-auth" }),
    integration("Zeta"),
    integration("Custom", { catalogId: null }),
  ];
  const { yours, available } = listSections(all, "");
  expect(yours.map((e) => e.integration.label)).toEqual([
    "Beta",
    "Delta",
    "Alpha",
    "Custom",
    "Gamma",
  ]);
  expect(
    yours.filter((e) => needsAttention(e.integration)).map((e) => e.integration.label),
  ).toEqual(["Beta", "Delta"]);
  expect(available.map((e) => e.integration.label)).toEqual(["Zeta"]);
});

test("search matches names, then tool names, then skill names, and says which matched", () => {
  const all = [
    integration("Linear", { state: "connected", tools: [tool("list_issues")] }),
    integration("Cloudflare", {
      state: "connected",
      skills: [{ name: "wrangler-issues", description: "", enabled: true }],
    }),
    integration("Issues"),
  ];
  const { yours, available } = listSections(all, " ISSUES ");
  expect(yours.map((e) => [e.integration.label, e.hit])).toEqual([
    ["Cloudflare", { kind: "skill", name: "wrangler-issues" }],
    ["Linear", { kind: "tool", name: "list_issues" }],
  ]);
  expect(available.map((e) => [e.integration.label, e.hit])).toEqual([["Issues", null]]);
});

test("pausing hides a healthy connection but never a broken one", () => {
  expect(health(integration("A", { state: "connected", enabled: false }))).toBe("paused");
  expect(health(integration("A", { state: "failed", enabled: false }))).toBe("failed");
  expect(health(integration("A", { state: "needs-auth", enabled: false }))).toBe("needs-auth");
  expect(health(integration("A", { state: "connected" }))).toBe("connected");
  expect(health(integration("A"))).toBe("not-connected");
});

test("tools group as read, write, destructive, and empty groups drop out", () => {
  const tools = [
    tool("delete_issue", { destructive: true }),
    tool("get_issue", { readOnly: true }),
    tool("create_issue"),
  ];
  expect(toolGroups(tools, "").map((g) => [g.kind, g.tools.map((t) => t.name)])).toEqual([
    ["read", ["get_issue"]],
    ["write", ["create_issue"]],
    ["destructive", ["delete_issue"]],
  ]);
  expect(toolGroups(tools, "delete").map((g) => g.kind)).toEqual(["destructive"]);
});

test("built-ins to connect group by category in catalog order, and search filters every group", () => {
  const shown = (category: CatalogCategory, tagline: string) => ({
    catalog: { category, tagline, examples: [] },
  });
  const all = [
    integration("Notion", shown("Productivity", "Pages and databases")),
    integration("Sentry", shown("Engineering", "Errors and issues")),
    integration("Linear", shown("Engineering", "Issues and projects")),
    integration("Slack", shown("Communication", "Messages")),
  ];
  const groups = (q: string) =>
    byCategory(listSections(all, q).available).map((g) => [
      g.category,
      g.entries.map((e) => e.integration.label),
    ]);
  expect(groups("")).toEqual([
    ["Engineering", ["Linear", "Sentry"]],
    ["Productivity", ["Notion"]],
    ["Communication", ["Slack"]],
  ]);
  expect(groups("pages")).toEqual([["Productivity", ["Notion"]]]);
  expect(groups("issues")).toEqual([["Engineering", ["Linear", "Sentry"]]]);
});

test("connecting says how much work it is, and one click is only dynamic registration", () => {
  expect(effort({ kind: "none" })).toBe("No sign-in");
  expect(effort({ kind: "bearer" })).toBe("Token");
  expect(effort({ kind: "bearer", ownClient: { appLabel: "App", steps: ["Create it"] } })).toBe(
    "Token or own OAuth app",
  );
  expect(effort({ kind: "oauth", client: "dcr" })).toBe("One-click sign-in");
  expect(
    effort({ kind: "oauth", client: "own", ownClient: { appLabel: "App", steps: ["One", "Two"] } }),
  ).toBe("Own OAuth app · 2 steps");
  expect(isOneClick({ kind: "oauth", client: "dcr" })).toBe(true);
  expect(isOneClick({ kind: "none" })).toBe(false);
  expect(isOneClick({ kind: "bearer" })).toBe(false);
});

test("a probe is offered when connected, after a failure, or for a custom server with no sign-in", () => {
  expect(canProbe(integration("A", { state: "connected" }))).toBe(true);
  expect(canProbe(integration("A", { state: "failed" }))).toBe(true);
  expect(
    canProbe(integration("A", { state: "disconnected", catalogId: null, auth: { kind: "none" } })),
  ).toBe(true);
  expect(canProbe(integration("A", { state: "disconnected" }))).toBe(false);
  expect(canProbe(integration("A", { state: "needs-auth" }))).toBe(false);
});

test("the endpoint and host lines follow the transport", () => {
  const stdio = integration("Local", {
    transport: { type: "stdio", command: "npx", args: ["-y", "srv"], envKeys: ["TOKEN"] },
  });
  expect(endpoint(stdio)).toBe("npx -y srv TOKEN=•••");
  expect(host(stdio)).toBe("npx");
  const builtin = integration("Mail", { transport: { type: "builtin", service: "gmail" } });
  expect(endpoint(builtin)).toBe("Runs inside Tomte");
  expect(host(builtin)).toBe("Built in");
  expect(host(integration("Remote"))).toBe("x.test");
  expect(host(integration("Bad", { transport: { type: "http", url: "not a url" } }))).toBe(
    "not a url",
  );
});

test("policy counts and the coarse age of a state change", () => {
  expect(
    policyCounts([
      tool("a", { policy: "off" }),
      tool("b"),
      tool("c", { policy: "auto" }),
      tool("d"),
    ]),
  ).toEqual({ off: 1, ask: 2, auto: 1 });
  const now = 1_700_000_000_000;
  const fmt = new Intl.RelativeTimeFormat(undefined, { numeric: "auto" });
  expect(ago(now, now)).toBe("just now");
  expect(ago(now + 5_000, now)).toBe("just now");
  expect(ago(now - 30_000, now)).toBe("just now");
  expect(ago(now - 90_000, now)).toBe(fmt.format(-Math.round(90 / 60), "minute"));
  expect(ago(now - 3_600_000, now)).toBe(fmt.format(-1, "hour"));
  expect(ago(now - 86_400_000, now)).toBe(fmt.format(-1, "day"));
});
