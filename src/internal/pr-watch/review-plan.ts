export const reviewPlanInstructions = [
  'Only propose opening PR Watch review threads when the user requests it and the exact rule and PRs are clear.',
  'If the rule or any PR is ambiguous, ask for clarification and omit the action. Never infer a selection from the queue.',
  'Under **Plan**, use exactly one standalone bullet in this format:',
  '- Open review threads for rule RULE_ID: URL URL',
  'Replace RULE_ID with the configured rule ID. List one or more distinct plain https://github.com/OWNER/REPO/pull/NUMBER URLs on that line, separated by spaces, with no trailing punctuation.',
  'Wait for approval. PR Watch opens threads only for the listed PRs.',
].join('\n');

const pull = /^https:\/\/github\.com\/[A-Za-z0-9-]+\/(?!\.{1,2}\/)[\w.-]+\/pull\/([1-9]\d*)$/;

/** The caller verifies approval and eligibility. Never recover a subset from a malformed selection. */
export function parseReviewPlan(text: string): { ruleId: string; urls: string[] } | undefined {
  // Plans use plain bullets. Do not interpret examples or hidden text as actions.
  if (/^\s*(?:```|~~~)|<!--/m.test(text)) return;

  // Count possible actions across the whole plan, including malformed or wrapped ones.
  // Only the exact standalone bullet can authorize a selection.
  const plain = text.replace(/[*_`~]/g, '');
  const candidates = plain.match(/\bopen\s+(?:a\s+)?review\s+threads?\b|\bthreads?\s+for\s+rule\b/gi);
  if (candidates?.length !== 1) return;
  const lines = text.split(/\r?\n/);
  const bullet = /^- Open review threads for rule ([\w-]+): (.+)$/;
  const index = lines.findIndex(line => bullet.test(line));
  if (index < 0 || /^\s+\S/.test(lines[index + 1] ?? '')) return;
  const action = bullet.exec(lines[index]!)!;

  const urls: string[] = [];
  const seen = new Set<string>();
  for (const token of action[2]!.split(/ +/)) {
    const url = /^\[([^\]]+)\]\(\1\)$/.exec(token)?.[1] ?? token;
    const pr = pull.exec(url);
    if (!pr || !Number.isSafeInteger(Number(pr[1])) || seen.has(url.toLowerCase())) return;
    seen.add(url.toLowerCase());
    urls.push(url);
  }
  return { ruleId: action[1]!, urls };
}
