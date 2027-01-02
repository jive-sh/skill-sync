import { afterEach, expect, test } from "bun:test";
import { Option } from "effect";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { hashBytes, type Config, type State } from "./config";
import { isServiceWait, ServiceRefused, TokenRejected } from "./server";
import { readSkillsRepository } from "./skills-repository";
import { ServiceBackoff } from "./service-backoff";
import { describeActivity, LocalFileConflict } from "./file-sync";
import { lastSyncThroughService, serviceFileSync, syncOnce } from "./sync";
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
function fileService(
  refusals: ReadonlyMap<string, number> = new Map(),
  afterWrite: (put: PutFileRequest, hideRow: () => void) => void = () => {},
) {
  const requests: string[] = [];
  const rows = new Map<string, { readonly hash: string | null; readonly seq: number; readonly editedAt: number }>();
  const contents = new Map<string, Uint8Array>();
  let seq = 0;
  const write = (input: { readonly path: string; readonly hash: string | null; readonly editedAt: number }): void => {
    seq += 1;
    rows.set(input.path, { hash: input.hash, seq, editedAt: input.editedAt });
  };
  const server = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    async fetch(request) {
      const url = new URL(request.url);
      const route = `${request.method} ${url.pathname}${url.search}`;
      requests.push(route);
      const maybeStatus = Option.fromUndefinedOr(refusals.get(route));
      if (Option.isSome(maybeStatus)) return Response.json({ error: "file request refused" }, { status: maybeStatus.value });
      if (request.method === "GET" && url.pathname === "/files") {
        const since = Number(url.searchParams.get("since") ?? 0);
        const page = [...rows].filter(([, row]) => row.seq > since).sort(([, a], [, b]) => a.seq - b.seq).slice(0, SERVICE_PAGE_ROWS);
        const body: ListFilesResponse = {
          cursor: page.length > 0 ? page[page.length - 1]![1].seq : since,
          files: page.map(([path, row]) => ({ path, hash: row.hash, editedAt: row.editedAt, updatedBy: "machine-1" })),
        };
        return Response.json(body);
      }
      if (request.method === "PUT" && url.pathname === "/files") {
        const put = await request.json() as PutFileRequest;
        const held = rows.get(put.path);
        if (held !== undefined && held.hash === put.hash) return Response.json({ ok: true, unchanged: true });
        if (held !== undefined && put.editedAt <= held.editedAt) {
          return Response.json({ error: "a later edit is held", currentHash: held.hash, currentEditedAt: held.editedAt }, { status: 409 });
        }
        if (put.hash !== null && put.content !== null) contents.set(put.hash, Buffer.from(put.content, "base64"));
        write({ path: put.path, hash: put.hash, editedAt: put.editedAt });
        afterWrite(put, () => rows.delete(put.path));
        return Response.json({ ok: true });
      }
      if (request.method === "GET" && url.pathname.startsWith("/content/")) {
        const bytes = contents.get(url.pathname.slice("/content/".length));
        return bytes === undefined ? Response.json({ error: "no such content" }, { status: 404 }) : new Response(bytes);
      }
      return new Response("not found", { status: 404 });
    },
  });
  return { server, write, contents, requests, head: () => seq, endpoint: `http://127.0.0.1:${server.port}` };
}

const configFor = (endpoint: string): Config =>
  ({ endpoint, exclude: ["synced"], token: "session-token", machineKey: "machine-key", serviceBackoff: new ServiceBackoff() });

const running: Array<{ stop: () => void }> = [];
afterEach(() => {
  for (const server of running.splice(0)) server.stop();
});

test("a directory blocking a service file stops the pull and cannot be sent as a deletion on the last service sync", async () => {
  const service = fileService();
  running.push(service.server);
  const config: Config = { endpoint: service.endpoint, exclude: [], token: "session-token", machineKey: "machine-key", serviceBackoff: new ServiceBackoff() };
  const folder = mkdtempSync(join(tmpdir(), "skill-sync-conflict-"));
  try {
    const path = "demo/SKILL.md";
    const skills = new Set(["demo"]);
    service.write({ path, hash: "first", editedAt: 1 });
    mkdirSync(join(folder, path), { recursive: true });
    const fresh: State = { cursor: 0, known: {} };
    await expect(syncOnce(config, folder, fresh, skills)).rejects.toThrow(LocalFileConflict);
    expect(fresh.cursor).toBe(0);
    const agreed: State = { cursor: 1, known: { [path]: "first" }, skills: ["demo"] };
    await expect(lastSyncThroughService(config, folder, agreed, skills)).rejects.toThrow(LocalFileConflict);
    expect(service.head()).toBe(1);
    expect(agreed.known[path]).toBe("first");
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
});

test("a skill added to the list in one folder is in every folder of the machine after the add's cycle and its follow-up pass, however many rows the service holds", async () => {
  const service = fileService();
  running.push(service.server);
  // The service keeps a row for every path ever written, deleted files and other skills' included: more than two pages.
  for (let file = 0; file < 2 * SERVICE_PAGE_ROWS; file++) service.write({ path: `retired-skill/example-${file}.md`, hash: null, editedAt: 1 });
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
      for (const folder of folders) await syncOnce(config, folder, states.get(folder)!, synced);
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
  service.write({ path: "jive/deleted-long-ago.md", hash: null, editedAt: 1_000 });
  service.write({ path: "other-skill/deleted.md", hash: null, editedAt: 2_000 });
  // Over a page of rows, so the deletion made last is on the last page.
  for (let file = 0; file < SERVICE_PAGE_ROWS; file++) service.write({ path: `retired-skill/example-${file}.md`, hash: null, editedAt: 1 });
  service.write({ path: "jive/deleted-just-now.md", hash: null, editedAt: 3_000 });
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

test("a final upload returns the service's deletion times, including repeated deletions and later pages", async () => {
  const folder = mkdtempSync(join(tmpdir(), "skill-sync-test-"));
  try {
    const repeated = "jive/repeated.md";
    const changed = "jive/changed.md";
    const fresh = "jive/fresh.md";
    const later = Date.now() + 60_000;
    let accepted = 0;
    const service = fileService(new Map(), (put): void => {
      if (put.path === fresh) {
        accepted = put.editedAt;
        return;
      }
      for (let i = 0; i < SERVICE_PAGE_ROWS; i++) service.write({ path: `other/${i}`, hash: null, editedAt: 1 });
      service.write({ path: put.path, hash: null, editedAt: later });
    });
    running.push(service.server);
    service.write({ path: repeated, hash: null, editedAt: 1_000 });
    service.write({ path: changed, hash: "previous", editedAt: 2_000 });
    const state: State = { cursor: 2, known: { [repeated]: "old", [changed]: "previous", [fresh]: "old" }, skills: ["jive"] };
    const deletions = await lastSyncThroughService(configFor(service.endpoint), folder, state, new Set(["jive"]));
    expect(accepted).toBeGreaterThan(0);
    expect(Object.fromEntries(deletions)).toEqual({ [repeated]: 1_000, [changed]: later, [fresh]: accepted });
    expect(state.known).toEqual({});
    expect(state.cursor).toBe(2);
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
});

test.each([
  { event: "service edit", failure: "new version" },
  { event: "local edit", failure: "Could not confirm" },
  { event: "retirement", failure: "HTTP 410" },
  { event: "missing row", failure: "Could not confirm" },
])("a $event after a deletion prevents an unverified migration", async ({ event, failure }) => {
  const folder = mkdtempSync(join(tmpdir(), "skill-sync-test-"));
  try {
    const path = "jive/example.md";
    const local = join(folder, path);
    const restored = Buffer.from("restored\n");
    const refusals = new Map<string, number>();
    const service = fileService(refusals, (put, hideRow): void => {
      if (event === "service edit") {
        const hash = hashBytes(restored);
        service.contents.set(hash, restored);
        service.write({ path, hash, editedAt: put.editedAt + 1_000 });
      }
      if (event === "local edit") writeFileSync(local, restored);
      if (event === "retirement") refusals.set("GET /files?since=1", 410);
      if (event === "missing row") hideRow();
    });
    running.push(service.server);
    mkdirSync(dirname(local));
    service.write({ path, hash: "previous", editedAt: 1_000 });
    const state: State = { cursor: 1, known: { [path]: "previous" }, skills: ["jive"] };
    const config = configFor(service.endpoint);
    const skills = new Set(["jive"]);
    await expect(lastSyncThroughService(config, folder, state, skills)).rejects.toThrow(failure);
    expect(state.known).toEqual({});
    if (event === "local edit") expect(readFileSync(local)).toEqual(restored);
    if (event === "service edit") {
      expect((await lastSyncThroughService(config, folder, state, skills)).size).toBe(0);
      expect(readFileSync(local)).toEqual(restored);
      expect(service.requests.filter((route) => route === "PUT /files")).toHaveLength(1);
    }
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
});

test("a malformed conflict leaves the local edit pending until the service accepts it", async () => {
  const refusals = new Map([["PUT /files", 409]]);
  const service = fileService(refusals);
  running.push(service.server);
  const folder = mkdtempSync(join(tmpdir(), "skill-sync-test-"));
  try {
    const path = "jive/example.md";
    const local = join(folder, path);
    const bytes = Buffer.from("local edit\n");
    mkdirSync(dirname(local));
    writeFileSync(local, bytes);
    const state: State = { cursor: 0, known: { [path]: "previous" }, skills: ["jive"] };
    const config = configFor(service.endpoint);
    const skills = new Set(["jive"]);

    await expect(syncOnce(config, folder, state, skills)).rejects.toThrow(ServiceRefused);
    expect(service.requests).toEqual(["GET /files?since=0", "PUT /files"]);
    expect(state.known).toEqual({ [path]: "previous" });
    expect(readFileSync(local)).toEqual(bytes);

    refusals.clear();
    expect((await syncOnce(config, folder, state, skills)).pushed).toEqual([path]);
    expect(state.known).toEqual({ [path]: hashBytes(bytes) });
    expect(service.contents).toEqual(new Map([[hashBytes(bytes), bytes]]));
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
});

test.each([
  { change: "deletion", maybeContent: Option.none<Buffer<ArrayBuffer>>() },
  { change: "edit", maybeContent: Option.some(Buffer.from("later\n")) },
])("a refused upload applies the service's later $change immediately", async ({ maybeContent }) => {
  const service = fileService();
  running.push(service.server);
  const folder = mkdtempSync(join(tmpdir(), "skill-sync-test-"));
  try {
    const path = "jive/example.md";
    const local = join(folder, path);
    mkdirSync(dirname(local));
    writeFileSync(local, "local edit\n");
    const maybeHash = Option.map(maybeContent, hashBytes);
    if (Option.isSome(maybeContent)) service.contents.set(hashBytes(maybeContent.value), maybeContent.value);
    service.write({ path, hash: Option.getOrNull(maybeHash), editedAt: Date.now() + 60_000 });
    // Start past the row so only the PUT response can reveal the newer version.
    const state: State = { cursor: service.head(), known: { [path]: "previous" }, skills: ["jive"] };
    const report = await syncOnce(configFor(service.endpoint), folder, state, new Set(["jive"]));
    expect(report.pushed).toEqual([]);
    expect(service.requests.slice(0, 2)).toEqual(["GET /files?since=1", "PUT /files"]);
    if (Option.isSome(maybeContent)) {
      expect(report.pulled).toEqual([path]);
      expect(readFileSync(local)).toEqual(maybeContent.value);
      expect(state.known).toEqual({ [path]: hashBytes(maybeContent.value) });
    } else {
      expect(report.deletedLocally).toEqual([path]);
      expect(existsSync(local)).toBe(false);
      expect(state.known).toEqual({});
    }
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
});

test("a newer service edit survives a refused deletion, failed download and retry", async () => {
  const folder = mkdtempSync(join(tmpdir(), "skill-sync-test-"));
  try {
    const path = "jive/example.md";
    const bytes = Buffer.from("later\n");
    const hash = hashBytes(bytes);
    const refusals = new Map([[`GET /content/${hash}`, 410]]);
    const service = fileService(refusals);
    running.push(service.server);
    service.contents.set(hash, bytes);
    service.write({ path, hash, editedAt: Date.now() + 60_000 });
    const state: State = { cursor: 1, known: { [path]: "previous" }, skills: ["jive"] };
    const config = configFor(service.endpoint);
    const skills = new Set(["jive"]);
    await expect(lastSyncThroughService(config, folder, state, skills)).rejects.toThrow("HTTP 410");
    expect(state.known).toEqual({});
    refusals.clear();
    expect((await lastSyncThroughService(config, folder, state, skills)).size).toBe(0);
    expect(readFileSync(join(folder, path))).toEqual(bytes);
    expect(service.requests.filter((route) => route === "PUT /files")).toHaveLength(1);
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
});

test("a retired first listing preserves the previous agreement, local edits and an unsynced folder's absent list", async () => {
  const service = fileService(new Map([["GET /files?since=0", 410]]));
  running.push(service.server);
  const folder = mkdtempSync(join(tmpdir(), "skill-sync-test-"));
  try {
    const path = "jive/SKILL.md";
    mkdirSync(dirname(join(folder, path)), { recursive: true });
    writeFileSync(join(folder, path), "local edit\n");
    const previous = hashBytes(Buffer.from("before\n"));
    const state: State = { cursor: 7, known: { [path]: previous }, skills: ["jive"] };
    const config = configFor(service.endpoint);
    const deletions = await lastSyncThroughService(config, folder, state, new Set());
    expect(deletions.size).toBe(0);
    expect(state).toEqual({ cursor: 7, known: { [path]: previous }, skills: ["jive"] });
    const fresh: State = { cursor: 0, known: {} };
    expect((await lastSyncThroughService(config, folder, fresh, new Set(["jive"]))).size).toBe(0);
    expect(fresh.skills).toBeUndefined();
    expect(readFileSync(join(folder, path), "utf-8")).toBe("local edit\n");
    expect(service.requests).toEqual(["GET /files?since=0", "GET /files?since=0"]);
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
});

test.each([
  { status: 429, backoff: true },
  { status: 503, backoff: true },
  { status: 404, backoff: false },
  { status: 401, backoff: false },
])("HTTP $status on the initial listing still fails the final service sync", async ({ status, backoff }) => {
  const service = fileService(new Map([["GET /files?since=0", status]]));
  running.push(service.server);
  const folder = mkdtempSync(join(tmpdir(), "skill-sync-test-"));
  try {
    const state: State = { cursor: 7, known: { "jive/SKILL.md": "previous" }, skills: ["jive"] };
    const config = configFor(service.endpoint);
    const failure = await lastSyncThroughService(config, folder, state, new Set()).catch((cause: unknown) => cause);
    expect(failure).toBeInstanceOf(status === 401 ? TokenRejected : ServiceRefused);
    expect(isServiceWait(failure)).toBe(backoff);
    expect(config.serviceBackoff.waitMs() > 0).toBe(backoff);
    expect(state).toEqual({ cursor: 7, known: { "jive/SKILL.md": "previous" }, skills: ["jive"] });
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
});

test.each([
  { route: "GET /files?since=1" },
  { route: "GET /content/remote" },
  { route: "PUT /files" },
])("HTTP 410 from $route after a successful listing cannot complete a migration", async ({ route }) => {
  const service = fileService(new Map([[route, 410]]));
  running.push(service.server);
  const folder = mkdtempSync(join(tmpdir(), "skill-sync-test-"));
  try {
    const path = "jive/SKILL.md";
    if (route === "PUT /files") {
      mkdirSync(join(folder, "jive"));
      writeFileSync(join(folder, path), "new\n");
    } else {
      service.write({ path, hash: route === "GET /content/remote" ? "remote" : null, editedAt: 1 });
    }
    const sync = lastSyncThroughService(configFor(service.endpoint), folder, { cursor: 0, known: {} }, new Set(["jive"]));
    await expect(sync).rejects.toThrow("HTTP 410");
    expect(service.requests).toEqual(["GET /files?since=0", route]);
    if (route === "PUT /files") expect(readFileSync(join(folder, path), "utf-8")).toBe("new\n");
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
});

test("the final service sync preserves the local file after a truncated download and retries the same version", async () => {
  const service = fileService();
  running.push(service.server);
  const folder = mkdtempSync(join(tmpdir(), "skill-sync-test-"));
  try {
    const path = "jive/SKILL.md";
    const local = join(folder, path);
    const previous = Buffer.from("before\n");
    const complete = Buffer.from("after\n");
    const hash = hashBytes(complete);
    mkdirSync(dirname(local), { recursive: true });
    writeFileSync(local, previous);
    service.write({ path, hash, editedAt: 1_000 });
    service.contents.set(hash, complete.subarray(0, 2));
    const state: State = { cursor: 0, known: { [path]: hashBytes(previous) }, skills: ["jive"] };
    const config = configFor(service.endpoint);
    const skills = new Set(["jive"]);

    await expect(lastSyncThroughService(config, folder, state, skills)).rejects.toThrow("Could not verify jive/SKILL.md");
    expect(service.requests).toEqual(["GET /files?since=0", `GET /content/${hash}`]);
    expect(readFileSync(local)).toEqual(previous);
    expect(state.known[path]).toBe(hashBytes(previous));
    expect(state.cursor).toBe(0);

    service.contents.set(hash, complete);
    await lastSyncThroughService(config, folder, state, skills);
    expect(readFileSync(local)).toEqual(complete);
    expect(state.known[path]).toBe(hash);
    expect(state.cursor).toBe(service.head());
    expect(service.head()).toBe(1);
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
});

test("an unreachable service cannot complete the migration", async () => {
  const service = fileService();
  service.server.stop(true);
  const folder = mkdtempSync(join(tmpdir(), "skill-sync-test-"));
  try {
    await expect(lastSyncThroughService(configFor(service.endpoint), folder, { cursor: 0, known: {} }, new Set())).rejects.toThrow();
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
});

test("a 410 during repository discovery cannot authorize a move", async () => {
  const service = fileService(new Map([["GET /skills-repository", 410]]));
  running.push(service.server);
  await expect(readSkillsRepository(configFor(service.endpoint))).rejects.toThrow("GET /skills-repository: HTTP 410");
  expect(service.requests).toEqual(["GET /skills-repository"]);
});

test("without a repository, a 410 fails the service sync and leaves the local file and agreement intact", async () => {
  const service = fileService(new Map([["GET /files?since=0", 410]]));
  running.push(service.server);
  const folder = mkdtempSync(join(tmpdir(), "skill-sync-test-"));
  try {
    mkdirSync(join(folder, "jive"));
    writeFileSync(join(folder, "jive", "SKILL.md"), "local\n");
    const state: State = { cursor: 0, known: {}, skills: ["jive"] };
    const sync = serviceFileSync(configFor(service.endpoint)).syncFolder({ folder, state, serviceList: new Set() });
    await expect(sync).rejects.toThrow("GET /files?since=0: HTTP 410 (file request refused)");
    expect(readFileSync(join(folder, "jive", "SKILL.md"), "utf-8")).toBe("local\n");
    expect(state.skills).toEqual(["jive"]);
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
});
