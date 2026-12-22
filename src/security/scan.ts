import { mkdtemp, readdir, readFile, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { stringify as stringifyYaml } from "yaml";

import { BeefupError } from "../errors.js";
import { copyFileTo, pathExists, removePath } from "../fsutil.js";
import {
  parsePnpmLockfileDocuments,
  pnpmLockfileInstallInventory,
} from "../lockfile/pnpm.js";
import { resolveCveLiteBin } from "../pm/cve-lite-bin.js";
import type { ProcessRunner, RunResult } from "../pm/runner.js";
import { LockfileNames, PackageManagers, type PackageManager } from "../project/types.js";
import { mergeFindings, type SecurityFinding } from "./classify.js";
import { parseCveLiteJson } from "./cve-lite.js";
import { parseNpmAuditJson } from "./npm-audit.js";
import { isYarnAuditPayload, parseYarnAuditJson } from "./yarn-audit.js";

/** Manifest copied into a temporary cve-lite scan root. */
const ScanManifestNames = {
  PackageJson: "package.json",
  PnpmWorkspace: "pnpm-workspace.yaml",
} as const;

/** Yarn Berry audit CLI tokens. */
export const YarnAuditCli = {
  Npm: "npm",
  Audit: "audit",
  Json: "--json",
  All: "--all",
  Recursive: "--recursive",
} as const;

/** Yarn Berry audit argv: all workspaces, including transitive packages. */
export const YarnAuditArgv = [
  YarnAuditCli.Npm,
  YarnAuditCli.Audit,
  YarnAuditCli.Json,
  YarnAuditCli.All,
  YarnAuditCli.Recursive,
] as const;

/**
 * Leaves the original scan root in place when no temporary inventory is needed.
 */
async function keepScanRoot(): Promise<void> {}

/** Filename prefix cve-lite writes when invoked with `--json`. */
const CveLiteScanFilePrefix = "cve-lite-scan-";

/**
 * True when `raw` parses as JSON (object or array).
 */
function isJsonPayload(raw: string): boolean {
  const trimmed = raw.trim();
  if (!trimmed) {
    return false;
  }
  try {
    JSON.parse(trimmed);
    return true;
  } catch {
    return false;
  }
}

/**
 * Returns a short preview of scanner output for error messages.
 */
function outputSnippet(raw: string): string {
  const trimmed = raw.trim().replace(/\s+/g, " ");
  if (trimmed.length <= 200) {
    return trimmed || "(empty)";
  }
  return `${trimmed.slice(0, 200)}…`;
}

/**
 * Reads cve-lite `--json` output from stdout/stderr, or from the scan file it
 * writes to cwd (`cve-lite-scan-*.json`) because the CLI does not print JSON.
 */
async function readCveLiteJsonPayload(
  cwd: string,
  result: RunResult
): Promise<string> {
  const printed = result.stdout || result.stderr;
  if (isJsonPayload(printed)) {
    return printed;
  }
  const names = (await readdir(cwd)).filter(
    (name) => name.startsWith(CveLiteScanFilePrefix) && name.endsWith(".json")
  );
  names.sort();
  const latest = names[names.length - 1];
  if (!latest) {
    throw new BeefupError(
      `cve-lite --json produced no JSON (output: ${outputSnippet(printed)})`
    );
  }
  return readFile(path.join(cwd, latest), "utf8");
}

/**
 * Builds a cve-lite scan root whose pnpm lockfile unions boot and project packages.
 * Single-document lockfiles and npm projects scan the original tree.
 */
async function prepareCveLiteScanRoot(
  projectRoot: string,
  packageManager: PackageManager
): Promise<{ root: string; cleanup: () => Promise<void> }> {
  if (packageManager !== PackageManagers.Pnpm) {
    return { root: projectRoot, cleanup: keepScanRoot };
  }
  const lockfilePath = path.join(projectRoot, LockfileNames.Pnpm);
  if (!(await pathExists(lockfilePath))) {
    return { root: projectRoot, cleanup: keepScanRoot };
  }
  const documents = parsePnpmLockfileDocuments(await readFile(lockfilePath, "utf8"));
  if (documents.length < 2) {
    return { root: projectRoot, cleanup: keepScanRoot };
  }

  const scanRoot = await mkdtemp(path.join(os.tmpdir(), "beefup-cve-lock-"));
  try {
    const packageJson = path.join(projectRoot, ScanManifestNames.PackageJson);
    if (await pathExists(packageJson)) {
      await copyFileTo(packageJson, path.join(scanRoot, ScanManifestNames.PackageJson));
    }
    const workspaceYaml = path.join(projectRoot, ScanManifestNames.PnpmWorkspace);
    if (await pathExists(workspaceYaml)) {
      await copyFileTo(
        workspaceYaml,
        path.join(scanRoot, ScanManifestNames.PnpmWorkspace)
      );
    }
    await writeFile(
      path.join(scanRoot, LockfileNames.Pnpm),
      stringifyYaml(pnpmLockfileInstallInventory(documents)),
      "utf8"
    );
  } catch (error) {
    await removePath(scanRoot);
    throw error;
  }
  return {
    root: scanRoot,
    /**
     * Removes the temporary cve-lite scan root after the scan finishes.
     */
    cleanup: async () => {
      await removePath(scanRoot);
    },
  };
}

/**
 * Runs cve-lite against `projectRoot` with cwd isolated so scan files are not
 * written into the live or staged tree.
 */
async function scanWithCveLite(
  projectRoot: string,
  runner: ProcessRunner
): Promise<SecurityFinding[]> {
  const cveBin = await resolveCveLiteBin();
  const tmp = await mkdtemp(path.join(os.tmpdir(), "beefup-cve-"));
  try {
    const result = await runner.run(cveBin, [projectRoot, "--json"], tmp);
    const raw = await readCveLiteJsonPayload(tmp, result);
    return parseCveLiteJson(raw);
  } finally {
    await removePath(tmp);
  }
}

/**
 * Audit argv for the project's package manager.
 * Yarn Berry uses `yarn npm audit` across workspaces and transitive installs.
 */
function auditCommandArgs(packageManager: PackageManager): string[] {
  if (packageManager === PackageManagers.Npm) {
    return ["audit", "--json", "--package-lock-only"];
  }
  if (packageManager === PackageManagers.Yarn) {
    return [...YarnAuditArgv];
  }
  return ["audit", "--json"];
}

/**
 * Runs npm/pnpm/Yarn audit and cve-lite against a project root and merges findings.
 */
export async function scanProject(options: {
  root: string;
  packageManager: PackageManager;
  pmBin: string;
  prefixArgs: string[];
  runner: ProcessRunner;
}): Promise<SecurityFinding[]> {
  const projectRoot = path.resolve(options.root);
  const auditArgs = [...options.prefixArgs, ...auditCommandArgs(options.packageManager)];
  const audit = await options.runner.run(options.pmBin, auditArgs, projectRoot);
  const auditRaw = audit.stdout || audit.stderr;
  const yarnAudit = options.packageManager === PackageManagers.Yarn;
  if (yarnAudit) {
    if (!isYarnAuditPayload(auditRaw)) {
      throw new BeefupError(
        `audit --json did not return JSON (output: ${outputSnippet(auditRaw)})`
      );
    }
  } else if (auditRaw.trim() && !isJsonPayload(auditRaw)) {
    throw new BeefupError(
      `audit --json did not return JSON (output: ${outputSnippet(auditRaw)})`
    );
  }
  const auditFindings = yarnAudit
    ? parseYarnAuditJson(auditRaw)
    : parseNpmAuditJson(auditRaw);

  const cveRoot = await prepareCveLiteScanRoot(
    projectRoot,
    options.packageManager
  );
  let cveFindings: SecurityFinding[] = [];
  try {
    cveFindings = await scanWithCveLite(cveRoot.root, options.runner);
  } catch (error) {
    if (error instanceof BeefupError) {
      throw error;
    }
    throw new BeefupError(
      `cve-lite scan failed: ${error instanceof Error ? error.message : String(error)}`
    );
  } finally {
    await cveRoot.cleanup();
  }

  return mergeFindings([...auditFindings, ...cveFindings]);
}
