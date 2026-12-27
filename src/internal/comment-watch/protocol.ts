/**
 * THE PROTOCOL BETWEEN A PERSON AND THE AGENTS THAT ANSWER FROM THEIR ACCOUNT, the same wherever a comment is left. Both post
 * as one account, so what a post says is the only way to tell who wrote it:
 *
 *   an agent's post starts with 🤖:, and is never an order, whatever else it says;
 *   a post is for the agent only where it says so: it tags the agent (`@clanker`), or mentions the agent's bot where the
 *   place has one, whoever wrote it, a reply in a conversation the agent is in included; any other post is people talking;
 *   a change waits: the agent posts a plan of its own, **Plan**, and makes it once they approve it with 👍 or
 *   `clanker APPROVED`; no "yes" approves anything;
 *   a post starting with the tag and a command in capitals, `clanker APPROVED` or `clanker COMPLETE`, is a command for the
 *   watch on every platform: it approves the pending plan, or settles the discussion, at any time;
 *   a post that opens with the tag and `FEEDBACK: ` gives feedback explicitly, which the watch hands to skill refinement; it
 *   approves nothing.
 *
 * Nothing this posts or delivers holds the bare tag: on GitHub it notifies whoever has that login, and in a post it would be
 * an order to itself. Two updates on an approved plan's work do (`progress.ts`): a check-in for a parent that gave no update
 * names the agent by its tag in Alex's words, and a Blocked post's last bullet says to answer by replying with it. Updates go
 * only to bot threads on Discord and Slack, where the bare tag pings no one, and a post starting 🤖: is never an order. All of
 * it is pure.
 */
import { Option } from 'effect';
import { AGENT_PREFIX } from '../agent-prefix';

export { AGENT_PREFIX };

/** What a plan's text starts with, after its opening. */
export const PLAN = '**Plan**';
const DONE_WORDS = 'Done in ';
/** What the agent's **Done**, the report of work it finished, starts with after its opening. */
export const DONE = `- ${DONE_WORDS}`;
/** What a Done links to after "Done in": the commit, or where the change has no commit, the passage it changed. */
export const DONE_LINK = 'Link the commit. Where the change has no commit, as with an edit to a Google Doc or another page, link the passage or section you edited.';
/** What code posts, after the opening, where a plan is approved; it stays, and the agent's "Done in" is a reply of its own. */
export const ACKNOWLEDGEMENT = 'Plan is approved, working on it...';
/** What code shows on a comment as soon as it is queued, until it is answered: a reaction, or where there is none a reply. */
export const EYES = '👀';
export const EYES_REPLY = `${AGENT_PREFIX} ${EYES}`;
export const DEFAULT_TAG = 'clanker';
/** What another automation on the same account replies where it has seen a comment in a Doc, as this one shows 👀. */
export const SEEN_ELSEWHERE = '...';

const ACKNOWLEDGEMENT_LINE = '<!-- skill-sync comment-watch: plan approval ';
/** How the daemon that posted the first acknowledgements began the line. */
const EARLIER_ACKNOWLEDGEMENT_LINE = '<!-- pr-comment-daemon: plan approval ';
/**
 * The hidden line an acknowledgement on GitHub ends with: how it is found again, so it is
 * never posted twice, and how it is told from a plan or an answer.
 */
export const acknowledgementLine = (approval: string): string => `${ACKNOWLEDGEMENT_LINE}${approval} -->`;
/** Whether a post holds an approval's hidden line, as it is written now or as the earlier daemon wrote it. */
export const holdsAcknowledgementLine = (input: { readonly text: string; readonly line: string }): boolean =>
  input.text.includes(input.line) || input.text.includes(input.line.replace(ACKNOWLEDGEMENT_LINE, EARLIER_ACKNOWLEDGEMENT_LINE));
export const isAcknowledgement = (text: string): boolean =>
  text.includes(ACKNOWLEDGEMENT_LINE) || text.includes(EARLIER_ACKNOWLEDGEMENT_LINE) || afterOpening(text).startsWith(ACKNOWLEDGEMENT);

/** Whether an agent wrote a post: one that starts with 🤖:, or is exactly another automation's "...". */
export const isAgents = (text: string): boolean => text.trimStart().startsWith(AGENT_PREFIX) || text.trim() === SEEN_ELSEWHERE;

/** The link an agent's post opens with, to what it answers, where it opens with one: on a place that doesn't thread replies. */
export const openingOf = (text: string): string | null => {
  const words = text.trimStart().slice(AGENT_PREFIX.length).trimStart();
  return text.trimStart().startsWith(AGENT_PREFIX) && words.startsWith('https://') ? /^\S+/.exec(words)![0] : null;
};

/** An agent's words, without the 🤖: and, where it opens with one, the link to what it answers. */
export const afterOpening = (text: string): string => {
  const words = text.trimStart().slice(AGENT_PREFIX.length).trimStart();
  return text.trimStart().startsWith(AGENT_PREFIX) ? (openingOf(text) !== null ? words.replace(/^\S+\s*/, '') : words) : '';
};

/** Whether a post is this watch's 👀 reply: one only it posts, and deletes. */
export const isEyes = (text: string): boolean => afterOpening(text).trim() === EYES;

export const DELAY_NOTICE = 'I’m still waiting for a reply after three reminders. I’ll keep asking until I get one.';
/** What code replies, after the opening, to a person's comment in a discussion already settled; no agent sees the comment. */
export const SETTLED_REPLY = 'This thread is already settled. Start a new comment thread for anything new.';

/** What code posts, after the opening, in a discussion a person signalled is finished, before its source settles it. */
export const RESOLVING = 'Marked as done. Resolving conversation…';

/** What a source needs before it can settle a discussion, and how a person gives it: both in words that finish a sentence. */
export interface MissingPermission {
  /** After "I need": `the Manage Threads permission in this channel`. */
  readonly permission: string;
  /** After "To grant it,": `open the channel's settings, …`. */
  readonly grant: string;
}

const LEFT_OPEN = 'I can’t resolve this conversation, so I left it open.';
/** What code posts, after the opening, where a source lacks a permission to settle a discussion. Plain words: a Doc shows no Markdown. */
export const missingPermissionNotice = ({ permission, grant, tag }: MissingPermission & { readonly tag: string }): string =>
  `${LEFT_OPEN} I need ${permission}. To grant it, ${grant}. Then reply “${tag} COMPLETE” here.`;

/** Whether a post is one of the watch's own about settling its discussion. */
export const isSettlementNotice = (text: string): boolean => {
  const words = afterOpening(text).trim();
  return words === RESOLVING || words.startsWith(LEFT_OPEN);
};

/** A separated timing footer is metadata. An approval still addresses the plan directly above it. */
export const TIMING_RECEIPT = `${AGENT_PREFIX} ⏱️\n`;

/** No receipt, delay notice or notice about settling answers a question or changes which plan a verdict addresses. */
export const isReceipt = (text: string): boolean => isEyes(text) || text.startsWith(TIMING_RECEIPT) || text.trim() === SEEN_ELSEWHERE ||
  afterOpening(text).trim() === DELAY_NOTICE || isSettlementNotice(text);

/**
 * Whether a post is a plan. A plan is its own reply, starting **Plan**; a line starting so further down counts too, since an
 * approval of a plan put after an answer must still reach the agent.
 */
export const isPlan = (text: string): boolean => isAgents(text) && !isAcknowledgement(text) && afterOpening(text).split('\n').some((line) => line.startsWith(PLAN));

/** Whether a post is the agent's **Done**: its words, after any opening, start with "- Done in". */
export const isDone = (text: string): boolean => isAgents(text) && afterOpening(text).startsWith(DONE);

/** "Done in", its link (Markdown or bare) and the full stop, colon or comma that ends it, at the start of a bullet's words. */
const DONE_OPENING = new RegExp(`^${DONE_WORDS}(?:\\[[^\\]]*\\]\\([^)\\s]+\\)|<?https?:\\/\\/\\S+?>?)[.:,](?:\\s+|$)`, 'u');

/** The words a Done bullet adds after "Done in <link>.", which must be a complete sentence; none for a bullet that doesn't open so. Pure. */
export const afterDoneLink = (bullet: string): Option.Option<string> => {
  const opening = DONE_OPENING.exec(bullet);
  return opening === null ? Option.none() : Option.some(bullet.slice(opening[0].length).trim());
};

const escaped = (s: string) => s.replace(/[.*+?^$()|[\]\\{}]/g, '\\$&');

/** The commands a person can give the watch on any platform: approve the pending plan, or settle the discussion after the agent's **Done**. */
export type Command = 'APPROVED' | 'COMPLETE';

/**
 * The command a post starts with, in its own words: the agent's tag in any case, with or without its @, then APPROVED or
 * COMPLETE in capitals, as a word of its own. None for any other post, an agent's included.
 */
export const commandOf = (input: { readonly text: string; readonly tag: string }): Command | null => {
  if (isAgents(input.text)) return null;
  const match = /^\s*@?(\S+?)[\s,:]+(APPROVED|COMPLETE)(?![\p{L}\p{N}_])/u.exec(ownWords(input.text));
  return match !== null && match[1]!.toLowerCase() === input.tag.toLowerCase() ? match[2] as Command : null;
};

/**
 * A comment's own words as Markdown shows them: no quoted line, no code (fenced, indented, in backticks, in `<code>` or
 * `<pre>`), no HTML comment. What is cut leaves a space, so the words around it stay apart.
 */
export const ownWords = (text: string): string => {
  const kept: string[] = [];
  let fence: string | null = null;
  let previous = '';
  let inCode = false;
  for (const line of text.replace(/\r\n?/g, '\n').replace(/<!--[\s\S]*?(?:-->|$)/g, ' ').replace(/<(pre|code)\b[^>]*>[\s\S]*?(?:<\/\1>|$)/gi, ' ').split('\n')) {
    const mark = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
    if (fence !== null) {
      if (mark !== null && mark[1]!.startsWith(fence) && mark[2]!.trim() === '') fence = null;
      kept.push('');
      continue;
    }
    // A backtick fence's first line holds no other backtick: with one it is a code span in a sentence.
    if (mark !== null && !(mark[1]!.startsWith('`') && mark[2]!.includes('`'))) {
      fence = mark[1]!;
      kept.push('');
      continue;
    }
    const quoted = /^ {0,3}>/.test(line);
    // Four spaces start a code block after a blank line, never in a list, where they go on with an item.
    const indented: boolean = /^(?: {4}|\t)/.test(line) && line.trim() !== '' && (inCode || (previous.trim() === '' && !lastWordsAreAList(kept)));
    inCode = indented || (inCode && line.trim() === '');
    previous = line;
    kept.push(quoted || indented ? '' : line);
  }
  // A code span ends at as many backticks as it starts with, in the same paragraph.
  return kept.join('\n').split(/\n[ \t]*\n/).map((paragraph) => paragraph.replace(/(?<!`)(`+)(?!`)([\s\S]*?[^`])\1(?!`)/g, ' ')).join('\n\n');
};

const lastWordsAreAList = (lines: ReadonlyArray<string>): boolean => {
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const line = lines[i]!;
    if (line.trim() === '') continue;
    if (/^ {0,3}(?:[-*+]|\d{1,9}[.)])\s/.test(line)) return true;
    // A line of an item's own text: the item is further up.
    if (!/^(?: {2,}|\t)/.test(line)) return false;
  }
  return false;
};

/** Whether text tags the agent: the whole name after an @ that starts a word, in any case, in its own words. */
export const isTagged = (input: { readonly text: string; readonly tag: string }): boolean =>
  new RegExp(`(?<![\\p{L}\\p{N}/@]|[\\p{L}\\p{N}]_)@${escaped(input.tag)}(?![\\p{L}\\p{N}]|[-_./@][\\p{L}\\p{N}])`, 'iu').test(ownWords(input.text));

/**
 * Whether text is for the agent by its words: it tags the agent, or starts with a command, whose tag needs no @. A place where
 * the agent has a bot of its own also counts that place's mention of the bot, which only its source can read.
 */
export const isForTheAgent = (input: { readonly text: string; readonly tag: string }): boolean =>
  isTagged(input) || commandOf(input) !== null;

/** What follows the agent's tag in a comment that gives feedback explicitly: capitals, a colon, then the feedback. */
export const FEEDBACK_MARKER = 'FEEDBACK:';

/**
 * The feedback a comment gives explicitly, or none. Its words, past any quoted or blank line they open with, start with the
 * agent's tag in any case (a source shows the bot's own mention as the tag first), exactly one space, `FEEDBACK:` in
 * capitals, exactly one space and the feedback. A bare `FEEDBACK: ` never counts, nor does any other spacing or case of
 * `FEEDBACK:`. Pure.
 */
export const explicitFeedbackOf = (input: { readonly text: string; readonly tag: string }): Option.Option<string> => {
  const lines = input.text.replace(/\r\n?/g, '\n').split('\n');
  const opening = lines.findIndex((line) => line.trim() !== '' && !/^ {0,3}>/.test(line));
  const words = opening === -1 ? '' : lines.slice(opening).join('\n').trimStart();
  const marked = new RegExp(`^@([\\p{L}\\p{N}_-]+) ${FEEDBACK_MARKER} (\\S[\\s\\S]*)$`, 'u').exec(words);
  return marked !== null && marked[1]!.toLowerCase() === input.tag.toLowerCase() ? Option.some(marked[2]!.trimEnd()) : Option.none();
};

/** Whether a post is for the agent by its words (`isForTheAgent`). An agent's post never is. */
export const isOrder = (input: { readonly text: string; readonly tag: string }): boolean =>
  !isAgents(input.text) && isForTheAgent(input);

/** Text with the agent's name in place of its tag, however the @ is written: what is posted, and what is delivered. */
export const withoutTag = (input: { readonly text: string; readonly tag: string }): string =>
  input.text.replace(new RegExp(`(?:@|&#0*64;|&#x0*40;|&commat;)+(?=${escaped(input.tag)})`, 'gi'), '');

/** An agent's words without the 🤖: they may already start with, however often. */
export const withoutAgentPrefix = (text: string): string => text.trim().replace(new RegExp(`^(?:${AGENT_PREFIX}\\s*)+`, 'u'), '');

/** An agent's words as they are posted: 🤖:, the link to what they answer where the place doesn't thread replies, the words. */
export const asAgents = (input: { readonly text: string; readonly opening: string | null; readonly tag: string }): string => {
  const words = withoutAgentPrefix(input.text);
  return withoutTag({ text: [AGENT_PREFIX, ...(input.opening === null || words.startsWith(input.opening) ? [] : [input.opening]), words].join(' '), tag: input.tag });
};

/** What an acknowledgement says: its words, and where the place can hide one, the line it is known by. */
export const acknowledgementText = (input: {
  readonly event: { readonly opening: string | null; readonly acknowledgementLine: string | null }; readonly text: string; readonly tag: string;
}): string =>
  [asAgents({ text: input.text, opening: input.event.opening, tag: input.tag }), ...(input.event.acknowledgementLine === null ? [] : [input.event.acknowledgementLine])].join('\n\n');

export const SENTENCES_PER_BULLET = 2;

/** A line that starts a bullet: `-`, `*` or `+`, or a number and a dot or bracket. */
const BULLET = /^\s*(?:[-*+]|\d+[.)])(?:\s+|$)/;

/** A part of a reply as a reader takes it in: a bullet with the lines that continue it, or a paragraph outside any bullet. */
export interface ReplyPart {
  readonly text: string;
  readonly bullet: boolean;
  readonly hasNestedBullets: boolean;
}

/** A nested bullet starts a new part. Only an indented continuation belongs to the preceding bullet. */
export const partsOf = (text: string): ReadonlyArray<ReplyPart> => {
  const parts: Array<{ readonly lines: string[]; readonly bullet: boolean; readonly indent: number }> = [];
  let current: typeof parts[number] | null = null;
  for (const line of text.split(/\r\n?|\n/)) {
    if (BULLET.test(line)) parts.push((current = { lines: [line.replace(BULLET, '')], bullet: true, indent: line.length - line.trimStart().length }));
    else if (line.trim() === '') current = null;
    else if (line.trimStart().startsWith(PLAN)) {
      parts.push({ lines: [line.trim()], bullet: false, indent: 0 });
      current = null;
    } else if (current !== null && (!current.bullet || /^\s/.test(line))) current.lines.push(line.trim());
    else parts.push((current = { lines: [line.trim()], bullet: false, indent: 0 }));
  }
  return parts.map((part, i) => {
    const next = parts[i + 1];
    const hasNestedBullets = part.bullet && next !== undefined && next.bullet && next.indent > part.indent && next.lines.some(Boolean);
    return { text: part.lines.join(' ').trim(), bullet: part.bullet, hasNestedBullets };
  });
};

/** The bullets of a text, each with the lines that continue it, up to a blank line or the next bullet. Pure. */
export const bulletsOf = (text: string): ReadonlyArray<string> => partsOf(text).filter((part) => part.bullet).map((part) => part.text);

/** Sentences in a bullet: the full stops, question and exclamation marks that end one, outside links and code. Pure. */
export const sentencesIn = (bullet: string): number => {
  const prose = bullet
    .replace(/`[^`]*`/g, 'code')
    .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
    // A full stop right after a link ends its sentence; it is no part of the link.
    .replace(/<?https?:\/\/\S+?>?(?=[.!?]*(?:[\s)]|$))/g, 'link');
  // Count the last sentence even when it has no final punctuation.
  return prose.trim().split(/[.!?]+["'”’)*_~\]]*\s+/u).length;
};

/** Why a reply is not one the protocol lets an agent post; none where it is. */
export const replyRefusal = (text: string): string | null => {
  const words = withoutAgentPrefix(text);
  if (words === '') return 'it is empty';
  const parts = partsOf(words);
  const body = parts[0]?.text === PLAN && !parts[0].bullet ? parts.slice(1) : parts;
  if (body.some((part) => !part.bullet && part.text.startsWith(PLAN))) return `post a plan separately, with ${PLAN} alone on the first line and bullets below it`;
  if (body.length === 0 || body.some((part) => !part.bullet || part.text === '')) return 'write the reply as one or more nonempty bullets, starting each with "- "';
  for (const { text: bullet } of body) {
    const count = sentencesIn(bullet);
    if (count > SENTENCES_PER_BULLET) return `a bullet holds at most ${SENTENCES_PER_BULLET} sentences. This one holds ${count}: "${bullet.slice(0, 80)}${bullet.length > 80 ? '…' : ''}"`;
  }
  return null;
};

/** What the last line of an agent's words starts with where it names the model writing them, which the footer shows. */
export const MODEL_LINE = 'Model: ';

/**
 * An agent's words without their last line where it names the model writing them, and that model exactly as written. None
 * where no such line ends them, or where it names no model: one word, at most 100 characters, with a letter and a digit
 * and no angle bracket, so a blank, "unknown" or "<model id>" is none. Pure.
 */
export const withStatedModel = (text: string): { readonly words: string; readonly maybeModel: Option.Option<string> } => {
  const lines = text.trimEnd().split(/\r?\n/);
  const last = lines.at(-1)!;
  if (!last.trimStart().startsWith(MODEL_LINE.trimEnd())) return { words: text, maybeModel: Option.none() };
  const model = last.trimStart().slice(MODEL_LINE.trimEnd().length).trim();
  const named = model.length <= 100 && /^[^\s<>]+$/u.test(model) && /\p{L}/u.test(model) && /\p{N}/u.test(model);
  return { words: lines.slice(0, -1).join('\n').trimEnd(), maybeModel: named ? Option.some(model) : Option.none() };
};

/** Two posts' words as a service may have given them back: formatting marks and spacing apart. */
export const sameWords = (a: string, b: string): boolean => {
  const plain = (t: string) => t.normalize('NFC').replace(/[\s*_~`​️]+/gu, '');
  return plain(a) === plain(b);
};
