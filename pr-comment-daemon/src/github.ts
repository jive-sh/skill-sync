/**
 * GitHub GraphQL and REST client shared by the open-PR poll and the PR comment watch.
 */
import { Config, Context, Data, Effect, Layer, Redacted, Schedule, Schema } from "effect"
import { RateLimiter } from "effect/persistence"
import { FetchHttpClient, HttpClient, HttpClientRequest, HttpClientResponse } from "effect/http"

export const ReviewState = Schema.Literals(["APPROVED", "CHANGES_REQUESTED", "COMMENTED", "DISMISSED", "PENDING"])

/**
 * What a GraphQL query cost, from GitHub's own count, out of the account's 5,000 points an hour (which every agent's
 * gh shares). Select it with RATE_LIMIT_FIELD.
 */
export const RateLimit = Schema.Struct({ cost: Schema.Number, remaining: Schema.Number })
export const RATE_LIMIT_FIELD = "rateLimit { cost remaining }"

/** Tries per GitHub request before giving up until the next poll. */
export const GITHUB_ATTEMPTS = 4

export class GitHubError extends Data.TaggedError("GitHubError")<{
  readonly message: string
  readonly unauthorized?: boolean
  /** Server-side or network failure worth retrying (502s, timeouts). */
  readonly retryable?: boolean
  /** Couldn't reach GitHub at all (no network / DNS), as opposed to GitHub returning an error. */
  readonly offline?: boolean
  readonly cause?: unknown
}> {}

const GraphQLResponse = Schema.Struct({
  data: Schema.optional(Schema.NullOr(Schema.Unknown)),
  errors: Schema.optional(Schema.Array(Schema.Struct({ message: Schema.String })))
})

export class GitHub extends Context.Service<GitHub, {
  readonly graphql: <A>(
    schema: Schema.Decoder<A>,
    query: string,
    variables?: Record<string, unknown>
  ) => Effect.Effect<A, GitHubError>
  /** Unified diff of a PR, e.g. `diff("octo-org/octo-repo", 123)`. */
  readonly diff: (repo: string, number: number) => Effect.Effect<string, GitHubError>
  /**
   * POSTs `body` as JSON to a REST path such as `repos/octo-org/octo-repo/issues/1/comments`. Never retried, since a
   * POST that failed after GitHub acted on it would act twice.
   */
  readonly restPost: <A>(request: {
    readonly schema: Schema.Decoder<A>
    readonly path: string
    readonly body: Record<string, unknown>
  }) => Effect.Effect<A, GitHubError>
}>()("GitHub") {
  static layer = (token: Redacted.Redacted<string>) =>
    Layer.effect(
      GitHub,
      Effect.gen(function*() {
        const endpoint = yield* Config.String("GITHUB_GRAPHQL_URL").pipe(
          Config.withDefault("https://api.github.com/graphql")
        )
        const restUrl = yield* Config.String("GITHUB_API_URL").pipe(Config.withDefault("https://api.github.com"))
        // Well under GitHub's secondary rate limits; excess requests wait rather than fail.
        const limited = (yield* RateLimiter.makeWithRateLimiter)({
          key: "github",
          limit: 5,
          window: "1 second",
          algorithm: "token-bucket",
          onExceeded: "delay"
        })
        const client = (yield* HttpClient.HttpClient).pipe(
          HttpClient.mapRequest(HttpClientRequest.bearerToken(Redacted.value(token))),
          HttpClient.mapRequest(HttpClientRequest.setHeader("user-agent", "pr-comment-daemon"))
        )

        const graphql = <A>(schema: Schema.Decoder<A>, query: string, variables: Record<string, unknown> = {}) =>
          Effect.gen(function*() {
            const response = yield* limited(client.execute(
              HttpClientRequest.post(endpoint).pipe(
                HttpClientRequest.bodyJsonUnsafe({ query, variables })
              )
            ))
            if (response.status === 401) {
              return yield* new GitHubError({ message: "GitHub rejected the token (401)", unauthorized: true })
            }
            if (response.status >= 500 || response.status === 429) {
              return yield* new GitHubError({ message: `GitHub returned ${response.status}`, retryable: true })
            }
            if (response.status >= 400) {
              const text = yield* response.text
              return yield* new GitHubError({ message: `GitHub returned ${response.status}: ${text.slice(0, 500)}` })
            }
            const body = yield* HttpClientResponse.schemaJson(Schema.Struct({ body: GraphQLResponse }))(response)
            const { data, errors } = body.body
            // GitHub returns partial data alongside errors (e.g. SSO-protected repos); only fail if nothing came back.
            if (data == null) {
              return yield* new GitHubError({
                message: `GraphQL error: ${errors?.map((e) => e.message).join("; ") ?? "no data returned"}`
              })
            }
            if (errors && errors.length > 0) {
              yield* Effect.logWarning(`GraphQL returned partial errors: ${errors.map((e) => e.message).join("; ")}`)
            }
            return yield* Schema.decodeUnknownEffect(schema)(data)
          }).pipe(
            Effect.mapError((cause) =>
              cause instanceof GitHubError
                ? cause
                : new GitHubError({
                  message: `GitHub request failed: ${cause.message}${
                    cause.cause instanceof Error ? ` (${cause.cause.message})` : ""
                  }`,
                  cause,
                  retryable: cause._tag === "HttpClientError" || cause._tag === "RateLimiterError",
                  offline: cause._tag === "HttpClientError" && cause.reason._tag === "TransportError"
                })
            ),
            Effect.retry({
              schedule: Schedule.exponential("2 seconds"),
              times: GITHUB_ATTEMPTS - 1,
              while: (e) => e.retryable === true
            })
          )

        const diff = (repo: string, number: number) =>
          limited(client.execute(
            HttpClientRequest.get(`${restUrl}/repos/${repo}/pulls/${number}`).pipe(
              HttpClientRequest.setHeader("accept", "application/vnd.github.diff")
            )
          )).pipe(
            Effect.flatMap(HttpClientResponse.filterStatusOk),
            Effect.flatMap((response) => response.text),
            Effect.mapError((cause) => new GitHubError({ message: `Fetching diff for ${repo}#${number} failed: ${cause.message}`, cause }))
          )

        const restPost = <A>({ schema, path, body }: { readonly schema: Schema.Decoder<A>; readonly path: string; readonly body: Record<string, unknown> }) =>
          limited(client.execute(HttpClientRequest.post(`${restUrl}/${path}`).pipe(HttpClientRequest.bodyJsonUnsafe(body)))).pipe(
            Effect.flatMap(HttpClientResponse.filterStatusOk),
            Effect.flatMap(HttpClientResponse.schemaJson(Schema.Struct({ body: schema }))),
            Effect.map((response) => response.body),
            Effect.mapError((cause) => new GitHubError({ message: `POST ${path} failed: ${cause.message}`, cause }))
          )

        return { graphql, diff, restPost }
      })
    ).pipe(Layer.provide(FetchHttpClient.layer))
}

