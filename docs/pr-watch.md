# PR Watch

Start with direct GitHub review requests. Each new match gets one thread in a watched channel, with a link to the PR and a brief in the thread. PR Watch does not submit reviews.

PR Watch is a workflow of its own. The skill-sync daemon starts and polls it beside [Comment watch](../README.md#comment-watch), which answers people's comments and has no part in PR Watch. If the destination channel is also a Comment watch source, a person can follow up in the thread and Comment watch answers. An agent reaches PR Watch the way it reaches any workflow, by [submitting an event](#open-threads-for-existing-review-requests). An error in one workflow's settings leaves the other running, except that PR Watch looks up each rule's destination in `commentWatch.sources`, so it can't start while `commentWatch` can't be read.

## Prepare the machine

1. Run `gh auth status` and `gh api user --jq .login` as the account running the daemon. Make sure that login can read the target repositories. Check that the agent drafting the brief can read the repository too. The daemon reads `~/.claude/skills/<skill>/SKILL.md` and falls back to built-in instructions if `pr-brief` is missing.
2. For Slack, follow [Connecting Slack](../README.md#comment-watch) in the README. Use the same internal app and workspace as Comment watch. Install the bot and user scopes listed there, invite the bot to the destination, and check the user can read it. Repeat the access check for any intake or harness channel. Store the token pair in **Skills & computers → Slack bot** or in the private file described in the README. PR Watch polls Slack and needs no Socket Mode token.
3. Use `~/.jive/skill-sync.jsonc`. If only `~/.jive/skill-sync.json` exists, it still works. Rename it to `skill-sync.jsonc` to migrate. If both exist, the daemon reads the JSONC file. Both accept line comments, block comments and trailing commas. Keep credentials outside this file.

## Watch direct requests

Merge these keys into the machine settings. Keep other settings and sources. If the destination is already watched, add the `id` to its existing source. Replace the example organization, Slack channel ID and T3 project ID.

```jsonc
{
  "harnesses": {
    "t3": { "kind": "t3", "project": "11111111-1111-4111-8111-111111111111" }
  },
  "commentWatch": {
    "harness": "t3",
    "slack": {
      "appId": "A0123456789",
      "teamId": "T0123456789",
      "botUser": "U0123456789",
      // "tokenFile": "comment-watch-slack-tokens-work",
    },
    "sources": [
      {
        "id": "review-briefs",
        "kind": "slack-channel",
        "channel": "C0123456789"
      }
    ]
  },
  "pullRequestWatch": {
    "pollSeconds": 60,
    "rules": [
      {
        "id": "org-reviews",
        "organization": "example-org",
        "needsMyReview": true,
        "needsTeamReview": false,
        "intakeChannels": [],
        "destination": "review-briefs",
        // "mention": "U0123456789",
        "onFirstRun": "recordExisting",
        "brief": { "skill": "pr-brief", "harness": "t3" },
        "draftReview": false
      }
    ]
  }
}
```

The optional `commentWatch.slack` block pins this machine to one Slack app, workspace and bot member. Use the app ID from Basic Information, the workspace ID and the bot’s Slack member ID. The same identity applies to Slack inputs, destinations, and harness requests. The harness’s own `botUser` names the agent that answers. Use a different member ID for it.

Keep the token pair in `~/.jive/comment-watch-slack-tokens` (mode `0600`) or set `tokenFile` to a separate filename such as `comment-watch-slack-tokens-work` under `~/.jive`. The dashboard uses the selected file too. Changing the configured app does not grant Slack permissions. Verify the app and reinstall it after scope changes.

Restart the daemon after migration or manual edits. Run `skill-sync watching` to check the destination and the latest GitHub scan. The match count includes existing requests recorded silently. Wait for the first successful scan, then request a review from the configured GitHub account on a new PR. Check the destination for its link and the thread for the brief.

- **Inputs** combine by union. `needsMyReview` matches explicit user review requests. A GitHub assignee alone does not qualify. `needsTeamReview` adds requests to your teams. `intakeChannels` adds open PRs linked in top-level messages in those Slack channels even without a review request. Intake reads top-level messages. Only open PRs in the configured organization and unarchived repositories qualify. Enable at least one input and keep the destination out of intake.
- **First scan** uses `recordExisting` to record current matches silently. Choose `includeExisting` before the first scan to post the backlog. Changing the option later does not replay recorded PRs. The daemon stores progress in `~/.jive/pr-watch/watch.db` and deduplicates by destination and PR ID. The run records and the workflow engine's database are in the same folder.
- **Destination** must match one uniquely named Slack or Discord channel in `commentWatch.sources` at startup. For Discord, use `"kind": "discord-channel"` and a quoted numeric channel ID. An optional `mention` is the reviewer's Slack member ID or quoted Discord user ID. Choose a channel whose members can see the PR details and request work from the harness.
- **Disable a rule** by commenting out its entire object, leaving `rules` as a valid array. Leave `draftReview` set to `false`. Poll intervals range from 10 to 86,400 seconds.

## Draft through Slack

A harness of kind `t3` drafts the brief in its T3 project, and PR Watch picks it up on a later poll. To ask a Slack agent such as Claude Tag to draft instead, add it to `harnesses` and change `brief.harness` to `"review-agent"`. Use a dedicated work channel and the agent's Slack member ID. Confirm it accepts mentions from your bot and can access the repository.

```jsonc
{
  "harnesses": {
    "t3": { "kind": "t3", "project": "11111111-1111-4111-8111-111111111111" },
    "review-agent": {
      "kind": "slack",
      "channel": "C0987654321",
      "botUser": "U0987654321",
      // "threadTs": "1700000000.123456",
    }
  }
}
```

Omit `threadTs` to open a work thread per request. Set it to the parent message timestamp to reuse one thread and serialize requests there. The daemon accepts a final response only from the configured bot in that thread, with the requested `FINAL-…` marker alone on the first line. A bot response cannot approve a plan.

Choose the two routes independently in `~/.jive/skill-sync.jsonc`.

- Set `commentWatch.harness` to `"review-agent"`, or run `skill-sync watch harness review-agent`, to assign **new conversations** on every source to `slack:review-agent`. Existing conversations keep their saved owner. Keep the harness defined and its Slack destination stable while work is pending.
- Set the rule’s `brief.harness` to `"review-agent"` to use that agent for **PR briefs**. Leaving it at `"t3"` sends automatic briefs to T3 even when conversations belong to Slack.

A named harness keeps the conversation through approval, rejection, retries and corrections.
Comment watch records a rejection without sending work to the agent. If a send is uncertain, the
daemon looks for the original request in Slack. It keeps the assignment even if the agent is offline.
Where `commentWatch.harness` is a `t3` harness, new conversations follow the dispatch split. Existing T3 conversations
stay on T3. The `native` and `custom` variants draft replies and use T3 for plan decisions.

## Open threads for existing review requests

You can request a thread for a PR that the first scan recorded silently. The agent in Slack can
inspect review requests and submit one event for several PRs, by
[posting commands](../README.md#let-a-slack-agent-use-the-workflows) in its harness channel.

1. Choose a rule that watches direct or team review requests. Set `commentWatch.harness` to
   `"review-agent"`, restart the daemon and start a new conversation, so that the Slack agent owns it.
   Everyone in the harness channel can see the rule names and samples of matching PRs that the agent
   reads there. Limit its members accordingly.
2. In a channel Comment watch reads, mention the watch bot and identify the PRs. For example, ask
   “@Clanker, open review threads for example-org/web#17 and example-org/api#3.”
   The agent can post `workflows_describe` to see the rules, latest scan and sample of delivery
   statuses. A failed scan leaves the current matches unknown.
3. Check that the plan names the right workflow, the `requestReviews` event, the rule and every
   selected PR. React to the plan with 👍 or reply `clanker APPROVED` in the thread. Use 👎 to reject
   it. Comment watch acknowledges the approval and sends the plan to the assigned agent.
4. The agent posts the command below, with the ID from `workflows_list` and the request ID the
   approved turn gave it. You can also ask the agent for this directly in the harness channel, where no
   plan or approval comes first.

```
workflows_submit_event panda.pr-watch requestReviews review-threads-1
{
  "ruleId": "org-reviews",
  "urls": [
    "https://github.com/example-org/web/pull/17",
    "https://github.com/example-org/api/pull/3"
  ]
}
```

PR Watch accepts 1–20 distinct canonical GitHub PR URLs per event. It checks every selection against
current direct or team review requests for the configured account before queuing any work. A Slack
intake link alone does not qualify. Request a new plan if the selection or rule changes.

The result includes a task ID and a delivery record for each PR. PR Watch reuses existing threads and
active jobs for the same destination and PR. **Publish PR brief** opens missing threads and rechecks
eligibility and the PR revision before posting each brief. A thread can appear while its brief is
pending. During the approved turn, the agent can post the same command again, with the same request ID
and fields, to read updated thread links. Corrections and reminders only request a report on the existing work.

## Verify routing and delivery

1. Run `skill-sync watching`. If PR Watch can't start, it prints `PR Watch is not running:` with the reason. With `--json`, PR Watch's state is under `prWatch`. Check the rule ID, destination, GitHub login, last successful scan and match count. The `via` value names the brief writer. The count includes silent matches.
2. In a new destination conversation, check the plan’s **Harness** line for `slack:review-agent`. Check the configured work channel for the request and the bot’s matching marked reply. A rejected plan should start no work. A correction should ask for revised wording only.
3. For an approved selection, look for a result per PR. Follow each confirmed thread link or check the destination if the link is pending. An existing thread should be reused. Check for the actual brief in each thread. A queue acknowledgement alone does not confirm publication. If a reply is missing, inspect **Comment watch → Deliver comments → Tell** and the original Slack work thread. Leave the delivery records intact.

To check the saved owner even when a rejection produces no reply, match the Slack message URL to the recent events in this read-only query. The request and its verdict should show the same `slack:review-agent` assignment.

```sh
sqlite3 -readonly ~/.jive/comment-watch/comment-watch.db "
  SELECT c.url, c.kind, a.assignment
  FROM comments c
  LEFT JOIN comment_routes r ON r.key = c.key
  LEFT JOIN comment_conversations a ON a.conversation = r.conversation
  WHERE c.source = 'slack' AND c.found = 'queued'
  ORDER BY c.found_at DESC LIMIT 20"
```
