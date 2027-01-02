/**
 * A COMMENT'S WORDS BETWEEN PLAIN TEXT AND CONFLUENCE'S FORMATS: storage format (XHTML) as the REST API reads and takes it, and
 * Atlassian Document Format as the GraphQL gateway takes it. Ported from `@ozyman42/confluence-review-loop`. All pure.
 */

import { Array as EffectArray, Option } from 'effect';

const ENTITIES: Readonly<Record<string, string>> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' };

const recordGet = (record: Readonly<Record<string, string>>, key: string): Option.Option<string> =>
  Option.fromUndefinedOr(record[key]);

const captureAt = (match: RegExpMatchArray, index: number): Option.Option<string> =>
  Option.flatMap(EffectArray.get(match, index), Option.fromUndefinedOr);

/** Plain text of a storage-format body: paragraphs become blank-line separated, line breaks stay. */
export const storageToText = (storage: string): string =>
  storage
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(p|li|h[1-6]|blockquote|pre)>/gi, '\n\n')
    .replace(/<li[^>]*>/gi, '- ')
    .replace(/<[^>]+>/g, '')
    .replace(/&(#\d+|#x[0-9a-f]+|[a-z]+);/gi, (whole, name: string) => {
      if (name.startsWith('#x') || name.startsWith('#X')) return String.fromCodePoint(parseInt(name.slice(2), 16));
      if (name.startsWith('#')) return String.fromCodePoint(parseInt(name.slice(1), 10));
      return Option.getOrElse(recordGet(ENTITIES, name.toLowerCase()), () => whole);
    })
    .replace(/\n{3,}/g, '\n\n')
    .trim();

const escapeHtml = (text: string) => text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

/** Read back only attachment images from the provider's storage format. */
export const storageImages = (storage: string) => Array.from(storage.matchAll(/<ac:image\b([^>]*)>([\s\S]*?)<\/ac:image>/gi), (match) => {
  const attributes = Option.getOrElse(captureAt(match, 1), () => '');
  const inner = Option.getOrElse(captureAt(match, 2), () => '');
  const remote = Option.getOrElse(
    Option.flatMap(Option.fromNullOr(/<ri:attachment\b[^>]*\bri:filename="([^"]+)"/i.exec(inner)), (found) => captureAt(found, 1)),
    () => '',
  );
  const alt = Option.getOrElse(
    Option.flatMap(Option.fromNullOr(/\bac:alt="([^"]*)"/i.exec(attributes)), (found) => captureAt(found, 1)),
    () => '',
  );
  return {
    after: storageToText(storage.slice(0, match.index)).split(/\n+/).filter(Boolean).length,
    remote,
    alt: storageToText(alt),
  };
});

export const attachmentImage = (name: string, alt: string) =>
  '<p><ac:image ac:alt="' + escapeHtml(alt).replaceAll('"', '&quot;') + '"><ri:attachment ri:filename="' + name + '" /></ac:image></p>';

/** Text as storage format: one `<p>` per blank-line separated block, line breaks kept. */
export const textToStorage = (text: string): string =>
  text.split(/\n{2,}/).map((block) => `<p>${block.split('\n').map(escapeHtml).join('<br/>')}</p>`).join('');

/** Text as an ADF document: one paragraph per blank-line separated block, line breaks kept. */
export const textToAdf = (text: string) => ({
  type: 'doc',
  version: 1,
  content: text.split(/\n{2,}/).map((block) => ({
    type: 'paragraph',
    content: block.split('\n').flatMap((line, i) => [
      ...(i > 0 ? [{ type: 'hardBreak' }] : []),
      ...(line === '' ? [] : [{ type: 'text', text: line }]),
    ]),
  })),
});
