import { pipe } from 'effect';
import { Query, Table } from 'effect-qb';
import { posts, styles } from './tables';

/** The post `ACTIVE_POST` is about. */
export const post = Table.alias(posts, 'post');
const judged = Table.alias(styles, 'judged');

/** A condition on `post`: it still stands, since nothing refused it and Check style passed it or has yet to judge it. */
export const ACTIVE_POST = Query.and(
  Query.isNull(post.refused),
  Query.not(Query.exists(pipe(
    Query.select({ value: judged.id }), Query.from(judged), Query.where(Query.and(Query.eq(judged.id, post.id), Query.neq(judged.verdict, 'passes'))),
  ))),
);
