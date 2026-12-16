/**
 * CONVERSATIONS WITH NO TITLE THIS WATCH CAN CHANGE: a Google Doc's comment threads, a pull request's, a Slack thread, a
 * Confluence page's. Their sources take a suggested title like any other, read nothing for it and change nothing.
 */
import { Option, type Effect } from 'effect';
import type { IConversationTitles, SourceFailure, TitleApplied, TitleContext } from './interface';

export const untitled: IConversationTitles = {
  *titleContext(): Effect.fn.Return<Option.Option<TitleContext>, SourceFailure> {
    return Option.none();
  },
  *applyTitle(): Effect.fn.Return<TitleApplied, SourceFailure> {
    return { declined: 'its conversations have no title this watch changes' };
  },
};
