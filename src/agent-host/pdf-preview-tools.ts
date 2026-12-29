import path from "node:path";
import { defineTool, type ToolDefinition } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { PDF_PREVIEW_HOST_METHOD, PDF_PREVIEW_LIMITS, type PdfPreviewResult } from "../contract/pdf-preview.ts";
import { callMain } from "./parent-rpc";
import { getBrowserSessionSource } from "./session-source";

export const PDF_PREVIEW_TOOL_NAME = "pdf_preview" as const;

export function createPdfPreviewToolDefinitions(ownerCwd: string): ToolDefinition[] {
  return [
    defineTool({
      name: PDF_PREVIEW_TOOL_NAME,
      label: "preview PDF page",
      description:
        "Render a single page (or normalized 0..1 crop region) of a local PDF file offline via PDF.js and return page metadata plus a PNG/JPEG image. Stateless and deterministic — ideal for schematics, datasheets, and multi-page PDFs instead of driving the built-in browser. Use crop at higher dpi (e.g. 250-400) to read small component designators or fine schematic wiring; check `downscaled` and `effectiveDpi` in the returned metadata.",
      promptSnippet: "pdf_preview: render a local PDF page or normalized crop region as an image with page metadata",
      parameters: Type.Object({
        path: Type.String({
          minLength: 1,
          maxLength: 4_096,
          description: "Path to a local PDF file (absolute or relative to the current project directory)",
        }),
        page: Type.Optional(
          Type.Integer({
            minimum: 1,
            description: "1-based page number to render (defaults to 1)",
          }),
        ),
        dpi: Type.Optional(
          Type.Number({
            minimum: PDF_PREVIEW_LIMITS.minDpi,
            maximum: PDF_PREVIEW_LIMITS.maxDpi,
            description: `Target render DPI for the page or cropped region (defaults to ${PDF_PREVIEW_LIMITS.defaultDpi}; automatically downscaled when exceeding maxDimension or pixel budget)`,
          }),
        ),
        crop: Type.Optional(
          Type.Object({
            x: Type.Number({ minimum: 0, exclusiveMaximum: 1, description: "Left edge in 0..1 of rotated page width" }),
            y: Type.Number({ minimum: 0, exclusiveMaximum: 1, description: "Top edge in 0..1 of rotated page height" }),
            w: Type.Number({ exclusiveMinimum: 0, maximum: 1, description: "Crop width in 0..1" }),
            h: Type.Number({ exclusiveMinimum: 0, maximum: 1, description: "Crop height in 0..1" }),
          }),
        ),
        format: Type.Optional(
          Type.Union([Type.Literal("png"), Type.Literal("jpeg")], {
            description:
              "Image format: png (default, sharpest for line art/schematics) or jpeg (smaller for photos/scans)",
          }),
        ),
        quality: Type.Optional(
          Type.Integer({
            minimum: 1,
            maximum: 100,
            description: `JPEG quality 1..100 (defaults to ${PDF_PREVIEW_LIMITS.defaultJpegQuality})`,
          }),
        ),
        includeText: Type.Optional(
          Type.Boolean({
            description: "Also extract a bounded snippet of the page's text layer (defaults to false)",
          }),
        ),
        maxTextChars: Type.Optional(
          Type.Integer({
            minimum: 1,
            maximum: PDF_PREVIEW_LIMITS.maxTextChars,
            description: `Maximum characters returned when includeText=true (defaults to ${PDF_PREVIEW_LIMITS.defaultMaxTextChars})`,
          }),
        ),
        maxDimension: Type.Optional(
          Type.Integer({
            minimum: PDF_PREVIEW_LIMITS.minMaxDimension,
            maximum: PDF_PREVIEW_LIMITS.maxMaxDimension,
            description: `Maximum width/height in pixels before auto-downscaling (defaults to ${PDF_PREVIEW_LIMITS.defaultMaxDimension})`,
          }),
        ),
      }),
      executionMode: "sequential",
      async execute(_id, params, _signal, _onUpdate, ctx) {
        if (getBrowserSessionSource(ctx.sessionManager) !== "local") {
          throw new Error("PDF_PREVIEW_DENIED: pdf_preview is unavailable for messaging-channel turns");
        }
        const resolvedPath = path.isAbsolute(params.path)
          ? path.resolve(params.path)
          : path.resolve(ownerCwd, params.path);
        const result = await callMain<PdfPreviewResult>(
          PDF_PREVIEW_HOST_METHOD,
          {
            path: resolvedPath,
            ...(params.page !== undefined ? { page: params.page } : {}),
            ...(params.dpi !== undefined ? { dpi: params.dpi } : {}),
            ...(params.crop !== undefined ? { crop: params.crop } : {}),
            ...(params.format !== undefined ? { format: params.format } : {}),
            ...(params.quality !== undefined ? { quality: params.quality } : {}),
            ...(params.includeText !== undefined ? { includeText: params.includeText } : {}),
            ...(params.maxTextChars !== undefined ? { maxTextChars: params.maxTextChars } : {}),
            ...(params.maxDimension !== undefined ? { maxDimension: params.maxDimension } : {}),
          },
          PDF_PREVIEW_LIMITS.timeoutMs + 5_000,
        );
        const { base64, ...metadata } = result;
        return {
          content: [
            { type: "text" as const, text: JSON.stringify(metadata, null, 2) },
            { type: "image" as const, data: base64, mimeType: result.mime },
          ],
          details: metadata,
        };
      },
    }),
  ];
}
