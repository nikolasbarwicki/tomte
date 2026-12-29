import type { SessionIntegrations } from "../integrations/index.ts";

/**
 * The integrations' skills as a section of the system prompt, for a harness that does not load skill plugins: only names,
 * descriptions and places, so a skill costs its full text only when the agent opens it.
 */
export function skillsPrompt(skills: SessionIntegrations["skills"]): string | undefined {
  if (!skills.length) return undefined;
  return [
    "## Skills",
    "Each skill is a folder of instructions for one kind of task. When a task matches a skill's description, read its SKILL.md with your file reading tool before you start and follow it; files it names are relative to its folder. You may read these folders without asking.",
    ...skills.map((s) => `- ${s.name}: ${s.description} (${s.path}/SKILL.md)`),
  ].join("\n");
}
