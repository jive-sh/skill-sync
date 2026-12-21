import { Effect, Option, Schema } from 'effect';
import fs from 'node:fs';
import path from 'node:path';
import { keyOf } from '../key';
import type { ServiceUnavailable } from '../source/interface';
import type { WatchStoreError } from '../store/interface';
import { DRAFTING_INSTRUCTIONS, draftingUnavailable, type DraftingTurn, type IDraftingSession } from './drafting';

const Receipt = Schema.fromJsonString(Schema.Union([
  Schema.Struct({ prompt: Schema.NonEmptyString, draft: Schema.optionalKey(Schema.NonEmptyString) }),
  Schema.Struct({ review: Schema.Literals(['pending', 'unconfirmed']), key: Schema.String }),
  Schema.Struct({ reviewResult: Schema.String }),
]));

/** Persist the exact work before claiming the delivery. A retry can only recover
 * that prompt or check the original approved action. The transport handles text only. */
export class DurableDraftingSession implements IDraftingSession {
  private readonly running = new Set<string>();
  private readonly failed = new Set<string>();

  constructor(private readonly config: {
    readonly service: string;
    readonly folder: string;
    readonly signal: AbortSignal;
    readonly invoke: (requestId: string, prompt: string) => Promise<string>;
    readonly decode: (draft: string) => string;
  }) {}

  get service() { return this.config.service; }

  private receipt(id: string) { return path.join(this.config.folder, keyOf({ of: 'comment', id }) + '.json'); }

  private save(file: string, data: typeof Receipt.Type, first = false) {
    const pending = file + '.' + crypto.randomUUID() + '.pending';
    fs.writeFileSync(pending, JSON.stringify(data), { mode: 0o600 });
    // A competing first claim must never replace a result the winning process has already published.
    if (!first) return fs.renameSync(pending, file);
    try { fs.linkSync(pending, file); }
    finally { fs.rmSync(pending, { force: true }); }
  }

  *turn({ id, run, message, approval, beforeSend, wake }: DraftingTurn): Effect.fn.Return<Option.Option<string>, ServiceUnavailable | WatchStoreError> {
    const unavailable = (reason: string) => draftingUnavailable({ service: this.service, reason });
    if (this.running.has(id)) return Option.none();
    if (this.failed.delete(id)) return yield* Effect.fail(unavailable('The harness did not confirm a draft. The next attempt will reconcile the same request.'));
    const file = this.receipt(id);
    const { signal, invoke } = this.config;
    const persist = (data: typeof Receipt.Type) => Effect.try({
      try: () => this.save(file, data),
      catch: () => unavailable('could not persist the assigned request'),
    });
    const review = approval?.reviewAction;
    // Freeze the request before the database claim. Even a crash immediately after that claim
    // leaves either a report-only prompt or the precise review selection to reconcile.
    let saved = yield* Effect.try({
      try: (): typeof Receipt.Type => {
        if (run.dispatched !== null || fs.existsSync(file)) {
          return Schema.decodeUnknownSync(Receipt)(fs.readFileSync(file, 'utf8'));
        }
        const prompt = approval?.prompt ?? [DRAFTING_INSTRUCTIONS, 'Do not use tools or send any messages outside this thread.', message].join('\n\n');
        const first = review ? { key: review.key, review: 'pending' as const } : { prompt };
        fs.mkdirSync(this.config.folder, { recursive: true, mode: 0o700 });
        this.save(file, first, true);
        return first;
      },
      catch: () => unavailable('could not persist or recover the assigned request'),
    });
    if (run.dispatched === null) yield* beforeSend;
    if ('reviewResult' in saved) return Option.some(saved.reviewResult);
    if ('review' in saved) {
      if (!review || saved.key !== review.key) {
        return yield* Effect.fail(unavailable('the original review job cannot be confirmed'));
      }
      if (saved.review === 'unconfirmed') return Option.some(review.unconfirmed);
      this.running.add(id);
      const result = yield* Effect.tryPromise({
        try: review.check,
        catch: () => unavailable('the approved review job has no confirmed result'),
      }).pipe(
        Effect.tapError(() => persist({ key: review.key, review: 'unconfirmed' })),
        Effect.ensuring(Effect.sync(() => { this.running.delete(id); })),
      );
      if (typeof result === 'object') return Option.none();
      if (result !== undefined) {
        yield* persist({ reviewResult: result });
        return Option.some(result);
      }
      if (run.dispatched !== null) return yield* Effect.fail(unavailable('the pending review no longer matches the approved plan'));
      saved = { prompt: approval.prompt };
      yield* persist(saved);
    }
    if (saved.draft !== undefined) return Option.some(this.config.decode(saved.draft));
    this.running.add(id);
    void invoke('comment:' + id, saved.prompt)
      .then(draft => { if (!signal.aborted) this.save(file, { ...saved, draft }); })
      .catch(() => { this.failed.add(id); })
      .finally(() => {
        this.running.delete(id);
        if (!signal.aborted) wake();
      });
    return Option.none();
  }

  release(id: string) {
    this.failed.delete(id);
    fs.rmSync(this.receipt(id), { force: true });
  }
}
