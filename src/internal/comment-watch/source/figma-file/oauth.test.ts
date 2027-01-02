import { afterEach, expect, test } from 'bun:test';
import { Effect, Option, Result } from 'effect';
import { HttpClient } from 'effect/http';
import fs from 'node:fs';
import path from 'node:path';
import * as oauth from 'oauth4webapi';
import { FIGMA_SIGN_IN_PATH, FIGMA_TOKEN_PATH, machineKeyOfFigmaSignInState, type FigmaTokenRequest } from '../../../wire';
import { FakeFigma } from './fake-figma.test';
import { FigmaOAuth, figmaGrantFile, FigmaSignIns } from './oauth';

const root = path.join(import.meta.dir, '../../../../../.synctest', 'figma-' + crypto.randomUUID());
afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

const ENDPOINT = 'https://skill-sync.example';
const MACHINE_KEY = 'B' + 'k'.repeat(86);
const NINETY_DAYS_SECONDS = 90 * 24 * 3600;
/** The service's answer once it asked Figma (`FigmaTokenAnswer`): Figma's status and body, with HTTP 200. */
const figmaAnswered = (status: number, body: object) => Response.json({ answered: true, status, body });
const refused = (message: string) => figmaAnswered(400, { error: true, status: 400, message });
/** A token `FigmaOAuth.token` gave. */
const ok = (token: string) => ({ _tag: 'Success', success: token });

/**
 * This daemon's sign-in against the service's token route and Figma behind it, as Figma's OAuth page describes them
 * (https://developers.figma.com/docs/rest-api/oauth-apps/): a code is good once and only with the verifier its link's
 * challenge was made from, a refresh gives a new access token and no refresh token, and Figma keeps one access token per app
 * and account, so each one it gives ends the last. Every secret here starts with `private-`, so a test can tell none leaked.
 */
function world() {
  fs.mkdirSync(root, { recursive: true });
  const figma = new FakeFigma();
  const clock = { now: Date.parse('2026-12-31T12:00:00Z') };
  const scenario = {
    challenge: '', codes: new Set<string>(), refresh: 'private-refresh', issued: 0, exchanges: 0, refreshes: 0,
    refuse: false, notSetUp: false, unreachable: false, figmaDown: false, duringRefresh: (): Promise<void> => Promise.resolve(),
  };
  const issue = () => {
    scenario.issued += 1;
    const token = `private-access-${scenario.issued}`;
    figma.tokens.clear();
    figma.tokens.add(token);
    return token;
  };
  const skillSync = async (route: string, init: RequestInit): Promise<Response> => {
    expect(route).toBe(FIGMA_TOKEN_PATH);
    expect(init.method).toBe('POST');
    if (scenario.unreachable) throw new Error('POST /figma/token: HTTP 503 (Service Unavailable)');
    if (scenario.notSetUp) return Response.json({ error: 'Figma sign-in is not set up on this service' }, { status: 404 });
    const body = JSON.parse(String(init.body)) as FigmaTokenRequest;
    if (scenario.figmaDown) return figmaAnswered(503, { error: true, status: 503, message: 'Service Unavailable' });
    if (body.grantType === 'authorization_code') {
      scenario.exchanges += 1;
      if (scenario.refuse || !scenario.codes.delete(body.code)) return refused('Invalid code');
      if (await oauth.calculatePKCECodeChallenge(body.codeVerifier) !== scenario.challenge) return refused('Invalid code verifier');
      return figmaAnswered(200, { user_id_string: figma.owner.id, access_token: issue(), token_type: 'bearer', expires_in: NINETY_DAYS_SECONDS, refresh_token: scenario.refresh });
    }
    scenario.refreshes += 1;
    await scenario.duringRefresh();
    if (scenario.refuse || body.refreshToken !== scenario.refresh) return refused('Invalid refresh token');
    return figmaAnswered(200, { access_token: issue(), token_type: 'bearer', expires_in: NINETY_DAYS_SECONDS });
  };
  const file = figmaGrantFile(root);
  const signIns = new FigmaSignIns({ file, skillSync, now: () => clock.now });
  const signIn = new FigmaOAuth({ file, skillSync, now: () => clock.now });
  const withFigma = <A, E>(effect: Effect.Effect<A, E, HttpClient.HttpClient>) => Effect.provideService(effect, HttpClient.HttpClient, figma.client());
  /** `skill-sync figma-login` up to the printed link. */
  const open = () => Effect.runPromise(Effect.gen(() => signIns.open({ endpoint: ENDPOINT, machineKey: MACHINE_KEY })));
  /** The person approving the link in Figma: Figma remembers the challenge and gives a code for the state. */
  const approve = (link: string) => {
    const params = new URL(link).searchParams;
    scenario.challenge = Option.getOrThrow(Option.fromNullOr(params.get('code_challenge')));
    const code = `private-code-${scenario.codes.size + scenario.exchanges + 1}`;
    scenario.codes.add(code);
    return { state: Option.getOrThrow(Option.fromNullOr(params.get('state'))), code };
  };
  /** The code reaching this daemon over the hub, and what it answers for the page. */
  const authorized = (input: { readonly state: string; readonly code: string }) => Effect.runPromise(withFigma(Effect.gen(() => signIns.authorized(input))));
  const token = (fresh: boolean) => Effect.runPromise(Effect.result(Effect.gen(() => signIn.token({ fresh }))));
  /** A whole sign-in: the link, its approval and the account it kept. */
  const login = async () => {
    const { link, signedIn } = await open();
    const result = await authorized(approve(link));
    return { result, account: await Effect.runPromise(Effect.result(signedIn)) };
  };
  return { figma, clock, scenario, file, open, approve, authorized, token, login };
}

test('one link signs the watch in: only the verifier this daemon kept turns its code into tokens, kept in a file private to the daemon user', async () => {
  const { figma, scenario, file, open, approve, authorized } = world();
  const { link, signedIn } = await open();
  const url = new URL(link);
  expect([url.origin, url.pathname]).toEqual([ENDPOINT, FIGMA_SIGN_IN_PATH]);
  expect([...url.searchParams.keys()].sort()).toEqual(['code_challenge', 'state']);
  expect(machineKeyOfFigmaSignInState(Option.getOrThrow(Option.fromNullOr(url.searchParams.get('state'))))).toBe(MACHINE_KEY);
  const result = await authorized(approve(link));
  expect(result).toEqual({ ok: true, account: figma.owner.handle });
  expect(await Effect.runPromise(signedIn)).toBe(figma.owner.handle);
  expect(scenario.exchanges).toBe(1);
  expect(fs.statSync(file).mode & 0o777).toBe(0o600);
  expect(JSON.parse(fs.readFileSync(file, 'utf8'))).toMatchObject({
    account: { id: figma.owner.id, handle: figma.owner.handle }, accessToken: 'private-access-1', refreshToken: 'private-refresh',
  });
  // The account was read with the new token, as `Bearer`.
  expect(figma.requests.map((r) => [new URL(r.url).pathname, r.headers.get('authorization')])).toEqual([['/v1/me', 'Bearer private-access-1']]);
  expect(JSON.stringify(result) + link).not.toContain('private-');
});

test.each([
  { name: 'for a state this daemon never made', answer: (state: string) => ({ state: state.replace(/.$/, (c) => (c === 'A' ? 'B' : 'A')), code: 'private-code-1' }) },
  { name: 'for text that is no state at all', answer: () => ({ state: 'not-a-state', code: 'private-code-1' }) },
])('a code $name is refused, exchanges nothing, and leaves the waiting sign-in to finish', async ({ answer }) => {
  const { scenario, file, open, approve, authorized } = world();
  const { link, signedIn } = await open();
  const approved = approve(link);
  const wrong = await authorized(answer(approved.state));
  expect(wrong).toMatchObject({ ok: false, reason: expect.stringContaining('not waiting for this Figma link') });
  expect([scenario.exchanges, fs.existsSync(file)]).toEqual([0, false]);
  expect(await authorized(approved)).toMatchObject({ ok: true });
  expect(Result.isSuccess(await Effect.runPromise(Effect.result(signedIn)))).toBeTrue();
});

test('a link answered twice is refused the second time without asking for tokens again', async () => {
  const { scenario, open, approve, authorized } = world();
  const { link } = await open();
  const approved = approve(link);
  expect(await authorized(approved)).toMatchObject({ ok: true });
  scenario.codes.add(approved.code);
  expect(await authorized(approved)).toMatchObject({ ok: false, reason: expect.stringContaining('used already') });
  expect(scenario.exchanges).toBe(1);
});

test('a link answered after its 10 minutes is refused, exchanges nothing, and tells figma-login to start again', async () => {
  const { clock, scenario, file, open, approve, authorized } = world();
  const { link, signedIn } = await open();
  clock.now += 10 * 60_000;
  const late = await authorized(approve(link));
  expect(late).toMatchObject({ ok: false, reason: expect.stringContaining('expired') });
  expect([scenario.exchanges, fs.existsSync(file)]).toEqual([0, false]);
  expect(await Effect.runPromise(Effect.result(signedIn))).toMatchObject({ _tag: 'Failure', failure: { message: expect.stringContaining('skill-sync figma-login') } });
});

test('a newer figma-login ends the older one: its link is refused and its command is told why', async () => {
  const { scenario, open, approve, authorized } = world();
  const first = await open();
  const firstApproval = approve(first.link);
  const second = await open();
  expect(await Effect.runPromise(Effect.result(first.signedIn))).toMatchObject({ _tag: 'Failure', failure: { message: expect.stringContaining('newer') } });
  expect(await authorized(firstApproval)).toMatchObject({ ok: false });
  expect(scenario.exchanges).toBe(0);
  expect(await authorized(approve(second.link))).toMatchObject({ ok: true });
});

test('a code Figma will not take, or a service that cannot ask, keeps no sign-in and leaves the last one as it was', async () => {
  const { scenario, file, login } = world();
  await login();
  const before = fs.readFileSync(file, 'utf8');
  scenario.refuse = true;
  const late = await login();
  expect(late.result).toMatchObject({ ok: false, reason: expect.stringContaining('30 seconds') });
  scenario.refuse = false;
  scenario.notSetUp = true;
  const notSetUp = await login();
  expect(notSetUp.result).toMatchObject({ ok: false, reason: expect.stringContaining('not set up on this service') });
  expect(fs.readFileSync(file, 'utf8')).toBe(before);
  expect(JSON.stringify([late, notSetUp])).not.toContain('private-');
});

test('the kept token is used until a day before it runs out, then renewed once through the service and written back', async () => {
  const { clock, scenario, file, login, token } = world();
  await login();
  expect(await token(false)).toMatchObject(ok('private-access-1'));
  clock.now += (NINETY_DAYS_SECONDS - 23 * 3600) * 1000;
  expect(await token(false)).toMatchObject(ok('private-access-2'));
  expect(await token(false)).toMatchObject(ok('private-access-2'));
  expect(scenario.refreshes).toBe(1);
  expect(fs.statSync(file).mode & 0o777).toBe(0o600);
  expect(JSON.parse(fs.readFileSync(file, 'utf8'))).toMatchObject({ accessToken: 'private-access-2', refreshToken: 'private-refresh' });
});

test('a token Figma refuses is renewed, but not again within a minute of a renewal, so files sharing it never end each other\'s token', async () => {
  const { clock, scenario, login, token } = world();
  await login();
  expect(await token(false)).toMatchObject(ok('private-access-1'));
  expect(await token(true)).toMatchObject(ok('private-access-2'));
  expect(await token(true)).toMatchObject(ok('private-access-2'));
  expect(scenario.refreshes).toBe(1);
  clock.now += 2 * 60_000;
  expect(await token(true)).toMatchObject(ok('private-access-3'));
  expect(scenario.refreshes).toBe(2);
});

test('after a refusal, a sign-in made since is used as it is; a refresh Figma refuses says to run figma-login; Figma or the service failing is retried', async () => {
  const { scenario, login, token } = world();
  await login();
  await token(false);
  scenario.refresh = 'private-refresh-2';
  await login();
  expect(await token(true)).toMatchObject(ok('private-access-2'));
  expect(scenario.refreshes).toBe(0);
  scenario.refuse = true;
  const revoked = await token(true);
  expect(revoked).toMatchObject({ _tag: 'Failure', failure: { _tag: 'SignInExpired', plain: expect.stringContaining('skill-sync figma-login') } });
  scenario.refuse = false;
  scenario.figmaDown = true;
  const down = await token(true);
  scenario.figmaDown = false;
  scenario.unreachable = true;
  const offline = await token(true);
  for (const failed of [down, offline]) {
    expect(failed).toMatchObject({ _tag: 'Failure', failure: { _tag: 'ServiceUnavailable', plain: expect.stringContaining('tries again by itself') } });
    expect(JSON.stringify(failed)).not.toContain('figma-login');
  }
  expect(JSON.stringify([revoked, down, offline])).not.toContain('private-');
});

test('a renewal on its way while the person signs in again never replaces the newer sign-in', async () => {
  const { scenario, file, login, token } = world();
  await login();
  await token(false);
  scenario.duringRefresh = async () => {
    scenario.duringRefresh = () => Promise.resolve();
    scenario.refresh = 'private-refresh-new';
    await login();
    scenario.refresh = 'private-refresh';
  };
  expect(await token(true)).toMatchObject({ _tag: 'Failure', failure: { _tag: 'ServiceUnavailable' } });
  expect(JSON.parse(fs.readFileSync(file, 'utf8')).refreshToken).toBe('private-refresh-new');
});

test('no sign-in, or one others can read, says to run figma-login and asks nothing of the service', async () => {
  const { scenario, file, login, token } = world();
  expect(await token(false)).toMatchObject({ _tag: 'Failure', failure: { _tag: 'SignInExpired', plain: expect.stringContaining('Figma is not signed in on this computer') } });
  await login();
  fs.chmodSync(file, 0o644);
  expect(await token(false)).toMatchObject({ _tag: 'Failure', failure: { _tag: 'SignInExpired', plain: expect.stringContaining('skill-sync figma-login') } });
  expect(scenario.refreshes).toBe(0);
});
