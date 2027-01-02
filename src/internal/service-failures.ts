/** WHY A CALL TO AN OUTSIDE SERVICE GAVE NO ANSWER, the same for every client of one (`http-api.ts`). */
import { Data, type Option } from 'effect';

interface FailureFields {
  readonly service: string;
  /** What happened, for a record. */
  readonly reason: string;
  /** What happened, for the person who reads `skill-sync watching`. */
  readonly plain: string;
}

/** The signed-in account's access ran out, so nothing can be read or posted until it is signed in again. */
export class SignInExpired extends Data.TaggedError('SignInExpired')<FailureFields> {}
/** The service could not do it now and may later: no answer, a limit reached, a fault of its own. Whether a post landed is not known. */
export class ServiceUnavailable extends Data.TaggedError('ServiceUnavailable')<FailureFields> {}
/** The service answered and will not do it: not there, not allowed, not valid. Nothing was posted. */
export class Refused extends Data.TaggedError('Refused')<FailureFields & { readonly status: Option.Option<number> }> {}
export type SourceFailure = SignInExpired | ServiceUnavailable | Refused;
