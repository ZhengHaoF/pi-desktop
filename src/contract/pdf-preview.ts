export const PDF_PREVIEW_HOST_METHOD = "pdf.preview" as const;

export const PDF_PREVIEW_LIMITS = {
  maxFileBytes: 100 * 1024 * 1024,
  defaultDpi: 150,
  minDpi: 36,
  maxDpi: 600,
  defaultMaxDimension: 2400,
  minMaxDimension: 256,
  maxMaxDimension: 4096,
  maxPixels: 4_000_000,
  maxImageBytes: 8 * 1024 * 1024,
  defaultMaxTextChars: 2000,
  maxTextChars: 4000,
  defaultJpegQuality: 85,
  timeoutMs: 30_000,
  idleDisposeMs: 2 * 60 * 1000,
  maxCachedDocuments: 4,
} as const;

export type PdfPreviewFormat = "png" | "jpeg";

/** Normalized crop rectangle in 0..1 coordinates, origin top-left after page rotation. */
export interface PdfPreviewCrop {
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface PdfPreviewRequest {
  path: string;
  page?: number;
  dpi?: number;
  crop?: PdfPreviewCrop;
  format?: PdfPreviewFormat;
  quality?: number;
  includeText?: boolean;
  maxTextChars?: number;
  maxDimension?: number;
}

export interface PdfPreviewMetadata {
  path: string;
  totalPages: number;
  page: number;
  rotation: number;
  pageSizePt: { width: number; height: number };
  crop?: PdfPreviewCrop;
  requestedDpi: number;
  effectiveDpi: number;
  downscaled: boolean;
  width: number;
  height: number;
  mime: "image/png" | "image/jpeg";
  hasTextLayer: boolean;
  text?: string;
  textTruncated?: boolean;
}

export interface PdfPreviewResult extends PdfPreviewMetadata {
  base64: string;
}
