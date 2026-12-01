import { createConnection } from 'node:net';
import { join } from 'node:path';

type Purpose = 'work' | 'intake';
const organization = 'jive-sh';

export const decodeWorkerGrant = (line: string, requestId: string, purpose: Purpose, now: number) => {
  const envelope = JSON.parse(line);
  const response = envelope?.response;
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
  const fail = () => {
    socket.destroy();
    reject(new Error('Jive daemon worker credentials are unavailable'));
  };
  let line = '';
  socket.setTimeout(5_000, fail);
  socket.setEncoding('utf8');
  socket.on('connect', () => socket.write(JSON.stringify({
    protocolVersion: 1, requestId, request: { _tag: 'GetWorkerToken', organization, purpose },
  }) + '\n'));
  socket.on('data', (chunk: string) => {
    line += chunk;
    if (line.length > 16_384) return fail();
    const end = line.indexOf('\n');
    if (end < 0) return;
    try {
      resolve(decodeWorkerGrant(line.slice(0, end), requestId, purpose, Date.now()));
      socket.destroy();
    } catch {
      fail();
    }
  });
  socket.on('error', fail);
  socket.on('close', fail);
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
