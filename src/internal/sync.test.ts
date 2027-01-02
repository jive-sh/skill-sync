import { afterEach, expect, test } from "bun:test";
import { Array as EffectArray, Option } from "effect";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { Config, State } from "./config";
import { ServiceBackoff } from "./service-backoff";
import { describeActivity } from "./file-sync";
import { lastSyncThroughService, syncOnce } from "./sync";
import type { ListFilesResponse, PutFileRequest } from "./wire";

test("a cycle's activity counts files per skill and direction, never listing paths", () => {
  expect(describeActivity({
    pulled: ["senior-swe/SKILL.md", "agentic-collaboration/SKILL.md", "agentic-collaboration/examples/a.md"],
    pushed: ["jive/SKILL.md"],
    deletedLocally: [],
    rejected: ["bad/../x"],
  })).toBe("pulled 3 files: agentic-collaboration 2, senior-swe 1; pushed 1 file: jive 1");
  expect(describeActivity({ pulled: [], pushed: [], deletedLocally: [], rejected: [] })).toBe("");
});

/** The most rows the service's `GET /files` answers at once (`listFiles` in jive-sh/skill-sync-service's `src/index.ts`). */
const SERVICE_PAGE_ROWS = 500;

/**
 * The service's file routes in this process, kept as the service keeps them: one row per path, each write taking the next
 * change number, a listing of the rows after a cursor oldest first and a page at a time, and the latest edit winning.
 */
function fileService() {
  const rows = new Map<string, { readonly hash: Option.Option<string>; readonly seq: number; readonly editedAt: number }>();
  const contents = new Map<string, Uint8Array>();
  let seq = 0;
  const write = (input: { readonly path: string; readonly hash: Option.Option<string>; readonly editedAt: number }): void => {
    seq += 1;
    rows.set(input.path, { hash: input.hash, seq, editedAt: input.editedAt });
  };
  const server = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    async fetch(request) {
      const url = new URL(request.url);
      if (request.method === "GET" && url.pathname === "/files") {
        const since = Number(Option.getOrElse(Option.fromNullOr(url.searchParams.get("since")), () => "0"));
        const page = [...rows].filter(([, row]) => row.seq > since).sort(([, a], [, b]) => a.seq - b.seq).slice(0, SERVICE_PAGE_ROWS);
        const body: ListFilesResponse = {
          cursor: Option.match(EffectArray.last(page), { onNone: () => since, onSome: ([, row]) => row.seq }),
          files: page.map(([path, row]) => ({ path, hash: Option.getOrNull(row.hash), editedAt: row.editedAt, updatedBy: "machine-1" })),
        };
        return Response.json(body);
      }
      if (request.method === "PUT" && url.pathname === "/files") {
        const put = await request.json() as PutFileRequest;
        const held = Option.fromUndefinedOr(rows.get(put.path));
        if (Option.isSome(held) && Option.getOrNull(held.value.hash) === put.hash) return Response.json({ ok: true, unchanged: true });
        if (Option.isSome(held) && put.editedAt <= held.value.editedAt) {
          return Response.json({ error: "a later edit is held", currentHash: Option.getOrNull(held.value.hash), currentEditedAt: held.value.editedAt }, { status: 409 });
        }
        const putHash = Option.fromNullOr(put.hash);
        const putContent = Option.fromNullOr(put.content);
        if (Option.isSome(putHash) && Option.isSome(putContent)) contents.set(putHash.value, Buffer.from(putContent.value, "base64"));
        write({ path: put.path, hash: putHash, editedAt: put.editedAt });
        return Response.json({ ok: true });
      }
      if (request.method === "GET" && url.pathname.startsWith("/content/")) {
        return Option.match(Option.fromUndefinedOr(contents.get(url.pathname.slice("/content/".length))), {
          onNone: () => Response.json({ error: "no such content" }, { status: 404 }),
          onSome: (bytes) => new Response(bytes),
        });
      }
      return new Response("not found", { status: 404 });
    },
  });
  return { server, write, head: () => seq, endpoint: `http://127.0.0.1:${server.port}` };
}

const running: Array<{ stop: () => void }> = [];
afterEach(() => {
  for (const server of running.splice(0)) server.stop();
});

test("a skill added to the list in one folder is in every folder of the machine after the add's cycle and its follow-up pass, however many rows the service holds", async () => {
  const service = fileService();
  running.push(service.server);
  // The service keeps a row for every path ever written, deleted files and other skills' included: more than two pages.
  for (let file = 0; file < 2 * SERVICE_PAGE_ROWS; file++) service.write({ path: `retired-skill/example-${file}.md`, hash: Option.none(), editedAt: 1 });
  const config: Config = { endpoint: service.endpoint, exclude: ["synced"], token: "session-token", machineKey: "machine-key", serviceBackoff: new ServiceBackoff() };
  const home = mkdtempSync(join(tmpdir(), "skill-sync-test-"));
  try {
    // Four folders in the order the daemon syncs them, each caught up with the service and syncing only `jive`.
    const folders = ["agents", "claude-alex", "claude-chaine", "grok"].map((name) => join(home, name));
    const states = new Map<string, State>(folders.map((folder) => [folder, { cursor: service.head(), known: {}, skills: ["jive"] }]));
    const written = join(home, "claude-alex", "software-architecture", "SKILL.md");
    mkdirSync(dirname(written), { recursive: true });
    writeFileSync(written, "---\nname: software-architecture\ndescription: a new skill\n---\n");

    // `skill-sync add software-architecture`: the daemon's cycle with the new list, then the follow-up pass the push asks for.
    const synced = new Set(["jive", "software-architecture"]);
    for (let pass = 0; pass < 2; pass++) {
      for (const folder of folders) await syncOnce(config, folder, Option.getOrThrow(Option.fromUndefinedOr(states.get(folder))), synced);
    }

    const copy = (folder: string): string => {
      const file = join(folder, "software-architecture", "SKILL.md");
      return existsSync(file) ? readFileSync(file, "utf-8") : "(absent)";
    };
    expect(folders.map((folder) => ({ folder, content: copy(folder) })))
      .toEqual(folders.map((folder) => ({ folder, content: readFileSync(written, "utf-8") })));
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("a folder's last sync through the service reads every row from the start, applies it, and answers each synced deletion with when it was made", async () => {
  const service = fileService();
  running.push(service.server);
  service.write({ path: "jive/deleted-long-ago.md", hash: Option.none(), editedAt: 1_000 });
  service.write({ path: "other-skill/deleted.md", hash: Option.none(), editedAt: 2_000 });
  // Over a page of rows, so the deletion made last is on the last page.
  for (let file = 0; file < SERVICE_PAGE_ROWS; file++) service.write({ path: `retired-skill/example-${file}.md`, hash: Option.none(), editedAt: 1 });
  service.write({ path: "jive/deleted-just-now.md", hash: Option.none(), editedAt: 3_000 });
  const config: Config = { endpoint: service.endpoint, exclude: ["synced"], token: "session-token", machineKey: "machine-key", serviceBackoff: new ServiceBackoff() };
  const home = mkdtempSync(join(tmpdir(), "skill-sync-test-"));
  try {
    const folder = join(home, "claude-alex");
    mkdirSync(join(folder, "jive"), { recursive: true });
    writeFileSync(join(folder, "jive", "deleted-just-now.md"), "deleted on another machine\n");
    // Caught up with the service before the last deletion, with the file still agreed.
    const state: State = { cursor: service.head() - 1, known: { "jive/deleted-just-now.md": new Bun.CryptoHasher("sha256").update("deleted on another machine\n").digest("hex") }, skills: ["jive"] };
    const deletions = await lastSyncThroughService(config, folder, state, new Set(["jive"]));
    expect(Object.fromEntries(deletions)).toEqual({ "jive/deleted-long-ago.md": 1_000, "jive/deleted-just-now.md": 3_000 });
    expect(existsSync(join(folder, "jive", "deleted-just-now.md"))).toBe(false);
    expect(state.cursor).toBe(service.head());
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});
