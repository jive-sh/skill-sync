import { expect, test } from 'bun:test';
import { Effect } from 'effect';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { isJevBillingFailure, JEV_CREDITS_RESTORED_FILE, jevBilling } from './billing';
import { jevRefused } from './impl';
import { JevOutOfCredits, JEV_BILLING_URL, type IJev } from './interface';

test('only the TypeSafe out-of-credits response latches the billing cause', () => {
  expect(jevRefused({ status: 402, text: '{"detail":{"code":"billing_error","message":"Your organization has no available TypeSafe API credits"}}' }))
    .toMatchObject({ _tag: 'JevOutOfCredits', billingUrl: JEV_BILLING_URL });
  expect(jevRefused({ status: 402, text: 'Other billing error' })._tag).toBe('JevError');
  expect(jevRefused({ status: 401, text: 'Invalid API key' })._tag).toBe('JevError');
  expect(isJevBillingFailure('failed: JevError: reason=HTTP 402: Your organization has no available TypeSafe API credits')).toBe(true);
  expect(isJevBillingFailure('failed: JevError: reason=HTTP 429: rate limit')).toBe(false);
});

test('the billing stall survives a new client and an older recovery receipt', async () => {
  const local = fs.mkdtempSync(path.join(os.tmpdir(), 'jev-billing-'));
  let calls = 0;
  const client: IJev = { *ask() {
    calls++;
    return yield* new JevOutOfCredits({ reason: 'Your organization has no available TypeSafe API credits', billingUrl: JEV_BILLING_URL });
  } };
  const ask = (billing: ReturnType<typeof jevBilling>) => Effect.runPromise(Effect.flip(Effect.gen(() => billing.guard(client).ask({ state: {}, questions: {} }))));
  try {
    fs.writeFileSync(path.join(local, JEV_CREDITS_RESTORED_FILE), '2020-01-01T00:00:00Z');
    await ask(jevBilling(local));
    expect((await ask(jevBilling(local)))._tag).toBe('JevOutOfCredits');
    expect(calls).toBe(1);
    expect(jevBilling(local).current()?.billingUrl).toBe(JEV_BILLING_URL);
  } finally { fs.rmSync(local, { recursive: true, force: true }); }
});
