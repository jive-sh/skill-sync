/** WHAT AN ANSWERING THREAD IS TOLD: each thing left for it, its conversation, the protocol, the style guide, each draft sent back, and the command that replies there. Pure. */
import { Array as EffectArray, Option } from 'effect';
import { ACKNOWLEDGEMENT, afterOpening, AGENT_PREFIX, DONE, DONE_LINK, MODEL_LINE, PLAN, withoutTag } from './protocol';
import { proposalPrefix } from './source/discord-channel/approval';
import { MAX_TITLE_WORDS } from './title';
import { assignment, isWorkerSource, type Worker, type WorkerSource } from './worker';
import { isOrderKind, type SourceEvent } from './source/interface';
import type { SentBack } from './store/interface';
import { approvalReminderMessage } from './approval-reminders';
import { STYLE_GUIDE } from './style';

export const quoted = (text: string) => (text.trim() === '' ? '> (no text)' : text.trim().split('\n').map((line) => `> ${line}`).join('\n'));

export const reminderMessage = (input: {
  readonly event: { key: string; kind: string; source: string; url: string; post: string };
  readonly delivery: string; readonly original: string; readonly words: string | undefined;
  readonly correction: string | null; readonly refusal: string | null; readonly reasons: readonly string[];
  readonly worker: Worker | null;
}) => {
  const { event, delivery, original, words, correction, refusal, reasons, worker } = input;
  const { key } = event;
  const maybeCorrection = Option.filter(Option.fromNullOr(correction), (c) => c !== '');
  const maybeWords = Option.fromUndefinedOr(words);
  const maybeRefusal = Option.fromNullOr(refusal);
  const request = event.kind === 'plan approved' && isWorkerSource(event.source)
    ? approvalReminderMessage({ key, source: event.source, url: event.url, original, delivery, worker })
    : [
      `The ${event.kind} at ${event.url} still needs a reply. Original delivery ${original}, post ${event.post}, reply key ${key}.`,
      'Return to the same conversation and owner. Read the original request and existing replies. Do not start duplicate work or repeat a posted answer.',
      ...Option.match(maybeCorrection, {
        onNone: () => [],
        onSome: (kind) => [`Correct the ${kind} that failed review. Leave other posted replies alone.`],
      }),
      event.kind === 'plan approved' ? 'Check the already approved work and supply its verified result.'
        : 'Preserve the original instructions. This reminder grants no approval to make changes.',
      `Submit the missing response through skill-sync reply ${key} <file> only. Use complete sentences in bullets and direct links for evidence, and end it with a last line "${MODEL_LINE}<the exact ID of your model>".`,
    ].join('\n');
  return [
    request,
    ...Option.match(maybeWords, { onNone: () => [], onSome: (text) => ['Original request:', quoted(text)] }),
    ...reasons,
    ...Option.match(maybeRefusal, {
      onNone: () => [],
      onSome: (why) => [
        `Correct the rejected draft now. For a proposed change, put ${PLAN} alone above the bullets. Return only the reply.`,
        'Rejection reason: ' + why,
      ],
    }),
  ].join('\n');
};

const approvalReceipt = `"${AGENT_PREFIX} ${ACKNOWLEDGEMENT}" is already posted there. Leave it as it is.`;
const replyWith = (key: string) => `skill-sync reply ${key} <file holding your words>`;

export type DeliveryEvent = SourceEvent & { readonly workerSource?: WorkerSource };

const TITLE_LIMIT = `Suggest a plain title of 1–${MAX_TITLE_WORDS} words only if it describes this discussion noticeably more clearly. Otherwise omit "threadTitle". Never change the title yourself.`;

/** What an item says of its conversation's title, the same on every source: the title, or that there is none yet, and how a reply suggests one. */
const titleOffer = (event: DeliveryEvent): ReadonlyArray<string> => (event.kind === 'plan rejected' ? [] : [[
  Option.match(Option.fromUndefinedOr(event.conversationTitle), {
    onNone: () => 'This conversation has no title yet, so a title is optional.',
    onSome: (title) => `The conversation's title is ${JSON.stringify(title.title)}. A new title is optional.`,
  }),
  Option.isSome(Option.fromUndefinedOr(event.workerSource)) ? 'Only the owning parent may include "threadTitle" in the first running Claim report.'
    : 'To suggest one with any reply, an answer or a plan, use a JSON file {"text":"<your reply>\\nModel: <your model ID>","threadTitle":"…"} instead of plain text. Only the first title suggested for this message is reviewed.',
  TITLE_LIMIT,
].join(' ')]);

/**
 * What an item says of the feedback in it: the watch hands that to skill refinement itself (`workflow/feedback.ts`), so the
 * agent answering it hands none over, and the marker approves nothing.
 */
const feedbackNote = (event: DeliveryEvent): ReadonlyArray<string> => (
  Option.isSome(Option.fromUndefinedOr(event.explicitFeedback)) ? ['The words after "FEEDBACK:" are explicit feedback, handed to skill refinement by the watch: hand them over no other way. They approve no plan.']
    : Option.isSome(Option.fromUndefinedOr(event.pendingPlan)) ? ['It answers your pending plan: the watch hands any lesson in it for other work to skill refinement itself, so hand none over.']
    : []);

const item = (event: DeliveryEvent, i: number): string => {
  const earlier = Option.getOrElse(Option.fromNullOr(event.conversation), () => []).slice(0, -1);
  const whereSuffix = Option.match(Option.fromNullOr(event.where), {
    onNone: () => '',
    onSome: (where) => ` on ${where.split('\n').join(' ')}`,
  });
  const maybeDiscordPlan = Option.fromUndefinedOr(event.discordPlan);
  const maybeWorkerSource = Option.fromUndefinedOr(event.workerSource);
  return [
    `${i + 1}. ${event.kind}${whereSuffix}: ${event.url}`,
    ...(earlier.length === 0 ? [] : ['Its conversation so far:', ...earlier.map((p) => quoted(`${p.author}: ${p.text}`)), 'And now:']),
    quoted(event.text),
    ...titleOffer(event),
    ...(event.kind === 'comment' ? Option.match(maybeDiscordPlan, {
      onNone: () => [],
      onSome: (plan) => [
        `When proposing an addendum, example or correction to the pending work, start the first bullet exactly with "${proposalPrefix(plan)}" and finish the sentence. Anyone in this conversation can approve the work with 👍 on that update. Never use this opening on general answers. Use a new **Plan** only to replace the proposal.`,
      ],
    }) : []),
    ...Option.match(maybeWorkerSource, {
      onNone: () => [],
      onSome: (workerSource) => [
        `${approvalReceipt} The acknowledgement confirms receipt of the approval only. Report the worker separately.`,
        assignment({ key: event.key, source: workerSource }),
      ],
    }),
    ...feedbackNote(event),
    ...(event.kind === 'reaction' ? [
      'Reply once, briefly, to the specific message they liked. Do not execute changes or approve any plan on the strength of this reaction.',
      'Acknowledge what they liked in context. If approval is ambiguous, ask whether they want the pending change made and wait for explicit approval. Point them to the exact pending plan for a 👍, without posting a replacement plan.',
      ...Option.match(maybeDiscordPlan, { onNone: () => [], onSome: (plan) => [`The pending plan is ${plan}.`] }),
    ] : []),
    Option.isSome(maybeWorkerSource) ? `Report only with: ${replyWith(event.key)}` :
    event.kind === 'plan rejected' ? 'Post nothing for this one.' : `${event.kind === 'plan approved' ? 'When it is done, reply' : 'Reply'} with: ${replyWith(event.key)}`,
  ].join('\n');
};

const workerDraft = (sent: SentBack) => isWorkerSource(sent.event.source) && sent.event.kind === 'plan approved';

const sentBackItem = (sent: SentBack, i: number): string => [
  ...Option.match(Option.fromUndefinedOr(sent.original), { onNone: () => [], onSome: (original) => ['Original request:', quoted(original)] }),
  `${i + 1}. sent back: your reply to ${sent.event.url} fails the style guide:`,
  ...sent.reasons.map((reason) => `- ${reason}`),
  'Your draft:',
  quoted(afterOpening(sent.draft)),
  ...(workerDraft(sent) ? [
    ...Option.match(Option.fromUndefinedOr(sent.owner), { onNone: () => [], onSome: (owner) => [`Return this draft to the owning topical thread ${owner}.`] }),
    sent.update === 'check-in'
      ? 'Redraft only the bullets of "progress": the watch adds the check-in line above them. Send them in a worker report with fresh state. Do not repeat the work or start.'
      : sent.update === 'blocked'
        ? 'Redraft only the bullets of "blocked": the watch adds the Blocked line above them and the line on how to answer below them. Send them in a worker report with fresh state. Do not repeat the work or start.'
        : 'Redraft only the verified bullets. Preserve the evidence and submit a worker report with fresh state and the corrected verified field. Do not repeat the work or start.',
  ] : ['As with any reply, the redraft can suggest a title again with "threadTitle".']),
  workerDraft(sent) ? `Report the correction with: skill-sync reply ${sent.event.key} <worker report JSON file>`
    : `Redraft it and reply with: ${replyWith(sent.event.key)}`,
].join('\n');

/** One target's message for what was found for it and the drafts sent back to it, oldest first. It never holds the bare tag. */
export const deliveryMessage = (input: { readonly events: ReadonlyArray<DeliveryEvent>; readonly sentBack: ReadonlyArray<SentBack>; readonly tag: string }): string => {
  const { events, sentBack, tag } = input;
  const maybeFirst = EffectArray.head(events);
  const target = Option.getOrThrow(Option.orElse(
    Option.map(maybeFirst, (first) => first.target),
    () => Option.map(EffectArray.head(sentBack), (sent) => sent.event.target),
  ));
  const onPulls = target.kind === 'pull request';
  const kinds = new Set(events.map((e) => e.kind));
  const asksForReplies = events.some((e) => isOrderKind(e.kind));
  return withoutTag({ tag, text: [
    Option.match(maybeFirst, {
      onNone: () => `Replies of yours sent back by skill-sync's comment watch${target.kind === 'pull request' ? ` on ${target.url}` : ''}.`,
      onSome: (first) => `New comments for you on "${first.title}"${target.kind === 'pull request' ? ` (${target.url})` : ''}, from skill-sync's comment watch.`,
    }),
    `Each item is one conversation, and several can go on at once.${onPulls ? " Read the item's whole conversation on GitHub first, with your earlier replies in it." : ''} Then:`,
    ...(events.some((e) => isOrderKind(e.kind) && e.kind !== 'reaction') ? [
      '- Answer questions directly and concisely. For a test or a request for confirmation, one bullet can be enough.',
      `- For a change, leave the work untouched until approval. Put ${PLAN} on its own line, list the proposed changes in bullets below it and stop. They approve it with 👍 or a reply starting "${tag} APPROVED" and reject it with 👎, and you are told which.`,
      `- A plan is always a reply of its own. Where you have an answer and a plan, post two replies, the answer first.`,
    ] : []),
    ...(events.some((e) => e.kind === 'plan approved' && Option.isNone(Option.fromUndefinedOr(e.workerSource))) ? [
      `- plan approved: ${approvalReceipt} Make the change your plan describes and push it. Then reply once with the command under the item. Start the bullet with "${DONE}<link>." and add one complete sentence about what changed in the same bullet. ${DONE_LINK}`,
    ] : []),
    ...(kinds.has('plan rejected') ? ['- plan rejected: change nothing and post nothing. Their next comment in that conversation is their feedback.'] : []),
    ...(sentBack.length > 0 ? ['- For each draft sent back, fix the issues listed with it. Keep the answer, necessary details and direct links. Preserve any plan heading or "Done in" prefix.'] : []),
    ...(asksForReplies || kinds.has('plan approved') || sentBack.length > 0 ? [
      '- Follow this style guide. Every new draft that fails comes back with reasons. Correct it and resubmit it with the same reply key.',
      ...STYLE_GUIDE.map((rule) => `  - ${rule}`),
    ] : []),
    ...(events.some((e) => Option.isSome(Option.fromUndefinedOr(e.workerSource))) || sentBack.some(workerDraft) ? ['Use JSON for worker reports. The instructions about writing only your words apply to ordinary replies.'] : []),
    ...(asksForReplies || kinds.has('plan approved') || sentBack.length > 0 ? [
      'For images, use JSON {"parts":[{"text":"- Your sentence."},{"path":"draft/image.png","alt":"What the image shows"},{"text":"Model: <your model ID>"}]}. Put disposable copies under ~/.jive/comment-watch/held/images/<reply key>/draft/ in a fresh private folder. For a verified worker report use this object inside "verified" and keep both required bullets.',
    ] : []),
    `For plain text, write only your words in the file. The command starts them with "${AGENT_PREFIX}", links what they answer where that is needed, and posts them once however often you run it. It prints the link to your reply, or why it is not posted. Post nothing there any other way.`,
    '',
    ...events.map(item),
    ...sentBack.map((sent, i) => sentBackItem(sent, events.length + i)),
  ].join('\n') });
};
