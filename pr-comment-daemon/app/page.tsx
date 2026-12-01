"use client"

import { useQuery } from "convex/react"
import type { FunctionReturnType } from "convex/server"
import { useEffect, useState } from "react"
import { api } from "../convex/_generated/api"

type Pr = FunctionReturnType<typeof api.prs.list>[number]
type Person = NonNullable<Pr["author"]>

const REVIEW_ICON: Record<Pr["reviews"][number]["state"], string> = {
  APPROVED: "✅",
  CHANGES_REQUESTED: "❌",
  COMMENTED: "💬",
  DISMISSED: "🚫",
  PENDING: "⏳"
}

/** Re-renders every second so relative times and the countdown stay current. */
function useNow() {
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    const id = setInterval(() => setNow(Date.now()), 1000)
    return () => clearInterval(id)
  }, [])
  return now
}

const ago = (ms: number) => {
  const s = Math.max(0, Math.round(ms / 1000))
  if (s < 60) return `${s}s ago`
  if (s < 3600) return `${Math.round(s / 60)}m ago`
  if (s < 86400) return `${Math.round(s / 3600)}h ago`
  return `${Math.round(s / 86400)}d ago`
}

const countdown = (ms: number) => {
  if (ms <= 0) return "now"
  const s = Math.round(ms / 1000)
  return `in ${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`
}

type Event = FunctionReturnType<typeof api.prs.events>[number]

const dayKey = (t: number) => new Date(t).toLocaleDateString("en-CA") // YYYY-MM-DD in local time

/** "Today · Mon, Oct 19": the date is always shown, with Today / Yesterday as a prefix. */
const dayLabel = (t: number, relative?: string) => {
  const date = new Date(t).toLocaleDateString([], { weekday: "short", month: "short", day: "numeric" })
  return relative ? `${relative} · ${date}` : date
}

/** Newest day first; events within a day stay newest first. */
function eventsByDay(events: Event[], now: number) {
  const today = dayKey(now)
  const yesterday = dayKey(now - 86_400_000)
  const days = new Map<string, Event[]>()
  for (const e of events) {
    const key = dayKey(e._creationTime)
    days.set(key, [...(days.get(key) ?? []), e])
  }
  return [...days].map(([day, items]) => ({
    day,
    items,
    isToday: day === today,
    label: dayLabel(items[0]!._creationTime, day === today ? "Today" : day === yesterday ? "Yesterday" : undefined)
  }))
}

/**
 * Renders the PR reference in an event as a link so it stands apart from the surrounding words.
 * Older events have no `pr`, so they render as plain text.
 */
function EventMessage({ event }: { event: Event }) {
  const link = (url: string, text: string) => (
    <a href={url} target="_blank" rel="noreferrer" className="pr-ref">
      {text}
    </a>
  )
  const { message, pr } = event
  const at = pr ? message.indexOf(pr.text) : -1
  if (pr && at >= 0) {
    return <>{message.slice(0, at)}{link(pr.url, pr.text)}{message.slice(at + pr.text.length)}</>
  }
  return <>{message}</>
}

function PersonLink({ person }: { person: Person | null }) {
  if (!person) return <span className="muted">ghost</span>
  return (
    <a href={person.url} target="_blank" rel="noreferrer">
      {person.name}
    </a>
  )
}

function Reviewable({ pr }: { pr: Pr }) {
  if (!pr.reviewable) return <span className="muted">—</span>
  const { intendedForReview, readyForReview } = pr.reviewable
  // The weaker of the two signals, so ✅ always means both are at least 50%.
  const pct = Math.round(Math.min(intendedForReview, readyForReview) * 100)
  const ok = intendedForReview >= 0.5 && readyForReview >= 0.5
  return (
    <span
      className={ok ? "pill good" : "pill wait"}
      title={`Intended for review ${Math.round(intendedForReview * 100)}% · ready ${Math.round(readyForReview * 100)}%`}
    >
      {ok ? "✅" : "⏸️"} {pct}%
    </span>
  )
}

/** Who a PR asks for review: you (highlighted), teammates and other people by name, and GitHub teams. */
function RequestedFrom({ pr, me, team }: { pr: Pr; me: string | undefined; team: ReadonlySet<string> }) {
  const people = [...(pr.requestedPeople ?? [])].sort((a, b) => Number(b.login === me) - Number(a.login === me))
  const teams = pr.requestedTeams ?? []
  if (people.length === 0 && teams.length === 0) return <span className="muted">—</span>
  return (
    <span className="chips">
      {people.map((p) => (
        <a
          key={p.login}
          href={p.url}
          target="_blank"
          rel="noreferrer"
          className={p.login === me ? "chip you" : team.has(p.login) ? "chip teammate" : "chip other"}
        >
          {p.login === me ? "🙋 You" : p.name}
        </a>
      ))}
      {teams.map((t) => (
        <a key={t.slug} href={t.url} target="_blank" rel="noreferrer" className="chip team">
          👥 {t.slug}
        </a>
      ))}
    </span>
  )
}

function RepoSection({ repo, prs, requested }: {
  repo: string
  prs: Pr[]
  /** Set on the Assigned tab: shows the "Requested from" column. */
  requested?: { me: string | undefined; team: ReadonlySet<string> } | undefined
}) {
  const showAssigned = requested !== undefined
  return (
    <section>
      <h3>
        {repo} <span className="muted">({prs.length})</span>
      </h3>
      <div className="table-wrap">
        <table>
          <thead>
            <tr>
              <th>PR</th>
              <th>Status</th>
              <th>Reviewable</th>
              <th>Author</th>
              {showAssigned && <th>Requested from</th>}
              <th>Reviewed by</th>
              <th>Opened</th>
              <th className="num">Revisions</th>
              <th>Title</th>
            </tr>
          </thead>
          <tbody>
            {prs.map((pr) => (
              <tr key={pr.url} className={pr.isDraft ? "draft" : undefined}>
                <td>
                  <a href={pr.url} target="_blank" rel="noreferrer">
                    #{pr.number}
                  </a>
                </td>
                <td>{pr.isDraft ? <span className="pill">📝 Draft</span> : "Ready"}</td>
                <td>
                  <Reviewable pr={pr} />
                </td>
                <td>
                  <PersonLink person={pr.author} />
                </td>
                {requested && (
                  <td>
                    <RequestedFrom pr={pr} me={requested.me} team={requested.team} />
                  </td>
                )}
                <td>
                  {pr.reviews.length === 0 ? (
                    <span className="muted">—</span>
                  ) : (
                    pr.reviews
                      .filter((r) => r.state !== "PENDING")
                      .map((r, i) => (
                        <span key={r.reviewer.login} className="reviewer">
                          {i > 0 && ", "}
                          {REVIEW_ICON[r.state]} <PersonLink person={r.reviewer} />
                        </span>
                      ))
                  )}
                </td>
                <td className="nowrap">{pr.createdAt.slice(0, 10)}</td>
                <td className="num">{pr.revisions}</td>
                <td className="title">{pr.title}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </section>
  )
}

/** Repos ordered by their newest PR; within a repo, ready PRs first, then drafts, each newest first. */
function groupByRepo(prs: Pr[]) {
  const byRepo = new Map<string, Pr[]>()
  for (const pr of [...prs].sort((a, b) => b.createdAt.localeCompare(a.createdAt))) {
    byRepo.set(pr.repo, [...(byRepo.get(pr.repo) ?? []), pr])
  }
  for (const [repo, list] of byRepo) byRepo.set(repo, [...list.filter((p) => !p.isDraft), ...list.filter((p) => p.isDraft)])
  return [...byRepo]
}

type Tab = "authored" | "assigned"

/** The selected tab lives in the URL hash so reloads and links keep it. */
function useTab(): [Tab, (tab: Tab) => void] {
  const [tab, setTab] = useState<Tab>("authored")
  useEffect(() => {
    const read = () => setTab(window.location.hash === "#assigned" ? "assigned" : "authored")
    read()
    window.addEventListener("hashchange", read)
    return () => window.removeEventListener("hashchange", read)
  }, [])
  return [tab, (next) => { window.location.hash = next }]
}

export default function Page() {
  const allPrs = useQuery(api.prs.list)
  const status = useQuery(api.prs.status)
  const events = useQuery(api.prs.events)
  const now = useNow()
  const [tab, setTab] = useTab()

  if (allPrs === undefined) return <main className="loading">Loading…</main>

  const team = new Set(status?.tracking.map((p) => p.login) ?? [])
  const me = status?.me?.login
  const teamSlugs = new Set(status?.teams?.map((t) => t.slug) ?? [])
  const authored = allPrs.filter((pr) => pr.author && team.has(pr.author.login))

  // Each assigned PR goes in the most specific section that applies: you > a teammate by name > the team.
  const askedOfMe: Pr[] = [], askedOfTeammate: Pr[] = [], askedOfTeam: Pr[] = []
  for (const pr of allPrs) {
    const people = (pr.requestedPeople ?? []).map((p) => p.login)
    if (me && people.includes(me)) askedOfMe.push(pr)
    else if (people.some((l) => team.has(l))) askedOfTeammate.push(pr)
    else if ((pr.requestedTeams ?? []).some((t) => teamSlugs.has(t.slug))) askedOfTeam.push(pr)
  }
  const assignedCount = askedOfMe.length + askedOfTeammate.length + askedOfTeam.length
  const requested = { me, team }
  const assignedSections = [
    { key: "me", title: "🙋 Asked of you", prs: askedOfMe, empty: "Nobody has asked you to review by name." },
    { key: "teammate", title: "Asked of a teammate by name", prs: askedOfTeammate, empty: "None." },
    { key: "team", title: `Asked of the team${status?.teams?.length ? ` (${status.teams.map((t) => t.slug).join(", ")})` : ""}`, prs: askedOfTeam, empty: "None." }
  ]

  return (
    <main>
      <header>
        <h1>Open PRs</h1>
        <p className="muted">
          {allPrs.length} open
          {status && (
            <>
              {" · "}polled {ago(now - Date.parse(status.lastPollAt))}
              {" · "}next poll {countdown(Date.parse(status.nextPollAt) - now)}
            </>
          )}
        </p>
        {status && (
          <p className="tracking">
            Tracking{" "}
            {status.tracking.map((p, i) => (
              <span key={p.login}>
                {i > 0 && ", "}
                <PersonLink person={p} />
              </span>
            ))}
          </p>
        )}
        {status?.error && <p className="error">Last poll failed: {status.error}</p>}
      </header>

      <nav className="tabs" role="tablist">
        <button role="tab" aria-selected={tab === "authored"} onClick={() => setTab("authored")}>
          Authored by team <span className="count">{authored.length}</span>
        </button>
        <button role="tab" aria-selected={tab === "assigned"} onClick={() => setTab("assigned")}>
          Assigned to team <span className="count">{assignedCount}</span>
          {askedOfMe.length > 0 && <span className="count you">{askedOfMe.length} for you</span>}
        </button>
      </nav>

      <div className="layout">
        <div className="repos">
          {tab === "authored" ? (
            <>
              {groupByRepo(authored).map(([repo, list]) => <RepoSection key={repo} repo={repo} prs={list} />)}
              {authored.length === 0 && <p className="muted">No open PRs here yet. Is the poller running?</p>}
            </>
          ) : (
            assignedSections.map((section) => (
              <div key={section.key} className={section.key === "me" ? "assigned-group mine" : "assigned-group"}>
                <h2>
                  {section.title} <span className="count">{section.prs.length}</span>
                </h2>
                {section.prs.length === 0 ? (
                  <p className="muted">{section.empty}</p>
                ) : (
                  groupByRepo(section.prs).map(([repo, list]) => (
                    <RepoSection key={repo} repo={repo} prs={list} requested={requested} />
                  ))
                )}
              </div>
            ))
          )}
        </div>
        <aside>
          <h2>Activity</h2>
          {events === undefined || events.length === 0 ? (
            <p className="muted">No changes yet.</p>
          ) : (
            eventsByDay(events, now).map(({ day, label, items, isToday }) => (
              // Today starts open; earlier days start collapsed and can be expanded.
              <details key={day} className="day" open={isToday || undefined}>
                <summary>
                  {label} <span className="count">{items.length}</span>
                </summary>
                <ul>
                  {items.map((e) => (
                    <li key={e._id}>
                      <span className="muted when">
                        {isToday ? ago(now - e._creationTime) : new Date(e._creationTime).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })}
                      </span>
                      <EventMessage event={e} />
                    </li>
                  ))}
                </ul>
              </details>
            ))
          )}
        </aside>
      </div>
    </main>
  )
}
