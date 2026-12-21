import { readFile } from "node:fs/promises";

import { parseAllDocuments } from "yaml";

import { DefaultPackageRoot } from "../config/types.js";
import {
  PnpmLockfileSections,
  type LockPackage,
  type PnpmImporterDep,
  type PnpmLockfile,
  type PnpmLockfilePackage,
  type PnpmLockfileSection,
  type Resolution,
} from "./types.js";

/**
 * Normalizes a pnpm package key, dropping nested node_modules paths.
 */
function cleanPackageKey(key: string): string | null {
  const parts = key.split("/");
  const nodeModulesIndex = parts.indexOf("node_modules");
  if (nodeModulesIndex !== -1) {
    const nodeModulesCount = parts.filter((part) => part === "node_modules").length;
    if (nodeModulesCount !== 1) {
      return null;
    }
    return parts.slice(nodeModulesIndex + 1).join("/");
  }
  return key;
}

/**
 * Parses a pnpm packages-map key into package name and optional embedded version.
 */
function extractPackageInfoFromName(
  key: string
): { name: string; version: string | null } | null {
  const packageKey = cleanPackageKey(key);
  if (!packageKey) {
    return null;
  }
  let working = packageKey;
  if (working.startsWith("/")) {
    working = working.slice(1);
  }
  const paren = working.indexOf("(");
  if (paren !== -1) {
    working = working.slice(0, paren);
  }
  if (working.startsWith("@")) {
    const lastAtIndex = working.lastIndexOf("@");
    if (lastAtIndex <= 0) {
      return { name: working, version: null };
    }
    return {
      name: working.slice(0, lastAtIndex),
      version: working.slice(lastAtIndex + 1),
    };
  }
  const at = working.lastIndexOf("@");
  if (at <= 0) {
    return { name: working, version: null };
  }
  return {
    name: working.slice(0, at),
    version: working.slice(at + 1),
  };
}

/**
 * Wraps a lockfile parse failure in the user-facing pnpm-lock.yaml error.
 */
function pnpmLockfileParseError(error: unknown): Error {
  return new Error(
    `Failed to parse pnpm-lock.yaml: ${error instanceof Error ? error.message : String(error)}`
  );
}

/**
 * True when `value` is a non-array object that can be treated as a lockfile document.
 */
function isLockfileObject(value: unknown): value is PnpmLockfile {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

/**
 * Parses every YAML document in pnpm-lock.yaml content.
 * pnpm 12 writes a boot document first when the project pins pnpm or has config
 * dependencies; the project graph is always the last document.
 * Throws when the YAML is empty, invalid, or not a sequence of objects.
 */
export function parsePnpmLockfileDocuments(content: string): PnpmLockfile[] {
  try {
    const documents = parseAllDocuments(content);
    const lockfiles: PnpmLockfile[] = [];
    for (const document of documents) {
      if (document.errors.length > 0) {
        throw document.errors[0];
      }
      const parsed = document.toJS();
      if (parsed == null) {
        continue;
      }
      if (!isLockfileObject(parsed)) {
        throw new Error("Parsed YAML is not an object");
      }
      lockfiles.push(parsed);
    }
    if (lockfiles.length === 0) {
      throw new Error("Parsed YAML is not an object");
    }
    return lockfiles;
  } catch (error) {
    throw pnpmLockfileParseError(error);
  }
}

/**
 * Parses pnpm-lock.yaml content into the project lockfile document.
 * Single-document files return that document; two-document files return the last one.
 * Throws when the YAML is not a valid object.
 */
export function parsePnpmLockfile(content: string): PnpmLockfile {
  const documents = parsePnpmLockfileDocuments(content);
  return documents[documents.length - 1]!;
}

/**
 * Unions one packages/snapshots map from every lockfile document.
 * Documents are inventoried separately so a boot-document importer is not overwritten
 * by the project importer that shares the `.` key.
 */
function unionPnpmPackageMaps(
  documents: PnpmLockfile[],
  section: PnpmLockfileSection
): Record<string, PnpmLockfilePackage> {
  const packages: Record<string, PnpmLockfilePackage> = {};
  for (const document of documents) {
    const map = document[section];
    if (!map) {
      continue;
    }
    for (const [key, pkg] of Object.entries(map)) {
      packages[key] = pkg;
    }
  }
  return packages;
}

/**
 * Unions `packages` maps from every lockfile document into one install inventory.
 */
export function packagesFromPnpmDocuments(
  documents: PnpmLockfile[]
): Record<string, PnpmLockfilePackage> {
  return unionPnpmPackageMaps(documents, PnpmLockfileSections.Packages);
}

/**
 * Unions `snapshots` maps from every lockfile document into one install inventory.
 */
export function snapshotsFromPnpmDocuments(
  documents: PnpmLockfile[]
): Record<string, PnpmLockfilePackage> {
  return unionPnpmPackageMaps(documents, PnpmLockfileSections.Snapshots);
}

/**
 * Builds a single-document lockfile whose packages and snapshots union every document.
 * Importers and settings stay on the project (last) document so scanners see boot
 * packages without losing the project dependency graph.
 */
export function pnpmLockfileInstallInventory(
  documents: PnpmLockfile[]
): PnpmLockfile {
  const project = documents[documents.length - 1]!;
  return {
    ...project,
    packages: packagesFromPnpmDocuments(documents),
    snapshots: snapshotsFromPnpmDocuments(documents),
  };
}

/**
 * Builds dependency and devDependency lists from a pnpm `packages` map.
 * Each entry is a scoped install keyed by its lockfile path.
 */
function resolutionFromPnpmPackages(
  packages: Record<string, PnpmLockfilePackage> | undefined
): Resolution {
  const dependencies: LockPackage[] = [];
  const devDependencies: LockPackage[] = [];

  if (packages) {
    for (const [key, pkg] of Object.entries(packages)) {
      if (!pkg || typeof pkg !== "object") {
        continue;
      }
      const nameAndVersion = extractPackageInfoFromName(key);
      if (!nameAndVersion) {
        continue;
      }
      const version =
        typeof pkg.version === "string" ? pkg.version : nameAndVersion.version;
      if (!version) {
        continue;
      }
      const info: LockPackage = {
        name: nameAndVersion.name,
        version,
        path: key,
      };
      if (pkg.optional === true) {
        info.optional = true;
      }
      if (pkg.dev === true) {
        devDependencies.push(info);
        continue;
      }
      dependencies.push(info);
    }
  }

  return { dependencies, devDependencies };
}

/**
 * Reads and resolves the project document of a pnpm lockfile into dependency lists.
 * Two-document files use the last document so boot-only packages stay out of diffs.
 */
export async function resolvePnpmLockfile(filePath: string): Promise<Resolution> {
  const lockfile = parsePnpmLockfile(await readFile(filePath, "utf8"));
  return resolutionFromPnpmPackages(lockfile.packages);
}

/**
 * Reads every lockfile document and unions their packages into one install inventory.
 * Vulnerability scanners need boot-document packages that the project graph omits.
 */
export async function resolvePnpmInstalledLockfile(
  filePath: string
): Promise<Resolution> {
  const documents = parsePnpmLockfileDocuments(await readFile(filePath, "utf8"));
  return resolutionFromPnpmPackages(packagesFromPnpmDocuments(documents));
}

/**
 * Removes the peer-dependency suffix (parenthetical) from a pnpm version string.
 */
export function stripPnpmPeerSuffix(value: string): string {
  const paren = value.indexOf("(");
  return paren === -1 ? value : value.slice(0, paren);
}

/**
 * Extracts a concrete version from a pnpm importer dependency entry.
 */
function importerVersion(value: PnpmImporterDep | string | undefined): string | undefined {
  if (typeof value === "string") {
    return stripPnpmPeerSuffix(value);
  }
  if (value && typeof value.version === "string") {
    return stripPnpmPeerSuffix(value.version);
  }
  return undefined;
}

/**
 * Maps direct dependency names to locked versions for one pnpm importer path.
 * Each workspace package has its own importer entry, so hoisted installs are
 * not consulted. Workspace `link:` targets are omitted; `workspace:*` specs
 * stay as protocol ranges during re-pin.
 */
export function lockedVersionsFromPnpm(
  lockfile: PnpmLockfile,
  importerDir: string
): Map<string, string> {
  const locked = new Map<string, string>();
  const key =
    importerDir === DefaultPackageRoot || importerDir === ""
      ? DefaultPackageRoot
      : importerDir.replace(/\\/g, "/");
  const importer = lockfile.importers?.[key];
  if (!importer) {
    return locked;
  }
  const buckets = [
    importer.dependencies,
    importer.devDependencies,
    importer.optionalDependencies,
  ];
  for (const bucket of buckets) {
    if (!bucket) {
      continue;
    }
    for (const [name, info] of Object.entries(bucket)) {
      const version = importerVersion(info);
      if (version && !version.startsWith("link:") && !version.startsWith("file:")) {
        locked.set(name, version);
      }
    }
  }
  return locked;
}

export { extractPackageInfoFromName };
