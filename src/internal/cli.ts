import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { Array as EffectArray, Data, Effect, Option, Schedule, Stdio, Stream, String as EffectString, pipe } from "effect";
import { Cli, upgrade } from "jive-abstract-library";
import { name, version } from "../../package.json";
import { detectFolders } from "./agents";
import { loadSettingsOption } from "./config";
import { DaemonFailed } from "./control";
import { DaemonControl, type DaemonError, type IDaemonControl } from "./daemon-control/interface";
import type { WatchChange } from "./comment-watch/settings";
import type { ListedSkill } from "./wire";
import { pageOfLink } from "./comment-watch/source/confluence-page/settings";
import { channelOfLink } from "./comment-watch/source/discord-channel/settings";
import { gitHubProjectsWatch } from "./comment-watch/source/github-projects/settings";
import { googleLogin } from "./comment-watch/source/google-doc/oauth";
import { jiraWatch } from "./comment-watch/source/jira/settings";
import { linearWatch } from "./comment-watch/source/linear/settings";
import { EXPECTED_FIGMA_LINK, figmaFileLink } from "./comment-watch/source/figma-file/settings";
import { slackChannelOfLink } from "./comment-watch/source/slack-channel/settings";
import { watchingLines } from "./comment-watch/watched";
import { prWatchingLines } from "./pr-watch/watching";
import { DISPATCH_FLAG, dispatchAlwaysOn } from "./comment-watch/dispatch/experiment";
import type { FlagChange, ShownFlag } from "./comment-watch/flags/interface";
import { addableSkills, formatSkillCopies, skillCopies } from "./local-skills";
import { describeRetraction, RetractionRefused } from "./skill-refinement/feedback/retraction";

/**
 * The CLI that accompanies the daemon: `login`, `figma-login`, `logout`, `list`, `add`, `show`, `feedback`, `retract`, `watch`, `unwatch`, `watching`, `reply`, `flag`, `upgrade` and `version`. Which
 * folders sync is chosen on the dashboard; skills are ticked there too, or added with `add` by the agent that
 * wrote one.
 *
 * The daemon owns the sync token and keeps it in `~/.jive/skill-sync-token.json`. `login`, `figma-login`, `logout`, `list`,
 * `add`, `feedback`, `retract`, `watch`, `unwatch`, `watching`, `reply` and `flag` are requests to it over the control socket; the daemon claims the token from the server itself, so it
 * never passes through here. Tab after `show` lists the synced skills and Tab after `add` the skills that could be
 * added, both asked of the daemon when Tab is pressed.
 */

const DASHBOARD = "https://skill-sync.jive.sh/";

/** The settings' excluded names for Tab, which shows candidates even while the settings are refused (`RetiredMachineSetting`); the daemon says why. */
function excludedForTab(): ReadonlyArray<string> {
  try {
    return Option.match(loadSettingsOption(), {
      onNone: () => [],
      onSome: (settings) => settings.exclude,
    });
  } catch {
    return [];
  }
}

const singleArg = (args: ReadonlyArray<string>): Option.Option<string> =>
  args.length === 1 ? EffectArray.head(args) : Option.none();

const pairArgs = (args: ReadonlyArray<string>): Option.Option<{ readonly first: string; readonly second: string }> =>
  args.length === 2
    ? Option.all({ first: EffectArray.get(args, 0), second: EffectArray.get(args, 1) })
    : Option.none();

/** How long Tab waits for the daemon before showing that it did not answer; it never starts one. */
const TAB_TIME_LIMIT_SECONDS = 3;

/** How often a command asks again after starting the daemon, and how many times. */
const RETRY_INTERVAL = "500 millis";
const RETRIES = 20;

class SkillNotOnThisMachine extends Data.TaggedError("SkillNotOnThisMachine")<{ readonly message: string }> {}
class FeedbackNotRead extends Data.TaggedError("FeedbackNotRead")<{ readonly message: string }> {}
class FeedbackNotRetracted extends Data.TaggedError("FeedbackNotRetracted")<{ readonly message: string }> {}
class ReplyNotPosted extends Data.TaggedError("ReplyNotPosted")<{ readonly message: string }> {}
class FlagNotChanged extends Data.TaggedError("FlagNotChanged")<{ readonly message: string }> {}
class UpgradeFailed extends Data.TaggedError("UpgradeFailed")<{ readonly message: string }> {}

/** Each kind of place watched by its link alone, with its platform and what it is in the words the commands print. */
const BY_LINK = {
  jira: { ...jiraWatch, platform: "Jira Cloud", place: "project" },
  linear: { ...linearWatch, platform: "Linear", place: "project" },
  "github-projects": { ...gitHubProjectsWatch, platform: "GitHub", place: "project" },
  figma: { linkOf: figmaFileLink, expected: EXPECTED_FIGMA_LINK, platform: "Figma", place: "file" },
};
type ByLinkKind = keyof typeof BY_LINK;

export const skillSync = Cli.make("skill-sync", {
  login: Cli.command({
    description: "sign this machine in with your passkey, approved in a browser on this computer or any other; it stays signed in until you log out",
    flags: { id: Cli.flag.string({ description: "this computer's ID, required at its first sign-in: lowercase letters and digits in hyphen-joined words, not used by another computer. Refused for a computer that already has an ID: rename it on the dashboard instead" }) },
    *run({ flags }) {
      const machine = yield* withDaemon((daemon) => daemon.login({ id: flags.id, openSignInPage: (url) => pipe(
        Effect.log(`Approve this sign-in with your passkey at ${url} (in a browser on this computer or any other, such as your phone). Waiting…`),
        Effect.andThen(Effect.sync(() => openBrowser(url))),
      ) }));
      yield* Effect.log(`Signed in. ${machine} is syncing; choose what syncs at ${DASHBOARD}`);
    },
  }),

  "google-login": Cli.command({
    description: "sign the Google Docs watch in on this machine using a Google desktop OAuth client",
    flags: {
      account: Cli.flag.string({ description: "the Google account's primary email address" }),
      "client-file": Cli.flag.string({ description: "path to the downloaded desktop OAuth client JSON" }),
    },
    *run({ flags, args }) {
      const clientFile = flags["client-file"];
      if (Option.isNone(flags.account) || Option.isNone(clientFile) || args.length !== 0) {
        return yield* new Cli.CliError({ message: "usage: skill-sync google-login --account <email> --client-file <path>", exitCode: 2 });
      }
      yield* googleLogin({
        home: homedir(), account: flags.account.value, clientFile: clientFile.value,
        show: (url) => Effect.log(`Open this private link in a browser on this computer within five minutes.\n${url}`),
      });
      yield* Effect.log(`Signed in to Google Docs as ${flags.account.value}. Watch settings are unchanged.`);
    },
  }),

  "figma-login": Cli.command({
    description: "sign the comment watch in to Figma with one link, approved in a browser on this computer or any other; the daemon keeps the sign-in and renews it",
    flags: {},
    *run() {
      const account = yield* withDaemon((daemon) => daemon.figmaLogin({ openSignInPage: (url) => pipe(
        Effect.log(`Approve Figma access for the comment watch at ${url} (in a browser on this computer or any other, such as your phone). The link works once, for 10 minutes. Waiting…`),
        Effect.andThen(Effect.sync(() => openBrowser(url))),
      ) }));
      yield* Effect.log(`Signed in to Figma as ${account}. The comment watch reads and answers comments on the Figma files this computer watches; \`skill-sync watching\` lists them.`);
    },
  }),

  logout: Cli.command({
    description: "revoke this machine's token and stop syncing until the next login",
    flags: {},
    *run() {
      const revoked = yield* withDaemon((daemon) => daemon.logout());
      yield* Effect.log(revoked ? "Signed out; the token is revoked." : "Signed out locally; the server could not be reached to revoke the token.");
    },
  }),

  list: Cli.command({
    description: "list the skills that sync, as the skills repository (or the server) holds them; needs this machine signed in",
    flags: {},
    *run() {
      const skills = yield* withDaemon((daemon) => daemon.listSyncedSkills());
      if (skills.length === 0) {
        yield* Effect.log(`No skills sync yet; tick them at ${DASHBOARD}`);
        return;
      }
      const width = Math.max(...skills.map((skill) => skill.name.length));
      for (const skill of skills) {
        const detail = Option.match(Option.fromNullOr(skill.editedAt), {
          onNone: () => "no files yet",
          onSome: (editedAt) => `${wordsOf(skill)}${skill.files} ${skill.files === 1 ? "file" : "files"}, last edited ${new Date(editedAt).toLocaleString()} on ${skill.editedBy}`,
        });
        yield* Effect.log(`${skill.name.padEnd(width)}  ${detail}`);
      }
    },
  }),

  add: Cli.choose({
    description: "put a skill meant for every project on the synced list; give its folder name, which must match the name in its SKILL.md. It must be in a folder skill-sync syncs, with a valid SKILL.md. Repeating it changes nothing",
    *choices() {
      const synced = (yield* listForTab).map((skill) => skill.name);
      return addableSkills({ folders: detectFolders(), exclude: excludedForTab(), synced });
    },
    next: (skill) => Cli.command({
      description: `put ${skill} on the synced list`,
      flags: {},
      *run() {
        const result = yield* withDaemon((daemon) => daemon.addSkill(skill));
        yield* Effect.log(result.added ? `Added ${skill} to the synced list.` : `${skill} was already on the synced list.`);
        if (result.syncingFolders.length === 0) {
          yield* Effect.log(`None of the folders holding it on this machine (${result.folders.join(", ")}) is ticked at ${DASHBOARD}, so its files upload once one is.`);
        }
      },
    }),
  }),

  show: Cli.choose({
    description: "print a synced skill's description and where its copies are on this machine",
    *choices() {
      return (yield* listForTab).map((skill) => skill.name);
    },
    next: (skill) => Cli.command({
      description: `print ${skill}'s description and where its copies are on this machine`,
      flags: {},
      *run() {
        const folders = detectFolders();
        const copies = skillCopies({ skill, folders });
        if (copies.length === 0) {
          return yield* new SkillNotOnThisMachine({
            message: `no skills folder skill-sync syncs has a "${skill}" folder; it looked in ${folders.join(", ") || "no folders"}`,
          });
        }
        yield* Effect.log(formatSkillCopies(copies));
      },
    }),
  }),

  feedback: Cli.command({
    description: "hand one feedback item to this machine's skill refinement workflow: `skill-sync feedback <slug> <file>`, a few words naming it and a file holding his exact words and what drew them",
    flags: {},
    *run({ args }) {
      const maybePair = pairArgs(args);
      if (Option.isNone(maybePair)) {
        return yield* new FeedbackNotRead({ message: "usage: skill-sync feedback <slug> <file>, a few words naming the item and the file holding it" });
      }
      const { first: slug, second: file } = maybePair.value;
      const text = yield* Effect.try({
        try: () => readFileSync(file, "utf-8"),
        catch: (cause) => new FeedbackNotRead({ message: `could not read ${file}: ${cause instanceof Error ? cause.message : String(cause)}` }),
      });
      if (EffectString.isEmpty(EffectString.trim(text))) return yield* new FeedbackNotRead({ message: `${file} is empty` });
      const id = yield* pipe(
        withDaemon((daemon) => daemon.addFeedback({ slug, text })),
        Effect.mapError(error => EffectString.isEmpty(EffectString.trim(error.message))
          ? new DaemonFailed({ message: "the skill-sync daemon could not add feedback and returned no reason; check the intake before retrying" })
          : error),
      );
      yield* Effect.log(`Added ${id} to the skill refinement queue; see it at ${DASHBOARD}#refinement`);
    },
  }),

  retract: Cli.command({
    description: "retract one feedback item handed over by mistake: `skill-sync retract <item>`, the id `skill-sync feedback` printed. An item not yet delivered is never sent; a delivered one's task is withdrawn by the organization, so no step starts for it. Running it again is safe",
    flags: {},
    *run({ args }) {
      const maybeItem = singleArg(args);
      if (Option.isNone(maybeItem)) {
        return yield* new FeedbackNotRetracted({ message: "usage: skill-sync retract <item>, the id `skill-sync feedback` printed for it" });
      }
      const done = yield* withDaemon((daemon) => daemon.retractFeedback(maybeItem.value));
      if (done instanceof RetractionRefused) return yield* new FeedbackNotRetracted({ message: done.message });
      yield* Effect.log(describeRetraction(done));
    },
  }),

  watch: {
    harness: Cli.command({
      description: "name the harness that answers new conversations everywhere this machine watches: `skill-sync watch harness <name>`, one of the names defined in \"harnesses\" in this machine's settings",
      flags: {},
      *run({ args }) {
        const maybeHarness = singleArg(args);
        if (Option.isNone(maybeHarness)) return yield* new Cli.CliError({ message: "usage: skill-sync watch harness <name>", exitCode: 2 });
        yield* runWatchChange({ action: "watch", kind: "harness", harness: maybeHarness.value });
      },
    }),
    pr: pullWatch("watch"),
    page: Cli.command({
      description: "watch the comments on a Confluence page, a draft included: `skill-sync watch page <page link>`, the link as the browser shows it",
      flags: {},
      *run({ args }) {
        const maybeLink = singleArg(args);
        if (Option.isNone(maybeLink)) return yield* new Cli.CliError({ message: "usage: skill-sync watch page <page link>", exitCode: 2 });
        const found = pageOfLink(maybeLink.value);
        if (Option.isNone(found)) return yield* new Cli.CliError({ message: `${maybeLink.value} is not a Confluence page link: copy it from the address bar of the page or its editor`, exitCode: 2 });
        yield* runWatchChange({ action: "watch", kind: "page", site: found.value.site, page: found.value.page });
      },
    }),
    jira: watchByLink("jira"),
    linear: watchByLink("linear"),
    "github-projects": watchByLink("github-projects"),
    figma: watchByLink("figma"),
    slack: Cli.command({
      description: "watch a Slack channel for messages that mention this machine's bot, in its threads too",
      flags: {},
      *run({ args }) {
        const maybeLink = Option.filter(singleArg(args), (link) => !EffectString.isEmpty(link));
        if (Option.isNone(maybeLink)) return yield* new Cli.CliError({ message: "usage: skill-sync watch slack <channel link or id>", exitCode: 2 });
        const channel = slackChannelOfLink(maybeLink.value);
        if (Option.isNone(channel)) return yield* new Cli.CliError({ message: "expected a Slack channel link or ID", exitCode: 2 });
        yield* runWatchChange({ action: "watch", kind: "slack", channel: channel.value });
      },
    }),
    channel: Cli.command({
      description: "watch a Discord channel for messages that mention this machine's bot: `skill-sync watch channel <channel link or id>`",
      flags: {},
      *run({ args }) {
        const maybeLink = singleArg(args);
        if (Option.isNone(maybeLink)) return yield* new Cli.CliError({ message: "usage: skill-sync watch channel <channel link or id>", exitCode: 2 });
        const channel = channelOfLink(maybeLink.value);
        if (Option.isNone(channel)) return yield* new Cli.CliError({ message: `${maybeLink.value} is not a Discord channel link or id: copy it with Copy Link on the channel`, exitCode: 2 });
        yield* runWatchChange({ action: "watch", kind: "channel", channel: channel.value });
      },
    }),
  },

  unwatch: {
    pr: pullWatch("unwatch"),
    doc: Cli.choose({
      description: "stop watching a Google Doc by its document ID",
      *choices() {
        const places = yield* placesForTab;
        return places.flatMap((place) => {
          if (place.kind !== "google-doc") return [];
          const maybeDocument = EffectArray.get(new URL(place.link).pathname.split("/"), 3);
          return Option.match(maybeDocument, {
            onNone: () => [],
            onSome: (document) => [decodeURIComponent(document)],
          });
        });
      },
      next: (document) => watchCommand({ action: "unwatch", kind: "doc", document }),
    }),
    page: Cli.choose({
      description: "stop watching a Confluence page, by its link, or by its ID on every site",
      *choices() {
        const places = yield* placesForTab;
        return places.flatMap((place) => (place.kind === "confluence" ? place.pages.map((page) => page.link) : []));
      },
      next: (page) => {
        const found = pageOfLink(page);
        if (Option.isSome(found)) return watchCommand({ action: "unwatch", kind: "page", page: found.value.page, site: found.value.site });
        return /^\d+$/.test(page)
          ? watchCommand({ action: "unwatch", kind: "page", page })
          : Cli.command({ description: "not a page", flags: {}, *run() { return yield* new Cli.CliError({ message: `${page} is neither a Confluence page link nor a page ID`, exitCode: 2 }); } });
      },
    }),
    jira: unwatchByLink("jira"),
    linear: unwatchByLink("linear"),
    "github-projects": unwatchByLink("github-projects"),
    figma: unwatchByLink("figma"),
    slack: Cli.choose({
      description: "stop watching a Slack channel by link or ID",
      *choices() {
        return (yield* placesForTab).flatMap((place) => place.kind === "slack-channel" ? [place.channel] : []);
      },
      next: (link) => {
        const channel = slackChannelOfLink(link);
        return Option.isSome(channel)
          ? watchCommand({ action: "unwatch", kind: "slack", channel: channel.value })
          : Cli.command({ description: "not a channel", flags: {}, *run() { return yield* new Cli.CliError({ message: "expected a Slack channel link or ID", exitCode: 2 }); } });
      },
    }),
    channel: Cli.choose({
      description: "stop watching a Discord channel, by its link or its id",
      *choices() {
        const places = yield* placesForTab;
        return places.flatMap((place) => (place.kind === "discord-channel" ? [place.channel] : []));
      },
      next: (link) => {
        const channel = channelOfLink(link);
        return Option.isSome(channel)
          ? watchCommand({ action: "unwatch", kind: "channel", channel: channel.value })
          : Cli.command({ description: "not a channel", flags: {}, *run() { return yield* new Cli.CliError({ message: `${link} is neither a Discord channel link nor a channel id`, exitCode: 2 }); } });
      },
    }),
  },

  watching: Cli.command({
    description: "list the Google Docs subtabs, GitHub pull requests, Confluence pages, Jira, Linear and GitHub projects, Figma files, Discord channels and Slack channels this machine's daemon is watching for comments, and when each was last read",
    flags: { json: Cli.flag.boolean({ description: "print the same as JSON" }) },
    *run({ flags }) {
      // Never starts a daemon: one just started would show what it is about to read, not what was being watched.
      const { comments, prWatch } = yield* pipe(
        Effect.gen(function* () { return yield* (yield* DaemonControl).watching(); }),
        Effect.catchTag("DaemonNotRunning", () => Effect.fail(new DaemonFailed({ message: "the skill-sync daemon is not running" }))),
      );
      if (flags.json) yield* Effect.log(JSON.stringify({ ...comments, prWatch }, Option.getOrNull(Option.none<never>()), 2));
      else {
        const at = (time: string) => new Date(time).toLocaleString();
        for (const line of [...watchingLines(comments, at), ...prWatchingLines(prWatch, at)]) yield* Effect.log(line);
      }
    },
  }),

  reply: Cli.command({
    description: "post text or JSON with ordered text and image parts once in a comment's conversation: `skill-sync reply <comment> <file>`",
    flags: {},
    *run({ args }) {
      const maybePair = pairArgs(args);
      if (Option.isNone(maybePair)) return yield* new ReplyNotPosted({ message: "usage: skill-sync reply <comment> <file>, the comment as it was named to you and the file holding your words" });
      const { first: key, second: file } = maybePair.value;
      const text = yield* Effect.try({
        try: () => readFileSync(file, "utf-8"),
        catch: (cause) => new ReplyNotPosted({ message: `could not read ${file}: ${cause instanceof Error ? cause.message : String(cause)}` }),
      });
      const replied = yield* withDaemon((daemon) => daemon.reply({ key, text }));
      if ("refused" in replied) return yield* new ReplyNotPosted({ message: `not posted: ${replied.refused}` });
      yield* Effect.log("posted" in replied ? `Posted: ${replied.posted}` : `Not posted yet: ${replied.waiting}.`);
    },
  }),

  flag: {
    show: Cli.command({
      description: "print each of the comment watch's flag rules: whether it is on, and each variant's share of new conversations",
      flags: {},
      *run({ args }) {
        if (args.length !== 0) return yield* new Cli.CliError({ message: "usage: skill-sync flag show", exitCode: 2 });
        const flags = yield* withDaemon((daemon) => daemon.flags());
        if (flags.length === 0) {
          yield* Effect.log("No flag rules: this machine's comment watch is not running, or it runs no experiment");
          return;
        }
        for (const line of flags.flatMap(flagLines)) yield* Effect.log(line);
      },
    }),
    on: turnFlag(true),
    off: turnFlag(false),
    split: Cli.choose({
      description: "give a flag's variants new shares of new conversations, in whole percents that add up to 100: `skill-sync flag split <flag> <variant>=<percent>…`; a variant left out gets none. Conversations already assigned keep their variant",
      *choices() { return (yield* flagsForTab).map((flag) => flag.flag); },
      next: (flag) => Cli.command({
        description: `give ${flag}'s variants new shares: <variant>=<percent>…`,
        flags: {},
        *run({ args }) {
          const parseShare = (arg: string): Option.Option<{ readonly variant: string; readonly percent: number }> =>
            Option.flatMap(Option.fromNullOr(/^([^=\s]+)=(\d+)$/.exec(arg)), (match) =>
              Option.all({
                variant: EffectArray.get(match, 1),
                percent: Option.map(EffectArray.get(match, 2), Number),
              }));
          const maybeSplit = args.length === 0 ? Option.none() : Option.all(args.map(parseShare));
          if (Option.isNone(maybeSplit)) {
            return yield* new Cli.CliError({ message: `usage: skill-sync flag split ${flag} <variant>=<percent>…, for example t3=50 custom=50`, exitCode: 2 });
          }
          yield* changeFlagRule({ kind: "split", flag, split: maybeSplit.value });
        },
      }),
    }),
  },

  upgrade: Cli.command({
    description: "upgrade skill-sync to the latest version with the package manager that installed it",
    flags: {},
    *run() {
      yield* pipe(upgrade({ packageName: name, maybeCommandPath: Option.none() }), Effect.mapError((message) => new UpgradeFailed({ message: `Upgrade failed: ${message}` })));
    },
  }),

  version: Cli.command({
    description: "print the version of skill-sync installed here",
    flags: {},
    *run() {
      yield* Effect.log(version);
    },
  }),
});

/**
 * Runs the CLI on the process's arguments. A command that fails prints why on stderr, alone, and exits 1; usage
 * errors are the library's (`Cli.CliError`, exit 2).
 */
export function runSkillSync() {
  return pipe(
    Cli.run(skillSync, { version }),
    Effect.catchTags({
      DaemonFailed: report,
      SkillNotOnThisMachine: report,
      FeedbackNotRead: report,
      FeedbackNotRetracted: report,
      GoogleLoginFailed: report,
      ReplyNotPosted: report,
      FlagNotChanged: report,
      UpgradeFailed: report,
    }),
  );
}


function report(error: { readonly message: string }): Effect.Effect<never, Cli.CliError, Stdio.Stdio> {
  return Effect.gen(function* () {
    const stdio = yield* Stdio.Stdio;
    yield* Effect.orDie(Stream.run(Stream.make(`${error.message}\n`), stdio.stderr()));
    return yield* new Cli.CliError({ message: error.message, exitCode: 1 });
  });
}

/** The word count `list` leads a skill's line with: none from a service that predates it. */
const wordsOf = (skill: ListedSkill): string => Option.match(Option.fromUndefinedOr(skill.words), {
  onNone: () => "",
  onSome: (maybeCount) => Option.match(Option.fromNullOr(maybeCount), {
    onNone: () => "no SKILL.md, ",
    onSome: (words) => `${words.toLocaleString()} words, `,
  }),
});

/**
 * Runs `use` against the daemon. If none is listening (stopped, or never started since the install) this
 * package's registered daemon is started and `use` is tried again for about ten seconds. Tab never comes here.
 */
function withDaemon<A>(use: (daemon: IDaemonControl) => Effect.fn.Return<A, DaemonError>): Effect.Effect<A, DaemonFailed, DaemonControl> {
  return Effect.gen(function* () {
    const daemon = yield* DaemonControl;
    const attempt = Effect.gen(() => use(daemon));
    return yield* pipe(
      attempt,
      Effect.catchTag("DaemonNotRunning", () => pipe(
        Effect.gen(() => daemon.startDaemon()),
        Effect.andThen(Effect.sleep(RETRY_INTERVAL)),
        Effect.andThen(Effect.retry(attempt, {
          schedule: Schedule.spaced(RETRY_INTERVAL),
          times: RETRIES,
          while: (error) => error._tag === "DaemonNotRunning",
        })),
        Effect.catchTag("DaemonNotRunning", (error) =>
          Effect.fail(new DaemonFailed({ message: `${error.message}. Reinstall skill-sync to register its daemon.` }))),
      )),
    );
  });
}

/**
 * The synced list for Tab: asked of the daemon, which must already be running, within a time limit, so Tab shows
 * why it has nothing to offer rather than hanging.
 */
const listForTab = daemonForTab((daemon) => daemon.listSyncedSkills());

const placesForTab = pipe(
  daemonForTab((daemon) => daemon.watching()),
  Effect.map(({ comments }) => comments.state === "watching" ? comments.places : []),
);

const flagsForTab = daemonForTab((daemon) => daemon.flags());

/** A flag rule as `skill-sync flag` prints it: its name, on or off and since when, then each variant's share, and why one cannot run here. */
function flagLines(flag: ShownFlag): ReadonlyArray<string> {
  const width = Math.max(...flag.split.map((share) => share.variant.length));
  return [
    `${flag.flag}  ${flag.on ? "on" : "off"} since ${new Date(flag.changedAt * 1000).toLocaleString()}`,
    ...flag.split.map(({ variant, percent }) => {
      const maybeReason = Option.map(
        EffectArray.findFirst(flag.unavailable, (entry) => entry.variant === variant),
        (entry) => entry.reason,
      );
      const suffix = Option.match(maybeReason, {
        onNone: () => "",
        onSome: (reason) => `  cannot run here, so its share goes to t3: ${reason}`,
      });
      return `  ${variant.padEnd(width)}  ${String(percent).padStart(3)}%${suffix}`;
    }),
  ];
}

/** `skill-sync flag on` or `off`, with Tab offering the running watch's flags. */
function turnFlag(on: boolean) {
  return Cli.choose({
    description: on
      ? "turn a switchable flag rule on"
      : "turn a switchable flag rule off",
    *choices() { return (yield* flagsForTab).map((flag) => flag.flag).filter((flag) => flag !== DISPATCH_FLAG); },
    next: (flag) => Cli.command({
      description: `turn ${flag} ${on ? "on" : "off"}`,
      flags: {},
      *run({ args }) {
        if (args.length !== 0) return yield* new Cli.CliError({ message: `usage: skill-sync flag ${on ? "on" : "off"} <flag>`, exitCode: 2 });
        if (flag === DISPATCH_FLAG) return yield* new FlagNotChanged({ message: `not changed: ${dispatchAlwaysOn}` });
        yield* changeFlagRule({ kind: "turn", flag, on });
      },
    }),
  });
}

/** Asks the daemon for a flag change and prints the rule as it reads now; a refusal prints why on stderr and exits 1. */
function* changeFlagRule(change: FlagChange) {
  const changed = yield* withDaemon((daemon) => daemon.changeFlag(change));
  if ("refused" in changed) return yield* new FlagNotChanged({ message: `not changed: ${changed.refused}` });
  for (const line of flagLines(changed.flag)) yield* Effect.log(line);
}

function daemonForTab<A>(use: (daemon: IDaemonControl) => Effect.fn.Return<A, DaemonError>) {
  return pipe(
    Effect.gen(function* () { return yield* use(yield* DaemonControl); }),
    Effect.timeoutOrElse({
      duration: TAB_TIME_LIMIT_SECONDS * 1000,
      orElse: () => Effect.fail(new DaemonFailed({ message: "the skill-sync daemon did not answer within " + TAB_TIME_LIMIT_SECONDS + " seconds" })),
    }),
  );
}

function pullWatch(action: "watch" | "unwatch") {
  return Cli.choose({
    description: (action === "watch" ? "watch" : "stop watching") + " open pull requests by an author in a repository (owner/name)",
    *choices() {
      const places = yield* placesForTab;
      return places.flatMap((place) => place.kind === "github-pull-requests" ? Option.toArray(Option.fromNullOr(place.repository)) : []);
    },
    next: (repository) => Cli.choose({
      description: "the GitHub author's login",
      *choices() {
        const places = yield* placesForTab;
        return places.flatMap((place) =>
          place.kind === "github-pull-requests"
          && Option.exists(Option.fromNullOr(place.repository), (repo) => repo.toLowerCase() === repository.toLowerCase())
            ? place.authors.flatMap(({ author }) => Option.toArray(Option.fromNullOr(author)))
            : []);
      },
      next: (author) => watchCommand({ action, kind: "pr", repository, author }),
    }),
  });
}

function watchByLink(kind: ByLinkKind) {
  const { linkOf, expected, platform, place } = BY_LINK[kind];
  return Cli.command({
    description: `watch the tagged comments on a ${platform} ${place}: \`skill-sync watch ${kind} <${place} link>\``,
    flags: {},
    *run({ args }) {
      const maybeLink = singleArg(args);
      if (Option.isNone(maybeLink)) return yield* new Cli.CliError({ message: `usage: skill-sync watch ${kind} <${place} link>`, exitCode: 2 });
      const found = linkOf(maybeLink.value);
      if (Option.isNone(found)) return yield* new Cli.CliError({ message: `expected ${expected}`, exitCode: 2 });
      yield* runWatchChange({ action: "watch", kind, link: found.value });
    },
  });
}

function unwatchByLink(kind: ByLinkKind) {
  const { linkOf, expected, platform, place } = BY_LINK[kind];
  return Cli.choose({
    description: `stop watching a ${platform} ${place} by link`,
    *choices() {
      return (yield* placesForTab).flatMap((place) => place.kind === kind ? [place.link] : []);
    },
    next: (link) => {
      const found = linkOf(link);
      return Option.isSome(found)
        ? watchCommand({ action: "unwatch", kind, link: found.value })
        : Cli.command({ description: `invalid ${place} link`, flags: {}, *run() { return yield* new Cli.CliError({ message: `expected ${expected}`, exitCode: 2 }); } });
    },
  });
}

function watchCommand(change: WatchChange) {
  return Cli.command({
    description: change.action === "watch" ? "add this comment watch" : "remove this comment watch",
    flags: {},
    *run({ args }) {
      if (args.length !== 0) return yield* new Cli.CliError({ message: "unexpected arguments: " + args.join(" "), exitCode: 2 });
      yield* runWatchChange(change);
    },
  });
}

/** What a watch change names, in the words the command prints. */
const changeTarget = (change: Exclude<WatchChange, { kind: "harness" }>): string => {
  if (change.kind === "jira" || change.kind === "linear" || change.kind === "github-projects") return change.link;
  if (change.kind === "figma") return "Figma file " + change.link;
  if (change.kind === "doc") return change.document;
  if (change.kind === "channel" || change.kind === "slack") return (change.kind === "slack" ? "Slack" : "Discord") + " channel " + change.channel;
  if (change.kind === "pr") return change.repository + " by " + change.author;
  return "Confluence page " + change.page + Option.match(Option.fromUndefinedOr(change.site), {
    onNone: () => "",
    onSome: (site) => " on " + site,
  });
};

function* runWatchChange(change: WatchChange) {
  const result = yield* withDaemon((daemon) => daemon.changeWatch(change));
  yield* Effect.log(change.kind === "harness"
    ? (result.changed ? "New conversations now go to harness " : "New conversations already go to harness ") + change.harness
    : change.action === "watch"
      ? (result.changed ? "Added watch for " : "Already configured to watch ") + changeTarget(change)
      : (result.changed ? "Removed watch for " : "No watch configured for ") + changeTarget(change));
  const maybeUnavailable = Option.fromNullOr(result.unavailable);
  if (Option.isSome(maybeUnavailable)) return yield* new DaemonFailed({ message: "The comment watch is inactive: " + maybeUnavailable.value });
}

function openBrowser(url: string): void {
  const command = process.platform === "darwin" ? "open"
    : process.platform === "win32" ? "cmd"
    : "xdg-open";
  const args = process.platform === "win32" ? ["/c", "start", "", url] : [url];
  // A machine with no desktop has no opener: the address printed above is how it signs in.
  const opener = spawn(command, args, { stdio: "ignore", detached: true });
  opener.on("error", () => {});
  opener.unref();
}
