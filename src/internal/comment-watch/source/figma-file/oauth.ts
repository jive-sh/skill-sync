/**
 * THE FIGMA SIGN-IN: one link a person approves in a browser on any device, and the tokens it gives, kept in one private file
 * on this machine and renewed before they run out. Figma needs its OAuth app's client secret both to exchange a code and to
 * refresh (https://developers.figma.com/docs/rest-api/oauth-apps/), and only the Skill Sync service holds it, so both go
 * through `FIGMA_TOKEN_PATH` there. `wire.ts` describes the whole flow.
 */
import { Data, Deferred, Effect, Option, Schema, Semaphore } from 'effect';
import { HttpClient } from 'effect/http';
import fs from 'node:fs';
import path from 'node:path';
import * as oauth from 'oauth4webapi';
import { openDatabase } from '../../../database';
import { ServiceUnavailable, SignInExpired } from '../../../service-failures';
import { FIGMA_SIGN_IN_PATH, FIGMA_TOKEN_PATH, figmaSignInState, type FigmaSignInResult, type FigmaTokenRequest } from '../../../wire';
import { HttpApi } from '../http-api';
import type { SourceDeps } from '../kind';
import { FileSignIn, type ISignIn } from '../sign-in';
import { FIGMA_TOKEN, ORIGIN, SERVICE } from './impl';

/** Long enough to fetch a phone and approve; short enough that a link left open is soon useless. */
const LINK_MS = 10 * 60_000;
/** Figma's access tokens last 90 days by default; one is renewed a day before it runs out. */
const RENEW_BEFORE_MS = 24 * 3600_000;
/**
 * A token renewed this recently is the newest Figma has: it keeps one access token per app and user, and a refresh ends the
 * last one (https://developers.figma.com/docs/rest-api/oauth-apps/#refreshing-tokens), so renewing again would only end it.
 */
const RENEWED_JUST_NOW_MS = 60_000;

const SIGN_IN_AGAIN = 'Run `skill-sync figma-login` on this computer to sign in to Figma again.';

/** The one file the Figma sign-in is kept in, readable by its owner alone. */
export const figmaGrantFile = (home: string): string => path.join(home, '.jive', 'comment-watch-figma.json');

const Grant = Schema.fromJsonString(Schema.Struct({
  account: Schema.Struct({ id: Schema.NonEmptyString, handle: Schema.String }),
  accessToken: Schema.NonEmptyString,
  refreshToken: Schema.NonEmptyString,
  /** Unix milliseconds. */
  expiresAt: Schema.Finite,
}));
type Grant = typeof Grant.Type;

/** Figma's answer from its token and refresh endpoints, which the service passes on as it is; a refresh gives no refresh token. */
const Tokens = Schema.Struct({ access_token: Schema.NonEmptyString, expires_in: Schema.Finite, refresh_token: Schema.optionalKey(Schema.NonEmptyString) });
/** `GET /v1/me`, of which the account's id and handle are kept (https://developers.figma.com/docs/rest-api/users-endpoints/). */
const Account = Schema.Struct({ id: Schema.NonEmptyString, handle: Schema.String });

const expired = (reason: string) => new SignInExpired({ service: SERVICE, reason, plain: `${reason}. ${SIGN_IN_AGAIN}` });
const retry = (reason: string) => new ServiceUnavailable({ service: SERVICE, reason, plain: `${reason}. The watch tries again by itself.` });

function* readGrant(file: string): Effect.fn.Return<Grant, SignInExpired> {
  const missing = fs.existsSync(file)
    ? `Figma's sign-in in ${file} is not a regular file private to you (mode 0600). ${SIGN_IN_AGAIN}`
    : `Figma is not signed in on this computer. ${SIGN_IN_AGAIN}`;
  const text = yield* new FileSignIn({ file, service: SERVICE, requirePrivate: true, missing }).token();
  const maybeGrant = Schema.decodeUnknownOption(Grant)(text);
  if (Option.isNone(maybeGrant)) return yield* expired(`Figma's sign-in in ${file} is damaged`);
  return maybeGrant.value;
}

/**
 * Writes the grant whole or not at all, owner-only. A renewal names the grant it renews: compared under a short lock, so a
 * renewal that was on its way while a person signed in again never replaces that newer sign-in.
 */
function* saveGrant(input: { readonly file: string; readonly grant: Grant; readonly maybeRenewing: Option.Option<Grant> }): Effect.fn.Return<void, ServiceUnavailable> {
  const { file, grant, maybeRenewing } = input;
  const temporary = file + '.pending';
  yield* Effect.try({ try: () => fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 }), catch: () => retry('Could not create the private folder for the Figma sign-in') });
  const write = Effect.gen(function* () {
    if (Option.isSome(maybeRenewing)) {
      const current = yield* Effect.result(Effect.gen(() => readGrant(file)));
      if (current._tag === 'Failure' || current.success.refreshToken !== maybeRenewing.value.refreshToken) {
        return yield* retry('Figma was signed in again while its sign-in was being renewed');
      }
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
      catch: () => retry('Could not save the private Figma sign-in'),
    });
  });
  // The database only provides an OS-released write lock. Credentials stay in the owner-only file.
  const busy = () => retry('Could not lock the private Figma sign-in file');
  yield* Effect.scoped(Effect.gen(function* () {
    const lock = yield* Effect.mapError(openDatabase({ filename: file + '.lock', migrations: {}, migrationsTable: 'grant_migrations' }), busy);
    yield* Effect.catchTag(lock.transaction(write), 'SqlError', () => Effect.fail(busy()));
  }));
}

/** `FigmaTokenAnswer`, and the `error` of a request the service sent nowhere. */
const Answer = Schema.Union([
  Schema.Struct({ answered: Schema.Literal(true), status: Schema.Finite, body: Schema.Unknown }),
  Schema.Struct({ answered: Schema.Literal(false), reason: Schema.String }),
]);
const ServiceError = Schema.Struct({ error: Schema.String });

/** Figma's answer to one token request, through the service; how Figma's refusal reads is the caller's. */
function* askForTokens(input: {
  readonly skillSync: SourceDeps['skillSync'];
  readonly request: FigmaTokenRequest;
  readonly refused: () => SignInExpired | ServiceUnavailable;
}): Effect.fn.Return<typeof Tokens.Type, SignInExpired | ServiceUnavailable> {
  const sent = yield* Effect.tryPromise({
    try: async () => {
      const response = await input.skillSync(FIGMA_TOKEN_PATH, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(input.request) });
      return { status: response.status, json: await response.json().catch((): unknown => ({})) };
    },
    // Its message names the route, the status and the service's reason, never a token.
    catch: (cause) => retry(`The Skill Sync service could not be asked for Figma's tokens: ${cause instanceof Error ? cause.message : String(cause)}`),
  });
  if (sent.status !== 200) {
    const said = Option.match(Schema.decodeUnknownOption(ServiceError)(sent.json), { onNone: () => `HTTP ${sent.status}`, onSome: ({ error }) => error });
    return yield* retry(`The Skill Sync service did not ask Figma for tokens: ${said}`);
  }
  const answer = yield* Effect.mapError(Schema.decodeUnknownEffect(Answer)(sent.json), () => retry('The Skill Sync service answered the token request in a way this version does not know'));
  if (!answer.answered) return yield* retry(`Figma gave the Skill Sync service no answer: ${answer.reason}`);
  if (answer.status === 400 || answer.status === 401 || answer.status === 403) return yield* Effect.fail(input.refused());
  if (answer.status !== 200) return yield* retry(`Figma answered the token request with ${answer.status}`);
  return yield* Effect.mapError(Schema.decodeUnknownEffect(Tokens)(answer.body), () => retry('Figma answered the token request in a way this version does not know'));
}

/**
 * The access token, kept in memory: the one in the file while it has more than a day left, else a renewed one, written back.
 * One instance serves every watched Figma file, so they never renew at once and end each other's token.
 */
export class FigmaOAuth implements ISignIn {
  private maybeKept = Option.none<{ readonly token: string; readonly until: number; readonly renewedAt: number }>();
  private readonly one = Semaphore.makeUnsafe(1);

  constructor(private readonly input: { readonly file: string; readonly skillSync: SourceDeps['skillSync']; readonly now: () => number }) {}

  *token({ fresh }: { readonly fresh: boolean }): Effect.fn.Return<string, SignInExpired | ServiceUnavailable> {
    return yield* this.one.withPermit(Effect.gen(() => this.current(fresh)));
  }

  private *current(fresh: boolean): Effect.fn.Return<string, SignInExpired | ServiceUnavailable> {
    const now = this.input.now();
    const kept = this.maybeKept;
    if (Option.isSome(kept) && kept.value.until > now && (!fresh || now - kept.value.renewedAt < RENEWED_JUST_NOW_MS)) return kept.value.token;
    const grant = yield* readGrant(this.input.file);
    // After a refusal, a token from a sign-in made since the kept one was read is tried before anything is renewed.
    const signedInSince = Option.isNone(kept) || kept.value.token !== grant.accessToken;
    if (grant.expiresAt - RENEW_BEFORE_MS > now && (!fresh || signedInSince)) {
      this.maybeKept = Option.some({ token: grant.accessToken, until: grant.expiresAt - RENEW_BEFORE_MS, renewedAt: 0 });
      return grant.accessToken;
    }
    const tokens = yield* askForTokens({
      skillSync: this.input.skillSync,
      request: { grantType: 'refresh_token', refreshToken: grant.refreshToken },
      refused: () => expired('Figma no longer takes the saved sign-in'),
    });
    const renewed: Grant = {
      ...grant,
      accessToken: tokens.access_token,
      refreshToken: Option.getOrElse(Option.fromUndefinedOr(tokens.refresh_token), () => grant.refreshToken),
      expiresAt: now + tokens.expires_in * 1000,
    };
    yield* saveGrant({ file: this.input.file, grant: renewed, maybeRenewing: Option.some(grant) });
    this.maybeKept = Option.some({ token: renewed.accessToken, until: renewed.expiresAt - RENEW_BEFORE_MS, renewedAt: now });
    return renewed.accessToken;
  }
}

export class FigmaLoginFailed extends Data.TaggedError('FigmaLoginFailed')<{ readonly message: string }> {}
const failed = (message: string) => new FigmaLoginFailed({ message });

const NOT_WAITING = 'This computer is not waiting for this Figma link: it was used already, it expired, or a newer `skill-sync figma-login` '
  + 'replaced it. Run `skill-sync figma-login` again.';

interface Waiting {
  readonly state: string;
  readonly verifier: string;
  readonly expiresAt: number;
  readonly done: Deferred.Deferred<string, FigmaLoginFailed>;
}

/**
 * The sign-in `skill-sync figma-login` is waiting on: at most one, so a newer one ends an older one's link. Its PKCE verifier
 * never leaves this process, so a code Figma gave for its link is of use to this daemon alone.
 */
export class FigmaSignIns {
  private maybeWaiting = Option.none<Waiting>();

  constructor(private readonly input: { readonly file: string; readonly skillSync: SourceDeps['skillSync']; readonly now: () => number }) {}

  /** The link to approve, and the sign-in that ends once Figma's answer reaches this daemon, with the account's handle. */
  *open(input: { readonly endpoint: string; readonly machineKey: string }): Effect.fn.Return<{ readonly link: string; readonly signedIn: Effect.Effect<string, FigmaLoginFailed> }> {
    if (Option.isSome(this.maybeWaiting)) Deferred.doneUnsafe(this.maybeWaiting.value.done, Effect.fail(failed('A newer `skill-sync figma-login` replaced this one, so its link no longer works.')));
    const verifier = oauth.generateRandomCodeVerifier();
    const challenge = yield* Effect.promise(() => oauth.calculatePKCECodeChallenge(verifier));
    const state = figmaSignInState({ machineKey: input.machineKey, nonce: oauth.generateRandomState() });
    const done = yield* Deferred.make<string, FigmaLoginFailed>();
    const waiting: Waiting = { state, verifier, expiresAt: this.input.now() + LINK_MS, done };
    this.maybeWaiting = Option.some(waiting);
    const link = new URL(FIGMA_SIGN_IN_PATH, input.endpoint);
    link.search = new URLSearchParams({ state, code_challenge: challenge }).toString();
    const signedIn = Deferred.await(done).pipe(Effect.timeoutOrElse({
      duration: `${LINK_MS} millis`,
      orElse: () => Effect.sync(() => {
        if (Option.contains(this.maybeWaiting, waiting)) this.maybeWaiting = Option.none();
      }).pipe(Effect.andThen(Effect.fail(failed('The link expired before Figma answered. Run `skill-sync figma-login` again.')))),
    }));
    return { link: link.href, signedIn };
  }

  /** Figma's code for `state`, from the service: taken once, for the sign-in waiting on it, and turned into the kept sign-in. */
  *authorized(input: { readonly state: string; readonly code: string }): Effect.fn.Return<FigmaSignInResult, never, HttpClient.HttpClient> {
    const maybeWaiting = Option.filter(this.maybeWaiting, (waiting) => waiting.state === input.state);
    if (Option.isNone(maybeWaiting)) return { ok: false, reason: NOT_WAITING };
    const waiting = maybeWaiting.value;
    // Taken before anything is asked, so the same link answered twice is refused the second time.
    this.maybeWaiting = Option.none();
    const signedIn = yield* Effect.result(Effect.gen(() => this.signIn(waiting, input.code)));
    if (signedIn._tag === 'Failure') {
      Deferred.doneUnsafe(waiting.done, Effect.fail(signedIn.failure));
      return { ok: false, reason: signedIn.failure.message };
    }
    Deferred.doneUnsafe(waiting.done, Effect.succeed(signedIn.success));
    return { ok: true, account: signedIn.success };
  }

  private *signIn(waiting: Waiting, code: string): Effect.fn.Return<string, FigmaLoginFailed, HttpClient.HttpClient> {
    const now = this.input.now();
    if (waiting.expiresAt <= now) return yield* failed('The link expired before Figma answered. Run `skill-sync figma-login` again.');
    const asLoginFailure = (error: SignInExpired | ServiceUnavailable) => failed(error._tag === 'SignInExpired'
      ? 'Figma did not accept the approval, most often because it reached this computer more than 30 seconds after you approved. Run `skill-sync figma-login` again.'
      : `${error.reason}. Run \`skill-sync figma-login\` again in a few minutes.`);
    const tokens = yield* Effect.mapError(Effect.gen(() => askForTokens({
      skillSync: this.input.skillSync,
      request: { grantType: 'authorization_code', code, codeVerifier: waiting.verifier },
      refused: () => expired('Figma did not accept the approval'),
    })), asLoginFailure);
    const maybeRefreshToken = Option.fromUndefinedOr(tokens.refresh_token);
    if (Option.isNone(maybeRefreshToken)) return yield* failed('Figma gave no refresh token, so the sign-in could not be kept. Run `skill-sync figma-login` again.');
    const api = new HttpApi({ client: yield* HttpClient.HttpClient, service: SERVICE, origin: ORIGIN, ...FIGMA_TOKEN, headers: {}, signIn: { *token() { return tokens.access_token; } } });
    const account = yield* Effect.mapError(Effect.gen(() => api.get(`${ORIGIN}/v1/me`, Account, false)),
      (error) => failed(`Figma signed in, but the account could not be read (${error.plain}). Run \`skill-sync figma-login\` again.`));
    const grant: Grant = { account: account.body, accessToken: tokens.access_token, refreshToken: maybeRefreshToken.value, expiresAt: now + tokens.expires_in * 1000 };
    yield* Effect.mapError(Effect.gen(() => saveGrant({ file: this.input.file, grant, maybeRenewing: Option.none() })),
      (error) => failed(`${error.reason}. Check that ~/.jive is writable, then run \`skill-sync figma-login\` again.`));
    return account.body.handle;
  }
}
