/** A PULL REQUEST'S REVIEW THREADS, the one kind of discussion GitHub can resolve, as both of its sources read and settle them. */
import { Array as EffectArray, Effect, Option, Schema } from 'effect';
import { missingWhereForbidden } from './forbidden';
import { nothingSpent, RATE_LIMIT, SERVICE, type GitHubGraphQL, type Spent } from './github-graphql';
import { ServiceUnavailable, type Settled, type SourceFailure } from './interface';

/** GraphQL's big integers come as text, and as numbers where they fit: the REST ids the reply and edit endpoints take. */
export const RestId = Schema.Union([Schema.String, Schema.Finite]);
export const After = Schema.Struct({ hasNextPage: Schema.Boolean, endCursor: Schema.NullOr(Schema.String) });

/** A page of a pull request's review threads: which one a line comment starts, and whether it is resolved. */
export const ReviewThreadPage = Schema.Struct({
  pageInfo: After,
  nodes: Schema.Array(Schema.Struct({ id: Schema.String, isResolved: Schema.Boolean, comments: Schema.Struct({ nodes: Schema.Array(Schema.Struct({ fullDatabaseId: RestId })) }) })),
});
export type ReviewThreadPage = typeof ReviewThreadPage.Type;
export type ReviewThread = ReviewThreadPage['nodes'][number];
export const REVIEW_THREADS_PAGE = '{ pageInfo { hasNextPage endCursor } nodes { id isResolved comments(first: 1) { nodes { fullDatabaseId } } } }';

const ReviewThreads = Schema.NullOr(Schema.Struct({ pullRequest: Schema.NullOr(Schema.Struct({ reviewThreads: ReviewThreadPage })) }));
const REVIEW_THREADS = `query ReviewThreads($owner: String!, $name: String!, $number: Int!, $after: String) { ${RATE_LIMIT} found: repository(owner: $owner, name: $name) {
  pullRequest(number: $number) { reviewThreads(first: 100, after: $after) ${REVIEW_THREADS_PAGE} }
} }`;
const Resolved = Schema.Struct({ resolveReviewThread: Schema.NullOr(Schema.Struct({ thread: Schema.NullOr(Schema.Struct({ id: Schema.String, isResolved: Schema.Boolean })) })) });
const RESOLVE_THREAD = 'mutation ResolveThread($id: ID!) { resolveReviewThread(input: { threadId: $id }) { thread { id isResolved } } }';

/** A pull request, by its repository's `owner/name` and its number. */
interface Pull { readonly graph: GitHubGraphQL; readonly repository: string; readonly pull: number }

/** Every review thread after a page's cursor, or from the first. None where GitHub no longer has the pull request. */
export function* reviewThreadsAfter(input: Pull & { readonly after: string | null; readonly spent: Spent }): Effect.fn.Return<ReadonlyArray<ReviewThread>, SourceFailure> {
  const { graph, repository, pull, spent } = input;
  const parts = repository.split('/');
  const owner = Option.getOrElse(EffectArray.get(parts, 0), () => '');
  const name = Option.getOrElse(EffectArray.get(parts, 1), () => '');
  const threads: ReviewThread[] = [];
  for (let maybeAfter = Option.fromNullOr(input.after); ;) {
    const { data } = yield* graph.ask(REVIEW_THREADS, { owner, name, number: pull, after: Option.getOrNull(maybeAfter) }, spent);
    const found: typeof ReviewThreads.Type = yield* graph.part(ReviewThreads, Option.getOrNull(Option.fromUndefinedOr(data['found'])));
    const maybePage = Option.fromNullOr(found).pipe(
      Option.flatMap((repo) => Option.fromNullOr(repo.pullRequest)),
      Option.map((pr) => pr.reviewThreads),
    );
    if (Option.isNone(maybePage)) return threads;
    const page = maybePage.value;
    threads.push(...page.nodes);
    const maybeNext = page.pageInfo.hasNextPage ? Option.fromNullOr(page.pageInfo.endCursor) : Option.none<string>();
    if (Option.isNone(maybeNext)) return threads;
    maybeAfter = maybeNext;
  }
}

/** The thread a line comment starts, by the comment's REST id. Pure. */
export const threadStartedBy = (input: { readonly threads: ReadonlyArray<ReviewThread>; readonly comment: string }): Option.Option<ReviewThread> =>
  EffectArray.findFirst(input.threads, (t) => t.comments.nodes.some((c) => String(c.fullDatabaseId) === input.comment));

/** A review thread by its first comment's REST id, as GitHub has it now; none where it is no longer on the pull request. */
export function* reviewThread(input: Pull & { readonly comment: string }): Effect.fn.Return<Option.Option<ReviewThread>, SourceFailure> {
  return threadStartedBy({ threads: yield* reviewThreadsAfter({ ...input, after: Option.getOrNull(Option.none<string>()), spent: nothingSpent() }), comment: input.comment });
}

/** Resolves a review thread and leaves its pull request open. Read again first: one resolved or gone already is left as it is. */
export function* settleReviewThread(input: Pull & { readonly comment: string }): Effect.fn.Return<Settled, SourceFailure> {
  const { graph, repository } = input;
  const maybeThread = yield* reviewThread(input);
  if (Option.isNone(maybeThread)) return { settled: 'the review thread is gone already' };
  const { id, isResolved } = maybeThread.value;
  if (isResolved) return { settled: 'the review thread was resolved already' };
  const maybeMissing = yield* missingWhereForbidden(function* () {
    const resolved = yield* graph.part(Resolved, (yield* graph.ask(RESOLVE_THREAD, { id }, nothingSpent())).data);
    const confirmed = Option.fromNullOr(resolved.resolveReviewThread).pipe(
      Option.flatMap((result) => Option.fromNullOr(result.thread)),
      Option.exists((thread) => thread.isResolved),
    );
    if (!confirmed) return yield* Effect.fail(new ServiceUnavailable({ service: SERVICE, reason: 'the review thread was not confirmed resolved', plain: 'GitHub did not confirm the thread is resolved' }));
  }, {
    permission: `the Write role in ${repository} for the account posting this`,
    grant: `have an admin of the repository open https://github.com/${repository}/settings/access and give that account the Write role`,
  });
  return Option.isSome(maybeMissing) ? { missing: maybeMissing.value } : { settled: 'resolved the review thread' };
}
