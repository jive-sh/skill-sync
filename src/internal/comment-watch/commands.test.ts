import { expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Effect, Option, Record } from 'effect';
import { HttpClient } from 'effect/http';
import { FakeService } from '../fakes/fake-fetch.test';
import { GoogleDocs } from './google-docs';

const project = import.meta.dir + '/../../..';
const docSource = { kind: 'google-doc', document: 'doc-1', tabs: ['t.1'], tokenCommand: ['/bin/false'] };

function startDaemon(home: string) {
  const baseEnv = Record.getSomes(Record.map(process.env, Option.fromUndefinedOr));
  const env = { ...baseEnv, HOME: home, PATH: join(home, 'bin') + ':' + Option.getOrElse(Record.get(baseEnv, 'PATH'), () => '') };
  const daemon = Bun.spawn([process.execPath, 'src/daemons/skill-sync-daemon.ts'], { cwd: project, env, stdout: 'pipe', stderr: 'pipe' });
  const errors = daemon.stderr.text();
  /** Everything the daemon logged that is not an error, once it has exited. */
  const said = daemon.stdout.text();
  const cli = async (...args: string[]) => {
    const child = Bun.spawn([process.execPath, 'src/entrypoints/skill-sync.ts', ...args], { cwd: project, env, stdout: 'pipe', stderr: 'pipe' });
    const [code, out, err] = await Promise.all([child.exited, child.stdout.text(), child.stderr.text()]);
    return { code, out, err };
  };
  const watching = async () => {
    let status = await cli('watching', '--json');
    for (let retries = 0; status.code !== 0 && Option.isNone(Option.fromNullOr(daemon.exitCode)) && retries < 30; retries++) {
      await Bun.sleep(100);
      status = await cli('watching', '--json');
    }
    return status;
  };
  const stop = async () => {
    daemon.kill();
    await daemon.exited;
    rmSync(home, { recursive: true, force: true });
    return errors;
  };
  return { daemon, cli, watching, stop, said };
}

const harnesses = { t3: { kind: 't3', project: 'project-1' }, reviewer: { kind: 'slack', channel: 'CWORK', botUser: 'UREVIEWER' } };
const notWatching = (reason: string) => ({ state: 'not watching', reason: expect.stringContaining(reason) });

for (const { file, watch, reason, stopped, status: expected } of [
  { file: 'skill-sync.json', watch: { harnesses, commentWatch: { harness: 't3', sources: 'invalid' } }, reason: 'sources', stopped: 'comment watch', status: notWatching('sources') },
  {
    file: 'skill-sync.jsonc',
    watch: {
      harnesses, commentWatch: { harness: 't3', sources: [docSource] },
      pullRequestWatch: { rules: [{
        id: 'mine', organization: 'example', needsMyReview: true, destination: 'missing',
        brief: { skill: 'pr-brief', harness: 't3' },
      }] },
    },
    // Comment watch says only what stops comment watch.
    reason: 'destination missing', stopped: 'PR Watch',
    status: { ...notWatching('names no Comment Router'), prWatch: notWatching('destination missing') },
  },
]) {
  test.skipIf(process.platform === 'win32')(`invalid watch settings in ${file} stop only the watches`, async () => {
    const home = mkdtempSync(join(tmpdir(), 'ss-'));
    const dir = join(home, '.jive');
    mkdirSync(dir);
    const settings = join(dir, file);
    writeFileSync(settings, JSON.stringify({ endpoint: 'https://example.invalid', ...watch }));
    const { daemon, cli, watching, stop } = startDaemon(home);
    let log: string;
    try {
      const status = await watching();
      expect(status.code).toBe(0);
      expect(JSON.parse(status.out)).toMatchObject(expected);
      expect(await cli('list')).toMatchObject({ code: 1, err: expect.stringContaining('this machine is signed out') });
      expect(Option.fromNullOr(daemon.exitCode)).toEqual(Option.none());
      expect(existsSync(join(dir, 'comment-watch', 'comment-watch.db'))).toBeFalse();
      expect(existsSync(join(dir, 'pr-watch', 'watch.db'))).toBeFalse();
    } finally {
      log = await stop();
    }
    const stops = stopped + ': ' + settings;
    expect(log).toContain(stops);
    // The reason can continue on the next line.
    expect(log.slice(log.indexOf(stops))).toContain(reason);
  }, 45_000);
}

test.skipIf(process.platform === 'win32')('the same running daemon reloads serialized watch commands and preserves unrelated settings', async () => {
  const home = mkdtempSync(join(tmpdir(), 'ss-'));
  const dir = join(home, '.jive');
  mkdirSync(dir);
  mkdirSync(join(home, 'bin'));
  const settings = join(dir, 'skill-sync.json');
  const original = { endpoint: 'https://example.invalid', exclude: ['keep'], harnesses };
  const pairs = { kind: 'github-pull-requests', repositories: ['Owner/One', 'Owner/Two'], authors: ['Alice', 'Bob'] };
  writeFileSync(settings, JSON.stringify({ ...original, commentWatch: { tag: 'agent', harness: 't3', sources: [docSource, pairs] } }), { mode: 0o600 });
  writeFileSync(join(dir, 'comment-watch-t3.json'), JSON.stringify({ commentRouters: { 'project-1': 'https://example.invalid/t3' } }));
  writeFileSync(join(home, 'bin', 'gh'), '#!/bin/sh\nexit 1\n', { mode: 0o700 });
  const { daemon, cli, watching, stop } = startDaemon(home);
  try {
    const status = await watching();
    expect(status).toMatchObject({ code: 0, out: expect.stringContaining('doc-1') });
    const edits = await Promise.all([
      cli('watch', 'pr', 'owner/three', 'carol'),
      cli('unwatch', 'pr', 'owner/one', 'alice'),
      cli('unwatch', 'doc', 'doc-1'),
    ]);
    expect(edits.map(({ code, err }) => ({ code, err }))).toEqual(Array.from({ length: 3 }, () => ({ code: 0, err: '' })));
    expect(await cli('--compgen', 'unwatch', 'pr', 'owner/one', '')).toMatchObject({ code: 0, out: 'Bob\n' });
    expect(await cli('--compgen', 'watch', 'pr', 'Owner/Two', '')).toMatchObject({ code: 0, out: 'Alice\nBob\n' });
    expect(await cli('--compgen', 'unwatch', 'doc', '')).toMatchObject({ code: 0, out: '' });
    expect(await cli('watching', '--json')).toMatchObject({ code: 0, out: expect.stringContaining('owner/three') });
    expect(await cli('watch', 'pr', 'OWNER/THREE', 'CAROL')).toMatchObject({ code: 0, out: expect.stringContaining('Already configured') });
    expect(await cli('watch', 'pr', 'bad/repository/name', 'carol')).toMatchObject({ code: 1 });
    const raw = JSON.parse(readFileSync(settings, 'utf8'));
    expect(raw).toMatchObject({ ...original, commentWatch: { tag: 'agent', google: { tokenCommand: ['/bin/false'] } } });
    expect(raw.commentWatch.sources).toHaveLength(3);
    expect(raw.commentWatch.sources).toEqual(expect.arrayContaining([
      { ...pairs, repositories: ['Owner/Two'] },
      { ...pairs, repositories: ['Owner/One'], authors: ['Bob'] },
      { ...pairs, repositories: ['owner/three'], authors: ['carol'] },
    ]));
    expect(await cli('watch', 'harness', 'nobody')).toMatchObject({ code: 1, err: expect.stringContaining('commentWatch.harness is "nobody"') });
    expect(await cli('watch', 'harness', 'reviewer')).toMatchObject({ code: 0, out: 'New conversations now go to harness reviewer\n' });
    expect(JSON.parse(readFileSync(settings, 'utf8')).commentWatch).toEqual({ ...raw.commentWatch, harness: 'reviewer' });
    expect(Option.fromNullOr(daemon.exitCode)).toEqual(Option.none());
  } finally {
    await stop();
  }
}, 45_000);

/** Settings that watch one Google Doc, naming every inference subscription so the daemon writes none in at its start. */
const watchingDoc = (document: string) => ({
  endpoint: 'https://example.invalid', exclude: ['synced'], inferenceSubscriptions: [], harnesses,
  commentWatch: { harness: 't3', sources: [{ ...docSource, document }] },
});

/** A daemon started on settings that watch doc-1, and its settings file. */
function daemonWatchingDoc() {
  const home = mkdtempSync(join(tmpdir(), 'ss-'));
  const dir = join(home, '.jive');
  mkdirSync(dir);
  const settings = join(dir, 'skill-sync.jsonc');
  writeFileSync(settings, JSON.stringify(watchingDoc('doc-1')));
  writeFileSync(join(dir, 'comment-watch-t3.json'), JSON.stringify({ commentRouters: { 'project-1': 'https://example.invalid/t3' } }));
  return { settings, ...startDaemon(home) };
}

/** Past the daemon's settle delay for a change to the settings file (`SETTLE_MS`, a second), so the change has been taken up. */
const SETTLED_MS = 2_000;

/** What `skill-sync watching` says once it names `document`, or after 15 seconds, whatever it says then. */
async function watchingOnceItNames(cli: ReturnType<typeof startDaemon>['cli'], document: string): Promise<string> {
  const deadline = Date.now() + 15_000;
  let out = '';
  while (Date.now() < deadline) {
    out = (await cli('watching', '--json')).out;
    if (out.includes(document)) return out;
    await Bun.sleep(100);
  }
  return out;
}

test.skipIf(process.platform === 'win32')('a hand edit to the settings file moves the running watch, whether the editor replaces the file or writes it in place', async () => {
  const { settings, cli, watching, stop, said } = daemonWatchingDoc();
  try {
    expect(await watching()).toMatchObject({ code: 0, out: expect.stringContaining('doc-1') });
    // As an editor saves: the new text under another name, renamed over the file.
    writeFileSync(settings + '.edit', JSON.stringify(watchingDoc('doc-2')));
    renameSync(settings + '.edit', settings);
    const replaced = await watchingOnceItNames(cli, 'doc-2');
    expect(replaced).toContain('doc-2');
    expect(replaced).not.toContain('doc-1');
    writeFileSync(settings, JSON.stringify(watchingDoc('doc-3')));
    const written = await watchingOnceItNames(cli, 'doc-3');
    expect(written).toContain('doc-3');
    expect(written).not.toContain('doc-2');
  } finally {
    await stop();
  }
  expect((await said).split('\n').filter((line) => line === `${settings} changed: restarted the watches on its new commentWatch`)).toHaveLength(2);
}, 45_000);

test.skipIf(process.platform === 'win32')('a hand edit the daemon cannot use leaves the watch on the settings it had, and the log says why', async () => {
  const { settings, cli, watching, stop } = daemonWatchingDoc();
  let log: string;
  try {
    expect(await watching()).toMatchObject({ code: 0, out: expect.stringContaining('doc-1') });
    for (const unusable of [
      // Saved halfway: not JSONC at all.
      JSON.stringify(watchingDoc('doc-2')).slice(0, 40),
      // Comment watch's settings are fine, but the watches would restart on subscriptions they cannot use.
      JSON.stringify({ ...watchingDoc('doc-2'), inferenceSubscriptions: [{ provider: 'nobody' }] }),
      // What the daemon's next start would refuse.
      JSON.stringify({ ...watchingDoc('doc-2'), endpoint: Option.getOrUndefined(Option.none()) }),
    ]) {
      writeFileSync(settings, unusable);
      await Bun.sleep(SETTLED_MS);
      expect(await cli('watching', '--json')).toMatchObject({ code: 0, out: expect.stringContaining('doc-1') });
    }
  } finally {
    log = await stop();
  }
  expect(log.split('\n').filter((line) => line.startsWith(`${settings} changed, but the daemon cannot use it, so it keeps the settings it had: `))).toEqual([
    expect.stringContaining('Invalid JSONC'), expect.stringContaining('inferenceSubscriptions'), expect.stringContaining('needs an endpoint'),
  ]);
}, 45_000);

test.skipIf(process.platform === 'win32')("a hand edit to a setting only the daemon's start reads says when it takes effect, beside what it applied now", async () => {
  const { settings, cli, watching, stop, said } = daemonWatchingDoc();
  try {
    expect(await watching()).toMatchObject({ code: 0, out: expect.stringContaining('doc-1') });
    writeFileSync(settings, JSON.stringify({ ...watchingDoc('doc-2'), endpoint: 'https://other.invalid', exclude: ['synced', 'drafts'] }));
    expect(await watchingOnceItNames(cli, 'doc-2')).toContain('doc-2');
  } finally {
    await stop();
  }
  expect((await said).split('\n')).toContain(
    `${settings} changed: restarted the watches on its new commentWatch; endpoint (read by sync and sign-in) and exclude (read by sync) take effect when the daemon restarts`,
  );
}, 45_000);

test.skipIf(process.platform === 'win32')("a watch command's own edit to the settings file restarts the watches once, not again when the daemon hears the file change", async () => {
  const { settings, cli, watching, stop, said } = daemonWatchingDoc();
  try {
    expect(await watching()).toMatchObject({ code: 0, out: expect.stringContaining('doc-1') });
    expect(await cli('unwatch', 'doc', 'doc-1')).toMatchObject({ code: 0 });
    await Bun.sleep(SETTLED_MS);
    // A hand edit after it is applied, and logged, as usual: the one line the log should hold.
    writeFileSync(settings, JSON.stringify(watchingDoc('doc-2')));
    expect(await watchingOnceItNames(cli, 'doc-2')).toContain('doc-2');
  } finally {
    await stop();
  }
  expect((await said).split('\n').filter((line) => line.startsWith(`${settings} changed`))).toEqual([
    `${settings} changed: restarted the watches on its new commentWatch`,
  ]);
}, 45_000);

test('the configured sign-in lists all Drive pages and checks a Doc with one comment-capable read', async () => {
  const home = mkdtempSync(join(tmpdir(), 'ss-google-'));
  const settingsFile = join(home, 'skill-sync.json');
  writeFileSync(settingsFile, JSON.stringify({ harnesses, commentWatch: { harness: 't3', sources: [], google: { tokenCommand: [process.execPath, '-e', "console.log('token-1')"], quotaProject: 'test-project' } } }));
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
    if (url.pathname.endsWith('/hidden')) return new Response(Option.getOrNull(Option.none()), { status: 403 });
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
