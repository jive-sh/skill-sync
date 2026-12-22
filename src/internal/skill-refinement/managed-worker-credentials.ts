import { askJiveDaemon, type JiveDaemonAnswer } from '../jive-daemon';

type Purpose = 'work' | 'intake';
const organization = 'jive-sh';

export const decodeWorkerGrant = (envelope: JiveDaemonAnswer, requestId: string, purpose: Purpose, now: number) => {
  const response = envelope.response;
  // One connection carries one request, so a refusal on it answers this one, even under the empty id jive-daemon gives a request it could not read.
  if (response?._tag === 'Refused' && typeof response['reason'] === 'string') throw new Error(`jive-daemon refused the worker grant: ${response['reason']}`);
  if (response?._tag === 'Failed' && typeof response['message'] === 'string') {
    throw new Error(envelope.requestId === ''
      ? `jive-daemon could not read the GetWorkerToken request ("${response['message']}"); jive-daemon before 0.23.0 does not have that request`
      : `jive-daemon could not answer the worker grant: ${response['message']}`);
  }
  const token = response?.['token'];
  const expiresAt = response?.['expiresAt'];
  const deploymentUrl = response?.['deployment'];
  if (envelope.requestId !== requestId || response?._tag !== 'WorkerToken'
    || response['organization'] !== organization || response['purpose'] !== purpose || typeof deploymentUrl !== 'string'
    || typeof token !== 'string' || !/^[\w-]+\.[\w-]+\.[\w-]+$/.test(token)
    || typeof expiresAt !== 'number' || !Number.isSafeInteger(expiresAt) || expiresAt <= now || expiresAt > now + 600_000) {
    throw new Error('Jive daemon did not return a current worker grant');
  }
  const deployment = new URL(deploymentUrl);
  const target = /^https:\/\/([a-z0-9-]+)\.convex\.cloud$/.exec(deployment.origin);
  if (target === null || deployment.href !== deployment.origin + '/') throw new Error('Jive daemon did not return a managed Convex target');
  return { deployment, site: new URL('https://' + target[1] + '.convex.site'), token };
};

const requestGrant = async (home: string, purpose: Purpose) => {
  const answer = await askJiveDaemon({ home, request: { _tag: 'GetWorkerToken', organization, purpose }, what: 'the worker grant request' });
  return decodeWorkerGrant(answer, answer.sentId, purpose, Date.now());
};

export const managedWorkerCredentials = async (home: string) => {
  const work = await requestGrant(home, 'work');
  const grant = async (purpose: Purpose) => {
    const fresh = await requestGrant(home, purpose);
    if (fresh.deployment.origin !== work.deployment.origin) throw new Error('Managed organization target changed');
    return fresh.token;
  };
  return { deployment: work.deployment, site: work.site, workToken: () => grant('work'), intakeToken: () => grant('intake') };
};
