// Scripts of a background-tasks chat for the fake Claude CLI: its front and each of its tasks is a session of its own there.
type Step = Record<string, unknown>;

/** A step that calls one of the host's own tools. */
export const calls = (tool: string, args: Step, server = "loop") => ({
  mcp: { server, tool, args },
});

/** The front answers a message with one call of a task tool. */
export const frontCalls = (match: string, tool: string, args: Step) => ({
  match,
  steps: [{ text: "On it." }, calls(tool, args), { result: "On it." }],
});

const briefOf = (goal: string) => `BRIEF(${goal})`;

/** The front starts a task for a message that holds `goal`; `more` is what else it asks for. */
export const startsTask = (goal: string, more: Step = {}) =>
  frontCalls(goal, "start_task", { goal, brief: briefOf(goal), agent: "researcher", ...more });

/** What the task started for `goal` does with its brief, which ends it with `report`. */
export const taskDoes = (goal: string, steps: Step[], report = "Done.") => ({
  match: briefOf(goal),
  steps: [...steps, { result: report }],
});
