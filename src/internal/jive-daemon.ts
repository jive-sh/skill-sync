import { createConnection } from 'node:net';
import { join } from 'node:path';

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

/** What a jive-daemon answers a request it is too old to read. */
export const JIVE_DAEMON_UNREADABLE = 'the daemon could not read that request';

/** jive-daemon's answer: `requestId` is empty when it could not read the request, as a jive-daemon too old for it answers. */
export interface JiveDaemonAnswer {
  readonly requestId: unknown;
  readonly response: { readonly _tag?: unknown; readonly [field: string]: unknown } | undefined;
}

/** Sends `request` and reads one answer line. `what` names the request in every error, such as "the worker proxy request". */
export const askJiveDaemon = (input: {
  readonly home: string;
  readonly request: object;
  readonly what: string;
  readonly timeoutSeconds?: number;
  readonly maxCharacters?: number;
  readonly signal?: AbortSignal;
}) => new Promise<JiveDaemonAnswer & { readonly sentId: string }>((resolve, reject) => {
  if (input.signal?.aborted) return reject(input.signal.reason);
  const sentId = crypto.randomUUID();
  const timeoutSeconds = input.timeoutSeconds ?? DEFAULT_ANSWER_TIMEOUT_SECONDS;
  const maxCharacters = input.maxCharacters ?? DEFAULT_ANSWER_MAX_CHARACTERS;
  const socket = createConnection({ path: join(input.home, '.jive', 'jive-daemon.sock'), signal: input.signal });
  // The first reason settles the promise; the close that follows every failure changes nothing.
  const fail = (reason: string) => {
    socket.destroy();
    reject(new Error(reason));
  };
  let line = '';
  socket.setTimeout(timeoutSeconds * 1000, () => fail(`jive-daemon did not answer ${input.what} within ${timeoutSeconds} seconds`));
  socket.setEncoding('utf8');
  socket.on('connect', () => {
    if (input.signal?.aborted) return fail('Worker request cancelled');
    socket.write(JSON.stringify({ protocolVersion: PROTOCOL_VERSION, requestId: sentId, request: input.request }) + '\n');
  });
  socket.on('data', (chunk: string) => {
    line += chunk;
    if (line.length > maxCharacters) return fail(`jive-daemon answered ${input.what} with more than ${maxCharacters} characters`);
    const end = line.indexOf('\n');
    if (end < 0) return;
    let envelope: JiveDaemonAnswer;
    try {
      envelope = JSON.parse(line.slice(0, end));
    } catch {
      // Bun's parser names only the character it stopped at, not whose answer it was reading.
      return fail(`jive-daemon answered ${input.what} with something other than JSON`);
    }
    resolve({ requestId: envelope?.requestId, response: envelope?.response, sentId });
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
  const response = answer.response;
  if (response?._tag === 'Failed' && answer.requestId === '') {
    throw new Error(`jive-daemon could not read ${what}, so it is older than skill-sync needs: ${RUN_JIVE_UPGRADE}`);
  }
  if (response?._tag === 'Failed' && typeof response['message'] === 'string') throw new Error(`jive-daemon could not answer ${what}: ${response['message']}`);
  if (response?._tag === 'Refused' && typeof response['reason'] === 'string') throw new Error(`jive-daemon refused ${what}: ${response['reason']}`);
  if (answer.requestId !== answer.sentId || response?._tag !== expected) throw new Error(`jive-daemon gave no ${expected} answer to ${what}`);
  return response;
}

/** This computer's Jive machine key, from jive-daemon; fails, saying to run `jive upgrade`, when jive-daemon can't give it. */
export async function jiveMachine(home: string): Promise<JiveMachine> {
  const what = 'the request for this machine\'s key';
  const described = answerOf(await askJiveDaemon({ home, request: { _tag: 'DescribeMachine' }, what }), 'MachineDescribed', what);
  const publicKey = described['publicKey'];
  if (typeof publicKey !== 'string') throw new Error('jive-daemon described this machine without a public key');
  return {
    publicKey,
    sign: async (message) => {
      const asked = 'the request to sign as this machine';
      const signed = answerOf(await askJiveDaemon({ home, request: { _tag: 'SignAsMachine', program: 'skill-sync', message }, what: asked }), 'MachineSigned', asked);
      if (typeof signed['signature'] !== 'string') throw new Error('jive-daemon signed as this machine without a signature');
      return signed['signature'];
    },
  };
}
