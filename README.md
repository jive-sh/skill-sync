# @jive-sh/skill-sync

Keeps the skills you choose identical across every Claude, Codex and Grok skills folder on every machine
you work on.

A daemon finds each agent home on the machine (Claude's `~/.claude` and every `~/.claude-<name>`, Grok's
`~/.grok` and every `~/.grok-<name>` (each a `GROK_HOME`), and Codex's `~/.agents`, counted as soon as
either `~/.agents` or `~/.codex` exists; anything named `*.lock` is
another program's lock and is ignored, as a home and as a file or folder inside a skills folder) and syncs the `skills`
folder in each through a Cloudflare Worker: file index in D1, contents in R2 addressed by hash. `skill-sync login` asks the daemon to sign in and prints a
`skill-sync.jive.sh` page, opening it in your browser when the machine has one. You approve there with your
jive.sh passkey (from any passkey manager, such as Google Password Manager), on that computer or any other,
such as your phone, so a server with no browser signs in the same way. The daemon then collects a per-machine
token from the service with a secret only it holds, never through the CLI or the page. The daemon keeps it in `~/.jive/skill-sync-token.json` and starts syncing, and it
stays signed in through restarts, reboots and upgrades until you run `skill-sync logout` or revoke the
token.

```
skill-sync login     sign this machine in with your passkey; the daemon starts syncing
skill-sync logout    revoke this machine's token and stop syncing
skill-sync list      list the skills that sync, as the server holds them (needs a sign-in)
skill-sync add <skill>  put a skill on the synced list, as ticking it on the dashboard does
skill-sync show <skill> print a synced skill's description and where its copies are on this machine
skill-sync feedback <slug> <file>  hand one feedback item to this machine's skill refinement workflow
skill-sync upgrade   upgrade with the package manager that installed it
skill-sync version   print the installed version
```

Tab completes every command. After `show` it lists the synced skills and after `add` the skills in the
detected folders that `add` would accept and that are not synced yet, both asked of the daemon when Tab is
pressed. Tab never starts the daemon: when none is running, or it does not answer within 3 seconds, Tab shows why
instead. Installing or upgrading turns Tab completion on in your shell; `skill-sync --remove-completion` turns
it off.

Everything else — which folders sync, unticking skills, renaming computers — is on the
dashboard.

## Adding a skill from an agent

An agent that writes a new skill meant for every project runs `skill-sync add <skill>` in the same step,
so nobody has to tick it. `<skill>` is the skill's folder name. Running it again changes nothing. It is
refused, with the reason, unless:

- the skill is in a folder skill-sync detects (above). A skill in a project's own `.claude/skills`,
  `.agents/skills` or `.grok/skills` is specific to that project and never syncs. That is the only sign of
  a project-specific skill skill-sync can read; one written into a home folder but about one project is
  not caught.
- its `SKILL.md` starts with frontmatter whose `name` is the folder name and whose `description` is not
  empty.
- the name is lowercase letters and digits in hyphen-joined words, at most 64 characters.

The skill's files upload from the folders holding it that are ticked on the dashboard; if none is, the
command says so.

The daemon registers itself to start at login when the package is installed. It also keeps skill-sync up
to date: every 5 minutes it asks the package manager that installed it (bun, pnpm, yarn or npm, with that
manager's own registry settings) whether a newer version is published, installs it the same way, and
restarts on it, still signed in. `skill-sync upgrade` does the same at once.

## The dashboard

`https://skill-sync.jive.sh/` shows, live, the latest version published on npm, and three tabs (the address keeps the
one open, `#accounts`, `#computers` or `#refinement`):

- **Accounts**: a table with one row per Claude, Codex and Grok account on the running computers.
  An account its tool can name (Claude's organization, Codex's email) is one row however many computers use
  it. Each limit gets a column with the share used and the time to its reset; then each computer's own use of
  the account over the last 30 days, and when the limits were read. See [Account usage](#account-usage).
- **Skills & computers**: the synced skills, with the shared version of each and where it was last edited; then each
  machine (renameable), whether its daemon is running and which version it runs, and its skills folders, one line
  each with its checkbox, state and counts (synced, not synced, and how many synced skills differ here). Opening a
  folder lists its skills and their files. A daemon older than the published version is marked "update pending"; it
  upgrades itself within 5 minutes.
- **Skill refinement**: each machine's skill refinement workflow (below), drawn by
  [`@jive-sh/workflow-platform`](https://www.npmjs.com/package/@jive-sh/workflow-platform)'s own dashboard: its queue,
  where each run is and every step's tokens, spend and time over the last day, with − / + for its run and agent limits,
  which go to that machine's daemon. An offline machine shows what it last reported; one that runs no workflow says why;
  one whose last report came from skill-sync before 0.8.0, on the platform's older report shape, says to upgrade it.

Every file shows the first 8 characters of its SHA-256, amber when a folder's copy differs from the synced
one. The page reloads itself when a new version of the service is deployed.

The server holds one list of skills to sync. Every enabled folder on every machine pushes and pulls
exactly the skills on that list, and never touches any other skill. A skill's checkbox adds it to the
list or removes it, for every machine at once. A folder's checkbox turns syncing on or off for that
folder; a folder seen for the first time starts off, so nothing is written into a folder until you tick it. Both are stored on the server, so they apply at once
and survive a reinstall.

A folder that lacks a listed skill gets a copy. Deleting a listed skill in any folder deletes it in every
folder and takes it off the list; unticking it instead stops syncing and leaves every copy where it is.

## The latest edit wins

Every file carries the time it was last edited: on a machine, its modification time; on the server, the
edit time of the version it holds. Whenever two copies of a file differ, the one edited later replaces
the other, on the server and in every folder. Nothing is merged and nothing is set aside. A deletion
counts as an edit made when the daemon noticed it.

Edit times come from each machine's clock, so a machine whose clock is far off can win or lose against
edits it should not.

## Account usage

An account is a folder in your home directory: `~/.claude` and each `~/.claude-<name>` for Claude (each a
`CLAUDE_CONFIG_DIR`), `~/.codex` and each `~/.codex-<name>` for Codex (each a `CODEX_HOME`), `~/.grok` and each
`~/.grok-<name>` for Grok (each a `GROK_HOME`). The daemon reads two things about each, and sends them to the
dashboard when they change.

**The account's limits**, which its provider counts across every computer. The daemon asks the tool's own CLI,
at most every five minutes per account. The CLI is signed in to the account and makes the call; skill-sync
reads no credential file, and only the numbers and the account's email leave the machine.

- **Claude**: `claude auth status` (who is signed in) and `claude -p /usage --no-session-persistence` (the
  session, weekly and per-model weekly limits). Neither starts a model turn, and the second saves no session.
  Usage credits spent beyond the plan are not in `/usage`'s output, so they show only when the CLI could not be
  asked (below).
- **Codex**: `codex app-server`, the JSON-RPC interface Codex's editors and desktop app use: `account/read` and
  `account/rateLimits/read`.
- **Grok**: `grok agent stdio`, asked `_x.ai/billing`, the request Grok's own `/usage` screen makes. Grok has no
  command that says who is signed in, so its accounts show as unidentified.

The daemon runs with the service manager's PATH, not your shell's, so it looks for `claude` and `codex` on PATH,
then in the folders installers put them in (`~/.local/bin`, `~/.bun/bin`, npm's and nvm's global folders,
Homebrew's), then, for Codex, inside the ChatGPT and Codex desktop apps and Codex's editor extension (VS Code,
Cursor or Windsurf, locally or on a machine they reach over SSH), which each ship one. When a CLI is not found
or fails, the limits are what the tool last recorded on this machine, and the dashboard's hover on their age
says so and why: for Claude, the plan usage it keeps in the account's `.claude.json`; for Codex, the limits it
recorded with its latest turn in its session files. Those are as old as the tool's last use of the account. An
account using Amazon Bedrock or an API key has no plan limits.

**This machine's use** of the account over the last 30 days, from the files the tool writes:

- **Claude**: Claude Code's own estimate of each session's cost at list price, which it saves in the session's
  file under `projects/` when the session ends, is cleared, resumed or forked, summed over sessions active in
  the period (Claude Code deletes older session files by default). A running session counts as of its last
  save, and your provider's bill can differ from list price. The row says Bedrock when the account's
  `settings.json` sets `CLAUDE_CODE_USE_BEDROCK` or `CLAUDE_CODE_USE_MANTLE` in its `env`, or its sessions used
  Bedrock model IDs.
- **Codex**: the tokens its sessions active in the period used, cached input included, from the running total
  Codex records in its session files.
- **Grok**: what `grok usage <session-id>` reports, summed over sessions active in the period. A session's
  totals include history it inherited by resume or fork, so a fork counts that part twice.

The daemon sends each session's figure with the session's id, and the dashboard counts every session once. A
session found on several computers, because its files were copied or synced between them, counts on the computer
where it was last active, so a session resumed elsewhere moves there with its whole cost. When the computers agree
on that time, as they do for copied files, it counts on the computer that reported it first, which is where it ran.

A limit whose reset time has passed since the reading shows no number, since the new window's use is not known
yet. None of these outputs is a published format: when a tool changes one, the row says "unknown" and why,
rather than showing a wrong number. Daemons before 0.7.0 send usage in a shape the dashboard no longer takes,
so their accounts are not shown until they upgrade themselves.

## Skill refinement

The daemon runs the `autonomous-skill-refinement` skill's workflow: each feedback item an agent hands over becomes a
tested change to the synced skills, installed into this machine's skills folder, which then syncs everywhere. The
skill's `SKILL.md` holds the rules each step follows; the workflow itself is in `src/internal/skill-refinement/`.

- **Handing feedback over:** `skill-sync feedback <slug> <file>`, a few words naming the item and a file holding his
  exact words and what drew them. The daemon adds it to the workflow's intake and the next run takes it.
- **Where it works from:** the copy of the skill in an agent account folder (`~/.claude-alex/skills/…`): the one in
  `SKILL_REFINEMENT_CLAUDE_CONFIG_DIR` when that is set, else the one whose `.local/` already holds the workflow's
  database, else the first Claude account's. Its `.local/` holds the queue, run files and databases; skill-sync never
  syncs a name starting with a dot, so they stay on the machine. The intakes of every copy on the machine are read.
- **Models:** Jev, with the key in `TYPESAFE_API_KEY` or the skill folder's `typesafe-api-key` file, classifies and
  judges; Opus drafts and writes the A/B replies through the `claude` CLI, found as for account usage, on the account
  that holds the copy.
- **Taking over from another runner:** while another live process runs the workflow on the same data (the
  `skill-refinement.service` a machine had before, or a copy started by hand), the daemon waits and checks every
  minute, so stopping that process hands the work over. It reads that from the engine's own runner records.
- **Managed worker:** the daemon asks the sibling Jive daemon for short-lived grants for the configured `jive-sh`
  deployment. Before cutover, a machine without a grant keeps feedback in its local intake. The worker bundles the
  managed workflow with its own runtime, so the local picker uses workflow-platform 0.7 and its existing SQLite files. A confirmed
  managed installation of feedback acknowledged to this machine allows it to drain active local runs and copy the
  pending intake into the managed outbox in one transaction. The original intake files and SQLite history stay on
  the machine.
- **The platform's own workflow beside it:** the daemon also runs workflow-platform's Retention every hour, first 5
  minutes after it starts. It deletes a finished run's step records once they are 7 days old and none of their step's
  newest 10,000 runs, so a machine's refinement history is kept whole until it passes 10,000 runs.
- **When a failed item runs again:** an item whose run ends without an install waits until something it runs on
  changes (its text, a skill, Draft or the judge). A failure of a service outside it changes none of those, so it carries
  a retry time instead: a Claude usage limit at the reset its message states (an hour on when it states none), any other
  failure of Jev or the generative model an hour on. The daemon checks every minute and runs the item again once that
  time passes, once per failure (`src/internal/skill-refinement/workflow/retry.ts`). A run Claude or Jev could not do at
  all (a usage or rate limit, an overload, Jev unreachable, a 408, 429 or 5xx from it, or the model unknown to it) fails
  with the workflow platform's `OutsideServiceUnavailable`, so it is no try toward the platform's block after 10 failed
  tries; any other failure of either is one.
- **Edits made while a run works:** a run takes minutes, and the skill it changes can be edited meanwhile, by hand or
  by another machine's install pulled here. Install applies the winner's exact replacements to the skill's text as it
  is then, so every edit outside the lines the winner replaces is kept, and runs the rule-deletion check again on that
  text. It first waits up to two minutes for this copy to pull an edit the server lists but this copy lacks, and writes
  only if the text is still the one it built on; an edit landing during the write, or another machine's later edit
  replacing it afterwards, makes it install again on the new text, up to three times. When an edit has changed the
  lines the winner replaces, nothing is installed, and the item's next run drafts on the new text. Still open:
  skill-sync keeps the later of two edits to a file, so a `history.md` entry two machines append within one sync cycle
  loses one of them, and two machines can pick the same A/B case number.
- A machine with no copy of the skill, or no `claude` CLI, runs no workflow; the dashboard says which.

## Configuration

`~/.jive/skill-sync.json` holds the endpoint and the machine name, written on first run.
`~/.jive/skill-sync-token.json` holds this machine's token while it is signed in. It is an ordinary file,
so anything that can read your home directory can copy the token; signing out, or the server rejecting the
token, deletes it.

Each token is issued to one machine, and the server records everything sent with it (folders, edits, account
readings) as that machine's. A token copied onto another computer, as when you copy your home folder to a new
one, is refused there: the server answers that the token belongs to the machine it was issued to, and that
computer's daemon stops syncing and reporting, logs which machine the token belongs to, and answers `list`,
`add` and `logout` with the same explanation. Run `skill-sync login` on it to sign it in as itself. Do not run
`skill-sync logout` there: it would revoke the other machine's token. The daemon refuses to, and so does the
server. The CLI reaches the daemon over `~/.jive/skill-sync.sock` (a named pipe on Windows),
which only your user can open.
