// Does a compiled host reach Google's MCP servers? Compiles this file with the host's own options, then runs the binary, in which the
// integrations module signs in to a fake Google on loopback and makes one Calendar tool call through the in-process server:
//   bun run smoke:google-mcp
// No network, no sign-in, no model. Exits non-zero when the build, the binary or the call fails.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { startCalendarSession } from "../packages/host/src/testing/calendar-session.ts";
import { compileHost } from "./compile-host.ts";

/** What the compiled binary is started with. */
const CALL = "--call";
const EXPECTED = "compiled calendar answer";

async function call(): Promise<void> {
  const session = await startCalendarSession((line) => console.log(line));
  try {
    session.google.mcp.result("list_events", EXPECTED);
    console.log(await session.call("list_events", { calendarId: "primary" }));
  } finally {
    await session.stop();
  }
}

async function compileAndRun(): Promise<number> {
  const dir = await mkdtemp(join(tmpdir(), "tomte-google-mcp-"));
  try {
    const outfile = join(dir, process.platform === "win32" ? "calendar.exe" : "calendar");
    await compileHost({ entry: import.meta.path, outfile });
    // Started outside the checkout, so nothing resolves from node_modules.
    const run = Bun.spawn([outfile, CALL], { cwd: dir, stdout: "pipe", stderr: "inherit" });
    const [out, code] = await Promise.all([new Response(run.stdout).text(), run.exited]);
    process.stdout.write(out);
    if (code !== 0 || !out.includes(EXPECTED)) {
      console.error(`the compiled host made no Calendar call (exit ${code})`);
      return 1;
    }
    console.log("the compiled host completed a Calendar call");
    return 0;
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

if (process.argv.includes(CALL)) await call();
else process.exitCode = await compileAndRun();
