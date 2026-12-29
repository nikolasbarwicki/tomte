import {
  ClaudeGateway,
  ClaudeLongLivedToken,
  type ClaudeTokenSaved,
  ClaudeLoginCode,
  type ClaudeLoginStart,
  type ClaudeUsage,
  type HarnessCatalogs,
  Instructions,
  MemoryUpdate,
  type ModelProvider,
  type ModelProviders,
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
import { HARNESSES, cliVersion, remoteLoginCommand } from "../../harness/index.ts";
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
  cli,
  claude,
  harnesses,
  config,
  chats,
  events,
  secrets,
}: ApiContext): ApiRoutes {
  const card = (id: HarnessId) => {
    const { name, vendor, notes, connect } = HARNESSES[id];
    return { id, name, vendor, notes, connect };
  };

  const claudeProvider = async (): Promise<ModelProvider> => {
    const { state } = await claude.recheck("providers");
    const { account, cliVersion: version } = claude.report();
    const gateway = claude.gateway();
    const remoteLogin = config.mode === "remote" ? remoteLoginCommand(config) : null;
    return {
      ...card("claude"),
      ...(remoteLogin && {
        connect: `Sign in on this page, or run \`${remoteLogin}\` in a terminal on the host.`,
      }),
      access: gateway ? "api_key" : "subscription",
      status: PROVIDER_STATUS[state],
      detail: `${cli.path} (${cli.source})`,
      models: (await harnesses.get("claude")).models,
      account,
      cliVersion: version,
      gateway: gateway ?? null,
      longLivedToken: claude.hasLongLivedToken(),
      sshCommand: remoteLogin,
      login: claude.login.pending() ?? null,
    };
  };

  const provider = async (id: HarnessId): Promise<ModelProvider> => {
    if (id === "claude") return claudeProvider();
    const { available, detail, models } = await harnesses.get(id);
    const path = harnesses.path(id);
    return {
      ...card(id),
      access: "subscription",
      status: available ? "connected" : "disconnected",
      detail,
      models,
      account: null,
      cliVersion: path ? await cliVersion(path) : null,
      gateway: null,
      longLivedToken: false,
      sshCommand: null,
      login: null,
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
    "/api/providers": async ({ res }) =>
      json(res, {
        providers: await Promise.all(HarnessId.options.map(provider)),
      } satisfies ModelProviders),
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
