/** GitHub's GraphQL and REST APIs over some repositories, as its documentation (version 2026-03-10) describes them. Every name here is made up. */
import { FakeService } from '../../fakes/fake-fetch.test';

interface Reaction { readonly id: string; readonly content: string; readonly user: string; readonly at: number }
interface Note { id: number; kind: 'conversation' | 'line' | 'review'; pull: number; user: string; body: string; at: number; thread: number | undefined; review: number | undefined; pending: boolean; reactions: Reaction[] }
interface Pull { number: number; repo: string; title: string; author: string; open: boolean; updated: number }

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

  pull(input: { readonly author: string; readonly open?: boolean; readonly title?: string; readonly repo?: string }): number {
    const number = this.pulls.length + 1;
    this.pulls.push({ number, repo: input.repo ?? REPO, title: input.title ?? `Change ${number}`, author: input.author, open: input.open !== false, updated: this.now });
    return number;
  }

  /** The account's owner leaves a comment; someone else with `by`. A line comment alone is in a review of its own. */
  note(input: { readonly on: number; readonly text: string; readonly by?: string; readonly kind?: Note['kind']; readonly thread?: number; readonly review?: number; readonly pending?: boolean }): Note {
    const kind = input.kind ?? 'conversation';
    const review = kind === 'line' ? input.review ?? this.wrapper(input) : undefined;
    this.ids += 1;
    const note: Note = { id: this.ids, kind, pull: input.on, user: input.by ?? ACCOUNT, body: input.text, at: this.now, thread: input.thread, review, pending: input.pending === true, reactions: [] };
    this.notes.push(note);
    this.touch(input.on);
    return note;
  }
  private wrapper(input: { readonly on: number; readonly by?: string; readonly pending?: boolean }): number {
    this.ids += 1;
    this.notes.push({ id: this.ids, kind: 'review', pull: input.on, user: input.by ?? ACCOUNT, body: '', at: this.now, thread: undefined, review: undefined, pending: input.pending === true, reactions: [] });
    return this.ids;
  }
  private touch(pull: number): void { this.at(pull).updated = this.now; }
  private at(number: number): Pull { return this.pulls.find((p) => p.number === number)!; }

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

  private noteNode(id: string): Note | undefined { return this.notes.find((n) => this.nodeId(n) === id); }
  private readonly groups = (n: Note) => ['THUMBS_UP', 'EYES'].map((content) => ({ content, viewerHasReacted: n.reactions.some((r) => r.content === content && r.user === ACCOUNT) }));
  private readonly reactions = (n: Note) => ({ nodes: n.reactions.slice(-10).map((r) => ({ id: r.id, content: r.content, createdAt: this.iso(r.at), user: { login: r.user } })) });
  private readonly comment = (n: Note) => ({ id: this.nodeId(n), fullDatabaseId: String(n.id), url: this.url(n), body: n.body, createdAt: this.iso(n.at), author: { login: n.user }, reactions: this.reactions(n), reactionGroups: this.groups(n) });
  private readonly lineOf = (n: Note) => ({ ...this.comment(n), replyTo: n.thread === undefined ? null : { fullDatabaseId: String(n.thread) }, path: 'src/a.ts', line: null, originalLine: 6 });

  private before<A>(all: ReadonlyArray<A>, last: number, cursor: string | null) {
    const end = cursor === null ? all.length : Number(cursor);
    const start = Math.max(0, end - last);
    return { pageInfo: { hasPreviousPage: start > 0, startCursor: end > start ? String(start) : null }, nodes: all.slice(start, end) };
  }
  private after<A>(all: ReadonlyArray<A>, first: number, cursor: string | null) {
    const start = cursor === null ? 0 : Number(cursor);
    const end = Math.min(all.length, start + first);
    return { pageInfo: { hasNextPage: end < all.length, endCursor: end > start ? String(end) : null }, nodes: all.slice(start, end) };
  }
  private readonly lines = (review: number, first: number, cursor: string | null) => this.after(this.notes.filter((n) => n.kind === 'line' && n.review === review).map(this.lineOf), first, cursor);
  private readonly review = (n: Note) => ({ id: this.nodeId(n), url: this.url(n), body: n.body, state: n.pending ? 'PENDING' : 'COMMENTED', createdAt: this.iso(n.at), submittedAt: n.pending ? null : this.iso(n.at), author: { login: n.user }, reactionGroups: this.groups(n), comments: this.lines(n.id, 50, null) });
  private readonly comments = (pull: number, last: number, cursor: string | null) => this.before(this.notes.filter((n) => n.kind === 'conversation' && n.pull === pull).map(this.comment), last, cursor);
  private readonly reviews = (pull: number, last: number, cursor: string | null) => this.before(this.notes.filter((n) => n.kind === 'review' && n.pull === pull).map(this.review), last, cursor);
  private readonly search = (q: string, cursor: string | null) => {
    const repo = /repo:(\S+)/.exec(q)![1]!.toLowerCase();
    const author = /author:(\S+)/.exec(q)![1]!.toLowerCase();
    if (!/is:pr is:open archived:false/.test(q)) throw new Error('a search of another shape');
    return this.after(this.pulls.filter((p) => p.open && p.repo.toLowerCase() === repo && this.visible(p.repo) && p.author.toLowerCase() === author)
      .map((p) => ({ id: `PR_${p.number}`, url: `https://github.com/${p.repo}/pull/${p.number}`, number: p.number, title: p.title, updatedAt: this.iso(p.updated) })), 50, cursor);
  };
  private visible(repo: string): boolean { return [...this.repositories].some((r) => r.toLowerCase() === repo.toLowerCase()); }
  private threadNode(id: string): Note | undefined { return this.notes.find((n) => `PRRT_${n.id}` === id); }
  private readonly threads = (pull: number, cursor: string | null) => this.after(this.notes.filter((n) => n.kind === 'line' && n.pull === pull && n.thread === undefined && !n.pending)
    .map((n) => ({ id: `PRRT_${n.id}`, isResolved: this.resolved.has(n.id), comments: { nodes: [{ fullDatabaseId: String(n.id) }] } })), 100, cursor);
  private readonly plans = (ids: ReadonlyArray<string>) => ids.map((id) => {
    const thread = this.threadNode(id);
    if (thread !== undefined) return { id, isResolved: this.resolved.has(thread.id) };
    const n = this.noteNode(id);
    return n === undefined ? null : { id, reactions: this.reactions(n) };
  });

  private async graphql({ query, variables }: { readonly query: string; readonly variables: any }): Promise<Response> {
    const name = /^(?:query|mutation) (\w+)/.exec(query)![1]!;
    const found = this.operation(name, query, variables);
    const requests = name === 'Poll' ? [...query.matchAll(/search\(/g)].length + variables.plans.length : name === 'Details' ? variables.ids.length * 1562 : name === 'Plans' ? variables.plans.length : 1;
    const cost = Math.max(1, Math.round(requests / 100));
    this.asked.push({ name, cost, variables });
    const data = name.endsWith('Eyes') ? found.data : { rateLimit: { cost, remaining: 4_000 }, ...found.data };
    return Response.json({ data, ...(found.errors.length === 0 ? {} : { errors: found.errors }) }, { headers: { 'x-ratelimit-remaining': '4000' } });
  }

  private operation(name: string, query: string, v: any): { readonly data: object; readonly errors: ReadonlyArray<object> } {
    const errors: object[] = [];
    const missing = (path: string, what: string) => { errors.push({ type: 'NOT_FOUND', path: [path], message: `Could not resolve to ${what}.` }); return null; };
    const ok = (data: object) => ({ data, errors });
    if (name === 'Poll') {
      const data: Record<string, unknown> = { viewer: { login: ACCOUNT }, plans: this.plans(v.plans) };
      for (const [, i] of query.matchAll(/\br(\d+): repository/g)) { const repo = [...this.repositories].find((r) => r.toLowerCase() === `${v[`ro${i}`]}/${v[`rn${i}`]}`.toLowerCase()); data[`r${i}`] = repo === undefined ? missing(`r${i}`, 'a Repository') : { nameWithOwner: repo, url: `https://github.com/${repo}` }; }
      for (const [, i] of query.matchAll(/\bu(\d+): user/g)) { const account = [...this.accounts].find((a) => a.toLowerCase() === v[`u${i}`].toLowerCase()); data[`u${i}`] = account === undefined ? missing(`u${i}`, 'a User') : { login: account, url: `https://github.com/${account}` }; }
      for (const [, i] of query.matchAll(/\bs(\d+): search/g)) data[`s${i}`] = this.search(v[`q${i}`], null);
      return ok(data);
    }
    if (name === 'Candidate') {
      const pull = this.at(v.number);
      const note = this.noteNode(v.id)!;
      return ok({ viewer: { login: ACCOUNT },
        repository: { databaseId: 42, nameWithOwner: pull.repo, isArchived: false, pullRequest: {
          id: 'PR_' + pull.number, url: 'https://github.com/' + pull.repo + '/pull/' + pull.number,
          state: pull.open ? 'OPEN' : 'CLOSED', author: { login: pull.author },
        } }, node: note.kind === 'review' ? { __typename: 'PullRequestReview', ...this.review(note) }
          : note.kind === 'line' ? { __typename: 'PullRequestReviewComment', ...this.comment(note), state: note.pending ? 'PENDING' : 'SUBMITTED' }
          : { __typename: 'IssueComment', ...this.comment(note) } });
    }
    if (name === 'MoreOpen') return ok({ found: this.search(v.q, v.after) });
    if (name === 'Plans') return ok({ plans: this.plans(v.plans) });
    if (name === 'Details') return ok({ found: v.ids.map((id: string) => {
      const pull = this.pulls.find((p) => `PR_${p.number}` === id);
      return pull === undefined ? null : { id, url: `https://github.com/${pull.repo}/pull/${pull.number}`, number: pull.number, title: pull.title, author: { login: pull.author }, repository: { nameWithOwner: pull.repo }, comments: this.comments(pull.number, 30, null), reviews: this.reviews(pull.number, 30, null), reviewThreads: this.threads(pull.number, null) };
    }) });
    if (name === 'MoreComments') return ok({ found: { comments: this.comments(Number(v.id.slice(3)), 100, v.before) } });
    if (name === 'MoreReviews') return ok({ found: { reviews: this.reviews(Number(v.id.slice(3)), 30, v.before) } });
    if (name === 'MoreReviewComments') return ok({ found: { comments: this.lines(Number(v.id.split('_')[1]), 100, v.after) } });
    if (name === 'ReviewThreads') {
      const pull = this.pulls.find((p) => p.number === v.number && p.repo.toLowerCase() === `${v.owner}/${v.name}`.toLowerCase());
      if (pull === undefined) return ok({ found: null });
      return ok({ found: { pullRequest: { reviewThreads: this.threads(pull.number, v.after ?? null) } } });
    }
    if (name === 'ResolveThread') {
      const root = this.threadNode(v.id);
      if (root === undefined) return { data: { resolveReviewThread: null }, errors: [{ type: 'NOT_FOUND', path: ['resolveReviewThread'], message: 'Could not resolve to a node.' }] };
      this.resolved.add(root.id);
      return ok({ resolveReviewThread: { thread: { id: v.id, isResolved: true } } });
    }
    const subject = this.noteNode(v.id);
    if (subject === undefined) return { data: { addReaction: null }, errors: [{ type: 'NOT_FOUND', path: ['addReaction'], message: 'Could not resolve to a node.' }] };
    if (name === 'AddEyes' && this.eyes(subject) === 0) this.react(subject, 'EYES');
    if (name === 'RemoveEyes') subject.reactions = subject.reactions.filter((r) => !(r.content === 'EYES' && r.user === ACCOUNT));
    return ok({});
  }

  // ---------------------------------------------------------------------------------------------------------- REST

  private readonly json = (n: Note) => ({ id: n.id, html_url: this.url(n), user: { login: n.user, type: 'User' }, body: n.body, ...(n.kind === 'line' && n.thread !== undefined ? { in_reply_to_id: n.thread } : {}) });

  private async rest(request: Request, url: URL): Promise<Response> {
    if (url.pathname === '/user') return Response.json({ login: ACCOUNT, type: 'User' });
    const [, repo, path] = /^\/repos\/([^/]+\/[^/]+)(\/.*)$/.exec(url.pathname) ?? [];
    if (repo === undefined || path === undefined || !this.visible(repo)) return notFound();
    const body = async () => (await request.json() as { body: string }).body;
    const comments = /^\/(issues|pulls)\/(\d+)\/comments$/.exec(path);
    const replies = /^\/pulls\/(\d+)\/comments\/(\d+)\/replies$/.exec(path);
    const one = /^\/(issues|pulls)\/comments\/(\d+)$/.exec(path);
    if (request.method === 'POST' && comments?.[1] === 'issues') return Response.json(this.json(this.note({ on: Number(comments[2]), text: await body() })), { status: 201 });
    if (request.method === 'POST' && replies !== null) {
      const top = this.notes.find((n) => n.kind === 'line' && n.id === Number(replies[2]));
      // "Replies to replies are not supported."
      return top === undefined || top.thread !== undefined ? notFound() : Response.json(this.json(this.note({ on: Number(replies[1]), text: await body(), kind: 'line', thread: top.id })), { status: 201 });
    }
    if (request.method === 'PATCH' && one !== null) {
      const note = this.notes.find((n) => n.id === Number(one[2]) && n.kind === (one[1] === 'pulls' ? 'line' : 'conversation'));
      if (note === undefined || note.user !== ACCOUNT) return notFound();
      this.edit(note, await body());
      return Response.json(this.json(note));
    }
    if (request.method === 'GET' && comments !== null) return this.page(request, url, this.notes.filter((n) => n.kind === (comments[1] === 'pulls' ? 'line' : 'conversation') && n.pull === Number(comments[2])).map(this.json));
    return notFound();
  }

  /** One page, with the link to the next and an etag; unchanged since the etag asked about, 304. */
  private page(request: Request, url: URL, all: ReadonlyArray<object>): Response {
    const size = Math.min(Number(url.searchParams.get('per_page') ?? '30'), this.pageSize);
    const page = Number(url.searchParams.get('page') ?? '1');
    const body = JSON.stringify(all.slice((page - 1) * size, page * size));
    const headers = new Headers({ 'content-type': 'application/json', etag: `"${Bun.hash(body).toString(36)}"` });
    if (all.length > page * size) {
      const next = new URL(url);
      next.searchParams.set('page', String(page + 1));
      headers.set('link', `<${next.toString()}>; rel="next", <${next.toString()}>; rel="last"`);
    }
    return request.headers.get('if-none-match') === headers.get('etag') ? new Response(null, { status: 304, headers }) : new Response(body, { headers });
  }
}

const notFound = () => Response.json({ message: 'Not Found' }, { status: 404 });
