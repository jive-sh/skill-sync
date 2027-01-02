import { Array as EffectArray, Option, Predicate, Schema } from 'effect';
import { askJiveDaemon, RUN_JIVE_UPGRADE, type JiveDaemonAnswer } from '../jive-daemon';
import { whyNotAFunctionResult } from './managed-deployment-fetch';
import type { AwaitLiveAnswer } from './managed-wait';

export class WorkerProxyRefused extends Error {}
export const refusedStatus = (status: number) => status >= 400 && status < 500 && status !== 408 && status !== 429;

const ORGANIZATION = 'jive-sh';
const PROXY_TIMEOUT_SECONDS = 30;
/** Enough for base64-encoded worker file transfers up to 16 MiB. */
const PROXY_MAX_CHARACTERS = 24 * 1024 * 1024;
const JIVE_DAEMON_UNREADABLE = 'the daemon could not read that request';

/** Placeholder deployment URL passed to the managed runtime; all network I/O is proxied through `jive-daemon`. */
export const PROXY_DEPLOYMENT_URL = new URL('https://jive-daemon-proxy.invalid/');

export type WorkerSitePath = '/worker/files' | '/worker/feedback' | '/worker/feedback/retract';
export type OrganizationSiteSender = (path: WorkerSitePath, query: Record<string, string>, init: RequestInit) => Promise<Response>;

const responseOf = (envelope: JiveDaemonAnswer) => Option.fromUndefinedOr(envelope.response);

const requireProxiedResponse = (
  envelope: JiveDaemonAnswer,
  requestId: string,
  expectedTag: 'ProxiedWorkerFunction' | 'ProxiedWorkerHttp',
  what: string,
): Record<string, unknown> => {
  const maybeResponse = responseOf(envelope);
  if (Option.isNone(maybeResponse)) {
    throw new Error(`jive-daemon did not return a ${expectedTag} answer for ${what}`);
  }
  const response = maybeResponse.value;
  if ((response._tag === 'Failed' && envelope.requestId === '')
    || (response._tag === 'Refused' && response['reason'] === JIVE_DAEMON_UNREADABLE)) {
    throw new WorkerProxyRefused(`jive-daemon could not read ${what}. To enable worker requests, ${RUN_JIVE_UPGRADE}.`);
  }
  if (response._tag === 'Refused' && typeof response['reason'] === 'string') {
    throw new WorkerProxyRefused(`jive-daemon refused ${what}: ${response['reason']}`);
  }
  if (response._tag === 'Failed' && typeof response['message'] === 'string') {
    throw new Error(`jive-daemon could not answer ${what}: ${response['message']}. Check \`jive daemons\` and retry.`);
  }
  if (envelope.requestId !== requestId || response._tag !== expectedTag) {
    throw new Error(`jive-daemon did not return a ${expectedTag} answer for ${what}`);
  }
  return response;
};

export const decodeProxiedFunction = (envelope: JiveDaemonAnswer, requestId: string): { readonly status: number; readonly bodyJson: string } => {
  const response = requireProxiedResponse(envelope, requestId, 'ProxiedWorkerFunction', 'the worker function proxy request');
  const status = response['status'];
  const bodyJson = response['bodyJson'];
  if (typeof status !== 'number' || !Number.isInteger(status) || typeof bodyJson !== 'string') {
    throw new Error('jive-daemon returned a malformed worker function proxy response');
  }
  return { status, bodyJson };
};

export const decodeProxiedHttp = (envelope: JiveDaemonAnswer, requestId: string): Response => {
  const response = requireProxiedResponse(envelope, requestId, 'ProxiedWorkerHttp', 'the worker HTTP proxy request');
  const status = response['status'];
  const bodyBase64 = response['bodyBase64'];
  const contentType = response['contentType'];
  if (typeof status !== 'number' || !Number.isInteger(status) || typeof bodyBase64 !== 'string') {
    throw new Error('jive-daemon returned a malformed worker HTTP proxy response');
  }
  const headers = new Headers();
  if (typeof contentType === 'string' && contentType.length > 0) headers.set('content-type', contentType);
  return new Response(new Uint8Array(Buffer.from(bodyBase64, 'base64')), { status, headers });
};

const bodyToBase64 = async (body: RequestInit['body']): Promise<Option.Option<string>> => {
  const maybeBody = Option.fromNullishOr(body);
  if (Option.isNone(maybeBody)) return Option.none();
  const present = maybeBody.value;
  if (typeof present === 'string') return Option.some(Buffer.from(present, 'utf8').toString('base64'));
  if (present instanceof Uint8Array) return Option.some(Buffer.from(present).toString('base64'));
  if (present instanceof ArrayBuffer) return Option.some(Buffer.from(new Uint8Array(present)).toString('base64'));
  const bytes = new Uint8Array(await new Response(present).arrayBuffer());
  return Option.some(Buffer.from(bytes).toString('base64'));
};

/**
 * Creates a `typeof fetch` implementation for the managed worker's Convex client that routes every
 * `/api/<query|mutation|action>` call through local `jive-daemon` (`ProxyOrganizationWorkerFunction`).
 * `skill-sync` never receives or holds any session token, derived org token, or worker token.
 */
export const makeJiveDaemonConvexFetch = (home: string, organization = ORGANIZATION): typeof fetch =>
  (async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = new URL(input instanceof Request ? input.url : input);
    const maybeKind = Option.flatMap(
      Option.fromNullOr(/^\/api\/(query|mutation|action)$/.exec(url.pathname)),
      (match) => EffectArray.get(match, 1),
    );
    if (Option.isNone(maybeKind)) {
      throw new Error(`Unexpected Convex RPC path through worker proxy: ${url.pathname}`);
    }
    const kind = maybeKind.value as 'query' | 'mutation' | 'action';
    const maybeInit = Option.fromUndefinedOr(init);
    const rawBody = input instanceof Request
      ? await input.text()
      : Option.match(
        Option.flatMap(maybeInit, (options) => Option.fromNullishOr(options.body)),
        { onNone: () => '', onSome: (body) => (typeof body === 'string' ? body : '') },
      );
    let parsed: unknown;
    try {
      parsed = JSON.parse(rawBody);
    } catch {
      throw new Error(`Worker proxy received non-JSON Convex RPC body for ${url.pathname}`);
    }
    if (!Predicate.isObject(parsed)) {
      throw new Error(`Worker proxy received Convex RPC without function path on ${url.pathname}`);
    }
    const fnPath = 'path' in parsed ? parsed['path'] : '';
    if (typeof fnPath !== 'string' || fnPath.length === 0) {
      throw new Error(`Worker proxy received Convex RPC without function path on ${url.pathname}`);
    }
    const rawArgs: unknown = 'args' in parsed
      ? Option.getOrElse(Option.fromNullishOr(parsed['args']), () => ({}))
      : {};
    const maybeUnwrappedArgs: Option.Option<unknown> = Array.isArray(rawArgs)
      ? (rawArgs.length === 1 ? EffectArray.head(rawArgs) : Option.none())
      : Option.some(rawArgs);
    const maybeArgsRecord = Option.filter(
      maybeUnwrappedArgs,
      (value): value is Record<string, unknown> => Predicate.isObject(value) && !Array.isArray(value),
    );
    if (Option.isNone(maybeArgsRecord)) {
      throw new Error(`Worker proxy received unsupported Convex RPC args shape on ${url.pathname}`);
    }
    const unwrappedArgs = maybeArgsRecord.value;
    const argsJson = JSON.stringify(unwrappedArgs);
    const maybeSignal = Option.flatMap(maybeInit, (options) => Option.fromNullishOr(options.signal));
    const answer = await askJiveDaemon({
      home,
      ...(fnPath === 'workers:take' && 'reportOnly' in unwrappedArgs && Option.isSome(maybeSignal) ? { signal: maybeSignal.value } : {}),
      request: {
        _tag: 'ProxyOrganizationWorkerFunction',
        organization,
        kind,
        path: fnPath,
        argsJson,
      },
      what: `the worker proxy call to ${fnPath}`,
      timeoutSeconds: PROXY_TIMEOUT_SECONDS,
      maxCharacters: PROXY_MAX_CHARACTERS,
    });
    const proxied = decodeProxiedFunction(answer, answer.sentId);
    const response = new Response(proxied.bodyJson, {
      status: proxied.status,
      headers: { 'content-type': 'application/json' },
    });
    const maybeRefusal = whyNotAFunctionResult({ ok: response.ok, status: response.status, text: proxied.bodyJson });
    if (Option.isSome(maybeRefusal)) {
      const message = `the managed deployment answered ${url.pathname} with HTTP ${response.status}${maybeRefusal.value}`;
      if (refusedStatus(response.status)) throw new WorkerProxyRefused(message);
      throw new Error(message);
    }
    return response;
  }) as typeof fetch;

/**
 * Creates an `OrganizationSiteSender` that proxies `/worker/files`, `/worker/feedback`, and `/worker/feedback/retract`
 * through local `jive-daemon` (`ProxyOrganizationWorkerHttp`), with zero worker tokens.
 */
export const makeJiveDaemonSiteSender = (home: string, organization = ORGANIZATION): OrganizationSiteSender =>
  async (path, query, init) => {
    const method = Option.getOrElse(Option.fromUndefinedOr(init.method), () => 'GET').toUpperCase();
    if (method !== 'GET' && method !== 'POST') {
      throw new Error(`Unsupported worker HTTP proxy method: ${method}`);
    }
    const search = new URLSearchParams(query).toString();
    const pathAndQuery = search.length > 0 ? `${path}?${search}` : path;
    const headers = new Headers(init.headers);
    const maybeContentType = Option.fromNullOr(headers.get('content-type'));
    const maybeBodyBase64 = method === 'POST' ? await bodyToBase64(init.body) : Option.none<string>();
    const answer = await askJiveDaemon({
      home,
      request: {
        _tag: 'ProxyOrganizationWorkerHttp',
        organization,
        method,
        pathAndQuery,
        ...(Option.isSome(maybeContentType) ? { contentType: maybeContentType.value } : {}),
        ...(Option.isSome(maybeBodyBase64) ? { bodyBase64: maybeBodyBase64.value } : {}),
      },
      what: `the worker HTTP proxy request to ${path}`,
      timeoutSeconds: PROXY_TIMEOUT_SECONDS,
      maxCharacters: PROXY_MAX_CHARACTERS,
    });
    return decodeProxiedHttp(answer, answer.sentId);
  };

/**
 * Verifies local `jive-daemon` is reachable and signed in, then returns proxy transports for Convex worker RPCs and
 * worker HTTP routes.
 */
/** How much longer than its wait skill-sync gives jive-daemon to answer a live wait. */
const LIVE_WAIT_GRACE_SECONDS = 30;
/** The steps of a live wait's answer are few: its size is bounded by the steps a worker serves. */
const LIVE_WAIT_MAX_CHARACTERS = 1024 * 1024;

/**
 * One wait on the organization's live `workers:waiting` query for `steps`, held by jive-daemon
 * (`AwaitOrganizationWorkerQuery`): skill-sync never sees the session it is watched with. A jive-daemon too old to hold
 * one, or a refusal (an organization without the query), is `Unsupported`; a daemon that couldn't be asked is `Failed`.
 */
export const makeJiveDaemonLiveWait = (
  home: string,
  steps: ReadonlyArray<{ readonly workflow: string; readonly step: string }>,
  organization = ORGANIZATION,
): AwaitLiveAnswer => async ({ maybeSkipJson, waitSeconds, signal }) => {
  let answer: Awaited<ReturnType<typeof askJiveDaemon>>;
  try {
    answer = await askJiveDaemon({
      home,
      request: {
        _tag: 'AwaitOrganizationWorkerQuery', organization, path: 'workers:waiting', argsJson: JSON.stringify({ steps }),
        ...(Option.isSome(maybeSkipJson) ? { skipJson: maybeSkipJson.value } : {}), waitSeconds,
      },
      what: 'the live wait for managed work',
      timeoutSeconds: waitSeconds + LIVE_WAIT_GRACE_SECONDS,
      maxCharacters: LIVE_WAIT_MAX_CHARACTERS,
      signal,
    });
  } catch (error) {
    return { _tag: 'Failed', reason: error instanceof Error ? error.message : 'jive-daemon could not be asked' };
  }
  const maybeResponse = responseOf(answer);
  if (answer.requestId === '' || Option.exists(maybeResponse, (response) => response._tag === 'Refused' && response['reason'] === JIVE_DAEMON_UNREADABLE)) {
    return { _tag: 'Unsupported', reason: `jive-daemon can't wait for tasks live; ${RUN_JIVE_UPGRADE}` };
  }
  if (answer.requestId !== answer.sentId) return { _tag: 'Failed', reason: 'jive-daemon answered another request' };
  if (Option.isNone(maybeResponse)) return { _tag: 'Failed', reason: 'jive-daemon gave no answer to the live wait' };
  const response = maybeResponse.value;
  if (response._tag === 'WorkerQueryAnswer' && typeof response['valueJson'] === 'string') return { _tag: 'Answer', valueJson: response['valueJson'] };
  if (response._tag === 'WorkerQueryWaitEnded') return { _tag: 'Ended' };
  if (response._tag === 'Refused' && typeof response['reason'] === 'string') return { _tag: 'Unsupported', reason: `the live wait was refused: ${response['reason']}` };
  if (response._tag === 'Failed' && typeof response['message'] === 'string') return { _tag: 'Failed', reason: response['message'] };
  return { _tag: 'Failed', reason: 'jive-daemon gave no answer to the live wait' };
};

const RenewedReport = Schema.fromJsonString(Schema.Struct({
  status: Schema.Literal('success'), value: Schema.Struct({ renewInMs: Schema.Finite }),
}));
const decodeRenewedReport = Schema.decodeUnknownOption(RenewedReport);

/**
 * Renews this machine's model report while it waits (`workers:reportModels`), through jive-daemon, as `take` would
 * report it. Answers how soon the organization wants it renewed again, or none when the report was refused, as by an
 * organization or jive-daemon that doesn't keep reports between takes.
 */
export const makeJiveDaemonModelReport = (home: string, organization = ORGANIZATION) => {
  const request = makeJiveDaemonConvexFetch(home, organization);
  return async (report: { readonly packageVersions: Readonly<Record<string, string>>; readonly modelOffers: ReadonlyArray<object> }) => {
    try {
      const response = await request(new URL('/api/mutation', PROXY_DEPLOYMENT_URL), {
        method: 'POST', body: JSON.stringify({ path: 'workers:reportModels', args: [report] }),
      });
      return Option.map(decodeRenewedReport(await response.text()), ({ value }) => value.renewInMs);
    } catch {
      return Option.none<number>();
    }
  };
};

/**
 * Refuses a session answer other than `SignedIn`. Only a signed-out answer, or a sign-in still waiting for approval, says
 * to sign in: an answer to another request, or one jive-daemon couldn't give, says why, since signing in changes nothing.
 */
const requireSignedIn = (answer: JiveDaemonAnswer & { readonly sentId: string }): void => {
  const maybeResponse = responseOf(answer);
  const unanswered = (reason: string) => new Error(`could not learn from jive-daemon whether this machine is signed in to Jive: ${reason}`);
  if (Option.exists(maybeResponse, (response) => response._tag === 'Failed') && answer.requestId === '') {
    throw unanswered(`it could not read the request, so it is older than skill-sync needs; ${RUN_JIVE_UPGRADE}`);
  }
  if (answer.requestId !== answer.sentId) throw unanswered('it answered another request');
  if (Option.isNone(maybeResponse)) throw unanswered('its answer was neither signed in nor signed out');
  const response = maybeResponse.value;
  if (response._tag === 'SignedIn') return;
  if (response._tag === 'SignedOut' || response._tag === 'SigningIn') throw new Error('jive-daemon is not signed in to Jive; run `jive user login`');
  if (response._tag === 'Failed' && typeof response['message'] === 'string') throw unanswered(response['message']);
  throw unanswered('its answer was neither signed in nor signed out');
};

export const managedWorkerProxy = async (home: string, organization = ORGANIZATION) => {
  requireSignedIn(await askJiveDaemon({
    home,
    request: { _tag: 'GetSession' },
    what: 'the Jive session check for managed work',
  }));
  return {
    deployment: PROXY_DEPLOYMENT_URL,
    request: makeJiveDaemonConvexFetch(home, organization),
    sendHttp: makeJiveDaemonSiteSender(home, organization),
  };
};
