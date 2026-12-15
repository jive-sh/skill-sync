/** WHAT AN ANSWERING THREAD IS TOLD: each thing left for it, its conversation, the protocol, the style guide, each draft sent back, and the command that replies there. Pure. */
import { ACKNOWLEDGEMENT, afterOpening, AGENT_PREFIX, PLAN, withoutTag } from './protocol';
import { isOrderKind, type SourceEvent } from './source/interface';
import type { SentBack } from './store/interface';
import { SENDS_BACK, STYLE_GUIDE } from './style';

const quoted = (text: string) => (text.trim() === '' ? '> (no text)' : text.trim().split('\n').map((line) => `> ${line}`).join('\n'));

const replyWith = (key: string) => `skill-sync reply ${key} <file holding your words>`;

const item = (event: SourceEvent, i: number): string => {
  const earlier = (event.conversation ?? []).slice(0, -1);
  return [
    `${i + 1}. ${event.kind}${event.where === null ? '' : ` on ${event.where.split('\n').join(' ')}`}: ${event.url}`,
    ...(earlier.length === 0 ? [] : ['Its conversation so far:', ...earlier.map((p) => quoted(`${p.author}: ${p.text}`)), 'And now:']),
    quoted(event.text),
    event.kind === 'plan rejected' ? 'Post nothing for this one.' : `${event.kind === 'plan approved' ? 'When it is done, reply' : 'Reply'} with: ${replyWith(event.key)}`,
  ].join('\n');
};

const sentBackItem = (sent: SentBack, i: number): string => [
  `${i + 1}. sent back: your reply to ${sent.event.url} fails the style guide:`,
  ...sent.reasons.map((reason) => `- ${reason}`),
  'Your draft:',
  quoted(afterOpening(sent.draft)),
  `Redraft it and reply with: ${replyWith(sent.event.key)}`,
].join('\n');

/** One target's message for what was found for it and the drafts sent back to it, oldest first. It never holds the bare tag. */
export const deliveryMessage = (input: { readonly events: ReadonlyArray<SourceEvent>; readonly sentBack: ReadonlyArray<SentBack>; readonly tag: string }): string => {
  const { events, sentBack, tag } = input;
  const [first] = events;
  const target = first?.target ?? sentBack[0]!.event.target;
  const onPulls = target.kind === 'pull request';
  const kinds = new Set(events.map((e) => e.kind));
  const asksForReplies = events.some((e) => isOrderKind(e.kind));
  return withoutTag({ tag, text: [
    first === undefined
      ? `Replies of yours sent back by skill-sync's comment watch${target.kind === 'pull request' ? ` on ${target.url}` : ''}.`
      : `New comments for you on "${first.title}"${target.kind === 'pull request' ? ` (${target.url})` : ''}, from skill-sync's comment watch.`,
    `Each item is one conversation, and several can go on at once.${onPulls ? " Read the item's whole conversation on GitHub first, with your earlier replies in it." : ''} Then:`,
    ...(asksForReplies ? [
      '- One that asks a question: reply with the answer.',
      `- One that asks for a change: don't make it yet. Reply with your plan, starting ${PLAN}, and stop. ${onPulls ? 'They react 👍 to approve it or 👎 to reject it' : 'They reply "yes" to approve it'}, and you are told which.`,
      `- A plan is always a reply of its own. Where you have an answer and a plan, post two replies, the answer first.`,
    ] : []),
    ...(kinds.has('plan approved') ? [
      `- plan approved: "${AGENT_PREFIX} ${ACKNOWLEDGEMENT}" is already posted there. Leave it as it is. Make the change your plan describes and push it. Then reply with the command under the item: "Done in <commit link>" and one sentence on what changed. Post no other reply.`,
    ] : []),
    ...(kinds.has('plan rejected') ? ['- plan rejected: change nothing and post nothing. Their next comment in that conversation is their feedback.'] : []),
    ...(sentBack.length > 0 ? ['- sent back: a draft of yours fails the style guide, for the reasons under it. Redraft it and reply again.'] : []),
    ...(asksForReplies || sentBack.length > 0 ? [
      `- Every reply is checked against this style guide before it is posted: they review hundreds at once. One that fails is sent back to you with why, and after ${SENDS_BACK} drafts of a reply are sent back, the next that fails is not posted.`,
      ...STYLE_GUIDE.map((rule) => `  - ${rule}`),
    ] : []),
    `Write only your words in the file: the command starts them with "${AGENT_PREFIX}", links what they answer where that is needed, and posts them once however often you run it. It prints the link to your reply, or why it is not posted. Post nothing there any other way.`,
    '',
    ...events.map(item),
    ...sentBack.map((sent, i) => sentBackItem(sent, events.length + i)),
  ].join('\n') });
};
