# Communication style

- Follow ASD-STE100

# Recommendations for AI agents

> **Audience:** This file contains guidance for AI agents contributing to the `ClickHouse/clickhouse-js` repository itself. It is **not** intended for downstream projects that depend on `@clickhouse/client` or `@clickhouse/client-web`

This root file holds repo-wide guidance. Folder-specific guidance lives in nested `AGENTS.md` files next to the code they describe — read the one closest to the files you are editing:

- [`packages/AGENTS.md`](packages/AGENTS.md) — client source packages: log-message conventions, package structure, and intentional node/web duplication.
- [`examples/AGENTS.md`](examples/AGENTS.md) — the example corpus layout and conventions.
- [`skills/AGENTS.md`](skills/AGENTS.md) — shipped agent skills and how they are declared.
  - [`skills/clickhouse-js-node-rowbinary/AGENTS.md`](skills/clickhouse-js-node-rowbinary/AGENTS.md) — `@clickhouse/rowbinary` reader/writer conventions (tests, no defensive validation).
- [`docs/AGENTS.md`](docs/AGENTS.md) — embedded troubleshooting / how-to pages.
- [`tests/clickhouse-test-runner/AGENTS.md`](tests/clickhouse-test-runner/AGENTS.md) — the upstream SQL test harness and allowlist strategy.

## Expert subagents

`.claude/agents/` holds expert subagents for Claude Code: reviewers, an implementer, a root-cause investigator, specialists for streams, formats, packaging and tests, and readers for npm packages and the ClickHouse server source. `.codex/agents/` holds the same agents for Codex. Edit only the `.claude/agents/*.md` files, then run `node scripts/sync-codex-agents.mjs` to regenerate the Codex files.

## Code intelligence (TypeScript LSP)

The repository ships `typescript-language-server` as a root devDependency, so after `npm install` you can start a TypeScript language server with `npx typescript-language-server --stdio` from the repo root for precise go-to-definition, find-references, hover (signatures and JSDoc, including `@deprecated`), workspace symbol search, completions, and type diagnostics. Prefer it over text search when resolving symbols or usages across the `packages/*` workspaces. See [`.claude/skills/typescript-lsp/SKILL.md`](.claude/skills/typescript-lsp/SKILL.md) for verified capabilities and protocol notes.

## When triaging issues

To set, check, or explain the Priority of an issue, follow [`.claude/skills/issue-priority/SKILL.md`](.claude/skills/issue-priority/SKILL.md). It is the single source of truth for the priority rules.

To classify an issue (its impacts, its area, and its native classes), follow [`.claude/skills/issue-classification/SKILL.md`](.claude/skills/issue-classification/SKILL.md).

A vulnerability that is not public yet goes into a private security report (**Security** → **Report a vulnerability**), never into an issue or a pull request. The classification skill defines such a vulnerability, and the priority skill says how to handle the public issue.

## When writing code, docs and comments

These rules come from review feedback that contributors accepted again and again:

- Docs, skills and evals name only things that exist in the repository: skills under `skills/`, packages by their published names (`@clickhouse/client`, not `@clickhouse/client-node`), workflow file names, manifest fields and page slugs.
- When you change code, update the comments that describe it (numbers, the use of a function). Remove dead code together with its docs. Keep the format of logged fields that other tools parse.
- Run `npx prettier --write` on every file that you add or change: CI runs `npm run prettier:check` on the whole repository.
- Keep each PR to one concern. Put unrelated renames or restructuring into a separate PR. Start a non-trivial feature, or a change to low-level behavior, with an issue.

## When reviewing code changes

To review a change locally (your own branch, a PR, or uncommitted changes), follow [`.claude/skills/review/SKILL.md`](.claude/skills/review/SKILL.md). The review criteria are in [`.claude/skills/review/review-core.md`](.claude/skills/review/review-core.md). The aspects below are the minimum that every review evaluates.

For every pull request review, make sure to provide an evaluation of the following aspects:

### Security implications

1. This repository is a client library for ClickHouse, which is a database management system. When reviewing code changes, it is important to consider the security implications of the changes. For example, if the code changes involve handling user input or interacting with external systems, it is important to ensure that the code is secure and does not introduce vulnerabilities such as SQL injection or cross-site scripting (XSS).

2. Additionally, when reviewing code changes, it is important to consider the potential impact on data privacy and compliance with relevant regulations such as GDPR or CCPA. For example, if the code changes involve handling personally identifiable information (PII), it is important to ensure that the code is designed to protect user privacy and comply with relevant regulations.

### API quality and stability

1. When reviewing code changes, it is important to consider the impact on the API quality and stability. For example, if the code changes involve modifying the library's public API surface (such as exported functions, classes, or types) or adding new public APIs, it is important to ensure that the changes are well-documented and do not break existing functionality for users of the library.

2. When introducing new features, fixing bugs, or making any change to observable behavior or the public API, you **must update the changelog of every affected package in the same PR** — do not defer it to "release time" or leave it only in the PR description. This satisfies the PR template checklist item ("A human-readable description of the changes was provided to include in CHANGELOG"). Each package keeps its own changelog (the repository-wide [`CHANGELOG.md`](CHANGELOG.md) is **frozen** — do not add new entries there):
   - `@clickhouse/client` → [`packages/client-node/CHANGELOG.md`](packages/client-node/CHANGELOG.md)
   - `@clickhouse/client-web` → [`packages/client-web/CHANGELOG.md`](packages/client-web/CHANGELOG.md)
   - `@clickhouse/client-common` (deprecated) → [`packages/client-common/CHANGELOG.md`](packages/client-common/CHANGELOG.md)
   - `@clickhouse/datatype-parser` → [`packages/datatype-parser/CHANGELOG.md`](packages/datatype-parser/CHANGELOG.md)
   - `@clickhouse/rowbinary` → [`skills/clickhouse-js-node-rowbinary/CHANGELOG.md`](skills/clickhouse-js-node-rowbinary/CHANGELOG.md)

   A change to shared code that is bundled into both clients (the common module) affects **both** `@clickhouse/client` and `@clickhouse/client-web`, so update both of their changelogs. Follow the existing format exactly:
   - Entries go under the **top-most version heading** of that package's changelog. If the most recent `# x.y.z` heading corresponds to an **already-released** version (check `git tag`), open a **new** top-level `# x.y.z` heading for the version the change will ship in: the version in that package's `package.json` plus a patch bump for fixes or a minor bump for features (the `bump-version` workflow updates `package.json` at release time, so the manifest still holds the last released version); otherwise append to the existing top heading.
   - Group entries under lowercase section headings, reusing the ones already in the file: `## New features`, `## Improvements`, `## Bug fixes` (and `## Migration Notes` / `## Breaking changes` when relevant).
   - Write a concise, human-readable entry, add an example usage when it helps, and end it with a PR reference link, e.g. `([#825])` plus a matching `[#825]: https://github.com/ClickHouse/clickhouse-js/pull/<n>` reference at the bottom of the section.
   - When a change is Node.js- or Web-only, say so explicitly in the entry (e.g. "(Node.js only)").
   - Run `npx prettier --write` on the changelog file(s) you touched before committing.

3. Additionally, make sure that the official documentation is in sync with the changes.
