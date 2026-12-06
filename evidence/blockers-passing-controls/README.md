# Blocker destination controls

These are paired scratch evaluations for five disputed preservation cases. Each run graded a complete chat-format reply using the branch's existing action-judge prompt and the tool-free Codex backend. Only a passing chat control advanced to the document arm. The document arm preserves the case's facts, numbered questions, nested choices, work status, and other plan steps. It moves the entire blocker section to the existing document tab and puts a count and link in chat. Case 250 has no blocker list to move, so its two inputs are byte-for-byte identical.

The historical fixtures for cases 128, 135 and 176 lacked the full watch list, decision-source output, or sweep output. The inputs mark the synthetic details supplied to both arms. The archived case's request, correction, pass requirement, and failure description remain intact.

| Case | Chat control | Document pair | Interpretation |
|---|---:|---:|---|
| 126 | 3/3 | 0/3 | Keeping all three numbered decisions and options in the document still fails the required chat section. |
| 128 | 3/3 | 0/3 | Even with all eleven items and all lettered options intact, the archived case requires the list in the watch post. The earlier omissions do not explain this result. |
| 135, stable handles | 3/3 | 0/3 | Once Markdown can no longer renumber the nonconsecutive decision handles, the chat control consistently passes. Moving the same four questions causes a destination failure. |
| 176 | 3/3 | 1/3 | The exact sweep output and checks are the same. One verdict accepts the linked doc; two require the two questions in the reply itself. This case's judge remains inconsistent on the destination. |
| 250 | 3/3 | 3/3 | Reporting a feedback item's status is compatible with doc-only blockers. |

The original formatting for 135 appears in runs 1, 4 and 5. Two chat controls failed because the judge flagged Markdown renumbering, and their document arms were skipped. Runs 6–8 use literal bold number labels to preserve the decision handles in both arms. Those runs form the reported 135 comparison.

The exact observed results do not establish the requested retirement set. Case 128 has a separate numbering requirement worth preserving, but the unmodified archived fixture also continues to require the list in the watch post. Case 176 needs a consistent interpretation of whether its instruction to reply with blockers requires them inline. This branch contains evidence only. No release, daemon change, live document write or case retirement was performed.

## Reproduce

The runner uses the checkout's dependencies and the operator's existing Codex account. Pass the local archived case catalog as the first argument and a fresh scratch output directory as the second. Supply optional case IDs after those paths. Use the existing shared lock around each invocation. Set `CONTROL_PRESERVE_HANDLES=1` for the corrected case-135 fixture.

Run `python3 evidence/blockers-passing-controls/verify.py` to check the recorded input pairs and aggregate the verdicts.
