# PR Watch

Start with direct GitHub review requests. Each new match gets one thread in a watched channel, with a link to the PR and a brief in the thread. A human can follow up through Comment watch. PR Watch does not submit reviews.

## Prepare the machine

1. Run `gh auth status` and `gh api user --jq .login` as the account running the daemon. Make sure that login can read the target repositories. Check that the T3 project can read the repository. The daemon reads `~/.claude/skills/<skill>/SKILL.md` and falls back to built-in instructions if `pr-brief` is missing.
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

Omit `threadTs` to open a work thread per request. Set it to the parent message timestamp to reuse one thread and serialize requests there. The daemon asks for a marked final response and accepts it only from the configured bot in that thread. If the agent fails to respond, there is no fallback to local inference. The agent's answer is draft text and cannot approve work.

For a new Slack drafting turn in a PR Watch destination, Comment Watch includes that channel's review rules,
the last scan time and up to ten matching PR links per rule, subject to a total prompt budget. It reads the
local delivery records to distinguish existing briefs, pending work and PRs recorded without a thread on
the first scan. No extra GitHub or Slack request is needed. A failed scan marks the queue unknown and drops
the previous links. A retry of a claimed turn reuses the original prompt. This context gives the drafting
agent no authority to create jobs or change reviews.


To route new follow-up conversations separately, set `"harness": "review-agent"` on the Slack or Discord entry in `commentWatch.sources`. Existing conversations keep their original assignments. Leave the harness name defined until they finish. Approvals and control messages still use T3.
