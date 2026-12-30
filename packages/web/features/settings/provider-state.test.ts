import { describe, expect, test } from "bun:test";

import type { ModelProvider } from "@tomte/contract/api";
import type { BotSummary, HarnessId } from "@tomte/contract/events";
import type { HarnessStatus } from "@tomte/contract/host-status";

import {
  groupOf,
  hasPlanUsage,
  keepShown,
  modelMark,
  providerOf,
  statusLabel,
  summaryOf,
} from "./provider-state.ts";

const listed = (id: HarnessId, over: Partial<ModelProvider> = {}): ModelProvider => ({
  id,
  name: id,
  vendor: "Vendor",
  access: "subscription",
  status: "connected",
  detail: `/bin/${id}`,
  connect: "",
  notes: { billing: "Billed to your plan: bots use its limits.", terms: "Terms risk." },
  models: [{ id: "m", name: "M", efforts: [], defaultEffort: null }],
  account: null,
  cliVersion: "1.0.0",
  gateway: null,
  longLivedToken: false,
  login: null,
  install: { state: "installed", canInstall: false, version: "1.0.0", error: null },
  untested: false,
  loginCommand: null,
  loginHint: null,
  checking: false,
  ...over,
});
const MISSING = { state: "missing", canInstall: true, version: "1.0.0", error: null } as const;
const bot = (name: string, harness: HarnessId) => ({ id: name, name, harness }) as BotSummary;
const claude = (over: Partial<HarnessStatus>): HarnessStatus => ({
  name: "Claude",
  state: "ready",
  ...over,
});

describe("where a provider's row goes", () => {
  test("one that is not set up needs attention only when a bot runs on it", () => {
    const pi = listed("pi", { status: "disconnected" });
    expect(groupOf(providerOf(pi, [bot("Ada", "codex")], undefined))).toBe("setup");
    const held = providerOf(pi, [bot("Ada", "pi"), bot("Bo", "pi")], undefined);
    expect(groupOf(held)).toBe("attention");
    expect(summaryOf(held)).toBe("2 bots can't run: Ada, Bo");
  });

  test("on a remote host, the harnesses it cannot run are not trouble and say why", () => {
    const p = providerOf(
      listed("codex", { status: "failed", detail: "Claude Code only", install: MISSING }),
      [],
      undefined,
    );
    expect(groupOf(p)).toBe("setup");
    expect(statusLabel(p)).toBe("Not available");
    expect(summaryOf(p)).toBe("Claude Code only");
  });

  test("a check or an install does not move it", () => {
    const ready = listed("codex");
    const [asked] = keepShown(
      [{ ...ready, status: "unknown", models: [], checking: true }],
      [ready],
    );
    const p = providerOf(asked!, [], undefined);
    expect(groupOf(p)).toBe("ready");
    expect(statusLabel(p)).toBe("Checking");
    expect(p.models).toHaveLength(1);
    expect(groupOf({ ...p, checking: false, status: "disconnected" })).toBe("setup");
  });

  test("one that has not answered yet waits apart; one whose CLI cannot tell needs a look", () => {
    const p = providerOf(listed("codex", { status: "unknown", checking: true }), [], undefined);
    expect(groupOf(p)).toBe("checking");
    expect(groupOf({ ...p, checking: false })).toBe("attention");
  });

  test("a working CLI stays ready when installing another copy failed", () => {
    const p = providerOf(
      listed("pi", { install: { ...MISSING, state: "failed", error: "503" } }),
      [],
      undefined,
    );
    expect(groupOf(p)).toBe("ready");
    expect(statusLabel(p)).toBe("Ready");
    expect(statusLabel({ ...p, status: "disconnected" })).toBe("Install failed");
    expect(groupOf({ ...p, status: "disconnected" })).toBe("attention");
  });
});

describe("Claude follows the status the host streams", () => {
  test("a rejected token needs attention though the last answer said connected", () => {
    const p = providerOf(
      listed("claude", { longLivedToken: true }),
      [],
      claude({ state: "signed-out", reason: "token-rejected", ignoredEnv: ["ANTHROPIC_API_KEY"] }),
    );
    expect(groupOf(p)).toBe("attention");
    expect(statusLabel(p)).toBe("Token rejected");
    expect(p.ignoredEnv).toEqual(["ANTHROPIC_API_KEY"]);
  });

  test("a check behind a known state does not show", () => {
    const asked = listed("claude", { checking: true, status: "unknown" });
    expect(statusLabel(providerOf(asked, [], claude({ state: "ready" })))).toBe("Ready");
    expect(statusLabel(providerOf(asked, [], claude({ state: "unknown" })))).toBe("Checking");
  });

  test("plan limits are asked for only while it runs on the account", () => {
    const usage = (over: Partial<ModelProvider>) =>
      hasPlanUsage(providerOf(listed("claude", over), [], claude({})));
    expect(usage({})).toBe(true);
    expect(usage({ longLivedToken: true })).toBe(false);
    expect(usage({ gateway: { baseUrl: "https://x.example", auth: "bearer" } })).toBe(false);
    expect(usage({ login: { url: "https://x.example" } })).toBe(false);
  });
});

test("a closed row names the account, the models and an untested CLI", () => {
  const account = { method: "chatgpt", email: "a@x.example", organization: null, plan: "Plus" };
  const p = providerOf(
    listed("codex", { account, untested: true, cliVersion: "9.0.0" }),
    [],
    undefined,
  );
  expect(summaryOf(p)).toBe("a@x.example · Plus · 1 model · 9.0.0 is untested");
  expect(summaryOf({ ...p, status: "disconnected" })).toBe("Billed to your plan");
});

test("a model carries its maker's mark, not that of the provider or the router it comes through", () => {
  expect(modelMark({ id: "claude-opus-4", name: "Opus" }, "antigravity")).toBe("claude-color");
  expect(modelMark({ id: "openrouter/deepseek/deepseek-chat", name: "Chat" }, "pi")).toBe(
    "deepseek-color",
  );
  expect(modelMark({ id: "openai-codex/o9", name: "O9" }, "pi")).toBe("pi");
});
