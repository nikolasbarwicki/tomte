import { GearIcon, RobotIcon, PlusIcon } from "@phosphor-icons/react";
import { Link } from "@tanstack/react-router";
import { harnessReady } from "@tomte/contract/host-status";

import { AppBar } from "@/components/page.tsx";
import { Button, buttonVariants } from "@/components/ui/button";
import {
  Empty,
  EmptyContent,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
} from "@/components/ui/empty";
import { Spinner } from "@/components/ui/spinner";
import { useHostStatus } from "@/host/hooks.ts";

/** Shown when no bot is open: a first-run prompt, or a nudge to pick one. */
export function Welcome({
  loading,
  hasBots,
  onNewBot,
}: {
  loading: boolean;
  hasBots: boolean;
  onNewBot: () => void;
}) {
  const status = useHostStatus();
  const setUp = !hasBots && !!status && harnessReady(status) === false;
  return (
    <div className="flex h-full min-h-0 flex-col">
      <AppBar>
        <h1 className="text-sm font-medium">Bots</h1>
      </AppBar>
      {loading ? (
        <div className="flex flex-1 items-center justify-center">
          <Spinner className="text-muted-foreground size-5" />
        </div>
      ) : (
        <Empty className="flex-1">
          <EmptyHeader>
            <EmptyMedia variant="icon">
              <RobotIcon />
            </EmptyMedia>
            <EmptyTitle>
              {setUp ? "Set up an agent first" : hasBots ? "Pick a bot" : "Create your first bot"}
            </EmptyTitle>
            <EmptyDescription>
              {setUp
                ? "Bots run on an agent such as Claude or Codex. Install one and sign in to it in Settings, Models."
                : "Each bot is one long-running conversation dedicated to one job. It keeps its own memory, files and routines, and can hand work to other bots."}
            </EmptyDescription>
          </EmptyHeader>
          <EmptyContent>
            {setUp ? (
              <Link
                to="/settings/$section"
                params={{ section: "models" }}
                className={buttonVariants()}
              >
                <GearIcon /> Open Models
              </Link>
            ) : (
              <Button onClick={onNewBot}>
                <PlusIcon /> New bot
              </Button>
            )}
          </EmptyContent>
        </Empty>
      )}
    </div>
  );
}
