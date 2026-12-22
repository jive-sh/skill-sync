import path from 'node:path';
import { HttpApi } from '../http-api';
import { FileSignIn } from '../sign-in';
import { ticketKind } from '../ticket-watch';
import { LinearSource } from './impl';
import { linearWatch } from './settings';

export const linearKind = ticketKind({
  kind: 'linear', Settings: linearWatch.Settings,
  source: ({ watch, tag, deps: { client, home } }) => {
    const signIn = new FileSignIn({ service: 'Linear', requirePrivate: true, file: path.join(home, '.jive', 'comment-watch-linear-token'), missing: 'Linear needs a local OAuth access token' });
    const api = (origin: string) => new HttpApi({ client, service: 'Linear', origin, headers: {}, scheme: 'Bearer', privateContent: true, signIn });
    return new LinearSource({ watch, tag, api: api('https://api.linear.app'), assets: api('https://uploads.linear.app') });
  },
});
