/** The sources a machine's settings name: the one list of kinds of source. */
import type { HttpClient } from 'effect/http';
import { repositoryAuthors, type CommentWatchSettings } from '../settings';
import { GitHubPullRequestsSource } from './github-pull-requests/impl';
import { GoogleDocSource } from './google-doc/impl';
import type { ICommentSource } from './interface';
import type { ISignIn } from './sign-in';

/** GitHub is read and answered as `gh` is signed in on this machine. */
const GH_TOKEN = ['gh', 'auth', 'token'];

export const sourcesOf = (input: { readonly settings: CommentWatchSettings; readonly client: HttpClient.HttpClient; readonly signIn: (by: { readonly service: string; readonly command: ReadonlyArray<string> }) => ISignIn }): ReadonlyArray<ICommentSource> => {
  const { settings, client, signIn } = input;
  const pairs = repositoryAuthors(settings.sources);
  return [
    ...settings.sources.flatMap((s) => (s.kind === 'google-doc' ? [new GoogleDocSource({ ...s, tag: settings.tag }, { client, signIn: signIn({ service: 'Google Docs', command: s.tokenCommand }) })] : [])),
    // Every repository and author in one source: one poll covers them all.
    ...(pairs.length === 0 ? [] : [new GitHubPullRequestsSource({ pairs, tag: settings.tag }, { client, signIn: signIn({ service: 'GitHub', command: GH_TOKEN }) })]),
  ];
};
