/** GitHub's GraphQL and REST APIs over some repositories, as its documentation (version 2026-03-10) describes them. Every name here is made up. */
import { Array as EffectArray, Option } from 'effect';
import { FakeService } from '../../fakes/fake-fetch.test';

interface Reaction { readonly id: string; readonly content: string; readonly user: string; readonly at: number }
interface Note { id: number; kind: 'conversation' | 'line' | 'review'; pull: number; user: string; body: string; at: number; thread?: number; review?: number; pending: boolean; reactions: Reaction[] }
interface Pull { number: number; repo: string; title: string; author: string; open: boolean; updated: number }

const NULL = Option.getOrNull(Option.none());
const capture = (pattern: RegExp, input: string): string =>
  Option.getOrThrow(Option.flatMap(Option.fromNullOr(pattern.exec(input)), (m) => Option.fromUndefinedOr(m[1])));

const ORIGIN = 'https://api.github.com';
export const REPO = 'some-owner/some-repo';
export const ACCOUNT = 'the-account';

export class FakeGitHub extends FakeService {
  readonly repository = REPO;
  readonly account = ACCOUNT;
  readonly repositories = new Set([REPO]);
  readonly accounts = new Set(['An-Author', 'Another-Author']);
  readonly pulls: Pull[] = [];
  readonly notes: Note[] = [];
  /** The review threads resolved, by their first comment's id. */
  readonly resolved = new Set<number>();
  /** The operations asked of GraphQL, oldest first, with what each cost. */
  readonly asked: Array<{ readonly name: string; readonly cost: number; readonly variables: any }> = [];
  /** GitHub's clock, unix seconds: a test moves it. */
  now = Date.parse('2026-01-05T09:00:00Z') / 1000;
  /** At most this many items on a REST page, whatever is asked. */
  pageSize = 100;
  private ids = 100;

  constructor() {
    super(ORIGIN, (request) => this.answer(request));
  }

  pull({ author, open, title, repo = REPO }: { readonly author: string; readonly open?: boolean; readonly title?: string; readonly repo?: string }): number {
    const number = this.pulls.length + 1;
    this.pulls.push({ number, repo, title: Option.getOrElse(Option.fromUndefinedOr(title), () => `Change ${number}`), author, open: open !== false, updated: this.now });
    return number;
  }

  /** The account's owner leaves a comment; someone else with `by`. A line comment alone is in a review of its own. */
  note(input: { readonly on: number; readonly text: string; readonly by?: string; readonly kind?: Note['kind']; readonly thread?: number; readonly review?: number; readonly pending?: boolean }): Note {
    const { on, text, by = ACCOUNT, kind = 'conversation', thread, review: inputReview, pending = false } = input;
    const maybeReview = kind === 'line'
      ? Option.orElse(Option.fromUndefinedOr(inputReview), () => Option.some(this.wrapper(input)))
      : Option.none<number>();
    const maybeThread = Option.fromUndefinedOr(thread);
    this.ids += 1;
    const note: Note = {
      id: this.ids, kind, pull: on, user: by, body: text, at: this.now,
      ...(Option.isSome(maybeThread) ? { thread: maybeThread.value } : {}),
      ...(Option.isSome(maybeReview) ? { review: maybeReview.value } : {}),
      pending: pending === true, reactions: [],
    };
    this.notes.push(note);
    this.touch(on);
    return note;
  }
  private wrapper({ on, by = ACCOUNT, pending = false }: { readonly on: number; readonly by?: string; readonly pending?: boolean }): number {
    this.ids += 1;
    this.notes.push({ id: this.ids, kind: 'review', pull: on, user: by, body: '', at: this.now, pending: pending === true, reactions: [] });
    return this.ids;
  }
  private touch(pull: number): void { this.at(pull).updated = this.now; }
  private at(number: number): Pull { return Option.getOrThrow(EffectArray.findFirst(this.pulls, (p) => p.number === number)); }

  edit(note: Note, text: string): void { note.body = text; this.touch(note.pull); }
  close(number: number): void { this.at(number).open = false; this.touch(number); }
  /** Someone reacts. It changes no pull request's `updatedAt`. */
  react(note: Note, content: 'THUMBS_UP' | 'THUMBS_DOWN' | 'HEART' | 'EYES' | 'HOORAY', by: string = ACCOUNT): Reaction {
    this.ids += 1;
    const reaction = { id: `REA_${this.ids}`, content, user: by, at: this.now };
    note.reactions.push(reaction);
    return reaction;
  }
  eyes(note: Note): number { return note.reactions.filter((r) => r.content === 'EYES' && r.user === ACCOUNT).length; }
  holding(text: string): ReadonlyArray<string> { return this.notes.flatMap((n) => (n.body.includes(text) ? [n.body] : [])); }
  url(n: Note): string { return `https://github.com/${this.at(n.pull).repo}/pull/${n.pull}#${n.kind === 'conversation' ? 'issuecomment-' : n.kind === 'line' ? 'discussion_r' : 'pullrequestreview-'}${n.id}`; }
  nodeId(n: Note): string { return `${n.kind}_${n.id}`; }

  private readonly iso = (s: number) => new Date(s * 1000).toISOString().replace('.000', '');

  private async answer(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const answered = url.pathname === '/graphql' ? await this.graphql(await request.json() as { query: string; variables: any }) : await this.rest(request, url);
    answered.headers.set('date', new Date(this.now * 1000).toUTCString());
    return answered;
  }

  // ------------------------------------------------------------------------------------------------------- GraphQL

  private noteNode(id: string): Option.Option<Note> { return EffectArray.findFirst(this.notes, (n) => this.nodeId(n) === id); }
  private readonly groups = (n: Note) => ['THUMBS_UP', 'EYES'].map((content) => ({ content, viewerHasReacted: n.reactions.some((r) => r.content === content && r.user === ACCOUNT) }));
  private readonly reactions = (n: Note) => ({ nodes: n.reactions.slice(-10).map((r) => ({ id: r.id, content: r.content, createdAt: this.iso(r.at), user: { login: r.user } })) });
  private readonly comment = (n: Note) => ({ id: this.nodeId(n), fullDatabaseId: String(n.id), url: this.url(n), body: n.body, createdAt: this.iso(n.at), author: { login: n.user }, reactions: this.reactions(n), reactionGroups: this.groups(n) });
  private readonly lineOf = (n: Note) => ({
    ...this.comment(n),
    replyTo: Option.getOrNull(Option.map(Option.fromUndefinedOr(n.thread), (thread) => ({ fullDatabaseId: String(thread) }))),
    path: 'src/a.ts', line: NULL, originalLine: 6,
  });

  private before<A>(all: ReadonlyArray<A>, last: number, cursor: Option.Option<string>) {
    const end = Option.match(cursor, { onNone: () => all.length, onSome: Number });
    const start = Math.max(0, end - last);
    return { pageInfo: { hasPreviousPage: start > 0, startCursor: end > start ? String(start) : NULL }, nodes: all.slice(start, end) };
  }
  private after<A>(all: ReadonlyArray<A>, first: number, cursor: Option.Option<string>) {
    const start = Option.match(cursor, { onNone: () => 0, onSome: Number });
    const end = Math.min(all.length, start + first);
    return { pageInfo: { hasNextPage: end < all.length, endCursor: end > start ? String(end) : NULL }, nodes: all.slice(start, end) };
  }
  private readonly lines = (review: number, first: number, cursor: Option.Option<string>) => this.after(this.notes.filter((n) => n.kind === 'line' && n.review === review).map(this.lineOf), first, cursor);
  private readonly review = (n: Note) => ({ id: this.nodeId(n), url: this.url(n), body: n.body, state: n.pending ? 'PENDING' : 'COMMENTED', createdAt: this.iso(n.at), submittedAt: n.pending ? NULL : this.iso(n.at), author: { login: n.user }, reactionGroups: this.groups(n), comments: this.lines(n.id, 50, Option.none()) });
  private readonly comments = (pull: number, last: number, cursor: Option.Option<string>) => this.before(this.notes.filter((n) => n.kind === 'conversation' && n.pull === pull).map(this.comment), last, cursor);
  private readonly reviews = (pull: number, last: number, cursor: Option.Option<string>) => this.before(this.notes.filter((n) => n.kind === 'review' && n.pull === pull).map(this.review), last, cursor);
  private readonly search = (q: string, cursor: Option.Option<string>) => {
    const repo = capture(/repo:(\S+)/, q).toLowerCase();
    const author = capture(/author:(\S+)/, q).toLowerCase();
    if (!/is:pr is:open archived:false/.test(q)) throw new Error('a search of another shape');
    return this.after(this.pulls.filter((p) => p.open && p.repo.toLowerCase() === repo && this.visible(p.repo) && p.author.toLowerCase() === author)
      .map((p) => ({ id: `PR_${p.number}`, url: `https://github.com/${p.repo}/pull/${p.number}`, number: p.number, title: p.title, updatedAt: this.iso(p.updated) })), 50, cursor);
  };
  private visible(repo: string): boolean { return [...this.repositories].some((r) => r.toLowerCase() === repo.toLowerCase()); }
  private threadNode(id: string): Option.Option<Note> { return EffectArray.findFirst(this.notes, (n) => `PRRT_${n.id}` === id); }
  private readonly threads = (pull: number, cursor: Option.Option<string>) => this.after(this.notes.filter((n) => n.kind === 'line' && n.pull === pull && Option.isNone(Option.fromUndefinedOr(n.thread)) && !n.pending)
    .map((n) => ({ id: `PRRT_${n.id}`, isResolved: this.resolved.has(n.id), comments: { nodes: [{ fullDatabaseId: String(n.id) }] } })), 100, cursor);
  private readonly plans = (ids: ReadonlyArray<string>) => ids.map((id) =>
    Option.match(this.threadNode(id), {
      onSome: (thread) => ({ id, isResolved: this.resolved.has(thread.id) }),
      onNone: () => Option.getOrNull(Option.map(this.noteNode(id), (n) => ({ id, reactions: this.reactions(n) }))),
    }),
  );

  private async graphql({ query, variables }: { readonly query: string; readonly variables: any }): Promise<Response> {
    const name = capture(/^(?:query|mutation) (\w+)/, query);
    const found = this.operation(name, query, variables);
    const requests = name === 'Poll' ? [...query.matchAll(/search\(/g)].length + variables.plans.length : name === 'Details' ? variables.ids.length * 1562 : name === 'Plans' ? variables.plans.length : 1;
    const cost = Math.max(1, Math.round(requests / 100));
    this.asked.push({ name, cost, variables });
    const data = name.endsWith('Eyes') ? found.data : { rateLimit: { cost, remaining: 4_000 }, ...found.data };
    return Response.json({ data, ...(found.errors.length === 0 ? {} : { errors: found.errors }) }, { headers: { 'x-ratelimit-remaining': '4000' } });
  }

  private operation(name: string, query: string, v: any): { readonly data: object; readonly errors: ReadonlyArray<object> } {
    const errors: object[] = [];
    const missing = (path: string, what: string) => { errors.push({ type: 'NOT_FOUND', path: [path], message: `Could not resolve to ${what}.` }); return NULL; };
    const ok = (data: object) => ({ data, errors });
    if (name === 'Poll') {
      const data: Record<string, unknown> = { viewer: { login: ACCOUNT }, plans: this.plans(v.plans) };
      for (const [, i] of query.matchAll(/\br(\d+): repository/g)) {
        const repo = EffectArray.findFirst([...this.repositories], (r) => r.toLowerCase() === `${v[`ro${i}`]}/${v[`rn${i}`]}`.toLowerCase());
        data[`r${i}`] = Option.match(repo, { onNone: () => missing(`r${i}`, 'a Repository'), onSome: (found) => ({ nameWithOwner: found, url: `https://github.com/${found}` }) });
      }
      for (const [, i] of query.matchAll(/\bu(\d+): user/g)) {
        const account = EffectArray.findFirst([...this.accounts], (a) => a.toLowerCase() === v[`u${i}`].toLowerCase());
        data[`u${i}`] = Option.match(account, { onNone: () => missing(`u${i}`, 'a User'), onSome: (found) => ({ login: found, url: `https://github.com/${found}` }) });
      }
      for (const [, i] of query.matchAll(/\bs(\d+): search/g)) data[`s${i}`] = this.search(v[`q${i}`], Option.none());
      return ok(data);
    }
    if (name === 'Candidate') {
      const pull = this.at(v.number);
      const note = Option.getOrThrow(this.noteNode(v.id));
      return ok({ viewer: { login: ACCOUNT },
        repository: { databaseId: 42, nameWithOwner: pull.repo, isArchived: false, pullRequest: {
          id: 'PR_' + pull.number, url: 'https://github.com/' + pull.repo + '/pull/' + pull.number,
          state: pull.open ? 'OPEN' : 'CLOSED', author: { login: pull.author },
        } }, node: note.kind === 'review' ? { __typename: 'PullRequestReview', ...this.review(note) }
          : note.kind === 'line' ? { __typename: 'PullRequestReviewComment', ...this.comment(note), state: note.pending ? 'PENDING' : 'SUBMITTED' }
          : { __typename: 'IssueComment', ...this.comment(note) } });
    }
    if (name === 'MoreOpen') return ok({ found: this.search(v.q, Option.fromNullishOr(v.after)) });
    if (name === 'Plans') return ok({ plans: this.plans(v.plans) });
    if (name === 'Details') return ok({ found: v.ids.map((id: string) => Option.getOrNull(Option.map(
      EffectArray.findFirst(this.pulls, (p) => `PR_${p.number}` === id),
      (pull) => ({ id, url: `https://github.com/${pull.repo}/pull/${pull.number}`, number: pull.number, title: pull.title, author: { login: pull.author }, repository: { nameWithOwner: pull.repo }, comments: this.comments(pull.number, 30, Option.none()), reviews: this.reviews(pull.number, 30, Option.none()), reviewThreads: this.threads(pull.number, Option.none()) }),
    ))) });
    if (name === 'MoreComments') return ok({ found: { comments: this.comments(Number(v.id.slice(3)), 100, Option.fromNullishOr(v.before)) } });
    if (name === 'MoreReviews') return ok({ found: { reviews: this.reviews(Number(v.id.slice(3)), 30, Option.fromNullishOr(v.before)) } });
    if (name === 'MoreReviewComments') return ok({ found: { comments: this.lines(Number(v.id.split('_')[1]), 100, Option.fromNullishOr(v.after)) } });
    if (name === 'ReviewThreads') {
      const maybePull = EffectArray.findFirst(this.pulls, (p) => p.number === v.number && p.repo.toLowerCase() === `${v.owner}/${v.name}`.toLowerCase());
      if (Option.isNone(maybePull)) return ok({ found: NULL });
      return ok({ found: { pullRequest: { reviewThreads: this.threads(maybePull.value.number, Option.fromNullishOr(v.after)) } } });
    }
    if (name === 'ResolveThread') {
      const maybeRoot = this.threadNode(v.id);
      if (Option.isNone(maybeRoot)) return { data: { resolveReviewThread: NULL }, errors: [{ type: 'NOT_FOUND', path: ['resolveReviewThread'], message: 'Could not resolve to a node.' }] };
      this.resolved.add(maybeRoot.value.id);
      return ok({ resolveReviewThread: { thread: { id: v.id, isResolved: true } } });
    }
    const maybeSubject = this.noteNode(v.id);
    if (Option.isNone(maybeSubject)) return { data: { addReaction: NULL }, errors: [{ type: 'NOT_FOUND', path: ['addReaction'], message: 'Could not resolve to a node.' }] };
    const subject = maybeSubject.value;
    if (name === 'AddEyes' && this.eyes(subject) === 0) this.react(subject, 'EYES');
    if (name === 'RemoveEyes') subject.reactions = subject.reactions.filter((r) => !(r.content === 'EYES' && r.user === ACCOUNT));
    return ok({});
  }

  // ---------------------------------------------------------------------------------------------------------- REST

  private readonly json = (n: Note) => {
    const maybeThread = Option.fromUndefinedOr(n.thread);
    return { id: n.id, html_url: this.url(n), user: { login: n.user, type: 'User' }, body: n.body, ...(n.kind === 'line' && Option.isSome(maybeThread) ? { in_reply_to_id: maybeThread.value } : {}) };
  };

  private async rest(request: Request, url: URL): Promise<Response> {
    if (url.pathname === '/user') return Response.json({ login: ACCOUNT, type: 'User' });
    const maybeRepoPath = Option.fromNullOr(/^\/repos\/([^/]+\/[^/]+)(\/.*)$/.exec(url.pathname));
    if (Option.isNone(maybeRepoPath)) return notFound();
    const repo = Option.fromUndefinedOr(maybeRepoPath.value[1]);
    const path = Option.fromUndefinedOr(maybeRepoPath.value[2]);
    if (Option.isNone(repo) || Option.isNone(path) || !this.visible(repo.value)) return notFound();
    const body = async () => (await request.json() as { body: string }).body;
    const comments = Option.fromNullOr(/^\/(issues|pulls)\/(\d+)\/comments$/.exec(path.value));
    const replies = Option.fromNullOr(/^\/pulls\/(\d+)\/comments\/(\d+)\/replies$/.exec(path.value));
    const one = Option.fromNullOr(/^\/(issues|pulls)\/comments\/(\d+)$/.exec(path.value));
    if (request.method === 'POST' && Option.isSome(comments) && comments.value[1] === 'issues') return Response.json(this.json(this.note({ on: Number(comments.value[2]), text: await body() })), { status: 201 });
    if (request.method === 'POST' && Option.isSome(replies)) {
      const top = EffectArray.findFirst(this.notes, (n) => n.kind === 'line' && n.id === Number(replies.value[2]));
      // "Replies to replies are not supported."
      return Option.isNone(top) || Option.isSome(Option.fromUndefinedOr(top.value.thread)) ? notFound() : Response.json(this.json(this.note({ on: Number(replies.value[1]), text: await body(), kind: 'line', thread: top.value.id })), { status: 201 });
    }
    if (request.method === 'PATCH' && Option.isSome(one)) {
      const note = EffectArray.findFirst(this.notes, (n) => n.id === Number(one.value[2]) && n.kind === (one.value[1] === 'pulls' ? 'line' : 'conversation'));
      if (Option.isNone(note) || note.value.user !== ACCOUNT) return notFound();
      this.edit(note.value, await body());
      return Response.json(this.json(note.value));
    }
    if (request.method === 'GET' && Option.isSome(comments)) return this.page(request, url, this.notes.filter((n) => n.kind === (comments.value[1] === 'pulls' ? 'line' : 'conversation') && n.pull === Number(comments.value[2])).map(this.json));
    return notFound();
  }

  /** One page, with the link to the next and an etag; unchanged since the etag asked about, 304. */
  private page(request: Request, url: URL, all: ReadonlyArray<object>): Response {
    const size = Math.min(Number(Option.getOrElse(Option.fromNullOr(url.searchParams.get('per_page')), () => '30')), this.pageSize);
    const page = Number(Option.getOrElse(Option.fromNullOr(url.searchParams.get('page')), () => '1'));
    const body = JSON.stringify(all.slice((page - 1) * size, page * size));
    const headers = new Headers({ 'content-type': 'application/json', etag: `"${Bun.hash(body).toString(36)}"` });
    if (all.length > page * size) {
      const next = new URL(url);
      next.searchParams.set('page', String(page + 1));
      headers.set('link', `<${next.toString()}>; rel="next", <${next.toString()}>; rel="last"`);
    }
    return request.headers.get('if-none-match') === headers.get('etag') ? new Response(NULL, { status: 304, headers }) : new Response(body, { headers });
  }
}

const notFound = () => Response.json({ message: 'Not Found' }, { status: 404 });
