// How much time does the host's Google bridge add to a call? Times 100 Calendar calls through a session's in-process server against
// 100 calls the host's MCP client makes directly, both to the same fake Google on loopback, taking turns so both see the same load:
//   bun run probe:google-mcp
// Prints both medians; exits 1 when the bridge adds more than 20 ms.
import { createGoogleClient } from "../packages/host/src/integrations/google/client.ts";
import { startCalendarSession } from "../packages/host/src/testing/calendar-session.ts";

const CALLS = 100;
const MAX_ADDED_MS = 20;
const ARGS = { calendarId: "primary" };

const median = (xs: number[]) => {
  const s = xs.toSorted((a, b) => a - b);
  return (s[Math.floor((s.length - 1) / 2)]! + s[Math.ceil((s.length - 1) / 2)]!) / 2;
};
const timed = async (run: () => Promise<unknown>) => {
  const start = performance.now();
  await run();
  return performance.now() - start;
};

const session = await startCalendarSession(() => {});
const token = session.google.issueAccessToken();
const direct = createGoogleClient({
  url: session.google.endpoints.mcpUrls["google-calendar"],
  service: "google-calendar",
  accessToken: async () => token,
  readOnly: () => true,
  log: () => {},
});
try {
  const bridgedCall = () => session.call("list_events", ARGS);
  const directCall = () => direct.call("list_events", ARGS);
  // The first call of each opens its connection.
  await bridgedCall();
  await directCall();
  const bridged: number[] = [];
  const plain: number[] = [];
  for (let i = 0; i < CALLS; i++) {
    bridged.push(await timed(bridgedCall));
    plain.push(await timed(directCall));
  }
  const added = median(bridged) - median(plain);
  console.log(
    `median of ${CALLS} calls: bridged ${median(bridged).toFixed(2)} ms, direct ${median(plain).toFixed(2)} ms, added ${added.toFixed(2)} ms`,
  );
  if (added > MAX_ADDED_MS) {
    console.error(`the bridge adds more than ${MAX_ADDED_MS} ms`);
    process.exitCode = 1;
  }
} finally {
  await direct.close();
  await session.stop();
}
