/** GITHUB'S GRAPHQL API, as both of its sources ask it: what an answer cost, and which part of a query GitHub refused. */
import { Effect, Schema } from 'effect';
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
const GraphQL = Schema.Struct({
  data: Schema.optionalKey(Schema.NullOr(Schema.Unknown)),
  errors: Schema.optionalKey(Schema.Array(Schema.Struct({ message: Schema.String, type: Schema.optionalKey(Schema.String), path: Schema.optionalKey(Schema.NullOr(Schema.Array(Schema.Union([Schema.String, Schema.Finite])))) }))),
});

/** The points a listing has used, added to by each query it asks. */
export interface Spent { cost: number; remaining: number | null }
export const nothingSpent = (): Spent => ({ cost: 0, remaining: null });
export interface Asked { readonly data: Readonly<Record<string, unknown>>; readonly failed: ReadonlyMap<string, string>; readonly date: string | undefined }

export class GitHubGraphQL {
  constructor(private readonly api: HttpApi) {}

  /** Asks GraphQL. GitHub answers a part it refuses with none of it and an error naming it, beside the parts it gives. */
  *ask(query: string, variables: object, spent: Spent): Effect.fn.Return<Asked, SourceFailure> {
    const { body, headers } = yield* this.api.send({ method: 'POST', url: `${ORIGIN}/graphql`, body: { query, variables } }, GraphQL);
    const errors = body.errors ?? [];
    const why = errors.map((e) => e.message).join('; ');
    // A limit reached is answered with 200 and an error.
    if (errors.some((e) => e.type === 'RATE_LIMITED' || /rate limit/i.test(e.message)) || (errors.length > 0 && headers['x-ratelimit-remaining'] === '0')) {
      return yield* Effect.fail(new ServiceUnavailable({ service: SERVICE, reason: why, plain: `${SERVICE}'s limit on requests is reached` }));
    }
    const isMutation = query.startsWith('mutation');
    const named = errors.filter((e) => e.path !== undefined && e.path !== null && e.path.length > 0);
    if (isMutation && errors.length > 0) return yield* Effect.fail(new Refused({ service: SERVICE, reason: why, status: errors.some((e) => e.type === 'FORBIDDEN') ? 403 : null, plain: `${SERVICE} refused` }));
    if (typeof body.data !== 'object' || body.data === null || named.length < errors.length) return yield* Effect.fail(new ServiceUnavailable({ service: SERVICE, reason: why === '' ? 'no data' : why, plain: UNKNOWN_SHAPE }));
    const data = body.data as Readonly<Record<string, unknown>>;
    if (!isMutation) {
      const { rateLimit } = yield* this.part(Answered, data);
      spent.cost += rateLimit.cost;
      spent.remaining = rateLimit.remaining;
    }
    const plain = (type: string | undefined) => (type === 'NOT_FOUND' ? NOT_THERE : type === 'FORBIDDEN' ? "the signed-in account isn't allowed to" : `${SERVICE} refused`);
    return { data, failed: new Map(named.map((e) => [String(e.path![0]), plain(e.type)])), date: headers['date'] };
  }

  part<A>(schema: Schema.Codec<A, unknown>, value: unknown): Effect.Effect<A, SourceFailure> {
    return Effect.mapError(Schema.decodeUnknownEffect(schema)(value), (e) => new ServiceUnavailable({ service: SERVICE, reason: `an answer of a shape this version does not know: ${e.message.slice(0, 300)}`, plain: UNKNOWN_SHAPE }));
  }
}
