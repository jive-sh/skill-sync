import { expect, test } from 'bun:test';
import { Effect, Option } from 'effect';
import type { ISiteSession, SiteRequest } from '../confluence-page/session';
import { ProjectSource } from './impl';
import { JiraProject, jiraText } from './jira';

const link = 'https://company.atlassian.net/projects/PRJ';
const settings = { kind: 'project', link, project: 'team', watchId: 'watch', generation: 'generation' } as const;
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
    if (path.startsWith('/rest/api/3/issue/42?')) return ok({ ...issue, fields: { ...this.fields, project: { ...this.project, id: this.currentProject } } });
    const internal = { id: '3', author, public: false, body: '@clanker check' };
    if (path.startsWith('/rest/servicedeskapi/request/42/comment?')) return ok({ start: 0, isLastPage: true, values: [internal] });
    if (path === '/rest/servicedeskapi/request/42/comment/3') return ok(internal);
    if (path.includes('/comment?')) {
      const startAt = Number(new URL(path, link).searchParams.get('startAt'));
      const comments = this.project.projectTypeKey === 'service_desk'
        ? [{ ...row('3', '@clanker check'), created: this.original.created }, this.public]
        : [this.first, this.restricted, this.original, this.public];
      if (this.lost) return { status: 403, json: null, text: 'never disclose me' };
      return ok({ startAt, comments: comments.slice(startAt, startAt + 2), total: comments.length });
    }
    if (path.endsWith('/comment/3')) return ok(this.project.projectTypeKey === 'service_desk'
      ? { ...row('3', '@clanker check'), jsdPublic: false } : this.original);
    if (path.endsWith('/comment')) {
      const body = Option.getOrThrow(maybeBody);
      this.writes.push({ path, body });
      return ok({ ...row('5', 'answer'), ...(typeof body === 'object' ? body : {}), author: { ...author, accountId: 'me' } });
    }
    throw new Error(path);
  }
}

test('Jira reads only the original audience and preserves its group identifier, including on follow-ups', async () => {
  const site = new JiraSite();
  const source = new ProjectSource(settings, 'clanker', new JiraProject(new URL(link), site));
  await Effect.runPromise(Effect.gen(function* () {
    const baseline = yield* source.newSince(Option.none());
    site.fields.updated = date(20);
    const { events } = yield* source.newSince(Option.some(baseline.cursor));
    expect(events).toHaveLength(2);
    const request = events.find((e) => e.event.post === '3')!.event;
    const other = events.find((e) => e.event.post === '4')!.event;
    expect(request.conversation?.map((p) => p.text)).toEqual(['PRJ-7 Summary\nDescription', 'A private detail', '@clanker check']);
    expect(JSON.stringify(other)).not.toContain('private detail');
    expect(other.target).not.toEqual(request.target);
    const restricted = yield* Effect.result(Effect.gen(() => source.images(request)));
    expect(restricted._tag === 'Failure' && restricted.failure._tag).toBe('Refused');
    expect(site.writes).toEqual([]);
    yield* source.reply(request, '🤖: answer');
    expect(site.writes).toEqual([{ path: '/rest/api/3/issue/42/comment', body: { visibility, body: { ...doc('🤖: answer'), version: 1 } } }]);
    site.original.visibility = { ...visibility, identifier: 'other' };
    expect((yield* Effect.result(Effect.gen(() => source.reply(request, 'no'))))._tag).toBe('Failure');
    site.original.visibility = visibility;
    site.currentProject = 'different';
    expect((yield* Effect.result(Effect.gen(() => source.authorize(request))))._tag).toBe('Failure');
    site.currentProject = '22';
    site.changes.push({ created: Date.now() + 30_000, items: [{ to: '22' }] });
    expect((yield* source.newSince(Option.some(baseline.cursor))).events).toHaveLength(0);
    expect((yield* Effect.result(Effect.gen(() => source.authorize(request))))._tag).toBe('Failure');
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
  const source = new ProjectSource(settings, 'clanker', new JiraProject(new URL(link), site));
  await Effect.runPromise(Effect.gen(function* () {
    const baseline = yield* source.newSince(Option.none());
    site.fields.updated = date(20);
    const { events } = yield* source.newSince(Option.some(baseline.cursor));
    expect(events).toHaveLength(1);
    yield* source.reply(events[0]!.event, '🤖: answer');
    expect(site.writes).toEqual([{ path: '/rest/servicedeskapi/request/42/comment', body: { public: false, body: '🤖: answer' } }]);
  }));
});

test('Atlassian document paragraphs preserve multiline replies and ignore quoted and code mentions', () => {
  expect(jiraText({ type: 'doc', content: [
    { type: 'blockquote', content: [text('@clanker')] }, { type: 'codeBlock', content: [text('@clanker')] },
    { type: 'paragraph', content: [{ ...text('@clanker'), marks: [{ type: 'code' }] }] },
  ] }).trim()).toBe('');
  expect(jiraText({ type: 'paragraph', content: [{ type: 'mention', attrs: { text: '@Clanker' } }, text(' hello')] })).toBe('@Clanker hello');
});
