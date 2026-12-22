import type { Database } from 'bun:sqlite';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { Effect, Schema } from 'effect';
import { HeldImage, unavailableImages, type ImagePlacement, type ImageReceipt, type ReplyImage } from '../images';
import { keyOf } from '../key';
import type { Refused } from '../source/interface';
import { WatchStoreError } from './interface';

const manifest = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Array(HeldImage)));
const invalid = () => unavailableImages('Use regular PNG, JPEG or WebP files in held/images/<reply key>/<draft>/ with no links, up to 10 MiB total.');
const limit = 10 * 1024 * 1024;
const checked = <A>(f: () => A) => Effect.try({ try: f, catch: () => new WatchStoreError({ reason: 'could not save or read reply image receipts' }) });

/** The draft directory is private to one reply. Refuse aliases, links and devices before reading any bytes. */
function read(root: string | undefined, key: string, image: ImagePlacement, remaining: number) {
  const match = /^([a-zA-Z0-9_-]{1,80})\/([a-zA-Z0-9_-]{1,100})\.(png|jpe?g|webp)$/.exec(image.path);
  if (!root || !match || !/^[a-f0-9]{24}$/.test(key)) throw invalid();
  const held = fs.lstatSync(root);
  if (!held.isDirectory() || held.uid !== process.getuid?.() || (held.mode & 0o022)) throw invalid();
  let folder = fs.realpathSync(root);
  for (const name of ['images', key, match[1]!]) {
    folder = path.join(folder, name);
    const info = fs.lstatSync(folder);
    if (!info.isDirectory() || info.uid !== process.getuid?.() || (info.mode & 0o022)) throw invalid();
  }
  const file = path.join(folder, path.basename(image.path));
  const before = fs.lstatSync(file);
  if (!before.isFile() || before.nlink !== 1 || before.uid !== process.getuid?.() || before.size <= 0 || before.size > remaining) throw invalid();
  const fd = fs.openSync(file, fs.constants.O_NOFOLLOW | fs.constants.O_RDONLY | fs.constants.O_NONBLOCK);
  try {
    const stat = fs.fstatSync(fd);
    if (stat.ino !== before.ino || stat.dev !== before.dev || stat.size !== before.size || fs.realpathSync(file) !== file) throw invalid();
    const bytes = Buffer.alloc(stat.size);
    if (fs.readSync(fd, bytes, 0, stat.size, 0) !== stat.size) throw invalid();
    const format = match[3] === 'jpg' ? 'jpeg' : match[3]!;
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
  private readonly sql;
  constructor(db: Database, private readonly root: string | undefined) {
    db.run('CREATE TABLE IF NOT EXISTS comment_images (id TEXT PRIMARY KEY REFERENCES comment_posts(id), folder TEXT NOT NULL, pending TEXT)');
    db.run('CREATE TABLE IF NOT EXISTS comment_uploads (id TEXT REFERENCES comment_images(id), slot INTEGER, remote TEXT NOT NULL, name TEXT NOT NULL, digest TEXT NOT NULL, PRIMARY KEY(id,slot))');
    this.sql = {
      reserve: db.query<null, [string, string, string]>('INSERT INTO comment_images VALUES (?,?,?)'),
      used: db.query<{ id: string }, [string]>(
        "SELECT i.id FROM comment_images i JOIN comment_posts p ON i.id=p.id WHERE i.folder=? AND p.refused IS NULL AND NOT EXISTS (SELECT 1 FROM comment_post_styles s WHERE s.id=p.id AND s.verdict <> 'passes')"),
      pending: db.query<{ pending: string }, [string]>('SELECT pending FROM comment_images WHERE id=? AND pending IS NOT NULL'),
      cleaned: db.query<null, [string]>('UPDATE comment_images SET pending=NULL WHERE id=?'),
      receipt: db.query<{ remote: string }, [string, number]>('SELECT remote FROM comment_uploads WHERE id=? AND slot=?'),
      save: db.query<null, [string, number, string, string, string]>('INSERT INTO comment_uploads VALUES (?,?,?,?,?) ON CONFLICT(id,slot) DO UPDATE SET remote=excluded.remote'),
      tracked: db.query<TrackedImage, [string]>('SELECT u.*,c.ref FROM comment_uploads u JOIN comment_posts p ON p.id=u.id JOIN comments c ON c.key=p.key WHERE c.source=?'),
      forget: db.query<null, [string, number, string]>('DELETE FROM comment_uploads WHERE id=? AND slot=? AND remote=?'),
      deliveredPart: db.query<{ id: string }, [string]>('SELECT i.id FROM comment_images i JOIN comment_reply_parts p ON p.id=i.id WHERE i.id=? AND i.pending IS NOT NULL LIMIT 1'),
      outstanding: db.query<{ id: string; key: string }, []>('SELECT i.id,p.key FROM comment_images i JOIN comment_posts p ON i.id=p.id WHERE i.pending IS NOT NULL AND p.posted_post IS NOT NULL'),
    };
  }

  /** Called inside the same transaction as the post, only for a new draft. */
  reserve(id: string, key: string, images: ReadonlyArray<ImagePlacement>) {
    const folder = images[0]!.path.split('/')[0]!;
    const owner = keyOf({ of: key, id: folder.toLowerCase() });
    if (this.sql.used.get(owner)) throw unavailableImages('That image folder belongs to another reply. Use a new folder.');
    let remaining = limit;
    const pending = images.map(image => {
      if (image.path.split('/')[0] !== folder) throw invalid();
      let file;
      try { file = read(this.root, key, image, remaining); }
      catch { throw invalid(); }
      remaining -= file.bytes.length;
      return { ...image, digest: file.digest };
    });
    this.sql.reserve.run(id, owner, JSON.stringify(pending));
  }

  *load(id: string, key: string): Effect.fn.Return<ReplyImage[], Refused | WatchStoreError> {
    const row = yield* checked(() => this.sql.pending.get(id));
    if (!row) return [];
    const images: ReplyImage[] = [];
    for (const [slot, image] of manifest(row.pending).entries()) {
      const { bytes, digest, format } = yield* Effect.try({ try: () => read(this.root, key, image, limit), catch: invalid });
      if (digest !== image.digest) return yield* Effect.fail(unavailableImages('A reply image changed after submission.'));
      const decoder = yield* Effect.try({ try: () => new Bun.Image(bytes, { maxPixels: 25_000_000 }), catch: invalid });
      const metadata = yield* Effect.tryPromise({ try: () => decoder.metadata(), catch: invalid });
      if (metadata.format !== format || (format === 'jpeg' && bytes.readUInt16BE(bytes.length - 2) !== 0xffd9)) return yield* Effect.fail(invalid());
      yield* Effect.tryPromise({ try: () => decoder.resize(1, 1).png().bytes(), catch: invalid });
      images.push({ ...image, bytes, name: 'reply-' + id + '-' + slot + '.' + format, mime: 'image/' + format });
    }
    return images;
  }

  *receipt(id: string, slot: number, image: ReplyImage): Effect.fn.Return<ImageReceipt<WatchStoreError>, WatchStoreError> {
    const sql = this.sql;
    const previous = yield* checked(() => sql.receipt.get(id, slot)?.remote ?? null);
    return { previous, *save(remote) { yield* checked(() => sql.save.run(id, slot, remote, image.name, image.digest)); } };
  }

  *hasDeliveredPart(id: string) { return yield* checked(() => this.sql.deliveredPart.get(id) !== null); }
  *tracked(source: string) { return yield* checked(() => this.sql.tracked.all(source)); }
  *forget(image: TrackedImage) { yield* checked(() => this.sql.forget.run(image.id, image.slot, image.remote)); }

  /** A recorded post is the durable boundary. Retry interrupted cleanup without ever posting again. */
  cleanup() {
    for (const { id, key } of this.sql.outstanding.all()) {
      const pending = this.sql.pending.get(id);
      if (!pending) continue;
      let complete = true;
      for (const image of manifest(pending.pending)) {
        try {
          const current = read(this.root, key, image, limit);
          if (current.digest === image.digest) fs.unlinkSync(current.file);
          if (fs.readdirSync(current.folder).length === 0) fs.rmdirSync(current.folder);
        } catch (e) {
          if (!(e instanceof Error && 'code' in e && e.code === 'ENOENT')) complete = false;
        }
      }
      if (complete) this.sql.cleaned.run(id);
    }
  }
}
