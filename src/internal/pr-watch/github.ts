import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { Schema } from 'effect';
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

function openPull(n: typeof Node.Type, organization: string): Pull | null {
  const repository = n.repository.nameWithOwner;
  if (repository.split('/')[0]?.toLowerCase() !== organization.toLowerCase() ||
      !/^[\w.-]+\/[\w.-]+$/.test(repository) || n.number <= 0 ||
      n.url !== `https://github.com/${repository}/pull/${n.number}`) throw new Error('Unexpected GitHub PR identity');
  if (n.repository.isArchived || n.state !== 'OPEN') return null;
  return { id: n.id, repository, number: n.number, title: n.title, url: n.url, head: n.headRefOid };
}

// Only canonical GitHub links in the configured organization. Slack may wrap the URL in <url|title>.
export function links(texts: readonly string[], organization: string): Ref[] {
  const found = new Map<string, Ref>();
  for (const text of texts) {
    for (const match of text.matchAll(/(?:^|[\s<(\[])https:\/\/github\.com\/([\w.-]+)\/([\w.-]+)\/pull\/(\d+)(?=$|[\s>|/?!#),.\]])/gi)) {
      const number = Number(match[3]);
      if (match[1]!.toLowerCase() !== organization.toLowerCase() || !Number.isSafeInteger(number) || number < 1) continue;
      const repository = `${match[1]}/${match[2]}`;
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
  const gh = findCommand({ name: 'gh', home });
  return queries(async (query, variables, signal) => {
    if (!gh) throw new Error('PR Watch requires GitHub CLI');
    const args = ['api', '--hostname', 'github.com', 'graphql', '-f', 'query=' + query];
    for (const [name, value] of Object.entries(variables)) args.push(typeof value === 'number' ? '-F' : '-f', `${name}=${value}`);
    let body: unknown;
    try {
      const { stdout } = await run(gh, args, { signal, timeout: 30_000, encoding: 'utf8', cwd: home, maxBuffer: 4 * 1024 * 1024 });
      body = JSON.parse(stdout);
    } catch {
      signal.throwIfAborted();
      throw new Error('GitHub request failed');
    }
    if (!isResponse(body) || body.errors?.length || !body.data) throw new Error('Incomplete GitHub response');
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
        let after: string | undefined;
        let expected: number | undefined;
        const cursors = new Set<string>();
        const seen = new Set<string>();
        for (;;) {
          signal.throwIfAborted();
          const data = await ask(searchQuery, after ? { q, after } : { q }, signal);
          if (!isPage(data) || data.viewer.login !== login) throw new Error('Unexpected GitHub review search response or account');
          const { pageInfo, nodes, issueCount } = data.search;
          if (issueCount > 1000) throw new Error('GitHub review search exceeds the pagination limit');
          expected ??= issueCount;
          if (issueCount !== expected || seen.size + nodes.length > expected) throw new Error('Inconsistent GitHub review count');
          for (const n of nodes) {
            if (seen.has(n.id)) throw new Error('Duplicate GitHub review result');
            seen.add(n.id);
            const pr = openPull(n, rule.organization);
            // A later team result may show a previously matched PR has since closed.
            if (pr && !n.viewerDidAuthor) pulls.set(pr.id, pr);
            else pulls.delete(n.id);
          }
          if (!pageInfo.hasNextPage) {
            if (seen.size !== issueCount) throw new Error('Incomplete GitHub review search');
            break;
          }
          if (!nodes.length || seen.size >= issueCount || !pageInfo.endCursor || cursors.has(pageInfo.endCursor)) {
            throw new Error('Incomplete GitHub review pagination');
          }
          after = pageInfo.endCursor;
          cursors.add(after);
        }
      }
      return [...pulls.values()];
    },
    async lookup(ref, login, signal) {
      const [owner, repo] = ref.repository.split('/');
      if (!owner || !repo) throw new Error('Missing GitHub repository');
      const data = await ask(lookupQuery, { owner, repo, number: ref.number }, signal);
      if (!isLookup(data) || data.viewer.login !== login) throw new Error('Unexpected GitHub lookup response or account');
      const n = data.repository?.pullRequest;
      if (!n) return null;
      if (n.number !== ref.number || n.repository.nameWithOwner.toLowerCase() !== ref.repository.toLowerCase()) throw new Error('GitHub PR moved');
      return openPull(n, owner);
    },
  };
}
