import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import { writeJsonFile } from "../fsutil.js";
import { LockfileNames } from "../project/types.js";
import {
  lockedVersionsFromYarn,
  parseYarnLockfile,
  resolveYarnLockfile,
  yarnEntryPackage,
} from "./yarn.js";

const fixtures = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  "../__tests__/fixtures"
);

/**
 * Berry lockfile fixtures covering Yarn 3 through the current Yarn 4 format.
 * Yarn 3 writes bare dependency ranges and unprefixed checksums; Yarn 4+
 * prefixes ranges with `npm:` and checksums with the cacheKey.
 */
const BerryLockfileFixtures = {
  Yarn3: {
    file: "yarn-v6.lock",
    version: 6,
    express: "4.18.0",
    cacheKey: "8",
    acceptsRange: "^1.3.8",
    checksumPrefix: "",
  },
  Yarn4: {
    file: "yarn-v8.lock",
    version: 8,
    express: "4.18.0",
    cacheKey: "10c0",
    acceptsRange: "npm:^1.3.8",
    checksumPrefix: "10c0/",
  },
  Yarn414: {
    file: "yarn-v9.lock",
    version: 9,
    express: "4.18.2",
    cacheKey: "10c0",
    acceptsRange: "npm:^1.3.8",
    checksumPrefix: "10c0/",
  },
  Latest: {
    file: "yarn-v10.lock",
    version: 10,
    express: "4.18.2",
    cacheKey: "10c0",
    acceptsRange: "npm:^1.3.8",
    checksumPrefix: "10c0/",
  },
} as const;

/**
 * Writes a Yarn workspace that matches the Berry lockfile fixtures.
 */
async function seedYarnWorkspace(dir: string, lockfileName: string): Promise<void> {
  await writeJsonFile(path.join(dir, "package.json"), {
    name: "root",
    workspaces: ["apps/*"],
    dependencies: {
      express: "^4.18.0",
      "@scope/pkg": "^1.2.0",
    },
    devDependencies: { debug: "^4.3.4" },
  });
  await writeJsonFile(path.join(dir, "apps/web/package.json"), {
    name: "web",
    dependencies: { react: "^18.2.0" },
  });
  await writeFile(
    path.join(dir, LockfileNames.Yarn),
    await readFile(path.join(fixtures, lockfileName), "utf8")
  );
}

/**
 * Asserts a resolved Yarn tree classifies production, development, scoped,
 * and workspace packages from one Berry lockfile fixture.
 */
function assertBerryResolution(
  result: Awaited<ReturnType<typeof resolveYarnLockfile>>,
  expressVersion: string
): void {
  assert.ok(
    result.dependencies.some(
      (pkg) => pkg.name === "express" && pkg.version === expressVersion
    )
  );
  assert.ok(
    result.dependencies.some(
      (pkg) => pkg.name === "accepts" && pkg.version === "1.3.8"
    )
  );
  assert.ok(
    result.dependencies.some(
      (pkg) => pkg.name === "@scope/pkg" && pkg.version === "1.2.3"
    )
  );
  assert.ok(
    result.dependencies.some(
      (pkg) => pkg.name === "react" && pkg.version === "18.3.1"
    )
  );
  assert.equal(
    result.dependencies.some((pkg) => pkg.name === "web"),
    false
  );
  assert.ok(
    result.devDependencies.some(
      (pkg) => pkg.name === "debug" && pkg.version === "4.3.4"
    )
  );
  assert.ok(
    result.devDependencies.some(
      (pkg) => pkg.name === "ms" && pkg.version === "2.1.2"
    )
  );
  assert.equal(
    result.dependencies.some((pkg) => pkg.name === "debug" || pkg.name === "ms"),
    false
  );
}

describe("yarn lockfile resolver", () => {
  for (const fixture of Object.values(BerryLockfileFixtures)) {
    it(`parses Yarn Berry lockfile metadata version ${fixture.version}`, async () => {
      const raw = await readFile(path.join(fixtures, fixture.file), "utf8");
      const lock = parseYarnLockfile(raw);
      assert.equal(lock.version, fixture.version);
      assert.match(raw, new RegExp(`cacheKey: ${fixture.cacheKey}\\b`));
      if (fixture.checksumPrefix) {
        assert.match(
          raw,
          new RegExp(`checksum: ${fixture.checksumPrefix}[0-9a-f]{128}`)
        );
      } else {
        assert.match(raw, /checksum: [0-9a-f]{128}/);
        assert.doesNotMatch(raw, /checksum: [0-9a-z]+\//);
      }
      const expressKey = "express@npm:^4.17.0, express@npm:^4.18.0";
      const express = lock.entries[expressKey];
      assert.ok(express);
      assert.equal(yarnEntryPackage(expressKey, express)?.version, fixture.express);
      assert.equal(express.dependencies?.accepts, fixture.acceptsRange);
    });

    it(`resolves Yarn Berry lockfile metadata version ${fixture.version}`, async () => {
      const dir = await mkdtemp(path.join(os.tmpdir(), "beefup-yarn-berry-"));
      try {
        await seedYarnWorkspace(dir, fixture.file);
        const result = await resolveYarnLockfile(
          path.join(dir, LockfileNames.Yarn)
        );
        assertBerryResolution(result, fixture.express);
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    });

    it(`reads locked versions from Berry lockfile metadata version ${fixture.version}`, async () => {
      const lock = parseYarnLockfile(
        await readFile(path.join(fixtures, fixture.file), "utf8")
      );
      const root = lockedVersionsFromYarn(lock, {
        dependencies: {
          express: "^4.18.0",
          "@scope/pkg": "^1.2.0",
        },
        devDependencies: { debug: "^4.3.4" },
      });
      assert.equal(root.get("express"), fixture.express);
      assert.equal(root.get("@scope/pkg"), "1.2.3");
      assert.equal(root.get("debug"), "4.3.4");
      const web = lockedVersionsFromYarn(lock, {
        dependencies: { react: "^18.2.0" },
      });
      assert.equal(web.get("react"), "18.3.1");
      assert.equal(web.has("express"), false);
    });
  }

  it("parses a Classic lockfile and reads direct locked versions", async () => {
    const lock = parseYarnLockfile(
      await readFile(path.join(fixtures, "yarn-classic.lock"), "utf8")
    );
    assert.equal(lock.version, 1);
    const locked = lockedVersionsFromYarn(lock, {
      dependencies: { express: "^4.18.0" },
      devDependencies: { lodash: "^4.17.21" },
    });
    assert.equal(locked.get("express"), "4.18.0");
    assert.equal(locked.get("lodash"), "4.17.21");
  });

  it("resolves a Classic lockfile using neighbouring package.json files", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "beefup-yarn-classic-"));
    try {
      await writeJsonFile(path.join(dir, "package.json"), {
        name: "root",
        dependencies: { express: "^4.18.0" },
        devDependencies: { lodash: "^4.17.21" },
      });
      await writeFile(
        path.join(dir, LockfileNames.Yarn),
        await readFile(path.join(fixtures, "yarn-classic.lock"), "utf8")
      );
      const result = await resolveYarnLockfile(
        path.join(dir, LockfileNames.Yarn)
      );
      assert.ok(
        result.dependencies.some(
          (pkg) => pkg.name === "express" && pkg.version === "4.18.0"
        )
      );
      assert.ok(
        result.dependencies.some(
          (pkg) => pkg.name === "accepts" && pkg.version === "1.3.8"
        )
      );
      assert.ok(
        result.devDependencies.some(
          (pkg) => pkg.name === "lodash" && pkg.version === "4.17.21"
        )
      );
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
