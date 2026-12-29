import { createLazyRoute, Navigate } from "@tanstack/react-router";
import { harnessReady } from "@tomte/contract/host-status";
import { useEffect } from "react";

import { useBots, useHostStatus, useOpenBotId } from "@/host/hooks.ts";

import { useNewBot } from "../shell.tsx";
import { Welcome } from "../welcome.tsx";

/** Set once the page has opened on the harness cards, so going back from them is not sent there again. */
let cardsShown = false;

function HarnessCards() {
  useEffect(() => {
    cardsShown = true;
  }, []);
  return <Navigate to="/settings/$section" params={{ section: "models" }} replace />;
}

/**
 * Lands on the harness cards when no agent is ready, else on the chat the host is showing, or welcomes the user when there is
 * none.
 */
export const Route = createLazyRoute("/")({
  component: function Home() {
    const bots = useBots();
    const openBotId = useOpenBotId();
    const status = useHostStatus();
    const newBot = useNewBot();
    const ready = status && harnessReady(status);
    if (ready === false && !cardsShown) return <HarnessCards />;
    if (openBotId && bots?.some((b) => b.id === openBotId))
      return <Navigate to="/bots/$botId" params={{ botId: openBotId }} replace />;
    // A first launch waits for the probes rather than offering a bot that may have nothing to run on.
    const loading = !bots || (bots.length === 0 && ready === undefined);
    return <Welcome loading={loading} hasBots={!!bots?.length} onNewBot={newBot} />;
  },
});
