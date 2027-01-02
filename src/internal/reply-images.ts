/** THE IMAGES OF A POST as the Slack and Discord clients take them: the files, how a service stores one, and where each stands in the text. */
import { Schema, type Effect, type Option } from 'effect';
import type { SourceFailure } from './service-failures';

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

/** `E` is the caller's own failure to save. */
export interface ImageReceipt<E> {
  readonly previous: Option.Option<string>;
  /** Save the provider's id before a subsequent operation can fail. Never store signed URLs. */
  save(remote: string): Effect.fn.Return<void, E>;
}

export interface ImageProvider {
  upload<E>(image: ReplyImage, receipt: ImageReceipt<E>): Effect.fn.Return<string, SourceFailure | E>;
  verify(image: UploadedImage): Effect.fn.Return<void, SourceFailure>;
  /** A textual reference at the image's position. Native messages use the file instead. */
  readonly reference: Option.Option<(image: UploadedImage) => string>;
}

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
