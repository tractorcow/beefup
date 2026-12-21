import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import { DefaultPackageRoot } from "../config/types.js";
import {
  lockedVersionsFromPnpm,
  packagesFromPnpmDocuments,
  parsePnpmLockfile,
  parsePnpmLockfileDocuments,
  pnpmLockfileInstallInventory,
  resolvePnpmInstalledLockfile,
  resolvePnpmLockfile,
} from "./pnpm.js";

const fixtures = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  "../__tests__/fixtures"
);

describe("pnpm lockfile resolver", () => {
  it("extracts packages from a simple lockfile", async () => {
    const result = await resolvePnpmLockfile(path.join(fixtures, "pnpm-new.yaml"));
    assert.ok(result.dependencies.some((pkg) => pkg.name === "express" && pkg.version === "4.18.0"));
    assert.ok(result.devDependencies.some((pkg) => pkg.name === "lodash" && pkg.version === "4.17.21"));
  });

  it("reads locked versions from importers", async () => {
    const lock = parsePnpmLockfile(
      await readFile(path.join(fixtures, "pnpm-importers.yaml"), "utf8")
    );
    const locked = lockedVersionsFromPnpm(lock, DefaultPackageRoot);
    assert.equal(locked.get("express"), "4.18.2");
    assert.equal(locked.get("typescript"), "5.9.3");
    assert.equal(locked.has("next"), false);
  });

  it("reads locked versions from a nested workspace importer", async () => {
    const lock = parsePnpmLockfile(
      await readFile(path.join(fixtures, "pnpm-importers.yaml"), "utf8")
    );
    const locked = lockedVersionsFromPnpm(lock, "apps/web");
    assert.equal(locked.get("next"), "16.3.4");
    assert.equal(locked.get("react"), "19.2.8");
    assert.equal(locked.has("express"), false);
    assert.equal(locked.has("@workspace/ui"), false);
  });

  it("reads string importer versions from older pnpm lockfiles", () => {
    const lock = parsePnpmLockfile(`
lockfileVersion: '6.0'
importers:
  apps/web:
    dependencies:
      react: 18.2.0(nwsapi@2.2.0)
`);
    const locked = lockedVersionsFromPnpm(lock, "apps/web");
    assert.equal(locked.get("react"), "18.2.0");
  });

  it("parses a two-document lockfile and uses the last document as the project graph", async () => {
    const content = await readFile(path.join(fixtures, "pnpm-two-document.yaml"), "utf8");
    const documents = parsePnpmLockfileDocuments(content);
    assert.equal(documents.length, 2);
    const bootPnpm = documents[0]?.importers?.["."]?.packageManagerDependencies?.pnpm;
    assert.equal(typeof bootPnpm === "object" ? bootPnpm.version : bootPnpm, "12.30.1");

    const lock = parsePnpmLockfile(content);
    const locked = lockedVersionsFromPnpm(lock, DefaultPackageRoot);
    assert.equal(locked.get("express"), "4.18.2");
    assert.equal(locked.get("typescript"), "5.9.3");
    assert.equal(locked.has("pnpm"), false);
    assert.equal(lock.packages?.["express@4.18.2"]?.version, "4.18.2");
    assert.equal(lock.packages?.["pnpm@12.30.1"], undefined);
  });

  it("diffs the project document and inventories boot packages from every document", async () => {
    const filePath = path.join(fixtures, "pnpm-two-document.yaml");
    const project = await resolvePnpmLockfile(filePath);
    assert.ok(project.dependencies.some((pkg) => pkg.name === "express" && pkg.version === "4.18.2"));
    assert.ok(
      project.devDependencies.some((pkg) => pkg.name === "typescript" && pkg.version === "5.9.3")
    );
    assert.equal(
      [...project.dependencies, ...project.devDependencies].some((pkg) => pkg.name === "pnpm"),
      false
    );

    const installed = await resolvePnpmInstalledLockfile(filePath);
    const installedNames = [...installed.dependencies, ...installed.devDependencies].map(
      (pkg) => pkg.name
    );
    assert.ok(installedNames.includes("express"));
    assert.ok(installedNames.includes("pnpm"));
    assert.ok(installedNames.includes("@pnpm/plugin-example"));

    const documents = parsePnpmLockfileDocuments(await readFile(filePath, "utf8"));
    const packages = packagesFromPnpmDocuments(documents);
    assert.ok(packages["pnpm@12.30.1"]);
    assert.ok(packages["express@4.18.2"]);
    const inventory = pnpmLockfileInstallInventory(documents);
    const express = inventory.importers?.["."]?.dependencies?.express;
    assert.equal(typeof express === "object" ? express.version : express, "4.18.2");
    assert.ok(inventory.packages?.["pnpm@12.30.1"]);
    assert.ok(inventory.snapshots?.["@pnpm/plugin-example@1.2.3"]);
  });
});
