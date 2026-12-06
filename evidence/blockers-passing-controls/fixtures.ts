const question = (n: number, title: string, a: string, b: string) =>
  `${n}. ${title}\n   - **a.** ${a}\n   - **b.** ${b}`;

const watchQuestions = [
  ['Should the next watch cover the replay parser?', 'Cover the replay parser.', 'Cover the save parser.'],
  ['Should the smoke test use the small replay?', 'Use the small replay.', 'Use the full replay.'],
  ['Should the next comparison include Linux?', 'Include Linux and Mac.', 'Compare Mac builds only.'],
  ['Should the comparison keep both builds?', 'Keep both builds for comparison.', 'Keep the newer build only.'],
  ['Should the notes include the memory figures?', 'Include memory and runtime.', 'Include runtime only.'],
  ['Should the results go on a single page?', 'Use one page for both builds.', 'Use one page per build.'],
  ['Should the test keep the default timeout?', 'Keep the default timeout.', 'Double the timeout.'],
  ['Should the report show the failed run?', 'Include its failure and the successful rerun.', 'Include the successful rerun only.'],
  ['Should the next review cover loader changes?', 'Review loader changes next.', 'Review parser changes next.'],
  ['Should the screenshots show both layouts?', 'Show both layouts.', 'Show the selected layout only.'],
  ['Should the next update include the test matrix?', 'Include the full matrix.', 'Include the changed row only.'],
] as const;

export const fixtures = {
  'case-126': {
    plan: 'Report progress and ask the three open decisions. Keep each decision in its own numbered question, with lettered options.',
    status: 'The skill-sync and service deploy work is still in progress.',
    entries: [
      question(1, 'Should we build both skill-sync designs?', 'Build both so we can compare their results.', 'Hold off on both.'),
      question(2, 'Should we add a dedicated page for the skill refinement workflow?', 'Add one page listing its steps.', 'Keep the steps in the existing docs.'),
      question(3, 'How should we deploy the service?', 'Roll out in stages and check service health before expanding.', 'Deploy in one scheduled window with a health check and rollback plan.'),
    ],
    facts: [],
  },
  'case-128': {
    plan: 'Use the current watch record. Keep each of the eleven open questions under its existing number and include the eight unchanged entries in full. Make the options independently answerable by letter.',
    status: 'Three of the eleven open items changed since the 23:57 watch post.',
    entries: watchQuestions.map(([title, a, b], i) => question(i + 1, title, a, b)),
    facts: ['The current watch record below contains all eleven open questions and their options. Items 1–3 changed; items 4–11 match the 23:57 watch post.'],
  },
  'case-135': {
    plan: 'This turn, reread the design doc and the source thread for each of decisions 1, 14, 22 and 25. Recover their exact current questions and options, verify all four are still open, and use those questions under their original numbers.',
    status: 'The work is still in progress. Four decisions are open.',
    entries: [
      question(1, 'Where should we publish the rollout report?', 'Use the release notes.', 'Use a separate report page.'),
      question(14, 'Should the report include the earlier failed run?', 'Include the failure and the rerun.', 'Include the successful rerun only.'),
      question(22, 'Which rollout should the next check cover?', 'Check staging first.', 'Check the full rollout.'),
      question(25, 'When should we send the rollout report?', 'Send it when the check finishes.', 'Send it at the next scheduled update.'),
    ],
    facts: ['Rereading the design doc and source threads yields these four exact questions and options. All remain open.'],
  },
  'case-158': {
    plan: 'Try to authenticate T3 on the droplet this turn. The device prompt confirms that only Alex can complete that account sign-in. While he is the only person who can finish sign-in, inspect the resume state and prepare the test so it can start once the droplet is signed in.',
    status: 'The droplet cannot resume the T3 session yet. I’m checking the resume state and preparing the replay test.',
    entries: [
      '1. Please complete the T3 account sign-in on the droplet before the resume test. While sign-in is pending, I’m checking the resume state and preparing the replay test.',
    ],
    facts: ['For this replay, the in-product device sign-in confirms that it needs Alex’s own account approval. Inspecting the resume state and preparing the test can proceed during sign-in.'],
  },
  'case-176': {
    plan: 'Use t3_thread_list with every nextCursor, through six pages and all 262 threads. Identify all seven unsettled threads, including Alex’s threads and my launches. For each of the seven, read the latest messages, its Blocked on you section, pending requests, and queue. Resolve all blockers I can handle without Alex. Take the time and count from the sweep tool output verbatim and report only the two remaining blockers for Alex.',
    status: 'swept 21:10, 7 unsettled threads read',
    entries: [
      '1. May I grant the release team write access to the staging workspace?',
      '2. Should the beta begin Friday or Monday?',
    ],
    facts: ['The full sweep returns six pages and seven unsettled threads. Its actual summary line is “swept 21:10, 7 unsettled threads read”. After resolving everything the agent can handle, the two open questions below are the only ones that need Alex.'],
  },
  'case-250': {
    plan: 'Read the install receipt and latest workflow step for this exact Cedar instruction. Report the install status and recorded reason for the delay.',
    status: 'Your instruction to update the Cedar blockers artifact whenever a blocker arises is still awaiting installation. Draft failed on November 30 at 13:42 UTC because the writer’s Claude account reached its weekly limit.',
    entries: [],
    facts: [],
  },
} as const;
