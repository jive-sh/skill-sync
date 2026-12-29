import { Option } from 'effect';
import { askJiveDaemon, RUN_JIVE_UPGRADE, type JiveDaemonAnswer } from '../jive-daemon';
import { whyNotAFunctionResult } from './managed-deployment-fetch';
import { makeOrganizationSite } from './organization-site';

const ORGANIZATION = 'jive-sh';
const PROXY_TIMEOUT_SECONDS = 30;
/** Enough for base64-encoded worker file transfers up to 16 MiB. */
const PROXY_MAX_CHARACTERS = 24 * 1024 * 1024;
const DIRECT_FETCH_TIMEOUT_MS = 15_000;
const UNSUPPORTED_PROXY_REQUEST_MESSAGE = 'the daemon could not read that request';

/** Placeholder deployment URL passed to the managed runtime; all network I/O is proxied through `jive-daemon`. */
export const PROXY_DEPLOYMENT_URL = new URL('https://jive-daemon-proxy.invalid/');

export type WorkerSitePath = '/worker/files' | '/worker/feedback' | '/worker/feedback/retract';
export type WorkerGrantPurpose = 'work' | 'intake';
export type OrganizationSiteSender = (path: WorkerSitePath, query: Record<string, string>, init: RequestInit) => Promise<Response>;

export interface WorkerProxyFallbackOptions {
  /** Override the direct HTTP client used only when falling back to `GetWorkerToken` against a pre-0.42.0 `jive-daemon`. */
  readonly fallbackFetch?: typeof fetch;
  /** Override the one-time fallback notice logger (defaults to `console.warn`). */
  readonly onFallback?: (message: string) => void;
}

const loggedFallbackTargets = new Set<string>();

const fallbackTargetKey = (home: string, organization: string) => `${home}\0${organization}`;

const noteWorkerTokenFallback = (home: string, organization: string, onFallback?: (message: string) => void) => {
  const key = fallbackTargetKey(home, organization);
  if (loggedFallbackTargets.has(key)) return;
  loggedFallbackTargets.add(key);
  const message =
    `[skill refinement] jive-daemon is pre-0.42.0 and does not support worker proxy requests yet; `
    + `falling back to GetWorkerToken for ${organization} (${RUN_JIVE_UPGRADE})`;
  if (onFallback !== undefined) {
    onFallback(message);
  } else {
    console.warn(message);
  }
};

const noteWorkerProxySucceeded = (home: string, organization: string) => {
  loggedFallbackTargets.delete(fallbackTargetKey(home, organization));
};

/**
 * Whether `jive-daemon` could not decode a proxy request (pre-0.42.0 `jive-daemon` answers unknown request tags
 * with `"the daemon could not read that request"`). Never matches auth/permission refusals or upstream org errors.
 */
export const isUnsupportedProxyRequestAnswer = (envelope: JiveDaemonAnswer): boolean => {
  const response = envelope.response;
  if (response?._tag === 'Failed' && envelope.requestId === '' && response['message'] === UNSUPPORTED_PROXY_REQUEST_MESSAGE) {
    return true;
  }
  if (response?._tag === 'Refused' && response['reason'] === UNSUPPORTED_PROXY_REQUEST_MESSAGE) {
    return true;
  }
  return false;
};

export const decodeWorkerGrant = (
  envelope: JiveDaemonAnswer,
  requestId: string,
  purpose: WorkerGrantPurpose,
  now: number,
  organization = ORGANIZATION,
) => {
  const response = envelope.response;
  // One connection carries one request, so a refusal on it answers this one, even under the empty id jive-daemon gives a request it could not read.
  if (response?._tag === 'Refused' && typeof response['reason'] === 'string') {
    throw new Error(`jive-daemon refused the worker grant: ${response['reason']}`);
  }
  if (response?._tag === 'Failed' && typeof response['message'] === 'string') {
    throw new Error(
      envelope.requestId === ''
        ? `jive-daemon could not read the GetWorkerToken request ("${response['message']}"); jive-daemon before 0.23.0 does not have that request`
        : `jive-daemon could not answer the worker grant: ${response['message']}`,
    );
  }
  const token = response?.['token'];
  const expiresAt = response?.['expiresAt'];
  const deploymentUrl = response?.['deployment'];
  if (
    envelope.requestId !== requestId
    || response?._tag !== 'WorkerToken'
    || response['organization'] !== organization
    || response['purpose'] !== purpose
    || typeof deploymentUrl !== 'string'
    || typeof token !== 'string'
    || !/^[\w-]+\.[\w-]+\.[\w-]+$/.test(token)
    || typeof expiresAt !== 'number'
    || !Number.isSafeInteger(expiresAt)
    || expiresAt <= now
    || expiresAt > now + 600_000
  ) {
    throw new Error('Jive daemon did not return a current worker grant');
  }
  const deployment = new URL(deploymentUrl);
  const target = /^https:\/\/([a-z0-9-]+)\.convex\.cloud$/.exec(deployment.origin);
  if (target === null || deployment.href !== deployment.origin + '/') {
    throw new Error('Jive daemon did not return a managed Convex target');
  }
  return { deployment, site: new URL('https://' + target[1] + '.convex.site'), token };
};

type WorkerGrantRequester = (purpose: WorkerGrantPurpose) => Promise<ReturnType<typeof decodeWorkerGrant>>;

const makeGrantRequester = (home: string, organization: string): WorkerGrantRequester => {
  let expectedOrigin: string | undefined;
  return async (purpose: WorkerGrantPurpose) => {
    const answer = await askJiveDaemon({
      home,
      request: { _tag: 'GetWorkerToken', organization, purpose },
      what: 'the worker grant request',
    });
    const grant = decodeWorkerGrant(answer, answer.sentId, purpose, Date.now(), organization);
    if (expectedOrigin !== undefined && grant.deployment.origin !== expectedOrigin) {
      throw new Error('Managed organization target changed');
    }
    expectedOrigin = grant.deployment.origin;
    return grant;
  };
};

const requireProxiedResponse = (
  envelope: JiveDaemonAnswer,
  requestId: string,
  expectedTag: 'ProxiedWorkerFunction' | 'ProxiedWorkerHttp',
  what: string,
): Record<string, unknown> => {
  const response = envelope.response;
  if (response?._tag === 'Refused' && typeof response['reason'] === 'string') {
    throw new Error(`jive-daemon refused ${what}: ${response['reason']}`);
  }
  if (response?._tag === 'Failed' && typeof response['message'] === 'string') {
    throw new Error(
      envelope.requestId === ''
        ? `jive-daemon could not read ${what} ("${response['message']}"); ${RUN_JIVE_UPGRADE}`
        : `jive-daemon could not answer ${what}: ${response['message']}`,
    );
  }
  if (envelope.requestId !== requestId || response?._tag !== expectedTag) {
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

const bodyToBytes = async (body: RequestInit['body']): Promise<Uint8Array<ArrayBuffer> | undefined> => {
  if (body === undefined || body === null) return undefined;
  if (typeof body === 'string') return new TextEncoder().encode(body);
  if (body instanceof Uint8Array) return new Uint8Array(body);
  if (body instanceof ArrayBuffer) return new Uint8Array(body);
  return new Uint8Array(await new Response(body).arrayBuffer());
};

const purposeForSitePath = (path: WorkerSitePath): WorkerGrantPurpose =>
  path === '/worker/files' ? 'work' : 'intake';

const createJiveDaemonConvexFetch = (
  home: string,
  organization: string,
  requestGrant: WorkerGrantRequester,
  options?: WorkerProxyFallbackOptions,
): typeof fetch =>
  (async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = new URL(input instanceof Request ? input.url : input);
    const match = /^\/api\/(query|mutation|action)$/.exec(url.pathname);
    if (match === null) {
      throw new Error(`Unexpected Convex RPC path through worker proxy: ${url.pathname}`);
    }
    const kind = match[1] as 'query' | 'mutation' | 'action';
    const rawBody = input instanceof Request ? await input.text() : typeof init?.body === 'string' ? init.body : '';
    let parsed: { readonly path?: unknown; readonly args?: unknown };
    try {
      parsed = JSON.parse(rawBody);
    } catch {
      throw new Error(`Worker proxy received non-JSON Convex RPC body for ${url.pathname}`);
    }
    const fnPath = parsed.path;
    if (typeof fnPath !== 'string' || fnPath.length === 0) {
      throw new Error(`Worker proxy received Convex RPC without function path on ${url.pathname}`);
    }
    const rawArgs = parsed.args ?? {};
    const unwrappedArgs = Array.isArray(rawArgs) ? (rawArgs.length === 1 ? rawArgs[0] : undefined) : rawArgs;
    if (typeof unwrappedArgs !== 'object' || unwrappedArgs === null || Array.isArray(unwrappedArgs)) {
      throw new Error(`Worker proxy received unsupported Convex RPC args shape on ${url.pathname}`);
    }
    const argsJson = JSON.stringify(unwrappedArgs);
    const answer = await askJiveDaemon({
      home,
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
    if (isUnsupportedProxyRequestAnswer(answer)) {
      noteWorkerTokenFallback(home, organization, options?.onFallback);
      const grant = await requestGrant('work');
      const targetUrl = new URL(`${url.pathname}${url.search}`, grant.deployment);
      const headers = new Headers(input instanceof Request ? input.headers : init?.headers);
      if (!headers.has('content-type')) headers.set('content-type', 'application/json');
      headers.set('authorization', 'Bearer ' + grant.token);
      const directFetch = options?.fallbackFetch ?? globalThis.fetch;
      const response = await directFetch(targetUrl, {
        method: input instanceof Request ? input.method : (init?.method ?? 'POST'),
        headers,
        body: rawBody,
        redirect: 'error',
        signal: init?.signal ?? AbortSignal.timeout(DIRECT_FETCH_TIMEOUT_MS),
      });
      const maybeRefusal = whyNotAFunctionResult({ ok: response.ok, status: response.status, text: await response.clone().text() });
      if (Option.isSome(maybeRefusal)) {
        throw new Error(`the managed deployment answered ${url.pathname} with HTTP ${response.status}${maybeRefusal.value}`);
      }
      return response;
    }
    const proxied = decodeProxiedFunction(answer, answer.sentId);
    noteWorkerProxySucceeded(home, organization);
    const response = new Response(proxied.bodyJson, {
      status: proxied.status,
      headers: { 'content-type': 'application/json' },
    });
    const maybeRefusal = whyNotAFunctionResult({ ok: response.ok, status: response.status, text: proxied.bodyJson });
    if (Option.isSome(maybeRefusal)) {
      throw new Error(`the managed deployment answered ${url.pathname} with HTTP ${response.status}${maybeRefusal.value}`);
    }
    return response;
  }) as typeof fetch;

/**
 * Creates a `typeof fetch` implementation for the managed worker's Convex client that routes every
 * `/api/<query|mutation|action>` call through local `jive-daemon` (`ProxyOrganizationWorkerFunction`).
 * On `jive >= 0.42.0`, `skill-sync` never requests or holds a worker token. When local `jive-daemon` is
 * pre-0.42.0 and cannot read proxy requests, it automatically falls back to `GetWorkerToken` + direct Convex fetch.
 */
export const makeJiveDaemonConvexFetch = (
  home: string,
  organization = ORGANIZATION,
  options?: WorkerProxyFallbackOptions,
): typeof fetch => createJiveDaemonConvexFetch(home, organization, makeGrantRequester(home, organization), options);

const createJiveDaemonSiteSender = (
  home: string,
  organization: string,
  requestGrant: WorkerGrantRequester,
  options?: WorkerProxyFallbackOptions,
): OrganizationSiteSender =>
  async (path, query, init) => {
    const method = (init.method ?? 'GET').toUpperCase();
    if (method !== 'GET' && method !== 'POST') {
      throw new Error(`Unsupported worker HTTP proxy method: ${method}`);
    }
    const search = new URLSearchParams(query).toString();
    const pathAndQuery = search.length > 0 ? `${path}?${search}` : path;
    const headers = new Headers(init.headers);
    const contentType = headers.get('content-type') ?? undefined;
    const { body: rawBody, ...restInit } = init;
    const bodyBytes = method === 'POST' ? await bodyToBytes(rawBody) : undefined;
    const bodyBase64 = bodyBytes !== undefined ? Buffer.from(bodyBytes).toString('base64') : undefined;
    const answer = await askJiveDaemon({
      home,
      request: {
        _tag: 'ProxyOrganizationWorkerHttp',
        organization,
        method,
        pathAndQuery,
        ...(contentType !== undefined ? { contentType } : {}),
        ...(bodyBase64 !== undefined ? { bodyBase64 } : {}),
      },
      what: `the worker HTTP proxy request to ${path}`,
      timeoutSeconds: PROXY_TIMEOUT_SECONDS,
      maxCharacters: PROXY_MAX_CHARACTERS,
    });
    if (isUnsupportedProxyRequestAnswer(answer)) {
      noteWorkerTokenFallback(home, organization, options?.onFallback);
      const grant = await requestGrant(purposeForSitePath(path));
      const directFetch = options?.fallbackFetch ?? globalThis.fetch;
      return await makeOrganizationSite({
        site: grant.site,
        token: async () => grant.token,
        request: directFetch,
      })(path, query, {
        ...restInit,
        method,
        ...(bodyBytes !== undefined ? { body: bodyBytes } : {}),
      });
    }
    const response = decodeProxiedHttp(answer, answer.sentId);
    noteWorkerProxySucceeded(home, organization);
    return response;
  };

/**
 * Creates an `OrganizationSiteSender` that proxies `/worker/files`, `/worker/feedback`, and `/worker/feedback/retract`
 * through local `jive-daemon` (`ProxyOrganizationWorkerHttp`), falling back to `GetWorkerToken` + direct HTTPS
 * calls only when local `jive-daemon` is pre-0.42.0 and cannot read proxy requests.
 */
export const makeJiveDaemonSiteSender = (
  home: string,
  organization = ORGANIZATION,
  options?: WorkerProxyFallbackOptions,
): OrganizationSiteSender => createJiveDaemonSiteSender(home, organization, makeGrantRequester(home, organization), options);

/**
 * Verifies local `jive-daemon` is reachable and signed in, then returns proxy transports for Convex worker RPCs and
 * worker HTTP routes (zero `/worker/token` requests on `jive >= 0.42.0`, automatic `GetWorkerToken` fallback on
 * pre-0.42.0 `jive-daemon`).
 */
export const managedWorkerProxy = async (
  home: string,
  organization = ORGANIZATION,
  options?: WorkerProxyFallbackOptions,
) => {
  const sessionAnswer = await askJiveDaemon({
    home,
    request: { _tag: 'GetSession' },
    what: 'the Jive session check for managed work',
  });
  if (sessionAnswer.requestId !== sessionAnswer.sentId || sessionAnswer.response?._tag !== 'SignedIn') {
    throw new Error('jive-daemon is not signed in to Jive; run `jive user login`');
  }
  const requestGrant = makeGrantRequester(home, organization);
  return {
    deployment: PROXY_DEPLOYMENT_URL,
    request: createJiveDaemonConvexFetch(home, organization, requestGrant, options),
    sendHttp: createJiveDaemonSiteSender(home, organization, requestGrant, options),
  };
};
