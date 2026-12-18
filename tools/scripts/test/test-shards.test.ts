import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { quarantined } from "../../vitest.shared.ts";
import { ALONE, SETUP, WORKERS, appSuites, integrationFiles, integrationLeft, packages, reportName, reportTimes, slowWarnings, split, staleWarning, unlistedAlone } from "../test-shards.mjs";

const unit = (id: string, files: string[], alone = false) => ({ id, dir: id, files, alone });

describe("the packages shards", () => {
  it("test what npm run test:packages tests", () => {
    expect(packages().map((p) => p.name)).toEqual(["@ghostly/core", "@ghostly/browser", "@ghostlytools/sdk", "@ghostly/extension", "@ghostlytools/cli", "@ghostly/mini-chess"]);
    expect(ALONE).toContain("packages/cli/test/twoPeers.test.ts");
  });

  it("run a file that runs alone first on a shard of its own, and the rest heaviest first to the least loaded", () => {
    const seconds = { a1: 100, a2: 50, b1: 120, c1: 30, long: 200 };
    const shards = split([unit("a", ["a1", "a2"]), unit("b", ["b1"]), unit("c", ["c1"]), unit("long", ["long"], true)], seconds, 3);
    expect(shards.map((s) => s.units.map((u) => u.id))).toEqual([["long"], ["a"], ["b", "c"]]);
    expect(shards.map((s) => s.load)).toEqual([200 * WORKERS, 150, 150]);
  });

  it("run other units after a file that runs alone, so its shard does not idle", () => {
    // Before, the long file's shard ran it only while the other ran a, b and c (210). Alone, long holds its runner
    // as long as 120 s of files that share it.
    const seconds = { a1: 120, b1: 60, c1: 30, long: 120 / WORKERS };
    const shards = split([unit("a", ["a1"]), unit("b", ["b1"]), unit("c", ["c1"]), unit("long", ["long"], true)], seconds, 2);
    expect(shards.map((s) => s.units.map((u) => u.id))).toEqual([["long", "b"], ["a", "c"]]);
    expect(shards.map((s) => s.load)).toEqual([180, 150]);
  });

  it("count a file with no recorded time as a typical one, and split the same way every time", () => {
    const seconds = { a1: 1, b1: 2, c1: 3 };
    const units = [unit("x", ["new1", "new2"]), unit("a", ["a1"]), unit("b", ["b1"]), unit("c", ["c1"])];
    const once = split(units, seconds, 2).map((s) => s.units.map((u) => u.id));
    expect(once).toEqual([["x", "a"], ["c", "b"]]);
    expect(split([...units].reverse(), seconds, 2).map((s) => s.units.map((u) => u.id))).toEqual(once);
  });

  it("cut a package too heavy for one shard by its files, and run each shard's files of it as one part", () => {
    // big weighs 300 of the 450 the 3 shards share (150 each): whole, its shard would take 300 and the others 90 and 60.
    const seconds = { b1: 120, b2: 80, b3: 60, b4: 40, c1: 90, d1: 60 };
    const big = { ...unit("big", ["b1", "b2", "b3", "b4"]), whole: true };
    const shards = split([big, unit("c", ["c1"]), unit("d", ["d1"])], seconds, 3);
    expect(shards.map((s) => s.load)).toEqual([160, 150, 140]);
    expect(shards.map((s) => s.units.map((u) => [u.id, u.files, u.whole]))).toEqual([
      [["big", ["b1", "b4"], false]],
      [["c", ["c1"], undefined], ["d", ["d1"], undefined]],
      [["big", ["b2", "b3"], false]],
    ]);
    // Every file once, and the same split whatever order the units come in.
    expect(shards.flatMap((s) => s.units.flatMap((u) => u.files)).sort()).toEqual(Object.keys(seconds).sort());
    expect(split([unit("d", ["d1"]), unit("c", ["c1"]), { ...big }], seconds, 3)).toEqual(shards);
  });

  it("cut a package that would take the least loaded shard over its share, even one lighter than the share", () => {
    // 2026-12-06, the integration run on two runners: twoPeers alone (124 s, weighing 373), the CLI's files (666) and
    // the browser's (523), each under the share (781). Whole, the browser went beside twoPeers: 896 s against 666, and
    // the next medians took that runner to 956, over the 950 s pin below. Here: long, a and b, the same way.
    const seconds = { a1: 200, a2: 180, a3: 160, a4: 100, b1: 160, b2: 140, b3: 120, b4: 80, long: 120 };
    const shards = split([unit("a", ["a1", "a2", "a3", "a4"]), unit("b", ["b1", "b2", "b3", "b4"]), unit("long", ["long"], true)], seconds, 2);
    expect(shards.map((s) => s.load)).toEqual([740, 760]);
    expect(shards.map((s) => s.units.map((u) => [u.id, u.files, u.whole]))).toEqual([
      [["long", ["long"], undefined], ["b", ["b1", "b2", "b4"], false]],
      [["a", ["a1", "a2", "a3", "a4"], undefined], ["b", ["b3"], false]],
    ]);
  });

  it("keep a cut package whole when all its files land on one shard", () => {
    const seconds = { b1: 50, b2: 50, c1: 10 };
    const shards = split([{ ...unit("big", ["b1", "b2"]), whole: true }, unit("c", ["c1"])], seconds, 1);
    expect(shards[0].units.map((u) => [u.id, u.files, u.whole])).toEqual([["big", ["b1", "b2"], true], ["c", ["c1"], undefined]]);
  });

  it("warn when more than a tenth of the files have no recorded time", () => {
    const files = Array.from({ length: 20 }, (_, i) => `f${i}`);
    const seconds = Object.fromEntries(files.map((f) => [f, 1]));
    expect(staleWarning([unit("a", files)], seconds)).toBeNull();
    expect(staleWarning([unit("a", files), unit("b", ["new1", "new2"])], seconds)).toBeNull();
    expect(staleWarning([unit("a", files), unit("b", ["new1", "new2", "new3"])], seconds)).toMatch(/^::warning::3 of the 23 test files have no time/);
  });

  it("name the files with no recorded time in that warning, the first ten", () => {
    const files = Array.from({ length: 20 }, (_, i) => `f${i}`);
    const seconds = Object.fromEntries(files.map((f) => [f, 1]));
    expect(staleWarning([unit("a", files), unit("b", ["new3", "new1", "new2"])], seconds)).toContain("(new1, new2, new3)");
    const many = Array.from({ length: 12 }, (_, i) => `new${String(i).padStart(2, "0")}`);
    expect(staleWarning([unit("a", files), unit("b", many)], seconds)).toContain("(new00, new01, new02, new03, new04, new05, new06, new07, new08, new09 and 2 more)");
  });

  it("name, after a shard's run, a file the split weighed far too light", () => {
    // 2026-11-13: communityAdminHubFull.test.ts took 193 s with no record, counted as a typical file (under a second),
    // and alone made one shard 11.5 minutes and another 4.2; only 22 of 1,031 files had no time, so nothing warned.
    const dir = mkdtempSync(join(tmpdir(), "test-shards-"));
    const root = resolve(import.meta.dirname, "../../..");
    const result = (file: string, took: number, status = "passed") => ({ name: join(root, file), status, startTime: 1000, endTime: 1000 + took * 1000 });
    const hub = "packages/browser/test/communityAdminHubFull.test.ts";
    const leaver = "packages/browser/test/communityAdminToLeaver.test.ts";
    const leave = "packages/browser/test/communityAdminLeave.test.ts";
    const notHub = "packages/browser/test/communityAdminNotHub.test.ts";
    const report = join(dir, "browser.json");
    // The record: leaver 8 s, leave 20 s; hub and notHub have none.
    const seconds = { [leaver]: 8, [leave]: 20 };
    writeFileSync(report, JSON.stringify({ testResults: [result(hub, 193), result(leaver, 40), result(leave, 45), result(notHub, 29)] }));
    const warnings = slowWarnings([report], seconds);
    // hub: no record and over 30 s. leaver: over twice 8 s and 30 s more. leave: twice its 20 s but only 25 s more.
    // notHub: no record, under 30 s.
    expect(warnings).toEqual([
      expect.stringMatching(/^::warning file=packages\/browser\/test\/communityAdminHubFull\.test\.ts::.* took 193 s, but .* has no time for it/),
      expect.stringMatching(/^::warning file=packages\/browser\/test\/communityAdminToLeaver\.test\.ts::.* took 40 s, but .* has 8 s for it/),
    ]);
    // A failed file's time is no record either (--record skips it), and a report of fast files warns of nothing.
    writeFileSync(report, JSON.stringify({ testResults: [result(hub, 193, "failed"), result(leaver, 9)] }));
    expect(slowWarnings([report], seconds)).toEqual([]);
  });

  it("weigh a package file by its setup too, so one shard is not filled up with the lightest files", () => {
    // 2026-12-17: by their records alone, shard 1 got core whole and the lightest CLI and browser files, 800 files
    // against 221-250 on the others at the same 856 s, and took 546-563 s in 5 of 8 batch runs, the others 256-450.
    // Here: by records alone (60 each), b's 40 light files would go beside c and a's heavy one alone.
    const light = Array.from({ length: 40 }, (_, i) => `l${String(i).padStart(2, "0")}`);
    const seconds = { a1: 60, c1: 20, ...Object.fromEntries(light.map((f) => [f, 1])) };
    const packageUnit = (id: string, files: string[]) => ({ ...unit(id, files), whole: true, setup: "test:packages" });
    const shards = split([packageUnit("a", ["a1"]), packageUnit("b", light), packageUnit("c", ["c1"])], seconds, 2);
    const setup = SETUP["test:packages"];
    expect(setup).toBeGreaterThan(0);
    expect(shards.map((s) => s.units.map((u) => u.id))).toEqual([["b"], ["a", "c"]]);
    expect(shards[0].load).toBeCloseTo(40 + 40 * setup);
    expect(shards[1].load).toBeCloseTo(80 + 2 * setup);
    // The integration run's units weigh no setup: its files are few and long, and its split is pinned below.
    const integration = split([{ ...packageUnit("a", ["a1"]), setup: "integration" }, { ...packageUnit("b", light), setup: "integration" }], seconds, 1);
    expect(integration[0].load).toBe(100);
  });

  it("need a shard for each file that runs alone", () => {
    expect(() => split([unit("long", ["long"], true), unit("other", ["other"], true)], {}, 1)).toThrow(/at least 2 shards/);
    expect(split([unit("long", ["long"], true), unit("a", ["a1"])], {}, 1)[0].units.map((u) => u.id)).toEqual(["long", "a"]);
  });

  it("leave out a file that runs alone while tools/scripts/quarantine.json holds it, and still refuse one that is gone", () => {
    const [long] = ALONE;
    // Quarantined, Vitest lists it nowhere: the nightly runs it, and the shards plan without it.
    expect(unlistedAlone([unit("cli", ["packages/cli/test/a.test.ts"])], [long])).toEqual([]);
    // Renamed or removed, with no quarantine: a name to fix in ALONE.
    expect(unlistedAlone([unit("cli", ["packages/cli/test/a.test.ts"])], [])).toEqual([long]);
    expect(unlistedAlone([unit(long, [long], true)], [])).toEqual([]);
  });

  it("record a file's median time over the reports of several runs", () => {
    const dir = mkdtempSync(join(tmpdir(), "test-shards-"));
    const file = "tools/scripts/test/test-shards.test.ts";
    const other = "tools/scripts/test/merge-train.test.ts";
    const report = (name: string, results: [string, number][]) => {
      writeFileSync(join(dir, name), JSON.stringify({ testResults: results.map(([f, took]) => ({ name: join("/home/runner/work/ghostly/ghostly", f), status: "passed", startTime: 1000, endTime: 1000 + took * 1000 })) }));
      return join(dir, name);
    };
    // One slow runner (40 s) does not set the record; with two runs it is their mean.
    const runs = [report("a.json", [[file, 10], [other, 4]]), report("b.json", [[file, 40], [other, 6]]), report("c.json", [[file, 12]])];
    expect(reportTimes(runs)).toEqual({ [file]: 12, [other]: 5 });
  });

  // `--record <artifact>/*.json`, as the warnings say it, reads only the reports right in each artifact: the CLI's and
  // the SDK's (`@ghostlytools/`) went one folder down, `@ghostlytools/cli.json`, and their times were never recorded.
  it("write each unit's report right in --report-dir, one name per unit", () => {
    const units = [...packages().map((p) => unit(p.name, [])), ...appSuites().map((s) => unit(s.name, [])), ...ALONE.map((f) => unit(f, [f], true))];
    const names = units.map(reportName);
    expect(names.filter((name) => !/^[\w.-]+\.json$/.test(name))).toEqual([]);
    expect(new Set(names).size).toBe(units.length);
    expect(reportName(unit("@ghostlytools/cli", []))).toBe("cli.json");
    expect(reportName(unit("test:ui", []))).toBe("ui.json");
    expect(reportName(unit("packages/cli/test/twoPeers.test.ts", [], true))).toBe("twoPeers.json");
  });
});

describe("the integration tests", () => {
  const repo = resolve(import.meta.dirname, "../../..");
  afterEach(() => vi.unstubAllEnvs());

  it("are package test files, each named once, in order, and the file that runs alone among them", () => {
    const list = integrationFiles();
    expect(list.length).toBeGreaterThan(0);
    expect(list).toEqual([...new Set(list)].sort());
    for (const file of list) expect([file, existsSync(join(repo, file))]).toEqual([file, true]);
    expect(list.filter((f) => !/^packages\/(core|browser|cli|sdk)\/test\/[\w.-]+\.test\.ts$/.test(f))).toEqual([]);
    for (const file of ALONE) expect(list).toContain(file);
  });

  it("are out of the shards' and the draft tier's Vitests (GHOSTLY_INTEGRATION=0) and in a plain npm test", () => {
    const cli = join(repo, "packages/cli");
    vi.stubEnv("GHOSTLY_INTEGRATION", "0");
    expect(quarantined(cli)).toContain("test/twoPeers.test.ts");
    expect(quarantined(cli)).not.toContain("test/connectionError.test.ts");
    vi.stubEnv("GHOSTLY_INTEGRATION", "1");
    expect(quarantined(cli)).not.toContain("test/twoPeers.test.ts");
    vi.stubEnv("GHOSTLY_INTEGRATION", undefined);
    expect(quarantined(cli)).not.toContain("test/twoPeers.test.ts");
  });

  // 2026-11-23: on one runner (--integration 1 1) the job took a median 563 s over 88 green runs, the slowest of the run
  // in 85 of them (Desktop on macOS, next, 428 s): twoPeers 125 s, the CLI's 226 s and the browser's 183 s one after
  // another. Each runner of CI's job gets at most this much test time, about 5 minutes on the runner.
  it("run on as many runners as ci.yml's Integration tests matrix lists, none with more than 950 s of test time", () => {
    const ci = readFileSync(join(repo, ".github/workflows/ci.yml"), "utf8");
    const job = /\n {2}integration-tests:\n([\s\S]*?)\n {2}\S/.exec(ci)?.[1] ?? "";
    const runners = /\n {8}shard: \[([\d, ]+)\]/.exec(job)?.[1].split(",").map(Number) ?? [1];
    const of = runners.length;
    const seconds = JSON.parse(readFileSync(join(repo, "tools/scripts/test-durations.json"), "utf8"));
    const list = integrationFiles();
    const byPackage = [...new Set(list.filter((f) => !ALONE.includes(f)).map((f) => f.split("/").slice(0, 2).join("/")))];
    const units = [...byPackage.map((dir) => unit(dir, list.filter((f) => f.startsWith(`${dir}/`) && !ALONE.includes(f)))), ...ALONE.map((f) => unit(f, [f], true))];
    const shards = split(units, seconds, of);
    expect(shards.map((s) => Math.round(s.load)).filter((load) => load > 950), `${of} runner(s)`).toEqual([]);
    expect(shards[0].units[0].id).toBe(ALONE[0]);
    expect(runners).toEqual(Array.from({ length: of }, (_, i) => i + 1));
    expect(job).toContain(`name: Integration tests (\${{ matrix.shard }}/${of})`);
    expect(job).toContain(`node tools/scripts/test-shards.mjs --integration \${{ matrix.shard }} ${of} `);
  });

  it("refuse a listed file no package's Vitest lists, but not one tools/scripts/quarantine.json holds", () => {
    const [a, b] = ["packages/cli/test/a.test.ts", "packages/cli/test/b.test.ts"];
    expect(integrationLeft([unit("cli", [a])], [a, b], [])).toEqual([b]);
    expect(integrationLeft([unit("cli", [a])], [a, b], [b])).toEqual([]);
    expect(integrationLeft([unit("cli", [a]), unit(b, [b], true)], [a, b], [])).toEqual([]);
  });

  it("warn of a slow or unrecorded file without shards on one runner, naming the artifacts CI's two runners upload, and as shards on more", () => {
    // The integration tests on one runner (--integration 1 1, the nightly) have no shard to be uneven and upload no
    // reports: their times come from ci.yml's two Integration runners, whose artifacts are "integration-test-reports-1"
    // and "-2" (no "integration-test-reports"), half the files each. Split (--integration <shard> 2), they are shards.
    const dir = mkdtempSync(join(tmpdir(), "test-shards-"));
    const file = "packages/cli/test/twoPeers.test.ts";
    const report = join(dir, "twoPeers.json");
    writeFileSync(report, JSON.stringify({ testResults: [{ name: join(repo, file), status: "passed", startTime: 1000, endTime: 1000 + 300_000 }] }));
    const warnings = (of: number) => [slowWarnings([report], { [file]: 100 }, "integration", of)[0], staleWarning([unit("@ghostly/cli", ["new1", "new2"])], {}, "integration", of)];
    for (const warning of warnings(1)) {
      expect(warning).toContain("so the integration run orders its packages by out-of-date times: ");
      expect(warning).not.toMatch(/shards are uneven|integration-test-reports(?![-\w])|test-reports-\*/);
    }
    const [slow, stale] = warnings(1);
    expect(stale).toContain("download the integration-test-reports-1 and integration-test-reports-2 artifacts of a green CI run (both: each holds half the files; the nightly uploads none)");
    expect(stale).toMatch(/--record integration-test-reports-1\/\*\.json integration-test-reports-2\/\*\.json\.$/);
    // A run on one runner with --report-dir has its own reports to record, not an artifact.
    expect(slow).toContain("--record this run's reports (node tools/scripts/test-shards.mjs --record <report-dir>/*.json)");
    for (const warning of warnings(2)) expect(warning).toContain("so the integration shards are uneven: ");
    for (const warning of warnings(2)) expect(warning).toContain("integration-test-reports-* artifacts");
  });
});

describe("the app shards", () => {
  it("test what npm run test:app tests, each Vitest by its config", () => {
    expect(appSuites()).toEqual([
      { name: "test:ui", dir: ".", config: "apps/ui/vitest.ui.config.ts" },
      { name: "test:matrix", dir: ".", config: "e2e/matrix/vitest.config.ts" },
      { name: "test:scripts", dir: ".", config: "tools/scripts/vitest.config.ts" },
    ]);
  });

  it("cut the UI's tests by their files across the shards, and name its reports and warnings for the app", () => {
    const seconds = { u1: 120, u2: 100, u3: 90, u4: 80, s1: 60, m1: 1 };
    const ui = { ...unit("test:ui", ["u1", "u2", "u3", "u4"]), whole: true };
    const shards = split([ui, { ...unit("test:matrix", ["m1"]), whole: true }, { ...unit("test:scripts", ["s1"]), whole: true }], seconds, 3);
    // The UI's 390 s are over the 150 s each shard gets: whole, one runner would take 390 and the others 60 and 1.
    // Each UI file weighs its setup too (SETUP): one of them on each of the first two shards, two on the third.
    const setup = SETUP["test:ui"];
    expect(shards.map((s) => s.load)).toEqual([121 + setup, 160 + setup, 170 + 2 * setup]);
    expect(shards.flatMap((s) => s.units.flatMap((u) => u.files)).sort()).toEqual(Object.keys(seconds).sort());
    expect(shards.every((s) => s.units.some((u) => u.id === "test:ui" && !u.whole))).toBe(true);
    const many = Array.from({ length: 5 }, (_, i) => `new${i}`);
    expect(staleWarning([unit("test:ui", many)], {}, "app")).toContain("so the app shards are uneven: download the app-test-reports-* artifacts");
  });

  it("weigh a UI file by its setup too, so the shard with test:scripts is not filled up with the lightest UI files", () => {
    // 2026-12-10: by their records alone, the scripts' shard got 351 of the lightest UI files, the others 283 each, and
    // it ran 40-80 s longer. Here: by records alone, the scripts' shard would get 30 light files, the other 10 and h1.
    const light = Array.from({ length: 40 }, (_, i) => `l${String(i).padStart(2, "0")}`);
    const seconds = { h1: 60, s1: 40, ...Object.fromEntries(light.map((f) => [f, 1])) };
    const ui = { ...unit("test:ui", ["h1", ...light]), whole: true };
    const shards = split([ui, { ...unit("test:scripts", ["s1"]), whole: true }], seconds, 2);
    const uiFiles = (s: (typeof shards)[number]) => s.units.find((u) => u.id === "test:ui")?.files.length ?? 0;
    const scripts = shards.find((s) => s.units.some((u) => u.id === "test:scripts"))!;
    const other = shards.find((s) => s !== scripts)!;
    expect([uiFiles(scripts), uiFiles(other)]).toEqual([24, 17]);
    // Each shard's load is what it costs with every UI file's setup: within a file of each other.
    expect(Math.abs(scripts.load - other.load)).toBeLessThanOrEqual(1 + SETUP["test:ui"]);
    expect(scripts.load + other.load).toBeCloseTo(60 + 40 + 40 + 41 * SETUP["test:ui"]);
  });
});
