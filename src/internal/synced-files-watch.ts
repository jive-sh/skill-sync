import { watch, type FSWatcher } from "node:fs";
import { Option } from "effect";
import { isNeverUploaded } from "./config";

/**
 * Watches a synced folder and calls `onSettled` `settleMs` after the last change to a path the sync may upload, so an edit
 * is synced soon after it is made. A change the sync never uploads (`isNeverUploaded`), such as skill refinement's
 * databases under a skill's `.local` or Claude's own `synced` skills, starts nothing: a cycle for it would only ask the
 * service for files, and those writes come every few seconds. A change whose path the platform does not report is treated
 * as one that may be uploaded.
 */
export function watchSyncedFiles(input: {
  readonly folder: string;
  readonly exclude: ReadonlyArray<string>;
  readonly settleMs: number;
  readonly onSettled: () => void;
}): FSWatcher {
  let maybeSettle = Option.none<ReturnType<typeof setTimeout>>();
  return watch(input.folder, { recursive: true }, (_event, filename) => {
    const maybeFilename = Option.fromNullishOr(filename);
    if (Option.isSome(maybeFilename) && isNeverUploaded({ relativePath: maybeFilename.value, exclude: input.exclude })) return;
    if (Option.isSome(maybeSettle)) clearTimeout(maybeSettle.value);
    maybeSettle = Option.some(setTimeout(input.onSettled, input.settleMs));
  });
}
