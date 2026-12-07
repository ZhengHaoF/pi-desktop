import { useEffect, useId, useRef, useState, type KeyboardEvent } from "react";
import { Folder, Monitor, Plus, RefreshCw, X } from "lucide-react";
import type { CreateProjectRequest, ProjectRootValidation } from "../../../contract/project-types";
import { useI18n } from "@/i18n";
import { Button } from "../ui/Button";
import { Checkbox } from "../ui/Checkbox";
import { Dialog } from "../ui/Dialog";
import { Input } from "../ui/Input";
import { Select } from "../ui/Select";
import "./CreateProjectDialog.css";

export interface CreateProjectDialogProps {
  open: boolean;
  initialPath?: string;
  onClose: () => void;
  onCreate: (request: CreateProjectRequest) => Promise<void>;
  selectDirectories: () => Promise<string[] | null>;
  validateRoots: (paths: string[]) => Promise<ProjectRootValidation[]>;
  /** Paired hosts; empty means every folder is local (the pre-M3 dialog). */
  hosts?: Array<{ hostId: string; label?: string; online?: boolean }>;
  /** Re-read the host list (pairing state or reachability can change mid-session). */
  onRefreshHosts?: () => Promise<void>;
}

/** `hostId` absent = a folder on this machine; set = a folder on a paired host. */
type DraftRoot = { id: string; path: string; canonicalPath?: string; error?: string; hostId?: string };

function folderName(path: string) {
  return path.split(/[\\/]/).filter(Boolean).at(-1) ?? path;
}

/** A fresh draft is mounted on each opening; native pickers are injected by the host. */
export function CreateProjectDialog({ open, ...props }: CreateProjectDialogProps) {
  return open ? <ProjectDraft {...props} /> : null;
}

function ProjectDraft({
  initialPath,
  onClose,
  onCreate,
  selectDirectories,
  validateRoots,
  hosts = [],
  onRefreshHosts,
}: Omit<CreateProjectDialogProps, "open">) {
  const { t } = useI18n();
  const nameId = useId();
  const hintId = useId();
  const nameErrorId = useId();
  const remoteErrorId = useId();
  const [name, setName] = useState(() => (initialPath ? folderName(initialPath) : ""));
  const [roots, setRoots] = useState<DraftRoot[]>(() =>
    initialPath ? [{ id: "initial-root", path: initialPath }] : [],
  );
  const [primaryRootId, setPrimaryRootId] = useState(initialPath ? "initial-root" : "");
  const [remoteHostId, setRemoteHostId] = useState("");
  const [remotePath, setRemotePath] = useState("");
  const [remoteError, setRemoteError] = useState("");
  const [phase, setPhase] = useState<"idle" | "selecting" | "validating" | "creating">("idle");
  const [refreshingHosts, setRefreshingHosts] = useState(false);
  const [shared, setShared] = useState(false);
  const [error, setError] = useState("");
  const [duplicateCount, setDuplicateCount] = useState(0);
  const nameInput = useRef<HTMLInputElement>(null);
  const nameEdited = useRef(false);
  const composing = useRef(false);
  const busyRef = useRef(false);
  const mounted = useRef(true);
  const requestId = useRef<string | null>(null);
  useEffect(() => {
    mounted.current = true;
    nameInput.current?.focus();
    return () => {
      mounted.current = false;
    };
  }, []);
  // Hosts arrive after the dialog opens (the list comes from the peer plane).
  // A refresh can also drop the currently selected host, so keep the pick valid.
  useEffect(() => {
    if (!hosts.length) {
      if (remoteHostId) setRemoteHostId("");
      return;
    }
    if (!hosts.some((host) => host.hostId === remoteHostId)) setRemoteHostId(hosts[0].hostId);
  }, [hosts, remoteHostId]);
  const hostLabel = (hostId: string) => hosts.find((host) => host.hostId === hostId)?.label ?? hostId;
  const hostOptionLabel = (host: { hostId: string; label?: string; online?: boolean }) =>
    `${host.label ?? host.hostId} · ${
      host.online ? t("projectRemoteHostOnline", "Online") : t("projectRemoteHostOffline", "Offline")
    }`;
  const refreshHosts = async () => {
    if (refreshingHosts || !onRefreshHosts) return;
    setRefreshingHosts(true);
    try {
      await onRefreshHosts();
    } catch {
      // The dialog keeps the last known list; a failure is not worth an alert.
    } finally {
      if (mounted.current) setRefreshingHosts(false);
    }
  };

  const trimmedName = name.trim();
  // Keep in sync with the host's ProjectRegistry name validation (80 code points).
  const nameError = !trimmedName
    ? t("projectNameRequired", "Enter a project name.")
    : [...trimmedName].length > 80
      ? t("projectNameTooLong", "Use 80 characters or fewer.")
      : /\p{Cc}/u.test(name)
        ? t("projectNameInvalid", "Use a name without control characters.")
        : "";
  const busy = phase !== "idle";
  // The registry only accepts a local folder as the primary root: sessions run
  // on this machine, so a project made only of remote folders cannot start.
  const hasLocalPrimary = roots.some((root) => root.id === primaryRootId && !root.hostId);
  const canCreate = !busy && !nameError && roots.length > 0 && hasLocalPrimary && roots.every((root) => !root.error);
  const dirty = () => {
    requestId.current = null;
    setError("");
  };

  const addFolders = async () => {
    if (busyRef.current) return;
    busyRef.current = true;
    setError("");
    setDuplicateCount(0);
    setPhase("selecting");
    let validating = false;
    try {
      const paths = await selectDirectories();
      if (!mounted.current || !paths?.length) return;
      validating = true;
      setPhase("validating");
      const results = await validateRoots(paths);
      if (!mounted.current) return;
      const next = [...roots];
      let skippedCount = 0;
      for (const path of paths) {
        const result = results.find((item) => item.path === path);
        const canonicalPath = result?.canonicalPath;
        if (next.some((root) => root.path === path || (canonicalPath && root.canonicalPath === canonicalPath))) {
          skippedCount += 1;
          continue;
        }
        next.push({
          id: crypto.randomUUID(),
          path,
          canonicalPath,
          error:
            result && !result.error
              ? undefined
              : t("projectRootInvalid", "This folder is unavailable or cannot be read."),
        });
      }
      setDuplicateCount(skippedCount);
      if (next.length === roots.length) return;
      dirty();
      setRoots(next);
      const primary = next.find((root) => root.id === primaryRootId) ?? next.find((root) => !root.hostId) ?? next[0];
      setPrimaryRootId(primary.id);
      if (!nameEdited.current) setName(folderName(primary.path));
    } catch {
      if (mounted.current)
        setError(
          validating
            ? t("projectRootsValidationFailed", "Could not check folders. Try adding them again.")
            : t("projectFoldersSelectionFailed", "Could not open the folder picker. Please try again."),
        );
    } finally {
      busyRef.current = false;
      if (mounted.current) setPhase("idle");
    }
  };

  const choosePrimary = (root: DraftRoot) => {
    if (busyRef.current || root.hostId || root.id === primaryRootId) return;
    dirty();
    setPrimaryRootId(root.id);
    if (!nameEdited.current) setName(folderName(root.path));
  };
  const removeRoot = (id: string) => {
    if (busyRef.current) return;
    dirty();
    setDuplicateCount(0);
    const next = roots.filter((root) => root.id !== id);
    setRoots(next);
    const primary = next.find((root) => root.id === primaryRootId) ?? next.find((root) => !root.hostId) ?? next[0];
    setPrimaryRootId(primary?.id ?? "");
    if (!nameEdited.current) setName(primary ? folderName(primary.path) : "");
  };
  /**
   * Add a folder that lives on a paired host. There is no local validation worth
   * doing — the path does not exist on this machine — so only the shape is
   * checked here; the peer plane validates it when a tool touches the folder.
   */
  const addRemoteRoot = () => {
    if (busyRef.current) return;
    const path = remotePath.trim();
    if (!remoteHostId) return;
    if (!/^([A-Za-z]:[\\/]|\\\\|\/)/.test(path)) {
      setRemoteError(t("projectRemoteInvalidPath", "Use an absolute path on that computer."));
      return;
    }
    const duplicate = roots.some((root) =>
      root.hostId === remoteHostId
        ? root.path.replace(/[\\/]+$/, "").toLowerCase() === path.replace(/[\\/]+$/, "").toLowerCase()
        : false,
    );
    if (duplicate) {
      setRemoteError(t("projectRemoteDuplicate", "That folder is already in this project."));
      return;
    }
    dirty();
    setDuplicateCount(0);
    setRemoteError("");
    const next: DraftRoot[] = [...roots, { id: crypto.randomUUID(), path, hostId: remoteHostId }];
    setRoots(next);
    if (!primaryRootId) {
      const local = next.find((root) => !root.hostId);
      setPrimaryRootId(local?.id ?? "");
      if (local && !nameEdited.current) setName(folderName(local.path));
    }
    setRemotePath("");
  };
  const submit = async () => {
    if (!canCreate || busyRef.current) return;
    busyRef.current = true;
    setPhase("creating");
    setError("");
    requestId.current ??= crypto.randomUUID();
    try {
      await onCreate({
        requestId: requestId.current,
        name: trimmedName,
        roots: roots.map(({ id, path, hostId }) => ({ id, path, ...(hostId ? { hostId } : {}) })),
        primaryRootId,
        shared,
      });
      if (mounted.current) onClose();
    } catch {
      if (mounted.current) setError(t("projectCreateFailed", "Could not create the project. Please try again."));
    } finally {
      busyRef.current = false;
      if (mounted.current) setPhase("idle");
    }
  };
  const close = () => {
    if (!busyRef.current) onClose();
  };
  const nameKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (
      event.key !== "Enter" ||
      event.nativeEvent.isComposing ||
      composing.current ||
      event.nativeEvent.keyCode === 229
    )
      return;
    event.preventDefault();
    if (!event.altKey && !event.ctrlKey && !event.metaKey && !event.shiftKey) void submit();
  };

  return (
    <Dialog
      open
      onClose={close}
      closeOnEscape={!busy}
      width={560}
      ariaLabel={t("createProject", "Create project")}
      className="create-project-dialog"
    >
      <header className="create-project-header">
        <h2>{t("createProject", "Create project")}</h2>
        <Button variant="ghost" size="icon" aria-label={t("close", "Close")} disabled={busy} onClick={close}>
          <X size={16} />
        </Button>
      </header>
      <div className="create-project-body">
        <div className="create-project-field">
          <label htmlFor={nameId}>{t("projectName", "Project name")}</label>
          <Input
            ref={nameInput}
            id={nameId}
            autoFocus
            value={name}
            disabled={busy}
            placeholder={t("projectNamePlaceholder", "For example: Storefront")}
            invalid={Boolean(name && nameError)}
            aria-invalid={Boolean(name && nameError)}
            aria-describedby={name && nameError ? nameErrorId : undefined}
            onChange={(event) => {
              nameEdited.current = true;
              dirty();
              setName(event.target.value);
            }}
            onKeyDown={nameKeyDown}
            onCompositionStart={() => {
              composing.current = true;
            }}
            onCompositionEnd={() => {
              composing.current = false;
            }}
          />
          {name && nameError && (
            <p id={nameErrorId} className="create-project-error" role="alert">
              {nameError}
            </p>
          )}
        </div>
        <section
          className="create-project-field"
          aria-label={t("projectFolders", "Project folders")}
          aria-describedby={hintId}
        >
          <div className="create-project-folders-heading">
            <h3>{t("projectFolders", "Project folders")}</h3>
            <Button variant="default" size="sm" disabled={busy} onClick={addFolders}>
              <Plus size={14} />
              {t("projectFoldersAdd", "Add folders")}
            </Button>
          </div>
          {roots.length === 0 ? (
            <p className="create-project-empty">
              {t("projectFoldersEmpty", "Choose one or more folders to include in this project.")}
            </p>
          ) : (
            <ul className="create-project-roots">
              {roots.map((root) => (
                <li key={root.id} className="create-project-root">
                  <div className="create-project-root-main">
                    {root.hostId ? <Monitor size={16} aria-hidden="true" /> : <Folder size={16} aria-hidden="true" />}
                    <div className="create-project-root-description">
                      <div className="create-project-root-title">
                        <strong>{folderName(root.path)}</strong>
                        {root.id === primaryRootId && (
                          <span className="create-project-primary">{t("projectPrimaryRoot", "Primary folder")}</span>
                        )}
                        {root.hostId && (
                          <span className="create-project-remote-tag">
                            {t("projectRemoteRootTag", "On {host}").replace("{host}", hostLabel(root.hostId))}
                          </span>
                        )}
                      </div>
                      <div className="create-project-path" title={root.path}>
                        {root.path}
                      </div>
                      {root.error && (
                        <p className="create-project-error" role="alert">
                          {root.error}
                        </p>
                      )}
                    </div>
                  </div>
                  <div className="create-project-root-actions">
                    {root.id !== primaryRootId && !root.hostId && (
                      <Button variant="ghost" size="sm" disabled={busy} onClick={() => choosePrimary(root)}>
                        {t("projectSetPrimaryRoot", "Make primary")}
                      </Button>
                    )}
                    <Button
                      variant="ghost"
                      size="icon"
                      aria-label={`${t("projectRemoveRoot", "Remove folder")}: ${root.path}`}
                      disabled={busy}
                      onClick={() => removeRoot(root.id)}
                    >
                      <X size={14} />
                    </Button>
                  </div>
                </li>
              ))}
            </ul>
          )}
          <p id={hintId} className="create-project-hint">
            {!hasLocalPrimary && roots.length > 0
              ? t(
                  "projectRemotePrimaryHint",
                  "Add a folder on this computer: sessions run in the primary folder, which must be local.",
                )
              : t("projectDefaultDirectoryHint", "New sessions run in the primary folder by default.")}
          </p>
          {hosts.length > 0 && (
            <div className="create-project-remote">
              <div className="create-project-remote-heading-row">
                <span className="create-project-remote-heading">
                  {t("projectRemoteAddHeading", "Add a folder on another computer")}
                </span>
                <Button
                  variant="ghost"
                  size="sm"
                  aria-label={t("projectRemoteRefreshHosts", "Refresh computer status")}
                  disabled={busy || refreshingHosts || !onRefreshHosts}
                  onClick={() => void refreshHosts()}
                >
                  <RefreshCw
                    size={13}
                    aria-hidden="true"
                    className={refreshingHosts ? "create-project-refresh-spin" : undefined}
                  />
                  {t("projectRemoteRefresh", "Refresh")}
                </Button>
              </div>
              <div className="create-project-remote-row">
                <Select
                  value={remoteHostId}
                  onChange={(value) => {
                    setRemoteHostId(value);
                    setRemoteError("");
                  }}
                  options={hosts.map((host) => ({ value: host.hostId, label: hostOptionLabel(host) }))}
                  placeholder={t("projectRemoteHost", "Computer")}
                  aria-label={t("projectRemoteHost", "Computer")}
                  disabled={busy}
                  style={{ flex: "0 0 190px" }}
                />
                <Input
                  mono
                  value={remotePath}
                  disabled={busy}
                  placeholder={t("projectRemotePathPlaceholder", "For example: D:\\work\\service")}
                  aria-label={t("projectRemotePath", "Absolute path on that computer")}
                  invalid={Boolean(remoteError)}
                  onChange={(event) => {
                    setRemotePath(event.target.value);
                    setRemoteError("");
                  }}
                  onKeyDown={(event) => {
                    if (event.key === "Enter") {
                      event.preventDefault();
                      addRemoteRoot();
                    }
                  }}
                />
                <Button variant="default" size="md" disabled={busy || !remotePath.trim()} onClick={addRemoteRoot}>
                  {t("projectRemoteAdd", "Add")}
                </Button>
              </div>
              {remoteError && (
                <p id={remoteErrorId} className="create-project-error" role="alert">
                  {remoteError}
                </p>
              )}
            </div>
          )}
        </section>
        {hosts.length > 0 && (
          <div className="create-project-shared">
            <Checkbox
              checked={shared}
              onChange={setShared}
              disabled={busy}
              label={t("projectShareLabel", "Share with linked computers")}
            />
            <p className="create-project-hint">
              {t("projectShareHint", "Linked computers can see this project and use its folders.")}
            </p>
          </div>
        )}
        {duplicateCount > 0 && (
          <p className="create-project-hint" role="status">
            {t("projectRootsDuplicate", "{count} duplicate folder(s) were skipped.").replace(
              "{count}",
              String(duplicateCount),
            )}
          </p>
        )}
        {phase === "selecting" && (
          <p className="create-project-hint" role="status">
            {t("projectSelectingFolders", "Choosing folders…")}
          </p>
        )}
        {phase === "validating" && (
          <p className="create-project-hint" role="status">
            {t("projectValidatingFolders", "Checking folders…")}
          </p>
        )}
        {error && (
          <p className="create-project-error" role="alert">
            {error}
          </p>
        )}
      </div>
      <footer className="create-project-footer">
        <Button variant="default" disabled={busy} onClick={close}>
          {t("cancel", "Cancel")}
        </Button>
        <Button variant="primary" disabled={!canCreate} onClick={submit}>
          {phase === "creating" ? t("projectCreating", "Creating…") : t("createProject", "Create project")}
        </Button>
      </footer>
    </Dialog>
  );
}
