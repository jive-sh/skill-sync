import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { Array as EffectArray, Effect, Option, pipe } from 'effect';
import { Query, Table } from 'effect-qb';
import type { Database } from '../../database';
import { unavailableImages, type HeldImage, type ImagePlacement, type ImageReceipt, type ReplyImage } from '../images';
import { keyOf } from '../key';
import type { Refused } from '../source/interface';
import { WatchStoreError } from './interface';
import { ACTIVE_POST, post } from './posts';
import { comments, images, posts, replyParts, uploads } from './tables';

const invalid = () => unavailableImages('Use regular PNG, JPEG or WebP files in held/images/<reply key>/<draft>/ with no links, up to 10 MiB total.');
const limit = 10 * 1024 * 1024;
const checked = <A, E, R>(work: Effect.Effect<A, E, R>) => Effect.mapError(work, () => new WatchStoreError({ reason: 'could not save or read reply image receipts', imageRefusal: Option.none() }));

const i = Table.alias(images, 'i');
const u = Table.alias(uploads, 'u');
const p = Table.alias(posts, 'p');
const c = Table.alias(comments, 'c');
const part = Table.alias(replyParts, 'part');

const currentUid = (): Option.Option<number> => Option.map(Option.fromUndefinedOr(process.getuid), (getuid) => getuid.call(process));
const ownedByCurrentUser = (uid: number): boolean => Option.contains(currentUid(), uid);
const folderOf = (imagePath: string): Option.Option<string> => EffectArray.head(imagePath.split('/'));

/** The draft directory is private to one reply. Refuse aliases, links and devices before reading any bytes. */
function read(maybeRoot: Option.Option<string>, key: string, image: ImagePlacement, remaining: number) {
  const maybeMatch = Option.fromNullOr(/^([a-zA-Z0-9_-]{1,80})\/([a-zA-Z0-9_-]{1,100})\.(png|jpe?g|webp)$/.exec(image.path));
  const maybeDraftFolder = Option.flatMap(maybeMatch, (match) => EffectArray.get(match, 1));
  const maybeExtension = Option.flatMap(maybeMatch, (match) => EffectArray.get(match, 3));
  if (Option.isNone(maybeRoot) || maybeRoot.value === '' || Option.isNone(maybeDraftFolder) || Option.isNone(maybeExtension) || !/^[a-f0-9]{24}$/.test(key)) throw invalid();
  const root = maybeRoot.value;
  const draftFolder = maybeDraftFolder.value;
  const extension = maybeExtension.value;
  const held = fs.lstatSync(root);
  if (!held.isDirectory() || !ownedByCurrentUser(held.uid) || (held.mode & 0o022)) throw invalid();
  let folder = fs.realpathSync(root);
  for (const name of ['images', key, draftFolder]) {
    folder = path.join(folder, name);
    const info = fs.lstatSync(folder);
    if (!info.isDirectory() || !ownedByCurrentUser(info.uid) || (info.mode & 0o022)) throw invalid();
  }
  const file = path.join(folder, path.basename(image.path));
  const before = fs.lstatSync(file);
  if (!before.isFile() || before.nlink !== 1 || !ownedByCurrentUser(before.uid) || before.size <= 0 || before.size > remaining) throw invalid();
  const fd = fs.openSync(file, fs.constants.O_NOFOLLOW | fs.constants.O_RDONLY | fs.constants.O_NONBLOCK);
  try {
    const stat = fs.fstatSync(fd);
    if (stat.ino !== before.ino || stat.dev !== before.dev || stat.size !== before.size || fs.realpathSync(file) !== file) throw invalid();
    const bytes = Buffer.alloc(stat.size);
    if (fs.readSync(fd, bytes, 0, stat.size, 0) !== stat.size) throw invalid();
    const format = extension === 'jpg' ? 'jpeg' : extension;
    const digest = createHash('sha256').update(bytes).digest('hex');
    return { file, folder, bytes, digest, format };
  } finally { fs.closeSync(fd); }
}

export interface TrackedImage {
  readonly id: string;
  readonly slot: number;
  readonly ref: string;
  readonly remote: string;
  readonly name: string;
  readonly digest: string;
}

/** Receipts survive restarts. Only the pending manifest holds local names and alt text. */
export class SqliteImages {
  constructor(private readonly database: Database, private readonly root: Option.Option<string>) {}

  /** Called inside the same transaction as the post, only for a new draft. */
  *reserve(id: string, key: string, placed: ReadonlyArray<ImagePlacement>) {
    const maybeFolder = Option.flatMap(EffectArray.head(placed), (first) => folderOf(first.path));
    if (Option.isNone(maybeFolder)) return yield* Effect.fail(invalid());
    const folder = maybeFolder.value;
    const owner = keyOf({ of: key, id: folder.toLowerCase() });
    const used = yield* this.database.execute(pipe(
      Query.select({ id: i.id }), Query.from(i), Query.innerJoin(post, Query.eq(post.id, i.id)), Query.where(Query.and(Query.eq(i.folder, owner), ACTIVE_POST)), Query.limit(1),
    ));
    if (used.length > 0) return yield* Effect.fail(unavailableImages('That image folder belongs to another reply. Use a new folder.'));
    const pending = yield* Effect.try({
      try: () => {
        let remaining = limit;
        return placed.map((image) => {
          if (!Option.contains(folderOf(image.path), folder)) throw invalid();
          const file = read(this.root, key, image, remaining);
          remaining -= file.bytes.length;
          return { ...image, digest: file.digest };
        });
      },
      catch: invalid,
    });
    yield* this.database.execute(Query.insert(images, { id, folder: owner, pending }));
  }

  private *pending(id: string) {
    const rows = yield* checked(this.database.execute(pipe(
      Query.select({ pending: i.pending }), Query.from(i), Query.where(Query.and(Query.eq(i.id, id), Query.isNotNull(i.pending))),
    )));
    return Option.getOrElse(Option.flatMap(EffectArray.head(rows), (row) => Option.fromNullOr(row.pending)), () => []);
  }

  *load(id: string, key: string): Effect.fn.Return<ReplyImage[], Refused | WatchStoreError> {
    const loaded: ReplyImage[] = [];
    for (const [slot, image] of (yield* this.pending(id)).entries()) {
      const { bytes, digest, format } = yield* Effect.try({ try: () => read(this.root, key, image, limit), catch: invalid });
      if (digest !== image.digest) return yield* Effect.fail(unavailableImages('A reply image changed after submission.'));
      const decoder = yield* Effect.try({ try: () => new Bun.Image(bytes, { maxPixels: 25_000_000 }), catch: invalid });
      const metadata = yield* Effect.tryPromise({ try: () => decoder.metadata(), catch: invalid });
      if (metadata.format !== format || (format === 'jpeg' && bytes.readUInt16BE(bytes.length - 2) !== 0xffd9)) return yield* Effect.fail(invalid());
      yield* Effect.tryPromise({ try: () => decoder.resize(1, 1).png().bytes(), catch: invalid });
      loaded.push({ ...image, bytes, name: 'reply-' + id + '-' + slot + '.' + format, mime: 'image/' + format });
    }
    return loaded;
  }

  *receipt(id: string, slot: number, image: ReplyImage): Effect.fn.Return<ImageReceipt<WatchStoreError>, WatchStoreError> {
    const { database } = this;
    const kept = yield* checked(database.execute(pipe(
      Query.select({ remote: u.remote }), Query.from(u), Query.where(Query.and(Query.eq(u.id, id), Query.eq(u.slot, slot))),
    )));
    return {
      previous: Option.map(EffectArray.head(kept), (row) => row.remote),
      *save(remote) {
        yield* checked(database.execute(pipe(
          Query.insert(uploads, { id, slot, remote, name: image.name, digest: image.digest }), Query.onConflict(['id', 'slot'], { update: { remote } }),
        )));
      },
    };
  }

  *hasDeliveredPart(id: string): Effect.fn.Return<boolean, WatchStoreError> {
    const delivered = yield* checked(this.database.execute(pipe(
      Query.select({ id: i.id }), Query.from(i), Query.innerJoin(part, Query.eq(part.id, i.id)),
      Query.where(Query.and(Query.eq(i.id, id), Query.isNotNull(i.pending))), Query.limit(1),
    )));
    return delivered.length > 0;
  }

  *tracked(source: string): Effect.fn.Return<ReadonlyArray<TrackedImage>, WatchStoreError> {
    return yield* checked(this.database.execute(pipe(
      Query.select({ id: u.id, slot: u.slot, ref: c.ref, remote: u.remote, name: u.name, digest: u.digest }),
      Query.from(u), Query.innerJoin(p, Query.eq(p.id, u.id)), Query.innerJoin(c, Query.eq(c.key, p.key)), Query.where(Query.eq(c.source, source)),
    )));
  }

  *forget(image: TrackedImage): Effect.fn.Return<void, WatchStoreError> {
    yield* checked(this.database.execute(pipe(
      Query.delete(uploads), Query.where(Query.and(Query.eq(uploads.id, image.id), Query.eq(uploads.slot, image.slot), Query.eq(uploads.remote, image.remote))),
    )));
  }

  /** A recorded post is the durable boundary. Retry interrupted cleanup without ever posting again. */
  *cleanup(): Effect.fn.Return<void, WatchStoreError> {
    const outstanding = yield* checked(this.database.execute(pipe(
      Query.select({ id: i.id, key: p.key }), Query.from(i), Query.innerJoin(p, Query.eq(p.id, i.id)),
      Query.where(Query.and(Query.isNotNull(i.pending), Query.isNotNull(p.posted_post))),
    )));
    for (const { id, key } of outstanding) {
      let complete = true;
      for (const image of yield* this.pending(id)) {
        try {
          const current = read(this.root, key, image, limit);
          if (current.digest === image.digest) fs.unlinkSync(current.file);
          if (fs.readdirSync(current.folder).length === 0) fs.rmdirSync(current.folder);
        } catch (e) {
          if (!(e instanceof Error && 'code' in e && e.code === 'ENOENT')) complete = false;
        }
      }
      if (complete) yield* checked(this.database.execute(pipe(Query.update(images, { pending: Option.getOrNull(Option.none<ReadonlyArray<HeldImage>>()) }), Query.where(Query.eq(images.id, id)))));
    }
  }
}
