import { useState, useRef, useCallback, useEffect } from "react";
import { useI18n } from "@/i18n";
import { ChevronDown, GitBranch } from "lucide-react";
import type { WorktreeState } from "@/hooks/useSidebarWorkspace";
import { abbreviateHomePath } from "@/lib/display-path";
import { worktreePathsEqual } from "@shared/worktree-path";
import { AnimatedDropdown, PathLabel } from "./WorkspaceDropdown";
import { WorktreeDropdownPanel } from "./WorktreeDropdownPanel";
import { Button } from "@/components/ui/Button";

interface Props {
  selectedCwd: string | null;
  selectedProject: string | null;
  homeDir: string;
  worktreeState: WorktreeState | null;
  worktreeLoadingCwd: string | null;
  setSelectedCwd: (cwd: string | null) => void;
  onCreated: (path: string, branch: string) => void;
  onRefresh: () => void;
  /** Toolbar chip instead of the sidebar's full-width row. */
  compact?: boolean;
}

export function WorktreePicker({
  selectedCwd,
  selectedProject,
  homeDir,
  worktreeState,
  worktreeLoadingCwd,
  setSelectedCwd,
  onCreated,
  onRefresh,
  compact = false,
}: Props) {
  const { t } = useI18n();
  // Worktree switcher state
  const [wtDropdownOpen, setWtDropdownOpen] = useState(false);
  // Clicking the inactive worktree selector reveals why it is inactive
  const [wtGuideHintOpen, setWtGuideHintOpen] = useState(false);
  const wtGuideHintTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(
    () => () => {
      if (wtGuideHintTimerRef.current) clearTimeout(wtGuideHintTimerRef.current);
    },
    [],
  );
  const wtDropdownRef = useRef<HTMLDivElement>(null);

  const closeDropdown = useCallback(() => {
    setWtDropdownOpen(false);
  }, []);

  useEffect(() => {
    const handler = (e: MouseEvent) => {
      if (wtDropdownRef.current && !wtDropdownRef.current.contains(e.target as Node)) {
        setWtDropdownOpen(false);
      }
    };
    document.addEventListener("mousedown", handler);
    return () => document.removeEventListener("mousedown", handler);
  }, []);

  const showWorktreeSwitcher = Boolean(
    worktreeState?.isGit &&
    worktreeState.isTopLevel &&
    selectedCwd &&
    selectedProject &&
    worktreePathsEqual(selectedProject, worktreeState.projectRoot),
  );
  // Folders outside Git get no worktree row at all; a Git subdirectory keeps a
  // hint that worktrees are managed from the repository root.
  const worktreeGuide =
    selectedCwd &&
    worktreeState?.isGit &&
    selectedProject &&
    worktreePathsEqual(selectedProject, worktreeState.projectRoot) &&
    !showWorktreeSwitcher
      ? {
          label: t("worktreeOpenRepoRoot", "Open repo root"),
          title: t("worktreeOpenRepoRootHint", "Open the repository root to manage worktrees."),
        }
      : null;
  const worktreeLoading = Boolean(selectedCwd && worktreePathsEqual(worktreeLoadingCwd, selectedCwd));
  // While re-checking, keep the row only if the project was already known to be Git, so
  // plain folders do not flash a placeholder.
  const inactiveWorktreeSelector =
    worktreeGuide ??
    (worktreeLoading && !showWorktreeSwitcher && worktreeState?.isGit
      ? {
          label: t("worktrees", "Worktrees…"),
          title: t("worktreeChecking", "Checking worktrees for this directory."),
        }
      : null);

  return (
    <>
      {/* Worktree switcher — shown only for git projects at a checkout top
            level (repo subdirs keep their own project identity, so switching
            from them would jump projects). Rendered whenever the selected cwd
            belongs to the loaded project (not just when forCwd matches), so
            switching between worktrees of one project keeps the row mounted
            instead of flickering while data refetches: all worktrees of a
            project share the same list anyway. */}
      {showWorktreeSwitcher &&
        (() => {
          if (!worktreeState) return null;
          const currentWt =
            worktreeState.worktrees.find((w) => worktreePathsEqual(w.path, selectedCwd)) ??
            worktreeState.worktrees.find((w) => w.isMain);
          return (
            <div ref={wtDropdownRef} style={{ position: "relative", marginTop: compact ? 0 : 6 }}>
              <Button
                onClick={() => setWtDropdownOpen((v) => !v)}
                title={
                  currentWt
                    ? t("switchWorktreePath", "Switch worktree: {path}").replace("{path}", currentWt.path)
                    : t("switchWorktree", "Switch worktree")
                }
                style={
                  compact
                    ? {
                        boxSizing: "border-box",
                        display: "flex",
                        alignItems: "center",
                        gap: 6,
                        maxWidth: 180,
                        height: 28,
                        padding: "0 8px",
                        border: "1px solid var(--border)",
                        borderRadius: 6,
                        background: "var(--bg-hover)",
                        fontSize: 11,
                        lineHeight: 1.35,
                        textAlign: "left",
                      }
                    : {
                        width: "100%",
                        height: 29,
                        boxSizing: "border-box",
                        display: "flex",
                        alignItems: "center",
                        gap: 6,
                        padding: "0 10px",
                        borderRadius: 7,
                        fontSize: 11,
                        lineHeight: 1.35,
                        textAlign: "left",
                      }
                }
              >
                <GitBranch
                  size={11}
                  style={{
                    flexShrink: 0,
                    color: currentWt && !currentWt.isMain ? "var(--accent)" : "var(--text-dim)",
                  }}
                />
                <PathLabel
                  text={currentWt ? (currentWt.branch ?? abbreviateHomePath(currentWt.path, homeDir)) : "…"}
                  style={{ flex: 1, minWidth: 0, fontFamily: "var(--font-mono)", color: "var(--text)" }}
                />
                {currentWt?.isMain && !compact && (
                  <span style={{ flexShrink: 0, color: "var(--text-dim)", fontSize: 10 }}>
                    {t("mainBranch", "main")}
                  </span>
                )}
                {worktreeState.worktrees.length > 1 && (
                  <span style={{ flexShrink: 0, color: "var(--text-dim)", fontSize: 10 }}>
                    {worktreeState.worktrees.length}
                  </span>
                )}
                <ChevronDown size={9} strokeWidth={1.8} style={{ flexShrink: 0 }} />
              </Button>

              <AnimatedDropdown
                open={wtDropdownOpen}
                style={{
                  position: "absolute",
                  top: "calc(100% + 4px)",
                  left: compact ? "auto" : 0,
                  right: 0,
                  width: compact ? 260 : undefined,
                  zIndex: 100,
                  background: "var(--bg)",
                  border: "1px solid var(--border)",
                  borderRadius: 8,
                  boxShadow: "0 6px 20px rgba(0,0,0,0.10)",
                  overflow: "hidden",
                }}
              >
                <WorktreeDropdownPanel
                  worktrees={worktreeState.worktrees}
                  selectedCwd={selectedCwd}
                  homeDir={homeDir}
                  projectRoot={worktreeState.projectRoot}
                  onSelectWorktree={(path) => {
                    setSelectedCwd(path);
                    closeDropdown();
                  }}
                  onWorktreeCreated={(path, branch) => {
                    onCreated(path, branch);
                    closeDropdown();
                  }}
                  onWorktreeRemoved={() => {
                    onRefresh();
                  }}
                />
              </AnimatedDropdown>
            </div>
          );
        })()}
      {!compact && inactiveWorktreeSelector && (
        <>
          <Button
            type="button"
            aria-disabled="true"
            tabIndex={-1}
            title={inactiveWorktreeSelector.title}
            onClick={() => {
              // No action is available here; clicking reveals the reason
              setWtGuideHintOpen(true);
              if (wtGuideHintTimerRef.current) clearTimeout(wtGuideHintTimerRef.current);
              wtGuideHintTimerRef.current = setTimeout(() => {
                wtGuideHintTimerRef.current = null;
                setWtGuideHintOpen(false);
              }, 4000);
            }}
            style={{
              width: "100%",
              height: 29,
              boxSizing: "border-box",
              marginTop: 6,
              display: "flex",
              alignItems: "center",
              gap: 6,
              padding: "0 10px",
              border: "1px solid var(--border)",
              borderRadius: 7,
              background: "var(--bg-hover)",
              color: "var(--text-dim)",
              fontSize: 11,
              lineHeight: 1.35,
              whiteSpace: "nowrap",
              textAlign: "left",
              cursor: "default",
              opacity: 0.82,
            }}
          >
            <GitBranch size={11} style={{ flexShrink: 0 }} />
            <span style={{ overflow: "hidden", textOverflow: "ellipsis" }}>{inactiveWorktreeSelector.label}</span>
          </Button>
          {wtGuideHintOpen && (
            <div
              style={{
                marginTop: 4,
                padding: "6px 10px",
                fontSize: 11,
                lineHeight: 1.45,
                color: "var(--text-muted)",
                background: "var(--bg-hover)",
                border: "1px solid var(--border)",
                borderRadius: 7,
              }}
            >
              {inactiveWorktreeSelector.title}
            </div>
          )}
        </>
      )}
    </>
  );
}
