import { existsSync, mkdirSync, readdirSync, readFileSync, rmdirSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { Option } from "effect";
import { hashBytes, isLock, listLocalFiles, type Config, type State } from "./config";
import { emptyReport, type FileSync, type Report } from "./file-sync";
import { invalidPathReasonOption } from "./path";
import { fetchServer, refused } from "./server";
import {
  skillOf, type AddSkillResponse, type ListedSkill, type ListFilesResponse, type ListSkillsResponse, type PutFileRequest, type RemoteFile,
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

  // A skill added to the list since last cycle may have server files older than the cursor; re-read from the start.
  const previousSkills = Option.getOrElse(Option.fromUndefinedOr(state.skills), (): ReadonlyArray<string> => []);
  if ([...skills].some((skill) => !previousSkills.includes(skill))) state.cursor = 0;
  state.skills = [...skills].sort();
  // A skill removed from the list stops being tracked here. Left in `known`, its files would look deleted
  // from this folder and the push would delete them on every machine.
  for (const path of Object.keys(state.known)) {
    if (!skills.has(skillOf(path)) || path.split("/").some(isLock)) delete state.known[path];
  }

  const present = new Set(listLocalFiles(folder, config.exclude).filter((path) => skills.has(skillOf(path))));
  // Files deleted here since the last cycle. When they were deleted is not recorded anywhere, so the
  // deletion counts as an edit made now: the pull leaves these paths alone and the push deletes them.
  const deletedHere = new Set(Object.keys(state.known).filter((path) => !present.has(path)));

  const ctx: Cycle = { config, folder, state, report, skills, deletions: Option.fromUndefinedOr(deletions) };
  await pull(ctx, deletedHere, present);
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
  readonly deletions: Option.Option<Map<string, number>>;
}

/**
 * A folder's last sync through the service, before it syncs through the skills repository: every row the service holds,
 * read from the start, so the folder ends up with the service's latest copy of every synced file. Answers each synced
 * path the service holds as deleted, with when it was deleted, so the repository can tell a deletion from a file never
 * there.
 */
export async function lastSyncThroughService(config: Config, folder: string, state: State, skills: ReadonlySet<string>): Promise<ReadonlyMap<string, number>> {
  const deletions = new Map<string, number>();
  state.cursor = 0;
  await syncOnce(config, folder, state, skills, deletions);
  return deletions;
}

/** When this file was last edited here, to the millisecond the server stores. */
const editedAt = (file: string): number => Math.floor(statSync(file).mtimeMs);

/**
 * Every edit after the cursor. The server answers a page at a time, so the pull reads pages until one comes back empty:
 * after a skill is added the cursor starts again from 0, and the newest edits are on the last page.
 */
async function pull(ctx: Cycle, deletedHere: ReadonlySet<string>, present: Set<string>): Promise<void> {
  for (;;) {
    const since = ctx.state.cursor;
    const body = await (await call(ctx.config, `/files?since=${since}`)).json() as ListFilesResponse;
    await pullPage(ctx, body.files, deletedHere, present);
    ctx.state.cursor = body.cursor;
    // A page that does not move the cursor would be asked for again forever.
    if (body.files.length === 0 || body.cursor <= since) return;
  }
}

async function pullPage(ctx: Cycle, files: ReadonlyArray<RemoteFile>, deletedHere: ReadonlySet<string>, present: Set<string>): Promise<void> {
  const { folder, state, report } = ctx;
  for (const file of files) {
    // The server is not trusted to supply a path either: one bad row would otherwise write outside the
    // skills directory on every machine that syncs.
    const maybeBadPath = invalidPathReasonOption(file.path);
    if (Option.isSome(maybeBadPath)) {
      report.rejected.push(`${file.path} (${maybeBadPath.value})`);
      continue;
    }
    if (!ctx.skills.has(skillOf(file.path))) continue;
    const maybeRemoteHash = Option.fromNullOr(file.hash);
    if (Option.isNone(maybeRemoteHash) && Option.isSome(ctx.deletions)) ctx.deletions.value.set(file.path, file.editedAt);
    // Never written here: the file listing skips lock names, so a pulled one would read as deleted next cycle.
    if (file.path.split("/").some(isLock)) continue;
    // Deleted here, which is newer than anything the server has; the push sends the deletion.
    if (deletedHere.has(file.path)) continue;

    const local = join(folder, file.path);
    const exists = existsSync(local);
    const maybeLocalHash = exists ? Option.some(hashBytes(readFileSync(local))) : Option.none<string>();
    const sameHash = Option.isNone(maybeLocalHash)
      ? Option.isNone(maybeRemoteHash)
      : Option.isSome(maybeRemoteHash) && maybeLocalHash.value === maybeRemoteHash.value;
    if (sameHash) {
      if (Option.isNone(maybeRemoteHash)) delete state.known[file.path];
      else state.known[file.path] = maybeRemoteHash.value;
      continue;
    }
    const maybeKnownHash = Option.fromUndefinedOr(state.known[file.path]);
    const localChanged = Option.isSome(maybeLocalHash)
      && (Option.isNone(maybeKnownHash) || maybeLocalHash.value !== maybeKnownHash.value);
    // Edited here since this folder last agreed with the server, and later than the server's version:
    // this folder's edit wins, and the push sends it.
    if (exists && localChanged && editedAt(local) > file.editedAt) continue;

    await apply(ctx, { path: file.path, hash: maybeRemoteHash, editedAt: file.editedAt }, present);
  }
}

async function push(ctx: Cycle, present: Set<string>): Promise<void> {
  const { config, folder, state, report } = ctx;
  for (const path of [...present]) {
    const file = join(folder, path);
    const bytes = readFileSync(file);
    const hash = hashBytes(bytes);
    const maybeKnown = Option.fromUndefinedOr(state.known[path]);
    if (Option.isSome(maybeKnown) && maybeKnown.value === hash) continue;
    const maybeLater = await put(config, { path, hash, content: Buffer.from(bytes).toString("base64"), editedAt: editedAt(file) });
    if (Option.isNone(maybeLater)) {
      state.known[path] = hash;
      report.pushed.push(path);
    } else {
      await apply(ctx, { path, ...maybeLater.value }, present);
    }
  }

  // A path this folder agreed on that is no longer on disk was deleted here. The server keeps the
  // deletion, or the next machine to sync would upload the file again.
  for (const path of Object.keys(state.known)) {
    if (present.has(path)) continue;
    const absent = Option.getOrNull(Option.none<string>());
    const maybeLater = await put(config, { path, hash: absent, content: absent, editedAt: Date.now() });
    if (Option.isNone(maybeLater)) {
      delete state.known[path];
      report.pushed.push(`${path} (deleted)`);
    } else {
      await apply(ctx, { path, ...maybeLater.value }, present);
    }
  }
}

/** The server's version of a file, as it answers a refused write. */
interface ServerVersion {
  readonly hash: Option.Option<string>;
  readonly editedAt: number;
}

/**
 * Writes the server's version of a file here: its bytes with its edit time, or a deletion. Used by the
 * pull, and by the push when the server refuses a write because it holds a later edit, so a refused write
 * settles at once rather than waiting for a pull that may never list the file again.
 */
async function apply(ctx: Cycle, file: ServerVersion & { readonly path: string }, present: Set<string>): Promise<void> {
  const { config, folder, state, report } = ctx;
  const local = join(folder, file.path);
  if (Option.isNone(file.hash)) {
    rmSync(local, { force: true });
    removeEmptyParents(folder, local);
    present.delete(file.path);
    delete state.known[file.path];
    report.deletedLocally.push(file.path);
    return;
  }
  const remoteHash = file.hash.value;
  const content = new Uint8Array(await (await call(config, `/content/${remoteHash}`)).arrayBuffer());
  mkdirSync(dirname(local), { recursive: true });
  writeFileSync(local, content);
  utimesSync(local, new Date(), new Date(file.editedAt));
  state.known[file.path] = remoteHash;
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

/** None when the server took the write; otherwise the later version it holds instead. */
async function put(config: Config, request: PutFileRequest): Promise<Option.Option<ServerVersion>> {
  const response = await fetchServer(config, "/files", {
    method: "PUT",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(request),
  });
  if (response.status === 409) {
    const current = await response.json() as { currentHash: string | null; currentEditedAt: number };
    return Option.some({ hash: Option.fromNullOr(current.currentHash), editedAt: current.currentEditedAt });
  }
  if (!response.ok) throw await refused({ route: `PUT /files ${request.path}`, response });
  return Option.none();
}

async function call(config: Config, path: string): Promise<Response> {
  const response = await fetchServer(config, path);
  if (!response.ok) throw await refused({ route: `GET ${path}`, response });
  return response;
}
