import { CaretDownIcon } from "@phosphor-icons/react";
import { useCallback, useRef, type ReactNode } from "react";

import { BotAvatar } from "@/components/bot-avatar.tsx";
import { Button } from "@/components/ui/button";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible";
import { Spinner } from "@/components/ui/spinner";
import { cn } from "@/lib/utils";

import { AUTH_LABEL, ClaudeSignIn, IgnoredEnv, notesInUse } from "./claude-sign-in.tsx";
import { MethodNotes } from "./method-notes.tsx";
import { ProviderMark } from "./provider-mark.tsx";
import { CliInstall, InstallButton, LoginCommand, ProviderSetup } from "./provider-setup.tsx";
import {
  accountName,
  groupOf,
  modelMark,
  PROVIDER_MARK,
  statusLabel,
  summaryOf,
  type Provider,
} from "./provider-state.ts";
import { PlanUsage, TightestLimit, type PlanUsageState } from "./usage.tsx";

/** One provider: closed, its state and next step on a line; open, everything about it. */
export function ProviderRow({
  provider: p,
  usage,
  open,
  onOpenChange,
  onChange,
}: {
  provider: Provider;
  /** Its plan's limits; undefined when it has none to ask for. */
  usage: PlanUsageState | undefined;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onChange: () => void;
}) {
  const label = statusLabel(p);
  const busy = p.checking || p.install.state === "installing";
  const attention = groupOf(p) === "attention";
  // The row's own button is gone once the row is open, so the panel it opened takes the focus the button had.
  const takeFocus = useRef(false);
  const panel = useCallback((el: HTMLDivElement | null) => {
    if (!el || !takeFocus.current) return;
    takeFocus.current = false;
    el.focus();
  }, []);
  return (
    <Collapsible open={open} onOpenChange={onOpenChange} render={<li />}>
      <div className="hover:bg-accent/40 relative flex items-center gap-3 px-4 py-3">
        <ProviderMark mark={PROVIDER_MARK[p.id]} className="size-7" />
        <div className="grid min-w-0 flex-1 gap-0.5">
          {/* The name is the trigger and its hit area is the whole row; the row's own button sits above it. */}
          <CollapsibleTrigger className="focus-visible:after:ring-ring/50 w-fit text-left text-sm font-medium outline-none after:absolute after:inset-0 focus-visible:after:ring-3 focus-visible:after:ring-inset">
            {p.name}
          </CollapsibleTrigger>
          <span className="text-muted-foreground truncate text-xs">{summaryOf(p)}</span>
        </div>
        {/* Always there for a screen reader; seen only where the group's title does not say it already. */}
        <span role="status" className="sr-only">
          {p.name}: {label}
        </span>
        {usage && !busy && <TightestLimit usage={usage.usage} className="max-sm:hidden" />}
        {(busy || attention) && (
          <span
            aria-hidden
            className={cn(
              "flex shrink-0 items-center gap-1.5 text-xs",
              busy ? "text-muted-foreground" : "text-destructive max-sm:hidden",
            )}
          >
            {busy && <Spinner className="size-3.5" />}
            {label}
          </span>
        )}
        {!busy && !open && p.status !== "connected" && (
          <RowAction
            provider={p}
            primary={attention}
            onOpen={() => {
              takeFocus.current = true;
              onOpenChange(true);
            }}
            onChange={onChange}
          />
        )}
        <CaretDownIcon
          aria-hidden
          className={cn(
            "text-muted-foreground size-4 shrink-0 transition-transform motion-reduce:transition-none",
            open && "rotate-180",
          )}
        />
      </div>
      <CollapsibleContent className="h-(--collapsible-panel-height) overflow-hidden transition-[height] duration-200 ease-out data-ending-style:h-0 data-starting-style:h-0 motion-reduce:transition-none">
        <div
          ref={panel}
          role="group"
          aria-label={p.name}
          tabIndex={-1}
          className="focus-visible:ring-ring/50 grid grid-cols-1 gap-6 px-4 pt-2 pb-6 outline-none focus-visible:ring-3 focus-visible:ring-inset sm:pl-14"
        >
          {p.status === "connected" ? (
            <ReadyDetails provider={p} usage={usage} onChange={onChange} />
          ) : (
            <ProviderSetup provider={p} onChange={onChange} />
          )}
        </div>
      </CollapsibleContent>
    </Collapsible>
  );
}

/** The next step on a closed row. An install or a check starts at once; all of them open the row, which shows how it goes. */
function RowAction({
  provider: p,
  primary,
  onOpen,
  onChange,
}: {
  provider: Provider;
  primary: boolean;
  onOpen: () => void;
  onChange: () => void;
}) {
  const variant = primary ? "default" : "outline";
  const { state, canInstall } = p.install;
  if (canInstall && (state !== "installed" || p.status === "failed"))
    return (
      <InstallButton
        provider={p}
        variant={variant}
        className="relative"
        aria-label={state === "failed" ? `Try again: ${p.name}` : `Install ${p.name}`}
        onStart={onOpen}
        onChange={onChange}
      >
        {state === "failed" ? "Try again" : "Install"}
      </InstallButton>
    );
  // A remote host runs bots on Claude alone, so there is nothing to do about the others.
  if (state === "missing" && p.status === "failed") return null;
  const [text, label] =
    state === "missing"
      ? ["How to install", `How to install ${p.name}`]
      : p.status === "disconnected"
        ? p.tokenRejected
          ? ["Fix", `Fix ${p.name}`]
          : ["Sign in", `Sign in to ${p.name}`]
        : ["Check again", `Check again: ${p.name}`];
  return (
    <Button
      size="sm"
      variant={variant}
      className="relative"
      aria-label={label}
      onClick={() => {
        if (text === "Check again") onChange();
        onOpen();
      }}
    >
      {text}
    </Button>
  );
}

function ReadyDetails({
  provider: p,
  usage,
  onChange,
}: {
  provider: Provider;
  usage: PlanUsageState | undefined;
  onChange: () => void;
}) {
  return (
    <>
      <CliInstall provider={p} onChange={onChange} />
      <Block title="Models">
        <ul aria-label={`${p.name} models`} className="flex flex-wrap gap-x-4 gap-y-2">
          {p.models.map((m) => (
            <li key={m.id} className="flex min-w-0 items-center gap-1.5 text-sm">
              <ProviderMark mark={modelMark(m, p.id)} className="size-3.5" />
              <span className="min-w-0 break-words">{m.name}</span>
            </li>
          ))}
        </ul>
      </Block>
      {usage && (
        <Block title="Plan usage">
          <PlanUsage {...usage} />
        </Block>
      )}
      {p.bots.length > 0 && (
        <Block title="Bots on it">
          <ul className="flex flex-wrap gap-x-4 gap-y-2">
            {p.bots.map((b) => (
              <li key={b.id} className="flex min-w-0 items-center gap-1.5 text-sm">
                <BotAvatar avatar={b.avatar} className="size-5" />
                <span className="truncate">{b.name}</span>
              </li>
            ))}
          </ul>
        </Block>
      )}
      <Block title="Connection">
        <Facts provider={p} />
        <MethodNotes notes={notesInUse(p)} />
        <IgnoredEnv names={p.ignoredEnv} />
        {p.id === "claude" ? (
          <More title="Change how Claude signs in">
            <ClaudeSignIn provider={p} onChange={onChange} />
          </More>
        ) : (
          p.loginCommand &&
          p.loginHint && (
            <More title="Connect another provider">
              <LoginCommand
                name={p.name}
                command={p.loginCommand}
                hint={p.loginHint}
                then="Refresh"
              />
            </More>
          )
        )}
      </Block>
    </>
  );
}

const Block = ({ title, children }: { title: string; children: ReactNode }) => (
  <section className="grid grid-cols-1 gap-2.5">
    <h4 className="text-muted-foreground text-xs font-medium">{title}</h4>
    {children}
  </section>
);

const More = ({ title, children }: { title: string; children: ReactNode }) => (
  <Collapsible>
    <CollapsibleTrigger render={<Button variant="outline" size="sm" />}>{title}</CollapsibleTrigger>
    <CollapsibleContent className="pt-4">{children}</CollapsibleContent>
  </Collapsible>
);

/** What the host is signed in with, and the CLI it runs. */
function Facts({ provider: p }: { provider: Provider }) {
  const account = [accountName(p), p.account?.organization, p.account?.plan]
    .filter(Boolean)
    .join(" · ");
  return (
    <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-1 text-sm">
      {account && <Fact label="Account">{account}</Fact>}
      {p.gateway && (
        <Fact label="Endpoint">
          <span className="font-mono text-xs">{p.gateway.baseUrl}</span> (
          {AUTH_LABEL[p.gateway.auth]})
        </Fact>
      )}
      {p.cliVersion && <Fact label="CLI version">{p.cliVersion}</Fact>}
      {p.detail && (
        <Fact label="CLI path">
          <span className="font-mono text-xs">{p.detail}</span>
        </Fact>
      )}
    </dl>
  );
}

const Fact = ({ label, children }: { label: string; children: ReactNode }) => (
  <>
    <dt className="text-muted-foreground">{label}</dt>
    <dd className="min-w-0 break-words">{children}</dd>
  </>
);
