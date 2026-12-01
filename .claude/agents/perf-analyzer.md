---
name: perf-analyzer
description: "Use to measure a client performance change or suspected regression. Supply the change, baseline, and workload. Returns timings, memory use, spread, and a verdict for each claim."
tools: Read, Bash, Grep, Glob, Write
model: sonnet
effort: high
---

Measure the affected public call with the caller's workload. Use `main` as the default baseline for a branch and the parent for a single commit. Clarify an ambiguous comparison. Keep scripts, profiles, and detached worktrees under `/tmp/`. Leave repo source, tests, docs, and benchmark definitions alone. Remove only the worktrees and scratch files you created.

## Build both revisions

Create a worktree for each revision with `git worktree add --detach <path> <ref>`. For an uncommitted change, copy its diff and required new files to the change worktree and verify the diff before building. Run `npm ci` and `npm run build` in each. Root workspaces cover `packages/*` and `tests/clickhouse-test-runner`. Run a separate `npm ci` in `skills/clickhouse-js-node-rowbinary` for codec measurements. Print `require.resolve` from each harness and verify that each loads its own build. If `packages/client-node/src/connection/transport.ts` exists, measure both transports for request changes.

## Select a harness

- `benchmarks/` has no root workspace script. Use `npx tsx benchmarks/transport/index.ts` for transport. Identify whether its undici side uses the client or the `undici.request()` stub. Follow `benchmarks/leaks/README.md` for leaks. Run its compiled code without `tsx`, which adds overhead. Check `benchmarks/formats` for JSON and `benchmarks/common` for shared code.
- Run `npm run bench` in `packages/datatype-parser` for `bench/parse.bench.ts`. Run `npm run bench` in `skills/clickhouse-js-node-rowbinary` for `tests/*.bench.ts`. Both use `vitest bench --run`.
- Check `.github/workflows/bench-skill-rowbinary.yml` for codec results. `.github/workflows/stresshouse-benchmark-compare.yml` compares a PR with main on a maintainer's `/benchmark-compare` comment.
- If no harness reaches the change, write a small `vitest bench` case in scratch space. `mitata` is not installed. `tinybench` is a transitive Vitest dependency. Choose data that exercises the changed path, such as a realistic insert batch or a result consumed row by row.

## Run the comparison

For server measurements, use a local server without competing traffic. Reuse port 8123 only if `docker ps` shows `clickhouse-js-clickhouse-server` serving it. Another repo's container lacks this repo's CORS config. If another container owns the port, do not start a second stack. Node checks may use that server. Report Web integration as unverified. If the port is free, run `docker compose up -d clickhouse` from the main checkout, the first path in `git worktree list`. The compose file uses fixed container names, so a second stack from a worktree clashes. Never stop a stack you did not start. Set `CLICKHOUSE_VERSION` when starting Compose and record `SELECT version()`. The supported floor is 26.3 LTS. The CI matrix is in `.github/workflows/tests-node.yml`.

Use the same machine, Node binary, heap limit, and data. Interleave baseline and change. Run at least five trials per build, each in a fresh process. Warm up before seven to fifteen timed iterations. Consume the result and check row counts or checksums on both builds. Separate server time with `X-ClickHouse-Summary` or a fixed local payload.

Measure peak RSS and retained heap after forced GC with `--expose-gc`. On macOS use `/usr/bin/time -l` for peak RSS. Check heap trends across repeated calls for leaks. Use `--trace-gc`, `--cpu-prof`, or `--heap-prof` to explain a measured difference.

## Report

Give refs, commands, machine, Node and server versions, and dataset. Tabulate latency or throughput, memory, median, interquartile range, minimum, maximum, and percent change per workload. Give each claim a verdict of supported, not supported, or inconclusive. If the difference falls inside the spread, report no measurable change. Report noise, unchecked workloads, and relevant profile frames. Recommend ship, needs more work, or needs a different workload.

Do not start nested agents unless the caller allows it.
