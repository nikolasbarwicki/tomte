import { ArrowsClockwiseIcon } from "@phosphor-icons/react";
import type { ModelProvider } from "@tomte/contract/api";
import { harnessReady } from "@tomte/contract/host-status";
import { startTransition, useCallback, useEffect, useRef, useState, useTransition } from "react";

import { Alert } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Spinner } from "@/components/ui/spinner";
import { useHostStatus } from "@/host/hooks.ts";

import { loadProviders } from "./api.ts";
import { ProviderCard } from "./provider-card.tsx";

/** How often the page asks again while a sign-in waits, so one the CLI completes on its own shows. */
const LOGIN_POLL_MS = 3000;
/** How often it asks while a CLI is being checked or installed. */
const BUSY_POLL_MS = 1000;

/** An adapter's card being checked again keeps what it showed, so it does not collapse and grow back. */
const keepShown = (next: ModelProvider[], shown: ModelProvider[] | undefined) =>
  next.map((p) => {
    const before = p.checking && p.id !== "claude" && shown?.find((s) => s.id === p.id);
    return before ? { ...before, checking: true, install: p.install } : p;
  });

/** Models: the providers bots run on and whether the host is signed in to each. */
export function Models() {
  const [providers, setProviders] = useState<ModelProvider[]>();
  const [error, setError] = useState<string>();
  const [refreshing, startRefreshing] = useTransition();
  /** How many answers came, which paces the polling, and how often the CLIs were asked again, which the plan usage follows. */
  const [answers, setAnswers] = useState(0);
  const [checks, setChecks] = useState(0);
  const asked = useRef(0);

  const load = useCallback(async (check: "all" | "unready" | "none") => {
    const n = ++asked.current;
    try {
      const next = await loadProviders(check);
      if (n !== asked.current) return;
      setProviders((shown) => keepShown(next, shown));
      setError(undefined);
    } catch (e) {
      if (n === asked.current) setError(e instanceof Error ? e.message : String(e));
    } finally {
      setAnswers((c) => c + 1);
      if (check !== "none") setChecks((c) => c + 1);
    }
  }, []);
  const reload = useCallback(() => startTransition(() => load("unready")), [load]);
  // The host announces a sign-in or sign-out as it happens; the page asks again for the account that goes with it.
  const status = useHostStatus();
  const claudeState = status?.harnesses.claude.state;
  useEffect(reload, [reload, claudeState]);
  const busy = providers?.some((p) => p.checking || p.install.state === "installing") ?? false;
  const loginPending = providers?.some((p) => p.login) ?? false;
  const pollMs = busy ? BUSY_POLL_MS : loginPending ? LOGIN_POLL_MS : undefined;
  useEffect(() => {
    if (pollMs === undefined) return;
    const timer = setTimeout(() => void load("none"), pollMs);
    return () => clearTimeout(timer);
  }, [pollMs, answers, load]);

  return (
    <div className="flex flex-col gap-4">
      {status && harnessReady(status) === false && (
        <Alert role="status" data-no-harness>
          Set up one of these to create a bot: install it, sign in, then press Refresh.
        </Alert>
      )}
      <div className="flex items-center gap-2">
        <p className="text-muted-foreground min-w-0 flex-1 text-xs">
          Claude's sign-in is checked every few minutes and whenever its credentials change; the
          others when this page opens. Refresh checks all of them now. Bots never load your own
          Claude Code settings, CLAUDE.md, hooks, plugins, skills or claude.ai connectors.
        </p>
        <Button
          variant="outline"
          size="sm"
          disabled={refreshing}
          onClick={() => startRefreshing(() => load("all"))}
        >
          {refreshing ? (
            <Spinner data-icon="inline-start" />
          ) : (
            <ArrowsClockwiseIcon data-icon="inline-start" />
          )}
          Refresh
        </Button>
      </div>
      {error && <p className="text-destructive text-sm break-words">{error}</p>}
      {providers?.map((p) => (
        <ProviderCard key={p.id} provider={p} checks={checks} onChange={reload} />
      ))}
    </div>
  );
}
