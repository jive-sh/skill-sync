/**
 * Rebuilds the activity feed (`events`) from GitHub for a time window, with original timestamps.
 * Writes JSONL for `convex import --table events --append` (append only: never replaces).
 *
 *   bun run scripts/rebuild-events.ts <fromISO> <toISO> <out.jsonl>
 */
const [from, to, out] = process.argv.slice(2) as [string, string, string]
const fromMs = Date.parse(from), toMs = Date.parse(to)
const token = (await Bun.file(new URL("../.github-token", import.meta.url).pathname).text()).trim()
const pkg = await Bun.file(new URL("../package.json", import.meta.url).pathname).json()
const names: Record<string, string> = pkg.githubUsers ?? {}
const name = (login?: string | null) => (login ? names[login] ?? login : "ghost")

const gql = async (query: string, variables: object) => {
  const res = await fetch("https://api.github.com/graphql", {
    method: "POST",
    headers: { authorization: `bearer ${token}` },
    body: JSON.stringify({ query, variables })
  }).then((r) => r.json()) as any
  if (!res.data) throw new Error(JSON.stringify(res.errors))
  return res.data
}

// The org and team from package.json githubOrg and the first githubTeams entry.
const org: string = pkg.githubOrg
const teamSlug: string = pkg.githubTeams[0]
const team: string[] = (await gql(
  `query($org: String!, $team: String!) { organization(login: $org) { team(slug: $team) { members(first: 100) { nodes { login } } } } viewer { login } }`,
  { org, team: teamSlug }
).then((d) => [d.viewer.login, ...d.organization.team.members.nodes.map((n: any) => n.login)]))
const teamSet = new Set(team)

// Every PR touching the team that was updated in the window.
const PR = `... on PullRequest {
  url number title isDraft createdAt mergedAt closedAt state repository { name }
  author { login } mergedBy { login }
  reviews(first: 100) { nodes { state submittedAt author { login } } }
  timelineItems(first: 50, itemTypes: [READY_FOR_REVIEW_EVENT]) { nodes { ... on ReadyForReviewEvent { createdAt actor { login } } } }
}`
const prs = new Map<string, any>()
const day = from.slice(0, 10)
for (const login of new Set(team)) {
  for (const role of ["author", "assignee", "review-requested", "reviewed-by"]) {
    const d = await gql(`query($q: String!) { search(query: $q, type: ISSUE, first: 100) { nodes { ${PR} } } }`, {
      q: `org:${org} is:pr ${role}:${login} updated:>=${day}`
    })
    for (const pr of d.search.nodes) prs.set(pr.url, pr)
  }
}

const events: Array<{ message: string; pr: { url: string; text: string }; _creationTime: number }> = []
let current: { url: string; text: string }
const add = (at: string | null | undefined, message: string) => {
  const t = at ? Date.parse(at) : NaN
  if (t >= fromMs && t < toMs) events.push({ message, pr: current, _creationTime: t })
}
for (const pr of prs.values()) {
  const label = `PR ${pr.repository.name}#${pr.number}: ${pr.title.trim()}`
  current = { url: pr.url, text: label }
  const author = pr.author?.login
  // Only the transitions the poller reports, mirroring its wording.
  add(pr.createdAt, `🆕 ${name(author)} opened ${label}`)
  for (const r of pr.timelineItems.nodes) add(r.createdAt, `👀 ${name(author)} marked ${label} ready for review`)
  for (const r of pr.reviews.nodes) {
    if (r.author?.login === author) continue
    if (r.state === "APPROVED") add(r.submittedAt, `✅ ${name(r.author?.login)} approved ${name(author)}'s ${label}`)
    if (r.state === "CHANGES_REQUESTED") add(r.submittedAt, `❌ ${name(r.author?.login)} requested changes to ${name(author)}'s ${label}`)
  }
  if (pr.mergedAt) {
    add(pr.mergedAt, pr.mergedBy && pr.mergedBy.login !== author
      ? `🟣 ${name(pr.mergedBy.login)} merged ${name(author)}'s ${label}`
      : `🟣 ${name(author)} merged ${label}`)
  } else if (pr.state === "CLOSED") add(pr.closedAt, `🔴 ${name(author)} closed ${label}`)
}
events.sort((a, b) => a._creationTime - b._creationTime)
await Bun.write(out, events.map((e) => JSON.stringify(e)).join("\n") + "\n")
console.log(`${events.length} events from ${prs.size} PRs (team: ${team.length} people) → ${out}`)
