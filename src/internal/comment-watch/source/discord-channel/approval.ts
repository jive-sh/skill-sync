import { afterOpening } from '../../protocol';

/** The author, not a guess about the topic of a message, identifies what a 👍 would approve. */
export const proposalPrefix = (url: string) => `- For [this plan](${url}), `;
export const proposalBody = (words: string) => afterOpening(words).replace(/^\*\*Plan\*\*\r?\n/, '');
/** Whether an agent's words are an example, correction or addendum to the plan at `plan`: they open with its prefix, under any **Plan** line. */
export const updatesPlan = (input: { readonly words: string; readonly plan: string }): boolean => proposalBody(input.words).startsWith(proposalPrefix(input.plan));
