import { BeefupError } from "../errors.js";
import { PackageManagers, type PackageManager } from "../project/types.js";
import { YarnInstallFlags } from "./install.js";
import { formatRunFailure, type ProcessRunner } from "./runner.js";
import type { ProtectedPm } from "./safe-chain.js";

/**
 * Returns lockfile-only update CLI args for the given package manager.
 * Yarn Berry uses `install --mode=update-lockfile`, which skips linking and scripts.
 */
export function lockfileUpdateArgs(packageManager: PackageManager): string[] {
  if (packageManager === PackageManagers.Npm) {
    return ["update", "--package-lock-only", "--ignore-scripts"];
  }
  if (packageManager === PackageManagers.Yarn) {
    return ["install", YarnInstallFlags.ModeUpdateLockfile];
  }
  return ["update", "--lockfile-only", "--ignore-scripts", "--no-save"];
}

/**
 * Regenerates the project lockfile through a Safe Chain–protected package manager.
 */
export async function regenerateLockfile(options: {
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
    ...lockfileUpdateArgs(options.packageManager),
  ];
  const result = await options.runner.run(options.pm.bin, args, options.cwd, {
    stream: options.stream !== false,
  });
  if (result.code !== 0) {
    throw new BeefupError(
      formatRunFailure(
        `lockfile regeneration failed (${options.pm.bin} ${args.join(" ")})`,
        result
      )
    );
  }
}
