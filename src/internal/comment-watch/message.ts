/** WHAT AN ANSWERING THREAD IS TOLD: each thing left for it, its conversation, the protocol, and the command that replies there. Pure. */
import { ACKNOWLEDGEMENT, AGENT_PREFIX, PLAN, SENTENCES_PER_BULLET, withoutTag } from './protocol';
import { isOrderKind, type SourceEvent } from './source/interface';

const quoted = (text: string) => (text.trim() === '' ? '> (no text)' : text.trim().split('\n').map((line) => `> ${line}`).join('\n'));

const item = (event: SourceEvent, i: number): string => {
  const earlier = (event.conversation ?? []).slice(0, -1);
  return [
    `${i + 1}. ${event.kind}${event.where === null ? '' : ` on ${event.where.split('\n').join(' ')}`}: ${event.url}`,
    ...(earlier.length === 0 ? [] : ['Its conversation so far:', ...earlier.map((p) => quoted(`${p.author}: ${p.text}`)), 'And now:']),
    quoted(event.text),
    event.kind === 'plan rejected' ? 'Post nothing for this one.' : `${event.kind === 'plan approved' ? 'When it is done, reply' : 'Reply'} with: skill-sync reply ${event.key} <file holding your words>`,
  ].join('\n');
};

/** One target's message for what was found for it, oldest first. It never holds the bare tag. */
export const deliveryMessage = (input: { readonly events: ReadonlyArray<SourceEvent>; readonly tag: string }): string => {
  const { events, tag } = input;
  const [first] = events;
  const onPulls = first!.target.kind === 'pull request';
  const kinds = new Set(events.map((e) => e.kind));
  return withoutTag({ tag, text: [
    `New comments for you on "${first!.title}"${onPulls && first!.target.kind === 'pull request' ? ` (${first!.target.url})` : ''}, from skill-sync's comment watch.`,
    `Each item is one conversation, and several can go on at once.${onPulls ? " Read the item's whole conversation on GitHub first, with your earlier replies in it." : ''} Then:`,
    ...(events.some((e) => isOrderKind(e.kind)) ? [
      '- One that asks a question: reply with the answer.',
      `- One that asks for a change: don't make it yet. Reply with your plan, starting ${PLAN}, and stop. ${onPulls ? 'They react 👍 to approve it or 👎 to reject it' : 'They reply "yes" to approve it'}, and you are told which.`,
      `- A plan is always a reply of its own. Where you have an answer and a plan, post two replies, the answer first.`,
      `- Keep it short: they review many replies at once. Write each bullet in at most ${SENTENCES_PER_BULLET} sentences, and link what it names (a heading, a file, a commit) instead of describing it. Say only what changes, never what stays as it is.`,
    ] : []),
    ...(kinds.has('plan approved') ? [
      `- plan approved: "${AGENT_PREFIX} ${ACKNOWLEDGEMENT}" is already posted there. Leave it as it is. Make the change your plan describes and push it. Then reply with the command under the item: "Done in <commit link>" and one sentence on what changed. Post no other reply.`,
    ] : []),
    ...(kinds.has('plan rejected') ? ['- plan rejected: change nothing and post nothing. Their next comment in that conversation is their feedback.'] : []),
    `Write only your words in the file: the command starts them with "${AGENT_PREFIX}", links what they answer where that is needed, and posts them once however often you run it. It prints the link to your reply, or why it was refused. Post nothing there any other way.`,
    '',
    ...events.map(item),
  ].join('\n') });
};
