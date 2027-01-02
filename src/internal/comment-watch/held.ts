/** Texts kept only until they are done with, one file each by name: the words of what is waiting to be delivered or posted. */
import { Option } from 'effect';
import fs from 'node:fs';
import path from 'node:path';

export interface IHeld {
  readonly folder?: string;
  readonly write: (input: { readonly name: string; readonly text: string }) => void;
  readonly has: (name: string) => boolean;
  readonly read: (name: string) => string;
  readonly remove: (name: string) => void;
}

export const heldFolderOption = (held: IHeld): Option.Option<string> => Option.fromUndefinedOr(held.folder);

export const heldIn = (folder: string): IHeld => ({
  folder,
  write: ({ name, text }) => {
    fs.mkdirSync(folder, { recursive: true, mode: 0o700 });
    const file = path.join(folder, name);
    fs.writeFileSync(`${file}.new`, text);
    fs.renameSync(`${file}.new`, file);
  },
  has: (name) => fs.existsSync(path.join(folder, name)),
  read: (name) => fs.readFileSync(path.join(folder, name), 'utf8'),
  remove: (name) => { fs.rmSync(path.join(folder, name), { force: true }); },
});
