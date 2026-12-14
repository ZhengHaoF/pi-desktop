import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { StaticHostingSiteInfo } from "@contract/static-hosting";
import { Check, Copy, Globe, RefreshCw, RotateCw, X } from "lucide-react";
import { call, subscribe } from "@/lib/api-client";
import { copyText } from "@/lib/clipboard";
import { useI18n } from "@/i18n";
import { Button } from "@/components/ui/Button";
import { Input } from "@/components/ui/Input";
import { StatusDot } from "@/components/ui/StatusDot";
import { useConfirm } from "@/components/ui/ConfirmDialog";

type Props = {
  currentSessionId: string | null;
  sessionNames?: ReadonlyMap<string, string>;
  onActiveCountChange?: (count: number) => void;
  onOpenBrowser?: () => void;
};

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function ownerTagFor(site: StaticHostingSiteInfo, sessionNames?: ReadonlyMap<string, string>): string {
  const sessionTitle = sessionNames?.get(site.ownerSessionId) ?? site.ownerLabel ?? site.ownerSessionId.slice(-8);
  return site.projectName ? `${sessionTitle} · ${site.projectName}` : sessionTitle;
}

export function StaticHostingPanel({ currentSessionId, sessionNames, onActiveCountChange, onOpenBrowser }: Props) {
  const { t } = useI18n();
  const { confirm, dialog } = useConfirm();
  const [sites, setSites] = useState<StaticHostingSiteInfo[]>([]);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [filter, setFilter] = useState("");
  const [copiedUrl, setCopiedUrl] = useState<string | null>(null);
  const revisionRef = useRef(0);
  const refreshTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const copiedTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const loadSites = useCallback(
    async (forceRefresh = false) => {
      try {
        const snapshot = forceRefresh
          ? await call("staticHosting.refresh", undefined)
          : await call("staticHosting.list", undefined);
        revisionRef.current = Math.max(revisionRef.current, snapshot.revision);
        setSites(snapshot.sites);
        onActiveCountChange?.(snapshot.sites.length);
        setError(null);
      } catch (cause) {
        setError(messageOf(cause));
      } finally {
        setLoading(false);
      }
    },
    [onActiveCountChange],
  );

  const scheduleRefresh = useCallback(() => {
    if (refreshTimerRef.current) return;
    refreshTimerRef.current = setTimeout(() => {
      refreshTimerRef.current = null;
      void loadSites(false);
    }, 80);
  }, [loadSites]);

  useEffect(() => {
    void loadSites(false);
    let disposed = false;
    let unsubscribe: (() => void) | undefined;
    void subscribe("staticHosting.changed", "*", (event) => {
      if (event.revision <= revisionRef.current) return;
      scheduleRefresh();
    }).then((value) => {
      if (disposed) value();
      else unsubscribe = value;
    });
    return () => {
      disposed = true;
      unsubscribe?.();
      if (refreshTimerRef.current) clearTimeout(refreshTimerRef.current);
      if (copiedTimerRef.current) clearTimeout(copiedTimerRef.current);
    };
  }, [loadSites, scheduleRefresh]);

  const filteredSites = useMemo(() => {
    const query = filter.trim().toLocaleLowerCase();
    if (!query) return sites;
    return sites.filter((site) => {
      const ownerText = ownerTagFor(site, sessionNames);
      const haystack = [
        site.label,
        site.rootDir,
        site.url,
        site.projectName ?? "",
        ownerText,
        ...site.entries.map((entry) => `${entry.relativePath} ${entry.url}`),
      ]
        .join("\n")
        .toLocaleLowerCase();
      return haystack.includes(query);
    });
  }, [filter, sessionNames, sites]);

  const { currentSites, otherSites } = useMemo(() => {
    const mine: StaticHostingSiteInfo[] = [];
    const others: StaticHostingSiteInfo[] = [];
    for (const site of filteredSites) {
      if (currentSessionId && site.ownerSessionId === currentSessionId) mine.push(site);
      else others.push(site);
    }
    return { currentSites: mine, otherSites: others };
  }, [currentSessionId, filteredSites]);

  const openUrl = async (url: string) => {
    setBusy(true);
    setError(null);
    try {
      const tab = await window.piBridge.browserCreateUserTab({
        url,
        ownerSessionId: currentSessionId,
        activate: true,
      });
      window.dispatchEvent(new CustomEvent("pi-desktop:open-browser-tab", { detail: { tabId: tab.id } }));
      onOpenBrowser?.();
    } catch (cause) {
      setError(messageOf(cause));
    } finally {
      setBusy(false);
    }
  };

  const handleCopyUrl = async (url: string) => {
    try {
      await copyText(url);
    } catch {
      return;
    }
    setCopiedUrl(url);
    if (copiedTimerRef.current) clearTimeout(copiedTimerRef.current);
    copiedTimerRef.current = setTimeout(() => {
      setCopiedUrl((current) => (current === url ? null : current));
    }, 1_500);
  };

  const invoke = async (operation: () => Promise<unknown>) => {
    setBusy(true);
    setError(null);
    try {
      await operation();
      await loadSites(false);
    } catch (cause) {
      setError(messageOf(cause));
    } finally {
      setBusy(false);
    }
  };

  const handleRefresh = async () => {
    setBusy(true);
    setError(null);
    try {
      await loadSites(true);
    } finally {
      setBusy(false);
    }
  };

  const handleClearAll = async () => {
    if (sites.length === 0) return;
    const confirmed = await confirm({
      title: t("staticHostingClearAllTitle", "Stop and clear all hosted sites"),
      message: t("staticHostingClearAllConfirm", "Stop and remove all hosted static sites?"),
      danger: true,
    });
    if (!confirmed) return;
    await invoke(() => call("staticHosting.stopAll", undefined));
  };

  const renderSiteRow = (site: StaticHostingSiteInfo, isCurrent: boolean) => {
    const isUrlCopied = copiedUrl === site.url;
    return (
      <div key={site.siteId} className="static-hosting-site-row" data-site-id={site.siteId}>
        <div className="static-hosting-site-main">
          <StatusDot size="sm" color="var(--success)" style={{ marginTop: 5 }} />
          <div className="static-hosting-site-info">
            <div className="static-hosting-title-line">
              <span className="static-hosting-name">{site.label}</span>
              {!isCurrent && <span className="static-hosting-owner-tag">{ownerTagFor(site, sessionNames)}</span>}
            </div>
            <div className="static-hosting-meta-line">
              <Button
                type="button"
                variant="link"
                disabled={busy}
                className="static-hosting-url-btn"
                title={t("openInBrowser", "Open in Browser")}
                onClick={() => void openUrl(site.url)}
              >
                {site.url}
              </Button>
              <Button
                type="button"
                variant="ghost"
                size="icon"
                className="static-hosting-copy-inline"
                data-copied={isUrlCopied ? "true" : undefined}
                title={isUrlCopied ? t("staticHostingCopiedUrl", "Copied URL") : t("staticHostingCopyUrl", "Copy URL")}
                aria-label={t("staticHostingCopyUrl", "Copy URL")}
                onClick={() => void handleCopyUrl(site.url)}
              >
                {isUrlCopied ? <Check size={12} aria-hidden="true" /> : <Copy size={12} aria-hidden="true" />}
              </Button>
              <span aria-hidden="true">·</span>
              <span className="static-hosting-path" title={site.rootDir}>
                {site.rootDir}
              </span>
            </div>
          </div>
          <div className="static-hosting-actions">
            <Button
              type="button"
              variant="ghost"
              size="icon"
              disabled={busy}
              className="static-hosting-icon-btn open"
              title={t("openInBrowser", "Open in Browser")}
              aria-label={t("openInBrowser", "Open in Browser")}
              onClick={() => void openUrl(site.url)}
            >
              <Globe size={14} aria-hidden="true" />
            </Button>
            <Button
              type="button"
              variant="ghost"
              size="icon"
              disabled={busy}
              className="static-hosting-icon-btn"
              title={t("staticHostingRestart", "Restart")}
              aria-label={t("staticHostingRestart", "Restart")}
              onClick={() => void invoke(() => call("staticHosting.restart", { siteId: site.siteId }))}
            >
              <RotateCw size={14} aria-hidden="true" />
            </Button>
            <Button
              type="button"
              variant="ghost"
              size="icon"
              disabled={busy}
              className="static-hosting-icon-btn close"
              title={t("staticHostingCloseAndRemove", "Close and remove")}
              aria-label={t("staticHostingCloseAndRemove", "Close and remove")}
              onClick={() => void invoke(() => call("staticHosting.stop", { siteId: site.siteId }))}
            >
              <X size={14} aria-hidden="true" />
            </Button>
          </div>
        </div>

        {site.mode === "directory" && site.entries.length > 0 && (
          <div className="static-hosting-entries">
            {site.entries.map((entry) => {
              const entryCopied = copiedUrl === entry.url;
              return (
                <div key={entry.relativePath} className="static-hosting-entry-row">
                  <span className="static-hosting-entry-name">{entry.relativePath}</span>
                  <Button
                    type="button"
                    variant="link"
                    disabled={busy}
                    className="static-hosting-url-btn"
                    title={t("openInBrowser", "Open in Browser")}
                    onClick={() => void openUrl(entry.url)}
                  >
                    {entry.url}
                  </Button>
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon"
                    className="static-hosting-copy-inline"
                    data-copied={entryCopied ? "true" : undefined}
                    title={
                      entryCopied ? t("staticHostingCopiedUrl", "Copied URL") : t("staticHostingCopyUrl", "Copy URL")
                    }
                    aria-label={t("staticHostingCopyUrl", "Copy URL")}
                    onClick={() => void handleCopyUrl(entry.url)}
                  >
                    {entryCopied ? <Check size={12} aria-hidden="true" /> : <Copy size={12} aria-hidden="true" />}
                  </Button>
                </div>
              );
            })}
          </div>
        )}
      </div>
    );
  };

  return (
    <div className="static-hosting-panel">
      <div
        aria-live="polite"
        style={{ position: "absolute", width: 1, height: 1, overflow: "hidden", clip: "rect(0 0 0 0)" }}
      >
        {t("staticHostingAllSessionsCount", "{count} active static sites").replace("{count}", String(sites.length))}
      </div>

      {error && (
        <div
          role="alert"
          style={{ padding: "8px 12px", color: "var(--danger)", fontSize: 11, borderBottom: "1px solid var(--border)" }}
        >
          {error}
        </div>
      )}

      <div className="static-hosting-toolbar">
        <Input
          type="search"
          size="sm"
          value={filter}
          onChange={(event) => setFilter(event.target.value)}
          placeholder={t("staticHostingFilterPlaceholder", "Filter folders, files, or projects…")}
          aria-label={t("staticHostingFilterPlaceholder", "Filter folders, files, or projects…")}
          style={{ flex: 1, minWidth: 0 }}
        />
        <Button
          type="button"
          variant="ghost"
          size="icon"
          disabled={busy}
          className="static-hosting-icon-btn"
          title={t("staticHostingRefresh", "Refresh entries and reload previews")}
          aria-label={t("staticHostingRefresh", "Refresh entries and reload previews")}
          onClick={() => void handleRefresh()}
        >
          <RefreshCw size={14} aria-hidden="true" />
        </Button>
        <Button
          type="button"
          variant="ghost"
          size="sm"
          disabled={busy || sites.length === 0}
          title={t("staticHostingClearAllTitle", "Stop and clear all hosted sites")}
          onClick={() => void handleClearAll()}
        >
          {t("staticHostingClearAll", "Clear")}
        </Button>
      </div>

      <div className="static-hosting-scroll">
        {loading ? (
          <div style={{ padding: 16, color: "var(--text-dim)", fontSize: 12 }}>{t("loading", "Loading…")}</div>
        ) : filteredSites.length === 0 ? (
          <div style={{ padding: 20, color: "var(--text-dim)", fontSize: 12, lineHeight: 1.6, textAlign: "center" }}>
            {t("staticHostingEmpty", "No active static sites. Ask the AI to host an HTML file or static folder.")}
          </div>
        ) : (
          <>
            {currentSites.length > 0 && (
              <div>
                <div className="static-hosting-group-header">
                  <span>{t("staticHostingCurrentSession", "Current conversation")}</span>
                  <span>{currentSites.length}</span>
                </div>
                {currentSites.map((site) => renderSiteRow(site, true))}
              </div>
            )}
            {otherSites.length > 0 && (
              <div>
                <div className="static-hosting-group-header">
                  <span>{t("staticHostingOtherSessions", "Other conversations")}</span>
                  <span>{otherSites.length}</span>
                </div>
                {otherSites.map((site) => renderSiteRow(site, false))}
              </div>
            )}
          </>
        )}
      </div>

      {dialog}
    </div>
  );
}
