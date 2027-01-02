/**
 * RETRACTING A FEEDBACK ITEM handed over by mistake (`skill-sync retract <item>`). An item still in this machine's outbox
 * is withdrawn there and never sent. A delivered item is withdrawn by the organization that holds its task, found by the
 * item's id and this machine's identity, so it works when the outbox row is gone: `POST /worker/feedback/retract`, which
 * withdraws the task to the skill refinement workflow's `retracted` end, so no step starts for it again. Every retraction
 * is recorded (the outbox row and the task keep what, when and by which machine), never erased.
 */
import { Data, Effect, Option, Schema } from 'effect';
import type { OrganizationSiteSender } from '../managed-worker-credentials';
import type { OutboxRetraction } from './outbox';

/** What a retraction did. Each is plain JSON, as the daemon sends it to the CLI. */
export type RetractionOutcome =
  /** The item was still in this machine's outbox: it is marked retracted there and never sent. */
  | { readonly outcome: 'withdrawnBeforeDelivery'; readonly item: string; readonly at: number }
  /** The organization withdrew the item's task: no step starts for it again. */
  | { readonly outcome: 'retracted'; readonly item: string; readonly task: string }
  /** The task was in a step that changes nothing outside the workflow; it ends retracted when that step's run ends. */
  | { readonly outcome: 'retractedWhenStepEnds'; readonly item: string; readonly task: string; readonly step: string }
  | { readonly outcome: 'alreadyRetracted'; readonly item: string; readonly at: number };

/** Why an item was not retracted; `message` says it in plain words, with what to do next. */
export type RetractionRefusalReason =
  | 'notAnItem'
  | 'notFound'
  | 'legacyIntake'
  | 'installed'
  | 'changingSkillsNow'
  | 'organizationUnreachable'
  | 'notOffered';

export class RetractionRefused extends Data.TaggedError('RetractionRefused')<{ readonly reason: RetractionRefusalReason; readonly message: string }> {}

/** This machine's own records could not be read or written, so whether the item was retracted is unknown; `message` says why. */
export class RetractionFailed extends Data.TaggedError('RetractionFailed')<{ readonly message: string }> {}

/** The line `skill-sync retract` prints for what a retraction did. Pure. */
export const describeRetraction = (done: RetractionOutcome): string => {
  if (done.outcome === 'withdrawnBeforeDelivery') {
    return `Retracted ${done.item} before it was delivered: this machine's outbox keeps it, marked retracted at ${new Date(done.at).toISOString()}, and never sends it.`;
  }
  if (done.outcome === 'retracted') {
    return `Retracted ${done.item}: the organization withdrew its task ${done.task} to Skill refinement's retracted end; no step will start for it and nothing was installed.`;
  }
  if (done.outcome === 'retractedWhenStepEnds') {
    return `Retracted ${done.item}: its task ${done.task} is in Skill refinement › ${done.step} now, which changes nothing in the skills; it ends retracted when that step's run ends, and no step after it starts.`;
  }
  return `${done.item} was already retracted, at ${new Date(done.at).toISOString()}; nothing changed.`;
};

/** An item id as `skill-sync feedback` printed it, and as the organization accepts it (`worker-access`). */
const ITEM_ID = /^[0-9A-Za-z-]{1,160}$/;

const Installed = Schema.Struct({ installed: Schema.NullOr(Schema.Struct({ skill: Schema.String, rule: Schema.String })) });

/** What the organization answers `POST /worker/feedback/retract` with, by status: 200 for the first three, 404 and 409 for the rest. */
const OrganizationAnswer = Schema.Union([
  Schema.Struct({ outcome: Schema.Literal('retracted'), task: Schema.String }),
  Schema.Struct({ outcome: Schema.Literal('retractedWhenStepEnds'), task: Schema.String, step: Schema.String }),
  Schema.Struct({ outcome: Schema.Literal('alreadyRetracted'), task: Schema.String, at: Schema.Finite }),
  Schema.Struct({ outcome: Schema.Literal('notFound') }),
  /** The task ended at an end the workflow keeps (`retraction.keepWhenEndedAs`): it already changed the skills. */
  Schema.Struct({ outcome: Schema.Literal('ended'), task: Schema.String, endedAs: Schema.String, at: Schema.Finite, fields: Schema.Unknown }),
  /** The task is in a step that changes something outside the workflow (Install), which can't be stopped half way. */
  Schema.Struct({ outcome: Schema.Literal('inStep'), task: Schema.String, step: Schema.String }),
]);
export type OrganizationAnswer = typeof OrganizationAnswer.Type;

/** The organization's answer, or why it gave none this version understands. */
export type OrganizationRetraction = OrganizationAnswer | { readonly outcome: 'notOffered'; readonly status: number } | { readonly outcome: 'refused'; readonly status: number };

/** Withdraws the task for this machine's item through jive-daemon. */
export const makeManagedRetraction = (send: OrganizationSiteSender) => {
  return async (item: string): Promise<OrganizationRetraction> => {
    const response = await send('/worker/feedback/retract', {}, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ item }),
    });
    const maybeBody: Option.Option<unknown> = await response.json().then(Option.some, () => Option.none<unknown>());
    const maybeAnswer = Option.flatMap(maybeBody, Schema.decodeUnknownOption(OrganizationAnswer));
    if ([200, 404, 409].includes(response.status) && Option.isSome(maybeAnswer)) return maybeAnswer.value;
    // A 404 with no answer of ours is a route the organization doesn't have yet.
    if (response.status === 404) return { outcome: 'notOffered', status: response.status };
    return { outcome: 'refused', status: response.status };
  };
};

/** What retracting needs from the daemon: this machine's outbox, its legacy intake, and the organization, when it has one. */
export interface RetractionDeps {
  readonly outbox: Option.Option<{
    readonly retract: (input: { readonly item: string; readonly at: number; readonly by: string }) => Effect.Effect<OutboxRetraction, unknown>;
    readonly recordRemoteRetraction: (input: { readonly item: string; readonly at: number; readonly by: string }) => Effect.Effect<void, unknown>;
  }>;
  /** Whether the local runner's intake (machines not yet moved to the organization) still holds the item. */
  readonly inLegacyIntake: (item: string) => Effect.Effect<boolean, unknown>;
  /** Connects to the organization and asks it to withdraw the item's task; it fails when the organization can't be reached. */
  readonly organization: Option.Option<(item: string) => Promise<OrganizationRetraction>>;
  /** This machine's ID, kept as who retracted it. */
  readonly by: string;
  readonly now: () => number;
  /** A failure as one line, for a refusal that says why the organization couldn't be reached. */
  readonly describeFailure: (error: unknown) => string;
}

const refuse = (reason: RetractionRefusalReason, message: string) => Effect.fail(new RetractionRefused({ reason, message }));

/** What an installed item changed, as its task's fields record it. Pure. */
const installedAs = (fields: unknown): string =>
  Option.match(
    Option.flatMap(Schema.decodeUnknownOption(Installed)(fields), ({ installed }) => Option.fromNullOr(installed)),
    {
      onNone: () => 'the change its task records',
      onSome: (installed) => `"${installed.rule}" in ${installed.skill}`,
    },
  );

/**
 * Retracts one item, by the id `skill-sync feedback` printed. An item in the outbox and not yet sent is withdrawn there.
 * Any other is asked of the organization, which finds the task this machine's item became and withdraws it.
 */
export const retractFeedback = (deps: RetractionDeps, item: string): Effect.Effect<RetractionOutcome, RetractionRefused | RetractionFailed> => Effect.gen(function* () {
  if (!ITEM_ID.test(item)) return yield* refuse('notAnItem', `${item} is not a feedback item's id: give the id \`skill-sync feedback\` printed, such as 2026-12-26T20-38-46-verify-routing`);
  const at = deps.now();
  const ownRecords = <A>(work: Effect.Effect<A, unknown>) =>
    Effect.mapError(work, (error) => new RetractionFailed({ message: `${item}: this machine's records could not be read or written: ${deps.describeFailure(error)}` }));
  let maybeTask = Option.none<string>();
  if (Option.isSome(deps.outbox)) {
    const local = yield* ownRecords(deps.outbox.value.retract({ item, at, by: deps.by }));
    if (local.kind === 'withdrawn') return { outcome: 'withdrawnBeforeDelivery', item, at: local.at } as const;
    if (local.kind === 'alreadyRetracted') return { outcome: 'alreadyRetracted', item, at: local.at } as const;
    if (local.kind === 'delivered') maybeTask = Option.some(local.task);
  }
  if (Option.isNone(maybeTask) && (yield* ownRecords(deps.inLegacyIntake(item)))) {
    return yield* refuse('legacyIntake', `${item} is in this machine's local skill refinement intake, which hands nothing to the organization; retract covers only feedback the outbox holds or delivered`);
  }
  const where = Option.match(maybeTask, { onNone: () => 'is not in this machine\'s outbox', onSome: (task) => `was delivered as task ${task}` });
  if (Option.isNone(deps.organization)) {
    return yield* refuse('organizationUnreachable', `${item} ${where}, and this machine has no organization to ask, so nothing was retracted`);
  }
  const asking = deps.organization.value;
  const answer = yield* Effect.tryPromise({
    try: () => asking(item),
    catch: (cause) => new RetractionRefused({
      reason: 'organizationUnreachable',
      message: `${item} ${where}, but the organization can't be reached now (${deps.describeFailure(cause)}), so nothing was retracted; run the command again once it can`,
    }),
  });
  const recorded = ownRecords(Effect.asVoid(deps.outbox.pipe(Option.match({
    onNone: () => Effect.void,
    onSome: (outbox) => outbox.recordRemoteRetraction({ item, at, by: deps.by }),
  }))));
  switch (answer.outcome) {
    case 'retracted':
      yield* recorded;
      return { outcome: 'retracted', item, task: answer.task } as const;
    case 'retractedWhenStepEnds':
      yield* recorded;
      return { outcome: 'retractedWhenStepEnds', item, task: answer.task, step: answer.step } as const;
    case 'alreadyRetracted':
      yield* recorded;
      return { outcome: 'alreadyRetracted', item, at: answer.at } as const;
    case 'notFound':
      return yield* refuse('notFound', `No feedback item ${item} was handed over from this machine: this machine's outbox doesn't hold it, and the organization has no item by that id from this machine`);
    case 'ended':
      return yield* refuse('installed', `${item} can't be retracted: its task ${answer.task} already ended ${answer.endedAs}, as ${installedAs(answer.fields)}, at ${new Date(answer.at).toISOString()}`);
    case 'inStep':
      return yield* refuse('changingSkillsNow', `${item} can't be retracted right now: its task ${answer.task} is in Skill refinement › ${answer.step}, which changes the synced skills and can't be stopped half way; run the command again once that step ends`);
    case 'notOffered':
      return yield* refuse('notOffered', `${item} ${where}, but this organization doesn't offer retraction yet (HTTP ${answer.status} for /worker/feedback/retract), so nothing was retracted`);
    case 'refused':
      return yield* refuse('organizationUnreachable', `${item} ${where}, but the organization refused the request (HTTP ${answer.status}), so nothing was retracted`);
  }
});
