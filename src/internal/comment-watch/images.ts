import { Option, Predicate, Schema } from 'effect';
import type { ImagePlacement, UploadedImage } from '../reply-images';
import { withoutAgentPrefix } from './protocol';
import { Refused } from './source/interface';

export { HeldImage, ImagePlacement, positioned, type ImageProvider, type ImageReceipt, type ReplyImage, type UploadedImage } from '../reply-images';

export const ImageParts = Schema.Struct({
  parts: Schema.Array(Schema.Union([
    Schema.Struct({ text: Schema.NonEmptyString }),
    Schema.Struct({ path: Schema.NonEmptyString, alt: Schema.NonEmptyString }),
  ])),
  threadTitle: Schema.optionalKey(Schema.String),
});

export const unavailableImages = (plain: string) => new Refused({ service: 'Reply images', status: Option.getOrNull(Option.none<number>()), plain, reason: plain });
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
  const maybeThreadTitle = Option.fromUndefinedOr(threadTitle);
  return { text: paragraphs.join('\n'), images, ...(Option.isSome(maybeThreadTitle) ? { threadTitle: maybeThreadTitle.value } : {}) };
};

export const parseImageDraftOption = (text: string): Option.Option<Draft> => {
  const parsed = envelope(text);
  if (Option.isSome(parsed) && Predicate.isObject(parsed.value) && 'parts' in parsed.value) return Option.some(imageDraft(parsed.value));
  if (/^\s*\{/.test(text) && /"parts"\s*:/.test(text)) return Option.some({ refused: 'The reply parts must be valid JSON.' });
  return Option.none();
};

export const parseImageDraft = (text: string): Draft | undefined => Option.getOrUndefined(parseImageDraftOption(text));
