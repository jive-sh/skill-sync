import { decodeHarnesses, harnessNamed, SettingsName, undefinedHarness, type Harness, type Harnesses } from '../harnesses';
import { readMachineSettings, updateSettings } from '../machine-jsonc';
/**
 * WHAT THIS MACHINE WATCHES, from `commentWatch` in `~/.jive/skill-sync.jsonc`: a list of sources, and the one harness that
 * answers every one of them. The code knows kinds of sources and nothing about any one of them: every Doc, repository, page and
 * person is named here, on the machine that watches them.
 * What each kind's entries hold, and how a watch change alters them, is that kind's (`source/kinds.ts`).
 */
import { Array as EffectArray, Effect, Option, Schema, SchemaIssue } from 'effect';
import fs from 'node:fs';
import { randomUUID } from 'node:crypto';
import { DEFAULT_TAG } from './protocol';
import { ConfluencePageWatchChange, type ConfluencePageSettings } from './source/confluence-page/settings';
import { DiscordChannelWatchChange, type DiscordChannelSettings } from './source/discord-channel/settings';
import { FigmaFileWatchChange, type FigmaFileSettings } from './source/figma-file/settings';
import { GitHubPullRequestsWatchChange, type GitHubPullRequestsSettings } from './source/github-pull-requests/settings';
import { GoogleDocWatchChange, GoogleSignIn, type GoogleDocSettings } from './source/google-doc/settings';
import { SlackApp } from '../slack/app';
import { SlackChannelWatchChange, type SlackChannelSettings } from './source/slack-channel/settings';
import { gitHubProjectsWatch } from './source/github-projects/settings';
import { jiraWatch } from './source/jira/settings';
import { linearWatch } from './source/linear/settings';
import type { TicketSettings } from './source/ticket-watch';
import { KINDS } from './source/kinds';

export type SourceSettings = GoogleDocSettings | GitHubPullRequestsSettings | ConfluencePageSettings | DiscordChannelSettings | SlackChannelSettings | TicketSettings | FigmaFileSettings;
export interface CommentWatchSettings {
  /** The name that tags the agent wherever comments are watched, without its @. In Discord and Slack a mention of the bot tags it too. */
  readonly tag: string;
  /** The harness that answers every source, by its name in `harnesses`. Only a file with no `commentWatch` has none. */
  readonly harness?: string;
  readonly google?: GoogleSignIn;
  readonly slack?: SlackApp;
  readonly sources: ReadonlyArray<SourceSettings>;
}

const Listed = Schema.decodeUnknownEffect(Schema.Struct({
  tag: Schema.optionalKey(Schema.String.check(Schema.isPattern(/^[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?$/))),
  harness: SettingsName.annotateKey({ messageMissingKey: 'commentWatch needs "harness", the name in "harnesses" of the one harness that answers every source' }),
  sources: Schema.Array(Schema.Unknown),
  google: Schema.optionalKey(GoogleSignIn),
  slack: Schema.optionalKey(SlackApp),
}), { onExcessProperty: 'error' });
const formatIssue = SchemaIssue.makeFormatterDefault();

/** Why a source is refused that says who answers it, by the field that does. */
const NOT_A_SOURCE_SETTING = {
  harness: 'remove "harness" from it: commentWatch.harness names the one harness that answers every source',
  project: 'remove "project" from it: put that T3 project in "harnesses", as "t3": {"kind": "t3", "project": "<T3 project id>"}, and set commentWatch.harness to "t3"',
};

const isObject = (value: unknown): value is object =>
  typeof value === 'object' && Option.isSome(Option.fromNullOr(value));

const firstDuplicate = (items: ReadonlyArray<string>): Option.Option<string> => {
  const seen = new Set<string>();
  for (const item of items) {
    if (seen.has(item)) return Option.some(item);
    seen.add(item);
  }
  return Option.none();
};

/** The settings' `commentWatch`, or why it names nothing this machine can watch. A typo'd key fails rather than being ignored. */
export const decodeSettings = (raw: unknown): Effect.Effect<CommentWatchSettings, string> => Effect.gen(function* () {
  const listed = yield* Effect.mapError(Listed(raw), (e) => formatIssue(e.issue));
  // Each by its own kind, so what is wrong with one is said of it and not of every kind it might have been.
  const sources = yield* Effect.forEach(listed.sources, (source, i): Effect.Effect<SourceSettings, string> => {
    const entry = isObject(source) ? source : {};
    const maybeKind = 'kind' in entry ? Option.fromUndefinedOr(entry.kind) : Option.none();
    if (Option.contains(maybeKind, 'project')) return Effect.fail(`source ${i + 1}'s kind "project" is now a kind for each platform: write "jira", "linear" or "github-projects", whichever its link is on, and keep its link, watchId and generation`);
    const maybeKnown = Option.flatMap(maybeKind, (kind) => EffectArray.findFirst(KINDS, (k) => k.kind === kind));
    if (Option.isNone(maybeKnown)) return Effect.fail(`source ${i + 1}'s kind is none of ${KINDS.map((k) => k.kind).join(', ')}`);
    const known = maybeKnown.value;
    const refused = (why: string) => `source ${i + 1} (${known.kind}): ${why}`;
    if ('harness' in entry) return Effect.fail(refused(NOT_A_SOURCE_SETTING.harness));
    if ('project' in entry) return Effect.fail(refused(NOT_A_SOURCE_SETTING.project));
    return Effect.mapError(known.decode(source), refused);
  });
  const named = KINDS.flatMap((k) => k.places(sources));
  const maybeTwice = firstDuplicate(named);
  if (Option.isSome(maybeTwice)) return yield* Effect.fail(`${maybeTwice.value} is named twice`);
  return { ...listed, tag: Option.getOrElse(Option.fromUndefinedOr(listed.tag), () => DEFAULT_TAG), sources };
});

/** Names the harness that answers every source. */
const HarnessChange = Schema.Struct({ action: Schema.Literal('watch'), kind: Schema.Literal('harness'), harness: SettingsName });

/** A change from a watch command: which harness answers, or what is watched, each kind's own. */
export const WatchChange = Schema.Union([HarnessChange, ...GitHubPullRequestsWatchChange.members, GoogleDocWatchChange, ...ConfluencePageWatchChange.members, ...DiscordChannelWatchChange.members, ...SlackChannelWatchChange.members, ...jiraWatch.Change.members, ...linearWatch.Change.members, ...gitHubProjectsWatch.Change.members, ...FigmaFileWatchChange.members]);
export type WatchChange = typeof WatchChange.Type;

const watchSettings = (raw: unknown): Effect.Effect<CommentWatchSettings, string> => Option.match(Option.fromUndefinedOr(raw), {
  onNone: () => Effect.succeed({ tag: DEFAULT_TAG, sources: [] } satisfies CommentWatchSettings),
  onSome: decodeSettings,
});

/** The whole settings file, what its `commentWatch` watches, and the harnesses it defines. */
export interface WatchSettings {
  readonly raw: Record<string, unknown>;
  readonly comments: CommentWatchSettings;
  readonly harnesses: Harnesses;
}

/** The harness that answers every source; none where the file has no `commentWatch`. */
export const watchHarnessOption = ({ comments, harnesses }: Pick<WatchSettings, 'comments' | 'harnesses'>): Option.Option<Harness> =>
  Option.flatMap(Option.fromUndefinedOr(comments.harness), (name) => Option.fromUndefinedOr(harnessNamed({ harnesses, name })));

/** The harness that answers every source; none where the file has no `commentWatch`. */
export const watchHarness = (input: Pick<WatchSettings, 'comments' | 'harnesses'>): Harness | undefined =>
  Option.getOrUndefined(watchHarnessOption(input));

/** The Slack and Discord channels that have an `id`, which other settings name them by. */
export const namedChannels = (settings: CommentWatchSettings) => settings.sources.flatMap((source) =>
  (source.kind === 'slack-channel' || source.kind === 'discord-channel')
    ? Option.match(Option.fromUndefinedOr(source.id), {
      onNone: () => [],
      onSome: (id) => [{ ...source, id }],
    })
    : []);

/** The harnesses the file defines, once `commentWatch` names one of them and its named channels have an `id` each. */
const harnessesFor = (input: { readonly raw: Record<string, unknown>; readonly comments: CommentWatchSettings }): Effect.Effect<Harnesses, string> => Effect.gen(function* () {
  const { raw, comments } = input;
  const harnesses = yield* decodeHarnesses(raw['harnesses']);
  const maybeSlackBotUser = Option.map(Option.fromUndefinedOr(comments.slack), (slack) => slack.botUser);
  const maybeItself = EffectArray.findFirst(
    Object.entries(harnesses),
    ([, harness]) => harness.kind === 'slack' && Option.contains(maybeSlackBotUser, harness.botUser),
  );
  if (Option.isSome(maybeItself)) return yield* Effect.fail(`harnesses.${maybeItself.value[0]}.botUser must differ from commentWatch.slack.botUser`);
  const maybeHarnessName = Option.fromUndefinedOr(comments.harness);
  if (Option.isSome(maybeHarnessName) && Option.isNone(watchHarnessOption({ comments, harnesses }))) {
    return yield* Effect.fail(undefinedHarness({ setting: 'commentWatch.harness', name: maybeHarnessName.value }));
  }
  const maybeTwice = firstDuplicate(namedChannels(comments).map(({ id }) => id));
  if (Option.isSome(maybeTwice)) return yield* Effect.fail(`Duplicate commentWatch channel id ${maybeTwice.value}`);
  return harnesses;
});

export const readWatchSettings = (file: string): Effect.Effect<WatchSettings, string> => Effect.gen(function* () {
  const raw = yield* readMachineSettings(file);
  const comments = yield* watchSettings(raw['commentWatch']);
  return { raw, comments, harnesses: yield* harnessesFor({ raw, comments }) };
});

/** What a settings file says to watch: no source where it names none. */
export const readSettings = (file: string): Effect.Effect<CommentWatchSettings, string> =>
  Effect.flatMap(Effect.mapError(readMachineSettings(file), (why) => file + ' could not be read: ' + why),
    (raw) => Effect.mapError(watchSettings(raw['commentWatch']), (why) => 'commentWatch in ' + file + ': ' + why));

/** The settings after a change, the same object where it changes nothing: each kind takes the change that is its own. */
export const changedSettings = (settings: CommentWatchSettings, change: WatchChange): CommentWatchSettings => {
  if (change.kind === 'harness') return settings.harness === change.harness ? settings : { ...settings, harness: change.harness };
  return KINDS.reduce((current, kind) => kind.change({ settings: current, change }), settings);
};

/**
 * Edits only commentWatch, replacing the file atomically. The daemon serializes edits and their reloads. `allowed` fails where
 * other settings in the file still rely on what the change removes.
 */
export const changeSettings = (file: string, input: unknown, allowed: (next: WatchSettings) => Effect.Effect<unknown, string> = () => Effect.void) => Effect.gen(function* () {
  const change = yield* Effect.mapError(Schema.decodeUnknownEffect(WatchChange, { onExcessProperty: 'error' })(input), (e) => formatIssue(e.issue));
  const raw = yield* readMachineSettings(file);
  const current = yield* watchSettings(raw['commentWatch']);
  const changed = changedSettings(current, change);
  yield* allowed({ raw, comments: changed, harnesses: yield* harnessesFor({ raw, comments: changed }) });
  if (changed === current) return false;
  const maybeChangedHarness = Option.fromUndefinedOr(changed.harness);
  if (Option.isNone(maybeChangedHarness)) {
    return yield* Effect.fail('no harness answers comments on this machine yet: define one in "harnesses" in ' + file + ', then run skill-sync watch harness <its name>');
  }
  const original = raw['commentWatch'];
  const maybeGoogle = Option.fromUndefinedOr(changed.google);
  const commentWatch = {
    ...(isObject(original) ? original : {}),
    harness: maybeChangedHarness.value,
    sources: changed.sources,
    ...(Option.isSome(maybeGoogle) ? { google: maybeGoogle.value } : {}),
  };
  yield* Effect.try({
    try: () => {
      const temporary = file + '.' + randomUUID();
      try {
        fs.writeFileSync(temporary, updateSettings(fs.readFileSync(file, 'utf8'), 'commentWatch', commentWatch), { flag: 'wx', mode: fs.statSync(file).mode & 0o777 });
        fs.renameSync(temporary, file);
      } finally {
        fs.rmSync(temporary, { force: true });
      }
    },
    catch: (cause) => 'could not save ' + file + ': ' + String(cause),
  });
  return true;
});
