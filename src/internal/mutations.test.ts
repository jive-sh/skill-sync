import { BunServices } from '@effect/platform-bun';
import { expect, test } from 'bun:test';
import { Data, Effect, FileSystem, Option, pipe, Schema, Stream, type Array as Arr } from 'effect';
import { ChildProcess } from 'effect/process';
import { dirname, join, relative, sep } from 'node:path';

interface Mutation {
  readonly before: string;
  readonly after: string;
  readonly mustFail: Arr.NonEmptyReadonlyArray<string>;
}

interface Guard {
  readonly module: string;
  readonly suite?: string;
  readonly breaks: Arr.NonEmptyReadonlyArray<Mutation>;
}

const expires = 'what was marked is recent for its window, and no longer';
const blockedTurn = 'a Blocked turn keeps both updates timed and cancels the pending check-in and the next request';
const resumedTurn = 'Discord keeps one start from launch through a Blocked turn, a provider switch and verified completion';
const guards: Arr.NonEmptyReadonlyArray<Guard> = [{
  module: 'comment-watch/progress',
  breaks: [
    {
      before: 'PROGRESS_REPORT_WITHIN_SECONDS = 2 * 60',
      after: 'PROGRESS_REPORT_WITHIN_SECONDS = 15 * 60',
      mustFail: ['a check-in holds at most three sentences in all, and the parent has two minutes to report one'],
    },
    {
      before: 'bullets.length !== 2 || !says(bullets[0], DONE_LABEL) || !says(bullets[1], REMAINING_LABEL)',
      after: 'bullets.length === 0',
      mustFail: [
        'a check-in of bullets without the labels is refused',
        'a check-in of the labels the other way round is refused',
        'a check-in of a label that says nothing is refused',
        'a check-in of a third bullet is refused',
      ],
    },
    {
      before: 'export const blockedRefusal = (words: string): string | null => {',
      after: "export const blockedRefusal = (words: string): string | null => { if (words !== '') return null;",
      mustFail: [
        'a Blocked report with no question is refused',
        'a Blocked report with no Done is refused',
        'a Blocked report with the labels the other way round is refused',
        'a Blocked report with a fourth bullet is refused',
        'a Blocked report with a statement in place of the question is refused',
        'a Blocked report with the options on one bullet is refused',
        'a Blocked report with one option is refused',
        'a Blocked report with no option recommended is refused',
        'a Blocked report with two options recommended is refused',
        'a Blocked report with options nested two deep is refused',
        'a Blocked report with a plan is refused',
      ],
    },
    {
      before: '\\n- ${answerWords(input.tag)}',
      after: '${answerWords(input.tag).slice(0, 0)}',
      mustFail: ['a Blocked post is its label, the parent’s bullets, and last the watch’s bullet on how an answer reaches the agent'],
    },
  ],
}, {
  module: 'comment-watch/worker',
  breaks: [
    {
      before: "if (worker.state !== 'completed')",
      after: "if (worker.state !== 'completed' && worker.state !== 'running')",
      mustFail: [
        'discord: a Blocked report from a running worker is refused',
        'slack: a Blocked report from a running worker is refused',
      ],
    },
    {
      before: 'const followUp = terminal && task.hasPendingChildRuns && thread.activeRunId !== null && thread.activeRunId === thread.latestRunId &&\n' +
        '    thread.activeRunId !== task.childRunId ? thread.activeRunId : null;',
      after: 'const followUp: string | null = null;',
      mustFail: [
        'discord: a follow-up run still running is the run the report is for, with its own state',
        'discord: a follow-up run still waiting on a request in the child is the run the report is for, with its own state',
        'slack: a follow-up run still running is the run the report is for, with its own state',
        'slack: a follow-up run still waiting on a request in the child is the run the report is for, with its own state',
      ],
    },
  ],
}, {
  module: 'comment-watch/style',
  breaks: [{
    before: 'judgedUpdateWords(whole)',
    after: '(whole.length > 0 ? whole : judgedUpdateWords(whole))',
    mustFail: ["an update's heading, its labels and the watch's own bullet are left out of what Jev judges; the parent's words are judged"],
  }],
}, {
  module: 'comment-watch/store/impl',
  suite: 'comment-watch/approval-recovery',
  breaks: [
    {
      before: "sort.purpose === 'reply' || (sort.purpose === 'progress' && fixedPost(sort) === null)",
      after: "sort.purpose === 'reply'",
      mustFail: [blockedTurn],
    },
    {
      before: 'if (!AT_WORK.includes(worker.state)) yield* this.endProgress({ key, at });',
      after: 'if (!AT_WORK.includes(worker.state) && at < 0) yield* this.endProgress({ key, at });',
      mustFail: [blockedTurn],
    },
    {
      before: 'previous.state !== worker.state && !reopens && !failedBeforeClaim',
      after: 'previous.state !== worker.state && !failedBeforeClaim',
      mustFail: [resumedTurn],
    },
    {
      before: 'claimed_at: reopens ? at : previous.claimedAt ?? claimedNow',
      after: 'claimed_at: previous.claimedAt ?? claimedNow',
      mustFail: [resumedTurn],
    },
  ],
}, {
  module: 'comment-watch/workflow/post',
  suite: 'comment-watch/workflow/post-authorization',
  breaks: [{
    before: 'if (post.fixed !== null)',
    after: "if (post.purpose === 'progress') return { verdict: 'passes', reasons: [], by: 'an update' } satisfies typeof Checked.Type;\n    if (post.fixed !== null)",
    mustFail: ['Check style sends back a failed check-in before publication', 'Check style sends back a failed Blocked post before publication'],
  }],
}, {
  module: 'comment-watch/recent',
  breaks: [
    { before: 'at > input.now - this.window', after: 'at >= input.now - this.window', mustFail: [expires] },
    {
      before: 'this.at.set(input.item, input.now);',
      after: 'this.at.delete(input.item);',
      mustFail: [expires, 'a mark forgets every one older than the window, so none is kept on'],
    },
  ],
}, {
  module: 'comment-watch/protocol',
  suite: 'comment-watch/source/explicit-tags',
  breaks: [{
    before: '.test(ownWords(input.text));',
    after: '.test(input.text);',
    mustFail: [
      'only explicitly tagged comments and replies reach the agent on a Google Doc',
      'only explicitly tagged comments and replies reach the agent on pull requests',
      'only explicitly tagged comments and replies reach the agent on a Figma file',
    ],
  }],
}, {
  module: 'comment-watch/source/google-doc/impl',
  suite: 'comment-watch/source/explicit-tags',
  breaks: [{
    before: 'isOrder({ text, tag: this.set.tag })',
    after: 'post.author?.me === true || isOrder({ text, tag: this.set.tag })',
    mustFail: ['only explicitly tagged comments and replies reach the agent on a Google Doc'],
  }],
}, {
  module: 'comment-watch/source/github-pull-requests/conversations',
  suite: 'comment-watch/source/explicit-tags',
  breaks: [{
    before: 'isOrder({ text: e.body, tag: input.tag })',
    after: 'isMe(e.author) || isOrder({ text: e.body, tag: input.tag })',
    mustFail: ['only explicitly tagged comments and replies reach the agent on pull requests'],
  }],
}, {
  module: 'comment-watch/source/github-pull-requests/impl',
  suite: 'comment-watch/source/explicit-tags',
  breaks: [{
    before: 'isOrder(words) && ordinaryRequest(words)',
    after: '(node.body.length > 0 || isOrder(words)) && ordinaryRequest(words)',
    mustFail: ['a GitHub notification adds a receipt only to a tagged request'],
  }],
}, {
  module: 'comment-watch/source/figma-file/impl',
  suite: 'comment-watch/source/explicit-tags',
  breaks: [{
    before: 'isOrder({ text: post.message, tag: this.set.tag })',
    after: 'post.user.id === input.me || isOrder({ text: post.message, tag: this.set.tag })',
    mustFail: ['only explicitly tagged comments and replies reach the agent on a Figma file'],
  }],
}, {
  module: 'comment-watch/source/confluence-page/impl',
  suite: 'comment-watch/source/confluence-page/confluence-page',
  breaks: [{
    before: 'isForTheAgent({ text: post.text, tag: this.set.tag })',
    after: 'mine || isForTheAgent({ text: post.text, tag: this.set.tag })',
    mustFail: [
      'the recorded draft reads as it is: its title, its editor link, and nothing new on the first listing',
      'a new comment that tags the agent is one event, with its thread so far; one without the tag is none',
      'a clanker APPROVED to a plan approves it, from the reviewer or anyone, and only the plan before it; a "yes", tagged or not, approves nothing',
      'a page that is not there is named missing, and what it holds once it is there is from before',
    ],
  }],
}, {
  module: 'comment-watch/source/discord-channel/messages',
  suite: 'comment-watch/source/discord-channel/discord-channel',
  breaks: [{
    before: 'mentionsBot(input) || isForTheAgent(',
    after: 'isReadable(input) || isForTheAgent(',
    mustFail: [
      'a channel watch respects a manual limited Message Content grant and its withdrawal',
      'a channel watch respects a manual approved Message Content grant and its withdrawal',
    ],
  }],
}, {
  module: 'comment-watch/source/slack-channel/messages',
  suite: 'comment-watch/source/slack-channel/sweep',
  breaks: [{
    before: '|| isForTheAgent({ text: wordsOf(input), tag: input.tag })',
    after: '|| input.message.thread_ts !== undefined || isForTheAgent({ text: wordsOf(input), tag: input.tag })',
    mustFail: ['a scheduled scan observes every page and unchanged thread, including a late vote past the first eight'],
  }],
}, {
  module: 'comment-watch/source/tickets',
  breaks: [{
    before: '!post.bot && isOrder({ text: post.text, tag })',
    after: '!post.bot && (post.mine || isOrder({ text: post.text, tag }))',
    mustFail: ['untagged ticket comments stay in the conversation without becoming requests'],
  }, {
    before: '!isOrder({ text: post.text, tag }) || ticket.takesRequests',
    after: '(!post.mine && !isOrder({ text: post.text, tag })) || ticket.takesRequests',
    mustFail: ['a ticket request must still address the configured tag at delivery'],
  }],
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
  readonly suite: string;
  readonly files: ReadonlyMap<string, string>;
  readonly packages: ReadonlyMap<string, string>;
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

class MutationError extends Data.TaggedError('MutationError')<{ readonly message: string }> {}

const isModulePath = Schema.is(Schema.String.check(Schema.isPattern(/^[\w-]+(?:[./][\w-]+)*$/)));
const scanner = new Bun.Transpiler({ loader: 'ts', target: 'bun' });
const resolveImport = ({ path, file }: { readonly path: string; readonly file: string }) => Effect.try({
  try: () => Bun.resolveSync(path, dirname(file)),
  catch: cause => new MutationError({ message: `Cannot resolve ${path} from ${file}: ${String(cause)}` }),
});

// Fakes also end in .test.ts. Ignore only their assertion and cleanup imports during the scan.
// The child gets each file verbatim, apart from the single declared mutation.
const fixtureImports = /^import\s*\{\s*(?:(?:expect|onTestFinished|spyOn)\s*,?\s*)+\}\s*from\s*['"]bun:test['"];?$/gm;
const importsOf = (source: string) => scanner.scan(source.replace(fixtureImports, '')).imports;

test('a fixture can use cleanup hooks but cannot hide a second suite', () => {
  expect(importsOf("import { onTestFinished } from 'bun:test';\nonTestFinished(() => {});")).toEqual([]);
  const suite = "import { expect, onTestFinished, test } from 'bun:test';\ntest('other', () => expect(1).toBe(1));";
  expect(importsOf(suite).map(item => item.path)).toContain('bun:test');
});

// Snapshot the selected suite once per guard, including cycles and re-exports.
const readSuite = Effect.fn(function* ({ module, suite = module }: Guard) {
  const fs = yield* FileSystem.FileSystem;
  if (!isModulePath(module) || !isModulePath(suite) || module.endsWith('.test')) {
    return yield* Effect.fail(new MutationError({ message: `Invalid mutation paths: ${module}, ${suite}` }));
  }
  const root = join(import.meta.dir, '../..');
  const target = join(import.meta.dir, `${module}.ts`);
  const entry = join(import.meta.dir, `${suite}.test.ts`);
  const installed = join(root, 'node_modules');
  const workspace = join(root, 'managed-runtime');
  const files = new Map<string, string>();
  const packages = new Map<string, string>();
  const pending = new Set([entry]);
  for (const file of pending) {
    const managed = dirname(file) === workspace && /\.(?:ts|js|json)$/.test(file);
    const internal = file.startsWith(import.meta.dir + sep) && /\.(?:ts|json)$/.test(file);
    if (file === import.meta.path || (!internal && !managed && file !== join(root, 'package.json')) ||
        (yield* fs.realPath(file)) !== file) {
      return yield* Effect.fail(new MutationError({ message: `Cannot isolate ${file} for ${suite}` }));
    }
    const source = yield* fs.readFileString(file);
    files.set(relative(root, file), source);
    if (file.endsWith('.json')) continue;
    // The Discord and Confluence fakes read JSON beside the helper at run time.
    if (file.endsWith('.test.ts')) {
      for (const folder of ['documented', 'recorded']) {
        const fixtures = join(dirname(file), folder);
        if (!(yield* fs.exists(fixtures))) continue;
        if ((yield* fs.realPath(fixtures)) !== fixtures) {
          return yield* Effect.fail(new MutationError({ message: `Cannot isolate fixtures in ${fixtures}` }));
        }
        for (const name of yield* fs.readDirectory(fixtures)) {
          if (name.endsWith('.json')) pending.add(join(fixtures, name));
        }
      }
    }
    const imports = yield* Effect.try({
      try: () => importsOf(source),
      catch: cause => new MutationError({ message: `Cannot scan ${file}: ${String(cause)}` }),
    });
    for (const { path } of imports) {
      if ((path === 'bun:test' || path === 'node:test') && file !== entry) {
        return yield* Effect.fail(new MutationError({ message: `${suite} imports another test module: ${file}` }));
      }
      if (path === 'bun' || path.startsWith('bun:') || path.startsWith('node:')) continue;
      if (path.startsWith('./') || path.startsWith('../')) {
        pending.add(yield* resolveImport({ path, file }));
        continue;
      }
      const name = /^((?:@[\w.-]+\/)?[\w-][\w.-]*)(?:\/[\w-][\w.-]*)*$/.exec(path)?.[1];
      if (name === undefined) return yield* Effect.fail(new MutationError({ message: `Unsupported import ${path} in ${file}` }));
      const workspaceLink = join(workspace, 'node_modules', name);
      const link = managed && (yield* fs.exists(workspaceLink)) ? workspaceLink : join(installed, name);
      const local = relative(root, link);
      if (packages.get(local)?.startsWith(installed + sep)) continue;
      const dependency = yield* fs.realPath(link);
      if (dependency === workspace) {
        // This package is a workspace link. Copy its entry points so the child never imports working source.
        pending.add(join(workspace, 'package.json'));
        pending.add(yield* resolveImport({ path, file }));
        packages.set(local, relative(dirname(link), workspace));
        continue;
      }
      if (!dependency.startsWith(installed + sep)) {
        return yield* Effect.fail(new MutationError({ message: `Package ${name} points outside installed dependencies: ${dependency}` }));
      }
      packages.set(local, dependency);
    }
  }
  const source = files.get(relative(root, target));
  if (source === undefined) return yield* Effect.fail(new MutationError({ message: `${suite} does not import ${module}` }));
  return { module: relative(root, target), suite: relative(root, entry), source, files, packages };
});

const runCopy = Effect.fn(function* ({ module, suite, files, packages, source, mustFail }: Copy) {
  const fs = yield* FileSystem.FileSystem;
  const cwd = yield* fs.makeTempDirectoryScoped({ prefix: 'skill-sync-mutation-' });
  for (const [path, contents] of files) {
    yield* fs.makeDirectory(dirname(join(cwd, path)), { recursive: true });
    yield* fs.writeFileString(join(cwd, path), path === module ? source : contents);
  }
  for (const [path, dependency] of packages) {
    yield* fs.makeDirectory(dirname(join(cwd, path)), { recursive: true });
    yield* fs.symlink(dependency, join(cwd, path));
  }
  yield* fs.writeFileString(join(cwd, 'bunfig.toml'), '[install]\nauto = "disable"\n');
  const child = yield* ChildProcess.make(process.execPath, [
    'test', `./${suite}`, '--reporter=junit', '--reporter-outfile=report.xml',
  ], { cwd, extendEnv: false, env: { HOME: cwd, TMPDIR: cwd }, stdin: 'ignore' });
  const output = yield* Stream.mkString(Stream.decodeText(child.all));
  const exitCode = yield* child.exitCode;
  const detail = `${suite} exited ${exitCode}. Expected failures: ${JSON.stringify(mustFail)}\n${output}`;
  const xml = yield* pipe(fs.readFileString(join(cwd, 'report.xml')), Effect.mapError(error => new MutationError({ message: `${detail}\n${error}` })));
  const maybeNames = checkedTests({ xml, exitCode, mustFail });
  if (Option.isNone(maybeNames)) return yield* Effect.fail(new MutationError({ message: `${detail}\n${xml}` }));
  return maybeNames.value;
}, Effect.scoped);

const checkGuard = Effect.fn(function* (guard: Guard) {
  const copy = yield* readSuite(guard);
  const baseline = yield* runCopy({ ...copy, mustFail: [] });
  for (const change of guard.breaks) {
    const maybeSource = applyBreak({ source: copy.source, ...change });
    if (Option.isNone(maybeSource)) {
      return yield* Effect.fail(new MutationError({ message: `Expected one distinct edit to ${guard.module}: ${change.before}` }));
    }
    const names = yield* runCopy({ ...copy, source: maybeSource.value, mustFail: change.mustFail });
    expect(names).toEqual(baseline);
  }
}, effect => pipe(effect, Effect.timeout('60 seconds'), Effect.provide(BunServices.layer)));

for (const guard of guards) {
  const label = guard.suite === undefined ? guard.module : `${guard.module} in ${guard.suite}`;
  test(`mutation checks for ${label}`, () => Effect.runPromise(checkGuard(guard)), 65_000);
}

// The suite imports ./key, which re-exports ../key. Flattening either path would change which file is tested.
test('an isolated suite catches a break in a transitive import with the same basename as its sibling', () =>
  Effect.runPromise(checkGuard({
    module: 'key',
    suite: 'comment-watch/protocol',
    breaks: [{
      before: 'input.id',
      after: 'input.id.toLowerCase()',
      mustFail: ['keys differ for ids that differ only in case, or in where they are'],
    }],
  })), 65_000);

test('a break must change exactly one occurrence, treating the replacement literally', () => {
  for (const before of ['', 'missing', 'aa', 'aaa']) {
    expect(applyBreak({ source: 'aaa', before, after: 'aaa' })).toEqual(Option.none());
  }
  expect(applyBreak({ source: 'abc', before: 'b', after: '$&' })).toEqual(Option.some('a$&c'));
});

test('a clean baseline must identify every assertion by a distinct test name', () => {
  const xml = '<testsuites tests="2" skipped="0" failures="0"><testsuite><testcase name="same"/><testcase name="same"/></testsuite></testsuites>';
  expect(checkedTests({ xml, exitCode: 0, mustFail: [] })).toEqual(Option.none());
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
