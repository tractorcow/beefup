import { BeefupError } from "../errors.js";
import { PackageManagers, type PackageManager } from "../project/types.js";
import { formatRunFailure, type ProcessRunner } from "./runner.js";
import type { ProtectedPm } from "./safe-chain.js";

/** Yarn Berry install flags used for frozen installs and lockfile-only updates. */
export const YarnInstallFlags = {
  Immutable: "--immutable",
  ModeUpdateLockfile: "--mode=update-lockfile",
} as const;

/**
 * Frozen-lockfile install argv per package manager (never a bare mutating install).
 */
export const FrozenInstallArgv = {
  [PackageManagers.Npm]: ["ci"],
  [PackageManagers.Pnpm]: ["install", "--frozen-lockfile"],
  [PackageManagers.Yarn]: ["install", YarnInstallFlags.Immutable],
} as const;

/**
 * Returns argv that installs node_modules exactly from the current lockfile.
 */
export function frozenInstallArgs(packageManager: PackageManager): string[] {
  return [...FrozenInstallArgv[packageManager]];
}

/**
 * Installs packages from the live lockfile through a Safe Chain–protected package manager.
 * Uses `npm ci`, `pnpm install --frozen-lockfile`, or `yarn install --immutable`
 * so the reviewed lockfile is not rewritten.
 */
export async function installFromLockfile(options: {
  pm: ProtectedPm;
  packageManager: PackageManager;
  cwd: string;
  runner: ProcessRunner;
  /**
   * When false, capture package-manager output and include it only if the command fails.
   * Defaults to showing output on the terminal.
   */
  stream?: boolean;
}): Promise<void> {
  const args = [
    ...options.pm.prefixArgs,
    ...frozenInstallArgs(options.packageManager),
  ];
  const result = await options.runner.run(options.pm.bin, args, options.cwd, {
    stream: options.stream !== false,
  });
  if (result.code !== 0) {
    throw new BeefupError(
      formatRunFailure(
        `frozen install failed (${options.pm.bin} ${args.join(" ")})`,
        result
      )
    );
  }
}
