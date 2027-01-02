/**
 * Jev on TypeSafe first; where TypeSafe cannot answer at all, the writers answer the same questions as JSON, in their
 * order, and a reply that is not that JSON goes back to its writer once.
 */
import { afterAll, expect, test } from 'bun:test';
import { OutsideServiceUnavailable } from '@jive-sh/workflow-platform';
import { Array as EffectArray, Effect, Layer, Option, pipe } from 'effect';
import { FetchHttpClient } from 'effect/http';
import fs from 'node:fs';
import path from 'node:path';
import { WRITER_AVAILABILITY_DEFAULTS, WriterError, type InferenceSubscription } from '../writer/interface';
import { selectWriter, unavailable } from '../writer/selection';
import { JevLive, jevRefused, typesafeApiKeyFrom } from './impl';
import { Jev, type JevQuestion } from './interface';
import { writerJev } from './writer';

const root = path.join(import.meta.dir, '../../../.synctest', `jev-${Date.now().toString(36)}`);
afterAll(() => { fs.rmSync(root, { recursive: true, force: true }); });

const SPEND = { model: 'test-model', inputTokens: 10, cacheReadTokens: 5, cacheWriteTokens: 1, outputTokens: 4, costUsd: 0.01 };
const QUESTIONS = {
  kept: { type: 'noul', instructions: 'Is the requirement still stated?' },
  kind: { type: 'choice', instructions: 'What is this feedback?', criteria: { new: Option.some('no rule covers it'), repeat: Option.some('a rule covers it'), correction: Option.none() } },
} satisfies Readonly<Record<string, JevQuestion>>;
const ANSWER = JSON.stringify({ answers: { kept: 0.8, kind: { choice: 'repeat', probabilities: { repeat: 0.7, new: 0.2 } } } });
const NO_CREDIT = () => new Response('{"detail":"no available TypeSafe API credits"}', { status: 402 });

/** A writer that returns `replies` in turn, or refuses as a usage limit once they run out; it keeps every prompt. */
const scriptedWriter = (tool: string, replies: ReadonlyArray<string | 'refuse'>) => {
  const prompts: string[] = [];
  const backend: InferenceSubscription = {
    tool, provider: 'claude', model: tool + '-model', acpAgent: () => Option.none(),
    async available() { return { ...WRITER_AVAILABILITY_DEFAULTS, available: true }; },
    *write(input) {
      prompts.push(input.prompt);
      const reply = Option.getOrElse(EffectArray.get(replies, prompts.length - 1), () => 'refuse');
      if (reply === 'refuse') return yield* Effect.fail(unavailable(tool, 'You hit your weekly limit · resets 6am (UTC)', { ...SPEND, tool: Option.some(tool) }));
      return { text: reply, spend: { ...SPEND, tool: Option.some(tool) }, earlierAttempts: [] };
    },
  };
  return { backend, prompts };
};

/** Jev with TypeSafe answering `typesafe` to every request, and `writers` behind it; asks QUESTIONS once. */
const ask = (input: { readonly typesafe: () => Response; readonly writers: ReadonlyArray<InferenceSubscription> }) => {
  const requests: string[] = [];
  const fetch = async (url: string | URL | Request) => {
    const target = String(url instanceof Request ? url.url : url);
    if (!target.startsWith('https://api.typesafe.ai/')) throw new Error(`no test reaches ${target}`);
    requests.push(target);
    return input.typesafe();
  };
  const layer = pipe(
    JevLive({ apiKey: () => 'test-key', model: 'jev-latest' }, writerJev(selectWriter(input.writers, () => Date.parse('2026-12-14T16:00:00Z') / 1000))),
    Layer.provide(Layer.succeed(FetchHttpClient.Fetch, fetch as typeof globalThis.fetch)),
  );
  const asked = pipe(Effect.gen(function* () { return yield* (yield* Jev).ask({ state: { feedback_item: 'text' }, questions: QUESTIONS }); }), Effect.provide(layer));
  return { asked, requests };
};

test('TypeSafe out of credit: the writer answers the same questions, marked as the fallback', async () => {
  const claude = scriptedWriter('claude', [ANSWER]);
  const { asked, requests } = ask({ typesafe: NO_CREDIT, writers: [claude.backend] });
  const answered = await Effect.runPromise(asked);
  expect(requests).toEqual(['https://api.typesafe.ai/v1/systemone']);
  expect(answered).toEqual({
    answers: { kept: 0.8, kind: { choice: 'repeat', confidence: 0.7, probabilities: { new: 0.2, repeat: 0.7, correction: 0 } } },
    model: 'jev fallback: claude (claude-model)',
    inputTokens: 16, outputTokens: 4,
  });
  expect(claude.prompts[0]).toContain('"feedback_item": "text"');
  expect(claude.prompts[0]).toContain('What is this feedback?');
});

test('TypeSafe answering: no writer is asked', async () => {
  const claude = scriptedWriter('claude', [ANSWER]);
  const typesafe = () => Response.json({
    model: 'jev-1', usage: { input_tokens: 3, output_tokens: 1 },
    answers: { kept: { type: 'noul', noul: 0.4 }, kind: { type: 'choice', choice: 'new', confidence: 0.9, probabilities: { new: 0.9, repeat: 0.05, correction: 0.05 } } },
  });
  const answered = await Effect.runPromise(ask({ typesafe, writers: [claude.backend] }).asked);
  expect(answered.model).toBe('jev-1');
  expect(claude.prompts).toHaveLength(0);
});

test('a TypeSafe failure that is not an outside one stands: no writer is asked', async () => {
  const claude = scriptedWriter('claude', [ANSWER]);
  const failure = await Effect.runPromise(Effect.flip(ask({ typesafe: () => new Response('bad request', { status: 400 }), writers: [claude.backend] }).asked));
  expect(failure._tag).toBe('JevError');
  expect(claude.prompts).toHaveLength(0);
});

test('a reply that is not the JSON asked for goes back to the writer once with what was wrong', async () => {
  const claude = scriptedWriter('claude', ['{"answers": {"kept": 1.5}}', ANSWER]);
  const answered = await Effect.runPromise(ask({ typesafe: NO_CREDIT, writers: [claude.backend] }).asked);
  expect(answered.answers.kept).toBe(0.8);
  expect(answered.inputTokens).toBe(32);
  expect(claude.prompts).toHaveLength(2);
  expect(claude.prompts[1]).toContain('Your answer was:\n{"answers": {"kept": 1.5}}');
  expect(claude.prompts[1]).toContain('It was not the JSON asked for (');
});

test.each([
  { name: 'a choice not among the options', reply: JSON.stringify({ answers: { kept: 0.5, kind: { choice: 'other', probabilities: { new: 1 } } } }) },
  { name: 'a chosen option with no probability', reply: JSON.stringify({ answers: { kept: 0.5, kind: { choice: 'new', probabilities: { repeat: 1 } } } }) },
  { name: 'a question left out', reply: JSON.stringify({ answers: { kept: 0.5 } }) },
  { name: 'no JSON at all', reply: 'I think it is a repeat.' },
])('$name, twice, fails as JevError after one retry', async ({ reply }) => {
  const claude = scriptedWriter('claude', [reply, reply, ANSWER]);
  const codex = scriptedWriter('codex', [ANSWER]);
  const failure = await Effect.runPromise(Effect.flip(ask({ typesafe: NO_CREDIT, writers: [claude.backend, codex.backend] }).asked));
  expect(failure._tag).toBe('JevError');
  expect(claude.prompts).toHaveLength(2);
  expect(codex.prompts).toHaveLength(0);
});

test('a writer that refuses passes the questions to the next', async () => {
  const claude = scriptedWriter('claude', ['refuse']);
  const codex = scriptedWriter('codex', [ANSWER]);
  const answered = await Effect.runPromise(ask({ typesafe: NO_CREDIT, writers: [claude.backend, codex.backend] }).asked);
  expect(answered.model).toBe('jev fallback: codex (codex-model)');
  expect(claude.prompts).toHaveLength(1);
});

test('TypeSafe and every writer refusing fails as an outside failure naming each one and the earliest reset', async () => {
  const claude = scriptedWriter('claude', ['refuse']);
  const codex = scriptedWriter('codex', ['refuse']);
  const failure = await Effect.runPromise(Effect.flip(ask({ typesafe: NO_CREDIT, writers: [claude.backend, codex.backend] }).asked));
  expect(failure).toBeInstanceOf(OutsideServiceUnavailable);
  expect(failure).toMatchObject({ service: 'jev' });
  const reason = (failure as OutsideServiceUnavailable).reason;
  expect(reason).toStartWith('TypeSafe: HTTP 402: {"detail":"no available TypeSafe API credits"} / then writers unavailable: ');
  expect(reason).toContain('claude You hit your weekly limit');
  expect(reason).toContain('codex You hit your weekly limit');
  expect(reason).toContain('retry at 2026-12-15T06:00:00.000Z');
});

test('a writer failing for another reason fails as JevError, without trying the next', async () => {
  const broken: InferenceSubscription = {
    tool: 'claude', provider: 'claude', model: 'claude-model', acpAgent: () => Option.none(),
    async available() { return { ...WRITER_AVAILABILITY_DEFAULTS, available: true }; },
    *write() { return yield* Effect.fail(new WriterError({ reason: 'claude exited 1' })); },
  };
  const codex = scriptedWriter('codex', [ANSWER]);
  const failure = await Effect.runPromise(Effect.flip(ask({ typesafe: NO_CREDIT, writers: [broken, codex.backend] }).asked));
  expect(failure).toMatchObject({ _tag: 'JevError', reason: 'the writer answering for Jev failed: claude exited 1' });
  expect(codex.prompts).toHaveLength(0);
});

test('typesafeApiKeyFrom prefers TYPESAFE_API_KEY, else reads and trims keyFile, else returns empty', () => {
  const previous = Option.fromUndefinedOr(process.env['TYPESAFE_API_KEY']);
  fs.mkdirSync(root, { recursive: true });
  const keyFile = path.join(root, 'jev-key');
  fs.writeFileSync(keyFile, '  file-key  \n', 'utf8');
  try {
    delete process.env['TYPESAFE_API_KEY'];
    expect(typesafeApiKeyFrom(Option.getOrNull(Option.none()))()).toBe('');
    expect(typesafeApiKeyFrom(path.join(root, 'missing-key'))()).toBe('');
    expect(typesafeApiKeyFrom(keyFile)()).toBe('file-key');
    process.env['TYPESAFE_API_KEY'] = 'env-key';
    expect(typesafeApiKeyFrom(keyFile)()).toBe('env-key');
    process.env['TYPESAFE_API_KEY'] = '';
    expect(typesafeApiKeyFrom(keyFile)()).toBe('');
  } finally {
    Option.match(previous, {
      onNone: () => { delete process.env['TYPESAFE_API_KEY']; },
      onSome: (value) => { process.env['TYPESAFE_API_KEY'] = value; },
    });
  }
});

test('jevRefused distinguishes outside outages from JevError', () => {
  for (const status of [402, 408, 429, 500, 503]) {
    expect(jevRefused({ status, text: 'busy' })).toBeInstanceOf(OutsideServiceUnavailable);
  }
  expect(jevRefused({ status: 400, text: 'Unknown model: jev-latest' })).toBeInstanceOf(OutsideServiceUnavailable);
  expect(jevRefused({ status: 400, text: 'invalid prompt' })).toMatchObject({ _tag: 'JevError' });
});

test('JevLive without fallback rejects blank API key, missing question answer, and 402 directly', async () => {
  const askDirect = (apiKey: string, responder: () => Response) => {
    const fetch = async (_url: string | URL | Request) => responder();
    const layer = pipe(
      JevLive({ apiKey: () => apiKey, model: 'jev-latest' }),
      Layer.provide(Layer.succeed(FetchHttpClient.Fetch, fetch as unknown as typeof globalThis.fetch)),
    );
    return Effect.runPromise(Effect.flip(pipe(
      Effect.gen(function* () { return yield* (yield* Jev).ask({ state: {}, questions: QUESTIONS }); }),
      Effect.provide(layer),
    )));
  };

  const blank = await askDirect('   ', NO_CREDIT);
  expect(blank).toBeInstanceOf(OutsideServiceUnavailable);
  expect((blank as OutsideServiceUnavailable).reason).toBe('no authorized classifier binding');

  const missingAnswer = await askDirect('test-key', () => Response.json({
    model: 'jev-1', usage: { input_tokens: 1, output_tokens: 1 },
    answers: { kept: { type: 'noul', noul: 0.5 } },
  }));
  expect(missingAnswer).toMatchObject({ _tag: 'JevError', reason: 'no answer for question kind' });

  const noCredit = await askDirect('test-key', NO_CREDIT);
  expect(noCredit).toBeInstanceOf(OutsideServiceUnavailable);
});
