import { existsSync, watch, type FSWatcher } from "node:fs";
import { basename, dirname } from "node:path";
import { Array as EffectArray, Effect, Option, String as EffectString } from "effect";
import { readMachineSettings } from "./machine-jsonc";
import { readPrSettings } from "./watch-settings";
import { readInferenceSubscriptions, SUBSCRIPTIONS_KEY } from "./writer/subscriptions";

/**
 * THE SETTINGS FILE, FOLLOWED WHILE THE DAEMON RUNS. A person or an agent configures the daemon by editing
 * `~/.jive/skill-sync.jsonc`, so its behaviour follows the file, not a copy taken when it started. The watches read their
 * settings each time they start, so a change to those restarts them, as a watch command does. A setting only the daemon's
 * start reads is named in the log with when it takes effect. A file the daemon could not start on leaves everything on
 * the settings it had, and the log says why.
 */

/** The settings the watches read each time they start (`restartWatches`): comment watch, PR Watch and the harness commands. */
const READ_BY_THE_WATCHES = ["commentWatch", "harnesses", "pullRequestWatch", SUBSCRIPTIONS_KEY] as const;

/** The settings read only when the daemon starts, each with what reads it. */
const READ_AT_START = [
  { key: "endpoint", by: "sync and sign-in" },
  { key: "exclude", by: "sync" },
  // Comment watch and PR Watch read it again when they restart; skill refinement reads it once, as it starts.
  { key: SUBSCRIPTIONS_KEY, by: "skill refinement" },
] as const;

/** What differs between the file now and what the daemon runs on: what restarting the watches applies, and what waits for the next start. */
export interface SettingsChange {
  readonly forTheWatches: ReadonlyArray<string>;
  readonly atNextStart: ReadonlyArray<{ readonly key: string; readonly by: string }>;
}

/**
 * What changed, against what the watches last read (`applied`) and what the daemon read when it started (`atStart`). A
 * comment or a key no part of the daemon reads changes nothing. Pure.
 */
export const settingsChange = (input: {
  readonly applied: Record<string, unknown>;
  readonly atStart: Record<string, unknown>;
  readonly now: Record<string, unknown>;
}): SettingsChange => {
  const differs = (from: Record<string, unknown>, key: string) => JSON.stringify(from[key]) !== JSON.stringify(input.now[key]);
  return {
    forTheWatches: READ_BY_THE_WATCHES.filter((key) => differs(input.applied, key)),
    atNextStart: READ_AT_START.filter(({ key }) => differs(input.atStart, key)),
  };
};

/** The one line a change logs, or none where it changed nothing the daemon reads. Pure. */
export const describeSettingsChange = (input: { readonly file: string; readonly change: SettingsChange }): Option.Option<string> => {
  const named = (names: ReadonlyArray<string>): string =>
    Option.match(EffectArray.last(names), {
      onNone: () => "",
      onSome: (last) => [names.slice(0, -1).join(", "), last].filter((part) => !EffectString.isEmpty(part)).join(" and "),
    });
  const { forTheWatches, atNextStart } = input.change;
  const parts = [
    ...(forTheWatches.length === 0 ? [] : [`restarted the watches on its new ${named(forTheWatches)}`]),
    ...(atNextStart.length === 0 ? [] : [
      `${named(atNextStart.map(({ key, by }) => `${key} (read by ${by})`))} ${atNextStart.length === 1 ? "takes" : "take"} effect when the daemon restarts`,
    ]),
  ];
  return parts.length === 0 ? Option.none() : Option.some(`${input.file} changed: ${parts.join("; ")}`);
};

/**
 * Watches the settings file and calls `onSettled` `settleMs` after its last change. It watches the file's folder, not the
 * file: an editor, and the daemon's own watch commands, replace the file by renaming another over it, and a watch on the
 * replaced file would hear nothing after that. A change whose name the platform does not report is treated as the file's.
 */
export function watchSettingsFile(input: { readonly file: string; readonly settleMs: number; readonly onSettled: () => void }): FSWatcher {
  let maybeSettle = Option.none<ReturnType<typeof setTimeout>>();
  return watch(dirname(input.file), (_event, filename) => {
    const maybeFilename = Option.fromNullishOr(filename);
    if (Option.isSome(maybeFilename) && maybeFilename.value !== basename(input.file)) return;
    if (Option.isSome(maybeSettle)) clearTimeout(maybeSettle.value);
    maybeSettle = Option.some(setTimeout(input.onSettled, input.settleMs));
  });
}

/**
 * Applies the settings file to the running daemon (`reload`), by `restartWatches`, the daemon's own, which the watch commands
 * use too. The daemon calls `started` once the daemon and its watches have read the file, and `restartWatches` calls
 * `restarted` each time they read it again: a change the daemon made itself, through a watch command, is then found
 * already applied and restarts nothing.
 */
export function settingsReload(input: {
  readonly file: string;
  /** Why the daemon could not start on the file as it is now (`settingsProblem`), or undefined when it could. */
  readonly startProblem: () => string | undefined;
  readonly restartWatches: () => Promise<void>;
}) {
  const read = (): Option.Option<Record<string, unknown>> => {
    const result = Effect.runSync(Effect.result(readMachineSettings(input.file)));
    return result._tag === "Success" ? Option.some(result.success) : Option.none();
  };
  let maybeAtStart = Option.none<Record<string, unknown>>();
  let maybeApplied = Option.none<Record<string, unknown>>();

  /** The file as it is now, or why the daemon could not use it: what its next start would refuse, or what the restarted watches would. */
  const usable = Effect.gen(function* () {
    // `startProblem` writes a template where there is no file, which would hide that the file was deleted.
    if (!existsSync(input.file)) return yield* Effect.fail("it is gone");
    const maybeAtStartProblem = Option.fromUndefinedOr(input.startProblem());
    if (Option.isSome(maybeAtStartProblem)) return yield* Effect.fail(maybeAtStartProblem.value);
    // `restartWatches` refuses only what comment watch cannot use: it would restart PR Watch on rules, and every watch on subscriptions, they cannot use.
    yield* readPrSettings(input.file);
    yield* readInferenceSubscriptions(input.file);
    return yield* readMachineSettings(input.file);
  });

  return {
    started(): void {
      maybeAtStart = read();
      maybeApplied = maybeAtStart;
    },
    restarted(): void {
      maybeApplied = read();
    },
    /** Run after the daemon's other settings edits, never beside one. */
    async reload(): Promise<void> {
      const now = await Effect.runPromise(Effect.result(usable));
      if (now._tag === "Failure") {
        console.error(`${input.file} changed, but the daemon cannot use it, so it keeps the settings it had: ${now.failure}`);
        return;
      }
      // A reading the daemon never got (the file could not be read just then) counts as different in every setting.
      const change = settingsChange({
        applied: Option.getOrElse(maybeApplied, () => ({})), atStart: Option.getOrElse(maybeAtStart, () => ({})), now: now.success,
      });
      if (change.forTheWatches.length > 0) await input.restartWatches();
      const maybeLine = describeSettingsChange({ file: input.file, change });
      if (Option.isSome(maybeLine)) console.log(maybeLine.value);
    },
  };
}
