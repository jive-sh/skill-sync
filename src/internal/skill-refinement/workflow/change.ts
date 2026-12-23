import { refinement } from 'skill-sync-managed-runtime';
import { localHost } from './local-host';

/** Skill consolidation uses the same candidate gates and installation checks as Skill refinement. */
export const {
  Candidate, CANDIDATE_JSON, CHANGE_POWERS, InstalledChange, installedWords, plainTexts, PREFER_SHORTER,
  readSkillsNow, shasOf, skillsContext,
} = refinement.change;
export type Candidate = typeof Candidate.Type;
export const { checkCandidate, installCandidate } = refinement.change.makeChange(localHost);
