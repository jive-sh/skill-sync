import { dependencies } from "./package.json";
export const refinementVersion = dependencies["jive-agentic-workflow-skill-refinement"];
export { refinement, runManagedTurn } from "jive-agentic-workflow-skill-refinement";
export { OutsideServiceUnavailable as ManagedUnavailable } from "@jive-sh/workflow-platform";
export { skillRefinement, workflows } from "jive-agentic-workflow-skill-refinement/workflows";
