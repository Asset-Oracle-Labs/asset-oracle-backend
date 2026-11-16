import { strict as assert } from "node:assert";
import test from "node:test";
import { MAX_UPLOADED_IMAGE_CHARS, safeUploadedImage } from "./uploadedImage.js";

test("small PNG, JPEG and WebP pictures are accepted", () => {
  for (const type of ["png", "jpeg", "webp"]) {
    const value = `data:image/${type};base64,iVBORw0KGgo=`;
    assert.equal(safeUploadedImage(value), value);
  }
});

test("SVG, other types, plain links and script content are refused", () => {
  assert.equal(safeUploadedImage("data:image/svg+xml;base64,PHN2Zz48L3N2Zz4="), null);
  assert.equal(safeUploadedImage("data:text/html;base64,PGgxPg=="), null);
  assert.equal(safeUploadedImage("https://example.com/logo.png"), null);
  assert.equal(safeUploadedImage("data:image/png;base64,abc\"onload=alert(1)"), null);
  assert.equal(safeUploadedImage("javascript:alert(1)"), null);
  assert.equal(safeUploadedImage(null), null);
});

test("a picture that is too large is refused", () => {
  const big = `data:image/png;base64,${"A".repeat(MAX_UPLOADED_IMAGE_CHARS)}`;
  assert.equal(safeUploadedImage(big), null);
});
