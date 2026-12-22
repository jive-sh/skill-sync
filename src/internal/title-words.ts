/** The words of a conversation's title, and how many one may have. Pure. */
export const MAX_TITLE_WORDS = 3;
export const titleTokens = (value: string) => value.trim().match(/\S+/gu) ?? [];
