import { readFile } from "node:fs/promises";
import path from "node:path";

import { parse as parseYaml } from "yaml";

import { DefaultPackageRoot } from "../config/types.js";
import { pathExists, readJsonFile } from "../fsutil.js";
import {
  DIRECT_DEP_FIELDS,
  type PackageJson,
} from "../project/package-json.js";
import { listWorkspacePackages } from "../project/workspace.js";
import type { LockPackage, Resolution } from "./types.js";

/** Marker that identifies a Yarn Classic (v1) lockfile. */
const YARN_CLASSIC_MARKER = "yarn lockfile v1";

/** Yarn Berry metadata key; not an installed package. */
const YARN_METADATA_KEY = "__metadata";

/** Protocol Yarn Berry writes in lockfile descriptors (`name@npm:range`). */
const YARN_NPM_PROTOCOL = "npm:";

/** Workspace protocol prefix in Yarn Berry descriptors and resolutions. */
const YARN_WORKSPACE_PROTOCOL = "workspace:";

/** Soft-link type Yarn Berry uses for workspace packages. */
const YARN_SOFT_LINK = "soft";

/** Protocol prefixes Yarn may put on a descriptor range. */
const YarnRangeProtocols = {
  Patch: "patch:",
  File: "file:",
  Link: "link:",
  Portal: "portal:",
} as const;

/** One resolved Yarn lockfile entry (Classic or Berry). */
export interface YarnLockfileEntry {
  version?: string;
  resolution?: string;
  resolved?: string;
  dependencies?: Record<string, string>;
  optionalDependencies?: Record<string, string>;
  peerDependencies?: Record<string, string>;
  linkType?: string;
  languageName?: string;
}

/** Parsed Yarn lockfile: descriptor keys mapped to resolved entries. */
export interface YarnLockfile {
  /** Berry `__metadata.version`, or `1` for Classic lockfiles. */
  version: number;
  entries: Record<string, YarnLockfileEntry>;
}

/**
 * True when `content` is a Yarn Classic lockfile rather than Berry YAML.
 */
export function isClassicYarnLockfile(content: string): boolean {
  return content.includes(YARN_CLASSIC_MARKER);
}

/**
 * Wraps a lockfile parse failure in the user-facing yarn.lock error.
 */
function yarnLockfileParseError(error: unknown): Error {
  return new Error(
    `Failed to parse yarn.lock: ${error instanceof Error ? error.message : String(error)}`
  );
}

/**
 * Strips surrounding quotes from a Yarn Classic token.
 */
function unquote(value: string): string {
  const trimmed = value.trim();
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"')) ||
    (trimmed.startsWith("'") && trimmed.endsWith("'"))
  ) {
    return trimmed.slice(1, -1);
  }
  return trimmed;
}

/**
 * Splits a Yarn lockfile key into individual descriptors.
 * Classic and Berry both allow comma-separated aliases on one entry.
 */
export function yarnDescriptorsFromKey(key: string): string[] {
  const descriptors: string[] = [];
  let current = "";
  let quote: string | undefined;
  for (const char of key) {
    if (quote) {
      current += char;
      if (char === quote) {
        quote = undefined;
      }
      continue;
    }
    if (char === '"' || char === "'") {
      quote = char;
      current += char;
      continue;
    }
    if (char === ",") {
      const descriptor = unquote(current);
      if (descriptor) {
        descriptors.push(descriptor);
      }
      current = "";
      continue;
    }
    current += char;
  }
  const last = unquote(current);
  if (last) {
    descriptors.push(last);
  }
  return descriptors;
}

/**
 * Parses a Yarn descriptor into a package name and range.
 * Berry descriptors use `name@npm:range`; Classic uses `name@range`.
 */
export function parseYarnDescriptor(
  descriptor: string
): { name: string; range: string } | null {
  const value = unquote(descriptor);
  if (!value) {
    return null;
  }
  if (value.startsWith("@")) {
    const slash = value.indexOf("/");
    if (slash === -1) {
      return null;
    }
    const at = value.indexOf("@", slash);
    if (at === -1) {
      return { name: value, range: "" };
    }
    return { name: value.slice(0, at), range: value.slice(at + 1) };
  }
  const at = value.indexOf("@");
  if (at <= 0) {
    return { name: value, range: "" };
  }
  return { name: value.slice(0, at), range: value.slice(at + 1) };
}

/**
 * Drops a Yarn protocol prefix (`npm:`, `workspace:`) from a range or resolution.
 */
export function stripYarnProtocol(range: string): string {
  const protocols = [
    YARN_NPM_PROTOCOL,
    YARN_WORKSPACE_PROTOCOL,
    YarnRangeProtocols.Patch,
    YarnRangeProtocols.File,
    YarnRangeProtocols.Link,
    YarnRangeProtocols.Portal,
  ];
  for (const protocol of protocols) {
    if (range.startsWith(protocol)) {
      return range.slice(protocol.length);
    }
  }
  return range;
}

/**
 * Reads a package name from a Yarn Berry `resolution` field.
 */
function nameFromResolution(resolution: string | undefined): string | undefined {
  if (!resolution) {
    return undefined;
  }
  return parseYarnDescriptor(resolution)?.name;
}

/**
 * Reads a concrete version from a Yarn Berry resolution (`name@npm:1.2.3`).
 */
function versionFromResolution(resolution: string | undefined): string | undefined {
  if (!resolution) {
    return undefined;
  }
  const parsed = parseYarnDescriptor(resolution);
  if (!parsed?.range) {
    return undefined;
  }
  const stripped = stripYarnProtocol(parsed.range);
  return stripped.length > 0 ? stripped : undefined;
}

/**
 * True when a lockfile entry is a workspace package rather than a registry install.
 */
export function isYarnWorkspaceEntry(entry: YarnLockfileEntry): boolean {
  if (entry.linkType === YARN_SOFT_LINK) {
    return true;
  }
  const resolution = entry.resolution ?? "";
  return resolution.includes(`@${YARN_WORKSPACE_PROTOCOL}`);
}

/**
 * Parses a Yarn Classic lockfile into descriptor entries.
 */
function parseClassicYarnLockfile(content: string): YarnLockfile {
  const entries: Record<string, YarnLockfileEntry> = {};
  let currentKey: string | undefined;
  let current: YarnLockfileEntry | undefined;
  let bucket: "dependencies" | "optionalDependencies" | undefined;

  for (const rawLine of content.split(/\r?\n/)) {
    if (rawLine.trim().length === 0 || rawLine.trimStart().startsWith("#")) {
      continue;
    }
    const indent = rawLine.match(/^ */)?.[0].length ?? 0;
    const line = rawLine.trim();

    if (indent === 0) {
      if (!line.endsWith(":")) {
        throw new Error(`Unexpected Yarn Classic lockfile line: ${line}`);
      }
      currentKey = line.slice(0, -1).trim();
      current = {};
      entries[currentKey] = current;
      bucket = undefined;
      continue;
    }
    if (!current) {
      throw new Error(`Yarn Classic lockfile entry is missing a key: ${line}`);
    }
    if (indent === 2) {
      bucket = undefined;
      if (line === "dependencies:") {
        current.dependencies = {};
        bucket = "dependencies";
        continue;
      }
      if (line === "optionalDependencies:") {
        current.optionalDependencies = {};
        bucket = "optionalDependencies";
        continue;
      }
      const space = line.indexOf(" ");
      if (space === -1) {
        continue;
      }
      const field = line.slice(0, space);
      const value = unquote(line.slice(space + 1));
      if (field === "version") {
        current.version = value;
      } else if (field === "resolved") {
        current.resolved = value;
      }
      continue;
    }
    if (indent >= 4 && bucket && current[bucket]) {
      const match = line.match(/^("(?:\\.|[^"])+"|'(?:\\.|[^'])+'|[^ ]+)\s+(.+)$/);
      if (!match) {
        continue;
      }
      current[bucket]![unquote(match[1]!)] = unquote(match[2]!);
    }
  }

  return { version: 1, entries };
}

/**
 * Coerces a YAML scalar into a string version when possible.
 */
function asString(value: unknown): string | undefined {
  if (typeof value === "string" && value.length > 0) {
    return value;
  }
  if (typeof value === "number" && Number.isFinite(value)) {
    return String(value);
  }
  return undefined;
}

/**
 * Reads a string-to-string dependency map from a Berry lockfile entry.
 */
function asStringMap(value: unknown): Record<string, string> | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return undefined;
  }
  const out: Record<string, string> = {};
  for (const [name, spec] of Object.entries(value as Record<string, unknown>)) {
    const range = asString(spec);
    if (range) {
      out[name] = range;
    }
  }
  return out;
}

/**
 * Parses a Yarn Berry YAML lockfile into descriptor entries.
 */
function parseBerryYarnLockfile(content: string): YarnLockfile {
  const parsed = parseYaml(content);
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("Parsed YAML is not an object");
  }
  const doc = parsed as Record<string, unknown>;
  const metadata = doc[YARN_METADATA_KEY];
  const version =
    metadata && typeof metadata === "object" && !Array.isArray(metadata)
      ? Number((metadata as Record<string, unknown>).version) || 2
      : 2;
  const entries: Record<string, YarnLockfileEntry> = {};
  for (const [key, value] of Object.entries(doc)) {
    if (key === YARN_METADATA_KEY) {
      continue;
    }
    if (!value || typeof value !== "object" || Array.isArray(value)) {
      continue;
    }
    const raw = value as Record<string, unknown>;
    const entry: YarnLockfileEntry = {};
    const resolvedVersion = asString(raw.version) ?? versionFromResolution(asString(raw.resolution));
    if (resolvedVersion) {
      entry.version = resolvedVersion;
    }
    const resolution = asString(raw.resolution);
    if (resolution) {
      entry.resolution = resolution;
    }
    const dependencies = asStringMap(raw.dependencies);
    if (dependencies) {
      entry.dependencies = dependencies;
    }
    const optionalDependencies = asStringMap(raw.optionalDependencies);
    if (optionalDependencies) {
      entry.optionalDependencies = optionalDependencies;
    }
    const peerDependencies = asStringMap(raw.peerDependencies);
    if (peerDependencies) {
      entry.peerDependencies = peerDependencies;
    }
    const linkType = asString(raw.linkType);
    if (linkType) {
      entry.linkType = linkType;
    }
    const languageName = asString(raw.languageName);
    if (languageName) {
      entry.languageName = languageName;
    }
    entries[key] = entry;
  }
  return { version, entries };
}

/**
 * Parses yarn.lock content from either Yarn Classic or Yarn Berry.
 * Throws when the file is empty or not a valid lockfile.
 */
export function parseYarnLockfile(content: string): YarnLockfile {
  try {
    if (content.trim().length === 0) {
      throw new Error("Lockfile is empty");
    }
    if (isClassicYarnLockfile(content)) {
      return parseClassicYarnLockfile(content);
    }
    return parseBerryYarnLockfile(content);
  } catch (error) {
    throw yarnLockfileParseError(error);
  }
}

/**
 * Package name and resolved version for one Yarn lockfile entry.
 */
export function yarnEntryPackage(
  key: string,
  entry: YarnLockfileEntry
): { name: string; version: string } | null {
  const descriptors = yarnDescriptorsFromKey(key);
  const fromDescriptor = descriptors
    .map((descriptor) => parseYarnDescriptor(descriptor))
    .find((parsed) => parsed?.name);
  const name =
    nameFromResolution(entry.resolution) ?? fromDescriptor?.name ?? undefined;
  const version = entry.version ?? versionFromResolution(entry.resolution);
  if (!name || !version) {
    return null;
  }
  return { name, version };
}

/**
 * Finds the lockfile entry that satisfies `name` at `spec`.
 * Matches Berry `name@npm:spec` and Classic `name@spec` descriptors.
 */
export function findYarnEntry(
  lockfile: YarnLockfile,
  name: string,
  spec: string
): { key: string; entry: YarnLockfileEntry } | undefined {
  const wanted = stripYarnProtocol(spec.trim());
  for (const [key, entry] of Object.entries(lockfile.entries)) {
    for (const descriptor of yarnDescriptorsFromKey(key)) {
      const parsed = parseYarnDescriptor(descriptor);
      if (!parsed || parsed.name !== name) {
        continue;
      }
      if (stripYarnProtocol(parsed.range) === wanted) {
        return { key, entry };
      }
    }
  }
  return undefined;
}

/**
 * Collects dependency names declared on workspace package.json files.
 */
function declaredNames(
  packages: PackageJson[],
  fields: readonly string[]
): Set<string> {
  const names = new Set<string>();
  for (const pkg of packages) {
    for (const field of fields) {
      const bucket = pkg[field as keyof PackageJson];
      if (!bucket || typeof bucket !== "object" || Array.isArray(bucket)) {
        continue;
      }
      for (const name of Object.keys(bucket as Record<string, string>)) {
        names.add(name);
      }
    }
  }
  return names;
}

/**
 * Walks Yarn lockfile edges from seed package names and records reachable installs.
 */
function reachableInstalls(
  lockfile: YarnLockfile,
  seeds: Iterable<{ name: string; spec: string }>
): Set<string> {
  const reached = new Set<string>();
  const queue = [...seeds];
  while (queue.length > 0) {
    const next = queue.pop()!;
    const found = findYarnEntry(lockfile, next.name, next.spec);
    if (!found || reached.has(found.key) || isYarnWorkspaceEntry(found.entry)) {
      continue;
    }
    reached.add(found.key);
    const buckets = [
      found.entry.dependencies,
      found.entry.optionalDependencies,
    ];
    for (const bucket of buckets) {
      if (!bucket) {
        continue;
      }
      for (const [name, spec] of Object.entries(bucket)) {
        queue.push({ name, spec });
      }
    }
  }
  return reached;
}

/**
 * Direct dependency seeds from workspace manifests for the given fields.
 */
function seedsFromPackages(
  packages: PackageJson[],
  fields: readonly string[]
): Array<{ name: string; spec: string }> {
  const seeds: Array<{ name: string; spec: string }> = [];
  for (const pkg of packages) {
    for (const field of fields) {
      const bucket = pkg[field as keyof PackageJson];
      if (!bucket || typeof bucket !== "object" || Array.isArray(bucket)) {
        continue;
      }
      for (const [name, spec] of Object.entries(bucket as Record<string, string>)) {
        if (typeof spec === "string") {
          seeds.push({ name, spec });
        }
      }
    }
  }
  return seeds;
}

/**
 * Builds dependency and devDependency lists from a parsed Yarn lockfile.
 * Workspace packages are omitted. Dev classification walks `devDependencies`
 * because Yarn lockfiles do not mark installs as development-only.
 */
export function resolutionFromYarnLockfile(
  lockfile: YarnLockfile,
  workspacePackages: PackageJson[] = []
): Resolution {
  const prodSeeds = seedsFromPackages(workspacePackages, [
    "dependencies",
    "optionalDependencies",
  ]);
  const devSeeds = seedsFromPackages(workspacePackages, ["devDependencies"]);
  const prodKeys = reachableInstalls(lockfile, prodSeeds);
  const devKeys = reachableInstalls(lockfile, devSeeds);
  const optionalNames = declaredNames(workspacePackages, ["optionalDependencies"]);

  const dependencies: LockPackage[] = [];
  const devDependencies: LockPackage[] = [];

  for (const [key, entry] of Object.entries(lockfile.entries)) {
    if (isYarnWorkspaceEntry(entry)) {
      continue;
    }
    const info = yarnEntryPackage(key, entry);
    if (!info) {
      continue;
    }
    const pkg: LockPackage = {
      name: info.name,
      version: info.version,
      path: key,
    };
    if (optionalNames.has(info.name) && !prodKeys.has(key)) {
      pkg.optional = true;
    }
    const isDevOnly = devKeys.has(key) && !prodKeys.has(key);
    if (isDevOnly) {
      devDependencies.push(pkg);
    } else {
      dependencies.push(pkg);
    }
  }

  return { dependencies, devDependencies };
}

/**
 * Reads workspace package.json files next to a Yarn lockfile for classification.
 */
async function workspaceManifestsForLockfile(
  lockfilePath: string
): Promise<PackageJson[]> {
  const root = path.dirname(lockfilePath);
  const manifests: PackageJson[] = [];
  const workspaces = await listWorkspacePackages(root).catch(() => []);
  if (workspaces.length === 0) {
    const pkgPath = path.join(root, "package.json");
    if (await pathExists(pkgPath)) {
      manifests.push(await readJsonFile<PackageJson>(pkgPath));
    }
    return manifests;
  }
  for (const workspace of workspaces) {
    if (await pathExists(workspace.packageJsonPath)) {
      manifests.push(await readJsonFile<PackageJson>(workspace.packageJsonPath));
    }
  }
  return manifests;
}

/**
 * Reads and resolves a Yarn lockfile on disk into dependency lists.
 * Uses neighbouring package.json files to split production and development installs.
 */
export async function resolveYarnLockfile(filePath: string): Promise<Resolution> {
  const lockfile = parseYarnLockfile(await readFile(filePath, "utf8"));
  const manifests = await workspaceManifestsForLockfile(filePath);
  return resolutionFromYarnLockfile(lockfile, manifests);
}

/**
 * Maps direct dependency names to locked versions for one Yarn importer.
 * Looks up each package.json spec in the shared lockfile; workspace and file
 * protocols are omitted so re-pin leaves those specs unchanged.
 */
export function lockedVersionsFromYarn(
  lockfile: YarnLockfile,
  pkg: PackageJson
): Map<string, string> {
  const locked = new Map<string, string>();
  for (const field of DIRECT_DEP_FIELDS) {
    const bucket = pkg[field];
    if (!bucket) {
      continue;
    }
    for (const [name, spec] of Object.entries(bucket)) {
      const found = findYarnEntry(lockfile, name, spec);
      if (!found || isYarnWorkspaceEntry(found.entry)) {
        continue;
      }
      const version =
        found.entry.version ?? versionFromResolution(found.entry.resolution);
      if (
        version &&
        !version.startsWith(YARN_WORKSPACE_PROTOCOL) &&
        !version.startsWith("link:") &&
        !version.startsWith("file:")
      ) {
        locked.set(name, version);
      }
    }
  }
  return locked;
}

/**
 * POSIX importer directory for a Yarn workspace package (`.` at the root).
 */
export function yarnImporterDir(importerDir: string): string {
  return importerDir === DefaultPackageRoot || importerDir === ""
    ? DefaultPackageRoot
    : importerDir.replace(/\\/g, "/");
}
