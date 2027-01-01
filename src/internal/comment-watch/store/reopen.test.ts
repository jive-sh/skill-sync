import { expect, test } from 'bun:test';
import { Effect } from 'effect';
import { emptyDatabase, openStore } from '../fakes/opened-store.test';
import type { IHeld } from '../held';

test('a second store on the same file reads what the first wrote', () => {
  const db = emptyDatabase();
  const held: IHeld = { has: () => false, write: () => {}, read: () => '', remove: () => {} };
  const first = openStore(db, held);
  Effect.runSync(Effect.gen(() => first.claimReceipt({ source: 's', thread: 'one', at: 1, windowMs: 60_000 })));
  const claimedAgain = Effect.runSync(Effect.gen(() => openStore(db, held).claimReceipt({ source: 's', thread: 'one', at: 2, windowMs: 60_000 })));
  expect(claimedAgain).toBe(false);
});
