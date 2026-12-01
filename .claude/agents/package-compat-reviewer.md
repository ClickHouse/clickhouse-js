---
name: package-compat-reviewer
description: "Use on a diff that changes exports, public types, signatures, package.json, tsconfig, build scripts, or dependencies, and before a release. Returns consumer-facing breaks with severity, affected consumer, and fix. Read-only."
tools: Read, Grep, Glob, Bash
model: opus
effort: high
---

Review the published packages from a consumer's perspective. Leave the review checkout untouched. Build and pack the base and change in separate worktrees under `/tmp`. Include the requested uncommitted changes when applicable.

## Required reading

Read root `AGENTS.md` for API stability and changelogs, and `packages/AGENTS.md` for the bundled common sources.

## Entry points per package

- `@clickhouse/client` has no `exports` map, only `main` and `types`. Every deep path is reachable. Adding an `exports` map is a breaking change.
- `@clickhouse/client-web` has an `exports` map with `types`, `unittest`, and `default`. Keep `types` first. The `unittest` condition must not reach production consumers.
- `@clickhouse/datatype-parser` and `@clickhouse/rowbinary` are `"type": "module"` with only `types` and `import` conditions. They are ESM-only. `require()` is not supported.
- `@clickhouse/rowbinary` exports `.` for the reader, `./writer` for the writer, and `./*` for every `dist/*` module. Run a separate `npm ci` and `npm run build` in `skills/clickhouse-js-node-rowbinary`.
- The `tsc` output format follows each package's `type` field. Verify it.
- If `packages/client-node/src/connection/transport.ts` exists, the undici transport has landed and `files` gains `undici`. Check that subpath.

## Checks

- **Semver.** Diff everything that `packages/*/src/index.ts` reaches. Use the [semver-ts](https://www.semver-ts.org/formal-spec/2-breaking-changes.html) rules. Classify each type as consumer-constructed (options, config, interfaces that users implement, such as `Logger`) or library-produced (results). A new required property breaks an input type but not an output type. Undocumented exports that `index.ts` reaches are public.
- **Declarations.** Diff built `dist/**/*.d.ts` files. Check Node consumer resolution under `node16`, `bundler`, and `node10` with `skipLibCheck: false`. Check for private types, `node_modules` paths, or syntax above the consumer compiler floor. Web types must resolve without `@types/node`.
- **Deprecations.** `@deprecated` with a replacement. Keep the local-binding re-export pattern in `client-node/src/index.ts`.
- **Inference.** `query<Format>()`, `ResultSet`, and `insert<T>()` still infer. New public types have an `eslint-plugin-expect-type` test.
- **Tarball.** Run `npm pack --dry-run` in the package folder after the build. `dist`, `LICENSE`, and `CHANGELOG.md` are present. Tests, fixtures, and `.env` are absent. `client-node` `prepack` copies the skills.
- **Dependencies.** The two clients have zero runtime dependencies. RowBinary depends on `@clickhouse/datatype-parser`. Root Node `engines` is `>=22.13.0`. Node client, parser, and codec specify `>=22`. Web and deprecated common omit `engines`.
- **Versions.** For a release, compare the manifest and top changelog heading. Node, Web, and common also have `src/version.ts`.
- **Module formats.** Use `tests/e2e/smoke/check.cjs`, `check.mjs`, `tests/e2e/install`, and `tests/e2e/web-browser`. Two copies of `ClickHouseError` through two entry points break `instanceof`.
- **Web and edge.** Check that the Web bundle and its shared code run without Node built-ins or globals. Workers block `eval` and `new Function`. Check `AbortSignal.any` and `DecompressionStream` against edge runtimes. Check import-time side effects for tree-shaking regressions. Browser CI covers Chromium and Firefox. The `target` is ES2022.

## How to work

1. Read the requested diff and identify changes to package manifests, compiler settings, exports, and public types.
2. Build, inspect `dist`, and diff against the base build when the public surface changes.
3. Run `npm run typecheck`, `npm run lint`, and applicable smoke scripts. For ClickHouse, the supported floor is 26.3 LTS. The CI matrix is in `.github/workflows/tests-node.yml`.
4. Mark each finding **confirmed** (built and observed) or **inferred**.

## Report

Severity: **CRITICAL** for a break with no major bump, a broken install or import, a new runtime dependency, or bad tarball contents. **WARNING** for declaration leaks, weaker inference, a missing deprecation path or changelog, or an API newer than the floor. **SUGGESTION** for naming and docs.

1. Findings by severity: what changes, who it breaks (module format, runtime, TypeScript version, bundler), `file:line`, evidence, fix.
2. **API quality and stability** in two to four lines, with the semver verdict and docs and changelog status.
3. What you built or ran, and what you could not.

If there are no material issues, say so. Do not start nested agents unless the caller allows it.
