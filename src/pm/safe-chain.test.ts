import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { withIsolatedPathStubs } from "../__tests__/with-safe-chain-stubs.js";
import { CliOptionFlags, LogLevels } from "../config/types.js";
import { BeefupError } from "../errors.js";
import { createLogger, getLogger, setLogger } from "../log.js";
import { PackageManagers } from "../project/types.js";
import { YarnInstallFlags } from "./install.js";
import {
  aikidoBinName,
  resetUnprotectedPmWarning,
  resolveProtectedPm,
  SafeChainBins,
  SafeChainCliFlags,
} from "./safe-chain.js";
import { lockfileUpdateArgs } from "./update.js";

describe("safe-chain helpers", () => {
  it("uses aikido binaries, not raw npm/pnpm", () => {
    assert.equal(aikidoBinName(PackageManagers.Npm), SafeChainBins.AikidoNpm);
    assert.equal(aikidoBinName(PackageManagers.Pnpm), SafeChainBins.AikidoPnpm);
    assert.equal(aikidoBinName(PackageManagers.Yarn), SafeChainBins.AikidoYarn);
  });

  it("fails when the aikido binary is not on PATH", async () => {
    const previous = process.env.PATH;
    process.env.PATH = "/tmp/beefup-empty-path";
    try {
      await assert.rejects(
        () => resolveProtectedPm(PackageManagers.Pnpm),
        (error: unknown) => {
          assert.ok(error instanceof BeefupError);
          assert.match(error.message, /Safe-chain is not enabled/);
          assert.match(error.message, new RegExp(CliOptionFlags.NoSafeChain));
          return true;
        }
      );
    } finally {
      process.env.PATH = previous;
    }
  });

  it("does not fall back to raw pnpm when Safe Chain is missing", async () => {
    await withIsolatedPathStubs([PackageManagers.Pnpm], async () => {
      await assert.rejects(() => resolveProtectedPm(PackageManagers.Pnpm), (error: unknown) => {
        assert.ok(error instanceof BeefupError);
        assert.match(error.message, /Safe-chain is not enabled/);
        return true;
      });
    });
  });

  it("passes silent logging when resolving aikido wrappers", async () => {
    await withIsolatedPathStubs([SafeChainBins.AikidoPnpm], async () => {
      const pm = await resolveProtectedPm(PackageManagers.Pnpm);
      assert.match(pm.bin, new RegExp(`${SafeChainBins.AikidoPnpm}$`));
      assert.deepEqual(pm.prefixArgs, [SafeChainCliFlags.LoggingSilent]);
    });
  });

  it("passes silent logging when resolving the safe-chain wrapper", async () => {
    await withIsolatedPathStubs([SafeChainBins.Wrapper], async () => {
      const pm = await resolveProtectedPm(PackageManagers.Npm);
      assert.match(pm.bin, new RegExp(`${SafeChainBins.Wrapper}$`));
      assert.deepEqual(pm.prefixArgs, [
        PackageManagers.Npm,
        SafeChainCliFlags.LoggingSilent,
      ]);
    });
  });

  it("warns once when Safe Chain is bypassed, even at quiet", async () => {
    resetUnprotectedPmWarning();
    const lines: string[] = [];
    const previous = getLogger();
    setLogger(
      createLogger({
        level: LogLevels.Quiet,
        write: (line) => {
          lines.push(line);
        },
      })
    );
    try {
      await withIsolatedPathStubs([PackageManagers.Pnpm], async () => {
        await resolveProtectedPm(PackageManagers.Pnpm, { noSafeChain: true });
        await resolveProtectedPm(PackageManagers.Pnpm, { noSafeChain: true });
      });
    } finally {
      setLogger(previous);
    }
    assert.equal(lines.length, 1);
    assert.match(lines[0] ?? "", /Safe Chain is disabled/);
    assert.match(lines[0] ?? "", new RegExp(CliOptionFlags.NoSafeChain));
  });

  it("uses the raw package manager when noSafeChain is set", async () => {
    await withIsolatedPathStubs([PackageManagers.Pnpm], async () => {
      const pm = await resolveProtectedPm(PackageManagers.Pnpm, { noSafeChain: true });
      assert.match(pm.bin, /pnpm$/);
      assert.deepEqual(pm.prefixArgs, []);
    });
  });

  it("fails noSafeChain when the raw package manager is missing", async () => {
    await withIsolatedPathStubs([], async () => {
      await assert.rejects(
        () => resolveProtectedPm(PackageManagers.Pnpm, { noSafeChain: true }),
        (error: unknown) => {
          assert.ok(error instanceof BeefupError);
          assert.match(error.message, new RegExp(`${PackageManagers.Pnpm} was not found on PATH`));
          return true;
        }
      );
    });
  });
});

describe("lockfileUpdateArgs", () => {
  it("never installs packages or runs scripts", () => {
    assert.deepEqual(lockfileUpdateArgs(PackageManagers.Npm), [
      "update",
      "--package-lock-only",
      "--ignore-scripts",
    ]);
    assert.deepEqual(lockfileUpdateArgs(PackageManagers.Pnpm), [
      "update",
      "--lockfile-only",
      "--ignore-scripts",
      "--no-save",
    ]);
    assert.deepEqual(lockfileUpdateArgs(PackageManagers.Yarn), [
      "install",
      YarnInstallFlags.ModeUpdateLockfile,
    ]);
  });
});
