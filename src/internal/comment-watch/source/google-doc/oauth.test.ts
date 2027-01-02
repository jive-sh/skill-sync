import { afterEach, expect, test } from 'bun:test';
import { Effect, Option, Result } from 'effect';
import fs from 'node:fs';
import path from 'node:path';
import * as oauth from 'oauth4webapi';
import { FakeService } from '../../../fakes/fake-fetch.test';
import { changedSettings, decodeSettings } from '../../settings';
import { googleDocsApi, readDoc } from './impl';
import { googleLogin, GoogleOAuth } from './oauth';
import { googleSignIn } from './settings';

const account = 'reader@example.com';
const grant = { googleAccount: account, quotaProject: 'watch' };
const docs = ['first', 'second'].map(document => ({ kind: 'google-doc', document, tabs: ['t.0'], ...grant }));
const legacy = { tokenCommand: ['token'] } as const;

test('two Docs share a desktop sign-in, retained for discovery after both are removed', () => {
  let settings = Effect.runSync(decodeSettings({ harness: 't3', sources: docs }));
  expect(googleSignIn(settings)).toEqual(grant);
  for (const doc of docs) {
    expect(googleSignIn(settings, doc.document)).toEqual(grant);
    settings = changedSettings(settings, { action: 'unwatch', kind: 'doc', document: doc.document });
  }
  expect(settings.sources).toEqual([]);
  expect(settings.google).toEqual(grant);
});

test('a legacy command remains local to its Doc and cannot be combined with an account', () => {
  const old = { kind: 'google-doc', document: 'old', tabs: ['t.1'], ...legacy };
  const mixed = Effect.runSync(decodeSettings({ harness: 't3', sources: [old, ...docs] }));
  expect(Option.fromUndefinedOr(googleSignIn(mixed))).toEqual(Option.none());
  expect(googleSignIn(mixed, 'old')).toEqual(legacy);
  expect(googleSignIn(mixed, 'second')).toEqual(grant);
  for (const invalid of [{ sources: [{ ...old, ...grant }] }, { sources: [], google: { ...legacy, ...grant } },
    { sources: [{ ...old, tokenCommand: Option.getOrUndefined(Option.none()), googleAccount: '../not-an-email' }] }]) {
    expect(Result.isFailure(Effect.runSync(Effect.result(decodeSettings({ harness: 't3', ...invalid }))))).toBe(true);
  }
});

const root = path.join(import.meta.dir, '../../../../../.synctest', 'google-' + crypto.randomUUID());
afterEach(() => fs.rmSync(root, { recursive: true, force: true }));
const encode = (data: object) => Buffer.from(JSON.stringify(data)).toString('base64url');
const client = { client_id: 'desktop.apps.googleusercontent.com', client_secret: 'private-client' };
const prefix = 'https://www.googleapis.com/auth/';
const scope = 'openid email ' + ['documents', 'drive.readonly', 'drive.file'].map(s => prefix + s).join(' ');

function fixture() {
  fs.mkdirSync(root, { recursive: true });
  const clientFile = path.join(root, 'desktop.json');
  fs.writeFileSync(clientFile, JSON.stringify({ installed: { ...client, token_uri: 'https://unexpected.example' } }));
  let params = new URLSearchParams();
  const scenario = {
    email: account, verified: true, subject: 'subject', nonce: true, denied: false, missingCode: false, scope,
    revoked: false, offline: false, refresh: 'private-refresh', refreshes: 0, exchanges: 0, rotated: '', expiresIn: 3600,
    duringRefresh: () => Promise.resolve(),
  };
  const transport: oauth.TokenEndpointRequestOptions = {
    async [oauth.customFetch](url, { body }) {
      expect(url).toBe('https://oauth2.googleapis.com/token');
      expect(body.get('client_id')).toBe(client.client_id);
      expect(body.get('client_secret')).toBe(client.client_secret);
      const token = { expires_in: scenario.expiresIn, token_type: 'Bearer', scope: scenario.scope.replace('email', prefix + 'userinfo.email') };
      if (body.get('grant_type') === 'refresh_token') {
        scenario.refreshes++;
        expect(body.get('refresh_token')).toBe(scenario.refresh);
        await scenario.duringRefresh();
        if (scenario.offline) return new Response('private-error', { status: 503 });
        if (scenario.revoked) return Response.json({ error: 'invalid_grant', error_description: 'private-error' }, { status: 400 });
        const rotation = scenario.rotated ? { refresh_token: scenario.rotated } : {};
        return Response.json({ ...token, ...rotation, access_token: 'token-' + scenario.refreshes });
      }
      scenario.exchanges++;
      expect(body.get('grant_type')).toBe('authorization_code');
      expect(body.get('code')).toBe('private-code');
      expect(await oauth.calculatePKCECodeChallenge(Option.getOrThrow(Option.fromNullOr(body.get('code_verifier'))))).toBe(Option.getOrThrow(Option.fromNullOr(params.get('code_challenge'))));
      expect(body.get('redirect_uri')).toBe(params.get('redirect_uri'));
      const now = Math.floor(Date.now() / 1000);
      const claims = {
        iss: 'https://accounts.google.com', sub: scenario.subject, aud: client.client_id, iat: now, exp: now + 3600,
        nonce: scenario.nonce ? params.get('nonce') : 'unrelated', email: scenario.email, email_verified: scenario.verified,
      };
      // The protocol library validates claims on the response from the trusted token endpoint.
      const id_token = [encode({ alg: 'RS256' }), encode(claims), 'c2ln'].join('.');
      return Response.json({ ...token, access_token: 'private-access', refresh_token: scenario.refresh, id_token });
    },
  };
  const input = { home: root, account, clientFile, transport, show: (url: string) => Effect.promise(async () => {
    const link = new URL(url);
    expect(link.origin).toBe('https://accounts.google.com');
    expect(url).not.toContain('private-');
    params = link.searchParams;
    expect(params.get('scope')).toBe(scope);
    expect(params.get('access_type')).toBe('offline');
    expect(params.get('code_challenge_method')).toBe('S256');
    expect(params.get('login_hint')).toBe(account);
    const callback = new URL(Option.getOrThrow(Option.fromNullOr(params.get('redirect_uri'))));
    expect(callback.hostname).toBe('127.0.0.1');
    expect(callback.pathname).toBe('/');
    expect(callback.port).not.toBe('');
    callback.searchParams.set('state', 'unrelated');
    callback.searchParams.set('code', 'unrelated');
    expect((await fetch(callback)).status).toBe(400);
    callback.search = new URLSearchParams({ state: Option.getOrThrow(Option.fromNullOr(params.get('state'))) }).toString();
    if (scenario.denied) callback.searchParams.set('error', 'access_denied');
    else if (!scenario.missingCode) callback.searchParams.set('code', 'private-code');
    const response = await fetch(callback);
    expect(response.status).toBe(scenario.denied || scenario.missingCode ? 400 : 200);
    expect(await response.text()).not.toContain('private-');
  }) };
  const file = path.join(root, '.jive', 'comment-watch-google-reader%40example.com.json');
  return { scenario, file, signIn: new GoogleOAuth(input), login: Effect.gen(() => googleLogin(input)) };
}

test('login saves private offline credentials, then a 401 refreshes the cached token', async () => {
  const { scenario, file, login, signIn } = fixture();
  await Effect.runPromise(login);
  expect(fs.statSync(file).mode & 0o777).toBe(0o600);
  const stored = fs.readFileSync(file, 'utf8');
  expect(stored).not.toContain('private-access');
  expect(stored).not.toContain('private-code');
  expect(JSON.parse(stored)).toEqual({ ...client, refresh_token: 'private-refresh', sub: 'subject', account });
  const service = new FakeService('https://docs.googleapis.com', async () => Response.json({ commentsViewMode: 'COMMENTS_VIEW_MODE_INCLUDED', tabs: [] }));
  const api = googleDocsApi({ client: service.client(), signIn });
  const read = (document: string) => Effect.runPromise(Effect.gen(() => readDoc(api, document)));
  await read('first');
  await read('second');
  expect(scenario.refreshes).toBe(1);
  service.tokens.clear();
  service.tokens.add('token-2');
  scenario.rotated = 'rotated';
  await read('first');
  expect(scenario.refreshes).toBe(2);
  expect(service.requests).toHaveLength(4);
  scenario.refresh = scenario.rotated;
  scenario.revoked = true;
  const refused = await Effect.runPromise(Effect.result(Effect.gen(() => signIn.token({ fresh: true }))));
  expect(refused).toMatchObject({ _tag: 'Failure', failure: { _tag: 'SignInExpired', plain: expect.stringContaining('google-login') } });
  expect(JSON.stringify(refused)).not.toContain('private-');
});

test.each([
  { name: 'wrong account', change: { email: 'different@example.com' } },
  { name: 'unverified email', change: { verified: false } },
  { name: 'reassigned email', change: { subject: 'someone-else' } },
  { name: 'nonce mismatch', change: { nonce: false } },
  { name: 'missing permission', change: { scope: 'openid email' } },
  { name: 'unexpected Cloud access', change: { scope: scope + ' ' + prefix + 'cloud-platform' } },
  { name: 'no offline access', change: { refresh: '' } },
  { name: 'denied consent', change: { denied: true } },
  { name: 'no authorization code', change: { missingCode: true } },
])('a failed login leaves the previous grant intact for $name', async ({ change }) => {
  const { scenario, file, login } = fixture();
  await Effect.runPromise(login);
  const before = fs.readFileSync(file, 'utf8');
  Object.assign(scenario, change);
  const failed = await Effect.runPromise(Effect.result(login));
  expect(failed).toMatchObject({ _tag: 'Failure', failure: { _tag: 'GoogleLoginFailed' } });
  expect(JSON.stringify(failed)).not.toContain('private-');
  if (scenario.denied || scenario.missingCode) expect(scenario.exchanges).toBe(1);
  expect(fs.readFileSync(file, 'utf8')).toBe(before);
});

test('refresh respects token lifetime and refuses a public or linked grant without sending it', async () => {
  const { scenario, file, login, signIn } = fixture();
  await Effect.runPromise(login);
  scenario.expiresIn = 30;
  const token = Effect.result(Effect.gen(() => signIn.token({ fresh: false })));
  expect(Result.isSuccess(await Effect.runPromise(token))).toBe(true);
  expect(Result.isSuccess(await Effect.runPromise(token))).toBe(true);
  fs.chmodSync(file, 0o644);
  expect(Result.isFailure(await Effect.runPromise(token))).toBe(true);
  fs.chmodSync(file, 0o600);
  fs.renameSync(file, file + '.saved');
  fs.symlinkSync(file + '.saved', file);
  expect(Result.isFailure(await Effect.runPromise(token))).toBe(true);
  expect(scenario.refreshes).toBe(2);
});

test('a delayed refresh cannot overwrite a newer interactive grant', async () => {
  const { scenario, file, login, signIn } = fixture();
  await Effect.runPromise(login);
  scenario.rotated = 'private-stale';
  scenario.duringRefresh = async () => {
    scenario.refresh = 'private-new';
    await Effect.runPromise(login);
  };
  const result = await Effect.runPromise(Effect.result(Effect.gen(() => signIn.token({ fresh: true }))));
  expect(result).toMatchObject({ _tag: 'Failure', failure: { _tag: 'ServiceUnavailable' } });
  expect(JSON.parse(fs.readFileSync(file, 'utf8')).refresh_token).toBe('private-new');
});

test('a temporary Google outage retries without prompting for consent', async () => {
  const { scenario, login, signIn } = fixture();
  await Effect.runPromise(login);
  scenario.offline = true;
  const token = Effect.result(Effect.gen(() => signIn.token({ fresh: false })));
  const result = await Effect.runPromise(token);
  expect(result).toMatchObject({ _tag: 'Failure', failure: { _tag: 'ServiceUnavailable' } });
  expect(JSON.stringify(result)).not.toMatch(/google-login|private-/);
  scenario.offline = false;
  expect(Result.isSuccess(await Effect.runPromise(token))).toBe(true);
});

test('a damaged grant is reported before asking for consent', async () => {
  const { scenario, file, login } = fixture();
  await Effect.runPromise(login);
  fs.writeFileSync(file, 'private-damaged');
  const result = await Effect.runPromise(Effect.result(login));
  expect(result).toMatchObject({ _tag: 'Failure', failure: { message: expect.stringContaining('move it aside') } });
  expect(scenario.exchanges).toBe(1);
});

test('an interrupted write leaves the last grant intact and allows a new login', async () => {
  const { file, login, scenario } = fixture();
  await Effect.runPromise(login);
  fs.writeFileSync(file + '.pending', 'interrupted', { mode: 0o600 });
  scenario.refresh = 'private-new';
  await Effect.runPromise(login);
  expect(fs.existsSync(file + '.pending')).toBe(false);
  expect(JSON.parse(fs.readFileSync(file, 'utf8')).refresh_token).toBe('private-new');
});
