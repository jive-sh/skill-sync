import { Effect } from 'effect';
import fs from 'node:fs';
import path from 'node:path';
import { JEV_BILLING_URL, JevOutOfCredits, type IJev } from './interface';

export interface JevBillingStall {
  readonly kind: 'jev-out-of-credits';
  readonly at: string;
  readonly reason: string;
  readonly billingUrl: typeof JEV_BILLING_URL;
}

// Operator or billing integration writes the timestamp only after confirming credits were restored.
// TypeSafe exposes no documented free balance check. Authenticated model discovery cannot clear the stall.
export const JEV_CREDITS_RESTORED_FILE = 'jev-credits-restored';

/** Outcome notes written before the adapter typed this particular 402. */
export const isJevBillingFailure = (outcome: string): boolean =>
  outcome.startsWith('failed: ') && (
    outcome.includes('JevOutOfCredits')
    || (outcome.includes('JevError:') && outcome.includes('HTTP 402') && outcome.includes('no available TypeSafe API credits'))
  );

export const jevBilling = (local: string) => {
  const alertFile = path.join(local, 'jev-billing-stall.json');
  const restoredFile = path.join(local, JEV_CREDITS_RESTORED_FILE);
  const read = (file: string) => fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : undefined;
  const recovery = (): number | null => {
    const timestamp = Date.parse(read(restoredFile)?.trim() ?? '');
    return Number.isFinite(timestamp) && timestamp <= Date.now() ? timestamp : null;
  };
  const current = (): JevBillingStall | null => {
    const saved = read(alertFile);
    if (saved === undefined) return null;
    const stall = JSON.parse(saved) as JevBillingStall;
    const restored = recovery();
    return restored !== null && restored > Date.parse(stall.at) ? null : stall;
  };
  const guard = (client: IJev): IJev => ({
    *ask(input) {
      const active = current();
      if (active !== null) return yield* new JevOutOfCredits({ reason: active.reason, billingUrl: active.billingUrl });
      return yield* Effect.tapError(Effect.gen(() => client.ask(input)), cause => Effect.sync(() => {
        if (!(cause instanceof JevOutOfCredits) || current() !== null) return;
        const stall: JevBillingStall = {
          kind: 'jev-out-of-credits', at: new Date().toISOString(), reason: cause.reason, billingUrl: cause.billingUrl,
        };
        const staged = alertFile + '.' + crypto.randomUUID();
        try {
          fs.writeFileSync(staged, JSON.stringify(stall, null, 2) + '\n', { mode: 0o600 });
          fs.renameSync(staged, alertFile);
        } finally {
          fs.rmSync(staged, { force: true });
        }
        console.warn(`Skill refinement stall: ${stall.reason}. ${stall.billingUrl}`);
      }));
    },
  });
  return { guard, current, recovery };
};
