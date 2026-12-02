import { expect, test } from 'bun:test';
import { Effect, Result, Schema } from 'effect';
import { FakeService, FakeSignIn } from '../fakes/fake-fetch.test';
import { failureOf, HttpApi } from './http-api';

const ORIGIN = 'https://api.example.invalid';
const Body = Schema.Struct({ ok: Schema.Boolean });
const setUp = () => {
  const service = new FakeService(ORIGIN, async () => Response.json({ ok: true }));
  const signIn = new FakeSignIn();
  return { service, signIn, api: new HttpApi({ service: 'a service', origin: ORIGIN, headers: {}, client: service.client(), signIn }) };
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
