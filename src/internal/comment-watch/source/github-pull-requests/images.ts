import { createHash } from 'node:crypto';
import { Effect, Option, Schema } from 'effect';
import { markdownImage, unavailableImages, type ImageProvider, type ReplyImage } from '../../images';
import type { HttpApi } from '../http-api';

const Sha = Schema.String.check(Schema.isPattern(/^[0-9a-f]{40}$/));
const Commit = Schema.Struct({ sha: Sha, commit: Schema.Struct({ tree: Schema.Struct({ sha: Sha }) }) });
const Tree = Schema.Struct({ tree: Schema.Array(Schema.Struct({ path: Schema.String, type: Schema.String, sha: Sha })) });
const blob = Schema.Struct({ encoding: Schema.Literal('base64'), content: Schema.String });
const missing = () => unavailableImages('GitHub needs an identical image on the target repository’s default branch. Skill Sync never commits files or publishes them to a public host.');

/** GitHub has no comment file upload endpoint. Match the Git blob locally, then check the exact pinned bytes. */
export function repositoryImages(api: HttpApi, repo: string): ImageProvider {
  const base = 'https://api.github.com/repos/' + repo;
  const sha = (image: ReplyImage) => createHash('sha1').update('blob ' + image.bytes.length + '\0').update(image.bytes).digest('hex');
  const verify = function* (image: ReplyImage) {
    const { body } = yield* api.get(base + '/git/blobs/' + sha(image), blob);
    if (!Buffer.from(body.content, 'base64').equals(image.bytes)) return yield* Effect.fail(missing());
  };
  return {
    *upload(image, receipt) {
      if (Option.isSome(receipt.previous)) return receipt.previous.value;
      const { body: head } = yield* api.get(base + '/commits/HEAD', Commit);
      const { body } = yield* api.get(base + '/git/trees/' + head.commit.tree.sha + '?recursive=1', Tree);
      const oid = sha(image);
      const found = body.tree.find(entry => entry.type === 'blob' && entry.sha === oid && /\.(?:png|jpe?g|webp)$/i.test(entry.path));
      if (!found) return yield* Effect.fail(missing());
      yield* verify(image);
      const path = found.path.split('/').map(s => encodeURIComponent(s).replaceAll('(', '%28').replaceAll(')', '%29')).join('/');
      return 'https://github.com/' + repo + '/blob/' + head.sha + '/' + path + '?raw=true';
    },
    reference: Option.some(markdownImage),
    verify,
  };
}
