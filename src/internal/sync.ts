import { Option, Schema } from "effect";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmdirSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { hashBytes, isLock, listLocalFiles, type Config, type State } from "./config";
import { checkFileTarget, emptyReport, type FileSync, type Report } from "./file-sync";
import { invalidPathReason } from "./path";
import { fetchServer, refused, ServiceRefused } from "./server";
import {
  FILE_ROUTES_RETIRED_STATUS, skillOf, type AddSkillResponse, type ListedSkill, type ListFilesResponse, type ListSkillsResponse, type PutFileRequest, type RemoteFile,
} from "./wire";

/**
 * File sync through the service's file routes (`GET /files`, `GET /content/<hash>`, `PUT /files`) and its synced list
 * (`GET /skills`, `PUT /skills/<name>`), used while the service names no skills repository.
 */
export const serviceFileSync = (config: Config): FileSync => ({
  syncFolder: ({ folder, state, serviceList }) => syncOnce(config, folder, state, serviceList),
  listSkills: async () => {
    const response = await fetchServer(config, "/skills");
    if (!response.ok) throw await refused({ route: "GET /skills", response });
    return (await response.json() as ListSkillsResponse).skills satisfies ReadonlyArray<ListedSkill>;
  },
  addSkill: async ({ skill }) => {
    const response = await fetchServer(config, `/skills/${encodeURIComponent(skill)}`, { method: "PUT" });
    if (!response.ok) throw await refused({ route: `PUT /skills/${skill}`, response });
    return { added: (await response.json() as AddSkillResponse).added };
  },
});

/**
 * One sync cycle: take every newer edit the server has, then send every newer edit this folder has.
 *
 * The latest edit wins, always. Every file carries the time it was last edited: here, the file's
 * modification time; on the server, the edit time of the version it holds. When this folder and the
 * server disagree about a file, whichever was edited later is kept, on both sides. Nothing is merged and
 * nothing is set aside, so every folder converges on the same bytes.
 *
 * A pulled file is given the server's edit time as its modification time, so the next cycle does not
 * mistake the pull for a local edit.
 */

/**
 * `skills` is the synced list. Every other skill in the folder is local to it: never pushed, never
 * overwritten, never deleted by a sync.
 */
export async function syncOnce(config: Config, folder: string, state: State, skills: ReadonlySet<string>, deletions?: Map<string, number>): Promise<Report> {
  const report = emptyReport();
  mkdirSync(folder, { recursive: true });

  const present = new Set(listLocalFiles(folder, config.exclude).filter((path) => skills.has(skillOf(path))));
  const untracked: string[] = [];
  const deletedHere = new Set<string>();
  for (const path of Object.keys(state.known)) {
    if (!skills.has(skillOf(path)) || path.split("/").some(isLock)) untracked.push(path);
    else if (!present.has(path)) {
      checkFileTarget(folder, path);
      deletedHere.add(path);
    }
  }

  // A final sync and a newly added skill both need rows older than the cursor.
  const added = [...skills].some((skill) => !(state.skills ?? []).includes(skill));
  const since = deletions !== undefined || added ? 0 : state.cursor;
  let firstPage: ListFilesResponse;
  try {
    firstPage = await listing({ config, since });
  } catch (cause) {
    // A later refusal can follow real edits. Only the initial listing can establish retirement.
    if (deletions !== undefined && cause instanceof ServiceRefused && cause.refusal.status === FILE_ROUTES_RETIRED_STATUS) return report;
    throw cause;
  }

  // A refused listing must leave the last agreement intact, even if another folder saves all states.
  state.cursor = since;
  state.skills = [...skills].sort();
  for (const path of untracked) delete state.known[path];
  const ctx: Cycle = { config, folder, state, report, skills, maybeDeletions: Option.fromUndefinedOr(deletions) };
  await pull(ctx, deletedHere, present, firstPage);
  await push(ctx, present);
  return report;
}

interface Cycle {
  readonly config: Config;
  readonly folder: string;
  readonly state: State;
  readonly report: Report;
  readonly skills: ReadonlySet<string>;
  /** Filled with each synced path the service holds as deleted, and when it was deleted (`lastSyncThroughService`). */
  readonly maybeDeletions: Option.Option<Map<string, number>>;
}

/**
 * A folder's last sync through the service, before it syncs through the skills repository: every row the service holds,
 * read from the start, so the folder ends up with the service's latest copy of every synced file. Answers each synced
 * path the service holds as deleted, with when it was deleted, so the repository can tell a deletion from a file never
 * there. If the first listing reports retirement, there are no service deletions to apply and the folder keeps
 * its previous agreement until Git syncs it. All other failures propagate for retry.
 */
export async function lastSyncThroughService(config: Config, folder: string, state: State, skills: ReadonlySet<string>): Promise<ReadonlyMap<string, number>> {
  const deletions = new Map<string, number>();
  await syncOnce(config, folder, state, skills, deletions);
  return deletions;
}

/** When this file was last edited here, to the millisecond the server stores. */
const editedAt = (file: string): number => Math.floor(statSync(file).mtimeMs);

const listing = async ({ config, since }: { readonly config: Config; readonly since: number }): Promise<ListFilesResponse> =>
  await (await call(config, `/files?since=${since}`)).json() as ListFilesResponse;

/** The newest edits can be on the last page, so read until a page is empty or the cursor stops moving. */
async function pull(ctx: Cycle, deletedHere: ReadonlySet<string>, present: Set<string>, firstPage: ListFilesResponse): Promise<void> {
  let body = firstPage;
  for (;;) {
    const since = ctx.state.cursor;
    await pullPage(ctx, body.files, deletedHere, present);
    ctx.state.cursor = body.cursor;
    if (body.files.length === 0 || body.cursor <= since) return;
    body = await listing({ config: ctx.config, since: body.cursor });
  }
}

async function pullPage(ctx: Cycle, files: ReadonlyArray<RemoteFile>, deletedHere: ReadonlySet<string>, present: Set<string>): Promise<void> {
  const { folder, state, report } = ctx;
  for (const file of files) {
    // The server is not trusted to supply a path either: one bad row would otherwise write outside the
    // skills directory on every machine that syncs.
    const badPath = invalidPathReason(file.path);
    if (badPath) {
      report.rejected.push(`${file.path} (${badPath})`);
      continue;
    }
    if (!ctx.skills.has(skillOf(file.path))) continue;
    if (Option.isSome(ctx.maybeDeletions)) {
      if (file.hash === null) ctx.maybeDeletions.value.set(file.path, file.editedAt);
      else ctx.maybeDeletions.value.delete(file.path);
    }
    // Never written here: the file listing skips lock names, so a pulled one would read as deleted next cycle.
    if (file.path.split("/").some(isLock)) continue;
    // Deleted here, which is newer than anything the server has; the push sends the deletion.
    if (deletedHere.has(file.path)) continue;

    const local = join(folder, file.path);
    if (!present.has(file.path) && file.hash !== null) checkFileTarget(folder, file.path);
    const exists = existsSync(local);
    const localHash = exists ? hashBytes(readFileSync(local)) : undefined;
    if (localHash === (file.hash ?? undefined)) {
      if (file.hash === null) delete state.known[file.path];
      else state.known[file.path] = file.hash;
      continue;
    }
    // Edited here since this folder last agreed with the server, and later than the server's version:
    // this folder's edit wins, and the push sends it.
    if (exists && localHash !== state.known[file.path] && editedAt(local) > file.editedAt) continue;

    await apply(ctx, file, present);
  }
}

async function push(ctx: Cycle, present: Set<string>): Promise<void> {
  const { config, folder, state, report } = ctx;
  for (const path of [...present]) {
    const file = join(folder, path);
    const bytes = readFileSync(file);
    const hash = hashBytes(bytes);
    if (state.known[path] === hash) continue;
    const maybeLater = await put(config, { path, hash, content: Buffer.from(bytes).toString("base64"), editedAt: editedAt(file) });
    if (Option.isNone(maybeLater)) {
      state.known[path] = hash;
      if (Option.isSome(ctx.maybeDeletions)) ctx.maybeDeletions.value.delete(path);
      report.pushed.push(path);
    } else {
      await apply(ctx, { path, ...maybeLater.value }, present);
    }
  }

  // A path this folder agreed on that is no longer on disk was deleted here. The server keeps the
  // deletion, or the next machine to sync would upload the file again.
  const acknowledged = new Set<string>();
  for (const path of Object.keys(state.known)) {
    if (present.has(path)) continue;
    if (Option.isSome(ctx.maybeDeletions) && existsSync(join(folder, path))) {
      throw new Error(`The local file ${path} reappeared before deletion. Retry the sync.`);
    }
    const maybeLater = await put(config, { path, hash: null, content: null, editedAt: Date.now() });
    if (Option.isNone(maybeLater)) {
      delete state.known[path];
      if (Option.isSome(ctx.maybeDeletions)) acknowledged.add(path);
      report.pushed.push(`${path} (deleted)`);
    } else {
      // A later service edit supersedes the local deletion even if its download fails.
      if (Option.isSome(ctx.maybeDeletions)) delete state.known[path];
      await apply(ctx, { path, ...maybeLater.value }, present);
    }
  }
  if (Option.isSome(ctx.maybeDeletions) && acknowledged.size > 0) {
    await confirmDeletions({ config, folder, since: state.cursor, acknowledged, deletions: ctx.maybeDeletions.value });
  }
}

/** A repeated deletion leaves the original edit time intact. Read subsequent changes without advancing the applied cursor. */
async function confirmDeletions(input: {
  readonly config: Config;
  readonly folder: string;
  readonly since: number;
  readonly acknowledged: ReadonlySet<string>;
  readonly deletions: Map<string, number>;
}): Promise<void> {
  const { config, folder, acknowledged, deletions } = input;
  let since = input.since;
  for (;;) {
    const page = await listing({ config, since });
    if (page.files.length === 0 && page.cursor === since) break;
    if (page.files.length === 0 || !Number.isSafeInteger(page.cursor) || page.cursor <= since) {
      throw new Error("Could not confirm deletions because the service returned an inconsistent file list. Retry the sync.");
    }
    for (const file of page.files) {
      if (!acknowledged.has(file.path) && !deletions.has(file.path)) continue;
      if (file.hash !== null) throw new Error(`The service has a new version of ${file.path}. Retry the sync to get it.`);
      if (!Number.isSafeInteger(file.editedAt)) throw new Error(`The deletion time of ${file.path} is invalid. Retry the sync.`);
      deletions.set(file.path, file.editedAt);
    }
    since = page.cursor;
  }
  for (const path of acknowledged) {
    if (!Number.isSafeInteger(deletions.get(path)) || existsSync(join(folder, path))) {
      throw new Error(`Could not confirm the deletion of ${path}. Retry the sync.`);
    }
  }
}

/** The server's version of a file, as it answers a refused write. */
type ServerVersion = Pick<RemoteFile, "hash" | "editedAt">;

/**
 * Writes the server's version of a file here: its bytes with its edit time, or a deletion. Used by the
 * pull, and by the push when the server refuses a write because it holds a later edit, so a refused write
 * settles at once rather than waiting for a pull that may never list the file again.
 */
async function apply(ctx: Cycle, file: ServerVersion & { readonly path: string }, present: Set<string>): Promise<void> {
  const { config, folder, state, report } = ctx;
  const local = join(folder, file.path);
  if (file.hash === null) {
    if (Option.isSome(ctx.maybeDeletions)) ctx.maybeDeletions.value.set(file.path, file.editedAt);
    rmSync(local, { force: true });
    removeEmptyParents(folder, local);
    present.delete(file.path);
    delete state.known[file.path];
    report.deletedLocally.push(file.path);
    return;
  }
  const content = new Uint8Array(await (await call(config, `/content/${file.hash}`)).arrayBuffer());
  if (hashBytes(content) !== file.hash) {
    throw new Error(`Could not verify ${file.path}. The download did not match the listed version. Retry the sync.`);
  }
  mkdirSync(dirname(local), { recursive: true });
  if (Option.isSome(ctx.maybeDeletions) && !present.has(file.path) && existsSync(local)) {
    throw new Error(`The local file ${file.path} reappeared during the download. Retry the sync.`);
  }
  if (Option.isSome(ctx.maybeDeletions)) ctx.maybeDeletions.value.delete(file.path);
  writeFileSync(local, content);
  utimesSync(local, new Date(), new Date(file.editedAt));
  state.known[file.path] = file.hash;
  present.add(file.path);
  report.pulled.push(file.path);
}

/** A deleted skill leaves no empty directory behind, which would still show up as a skill. */
function removeEmptyParents(folder: string, file: string): void {
  for (let dir = dirname(file); dir !== folder && dir.startsWith(folder); dir = dirname(dir)) {
    if (readdirSync(dir).length > 0) return;
    rmdirSync(dir);
  }
}

const WriteConflict = Schema.Struct({
  error: Schema.String,
  currentHash: Schema.NullOr(Schema.String),
  currentEditedAt: Schema.Finite,
});
const decodeConflict = Schema.decodeUnknownOption(Schema.fromJsonString(WriteConflict));

/** A later version exists only on conflict. A conflict with a null hash means the server deleted the file. */
async function put(config: Config, request: PutFileRequest): Promise<Option.Option<ServerVersion>> {
  const response = await fetchServer(config, "/files", {
    method: "PUT",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(request),
  });
  if (response.ok) return Option.none();
  if (response.status === 409) {
    const maybeConflict = decodeConflict(await response.clone().text());
    if (Option.isSome(maybeConflict)) {
      const { currentHash, currentEditedAt } = maybeConflict.value;
      return Option.some({ hash: currentHash, editedAt: currentEditedAt });
    }
  }
  throw await refused({ route: `PUT /files ${request.path}`, response });
}

async function call(config: Config, path: string): Promise<Response> {
  const response = await fetchServer(config, path);
  if (!response.ok) throw await refused({ route: `GET ${path}`, response });
  return response;
}
