/** Opens the comment watch's database file, which holds the comment store's tables and the flag rules. */
import { openDatabase } from '../database';
import { attempt } from './store/attempt';
import { watchDatabaseMigrations } from './watch-database-migrations';

export const openWatchDatabase = (filename: string) =>
  attempt('open the comment watch database', openDatabase({ filename, migrations: watchDatabaseMigrations, migrationsTable: 'comment_watch_migrations' }));
