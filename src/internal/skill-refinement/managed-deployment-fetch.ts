import { Option } from 'effect';

/** Convex's `STATUS_CODE_UDF_FAILED` (convex/src/browser/http_client.ts): a function that failed, its error in the JSON body. */
const CONVEX_FUNCTION_FAILED_STATUS = 560;

/** Why an answer is not a Convex function result, in words that never quote the answer's raw text; none when it is one. */
export const whyNotAFunctionResult = (answer: { readonly ok: boolean; readonly status: number; readonly text: string }): Option.Option<string> => {
  let body: unknown;
  try {
    body = JSON.parse(answer.text);
  } catch {
    return Option.some(', not JSON');
  }
  if (typeof body !== 'object' || body === null) return Option.some(', not a Convex function result');
  const isResult = 'status' in body && (body.status === 'success' || body.status === 'error');
  if (isResult && (answer.ok || answer.status === CONVEX_FUNCTION_FAILED_STATUS)) return Option.none();
  if ('code' in body && typeof body.code === 'string' && 'message' in body && typeof body.message === 'string') {
    return Option.some(`: ${body.code}: ${body.message}`);
  }
  return Option.some(', not a Convex function result');
};

/**
 * The fetch the managed worker's Convex client calls. That client throws an answer that is not a function result as its
 * whole raw text, which would then reach the daemon's log; this throws first instead, naming the path, the HTTP status
 * and, from a JSON error body, its `code` and `message`. A function result passes through untouched.
 */
export const managedDeploymentFetch = (async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
  const response = await fetch(input, init);
  const maybeRefusal = whyNotAFunctionResult({ ok: response.ok, status: response.status, text: await response.clone().text() });
  if (Option.isNone(maybeRefusal)) return response;
  const path = new URL(input instanceof Request ? input.url : input).pathname;
  throw new Error(`the managed deployment answered ${path} with HTTP ${response.status}${maybeRefusal.value}`);
}) as typeof fetch;
