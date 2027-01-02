/**
 * THE AGENT HARNESS'S CLIENT for the Agent Client Protocol (https://agentclientprotocol.com/protocol/v1/overview), on
 * ACP's official TypeScript library, `@agentclientprotocol/sdk`. It starts an agent as a subprocess over stdio, opens one
 * session and runs one prompt turn. It offers the agent no file system and no terminal, and refuses every permission
 * request, so the agent can only draft.
 */
import * as acp from '@agentclientprotocol/sdk';
import { Array as EffectArray, Data, Effect, Option } from 'effect';
import { spawn } from 'node:child_process';
import { Readable, Writable } from 'node:stream';
import { version } from '../../../../package.json';
import type { AcpLaunch } from '../../writer/interface';
import { HarnessLogError, type SessionRecorder } from './log';

/** The agent reached its subscription's usage limit: ACP's Quota exceeded, with the reset time where the agent knows it. */
export class AgentQuotaExceeded extends Data.TaggedError('AgentQuotaExceeded')<{ readonly message: string; readonly maybeResetsAt: Option.Option<number> }> {}
/** The agent could not take the turn at all: it would not start, or its account is signed out. */
export class AgentUnavailable extends Data.TaggedError('AgentUnavailable')<{ readonly reason: string }> {}
/** The turn ran and failed: an error, a stop other than the end of its turn, no reply, or too long. */
export class AgentFailed extends Data.TaggedError('AgentFailed')<{ readonly reason: string }> {}

/** ACP's Quota exceeded (https://agentclientprotocol.com/rfds/quotas-and-limits): in ACP v1 it always answers `session/prompt`. */
const QUOTA_EXCEEDED = -32003;
/** ACP's Authentication required (https://agentclientprotocol.com/protocol/v1/error). */
const AUTH_REQUIRED = -32000;
/** How long a stopped agent gets to exit before it is killed. */
const EXIT_GRACE_MS = 2_000;

export interface DraftRequest {
  readonly launch: AcpLaunch;
  /** The session's working directory: an empty private folder. */
  readonly cwd: string;
  /** What the agent is told before the message: as the session's system prompt where the agent takes one, else ahead of it. */
  readonly instructions: string;
  readonly message: string;
  /** The model to pick where the agent offers one by this name as its session's model option. */
  readonly model: string;
  readonly timeoutMs: number;
  /** Run with each message either side sends, before it crosses. A failure fails the connection. */
  readonly record: SessionRecorder['record'];
}

export interface IAcpClient {
  /** Runs one prompt turn on a fresh session of the agent `launch` starts, and gives the text of its reply. The agent is stopped when the turn ends. */
  draft(request: DraftRequest): Effect.fn.Return<string, AgentQuotaExceeded | AgentUnavailable | AgentFailed>;
}

const isObject = (value: unknown): value is object =>
  typeof value === 'object' && Option.isSome(Option.fromNullOr(value));

/** When a Quota exceeded error's `data.resetsAt` (RFC 3339) says the limit resets, in Unix seconds. */
export const resetsAtOf = (data: unknown): Option.Option<number> =>
  Option.flatMap(
    isObject(data) && 'resetsAt' in data ? Option.fromUndefinedOr(data.resetsAt) : Option.none(),
    (resetsAt) => {
      const at = typeof resetsAt === 'string' ? Date.parse(resetsAt) : Number.NaN;
      return Number.isFinite(at) ? Option.some(at / 1000) : Option.none();
    },
  );

/** The id of the session's model option, where it offers `model` by that name and has not picked it already. */
export const modelOptionFor = (options: Option.Option<ReadonlyArray<acp.SessionConfigOption>>, model: string): Option.Option<string> =>
  Option.flatMap(
    Option.flatMap(options, (list) => EffectArray.findFirst(list, (o) => o.category === 'model' && o.type === 'select')),
    (option) => {
      if (option.type !== 'select' || option.currentValue === model) return Option.none();
      const values = option.options.flatMap((entry) => ('group' in entry ? entry.options : [entry])).map((entry) => entry.value);
      return values.includes(model) ? Option.some(option.id) : Option.none();
    },
  );

/** A permission request refused: by the agent's own reject option where it offers one, else as the turn's cancelled outcome. */
export const refused = (request: acp.RequestPermissionRequest): acp.RequestPermissionResponse =>
  Option.match(
    EffectArray.findFirst(request.options, (option) => option.kind === 'reject_once' || option.kind === 'reject_always'),
    {
      onNone: (): acp.RequestPermissionResponse => ({ outcome: { outcome: 'cancelled' } }),
      onSome: (reject): acp.RequestPermissionResponse => ({ outcome: { outcome: 'selected', optionId: reject.optionId } }),
    },
  );

/** Copies each message onto `record` as it crosses `stream`, in both directions. */
const recorded = (stream: acp.Stream, record: (...entry: Parameters<DraftRequest['record']>) => Promise<void>): acp.Stream => {
  const sent = new TransformStream<acp.AnyMessage, acp.AnyMessage>({ async transform(message, out) { await record({ direction: 'sent', message }); out.enqueue(message); } });
  void sent.readable.pipeTo(stream.writable).catch(() => { /* The connection reports a closed agent itself. */ });
  return {
    writable: sent.writable,
    readable: stream.readable.pipeThrough(new TransformStream<acp.AnyMessage, acp.AnyMessage>({ async transform(message, out) { await record({ direction: 'received', message }); out.enqueue(message); } })),
  };
};

const describe = (e: unknown) => (e instanceof HarnessLogError ? e.reason : e instanceof Error ? e.message : String(e));

/** Starts the agent, runs the turn and stops the agent. Rejects with one of the three failures above. */
const runTurn = async (request: DraftRequest, signal: AbortSignal): Promise<string> => {
  const { launch } = request;
  const child = spawn(launch.command, [...launch.args], { cwd: request.cwd, env: { ...launch.env }, stdio: ['pipe', 'pipe', 'pipe'] });
  let stderr = '';
  child.stderr.setEncoding('utf8').on('data', (chunk: string) => { stderr = (stderr + chunk).slice(-4096); });
  // A dead agent's stdin raises EPIPE here; the closed connection says why the agent went.
  child.stdin.on('error', () => {});
  const exited = new Promise<void>((resolve) => child.once('close', () => resolve()));
  await new Promise<void>((resolve, reject) => {
    child.once('spawn', resolve);
    child.once('error', (e) => reject(new AgentUnavailable({ reason: `${launch.command} could not start: ${e.message}` })));
  });
  let timedOut = false;
  // An agent that dies before it initializes could not start, as one that will not spawn: the next subscription is tried.
  let initialized = false;
  // The log's own failure, kept: the connection it breaks reports only that it closed.
  let maybeLogFailure: Option.Option<unknown> = Option.none();
  const record = async (...entry: Parameters<DraftRequest['record']>) => {
    try {
      await Effect.runPromise(Effect.gen(() => request.record(...entry)));
    } catch (e) {
      if (Option.isNone(maybeLogFailure)) maybeLogFailure = Option.some(e);
      throw e;
    }
  };
  const isRunning = () => Option.isNone(Option.fromNullOr(child.exitCode)) && Option.isNone(Option.fromNullOr(child.signalCode));
  const kill = () => { if (isRunning()) child.kill('SIGKILL'); };
  const timer = setTimeout(() => { timedOut = true; kill(); }, request.timeoutMs);
  signal.addEventListener('abort', kill);
  try {
    const stream = recorded(acp.ndJsonStream(Writable.toWeb(child.stdin), Readable.toWeb(child.stdout) as ReadableStream<Uint8Array>), record);
    return await acp.client({ name: 'skill-sync agent harness' })
      .onRequest(acp.methods.client.session.requestPermission, (ctx) => refused(ctx.params))
      .connectWith(stream, async (ctx) => {
        const answer = await ctx.request(acp.methods.agent.initialize, {
          protocolVersion: acp.PROTOCOL_VERSION, clientCapabilities: {}, clientInfo: { name: 'skill-sync', version },
        });
        if (answer.protocolVersion !== acp.PROTOCOL_VERSION) {
          throw new AgentFailed({ reason: `the agent speaks ACP version ${answer.protocolVersion}, not ${acp.PROTOCOL_VERSION}` });
        }
        initialized = true;
        const takesSystemPrompt = Option.isSome(
          Option.flatMap(
            Option.fromNullishOr(answer.agentCapabilities),
            (caps) => Option.flatMap(
              Option.fromNullishOr(caps.sessionCapabilities),
              (sessionCaps) => Option.fromNullishOr(sessionCaps.systemPrompt),
            ),
          ),
        );
        return await ctx.buildSession({
          cwd: request.cwd, mcpServers: [],
          ...(takesSystemPrompt ? { systemPrompt: { mode: 'append', content: [{ type: 'text', text: request.instructions }] } } : {}),
        }).withSession(async (session) => {
          const maybeModelOption = modelOptionFor(Option.fromNullishOr(session.newSessionResponse.configOptions), request.model);
          if (Option.isSome(maybeModelOption)) {
            await ctx.request(acp.methods.agent.session.setConfigOption, { sessionId: session.sessionId, configId: maybeModelOption.value, value: request.model });
          }
          void session.prompt(takesSystemPrompt ? request.message : `${request.instructions}\n\n${request.message}`);
          let reply = '';
          for (;;) {
            const next = await session.nextUpdate();
            if (next.kind === 'stop') {
              if (next.stopReason !== 'end_turn') throw new AgentFailed({ reason: `the agent stopped its turn with ${next.stopReason}` });
              if (reply.trim() === '') throw new AgentFailed({ reason: 'the agent ended its turn without a reply' });
              return reply.trim();
            }
            if (next.update.sessionUpdate === 'agent_message_chunk' && next.update.content.type === 'text') reply += next.update.content.text;
          }
        });
      });
  } catch (e) {
    if (Option.isSome(maybeLogFailure)) throw new AgentFailed({ reason: `the harness log could not be written, so the turn was stopped: ${describe(maybeLogFailure.value)}` });
    if (e instanceof AgentQuotaExceeded || e instanceof AgentUnavailable || e instanceof AgentFailed) throw e;
    if (timedOut) throw new AgentFailed({ reason: `the agent did not finish within ${request.timeoutMs / 1000} s` });
    if (e instanceof acp.RequestError && e.code === QUOTA_EXCEEDED) throw new AgentQuotaExceeded({ message: e.message, maybeResetsAt: resetsAtOf(e.data) });
    if (e instanceof acp.RequestError && e.code === AUTH_REQUIRED) throw new AgentUnavailable({ reason: `the agent is signed out: ${e.message}` });
    if (e instanceof acp.RequestError) throw new AgentFailed({ reason: `the agent answered ${e.code}: ${e.message}` });
    const said = stderr.trim();
    const why = `${describe(e)}${said === '' ? '' : `; it said: ${said.slice(-600)}`}`;
    if (!initialized) throw new AgentUnavailable({ reason: `the agent did not initialize: ${why}` });
    throw new AgentFailed({ reason: `the connection to the agent failed: ${why}` });
  } finally {
    clearTimeout(timer);
    signal.removeEventListener('abort', kill);
    child.stdin.end();
    if (isRunning()) child.kill('SIGTERM');
    const grace = setTimeout(kill, EXIT_GRACE_MS);
    await exited;
    clearTimeout(grace);
  }
};

/** Runs each agent as a subprocess of the daemon, over stdio. */
export class SubprocessAcpClient implements IAcpClient {
  *draft(request: DraftRequest): Effect.fn.Return<string, AgentQuotaExceeded | AgentUnavailable | AgentFailed> {
    return yield* Effect.tryPromise({
      try: (signal) => runTurn(request, signal),
      catch: (e) => (e instanceof AgentQuotaExceeded || e instanceof AgentUnavailable || e instanceof AgentFailed ? e : new AgentFailed({ reason: describe(e) })),
    });
  }
}
