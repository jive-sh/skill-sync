/** A service's API in this process: what `fetch` would reach, with the faults a real one has. */
import { Array as EffectArray, Effect, Layer, Option, pipe } from 'effect';
import { FetchHttpClient, HttpClient } from 'effect/http';
import type { ISignIn } from '../sign-in';

export type Handler = (request: Request) => Promise<Response>;

/** Faults a test sets: each applies to the next matching request, in order. */
export interface Fault {
  readonly on: (request: Request) => boolean | Promise<boolean>;
  /** `answer` replaces the request; `lost` lets it happen and loses its answer; `unreachable` stops it before it arrives. */
  readonly does: { readonly answer: () => Response | Promise<Response> } | 'lost' | 'unreachable';
}

export class FakeService {
  readonly requests: Request[] = [];
  readonly faults: Fault[] = [];
  /** The tokens that work now. */
  readonly tokens = new Set(['token-1']);

  constructor(private readonly origin: string, private readonly handle: Handler, private readonly signIn: {
    /** What the service answers a token it does not take: 401, but for a service that says otherwise. */
    readonly refused?: () => Response;
  } = {}) {}

  readonly fetch = async (...[input, init]: Parameters<typeof globalThis.fetch>): Promise<Response> => {
    const request = new Request(input as string, init);
    if (new URL(request.url).origin !== this.origin) throw new Error(`no test reaches ${request.url}`);
    this.requests.push(new Request(input as string, init));
    const on = await Promise.all(this.faults.map((f) => f.on(request.clone() as Request)));
    const i = on.indexOf(true);
    const fault = i < 0 ? Option.none<Fault>() : EffectArray.head(this.faults.splice(i, 1));
    if (Option.isSome(fault) && fault.value.does === 'unreachable') throw new TypeError('fetch failed');
    if (Option.isSome(fault) && typeof fault.value.does === 'object') return fault.value.does.answer();
    const token = Option.getOrElse(Option.fromNullOr(request.headers.get('authorization')), () => '').replace(/^(?:Bearer|Bot) /, '');
    if (!this.tokens.has(token)) {
      return Option.match(Option.fromUndefinedOr(this.signIn.refused), {
        onNone: () => Response.json({ error: { code: 401, message: 'Invalid Credentials' } }, { status: 401 }),
        onSome: (refused) => refused(),
      });
    }
    const answer = await this.handle(request);
    if (Option.isSome(fault) && fault.value.does === 'lost') throw new TypeError('the connection was closed');
    return answer;
  };

  client(): HttpClient.HttpClient {
    return Effect.runSync(pipe(HttpClient.HttpClient, Effect.provide(pipe(FetchHttpClient.layer, Layer.provide(Layer.succeed(FetchHttpClient.Fetch, this.fetch as typeof globalThis.fetch))))));
  }
}

/** The Skill Sync service where a test reaches none, as `SourceDeps.skillSync`. */
export const noSkillSyncService = async (): Promise<Response> => { throw new Error('the fixture has no skill-sync service'); };

/** A sign-in whose token a test changes; asked fresh, it gives the newest. */
export class FakeSignIn implements ISignIn {
  newest = 'token-1';
  private kept = 'token-1';
  asked = 0;
  *token({ fresh }: { readonly fresh: boolean }): Effect.fn.Return<string> {
    this.asked += 1;
    if (fresh) this.kept = this.newest;
    return this.kept;
  }
}
