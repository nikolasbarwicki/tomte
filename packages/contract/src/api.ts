// HTTP-only shapes: request vocabulary and response bodies no event stream carries. A shape that also rides
// an event stream (`Bot`, `Routine`, `Integration`, ...) lives in events.ts, whichever endpoint returns it.
import { z } from "zod";

import { BotAvatar } from "./avatars.ts";
import { EventSource, ExternalEventKind, HarnessId, WorkSnapshot } from "./events.ts";

/** Whether bots can get a browser on this host, and why not. */
export const BrowserAvailability = z.discriminatedUnion("status", [
  z.object({ status: z.literal("available"), path: z.string(), source: z.string() }),
  z.object({ status: z.literal("unavailable"), reason: z.string() }),
]);
export type BrowserAvailability = z.infer<typeof BrowserAvailability>;

/** The `/api/info` response: where the host runs, which Claude CLI it uses, the days of absence after which it pauses routines and the largest file it accepts as an upload. */
export const HostInfo = z.object({
  cwd: z.string(),
  cli: z.string(),
  browser: BrowserAvailability,
  /** `--pause-after-absence-days`; 0 when the absence pause is off (or the host is older than the setting). */
  pauseAfterAbsenceDays: z.number().int().nonnegative().default(0),
  /** `--max-upload-mib`, in bytes: the per-file cap of `POST /api/files/upload`. */
  maxUploadBytes: z.number().int().positive(),
});
export type HostInfo = z.infer<typeof HostInfo>;

/** A range of versions of the shell's own surface: `host-info`, pair, revoke and the `bots` event. */
export const ShellApiRange = z.object({ min: z.number().int(), max: z.number().int() });
export type ShellApiRange = z.infer<typeof ShellApiRange>;

/**
 * The shell surface this build speaks, and what a host reports as its own. Versioned apart from the window's API,
 * because the host serves the window: only the desktop app's handful of calls can differ between app and host.
 * Additive changes bump nothing.
 */
export const SHELL_API: ShellApiRange = { min: 1, max: 1 };

/**
 * `release.json`, published in every release inside the `SHA256SUMS` set (so the signature covers it): what a server
 * learns about a release before it installs it. `shellApi` is the range the release's host speaks (`SHELL_API`) and
 * `schemaVersion` the database schema it migrates to (`SCHEMA_VERSION`), which is what tells a rollback whether the
 * previous binary can still read the database.
 */
export const ReleaseManifest = z.object({
  version: z.string(),
  shellApi: ShellApiRange,
  schemaVersion: z.number().int().positive(),
});
export type ReleaseManifest = z.infer<typeof ReleaseManifest>;

/**
 * The `/api/host-info` response, which needs no device token: what this host is and what it can do, so the UI hides
 * actions it cannot perform. It carries no other host state.
 */
export const PublicHostInfo = z.object({
  version: z.string(),
  /** The shell surface the host speaks. A host that predates the field speaks version 1 only. */
  shellApi: ShellApiRange.default({ min: 1, max: 1 }),
  mode: z.enum(["local", "remote"]),
  capabilities: z.object({
    reveal: z.boolean(),
    headedBrowser: z.boolean(),
    browserSandbox: z.boolean(),
  }),
});
export type PublicHostInfo = z.infer<typeof PublicHostInfo>;

/** The `/api/routines/preview` response: the next times the schedule fires. */
export const RoutinePreview = z.object({ next: z.array(z.number()) });
export type RoutinePreview = z.infer<typeof RoutinePreview>;

/** The `/api/integrations/connect-oauth` response: where the user signs in. */
export const OAuthStart = z.object({ authorizeUrl: z.string() });
export type OAuthStart = z.infer<typeof OAuthStart>;

/** The `/api/bots/allowances` response: the tools the bot is always allowed to use, oldest first. */
export const ToolAllowances = z.object({
  allowances: z.array(z.object({ tool: z.string(), createdAt: z.number() })),
});
export type ToolAllowances = z.infer<typeof ToolAllowances>;

/** The `/api/pair` request: a pairing code from `host pair` and the name the new device will show. */
export const PairingRequest = z.object({
  code: z.string().min(1),
  name: z.string().trim().min(1).max(100),
});
export type PairingRequest = z.infer<typeof PairingRequest>;

/** The `/api/pair` response: the new device and its device token, which is shown only here. */
export const PairingResponse = z.object({ deviceId: z.string(), token: z.string() });
export type PairingResponse = z.infer<typeof PairingResponse>;

/** A paired device in the `/api/devices/list` response. `current` marks the device that made the request. */
export const DeviceEntry = z.object({
  id: z.string(),
  name: z.string(),
  createdAt: z.number(),
  lastSeenAt: z.number().nullable(),
  current: z.boolean(),
});
export type DeviceEntry = z.infer<typeof DeviceEntry>;

/** The `/api/devices/list` response: every paired device, oldest first. */
export const DeviceList = z.array(DeviceEntry);
export type DeviceList = z.infer<typeof DeviceList>;

/** The `/api/devices/revoke` request. */
export const RevokeDeviceRequest = z.object({ id: z.string().min(1) });
export type RevokeDeviceRequest = z.infer<typeof RevokeDeviceRequest>;

/** The `/api/devices/pairing-code` response: a new single-use code, in groups of four, which is shown only here. */
export const PairingCodeResponse = z.object({ code: z.string() });
export type PairingCodeResponse = z.infer<typeof PairingCodeResponse>;

/**
 * What a channel's transport is doing, for the Channels page: `unconfigured` (no bot token yet), `starting`, `running` (with the bot's
 * `username` when the channel has one) or `failed`, with `detail` saying why in words a person can act on.
 */
export const ChannelStatus = z.object({
  state: z.enum(["unconfigured", "starting", "running", "failed"]),
  detail: z.string().nullable(),
  username: z.string().nullable(),
});
export type ChannelStatus = z.infer<typeof ChannelStatus>;

/** A channel in the `/api/channels/list` response: its kind (`telegram`), the account linked to it, or null, and its status. */
export const ChannelEntry = z.object({
  kind: z.string(),
  link: z.object({ label: z.string(), linkedAt: z.number() }).nullable(),
  status: ChannelStatus,
});
export type ChannelEntry = z.infer<typeof ChannelEntry>;

/** The `/api/channels/list` response: every registered channel. */
export const ChannelList = z.array(ChannelEntry);
export type ChannelList = z.infer<typeof ChannelList>;

/** The `/api/channels/link-code` and `/api/channels/unlink` request: the channel's kind. */
export const ChannelRequest = z.object({ channel: z.string().min(1) });
export type ChannelRequest = z.infer<typeof ChannelRequest>;

/** The `/api/channels/link-code` response: a new single-use code, in groups of four, which is shown only here, and a link that opens the channel's bot with it (null when the channel has none). */
export const ChannelLinkCodeResponse = z.object({ code: z.string(), url: z.string().nullable() });
export type ChannelLinkCodeResponse = z.infer<typeof ChannelLinkCodeResponse>;

/** The `/api/channels/telegram/token` request: the bot token from BotFather. It is checked, stored in the secrets backend and never returned. */
export const ChannelTokenRequest = z.object({ token: z.string().trim().min(1).max(256) });
export type ChannelTokenRequest = z.infer<typeof ChannelTokenRequest>;

/** The largest `/api/bots/<botId>/events` request body in bytes; a larger one gets 413. */
export const MAX_EVENT_BODY_BYTES = 64 * 1024;

/** The subfolder of a bot's files folder that holds what the user attaches to a message. */
export const ATTACHMENTS_DIR = "attachments";

/**
 * The `POST /api/files/upload` response: where the host saved the file, relative to the open bot's files folder. A name
 * that was taken is renamed (`report 2.pdf`), and then `renamedFrom` is the path the request asked for.
 */
export const UploadResponse = z.object({ path: z.string(), renamedFrom: z.string().optional() });
export type UploadResponse = z.infer<typeof UploadResponse>;

/**
 * A name that is safe to place in a program's argument list as an element of its own: letters, digits and `. _ : -`,
 * 1 to 128 characters, not starting with `-` so it can never read as an option. Question ids, agents and sessions are these.
 */
export const SlotName = z
  .string()
  .regex(
    /^[A-Za-z0-9._:][A-Za-z0-9._:-]{0,127}$/,
    "letters, digits and . _ : - only, 1 to 128 characters, not starting with -",
  );

/**
 * Where the answer to an event should go: `kind` names a relay adapter in the host's trusted configuration (ADR-0008),
 * `agent` and `session` fill its slots. It names no command, argument or environment, and no other key is accepted.
 */
export const ReplyTarget = z
  .object({
    kind: z.string().regex(/^[a-z][a-z0-9_-]{0,31}$/, "a lowercase name of up to 32 characters"),
    agent: SlotName,
    session: SlotName.optional(),
  })
  .strict();
export type ReplyTarget = z.infer<typeof ReplyTarget>;

/**
 * The `/api/bots/<botId>/events` request: one external event. `key` dedupes per bot, so a retried post reaches the
 * bot once. `options` are suggested answers to a `question`. `resolves` names keys of this source's open events to
 * close. `work` replaces the source's work snapshot. `questionId` is the sender's id for the question; `reply` is where
 * the user's answer is relayed to, when the host's operator configured a relay for its kind.
 */
export const ExternalEventInput = z
  .object({
    kind: ExternalEventKind.exclude(["notice"]),
    key: z.string().min(1).max(200),
    source: EventSource,
    title: z.string().max(200),
    body: z.string().max(8192).optional(),
    options: z.array(z.string().min(1).max(200)).max(6).optional(),
    resolves: z.array(z.string().min(1).max(200)).max(50).optional(),
    work: WorkSnapshot.optional(),
    questionId: SlotName.optional(),
    reply: ReplyTarget.optional(),
  })
  .refine((e) => e.options === undefined || e.kind === "question", {
    path: ["options"],
    message: "only a question carries options",
  });
export type ExternalEventInput = z.infer<typeof ExternalEventInput>;

/** The events route's answer: 202 with `duplicate: false` for a new event, 200 with `duplicate: true` for a key already seen. */
export const ExternalEventPosted = z.object({ id: z.string(), duplicate: z.boolean() });
export type ExternalEventPosted = z.infer<typeof ExternalEventPosted>;

/** The `/api/bots/events-token` and `/api/bots/events-token/rotate` request. */
export const EventTokenRequest = z.object({ botId: z.string().min(1) });
export type EventTokenRequest = z.infer<typeof EventTokenRequest>;

/** The `/api/bots/events/archive` request: one of the bot's event sources, by the id its events name. */
export const ArchiveSourceRequest = z.object({
  botId: z.string().min(1),
  sourceId: z.string().min(1),
});
export type ArchiveSourceRequest = z.infer<typeof ArchiveSourceRequest>;

/** The `/api/bots/events/dismiss` and `/api/bots/events/relay/retry` requests: one needs-you item of a bot, by its event id. */
export const EventItemRequest = z.object({ botId: z.string().min(1), id: z.string().min(1) });
export type EventItemRequest = z.infer<typeof EventItemRequest>;

/** How an external process posts to one bot: the events route's URL and the bot's event token. */
export const EventAccess = z.object({ url: z.string(), token: z.string() });
export type EventAccess = z.infer<typeof EventAccess>;

/** The `/api/bots/profile` request: a bot's name, purpose, avatar and Chief of Staff switch, all replaced at once. */
export const BotProfileUpdate = z.object({
  botId: z.string().min(1),
  name: z.string().trim().min(1, "name required").max(100),
  purpose: z.string().trim().max(2000),
  ...BotAvatar.shape,
  chiefOfStaff: z.boolean(),
});
export type BotProfileUpdate = z.infer<typeof BotProfileUpdate>;

/** The largest memory file or instructions text the UI may save, in characters. */
export const MAX_TEXT_DOCUMENT = 32 * 1024;

/**
 * The `/api/memory/update` request: the whole new text of one memory file. `user` is the memory every bot shares, `bot`
 * the named bot's own. The new text reaches the page as a `memory` event.
 */
export const MemoryUpdate = z.discriminatedUnion("scope", [
  z.object({ scope: z.literal("user"), text: z.string().max(MAX_TEXT_DOCUMENT) }),
  z.object({
    scope: z.literal("bot"),
    botId: z.string().min(1),
    text: z.string().max(MAX_TEXT_DOCUMENT),
  }),
]);
export type MemoryUpdate = z.infer<typeof MemoryUpdate>;

/** The `/api/instructions` response and `/api/instructions/update` request: what the user tells every bot, in every session's system prompt. */
export const Instructions = z.object({ text: z.string().max(MAX_TEXT_DOCUMENT) });
export type Instructions = z.infer<typeof Instructions>;

/** How a custom Claude provider takes its token: `bearer` as `ANTHROPIC_AUTH_TOKEN`, `api_key` as `ANTHROPIC_API_KEY` (to the CLI, each on a file descriptor, never in its environment). */
export const ClaudeGatewayAuth = z.enum(["bearer", "api_key"]);
export type ClaudeGatewayAuth = z.infer<typeof ClaudeGatewayAuth>;

/** The `/api/providers/claude/gateway` request: an Anthropic-compatible API the CLI uses instead of the Claude sign-in. */
export const ClaudeGateway = z.object({
  baseUrl: z
    .string()
    .trim()
    .pipe(z.url({ protocol: /^https?$/ })),
  auth: ClaudeGatewayAuth,
  token: z.string().trim().min(1),
});
export type ClaudeGateway = z.infer<typeof ClaudeGateway>;

/** The `/api/providers/claude/token` request: a long-lived token, the `sk-ant-oat01-…` line `claude setup-token` prints, which the CLI uses instead of its sign-in. The shape is checked here because the CLI's own `auth status` reports signed in for any string; the page checks it with this schema before sending. */
export const ClaudeLongLivedToken = z.object({
  token: z
    .string()
    .trim()
    .regex(
      /^sk-ant-oat01-[A-Za-z0-9_-]+$/,
      "That is not a long-lived token. Paste the sk-ant-oat01-… line that `claude setup-token` prints at the end, not the code the browser shows.",
    ),
});
export type ClaudeLongLivedToken = z.infer<typeof ClaudeLongLivedToken>;

/** The `/api/providers/claude/login` response: the page where the owner signs in. */
export const ClaudeLoginStart = z.object({ url: z.string() });
export type ClaudeLoginStart = z.infer<typeof ClaudeLoginStart>;

/** The `/api/providers/claude/login/code` request: the code that page showed. */
export const ClaudeLoginCode = z.object({ code: z.string().trim().min(1) });
export type ClaudeLoginCode = z.infer<typeof ClaudeLoginCode>;

/** Whether the host can reach a model provider: `connected`, `disconnected`, or `unknown` when it could not tell. */
export const ProviderStatus = z.enum(["connected", "disconnected", "failed", "unknown"]);
export type ProviderStatus = z.infer<typeof ProviderStatus>;

/** The `/api/providers/claude/token` response: the token is stored whatever `status` is, which is the CLI's answer to it. */
export const ClaudeTokenSaved = z.object({ ok: z.literal(true), status: ProviderStatus });
export type ClaudeTokenSaved = z.infer<typeof ClaudeTokenSaved>;

/** One pickable value of a harness setting: the id the host stores and sends to the CLI, and the label the UI shows. */
export const HarnessChoice = z.object({ id: z.string(), name: z.string() });
export type HarnessChoice = z.infer<typeof HarnessChoice>;

/** A model a bot may pick on a harness, with the reasoning efforts that model takes. */
export const HarnessModel = HarnessChoice.extend({
  /** In the order the UI shows them; empty when the model has no effort setting. */
  efforts: z.array(HarnessChoice),
  /** The effort the model runs at until one is picked; null when `efforts` is empty. */
  defaultEffort: z.string().nullable(),
});
export type HarnessModel = z.infer<typeof HarnessModel>;

/**
 * What a harness offers a bot. `available` is false while the host cannot start it (its CLI is missing or signed out), with `detail`
 * saying why; `models` may then be empty. `defaultModel` is what a bot switched to this harness starts on. `frontModel` is what
 * a background-tasks chat on it answers with while the tasks run on the bot's own model; null when the bot's model does both.
 */
export const HarnessCatalog = z.object({
  id: HarnessId,
  name: z.string(),
  available: z.boolean(),
  detail: z.string(),
  models: z.array(HarnessModel),
  defaultModel: z.string().nullable(),
  frontModel: HarnessChoice.extend({ effort: z.string() }).nullable(),
});
export type HarnessCatalog = z.infer<typeof HarnessCatalog>;

/** The `/api/harnesses` response, one catalog per harness in `HarnessId` order. */
export const HarnessCatalogs = z.object({ harnesses: z.array(HarnessCatalog) });
export type HarnessCatalogs = z.infer<typeof HarnessCatalogs>;

/**
 * A model provider the host runs bots on: one per harness. `access` is how the host reaches it (`subscription`: a sign-in of the
 * provider's CLI; `api_key`: a custom provider). `connect` is the one step that signs the host in, shown while it is not connected.
 * `models` are what a bot may pick. The Claude-only fields (`gateway`, `longLivedToken`, `login`) are null or false
 * for another harness.
 */
export const ModelProvider = z.object({
  id: HarnessId,
  name: z.string(),
  vendor: z.string(),
  access: z.enum(["subscription", "api_key"]),
  status: ProviderStatus,
  detail: z.string(),
  connect: z.string(),
  /** Who pays for what bots use, and what the vendor's terms say about it. */
  notes: z.object({ billing: z.string(), terms: z.string() }),
  models: z.array(HarnessModel),
  /** The account the CLI is signed in with; null unless signed in. */
  account: z
    .object({
      method: z.string(),
      email: z.string().nullable(),
      organization: z.string().nullable(),
      plan: z.string().nullable(),
    })
    .nullable(),
  /** The CLI's version, null when `--version` failed. */
  cliVersion: z.string().nullable(),
  /** The custom provider used instead of the sign-in; never carries the token. */
  gateway: z.object({ baseUrl: z.string(), auth: ClaudeGatewayAuth }).nullable(),
  /** Whether a long-lived token is stored and used instead of the sign-in (unless a custom provider is set); never carries the token. */
  longLivedToken: z.boolean(),
  /** A sign-in started from the UI and still waiting for its code. */
  login: z.object({ url: z.string() }).nullable(),
  /** Tomte's own install of the CLI. `state` is `installed` for any CLI found, however it got there. */
  install: z.object({
    state: z.enum(["missing", "installed", "installing", "failed"]),
    /** Whether installing would change what bots run. */
    canInstall: z.boolean(),
    /** The version Tomte installs and tests against; null for Claude, which follows the newest release. */
    version: z.string().nullable(),
    /** Why the last install failed. */
    error: z.string().nullable(),
  }),
  /** The CLI found is not the version Tomte tests against. */
  untested: z.boolean(),
  /** The command that signs the CLI in from a terminal on the host; null when there is none to run. */
  loginCommand: z.string().nullable(),
  /** For a harness that signs in to several providers: what to know about the command, which then also shows when connected. */
  loginHint: z.string().nullable(),
  /** The CLI has not answered yet; ask again. */
  checking: z.boolean(),
});
export type ModelProvider = z.infer<typeof ModelProvider>;

/**
 * The `/api/providers` request, which never waits for a CLI. `check` is which of them are asked again: every one, those that were not
 * ready (and Claude), or none, for a page that waits on a check already running.
 */
export const ModelProvidersAsk = z.object({
  check: z.enum(["all", "unready", "none"]).default("unready"),
});
export type ModelProvidersAsk = z.input<typeof ModelProvidersAsk>;

/** The `/api/providers/install` request: installs that harness's CLI in the background. */
export const HarnessInstall = z.object({ id: HarnessId });
export type HarnessInstall = z.infer<typeof HarnessInstall>;

/** The `/api/providers` response. */
export const ModelProviders = z.object({ providers: z.array(ModelProvider) });
export type ModelProviders = z.infer<typeof ModelProviders>;

/**
 * One plan usage window of the Claude subscription, as the CLI's `/usage` reports it. `window` is the CLI's key (`five_hour` is the
 * session limit, `seven_day` the weekly one, `seven_day_opus` ...; a string, so a window a newer CLI adds still parses), `name` the
 * server's label for a per-model weekly window (null for the others). `percent` is the share used, 0 to 100, and `resetsAt` when the
 * window resets, in epoch milliseconds; either is null when the CLI did not say.
 */
export const UsageWindow = z.object({
  window: z.string(),
  name: z.string().nullable(),
  percent: z.number().nullable(),
  resetsAt: z.number().nullable(),
});
export type UsageWindow = z.infer<typeof UsageWindow>;

/** The `/api/providers/claude/usage` response. `available` is false when plan limits do not apply (a custom provider, an API key, signed out); `windows` is then empty. */
export const ClaudeUsage = z.object({
  available: z.boolean(),
  windows: z.array(UsageWindow),
  /** When the host asked, in epoch milliseconds. */
  checkedAt: z.number(),
});
export type ClaudeUsage = z.infer<typeof ClaudeUsage>;
