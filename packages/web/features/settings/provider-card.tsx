import type { ModelProvider } from "@tomte/contract/api";
import type { HarnessState } from "@tomte/contract/host-status";

import { Badge } from "@/components/ui/badge";
import {
  Card,
  CardAction,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import { Spinner } from "@/components/ui/spinner";
import { useHostStatus } from "@/host/hooks.ts";
import { cn } from "@/lib/utils";

import {
  CustomProvider,
  IgnoredEnv,
  LongLivedToken,
  PasteToken,
  SignIn,
  SshCommand,
} from "./claude-sign-in.tsx";
import { HarnessSetup } from "./harness-setup.tsx";
import { MethodNotes } from "./method-notes.tsx";
import { PlanUsage } from "./usage.tsx";

const PROVIDER_OF_STATE: Record<HarnessState, ModelProvider["status"]> = {
  ready: "connected",
  "signed-out": "disconnected",
  missing: "disconnected",
  failed: "failed",
  unknown: "unknown",
};

const MUTED = "bg-muted text-muted-foreground";
const BAD = "bg-destructive/10 text-destructive";
const STATUS: Record<ModelProvider["status"], { label: string; className: string }> = {
  connected: {
    label: "Ready for your bots",
    className: "bg-emerald-500/10 text-emerald-700 dark:text-emerald-400",
  },
  disconnected: { label: "Not signed in", className: BAD },
  failed: { label: "Not working", className: BAD },
  unknown: { label: "Unknown", className: MUTED },
};

/** The one badge a card shows. A CLI that already works stays ready even when installing another copy failed. */
function badgeOf(p: ModelProvider) {
  if (p.checking) return { label: "Checking", className: MUTED };
  if (p.install.state === "installing") return { label: "Installing", className: MUTED };
  if (p.status === "connected") return STATUS.connected;
  if (p.install.state === "failed") return { label: "Install failed", className: BAD };
  if (p.install.state === "missing") return { label: "Not installed", className: MUTED };
  return STATUS[p.status];
}

const accessLine = (p: ModelProvider) =>
  p.access === "subscription"
    ? `Through the ${p.name} CLI`
    : `Custom provider, through the ${p.name} CLI`;

const accountLine = (p: ModelProvider) =>
  [
    p.account && `Signed in as ${p.account.email ?? p.account.method}`,
    p.account?.organization,
    p.account?.plan,
    p.cliVersion && `v${p.cliVersion}`,
  ]
    .filter(Boolean)
    .join(" · ");

/** One provider: its state, what to do next, who pays, and for Claude the other ways of signing in. */
export function ProviderCard({
  provider: listed,
  checks,
  onChange,
}: {
  provider: ModelProvider;
  /** Changes each time the CLIs are asked again. */
  checks: number;
  onChange: () => void;
}) {
  const live = useHostStatus()?.harnesses.claude;
  const p =
    listed.id === "claude" && live
      ? // Its state is always known here, so a check running behind it does not hide it.
        { ...listed, status: PROVIDER_OF_STATE[live.state], checking: false }
      : listed;
  const badge = badgeOf(p);
  const account = accountLine(p);
  const claude = p.id === "claude";
  // Without its CLI, Claude's card offers the install, like any other harness's, and nothing to sign in with.
  const signsIn = claude && p.install.state === "installed";
  return (
    <Card>
      <CardHeader>
        <CardTitle>
          {p.name} <span className="text-muted-foreground text-xs font-normal">by {p.vendor}</span>
        </CardTitle>
        <CardDescription>{accessLine(p)}</CardDescription>
        <CardAction>
          <Badge variant="secondary" role="status" className={cn(badge.className)}>
            {p.checking && <Spinner aria-hidden data-icon="inline-start" />}
            <span className="sr-only">{p.name}: </span>
            {badge.label}
          </Badge>
        </CardAction>
      </CardHeader>
      <CardContent className="flex flex-col gap-3">
        {account && <p className="text-sm break-words">{account}</p>}
        {p.detail && (
          <p className="text-muted-foreground font-mono text-xs break-words">{p.detail}</p>
        )}
        {claude && <IgnoredEnv names={live?.ignoredEnv ?? []} />}
        {!signsIn && <HarnessSetup provider={p} onChange={onChange} />}
        {!signsIn && <MethodNotes notes={p.notes} />}
        {signsIn && !p.gateway && !p.longLivedToken && (
          <>
            <MethodNotes notes={p.notes} />
            <SignIn provider={p} onChange={onChange} />
            <PasteToken onChange={onChange} />
            {p.loginCommand && <SshCommand command={p.loginCommand} />}
          </>
        )}
        {signsIn && !p.gateway && p.longLivedToken && (
          <LongLivedToken rejected={live?.reason === "token-rejected"} onChange={onChange} />
        )}
        {p.models.length > 0 && (
          <ul aria-label={`${p.name} models`} className="flex flex-wrap gap-1.5">
            {p.models.map((m) => (
              <li key={m.id} className="bg-muted rounded-md px-1.5 py-0.5 text-xs">
                {m.name}
              </li>
            ))}
          </ul>
        )}
        {/* Holds the row the models take, so the answer does not move what is below the card. */}
        {p.checking && p.models.length === 0 && (
          <div aria-hidden className="bg-muted h-5 w-32 rounded-md" />
        )}
        {claude && p.status === "connected" && !p.gateway && !p.longLivedToken && !p.login && (
          <PlanUsage revision={checks} />
        )}
        {signsIn && <CustomProvider provider={p} onChange={onChange} />}
      </CardContent>
    </Card>
  );
}
