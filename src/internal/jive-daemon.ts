import { createConnection } from 'node:net';
import { join } from 'node:path';
import { Option, Predicate } from 'effect';

/**
 * Requests to jive-daemon on its socket, `~/.jive/jive-daemon.sock`: newline-delimited JSON in its protocol
 * (`@jive-sh/jive`'s `src/modules/extension-daemon/protocol.ts`), one request per connection. skill-sync uses it for
 * worker requests, this machine's key and the key's signatures. The key never leaves jive-daemon: in the Secure
 * Enclave on a Mac, a TPM on Linux, else an owner-only file.
 */

const PROTOCOL_VERSION = 1;
const DEFAULT_ANSWER_TIMEOUT_SECONDS = 5;
const DEFAULT_ANSWER_MAX_CHARACTERS = 16_384;

/** What to run when jive-daemon is missing, stopped or too old to answer. */
export const RUN_JIVE_UPGRADE = 'run `jive upgrade`, which installs and starts the current jive-daemon';

/** jive-daemon's answer: `requestId` is empty when it could not read the request, as a jive-daemon too old for it answers. */
export interface JiveDaemonAnswer {
  readonly requestId: unknown;
  readonly response: { readonly _tag?: unknown; readonly [field: string]: unknown } | undefined;
}

const isResponseObject = (value: unknown): value is { readonly _tag?: unknown; readonly [field: string]: unknown } =>
  Predicate.isObject(value) && !Array.isArray(value);

const parseEnvelope = (raw: unknown): JiveDaemonAnswer => {
  if (!Predicate.isObject(raw)) {
    return { requestId: Option.getOrUndefined(Option.none()), response: Option.getOrUndefined(Option.none()) };
  }
  const requestId = 'requestId' in raw ? raw['requestId'] : Option.getOrUndefined(Option.none());
  const rawResponse = raw['response'];
  const response = 'response' in raw && isResponseObject(rawResponse)
    ? rawResponse
    : Option.getOrUndefined(Option.none());
  return { requestId, response };
};

/** Sends `request` and reads one answer line. `what` names the request in every error, such as "the worker proxy request". */
export const askJiveDaemon = (input: {
  readonly home: string;
  readonly request: object;
  readonly what: string;
  readonly timeoutSeconds?: number;
  readonly maxCharacters?: number;
  readonly signal?: AbortSignal;
}) => new Promise<JiveDaemonAnswer & { readonly sentId: string }>((resolve, reject) => {
  const maybeSignal = Option.fromUndefinedOr(input.signal);
  if (Option.isSome(maybeSignal) && maybeSignal.value.aborted) return reject(maybeSignal.value.reason);
  const sentId = crypto.randomUUID();
  const timeoutSeconds = Option.getOrElse(Option.fromUndefinedOr(input.timeoutSeconds), () => DEFAULT_ANSWER_TIMEOUT_SECONDS);
  const maxCharacters = Option.getOrElse(Option.fromUndefinedOr(input.maxCharacters), () => DEFAULT_ANSWER_MAX_CHARACTERS);
  const socket = createConnection({
    path: join(input.home, '.jive', 'jive-daemon.sock'),
    ...Option.match(maybeSignal, { onNone: () => ({}), onSome: (signal) => ({ signal }) }),
  });
  // The first reason settles the promise; the close that follows every failure changes nothing.
  const fail = (reason: string) => {
    socket.destroy();
    reject(new Error(reason));
  };
  let line = '';
  socket.setTimeout(timeoutSeconds * 1000, () => fail(`jive-daemon did not answer ${input.what} within ${timeoutSeconds} seconds`));
  socket.setEncoding('utf8');
  socket.on('connect', () => {
    if (Option.exists(maybeSignal, (signal) => signal.aborted)) return fail('Worker request cancelled');
    socket.write(JSON.stringify({ protocolVersion: PROTOCOL_VERSION, requestId: sentId, request: input.request }) + '\n');
  });
  socket.on('data', (chunk: string) => {
    line += chunk;
    if (line.length > maxCharacters) return fail(`jive-daemon answered ${input.what} with more than ${maxCharacters} characters`);
    const end = line.indexOf('\n');
    if (end < 0) return;
    let raw: unknown;
    try {
      raw = JSON.parse(line.slice(0, end));
    } catch {
      // Bun's parser names only the character it stopped at, not whose answer it was reading.
      return fail(`jive-daemon answered ${input.what} with something other than JSON`);
    }
    const envelope = parseEnvelope(raw);
    resolve({ requestId: envelope.requestId, response: envelope.response, sentId });
    socket.destroy();
  });
  socket.on('error', (error: NodeJS.ErrnoException) => fail(error.code === 'ENOENT' || error.code === 'ECONNREFUSED'
    ? `jive-daemon is not running on this computer: ${RUN_JIVE_UPGRADE}`
    : `could not reach jive-daemon: ${error.message}`));
  socket.on('close', () => fail(`jive-daemon closed the connection without answering ${input.what}`));
});

/** This computer's Jive machine key, as jive-daemon describes it. */
export interface JiveMachine {
  /** The key's public half (`isMachineKey`). */
  readonly publicKey: string;
  /** Signs `message` with the key, through jive-daemon, which signs `jiveSignedMessage(message)`. */
  readonly sign: (message: string) => Promise<string>;
}

/** Refuses an answer that is not `expected`, saying why in words a person can act on. */
function answerOf(answer: JiveDaemonAnswer & { readonly sentId: string }, expected: string, what: string): Record<string, unknown> {
  const maybeResponse = Option.fromUndefinedOr(answer.response);
  if (Option.isNone(maybeResponse)) {
    throw new Error(`jive-daemon gave no ${expected} answer to ${what}`);
  }
  const response = maybeResponse.value;
  const tag = response._tag;
  if (tag === 'Failed' && answer.requestId === '') {
    throw new Error(`jive-daemon could not read ${what}, so it is older than skill-sync needs: ${RUN_JIVE_UPGRADE}`);
  }
  const maybeMessage = Option.filter(Option.fromUndefinedOr(response['message']), Predicate.isString);
  if (tag === 'Failed' && Option.isSome(maybeMessage)) throw new Error(`jive-daemon could not answer ${what}: ${maybeMessage.value}`);
  const maybeReason = Option.filter(Option.fromUndefinedOr(response['reason']), Predicate.isString);
  if (tag === 'Refused' && Option.isSome(maybeReason)) throw new Error(`jive-daemon refused ${what}: ${maybeReason.value}`);
  if (answer.requestId !== answer.sentId || tag !== expected) throw new Error(`jive-daemon gave no ${expected} answer to ${what}`);
  return response;
}

/** This computer's Jive machine key, from jive-daemon; fails, saying to run `jive upgrade`, when jive-daemon can't give it. */
export async function jiveMachine(home: string): Promise<JiveMachine> {
  const what = 'the request for this machine\'s key';
  const described = answerOf(await askJiveDaemon({ home, request: { _tag: 'DescribeMachine' }, what }), 'MachineDescribed', what);
  const maybePublicKey = Option.filter(Option.fromUndefinedOr(described['publicKey']), Predicate.isString);
  if (Option.isNone(maybePublicKey)) throw new Error('jive-daemon described this machine without a public key');
  const publicKey = maybePublicKey.value;
  return {
    publicKey,
    sign: async (message) => {
      const asked = 'the request to sign as this machine';
      const signed = answerOf(await askJiveDaemon({ home, request: { _tag: 'SignAsMachine', program: 'skill-sync', message }, what: asked }), 'MachineSigned', asked);
      const maybeSignature = Option.filter(Option.fromUndefinedOr(signed['signature']), Predicate.isString);
      if (Option.isNone(maybeSignature)) throw new Error('jive-daemon signed as this machine without a signature');
      return maybeSignature.value;
    },
  };
}
