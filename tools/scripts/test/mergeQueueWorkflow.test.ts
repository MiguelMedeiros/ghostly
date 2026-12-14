import { spawnSync } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { MAX_WAIT, missedWakes, wakeIn } from "../merge-train.mjs";

/**
 * Which events wake the merge train: merge-queue.yml's `bases` job condition, evaluated for each. A green batch lands
 * on `dev` as one squash merge per pull request, a push each by the queue app: those must not each start a run.
 */
const root = resolve(import.meta.dirname, "../../..");
const workflow = (file: string) => readFileSync(resolve(root, ".github/workflows", file), "utf8");
const text = workflow("merge-queue.yml");
const labelText = workflow("queue-label.yml");
// A job's `if: >-` block: its indented lines, folded into one expression.
const jobIf = (file: string, job: string) =>
  (file.match(new RegExp(`^ {2}${job}:\\n(?: {4}#.*\\n| {4}name:.*\\n)*? {4}if: >-\\n((?: {6}.+\\n)+)`, "m"))?.[1] ?? "").replace(/\s+/g, " ").trim();
const condition = jobIf(text, "bases");
const labelCondition = jobIf(labelText, "wake");

type Event = { event_name: string; event: Record<string, unknown> };
const repository = "MiguelMedeiros/ghostly";
/** The operators the conditions use (==, !=, &&, ||, startsWith) behave as in JavaScript for these values. */
const holds = (expr: string, { event_name, event }: Event) =>
  Boolean(new Function("github", "startsWith", `return (${expr.replace(/!=|==/g, (m) => `${m}=`)});`)({ event_name, event, repository }, (s: string, p: string) => String(s).startsWith(p)));
const wakes = (e: Event) => holds(condition, e);

const push = (type: string): Event => ({ event_name: "push", event: { sender: { type, login: type === "Bot" ? "ghostly-merge-queue-mm[bot]" : "MiguelMedeiros" } } });
const ci = (conclusion: string, event = "pull_request", from = repository, branch = "fix", name = "CI"): Event => ({
  event_name: "workflow_run",
  event: { workflow_run: { name, event, conclusion, head_branch: branch, head_repository: { full_name: from } } },
});
// GitHub blocks pull_request_target on public repositories by default since 2026-12-02: a label reaches the train as
// queue-label.yml's run on `pull_request` ending, green when its job ran and skipped when its condition left it out.
const label = (name: string, action = "labeled", from = repository): Event =>
  ci(holds(labelCondition, { event_name: "pull_request", event: { action, label: { name } } }) ? "success" : "skipped", "pull_request", from, "fix", "Queue label");

describe("merge-queue.yml wakes the train", () => {
  it("found the condition", () => expect(condition).toContain("github.event_name"));

  it("not for the train's own pushes (a batch landing one squash merge at a time)", () => {
    expect(wakes(push("Bot"))).toBe(false);
  });

  it("for a person's push to the base, the schedule, a manual run, a queue label and a pull request's CI", () => {
    expect(wakes(push("User"))).toBe(true);
    expect(wakes({ event_name: "schedule", event: {} })).toBe(true);
    expect(wakes({ event_name: "workflow_dispatch", event: {} })).toBe(true);
    expect(wakes(label("queue"))).toBe(true);
    expect(wakes(label("queue:priority"))).toBe(true);
    expect(wakes(ci("success"))).toBe(true);
    expect(wakes(ci("failure"))).toBe(true);
  });

  // A cancelled run reads as "pending" or "none" (ciState), never green or red: the run that replaced it wakes the
  // train when it ends. The train's own cancels of a boarded batch's pull requests would wake it once each.
  it("not for a pull request's CI run that was cancelled", () => {
    expect(wakes(ci("cancelled"))).toBe(false);
  });

  // The train never boards a fork's pull request. Anyone whose fork runs need no approval could push every few seconds,
  // and each run that ended would replace the tick waiting in the bases job's group.
  it("not for a fork's pull request CI, green or red", () => {
    expect(wakes(ci("success", "pull_request", "someone/ghostly"))).toBe(false);
    expect(wakes(ci("failure", "pull_request", "someone/ghostly"))).toBe(false);
  });

  it("not for the labels the train puts on a pull request it drops from the line", () => {
    expect(wakes(label("queue:conflict"))).toBe(false);
    expect(wakes(label("queue:failed"))).toBe(false);
  });

  it("not for another label, nor CI on a push to a branch that is no base", () => {
    expect(wakes(label("kind:bug"))).toBe(false);
    expect(wakes(label("queued"))).toBe(false);
    for (const branch of ["main", "claude/security-auto-1", "fix", "batch/dev-1", "release/1.2", "devx"]) expect(wakes(ci("success", "push", repository, branch)), branch).toBe(false);
  });

  // A red batch or lone pull request is held while CI Success on its base's tip still runs: that run ending is the only
  // event that can move it, so it wakes the train (the script lists the base only while the commit is its tip).
  it("for CI on a push to dev or an epic, green or red, and not when it was cancelled", () => {
    for (const branch of ["dev", "epic/apps-1.2"]) {
      expect(wakes(ci("success", "push", repository, branch)), branch).toBe(true);
      expect(wakes(ci("failure", "push", repository, branch)), branch).toBe(true);
      expect(wakes(ci("cancelled", "push", repository, branch)), branch).toBe(false);
    }
    // The trigger is CI's (and queue-label.yml's) completed runs, from any branch: the condition above is what picks.
    expect(text).toMatch(/^ {2}workflow_run:\n {4}workflows: \[CI, Queue label\]\n {4}types: \[completed\]$/m);
  });

  // A held pull request waits in line and boards once `queue:hold` comes off: nothing else may wake the train then, and
  // GitHub runs the schedule only every 10 to 30 minutes.
  it("for `queue:hold` taken off, and for no other label taken off", () => {
    expect(wakes(label("queue:hold", "unlabeled"))).toBe(true);
    // Put on hold: the train reads the labels again at its next run, and the hold only stops what it would do.
    expect(wakes(label("queue:hold"))).toBe(false);
    for (const name of ["queue", "queue:priority", "queue:conflict", "queue:failed", "kind:bug"]) expect(wakes(label(name, "unlabeled")), name).toBe(false);
    // Its only trigger.
    expect(labelText).toMatch(/^on:\n {2}pull_request:\n {4}types: \[labeled, unlabeled\]\n\n?[a-z]/m);
  });

  // Since 2026-12-02 every run on it ended in startup_failure ("GitHub restricts `pull_request_target` on public
  // repositories by default"), so no label woke the train: a green pull request queued at 20:31 waited 51 minutes.
  it("from no pull_request_target, which GitHub refuses to start on a public repository", () => {
    for (const file of readdirSync(resolve(root, ".github/workflows")).filter((f) => /\.ya?ml$/.test(f))) {
      expect([file, /^ {2}pull_request_target:/m.test(workflow(file))]).toEqual([file, false]);
    }
  });

  it("not for a queue label on a fork's pull request, nor for a label run that failed or was cancelled", () => {
    expect(wakes(label("queue", "labeled", "someone/ghostly"))).toBe(false);
    expect(wakes(ci("failure", "pull_request", repository, "fix", "Queue label"))).toBe(false);
    expect(wakes(ci("cancelled", "pull_request", repository, "fix", "Queue label"))).toBe(false);
  });

  // `pull_request` runs the pull request's own copy of queue-label.yml: it gets no secret and no write, checks out
  // nothing and runs nothing of it. The train itself runs from merge-queue.yml's `workflow_run`, the base's copy.
  it("through a label workflow that holds nothing", () => {
    expect(labelText).toMatch(/^permissions: \{\}$/m);
    expect(labelText).not.toMatch(/secrets\.|actions\/checkout|\buses:/);
    expect(labelText).toMatch(/^name: Queue label$/m);
  });
});

// GitHub cancels the run waiting in a concurrency group when a newer one joins it. On the whole workflow, every run
// joined: one whose jobs were all skipped (the train's own `queue:conflict`, a push's CI, its own landing pushes)
// replaced a batch's CI-end wake, and the train waited for the schedule.
describe("merge-queue.yml waits in line", () => {
  const job = (name: string) => text.match(new RegExp(`^ {2}${name}:\n((?: {4}.*\n|\n)+)`, "m"))?.[1] ?? "";

  it("only for runs that pass the bases job's condition: the group is that job's, not the workflow's", () => {
    expect(text).not.toMatch(/^concurrency:/m);
    expect(job("bases")).toMatch(/^ {4}concurrency:\n {6}group: merge-queue-bases\n {6}cancel-in-progress: false$/m);
  });

  // Two wakes close together (dev's CI and a batch's CI ending a second apart) never run two trains on one base: the
  // second waits behind the first, and a third replaces it.
  it("and one train per base at a time", () => {
    expect(job("train")).toMatch(/^ {4}concurrency:\n {6}group: merge-train-\$\{\{ matrix\.base \}\}\n {6}cancel-in-progress: false$/m);
  });

  it("and a run woken by CI is named after its head, so the run that replaced it serves it", async () => {
    const expr = (text.match(/^run-name: >-\n((?: {2}.+\n)+)/m)?.[1] ?? "").replace(/\s+/g, " ").trim().replace(/^\$\{\{(.*)\}\}$/, "$1");
    const name = (github: object) =>
      new Function("github", "format", `return (${expr.replace(/!=|==/g, (m) => `${m}=`)});`)(github, (f: string, ...v: string[]) => f.replace(/\{(\d)\}/g, (_, i) => v[Number(i)]));
    const sha = "f".repeat(40);
    expect(name({ event_name: "workflow_run", event: { workflow_run: { head_sha: sha } } })).toBe(`Merge queue: CI ended on ${sha}`);
    const runs = [{ id: 2, conclusion: null }, { id: 1, conclusion: "cancelled", display_title: name({ event_name: "workflow_run", event: { workflow_run: { head_sha: sha } } }) }];
    expect(await missedWakes(runs, 2, async () => [])).toEqual([sha]);
    // A label wakes it as queue-label.yml's run ends: no CI run ended then, so the name says a label, and still carries
    // the head (2026-12-05, run 47495283793 read "CI ended on" the head a label had just put in line).
    const labelWake = { event_name: "workflow_run", event: { workflow_run: { name: "Queue label", head_sha: sha } } };
    expect(name(labelWake)).toBe(`Merge queue: label on ${sha}`);
    expect(await missedWakes([{ id: 2, conclusion: null }, { id: 1, conclusion: "cancelled", display_title: name(labelWake) }], 2, async () => [])).toEqual([sha]);
    expect(name({ event_name: "workflow_run", event: { workflow_run: { name: "CI", head_sha: sha } } })).toBe(`Merge queue: CI ended on ${sha}`);
    // missedWakes tells a run replaced while it waited from one served by its bases job's name.
    expect(job("bases")).toMatch(/^ {4}name: Bases with a train$/m);
    expect(name({ event_name: "push", ref_name: "dev", event: {} })).toBe("Merge queue: push to dev");
    expect(name({ event_name: "schedule", event: {} })).toBe("Merge queue");
    expect(text).toMatch(/--list-bases --woken "\$WOKEN" --run-id "\$RUN_ID"/);
  });
});

// GitHub runs a schedule only loosely (its `*/5` 10 to 30 minutes apart): a batch held for company, with no other event,
// left up to ~45 minutes after the oldest could board instead of 15.
describe("merge-queue.yml wakes the train when a held batch leaves", () => {
  const job = (name: string) => text.match(new RegExp(`^ {2}${name}:\n((?: {4}.*\n|\n)+)`, "m"))?.[1] ?? "";

  // The schedule is only a backstop: events move the train, and the `wake` job serves a held batch's deadline.
  it("and otherwise every 15 minutes, as a backstop", () => {
    expect(text).toMatch(/^ {2}schedule:\n(?: {4}#.*\n)* {4}- cron: "\*\/15 \* \* \* \*"$/m);
  });

  it("from the train job's wake time, in a group of its own where the newest wake replaces the one sleeping", () => {
    expect(job("train")).toMatch(/^ {4}outputs:\n {6}wake_in: \$\{\{ steps\.train\.outputs\.wake_in \}\}$/m);
    expect(job("train")).toMatch(/^ {6}- name: Run the train\n {8}id: train$/m);
    const wake = job("wake");
    expect(wake).toMatch(/^ {4}needs: train$/m);
    // A matrix leg that failed on another base does not skip the wake.
    expect(wake).toMatch(/^ {4}if: \$\{\{ !cancelled\(\) && needs\.train\.outputs\.wake_in != '' \}\}$/m);
    expect(wake).toMatch(/^ {4}concurrency:\n {6}group: merge-queue-wake\n {6}cancel-in-progress: true$/m);
    // The workflow's own token may start a run with workflow_dispatch, and needs nothing else.
    expect(wake).toMatch(/^ {4}permissions:\n {6}actions: write$/m);
    expect(wake).toMatch(/^ {10}sleep "\$WAKE_IN"$/m);
    expect(wake).toMatch(/^ {12}gh workflow run merge-queue\.yml --repo "\$GITHUB_REPOSITORY" && exit 0$/m);
  });

  // The wake step's own script, run with a fake `gh` that fails its first `fails` calls and a `sleep` that only logs.
  const runWake = (fails: number) => {
    const script = job("wake").match(/^ {8}run: \|\n((?: {10}.*\n)+)/m)![1].replace(/^ {10}/gm, "");
    const bin = mkdtempSync(join(tmpdir(), "wake-"));
    writeFileSync(join(bin, "sleep"), `#!/bin/sh\necho "sleep $*" >> "${bin}/log"\n`, { mode: 0o755 });
    writeFileSync(
      join(bin, "gh"),
      `#!/bin/sh\necho "gh $*" >> "${bin}/log"\nn=$(grep -c '^gh ' "${bin}/log")\n[ "$n" -gt ${fails} ] && exit 0\necho "HTTP 503: No server is currently available" >&2; exit 1\n`,
      { mode: 0o755 },
    );
    const { status } = spawnSync("bash", ["-e", "-c", script], { env: { PATH: `${bin}:${process.env.PATH}`, WAKE_IN: "120", GITHUB_REPOSITORY: repository }, encoding: "utf8" });
    const log = readFileSync(join(bin, "log"), "utf8").trim().split("\n");
    rmSync(bin, { recursive: true });
    return { status, log };
  };
  const start = "gh workflow run merge-queue.yml --repo MiguelMedeiros/ghostly";

  // A 503 from GitHub on the one dispatch (2026-11-25, run 45647790003) left the held batch to the schedule.
  it("and starts it again when GitHub fails the first tries", () => {
    const { status, log } = runWake(2);
    expect(status).toBe(0);
    expect(log[0]).toBe("sleep 120");
    expect(log.filter((l) => l === start)).toHaveLength(3);
  });

  it("and gives up, red, after a few tries", () => {
    const { status, log } = runWake(Infinity);
    expect(status).not.toBe(0);
    expect(log.filter((l) => l === start)).toHaveLength(4);
  });

  it("with time to sleep through the longest hold and every try", () => {
    const minutes = Number(job("wake").match(/^ {4}timeout-minutes: (\d+)$/m)?.[1]);
    const pauses = runWake(Infinity).log.slice(1).filter((l) => l.startsWith("sleep ")).reduce((s, l) => s + Number(l.slice(6)), 0);
    expect(minutes * 60).toBeGreaterThan(wakeIn(MAX_WAIT, 0)! + pauses);
  });
});
