/**
 * Validation for the one piece of untrusted input that becomes a filesystem path.
 *
 * Shared by the Worker and the daemon on purpose, and deliberately free of any Node import so the Worker
 * can bundle it. Both ends check: the server so one compromised client cannot poison what every machine
 * pulls, and the daemon because a server it does not control is not a thing to take paths from either.
 *
 * Without this, a pushed path of `../../.ssh/authorized_keys` is joined to the skills directory and
 * written wherever the daemon's user can write.
 */

import { Option } from "effect";

/** Long enough for any real nesting, short enough that nothing can be used to exhaust anything. */
const MAX_LENGTH = 512;

export function invalidPathReasonOption(path: string): Option.Option<string> {
  if (path.length === 0 || path.length > MAX_LENGTH) return Option.some("path is empty or too long");
  if (path.includes("\0")) return Option.some("path contains a null byte");
  if (path.includes("\\")) return Option.some("path must use forward slashes");
  if (path.startsWith("/")) return Option.some("path must be relative");
  // A Windows drive letter is absolute on the machine that matters even though it has no leading slash.
  if (/^[A-Za-z]:/.test(path)) return Option.some("path must be relative");

  for (const segment of path.split("/")) {
    if (segment === "") return Option.some("path has an empty segment");
    if (segment === "." || segment === "..") return Option.some("path must not contain . or .. segments");
  }
  return Option.none();
}

export function invalidPathReason(path: string): string | undefined {
  return Option.getOrUndefined(invalidPathReasonOption(path));
}

export function isValidPath(path: string): boolean {
  return Option.isNone(invalidPathReasonOption(path));
}
