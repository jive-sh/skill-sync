import { afterEach, expect, test } from 'bun:test';
import { Array as EffectArray, Option } from 'effect';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ICommentRouterTransport } from '../comment-router';
import { briefPrompt, draftBrief, draftBriefOption } from './brief';
import type { Job } from './engine';
import { prSettings, type PrSettings, type Rule } from './settings';

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const tempHome = () => {
  const home = mkdtempSync(join(tmpdir(), 'pr-watch-brief-'));
  dirs.push(home);
  return home;
};

const baseRule: Rule = {
  id: 'work',
  organization: 'acme',
  needsMyReview: true,
  needsTeamReview: false,
  intakeChannels: [],
  destination: 'reviews',
  onFirstRun: 'recordExisting',
  brief: { skill: 'pr-brief', harness: 't3' },
  draftReview: false,
};

const baseSettings: PrSettings = prSettings(
  { pullRequestWatch: { pollSeconds: 60, rules: [baseRule] } },
  {
    channels: [{ id: 'reviews', kind: 'slack-channel', channel: 'CREVIEWS' }],
    harnesses: { t3: { kind: 't3', project: 'project' } },
  },
);

const makeJob = (rule: Rule = baseRule): Job => ({
  rule,
  key: 'job-1',
  signal: new AbortController().signal,
  pr: {
    number: 7,
    repository: 'acme/repo',
    url: 'https://github.com/acme/repo/pull/7',
    title: 'Fix race',
    head: 'deadbeef',
  },
});

test('briefPrompt uses built-in instructions for missing pr-brief skill and reads custom SKILL.md', () => {
  const home = tempHome();
  const fallback = briefPrompt(home, makeJob());
  expect(fallback).toContain('Write a short PR brief for a reviewer');
  expect(fallback).toContain('https://github.com/acme/repo/pull/7 at commit deadbeef');

  const customDir = join(home, '.claude', 'skills', 'custom-brief');
  mkdirSync(customDir, { recursive: true });
  writeFileSync(join(customDir, 'SKILL.md'), 'Custom review rubric');
  const custom = briefPrompt(home, makeJob({ ...baseRule, brief: { skill: 'custom-brief', harness: 't3' } }));
  expect(custom).toContain('Custom review rubric');
});

test('draftBriefOption dispatches once, deduplicates via receipt, reads trimmed brief, and rejects empty brief', async () => {
  const home = tempHome();
  const sent: Array<Parameters<ICommentRouterTransport['send']>[0]> = [];
  const transport: ICommentRouterTransport = {
    *send(request) {
      yield* request.delivery.beforeSend;
      sent.push(request);
    },
  };
  const job = makeJob();

  const first = await draftBriefOption({ home, job, settings: baseSettings, transport });
  expect(Option.isNone(first)).toBe(true);
  expect(sent).toHaveLength(1);

  const second = await draftBrief({ home, job, settings: baseSettings, transport });
  expect(Option.isNone(Option.fromNullOr(second))).toBe(true);
  expect(sent).toHaveLength(1);

  const outputPath = Option.getOrThrow(Option.flatMap(EffectArray.head(sent), s =>
    Option.flatMap(Option.fromNullOr(s.delivery.message.match(/renaming it to (.+\.md) with permissions/)), m => EffectArray.get(m, 1)),
  ));

  writeFileSync(outputPath, '   \n\t  ', { mode: 0o600 });
  await expect(draftBriefOption({ home, job, settings: baseSettings, transport })).rejects.toThrow('Empty PR brief');

  writeFileSync(outputPath, '  • Concrete summary  \n', { mode: 0o600 });
  const ready = await draftBriefOption({ home, job, settings: baseSettings, transport });
  expect(ready).toEqual(Option.some('• Concrete summary'));
  expect(await draftBrief({ home, job, settings: baseSettings, transport })).toBe('• Concrete summary');
});

test('draftBriefOption throws when the rule references an undefined harness', async () => {
  const home = tempHome();
  const transport: ICommentRouterTransport = {
    *send(request) {
      yield* request.delivery.beforeSend;
    },
  };
  const brokenSettings: PrSettings = { ...baseSettings, harnesses: {} };
  await expect(draftBriefOption({ home, job: makeJob(), settings: brokenSettings, transport }))
    .rejects.toThrow('Unknown PR Watch harness t3');
});
