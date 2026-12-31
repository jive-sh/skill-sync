import { join } from "node:path";
import { isDirectory, type AgentSkills } from "./agent-tool";

/**
 * Antigravity, Google's App, CLI and IDE. Every one of them reads a user's skills from `~/.gemini/config/skills`
 * (antigravity.google/docs/skills, "Where skills live"). The App and the CLI also read `~/.agents/skills`, the CLI from
 * 1.5.16 on, but the standalone IDE reads only `~/.gemini/config/skills` and the legacy `~/.gemini/antigravity/skills`,
 * and a session on a host reached over SSH loads skills from that host's `~/.gemini` (antigravity.google/docs/ssh). A
 * skill in both folders loads once, from `~/.gemini/config/skills` (antigravity.google/docs/customization-discovery,
 * "Which customization wins").
 *
 * The folder is offered when `~/.gemini`, where Antigravity keeps its data, exists. Gemini CLI keeps its data there too,
 * so a machine with only Gemini CLI is offered the folder as well; it is synced only once ticked on the dashboard.
 *
 * Antigravity reads every skill's name and description on every turn and loads one when a task matches, so it needs
 * no pointers in a global instruction file. skill-sync does not read Antigravity's accounts or usage.
 */
export const antigravity: AgentSkills = {
  skillsFolders: (home) => isDirectory(join(home, ".gemini")) ? [join(home, ".gemini", "config", "skills")] : [],
  globalInstructions: () => [],
};
