#!/usr/bin/env node
// CI speed guard: fails every pull request while a job of CI, Performance or Site runs more than
// 10% slower on main than its baseline (.ci-speed-baseline.json). See docs/performance.md.
//
//   node scripts/ci-speed.mjs collect [--out ci-speed.json]   read main's runs (ci-speed.yml)
//   node scripts/ci-speed.mjs check [--data ci-speed.json]    compare them with the baseline
//   node scripts/ci-speed.mjs recheck --slow true|false        re-run open PRs' stale CI speed job
//   npm run ci-speed:update [-- --raise "<workflow> / <job>"]  lower baselines (or raise one)
//
// A job's time is the median of its last WINDOW warm runs on main since the baseline file's
// `since`. Warm: the run rebuilt no cache (a Cargo.lock or package-lock change makes the Rust jobs
// about 3× slower, and that isn't a slowdown anyone can fix). A job with no number in the
// baseline file is measured against the median of its first WINDOW warm runs since `since`.
// Reads GitHub through the `gh` CLI (GH_TOKEN in Actions, your login locally).
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

export const WINDOW = 10;
/** More than this fraction over the baseline fails… */
export const SLOWER = 0.1;
/** …when it is also at least this many seconds, so a 40 s job doesn't fail on 5 s of noise. */
export const FLOOR_SECONDS = 15;
/** `update` lowers a baseline only when the median is this much under it (not on noise). */
export const LOWER = 0.05;
/** A post step that runs this long saved a cache, so the job started without one. */
const CACHE_SAVE_SECONDS = 10;
const WORKFLOWS = ["ci.yml", "perf.yml", "site.yml"];
const ARTIFACT = "ci-speed-data";
/** The most runs GitHub lists for one filtered query. */
const LISTING_CAP = 1000;
const STALE_MS = 2 * 24 * 60 * 60 * 1000;

const repoRoot = join(import.meta.dirname, "..");
const BASELINE_FILE = join(repoRoot, ".ci-speed-baseline.json");

const seconds = (from, to) => Math.round((Date.parse(to) - Date.parse(from)) / 1000);

export function median(values) {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = sorted.length >> 1;
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

/**
 * Whether a run (its jobs, as the Actions API returns them) rebuilt a cache: the Rust jobs'
 * "fills the cache" step ran, or a cache's post step took long enough to have saved one.
 */
export function isCold(jobs) {
  return jobs.some((job) =>
    (job.steps ?? []).some(
      (step) =>
        step.conclusion === "success" &&
        (/fills the cache/i.test(step.name) ||
          (/^Post /.test(step.name) &&
            /cache|setup-build|setup-node|setup-playwright/i.test(step.name) &&
            seconds(step.started_at, step.completed_at) >= CACHE_SAVE_SECONDS)),
    ),
  );
}

/** One run as the guard keeps it: its workflow, when, whether warm, each passing job's time. */
export function runRecord(run, jobs) {
  return {
    workflow: run.name,
    id: run.id,
    attempt: run.run_attempt,
    url: run.html_url,
    createdAt: run.created_at,
    cold: isCold(jobs),
    jobs: Object.fromEntries(
      jobs
        .filter((job) => job.conclusion === "success")
        .map((job) => [job.name, seconds(job.started_at, job.completed_at)]),
    ),
  };
}

/**
 * Each job's verdict. `runs` are run records, `baseline` the baseline file.
 * Status: `collecting` (fewer than WINDOW warm runs), `ok`, `slower`.
 */
export function evaluate(runs, baseline) {
  const warm = runs
    .filter((run) => run.createdAt >= baseline.since && !run.cold)
    .sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  const samples = new Map();
  for (const run of warm) {
    for (const [job, time] of Object.entries(run.jobs)) {
      const key = `${run.workflow} / ${job}`;
      if (!samples.has(key)) samples.set(key, []);
      samples.get(key).push({ time, url: run.url });
    }
  }
  const keys = [...new Set([...samples.keys(), ...Object.keys(baseline.baselines ?? {})])].sort();
  return keys.map((key) => {
    const list = samples.get(key) ?? [];
    const explicit = baseline.baselines?.[key];
    if (list.length < WINDOW) {
      return { key, status: "collecting", count: list.length, baseline: explicit ?? null };
    }
    const recent = list.slice(-WINDOW);
    const now = median(recent.map((s) => s.time));
    const base = explicit ?? median(list.slice(0, WINDOW).map((s) => s.time));
    const slower = now - base > base * SLOWER && now - base >= FLOOR_SECONDS;
    return {
      key,
      status: slower ? "slower" : "ok",
      count: list.length,
      baseline: base,
      explicit: explicit != null,
      median: now,
      runs: recent.map((s) => s.url),
    };
  });
}

/** The baseline file after `update`: lower what got faster, raise only what `raise` names. */
export function updated(baseline, rows, raise = []) {
  const unknown = raise.filter((key) => !rows.some((row) => row.key === key && row.median != null));
  if (unknown.length) throw new Error(`No measured job named ${unknown.join(", ")}`);
  const baselines = { ...baseline.baselines };
  for (const row of rows) {
    if (row.median == null) continue;
    if (raise.includes(row.key)) baselines[row.key] = Math.round(row.median);
    else if (row.median <= row.baseline * (1 - LOWER)) baselines[row.key] = Math.round(row.median);
    else if (!row.explicit) baselines[row.key] = Math.round(row.baseline);
  }
  const sorted = Object.fromEntries(
    Object.entries(baselines).sort(([a], [b]) => a.localeCompare(b)),
  );
  return { ...baseline, baselines: sorted };
}

const minutes = (s) =>
  s >= 60 ? `${Math.floor(s / 60)}m ${Math.round(s % 60)}s` : `${Math.round(s)}s`;

/** The job summary: a table of every job, then the runs behind any that got slower. */
export function report(rows) {
  const lines = [
    "### CI speed",
    "",
    `Median of each job's last ${WINDOW} warm runs on main, against its baseline. A job fails when it is` +
      ` over ${SLOWER * 100}% and at least ${FLOOR_SECONDS} s slower.`,
    "",
    "| Job | Baseline | Now | Change | Status |",
    "| --- | ---: | ---: | ---: | --- |",
  ];
  for (const row of rows) {
    if (row.status === "collecting") {
      const base = row.baseline == null ? "–" : minutes(row.baseline);
      lines.push(`| ${row.key} | ${base} | – | – | collecting (${row.count}/${WINDOW} runs) |`);
      continue;
    }
    const change = Math.round((row.median / row.baseline - 1) * 100);
    const lower =
      row.median <= row.baseline * (1 - LOWER) ? " (`npm run ci-speed:update` can lower it)" : "";
    const status = row.status === "slower" ? "**slower**" : `ok${lower}`;
    const base = `${minutes(row.baseline)}${row.explicit ? "" : "\\*"}`;
    lines.push(
      `| ${row.key} | ${base} | ${minutes(row.median)} | ${change > 0 ? "+" : ""}${change}% | ${status} |`,
    );
  }
  lines.push(
    "",
    `\\* Not in .ci-speed-baseline.json yet: the median of the job's first ${WINDOW} warm runs.`,
  );
  for (const row of rows.filter((r) => r.status === "slower")) {
    lines.push("", `**${row.key}**: ${row.runs.map((url, i) => `[${i + 1}](${url})`).join(" ")}`);
  }
  return lines.join("\n");
}

// --- GitHub ---

function gh(args) {
  for (let attempt = 1; ; attempt++) {
    try {
      return execFileSync("gh", args, { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
    } catch (error) {
      if (attempt === 3) throw error;
      execFileSync("sleep", [String(attempt * 5)]);
    }
  }
}

function repo() {
  if (process.env.GH_REPO) return process.env.GH_REPO;
  const url = execFileSync("git", ["remote", "get-url", "origin"], { encoding: "utf8" }).trim();
  return url.replace(/^.*github\.com[:/]/, "").replace(/\.git$/, "");
}

const lines = (text) =>
  text
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line));

/**
 * Every successful push or hand-started run on main since `since`, with its jobs. A run already in
 * `previous` (same id and attempt) is reused, so only new runs cost an API call.
 */
export function collect(repoName, since, previous = []) {
  const known = new Map(previous.map((run) => [`${run.id}:${run.attempt}`, run]));
  const runs = [];
  for (const file of WORKFLOWS) {
    const listed = lines(
      gh([
        "api",
        "--paginate",
        `repos/${repoName}/actions/workflows/${file}/runs?branch=main&status=success&created=${encodeURIComponent(`>=${since}`)}&per_page=100`,
        "--jq",
        ".workflow_runs[] | {id, run_attempt, name, created_at, html_url, event, repo: .head_repository.full_name}",
      ]),
    );
    // Pushes, and runs started by hand on main (more samples when a block is noise). A fork's
    // branch named main shows up under branch=main too, so the repo is checked.
    const ours = listed.filter(
      (run) => (run.event === "push" || run.event === "workflow_dispatch") && run.repo === repoName,
    );
    for (const run of ours) {
      const saved = known.get(`${run.id}:${run.run_attempt}`);
      if (saved) {
        runs.push(saved);
        continue;
      }
      const jobs = JSON.parse(
        gh(["api", `repos/${repoName}/actions/runs/${run.id}/jobs?per_page=100`]),
      ).jobs;
      runs.push(runRecord(run, jobs));
    }
    // GitHub lists at most 1,000 runs per query. Once a workflow passes that, its oldest runs
    // (which set the baselines measured from the first runs) come from the previous data.
    if (listed.length >= LISTING_CAP) {
      const oldest = listed.reduce(
        (min, run) => (run.created_at < min ? run.created_at : min),
        listed[0].created_at,
      );
      runs.push(
        ...previous.filter(
          (run) =>
            run.workflow === listed[0].name && run.createdAt >= since && run.createdAt < oldest,
        ),
      );
    }
  }
  return { generatedAt: new Date().toISOString(), since, runs };
}

/**
 * The newest data ci-speed.yml saved on main of this repository (a fork's branch named main can
 * upload an artifact of the same name), or null.
 */
function savedData(repoName) {
  // GitHub can return an older artifact first, even when the latest run has finished.
  const id = gh([
    "api",
    `repos/${repoName}/actions/artifacts?name=${ARTIFACT}&per_page=50`,
    "--jq",
    '[.artifacts[] | select(.workflow_run.head_branch == "main" and .workflow_run.head_repository_id == .workflow_run.repository_id and (.expired | not))] | max_by(.created_at).workflow_run.id // empty',
  ]).trim();
  if (!id) return null;
  const dir = mkdtempSync(join(tmpdir(), "ci-speed-"));
  try {
    gh(["run", "download", id, "-R", repoName, "-n", ARTIFACT, "-D", dir]);
    return JSON.parse(readFileSync(join(dir, "ci-speed.json"), "utf8"));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** The saved data when it is fresh and covers `since`, else a collection that reuses it. */
function latestData(repoName, since) {
  const saved = savedData(repoName);
  if (saved && Date.now() - Date.parse(saved.generatedAt) < STALE_MS && saved.since <= since) {
    return saved;
  }
  console.log("No fresh saved measurements from main: reading main's runs.");
  return collect(repoName, since, saved?.runs);
}

/**
 * Re-runs the CI speed job of each open pull request whose latest CI run disagrees with main's
 * verdict: passed while main is slower (the ruleset doesn't make a branch re-run its checks, so
 * it could merge on that old result), or failed once main is fast again. Re-running a job re-runs
 * the Checks that need it. A PR labelled ci-speed-fix is left alone; a run still in progress
 * reads the new verdict itself.
 */
function recheck(repoName, slow) {
  const stale = slow ? "success" : "failure";
  const prs = lines(
    gh([
      "api",
      "--paginate",
      `repos/${repoName}/pulls?state=open&per_page=100`,
      "--jq",
      '.[] | select([.labels[].name] | index("ci-speed-fix") | not) | {number, sha: .head.sha}',
    ]),
  );
  for (const pr of prs) {
    const run = gh([
      "api",
      `repos/${repoName}/actions/workflows/ci.yml/runs?head_sha=${pr.sha}&event=pull_request&per_page=1`,
      "--jq",
      '.workflow_runs[0] | select(.status == "completed") | .id // empty',
    ]).trim();
    if (!run) continue;
    const id = gh([
      "api",
      `repos/${repoName}/actions/runs/${run}/jobs?per_page=100`,
      "--jq",
      `.jobs[] | select(.name == "CI speed" and .conclusion == "${stale}") | .id`,
    ]).trim();
    if (!id) continue;
    try {
      gh(["api", "-X", "POST", `repos/${repoName}/actions/jobs/${id}/rerun`]);
      console.log(`Re-checking #${pr.number}.`);
    } catch (error) {
      console.log(`::warning::Couldn't re-run #${pr.number}'s CI speed job: ${error.message}`);
    }
  }
}

function main() {
  const [command, ...args] = process.argv.slice(2);
  const option = (name) => {
    const i = args.indexOf(name);
    return i >= 0 ? args[i + 1] : undefined;
  };
  const baseline = JSON.parse(readFileSync(BASELINE_FILE, "utf8"));
  const repoName = repo();

  if (command === "recheck") {
    const slow = option("--slow");
    if (slow !== "true" && slow !== "false") throw new Error("recheck needs --slow true|false");
    recheck(repoName, slow === "true");
    return;
  }

  if (command === "collect") {
    const out = option("--out") ?? "ci-speed.json";
    const data = collect(repoName, baseline.since, savedData(repoName)?.runs);
    writeFileSync(out, `${JSON.stringify(data)}\n`);
    console.log(`${data.runs.length} runs since ${baseline.since} → ${out}`);
    return;
  }

  const file = option("--data");
  const data = file ? JSON.parse(readFileSync(file, "utf8")) : latestData(repoName, baseline.since);
  const rows = evaluate(data.runs, baseline);

  if (command === "update") {
    const raise = args.flatMap((arg, i) => (args[i - 1] === "--raise" ? [arg] : []));
    const next = updated(baseline, rows, raise);
    writeFileSync(BASELINE_FILE, `${JSON.stringify(next, null, 2)}\n`);
    for (const [key, value] of Object.entries(next.baselines)) {
      const before = baseline.baselines?.[key];
      if (before !== value)
        console.log(`${key}: ${before == null ? "new" : minutes(before)} → ${minutes(value)}`);
    }
    return;
  }

  if (command !== "check") {
    console.error("usage: ci-speed.mjs collect|check|recheck|update (see the top of this file)");
    process.exit(2);
  }
  const text = report(rows);
  if (process.env.GITHUB_STEP_SUMMARY)
    writeFileSync(process.env.GITHUB_STEP_SUMMARY, `${text}\n`, { flag: "a" });
  console.log(text);
  const slower = rows.filter((row) => row.status === "slower");
  if (process.env.GITHUB_OUTPUT) {
    writeFileSync(process.env.GITHUB_OUTPUT, `slow=${slower.length > 0}\n`, { flag: "a" });
  }
  if (!slower.length) return;
  const exempt = process.env.CI_SPEED_FIX === "true";
  for (const row of slower) {
    const what = `${row.key} takes ${minutes(row.median)} on main (median of ${WINDOW} warm runs), over its ${minutes(row.baseline)} baseline.`;
    console.log(`::${exempt ? "warning" : "error"}::${what}`);
  }
  if (exempt) {
    console.log("Passing anyway: this pull request is labelled ci-speed-fix.");
    return;
  }
  console.log(
    "CI got slower on main, so pull requests are blocked until it is fast again. Fix it in a pull" +
      " request labelled ci-speed-fix (the label lets it through), or accept the slowdown with" +
      ' `npm run ci-speed:update -- --raise "<job>"`. If the runs above look like runner noise, run' +
      " that workflow on main for more samples (`gh workflow run ci.yml --ref main`; perf.yml for" +
      " Performance, site.yml for Site). docs/performance.md#ci-speed explains.",
  );
  process.exitCode = 1;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) main();
