import type { Database } from "bun:sqlite";
import { fileURLToPath } from "node:url";

import { ClaudeGateway } from "@tomte/contract/api";
import { HarnessId, type IntegrationsEvent, type RoutinesEvent } from "@tomte/contract/events";
import type { ClaudeState } from "@tomte/contract/host-status";

import {
  allowsTool,
  allowTool,
  createBot,
  createUsageMeter,
  getBot,
  listBots,
  botFilesPath,
  currentSession,
  deleteActivity,
  deleteOrigin,
  deleteAllowances,
  deleteBotUsage,
  reveal,
  setChatMode,
  sessionsOfBot,
  trashBot,
} from "../bots/index.ts";
import {
  createBrowser,
  sandboxStatus,
  type BrowserEndpoint,
  type BrowserRuntimeOptions,
  type LiveViewOptions,
  type SandboxStatus,
} from "../browser/index.ts";
import {
  createCards,
  createChannels,
  createTelegramChannel,
  type Channel,
  type Channels,
  type TelegramOptions,
} from "../channels/index.ts";
import { createDeviceAuth, type DeviceAuth } from "../device-auth/index.ts";
import { createEvents, eventsPath } from "../events/index.ts";
import { createHandoffs, type BotsEndpoint } from "../handoffs/index.ts";
import {
  combineLeases,
  VERSION,
  createClaudeAccess,
  createHarnessDirectory,
  resolveCli,
  type AdapterId,
  type HostServersSource,
  type ResolvedCli,
} from "../harness/index.ts";
import { createIntegrations, type GoogleEndpoints } from "../integrations/index.ts";
import { createLoopStore } from "../loop/index.ts";
import { AGENT_ADDRESS, clientOrigin, agentOrigin, type HostConfig } from "../platform/config.ts";
import { snapshotDatabase } from "../platform/db.ts";
import { openSecrets } from "../platform/file-secrets.ts";
import { hostCommand } from "../platform/launch.ts";
import {
  claudeGatewaySecretName,
  claudeLongLivedTokenSecretName,
  claudeTokenRejectedSecretName,
  type SecretStore,
} from "../platform/secrets.ts";
import { TokenRegistry } from "../platform/tokens.ts";
import { ensureWorkspace } from "../platform/workspace.ts";
import { createPresence } from "../presence/index.ts";
import {
  createRoutines,
  createRoutinesEndpoint,
  type RoutinesEndpoint,
} from "../routines/index.ts";
import { serveUi, type UiAssets } from "../ui/index.ts";
import { createRunGate, createUpkeep, type UpkeepOptions } from "../upkeep/index.ts";
import { createWaits } from "../waits/index.ts";
import { absenceActions } from "./absence.ts";
import { externalEventsRoute } from "./api/external-events.ts";
import { hostInfoRoute } from "./api/host-info.ts";
import { createApi } from "./api/index.ts";
import { oauthCallback } from "./api/integrations.ts";
import { pairRoute } from "./api/pair.ts";
import { withBoundary } from "./boundary.ts";
import { createChats } from "./chats.ts";
import { createDeviceSessions } from "./device-sessions.ts";
import { createEventCards } from "./event-cards.ts";
import { createEventStream } from "./events.ts";
import { createHostAlerts, hostNameOf } from "./host-alerts.ts";
import { createHostStatus } from "./host-status.ts";
import { agentRoutes, clientRoutes, createRequestListener } from "./http.ts";
import { createHostIsolation } from "./isolation.ts";
import { openListener } from "./listener.ts";
import { createNewBotSettings } from "./new-bot.ts";
import { createPhoneChat, forwardToOrigin } from "./phone-chat.ts";
import { runNotice } from "./run-notices.ts";
import { createTranscripts } from "./transcript.ts";
import { filesEvent, memoryEvents } from "./views.ts";
import { createWaitCards } from "./wait-cards.ts";

export interface HostServerOptions {
  /** Deployment choices parsed once at startup: the data root, where to listen and what URL users reach, and Vite. */
  config: HostConfig;
  /**
   * The Claude CLI: a fixed one, or how to look for one; looked for as every harness's CLI is when omitted. Local mode starts
   * without one and finds one installed later; remote mode refuses to start.
   */
  cli?: ResolvedCli | (() => ResolvedCli | undefined);
  db: Database;
  /** Where secrets live; the store `config.secrets` names (the OS keychain or the encrypted file) when omitted. */
  secrets?: SecretStore;
  /** The bot to open first; the most recently active bot when omitted. */
  botId?: string | undefined;
  /** Overrides for the browser engine, Chrome and the engine's environment. */
  browser?: BrowserRuntimeOptions;
  /** Whether the shell sandbox can run; checks this platform when omitted. */
  sandbox?: () => SandboxStatus;
  /** Shows a path in the OS file manager when `config.reveal` is on; the real file manager when omitted. */
  reveal?: (path: string, log: (line: string) => void) => void;
  /** Pacing overrides for the browser live view. */
  liveView?: Pick<LiveViewOptions, "maxFps" | "retryMs">;
  /** How long the user may hold a bot's browser without input before control ends; 30 minutes when omitted. */
  takeoverInactivityMs?: number;
  /** The built web UI the client listener serves; every request no route claims answers 404 without it. Ignored when `config.vite` is on. */
  ui?: UiAssets;
  /**
   * Channel adapters to run besides Telegram, given the function that hands an update to the host (`Channels.receive`); none when omitted.
   * Tests pass a fake channel here.
   */
  channelAdapters?: (receive: Channels["receive"]) => Channel[];
  /** The Telegram adapter's API base URL and timing; Telegram's own API with its own timing when omitted. Tests point it at a fake server. */
  telegram?: TelegramOptions;
  /** Timing of the cards sent to channels; tests set it so a send that failed is tried again soon. */
  cards?: { retryMs?: number };
  /** Timing of the messages sent to channels beside the cards (results of runs, host problems); tests set it so a send that failed is tried again soon. */
  notices?: { retryMs?: number };
  /** The clock device auth reads for pairing code expiry and human waits read for their 24-hour expiry, in epoch milliseconds; the system clock when omitted. */
  now?: () => number;
  /** How long an idle background-tasks front stays open; 10 minutes when omitted. */
  frontIdleMs?: number;
  /** How often the absence check runs; an hour when omitted. */
  absenceCheckMs?: number;
  /** The locked tools (`mcp__<server>__<tool>`) in place of the Google services' own; tests inject them. */
  lockedTools?: ReadonlySet<string>;
  /** Where the host reaches Google (sign-in, tokens, the hosted MCP servers); Google's own endpoints for any left out. Tests and smokes point them at a fake. */
  google?: Partial<GoogleEndpoints>;
  /** How often the Claude sign-in is checked when nothing else asks; 10 minutes when omitted. */
  claudeRecheckMs?: number;
  /** How long an MCP call may wait for the owner before what it asks is parked, on a harness that limits calls; the harness's own time when omitted. */
  parkAfterMs?: number;
  /** The CLIs of the harnesses besides Claude Code, one left out counting as not installed; the installed ones when omitted. Tests point them at fakes, so a test host never runs a real one. */
  harnessPaths?: Partial<Record<AdapterId, string>>;
  /** The update helper's configuration file, how often the release feed is asked and the HTTP client it uses; the real ones when omitted. Tests point them at a fake release directory. */
  upkeep?: Pick<
    UpkeepOptions,
    "confPath" | "checkEveryMs" | "fetch" | "drainOverdueMs" | "resultPollMs" | "applyTimeoutMs"
  > & {
    /** How often a closed run gate counts the work still running; a second when omitted. */ gatePollMs?: number;
  };
}

export interface HostServer {
  /** The client listener's loopback URL: the web UI, `/api/*`, live view and `/oauth/callback`. */
  clientUrl: string;
  /** The agent listener's loopback URL: the browser endpoint, the bots endpoint and the routines endpoint. */
  agentUrl: string;
  /** The origin users and OAuth providers reach. */
  publicUrl: string;
  /** The browser endpoint's token leases, so a caller can act as a bot session. */
  browser: BrowserEndpoint;
  /** The bots endpoint's token leases, so a caller can act as a bot session. */
  bots: BotsEndpoint;
  /** The routines endpoint's token leases, so a caller can act as a bot session. */
  routines: RoutinesEndpoint;
  /** Pairing codes and device tokens, so a caller can pair a device without going through the exchange. */
  devices: DeviceAuth;
  /** The channels and their links, so a caller can feed an update in or send to the linked account. */
  channels: Channels;
  currentBotId: () => string | undefined;
  /** Whether the bot is working (a turn, a busy background-tasks front or a headless run): deleting it, a new session and a mode switch are refused then. */
  isWorking: (botId: string) => boolean;
  /** Whether the Claude CLI is signed in, as the last check reported; `unknown` until one has answered. */
  signInState: () => ClaudeState;
  /** Closes every thread and browser, then stops listening. */
  close(): Promise<void>;
  /** Everything the host holds for a bot being deleted: its open handoffs fail, its routines and browser go, its chat closes, and its directory moves to the trash (`bots/.trash/`). */
  removeBot(botId: string): Promise<void>;
}

/** How often the absence check runs unless a test says otherwise. */
const ABSENCE_CHECK_MS = 60 * 60_000;

export async function createHostServer(o: HostServerOptions): Promise<HostServer> {
  const { db } = o;
  const dataRoot = o.config.dataRoot;
  const given = o.cli;
  const findCli =
    typeof given === "function" ? given : given ? () => given : () => resolveCli(dataRoot);
  const remote = o.config.mode === "remote";
  if (remote && !findCli())
    throw new Error(
      `refusing to start: remote mode runs bots on Claude Code only (the other harnesses run in local mode), and no claude binary resolved (CLAUDE_PATH, managed copy, PATH); set CLAUDE_PATH or run \`${hostCommand("install-cli", "--data-root", dataRoot)}\``,
    );
  const secrets = o.secrets ?? openSecrets(o.config);
  const cwd = ensureWorkspace(dataRoot);
  const initial = o.botId ? getBot(dataRoot, o.botId) : listBots(dataRoot)[0];
  if (o.botId && !initial) throw new Error(`no bot ${o.botId} in ${dataRoot}`);
  const loop = createLoopStore(db);
  // No agent survives a host that went down, so whatever the log says still runs was cut off.
  loop.interruptRunning(Date.now());

  const clientListener = await openListener(o.config.bind.address, o.config.bind.port);
  const agentListener = await openListener(AGENT_ADDRESS, 0).catch(async (e) => {
    await clientListener.stop();
    throw e;
  });
  const clientAt = clientOrigin(o.config, clientListener.port);
  const agentAt = agentOrigin(agentListener.port);

  const sandbox = o.sandbox ?? (() => sandboxStatus());
  const events = createEventStream();
  const { broadcast } = events;
  const tokens = new TokenRegistry();
  const waits = createWaits({
    db,
    emit: (botId, e) => chats.emitTo(botId, e),
    deliver: (botId, text, taskId, taken) =>
      void chats
        .deliver(botId, text, taskId, taken)
        .catch((e) =>
          console.error(`[waits] delivery to ${botId} failed: ${(e as Error).message}`),
        ),
    claim: (wait, text) => chats.claim(wait, text),
    alwaysAllow: (botId, tool) => allowTool(db, botId, tool, (o.now ?? Date.now)()),
    context: (botId) => {
      const bot = getBot(dataRoot, botId);
      const run = chats.runOf(botId);
      return { sessionId: run?.sessionId ?? (bot && currentSession(bot)), runId: run?.runId };
    },
    ...(o.now !== undefined && { now: o.now }),
  });
  const browser = await createBrowser({
    dataRoot,
    secrets,
    headedAllowed: o.config.headedBrowser,
    autoInstall: o.config.sidecar,
    tokens,
    agent: agentAt,
    bot: (botId) => getBot(dataRoot, botId),
    filesDir: (botId) => botFilesPath(dataRoot, botId),
    waits,
    deliver: (botId, text) => void chats.deliver(botId, text),
    sandbox,
    ...(o.browser !== undefined && { runtime: o.browser }),
    ...(o.liveView !== undefined && { liveView: o.liveView }),
    ...(o.takeoverInactivityMs !== undefined && { takeoverInactivityMs: o.takeoverInactivityMs }),
  });
  const handoffs = createHandoffs({
    db,
    tokens,
    host: agentAt,
    show: (botId, card) => chats.emitTo(botId, card),
    cards: () =>
      listBots(dataRoot).map((bot) => ({
        id: bot.id,
        name: bot.name,
        description: bot.purpose,
        status: chats.isWorking(bot.id) ? "working" : "idle",
      })),
    botName: (botId) => getBot(dataRoot, botId)?.name,
    filesDir: (botId) => botFilesPath(dataRoot, botId),
    deliver: (botId, text) =>
      void chats
        .deliver(botId, text)
        .catch((e) => console.error(`[bots] delivery to ${botId} failed: ${(e as Error).message}`)),
    unattended: (botId) => chats.unattended(botId),
    // The way the create-bot route does it, but the owner's open chat stays where it is. A new bot has the browser off, and the
    // tool sets nothing else of it.
    newBotSettings: () => newBotSettings(),
    createBot: (spec, on) => {
      const bot = createBot(
        dataRoot,
        spec.name,
        spec.purpose,
        undefined,
        undefined,
        spec.memory,
        on,
      );
      if (spec.chatMode !== "standard") setChatMode(dataRoot, bot.id, spec.chatMode);
      botsChanged();
      chats.announceBots();
      return { id: bot.id, name: bot.name, chatMode: spec.chatMode };
    },
  });
  const externalEvents = createEvents({
    db,
    secrets,
    botExists: (botId) => getBot(dataRoot, botId) !== undefined,
    relay: { configPath: o.config.relayConfig, remote: o.config.mode === "remote" },
    routeUrl: (botId) => `${clientAt.localUrl}${eventsPath(botId)}`,
    publicRouteUrl: (botId) => `${clientAt.publicUrl}${eventsPath(botId)}`,
    onChange: (botId, changed) => {
      chats.updateExternal(botId, changed);
      if (botId === chats.currentBotId()) broadcast(externalEvents.work(botId));
      // An item that left `open` has its card edited; a notice leaves no transcript row, so this does not depend on `changed`.
      void cards.sync();
    },
    onNeedsYou: () => chats.announceBots(),
    onOpened: () => void cards.sync(),
    deliver: (botId, text) =>
      void chats
        .deliver(botId, text)
        .catch((e) =>
          console.error(`[events] delivery to ${botId} failed: ${(e as Error).message}`),
        ),
  });
  const isolation = createHostIsolation({ config: o.config, sandbox });
  const hostServers: HostServersSource = (botId) =>
    combineLeases([
      browser.endpoint.lease(botId),
      handoffs.endpoint.lease(botId),
      routinesEndpoint.lease(botId),
      isolation(botId),
    ]);
  /**
   * A background-tasks front only talks, hands off and manages routines: no browser, and the same isolation as the bot's own thread.
   * It is never a scheduled run, so its routines lease is attended: a routine run of the bot (headless, in a session of its own)
   * does not stop the owner creating routines from the front's chat.
   */
  const frontServers: HostServersSource = (botId) =>
    combineLeases([
      handoffs.endpoint.lease(botId, { attended: true }),
      routinesEndpoint.lease(botId, { attended: true }),
      isolation(botId),
    ]);
  /** A task works with the bot's files and integrations; everything else that is the bot's is the front's. */
  const taskServers: HostServersSource = (botId) => combineLeases([isolation(botId)]);
  /** Other bots' directories are on every bot's deny-read list, so a bot that appears or goes reaches the open sessions. */
  const botsChanged = () => {
    statusChanged();
    if (o.config.isolateAllBots) chats.reconfigure(undefined, "bots changed");
  };
  const removeBot = async (botId: string) => {
    // The sessions the database and bot.json name, read before they go: the routines' rows cascade away and the bot's directory is trashed.
    const sessions = [...(getBot(dataRoot, botId)?.sessions ?? []), ...sessionsOfBot(db, botId)];
    // Handoffs first: failing them names the bot, which needs its settings still in place.
    handoffs.removeBot(botId);
    await routines.removeBot(botId);
    // After the trash move the bot no longer exists, so messages the browser cleanup sends it (a cancelled takeover) go nowhere.
    trashBot(dataRoot, botId);
    deleteActivity(db, botId);
    deleteOrigin(db, botId);
    deleteAllowances(db, botId);
    loop.removeBot(botId);
    await externalEvents.removeBot(botId);
    void cards.sync();
    await chats.drop(botId);
    // Last of the session data, once no thread of the bot is left to write a mark again.
    deleteBotUsage(db, botId, sessions);
    await browser.removeBot(botId);
    // Its waits are gone with it, and so are their cards.
    void cards.sync();
    botsChanged();
  };
  const integrations = createIntegrations({
    db,
    hostDir: dataRoot,
    secrets,
    ...(o.lockedTools !== undefined && { lockedTools: o.lockedTools }),
    ...(o.google !== undefined && { google: o.google }),
    oauthRedirectUrl: `${clientAt.publicUrl}/oauth/callback`,
    onChange: () => {
      broadcast(integrationsEvent());
      chats.reconfigure(undefined, "integrations changed");
    },
  });
  const transcripts = createTranscripts({
    cwd,
    dataRoot,
    db,
    handoffs,
    events: externalEvents,
    loop,
  });
  const claude = createClaudeAccess(o.config, findCli, {
    ...(o.claudeRecheckMs !== undefined && { recheckMs: o.claudeRecheckMs }),
    onTokenRejected: (digest) =>
      void secrets.set(claudeTokenRejectedSecretName, digest).catch((e: unknown) => {
        const why = e instanceof Error ? e.message : String(e);
        console.error(`[claude] could not keep that the long-lived token was rejected: ${why}`);
      }),
  });
  // An update closes it: user messages are refused, scheduled routines wait, and the update waits for `chats.active()` to reach zero. It reopens
  // by catching up what the routines missed meanwhile.
  const { gatePollMs, ...upkeepOptions } = o.upkeep ?? {};
  const gate = createRunGate({
    active: () => chats.active(),
    opened: () => {
      routines.catchUp();
      chats.releaseHeld();
    },
    ...(gatePollMs !== undefined && { pollMs: gatePollMs }),
  });
  const upkeep = createUpkeep({
    version: VERSION,
    sidecar: o.config.sidecar,
    dataRoot,
    gate,
    snapshot: (path) => snapshotDatabase(db, path),
    ...upkeepOptions,
  });
  const harnesses = createHarnessDirectory({
    claude,
    dataRoot,
    remote,
    paths: o.harnessPaths,
    log: (l) => console.error(l),
  });
  const newBotSettings = createNewBotSettings({ dataRoot, db, harnesses });
  const botHarnesses = () => new Set(listBots(dataRoot).map((b) => b.harness));
  const hostStatus = createHostStatus({
    config: o.config,
    claude,
    harnesses,
    used: botHarnesses,
    upkeep,
  });
  /** Tells the page and the owner's channels the host's status as it is now. */
  const statusChanged = () => {
    const status = hostStatus.current();
    broadcast(hostStatus.event(status));
    hostAlerts.sync(status);
  };
  /** Set once the host listens: no harness is probed before that, so a slow CLI never delays the start. */
  let probing = false;
  /**
   * Asks the harnesses whose state the status needs: those bots run on, and every one while Claude cannot run a bot, to tell
   * whether anything can.
   */
  const probeHarnesses = () => {
    if (!probing) return;
    const claudeDown = !claude.cli() || claude.status().state === "signed-out";
    const used = botHarnesses();
    harnesses.probe(
      HarnessId.options.filter((id) => id !== "claude").filter((id) => claudeDown || used.has(id)),
    );
  };
  const storedGateway = await secrets.get(claudeGatewaySecretName);
  if (storedGateway) {
    try {
      claude.setGateway(ClaudeGateway.parse(JSON.parse(storedGateway)));
    } catch {
      console.error(
        `[claude] the stored custom provider (${claudeGatewaySecretName}) is malformed; ignored`,
      );
    }
  }
  const storedToken = await secrets.get(claudeLongLivedTokenSecretName);
  if (storedToken)
    claude.setLongLivedToken(
      storedToken,
      (await secrets.get(claudeTokenRejectedSecretName)) ?? undefined,
    );
  const chats = createChats({
    parkAfterMs: o.parkAfterMs,
    cwd,
    dataRoot,
    claude,
    harnesses,
    db,
    integrations,
    ...(o.frontIdleMs !== undefined && { frontIdleMs: o.frontIdleMs }),
    hostServers,
    frontServers,
    taskServers,
    loop,
    gate,
    botEnv: (botId) => externalEvents.env(botId),
    approveAll: !o.config.askApproval,
    allows: (botId, tool) => allowsTool(db, botId, tool),
    meter: createUsageMeter(db, o.now),
    handoffs,
    events: externalEvents,
    items: {
      isOpen: (botId, id) => externalEvents.isOpen(botId, id),
      acted: (botId, id, answer) => void externalEvents.answer(botId, id, answer),
    },
    transcript: (bot) => transcripts.transcript(bot),
    waits,
    routineName: (runId) => routines.nameOfRun(runId),
    routinesEvent: (botId) => routinesEvent(botId),
    workEvent: (botId) => externalEvents.work(botId),
    broadcast,
    botSaid: (botId, text) => botSaid(botId, text),
  });
  // Before the routines: a run that ends while the host starts can send its result through them.
  const channels = createChannels({
    db,
    // Any update from the linked account (a message, a button, free text no card takes) is the owner being here. A failed write never fails the update.
    onActivity: () => {
      try {
        presence.touch();
      } catch (e) {
        console.error(`[presence] recording the owner's action failed: ${(e as Error).message}`);
      }
    },
    publicUrl: clientAt.publicUrl,
    ...(o.now !== undefined && { now: o.now }),
    ...(o.notices?.retryMs !== undefined && { noticeRetryMs: o.notices.retryMs }),
  });
  const botSaid = forwardToOrigin({ dataRoot, db, channels });
  const hostAlerts = createHostAlerts({
    hostName: hostNameOf(clientAt.publicUrl),
    notify: (notice) => void channels.notify(notice),
  });
  claude.onChange(() => {
    statusChanged();
    probeHarnesses();
  });
  upkeep.onChange(statusChanged);
  const stopHarnessNews = harnesses.onChange(statusChanged);
  const receive: Channels["receive"] = (kind, inbound) => channels.receive(kind, inbound);
  channels.register(
    createTelegramChannel({ secrets, receive, ...(o.telegram && { options: o.telegram }) }),
  );
  for (const adapter of o.channelAdapters?.(receive) ?? []) channels.register(adapter);
  const routines = createRoutines({
    db,
    dataRoot,
    execute: chats.execute,
    waits,
    gate,
    notice: async (botId, text) => chats.emitTo(botId, { type: "info", text }),
    deliver: (botId, text) => chats.deliver(botId, text),
    events: externalEvents,
    onChange: (botId) => {
      if (botId === chats.currentBotId()) broadcast(routinesEvent(botId));
    },
    // The run row is the record; a notice that cannot be sent never changes it.
    onRunEnded: (end) => {
      const notice = runNotice(end);
      if (notice && getBot(dataRoot, end.routine.botId)) void channels.notify(notice);
    },
  });
  const routinesEndpoint = createRoutinesEndpoint({
    host: agentAt,
    tokens,
    routines,
    unattended: (botId) => chats.unattended(botId),
    now: Date.now,
  });
  const presence = createPresence({
    db,
    pauseAfterDays: o.config.pauseAfterAbsenceDays,
    ...(o.now !== undefined && { now: o.now }),
    ...absenceActions({
      routines,
      events: externalEvents,
      botIds: () => listBots(dataRoot).map((b) => b.id),
    }),
  });
  // A run's waits are told to the run: an answer resumes it, an expiry fails it.
  waits.subscribe((e) => {
    if (e.type === "closed") routines.waitClosed(e.wait);
    // An open wait is a Needs-you item: the sidebar and the banner follow it as it opens and closes.
    chats.announceBots();
  });
  const integrationsEvent = (): IntegrationsEvent => ({
    type: "integrations",
    integrations: integrations.list(),
  });
  const routinesEvent = (botId: string): RoutinesEvent => ({
    type: "routines",
    botId,
    routines: routines.list(botId),
  });

  // Before the waits start: one that expired while the host was down can raise a notice, which the cards then hear of.
  const phoneChat = createPhoneChat({ dataRoot, db, chats, now: o.now ?? Date.now });
  const cards = createCards({
    db,
    channels,
    chat: phoneChat,
    sources: [
      createEventCards({ events: externalEvents, chats }),
      createWaitCards({ waits, chats, botName: (botId) => getBot(dataRoot, botId)?.name }),
    ],
    publicUrl: clientAt.publicUrl,
    ...(o.now !== undefined && { now: o.now }),
    ...(o.cards?.retryMs !== undefined && { retryMs: o.cards.retryMs }),
  });
  channels.handle((kind, inbound) => cards.receive(kind, inbound));
  // A newly linked account gets the cards that waited for one.
  channels.onLinked(() => void cards.sync());

  claude.start();
  upkeep.start();
  // Every kind has its handler by now: what a restart left unanswerable is cancelled, and overdue waits expire.
  waits.start();
  if (initial) await chats.switchTo(initial);
  void transcripts
    .backfillActivity()
    .then(chats.announceBots)
    .catch((e) => console.error(`[host] activity backfill failed: ${(e as Error).message}`));

  const webRoot = fileURLToPath(new URL("../../../web", import.meta.url));
  const vite = o.config.vite
    ? await import("vite").then((v) =>
        v.createServer({
          root: webRoot,
          server: { middlewareMode: true, hmr: { server: clientListener.http } },
          appType: "spa",
        }),
      )
    : undefined;
  const serveBuiltUi = serveUi(o.ui ?? { read: async () => undefined });

  const devices = createDeviceAuth({ db, ...(o.now !== undefined && { now: o.now }) });
  // A wait opening gets its card, and one closing any way gets its card edited.
  waits.subscribe(() => void cards.sync());
  const sessions = createDeviceSessions();
  const api = createApi({
    botsChanged,
    removeBot,
    cwd,
    headedBrowser: o.config.headedBrowser,
    pauseAfterAbsenceDays: o.config.pauseAfterAbsenceDays,
    hasActiveTasks: (botId) => loop.hasActive(botId),
    dataRoot,
    claude,
    harnesses,
    newBotSettings,
    statusChanged,
    upkeep,
    config: o.config,
    db,
    chats,
    browser,
    routines,
    integrations,
    secrets,
    devices,
    channels,
    sessions,
    externalEvents,
    events,
    reveal: o.config.reveal ? (o.reveal ?? reveal) : undefined,
    snapshot: () => {
      // A CLI may have been installed since; a page that opens must not wait for its answer for good.
      probeHarnesses();
      const botId = chats.currentBotId();
      return [
        chats.botsEvent(),
        integrationsEvent(),
        hostStatus.event(),
        ...memoryEvents(dataRoot, botId),
        filesEvent(dataRoot, botId),
        ...chats.replayOpen(),
      ];
    },
  });
  const client = clientRoutes({
    browser,
    oauthCallback: (_req, res, url) => oauthCallback(integrations, res, url.searchParams),
    hostInfo: hostInfoRoute({
      config: o.config,
      sandbox: () => browser.sandbox(),
    }),
    externalEvents: externalEventsRoute(externalEvents),
    pair: pairRoute(devices, clientAt.publicUrl),
    api,
  });
  const agent = agentRoutes({ browser, handoffs, routines: routinesEndpoint });

  // Before the routines start, so an absence that ended while the host was down pauses them instead of catching them up.
  presence.check();
  const absenceTimer = setInterval(() => presence.check(), o.absenceCheckMs ?? ABSENCE_CHECK_MS);
  absenceTimer.unref();
  routines.start();
  channels.start();
  // Items that arrived while the host or a channel was down get their cards now.
  void cards.sync();
  handoffs.redeliverOpen();
  clientListener.serve(
    withBoundary(
      clientAt,
      devices,
      sessions,
      presence,
      createRequestListener(client, (req, res) =>
        vite ? vite.middlewares(req, res) : serveBuiltUi(req, res),
      ),
    ),
  );
  agentListener.serve(createRequestListener(agent, (_req, res) => void res.writeHead(404).end()));
  // After the caller has printed its listening line.
  const firstProbe = setImmediate(() => {
    probing = true;
    probeHarnesses();
  });

  return {
    clientUrl: clientAt.localUrl,
    agentUrl: agentAt.localUrl,
    publicUrl: clientAt.publicUrl,
    browser: browser.endpoint,
    bots: handoffs.endpoint,
    routines: routinesEndpoint,
    devices,
    channels,
    currentBotId: chats.currentBotId,
    isWorking: (botId) => chats.isWorking(botId),
    signInState: () => claude.status().state,
    removeBot,
    async close() {
      clientListener.pause();
      agentListener.pause();
      clearImmediate(firstProbe);
      probing = false;
      stopHarnessNews();
      claude.close();
      upkeep.stop();
      gate.stop();
      // Before the chats: closing one ends its turn, which must not count as a failed run.
      routines.stop();
      chats.close();
      waits.close();
      clearInterval(absenceTimer);
      await cards.stop();
      await channels.stop();
      await externalEvents.stop();
      await browser.close();
      await vite?.close();
      await Promise.all([clientListener.stop(), agentListener.stop()]);
    },
  };
}
