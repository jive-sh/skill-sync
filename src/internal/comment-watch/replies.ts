/** WHAT AN ANSWERING THREAD HANDS BACK with `skill-sync reply`: its words, made into a post the protocol lets it make, and kept to be checked against the style guide and posted once. */
import { Array as EffectArray, Effect, Option, pipe, Result } from 'effect';
import { asAgents, isPlan, replyRefusalOption, withStatedModel } from './protocol';
import { projectOf } from './routing';
import { isWorkerSource, workerReport } from './worker';
import { Refused, ServiceUnavailable, type ICommentSource, type SourceFailure } from './source/interface';
import type { ICommentStore, KnownEvent, WatchStoreError } from './store/interface';
import { parseImageDraft, unsupported } from './images';
import { titledReply } from './title';

export type Handed = { readonly waiting: string } | { readonly refused: string } | { readonly id: string };

/** Why an agent's words for a settled discussion are not posted. */
export const IN_SETTLED_DISCUSSION = 'its thread is already settled, so nothing more is posted there';

/** Validate a named result against the watch that supplied the approval, including on a later posting attempt. */
export const authorizeHarnessResult = (source: Pick<ICommentSource, 'id' | 'authorize' | 'awaitsListing'> | undefined, event: KnownEvent) =>
  Effect.gen(function* (): Effect.fn.Return<void, SourceFailure> {
    const maybeSource = Option.filter(Option.fromUndefinedOr(source), (s) => event.kind === 'plan approved' && s.id === event.source);
    if (Option.isSome(maybeSource)) {
      const boundSource = maybeSource.value;
      const maybeAuthorize = Option.fromUndefinedOr(boundSource.authorize);
      if (Option.isSome(maybeAuthorize)) return yield* maybeAuthorize.value.call(boundSource, event);
      if (!Option.exists(Option.fromUndefinedOr(boundSource.awaitsListing), (fn) => fn.call(boundSource, event))) return;
      const reason = 'no read since the watch started shows that it still covers this approval';
      return yield* Effect.fail(new ServiceUnavailable({ service: event.source, reason, plain: reason }));
    }
    const reason = 'the original watch no longer authorizes this approval';
    return yield* Effect.fail(new Refused({ service: event.source, status: Option.getOrNull(Option.none<number>()), reason, plain: reason }));
  });

/** Keeps an agent's words for an event as a post to be made, or says why they are not one. */
export const handOver = (deps: { readonly store: ICommentStore; readonly sources: ReadonlyArray<ICommentSource>; readonly tag: string; readonly now: () => number; readonly t3Project?: string | undefined }) =>
  (input: { readonly key: string; readonly text: string; readonly harnessDelivery?: string }): Effect.Effect<Handed, WatchStoreError> => pipe(Effect.gen(function* (): Effect.fn.Return<Handed, WatchStoreError> {
    const { store, tag, now } = deps;
    const found = yield* store.event(input.key);
    // One the watch answered with its fixed reply, the discussion having been settled, is no longer queued for an agent.
    if (Option.isNone(found)) return { refused: (yield* store.isOnSettledThread(input.key)) ? IN_SETTLED_DISCUSSION : `${input.key} is no comment this machine was told of` };
    const event = found.value;
    const approved = event.kind === 'plan approved';
    // The "Done in" of a plan they approved is still its own; any other reply waits for what they say after a 👎.
    if (event.kind === 'plan rejected' || (!approved && (yield* store.standsRejected(event.key)))) return { refused: 'the plan was rejected: change nothing and post nothing until their next comment there' };
    const maybeSource = EffectArray.findFirst(deps.sources, (s) => s.id === event.source);
    const maybeAssignment = approved ? Option.fromUndefinedOr(yield* store.dispatch.assignmentFor(event.key)) : Option.none<string>();
    const harness = Option.exists(maybeAssignment, (a) => a.startsWith('slack:'));
    const maybeHarnessDelivery = Option.fromUndefinedOr(input.harnessDelivery);
    if (harness || Option.isSome(maybeHarnessDelivery)) {
      if (!harness || Option.contains(maybeAssignment, 'slack:') || Option.isNone(maybeHarnessDelivery) || maybeHarnessDelivery.value === '') {
        return { refused: 'only the assigned Slack harness can report this approval' };
      }
      const deliveryId = maybeHarnessDelivery.value;
      const run = yield* store.dispatch.original(deliveryId);
      if (Option.isNone(run) || run.value.key !== event.key || !Option.contains(maybeAssignment, run.value.assignment) ||
          Option.isNone(Option.fromNullOr(run.value.dispatched)) || Option.isSome(Option.fromNullOr(run.value.answered))) {
        return { refused: 'this delivery has no outstanding Slack harness claim for this approval' };
      }
      const deliveryItems = yield* store.deliveryEvents(deliveryId);
      const maybeItem = EffectArray.head(deliveryItems);
      if (Option.isNone(maybeItem) || deliveryItems.length > 1 || maybeItem.value.key !== event.key || maybeItem.value.withdrawn) {
        return { refused: 'this approval is no longer in the delivery' };
      }
      const allowed = yield* Effect.result(authorizeHarnessResult(Option.getOrUndefined(maybeSource), event));
      if (Result.isFailure(allowed)) return allowed.failure._tag === 'Refused' ? { refused: allowed.failure.plain } : { waiting: allowed.failure.plain };
    } else if (isWorkerSource(event.source) && approved && event.target.kind === 'project') {
      if (Option.isNone(maybeSource) || (event.source === 'slack' && Option.isNone(Option.fromUndefinedOr(maybeSource.value.authorize)))) {
        return { refused: `${event.source === 'discord' ? 'Discord' : 'Slack'} is no longer watched` };
      }
      const boundSource = maybeSource.value;
      const maybeAuthorize = Option.fromUndefinedOr(boundSource.authorize);
      if (Option.isSome(maybeAuthorize)) {
        const allowed = yield* Effect.result(Effect.gen(() => maybeAuthorize.value.call(boundSource, event)));
        if (Result.isFailure(allowed)) return { refused: allowed.failure.plain };
      }
      const maybeProject = Option.fromUndefinedOr(projectOf({ target: event.target, project: deps.t3Project }));
      if (Option.isNone(maybeProject)) return { refused: 'the settings define no harness of kind "t3", so no T3 project can hold this worker' };
      const report = workerReport({ key: event.key, text: input.text, project: maybeProject.value, source: event.source });
      if ('refused' in report) return report;
      return yield* store.reportWorker({ key: event.key, report, tag, at: now() });
    }
    // A harness reports only Markdown. Never interpret its output as local file paths or a title command.
    const maybeRawDraft = harness ? Option.none() : Option.fromUndefinedOr(parseImageDraft(input.text));
    if (Option.isSome(maybeRawDraft) && 'refused' in maybeRawDraft.value) return { refused: maybeRawDraft.value.refused };
    const maybeDraft = Option.filter(
      maybeRawDraft,
      (draft): draft is Exclude<typeof draft, { readonly refused: string }> => !('refused' in draft),
    );
    const maybeTitled: Option.Option<{ readonly text: string; readonly threadTitle?: unknown }> = harness
      ? Option.none()
      : Option.orElse(
        Option.map(maybeDraft, (draft): { readonly text: string; readonly threadTitle?: unknown } => draft),
        () => titledReply(input.text),
      );
    // The model the words end by naming goes to the footer, not into the words; Check style sends back words that name none.
    const { words, maybeModel } = withStatedModel(Option.getOrElse(Option.map(maybeTitled, (titled) => titled.text), () => input.text));
    const maybeWhy = replyRefusalOption(words);
    if (Option.isSome(maybeWhy)) return { refused: maybeWhy.value };
    const text = asAgents({ text: words, opening: event.opening, tag });
    if (harness && isPlan(text)) return { refused: 'report the approved work or a blocker in Markdown bullets' };
    if (Option.isNone(maybeSource)) return { refused: `this machine no longer watches ${event.url}` };
    if (Option.isSome(maybeDraft) && !maybeSource.value.images) return { refused: unsupported };
    const bytes = Buffer.byteLength(text);
    if (Option.isSome(maybeSource.value.maxPostBytes) && bytes > maybeSource.value.maxPostBytes.value) {
      return { refused: `it is ${bytes} bytes as posted, and no more than ${maybeSource.value.maxPostBytes.value} can be` };
    }
    const maybeThreadTitle = Option.filter(
      Option.flatMap(maybeTitled, (titled) => Option.fromUndefinedOr(titled.threadTitle)),
      (title): title is string => typeof title === 'string',
    );
    const handed = yield* pipe(
      Effect.gen(() => store.addPost({
        key: event.key,
        purpose: 'reply',
        text,
        statedModel: maybeModel,
        at: now(),
        ...(Option.isSome(maybeDraft) ? { images: maybeDraft.value.images } : {}),
        ...(Option.isSome(maybeThreadTitle) ? { threadTitle: maybeThreadTitle.value } : {}),
      })),
      Effect.map((id): Handed => ({ id })),
      Effect.catchTag('ReplyKindTaken', (taken) => Effect.succeed<Handed>({ refused: taken.plain })),
    );
    if (!('id' in handed)) return handed;
    const { id } = handed;
    // Retrying the same draft returns its earlier verdict.
    const kept = yield* store.post({ id, now: now() });
    const maybeRefused = Option.fromNullOr(kept.refused);
    if (Option.isSome(maybeRefused)) return { refused: maybeRefused.value };
    const maybeStyle = Option.fromNullOr(kept.style);
    if (Option.isSome(maybeStyle) && maybeStyle.value.verdict === 'sent back') {
      return { refused: `these words were sent back to drafting already: ${maybeStyle.value.reasons.join('; ')}` };
    }
    return { id };
  }), Effect.catchTag('WatchStoreError', (e) => Option.match(
    Option.filter(Option.fromUndefinedOr(e.imageRefusal), (why) => why !== ''),
    {
      onSome: (imageRefusal) => Effect.succeed<Handed>({ refused: imageRefusal }),
      onNone: () => Effect.fail(e),
    },
  )));
