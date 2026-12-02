import type { Database } from 'bun:sqlite';
import { Effect, Option, Schema } from 'effect';
import type { IHeld } from '../held';
import { keyOf } from '../key';
import { SourceEvent, Target, type EventKind, type ICommentSource, type Listed, type Listing } from '../source/interface';
import type { Delivery } from '../t3';
import { afterFailure, afterRead, asSet, KeptPlace } from '../watching';
import { THREAD_SHOWS_A_POST_AFTER_SECONDS, WatchStoreError, type Found, type ICommentStore, type KnownEvent, type Post, type Purpose } from './interface';

const SCHEMA = [
  `CREATE TABLE IF NOT EXISTS comment_sources (
    source TEXT PRIMARY KEY, cursor TEXT, read_at REAL, failing_since REAL, failure TEXT, watched TEXT
  )`,
  `CREATE TABLE IF NOT EXISTS comments (
    key TEXT PRIMARY KEY, source TEXT NOT NULL, found TEXT NOT NULL CHECK (found IN ('queued', 'before', 'agent')),
    kind TEXT NOT NULL, post TEXT NOT NULL, target_key TEXT NOT NULL, target TEXT NOT NULL, ref TEXT NOT NULL, url TEXT NOT NULL,
    opening TEXT, acknowledgement_line TEXT, found_at REAL NOT NULL, delivery TEXT
  )`,
  `CREATE INDEX IF NOT EXISTS comments_undelivered ON comments (target_key) WHERE found = 'queued' AND delivery IS NULL`,
  `CREATE TABLE IF NOT EXISTS comment_deliveries (
    id TEXT PRIMARY KEY, target_key TEXT NOT NULL, target TEXT NOT NULL, prepared_at REAL NOT NULL, told_at REAL
  )`,
  'CREATE INDEX IF NOT EXISTS comment_deliveries_untold ON comment_deliveries (target_key) WHERE told_at IS NULL',
  `CREATE TABLE IF NOT EXISTS comment_posts (
    id TEXT PRIMARY KEY, key TEXT NOT NULL REFERENCES comments (key), purpose TEXT NOT NULL CHECK (purpose IN ('reply', 'acknowledgement', 'edit')),
    added_at REAL NOT NULL, posting_at REAL, there_before TEXT, posted_at REAL, posted_post TEXT, posted_url TEXT, refused TEXT
  )`,
  'CREATE INDEX IF NOT EXISTS comment_posts_posted ON comment_posts (posted_post)',
];

interface EventRow { readonly key: string; readonly source: string; readonly kind: string; readonly post: string; readonly target: string; readonly ref: string; readonly url: string; readonly opening: string | null; readonly acknowledgement_line: string | null }
interface PostRow extends EventRow { readonly purpose: string; readonly posting_at: number | null; readonly there_before: string | null; readonly posted_post: string | null; readonly posted_url: string | null; readonly refused: string | null }
interface DeliveryRow { readonly id: string; readonly target: string }

const decodeKept = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Array(KeptPlace)));
const decodeTarget = Schema.decodeUnknownSync(Schema.fromJsonString(Target));
const decodeEvent = Schema.decodeUnknownSync(Schema.fromJsonString(SourceEvent));
const decodePosts = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Array(Schema.String)));

/** An approval whose acknowledgement was refused is never delivered: the agent could not say it is working on it. */
const DELIVERABLE = `NOT EXISTS (SELECT 1 FROM comment_posts p WHERE p.key = c.key AND p.purpose = 'acknowledgement' AND p.refused IS NOT NULL)`;

/** A target's key: the same for the same one, whatever order its parts are in. */
const targetKey = (t: Target) => keyOf({ of: t.kind, id: t.kind === 'project' ? t.id : t.url });
const heldEvent = (key: string) => `event-${key}.json`;
const heldMessage = (id: string) => `delivery-${id}.md`;
const heldPost = (id: string) => `post-${id}.md`;

const known = (r: EventRow): KnownEvent => ({ key: r.key, source: r.source, kind: r.kind as EventKind, post: r.post, target: decodeTarget(r.target), ref: r.ref, url: r.url, opening: r.opening, acknowledgementLine: r.acknowledgement_line });

/** The watch's tables in one SQLite database, and the words of what waits in files. Every statement is prepared as it opens, so a wrong one fails there. */
export class SqliteCommentStore implements ICommentStore {
  private readonly sql;

  constructor(private readonly db: Database, private readonly held: IHeld) {
    db.run('PRAGMA busy_timeout = 5000');
    for (const statement of SCHEMA) db.run(statement);
    const of = 'c.key, c.source, c.kind, c.post, c.target, c.ref, c.url, c.opening, c.acknowledgement_line';
    this.sql = {
      cursor: db.query<{ cursor: string | null }, [string]>('SELECT cursor FROM comment_sources WHERE source = ?'),
      known: db.query<{ key: string }, [string]>('SELECT key FROM comments WHERE key = ?'),
      insert: db.query<{ key: string }, [string, string, Found, string, string, string, string, string, string, string | null, string | null, number]>(
        `INSERT INTO comments (key, source, found, kind, post, target_key, target, ref, url, opening, acknowledgement_line, found_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (key) DO NOTHING RETURNING key`),
      moved: db.query<null, [string, string, number, string]>(
        `INSERT INTO comment_sources (source, cursor, read_at, watched) VALUES (?, ?, ?, ?)
         ON CONFLICT (source) DO UPDATE SET cursor = excluded.cursor, read_at = excluded.read_at, watched = excluded.watched, failing_since = NULL, failure = NULL`),
      failing: db.query<{ failing_since: number | null }, [string]>('SELECT failing_since FROM comment_sources WHERE source = ?'),
      failed: db.query<null, [string, number, string, string]>(
        `INSERT INTO comment_sources (source, failing_since, failure, watched) VALUES (?, ?, ?, ?)
         ON CONFLICT (source) DO UPDATE SET failing_since = COALESCE(failing_since, excluded.failing_since), failure = excluded.failure, watched = excluded.watched`),
      watched: db.query<{ watched: string | null }, [string]>('SELECT watched FROM comment_sources WHERE source = ?'),
      event: db.query<EventRow, [string]>(`SELECT ${of} FROM comments c WHERE c.key = ? AND c.found = 'queued'`),
      toDeliver: db.query<{ target_key: string }, []>(
        `SELECT target_key, MIN(at) AS first FROM (
           SELECT target_key, found_at AS at FROM comments c WHERE found = 'queued' AND delivery IS NULL AND ${DELIVERABLE}
           UNION ALL SELECT target_key, prepared_at AS at FROM comment_deliveries WHERE told_at IS NULL
         ) GROUP BY target_key ORDER BY first`),
      undelivered: db.query<{ key: string; source: string }, [string]>(`SELECT key, source FROM comments c WHERE target_key = ? AND found = 'queued' AND delivery IS NULL AND ${DELIVERABLE} ORDER BY found_at, rowid`),
      inDelivery: db.query<{ key: string }, [string, string]>(`UPDATE comments SET delivery = ? WHERE key = ? AND found = 'queued' AND delivery IS NULL RETURNING key`),
      prepare: db.query<null, [string, string, string, number]>('INSERT INTO comment_deliveries (id, target_key, target, prepared_at) VALUES (?, ?, ?, ?)'),
      untoldOne: db.query<{ id: string }, [string]>('SELECT id FROM comment_deliveries WHERE id = ? AND told_at IS NULL'),
      untold: db.query<DeliveryRow, [string]>('SELECT id, target FROM comment_deliveries WHERE target_key = ? AND told_at IS NULL ORDER BY prepared_at LIMIT 1'),
      told: db.query<null, [number, string]>('UPDATE comment_deliveries SET told_at = ? WHERE id = ? AND told_at IS NULL'),
      keysTold: db.query<{ key: string }, [string]>('SELECT key FROM comments WHERE delivery = ?'),
      addPost: db.query<null, [string, string, string, number]>('INSERT INTO comment_posts (id, key, purpose, added_at) VALUES (?, ?, ?, ?) ON CONFLICT (id) DO NOTHING'),
      post: db.query<PostRow, [string]>(`SELECT ${of}, p.purpose, p.posting_at, p.there_before, p.posted_post, p.posted_url, p.refused FROM comment_posts p JOIN comments c ON c.key = p.key WHERE p.id = ?`),
      posting: db.query<null, [number, string, string]>('UPDATE comment_posts SET posting_at = ?, there_before = COALESCE(there_before, ?) WHERE id = ?'),
      notPosted: db.query<null, [string]>('UPDATE comment_posts SET posting_at = NULL, there_before = NULL WHERE id = ?'),
      toPost: db.query<{ id: string }, [number]>(`SELECT id FROM comment_posts WHERE purpose <> 'acknowledgement' AND posted_at IS NULL AND refused IS NULL AND (posting_at IS NULL OR posting_at <= ?) ORDER BY added_at, rowid`),
      posted: db.query<null, [number, string, string, string]>('UPDATE comment_posts SET posted_at = ?, posted_post = ?, posted_url = ? WHERE id = ? AND posted_at IS NULL'),
      refused: db.query<null, [string, string]>('UPDATE comment_posts SET refused = ? WHERE id = ? AND posted_at IS NULL'),
      acknowledgement: db.query<{ posted_post: string }, [string]>(`SELECT posted_post FROM comment_posts WHERE key = ? AND purpose = 'acknowledgement' AND posted_post IS NOT NULL`),
      postedHere: db.query<{ id: string }, [string, string]>('SELECT p.id FROM comment_posts p JOIN comments c ON c.key = p.key WHERE c.source = ? AND p.posted_post = ?'),
      answered: db.query<{ id: string }, [string]>(`SELECT id FROM comment_posts WHERE key = ? AND purpose IN ('reply', 'edit') AND posted_post IS NOT NULL LIMIT 1`),
      newestThere: db.query<{ kind: string }, [string]>(
        `SELECT n.kind FROM comments e JOIN comments n ON n.source = e.source AND n.ref = e.ref AND n.found = 'queued' WHERE e.key = ? ORDER BY n.rowid DESC LIMIT 1`),
    };
  }

  *cursorOf(source: string): Effect.fn.Return<Option.Option<string>, WatchStoreError> {
    return Option.fromNullishOr((yield* this.attempt('read a cursor', () => this.sql.cursor.get(source)))?.cursor);
  }

  *take(input: { readonly source: string; readonly listing: Listing; readonly classify: (listed: Listed) => Found; readonly at: number }): Effect.fn.Return<ReadonlyArray<string>, WatchStoreError> {
    const { source, listing, classify, at } = input;
    return yield* this.attempt('take a listing', () => this.db.transaction(() => {
      const taken: string[] = [];
      for (const { event, ...listed } of listing.events) {
        if (this.sql.known.get(event.key) !== null) continue;
        const found = classify({ event, ...listed });
        // Written before its row is committed: a row without its words could not be delivered.
        if (found === 'queued') this.held.write({ name: heldEvent(event.key), text: JSON.stringify(event) });
        const row = this.sql.insert.get(event.key, source, found, event.kind, event.post, targetKey(event.target), JSON.stringify(event.target), event.ref, event.url, event.opening, event.acknowledgementLine, at);
        if (row !== null && found === 'queued') taken.push(row.key);
      }
      const kept = this.kept(source);
      this.sql.moved.run(source, listing.cursor, at, JSON.stringify(listing.watched.map((read) => afterRead({ kept: kept.find((k) => k.id === read.id) ?? null, read, at }))));
      return taken;
    }).immediate());
  }

  *listingFailed({ source, why, plain, at }: { readonly source: Pick<ICommentSource, 'id' | 'settings'>; readonly why: string; readonly plain: string; readonly at: number }): Effect.fn.Return<boolean, WatchStoreError> {
    return yield* this.attempt('record a failed listing', () => {
      const was = this.sql.failing.get(source.id)?.failing_since ?? null;
      const kept = this.kept(source.id);
      this.sql.failed.run(source.id, at, why, JSON.stringify(source.settings.map((settings) => afterFailure({ kept: kept.find((k) => k.id === settings.id) ?? null, settings, at, reason: plain }))));
      return was === null;
    });
  }

  *watched(source: Pick<ICommentSource, 'id' | 'settings'>): Effect.fn.Return<ReadonlyArray<KeptPlace>, WatchStoreError> {
    return yield* this.attempt('read what is watched', () => {
      const kept = this.kept(source.id);
      return source.settings.map((settings) => asSet({ kept: kept.find((k) => k.id === settings.id) ?? null, settings }));
    });
  }

  /** A source's places as the last read left them; none before the first. */
  private kept(source: string): ReadonlyArray<KeptPlace> {
    const text = this.sql.watched.get(source)?.watched ?? null;
    return text === null ? [] : decodeKept(text);
  }

  *event(key: string): Effect.fn.Return<Option.Option<KnownEvent>, WatchStoreError> {
    return Option.map(Option.fromNullishOr(yield* this.attempt('read an event', () => this.sql.event.get(key))), known);
  }

  *toDeliver(): Effect.fn.Return<ReadonlyArray<string>, WatchStoreError> {
    return (yield* this.attempt('read what to deliver', () => this.sql.toDeliver.all())).map((r) => r.target_key);
  }

  *undelivered(target: string): Effect.fn.Return<ReadonlyArray<{ readonly source: string; readonly event: SourceEvent }>, WatchStoreError> {
    return yield* this.attempt('read what to deliver', () => this.sql.undelivered.all(target).map((r) => ({ source: r.source, event: decodeEvent(this.held.read(heldEvent(r.key))) })));
  }

  *prepare(input: { readonly target: Target; readonly events: ReadonlyArray<string>; readonly message: string; readonly at: number }): Effect.fn.Return<Delivery, WatchStoreError> {
    const { target, events, message, at } = input;
    const id = keyOf({ of: targetKey(target), id: [...events].sort().join('\n') });
    return yield* this.attempt('prepare a delivery', () => {
      this.held.write({ name: heldMessage(id), text: message });
      try {
        return this.db.transaction(() => {
          for (const key of events) if (this.sql.inDelivery.get(id, key) === null) throw new Error(`${key} is in a delivery already`);
          this.sql.prepare.run(id, targetKey(target), JSON.stringify(target), at);
          return { id, target, message };
        }).immediate();
      } catch (e) {
        // It lost to another prepare: its words are no delivery's, unless that one is the same and waits to be told.
        if (this.sql.untoldOne.get(id) === null) this.held.remove(heldMessage(id));
        throw e;
      }
    });
  }

  *untold(target: string): Effect.fn.Return<Option.Option<Delivery>, WatchStoreError> {
    return yield* this.attempt('read a delivery', () => {
      const row = this.sql.untold.get(target);
      return row === null ? Option.none() : Option.some({ id: row.id, target: decodeTarget(row.target), message: this.held.read(heldMessage(row.id)) });
    });
  }

  *recordTold({ id, at }: { readonly id: string; readonly at: number }): Effect.fn.Return<void, WatchStoreError> {
    yield* this.attempt('record a delivery', () => {
      this.sql.told.run(at, id);
      // It is told: their words are kept no longer.
      for (const { key } of this.sql.keysTold.all(id)) this.held.remove(heldEvent(key));
      this.held.remove(heldMessage(id));
    });
  }

  *addPost({ key, purpose, text, at }: { readonly key: string; readonly purpose: Purpose; readonly text: string; readonly at: number }): Effect.fn.Return<string, WatchStoreError> {
    // One acknowledgement to an approval; a reply, or an edit, by its words.
    const id = keyOf({ of: key, id: purpose === 'acknowledgement' ? purpose : `${purpose}\n${text}` });
    return yield* this.attempt('keep a post to be made', () => {
      if (this.sql.event.get(key) === null) throw new Error(`${key} is no comment in the queue`);
      const was = this.sql.post.get(id);
      if (was === null) this.held.write({ name: heldPost(id), text });
      this.sql.addPost.run(id, key, purpose, at);
      return id;
    });
  }

  *post({ id, now }: { readonly id: string; readonly now: number }): Effect.fn.Return<Post, WatchStoreError> {
    return yield* this.attempt('read a post', () => {
      const row = this.sql.post.get(id);
      if (row === null) throw new Error(`there is no post ${id}`);
      const done = row.posted_post !== null || row.refused !== null;
      return {
        id, event: known(row), purpose: row.purpose as Purpose, text: done ? '' : this.held.read(heldPost(id)),
        mayHaveJustLanded: row.posting_at !== null && row.posting_at > now - THREAD_SHOWS_A_POST_AFTER_SECONDS,
        thereBefore: row.there_before === null ? null : decodePosts(row.there_before),
        posted: row.posted_post === null ? Option.none() : Option.some({ post: row.posted_post, url: row.posted_url ?? '' }),
        refused: row.refused,
      };
    });
  }

  *toPost(now: number): Effect.fn.Return<ReadonlyArray<string>, WatchStoreError> {
    return (yield* this.attempt('read the posts to make', () => this.sql.toPost.all(now - THREAD_SHOWS_A_POST_AFTER_SECONDS))).map((r) => r.id);
  }

  *recordPosting(input: { readonly id: string; readonly thereBefore: ReadonlyArray<string>; readonly at: number }): Effect.fn.Return<void, WatchStoreError> {
    yield* this.attempt('record a post about to be made', () => this.sql.posting.run(input.at, JSON.stringify(input.thereBefore), input.id));
  }

  *recordNotPosted(id: string): Effect.fn.Return<void, WatchStoreError> {
    yield* this.attempt('record a post not made', () => this.sql.notPosted.run(id));
  }

  *recordPosted(input: { readonly id: string; readonly post: string; readonly url: string; readonly at: number }): Effect.fn.Return<void, WatchStoreError> {
    yield* this.attempt('record a post', () => {
      this.sql.posted.run(input.at, input.post, input.url, input.id);
      this.held.remove(heldPost(input.id));
    });
  }

  *recordRefused({ id, why }: { readonly id: string; readonly why: string }): Effect.fn.Return<void, WatchStoreError> {
    yield* this.attempt('record a refusal', () => {
      this.sql.refused.run(why, id);
      this.held.remove(heldPost(id));
    });
  }

  *acknowledgementOf(key: string): Effect.fn.Return<Option.Option<string>, WatchStoreError> {
    return Option.fromNullishOr((yield* this.attempt('read an acknowledgement', () => this.sql.acknowledgement.get(key)))?.posted_post);
  }

  postedHere(input: { readonly source: string; readonly post: string }): boolean {
    return this.sql.postedHere.get(input.source, input.post) !== null;
  }

  isQueued(key: string): boolean {
    return this.sql.event.get(key) !== null;
  }

  isAnswered(key: string): boolean {
    return this.sql.answered.get(key) !== null;
  }

  standsRejected(key: string): boolean {
    return this.sql.newestThere.get(key)?.kind === 'plan rejected';
  }

  private attempt<A>(what: string, f: () => A): Effect.Effect<A, WatchStoreError> {
    return Effect.try({ try: f, catch: (e) => new WatchStoreError({ reason: `could not ${what}: ${e instanceof Error ? e.message : String(e)}` }) });
  }
}
