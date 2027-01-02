import { expect, test } from 'bun:test';
import { Array as EffectArray, Effect, Option, Result, Schema } from 'effect';
import { FakeService, FakeSignIn } from './fakes/fake-fetch.test';
import { failureOf, HttpApi, limitWaitSeconds, limitWaitSecondsOption } from './http-api';

const ORIGIN = 'https://api.example.invalid';
const Body = Schema.Struct({ ok: Schema.Boolean });
const setUp = () => {
  const service = new FakeService(ORIGIN, async () => Response.json({ ok: true }));
  const signIn = new FakeSignIn();
  return { service, signIn, api: new HttpApi({ service: 'a service', origin: ORIGIN, scheme: 'Bearer', headers: {}, client: service.client(), signIn }) };
};
const failureOfCall = (api: HttpApi, url = `${ORIGIN}/x`) => Result.match(Effect.runSync(Effect.result(Effect.gen(() => api.get(url, Body)))), { onFailure: (e) => e._tag, onSuccess: () => 'succeeded' });
const get = (api: HttpApi, url = `${ORIGIN}/x`) => Effect.runPromise(Effect.result(Effect.gen(() => api.get(url, Body))));

test.each([
  { name: 'an expired sign-in', status: 401, headers: {}, text: 'Invalid Credentials', is: 'SignInExpired' },
  { name: "Google's limit, answered with 403", status: 403, headers: {}, text: '{"error":{"errors":[{"reason":"userRateLimitExceeded"}]}}', is: 'ServiceUnavailable' },
  { name: "GitHub's limit by its header", status: 403, headers: { 'x-ratelimit-remaining': '0' }, text: '', is: 'ServiceUnavailable' },
  { name: "GitHub's secondary limit", status: 403, headers: {}, text: 'You have exceeded a secondary rate limit', is: 'ServiceUnavailable' },
  { name: 'a limit answered with 429', status: 429, headers: {}, text: '', is: 'ServiceUnavailable' },
  { name: 'a fault of its own', status: 503, headers: {}, text: '', is: 'ServiceUnavailable' },
  { name: 'a 403 with calls left', status: 403, headers: { 'x-ratelimit-remaining': '4999' }, text: 'Resource not accessible', is: 'Refused' },
  { name: 'not there', status: 404, headers: {}, text: '', is: 'Refused' },
  { name: 'not valid', status: 422, headers: {}, text: '', is: 'Refused' },
])('$name is $is', ({ status, headers, text, is }) => {
  expect(failureOf({ service: 'a service', status, headers, text })._tag).toBe(is as never);
});

test('a token the service refuses is asked for again, once', async () => {
  const { service, signIn, api } = setUp();
  service.tokens.clear();
  service.tokens.add('token-2');
  signIn.newest = 'token-2';
  expect(Result.isSuccess(await get(api))).toBe(true);
  expect(signIn.asked).toBe(2);
  service.tokens.clear();
  const expired = await get(api);
  expect(Result.isFailure(expired) && expired.failure._tag).toBe('SignInExpired');
  expect(service.requests.length).toBe(4);
});

test('the token is never sent to another origin', async () => {
  const { service, api } = setUp();
  expect(failureOfCall(api, 'https://elsewhere.example.invalid/x')).toBe('Refused');
  expect(service.requests.length).toBe(0);
});

test('an answer of another shape, or no answer, is a service that cannot now', async () => {
  const { service, api } = setUp();
  service.faults.push({ on: () => true, does: { answer: () => Response.json({ ok: 'yes' }) } }, { on: () => true, does: { answer: () => new Response('<html>') } }, { on: () => true, does: 'unreachable' });
  for (let i = 0; i < 3; i++) { const got = await get(api); expect(Result.isFailure(got) && got.failure._tag).toBe('ServiceUnavailable'); }
});

test('a limit reached whose answer says to wait a moment is waited out and asked again; a longer wait fails at once', async () => {
  const { service, api } = setUp();
  const limited = (seconds: string) => ({ on: () => true, does: { answer: () => Response.json({ retry_after: 0.01 }, { status: 429, headers: { 'retry-after': seconds } }) } });
  service.faults.push(limited('0.01'), limited('0.01'));
  expect(Result.isSuccess(await get(api))).toBe(true);
  expect(service.requests.length).toBe(3);
  service.faults.push(limited('3600'));
  const long = await get(api);
  expect(Result.isFailure(long) && long.failure._tag).toBe('ServiceUnavailable');
  expect(service.requests.length).toBe(4);
  service.faults.push(limited('0'), limited('0'), limited('0'), limited('0'));
  const often = await get(api);
  expect(Result.isFailure(often) && often.failure._tag).toBe('ServiceUnavailable');
});

test.each([
  { name: 'seconds', status: 429, headers: { 'retry-after': '2' }, wait: Option.some(2) },
  { name: 'a fraction', status: 429, headers: { 'retry-after': '0.5' }, wait: Option.some(0.5) },
  { name: 'longer than is waited', status: 429, headers: { 'retry-after': '31' }, wait: Option.none<number>() },
  { name: 'a date', status: 429, headers: { 'retry-after': 'Wed, 21 Oct 2026 07:28:00 GMT' }, wait: Option.none<number>() },
  { name: 'no header', status: 429, headers: {}, wait: Option.none<number>() },
  { name: 'no limit', status: 503, headers: { 'retry-after': '2' }, wait: Option.none<number>() },
])('the wait a 429 names: $name', ({ status, headers, wait }) => {
  expect(Option.fromUndefinedOr(limitWaitSeconds({ status, headers }))).toEqual(wait);
  expect(limitWaitSecondsOption({ status, headers })).toEqual(wait);
});

test('HttpApi caches ETag responses for 304, reports limitedUntil on 429, and retries refusesTokenWith when token changes', async () => {
  const limited: Array<{ readonly url: string; readonly until: number }> = [];
  const service = new FakeService(
    ORIGIN,
    async (req) => {
      if (req.headers.get('if-none-match') === '"v1"') return new Response(Option.getOrNull(Option.none()), { status: 304 });
      return Response.json({ ok: true }, { headers: { etag: '"v1"' } });
    },
    { refused: () => Response.json({ error: 'forbidden' }, { status: 403 }) },
  );
  const signIn = new FakeSignIn();
  const api = new HttpApi({
    service: 'a service',
    origin: ORIGIN,
    scheme: 'Bearer',
    headers: {},
    client: service.client(),
    signIn,
    refusesTokenWith: [403],
    limitedUntil: (entry) => limited.push(entry),
  });

  const first = await get(api);
  const cached = await get(api);
  expect(Result.isSuccess(first) && first.success.body.ok).toBe(true);
  expect(Result.isSuccess(cached) && cached.success.body.ok).toBe(true);
  expect(Option.getOrThrow(EffectArray.get(service.requests, 1)).headers.get('if-none-match')).toBe('"v1"');

  service.tokens.clear();
  service.tokens.add('token-2');
  signIn.newest = 'token-2';
  const refreshed = await get(api, `${ORIGIN}/other`);
  expect(Result.isSuccess(refreshed)).toBe(true);
  expect(signIn.asked).toBe(4);

  service.faults.push({ on: () => true, does: { answer: () => new Response('slow down', { status: 429, headers: { 'retry-after': '120' } }) } });
  const rateLimited = await get(api, `${ORIGIN}/limited`);
  expect(Result.isFailure(rateLimited) && rateLimited.failure._tag).toBe('ServiceUnavailable');
  expect(limited).toHaveLength(1);
  expect(Option.getOrThrow(EffectArray.head(limited)).url).toBe(`${ORIGIN}/limited`);
});
