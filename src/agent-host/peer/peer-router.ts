/**
 * Process-wide hook that lets session tools reach paired hosts.
 *
 * The gateway lives next to the remote-control controller (one connection is
 * shared by phone and peer traffic); tools are built per session deep inside
 * rpc-manager. A single installed router avoids threading the controller
 * through every constructor while still failing closed when the peer plane is
 * off (no router, no `host` targets).
 */
export interface PeerRoutedResponse {
  ok: boolean;
  result?: unknown;
  /** `detail` carries the approval ticket / summary for PEER_APPROVAL_REQUIRED. */
  error?: { code: string; message: string; detail?: unknown };
}

export interface PeerToolRouter {
  /** This machine's hostId; `host` equal to it means the local tools. */
  selfHostId(): string;
  /** Paired hosts this session may address. */
  hosts(): string[];
  /** Optional display labels for paired hosts, keyed by host id. */
  hostLabels?(): Record<string, string>;
  request(
    hostId: string,
    method: string,
    params: Record<string, unknown>,
    timeoutMs?: number,
  ): Promise<PeerRoutedResponse>;
}

let installed: PeerToolRouter | null = null;

export function setPeerToolRouter(router: PeerToolRouter | null): void {
  installed = router;
}

export function getPeerToolRouter(): PeerToolRouter | null {
  return installed;
}
