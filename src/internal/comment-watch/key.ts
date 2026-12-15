import { createHash } from 'node:crypto';

/** The key of something found or made: safe to compare in any case (the platform matches a task's item so, and Google's ids are case-sensitive). Pure. */
export const keyOf = (input: { readonly of: string; readonly id: string }): string =>
  createHash('sha256').update(`${input.of}\n${input.id}`).digest('hex').slice(0, 24);

/** The stored draft ID commits to the exact words posted for this event. */
export const replyId = (key: string, text: string) => keyOf({ of: key, id: `reply\n${text}` });
