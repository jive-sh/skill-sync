/** GITHUB PULL REQUESTS IN THE SETTINGS: the open pull requests these authors wrote in these repositories. */
import { Schema } from 'effect';
import type { SourceSettings } from '../../settings';

const Repository = Schema.String.check(Schema.isPattern(/^[\w.-]+\/[\w.-]+$/));
const Author = Schema.String.check(Schema.isPattern(/^[A-Za-z0-9-]+$/));

/** The open pull requests these authors wrote in these repositories (`owner/name`), read and answered as `gh` is signed in. */
export const GitHubPullRequestsSettings = Schema.Struct({
  kind: Schema.Literal('github-pull-requests'),
  repositories: Schema.NonEmptyArray(Repository),
  authors: Schema.NonEmptyArray(Author),
});
export type GitHubPullRequestsSettings = typeof GitHubPullRequestsSettings.Type;

export const GitHubPullRequestsWatchChange = Schema.Union([
  Schema.Struct({ action: Schema.Literal('watch'), kind: Schema.Literal('pr'), repository: Repository, author: Author }),
  Schema.Struct({ action: Schema.Literal('unwatch'), kind: Schema.Literal('pr'), repository: Repository, author: Author }),
]);

export const isGitHubPullRequests = (s: SourceSettings): s is GitHubPullRequestsSettings => s.kind === 'github-pull-requests';

/** A repository and an author watched there, as GitHub compares names: whatever their case. */
export interface RepositoryAuthor { readonly repository: string; readonly author: string }
export const repositoryAuthors = (sources: ReadonlyArray<SourceSettings>): ReadonlyArray<RepositoryAuthor> =>
  sources.filter(isGitHubPullRequests).flatMap((s) => s.repositories.flatMap((repository) => s.authors.map((author) => ({ repository, author }))));
