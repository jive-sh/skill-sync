/** A Confluence site as the signed-in person reaches it: one same-origin request at a time, through their own session. */
import { Effect, Option, Schema } from 'effect';
import { ServiceUnavailable } from '../interface';
import type { ChromeTab } from './chrome-tab';

export interface SiteRequest {
  readonly method: 'GET' | 'POST' | 'PUT' | 'DELETE';
  /** A path on the site, such as `/wiki/api/v2/pages/1`: requests never leave its origin. */
  readonly path: string;
  readonly maybeBody: Option.Option<unknown>;
}

/** What the site answered: its status, its body as JSON where it was JSON, and the start of its text. */
export interface SiteResponse {
  readonly status: number;
  readonly json: unknown;
  readonly text: string;
}

export interface ISiteSession {
  /** Makes one request as the signed-in person; fails only where no answer came back. */
  request(request: SiteRequest): Effect.fn.Return<SiteResponse, ServiceUnavailable>;
}

const Response = Schema.Struct({ status: Schema.Finite, json: Schema.Unknown, text: Schema.String });

/** Page code for one same-origin request with the session cookie. */
const requestScript = (input: SiteRequest) => `
const r = await fetch(${JSON.stringify(input.path)}, {
  method: ${JSON.stringify(input.method)},
  credentials: "same-origin",
  headers: { "Accept": "application/json", "Content-Type": "application/json", "X-Atlassian-Token": "no-check" },
  ${Option.isSome(input.maybeBody) ? `body: ${JSON.stringify(JSON.stringify(input.maybeBody.value))},` : ''}
});
const text = await r.text();
let json = null;
try { json = JSON.parse(text); } catch (e) {}
return { status: r.status, json, text: text.slice(0, 600) };`;

/** The session of the person's signed-in Chrome, through a background tab on the site. */
export class ChromeSiteSession implements ISiteSession {
  constructor(private readonly input: { readonly tab: ChromeTab; readonly service: string }) {}

  *request(request: SiteRequest): Effect.fn.Return<SiteResponse, ServiceUnavailable> {
    // `//host/…` would leave the origin: a listing's next link is Confluence's to give.
    if (!request.path.startsWith('/') || request.path.startsWith('//')) return yield* Effect.die(`a site request's path must be a path on the site: ${request.path}`);
    const raw = yield* this.input.tab.run(requestScript(request));
    return yield* Effect.mapError(Schema.decodeUnknownEffect(Response)(raw), (e) => new ServiceUnavailable({
      service: this.input.service, reason: `the tab's answer had no status: ${e.message.slice(0, 200)}`, plain: `${this.input.service}'s answer could not be read`,
    }));
  }
}
