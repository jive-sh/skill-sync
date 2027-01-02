/** How far the commands of each harness channel are answered: the Slack time up to which every one has its result. */
import { Array as EffectArray, Effect, Option, pipe } from 'effect';
import { Column, Query, Table } from 'effect-qb';
import { databaseFailure, openDatabase } from '../database';
import { channelsMigrations } from './channels-migrations';

const channels = Table.make('channels', { channel: Column.text().pipe(Column.primaryKey), answered_to: Column.text() });

const attempt = <A, E, R>(what: string, work: Effect.Effect<A, E, R>): Effect.Effect<A, string, R> =>
  Effect.mapError(work, (e) => `${what}: ${databaseFailure(e)}`);

export const openChannels = (filename: string) => attempt('the record of the harness channels could not be opened', Effect.map(
  openDatabase({ filename, migrations: channelsMigrations, migrationsTable: 'channels_migrations' }),
  ({ execute }) => ({
    /** None for a channel never read. */
    answeredTo: (channel: string): Effect.Effect<Option.Option<string>, string> => attempt('how far a harness channel is answered could not be read', Effect.map(
      execute(pipe(Query.select({ answeredTo: channels.answered_to }), Query.from(channels), Query.where(Query.eq(channels.channel, channel)))),
      (rows) => Option.map(EffectArray.head(rows), ({ answeredTo }) => answeredTo),
    )),
    recordAnswered: ({ channel, to }: { readonly channel: string; readonly to: string }) => attempt('how far a harness channel is answered could not be recorded', execute(pipe(
      Query.insert(channels, { channel, answered_to: to }),
      Query.onConflict('channel', { update: { answered_to: Query.excluded(channels.answered_to) } }),
    ))),
  }),
));
export type Channels = Effect.Success<ReturnType<typeof openChannels>>;
