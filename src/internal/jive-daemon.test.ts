import { expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { programSignedMessage } from '@jive-sh/jive';
import { jiveMachine } from './jive-daemon';
import { jiveSignedMessage } from './wire';

test("the text skill-sync expects a machine signature over is the one jive-daemon signs for skill-sync", () => {
  const message = 'skill-sync-session\nchallenge';
  expect(jiveSignedMessage(message)).toBe(programSignedMessage({ program: 'skill-sync', message }));
});

const PUBLIC_KEY = 'B' + 'a'.repeat(86);

/**
 * A jive-daemon on the socket under `home` that answers each request line with `answer`; `requests` holds each one.
 * Its answers to a request it can't read are jive-daemon's own (`@jive-sh/jive`'s `answerLine`).
 */
const startJiveDaemon = async (home: string, answer: (envelope: { requestId: string; request: { _tag: string } }) => string) => {
  mkdirSync(join(home, '.jive'), { recursive: true });
  const requests: unknown[] = [];
  const server = createServer(socket => {
    createInterface({ input: socket }).once('line', line => {
      const envelope = JSON.parse(line);
      requests.push(envelope.request);
      socket.end(answer(envelope) + '\n');
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(join(home, '.jive', 'jive-daemon.sock'), resolve);
  });
  return { requests, close: () => new Promise<void>(resolve => server.close(() => resolve())) };
};

const withHome = async (run: (home: string) => Promise<void>) => {
  const home = mkdtempSync(join(tmpdir(), 'skill-sync-jive-'));
  try {
    await run(home);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
};

test.skipIf(process.platform === 'win32')('the machine key comes from jive-daemon, and each signature is asked for as skill-sync', () => withHome(async home => {
  const daemon = await startJiveDaemon(home, ({ requestId, request }) => JSON.stringify({
    requestId,
    response: request._tag === 'DescribeMachine'
      ? { _tag: 'MachineDescribed', publicKey: PUBLIC_KEY, keyStorage: 'secure-enclave', osName: 'macOS' }
      : { _tag: 'MachineSigned', signature: 'fixture-signature' },
  }));
  try {
    const machine = await jiveMachine(home);
    expect(machine.publicKey).toBe(PUBLIC_KEY);
    expect(await machine.sign('skill-sync session\nchallenge')).toBe('fixture-signature');
    expect(daemon.requests).toEqual([
      { _tag: 'DescribeMachine' },
      { _tag: 'SignAsMachine', program: 'skill-sync', message: 'skill-sync session\nchallenge' },
    ]);
  } finally {
    await daemon.close();
  }
}));

test.skipIf(process.platform === 'win32')('with no jive-daemon running, the error says to run jive upgrade', () => withHome(async home => {
  await expect(jiveMachine(home)).rejects.toThrow('jive-daemon is not running on this computer: run `jive upgrade`, which installs and starts the current jive-daemon');
}));

test.skipIf(process.platform === 'win32')('a jive-daemon too old to read the request is named as too old, with jive upgrade', () => withHome(async home => {
  const daemon = await startJiveDaemon(home, () => JSON.stringify({ requestId: '', response: { _tag: 'Failed', message: 'the daemon could not read that request' } }));
  try {
    await expect(jiveMachine(home)).rejects.toThrow("jive-daemon could not read the request for this machine's key, so it is older than skill-sync needs: run `jive upgrade`");
  } finally {
    await daemon.close();
  }
}));

test.skipIf(process.platform === 'win32')("jive-daemon's refusal to sign reaches the error with its reason", () => withHome(async home => {
  const daemon = await startJiveDaemon(home, ({ requestId, request }) => JSON.stringify({
    requestId,
    response: request._tag === 'DescribeMachine'
      ? { _tag: 'MachineDescribed', publicKey: PUBLIC_KEY, keyStorage: 'file', osName: 'Linux' }
      : { _tag: 'Refused', reason: 'only the installed skill-sync daemon may sign as this machine for skill-sync' },
  }));
  try {
    const machine = await jiveMachine(home);
    await expect(machine.sign('message')).rejects.toThrow('jive-daemon refused the request to sign as this machine: only the installed skill-sync daemon may sign as this machine for skill-sync');
  } finally {
    await daemon.close();
  }
}));

test.skipIf(process.platform === 'win32')('an answer that is not JSON is named, never quoted', () => withHome(async home => {
  const daemon = await startJiveDaemon(home, () => 'not json fixture-secret');
  try {
    const failure = await jiveMachine(home).then(() => 'described', (error: Error) => error.message);
    expect(failure).toBe("jive-daemon answered the request for this machine's key with something other than JSON");
  } finally {
    await daemon.close();
  }
}));
