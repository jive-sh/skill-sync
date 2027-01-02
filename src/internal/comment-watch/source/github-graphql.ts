/** GITHUB'S GRAPHQL API, as both of its sources ask it: what an answer cost, and which part of a query GitHub refused. */
import { Array as EffectArray, Effect, Option, Predicate, Schema } from 'effect';
import type { HttpApi } from './http-api';
import { Refused, ServiceUnavailable, type SourceFailure } from './interface';

export const ORIGIN = 'https://api.github.com';
export const SERVICE = 'GitHub';
export const UNKNOWN_SHAPE = `${SERVICE} answered in a way this version doesn't know`;
export const NOT_THERE = "not there, or the signed-in account can't see it";

/** Every query asks this, so that its cost is known. */
export const RATE_LIMIT = 'rateLimit { cost remaining }';
/** A query's answer: what it cost, and each alias's own part, decoded by whoever asked for it. */
const Answered = Schema.StructWithRest(Schema.Struct({ rateLimit: Schema.Struct({ cost: Schema.Finite, remaining: Schema.Finite }) }), [Schema.Record(Schema.String, Schema.Unknown)]);
const GraphQLError = Schema.Struct({
  message: Schema.String,
  type: Schema.optionalKey(Schema.String),
  path: Schema.optionalKey(Schema.NullOr(Schema.Array(Schema.Union([Schema.String, Schema.Finite])))),
});
type GraphQLError = typeof GraphQLError.Type;
const EMPTY_ERRORS: ReadonlyArray<GraphQLError> = [];
const GraphQL = Schema.Struct({
  data: Schema.optionalKey(Schema.NullOr(Schema.Unknown)),
  errors: Schema.optionalKey(Schema.Array(GraphQLError)),
});

/** The points a listing has used, added to by each query it asks. */
export interface Spent { cost: number; remaining: Option.Option<number> }
export const nothingSpent = (): Spent => ({ cost: 0, remaining: Option.none() });
export interface Asked { readonly data: Readonly<Record<string, unknown>>; readonly failed: ReadonlyMap<string, string>; readonly date: Option.Option<string> }

const plainError = (type: Option.Option<string>): string => Option.match(type, {
  onNone: () => `${SERVICE} refused`,
  onSome: (value) => (value === 'NOT_FOUND' ? NOT_THERE : value === 'FORBIDDEN' ? "the signed-in account isn't allowed to" : `${SERVICE} refused`),
});

export class GitHubGraphQL {
  constructor(private readonly api: HttpApi) {}

  /** Asks GraphQL. GitHub answers a part it refuses with none of it and an error naming it, beside the parts it gives. */
  *ask(query: string, variables: object, spent: Spent): Effect.fn.Return<Asked, SourceFailure> {
    const { body, headers } = yield* this.api.send({ method: 'POST', url: `${ORIGIN}/graphql`, body: { query, variables } }, GraphQL);
    const errors = Option.getOrElse(Option.fromUndefinedOr(body.errors), () => EMPTY_ERRORS);
    const why = errors.map((e) => e.message).join('; ');
    // A limit reached is answered with 200 and an error.
    if (errors.some((e) => e.type === 'RATE_LIMITED' || /rate limit/i.test(e.message)) || (errors.length > 0 && headers['x-ratelimit-remaining'] === '0')) {
      return yield* Effect.fail(new ServiceUnavailable({ service: SERVICE, reason: why, plain: `${SERVICE}'s limit on requests is reached` }));
    }
    const isMutation = query.startsWith('mutation');
    const named = errors.flatMap((error) => Option.toArray(
      Option.fromNullishOr(error.path).pipe(
        Option.flatMap(EffectArray.head),
        Option.map((segment) => [String(segment), plainError(Option.fromUndefinedOr(error.type))] as const),
      ),
    ));
    if (isMutation && errors.length > 0) {
      const status = errors.some((e) => e.type === 'FORBIDDEN') ? Option.some(403) : Option.none<number>();
      return yield* Effect.fail(new Refused({ service: SERVICE, reason: why, status: Option.getOrNull(status), plain: `${SERVICE} refused` }));
    }
    const maybeData = Option.fromNullishOr(body.data).pipe(Option.filter(Predicate.isObject));
    if (Option.isNone(maybeData) || named.length < errors.length) {
      return yield* Effect.fail(new ServiceUnavailable({ service: SERVICE, reason: why === '' ? 'no data' : why, plain: UNKNOWN_SHAPE }));
    }
    const data = maybeData.value as Readonly<Record<string, unknown>>;
    if (!isMutation) {
      const { rateLimit } = yield* this.part(Answered, data);
      spent.cost += rateLimit.cost;
      spent.remaining = Option.some(rateLimit.remaining);
    }
    return { data, failed: new Map(named), date: Option.fromUndefinedOr(headers['date']) };
  }

  part<A>(schema: Schema.Codec<A, unknown>, value: unknown): Effect.Effect<A, SourceFailure> {
    return Effect.mapError(Schema.decodeUnknownEffect(schema)(value), (e) => new ServiceUnavailable({ service: SERVICE, reason: `an answer of a shape this version does not know: ${e.message.slice(0, 300)}`, plain: UNKNOWN_SHAPE }));
  }
}
