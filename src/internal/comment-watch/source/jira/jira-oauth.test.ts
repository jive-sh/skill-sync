import { expect, test } from 'bun:test';
import { Effect, Option } from 'effect';
import { FakeService, FakeSignIn } from '../../fakes/fake-fetch.test';
import { HttpApi } from '../http-api';
import { atlassian, JiraOAuth } from './jira-oauth';

test('Jira OAuth posts only to the selected Cloud site and refuses a revoked grant', async () => {
  const origin = 'https://one.atlassian.net';
  const sites = [{ id: 'other', url: origin + '.example.org' }, { id: 'right', url: origin }];
  const writes: string[] = [];
  const service = new FakeService(atlassian, async (request) => {
    if (request.url.endsWith('/accessible-resources')) return Response.json(sites);
    writes.push(request.url);
    return Response.json({ id: 'made' });
  });
  const session = new JiraOAuth(origin, new HttpApi({ client: service.client(), privateContent: true, origin: atlassian,
    service: 'Jira', scheme: 'Bearer', signIn: new FakeSignIn(), headers: {} }));
  const send = () => session.request({ path: '/rest/api/3/issue/42/comment', method: 'POST', maybeBody: Option.some({ body: 'test' }) });
  await Effect.runPromise(Effect.gen(function* () {
    yield* send();
    sites.pop();
    expect((yield* Effect.result(Effect.gen(send)))._tag).toBe('Failure');
    expect(writes).toEqual([atlassian + '/ex/jira/right/rest/api/3/issue/42/comment']);
  }));
});
