/**
 * CONFLUENCE AS THE SIGNED-IN PERSON SEES IT, through their session: REST v2 to read pages and comments and to write on a
 * published page, and Atlassian's GraphQL gateway for reactions and for writing on a draft, which REST v2 can't see (it answers
 * 404 for a draft's comments). Every answer that is not one is mapped to why (`SourceFailure`).
 */
import { Array as EffectArray, Effect, Option, Schema } from 'effect';
import { failureOf } from '../http-api';
import { Refused, ServiceUnavailable, SignInExpired, type SourceFailure } from '../interface';
import type { ISiteSession, SiteRequest } from './session';

export const SERVICE = 'Confluence';
const UNKNOWN_SHAPE = `${SERVICE} answered in a way this version doesn't know`;
const noneNumber = Option.getOrNull(Option.none<number>());

const GraphQLError = Schema.Struct({
  message: Schema.String,
  extensions: Schema.optionalKey(Schema.Struct({ statusCode: Schema.optionalKey(Schema.Finite) })),
});
type GraphQLError = typeof GraphQLError.Type;

const EMPTY_ERRORS: ReadonlyArray<GraphQLError> = [];

const statusCodeOf = (error: GraphQLError): Option.Option<number> =>
  Option.flatMap(Option.fromUndefinedOr(error.extensions), (extensions) => Option.fromUndefinedOr(extensions.statusCode));

const GraphQL = Schema.Struct({
  data: Schema.optionalKey(Schema.NullOr(Schema.Unknown)),
  errors: Schema.optionalKey(Schema.Array(GraphQLError)),
});

export class ConfluenceApi {
  constructor(private readonly input: { readonly session: ISiteSession; readonly site: string }) {}

  /** The answer to a GET, decoded; none where the site answers 404. */
  *find<A>(path: string, schema: Schema.Codec<A, unknown>): Effect.fn.Return<Option.Option<A>, SourceFailure> {
    const response = yield* this.input.session.request({ method: 'GET', path, maybeBody: Option.none() });
    if (response.status === 404) return Option.none();
    return Option.some(yield* this.decoded({ request: { method: 'GET', path, maybeBody: Option.none() }, response, schema }));
  }

  *get<A>(path: string, schema: Schema.Codec<A, unknown>): Effect.fn.Return<A, SourceFailure> {
    return yield* this.send({ method: 'GET', path, maybeBody: Option.none() }, schema);
  }

  *send<A>(request: SiteRequest, schema: Schema.Codec<A, unknown>): Effect.fn.Return<A, SourceFailure> {
    const response = yield* this.input.session.request(request);
    return yield* this.decoded({ request, response, schema });
  }

  /**
   * Asks the GraphQL gateway. It answers 200 with errors where it refuses: a refusal it reports with a server fault is one it
   * may try again, any other is final, and a mutation it refused made nothing.
   */
  *graphql<A>(input: { readonly query: string; readonly variables: object; readonly data: Schema.Codec<A, unknown> }): Effect.fn.Return<A, SourceFailure> {
    const body = yield* this.send({ method: 'POST', path: '/gateway/api/graphql', maybeBody: Option.some({ query: input.query, variables: input.variables }) }, GraphQL);
    const errors = Option.getOrElse(Option.fromUndefinedOr(body.errors), () => EMPTY_ERRORS);
    if (errors.length > 0) {
      const reason = errors.map((e) => e.message).join('; ').slice(0, 300);
      if (errors.some((e) => Option.exists(statusCodeOf(e), (statusCode) => statusCode >= 500))) {
        return yield* Effect.fail(new ServiceUnavailable({ service: SERVICE, reason, plain: `${SERVICE} is at fault` }));
      }
      if (errors.some((e) => Option.contains(statusCodeOf(e), 401))) {
        return yield* Effect.fail(this.signedOut(reason));
      }
      return yield* Effect.fail(new Refused({ service: SERVICE, reason, status: noneNumber, plain: `${SERVICE} refused` }));
    }
    return yield* Effect.mapError(Schema.decodeUnknownEffect(input.data)(body.data), (e) => this.unknownShape(e.message));
  }

  private *decoded<A>(input: { readonly request: SiteRequest; readonly response: { readonly status: number; readonly json: unknown; readonly text: string }; readonly schema: Schema.Codec<A, unknown> }): Effect.fn.Return<A, SourceFailure> {
    const { response } = input;
    if (response.status < 200 || response.status >= 300) {
      const requestPath = Option.getOrElse(EffectArray.head(input.request.path.split('?')), () => input.request.path);
      const failure = failureOf({ service: SERVICE, status: response.status, headers: {}, text: `${input.request.method} ${requestPath}: ${response.text}` });
      return yield* Effect.fail(failure._tag === 'SignInExpired' ? this.signedOut(failure.reason) : failure);
    }
    return yield* Effect.mapError(Schema.decodeUnknownEffect(input.schema)(response.json), (e) => this.unknownShape(e.message));
  }

  /** A session that ran out is renewed by signing in where it lives: in Chrome. */
  private signedOut(reason: string): SignInExpired {
    return new SignInExpired({ service: SERVICE, reason, plain: `${SERVICE} needs signing in again: sign in to ${this.input.site} in Google Chrome` });
  }

  private unknownShape(message: string): ServiceUnavailable {
    return new ServiceUnavailable({ service: SERVICE, reason: `an answer of a shape this version does not know: ${message.slice(0, 300)}`, plain: UNKNOWN_SHAPE });
  }
}
