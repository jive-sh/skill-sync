import { Option } from 'effect';
import { keyOf } from '../key';
import type { Target } from './source/interface';

export { keyOf };

/** A target's key: the same for the same one, whatever order its parts are in. */
export const targetKey = (t: Target) => keyOf({
  of: t.kind,
  id: t.kind === 'project'
    ? Option.match(Option.filter(Option.fromUndefinedOr(t.partition), (partition) => partition.length > 0), {
      onNone: () => Option.getOrElse(Option.fromUndefinedOr(t.id), () => ''),
      onSome: (partition) => JSON.stringify([t.id, partition]),
    })
    : t.url,
});

/** The stored draft ID commits to the exact words posted for this event. */
export const replyId = (key: string, text: string) => keyOf({ of: key, id: `reply\n${text}` });
