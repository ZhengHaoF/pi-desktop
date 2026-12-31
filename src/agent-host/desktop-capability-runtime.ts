import type { ComputerUseCapabilitySnapshot, ComputerUsePermission } from "../contract/computer-use.ts";

const DISABLED_SNAPSHOT: ComputerUseCapabilitySnapshot = {
  revision: 0,
  enabled: false,
  mode: "ask",
  ready: false,
  sessionPermissions: {},
  generatedAt: 0,
};

const RANK: Record<ComputerUsePermission, number> = { none: 0, read: 1, interact: 2 };

class DesktopCapabilityRuntime {
  private snapshot = DISABLED_SNAPSHOT;

  apply(value: ComputerUseCapabilitySnapshot): void {
    if (
      !value ||
      !Number.isSafeInteger(value.revision) ||
      typeof value.enabled !== "boolean" ||
      typeof value.ready !== "boolean" ||
      (value.mode !== "ask" && value.mode !== "auto") ||
      !value.sessionPermissions ||
      typeof value.sessionPermissions !== "object"
    ) {
      throw new Error("Invalid Computer Use capability snapshot");
    }
    this.snapshot = structuredClone(value);
  }

  getSnapshot(): ComputerUseCapabilitySnapshot {
    return structuredClone(this.snapshot);
  }

  permissionFor(sessionId: string): ComputerUsePermission {
    if (!this.snapshot.enabled || !this.snapshot.ready) return "none";
    return this.snapshot.sessionPermissions[sessionId] ?? "none";
  }

  allows(sessionId: string, required: Exclude<ComputerUsePermission, "none">): boolean {
    return RANK[this.permissionFor(sessionId)] >= RANK[required];
  }
}

export const desktopCapabilityRuntime = new DesktopCapabilityRuntime();
