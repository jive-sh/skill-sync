/**
 * When an item that failed on Jev or the generative model runs again: at the reset a usage limit states, an hour on for any
 * other such failure, and once per failure.
 */
import { expect, test } from 'bun:test';
import { Option } from 'effect';
import { describeFailure, isOutsideFailure } from '@jive-sh/workflow-platform';
import { jevRefused } from '../../jev/impl';
import { claudeFailure } from '../writer/impl';
import { RETRY_AFTER_SECONDS, retryAt, retryInput } from './retry';

const utc = (iso: string) => Date.parse(iso) / 1000;
const WEEKLY = "failed: WriterError: reason=claude failed: You've hit your weekly limit · resets 6am (UTC)";
const JEV = 'failed: JevError: reason=HTTP 400: {"detail":{"error_type":"api_usage_error","message":"Unknown model: jev-latest"}}';

test.each([
  { name: 'a weekly limit hit before its reset hour retries at that hour the same day', why: WEEKLY, at: '2026-11-25T02:30:05Z', retry: '2026-11-25T06:00:00Z' },
  { name: 'a weekly limit hit after its reset hour retries at that hour the next day', why: WEEKLY, at: '2026-11-25T21:00:00Z', retry: '2026-11-26T06:00:00Z' },
  { name: 'a limit stating its reset date and minutes retries then', why: "failed: WriterError: reason=claude failed: You've hit your 5-hour limit · resets Nov 27, 3:30pm (UTC)", at: '2026-11-25T21:00:00Z', retry: '2026-11-27T15:30:00Z' },
  { name: 'a limit stating no reset retries an hour on', why: 'failed: WriterError: reason=claude failed: rate limit reached', at: '2026-11-25T21:00:00Z', retry: '2026-11-25T22:00:00Z' },
  { name: 'a Jev failure retries an hour on', why: JEV, at: '2026-11-26T00:18:28Z', retry: '2026-11-26T01:18:28Z' },
])('$name', ({ why, at, retry }) => {
  expect(retryAt({ why, at: utc(at) })).toEqual(Option.some(utc(retry)));
});

test.each([
  { name: 'no winner', why: "after 2 drafts, no candidate wins: no candidate passes the item's own case" },
  { name: 'an install', why: 'installed in agentic-collaboration (23 to 24 words)' },
  { name: 'a failure of the workflow itself', why: 'failed: the draft was not the JSON asked for' },
])('$name gives no retry: the item waits for its inputs to change', ({ why }) => {
  expect(retryAt({ why, at: utc('2026-11-25T21:00:00Z') })).toEqual(Option.none());
});

test('the retry time joins the inputs once passed, stays through a retry that ends otherwise, and moves on a second failure', () => {
  const failed = { why: WEEKLY, at: utc('2026-11-25T02:30:05Z') };
  const reset = utc('2026-11-25T06:00:00Z');
  expect(retryInput({ outcomes: [failed], now: reset - 1 })).toEqual(Option.none());
  expect(retryInput({ outcomes: [failed], now: reset })).toEqual(Option.some(reset));
  // The retry ends with no winner: it recorded `reset` among its inputs, which therefore stand, and it waits.
  const noWinner = { why: 'after 2 drafts, no candidate wins: …', at: reset + 600 };
  expect(retryInput({ outcomes: [failed, noWinner], now: reset + 10 * 24 * 3600 })).toEqual(Option.some(reset));
  // The retry hits Jev down: it keeps `reset` until an hour on, then takes the new time.
  const jevDown = { why: JEV, at: reset + 600 };
  expect(retryInput({ outcomes: [failed, jevDown], now: reset + 600 + RETRY_AFTER_SECONDS - 1 })).toEqual(Option.some(reset));
  expect(retryInput({ outcomes: [failed, jevDown], now: reset + 600 + RETRY_AFTER_SECONDS })).toEqual(Option.some(reset + 600 + RETRY_AFTER_SECONDS));
});

test('an item that never failed on a service has no retry time', () => {
  expect(retryInput({ outcomes: [], now: utc('2026-11-26T00:00:00Z') })).toEqual(Option.none());
  expect(retryInput({ outcomes: [{ why: 'after 2 drafts, no candidate wins: …', at: utc('2026-11-25T00:00:00Z') }], now: utc('2026-11-26T00:00:00Z') })).toEqual(Option.none());
});

test('a failure the workflow platform counts as no try is retried as the error a step fails with words it', () => {
  const at = utc('2026-11-28T01:00:00Z');
  const limit = `failed: ${describeFailure(claudeFailure({ text: WEEKLY.replace(/^.*?You/, 'You'), reason: 'claude failed' }))}`;
  expect(isOutsideFailure(limit)).toBe(true);
  expect(retryAt({ why: limit, at })).toEqual(Option.some(utc('2026-11-28T06:00:00Z')));
  const jev = `failed: ${describeFailure(jevRefused({ status: 400, text: '{"detail":{"error_type":"api_usage_error","message":"Unknown model: jev-latest"}}' }))}`;
  expect(isOutsideFailure(jev)).toBe(true);
  expect(retryAt({ why: jev, at })).toEqual(Option.some(at + RETRY_AFTER_SECONDS));
  // A signed-out account is the account's, never the item's.
  const signedOut = `failed: ${describeFailure(claudeFailure({ text: 'Not logged in · Please run /login', reason: 'claude failed: Not logged in · Please run /login' }))}`;
  expect(isOutsideFailure(signedOut)).toBe(true);
  expect(retryAt({ why: signedOut, at })).toEqual(Option.some(at + RETRY_AFTER_SECONDS));
});

test('a failure of the call itself stays a try', () => {
  expect(claudeFailure({ text: 'the prompt is too long', reason: 'claude failed: the prompt is too long' })._tag).toBe('WriterError');
  expect(jevRefused({ status: 422, text: 'questions: too many' })._tag).toBe('JevError');
  // No credit left is Jev's account, never the item: no try.
  expect(jevRefused({ status: 402, text: '{"detail":{"error_type":"billing_error"}}' })._tag).toBe('OutsideServiceUnavailable');
  expect(jevRefused({ status: 503, text: '' })._tag).toBe('OutsideServiceUnavailable');
});
