import { readFileSync } from "node:fs";
import path from "node:path";
import { parse } from "yaml";

export function parsePnpmLockfile(source) {
  const lockfile = parse(source);
  if (!lockfile || typeof lockfile !== "object" || Array.isArray(lockfile)) {
    throw new Error("pnpm-lock.yaml must parse to an object");
  }
  if (!String(lockfile.lockfileVersion ?? "").startsWith("9.")) {
    throw new Error(`pnpm-lock.yaml must be lockfileVersion 9.x, received ${String(lockfile.lockfileVersion)}`);
  }
  return lockfile;
}

export function readPnpmLockfile(root) {
  return parsePnpmLockfile(readFileSync(path.join(root, "pnpm-lock.yaml"), "utf8"));
}

/**
 * Splits a pnpm v9 snapshot key (e.g. "@scope/pkg@1.2.3(peer@4.5.6)") or package key
 * (e.g. "@scope/pkg@1.2.3") into package name, version, and package key.
 */
export function parsePnpmSnapshotKey(snapshotKey) {
  if (typeof snapshotKey !== "string" || snapshotKey.length === 0) {
    throw new Error(`Invalid pnpm snapshot key: ${String(snapshotKey)}`);
  }
  const parenIndex = snapshotKey.indexOf("(");
  const packageKey = parenIndex >= 0 ? snapshotKey.slice(0, parenIndex) : snapshotKey;
  const atIndex = packageKey.lastIndexOf("@");
  if (atIndex <= 0 || atIndex === packageKey.length - 1) {
    throw new Error(`Invalid pnpm package key: ${snapshotKey}`);
  }
  const name = packageKey.slice(0, atIndex);
  const version = packageKey.slice(atIndex + 1);
  return { name, version, packageKey };
}

/** Strips peer-dependency resolution suffixes from an importer/snapshot version field. */
export function stripPnpmPeerSuffix(versionField) {
  if (typeof versionField !== "string") return undefined;
  const parenIndex = versionField.indexOf("(");
  return parenIndex >= 0 ? versionField.slice(0, parenIndex) : versionField;
}

export function pnpmSnapshotKey(name, versionField) {
  return `${name}@${versionField}`;
}

export function getPnpmRootDependencies(lockfile, section = "dependencies") {
  const entries = lockfile?.importers?.["."]?.[section] ?? {};
  const result = {};
  for (const [name, entry] of Object.entries(entries)) {
    const version = typeof entry === "string" ? entry : entry?.version;
    result[name] = stripPnpmPeerSuffix(version);
  }
  return result;
}

export function getPnpmLockedEntries(lockfile, name) {
  const prefix = `${name}@`;
  const entries = [];
  for (const [packageKey, metadata] of Object.entries(lockfile?.packages ?? {})) {
    if (!packageKey.startsWith(prefix)) continue;
    const parsed = parsePnpmSnapshotKey(packageKey);
    if (parsed.name === name) entries.push({ packageKey, version: parsed.version, metadata });
  }
  return entries;
}

export function hasPnpmLockedVersion(lockfile, name, version) {
  return Object.hasOwn(lockfile?.packages ?? {}, `${name}@${version}`);
}

export function allowedForTarget(rules, value) {
  if (!Array.isArray(rules) || rules.length === 0) return true;
  const positive = rules.filter((entry) => !entry.startsWith("!"));
  if (rules.includes(`!${value}`)) return false;
  return positive.length === 0 || positive.includes(value);
}

/**
 * Walks the production dependency graph starting at importers["."].dependencies.
 * Returns { rootSnapshotKeys, nodes } where nodes maps snapshotKey -> metadata.
 */
export function collectPnpmProductionGraph(lockfile, target) {
  const importerDeps = lockfile?.importers?.["."]?.dependencies ?? {};
  const packages = lockfile?.packages ?? {};
  const snapshots = lockfile?.snapshots ?? {};
  const nodes = new Map();
  const visiting = new Set();

  function resolveSnapshot(name, versionField, optional) {
    const key = pnpmSnapshotKey(name, versionField);
    const { version, packageKey } = parsePnpmSnapshotKey(key);
    const pkg = packages[packageKey];
    const snapshot = snapshots[key];
    if (!pkg || !snapshot) {
      if (optional) return null;
      throw new Error(`pnpm-lock.yaml is missing package/snapshot entry for ${key}`);
    }
    if (target && (!allowedForTarget(pkg.os, target.os) || !allowedForTarget(pkg.cpu, target.cpu))) {
      if (optional) return null;
      throw new Error(`required production dependency ${key} is incompatible with ${target.os}-${target.cpu}`);
    }
    if (!nodes.has(key) && !visiting.has(key)) {
      visiting.add(key);
      const node = {
        snapshotKey: key,
        packageKey,
        name,
        version,
        optional: optional === true,
        integrity: pkg.resolution?.integrity,
        resolved: pkg.resolution?.tarball,
        license: pkg.license,
        peer: false,
        dependsOn: [],
      };
      nodes.set(key, node);
      const deps = new Set();
      for (const [depName, depVersion] of Object.entries(snapshot.dependencies ?? {})) {
        const resolved = resolveSnapshot(depName, depVersion, false);
        if (resolved) deps.add(resolved);
      }
      for (const [depName, depVersion] of Object.entries(snapshot.optionalDependencies ?? {})) {
        const resolved = resolveSnapshot(depName, depVersion, true);
        if (resolved) deps.add(resolved);
      }
      node.dependsOn = [...deps].sort();
      visiting.delete(key);
    } else if (nodes.has(key) && optional === false) {
      nodes.get(key).optional = false;
    }
    return key;
  }

  const rootSnapshotKeys = [];
  for (const [depName, entry] of Object.entries(importerDeps)) {
    const versionField = typeof entry === "string" ? entry : entry?.version;
    const key = resolveSnapshot(depName, versionField, false);
    if (key) rootSnapshotKeys.push(key);
  }
  return { rootSnapshotKeys: rootSnapshotKeys.sort(), nodes };
}
