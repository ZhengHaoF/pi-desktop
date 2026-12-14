export interface StaticHostingEntry {
  name: string;
  relativePath: string;
  url: string;
}

export interface StaticHostingSiteInfo {
  siteId: string;
  label: string;
  projectName?: string;
  ownerSessionId: string;
  ownerLabel?: string;
  rootDir: string;
  entryFile?: string;
  url: string;
  port: number;
  mode: "directory" | "file";
  liveReload: boolean;
  entries: StaticHostingEntry[];
  createdAt: number;
  restartedAt?: number;
}

export interface StaticHostingStartParams {
  path: string;
  entry?: string;
  label?: string;
  liveReload?: boolean;
  activateUi?: boolean;
}

export interface StaticHostingChangedEvent {
  revision: number;
  siteId: string;
  reason: "started" | "restarted" | "refreshed" | "stopped" | "reload";
  activateUi?: boolean;
}
