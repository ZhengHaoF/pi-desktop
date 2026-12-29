/**
 * Agent tool `transfer_file`: copy a file between paired machines (or between
 * this machine and a paired host) over FileTransferService without passing file
 * contents through the LLM context window.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { getPeerToolRouter } from "../peer/peer-router.ts";
import { PeerTransferError, type FileTransferService } from "./transfer-service.ts";

export const TRANSFER_FILE_TOOL_NAME = "transfer_file";

const transferFileParams = Type.Object({
  fromPath: Type.String({ description: "Absolute path of the source file on fromHost (or this machine)." }),
  toPath: Type.String({ description: "Absolute destination file path on toHost (or this machine)." }),
  fromHost: Type.Optional(Type.String({ description: "Paired host id to read from; omit for this machine." })),
  toHost: Type.Optional(Type.String({ description: "Paired host id to write to; omit for this machine." })),
});

type ToolUi = {
  confirm?: (title: string, message: string, options?: { signal?: AbortSignal; timeout?: number }) => Promise<boolean>;
};

function formatResult(
  fromHost: string | undefined,
  fromPath: string,
  toHost: string | undefined,
  toPath: string,
  record: { transferId: string; status: string; size: number; sha256?: string },
) {
  const srcLabel = fromHost ? `${fromHost}:${fromPath}` : fromPath;
  const dstLabel = toHost ? `${toHost}:${toPath}` : toPath;
  const payload = {
    transferId: record.transferId,
    status: record.status,
    bytes: record.size,
    ...(record.sha256 ? { sha256: record.sha256 } : {}),
    from: srcLabel,
    to: dstLabel,
  };
  return {
    content: [
      {
        type: "text" as const,
        text: `Transferred ${record.size} bytes: ${srcLabel} -> ${dstLabel}${record.sha256 ? ` (sha256: ${record.sha256})` : ""}`,
      },
    ],
    details: payload,
  };
}

async function sendWithApproval(
  service: FileTransferService,
  params: {
    filePath: string;
    targetId: string;
    targetPath: string;
    signal?: AbortSignal;
  },
  ctx: { ui?: ToolUi; hasUI?: boolean } | undefined,
) {
  try {
    return await service.send({
      filePath: params.filePath,
      targetKind: "peer",
      targetId: params.targetId,
      mode: "root",
      targetPath: params.targetPath,
      waitForCompletion: true,
      signal: params.signal,
    });
  } catch (err) {
    if (!(err instanceof PeerTransferError) || err.code !== "PEER_APPROVAL_REQUIRED") throw err;
    const ticket = typeof err.detail?.ticket === "string" ? err.detail.ticket : "";
    if (!ticket) {
      throw new Error(`PEER_APPROVAL_REQUIRED on ${params.targetId}: the peer did not issue an approval ticket`);
    }
    const summary =
      typeof err.detail?.summary === "string"
        ? err.detail.summary
        : `transfer ${path.basename(params.filePath)} -> ${params.targetPath} on ${params.targetId}`;
    const ui = ctx?.ui;
    const canAsk = ctx?.hasUI !== false && typeof ui?.confirm === "function";
    const confirmed = canAsk
      ? await ui!.confirm!(
          `Approve remote file transfer to ${params.targetId}?`,
          `${summary}\n\nThis is a paired host: the transfer only continues if you approve it here.`,
          params.signal ? { signal: params.signal } : undefined,
        )
      : false;
    if (!confirmed) throw new Error(`PEER_APPROVAL_DENIED on ${params.targetId}: ${summary}`);
    return service.send({
      filePath: params.filePath,
      targetKind: "peer",
      targetId: params.targetId,
      mode: "root",
      targetPath: params.targetPath,
      approvalTicket: ticket,
      waitForCompletion: true,
      signal: params.signal,
    });
  }
}

export function createTransferFileTool(service: FileTransferService): ToolDefinition {
  return {
    name: TRANSFER_FILE_TOOL_NAME,
    label: "Transfer File",
    description:
      "Transfer a whole file (binary or text, up to 100 MiB, including empty files) between paired machines without passing its bytes through model context. Remote paths must stay inside the paired host's exposed directories and respect its write/approval settings. Omit fromHost/toHost for this machine.",
    parameters: transferFileParams,
    async execute(_id, input, signal, _update, context) {
      const args = input as { fromPath: string; toPath: string; fromHost?: string; toHost?: string };
      const router = getPeerToolRouter();
      if (!router) throw new Error("Peer plane is not configured; cannot transfer files between machines.");
      const self = router.selfHostId();
      const hosts = router.hosts();

      const fromRaw = typeof args.fromHost === "string" ? args.fromHost.trim() : "";
      const toRaw = typeof args.toHost === "string" ? args.toHost.trim() : "";
      const fromHost = !fromRaw || fromRaw === self ? undefined : fromRaw;
      const toHost = !toRaw || toRaw === self ? undefined : toRaw;

      if (!fromHost && !toHost) {
        throw new Error("Both source and destination are on this machine; use bash/powershell to copy local files.");
      }
      if (fromHost && !hosts.includes(fromHost)) {
        throw new Error(`unknown host: ${fromHost} (paired: ${hosts.join(", ") || "none"})`);
      }
      if (toHost && !hosts.includes(toHost)) {
        throw new Error(`unknown host: ${toHost} (paired: ${hosts.join(", ") || "none"})`);
      }

      if (!fromHost && toHost) {
        const record = await sendWithApproval(
          service,
          { filePath: args.fromPath, targetId: toHost, targetPath: args.toPath, signal },
          context,
        );
        return formatResult(undefined, args.fromPath, toHost, record.targetPath ?? args.toPath, record);
      }

      if (fromHost && !toHost) {
        const record = await service.pullFromPeer({
          fromHostId: fromHost,
          sourcePath: args.fromPath,
          destPath: args.toPath,
          signal,
        });
        return formatResult(fromHost, args.fromPath, undefined, record.localPath ?? args.toPath, record);
      }

      // Peer → Peer relay through a temporary local staging file.
      const tempDir = mkdtempSync(path.join(tmpdir(), "pi-xfer-hop-"));
      const tempFile = path.join(tempDir, path.basename(args.fromPath) || "file");
      try {
        await service.pullFromPeer({
          fromHostId: fromHost!,
          sourcePath: args.fromPath,
          destPath: tempFile,
          signal,
        });
        const record = await sendWithApproval(
          service,
          { filePath: tempFile, targetId: toHost!, targetPath: args.toPath, signal },
          context,
        );
        return formatResult(fromHost, args.fromPath, toHost, record.targetPath ?? args.toPath, record);
      } finally {
        rmSync(tempDir, { recursive: true, force: true });
      }
    },
  };
}
