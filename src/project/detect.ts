import path from "node:path";

import { BeefupError } from "../errors.js";
import { pathExists, readJsonFile } from "../fsutil.js";
import type { PackageJson } from "./package-json.js";
import {
  LockfileNames,
  PackageManagers,
  type DetectedProject,
  type PackageManager,
} from "./types.js";

/** Lockfile candidate used while detecting a project's package manager. */
interface LockfileCandidate {
  packageManager: PackageManager;
  lockfileName: string;
  lockfilePath: string;
  present: boolean;
}

/**
 * Maps a package.json `packageManager` field to a supported package manager.
 */
function managerFromPackageManagerField(
  field: string | undefined
): PackageManager | undefined {
  if (!field) {
    return undefined;
  }
  if (field.startsWith(`${PackageManagers.Pnpm}@`)) {
    return PackageManagers.Pnpm;
  }
  if (field.startsWith(`${PackageManagers.Npm}@`)) {
    return PackageManagers.Npm;
  }
  if (field.startsWith(`${PackageManagers.Yarn}@`)) {
    return PackageManagers.Yarn;
  }
  return undefined;
}

/**
 * Builds a detected-project record from a lockfile candidate.
 */
function detectedFromCandidate(
  root: string,
  candidate: LockfileCandidate
): DetectedProject {
  return {
    root,
    packageManager: candidate.packageManager,
    lockfileName: candidate.lockfileName,
    lockfilePath: candidate.lockfilePath,
  };
}

/**
 * Detects the project root's package manager and lockfile from disk and hints.
 * A single lockfile wins. When several exist, `packageManager` in package.json
 * selects among them.
 */
export async function detectProject(root: string): Promise<DetectedProject> {
  const pkgPath = path.join(root, "package.json");
  if (!(await pathExists(pkgPath))) {
    throw new BeefupError(`no package.json at ${root}`);
  }
  const pkg = await readJsonFile<PackageJson>(pkgPath);
  const candidates: LockfileCandidate[] = [
    {
      packageManager: PackageManagers.Pnpm,
      lockfileName: LockfileNames.Pnpm,
      lockfilePath: path.join(root, LockfileNames.Pnpm),
      present: false,
    },
    {
      packageManager: PackageManagers.Npm,
      lockfileName: LockfileNames.Npm,
      lockfilePath: path.join(root, LockfileNames.Npm),
      present: false,
    },
    {
      packageManager: PackageManagers.Yarn,
      lockfileName: LockfileNames.Yarn,
      lockfilePath: path.join(root, LockfileNames.Yarn),
      present: false,
    },
  ];
  for (const candidate of candidates) {
    candidate.present = await pathExists(candidate.lockfilePath);
  }
  const present = candidates.filter((candidate) => candidate.present);
  const hinted = managerFromPackageManagerField(pkg.packageManager);

  if (present.length > 1) {
    if (!hinted) {
      throw new BeefupError(
        `multiple lockfiles exist (${present.map((item) => item.lockfileName).join(", ")}); set packageManager in package.json`
      );
    }
    const match = present.find((candidate) => candidate.packageManager === hinted);
    if (!match) {
      throw new BeefupError(
        `packageManager is ${hinted} but ${candidates.find((item) => item.packageManager === hinted)?.lockfileName ?? "the matching lockfile"} is missing at ${root}`
      );
    }
    return detectedFromCandidate(root, match);
  }

  if (present.length === 1) {
    return detectedFromCandidate(root, present[0]!);
  }

  if (hinted) {
    const expected = candidates.find(
      (candidate) => candidate.packageManager === hinted
    );
    throw new BeefupError(
      `no ${expected?.lockfileName ?? "lockfile"} at ${root}`
    );
  }

  throw new BeefupError(
    `no ${LockfileNames.Pnpm}, ${LockfileNames.Npm}, or ${LockfileNames.Yarn} at ${root}`
  );
}
