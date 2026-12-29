import {
  CheckCircleIcon,
  GlobeIcon,
  HandIcon,
  ProhibitIcon,
  QuestionIcon,
  ShieldWarningIcon,
} from "@phosphor-icons/react";
import { useState, useTransition } from "react";

import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import {
  Item as ItemRow,
  ItemContent,
  ItemDescription,
  ItemMedia,
  ItemTitle,
} from "@/components/ui/item";
import { Spinner } from "@/components/ui/spinner";
import type { Item } from "@/host/transcript.ts";
import { cn } from "@/lib/utils";

import { answer, answerWait } from "./api.ts";
import { approvalAnswerLabel, approvalButtons, recipientsLine } from "./model.ts";
import { UntrustedMarkdown } from "./untrusted-markdown.tsx";

/** A row of buttons whose labels (a tool name, an option the bot wrote) may be longer than the card: they wrap, never overflow. */
const WRAPPING_BUTTONS =
  "flex flex-wrap gap-2 [&>[data-slot=button]]:h-auto [&>[data-slot=button]]:min-h-7 [&>[data-slot=button]]:max-w-full [&>[data-slot=button]]:py-1 [&>[data-slot=button]]:text-left [&>[data-slot=button]]:whitespace-normal";

/**
 * Something the bot is blocked on, after the Confirmation pattern. Open while `answer` is undefined: outlined, with `actions`.
 * Settled: muted, with the answer in their place. Everything stacks in the text column beside the icon, `children` above the
 * actions, so a long tool name, label or answer wraps inside the card instead of squeezing the title or overflowing a neighbour.
 */
function Request({
  icon,
  title,
  description,
  answer,
  expired,
  actions,
  children,
}: {
  icon: React.ReactNode;
  title: React.ReactNode;
  description?: React.ReactNode;
  answer: string | undefined;
  /** Nobody is waiting for an answer any more. */
  expired?: boolean | undefined;
  actions?: React.ReactNode;
  children?: React.ReactNode;
}) {
  const open = answer === undefined && !expired;
  return (
    <ItemRow variant={open ? "outline" : "muted"} size="sm" className="flex-nowrap items-start">
      <ItemMedia
        variant="icon"
        className={cn("translate-y-0.5 self-start", open && "text-primary")}
      >
        {icon}
      </ItemMedia>
      <ItemContent className="min-w-0 gap-1.5 [overflow-wrap:anywhere]">
        <ItemTitle className="line-clamp-none block w-full">{title}</ItemTitle>
        {description && (
          <ItemDescription className="-mt-0.5 line-clamp-none whitespace-pre-wrap">
            {description}
          </ItemDescription>
        )}
        {children && <div className="mt-1 flex flex-col gap-2">{children}</div>}
        {open ? (
          actions && <div className={cn("mt-1", WRAPPING_BUTTONS)}>{actions}</div>
        ) : (
          <p className="text-muted-foreground flex items-start gap-1.5 text-xs">
            {expired && answer === undefined ? (
              <>
                <ProhibitIcon className="mt-px size-3.5 shrink-0" /> No longer waiting: its turn
                ended
              </>
            ) : (
              <>
                <CheckCircleIcon className="mt-px size-3.5 shrink-0" /> {answer}
              </>
            )}
          </p>
        )}
      </ItemContent>
    </ItemRow>
  );
}

/** Pending state for the buttons of one request card: all are disabled while a command runs, and `pressed` names the one that started it. */
function useCardCommand() {
  const [pending, startTransition] = useTransition();
  const [pressed, setPressed] = useState<string>();
  const press = (key: string, command: () => Promise<unknown>) => {
    setPressed(key);
    startTransition(async () => {
      await command();
    });
  };
  return { pending, pressed, press };
}

export function WaitCard({
  item,
  onShowBrowser,
}: {
  item: Extract<Item, { kind: "wait" }>;
  onShowBrowser: () => void;
}) {
  const { pending, pressed, press } = useCardCommand();
  const takeover = item.waitKind === "takeover";
  return (
    <Request
      icon={takeover ? <HandIcon /> : <ShieldWarningIcon />}
      title={item.title}
      description={item.detail}
      answer={item.resolved}
      actions={
        <>
          {item.actions.map((a, i) => (
            <Button
              key={a.id}
              size="sm"
              variant={i === 0 ? "default" : "outline"}
              disabled={pending}
              onClick={() => press(a.id, () => answerWait(item.id, a.id))}
            >
              {pending && pressed === a.id && <Spinner data-icon="inline-start" />}
              {a.label}
            </Button>
          ))}
          {takeover && (
            <Button size="sm" variant="ghost" onClick={onShowBrowser}>
              <GlobeIcon /> Open browser
            </Button>
          )}
        </>
      }
    />
  );
}

export function AskCard({ item }: { item: Extract<Item, { kind: "ask" }> }) {
  const [reply, setReply] = useState("");
  const { pending, pressed, press } = useCardCommand();
  const form = (
    <form
      className="flex w-full gap-2"
      onSubmit={(e) => {
        e.preventDefault();
        press("answer", () => answer(item.id, reply));
      }}
    >
      <Input
        autoFocus={!item.options?.length}
        placeholder="Your answer"
        value={reply}
        onChange={(e) => setReply(e.target.value)}
      />
      <Button type="submit" disabled={pending || !reply.trim()}>
        {pending && pressed === "answer" && <Spinner data-icon="inline-start" />}
        Answer
      </Button>
    </form>
  );
  return (
    <Request
      icon={<QuestionIcon />}
      title="The bot asks"
      description={item.question}
      answer={item.answer}
      expired={item.expired}
    >
      {item.answer === undefined && !item.expired && (
        <>
          {item.options?.length ? (
            <div className={WRAPPING_BUTTONS}>
              {item.options.map((option, i) => (
                <Button
                  key={i}
                  size="sm"
                  variant="outline"
                  disabled={pending}
                  onClick={() => press(`option-${i}`, () => answer(item.id, option))}
                >
                  {pending && pressed === `option-${i}` && <Spinner data-icon="inline-start" />}
                  {option}
                </Button>
              ))}
            </div>
          ) : null}
          {form}
        </>
      )}
    </Request>
  );
}

/** While a request is open its content is shown in full, so nothing the owner allows sits below a scroll edge; an answered one is capped. */
const requestContent = (open: boolean, cap: string) =>
  cn("bg-muted/60 w-full overflow-auto rounded-md p-3", !open && cap);

/** Who gets what an open card would send, right above its buttons: a long card opens at its end, with the recipients in its input off screen. */
function Recipients({ input }: { input: string }) {
  const line = recipientsLine(input);
  return line === undefined ? null : <p className="text-xs">{line}</p>;
}

/** Google's own approval request for a call: its question and message, then the call as Google would run it. */
export function GoogleConfirmationCard({
  item,
}: {
  item: Extract<Item, { kind: "google_confirmation" }>;
}) {
  const { pending, pressed, press } = useCardCommand();
  return (
    <Request
      icon={<ShieldWarningIcon />}
      title={item.question}
      description={
        <>
          Google asks for your approval of <span className="font-mono">{item.tool}</span>
          {item.task !== undefined && <>, for the task &quot;{item.task}&quot;</>}
        </>
      }
      answer={item.answer === undefined ? undefined : approvalAnswerLabel(item.answer)}
      actions={item.actions.map((a, i) => (
        <Button
          key={a.id}
          size="sm"
          variant={i === 0 ? "default" : "outline"}
          disabled={pending}
          onClick={() => press(a.id, () => answer(item.id, a.id))}
        >
          {pending && pressed === a.id && <Spinner data-icon="inline-start" />}
          {a.label}
        </Button>
      ))}
    >
      <div className={cn("chat-prose", requestContent(item.answer === undefined, "max-h-80"))}>
        <UntrustedMarkdown text={item.message} />
      </div>
      <details open className="text-xs">
        <summary className="text-muted-foreground cursor-pointer">Input</summary>
        <pre
          className={cn(
            "mt-1 font-mono whitespace-pre-wrap",
            requestContent(item.answer === undefined, "max-h-60"),
          )}
        >
          {item.input}
        </pre>
      </details>
      {item.answer === undefined && <Recipients input={item.input} />}
    </Request>
  );
}

export function ApproveCard({ item }: { item: Extract<Item, { kind: "approve" }> }) {
  const { pending, pressed, press } = useCardCommand();
  const [note, setNote] = useState("");
  const open = item.answer === undefined;
  return (
    <Request
      icon={<ShieldWarningIcon />}
      title={
        <span>
          Allow <span className="font-mono">{item.tool}</span>?
        </span>
      }
      description={item.reason}
      answer={item.answer === undefined ? undefined : approvalAnswerLabel(item.answer)}
      actions={approvalButtons(item.actions).map((a) => (
        <Button
          key={a.id}
          size="sm"
          variant={a.main ? "default" : "outline"}
          disabled={pending}
          onClick={() =>
            press(a.id, () => (a.takesNote ? answer(item.id, a.id, note) : answer(item.id, a.id)))
          }
        >
          {pending && pressed === a.id && <Spinner data-icon="inline-start" />}
          {a.label}
        </Button>
      ))}
    >
      <pre
        className={cn("font-mono text-xs whitespace-pre-wrap", requestContent(open, "max-h-60"))}
      >
        {item.input}
      </pre>
      {open && (
        <Input
          aria-label="Note for the bot if you deny"
          placeholder="Note if you deny (optional)"
          maxLength={500}
          value={note}
          disabled={pending}
          onChange={(e) => setNote(e.target.value)}
        />
      )}
      {open && <Recipients input={item.input} />}
    </Request>
  );
}
