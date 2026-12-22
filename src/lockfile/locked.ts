import { readFile } from "node:fs/promises";
import path from "node:path";

import { DefaultPackageRoot } from "../config/types.js";
import { readJsonFile } from "../fsutil.js";
import type { PackageJson } from "../project/package-json.js";
import { PackageManagers, type PackageManager } from "../project/types.js";
import { lockedVersionsFromNpm, parseNpmLockfile, resolveNpmLockfile } from "./npm.js";
import {
  lockedVersionsFromPnpm,
  parsePnpmLockfile,
  resolvePnpmLockfile,
} from "./pnpm.js";
import type { Resolution } from "./types.js";
import {
  lockedVersionsFromYarn,
  parseYarnLockfile,
  resolveYarnLockfile,
  yarnImporterDir,
} from "./yarn.js";

/**
 * Absolute package.json path for a workspace importer next to `lockfilePath`.
 */
function importerPackageJsonPath(lockfilePath: string, importerDir: string): string {
  const root = path.dirname(lockfilePath);
  const relative = yarnImporterDir(importerDir);
  return relative === DefaultPackageRoot
    ? path.join(root, "package.json")
    : path.join(root, relative, "package.json");
}

/**
 * Reads a lockfile and returns direct dependency versions for one workspace importer.
 * Yarn looks up each importer package.json spec in the shared lockfile.
 */
export async function lockedVersionsForImporter(options: {
  lockfilePath: string;
  packageManager: PackageManager;
  importerDir: string;
}): Promise<Map<string, string>> {
  const content = await readFile(options.lockfilePath, "utf8");
  if (options.packageManager === PackageManagers.Npm) {
    return lockedVersionsFromNpm(parseNpmLockfile(content), options.importerDir);
  }
  if (options.packageManager === PackageManagers.Yarn) {
    const pkg = await readJsonFile<PackageJson>(
      importerPackageJsonPath(options.lockfilePath, options.importerDir)
    );
    return lockedVersionsFromYarn(parseYarnLockfile(content), pkg);
  }
  return lockedVersionsFromPnpm(parsePnpmLockfile(content), options.importerDir);
}

/**
 * Fills missing package names from a full lockfile resolution without replacing
 * importer-scoped versions already present in `locked`.
 */
function mergeResolutionVersions(
  locked: Map<string, string>,
  resolution: Resolution
): void {
  for (const pkg of [...resolution.dependencies, ...resolution.devDependencies]) {
    if (!locked.has(pkg.name)) {
      locked.set(pkg.name, pkg.version);
    }
  }
}

/**
 * Resolves every installed package from the lockfile for the given manager.
 */
async function resolveLockfileForRepin(
  lockfilePath: string,
  packageManager: PackageManager
): Promise<Resolution> {
  if (packageManager === PackageManagers.Npm) {
    return resolveNpmLockfile(lockfilePath);
  }
  if (packageManager === PackageManagers.Yarn) {
    return resolveYarnLockfile(lockfilePath);
  }
  return resolvePnpmLockfile(lockfilePath);
}

/**
 * Reads locked versions for an importer and adds transitive packages from the
 * full lockfile so override targets can be re-pinned.
 */
export async function lockedVersionsForRepin(options: {
  lockfilePath: string;
  packageManager: PackageManager;
  importerDir: string;
}): Promise<Map<string, string>> {
  const locked = await lockedVersionsForImporter(options);
  const resolution = await resolveLockfileForRepin(
    options.lockfilePath,
    options.packageManager
  );
  mergeResolutionVersions(locked, resolution);
  return locked;
}
