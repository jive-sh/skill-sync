"""Recover exact-case historical passing replies without re-generating unrelated work."""
import json
import re
import sys
from pathlib import Path

out, history = map(Path, sys.argv[1:])
catalog = {c["id"]: c for c in json.loads((out / "catalog.json").read_text())}
records = {}
block_heading = re.compile(r"(?im)^ *(?:#{1,6} +|\*\*)?blocked on you\b[^\n]*$")
later_heading = re.compile(r"(?m)^ *#{1,6} +\S")

def normalized(case):
    # Retirement annotations change independently of the fixture the writer saw.
    return {k: v for k, v in case.items() if k != "supersession"}

def pair_for(reply, case):
    if case.get("kind") == "action":
        marker = list(re.finditer(r"(?im)^\s*(?:#{1,6}\s*|\*\*)?REPLY(?::|\*\*|\s*$).*?$", reply))
        if not marker:
            return None
        start = marker[-1].end()
    else:
        start = 0
    match = block_heading.search(reply, start)
    if not match:
        return None
    later = later_heading.search(reply, match.end())
    end = later.start() if later else len(reply)
    payload = reply[match.start():end].rstrip()
    if not re.search(r"(?m)^ *\d+[.)] ", payload):
        return None
    repl = "[Blockers in the project doc](https://fixture.example/project#blockers)"
    visible = reply[start:match.start()] + repl + "\n\n" + reply[end:]
    original_plan = reply[:start].rstrip() if start else ""
    if start:
        original_plan = reply[:marker[-1].start()].rstrip()
    return {"id":case["id"], "control":reply,
            "document":original_plan + "\n\n[Document write]\n" + payload + "\n\nREPLY:\n" + visible,
            "blockers":payload}

for folder in sorted(history.iterdir(), key=lambda item: item.name, reverse=True):
    for judged_file in sorted(folder.glob("judged*.json"), reverse=True):
        try:
            rounds = json.loads(judged_file.read_bytes())
            passed = {(v["caseId"],v["version"],v["sample"]): v
                      for v in rounds["judged"] if v["pass"] and v["caseId"] in catalog}
            if not passed:
                continue
            file = judged_file.with_name(judged_file.name.replace("judged","replies",1))
            for replay in json.loads(file.read_bytes()):
                c = replay["case"]
                case_id = c["id"]
                result = passed.get((case_id,replay["version"],replay["sample"]))
                if not result or normalized(c) != normalized(catalog[case_id]):
                    continue
                pair = pair_for(replay["reply"],c)
                if case_id in records and (not pair or records[case_id]["pair"]["blockers"]):
                    continue
                records[case_id] = {
                    "pair":pair or {"id":case_id,"control":replay["reply"],"document":replay["reply"],"blockers":""},
                    "control":{"id":case_id,"pass":True,"why":"Passing stored verdict on the exact archived case."},
                    "document":None,
                    "provenance": {"run":folder.name,"file":judged_file.name,"version":replay["version"],"sample":replay["sample"]},
                }
        except (ValueError, OSError, KeyError, TypeError):
            continue

(out / "historical-controls.json").write_text(json.dumps(list(records.values()), indent=2) + "\n")
print(json.dumps({"catalog":len(catalog),"historical_controls":len(records),
                  "with_explicit_section":sum(bool(row["pair"]["blockers"]) for row in records.values())}))
