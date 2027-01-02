import { Effect, Option, Result } from 'effect';
import type { MissingPermission } from '../protocol';
import type { SourceFailure } from './interface';

/** Makes a change its service may forbid this account: none once it is made, and the permission it needs where the service forbids it (403). */
export function* missingWhereForbidden(change: () => Effect.fn.Return<unknown, SourceFailure>, missing: MissingPermission): Effect.fn.Return<Option.Option<MissingPermission>, SourceFailure> {
  const made = yield* Effect.result(Effect.gen(change));
  if (Result.isSuccess(made)) return Option.none();
  if (made.failure._tag === 'Refused' && Option.contains(made.failure.status, 403)) return Option.some(missing);
  return yield* Effect.fail(made.failure);
}
