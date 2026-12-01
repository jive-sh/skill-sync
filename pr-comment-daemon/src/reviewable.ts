/**
 * Asks Jev (TypeSafe's decision model) whether a PR is "reviewable": opened with the intention of
 * getting it reviewed, and in a state where a review makes sense right now.
 *
 * Results are cached in Convex (`jevAssessments`), keyed by PR URL + head commit SHA + a hash of the
 * title and description, so Jev only runs again when the PR's code or summary actually changes, and
 * restarts reuse earlier results.
 */
import { TypeSafeClient, TypeSafeDecisionModel } from "@effect/ai-typesafe"
import { Config, Effect, FileSystem, Option, Redacted, Schema } from "effect"
import { Decision } from "effect/ai"
import { RateLimiter } from "effect/persistence"
import { api } from "../convex/_generated/api.js"
import { Convex } from "./convex.ts"
import { ToolFolder } from "./tool-folder.ts"

/** Gitignored Jev API key, at the root of the tool folder. */
const JEV_TOKEN_FILE = "jev-token"

/** Diffs beyond this many characters are cut off before being sent to Jev. */
const MAX_DIFF_CHARS = 40_000

const PrForReview = Schema.Struct({
  title: Schema.String,
  description: Schema.String,
  isDraft: Schema.Boolean,
  filesChanged: Schema.Number,
  additions: Schema.Number,
  deletions: Schema.Number,
  diffTruncated: Schema.Boolean,
  diff: Schema.String
})
export type PrForReview = typeof PrForReview.Type

const Reviewability = Decision.make({
  input: PrForReview,
  decisions: {
    intendedForReview: Decision.probability({
      instructions:
        "Judging from the title, description and diff, was this pull request opened with the intention of having teammates review it and merge it, as opposed to an experiment, spike, scratch work, a personal backup, or a placeholder?",
      criteria: {
        true: "The author wants this reviewed and merged",
        false: "Exploratory, abandoned, a spike, or otherwise not meant for review"
      }
    }),
    readyForReview: Decision.probability({
      instructions:
        "Is this pull request in a state where reviewing it right now makes sense? Consider whether the change looks complete, whether the description explains it, and whether there are signs of unfinished work such as TODOs, commented-out code, debug logging, or a WIP / do-not-merge title.",
      criteria: {
        true: "Complete enough to review now",
        false: "Unfinished, broken, or missing context; reviewing now would be premature"
      }
    })
  }
})

export const Assessment = Schema.Struct({
  intendedForReview: Schema.Number,
  readyForReview: Schema.Number
})
export type Assessment = typeof Assessment.Type

/** Reviewable only when Jev thinks it's both meant for review and ready for it. */
export const isReviewable = (a: Assessment) => a.intendedForReview >= 0.5 && a.readyForReview >= 0.5


/** Cache key for one version of a PR: head commit + hash of title and description. */
export const versionKey = (headSha: string, title: string, body: string) =>
  `${headSha}:${new Bun.CryptoHasher("sha256").update(`${title}\n\n${body}`).digest("hex")}`

export const truncateDiff = (diff: string) =>
  diff.length > MAX_DIFF_CHARS
    ? { diff: diff.slice(0, MAX_DIFF_CHARS), diffTruncated: true }
    : { diff, diffTruncated: false }

/**
 * Builds the reviewability checker, or `None` if there's no Jev token
 * (TYPESAFE_API_KEY env var or the gitignored `jev-token` file).
 */
export const makeReviewability = Effect.gen(function*() {
  const fs = yield* FileSystem.FileSystem
  const jevTokenFile = (yield* ToolFolder).file(JEV_TOKEN_FILE)

  const envKey = yield* Config.option(Config.Redacted("TYPESAFE_API_KEY"))
  const fileKey = yield* fs.readFileString(jevTokenFile).pipe(
    Effect.map((s) => s.trim()),
    Effect.option,
    Effect.map(Option.filter((s) => s.length > 0)),
    Effect.map(Option.map(Redacted.make))
  )
  const apiKey = Option.orElse(envKey, () => fileKey)
  if (Option.isNone(apiKey)) {
    yield* Effect.logWarning(`No Jev token (TYPESAFE_API_KEY or ${jevTokenFile}); skipping reviewability checks`)
    return Option.none()
  }

  const model = yield* TypeSafeDecisionModel.make({ model: "jev-latest" }).pipe(
    Effect.provide(TypeSafeClient.layer({
      apiKey: apiKey.value,
      apiUrl: Option.getOrUndefined(yield* Config.option(Config.String("TYPESAFE_API_URL")))
    }))
  )

  const limited = (yield* RateLimiter.makeWithRateLimiter)({
    key: "jev",
    limit: 5,
    window: "1 second",
    algorithm: "token-bucket",
    onExceeded: "delay"
  })

  const convex = yield* Convex
  const cache = new Map<string, Assessment>(
    (yield* convex.query(api.jev.all, {})).map(({ key, intendedForReview, readyForReview }) => [
      key,
      { intendedForReview, readyForReview }
    ])
  )
  yield* Effect.log(`Jev cache: ${cache.size} assessed PR version(s) in Convex`)

  const save = (url: string, key: string, assessment: Assessment) => {
    const [headSha = "", summaryHash = ""] = key.split(":")
    return convex.mutation(api.jev.save, { key: `${url}@${key}`, url, headSha, summaryHash, ...assessment })
  }

  return Option.some({
    /** The cached assessment for this exact version of the PR, if any. */
    cached: (url: string, key: string) => Option.fromNullishOr(cache.get(`${url}@${key}`)),

    /** Runs Jev on one PR version and stores the result. */
    assess: (url: string, key: string, input: PrForReview) =>
      Effect.gen(function*() {
        const { answers } = yield* limited(model.decide(Reviewability, { input }))
        const assessment: Assessment = {
          intendedForReview: answers.intendedForReview.probability,
          readyForReview: answers.readyForReview.probability
        }
        yield* save(url, key, assessment)
        cache.set(`${url}@${key}`, assessment)
        return assessment
      })
  })
})
