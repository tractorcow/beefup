/** Supported Node package managers for lockfile detection and updates. */
export const PackageManagers = {
  Npm: "npm",
  Pnpm: "pnpm",
  Yarn: "yarn",
} as const;

/** Lockfile basenames Beefup detects for npm, pnpm, and Yarn. */
export const LockfileNames = {
  Npm: "package-lock.json",
  Pnpm: "pnpm-lock.yaml",
  Yarn: "yarn.lock",
} as const;

/** Minimum package-manager majors Beefup will invoke. */
export const MinimumPackageManagerMajors = {
  Npm: 12,
  Yarn: 2,
} as const;

/** Detected or configured package manager for a project. */
export type PackageManager =
  (typeof PackageManagers)[keyof typeof PackageManagers];

export interface DetectedProject {
  root: string;
  packageManager: PackageManager;
  lockfileName: string;
  lockfilePath: string;
}
