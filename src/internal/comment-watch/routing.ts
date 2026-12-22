/**
 * WHERE A DELIVERY GOES IN T3, decided here in code and nowhere else: every comment, whatever its source, goes to the "Comment
 * Router" thread of the workflow's T3 project. A pull request's comments are for that pull request's own thread, which the
 * Comment Router passes them to. Pure.
 */
import type { Route } from '../comment-router';
import type { Target } from './source/interface';

/** The T3 project a comment is for: its own, where it was found while each source named one, or else the workflow's. */
export const projectOf = ({ target, project }: { readonly target: Target; readonly project: string | undefined }): string | undefined =>
  (target.kind === 'project' ? target.id : undefined) ?? project;

/** A delivery's route in its T3 project. */
export const routeOf = ({ target, project }: { readonly target: Target; readonly project: string }): Route =>
  ({ project, thread: target.kind === 'project' ? { kind: 'comment router' } : { kind: 'pull request', url: target.url } });
