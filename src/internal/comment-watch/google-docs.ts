import { Effect, Schema } from 'effect';
import { HttpClient } from 'effect/http';
import { readSettings } from './settings';
import { googleSignIn } from './source/google-doc/settings';
import { googleDocsApi, readDoc } from './source/google-doc/impl';
import { tabPaths } from './source/google-doc/doc';
import { HttpApi } from './source/http-api';
import { CommandSignIn } from './source/sign-in';
import { GoogleOAuth } from './source/google-doc/oauth';

const DRIVE = 'https://www.googleapis.com';
const DrivePage = Schema.Struct({
  nextPageToken: Schema.optionalKey(Schema.String),
  files: Schema.optionalKey(Schema.Array(Schema.Struct({ id: Schema.String, name: Schema.String }))),
});

export type DriveDoc = NonNullable<(typeof DrivePage.Type)['files']>[number];
export interface ReadableDoc {
  readonly title: string | null;
  readonly tabs: ReadonlyArray<{ readonly id: string; readonly path: string }>;
}

/** Google sign-in and read operations used by the daemon independently of the running watch. */
export class GoogleDocs {
  constructor(private readonly options: { readonly home: string; readonly settingsFile: string }) {}

  *read(document: string): Effect.fn.Return<ReadableDoc, string, HttpClient.HttpClient> {
    const google = yield* this.connection(document);
    const doc = yield* Effect.mapError(Effect.gen(() => readDoc(googleDocsApi(google), document)), (e) => e.plain);
    return { title: doc.title ?? null, tabs: Array.from(tabPaths(doc), ([id, path]) => ({ id, path })) };
  }

  *list(): Effect.fn.Return<ReadonlyArray<DriveDoc>, string, HttpClient.HttpClient> {
    const { client, signIn, quotaProject } = yield* this.connection();
    const api = new HttpApi({ client, signIn, service: 'Google Drive', origin: DRIVE, scheme: 'Bearer', headers: quotaProject === undefined ? {} : { 'x-goog-user-project': quotaProject } });
    const query = new URLSearchParams({
      q: "mimeType = 'application/vnd.google-apps.document' and trashed = false",
      pageSize: '100',
      fields: 'nextPageToken,files(id,name)',
      includeItemsFromAllDrives: 'true',
      supportsAllDrives: 'true',
    });
    const docs = new Map<string, DriveDoc>();
    const pages = new Set<string>();
    do {
      const { body } = yield* Effect.mapError(Effect.gen(() => api.get(DRIVE + '/drive/v3/files?' + query.toString(), DrivePage)), (e) => e.plain);
      for (const file of body.files ?? []) docs.set(file.id, file);
      if (body.nextPageToken === undefined) break;
      if (pages.has(body.nextPageToken)) return yield* Effect.fail('Google Drive repeated a page token');
      pages.add(body.nextPageToken);
      query.set('pageToken', body.nextPageToken);
    } while (true);
    return [...docs.values()];
  }

  private *connection(document?: string) {
    const settings = yield* readSettings(this.options.settingsFile);
    const account = googleSignIn(settings, document);
    if (account === undefined) return yield* Effect.fail('set commentWatch.google.googleAccount or commentWatch.google.tokenCommand to select a Google sign-in');
    const client = yield* HttpClient.HttpClient;
    const home = this.options.home;
    const signIn = 'googleAccount' in account
      ? new GoogleOAuth({ account: account.googleAccount, home })
      : new CommandSignIn({ service: 'Google', command: account.tokenCommand, home });
    return { client, signIn, ...account };
  }
}
