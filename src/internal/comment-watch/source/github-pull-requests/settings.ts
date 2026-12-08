/** GITHUB PULL REQUESTS IN THE SETTINGS: the open pull requests these authors wrote in these repositories. */
import { Schema } from 'effect';
import type { SourceSettings } from '../../settings';

const Repository = Schema.String.check(Schema.isPattern(/^[\w.-]+\/[\w.-]+$/));
const Author = Schema.String.check(Schema.isPattern(/^[A-Za-z0-9-]+$/));

const Project = Schema.NonEmptyString;

/**
 * The open pull requests these authors wrote in these repositories (`owner/name`), read and answered as `gh` is signed in,
 * and the T3 project whose Comment Router passes their comments to each pull request's thread. A repository is in one
 * project: a pull request's link names its repository and no author.
 */
export const GitHubPullRequestsSettings = Schema.Struct({
  kind: Schema.Literal('github-pull-requests'),
  repositories: Schema.NonEmptyArray(Repository),
  authors: Schema.NonEmptyArray(Author),
  project: Project,
});
export type GitHubPullRequestsSettings = typeof GitHubPullRequestsSettings.Type;

export const GitHubPullRequestsWatchChange = Schema.Union([
  Schema.Struct({ action: Schema.Literal('watch'), kind: Schema.Literal('pr'), repository: Repository, author: Author, project: Project }),
  Schema.Struct({ action: Schema.Literal('unwatch'), kind: Schema.Literal('pr'), repository: Repository, author: Author }),
]);

export const isGitHubPullRequests = (s: SourceSettings): s is GitHubPullRequestsSettings => s.kind === 'github-pull-requests';

/** A repository and an author watched there, as GitHub compares names: whatever their case. */
export interface RepositoryAuthor { readonly repository: string; readonly author: string }
export const repositoryAuthors = (sources: ReadonlyArray<SourceSettings>): ReadonlyArray<RepositoryAuthor> =>
  sources.filter(isGitHubPullRequests).flatMap((s) => s.repositories.flatMap((repository) => s.authors.map((author) => ({ repository, author }))));

/** Each watched repository's T3 project, by `owner/name` in lower case; or the first repository named with two. Pure. */
export const repositoryProjects = (sources: ReadonlyArray<SourceSettings>): ReadonlyMap<string, string> | { readonly twice: string } => {
  const projects = new Map<string, string>();
  for (const s of sources.filter(isGitHubPullRequests)) for (const repository of s.repositories) {
    const was = projects.get(repository.toLowerCase());
    if (was !== undefined && was !== s.project) return { twice: repository };
    projects.set(repository.toLowerCase(), s.project);
  }
  return projects;
};
