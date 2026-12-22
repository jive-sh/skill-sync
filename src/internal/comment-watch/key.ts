import { keyOf } from '../key';
import type { Target } from './source/interface';

export { keyOf };

/** A target's key: the same for the same one, whatever order its parts are in. */
export const targetKey = (t: Target) => keyOf({ of: t.kind, id: t.kind === 'project' ? (t.partition ? JSON.stringify([t.id, t.partition]) : t.id ?? '') : t.url });

/** The stored draft ID commits to the exact words posted for this event. */
export const replyId = (key: string, text: string) => keyOf({ of: key, id: `reply\n${text}` });
