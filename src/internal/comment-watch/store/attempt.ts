import { Effect, Option } from 'effect';
import { databaseFailure } from '../../database';
import { Refused } from '../source/interface';
import { WatchStoreError } from './interface';

/** Says what the store could not do, before why. An image's refusal goes to the agent that handed it over, in its plain words. */
export const attempt = <A, E, R>(what: string, work: Effect.Effect<A, E, R>): Effect.Effect<A, WatchStoreError, R> => Effect.mapError(work, (error) => {
  if (error instanceof Refused) return new WatchStoreError({ reason: error.plain, imageRefusal: Option.some(error.plain) });
  return new WatchStoreError({ reason: `could not ${what}: ${error instanceof WatchStoreError ? error.reason : databaseFailure(error)}`, imageRefusal: Option.none() });
});

/** Reads or writes a file, such as held words, and fails with what the file system said. */
export const onDisk = <A>(work: () => A): Effect.Effect<A, unknown> => Effect.try({ try: work, catch: (cause) => cause });
