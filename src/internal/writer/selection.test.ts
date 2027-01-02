import { afterEach, expect, setSystemTime, test } from 'bun:test';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Effect, Option } from 'effect';
import { accountReading, ACCOUNT_READ_MS } from '../agents';
import type { AgentTool } from '../agents/agent-tool';
import { claudeWriter } from './claude';
import { meetsActionBar } from '../skill-refinement/workflow/skill-refinement';
import { canRetryWithAlternate, retryAt, retryInput } from '../skill-refinement/workflow/retry';
import { codexWriter } from './codex';
import { WRITER_AVAILABILITY_DEFAULTS, type InferenceSubscription } from './interface';
import { liveWritersOption } from './live';
import { accountAvailability, selectWriter, unavailable } from './selection';

const NONE = Option.getOrNull(Option.none());
const UNSET = Option.getOrUndefined(Option.none());
const prompt = { system: 'system', prompt: 'reply' };
const now = Date.parse('2026-12-01T19:00:00Z') / 1000;
const utc = (s: string) => Date.parse(s) / 1000;

/** The reset a used-up reading states: the 6 o'clock hours away, as one within the minute counts as passed. */
const reset = new Date().getUTCHours() < 12 ? { text: '6pm', hour: 18 } : { text: '6am', hour: 6 };

/** A command at `home/<tool>` running `source` under sh. */
const commandIn = (home: string, tool: string, source: string) => {
  const executable = join(home, tool);
  writeFileSync(executable, '#!/bin/sh\n' + source);
  chmodSync(executable, 0o700);
  return executable;
};

function fixture(options: { claude?: 'ready' | 'limited' | 'partial' | 'signed out' | 'full' | 'failing'; codex?: 'ready' | 'limited' | 'signed out'; first?: 'claude' | 'codex' }) {
  const home = mkdtempSync(join(tmpdir(), 'writer-fake-'));
  const scratch = join(home, 'scratch');
  mkdirSync(scratch);
  const claude = Option.map(Option.fromUndefinedOr(options.claude), (claudeMode) => claudeWriter({
    claudeCommand: commandIn(home, 'claude', `
if [ "$1" = auth ]; then printf '%s\\n' '${claudeMode === 'signed out' ? '{"loggedIn":false}' : '{"loggedIn":true,"authMethod":"claude.ai","email":"fixture@example.org","orgId":"org-fixture","subscriptionType":"max"}'}'; exit 0; fi
if [ "$2" = /usage ]; then printf '%s\\n' '${claudeMode === 'full' ? `Current week (all models): 100% used · resets ${reset.text} (UTC)` : 'Current session: 2% used'}'; exit 0; fi
if [ '${claudeMode}' = 'partial' ] && [ "$(cat)" = candidate ]; then
printf '%s\\n' '{"is_error":true,"result":"You hit your weekly limit · resets 6am (UTC)","total_cost_usd":0,"usage":{"input_tokens":0,"cache_creation_input_tokens":0,"cache_read_input_tokens":0,"output_tokens":0}}'
exit 0
fi
printf '%s\\n' '${JSON.stringify({
  is_error: claudeMode === 'limited' || claudeMode === 'failing',
  result: claudeMode === 'limited' ? 'You hit your weekly limit · resets 6am (UTC)' : claudeMode === 'failing' ? 'API Error: 500 Internal server error' : 'claude',
  total_cost_usd: 0.01, usage: { input_tokens: 3, cache_creation_input_tokens: 4, cache_read_input_tokens: 5, output_tokens: 6 },
})}'`),
    claudeConfigDir: home, model: 'claude-opus-test', scratch, tool: 'claude:.claude',
  }));
  const codex = Option.flatMap(Option.fromUndefinedOr(options.codex), (codexMode) => Option.fromNullishOr(codexWriter({
    home, scratch, account: join(home, '.codex'), model: 'gpt-test', tool: 'codex:.codex', command: commandIn(home, 'codex', `
if [ "$1" = app-server ]; then exit 1; fi
if [ "$1" = login ]; then exit ${codexMode === 'signed out' ? '1' : '0'}; fi
case " $* " in *' --ephemeral --json '*) ;; *) exit 4;; esac
if [ '${codexMode}' = 'limited' ]; then
printf '%s\\n' '{"type":"turn.failed","error":{"message":"You hit your usage limit. Try again at 10:00 PM."}}'
exit 1
fi
printf '%s\\n' '{"type":"item.completed","item":{"type":"agent_message","text":"codex"}}' '{"type":"turn.completed","usage":{"input_tokens":11,"cached_input_tokens":4,"cache_write_input_tokens":2,"output_tokens":3}}'
`),
  })));
  const backends = (options.first === 'codex' ? [codex, claude] : [claude, codex]).flatMap(Option.toArray);
  return { ...selectWriter(backends, () => now), home };
}

/** A subscription that answers with its own name, or refuses with `refusal`, and counts its calls. */
const scripted = (input: { readonly tool: string; readonly refusal?: () => Option.Option<string> }) => {
  let calls = 0;
  const backend: InferenceSubscription = {
    tool: input.tool, provider: 'claude', model: input.tool + '-model', acpAgent: () => Option.none(),
    async available() { return { ...WRITER_AVAILABILITY_DEFAULTS, available: true }; },
    *write() {
      calls++;
      const refusal = Option.flatMap(Option.fromUndefinedOr(input.refusal), (fn) => fn());
      if (Option.isSome(refusal)) return yield* Effect.fail(unavailable(input.tool, refusal.value));
      return { text: input.tool, spend: { tool: Option.some(input.tool), model: input.tool + '-model', inputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 1, costUsd: 0 }, earlierAttempts: [] };
    },
  };
  return { backend, calls: () => calls };
};

test.skipIf(process.platform === 'win32').each([
  { first: 'claude' as const, answers: 'claude' },
  { first: 'codex' as const, answers: 'codex' },
])('the configured order decides: with $first first, $answers answers', async ({ first, answers }) => {
  expect((await Effect.runPromise(Effect.gen(() => fixture({ claude: 'ready', codex: 'ready', first }).writer.write(prompt)))).text).toBe(answers);
});

test.skipIf(process.platform === 'win32')('an absent or signed-out subscription does not prevent using the next', async () => {
  const write = (config: Parameters<typeof fixture>[0]) => Effect.runPromise(Effect.gen(() => fixture(config).writer.write(prompt)));
  expect((await write({ claude: 'ready' })).text).toBe('claude');
  expect((await write({ codex: 'ready' })).text).toBe('codex');
  expect((await write({ claude: 'signed out', codex: 'ready' })).text).toBe('codex');
  expect((await write({ codex: 'signed out', claude: 'ready', first: 'codex' })).text).toBe('claude');
});

test.skipIf(process.platform === 'win32')('a mid-call limit switches subscription and reports both attempts', async () => {
  const pool = fixture({ claude: 'limited', codex: 'ready' });
  const result = await Effect.runPromise(Effect.gen(() => pool.writer.write(prompt)));
  expect(result.text).toBe('codex');
  expect(result.spend).toMatchObject({ tool: Option.some('codex:.codex'), model: 'gpt-test', inputTokens: 7, cacheReadTokens: 4, cacheWriteTokens: 2, outputTokens: 3 });
  expect(result.earlierAttempts).toMatchObject([{ tool: Option.some('claude:.claude'), inputTokens: 3, costUsd: 0.01 }]);
});

test.skipIf(process.platform === 'win32')('a failed subscription never contributes replies to a comparison retried on another', async () => {
  const pool = fixture({ claude: 'partial', codex: 'ready' });
  const result = await Effect.runPromise(pool.run(backend => Effect.forEach(['baseline', 'candidate'], text =>
    Effect.map(Effect.gen(() => backend.write({ ...prompt, prompt: text })), result => result.text))));
  expect(result).toEqual(['codex', 'codex']);
});

test.skipIf(process.platform === 'win32').each([
  { first: 'claude', next: 'codex' },
  { first: 'codex', next: 'claude' },
])('a $first CLI that cannot be started passes the call to $next', async ({ first, next }) => {
  const pool = fixture({ claude: 'ready', codex: 'ready', first: first as 'claude' | 'codex' });
  // Both read as signed in, and the reading is kept; then the first one's CLI is gone when the call starts it.
  expect((await pool.available()).map((s) => s.provider)).toEqual([first, next]);
  rmSync(join(pool.home, first));
  const written = await Effect.runPromise(Effect.gen(() => pool.writer.write(prompt)));
  expect(written.text).toBe(next);
});

test.skipIf(process.platform === 'win32')('a Claude error that is not a refusal still fails the call, and Codex is not tried', async () => {
  const pool = fixture({ claude: 'failing', codex: 'ready' });
  const failure = await Effect.runPromise(Effect.flip(Effect.gen(() => pool.writer.write(prompt))));
  expect(failure).toMatchObject({ _tag: 'WriterError', reason: 'claude failed: API Error: 500 Internal server error' });
});

test.skipIf(process.platform === 'win32')('two limited subscriptions report the earlier reset', async () => {
  const pool = fixture({ claude: 'limited', codex: 'limited' });
  const failure = await Effect.runPromise(Effect.flip(Effect.gen(() => pool.writer.write(prompt))));
  expect(failure).toMatchObject({ reason: expect.stringContaining('retry at 2026-12-01T22:00:00.000Z') });
});

test('a subscription that refuses for a usage limit is skipped until the reset it states, then tried first again', async () => {
  let clock = now;
  let limited = true;
  const first = scripted({ tool: 'first', refusal: () => (limited ? Option.some("You've hit your weekly limit · resets 9pm (UTC)") : Option.none()) });
  const second = scripted({ tool: 'second' });
  const pool = selectWriter([first.backend, second.backend], () => clock);
  const write = () => Effect.runPromise(Effect.gen(() => pool.writer.write(prompt)));
  expect((await write()).text).toBe('second');
  expect(first.calls()).toBe(1);
  // Before 21:00 UTC the first is not asked at all, even though it would answer now.
  limited = false;
  clock = utc('2026-12-01T20:59:00Z');
  expect((await write()).text).toBe('second');
  expect(first.calls()).toBe(1);
  expect((await pool.available()).map((s) => s.tool)).toEqual(['second']);
  // At the reset it is the first choice again.
  clock = utc('2026-12-01T21:00:00Z');
  expect((await write()).text).toBe('first');
  expect(first.calls()).toBe(2);
});

test('a refusal that states no reset passes the call on, and the subscription is tried again on the next call', async () => {
  let overloaded = true;
  const first = scripted({ tool: 'first', refusal: () => (overloaded ? Option.some('API Error: 529 overloaded') : Option.none()) });
  const second = scripted({ tool: 'second' });
  const pool = selectWriter([first.backend, second.backend], () => now);
  expect((await Effect.runPromise(Effect.gen(() => pool.writer.write(prompt)))).text).toBe('second');
  overloaded = false;
  expect((await Effect.runPromise(Effect.gen(() => pool.writer.write(prompt)))).text).toBe('first');
});

test('the action judge must meet the complete original bar, and a missing calibration cannot pass', () => {
  expect(meetsActionBar({ rejected: 66, total: 68, expected: 67, baseline: 68 })).toBe(false);
  expect(meetsActionBar({ rejected: 67, total: 68, expected: 67, baseline: 68 })).toBe(true);
  expect(meetsActionBar({ rejected: 0, total: 0, expected: 0, baseline: 0 })).toBe(false);
});

test('a parked limit is due on another subscription that is free, with the same retry input after completion', () => {
  const old = { why: 'failed: OutsideServiceUnavailable: service=claude:.claude-alex reason=You hit your weekly limit · resets 6am (UTC)', at: now };
  const reset = utc('2026-12-02T06:00:00Z');
  expect(canRetryWithAlternate(old, Option.some(['claude:.claude-alex']))).toBe(false);
  expect(canRetryWithAlternate(old, Option.some(['codex:.codex']))).toBe(true);
  expect(canRetryWithAlternate(old, Option.some([]))).toBe(false);
  // Before 0.32 a subscription was named by its tool alone.
  expect(canRetryWithAlternate({ ...old, why: old.why.replace('service=claude:.claude-alex', 'service=claude') }, Option.some(['claude:.claude-alex']))).toBe(true);
  // Every subscription refused: any one free now can take it.
  expect(canRetryWithAlternate({ why: 'failed: OutsideServiceUnavailable: service=writer reason=writers unavailable: claude:.claude-alex You hit your weekly limit', at: now }, Option.some(['codex:.codex']))).toBe(true);
  expect(retryInput({ outcomes: [old], now })).toEqual(Option.none());
  expect(retryInput({ outcomes: [old], now, unlocked: [old.at] })).toEqual(Option.some(reset));
  expect(retryInput({ outcomes: [old, { why: 'no candidate wins', at: now + 1 }], now: now + 2, unlocked: [old.at] })).toEqual(Option.some(reset));
  expect(retryAt({ why: 'failed: OutsideServiceUnavailable: service=codex:.codex reason=You hit your usage limit. Try again at Dec 3rd, 2026 11:00 PM.', at: now }))
    .toEqual(Option.some(utc('2026-12-03T23:00:00Z')));
});

test.skipIf(process.platform === 'win32')('a limit the reading shows used up skips that subscription, and the next one answers', async () => {
  const pool = fixture({ claude: 'full', codex: 'ready' });
  expect((await Effect.runPromise(Effect.gen(() => pool.writer.write(prompt)))).text).toBe('codex');
  const alone = fixture({ claude: 'full' });
  const failure = await Effect.runPromise(Effect.flip(Effect.gen(() => alone.writer.write(prompt))));
  expect(failure._tag).toBe('OutsideServiceUnavailable');
  const reason = failure._tag === 'OutsideServiceUnavailable' ? failure.reason : '';
  expect(reason).toContain('claude:.claude its weekly limit is used up');
  expect(reason).toMatch(/retry at \d{4}-\d{2}-\d{2}T\d{2}:00:00\.000Z$/);
  expect(new Date(reason.slice(-24)).getUTCHours()).toBe(reset.hour);
});

test.each([
  { name: 'a signed-in account with room', identity: true, windows: [{ name: 'weekly', usedPercent: 40 }], available: true },
  { name: 'an account whose sign-in cannot be verified', identity: false, windows: [], available: false },
  { name: 'a used-up limit on the whole account', identity: true, windows: [{ name: 'weekly', usedPercent: 100 }], available: false },
  { name: 'a used-up limit on the model asked for', identity: true, windows: [{ name: 'weekly Opus', usedPercent: 100 }], available: false },
  { name: 'a used-up limit on another model', identity: true, windows: [{ name: 'weekly Fable', usedPercent: 100 }], available: true },
  { name: 'a used-up limit that has reset since its reading', identity: true, windows: [{ name: 'weekly', usedPercent: 100, resetsAt: Date.parse('2026-12-01T18:00:00Z') }], available: true },
])('$name: available is $available', ({ identity, windows, available }) => {
  const resetsAt = Date.parse('2026-12-02T06:00:00Z');
  const limits = { state: 'reading' as const, asOf: 0, source: 'account' as const, windows: windows.map((w) => ({ minutes: 7 * 24 * 60, resetsAt, ...w })) };
  const reading = accountAvailability({ account: { identity: identity ? { id: 'org', email: 'fixture@example.org', plan: 'max' } : NONE, limits }, model: 'claude-opus-5-5', now: now * 1000 });
  expect(reading.available).toBe(available);
  if (!reading.available && identity) expect(reading.retryAt).toEqual(Option.some(resetsAt / 1000));
});

test.skipIf(process.platform === 'win32')('a Claude account that refuses passes the call to the next Claude account in the configured order', async () => {
  const home = mkdtempSync(join(tmpdir(), 'writer-accounts-'));
  const scratch = join(home, 'scratch');
  const first = join(home, '.claude-first');
  const second = join(home, '.claude-second');
  for (const dir of [scratch, first, second]) mkdirSync(dir);
  const result = (input: { readonly isError: boolean; readonly result: string }) => JSON.stringify({
    is_error: input.isError, result: input.result, total_cost_usd: 0.01, usage: { input_tokens: 1, cache_creation_input_tokens: 0, cache_read_input_tokens: 0, output_tokens: 1 },
  });
  const command = commandIn(home, 'claude', `
if [ "$1" = auth ]; then printf '%s\\n' '{"loggedIn":true,"authMethod":"claude.ai","email":"fixture@example.org"}'; exit 0; fi
if [ "$2" = /usage ]; then printf '%s\\n' 'Current session: 2% used'; exit 0; fi
if [ "$CLAUDE_CONFIG_DIR" = '${first}' ]; then printf '%s\\n' '${result({ isError: true, result: 'You hit your weekly limit · resets 6am (UTC)' })}'; exit 0; fi
printf '%s\\n' '${result({ isError: false, result: 'second account' })}'
`);
  const writers = Option.getOrThrow(liveWritersOption({
    home, scratch, claudeCommand: command,
    subscriptions: [{ provider: 'claude', account: '.claude-first', model: 'claude-opus-test' }, { provider: 'claude', account: '.claude-second', model: 'claude-opus-test' }],
  }));
  expect(writers.tools).toEqual(['claude:.claude-first', 'claude:.claude-second']);
  const written = await Effect.runPromise(Effect.gen(() => writers.writer.write(prompt)));
  expect(written.text).toBe('second account');
  expect(written.spend.tool).toEqual(Option.some('claude:.claude-second'));
  expect(written.earlierAttempts).toMatchObject([{ tool: Option.some('claude:.claude-first') }]);
});

test('a subscription whose CLI is not installed is left out, and with none that can run there is no writer', () => {
  const home = mkdtempSync(join(tmpdir(), 'writer-none-'));
  const subscriptions = [{ provider: 'claude' as const, account: '.claude', model: 'claude-opus-test' }];
  expect(liveWritersOption({ home, scratch: join(home, 'scratch'), claudeCommand: UNSET, subscriptions })).toEqual(Option.none());
});

test.skipIf(process.platform === 'win32').each([
  { order: ['.claude-a', '.claude-b'], answers: '.claude-a' },
  { order: ['.claude-b', '.claude-a'], answers: '.claude-b' },
])('the settings order decides which subscription answers: $order', async ({ order, answers }) => {
  const home = mkdtempSync(join(tmpdir(), 'writer-order-'));
  const scratch = join(home, 'scratch');
  for (const dir of [scratch, ...order.map((account) => join(home, account))]) mkdirSync(dir);
  // This claude answers with the account folder it runs as.
  const command = commandIn(home, 'claude', `
if [ "$1" = auth ]; then printf '%s\\n' '{"loggedIn":true,"authMethod":"claude.ai","email":"fixture@example.org"}'; exit 0; fi
if [ "$2" = /usage ]; then printf '%s\\n' 'Current session: 2% used'; exit 0; fi
printf '{"is_error":false,"result":"%s","total_cost_usd":0,"usage":{"input_tokens":1,"cache_creation_input_tokens":0,"cache_read_input_tokens":0,"output_tokens":1}}\\n' "$(basename "$CLAUDE_CONFIG_DIR")"
`);
  const writers = Option.getOrThrow(liveWritersOption({ home, scratch, claudeCommand: command, subscriptions: order.map((account) => ({ provider: 'claude' as const, account, model: 'claude-opus-test' })) }));
  expect(writers.tools).toEqual(order.map((account) => `claude:${account}`));
  expect((await Effect.runPromise(Effect.gen(() => writers.writer.write(prompt)))).text).toBe(answers);
});

test('availability expires at the next quota boundary, even inside the polling interval', async () => {
  let time = now;
  let reads = 0;
  const tool: AgentTool = {
    tool: 'claude', skillsFolders: () => [], globalInstructions: () => [], accounts: () => [],
    readLocalUse: () => ({ state: 'unknown', reason: 'not read' }),
    async readAccount() {
      reads++;
      return {
        identity: { id: 'account', email: 'fixture@example.org', plan: NONE },
        limits: { state: 'reading', asOf: now * 1000, source: 'account', windows: [
          { name: 'weekly', usedPercent: 100, resetsAt: (now + 4) * 1000, minutes: 10080 },
          { name: 'daily', usedPercent: 65, resetsAt: (now + 7) * 1000, minutes: 1440 },
        ] },
      };
    },
  };
  const account = mkdtempSync(join(tmpdir(), 'writer-boundary-'));
  const backend: InferenceSubscription = {
    tool: 'Team', provider: 'claude', model: 'claude-opus', acpAgent: () => Option.none(),
    async available() {
      const reading = await accountReading({ tool, account, context: { home: account, now: time * 1000, findCommand: () => UNSET } });
      return accountAvailability({ now: time * 1000, model: this.model, account: reading });
    },
    *write() { throw new Error('no model call'); },
  };
  const pool = selectWriter([backend], () => time);
  expect(await pool.available()).toEqual([]);
  time += 3;
  expect(await pool.available()).toEqual([]);
  expect(reads).toBe(1);
  time++;
  expect(await pool.available()).toEqual([backend]);
  expect(Option.getOrThrow((await pool.status(backend)).windows).map(window => window.remainingPercent)).toEqual([NONE, 35]);
  time += 3;
  expect(Option.getOrThrow((await pool.status(backend)).windows).map(window => window.remainingPercent)).toEqual([NONE, NONE]);
  expect(reads).toBe(3);
});

test('an exhausted account without a stated reset waits for a fresh reading', () => {
  const reading = accountAvailability({
    now: now * 1000, model: 'claude-opus',
    account: {
      identity: { id: 'account', email: 'fixture@example.org', plan: NONE },
      limits: { state: 'reading', asOf: now * 1000, source: 'account', windows: [
        { name: 'weekly', usedPercent: 100, resetsAt: NONE, minutes: 10080 },
      ] },
    },
  });
  expect(reading).toMatchObject({ available: false, windows: Option.some([{ window: 'weekly', remainingPercent: 0 }]), retryAt: Option.none() });
});

test.each([
  { name: 'with a stated reset', resetsAt: Option.some((now + 3600) * 1000) },
  { name: 'without a stated reset', resetsAt: Option.none<number>() },
])('a limit reading over 100% blocks the account $name, as a used-up one does', ({ resetsAt }) => {
  const reading = accountAvailability({
    now: now * 1000, model: 'claude-opus',
    account: {
      identity: { id: 'account', email: 'fixture@example.org', plan: NONE },
      limits: { state: 'reading', asOf: now * 1000, source: 'account', windows: [
        { name: 'weekly', usedPercent: 101, resetsAt: Option.getOrNull(resetsAt), minutes: 10080 },
      ] },
    },
  });
  expect(reading).toMatchObject({
    available: false,
    reason: 'its weekly limit is used up',
    windows: Option.some([{ window: 'weekly', remainingPercent: NONE }]),
    retryAt: Option.map(resetsAt, (r) => r / 1000),
  });
});

afterEach(() => setSystemTime());

/**
 * A Claude account whose `claude` records every start in `calls` (its arguments, one line each). `/usage` runs the shell
 * `usage` gives, handed the count of `/usage` starts so far, this one included; a model call answers `reply`.
 */
const countedClaude = (input: { readonly usage: (starts: string) => string; readonly reply: string }) => {
  const home = mkdtempSync(join(tmpdir(), 'writer-counted-'));
  const scratch = join(home, 'scratch');
  mkdirSync(scratch);
  const calls = join(home, 'calls');
  const writer = claudeWriter({
    claudeCommand: commandIn(home, 'claude', `
printf '%s\\n' "$*" >> '${calls}'
if [ "$1" = auth ]; then printf '%s\\n' '{"loggedIn":true,"authMethod":"claude.ai","email":"fixture@example.org","orgId":"org-fixture","subscriptionType":"max"}'; exit 0; fi
if [ "$2" = /usage ]; then
starts=$(grep -c '^-p /usage' '${calls}')
${input.usage('$starts')}
exit 0
fi
printf '%s\\n' '${input.reply}'`),
    claudeConfigDir: home, model: 'claude-opus-test', scratch, tool: 'claude:.claude',
  });
  const starts = (args: string) => existsSync(calls) ? readFileSync(calls, 'utf8').split('\n').filter((line) => line.startsWith(args)).length : 0;
  return { writer, starts };
};

const REPLY = JSON.stringify({ is_error: false, result: 'claude', total_cost_usd: 0, usage: { input_tokens: 1, cache_creation_input_tokens: 0, cache_read_input_tokens: 0, output_tokens: 1 } });
const LIMITED = JSON.stringify({ is_error: true, result: 'You hit your weekly limit · resets 6am (UTC)', total_cost_usd: 0, usage: { input_tokens: 0, cache_creation_input_tokens: 0, cache_read_input_tokens: 0, output_tokens: 0 } });

test.skipIf(process.platform === 'win32')('across ten minutes of calls with nothing changing, each account\'s CLIs start at most twice', async () => {
  const start = Date.parse('2026-12-01T19:00:00Z');
  const { writer, starts } = countedClaude({ usage: () => "printf '%s\\n' 'Current session: 2% used'", reply: REPLY });
  const pool = selectWriter([writer]);
  for (let at = start; at < start + 2 * ACCOUNT_READ_MS; at += 15_000) {
    setSystemTime(new Date(at));
    expect((await pool.status(writer)).available).toBe(true);
  }
  expect({ auth: starts('auth status'), usage: starts('-p /usage') }).toEqual({ auth: 2, usage: 2 });
});

test.skipIf(process.platform === 'win32')('a usage-limit refusal blocks the account at once, without waiting for the next reading', async () => {
  const start = Date.parse('2026-12-01T19:00:00Z');
  const { writer, starts } = countedClaude({ usage: () => "printf '%s\\n' 'Current session: 2% used'", reply: LIMITED });
  const pool = selectWriter([writer]);
  setSystemTime(new Date(start));
  expect((await pool.status(writer)).available).toBe(true);
  setSystemTime(new Date(start + 60_000));
  const failure = await Effect.runPromise(Effect.flip(Effect.gen(() => pool.writer.write(prompt))));
  expect(failure._tag).toBe('OutsideServiceUnavailable');
  setSystemTime(new Date(start + 61_000));
  expect(await pool.status(writer)).toMatchObject({ available: false, retryAt: Option.some(utc('2026-12-02T06:00:00Z')), reason: expect.stringContaining('weekly limit') });
  expect(starts('-p /usage')).toBe(1);
});

test.skipIf(process.platform === 'win32')('a reading whose limit resets is read again at the reset, not five minutes later', async () => {
  const start = Date.parse('2026-12-01T17:58:00Z');
  // The first reading shows the week used up until 18:00 UTC; the account is free again after it.
  const { writer, starts } = countedClaude({
    usage: (starts) => `if [ ${starts} -le 1 ]; then printf '%s\\n' 'Current week (all models): 100% used · resets 6pm (UTC)'; else printf '%s\\n' 'Current session: 2% used'; fi`,
    reply: REPLY,
  });
  const pool = selectWriter([writer]);
  setSystemTime(new Date(start));
  expect(await pool.status(writer)).toMatchObject({ available: false, retryAt: Option.some(utc('2026-12-01T18:00:00Z')) });
  setSystemTime(new Date(Date.parse('2026-12-01T17:59:59Z')));
  expect((await pool.status(writer)).available).toBe(false);
  expect(starts('-p /usage')).toBe(1);
  setSystemTime(new Date(Date.parse('2026-12-01T18:00:00Z')));
  expect((await pool.status(writer)).available).toBe(true);
  expect(starts('-p /usage')).toBe(2);
});

test.skipIf(process.platform === 'win32')('a Codex account whose reading fails asks `codex login status` once per reading, not on every call', async () => {
  const start = Date.parse('2026-12-01T19:00:00Z');
  const home = mkdtempSync(join(tmpdir(), 'writer-counted-codex-'));
  const scratch = join(home, 'scratch');
  mkdirSync(scratch);
  const calls = join(home, 'calls');
  const writer = Option.getOrThrow(Option.fromNullishOr(codexWriter({
    home, scratch, account: join(home, '.codex'), model: 'gpt-test', tool: 'codex:.codex', command: commandIn(home, 'codex', `
printf '%s\\n' "$1" >> '${calls}'
if [ "$1" = app-server ]; then exit 1; fi
if [ "$1" = login ]; then exit 0; fi
exit 4`),
  })));
  const pool = selectWriter([writer]);
  for (let at = start; at < start + 2 * ACCOUNT_READ_MS; at += 15_000) {
    setSystemTime(new Date(at));
    expect((await pool.status(writer)).available).toBe(true);
  }
  const starts = readFileSync(calls, 'utf8').split('\n').filter((line) => line !== '');
  expect({ appServer: starts.filter((line) => line === 'app-server').length, login: starts.filter((line) => line === 'login').length })
    .toEqual({ appServer: 2, login: 2 });
});
