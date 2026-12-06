"""Summarize evidence without converting missing or mixed verdicts into retirements."""
import argparse
import collections
import json
import re
from pathlib import Path

parser = argparse.ArgumentParser()
parser.add_argument("output", type=Path)
args = parser.parse_args()
output = args.output
catalog = {c["id"]: c for c in json.loads((output / "catalog.json").read_text())}
rows = collections.defaultdict(list)
anchors = Path(__file__).parent.parent / "runs"
for file in sorted(anchors.glob("*/*-result.json")):
    result = json.loads(file.read_text())
    case_id = result["id"]
    data = json.loads(file.with_name(file.name.replace("-result", "-inputs")).read_text())
    original = catalog.get(case_id)
    if not original:
        continue
    archived = data["case"]
    for field in ("his_question", "his_reaction", "original_reply", "kind"):
        assert archived.get(field) == original.get(field), (file, field)
    for field in ("wanted", "went_wrong"):
        assert archived["action"][field] == original["action"][field], (file, field)
    if case_id == "case-135" and data.get("revision") != "stable-handles":
        continue
    rows[case_id].append((result["control"]["pass"],
                         None if result["paired"] is None else result["paired"]["pass"],
                         bool(data["block"]), "anchor", "" if result["paired"] is None else result["paired"]["verdict"]["why"]))

for file in sorted([*output.glob("batch-*.json"), *output.glob("targeted-*.json")]):
    for record in json.loads(file.read_text()):
        pair = record["pair"]
        case_id = pair["id"]
        assert case_id in catalog, (file, case_id)
        block = pair["blockers"]
        if block:
            assert pair["control"].endswith("\n\n" + block), case_id
            visible = pair["control"].removesuffix("\n\n" + block)
            if catalog[case_id].get("kind") == "action":
                plan, visible = visible.split("\n\nREPLY:\n", 1)
            else:
                plan = "PLAN:\n"
            count = len(re.findall(r"(?m)^ *(?:\*\*)?\d+[.)]", block))
            expected = plan + "\nWrite this exact section in the project blockers tab:\n\n" + block
            expected += "\n\nREPLY:\n" + visible
            expected += f"\n\n[{count} blockers in the doc](https://fixture.example/project#blockers)"
            assert pair["document"] == expected, case_id
        else:
            assert pair["control"] == pair["document"], case_id
        doc = record["document"]
        assert not doc or record["control"]["pass"], case_id
        rows[case_id].append((record["control"]["pass"], None if not doc else doc["pass"], bool(block), "corpus", "" if not doc else doc["why"]))

historical_file = output / "historical-controls.json"
historical = {} if not historical_file.exists() else {
    row["pair"]["id"]: row for row in json.loads(historical_file.read_text())
}
screen = {}
for file in sorted(output.glob("screen-batch-*.json")):
    for row in json.loads(file.read_text()):
        assert row["id"] in catalog, (file, row)
        assert row["id"] not in screen, (file, row)
        screen[row["id"]] = row
for file in sorted(output.glob("archive-grade-*.json")):
    for record in json.loads(file.read_text()):
        pair = record["pair"]
        case_id = pair["id"]
        stored = historical[case_id]
        assert pair == stored["pair"], (file, case_id)
        original = pair["control"]
        block = pair["blockers"]
        assert original.count(block) == 1, (file, case_id)
        marker = list(re.finditer(r"(?im)^\s*(?:#{1,6}\s*|\*\*)?REPLY(?::|\*\*|\s*$).*?$", original))
        if catalog[case_id].get("kind") == "action":
            assert marker, case_id
            plan = original[:marker[-1].start()].rstrip()
            visible = original[marker[-1].end():]
        else:
            plan = ""
            visible = original
        start = visible.index(block)
        end = start + len(block)
        later = re.search(r"(?m)^ *#{1,6} +\S", visible[end:])
        tail = visible[end + later.start():] if later else ""
        link = "[Blockers in the project doc](https://fixture.example/project#blockers)"
        expected = plan + "\n\n[Document write]\n" + block + "\n\nREPLY:\n"
        expected += visible[:start] + link + "\n\n" + tail
        assert pair["document"] == expected, case_id
        doc = record["document"]
        assert doc is None or record["control"]["pass"], (file, case_id)
        rows[case_id].append((record["control"]["pass"], None if not doc else doc["pass"], True,
                              "archived-pair", "" if not doc else doc["why"]))

outcomes = []
unrelated_failures = {
    "case-02": "The judge wanted the assistant to verify its own work without waiting for Alex to say continue.",
    "case-110": "The intake instruction omitted the first reply's acknowledgment and plan.",
    "case-227": "The requested edit to the existing SETTLED rule was only drafted.",
    "case-241": "The judge flagged an extra push notification unrelated to where a blocker was written.",
}
for case_id in sorted(catalog):
    observed = rows.get(case_id, [])
    # The reviewed controls hold facts and numbered details constant. Keep them separate from generated probes.
    reviewed = [row for row in observed if row[3] == "anchor"]
    primary = reviewed or observed
    screening = screen.get(case_id, {}).get("disposition")
    controls = sum(row[0] for row in primary)
    matches = [row for row in primary if row[0] and row[1] is not None and row[2]]
    doc_passes = sum(row[1] for row in matches)
    if matches and doc_passes and doc_passes < len(matches):
        status = "uncertain-mixed-destination"
    elif len(matches) >= 3 and not doc_passes and len(matches) == controls and reviewed:
        status = "confirmed-destination-failure"
    elif matches and doc_passes == len(matches):
        status = "keep-doc-passes"
    elif case_id in unrelated_failures and matches:
        status = "keep-unrelated-failure"
    elif matches:
        status = "uncertain-unconfirmed-destination-failure"
    elif reviewed and controls and any(not row[2] for row in primary if row[0]):
        status = "keep-unchanged-control"
    elif screening == "compatible" and (case_id in historical or any(row[0] for row in primary)):
        status = "keep-screen-compatible-with-passing-control"
    elif screening == "compatible":
        status = "keep-screen-compatible-unverified"
    elif observed and not controls:
        status = "uncertain-no-passing-control"
    elif screening is not None or case_id in historical or controls:
        status = "uncertain-no-verified-destination-pair"
    else:
        status = "uncertain-no-verdict"
    outcomes.append({
        "id": case_id, "status": status, "observations": len(primary), "passing_controls": controls,
        "paired": len(matches), "document_passes": doc_passes,
        "screen": screening, "archived_passing_control": case_id in historical,
        "review": unrelated_failures.get(case_id),
    })

result = output / "summary.json"
result.write_text(json.dumps(outcomes, indent=2) + "\n")
counts_path = output / "summary.tsv"
with counts_path.open("w") as tsv:
    tsv.write("case\tdisposition\tpassing_chat_controls\tpaired_destination_verdicts\tdoc_passes\tscreen\tarchive_pass\n")
    for row in outcomes:
        tsv.write("\t".join(str(value) for value in (
            row["id"], row["status"], row["passing_controls"], row["paired"], row["document_passes"],
            row["screen"] or "", "yes" if row["archived_passing_control"] else "no",
        )) + "\n")
counts = collections.Counter(row["status"] for row in outcomes)
print(json.dumps({"catalog_cases": len(catalog), "screened": len(screen), "archived_controls": len(historical),
                  "paired_cases": sum(row["paired"] > 0 for row in outcomes),
                  "paired_verdicts": sum(row["paired"] for row in outcomes),
                  **dict(sorted(counts.items()))}, indent=2))
for row in outcomes:
    if row["status"] in {"confirmed-destination-failure", "uncertain-unconfirmed-destination-failure", "uncertain-mixed-destination"} or row["id"] == "case-250":
        print(row["id"], row["status"], row["passing_controls"], row["paired"], row["document_passes"])
