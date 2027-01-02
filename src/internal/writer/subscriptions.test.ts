/** The configured order of inference subscriptions: read strictly, and written once where a machine names none yet. */
import { afterAll, expect, test } from 'bun:test';
import { Effect, Option } from 'effect';
import fs from 'node:fs';
import path from 'node:path';
import { makeIntake } from '../skill-refinement/feedback/intake';
import { liveSubscription, liveSubscriptionOption, liveWriters, liveWritersOption } from './live';
import { accountFolderOf, describeSubscriptions, ensureInferenceSubscriptions, orderBeforeTheSetting, publicPlan, publicPlanOption, readInferenceSubscriptions, SUBSCRIPTIONS_KEY, subscriptionName } from './subscriptions';

const root = path.join(import.meta.dir, '../../../.synctest', `subscriptions-${Date.now().toString(36)}`);
afterAll(() => { fs.rmSync(root, { recursive: true, force: true }); });
let made = 0;
/** A settings file holding `settings`, readable by its user alone. */
const settingsFile = (settings: object) => {
  made += 1;
  fs.mkdirSync(root, { recursive: true });
  const file = path.join(root, `skill-sync-${made}.json`);
  fs.writeFileSync(file, JSON.stringify(settings), { mode: 0o600 });
  return file;
};
const CODEX_FIRST = [{ provider: 'codex', account: '.codex', model: 'gpt-6.2-sol' }, { provider: 'claude', account: '.claude-alex', model: 'claude-opus-5-5' }] as const;

test('the order is read as the settings give it, first choice first', async () => {
  const file = settingsFile({ endpoint: 'https://skill-sync.jive.sh', [SUBSCRIPTIONS_KEY]: CODEX_FIRST });
  expect(await Effect.runPromise(readInferenceSubscriptions(file))).toEqual(CODEX_FIRST);
  expect(describeSubscriptions(CODEX_FIRST)).toBe('codex:.codex (gpt-6.2-sol), claude:.claude-alex (claude-opus-5-5)');
  expect(describeSubscriptions([])).toBe('no inference subscription');
});

test('a machine can bind a single account to a specific writer resource', async () => {
  const listed = [{ ...CODEX_FIRST[0], resource: 'writer4', connector: 'Team West' }];
  expect(await Effect.runPromise(readInferenceSubscriptions(settingsFile({ [SUBSCRIPTIONS_KEY]: listed })))).toEqual(listed);
});

test.each([
  { name: 'no order at all', settings: {} },
  { name: 'an empty order', settings: { [SUBSCRIPTIONS_KEY]: [] } },
])('$name is no subscription: every agent step waits for one', async ({ settings }) => {
  expect(await Effect.runPromise(readInferenceSubscriptions(settingsFile(settings)))).toEqual([]);
});

test.each([
  { name: 'a provider skill-sync has no CLI for', listed: [{ provider: 'gemini', account: '.gemini', model: 'm' }], why: 'inferenceSubscriptions in' },
  { name: 'an account that is a path into the home folder', listed: [{ provider: 'claude', account: 'work/.claude', model: 'm' }], why: 'a folder name in the home folder' },
  { name: 'a misspelled key', listed: [{ provider: 'claude', acount: '.claude', model: 'm' }], why: 'inferenceSubscriptions in' },
  { name: 'a classifier in a writer slot', listed: [{ ...CODEX_FIRST[0], resource: 'jev' }], why: 'inferenceSubscriptions in' },
  { name: 'no model', listed: [{ provider: 'claude', account: '.claude' }], why: 'inferenceSubscriptions in' },
])('$name is refused, with why', async ({ listed, why }) => {
  const file = settingsFile({ [SUBSCRIPTIONS_KEY]: listed });
  const failure = await Effect.runPromise(Effect.flip(readInferenceSubscriptions(file)));
  expect(failure).toContain(why);
});

test('where the settings name no order, the order the machine ran in is written once, keeping the rest of the file and its mode', async () => {
  const file = settingsFile({ endpoint: 'https://skill-sync.jive.sh', commentWatch: { sources: [] } });
  let discovered = 0;
  const discover = () => { discovered += 1; return CODEX_FIRST; };
  expect(await Effect.runPromise(ensureInferenceSubscriptions({ file, discovered: discover }))).toEqual({ subscriptions: CODEX_FIRST, written: true });
  expect(JSON.parse(fs.readFileSync(file, 'utf8'))).toEqual({ endpoint: 'https://skill-sync.jive.sh', commentWatch: { sources: [] }, [SUBSCRIPTIONS_KEY]: CODEX_FIRST });
  expect(fs.statSync(file).mode & 0o777).toBe(0o600);
  // From then on it is configuration: an order edited in the file stands, and nothing is discovered again.
  const edited = [CODEX_FIRST[1], CODEX_FIRST[0]];
  fs.writeFileSync(file, JSON.stringify({ ...JSON.parse(fs.readFileSync(file, 'utf8')), [SUBSCRIPTIONS_KEY]: edited }));
  expect(await Effect.runPromise(ensureInferenceSubscriptions({ file, discovered: discover }))).toEqual({ subscriptions: edited, written: false });
  expect(discovered).toBe(1);
});

test('a machine with no account to run on gets no order written, so the order is written once it has one', async () => {
  const file = settingsFile({ endpoint: 'https://skill-sync.jive.sh' });
  expect(await Effect.runPromise(ensureInferenceSubscriptions({ file, discovered: () => [] }))).toEqual({ subscriptions: [], written: false });
  expect(JSON.parse(fs.readFileSync(file, 'utf8'))).toEqual({ endpoint: 'https://skill-sync.jive.sh' });
  expect(await Effect.runPromise(ensureInferenceSubscriptions({ file, discovered: () => CODEX_FIRST }))).toEqual({ subscriptions: CODEX_FIRST, written: true });
});

test('the order before the setting: the account skill refinement works from, the other Claude accounts, then Codex where installed', () => {
  const home = '/home/fixture';
  expect(orderBeforeTheSetting({ home, firstClaudeAccount: '/home/fixture/.claude-alex', claudeAccounts: ['/home/fixture/.claude', '/home/fixture/.claude-alex'], codexInstalled: true })).toEqual([
    { provider: 'claude', account: '.claude-alex', model: 'claude-opus-5-5' },
    { provider: 'claude', account: '.claude', model: 'claude-opus-5-5' },
    { provider: 'codex', account: '.codex', model: 'gpt-6.2-sol' },
  ]);
  // An account set outside the home folder keeps its whole path.
  expect(orderBeforeTheSetting({ home, firstClaudeAccount: '/srv/claude', claudeAccounts: [], codexInstalled: false })).toEqual([
    { provider: 'claude', account: '/srv/claude', model: 'claude-opus-5-5' },
  ]);
});

test('a subscription runs as its folder in the home folder, or the absolute path it names, and is recorded by provider and account', () => {
  const setting = { provider: 'claude' as const, account: '.claude-alex', model: 'claude-opus-5-5' };
  expect(accountFolderOf({ setting, home: '/home/fixture' })).toBe('/home/fixture/.claude-alex');
  expect(accountFolderOf({ setting: { ...setting, account: '/srv/claude' }, home: '/home/fixture' })).toBe('/srv/claude');
  expect(subscriptionName(setting)).toBe('claude:.claude-alex');
});

test('an intake item handed over again with the same arrival, slug and words is the same item, and other words under its name are refused', async () => {
  const folder = path.join(root, `intake-${Date.now().toString(36)}`);
  const intake = makeIntake({ intake: path.join(folder, 'intake'), intakes: [path.join(folder, 'intake')], installed: path.join(folder, 'installed') });
  const item = { arrived: new Date('2026-12-17T04:00:00Z'), slug: 'explicit feedback 0123456789abcdef01234567', text: 'always link the failing run' };
  const id = await Effect.runPromise(intake.add(item));
  expect(await Effect.runPromise(intake.add(item))).toBe(id);
  expect(await Effect.runPromise(intake.open())).toEqual([id]);
  const refused = await Effect.runPromise(Effect.flip(intake.add({ ...item, text: 'other words' })));
  expect(refused.reason).toContain('the item could not be added');
  expect(await Effect.runPromise(intake.text(id))).toBe('always link the failing run');
});

test.each(['/private/token', '.claude-private', 'someone@example.org', 'a\\b', 'team\nsecret', ' ', 'writer2', 'TypeSafe'])(
  'a private or reserved connector label %j cannot become a public name', async connector => {
    const file = settingsFile({ [SUBSCRIPTIONS_KEY]: [{ ...CODEX_FIRST[0], connector }] });
    expect(await Effect.runPromise(Effect.flip(readInferenceSubscriptions(file)))).toContain('a public connector name');
  },
);

test('publicPlanOption and publicPlan resolve known provider codes and reject unknown or inherited keys', () => {
  expect(publicPlanOption({ provider: 'claude', code: 'max' })).toEqual(Option.some('Claude Max'));
  expect(publicPlan({ provider: 'claude', code: 'max' })).toBe('Claude Max');
  expect(publicPlanOption({ provider: 'codex', code: 'team' })).toEqual(Option.some('ChatGPT Business'));
  expect(publicPlanOption({ provider: 'claude', code: 'unknown' })).toEqual(Option.none());
  expect(publicPlan({ provider: 'claude', code: undefined })).toBeUndefined();
  expect(publicPlanOption({ provider: 'codex', code: 'toString' })).toEqual(Option.none());
});

test('orderBeforeTheSetting handles a null firstClaudeAccount and ensureInferenceSubscriptions rejects non-object JSON', async () => {
  expect(orderBeforeTheSetting({
    home: '/home/fixture',
    firstClaudeAccount: null,
    claudeAccounts: ['/home/fixture/.claude'],
    codexInstalled: false,
  })).toEqual([{ provider: 'claude', account: '.claude', model: 'claude-opus-5-5' }]);

  fs.mkdirSync(root, { recursive: true });
  for (const [label, body] of [['null', 'null'], ['array', '[]']] as const) {
    const file = path.join(root, `non-object-${label}.json`);
    fs.writeFileSync(file, body, { mode: 0o600 });
    expect(await Effect.runPromise(Effect.flip(ensureInferenceSubscriptions({ file, discovered: () => CODEX_FIRST })))).toContain('is not a JSON object');
  }
});

test('liveSubscriptionOption and liveWritersOption skip subscriptions without a CLI and construct configured Claude writers', () => {
  const claudeSetting = CODEX_FIRST[1];
  expect(Option.isNone(liveSubscriptionOption({
    setting: claudeSetting, tool: subscriptionName(claudeSetting), home: '/home/fixture', scratch: '/tmp/scratch', claudeCommand: undefined,
  }))).toBe(true);
  expect(liveSubscription({
    setting: claudeSetting, tool: subscriptionName(claudeSetting), home: '/home/fixture', scratch: '/tmp/scratch', claudeCommand: undefined,
  })).toBeUndefined();
  const maybeClaude = liveSubscriptionOption({
    setting: claudeSetting, tool: subscriptionName(claudeSetting), home: '/home/fixture', scratch: '/tmp/scratch', claudeCommand: '/usr/bin/claude',
  });
  expect(Option.isSome(maybeClaude)).toBe(true);
  if (Option.isSome(maybeClaude)) {
    expect(maybeClaude.value.provider).toBe('claude');
    expect(maybeClaude.value.tool).toBe('claude:.claude-alex');
    expect(maybeClaude.value.model).toBe('claude-opus-5-5');
  }
  expect(Option.isNone(liveWritersOption({
    home: '/home/fixture', scratch: '/tmp/scratch', claudeCommand: undefined, subscriptions: [claudeSetting],
  }))).toBe(true);
  expect(liveWriters({
    home: '/home/fixture', scratch: '/tmp/scratch', claudeCommand: undefined, subscriptions: [],
  })).toBeUndefined();
  expect(Option.isSome(liveWritersOption({
    home: '/home/fixture', scratch: '/tmp/scratch', claudeCommand: '/usr/bin/claude', subscriptions: [claudeSetting],
  }))).toBe(true);
});
