/**
 * WHAT IS ASKED OF GITHUB, AND WHAT IT COSTS. The account's 5,000 GraphQL points an hour are shared with every agent's `gh`,
 * so each poll asks only which watched pull requests are open and when each was last updated, the reactions on open plans and
 * on the posts a discussion is settled by, and whether each review thread is resolved: 1 point up to 100 of them. A pull
 * request's comments, about 16 points, are read only when its `updatedAt` changed. A reaction doesn't change it, which is why
 * those are read on their own.
 */
import { Array as EffectArray, Option, Schema } from 'effect';
import { RATE_LIMIT } from '../github-graphql';
import { After, RestId, REVIEW_THREADS_PAGE, ReviewThreadPage } from '../github-review-threads';
import type { RepositoryAuthor } from './settings';

const Author = Schema.NullOr(Schema.Struct({ login: Schema.String }));
export const Reactions = Schema.Struct({ nodes: Schema.Array(Schema.Struct({ id: Schema.String, content: Schema.String, createdAt: Schema.String, user: Author })) });
/** Which reactions the signed-in account has left, which is how its own 👀 is known to be there. */
const ReactionGroups = Schema.Array(Schema.Struct({ content: Schema.String, viewerHasReacted: Schema.Boolean }));
const Before = Schema.Struct({ hasPreviousPage: Schema.Boolean, startCursor: Schema.NullOr(Schema.String) });

export const IssueComment = Schema.Struct({ id: Schema.String, fullDatabaseId: RestId, url: Schema.String, body: Schema.String, createdAt: Schema.String, author: Author, reactions: Reactions, reactionGroups: Schema.NullOr(ReactionGroups) });
export type IssueComment = typeof IssueComment.Type;
export const ReviewComment = Schema.Struct({
  id: Schema.String, fullDatabaseId: RestId,
  /** The review thread's first comment, for a reply in it: GitHub takes replies to that one alone. */
  replyTo: Schema.NullOr(Schema.Struct({ fullDatabaseId: RestId })),
  url: Schema.String, body: Schema.String, createdAt: Schema.String, path: Schema.String, line: Schema.NullOr(Schema.Finite), originalLine: Schema.NullOr(Schema.Finite),
  author: Author, reactions: Reactions, reactionGroups: Schema.NullOr(ReactionGroups),
});
export type ReviewComment = typeof ReviewComment.Type;
export const Review = Schema.Struct({
  id: Schema.String, url: Schema.String, /** None while it is still being written. */
  body: Schema.String, createdAt: Schema.optionalKey(Schema.String), submittedAt: Schema.NullOr(Schema.String), author: Author, reactionGroups: Schema.NullOr(ReactionGroups),
  comments: Schema.Struct({ pageInfo: After, nodes: Schema.Array(ReviewComment) }),
});
export type Review = typeof Review.Type;
export const PullRequest = Schema.Struct({
  id: Schema.String, url: Schema.String, number: Schema.Finite, title: Schema.String, author: Author, repository: Schema.Struct({ nameWithOwner: Schema.String }),
  comments: Schema.Struct({ pageInfo: Before, nodes: Schema.Array(IssueComment) }),
  reviews: Schema.Struct({ pageInfo: Before, nodes: Schema.Array(Review) }),
  reviewThreads: ReviewThreadPage,
});
export type PullRequest = typeof PullRequest.Type;

const OpenPull = Schema.Struct({ id: Schema.String, url: Schema.String, number: Schema.Finite, title: Schema.String, updatedAt: Schema.String });
export type OpenPull = typeof OpenPull.Type;
export const Search = Schema.Struct({ pageInfo: After, nodes: Schema.Array(OpenPull) });

export const Viewer = Schema.Struct({ login: Schema.String });
export const Repository = Schema.NullOr(Schema.Struct({ nameWithOwner: Schema.String, url: Schema.String }));
export const Account = Schema.NullOr(Schema.Struct({ login: Schema.String, url: Schema.String }));
export const Plans = Schema.Array(Schema.NullOr(Schema.Struct({ id: Schema.optionalKey(Schema.String), reactions: Schema.optionalKey(Reactions), isResolved: Schema.optionalKey(Schema.Boolean) })));
export const Details = Schema.Array(Schema.NullOr(PullRequest));
export const MoreComments = Schema.NullOr(Schema.Struct({ comments: PullRequest.fields.comments }));
export const MoreReviews = Schema.NullOr(Schema.Struct({ reviews: PullRequest.fields.reviews }));
export const MoreReviewComments = Schema.NullOr(Schema.Struct({ comments: Review.fields.comments }));

const REACTIONS = 'reactions(last: 10) { nodes { id content createdAt user { login } } }';
const GROUPS = 'reactionGroups { content viewerHasReacted }';
const COMMENT = `id fullDatabaseId url body createdAt author { login } ${REACTIONS} ${GROUPS}`;
const REVIEW_COMMENT = `id fullDatabaseId replyTo { fullDatabaseId } url body createdAt path line originalLine author { login } ${REACTIONS} ${GROUPS}`;
const REVIEW = `id url body createdAt submittedAt author { login } ${GROUPS} comments(first: 50) { pageInfo { hasNextPage endCursor } nodes { ${REVIEW_COMMENT} } }`;
/** What every poll reads of the posts and review threads it is given by node id. */
const POLLED = `{ ... on IssueComment { id ${REACTIONS} } ... on PullRequestReviewComment { id ${REACTIONS} } ... on PullRequestReviewThread { id isResolved } }`;
const OPEN_PULL = '... on PullRequest { id url number title updatedAt }';

/** GitHub refuses a query that could give over 500,000 nodes: 25 pull requests, each of 30 reviews of 50 comments of 10 reactions and 100 review threads, stay under it. */
export const DETAILS_A_QUERY = 25;
/** Posts and review threads, and searches, a poll asks for at once: more than 100 would cost it another point. */
export const PLANS_A_QUERY = 50;

/** One poll over every repository and author watched, as one query. Pure. */
export const pollQuery = (input: { readonly repositories: ReadonlyArray<string>; readonly authors: ReadonlyArray<string>; readonly pairs: ReadonlyArray<RepositoryAuthor>; readonly plans: ReadonlyArray<string> }) => {
  const { repositories, authors, pairs, plans } = input;
  const declared = [
    ...repositories.flatMap((_, i) => [`$ro${i}: String!`, `$rn${i}: String!`]),
    ...authors.map((_, i) => `$u${i}: String!`),
    ...pairs.map((_, i) => `$q${i}: String!`),
    '$plans: [ID!]!',
  ];
  return {
    query: `query Poll(${declared.join(', ')}) {
      ${RATE_LIMIT}
      viewer { login }
      ${repositories.map((_, i) => `r${i}: repository(owner: $ro${i}, name: $rn${i}) { nameWithOwner url }`).join('\n')}
      ${authors.map((_, i) => `u${i}: user(login: $u${i}) { login url }`).join('\n')}
      ${pairs.map((_, i) => `s${i}: search(query: $q${i}, type: ISSUE, first: 50) { pageInfo { hasNextPage endCursor } nodes { ${OPEN_PULL} } }`).join('\n')}
      plans: nodes(ids: $plans) ${POLLED}
    }`,
    variables: {
      ...Object.fromEntries(repositories.flatMap((r, i) => {
        const parts = r.split('/');
        return [[`ro${i}`, Option.getOrElse(EffectArray.get(parts, 0), () => '')], [`rn${i}`, Option.getOrElse(EffectArray.get(parts, 1), () => '')]];
      })),
      ...Object.fromEntries(authors.map((a, i) => [`u${i}`, a])),
      ...Object.fromEntries(pairs.map((p, i) => [`q${i}`, searchOf(p)])),
      plans,
    },
  };
};

export const searchOf = (p: RepositoryAuthor): string => `is:pr is:open archived:false repo:${p.repository} author:${p.author}`;

/** Read only the candidate and its watch authority before requesting the review history. */
export const CANDIDATE = `query Candidate($owner: String!, $name: String!, $number: Int!, $id: ID!) {
  ${RATE_LIMIT}
  viewer { login }
  repository(owner: $owner, name: $name) { databaseId isArchived nameWithOwner pullRequest(number: $number) { id url state author { login } } }
  node(id: $id) {
    __typename
    ... on IssueComment { id fullDatabaseId url body createdAt ${GROUPS} }
    ... on PullRequestReviewComment { id fullDatabaseId url body createdAt state ${GROUPS} }
    ... on PullRequestReview { id url body createdAt submittedAt ${GROUPS} }
  }
}`;
export const Candidate = Schema.Struct({
  viewer: Viewer,
  repository: Schema.NullOr(Schema.Struct({ databaseId: Schema.Finite, nameWithOwner: Schema.String, isArchived: Schema.Boolean,
    pullRequest: Schema.NullOr(Schema.Struct({ id: Schema.String, url: Schema.String, state: Schema.String, author: Author })) })),
  node: Schema.NullOr(Schema.Struct({
    __typename: Schema.Literals(['IssueComment', 'PullRequestReviewComment', 'PullRequestReview']), id: Schema.String, url: Schema.String,
    body: Schema.String, state: Schema.optionalKey(Schema.String), fullDatabaseId: Schema.optionalKey(RestId), submittedAt: Schema.optionalKey(Schema.NullOr(Schema.String)),
    createdAt: Schema.optionalKey(Schema.String), reactionGroups: Schema.NullOr(ReactionGroups),
  })),
});

export const MORE_OPEN = `query MoreOpen($q: String!, $after: String!) { ${RATE_LIMIT} found: search(query: $q, type: ISSUE, first: 50, after: $after) { pageInfo { hasNextPage endCursor } nodes { ${OPEN_PULL} } } }`;
export const PLANS = `query Plans($plans: [ID!]!) { ${RATE_LIMIT} plans: nodes(ids: $plans) ${POLLED} }`;
export const DETAILS = `query Details($ids: [ID!]!) { ${RATE_LIMIT} found: nodes(ids: $ids) { ... on PullRequest {
  id url number title author { login } repository { nameWithOwner }
  comments(last: 30) { pageInfo { hasPreviousPage startCursor } nodes { ${COMMENT} } }
  reviews(last: 30) { pageInfo { hasPreviousPage startCursor } nodes { ${REVIEW} } }
  reviewThreads(first: 100) ${REVIEW_THREADS_PAGE}
} } }`;
export const MORE_COMMENTS = `query MoreComments($id: ID!, $before: String!) { ${RATE_LIMIT} found: node(id: $id) { ... on PullRequest { comments(last: 100, before: $before) { pageInfo { hasPreviousPage startCursor } nodes { ${COMMENT} } } } } }`;
export const MORE_REVIEWS = `query MoreReviews($id: ID!, $before: String!) { ${RATE_LIMIT} found: node(id: $id) { ... on PullRequest { reviews(last: 30, before: $before) { pageInfo { hasPreviousPage startCursor } nodes { ${REVIEW} } } } } }`;
export const MORE_REVIEW_COMMENTS = `query MoreReviewComments($id: ID!, $after: String!) { ${RATE_LIMIT} found: node(id: $id) { ... on PullRequestReview { comments(first: 100, after: $after) { pageInfo { hasNextPage endCursor } nodes { ${REVIEW_COMMENT} } } } } }`;
export const ADD_EYES = 'mutation AddEyes($id: ID!) { addReaction(input: { subjectId: $id, content: EYES }) { clientMutationId } }';
export const REMOVE_EYES = 'mutation RemoveEyes($id: ID!) { removeReaction(input: { subjectId: $id, content: EYES }) { clientMutationId } }';
