/**
 * A fake Agent Client Protocol agent for the harness tests, on ACP's own TypeScript library, run as a process of its own
 * (`bun fake-acp-agent.test.ts`). Imported by the test runner, it does nothing.
 *
 * It takes a system prompt and offers a model option. On a prompt it asks permission to write a file and answers
 * `FAKE_ACP_REPLY` in two chunks, ending its turn. With `FAKE_ACP_QUOTA_RESETS_AT`, it fails the prompt with ACP's Quota
 * exceeded (-32003) instead, naming that reset time, as `claude-agent-acp` and `codex-acp` do.
 */
import * as acp from '@agentclientprotocol/sdk';
import { Option } from 'effect';
import { Readable, Writable } from 'node:stream';

export const FAKE_AGENT = import.meta.path;
/** The model option's values: the harness picks `FAKE_MODEL` where a subscription names it. */
export const FAKE_MODEL = 'fake-model';

if (import.meta.main) {
  const reply = Option.getOrElse(Option.fromUndefinedOr(process.env['FAKE_ACP_REPLY']), () => '- The fake agent answered.');
  const quotaResetsAt = Option.fromUndefinedOr(process.env['FAKE_ACP_QUOTA_RESETS_AT']);
  let model = 'fake-default';
  const modelOption = (): acp.SessionConfigOption => ({
    id: 'model', name: 'Model', category: 'model', type: 'select', currentValue: model,
    options: [{ value: 'fake-default', name: 'Default' }, { value: FAKE_MODEL, name: 'Fake' }],
  });
  acp.agent({ name: 'fake-acp-agent' })
    .onRequest(acp.methods.agent.initialize, () => ({ protocolVersion: acp.PROTOCOL_VERSION, agentCapabilities: { sessionCapabilities: { systemPrompt: {} } } }))
    .onRequest(acp.methods.agent.session.new, () => ({ sessionId: 'fake-session', configOptions: [modelOption()] }))
    .onRequest(acp.methods.agent.session.setConfigOption, (ctx) => {
      model = String(ctx.params.value);
      return { configOptions: [modelOption()] };
    })
    .onRequest(acp.methods.agent.session.prompt, async (ctx) => {
      if (Option.isSome(quotaResetsAt)) throw new acp.RequestError(-32003, '5-hour limit reached', { resetsAt: quotaResetsAt.value });
      const { sessionId } = ctx.params;
      await ctx.client.request(acp.methods.client.session.requestPermission, {
        sessionId, toolCall: { toolCallId: 'call-1', title: 'Write a file' },
        options: [{ optionId: 'allow', name: 'Allow', kind: 'allow_once' }, { optionId: 'reject', name: 'Reject', kind: 'reject_once' }],
      });
      const half = Math.floor(reply.length / 2);
      for (const text of [reply.slice(0, half), reply.slice(half)]) {
        await ctx.client.notify(acp.methods.client.session.update, { sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } } });
      }
      return { stopReason: 'end_turn' };
    })
    .connect(acp.ndJsonStream(Writable.toWeb(process.stdout), Readable.toWeb(process.stdin) as ReadableStream<Uint8Array>));
}
