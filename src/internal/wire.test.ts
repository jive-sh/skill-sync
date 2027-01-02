import { expect, test } from "bun:test";
import { Option } from "effect";
import {
  figmaSignInState, isSlackTokens, machineKeyOfFigmaSignInState, machineKeyOfFigmaSignInStateOption,
  parseWorkflowId, parseWorkflowIdOption, skillOf,
} from "./wire";

const MACHINE_KEY = `B${"A".repeat(86)}`;
const NONCE = "B".repeat(43);

test("parseWorkflowIdOption and parseWorkflowId parse valid IDs and reject invalid ones", () => {
  expect(parseWorkflowIdOption("panda.pr-watch")).toEqual(Option.some({ machineId: "panda", workflow: "pr-watch" }));
  expect(parseWorkflowId("panda.pr-watch")).toEqual({ machineId: "panda", workflow: "pr-watch" });

  for (const invalid of ["panda", "panda.", ".pr-watch", "Panda.pr-watch", "panda.pr.watch"]) {
    expect(parseWorkflowIdOption(invalid)).toEqual(Option.none());
    expect(Option.isNone(Option.fromUndefinedOr(parseWorkflowId(invalid)))).toBe(true);
  }
});

test("skillOf returns the top-level directory segment", () => {
  expect(skillOf("jive/SKILL.md")).toBe("jive");
  expect(skillOf("solo")).toBe("solo");
  expect(skillOf("")).toBe("");
});

test("machineKeyOfFigmaSignInStateOption extracts valid machine keys and rejects malformed states", () => {
  const valid = figmaSignInState({ machineKey: MACHINE_KEY, nonce: NONCE });
  expect(machineKeyOfFigmaSignInStateOption(valid)).toEqual(Option.some(MACHINE_KEY));
  expect(machineKeyOfFigmaSignInState(valid)).toBe(MACHINE_KEY);

  for (const bad of ["", "not-a-state", `${MACHINE_KEY}.short`, `A${"A".repeat(86)}.${NONCE}`]) {
    expect(machineKeyOfFigmaSignInStateOption(bad)).toEqual(Option.none());
    expect(Option.isNone(Option.fromNullOr(machineKeyOfFigmaSignInState(bad)))).toBe(true);
  }
});

test("isSlackTokens validates both botToken and userToken shapes", () => {
  expect(isSlackTokens({ botToken: `xoxb-${"a".repeat(24)}`, userToken: `xoxp-${"b".repeat(24)}` })).toBe(true);
  expect(isSlackTokens(Option.getOrNull(Option.none()))).toBe(false);
  expect(isSlackTokens("xoxb")).toBe(false);
  expect(isSlackTokens({ botToken: `xoxb-${"a".repeat(24)}` })).toBe(false);
  expect(isSlackTokens({ botToken: "xoxb-short", userToken: `xoxp-${"b".repeat(24)}` })).toBe(false);
  expect(isSlackTokens({ botToken: `xoxp-${"a".repeat(24)}`, userToken: `xoxp-${"b".repeat(24)}` })).toBe(false);
});
