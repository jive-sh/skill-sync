/**
 * Every place decides plan verdicts by the one rule in `verdicts.ts`: each kind is shown reaching it, with a 👍 or 👎 (any skin
 * tone) in a reply that tags the agent or mentions its bot, and where the place has reactions, a person's reaction on the
 * newest plan. An untagged reply decides nothing.
 */
import { afterAll, expect, test } from 'bun:test';
import { Array as EffectArray, Effect, Option } from 'effect';
import fs from 'node:fs';
import path from 'node:path';
import { pullsPlace, docPlace } from '../fakes/places.test';
import { NO_NEW_SINCE_OPTIONS, type ICommentSource, type Listing } from './interface';
import { DRAFT, FakeSite, SITE } from './confluence-page/fake-site.test';
import { ConfluencePageSource } from './confluence-page/impl';
import { DiscordApi } from '../../discord/api';
import { ALEX, BOT, CHANNEL, FakeDiscord, OTHER_BOT } from '../../discord/fake-discord.test';
import { DiscordChannelSource } from './discord-channel/impl';

const PLAN = '🤖: **Plan**\n- Do it.';
const OTHER_PLAN = '🤖: **Plan**\n- Do that.';
const run = <A, E>(effect: () => Effect.fn.Return<A, E>): Promise<A> => Effect.runPromise(Effect.gen(effect));
const list = (source: ICommentSource, cursor: Option.Option<string>): Promise<Listing> => run(() => source.newSince(cursor, NO_NEW_SINCE_OPTIONS));
/** Reads a place again and again, as Find does. */
const reader = (source: ICommentSource) => { let cursor: Option.Option<string> = Option.none(); return async () => { const l = await list(source, cursor); cursor = Option.some(l.cursor); return l; }; };
const verdicts = (l: Listing) => l.events.map((e) => e.event).filter((e) => e.kind !== 'comment' && e.kind !== 'line comment').map((e) => ({ kind: e.kind, text: e.text }));

const root = path.join(import.meta.dir, '../../../../.synctest', `shared-verdicts-${Date.now().toString(36)}`);
afterAll(() => { fs.rmSync(root, { recursive: true, force: true }); });

test("a Google Doc: the owner's 👍 or 👎 in a reply that tags the agent decides the plan above it; an untagged one decides nothing", async () => {
  const { doc, source } = docPlace();
  const read = reader(source());
  await read();
  const approved = doc.comment({ tab: 't.1', text: '@clanker change this' });
  doc.replyTo(approved, { text: PLAN });
  doc.replyTo(approved, { text: '@clanker 👍🏽' });
  const rejected = doc.comment({ tab: 't.1', text: '@clanker and that' });
  doc.replyTo(rejected, { text: OTHER_PLAN });
  doc.replyTo(rejected, { text: ' @clanker 👎 ' });
  const untagged = doc.comment({ tab: 't.1', text: '@clanker and this' });
  doc.replyTo(untagged, { text: '🤖: **Plan**\n- Do this.' });
  doc.replyTo(untagged, { text: '👍' });
  expect(verdicts(await read())).toEqual([{ kind: 'plan approved', text: PLAN }, { kind: 'plan rejected', text: OTHER_PLAN }]);
});

test("a Confluence page: the account's 👎 in a reply that tags the agent rejects the plan above it, and its 👍 on the newest plan approves it", async () => {
  const site = FakeSite.recorded();
  const source = new ConfluencePageSource({ kind: 'confluence', site: SITE, pages: [DRAFT], tag: 'clanker' }, { session: site });
  const read = reader(source);
  await read();
  // The recorded threads whose first posts ask for a change, and ask a question.
  const [fox, minutes] = ['5748031525', '5747638275'];
  site.post({ page: DRAFT, parent: minutes, text: '🤖: **Plan**\n- Say every two minutes.' });
  // Its untagged 👎 is the account's words for people: only the tagged one is a verdict.
  site.post({ page: DRAFT, parent: minutes, text: '👎' });
  site.post({ page: DRAFT, parent: minutes, text: '@clanker 👎🏻' });
  const plan = site.post({ page: DRAFT, parent: fox, text: '🤖: **Plan**\n- Make it a red fox.' });
  // Its 👍, beside the 👀 it shows on what it has seen.
  site.reactions.set(plan, new Set(['1f44d', '1f440']));
  expect(verdicts(await read()).sort((a, b) => a.kind.localeCompare(b.kind))).toEqual([
    { kind: 'plan approved', text: '🤖: **Plan**\n- Make it a red fox.' }, { kind: 'plan rejected', text: '🤖: **Plan**\n- Say every two minutes.' },
  ]);
});

test('a pull request: a tagged 👍 or 👎 in reply decides the plan above it, in its conversation and in a line thread', async () => {
  const { github, pull, source } = pullsPlace();
  const read = reader(source());
  await read();
  const step = () => { github.now += 60; };
  step();
  github.note({ on: pull, text: PLAN });
  step();
  github.note({ on: pull, text: '@clanker 👍🏽' });
  step();
  const top = github.note({ on: pull, text: '@clanker rename this', kind: 'line' });
  step();
  github.note({ on: pull, text: OTHER_PLAN, kind: 'line', thread: top.id });
  step();
  github.note({ on: pull, text: '👎🏿 @clanker', kind: 'line', thread: top.id });
  expect(verdicts(await read())).toEqual([{ kind: 'plan approved', text: PLAN }, { kind: 'plan rejected', text: OTHER_PLAN }]);
});

/** A Discord channel watched by a bot whose token is on file, with the bot's plan posted in reply to a comment that mentions it. */
const discordWithPlans = async (plans: ReadonlyArray<string>) => {
  const discord = new FakeDiscord();
  // A person's message in the bot's thread is read without a mention.
  discord.readsEveryMessage = true;
  fs.mkdirSync(root, { recursive: true });
  const tokenFile = path.join(root, `token-${Math.random().toString(36).slice(2)}`);
  fs.writeFileSync(tokenFile, 'bot-token\n', { mode: 0o600 });
  const source = new DiscordChannelSource({ channels: [{ kind: 'discord-channel', channel: CHANNEL.id }], tag: 'clanker' }, new DiscordApi({ client: discord.client(), tokenFile }));
  const read = reader(source);
  await read();
  plans.forEach((_, i) => discord.say({ text: `<@${BOT.id}> change number ${i + 1}` }));
  const asked = (await read()).events.map((e) => e.event);
  const posted: Array<{ readonly thread: string; readonly plan: string }> = [];
  for (const [i, event] of asked.entries()) {
    const plan = await run(() => source.reply(event, Option.getOrThrow(EffectArray.get(plans, i))));
    posted.push({ thread: event.post, plan: plan.post });
  }
  return { discord, read, posted };
};

test("a Discord channel: a person's 👎 in the bot's thread that mentions it rejects its plan, and their 👍 on it approves one; a bot's and the bot's own 👀 count for nothing", async () => {
  const { discord, read, posted } = await discordWithPlans([PLAN, OTHER_PLAN]);
  const rejected = Option.getOrThrow(EffectArray.get(posted, 0));
  const approved = Option.getOrThrow(EffectArray.get(posted, 1));
  // An untagged 👎 in the thread is people talking; the one that mentions the bot is the verdict.
  discord.say({ channel: rejected.thread, text: '👎' });
  discord.say({ channel: rejected.thread, text: `<@${BOT.id}> 👎🏽` });
  discord.react({ message: approved.plan, emoji: '👍🏻', by: ALEX });
  discord.react({ message: approved.plan, emoji: '👎', by: OTHER_BOT });
  Option.getOrThrow(Option.fromUndefinedOr(discord.message(approved.plan))).bot_reactions.add('👀');
  expect(verdicts(await read())).toEqual([{ kind: 'plan rejected', text: PLAN }, { kind: 'plan approved', text: OTHER_PLAN }]);
});

test('a Discord plan a reply decided is not decided again by a reaction, though both came before the plan was first read', async () => {
  const { discord, read, posted } = await discordWithPlans([PLAN]);
  const [{ thread, plan }] = posted as [{ readonly thread: string; readonly plan: string }];
  discord.say({ channel: thread, text: `<@${BOT.id}> 👎` });
  discord.react({ message: plan, emoji: '👍', by: ALEX });
  expect(verdicts(await read())).toEqual([{ kind: 'plan rejected', text: PLAN }]);
  discord.react({ message: plan, emoji: '👍🏽', by: ALEX });
  expect(verdicts(await read())).toEqual([]);
});
