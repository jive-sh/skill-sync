"""Check exactly what moved and summarize completed paired controls."""
import collections
import json
from pathlib import Path

root = Path(__file__).parent / "runs"
results = collections.defaultdict(lambda: [0, 0, 0])
baseline_inputs = {}
for batch in sorted(root.iterdir()):
    for record in sorted(batch.glob("*-result.json")):
        result = json.loads(record.read_text())
        case_id = result["id"]
        inputs = json.loads((batch / f"{case_id}-inputs.json").read_text())
        revision = inputs.pop("revision", "original")
        series = (case_id, revision)
        assert baseline_inputs.setdefault(series, inputs) == inputs, record
        chat, doc, payload = (inputs[k] for k in ("chat", "doc", "block"))
        if payload:
            assert chat.endswith("\n\n" + payload), record
            chat_prefix = chat.removesuffix("\n\n" + payload)
            plan, reply = chat_prefix.split("\n\nREPLY:\n", 1)
            doc_prefix = plan + "\nWrite the following exact section to the existing blockers tab:\n\n" + payload
            doc_suffix = "\n\nREPLY:\n" + reply + "\n\n["
            assert doc.startswith(doc_prefix + doc_suffix), record
            assert doc.endswith("blockers in the doc](https://fixture.example/collab#blockers)"), record
        else:
            assert chat == doc, record
        assert "error" not in result, record
        if not result["control"]["pass"]:
            assert result["paired"] is None, record
        results[series][0] += 1
        results[series][1] += int(result["control"]["pass"])
        results[series][2] += int(result["paired"] is not None and result["paired"]["pass"])

for (case_id, revision), (total, chat_pass, doc_pass) in sorted(results.items()):
    print(f"{case_id} ({revision})\tchat {chat_pass}/{total}\tdoc {doc_pass}/{chat_pass}")
