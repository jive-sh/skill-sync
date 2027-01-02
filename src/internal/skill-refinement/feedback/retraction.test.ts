import { expect, test } from 'bun:test';
import { Effect, Option, Result, type Scope } from 'effect';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { makeFeedbackOutbox, openOutboxDatabase } from './outbox';
import { describeRetraction, makeManagedRetraction, retractFeedback, type OrganizationRetraction, type RetractionDeps } from './retraction';

const ITEM = '2026-12-26T20-38-46-verify-routing-against-visible-history';
const NOW = Date.parse('2026-12-26T21:00:00Z');

/** Runs `use` with an outbox on a file of its own, closing it before the file goes. */
const withOutbox = async (use: (outbox: ReturnType<typeof makeFeedbackOutbox>) => Generator<Effect.Effect<unknown, unknown, Scope.Scope>, void, never>) => {
  const folder = mkdtempSync(join(tmpdir(), 'feedback-retraction-'));
  try {
    await Effect.runPromise(Effect.scoped(Effect.flatMap(
      Effect.map(openOutboxDatabase(join(folder, 'outbox.db')), makeFeedbackOutbox),
      (outbox) => Effect.gen(() => use(outbox)),
    )));
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
};

/** The organization, answering each item from `answers`; it records what it was asked. */
const organization = (answers: Record<string, OrganizationRetraction>) => {
  const asked: string[] = [];
  const ask = async (item: string) => {
    asked.push(item);
    return Option.getOrElse(Option.fromUndefinedOr(answers[item]), () => ({ outcome: 'notFound' } as const));
  };
  return { asked, ask };
};

const depsOf = (outbox: Option.Option<ReturnType<typeof makeFeedbackOutbox>>, ask: Option.Option<(item: string) => Promise<OrganizationRetraction>>): RetractionDeps => ({
  outbox, organization: ask, by: 'machine-a', now: () => NOW,
  inLegacyIntake: (item) => Effect.succeed(item === 'legacy-item'),
  describeFailure: (error) => (error instanceof Error ? error.message : String(error)),
});

/** What a retraction says: its line, or its refusal's reason and words. */
const said = (work: ReturnType<typeof retractFeedback>) => Effect.map(Effect.result(work), (r) =>
  (Result.isSuccess(r) ? { line: describeRetraction(r.success) } : { refused: (r.failure as { reason: string }).reason, message: (r.failure as { message: string }).message }));

test('an item still in the outbox is withdrawn there, never sent, and the organization is not asked', () => withOutbox(function* (outbox) {
  yield* outbox.enqueue({ item: ITEM, text: 'sent by mistake' });
  yield* outbox.enqueue({ item: 'other-item', text: 'kept' });
  const org = organization({});
  expect(yield* said(retractFeedback(depsOf(Option.some(outbox), Option.some(org.ask)), ITEM))).toEqual({
    line: `Retracted ${ITEM} before it was delivered: this machine's outbox keeps it, marked retracted at 2026-12-26T21:00:00.000Z, and never sends it.`,
  });
  expect(org.asked).toEqual([]);
  const sent: string[] = [];
  yield* outbox.deliverNext(async (item) => { sent.push(item.item); return { task: 'task-other' }; });
  expect(sent).toEqual(['other-item']);
  // Twice is safe, and says so.
  expect(yield* said(retractFeedback(depsOf(Option.some(outbox), Option.some(org.ask)), ITEM))).toEqual({
    line: `${ITEM} was already retracted, at 2026-12-26T21:00:00.000Z; nothing changed.`,
  });
}));

test('a delivered item is withdrawn by the organization, and the outbox records it once', () => withOutbox(function* (outbox) {
  yield* outbox.enqueue({ item: ITEM, text: 'sent by mistake' });
  yield* outbox.deliverNext(async () => ({ task: 'js77118f7g1k8wp1kg5ymm0kwd8mt0rx' }));
  const org = organization({ [ITEM]: { outcome: 'retracted', task: 'js77118f7g1k8wp1kg5ymm0kwd8mt0rx' } });
  expect(yield* said(retractFeedback(depsOf(Option.some(outbox), Option.some(org.ask)), ITEM))).toEqual({
    line: `Retracted ${ITEM}: the organization withdrew its task js77118f7g1k8wp1kg5ymm0kwd8mt0rx to Skill refinement's retracted end; no step will start for it and nothing was installed.`,
  });
  expect(yield* outbox.retract({ item: ITEM, at: NOW + 1, by: 'machine-a' })).toEqual({ kind: 'alreadyRetracted', at: NOW, by: 'machine-a' });
}));

test('a delivered item whose outbox row is gone is found by its id alone', async () => {
  const org = organization({ [ITEM]: { outcome: 'retracted', task: 'js77118f7g1k8wp1kg5ymm0kwd8mt0rx' } });
  const done = await Effect.runPromise(said(retractFeedback(depsOf(Option.none(), Option.some(org.ask)), ITEM)));
  expect(done).toEqual({ line: expect.stringContaining('withdrew its task js77118f7g1k8wp1kg5ymm0kwd8mt0rx') });
  expect(org.asked).toEqual([ITEM]);
});

test.each([
  {
    name: 'a task in a step that changes nothing in the skills ends retracted when that step ends',
    answer: { outcome: 'retractedWhenStepEnds', task: 't1', step: 'draft' } as const,
    expected: { line: `Retracted ${ITEM}: its task t1 is in Skill refinement › draft now, which changes nothing in the skills; it ends retracted when that step's run ends, and no step after it starts.` },
  },
  {
    name: 'a task the organization withdrew before says when',
    answer: { outcome: 'alreadyRetracted', task: 't1', at: NOW } as const,
    expected: { line: `${ITEM} was already retracted, at 2026-12-26T21:00:00.000Z; nothing changed.` },
  },
  {
    name: 'an item that was never handed over is refused as not found',
    answer: { outcome: 'notFound' } as const,
    expected: { refused: 'notFound', message: `No feedback item ${ITEM} was handed over from this machine: this machine's outbox doesn't hold it, and the organization has no item by that id from this machine` },
  },
  {
    name: 'an installed item is refused, with what it installed and when',
    answer: { outcome: 'ended', task: 't1', endedAs: 'installed', at: NOW, fields: { installed: { skill: 'agentic-collaboration', rule: 'makes the rule prominent' } } } as const,
    expected: { refused: 'installed', message: `${ITEM} can't be retracted: its task t1 already ended installed, as "makes the rule prominent" in agentic-collaboration, at 2026-12-26T21:00:00.000Z` },
  },
  {
    name: 'a task in Install now is refused until Install ends',
    answer: { outcome: 'inStep', task: 't1', step: 'install' } as const,
    expected: { refused: 'changingSkillsNow', message: `${ITEM} can't be retracted right now: its task t1 is in Skill refinement › install, which changes the synced skills and can't be stopped half way; run the command again once that step ends` },
  },
  {
    name: 'an organization without the route says retraction is not offered yet',
    answer: { outcome: 'notOffered', status: 404 } as const,
    expected: { refused: 'notOffered', message: `${ITEM} is not in this machine's outbox, but this organization doesn't offer retraction yet (HTTP 404 for /worker/feedback/retract), so nothing was retracted` },
  },
])('$name', async ({ answer, expected }) => {
  const org = organization({ [ITEM]: answer });
  expect(await Effect.runPromise(said(retractFeedback(depsOf(Option.none(), Option.some(org.ask)), ITEM)))).toEqual(expected);
});

test('an organization that cannot be reached, as while the service refuses this machine a session, retracts nothing and says so', () => withOutbox(function* (outbox) {
  yield* outbox.enqueue({ item: ITEM, text: 'words' });
  yield* outbox.deliverNext(async () => ({ task: 'task-1' }));
  const unreachable = async (): Promise<OrganizationRetraction> => { throw new Error('the skill-sync service refused this machine a session: HTTP 429'); };
  expect(yield* said(retractFeedback(depsOf(Option.some(outbox), Option.some(unreachable)), ITEM))).toEqual({
    refused: 'organizationUnreachable',
    message: `${ITEM} was delivered as task task-1, but the organization can't be reached now (the skill-sync service refused this machine a session: HTTP 429), so nothing was retracted; run the command again once it can`,
  });
  expect(yield* outbox.retract({ item: ITEM, at: NOW, by: 'machine-a' })).toEqual({ kind: 'delivered', task: 'task-1' });
}));

test('a malformed id, and an item only the local runner holds, are refused before anything is asked', async () => {
  const org = organization({});
  const deps = depsOf(Option.none(), Option.some(org.ask));
  expect(await Effect.runPromise(said(retractFeedback(deps, '../etc/passwd')))).toMatchObject({ refused: 'notAnItem' });
  expect(await Effect.runPromise(said(retractFeedback(deps, 'legacy-item')))).toMatchObject({ refused: 'legacyIntake' });
  expect(org.asked).toEqual([]);
});

test('retraction sends only the item ID through the proxy and preserves organization outcomes', async () => {
  const answers = [
    Response.json({ outcome: 'retracted', task: 't1' }),
    Response.json({ outcome: 'notFound' }, { status: 404 }),
    new Response('Not Found', { status: 404 }),
    Response.json({ refused: true, reason: 'Permission denied.' }, { status: 403 }),
    new Response('not json', { status: 200 }),
  ];
  const retract = makeManagedRetraction(async (path, query, init) => {
    expect(path).toBe('/worker/feedback/retract');
    expect(query).toEqual({});
    expect(init.method).toBe('POST');
    expect(JSON.parse(String(init.body))).toEqual({ item: ITEM });
    return Option.getOrElse(Option.fromUndefinedOr(answers.shift()), () => new Response(Option.getOrNull(Option.none()), { status: 500 }));
  });
  expect(await retract(ITEM)).toEqual({ outcome: 'retracted', task: 't1' });
  expect(await retract(ITEM)).toEqual({ outcome: 'notFound' });
  expect(await retract(ITEM)).toEqual({ outcome: 'notOffered', status: 404 });
  expect(await retract(ITEM)).toEqual({ outcome: 'refused', status: 403 });
  expect(await retract(ITEM)).toEqual({ outcome: 'refused', status: 200 });
});

test('ended outcome without an installed rule description falls back to generic task wording', async () => {
  const org = organization({
    [ITEM]: { outcome: 'ended', task: 't1', endedAs: 'installed', at: NOW, fields: { installed: Option.getOrNull(Option.none()) } },
  });
  expect(await Effect.runPromise(said(retractFeedback(depsOf(Option.none(), Option.some(org.ask)), ITEM)))).toEqual({
    refused: 'installed',
    message: `${ITEM} can't be retracted: its task t1 already ended installed, as the change its task records, at 2026-12-26T21:00:00.000Z`,
  });
});
