# clickhouse-js review core

What to check in a change to `ClickHouse/clickhouse-js`, and how to weigh it.
The `SKILL.md` next to this file says how to run a review. This file has the
review criteria: the root `AGENTS.md` and `.agents/skills/review/SKILL.md`
point here. `.github/instructions/review.instructions.md` has its own rules
and does not point here. Where its changelog rule differs (the version of a
new heading), the root `AGENTS.md` and G1 apply.

Each item is a check to apply to the code that the diff touches. Read the
code, the callers, and the twin code in the other client. Do not mark an item
"OK" because the diff looks like a correct pattern. The PR numbers in
parentheses are the sources: real incidents, or review feedback that the
authors accepted. You do not need to open them.

Each item has an ID: the letter of its section and a number (`A3`). A finding
names the ID of the item that it applies (`SKILL.md`, steps 6 and 7). An ID
never changes and is never used again. A new item gets the next free number
in its section. A removed item stays in the list with its ID and the text
"Retired".

## Severity

- `must_fix`: wrong data, lost or duplicated rows, an error that does not
  reach the caller, a hang, a crash, a security or privacy problem, a breaking
  change with no note, SQL parsing in the client, a change that makes CI fail
  (a build, a lint or a test suite that passed on the base).
- `should_fix`: a missing test, changelog entry or docs; a fix in one client
  that the other client needs too; a changelog or docs claim that is not true
  (user docs and contributor docs: README, CONTRIBUTING, `AGENTS.md`, harness
  docs); a change that makes an item of this file or a step of `SKILL.md`
  wrong (the review skill is contributor docs too); another case of the same
  bug that the PR fixes (an incomplete fix).
- `nit`: a small thing. At most three in the GitHub draft; list the others in
  one line in the report.
- `pre_existing`: a real problem that the change did not cause and does not
  promise to fix. Propose an issue; do not block the PR.

A vulnerability that is not public yet (the test is in
`.claude/skills/issue-classification/SKILL.md`) in code that is on `main`
or in a release goes into a private security report, never into an issue,
a PR comment or the GitHub draft, whatever its severity (root `AGENTS.md`,
#1155). This includes code that the change touches and does not fix (also
an incomplete fix), and a vulnerability that you can neither confirm nor
rule out. A vulnerability that only the new code of the change adds is a
`must_fix` finding: describe the defect and the fix, not how to exploit
it.

## A. Errors and streams (check these first)

- A1. **An error reaches the caller.** The client does not log an error and go on.
  Every error path rejects the promise or fails the stream. A Node.js callback
  with a falsy first argument means success, so wrap a non-Error value
  (#1141: the insert resolved, and the table had only 499 of the 1000 rows).

  ```js
  catch (e) { callback(e) }                                            // wrong
  catch (e) { callback(e instanceof Error ? e : new Error(String(e))) } // right
  ```

- A2. **No `'error'` with no listener, no rejection with no handler**, also in
  cleanup code: `close()` or `destroy(err)` on a stream that the caller never
  got, or a cleanup promise that nobody awaits (#1087). A test that adds its
  own `'error'` listener can hide this. Not a finding: a test helper started
  without `await` on purpose, so that its rejection fails the run.
  The Node.js `ResultSet.close()` is safe in every state: before and after a
  consumer, and a second time. It does not throw, and it does not add a
  listener on each call (#638, #767, #1087). The Web `ResultSet.close()`
  rejects with "Stream has been already consumed" after a consumer and on a
  second call (`markAsConsumed()` in `packages/client-web/src/result_set.ts`).
- A3. **Errors after HTTP 200.** The server can send rows and then an exception in
  the body, marked with the tag from `x-clickhouse-exception-tag`
  (`EXCEPTION_TAG_HEADER_NAME`). With `http_write_exception_in_output_format`
  on, `JSONEachRow` and `JSONStringsEachRow` end instead with an untagged
  `{"exception": "..."}` row. Both `result_set.ts` files must find it, in
  every format and read mode, with no false positive on a successful body
  that contains similar text. In `...WithNames` formats the first rows are
  names and types, not the exception (#975, #1085, #1168).
- A4. **Error parsing** gives a `ClickHouseError` with the right code, also when
  the message contains the parser's own markers such as `, Stack trace (`
  (#1174, #1181).
- A5. **Chunk boundaries.** The network cuts the body at any byte: inside a row,
  inside a multi-byte UTF-8 character, inside a marker. Check the code that
  keeps the rest of a chunk, and the last row with no newline (#1167).
- A6. **Rows that the client has but the caller did not read** reach the caller
  before the error, or the loss is documented (#1167, #1182).
- A7. **A promise that wraps a stream settles on every end:** `end`, `error`, and
  `close` with no `end` before it. Prefer `for await` or `pipeline()` to a
  hand-made promise with listeners. Not `pipeline()` where rows must reach a
  slow consumer before the error (A6): it destroys the next stream when the
  source fails, and a destroyed stream discards its buffer, so the Node.js
  `ResultSet.stream()` and `decompress()` use `pipe()` and
  `Stream.finished()` (#1182). A custom Writable's `final(callback)` calls
  its callback (#520, #542, #836).
- A8. **Backpressure.** When `write()` returns `false`, wait for `'drain'`. In
  object mode, `highWaterMark` counts objects, not bytes (#1141).
- A9. **Write Buffers, not strings, to `node:http`.** Node.js 24.22.0+ and 26.9.0+
  stall on non-ASCII strings: `'drain'` never comes (#1148,
  nodejs/node#66781). The stall needs a `write()` or a pipeline that waits
  for `'drain'`. `end(data)` does not wait for it (a 4 MB non-ASCII string
  passed on 24.22.3 and 26.13.1), but a Buffer is still the default.
- A10. **Every wait, listener and timer has an exit.** Remove the listener on the
  caller's `AbortSignal` when the request ends. `unref()` internal timers and
  clear them on success and on error. A second `abort()` is safe (#167,
  #601).
- A11. **Event-loop order.** Code that expects a fixed order of `setImmediate`,
  `process.nextTick` and microtasks breaks with other chunk sizes or a slow
  consumer (#975). Before each request, `SocketPool.request()` waits for one
  timer tick (`sleep(0)`, about 1 ms). Then the event loop runs the due
  timers and, almost always, a poll phase before the agent picks a free
  socket: it runs an overdue idle-socket timer and reads a server close or
  unsolicited bytes on an idle socket (#294, #1239). The comment there says
  why one `setImmediate()` and `eagerly_destroy_stale_sockets` do not
  replace it. A change that removes or replaces the wait is a finding unless
  it brings measurements. No wait in the event loop closes the window
  fully: other code can block the event loop after the wait, and `sleep(0)`
  fails when its timer is already due before the next poll phase. So "the
  same protection" is not a claim that one probe can prove. For a change to
  this wait or to the socket lease, run the tests that the comment names
  (`node_socket_pool_yield_*.test.ts` and two tests in
  `node_abort_request.test.ts`) and a load test with the old build and the
  new build (A/B), and compare the connection errors. A check of the free
  sockets in JavaScript cannot find a FIN that the event loop did not read
  yet. A branch that destroys an expired socket leaves the current request with
  a live socket, its body and its timeout. A loop that destroys free sockets
  iterates a copy of `freeSockets`, and runs only when `keep_alive.enabled` is
  true and `idle_socket_ttl` is more than 0 (#645, #648, #649).
- A12. **Fixed-size write buffers hold whole rows.** An encoder never sends a half
  row: it yields only whole rows, so the caller knows which rows it sent. It
  does not reuse a buffer that the transport did not finish sending (#911,
  #915).

## B. Requests, settings and values

- B1. **No SQL parsing in the client.** No regex, lexer or string search on the
  user's query. Use a server setting, a header, or an explicit wrapper such
  as `TupleParam` (closed series #1065 to #1072, issue #1074).
- B2. **Server settings are modeled as the server does.** A setting listed as
  client-only is dropped with no error. Use the server's value range
  (`readonly` is `0 | 1 | 2`; a UInt64 value can be a string) (#706, #422). The
  server caps each field of a request at `http_max_field_value_size` (128 KiB)
  and ignores that setting when the request sets it: each URL parameter and,
  with `use_multipart_params`, the SQL and each `param_*` part. So multipart
  does not lift a size limit (#1089). A multipart body has no request
  compression: the server answers "No boundary line found" (#1146). Code that
  reads a setting from `clickhouse_settings` accepts each form of its value
  (`1`, `'1'`, `true`; a URL gives strings) (#660). A client option does not
  cancel the setting: `enable_http_compression: 1` sends `Accept-Encoding` also
  when `decompress_response` is off (#836).
- B3. **Settings and headers that the client sends itself.** Check what happens
  when the user sends the same one: at client level and per call, in any
  letter case, as a header and as a setting. `X-ClickHouse-Format` wins over
  `default_format`, and formats have aliases (`TSV` = `TabSeparated`)
  (#1085). A setting that the client starts to send on every request is tested
  on the oldest and the newest supported server, and for a user whose profile
  constrains it (a `readonly` user, a `CONST` setting), as
  `default_format_constraint.test.ts` does (#1085).
- B4. **Binary formats need a binary reader.** `ResultSet.stream()` is line-based:
  Parquet, Arrow and RowBinary need the raw stream. `row.json()` is only for
  JSON formats (#702).
- B5. **Precision and time.** 64-bit integers, Decimal and DateTime64 do not go
  through a `number`. To a coarser time unit, floor: do not round, do not
  truncate toward zero (#908, #911).
- B6. **Value codecs follow the server's type grammar.** The value codecs
  are the RowBinary codec in `skills/clickhouse-js-node-rowbinary/` and its
  type parser `packages/datatype-parser`. A change there reads each type
  string as the server does: type names in any letter case, the width of
  a bare `Enum` (16-bit when a value is outside -128..127), Enum elements
  with no number (`Enum8('a', 'b')`), duplicate `Map` keys, rows of zero
  bytes (only `Tuple()` columns). A wrong width gives no error: it shifts
  every later column (#1130, #1138, #996, #1000).

## C. Both clients and shared code

- C1. **Node/Web twins.** The duplication between `client-node` and `client-web`
  is intentional (`packages/AGENTS.md`): do not ask to merge it. But a fix in
  one twin usually needs the same fix in the other
  (`result_set.ts`, `node_base_connection.ts` ↔ `web_connection.ts`). An
  intentional difference needs a comment, not a fix.
- C2. **Shared code.** `client-common/src` is bundled into both clients through
  the `src/common` symlink. No Node.js-only or Web-only APIs in it. A change
  there needs both changelogs and tests in both clients.
- C3. **Web code does not assume Node.js.** `fetch` network errors are opaque (no
  `ECONNREFUSED`), CORS can fail a request, some browsers cannot stream
  request bodies, and `keepalive` is not TCP keep-alive (#685). `fetch`
  takes only string header values, so header options are
  `Record<string, string>` (#224).

## D. Public API

- D1. **No accidental breaking change.** Exports, signatures, option names,
  defaults, error types and codes. Also breaking: a new precedence rule, a
  check that starts to validate something (make it opt-in, #442), a change of
  how a value is parsed. In TypeScript: a wider union, a new required
  generic, a required constructor parameter, an `enum` replaced by an object
  (#768), a stricter compiler flag that changes the published `.d.ts` (#793).
  Exception: a change to behavior that was never released (check `git tag`)
  is not breaking.
- D2. **A new option exists in both clients** when it makes sense in both, with the
  same name and default. A Node.js-only option says so in the docs.
- D3. **Keep the API small.** One general mechanism (per-request `http_headers`)
  before an option for one feature. Return an object (`{ query_id }`), not a
  bare value. snake_case option names. A per-request override when the value
  can change between queries (#395, #584).
- D4. **Types say exactly what the code handles.** No new `any`. Literal unions for
  fixed string sets, an exhaustive `switch` with a `never` check, `field?: T`
  instead of a sentinel value (#836).

## E. Tests

- E1. **The tests of the changed behavior fail on the old code.** Run them against
  the base commit in a second worktree. When the change must keep a
  behavior (a refactor, a performance change), its guard tests pass on the
  old code too. Then show that they fail on a mutant: for example, the new
  code with the guard removed, or with a weaker form of it.
- E2. **Both sides of each new branch:** option set and unset, input accepted and
  rejected, for each connection that uses it (#716, #879).
- E3. **Unit and integration tests.** Integration tests use the real server. If a
  test cannot exist, the PR says why. A live test of a mid-stream exception pins
  the server's output settings (`max_block_size`, `max_threads: 1`,
  `output_format_parallel_formatting: 0`,
  `http_write_exception_in_output_format`), so that the server sends the same
  rows before the exception block in each run. A Web live test also sets
  `enable_http_compression: 0`: with compression, the server keeps the first
  rows and answers 500 with no exception block (#975). An integration test that
  creates a user or a role also works on `local_cluster`, where nginx sends each
  request to one of two nodes: it creates them `ON CLUSTER '{cluster}'`, as
  `packages/client-common/__tests__/fixtures/read_only_user.ts` does, or it runs
  only on `TestEnv.LocalSingleNode`.
- E4. **The run exercises the PR's code.** A harness resolves the client from the
  checkout, not from npm. A new suite is in CI. A replaced runner keeps the
  old cases (#735, #920). An example in `examples/` runs alone in the CI
  examples run: it creates the tables that it uses (with `ENGINE` and
  `ORDER BY`), its fixture files are committed, and it ends with
  `await client.close()` (#693, #697).
- E5. **No silent skips.** A skipped test names its reason and issue. A missing
  test dependency fails the run (#708: a missing jinja2 skipped the template
  tests with only a warning).
- E6. **Assertions check the result,** not only "did not throw". A fuzz or a
  generator that leaves out some inputs needs a separate test for them.
- E7. **Runtimes:** Node.js 22, 24 and 26, Bun, and the Web client, where the code
  runs. If a runtime is not available locally, say so in one line and leave
  it to CI. Vitest with green tests but unhandled errors fails: check the
  exit code. Some Node.js releases have guards that hide a client bug:
  Node.js 22.23.4, 22.23.5, 24.22.3 and 26.13.1 drop a free socket with a
  pending read (a FIN of the server) when a request takes it from the pool;
  Node.js 22.12.0 and Bun 1.4.4 do not. For a change to socket reuse or
  keep-alive, also run the tests on Bun and in a `node:22.12-slim`
  container. Node.js 22 accepts a cut zstd frame with no error
  (nodejs/node#64592, fixed in 24.20.0 and 26.6.0). On such a runtime, the
  Node.js client checks the zstd frames itself (`ZstdFrames` in
  `packages/client-node/src/connection/compression.ts`) and fails a response
  that ends inside the frame with `Z_BUF_ERROR` (#1302). Run a test of response
  decompression with a cut body also on Node.js 22.
- E8. **Tests that wait for a fixed time.** A stub that emits `'response'` or
  `'socket'` after its own `sleep(0)`, or a local test server that closes a
  socket after the test's `sleep(0)`, depends on the waits of the client.
  When the client waits differently, the event can come before the client
  listens, and the test hangs or fails at random. The stub must wait until
  the client adds a new listener (a test can use one stub for several
  requests), and the server must react to the bytes of the request, not to
  a timer. Run the changed suites several times with a short
  `--testTimeout` to find such races. A test of a blocked event loop uses
  `blockEventLoop()` and `startServerInWorker()` from
  `packages/client-node/__tests__/utils/event_loop.ts`: a server in the
  test's own thread cannot act while the test blocks the loop (#1239).
- E9. **Types in test files.** In the client packages, `npm run typecheck`
  checks only `src/`, and Vitest removes types without checking them.
  `npm run typecheck:tests` checks the tests of `client-common` only. So
  read the types in changed `client-node` and `client-web` test files
  yourself: for example, a type annotation that names a value (a `const`
  object) is an error that no CI job finds there (#1103). Test configs and
  params are typed, not cast (`as ClickHouseSettings`, `as any`): a cast hides a
  misspelled option, such as `keep_alive: { enable: true }` for `enabled`, and
  the test then passes with the default (#597, #619, #820).
- E10. **Upstream SQL tests.** For transport, result-set or error-parsing changes,
  follow `tests/clickhouse-test-runner/AGENTS.md` and propose the
  `tests:run-core-sql` label. A change to the harness keeps it a faithful
  `clickhouse-client` replacement: it forwards the server settings, parses argv
  like the original, writes each output format as `clickhouse-client` does (a
  JSON `null` stays `null`), echoes each statement once, and rejects an unknown
  env value and an empty test selection (#706, #708, #1169). The harness
  reads SQL text with the token helpers of
  `tests/clickhouse-test-runner/src/lexer.ts`, not with a regular expression:
  a `FORMAT` in a string, a quoted name, a heredoc or a comment is not a
  clause, and a format name can be in each quote form that the server
  accepts (backticks, double quotes, `“…”`, also with no space after
  `FORMAT`). A wrong decision in `shouldDecode()` sends the statement
  through passthrough, so that the test passes with no decoder, or decodes
  a body of another format (#1318, #1322).

## F. Security and privacy

- F1. **No query text, request bodies or credentials in logs, errors or traces,**
  unless the user turned on the opt-in flag. Check each log call site and
  that the flag reaches it from the config. A user span attribute cannot set
  a reserved key such as `db.query.text` (#110, #520, #886, #950).
- F2. User values reach SQL only as query parameters or through the existing
  escaping. TLS and auth defaults are not weaker than before.

## G. Changelog, docs, CI and packaging

- G1. **Changelog** (rules in the root `AGENTS.md`): the right package
  changelogs, the version heading (released or not: `git tag`; without tags,
  a top heading that equals the `package.json` version is released), the
  section
  (a change of released behavior goes under `## Breaking changes` or
  `## Migration Notes`), and each claim checked against the code (#1141).
- G2. **Docs, skills and examples say what the code does:** option names, types,
  defaults, and what a method really does (`ping()` does not check
  credentials, `ping({ select: true })` does). They name only things that
  exist (#702). A code snippet in docs or skills is valid code in the language
  of its fence (no `import type` in a `js` block), and it imports or defines all
  that it uses (`createClient`, `client`, `crypto` from `node:crypto`) (#652,
  #805). This includes contributor docs (README, CONTRIBUTING,
  `AGENTS.md`, harness docs). Run the `docs-drift-reviewer` agent in
  report-only mode.
- G3. **Publish workflows:** the three client publish workflows push-trigger
  only on `release` (`main` never publishes) and publish `latest` by a
  `workflow_dispatch` on `release`. Their path filters include
  `packages/client-common/**` and the files that `prepack` copies. The
  other publish workflows run only by hand (#914). A publish workflow, and a
  workflow that uses the shared Cloud service, has a `concurrency` group at
  workflow level (`needs:` orders the jobs of one run only). With
  `cancel-in-progress: true`, the key separates the triggers
  (`github.event_name`), so that a manual run does not cancel a push run (#670).
  With `cancel-in-progress: false`, a stuck run blocks the queue for GitHub's
  default of 6 hours, so each job has `timeout-minutes` (#1076). A privileged
  workflow (a publish, or one that runs on `pull_request_target` or
  `workflow_run`) runs only trusted code: under `pull_request_target` it never
  checks out the head or the merge commit of the PR, and a `workflow_dispatch`
  publish runs only on its branch (`if: github.ref == 'refs/heads/release'`)
  (#669, #958).
- G4. **CI supply chain:** third-party actions pinned to a commit SHA, explicit
  `permissions:`, a dependency gate that fails closed (#769, #886). Also pinned:
  the actions of GitHub, such as actions/checkout, a script that a workflow
  downloads (a URL with a commit SHA, not a branch), and the installs that a
  workflow runs (`npm ci`, not `npm install`; Python packages by hash) (#644,
  #958, #1076). Shell in `run:` steps: a step with no `shell:` runs `bash -e`,
  and `shell: bash` adds `-o pipefail`. A step that uses the output of a command
  checks that the command succeeded (`if out=$(curl -sf ...); then`), and does
  not hide its failure with `|| true` (#1045).
- G5. **Package config:** `main`, `types` and `exports` point to files that the
  build emits; a devDependency that raises the Node.js floor updates
  `engines.node` (#885, #643). A lint or `tsconfig` change drops no check: a
  check that leaves `tsconfig.base.json` comes back as an ESLint rule that fails
  the lint, and an ignore entry does not leave out a whole type of file (#40,
  #646). The ESLint configs make each rule a warning (`onlyWarn()` in
  `eslint.config.base.mjs`), and the lint scripts run `eslint --max-warnings=0`,
  so a warning fails CI (#848). A new or bumped dependency keeps the peer ranges
  compatible (the Vitest browser packages need the exact `vitest` version) and
  leaves one copy of a package with shared state (the OpenTelemetry core
  package), and the same PR brings the config changes that it needs (#553, #697,
  #816, #852). A change of the Node.js floor or of the CI matrix also updates
  the Node.js versions that README, CONTRIBUTING, RELEASING and the skills
  state. These call a version LTS only from its Active LTS date: an even release
  becomes LTS in October of its year (#705, #735, #906).

## Low-value findings

Maintainers rejected these kinds again and again. Do not drop them: report
each one as a `nit` in one line, unless you can show a real failure (a test,
a trace, a run), which makes it a normal finding. A CI or script change that
does not do what it says is always a normal finding.

- claims that nobody checked ("implicit conversion", "invalid syntax", "out of
  memory risk") with no test or trace;
- the wording of comments, PR descriptions and doc margins;
- the intent of test code (a helper started without `await` on purpose);
- runtime validation in hot-path writers of what the value's type already
  guarantees or the server rejects (not a check that stops wrong bytes or an
  endless loop: #911, #915), a second guard after validation, or a guard for
  an API that all supported runtimes have;
- a breaking or deprecation note for a version that was never released;
- a fix or a test for an API marked `@deprecated`: it is never released
  (#892, #964 were closed);
- performance claims with no measurement, unless the code shows the
  avoidable work (a copy of a whole body only to count its bytes, string
  concatenation per row) (#828, #908);
- node/web duplication.

## Commands

- Set up a checkout: the `setup` skill, but install with `npm ci`, not
  `npm install`; then `npm run build`.
- Unit tests, no server: `npm run test:node:unit`, `npm run test:web:unit`.
  One file (by name): `npm --prefix packages/client-node run test:unit -- run
<name>`. The Web unit tests need a browser: `npx playwright install
chromium`.
- Integration tests: `npm run test:node:integration`,
  `npm run test:web:integration`. They need ClickHouse on port 8123:
  `docker compose up -d` from the main checkout. In a second worktree, start
  the main checkout's containers: Compose uses fixed container names.
- `npm run lint`, `npm run typecheck` (only `src/` in the client packages),
  `npm run typecheck:tests` (only the tests of `client-common`),
  `npm run prettier:check`.
- `npm install` can change `package-lock.json`; `npm ci` does not. Do not
  restore a lockfile with `git checkout`: the change under review can have
  lockfile edits on purpose.
- Other Node.js versions: the `node:22`, `node:24-slim` and `node:26.15.1-slim`
  images with `docker run --rm --network host` (then `127.0.0.1:8123` is the
  local server). A `node_modules` folder of macOS does not work in a Linux
  container: run `npm ci` in a copy of the checkout, or bundle a script with
  `npx esbuild <file> --bundle --platform=node --format=cjs`.
- A performance claim needs numbers from the same machine: the old build,
  the new build and a plain baseline (for example `http.request()`), with
  several runs (`benchmarks/transport/` has a latency benchmark).
