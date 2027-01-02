/**
 * WHERE A DELIVERY GOES IN T3: its project and destination, decided here in code and nowhere else. Every comment, whatever
 * its source, goes to the "Comment Router" thread of the workflow's T3 project, which answers none itself. A pull request's
 * comments are for that pull request's own thread, which the Comment Router passes them to. Any other comment is for the
 * topical thread that owns its conversation, which the Comment Router finds and forwards it to (`docs/comment-router.txt`).
 * Pure.
 */
import { Option } from 'effect';
import type { Route } from '../comment-router';
import type { Target } from './source/interface';

/** The T3 project a comment is for: its own, where it was found while each source named one, or else the workflow's. */
export const projectOfOption = ({ target, project }: { readonly target: Target; readonly project: string | undefined }): Option.Option<string> =>
  Option.orElse(
    target.kind === 'project' ? Option.fromUndefinedOr(target.id) : Option.none<string>(),
    () => Option.fromUndefinedOr(project),
  );

/** The T3 project a comment is for: its own, where it was found while each source named one, or else the workflow's. */
export const projectOf = (input: { readonly target: Target; readonly project: string | undefined }): string | undefined =>
  Option.getOrUndefined(projectOfOption(input));

/** A delivery's route in its T3 project. */
export const routeOf = ({ target, project }: { readonly target: Target; readonly project: string }): Route =>
  ({ project, thread: target.kind === 'project' ? { kind: 'comment router' } : { kind: 'pull request', url: target.url } });
