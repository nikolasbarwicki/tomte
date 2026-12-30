import { ArrowsClockwiseIcon } from "@phosphor-icons/react";
import { useNavigate, useSearch } from "@tanstack/react-router";
import type { ModelProvider } from "@tomte/contract/api";
import type { HarnessId } from "@tomte/contract/events";
import { harnessReady } from "@tomte/contract/host-status";
import { startTransition, useCallback, useEffect, useRef, useState, useTransition } from "react";

import { Alert } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { Spinner } from "@/components/ui/spinner";
import { useBots, useHostStatus } from "@/host/hooks.ts";

import { loadProviders } from "./api.ts";
import { SectionHeader } from "./parts.tsx";
import { ProviderRow } from "./provider-row.tsx";
import {
  groupOf,
  hasPlanUsage,
  keepShown,
  providerOf,
  type ProviderGroup,
} from "./provider-state.ts";
import { useClaudeUsage } from "./usage.tsx";

/** How often the page asks again while a sign-in waits, so one the CLI completes on its own shows. */
const LOGIN_POLL_MS = 3000;
/** How often it asks while a CLI is being checked or installed. */
const BUSY_POLL_MS = 1000;

const GROUPS: { id: ProviderGroup; title: string }[] = [
  { id: "attention", title: "Needs attention" },
  { id: "ready", title: "Ready for your bots" },
  { id: "setup", title: "Not set up" },
  { id: "checking", title: "Checking" },
];

/** Models: the providers bots run on, sorted by what needs doing. A row opens in place, one at a time, and the URL names it. */
export function Models() {
  const [listed, setListed] = useState<ModelProvider[]>();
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
      setListed((shown) => keepShown(next, shown));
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
  const busy = listed?.some((p) => p.checking || p.install.state === "installing") ?? false;
  const loginPending = listed?.some((p) => p.login) ?? false;
  const pollMs = busy ? BUSY_POLL_MS : loginPending ? LOGIN_POLL_MS : undefined;
  useEffect(() => {
    if (pollMs === undefined) return;
    const timer = setTimeout(() => void load("none"), pollMs);
    return () => clearTimeout(timer);
  }, [pollMs, answers, load]);

  const bots = useBots() ?? [];
  const providers = listed?.map((p) => providerOf(p, bots, status?.harnesses.claude));
  const usage = useClaudeUsage(providers?.some(hasPlanUsage) ? checks : undefined);

  const { provider: open } = useSearch({ from: "/settings/$section" });
  const navigate = useNavigate();
  const setOpen = (provider: HarnessId | undefined) =>
    void navigate({
      to: "/settings/$section",
      params: { section: "models" },
      search: { provider },
      replace: true,
    });

  return (
    <>
      <SectionHeader
        section="models"
        action={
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
        }
      />
      {status && harnessReady(status) === false && (
        <Alert role="status" data-no-harness>
          Set up one of these to create a bot: install it, then sign in.
        </Alert>
      )}
      {error && <p className="text-destructive text-sm break-words">{error}</p>}
      {!providers && !error && (
        <Skeleton aria-busy="true" aria-label="Loading providers" className="h-80 rounded-xl" />
      )}
      {GROUPS.map(({ id, title }) => {
        const rows = providers?.filter((p) => groupOf(p) === id) ?? [];
        if (rows.length === 0) return null;
        return (
          <section key={id} aria-labelledby={`providers-${id}`} className="grid gap-2">
            <h3 id={`providers-${id}`} className="px-1 text-sm font-medium">
              {title}
            </h3>
            <ul className="bg-card divide-border/70 divide-y overflow-hidden rounded-xl shadow-(--sheet-shadow)">
              {rows.map((p) => (
                <ProviderRow
                  key={p.id}
                  provider={p}
                  usage={hasPlanUsage(p) ? usage : undefined}
                  open={open === p.id}
                  onOpenChange={(next) => setOpen(next ? p.id : undefined)}
                  onChange={reload}
                />
              ))}
            </ul>
          </section>
        );
      })}
      <p className="text-muted-foreground px-1 text-xs text-pretty">
        Claude's sign-in is checked every few minutes and whenever its credentials change; the
        others when this page opens. Refresh checks all of them now. Bots never load your own Claude
        Code settings, CLAUDE.md, hooks, plugins, skills or claude.ai connectors.
      </p>
    </>
  );
}
