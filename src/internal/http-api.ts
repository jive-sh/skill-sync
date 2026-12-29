/** A source's calls to its service: signed in, bounded, and every answer that is not one mapped to why (`SourceFailure`). */
import { Effect, pipe, Schema } from 'effect';
import { FetchHttpClient, type HttpClient, HttpClientRequest, HttpClientResponse } from 'effect/http';
import { Refused, ServiceUnavailable, SignInExpired, type SourceFailure } from './service-failures';
import type { ISignIn } from './sign-in';

const CALL_LIMIT = '30 seconds';
/** Answers kept to ask the service only whether they changed: the newest this many. */
const ANSWERS_KEPT = 500;
/** A 429 that says to wait no longer than this is waited out and asked again, this many times at most; a longer one fails. */
const LIMIT_WAIT_MAX_SECONDS = 30;
const LIMIT_WAITS_MAX = 3;

/** The seconds a 429 says to wait, by its `retry-after` header in seconds; none where it names no wait this waits out. Pure. */
export const limitWaitSeconds = (input: { readonly status: number; readonly headers: Readonly<Record<string, string | undefined>> }): number | undefined => {
  if (input.status !== 429) return undefined;
  const seconds = Number(input.headers['retry-after']);
  return Number.isFinite(seconds) && seconds >= 0 && seconds <= LIMIT_WAIT_MAX_SECONDS ? seconds : undefined;
};

/** Google's words for a limit reached, which it answers with 403; GitHub's are in its headers, or say "rate limit". */
const LIMIT_WORDS = /rate ?limit|quota|userRateLimitExceeded|dailyLimitExceeded|RESOURCE_EXHAUSTED/i;

/** What an answer that is not a success means. A 403 is a limit reached only where the service says so. Pure. */
export const failureOf = (input: { readonly service: string; readonly status: number; readonly headers: Readonly<Record<string, string | undefined>>; readonly text: string }): SourceFailure => {
  const { service, status, headers, text } = input;
  const reason = `HTTP ${status}: ${text.slice(0, 300)}`;
  if (status === 401) return new SignInExpired({ service, reason, plain: `${service} needs signing in again` });
  const limited = status === 403 && (headers['x-ratelimit-remaining'] === '0' || headers['retry-after'] !== undefined || LIMIT_WORDS.test(text));
  if (limited || status === 429) return new ServiceUnavailable({ service, reason, plain: `${service}'s limit on requests is reached` });
  if (status === 408 || status >= 500) return new ServiceUnavailable({ service, reason, plain: `${service} is at fault (${status})` });
  return new Refused({ service, reason, status, plain: status === 404 ? 'not there, or the signed-in account can\'t see it' : status === 403 ? 'the signed-in account isn\'t allowed to' : `${service} refused (${status})` });
};

export interface Answer<A> {
  readonly body: A;
  readonly headers: Readonly<Record<string, string | undefined>>;
}

export class HttpApi {
  private readonly answers = new Map<string, { readonly etag: string; readonly json: unknown; readonly headers: Answer<unknown>['headers'] }>();

  constructor(private readonly input: {
    readonly privateContent?: boolean;
    readonly service: string;
    /** The only origin the token is ever sent to. */
    readonly origin: string;
    /**
     * How the token is sent: in `authorization`, an OAuth token as `Bearer` and a Discord bot's as `Bot`; or alone in a header
     * the service names, as Figma takes a personal access token in `x-figma-token`.
     */
    readonly scheme: 'Bearer' | 'Bot' | { readonly header: string };
    /** Statuses besides 401 the service answers a token it no longer takes with, as Figma answers 403: a fresh one is asked for once. */
    readonly refusesTokenWith?: ReadonlyArray<number>;
    readonly headers: Readonly<Record<string, string>>;
    readonly client: HttpClient.HttpClient;
    readonly signIn: ISignIn;
    /** Services with per-method quotas can defer calls across turns, including a long Retry-After. */
    readonly limitedUntil?: (input: { readonly url: string; readonly until: number }) => void;
  }) {}

  *get<A>(url: string, schema: Schema.Codec<A, unknown>, retry = true): Effect.fn.Return<Answer<A>, SourceFailure> {
    const kept = this.answers.get(url);
    const request = HttpClientRequest.get(url);
    const response = yield* this.request(kept === undefined ? request : HttpClientRequest.setHeader(request, 'if-none-match', kept.etag), retry);
    if (response.status === 304 && kept !== undefined) return yield* this.decoded({ json: kept.json, headers: kept.headers }, schema);
    const json = yield* this.jsonOf(response);
    const etag = response.headers['etag'];
    if (etag !== undefined && !this.input.privateContent) {
      this.answers.delete(url);
      this.answers.set(url, { etag, json, headers: response.headers });
      if (this.answers.size > ANSWERS_KEPT) this.answers.delete(this.answers.keys().next().value!);
    }
    return yield* this.decoded({ json, headers: response.headers }, schema);
  }

  *send<A>(call: { readonly method: 'POST' | 'PATCH'; readonly url: string; readonly body: unknown; readonly retry?: boolean }, schema: Schema.Codec<A, unknown>): Effect.fn.Return<Answer<A>, SourceFailure> {
    const request = HttpClientRequest.make(call.method)(call.url);
    const payload = call.body instanceof URLSearchParams ? HttpClientRequest.bodyUrlParams(request, Object.fromEntries(call.body))
      : HttpClientRequest.bodyJsonUnsafe(request, call.body);
    const response = yield* this.request(payload, call.retry);
    return yield* this.decoded({ json: yield* this.jsonOf(response), headers: response.headers }, schema);
  }

  *verifyFile(url: string, expected: Buffer): Effect.fn.Return<void, SourceFailure> {
    const response = yield* Effect.provideService(Effect.gen(() => this.request(HttpClientRequest.get(url), false)), FetchHttpClient.RequestInit, { redirect: 'error' });
    const missing = () => new ServiceUnavailable({ service: this.input.service, reason: 'Image bytes are not confirmed', plain: 'Image bytes are not confirmed' });
    const data = yield* pipe(response.arrayBuffer, Effect.mapError(missing),
      Effect.timeoutOrElse({ duration: CALL_LIMIT, orElse: () => Effect.fail(missing()) }));
    if (!Buffer.from(data).equals(expected)) return yield* Effect.fail(missing());
  }

  *upload<A>(url: string, body: FormData | Uint8Array, schema: Schema.Codec<A, unknown>, headers: Record<string, string> = {}): Effect.fn.Return<A, SourceFailure> {
    const request = HttpClientRequest.setHeaders(HttpClientRequest.post(url), headers);
    const payload = body instanceof FormData ? HttpClientRequest.bodyFormData(request, body)
      : HttpClientRequest.bodyUint8Array(request, body, headers['content-type']);
    const response = yield* Effect.provideService(Effect.gen(() => this.request(payload, false)), FetchHttpClient.RequestInit, { redirect: 'error' });
    return (yield* this.decoded({ json: yield* this.jsonOf(response), headers: response.headers }, schema)).body;
  }

  /** A signed upload endpoint gets only the file and its signed headers. Never forward our API credentials or follow a redirect. */
  *sendFile(input: { url: string; method: 'POST' | 'PUT'; bytes: Uint8Array; mime: string; headers?: Record<string, string> }): Effect.fn.Return<void, SourceFailure> {
    const request = HttpClientRequest.bodyUint8Array(HttpClientRequest.make(input.method)(input.url), input.bytes, input.mime);
    const failed = () => new ServiceUnavailable({ service: this.input.service, reason: 'Image upload failed', plain: 'Image upload failed' });
    const response = yield* pipe(
      this.input.client.execute(HttpClientRequest.setHeaders(request, input.headers ?? {})),
      Effect.provideService(FetchHttpClient.RequestInit, { redirect: 'error' }),
      Effect.mapError(failed),
      Effect.timeoutOrElse({ duration: CALL_LIMIT, orElse: () => Effect.fail(failed()) }),
    );
    if (response.status < 200 || response.status >= 300) return yield* Effect.fail(failed());
  }

  /** A request whose answer says nothing but that it was done, such as adding or taking off a reaction. */
  *act(call: { readonly method: 'PUT' | 'DELETE'; readonly url: string; readonly retry?: boolean }): Effect.fn.Return<void, SourceFailure> {
    yield* this.request(HttpClientRequest.make(call.method)(call.url), call.retry);
  }

  /**
   * Sends it signed in. A token the service refuses is asked for again once: it can run out while it is kept. A limit reached
   * whose answer says how soon to ask again is waited out, so a service that bans callers who ask again too soon never does.
   */
  private *request(request: HttpClientRequest.HttpClientRequest, retry = true): Effect.fn.Return<HttpClientResponse.HttpClientResponse, SourceFailure> {
    const { service, origin, scheme, headers, client, signIn } = this.input;
    if (new URL(request.url).origin !== origin) return yield* Effect.fail(new Refused({ service, reason: `${new URL(request.url).origin} is not ${origin}, the one place its sign-in is for`, status: null, plain: `${service} pointed somewhere else` }));
    let fresh = false;
    /** A fresh token already asked for, after a refusal that may be the service's answer to the token. */
    let renewed: string | undefined;
    for (let waits = 0; ;) {
      const token = renewed ?? (yield* signIn.token({ fresh }));
      renewed = undefined;
      const signed = typeof scheme === 'string' ? HttpClientRequest.setHeader(request, 'authorization', `${scheme} ${token}`) : HttpClientRequest.setHeader(request, scheme.header, token);
      const response = yield* pipe(
        client.execute(pipe(signed, HttpClientRequest.setHeaders(headers))),
        Effect.mapError((e) => new ServiceUnavailable({ service, reason: this.input.privateContent ? 'request failed' : e.message, plain: `${service} can't be reached` })),
        Effect.timeoutOrElse({ duration: CALL_LIMIT, orElse: () => Effect.fail(new ServiceUnavailable({ service, reason: `no answer within ${CALL_LIMIT}`, plain: `${service} didn't answer` })) }),
      );
      if ((response.status >= 200 && response.status < 300) || response.status === 304) return response;
      if (response.status === 429 && this.input.limitedUntil !== undefined) {
        const seconds = Number(response.headers['retry-after']);
        this.input.limitedUntil({ url: request.url, until: Date.now() + (Number.isFinite(seconds) && seconds >= 0 ? seconds : 60) * 1000 });
      }
      const wait = limitWaitSeconds(response);
      if (retry && wait !== undefined && waits < LIMIT_WAITS_MAX) {
        waits += 1;
        yield* Effect.sleep(`${Math.ceil(wait * 1000)} millis`);
        continue;
      }
      const failure = failureOf({ service, status: response.status, headers: response.headers, text: this.input.privateContent ? '' : yield* Effect.orElseSucceed(response.text, () => '') });
      if (!retry || fresh) return yield* Effect.fail(failure);
      if (failure._tag !== 'SignInExpired') {
        // A refusal that may be about the token is asked again only with a token that differs: the same one would be refused.
        if (this.input.refusesTokenWith?.includes(response.status) !== true) return yield* Effect.fail(failure);
        renewed = yield* signIn.token({ fresh: true });
        if (renewed === token) return yield* Effect.fail(failure);
      }
      fresh = true;
    }
  }

  /** The answer's JSON. A body that ends early says nothing about the request: for a post, it may have landed. */
  private *jsonOf(response: HttpClientResponse.HttpClientResponse): Effect.fn.Return<unknown, SourceFailure> {
    return yield* pipe(
      response.json,
      Effect.mapError((e) => new ServiceUnavailable({ service: this.input.service, reason: this.input.privateContent ? 'unreadable response' : `its answer could not be read: ${e.message}`, plain: `${this.input.service}'s answer was cut short` })),
      Effect.timeoutOrElse({ duration: CALL_LIMIT, orElse: () => Effect.fail(new ServiceUnavailable({ service: this.input.service, reason: `its answer did not end within ${CALL_LIMIT}`, plain: `${this.input.service}'s answer was cut short` })) }),
    );
  }

  private *decoded<A>(answer: { readonly json: unknown; readonly headers: Answer<A>['headers'] }, schema: Schema.Codec<A, unknown>): Effect.fn.Return<Answer<A>, SourceFailure> {
    const body = yield* Effect.mapError(Schema.decodeUnknownEffect(schema)(answer.json), (e) => new ServiceUnavailable({ service: this.input.service, reason: this.input.privateContent ? 'unrecognized response' : `an answer of a shape this version does not know: ${e.message.slice(0, 300)}`, plain: `${this.input.service} answered in a way this version doesn't know` }));
    return { body, headers: answer.headers };
  }
}
