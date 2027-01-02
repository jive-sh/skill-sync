import { ErrorCode, OpenFeature, type Client } from '@openfeature/server-sdk';
import { Effect, Layer, Option, Result } from 'effect';
import { FeatureFlags, type IFeatureFlags, type IFlagRules } from './interface';
import { SqliteFlagProvider } from './provider';

/** What OpenFeature gives where a rule is simply off or not kept: the default, which is no fault. */
const QUIET = new Set<string>([ErrorCode.FLAG_NOT_FOUND]);

class OpenFeatureFlags implements IFeatureFlags {
  constructor(private readonly client: Client) {}

  *variant({ flag, subject, fallback }: { readonly flag: string; readonly subject: string; readonly fallback: string }): Effect.fn.Return<string> {
    // OpenFeature gives the default for every failure, with its error code, rather than rejecting.
    const evaluated = yield* Effect.result(Effect.tryPromise(() => this.client.getStringDetails(flag, fallback, { targetingKey: subject })));
    if (Result.isFailure(evaluated)) {
      yield* Effect.logWarning(`flag ${flag} could not be evaluated, so it gave ${fallback}: ${String(evaluated.failure.cause)}`);
      return fallback;
    }
    const details = evaluated.success;
    const maybeErrorCode = Option.filter(Option.fromUndefinedOr(details.errorCode), (code) => !QUIET.has(code));
    if (Option.isSome(maybeErrorCode)) {
      const errorSuffix = Option.match(Option.fromUndefinedOr(details.errorMessage), {
        onNone: () => '',
        onSome: (message) => ` (${message})`,
      });
      yield* Effect.logWarning(`flag ${flag} gave ${fallback}: ${maybeErrorCode.value}${errorSuffix}`);
    }
    return details.value;
  }
}

/**
 * OpenFeature on the flag rules `rules` keeps. The provider is bound to `domain` alone, so two watches in one process,
 * each with its own database, never read each other's rules.
 */
export const FeatureFlagsLive = (input: { readonly rules: IFlagRules; readonly domain: string }) => Layer.sync(FeatureFlags, () => {
  // The provider is ready at once: it has nothing to set up before its first evaluation.
  OpenFeature.setProvider(input.domain, new SqliteFlagProvider(input.rules));
  return new OpenFeatureFlags(OpenFeature.getClient(input.domain));
});
