import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import type { Readable } from "node:stream";
import { StringDecoder } from "node:string_decoder";

import { z } from "zod";

export interface ChildLaunch {
  /** The harness's name, for error messages. */
  name: string;
  path: string;
  args: string[];
  env: Record<string, string | undefined>;
  cwd: string;
  log: (line: string) => void;
  /** Ends every process the CLI started in its group together with it, for a CLI that may be a launcher of the real one. */
  ownsGroup?: boolean;
}

const STDERR_TAIL = 2000;
/** How long a CLI whose stdin has ended may take to end by itself before it gets SIGTERM. */
const GRACE_MS = 3000;
/** How long it then has before it is killed. */
const STOP_MS = 2000;
const POLL_MS = 20;
/** How long after its exit a CLI's output is still read, as a process it left behind can keep that open. */
const LAST_WORDS_MS = 500;
/** How long a host that is stopping waits for every CLI to go; longer than one takes. */
const CLOSE_ALL_MS = GRACE_MS + STOP_MS + 1000;
/** The CLIs that may still be running. */
const running = new Set<JsonLinesChild>();

/** Calls `line` for each line of a stream. Only LF ends a line: `node:readline` also splits on U+2028, which a JSON string may hold. */
function eachLine(stream: Readable, line: (l: string) => void) {
  const decoder = new StringDecoder("utf8");
  let rest = "";
  stream.on("data", (chunk: Buffer) => {
    const lines = (rest + decoder.write(chunk)).split("\n");
    rest = lines.pop() ?? "";
    for (const l of lines) if (l.trim()) line(l);
  });
}

/** An agent CLI spoken to over its stdin and stdout in lines of JSON, and why it ended once it has. */
export class JsonLinesChild {
  private readonly child: ChildProcessWithoutNullStreams;
  private stderr = "";
  private stopped: Promise<void> | undefined;
  ended?: Error;

  constructor(
    private readonly launch: ChildLaunch,
    private readonly on: { message: (m: unknown) => void; ended: (e: Error) => void },
  ) {
    const { name } = launch;
    this.child = spawn(launch.path, launch.args, {
      cwd: launch.cwd,
      env: launch.env,
      detached: this.leadsGroup,
    });
    running.add(this);
    eachLine(this.child.stdout, (l) => {
      let message: unknown;
      try {
        message = JSON.parse(l);
      } catch {
        launch.log(`[${name}] not JSON on stdout: ${l.slice(0, 200)}`);
        return;
      }
      if (!this.ended) on.message(message);
    });
    eachLine(this.child.stderr, (l) => {
      launch.log(`[${name} stderr] ${l}`);
      this.stderr = (this.stderr + l + "\n").slice(-STDERR_TAIL);
    });
    // A write to a CLI that already exited fails here; the exit itself is what is reported.
    this.child.stdin.on("error", () => {});
    this.child.on("error", (e) => {
      this.end(new Error(`${name} could not start: ${e.message}`));
      void this.close();
    });
    this.child.on("exit", (code, signal) => {
      const report = () => {
        clearTimeout(timer);
        const tail = this.stderr.trim();
        this.end(
          new Error(
            `${name} exited (${code ?? signal})${tail ? `: ${tail.split("\n").slice(-5).join(" | ")}` : ""}`,
          ),
        );
        // Kills what of its group does not end; after the report, which it would otherwise take the place of.
        void this.close();
      };
      // Why it exited can still be in the pipe; `close` comes once that is read to its end.
      const timer = setTimeout(report, LAST_WORDS_MS);
      this.child.on("close", report);
      if (this.leadsGroup) this.kill("SIGTERM");
    });
  }

  /** Windows has no process groups; there the CLI ends when its stdin does. */
  private get leadsGroup() {
    return this.launch.ownsGroup === true && process.platform !== "win32";
  }

  send(message: unknown) {
    if (!this.ended) this.child.stdin.write(JSON.stringify(message) + "\n");
  }

  /**
   * Ends stdin, on which a CLI ends what it started, also what runs outside its group; then stops what is left. Resolves once the CLI,
   * and with `ownsGroup` every process of its group, is gone.
   */
  close(): Promise<void> {
    this.end(new Error(`${this.launch.name} closed`));
    return (this.stopped ??= this.stop().finally(() => running.delete(this)));
  }

  private async stop() {
    this.child.stdin.end();
    if (await this.goneWithin(GRACE_MS)) return;
    this.kill("SIGTERM");
    if (await this.goneWithin(STOP_MS)) return;
    this.kill("SIGKILL");
    await this.goneWithin(STOP_MS);
  }

  private async goneWithin(ms: number) {
    const until = Date.now() + ms;
    while (this.running()) {
      if (Date.now() >= until) return false;
      await Bun.sleep(POLL_MS);
    }
    return true;
  }

  private running() {
    const { pid, exitCode, signalCode } = this.child;
    // Without a pid it never started.
    if (pid === undefined) return false;
    if (exitCode === null && signalCode === null) return true;
    if (!this.leadsGroup) return false;
    try {
      process.kill(-pid, 0);
      return true;
    } catch {
      return false;
    }
  }

  kill(signal: NodeJS.Signals) {
    const { pid } = this.child;
    if (!this.leadsGroup || pid === undefined) return void this.child.kill(signal);
    try {
      process.kill(-pid, signal);
    } catch {
      // The group is gone.
    }
  }

  private end(e: Error) {
    if (this.ended) return;
    this.ended = e;
    this.on.ended(e);
  }
}

/**
 * Stops every CLI still running, a probe's among them, for a host that is about to exit and would else leave one that ignores SIGTERM
 * behind.
 */
export async function closeChildren() {
  const late = Bun.sleep(CLOSE_ALL_MS).then(() => true);
  // A probe that waited for another one on the same home starts while that one closes, so the set is read again.
  while (running.size > 0) {
    const closed = Promise.all([...running].map((c) => c.close())).then(() => false);
    if (await Promise.race([closed, late])) break;
  }
  for (const c of running) c.kill("SIGKILL");
}

/** An error a request was answered with; `data` is the CLI's own detail. */
export class RpcError extends Error {
  constructor(
    readonly method: string,
    readonly code: number,
    message: string,
    readonly data?: unknown,
  ) {
    super(`${method}: ${message}`);
  }
}

/** What a request of the CLI's is refused with when its parameters are not what the host expects. */
export const INVALID_PARAMS = -32602;

const Message = z.object({
  id: z.union([z.number(), z.string()]).optional(),
  method: z.string().optional(),
  params: z.unknown().optional(),
  result: z.unknown().optional(),
  error: z
    .object({ code: z.number(), message: z.string(), data: z.unknown().optional() })
    .optional(),
});

/**
 * An agent CLI spoken to in JSON-RPC. `request` resolves with the result; the CLI exiting rejects every pending one with the end of
 * its stderr. Every request of the CLI's is answered, as it may wait for the answer forever: with what `asked` resolves with, or with
 * an error when `asked` rejects or returns undefined for a method it does not know.
 */
export class JsonRpcChild {
  private readonly child: JsonLinesChild;
  private nextId = 0;
  private readonly pending = new Map<
    number,
    { method: string; resolve: (v: unknown) => void; reject: (e: Error) => void }
  >();

  constructor(
    private readonly launch: ChildLaunch,
    private readonly on: {
      notified: (method: string, params: unknown) => void;
      asked: (method: string, params: unknown) => Promise<unknown> | undefined;
      ended?: (e: Error) => void;
    },
  ) {
    this.child = new JsonLinesChild(launch, {
      message: (m) => this.receive(m),
      ended: (e) => {
        for (const p of this.pending.values()) p.reject(e);
        this.pending.clear();
        on.ended?.(e);
      },
    });
  }

  request(method: string, params?: unknown): Promise<unknown> {
    if (this.child.ended) return Promise.reject(this.child.ended);
    const id = this.nextId++;
    const { promise, resolve, reject } = Promise.withResolvers<unknown>();
    this.pending.set(id, { method, resolve, reject });
    this.child.send({ jsonrpc: "2.0", id, method, params });
    return promise;
  }

  get ended() {
    return this.child.ended !== undefined;
  }

  notify(method: string, params?: unknown) {
    this.child.send({ jsonrpc: "2.0", method, params });
  }

  /** Stops the CLI; pending requests reject at once. Resolves once the CLI is gone. */
  close() {
    return this.child.close();
  }

  private receive(raw: unknown) {
    const m = Message.safeParse(raw);
    if (!m.success)
      return this.launch.log(
        `[${this.launch.name}] unreadable message: ${JSON.stringify(raw).slice(0, 200)}`,
      );
    const { id, method, params, result, error } = m.data;
    if (method === undefined) {
      const p = typeof id === "number" ? this.pending.get(id) : undefined;
      if (typeof id !== "number" || !p) return;
      this.pending.delete(id);
      if (error) p.reject(new RpcError(p.method, error.code, error.message, error.data));
      else p.resolve(result);
    } else if (id === undefined) {
      try {
        this.on.notified(method, params);
      } catch (e) {
        // What it says can no longer be followed, and thrown here it would stop the host.
        this.launch.log(`[${this.launch.name}] ${method} failed: ${(e as Error).message}`);
        void this.close();
      }
    } else void this.answer(id, method, params);
  }

  private async answer(id: number | string, method: string, params: unknown) {
    let outcome: { result: unknown } | { error: { code: number; message: string } };
    try {
      const answer = this.on.asked(method, params);
      outcome = answer
        ? { result: await answer }
        : { error: { code: -32601, message: `method not found: ${method}` } };
    } catch (e) {
      const { message } = e as Error;
      this.launch.log(`[${this.launch.name}] ${method} failed: ${message}`);
      outcome = { error: { code: e instanceof RpcError ? e.code : -32603, message } };
    }
    this.child.send({ jsonrpc: "2.0", id, ...outcome });
  }
}
