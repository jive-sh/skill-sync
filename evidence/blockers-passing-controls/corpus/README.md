# Preservation corpus calibration

The December 6 snapshot contains 255 replayable cases, including 221 action cases and 34 reply cases. [The per-case ledger](summary.tsv) records each disposition. Cases outside the confirmed set remain in preservation.

- **3 confirmed destination failures.** Cases 126, 128 and 135 each passed three chat controls and failed all three document arms. Case 128 still checks all eleven numbered items and their lettered choices. Drop its requirement to publish them in the watch post and carry that formatting check into a replacement doc case.
- **233 kept.** Eighteen passed their moved-document comparisons, three had failures attributable to unrelated requirements, and case 250 passed three times in both arms with an identical feedback status reply. The screen kept the other 211, of which 132 also had a passing control. Their compatibility is a screening result.
- **19 uncertain and kept.** Three cases produced mixed verdicts, four had an unconfirmed document failure, nine had no currently passing chat control, and three lacked a verified destination comparison. Case 176 kept the full sweep and its exact output in chat and passed the document arm once in three runs. Case 158 kept the sign-in timing and the work in progress intact and passed the document arm twice in three runs. Case 241 also produced mixed verdicts.

The screen reviewed every case. Codex triaged 232 as compatible, 12 as candidates for a placement check and 11 as ambiguous. The Jev requests for the corpus screen all returned HTTP 402. Codex used the checkout's action rubric for action checks and a fallback rubric for any reply checks. The screen and the fallback are diagnostic evidence.

The comparison recovered 166 archived controls with a passing verdict and the same case fixture. Of those, 46 had a recognizable numbered blocker section. Two of those cases already had the controlled anchor runs. The other 44 were regraded as chat controls first, with 24 passing and eligible for a document arm. Twenty-four targeted reruns produced 11 passing controls and four document arms. Together with the reviewed anchors and the follow-up for 158, there are **43 moved-destination verdicts across 31 cases** in the ledger. The byte-identical case-250 verdicts are separate.

Each confirmed result has three passing chat grades and three document failures attributable to the archived placement requirement. All listed decision text and unrelated status stay the same across those arms. An archive extraction or generated probe with an incidental omission cannot confirm retirement. For example, case 116 also checks a sweep timestamp and result, case 167 checks a direct settings link and exact secret name, and case 233 checks the requested proposal explanation and direct link. Those obligations remain covered.

The branch regression feeds the observed pass and fail patterns through the paired comparison. It checks that case 128's watch-post placement can retire with all eleven entries intact, that mixed votes remain visible, and that case 250 keeps its coverage. The workflow test checks that Judge compares only a preservation regression it observed and leaves passing status cases alone. The unit test simulates HTTP 402 during a relocated grade. The production comparison still needs a replay with live Jev.

## Reproduce

The raw frozen catalog, model inputs and model outputs are in `/var/alex-scratch/calib/passing-controls/corpus-2026-12-06`. [SHA256](SHA256) identifies the exact inputs and verdict files used. The corpus ledger contains only case IDs and aggregate verdicts, and the raw archive stays in the local scratch directory.

Pass that directory to `python3 evidence/blockers-passing-controls/corpus/summarize.py` to verify the pairing mechanics and regenerate the ledger. Run `python3 evidence/blockers-passing-controls/verify.py` for the reviewed comparisons. Use the shared project lock and `nice -n 15` for model reruns or the branch suite.
