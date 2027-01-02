import { expect, test } from "bun:test";
import { Option } from "effect";
import { invalidPathReason, invalidPathReasonOption, isValidPath } from "./path";

test("valid relative paths produce none and pass isValidPath", () => {
  for (const path of ["jive/SKILL.md", "my-skill/scripts/run.sh", "a"]) {
    expect(invalidPathReasonOption(path)).toEqual(Option.none());
    expect(Option.isNone(Option.fromUndefinedOr(invalidPathReason(path)))).toBe(true);
    expect(isValidPath(path)).toBe(true);
  }
});

test.each([
  { name: "empty path", path: "", reason: "path is empty or too long" },
  { name: "overly long path", path: "a".repeat(513), reason: "path is empty or too long" },
  { name: "null byte", path: "jive/a\0b", reason: "path contains a null byte" },
  { name: "backslash", path: "jive\\SKILL.md", reason: "path must use forward slashes" },
  { name: "leading slash", path: "/etc/passwd", reason: "path must be relative" },
  { name: "Windows drive letter", path: "C:foo/bar", reason: "path must be relative" },
  { name: "empty segment", path: "jive//SKILL.md", reason: "path has an empty segment" },
  { name: "dot segment", path: "jive/./SKILL.md", reason: "path must not contain . or .. segments" },
  { name: "parent segment", path: "../../.ssh/authorized_keys", reason: "path must not contain . or .. segments" },
])("rejects $name with $reason", ({ path, reason }) => {
  expect(invalidPathReasonOption(path)).toEqual(Option.some(reason));
  expect(invalidPathReason(path)).toBe(reason);
  expect(isValidPath(path)).toBe(false);
});
