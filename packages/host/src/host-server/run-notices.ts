import type { Notice } from "../channels/index.ts";
import type { RunEnd } from "../routines/index.ts";

/**
 * The result a run that succeeded is owed, only when its routine has `notifyResult` on now (`routine` is read when the run ends, so a
 * switch-off before then sends nothing). A run that did not succeed raises a needs-you item instead (`routines`).
 */
export function runNotice({ run, routine }: RunEnd): Notice | undefined {
  if (run.status !== "succeeded" || !routine.notifyResult) return undefined;
  const { botId, name } = routine;
  return { kind: "routine_result", botId, routine: name, output: run.output ?? "" };
}
