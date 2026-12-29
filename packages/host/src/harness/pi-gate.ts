/**
 * The variable that names the file holding the gate's `PiGateConfig`, which the gate deletes as it loads. A file, as the environment a
 * process started with stays readable (`ps eww`), and the config has the gateway's tokens.
 */
export const PI_GATE_ENV = "TOMTE_PI_GATE";

export interface PiGateConfig {
  /** Marks the gate's command and its dialogs as this session's. */
  nonce: string;
  /** The gateway's servers, under names Pi keeps as they are. */
  servers: { name: string; url: string; token: string }[];
  /** Pi's own `mcp.json`, which must not exist: a server in it replaces a registered one of the same name. */
  mcpJson: string;
}

/**
 * Tomte's Pi extension. Pi asks before nothing, so this is what stands between a tool call and its run: every call waits for the
 * host's answer to a dialog, and anything but `{"allow":true}` blocks it. A handler that throws blocks the call too.
 * A string, as the compiled host binary has no source files; the host writes it out for `pi -e`.
 * The path functions are Pi 1.12.0's (`utils/paths.ts`, `core/tools/path-utils.ts`), so that what is asked about is what opens:
 * the gate then hands the tool that one path, with symlinks already followed.
 */
export const PI_GATE_SOURCE = String.raw`
import { existsSync, lstatSync, readFileSync, readlinkSync, realpathSync, rmSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

const FILE_TOOLS = { read: "Read", grep: "Read", find: "Read", ls: "Read", write: "Write", edit: "Write" };

const placed = (path, cwd) => {
  if (path === "~") return homedir();
  if (path.startsWith("~/")) return resolve(cwd, join(homedir(), path.slice(2)));
  if (/^file:\/\//.test(path)) return resolve(cwd, fileURLToPath(path));
  return resolve(cwd, path);
};

// The spellings Pi tries, in its order, for a path that names nothing as written.
const spellings = (path) =>
  [path, path.replace(/[\u00A0\u2000-\u200A\u202F\u205F\u3000]/g, " ")].flatMap((p) => {
    const nfd = p.normalize("NFD");
    return [
      p,
      p.replace(/ (AM|PM)\./gi, "\u202F$1."),
      nfd,
      p.replace(/'/g, "\u2019"),
      nfd.replace(/'/g, "\u2019"),
    ];
  });

const exists = (path) => {
  try {
    lstatSync(path);
    return true;
  } catch (e) {
    return e.code !== "ENOENT";
  }
};

// The file a write or read at this path really reaches, also through a link to something that does not exist yet.
const real = (path, depth = 0) => {
  if (depth > 40) throw new Error("too many symbolic links");
  try {
    return realpathSync(path);
  } catch {}
  let link;
  try {
    link = readlinkSync(path);
  } catch {
    const parent = dirname(path);
    return parent === path ? path : join(real(parent, depth + 1), basename(path));
  }
  return real(resolve(real(dirname(path), depth + 1), link), depth + 1);
};

const target = (tool, path, cwd) => {
  const written = placed(path, cwd);
  // Pi also varies the path it is handed, which is the absolute one, so those spellings are looked at too.
  const found =
    tool === "write"
      ? written
      : ([...spellings(path).map((p) => placed(p, cwd)), ...spellings(written)].find(exists) ?? written);
  const reached = real(found);
  // Shown the way the host knows the workspace, which may itself lie behind a link.
  const inside = relative(real(cwd), reached);
  return inside === ".." || inside.startsWith(".." + sep) || isAbsolute(inside)
    ? reached
    : join(cwd, inside);
};

const freeze = (value) => {
  if (value && typeof value === "object") {
    Object.values(value).forEach(freeze);
    Object.freeze(value);
  }
};

const block = (reason) => ({ block: true, reason });

export default function tomteGate(pi) {
  const file = process.env.TOMTE_PI_GATE;
  delete process.env.TOMTE_PI_GATE;
  const text = readFileSync(file, "utf8");
  rmSync(file);
  const { nonce, servers, mcpJson } = JSON.parse(text);
  if (existsSync(mcpJson)) throw new Error(mcpJson + " appeared while Pi was starting");
  for (const s of servers)
    pi.registerMcpServer(s.name, {
      url: s.url,
      headers: { Authorization: "Bearer " + s.token },
      exposure: "direct",
      timeout: 86400,
    });

  pi.on("tool_call", async (event, ctx) => {
    const { toolName, input } = event;
    // The gateway decides its own tools' calls.
    if (
      servers.some((s) => toolName.startsWith("mcp__" + s.name + "__")) &&
      pi.getAllTools().find((t) => t.name === toolName)?.sourceInfo.path === "builtin:mcp"
    )
      return;
    let call;
    if (toolName === "bash" || toolName === "powershell") {
      call = { name: "Bash", input: { command: input.command } };
    } else if (Object.hasOwn(FILE_TOOLS, toolName)) {
      const given = input.path ?? (toolName === "read" || toolName === "write" || toolName === "edit" ? undefined : ".");
      if (typeof given !== "string") return block("Tomte could not tell which file this call opens.");
      input.path = target(toolName, given || ".", ctx.cwd);
      // Pi looks for other spellings of a path that names nothing, such as the end of a dangling link, and would open one of those.
      if (toolName !== "write" && !existsSync(input.path))
        return block("There is no file to open at this path, so the call was not run.");
      // What is written goes along, so that the owner sees it and an approval of it covers nothing else.
      const { path, ...rest } = input;
      const name = FILE_TOOLS[toolName];
      call = { name, input: { ...(name === "Write" && rest), file_path: path } };
    } else {
      call = { name: toolName, input };
    }
    freeze(input);
    const answer = await ctx.ui.input("tomte-gate:" + nonce + ":" + JSON.stringify(call));
    if (answer === undefined) return block("Tomte did not answer, so the call was not run.");
    const verdict = JSON.parse(answer);
    if (verdict?.allow === true) return;
    return block(typeof verdict?.message === "string" ? verdict.message : "Tomte refused this call.");
  });

  // Last: the host takes this command as proof that everything above is in place.
  pi.registerCommand("tomte-gate-" + nonce, {
    description: "Tomte's tool rules are on",
    handler: async () => {},
  });
}
`;
