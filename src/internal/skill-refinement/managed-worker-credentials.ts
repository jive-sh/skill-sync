import { Option } from 'effect';
import { askJiveDaemon, RUN_JIVE_UPGRADE, type JiveDaemonAnswer } from '../jive-daemon';
import { whyNotAFunctionResult } from './managed-deployment-fetch';

export class WorkerProxyRefused extends Error {}
export const refusedStatus = (status: number) => status >= 400 && status < 500 && status !== 408 && status !== 429;

const ORGANIZATION = 'jive-sh';
const PROXY_TIMEOUT_SECONDS = 30;
/** Enough for base64-encoded worker file transfers up to 16 MiB. */
const PROXY_MAX_CHARACTERS = 24 * 1024 * 1024;

/** Placeholder deployment URL passed to the managed runtime; all network I/O is proxied through `jive-daemon`. */
export const PROXY_DEPLOYMENT_URL = new URL('https://jive-daemon-proxy.invalid/');

export type WorkerSitePath = '/worker/files' | '/worker/feedback' | '/worker/feedback/retract';
export type OrganizationSiteSender = (path: WorkerSitePath, query: Record<string, string>, init: RequestInit) => Promise<Response>;

const requireProxiedResponse = (
  envelope: JiveDaemonAnswer,
  requestId: string,
  expectedTag: 'ProxiedWorkerFunction' | 'ProxiedWorkerHttp',
  what: string,
): Record<string, unknown> => {
  const response = envelope.response;
  if ((response?._tag === 'Failed' && envelope.requestId === '')
    || (response?._tag === 'Refused' && response['reason'] === 'the daemon could not read that request')) {
    throw new WorkerProxyRefused(`jive-daemon could not read ${what}. To enable worker requests, ${RUN_JIVE_UPGRADE}.`);
  }
  if (response?._tag === 'Refused' && typeof response['reason'] === 'string') {
    throw new WorkerProxyRefused(`jive-daemon refused ${what}: ${response['reason']}`);
  }
  if (response?._tag === 'Failed' && typeof response['message'] === 'string') {
    throw new Error(`jive-daemon could not answer ${what}: ${response['message']}. Check \`jive daemons\` and retry.`);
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

const bodyToBase64 = async (body: RequestInit['body']): Promise<string | undefined> => {
  if (body === undefined || body === null) return undefined;
  if (typeof body === 'string') return Buffer.from(body, 'utf8').toString('base64');
  if (body instanceof Uint8Array) return Buffer.from(body).toString('base64');
  if (body instanceof ArrayBuffer) return Buffer.from(new Uint8Array(body)).toString('base64');
  const bytes = new Uint8Array(await new Response(body).arrayBuffer());
  return Buffer.from(bytes).toString('base64');
};

/**
 * Creates a `typeof fetch` implementation for the managed worker's Convex client that routes every
 * `/api/<query|mutation|action>` call through local `jive-daemon` (`ProxyOrganizationWorkerFunction`).
 * `skill-sync` never receives or holds any session token, derived org token, or worker token.
 */
export const makeJiveDaemonConvexFetch = (home: string, organization = ORGANIZATION): typeof fetch =>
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
      ...(fnPath === 'workers:take' && 'reportOnly' in unwrappedArgs && init?.signal ? { signal: init.signal } : {}),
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
    const method = (init.method ?? 'GET').toUpperCase();
    if (method !== 'GET' && method !== 'POST') {
      throw new Error(`Unsupported worker HTTP proxy method: ${method}`);
    }
    const search = new URLSearchParams(query).toString();
    const pathAndQuery = search.length > 0 ? `${path}?${search}` : path;
    const headers = new Headers(init.headers);
    const contentType = headers.get('content-type') ?? undefined;
    const bodyBase64 = method === 'POST' ? await bodyToBase64(init.body) : undefined;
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
    return decodeProxiedHttp(answer, answer.sentId);
  };

/**
 * Verifies local `jive-daemon` is reachable and signed in, then returns proxy transports for Convex worker RPCs and
 * worker HTTP routes.
 */
export const managedWorkerProxy = async (home: string, organization = ORGANIZATION) => {
  const sessionAnswer = await askJiveDaemon({
    home,
    request: { _tag: 'GetSession' },
    what: 'the Jive session check for managed work',
  });
  if (sessionAnswer.requestId !== sessionAnswer.sentId || sessionAnswer.response?._tag !== 'SignedIn') {
    throw new Error('jive-daemon is not signed in to Jive; run `jive user login`');
  }
  return {
    deployment: PROXY_DEPLOYMENT_URL,
    request: makeJiveDaemonConvexFetch(home, organization),
    sendHttp: makeJiveDaemonSiteSender(home, organization),
  };
};
