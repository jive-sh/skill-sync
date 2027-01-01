import { expect, test } from 'bun:test';
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Effect } from 'effect';
import { codexWriter } from './codex';

/**
 * Codex's own words for each kind of failure, as `codex exec --json` ends a failed turn with them, and how each is read.
 * The wording is Codex's (https://github.com/openai/codex/blob/cfbdbdcc4a6308425c91e70d30fca332f1bdd530/codex-rs/protocol/src/error.rs).
 */
test.skipIf(process.platform === 'win32').each([
  { name: 'a workspace out of credits is a billing refusal, recorded without its words', message: 'Your workspace is out of credits. Add credits to continue.', failure: { _tag: 'OutsideServiceUnavailable', service: 'codex:.codex', reason: 'codex refused the request for billing' } },
  { name: "a member's workspace out of credits is one too", message: 'Your workspace is out of credits. Ask your workspace owner to refill in order to continue.', failure: { _tag: 'OutsideServiceUnavailable', service: 'codex:.codex', reason: 'codex refused the request for billing' } },
  { name: 'a usage limit keeps its words and their reset', message: 'You hit your usage limit. Try again at 10:00 PM.', failure: { _tag: 'OutsideServiceUnavailable', service: 'codex:.codex', reason: 'You hit your usage limit. Try again at 10:00 PM.' } },
  { name: 'a quota, which Codex gives for used-up credit and an organization usage limit alike, stays a failure of the call', message: 'Quota exceeded. Check your plan and billing details.', failure: { _tag: 'WriterError', reason: 'codex exec failed: Quota exceeded. Check your plan and billing details.' } },
  { name: 'a spend cap stays a failure of the call', message: 'You hit your spend cap set in your workspace. Increase your spend cap to continue.', failure: { _tag: 'WriterError', reason: 'codex exec failed: You hit your spend cap set in your workspace. Increase your spend cap to continue.' } },
  { name: 'a rejected sign-in keeps its words', message: 'unexpected status 401 Unauthorized: ', failure: { _tag: 'OutsideServiceUnavailable', service: 'codex:.codex', reason: 'unexpected status 401 Unauthorized: ' } },
  { name: 'a forbidden request stays a failure of the call', message: 'unexpected status 403 Forbidden: ', failure: { _tag: 'WriterError', reason: 'codex exec failed: unexpected status 403 Forbidden: ' } },
])('$name', async ({ message, failure }) => {
  const folder = mkdtempSync(join(tmpdir(), 'codex-failure-'));
  try {
    const command = join(folder, 'codex');
    writeFileSync(command, `#!/bin/sh
printf '%s\\n' '${JSON.stringify({ type: 'turn.failed', error: { message } })}'
exit 1
`);
    chmodSync(command, 0o700);
    const writer = codexWriter({ home: folder, scratch: folder, account: join(folder, '.codex'), model: 'gpt-test', tool: 'codex:.codex', command });
    if (writer === undefined) throw new Error('expected a Codex writer for a command that is given');
    expect(await Effect.runPromise(Effect.flip(Effect.gen(() => writer.write({ system: 'system', prompt: 'prompt' }))))).toMatchObject(failure);
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
});
