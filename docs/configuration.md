# Configuration

Beefup uses one config schema everywhere. The same object can live in:

- `.beefup.json` at `--dir`, or the git root when `--dir` has no `.beefup.json` (so a repo with no root `package.json` can still configure Beefup)
- `package.json` under the `beefup` key
- `pnpm-workspace.yaml` under the `beefup` key

Later sources win on conflict:

1. Built-in defaults
2. Repo `.beefup.json`
3. Repo `package.json#beefup`
4. Repo `pnpm-workspace.yaml#beefup`
5. The package being upgraded: `package.json#beefup`
6. That package’s `pnpm-workspace.yaml#beefup`
7. CLI flags for the same fields. `--mode`, `--strategy`, `--format`, `--package-root`, and `--log-level` (also `--quiet`, `--verbose`, `--debug`) replace the configured value. `--preserve-overrides` forces that option on. `--no-safe-chain` and `--quiet-pm` are invocation-only (see below).

When the package root is `.`, the repo and package files are the same path and are not applied twice.

## Schema

```json
{
  "mode": "same-major",
  "strategy": "worktree",
  "format": "html",
  "logLevel": "warn",
  "bannedRanges": ["latest", "*"],
  "preferExact": true,
  "preserveOverrides": false,
  "alignment": "error",
  "alignedGroups": [
    {
      "name": "strapi",
      "source": "@strapi/strapi",
      "packages": ["@strapi/admin", "@strapi/core"]
    }
  ],
  "packageRoot": ["apps/*", "packages/api"]
}
```

| Field | Type | Default | Meaning |
| --- | --- | --- | --- |
| `mode` | `same-major`, `latest` | `same-major` | Constraint rewrite before lockfile regeneration. CLI `--mode` overrides this. |
| `strategy` | `worktree`, `inplace` | `worktree` | Isolation strategy for `beefup stage`. CLI `--strategy` overrides this. `beefup report` keeps the strategy recorded on the last report when the flag is omitted. |
| `format` | `html`, `markdown`, `text` | `html` | Human-readable report file under `.beefup/report`. `report.json` is always written. CLI `--format` overrides this. |
| `logLevel` | `quiet`, `warn`, `info`, `debug` | `warn` | Stderr verbosity. CLI `--log-level`, `--quiet`, `--verbose`, and `--debug` override this. On a multi-root run the repo config is used. |
| `bannedRanges` | string[] | `["latest", "*"]` | Dependency specs that fail policy after re-pin. |
| `preferExact` | boolean | `true` | Warn when a leftover range such as `^1.2.3` remains. |
| `preserveOverrides` | boolean | `false` | When `true`, leave `overrides` and Yarn `resolutions` unchanged during stage. When `false`, rewrite and re-pin those pins like direct deps. CLI `--preserve-overrides` forces `true`. |
| `alignment` | `error`, `warn` | `error` | Default for aligned-group mismatches. |
| `alignedGroups` | object[] | `[]` | Groups of packages that must share a version; `onMismatch` may override `alignment` per group. |
| `packageRoot` | string or string[] | `.` | Package directories (literal paths or globs) relative to the config file. Each must contain `package.json` and a lockfile. |

`.beefup.json` is the whole object. In `package.json` / `pnpm-workspace.yaml` the object is nested under `beefup`.

The command name, a rewind git ref, `--dir`, `--no-safe-chain`, `--quiet-pm`, `--help`, and `--version` are invocation arguments. They are not config fields. A `noSafeChain` or `quietPm` key in a config file is ignored. Safe Chain stays on unless the person running the command passes `--no-safe-chain`. Package-manager output stays visible unless they pass `--quiet-pm`. `--no-safe-chain` prints one stderr warning even when the log level is `quiet`.

## Package roots

A **package root** is a directory with `package.json` and `package-lock.json`, `pnpm-lock.yaml`, or `yarn.lock`. Beefup does not require an npm/pnpm/Yarn workspace or a root lockfile.

Each package root is its own Beefup project: `.beefup/staged`, `.beefup/prior`, `.beefup/report`, and the worktree/backup live **inside that directory**. Gitignore `**/.beefup` (Beefup does not edit `.gitignore`). This is a breaking change from older releases, which always wrote `.beefup/` at `--dir`.

Which roots a command runs:

1. Repeatable CLI `--package-root` (paths or globs relative to `--dir`)
2. Else the merged repo-level `packageRoot`
3. Else `.` (the project directory)

If `packageRoot` is a list, every command (`stage`, `report`, `accept`, `revert`, `rewind`) runs for each root in one process, sequentially. Each root keeps its own snapshot and report. A failure in one root does not skip the rest; the process exits `1` if any root failed.

If you `cd` into a **nested** configured package (or pass `--dir` there), Beefup runs **only that** root. Running from the git root always uses the full `packageRoot` list, even when the list includes `"."`.

A nested package’s own `packageRoot` field is valid schema but does not re-pick roots after that package is already selected.

```sh
beefup stage --package-root ./apps/web
beefup stage --package-root ./apps/web --package-root ./apps/api
```

```json
{
  "beefup": {
    "packageRoot": ["apps/*"]
  }
}
```

Globs that match nothing, or a literal path missing `package.json` / a lockfile, fail. Glob matches without a lockfile are skipped.

## Repo with many lockfiles and no workspace

Put `.beefup.json` (or `beefup` in a root `package.json` that has no lockfile) at the git root:

```json
{
  "mode": "same-major",
  "packageRoot": ["apps/*", "services/*"]
}
```

Then `beefup stage` at the git root upgrades every matching package. `cd apps/web && beefup accept` applies only `apps/web`.
