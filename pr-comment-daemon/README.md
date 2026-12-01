# pr-comment-daemon

A daemon on Alex's Mac that wakes T3 threads when something happens. It is a Jive daemon: `bun run install:local`
builds it with `jive-abstract-library` and registers it to start at login. It logs to
`~/.jive/logs/jive-daemon._.pr-comment-daemon.pr-comment-daemon.<digest>.log`. It is never published.

## The protocol

Each step is marked **decided** (built, and Alex has approved it), **in effect** (built as a default, waiting for
Alex's review) or **proposed** (not built).

The daemon is on: it was reinstalled with the cheap poll below on 2026-11-06 at 08:50 local time. The Event loop
thread's 30-minute sweep no longer needs to count comments on its watched PRs by hand.

It also still runs the open-PR poll for the page in `app/`, which costs 9 GraphQL points per tracked person every 10
minutes (measured 2026-11-06), so about 54 points for the six people tracked today.

### When Alex comments on one of his PRs

1. **In effect.** Every 30 seconds, the daemon checks every open PR authored by the signed-in GitHub account, in any repo
   (`src/thread-prompts/pr-comments.ts`). Alex's GitHub account gets 5,000 GraphQL points an hour, shared with every
   agent's `gh`, and reading every PR's comments cost 398 points a poll, so the check is cheap instead:
   - Each poll reads only each open PR's `updatedAt`, and the reactions on each open plan (an agent's
     plan reply, step 6, with no 👍 or 👎 from Alex yet). That costs 1 point (measured 2026-11-06 with GitHub's
     `rateLimit { cost }`, which the daemon logs for every poll).
   - It reads a PR's comments, reviews and reactions only when the PR's `updatedAt` changed, and reads all of them
     when it starts: 157 points for 10 PRs.
   - Plans are read on their own because a reaction doesn't change `updatedAt`: on
     [microsoft/vscode#14444](https://github.com/microsoft/vscode/issues/14444), `updatedAt` is 2022-08-04 while a
     comment reaction is from 2024-12-23.
   - GitHub can't push these events instead: it sends no webhook for reactions, and creating a repo webhook needs
     admin on the repo, which a contributor's account usually doesn't have on the repos it
     opens PRs in.
2. **Decided.** It keeps comments written by the signed-in account after the watch started whose
   text starts with `Hey clanker:` (any capitalization; Alex, 2026-11-06: "Actually let's have it be cute. It can be
   "Hey clanker: ""). Every other comment of his is for people and is ignored, and so is any review he hasn't
   submitted yet. It also keeps his 👍 or 👎 on an agent's plan (step 6).
3. **Decided.** Before delivering a new `Hey clanker:` comment, the daemon reacts 👀 to it, which tells Alex an agent
   has it, like a person saying they're taking a look. It removes the 👀 once an agent has replied in that comment's
   conversation (step 6): for a line comment, a `🤖:` reply in its review thread posted after it; for a top-level
   comment or review summary, a `🤖:` PR comment posted after it that links it. The daemon works this out from
   GitHub on every poll and stores nothing for it (Alex, 2026-11-06: "Basically the eye emoji means daemon has
   received it and a reply is being worked on").
4. **In effect.** It records the batch in Convex (`threadPrompts` table) and POSTs it to the webhook of the
   "Thread prompt router" T3 thread. Each batch is posted once; a crash re-posts it under the same id, and T3 drops
   the duplicate.
5. **Decided.** Each PR gets its own T3 thread, titled with the repo and PR number (`repo#123`), so it keeps the
   context of what it's working on across all of Alex's comments (Alex, 2026-11-06: "There should be a dedicated T3
   thread per PR if any feedback does come. That way the thread maintains context about what it's working on"). The
   router thread sends the message to that thread. On a PR's first feedback, the router launches the thread, and
   its brief points it at the thread that opened the PR, for the PR's goal, checkout and decisions. When no thread
   opened the PR, the router also marks the batch "unowned" in Convex. The router's steps are the prompt of its T3
   webhook task.
6. **Decided.** Each comment thread on the PR is its own conversation with the agent, and several can run at once
   (Alex, 2026-11-06: "The idea here is that I comment A THREAD ON THE PR AND THE AGENT POSTS A REPLY TO MY
   COMMENT", "The whole idea is that I can have multiple conversations at once with an agent"). The owning thread
   receives each comment's link, text, and file and line, plus the `gh` command that replies in that comment's
   conversation. For each one it reads the whole conversation on GitHub, then replies there:
   - A question gets its answer.
   - A comment that asks for a change gets a plan, its text starting `**Plan**` right after the reply's opening, and
     nothing changes yet. Alex reacts 👍 to the plan to approve it, and the thread makes and pushes the change. He
     reacts 👎 to reject it, and the thread changes and posts nothing until his next `Hey clanker:` comment in that
     conversation (Alex, 2026-11-06: "If a change is involved it writes **Plan** at the start of its message and then
     if I give a thumbs up react to the plan it does it and if I give a thumbs down it waits for my feedback").
   - **Decided.** Before delivering Alex's 👍, the daemon itself replies `🤖: Plan is approved, working on it...` in
     the plan's conversation, following the reply rules below: under the review thread's first comment, or, for a
     top-level plan, as a new PR comment opening with `🤖:` and the plan's link. Once the change is pushed, the thread
     edits that reply so its whole text becomes `🤖: Done in <commit link>` plus one sentence on what changed, and
     posts no new "Done in" reply. The delivery gives the thread the acknowledgement's id and the `gh api -X PATCH`
     command that edits it (Alex, 2026-11-06: "after a thumbs up is received on a plan, we can have a comment from the
     agent "plan is approved working on it..." with that robot emoji prefix, and then once it's done, the comment gets
     updated with the Done on text", and "So the agent actually isn't involved in that initial ack of a plan
     approval, that's deterministic").
     - Like the 👀, the daemon works this out from GitHub on every poll and stores nothing. The acknowledgement ends
       with a hidden line, `<!-- pr-comment-daemon: plan approval <id of Alex's 👍> -->`, which GitHub doesn't render and
       the thread keeps in its edit. Before posting, the daemon looks for that line, so a crash or restart never posts a
       second acknowledgement. The line also stops the daemon from reading the acknowledgement, before or after the
       edit, as a plan or as an answer to one of Alex's comments.
     - If posting fails, the 👍 isn't delivered yet; the next poll reads the PR again and posts or finds the
       acknowledgement then.
   - **In effect.** A plan is always its own reply, starting `🤖: **Plan**`, and never shares a reply with an answer
     or goes into a "Done in"; a turn that has an answer and a plan posts two replies. The daemon still treats a reply as a plan when any of
     its lines starts with `**Plan**`, because agents have posted combined replies, and Alex's 👍 on one
     (2026-11-06) was never delivered while only a reply starting with `**Plan**` counted.
   - Every reply starts with `🤖:` so readers see it isn't from Alex (Alex, 2026-11-06: "It should have an explicit
     marker, like a robot emoji then a colon at the start of its reply"); it never starts with `Hey clanker:`, so
     the daemon never treats it as an order.
   - A line comment's reply goes into its review thread, under the thread's first comment, since GitHub accepts
     replies only there, and opens with `🤖:`. A top-level comment or review summary gets a new PR comment, since
     GitHub doesn't thread those, and it opens with `🤖:` and that comment's link, so Alex and the daemon can see
     which comment it answers (`🤖: <comment link> **Plan**` for a plan).

### When another thread's run ends

1. **In effect.** Every 20 seconds, the daemon reads T3's state database (read-only) for this project's threads
   (`src/thread-prompts/thread-runs.ts`).
2. **In effect.** It reports a run that completed or failed, a run waiting on a request, and a pending approval or
   question. It never reports run starts, interrupted or cancelled runs, the Event loop thread itself, the Command
   Thread (whose runs the Event loop thread causes), the daemon's own threads (`ignoredThreadIds`) or the router thread.
3. **In effect.** Everything found in one poll goes to the Event loop thread, through the router, as one message with
   one line per event: `<thread title> | run <n> <status>` or `<thread title> | pending <kind>`. Nothing goes to the
   Command Thread.

## Decisions for Alex

1. **What a thread does on GitHub after acting on your comment.** Decided 2026-11-06: it replies in the comment's
   conversation, and a change waits for your 👍 on its plan (the protocol, step 6).
2. **How the daemon tells an agent's post from yours**, since agents' `gh` runs as your account. Decided 2026-11-06:
   agent replies start with `🤖:`, and only your comments starting with `Hey clanker:` are orders (the protocol,
   steps 2 and 6). The other option, agents posting through a separate GitHub account or GitHub App, needs a new
   credential, and creating one is your decision.
3. **Which PRs are watched.** Default in effect: **a**.
   - **a.** Every open PR authored by the signed-in account.
   - **b.** Only PRs linked to a T3 thread.
4. **Live tests on shared PRs.** Decided: nothing is posted on GitHub in your name, test comments included, until
   you have seen the exact text and said yes.

## Configuration

- `package.json` `githubOrg`: the GitHub org whose open PRs the open-PR poll tracks. The `--org` flag overrides it.
- `package.json` `githubTeams` and `githubUsers`: the teams whose members are tracked, and each login's display name.
- `package.json` `threadRunWatch`: the T3 project, the thread that is told (`notifyThreadId`), and the threads never
  reported on (`ignoredThreadIds`).
- `.t3-webhooks.json` (gitignored, because a webhook URL is its own credential): the router thread's id and webhook
  URL, plus optional per-thread webhooks that skip the router.
- `.github-token`, `jev-token`, `.env.local`: unchanged from the open-PR poll.
