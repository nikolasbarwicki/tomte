// Preloaded before every test (`bunfig.toml`), so that none can depend on a process, a socket or how fast the machine is:
// - HTTP servers of this process, from `node:http` or `Bun.serve`, are reached through `fetch` in memory. Any other address is refused.
// - `spawn`, `execFile` and `Bun.spawn` start a program the test put in `programs`, in memory. Any other path is "not found".
// - A timer with a delay never fires, and `Bun.sleep` lets other work run once. A test waits for what happened, never for time.
// - Everything else that would start a process or open a connection throws.
import { EventEmitter } from "node:events";
import type { IncomingHttpHeaders, Server } from "node:http";
import { createRequire, syncBuiltinESMExports } from "node:module";
import { PassThrough, Readable, Writable } from "node:stream";
import { promisify } from "node:util";

// What `syncBuiltinESMExports` copies from: a default import is another object in Bun, and changes to it reach nobody.
const require = createRequire(import.meta.url);
const http = require("node:http") as typeof import("node:http");
const net = require("node:net") as typeof import("node:net");

const refuse = (what: string) => (): never => {
  throw new Error(`a test may not use ${what}`);
};

// --- HTTP ---

export interface MemoryRequest {
  method: string;
  /** The request target as the server sees it: a path, or a whole URL as a proxy gets it. */
  target: string;
  headers: IncomingHttpHeaders;
  body?: Uint8Array;
  signal?: AbortSignal | undefined;
}

/** Answers a request to an address of this process, by port. */
const listening = new Map<string, (r: Request, sent: Headers) => Promise<Response>>();
let nextPort = 40_000;

/** The response a `node:http` handler writes, turned into the `Response` that `fetch` resolves with once the headers are sent. */
class MemoryResponse extends Writable {
  statusCode = 200;
  headersSent = false;
  private readonly headers = new Headers();
  private body: ReadableStreamDefaultController<Uint8Array> | undefined;
  private readonly stream = new ReadableStream<Uint8Array>({
    start: (c) => void (this.body = c),
  });

  constructor(private readonly ready: (r: Response) => void) {
    super();
    this.on("close", () => {
      try {
        this.body?.close();
      } catch {
        // The reader is gone.
      }
    });
  }

  setHeader(name: string, value: number | string | readonly string[]) {
    this.headers.delete(name);
    for (const v of [value].flat()) this.headers.append(name, String(v));
    return this;
  }
  getHeader(name: string) {
    return this.headers.get(name) ?? undefined;
  }
  removeHeader(name: string) {
    this.headers.delete(name);
  }
  flushHeaders() {
    if (this.headersSent) return;
    this.headersSent = true;
    const bodiless = this.statusCode === 204 || this.statusCode === 304;
    this.ready(
      new Response(bodiless ? null : this.stream, {
        status: this.statusCode,
        headers: this.headers,
      }),
    );
  }
  writeHead(status: number, ...rest: unknown[]) {
    this.statusCode = status;
    const headers = rest.find((r) => typeof r === "object" && r !== null) ?? {};
    for (const [name, value] of Object.entries(headers)) this.setHeader(name, value);
    this.flushHeaders();
    return this;
  }
  override _write(chunk: Buffer, _encoding: string, done: () => void) {
    this.flushHeaders();
    try {
      this.body?.enqueue(new Uint8Array(chunk));
    } catch {
      // The reader is gone.
    }
    done();
  }
  override _final(done: () => void) {
    this.flushHeaders();
    done();
  }
}

interface MemoryServer {
  address?: { port: number; address: string; family: string } | undefined;
  open: Set<MemoryResponse>;
}
const serverStates = new WeakMap<Server, MemoryServer>();
const stateOf = (server: Server) => {
  let state = serverStates.get(server);
  if (!state) serverStates.set(server, (state = { open: new Set() }));
  return state;
};

/** Hands a request to a `node:http` server, as a connection would. */
export function request(server: Server, r: MemoryRequest): Promise<Response> {
  const { open } = stateOf(server);
  const req = Object.assign(Readable.from(r.body?.length ? [Buffer.from(r.body)] : []), {
    method: r.method,
    url: r.target,
    headers: r.headers,
    rawHeaders: Object.entries(r.headers).flatMap(([k, v]) => [k, String(v)]),
    httpVersion: "1.1",
    socket: { remoteAddress: "127.0.0.1" },
  });
  const answered = Promise.withResolvers<Response>();
  const res = new MemoryResponse(answered.resolve);
  open.add(res);
  res.on("close", () => {
    open.delete(res);
    req.destroy();
    answered.reject(new TypeError("the connection closed before an answer"));
  });
  const gone = () => {
    req.emit("close");
    res.destroy();
    answered.reject(new DOMException("The operation was aborted.", "AbortError"));
  };
  if (r.signal?.aborted) gone();
  else {
    r.signal?.addEventListener("abort", gone);
    server.emit("request", req, res);
  }
  return answered.promise;
}

/** The `node:http` server that listens at a URL. */
const httpServers = new Map<string, Server>();
export function serverAt(url: string): Server {
  const server = httpServers.get(new URL(url).port);
  if (!server) throw new Error(`nothing listens at ${url}`);
  return server;
}

const { prototype } = http.Server;
Object.assign(prototype, {
  listen(this: Server, port: number, ...rest: unknown[]) {
    const at = String(port || nextPort++);
    stateOf(this).address = { port: Number(at), address: "127.0.0.1", family: "IPv4" };
    httpServers.set(at, this);
    listening.set(at, async (r, sent) => {
      const u = new URL(r.url);
      const headers: IncomingHttpHeaders = { host: u.host, ...Object.fromEntries(r.headers) };
      // The Fetch API drops these two from a `Request`.
      for (const name of ["host", "origin"] as const) {
        const value = sent.get(name);
        if (value !== null) headers[name] = value;
      }
      return request(this, {
        method: r.method,
        target: u.pathname + u.search,
        headers,
        body: new Uint8Array(await r.arrayBuffer()),
        signal: r.signal,
      });
    });
    const done = rest.find((x) => typeof x === "function");
    if (done) this.once("listening", done as () => void);
    queueMicrotask(() => this.emit("listening"));
    return this;
  },
  address(this: Server) {
    return stateOf(this).address ?? null;
  },
  closeAllConnections(this: Server) {
    for (const res of stateOf(this).open) res.destroy();
  },
  close(this: Server, done?: () => void) {
    const at = String(stateOf(this).address?.port);
    listening.delete(at);
    httpServers.delete(at);
    queueMicrotask(() => {
      done?.();
      this.emit("close");
    });
    return this;
  },
});

const memoryFetch = async (
  input: string | URL | Request,
  init?: RequestInit,
): Promise<Response> => {
  const r = new Request(input as Request, init);
  const { hostname, port, origin } = new URL(r.url);
  const answer = ["127.0.0.1", "localhost"].includes(hostname) ? listening.get(port) : undefined;
  if (!answer) throw new TypeError(`a test may not reach ${origin}`);
  r.signal.throwIfAborted();
  const aborted = Promise.withResolvers<never>();
  r.signal.addEventListener("abort", () => aborted.reject(r.signal.reason));
  const res = await Promise.race([answer(r, new Headers(init?.headers)), aborted.promise]);
  const location = res.headers.get("location");
  if (r.redirect === "manual" || location === null || res.status < 300 || res.status > 399)
    return res;
  if (r.redirect === "error") throw new TypeError(`${r.url} redirects`);
  return memoryFetch(new URL(location, r.url), { signal: r.signal });
};
globalThis.fetch = memoryFetch as typeof fetch;

function serve(o: { fetch(req: Request): Response | Promise<Response> }) {
  const port = nextPort++;
  listening.set(String(port), async (r) => o.fetch(r));
  return { port, stop: async () => void listening.delete(String(port)) };
}

// --- Programs ---

/** A program as a test writes it: called when it is started. */
export type Program = (p: Running) => void;
export interface Running {
  args: string[];
  env: Record<string, string | undefined>;
  cwd: string;
  /** What the host handed over on descriptor 3; undefined when it opened none. */
  handed: string | undefined;
  /** Writes one line to stdout: text as it is, anything else as JSON. */
  print: (line: unknown) => void;
  /** Calls `listener` with each line of stdin, read as JSON. */
  onMessage: (listener: (message: never) => void) => void;
  exit: (code: number) => void;
  /** Has `listener` called when the host kills the program, which then ends once it calls `exit`; without one it ends at once. */
  onKill: (listener: () => void) => void;
}

/** What can be started, by path. */
export const programs = new Map<string, Program>();

/** No process has it: `process.kill` says so. */
const PID = 4_000_000;

interface StartOptions {
  cwd?: string;
  env?: Record<string, string | undefined>;
  signal?: AbortSignal;
  stdio?: string | string[];
}

class MemoryChild extends EventEmitter {
  readonly stdin = new PassThrough();
  readonly stdout = new PassThrough();
  readonly stderr = new PassThrough();
  readonly stdio: PassThrough[] = [this.stdin, this.stdout, this.stderr];
  pid: number | undefined = PID;
  exitCode: number | null = null;
  readonly signalCode = null;
  killed = false;
  private killListener = () => this.exit(143);

  constructor(path: string, args: string[], o: StartOptions) {
    super();
    const program = programs.get(path);
    if (!program) {
      this.pid = undefined;
      const missing = Object.assign(new Error(`spawn ${path} ENOENT`), { code: "ENOENT" });
      queueMicrotask(() => this.emit("error", missing));
      return;
    }
    if (Array.isArray(o.stdio) && o.stdio[3] === "pipe") this.stdio.push(new PassThrough());
    o.signal?.addEventListener("abort", () => this.kill());
    setImmediate(() => {
      this.emit("spawn");
      let listener: (message: never) => void = () => {};
      program({
        args,
        env: o.env ?? process.env,
        cwd: o.cwd ?? process.cwd(),
        handed: (this.stdio[3]?.read() as Buffer | null | undefined)?.toString(),
        print: (line) =>
          this.stdout.write((typeof line === "string" ? line : JSON.stringify(line)) + "\n"),
        onMessage: (l) => (listener = l),
        exit: (code) => this.exit(code),
        onKill: (l) => (this.killListener = l),
      });
      let rest = "";
      this.stdin.on("data", (chunk: Buffer) => {
        const lines = (rest + chunk.toString()).split("\n");
        rest = lines.pop() ?? "";
        for (const line of lines) if (line.trim()) listener(JSON.parse(line) as never);
      });
      this.stdin.on("end", () => this.exit(0));
    });
  }

  private exit(code: number) {
    if (this.exitCode !== null) return;
    this.exitCode = code;
    this.stdout.end();
    this.stderr.end();
    setImmediate(() => {
      this.emit("exit", code, null);
      this.emit("close", code, null);
    });
  }

  kill() {
    this.killed = true;
    this.killListener();
    return true;
  }
}

const spawn = (path: string, args: string[] = [], o: StartOptions = {}) =>
  new MemoryChild(path, args, o);

type Done = (e: Error | null, stdout: string, stderr: string) => void;
function execFile(path: string, args: string[], o: StartOptions | Done, done?: Done) {
  const finish = typeof o === "function" ? o : done;
  const child = spawn(path, args, typeof o === "function" ? {} : o);
  let out = "";
  child.stdout.on("data", (d: Buffer) => (out += d.toString()));
  child.on("error", (e: Error) => finish?.(e, "", ""));
  child.on("close", (code: number) =>
    finish?.(
      code ? Object.assign(new Error(`${path} exited with ${code}`), { code }) : null,
      out,
      "",
    ),
  );
  return child;
}
Object.assign(execFile, {
  [promisify.custom]: (path: string, args: string[], o: StartOptions) => {
    const { promise, resolve, reject } = Promise.withResolvers<{
      stdout: string;
      stderr: string;
    }>();
    execFile(path, args, o, (e, stdout, stderr) => (e ? reject(e) : resolve({ stdout, stderr })));
    return promise;
  },
});

function bunSpawn([path = "", ...args]: string[], o: StartOptions = {}) {
  if (!programs.has(path))
    throw Object.assign(new Error(`no such file: ${path}`), { code: "ENOENT" });
  const child = spawn(path, args, o);
  const exited = Promise.withResolvers<number>();
  child.on("exit", exited.resolve);
  return {
    pid: PID,
    stdout: Readable.toWeb(child.stdout),
    stderr: Readable.toWeb(child.stderr),
    exited: exited.promise,
    kill: () => void child.kill(),
  };
}

const kill = process.kill.bind(process);
process.kill = (pid, signal) => {
  if (Math.abs(pid) === PID) throw Object.assign(new Error("kill ESRCH"), { code: "ESRCH" });
  return kill(pid, signal);
};

// --- Time ---

const now = globalThis.setTimeout;
/** A timer that never fires, and does not keep the process alive. */
const never = () => {
  const timer = now(() => {}, 2 ** 31 - 1);
  timer.unref();
  return timer;
};
globalThis.setTimeout = Object.assign(
  (run: (...args: unknown[]) => void, ms = 0, ...args: unknown[]) =>
    ms > 0 ? never() : now(run, 0, ...args),
  now,
) as typeof setTimeout;
globalThis.setInterval = never as unknown as typeof setInterval;
AbortSignal.timeout = () => new AbortController().signal;

/** Lets everything that is ready run. */
const turn = () => {
  const { promise, resolve } = Promise.withResolvers<void>();
  setImmediate(resolve);
  return promise;
};

// --- In place of the real ones ---

Object.assign(require("node:child_process"), {
  spawn,
  execFile,
  spawnSync: () => ({ status: null, stdout: "", stderr: "", error: new Error("no such program") }),
  exec: refuse("exec"),
  execSync: refuse("execSync"),
  execFileSync: refuse("execFileSync"),
  fork: refuse("fork"),
});
Object.assign(Bun, {
  spawn: bunSpawn,
  serve,
  sleep: turn,
  spawnSync: refuse("Bun.spawnSync"),
  connect: refuse("Bun.connect"),
  listen: refuse("Bun.listen"),
});
Object.assign(http, { request: refuse("http.request"), get: refuse("http.get") });
Object.assign(require("node:https"), {
  request: refuse("https.request"),
  get: refuse("https.get"),
});
Object.assign(net, { connect: refuse("net.connect"), createConnection: refuse("net.connect") });
net.Socket.prototype.connect = refuse("a socket");
net.Server.prototype.listen = refuse("a socket");
Object.assign(require("node:dns"), { lookup: refuse("DNS") });
Object.assign(require("node:dns/promises"), { lookup: refuse("DNS") });
Object.assign(globalThis, { WebSocket: refuse("WebSocket") });
syncBuiltinESMExports();
