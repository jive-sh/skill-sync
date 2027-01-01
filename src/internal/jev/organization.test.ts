/**
 * Jev through Jive: each question goes to jive-daemon as the organization's `connectors:on` action, and every way the
 * organization gives no answer fails saying what to do about it, never naming a key.
 */
import { expect, test } from 'bun:test';
import { Effect, pipe } from 'effect';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { JevLive } from './impl';
import { Jev, type JevQuestion } from './interface';
import { OrganizationClassifier } from './organization';

const QUESTIONS = { kept: { type: 'noul', instructions: 'Is the requirement still stated?' } } satisfies Readonly<Record<string, JevQuestion>>;
const CONNECTION = { ref: 'typesafe.default', connector: 'typesafe', id: 'default', mount: 'classifierTypesafe', connectionId: 'c1', source: 'default' };
const CLASSIFIED = { status: 'classified', answers: { kept: 0.9 }, model: 'jev-1.14.0', inputTokens: 12, outputTokens: 1 };

/** jive-daemon's answer carrying the organization's `connectors:on` result. */
const proxied = (value: unknown) => ({ response: { _tag: 'ProxiedWorkerFunction', status: 200, bodyJson: JSON.stringify({ status: 'success', value }) } });

/** What the fake jive-daemon answers one request: `response`, under the request's own id unless `requestId` is given. */
interface FakeAnswer {
  readonly requestId?: string;
  readonly response: unknown;
}

/** Asks QUESTIONS of `acme`'s classifier through a fake jive-daemon answering `respond`; with none, no jive-daemon runs. */
const askThrough = async (respond: ((request: Record<string, unknown>) => FakeAnswer) | undefined) => {
  const home = mkdtempSync(join(tmpdir(), 'skill-sync-jev-'));
  const received: Array<Record<string, unknown>> = [];
  const server = respond === undefined ? undefined : createServer((socket) => {
    createInterface({ input: socket }).once('line', (line) => {
      const { requestId, request } = JSON.parse(line);
      received.push(request);
      const answer = respond(request);
      socket.end(JSON.stringify({ requestId: answer.requestId ?? requestId, response: answer.response }) + '\n');
    });
  });
  try {
    if (server !== undefined) {
      mkdirSync(join(home, '.jive'));
      await new Promise<void>((resolve, reject) => {
        server.once('error', reject);
        server.listen(join(home, '.jive', 'jive-daemon.sock'), resolve);
      });
    }
    const layer = JevLive({ classifier: new OrganizationClassifier({ home, organization: 'acme' }), model: 'jev-latest' });
    const result = await Effect.runPromise(Effect.result(pipe(
      Effect.gen(function* () { return yield* (yield* Jev).ask({ state: { feedback_item: 'text' }, questions: QUESTIONS }); }),
      Effect.provide(layer),
    )));
    return { result, received };
  } finally {
    if (server !== undefined) await new Promise<void>((resolve) => server.close(() => resolve()));
    rmSync(home, { recursive: true, force: true });
  }
};

test.skipIf(process.platform === 'win32')('a classification comes back from the organization, asked as its connector action with no session', async () => {
  const { result, received } = await askThrough(() => proxied({ status: 'answered', connection: CONNECTION, result: CLASSIFIED }));
  expect(result._tag === 'Success' ? result.success : result.failure).toEqual({ answers: { kept: 0.9 }, model: 'jev-1.14.0', inputTokens: 12, outputTokens: 1 });
  expect(received).toHaveLength(1);
  expect(received[0]).toMatchObject({ _tag: 'ProxyOrganizationWorkerFunction', organization: 'acme', kind: 'action', path: 'connectors:on' });
  expect(JSON.parse(String(received[0]?.['argsJson']))).toEqual({
    provider: 'classifier', resource: 'classifier', action: 'classify', sessionToken: '',
    args: { id: 'jev-latest', state: { feedback_item: 'text' }, questions: { kept: { type: 'yesNo', instructions: 'Is the requirement still stated?' } } },
  });
});

test.skipIf(process.platform === 'win32').each<{
  readonly name: string;
  readonly respond: ((request: Record<string, unknown>) => FakeAnswer) | undefined;
  readonly fails: 'OutsideServiceUnavailable' | 'JevError';
  readonly says: string;
}>([
  {
    name: 'the organization refusing: no TypeSafe connection, or no classify grant',
    respond: () => proxied({ status: 'refused', reason: 'No classifier grant', connection: CONNECTION }),
    fails: 'OutsideServiceUnavailable', says: 'acme refused to classify: No classifier grant. It answers only once its TypeSafe connector is connected (`jive org acme connect typesafe`)',
  },
  {
    name: 'a machine signed out of Jive',
    respond: () => ({ response: { _tag: 'Refused', reason: 'this machine is not signed in to Jive' } }),
    fails: 'OutsideServiceUnavailable', says: "this machine is not signed in to Jive, so it can't ask acme's classifier: run `jive user login`",
  },
  {
    name: 'a jive-daemon of 0.49.0 or earlier, which carries no connector action',
    respond: () => ({ response: { _tag: 'Refused', reason: 'Worker proxy does not allow calling connectors:on.' } }),
    fails: 'OutsideServiceUnavailable', says: "jive-daemon is too old to ask acme's classifier: run `jive upgrade`",
  },
  {
    name: 'a jive-daemon older than the worker proxy, which cannot read the request',
    respond: () => ({ requestId: '', response: { _tag: 'Failed', message: 'the daemon could not read that request' } }),
    fails: 'OutsideServiceUnavailable', says: "jive-daemon is too old to ask acme's classifier: run `jive upgrade`",
  },
  {
    name: 'no jive-daemon running',
    respond: undefined,
    fails: 'OutsideServiceUnavailable', says: 'jive-daemon is not running on this computer: run `jive upgrade`',
  },
  {
    name: 'an organization jive-daemon cannot reach',
    respond: () => ({ response: { _tag: 'Refused', reason: 'could not reach https://acme.convex.cloud: RequestError' } }),
    fails: 'OutsideServiceUnavailable', says: "jive-daemon could not ask acme's classifier: could not reach https://acme.convex.cloud: RequestError",
  },
  {
    name: 'an answer that is not a connector action\'s result',
    respond: () => ({ response: { _tag: 'ProxiedWorkerFunction', status: 200, bodyJson: '{"status":"success","value":{"label":"x"}}' } }),
    fails: 'JevError', says: "jive-daemon passed on an answer from acme that is not a connector action's result",
  },
  {
    name: 'a connector answer that is no classification',
    respond: () => proxied({ status: 'answered', connection: CONNECTION, result: { label: 'x' } }),
    fails: 'JevError', says: 'the classifier returned an invalid reply',
  },
])('$name fails as $fails, saying what to do', async ({ respond, fails, says }) => {
  const { result } = await askThrough(respond);
  const failure = result._tag === 'Failure' ? result.failure : undefined;
  expect(failure).toMatchObject({ _tag: fails, reason: expect.stringContaining(says) });
  expect(JSON.stringify(failure)).not.toContain('typesafe-api-key');
  expect(JSON.stringify(failure)).not.toContain('TYPESAFE_API_KEY');
});
