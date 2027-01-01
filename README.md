# @jive-sh/skill-sync

Keeps the skills you choose identical across every Claude, Codex, Grok and Antigravity skills folder on every
machine you work on, and points Codex at them in its global instructions.

A daemon finds each agent home on the machine (Claude's `~/.claude` and every `~/.claude-<name>`, Grok's
`~/.grok` and every `~/.grok-<name>` (each a `GROK_HOME`), Codex's `~/.agents`, counted as soon as
either `~/.agents` or `~/.codex` exists, and Antigravity's `~/.gemini/config`, counted as soon as `~/.gemini`
exists; anything named `*.lock` is
another program's lock and is ignored, as a home and as a file or folder inside a skills folder) and syncs the `skills`
folder in each through one GitHub repository, with git, while the service names one ([Syncing through the skills repository](#syncing-through-the-skills-repository)); otherwise through the service, a Cloudflare Worker: file index in D1, contents in R2 addressed by hash. `skill-sync login` asks the daemon to sign in and prints a
`skill-sync.jive.sh` page, opening it in your browser when the machine has one. You approve there with your
jive.sh passkey (from any passkey manager, such as Google Password Manager), on that computer or any other,
such as your phone, so a server with no browser signs in the same way. The daemon then collects a per-machine
token from the service with a secret only it holds, never through the CLI or the page. The daemon keeps it in `~/.jive/skill-sync-token.json` and starts syncing, and it
stays signed in through restarts, reboots and upgrades until you run `skill-sync logout` or revoke the
token.

```
skill-sync login     sign this machine in with your passkey; the daemon starts syncing (--id <id>, required the first time, names it)
skill-sync logout    revoke this machine's token and stop syncing
skill-sync google-login --account <email> --client-file <path>  sign the Docs watch in separately on this computer
skill-sync list      list the skills that sync, as the skills repository (or the server) holds them (needs a sign-in)
skill-sync add <skill>  put a skill on the synced list: commit it to the skills repository (or tick it, as the dashboard does)
skill-sync show <skill> print a synced skill's description and where its copies are on this machine
skill-sync feedback <slug> <file>  hand one feedback item to this machine's skill refinement workflow
skill-sync retract <item>          retract one feedback item handed over by mistake, by the id feedback printed
skill-sync watch harness <name>        choose the harness that answers new conversations everywhere this machine watches
skill-sync watch pr <owner/repo> <author>  watch new and open pull requests by that author
skill-sync unwatch pr <owner/repo> <author>  stop watching that repository and author pair
skill-sync unwatch doc <document-id>        stop watching the entire Google Doc
skill-sync watch page <page-link>            watch a Confluence page's comments, a draft included
skill-sync unwatch page <page-link>          stop watching that Confluence page (or give its ID to stop on every site)
skill-sync watch channel <channel-link>      watch a Discord channel for messages that mention this machine's bot
skill-sync unwatch channel <channel-link>    stop watching that Discord channel (its link or its ID)
skill-sync watch slack <channel-link>        watch a Slack channel for messages that mention the bot, in its threads too
skill-sync unwatch slack <channel-link>      stop watching that Slack channel (its link or its ID)
skill-sync watch figma <file-link>           watch a Figma file's comments
skill-sync unwatch figma <file-link>         stop watching that Figma file
skill-sync figma-login                       sign the Figma watch in on this computer with one link, approved in any browser
skill-sync watching  list what this machine watches for comments, and when each was last read (--json for the same as JSON)
skill-sync reply <comment> <file>  post a text or illustrated reply once in the original conversation
skill-sync flag show                   print the comment watch's flag rules: on or off, and each variant's share
skill-sync flag on|off <flag>          turn a switchable flag on or off (dispatch is always on)
skill-sync flag split <flag> <variant>=<percent>…  give a flag's variants new shares, adding up to 100
skill-sync upgrade   upgrade with the package manager that installed it
skill-sync version   print the installed version
```

Tab completes every command. After `show` it lists the synced skills and after `add` the skills in the
detected folders that `add` would accept and that are not synced yet, both asked of the daemon when Tab is
pressed. Tab never starts the daemon: when none is running, or it does not answer within 3 seconds, Tab shows why
instead. Installing or upgrading turns Tab completion on in your shell; `skill-sync --remove-completion` turns
it off.

Everything else — which folders sync, unticking skills, changing a computer's ID — is on the
dashboard.

## Machines, keys and IDs

Each machine has a key and an ID:

- **Key**: the computer's Jive machine key, which [jive-daemon](https://github.com/jive-sh/jive) keeps in the Secure
  Enclave on a Mac, in a TPM on Linux, and otherwise in a file only your user can read. The private half never leaves
  jive-daemon. The skill-sync daemon asks jive-daemon for the public half and for signatures over its socket,
  `~/.jive/jive-daemon.sock`, and jive-daemon signs only for the installed skill-sync daemon. The public half is the
  machine's permanent identity: the service stores everything about a machine (its folders, edits, account
  readings, workflow access) under it. People never see it.
- **ID**: the machine's only name, such as `panda`: lowercase letters and digits in words joined by single hyphens,
  at most 63 characters. The service maps each key to one ID, and no two machines share an ID. You change it on the
  dashboard; a taken or invalid ID is refused there with the reason. Because nothing is stored under the ID, a rename
  changes nothing else. The dashboard, the refinement tab and the workflow platform's "run by" label all show the ID.
  A connected daemon hears of a rename at once, and skill refinement's next turn runs under the new ID.

The skill-sync daemon needs jive-daemon 0.42.0 or later. When jive-daemon is not running, or is too old to answer, the
daemon does not sign in and logs that you should run `jive upgrade`, which installs and starts the current jive-daemon.
Managed skill-refinement workers reach the organization server only through the local `jive-daemon`
(`ProxyOrganizationWorkerFunction`, `ProxyOrganizationWorkerHttp` and, from jive 0.48.0, `AwaitOrganizationWorkerQuery` over
`~/.jive/jive-daemon.sock`), so `skill-sync`
never requests or holds a worker token or session credential.

**Signing in.** The first `skill-sync login` on a computer needs `--id <id>`. Without one, or with an invalid ID or one
another machine has, the sign-in is refused with the reason. A machine the service already knows keeps its ID, and a
sign-in that sends `--id` is refused with a message to rename the computer on the dashboard instead. The sign-in
gives the daemon a device token, kept in `~/.jive/skill-sync-token.json`, which can do one thing: start a session.

**Sessions.** Each time the daemon starts, it asks the service for a one-time challenge with its device token, has
jive-daemon sign it with the machine key, and sends back the signature. The service checks the signature against the
key the device token was issued to and answers with a session token, which the daemon keeps only in memory and sends
on every other request. A new session ends the device token's earlier one, and a daemon whose session ended starts
another. A copied token file is therefore useless without the computer's key.

A workflow's ID is `<machine ID>.<workflow>`, such as `panda.pr-watch`: the machine's ID, a dot, then the
workflow's name in lowercase words joined by hyphens. That is the ID the dashboard, the commands of a Slack harness, the
MCP tools and the MCP client permissions show and take. The service turns the machine ID into the machine's key, stores `(key, workflow)`, and
sends each request over that key's connection, so a rename never moves access to another machine.

**Upgrading from 0.32 or 0.33.** Those versions made their own Ed25519 key in `~/.jive/skill-sync-machine-key.pem`.

- The service refuses a daemon older than 0.34.0 with HTTP 426 and `run skill-sync upgrade`. Daemons upgrade
  themselves within 5 minutes.
- On its first session, an upgraded daemon signs the challenge with both keys. The service moves the machine, with
  everything stored under it, from the old key to the Jive machine key, and the daemon then deletes the `.pem` file.
  Nothing makes that file any more.
- A machine that never had an ID of its own (its ID was made up as `machine-<n>` when keys arrived) shows "No ID" on
  the dashboard, and its sessions are refused until you run `skill-sync login --id <id>` on it or give it an ID on the
  dashboard.
- A daemon whose `~/.jive/skill-sync.jsonc` still has `"machine"`, or that cannot use the file for any other reason,
  does not sync or sign in. It logs what to fix (`… still has "machine": "<name>" … delete the "machine" line from
  <file>`), answers every `skill-sync` command with that message, and keeps upgrading itself, so a newer release can
  still reach it. It checks the file every 10 seconds and starts once the file is fixed.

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
command says so. Through the skills repository, `add` commits the skill's files from a ticked folder holding it (else
the first folder holding it) and pushes, and every machine then pulls it.

The daemon registers itself to start at login when the package is installed. It also keeps skill-sync up
to date: every 5 minutes it asks the package manager that installed it (bun, pnpm, yarn or npm, with that
manager's own registry settings) whether a newer version is published, installs it the same way, and
restarts on it, still signed in. `skill-sync upgrade` does the same at once.

## The dashboard

`https://skill-sync.jive.sh/` shows the latest version published on npm. The address keeps the current tab open
with `#accounts`, `#computers`, `#refinement` or `#workflows`.

- **Accounts**: a table with one row per Claude, Codex and Grok account on the running computers.
  An account its tool can name (Claude's organization, Codex's email) is one row however many computers use
  it. Each limit gets a column with the share used and the time to its reset; then each computer's own use of
  the account over the last 30 days, and when the limits were read. See [Account usage](#account-usage).
- **Skills & computers**: the synced skills, with the shared version of each and where it was last edited; then each
  machine by its ID (which you can change), whether its daemon is running and which version it runs, and its skills folders, one line
  each with its checkbox, state and counts (synced, not synced, and how many synced skills differ here). Opening a
  folder lists its skills and their files. A daemon older than the published version is marked "update pending"; it
  upgrades itself within 5 minutes.
  If a folder stops syncing, its row says when syncing will resume automatically or what you need to fix.
  If the cause is unknown, the daemon keeps trying. Older daemons show “needs attention” for every failure.
- **Skill refinement**: each machine's skill refinement workflow (below), drawn by
  [`@jive-sh/workflow-platform`](https://www.npmjs.com/package/@jive-sh/workflow-platform)'s own dashboard: its queue,
  where each run is and every step's tokens, spend and time over the last day, with − / + for its run and agent limits,
  which go to that machine's daemon. An offline machine shows what it last reported; one that runs no workflow says why;
  one whose last report came from skill-sync before 0.8.0, on the platform's older report shape, says to upgrade it.
- **Workflows** shows what starts each workflow, where its branches lead and which actions its steps can take.
  Open a workflow to request its activity from that computer. The daemon reads its local SQLite records and sends
  the diagram, counts, timing and opaque task numbers. Task text, account paths and model prompts stay on the
  computer. Viewing a workflow here grants no access through MCP.

### Reading workflow activity

Running and queued tasks describe the moment the daemon read them. A long queue can show fewer rows than its
total so the response fits in 64 KiB. Finished counts, averages and percentiles use runs that finished the
workflow in the selected hour, day or week, including work that started earlier. Each run contributes one measurement per step or
queue it visited. Retries stay in the same measurement. Workflow duration starts at queue entry when recorded.
A step's duration starts at its first attempt. Missing measurements remain unknown.

The daemon reports queue wait only where it knows when a task entered the queue. When several triggers lead
to the same step, the local records can show how many tasks reached the step without identifying the trigger.
Each incoming queue carries the trigger or outcome name. Comment watch groups independently scheduled workflows,
so it has no run duration of its own.

Skill refinement shows each step's model preferences in order. The active choice is the
first available connector for new work. A run keeps the model it used even if availability changes later.
A window shows the percentage of the connector's allowance left. Zero means exhausted. An unknown reading
stays unknown, and connectors without quota support have no windows. Token counts and list prices do not
establish a billed amount or a share of a subscription period, so the daemon leaves those costs unavailable.

Every file shows the first 8 characters of its SHA-256, amber when a folder's copy differs from the synced
one. The page reloads itself when a new version of the service is deployed.

The server holds one list of skills to sync. Every enabled folder on every machine pushes and pulls
exactly the skills on that list, and never touches any other skill. A skill's checkbox adds it to the
list or removes it, for every machine at once. A folder's checkbox turns syncing on or off for that
folder; a folder seen for the first time starts off, so nothing is written into a folder until you tick it. Both are stored on the server, so they apply at once
and survive a reinstall.

A folder that lacks a listed skill gets a copy. Deleting a listed skill in any folder deletes it in every
folder and takes it off the list; unticking it instead stops syncing and leaves every copy where it is.

## Let a Slack agent use the workflows

An agent in Slack, such as Claude Tag, can read the workflows on this computer and start them by posting commands. Its
channel must be one of the [Slack harnesses](#comment-watch) in `~/.jive/skill-sync.jsonc`. It needs no MCP connector.

Each message holds one command, with the command alone on its first line. A code block works too.

```
workflows_list
workflows_describe <workflow ID>
workflows_list_tasks <workflow ID> [how many, from 1 to 100]
workflows_get_task <workflow ID> <task ID>
workflows_submit_event <workflow ID> <event> <request ID>
{"field": "value"}
```

`workflows_list` gives the workflow IDs, and `workflows_describe` gives a workflow's events and the fields each takes. The
JSON under `workflows_submit_event` holds those fields and can span several lines. The agent chooses a request ID for each
submission. Posting the command again with the same request ID and fields, in the same thread, starts nothing twice.

The daemon reads the channel every 5 seconds. It runs one command at a time, for at most 5 minutes each, and posts the
result in the same thread with a mention of the agent. The result starts with the command's name and `succeeded`, `failed`
or `was not run`. Every request the daemon posts to the agent lists the commands, so the agent needs no other setup.

- **Who can post a command:** only the harness's `botUser`, and only in the harness's `channel`. Anything else posted
  there is ignored. No approval is asked, so everyone who can direct that agent in that channel can start this computer's
  workflows. Choose the channel's members with that in mind.
- **Give each computer a channel of its own.** Every computer whose settings name a channel answers each command posted
  there. A computer refuses a workflow ID that starts with another computer's ID.
- **What is not read:** messages from before the daemon first read the channel, threads that start before the channel's
  100 newest messages (the harness's `threadTs` is always read), and a message edited into a command more than a
  minute after it was posted.
- **Long results:** where a result is longer than a Slack message can hold, the answer says so instead.

The bot and user need the access that [Connecting Slack](#comment-watch) lists. The daemon keeps its records of the
commands in `~/.jive/harness-commands/`.

## Connect a workflow client over MCP

An agent outside a Slack harness's channel can use the Model Context Protocol (MCP) to inspect tasks and
send events to workflows on a computer running skill-sync. The service forwards each request over
that daemon’s existing connection. You can leave inbound ports closed.

1. Run `skill-sync login` on the computer that runs the workflow. Sign in to the dashboard and open
   [MCP clients](https://skill-sync.jive.sh/mcp-clients). Name the client and select the workflows
   it needs. Only online computers advertise workflows. Each ID is `<machine ID>.<workflow>`.
2. Choose **Read only** to inspect tasks, or **Read and submit directly** for trusted automation. It submits events
   without your approval.
3. Select **Create token**. The dashboard shows the token once. Save it in the client’s credential
   manager. Keep it out of Slack, URLs, logs and the machine’s settings file.
4. Use Streamable HTTP at `https://skill-sync.jive.sh/mcp`. Set the `Authorization` header to
   `Bearer <token>`, replacing `<token>` with the saved value.
5. Call `workflows_list`. Pass the exact ID it returns, such as `panda.pr-watch`, as `workflow` to
   `workflows_describe` for the events and their input schemas. Use `workflows_list_tasks` to find a
   task and `workflows_get_task` with its `task` ID to check its status.

Clients that can submit call `workflows_submit_event` with `workflow`, `event`, `fields` and a
stable `requestId`. The daemon binds each request ID to the first inputs it came with and refuses it with others.

Send `scan` to **Find comments** with empty
fields (`{}`) to check all configured sources. Send `feedback` to **Skill refinement** with `slug` and `text` to queue
feedback. The usual pause settings and limits still apply.

If a call times out, the event may have arrived. Retry with the same client, request ID and
inputs. A missing or ambiguous connection prevents routing. The service never selects a different
computer. Use **Revoke** on the dashboard to disable a token. After signing a computer out and back
in, issue a new token for that computer.

## Codex's global instructions

Codex lists each skill's name, description and path in its context, but nothing there tells it to load a skill at the
start of a session, the way an account's own `CLAUDE.md` does for Claude. So while `~/.agents/skills` syncs, the
daemon keeps a block of pointers in every Codex account's global instruction file, `AGENTS.md` in its `CODEX_HOME`
(`~/.codex`, `~/.codex-<name>`), which Codex reads at the start of every session
([Codex's docs](https://learn.chatgpt.com/docs/agent-configuration/agents-md)). The block names each synced skill
that is on disk and where its `SKILL.md` is, and says to read one whenever its description says to. It holds no rule:
what a skill requires is in the skill, and when to load it is in its description.

The block sits between two marker lines, and the daemon rewrites only what is between them, after every sync, so text
you add to the file outside it stays. Unticking the folder takes the block out, and deletes a file that held nothing
else. Codex reads `AGENTS.override.md` instead while that file is not empty, so the daemon logs it when one is there.
skill-sync never writes a Claude account's `CLAUDE.md`.

## Antigravity's skills folder

Antigravity's App, CLI and IDE all read a user's skills from `~/.gemini/config/skills`, one folder per skill with its
`SKILL.md` ([Antigravity's docs](https://antigravity.google/docs/skills), "Where skills live"), so that is the folder
skill-sync offers for Antigravity once `~/.gemini` exists. The App and the CLI also read `~/.agents/skills`, but the
standalone IDE does not, and a session on a host reached over SSH loads skills from that host's `~/.gemini`
([Antigravity's docs](https://antigravity.google/docs/ssh)). A skill in both folders loads once, from
`~/.gemini/config/skills` ([Antigravity's docs](https://antigravity.google/docs/customization-discovery), "Which
customization wins"). Antigravity reads every skill's description on every turn, so skill-sync writes no instruction
file and no `skills.json` for it, and it reads no Antigravity account or usage. Gemini CLI keeps its data in `~/.gemini`
too, so a machine with only Gemini CLI is offered the folder as well; like every folder seen for the first time, it syncs
only once ticked.

## The latest edit wins

Every file carries the time it was last edited: on a machine, its modification time; on the server, the
edit time of the version it holds. Whenever two copies of a file differ, the one edited later replaces
the other, on the server and in every folder. Nothing is merged and nothing is set aside. A deletion
counts as an edit made when the daemon noticed it.

Edit times come from each machine's clock, so a machine whose clock is far off can win or lose against
edits it should not.

Through the skills repository the rule is the same, with two differences. A file's edit time there is the author date
of the last commit that touched it, which git keeps to the second, so times compare to the second and a tie keeps the
repository's version. And the losing edit is set aside after all: it is committed, then the winning version is committed
back over it, so it stays in the repository's history.

## When a folder syncs

The daemon syncs every ticked folder a second after a file the sync uploads changes in one of them, when the service
says another machine changed something (or, through the skills repository, that its latest commit moved), and every 5 minutes (every 30 seconds while its connection to the service is
down). A change to a path the sync never uploads (a name starting with a dot, such as skill refinement's `.local/`, a
`*.lock`, or Claude's own `synced/` folder) starts no sync.

When the service refuses a request for its load or its own fault (HTTP 429 or 5xx, such as Cloudflare's daily limits on
the service's free plan, which reset at 00:00 UTC), the daemon sends nothing more to it, and its managed skill
refinement worker takes no step (Managed worker failures in the log, below), for 30 seconds, then twice as long
after each further refusal in a row, up to 30 minutes, or longer when the answer's `Retry-After` asks. The first answer
that is not such a refusal ends the wait, and the daemon syncs once when a wait ends. Signing out still revokes the
token during a wait. A daemon that restarts during such a refusal keeps its sign-in and cannot start a session until the
service answers. While no session runs, `skill-sync list` and `skill-sync add` answer that the machine is still signed
in, with the service's reason and the time of the next try, and never say to run `skill-sync login`. The log gets one line per refused request, naming the route, the status, the reason the answer
gives (at most 300 characters, never the whole page) and how long the next request waits:

```
/Users/alex/.agents/skills: sync failed: GET /files?since=5427: HTTP 429 (This website has been temporarily rate limited | skill-sync.jive.sh | Cloudflare); refusal 1 in a row, so the next request to the service waits 30 s, until 2026-12-25T16:24:30.000Z
```

## Syncing through the skills repository

When the service names a GitHub repository (`GET /skills-repository`; it names `ozyman42/skills`), files sync through
it with git and never through the service's file routes or its object storage. The daemon asks before every cycle, so
it moves the moment the service names one, and keeps syncing through the service while it names none. Nothing is
configured on the machine.

The repository's top-level folders holding a `SKILL.md` are the synced skills, as the skill refinement workflow reads
and writes them: a skill the workflow creates there arrives in every folder, and one it deletes is deleted from every
folder. A skill in a folder but not in the repository is that folder's own and is never touched. The dashboard's ticks
on the synced list no longer change what syncs; `skill-sync add` commits a skill instead.

The daemon keeps one clone in `~/.jive/skill-sync-repositories/<owner>/<name>`, outside every skills folder. Each sync of
a folder:

1. The folder's first sync through the repository syncs it through the service one last time, reading every row the
   service holds, so it holds the service's latest copy of every synced file and knows which synced files the service
   holds as deleted, and when. If that fails (the service at its daily limit), the folder stays on the service and tries
   again at its next sync.
2. Fetches, unless the clone already holds the latest commit the service tracks and fetched less than 4 minutes ago, and
   puts the clone on the repository's default branch.
3. Commits each file edited in the folder since it last agreed with the repository, as this machine (the author is the
   machine's ID), with the file's modification time as the author date. A deletion is committed as one made now. When
   the repository's version of the same file is the later edit, it is committed back on top
   ([The latest edit wins](#the-latest-edit-wins)). A folder's first sync has agreed nothing yet, so a file the
   repository holds identically is left as it is, and every other file is settled by the same rule. A file the folder
   lacks because the service holds it as deleted counts as deleted when the service recorded it: a machine still on the
   service that deletes a file while the others move over deletes it from the repository too, unless the repository's
   copy was edited later.
4. Pushes. A push refused because the repository moved goes back to step 2, up to three times.
5. Writes the repository's synced files into the folder and deletes the ones it no longer has. A file edited while
   the sync ran is left for the next sync.
6. Tells the service the commit it fetched or pushed, when the service tracks an older one. The service then tells every
   daemon, and each fetches. A commit nobody reported, such as the workflow's, is found within 5 minutes, since every
   daemon fetches at each 5-minute poll.

The first folder to sync through a repository that holds no skill seeds it: after its last sync through the service,
it commits every skill on the service's synced list. Two machines seeding at once settle as any two edits do.

Git reaches GitHub over SSH through `jive org <organization> ssh`, with the organization the service names, which the
clone names as its `core.sshCommand`. The daemon creates and stores no credential: Jive signs for the organization, so
the machine needs a Jive sign-in that reaches that organization. The daemon's commits are not signed. When a fetch or a
push fails, the sync writes nothing to the folder, keeps every edit in it, and runs again on the next trigger. Each cause
is logged once, when it starts, in plain words followed by the line git printed, and once more when every folder syncs
again; the dashboard shows each failing folder with the same words. While Jive's server fails:

```
Skills are not syncing between your computers since 2027-01-01 00:43:00 UTC: Jive's server is failing, so this computer cannot reach the skills repository on GitHub. Nothing is lost: edits stay on this computer. They sync by themselves once Jive's server is back. Cause: git fetch failed: jive org ozyman42 ssh: jive's daemon could not check your session: Jive's server could not check this machine's session: [Request ID: c819698de83e08a4] Server Error; run the command again
Skills are syncing between your computers again; they had not synced for 2h 14m. Edits made meanwhile have been sent.
```

Jive's server failing or out of reach, and GitHub out of reach, end by themselves. Being signed out of Jive (`jive user
login`), jive-daemon not answering (`jive upgrade`), GitHub refusing the organization's Jive key, and a skills
repository GitHub cannot find each need a person, and the line says what to do.

All folders share one clone. If a folder fails to sync for any of these reasons, the daemon reports the same problem
for the remaining folders and tries the repository again on the next cycle. For other failures, it logs the error once
per folder in the failure's own words and continues with the next folder.

If `skill-sync list` cannot reach the repository, it gives the same explanation and recovery steps as the daemon,
followed by the line Git printed. It omits the start time because the command only checks the repository when you run
it. For an unrecognized failure, it prints Git's reason.

Never committed: `autonomous-skill-refinement/typesafe-api-key`, which holds a credential. It is never listed, committed
or pushed (a push whose commits carry it is refused, whoever made them), and the repository's copy, if one ever appears,
is never written into a folder. Nor are names starting with a dot (every `.local/`), `*.lock` and the top-level names in
`exclude`, the files the service is never sent either. Those files stay each folder's own.

## Account usage

An account is a folder in your home directory: `~/.claude` and each `~/.claude-<name>` for Claude (each a
`CLAUDE_CONFIG_DIR`), `~/.codex` and each `~/.codex-<name>` for Codex (each a `CODEX_HOME`), `~/.grok` and each
`~/.grok-<name>` for Grok (each a `GROK_HOME`). The daemon reads two things about each, and sends them to the
dashboard when they change.

**The account's limits**, which its provider counts across every computer. The daemon asks the tool's own CLI,
at most every five minutes per account, and again as soon as a limit the last reading showed resets. The CLI is signed
in to the account and makes the call; skill-sync reads no credential file, and only the numbers and the account's email
leave the machine. The same reading decides whether an inference subscription may be tried (see Configuration), so the
dashboard and the agent steps never start the CLI twice for one reading.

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

The daemon runs Skill refinement to turn each feedback item into a tested change to the synced skills. The
`autonomous-skill-refinement` skill supplies the rules for changing a skill. Both the local runner and the Jive worker
use the steps, prompts and installation checks from `jive-agentic-workflow-skill-refinement`. The local adapter in
`src/internal/skill-refinement/workflow/skill-refinement.ts` connects those steps to the existing SQLite queue,
run history and files on this machine.

- **Handing feedback over:** `skill-sync feedback <slug> <file>`, a few words naming the item and a file holding his
  exact words and what drew them. The daemon adds it to the workflow's intake and the next run takes it.
- **Retracting feedback handed over by mistake:** `skill-sync retract <item>`, the id `skill-sync feedback` printed.
  Never delete an outbox row or a task by hand: this command is the supported way, and it keeps a record of the
  retraction. What it prints:
  - **Not delivered yet:** the outbox keeps the item, marked retracted with the time and this machine's ID, and never
    sends it. `Retracted <item> before it was delivered…`
  - **Delivered:** the daemon sends the retraction through `jive-daemon`. The organization
    finds the task by the item's id and this machine, so this works when the outbox row is gone. It withdraws the task
    to Skill refinement's `retracted` end (the platform's `tasks.withdraw`), so no step starts for it again.
    `Retracted <item>: the organization withdrew its task <task>…`
  - **In a step that changes nothing in the skills:** the task ends retracted when that step's run ends, and the next
    step never starts. `…it ends retracted when that step's run ends…`
  - **Already retracted:** `<item> was already retracted, at <time>; nothing changed.` Running it again is safe.
  - **Refused**, exit code 1, nothing changed:
    - The item was installed: `…already ended installed, as "<rule>" in <skill>, at <time>`.
    - It is in Skill refinement › Install: `…can't be stopped half way; run the command again once that step ends`.
    - No item has that id from this machine: `No feedback item <item> was handed over from this machine…`.
    - The organization can't be reached, for example while the skill-sync service refuses this machine a session:
      `…the organization can't be reached now (<why>), so nothing was retracted…`. A retraction of an item not yet
      delivered needs no connection and still works.
    - The organization has no retract route yet: `…this organization doesn't offer retraction yet (HTTP 404…)`.
  For `POST /worker/feedback/retract` with `{ "item": "<id>" }`, the organization returns one of these responses.
  200 `{ outcome: "retracted", task }`, `{ outcome: "retractedWhenStepEnds", task, step }` or
  `{ outcome: "alreadyRetracted", task, at }`; 404 `{ outcome: "notFound" }`; 409 `{ outcome: "ended", task, endedAs,
  at, fields }` or `{ outcome: "inStep", task, step }`.
- **Where it works from:** the copy of the skill in an agent account folder (`~/.claude-alex/skills/…`): the one in
  `SKILL_REFINEMENT_CLAUDE_CONFIG_DIR` when that is set, else the one whose `.local/` already holds the workflow's
  database, else the first Claude account's. Its `.local/` holds the queue, run files and databases; skill-sync never
  syncs a name starting with a dot, so they stay on the machine, and writing them starts no sync. The intakes of every copy on the machine are read.
- **Model selection.** Both runners use the model groups in `jive-agentic-workflow-skill-refinement`.
  The writing group lists three Claude accounts using `claude-opus-5-5` followed by one Codex account using
  `gpt-6.2-sol`. The classifier group uses `jev-latest` on TypeSafe, asked through Jive as the person signed in on
  the machine: the `classify` action of the `ozyman42` organization's TypeSafe connector, the only place the key is
  kept (`jive org ozyman42 on classifier.classifier classify`). A machine needs only `jive user login` and a
  jive-daemon that carries connector actions (`jive upgrade`). If Jev is unavailable, the step waits for a retry. The
  managed worker brings no classifier, so it offers the organization none.
  The local runner uses the first eligible writer in the declared order. After an outside failure during an
  A/B comparison, the next eligible writer repeats the entire comparison. Both runners share the reset time
  for a limited account. See [Configuration](#configuration) for account bindings.
- **Taking over from another runner:** while another live process runs the workflow on the same data (the
  `skill-refinement.service` a machine had before, or a copy started by hand), the daemon waits and checks every
  minute, so stopping that process hands the work over. It reads that from the engine's own runner records.
- **Managed worker:** the daemon checks the local Jive session, then sends worker requests to the configured
  organization through `jive-daemon`. If the proxy is unavailable, pending feedback stays on the machine.
  Each claim includes the workflow version pinned in `managed-runtime/package.json` and bundled with the daemon. The server
  assigns work only to a matching worker. If an older server rejects the version field, the worker keeps sending it
  on every retry. Each turn offers the declared resources this device can supply, with public connector names,
  availability and remaining allowances. Starting in 0.45.2, local activity reports and managed offers also
  include recognized plan names and the reset time for each usage window when available. Account paths,
  sign-in details, unrecognized plan codes and API keys stay out of reports and offers. The worker uses
  only the resource, model and connector selected for the claim. A refusal requires a new claim. A machine with
  no matching writer can still deliver feedback and run the managed retry timer.
  The managed worker reads and installs skills through
  the service using this machine’s sign-in. Once the worker confirms installation of an item this machine submitted,
  the daemon can drain active local runs and copy the pending intake into the managed outbox in one transaction.
  The original intake files and SQLite history stay on the machine.
- **Waiting for managed work (0.57.0):** between turns with nothing to do, the managed worker doesn't ask the
  organization every 5 seconds. It waits on the organization's live answer: which of the steps this machine serves could
  hand out a task now. `jive-daemon` holds that live query (`AwaitOrganizationWorkerQuery`) with the session skill-sync
  never sees.
  - It calls `take` once when that answer shows a task. After a step it waits again, and the answer shows at once whether
    another task waits.
  - A take that gives nothing, for a reason the answer doesn't show (no model account free, the spending hold, this
    machine's own limits), is asked again once a minute while the answer stays the same.
  - A feedback item queued on this machine, or a limit changed from the dashboard, ends the wait at once.
  - Each wait lasts 10 minutes at most, so a session that expired is noticed. After sleep, a lost network or a server
    restart, the first answer shows any task that arrived meanwhile.
  - While it waits it renews this machine's model offers every 2 minutes (`workers:reportModels`), so the organization's
    activity view keeps showing them.
  - An idle hour costs 6 live waits and 30 renewals, instead of 720 turns of `budgets` and `take`.
  - With a `jive-daemon` older than 0.48.0, or an organization without the live query, the worker asks every 5 seconds as
    before. It logs why once, and tries waiting live again every 10 minutes.
- **Moving from Skill refinement 0.8.0 to 0.9.1.** Upgrade the service to read both report formats before
  starting a 0.45.2 daemon. Keep a 0.44.0 worker available for 0.8.0 work until the organization has verified
  the pending tasks and their checkpoints. Before changing registration, check that the issuer accepts grouped
  offers and that the new worker has access through the proxy, at least one eligible writer and access to Jev. A successful
  sign-in or an idle turn alone cannot establish readiness. The issuer must authorize the exact model and resource.
  Never retry a rejected grouped claim as an unversioned claim.
- **Moving from Skill refinement 0.9.1 to 0.11.0.** Deploy the organization with 0.11.0 first, then the daemon. Tasks that
  wait go over as they are, but a running step holds the change: pause the workflow until no step runs. Once the
  organization's new code is deployed, a 0.9.1 daemon gets no more steps. A daemon that goes first gets no
  managed work until the organization follows. Local items wait in their queue through the change, and a local run goes on
  in the new daemon, which runs the step it was stopped in again.
- **Upgrading to 0.45.2.** 0.45.2 is the first published release with model groups; 0.45.0 and 0.45.1 were
  never published. Before starting the daemon, verify that the service accepts plan names and reset times in
  activity reports and the organization accepts both fields in model offers. A limit reading at or over 100%
  makes the account unavailable, as in 0.44.0, until the reset it states or, without one, until a fresh reading.
  When no configured entry binds to a declared writer, local drafting stops while admission, history and the
  managed worker keep running: the computer's Skill refinement report carries the reason, and the start-up log
  names each entry left unbound with its provider, account folder name, model and reason.
- **Rolling back.** Keep the service that accepts both report formats. Check the pending task identities and
  checkpoint compatibility before restoring the matching workflow and worker together. Remove the optional
  `resource` and `connector` keys from the subscription settings before restarting a 0.44.0 daemon. Its strict
  settings reader rejects both keys. Keep the local SQLite database, intake, managed outbox and run folders intact.
- **Managed worker failures in the log:** checking the Jive session, delivering feedback and taking a turn of managed
  work each log their failure with its cause: on the first failure, when the reason changes, and once when that
  operation succeeds again, never on every retry. A Convex request ID is no change of reason. A failed connect is retried in 5 seconds; undelivered feedback stays
  queued on the machine and a failed turn is retried, both on the worker's next turn. A cause is jive-daemon's own
  reason (not running, refused, or a release without the request), or the managed deployment's path and HTTP status
  with the `code` and `message` of a JSON error, never the deployment's raw answer, which could hold anything.
  If `jive-daemon` cannot read a worker request, run `jive upgrade` to install and start a compatible version.
  A refusal from the organization's server also names its tag and message, which a production Convex deployment
  sends only in the error's data. While the daemon waits after the Skill Sync service refused a request for its load or
  its fault, the worker asks the organization for no step, since each step reads the synced skills through that service
  and would fail at once: the turn logs, once per wait, `[skill refinement] the managed worker could not take a turn of
  managed work: the Skill Sync service is refusing this machine's requests, so it takes nothing until <time>, when the
  wait after its last refusal ends; …`, and the first turn after the wait logs that it took a turn again. A step the
  worker took before the refusal finishes or fails as it would have. Each turn that takes a step logs one line naming the step, its workflow, its run and
  its feedback item (none for the retry timer's turn), and how the step ended: `it ended <end state>`, `it failed:
  <reason>`, or that neither report reached the organization, which gives the step out again once the run's lease ends.
  A step that installed adds `; it installed task <task>`. For example: `[skill refinement] the managed worker took
  step draft of skillRefinement run <run> for feedback item <item>: it ended drafted`. The reason is the one the worker
  reported, with every address and every token the turn held taken out by the bundled workflow. When a writer (the
  Claude or Codex CLI a step runs) fails, the organization's task records only `the writer failed to write` (`<connector>
  failed to write` for a claim bound to a connector), since the
  CLI's own words can name an account or a folder of this machine; the line adds them, `; the writer failed, in its own
  words, which only this machine's log keeps: <words>`, and they go nowhere else. An idle turn logs nothing.
- **The platform's own workflow beside it:** the daemon also runs workflow-platform's Retention every hour, first 5
  minutes after it starts. It deletes a finished run's step records once they are 7 days old and none of their step's
  newest 10,000 runs, so a machine's refinement history is kept whole until it passes 10,000 runs.
- **Which skills it reads:** only those on the synced list, as the folders last synced it (the skills repository's
  skills, or the list the server sent). A skills folder
  can also hold skills that never sync (a workplace's own); they are never classified into or changed.
- **The action judge's verdicts:** a verdict that is not the JSON asked for (a key left out) goes back to the Opus judge
  once, with what was wrong and every key it needs; one still wrong fails Judge as before, never read as a pass.
- **What a change may do:** Draft reads every synced skill whole (up to 80,000 words; past that, the item's skill and
  the rest by description and section headings) with each skill's example file names. A candidate may edit any synced
  skill, move a rule to its one home in another skill, create a skill (written with `name` and `description`
  frontmatter and put on the synced list through `skill-sync add`'s own path), delete a skill (its folder goes, which
  skill-sync deletes on every machine, and its `history.md` is kept under the changed skill's), write, merge or delete
  example files, and merge an A/B case into another that tests the same behavior (Jev must find them the same, 0.8 or
  more; the merged case is retired, never deleted). `autonomous-skill-refinement` and `agentic-collaboration` are never
  deleted. A candidate that deletes a skill or example file another skill still names never applies. Skill refinement uses
  the candidate checks in `jive-agentic-workflow-skill-refinement`.
- **Which changes install:** Judge ranks each candidate against the current text, case by case. A candidate that passes
  fewer of a case's replies than the current text loses that case, and a candidate that loses any case, or fails the
  item's own case, never installs. Of the rest, the most passes win, and of candidates equal on passes, the one that
  leaves the synced skills shortest. Each winner's outcome says how often chance alone gives a gain that size between
  two texts that pass equally often (Fisher's exact test, one-sided), so a win within noise reads as one. Its outcome
  names every skill it changed, created or deleted, with their words before and after.
- **Rules a candidate deletes:** in Skill refinement, a candidate whose change deletes a sentence no synced skill states
  after it never applies, unless his own words quoted in the item directly contradict it and the replacement keeps the
  rest, or his words ask for everything the sentence requires to go, which deletes it with nothing in its place (Jev,
  0.8 or more). A rule
  the same candidate states in another skill, a new one included, is still stated, so a move applies; a deleted
  skill's every sentence is checked the same way. Its draft
  file records every such sentence whole under `rejected`, with his quote when one contradicts part of it, and the next
  Draft round is given each of them: keep it as it is, or change only the part his words contradict.
- **Which cases a change is tested on:** Choose examples takes the A/B cases owned by the section the item changes and
  by every section, in any skill, that a candidate rewrites, plus the item's own case. Each case file in `agentic-collaboration/evals/cases/` records its owner under `section`:
  its skill, its section's label, who placed it there and how sure. Install records where Classify placed the item. A
  case with no `section`, or whose section is no longer in the skills (an edit removed or renamed it), is placed by Jev
  once: first which skill, each listed by its section headings, then which section of that skill, each by its opening.
  The answer is written into the case file, which syncs, so no machine asks for that case again. Editing a section's
  text never re-places its cases; only removing it or renaming its heading does. Choose examples asks Jev nothing for
  a case that already records a section that still exists, and its step's reason says how many it placed.
- **Cases his newer words contradict:** after Choose examples, Retire cases asks Jev, for each chosen case, whether the
  item's own words directly contradict what the case expects. A case Jev finds contradicted (0.8 or more) is moved, not
  deleted, from `agentic-collaboration/evals/cases/` to `agentic-collaboration/evals/retired/`, with `retired`: the item
  that contradicts it, when, his words and Jev's probability. A retired case is never tested again, and its number is
  never given to a new case.
- **When a failed item runs again:** an item whose run ends without an install waits until something it runs on
  changes (its text, a skill, Draft or the judge, or the workflow's code). An item blocked after 10 failed tries goes
  back to its queue once each time the workflow's code changes, so a release that fixes the step it failed on gives it a
  run. A failure of a service outside it changes none of those, so it carries
  a retry time instead: a usage limit at the reset its message states (an hour on when it states none), any other
  failure of Jev or the generative model an hour on. The daemon checks every minute and runs the item again once that
  time passes, once per failure (`src/internal/skill-refinement/workflow/retry.ts`). An item no writer could take (a usage
  limit, or every writer unavailable) stays held until that time while still no writer is free, even when a skill it
  runs on changes; once a writer is free it runs on the change at once. A run Claude or Jev could not do at
  all (a usage or rate limit, an overload, Claude signed out, the machine signed out of Jive, jive-daemon too old or
  not running, the organization refusing or unreachable, or TypeSafe unable to answer) fails
  with the workflow platform's `OutsideServiceUnavailable`, so it is no try toward the platform's block after 10 failed
  tries; any other failure of either is one. Classify first checks that a writer is available, and fails the same way
  when none is, so an item no writer can draft spends no Jev call.
  A subscription that refuses for billing (Claude's "Credit balance is too low", Codex's "Your workspace is out of
  credits") fails the same way, and the task records at most that its provider refused the request for billing, never
  the provider's words (`src/internal/writer/limit.ts`). Codex's "Quota exceeded" stays a failure of the call: Codex
  gives it for an organization's usage limit too.
- **Edits made while a run works:** a run takes minutes, and the skills it changes can be edited meanwhile, by hand or
  by another machine's install pulled here. Install applies the winner's exact replacements to each skill's text as it
  is then, so every edit outside the lines the winner replaces is kept, and runs the rule-deletion check again on that
  text. It first waits up to two minutes for this copy to pull an edit the server lists but this copy lacks, and writes
  only if every skill it changes still has the text it built on, checked again just before all of them are renamed
  into place together (a new skill is written and added to the synced list first); an edit landing during the write, or another machine's later edit
  replacing it afterwards, makes it install again on the new text, up to three times. When an edit has changed the
  lines the winner replaces, nothing is installed, and the item's next run drafts on the new text. Still open:
  skill-sync keeps the later of two edits to a file, so a `history.md` entry two machines append within one sync cycle
  loses one of them, and two machines can pick the same A/B case number.
- Skill refinement requires a local copy of `autonomous-skill-refinement`. If no configured writer is available,
  the daemon can still accept feedback. The dashboard shows why local drafting stopped.

## Comment watch

[PR Watch](docs/pr-watch.md) is a separate workflow for review requests, intake channels and [opening threads for existing requests](docs/pr-watch.md#open-threads-for-existing-review-requests). The daemon starts each one on its own, and an agent reaches PR Watch as it reaches any workflow, [from Slack](#let-a-slack-agent-use-the-workflows) or [over MCP](#connect-a-workflow-client-over-mcp).

Leave a comment on a pull request, in a Google Doc, on a Confluence page or on a Figma file, or mention the bot in a Discord or Slack channel, and an agent answers it there. On a machine whose settings name
somewhere to watch, the daemon finds each new comment for the agent, shows 👀 on it, hands it to the harness
the settings name, and posts the answer once. A machine whose settings name nothing runs none of this and makes no files for it.

**Talking to it.** You and the agents post from one account, so what a post says is how they are told apart: every agent's
post starts with `🤖:`, and a post that does is never for the agent, whoever wrote it. A Doc reply that is exactly "..." is
an agent's too: another automation on your account posts it to say it saw a comment, so it is never an order, and the
daemon never deletes it.

- **A message is for the agent only where it addresses the agent, the same everywhere:** it tags `@clanker`, or in
  Discord and Slack it mentions this machine's bot. That holds for every message, replies in a conversation the agent is
  already in included: people in a thread talk to each other too, and the agent never answers a message that wasn't
  addressed to it. It holds whoever wrote the message, on a watched pull request (a comment, review or line comment), on a
  watched Doc subtab, on a watched Confluence page (an inline or a footer comment, or a reply in its thread), on a
  watched Figma file (a comment or a reply to one), and in a watched Discord or Slack channel and the bot's threads there. Any capitals and any place in the words count. Not in a
  longer name (`@clankers`, `x@clanker.io`), a quoted line, or code. A message that starts with a command, such as
  `clanker APPROVED`, addresses the agent by itself, with or without the @.
- **In a Doc,** your own comments and replies on a watched subtab need the tag too. Text typed in the Doc itself is not
  read.
- **On a Confluence page,** a post starting with 🤖, with or without the colon, is an agent's: that is how
  `@ozyman42/confluence-review-loop` marks its replies. A resolved inline thread is never answered.
- **On a Figma file,** a comment and its replies are one thread, and the agent answers with a reply to that comment,
  since [Figma takes replies only to a top-level comment](https://developers.figma.com/docs/rest-api/comments-endpoints/#post-comments-endpoint).
  A thread someone resolved in Figma is never answered.
- **In a Discord channel,** a message for the agent starts a conversation: an @mention of the machine's bot, a reply to
  one of its messages that pings it (Discord then lists the bot in the message's mentions), or the tag typed in its words.
  The bot skips its own mention and uses up to the first three words of the opening message to name a new public thread,
  or `Question` if no words remain. The agent answers there. **Comment watch › Post reply › Remove notices** removes
  Discord's announcement from the channel. In that thread, a message is the next comment of the conversation only where it
  addresses the agent the same way; a reply that neither pings the bot nor holds the tag is left alone. A message any bot
  wrote is never for the agent, so no bot, this one included, can set off a reply. The bot splits long answers into messages of
  up to 2,000 characters. It keeps each Markdown link or bare URL together if it fits in one message. Links stay
  clickable without preview cards in every part. A direct reply can ping only the person it answers. The first
  answer in a new thread pings no one.
  For older comments and where the bot may not start threads, the bot uses its existing thread on the message if it has
  one. Otherwise it replies directly to the message. Discord lets a bot read the words of a message that doesn't mention
  it only with its Message Content intent; without it, a tag or a command typed in such a message is not read, and
  `skill-sync watching` says so.
- **In a Slack channel,** mention the bot, or tag `@clanker`, in a new message or in a thread. The bot answers in that
  thread. A follow-up there needs the mention or the tag too; the bot leaves any other message alone. The bot ignores
  earlier messages when the watch starts and ignores bots. Only the author of the request a plan answers can approve it,
  with 👍 or `clanker APPROVED`.
  A follow-up can have its own plan and requester. A typed verdict takes precedence over reactions in the
  same read. Among simultaneous reactions, a person’s 👎 overrides 👍. The thread stays open for follow-ups.
- **Feedback for the skills.** A comment whose words open with the tag in any case (`@clanker`, `@Clanker`, or the bot's
  own mention in Discord and Slack), then exactly one space, `FEEDBACK:` in capitals, exactly one space and the feedback,
  gives feedback explicitly: **Comment watch › Hand over feedback** hands the words after the marker to this machine's
  skill refinement, in code, with no agent judging them. A bare `FEEDBACK: `, any other spacing, or `feedback:` in another
  case is no explicit feedback: in a message that addresses the agent it is an ordinary comment, and in any other message
  it is nothing for the agent. A comment without the
  marker that answers the agent's plan while it waits for a verdict goes to **Find lesson**, an agent step that compares
  the comment with the plan and returns a lesson that would hold for other work too, with names, links and other
  specifics left out, or none; only that lesson is handed over. Each comment is handed over once, whatever is retried:
  its intake item is named by the comment. Neither kind approves anything, and the agent answering the comment is told
  the watch hands its feedback over.
- **A change waits for approval.** The agent posts a proposal beginning with `🤖: **Plan**`. A 👍 approves the plan
  immediately above it, as a reaction on the plan or in a reply that addresses the agent, and so does a reply starting
  `clanker APPROVED`. A 👎 rejects it. No “yes” approves anything, tagged or not: it is an ordinary comment where it
  addresses the agent. On pull requests, Confluence pages and Figma files, only your own reactions on the latest plan count. Google
  Docs requires a reply, `clanker APPROVED`, because the Docs and Drive APIs omit reactions.
  On every source, Comment watch posts “Plan is approved, working on it...” before it sends the approval
  to the agent. This confirms receipt. The agent reports the result separately. A completed change
  has a **Done** reply starting with `- Done in <link>.` and one complete sentence about what changed. The link goes to
  the commit, or for an edit with no commit, such as one in a Google Doc, to the passage or section it changed. Check
  style judges only that sentence as English, so the link and the full stop, colon or comma after it never make it a
  fragment.
- **Two commands work everywhere.** A comment starting `clanker APPROVED` approves the pending plan in its
  conversation, as a 👍 does, and one starting `clanker COMPLETE` settles the discussion.
  The tag matches in any case, with or without its @, and the word must be in capitals, as `clanker FEEDBACK`'s is:
  `clanker complete` is an ordinary comment. A command is for the watch, so no agent is asked to answer a COMPLETE.
- **Anyone settles a discussion at any time**, with a `clanker COMPLETE` or a ✅ (🎉 on GitHub, which has no ✅
  reaction) on the discussion's first post or on the agent's latest Done. No Done has to come first, and a pending
  plan or an unanswered comment doesn't hold it back: your signal always wins. A ✅ counts however and whenever it was
  added, even before the watch first saw the discussion. The rule reads only the discussion's posts and reactions as
  they are now, so every read gives the same answer. The watch never adds a ✅ of its own and accepts a signal from any
  person. **Comment watch › Settle plan** settles each discussion once, however many signals it gets and however often
  a run is retried. On every source it first posts “🤖: Marked as done. Resolving conversation…” in the discussion, once,
  even after a retry or a restart, except where a person resolved it themselves (next point). Then the source settles
  the discussion in its own way:
  - **Discord:** the bot waits at least five seconds after that notice in its own public thread. If the conversation is
    still settled, the bot archives and permanently deletes the thread and its replies, then deletes the channel message
    that started it.
  - **Slack:** the watch waits at least five seconds after the notice, then permanently deletes the thread's replies and
    the message that started it. It leaves the thread open if someone posts, edits or deletes a message there after the
    signal, or takes the signal back. A thread the bot was called into midway belongs to the people in it, so it is only
    marked settled in the watch's records.
  - **GitHub:** a review thread is resolved; a comment in the pull request's own conversation, which GitHub can't
    resolve, is marked settled. The pull request stays open. That conversation is the whole pull request, so a later
    comment there starts a new discussion and gets no fixed reply.
  - **Google Docs:** the original comment is resolved, by a reply that only resolves it, as the editor does.
    `clanker COMPLETE` and the editor's ✓ work there, but no ✅, since Google shows programs no reactions.
  - **Confluence:** an inline comment is resolved; a footer discussion is marked settled, and so is an inline comment
    on an unpublished draft. A ✅ settles nothing yet: the reaction query tells only whether this account reacted,
    and it counts once that query is shown to give how many people did. `clanker COMPLETE` always works.
  - **Linear:** the comment thread is resolved, and the issue stays as it is.
  - **Figma:** the thread is marked settled and stays open in Figma, since
    [Figma's API has no call that resolves a comment](https://developers.figma.com/docs/rest-api/comments-endpoints/).
    A ✅ on the first comment or on the Done counts, as `clanker COMPLETE` does.
  - **Jira:** the ticket's discussion is marked settled, since Jira can't close comments. Only `clanker COMPLETE` works
    there, since [Jira's public API gives no reactions](https://jira.atlassian.com/browse/JRACLOUD-78153).
  - **GitHub Projects:** an issue's discussion is marked settled, and so is a pull request's own conversation. An inline
    review thread is resolved. The signal there is a 🎉, as on any pull request.
- **Resolving a discussion with its place's own button is the same as `clanker COMPLETE`.** That button is the ✓ on a
  Google Docs comment, or Resolve on a Confluence inline comment, a Linear comment thread, a Figma comment or a GitHub
  review thread. It
  settles a discussion that holds a request for the agent or a reply from it, unless another signal settled it first.
  Its work stops as after a COMPLETE: no agent is asked to answer it, and what an agent hands over there is refused. The
  watch posts nothing in it, since a post would open it again: no “Marked as done” notice, no 👀, and no fixed reply to
  a request read with the resolve. If someone opens it again, the watch resolves it again on the next read, without a
  notice, as after a COMPLETE, and a request written after that gets the fixed reply. On Figma, where the watch can't
  resolve a comment, a thread someone opens again stays open and is only marked settled. Slack, Discord and Jira have no
  such button, and neither does the own conversation of a pull request or an issue, so only the signals above settle a
  discussion there. Discord archives an idle thread by itself, so an archived thread is not settled.
- **A settled discussion that is still open is settled again.** Every read says of each thread whether it is closed on
  its service: deleted, resolved, or of a kind nothing can close. While a settled one is open, because someone reopened
  it or a reply did, the watch settles it again on the next read, without posting the notice again. In Slack and Discord
  that deletes whatever was posted in the thread since.
- **A missing permission is said in the discussion, on every source.** The watch posts one notice that names the
  permission and how to grant it, and leaves the discussion open. Grant the permission, then reply `clanker COMPLETE`
  there to try again.
  - **Discord:** Manage Threads and Manage Messages in the watched channel, for the bot.
  - **Slack:** `chat:write` on the user token. To delete other people's messages, that token must also belong to a
    workspace owner or admin.
  - **GitHub:** the Write role in the repository, for the account signed in to `gh`.
  - **Google Docs:** Editor access to the Doc, for the account the machine posts as.
  - **Confluence:** permission to comment in the space, for the account signed in to Chrome.
  - **Linear:** the `write` scope on the access token.
  - **Figma:** none, since the watch resolves no Figma comment.
- **A comment in a settled discussion gets one fixed reply from the watch**: “🤖: This thread is already settled. Start a
  new comment thread for anything new.” No agent is asked to answer it. A discussion counts as settled from the moment
  the watch reads the signal, so a comment read in the same pass as a `clanker COMPLETE` gets this reply too, and so
  does one whose discussion is settled before its agent is told of it. While the thread is open, a comment an agent was
  told of and never answered gets it as well. The watch posts this reply once per comment,
  even after a retry or a restart, with no footer and no style check. It posts it after the discussion is settled. Where
  the reply reopens the thread, as in Docs, the next read has it resolved again. A plan
  approval there gets this reply too: it starts no work and reaches no agent. People talking among themselves,
  reactions and rejections get none. A `clanker FEEDBACK` comment there gets the reply and still reaches skill
  refinement.
- **On a Jira ticket or in a GitHub Projects issue, a new request opens a settled discussion again.** The same holds in a
  project pull request's own conversation. These have no second thread to start. A comment or a plan approval written
  after the last settle signal goes to the agent as usual and gets no fixed reply. Everything asked there
  before is open again too, so a request that was never answered can be answered now. The next `clanker COMPLETE` on Jira,
  or 🎉 on GitHub, settles the discussion again and posts the notice again. On GitHub, take the earlier 🎉 back and
  give it again. A request written before the last settle signal and read after it still gets the fixed reply.
- **Nothing more of an agent's is posted in a settled discussion.** A reply, an update or a missing reply notice that
  was not yet posted when the discussion was settled is refused, and `skill-sync reply` says why. The watch asks the
  agent for no missing reply there.
- **On Discord, anyone in the watched conversation can approve a pending plan or a linked update** with 👍 or a reply
  starting with `clanker APPROVED`. An example, correction or addendum
  beginning with `For [this plan](…),` links to the pending plan. Approval covers that plan and its linked updates in
  order. Multiple approvals start the work only once, even after a restart.
  A new standalone plan replaces the earlier one. A rejection takes precedence over a simultaneous like.
- **Other Discord likes are feedback.** A like on an answer, an acknowledgement, an unlinked example or an older plan
  does not authorize work. The agent acknowledges the specific message and asks for clarification if the intent is
  unclear. Display names do not establish identity. Bot reactions never count.
- **👀** stays on a comment until the agent posts a reply to it, even if the draft fails the style check. It is a reaction on a pull
  request, a Confluence or Figma comment, a Slack message or a Discord message (the bot's own), and the reply "🤖: 👀" in a Doc. A 👀 on a Confluence or Figma comment the watch never queued is
  left alone, since another automation on your account may have put it there. A reply to a later comment takes none off an earlier one. One that never goes
  says no answer came.

**Changing what is watched.** Every watch command adds a source, and the one harness in the settings answers them all
([Choosing who answers](#comment-watch)). Run `skill-sync watch pr <owner/repo> <author>` to follow current and future pull requests
by that author in that repository. Run `skill-sync unwatch pr <owner/repo> <author>` to remove just that pair, or
`skill-sync unwatch doc <document-id>` to remove all watched subtabs of a Doc. Use Tab after either PR subcommand for
watched repositories, and after the repository for its watched authors. Tab after `unwatch doc` offers the IDs of
watched Docs. Run `skill-sync watch page <page-link>` to watch a Confluence page, with its link copied from the
address bar of the page or of its editor. The link names the site,
so pages on another Confluence site are watched the same way.
`skill-sync unwatch page <page-link>` stops watching it, and Tab after `unwatch page` offers the watched pages'
links. Run `skill-sync watch channel <channel-link>` to watch a Discord channel, with the link Copy Link gives
on the channel (or the channel's ID), and `skill-sync unwatch channel <channel-link>` to stop; Tab after `unwatch channel`
offers the watched channels. Run `skill-sync watch figma <file-link>` to watch a Figma file
(**Watching a Figma file**, below, says how to connect Figma) and `skill-sync unwatch figma <file-link>` to stop; Tab after
`unwatch figma` offers the watched files' links. These commands save the change in `~/.jive/skill-sync.jsonc` and reload the comment watch in the running daemon.

**Watching project tickets.** Anyone who can comment on a watched ticket can ask Clanker for a reply.
Jira, Linear and GitHub Projects are three kinds of source, each with its own command.
Whoever can read the harness that answers can read the ticket there, restricted comments included.
Use the provider’s project link.

```sh
skill-sync watch jira 'https://example.atlassian.net/jira/software/projects/APP/boards/2'
skill-sync watch linear 'https://linear.app/example/project/release-abc123def456/overview'
skill-sync watch github-projects 'https://github.com/orgs/example/projects/7'
skill-sync watching
skill-sync unwatch jira 'https://example.atlassian.net/projects/APP'
```

A view or board link selects its whole project. The listing shows the last read or failure.
Tab after `unwatch jira`, `unwatch linear` or `unwatch github-projects` offers
that kind's watched links.

Before 0.35.0 the three shared the kind `project`. An entry that still has it stops the comment watch from loading, and
the error names the entry. In `~/.jive/skill-sync.jsonc`, change its `"kind": "project"` to `"jira"`, `"linear"` or
`"github-projects"`, whichever its link is on, and keep its `link`, `watchId` and `generation`.

- **GitHub Projects** (`github-projects`) takes an issue's comments as one thread. On a pull request, each inline review
  thread is a thread, and the pull request's other comments are one. It uses the existing `gh` login. It needs [project read access](https://docs.github.com/en/issues/planning-and-tracking-with-projects/automating-your-project/using-the-api-to-manage-projects)
  and permission to read and comment on the relevant issues and pull requests. Clanker replies to inline reviews
  [under the first comment](https://docs.github.com/en/rest/pulls/comments#create-a-reply-for-a-review-comment).
  It links the original comment in the main conversation. Draft, archived and inaccessible items are skipped.
- **Jira Cloud** (`jira`) takes a ticket's comments as one thread. In Jira Service Management, internal notes and replies
  to the customer are two threads, so an answer to an internal note never lands where the customer sees it. Comments
  restricted to a role or group are a thread of their own. It uses the same background Chrome session as Confluence on macOS. Elsewhere, supply a local
  [Jira OAuth access token](https://developer.atlassian.com/cloud/jira/platform/oauth-2-3lo-apps/) for the selected site in
  `~/.jive/comment-watch-jira-token`. The account needs access to its profile, project, tickets and comments,
  plus permission to comment. Replies keep the [role or group restriction](https://developer.atlassian.com/cloud/jira/platform/rest/v3/api-group-issue-comments/).
  Service Management also needs permission to [comment on requests](https://developer.atlassian.com/cloud/jira/service-desk/rest/api-group-request/).
  The watch skips comments whose public or internal status is unavailable there, or whose restrictions cannot be reproduced.
- **Linear** (`linear`) takes each top-level comment and its replies as one thread, since Linear resolves them one thread
  at a time. It uses a local [OAuth access token](https://linear.app/developers/oauth-2-0-authentication) with
  `read` and `comments:create` in `~/.jive/comment-watch-linear-token`. To let the watch resolve settled threads, also
  grant it `write`. Replies stay under the issue comment that
  started the thread. The watch answers nothing in resolved threads and skips threads synced to another service.

Keep each token file private to the daemon user (mode `0600`). The local OAuth client must renew the access token
in place before expiry. Keep credentials out of links, settings and synced folders.

Wait for the first successful read, then use `@clanker` in each comment or follow-up. The watch polls membership
and sends the ticket title, description and earlier comments from the same discussion and audience to the harness.
The first read skips earlier requests. For tickets that enter the project, the watch checks the GitHub item’s
creation time or the project change in Jira or Linear issue history. When the service has no record of the move,
the watch starts at the first poll that sees the ticket.
On one daemon, overlapping watches share one comment key. The first watch to queue the comment owns its reply.
The daemon rechecks membership, access and the original discussion before delivery and posting.
Project watches post answers without adding a separate receipt or forwarding comments to skill refinement.

**Watching a Figma file.** Anyone who can comment on a watched Figma file can ask the agent for a reply. Copy the
file's link from the browser's address bar:

```sh
skill-sync watch figma 'https://www.figma.com/design/<file key>/<file name>'
skill-sync watching
skill-sync unwatch figma 'https://www.figma.com/design/<file key>'
```

The settings keep the link as `https://www.figma.com/<kind of file>/<file key>`, and a file is one source by its key, so a
`/file/` and a `/design/` link to it are the same file. A link with more parts after the file's name, such as a
branch's, is refused rather than taken for the file it starts with. What was in the file at its first read is not new.

The watch reads and posts as the Figma account signed in on the machine that watches. To sign in, run this on that
machine:

```sh
skill-sync figma-login
```

It prints one link. Open it in a browser on any device, your phone included, and click **Allow access** in Figma. The
page then names the Figma account the watch uses, and so does the command. The link works once, for 10 minutes, and
only for the computer that printed it. To sign in as another account, run the command again.

The sign-in asks for the [scopes](https://developers.figma.com/docs/rest-api/scopes/) `file_comments:read`,
`file_comments:write`, `file_metadata:read` and `current_user:read`: the watch reads comments and the file's name,
posts replies and 👀, and learns which account it is. Scopes never reach past the account's own access to a file.

The daemon keeps the sign-in in `~/.jive/comment-watch-figma.json`, readable by its owner alone (mode `0600`). Figma's
access tokens last 90 days by default; the daemon renews one a day before it runs out, and at once when Figma refuses
it. Figma's app needs its client secret to give and renew tokens
([Figma's OAuth apps](https://developers.figma.com/docs/rest-api/oauth-apps/)), and only the Skill Sync service holds
it, so both go through the service: it passes Figma's answer back to the daemon that asked and keeps no token. Figma
keeps one access token per app and account, and a renewal ends the last one, so sign one computer in per Figma
account. Where Figma no longer takes the sign-in, `skill-sync watching` says "Figma needs signing in again: run
`skill-sync figma-login` on this computer".

Each read, every 30 seconds, makes two requests: one for the file's name, and one that returns all its comments with
their reactions. On a Starter plan, Figma allows up to 5 comment requests a minute and up to 10 file-name requests a
minute ([rate limits](https://developers.figma.com/docs/rest-api/rate-limits/)), so one watched file uses 2 of the 5
before any reply. A limit that says to wait longer than 30 seconds fails that read, and the next read tries again.

**Connecting Slack.** Each machine watches one Slack workspace. Use an internal app in that workspace.
Anyone who can write in a watched channel can ask the harness’s agents to do work and approve their own requests.
Choose channels and a harness with that access in mind.

1. Open [Slack apps](https://api.slack.com/apps). In **OAuth & Permissions**, grant the bot
   [`chat:write`](https://docs.slack.dev/reference/methods/chat.postMessage/),
   [`reactions:read`](https://docs.slack.dev/reference/methods/reactions.get/),
   [`reactions:write`](https://docs.slack.dev/reference/methods/reactions.add/) and
   [`users:read`](https://docs.slack.dev/reference/methods/users.info/) to identify bots that post or react.
   For image replies, the bot also needs [`files:write`](https://docs.slack.dev/reference/methods/files.getUploadURLExternal/)
   and [`files:read`](https://docs.slack.dev/reference/methods/files.info/).
   For public channels, add `channels:read` and `channels:history` to the bot and `channels:history` to the user.
   For private channels, use `groups:read` and `groups:history` for the bot and `groups:history` for the user.
   The bot reads [channel details](https://docs.slack.dev/reference/methods/conversations.info/) and
   [history](https://docs.slack.dev/reference/methods/conversations.history/). The daemon uses the user token
   for [thread history](https://docs.slack.dev/reference/methods/conversations.replies/). Before reading each
   page, posting or reacting, the daemon checks that the bot still belongs to the same active channel. It checks
   again when looking for a reply after a lost response and when marking a completed plan. Only the bot posts.
   To let the watch delete settled threads, also grant the user `chat:write`. The bot token deletes the bot's own
   messages, and [Slack allows a bot token no others](https://docs.slack.dev/reference/methods/chat.delete). The user
   token deletes everyone else's messages, which Slack allows only for a workspace
   [owner or admin](https://slack.com/help/articles/202395258-Edit-or-delete-messages). Any other user can delete only
   their own. Without this scope the watch still answers, and a settled thread gets the missing permission notice.
2. Install or reinstall the app. Invite the bot to the channel and ensure the user can read it.
   A user token with public history access can read all public channels in that workspace. The watch queries
   only configured channels. It needs no event subscription or public callback.
3. On dashboards with Slack support, open **Skills & computers** and enter the bot token
   (`xoxb-`) and user token (`xoxp-`) together under **Slack bot** for the online machine. Select **Set**.
   The hub forwards the pair to the daemon without storing it. The daemon checks both tokens in memory with
   [`auth.test`](https://docs.slack.dev/reference/methods/auth.test/). Only if Slack identifies a bot and a
   user in the same workspace does the daemon atomically replace `~/.jive/comment-watch-slack-tokens`
   (mode `0600`) and reload the watch. A failed check leaves the old pair and running watch in place.
   The daemon checks channel access separately when it uses the tokens.
   The dashboard shows the bot and workspace ID or a reason the check failed. For local setup, a private JSON
   file at the same path takes the fields `botToken` and `userToken`. Restart the daemon after replacing it
   manually. Keep both tokens out of watch settings, shell arguments and synced folders.
4. Run `skill-sync watch slack C123ABC`, then `skill-sync watching`. A copied Slack channel or
   message link also works.
   The first Slack section block identifies the request and binds the plan to its text. If the
   request or the binding is missing, the bot requires a new plan for approval.
   Before dispatching work, retrying a delivery or accepting a worker report, the daemon checks the original
   workspace, bot, channel and watch. It drops stale items and keeps valid items in the same delivery.
   Use `skill-sync unwatch slack C123ABC` to stop. Tab after `unwatch slack` lists watched channel IDs.
   Each new watch has its own ID. Rewatching starts at the first successful read, even if you removed the last
   channel. The daemon skips messages from the gap and requires a new mention to resume an old thread.

Slack's [rate limits](https://docs.slack.dev/apis/web-api/rate-limits/) apply per workspace and method.
Internal and Marketplace-approved apps get Tier 3 for history and replies (50 or more requests per minute).
Affected unlisted installs get one request per minute and 15 messages per page. This polling watch targets Tier 3.
Each scheduled scan reads every page and thread in each watched Slack channel. A push notification can
trigger an earlier read of a single thread. The adapter spaces requests and respects HTTP 429 `Retry-After`,
so a full scan of a busy channel can take longer than the polling interval.
Slack can omit some [reactor IDs](https://docs.slack.dev/reference/methods/reactions.get/).
The bot withholds reaction approval when it cannot identify the requester’s 👍 or someone behind a 👎.
It retries unresolved account lookups on the next read and ignores confirmed bots.
The requester can still give a typed verdict.

**Setting it up.** To configure Doc watches or set the tag, add `commentWatch` to `~/.jive/skill-sync.jsonc`, beside what is there. The daemon reads it when it starts,
and the watch commands reload it. Check what is active with `skill-sync watching` (below):

```json
{
  "harnesses": {
    "t3": { "kind": "t3", "project": "<a T3 project's id>" }
  },
  "commentWatch": {
    "tag": "clanker",
    "harness": "t3",
    "sources": [
      {
        "kind": "google-doc",
        "document": "<the Doc's id>",
        "tabs": ["<a tab's id>"],
        "googleAccount": "reader@example.com"
      },
      {
        "kind": "github-pull-requests",
        "repositories": ["<owner>/<name>"],
        "authors": ["<a login>"]
      },
      {
        "kind": "confluence",
        "site": "https://transcore.jira.com",
        "pages": ["<a page's id>"]
      },
      {
        "kind": "slack-channel",
        "channel": "C123ABC"
      },
      {
        "kind": "discord-channel",
        "channel": "<a channel's id>"
      }
    ]
  }
}
```

- **`harnesses`** defines each harness once, by a name of your choice, and **`harness`** names the one that answers every
  source (Choosing who answers, below).

- **`tag`** (optional, `clanker`) is the name that tags the agent wherever comments are watched, without its @. In Discord
  and Slack, a mention of the machine's bot tags it too.
- **`document`** and **`tabs`**: open a top-level tab and copy both from its address,
  `https://docs.google.com/document/d/<document>/edit?tab=<tab>`. Each entry names a top-level tab, and every tab underneath
  it, at any depth, is watched, tabs made after the daemon started included: each read works out what is underneath from the
  Doc itself, so a new subtab is watched from the next read, with nothing to add here and no restart. An entry naming a tab
  that is not top-level watches nothing, and `skill-sync watching` says which top-level tab to list instead. Renaming or
  moving a tab changes nothing here.
- **`googleAccount`** names the primary email address used to read and reply to comments. Sign in as described below.
  Each Doc takes exactly one of `googleAccount` and `tokenCommand`. Existing commands such as
  `"tokenCommand": ["gcloud", "auth", "print-access-token"]` still work. The daemon runs the command without a shell
  when it needs an access token and again when Google refuses one. `quotaProject` (optional) is the Google Cloud project
  the Docs API counts the reads against. Removing the last watched Doc keeps its Google sign-in as the machine default
  under `commentWatch.google` unless a default is already configured.
- **`repositories`** and **`authors`**: the open pull requests these people wrote there.
  GitHub is read and answered as `gh` is signed in (`gh auth token`).
- **`site`** and **`pages`**: a Confluence site's address, with no path (`https://transcore.jira.com` is DAT's), and each
  watched page's id, the number in its link, which stays the same when a draft is published. Each site is read and answered as you are signed in to it in Google
  Chrome on this Mac, with no API token: every request is a same-origin `fetch` run in a Chrome tab you already have open
  on the site. The daemon uses any tab on the site's address that is not the one shown in its window, so it never changes
  what you are looking at. It never opens a tab or a window and never brings Chrome to the front. This needs macOS, Chrome
  running, and one such tab; without them the site fails to read and `skill-sync watching` says why. On Linux and Windows a
  Confluence site always fails to read, and nothing else stops.

- **`channel`**: a Slack channel's ID, or a Discord channel's ID, the last number in its link. Every Discord channel is read and answered as the machine's Discord bot. Its token is never in
  the settings: set it on the [skill-sync dashboard](https://skill-sync.jive.sh/) in the machine's **Discord bot** field,
  which hands it to the machine's daemon over its connection and keeps it nowhere. The daemon keeps it in
  `~/.jive/comment-watch-discord-token`, readable by you alone, checks it with Discord, and the dashboard then shows the
  bot's name and an invite link. The invite requests View Channel, Send Messages, Add Reactions, Read Message History,
  Attach Files, Create Public Threads and Send Messages in Threads, plus two permissions for deleting settled conversations.
  The bot can read and reply without either management permission.
  For an existing installation, grant both only in watched parent channels where you want this cleanup.
  [Manage Threads](https://docs.discord.com/developers/topics/threads#editing--deleting-threads) allows the bot to
  delete any thread there and [view private threads](https://docs.discord.com/developers/topics/threads#permissions).
  [Manage Messages](https://docs.discord.com/developers/resources/message#delete-message) allows it to delete other
  people’s messages there. Until a token is set, or while Discord refuses it, `skill-sync watching` says so on each
  channel and nothing else stops. Discord's limits are kept: an answer saying to wait is waited out before the next request.

**Signing in to Google Docs.** The watch can refresh its own Google access while you are away, independently of
your Google Cloud CLI session. One sign-in covers every Doc configured for that account on this computer.

1. Use a [desktop OAuth client](https://developers.google.com/identity/protocols/oauth2/native-app) in a project with
   the Google Docs and Drive APIs enabled. Download the client JSON and keep it private. For a long-running watch,
   use an internal or production app. Google [expires these grants after seven days](https://developers.google.com/identity/protocols/oauth2#expiration)
   for external apps in Testing.
2. On the computer running the watch, run
   `skill-sync google-login --account reader@example.com --client-file /path/to/client.json` with your primary Google
   email and client file. Open the private link on that computer within five minutes. After consent, check the result
   in the terminal. The command leaves the watch settings unchanged.
3. Set `"googleAccount": "reader@example.com"` on each Doc that should use this account, replacing its `tokenCommand`.
   Keep its document and tab IDs. Restart the daemon and check `skill-sync watching`.

Google's permissions are broader than the watch list. The watch uses `openid` and `email` to verify your account,
`documents` to read and reply in existing Docs, `drive.readonly` to list Docs, check permissions and verify deleted
comments, and `drive.file` to upload, share and remove its own reply images. It requests no `cloud-platform` scope.
When you switch OAuth clients, Google may hide the old client's private image metadata. The watch leaves images
it cannot verify in place.

The daemon keeps access tokens in memory. The sign-in command saves the client credentials and refresh token in an owner-only file
under `~/.jive/` (`comment-watch-google-reader%40example.com.json` for this example). Keep that file private.
If Google revokes the grant, run `skill-sync google-login` again for the same account. To revoke access yourself,
remove the app in [Google Account connections](https://myaccount.google.com/connections).

**Choosing who answers.** A harness is what answers comments. `commentWatch.harness` names one entry of `harnesses`, and that
one answers every source, whatever its kind. A source has no harness or project of its own. There are two kinds:

- **`t3`**: a T3 project, reached through its Comment Router thread (T3 deliveries, below).
- **`slack`**: an agent another Slack app runs, such as Claude Tag. `channel` is the channel the daemon posts its requests
  in, and `botUser` is the agent's Slack member ID. `threadTs` (optional) keeps every request in one thread.

```json
{
  "harnesses": {
    "t3": { "kind": "t3", "project": "<a T3 project's id>" },
    "review-agent": { "kind": "slack", "channel": "C0987654321", "botUser": "U0987654321" }
  }
}
```

`skill-sync watch harness <name>` changes which one answers. New conversations go to it. A conversation that has started
keeps its harness for follow-ups, approvals, rejections, retries and draft corrections, even while that harness is
unavailable, so keep a harness defined until its conversations finish.
After a change from T3 to a Slack harness, keep exactly one `t3` harness defined for the conversations T3 already has. With
several, the watch can't tell which T3 project they are in.

Comment watch saves a Slack harness as `slack:<name>`, which the reply’s **Harness** line shows. Its agent
[reads the workflows by posting commands](#let-a-slack-agent-use-the-workflows) while it plans. After the requester
approves a plan, Comment watch sends the agent the plan and the request ID to submit its one event with. That limit is in
the request’s wording, and the daemon does not enforce it. Corrections and reminders grant no permission to repeat the
work, and a rejection authorizes none. A workflow can choose a separate
harness for its own work, such as [drafting a PR brief](docs/pr-watch.md#draft-through-slack).

**Upgrading to 0.38.0.** Settings written for an older version stop the comment watch from loading, and
`skill-sync watching` gives the field and what to write instead. Nothing converts them. In `~/.jive/skill-sync.jsonc`:

1. Define the harness that answers in `harnesses`. For T3, take the project ID from any source's old `project`.
2. Set `commentWatch.harness` to its name.
3. Remove `project` and `harness` from every source.
4. Write a Doc's `tabs` and a Confluence site's `pages` as plain IDs: `"tabs": ["t.1"]` instead of
   `"tabs": [{ "tab": "t.1", "project": "…" }]`.
5. Give a PR Watch rule whose `brief.harness` is `"t3"` a harness of that name. T3 is no longer built in.

Then save the file: the daemon applies it at once. Comments found before the upgrade stay with the T3 project they were found for. The next comment in one
of those conversations goes to the harness the settings name. A Slack plan that was waiting for approval must be requested again.

**T3 deliveries.** Bind a T3 webhook task to the **Comment Router** thread of each project that uses T3. Add the task URLs to
`~/.jive/comment-watch-t3.json`. Each URL can wake its thread, so make the file readable by you alone.

```json
{ "commentRouters": { "<a T3 project's id>": "<webhook bound to its Comment Router>" } }
```

When upgrading from 0.16.x, replace the old `router` and `projects` keys with `commentRouters`, then restart the daemon.

For T3 deliveries, the daemon selects both the project and the destination. The Comment Router answers nothing itself.
It forwards a Doc, Confluence or other non-PR comment to the existing topical thread that owns that conversation, and
that thread answers with `skill-sync reply`. A PR comment is passed to the thread for the PR URL, starting that thread on
the first delivery. Set the task's filter to `body.kind` equals `thread-prompt` and its replay key to
`{{body.deliveryId}}` to suppress repeat deliveries.

**The task's prompt.** Copy [`docs/comment-router.txt`](docs/comment-router.txt) whole into the task as its prompt, both
when setting up and when upgrading. It is the canonical prompt, and the installed package carries the same file. Its
first line gives its version: after an upgrade, replace the task's prompt if that line differs. The prompt tells the
Comment Router how to choose each conversation's owner, to verify the owner from its thread history, to forward each
owner only its own conversations, and to ask that owner to write the response with a subagent. It uses the following
fields of the webhook's body.

| Field | Holds |
| --- | --- |
| `kind` | `thread-prompt` |
| `deliveryId` | the delivery's ID, the same on every attempt |
| `message` | the full message to forward to its owners or pass to the PR thread |
| `projectId` | the selected T3 project's ID |
| `deliverTo` | `comment router` to forward to the topical threads that own its conversations, or `pull request` to pass to the named PR thread |
| `prUrl` | the pull request's link, or empty |
| `agent` | for starting a PR thread, the provider (`claude` or `codex`) of the first inference subscription in the configured order that may be tried now, read as the delivery is sent; empty where none may |

Comment watch can start without `~/.jive/comment-watch-t3.json` when `commentWatch.harness` names a Slack harness.
PR Watch can start without it when every rule’s `brief.harness` does.
Other configurations require a readable, valid T3 settings file. If only one of the two needs the file, only that one
stops without it. Keep webhooks for any older T3 conversations still in use.
If a project has no configured webhook or T3 is unavailable, its T3 deliveries stay queued.
Run `skill-sync watching` to check for startup errors.

A Comment Router thread runs on the model T3 has set for it: skill-sync does not change it. T3 offers a thread's model
selection only through its own MCP endpoint, which needs a T3 credential granted by OAuth consent, and skill-sync holds
none.

### Compare T3, native Claude Code and the agent harness

The dispatch experiment compares three ways a draft reply to a comment gets written, and how long each takes:

- `t3`: the existing T3 webhook. Its Comment Router forwards the comment to the topical thread that owns it, which
  answers with `skill-sync reply`.
- `native`: a Claude Code session the daemon starts directly.
- `custom`: skill-sync's own agent harness, which drives an agent over the
  [Agent Client Protocol](https://agentclientprotocol.com/protocol/v1/overview) (ACP) on the inference subscriptions
  in their order, and keeps every message of every session in a log of its own (below).

The unit of assignment is a conversation on one watch database. The unit of measurement is one request for a draft,
including a separate request when the style check sends a draft back.

**The rule.** The split applies where `commentWatch.harness` names a `t3` harness. A Slack harness gets every new
conversation itself. The flag rule is `skill-sync-dispatch-v1`, kept in the watch's own
database, `~/.jive/comment-watch/comment-watch.db` (tables `flag_rules` and `flag_shares`). [OpenFeature](https://openfeature.dev)
reads those tables for each new conversation in the split. Dispatch is always on. By default, `t3` gets 100% of
that split. Set the split in whole percentages that add up to 100. Omitted variants get 0%.

```sh
skill-sync flag show
skill-sync flag split skill-sync-dispatch-v1 t3=50 custom=50
skill-sync flag split skill-sync-dispatch-v1 t3=100
```

With the default split, the output of `skill-sync flag show` looks like this.

```
skill-sync-dispatch-v1  on since 17/12/2026, 09:00:00
  t3      100%
  native    0%
  custom    0%  cannot run here, so its share goes to t3: no configured inference subscription can run on this machine
```

On upgrade, a disabled rule becomes 100% `t3`. An enabled rule keeps its percentages and bucket order.
Saved assignments change from `off` to `t3` and from `harness` to `custom`. Sessions and pending deliveries keep their IDs.

A change reaches the next new conversation, with no restart. The split is by conversation: a hash of the flag's name and
the conversation's key picks one of 100 buckets, and the shares, laid end to end in their order, cover the buckets. A
conversation keeps the first variant it is given, through changes to the split and restarts.
Nothing about the evaluation leaves the machine.

**Which variants can run here.** `t3` always can. `native` needs the `claude` CLI, found as for account usage. `custom`
needs a configured Claude or Codex subscription, its CLI and Node.js 22 or later. The package manager installs both ACP
adapters with `@jive-sh/skill-sync`, including their platform binaries. The daemon uses those copies of
[`@agentclientprotocol/claude-agent-acp`](https://www.npmjs.com/package/@agentclientprotocol/claude-agent-acp) and
[`@agentclientprotocol/codex-acp`](https://www.npmjs.com/package/@agentclientprotocol/codex-acp) even if you have
other copies on `PATH`. Run `skill-sync flag show` to see why a variant is unavailable. New conversations in its share
get `t3`. A conversation already assigned
to a variant that can no longer run here waits for it, and Comment watch › Deliver comments › Tell's step record says
why. It is never moved to another variant.

**Metrics.** For [Maple](https://maple.dev/docs/reference/ingest/), set `OTEL_METRICS_EXPORTER=otlp` and
`OTEL_EXPORTER_OTLP_ENDPOINT` to the existing OpenTelemetry Collector origin forwarding metrics to Maple. Effect exports
OTLP/HTTP protobuf to `/v1/metrics`. A full `OTEL_EXPORTER_OTLP_METRICS_ENDPOINT` overrides the origin. Direct
ingestion requires the organization's Maple endpoint and its existing protected OTLP headers. Keep credentials out of
project files. Restart the daemon to load environment changes.

**What runs.** Comment watch › Find comments selects the route for each new conversation, then saves the source
cursor, unique comment and winning assignment together in SQLite. Discord uses the thread starter or reply chain root,
Slack uses the watched workspace and thread root, and Docs, Confluence and GitHub use their source conversation
references. Conversations known before the experiment stay on T3. Comment watch › Deliver comments batches T3 requests
by target and claims one turn at a time per drafting session. Its Tell step uses one interface
that each variant implements (`dispatch/interface.ts`), and branches on no variant itself.

- `native` turns run on the account selected for skill refinement, with its default model, and follow-ups resume the
  original Claude Code session. Claude Code receives the conversation on standard input in a private directory, without
  built-in or MCP tools.
- `custom` starts a fresh ACP session for each draft. The delivery's message carries the conversation so far.
- Either way the agent can only draft. The daemon binds the original comment key and applies the usual validation,
  style, posting and readback rules. Approval and rejection events, worker recovery and verified completion remain on
  the T3 path. A proposal by an agent grants no permission to implement it.

**The agent harness.** Each draft runs on the inference subscriptions in the order `inferenceSubscriptions` gives them
(see [Configuration](#configuration)), through the selection the watch's other agent steps and Jev use, so a limit one of
them hits holds that subscription for the others too. For each subscription in turn, the harness:

1. Skips it while it is held until a reset, without starting it.
2. Runs the adapter from the skill-sync installation over stdio. The daemon looks for `node` on its own `PATH`, in
   standard install folders and on the login shell’s `PATH`. The agent gets only `HOME`, the account settings and a
   `PATH` with the Node.js folder first, followed by the daemon and login shell paths. The harness offers no file system
   or terminal access. The Claude adapter runs the configured Claude Code CLI. The Codex adapter runs its own Codex binary.
3. Opens a session in an empty private folder, `~/.jive/comment-watch/harness/sessions/<session>`, with the drafting
   instructions as the session's system prompt where the agent takes one (ahead of the message where it does not), and
   picks the subscription's model where the agent offers it by that name as its model option.
4. Sends the delivery's message as one prompt turn, refuses every permission request the agent makes, and takes the text
   of the agent's reply when its turn ends.

A usage limit, which ACP reports as Quota exceeded (`-32003`, from its
[Quotas and Limits RFD](https://agentclientprotocol.com/rfds/quotas-and-limits)), moves the draft to the next
subscription, and the selection holds the limited one until the reset the agent gave. An agent that cannot start,
exits before it initializes, or whose account is signed out moves it on too, with no hold. Any other failure, or a
session over five minutes, ends the turn. The turn's result, its draft or why it has none with each subscription's reason, is kept as a receipt,
`~/.jive/comment-watch/harness/<delivery>.json`, until the delivery is told. A retry reads it and never runs the turn again.

**The harness log.** `~/.jive/comment-watch/harness-log.db` is a SQLite file of its own. It holds every message the
harness and each agent exchanged, exactly as it crossed (`messages.message`), the session each belongs to (`sessions`:
the delivery, the subscription and when it started), and a full-text index over every string in each message
(`messages_search`, SQLite FTS5). Nothing is summarized or dropped as it is written: what matters is decided when the log
is searched, as [The bitter lesson for agent memory](https://hatchery.build/blog/the-bitter-lesson-for-agent-memory#deferring-compression-until-query-time)
recommends. A message that cannot be written stops its session, so no turn runs unlogged. Beside them the file holds only the record
of its schema changes. Deleting it while the daemon is stopped, with the `-wal` and `-shm` files SQLite keeps beside it, loses only the log: the watch's queue and history are in
`comment-watch.db`, and the next session makes the log again. To search it:

```sh
sqlite3 ~/.jive/comment-watch/harness-log.db "SELECT m.position, s.subscription, snippet(messages_search, 0, '[', ']', '…', 12)
  FROM messages_search JOIN messages m ON m.position = messages_search.rowid JOIN sessions s USING (session)
  WHERE messages_search MATCH 'quota' ORDER BY rank LIMIT 10"
```

**Uncertain outcomes.** The watch checks the original delivery on retry. A T3 webhook success confirms handoff.
After a lost webhook response, the watch retries a T3 batch with the same replay ID. For a dedicated T3 turn
claimed by an older version, it waits for the original draft. Native dispatch waits
for a successful process exit and a result matching the saved session. A timeout (five minutes), a crash before saving
the receipt, a missing session or an invalid result leaves the turn unresolved. The harness waits for its receipt, and a
daemon stopped in the middle of a turn leaves none, so that turn stays unresolved too. Other conversations can proceed.
Check the original T3 thread, Claude session or harness log against `comment_runs`, `comment_dispatches` and
`comment_conversations` in `~/.jive/comment-watch/comment-watch.db`. Reconcile a confirmed draft with the original
`skill-sync reply` key. Never clear a claim to retry an uncertain run. Only the harness moves a draft to another
subscription, and only within its turn, on a usage limit. These guarantees apply to one shared database. Separate
machines watching the same source have independent records.

**Comparing results.** Filter Maple to service `@jive-sh/skill-sync`, experiment `skill-sync-dispatch-v1` and
variant `t3`, `native` or `custom`. Metrics have the prefix `skill_sync.comment.`
and no session or comment identifiers. The `waiting`, `agentic` and `total` histograms record seconds at first send.

For pickup, group by `platform` (`discord`, `slack`, `github`, `google-doc` or `confluence`). The `read` histogram records
seconds from the provider's creation time to the request for 👀. Only confirmed receipts count, once each. Missing or invalid
times contribute no duration. The `read_median` and `read_slowest` gauges cover the measured requests in this computer's
watch database. The `read_results` counter separates the one-second goal from the five-second deadline. For instance,
a notification read in three seconds has `goal=missed` and `deadline=met`. A request first found by a scheduled check
counts in `read_fallback_misses` even without a timestamp. Its measured result has `discovery=fallback` and
`goal=missed`. The deadline still depends on elapsed time. Filter these counters by platform independently of the
dispatch experiment.

Every 30 seconds the watch also measures dispatched draft requests across sources.

- Compare `stalls` with `runs` over the same period. Each request counts once as stalled after 120 seconds without a draft,
  including one still unfinished or one that finished late between samples. This operational threshold does not trigger retries.
- `unfinished` counts requests still awaiting drafts. `oldest_unfinished` gives their maximum age in seconds.
  `elapsed` measures dispatch to first draft in seconds for finished requests, including drafts that fail style checks.
  A stall measures waiting, without diagnosing the provider.
- SQLite preserves the first dispatch and stall decisions across restarts. Export is best effort. A crash before the next
  export can lose buffered measurements. An exporter outage never authorizes a repeat turn.

**Future Brain integration.** [Agent Client Protocol session setup](https://agentclientprotocol.com/protocol/v1/session-setup)
and [prompt turns](https://agentclientprotocol.com/protocol/v1/prompt-turn) could give Brain a common interface for
`session/new`, `session/prompt` and `session/cancel`. Wait for a terminal result after cancellation. Check the original
agent's `loadSession` capability before loading history and offer model selection only when that agent advertises a
[model configuration option](https://agentclientprotocol.com/protocol/v1/session-config-options).
A session ID stays with its provider. Brain would still need the durable dispatch and permission checks described above.
The `custom` variant drives agents this way (`harness/acp.ts`), and the `native` variant uses Claude Code's CLI directly.

### Reply handling

**Including images.** Use the same `skill-sync reply <comment> <file>` command for text and images.
Put disposable copies of the images in a new private folder under
`~/.jive/comment-watch/held/images/<comment>/` on the daemon’s machine. Here `<comment>` is the reply key
from the delivery. For example, put `gate.png` and `step.png` in a folder called `icons` and give the command
a JSON file containing the following parts in reading order.

```json
{
  "parts": [
    { "text": "- The diamond marks a decision." },
    { "path": "icons/gate.png", "alt": "A decision gate drawn as a plain diamond" },
    { "text": "- The preceding step shows which model runs first." },
    { "path": "icons/step.png", "alt": "A rounded step with overlapping model initials in priority order" },
    { "text": "Model: claude-opus-5-5" }
  ]
}
```

Start with text. Each image needs one line of alt text of at most 512 characters. An ordinary reply can also
include `threadTitle` beside `parts`. For a verified worker report, use the object with `parts` as the value
of `verified`. Keep the same `attempt`, `task` and `thread` fields and the two required completion bullets.
To keep one Discord completion message, put both bullets before the images. Claims and check-ins keep their existing format.

- Use one folder per reply, with letters, digits, underscores and hyphens in its name and each file stem.
  Use lowercase `.png`, `.jpg`, `.jpeg` or `.webp` extensions. Each file must decode as its named format.
  The limits are 10 images, 10 MiB in total and 25 million pixels per image. Links and absolute paths are refused.
- Keep the copies unchanged through retries. **Comment watch › Post reply** checks the text, saves each upload
  receipt and reads back the posted messages and images before removing those copies. It leaves other files alone.
  Retry with the same key and JSON, even after cleanup. A new draft needs a fresh folder if its files changed.
- Discord needs **Attach Files** in the destination channel. Each group of images appears below its preceding text.
  Slack uses [private files in image blocks](https://docs.slack.dev/reference/block-kit/composition-objects/slack-file-object/).
  Use PNG or JPEG and at most 3,000 characters between Slack images.
- GitHub uses a Markdown image pinned to an identical file on the target repository’s default branch.
  When no matching file exists, the watch refuses the reply. It never creates a commit or uses a public image host.
  Linear uses [authenticated file storage](https://linear.app/developers/file-storage-authentication)
  and Markdown on unshared issue threads.
- Jira links to issue attachments. Restricted comments and service desk requests cannot use them.
  Confluence embeds page attachments on published pages. Chrome sessions accept up to 64 KiB per attachment.
- Google Docs shows the alt text and a Drive link. The Google account needs access to read permissions,
  create and share files, and delete its own uploads. The watch checks the Doc’s named users and groups
  before sharing and again after posting. It refuses public, domain-wide, incomplete and expiring access lists.
  **Comment watch › Find comments** removes the tracked upload only after Drive confirms the thread was deleted
  and the file still matches its owner, thread marker, name and checksum. Resolution or loss of access leaves it intact.

**Suggesting a conversation title.** On every source, each item a delivery holds gives the conversation's current
title, or says it has no title yet. With any reply, an answer or a plan, the agent can suggest a clearer title of
1–3 words: it passes a JSON file instead of plain text to the same `skill-sync reply <comment> <file>` command.

```json
{"text":"- The build on main is green again.\nModel: claude-opus-5-5","threadTitle":"Main build status"}
```

Plain text, or JSON without `threadTitle`, keeps the title. The parent that reports a worker can also include
`threadTitle` in the first running report for an attempt. Only the reply text or the usual start acknowledgement
appears in the conversation.

Each source decides whether a conversation's title changes. Today only Discord renames, and only a thread its bot
started, with the checks below. A Google Doc's, a pull request's, a Slack, a Confluence and a Figma conversation have no title
the watch changes: their sources take the suggestion and change nothing.

**One answer, one plan and one addendum for each message.** An addendum is a Discord reply whose first bullet starts
with `For [this plan](…),` and links the plan that was pending when the message was found. If two agents answer the
same message, the first answer handed over is posted. A later answer in other words is not posted: `skill-sync reply`
refuses it and names the answer already there, as in `not posted: this comment already has an answer at <link>`, or
says that answer is still waiting to be posted. The same words again print that answer's own link, as a retry does.
Plans and addenda work the same way. A like gets one reply of any kind. A reply carries no sign of which agent wrote
it, so one agent's answer and another agent's plan or addendum are all posted, as one agent's would be. Only the first
title suggested for a message is reviewed. A suggestion whose reply was sent back or refused doesn't count, so the
corrected reply can suggest it again.

**Comment watch › Post reply › Check style** counts words after trimming the suggestion, treating each run of
whitespace as one separator, on every source. A title over three words sends the reply back with the count before
posting. Shorten the title or omit it and resubmit the same reply. The same limit applies before the first running
Claim for each attempt. If the title is too long, the watch reports the count and leaves the attempt
unclaimed. Resubmit the report for the same worker and attempt.

After the reply is posted, **Comment watch › Review thread title** asks the conversation's source for its current
title, the bot's reply (for a Claim, the approved plan) and the discussion, and Jev compares the suggestion with
them. Only a relevant, noticeably clearer title is applied. A title a person chose is never replaced: the watch keeps
a fingerprint of the title it gave each conversation, by starting it or by a confirmed change, and of the title shown
with each item, and reviews a suggestion only where the two match or the conversation had no title.

On Discord the bot changes only its own active, unlocked thread under a channel this watch keeps for the item's
project, to a name within [Discord’s limit](https://docs.discord.com/developers/resources/channel#modify-channel) of
1–100 characters. Before each write it reads the thread again. If the name has changed since delivery, including
after a lost response, it skips the edit. Discord does not document a conditional rename, so a change between the
final read and the write can still race it. A failed rename leaves posting and implementation independent.

**How T3 work starts and finishes on Discord and Slack.** These worker reports, check-ins and verified
completions apply to T3 approvals, including legacy T3 conversations and plans drafted by `native` or `custom`.
A named Slack harness reports its own result or blocker without a T3 child or T3 verification.

On Discord, Comment watch uses the original plan’s channel and message ID to identify
one approved change. It ignores bot messages and reactions when looking for approvals and keeps the IDs of linked
updates in the Discord cursor. The webhook
includes the exact Markdown opening to use when proposing an update. An unlinked reply stays ordinary conversation.
There is no historical replay or inference from the topic of an older answer.

1. **Assign the work.** The Comment Router forwards the approval to the topical T3 thread that owns the work.
   It uses `t3_thread_send` in `auto` mode with the supplied request ID for the approval and each reminder. This
   lets T3 steer a running owner between tool calls without restarting it. T3 can also queue the message.
   That thread starts one dedicated child with `delegate_task` using the supplied `clientRequestId`. Only the parent
   can call `task_status` for the child. The webhook response establishes delivery alone.
2. **Report the worker.** The parent passes a JSON file to `skill-sync reply <approval-key> <file>`. Set `attempt`
   to the number in the delivery, starting at 1. Always copy `thread` from a fresh `t3_thread_read` of the child.
   Check that its `parentThreadId` is your thread. The first report records that owner for subsequent reports.

   For the first Discord Claim, put the unchanged structured `delegate_task` result in `task`. Keep its
   `starting` status. Read the child immediately. The daemon accepts that receipt only for the exact
   `discord-<approval-key>-1` delegation, with the same project, subagent, provider and first run. The thread must
   show that run as running, active and latest, with no pending request. If it is still starting, keep the receipt
   for the next notification or reminder. The first running report and all retries reuse the acknowledgement
   that Comment watch posted before delivery.

   Do not poll `task_status` on a running task. The parent can still report a structured `task_status` result
   when available. On completion notification, use that result with a fresh thread read, even if the worker
   finished before its Claim. A launch receipt cannot establish completion or trigger recovery.

   A follow-up sent into the same child, such as a corrected scope or the person's answer to a Blocked post, starts a
   later run in its thread. Report the original task's `task_status` and a fresh `t3_thread_read` for it, never the
   follow-up's own task. T3 never reopens a task: while the later run goes on, `task_status` still shows the first run's
   end, with `hasPendingChildRuns`, and the thread shows the later run as its active and latest run. The daemon takes
   that run, in the thread's state, as the worker's. Once it ends, the task's latest terminal run is the thread's latest
   run, no run is active, and the daemon takes that run with its own status. Either way the attempt then holds that run.
   If the resumed Discord child changes providers, keep the original delegation and its provider in `task`.
   The new provider belongs in `thread`. The daemon checks that the later run belongs to that same child and
   follows the original run. An older report cannot replace a newer run.
3. **Post the updates.** An approved plan's conversation gets two kinds of update between the start message and the
   Done. The parent writes each one from the worker's real state and reports it with the same command. The bot posts
   it in the plan's conversation with the same reply code as every other post there, after
   **Comment watch › Post reply › Check style** and with the timing footer. Check style
   judges the parent's words: the heading, the `Done:` and `Remaining:` labels, the `(recommended)` mark and the
   watch's own last bullet are left out. A draft it sends back goes back to the parent to redraft, with sends back of
   its own. The daemon refuses an update in any other shape, a plan, a `Done in` line and an update it did not ask for,
   and says why.

   - **Check-ins.** While a worker turn runs, or waits on a request, **Comment watch › Ask for progress** asks the
     parent for a check-in an hour after the turn starts, and again an hour after each check-in. A turn starts at the
     Claim, or at the report of a later run that reopened the attempt. The request reaches the parent through the
     Comment Router, as a recovery does. The parent reads the child again, uses the same evidence as in step 2 and adds
     `progress`: two bullets, `- Done:` what was finished and `- Remaining:` what remains, in at most three sentences
     in all. The post reads `🤖: <N> hour check-in:` with those bullets below it, N counting whole hours since the turn
     started. If no report comes within 2 minutes of the request, the hour's check-in is
     `🤖: <N> hour check-in: (@clanker didn't give an update)`, with the configured tag, and a later report is
     refused. That line and the start message are the watch's own words: neither is judged or timed.

     ```text
     {"attempt":1,"task":<structured task result>,"thread":<t3_thread_read.thread>,"progress":"- Done: I added the progress table and its tests.\n- Remaining: CI is running on the branch now."}
     ```

   - **Blocked.** When the work needs the person's decision, the parent ends the worker's turn and reports the ended
     turn with `blocked`: three bullets in order, `- Done:` what has shipped so far, with versions or commit links,
     `- Remaining:` what is left and why it can't go on without the person, and the question, with each option a
     bullet of its own under it and the recommended one ending `(recommended)`. The post opens with `**Blocked**`, and
     the watch adds its last bullet: `- Answer by replying with @clanker: a reply without the tag doesn't reach the
     agent.` A Blocked post is no Done. It ends the turn, so no check-in is asked until the next one, and the plan
     stays open. The person's answer is an ordinary comment that addresses the agent, as every message for it does:
     the parent sends it into the same child with `t3_thread_send`, and reports the run it starts as in step 2, which
     starts the next turn and its check-ins. Each
     turn has one Blocked post: the same words again return it, and other words are refused while it stands.

     ```text
     {"attempt":1,"task":<task_status result>,"thread":<t3_thread_read.thread>,"blocked":"- Done: I shipped 0.31.17 with the new footer.\n- Remaining: The date format is yours to choose, so the work stops here.\n- Which date format should the footer use?\n  - Keep ISO dates as they are now (recommended).\n  - Switch to the reader's local format."}
     ```

   The end of a turn ends its check-ins: none is asked for after a Blocked post or the terminal report, and a check-in
   not posted yet is never posted. The dispatch experiment's reply metrics count replies only, never an update's
   footer. A plan whose place is no longer watched, or that its source no longer allows, gets no more requests.
4. **Recover a failed run.** When the task and thread agree that the latest run failed and no work or human request
   remains active, the daemon queues one recovery delivery to the same parent through the Comment Router. The parent
   checks the current state again and uses `t3_thread_send` in queue mode with the supplied request ID on the same child.
   It reports the new task and run under the next attempt. SQLite retains earlier attempts and refuses stale reports.
   A follow-up that fails before its first running report also enters recovery when its run number is newer in the
   same child and the previous turn has no verified result. This creates no start announcement.
   Waiting, running, cancelled and interrupted tasks do not trigger recovery. Quiet CI can run indefinitely.
5. **Verify the result.** After checking the completed worker’s actual changes and passing checks, the parent adds a
   `verified` string to the report. Use two bullets separated by a newline, replacing the placeholders below.
   For a style correction, change the wording in the same report. The daemon posts the result separately from the
   start and records completion only after the service returns the post or the daemon finds it on retry. Once a
   completion is kept, a report with other `verified` words is refused and names it, and the same words print its link.

```text
- Done in https://github.com/OWNER/REPO/commit/FULL_SHA. I changed the date format.
- The [date format checks](https://github.com/OWNER/REPO/actions/runs/RUN_ID) passed.
Model: claude-opus-5-5
```

For the first Slack claim, the daemon matches `slack-<approval-key>-1` to the client request ID encoded in
T3’s delegated task, child node and thread IDs. This prevents a parent from accidentally attaching another task
in the same project. The daemon checks the reported identities, states and evidence format. It trusts the
parent running as the same local user to relay fresh T3 state and verify the linked results. It cannot authenticate
that report independently, query the parent’s tools or verify the links. A missing report leaves the work open.
T3’s thread and task states do not distinguish an unresponsive provider from a long running turn. Silence, a timeout
or an interrupt request cannot safely authorize another worker.

The read-only SQLite view `comment_completions` joins the work ID, source and original reference to the verified run,
commit, evidence and exact posted reply. For Discord, `ref` contains the channel, original plan message and optional
thread. For Slack, it identifies the workspace, bot, channel, thread root and original plan message.
No row appears for a claim, an unchecked result, a rejected draft or an unconfirmed post.

**Checking it.** `skill-sync watching` asks the running daemon what it is really watching, whatever the file says now:

```
<the Doc's title>  read <when>  <link>
  <a top-level tab>  read <when>  <link>
    <a top-level tab> › <a tab underneath>, covered by <a top-level tab>  read <when>  <link>
  <a top-level tab>  failing since <when>: the Doc has no such subtab; last read <when>  <link>
  <tab> › <subtab>  failing since <when>: it is not a top-level tab: list the top-level tab it is under, <tab>, and every tab underneath that is watched; never read  <link>
<owner>/<name>  read <when>  <link>
  <author>  read <when>  <link>
    <an open pull request's title> #<number>  read <when>  <link>
  <author> (no open pull requests)  read <when>  <link>
  <author>  failing since <when>: GitHub has no such account; never read  <link>
Confluence at <site>  read <when>  <link>
  <a page's title>  read <when>  <link>
<a Figma file's name>  read <when>  <link>
Slack #<channel>  read <when>  <link>
Discord #<channel>  read <when>  <link>
  replies in threads  failing since <when>: the bot can't start threads here: it needs Create Public Threads and Send Messages in Threads, so it answers each message with a Discord reply to it; last read <when>  <link>
Discord channel <id>  failing since <when>: Discord has no bot token on this machine: set one on the skill-sync dashboard, or put it in <file>; never read  <link>
```

Every name is the one its service, such as Google, GitHub or Figma, gave at the last good read, and every line says when that was and, while its reads
fail, since when and why. Everything the settings name is a line, also what matches nothing. With no daemon running it says
so and exits 1; it starts none. `--json` gives the same, times in ISO 8601.

**Answering, for an agent.** A delivery holds each comment, its link and the command that answers it,
`skill-sync reply <comment> <file>`. For ordinary replies the file holds only the words: the command adds `🤖:`, links what they answer where
GitHub doesn't thread replies, and takes the tag out, so nothing the watch posts holds it. Run again with the same words, it
posts nothing more. The file can instead hold JSON with ordered images or a suggested conversation title, as described under [Reply handling](#reply-handling). It refuses, with why, a second
answer, plan or addendum to the same message in other words, naming the reply already there (see Reply handling), a plan in the same reply as an answer, any words for a rejected plan or for a
conversation whose newest word from you is a 👎, and words too long to post: a Doc's posts hold 2,048 bytes, which is
Google's limit. If you run the command while the daemon starts, it waits for the watch.

**The style guide.** Write one or more bullets with at most two sentences each. Use complete sentences in plain English.
A category label may introduce nested bullets. Link directly to each specific document, section, file, commit, pull
request or other artifact you name. Product names and ordinary confirmations do not need links.
For a plan, put `**Plan**` on its own line above the bullets. End every reply with one last line, `Model: ` and the
exact ID of the model writing it, such as `Model: claude-opus-5-5`. In a JSON reply that line ends `"text"`, the last
text part, or the words of `"progress"`, `"blocked"` or `"verified"`. The watch takes the line off the words and shows the
model in the footer.

`skill-sync reply` checks the bullet format and sentence count. **Comment watch › Post reply › Check style** checks
the length of any suggested title first, and that the words named their model, then the English and links in each bullet.
Use one model ID of at most 100 characters. Include at least one ASCII letter and one digit. Separate groups of
letters and digits with a period, underscore, colon, slash or hyphen. The watch checks the format only.
A bullet with bullets nested beneath it is a category label when no full stop, question mark or exclamation mark ends
a sentence in it and it is all bold or at most eight words. Check style checks a category label's links but doesn't
judge it as a sentence.
Jev, TypeSafe's classifier, judges the English and links, with a generative
agent answering the same questions if Jev can't answer. The watch sends every distinct failing draft back to its author
with the reasons. The same draft stays refused. For a title length error, or a missing model line, you can keep
the reply text unchanged and fix only that. To submit a correction, edit the file and run
`skill-sync reply <comment> <file>` again. The correction must pass the full style guide before it can be posted.
The guide and Jev's questions are in [the reply style rules](src/internal/comment-watch/style.ts).

**Missed Discord messages.** Once an hour, **Comment watch › Find comments** checks up to seven days of messages in
each watched Discord channel and its active threads started by the bot. When a thread first appears, the watch
immediately checks for replies older than the latest channel message. If Discord cannot return a message or
thread, the watch keeps the other results and retries the failed read on the next poll where it is accessible.

The scan skips messages from before the watch began. Stopping and restarting a channel watch with the CLI
sets a new starting point. When you upgrade from a version that saved only the last read, the scan starts
there. Discord must let the bot read the message. The same tag, mention and command rules apply on every pass.

The scan skips messages already recorded or answered. It checks typed verdicts against the pending plan and its
linked updates, just as it does for new messages. It never reconstructs a closed plan or treats historical likes as new.

**Missing replies.** Comment watch asks the same harness for a correction immediately when a draft fails formatting or style checks.
For a named Slack approval, a correction asks only for revised wording and a reminder asks only for the
existing result. Neither authorizes repeating the work.
The correction includes the reason and the original request when available. During silence, **Comment watch › Request missing replies**
asks again every ten minutes, including after a restart. The request keeps the original reply key and assignment.
A lost delivery receipt retries the same request. A new reminder gets a new delivery ID. A draft waiting to post
stays with Post reply. A posted answer, a verified result or a Blocked report ends the wait for that turn.
Each reminder quotes the original request when available. Earlier versions discarded the text after delivery.
A reminder never authorizes another worker. If three delivered reminders go unanswered for ten minutes each,
**Comment watch › Post reply** posts one notice in the conversation. The 👀 stays, and reminders continue
every ten minutes. The notice leaves the request open. If an older version discarded the original comment
and kept only a delivery receipt, reminders continue privately because the watch cannot confirm a missing reply.

Comment watch checks the current watch before queuing a reminder and again before sending it. For Google Docs,
it skips resolved discussions and comments that no longer tag the agent. A reply to a later comment leaves an
earlier comment due until the agent answers its own reply key. For comments delivered before dispatch tracking
began, Comment watch also accepts a later agent reply from the same account in the same discussion, unless a
draft for that key failed review. Neither 👀 nor `...` counts as an answer. Such a comment also stops waiting once a
newer request in the same discussion reaches the agent in a later delivery: that delivery carries the discussion up
to the newer request, the earlier comment included.

**Reply times.** Agents leave timing out of their drafts. On every source, the Post reply workflow adds
the saved harness, the model the agent named and four durations to replies, plans and worker reports after the style
check passes. It rounds each duration to the nearest
second, skips zero units and shows `0s` for zero. A day is 24 hours, so 93,784 seconds reads as `1d 2h 3m 4s`.

```
**Harness:** t3
**Model:** claude-opus-5-5
**Read**: 6s
**Waiting**: 13h 12m 8s
**Agentic**: 8m 31s
**Total**: 13h 20m 47s
```

- **Harness** shows the request's saved variant (`t3`, `native`, `custom` or `slack:<name>`). Named Slack
  conversations keep `slack:<name>` on approval. T3 worker updates use `t3`.
- **Model** shows the model the reply's last line named, exactly as the agent wrote it (see
  [the style guide](#reply-handling)). A harness may pass a comment through other agents before one answers, as T3 does
  through its Comment Router, so the agent that writes the words names its own model. A reply handed over before 0.51.0
  has no Model line.
- **Read** runs from the original message timestamp to just before the watch requests 👀. It shows `unknown` if the
  timestamp is missing or invalid, or if the watch has no confirmed 👀 for that comment. For a 👍 reaction or a
  plan approval, Read runs from when the watch detects it to the first request to an agent. Discord does not
  report when someone added a reaction.
- **Waiting** is the time no agent was working on it: from the end of Read to each request to an agent, the first
  one and each request to redraft a draft the style check sent back.
- **Agentic** counts every draft an agent wrote, the ones the style check sent back included: the time leading up to
  each, from the request it answers or the draft before it.
- **Total** runs from the comment, or from detection of a reaction or approval, to just before the watch sends the reply, so it is
  the largest number. Read, Waiting, Agentic and posting add up to it. Posting, from the reply's own draft to sending
  it (its style check and the time to start a thread), has no line of its own. Where Read is `unknown`, Total starts
  when the watch read the comment.

Before sending, the watch saves the assignment and unrounded seconds in `comment_reply_durations`. It keeps the named
model in `comment_post_models` when the agent hands the reply over. Retries reuse
the original footer and message boundaries, even if the last receipt was lost during an upgrade. Replies first tried
before 0.31.22 keep their four lines in seconds, or three lines for versions before 0.31.10. The watch
omits timing from automatic acknowledgements and older replies without a recorded dispatch.
Where the reply fits but the footer would exceed the message limit, the watch can send the timing
separately.

**What it makes sure of:**

- **Notifications.** The [hub](https://github.com/jive-sh/skill-sync-service#receive-comment-notifications)
  sends a post identifier over the signed-in connection. The daemon checks the local watch, account, tag and
  first-watch boundary with the provider. It marks a new request with 👀 before preparing the conversation for
  the agent. For Docs the daemon needs the tab anchors and comment listing to check coverage, resolution and
  prior replies before posting the existing 👀 reply. Commands and reactions still go through the plan and
  settlement checks. The hub retries unconfirmed notices. The watch records the notice and events together so a retry
  cannot queue another copy. Only the scheduled scan can advance its polling cursor. A notification cannot
  skip a post that the provider has yet to return in a listing.
- **Each comment once.** Every source is read every 30 seconds and as the daemon starts. In a Doc, each read queues every
  comment and reply for the agent that no agent has replied to yet and that isn't queued already, by its own id, however long
  it has been there: a reply is anything this account wrote starting `🤖:` after it in its thread, but a 👀 or a "...". A
  reply in a thread whose first comment was answered is queued like any other, so a `clanker APPROVED` to a plan always
  reaches its project. What was there when a pull request author, a Confluence page, a Figma file or a Discord or Slack channel was first watched is not new: a channel
  is read from the newest message it held then. A read that fails (no answer, a limit reached, an expired sign-in)
  moves nothing and holds up no other source; the next read starts where the last good one ended. An edit to a Doc comment
  is not a new one, and a comment on a whole Doc is on no subtab, so it is only counted in the step's record. A pull request
  that closes is read one last time.
- **What a thread shows is backed by a task.** On every scheduled read, each source gives every thread it reads with its
  posts in order and whether it is closed on its service. **Find comments** compares that with the watch's records, by
  one set of rules for every source, and queues what is missing at the step that does it:
  - a settled discussion whose thread is still open: **Settle plan** settles it;
  - a comment in a settled discussion with no reply: **Post reply** posts the fixed reply;
  - an approved plan with nothing saying work began: **Post reply** posts “Plan is approved, working on it...”;
  - work the thread says is underway, whose hourly progress updates have stopped: they start again;
  - an approved plan whose delivery was withdrawn before it was sent: **Deliver comments** sends it;
  - a request handed over that nothing answers: the agent that has it is asked once for its report. For a request T3
    has, that comes from the reminder after ten minutes, and from this check only where its worker was stopped. That
    request says the work was cancelled or interrupted and forbids restarting, resuming or repeating it.

  Each request gets one task of a kind, however often its thread is read. Asking for a report never repeats the approved
  action. A missing Slack request since the watch began goes through intake.
- **Each delivery once.** T3 retries use the same replay ID until T3 takes the delivery. A named Slack harness
  reconciles an uncertain send by looking for the original request in Slack. If the watch cannot confirm
  the acknowledgement, delivery waits. A 👍 taken back and given again is the same approval.
- **Each reply once.** Before it posts, it records that it is about to, and the posts with the same words already there. After
  a post whose answer it never got, or a daemon stopped there, it waits a minute, reads the conversation and takes a post
  with those words that wasn't there before for its own. One the service can't take now is tried again; one it won't take is
  refused, with why. For a timed Discord reply that spans messages, the watch saves each message ID before sending the
  next part. After an interruption it checks for the first unconfirmed part, ignores identical messages from before the
  attempt and sends only the missing parts. The reply link still points to the first message.
- **Never itself.** A post starting with `🤖:` is an agent's, whichever account it is from, and so is a reply that is exactly
  "..." and one this machine posted whose `🤖:` someone has since edited away.
- **The watch clears 👀 after a confirmed Slack or Discord reply.** A rejected draft or progress update leaves it in place.
  Find comments checks reactions on each read and retries failed cleanup without reposting the answer. In Discord and Slack, where a read gives only new messages, the read keeps
  which comments to look at again. On restart the daemon also checks unanswered Discord and Slack comments from the queue, even
  those missing from the last read, without delivering them again.
- **A cheap read.** One GraphQL query covers every repository and author: which pull requests changed, the reactions on
  open plans, and which review threads are resolved. A pull request's comments are read only when it changed. For Jira,
  Linear and GitHub Projects the watch reads each ticket with a discussion once after a restart, and then when it changes. A Confluence page costs more: each read asks for
  the page, its inline and footer comments, and the replies of each thread, one request each. A Figma file costs two
  requests a read: its name, and every comment with its reactions. In Discord the watch
  reads new messages, checks unanswered comments and open plans, and revisits the latest 100 messages and one older
  page per channel and active bot thread each turn. It asks Discord who reacted, including when the count stays the same.
  Discord does not date reactions. On first watch or upgrade, the first scan of each historical page records existing
  likes without answering them. New likes on older pages can take a full pass through the history to reach the agent.
- **Each discussion settled once, by a person.** **Find comments** takes each settle signal once, with its
  source's cursor, in `comment_settle_signals`; **Comment watch › Settle plan** acts on each once and records what became
  of it. The database holds a discussion to one settling signal, so a retry, a restart or a second signal changes
  nothing more. A discussion is settled once a signal is taken, until its source refuses it or a later request on a
  ticket opens it again. The signals given before that request then settle nothing, and `reopened_by` keeps the request's key. A comment found in a
  settled discussion is kept as `settled` instead of being queued for an agent, and **Deliver comments** checks again
  just before it tells the agent. While a read shows a settled discussion's thread open, **Find comments** queues the
  same signal again, and the source reads the thread as it is now before it changes anything: one already resolved or
  deleted is left alone. A person's resolve is a signal keyed by its discussion alone, so a discussion gives at most one.
  **Settle plan** posts no notice for it, and **Post reply** refuses a fixed reply to a comment found before that signal
  or with it, since the person resolved the discussion with that comment in front of them. The watch records a refusal and stops
  processing that signal. If the service is temporarily unavailable, the watch retries the step, even after a restart.
- **Each notice about settling once.** The watch records each notice in `comment_settle_notices` before it posts. After a
  post whose answer it never got, or a daemon stopped there, it waits a minute and looks for the notice in the discussion.
  It posts again only if the notice isn't there. A notice the service refuses isn't tried again, and Discord then leaves
  the thread open.
- **Slack deletion starts only from the thread as the person left it.** Before the first deletion, the watch reads the
  thread again and checks that its messages are unchanged, the signal is still there and the tokens may delete every
  message. It deletes other people's messages first, then the bot's, then the message that started the thread. If Slack
  refuses one, the watch stops, says so and leaves the rest. Slack can't restore a deleted message, and the watch can
  miss a post made between its last read and a deletion.
- **Discord deletion is limited to the bot’s public thread and its original channel message.** Before archiving
  or deleting the thread, the bot checks ownership, the watched parent channel, both management permissions,
  and that the person’s signal is still in the thread. A reply after the signal or a locked or reopened thread stops
  deletion.
  The bot deletes a thread only after recording Discord’s confirmation that it archived the thread for this
  settlement. An existing archive or an archive whose confirmation was lost stays intact. The bot checks the
  original message in the watched channel again before deleting it. Discord handles the two deletions separately,
  so the original message can remain if the second request fails. Discord offers no conditional deletion, so the
  bot can miss activity between its final check and the request.
- **Where it keeps things:** `~/.jive/comment-watch/`, apart from skill refinement's: a database of what was found, told and
  posted, with the flag rules, the workflow engine's database and the harness log. It keeps unanswered requests in
  separate files until a reply lands. Delivery text and native or harness receipts stay until delivery, and drafts stay
  until posted or returned to the agent.
- **How its database is read and changed:** every query is built with [effect-qb](https://www.npmjs.com/package/effect-qb) from table definitions
  whose columns carry Effect schemas (`store/tables.ts`), and runs on Effect's SqlClient. Hand-written SQL lives only in
  the `*-migrations.ts` files, which Effect's migrator runs once each, in one transaction, when the database is opened. The other
  databases (PR Watch's jobs, the harness log, the feedback outbox) work the same way. A test in `database.test.ts` fails
  the build on SQL or a SQLite driver anywhere else.

**One page, two answering daemons.** `@ozyman42/confluence-review-loop` also answers `@clanker` on Confluence pages, from the
same account. A page watched by both gets two replies to each comment, so watch each page with one of them. Neither
checks the other.

The workflow is `src/internal/comment-watch/`, on the workflow platform: **Comment watch**, made of **Find comments**, **Deliver
comments**, **Post reply**, **Review thread title**, **Settle plan** and **Hand over feedback**. A kind of place is one implementation of `ICommentSource` (`source/interface.ts`), including how its conversations' titles are read and changed (`IConversationTitles`) and how its discussions are settled (`IConversationSettlement`, with `kept-open.ts` for those it only marks settled). A source only reports a discussion's posts, whether its thread is closed and the reactions on its first post and latest Done, and resolves or deletes it when told to, or names the permission it lacks; `settlement.ts` holds the one rule that decides what settles a discussion, `workflow/reconcile.ts` the one place that decides what a thread still needs, and the workflow posts every notice about settling, and everything the settings, the watch
commands and `skill-sync watching` know of it is one implementation of `ISourceKind` (`source/kind.ts`), listed in
`source/kinds.ts`: `google-doc/`, `github-pull-requests/`, `confluence-page/`, `discord-channel/`, `slack-channel/`, `jira/`, `linear/` and `github-projects/`.
How a delivery reaches an agent is one implementation of `IDispatcher` (`dispatch/interface.ts`) for each route, supplied
where the watch starts (`service.ts`): `dispatch/t3.ts` for T3, and `dispatch/drafting.ts` over a drafting session for
`native` (`dispatch/native.ts`), `custom` (`harness/`) and named Slack agents (`dispatch/slack.ts`).
The dispatch experiment (`dispatch/experiment.ts`) consults the feature flags service (`flags/`) only where the settings name a `t3` harness.

The commands of a Slack harness are a workflow of their own, **Answer harness command**, in `src/internal/harness-commands/`.

## Configuration

`~/.jive/skill-sync.jsonc` holds the endpoint, written on first run, what the machine watches (above)
where you add it, and `inferenceSubscriptions`. The comment watch tries subscriptions in file order.
Each entry names the provider whose CLI runs it (`claude` or `codex`), the account folder and the model.
You can use a folder name in the home directory or an absolute path.

```json
{
  "inferenceSubscriptions": [
    { "provider": "codex", "account": ".codex", "model": "gpt-6.2-sol", "resource": "writer4" },
    { "provider": "claude", "account": ".claude", "model": "claude-opus-5-5", "resource": "writer2", "connector": "Studio North" }
  ]
}
```

Skill refinement binds `writer1`, `writer2` and `writer3` to Claude and `writer4` to Codex. In the example,
Skill refinement tries the second Claude slot before Codex. Set the optional `resource` to keep an account
in a particular slot. Duplicate assignments or an incorrect provider or model leave that slot unbound.
For entries without `resource`, the daemon fills unassigned slots in file order by matching provider and model.
It assigns slots before checking for installed CLIs, so a missing CLI leaves a gap. Each group orders the
same slots independently. The daemon's start-up log names each entry left unbound and why: its model is not
offered by any step, it duplicates another entry's account, its CLI is not installed, or its connector name
is not allowed.

The optional `connector` is a public name visible in workflow reports and claims. Without one, `writer2`
appears as `Claude-2` even if it is the first available choice. Use a unique name of up to 48 letters, digits,
spaces, underscores or hyphens, starting with a letter or digit. Avoid personal details and account names.
The daemon rejects paths, addresses and reserved labels. If two bindings share a label, neither is offered.

The daemon follows the file while it runs. Saving it (in place, or as editors do, by renaming a new copy over it) applies
`commentWatch`, `harnesses`, `pullRequestWatch` and `inferenceSubscriptions` within about a second, by restarting the comment
watch, PR Watch and the harness commands, as `skill-sync watch` does. The log says what it applied:
`~/.jive/skill-sync.jsonc changed: restarted the watches on its new commentWatch`. `endpoint`, `exclude`, and the subscriptions
skill refinement runs on are read only when the daemon starts; the same line names each one changed and says it takes effect
when the daemon restarts. A file the daemon cannot use (broken JSONC, a setting a watch would refuse, no `endpoint`) changes
nothing: the daemon keeps the settings it had and logs why, starting
`~/.jive/skill-sync.jsonc changed, but the daemon cannot use it, so it keeps the settings it had:`.

Where the file names none, the daemon writes, as it starts, the order the machine ran in before: Claude on the account
skill refinement works from, the machine's other Claude accounts, then Codex where its CLI is installed. From then on the
file supplies the machine's accounts. A machine with no such account gets none written, and an empty order runs no agent
step: the comment watch still finds, delivers and posts, and Find lesson and skill refinement wait for a subscription. The daemon reads it when it starts, and the comment watch whenever it starts again
on a watch command. A subscription whose CLI is not installed is left out; a key misspelled or an entry missing a field
is refused, and the comment watch and skill refinement say why.
`~/.jive/skill-sync-token.json` holds this machine's device token, which only starts sessions, while it is signed in. It is an ordinary file,
so anything that can read your home directory can copy the token; signing out, or the server rejecting the
token, deletes it.

Each token is issued to one machine key, and the server records everything sent with it (folders, edits, account
readings) as that machine's. A token copied onto another computer, as when you copy part of
your home folder to a new one, is refused there, since that computer's Jive machine key is not the one it was issued to: the server answers that the token belongs to the machine it was issued to, and that
computer's daemon stops syncing and reporting, logs which machine the token belongs to, and answers `list`,
`add` and `logout` with the same explanation. Run `skill-sync login --id <id>` on it to sign it in as itself. Do not run
`skill-sync logout` there: it would revoke the other machine's token. The daemon refuses to, and so does the
server. The CLI reaches the daemon over `~/.jive/skill-sync.sock` (a named pipe on Windows),
which only your user can open.
