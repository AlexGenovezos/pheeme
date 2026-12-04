# CI speed guard

## Why

#500 and #503 (merged 2026-12-04) made CI, Performance and Site much faster. Alex wants
to keep that speed-up: when CI gets about 10% slower, it should stop being possible to merge
until someone makes it fast again.

## Goals

- Every pull request is blocked while a CI job on main runs more than 10% slower than its
  baseline (Alex picked this over blocking only the guilty PR, or only a red check on main).
- The failure names the slow job, its baseline, its current time, and the runs it measured.
- The baseline only goes down. Making CI faster lowers it; a slowdown can't quietly become
  the new normal.

## Non-goals

- Finding the PR that caused the slowdown (option B). One run per PR is too noisy at 10%, and
  re-running each PR's jobs several times costs too many runner minutes.
- Measuring queue time. A busy macOS runner pool isn't something a PR can fix.

## Anti-goals

- A check that fails at random. On main the same job's time already varies 2–3× from run to
  run. If the guard trips on noise, it gets ignored or deleted, and then it guards nothing.

## What the data says (40 green main CI runs, back-tested 2026-12-04)

- Most of the swing is two modes. A run whose Rust cache misses (a `Cargo.lock` change: the
  step "Build the app binary (fills the cache for the bundles)" runs) is about 3× slower
  than a warm one. Post-speed-up Linux Rust checks: warm 166–215 s, miss 554 s.
- Warm runs are fairly tight on Linux and Windows. Warm runs on macOS still vary from 264 s
  to 456 s.
- After the speed-up, main had 5 green CI runs.

## Approaches

1. **Median of recent warm runs on main, compared with a committed baseline (chosen).**
   Read the last 10 successful main runs for each job, drop cache-miss runs, take the median,
   and fail when it is above baseline × 1.10. The method is cheap and robust to single
   outliers, and it follows the repo's existing patterns (`cache-budget.yml` for the API
   read, `.duplication-baseline.json` and `dupes:update` for the baseline). It reacts slowly:
   a slowdown shows only after about half the window is slow.
2. Re-time each PR several times against the same number of main runs. This blames the
   right PR, but it multiplies runner minutes, which works against the point of the guard.
   Rejected.
3. Track proxies such as crate count, test count or CPU time instead of wall clock. These
   are less noisy, but they aren't the thing Alex is waiting on, and they miss slowdowns
   from caches and setup. Rejected.

## Design (as built)

- **`.ci-speed-baseline.json`** (committed): `since` (the merge of #503,
  2026-12-04T05:42:13Z; older runs don't count) and per-job baselines in seconds, keyed
  `"<workflow> / <job>"`. A job without a number is measured against the median of its first
  10 warm runs since `since`, so no one has to seed numbers by hand from the few post-speed-up
  runs.
- **`scripts/ci-speed.mjs`** (pure logic tested in `scripts/ci-speed.test.mjs`): `collect` reads
  every successful push and hand-started run on main of CI, Performance and Site since `since`
  with its jobs, reusing the records of the last artifact so only new runs cost an API call; `check` evaluates; `update` rewrites the
  baselines. A run is cold, and skipped, when the Rust jobs' "fills the cache" step ran or a
  cache's post step took 10 s or more. A job is gated only once it has 10 warm runs. It fails
  when the median of its last 10 is more than 10% over the baseline and at least 15 s over it. The 15 s
  floor keeps jobs under 150 s (and the 3 s `Checks` jobs) from failing on runner noise; for
  every job over 150 s the limit is exactly 10%.
- **Measured on main, not per PR.** Reading the runs costs ~100 API calls, and `GITHUB_TOKEN`
  allows 1,000 an hour per repo. So `ci-speed.yml` (`workflow_run` after CI, Performance and
  Site on main, plus daily) collects and saves the `ci-speed-data` artifact, and fails as a red
  mark on main when a job is slower. The `CI speed` job in `ci.yml` runs on pull requests,
  downloads the newest artifact from main (falling back to collecting when it's missing or
  over 2 days old), evaluates against the PR's own baseline file, and is in `checks`' `needs`.
  The ruleset already requires `Checks (<os>)`, so it needs no change. It doesn't require
  branches to be up to date, so a PR that passed before main got slower could still merge: when
  each collection re-runs the `CI speed` job of every open PR whose result disagrees with the new
  verdict (`recheck`, with `actions: write`): passed while main is slower, or failed once it is
  fast again. That re-runs the `Checks` that need it. GitHub lists at most 1,000 runs per query,
  so `collect` also keeps earlier records that dropped off the listing.
- **`npm run ci-speed:update`** writes every measured job's baseline into the file and lowers
  those whose median is ≥5% under it (not on smaller noise, so the ratchet doesn't creep down
  on luck). `--raise "<job>"` sets one to its current median: an explicit, reviewable
  acceptance of a slowdown.
- **Unblocking:** a PR labelled `ci-speed-fix` passes (labels are read at run time, so a re-run
  after labelling works). Because every merge is blocked, main gets no new samples while a
  block is on; `ci.yml` gained `workflow_dispatch`, so `gh workflow run ci.yml --ref main` adds
  samples when a block looks like noise.
- **Docs:** `docs/performance.md#ci-speed`, and both commands in CLAUDE.md.

## Back-test (120 main runs, 2026-11-23 → 12-04)

With the first window as baseline, the guard would have blocked for most of that stretch. This
was real growth, matching the Linux trend, before the speed-up: macOS Rust checks +55%,
Windows +33%, Linux +10%, heap soak +16%, Web checks +18%. Bootstrapping the last 15 warm runs
puts the chance of a pure-noise block per main state at about 6% for macOS Rust checks, under
1% for the Linux, Windows and Site jobs, and under 8% for the jobs below 150 s before the
floor. The threshold was not widened; `--raise` and extra samples are the outlets.
