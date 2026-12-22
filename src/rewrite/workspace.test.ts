import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";

import { UpgradeModes } from "../config/types.js";
import { readJsonFile, writeJsonFile } from "../fsutil.js";
import type { PackageJson } from "../project/package-json.js";
import { LockfileNames, PackageManagers } from "../project/types.js";
import { lockfilePathFor, repinWorkspace, rewriteWorkspace } from "./workspace.js";

describe("repinWorkspace", () => {
  it("re-pins npm workspace packages from hoisted lockfile installs", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "beefup-repin-npm-"));
    try {
      await writeJsonFile(path.join(dir, "package.json"), {
        name: "root",
        workspaces: ["apps/*"],
        devDependencies: { "@wc/config": "^0.0.0" },
        overrides: { axios: "^1.18.1" },
      });
      await writeJsonFile(path.join(dir, "apps/web/package.json"), {
        name: "web",
        dependencies: { react: "^18.2.0" },
      });
      await writeFile(
        path.join(dir, LockfileNames.Npm),
        `${JSON.stringify({
          lockfileVersion: 3,
          packages: {
            "": { version: "1.0.0" },
            "apps/web": { version: "1.0.0" },
            "node_modules/react": { version: "18.3.1" },
            "node_modules/axios": { version: "1.19.0" },
            "node_modules/@wc/config": {
              resolved: "packages/config",
              link: true,
            },
            "packages/config": { name: "@wc/config", version: "0.0.0" },
          },
        })}\n`
      );

      await repinWorkspace(
        dir,
        lockfilePathFor(dir, LockfileNames.Npm),
        PackageManagers.Npm
      );

      const root = await readJsonFile<PackageJson>(path.join(dir, "package.json"));
      const web = await readJsonFile<PackageJson>(
        path.join(dir, "apps/web/package.json")
      );
      assert.equal(root.devDependencies?.["@wc/config"], "0.0.0");
      assert.equal(root.overrides?.axios, "1.19.0");
      assert.equal(web.dependencies?.react, "18.3.1");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("leaves overrides unchanged when preserveOverrides is set", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "beefup-repin-preserve-"));
    try {
      await writeJsonFile(path.join(dir, "package.json"), {
        name: "root",
        dependencies: { leftpad: "^1.0.0" },
        overrides: { axios: "^1.18.1" },
      });
      await writeFile(
        path.join(dir, LockfileNames.Npm),
        `${JSON.stringify({
          lockfileVersion: 3,
          packages: {
            "": { version: "1.0.0" },
            "node_modules/leftpad": { version: "1.3.0" },
            "node_modules/axios": { version: "1.19.0" },
          },
        })}\n`
      );

      await repinWorkspace(
        dir,
        lockfilePathFor(dir, LockfileNames.Npm),
        PackageManagers.Npm,
        { preserveOverrides: true }
      );

      const root = await readJsonFile<PackageJson>(path.join(dir, "package.json"));
      assert.equal(root.dependencies?.leftpad, "1.3.0");
      assert.equal(root.overrides?.axios, "^1.18.1");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("re-pins pnpm workspace packages from nested importer entries", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "beefup-repin-pnpm-"));
    try {
      await writeJsonFile(path.join(dir, "package.json"), {
        name: "root",
        private: true,
      });
      await writeFile(
        path.join(dir, "pnpm-workspace.yaml"),
        "packages:\n  - apps/*\n"
      );
      await writeJsonFile(path.join(dir, "apps/web/package.json"), {
        name: "web",
        dependencies: {
          react: "^18.2.0",
          "@workspace/ui": "workspace:*",
        },
      });
      await writeFile(
        path.join(dir, LockfileNames.Pnpm),
        `lockfileVersion: '9.0'
importers:
  apps/web:
    dependencies:
      react:
        specifier: ^18.2.0
        version: 18.3.1
      '@workspace/ui':
        specifier: workspace:*
        version: link:../../packages/ui
`
      );

      await repinWorkspace(
        dir,
        lockfilePathFor(dir, LockfileNames.Pnpm),
        PackageManagers.Pnpm
      );

      const web = await readJsonFile<PackageJson>(
        path.join(dir, "apps/web/package.json")
      );
      assert.equal(web.dependencies?.react, "18.3.1");
      assert.equal(web.dependencies?.["@workspace/ui"], "workspace:*");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("re-pins pnpm dependencies from the project document of a two-document lockfile", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "beefup-repin-pnpm12-"));
    try {
      await writeJsonFile(path.join(dir, "package.json"), {
        name: "demo",
        dependencies: { express: "^4.18.0" },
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
---
lockfileVersion: '9.0'
importers:
  .:
    dependencies:
      express:
        specifier: ^4.18.0
        version: 4.18.2
packages:
  express@4.18.2:
    version: 4.18.2
`
      );

      await repinWorkspace(
        dir,
        lockfilePathFor(dir, LockfileNames.Pnpm),
        PackageManagers.Pnpm
      );

      const pkg = await readJsonFile<PackageJson>(path.join(dir, "package.json"));
      assert.equal(pkg.dependencies?.express, "4.18.2");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("re-pins Yarn workspace packages and resolutions from yarn.lock", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "beefup-repin-yarn-"));
    try {
      await writeJsonFile(path.join(dir, "package.json"), {
        name: "root",
        workspaces: ["apps/*"],
        dependencies: { express: "^4.18.0" },
        resolutions: { lodash: "^4.17.21" },
      });
      await writeJsonFile(path.join(dir, "apps/web/package.json"), {
        name: "web",
        dependencies: { react: "^18.2.0" },
      });
      await writeFile(
        path.join(dir, LockfileNames.Yarn),
        `# This file is generated by running "yarn install" inside your project.
# Manual changes might be lost - proceed with caution!

__metadata:
  version: 10
  cacheKey: 10c0

"express@npm:^4.18.0":
  version: 4.18.2
  resolution: "express@npm:4.18.2"
  checksum: 10c0/7a1c0b6e4d2f8a9c1b3e5d7f9a0c2e4b6d8f0a1c3e5b7d9f1a3c5e7b9d0f2a4c8b1d3e5f7a9c0b2d4e6f8a0c1b3d5e7f9a0c2b4d6e8f0a1c3b5d7e9f0a2c4aaa
  languageName: node
  linkType: hard

"lodash@npm:^4.17.21":
  version: 4.17.21
  resolution: "lodash@npm:4.17.21"
  checksum: 10c0/8b2d1c7f5e3a9b0d2c4f6a8e0b1d3f5a7c9e1b3d5f7a9c0e2b4d6f8a0c1e3b5d9c2e4f6a8b0d1c3e5f7a9b0d2c4e6f8a0b1d3c5e7f9a0b2d4c6e8f0a1b3d5aaa
  languageName: node
  linkType: hard

"react@npm:^18.2.0":
  version: 18.3.1
  resolution: "react@npm:18.3.1"
  checksum: 10c0/9c3e2d8a6f4b0c1e3d5a7b9f1c2e4a6b8d0f2c4e6a8b0d1f3c5e7a9b0d2f4c6e0d3f5a7b9c1e2d4f6a8b0c1d3e5f7a9b0c2d4e6f8a0b1c3d5e7f9a0b2c4d6aaa
  languageName: node
  linkType: hard
`
      );

      await repinWorkspace(
        dir,
        lockfilePathFor(dir, LockfileNames.Yarn),
        PackageManagers.Yarn
      );

      const root = await readJsonFile<PackageJson>(path.join(dir, "package.json"));
      const web = await readJsonFile<PackageJson>(
        path.join(dir, "apps/web/package.json")
      );
      assert.equal(root.dependencies?.express, "4.18.2");
      assert.equal(root.resolutions?.lodash, "4.17.21");
      assert.equal(web.dependencies?.react, "18.3.1");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe("rewriteWorkspace", () => {
  it("rewrites override pins unless preserveOverrides is set", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "beefup-rewrite-ov-"));
    try {
      await writeJsonFile(path.join(dir, "package.json"), {
        name: "root",
        dependencies: { leftpad: "1.0.0" },
        overrides: { axios: "1.18.1" },
      });

      await rewriteWorkspace(dir, UpgradeModes.SameMajor);
      const eager = await readJsonFile<PackageJson>(path.join(dir, "package.json"));
      assert.equal(eager.dependencies?.leftpad, "^1.0.0");
      assert.equal(eager.overrides?.axios, "^1.18.1");

      await writeJsonFile(path.join(dir, "package.json"), {
        name: "root",
        dependencies: { leftpad: "1.0.0" },
        overrides: { axios: "1.18.1" },
      });
      await rewriteWorkspace(dir, UpgradeModes.SameMajor, {
        preserveOverrides: true,
      });
      const preserved = await readJsonFile<PackageJson>(
        path.join(dir, "package.json")
      );
      assert.equal(preserved.dependencies?.leftpad, "^1.0.0");
      assert.equal(preserved.overrides?.axios, "1.18.1");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
