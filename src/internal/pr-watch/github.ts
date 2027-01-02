import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { Array as EffectArray, Option, Schema } from 'effect';
import { findCommand } from '../agents/command';
import type { Rule } from './settings';

export type Ref = { readonly repository: string; readonly number: number };
export type Pr = Ref & { readonly title: string; readonly url: string; readonly head: string };
export type Pull = Pr & { readonly id: string };
export interface GitHub {
  viewer(signal: AbortSignal): Promise<string>;
  reviews(rule: Rule, viewer: string, signal: AbortSignal): Promise<readonly Pull[]>;
  lookup(ref: Ref, viewer: string, signal: AbortSignal): Promise<Pull | null>;
}

const fields = 'id number title url state headRefOid repository { nameWithOwner isArchived }';
const searchQuery = `query Reviews($q:String!, $after:String) {
  viewer { login }
  search(type:ISSUE, query:$q, first:100, after:$after) {
    issueCount pageInfo { endCursor hasNextPage } nodes { ... on PullRequest { ${fields} viewerDidAuthor } }
  }
}`;
const lookupQuery = `query Lookup($owner:String!, $repo:String!, $number:Int!) {
  viewer { login }
  repository(owner:$owner, name:$repo) { pullRequest(number:$number) { ${fields} } }
}`;

const Node = Schema.Struct({
  id: Schema.NonEmptyString, number: Schema.Int, url: Schema.String, title: Schema.String,
  headRefOid: Schema.NonEmptyString, state: Schema.Literals(['OPEN', 'CLOSED', 'MERGED']),
  repository: Schema.Struct({ nameWithOwner: Schema.String, isArchived: Schema.Boolean }),
});
const viewer = Schema.Struct({ login: Schema.NonEmptyString });
const isViewer = Schema.is(Schema.Struct({ viewer }));
const isPage = Schema.is(Schema.Struct({ viewer, search: Schema.Struct({
  issueCount: Schema.Int, pageInfo: Schema.Struct({ hasNextPage: Schema.Boolean, endCursor: Schema.NullOr(Schema.String) }),
  nodes: Schema.Array(Schema.Struct({ ...Node.fields, viewerDidAuthor: Schema.Boolean })),
}) }));
const isLookup = Schema.is(Schema.Struct({ viewer, repository: Schema.NullOr(Schema.Struct({ pullRequest: Schema.NullOr(Node) })) }));

const capture = (match: RegExpMatchArray, index: number): Option.Option<string> =>
  EffectArray.get(match, index).pipe(
    Option.flatMap(Option.fromUndefinedOr),
    Option.filter((value) => value.length > 0),
  );

function openPull(n: typeof Node.Type, organization: string): Option.Option<Pull> {
  const repository = n.repository.nameWithOwner;
  const matchesOrg = Option.exists(
    EffectArray.head(repository.split('/')),
    (owner) => owner.toLowerCase() === organization.toLowerCase(),
  );
  if (!matchesOrg ||
      !/^[\w.-]+\/[\w.-]+$/.test(repository) || n.number <= 0 ||
      n.url !== `https://github.com/${repository}/pull/${n.number}`) throw new Error('Unexpected GitHub PR identity');
  if (n.repository.isArchived || n.state !== 'OPEN') return Option.none();
  return Option.some({ id: n.id, repository, number: n.number, title: n.title, url: n.url, head: n.headRefOid });
}

// Only canonical GitHub links in the configured organization. Slack may wrap the URL in <url|title>.
export function links(texts: readonly string[], organization: string): Ref[] {
  const found = new Map<string, Ref>();
  for (const text of texts) {
    for (const match of text.matchAll(/(?:^|[\s<(\[])https:\/\/github\.com\/([\w.-]+)\/([\w.-]+)\/pull\/(\d+)(?=$|[\s>|/?!#),.\]])/gi)) {
      const maybeOwner = capture(match, 1);
      const maybeRepo = capture(match, 2);
      const maybeNumber = capture(match, 3);
      if (Option.isNone(maybeOwner) || Option.isNone(maybeRepo) || Option.isNone(maybeNumber)) continue;
      const number = Number(maybeNumber.value);
      if (maybeOwner.value.toLowerCase() !== organization.toLowerCase() || !Number.isSafeInteger(number) || number < 1) continue;
      const repository = `${maybeOwner.value}/${maybeRepo.value}`;
      found.set(`${repository.toLowerCase()}#${number}`, { repository, number });
    }
  }
  return [...found.values()];
}

type Query = (query: string, variables: Record<string, string | number>, signal: AbortSignal) => Promise<unknown>;
const run = promisify(execFile);
const isResponse = Schema.is(Schema.Struct({ data: Schema.Unknown, errors: Schema.optionalKey(Schema.Array(Schema.Unknown)) }));

// gh keeps credentials private. CLI failures can contain request details, so only report the failed operation.
export function github(home: string): GitHub {
  const maybeGh = Option.fromUndefinedOr(findCommand({ name: 'gh', home }));
  return queries(async (query, variables, signal) => {
    if (Option.isNone(maybeGh)) throw new Error('PR Watch requires GitHub CLI');
    const args = ['api', '--hostname', 'github.com', 'graphql', '-f', 'query=' + query];
    for (const [name, value] of Object.entries(variables)) args.push(typeof value === 'number' ? '-F' : '-f', `${name}=${value}`);
    let body: unknown;
    try {
      const { stdout } = await run(maybeGh.value, args, { signal, timeout: 30_000, encoding: 'utf8', cwd: home, maxBuffer: 4 * 1024 * 1024 });
      body = JSON.parse(stdout);
    } catch {
      signal.throwIfAborted();
      throw new Error('GitHub request failed');
    }
    if (!isResponse(body) || Option.exists(Option.fromUndefinedOr(body.errors), (errors) => errors.length > 0) || !body.data) {
      throw new Error('Incomplete GitHub response');
    }
    return body.data;
  });
}

export function queries(ask: Query): GitHub {
  return {
    async viewer(signal) {
      const data = await ask('query { viewer { login } }', {}, signal);
      if (!isViewer(data)) throw new Error('Cannot determine authenticated GitHub user');
      return data.viewer.login;
    },
    async reviews(rule, login, signal) {
      const pulls = new Map<string, Pull>();
      const filters = [];
      if (rule.needsMyReview) filters.push('user-review-requested:@me');
      if (rule.needsTeamReview) filters.push('team-review-requested-user:@me');
      for (const filter of filters) {
        const q = `org:${rule.organization} is:open is:pr archived:false -author:@me ${filter}`;
        let after: Option.Option<string> = Option.none();
        let expected: Option.Option<number> = Option.none();
        const cursors = new Set<string>();
        const seen = new Set<string>();
        for (;;) {
          signal.throwIfAborted();
          const variables: Record<string, string | number> = Option.match(after, {
            onNone: () => ({ q }),
            onSome: (cursor) => ({ q, after: cursor }),
          });
          const data = await ask(searchQuery, variables, signal);
          if (!isPage(data) || data.viewer.login !== login) throw new Error('Unexpected GitHub review search response or account');
          const { pageInfo, nodes, issueCount } = data.search;
          if (issueCount > 1000) throw new Error('GitHub review search exceeds the pagination limit');
          const expectedCount = Option.getOrElse(expected, () => issueCount);
          expected = Option.some(expectedCount);
          if (issueCount !== expectedCount || seen.size + nodes.length > expectedCount) throw new Error('Inconsistent GitHub review count');
          for (const n of nodes) {
            if (seen.has(n.id)) throw new Error('Duplicate GitHub review result');
            seen.add(n.id);
            const maybePr = openPull(n, rule.organization);
            // A later team result may show a previously matched PR has since closed.
            if (Option.isSome(maybePr) && !n.viewerDidAuthor) pulls.set(maybePr.value.id, maybePr.value);
            else pulls.delete(n.id);
          }
          if (!pageInfo.hasNextPage) {
            if (seen.size !== issueCount) throw new Error('Incomplete GitHub review search');
            break;
          }
          const maybeEndCursor = Option.fromNullOr(pageInfo.endCursor).pipe(Option.filter((cursor) => cursor.length > 0));
          if (!nodes.length || seen.size >= issueCount || Option.isNone(maybeEndCursor) || cursors.has(maybeEndCursor.value)) {
            throw new Error('Incomplete GitHub review pagination');
          }
          after = maybeEndCursor;
          cursors.add(maybeEndCursor.value);
        }
      }
      return [...pulls.values()];
    },
    async lookup(ref, login, signal) {
      const parts = ref.repository.split('/');
      const maybeOwner = EffectArray.get(parts, 0).pipe(Option.filter((part) => part.length > 0));
      const maybeRepo = EffectArray.get(parts, 1).pipe(Option.filter((part) => part.length > 0));
      if (Option.isNone(maybeOwner) || Option.isNone(maybeRepo)) throw new Error('Missing GitHub repository');
      const owner = maybeOwner.value;
      const repo = maybeRepo.value;
      const data = await ask(lookupQuery, { owner, repo, number: ref.number }, signal);
      if (!isLookup(data) || data.viewer.login !== login) throw new Error('Unexpected GitHub lookup response or account');
      const maybePull = Option.fromNullOr(data.repository).pipe(
        Option.flatMap((repository) => Option.fromNullOr(repository.pullRequest)),
        Option.flatMap((n) => {
          if (n.number !== ref.number || n.repository.nameWithOwner.toLowerCase() !== ref.repository.toLowerCase()) {
            throw new Error('GitHub PR moved');
          }
          return openPull(n, owner);
        }),
      );
      return Option.getOrNull(maybePull);
    },
  };
}
