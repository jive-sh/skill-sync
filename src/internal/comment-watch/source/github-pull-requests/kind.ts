/** GITHUB PULL REQUESTS AS A KIND OF PLACE: its settings entries, its source, its watch change and how `skill-sync watching` shows it. */
import { Array as EffectArray, Effect, Option, Schema, SchemaIssue } from 'effect';
import type { SourceSettings } from '../../settings';
import { entryState, readState } from '../../watching';
import type { ISourceKind } from '../kind';
import { GitHubPullRequestsSource } from './impl';
import { GitHubPullRequestsSettings, isGitHubPullRequests, repositoryAuthors } from './settings';

/** GitHub is read and answered as `gh` is signed in on this machine. */
const GH_TOKEN = ['gh', 'auth', 'token'];

const decode = Schema.decodeUnknownEffect(GitHubPullRequestsSettings, { onExcessProperty: 'error' });
const formatIssue = SchemaIssue.makeFormatterDefault();
const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

export const gitHubPullRequestsKind: ISourceKind = {
  kind: 'github-pull-requests',
  decode: (raw) => Effect.mapError(decode(raw), (e) => formatIssue(e.issue)),
  places: (sources) => repositoryAuthors(sources).map((p) => `${p.repository} ${p.author}`.toLowerCase()),
  sources: ({ settings, deps }) => {
    const pairs = repositoryAuthors(settings.sources);
    // Every repository and author in one source: one poll covers them all.
    return pairs.length === 0 ? [] : [new GitHubPullRequestsSource({ pairs, tag: settings.tag }, { client: deps.client, signIn: deps.signIn({ service: 'GitHub', command: GH_TOKEN }) })];
  },
  change: ({ settings, change }) => {
    if (change.kind !== 'pr') return settings;
    const { sources } = settings;
    const { repository, author } = change;
    const existing = repositoryAuthors(sources).some((p) => same(p.repository, repository) && same(p.author, author));
    if (existing === (change.action === 'watch')) return settings;
    if (change.action === 'watch') return { ...settings, sources: [...sources, { kind: 'github-pull-requests', repositories: [repository], authors: [author] }] };
    // A source is a cross product. Only the selected repository loses the author.
    return { ...settings, sources: sources.flatMap((s): ReadonlyArray<SourceSettings> => {
      if (!isGitHubPullRequests(s) || !s.repositories.some((r) => same(r, repository)) || !s.authors.some((a) => same(a, author))) return [s];
      const remainingRepositories = s.repositories.filter((r) => !same(r, repository));
      const remainingAuthors = s.authors.filter((a) => !same(a, author));
      const maybeFirstRepository = EffectArray.head(remainingRepositories);
      const maybeFirstAuthor = EffectArray.head(remainingAuthors);
      const maybeSelected = EffectArray.findFirst(s.repositories, (r) => same(r, repository));
      return [
        ...Option.match(maybeFirstRepository, {
          onNone: () => [],
          onSome: (firstRepository) => [{ ...s, repositories: [firstRepository, ...remainingRepositories.slice(1)] } as const],
        }),
        ...Option.match(maybeSelected, {
          onNone: () => [],
          onSome: (selected) => Option.match(maybeFirstAuthor, {
            onNone: () => [],
            onSome: (firstAuthor) => [{ ...s, repositories: [selected], authors: [firstAuthor, ...remainingAuthors.slice(1)] } as const],
          }),
        }),
      ];
    }) };
  },
  watched: (p) => ({
    kind: 'github-pull-requests', repository: p.name, link: p.link, ...readState(p),
    authors: p.entries.map((e) => ({
      author: e.name,
      link: e.link,
      ...entryState(p, e),
      openPullRequests: Option.match(Option.fromNullOr(e.pulls), {
        onNone: () => [],
        onSome: (pulls) => pulls.map((pull) => ({ ...pull, ...entryState(p, e) })),
      }),
    })),
  }),
  lines: ({ place, line }) => (place.kind !== 'github-pull-requests' ? [] : [
    line({ depth: 0, name: Option.getOrElse(Option.fromNullOr(place.repository), () => 'a repository'), state: place }),
    ...place.authors.flatMap((a) => [
      line({
        depth: 1,
        name: `${Option.getOrElse(Option.fromNullOr(a.author), () => 'an author')}${Option.isNone(Option.fromNullOr(a.failing)) && Option.isSome(Option.fromNullOr(a.lastRead)) && a.openPullRequests.length === 0 ? ' (no open pull requests)' : ''}`,
        state: a,
      }),
      ...a.openPullRequests.map((pull) => line({ depth: 2, name: `${pull.title} #${pull.number}`, state: pull })),
    ]),
  ]),
};
