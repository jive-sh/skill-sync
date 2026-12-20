import { Effect, Option, Schema } from 'effect';
import type { SiteRequest, SiteResponse } from '../confluence-page/session';
import type { HttpApi } from '../http-api';
import type { SourceFailure } from '../interface';
import { denied } from './interface';

export const atlassian = 'https://api.atlassian.com';
const Sites = Schema.Array(Schema.Struct({ id: Schema.String.check(Schema.isPattern(/^[a-zA-Z0-9-]+$/)), url: Schema.String }));

/** A local OAuth grant can cover multiple sites. Match the URL exactly before using its Cloud ID. */
export class JiraOAuth {
  constructor(private readonly origin: string, private readonly api: HttpApi) {}

  *request(request: SiteRequest): Effect.fn.Return<SiteResponse, SourceFailure> {
    const sites = yield* this.api.get(atlassian + '/oauth/token/accessible-resources', Sites);
    const site = sites.body.find((s) => s.url === this.origin);
    if (!site || !request.path.startsWith('/rest/')) return yield* Effect.fail(denied('Jira'));
    const url = `${atlassian}/ex/jira/${site.id}${request.path}`;
    if (request.file) {
      const form = new FormData();
      form.append('file', new Blob([Uint8Array.from(request.file.bytes)], { type: request.file.mime }), request.file.name);
      const json = yield* this.api.upload(url, form, Schema.Unknown, { 'x-atlassian-token': 'no-check' });
      return { status: 200, json, text: '' };
    }
    const response = Option.isSome(request.maybeBody)
      ? yield* this.api.send({ method: 'POST', url, body: request.maybeBody.value, retry: false }, Schema.Unknown)
      : yield* this.api.get(url, Schema.Unknown);
    return { status: 200, json: response.body, text: '' };
  }
}
