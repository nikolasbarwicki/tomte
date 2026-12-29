import { ModelProviders } from "@tomte/contract/api";

import { defined } from "./defined.ts";
import type { HandoffHost } from "./test-host.ts";

/** Claude's card in an answer of `/api/providers`. */
export const claudeIn = (body: string) =>
  defined(ModelProviders.parse(JSON.parse(body)).providers[0], "claude");

/** The answer of `/api/providers` once the check of Claude's sign-in that it starts is over. */
export async function settledProviders(host: HandoffHost): Promise<string> {
  let body = await (await host.ui("/api/providers", {})).text();
  while (claudeIn(body).checking) {
    await Bun.sleep(10);
    body = await (await host.ui("/api/providers", { check: "none" })).text();
  }
  return body;
}
