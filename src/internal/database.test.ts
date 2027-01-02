import { Database as Connection } from 'bun:sqlite';
import { expect, test } from 'bun:test';
import { Data, Effect, Fiber, Option, pipe, type Scope } from 'effect';
import { Column, Query, Table } from 'effect-qb';
import { SqlClient } from 'effect/sql';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { databaseFailure, openDatabase, openToRead, type Database, type Migrations } from './database';

const notes = Table.make('notes', { id: Column.text().pipe(Column.primaryKey), text: Column.text() });
const migrations: Migrations = {
  '1_notes': Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`CREATE TABLE notes (id TEXT PRIMARY KEY, text TEXT NOT NULL)`;
  }),
};
class Stop extends Data.TaggedError('Stop')<Record<string, never>> {}

const onFile = async (use: (file: string) => Generator<Effect.Effect<unknown, unknown, Scope.Scope>, void, never>) => {
  const folder = mkdtempSync(join(tmpdir(), 'database-'));
  try {
    await Effect.runPromise(Effect.scoped(Effect.gen(() => use(join(folder, 'notes.db')))));
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
};
const open = (filename: string) => openDatabase({ filename, migrations, migrationsTable: 'notes_migrations' });
const add = ({ execute }: Database, id: string) => execute(Query.insert(notes, { id, text: `text of ${id}` }));
const ids = ({ execute }: Database) => Effect.map(
  execute(pipe(Query.select({ id: notes.id }), Query.from(notes), Query.orderBy(notes.id))), (rows) => rows.map((row) => row.id),
);

test('a failed transaction keeps nothing it wrote, an inner one included, and runs nothing meant for its commit', () => onFile(function* (file) {
  const database = yield* open(file);
  const done: string[] = [];
  const work = (name: string, fails: boolean) => database.transaction(Effect.gen(function* () {
    yield* add(database, name);
    yield* database.transaction(add(database, `${name}, inner`));
    yield* database.afterCommit(Effect.sync(() => { done.push(name); }));
    expect(done).not.toContain(name);
    if (fails) return yield* new Stop({});
  }));
  expect(yield* Effect.flip(work('failed', true))).toBeInstanceOf(Stop);
  expect(yield* ids(database)).toEqual([]);
  yield* work('kept', false);
  expect(yield* ids(database)).toEqual(['kept', 'kept, inner']);
  expect(done).toEqual(['kept']);
}));

test('a transaction of thousands of statements runs through before anything else here gets a turn', () => onFile(function* (file) {
  const database = yield* open(file);
  const other = new Connection(file);
  other.run('PRAGMA busy_timeout = 0');
  const written = yield* Effect.forkChild(Effect.promise(async () => {
    // Its turn comes as soon as the transaction pauses, with the file still locked.
    await Bun.sleep(0);
    other.run("INSERT INTO notes (id, text) VALUES ('other', '')");
  }));
  yield* Effect.yieldNow;
  yield* database.transaction(Effect.forEach(Array.from({ length: 3000 }, (_, i) => `note ${i}`), (id) => add(database, id)));
  yield* Fiber.join(written);
  other.close();
  expect(yield* ids(database)).toHaveLength(3001);
}));

test('two owners of one file each run their own migrations, once', () => onFile(function* (file) {
  yield* add(yield* open(file), 'first');
  const drafts = Table.make('drafts', { id: Column.text().pipe(Column.primaryKey) });
  const other = yield* openDatabase({
    filename: file, migrationsTable: 'drafts_migrations', migrations: {
      '1_drafts': Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* sql`CREATE TABLE drafts (id TEXT PRIMARY KEY)`;
      }),
    },
  });
  yield* other.execute(Query.insert(drafts, { id: 'draft' }));
  expect(yield* ids(yield* open(file))).toEqual(['first']);
}));

test('a file opened to read refuses a write', () => onFile(function* (file) {
  yield* add(yield* open(file), 'first');
  const reader = yield* openToRead(file);
  expect(yield* ids(reader)).toEqual(['first']);
  expect(databaseFailure(yield* Effect.flip(add(reader, 'second')))).toBe('attempt to write a readonly database');
}));

test('a failure is told in SQLite\'s own words, which say what a retry can fix', () => onFile(function* (file) {
  const database = yield* open(file);
  yield* add(database, 'first');
  expect(databaseFailure(yield* Effect.flip(add(database, 'first')))).toBe('UNIQUE constraint failed: notes.id');
  const broken = yield* Effect.flip(openDatabase({
    filename: file, migrationsTable: 'other_migrations', migrations: {
      '1_notes_again': Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* sql`CREATE TABLE notes (id TEXT)`;
      }),
    },
  }));
  expect(databaseFailure(broken)).toBe('table notes already exists');
  expect(databaseFailure(Option.getOrNull(Option.none()))).toBe('null');
  expect(databaseFailure('plain text')).toBe('plain text');
  expect(databaseFailure({ reason: { cause: { message: 'database is locked' } } })).toBe('database is locked');
  expect(databaseFailure({ cause: { message: 'disk I/O error' } })).toBe('disk I/O error');
  expect(databaseFailure({ message: 'direct message' })).toBe('direct message');
}));

const SQL_BY_HAND = [
  /['"`](?:bun|node):sqlite['"`]|\bBun\.(?:sql|SQL)\b/,
  /\bdb\.(?:query|run|exec|prepare)\(|\.unsafe\b|\bsql(?:<[^`]*>)?`/,
  new RegExp(`['"\`]\\s*(?:${[
    'select\\b[^\'"`]*\\bfrom\\b', 'insert\\s+(?:or\\s+\\w+\\s+)?into\\b', 'replace\\s+into\\b', 'update\\b[^\'"`]*\\bset\\b', 'delete\\s+from\\b',
    'with\\b[^\'"`]*\\bas\\s*\\(', 'create\\s+(?:unique\\s+|temp(?:orary)?\\s+|virtual\\s+)?(?:table|index|view|trigger)\\b',
    'alter\\s+table\\b', 'drop\\s+(?:table|index|view|trigger)\\b', 'pragma\\b', 'begin\\s+(?:transaction|immediate|deferred|exclusive)\\b',
  ].join('|')})`, 'i'),
];
const sqlByHand = (code: string) => SQL_BY_HAND.some((pattern) => pattern.test(code));

test.each([
  { code: 'import { Database } from \'bun:sqlite\';' },
  { code: 'db.query(statement)' },
  { code: 'db.run(statement)' },
  { code: 'yield* sql`${statement}`' },
  { code: 'yield* sql<{ readonly id: string }>`${statement}`' },
  { code: 'sql.unsafe<Row>(statement)' },
  { code: 'const read = "SELECT id\n  FROM notes";' },
  { code: 'const write = `\n  insert or ignore into notes (id) values (?)`;' },
  { code: 'const change = \'UPDATE notes SET text = ?\';' },
  { code: 'const settings = \'PRAGMA synchronous = NORMAL\';' },
])('the check below finds $code', ({ code }) => { expect(sqlByHand(code)).toBe(true); });

test('SQL is written by hand only in migrations, and SQLite is reached only through Effect SQL', async () => {
  const src = join(import.meta.dir, '..');
  const offending: string[] = [];
  for await (const file of new Bun.Glob('**/*.ts').scan(src)) {
    if (file.endsWith('.test.ts') || file.endsWith('-migrations.ts')) continue;
    // The one place that hands a plan's SQL to the client.
    const code = (await Bun.file(join(src, file)).text()).replace(file === 'internal/database.ts' ? 'sql.unsafe<' : /$^/, '');
    if (sqlByHand(code)) offending.push(file);
  }
  expect(offending).toEqual([]);
});
