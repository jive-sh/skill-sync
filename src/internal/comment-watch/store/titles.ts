import { Array as EffectArray, Effect, Option, pipe } from 'effect';
import { Query, Table } from 'effect-qb';
import { databaseFailure, type Database } from '../../database';
import { keyOf } from '../key';
import { titleKey, titleSuggestion } from '../title';
import type { SourceEvent, SuggestedTitle } from '../source/interface';
import { WatchStoreError, type IThreadTitles } from './interface';
import { ACTIVE_POST, post } from './posts';
import { attempts, comments, conversationTitles, posts, titleOverflows, titlesGiven, titleSuggestions } from './tables';

const s = Table.alias(titleSuggestions, 's');
const p = Table.alias(posts, 'p');
const c = Table.alias(comments, 'c');
const o = Table.alias(conversationTitles, 'o');
const g = Table.alias(titlesGiven, 'g');
const a = Table.alias(attempts, 'a');
const later = Table.alias(attempts, 'later');
const earlier = Table.alias(titleSuggestions, 'earlier');

// A reply needs its own posted receipt. Recovery claims share one start receipt but have distinct attempts.
// Only the first title suggested for a message or attempt is reviewed, whichever agent's reply it came with,
// unless that reply was refused or sent back. A title a person chose is never replaced: the conversation had none,
// or the title shown with the event is the one the watch last gave it.
const READY = pipe(
  Query.select({
    id: s.id, source: c.source, target: c.target, ref: c.ref, conversation: o.conversation, found: o.title_key, post: p.posted_post, attempt: s.attempt, suggestion: s.suggestion,
  }),
  Query.from(s),
  Query.innerJoin(p, Query.eq(p.id, s.post_id)),
  Query.innerJoin(c, Query.eq(c.key, p.key)),
  Query.leftJoin(o, Query.eq(o.key, c.key)),
  Query.leftJoin(g, Query.and(Query.eq(g.source, c.source), Query.eq(g.conversation, o.conversation))),
  Query.where(Query.and(
    Query.eq(c.found, 'queued'), Query.isNull(s.finished_at), Query.isNotNull(p.posted_post), Query.isNull(p.refused),
    Query.or(Query.isNull(o.key), Query.eq(g.title_key, o.title_key)),
    Query.or(
      Query.and(Query.eq(s.attempt, 0), Query.eq(p.purpose, 'reply')),
      Query.and(Query.eq(p.purpose, 'acknowledgement'), Query.eq(c.kind, 'plan approved'), Query.exists(pipe(
        Query.select({ value: a.key }), Query.from(a),
        Query.where(Query.and(
          Query.eq(a.key, c.key), Query.eq(a.attempt, s.attempt), Query.isNotNull(a.claimed_at), Query.in(a.state, 'running', 'completed'),
          Query.not(Query.exists(pipe(
            Query.select({ value: later.key }), Query.from(later), Query.where(Query.and(Query.eq(later.key, a.key), Query.gt(later.attempt, a.attempt))),
          ))),
        )),
      ))),
    ),
    Query.not(Query.exists(pipe(
      Query.select({ value: earlier.id }), Query.from(earlier), Query.innerJoin(post, Query.eq(post.id, earlier.post_id)),
      Query.where(Query.and(Query.eq(post.key, c.key), Query.eq(earlier.attempt, s.attempt), Query.lt(earlier.rowid, s.rowid), ACTIVE_POST)),
    ))),
  )),
);

const attempted = <A, E, R>(work: Effect.Effect<A, E, R>) => Effect.mapError(work, (error) =>
  error instanceof WatchStoreError ? error : new WatchStoreError({ reason: `thread title: ${databaseFailure(error)}`, imageRefusal: Option.none() }));

export class SqliteThreadTitles implements IThreadTitles {
  constructor(private readonly database: Database) {}

  /** These writes join the transaction that accepts the event, reply or claim. */
  *recordOverflow({ id, words }: { id: string; words: number }) {
    yield* this.database.execute(Query.insert(titleOverflows, { post_id: id, words }));
  }

  *capture({ key, source, title }: { key: string; source: string; title: NonNullable<SourceEvent['conversationTitle']> }) {
    const { conversation } = title;
    const found = titleKey({ conversation, title: title.title });
    yield* this.database.execute(Query.insert(conversationTitles, { key, conversation, title_key: found }));
    if (title.givenByWatch) {
      yield* this.database.execute(pipe(
        Query.insert(titlesGiven, { source, conversation, title_key: found }), Query.onConflict(['source', 'conversation'], {}),
      ));
    }
  }

  *suggest({ id, name, attempt }: { id: string; name: string; attempt: number }) {
    const maybeName = titleSuggestion(name);
    if (Option.isNone(maybeName)) return;
    yield* this.database.execute(pipe(
      Query.insert(titleSuggestions, { id: keyOf({ of: id, id: String(attempt) }), post_id: id, attempt, suggestion: maybeName.value }),
      Query.onConflict(['post_id', 'attempt'], {}),
    ));
  }

  *pending(): Effect.fn.Return<ReadonlyArray<string>, WatchStoreError> {
    const rows = yield* attempted(this.database.execute(pipe(READY, Query.orderBy(s.rowid))));
    return rows.map((r) => r.id);
  }

  *get(id: string): Effect.fn.Return<Option.Option<SuggestedTitle>, WatchStoreError> {
    const rows = yield* attempted(this.database.execute(pipe(READY, Query.where(Query.eq(s.id, id)))));
    return Option.flatMap(EffectArray.head(rows), ({ source, ref, target, post: posted, attempt, suggestion, conversation, found }) =>
      Option.map(Option.fromNullOr(posted), (postedId) => ({
        source, ref, target, post: postedId, claim: attempt > 0, suggestion,
        maybeFound: Option.all({ conversation: Option.fromNullOr(conversation), titleKey: Option.fromNullOr(found) }),
      })));
  }

  *finish({ id, outcome, applied, at }: { id: string; outcome: string; applied: boolean; at: number }): Effect.fn.Return<void, WatchStoreError> {
    yield* attempted(this.database.transaction(Effect.gen({ self: this }, function* () {
      const maybeReady = applied ? yield* this.get(id) : Option.none();
      if (Option.isSome(maybeReady) && Option.isSome(maybeReady.value.maybeFound)) {
        const { source, suggestion, maybeFound: { value: { conversation, titleKey: found } } } = maybeReady.value;
        yield* this.database.execute(pipe(
          Query.update(titlesGiven, { title_key: titleKey({ conversation, title: suggestion }) }),
          Query.where(Query.and(Query.eq(titlesGiven.source, source), Query.eq(titlesGiven.conversation, conversation), Query.eq(titlesGiven.title_key, found))),
        ));
      }
      yield* this.database.execute(pipe(
        Query.update(titleSuggestions, { finished_at: at, outcome, suggestion: '' }),
        Query.where(Query.and(Query.eq(titleSuggestions.id, id), Query.isNull(titleSuggestions.finished_at))),
      ));
    })));
  }
}
