/** GITHUB PULL REQUESTS AS A KIND OF PLACE: its settings entries, its source, its watch change and how `skill-sync watching` shows it. */
import { Effect, Schema, SchemaIssue } from 'effect';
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
    if (change.action === 'watch') {
      const { project } = change;
      const inRepository = sources.filter(isGitHubPullRequests).filter((s) => s.repositories.some((r) => same(r, repository)));
      if (existing && inRepository.every((s) => s.project === project)) return settings;
      // A repository is in one project: watched with another, all of it moves to that one, split from the rest of its entry.
      const moved = sources.flatMap((s): ReadonlyArray<SourceSettings> => {
        if (!isGitHubPullRequests(s) || s.project === project || !s.repositories.some((r) => same(r, repository))) return [s];
        const [first, ...rest] = s.repositories.filter((r) => !same(r, repository));
        const selected = { ...s, repositories: [s.repositories.find((r) => same(r, repository))!] as const, project };
        return first === undefined ? [selected] : [{ ...s, repositories: [first, ...rest] }, selected];
      });
      return existing ? { ...settings, sources: moved } : { ...settings, sources: [...moved, { kind: 'github-pull-requests', repositories: [repository], authors: [author], project }] };
    }
    if (!existing) return settings;
    // A source is a cross product. Only the selected repository loses the author.
    return { ...settings, sources: sources.flatMap((s): ReadonlyArray<SourceSettings> => {
      if (!isGitHubPullRequests(s) || !s.repositories.some((r) => same(r, repository)) || !s.authors.some((a) => same(a, author))) return [s];
      const [firstRepository, ...otherRepositories] = s.repositories.filter((r) => !same(r, repository));
      const [firstAuthor, ...otherAuthors] = s.authors.filter((a) => !same(a, author));
      const selected = s.repositories.find((r) => same(r, repository))!;
      return [
        ...(firstRepository === undefined ? [] : [{ ...s, repositories: [firstRepository, ...otherRepositories] } as const]),
        ...(firstAuthor === undefined ? [] : [{ ...s, repositories: [selected], authors: [firstAuthor, ...otherAuthors] } as const]),
      ];
    }) };
  },
  watched: (p) => ({
    kind: 'github-pull-requests', repository: p.name, link: p.link, ...readState(p),
    authors: p.entries.map((e) => ({ author: e.name, link: e.link, ...entryState(p, e), openPullRequests: (e.pulls ?? []).map((pull) => ({ ...pull, ...entryState(p, e) })) })),
  }),
  lines: ({ place, line }) => (place.kind !== 'github-pull-requests' ? [] : [
    line({ depth: 0, name: place.repository ?? 'a repository', state: place }),
    ...place.authors.flatMap((a) => [
      line({ depth: 1, name: `${a.author ?? 'an author'}${a.failing === null && a.lastRead !== null && a.openPullRequests.length === 0 ? ' (no open pull requests)' : ''}`, state: a }),
      ...a.openPullRequests.map((pull) => line({ depth: 2, name: `${pull.title} #${pull.number}`, state: pull })),
    ]),
  ]),
};
