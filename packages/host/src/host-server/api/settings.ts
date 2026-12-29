import {
  ClaudeGateway,
  ClaudeLongLivedToken,
  type ClaudeTokenSaved,
  ClaudeLoginCode,
  type ClaudeLoginStart,
  type ClaudeUsage,
  type HarnessCatalogs,
  HarnessInstall,
  Instructions,
  MemoryUpdate,
  type ModelProvider,
  type ModelProviders,
  ModelProvidersAsk,
  type ProviderStatus,
} from "@tomte/contract/api";
import { HarnessId } from "@tomte/contract/events";
import type { ClaudeState } from "@tomte/contract/host-status";

import {
  botMemoryPath,
  getBot,
  instructionsPath,
  readMemory,
  userMemoryPath,
  writeMemory,
} from "../../bots/index.ts";
import { CLAUDE_MODELS, HARNESSES, remoteLoginCommand } from "../../harness/index.ts";
import { hostCommand } from "../../platform/launch.ts";
import {
  claudeGatewaySecretName,
  claudeLongLivedTokenSecretName,
  claudeTokenRejectedSecretName,
} from "../../platform/secrets.ts";
import { json } from "../http.ts";
import type { ApiContext, ApiRoutes } from "./context.ts";

const PROVIDER_STATUS: Record<ClaudeState, ProviderStatus> = {
  "signed-in": "connected",
  "signed-out": "disconnected",
  unknown: "unknown",
};

/** Routes behind the Settings screen and the bot's memory page: the user's instructions, memory files and model providers. Each addresses no open bot. */
export function settingsRoutes({
  dataRoot,
  claude,
  harnesses,
  config,
  chats,
  events,
  secrets,
}: ApiContext): ApiRoutes {
  const card = (id: HarnessId) => {
    const { name, vendor, notes, connect, providers } = HARNESSES[id];
    return { id, name, vendor, notes, connect, loginHint: providers?.hint ?? null };
  };

  let checkingClaude = false;
  /** Asks the CLI about its sign-in behind the answer, which carries what the host knows until then. */
  const recheckClaude = () => {
    checkingClaude = true;
    void claude.recheck("providers").finally(() => (checkingClaude = false));
  };

  const claudeProvider = (): ModelProvider => {
    const { state, account, cliVersion: version } = claude.report();
    const gateway = claude.gateway();
    const remoteLogin = config.mode === "remote" ? remoteLoginCommand(config) : null;
    const cli = claude.cli();
    return {
      ...card("claude"),
      ...(remoteLogin && {
        connect: `Sign in on this page, or run \`${remoteLogin}\` in a terminal on the host.`,
      }),
      ...(!cli && {
        connect: "Install it here, or put `claude` on the host's `PATH` and press Refresh.",
      }),
      access: gateway ? "api_key" : "subscription",
      status: cli ? PROVIDER_STATUS[state] : "disconnected",
      detail: cli ? `${cli.path} (${cli.source})` : "claude is not installed",
      models: cli ? CLAUDE_MODELS : [],
      account,
      cliVersion: version,
      gateway: gateway ?? null,
      longLivedToken: claude.hasLongLivedToken(),
      login: claude.login.pending() ?? null,
      install: harnesses.claudeInstall(),
      untested: false,
      loginCommand: remoteLogin,
      checking: checkingClaude,
    };
  };

  const provider = async (id: HarnessId): Promise<ModelProvider> => {
    if (id === "claude") return claudeProvider();
    const example = HARNESSES[id].providers?.example;
    const { found, ...state } = harnesses.card(id);
    return {
      ...card(id),
      ...state,
      access: "subscription",
      account: null,
      gateway: null,
      longLivedToken: false,
      login: null,
      // Null when signing in would not help: the CLI is missing or does not work.
      loginCommand:
        found && state.status !== "failed"
          ? hostCommand("login", id, ...(example ? [example] : []), "--data-root", dataRoot)
          : null,
    };
  };

  return {
    "/api/memory/update": async ({ res, parse }) => {
      const update = parse(MemoryUpdate);
      if (update.scope === "user") writeMemory(userMemoryPath(dataRoot), update.text);
      else {
        if (!getBot(dataRoot, update.botId)) return json(res, { error: "no such bot" }, 404);
        writeMemory(botMemoryPath(dataRoot, update.botId), update.text);
      }
      // What the page shows is the file as saved (trimmed), and only the open bot's memory is on the page.
      if (update.scope === "user" || update.botId === chats.currentBotId())
        events.broadcast({
          type: "memory",
          scope: update.scope,
          text: readMemory(
            update.scope === "user"
              ? userMemoryPath(dataRoot)
              : botMemoryPath(dataRoot, update.botId),
          ),
        });
      chats.reconfigure(update.scope === "user" ? undefined : update.botId, "memory changed");
      return json(res, { ok: true });
    },
    "/api/instructions": async ({ res }) =>
      json(res, { text: readMemory(instructionsPath(dataRoot)) } satisfies Instructions),
    "/api/instructions/update": async ({ res, parse }) => {
      writeMemory(instructionsPath(dataRoot), parse(Instructions).text);
      chats.reconfigure(undefined, "instructions changed");
      return json(res, { ok: true });
    },
    "/api/providers": async ({ res, parse }) => {
      const { check } = parse(ModelProvidersAsk);
      if (check !== "none") {
        harnesses.forget(check);
        recheckClaude();
      }
      return json(res, {
        providers: await Promise.all(HarnessId.options.map(provider)),
      } satisfies ModelProviders);
    },
    "/api/providers/install": async ({ res, parse }) => {
      const { id } = parse(HarnessInstall);
      if (!harnesses.install(id))
        return json(res, { error: `${HARNESSES[id].name} cannot be installed from here` }, 400);
      return json(res, { ok: true });
    },
    "/api/harnesses": async ({ res }) =>
      json(res, { harnesses: await harnesses.list() } satisfies HarnessCatalogs),
    "/api/providers/claude/usage": async ({ res }) => {
      try {
        return json(res, (await claude.usage()) satisfies ClaudeUsage);
      } catch (e) {
        return json(res, { error: `Could not read usage: ${(e as Error).message}` }, 502);
      }
    },
    "/api/providers/claude/login": async ({ res }) => {
      try {
        return json(res, (await claude.login.start()) satisfies ClaudeLoginStart);
      } catch (e) {
        return json(res, { error: (e as Error).message }, 502);
      }
    },
    "/api/providers/claude/login/code": async ({ res, parse }) => {
      const { code } = parse(ClaudeLoginCode);
      if (!claude.login.pending())
        return json(res, { error: "no Claude sign-in is in progress" }, 409);
      try {
        await claude.login.submit(code);
      } catch (e) {
        return json(res, { error: (e as Error).message }, 400);
      }
      return json(res, {
        ok: true,
        status: PROVIDER_STATUS[(await claude.recheck("login")).state],
      });
    },
    "/api/providers/claude/login/cancel": async ({ res }) => {
      claude.login.cancel();
      return json(res, { ok: true });
    },
    "/api/providers/claude/gateway": async ({ res, parse }) => {
      const gateway = parse(ClaudeGateway);
      await secrets.set(claudeGatewaySecretName, JSON.stringify(gateway));
      claude.setGateway(gateway);
      chats.reconfigure(undefined, "model provider changed");
      return json(res, { ok: true });
    },
    "/api/providers/claude/gateway/remove": async ({ res }) => {
      await secrets.delete(claudeGatewaySecretName);
      claude.setGateway(undefined);
      chats.reconfigure(undefined, "model provider changed");
      return json(res, { ok: true });
    },
    "/api/providers/claude/token": async ({ res, parse }) => {
      const { token } = parse(ClaudeLongLivedToken);
      await secrets.set(claudeLongLivedTokenSecretName, token);
      await secrets.delete(claudeTokenRejectedSecretName);
      claude.setLongLivedToken(token);
      chats.reconfigure(undefined, "model provider changed");
      return json(res, {
        ok: true,
        status: PROVIDER_STATUS[(await claude.recheck("long-lived-token")).state],
      } satisfies ClaudeTokenSaved);
    },
    "/api/providers/claude/token/remove": async ({ res }) => {
      await secrets.delete(claudeLongLivedTokenSecretName);
      await secrets.delete(claudeTokenRejectedSecretName);
      claude.setLongLivedToken(undefined);
      chats.reconfigure(undefined, "model provider changed");
      return json(res, { ok: true });
    },
  };
}
