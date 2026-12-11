import { expect, spyOn, test } from 'bun:test';
import { managedDeploymentFetch } from './managed-deployment-fetch';

/** What the Convex client gets back when the deployment gives this answer: the response itself, or the refusal. */
const answering = async (response: Response) => {
  const fake = spyOn(globalThis, 'fetch').mockImplementation((async (..._request: Parameters<typeof fetch>) => response) as typeof fetch);
  try {
    const passed = await managedDeploymentFetch('https://fixture.convex.cloud/api/mutation', { method: 'POST' });
    return { passed: passed.status, body: await passed.text() };
  } catch (error) {
    return { refused: error instanceof Error ? error.message : String(error) };
  } finally {
    fake.mockRestore();
  }
};

test('a Convex function result passes through untouched, a failed function included', async () => {
  expect(await answering(Response.json({ status: 'success', value: null, logLines: [] })))
    .toEqual({ passed: 200, body: '{"status":"success","value":null,"logLines":[]}' });
  expect(await answering(Response.json({ status: 'error', errorMessage: 'Server Error' }, { status: 560 })))
    .toEqual({ passed: 560, body: '{"status":"error","errorMessage":"Server Error"}' });
});

test("any other answer is refused naming its path and status, never quoting the answer's text", async () => {
  expect(await answering(new Response('<html>upstream says secret.part.here</html>', { status: 502 })))
    .toEqual({ refused: 'the managed deployment answered /api/mutation with HTTP 502, not JSON' });
  expect(await answering(Response.json({ code: 'Unauthenticated', message: 'Could not verify the token' }, { status: 401 })))
    .toEqual({ refused: 'the managed deployment answered /api/mutation with HTTP 401: Unauthenticated: Could not verify the token' });
  expect(await answering(Response.json({ token: 'secret.part.here' })))
    .toEqual({ refused: 'the managed deployment answered /api/mutation with HTTP 200, not a Convex function result' });
  expect(await answering(Response.json({ status: 'error', errorMessage: 'not from a function' }, { status: 400 })))
    .toEqual({ refused: 'the managed deployment answered /api/mutation with HTTP 400, not a Convex function result' });
});
