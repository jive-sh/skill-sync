import { expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Effect } from 'effect';
import { HttpClient } from 'effect/http';
import { FakeService } from './fakes/fake-fetch.test';
import { GoogleDocs } from './google-docs';

const project = import.meta.dir + '/../../..';
const docSource = { kind: 'google-doc', document: 'doc-1', tabs: [{ tab: 't.1', project: 'project-1' }], tokenCommand: ['/bin/false'] };

test.skipIf(process.platform === 'win32')('the same running daemon reloads serialized watch commands and preserves unrelated settings', async () => {
  const home = mkdtempSync(join(tmpdir(), 'ss-'));
  const dir = join(home, '.jive');
  mkdirSync(dir);
  mkdirSync(join(home, 'bin'));
  const settings = join(dir, 'skill-sync.json');
  const env = { ...process.env, HOME: home, PATH: join(home, 'bin') + ':' + process.env['PATH'] };
  const original = { endpoint: 'https://example.invalid', machine: 'scratch', exclude: ['keep'] };
  const oldPairs = { kind: 'github-pull-requests', repositories: ['Owner/One', 'Owner/Two'], authors: ['Alice', 'Bob'], project: 'project-1' };
  writeFileSync(settings, JSON.stringify({ ...original, commentWatch: { tag: 'agent', sources: [docSource, oldPairs] } }), { mode: 0o600 });
  writeFileSync(join(dir, 'comment-watch-t3.json'), JSON.stringify({ commentRouters: { 'project-1': 'https://example.invalid/t3' } }));
  writeFileSync(join(home, 'bin', 'gh'), '#!/bin/sh\nexit 1\n', { mode: 0o700 });
  const daemon = Bun.spawn([process.execPath, 'src/daemons/skill-sync-daemon.ts'], { cwd: project, env, stdout: 'ignore', stderr: 'ignore' });
  const cli = async (...args: string[]) => {
    const child = Bun.spawn([process.execPath, 'src/entrypoints/skill-sync.ts', ...args], { cwd: project, env, stdout: 'pipe', stderr: 'pipe' });
    const [code, out, err] = await Promise.all([child.exited, child.stdout.text(), child.stderr.text()]);
    return { code, out, err };
  };
  try {
    let status = await cli('watching', '--json');
    for (let retries = 0; status.code !== 0 && retries < 30; retries++) {
      await Bun.sleep(100);
      status = await cli('watching', '--json');
    }
    expect(status).toMatchObject({ code: 0, out: expect.stringContaining('doc-1') });
    const edits = await Promise.all([
      cli('watch', 'pr', 'owner/three', 'carol', 'project-1'),
      cli('unwatch', 'pr', 'owner/one', 'alice'),
      cli('unwatch', 'doc', 'doc-1'),
    ]);
    expect(edits.map(({ code, err }) => ({ code, err }))).toEqual(Array.from({ length: 3 }, () => ({ code: 0, err: '' })));
    expect(await cli('--compgen', 'unwatch', 'pr', 'owner/one', '')).toMatchObject({ code: 0, out: 'Bob\n' });
    expect(await cli('--compgen', 'watch', 'pr', 'Owner/Two', '')).toMatchObject({ code: 0, out: 'Alice\nBob\n' });
    expect(await cli('--compgen', 'unwatch', 'doc', '')).toMatchObject({ code: 0, out: '' });
    expect(await cli('watching', '--json')).toMatchObject({ code: 0, out: expect.stringContaining('owner/three') });
    expect(await cli('watch', 'pr', 'OWNER/THREE', 'CAROL', 'project-1')).toMatchObject({ code: 0, out: expect.stringContaining('Already configured') });
    expect(await cli('watch', 'pr', 'bad/repository/name', 'carol', 'project-1')).toMatchObject({ code: 1 });
    const raw = JSON.parse(readFileSync(settings, 'utf8'));
    expect(raw).toMatchObject({ ...original, commentWatch: { tag: 'agent', google: { tokenCommand: ['/bin/false'] } } });
    expect(raw.commentWatch.sources).toHaveLength(3);
    expect(await cli('watch', 'pr', 'OWNER/TWO', 'ALICE', 'project-2')).toMatchObject({ code: 0 });
    const moved = JSON.parse(readFileSync(settings, 'utf8'));
    expect(moved.commentWatch.sources).toEqual(expect.arrayContaining([
      { ...oldPairs, repositories: ['Owner/Two'], project: 'project-2' },
      { ...oldPairs, repositories: ['Owner/One'], authors: ['Bob'] },
      { ...oldPairs, repositories: ['owner/three'], authors: ['carol'] },
    ]));
    expect(daemon.exitCode).toBeNull();
  } finally {
    daemon.kill();
    await daemon.exited;
    rmSync(home, { recursive: true, force: true });
  }
}, 45_000);

test('the configured sign-in lists all Drive pages and checks a Doc with one comment-capable read', async () => {
  const home = mkdtempSync(join(tmpdir(), 'ss-google-'));
  const settingsFile = join(home, 'skill-sync.json');
  writeFileSync(settingsFile, JSON.stringify({ commentWatch: { sources: [], google: { tokenCommand: [process.execPath, '-e', "console.log('token-1')"], quotaProject: 'test-project' } } }));
  const google = new GoogleDocs({ home, settingsFile });
  const drive = new FakeService('https://www.googleapis.com', async (request) => {
    const url = new URL(request.url);
    expect(url.pathname).toBe('/drive/v3/files');
    expect(url.searchParams.get('q')).toBe("mimeType = 'application/vnd.google-apps.document' and trashed = false");
    expect(request.headers.get('x-goog-user-project')).toBe('test-project');
    return url.searchParams.has('pageToken') ? Response.json({ files: [{ id: 'second', name: 'Second' }] })
      : Response.json({ nextPageToken: 'next', files: [{ id: 'first', name: 'First' }] });
  });
  const docs = new FakeService('https://docs.googleapis.com', async (request) => {
    const url = new URL(request.url);
    expect(url.searchParams.get('commentsViewMode')).toBe('COMMENTS_VIEW_MODE_INCLUDED');
    if (url.pathname.endsWith('/hidden')) return new Response(null, { status: 403 });
    return Response.json({ title: 'First', commentsViewMode: 'COMMENTS_VIEW_MODE_INCLUDED', tabs: [
      { tabProperties: { tabId: 't.root', title: 'Root' }, childTabs: [{ tabProperties: { tabId: 't.child', title: 'Child' } }] },
    ] });
  });
  try {
    expect(await Effect.runPromise(Effect.provideService(Effect.gen(() => google.list()), HttpClient.HttpClient, drive.client()))).toEqual([
      { id: 'first', name: 'First' }, { id: 'second', name: 'Second' },
    ]);
    expect(drive.requests).toHaveLength(2);
    expect(await Effect.runPromise(Effect.provideService(Effect.gen(() => google.read('first')), HttpClient.HttpClient, docs.client()))).toEqual({
      title: 'First', tabs: [{ id: 't.root', path: 'Root' }, { id: 't.child', path: 'Root › Child' }],
    });
    expect(docs.requests).toHaveLength(1);
    const hidden = Effect.provideService(Effect.gen(() => google.read('hidden')), HttpClient.HttpClient, docs.client());
    expect(await Effect.runPromise(Effect.result(hidden))).toMatchObject({ _tag: 'Failure', failure: expect.stringContaining("isn't allowed") });
    expect(docs.requests).toHaveLength(2);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});
