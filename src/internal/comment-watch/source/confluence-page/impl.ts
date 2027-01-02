/**
 * THE WATCHED PAGES OF ONE CONFLUENCE SITE AS A SOURCE OF COMMENTS: each page's inline and footer threads, drafts included, read
 * and answered as the person signed in to the site in their own Chrome (`chrome-tab.ts`). 👀 is a reaction, as on GitHub.
 *
 * Whose post is whose: the person and the agents post from one account. A post that tags the agent is for it, whoever wrote
 * it; one starting with 🤖 is an agent's, never an order: `🤖:` as this watch writes it, or `🤖 ` as
 * `@ozyman42/confluence-review-loop` does, which answers `@clanker` from the same account.
 */
import { Array as EffectArray, Effect, Option, Result, Schema } from 'effect';
import { created, ordinaryRequest, type Pickup } from '../../notice';
import { positioned, unavailableImages, type ImageProvider, type UploadedImage } from '../../images';
import { keyOf } from '../../key';
import { AGENT_PREFIX, isAgents, isForTheAgent } from '../../protocol';
import { settleSignals } from '../../settlement';
import { approvals, newestPlan, readConversation, VERDICT_KIND, type Reaction, type Reading, type Said } from '../../verdicts';
import type { WatchStoreError } from '../../store/interface';
import type { NamedPlace } from '../../watching';
import { defaultAcceptsReminder, defaultAwaitsListing, feedbackFields, NO_NEW_SINCE_OPTIONS, noClearReceived, Refused, SOURCE_DEFAULTS, THREAD_POST_DEFAULTS, type ICommentSource, type Listed, type Listing, type NewSinceOptions, type NoticePlace, type Removed, type SettleSignal, type Settled, type Shown, type SourceEvent, type SourceFailure, type ThreadPost, type ThreadSnapshot } from '../interface';
import { missingWhereForbidden } from '../forbidden';
import { KEPT_OPEN, keptOpen } from '../kept-open';
import { untitled } from '../untitled';
import { ConfluenceApi, SERVICE } from './api';
import { Comment, CommentList, isDraft, PageMeta, pageWebLink, threadOf, type PagePost, type PageThread } from './page';
import type { ISiteSession } from './session';
import { pageLink, type ConfluencePageSettings } from './settings';
import { attachmentImage, textToAdf, textToStorage } from './storage-text';

/** 👀 as Confluence names an emoji: its code point in hex. */
const EYES_EMOJI = '1f440';
/** An emoji as Confluence names a standard one, its code points in hex joined by hyphens, as the emoji itself; a custom one's id as it is. Pure. */
const emojiOf = (emojiId: string): string =>
  /^[0-9a-f]{1,6}(?:-[0-9a-f]{1,6})*$/i.test(emojiId) ? String.fromCodePoint(...emojiId.split('-').map((hex) => Number.parseInt(hex, 16)).filter((c) => c <= 0x10ffff)) : emojiId;
/** The most a v2 listing gives at once. */
const LIMIT = 250;
/** Reactions asked for in one GraphQL query. */
const REACTIONS_A_QUERY = 50;
const NOT_THERE = "the page is not there, or this account can't see it";
const noneString = Option.getOrNull(Option.none<string>());
const nonePulls: NamedPlace['entries'][number]['pulls'] = Option.getOrNull(Option.none<never>());
const EMPTY_REACTIONS: ReadonlyArray<Reaction> = [];
const EMPTY_SUMMARY: ReadonlyArray<{ readonly emojiId: string; readonly reacted: boolean }> = [];
const mapGet = <K, V>(map: ReadonlyMap<K, V>, key: K): Option.Option<V> => Option.fromUndefinedOr(map.get(key));
const recordGet = <V>(record: Readonly<Record<string, V>>, key: string): Option.Option<V> => Option.fromUndefinedOr(record[key]);

const CurrentUser = Schema.Struct({ accountId: Schema.String, displayName: Schema.optionalKey(Schema.String) });
const User = Schema.Struct({ displayName: Schema.optionalKey(Schema.String) });
const TenantInfo = Schema.Struct({ cloudId: Schema.String });
const Created = Schema.Struct({ id: Schema.String, _links: Schema.optionalKey(Schema.Struct({ webui: Schema.optionalKey(Schema.String) })) });
const Reactions = Schema.Record(Schema.String, Schema.NullOr(Schema.Struct({
  reactionsSummaryForEmoji: Schema.Array(Schema.Struct({ emojiId: Schema.String, reacted: Schema.Boolean })),
})));
const Reacted = Schema.Record(Schema.String, Schema.NullOr(Schema.Struct({ emojiId: Schema.String })));
const Made = (field: string) => Schema.Struct({ [field]: Schema.NullOr(Schema.Struct({ id: Schema.String })) });

const Cursor = Schema.fromJsonString(Schema.Struct({
  /** The pages already read once: what is on any other was there before. */
  pages: Schema.Array(Schema.String),
}));
const Ref = Schema.fromJsonString(Schema.Struct({ page: Schema.String, root: Schema.String, location: Schema.Literals(['inline', 'footer']) }));

/** A thread's own id, as its events and settle signals name its conversation. */
const conversationOf = (input: { readonly page: string; readonly thread: PageThread }): string => `${input.page}/${input.thread.location}/${input.thread.root}`;

/** Whether an agent wrote a post: one starting with 🤖, with this watch's colon or without it. */
const isAgentsHere = (text: string): boolean => isAgents(text) || text.trimStart().startsWith('🤖');

/** What a reading is on its page: the post it is, or for a reaction, the plan and its verdict, the same however often it is given again. */
const eventOf = (reading: Reading<PagePost>): string => (reading.kind === 'reaction verdict' ? `${reading.plan.id}/${reading.verdict}` : reading.post.id);

interface ReadPage { readonly page: string; readonly meta: PageMeta; readonly threads: ReadonlyArray<PageThread> }
interface LastRead { readonly me: string; readonly pages: ReadonlyArray<ReadPage> }
interface FoundThread { readonly ref: (typeof Ref)['Type']; readonly meta: PageMeta; readonly thread: PageThread }

export class ConfluencePageSource implements ICommentSource {
  readonly id: string;
  readonly settings: ReadonlyArray<NamedPlace>;
  readonly replyFormat = 'plain';
  readonly maxPostBytes = Option.none<number>();
  readonly titleContext = untitled.titleContext;
  readonly applyTitle = untitled.applyTitle;
  readonly acceptsReminder = defaultAcceptsReminder;
  readonly awaitsListing = defaultAwaitsListing;
  readonly authorize = SOURCE_DEFAULTS.authorize;
  readonly clearReceived = noClearReceived;
  readonly removeDeletedImage = SOURCE_DEFAULTS.removeDeletedImage;
  readonly prepareReply = SOURCE_DEFAULTS.prepareReply;
  readonly images = Option.some((event: Pick<SourceEvent, 'key' | 'ref'>) => this.resolveImages(event));
  private readonly api: ConfluenceApi;
  /** What the last listing read, and as whom. */
  private maybeLast = Option.none<LastRead>();
  private maybeCloudId = Option.none<string>();
  /** Names by account id, as Confluence gave them: they are read once. */
  private readonly names = new Map<string, string>();

  constructor(private readonly set: ConfluencePageSettings & { readonly tag: string }, deps: { readonly session: ISiteSession }) {
    this.id = `confluence:${set.site}`;
    this.api = new ConfluenceApi({ session: deps.session, site: set.site });
    this.settings = [this.place(set.pages.map((page) => ({ id: page, name: noneString, link: pageLink({ site: set.site, page }), missing: noneString, pulls: nonePulls, coveredBy: noneString })))];
  }

  *newSince(cursor: Option.Option<string>, options: NewSinceOptions = NO_NEW_SINCE_OPTIONS): Effect.fn.Return<Listing, SourceFailure | WatchStoreError> {
    const maybePickup = options.pickup;
    const was = Option.isNone(cursor) ? { pages: [] } : yield* Effect.orDie(Schema.decodeUnknownEffect(Cursor)(cursor.value));
    const me = yield* this.me();
    const read: ReadPage[] = [];
    const entries: Array<NamedPlace['entries'][number]> = [];
    for (const page of this.set.pages) {
      if (Option.isSome(maybePickup) && (maybePickup.value.notice.tenant !== this.set.site || maybePickup.value.notice.resource !== page || !was.pages.includes(page))) continue;
      const meta = yield* this.pageMeta(page);
      if (Option.isNone(meta)) {
        entries.push({ id: page, name: noneString, link: pageLink({ site: this.set.site, page }), missing: NOT_THERE, pulls: nonePulls, coveredBy: noneString });
        continue;
      }
      read.push({
        page,
        meta: meta.value,
        threads: Option.isSome(maybePickup)
          ? yield* this.changedThread({ page, meta: meta.value, me, pickup: maybePickup.value })
          : yield* this.threads({ page, meta: meta.value }),
      });
      entries.push({ id: page, name: meta.value.title, link: pageWebLink({ site: this.set.site, page: meta.value }), missing: noneString, pulls: nonePulls, coveredBy: noneString });
    }

    const events: Listed[] = [];
    const settles: SettleSignal[] = [];
    const snapshots: ThreadSnapshot[] = [];
    for (const { page, meta, threads } of read) {
      // Only the newest plan's reactions can decide anything (`verdicts.ts`).
      const plans = threads
        .filter((t) => !t.resolved)
        .flatMap((thread) => Option.toArray(Option.map(Option.fromUndefinedOr(newestPlan(this.said({ posts: thread.posts, me }))), (plan) => plan.id)));
      const reactions = plans.length === 0 ? new Map<string, ReadonlyArray<Reaction>>() : yield* this.verdictReactionsOn({ page, posts: plans });
      for (const thread of threads) {
        const conversation = conversationOf({ page, thread });
        const common = {
          title: meta.title,
          where: Option.getOrNull(thread.maybeWhere),
          ref: JSON.stringify({ page, root: thread.root, location: thread.location } satisfies (typeof Ref)['Type']),
          target: { kind: 'project' as const },
          opening: noneString,
          acknowledgementLine: noneString,
        };
        const said = this.said({ posts: thread.posts, me }).map((s) => ({
          ...s,
          reactions: Option.getOrElse(mapGet(reactions, s.post.id), () => EMPTY_REACTIONS),
        }));
        const readings = readConversation({ posts: said, tag: this.set.tag });
        const approved = new Map(approvals(readings).map((r) => [r.plan, this.eventKey({ page, reading: r })] as const));
        snapshots.push({
          discussion: conversation, conversation, ref: common.ref,
          // Nothing resolves a footer discussion, and this watch resolves no inline comment of a draft (`settle`).
          closed: thread.resolved || thread.location === 'footer' || isDraft(meta),
          posts: thread.posts.map((post) => {
            const maybeApprovalKey = mapGet(approved, post);
            const shown = this.threadPost({ post, me });
            // An answer of `@ozyman42/confluence-review-loop` has no colon after its 🤖.
            return {
              ...shown,
              ...(isAgentsHere(post.text) && !isAgents(post.text) ? { text: post.text.replace('🤖', AGENT_PREFIX) } : {}),
              approvalKey: maybeApprovalKey,
            };
          }),
        });
        // A thread is one discussion. Reactions are no fact here until the reaction query is shown to give how many people
        // left each: it says only whether this account did. Resolving an inline comment in the editor settles it.
        const maybeFirstSaid = EffectArray.head(said);
        if (Option.isSome(maybeFirstSaid)) {
          settles.push(...settleSignals({
            facts: { posts: said, tag: this.set.tag, original: maybeFirstSaid.value.post, checks: Option.none(), resolved: thread.resolved },
            source: this.id, discussion: conversation, conversation, ref: common.ref, target: common.target, url: maybeFirstSaid.value.post.link, idOf: (post) => post.id,
          }));
        }
        // Nothing in a thread someone resolved is taken as a request.
        if (thread.resolved) continue;
        for (const reading of readings) {
          if (reading.kind === 'reaction verdict') {
            const { plan } = reading;
            const id = eventOf(reading);
            events.push({ before: !was.pages.includes(page), conversation, reopens: false, event: {
              ...common, key: this.eventKey({ page, reading }), post: id, kind: VERDICT_KIND[reading.verdict], text: plan.text, url: plan.link,
              conversation: yield* this.conversation({ posts: thread.posts.slice(0, thread.posts.indexOf(plan) + 1), me }),
            } });
            continue;
          }
          const { post } = reading;
          const text = reading.kind === 'reply verdict' ? reading.plan.text : post.text;
          events.push({ before: !was.pages.includes(page), conversation, reopens: false, event: {
            ...common, key: this.eventKey({ page, reading }), post: post.id, kind: reading.kind === 'reply verdict' ? VERDICT_KIND[reading.verdict] : 'comment',
            text, url: post.link, conversation: yield* this.conversation({ posts: thread.posts.slice(0, thread.posts.indexOf(post) + 1), me }),
            ...(reading.kind === 'comment' ? feedbackFields({ words: post.text, tag: this.set.tag, pendingPlan: Option.map(reading.pendingPlan, (pending) => pending.text) }) : {}),
          } });
        }
      }
    }
    this.maybeLast = Option.some({ me, pages: read });
    const threads = read.reduce((n, p) => n + p.threads.length, 0);
    const missing = entries.filter((e) => Option.isSome(Option.fromNullOr(e.missing))).map((e) => e.id);
    return {
      events,
      settles,
      threads: snapshots,
      // A page that could not be read was not read: what is on it when it can be is from before.
      cursor: Option.isSome(maybePickup) ? Option.getOrThrow(cursor) : JSON.stringify({ pages: this.set.pages.filter((page) => !missing.includes(page) || was.pages.includes(page)) } satisfies (typeof Cursor)['Type']),
      watched: [this.place(entries)],
      notes: [
        `${read.length} page${read.length === 1 ? '' : 's'} read, ${threads} thread${threads === 1 ? '' : 's'}`,
        ...(missing.length === 0 ? [] : [`no page ${missing.join(', ')}`]),
      ],
    };
  }

  /**
   * Shows 👀, the session account's reaction, on each queued comment until a reply to it is recorded, and takes it off once one
   * is. A 👀 on a comment never queued here is left alone: another automation on the account may have put it there.
   */
  *showReceived({ desired, requested }: Parameters<ICommentSource['showReceived']>[0]): Effect.fn.Return<Shown, WatchStoreError> {
    if (Option.isNone(this.maybeLast)) return { changed: 0, failed: [] };
    const { me, pages } = this.maybeLast.value;
    const failed: string[] = [];
    let changed = 0;
    for (const { page, threads } of pages) {
      const looked: Array<{ readonly post: PagePost; readonly key: string; readonly wanted: boolean }> = [];
      for (const reading of threads.filter((t) => !t.resolved).flatMap((thread) => readConversation({ posts: this.said({ posts: thread.posts, me }), tag: this.set.tag }))) {
        if (reading.kind !== 'comment') continue;
        const { post } = reading;
        const key = this.eventKey({ page, reading });
        const state = yield* desired(key);
        if (state !== 'ignore') looked.push({ post, key, wanted: state === 'show' });
      }
      if (looked.length === 0) continue;
      const shown = yield* Effect.result(Effect.gen(() => this.eyesOn({ page, posts: looked.map((l) => l.post.id) })));
      if (Result.isFailure(shown)) {
        failed.push(`👀 could not be read: ${shown.failure.reason}`);
        continue;
      }
      for (const { post, key, wanted } of looked) {
        if (wanted === shown.success.has(post.id)) continue;
        const maybeConfirm = wanted ? Option.some(requested()) : Option.none();
        const done = yield* Effect.result(Effect.gen(() => this.react({ page, comment: post.id, reacted: wanted })));
        if (Result.isFailure(done)) failed.push(`👀 could not be ${wanted ? 'added' : 'taken off'}: ${done.failure.reason}`);
        else {
          changed += 1;
          if (Option.isSome(maybeConfirm)) yield* maybeConfirm.value(key, created(Option.getOrUndefined(post.maybeCreatedAt)));
        }
      }
    }
    return { changed, failed };
  }

  *thread(event: Pick<SourceEvent, 'key' | 'ref'>): Effect.fn.Return<ReadonlyArray<ThreadPost>, SourceFailure> {
    const { thread } = yield* this.threadOf(event);
    const me = yield* this.me();
    return thread.posts.map((post) => this.threadPost({ post, me }));
  }

  private threadPost({ post, me }: { readonly post: PagePost; readonly me: string }): ThreadPost {
    const mine = post.authorId === me;
    return {
      ...THREAD_POST_DEFAULTS,
      post: post.id,
      files: Option.match(post.maybeFiles, {
        onNone: () => [],
        onSome: (files) => files.map((file) => ({ remote: file.remote, alt: file.alt, after: Option.some(file.after) })),
      }),
      author: mine ? 'this account' : Option.getOrElse(mapGet(this.names, post.authorId), () => 'someone'),
      text: post.text,
      url: post.link,
      mine,
    };
  }

  /** The key of the event a reading of a page's comments is. */
  private eventKey({ page, reading }: { readonly page: string; readonly reading: Reading<PagePost> }): string {
    return keyOf({ of: this.id, id: `${page}/${eventOf(reading)}` });
  }

  /** Confluence posts nothing of its own when a comment is answered. */
  *removeNotices(): Effect.fn.Return<Removed, SourceFailure> {
    return { removed: 0, failed: [] };
  }

  /**
   * Resolves an inline comment a COMPLETE was given in, through REST v2's update of it. A footer discussion has nothing to
   * resolve, so it is only marked settled, and so is a draft's inline comment, which the watch writes on through the editor's
   * GraphQL alone. Read again first: one resolved or gone already is left as it is.
   */
  *settle(signal: SettleSignal): Effect.fn.Return<Settled, SourceFailure> {
    const maybeFound = yield* this.findThread(signal);
    if (Option.isNone(maybeFound)) return { settled: 'the comment is gone already' };
    const { ref, meta, thread } = maybeFound.value;
    if (thread.resolved) return { settled: 'the inline comment was resolved already' };
    if (ref.location === 'footer') return yield* keptOpen.settle(signal);
    if (isDraft(meta)) return { settled: `${KEPT_OPEN}: the page is an unpublished draft, whose inline comments this watch does not resolve` };
    const maybeMissing = yield* missingWhereForbidden(() => this.api.send({
      method: 'PUT', path: `/wiki/api/v2/inline-comments/${encodeURIComponent(ref.root)}`,
      maybeBody: Option.some({ version: { number: thread.rootVersion + 1 }, resolved: true }),
    }, Created), {
      permission: 'permission to comment on content in this space for the account posting this',
      grant: 'have a space admin open the space’s settings, select Users and give that account a role that can comment on content',
    });
    return Option.isSome(maybeMissing) ? { missing: maybeMissing.value } : { settled: 'resolved the inline comment' };
  }

  /** The comment's own thread, but where it is resolved, since a reply would add to a closed one, or gone. */
  *noticePlace(signal: SettleSignal): Effect.fn.Return<Option.Option<NoticePlace>, SourceFailure> {
    return Option.flatMap(yield* this.findThread(signal), ({ thread }) => (thread.resolved ? Option.none() : Option.some({ ref: signal.ref, opening: Option.none() })));
  }

  private *resolveImages(event: Pick<SourceEvent, 'key' | 'ref'>): Effect.fn.Return<ImageProvider, SourceFailure> {
    const { ref, meta, thread } = yield* this.threadOf(event);
    if (meta.status !== 'current' || thread.resolved) return yield* Effect.fail(unavailableImages('Confluence needs an open comment on a published page for attachments.'));
    const api = this.api;
    const viewer = yield* this.me();
    const list = function* (name: string) {
      const result = yield* api.get('/wiki/api/v2/pages/' + encodeURIComponent(ref.page) + '/attachments?filename=' + encodeURIComponent(name),
        Schema.Struct({ results: Schema.Array(Schema.Struct({ title: Schema.String, fileSize: Schema.Finite, version: Schema.Struct({ authorId: Schema.String }) })) }));
      return result.results.filter((file) => file.title === name);
    };
    return {
      reference: Option.none(),
      *upload(image, receipt) {
        if (image.bytes.length > 65536) return yield* Effect.fail(unavailableImages('Confluence’s Chrome session accepts attachments up to 64 KiB.'));
        const found = yield* list(image.name);
        const maybeOnly = Option.filter(EffectArray.head(found), () => found.length === 1);
        if (found.length > 0 && !Option.exists(maybeOnly, (file) => file.version.authorId === viewer && file.fileSize === image.bytes.length)) {
          return yield* Effect.fail(unavailableImages('A different Confluence attachment already uses this name.'));
        }
        if (found.length === 0 && Option.isNone(receipt.previous)) {
          yield* api.send({ method: 'POST', path: '/wiki/rest/api/content/' + encodeURIComponent(ref.page) + '/child/attachment',
            maybeBody: Option.none(), file: image }, Schema.Struct({ results: Schema.Array(Schema.Struct({ id: Schema.String })) }));
        }
        return image.name;
      },
      *verify(image) {
        const found = yield* list(image.name);
        const maybeOnly = Option.filter(EffectArray.head(found), () => found.length === 1);
        if (!Option.exists(maybeOnly, (file) => file.version.authorId === viewer && file.fileSize === image.bytes.length)) {
          return yield* Effect.fail(unavailableImages('Confluence could not verify the page attachment.'));
        }
      },
    };
  }

  *reply(event: Pick<SourceEvent, 'key' | 'ref'>, text: string, images: ReadonlyArray<UploadedImage> = []): Effect.fn.Return<ThreadPost, SourceFailure> {
    const ref = yield* this.refOf(event);
    const meta = yield* this.existingPage(ref.page);
    const maybeImages = images.length > 0 ? Option.some(images) : Option.none<ReadonlyArray<UploadedImage>>();
    if (Option.isSome(maybeImages) && meta.status !== 'current') return yield* Effect.fail(unavailableImages('Confluence needs a published page for images.'));
    const id = isDraft(meta) ? yield* this.replyOnDraft({ ref, text }) : yield* this.replyOnPublished({ ref, text, maybeImages });
    const link = pageWebLink({ site: this.set.site, page: meta });
    return { ...THREAD_POST_DEFAULTS, post: id, author: 'this account', text, url: `${link}${link.includes('?') ? '&' : '?'}focusedCommentId=${id}`, mine: true };
  }

  /**
   * Who wrote each post of a thread, for `verdicts.ts`: an agent of this account; anyone, for the agent, where it tags it, this
   * account included; what an agent of another account wrote, or a post that doesn't tag the agent, is no one's.
   */
  private said(input: { readonly posts: ReadonlyArray<PagePost>; readonly me: string }): ReadonlyArray<Said<PagePost>> {
    return input.posts.map((post) => {
      const mine = post.authorId === input.me;
      const role = isAgentsHere(post.text) ? (mine ? 'agent' : 'other') : isForTheAgent({ text: post.text, tag: this.set.tag }) ? 'order' : 'other';
      return { post, role, text: post.text, reactions: [] };
    });
  }

  /**
   * The 👍 and 👎 the session account left on each of a page's comments. `reactionsSummary` says only whether that account
   * reacted, which is whose verdict counts here: the person and their agents share it.
   */
  private *verdictReactionsOn(input: { readonly page: string; readonly posts: ReadonlyArray<string> }): Effect.fn.Return<ReadonlyMap<string, ReadonlyArray<Reaction>>, SourceFailure> {
    const summaries = yield* this.reactionsOn(input);
    return new Map([...summaries].map(([post, summary]) => [post, summary.filter((r) => r.reacted).map((r) => ({ emoji: emojiOf(r.emojiId), byBot: false }))]));
  }

  private *conversation(input: { readonly posts: ReadonlyArray<PagePost>; readonly me: string }): Effect.fn.Return<ReadonlyArray<{ readonly author: string; readonly text: string }>> {
    const said: Array<{ readonly author: string; readonly text: string }> = [];
    for (const p of input.posts) said.push({ author: isAgentsHere(p.text) ? 'agent' : yield* this.nameOf(p.authorId), text: p.text });
    return said;
  }

  /** An account's name as Confluence shows it; "someone" where it can't be read, which holds up nothing. */
  private *nameOf(accountId: string): Effect.fn.Return<string> {
    const maybeKnown = mapGet(this.names, accountId);
    if (Option.isSome(maybeKnown)) return maybeKnown.value;
    const user = yield* Effect.result(Effect.gen(() => this.api.get(`/wiki/rest/api/user?accountId=${encodeURIComponent(accountId)}`, User)));
    if (Result.isFailure(user)) return 'someone';
    const name = Option.getOrElse(Option.fromUndefinedOr(user.success.displayName), () => 'someone');
    this.names.set(accountId, name);
    return name;
  }

  /** The account the session is signed in as: every reply is posted as it. */
  private *me(): Effect.fn.Return<string, SourceFailure> {
    const user = yield* this.api.get('/wiki/rest/api/user/current', CurrentUser);
    const maybeDisplayName = Option.fromUndefinedOr(user.displayName);
    if (Option.isSome(maybeDisplayName)) this.names.set(user.accountId, maybeDisplayName.value);
    return user.accountId;
  }

  /** A page, published or an unpublished draft (REST v2 gives a draft that was never published as itself); none where it is neither. */
  private *pageMeta(page: string): Effect.fn.Return<Option.Option<PageMeta>, SourceFailure> {
    return yield* this.api.find(`/wiki/api/v2/pages/${encodeURIComponent(page)}`, PageMeta);
  }

  private *existingPage(page: string): Effect.fn.Return<PageMeta, SourceFailure> {
    const meta = yield* this.pageMeta(page);
    if (Option.isNone(meta)) return yield* Effect.fail(new Refused({ service: SERVICE, reason: `page ${page}: ${NOT_THERE}`, status: Option.some(404), plain: NOT_THERE }));
    return meta.value;
  }

  private *changedThread(input: { page: string; meta: PageMeta; me: string; pickup: Pickup }): Effect.fn.Return<ReadonlyArray<PageThread>, SourceFailure | WatchStoreError> {
    const { page, meta, me, pickup } = input;
    const id = pickup.notice.post;
    if (!/^\d+$/.test(id)) return [];
    for (const location of ['inline', 'footer'] as const) {
      const path = '/wiki/api/v2/' + location + '-comments/';
      const item = yield* this.api.find(path + id + '?body-format=storage', Comment);
      if (Option.isNone(item) || item.value.id !== id) continue;
      const maybeParent = Option.filter(Option.fromUndefinedOr(item.value.parentCommentId), (parentId) => parentId.length > 0);
      const root = Option.isSome(maybeParent) ? yield* this.api.find(path + encodeURIComponent(maybeParent.value) + '?body-format=storage', Comment) : item;
      const maybeItemPageId = Option.filter(Option.fromUndefinedOr(item.value.pageId), (pageId) => pageId.length > 0);
      if (Option.isNone(root) || root.value.pageId !== page || root.value.resolutionStatus === 'resolved' ||
          (Option.isSome(maybeParent) && maybeParent.value !== root.value.id) ||
          Option.exists(maybeItemPageId, (itemPageId) => itemPageId !== page)) return [];
      const common = { site: this.set.site, location, root: root.value, fallbackLink: pageWebLink({ site: this.set.site, page: meta }) };
      const maybeCandidate = EffectArray.findFirst(
        threadOf({ ...common, replies: Option.isSome(maybeParent) ? [item.value] : [] }).posts,
        (p) => p.id === id,
      );
      const key = keyOf({ of: this.id, id: page + '/' + id });
      if (Option.isSome(maybeCandidate)) {
        const candidate = maybeCandidate.value;
        const isOrder = Option.exists(EffectArray.head(this.said({ posts: [candidate], me })), (s) => s.role === 'order');
        if (isOrder && ordinaryRequest({ text: candidate.text, tag: this.set.tag }) && (yield* pickup.eligible(key, id))) {
          const shown = yield* this.eyesOn({ page, posts: [id] });
          if (!shown.has(id)) {
            const confirmed = pickup.requested(key, created(Option.getOrUndefined(candidate.maybeCreatedAt)));
            const done = yield* Effect.result(Effect.gen(() => this.react({ page, comment: id, reacted: true })));
            if (Result.isSuccess(done)) yield* confirmed();
          }
        }
      }
      const replies = yield* this.every(path + encodeURIComponent(root.value.id) + '/children?body-format=storage&sort=created-date&limit=' + LIMIT);
      return [threadOf({ ...common, replies })];
    }
    return [];
  }

  /** Every thread on a page: its inline ones, then those below it. */
  private *threads(input: { readonly page: string; readonly meta: PageMeta }): Effect.fn.Return<ReadonlyArray<PageThread>, SourceFailure> {
    const threads: PageThread[] = [];
    for (const location of ['inline', 'footer'] as const) {
      const roots = yield* this.every(`/wiki/api/v2/pages/${encodeURIComponent(input.page)}/${location}-comments?body-format=storage&sort=created-date&limit=${LIMIT}`);
      for (const root of roots) {
        const replies = yield* this.every(`/wiki/api/v2/${location}-comments/${encodeURIComponent(root.id)}/children?body-format=storage&sort=created-date&limit=${LIMIT}`);
        threads.push(threadOf({ site: this.set.site, location, root, replies, fallbackLink: pageWebLink({ site: this.set.site, page: input.meta }) }));
      }
    }
    return threads;
  }

  /** Every comment of a listing, following Confluence's own path to each next page of it. */
  private *every(first: string): Effect.fn.Return<ReadonlyArray<Comment>, SourceFailure> {
    const all: Comment[] = [];
    const seen = new Set<string>();
    for (let maybePath = Option.some(first); Option.isSome(maybePath);) {
      const path = maybePath.value;
      if (seen.has(path)) return yield* Effect.fail(new Refused({ service: SERVICE, reason: `${SERVICE} repeated a page of a listing: ${path}`, status: Option.none(), plain: `${SERVICE} repeated a page of a listing` }));
      seen.add(path);
      const page: typeof CommentList.Type = yield* this.api.get(path, CommentList);
      all.push(...page.results);
      maybePath = Option.fromUndefinedOr(page._links.next);
    }
    return all;
  }

  /** The thread an event or signal is on, as the page has it now; none where the page or the comment is gone. */
  private *findThread(event: Pick<SourceEvent, 'ref'>): Effect.fn.Return<Option.Option<FoundThread>, SourceFailure> {
    const ref = yield* this.refOf(event);
    const maybeMeta = yield* this.pageMeta(ref.page);
    if (Option.isNone(maybeMeta)) return Option.none();
    const meta = maybeMeta.value;
    return Option.map(
      EffectArray.findFirst(yield* this.threads({ page: ref.page, meta }), (t) => t.root === ref.root && t.location === ref.location),
      (thread) => ({ ref, meta, thread }),
    );
  }

  private *threadOf(event: Pick<SourceEvent, 'ref'>): Effect.fn.Return<FoundThread, SourceFailure> {
    const maybeFound = yield* this.findThread(event);
    if (Option.isSome(maybeFound)) return maybeFound.value;
    const ref = yield* this.refOf(event);
    yield* this.existingPage(ref.page);
    return yield* Effect.fail(new Refused({ service: SERVICE, reason: `comment ${ref.root} is no longer on page ${ref.page}`, status: Option.none(), plain: 'the comment is no longer on the page' }));
  }

  private *replyOnPublished(input: { readonly maybeImages: Option.Option<ReadonlyArray<UploadedImage>>; readonly ref: (typeof Ref)['Type']; readonly text: string }): Effect.fn.Return<string, SourceFailure> {
    const value = Option.match(input.maybeImages, {
      onNone: () => textToStorage(input.text),
      onSome: (images) => positioned(input.text, images).map((item) => (typeof item === 'string' ? textToStorage(item) : attachmentImage(item.name, item.alt))).join(''),
    });
    const made = yield* this.api.send({
      method: 'POST', path: `/wiki/api/v2/${input.ref.location}-comments`,
      maybeBody: Option.some({ parentCommentId: input.ref.root, body: { representation: 'storage', value } }),
    }, Created);
    return made.id;
  }

  /** A draft's comments are made the way its editor makes them, through the GraphQL gateway: REST v2 takes comments on published pages only. */
  private *replyOnDraft(input: { readonly ref: (typeof Ref)['Type']; readonly text: string }): Effect.fn.Return<string, SourceFailure> {
    const field = input.ref.location === 'inline' ? 'replyInlineComment' : 'createFooterComment';
    const inputType = input.ref.location === 'inline' ? 'ReplyInlineCommentInput' : 'CreateCommentInput';
    const data = yield* this.api.graphql({
      query: `mutation Reply($input: ${inputType}!) { ${field}(input: $input) { id } }`,
      variables: { input: {
        containerId: input.ref.page, parentCommentId: input.ref.root, commentSource: 'WEB',
        ...(input.ref.location === 'inline' ? { createdFrom: 'EDITOR' } : {}),
        commentBody: { representationFormat: 'ATLAS_DOC_FORMAT', value: JSON.stringify(textToAdf(input.text)) },
      } },
      data: Made(field),
    });
    const maybeMade = Option.flatMap(recordGet(data, field), Option.fromNullOr);
    // Saved or not is not known: the next read of the thread says.
    if (Option.isNone(maybeMade)) return yield* Effect.fail(new Refused({ service: SERVICE, reason: `${field} named no comment`, status: Option.none(), plain: `${SERVICE} named no comment` }));
    return maybeMade.value.id;
  }

  /** Which of a page's comments show the session account's 👀 now. */
  private *eyesOn(input: { readonly page: string; readonly posts: ReadonlyArray<string> }): Effect.fn.Return<ReadonlySet<string>, SourceFailure> {
    const summaries = yield* this.reactionsOn(input);
    return new Set([...summaries].filter(([, summary]) => summary.some((r) => r.emojiId === EYES_EMOJI && r.reacted)).map(([post]) => post));
  }

  /** Each emoji on each of a page's comments, and whether the session account is one who reacted with it. */
  private *reactionsOn(input: { readonly page: string; readonly posts: ReadonlyArray<string> }): Effect.fn.Return<ReadonlyMap<string, ReadonlyArray<{ readonly emojiId: string; readonly reacted: boolean }>>, SourceFailure> {
    const cloudId = yield* this.cloudId();
    const summaries = new Map<string, ReadonlyArray<{ readonly emojiId: string; readonly reacted: boolean }>>();
    for (let at = 0; at < input.posts.length; at += REACTIONS_A_QUERY) {
      const chunk = input.posts.slice(at, at + REACTIONS_A_QUERY);
      const data = yield* this.api.graphql({
        query: `query Reactions($cloudId: ID!, $page: ID!) { ${chunk.map((id, i) => `c${i}: reactionsSummary(cloudId: $cloudId, containerId: $page, containerType: "page", contentId: ${JSON.stringify(id)}, contentType: "comment") { reactionsSummaryForEmoji { emojiId reacted } }`).join(' ')} }`,
        variables: { cloudId, page: input.page },
        data: Reactions,
      });
      chunk.forEach((id, i) => {
        const summary = Option.getOrElse(
          Option.map(Option.flatMap(recordGet(data, `c${i}`), Option.fromNullOr), (entry) => entry.reactionsSummaryForEmoji),
          () => EMPTY_SUMMARY,
        );
        summaries.set(id, summary);
      });
    }
    return summaries;
  }

  /** Adds or takes off the session account's 👀 on a comment; adding one already there changes nothing. */
  private *react(input: { readonly page: string; readonly comment: string; readonly reacted: boolean }): Effect.fn.Return<void, SourceFailure> {
    const cloudId = yield* this.cloudId();
    const mutation = input.reacted ? 'addReaction' : 'deleteReaction';
    const data = yield* this.api.graphql({
      query: `mutation React($cloudId: ID!, $page: String!, $comment: String!, $emoji: String!) { r: ${mutation}(cloudId: $cloudId, containerId: $page, containerType: PAGE, contentId: $comment, contentType: COMMENT, emojiId: $emoji) { emojiId } }`,
      variables: { cloudId, page: input.page, comment: input.comment, emoji: EYES_EMOJI },
      data: Reacted,
    });
    const maybeResult = Option.flatMap(recordGet(data, 'r'), Option.fromNullOr);
    if (Option.isNone(maybeResult)) return yield* Effect.fail(new Refused({ service: SERVICE, reason: `${mutation} gave no result`, status: Option.none(), plain: `${SERVICE} refused the reaction` }));
  }

  /** The site's cloud id, which reactions are addressed by: read once. */
  private *cloudId(): Effect.fn.Return<string, SourceFailure> {
    if (Option.isSome(this.maybeCloudId)) return this.maybeCloudId.value;
    const tenant = yield* this.api.get('/_edge/tenant_info', TenantInfo);
    this.maybeCloudId = Option.some(tenant.cloudId);
    return tenant.cloudId;
  }

  private *refOf(event: Pick<SourceEvent, 'ref'>): Effect.fn.Return<(typeof Ref)['Type']> {
    return yield* Effect.orDie(Schema.decodeUnknownEffect(Ref)(event.ref));
  }

  private place(entries: ReadonlyArray<NamedPlace['entries'][number]>): NamedPlace {
    return { id: this.set.site, kind: 'confluence', name: new URL(this.set.site).host, link: `${this.set.site}/wiki`, missing: noneString, entries };
  }
}

