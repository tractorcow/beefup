import assert from "node:assert/strict";
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";

import { parse as parseYaml } from "yaml";

import { BeefupError } from "../errors.js";
import { writeJsonFile } from "../fsutil.js";
import type { ProcessRunner } from "../pm/runner.js";
import { LockfileNames, PackageManagers } from "../project/types.js";
import { SecuritySources } from "./classify.js";
import { urlForGhsa } from "./refs.js";
import { scanProject } from "./scan.js";

/**
 * Builds a ProcessRunner that returns pnpm-style audit JSON and writes a
 * cve-lite scan file into cwd (the CLI does not print JSON to stdout).
 */
function fileBackedRunner(): ProcessRunner {
  return {
    async run(_bin, args, cwd) {
      if (args.includes("audit")) {
        return {
          stdout: JSON.stringify({
            advisories: {
              "1123526": {
                id: 1123526,
                title: "vite: server.fs.deny bypass",
                module_name: "vite",
                severity: "high",
                github_advisory_id: "GHSA-fx2h-pf6j-xcff",
                url: urlForGhsa("GHSA-fx2h-pf6j-xcff"),
                findings: [{ version: "7.3.2" }],
              },
            },
          }),
          stderr: "",
          code: 1,
        };
      }
      const filename = "cve-lite-scan-2026-01-01T00-00-00.json";
      await writeFile(
        path.join(cwd, filename),
        JSON.stringify({
          findings: [
            {
              package: "qs",
              version: "6.15.2",
              severity: "medium",
              vulnerabilities: [
                {
                  id: "GHSA-x5fp-wj9c-mxmx",
                  aliases: ["CVE-2026-1"],
                  summary: "qs issue",
                  severity: "medium",
                },
              ],
            },
          ],
        })
      );
      return { stdout: `JSON saved to ${filename}\n`, stderr: "", code: 0 };
    },
  };
}

describe("scanProject", () => {
  it("parses pnpm advisories JSON and cve-lite scan files written to cwd", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "beefup-scan-"));
    const findings = await scanProject({
      root: dir,
      packageManager: PackageManagers.Pnpm,
      pmBin: "pnpm",
      prefixArgs: [],
      runner: fileBackedRunner(),
    });
    const ids = findings.map((item) => item.id).sort();
    assert.deepEqual(ids, ["GHSA-fx2h-pf6j-xcff", "GHSA-x5fp-wj9c-mxmx"]);
  });

  it("records both scanners when audit and cve-lite share an id", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "beefup-scan-"));
    const runner: ProcessRunner = {
      async run(_bin, args, cwd) {
        if (args.includes("audit")) {
          return {
            stdout: JSON.stringify({
              advisories: {
                "1123526": {
                  id: 1123526,
                  title: "vite: server.fs.deny bypass",
                  module_name: "vite",
                  severity: "high",
                  github_advisory_id: "GHSA-fx2h-pf6j-xcff",
                  url: urlForGhsa("GHSA-fx2h-pf6j-xcff"),
                  findings: [{ version: "7.3.2" }],
                },
              },
            }),
            stderr: "",
            code: 1,
          };
        }
        const filename = "cve-lite-scan-2026-01-01T00-00-00.json";
        await writeFile(
          path.join(cwd, filename),
          JSON.stringify({
            findings: [
              {
                package: "vite",
                version: "7.3.2",
                severity: "high",
                vulnerabilities: [
                  {
                    id: "GHSA-fx2h-pf6j-xcff",
                    aliases: ["CVE-2026-53571"],
                    summary: "vite: server.fs.deny bypass",
                    severity: "high",
                  },
                ],
              },
            ],
          })
        );
        return { stdout: `JSON saved to ${filename}\n`, stderr: "", code: 0 };
      },
    };
    const findings = await scanProject({
      root: dir,
      packageManager: PackageManagers.Pnpm,
      pmBin: "pnpm",
      prefixArgs: [],
      runner,
    });
    assert.equal(findings.length, 1);
    assert.equal(findings[0]?.id, "GHSA-fx2h-pf6j-xcff");
    assert.deepEqual(findings[0]?.sources, [
      SecuritySources.NpmAudit,
      SecuritySources.CveLite,
    ]);
  });

  it("gives cve-lite a lockfile that unions boot and project packages", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "beefup-scan-pnpm12-"));
    await writeJsonFile(path.join(dir, "package.json"), {
      name: "demo",
      version: "1.0.0",
    });
    await writeFile(
      path.join(dir, LockfileNames.Pnpm),
      `---
lockfileVersion: '9.0'
importers:
  .:
    packageManagerDependencies:
      pnpm:
        specifier: 12.30.1
        version: 12.30.1
packages:
  pnpm@12.30.1:
    version: 12.30.1
snapshots:
  pnpm@12.30.1: {}
---
lockfileVersion: '9.0'
importers:
  .:
    dependencies:
      leftpad:
        specifier: 1.0.0
        version: 1.0.0
packages:
  leftpad@1.0.0:
    version: 1.0.0
snapshots:
  leftpad@1.0.0: {}
`
    );

    let scannedLock: Record<string, unknown> | undefined;
    const runner: ProcessRunner = {
      async run(_bin, args, cwd) {
        if (args.includes("audit")) {
          return { stdout: '{"vulnerabilities":{}}', stderr: "", code: 0 };
        }
        const scanRoot = args[0];
        assert.ok(scanRoot);
        scannedLock = parseYaml(
          await readFile(path.join(scanRoot, LockfileNames.Pnpm), "utf8")
        ) as Record<string, unknown>;
        const filename = "cve-lite-scan-2026-01-01T00-00-00.json";
        await writeFile(path.join(cwd, filename), JSON.stringify({ findings: [] }));
        return { stdout: `JSON saved to ${filename}\n`, stderr: "", code: 0 };
      },
    };

    await scanProject({
      root: dir,
      packageManager: PackageManagers.Pnpm,
      pmBin: "pnpm",
      prefixArgs: [],
      runner,
    });

    const packages = scannedLock?.packages as Record<string, unknown> | undefined;
    const snapshots = scannedLock?.snapshots as Record<string, unknown> | undefined;
    assert.ok(packages?.["pnpm@12.30.1"]);
    assert.ok(packages?.["leftpad@1.0.0"]);
    assert.ok(snapshots?.["pnpm@12.30.1"]);
    assert.ok(snapshots?.["leftpad@1.0.0"]);
  });

  it("parses Yarn Berry NDJSON audit output", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "beefup-scan-yarn-"));
    const runner: ProcessRunner = {
      async run(_bin, args, cwd) {
        if (args.includes("audit")) {
          return {
            stdout:
              '{"value":"nth-check","children":{"ID":1093882,"Issue":"nth-check issue","URL":"https://github.com/advisories/GHSA-rp65-9cf3-cjxr","Severity":"high","Tree Versions":["1.0.2"]}}\n',
            stderr: "",
            code: 1,
          };
        }
        const filename = "cve-lite-scan-2026-01-01T00-00-00.json";
        await writeFile(path.join(cwd, filename), JSON.stringify({ findings: [] }));
        return { stdout: `JSON saved to ${filename}\n`, stderr: "", code: 0 };
      },
    };
    const findings = await scanProject({
      root: dir,
      packageManager: PackageManagers.Yarn,
      pmBin: "yarn",
      prefixArgs: [],
      runner,
    });
    assert.equal(findings[0]?.id, "GHSA-rp65-9cf3-cjxr");
  });

  it("throws when audit --json prints non-JSON text", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "beefup-scan-"));
    const runner: ProcessRunner = {
      async run(_bin, args) {
        if (args.includes("audit")) {
          return { stdout: "audit failed: network error", stderr: "", code: 1 };
        }
        return { stdout: "[]", stderr: "", code: 0 };
      },
    };
    await assert.rejects(
      () =>
        scanProject({
          root: dir,
          packageManager: PackageManagers.Pnpm,
          pmBin: "pnpm",
          prefixArgs: [],
          runner,
        }),
      BeefupError
    );
  });
});
