import {
  PDF_PREVIEW_LIMITS,
  type PdfPreviewCrop,
  type PdfPreviewFormat,
  type PdfPreviewRequest,
} from "../../contract/pdf-preview.ts";

export interface NormalizedPdfPreviewRequest {
  path: string;
  page: number;
  dpi: number;
  crop?: PdfPreviewCrop;
  format: PdfPreviewFormat;
  quality: number;
  includeText: boolean;
  maxTextChars: number;
  maxDimension: number;
}

export interface PdfRenderPlanInput {
  pageWidthPt: number;
  pageHeightPt: number;
  requestedDpi: number;
  crop?: PdfPreviewCrop;
  maxDimension?: number;
  maxPixels?: number;
}

export interface PdfRenderPlan {
  scale: number;
  offsetX: number;
  offsetY: number;
  width: number;
  height: number;
  effectiveDpi: number;
  downscaled: boolean;
}

export class PdfPreviewError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(`${code}: ${message}`);
    this.code = code;
    this.name = "PdfPreviewError";
  }
}

export function normalizePdfPreviewRequest(raw: unknown): NormalizedPdfPreviewRequest {
  if (!raw || typeof raw !== "object") {
    throw new PdfPreviewError("PDF_PREVIEW_INVALID_REQUEST", "Request must be an object");
  }
  const input = raw as Partial<PdfPreviewRequest>;
  if (typeof input.path !== "string" || input.path.trim().length === 0 || /[\0\r\n]/.test(input.path)) {
    throw new PdfPreviewError("PDF_PREVIEW_INVALID_PATH", "A valid local PDF path is required");
  }
  const rawPage = input.page ?? 1;
  if (typeof rawPage !== "number" || !Number.isInteger(rawPage) || rawPage < 1) {
    throw new PdfPreviewError("PDF_PREVIEW_INVALID_PAGE", "page must be an integer >= 1");
  }
  const rawDpi = input.dpi ?? PDF_PREVIEW_LIMITS.defaultDpi;
  if (typeof rawDpi !== "number" || !Number.isFinite(rawDpi)) {
    throw new PdfPreviewError("PDF_PREVIEW_INVALID_REQUEST", "dpi must be a finite number");
  }
  const dpi = clamp(rawDpi, PDF_PREVIEW_LIMITS.minDpi, PDF_PREVIEW_LIMITS.maxDpi);

  let crop: PdfPreviewCrop | undefined;
  if (input.crop !== undefined) {
    crop = normalizeCrop(input.crop);
  }

  const format: PdfPreviewFormat = input.format ?? "png";
  if (format !== "png" && format !== "jpeg") {
    throw new PdfPreviewError("PDF_PREVIEW_INVALID_REQUEST", "format must be png or jpeg");
  }

  const rawQuality = input.quality ?? PDF_PREVIEW_LIMITS.defaultJpegQuality;
  if (typeof rawQuality !== "number" || !Number.isFinite(rawQuality)) {
    throw new PdfPreviewError("PDF_PREVIEW_INVALID_REQUEST", "quality must be a finite number");
  }
  const quality = Math.round(clamp(rawQuality, 1, 100));

  const includeText = input.includeText === true;
  const rawMaxTextChars = input.maxTextChars ?? PDF_PREVIEW_LIMITS.defaultMaxTextChars;
  if (typeof rawMaxTextChars !== "number" || !Number.isFinite(rawMaxTextChars)) {
    throw new PdfPreviewError("PDF_PREVIEW_INVALID_REQUEST", "maxTextChars must be a finite number");
  }
  const maxTextChars = Math.round(clamp(rawMaxTextChars, 1, PDF_PREVIEW_LIMITS.maxTextChars));

  const rawMaxDimension = input.maxDimension ?? PDF_PREVIEW_LIMITS.defaultMaxDimension;
  if (typeof rawMaxDimension !== "number" || !Number.isFinite(rawMaxDimension)) {
    throw new PdfPreviewError("PDF_PREVIEW_INVALID_REQUEST", "maxDimension must be a finite number");
  }
  const maxDimension = Math.round(
    clamp(rawMaxDimension, PDF_PREVIEW_LIMITS.minMaxDimension, PDF_PREVIEW_LIMITS.maxMaxDimension),
  );

  return {
    path: input.path.trim(),
    page: rawPage,
    dpi,
    ...(crop ? { crop } : {}),
    format,
    quality,
    includeText,
    maxTextChars,
    maxDimension,
  };
}

function normalizeCrop(value: unknown): PdfPreviewCrop {
  if (!value || typeof value !== "object") {
    throw new PdfPreviewError("PDF_PREVIEW_INVALID_CROP", "crop must be an object with x, y, w, h");
  }
  const { x, y, w, h } = value as Partial<PdfPreviewCrop>;
  if (
    typeof x !== "number" ||
    typeof y !== "number" ||
    typeof w !== "number" ||
    typeof h !== "number" ||
    !Number.isFinite(x) ||
    !Number.isFinite(y) ||
    !Number.isFinite(w) ||
    !Number.isFinite(h)
  ) {
    throw new PdfPreviewError("PDF_PREVIEW_INVALID_CROP", "crop x, y, w, h must be finite numbers");
  }
  const eps = 1e-6;
  if (x < 0 || y < 0 || w <= 0 || h <= 0 || x >= 1 || y >= 1 || x + w > 1 + eps || y + h > 1 + eps) {
    throw new PdfPreviewError(
      "PDF_PREVIEW_INVALID_CROP",
      "crop coordinates must be normalized in 0..1 with w > 0, h > 0, x + w <= 1, y + h <= 1",
    );
  }
  return {
    x,
    y,
    w: Math.min(w, 1 - x),
    h: Math.min(h, 1 - y),
  };
}

export function computePdfRenderPlan(input: PdfRenderPlanInput): PdfRenderPlan {
  const { pageWidthPt, pageHeightPt, requestedDpi, crop } = input;
  if (!Number.isFinite(pageWidthPt) || !Number.isFinite(pageHeightPt) || pageWidthPt <= 0 || pageHeightPt <= 0) {
    throw new PdfPreviewError("PDF_PREVIEW_RENDER_FAILED", "Invalid PDF page dimensions");
  }
  const maxDimension = input.maxDimension ?? PDF_PREVIEW_LIMITS.defaultMaxDimension;
  const maxPixels = input.maxPixels ?? PDF_PREVIEW_LIMITS.maxPixels;
  const cropX = crop?.x ?? 0;
  const cropY = crop?.y ?? 0;
  const cropW = crop?.w ?? 1;
  const cropH = crop?.h ?? 1;

  const cropWidthPt = pageWidthPt * cropW;
  const cropHeightPt = pageHeightPt * cropH;
  const requestedScale = requestedDpi / 72;

  let scale = requestedScale;
  const maxSideAtRequested = Math.max(cropWidthPt * scale, cropHeightPt * scale);
  if (maxSideAtRequested > maxDimension) {
    scale = Math.min(scale, maxDimension / Math.max(cropWidthPt, cropHeightPt));
  }
  const pixelsAtScale = cropWidthPt * scale * (cropHeightPt * scale);
  if (pixelsAtScale > maxPixels) {
    scale = Math.min(scale, Math.sqrt(maxPixels / (cropWidthPt * cropHeightPt)));
  }

  const width = Math.max(1, Math.round(cropWidthPt * scale));
  const height = Math.max(1, Math.round(cropHeightPt * scale));
  const offsetX = pageWidthPt * cropX * scale;
  const offsetY = pageHeightPt * cropY * scale;
  const effectiveDpi = Math.round(scale * 72 * 10) / 10;
  const downscaled = scale < requestedScale - 1e-4;

  return {
    scale,
    offsetX,
    offsetY,
    width,
    height,
    effectiveDpi,
    downscaled,
  };
}

function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value));
}
