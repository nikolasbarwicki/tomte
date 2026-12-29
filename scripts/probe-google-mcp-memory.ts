// How much memory does the host's Google bridge need for a large result? A fake Google in this process answers `download_file_content`
// with 5 MB of base64. Two child processes ask for it, so neither measures the fake or the other: one through a Drive
// session of the integrations module, one with the host's MCP client directly:
//   bun run probe:google-mcp-memory
// Prints the resident memory of both: before the call, at its highest, after a garbage collection, and after 20 more calls, which shows
// whether results pile up. The highest is the process's own maximum, so when start-up needed more than the call, it is that of the
// start-up. No limit is checked.
import { createGoogleClient } from "../packages/host/src/integrations/google/client.ts";
import { fakeGoogle, type FakeGoogle } from "../packages/host/src/testing/fake-google.ts";
import { startGoogleSession } from "../packages/host/src/testing/google-session.ts";

const RESULT_BYTES = 5_000_000;
const MORE_CALLS = 20;
const ARGS = { fileId: "large" };
const WAYS = ["bridged", "direct"] as const;
type Way = (typeof WAYS)[number];

/** What a child needs to reach the fake; it gets it as its last argument. */
type Target = Pick<FakeGoogle, "endpoints" | "client"> & { token: string };

async function connect(way: Way, to: Target) {
  if (way === "bridged") {
    const session = await startGoogleSession("google-drive", to, () => {});
    return {
      small: () => session.call("list_recent_files", {}),
      large: () => session.call("download_file_content", ARGS),
      stop: session.stop,
    };
  }
  const client = createGoogleClient({
    url: to.endpoints.mcpUrls["google-drive"],
    service: "google-drive",
    accessToken: async () => to.token,
    readOnly: () => true,
    log: () => {},
  });
  const call = async (tool: string, args: Record<string, unknown>) => {
    const r = await client.call(tool, args);
    if (r.type !== "complete" || r.isError) throw new Error(`${tool} failed`);
    return r.text;
  };
  return {
    small: () => call("list_recent_files", {}),
    large: () => call("download_file_content", ARGS),
    stop: () => client.close(),
  };
}

const mb = (bytes: number) => `${(bytes / 1e6).toFixed(1)} MB`;

async function measure(way: Way, to: Target): Promise<void> {
  const { small, large, stop } = await connect(way, to);
  try {
    // The first call opens the connection.
    await small();
    Bun.gc(true);
    const before = process.memoryUsage.rss();
    const { length } = await large();
    // Kilobytes, unlike `rss`.
    const highest = process.resourceUsage().maxRSS * 1024;
    Bun.gc(true);
    const after = process.memoryUsage.rss();
    for (let i = 0; i < MORE_CALLS; i++) await large();
    Bun.gc(true);
    const later = process.memoryUsage.rss();
    console.log(
      `${way}: before ${mb(before)}, highest ${mb(highest)} (+${mb(highest - before)}), after ${mb(after)} (${mb(after - before)} kept), after ${MORE_CALLS} more ${mb(later)} (${mb(later - before)} kept); ${length} characters returned`,
    );
  } finally {
    await stop();
  }
}

async function measureBoth(): Promise<void> {
  const google = fakeGoogle();
  try {
    const content = Buffer.alloc((RESULT_BYTES / 4) * 3, "tomte").toString("base64");
    google.mcp.result("download_file_content", content);
    const target: Target = {
      endpoints: google.endpoints,
      client: google.client,
      token: google.issueAccessToken(),
    };
    for (const way of WAYS) {
      const child = Bun.spawn([process.execPath, import.meta.path, way, JSON.stringify(target)], {
        stdout: "inherit",
        stderr: "inherit",
      });
      if ((await child.exited) !== 0) process.exitCode = 1;
    }
  } finally {
    await google.stop();
  }
}

const way = WAYS.find((w) => w === process.argv[2]);
if (way) await measure(way, JSON.parse(process.argv[3]!) as Target);
else await measureBoth();
