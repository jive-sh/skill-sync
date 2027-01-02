import { afterAll, expect, test } from 'bun:test';
import { Effect } from 'effect';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { recordCaseSection, retireCase } from './cases';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'skill-refinement-cases-'));
afterAll(() => { fs.rmSync(root, { recursive: true, force: true }); });

test('recordCaseSection updates an object case file and rejects non-object JSON', async () => {
  const folder = path.join(root, 'sections');
  fs.mkdirSync(folder, { recursive: true });
  fs.writeFileSync(path.join(folder, 'case-01.json'), JSON.stringify({ id: 'case-01', his_question: 'q' }));
  fs.writeFileSync(path.join(folder, 'bad.json'), JSON.stringify('not-an-object'));

  const section = { skill: 'jive', label: 'jive § 1. Rules', by: 'Classify' as const, confidence: 0.9 };
  await Effect.runPromise(recordCaseSection({ folder, file: 'case-01.json', section }));
  expect(JSON.parse(fs.readFileSync(path.join(folder, 'case-01.json'), 'utf8'))).toEqual({
    id: 'case-01',
    his_question: 'q',
    section,
  });

  const error = await Effect.runPromise(Effect.flip(recordCaseSection({ folder, file: 'bad.json', section })));
  expect(error.reason).toContain('is not a JSON object');
});

test('retireCase moves the matching case file with retirement metadata and fails for unknown ids', async () => {
  const folder = path.join(root, 'active');
  const retiredFolder = path.join(root, 'retired');
  fs.mkdirSync(folder, { recursive: true });
  fs.writeFileSync(path.join(folder, 'non-object.json'), JSON.stringify(null));
  fs.writeFileSync(path.join(folder, 'case-01.json'), JSON.stringify({ id: 'case-01', his_question: 'first' }));
  fs.writeFileSync(path.join(folder, 'case-02.json'), JSON.stringify({ id: 'case-02', his_question: 'second' }));

  const retired = { by: '2026-12-01T00-00-00-item', at: '2026-12-01T00:00:00Z', quote: 'do this instead', contradicts: 0.92 };
  const moved = await Effect.runPromise(retireCase({ folder, retiredFolder, id: 'case-02', retired }));
  expect(moved).toBe('case-02.json');
  expect(fs.existsSync(path.join(folder, 'case-02.json'))).toBe(false);
  expect(JSON.parse(fs.readFileSync(path.join(retiredFolder, 'case-02.json'), 'utf8'))).toEqual({
    id: 'case-02',
    his_question: 'second',
    retired,
  });

  const missing = await Effect.runPromise(Effect.flip(retireCase({ folder, retiredFolder, id: 'case-99', retired })));
  expect(missing.reason).toContain('no case file holds case-99');
});
