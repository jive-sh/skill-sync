import { expect, test } from "bun:test";
import { describeActivity, emptyReport, isQuiet } from "./file-sync";

test("emptyReport is quiet and describes no activity", () => {
  const report = emptyReport();
  expect(isQuiet(report)).toBe(true);
  expect(describeActivity(report)).toBe("");
});

test("describeActivity counts files per skill sorted by name and omits empty directions", () => {
  const report = {
    pulled: ["zeta/SKILL.md", "alpha/SKILL.md", "alpha/extra.md"],
    pushed: ["beta/SKILL.md"],
    deletedLocally: [],
    rejected: ["bad/../path"],
  };
  expect(isQuiet(report)).toBe(false);
  expect(describeActivity(report)).toBe("pulled 3 files: alpha 2, zeta 1; pushed 1 file: beta 1");
});
