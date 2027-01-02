import { expect, test } from 'bun:test';
import { Array as EffectArray, Effect, Option, Result } from 'effect';
import { FakeService, FakeSignIn } from '../../fakes/fake-fetch.test';
import { HttpApi } from './http-api';
import { GitHubGraphQL, NOT_THERE, nothingSpent, ORIGIN, SERVICE } from './github-graphql';
import { reviewThreadsAfter, threadStartedBy, type ReviewThread } from './github-review-threads';

const NULL = Option.getOrNull(Option.none());

const makeGraph = (handle: (request: Request) => Promise<Response>) => {
  const service = new FakeService(ORIGIN, handle);
  const api = new HttpApi({ service: SERVICE, origin: ORIGIN, scheme: 'Bearer', headers: {}, client: service.client(), signIn: new FakeSignIn() });
  return new GitHubGraphQL(api);
};

test('GitHubGraphQL tracks Option remaining points, Option date header, named partial errors, and forbidden mutation status', async () => {
  let step = 0;
  const graph = makeGraph(async () => {
    step += 1;
    if (step === 1) {
      return Response.json(
        {
          data: { rateLimit: { cost: 2, remaining: 4998 }, r0: NULL },
          errors: [{ type: 'NOT_FOUND', path: ['r0'], message: 'missing repo' }],
        },
        { headers: { date: 'Sat, 02 Jan 2027 06:45:00 GMT' } },
      );
    }
    if (step === 2) {
      return Response.json({ data: { rateLimit: { cost: 1, remaining: 4997 } } });
    }
    return Response.json({
      data: { resolveReviewThread: NULL },
      errors: [{ type: 'FORBIDDEN', path: ['resolveReviewThread'], message: 'denied' }],
    });
  });

  const spent = nothingSpent();
  expect(spent.remaining).toEqual(Option.none());

  const first = await Effect.runPromise(Effect.gen(() => graph.ask('query Poll { viewer { login } }', {}, spent)));
  expect(spent).toEqual({ cost: 2, remaining: Option.some(4998) });
  expect(first.failed.get('r0')).toBe(NOT_THERE);
  expect(first.date).toEqual(Option.some('Sat, 02 Jan 2027 06:45:00 GMT'));

  const second = await Effect.runPromise(Effect.gen(() => graph.ask('query Again { viewer { login } }', {}, spent)));
  expect(spent).toEqual({ cost: 3, remaining: Option.some(4997) });
  expect(second.date).toEqual(Option.none());

  const refused = await Effect.runPromise(Effect.result(Effect.gen(() => graph.ask('mutation Resolve { id }', {}, spent))));
  expect(Result.isFailure(refused) && refused.failure._tag === 'Refused' && Option.contains(refused.failure.status, 403)).toBe(true);
});

test('threadStartedBy and reviewThreadsAfter handle pagination and missing pull requests cleanly', async () => {
  const sample: ReadonlyArray<ReviewThread> = [
    { id: 't1', isResolved: false, comments: { nodes: [{ fullDatabaseId: 101 }] } },
    { id: 't2', isResolved: true, comments: { nodes: [{ fullDatabaseId: '202' }] } },
  ];
  expect(Option.map(threadStartedBy({ threads: sample, comment: '202' }), (t) => t.id)).toEqual(Option.some('t2'));
  expect(threadStartedBy({ threads: sample, comment: '999' })).toEqual(Option.none());

  const firstSample = Option.getOrThrow(EffectArray.head(sample));
  let page = 0;
  const graph = makeGraph(async () => {
    page += 1;
    if (page === 1) {
      return Response.json({
        data: {
          rateLimit: { cost: 1, remaining: 4999 },
          found: {
            pullRequest: {
              reviewThreads: {
                pageInfo: { hasNextPage: true, endCursor: 'cursor-1' },
                nodes: [firstSample],
              },
            },
          },
        },
      });
    }
    return Response.json({
      data: {
        rateLimit: { cost: 1, remaining: 4998 },
        found: { pullRequest: NULL },
      },
    });
  });

  const threads = await Effect.runPromise(Effect.gen(() => reviewThreadsAfter({
    graph,
    repository: 'org/repo',
    pull: 12,
    after: NULL,
    spent: nothingSpent(),
  })));
  expect(threads).toEqual([firstSample]);
});
