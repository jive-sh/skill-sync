import { expect, test } from "bun:test";
import { mkdtempSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Option } from "effect";
import { describeSettingsChange, settingsChange, watchSettingsFile } from "./settings-file-watch";

const FILE = "/home/alex/.jive/skill-sync.jsonc";
const RUNNING = {
  endpoint: "https://skill-sync.jive.sh", exclude: ["synced"],
  harnesses: { t3: { kind: "t3", project: "project-1" } },
  commentWatch: { harness: "t3", sources: [{ kind: "google-doc", document: "doc-1", tabs: ["t.1"] }] },
  inferenceSubscriptions: [{ provider: "claude", account: ".claude", model: "claude-opus-5-5" }],
};
const DOC_2 = { harness: "t3", sources: [{ kind: "google-doc", document: "doc-2", tabs: ["t.1"] }] };

test.each([
  { name: "a key no part of the daemon reads", now: { ...RUNNING, notes: "anything" }, line: Option.none<string>() },
  { name: "what comment watch watches", now: { ...RUNNING, commentWatch: DOC_2 }, line: Option.some(`${FILE} changed: restarted the watches on its new commentWatch`) },
  { name: "the endpoint", now: { ...RUNNING, endpoint: "https://example.invalid" }, line: Option.some(`${FILE} changed: endpoint (read by sync and sign-in) takes effect when the daemon restarts`) },
  {
    name: "the inference subscriptions", now: { ...RUNNING, inferenceSubscriptions: [] },
    line: Option.some(`${FILE} changed: restarted the watches on its new inferenceSubscriptions; inferenceSubscriptions (read by skill refinement) takes effect when the daemon restarts`),
  },
  {
    name: "the harnesses, PR Watch's rules and the excluded names", now: { ...RUNNING, harnesses: {}, pullRequestWatch: { rules: [] }, exclude: [] },
    line: Option.some(`${FILE} changed: restarted the watches on its new harnesses and pullRequestWatch; exclude (read by sync) takes effect when the daemon restarts`),
  },
])("a change to $name logs the expected line", ({ now, line }) => {
  const change = settingsChange({ applied: RUNNING, atStart: RUNNING, now });
  expect(describeSettingsChange({ file: FILE, change })).toEqual(line);
});

test("what the watches already run on, such as a watch command's own edit, restarts nothing; a setting waiting for the next start is named until then", () => {
  const edited = { ...RUNNING, commentWatch: DOC_2 };
  expect(settingsChange({ applied: edited, atStart: RUNNING, now: edited })).toEqual({ forTheWatches: [], atNextStart: [] });
  const moved = { ...edited, endpoint: "https://example.invalid" };
  expect(settingsChange({ applied: edited, atStart: RUNNING, now: moved })).toEqual({ forTheWatches: [], atNextStart: [{ key: "endpoint", by: "sync and sign-in" }] });
});

const SETTLE_MS = 50;
/** Long enough for a change's event and its settle delay to have run. */
const QUIET_MS = 600;
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

test("the watch hears the file replaced by a rename and then written in place, and nothing else in its folder", async () => {
  const folder = mkdtempSync(join(tmpdir(), "skill-sync-test-"));
  const file = join(folder, "skill-sync.jsonc");
  writeFileSync(file, "{}");
  let settled = 0;
  const watcher = watchSettingsFile({ file, settleMs: SETTLE_MS, onSettled: () => { settled++; } });
  try {
    // The daemon's sync state and an editor's backup sit beside the file and change often.
    writeFileSync(join(folder, "skill-sync-state.json"), "{}");
    writeFileSync(join(folder, "skill-sync.jsonc~"), "{}");
    await sleep(QUIET_MS);
    expect(settled).toBe(0);

    // As an editor, and the daemon's own watch commands, save it: the new text under another name, renamed over the file.
    writeFileSync(`${file}.edit`, '{ "endpoint": "https://example.invalid" }');
    renameSync(`${file}.edit`, file);
    await sleep(QUIET_MS);
    expect(settled).toBe(1);

    writeFileSync(file, '{ "endpoint": "https://skill-sync.jive.sh" }');
    await sleep(QUIET_MS);
    expect(settled).toBe(2);
  } finally {
    watcher.close();
    rmSync(folder, { recursive: true, force: true });
  }
});
