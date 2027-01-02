/** A separate desktop grant for the Docs watch. The Cloud CLI's login and Cloud session lifetime are independent. */
import { Data, Deferred, Effect, Option, Schema, type Scope } from 'effect';
import fs from 'node:fs';
import path from 'node:path';
import * as oauth from 'oauth4webapi';
import { openDatabase } from '../../../database';
import { ServiceUnavailable, SignInExpired } from '../../../service-failures';
import { FileSignIn, type ISignIn } from '../sign-in';
import { GoogleAccount } from './settings';

const google = {
  issuer: 'https://accounts.google.com',
  authorization_endpoint: 'https://accounts.google.com/o/oauth2/v2/auth',
  token_endpoint: 'https://oauth2.googleapis.com/token',
};
const prefix = 'https://www.googleapis.com/auth/';
// Existing Docs need documents for replies and drive.readonly for comments.get on image cleanup.
// The only Drive files the watch writes directly are the images it creates.
const scopes = ['openid', 'email', prefix + 'documents', prefix + 'drive.readonly', prefix + 'drive.file'];
const granted = (scope: string) => {
  const actual = new Set(scope.split(/\s+/).map(s => s === prefix + 'userinfo.email' ? 'email' : s));
  return actual.size === scopes.length && scopes.every(s => actual.has(s));
};

const clientFields = { client_id: Schema.NonEmptyString, client_secret: Schema.NonEmptyString };
const Desktop = Schema.fromJsonString(Schema.Struct({ installed: Schema.Struct(clientFields) }));
const Grant = Schema.fromJsonString(Schema.Struct({
  ...clientFields, account: GoogleAccount, sub: Schema.NonEmptyString, refresh_token: Schema.NonEmptyString,
}));
type Grant = typeof Grant.Type;
interface Account {
  readonly home: string;
  readonly account: string;
  readonly transport?: Pick<oauth.TokenEndpointRequestOptions, typeof oauth.customFetch>;
}
const grantFile = ({ home, account }: Account) => path.join(home, '.jive', 'comment-watch-google-' + encodeURIComponent(account.toLowerCase()) + '.json');
const emptyBody = Option.getOrNull(Option.none<string>());
const isNonEmpty = (value: string): boolean => value.length > 0;
const expired = (reason: string) => new SignInExpired({ service: 'Google Docs', reason, plain: reason + '. Run skill-sync google-login to sign in again.' });
const retry = (reason: string) => new ServiceUnavailable({ service: 'Google Docs', reason, plain: reason + '. The watch will retry.' });

function* readGrant(input: Account): Effect.fn.Return<Grant, SignInExpired> {
  const missing = fs.existsSync(grantFile(input))
    ? `Check that ${grantFile(input)} is a regular file owned by you with mode 0600. Move a damaged file aside before running skill-sync google-login.`
    : 'Run skill-sync google-login to sign in to Google Docs.';
  const stored = new FileSignIn({ file: grantFile(input), service: 'Google Docs', requirePrivate: true, missing });
  const text = yield* stored.token();
  const maybeGrant = Schema.decodeUnknownOption(Grant)(text);
  if (Option.isNone(maybeGrant) || maybeGrant.value.account !== input.account.toLowerCase()) {
    return yield* expired(`The saved Google sign-in is invalid or for another account. Check ${grantFile(input)} and move it aside`);
  }
  return maybeGrant.value;
}

/** Compare under a short cross-process lock. A late refresh must never replace a more recent interactive grant. */
function* saveGrant(input: Account, grant: Grant, previous: Option.Option<Grant>): Effect.fn.Return<void, SignInExpired | ServiceUnavailable> {
  const file = grantFile(input);
  const temporary = file + '.pending';
  yield* Effect.try({
    try: () => fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 }),
    catch: () => retry('Could not create the private Google sign-in folder'),
  });
  const write = Effect.gen(function* () {
    const current = fs.existsSync(file) ? Option.some(yield* readGrant(input)) : Option.none();
    if (Option.isSome(current) && current.value.sub !== grant.sub) return yield* expired('The saved Google account changed');
    if (Option.isSome(previous) && (Option.isNone(current) || current.value.refresh_token !== previous.value.refresh_token)) {
      return yield* retry('The Google sign-in changed during refresh');
    }
    yield* Effect.try({
      try: () => {
        // A previous process may have stopped between staging and renaming.
        fs.rmSync(temporary, { force: true });
        try {
          fs.writeFileSync(temporary, Schema.encodeSync(Grant)(grant), { flag: 'wx', mode: 0o600 });
          fs.renameSync(temporary, file);
        } finally {
          fs.rmSync(temporary, { force: true });
        }
      },
      catch: () => retry('Could not save the private Google sign-in'),
    });
  });
  // The database only provides an OS-released write lock. Credentials stay in the owner-only file.
  const busy = () => retry('Could not lock the private Google sign-in file');
  yield* Effect.scoped(Effect.gen(function* () {
    const lock = yield* Effect.mapError(openDatabase({ filename: file + '.lock', migrations: {}, migrationsTable: 'grant_migrations' }), busy);
    yield* Effect.catchTag(lock.transaction(write), 'SqlError', () => Effect.fail(busy()));
  }));
}

export class GoogleLoginFailed extends Data.TaggedError('GoogleLoginFailed')<{ readonly message: string }> {}
const failed = (message: string) => new GoogleLoginFailed({ message });

interface Login extends Account {
  readonly clientFile: string;
  readonly show: (url: string) => Effect.Effect<void>;
}

/** Unrelated local requests cannot consume the callback. The browser never receives a credential or a Google error body. */
function* authorize(input: Login, client: oauth.Client, challenge: string, nonce: string): Effect.fn.Return<{ params: URLSearchParams; redirect: string }, GoogleLoginFailed, Scope.Scope> {
  const state = oauth.generateRandomState();
  const callback = yield* Deferred.make<URLSearchParams, GoogleLoginFailed>();
  const server = yield* Effect.acquireRelease(Effect.try({
    try: () => Bun.serve({
      hostname: '127.0.0.1', port: 0,
      fetch(request, listener) {
        const url = new URL(request.url);
        if (request.method !== 'GET' || url.origin !== listener.url.origin || url.pathname !== '/' ||
          url.searchParams.getAll('state').length !== 1 || !Option.contains(Option.fromNullOr(url.searchParams.get('state')), state)) return new Response(emptyBody, { status: 400 });
        const headers = { 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer' };
        try {
          const params = oauth.validateAuthResponse(google, client, url, state);
          if (params.getAll('code').length !== 1 || !Option.exists(Option.fromNullOr(params.get('code')), isNonEmpty)) throw failed('Missing code');
          Deferred.doneUnsafe(callback, Effect.succeed(params));
          return new Response('Google responded. You can close this tab and check the result in skill-sync.', { headers });
        } catch {
          Deferred.doneUnsafe(callback, Effect.fail(failed('Google sign-in was declined or returned an invalid response.')));
          return new Response('Google sign-in failed. You can close this tab.', { headers, status: 400 });
        }
      },
    }),
    catch: () => failed('Could not open a local Google sign-in callback.'),
  }), server => Effect.promise(() => server.stop()));
  const redirect = server.url.origin;
  const url = new URL(google.authorization_endpoint);
  url.search = new URLSearchParams({
    client_id: client.client_id, redirect_uri: redirect, response_type: 'code', scope: scopes.join(' '),
    access_type: 'offline', prompt: 'consent', login_hint: input.account, state, nonce,
    code_challenge: challenge, code_challenge_method: 'S256',
  }).toString();
  yield* input.show(url.href);
  const params = yield* Deferred.await(callback).pipe(Effect.timeout('5 minutes'),
    Effect.catchTag('TimeoutError', () => Effect.fail(failed('Google sign-in timed out.'))));
  return { params, redirect };
}

export function* googleLogin(input: Login): Effect.fn.Return<void, GoogleLoginFailed> {
  if (!Schema.is(GoogleAccount)(input.account)) return yield* failed('Use the primary email address of the Google account.');
  const asLoginError = (error: SignInExpired | ServiceUnavailable) => failed(error._tag === 'ServiceUnavailable'
    ? error.reason + '. Check that ~/.jive is writable and try again.' : error.plain);
  const previous = fs.existsSync(grantFile(input)) ? Option.some(yield* Effect.mapError(Effect.gen(() => readGrant(input)), asLoginError)) : Option.none();
  const { installed: client } = yield* Effect.try({
    try: () => Schema.decodeUnknownSync(Desktop)(fs.readFileSync(input.clientFile, 'utf8')),
    catch: () => failed('Could not read a Google desktop OAuth client from the supplied JSON file.'),
  });
  const verifier = oauth.generateRandomCodeVerifier();
  const nonce = oauth.generateRandomNonce();
  const challenge = yield* Effect.promise(() => oauth.calculatePKCECodeChallenge(verifier));
  const { params, redirect } = yield* Effect.scoped(Effect.gen(() => authorize(input, client, challenge, nonce)));
  const tokens = yield* Effect.tryPromise({
    try: signal => oauth.authorizationCodeGrantRequest(google, client, oauth.ClientSecretPost(client.client_secret), params, redirect, verifier,
      { ...input.transport, signal: AbortSignal.any([signal, AbortSignal.timeout(30_000)]) })
      .then(response => oauth.processAuthorizationCodeResponse(google, client, response, { expectedNonce: nonce, requireIdToken: true })),
    catch: () => failed('Google could not confirm the sign-in. Check the desktop client and try again.'),
  });
  const maybeClaims = Option.fromUndefinedOr(oauth.getValidatedIdTokenClaims(tokens));
  const account = input.account.toLowerCase();
  const maybeSub = Option.filter(
    Option.flatMap(maybeClaims, (claims) =>
      claims['email_verified'] === true && typeof claims['email'] === 'string' && claims['email'].toLowerCase() === account
        ? Option.fromUndefinedOr(claims.sub)
        : Option.none(),
    ),
    isNonEmpty,
  );
  if (Option.isNone(maybeSub)) {
    return yield* failed('Google did not confirm the requested account. Sign in with its primary email address.');
  }
  const maybeRefreshToken = Option.filter(Option.fromUndefinedOr(tokens.refresh_token), isNonEmpty);
  const hasGrantedScope = Option.exists(Option.fromUndefinedOr(tokens.scope), (scope) => isNonEmpty(scope) && granted(scope));
  if (Option.isNone(maybeRefreshToken) || !hasGrantedScope) return yield* failed('Google did not grant the requested offline Docs and Drive access.');
  if (Option.isSome(previous) && previous.value.sub !== maybeSub.value) return yield* failed('The Google identity differs from the saved account.');
  yield* Effect.mapError(Effect.gen(() => saveGrant(input, { ...client, account, sub: maybeSub.value, refresh_token: maybeRefreshToken.value }, Option.none())), asLoginError);
}

/** Access tokens stay in memory. A 401 bypasses the cache and rereads the grant, including any intervening login. */
export class GoogleOAuth implements ISignIn {
  private cached = Option.none<{ token: string; until: number }>();
  constructor(private readonly input: Account) {}

  *token({ fresh }: { readonly fresh: boolean }): Effect.fn.Return<string, SignInExpired | ServiceUnavailable> {
    if (!fresh && Option.isSome(this.cached) && this.cached.value.until > Date.now()) return this.cached.value.token;
    this.cached = Option.none();
    const grant = yield* readGrant(this.input);
    const tokens = yield* Effect.tryPromise({
      try: signal => oauth.refreshTokenGrantRequest(google, grant, oauth.ClientSecretPost(grant.client_secret), grant.refresh_token,
        { ...this.input.transport, signal: AbortSignal.any([signal, AbortSignal.timeout(30_000)]) })
        .then(response => oauth.processRefreshTokenResponse(google, grant, response)),
      catch: cause => cause instanceof oauth.ResponseBodyError && cause.error === 'invalid_grant'
        ? expired('Google revoked or expired this sign-in') : retry('Could not refresh Google Docs access'),
    });
    const maybeClaims = Option.fromUndefinedOr(oauth.getValidatedIdTokenClaims(tokens));
    const maybeScope = Option.fromUndefinedOr(tokens.scope);
    if (Option.exists(maybeClaims, (claims) => claims.sub !== grant.sub) || Option.exists(maybeScope, (scope) => !granted(scope))) {
      return yield* expired('The Google account or its permissions changed');
    }
    const maybeRotated = Option.filter(
      Option.fromUndefinedOr(tokens.refresh_token),
      (refreshToken) => isNonEmpty(refreshToken) && refreshToken !== grant.refresh_token,
    );
    if (Option.isSome(maybeRotated)) {
      yield* saveGrant(this.input, { ...grant, refresh_token: maybeRotated.value }, Option.some(grant));
    }
    const expiresIn = Option.getOrElse(Option.fromUndefinedOr(tokens.expires_in), () => 0);
    this.cached = Option.some({ token: tokens.access_token, until: Date.now() + (expiresIn - 60) * 1000 });
    return tokens.access_token;
  }
}
