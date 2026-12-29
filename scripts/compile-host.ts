import { rm } from "node:fs/promises";

/** Compiles a TypeScript entry into one standalone binary with the options the host ships with. Throws when the build fails. */
export async function compileHost(o: {
  entry: string;
  outfile: string;
  /** This machine's own when omitted. */
  target?: Bun.Build.CompileTarget;
  assets?: string[];
}): Promise<void> {
  const result = await Bun.build({
    entrypoints: [o.entry],
    target: "bun",
    // Minified: the bundle is mostly dependencies nobody reads (about 1 MB smaller). The sourcemap is embedded compressed (about 2 MB), so a crash report from a user's machine still names source files and lines.
    minify: true,
    sourcemap: "linked",
    // Vite only serves the dev UI (`--vite`) and needs the web package source; a binary refuses that flag at startup.
    external: ["vite"],
    compile: {
      ...(o.target !== undefined && { target: o.target }),
      outfile: o.outfile,
      ...(o.assets && { assets: o.assets }),
      // A server binary must not pick up a `.env` or `bunfig.toml` from whatever directory it is started in.
      autoloadDotenv: false,
      autoloadBunfig: false,
    },
  });
  if (!result.success) {
    for (const log of result.logs) console.error(`${log.name}: ${log.message}`);
    throw new Error(`compiling ${o.outfile} failed`);
  }
  // The map is already embedded in the binary; the build also writes it beside the binary, where nothing reads it.
  await rm(o.outfile.replace(/(\.exe)?$/, ".map"), { force: true });
}
