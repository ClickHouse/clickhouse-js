---
name: release
description: >
  Drive a package release of `ClickHouse/clickhouse-js` end to end: bump the
  version, sync the protected `release` branch from `main`, watch the npm
  publish (which is gated by a manual approval on the `npm-publish` environment),
  and create the GitHub Release from the CHANGELOG. Use this skill whenever the
  task is to "release", "cut a release", "publish a new version", or "ship" one
  of the packages: `@clickhouse/client` (Node.js), `@clickhouse/client-web`
  (Web), `@clickhouse/client-common` (deprecated, rarely released), the
  standalone `@clickhouse/datatype-parser` (the type parser, under
  `packages/datatype-parser`), or `@clickhouse/rowbinary` (the RowBinary codec
  skill/package, under `skills/clickhouse-js-node-rowbinary`). The agent
  drives the GitHub Actions workflows (`gh workflow run`), watches CI, pauses at
  the human-judgment points (PR review, the approval gate, GitHub Release text),
  and hands the deployment-approval link back to the human. Do NOT use this for
  fixing a failing release PR — that is the `fix-release-pr` skill.
---

# Releasing a `clickhouse-js` package

This skill is the source of truth for the release process. It supersedes the old
`RELEASING.md` (which now just points here).

## Before you start — read this

1. **Releases are per package.** There is no "release everything" button. Ask the
   user **which package(s)** they want to release and confirm — the packages are
   versioned independently and ship on independent cadences:
   - `@clickhouse/client` — Node.js client (`packages/client-node`)
   - `@clickhouse/client-web` — Web client (`packages/client-web`)
   - `@clickhouse/client-common` — **deprecated**, effectively frozen; only cut a
     final standalone release if explicitly asked.
   - `@clickhouse/datatype-parser` — standalone type parser (`packages/datatype-parser`)
   - `@clickhouse/rowbinary` — standalone RowBinary codec skill/package
     (`skills/clickhouse-js-node-rowbinary`)

   The flow forks into two families — **workspace client packages** (client /
   client-web / client-common) and **standalone packages** (datatype-parser /
   rowbinary) — which differ in version bumping and publish workflow. Pick the
   right section below.

   **Decide on the two clients before you bump a version.** Shared code goes into
   both clients, so a release of one client often must include the other. If you
   find this out after the first release PR, you must do a second bump, a second
   release PR, a second `head` build and a second test round. Before you start,
   compare `main` with the last release tag of each client:

   ```bash
   git fetch origin --tags
   git log --oneline client-<ver>..origin/main -- packages/client-node packages/client-common
   git log --oneline client-web-<ver>..origin/main -- packages/client-web packages/client-common
   ```

   Also read the top section of `packages/client-node/CHANGELOG.md` and
   `packages/client-web/CHANGELOG.md` on `origin/main`. If both clients have
   unreleased entries, or the common sources changed, recommend that the user
   releases both clients together (see
   [Releasing both clients together](#releasing-both-clients-together)).

2. **`release` is a long-lived, protected branch.** It is _not_ a per-release
   branch. The `npm-publish` GitHub Actions environment only permits the
   `release` branch to deploy, and it additionally **requires a manual approval**
   before any publish job runs. You will hand the human an approval link and wait.

3. **You drive, the human judges.** Run the workflows with `gh`, watch CI, and
   pause at: (a) reviewing the release PR, (b) the `npm-publish` approval gate,
   (c) the GitHub Release text. Never push to `release` directly — if the release
   PR needs fixes, route them through `main` (see the `fix-release-pr` skill).

> **One workflow per package.** Each package has its own publish workflow:
>
> - `@clickhouse/client` → `publish-client.yml`
> - `@clickhouse/client-web` → `publish-client-web.yml`
> - `@clickhouse/client-common` → `publish-client-common.yml`
> - `@clickhouse/datatype-parser` → `publish-datatype-parser.yml`
> - `@clickhouse/rowbinary` → `publish-skill-rowbinary.yml`
>
> Each client workflow has two triggers: an automatic `head` publish on push to
> `release` and a manual `latest` publish via `workflow_dispatch`. The standalone
> packages have the manual trigger only.
>
> The client `head` triggers are path-scoped: a change touching only one client's
> own sources no longer republishes the others. Both `@clickhouse/client` and
> `@clickhouse/client-web` bundle the shared common sources via the `src/common`
> symlink (`packages/*/src/common` → `packages/client-common/src`), so
> `packages/client-common/**` is also an input to both client workflows — a
> change to the common sources starts the `head` workflow of every client that
> bundles them.
>
> The path filters only start the workflow. A `plan` job then checks npm: if the
> version in the client's `package.json` is already released, it skips the
> `head` job, so no approval request is made. Thus only a client with a bumped,
> unreleased version gets a `head` build. To release a client, bump its version.

---

## Part A — Workspace client packages (`@clickhouse/client`, `-web`, `-common`)

### Step 1 — Verify the package CHANGELOG on `main`

Each package now keeps its **own** `CHANGELOG.md` (the repo-wide root
`CHANGELOG.md` is frozen). The package you're releasing maps to:

- `@clickhouse/client` → `packages/client-node/CHANGELOG.md`
- `@clickhouse/client-web` → `packages/client-web/CHANGELOG.md`
- `@clickhouse/client-common` → `packages/client-common/CHANGELOG.md`

These are normally updated **inside feature PRs** as they merge to `main`, under
a top `# <version>` header. A common mistake: the in-progress entries sit under
the wrong header — e.g. still under the **previously released** version, or under
a version that doesn't match the one you're about to cut. (Note: shared/common
code is bundled into both clients, so such changes should appear in both the
client-node and client-web changelogs.)

- Compute the version this release will produce: current version + the
  `bump_type` you'll pick. Current version:
  ```bash
  node -p "require('./packages/client-node/package.json').version"   # or client-web / client-common
  ```
- Confirm that package's `CHANGELOG.md` has a top `# <new-version>` section that
  actually contains this release's notes.
- Make sure no **unreleased** version heading sits between the top section and
  the last released one (check `git tag`). If an earlier in-progress heading
  exists for a version that is being skipped (e.g. `# 1.24.2` above released
  `1.24.1` while you cut `1.25.0`), merge its entries into the new version's
  section — reuse the same `## Bug fixes` / `## Improvements` headings, keep the
  PR reference links — and delete the skipped heading. Every version heading in
  the file should correspond to a version that was or is about to be released.
- If it's wrong, **fix it in a small separate PR to `main` and merge it quickly**
  before bumping — do not bundle the changelog fix into the bump PR.

### Step 1b — Add the release to the ClickHouse compatibility table

For a minor or major release of `@clickhouse/client` or `@clickhouse/client-web`,
add a row for the new version (`<major>.<minor>.x`) at the top of the
"Compatibility with ClickHouse" table in `README.md`,
`packages/client-node/README.md`, `packages/client-web/README.md` (the npm
pages) and `docs/clickhouse-docs/index.mdx`. Its ClickHouse versions are the
versions that get security updates on the release day: the rows with ✔️ in
[`SECURITY.md`](https://github.com/ClickHouse/ClickHouse/blob/master/SECURITY.md#security-change-log-and-support).
Make this change in a small PR to `main` before the bump. A patch release adds
no row: the `x` row covers it.

### Step 2 — Bump the version (opens a PR to `main`)

Dispatch the `bump-version` workflow. It bumps the selected package's
`package.json` + `src/version.ts` and opens a `release-<pkg>-<ver>` PR **against
`main`**:

```bash
gh workflow run bump-version.yml --ref main \
  -f package='@clickhouse/client' \
  -f bump_type=patch        # patch | minor | major
```

Find and watch the resulting PR, get it reviewed, and **merge it into `main`**:

```bash
gh run list --workflow=bump-version.yml --limit 1
gh pr list --search 'head:release-client-' --state open   # locate the bump PR
```

### Step 3 — Sync `release` from `main` (the "release PR")

Open a **real PR with base `release`, head `main`**. This PR is the snapshot
that gets reviewed once more _as a whole_ (code-review tooling runs on the full
diff):

```bash
gh pr create --base release --head main \
  --title "<version> release" \
  --body "Sync release from main to cut <package> <version>."
```

- If review surfaces issues, **do not push to `release`**. Fix on `main` via a
  separate PR (use the `fix-release-pr` skill), then the release PR picks the fix
  up automatically. Keep `release` and `main` from drifting.
- When it's clean, **merge the release PR** with a **merge commit**. The
  `release` ruleset permits only this merge method. A squash merge would make
  `release` and `main` drift apart.

### Step 4 — Watch the automatic `head` publish + e2e

Merging into `release` pushes to `release`, which triggers the **path-scoped**
`head` workflow for each client whose sources changed (`publish-client.yml`,
`publish-client-web.yml`). Its `head` job runs only if the client's version is
not on npm yet (see the `plan` job), so only the bumped clients publish. It publishes a `head`
pre-release build (an **internal beta — not tracked** as a GitHub Release); the
client workflows then run an automatic `e2e` job against the published version
and a live ClickHouse — the Node.js client installs it across Node 22/24/26
and runs integration tests, and the Web client runs a real-browser smoke
(chromium + firefox) via Playwright.

- These publishes run under the `npm-publish` environment → **they pause for
  manual approval**. Find the run(s) — one per bumped client — give the
  human the approval link, and wait:
  ```bash
  gh run list --workflow=publish-client.yml --branch release --limit 3
  gh run view <run-id> --json url -q .url      # hand this URL to the human to approve
  # `gh run watch` stops early while a run waits at the approval gate. Poll instead:
  until [ "$(gh run view <run-id> --json status -q .status)" = completed ]; do sleep 30; done
  gh run view <run-id> --json conclusion,jobs \
    --jq '.conclusion, (.jobs[] | "  \(.name): \(.conclusion)")'
  ```
  (Use `publish-client-web.yml` / `publish-client-common.yml` for the other
  packages.)
- Only the required reviewers of the `npm-publish` environment can approve. If
  the user is not one of them, tell them to ask a reviewer.
- A client that you do not release gets no approval request. The path filters
  can start its workflow (every version bump changes `package-lock.json`, an
  input of both client workflows), but its `plan` job finds that its version is
  already on npm and skips the `head` job. If a `head` job of a client that you
  do not release waits for approval, do not approve it: tell the user to cancel
  it (`gh run cancel <run-id>`).
- The `e2e` job in `publish-client.yml` / `publish-client-web.yml` is the
  required verification. Watch it. The maintainers can also test the `head`
  build in downstream projects before Step 5. If they do, wait for their result.
- Write down the version that the `head` job published (for example
  `1.26.0-head.27ed965.1`). Step 5 needs it.
- **If e2e fails:** the broken build is already on npm under the `head` tag.
  Suggest moving that tag out of the way so nobody installs it, e.g.:
  ```bash
  npm dist-tag add @clickhouse/client@<broken-version> debugging
  ```
  Then fix forward on `main` and re-sync `release`.

### Step 5 — Publish to `latest` (manual dispatch, per package)

Once the `head` e2e is green, dispatch the package's publish workflow **manually**
from the `release` branch. Give the tested `head` version as `head_version`. This builds, publishes to the `latest` tag
(npm OIDC + provenance), and pushes a git tag (`client-<ver>`, `client-web-<ver>`,
or `client-common-<ver>`):

```bash
gh workflow run publish-client.yml --ref release -f head_version=<tested head version>      # @clickhouse/client
# gh workflow run publish-client-web.yml --ref release -f head_version=<tested head version> # @clickhouse/client-web
# gh workflow run publish-client-common.yml --ref release  # @clickhouse/client-common (deprecated, no input)
```

**`latest` is a new build, not a promotion of the `head` build.** The workflow
builds the package again from the commit that `release` points to when the run
starts. Before the approval gate, a `verify` job checks that `head_version` is
on npm and was built from that commit. If `release` moved after the `head`
build, the run fails and publishes nothing: test the `head` build of the new
commit, then dispatch again with its version. So do not merge anything into
`release` between the `head` test and this dispatch.

This also runs under `npm-publish` → **approval gate again**. Same drill: hand
over the approval URL, then poll until the run completes (as in Step 4):

```bash
gh run list --workflow=publish-client.yml --branch release --event workflow_dispatch --limit 1
gh run view <run-id> --json url -q .url
```

Repeat for each package being released, dispatching its own workflow.

**If the `e2e` job fails with `E404` on the new tarball** (in the step "Install
… at the published version"), npm does not serve the tarball yet. The package
metadata can show the new version some minutes before the tarball is
available. Wait until the tarball URL returns 200, then rerun only the failed
jobs. If you rerun before that, the jobs fail again in the same way:

```bash
until [ "$(curl -s -o /dev/null -w '%{http_code}' \
  https://registry.npmjs.org/@clickhouse/client-web/-/client-web-<ver>.tgz)" = 200 ]; do sleep 20; done
gh run rerun <run-id> --failed
```

For the deprecated `@clickhouse/client-common`, if you ever cut one, also confirm
its npm deprecation notice is in place (it should already be).

### Step 6 — Create the GitHub Release

The auto-published `head` betas are **not** tracked as Releases. The `latest`
release **is**. Create a GitHub Release from the matching section of **that
package's** `CHANGELOG.md` (e.g. `packages/client-node/CHANGELOG.md` for
`@clickhouse/client`).

- The tag was pushed by the publish workflow: `client-<ver>` / `client-web-<ver>`
  / `client-common-<ver>` (note: client tags have **no** `v` prefix).
- Use the CHANGELOG section that documents this release as the body. Extract it
  (the lines under `# <version>` up to the next `# ` header). Read the file from
  the released commit, not from your working tree: a local checkout can be
  behind, and then the section is empty or old. Check that the result is not
  empty:
  ```bash
  git fetch origin --tags
  git show client-1.23.0:packages/client-node/CHANGELOG.md \
    | awk -v v="1.23.0" '$0=="# "v{f=1;next} /^# /{f=0} f' > /tmp/notes.md
  test -s /tmp/notes.md
  ```
- **Do not pass `--title`** — GitHub renders the title from the tag itself. These
  are not pre-releases, so do not pass `--prerelease`:
  ```bash
  gh release create client-1.23.0 --notes-file /tmp/notes.md
  ```
- **Backfill check:** sometimes earlier releases are missing their GitHub Release.
  Compare pushed tags against existing releases and create any that are missing,
  pulling each one's notes from the matching CHANGELOG section:
  ```bash
  gh release list --limit 50
  git ls-remote --tags origin | grep -oE 'client(-web|-common)?-[0-9.]+'
  ```

### Releasing both clients together

Use this path when `@clickhouse/client` and `@clickhouse/client-web` must both
ship (see "Decide on the two clients" above). Both packages then ship from the
same tested `release` commit, with one release PR:

1. **Changelogs:** do Step 1 for both `packages/client-node/CHANGELOG.md` and
   `packages/client-web/CHANGELOG.md`. For a minor or major release, also do
   Step 1b: one row covers both clients.
2. **Bumps:** `bump-version.yml` bumps one package for each run. Dispatch it one
   time for each client, then merge both bump PRs into `main`. The bump PRs are
   opened by the workflow, so they do not start the full CI. Make sure that the
   push CI on `main` passes after each merge.
3. **One release PR:** open it only after both bumps are on `main`. Merge it
   with a merge commit.
4. **Both `head` builds:** both versions are unreleased, so the merge starts a
   `head` build for each client. Approve both, and watch both `e2e` jobs. If
   you test in downstream projects, test both `head` builds together.
5. **Both `latest` builds:** dispatch `publish-client.yml` and
   `publish-client-web.yml`, each with the `head_version` of its own tested
   `head` build, and approve both. Both `verify` jobs check that `release` is
   still at the tested commit.
6. **Two GitHub Releases:** one for `client-<ver>` and one for
   `client-web-<ver>`, each with the notes of its own changelog.

---

## Part B — Standalone packages (`@clickhouse/datatype-parser`, `@clickhouse/rowbinary`)

These ship independently. **There is no `bump-version` workflow and no `head`
beta** for them.

### Step 1 — Bump the version manually on `main`

Edit the version in the package's `package.json` (these have **no** `src/version.ts`):

- `@clickhouse/datatype-parser` → `packages/datatype-parser/package.json`
- `@clickhouse/rowbinary` → `skills/clickhouse-js-node-rowbinary/package.json`

Do this in a normal PR to `main`, together with the relevant entry in **that
package's own** `CHANGELOG.md` (verify the changelog as in Part A, Step 1):

- `@clickhouse/datatype-parser` → `packages/datatype-parser/CHANGELOG.md`
- `@clickhouse/rowbinary` → `skills/clickhouse-js-node-rowbinary/CHANGELOG.md`

Merge it.

### Step 2 — Sync `release` from `main`

Same as Part A, Step 3: open a `base release ← head main` PR, get it reviewed as
a whole, merge it. (Pushing to `release` does **not** auto-publish these
standalone packages — only the client packages have an auto `head` publish.)

### Step 3 — Publish to `latest` (manual dispatch, no inputs)

Dispatch the package's own publish workflow from the `release` branch. These take
**no inputs**; the `release`-branch ref is required by the workflow's `if` guard:

```bash
# type parser:
gh workflow run publish-datatype-parser.yml --ref release
# rowbinary codec skill/package:
gh workflow run publish-skill-rowbinary.yml --ref release
```

Each workflow builds, packs + smoke-tests the tarball, publishes it to `latest`
(OIDC + provenance), pushes a git tag (`datatype-parser-v<ver>` /
`rowbinary-v<ver>` — note the **`v`** prefix here), then runs the `e2e` job
across Node 22/24/26.

Same `npm-publish` **approval gate** applies — hand over the approval URL and
watch:

```bash
gh run list --workflow=publish-datatype-parser.yml --branch release --limit 1
gh run view <run-id> --json url -q .url
gh run watch <run-id>
```

### Step 4 — Create the GitHub Release

Same as Part A, Step 6, using the standalone tag (`datatype-parser-v<ver>` /
`rowbinary-v<ver>`) and the notes from that package's own `CHANGELOG.md`
(`packages/datatype-parser/CHANGELOG.md` or
`skills/clickhouse-js-node-rowbinary/CHANGELOG.md`). No `--title`, no
`--prerelease`. Backfill any missing releases.

---

## Quick reference

**Client packages:**

0. Decide on both clients: compare `main` with each client's last tag and changelog. If both must ship, follow "Releasing both clients together".
1. Verify/fix the top section of the package's own `CHANGELOG.md` (e.g. `packages/client-node/CHANGELOG.md`) on `main` (quick PR if wrong). For a minor or major release, add its row to the ClickHouse compatibility table in `README.md`, both package READMEs and `docs/clickhouse-docs/index.mdx` (Step 1b).
2. `gh workflow run bump-version.yml --ref main -f package=… -f bump_type=…` → review & merge the bump PR to `main`.
3. `gh pr create --base release --head main` → review the whole release PR → merge with a merge commit.
4. Auto `head` publish (per-client `publish-client*.yml`, path-scoped, only for an unreleased version) + e2e on push to `release` → **approve** at `npm-publish`, poll until e2e completes, note the `head` version. (If e2e fails: retag the bad build to `debugging`, fix forward.)
5. `gh workflow run publish-client.yml --ref release -f head_version=<tested head version>` (or `-web`; `-common` has no input) per package → **approve**, poll. The `verify` job fails if `release` moved since the `head` build. (On `E404` for the new tarball: wait for 200, then `gh run rerun <id> --failed`.)
6. `gh release create <client-…-tag> --notes-file <changelog-section from the tag>` (no `--title`, not prerelease); backfill missing releases.

**Standalone packages (datatype-parser / rowbinary):**

1. Bump version in the package's `package.json` + its own `CHANGELOG.md` via a PR to `main` → merge.
2. `gh pr create --base release --head main` → review → merge.
3. `gh workflow run publish-datatype-parser.yml --ref release` (or `publish-skill-rowbinary.yml`) → **approve**, watch.
4. `gh release create <…-v…-tag> --notes-file <changelog-section>`; backfill.

**Always:** per package · each package has its **own** `CHANGELOG.md` (root is frozen) · `release` is protected (fix via `main`) · every publish needs `npm-publish` approval · `head` betas are untracked · GitHub Release notes come from the package's `CHANGELOG.md` with no explicit `--title`.
