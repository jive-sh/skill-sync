/** Each kind of place behind one set of moves, so what every source must do is tested the same way on each. */
import { Array as EffectArray, Option } from 'effect';
import { HttpApi } from '../source/http-api';
import { FakeFigma, OTHER_FILE } from '../source/figma-file/fake-figma.test';
import { FIGMA_TOKEN, FigmaFileSource, ORIGIN as FIGMA_ORIGIN } from '../source/figma-file/impl';
import { GitHubPullRequestsSource } from '../source/github-pull-requests/impl';
import { GoogleDocSource } from '../source/google-doc/impl';
import type { ICommentSource } from '../source/interface';
import { FakeSignIn, type FakeService } from '../../fakes/fake-fetch.test';
import { FakeGitHub } from './fake-pulls.test';
import { FakeGoogleDoc } from './fake-docs.test';

export interface Place {
  readonly service: FakeService;
  readonly signIn: FakeSignIn;
  readonly source: () => ICommentSource;
  /** Time passes. */
  readonly later: () => void;
  /** The account's owner leaves a comment for the agent, tagging it. Each is its own conversation. */
  readonly comment: (text: string) => void;
  /** The owner leaves a comment holding exactly `text`, which doesn't tag the agent: words for people. */
  readonly commentUntagged: (text: string) => void;
  /** Someone else leaves a comment holding exactly `text`, tagged or not. Each is its own conversation. */
  readonly commentBy: (who: string, text: string) => void;
  /** The owner does, where it is not watched. */
  readonly commentElsewhere: (text: string) => void;
  /** The owner goes on in a comment's conversation, tagging the agent. */
  readonly reply: (to: string, text: string) => void;
  /** An agent, or the owner, posts in a comment's conversation from the account, not through the watch, words as given. */
  readonly post: (to: string, text: string) => void;
  /** The owner approves the plan that holds `text`, as the place lets them: a 👍 where it shows reactions, else `clanker APPROVED`. */
  readonly approve: (text: string) => void;
  /** How many 👀 show on a comment. */
  readonly eyes: (text: string) => number;
  /** Every post there that holds `text`. */
  readonly holding: (text: string) => ReadonlyArray<string>;
  /** Rewrites a post. */
  readonly rewrite: (from: string, to: string) => void;
  /** Takes a post away. */
  readonly remove: (text: string) => void;
  readonly isReply: (request: Request) => Promise<boolean> | boolean;
  readonly isEyes: (request: Request) => Promise<boolean> | boolean;
  /** A request that closes a discussion. */
  readonly isSettling: (request: Request) => Promise<boolean> | boolean;
  /** What the service answers a request this account may not make. */
  readonly forbidden: () => Response;
  /** Why a read says it failed where the service answers every request 403: Figma answers a token it does not take so. */
  readonly everythingForbidden: string;
  /** Whether the watch can close a discussion there, so a request that does is one the place can refuse. */
  readonly resolves: boolean;
}

const NOT_ALLOWED = "the signed-in account isn't allowed to";

const bodyOf = async (request: Request) => JSON.stringify(await request.clone().json().catch(() => ''));

export const docPlace = (): Place & { readonly doc: FakeGoogleDoc } => {
  const doc = new FakeGoogleDoc();
  doc.tab('t.1');
  doc.tab('t.2');
  const signIn = new FakeSignIn();
  const threadOf = (text: string) => Option.getOrThrow(EffectArray.findFirst(doc.threads, (t) => doc.posts(t).some((p) => p.includes(text))));
  return {
    service: doc, signIn, doc,
    source: () => new GoogleDocSource({ kind: 'google-doc', document: doc.document, tabs: ['t.1'], tokenCommand: ['unused'], tag: TAG }, { client: doc.client(), signIn, now: () => doc.now }),
    later: () => {},
    comment: (text) => { doc.comment({ tab: 't.1', text: `@clanker ${text}` }); },
    commentUntagged: (text) => { doc.comment({ tab: 't.1', text }); },
    commentBy: (by, text) => { doc.comment({ tab: 't.1', text, by }); },
    commentElsewhere: (text) => { doc.comment({ tab: 't.2', text: `@clanker ${text}` }); },
    reply: (to, text) => { doc.replyTo(threadOf(to), { text: `@clanker ${text}` }); },
    post: (to, text) => { doc.replyTo(threadOf(to), { text }); },
    approve: (text) => { doc.replyTo(threadOf(text), { text: 'clanker APPROVED' }); },
    eyes: (text) => doc.posts(threadOf(text)).filter((p) => p === '🤖: 👀').length,
    holding: (text) => doc.holding(text),
    rewrite: (from, to) => { for (const t of doc.threads) for (const p of [t.headPost, ...t.replies]) if (Option.getOrElse(Option.fromUndefinedOr(p.content), () => '').includes(from)) p.content = to; },
    remove: (text) => { for (const t of doc.threads) { const i = t.replies.findIndex((p) => Option.getOrElse(Option.fromUndefinedOr(p.content), () => '').includes(text)); if (i >= 0) t.replies.splice(i, 1); } },
    isReply: async (request) => request.method === 'POST' && /addCommentReply/.test(await bodyOf(request)) && !(await bodyOf(request)).includes('👀'),
    isEyes: async (request) => request.method === 'POST' && (await bodyOf(request)).includes('👀'),
    isSettling: async (request) => (await bodyOf(request)).includes('"RESOLVE"'),
    forbidden: () => Response.json({ error: { code: 403, status: 'PERMISSION_DENIED', message: 'The caller does not have permission' } }, { status: 403 }),
    everythingForbidden: NOT_ALLOWED,
    resolves: true,
  };
};

export const TAG = 'clanker';

export const pullsPlace = (): Place & { readonly github: FakeGitHub; readonly pull: number } => {
  const github = new FakeGitHub();
  const pull = github.pull({ author: 'an-author' });
  const other = github.pull({ author: 'another-author' });
  const signIn = new FakeSignIn();
  const note = (text: string) => Option.getOrThrow(EffectArray.findFirst(github.notes, (n) => n.body.includes(text)));
  return {
    service: github, signIn, github, pull,
    source: () => new GitHubPullRequestsSource({ pairs: [{ repository: github.repository, author: 'An-Author' }], tag: TAG }, { client: github.client(), signIn }),
    later: () => { github.now += 60; },
    comment: (text) => { github.note({ on: pull, text: `@clanker ${text}`, kind: 'line' }); },
    commentUntagged: (text) => { github.note({ on: pull, text, kind: 'line' }); },
    commentBy: (by, text) => { github.note({ on: pull, text, kind: 'line', by }); },
    commentElsewhere: (text) => { github.note({ on: other, text: `@clanker ${text}`, kind: 'line' }); },
    reply: (to, text) => { const target = note(to); github.note({ on: pull, text: `@clanker ${text}`, kind: 'line', thread: Option.getOrElse(Option.fromUndefinedOr(target.thread), () => target.id) }); },
    post: (to, text) => { const target = note(to); github.note({ on: pull, text, kind: 'line', thread: Option.getOrElse(Option.fromUndefinedOr(target.thread), () => target.id) }); },
    approve: (text) => { github.react(note(text), 'THUMBS_UP'); },
    eyes: (text) => github.eyes(note(text)),
    holding: (text) => github.holding(text),
    rewrite: (from, to) => { for (const n of github.notes) if (n.body.includes(from)) github.edit(n, to); },
    remove: (text) => { const i = github.notes.findIndex((n) => n.body.includes(text)); if (i >= 0) github.notes.splice(i, 1); },
    isReply: (request) => request.method === 'POST' && !request.url.endsWith('/graphql'),
    isEyes: async (request) => request.method === 'POST' && (await bodyOf(request)).includes('EYES'),
    isSettling: async (request) => (await bodyOf(request)).includes('resolveReviewThread'),
    forbidden: () => Response.json({ data: { resolveReviewThread: Option.getOrNull(Option.none()) }, errors: [{ type: 'FORBIDDEN', path: ['resolveReviewThread'], message: 'Resource not accessible by personal access token' }] }),
    everythingForbidden: NOT_ALLOWED,
    resolves: true,
  };
};

export const figmaPlace = (): Place & { readonly figma: FakeFigma } => {
  const figma = new FakeFigma();
  const signIn = new FakeSignIn();
  const pathOf = (request: Request) => new URL(request.url).pathname;
  return {
    service: figma, signIn, figma,
    source: () => new FigmaFileSource({ kind: 'figma', link: figma.link, tag: TAG }, {
      api: new HttpApi({ client: figma.client(), service: 'Figma', origin: FIGMA_ORIGIN, ...FIGMA_TOKEN, headers: {}, signIn }),
    }),
    later: () => {},
    comment: (text) => { figma.comment({ text: `@clanker ${text}` }); },
    commentUntagged: (text) => { figma.comment({ text }); },
    commentBy: (by, text) => { figma.comment({ text, by }); },
    commentElsewhere: (text) => { figma.comment({ text: `@clanker ${text}`, file: OTHER_FILE }); },
    reply: (to, text) => { figma.reply({ to: figma.rootOf(to), text: `@clanker ${text}` }); },
    post: (to, text) => { figma.reply({ to: figma.rootOf(to), text }); },
    approve: (text) => { figma.react({ on: figma.idOf(text), emoji: ':+1:' }); },
    eyes: (text) => figma.eyesOn(figma.idOf(text)),
    holding: (text) => figma.holding(text),
    rewrite: (from, to) => { for (const c of figma.comments) if (c.message.includes(from)) c.message = to; },
    remove: (text) => { const i = figma.comments.findIndex((c) => c.parent_id !== '' && c.message.includes(text)); if (i >= 0) figma.comments.splice(i, 1); },
    isReply: (request) => request.method === 'POST' && pathOf(request).endsWith('/comments'),
    isEyes: (request) => request.method === 'POST' && pathOf(request).endsWith('/reactions'),
    // Figma's API resolves no comment: nothing the watch sends closes a discussion.
    isSettling: () => false,
    forbidden: () => Response.json({ status: 403, err: 'Forbidden' }, { status: 403 }),
    everythingForbidden: 'Figma needs signing in again',
    resolves: false,
  };
};

/**
 * `fromBefore`: whether what was there before the place was first watched is delivered. A Doc delivers every comment no
 * agent has replied to; pull requests deliver only what was written after they were first watched.
 */
export const PLACES: ReadonlyArray<{ readonly name: string; readonly make: () => Place; readonly fromBefore: boolean }> = [
  { name: 'a Google Doc', make: docPlace, fromBefore: true },
  { name: 'pull requests', make: pullsPlace, fromBefore: false },
  { name: 'a Figma file', make: figmaPlace, fromBefore: false },
];
