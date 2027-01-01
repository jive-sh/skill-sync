/**
 * The managed worker's steps call the machine's order of inference subscriptions through `managedWriter`: the first that
 * may be tried answers, one refusing for a usage limit is skipped until its stated reset, and the runner is told when none
 * could, until when, in its own terms.
 */
import { expect, test } from 'bun:test';
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Effect, Option } from 'effect';
import { claudeWriter } from '../writer/claude';
import { WriterError, type InferenceSubscription } from '../writer/interface';
import { selectWriter, unavailable } from '../writer/selection';
import { managedWriter } from './managed-writer';

const utc = (iso: string) => Date.parse(iso) / 1000;
const request = { system: 'the rules', prompt: 'the request' };

/** A subscription that answers with its own name, or fails with `fails()`, counting its calls. */
const subscription = (input: { readonly tool: string; readonly fails?: () => 'limit' | 'overload' | 'own' | null }) => {
  let calls = 0;
  const backend: InferenceSubscription = {
    tool: input.tool, provider: 'claude', model: 'fixture-model',
    async available() { return { available: true }; },
    acpAgent: () => Option.none(),
    *write() {
      calls++;
      const failure = input.fails?.() ?? null;
      if (failure === 'limit') return yield* Effect.fail(unavailable(input.tool, "You've hit your weekly limit · resets 9pm (UTC)"));
      if (failure === 'overload') return yield* Effect.fail(unavailable(input.tool, 'API Error: 529 overloaded'));
      if (failure === 'own') return yield* Effect.fail(new WriterError({ reason: `${input.tool} failed: the request was malformed` }));
      return { text: input.tool, spend: { tool: input.tool, model: 'fixture-model', inputTokens: 3, cacheReadTokens: 1, cacheWriteTokens: 0, outputTokens: 2, costUsd: 0.01 } };
    },
  };
  return { backend, calls: () => calls };
};

/** The managed writer over `subscriptions`, in that order, on a clock the test moves; `withheld` holds each failure's own words it kept back. */
const managed = (subscriptions: ReadonlyArray<InferenceSubscription>) => {
  let clock = utc('2026-12-01T19:00:00Z');
  const withheld: string[] = [];
  const writer = managedWriter({
    writers: selectWriter(subscriptions, () => clock), runsOn: 'the order', now: () => clock,
    onWithheldFailure: (reason) => { withheld.push(reason); },
  });
  return { writer, withheld, at: (iso: string) => { clock = utc(iso); } };
};

test('the first subscription in the order answers, and the answer names the subscription and model', async () => {
  const first = subscription({ tool: 'claude:.claude-alex' });
  const second = subscription({ tool: 'codex:.codex' });
  const { writer } = managed([first.backend, second.backend]);
  expect(writer.runsOn).toBe('the order');
  expect(await writer.write(request)).toEqual({ written: { text: 'claude:.claude-alex', spend: {
    model: 'claude:.claude-alex (fixture-model)', inputTokens: 3, cacheReadTokens: 1, cacheWriteTokens: 0, outputTokens: 2, costUsd: 0.01,
  }, maybeUsage: Option.none() } });
  expect(second.calls()).toBe(0);
});

test('a subscription that refuses for a usage limit is skipped until its stated reset, and the next one answers meanwhile', async () => {
  let limited = true;
  const first = subscription({ tool: 'claude:.claude-alex', fails: () => (limited ? 'limit' : null) });
  const second = subscription({ tool: 'codex:.codex' });
  const { writer, at } = managed([first.backend, second.backend]);
  expect(await writer.write(request)).toMatchObject({ written: { text: 'codex:.codex' } });
  // Before 21:00 UTC the first is not asked, though it would answer now.
  limited = false;
  at('2026-12-01T20:59:00Z');
  expect(await writer.write(request)).toMatchObject({ written: { text: 'codex:.codex' } });
  expect(first.calls()).toBe(1);
  at('2026-12-01T21:00:00Z');
  expect(await writer.write(request)).toMatchObject({ written: { text: 'claude:.claude-alex' } });
});

test('with no subscription free, the runner is told so and when the first stated reset falls, in milliseconds', async () => {
  const first = subscription({ tool: 'claude:.claude-alex', fails: () => 'limit' });
  const second = subscription({ tool: 'codex:.codex', fails: () => 'limit' });
  const answer = await managed([first.backend, second.backend]).writer.write(request);
  if (!('unavailable' in answer)) throw new Error(`expected no subscription free, got ${JSON.stringify(answer)}`);
  expect(answer.unavailable.service).toBe('writer');
  expect(answer.unavailable.reason).toContain('claude:.claude-alex You\'ve hit your weekly limit');
  expect(answer.unavailable.reason).toContain('codex:.codex You\'ve hit your weekly limit');
  expect(answer.unavailable.maybeRetryAt).toEqual(Option.some(Date.parse('2026-12-01T21:00:00Z')));
});

test('a refusal that states no reset leaves the time to the platform', async () => {
  const only = subscription({ tool: 'claude:.claude-alex', fails: () => 'overload' });
  expect(await managed([only.backend]).writer.write(request)).toMatchObject({ unavailable: { maybeRetryAt: Option.none() } });
});

test("a failure of the call's own is the step's, and the next subscription is not tried", async () => {
  const first = subscription({ tool: 'claude:.claude-alex', fails: () => 'own' });
  const second = subscription({ tool: 'codex:.codex' });
  const { writer, withheld } = managed([first.backend, second.backend]);
  expect(await writer.write(request)).toEqual({ failed: 'the writer failed to write' });
  expect(second.calls()).toBe(0);
  // The task gets only the line above; the subscription's own words go to this machine's log.
  expect(withheld).toEqual(['claude:.claude-alex failed: the request was malformed']);
});

test("a comparison's own writer failure tells the step only that the writer failed, and keeps its own words for this machine's log", async () => {
  const only = subscription({ tool: 'claude:.claude-alex', fails: () => 'own' });
  const { writer, withheld } = managed([only.backend]);
  const compare = Option.getOrThrow(writer.maybeSelection).run((backend) => Effect.gen(() => backend.write(request)));
  const failure = await Effect.runPromise(Effect.flip(compare));
  expect(failure).toMatchObject({ _tag: 'WriterError', reason: 'the writer failed to write' });
  expect(withheld).toEqual(['claude:.claude-alex failed: the request was malformed']);
});

test.skipIf(process.platform === 'win32')("a Claude that refuses for billing leaves the item waiting, told only that Claude refused for billing, and logs none of Claude's words", async () => {
  const folder = mkdtempSync(join(tmpdir(), 'managed-billing-'));
  try {
    const command = join(folder, 'claude');
    writeFileSync(command, `#!/bin/sh
printf '%s\\n' '${JSON.stringify({ is_error: true, result: 'Credit balance too low · Add funds: https://platform.claude.com/settings/billing', total_cost_usd: 0, usage: { input_tokens: 0, cache_creation_input_tokens: 0, cache_read_input_tokens: 0, output_tokens: 0 } })}'
`);
    chmodSync(command, 0o700);
    const claude = claudeWriter({ claudeCommand: command, claudeConfigDir: folder, model: 'fixture-model', scratch: join(folder, 'scratch'), tool: 'claude:.claude-alex' });
    // Signed in and under its limits: only the call itself refuses.
    const signedIn: InferenceSubscription = {
      tool: claude.tool, provider: claude.provider, model: claude.model, acpAgent: () => Option.none(),
      async available() { return { available: true }; },
      write: (input) => claude.write(input),
    };
    const { writer, withheld } = managed([signedIn]);
    expect(await writer.write(request)).toEqual({ unavailable: {
      service: 'writer', reason: 'writers unavailable: claude:.claude-alex claude refused the request for billing', maybeRetryAt: Option.none(),
    } });
    const compare = Option.getOrThrow(writer.maybeSelection).run((backend) => Effect.gen(() => backend.write(request)));
    expect(await Effect.runPromise(Effect.flip(compare))).toMatchObject({
      _tag: 'OutsideServiceUnavailable', service: 'writer', reason: 'writers unavailable: claude:.claude-alex claude refused the request for billing',
    });
    expect(withheld).toEqual([]);
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
});

test('a refusal for a usage limit is no failure of the writer, so nothing is kept back for the log', async () => {
  const only = subscription({ tool: 'claude:.claude-alex', fails: () => 'limit' });
  const { writer, withheld } = managed([only.backend]);
  expect(await writer.write(request)).toMatchObject({ unavailable: { service: 'writer' } });
  expect(withheld).toEqual([]);
});

test('the managed comparison retries the whole pair on the next subscription after a refusal', async () => {
  let calls = 0;
  const first = subscription({ tool: 'primary', fails: () => ++calls === 2 ? 'limit' : null });
  const second = subscription({ tool: 'alternate' });
  const { writer } = managed([first.backend, second.backend]);
  const comparison = Option.getOrThrow(writer.maybeSelection).run((backend) => Effect.gen(function* () {
    const current = yield* backend.write(request);
    const candidate = yield* backend.write(request);
    return [current.spend.model, candidate.spend.model];
  }));
  expect(await Effect.runPromise(comparison)).toEqual(['alternate (fixture-model)', 'alternate (fixture-model)']);
  expect(first.calls()).toBe(2);
  expect(second.calls()).toBe(2);
  expect(await writer.write(request)).toMatchObject({ written: { text: 'alternate' } });
  expect(first.calls()).toBe(2);
});

test('the managed comparison reports the earliest reset when every subscription refuses', async () => {
  const first = subscription({ tool: 'primary', fails: () => 'limit' });
  const { writer } = managed([first.backend]);
  const compare = Option.getOrThrow(writer.maybeSelection).run((backend) => Effect.gen(() => backend.write(request)));
  const failure = await Effect.runPromise(Effect.flip(compare));
  expect(failure).toMatchObject({
    _tag: 'OutsideServiceUnavailable', service: 'writer', retryAt: Option.some(utc('2026-12-01T21:00:00Z') * 1000),
  });
});

test('a managed judge below the calibration bar tries another subscription', async () => {
  const first = subscription({ tool: 'primary' });
  const second = subscription({ tool: 'alternate' });
  const { writer } = managed([first.backend, second.backend]);
  const judged = Option.getOrThrow(writer.maybeSelection).run((backend) => backend.tool === 'primary'
    ? Effect.fail({ _tag: 'OutsideServiceUnavailable', service: backend.tool, reason: 'below the action judge baseline', retryAt: Option.none() })
    : Effect.succeed(backend.tool));
  expect(await Effect.runPromise(judged)).toBe('alternate');
});
