/**
 * CONVERSATIONS THIS WATCH SETTLES WITHOUT CLOSING THEM: a Slack thread the bot was called into midway, an ordinary
 * comment in a pull request's own conversation, a Confluence page's footer discussion. Their sources take a settle signal like
 * any other and change nothing where it was given: the watch records the discussion settled, and the conversation stays open
 * for replies.
 */
import type { Effect } from 'effect';
import { defaultNoticePlace, type IConversationSettlement, type Settled, type SourceFailure } from './interface';

export const KEPT_OPEN = 'marked settled; the conversation stays open';

export const keptOpen: IConversationSettlement = {
  *settle(): Effect.fn.Return<Settled, SourceFailure> {
    return { settled: KEPT_OPEN };
  },
  noticePlace: defaultNoticePlace,
};
