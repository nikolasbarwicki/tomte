// What Tomte reads of `codex app-server`'s protocol (0.180.0): JSON-RPC in lines, without the `jsonrpc` field on its side.
import { z } from "zod";

export const Initialized = z.object({ userAgent: z.string() });

export const Account = z.object({
  account: z.unknown().nullable(),
  requiresOpenaiAuth: z.boolean(),
});

export const ModelPage = z.object({
  data: z.array(
    z.object({
      model: z.string(),
      displayName: z.string(),
      hidden: z.boolean(),
      isDefault: z.boolean(),
      supportedReasoningEfforts: z.array(z.object({ reasoningEffort: z.string() })),
      defaultReasoningEffort: z.string(),
    }),
  ),
  nextCursor: z.string().nullable(),
});

export const Requirements = z.object({ requirements: z.unknown().nullable() });

export const Config = z.object({
  layers: z.array(
    z.object({
      name: z.object({ type: z.string() }),
      config: z.record(z.string(), z.unknown()),
      disabledReason: z.string().nullish(),
    }),
  ),
});

export const SkillList = z.object({
  data: z.array(z.object({ skills: z.array(z.object({ path: z.string() })) })),
});

export const Thread = z.object({
  thread: z.object({ id: z.string() }),
  approvalPolicy: z.unknown(),
  approvalsReviewer: z.string(),
  instructionSources: z.array(z.string()),
});

export const TurnStarted = z.object({ threadId: z.string(), turn: z.object({ id: z.string() }) });

const Path = z.string();
export const Item = z.discriminatedUnion("type", [
  z.object({ type: z.literal("agentMessage"), id: z.string(), text: z.string() }),
  z.object({
    type: z.literal("commandExecution"),
    id: z.string(),
    command: z.string(),
    cwd: Path,
    status: z.string(),
    exitCode: z.number().nullable(),
  }),
  z.object({
    type: z.literal("fileChange"),
    id: z.string(),
    status: z.string(),
    changes: z.array(
      z.object({
        path: Path,
        kind: z.object({ type: z.enum(["add", "update", "delete"]), move_path: Path.nullish() }),
        diff: z.string(),
      }),
    ),
  }),
  z.object({
    type: z.literal("mcpToolCall"),
    id: z.string(),
    server: z.string(),
    tool: z.string(),
    arguments: z.unknown(),
  }),
  z.object({ type: z.literal("contextCompaction"), id: z.string() }),
  // Nothing of these runs a tool.
  z.object({
    type: z.enum(["userMessage", "reasoning", "plan", "functionCallOutput", "sleep"]),
    id: z.string().optional(),
  }),
]);
export type Item = z.infer<typeof Item>;

/** The `type` of an item `Item` does not know. */
export const AnyItem = z.object({ type: z.string() });

export const ItemNotice = z.object({ threadId: z.string(), item: z.unknown() });

export const Delta = z.object({ threadId: z.string(), itemId: z.string(), delta: z.string() });

export const StdinNotice = z.object({ threadId: z.string(), stdin: z.string() });

const Tokens = z.object({
  totalTokens: z.number(),
  inputTokens: z.number(),
  cachedInputTokens: z.number(),
  cacheWriteInputTokens: z.number().default(0),
  outputTokens: z.number(),
});
export type Tokens = z.infer<typeof Tokens>;

export const TokenUsage = z.object({
  threadId: z.string(),
  turnId: z.string(),
  tokenUsage: z.object({ total: Tokens, last: Tokens, modelContextWindow: z.number().nullable() }),
});

const TurnError = z.object({ message: z.string(), codexErrorInfo: z.unknown() });
export type TurnError = z.infer<typeof TurnError>;

export const TurnCompleted = z.object({
  threadId: z.string(),
  turn: z.object({ status: z.string(), error: TurnError.nullable() }),
});

export const CommandApproval = z.object({
  threadId: z.string(),
  turnId: z.string(),
  itemId: z.string(),
  kind: z.string(),
  command: z.string().nullish(),
  cwd: Path.nullish(),
});

export const FileApproval = z.object({
  threadId: z.string(),
  turnId: z.string(),
  itemId: z.string(),
});
