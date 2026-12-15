import { afterOpening } from '../../protocol';

/** The author, not a guess about the topic of a message, identifies what a 👍 would approve. */
export const proposalPrefix = (url: string) => `- For [this plan](${url}), `;
export const proposalBody = (words: string) => afterOpening(words).replace(/^\*\*Plan\*\*\r?\n/, '');
