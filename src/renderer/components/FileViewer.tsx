import { useEffect, useState, useRef, useCallback, useMemo, useReducer } from "react";
import { SyntaxHighlighter, vs, vscDarkPlus } from "@/lib/syntax-highlight";
import { useTheme } from "@/hooks/useTheme";
import { MarkdownBody } from "./MarkdownBody";
import {
  DOCX_PREVIEW_MAX_BYTES,
  FILE_PREVIEW_MAX_BYTES,
  getFileExt,
  isAudioPath,
  isDocumentPreviewPath,
  isImagePath,
} from "@/lib/file-types";
import { createDocxPreviewHtml } from "@/lib/docx-preview-html";
import { getFileName, getParentFilePath, getRelativeFilePath } from "@/lib/file-paths";
import { watchFile } from "@/lib/file-watch-client";
import { INITIAL_TEXT_FILE_LOAD_STATE, textFileLoadReducer, type TextFileData } from "@/lib/file-viewer-load-state";
import { createBoundedTextDiff, type DiffLine } from "@/lib/text-diff";
import { useI18n } from "@/i18n";
import { Binary, Download, FileWarning, FolderOpen } from "lucide-react";
import { StatusDot } from "@/components/ui/StatusDot";
import { formatFileSize, formatNumber } from "@/lib/locale-format";
import { Button } from "@/components/ui/Button";

interface Props {
  filePath: string;
  cwd?: string;
  hostId?: string;
  sourceSessionId?: string | null;
}

/** Mirrors the `git.diff` RPC result (working tree vs HEAD, capped sides). */
interface GitDiffPayload {
  isGit: boolean;
  binary: boolean;
  oldContent: string;
  newContent: string;
  truncated: boolean;
}

function DownloadLink({
  filePath,
  sourceSessionId,
  hostId,
}: {
  filePath: string;
  sourceSessionId?: string | null;
  hostId?: string;
}) {
  const { t } = useI18n();
  const [busy, setBusy] = useState(false);
  return (
    <Button
      type="button"
      title={t("downloadFile", "Download file")}
      aria-label={t("downloadFile", "Download file")}
      disabled={busy}
      onClick={() => {
        setBusy(true);
        void import("@/lib/file-blob")
          .then(({ downloadFileViaRpc }) =>
            downloadFileViaRpc(filePath, getFileName(filePath), sourceSessionId, hostId),
          )
          .catch((e) => console.error("download failed", e))
          .finally(() => setBusy(false));
      }}
      style={{
        display: "flex",
        alignItems: "center",
        justifyContent: "center",
        width: 32,
        height: 32,
        padding: 0,
        borderRadius: 4,
        cursor: busy ? "wait" : "pointer",
        flexShrink: 0,
      }}
    >
      <Download size={11} strokeWidth={2.2} aria-hidden="true" />
    </Button>
  );
}

type PreviewNoticeKind = "too_large" | "binary";

/**
 * Calm replacement for the old red text dump: the Host refused to send content
 * because the file is binary or above the preview budget. The user still gets a
 * way out — reveal it in the local file manager, or download it for remote ones.
 */
function PreviewNotice({
  kind,
  size,
  filePath,
  hostId,
  sourceSessionId,
}: {
  kind: PreviewNoticeKind;
  size?: number;
  filePath: string;
  hostId?: string;
  sourceSessionId?: string | null;
}) {
  const { language, t } = useI18n();
  const Icon = kind === "too_large" ? FileWarning : Binary;
  const sizeText = size != null && Number.isFinite(size) ? formatFileSize(size, language) : null;
  const limitText = formatFileSize(FILE_PREVIEW_MAX_BYTES, language);
  const detail =
    kind === "too_large"
      ? sizeText
        ? t(
            "filePreviewTooLargeDetail",
            "This file is {size}, over the {limit} preview limit, so it cannot be opened here.",
          )
            .replace("{size}", sizeText)
            .replace("{limit}", limitText)
        : t("fileTooLargeForPreview", "File is too large for preview")
      : sizeText
        ? t("filePreviewBinaryDetail", "Binary file ({size}) cannot be previewed as text.").replace("{size}", sizeText)
        : t("binaryFileCannotShowText", "Binary file cannot be shown as text");
  const revealLabel = t("projectRevealInFolder", "Show in File Explorer");
  return (
    <div
      style={{
        height: "100%",
        display: "flex",
        alignItems: "center",
        justifyContent: "center",
        padding: 24,
        background: "var(--bg)",
      }}
    >
      <div
        role="status"
        style={{
          display: "flex",
          flexDirection: "column",
          alignItems: "center",
          gap: 8,
          maxWidth: 400,
          padding: "28px 24px",
          border: "1px solid var(--border)",
          borderRadius: 10,
          background: "var(--bg-panel)",
          textAlign: "center",
        }}
      >
        <span aria-hidden="true" style={{ display: "flex", color: "var(--text-dim)" }}>
          <Icon size={28} strokeWidth={1.5} />
        </span>
        <div style={{ fontSize: 14, fontWeight: 600, color: "var(--text)" }}>
          {t("filePreviewUnavailableTitle", "Unable to preview this file")}
        </div>
        <div style={{ fontSize: 12, lineHeight: 1.6, color: "var(--text-muted)" }}>{detail}</div>
        <div style={{ marginTop: 6 }}>
          {hostId ? (
            <DownloadLink filePath={filePath} sourceSessionId={sourceSessionId} hostId={hostId} />
          ) : (
            <Button
              type="button"
              title={revealLabel}
              onClick={() => {
                void window.piBridge?.showItemInFolder?.(filePath);
              }}
            >
              <FolderOpen size={13} strokeWidth={2} aria-hidden="true" />
              {revealLabel}
            </Button>
          )}
        </div>
      </div>
    </div>
  );
}

function HtmlPreview({
  content,
  filePath,
  sourceSessionId,
}: {
  content: string;
  filePath: string;
  sourceSessionId?: string | null;
}) {
  const { t } = useI18n();
  const [previewUrl, setPreviewUrl] = useState<string | null>(null);
  const [previewError, setPreviewError] = useState<string | null>(null);

  useEffect(() => {
    let disposed = false;
    let activeUrl: string | null = null;
    setPreviewUrl(null);
    setPreviewError(null);

    void window.piBridge
      .createHtmlPreview(content, filePath, sourceSessionId)
      .then((url) => {
        if (disposed) {
          void window.piBridge.releaseHtmlPreview(url).catch(() => {});
          return;
        }
        activeUrl = url;
        setPreviewUrl(url);
      })
      .catch((error) => {
        if (!disposed) setPreviewError(error instanceof Error ? error.message : String(error));
      });

    return () => {
      disposed = true;
      if (activeUrl) void window.piBridge.releaseHtmlPreview(activeUrl).catch(() => {});
    };
  }, [content, filePath, sourceSessionId]);

  if (previewError) {
    return (
      <div
        role="alert"
        style={{
          height: "100%",
          display: "grid",
          placeItems: "center",
          padding: 20,
          color: "var(--danger)",
          fontSize: 13,
          textAlign: "center",
        }}
      >
        {t("htmlPreviewFailed", "HTML preview could not be created: {error}").replace("{error}", previewError)}
      </div>
    );
  }

  if (!previewUrl) return null;

  return (
    <iframe
      key={previewUrl}
      src={previewUrl}
      sandbox="allow-scripts"
      referrerPolicy="no-referrer"
      style={{ display: "block", width: "100%", height: "100%", border: "none", background: "var(--bg)" }}
      title={t("htmlPreview", "HTML preview")}
    />
  );
}

function DiffView({ oldContent, newContent }: { oldContent: string; newContent: string }) {
  const { language, t } = useI18n();
  const result = useMemo(() => createBoundedTextDiff(oldContent, newContent), [oldContent, newContent]);
  if (result.kind === "fallback") {
    return (
      <div role="status" style={{ padding: 16, color: "var(--text-muted)", fontSize: 12, lineHeight: 1.6 }}>
        {t(
          "diffTooLarge",
          "Diff is too large to render safely. The file changed from {oldLines} to {newLines} lines; showing the current source avoids freezing the app.",
        )
          .replace("{oldLines}", formatNumber(result.oldLines, language))
          .replace("{newLines}", formatNumber(result.newLines, language))}
      </div>
    );
  }
  const diff = result.lines;

  const hasChanges = diff.some((l) => l.type !== "unchanged");
  if (!hasChanges) {
    return (
      <div style={{ padding: "12px 16px", fontSize: 12, color: "var(--text-dim)", fontFamily: "var(--font-mono)" }}>
        {t("noChanges", "No changes")}
      </div>
    );
  }

  // Render with context: show 3 lines around each change, collapse the rest
  const CONTEXT = 3;
  const changed = new Set(diff.flatMap((l, i) => (l.type !== "unchanged" ? [i] : [])));
  const visible = new Set<number>();
  for (const ci of changed) {
    for (let j = Math.max(0, ci - CONTEXT); j <= Math.min(diff.length - 1, ci + CONTEXT); j++) {
      visible.add(j);
    }
  }

  const segments: Array<{ hidden: true; count: number } | { hidden: false; lines: DiffLine[] }> = [];
  let i = 0;
  while (i < diff.length) {
    if (visible.has(i)) {
      const block: DiffLine[] = [];
      while (i < diff.length && visible.has(i)) {
        block.push(diff[i]);
        i++;
      }
      segments.push({ hidden: false, lines: block });
    } else {
      let count = 0;
      while (i < diff.length && !visible.has(i)) {
        count++;
        i++;
      }
      segments.push({ hidden: true, count });
    }
  }

  // Track running line number for added/unchanged lines
  const newLineNos: number[] = [];
  let nlo = 1;
  for (const line of diff) {
    if (line.type === "removed") {
      newLineNos.push(0);
    } else {
      newLineNos.push(nlo++);
    }
  }

  let diffIdx = 0;

  return (
    <div style={{ fontFamily: "var(--font-mono)", fontSize: 13, lineHeight: 1.6 }}>
      {segments.map((seg, si) => {
        if (seg.hidden) {
          const result = (
            <div
              key={si}
              style={{
                padding: "2px 16px",
                color: "var(--text-dim)",
                background: "var(--bg-panel)",
                fontSize: 11,
                borderTop: "1px solid var(--border)",
                borderBottom: "1px solid var(--border)",
              }}
            >
              {t("unchangedLines", "… {count} unchanged lines …").replace("{count}", formatNumber(seg.count, language))}
            </div>
          );
          diffIdx += seg.count;
          return result;
        }
        const lines = seg.lines.map((line, li) => {
          const idx = diffIdx + li;
          const newLno = newLineNos[idx];
          const bg =
            line.type === "added"
              ? "rgba(0,200,80,0.12)"
              : line.type === "removed"
                ? "rgba(240,60,60,0.14)"
                : "transparent";
          const prefix = line.type === "added" ? "+" : line.type === "removed" ? "-" : " ";
          const prefixColor =
            line.type === "added" ? "var(--success)" : line.type === "removed" ? "var(--danger)" : "var(--text-dim)";

          return (
            <div
              key={li}
              style={{
                display: "flex",
                background: bg,
                borderLeft:
                  line.type === "added"
                    ? "3px solid var(--success)"
                    : line.type === "removed"
                      ? "3px solid var(--danger)"
                      : "3px solid transparent",
              }}
            >
              <span
                style={{
                  minWidth: 44,
                  padding: "0 8px 0 16px",
                  textAlign: "right",
                  color: "var(--text-dim)",
                  userSelect: "none",
                  fontSize: 11,
                  lineHeight: 1.6,
                  borderRight: "1px solid var(--border)",
                  background: "var(--bg-panel)",
                  flexShrink: 0,
                }}
              >
                {line.type === "removed" ? line.lineNo : newLno || ""}
              </span>
              <span
                style={{
                  minWidth: 16,
                  padding: "0 6px",
                  color: prefixColor,
                  userSelect: "none",
                  flexShrink: 0,
                  fontWeight: 600,
                }}
              >
                {prefix}
              </span>
              <span
                style={{
                  flex: 1,
                  padding: "0 8px 0 0",
                  whiteSpace: "pre",
                  color: "var(--text)",
                  overflowX: "auto",
                }}
              >
                {line.text || "\u00a0"}
              </span>
            </div>
          );
        });
        diffIdx += seg.lines.length;
        return <div key={si}>{lines}</div>;
      })}
    </div>
  );
}

/** ISSUE-004: load media via RPC → Blob URL (not bare /api img src) */
function useBlobSrc(filePath: string, sourceSessionId?: string | null, bust = 0, hostId?: string) {
  const [src, setSrc] = useState<string | null>(null);
  const [size, setSize] = useState<number | null>(null);
  const [error, setError] = useState<string | null>(null);
  const revokeRef = useRef<(() => void) | null>(null);

  useEffect(() => {
    let cancelled = false;
    setError(null);
    revokeRef.current?.();
    revokeRef.current = null;
    setSrc(null);
    void import("@/lib/file-blob")
      .then(({ fileToObjectUrl }) => fileToObjectUrl(filePath, sourceSessionId, hostId))
      .then((r) => {
        if (cancelled) {
          r.revoke();
          return;
        }
        revokeRef.current = r.revoke;
        setSrc(r.url);
        setSize(r.size);
      })
      .catch((e) => {
        if (!cancelled) setError(e instanceof Error ? e.message : String(e));
      });
    return () => {
      cancelled = true;
      revokeRef.current?.();
      revokeRef.current = null;
    };
  }, [filePath, sourceSessionId, bust, hostId]);

  return { src, size, error, setError, setSize };
}

function useFileWatch(
  filePath: string,
  sourceSessionId: string | null | undefined,
  onChange: (size?: number) => void,
  hostId?: string,
) {
  const [watching, setWatching] = useState(false);
  useEffect(() => {
    setWatching(false);
    // Remote files have no local watcher; the tree refreshes on presence changes.
    if (hostId) return;
    return watchFile(filePath, {
      sourceSessionId,
      onStatus: setWatching,
      onChange: (event) => onChange(event.size),
    });
  }, [filePath, sourceSessionId, onChange, hostId]);
  return watching;
}

function ImageViewer({ filePath, cwd, hostId, sourceSessionId }: Props) {
  const { language, t } = useI18n();
  const [bust, setBust] = useState(0);
  const [naturalSize, setNaturalSize] = useState<{ w: number; h: number } | null>(null);
  const { src, size, error, setError, setSize } = useBlobSrc(filePath, sourceSessionId, bust, hostId);
  const onChange = useCallback(
    (s?: number) => {
      if (typeof s === "number") setSize(s);
      setNaturalSize(null);
      setBust((b) => b + 1);
    },
    [setSize],
  );
  const watching = useFileWatch(filePath, sourceSessionId, onChange, hostId);

  const ext = getFileName(filePath).toLowerCase().split(".").pop() ?? "";

  const formatSizeStr = size != null ? formatFileSize(size, language) : null;

  return (
    <div style={{ display: "flex", flexDirection: "column", height: "100%", overflow: "hidden" }}>
      <div
        style={{
          display: "flex",
          alignItems: "center",
          gap: 12,
          minHeight: 40,
          padding: "4px 12px",
          borderBottom: "1px solid var(--border)",
          fontSize: 12,
          color: "var(--text-dim)",
          background: "var(--bg)",
          flexShrink: 0,
          // Wrap onto a second row instead of scrolling, so actions stay reachable in a narrow panel.
          flexWrap: "wrap",
          rowGap: 4,
          whiteSpace: "nowrap",
        }}
      >
        <span
          style={{
            fontFamily: "var(--font-mono)",
            flex: "1 1 80px",
            minWidth: 0,
            overflow: "hidden",
            textOverflow: "ellipsis",
          }}
          title={filePath}
        >
          {getRelativeFilePath(filePath, cwd)}
        </span>
        <span style={{ marginLeft: "auto" }}>{ext || "image"}</span>
        {naturalSize && (
          <span>
            {naturalSize.w} × {naturalSize.h}
          </span>
        )}
        {formatSizeStr && <span>{formatSizeStr}</span>}
        <span
          title={watching ? t("liveSyncActive", "Live sync active") : t("notWatching", "Not watching")}
          style={{
            display: "flex",
            alignItems: "center",
            gap: 4,
            color: watching ? "var(--success)" : "var(--text-dim)",
          }}
        >
          <StatusDot color={watching ? "success" : "border"} boxShadow={watching ? "0 0 4px var(--success)" : "none"} />
          {watching ? t("live", "live") : t("static", "static")}
        </span>
        <DownloadLink filePath={filePath} sourceSessionId={sourceSessionId} hostId={hostId} />
      </div>
      <div
        style={{
          flex: 1,
          overflow: "auto",
          background: "var(--bg-panel)",
          display: "flex",
          alignItems: "center",
          justifyContent: "center",
          padding: 16,
          backgroundImage:
            "linear-gradient(45deg, var(--bg) 25%, transparent 25%), linear-gradient(-45deg, var(--bg) 25%, transparent 25%), linear-gradient(45deg, transparent 75%, var(--bg) 75%), linear-gradient(-45deg, transparent 75%, var(--bg) 75%)",
          backgroundSize: "16px 16px",
          backgroundPosition: "0 0, 0 8px, 8px -8px, -8px 0px",
        }}
      >
        {error ? (
          <div style={{ color: "var(--danger)", fontSize: 13 }}>{error}</div>
        ) : !src ? (
          <div style={{ color: "var(--text-muted)", fontSize: 13 }}>{t("loading", "Loading…")}</div>
        ) : (
          <img
            src={src}
            alt={filePath}
            onLoad={(e) => {
              const img = e.currentTarget;
              setNaturalSize({ w: img.naturalWidth, h: img.naturalHeight });
            }}
            onError={() => setError(t("imageLoadFailed", "Failed to load image"))}
            style={{
              maxWidth: "100%",
              maxHeight: "100%",
              objectFit: "contain",
              boxShadow: "0 2px 8px rgba(0,0,0,0.15)",
            }}
          />
        )}
      </div>
    </div>
  );
}

function formatDuration(seconds: number): string {
  if (!Number.isFinite(seconds)) return "";
  const totalSeconds = Math.round(seconds);
  const mins = Math.floor(totalSeconds / 60);
  const secs = totalSeconds % 60;
  return `${mins}:${String(secs).padStart(2, "0")}`;
}

function AudioViewer({ filePath, cwd, hostId, sourceSessionId }: Props) {
  const { language, t } = useI18n();
  const [bust, setBust] = useState(0);
  const [duration, setDuration] = useState<number | null>(null);
  const { src, size, error, setError, setSize } = useBlobSrc(filePath, sourceSessionId, bust, hostId);
  const onChange = useCallback(
    (s?: number) => {
      if (typeof s === "number") setSize(s);
      setDuration(null);
      setError(null);
      setBust((b) => b + 1);
    },
    [setSize, setError],
  );
  const watching = useFileWatch(filePath, sourceSessionId, onChange, hostId);

  const ext = getFileName(filePath).toLowerCase().split(".").pop() ?? "";

  return (
    <div style={{ display: "flex", flexDirection: "column", height: "100%", overflow: "hidden" }}>
      <div
        style={{
          display: "flex",
          alignItems: "center",
          gap: 12,
          minHeight: 40,
          padding: "4px 12px",
          borderBottom: "1px solid var(--border)",
          fontSize: 12,
          color: "var(--text-dim)",
          background: "var(--bg)",
          flexShrink: 0,
          // Wrap onto a second row instead of scrolling, so actions stay reachable in a narrow panel.
          flexWrap: "wrap",
          rowGap: 4,
          whiteSpace: "nowrap",
        }}
      >
        <span
          style={{
            fontFamily: "var(--font-mono)",
            flex: "1 1 80px",
            minWidth: 0,
            overflow: "hidden",
            textOverflow: "ellipsis",
          }}
          title={filePath}
        >
          {getRelativeFilePath(filePath, cwd)}
        </span>
        <span style={{ marginLeft: "auto" }}>{ext || "audio"}</span>
        {duration != null && <span>{formatDuration(duration)}</span>}
        {size != null && <span>{formatFileSize(size, language)}</span>}
        <span
          title={watching ? t("liveSyncActive", "Live sync active") : t("notWatching", "Not watching")}
          style={{
            display: "flex",
            alignItems: "center",
            gap: 4,
            color: watching ? "var(--success)" : "var(--text-dim)",
          }}
        >
          <StatusDot color={watching ? "success" : "border"} boxShadow={watching ? "0 0 4px var(--success)" : "none"} />
          {watching ? t("live", "live") : t("static", "static")}
        </span>
        <DownloadLink filePath={filePath} sourceSessionId={sourceSessionId} hostId={hostId} />
      </div>
      <div
        style={{
          flex: 1,
          display: "flex",
          alignItems: "center",
          justifyContent: "center",
          padding: 24,
          background: "var(--bg-panel)",
        }}
      >
        <div style={{ width: "min(680px, 100%)" }}>
          {error && (
            <div style={{ color: "var(--danger)", fontSize: 13, marginBottom: 12, textAlign: "center" }}>{error}</div>
          )}
          {src && (
            <audio
              key={src}
              controls
              preload="metadata"
              src={src}
              onLoadedMetadata={(e) => setDuration(e.currentTarget.duration)}
              onError={() => setError(t("audioLoadFailed", "Failed to load audio"))}
              style={{ width: "100%" }}
            />
          )}
        </div>
      </div>
    </div>
  );
}

function DocumentViewer({ filePath, cwd, hostId, sourceSessionId }: Props) {
  const { isDark } = useTheme();
  const { language, t } = useI18n();
  const [bust, setBust] = useState(0);
  const [size, setSize] = useState<number | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [previewUrl, setPreviewUrl] = useState<string | null>(null);
  const revokeRef = useRef<(() => void) | null>(null);

  const ext = getFileExt(filePath);
  const isPdf = ext === "pdf";

  useEffect(() => {
    let cancelled = false;
    setError(null);
    setSize(null);
    revokeRef.current?.();
    revokeRef.current = null;
    setPreviewUrl(null);

    void (async () => {
      try {
        if (isPdf) {
          const { fileToObjectUrl } = await import("@/lib/file-blob");
          const r = await fileToObjectUrl(filePath, sourceSessionId, hostId);
          if (cancelled) {
            r.revoke();
            return;
          }
          revokeRef.current = r.revoke;
          setPreviewUrl(r.url);
          setSize(r.size);
          return;
        }
        // DOCX: load base64, convert with mammoth client-side
        const { call } = await import("@/lib/api-client");
        const preview = await call("files.preview", {
          path: filePath,
          sourceSessionId: sourceSessionId ?? undefined,
          ...(hostId ? { hostId } : {}),
        });
        if (cancelled) return;
        if (preview.kind === "too_large") {
          setError(t("docxTooLarge", "DOCX is too large for preview (>10 MB)"));
          return;
        }
        if (preview.kind === "docx" && preview.base64) {
          const mammoth = await import("mammoth");
          const binary = Uint8Array.from(atob(preview.base64), (c) => c.charCodeAt(0));
          const result = await mammoth.convertToHtml(
            { arrayBuffer: binary.buffer },
            { convertImage: mammoth.images.dataUri },
          );
          if (cancelled) return;
          const html = createDocxPreviewHtml(result.value, isDark ? "dark" : "light");
          const blob = new Blob([html], { type: "text/html;charset=utf-8" });
          const url = URL.createObjectURL(blob);
          revokeRef.current = () => URL.revokeObjectURL(url);
          setPreviewUrl(url);
        } else {
          setError(t("previewUnavailable", "Preview not available"));
        }
      } catch (e) {
        if (!cancelled) setError(e instanceof Error ? e.message : String(e));
      }
    })();

    return () => {
      cancelled = true;
      revokeRef.current?.();
      revokeRef.current = null;
    };
  }, [filePath, isDark, isPdf, sourceSessionId, bust, t, hostId]);

  const onChange = useCallback(
    (s?: number) => {
      if (typeof s === "number") {
        setSize(s);
        if (!isPdf && s > DOCX_PREVIEW_MAX_BYTES) {
          setError(t("docxTooLarge", "DOCX is too large for preview (>10 MB)"));
          return;
        }
      }
      setError(null);
      setBust((b) => b + 1);
    },
    [isPdf, t],
  );
  const watching = useFileWatch(filePath, sourceSessionId, onChange, hostId);

  return (
    <div style={{ display: "flex", flexDirection: "column", height: "100%", overflow: "hidden" }}>
      <div
        style={{
          display: "flex",
          alignItems: "center",
          gap: 12,
          minHeight: 40,
          padding: "4px 12px",
          borderBottom: "1px solid var(--border)",
          fontSize: 12,
          color: "var(--text-dim)",
          background: "var(--bg)",
          flexShrink: 0,
          // Wrap onto a second row instead of scrolling, so actions stay reachable in a narrow panel.
          flexWrap: "wrap",
          rowGap: 4,
          whiteSpace: "nowrap",
        }}
      >
        <span
          style={{
            fontFamily: "var(--font-mono)",
            flex: "1 1 80px",
            minWidth: 0,
            overflow: "hidden",
            textOverflow: "ellipsis",
            whiteSpace: "nowrap",
          }}
          title={filePath}
        >
          {getRelativeFilePath(filePath, cwd)}
        </span>
        <span style={{ marginLeft: "auto" }}>{ext === "docx" ? t("docxPreview", "DOCX preview") : "PDF"}</span>
        {size != null && <span>{formatFileSize(size, language)}</span>}
        <DownloadLink filePath={filePath} sourceSessionId={sourceSessionId} hostId={hostId} />
        <span
          title={watching ? t("liveSyncActive", "Live sync active") : t("notWatching", "Not watching")}
          style={{
            display: "flex",
            alignItems: "center",
            gap: 4,
            color: watching ? "var(--success)" : "var(--text-dim)",
            flexShrink: 0,
          }}
        >
          <StatusDot color={watching ? "success" : "border"} boxShadow={watching ? "0 0 4px var(--success)" : "none"} />
          {watching ? t("live", "live") : t("static", "static")}
        </span>
      </div>
      <div style={{ flex: 1, minHeight: 0, background: "var(--bg-panel)" }}>
        {error ? (
          <div
            style={{
              height: "100%",
              display: "flex",
              alignItems: "center",
              justifyContent: "center",
              padding: 24,
              color: "var(--danger)",
              fontSize: 13,
              textAlign: "center",
            }}
          >
            {error}
          </div>
        ) : !previewUrl ? (
          <div
            style={{
              height: "100%",
              display: "flex",
              alignItems: "center",
              justifyContent: "center",
              color: "var(--text-muted)",
              fontSize: 13,
            }}
          >
            {t("loading", "Loading…")}
          </div>
        ) : (
          <iframe
            key={previewUrl}
            src={previewUrl}
            sandbox={isPdf ? undefined : ""}
            title={t("filePreviewTitle", "Preview {name}").replace("{name}", getFileName(filePath))}
            style={{ width: "100%", height: "100%", border: "none", background: "var(--bg)" }}
          />
        )}
      </div>
    </div>
  );
}

export function FileViewer({ filePath, cwd, hostId, sourceSessionId }: Props) {
  if (isImagePath(filePath)) {
    return <ImageViewer filePath={filePath} cwd={cwd} hostId={hostId} sourceSessionId={sourceSessionId} />;
  }
  if (isAudioPath(filePath)) {
    // Remote audio preview is deferred this phase: offer the download instead.
    if (hostId) {
      return <RemoteAudioNotice filePath={filePath} hostId={hostId} sourceSessionId={sourceSessionId} />;
    }
    return <AudioViewer filePath={filePath} cwd={cwd} sourceSessionId={sourceSessionId} />;
  }
  if (isDocumentPreviewPath(filePath)) {
    return <DocumentViewer filePath={filePath} cwd={cwd} hostId={hostId} sourceSessionId={sourceSessionId} />;
  }
  return <TextFileViewer filePath={filePath} cwd={cwd} hostId={hostId} sourceSessionId={sourceSessionId} />;
}

function RemoteAudioNotice({ filePath, hostId, sourceSessionId }: Props) {
  const { t } = useI18n();
  return (
    <div
      style={{
        height: "100%",
        display: "flex",
        flexDirection: "column",
        alignItems: "center",
        justifyContent: "center",
        gap: 12,
        color: "var(--text-muted)",
        fontSize: 13,
      }}
    >
      <span>{t("previewUnavailable", "Preview not available")}</span>
      <DownloadLink filePath={filePath} sourceSessionId={sourceSessionId} hostId={hostId} />
    </div>
  );
}

function TextFileViewer({ filePath, cwd, hostId, sourceSessionId }: Props) {
  const { isDark } = useTheme();
  const { language, t } = useI18n();
  const [loadState, dispatchLoad] = useReducer(textFileLoadReducer, INITIAL_TEXT_FILE_LOAD_STATE);
  const [previewMode, setPreviewMode] = useState(false);
  const [viewMode, setViewMode] = useState<"source" | "diff">("source");
  const [wrapLines, setWrapLines] = useState(false);
  const [watching, setWatching] = useState(false);
  const [gitDiff, setGitDiff] = useState<GitDiffPayload | null>(null);
  const [gitDiffBusy, setGitDiffBusy] = useState(false);
  const [gitDiffError, setGitDiffError] = useState<string | null>(null);
  const [notice, setNotice] = useState<{ kind: PreviewNoticeKind; size?: number } | null>(null);

  const loadGen = useRef(0);

  const fetchContent = useCallback(
    (targetPath: string, isRefresh = false) => {
      const gen = ++loadGen.current;
      return import("@/lib/file-blob")
        .then(({ readFilePayload }) => readFilePayload(targetPath, sourceSessionId, hostId))
        .then((d) => {
          if (gen !== loadGen.current) return null; // ISSUE-019: stale response
          if (d.error) {
            setNotice(null);
            dispatchLoad({ type: "failed", error: d.error });
            return null;
          }
          // The Host refuses to send bytes for binary or oversized files, so show
          // the notice card instead of a red dump of the refusal.
          if (d.encoding === "too_large" || d.encoding === "binary" || d.encoding === "base64") {
            setNotice({ kind: d.encoding === "too_large" ? "too_large" : "binary", size: d.size });
            dispatchLoad({ type: "reset" });
            return null;
          }
          setNotice(null);
          const payload: TextFileData = {
            content: d.content,
            language: d.language ?? "text",
            size: d.size ?? d.content.length,
          };
          dispatchLoad({ type: "succeeded", data: payload, refresh: isRefresh });
          return payload;
        })
        .catch((e) => {
          if (gen !== loadGen.current) return null;
          dispatchLoad({ type: "failed", error: String(e) });
          return null;
        });
    },
    [hostId, sourceSessionId],
  );

  // Remote files have no watch-driven diff: fetch working tree vs HEAD on demand.
  const loadGitDiff = useCallback(() => {
    setGitDiffBusy(true);
    setGitDiffError(null);
    void import("@/lib/api-client")
      .then(({ call }) => call("git.diff", hostId ? { path: filePath, hostId } : { path: filePath }))
      .then((result) => {
        setGitDiff(result);
        setViewMode("diff");
      })
      .catch((e) => setGitDiffError(e instanceof Error ? e.message : String(e)))
      .finally(() => setGitDiffBusy(false));
  }, [filePath, hostId]);

  // Initial load + watch setup
  useEffect(() => {
    dispatchLoad({ type: "reset" });
    setNotice(null);
    setPreviewMode(false);
    setViewMode("source");
    setWrapLines(false);
    setWatching(false);
    setGitDiff(null);
    setGitDiffError(null);

    void fetchContent(filePath).then((data) => {
      if (data?.language === "markdown") setPreviewMode(true);
    });

    if (hostId) {
      return () => {
        loadGen.current += 1;
      };
    }

    const stop = watchFile(filePath, {
      sourceSessionId,
      onStatus: setWatching,
      onChange: () => void fetchContent(filePath, true),
    });

    return () => {
      loadGen.current += 1;
      stop();
    };
  }, [filePath, fetchContent, hostId, sourceSessionId]);

  if (notice) {
    return (
      <PreviewNotice
        kind={notice.kind}
        size={notice.size}
        filePath={filePath}
        hostId={hostId}
        sourceSessionId={sourceSessionId}
      />
    );
  }

  if (loadState.status === "loading") {
    return (
      <div
        style={{
          height: "100%",
          display: "flex",
          alignItems: "center",
          justifyContent: "center",
          color: "var(--text-muted)",
          fontSize: 13,
        }}
      >
        {t("loading", "Loading…")}
      </div>
    );
  }

  if (loadState.status === "error") {
    return (
      <div
        style={{
          height: "100%",
          display: "flex",
          alignItems: "center",
          justifyContent: "center",
          color: "var(--danger)",
          fontSize: 13,
        }}
      >
        {loadState.error}
      </div>
    );
  }

  const { data, prevContent, changeCount } = loadState;

  const isHtml = data.language === "html";
  const isMarkdown = data.language === "markdown";
  const lines = data.content.split("\n");
  const hasDiff = prevContent !== null && prevContent !== data.content;

  return (
    <div style={{ display: "flex", flexDirection: "column", height: "100%", overflow: "hidden" }}>
      {/* Status bar */}
      <div
        style={{
          display: "flex",
          alignItems: "center",
          gap: 12,
          minHeight: 40,
          padding: "4px 12px",
          borderBottom: "1px solid var(--border)",
          fontSize: 12,
          color: "var(--text-dim)",
          background: "var(--bg)",
          flexShrink: 0,
          // Wrap onto a second row instead of scrolling, so actions stay reachable in a narrow panel.
          flexWrap: "wrap",
          rowGap: 4,
          whiteSpace: "nowrap",
        }}
      >
        {hostId && (
          <span
            style={{
              padding: "1px 6px",
              borderRadius: 4,
              background: "var(--bg-hover)",
              color: "var(--text-muted)",
              fontFamily: "var(--font-mono)",
              fontSize: 11,
            }}
          >
            [{hostId}]
          </span>
        )}
        <span
          style={{
            fontFamily: "var(--font-mono)",
            flex: "1 1 80px",
            minWidth: 0,
            overflow: "hidden",
            textOverflow: "ellipsis",
          }}
          title={filePath}
        >
          {hostId ? filePath : getRelativeFilePath(filePath, cwd)}
        </span>
        <span style={{ marginLeft: "auto" }}>{data.language}</span>
        {viewMode === "source" && (
          <span>{t("lineCount", "{count} lines").replace("{count}", formatNumber(lines.length, language))}</span>
        )}
        <span>{formatFileSize(data.size, language)}</span>

        {/* Live watch indicator */}
        <span
          title={watching ? t("liveSyncActive", "Live sync active") : t("notWatching", "Not watching")}
          style={{
            display: "flex",
            alignItems: "center",
            gap: 4,
            color: watching ? "var(--success)" : "var(--text-dim)",
          }}
        >
          <StatusDot color={watching ? "success" : "border"} boxShadow={watching ? "0 0 4px var(--success)" : "none"} />
          {watching ? t("live", "live") : t("static", "static")}
        </span>

        {/* Diff / Source toggle — shown only when there are changes */}
        {(hasDiff || (hostId && gitDiff !== null)) && (
          <div style={{ display: "flex", borderRadius: 5, overflow: "hidden", border: "1px solid var(--border)" }}>
            <Button
              type="button"
              onClick={() => setViewMode("source")}
              style={{
                minHeight: 32,
                padding: "0 10px",
                fontSize: 12,
                border: "none",
                background: viewMode === "source" ? "var(--bg-selected)" : "var(--bg-hover)",
                color: viewMode === "source" ? "var(--text)" : undefined,
                fontWeight: viewMode === "source" ? 600 : undefined,
              }}
            >
              {t("source", "Source")}
            </Button>
            <Button
              type="button"
              onClick={() => setViewMode("diff")}
              style={{
                minHeight: 32,
                padding: "0 10px",
                fontSize: 12,
                border: "none",
                borderLeft: "1px solid var(--border)",
                background: viewMode === "diff" ? "var(--bg-selected)" : "var(--bg-hover)",
                color: viewMode === "diff" ? "var(--text)" : undefined,
                fontWeight: viewMode === "diff" ? 600 : undefined,
              }}
            >
              {t("diff", "Diff")}{" "}
              {changeCount > 0 && (
                <span style={{ color: "var(--success)", marginLeft: 2 }}>+{formatNumber(changeCount, language)}</span>
              )}
            </Button>
          </div>
        )}

        {/* Word wrap toggle */}
        {viewMode === "source" && !previewMode && (
          <Button
            type="button"
            onClick={() => setWrapLines((v) => !v)}
            title={wrapLines ? t("disableWordWrap", "Disable word wrap") : t("enableWordWrap", "Enable word wrap")}
            style={{
              minHeight: 32,
              padding: "0 10px",
              fontSize: 12,
              background: wrapLines ? "var(--bg-selected)" : "var(--bg-hover)",
              color: wrapLines ? "var(--text)" : undefined,
              border: "1px solid var(--border)",
              borderRadius: 5,
              fontWeight: wrapLines ? 600 : undefined,
            }}
          >
            {t("wrap", "wrap")}
          </Button>
        )}

        {/* HTML source/preview toggle */}
        {isHtml && viewMode === "source" && (
          <div style={{ display: "flex", borderRadius: 5, overflow: "hidden", border: "1px solid var(--border)" }}>
            <Button
              type="button"
              onClick={() => setPreviewMode(false)}
              style={{
                minHeight: 32,
                padding: "0 10px",
                fontSize: 12,
                border: "none",
                background: !previewMode ? "var(--bg-selected)" : "var(--bg-hover)",
                color: !previewMode ? "var(--text)" : undefined,
                fontWeight: !previewMode ? 600 : undefined,
              }}
            >
              {t("code", "Code")}
            </Button>
            <Button
              type="button"
              onClick={() => setPreviewMode(true)}
              style={{
                minHeight: 32,
                padding: "0 10px",
                fontSize: 12,
                border: "none",
                borderLeft: "1px solid var(--border)",
                background: previewMode ? "var(--bg-selected)" : "var(--bg-hover)",
                color: previewMode ? "var(--text)" : undefined,
                fontWeight: previewMode ? 600 : undefined,
              }}
            >
              {t("preview", "Preview")}
            </Button>
          </div>
        )}

        {/* Markdown preview/raw toggle */}
        {isMarkdown && viewMode === "source" && (
          <div style={{ display: "flex", borderRadius: 5, overflow: "hidden", border: "1px solid var(--border)" }}>
            <Button
              type="button"
              onClick={() => setPreviewMode(true)}
              style={{
                minHeight: 32,
                padding: "0 10px",
                fontSize: 12,
                border: "none",
                background: previewMode ? "var(--bg-selected)" : "var(--bg-hover)",
                color: previewMode ? "var(--text)" : undefined,
                fontWeight: previewMode ? 600 : undefined,
              }}
            >
              {t("preview", "Preview")}
            </Button>
            <Button
              type="button"
              onClick={() => setPreviewMode(false)}
              style={{
                minHeight: 32,
                padding: "0 10px",
                fontSize: 12,
                border: "none",
                borderLeft: "1px solid var(--border)",
                background: !previewMode ? "var(--bg-selected)" : "var(--bg-hover)",
                color: !previewMode ? "var(--text)" : undefined,
                fontWeight: !previewMode ? 600 : undefined,
              }}
            >
              {t("raw", "Raw")}
            </Button>
          </div>
        )}
        {hostId && (
          <Button
            type="button"
            onClick={loadGitDiff}
            disabled={gitDiffBusy}
            title={t("gitDiff", "Git diff")}
            style={{
              minHeight: 32,
              padding: "0 10px",
              fontSize: 12,
              background: viewMode === "diff" && gitDiff ? "var(--bg-selected)" : "var(--bg-hover)",
              border: "1px solid var(--border)",
              borderRadius: 5,
            }}
          >
            {gitDiffBusy ? t("loading", "Loading…") : t("gitDiff", "Git diff")}
          </Button>
        )}
        <DownloadLink filePath={filePath} sourceSessionId={sourceSessionId} hostId={hostId} />
      </div>

      {/* Content area */}
      <div style={{ flex: 1, minHeight: 0, overflow: "auto", background: "var(--bg)" }}>
        {viewMode === "diff" && hostId && gitDiffError ? (
          <div role="alert" style={{ padding: 16, color: "var(--danger)", fontSize: 12 }}>
            {gitDiffError}
          </div>
        ) : viewMode === "diff" && hostId && gitDiff ? (
          gitDiff.binary ? (
            <div role="status" style={{ padding: 16, color: "var(--text-muted)", fontSize: 12 }}>
              {t("gitDiffBinary", "Binary file changed; no text diff available")}
            </div>
          ) : !gitDiff.isGit ? (
            <div role="status" style={{ padding: 16, color: "var(--text-muted)", fontSize: 12 }}>
              {t("gitDiffNotGit", "Not a Git repository")}
            </div>
          ) : (
            <>
              {gitDiff.truncated && (
                <div role="status" style={{ padding: "8px 16px", color: "var(--warning)", fontSize: 11 }}>
                  {t("gitDiffTruncated", "Diff is capped at 1 MB per side; the file may have more changes")}
                </div>
              )}
              <DiffView oldContent={gitDiff.oldContent} newContent={gitDiff.newContent} />
            </>
          )
        ) : viewMode === "diff" && hasDiff ? (
          <DiffView oldContent={prevContent!} newContent={data.content} />
        ) : isHtml && previewMode ? (
          <HtmlPreview content={data.content} filePath={filePath} sourceSessionId={sourceSessionId} />
        ) : isMarkdown && previewMode ? (
          <div className="markdown-body markdown-file-preview" style={{ padding: "24px 32px", maxWidth: 800 }}>
            <MarkdownBody cwd={cwd} imageBasePath={getParentFilePath(filePath)} sourceSessionId={sourceSessionId}>
              {data.content}
            </MarkdownBody>
          </div>
        ) : (
          <SyntaxHighlighter
            language={data.language === "text" ? "plaintext" : data.language}
            style={isDark ? vscDarkPlus : vs}
            showLineNumbers
            lineNumberStyle={{
              color: "var(--text-dim)",
              fontStyle: "normal",
              minWidth: "3em",
              paddingRight: "1em",
            }}
            customStyle={{
              margin: 0,
              padding: "12px 0",
              background: "var(--bg)",
              fontSize: 13,
              lineHeight: 1.6,
              fontFamily: "var(--font-mono)",
              minHeight: "100%",
            }}
            codeTagProps={{ style: { fontFamily: "var(--font-mono)" } }}
            wrapLongLines={wrapLines}
          >
            {data.content}
          </SyntaxHighlighter>
        )}
      </div>
    </div>
  );
}
