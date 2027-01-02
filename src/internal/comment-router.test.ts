import { expect, test } from 'bun:test';
import { Array as EffectArray, Effect, Option, Result } from 'effect';
import { CommentRouterWebhooks } from './comment-router';
import { FakeService } from './fakes/fake-fetch.test';

const ORIGIN = 'https://t3.example.invalid';
const ROUTER_URL = `${ORIGIN}/hooks/project-a`;

const sendDelivery = async (input: {
  readonly project: string;
  readonly agents: () => Promise<ReadonlyArray<string>>;
}) => {
  const service = new FakeService(ORIGIN, async () => new Response('ok'));
  service.tokens.add('');
  const transport = new CommentRouterWebhooks({
    settings: { commentRouters: { 'project-a': ROUTER_URL } },
    client: service.client(),
    availableAgents: input.agents,
  });
  const result = await Effect.runPromise(Effect.result(Effect.gen(() => transport.send({
    delivery: { id: 'delivery-1', message: 'hello', beforeSend: Effect.void },
    route: { project: input.project, thread: { kind: 'pull request', url: 'https://github.com/org/repo/pull/1' } },
  }))));
  return { service, result };
};

test('CommentRouterWebhooks sends the first available agent and falls back to empty when none or rejected', async () => {
  const withAgents = await sendDelivery({ project: 'project-a', agents: async () => ['codex', 'claude'] });
  expect(Result.isSuccess(withAgents.result)).toBe(true);
  expect(await Option.getOrThrow(EffectArray.head(withAgents.service.requests)).json()).toMatchObject({ agent: 'codex', projectId: 'project-a', deliverTo: 'pull request' });

  const withEmpty = await sendDelivery({ project: 'project-a', agents: async () => [] });
  expect(Result.isSuccess(withEmpty.result)).toBe(true);
  expect(await Option.getOrThrow(EffectArray.head(withEmpty.service.requests)).json()).toMatchObject({ agent: '' });

  const withError = await sendDelivery({ project: 'project-a', agents: async () => { throw new Error('boom'); } });
  expect(Result.isSuccess(withError.result)).toBe(true);
  expect(await Option.getOrThrow(EffectArray.head(withError.service.requests)).json()).toMatchObject({ agent: '' });
});

test('CommentRouterWebhooks fails with ServiceUnavailable for unknown or prototype project keys', async () => {
  for (const project of ['missing', 'toString']) {
    const { service, result } = await sendDelivery({ project, agents: async () => ['codex'] });
    expect(Result.isFailure(result)).toBe(true);
    if (Result.isFailure(result)) expect(result.failure._tag).toBe('ServiceUnavailable');
    expect(service.requests).toHaveLength(0);
  }
});
