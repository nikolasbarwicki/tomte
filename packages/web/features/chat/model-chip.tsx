import { Radio } from "@base-ui/react/radio";
import { RadioGroup } from "@base-ui/react/radio-group";
import { ArrowsSplitIcon, CaretDownIcon } from "@phosphor-icons/react";
import type { HarnessCatalog, HarnessChoice } from "@tomte/contract/api";
import type { BotSummary, ChatMode } from "@tomte/contract/events";
import { useCallback, useEffect, useState, useTransition, type ReactNode } from "react";

import { confirmAction } from "@/components/confirm.tsx";
import { Field, FieldDescription, FieldLabel } from "@/components/ui/field";
import { InputGroupButton } from "@/components/ui/input-group";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group";
import { useChat, useOpenBotId } from "@/host/hooks.ts";
import { cn } from "@/lib/utils";

import { loadHarnesses, setChatMode, setEffort, setHarness, setModel } from "./api.ts";
import { livePresence, modelLabel } from "./model.ts";

const MODES: { id: ChatMode; title: string; body: string }[] = [
  {
    id: "standard",
    title: "One thread",
    body: "Works through one thing at a time. You wait while it works.",
  },
  {
    id: "background_tasks",
    title: "Background tasks",
    body: "Replies at once and runs research and work as parallel background tasks.",
  },
];

type Option = HarnessChoice & { disabled?: boolean; hint?: string };

function useHarnesses() {
  const [harnesses, setHarnesses] = useState<HarnessCatalog[]>();
  const [error, setError] = useState<string>();
  const load = useCallback(
    () =>
      void loadHarnesses().then(
        (h) => {
          setHarnesses(h);
          setError(undefined);
        },
        (e: unknown) => setError(e instanceof Error ? e.message : String(e)),
      ),
    [],
  );
  useEffect(load, [load]);
  return { harnesses, error, load };
}

/** The chip in the message box that says what the bot runs on ("Sonnet · High", with a split arrow for a background-tasks bot) and opens how it chats, what it runs on and how hard it thinks. */
export function ModelChip({ bot }: { bot: BotSummary }) {
  const { harnesses, error, load } = useHarnesses();
  return (
    <Popover onOpenChange={(open) => open && load()}>
      <PopoverTrigger
        render={
          <InputGroupButton
            aria-label="Model and chat"
            className="text-muted-foreground hover:text-foreground data-popup-open:bg-muted data-popup-open:text-foreground gap-1.5 rounded-lg px-2 tabular-nums"
          />
        }
      >
        {bot.chatMode === "background_tasks" && <ArrowsSplitIcon className="size-3.5 opacity-70" />}
        <span>
          {modelLabel(
            bot,
            harnesses?.find((h) => h.id === bot.harness),
          )}
        </span>
        <CaretDownIcon className="size-3 opacity-60" />
      </PopoverTrigger>
      <PopoverContent side="top" align="start" className="grid w-80 gap-5">
        <ModelSettings bot={bot} harnesses={harnesses} error={error} />
      </PopoverContent>
    </Popover>
  );
}

function ModelSettings({
  bot,
  harnesses,
  error,
}: {
  bot: BotSummary;
  harnesses: HarnessCatalog[] | undefined;
  error: string | undefined;
}) {
  const busy = livePresence(bot.chatMode, useChat()) !== "idle";
  const backgroundTasks = bot.chatMode === "background_tasks";
  const [switching, startSwitch] = useTransition();
  const [applying, startApply] = useTransition();
  // Model and effort apply to the chat the host streams, which is another bot's for a moment after switching.
  const streamed = useOpenBotId() === bot.id;
  const harness = harnesses?.find((h) => h.id === bot.harness);
  const model = harness?.models.find((m) => m.id === bot.model);
  const tasksHarnesses = harnesses?.filter((h) => h.backgroundTasks).map((h) => h.name) ?? [];
  // Background tasks are offered only by a harness that has them, and only while it is ready.
  const noBackgroundTasks =
    harness !== undefined && !(harness.backgroundTasks && harness.available);

  const switchTo = async (mode: ChatMode) => {
    const next = mode === "background_tasks";
    const ok = await confirmAction({
      title: next
        ? `Switch ${bot.name} to Background tasks?`
        : `Switch ${bot.name} back to One thread?`,
      description:
        "A new conversation starts and the bot forgets this one. Memory, files and routines are kept.",
      action: "Switch and start new",
    });
    if (ok)
      startSwitch(async () => {
        await setChatMode(bot.id, mode);
      });
  };

  const switchHarness = async (next: HarnessCatalog) => {
    const ok = await confirmAction({
      title: `Switch ${bot.name} to ${next.name}?`,
      description:
        "A new conversation starts and the bot forgets this one. Memory, files and routines are kept.",
      action: "Switch and start new",
    });
    if (ok)
      startSwitch(async () => {
        await setHarness(next.id);
      });
  };

  const harnessOptions: Option[] = (harnesses ?? []).map((h) => ({
    id: h.id,
    name: h.name,
    ...(h.id === bot.harness
      ? {}
      : !h.available
        ? { disabled: true, hint: h.detail }
        : backgroundTasks && !h.backgroundTasks
          ? { disabled: true, hint: "No background tasks; switch to One thread first." }
          : {}),
  }));

  return (
    <div className="grid gap-5" data-testid="model-settings">
      <Section title="Chat" hint="Switching starts a new conversation.">
        <RadioGroup
          aria-label="Chat mode"
          value={bot.chatMode}
          disabled={busy || switching}
          onValueChange={(mode) => {
            const next = MODES.find((m) => m.id === mode);
            if (next && next.id !== bot.chatMode) void switchTo(next.id);
          }}
          className="grid grid-cols-2 gap-2"
        >
          {MODES.map((m) => (
            <Radio.Root
              key={m.id}
              value={m.id}
              disabled={m.id === "background_tasks" && !backgroundTasks && noBackgroundTasks}
              className={cn(
                "grid content-start gap-1 rounded-xl p-3 text-left ring-1 ring-inset outline-none transition-colors",
                "focus-visible:ring-ring/50 focus-visible:ring-3 data-disabled:opacity-60",
                "data-checked:bg-accent data-checked:ring-foreground/30 not-data-checked:ring-border not-data-checked:not-data-disabled:hover:bg-muted/60",
              )}
            >
              <span className="flex items-center gap-2 text-sm font-medium">
                <span className="ring-foreground/30 in-data-checked:bg-primary in-data-checked:ring-primary grid size-3.5 place-items-center rounded-full ring-1 ring-inset">
                  <Radio.Indicator className="bg-primary-foreground size-1.5 rounded-full" />
                </span>
                {m.title}
              </span>
              <span className="text-muted-foreground text-xs text-pretty">{m.body}</span>
            </Radio.Root>
          ))}
        </RadioGroup>
        {busy ? (
          <p className="text-muted-foreground text-xs">
            {backgroundTasks
              ? "Switching is available once no task runs and the bot is not replying."
              : "Switching is available once the bot finishes its turn."}
          </p>
        ) : (
          noBackgroundTasks &&
          tasksHarnesses.length > 0 && (
            <p className="text-muted-foreground text-xs">
              Background tasks need {tasksHarnesses.join(" or ")}
              {harness?.backgroundTasks ? ", installed and signed in" : ""}.
            </p>
          )
        )}
      </Section>
      {error && <p className="text-destructive text-xs break-words">{error}</p>}
      {harnesses && (
        <Section
          title="Harness"
          hint="The agent the bot runs in. Switching starts a new conversation."
        >
          <Choice
            label="Harness"
            options={harnessOptions}
            value={bot.harness}
            disabled={busy || switching || !streamed}
            onChange={(id) => {
              const next = harnesses.find((h) => h.id === id);
              if (next) void switchHarness(next);
            }}
          />
        </Section>
      )}
      {harness && (
        <Section title={backgroundTasks ? "Background tasks run on" : "Model"}>
          {harness.models.length === 0 ? (
            <p className="text-muted-foreground text-xs break-words">{harness.detail}</p>
          ) : (
            <Choice
              label="Model"
              options={harness.models}
              value={bot.model}
              disabled={applying || !streamed}
              onChange={(id) => startApply(async () => void (await setModel(id)))}
            />
          )}
          {model && model.efforts.length > 0 && (
            <Choice
              label="Reasoning effort"
              options={model.efforts}
              value={bot.effort}
              disabled={applying || !streamed}
              onChange={(id) => startApply(async () => void (await setEffort(id)))}
            />
          )}
          <p className="text-muted-foreground text-xs text-pretty">
            {backgroundTasks
              ? "Replies come from Haiku, which answers in seconds. Applies from the next task."
              : "Applies from the next reply."}
          </p>
        </Section>
      )}
    </div>
  );
}

function Section({ title, hint, children }: { title: string; hint?: string; children: ReactNode }) {
  return (
    <section className="grid gap-2">
      <div className="grid gap-0.5">
        <h3 className="text-sm font-medium">{title}</h3>
        {hint && <FieldDescription className="text-xs">{hint}</FieldDescription>}
      </div>
      {children}
    </section>
  );
}

function Choice({
  label,
  options,
  value,
  disabled,
  onChange,
}: {
  label: string;
  options: Option[];
  value: string;
  disabled: boolean;
  onChange: (id: string) => void;
}) {
  const hints = options.filter((o) => o.disabled && o.hint);
  return (
    <Field>
      <FieldLabel className="text-muted-foreground text-xs">{label}</FieldLabel>
      <ToggleGroup
        size="sm"
        variant="outline"
        spacing={1}
        aria-label={label}
        disabled={disabled}
        value={[value]}
        className="w-full flex-wrap"
        onValueChange={(values: string[]) => {
          const next = options.find((o) => o.id === values[0]);
          if (next && next.id !== value) onChange(next.id);
        }}
      >
        {options.map((o) => (
          <ToggleGroupItem
            key={o.id}
            value={o.id}
            disabled={o.disabled}
            title={o.hint}
            // `muted`, the toggle's own pressed fill, is the popover's colour in dark: the pick is marked as the chat cards mark theirs.
            className="aria-pressed:border-foreground/30 aria-pressed:bg-accent flex-auto px-2 text-xs"
          >
            {o.name}
          </ToggleGroupItem>
        ))}
      </ToggleGroup>
      {hints.map((o) => (
        <FieldDescription key={o.id} className="text-xs break-words">
          {o.name}: {o.hint}
        </FieldDescription>
      ))}
    </Field>
  );
}
