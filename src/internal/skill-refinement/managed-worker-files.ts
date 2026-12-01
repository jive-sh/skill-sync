import { makeOrganizationSite } from './organization-site';

export const makeManagedWorkerFiles = (options: Parameters<typeof makeOrganizationSite>[0]) => {
  const send = makeOrganizationSite(options);

  return {
    forRun: (run: string) => ({
      async write({ name, bytes }: { readonly name: string; readonly bytes: Uint8Array }) {
        const response = await send('/worker/files', { run, name }, { method: 'POST', body: new Uint8Array(bytes) });
        if (!response.ok) throw new Error('Organization rejected file upload with HTTP ' + response.status);
        const receipt: unknown = await response.json();
        if (typeof receipt !== 'object' || receipt === null || !('name' in receipt) || receipt.name !== name || !('ref' in receipt) || typeof receipt.ref !== 'string' || receipt.ref.length === 0) {
          throw new Error('Organization returned an invalid file receipt');
        }
        return { name, ref: receipt.ref };
      },
      async read({ ref }: { readonly ref: string }) {
        const response = await send('/worker/files', { run, ref }, { method: 'GET' });
        if (!response.ok) throw new Error('Organization rejected file read with HTTP ' + response.status);
        return new Uint8Array(await response.arrayBuffer());
      },
    }),
  };
};
