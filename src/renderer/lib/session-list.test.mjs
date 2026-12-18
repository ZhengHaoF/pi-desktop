import assert from "node:assert/strict";
import test from "node:test";

import {
  collectProjectSessions,
  filterSessionsForQuery,
  getRecentProjects,
  getSessionDisplayTitle,
  groupSessionsByProject,
  projectMatchesSearchQuery,
  resolveEmptyProjectRoots,
  resolveInitialSessionRestore,
  sessionDateGroup,
} from "./session-list.ts";

function session(id, overrides = {}) {
  return {
    id,
    name: "",
    firstMessage: "",
    cwd: "/workspace/pi-desktop",
    modified: "2026-07-15T12:00:00.000Z",
    messageCount: 1,
    ...overrides,
  };
}

test("groups sessions into calendar-aware recency buckets", () => {
  const localDate = (day, hour) => new Date(2026, 6, day, hour).toISOString();
  const now = new Date(2026, 6, 15, 18);
  assert.equal(sessionDateGroup(localDate(15, 9), now), "today");
  assert.equal(sessionDateGroup(localDate(10, 9), now), "recent");
  assert.equal(sessionDateGroup(localDate(1, 9), now), "older");
  assert.equal(sessionDateGroup("invalid", now), "older");
});

test("searches useful session metadata and retains matching ancestors", () => {
  const parent = session("parent", { name: "Root session" });
  const child = session("child", {
    parentSessionId: "parent",
    firstMessage: "Investigate keyboard navigation",
    worktreeBranch: "codex/accessibility",
  });
  const unrelated = session("other", { firstMessage: "Unrelated task", cwd: "/workspace/other" });

  assert.deepEqual(
    filterSessionsForQuery([parent, child, unrelated], "keyboard").map((item) => item.id),
    ["parent", "child"],
  );
  assert.deepEqual(
    filterSessionsForQuery([parent, child, unrelated], "ACCESSIBILITY").map((item) => item.id),
    ["parent", "child"],
  );
  assert.deepEqual(
    filterSessionsForQuery([parent, child, unrelated], "/workspace/other").map((item) => item.id),
    ["other"],
  );
});

test("searching a project name matches every session in that project", () => {
  const project = {
    id: "project-smt",
    name: "UNIAPP-SMT",
    roots: [{ id: "smt-root", path: "D:/work/UNIAPP-SMT" }],
    primaryRootId: "smt-root",
    createdAt: "2026-07-01T00:00:00.000Z",
    updatedAt: "2026-07-01T00:00:00.000Z",
  };
  const otherProject = {
    id: "project-other",
    name: "pi-desktop",
    roots: [{ id: "other-root", path: "/workspace/pi-desktop" }],
    primaryRootId: "other-root",
    createdAt: "2026-07-01T00:00:00.000Z",
    updatedAt: "2026-07-01T00:00:00.000Z",
  };
  // Neither title nor cwd contains "SMT"; only the project name does. The
  // legacy row has no projectId and joins via its unique-owner root.
  const bound = session("bound", { projectId: "project-smt", cwd: "/elsewhere" });
  const legacy = session("legacy", { cwd: "D:/work/UNIAPP-SMT", projectRoot: "D:/work/UNIAPP-SMT" });
  const unrelated = session("other", { projectId: "project-other" });

  assert.deepEqual(
    filterSessionsForQuery([bound, legacy, unrelated], "smt", undefined, [project, otherProject]).map(
      (item) => item.id,
    ),
    ["bound", "legacy"],
  );
  assert.equal(projectMatchesSearchQuery(project, "smt"), true);
  assert.equal(projectMatchesSearchQuery(otherProject, "smt"), false);
  assert.equal(projectMatchesSearchQuery(project, ""), false);
});

test("builds stable compact titles from names, prompts, and ids", () => {
  assert.equal(getSessionDisplayTitle(session("id", { name: "  Named session  " })), "Named session");
  assert.equal(
    getSessionDisplayTitle(session("id", { firstMessage: "Investigate\n  keyboard   navigation" })),
    "Investigate keyboard navigation",
  );
  assert.equal(getSessionDisplayTitle(session("fallback-id")), "fallback-id");
  assert.equal(
    getSessionDisplayTitle(session("id", { firstMessage: "A long title for truncation" }), 12),
    "A long titl…",
  );
});

test("initial session restore waits for a successful list result", () => {
  assert.deepEqual(resolveInitialSessionRestore([], "missing", true, false, false), { status: "wait" });
  assert.deepEqual(resolveInitialSessionRestore([], "missing", false, true, false), { status: "wait" });
});

test("a successfully loaded empty list completes the not-found restore path", () => {
  assert.deepEqual(resolveInitialSessionRestore([], "missing", false, false, false), { status: "not-found" });
  assert.deepEqual(resolveInitialSessionRestore([], "missing", false, false, true), { status: "none" });
});

test("initial session restore returns the matching session", () => {
  const target = session("target");
  assert.deepEqual(resolveInitialSessionRestore([session("other"), target], "target", false, false, false), {
    status: "restore",
    session: target,
  });
});

test("groups sessions by project with worktrees collapsed, most recent project first", () => {
  const older = session("older", { cwd: "/workspace/alpha", modified: "2026-07-01T08:00:00.000Z" });
  const mainNewest = session("main-newest", {
    cwd: "/workspace/beta",
    modified: "2026-07-14T10:00:00.000Z",
  });
  const worktree = session("worktree", {
    cwd: "/workspace/beta-feature",
    projectRoot: "/workspace/beta",
    worktreeBranch: "feature",
    modified: "2026-07-13T10:00:00.000Z",
  });
  const fallbackRoot = session("fallback", {
    cwd: "/workspace/gamma",
    projectRoot: undefined,
    modified: "2026-07-10T10:00:00.000Z",
  });
  const pathless = session("pathless", { cwd: "", projectRoot: "" });

  const groups = groupSessionsByProject([older, mainNewest, worktree, fallbackRoot, pathless]);

  assert.deepEqual(
    groups.map((group) => group.projectRoot),
    ["/workspace/beta", "/workspace/gamma", "/workspace/alpha"],
  );
  assert.deepEqual(
    groups[0].sessions.map((item) => item.id),
    ["main-newest", "worktree"],
  );
  assert.equal(groups[0].latestModified, "2026-07-14T10:00:00.000Z");
  assert.equal(groups[2].latestModified, "2026-07-01T08:00:00.000Z");
  assert.deepEqual(groupSessionsByProject([]), []);
});

test("groups explicitly bound projects by projectId even when they share a filesystem root", () => {
  const first = session("first", {
    projectId: "project-a",
    projectRoot: "/workspace/shared",
    cwd: "/workspace/shared",
    modified: "2026-07-15T10:00:00.000Z",
  });
  const second = session("second", {
    projectId: "project-b",
    projectRoot: "/workspace/shared",
    cwd: "/workspace/shared",
    modified: "2026-07-15T11:00:00.000Z",
  });
  const anotherA = session("another-a", {
    projectId: "project-a",
    projectRoot: "/workspace/shared",
    cwd: "/workspace/feature",
    modified: "2026-07-15T09:00:00.000Z",
  });

  const groups = groupSessionsByProject([first, second, anotherA]);

  assert.deepEqual(
    groups.map((group) => group.projectId),
    ["project-b", "project-a"],
  );
  assert.deepEqual(
    groups[1].sessions.map((item) => item.id),
    ["first", "another-a"],
  );
});

test("a pending legacy session joins the only known project for its root", () => {
  const root = "D:/work/MXOP-KFT-非加密";
  const project = {
    id: "project-a",
    name: "MXOP-KFT-非加密",
    roots: [{ id: "root", path: root }],
    primaryRootId: "root",
    createdAt: "2026-07-01T00:00:00.000Z",
    updatedAt: "2026-07-01T00:00:00.000Z",
  };
  const bound = session("bound", {
    projectId: project.id,
    projectContext: { cwd: root, roots: project.roots, primaryRootId: project.primaryRootId },
    cwd: root,
    projectRoot: root,
    modified: "2026-07-15T10:00:00.000Z",
  });
  const pending = session("pending", {
    cwd: root,
    projectRoot: root,
    modified: "2026-07-15T09:00:00.000Z",
  });

  const groups = groupSessionsByProject([bound, pending], [project]);

  assert.equal(groups.length, 1);
  assert.equal(groups[0].projectId, project.id);
  assert.deepEqual(
    groups[0].sessions.map((item) => item.id),
    ["bound", "pending"],
  );
});

test("a pending legacy session stays separate when multiple projects share its root", () => {
  const root = "/workspace/shared";
  const project = (id) => ({
    id,
    name: id,
    roots: [{ id: `${id}-root`, path: root }],
    primaryRootId: `${id}-root`,
    createdAt: "2026-07-01T00:00:00.000Z",
    updatedAt: "2026-07-01T00:00:00.000Z",
  });
  const projects = [project("project-a"), project("project-b")];
  const sessions = [
    session("a", { projectId: "project-a", cwd: root, projectRoot: root }),
    session("b", { projectId: "project-b", cwd: root, projectRoot: root }),
    session("pending", { cwd: root, projectRoot: root }),
  ];

  const groups = groupSessionsByProject(sessions, projects);

  assert.equal(groups.length, 3);
  assert.deepEqual(groups.map((group) => group.projectId).sort(), [undefined, "project-a", "project-b"].sort());
});

test("legacy sessions without a projectId retain worktree root grouping", () => {
  const main = session("main", { projectRoot: "/workspace/repo" });
  const worktree = session("worktree", { cwd: "/workspace/repo-feature", projectRoot: "/workspace/repo" });

  const groups = groupSessionsByProject([main, worktree]);

  assert.equal(groups.length, 1);
  assert.equal(groups[0].projectId, undefined);
  assert.deepEqual(
    groups[0].sessions.map((item) => item.id),
    ["main", "worktree"],
  );
});

// Windows spelling drift: sessions resolved through git carry a forward-slash
// projectRoot, while a resolveProject failure (timeout, missing dir) falls back
// to the raw session cwd with backslashes. One project must stay one group.
test(
  "one project stays one group when projectRoot spellings drift on Windows",
  { skip: process.platform !== "win32" },
  () => {
    const gitSpelling = session("git", {
      cwd: "D:/work/carhome",
      projectRoot: "D:/work/carhome",
      modified: "2026-07-14T10:00:00.000Z",
    });
    const fallbackSpelling = session("fallback", {
      cwd: "D:\\work\\carhome",
      projectRoot: "D:\\work\\carhome",
      modified: "2026-07-13T10:00:00.000Z",
    });

    const groups = groupSessionsByProject([gitSpelling, fallbackSpelling]);
    assert.equal(groups.length, 1);
    assert.deepEqual(
      groups[0].sessions.map((item) => item.id),
      ["git", "fallback"],
    );
  },
);

// Same drift, different consumer: the picker dedupes recents by path too.
test(
  "getRecentProjects dedupes projects whose projectRoot spellings drift",
  { skip: process.platform !== "win32" },
  () => {
    const gitSpelling = session("git", {
      cwd: "D:/work/carhome",
      projectRoot: "D:/work/carhome",
      modified: "2026-07-14T10:00:00.000Z",
    });
    const fallbackSpelling = session("fallback", {
      cwd: "D:\\work\\carhome",
      projectRoot: "D:\\work\\carhome",
      modified: "2026-07-13T10:00:00.000Z",
    });
    const other = session("other", { cwd: "/workspace/other", modified: "2026-07-12T10:00:00.000Z" });

    const roots = getRecentProjects([gitSpelling, fallbackSpelling, other]);
    assert.deepEqual(roots, ["D:/work/carhome", "/workspace/other"]);
  },
);

test("collecting a project's sessions spans its worktrees and skips pathless rows", () => {
  const main = session("main", { cwd: "/workspace/alpha", projectRoot: "/workspace/alpha" });
  const worktree = session("worktree", {
    cwd: "/workspace/alpha-feature",
    projectRoot: "/workspace/alpha",
  });
  const other = session("other", { cwd: "/workspace/beta", projectRoot: "/workspace/beta" });
  const pathless = session("pathless", { cwd: "", projectRoot: "" });

  assert.deepEqual(
    collectProjectSessions([main, worktree, other, pathless], "/workspace/alpha").map((item) => item.id),
    ["main", "worktree"],
  );
  // A different stored spelling names the same project.
  assert.deepEqual(
    collectProjectSessions([main, worktree, other], "/workspace/alpha/").map((item) => item.id),
    ["main", "worktree"],
  );
  if (process.platform === "win32") {
    assert.deepEqual(
      collectProjectSessions([main, worktree, other], "/workspace\\alpha").map((item) => item.id),
      ["main", "worktree"],
    );
  }
  assert.deepEqual(collectProjectSessions([other], "/workspace/alpha"), []);
});

test("empty project roots keep the active project and remembered projects listed", () => {
  const sessionRoots = ["/workspace/beta"];

  // The active project leads so a freshly opened one is easy to spot.
  assert.deepEqual(resolveEmptyProjectRoots(sessionRoots, "/workspace/gamma", ["/workspace/delta"]), [
    "/workspace/gamma",
    "/workspace/delta",
  ]);

  // A project that already has sessions is not repeated as an empty group.
  assert.deepEqual(resolveEmptyProjectRoots(sessionRoots, "/workspace/beta", ["/workspace/delta"]), [
    "/workspace/delta",
  ]);
  assert.deepEqual(resolveEmptyProjectRoots(sessionRoots, "/workspace/beta/", ["/workspace/delta"]), [
    "/workspace/delta",
  ]);
  if (process.platform === "win32") {
    assert.deepEqual(resolveEmptyProjectRoots(sessionRoots, "/workspace\\beta", ["/workspace/delta"]), [
      "/workspace/delta",
    ]);
  }

  // Nothing selected and nothing remembered means no empty groups.
  assert.deepEqual(resolveEmptyProjectRoots(sessionRoots, null, []), []);
  assert.deepEqual(resolveEmptyProjectRoots([], null, ["/workspace/delta", "/workspace/delta"]), ["/workspace/delta"]);
});
