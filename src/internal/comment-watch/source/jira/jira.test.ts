import { expect, test } from 'bun:test';
import { Array as EffectArray, Effect, Option } from 'effect';
import { requestReopensDiscussion } from '../../fakes/reopened-discussion.test';
import { answersThroughSlackHarness } from '../../fakes/slack-harness-watch.test';
import type { ISiteSession, SiteRequest } from '../confluence-page/session';
import type { ThreadSnapshot } from '../interface';
import { KEPT_OPEN } from '../kept-open';
import { JiraSource, jiraText } from './impl';

const NULL = Option.getOrNull(Option.none());
const UNDEFINED = Option.getOrUndefined(Option.none());
const link = 'https://company.atlassian.net/projects/PRJ';
const settings = { kind: 'jira', link, watchId: 'watch', generation: 'generation' } as const;
const date = (offset: number) => new Date(Date.now() + offset * 1000).toISOString();
const text = (value: string) => ({ type: 'text', text: value });
const doc = (value: string) => ({ type: 'doc', content: [{ type: 'paragraph', content: [text(value)] }] });
const author = { accountId: 'visitor', displayName: 'Anyone' };
const visibility = { type: 'group', identifier: 'group-id', value: 'Restricted' };
const row = (id: string, value: string) => ({ id, body: doc(value), created: date(10), author });

class JiraSite implements ISiteSession {
  readonly first = row('1', 'For the public');
  readonly restricted = { ...row('2', 'A private detail'), visibility };
  readonly request = (request: SiteRequest) => this.respond(request);
  readonly original = { ...row('3', '@clanker check'), visibility };
  readonly public = row('4', '@clanker question');
  readonly writes: unknown[] = [];
  /** Comments added after the four above, the public ones on a service desk among them. */
  readonly more: ReturnType<typeof row>[] = [];
  readonly publicReplies = new Set<string>();
  ticketReads = 0;
  readonly project = { id: '22', key: 'PRJ', name: 'Product', projectTypeKey: 'software' };
  readonly fields = { created: date(-100), updated: date(-30), summary: 'Summary', description: doc('Description'), project: this.project };
  readonly changes: { created: number; items: { to: string }[] }[] = [];
  currentProject = '22';
  lost = false;
  visible = true;
  *respond({ path, maybeBody }: SiteRequest) {
    const ok = (json: unknown) => ({ json, status: 200, text: '' });
    if (path.endsWith('/myself')) return ok({ accountId: 'me' });
    if (path.endsWith('/project/PRJ')) return ok(this.project);
    const issue = { id: '42', key: 'PRJ-7', fields: this.fields };
    if (path.endsWith('/changelog/bulkfetch')) {
      expect(Option.getOrThrow(maybeBody)).toMatchObject({ fieldIds: ['project'], issueIdsOrKeys: ['42'] });
      return ok({ issueChangeLogs: [{ issueId: '42', changeHistories: this.changes }] });
    }
    if (path.endsWith('/search/jql')) {
      expect(Option.getOrThrow(maybeBody)).toMatchObject({ jql: 'project = 22 ORDER BY id ASC' });
      return ok({ isLast: true, issues: this.visible ? [issue] : [] });
    }
    if (path.startsWith('/rest/api/3/issue/42?')) {
      this.ticketReads += 1;
      return ok({ ...issue, fields: { ...this.fields, project: { ...this.project, id: this.currentProject } } });
    }
    const internal = { id: '3', author, public: false, body: '@clanker check' };
    if (path.startsWith('/rest/servicedeskapi/request/42/comment?')) return ok({ start: 0, isLastPage: true, values: [internal, ...this.more.map((r) => ({ ...internal, id: r.id, public: this.publicReplies.has(r.id) }))] });
    if (path === '/rest/servicedeskapi/request/42/comment/3') return ok(internal);
    if (path.includes('/comment?')) {
      const startAt = Number(new URL(path, link).searchParams.get('startAt'));
      const comments = this.project.projectTypeKey === 'service_desk'
        ? [{ ...row('3', '@clanker check'), created: this.original.created }, this.public, ...this.more]
        : [this.first, this.restricted, this.original, this.public, ...this.more];
      if (this.lost) return { status: 403, json: NULL, text: 'never disclose me' };
      return ok({ startAt, comments: comments.slice(startAt, startAt + 2), total: comments.length });
    }
    if (path.endsWith('/comment/3')) return ok(this.project.projectTypeKey === 'service_desk'
      ? { ...row('3', '@clanker check'), jsdPublic: false } : this.original);
    const added = EffectArray.findFirst(this.more, ({ id }) => path === `/rest/api/3/issue/42/comment/${id}`);
    if (Option.isSome(added)) return ok(added.value);
    if (path.endsWith('/comment')) {
      const body = Option.getOrThrow(maybeBody);
      this.writes.push({ path, body });
      return ok({ ...row(String(4 + this.writes.length), 'answer'), ...(typeof body === 'object' ? body : {}), author: { ...author, accountId: 'me' } });
    }
    throw new Error(path);
  }
}

test('Jira reads only the original audience and preserves its group identifier, including on follow-ups', async () => {
  const site = new JiraSite();
  const source = new JiraSource({ watch: settings, tag: 'clanker', session: site });
  await Effect.runPromise(Effect.gen(function* () {
    const baseline = yield* source.newSince(Option.none());
    site.fields.updated = date(20);
    const { events } = yield* source.newSince(Option.some(baseline.cursor));
    expect(events).toHaveLength(2);
    const request = Option.getOrThrow(EffectArray.findFirst(events, (e) => e.event.post === '3')).event;
    const other = Option.getOrThrow(EffectArray.findFirst(events, (e) => e.event.post === '4')).event;
    expect(Option.map(Option.fromNullOr(request.conversation), (c) => c.map((p) => p.text))).toEqual(Option.some(['PRJ-7 Summary\nDescription', 'A private detail', '@clanker check']));
    expect(JSON.stringify(other)).not.toContain('private detail');
    expect(other.target).not.toEqual(request.target);
    const restricted = yield* Effect.result(Effect.gen(() => Option.getOrThrow(source.images)(request)));
    expect(restricted._tag === 'Failure' && restricted.failure._tag).toBe('Refused');
    expect(site.writes).toEqual([]);
    yield* source.reply(request, '🤖: answer');
    expect(site.writes).toEqual([{ path: '/rest/api/3/issue/42/comment', body: { visibility, body: { ...doc('🤖: answer'), version: 1 } } }]);
    site.original.visibility = { ...visibility, identifier: 'other' };
    expect((yield* Effect.result(Effect.gen(() => source.reply(request, 'no'))))._tag).toBe('Failure');
    site.original.visibility = visibility;
    site.currentProject = 'different';
    expect((yield* Effect.result(Effect.gen(() => Option.getOrThrow(source.authorize)(request))))._tag).toBe('Failure');
    site.currentProject = '22';
    site.changes.push({ created: Date.now() + 30_000, items: [{ to: '22' }] });
    expect((yield* source.newSince(Option.some(baseline.cursor))).events).toHaveLength(0);
    expect((yield* Effect.result(Effect.gen(() => Option.getOrThrow(source.authorize)(request))))._tag).toBe('Failure');
    site.changes.length = 0;
    site.lost = true;
    const result = yield* Effect.result(Effect.gen(() => source.reply(request, 'no')));
    expect(result._tag).toBe('Failure');
    expect(JSON.stringify(result)).not.toContain('never disclose me');
    expect(site.writes).toHaveLength(1);
  }));
});

test('Jira Service Management sends an internal reply and skips an unknown audience', async () => {
  const site = new JiraSite();
  site.project.projectTypeKey = 'service_desk';
  const source = new JiraSource({ watch: settings, tag: 'clanker', session: site });
  await Effect.runPromise(Effect.gen(function* () {
    const baseline = yield* source.newSince(Option.none());
    site.fields.updated = date(20);
    const { events } = yield* source.newSince(Option.some(baseline.cursor));
    expect(events).toHaveLength(1);
    yield* source.reply(Option.getOrThrow(EffectArray.head(events)).event, '🤖: answer');
    expect(site.writes).toEqual([{ path: '/rest/servicedeskapi/request/42/comment', body: { public: false, body: '🤖: answer' } }]);
  }));
});

const watched = (site: JiraSite) => new JiraSource({ watch: settings, tag: 'clanker', session: site });
const textsOf = (threads: ReadonlyArray<ThreadSnapshot>) => threads.map(({ posts }) => posts.map((post) => post.text));

test('a Jira ticket is one thread, closed from the start, which `clanker COMPLETE` settles and leaves open', async () => {
  const site = new JiraSite();
  site.more.push(row('6', 'clanker COMPLETE'), { ...row('7', 'clanker COMPLETE'), created: date(-50) });
  const source = watched(site);
  await Effect.runPromise(Effect.gen(function* () {
    const baseline = yield* source.newSince(Option.none());
    expect(baseline).toMatchObject({ threads: [], settles: [] });
    site.fields.updated = date(-10);
    const { events, settles, threads } = yield* source.newSince(Option.some(baseline.cursor));
    // The comments a group alone reads are never in a thread with the others.
    expect(textsOf(threads)).toEqual([['clanker COMPLETE', 'For the public', '@clanker question', 'clanker COMPLETE'], ['A private detail', '@clanker check']]);
    expect(threads.map(({ closed }) => closed)).toEqual([true, true]);
    expect(events.map(({ conversation }) => conversation).sort()).toEqual(threads.map(({ conversation }) => conversation).sort());
    // One from before the ticket was watched settles nothing.
    expect(settles.map(({ discussion, said }) => ({ discussion, said }))).toEqual([{ discussion: Option.getOrThrow(EffectArray.head(threads)).discussion, said: 'clanker COMPLETE' }]);
    const signal = Option.getOrThrow(EffectArray.head(settles));
    expect(yield* source.settle(signal)).toEqual({ settled: KEPT_OPEN });
    expect(site.writes).toEqual([]);
    expect(yield* source.noticePlace(signal)).toEqual(Option.some({ ref: signal.ref, opening: Option.some(signal.url) }));
    yield* source.reply({ ref: signal.ref }, '🤖: notice');
    expect(site.writes).toEqual([{ path: '/rest/api/3/issue/42/comment', body: { body: { ...doc('🤖: notice'), version: 1 } } }]);
  }));
});

test('every poll gives the threads of a Jira ticket that did not change, which is read again only after a restart', async () => {
  const site = new JiraSite();
  const source = watched(site);
  await Effect.runPromise(Effect.gen(function* () {
    const baseline = yield* source.newSince(Option.none());
    site.fields.updated = date(-10);
    const read = yield* source.newSince(Option.some(baseline.cursor));
    expect(read.threads).toHaveLength(2);
    const { ticketReads } = site;
    const again = yield* source.newSince(Option.some(read.cursor));
    expect(again.threads).toEqual(read.threads);
    expect(again.events).toEqual([]);
    expect(site.ticketReads).toBe(ticketReads);
    const restarted = watched(site);
    expect((yield* restarted.newSince(Option.some(again.cursor))).threads).toEqual(read.threads);
    expect(site.ticketReads).toBe(ticketReads + 1);
    site.visible = false;
    expect((yield* source.newSince(Option.some(again.cursor))).threads).toEqual([]);
  }));
});

test("a service desk ticket's internal notes and public replies are two threads, each settled and answered on its own", async () => {
  const site = new JiraSite();
  site.project.projectTypeKey = 'service_desk';
  site.more.push(row('8', '@clanker customer question'), row('9', 'clanker COMPLETE'));
  site.publicReplies.add('8');
  const source = watched(site);
  await Effect.runPromise(Effect.gen(function* () {
    const baseline = yield* source.newSince(Option.none());
    site.fields.updated = date(-10);
    const { settles, threads } = yield* source.newSince(Option.some(baseline.cursor));
    expect(textsOf(threads)).toEqual([['@clanker check', 'clanker COMPLETE'], ['@clanker customer question']]);
    expect(settles.map(({ discussion }) => discussion)).toEqual([Option.getOrThrow(EffectArray.head(threads)).discussion]);
    yield* source.reply({ ref: Option.getOrThrow(EffectArray.head(settles)).ref }, '🤖: notice');
    expect(site.writes).toEqual([{ path: '/rest/servicedeskapi/request/42/comment', body: { public: false, body: '🤖: notice' } }]);
  }));
});

test('a request on a Jira ticket opens its discussion again where it was written after every settle there, and no other audience counts', async () => {
  const site = new JiraSite();
  site.more.push({ ...row('20', 'clanker COMPLETE'), created: date(20) }, { ...row('21', '@clanker between'), created: date(30) },
    { ...row('22', 'clanker COMPLETE'), created: date(40) }, { ...row('23', '@clanker after'), created: date(50) });
  const source = watched(site);
  await Effect.runPromise(Effect.gen(function* () {
    const baseline = yield* source.newSince(Option.none());
    site.fields.updated = date(-10);
    const { events } = yield* source.newSince(Option.some(baseline.cursor));
    expect(events.map(({ event, reopens }) => ({ text: event.text, reopens }))).toEqual([
      { text: '@clanker question', reopens: false }, { text: '@clanker between', reopens: false }, { text: '@clanker after', reopens: true },
      { text: '@clanker check', reopens: true },
    ]);
  }));
});

test('a new request on a settled Jira ticket opens it again and is answered, and the ticket can be settled again', async () => {
  const site = new JiraSite();
  for (const comment of [site.original, site.public]) comment.body = doc('For people');
  site.more.push({ ...row('30', 'What the ticket is about'), created: date(-50) });
  let id = 30;
  const add = ({ text, at }: { readonly text: string; readonly at: number }) => {
    id += 1;
    site.more.push({ ...row(String(id), text), created: date(at) });
    site.fields.updated = date(at + id);
  };
  await requestReopensDiscussion({
    source: () => watched(site),
    ask: ({ text, at }) => add({ text: `@clanker ${text}`, at }),
    settle: (at) => add({ text: 'clanker COMPLETE', at }),
    holding: (text) => site.writes.map((write) => JSON.stringify(write)).filter((write) => write.includes(text)),
  });
}, 60_000);

test('Atlassian document paragraphs preserve multiline replies and ignore quoted and code mentions', () => {
  expect(jiraText({ type: 'doc', content: [
    { type: 'blockquote', content: [text('@clanker')] }, { type: 'codeBlock', content: [text('@clanker')] },
    { type: 'paragraph', content: [{ ...text('@clanker'), marks: [NULL, { type: 'code' }] }] },
  ] }).trim()).toBe('');
  expect(jiraText({ type: 'paragraph', content: [{ type: 'mention', attrs: { text: '@Clanker' } }, text(' hello')] })).toBe('@Clanker hello');
  expect(jiraText(NULL)).toBe('');
  expect(jiraText(UNDEFINED)).toBe('');
  expect(jiraText('plain')).toBe('');
  expect(jiraText({ type: 'mention', attrs: NULL })).toBe('');
  expect(jiraText({ type: 'paragraph', content: [text('a'), { type: 'hardBreak' }, text('b')] })).toBe('a\nb');
});

test('a request on a Jira ticket is answered through a Slack harness, and so is the approval of its plan', async () => {
  const site = new JiraSite();
  for (const comment of [site.original, site.public]) comment.body = doc('For people');
  await answersThroughSlackHarness({
    source: () => new JiraSource({ watch: settings, tag: 'clanker', session: site }),
    comment: (text) => { site.more.push(row('20', `@clanker ${text}`)); site.fields.updated = date(10); },
    approve: (plan) => {
      site.more.push({ ...row('5', `🤖: **Plan**\n- ${plan}`), created: date(40), author: { ...author, accountId: 'me' } },
        { ...row('21', 'clanker APPROVED'), created: date(50) });
      site.fields.updated = date(50);
    },
    holding: (text) => site.writes.map((write) => JSON.stringify(write)).filter((write) => write.includes(text)),
    later: () => {},
  });
}, 60_000);
