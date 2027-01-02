import { FakeProject } from "../source/github-projects/github-projects.test";
/**
 * Find, Deliver and Post on the real engine and platform storage in a scratch folder, over fakes of each service: the same
 * tests for every kind of place. A restart is a second service on the same folder.
 */
import { afterAll, afterEach, expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { Array as EffectArray, Effect, Option } from 'effect';
import fs from 'node:fs';
import path from 'node:path';
import { FakeJev } from '../fakes/fake-jev.test';
import { beforeMigrations } from '../fakes/opened-store.test';
import { FakeT3 } from '../fakes/fake-t3.test';
import { FakeWriter, refinementIntake } from '../fakes/fake-writer.test';
import { PLACES, docPlace, figmaPlace, pullsPlace, TAG, type Place } from '../fakes/places.test';
import { keyOf } from '../key';
import { acknowledgementLine, RESOLVING, SETTLED_REPLY } from '../protocol';
import { handOver, IN_SETTLED_DISCUSSION } from '../replies';
import { MODEL_MISSING_FAILURE, MODEL_RULE } from '../style';
import { withModel } from '../fakes/model-line.test';
import { workflowDirectory } from '../../workflows';
import { watchDatabase, watchHeld } from '../paths';
import { experimentVariants, FIND_EVERY_SECONDS, makeCommentWatch, NO_SUBSCRIPTION, startedCommentWatch, type CommentWatch, type ExperimentVariant, type Replied } from '../service';
import { WRITER_AVAILABILITY_DEFAULTS, WriterError, type InferenceSubscription } from '../../writer/interface';
import { liveWritersOption } from '../../writer/live';
import { selectWriter, type WriterSelection } from '../../writer/selection';
import { ConfluencePageSource } from '../source/confluence-page/impl';
import { DRAFT, FakeSite, SITE, SOMEONE } from '../source/confluence-page/fake-site.test';
import { NO_NEW_SINCE_OPTIONS, type ICommentSource } from '../source/interface';
import { KEPT_OPEN } from '../source/kept-open';
import { postedFiles, postedText } from '../../slack/api';
import { CHANNEL, FakeSlack, MENTION } from '../source/slack-channel/fake-slack.test';
import { watchedPlace } from '../watched';
import type { HandOverFeedback } from './feedback';

const head = <A>(items: ReadonlyArray<A>): A => Option.getOrThrow(EffectArray.head(items));
const last = <A>(items: ReadonlyArray<A>): A => Option.getOrThrow(EffectArray.last(items));
const at = <A>(items: ReadonlyArray<A>, index: number): A => Option.getOrThrow(EffectArray.get(items, index));
const findOrThrow = <A>(items: ReadonlyArray<A>, predicate: (item: A) => boolean): A =>
  Option.getOrThrow(EffectArray.findFirst(items, predicate));
const noValue = Option.getOrNull(Option.none());
const noUndefined = Option.getOrUndefined(Option.none());

const root = path.join(import.meta.dir, '../../../../.synctest', `comment-watch-${Date.now().toString(36)}`);
type Watch = Awaited<ReturnType<typeof makeCommentWatch>>;
const open: Watch[] = [];
/** How far the watch's clock is ahead of this machine's, in seconds. */
let ahead = 0;
afterEach(async () => {
  ahead = 0;
  while (open.length > 0) await stop(head(open));
}, 30_000);
afterAll(() => { fs.rmSync(root, { recursive: true, force: true }); });

let folders = 0;
const folderFor = () => { folders += 1; return path.join(root, String(folders)); };
const watchOn = async (input: {
  readonly folder: string; readonly sources: ReadonlyArray<ICommentSource>; readonly told: FakeT3; readonly jev?: FakeJev;
  readonly writer?: FakeWriter; readonly handOverFeedback?: HandOverFeedback; readonly variants?: ReadonlyArray<ExperimentVariant>;
}): Promise<Watch> => {
  const watch = await makeCommentWatch({
    ...input, t3Project: 'project',
    jev: Option.getOrElse(Option.fromUndefinedOr(input.jev), () => new FakeJev()),
    tag: TAG, now: () => Date.now() / 1000 + ahead,
    writer: Option.getOrElse(Option.fromUndefinedOr(input.writer), () => new FakeWriter()),
    writerModel: 'fake:.fake (fake-model)',
    handOverFeedback: Option.getOrElse(Option.fromUndefinedOr(input.handOverFeedback), () => refinementIntake(path.join(input.folder, 'refinement')).handOver),
  });
  // Its agents follow the style guide and name their model, except where a test hands words over as written.
  const named: Watch = { ...watch, reply: (words) => watch.reply({ ...words, text: withModel(words.text) }) };
  asWritten.set(named, watch.reply);
  open.push(named);
  await named.runtime.runPromise(Effect.void);
  return named;
};
/** Each watch's reply as the service takes it, for words that name no model. */
const asWritten = new WeakMap<Watch, Watch['reply']>();
/** Ends it as a restart does: the next service opens the same folder. */
const stop = async (watch: Watch) => { open.splice(open.indexOf(watch), 1); await watch.runtime.dispose(); };

const rows = <A>(folder: string, sql: string): ReadonlyArray<A> => {
  const db = new Database(watchDatabase(folder), { readonly: true });
  try { return db.query(sql).all() as ReadonlyArray<A>; } finally { db.close(); }
};
/** How many records of a step have ended: none before the platform's first write makes its tables. */
const ended = (folder: string, step: string) => (rows(folder, "SELECT 1 FROM sqlite_master WHERE name = 'step_runs'").length === 0 ? 0 : head(rows<{ n: number }>(folder, `SELECT COUNT(*) AS n FROM step_runs WHERE step = '${step}' AND outcome IS NOT NULL`)).n);
const until = async (what: string, done: () => boolean | Promise<boolean>) => {
  for (let waited = 0; !(await done()); waited += 20) { if (waited > 20_000) throw new Error(`waited 20 s for ${what}`); await Bun.sleep(20); }
};
const idle = (watch: Watch, workflow: string) => until(`${workflow} to end`, async () => await Effect.runPromise(watch.platform.storage.engine.runningRuns(workflow)) === 0);
/** One turn of Find, waited for to its run's end and to that of the delivery it set off. */
const find = async (folder: string, watch: Watch) => {
  const before = ended(folder, 'Find');
  // A turn is a millisecond: the next is another.
  await Bun.sleep(2);
  await watch.find();
  await until('a Find to end', () => ended(folder, 'Find') > before);
  await idle(watch, 'Find comments');
  await deliver(watch);
};
const deliver = async (watch: Watch) => { await idle(watch, 'Deliver comments'); await watch.deliver(); await idle(watch, 'Deliver comments'); };
const post = async (watch: Watch) => { await watch.post(); await idle(watch, 'Post reply'); };
const lastFind = (folder: string) => head(rows<{ outcome: string; reason: string }>(folder, "SELECT outcome, reason FROM step_runs WHERE step = 'Find' AND outcome IS NOT NULL ORDER BY id DESC LIMIT 1"));
const keyOfComment = (t3: FakeT3) => last(t3.keys());
const ANSWER = '- I can read messages in this channel.';
const RENAME_PLAN = '**Plan**\n- I will rename the tab.';
const SUGGEST_TITLE = 'To suggest one with any reply, an answer or a plan, use a JSON file {"text":"<your reply>\\nModel: <your model ID>","threadTitle":"…"} instead of plain text.';
const KEPT = 'kept: its source does not change this title';
const TOO_LONG = 'The suggested title has 5 words. Shorten it to 3 or fewer words or omit the title and resubmit.';
/** One run of Settle plan, waited for until every settle signal has its outcome. */
const settleAll = async (folder: string, watch: Watch) => {
  await until('every settle signal acted on', async () => {
    await watch.settle();
    await idle(watch, 'Settle plan');
    // Slack waits before it deletes a thread: that time passes here at once.
    const { left, resume } = head(rows<{ left: number; resume: number }>(folder, 'SELECT COUNT(*) AS left, COALESCE(MIN(COALESCE(resume_at, 0)), 0) AS resume FROM comment_settle_signals WHERE finished_at IS NULL'));
    ahead += Math.max(0, resume - (Date.now() / 1000 + ahead));
    return left === 0;
  });
  await idle(watch, 'Settle plan');
};
/** One run of Review thread title, waited for until every suggestion has its outcome. */
const reviewTitles = async (folder: string, watch: Watch) => {
  await watch.reviewTitle();
  await until('every title reviewed', () => head(rows<{ n: number }>(folder, 'SELECT COUNT(*) AS n FROM comment_title_suggestions WHERE finished_at IS NULL')).n === 0);
  await idle(watch, 'Review thread title');
};
/** Hands words over, and waits for the run that posts them. */
const give = async (watch: Watch, key: string, text: string): Promise<Replied> => {
  try { return await watch.reply({ key, text }); } finally { await idle(watch, 'Post reply'); }
};

test('the activity view reads independent queues and runs without exporting the conversation', async () => {
  const folder = folderFor();
  const watch = await watchOn({ folder, told: new FakeT3(), sources: [docPlace().source()] });
  await find(folder, watch);
  const { platform } = watch;
  const directory = workflowDirectory('test', [{ platform, events: [] }]);
  const request = { type: 'workflowActivityRequest', id: 'active', workflow: 'Post reply' };
  const items = Array.from({ length: 600 }, (_, i) => 'private content ' + i);
  await Effect.runPromise(platform.tasks.recordListing({
    workflow: request.workflow, work: { lines: [{ label: 'private queue', items }], waits: [] }, everyItem: false,
  }));
  const workflows = platform.steps.declaredWorkflows().filter(d => !d.system);
  expect(workflows).toHaveLength(9);
  for (const declaration of workflows) {
    const frame = Option.getOrThrow(Option.fromUndefinedOr(await directory.activityMessage({ ...request, workflow: declaration.name })));
    expect(Buffer.byteLength(frame)).toBeLessThanOrEqual(65_536);
    expect(frame).not.toContain('private content');
    expect(frame).not.toContain('private queue');
    expect(frame).not.toContain('fake:');
    const result = JSON.parse(frame);
    expect(result.type).toBe('workflowActivity');
    expect(result.workflow.inputs.length).toBeGreaterThan(0);
    if (declaration.name === 'Comment watch') {
      expect(Option.fromNullOr(result.runtime.workflow.windows[1].completed)).toEqual(Option.none());
      expect(result.runtime.steps['Find comments'].windows[1].completed).toBe(1);
      expect(result.runtime.steps['Find comments'].windows[1]).not.toHaveProperty('finishedThrough');
      expect(result.runtime.steps['Post reply'].queued.length).toBeGreaterThan(0);
      expect(result.workflow.steps).not.toContainEqual(expect.objectContaining({ kind: 'subworkflow' }));
    }
    if (declaration.name === request.workflow) {
      expect(result.runtime.workflow.queuedCount).toBe(items.length);
      expect(result.runtime.steps.Pick.queuedCount).toBe(items.length);
      expect(result.runtime.workflow.queued.length).toBeLessThan(items.length);
      expect(result.runtime.workflow.queued[0].since).toBeGreaterThan(0);
      expect(result.runtime.workflow.windows[1].completed).toBe(0);
      expect(result.workflow.steps).toContainEqual(expect.objectContaining({ title: 'Check style', kind: 'decision' }));
    }
  }
}, 30000);

test('a finished post includes steps before the oldest window and excludes an unfinished run of the same task', async () => {
  const folder = folderFor();
  const { platform } = await watchOn({ folder, told: new FakeT3(), sources: [docPlace().source()] });
  const declaration = findOrThrow(platform.steps.declaredWorkflows(), d => d.name === 'Post reply');
  await Effect.runPromise(platform.tasks.taskSummaries({ workflow: declaration.name }));
  const db = new Database(watchDatabase(folder));
  try {
    db.exec(`
      INSERT INTO tasks (workflow,item,item_key,created_at) VALUES ('Post reply','private item','private item',unixepoch()-700000);
      INSERT INTO step_runs (workflow,run,step,subject,agent,started,ended,beat,outcome) VALUES
        ('Post reply','early','Pick','private item',0,unixepoch()-690000,unixepoch()-689998,unixepoch()-689998,'success'),
        ('Post reply','early','Check style','private item',0,unixepoch()-60,unixepoch()-55,unixepoch()-55,'success'),
        ('Post reply','open','Pick','private item',0,unixepoch()-30,unixepoch()-20,unixepoch()-20,'success'),
        ('Post reply','open','Check style','private item',0,unixepoch()-10,NULL,unixepoch()-10,NULL);
    `);
  } finally { db.close(); }
  const { workflow, runtime } = await Effect.runPromise(platform.activity(declaration));
  const entry = findOrThrow(workflow.edges, edge => edge.to === 'Pick');
  const check = findOrThrow(workflow.edges, edge => edge.from === 'Pick' && edge.to === 'Check style');
  const exit = findOrThrow(workflow.edges, edge => edge.from === 'Check style' && edge.to === 'run ends');
  const runEnds = Option.getOrThrow(Option.flatMap(Option.fromUndefinedOr(runtime.ends), (ends) => Option.fromUndefinedOr(ends['run ends'])));
  const exitEdge = Option.getOrThrow(Option.fromUndefinedOr(runtime.edges[exit.id]));
  const pickStep = Option.getOrThrow(Option.fromUndefinedOr(runtime.steps['Pick']));
  const entryEdge = Option.getOrThrow(Option.fromUndefinedOr(runtime.edges[entry.id]));
  const checkEdge = Option.getOrThrow(Option.fromUndefinedOr(runtime.edges[check.id]));
  const postStep = Option.getOrThrow(Option.fromUndefinedOr(runtime.steps['Post']));
  for (const hours of [1, 24, 168] as const) {
    expect(runtime.workflow.windows[hours].completed).toBe(1);
    expect(runEnds.windows[hours].completed).toBe(1);
    expect(Option.fromNullOr(exitEdge.windows[hours].completed)).toEqual(Option.none());
    expect(pickStep.windows[hours]).toMatchObject({ completed: 1, finishedThrough: 1, time: { total: 2000 } });
    expect(entryEdge.windows[hours]).toMatchObject({ finishedThrough: 1, time: { total: 2000 } });
    expect(checkEdge.windows[hours].finishedThrough).toBe(1);
    expect(postStep.windows[hours].finishedThrough).toBe(0);
  }
}, 30000);

test('a week of scans and repeated deliveries fit the hub deadline, including the combined view', async () => {
  const folder = folderFor();
  const { platform } = await watchOn({ folder, told: new FakeT3(), sources: [docPlace().source()] });
  await Effect.runPromise(platform.tasks.taskSummaries({ workflow: 'Find comments' }));
  const db = new Database(watchDatabase(folder));
  try {
    // One scan every 30 seconds. One busy target keeps its task ID across thousands of deliveries.
    db.exec(`
      WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<16800)
      INSERT INTO step_runs (workflow, run, step, agent, started, ended, beat, outcome)
        SELECT 'Find comments', 'scan-'||i, 'Find', 0, unixepoch()-30*i, unixepoch()-30*i+1, unixepoch()-30*i+1, 'success' FROM n;
      INSERT INTO tasks (workflow,item,item_key,created_at) VALUES ('Deliver comments','repeat','repeat',unixepoch()-500000);
      WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<3000)
      INSERT INTO task_notes (task, at, kind, why)
        SELECT id, unixepoch()-300100+100*i, 'queued', 'delivery' FROM n, tasks WHERE item='repeat';
      INSERT INTO step_runs (workflow, run, step, subject, agent, started, ended, beat, outcome)
        SELECT 'Deliver comments', 'delivery-'||id, 'Pick', 'repeat', 0, at+2, at+3, at+3, 'success' FROM task_notes WHERE why='delivery';
    `);
  } finally { db.close(); }
  const directory = workflowDirectory('test', [{ platform, events: [] }]);
  const start = performance.now();
  const frame = Option.getOrThrow(Option.fromUndefinedOr(await directory.activityMessage({ type: 'workflowActivityRequest', id: 'week', workflow: 'Comment watch' })));
  expect(performance.now() - start).toBeLessThan(25_000);
  const steps = JSON.parse(frame).runtime.steps;
  expect(steps['Find comments'].windows[168].completed).toBe(16800);
  expect(steps['Deliver comments'].windows[168]).toMatchObject({ completed: 3000, wait: { p50: 2000, p99: 2000 } });
}, 45_000);

test('an empty pick adds no task and a lapsed block or a run standing down keeps the original queue time', async () => {
  const folder = folderFor();
  const watch = await watchOn({ folder, told: new FakeT3(), sources: [docPlace().source()] });
  const { platform } = watch;
  const declaration = findOrThrow(platform.steps.declaredWorkflows(), d => d.name === 'Post reply');
  await Effect.runPromise(platform.tasks.taskSummaries({ workflow: declaration.name }));
  const now = Math.floor(Date.now() / 1000);
  const db = new Database(watchDatabase(folder));
  try {
    db.run("INSERT INTO tasks (workflow, item, item_key, created_at) VALUES ('Post reply', 'test', 'test', ?)", [now - 8000]);
    const note = db.query("INSERT INTO task_notes (task, at, kind, why, finished, by_run) SELECT id, ?, ?, ?, ?, ? FROM tasks WHERE item='test'");
    note.run(now - 4500, 'queued', 'first', noValue, noValue);
    note.run(now - 1000, 'unblocked', 'something new since its last failed try', noValue, noValue);
    note.run(now - 900, 'outcome', 'stood down', 0, 'prior');
    note.run(now - 1, 'outcome', 'posted', 1, 'taken');
    const pick = db.query("INSERT INTO step_runs (workflow, step, run, subject, scope, agent, started, ended, beat, outcome) VALUES ('Post reply', 'Pick', ?, ?, ?, 0, ?, ?, ?, 'success')");
    pick.run('taken', 'test', 'undeclared', now - 500, now - 498, now - 498);
    pick.run('empty', noValue, 'nothing', now - 400, now - 398, now - 398);
    db.run("INSERT INTO step_runs (workflow, step, run, waiting, agent, started, ended, beat, outcome) VALUES ('Post reply', 'Pick', 'abandoned', 'no task', 0, ?, ?, ?, 'interrupted')", [now - 200, now - 199, now - 199]);
  } finally { db.close(); }
  const { runtime } = await Effect.runPromise(platform.activity(declaration));
  expect(runtime.workflow.windows[1]).toMatchObject({ count: 0, completed: 1, wait: { total: 4000000 } });
  expect(Option.getOrThrow(Option.fromUndefinedOr(runtime.steps['Pick'])).windows[24]).toMatchObject({ count: 1, completed: 1 });
}, 30000);

test('a notification cannot acknowledge a source before its first successful scan', async () => {
  const place = docPlace();
  const folder = folderFor();
  const watch = await watchOn({ folder, told: new FakeT3(), sources: [place.source()] });
  const notice = { type: 'commentEvent', id: 'f'.repeat(64), platform: 'google-doc', resource: place.doc.document,
    tenant: 'org', conversation: 'thread', post: 'post', kind: 'comment', fallback: false } as const;
  await expect(watch.receive(notice)).rejects.toThrow();
  expect(await Effect.runPromise(Effect.gen(() => watch.store.processed(notice.id)))).toBe(false);
  await find(folder, watch);
  await watch.receive(notice);
  expect(await Effect.runPromise(Effect.gen(() => watch.store.processed(notice.id)))).toBe(true);
}, 30000);

test('one authenticated Docs wake survives duplicate delivery and restart without waking another source or posting a second receipt', async () => {
  const place = docPlace();
  const other = pullsPlace();
  const folder = folderFor();
  const told = new FakeT3();
  const start = () => watchOn({ folder, told, sources: [place.source(), other.source()] });
  const watch = await start();
  await find(folder, watch);
  const thread = place.doc.comment({ tab: 't.1', text: '@clanker check this edit' });
  const notice = { type: 'commentEvent', id: 'a'.repeat(64), platform: 'google-doc', resource: place.doc.document, tenant: 'org',
    conversation: thread.commentId, post: thread.headPost.postId, createdAt: Date.now() / 1000 - 3, kind: 'comment', fallback: false } as const;
  other.github.asked.length = 0;
  await Promise.all([watch.receive(notice), watch.receive(notice)]);
  await deliver(watch);
  expect(told.keys()).toHaveLength(1);
  expect(thread.replies).toHaveLength(1);
  expect(Option.getOrThrow(Option.fromUndefinedOr(head(thread.replies).content))).toContain('👀');
  expect(other.github.asked).toHaveLength(0);
  expect(rows(folder, 'SELECT fallback, platform FROM comment_discovery')).toEqual([{ fallback: 0, platform: 'google-doc' }]);
  expect(rows(folder, 'SELECT key FROM comment_reads')).toHaveLength(1);
  await stop(watch);
  const restarted = await start();
  await restarted.receive(notice);
  await find(folder, restarted);
  expect(thread.replies).toHaveLength(1);
  expect(told.keys()).toHaveLength(1);
}, 30000);

test('a lost Docs response and a stale read across restart do not create a second eyes reply', async () => {
  const place = docPlace();
  place.doc.everyRead = 1000;
  const folder = folderFor();
  const told = new FakeT3();
  const start = () => watchOn({ folder, told, sources: [place.source()] });
  const watch = await start();
  await find(folder, watch);
  place.service.faults.push({ on: place.isEyes, does: 'lost' });
  const thread = place.doc.comment({ tab: 't.1', text: '@clanker check the sources' });
  await find(folder, watch);
  await deliver(watch);
  expect(thread.replies).toHaveLength(1);
  await stop(watch);
  const receipt = Option.getOrThrow(Option.fromUndefinedOr(thread.replies.pop()));
  const restarted = await start();
  await find(folder, restarted);
  expect(thread.replies).toHaveLength(0);
  thread.replies.push(receipt);
  place.doc.now += 61000;
  await find(folder, restarted);
  expect(thread.replies).toEqual([receipt]);
  expect(told.keys()).toHaveLength(1);
}, 30000);

test('Docs reminders skip answered legacy comments and closed discussions before starting a run', async () => {
  const place = docPlace();
  const source = place.source();
  const folder = folderFor();
  const told = new FakeT3();
  const watch = await watchOn({ folder, sources: [source], told });
  const { store } = watch;
  const thread = place.doc.comment({ tab: 't.1', text: '@clanker first question' });
  const key = await Effect.runPromise(Effect.gen(function* () {
    const listing = yield* source.newSince(Option.none(), NO_NEW_SINCE_OPTIONS);
    const event = head(listing.events).event;
    const events = yield* store.take({ source: source.id, listing, pickup: Option.none(), tag: Option.none(), *classify() { return 'queued'; }, at: 1 });
    // Before dispatch tracking the delivery receipt was the only record of sending the request.
    const original = yield* store.prepare({ queue: Option.none(), target: event.target, events, sentBack: [], message: 'first question', at: 2 });
    yield* store.recordTold({ id: original.id, at: 3 });
    return event.key;
  }));
  const remind = async () => {
    await watch.remind();
    await idle(watch, 'Request missing replies');
    await deliver(watch);
  };
  place.post('first question', '🤖: 👀');
  place.post('first question', '...');
  await find(folder, watch);
  await remind();
  expect(last(told.woken).message).toContain(`skill-sync reply ${key}`);

  place.reply('first question', 'second question');
  await find(folder, watch);
  const second = keyOfComment(told);
  expect(second).not.toBe(key);
  place.reply('first question', 'third question');
  await find(folder, watch);
  expect(await give(watch, keyOfComment(told), ANSWER)).toHaveProperty('posted');
  await find(folder, watch);
  ahead += 601;
  const before = ended(folder, 'Ask again');
  await remind();
  expect(last(told.woken).message).toContain(`skill-sync reply ${second}`);
  await remind();
  expect(ended(folder, 'Ask again')).toBe(before + 1);

  thread.status = 'RESOLVED';
  await find(folder, watch);
  ahead += 601;
  await remind();
  expect(ended(folder, 'Ask again')).toBe(before + 1);
}, 60_000);

for (const { name, make, fromBefore } of PLACES) {
  const setUp = async (options: { readonly unread?: true } = {}) => {
    const place = make();
    const folder = folderFor();
    const t3 = new FakeT3();
    const jev = new FakeJev();
    const watch = await watchOn({ folder, sources: [place.source()], told: t3, jev });
    const restart = async (from: Watch = watch) => { await stop(from); return watchOn({ folder, sources: [place.source()], told: t3, jev }); };
    if (options.unread !== true) { await find(folder, watch); place.later(); }
    return { place, folder, t3, jev, watch, restart };
  };
  /** A question asked, delivered and not answered. */
  const asked = async (text = 'a question') => {
    const up = await setUp();
    up.place.comment(text);
    await find(up.folder, up.watch);
    return { ...up, key: keyOfComment(up.t3) };
  };
  test(`${name}: a lost reminder receipt retries one prompt, then a real reply ends the loop`, async () => {
    const { watch, t3, key } = await asked();
    const initial = t3.woken.length;
    const remind = async () => {
      await watch.remind();
      await idle(watch, 'Request missing replies');
      await deliver(watch);
    };
    ahead += 601;
    t3.faults.push('lost');
    await remind();
    expect(t3.woken).toHaveLength(initial + 1);
    expect(last(t3.woken).message).toContain(`skill-sync reply ${key}`);
    ahead += 120;
    await deliver(watch);
    expect(last(t3.posts).id).toBe(last(t3.woken).id);
    expect(t3.woken).toHaveLength(initial + 1);
    ahead += 601;
    await remind();
    expect(t3.woken).toHaveLength(initial + 2);
    expect(await give(watch, key, '- I received your question.')).toHaveProperty('posted');
    ahead += 3600;
    await remind();
    expect(t3.woken).toHaveLength(initial + 2);
  }, 60_000);

  /** A plan posted for a comment, and approved. */
  const approved = async () => {
    const up = await asked('change this');
    expect(await give(up.watch, up.key, RENAME_PLAN)).toMatchObject({ posted: expect.any(String) });
    up.place.later();
    await find(up.folder, up.watch);
    up.place.approve('**Plan**');
    up.place.later();
    return up;
  };
  const ACK = '🤖: Plan is approved, working on it...';

  test(`${name}: each comment that tags the agent, theirs or anyone's, is delivered once; nothing from elsewhere or untagged is, theirs included, and what was there before only where the place delivers it`, async () => {
    const { place, folder, t3, watch } = await setUp({ unread: true });
    place.comment('from before');
    place.later();
    await find(folder, watch);
    place.later();
    place.comment('first');
    place.comment('second');
    place.commentUntagged('untagged by the owner');
    place.commentBy('a-reader', '@clanker tagged by a reader');
    place.commentBy('a-reader', 'untagged by a reader');
    place.commentElsewhere('from elsewhere');
    for (let i = 0; i < 3; i++) await find(folder, watch);
    // Told once, not told again and dropped.
    const told = t3.woken.map((d) => d.message).join('\n');
    expect(t3.posts.length).toBe(t3.woken.length);
    expect([t3.keys().length, new Set(t3.keys()).size]).toEqual(fromBefore ? [4, 4] : [3, 3]);
    expect(told.indexOf('first')).toBeLessThan(told.indexOf('second'));
    expect(told).toContain('clanker tagged by a reader');
    expect(told.includes('from before')).toBe(fromBefore);
    for (const other of ['untagged by the owner', 'untagged by a reader', 'from elsewhere']) expect(told).not.toContain(other);
  }, 60_000);

  test(`${name}: a restart delivers nothing twice and leaves nothing out`, async () => {
    const { place, folder, t3, restart } = await asked('before the restart');
    place.later();
    place.comment('while it was down');
    const next = await restart();
    await find(folder, next);
    await find(folder, next);
    expect(t3.woken.length).toBe(2);
    expect(at(t3.woken, 1).message).toContain('while it was down');
    expect(at(t3.woken, 1).message).not.toContain('before the restart\n');
    expect(new Set(t3.keys()).size).toBe(2);
  }, 90_000);

  test(`${name}: 👀 shows as soon as it is found, before T3 is told, once, and goes when an answer is there`, async () => {
    const { place, folder, t3, watch, restart } = await setUp();
    t3.faults.push('down', 'down');
    place.comment('a question');
    await find(folder, watch);
    expect([t3.woken.length, place.eyes('a question')]).toEqual([0, 1]);
    for (let i = 0; i < 2; i++) { ahead += 61; await find(folder, watch); }
    expect([t3.woken.length, place.eyes('a question')]).toEqual([1, 1]);
    const next = await restart();
    await find(folder, next);
    expect(place.eyes('a question')).toBe(1);
    place.later();
    expect(await give(next, keyOfComment(t3), ANSWER)).toMatchObject({ posted: expect.any(String) });
    place.later();
    await find(folder, next);
    expect([place.eyes('a question'), place.holding(ANSWER).length]).toEqual([0, 1]);
    await find(folder, next);
    expect(place.eyes('a question')).toBe(0);
  }, 90_000);

  test(`${name}: someone else's comment that tags the agent shows 👀 and is answered in its conversation`, async () => {
    const { place, folder, t3, watch } = await setUp();
    place.commentBy('a-reader', '@clanker a question from a reader');
    await find(folder, watch);
    expect([t3.woken.length, place.eyes('a question from a reader')]).toEqual([1, 1]);
    place.later();
    expect(await give(watch, keyOfComment(t3), ANSWER)).toMatchObject({ posted: expect.any(String) });
    place.later();
    await find(folder, watch);
    expect([place.eyes('a question from a reader'), place.holding(ANSWER).length]).toEqual([0, 1]);
  }, 60_000);

  test(`${name}: an answer that never comes leaves 👀 showing`, async () => {
    const { place, folder, watch, restart } = await asked();
    for (let i = 0; i < 3; i++) { ahead += 61; place.later(); await find(folder, watch); }
    expect(place.eyes('a question')).toBe(1);
    const next = await restart();
    await find(folder, next);
    expect(place.eyes('a question')).toBe(1);
  }, 60_000);

  for (const fault of [{ what: 'fails', does: 'unreachable' as const }, { what: 'is refused', does: { answer: () => Response.json({ error: {} }, { status: 400 }) } }]) {
    test(`${name}: a 👀 that ${fault.what} holds up no delivery, and is tried again`, async () => {
      const { place, folder, t3, watch, restart } = await setUp();
      place.service.faults.push({ on: place.isEyes, does: fault.does });
      place.comment('a question');
      await find(folder, watch);
      expect([t3.woken.length, place.eyes('a question'), lastFind(folder).outcome]).toEqual([1, 0, 'success']);
      expect(lastFind(folder).reason).toContain('👀 could not be');
      // A 👀 that may have landed is not posted again until a read is sure to show it: this is a new process.
      const next = await restart();
      await find(folder, next);
      expect(place.eyes('a question')).toBe(1);
    }, 60_000);
  }

  test(`${name}: Find itself starts the delivery, and a 👀 whose answer never comes holds it up no more than one that fails`, async () => {
    const { place, folder, t3, watch } = await setUp();
    let answer: (response: Response) => void = () => {};
    place.service.faults.push({ on: place.isEyes, does: { answer: () => new Promise<Response>((resolve) => { answer = resolve; }) } });
    place.comment('a question');
    const before = ended(folder, 'Find');
    await watch.find();
    await until('the delivery', () => t3.woken.length === 1);
    expect([place.eyes('a question'), ended(folder, 'Find')]).toEqual([0, before]);
    answer(Response.json({ error: {} }, { status: 400 }));
    await until('Find to end', () => ended(folder, 'Find') > before);
  }, 60_000);

  test(`${name}: an agent's post is never delivered, whoever's account it is from, with the tag in it or not`, async () => {
    const { place, folder, t3, watch, key } = await asked();
    place.post('a question', '🤖: an answer');
    place.post('a question', '🤖: @clanker an answer that names the tag');
    place.post('a question', '  🤖: @clanker yes');
    place.commentBy('another-account', '🤖: @clanker from an agent elsewhere');
    place.later();
    await find(folder, watch);
    await find(folder, watch);
    expect(t3.keys()).toEqual([key]);
  }, 60_000);

  test(`${name}: what it posts itself is never delivered, even with its 🤖: edited away and the tag edited in`, async () => {
    const { place, folder, t3, watch, key } = await asked();
    await give(watch, key, ANSWER);
    place.rewrite(ANSWER, '@clanker an answer, reworded by a person');
    place.later();
    await find(folder, watch);
    await find(folder, watch);
    expect(t3.keys()).toEqual([key]);
  }, 60_000);

  test(`${name}: nothing posted or delivered holds the bare tag`, async () => {
    const { place, watch, t3, key } = await asked('ask @clanker and @CLANKER, `@clanker`');
    await give(watch, key, '- I am @clanker and @Clanker, `@clanker`, > @clanker');
    for (const text of [...place.holding('🤖:'), ...t3.woken.map((d) => d.message)]) expect(text.toLowerCase()).not.toContain('@clanker');
    expect(place.holding('🤖: - I am clanker').length).toBe(1);
  }, 60_000);

  for (const fault of [
    { what: 'a service that does not answer', does: 'unreachable' as const },
    { what: 'a service at fault', does: { answer: () => new Response('', { status: 503 }) } },
    { what: 'a limit reached', does: { answer: () => new Response('rate limit exceeded', { status: 403 }) } },
    { what: 'an answer cut short', does: { answer: () => new Response('{"tabs":[', { headers: { 'content-type': 'application/json' } }) } },
  ]) {
    test(`${name}: ${fault.what} fails the read and loses nothing`, async () => {
      const { place, folder, t3, watch } = await setUp();
      place.comment('a question');
      place.service.faults.push({ on: () => true, does: fault.does });
      await find(folder, watch);
      expect([lastFind(folder).outcome, t3.woken.length]).toEqual(['failure', 0]);
      await find(folder, watch);
      expect([lastFind(folder).outcome, t3.woken.length]).toEqual(['success', 1]);
    }, 60_000);
  }

  test(`${name}: a read that fails part way loses nothing and delivers nothing twice`, async () => {
    const { place, folder, t3, watch } = await setUp();
    for (let i = 0; i < 4; i++) {
      place.later();
      place.comment(`question ${i}`);
      let left = i;
      place.service.faults.push({ on: () => left-- === 0, does: 'unreachable' });
      await find(folder, watch);
      place.service.faults.length = 0;
    }
    await find(folder, watch);
    await find(folder, watch);
    expect([t3.keys().length, new Set(t3.keys()).size]).toEqual([4, 4]);
  }, 120_000);

  test(`${name}: an expired sign-in fails each read until it is signed in again, then loses nothing`, async () => {
    const { place, folder, t3, watch } = await setUp();
    place.service.tokens.clear();
    place.comment('while signed out');
    await find(folder, watch);
    await find(folder, watch);
    expect(lastFind(folder)).toMatchObject({ outcome: 'failure' });
    expect(lastFind(folder).reason).toContain('SignInExpired');
    place.service.tokens.add('token-2');
    place.signIn.newest = 'token-2';
    await find(folder, watch);
    expect([t3.keys().length, head(rows<{ failing_since: unknown }>(folder, 'SELECT failing_since FROM comment_sources')).failing_since]).toEqual([1, noValue]);
  }, 60_000);

  // ----------------------------------------------------------------------------------------------------- delivering

  for (const fault of ['down', 'lost'] as const) {
    test(`${name}: a delivery whose webhook is ${fault} is told again under the same id, through a restart, and wakes its thread once`, async () => {
      const { place, folder, t3, watch, restart } = await setUp();
      t3.faults.push(fault);
      place.comment('a question');
      await find(folder, watch);
      const next = await restart();
      place.later();
      place.comment('another');
      await find(folder, next);
      for (let i = 0; i < 2; i++) { ahead += 61; await deliver(next); }
      expect(t3.woken.length).toBe(2);
      expect([t3.keys().length, new Set(t3.keys()).size]).toEqual([2, 2]);
      expect(new Set(t3.posts.map((d) => d.id)).size).toBe(2);
      expect(t3.posts.length).toBe(fault === 'lost' ? 3 : 2);
    }, 90_000);
  }

  test(`${name}: T3 being down is asked again once a turn, not as soon as a run ends`, async () => {
    const { place, folder, t3, watch } = await setUp();
    t3.faults.push(...Array.from({ length: 20 }, () => 'down' as const));
    place.comment('a question');
    await find(folder, watch);
    for (let i = 0; i < 5; i++) await deliver(watch);
    expect(t3.faults.length).toBe(19);
    ahead += 30;
    await deliver(watch);
    expect(t3.faults.length).toBe(18);
  }, 60_000);

  test(`${name}: only the request remains until the agent answers`, async () => {
    const { folder, key, watch } = await asked();
    expect(fs.readdirSync(watchHeld(folder))).toEqual([`event-${key}.json`]);
    expect(await give(watch, key, ANSWER)).toHaveProperty('posted');
    expect(fs.readdirSync(watchHeld(folder))).toEqual([]);
  }, 60_000);

  // -------------------------------------------------------------------------------------------------------- posting

  test(`${name}: a reply is posted once however often it is handed over, and another is another`, async () => {
    const { place, watch, key, restart, folder } = await asked();
    const first = await give(watch, key, ANSWER);
    expect(first).toMatchObject({ posted: expect.any(String) });
    expect(await give(watch, key, ANSWER)).toEqual(first);
    const next = await restart();
    expect(await give(next, key, ANSWER)).toEqual(first);
    expect(place.holding(`🤖: ${ANSWER}`).length).toBe(1);
    expect(await give(next, key, RENAME_PLAN)).toMatchObject({ posted: expect.any(String) });
    expect(place.holding('**Plan**').length).toBe(1);
    expect(fs.readdirSync(watchHeld(folder))).toEqual([]);
  }, 60_000);

  for (const fault of [
    { what: 'its answer is lost', does: 'lost' as const, landed: 1 },
    { what: 'it never arrives', does: 'unreachable' as const, landed: 0 },
    { what: 'the service is at fault', does: { answer: () => new Response('', { status: 502 }) }, landed: 0 },
  ]) {
    test(`${name}: a post is retried without posting twice when ${fault.what}`, async () => {
      const { place, folder, watch, key } = await asked();
      place.service.faults.push({ on: place.isReply, does: fault.does });
      expect(await give(watch, key, ANSWER)).toHaveProperty('waiting');
      expect(place.holding(ANSWER).length).toBe(fault.landed);
      // The run after it starts at once, and must not go by a conversation that may not show the post yet.
      const requests = place.service.requests.length;
      await post(watch);
      expect(place.service.requests.length).toBe(requests);
      ahead += 61;
      for (let i = 0; i < 3; i++) await post(watch);
      expect(place.holding(ANSWER).length).toBe(1);
      expect(await give(watch, key, ANSWER)).toMatchObject({ posted: expect.any(String) });
      // A service that could not is no try of the reply.
      expect(head(rows<{ n: number }>(folder, "SELECT COUNT(*) AS n FROM task_notes WHERE kind = 'outcome' AND why LIKE 'failed: OutsideServiceUnavailable%'")).n).toBe(1);
    }, 60_000);
  }

  test(`${name}: the workflow sends a timed plan and recovers its exact footer after a lost response`, async () => {
    const { place, watch, key, restart } = await asked();
    place.service.faults.push({ on: place.isReply, does: 'lost' });
    const handed = await Effect.runPromise(handOver({
      store: watch.store, sources: [place.source()], tag: TAG, now: () => Date.now() / 1000,
    })({ key, text: withModel(RENAME_PLAN) }));
    expect(handed).toHaveProperty('id');
    await post(watch);
    expect(await Effect.runPromise(Effect.gen(() => watch.store.isAnswered(key)))).toBeFalse();
    const plan = head(place.holding(RENAME_PLAN));
    const footer = plan.split('\n\n').at(-1);
    if (place.source().replyFormat === 'plain') expect(footer).toMatch(/^Harness: t3\nModel: test-model-1\nRead: .+\nWaiting: .+\nAgentic: .+\nTotal: .+$/);
    else expect(footer).toMatch(/^\*\*Harness:\*\* t3\n\*\*Model:\*\* test-model-1\n\*\*Read\*\*: .+\n\*\*Waiting\*\*: .+\n\*\*Agentic\*\*: .+\n\*\*Total\*\*: .+$/);
    const next = await restart();
    ahead += 61;
    await post(next);
    expect(await give(next, key, RENAME_PLAN)).toHaveProperty('posted');
    expect(place.holding(RENAME_PLAN)).toEqual([plan]);
  }, 60_000);

  test(`${name}: a post whose answer was lost is found after a restart, and not while its conversation may not show it`, async () => {
    const { place, watch, key, restart } = await asked();
    place.service.faults.push({ on: place.isReply, does: 'lost' });
    await give(watch, key, ANSWER);
    const next = await restart();
    await post(next);
    expect(place.holding(ANSWER).length).toBe(1);
    ahead += 61;
    await post(next);
    expect(place.holding(ANSWER).length).toBe(1);
    expect(await give(next, key, ANSWER)).toMatchObject({ posted: expect.any(String) });
  }, 60_000);

  test(`${name}: the same words already there before it are not taken for it`, async () => {
    const { place, watch, key } = await asked();
    place.post('a question', `🤖: ${ANSWER}`);
    await give(watch, key, ANSWER);
    expect(place.holding(`🤖: ${ANSWER}`).length).toBe(2);
  }, 60_000);

  test(`${name}: the same words already there before it are not taken for it, when it never arrived`, async () => {
    const { place, watch, key } = await asked();
    place.post('a question', `🤖: ${ANSWER}`);
    place.service.faults.push({ on: place.isReply, does: 'unreachable' });
    await give(watch, key, ANSWER);
    ahead += 61;
    await post(watch);
    expect(place.holding(`🤖: ${ANSWER}`).length).toBe(2);
  }, 60_000);

  test(`${name}: the same words of another comment's reply are not taken for it`, async () => {
    const { place, folder, t3, watch, key } = await asked();
    place.reply('a question', 'and this one?');
    place.later();
    await find(folder, watch);
    const other = keyOfComment(t3);
    expect(other).not.toBe(key);
    place.service.faults.push({ on: place.isReply, does: 'unreachable' });
    await give(watch, key, ANSWER);
    await give(watch, other, ANSWER);
    ahead += 61;
    for (let i = 0; i < 3; i++) await post(watch);
    expect(place.holding(`🤖: ${ANSWER}`).length).toBe(2);
  }, 60_000);

  test(`${name}: a reply is looked for through the whole conversation, however long`, async () => {
    const { place, watch, key } = await asked();
    if ('github' in place) (place as ReturnType<typeof pullsPlace>).github.pageSize = 3;
    for (let i = 0; i < 10; i++) place.post('a question', `chatter ${i}`);
    place.service.faults.push({ on: place.isReply, does: 'lost' });
    await give(watch, key, ANSWER);
    for (let i = 10; i < 20; i++) place.post('a question', `chatter ${i}`);
    ahead += 61;
    await post(watch);
    expect(place.holding(ANSWER).length).toBe(1);
  }, 60_000);

  test(`${name}: two posts at once post once`, async () => {
    const { place, watch, key } = await asked();
    await Promise.all([watch.reply({ key, text: ANSWER }), watch.reply({ key, text: ANSWER }), watch.post()]);
    expect(place.holding(ANSWER).length).toBe(1);
  }, 60_000);

  test(`${name}: a reply the service will not take is refused with why, and never tried again`, async () => {
    const { place, watch, key } = await asked();
    place.service.faults.push({ on: place.isReply, does: { answer: () => new Response('not allowed', { status: 403 }) } });
    const refused = await give(watch, key, ANSWER);
    expect(refused).toHaveProperty('refused');
    ahead += 61;
    await post(watch);
    expect(await give(watch, key, ANSWER)).toEqual(refused);
    expect(place.holding(ANSWER)).toEqual([]);
  }, 60_000);

  // ------------------------------------------------------------------------------------------------------ style

  const FRAGMENT = 'Test successful.';
  const styles = (folder: string) => rows<{ verdict: string }>(folder, 'SELECT verdict FROM comment_post_styles ORDER BY rowid').map((r) => r.verdict);

  test(`${name}: a reply that fails the style guide is sent back to its thread with why, and its redraft that passes is posted`, async () => {
    const { place, folder, t3, jev, watch, key } = await asked();
    jev.fragmentsIn.add(FRAGMENT);
    const draft = `- Rename it.\n- ${FRAGMENT}`;
    expect(await give(watch, key, draft)).toEqual({ refused: expect.stringContaining('sent back to drafting') });
    expect(place.holding('Rename it')).toEqual([]);
    await deliver(watch);
    const told = last(t3.woken).message;
    expect(told).toContain('Original request:');
    expect(told).toContain('a question');
    expect(told).toContain(`fails the style guide:\n- Bullet 2 ("${FRAGMENT}"): rewrite this fragment as a complete sentence\nYour draft:\n> - Rename it.\n> - ${FRAGMENT}\nAs with any reply, the redraft can suggest a title again with "threadTitle".\nRedraft it and reply with: skill-sync reply ${key} <file holding your words>`);
    expect(told).toContain('Use at most 2 sentences per bullet.');
    // The rejected draft is gone. The request still waits for its answer.
    expect(fs.readdirSync(watchHeld(folder))).toEqual([`event-${key}.json`]);
    expect(await give(watch, key, draft)).toEqual({ refused: expect.stringContaining('these words were sent back to drafting already: Bullet 2') });
    const correction = '- Rename it.\n- The Discord test passed.';
    expect(await give(watch, key, correction)).toMatchObject({ posted: expect.any(String) });
    expect(place.holding('Rename it.').length).toBe(1);
    expect(styles(folder)).toEqual(['sent back', 'passes']);
    expect(jev.asked).toEqual([draft, correction]);
  }, 60_000);

  test(`${name}: every distinct failed draft goes back with reasons until one correction posts once`, async () => {
    const { place, folder, t3, jev, watch, key } = await asked();
    jev.fragmentsIn.add(FRAGMENT);
    const drafts = ['Rename it.', 'Rename it now.', 'Rename it today.', 'Rename it tomorrow.'].map((change) => `- ${change}\n- ${FRAGMENT}`);
    for (const draft of drafts) {
      expect(await give(watch, key, draft)).toEqual({ refused: expect.stringContaining('sent back to drafting') });
      await deliver(watch);
      const request = last(t3.woken).message;
      expect(request).toContain(`Bullet 2 ("${FRAGMENT}"): rewrite this fragment as a complete sentence`);
      expect(request).toContain(`> ${draft.split('\n')[0]}`);
      expect(request).toContain(`skill-sync reply ${key} `);
      expect(await give(watch, key, draft)).toEqual({ refused: expect.stringContaining('these words were sent back to drafting already') });
    }
    await deliver(watch);
    await post(watch);
    expect(t3.woken.filter((d) => d.message.includes('fails the style guide:\n'))).toHaveLength(drafts.length);
    expect(place.holding('Rename it')).toEqual([]);
    expect(rows(folder, "SELECT why FROM task_notes WHERE kind = 'blocked'")).toEqual([]);
    const correction = '- Rename it.';
    const posted = await give(watch, key, correction);
    expect(posted).toMatchObject({ posted: expect.any(String) });
    expect(await give(watch, key, correction)).toEqual(posted);
    expect(place.holding('Rename it')).toEqual([expect.stringMatching(/^🤖: - Rename it\.\n\n/)]);
    expect(jev.asked).toEqual([...drafts, correction]);
    expect(styles(folder)).toEqual([...drafts.map(() => 'sent back'), 'passes']);
  }, 60_000);

  // ------------------------------------------------------------------------------------------------------ plans

  test(`${name}: an approved plan is acknowledged once by code before its thread is told, and the acknowledgement stays beside the thread's "Done in" reply`, async () => {
    const { place, folder, t3, watch, jev } = await approved();
    await find(folder, watch);
    expect([place.holding(ACK).length, t3.woken.length]).toEqual([1, 2]);
    expect(at(t3.woken, 1).message).toContain('plan approved');
    const key = keyOfComment(t3);
    place.later();
    for (let i = 0; i < 2; i++) await find(folder, watch);
    expect([place.holding(ACK).length, t3.woken.length]).toEqual([1, 2]);
    const done = '- Done in https://example.invalid/commit. I renamed the tab.';
    expect(await give(watch, key, done)).toMatchObject({ posted: expect.any(String) });
    expect(jev.asked).toEqual([RENAME_PLAN, done]);
    expect([place.holding(ACK).length, place.holding('Done in').length]).toEqual([1, 1]);
    expect(place.holding('Done in')[0]).toStartWith('🤖: - Done in');
    place.later();
    for (let i = 0; i < 2; i++) await find(folder, watch);
    expect([place.holding('Done in').length, place.holding(ACK).length, t3.woken.length]).toEqual([1, 1, 2]);
  }, 90_000);

  for (const fault of [{ what: 'posted with its answer lost', does: 'lost' as const }, { what: 'not posted', does: 'unreachable' as const }]) {
    test(`${name}: an approval whose acknowledgement was ${fault.what} waits, is acknowledged once, then delivered; nothing else waits with it`, async () => {
      const { place, folder, t3, watch, restart } = await approved();
      place.comment('something else');
      place.service.faults.push({ on: place.isReply, does: fault.does });
      await find(folder, watch);
      expect(t3.woken.length).toBe(2);
      expect(at(t3.woken, 1).message).toContain('something else');
      expect(at(t3.woken, 1).message).not.toContain('plan approved:');
      const next = await restart();
      ahead += 61;
      place.later();
      await find(folder, next);
      expect(t3.woken.length).toBe(3);
      expect(at(t3.woken, 2).message).toContain('plan approved');
      expect(place.holding(ACK).length).toBe(1);
    }, 90_000);
  }

  test(`${name}: an approval whose acknowledgement was refused is never delivered, nor tried again each turn; nothing else waits with it`, async () => {
    const { place, folder, t3, watch } = await approved();
    place.comment('something else');
    place.service.faults.push({ on: place.isReply, does: { answer: () => new Response('not allowed', { status: 403 }) } });
    await find(folder, watch);
    expect(t3.woken.length).toBe(2);
    expect(at(t3.woken, 1).message).toContain('something else');
    expect(at(t3.woken, 1).message).not.toContain('plan approved:');
    const tries = async () => (await Promise.all(place.service.requests.map(async (r) => place.isReply(r)))).filter(Boolean).length;
    const tried = await tries();
    for (let i = 0; i < 2; i++) { ahead += 61; place.later(); await find(folder, watch); }
    expect([t3.woken.length, await tries(), place.holding(ACK).length]).toEqual([2, tried, 0]);
  }, 90_000);

  test(`${name}: a reply after a plan is a comment like any other, and approves nothing`, async () => {
    const { place, folder, t3, watch, key } = await asked('change this');
    await give(watch, key, RENAME_PLAN);
    place.later();
    place.reply('change this', 'yes, but rename it differently');
    await find(folder, watch);
    expect(place.holding(ACK)).toEqual([]);
    expect(at(t3.woken, 1).message).not.toContain('plan approved:');
  }, 60_000);

  // ------------------------------------------------------------------------------------------------------ titles

  test(`${name}: a title suggested with a reply is taken, posted without it, reviewed by the place's own source and changes nothing`, async () => {
    const { place, folder, t3, watch, key } = await asked();
    expect(last(t3.woken).message).toContain(`This conversation has no title yet, so a title is optional. ${SUGGEST_TITLE}`);
    expect(await watch.reply({ key, text: JSON.stringify({ text: ANSWER, threadTitle: 'Read access' }) })).toMatchObject({ posted: expect.any(String) });
    await idle(watch, 'Post reply');
    expect(place.holding(`🤖: ${ANSWER}`).length).toBe(1);
    expect(place.holding('Read access')).toEqual([]);
    const requests = place.service.requests.length;
    await reviewTitles(folder, watch);
    expect(rows(folder, 'SELECT suggestion, outcome FROM comment_title_suggestions')).toEqual([{ suggestion: '', outcome: KEPT }]);
    expect(place.service.requests.length).toBe(requests);
  }, 60_000);

  test(`${name}: a title over three words sends the reply back before anything is posted`, async () => {
    const { place, folder, watch, key } = await asked();
    const draft = JSON.stringify({ text: ANSWER, threadTitle: 'Show elapsed reply time here' });
    expect(await watch.reply({ key, text: draft })).toEqual({ refused: `The reply was sent back to drafting. ${TOO_LONG}` });
    await idle(watch, 'Post reply');
    expect(place.holding(ANSWER)).toEqual([]);
    expect(rows(folder, 'SELECT words FROM comment_title_overflows')).toEqual([{ words: 5 }]);
    expect(await watch.reply({ key, text: JSON.stringify({ text: ANSWER, threadTitle: 'Read access' }) })).toMatchObject({ posted: expect.any(String) });
    await idle(watch, 'Post reply');
    expect(place.holding(`🤖: ${ANSWER}`).length).toBe(1);
  }, 60_000);

  // ------------------------------------------------------------------------------------------------------ model

  test(`${name}: a reply that names no model is sent back with why, and its words naming one are posted with the model under the harness`, async () => {
    const { place, folder, t3, jev, watch, key } = await asked();
    expect(last(t3.woken).message).toContain(MODEL_RULE);
    const reply = Option.getOrThrow(Option.fromUndefinedOr(asWritten.get(watch)));
    expect(await reply({ key, text: ANSWER })).toEqual({ refused: `The reply was sent back to drafting. ${MODEL_MISSING_FAILURE}` });
    await idle(watch, 'Post reply');
    expect(place.holding(ANSWER)).toEqual([]);
    expect(jev.asked).toEqual([]);
    await deliver(watch);
    expect(last(t3.woken).message).toContain(MODEL_MISSING_FAILURE);
    expect(last(t3.woken).message).toContain(`skill-sync reply ${key}`);
    expect(rows(folder, 'SELECT model FROM comment_post_models')).toEqual([{ model: noValue }]);
    expect(await reply({ key, text: `${ANSWER}\nModel: gpt-6.3-astra` })).toMatchObject({ posted: expect.any(String) });
    await idle(watch, 'Post reply');
    const posted = head(place.holding(`🤖: ${ANSWER}`));
    expect(posted).not.toContain(`${ANSWER}\nModel:`);
    const footer = last(posted.split('\n\n'));
    expect(footer).toStartWith(place.source().replyFormat === 'plain' ? 'Harness: t3\nModel: gpt-6.3-astra\nRead: ' : '**Harness:** t3\n**Model:** gpt-6.3-astra\n**Read**: ');
  }, 60_000);

  test(`${name}: what is watched says when it was read, and while that fails since when and why, through a restart`, async () => {
    const { place, folder, watch, restart } = await setUp({ unread: true });
    const source = place.source();
    const watched = async (w: Watch) => head((await Effect.runPromise(Effect.gen(() => w.store.watched(source)))).map(watchedPlace));
    const unread = await watched(watch);
    expect(Option.fromNullOr(unread.lastRead)).toEqual(Option.none());
    expect(Option.fromNullOr(unread.failing)).toEqual(Option.none());
    await find(folder, watch);
    const read = await watched(watch);
    expect(Option.fromNullOr(read.failing)).toEqual(Option.none());
    place.service.tokens.clear();
    ahead += 100;
    await find(folder, watch);
    const failing = await watched(watch);
    expect(failing.lastRead).toBe(read.lastRead);
    const failingState = Option.getOrThrow(Option.fromNullOr(failing.failing));
    expect(failingState.reason).toContain('needs signing in again');
    const since = failingState.since;
    expect(Date.parse(since) - Date.parse(Option.getOrThrow(Option.fromNullOr(read.lastRead)))).toBeGreaterThan(90_000);
    const next = await restart();
    ahead += 100;
    await find(folder, next);
    const still = await watched(next);
    expect([still.lastRead, Option.getOrThrow(Option.fromNullOr(still.failing)).since]).toEqual([read.lastRead, since]);
    for (const line of still.kind === 'google-doc' ? still.subtabs : still.kind === 'github-pull-requests' ? still.authors : still.kind === 'confluence' ? still.pages : []) {
      expect([line.lastRead, Option.getOrThrow(Option.fromNullOr(line.failing)).since]).toEqual([read.lastRead, since]);
    }
    if (still.kind === 'github-pull-requests') expect(head(still.authors).openPullRequests.map((p) => [p.title, Option.getOrThrow(Option.fromNullOr(p.failing)).since])).toEqual([['Change 1', since]]);
    else if (still.kind === 'google-doc') expect(head(still.subtabs).path).toBe('Tab t.1');
    place.service.tokens.add('token-1');
    await find(folder, next);
    expect(Option.fromNullOr((await watched(next)).failing)).toEqual(Option.none());
  }, 90_000);

  for (const answer of [
    { status: 404, reason: () => "not there, or the signed-in account can't see it" },
    { status: 403, reason: (place: Place) => place.everythingForbidden },
    { status: 500, reason: () => /^(Google Docs|GitHub|Figma) is at fault \(500\)$/ },
    { status: 429, reason: () => /^(Google Docs|GitHub|Figma)'s limit on requests is reached$/ },
  ]) {
    test(`${name}: a place never read, because it answers ${answer.status}, is listed with why`, async () => {
      const { place, folder, watch } = await setUp({ unread: true });
      const source = place.source();
      for (let i = 0; i < 20; i++) place.service.faults.push({ on: () => true, does: { answer: () => new Response('{}', { status: answer.status }) } });
      await find(folder, watch);
      const found = head((await Effect.runPromise(Effect.gen(() => watch.store.watched(source)))).map(watchedPlace));
      expect(Option.fromNullOr(found.lastRead)).toEqual(Option.none());
      expect(Option.getOrThrow(Option.fromNullOr(found.failing)).reason).toMatch(answer.reason(place));
      for (const line of found.kind === 'google-doc' ? found.subtabs : found.kind === 'github-pull-requests' ? found.authors : found.kind === 'confluence' ? found.pages : []) {
        expect(Option.getOrThrow(Option.fromNullOr(line.failing)).reason).toMatch(answer.reason(place));
      }
    }, 60_000);
  }
}

test('a source that cannot be read never holds up another, nor its 👀', async () => {
  const [doc, pulls] = [docPlace(), pullsPlace()];
  const folder = folderFor();
  const t3 = new FakeT3();
  const watch = await watchOn({ folder, sources: [doc.source(), pulls.source()], told: t3 });
  await find(folder, watch);
  doc.later();
  pulls.later();
  pulls.comment('a question');
  doc.service.tokens.clear();
  await find(folder, watch);
  expect([t3.woken.length, pulls.eyes('a question'), lastFind(folder).outcome]).toEqual([1, 1, 'failure']);
  expect(lastFind(folder).reason).toContain('google-doc:doc-1');
}, 60_000);

test('each pull request is told apart, and from what comes from a Doc', async () => {
  const [doc, pulls] = [docPlace(), pullsPlace()];
  const folder = folderFor();
  const t3 = new FakeT3();
  const second = pulls.github.pull({ author: 'an-author' });
  const watch = await watchOn({ folder, sources: [doc.source(), pulls.source()], told: t3 });
  await find(folder, watch);
  pulls.later();
  pulls.comment('on the first');
  pulls.github.note({ on: second, text: '@clanker on the second' });
  doc.comment('on the Doc');
  await find(folder, watch);
  for (let i = 0; i < 3; i++) await deliver(watch);
  expect(t3.woken.map((d) => d.target).map((t) => (t.kind === 'project' ? 'the project' : t.url)).sort()).toEqual(['https://github.com/some-owner/some-repo/pull/1', 'https://github.com/some-owner/some-repo/pull/3', 'the project']);
}, 60_000);

test('a Doc comment no agent has replied to is queued once, however long it was there before the watch; one an agent replied to is not', async () => {
  const place = docPlace();
  place.comment('waiting since before the watch');
  place.comment('answered before the watch');
  place.post('answered before the watch', '🤖: an answer');
  const folder = folderFor();
  const t3 = new FakeT3();
  const watch = await watchOn({ folder, sources: [place.source()], told: t3 });
  for (let i = 0; i < 3; i++) await find(folder, watch);
  const told = t3.woken.map((d) => d.message).join('\n');
  expect(told).toContain('waiting since before the watch');
  expect(told).not.toContain('answered before the watch');
  // Already queued, it is not queued again on any later pass, nor after a restart.
  expect(t3.keys().length).toBe(1);
  await stop(watch);
  const next = await watchOn({ folder, sources: [place.source()], told: t3 });
  await find(folder, next);
  expect(t3.keys().length).toBe(1);
  expect(head(rows<{ n: number }>(folder, "SELECT COUNT(*) AS n FROM comments WHERE found = 'queued'")).n).toBe(1);
}, 60_000);

test('a clanker APPROVED in a Doc thread whose comment was answered before the watch reaches its project, and its answer is posted', async () => {
  const place = docPlace();
  place.comment('make a logo');
  place.post('make a logo', '🤖: **Plan**\nDraw it.');
  const folder = folderFor();
  const t3 = new FakeT3();
  const watch = await watchOn({ folder, sources: [place.source()], told: t3 });
  await find(folder, watch);
  expect(t3.woken).toEqual([]);
  place.approve('**Plan**');
  await find(folder, watch);
  expect(t3.woken.map((d) => d.target)).toEqual([{ kind: 'project' }]);
  expect(place.holding('🤖: Plan is approved, working on it...').length).toBe(1);
  // What it was told of, it can answer.
  expect(await give(watch, keyOfComment(t3), '- Done in https://example.invalid/logo. I added the logo.')).toMatchObject({ posted: expect.any(String) });
  expect(place.holding('Done in https://example.invalid/logo').length).toBe(1);
}, 60_000);

test('a Doc comment an earlier version kept as from before is looked at again, and queued if no agent has replied to it', async () => {
  const place = docPlace();
  const thread = place.doc.comment({ tab: 't.1', text: '@clanker kept as from before' });
  const folder = folderFor();
  const t3 = new FakeT3();
  // As 0.15.0 left it: the comment taken as from before, and never told.
  await stop(await watchOn({ folder, sources: [place.source()], told: t3 }));
  const db = new Database(watchDatabase(folder));
  try {
    db.query(`INSERT INTO comments (key, source, found, kind, post, target_key, target, ref, url, found_at) VALUES (?, 'google-doc:doc-1', 'before', 'comment', ?, 'project a-project', '{}', '{}', 'https://example.invalid', 1)`)
      .run(keyOf({ of: 'google-doc:doc-1', id: `${thread.commentId}/${thread.headPost.postId}` }), `${thread.commentId}/${thread.headPost.postId}`);
    beforeMigrations(db);
  } finally { db.close(); }
  const watch = await watchOn({ folder, sources: [place.source()], told: t3 });
  await find(folder, watch);
  expect(t3.woken.length).toBe(1);
  expect(head(t3.woken).message).toContain('kept as from before');
}, 60_000);

test('a comment in the second its pull request was first watched is delivered, since which came first is not known', async () => {
  const place = pullsPlace();
  const folder = folderFor();
  const t3 = new FakeT3();
  const watch = await watchOn({ folder, sources: [place.source()], told: t3 });
  place.comment('in that second');
  await find(folder, watch);
  expect([t3.keys().length, head(t3.woken).message.includes('in that second')]).toEqual([1, true]);
}, 60_000);

test('a 👍 taken back and given again, or given after a 👎 and taken back, is acknowledged and delivered once', async () => {
  const place = pullsPlace();
  const folder = folderFor();
  const t3 = new FakeT3();
  const watch = await watchOn({ folder, sources: [place.source()], told: t3 });
  await find(folder, watch);
  place.later();
  place.comment('change this');
  await find(folder, watch);
  await give(watch, keyOfComment(t3), RENAME_PLAN);
  place.later();
  await find(folder, watch);
  const plan = findOrThrow(place.github.notes, (n) => n.body.includes('**Plan**'));
  // Each change is read with the next change to the pull request: a verdict stops the cheap poll asking.
  const again = async (...contents: ReadonlyArray<'THUMBS_UP' | 'THUMBS_DOWN'>) => {
    plan.reactions.length = 0;
    for (const content of contents) place.github.react(plan, content);
    place.github.note({ on: place.pull, text: 'something else', kind: 'line' });
    place.later();
    await find(folder, watch);
  };
  await again('THUMBS_UP');
  expect([place.holding('Plan is approved').length, t3.woken.length]).toEqual([1, 2]);
  await again('THUMBS_UP');
  await again('THUMBS_DOWN');
  await again('THUMBS_UP');
  expect(place.holding('Plan is approved').length).toBe(1);
  expect(t3.woken.filter((w) => w.message.includes('plan approved')).length).toBe(1);
}, 90_000);

test('a reply asked for while the watch starts waits for it, and is answered by the watch that started', async () => {
  let start: (watch: CommentWatch) => void = () => {};
  const watch = startedCommentWatch(new Promise<CommentWatch>((resolve) => { start = resolve; }));
  const replied = watch.reply({ key: 'k', text: 'words' });
  const watched = watch.watching();
  start({ notWatching: noValue, watching: async () => ({ state: 'nothing set up' }), reply: async (words) => ({ posted: `posted ${words.text}` }), flags: async () => [], changeFlag: async () => ({ refused: 'no flags' }) });
  expect([await replied, await watched]).toEqual([{ posted: 'posted words' }, { state: 'nothing set up' }]);
});

test('a watch that could not start says why to what is asked of it', async () => {
  const watch = startedCommentWatch(Promise.reject(new Error('no database')));
  expect(await watch.reply({ key: 'k', text: 'words' })).toEqual({ refused: expect.stringContaining('it could not start') });
  expect(await watch.watching()).toMatchObject({ state: 'not watching', reason: expect.stringContaining('no database') });
});

test('a rejected plan is told, gets no acknowledgement, and takes no words', async () => {
  const place = pullsPlace();
  const folder = folderFor();
  const t3 = new FakeT3();
  const watch = await watchOn({ folder, sources: [place.source()], told: t3 });
  await find(folder, watch);
  place.later();
  place.comment('change this');
  await find(folder, watch);
  await give(watch, keyOfComment(t3), RENAME_PLAN);
  place.later();
  await find(folder, watch);
  place.github.react(findOrThrow(place.github.notes, (n) => n.body.includes('**Plan**')), 'THUMBS_DOWN');
  await find(folder, watch);
  expect(at(t3.woken, 1).message).toContain('plan rejected');
  expect(place.holding('Plan is approved')).toEqual([]);
  const { key } = head(rows<{ key: string }>(folder, "SELECT key FROM comments WHERE kind = 'plan rejected'"));
  expect(await give(watch, key, '- But I think so.')).toHaveProperty('refused');
}, 60_000);

test('an acknowledgement with its hidden line is found on GitHub with no record of it here, as posted or as an agent of an earlier version edited it, in either wording; the Done in is a reply beside it', async () => {
  for (const { text, wording } of [
    { text: 'Plan is approved, working on it...', wording: (line: string) => line },
    { text: 'Done in https://example.invalid/commit: renamed it.', wording: (line: string) => line },
    { text: 'Plan is approved, working on it...', wording: (line: string) => line.replace('skill-sync comment-watch:', 'pr-comment-daemon:') },
  ]) {
    const place = pullsPlace();
    const folder = folderFor();
    const t3 = new FakeT3();
    const watch = await watchOn({ folder, sources: [place.source()], told: t3 });
    await find(folder, watch);
    place.later();
    place.github.note({ on: place.pull, text: '🤖: **Plan**\nRename it.', kind: 'line' });
    const plan = last(place.github.notes);
    place.github.react(plan, 'THUMBS_UP');
    const line = acknowledgementLine(`${place.github.nodeId(plan)}/approved`);
    // What a daemon before this one left, with no record of it in this one's database.
    place.github.note({ on: place.pull, text: `🤖: ${text}\n\n${wording(line)}`, kind: 'line', thread: plan.id });
    await find(folder, watch);
    expect([place.holding('plan approval').length, t3.woken.length]).toEqual([1, 1]);
    expect(await give(watch, keyOfComment(t3), '- Done in https://example.invalid/2. I renamed the tab.')).toMatchObject({ posted: expect.any(String) });
    expect(place.holding('plan approval')).toEqual([`🤖: ${text}\n\n${wording(line)}`]);
    expect(place.holding('Done in https://example.invalid/2')).toEqual([expect.stringMatching(/^🤖: - Done in https:\/\/example\.invalid\/2\. I renamed the tab\.\n\n/)]);
    await stop(watch);
  }
}, 90_000);

test('a full Docs plan keeps its approval target when its timing receipt is retried separately', async () => {
  const place = docPlace();
  const folder = folderFor();
  const t3 = new FakeT3();
  const start = () => watchOn({ folder, sources: [place.source()], told: t3 });
  const watch = await start();
  place.comment('rename the tab');
  await find(folder, watch);
  const key = keyOfComment(t3);
  const available = 2048 - Buffer.byteLength(`🤖: ${RENAME_PLAN}`);
  const plan = RENAME_PLAN + 'é'.repeat(Math.floor(available / 2)) + 'x'.repeat(available % 2);
  place.service.faults.push({ on: async request => await place.isReply(request) && (await request.clone().text()).includes('Harness:'), does: 'lost' });
  const handed = await Effect.runPromise(handOver({
    store: watch.store, sources: [place.source()], tag: TAG, now: () => Date.now() / 1000,
  })({ key, text: withModel(plan) }));
  expect(handed).toHaveProperty('id');
  await post(watch);
  expect(await Effect.runPromise(Effect.gen(() => watch.store.isAnswered(key)))).toBeFalse();
  expect(place.holding(RENAME_PLAN)).toEqual([`🤖: ${plan}`]);
  const receipt = head(place.holding('Harness:'));
  expect(receipt).toContain('Total:');
  expect(Buffer.byteLength(receipt)).toBeLessThanOrEqual(2048);
  await stop(watch);
  const next = await start();
  ahead += 61;
  await post(next);
  expect(await give(next, key, plan)).toHaveProperty('posted');
  expect(place.holding(RENAME_PLAN)).toHaveLength(1);
  expect(place.holding('Harness:')).toEqual([receipt]);
  place.approve(RENAME_PLAN);
  await find(folder, next);
  expect(last(t3.woken).message).toContain('plan approved');
}, 60_000);

test("a Doc's comment ids that differ only in case are two comments", async () => {
  const place = docPlace();
  const folder = folderFor();
  const t3 = new FakeT3();
  const watch = await watchOn({ folder, sources: [place.source()], told: t3 });
  await find(folder, watch);
  place.doc.comment({ tab: 't.1', text: '@clanker one' }).commentId = 'AAAAbC';
  place.doc.comment({ tab: 't.1', text: '@clanker two' }).commentId = 'AAAABc';
  for (const t of place.doc.threads) t.headPost.postId = 'p';
  await find(folder, watch);
  expect(new Set(t3.keys()).size).toBe(2);
  for (const [i, key] of t3.keys().entries()) await give(watch, key, `- This is answer ${i}.`);
  expect(place.holding('🤖: - This is answer').length).toBe(2);
}, 60_000);

test('a platform view draws the watch with each of its workflows', async () => {
  const watch = await watchOn({ folder: folderFor(), sources: [docPlace().source()], told: new FakeT3() });
  const view = await Effect.runPromise(watch.platform.view({ now: Date.now() / 1000, top: 'Comment watch' }));
  expect(view.workflows.map((w) => w.name)).toEqual(['Retention', 'Find comments', 'Deliver comments', 'Post reply', 'Settle plan', 'Review thread title', 'Hand over feedback', 'Ask for progress', 'Request missing replies', 'Comment watch']);
});

test('every place the kinds are tested on is here', () => { expect(PLACES.map((p: { readonly name: string; readonly make: () => Place; readonly fromBefore: boolean }) => p.name)).toEqual(['a Google Doc', 'pull requests', 'a Figma file']); });

const expectTimedSlack = (slack: FakeSlack, root: string, body: string) => {
  const sent = last(slack.posts);
  expect(sent.thread_ts).toBe(root);
  const [words, footer] = sent.text.split('\n\n');
  expect(words).toBe(body);
  expect(footer).toMatch(/^\*\*Harness:\*\* t3\n\*\*Model:\*\* test-model-1\n\*\*Read\*\*: .+\n\*\*Waiting\*\*: .+\n\*\*Agentic\*\*: .+\n\*\*Total\*\*: .+$/);
  expect(sent.blocks[0]).toMatchObject({ type: 'rich_text' });
  expect(postedText({ ...last(slack.messages), text: 'collapsed fallback' })).toBe(sent.text);
};

test('Slack keeps 👀 through redrafting, restart and a lost response, then recognizes the posted reply once', async () => {
  const slack = new FakeSlack();
  const folder = folderFor();
  const jev = new FakeJev();
  const told = new FakeT3();
  const source = () => slack.source(path.join(folder, 'tokens'));
  const start = () => watchOn({ folder, told, jev, sources: [source()] });
  const watch = await start();
  await find(folder, watch);
  const ts = slack.say({ text: MENTION + ' test' });
  const eyes = slack.reactors({ ts, name: 'eyes' });
  eyes.add('UOTHER');
  await find(folder, watch);
  const key = keyOfComment(told);
  expect(eyes.has('UAGENT')).toBe(true);
  jev.fragmentsIn.add('Test successful.');
  expect(await give(watch, key, '- Test successful.')).toEqual({ refused: expect.stringContaining('sent back to drafting') });
  await deliver(watch);
  expect(last(told.woken).message).toContain('Redraft it');
  await stop(watch);
  const next = await start();
  await find(folder, next);
  expect(eyes.has('UAGENT')).toBe(true);
  slack.faults.push({ on: (request) => request.url.endsWith('/chat.postMessage'), does: 'lost' });
  // Keep the draft timestamp after the dispatch. The give helper backdates its first clock read.
  const handed = await Effect.runPromise(handOver({
    store: next.store, sources: [source()], tag: TAG, now: () => Date.now() / 1000,
  })({ key, text: withModel(ANSWER) }));
  expect(handed).toHaveProperty('id');
  await post(next);
  expect(slack.posts).toHaveLength(1);
  expect(await Effect.runPromise(Effect.gen(() => next.store.isAnswered(key)))).toBe(false);
  await find(folder, next);
  expect(eyes.has('UAGENT')).toBe(true);
  ahead += 61;
  await post(next);
  await find(folder, next);
  expect(await Effect.runPromise(Effect.gen(() => next.store.isAnswered(key)))).toBe(true);
  expect([...eyes]).toEqual(['UOTHER']);
  expect(slack.posts).toHaveLength(1);
  expectTimedSlack(slack, ts, '🤖: ' + ANSWER);
  expect(rows(folder, 'SELECT assignment FROM comment_reply_durations')).toEqual([{ assignment: 't3' }]);
  expect(jev.asked).toEqual(['- Test successful.', ANSWER]);
}, 60_000);

test('Slack retries a lost image reply with the same footer after its last image', async () => {
  const slack = new FakeSlack();
  const folder = folderFor();
  const told = new FakeT3();
  const source = slack.source(path.join(folder, 'tokens'));
  const uploads: string[] = [];
  Object.defineProperty(source, 'images', {
    value: Option.some(function* () {
      return {
        reference: Option.none(),
        *upload(image: { readonly alt: string }, receipt: { readonly previous: Option.Option<string> }) {
          if (Option.isSome(receipt.previous)) return receipt.previous.value;
          uploads.push(image.alt);
          return 'F' + uploads.length;
        },
        *verify() {},
      };
    }),
  });
  const watch = await watchOn({ folder, told, sources: [source] });
  await find(folder, watch);
  slack.say({ text: MENTION + ' show the images' });
  await find(folder, watch);
  const key = keyOfComment(told);
  const directory = path.join(watchHeld(folder), 'images', key, 'draft');
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64');
  for (const file of ['first.png', 'last.png']) fs.writeFileSync(path.join(directory, file), png);
  const text = JSON.stringify({ parts: [
    { text: '- I checked the first image.' }, { path: 'draft/first.png', alt: 'First' },
    { text: '- I checked the last image.' }, { path: 'draft/last.png', alt: 'Last' },
  ] });
  const handed = await Effect.runPromise(handOver({ store: watch.store, sources: [source], tag: TAG, now: () => Date.now() / 1000 })({ key, text: withModel(text) }));
  expect(handed).toHaveProperty('id');
  slack.faults.push({ on: r => r.url.endsWith('/chat.postMessage'), does: 'lost' });
  await post(watch);
  expect(await Effect.runPromise(Effect.gen(() => watch.store.isAnswered(key)))).toBeFalse();
  const message = last(slack.messages);
  expect(postedFiles(message)).toEqual([{ remote: 'F1', alt: 'First', after: 1 }, { remote: 'F2', alt: 'Last', after: 2 }]);
  expect(postedText(message)).toStartWith('🤖: - I checked the first image.\n- I checked the last image.\n\n**Harness:** t3\n');
  expect(postedText(message)).toBe(head(slack.posts).text);
  ahead += 61;
  await post(watch);
  expect(await Effect.runPromise(Effect.gen(() => watch.store.isAnswered(key)))).toBeTrue();
  expect(uploads).toEqual(['First', 'Last']);
  expect(slack.posts).toHaveLength(1);
}, 30_000);

const slackTask = (key: string) => {
  const taskId = `node:delegated-task:command%3Amcp%3A72092621-9802-44ba-95ac-2afbee9fdacf%3Adelegate-task%3Aslack-${key}-1`;
  const threadId = taskId.replace('node:', 'thread:');
  const run = `run:thread:${encodeURIComponent(threadId)}:ordinal:1`;
  const task = {
    taskId, childNodeId: taskId, childThreadId: threadId, childRunId: run, providerInstanceId: 'codex',
    status: 'running', workState: 'working', hasPendingChildRuns: false, latestTerminalRunId: noValue,
    latestTerminalStatus: noValue, pendingApproval: noValue, hasPendingQuestion: false, summary: noValue,
  };
  const thread = {
    threadId, parentThreadId: 'owner', relationshipToParent: 'subagent', projectId: 'project', providerInstanceId: 'codex',
    status: 'running', latestRunId: run, activeRunId: run, pendingRequestCount: 0, archived: false, settled: false,
  };
  return { task, thread, run };
};

test.each(['queued', 'prepared', 'recovery'])('Slack withdraws a stale %s approval without blocking valid work for the same project', async (stage) => {
  const folder = folderFor();
  const slack = new FakeSlack();
  const told = new FakeT3();
  const file = path.join(folder, 'tokens');
  const source = slack.source(file);
  const first = await watchOn({ folder, told, sources: [source] });
  const listing = await Effect.runPromise(Effect.gen(function* () {
    const initial = yield* source.newSince(Option.none());
    slack.say({ text: MENTION + ' rename' });
    const request = yield* source.newSince(Option.some(initial.cursor));
    yield* source.reply(head(request.events).event, '🤖: ' + RENAME_PLAN);
    slack.reactors({ ts: last(slack.messages).ts, name: '+1' }).add('UPERSON');
    return yield* source.newSince(Option.some(request.cursor));
  }));
  const event = head(listing.events).event;
  expect(event.kind).toBe('plan approved');
  const { key } = event;
  const { task, thread, run } = slackTask(key);
  const other = { ...event, key: keyOf({ of: 'another', id: key }), kind: 'comment' as const, text: 'Keep this request.' };
  const takeOther = () => Effect.runPromise(Effect.gen(() => first.store.take({ source: 'other',
    listing: { ...listing, events: [{ event: other, before: false, reopens: false, conversation: other.ref }] }, pickup: Option.none(), tag: Option.none(), *classify() { return 'queued'; }, at: 2 })));
  await Effect.runPromise(Effect.gen(() => first.store.take({ source: 'slack', listing, pickup: Option.none(), tag: Option.none(), *classify() { return 'queued'; }, at: 1 })));
  if (stage === 'recovery') {
    await deliver(first);
    expect(told.woken).toHaveLength(1);
    const failed = JSON.stringify({ attempt: 1,
      task: { ...task, status: 'failed', workState: 'result_available', latestTerminalRunId: run, latestTerminalStatus: 'failed' },
      thread: { ...thread, status: 'failed', activeRunId: noValue } });
    expect(await first.reply({ key, text: failed })).toHaveProperty('waiting');
    await takeOther();
  } else {
    await takeOther();
    if (stage === 'prepared') {
      told.faults.push('down');
      await deliver(first);
      expect(rows(folder, 'SELECT id FROM comment_deliveries WHERE told_at IS NULL')).toHaveLength(1);
    }
  }
  const before = told.woken.length;
  const prepared = EffectArray.head(rows<{ id: string }>(folder, 'SELECT id FROM comment_deliveries WHERE told_at IS NULL'));
  await stop(first);
  const channels = stage === 'queued' ? [{ channel: 'COTHER' }]
    : [{ channel: CHANNEL, watchId: 'new' }];
  const changed = slack.source(file, channels.map((c) => ({ ...c, kind: 'slack-channel' })));
  const next = await watchOn({ folder, told, sources: [changed] });
  expect(await next.reply({ key, text: JSON.stringify({ attempt: 1, task, thread }) })).toEqual({ refused: 'this bot no longer watches this channel' });
  await deliver(next);
  await deliver(next);
  expect(told.woken.slice(before)).toHaveLength(1);
  const sent = last(told.woken);
  expect(sent.message).toContain(other.text);
  expect(sent.message).not.toContain(key);
  if (stage === 'prepared') expect(sent.id).toBe(Option.getOrThrow(prepared).id);
  if (stage === 'queued') {
    // Prepare refuses a stale acknowledgement before a delivery exists to withdraw.
    expect(rows(folder, "SELECT key, delivery FROM comments WHERE kind = 'plan approved'")).toEqual([{ key, delivery: noValue }]);
    expect(rows(folder, "SELECT key FROM comment_posts WHERE purpose = 'acknowledgement' AND refused IS NOT NULL AND posted_at IS NULL")).toEqual([{ key }]);
    expect(fs.readdirSync(watchHeld(folder))).not.toContain(`event-${key}.json`);
  } else {
    expect(rows(folder, 'SELECT key FROM comment_withdrawals')).toEqual([{ key }]);
  }
  expect(await Effect.runPromise(Effect.gen(() => next.store.toDeliver()))).toEqual([]);
}, 60_000);

test('Slack posts only the claimed worker’s result, recovering a lost post across a restart, and a person settles it once, deleting its thread', async () => {
  const slack = new FakeSlack();
  const folder = folderFor();
  const told = new FakeT3();
  const jev = new FakeJev();
  const start = async () => {
    const source = slack.source(path.join(folder, 'tokens'));
    const watch = await watchOn({ folder, told, jev, sources: [source] });
    return { source, watch };
  };
  const first = await start();
  await find(folder, first.watch);
  const root = slack.say({ text: MENTION + ' rename the tab' });
  await find(folder, first.watch);
  const question = keyOfComment(told);
  expect(await first.watch.reply({ key: question, text: RENAME_PLAN })).toHaveProperty('posted');
  await idle(first.watch, 'Post reply');
  expectTimedSlack(slack, root, '🤖: ' + RENAME_PLAN);
  const plan = last(slack.messages).ts;
  const approval = slack.reactors({ ts: plan, name: '+1' });
  approval.add('UPERSON');
  await find(folder, first.watch);
  const key = keyOfComment(told);
  expect(key).not.toBe(question);
  expect(last(told.woken).message).toContain(`delegate_task once with clientRequestId slack-${key}-1`);
  expect(last(told.woken).message).toContain('t3_thread_read.thread');
  expect(last(told.woken).message).toContain('already posted there');
  expect(slack.posts.at(-1)).toMatchObject({ thread_ts: root, text: '🤖: Plan is approved, working on it...' });
  expect(await Effect.runPromise(Effect.gen(() => first.watch.store.isAnswered(key)))).toBeFalse();
  expect(rows(folder, 'SELECT * FROM discord_attempts')).toEqual([]);
  expect(slack.posts).toHaveLength(2);

  const { task, thread, run } = slackTask(key);
  const claim = JSON.stringify({ attempt: 1, task, thread, threadTitle: 'Totals tab' });
  const result = {
    attempt: 1,
    task: { ...task, status: 'completed', workState: 'result_available', latestTerminalRunId: run, latestTerminalStatus: 'completed', summary: 'Done.' },
    thread: { ...thread, status: 'completed', activeRunId: noValue },
  };
  const verified = `- Done in https://github.com/example/project/commit/${'a'.repeat(40)}. I renamed the tab.\n- The [checks](https://github.com/example/project/actions/runs/123) passed.`;
  const done = JSON.stringify({ ...result, verified });
  const reply = (text: string) => first.watch.reply({ key, text });
  for (const text of [verified, done.replaceAll(`slack-${key}-1`, `slack-${question}-1`), claim.replace('"project"', '"elsewhere"')]) expect(await reply(text)).toHaveProperty('refused');
  // An internally consistent task, thread and run from the same project can still be for another plan.
  for (const other of [`slack-${question}-1`, `discord-${key}-1`, `slack-${key}-10`, `another-slack-${key}-1`]) {
    expect(await reply(claim.replaceAll(`slack-${key}-1`, other))).toHaveProperty('refused');
  }
  expect(await reply(JSON.stringify({ attempt: 1, task: { ...task, childNodeId: 'other' }, thread }))).toHaveProperty('refused');
  expect(slack.posts).toHaveLength(2);
  const started = await reply(claim);
  expect(started).toHaveProperty('posted');
  expect(await reply(claim)).toEqual(started);
  await idle(first.watch, 'Post reply');
  expect(slack.posts).toHaveLength(2);
  // A Claim's title is reviewed as on any source, and Slack's own conversations change nothing for it.
  expect(await Effect.runPromise(Effect.gen(() => first.watch.store.titles.pending()))).toHaveLength(1);
  const requests = slack.requests.length;
  await reviewTitles(folder, first.watch);
  expect(rows(folder, 'SELECT suggestion, outcome FROM comment_title_suggestions')).toEqual([{ suggestion: '', outcome: KEPT }]);
  expect(slack.requests.length).toBe(requests);
  for (const invalid of [
    { ...result.task, taskId: 'other' }, { ...result.task, latestTerminalStatus: 'failed' },
    { ...result.task, hasPendingChildRuns: true }, { ...result.task, pendingApproval: { requestId: 'pending' } },
  ]) expect(await reply(JSON.stringify({ ...result, task: invalid, verified }))).toHaveProperty('refused');
  expect(await reply(JSON.stringify(result))).toHaveProperty('waiting');
  jev.fragmentsIn.add('Tab renamed.');
  expect(await reply(done.replace('I renamed the tab.', 'Tab renamed.'))).toHaveProperty('refused');
  await idle(first.watch, 'Post reply');
  await deliver(first.watch);
  expect(last(told.woken).message).toContain('owning topical thread owner');
  expect(rows(folder, 'SELECT * FROM comment_completions')).toEqual([]);

  expect(await Option.getOrThrow(Option.fromUndefinedOr(asWritten.get(first.watch)))({ key, text: done })).toEqual({ refused: `The reply was sent back to drafting. ${MODEL_MISSING_FAILURE}` });
  await idle(first.watch, 'Post reply');
  await deliver(first.watch);
  expect(last(told.woken).message).toContain(MODEL_MISSING_FAILURE);
  expect(last(told.woken).message).toContain('owning topical thread owner');
  expect(rows(folder, 'SELECT * FROM comment_completions')).toEqual([]);
  const handed = await Effect.runPromise(handOver({
    store: first.watch.store, sources: [first.source], tag: TAG, now: () => Date.now() / 1000, t3Project: 'project',
  })({ key, text: withModel(done) }));
  expect(handed).toHaveProperty('id');
  slack.faults.push({ on: (r) => r.url.endsWith('/chat.postMessage'), does: 'lost' });
  await post(first.watch);
  await until('Slack completion', () => slack.posts.length === 3);
  await idle(first.watch, 'Post reply');
  const completion = last(slack.messages).ts;
  expectTimedSlack(slack, root, '🤖: ' + verified);
  expect(rows(folder, 'SELECT * FROM comment_completions')).toEqual([]);
  await stop(first.watch);

  ahead += 61;
  const second = await start();
  await post(second.watch);
  await until('completion receipt', () => rows(folder, 'SELECT * FROM comment_completions').length === 1);
  expect(rows(folder, 'SELECT source, work_id, run_id, post FROM comment_completions')).toEqual([
    { source: 'slack', work_id: key, run_id: run, post: `TONE/${CHANNEL}/${completion}` },
  ]);
  expect(await second.watch.reply({ key, text: done })).toHaveProperty('posted');
  expect(slack.posts).toHaveLength(3);
  // The workflow never adds a ✅ of its own: the Done settles nothing until a person says so, and a ✅ on the plan is no signal.
  const onPlan = slack.reactors({ ts: plan, name: 'white_check_mark' });
  onPlan.add('UOTHER');
  await find(folder, second.watch);
  await settleAll(folder, second.watch);
  expect(rows(folder, 'SELECT * FROM comment_settle_signals')).toEqual([]);
  const onDone = slack.reactors({ ts: completion, name: 'white_check_mark' });
  onDone.add('UOTHER');
  await find(folder, second.watch);
  await settleAll(folder, second.watch);
  await stop(second.watch);
  expect(rows(folder, 'SELECT said, outcome, settled FROM comment_settle_signals')).toEqual([{ said: '✅ on the Done', outcome: 'deleted the thread', settled: 1 }]);
  // The notice was the last post, and the thread went with everything in it.
  expect(slack.posts).toHaveLength(4);
  expect(slack.posts.at(-1)).toMatchObject({ thread_ts: root, text: `🤖: ${RESOLVING}` });
  expect(slack.messages.filter((m) => m.ts === root || m.thread_ts === root)).toEqual([]);
  // A restart settles nothing again.
  const toldBefore = told.woken.length;
  const third = await start();
  await find(folder, third.watch);
  await settleAll(folder, third.watch);
  await post(third.watch);
  expect(slack.posts).toHaveLength(4);
  expect(told.woken).toHaveLength(toldBefore);
}, 90_000);

/** A Slack plan approved and its worker claimed, with the turns its updates need. */
const claimedInSlack = async () => {
  const slack = new FakeSlack();
  const folder = folderFor();
  const told = new FakeT3();
  const watch = await watchOn({ folder, told, sources: [slack.source(path.join(folder, 'tokens'))] });
  await find(folder, watch);
  const root = slack.say({ text: MENTION + ' rename the tab' });
  await find(folder, watch);
  expect(await watch.reply({ key: keyOfComment(told), text: RENAME_PLAN })).toHaveProperty('posted');
  await idle(watch, 'Post reply');
  slack.reactors({ ts: last(slack.messages).ts, name: '+1' }).add('UPERSON');
  await find(folder, watch);
  const key = keyOfComment(told);
  const { task, thread, run } = slackTask(key);
  expect(await watch.reply({ key, text: JSON.stringify({ attempt: 1, task, thread }) })).toHaveProperty('posted');
  await idle(watch, 'Post reply');
  /** One turn: Ask for progress, the delivery it queues and the post it keeps, each waited for to its end. */
  const turn = async () => {
    await watch.askForProgress();
    await idle(watch, 'Ask for progress');
    await deliver(watch);
    await post(watch);
  };
  // As T3 shows them once the first run has ended: the task keeps that end, whatever later runs do in its child.
  const ended = {
    task: { ...task, status: 'completed', workState: 'result_available', latestTerminalRunId: run, latestTerminalStatus: 'completed' },
    thread: { ...thread, status: 'completed', activeRunId: noValue },
  };
  return { slack, folder, told, watch, root, key, task, thread, run, ended, turn };
};
const SLACK_VERIFIED = `- Done in https://github.com/example/project/commit/${'a'.repeat(40)}. I renamed the tab.\n- The [checks](https://github.com/example/project/actions/runs/123) passed.`;

test("a Slack plan's thread gets a check-in each hour its worker turn runs, by Slack's own reply, from its owning parent or saying it gave no update, and none after the Done", async () => {
  const { slack, told, watch, root, key, task, thread, ended, turn } = await claimedInSlack();
  const woken = told.woken.length;
  // A minute before the hour nothing is asked; at the hour the owning parent is.
  ahead += 3600 - 60;
  await turn();
  expect(told.woken).toHaveLength(woken);
  ahead += 60;
  await turn();
  await until('the request for a check-in', () => told.woken.length === woken + 1);
  expect(last(told.woken).message).toContain('Forward this progress request to the owning topical thread owner');
  const update = '- Done: I renamed the tab in the code.\n- Remaining: CI is running on the branch now.';
  expect(await watch.reply({ key, text: JSON.stringify({ attempt: 1, task, thread, progress: update }) })).toHaveProperty('posted');
  await idle(watch, 'Post reply');
  expectTimedSlack(slack, root, `🤖: 1 hour check-in:\n${update}`);
  // With no report within two minutes of the next hour's request, the check-in says the parent gave no update.
  ahead += 3600;
  await turn();
  await until('the second request', () => told.woken.length === woken + 2);
  ahead += 2 * 60;
  await turn();
  expect(slack.posts.at(-1)).toMatchObject({ thread_ts: root, text: "🤖: 2 hour check-in: (@clanker didn't give an update)" });
  // The Done ends the turn: no request and no check-in follows it.
  expect(await watch.reply({ key, text: JSON.stringify({ attempt: 1, ...ended, verified: SLACK_VERIFIED }) })).toHaveProperty('posted');
  await idle(watch, 'Post reply');
  const posts = slack.posts.length;
  for (let hours = 1; hours <= 3; hours += 1) {
    ahead += 3600;
    await turn();
  }
  expect([slack.posts.length, told.woken.length]).toEqual([posts, woken + 2]);
  expectTimedSlack(slack, root, '🤖: ' + SLACK_VERIFIED);
}, 90_000);

test("a Slack plan's Blocked post ends its worker's turn, and the person's tagged answer starts the child's next turn, whose check-ins count from its start", async () => {
  const { slack, folder, told, watch, root, key, thread, run, ended, turn } = await claimedInSlack();
  const blocked = [
    '- Done: I renamed the tab in the code.',
    '- Remaining: The old name is still linked from the docs, so you choose what happens to it.',
    '- Should the old name keep working?',
    '  - Redirect the old name to the new one (recommended).',
    '  - Remove the old name.',
  ].join('\n');
  expect(await watch.reply({ key, text: JSON.stringify({ attempt: 1, ...ended, blocked }) })).toHaveProperty('posted');
  await idle(watch, 'Post reply');
  expectTimedSlack(slack, root, `🤖: **Blocked**\n${blocked}\n- Answer by replying with @clanker: a reply without the tag doesn't reach the agent.`);
  // No check-in is asked while no turn runs.
  const woken = told.woken.length;
  ahead += 2 * 3600;
  await turn();
  expect(told.woken).toHaveLength(woken);
  // The person answers in the thread, tagging the agent: an ordinary comment, which the owning thread is told of.
  slack.say({ thread_ts: root, text: MENTION + ' Redirect it.' });
  await find(folder, watch);
  await until('the answer', () => told.woken.length === woken + 1);
  expect(last(told.woken).message).toContain('Redirect it.');
  // The owning thread sends it into the same child: T3 shows the turn it starts as the ended task's pending child run.
  const second = run.replace(':ordinal:1', ':ordinal:2');
  const going = { attempt: 1, task: { ...ended.task, hasPendingChildRuns: true }, thread: { ...thread, latestRunId: second, activeRunId: second } };
  expect(await watch.reply({ key, text: JSON.stringify(going) })).toHaveProperty('posted');
  ahead += 3600 - 60;
  await turn();
  expect(told.woken).toHaveLength(woken + 1);
  ahead += 60;
  await turn();
  await until('the request for a check-in', () => told.woken.length === woken + 2);
  const update = '- Done: I redirected the old name.\n- Remaining: CI is running on the branch now.';
  expect(await watch.reply({ key, text: JSON.stringify({ ...going, progress: update }) })).toHaveProperty('posted');
  await idle(watch, 'Post reply');
  expectTimedSlack(slack, root, `🤖: 1 hour check-in:\n${update}`);
  // That turn's Done is the plan's.
  const done = { attempt: 1, task: { ...ended.task, latestTerminalRunId: second }, thread: { ...ended.thread, latestRunId: second } };
  expect(await watch.reply({ key, text: JSON.stringify({ ...done, verified: SLACK_VERIFIED }) })).toHaveProperty('posted');
  expect(rows(folder, 'SELECT run_id FROM comment_completions')).toEqual([{ run_id: second }]);
}, 90_000);

test('a title suggested with a Slack reply is taken, posted without it, and changes nothing', async () => {
  const slack = new FakeSlack();
  const folder = folderFor();
  const told = new FakeT3();
  const watch = await watchOn({ folder, told, sources: [slack.source(path.join(folder, 'tokens'))] });
  await find(folder, watch);
  slack.say({ text: MENTION + ' can you read this channel?' });
  await find(folder, watch);
  const key = keyOfComment(told);
  expect(last(told.woken).message).toContain(`This conversation has no title yet, so a title is optional. ${SUGGEST_TITLE}`);
  expect(await watch.reply({ key, text: JSON.stringify({ text: ANSWER, threadTitle: 'Read access' }) })).toMatchObject({ posted: expect.any(String) });
  await idle(watch, 'Post reply');
  expect(slack.posts).toHaveLength(1);
  expect(JSON.stringify(slack.posts)).not.toContain('Read access');
  const requests = slack.requests.length;
  await reviewTitles(folder, watch);
  expect(rows(folder, 'SELECT suggestion, outcome FROM comment_title_suggestions')).toEqual([{ suggestion: '', outcome: KEPT }]);
  expect(slack.requests.length).toBe(requests);
}, 60_000);

/** The recorded Confluence thread whose first post asks the agent for a change. */
const CONFLUENCE_THREAD = '5748031525';

test('a title suggested with a Confluence reply is taken, posted without it, and changes nothing', async () => {
  const site = FakeSite.recorded();
  const folder = folderFor();
  const told = new FakeT3();
  const source = new ConfluencePageSource({ kind: 'confluence', site: SITE, pages: [DRAFT], tag: TAG }, { session: site });
  const watch = await watchOn({ folder, told, sources: [source] });
  await find(folder, watch);
  site.post({ page: DRAFT, parent: CONFLUENCE_THREAD, author: SOMEONE, text: `Can @${TAG} say why the fox is red?` });
  await find(folder, watch);
  const key = keyOfComment(told);
  expect(last(told.woken).message).toContain(`This conversation has no title yet, so a title is optional. ${SUGGEST_TITLE}`);
  const writes = () => site.requests.filter((r) => r.method !== 'GET').length;
  const before = writes();
  expect(await watch.reply({ key, text: JSON.stringify({ text: ANSWER, threadTitle: 'Fox colour' }) })).toMatchObject({ posted: expect.any(String) });
  await idle(watch, 'Post reply');
  expect(writes()).toBeGreaterThan(before);
  expect(JSON.stringify(site.requests)).not.toContain('Fox colour');
  const requests = site.requests.length;
  await reviewTitles(folder, watch);
  expect(rows(folder, 'SELECT suggestion, outcome FROM comment_title_suggestions')).toEqual([{ suggestion: '', outcome: KEPT }]);
  expect(site.requests.length).toBe(requests);
}, 60_000);

for (const { name, make } of PLACES) {
  /** A comment answered with a plan, posted and read back, on a watch whose agent step answers with `lesson`. */
  const planned = async ({ lesson = Option.none<string>(), losesAnswers }: { readonly lesson?: Option.Option<string>; readonly losesAnswers?: number } = {}) => {
    const place = make();
    const folder = folderFor();
    const t3 = new FakeT3();
    const writer = new FakeWriter(() => JSON.stringify({ lesson: Option.getOrNull(lesson) }));
    const refinement = refinementIntake(
      path.join(folder, 'refinement'),
      Option.match(Option.fromUndefinedOr(losesAnswers), { onNone: () => ({}), onSome: (count) => ({ losesAnswers: count }) }),
    );
    const watch = await watchOn({ folder, sources: [place.source()], told: t3, writer, handOverFeedback: refinement.handOver });
    await find(folder, watch);
    place.later();
    place.comment('rename the tab');
    await find(folder, watch);
    expect(await give(watch, keyOfComment(t3), RENAME_PLAN)).toMatchObject({ posted: expect.any(String) });
    place.later();
    await find(folder, watch);
    return { place, folder, t3, writer, refinement, watch };
  };
  /** One run of Hand over feedback, waited for to its end. */
  const handOverFeedback = async (watch: Watch) => { await watch.handOverFeedback(); await idle(watch, 'Hand over feedback'); };
  const finished = (folder: string) => rows<{ outcome: string }>(folder, 'SELECT outcome FROM comment_feedback WHERE finished_at IS NOT NULL ORDER BY rowid').map((r) => r.outcome);

  test(`${name}: explicit feedback is handed to skill refinement once, as the words after the marker, with no agent asked, and approves nothing`, async () => {
    const up = await planned();
    up.place.post('rename the tab', '@clanker FEEDBACK: yes, always link the failing run');
    up.place.later();
    await find(up.folder, up.watch);
    await handOverFeedback(up.watch);
    expect(await up.refinement.items()).toEqual([{ id: expect.stringMatching(/-explicit-feedback-[0-9a-f]{24}$/), text: 'yes, always link the failing run' }]);
    expect(up.writer.requests).toEqual([]);
    const told = up.t3.woken.map((d) => d.message).join('\n');
    expect(told).toContain('handed to skill refinement by the watch');
    expect(told).not.toContain('plan approved');
    expect(up.place.holding('Plan is approved')).toEqual([]);
    // Read again and handed over again, it makes no second item.
    await find(up.folder, up.watch);
    await handOverFeedback(up.watch);
    expect(await up.refinement.items()).toHaveLength(1);
  }, 60_000);

  test(`${name}: a comment on the pending plan without the marker goes to Find lesson, and only the lesson is handed over`, async () => {
    const lesson = 'Ask which name to use before planning a rename.';
    const up = await planned({ lesson: Option.some(lesson) });
    up.place.reply('rename the tab', 'use the name the team chose in the design doc');
    up.place.later();
    await find(up.folder, up.watch);
    await handOverFeedback(up.watch);
    expect(await up.refinement.items()).toEqual([{ id: expect.stringMatching(/-plan-lesson-[0-9a-f]{24}$/), text: lesson }]);
    expect(up.writer.requests).toHaveLength(1);
    const asked = head(up.writer.requests);
    expect(asked.system).toContain('Leave out every name of a person, company, product, repository');
    expect(asked.prompt).toContain('I will rename the tab.');
    expect(asked.prompt).toContain('use the name the team chose in the design doc');
    expect(up.t3.woken.map((d) => d.message).join('\n')).toContain('the watch hands any lesson in it for other work to skill refinement itself');
  }, 60_000);

  test(`${name}: a comment with no reusable lesson hands nothing over, and a comment on no pending plan never reaches Find lesson`, async () => {
    const up = await planned({ lesson: Option.none() });
    up.place.reply('rename the tab', 'thanks, that looks right');
    up.place.comment('what time is it?');
    up.place.later();
    await find(up.folder, up.watch);
    await handOverFeedback(up.watch);
    expect(await up.refinement.items()).toEqual([]);
    expect(up.writer.requests).toHaveLength(1);
    expect(finished(up.folder)).toEqual(['no reusable lesson']);
  }, 60_000);

  test(`${name}: a hand-over whose answer was lost is retried onto the item it made, and the lesson is not looked for again`, async () => {
    const lesson = 'Confirm the target before planning a rename.';
    const up = await planned({ lesson: Option.some(lesson), losesAnswers: 1 });
    up.place.reply('rename the tab', 'no, the other tab');
    up.place.post('rename the tab', '@clanker FEEDBACK: say which tab a plan changes');
    up.place.later();
    await find(up.folder, up.watch);
    // The first hand-over puts its item in, and its answer is lost: that comment rests until the next turn.
    await handOverFeedback(up.watch);
    expect(finished(up.folder)).toEqual([]);
    await handOverFeedback(up.watch);
    expect(finished(up.folder)).toHaveLength(1);
    // The next turn hands it over again, onto the item its first try made.
    ahead += 60;
    await handOverFeedback(up.watch);
    expect(finished(up.folder)).toHaveLength(2);
    expect((await up.refinement.items()).map((i) => i.text).sort()).toEqual([lesson, 'say which tab a plan changes']);
    expect(up.writer.requests).toHaveLength(1);
  }, 60_000);
}

/** The variants `skill-sync flag show` says cannot run here, with why, for a watch whose subscriptions are `agents`. */
const cannotRun = async (input: { readonly folder: string; readonly agents: Option.Option<WriterSelection> }) => {
  const told = new FakeT3();
  const sources = [docPlace().source()];
  const variants = experimentVariants({ folder: input.folder, sources, claudeCommand: noUndefined, account: path.join(input.folder, '.claude'), agents: Option.getOrUndefined(input.agents) });
  const watch = await watchOn({ folder: input.folder, sources, told, variants });
  return (await watch.flags()).flatMap((flag) => flag.unavailable);
};

test.each([
  { provider: 'claude' as const, account: '.claude-test' },
  { provider: 'codex' as const, account: '.codex' },
])('with a $provider subscription that can run here, flag show reports custom runnable: its adapter comes with skill-sync', async ({ provider, account }) => {
  const folder = folderFor();
  const home = path.join(folder, 'home');
  // The provider's CLI where its installer puts it, and no adapter installed anywhere.
  const cli = path.join(home, '.local', 'bin', provider);
  fs.mkdirSync(path.dirname(cli), { recursive: true });
  fs.writeFileSync(cli, '#!/bin/sh\n', { mode: 0o755 });
  const agents = liveWritersOption({ home, scratch: path.join(folder, 'agents'), claudeCommand: provider === 'claude' ? cli : noUndefined, subscriptions: [{ provider, account, model: 'm' }] });
  expect(await cannotRun({ folder, agents })).toEqual([{ variant: 'native', reason: 'no claude CLI was found on this machine' }]);
});

test('flag show says why custom cannot run: no subscription can run here, or none can start its adapter', async () => {
  expect((await cannotRun({ folder: folderFor(), agents: Option.none() })).find((u) => u.variant === 'custom')).toEqual({ variant: 'custom', reason: NO_SUBSCRIPTION });
  const withoutAdapter: InferenceSubscription = {
    tool: 'claude:.claude', provider: 'claude', model: 'm', acpAgent: () => Option.none(),
    async available() { return { ...WRITER_AVAILABILITY_DEFAULTS, available: true }; },
    *write() { return yield* Effect.fail(new WriterError({ reason: 'never asked to write' })); },
  };
  expect((await cannotRun({ folder: folderFor(), agents: Option.some(selectWriter([withoutAdapter])) })).find((u) => u.variant === 'custom')).toEqual({
    variant: 'custom', reason: 'no inference subscription here can start its Agent Client Protocol agent: no Node.js was found to run it on, or skill-sync\'s install lacks it',
  });
});

test('overlapping project watches deliver once and a lost ticket reply is recognized after restart', async () => {
  const fixture = new FakeProject();
  const folder = folderFor();
  const told = new FakeT3();
  const start = () => watchOn({ folder, told, sources: [fixture.source(), fixture.source(2)] });
  const watch = await start();
  await find(folder, watch);
  fixture.changed = new Date(Date.now() + 1000).toISOString();
  await find(folder, watch);
  expect(told.keys()).toHaveLength(1);
  expect(head(told.woken).target).toMatchObject({ kind: 'project' });
  expect(head(told.woken).message).toContain('ticket context');
  const key = keyOfComment(told);
  fixture.service.faults.push({ on: (r) => r.method === 'POST' && r.url.endsWith('/comments'), does: 'lost' });
  expect(await give(watch, key, ANSWER)).toHaveProperty('waiting');
  expect(fixture.written).toEqual(['/repos/o/r/issues/1/comments']);
  await stop(watch);
  ahead += 61;
  const restarted = await start();
  await post(restarted);
  await find(folder, restarted);
  expect(await Effect.runPromise(Effect.gen(() => restarted.store.isAnswered(key)))).toBe(true);
  expect(fixture.written).toHaveLength(1);
  expect(told.keys()).toEqual([key]);
}, 60_000);

test('a saved project delivery is withdrawn if the ticket leaves before T3 accepts it', async () => {
  const fixture = new FakeProject();
  const folder = folderFor();
  const told = new FakeT3();
  const start = () => watchOn({ folder, told, sources: [fixture.source()] });
  const watch = await start();
  await find(folder, watch);
  told.faults.push('down', 'down', 'down');
  fixture.changed = new Date(Date.now() + 1000).toISOString();
  await find(folder, watch);
  expect(rows(folder, 'SELECT id FROM comment_deliveries WHERE told_at IS NULL')).toHaveLength(1);
  await stop(watch);
  fixture.active = false;
  told.faults.length = 0;
  const restarted = await start();
  await deliver(restarted);
  expect(told.woken).toHaveLength(0);
  expect(rows(folder, 'SELECT key FROM comment_withdrawals')).toHaveLength(1);
  expect(fixture.written).toHaveLength(0);
}, 60_000);

test.each([false, true])('confirmed Slack replies clear only the bot receipt before the next scan, removal failure: %s', async (fail) => {
  const slack = new FakeSlack();
  const folder = folderFor();
  const told = new FakeT3();
  const start = () => watchOn({ folder, told, sources: [slack.source(path.join(folder, 'tokens'))] });
  const watch = await start();
  await find(folder, watch);
  const root = slack.say({ text: 'Conversation' });
  const ts = slack.say({ thread_ts: root, text: MENTION + ' please check' });
  const eyes = slack.reactors({ ts, name: 'eyes' });
  eyes.add('UOTHER');
  await find(folder, watch);
  expect(eyes.has('UAGENT')).toBeTrue();
  if (fail) slack.faults.push({
    on: request => request.url.endsWith('/reactions.remove'),
    does: { answer: () => Response.json({ ok: false, error: 'internal_error' }) },
  });
  const key = keyOfComment(told);
  expect(await give(watch, key, ANSWER)).toHaveProperty('posted');
  expect(await Effect.runPromise(Effect.gen(() => watch.store.isAnswered(key)))).toBeTrue();
  expect(eyes.has('UAGENT')).toBe(fail);
  const calls = slack.requests.map(r => new URL(r.url).pathname);
  expect(calls.indexOf('/api/reactions.remove')).toBeGreaterThan(calls.indexOf('/api/chat.postMessage'));
  await stop(watch);
  const restarted = await start();
  await find(folder, restarted);
  await post(restarted);
  expect([...eyes]).toEqual(['UOTHER']);
  expect(slack.posts).toHaveLength(1);
}, 60000);

for (const { name, make } of PLACES) {
  // Where the watch cannot close a discussion (Figma), nothing it sends can fail to close one, and its thread shows as one
  // settling changes nothing, so an agent's unanswered request there gets no fixed reply: a Figma file's own test says what does.
  const resolves = make().resolves;
  if (resolves) test(`${name}: each unanswered comment in a settled discussion gets the watch's fixed reply once, and wakes no agent`, async () => {
    const place = make();
    const folder = folderFor();
    const t3 = new FakeT3();
    const writer = new FakeWriter();
    const start = () => watchOn({ folder, sources: [place.source()], told: t3, writer });
    const watch = await start();
    await find(folder, watch);
    place.later();
    place.comment('make a logo');
    await find(folder, watch);
    expect(t3.woken).toHaveLength(1);
    // No Done came first, and the request is still unanswered: a person's COMPLETE settles it anyway.
    place.later();
    place.post('make a logo', 'clanker COMPLETE');
    await find(folder, watch);
    await settleAll(folder, watch);
    const settled = [{ said: 'clanker COMPLETE', settled: 1, finished: 1 }];
    const signalsOf = () => rows(folder, 'SELECT said, settled, finished_at IS NOT NULL AS finished FROM comment_settle_signals');
    expect(signalsOf()).toEqual(settled);
    // The reply waits for the discussion to be settled, and is tried again a turn later.
    ahead += FIND_EVERY_SECONDS + 1;
    await post(watch);
    expect(place.holding(SETTLED_REPLY)).toEqual([`🤖: ${SETTLED_REPLY}`]);
    place.later();
    place.reply('make a logo', 'and a favicon too');
    await find(folder, watch);
    await post(watch);
    expect(t3.woken).toHaveLength(1);
    expect(place.holding(SETTLED_REPLY)).toHaveLength(2);
    expect(rows(folder, "SELECT delivery IS NULL AS undelivered FROM comments WHERE found = 'settled' ORDER BY rowid")).toEqual([{ undelivered: 0 }, { undelivered: 1 }]);
    // Read again, and after a restart, neither is answered again, and the discussion its place shows closed is not settled again.
    await find(folder, watch);
    await post(watch);
    expect(signalsOf()).toEqual(settled);
    await stop(watch);
    const next = await start();
    await find(folder, next);
    await post(next);
    expect(place.holding(SETTLED_REPLY)).toHaveLength(2);
    expect(signalsOf()).toEqual(settled);
    expect(place.holding(RESOLVING)).toEqual([`🤖: ${RESOLVING}`]);
    // The watch's own words: no agent, no style check, no footer.
    expect(t3.woken).toHaveLength(1);
    expect(writer.requests).toEqual([]);
  }, 60_000);

  /** A watch on a fresh place, read once, so what is written next is new. */
  const watched = async (input: { readonly writer?: FakeWriter } = {}) => {
    const place = make();
    const folder = folderFor();
    const t3 = new FakeT3();
    const refinement = refinementIntake(path.join(folder, 'refinement'));
    const watch = await watchOn({ folder, sources: [place.source()], told: t3, handOverFeedback: refinement.handOver, ...input });
    await find(folder, watch);
    place.later();
    return { place, folder, t3, refinement, watch };
  };
  const settledReplies = (place: Place) => place.holding(SETTLED_REPLY);

  /** A discussion a person marked as done, whose signal is found and not acted on yet. */
  const markedDone = async () => {
    const up = await watched();
    up.place.comment('make a logo');
    await find(up.folder, up.watch);
    up.place.later();
    up.place.post('make a logo', 'clanker COMPLETE');
    await find(up.folder, up.watch);
    return up;
  };
  const settleOnce = async (watch: Watch) => { await watch.settle(); await idle(watch, 'Settle plan'); };
  const signals = (folder: string) => rows(folder, 'SELECT settled, finished_at IS NOT NULL AS finished FROM comment_settle_signals ORDER BY rowid');
  const NOTICE = `🤖: ${RESOLVING}`;

  if (resolves) test(`${name}: the discussion says once that it is being resolved, before it is, through a failure to resolve it and a restart`, async () => {
    const { place, folder, t3, watch } = await markedDone();
    place.service.faults.push({ on: place.isSettling, does: 'unreachable' });
    await settleOnce(watch);
    expect(place.holding(RESOLVING)).toEqual([NOTICE]);
    expect(signals(folder)).toEqual([{ settled: 0, finished: 0 }]);
    await stop(watch);
    const next = await watchOn({ folder, sources: [place.source()], told: t3 });
    await settleAll(folder, next);
    expect(place.holding(RESOLVING)).toEqual([NOTICE]);
    expect(signals(folder)).toEqual([{ settled: 1, finished: 1 }]);
    // The notice is the watch's own: it is delivered to no agent and signals nothing.
    await find(folder, next);
    expect(t3.woken).toHaveLength(1);
    expect(signals(folder)).toHaveLength(1);
  }, 60_000);

  test(`${name}: a notice whose answer was lost is found there and not posted again, and the discussion is resolved after it`, async () => {
    const { place, folder, watch } = await markedDone();
    place.service.faults.push({ on: place.isReply, does: 'lost' });
    await settleOnce(watch);
    ahead += 31;
    await settleOnce(watch);
    expect(signals(folder)).toEqual([{ settled: 0, finished: 0 }]);
    ahead += 31;
    await settleAll(folder, watch);
    expect(place.holding(RESOLVING)).toEqual([NOTICE]);
    expect(signals(folder)).toEqual([{ settled: 1, finished: 1 }]);
  }, 60_000);

  test(`${name}: a notice that never arrived is posted again before the discussion is resolved`, async () => {
    const { place, folder, watch } = await markedDone();
    place.service.faults.push({ on: place.isReply, does: 'unreachable' });
    await settleOnce(watch);
    expect(place.holding(RESOLVING)).toEqual([]);
    ahead += 61;
    await settleAll(folder, watch);
    expect(place.holding(RESOLVING)).toEqual([NOTICE]);
    expect(signals(folder)).toEqual([{ settled: 1, finished: 1 }]);
  }, 60_000);

  test(`${name}: a notice the service will not take is not tried again, and the discussion is resolved without it`, async () => {
    const { place, folder, watch } = await markedDone();
    place.service.faults.push({ on: place.isReply, does: { answer: () => new Response('not allowed', { status: 403 }) } });
    await settleAll(folder, watch);
    expect(place.holding(RESOLVING)).toEqual([]);
    expect(signals(folder)).toEqual([{ settled: 1, finished: 1 }]);
  }, 60_000);

  if (resolves) test(`${name}: a permission the watch lacks is named in the discussion once, which stays open, and marking it done again tries again`, async () => {
    const { place, folder, t3, watch } = await markedDone();
    // Two people mark it done before the watch acts on either.
    place.post('make a logo', 'clanker COMPLETE');
    await find(folder, watch);
    place.service.faults.push({ on: place.isSettling, does: { answer: place.forbidden } });
    await settleAll(folder, watch);
    const [missing, ...others] = place.holding('I can’t resolve this conversation');
    expect(others).toEqual([]);
    expect(missing).toMatch(/^🤖: I can’t resolve this conversation, so I left it open\. I need .+\. To grant it, .+\. Then reply “clanker COMPLETE” here\.$/);
    expect(place.holding(RESOLVING)).toEqual([NOTICE]);
    expect(signals(folder)).toEqual([{ settled: 0, finished: 1 }, { settled: 0, finished: 1 }]);
    // It is open: a comment there reaches the agent, and the notices are no signals.
    place.later();
    place.reply('make a logo', 'and a favicon too');
    await find(folder, watch);
    expect(t3.woken).toHaveLength(2);
    expect(signals(folder)).toHaveLength(2);
    place.later();
    place.post('make a logo', 'clanker COMPLETE');
    await find(folder, watch);
    await settleAll(folder, watch);
    expect(signals(folder).at(-1)).toEqual({ settled: 1, finished: 1 });
    expect(place.holding('I can’t resolve this conversation')).toHaveLength(1);
    expect(place.holding(RESOLVING)).toEqual([NOTICE]);
  }, 60_000);

  test(`${name}: a comment read in the same pass as the COMPLETE reaches no agent, and gets the fixed reply once the discussion is settled`, async () => {
    const { place, folder, t3, watch } = await watched();
    place.comment('make a logo');
    place.post('make a logo', 'clanker COMPLETE');
    await find(folder, watch);
    expect(t3.woken).toEqual([]);
    expect(rows(folder, 'SELECT found FROM comments')).toEqual([{ found: 'settled' }]);
    // The reply waits for the discussion to be settled, so it cannot hold that up.
    await post(watch);
    expect(settledReplies(place)).toEqual([]);
    await settleAll(folder, watch);
    ahead += FIND_EVERY_SECONDS + 1;
    await post(watch);
    expect(settledReplies(place)).toEqual([`🤖: ${SETTLED_REPLY}`]);
    await settleAll(folder, watch);
    expect(rows(folder, 'SELECT said, settled FROM comment_settle_signals')).toEqual([{ said: 'clanker COMPLETE', settled: 1 }]);
    expect(t3.woken).toEqual([]);
  }, 60_000);

  test(`${name}: a comment whose discussion is settled before its delivery is told reaches no agent, and gets the fixed reply`, async () => {
    const { place, folder, t3, watch } = await watched();
    t3.faults.push('down');
    place.comment('make a logo');
    await find(folder, watch);
    expect(t3.woken).toEqual([]);
    expect(rows(folder, "SELECT COUNT(*) AS n FROM comment_deliveries WHERE told_at IS NULL")).toEqual([{ n: 1 }]);
    place.later();
    place.post('make a logo', 'clanker COMPLETE');
    await find(folder, watch);
    // A turn later, as the delivery T3 did not take is told again.
    ahead += FIND_EVERY_SECONDS + 1;
    await deliver(watch);
    expect(t3.woken).toEqual([]);
    expect(rows(folder, 'SELECT found FROM comments')).toEqual([{ found: 'settled' }]);
    await settleAll(folder, watch);
    ahead += FIND_EVERY_SECONDS + 1;
    await post(watch);
    await deliver(watch);
    expect(t3.woken).toEqual([]);
    expect(settledReplies(place)).toEqual([`🤖: ${SETTLED_REPLY}`]);
  }, 60_000);

  test(`${name}: an agent's reply handed over after its discussion was settled is not posted, and the agent is told why`, async () => {
    const { place, folder, t3, watch } = await watched();
    place.comment('make a logo');
    await find(folder, watch);
    expect(t3.woken).toHaveLength(1);
    place.later();
    place.post('make a logo', 'clanker COMPLETE');
    await find(folder, watch);
    await settleAll(folder, watch);
    // The agent has not answered, yet it is not asked again: nothing it says would be posted.
    ahead += 3600;
    await find(folder, watch);
    await watch.remind();
    await idle(watch, 'Request missing replies');
    await deliver(watch);
    expect(t3.woken).toHaveLength(1);
    expect(await give(watch, keyOfComment(t3), ANSWER)).toEqual({ refused: IN_SETTLED_DISCUSSION });
    expect(place.holding(ANSWER.slice(2))).toEqual([]);
  }, 60_000);

  test(`${name}: a plan approval in a settled discussion reaches no agent and starts no work, and gets the fixed reply`, async () => {
    const { place, folder, t3, watch } = await watched();
    place.comment('rename the tab');
    await find(folder, watch);
    expect(await give(watch, keyOfComment(t3), RENAME_PLAN)).toMatchObject({ posted: expect.any(String) });
    place.later();
    place.post('rename the tab', 'clanker COMPLETE');
    await find(folder, watch);
    await settleAll(folder, watch);
    place.later();
    place.approve('**Plan**');
    await find(folder, watch);
    await post(watch);
    expect(t3.woken).toHaveLength(1);
    expect(place.holding('Plan is approved')).toEqual([]);
    expect(rows(folder, "SELECT kind, found FROM comments WHERE kind = 'plan approved'")).toEqual([{ kind: 'plan approved', found: 'settled' }]);
    expect(settledReplies(place)).toEqual([`🤖: ${SETTLED_REPLY}`]);
  }, 60_000);

  test(`${name}: an approval waiting for its start message when its discussion is settled reaches no agent, and gets the fixed reply instead`, async () => {
    const { place, folder, t3, watch } = await watched();
    place.comment('rename the tab');
    await find(folder, watch);
    expect(await give(watch, keyOfComment(t3), RENAME_PLAN)).toMatchObject({ posted: expect.any(String) });
    place.later();
    place.service.faults.push({ on: place.isReply, does: { answer: () => new Response('', { status: 502 }) } });
    place.approve('**Plan**');
    await find(folder, watch);
    expect(rows(folder, "SELECT found, delivery IS NULL AS undelivered FROM comments WHERE kind = 'plan approved'")).toEqual([{ found: 'queued', undelivered: 1 }]);
    place.later();
    place.post('rename the tab', 'clanker COMPLETE');
    await find(folder, watch);
    ahead += FIND_EVERY_SECONDS + 1;
    await deliver(watch);
    expect(rows(folder, "SELECT found FROM comments WHERE kind = 'plan approved'")).toEqual([{ found: 'settled' }]);
    await settleAll(folder, watch);
    ahead += FIND_EVERY_SECONDS + 1;
    await post(watch);
    await post(watch);
    expect(t3.woken).toHaveLength(1);
    expect(place.holding('Plan is approved')).toEqual([]);
    expect(settledReplies(place)).toEqual([`🤖: ${SETTLED_REPLY}`]);
  }, 60_000);

  test(`${name}: FEEDBACK in a settled discussion still reaches skill refinement, and gets the fixed reply`, async () => {
    const writer = new FakeWriter();
    const { place, folder, t3, refinement, watch } = await watched({ writer });
    place.comment('make a logo');
    place.post('make a logo', 'clanker COMPLETE');
    await find(folder, watch);
    await settleAll(folder, watch);
    place.later();
    place.reply('make a logo', 'FEEDBACK: always link the failing run');
    await find(folder, watch);
    await watch.handOverFeedback();
    await idle(watch, 'Hand over feedback');
    expect(await refinement.items()).toEqual([{ id: expect.stringMatching(/-explicit-feedback-[0-9a-f]{24}$/), text: 'always link the failing run' }]);
    // The fixed reply held while its discussion was being settled is tried again a turn later.
    ahead += FIND_EVERY_SECONDS + 1;
    await post(watch);
    await post(watch);
    expect(settledReplies(place)).toHaveLength(2);
    expect(t3.woken).toEqual([]);
    expect(writer.requests).toEqual([]);
  }, 60_000);
}

test('a Slack thread the bot was called into midway stays open once settled: its agent is asked for no missing reply, and a follow-up gets the fixed reply', async () => {
  const slack = new FakeSlack();
  const folder = folderFor();
  const told = new FakeT3();
  const watch = await watchOn({ folder, told, sources: [slack.source(path.join(folder, 'tokens'))] });
  await find(folder, watch);
  const root = slack.say({ text: 'The page has no logo.' });
  await find(folder, watch);
  slack.say({ thread_ts: root, text: MENTION + ' make a logo' });
  await find(folder, watch);
  expect(told.woken).toHaveLength(1);
  slack.say({ thread_ts: root, text: 'clanker COMPLETE' });
  await find(folder, watch);
  await settleAll(folder, watch);
  expect(rows(folder, 'SELECT said, outcome, settled FROM comment_settle_signals')).toEqual([{ said: 'clanker COMPLETE', outcome: KEPT_OPEN, settled: 1 }]);
  ahead += 3600;
  await find(folder, watch);
  await watch.remind();
  await idle(watch, 'Request missing replies');
  await deliver(watch);
  expect(told.woken).toHaveLength(1);
  expect(rows(folder, 'SELECT COUNT(*) AS n FROM comment_reminders')).toEqual([{ n: 0 }]);
  expect(await give(watch, keyOfComment(told), ANSWER)).toEqual({ refused: IN_SETTLED_DISCUSSION });
  expect(slack.posts.map((p) => p.text)).toEqual([`🤖: ${RESOLVING}`]);
  // People talking there is left alone, and a follow-up that mentions the bot gets the fixed reply, not the agent.
  slack.say({ thread_ts: root, text: 'Thanks, that looks right.' });
  await find(folder, watch);
  slack.say({ thread_ts: root, text: MENTION + ' What about the next tab?' });
  await find(folder, watch);
  await post(watch);
  await settleAll(folder, watch);
  expect(told.woken).toHaveLength(1);
  expect(slack.posts.map((p) => p.text)).toEqual([`🤖: ${RESOLVING}`, `🤖: ${SETTLED_REPLY}`]);
  expect(slack.messages.some((m) => m.ts === root)).toBeTrue();
}, 60_000);

test("a Figma thread stays open in Figma once settled: it says so once, its agent is asked for no missing reply, people talking are left alone, and a follow-up gets the fixed reply, through a restart", async () => {
  const place = figmaPlace();
  const folder = folderFor();
  const told = new FakeT3();
  const start = () => watchOn({ folder, told, sources: [place.source()] });
  const watch = await start();
  await find(folder, watch);
  place.comment('make a logo');
  await find(folder, watch);
  expect(told.woken).toHaveLength(1);
  place.post('make a logo', 'clanker COMPLETE');
  await find(folder, watch);
  await settleAll(folder, watch);
  expect(rows(folder, 'SELECT said, outcome, settled FROM comment_settle_signals')).toEqual([{ said: 'clanker COMPLETE', outcome: `${KEPT_OPEN}: Figma's API has no way to resolve a comment`, settled: 1 }]);
  ahead += 3600;
  await find(folder, watch);
  await watch.remind();
  await idle(watch, 'Request missing replies');
  await deliver(watch);
  expect(told.woken).toHaveLength(1);
  expect(rows(folder, 'SELECT COUNT(*) AS n FROM comment_reminders')).toEqual([{ n: 0 }]);
  expect(await give(watch, keyOfComment(told), ANSWER)).toEqual({ refused: IN_SETTLED_DISCUSSION });
  place.post('make a logo', 'Thanks, that looks right.');
  place.reply('make a logo', 'What about the favicon?');
  await find(folder, watch);
  await post(watch);
  await settleAll(folder, watch);
  await stop(watch);
  const next = await start();
  await find(folder, next);
  await post(next);
  await settleAll(folder, next);
  expect(told.woken).toHaveLength(1);
  expect(place.holding('🤖:')).toEqual([`🤖: ${RESOLVING}`, `🤖: ${SETTLED_REPLY}`]);
  expect(place.figma.comments.every((c) => Option.isNone(Option.fromNullOr(c.resolved_at)))).toBeTrue();
}, 60_000);

test.each([
  { name: 'a Google Doc', make: () => {
    const place = docPlace();
    return { place, reopen: () => { for (const thread of place.doc.threads) thread.status = 'OPEN'; }, isOpen: () => place.doc.threads.some((thread) => thread.status !== 'RESOLVED') };
  } },
  { name: 'pull requests', make: () => {
    const place = pullsPlace();
    return { place, reopen: () => { place.github.resolved.clear(); }, isOpen: () => place.github.resolved.size === 0 };
  } },
])('$name: a settled discussion that is open again is resolved on the next poll without a second notice, and one that is resolved is left alone', async ({ make }) => {
  const { place, reopen, isOpen } = make();
  const folder = folderFor();
  const told = new FakeT3();
  const start = () => watchOn({ folder, told, sources: [place.source()] });
  const watch = await start();
  await find(folder, watch);
  place.later();
  place.comment('make a logo');
  place.post('make a logo', 'clanker COMPLETE');
  await find(folder, watch);
  await settleAll(folder, watch);
  ahead += FIND_EVERY_SECONDS + 1;
  await post(watch);
  const settling = async () => (await Promise.all(place.service.requests.map((request) => place.isSettling(request)))).filter(Boolean).length;
  const signals = [{ said: 'clanker COMPLETE', settled: 1, finished: 1 }];
  const kept = () => rows(folder, 'SELECT said, settled, finished_at IS NOT NULL AS finished FROM comment_settle_signals');
  expect([isOpen(), await settling()]).toEqual([false, 1]);
  await find(folder, watch);
  await settleAll(folder, watch);
  expect(await settling()).toBe(1);
  reopen();
  await find(folder, watch);
  expect(kept()).toEqual([{ ...head(signals), finished: 0 }]);
  await stop(watch);
  const restarted = await start();
  await settleAll(folder, restarted);
  expect([isOpen(), await settling(), kept()]).toEqual([false, 2, signals]);
  await find(folder, restarted);
  await settleAll(folder, restarted);
  expect(await settling()).toBe(2);
  expect(place.holding(RESOLVING)).toEqual([`🤖: ${RESOLVING}`]);
}, 60_000);

/** A place where a person resolves the discussion holding `text` with its own control, and opens it again. */
const resolvable = [
  { name: 'a Google Doc', make: () => {
    const place = docPlace();
    const threadOf = (text: string) => findOrThrow(place.doc.threads, (thread) => place.doc.posts(thread).some((p) => p.includes(text)));
    return {
      place,
      // The editor's ✓ shows as a post with no words that resolves the comment, and its reopen as one that opens it.
      resolve: (text: string) => { const thread = threadOf(text); thread.status = 'RESOLVED'; thread.replies.push({ postId: `resolve-${thread.replies.length}`, commentAction: 'RESOLVE', author: { displayName: 'The owner', me: true } }); },
      reopen: (text: string) => { const thread = threadOf(text); thread.status = 'OPEN'; thread.replies.push({ postId: `reopen-${thread.replies.length}`, commentAction: 'REOPEN', author: { displayName: 'The owner', me: true } }); },
      isOpen: (text: string) => threadOf(text).status !== 'RESOLVED',
    };
  } },
  { name: 'pull requests', make: () => {
    const place = pullsPlace();
    const rootOf = (text: string) => { const note = findOrThrow(place.github.notes, (n) => n.body.includes(text)); return Option.getOrElse(Option.fromUndefinedOr(note.thread), () => note.id); };
    return {
      place,
      resolve: (text: string) => { place.github.resolved.add(rootOf(text)); },
      reopen: (text: string) => { place.github.resolved.delete(rootOf(text)); },
      isOpen: (text: string) => !place.github.resolved.has(rootOf(text)),
    };
  } },
];
/** Every request that posts in a discussion, reacts or resolves one. */
const writesTo = async (place: Place) =>
  (await Promise.all(place.service.requests.map(async (request) => (await place.isReply(request)) || (await place.isEyes(request)) || (await place.isSettling(request))))).filter(Boolean).length;
const RESOLVED_BY_A_PERSON = 'resolved by a person';

test.each(resolvable)('$name: a discussion a person resolves while its request is handed over is settled as by COMPLETE, with nothing posted in it, and resolved again without a notice once reopened', async ({ make }) => {
  const { place, resolve, reopen, isOpen } = make();
  const folder = folderFor();
  const told = new FakeT3();
  const watch = await watchOn({ folder, told, sources: [place.source()] });
  await find(folder, watch);
  place.later();
  place.comment('make a logo');
  await find(folder, watch);
  expect(told.woken).toHaveLength(1);
  place.later();
  resolve('make a logo');
  const written = await writesTo(place);
  await find(folder, watch);
  await settleAll(folder, watch);
  const signals = () => rows(folder, 'SELECT said, settled, finished_at IS NOT NULL AS finished FROM comment_settle_signals');
  expect(signals()).toEqual([{ said: RESOLVED_BY_A_PERSON, settled: 1, finished: 1 }]);
  // Its work is not chased: the agent is asked for nothing, no missing reply is queued, and what it hands over is not posted.
  ahead += 3600;
  await find(folder, watch);
  await watch.remind();
  await idle(watch, 'Request missing replies');
  await deliver(watch);
  expect(told.woken).toHaveLength(1);
  expect(rows(folder, 'SELECT (SELECT COUNT(*) FROM comment_reminders) AS reminders, (SELECT COUNT(*) FROM comment_thread_repairs) AS repairs')).toEqual([{ reminders: 0, repairs: 0 }]);
  expect(await give(watch, keyOfComment(told), ANSWER)).toEqual({ refused: IN_SETTLED_DISCUSSION });
  await post(watch);
  // Nothing is posted in it, which would open it again: no notice, no reply, and no resolve of its own.
  expect(await writesTo(place)).toBe(written);
  expect([isOpen('make a logo'), place.holding(RESOLVING), place.holding(ANSWER.slice(2))]).toEqual([false, [], []]);
  // A person opens it again: as after COMPLETE, the watch resolves it again, without a notice, and wakes no agent.
  place.later();
  reopen('make a logo');
  await find(folder, watch);
  expect(signals()).toEqual([{ said: RESOLVED_BY_A_PERSON, settled: 1, finished: 0 }]);
  await settleAll(folder, watch);
  expect([isOpen('make a logo'), signals(), await writesTo(place) - written]).toEqual([false, [{ said: RESOLVED_BY_A_PERSON, settled: 1, finished: 1 }], 1]);
  await find(folder, watch);
  await settleAll(folder, watch);
  expect(await writesTo(place) - written).toBe(1);
  expect(place.holding(RESOLVING)).toEqual([]);
  expect(told.woken).toHaveLength(1);
}, 60_000);

test.each(resolvable)('$name: a request read in the same pass as a person\'s resolve reaches no agent and gets no reply, and one made after a reopen gets the fixed reply', async ({ make }) => {
  const { place, resolve, reopen, isOpen } = make();
  const folder = folderFor();
  const told = new FakeT3();
  const watch = await watchOn({ folder, told, sources: [place.source()] });
  await find(folder, watch);
  place.later();
  place.comment('make a logo');
  resolve('make a logo');
  const written = await writesTo(place);
  await find(folder, watch);
  expect(told.woken).toEqual([]);
  expect(rows(folder, 'SELECT found FROM comments')).toEqual([{ found: 'settled' }]);
  await settleAll(folder, watch);
  ahead += FIND_EVERY_SECONDS + 1;
  await post(watch);
  await post(watch);
  expect(rows(folder, 'SELECT said, settled FROM comment_settle_signals')).toEqual([{ said: RESOLVED_BY_A_PERSON, settled: 1 }]);
  expect([await writesTo(place), place.holding(SETTLED_REPLY), place.holding('👀')]).toEqual([written, [], []]);
  // Asking there opens it again, as replying in a resolved discussion does: that request gets the fixed reply, as after COMPLETE.
  place.later();
  reopen('make a logo');
  place.reply('make a logo', 'and a favicon too');
  await find(folder, watch);
  await settleAll(folder, watch);
  ahead += FIND_EVERY_SECONDS + 1;
  await post(watch);
  expect(told.woken).toEqual([]);
  expect(place.holding(SETTLED_REPLY)).toEqual([`🤖: ${SETTLED_REPLY}`]);
  expect(place.holding(RESOLVING)).toEqual([]);
  await find(folder, watch);
  await settleAll(folder, watch);
  expect(isOpen('make a logo')).toBe(false);
}, 60_000);
