/** The sources a machine's settings name, each kind's own. */
import type { CommentWatchSettings } from '../settings';
import type { ICommentSource } from './interface';
import type { SourceDeps } from './kind';
import { KINDS } from './kinds';

export const sourcesOf = (input: { readonly settings: CommentWatchSettings } & SourceDeps): ReadonlyArray<ICommentSource> => {
  const { settings, ...deps } = input;
  return KINDS.flatMap((kind) => kind.sources({ settings, deps }));
};
