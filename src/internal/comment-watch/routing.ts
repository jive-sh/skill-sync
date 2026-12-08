/**
 * WHERE A DELIVERY GOES, decided here in code and nowhere else: every comment, whatever its source, goes to the "Comment
 * Router" thread of its T3 project. A pull request's comments are for that pull request's own thread, which its project's
 * Comment Router passes them to. Pure.
 */
import type { Target } from './source/interface';

/** The thread a delivery is for, in its project. */
export type RouteThread = { readonly kind: 'comment router' } | { readonly kind: 'pull request'; readonly url: string };

/** A delivery's project, and the thread there it is for. */
export interface Route {
  readonly project: string;
  readonly thread: RouteThread;
}

/** `owner/name` of a pull request's link, as GitHub compares names: whatever their case. */
const repositoryOf = (url: string): string | undefined => /^https:\/\/github\.com\/([\w.-]+\/[\w.-]+)\/pull\/\d+/.exec(url)?.[1]?.toLowerCase();

/** A delivery's route, or why it has none. `projectOfRepository` is the T3 project the settings name for a repository. */
export const routeOf = (input: { readonly target: Target; readonly projectOfRepository: (repository: string) => string | undefined }): Route | { readonly unroutable: string } => {
  const { target } = input;
  if (target.kind === 'project') return { project: target.id, thread: { kind: 'comment router' } };
  const repository = repositoryOf(target.url);
  const project = repository === undefined ? undefined : input.projectOfRepository(repository);
  return project === undefined
    ? { unroutable: `no watched repository of ${target.url} names a T3 project` }
    : { project, thread: { kind: 'pull request', url: target.url } };
};
