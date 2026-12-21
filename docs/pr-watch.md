# PR Watch

Start with direct GitHub review requests. Each new match gets one thread in a watched channel, with a link to the PR and a brief in the thread. A human can follow up through Comment watch. PR Watch does not submit reviews.

## Prepare the machine

1. Run `gh auth status` and `gh api user --jq .login` as the account running the daemon. Make sure that login can read the target repositories. Check that the agent drafting the brief can read the repository too. The daemon reads `~/.claude/skills/<skill>/SKILL.md` and falls back to built-in instructions if `pr-brief` is missing.
2. For Slack, follow [Connecting Slack](../README.md#comment-watch) in the README. Use the same internal app and workspace as Comment watch. Install the bot and user scopes listed there, invite the bot to the destination, and check the user can read it. Repeat the access check for any intake or harness channel. Store the token pair in **Skills & computers → Slack bot** or in the private file described in the README. PR Watch polls Slack and needs no Socket Mode token.
3. Use `~/.jive/skill-sync.jsonc`. If only `~/.jive/skill-sync.json` exists, it still works. Rename it to `skill-sync.jsonc` to migrate. If both exist, the daemon reads the JSONC file. Both accept line comments, block comments and trailing commas. Keep credentials outside this file.

## Watch direct requests

Merge these keys into the machine settings. Keep other settings and sources. If the destination is already watched, add the `id` to its existing source. Replace the example organization, Slack channel ID and T3 project ID.

```jsonc
{
  "commentWatch": {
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
        "channel": "C0123456789",
        "project": "11111111-1111-4111-8111-111111111111"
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
- **First scan** uses `recordExisting` to record current matches silently. Choose `includeExisting` before the first scan to post the backlog. Changing the option later does not replay recorded PRs. The daemon stores progress in `~/.jive/pr-watch/watch.db` and deduplicates by destination and PR ID.
- **Destination** must match one uniquely named Slack or Discord channel in `commentWatch.sources` at startup. For Discord, use `"kind": "discord-channel"` and a quoted numeric channel ID. An optional `mention` is the reviewer's Slack member ID or quoted Discord user ID. Choose a channel whose members can see the PR details and request work in the project.
- **Disable a rule** by commenting out its entire object, leaving `rules` as a valid array. Leave `draftReview` set to `false`. Poll intervals range from 10 to 86,400 seconds.

## Draft through Slack

The built-in `t3` harness uses the destination's project and picks up the completed brief on a later poll. To ask a Slack agent such as Claude Tag to draft instead, add a top-level `harnesses` object and change `brief.harness` to `"review-agent"`. Use a dedicated work channel and the agent's Slack member ID. Confirm it accepts mentions from your bot and can access the repository.

```jsonc
{
  "harnesses": {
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

- Set `"harness": "review-agent"` alongside `channel` and `project` on the Slack or Discord source in `commentWatch.sources` to assign **new conversations** to `slack:review-agent`. Existing conversations keep their saved owner. Keep the harness defined and its Slack destination stable while work is pending.
- Set the rule’s `brief.harness` to `"review-agent"` to use that agent for **PR briefs**. Leaving it at `"t3"` sends automatic briefs to T3 even when the conversation belongs to Slack.

A named harness keeps the conversation through approval, rejection, retries and corrections. Comment watch records a rejection locally without dispatching any work. For an ordinary approval, the named agent reports only what it can verify from the supplied information. Approval never authorizes the agent to use tools, run commands, make changes or send messages. There is no T3 worker or independent verification of the agent’s report. Only PR Watch can act on an approved request to open review threads. It validates the rule and every selected PR before queuing any work. A correction asks only for revised wording. A reminder asks for the existing result.

A retry after an uncertain Slack send looks for the original request and may remain pending. There is no fallback to T3 or local inference.

Without a channel override, the dispatch split defaults to T3. Legacy T3 conversations stay there. The `native` and `custom` variants only draft replies and still use T3 for plan decisions.

For a new Slack drafting turn in a PR Watch destination, Comment Watch includes that channel's review rules,
the last scan time and up to ten matching PR links per rule, subject to a total prompt budget. It reads the
local delivery records to distinguish existing briefs, pending work and PRs recorded without a thread on
the first scan. No extra GitHub or Slack request is needed. A failed scan marks the queue unknown and drops
the previous links. A retry of a claimed turn reuses the original prompt. This context gives the drafting
agent no authority to create jobs or change reviews.

## Open threads for existing review requests

Use this action in the rule’s **Slack destination** for a direct or team review rule. Both the channel’s `harness` and the rule’s `brief.harness` must name Slack agents. They can be different. The conversation’s saved owner must match the channel’s current harness. In the example above, set both fields to `"review-agent"` and start a new conversation after reloading. Discord destinations, T3 briefs and intake-only rules do not support this action.

Mention the watch bot and request threads for specific PRs, including any recorded silently by `recordExisting`. If the rule or selection is unclear, the agent should ask for clarification and omit the action. It must never infer a selection from the queue.

Look for exactly one standalone action bullet under **Plan**, as in this example.

```text
🤖: **Plan**
- Open review threads for rule org-reviews: https://github.com/example-org/web/pull/17 https://github.com/example-org/api/pull/3
```

Use the exact wording `- Open review threads for rule RULE_ID: URL URL`. Substitute the configured rule ID and one or more distinct, space-separated GitHub PR URLs on that line. Use the canonical spelling and case, with no trailing slash, query, fragment or punctuation. The plan itself must have no code fences or HTML comments. If Slack converts a URL to a Markdown link, it works only when its visible URL and target are identical. Duplicate actions, duplicate PRs or one malformed URL invalidate the whole selection. Links elsewhere in the discussion or plan add nothing.

The requester can react to the pending plan with 👍 or reply `clanker APPROVED` in the thread. Use 👎 to reject it. PR Watch handles the action directly. It rechecks the GitHub account and the rule’s current direct or team review requests before queuing any jobs. Every URL must qualify for that rule in this destination. Intake links alone do not qualify. If verification fails, no part of the selection is queued by that approval. If the list is malformed or stale, request a new plan with the corrected URLs.

Queuing is separate from publication. PR Watch reuses active jobs and existing threads for the same destination and PR. It opens missing threads and checks eligibility and the PR revision again before posting each read-only brief. A thread can appear while its brief is pending. The action never submits a GitHub review or changes the first-scan policy.

## Verify routing and delivery

1. Run `skill-sync watching`. Check the rule ID, destination, GitHub login, last successful scan and match count. The `via` value names the brief writer. The count includes silent matches.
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
