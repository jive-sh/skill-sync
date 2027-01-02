import { Option, Predicate } from 'effect';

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
  if (!Predicate.isObject(body)) return Option.some(', not a Convex function result');
  const isResult = 'status' in body && (body['status'] === 'success' || body['status'] === 'error');
  if (isResult && (answer.ok || answer.status === CONVEX_FUNCTION_FAILED_STATUS)) return Option.none();
  if ('code' in body && typeof body['code'] === 'string' && 'message' in body && typeof body['message'] === 'string') {
    return Option.some(`: ${body['code']}: ${body['message']}`);
  }
  return Option.some(', not a Convex function result');
};
