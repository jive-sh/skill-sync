/**
 * Non-interactive-as-possible GitHub sign-in:
 *   1. GITHUB_TOKEN env var, if set
 *   2. the token cached in `.github-token` (gitignored), if GitHub still accepts it
 *   3. otherwise the OAuth device flow: opens the browser with the code already on the
 *      clipboard, waits for approval, then caches the token for next time.
 */
import { Config, Data, Duration, Effect, FileSystem, Option, Redacted, Schema } from "effect"
import { HttpClient, HttpClientRequest, HttpClientResponse } from "effect/http"
import { ChildProcess, ChildProcessSpawner } from "effect/process"
import { ToolFolder } from "./tool-folder.ts"

/** GitHub CLI's public OAuth app — device flow needs no client secret. Override with GITHUB_OAUTH_CLIENT_ID. */
const DEFAULT_CLIENT_ID = "178c6fc778ccc68e1d6a"
const SCOPES = "repo read:org"

/** Gitignored cache of the OAuth token, at the root of the tool folder. */
const TOKEN_FILE = ".github-token"

export class AuthError extends Data.TaggedError("AuthError")<{ readonly message: string }> {}

const DeviceCode = Schema.Struct({
  device_code: Schema.String,
  user_code: Schema.String,
  verification_uri: Schema.String,
  expires_in: Schema.Number,
  interval: Schema.Number
})

const TokenResponse = Schema.Struct({
  access_token: Schema.optional(Schema.String),
  error: Schema.optional(Schema.String),
  error_description: Schema.optional(Schema.String),
  interval: Schema.optional(Schema.Number)
})

const postJson = <A>(schema: Schema.Decoder<A>, url: string, body: Record<string, string>) =>
  Effect.gen(function*() {
    const client = yield* HttpClient.HttpClient
    const response = yield* client.execute(
      HttpClientRequest.post(url).pipe(
        HttpClientRequest.acceptJson,
        HttpClientRequest.bodyJsonUnsafe(body)
      )
    )
    const decoded = yield* HttpClientResponse.schemaJson(Schema.Struct({ body: schema }))(response)
    return decoded.body
  }).pipe(Effect.mapError((e) => new AuthError({ message: `GitHub OAuth request failed: ${e.message}` })))

const run = (command: string, args: ReadonlyArray<string>) =>
  Effect.gen(function*() {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
    yield* spawner.string(ChildProcess.make(command, args))
  }).pipe(Effect.ignore)

const deviceFlow = Effect.gen(function*() {
  const clientId = yield* Config.String("GITHUB_OAUTH_CLIENT_ID").pipe(Config.withDefault(DEFAULT_CLIENT_ID))
  const code = yield* postJson(DeviceCode, "https://github.com/login/device/code", { client_id: clientId, scope: SCOPES })

  yield* Effect.log(
    `Signing in to GitHub: approve code ${code.user_code} at ${code.verification_uri} (opened in your browser, code copied to clipboard)`
  )
  yield* run("sh", ["-c", "printf %s \"$1\" | pbcopy", "sh", code.user_code])
  yield* run("open", [code.verification_uri])

  const deadline = Date.now() + code.expires_in * 1000
  let interval = code.interval
  while (Date.now() < deadline) {
    yield* Effect.sleep(Duration.seconds(interval))
    const res = yield* postJson(TokenResponse, "https://github.com/login/oauth/access_token", {
      client_id: clientId,
      device_code: code.device_code,
      grant_type: "urn:ietf:params:oauth:grant-type:device_code"
    })
    if (res.access_token) return Redacted.make(res.access_token)
    switch (res.error) {
      case "authorization_pending":
        continue
      case "slow_down":
        interval = res.interval ?? interval + 5
        continue
      default:
        return yield* new AuthError({ message: `GitHub sign-in failed: ${res.error_description ?? res.error}` })
    }
  }
  return yield* new AuthError({ message: "GitHub sign-in timed out waiting for approval" })
})

/**
 * Returns a token GitHub accepts, plus the result of `validate` for it. When `isUnauthorized`
 * matches a validation failure for the cached token, a fresh sign-in is started instead.
 */
export const authenticate = <A, E, R>(
  validate: (token: Redacted.Redacted<string>) => Effect.Effect<A, E, R>,
  isUnauthorized: (error: E) => boolean
) =>
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    const tokenFile = (yield* ToolFolder).file(TOKEN_FILE)

    const envToken = yield* Config.option(Config.Redacted("GITHUB_TOKEN"))
    if (Option.isSome(envToken)) {
      return { token: envToken.value, result: yield* validate(envToken.value) }
    }

    const cached = yield* fs.readFileString(tokenFile).pipe(
      Effect.map((s) => s.trim()),
      Effect.option
    )
    if (Option.isSome(cached) && cached.value.length > 0) {
      const token = Redacted.make(cached.value)
      const result = yield* validate(token).pipe(
        Effect.map(Option.some),
        Effect.catchIf(isUnauthorized, () =>
          Effect.logWarning("Cached GitHub token was rejected; signing in again").pipe(Effect.as(Option.none())))
      )
      if (Option.isSome(result)) return { token, result: result.value }
    }

    const token = yield* deviceFlow
    yield* fs.writeFileString(tokenFile, Redacted.value(token), { mode: 0o600 })
    return { token, result: yield* validate(token) }
  })
