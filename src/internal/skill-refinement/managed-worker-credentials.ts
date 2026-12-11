import { createConnection } from 'node:net';
import { join } from 'node:path';

type Purpose = 'work' | 'intake';
const organization = 'jive-sh';
const ANSWER_TIMEOUT_SECONDS = 5;
const ANSWER_MAX_CHARACTERS = 16_384;

export const decodeWorkerGrant = (line: string, requestId: string, purpose: Purpose, now: number) => {
  let envelope;
  try {
    envelope = JSON.parse(line);
  } catch {
    // Bun's parser names only the character it stopped at, not whose answer it was reading.
    throw new Error('jive-daemon answered the worker grant request with something other than JSON');
  }
  const response = envelope?.response;
  // One connection carries one request, so a refusal on it answers this one, even under the empty id jive-daemon gives a request it could not read.
  if (response?._tag === 'Refused' && typeof response.reason === 'string') throw new Error(`jive-daemon refused the worker grant: ${response.reason}`);
  if (response?._tag === 'Failed' && typeof response.message === 'string') {
    throw new Error(envelope?.requestId === ''
      ? `jive-daemon could not read the GetWorkerToken request ("${response.message}"); jive-daemon before 0.23.0 does not have that request`
      : `jive-daemon could not answer the worker grant: ${response.message}`);
  }
  if (envelope?.requestId !== requestId || response?._tag !== 'WorkerToken'
    || response.organization !== organization || response.purpose !== purpose || typeof response.deployment !== 'string'
    || typeof response.token !== 'string' || !/^[\w-]+\.[\w-]+\.[\w-]+$/.test(response.token)
    || !Number.isSafeInteger(response.expiresAt) || response.expiresAt <= now || response.expiresAt > now + 600_000) {
    throw new Error('Jive daemon did not return a current worker grant');
  }
  const deployment = new URL(response.deployment);
  const target = /^https:\/\/([a-z0-9-]+)\.convex\.cloud$/.exec(deployment.origin);
  if (target === null || deployment.href !== deployment.origin + '/') throw new Error('Jive daemon did not return a managed Convex target');
  return { deployment, site: new URL('https://' + target[1] + '.convex.site'), token: response.token as string };
};

const requestGrant = (home: string, purpose: Purpose) => new Promise<ReturnType<typeof decodeWorkerGrant>>((resolve, reject) => {
  const requestId = crypto.randomUUID();
  const socket = createConnection(join(home, '.jive', 'jive-daemon.sock'));
  // The first reason settles the promise; the close that follows every failure changes nothing.
  const fail = (reason: string) => {
    socket.destroy();
    reject(new Error(reason));
  };
  let line = '';
  socket.setTimeout(ANSWER_TIMEOUT_SECONDS * 1000, () => fail(`jive-daemon did not answer the worker grant request within ${ANSWER_TIMEOUT_SECONDS} seconds`));
  socket.setEncoding('utf8');
  socket.on('connect', () => socket.write(JSON.stringify({
    protocolVersion: 1, requestId, request: { _tag: 'GetWorkerToken', organization, purpose },
  }) + '\n'));
  socket.on('data', (chunk: string) => {
    line += chunk;
    if (line.length > ANSWER_MAX_CHARACTERS) return fail(`jive-daemon answered the worker grant request with more than ${ANSWER_MAX_CHARACTERS} characters`);
    const end = line.indexOf('\n');
    if (end < 0) return;
    try {
      resolve(decodeWorkerGrant(line.slice(0, end), requestId, purpose, Date.now()));
      socket.destroy();
    } catch (error) {
      fail(error instanceof Error ? error.message : String(error));
    }
  });
  socket.on('error', (error) => fail(`could not reach jive-daemon: ${error.message}`));
  socket.on('close', () => fail('jive-daemon closed the connection without answering the worker grant request'));
});

export const managedWorkerCredentials = async (home: string) => {
  const work = await requestGrant(home, 'work');
  const grant = async (purpose: Purpose) => {
    const fresh = await requestGrant(home, purpose);
    if (fresh.deployment.origin !== work.deployment.origin) throw new Error('Managed organization target changed');
    return fresh.token;
  };
  return { deployment: work.deployment, site: work.site, workToken: () => grant('work'), intakeToken: () => grant('intake') };
};
