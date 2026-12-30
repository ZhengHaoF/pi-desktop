import { realpathSync } from "fs";
import path from "path";
import { isWindowsAbsolutePath } from "../shared/file-paths.ts";
export { isWindowsAbsolutePath };

export type RealpathResolver = (filePath: string) => string;

const defaultRealpathResolver: RealpathResolver = (filePath) => (realpathSync.native ?? realpathSync)(filePath);

/**
 * Resolve the nearest existing ancestor so a symlink cannot be hidden behind
 * one or more not-yet-created path segments.
 *
 * `resolveRealPath` defaults to the real filesystem resolver and production
 * callers omit it. Tests may substitute a resolver that reports paths as
 * missing so lexical Windows/UNC semantics are exercised without DNS/SMB
 * lookups for fake UNC hosts (see file-access.test.mjs); this only changes
 * how existence is reported, never the path normalization or comparisons.
 */
export function canonicalPath(
  filePath: string,
  useWindowsRules: boolean,
  resolveRealPath: RealpathResolver = defaultRealpathResolver,
): string {
  const resolver = useWindowsRules ? path.win32 : path;
  let current = resolver.resolve(filePath);

  // Cross-platform Windows path tests must stay lexical. On Windows itself,
  // realpath provides the same symlink/junction protection as the POSIX path.
  if (useWindowsRules && process.platform !== "win32") return resolver.normalize(current);

  const missingSegments: string[] = [];
  const realpath = resolveRealPath;

  while (true) {
    try {
      const existing = resolver.normalize(realpath(current));
      return resolver.normalize(resolver.join(existing, ...missingSegments));
    } catch {
      const parent = resolver.dirname(current);
      if (parent === current) return resolver.normalize(resolver.join(current, ...missingSegments));
      missingSegments.unshift(resolver.basename(current));
      current = parent;
    }
  }
}

export function isFilePathAllowed(
  target: string,
  allowedRoots: ReadonlySet<string>,
  resolveRealPath?: RealpathResolver,
): boolean {
  // Resolve the target once per rule set instead of once per root.
  const canonicalTargets = new Map<boolean, string>();
  const canonicalTarget = (useWindowsRules: boolean): string => {
    let resolved = canonicalTargets.get(useWindowsRules);
    if (resolved === undefined) {
      resolved = canonicalPath(target, useWindowsRules, resolveRealPath);
      canonicalTargets.set(useWindowsRules, resolved);
    }
    return resolved;
  };
  for (const root of allowedRoots) {
    const useWindowsRules = isWindowsAbsolutePath(target) || isWindowsAbsolutePath(root);
    const separator = useWindowsRules ? "\\" : path.sep;
    const normalized = canonicalTarget(useWindowsRules);
    const normalizedRoot = canonicalPath(root, useWindowsRules, resolveRealPath);
    const comparable = useWindowsRules ? normalized.toLowerCase() : normalized;
    const comparableRoot = useWindowsRules ? normalizedRoot.toLowerCase() : normalizedRoot;
    const rootWithSeparator = comparableRoot.endsWith(separator) ? comparableRoot : comparableRoot + separator;

    if (comparable === comparableRoot || comparable.startsWith(rootWithSeparator)) return true;
  }

  return false;
}
