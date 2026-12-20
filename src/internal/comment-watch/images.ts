import { Option, Schema, type Effect } from 'effect';
import { withoutAgentPrefix } from './protocol';
import { Refused, type SourceFailure } from './source/interface';
import type { WatchStoreError } from './store/interface';

export const ImageParts = Schema.Struct({
  parts: Schema.Array(Schema.Union([
    Schema.Struct({ text: Schema.NonEmptyString }),
    Schema.Struct({ path: Schema.NonEmptyString, alt: Schema.NonEmptyString }),
  ])),
  threadTitle: Schema.optionalKey(Schema.String),
});

export const ImagePlacement = Schema.Struct({ path: Schema.String, alt: Schema.String, after: Schema.Finite });
export type ImagePlacement = typeof ImagePlacement.Type;
export const HeldImage = Schema.Struct({ ...ImagePlacement.fields, digest: Schema.String });
export type HeldImage = typeof HeldImage.Type;

export interface ReplyImage extends HeldImage {
  readonly name: string;
  readonly bytes: Buffer;
  readonly mime: string;
}

export interface UploadedImage extends ReplyImage {
  readonly remote: string;
}

export interface ImageReceipt {
  readonly previous: string | null;
  /** Save the provider's id before a subsequent operation can fail. Never store signed URLs. */
  save(remote: string): Effect.fn.Return<void, WatchStoreError>;
}

export interface ImageProvider {
  upload(image: ReplyImage, receipt: ImageReceipt): Effect.fn.Return<string, SourceFailure | WatchStoreError>;
  verify(image: UploadedImage): Effect.fn.Return<void, SourceFailure>;
  /** A textual reference at the image's position. Native messages use the file instead. */
  reference?(image: UploadedImage): string;
}

export const unavailableImages = (plain: string) => new Refused({ service: 'Reply images', status: null, plain, reason: plain });
export const unsupported = 'This destination cannot deliver images to the original audience.';
export const markdownImage = (image: UploadedImage) => '![' + image.alt.replace(/[\\[\]<>*_\x60]/g, '\\$&') + '](' + image.remote + ')';

const decode = Schema.decodeUnknownOption(ImageParts, { onExcessProperty: 'error' });
const envelope = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Unknown));
type Draft = { readonly refused: string } | { readonly text: string; readonly images: ReadonlyArray<ImagePlacement>; readonly threadTitle?: string };
export const imageDraft = (value: unknown): Draft => {
  const parsed = decode(value);
  if (Option.isNone(parsed)) return { refused: 'Use parts with only {text} or {path, alt} and an optional threadTitle.' };
  const { parts, threadTitle } = parsed.value;
  const paragraphs: string[] = [];
  const images: ImagePlacement[] = [];
  for (const part of parts) {
    if ('text' in part) {
      const paragraph = paragraphs.length ? part.text.trim() : withoutAgentPrefix(part.text);
      if (!paragraph) return { refused: 'Each text part needs words.' };
      paragraphs.push(paragraph);
    } else {
      const alt = part.alt.trim();
      if (!paragraphs.length || !alt || alt.length > 512 || /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(alt)) {
        return { refused: 'Start with text and give each image one line of alt text up to 512 characters.' };
      }
      images.push({ path: part.path, alt, after: paragraphs.join('\n').split('\n').length });
    }
  }
  if (!images.length || images.length > 10) return { refused: 'Use 1 to 10 images or send plain text.' };
  return { text: paragraphs.join('\n'), images, ...(threadTitle === undefined ? {} : { threadTitle }) };
};

export const parseImageDraft = (text: string): Draft | undefined => {
  const parsed = envelope(text);
  if (Option.isSome(parsed) && parsed.value && typeof parsed.value === 'object' && 'parts' in parsed.value) return imageDraft(parsed.value);
  if (/^\s*\{/.test(text) && /"parts"\s*:/.test(text)) return { refused: 'The reply parts must be valid JSON.' };
  return undefined;
};

/** Reinsert files after prefixing and checking the words. Neither the style judge nor readers see local paths. */
export function positioned(text: string, images: ReadonlyArray<UploadedImage>) {
  const lines = text.split('\n');
  const parts: Array<string | UploadedImage> = [];
  let from = 0;
  for (const image of images) {
    if (image.after > from) parts.push(lines.slice(from, image.after).join('\n'));
    parts.push(image);
    from = image.after;
  }
  if (from < lines.length) parts.push(lines.slice(from).join('\n'));
  return parts;
}
