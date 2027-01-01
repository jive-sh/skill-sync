import { mkdirSync } from 'node:fs';
import { createServer } from 'node:net';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { Schema } from 'effect';

export const PUBLIC_KEY = 'B' + 'a'.repeat(86);

const Envelope = Schema.fromJsonString(Schema.Struct({
  requestId: Schema.String,
  request: Schema.Union([
    Schema.Struct({ _tag: Schema.Literal('DescribeMachine') }),
    Schema.Struct({ _tag: Schema.Literal('SignAsMachine'), program: Schema.String, message: Schema.String }),
  ]),
}));
const decodeEnvelope = Schema.decodeUnknownSync(Envelope);

export const startJiveDaemon = async (home: string, answer: (envelope: typeof Envelope.Type) => string) => {
  mkdirSync(join(home, '.jive'), { recursive: true });
  const requests: Array<typeof Envelope.Type.request> = [];
  const server = createServer(socket => {
    createInterface({ input: socket }).once('line', line => {
      const envelope = decodeEnvelope(line);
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

export const startSigningDaemon = (home: string) => startJiveDaemon(home, ({ requestId, request }) => JSON.stringify({
  requestId,
  response: request._tag === 'DescribeMachine'
    ? { _tag: 'MachineDescribed', publicKey: PUBLIC_KEY, keyStorage: 'secure-enclave', osName: 'macOS' }
    : { _tag: 'MachineSigned', signature: 'fixture-signature' },
}));
