/**
 * Images that people attach to a market proposal. The browser shrinks the picture to a small thumbnail
 * and sends it inside the proposal, so there is no separate upload and no file storage to manage.
 *
 * Only PNG, JPEG and WebP are accepted. SVG is refused on purpose: it can carry scripts.
 */

/** The most characters one image may use. About 22 KB of picture; two of them still fit the 100 KB request limit. */
export const MAX_UPLOADED_IMAGE_CHARS = 30_000;

const DATA_IMAGE = /^data:image\/(png|jpeg|webp);base64,[A-Za-z0-9+/]+={0,2}$/;

export function safeUploadedImage(value: unknown): string | null {
  if (typeof value !== "string" || value.length > MAX_UPLOADED_IMAGE_CHARS) return null;
  return DATA_IMAGE.test(value) ? value : null;
}
