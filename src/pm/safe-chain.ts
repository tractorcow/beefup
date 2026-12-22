import { execFile as execFileCallback } from "node:child_process";
import { promisify } from "node:util";

import { CliOptionFlags } from "../config/types.js";
import { BeefupError } from "../errors.js";
import { getLogger } from "../log.js";
import {
  MinimumPackageManagerMajors,
  PackageManagers,
  type PackageManager,
} from "../project/types.js";

const execFile = promisify(execFileCallback);

/** PATH binary names used to locate Aikido Safe Chain wrappers. */
export const SafeChainBins = {
  Wrapper: "safe-chain",
  AikidoNpm: "aikido-npm",
  AikidoPnpm: "aikido-pnpm",
  AikidoYarn: "aikido-yarn",
} as const;

/**
 * Safe Chain CLI flags Beefup passes so wrapper status lines do not pollute
 * machine-readable package-manager output (e.g. `audit --json`).
 */
export const SafeChainCliFlags = {
  LoggingSilent: "--safe-chain-logging=silent",
} as const;

/** Package-manager binary and extra argv prefix used for lockfile and install commands. */
export interface ProtectedPm {
  bin: string;
  prefixArgs: string[];
}

/** Options for resolving the package-manager binary Beefup will invoke. */
export interface ResolveProtectedPmOptions {
  /** When true, skip Safe Chain and use npm/pnpm/Yarn directly. */
  noSafeChain?: boolean;
}

/** Aikido wrapper binary for each supported package manager. */
const AikidoBins: Record<PackageManager, string> = {
  [PackageManagers.Npm]: SafeChainBins.AikidoNpm,
  [PackageManagers.Pnpm]: SafeChainBins.AikidoPnpm,
  [PackageManagers.Yarn]: SafeChainBins.AikidoYarn,
};

/**
 * Returns the Aikido Safe Chain wrapper binary name for a package manager.
 */
export function aikidoBinName(packageManager: PackageManager): string {
  return AikidoBins[packageManager];
}

/**
 * Resolves an executable on PATH via `which`, or undefined when missing.
 */
async function which(bin: string): Promise<string | undefined> {
  getLogger().debug(`which ${bin}`);
  try {
    const { stdout } = await execFile("which", [bin], { encoding: "utf8" });
    const resolved = stdout.trim();
    return resolved.length > 0 ? resolved : undefined;
  } catch {
    return undefined;
  }
}

/** Avoids repeating the unprotected-install warning for every package root. */
let announcedUnprotectedPm = false;

/**
 * Warns once per process when Beefup will invoke npm, pnpm, or Yarn without Safe Chain.
 * The notice is written even at quiet, because that is the only signal the bypass is on.
 */
function warnUnprotectedPm(): void {
  if (announcedUnprotectedPm) {
    return;
  }
  announcedUnprotectedPm = true;
  getLogger().warnAlways(
    `Safe Chain is disabled (${CliOptionFlags.NoSafeChain}); lockfile updates and installs run through unprotected npm/pnpm/yarn`
  );
}

/**
 * Forgets that the unprotected package-manager warning was already printed.
 * Tests call this so a later bypass can assert the warning again.
 */
export function resetUnprotectedPmWarning(): void {
  announcedUnprotectedPm = false;
}

/**
 * Locates a Safe Chain–protected package manager binary and prefix args.
 * With `noSafeChain`, uses the raw npm/pnpm/Yarn binary instead of requiring a wrapper.
 * Protected wrappers always get `--safe-chain-logging=silent` so status banners
 * do not break JSON parsing of commands such as `audit --json`.
 */
export async function resolveProtectedPm(
  packageManager: PackageManager,
  options: ResolveProtectedPmOptions = {}
): Promise<ProtectedPm> {
  if (options.noSafeChain) {
    warnUnprotectedPm();
    const pm = await resolveRawPm(packageManager);
    getLogger().debug(`using unprotected ${pm.bin}`);
    return pm;
  }

  const aikido = await which(aikidoBinName(packageManager));
  if (aikido) {
    getLogger().info(`using ${aikido}`);
    return { bin: aikido, prefixArgs: [SafeChainCliFlags.LoggingSilent] };
  }

  const safeChain = await which(SafeChainBins.Wrapper);
  if (safeChain) {
    getLogger().info(`using ${safeChain} ${packageManager}`);
    return {
      bin: safeChain,
      prefixArgs: [packageManager, SafeChainCliFlags.LoggingSilent],
    };
  }

  throw new BeefupError(
    `Safe-chain is not enabled: neither ${aikidoBinName(packageManager)} nor ${SafeChainBins.Wrapper} was found on PATH. Install Aikido Safe Chain and ensure it wraps ${packageManager}, or pass ${CliOptionFlags.NoSafeChain} to bypass.`
  );
}

/**
 * Resolves the raw npm, pnpm, or Yarn binary on PATH (no Safe Chain wrapper).
 */
async function resolveRawPm(packageManager: PackageManager): Promise<ProtectedPm> {
  const raw = await which(packageManager);
  if (!raw) {
    throw new BeefupError(`${packageManager} was not found on PATH`);
  }
  return { bin: raw, prefixArgs: [] };
}

/**
 * Parses the major version number from a package manager `--version` output.
 */
function parseMajorVersion(raw: string): number | undefined {
  const match = raw.trim().match(/(\d+)\./);
  if (!match) {
    return undefined;
  }
  return Number.parseInt(match[1], 10);
}

/**
 * Reads `--version` from a resolved package-manager binary.
 */
async function readPmVersion(pm: ProtectedPm): Promise<string> {
  const { stdout, stderr } = await execFile(pm.bin, [...pm.prefixArgs, "--version"], {
    encoding: "utf8",
  });
  return `${stdout}\n${stderr}`;
}

/**
 * Asserts that the resolved npm binary reports major version 12 or higher.
 */
export async function assertNpmVersion(pm: ProtectedPm): Promise<void> {
  const raw = await readPmVersion(pm);
  const major = parseMajorVersion(raw);
  if (major === undefined) {
    throw new BeefupError(`could not parse npm version from: ${raw.trim()}`);
  }
  if (major < MinimumPackageManagerMajors.Npm) {
    throw new BeefupError(
      `npm ${MinimumPackageManagerMajors.Npm}+ is required (got ${raw.trim().split("\n").pop()})`
    );
  }
}

/**
 * Asserts that the resolved Yarn binary is Berry (major 2 or higher).
 * Classic Yarn 1 cannot regenerate a lockfile without installing packages.
 */
export async function assertYarnVersion(pm: ProtectedPm): Promise<void> {
  const raw = await readPmVersion(pm);
  const major = parseMajorVersion(raw);
  if (major === undefined) {
    throw new BeefupError(`could not parse yarn version from: ${raw.trim()}`);
  }
  if (major < MinimumPackageManagerMajors.Yarn) {
    throw new BeefupError(
      `yarn ${MinimumPackageManagerMajors.Yarn}+ is required (got ${raw.trim().split("\n").pop()})`
    );
  }
}

/**
 * Asserts the resolved package manager meets Beefup's version floor.
 * pnpm has no extra major check beyond Safe Chain resolution.
 */
export async function assertPackageManagerVersion(
  pm: ProtectedPm,
  packageManager: PackageManager
): Promise<void> {
  if (packageManager === PackageManagers.Npm) {
    await assertNpmVersion(pm);
    return;
  }
  if (packageManager === PackageManagers.Yarn) {
    await assertYarnVersion(pm);
  }
}
