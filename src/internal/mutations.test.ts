import { BunServices } from '@effect/platform-bun';
import { expect, test } from 'bun:test';
import { Effect, FileSystem, Option, pipe, Schema, Stream, type Array as Arr } from 'effect';
import { ChildProcess } from 'effect/process';
import { basename, join } from 'node:path';

interface Mutation {
  readonly before: string;
  readonly after: string;
  readonly mustFail: Arr.NonEmptyReadonlyArray<string>;
}

interface Guard {
  readonly module: string;
  readonly breaks: Arr.NonEmptyReadonlyArray<Mutation>;
}

const expires = 'what was marked is recent for its window, and no longer';
const guards: Arr.NonEmptyReadonlyArray<Guard> = [{
  module: 'comment-watch/recent',
  breaks: [
    { before: 'at > input.now - this.window', after: 'at >= input.now - this.window', mustFail: [expires] },
    {
      before: 'this.at.set(input.item, input.now);',
      after: 'this.at.delete(input.item);',
      mustFail: [expires, 'a mark forgets every one older than the window, so none is kept on'],
    },
  ],
}];

function applyBreak({ source, before, after }: { readonly source: string } & Pick<Mutation, 'before' | 'after'>) {
  const at = source.indexOf(before);
  if (before === '' || before === after || at < 0 || at !== source.lastIndexOf(before)) return Option.none();
  return Option.some(source.slice(0, at) + after + source.slice(at + before.length));
}

// A load error, timeout or exception in the right test is not an assertion failure.
const Report = Schema.Struct({
  testsuites: Schema.Struct({
    '@skipped': Schema.Literal('0'),
    '@failures': Schema.String,
    '@tests': Schema.String,
    testsuite: Schema.Struct({
      testcase: Schema.ArrayEnsure(Schema.Struct({
        '@name': Schema.NonEmptyString,
        skipped: Schema.optionalKey(Schema.Never),
        error: Schema.optionalKey(Schema.Never),
        failure: Schema.optionalKey(Schema.Struct({
          '@type': Schema.Literal('AssertionError'),
          '@message': Schema.String.check(Schema.isPattern(/^expect\(/)),
          '@uncaught': Schema.optionalKey(Schema.Never),
        })),
      })),
    }),
  }),
});

interface Copy {
  readonly module: string;
  readonly source: string;
  readonly mustFail: ReadonlyArray<string>;
}

interface Run {
  readonly xml: string;
  readonly exitCode: number;
  readonly mustFail: ReadonlyArray<string>;
}

const parseReport = Option.liftThrowable((xml: string) => Bun.XML.parse(xml));
function checkedTests({ xml, exitCode, mustFail }: Run) {
  const maybeReport = pipe(parseReport(xml), Option.flatMap(Schema.decodeUnknownOption(Report)));
  if (Option.isNone(maybeReport) || exitCode !== (mustFail.length === 0 ? 0 : 1)) return Option.none();
  const { testsuites } = maybeReport.value;
  const cases = testsuites.testsuite.testcase;
  const names = cases.map(row => row['@name']);
  const failed = cases.filter(row => row.failure !== undefined).map(row => row['@name']);
  if (testsuites['@tests'] !== String(names.length) || new Set(names).size !== names.length ||
      testsuites['@failures'] !== String(failed.length) ||
      failed.length !== mustFail.length || !failed.every(name => mustFail.includes(name))) return Option.none();
  return Option.some(names.toSorted());
}

// Copy only the dependency-free module and its own suite. The audit itself is never in the child runner's tree.
const runCopy = Effect.fn(function* ({ module, source, mustFail }: Copy) {
  const fs = yield* FileSystem.FileSystem;
  const cwd = yield* fs.makeTempDirectoryScoped({ prefix: 'skill-sync-mutation-' });
  const suite = `${basename(module)}.test.ts`;
  if (join(import.meta.dir, `${module}.test.ts`) === import.meta.path) return yield* Effect.fail('Cannot run mutation checks on themselves');
  yield* fs.writeFileString(join(cwd, `${basename(module)}.ts`), source);
  yield* fs.copyFile(join(import.meta.dir, `${module}.test.ts`), join(cwd, suite));
  const child = yield* ChildProcess.make(process.execPath, [
    'test', `./${suite}`, '--reporter=junit', '--reporter-outfile=report.xml',
  ], { cwd, env: { HOME: cwd }, stdin: 'ignore' });
  const output = yield* Stream.mkString(Stream.decodeText(child.all));
  const exitCode = yield* child.exitCode;
  const detail = `${suite} exited ${exitCode}. Expected failures: ${JSON.stringify(mustFail)}\n${output}`;
  const xml = yield* pipe(fs.readFileString(join(cwd, 'report.xml')), Effect.mapError(error => `${detail}\n${error}`));
  const maybeNames = checkedTests({ xml, exitCode, mustFail });
  if (Option.isNone(maybeNames)) return yield* Effect.fail(`${detail}\n${xml}`);
  return maybeNames.value;
}, Effect.scoped);

for (const { module, breaks } of guards) {
  test(`mutation checks for ${module}`, () => Effect.runPromise(pipe(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const source = yield* fs.readFileString(join(import.meta.dir, `${module}.ts`));
      const baseline = yield* runCopy({ module, source, mustFail: [] });
      for (const change of breaks) {
        const maybeSource = applyBreak({ source, ...change });
        if (Option.isNone(maybeSource)) return yield* Effect.fail(`Expected one distinct edit to ${module}: ${change.before}`);
        const names = yield* runCopy({ module, source: maybeSource.value, mustFail: change.mustFail });
        expect(names).toEqual(baseline);
      }
    }),
    Effect.timeout('15 seconds'),
    Effect.provide(BunServices.layer),
  )), 20_000);
}

test('a break must change exactly one occurrence, treating the replacement literally', () => {
  for (const before of ['', 'missing', 'aa', 'aaa']) {
    expect(applyBreak({ source: 'aaa', before, after: 'aaa' })).toEqual(Option.none());
  }
  expect(applyBreak({ source: 'abc', before: 'b', after: '$&' })).toEqual(Option.some('a$&c'));
});

test('only the declared assertion failures count, even when Bun exits unsuccessfully', () => {
  const report = (body: string) => `<testsuites tests="1" skipped="0" failures="1"><testsuite><testcase name="rule">${body}</testcase></testsuite></testsuites>`;
  const xml = report('<failure type="AssertionError" message="expect(received).toBe(expected)"/>');
  const run = { xml, exitCode: 1, mustFail: ['rule'] };
  const passing = { xml: report('').replace('failures="1"', 'failures="0"'), exitCode: 0 };
  expect(checkedTests({ ...passing, mustFail: [] })).toEqual(Option.some(['rule']));
  expect(checkedTests(run)).toEqual(Option.some(['rule']));
  for (const invalid of [
    { ...passing, mustFail: ['rule'] }, { ...run, mustFail: ['other'] }, { ...run, mustFail: ['rule', 'other'] },
    { ...run, exitCode: 0 }, { ...run, exitCode: 2 }, { ...run, xml: '<testsuites>' },
    { ...run, xml: report('<skipped/>') }, { ...run, xml: report('<failure type="TypeError" message="broken"/>') },
    { ...run, xml: xml.replace('<failure ', '<failure uncaught="true" ') },
    { ...run, mustFail: [], exitCode: 0 }, { ...run, xml: report('') },
  ]) expect(checkedTests(invalid)).toEqual(Option.none());
});
