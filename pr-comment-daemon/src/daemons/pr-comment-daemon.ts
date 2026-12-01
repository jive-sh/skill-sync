/**
 * The PR comment daemon. Polls GitHub every 10 minutes for open PRs in an org that were opened by, or are
 * assigned / review-requested to, you or your teammates. Syncs them to Convex (shown live by the
 * Next.js page in `app/`) and sends a macOS notification whenever something changes.
 *
 *   bun run pr-comment-daemon                      # teammates from package.json "githubTeams"
 *   bun run pr-comment-daemon --team <team-slug>
 *   bun run pr-comment-daemon --teammates alice,bob
 *
 * It also prompts T3 threads when something happens (see `thread-prompts/`): every 30 seconds it wakes the
 * thread that owns a PR when you comment on it, and every 20 seconds it tells the Event loop thread which other
 * threads finished a run or are waiting on an approval or a question.
 *
 * Signs in via GitHub OAuth (device flow) on first run and caches the token in `.github-token`.
 *
 * Installed with `bun run install:local`, this runs as a Jive daemon: it starts at login and logs to
 * `~/.jive/logs/`. Run it from source with `bun run pr-comment-daemon` only while that daemon is stopped.
 */
import { BunRuntime, BunServices } from "@effect/platform-bun"
import { Array as Arr, Config, ConfigProvider, Effect, FileSystem, Layer, Option, pipe, Ref, Schedule, Schema } from "effect"
import { Command, Flag } from "effect/cli"
import { RateLimiter } from "effect/persistence"
import { FetchHttpClient } from "effect/http"
import { ChildProcess, ChildProcessSpawner } from "effect/process"
import { exitWhenUninstalled } from "jive-abstract-library"
import { api } from "../../convex/_generated/api.js"
import { Convex } from "../convex.ts"
import { GITHUB_ATTEMPTS, GitHub, GitHubError, ReviewState } from "../github.ts"
import { authenticate } from "../github-auth.ts"
import { promptOnEvents, ThreadWebhooks } from "../thread-prompts/deliver.ts"
import { makePrCommentsSource } from "../thread-prompts/pr-comments.ts"
import { makeThreadRunsSource } from "../thread-prompts/thread-runs.ts"
import { type Assessment, isReviewable, makeReviewability, truncateDiff, versionKey } from "../reviewable.ts"
import { ToolFolder } from "../tool-folder.ts"

// ---------------------------------------------------------------------------
// Queries
// ---------------------------------------------------------------------------

const Actor = Schema.NullOr(Schema.Struct({ login: Schema.String, __typename: Schema.optional(Schema.String) }))
type Actor = typeof Actor.Type

const PullRequest = Schema.Struct({
  id: Schema.String,
  isDraft: Schema.Boolean,
  url: Schema.String,
  number: Schema.Number,
  title: Schema.String,
  body: Schema.String,
  headRefOid: Schema.String,
  additions: Schema.Number,
  deletions: Schema.Number,
  changedFiles: Schema.Number,
  createdAt: Schema.String,
  author: Actor,
  repository: Schema.Struct({ name: Schema.String, nameWithOwner: Schema.String }),
  commits: Schema.Struct({ totalCount: Schema.Number }),
  latestReviews: Schema.Struct({
    nodes: Schema.Array(Schema.Struct({ state: ReviewState, author: Actor }))
  }),
  assignees: Schema.Struct({ nodes: Schema.Array(Schema.Struct({ login: Schema.String })) }),
  /** Pending review requests: individual users, or GitHub teams such as my-team. */
  reviewRequests: Schema.Struct({
    nodes: Schema.Array(Schema.Struct({
      requestedReviewer: Schema.NullOr(Schema.Struct({
        __typename: Schema.String,
        login: Schema.optional(Schema.String),
        slug: Schema.optional(Schema.String)
      }))
    }))
  })
})
type PullRequest = typeof PullRequest.Type

const PR_FIELDS = `
  id url number title body headRefOid additions deletions changedFiles createdAt isDraft
  author { login __typename }
  repository { name nameWithOwner }
  commits { totalCount }
  latestReviews(first: 50) { nodes { state author { login __typename } } }
  assignees(first: 20) { nodes { login } }
  reviewRequests(first: 30) { nodes { requestedReviewer { __typename ... on User { login } ... on Team { slug } } } }
`

const viewerLogin = Effect.gen(function*() {
  const gh = yield* GitHub
  const res = yield* gh.graphql(
    Schema.Struct({ viewer: Schema.Struct({ login: Schema.String }) }),
    `query { viewer { login } }`
  )
  return res.viewer.login
})

const teamMembers = (org: string, team: string) =>
  Effect.gen(function*() {
    const gh = yield* GitHub
    const res = yield* gh.graphql(
      Schema.Struct({
        organization: Schema.NullOr(Schema.Struct({
          team: Schema.NullOr(Schema.Struct({
            members: Schema.Struct({ nodes: Schema.Array(Schema.Struct({ login: Schema.String })) })
          }))
        }))
      }),
      `query($org: String!, $team: String!) {
        organization(login: $org) { team(slug: $team) { members(first: 100) { nodes { login } } } }
      }`,
      { org, team }
    )
    const t = res.organization?.team
    if (!t) {
      return yield* new GitHubError({ message: `Team ${org}/${team} not found (token needs the read:org scope)` })
    }
    return t.members.nodes.map((m) => m.login)
  })

/** One aliased search per (person, role), all in a single GraphQL request. */
/**
 * One request per person (author / assignee / review-requested searches aliased together), four at
 * a time. A single request for everyone gets slow enough that GitHub times out with a 502.
 */
const fetchOpenPrs = (org: string, logins: ReadonlyArray<string>) =>
  Effect.gen(function*() {
    const gh = yield* GitHub
    const SearchResult = Schema.Struct({ nodes: Schema.Array(PullRequest) })
    const results = yield* Effect.forEach(logins, (login) => {
      const roles = ["author", "assignee", "review-requested"] as const
      const variables = Object.fromEntries(roles.map((role, i) => [`q${i}`, `org:${org} is:pr is:open archived:false ${role}:${login}`]))
      const query = `
        query(${roles.map((_, i) => `$q${i}: String!`).join(", ")}) {
          ${roles.map((_, i) => `s${i}: search(query: $q${i}, type: ISSUE, first: 100) { nodes { ... on PullRequest { ${PR_FIELDS} } } }`).join("\n")}
        }`
      return gh.graphql(Schema.Record(Schema.String, SearchResult), query, variables)
    }, { concurrency: 4 })

    const byUrl = new Map<string, PullRequest>()
    for (const res of results) {
      for (const result of Object.values(res)) {
        for (const pr of result.nodes) byUrl.set(pr.url, pr)
      }
    }
    return byUrl
  })

const PrState = Schema.Literals(["OPEN", "CLOSED", "MERGED"])

/** Why did these PRs drop off the list? (merged, closed, or just no longer involve the team) */
const fetchStates = (ids: ReadonlyArray<string>) =>
  Effect.gen(function*() {
    if (ids.length === 0) return new Map<string, { readonly state: typeof PrState.Type; readonly mergedBy: Actor }>()
    const gh = yield* GitHub
    const res = yield* gh.graphql(
      Schema.Struct({
        nodes: Schema.Array(Schema.NullOr(Schema.Struct({ id: Schema.String, state: PrState, mergedBy: Actor })))
      }),
      `query($ids: [ID!]!) { nodes(ids: $ids) { ... on PullRequest { id state mergedBy { login } } } }`,
      { ids }
    )
    return new Map(Arr.filter(res.nodes, (n) => n !== null).map((n) => [n.id, n] as const))
  })

// ---------------------------------------------------------------------------
// Rendering & notifications
// ---------------------------------------------------------------------------

const label = (pr: PullRequest) => `${pr.repository.name}#${pr.number}`

type Names = Readonly<Record<string, string>>

/** Display name from githubUsers (falls back to the login) plus a profile link; bots link to their app page. */
const toPerson = (names: Names, actor: { readonly login: string; readonly __typename?: string | undefined }) => ({
  login: actor.login,
  name: names[actor.login] ?? actor.login,
  url: `https://github.com/${actor.__typename === "Bot" ? "apps/" : ""}${actor.login}`
})

/** People asked to review directly, plus assignees (GitHub's two ways of pointing a PR at a person). */
const requestedPeople = (pr: PullRequest) =>
  Arr.dedupe([
    ...pr.reviewRequests.nodes.flatMap((n) => n.requestedReviewer?.login ? [n.requestedReviewer.login] : []),
    ...pr.assignees.nodes.map((a) => a.login)
  ])

const requestedTeams = (pr: PullRequest) =>
  pr.reviewRequests.nodes.flatMap((n) => n.requestedReviewer?.slug ? [n.requestedReviewer.slug] : [])

const teamRef = (org: string, slug: string) => ({ slug, url: `https://github.com/orgs/${org}/teams/${slug}` })

const toConvexPr = (pr: PullRequest, names: Names, assessment: Assessment | undefined, org: string) => ({
  url: pr.url,
  repo: pr.repository.name,
  number: pr.number,
  title: pr.title.trim(),
  isDraft: pr.isDraft,
  createdAt: pr.createdAt,
  revisions: pr.commits.totalCount,
  author: pr.author ? toPerson(names, pr.author) : null,
  reviews: pr.latestReviews.nodes.flatMap((r) =>
    r.author && r.author.login !== pr.author?.login ? [{ state: r.state, reviewer: toPerson(names, r.author) }] : []
  ),
  requestedPeople: requestedPeople(pr).map((login) => toPerson(names, { login })),
  requestedTeams: requestedTeams(pr).map((slug) => teamRef(org, slug)),
  ...(assessment ? { reviewable: assessment } : {})
})

const appleScriptString = (s: string) => `"${s.replace(/\\/g, "\\\\").replace(/"/g, "\\\"")}"`

const notify = (title: string, message: string) =>
  Effect.gen(function*() {
    // OPEN_PRS_NOTIFY=0 turns notifications off (used by tests).
    if ((yield* Config.String("OPEN_PRS_NOTIFY").pipe(Config.withDefault("1"))) === "0") return
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
    yield* spawner.string(ChildProcess.make("osascript", [
      "-e",
      `display notification ${appleScriptString(message)} with title ${appleScriptString(title)} sound name "Glass"`
    ]))
  }).pipe(Effect.catchCause((cause) => Effect.logError("Failed to send notification", cause)))

/**
 * Settings in package.json:
 *   githubOrg: the GitHub org whose open PRs are tracked (the --org flag overrides it)
 *   githubTeams: team slugs (`"my-team"` or `"org/my-team"`) whose members are teammates
 *   githubUsers: login → display name, used for author / reviewer links
 *   threadRunWatch: the T3 project whose threads' runs are reported, the thread they are reported to, and
 *     threads never reported on (the daemon's own); the router thread from `.t3-webhooks.json` is added to those
 */
const packageConfig = Effect.gen(function*() {
  const fs = yield* FileSystem.FileSystem
  const text = yield* fs.readFileString((yield* ToolFolder).file("package.json"))
  const pkg = yield* Schema.decodeUnknownEffect(
    Schema.fromJsonString(Schema.Struct({
      githubOrg: Schema.String,
      githubTeams: Schema.optional(Schema.Array(Schema.String)),
      githubUsers: Schema.optional(Schema.Record(Schema.String, Schema.String)),
      threadRunWatch: Schema.Struct({
        projectId: Schema.String,
        notifyThreadId: Schema.String,
        ignoredThreadIds: Schema.Array(Schema.String)
      })
    }))
  )(text)
  return { org: pkg.githubOrg, teams: pkg.githubTeams ?? [], names: pkg.githubUsers ?? {}, threadRunWatch: pkg.threadRunWatch }
})

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------

const command = Command.make(
  "pr-comment-daemon",
  {
    orgFlag: Flag.String("org").pipe(Flag.optional, Flag.withDescription("GitHub org to search (default: package.json githubOrg)")),
    team: Flag.String("team").pipe(
      Flag.optional,
      Flag.withDescription("Extra GitHub team slug whose members are your teammates (adds to package.json githubTeams)")
    ),
    teammates: Flag.String("teammates").pipe(
      Flag.withDefault(""),
      Flag.withDescription("Comma-separated GitHub logins of teammates")
    ),
    interval: Flag.Int("interval").pipe(Flag.withDefault(600), Flag.withDescription("Seconds between polls")),
    commentInterval: Flag.Int("comment-interval").pipe(
      Flag.withDefault(30),
      Flag.withDescription("Seconds between checks for your new comments on your own open PRs")
    ),
    threadRunInterval: Flag.Int("thread-run-interval").pipe(
      Flag.withDefault(20),
      Flag.withDescription("Seconds between checks of T3 thread runs for package.json threadRunWatch")
    )
  },
  ({ orgFlag, team, teammates, interval, commentInterval, threadRunInterval }) =>
    Effect.gen(function*() {
      // Sign in once: GITHUB_TOKEN, else the cached OAuth token, else the browser device flow.
      const { token, result: me } = yield* authenticate(
        (token) => viewerLogin.pipe(Effect.provide(GitHub.layer(token))),
        (e) => e instanceof GitHubError && e.unauthorized === true
      )

      yield* Effect.gen(function*() {
        const convex = yield* Convex
        const org = Option.isSome(orgFlag) ? orgFlag.value : (yield* packageConfig).org
        const teams =Arr.dedupe([...(yield* packageConfig).teams, ...Option.toArray(team)])
        const fromTeam = (yield* Effect.forEach(teams, (slug) => {
          const [teamOrg, teamSlug] = slug.includes("/") ? slug.split("/", 2) as [string, string] : [org, slug]
          return teamMembers(teamOrg, teamSlug)
        })).flat()
        const fromFlag = teammates.split(",").map((s) => s.trim()).filter(Boolean)
        const tracking = Arr.dedupe([me, ...fromTeam, ...fromFlag])
        yield* Effect.log(`Signed in as ${me}. Tracking ${tracking.join(", ")} in ${org}.`)

        const reviewability = yield* makeReviewability
        const previous = yield* Ref.make(Option.none<Map<string, PullRequest>>())
        const previousAssessments = yield* Ref.make(new Map<string, Assessment>())

        /** Jev's take on every open PR: cached per (head commit, title + description), fetched otherwise. */
        const seconds = (start: number) => ((Date.now() - start) / 1000).toFixed(1)

        /** Jev's take on every open PR: cached per (head commit, title + description), fetched otherwise. */
        const assessAll = (prs: ReadonlyArray<PullRequest>) =>
          Effect.gen(function*() {
            const assessments = new Map<string, Assessment>()
            if (Option.isNone(reviewability)) return assessments
            const jev = reviewability.value
            const gh = yield* GitHub

            const stale: Array<{ pr: PullRequest; key: string }> = []
            for (const pr of prs) {
              const key = versionKey(pr.headRefOid, pr.title, pr.body)
              const cached = jev.cached(pr.url, key)
              if (Option.isSome(cached)) assessments.set(pr.url, cached.value)
              else stale.push({ pr, key })
            }
            if (stale.length === 0) {
              yield* Effect.log(`Downloaded 0 diffs (${prs.length} skipped, cached)`)
              return assessments
            }

            // Failures are logged and left uncached, so they're retried next poll.
            let start = Date.now()
            const diffs = (yield* Effect.forEach(stale, ({ pr, key }) =>
              gh.diff(pr.repository.nameWithOwner, pr.number).pipe(
                Effect.map((diff) => Option.some({ pr, key, diff })),
                Effect.catchCause((cause) => Effect.logError(`Diff download failed for ${label(pr)}`, cause).pipe(Effect.as(Option.none())))
              ), { concurrency: 4 })).flatMap(Option.toArray)
            yield* Effect.log(
              `Downloaded ${diffs.length} diff(s) in ${seconds(start)}s (${prs.length - stale.length} skipped, cached)`
            )

            start = Date.now()
            let fresh = 0
            yield* Effect.forEach(diffs, ({ pr, key, diff }) =>
              jev.assess(pr.url, key, {
                title: pr.title,
                description: pr.body,
                isDraft: pr.isDraft,
                filesChanged: pr.changedFiles,
                additions: pr.additions,
                deletions: pr.deletions,
                ...truncateDiff(diff)
              }).pipe(
                Effect.timeout("30 seconds"),
                Effect.tap((a) => Effect.sync(() => (assessments.set(pr.url, a), fresh++))),
                Effect.catchCause((cause) => Effect.logError(`Jev failed for ${label(pr)}`, cause))
              ), { concurrency: 4, discard: true })
            if (fresh > 0) {
              yield* Effect.log(`Jev assessed ${fresh} PR(s) in ${seconds(start)}s; cached in Convex`)
            }
            return assessments
          })

        const OFFLINE = "offline"
        const lastError = yield* Ref.make<string | undefined>(undefined)

        const poll = Effect.gen(function*() {
          yield* Ref.set(lastError, undefined)
          yield* Effect.log("Polling GitHub…")
          const current = yield* fetchOpenPrs(org, tracking)
          const sorted = [...current.values()].sort((a, b) => b.createdAt.localeCompare(a.createdAt))
          // Re-read each poll so edits to githubUsers show up without a restart.
          const { names } = yield* packageConfig
          // Sync right away with the last known Jev results, then again once Jev is done.
          const sync = (assessments: ReadonlyMap<string, Assessment>) =>
            convex.mutation(api.prs.sync, { prs: sorted.map((pr) => toConvexPr(pr, names, assessments.get(pr.url), org)) })
          yield* sync(yield* Ref.get(previousAssessments))
          const assessments = yield* assessAll(sorted)
          yield* sync(assessments)

          const prevAssessments = yield* Ref.getAndSet(previousAssessments, assessments)
          const prev = yield* Ref.getAndSet(previous, Option.some(current))
          if (Option.isNone(prev)) {
            yield* Effect.log(`Found ${current.size} open PRs; synced to Convex`)
            return
          }

          const name = (actor: Actor) => (actor ? names[actor.login] ?? actor.login : "ghost")
          const pr_ = (pr: PullRequest) => `PR ${label(pr)}: ${pr.title.trim()}`
          /** An event message plus the PR reference inside it, so the page can render that part as a link. */
          const ev = (pr: PullRequest, message: string) => ({ message, pr: { url: pr.url, text: pr_(pr) } })

          const added = sorted.filter((pr) => !prev.value.has(pr.url))
          const removed = [...prev.value.values()].filter((pr) => !current.has(pr.url))
          const readyForReview = sorted.filter((pr) => !pr.isDraft && prev.value.get(pr.url)?.isDraft === true)
          const nowReviewable = sorted.filter((pr) => {
            const before = prevAssessments.get(pr.url)
            const after = assessments.get(pr.url)
            return before && after && !isReviewable(before) && isReviewable(after) && !readyForReview.includes(pr)
          })
          // Teammates newly asked to review by name (not just via the team). Your own get extra emphasis.
          const directRequests = sorted.flatMap((pr) => {
            const before = new Set(prev.value.has(pr.url) ? requestedPeople(prev.value.get(pr.url)!) : [])
            return requestedPeople(pr)
              .filter((login) => tracking.includes(login) && !before.has(login))
              .map((login) =>
                login === me
                  ? ev(pr, `🙋 You were asked to review ${name(pr.author)}'s ${pr_(pr)}`)
                  : ev(pr, `🙋 ${name({ login })} was asked to review ${name(pr.author)}'s ${pr_(pr)}`)
              )
          })
          // New approvals / change requests on PRs we already knew about.
          const reviewEvents = sorted.flatMap((pr) => {
            const before = prev.value.get(pr.url)
            if (!before) return []
            const prevState = new Map(before.latestReviews.nodes.map((r) => [r.author?.login, r.state]))
            return pr.latestReviews.nodes
              .filter((r) =>
                (r.state === "APPROVED" || r.state === "CHANGES_REQUESTED") &&
                r.author?.login !== pr.author?.login &&
                prevState.get(r.author?.login) !== r.state
              )
              .map((r) =>
                r.state === "APPROVED"
                  ? ev(pr, `✅ ${name(r.author)} approved ${name(pr.author)}'s ${pr_(pr)}`)
                  : ev(pr, `❌ ${name(r.author)} requested changes to ${name(pr.author)}'s ${pr_(pr)}`)
              )
          })

          const states = yield* fetchStates(removed.map((pr) => pr.id))
          const events = [
            ...readyForReview.map((pr) => ev(pr, `👀 ${name(pr.author)} marked ${pr_(pr)} ready for review`)),
            ...nowReviewable.map((pr) => ev(pr, `🤖 Jev says ${name(pr.author)}'s ${pr_(pr)} is now reviewable`)),
            ...directRequests,
            ...reviewEvents,
            ...added.map((pr) => {
              const a = assessments.get(pr.url)
              const jev = !pr.isDraft && a && isReviewable(a) ? " (Jev: reviewable)" : ""
              return ev(pr, `🆕 ${name(pr.author)} opened ${pr.isDraft ? "draft " : ""}${pr_(pr)}${jev}`)
            }),
            ...removed.map((pr) => {
              const s = states.get(pr.id)
              if (s?.state === "MERGED") {
                return s.mergedBy && s.mergedBy.login !== pr.author?.login
                  ? ev(pr, `🟣 ${name(s.mergedBy)} merged ${name(pr.author)}'s ${pr_(pr)}`)
                  : ev(pr, `🟣 ${name(pr.author)} merged ${pr_(pr)}`)
              }
              if (s?.state === "CLOSED") return ev(pr, `🔴 ${name(pr.author)} closed ${pr_(pr)}`)
              return ev(pr, `↩️ ${name(pr.author)}'s ${pr_(pr)} no longer involves the team`)
            })
          ]
          if (events.length === 0) return

          const lines = events.map((e) => e.message)
          for (const line of lines) yield* Effect.log(line)
          yield* convex.mutation(api.prs.addEvents, { events })
          // One notification per event so they don't run together; cap it so a burst doesn't flood.
          const MAX_NOTIFICATIONS = 6
          for (const line of lines.slice(0, MAX_NOTIFICATIONS)) {
            yield* notify(line.startsWith("🙋 You") ? "Review requested from you" : "Open PRs", line)
          }
          if (lines.length > MAX_NOTIFICATIONS) {
            yield* notify("Open PRs", `…and ${lines.length - MAX_NOTIFICATIONS} more changes (see terminal)`)
          }
        }).pipe(
          // Network blips (sleep, Wi-Fi, DNS) are expected; one line is enough, and the next poll retries.
          // When offline, everything fails the same way: say so once, after the retries, and skip the noise.
          Effect.catchTags({
            GitHubError: (e) => Ref.set(lastError, e.offline ? OFFLINE : e.message),
            ConvexError: (e) => Ref.set(lastError, e.offline ? OFFLINE : e.message)
          }),
          Effect.catchCause((cause) => Ref.set(lastError, "Poll failed (see poller log)").pipe(Effect.andThen(Effect.logError("Poll failed", cause)))),
          Effect.andThen(Effect.gen(function*() {
            const next = new Date(Date.now() + interval * 1000)
            const at = next.toLocaleTimeString()
            const error = yield* Ref.get(lastError)
            if (error === OFFLINE) {
              yield* Effect.logWarning(`Device is offline (tried to refetch data ${GITHUB_ATTEMPTS} times). Next poll at ${at}`)
              return
            }
            const { names } = yield* packageConfig
            yield* convex.mutation(api.prs.setStatus, {
              tracking: tracking.map((login) => toPerson(names, { login })),
              me: toPerson(names, { login: me }),
              teams: teams.map((slug) => teamRef(org, slug.split("/").at(-1)!)),
              lastPollAt: new Date().toISOString(),
              nextPollAt: next.toISOString(),
              ...(error ? { error } : {})
            }).pipe(Effect.catchTag("ConvexError", (e) => Effect.logWarning(e.message)))
            if (error) yield* Effect.logWarning(`Poll failed: ${error}. Next poll at ${at}`)
            else yield* Effect.log(`Next poll at ${at}`)
          }))
        )

        const webhooks = yield* ThreadWebhooks
        const { threadRunWatch } = yield* packageConfig
        yield* Effect.all([
          poll.pipe(Effect.repeat(Schedule.spaced(`${interval} seconds`))),
          promptOnEvents(yield* makePrCommentsSource(me, commentInterval)),
          promptOnEvents(yield* makeThreadRunsSource({ ...threadRunWatch, ignoredThreadIds: [...threadRunWatch.ignoredThreadIds, webhooks.routerThreadId] }, threadRunInterval))
        ], { concurrency: "unbounded", discard: true })
      }).pipe(Effect.scoped, Effect.provide([GitHub.layer(token), Convex.layer, ThreadWebhooks.layer]))
    })
)

exitWhenUninstalled()

/** `.env.local` is read from the tool folder, since the daemon's working directory is not the checkout. */
const toolFolderConfig = ConfigProvider.layerAdd(Effect.gen(function*() {
  const folder = yield* ToolFolder
  return yield* ConfigProvider.fromDotEnv({ path: folder.file(".env.local") })
}))

Command.run(command, { version: "1.0.0" }).pipe(
  Effect.provide(pipe(
    toolFolderConfig,
    Layer.provideMerge(ToolFolder.layer),
    Layer.provideMerge(Layer.mergeAll(
      BunServices.layer,
      FetchHttpClient.layer,
      RateLimiter.layer.pipe(Layer.provide(RateLimiter.layerStoreMemory))
    ))
  )),
  BunRuntime.runMain
)
