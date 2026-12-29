import { expect, test } from 'bun:test';
import { Option } from 'effect';
import { whyNotAFunctionResult } from './managed-deployment-fetch';

test('the proxy accepts successful and failed Convex function results', () => {
  expect(
    whyNotAFunctionResult({
      ok: true,
      status: 200,
      text: '{"status":"success","value":null}',
    }),
  ).toEqual(Option.none());
  expect(
    whyNotAFunctionResult({
      ok: false,
      status: 560,
      text: '{"status":"error","errorMessage":"Server Error"}',
    }),
  ).toEqual(Option.none());
});

test.each([
  { status: 502, text: '<html>private details</html>', reason: ', not JSON' },
  {
    status: 401,
    text: '{"code":"Unauthenticated","message":"Sign in again"}',
    reason: ': Unauthenticated: Sign in again',
  },
  {
    status: 200,
    text: '{"private":"details"}',
    reason: ', not a Convex function result',
  },
  {
    status: 400,
    text: '{"status":"error","errorMessage":"private details"}',
    reason: ', not a Convex function result',
  },
])('the proxy rejects HTTP $status without quoting the raw response', ({ status, text, reason }) => {
  expect(whyNotAFunctionResult({ ok: status === 200, status, text })).toEqual(Option.some(reason));
});
