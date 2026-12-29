import type { HarnessAdapter } from "./adapter.ts";
import { BILLING_ENV } from "./claude-access.ts";
import { loginShellPath } from "./cli.ts";
import { harnessHome } from "./home.ts";

/** The environment an adapter's CLI runs with: the host's, with the login shell's `PATH`, without Claude's and the adapter's own billing variables. */
export function adapterEnv(
  billingEnv: readonly string[],
  extra: Record<string, string>,
): Record<string, string | undefined> {
  const env: Record<string, string | undefined> = { ...process.env, PATH: loginShellPath() };
  for (const k of [...BILLING_ENV, ...billingEnv]) delete env[k];
  return { ...env, ...extra };
}

/** The environment for a harness's own commands outside a session, such as its login and `--version`. */
export const harnessEnv = (dataRoot: string, h: HarnessAdapter) =>
  adapterEnv(h.billingEnv, h.loginEnv?.(harnessHome(dataRoot, h.id)) ?? {});
