import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

const SOURCE_EXTENSIONS = new Set([".ts", ".tsx", ".mts", ".mjs", ".js", ".cjs", ".css", ".json"]);
const RESOLVE_EXTENSIONS = ["", ".ts", ".tsx", ".mjs", ".js", ".mts", ".json", ".css"];
const INDEX_FILES = ["/index.ts", "/index.tsx", "/index.mjs", "/index.js"];

const FULL_SUITE_PREFIXES = ["src/contract/", "src/shared/", "src/preload/"];
const FULL_SUITE_FILES = new Set([
  "package.json",
  "pnpm-lock.yaml",
  "pnpm-workspace.yaml",
  "tsconfig.json",
  "tsconfig.renderer.json",
  "scripts/test.mjs",
  "scripts/test-runner.mjs",
  "scripts/changed-tests.mjs",
  "scripts/test-bundle.mjs",
]);

// Files whose drift is caught by the fast E2E index checker; mapping them to
// its node:test keeps test:changed free of any Electron scenario execution.
const E2E_INDEX_FILES = new Set([
  "src/smoke/scenario-registry.ts",
  "scripts/README.md",
  "scripts/check-e2e-index.mjs",
  "scripts/smoke-scenarios.mjs",
  "scripts/smoke-electron.mjs",
]);
const E2E_INDEX_TEST = "scripts/check-e2e-index.test.mjs";
const E2E_LAUNCHER_TEST = "scripts/smoke-electron.test.mjs";
const E2E_LAUNCHER_FILES = new Set([
  "src/smoke/scenario-registry.ts",
  "scripts/smoke-scenarios.mjs",
  "scripts/smoke-electron.mjs",
]);

const CODE_SPECIFIER_RE =
  /\b(?:import|export)\b[^;]*?\bfrom\s*["'](\.[^"']+|@\/[^"']+)["']|\bimport\s*(?:\(\s*)?["'](\.[^"']+|@\/[^"']+)["']/g;

export function normalizeRepoPath(filePath) {
  return String(filePath).trim().replace(/\\/g, "/").replace(/^\.\//, "");
}

function isSourceOrTestRoot(repoPath) {
  return repoPath.startsWith("src/") || repoPath.startsWith("scripts/");
}

function isTestFile(repoPath) {
  return isSourceOrTestRoot(repoPath) && repoPath.endsWith(".test.mjs");
}

function isScannableFile(repoPath) {
  return isSourceOrTestRoot(repoPath) && SOURCE_EXTENSIONS.has(path.posix.extname(repoPath));
}

function isFullSuiteTrigger(repoPath) {
  if (FULL_SUITE_FILES.has(repoPath)) return true;
  return FULL_SUITE_PREFIXES.some((prefix) => repoPath.startsWith(prefix));
}

function walkFiles(rootDir, relativeDir, fileSystem, results) {
  const fullDir = path.join(rootDir, relativeDir);
  if (!fileSystem.existsSync(fullDir)) return;
  for (const entry of fileSystem.readdirSync(fullDir, { withFileTypes: true })) {
    const relPath = normalizeRepoPath(path.posix.join(relativeDir, entry.name));
    if (entry.isDirectory()) {
      walkFiles(rootDir, relPath, fileSystem, results);
    } else if (entry.isFile() && isScannableFile(relPath)) {
      results.push(relPath);
    }
  }
}

export function extractSpecifiers(source) {
  const specifiers = [];
  CODE_SPECIFIER_RE.lastIndex = 0;
  let match;
  while ((match = CODE_SPECIFIER_RE.exec(source)) !== null) {
    const spec = match[1] ?? match[2];
    if (spec) specifiers.push(spec);
  }
  return specifiers;
}

function resolveModuleSpecifier(fromFile, specifier, knownFiles) {
  const basePath = specifier.startsWith("@/")
    ? normalizeRepoPath(path.posix.join("src/renderer", specifier.slice(2)))
    : normalizeRepoPath(path.posix.join(path.posix.dirname(fromFile), specifier));

  for (const ext of RESOLVE_EXTENSIONS) {
    const candidate = `${basePath}${ext}`;
    if (knownFiles.has(candidate)) return candidate;
  }
  for (const suffix of INDEX_FILES) {
    const candidate = `${basePath}${suffix}`;
    if (knownFiles.has(candidate)) return candidate;
  }
  return null;
}

function normalizeStem(filename) {
  return filename
    .replace(/\.(test\.mjs|tsx|ts|mjs|js|mts|cjs)$/i, "")
    .replace(/[-_]/g, "")
    .toLowerCase();
}

function buildReverseImportGraph(root, allFiles, fileSystem) {
  const knownFiles = new Set(allFiles);
  const reverseDeps = new Map();

  for (const file of allFiles) {
    let source;
    try {
      source = fileSystem.readFileSync(path.join(root, file), "utf8");
    } catch {
      continue;
    }
    for (const specifier of extractSpecifiers(source)) {
      const target = resolveModuleSpecifier(file, specifier, knownFiles);
      if (!target || target === file) continue;
      let importers = reverseDeps.get(target);
      if (!importers) {
        importers = new Set();
        reverseDeps.set(target, importers);
      }
      importers.add(file);
    }
  }
  return reverseDeps;
}

export function getChangedFiles(root, options = {}) {
  const execGit =
    options.execGit ??
    ((args) =>
      execFileSync("git", ["-c", "core.quotepath=false", ...args], {
        cwd: root,
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
      }));

  const changed = new Set();
  const baseRef = options.baseRef;
  if (baseRef) {
    const committed = execGit(["diff", "--name-only", "--diff-filter=ACMRTD", `${baseRef}...HEAD`]);
    for (const line of committed.split(/\r?\n/)) {
      const normalized = normalizeRepoPath(line);
      if (normalized) changed.add(normalized);
    }
  }

  const workingTree = execGit(["diff", "--name-only", "--diff-filter=ACMRTD", "HEAD"]);
  for (const line of workingTree.split(/\r?\n/)) {
    const normalized = normalizeRepoPath(line);
    if (normalized) changed.add(normalized);
  }

  const untracked = execGit(["ls-files", "--others", "--exclude-standard"]);
  for (const line of untracked.split(/\r?\n/)) {
    const normalized = normalizeRepoPath(line);
    if (normalized) changed.add(normalized);
  }

  return [...changed].sort();
}

export function selectChangedTestPlan(root, changedFiles, options = {}) {
  const fileSystem = options.fileSystem ?? fs;
  const normalizedChanges = [...new Set(changedFiles.map(normalizeRepoPath).filter(Boolean))].sort();

  if (normalizedChanges.length === 0) {
    return { mode: "none", reason: "no_changes", testFiles: [], unmatchedCodeFiles: [], changedFiles: [] };
  }

  const fullTrigger = normalizedChanges.find(isFullSuiteTrigger);
  if (fullTrigger) {
    return {
      mode: "full",
      reason: `shared boundary changed (${fullTrigger})`,
      testFiles: ["src/**/*.test.mjs", "scripts/**/*.test.mjs"],
      unmatchedCodeFiles: [],
      changedFiles: normalizedChanges,
    };
  }

  const allFiles = [];
  walkFiles(root, "src", fileSystem, allFiles);
  walkFiles(root, "scripts", fileSystem, allFiles);
  allFiles.sort();

  const allTestFiles = allFiles.filter(isTestFile);
  const selectedTests = new Set();
  for (const changedFile of normalizedChanges) {
    if (E2E_INDEX_FILES.has(changedFile) && allTestFiles.includes(E2E_INDEX_TEST)) {
      selectedTests.add(E2E_INDEX_TEST);
    }
    if (E2E_LAUNCHER_FILES.has(changedFile) && allTestFiles.includes(E2E_LAUNCHER_TEST)) {
      selectedTests.add(E2E_LAUNCHER_TEST);
    }
  }

  const relevantCodeFiles = normalizedChanges.filter((file) => isScannableFile(file));
  if (relevantCodeFiles.length === 0) {
    return selectedTests.size > 0
      ? {
          mode: "targeted",
          reason: "matched_changed_files",
          testFiles: [...selectedTests].sort(),
          unmatchedCodeFiles: [],
          changedFiles: normalizedChanges,
        }
      : {
          mode: "skip",
          reason: "no_code_or_test_changes",
          testFiles: [],
          unmatchedCodeFiles: [],
          changedFiles: normalizedChanges,
        };
  }

  const reverseDeps = buildReverseImportGraph(root, allFiles, fileSystem);
  const unmatchedCodeFiles = [];

  for (const changedFile of relevantCodeFiles) {
    if (isTestFile(changedFile)) {
      if (allTestFiles.includes(changedFile)) selectedTests.add(changedFile);
      continue;
    }

    const hitTestsForFile = new Set();
    const queue = [changedFile];
    const visited = new Set(queue);
    while (queue.length > 0) {
      const current = queue.shift();
      const importers = reverseDeps.get(current);
      if (!importers) continue;
      for (const importer of importers) {
        if (isTestFile(importer)) hitTestsForFile.add(importer);
        if (!visited.has(importer)) {
          visited.add(importer);
          queue.push(importer);
        }
      }
    }

    if (hitTestsForFile.size === 0) {
      const dir = path.posix.dirname(changedFile);
      const stem = normalizeStem(path.posix.basename(changedFile));
      for (const candidate of allTestFiles) {
        if (path.posix.dirname(candidate) === dir && normalizeStem(path.posix.basename(candidate)) === stem) {
          hitTestsForFile.add(candidate);
        }
      }
    }

    if (hitTestsForFile.size === 0 && dirDepth(path.posix.dirname(changedFile)) >= 3) {
      const dir = path.posix.dirname(changedFile);
      for (const candidate of allTestFiles) {
        if (path.posix.dirname(candidate) === dir) {
          hitTestsForFile.add(candidate);
        }
      }
    }

    if (hitTestsForFile.size === 0 && !(E2E_INDEX_FILES.has(changedFile) && selectedTests.has(E2E_INDEX_TEST))) {
      unmatchedCodeFiles.push(changedFile);
    } else {
      for (const testFile of hitTestsForFile) selectedTests.add(testFile);
    }
  }

  return {
    mode: selectedTests.size > 0 ? "targeted" : "skip",
    reason: selectedTests.size > 0 ? "matched_changed_files" : "no_matching_unit_tests",
    testFiles: [...selectedTests].sort(),
    unmatchedCodeFiles: unmatchedCodeFiles.sort(),
    changedFiles: normalizedChanges,
  };
}

function dirDepth(dir) {
  if (!dir || dir === ".") return 0;
  return dir.split("/").filter(Boolean).length;
}
