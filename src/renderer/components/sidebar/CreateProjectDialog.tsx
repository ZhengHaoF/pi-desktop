import { useEffect, useId, useRef, useState, type KeyboardEvent } from "react";
import { Folder, Monitor, Plus, RefreshCw, X } from "lucide-react";
import {
  projectIsShared,
  type CreateProjectRequest,
  type DesktopProject,
  type ProjectRootRole,
  type ProjectRootValidation,
  type UpdateProjectRequest,
} from "../../../contract/project-types";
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
  editingProject?: DesktopProject | null;
  onClose: () => void;
  onCreate: (request: CreateProjectRequest) => Promise<void>;
  onUpdate?: (request: UpdateProjectRequest) => Promise<void>;
  selectDirectories: () => Promise<string[] | null>;
  validateRoots: (paths: string[]) => Promise<ProjectRootValidation[]>;
  /** Paired hosts; empty means every folder is local (the pre-M3 dialog). */
  hosts?: Array<{ hostId: string; label?: string; online?: boolean }>;
  /** Re-read the host list (pairing state or reachability can change mid-session). */
  onRefreshHosts?: () => Promise<void>;
  /** Folders already authorized on a paired host (never a disk scan). */
  loadRemoteRoots?: (hostId: string) => Promise<Array<{ path: string; label?: string }>>;
}

/** `hostId` absent = a folder on this machine; set = a folder on a paired host. */
type DraftRoot = {
  id: string;
  path: string;
  canonicalPath?: string;
  error?: string;
  hostId?: string;
  label?: string;
  role?: ProjectRootRole;
};

function folderName(path: string) {
  return path.split(/[\\/]/).filter(Boolean).at(-1) ?? path;
}

/** A fresh draft is mounted on each opening; native pickers are injected by the host. */
export function CreateProjectDialog({ open, ...props }: CreateProjectDialogProps) {
  return open ? <ProjectDraft {...props} /> : null;
}

function ProjectDraft({
  initialPath,
  editingProject,
  onClose,
  onCreate,
  onUpdate,
  selectDirectories,
  validateRoots,
  hosts = [],
  onRefreshHosts,
  loadRemoteRoots,
}: Omit<CreateProjectDialogProps, "open">) {
  const { t } = useI18n();
  const isEditing = Boolean(editingProject);
  const existingRemoteRootIds = new Set(
    (editingProject?.roots ?? []).filter((root) => root.hostId !== undefined).map((root) => root.id),
  );
  const hadInitialLocalRoots = Boolean(editingProject?.roots.some((root) => root.hostId === undefined));
  const wasOriginallyRemoteOnly = Boolean(
    editingProject &&
    editingProject.roots.length > 0 &&
    editingProject.roots.every((root) => root.hostId !== undefined),
  );
  const nameId = useId();
  const hintId = useId();
  const nameErrorId = useId();
  const remoteErrorId = useId();
  const [name, setName] = useState(() => editingProject?.name ?? (initialPath ? folderName(initialPath) : ""));
  const [roots, setRoots] = useState<DraftRoot[]>(() =>
    editingProject
      ? editingProject.roots.map((root) => ({
          ...root,
          ...(root.hostId === undefined ? { canonicalPath: root.path } : {}),
        }))
      : initialPath
        ? [{ id: "initial-root", path: initialPath, label: folderName(initialPath) }]
        : [],
  );
  const [primaryRootId, setPrimaryRootId] = useState(
    editingProject?.primaryRootId ?? (initialPath ? "initial-root" : ""),
  );
  const [remoteHostId, setRemoteHostId] = useState("");
  const [remotePath, setRemotePath] = useState("");
  const [remoteRoots, setRemoteRoots] = useState<Array<{ path: string; label?: string }>>([]);
  const [remoteRootsLoading, setRemoteRootsLoading] = useState(false);
  const [remoteRootsError, setRemoteRootsError] = useState("");
  const [remoteError, setRemoteError] = useState("");
  const [rootsEpoch, setRootsEpoch] = useState(0);
  const [phase, setPhase] = useState<"idle" | "selecting" | "validating" | "creating">("idle");
  const [refreshingHosts, setRefreshingHosts] = useState(false);
  const [shared, setShared] = useState(() => (editingProject ? projectIsShared(editingProject) : false));
  const [error, setError] = useState("");
  const [duplicateCount, setDuplicateCount] = useState(0);
  const nameInput = useRef<HTMLInputElement>(null);
  const nameEdited = useRef(isEditing);
  const composing = useRef(false);
  const busyRef = useRef(false);
  const mounted = useRef(true);
  const requestId = useRef<string | null>(null);
  const remoteLoadFailedMessage = t(
    "projectRemoteRootsFailed",
    "Could not load folders from that computer. Make sure it is online and shares a project folder.",
  );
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
  // Remote folders are selected from the host's already-authorized roots; the
  // dialog never asks for an arbitrary path that the other side may not expose.
  useEffect(() => {
    if (!remoteHostId || !loadRemoteRoots) {
      setRemoteRoots([]);
      setRemoteRootsError("");
      setRemoteRootsLoading(false);
      setRemotePath("");
      return;
    }
    let cancelled = false;
    setRemoteRoots([]);
    setRemotePath("");
    setRemoteRootsError("");
    setRemoteRootsLoading(true);
    void loadRemoteRoots(remoteHostId)
      .then((roots) => {
        if (cancelled) return;
        setRemoteRoots(roots);
        setRemotePath(roots[0]?.path ?? "");
      })
      .catch(() => {
        if (cancelled) return;
        setRemoteRootsError(remoteLoadFailedMessage);
      })
      .finally(() => {
        if (!cancelled) setRemoteRootsLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [remoteHostId, loadRemoteRoots, remoteLoadFailedMessage, rootsEpoch]);
  const hostLabel = (hostId: string) => hosts.find((host) => host.hostId === hostId)?.label ?? hostId;
  const hostOptionLabel = (host: { hostId: string; label?: string; online?: boolean }) =>
    `${host.label ?? host.hostId} · ${
      host.online ? t("projectRemoteHostOnline", "Online") : t("projectRemoteHostOffline", "Offline")
    }`;
  const roleOptions = [
    { value: "", label: t("projectRoleNone", "No role") },
    { value: "frontend", label: t("projectRoleFrontend", "Frontend") },
    { value: "backend", label: t("projectRoleBackend", "Backend") },
    { value: "shared", label: t("projectRoleShared", "Shared") },
    { value: "other", label: t("projectRoleOther", "Other") },
  ];
  const refreshHosts = async () => {
    if (refreshingHosts || !onRefreshHosts) return;
    setRefreshingHosts(true);
    try {
      await onRefreshHosts();
    } catch {
      // The dialog keeps the last known list; a failure is not worth an alert.
    } finally {
      if (mounted.current) {
        setRefreshingHosts(false);
        setRootsEpoch((value) => value + 1);
      }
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
  // Every member host runs sessions locally; when a project has local folders,
  // one of them must act as this computer's primary. Pure-remote drafts are
  // allowed and route file/shell tools to the remote host.
  const localRootsList = roots.filter((root) => !root.hostId);
  const hasLocalPrimary = roots.some((root) => root.id === primaryRootId && !root.hostId);
  const isMultiMachine = roots.some((root) => root.hostId !== undefined);
  const effectiveShared = isMultiMachine || shared;
  const requiresLocalPrimary = localRootsList.length > 0;
  const canCreate =
    !busy &&
    !nameError &&
    roots.length > 0 &&
    (!requiresLocalPrimary || hasLocalPrimary) &&
    roots.every((root) => !root.error);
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
          label: folderName(path),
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
      const localPrimary = next.find((root) => root.id === primaryRootId && !root.hostId);
      const primary = localPrimary ?? next.find((root) => !root.hostId) ?? next[0];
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
    if (busyRef.current || (root.hostId && localRootsList.length > 0) || root.id === primaryRootId) return;
    dirty();
    setPrimaryRootId(root.id);
    if (!nameEdited.current) setName(folderName(root.path));
  };
  const removeRoot = (id: string) => {
    if (busyRef.current || existingRemoteRootIds.has(id)) return;
    const target = roots.find((root) => root.id === id);
    if (isEditing && hadInitialLocalRoots && !target?.hostId && localRootsList.length <= 1) return;
    dirty();
    setDuplicateCount(0);
    const next = roots.filter((root) => root.id !== id);
    setRoots(next);
    const nextLocal =
      next.find((root) => root.id === primaryRootId && !root.hostId) ?? next.find((root) => !root.hostId);
    const fallbackPrimary =
      nextLocal ??
      (isEditing ? (editingProject?.roots.find((root) => next.some((n) => n.id === root.id)) ?? next[0]) : next[0]);
    setPrimaryRootId(fallbackPrimary?.id ?? "");
    if (!nameEdited.current) setName(fallbackPrimary ? folderName(fallbackPrimary.path) : "");
  };
  const updateRootRole = (id: string, role: string) => {
    if (busyRef.current) return;
    dirty();
    setRoots((current) =>
      current.map((root) => (root.id === id ? { ...root, role: role ? (role as ProjectRootRole) : undefined } : root)),
    );
  };
  /**
   * Add a folder that lives on a paired host. Its path comes from the host's
   * already-authorized list, so there is no local validation worth doing; the
   * peer plane validates it again when a tool actually touches the folder.
   */
  const addRemoteRoot = () => {
    if (busyRef.current) return;
    const path = remotePath.trim();
    if (!remoteHostId) return;
    if (!path) {
      setRemoteError(
        t("projectRemoteChooseFolder", "Choose a folder that computer already shares, or share one there first."),
      );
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
    const label = remoteRoots.find((root) => root.path === path)?.label ?? folderName(path);
    const next: DraftRoot[] = [...roots, { id: crypto.randomUUID(), path, label, hostId: remoteHostId }];
    setRoots(next);
    if (!primaryRootId) {
      const local = next.find((root) => !root.hostId);
      const primary = local ?? next[0];
      setPrimaryRootId(primary?.id ?? "");
      if (primary && !nameEdited.current) setName(folderName(primary.path));
    }
    setRemotePath(remoteRoots[0]?.path ?? "");
  };
  const submit = async () => {
    if (!canCreate || busyRef.current) return;
    busyRef.current = true;
    setPhase("creating");
    setError("");
    requestId.current ??= crypto.randomUUID();
    try {
      if (editingProject && onUpdate) {
        const localPayload = localRootsList.map(({ id, path, label, role }) => ({
          id,
          path,
          ...(label ? { label } : {}),
          ...(role ? { role } : {}),
        }));
        const addedRemotePayload = roots
          .filter((root) => root.hostId !== undefined && !existingRemoteRootIds.has(root.id))
          .map(({ id, path, hostId, label, role }) => ({
            id,
            path,
            ...(hostId ? { hostId } : {}),
            ...(label ? { label } : {}),
            ...(role ? { role } : {}),
          }));
        await onUpdate({
          projectId: editingProject.id,
          name: trimmedName,
          ...(hadInitialLocalRoots || localPayload.length > 0
            ? { localRoots: localPayload, localPrimaryRootId: primaryRootId }
            : {}),
          ...(addedRemotePayload.length > 0 ? { addedRemoteRoots: addedRemotePayload } : {}),
          ...(!isMultiMachine && !wasOriginallyRemoteOnly ? { shared: effectiveShared } : {}),
        });
      } else {
        await onCreate({
          requestId: requestId.current,
          name: trimmedName,
          roots: roots.map(({ id, path, hostId, label, role }) => ({
            id,
            path,
            ...(hostId ? { hostId } : {}),
            ...(label ? { label } : {}),
            ...(role ? { role } : {}),
          })),
          primaryRootId,
          shared: effectiveShared,
        });
      }
      if (mounted.current) onClose();
    } catch {
      if (mounted.current)
        setError(
          isEditing
            ? t("projectUpdateFailed", "Could not save project changes. Please try again.")
            : t("projectCreateFailed", "Could not create the project. Please try again."),
        );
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
      ariaLabel={isEditing ? t("editProject", "Edit project") : t("createProject", "Create project")}
      className="create-project-dialog"
    >
      <header className="create-project-header">
        <h2>{isEditing ? t("editProject", "Edit project") : t("createProject", "Create project")}</h2>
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
              {roots.map((root) => {
                const isLockedRemote = existingRemoteRootIds.has(root.id);
                const isLastRequiredLocal =
                  isEditing && hadInitialLocalRoots && !root.hostId && localRootsList.length <= 1;
                return (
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
                        {isLockedRemote && (
                          <p className="create-project-hint">
                            {t("projectRemoteEditOnHostHint", "Edit this folder on that computer.")}
                          </p>
                        )}
                        {root.error && (
                          <p className="create-project-error" role="alert">
                            {root.error}
                          </p>
                        )}
                      </div>
                    </div>
                    <div className="create-project-root-actions">
                      <Select
                        size="sm"
                        value={root.role ?? ""}
                        onChange={(value) => updateRootRole(root.id, value)}
                        options={roleOptions}
                        aria-label={t("projectRootRole", "Folder role")}
                        disabled={busy || isLockedRemote}
                        style={{ flex: "0 0 104px" }}
                      />
                      {root.id !== primaryRootId && (!root.hostId || localRootsList.length === 0) && (
                        <Button variant="ghost" size="sm" disabled={busy} onClick={() => choosePrimary(root)}>
                          {t("projectSetPrimaryRoot", "Make primary")}
                        </Button>
                      )}
                      {!isLockedRemote && (
                        <Button
                          variant="ghost"
                          size="icon"
                          aria-label={`${t("projectRemoveRoot", "Remove folder")}: ${root.path}`}
                          disabled={busy || isLastRequiredLocal}
                          title={
                            isLastRequiredLocal
                              ? t("projectKeepLocalRootHint", "Keep at least one folder on this computer.")
                              : undefined
                          }
                          onClick={() => removeRoot(root.id)}
                        >
                          <X size={14} />
                        </Button>
                      )}
                    </div>
                  </li>
                );
              })}
            </ul>
          )}
          <p id={hintId} className="create-project-hint">
            {localRootsList.length === 0 && roots.length > 0 && !isEditing
              ? t(
                  "projectRemoteOnlyCreateHint",
                  "Remote-only project: sessions run on this computer, while file and shell tools route to the remote computer.",
                )
              : requiresLocalPrimary && !hasLocalPrimary && roots.length > 0
                ? t(
                    "projectRemotePrimaryHint",
                    "Add a folder on this computer: sessions run in the primary folder, which must be local.",
                  )
                : localRootsList.length === 0 && isEditing
                  ? t(
                      "projectRemoteOnlyEditHint",
                      "This is a remote-only project. You can rename it or add a local folder.",
                    )
                  : t("projectDefaultDirectoryHint", "New sessions run in the primary folder by default.")}
          </p>
          {hosts.length > 0 && !wasOriginallyRemoteOnly && (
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
                <Select
                  value={remotePath}
                  onChange={(value) => {
                    setRemotePath(value);
                    setRemoteError("");
                  }}
                  options={remoteRoots.map((root) => ({
                    value: root.path,
                    label: `${root.label ?? folderName(root.path)} · ${root.path}`,
                  }))}
                  placeholder={
                    remoteRootsLoading
                      ? t("projectRemoteRootsLoading", "Loading folders…")
                      : t("projectRemoteFolder", "Choose a folder")
                  }
                  aria-label={t("projectRemoteFolder", "Choose a folder")}
                  disabled={busy || remoteRootsLoading || remoteRoots.length === 0}
                  style={{ flex: "1 1 auto", minWidth: 0 }}
                />
                <Button
                  variant="default"
                  size="md"
                  disabled={busy || remoteRootsLoading || !remotePath.trim()}
                  onClick={addRemoteRoot}
                >
                  {t("projectRemoteAdd", "Add")}
                </Button>
              </div>
              {!remoteRootsLoading && !remoteRootsError && remoteRoots.length === 0 && (
                <p className="create-project-hint">
                  {t(
                    "projectRemoteRootsEmpty",
                    "That computer has no folders authorized for projects yet. Share one there first.",
                  )}
                </p>
              )}
              {remoteRootsLoading && (
                <p className="create-project-hint" role="status">
                  {t("projectRemoteRootsLoading", "Loading folders…")}
                </p>
              )}
              {remoteRootsError && (
                <p className="create-project-error" role="alert">
                  {remoteRootsError}
                </p>
              )}
              {remoteError && (
                <p id={remoteErrorId} className="create-project-error" role="alert">
                  {remoteError}
                </p>
              )}
            </div>
          )}
        </section>
        {(hosts.length > 0 || (isEditing && (isMultiMachine || shared))) && (
          <div className="create-project-shared">
            <Checkbox
              checked={effectiveShared}
              onChange={setShared}
              disabled={busy || isMultiMachine || (isEditing && wasOriginallyRemoteOnly && localRootsList.length === 0)}
              label={
                isMultiMachine
                  ? t("projectMultiMachineLabel", "Multi-machine project")
                  : t("projectShareLabel", "Share with linked computers")
              }
            />
            <p className="create-project-hint">
              {isMultiMachine
                ? t(
                    "projectMultiMachineHint",
                    "A project with folders on more than one computer is shared with those computers automatically.",
                  )
                : t("projectShareHint", "Linked computers can see this project and use its folders.")}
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
          {phase === "creating"
            ? isEditing
              ? t("projectSaving", "Saving…")
              : t("projectCreating", "Creating…")
            : isEditing
              ? t("save", "Save")
              : t("createProject", "Create project")}
        </Button>
      </footer>
    </Dialog>
  );
}
