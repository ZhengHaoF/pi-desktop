import { useCallback, useEffect, useState } from "react";
import { ArrowLeftRight, FolderOpen, FileUp, Check, X, ExternalLink, RefreshCw } from "lucide-react";
import { call, subscribe } from "@/lib/api-client";
import { useI18n } from "@/i18n";
import { Button } from "@/components/ui/Button";
import { Dialog } from "@/components/ui/Dialog";
import { Select } from "@/components/ui/Select";
import { StatusDot } from "@/components/ui/StatusDot";
import type { TransferChannel, TransferRecord, TransferTargetEntry } from "../../shared/file-transfer";

export interface FileTransferDialogProps {
  open: boolean;
  onClose: () => void;
  onPendingCountChange?: (count: number) => void;
}

function formatBytes(bytes: number): string {
  if (bytes >= 1024 * 1024 * 1024) return `${(bytes / 1024 / 1024 / 1024).toFixed(1)} GB`;
  if (bytes >= 1024 * 1024) return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
  if (bytes >= 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${bytes} B`;
}

function formatSpeed(bytesPerSec: number): string {
  if (bytesPerSec <= 0) return "";
  return `${formatBytes(bytesPerSec)}/s`;
}

export function FileTransferDialog({ open, onClose, onPendingCountChange }: FileTransferDialogProps) {
  const { t } = useI18n();
  const [targets, setTargets] = useState<TransferTargetEntry[]>([]);
  const [selectedTargetKey, setSelectedTargetKey] = useState("");
  const [channel, setChannel] = useState<TransferChannel>("relay");
  const [transfers, setTransfers] = useState<TransferRecord[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const syncList = useCallback(async () => {
    try {
      const res = await call("transfer.list", undefined);
      setTransfers(res.transfers);
      const pending = res.transfers.filter((r) => r.direction === "receive" && r.status === "awaiting_accept").length;
      onPendingCountChange?.(pending);
    } catch {
      /* ignore transient fetch failures */
    }
  }, [onPendingCountChange]);

  const syncTargets = useCallback(async () => {
    try {
      const res = await call("transfer.targets", undefined);
      setTargets(res.targets);
      setSelectedTargetKey((prev) => {
        if (prev && res.targets.some((entry) => `${entry.kind}:${entry.id}` === prev)) return prev;
        const onlineFirst = res.targets.find((entry) => entry.online) ?? res.targets[0];
        return onlineFirst ? `${onlineFirst.kind}:${onlineFirst.id}` : "";
      });
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  }, []);

  useEffect(() => {
    let disposed = false;
    let unsub: (() => void) | undefined;
    void syncList();
    void subscribe("transfer.changed", "*", (event) => {
      if (disposed) return;
      setTransfers(event.transfers);
      const pending = event.transfers.filter((r) => r.direction === "receive" && r.status === "awaiting_accept").length;
      onPendingCountChange?.(pending);
    }).then((fn) => {
      if (disposed) fn();
      else unsub = fn;
    });
    return () => {
      disposed = true;
      unsub?.();
    };
  }, [onPendingCountChange, syncList]);

  useEffect(() => {
    if (!open) return;
    setError(null);
    void syncTargets();
    void syncList();
  }, [open, syncList, syncTargets]);

  const selectedTarget = targets.find((entry) => `${entry.kind}:${entry.id}` === selectedTargetKey) ?? null;

  const handlePickAndSend = async () => {
    if (!selectedTarget) return;
    setError(null);
    const filePath = await window.piBridge?.selectFile();
    if (!filePath) return;
    setBusy(true);
    try {
      await call("transfer.send", {
        filePath,
        targetKind: selectedTarget.kind,
        targetId: selectedTarget.id,
        targetLabel: selectedTarget.label,
        channel,
      });
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const statusLabel = (status: TransferRecord["status"]): string => {
    switch (status) {
      case "preparing":
      case "uploading":
        return t("transferUploading", "Uploading…");
      case "awaiting_accept":
        return t("transferAwaitingAccept", "Waiting to accept");
      case "downloading":
        return t("transferDownloading", "Downloading…");
      case "completed":
        return t("transferCompleted", "Completed");
      case "rejected":
        return t("transferRejected", "Rejected");
      case "cancelled":
        return t("transferCancelled", "Cancelled");
      case "failed":
        return t("transferFailed", "Failed");
    }
  };

  const statusColor = (status: TransferRecord["status"]) => {
    if (status === "completed") return "success" as const;
    if (status === "failed" || status === "rejected") return "danger" as const;
    if (status === "awaiting_accept") return "warning" as const;
    if (status === "uploading" || status === "downloading") return "accent" as const;
    return "muted" as const;
  };

  return (
    <Dialog open={open} onClose={onClose} width={520} ariaLabel={t("fileTransferTitle", "File transfer")}>
      <div style={{ display: "flex", flexDirection: "column", gap: 14, padding: 18 }}>
        <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
          <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
            <ArrowLeftRight size={16} />
            <h2 style={{ margin: 0, fontSize: 15, fontWeight: 650, color: "var(--text)" }}>
              {t("fileTransferTitle", "File transfer")}
            </h2>
          </div>
          <div style={{ display: "flex", alignItems: "center", gap: 4 }}>
            <Button
              variant="ghost"
              size="icon"
              title={t("transferRefreshTargets", "Refresh devices")}
              onClick={() => {
                void syncTargets();
                void syncList();
              }}
            >
              <RefreshCw size={14} />
            </Button>
            <Button variant="ghost" size="icon" title={t("close", "Close")} onClick={onClose}>
              <X size={16} />
            </Button>
          </div>
        </div>

        <div
          style={{
            display: "flex",
            flexDirection: "column",
            gap: 10,
            padding: 12,
            borderRadius: 10,
            border: "1px solid var(--border)",
            background: "var(--bg-panel)",
          }}
        >
          <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 10 }}>
            <label style={{ display: "flex", flexDirection: "column", gap: 4, fontSize: 12, color: "var(--text-dim)" }}>
              {t("transferTargetLabel", "Target device")}
              <Select
                size="sm"
                value={selectedTargetKey}
                onChange={setSelectedTargetKey}
                placeholder={t("transferNoDevices", "No paired devices")}
                options={targets.map((entry) => ({
                  value: `${entry.kind}:${entry.id}`,
                  label: `${entry.kind === "device" ? t("transferKindPhone", "Phone") : t("transferKindPc", "PC")} · ${entry.label}${entry.online ? "" : ` (${t("peerStateOffline", "Offline")})`}`,
                }))}
              />
            </label>

            <label style={{ display: "flex", flexDirection: "column", gap: 4, fontSize: 12, color: "var(--text-dim)" }}>
              {t("transferChannelLabel", "Channel")}
              <Select
                size="sm"
                value={channel}
                onChange={(v) => setChannel(v as TransferChannel)}
                options={[
                  { value: "relay", label: t("transferChannelRelay", "Relay server") },
                  {
                    value: "object_storage",
                    label: t("transferChannelObjectStoragePlaceholder", "Object storage (coming soon)"),
                    disabled: true,
                  },
                ]}
              />
            </label>
          </div>

          <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
            <span style={{ fontSize: 11.5, color: "var(--text-dim)" }}>
              {t("transferInboxHint", "Encrypted via Relay (up to 100 MB). Received files save to Downloads/Pi Go.")}
            </span>
            <Button
              variant="primary"
              size="sm"
              disabled={!selectedTarget || busy}
              onClick={() => void handlePickAndSend()}
            >
              <FileUp size={13} />
              <span>{busy ? t("transferUploading", "Uploading…") : t("transferSendFile", "Send file")}</span>
            </Button>
          </div>
        </div>

        {error && (
          <div role="alert" style={{ fontSize: 12, color: "var(--danger)" }}>
            {error}
          </div>
        )}

        <div style={{ display: "flex", flexDirection: "column", gap: 8, maxHeight: 300, overflowY: "auto" }}>
          {transfers.length === 0 ? (
            <div style={{ padding: "24px 0", textAlign: "center", fontSize: 12.5, color: "var(--text-dim)" }}>
              {t("transferEmpty", "No transfers yet")}
            </div>
          ) : (
            transfers.map((item) => {
              const pct = item.size > 0 ? Math.min(100, Math.round((item.bytesTransferred / item.size) * 100)) : 0;
              return (
                <div
                  key={item.transferId}
                  style={{
                    display: "flex",
                    flexDirection: "column",
                    gap: 6,
                    padding: 10,
                    borderRadius: 10,
                    border: "1px solid var(--border)",
                    background: "var(--bg-panel)",
                  }}
                >
                  <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
                    <div style={{ display: "flex", alignItems: "center", gap: 7, minWidth: 0 }}>
                      <StatusDot size="sm" color={statusColor(item.status)} />
                      <span
                        title={item.fileName}
                        style={{
                          fontSize: 13,
                          fontWeight: 600,
                          color: "var(--text)",
                          overflow: "hidden",
                          textOverflow: "ellipsis",
                          whiteSpace: "nowrap",
                        }}
                      >
                        {item.fileName}
                      </span>
                    </div>
                    <span style={{ fontSize: 11.5, color: "var(--text-dim)", flexShrink: 0 }}>
                      {item.direction === "send" ? "→" : "←"} {item.peerLabel} · {formatBytes(item.size)}
                    </span>
                  </div>

                  {(item.status === "uploading" || item.status === "downloading") && (
                    <div style={{ height: 4, borderRadius: 999, background: "var(--border)", overflow: "hidden" }}>
                      <div style={{ width: `${pct}%`, height: "100%", background: "var(--accent)" }} />
                    </div>
                  )}

                  <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
                    <span style={{ fontSize: 11.5, color: item.error ? "var(--danger)" : "var(--text-dim)" }}>
                      {statusLabel(item.status)}
                      {item.status === "uploading" || item.status === "downloading"
                        ? ` · ${pct}% ${formatSpeed(item.speedBytesPerSec)}`
                        : ""}
                      {item.error ? ` · ${item.error}` : ""}
                    </span>
                    <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
                      {item.direction === "receive" && item.status === "awaiting_accept" && (
                        <>
                          <Button
                            size="sm"
                            variant="ghost"
                            onClick={() => void call("transfer.reject", { transferId: item.transferId })}
                          >
                            {t("transferReject", "Reject")}
                          </Button>
                          <Button
                            size="sm"
                            variant="primary"
                            onClick={() =>
                              void call("transfer.accept", { transferId: item.transferId }).catch((err) =>
                                setError(err instanceof Error ? err.message : String(err)),
                              )
                            }
                          >
                            <Check size={13} />
                            <span>{t("transferAccept", "Accept")}</span>
                          </Button>
                        </>
                      )}
                      {(item.status === "uploading" || item.status === "downloading") && (
                        <Button
                          size="sm"
                          variant="ghost"
                          onClick={() => void call("transfer.cancel", { transferId: item.transferId })}
                        >
                          {t("cancel", "Cancel")}
                        </Button>
                      )}
                      {item.status === "completed" && item.localPath && (
                        <>
                          <Button
                            size="sm"
                            variant="ghost"
                            onClick={() => void window.piBridge?.openLocalPath(item.localPath!)}
                          >
                            <ExternalLink size={12} />
                            <span>{t("transferOpen", "Open")}</span>
                          </Button>
                          <Button
                            size="sm"
                            variant="ghost"
                            onClick={() => void window.piBridge?.showItemInFolder(item.localPath!)}
                          >
                            <FolderOpen size={12} />
                            <span>{t("transferReveal", "Folder")}</span>
                          </Button>
                        </>
                      )}
                    </div>
                  </div>
                </div>
              );
            })
          )}
        </div>
      </div>
    </Dialog>
  );
}
