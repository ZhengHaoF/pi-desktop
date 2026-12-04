import { useI18n } from "@/i18n";
import { abbreviateHomePath } from "@/lib/display-path";
import { GitBranch } from "lucide-react";
import type { GitBranchStatus } from "@/hooks/useGitBranchStatus";

interface Props {
  /** Git status of the session cwd, or null while loading / not a session. */
  status: GitBranchStatus | null;
  /** The session cwd the status belongs to (path shown in the worktree tooltip). */
  cwd: string | null;
  /** Worktree branch recorded on the session, when the cwd is a linked worktree. */
  worktreeBranch?: string;
  homeDir: string;
}

const GitBranchGlyph = <GitBranch size={13} aria-hidden="true" />;

/**
 * Persistent chat-area indicator answering "which branch / worktree is the
 * agent working in". Shows the session cwd's branch; when the cwd is a linked
 * worktree it adds a worktree badge and a tooltip with the checkout path.
 * Hidden entirely when there is no session or the cwd is not a git repo.
 */
export function ChatBranchIndicator({ status, cwd, worktreeBranch, homeDir }: Props) {
  const { t } = useI18n();
  // Only claim worktree identity when git agrees the cwd belongs to that
  // branch — a stale session label must not survive a cwd switch.
  const isWorktree = Boolean(worktreeBranch && status?.branch && worktreeBranch === status.branch);
  if (!status || !cwd || !status.isGit) return null;
  const tooltip = isWorktree
    ? t("worktreePath", "Worktree: {path}").replace("{path}", abbreviateHomePath(cwd, homeDir))
    : cwd;
  const dirtyCount = status.staged + status.modified + status.untracked + status.conflicted;
  return (
    <div className="chat-branch-indicator" data-worktree={isWorktree || undefined} title={tooltip}>
      {GitBranchGlyph}
      <span className="chat-branch-name">{status.branch ?? t("detachedHead", "detached")}</span>
      {isWorktree && <span className="chat-branch-worktree">{t("worktreeBadge", "worktree")}</span>}
      {!status.clean && dirtyCount > 0 && (
        <span
          className="chat-branch-dirty"
          data-conflicted={status.conflicted > 0 || undefined}
          aria-label={t("gitDirtyAria", "{count} uncommitted changes").replace("{count}", String(dirtyCount))}
          title={t("gitDirtyAria", "{count} uncommitted changes").replace("{count}", String(dirtyCount))}
        />
      )}
    </div>
  );
}
