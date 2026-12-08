import type { Database } from 'bun:sqlite';

export interface FeedbackToSend {
  readonly item: string;
  readonly text: string;
  readonly earlierTries?: string;
}

/** Uses a database dedicated to the managed worker, separate from the legacy intake and engine. */
export const makeFeedbackOutbox = (db: Database) => {
  db.run(`CREATE TABLE IF NOT EXISTS feedback_outbox (
    item TEXT PRIMARY KEY,
    text TEXT NOT NULL,
    earlier_tries TEXT,
    remote_task TEXT
  )`);
  db.run('CREATE TABLE IF NOT EXISTS legacy_refinement_cutover (done INTEGER PRIMARY KEY CHECK (done = 1))');
  db.run('CREATE TABLE IF NOT EXISTS managed_refinement_proof (task TEXT PRIMARY KEY)');
  const insert = db.query('INSERT INTO feedback_outbox (item, text, earlier_tries) VALUES (?, ?, ?) ON CONFLICT (item) DO NOTHING');
  const content = db.query<{ text: string; earlier_tries: string | null }, [string]>('SELECT text, earlier_tries FROM feedback_outbox WHERE item = ?');
  const head = db.query<{ item: string; text: string; earlier_tries: string | null }, []>('SELECT item, text, earlier_tries FROM feedback_outbox WHERE remote_task IS NULL ORDER BY item LIMIT 1');
  const acknowledge = db.query('UPDATE feedback_outbox SET remote_task = ? WHERE item = ? AND remote_task IS NULL');

  const enqueue = db.transaction(({ item, text, earlierTries }: FeedbackToSend) => {
    const previous = content.get(item);
    if (previous !== null && (previous.text !== text || previous.earlier_tries !== (earlierTries ?? null))) {
      throw new Error('Feedback ' + item + ' is already queued with different content');
    }
    insert.run(item, text, earlierTries ?? null);
  });
  const cutOver = () => db.query('SELECT done FROM legacy_refinement_cutover WHERE done = 1').get() !== null;
  const recordInstallation = db.query('INSERT OR IGNORE INTO managed_refinement_proof (task) SELECT remote_task FROM feedback_outbox WHERE remote_task = ? LIMIT 1');
  const installedRealFeedback = () => db.query('SELECT task FROM managed_refinement_proof LIMIT 1').get() !== null;
  const commitLegacy = db.transaction((items: ReadonlyArray<FeedbackToSend>) => {
    if (cutOver()) return;
    for (const item of items) enqueue(item);
    db.run('INSERT INTO legacy_refinement_cutover (done) VALUES (1)');
  });

  const deliverNext = async (send: (item: FeedbackToSend) => Promise<{ readonly task: string }>): Promise<boolean> => {
    const row = head.get();
    if (row === null) return false;
    const result = await send({ item: row.item, text: row.text, ...(row.earlier_tries === null ? {} : { earlierTries: row.earlier_tries }) });
    if (typeof result.task !== 'string' || result.task.length === 0) throw new Error('Feedback acknowledgement did not name a task');
    acknowledge.run(result.task, row.item);
    return true;
  };

  return { enqueue, deliverNext, cutOver, commitLegacy, isEmpty: () => db.query("SELECT 1 FROM feedback_outbox LIMIT 1").get() === null, recordInstallation: (task: string) => { recordInstallation.run(task); }, installedRealFeedback };
};
