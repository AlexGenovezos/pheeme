import { describe, expect, it } from "vitest";
import { evaluate, isCold, median, report, runRecord, updated, WINDOW } from "./ci-speed.mjs";

const at = (s) => new Date(Date.UTC(2026, 11, 4) + s * 1000).toISOString();
const step = (name, secs, conclusion = "success") => ({
  name,
  conclusion,
  started_at: at(0),
  completed_at: at(secs),
});
const job = (name, secs, steps = [], conclusion = "success") => ({
  name,
  conclusion,
  started_at: at(0),
  completed_at: at(secs),
  steps,
});

/** Warm CI runs, one per hour from `since`, with Lint taking each of `times`. */
const runs = (times, { start = 0, cold = [] } = {}) =>
  times.map((time, i) => ({
    workflow: "CI",
    id: start + i,
    url: `run/${start + i}`,
    createdAt: at((start + i + 1) * 3600),
    cold: cold.includes(i),
    jobs: { Lint: time },
  }));

const since = at(0);
const tens = (n, time) => Array.from({ length: n }, () => time);

describe("CI speed guard", () => {
  it("takes the median", () => {
    expect(median([3, 1, 2])).toBe(2);
    expect(median([4, 1, 2, 3])).toBe(2.5);
  });

  it("spots runs that rebuilt a cache", () => {
    expect(
      isCold([
        job("Rust", 300, [
          step("Rust tests", 200),
          step("Post Run ./.github/actions/setup-build", 1),
        ]),
      ]),
    ).toBe(false);
    expect(
      isCold([
        job("Rust", 300, [step("Build the app binary (fills the cache for the bundles)", 60)]),
      ]),
    ).toBe(true);
    expect(
      isCold([
        job("Rust", 300, [
          step("Build the app binary (fills the cache for the bundles)", 0, "skipped"),
        ]),
      ]),
    ).toBe(false);
    expect(isCold([job("Rust", 300, [step("Post Run ./.github/actions/setup-build", 49)])])).toBe(
      true,
    );
    expect(isCold([job("Web", 90, [step("Post Run actions/cache@55cc8345", 12)])])).toBe(true);
    expect(
      isCold([job("Web", 90, [step("Post Run ./.github/actions/setup-playwright", 12)])]),
    ).toBe(true);
    expect(isCold([job("Web", 90, [step("Post Run actions/checkout@3d3c", 30)])])).toBe(false);
  });

  it("keeps each passing job's time", () => {
    const run = { id: 1, run_attempt: 2, name: "CI", created_at: at(0), html_url: "u" };
    expect(runRecord(run, [job("Lint", 120), job("Bundle", 0, [], "skipped")])).toEqual({
      workflow: "CI",
      id: 1,
      attempt: 2,
      url: "u",
      createdAt: at(0),
      cold: false,
      jobs: { Lint: 120 },
    });
  });

  it("collects until a job has a full window of warm runs", () => {
    const [row] = evaluate(runs(tens(WINDOW, 100), { cold: [0] }), { since, baselines: {} });
    expect(row).toMatchObject({ key: "CI / Lint", status: "collecting", count: WINDOW - 1 });
  });

  it("measures against the first window when the file has no number", () => {
    const [row] = evaluate(runs([...tens(WINDOW, 200), ...tens(WINDOW, 250)]), {
      since,
      baselines: {},
    });
    expect(row).toMatchObject({ status: "slower", baseline: 200, median: 250, explicit: false });
  });

  it("fails only past 10% of the baseline", () => {
    const check = (time, base = 200) =>
      evaluate(runs(tens(WINDOW, time)), { since, baselines: { "CI / Lint": base } })[0].status;
    expect(check(220)).toBe("ok");
    expect(check(221)).toBe("slower");
  });

  it("gives a short job a few seconds' slack", () => {
    const check = (time) =>
      evaluate(runs(tens(WINDOW, time)), { since, baselines: { "CI / Lint": 40 } })[0].status;
    expect(check(54)).toBe("ok");
    expect(check(55)).toBe("slower");
  });

  it("ignores runs before `since` and cold runs", () => {
    const old = runs(tens(WINDOW, 999));
    const recent = runs(tens(WINDOW + 2, 200), { start: WINDOW, cold: [0, 1] });
    recent[0].jobs.Lint = recent[1].jobs.Lint = 999;
    const [row] = evaluate([...old, ...recent], {
      since: recent[0].createdAt,
      baselines: { "CI / Lint": 200 },
    });
    expect(row).toMatchObject({ status: "ok", median: 200, count: WINDOW });
  });

  it("only looks at the last window", () => {
    const [row] = evaluate(runs([...tens(WINDOW, 400), ...tens(WINDOW, 200)]), {
      since,
      baselines: { "CI / Lint": 200 },
    });
    expect(row.median).toBe(200);
    expect(row.runs).toHaveLength(WINDOW);
  });

  it("lowers baselines, and raises only what it is told to", () => {
    const baseline = {
      since,
      baselines: { "CI / Lint": 200, "CI / Test": 300, "CI / Build": 100 },
    };
    const rows = [
      { key: "CI / Lint", baseline: 200, median: 185, explicit: true },
      { key: "CI / Test", baseline: 300, median: 290, explicit: true },
      { key: "CI / Build", baseline: 100, median: 150, explicit: true },
      { key: "CI / New", baseline: 80.5, median: 82, explicit: false },
      { key: "CI / Young", status: "collecting", count: 3, baseline: null },
    ];
    expect(updated(baseline, rows).baselines).toEqual({
      "CI / Build": 100,
      "CI / Lint": 185,
      "CI / New": 81,
      "CI / Test": 300,
    });
    expect(updated(baseline, rows, ["CI / Build"]).baselines["CI / Build"]).toBe(150);
    expect(() => updated(baseline, rows, ["CI / Young"])).toThrow(/No measured job/);
  });

  it("reports every job and links the runs of a slower one", () => {
    const rows = [
      {
        key: "CI / Lint",
        status: "slower",
        baseline: 200,
        explicit: true,
        median: 250,
        runs: ["a", "b"],
      },
      { key: "CI / Test", status: "ok", baseline: 100, explicit: false, median: 90, runs: [] },
      { key: "CI / New", status: "collecting", count: 4, baseline: null },
    ];
    const text = report(rows);
    expect(text).toContain("| CI / Lint | 3m 20s | 4m 10s | +25% | **slower** |");
    expect(text).toContain(
      "| CI / Test | 1m 40s\\* | 1m 30s | -10% | ok (`npm run ci-speed:update` can lower it) |",
    );
    expect(text).toContain("| CI / New | – | – | – | collecting (4/10 runs) |");
    expect(text).toContain("**CI / Lint**: [1](a) [2](b)");
  });
});
