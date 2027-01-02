/**
 * THE AGENT HARNESS: the drafting session of the dispatch experiment's `custom` variant, run by skill-sync itself. A
 * draft runs on the inference subscriptions in their configured order, through the one selection the watch's writers and
 * Jev also use (`writer/selection.ts`). Each subscription's agent is driven over the Agent Client Protocol (`acp.ts`). A
 * usage limit moves the draft to the next subscription, and the selection skips the limited one until its reset. Every
 * message of every agent session goes to the harness log (`log.ts`). The result is kept as a receipt file, outside the
 * log, until its delivery is told.
 */
import { OutsideServiceUnavailable } from '@jive-sh/workflow-platform';
import { Effect, Exit, Option, pipe, Schema } from 'effect';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { unavailable as subscriptionUnavailable } from '../../writer/selection';
import type { WriterSelection } from '../../writer/selection';
import type { ServiceUnavailable } from '../source/interface';
import type { WatchStoreError } from '../store/interface';
import { DRAFTING_INSTRUCTIONS, draftingUnavailable, type DraftingTurn, type IDraftingSession } from '../dispatch/drafting';
import type { IAcpClient } from './acp';
import type { IHarnessLog } from './log';

const SERVICE = 'agent harness';
const unavailable = (reason: string) => draftingUnavailable({ service: SERVICE, reason });

/** What a turn left: its draft, or why it has none. Either is final: a claimed turn is never run again. */
const Receipt = Schema.fromJsonString(Schema.Union([
  Schema.Struct({ session: Schema.String, draft: Schema.NonEmptyString }),
  Schema.Struct({ session: Schema.String, failure: Schema.String }),
]));

const isObject = (value: unknown): value is object =>
  typeof value === 'object' && Option.isSome(Option.fromNullOr(value));

const describe = (failure: unknown): string => {
  if (failure instanceof OutsideServiceUnavailable) return failure.reason;
  if (isObject(failure) && 'reason' in failure && typeof failure.reason === 'string') return failure.reason;
  return failure instanceof Error ? failure.message : String(failure);
};

export class AgentHarness implements IDraftingSession {
  readonly service = SERVICE;

  constructor(private readonly config: {
    /** Where receipts and each session's empty working folder are kept: `~/.jive/comment-watch/harness`. */
    readonly folder: string;
    readonly log: IHarnessLog;
    readonly acp: IAcpClient;
    /** The inference subscriptions in their configured order, shared with the watch's writers. */
    readonly selection: Pick<WriterSelection, 'run'>;
    readonly timeoutMs: number;
  }) {}

  private receipt(id: string) { return path.join(this.config.folder, `${id}.json`); }

  *turn({ id, run, message, beforeSend, wake }: DraftingTurn): Effect.fn.Return<Option.Option<string>, ServiceUnavailable | WatchStoreError> {
    const receipt = this.receipt(id);
    if (Option.isSome(Option.fromNullOr(run.dispatched))) {
      const kept = yield* Effect.try({
        try: () => Schema.decodeUnknownOption(Receipt)(fs.readFileSync(receipt, 'utf8')),
        catch: () => unavailable('waiting for the original turn, or its end is unknown'),
      });
      if (Option.isNone(kept) || kept.value.session !== run.session) return yield* Effect.fail(unavailable('no valid result from the assigned session'));
      if ('failure' in kept.value) return yield* Effect.fail(unavailable(`the original turn failed, and no turn is repeated: ${kept.value.failure}`));
      return Option.some(kept.value.draft);
    }
    yield* Effect.try({
      try: () => fs.mkdirSync(this.config.folder, { recursive: true, mode: 0o700 }),
      catch: () => unavailable('cannot create the private output folder'),
    });
    yield* beforeSend;
    // The turn runs on its own, and wakes Deliver when it has left its receipt.
    yield* Effect.forkDetach(pipe(
      Effect.exit(this.draft({ id, message })),
      Effect.flatMap((exit) => Effect.sync(() => {
        const result = Exit.isSuccess(exit) ? { session: run.session, draft: exit.value }
          : { session: run.session, failure: Option.match(Exit.findErrorOption(exit), { onNone: () => 'the turn was interrupted or crashed', onSome: describe }) };
        const pending = `${receipt}.pending`;
        fs.writeFileSync(pending, JSON.stringify(result), { mode: 0o600 });
        fs.renameSync(pending, receipt);
      })),
      Effect.catchCause(() => Effect.void),
      Effect.ensuring(Effect.sync(wake)),
    ));
    return Option.none();
  }

  /** The draft from the first subscription in order that takes it. A usage limit or an agent that cannot run moves it to the next. */
  private draft({ id, message }: { readonly id: string; readonly message: string }) {
    const { folder, log, acp, selection, timeoutMs } = this.config;
    return selection.run((subscription) => Effect.scoped(Effect.gen(function* () {
      const maybeLaunch = subscription.acpAgent();
      if (Option.isNone(maybeLaunch)) return yield* Effect.fail(subscriptionUnavailable(subscription.tool, 'has no Agent Client Protocol agent on this machine'));
      const session = randomUUID();
      const cwd = path.join(folder, 'sessions', session);
      const recorder = yield* log.begin({ session, delivery: id, subscription: subscription.tool });
      return yield* pipe(
        Effect.try({ try: () => fs.mkdirSync(cwd, { recursive: true, mode: 0o700 }), catch: () => subscriptionUnavailable(subscription.tool, `cannot create ${cwd}`) }),
        Effect.andThen(Effect.gen(() => acp.draft({
          launch: maybeLaunch.value, cwd, instructions: DRAFTING_INSTRUCTIONS, message, model: subscription.model, timeoutMs, record: recorder.record,
        }))),
        Effect.catchTags({
          // Worded so the one usage-limit definition (`writer/`) reads it, and its reset where the agent gave one.
          AgentQuotaExceeded: (e) => Effect.fail(subscriptionUnavailable(subscription.tool, `usage limit: ${e.message}${Option.match(e.maybeResetsAt, {
            onNone: () => '', onSome: (at) => `; retry at ${new Date(at * 1000).toISOString()}`,
          })}`)),
          AgentUnavailable: (e) => Effect.fail(subscriptionUnavailable(subscription.tool, e.reason)),
        }),
        Effect.ensuring(Effect.sync(() => { fs.rmSync(cwd, { recursive: true, force: true }); })),
      );
    })));
  }

  release(id: string) { fs.rmSync(this.receipt(id), { force: true }); }
}
