import { Array as EffectArray, Effect, Option, Schema } from 'effect';
import { unavailableImages, type ImageProvider, type ReplyImage } from '../../images';
import { keyOf } from '../../key';
import type { TrackedImage } from '../../store/images';
import type { HttpApi } from '../http-api';
import { ServiceUnavailable, type SourceFailure } from '../interface';

const recordGet = <V>(record: Readonly<Record<string, V>>, key: string): Option.Option<V> => Option.fromUndefinedOr(record[key]);
const isNonEmpty = (value: string): boolean => value.length > 0;

export const DRIVE = 'https://www.googleapis.com';
const files = DRIVE + '/drive/v3/files/';
const Id = Schema.String.check(Schema.isPattern(/^[\w-]+$/));
const Permission = Schema.Struct({
  id: Id, type: Schema.String, role: Schema.String, emailAddress: Schema.optionalKey(Schema.String),
  deleted: Schema.optionalKey(Schema.Boolean), expirationTime: Schema.optionalKey(Schema.String),
  pendingOwner: Schema.optionalKey(Schema.Boolean),
});
const Permissions = Schema.Struct({ permissions: Schema.Array(Permission), nextPageToken: Schema.optionalKey(Schema.String) });
const Uploaded = Schema.Struct({
  id: Id, name: Schema.String, ownedByMe: Schema.Boolean, trashed: Schema.Boolean,
  appProperties: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)),
  sha256Checksum: Schema.optionalKey(Schema.String),
});
const fields = 'id,name,ownedByMe,trashed,appProperties,sha256Checksum';
const unsafe = () => unavailableImages('Drive cannot confirm a private upload with exactly the document’s named audience.');
const pending = () => new ServiceUnavailable({ service: 'Drive', plain: 'Drive has not confirmed the image yet.', reason: 'Drive has not confirmed the image yet.' });
type Identity = Pick<ReplyImage, 'name' | 'digest'>;

/** A preallocated Drive id belongs to one upload. A timeout never creates a second file. */
export class DriveImages {
  constructor(private readonly api: HttpApi, private readonly document: string) {}

  private *audience(id: string) {
    const { body } = yield* this.api.get(files + encodeURIComponent(id) +
      '/permissions?pageSize=100&fields=nextPageToken,permissions(id,type,role,emailAddress,deleted,expirationTime,pendingOwner)', Permissions);
    if (Option.exists(Option.fromUndefinedOr(body.nextPageToken), isNonEmpty) || !body.permissions.some(p => p.role === 'owner') ||
      body.permissions.some(p =>
        !['user', 'group'].includes(p.type) ||
        !Option.exists(Option.fromUndefinedOr(p.emailAddress), isNonEmpty) ||
        Option.contains(Option.fromUndefinedOr(p.deleted), true) ||
        Option.exists(Option.fromUndefinedOr(p.expirationTime), isNonEmpty) ||
        Option.contains(Option.fromUndefinedOr(p.pendingOwner), true),
      )) {
      return yield* Effect.fail(unsafe());
    }
    return body.permissions;
  }

  private *checkAudience(id: string, grant: boolean) {
    const audience = yield* this.audience(this.document);
    const current = yield* this.audience(id);
    if (current.some(p => !audience.some(a => a.id === p.id && a.type === p.type) || !['reader', 'owner'].includes(p.role))) {
      return yield* Effect.fail(unsafe());
    }
    for (const reader of audience) {
      if (current.some(p => p.id === reader.id)) continue;
      if (!grant) return yield* Effect.fail(pending());
      const permission = yield* this.api.send({ method: 'POST', url: files + id + '/permissions?sendNotificationEmail=false&fields=id',
        body: { type: reader.type, role: 'reader', emailAddress: reader.emailAddress } }, Schema.Struct({ id: Id }));
      if (permission.body.id !== reader.id) return yield* Effect.fail(unsafe());
    }
  }

  private marker(thread: string, image: Identity) {
    return keyOf({ of: this.document, id: JSON.stringify([thread, image.name, image.digest]) });
  }

  private *owned(id: string, thread: string, image: Identity): Effect.fn.Return<boolean, SourceFailure> {
    if (!Schema.is(Id)(id)) return yield* Effect.fail(unsafe());
    const response = yield* Effect.result(Effect.gen(() => this.api.get(files + id + '?fields=' + fields, Uploaded)));
    if (response._tag === 'Failure') {
      if (response.failure._tag === 'Refused' && Option.contains(response.failure.status, 404)) return false;
      return yield* Effect.fail(response.failure);
    }
    const file = response.success.body;
    const maybeReplyMarker = Option.flatMap(Option.fromUndefinedOr(file.appProperties), (props) => recordGet(props, 'skillSyncReply'));
    const maybeChecksum = Option.fromUndefinedOr(file.sha256Checksum);
    if (!file.ownedByMe || file.trashed || file.id !== id || file.name !== image.name ||
      !Option.contains(maybeReplyMarker, this.marker(thread, image)) || !Option.contains(maybeChecksum, image.digest)) return yield* Effect.fail(unsafe());
    return true;
  }

  provider(thread: string): ImageProvider {
    const drive = this;
    return {
      *upload(image, receipt) {
        yield* drive.audience(drive.document);
        const maybePrevious = Option.filter(receipt.previous, isNonEmpty);
        let id: string;
        if (Option.isSome(maybePrevious)) {
          id = maybePrevious.value;
        } else {
          const generated = yield* drive.api.get(files + 'generateIds?count=1&space=drive', Schema.Struct({ ids: Schema.Array(Id) }));
          const maybeGenerated = Option.filter(EffectArray.head(generated.body.ids), isNonEmpty);
          if (Option.isNone(maybeGenerated)) return yield* Effect.fail(pending());
          id = maybeGenerated.value;
          yield* receipt.save(id);
        }
        if (Option.isNone(maybePrevious) || !(yield* drive.owned(id, thread, image))) {
          const metadata = { id, name: image.name, mimeType: image.mime, appProperties: { skillSyncReply: drive.marker(thread, image) } };
          const boundary = 'skill-sync-' + crypto.randomUUID();
          const body = Buffer.concat([
            Buffer.from('--' + boundary + '\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n' + JSON.stringify(metadata) +
              '\r\n--' + boundary + '\r\nContent-Type: ' + image.mime + '\r\n\r\n'),
            image.bytes, Buffer.from('\r\n--' + boundary + '--\r\n'),
          ]);
          const created = yield* drive.api.upload(DRIVE + '/upload/drive/v3/files?uploadType=multipart&ignoreDefaultVisibility=true&fields=id',
            body, Schema.Struct({ id: Id }), { 'content-type': 'multipart/related; boundary=' + boundary });
          if (created.id !== id || !(yield* drive.owned(id, thread, image))) return yield* Effect.fail(pending());
        }
        yield* drive.checkAudience(id, true);
        yield* drive.checkAudience(id, false);
        return id;
      },
      reference: Option.some((image) => image.alt + ' https://drive.google.com/file/d/' + image.remote + '/view'),
      *verify(image) {
        if (!(yield* drive.owned(image.remote, thread, image))) return yield* Effect.fail(pending());
        yield* drive.checkAudience(image.remote, false);
      },
    };
  }

  *removeDeleted(thread: string, image: TrackedImage): Effect.fn.Return<boolean, SourceFailure> {
    const result = yield* this.api.get(files + encodeURIComponent(this.document) + '/comments/' + encodeURIComponent(thread) +
      '?includeDeleted=true&fields=id,deleted', Schema.Struct({ id: Schema.String, deleted: Schema.Boolean }));
    if (result.body.id !== thread || !result.body.deleted) return false;
    if (!(yield* this.owned(image.remote, thread, image))) return false;
    yield* this.api.act({ method: 'DELETE', url: files + image.remote });
    return true;
  }
}
