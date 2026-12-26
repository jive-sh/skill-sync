export const makeOrganizationSite = ({ site, token, request = fetch }: {
  readonly site: URL;
  readonly token: () => Promise<string>;
  readonly request?: typeof fetch;
}) => {
  if (site.protocol !== 'https:' || site.username !== '' || site.password !== '') throw new Error('Feedback and worker files require a configured HTTPS organization site');
  const origin = site.origin;
  return async (path: '/worker/files' | '/worker/feedback' | '/worker/feedback/retract', query: Record<string, string>, init: RequestInit): Promise<Response> => {
    const url = new URL(path, origin);
    url.search = new URLSearchParams(query).toString();
    const headers = new Headers(init.headers);
    headers.set('authorization', 'Bearer ' + await token());
    return request(url, { ...init, headers, redirect: 'error', signal: AbortSignal.timeout(15_000) });
  };
};
