import assert from "node:assert/strict";
import test from "node:test";

import { computePdfRenderPlan, normalizePdfPreviewRequest } from "./pdf-preview-math.ts";

test("normalizePdfPreviewRequest applies defaults, clamps dpi/maxDimension/quality, and rejects bad inputs", () => {
  const defaults = normalizePdfPreviewRequest({ path: "D:/docs/a.pdf" });
  assert.equal(defaults.page, 1);
  assert.equal(defaults.dpi, 150);
  assert.equal(defaults.format, "png");
  assert.equal(defaults.includeText, false);
  assert.equal(defaults.quality, 85);

  const clamped = normalizePdfPreviewRequest({
    path: "/tmp/a.pdf",
    page: 2,
    dpi: 9999,
    format: "jpeg",
    quality: 120,
    maxDimension: 100,
    includeText: true,
    maxTextChars: 99_999,
    crop: { x: 0.25, y: 0.5, w: 0.5, h: 0.5 },
  });
  assert.equal(clamped.dpi, 600);
  assert.equal(clamped.quality, 100);
  assert.equal(clamped.maxDimension, 256);
  assert.equal(clamped.maxTextChars, 4000);
  assert.deepEqual(clamped.crop, { x: 0.25, y: 0.5, w: 0.5, h: 0.5 });

  assert.throws(() => normalizePdfPreviewRequest({ path: "" }), /PDF_PREVIEW_INVALID_PATH/);
  assert.throws(() => normalizePdfPreviewRequest({ path: "/tmp/a.pdf", page: 0 }), /PDF_PREVIEW_INVALID_PAGE/);
  assert.throws(
    () => normalizePdfPreviewRequest({ path: "/tmp/a.pdf", crop: { x: 0.8, y: 0, w: 0.5, h: 0.5 } }),
    /PDF_PREVIEW_INVALID_CROP/,
  );
  assert.throws(
    () => normalizePdfPreviewRequest({ path: "/tmp/a.pdf", format: "webp" }),
    /PDF_PREVIEW_INVALID_REQUEST/,
  );
});

test("computePdfRenderPlan renders cropped regions at high DPI and downscales only when exceeding budgets", () => {
  // A3 landscape (1190.55 x 841.89 pt) at 150 DPI full page exceeds 2400px -> downscaled
  const full = computePdfRenderPlan({
    pageWidthPt: 1190.55,
    pageHeightPt: 841.89,
    requestedDpi: 150,
    maxDimension: 2400,
    maxPixels: 4_000_000,
  });
  assert.equal(full.downscaled, true);
  assert.ok(full.width <= 2400);
  assert.ok(full.height <= 2400);
  assert.ok(full.width * full.height <= 4_000_000);
  assert.equal(full.offsetX, 0);
  assert.equal(full.offsetY, 0);

  // Small 20%x20% crop of the same A3 page at 300 DPI fits easily without downscaling!
  const crop = computePdfRenderPlan({
    pageWidthPt: 1190.55,
    pageHeightPt: 841.89,
    requestedDpi: 300,
    crop: { x: 0.5, y: 0.25, w: 0.2, h: 0.2 },
    maxDimension: 2400,
    maxPixels: 4_000_000,
  });
  assert.equal(crop.downscaled, false);
  assert.equal(crop.effectiveDpi, 300);
  assert.ok(crop.width > 950 && crop.width < 1010);
  assert.ok(crop.height > 680 && crop.height < 720);
  assert.ok(crop.offsetX > 0 && crop.offsetY > 0);
});
