#!/usr/bin/env node
// The merge train: the only way pull requests land on `dev` (and on each `epic/*` branch). A reviewer adds the label
// `queue` to a ready and green pull request; the train lines them up and lands them in batches, or alone when only one
// is in line.
//
// - The line, per base: `queue:priority` first (alone it is in the line too), then by the time each got `queue` (the
//   latest `labeled` event, so taking the label off and on again goes to the back), then by number. A draft, a fork, or a pull request with
//   neither CI Success nor the draft's fast tier (CI Success (draft)) green on its last commit, or with CI Success red
//   there, waits without losing its place. So does one with `queue:hold` (HOLD), whatever else it has: it never boards
//   or lands until the label comes off, and the train never takes the hold off itself. So does one a reviewer asked
//   changes on: "Review: changes needed (head <sha>)" on its head (a comment, or a GitHub review on that commit, by its
//   body or as "changes requested"), newer than any "Review: approved" on its head, holds
//   it with no time limit, whatever "in progress" comes after it; a later approved or a new head ends it (for every
//   pull request, `queue:priority` too). So does one with a review running: a reviewer's newest `Review:` comment is
//   "Review: in progress (head <sha>)" on its head, posted less than 90 minutes ago (REVIEW_HOLD, `reviewHold`); a
//   verdict, a new head or the bound ends it (not for `queue:priority`). The train's own rebase of a lone one is not a
//   new head: a verdict on the queued head counts on it, and one on the rebase counts too (`reviewedHeads`).
//   A green run of CI that skipped
//   jobs the pull request's own files turn on (ci.yml planned it from other files: a run for another base) does not
//   count; the run before it does. Nor does a
//   green pull request run that is not its own: from another branch, from before its base was changed, or while another
//   pull request from its branch into another base holds the same head (that base's ci.yml ran it). A run that ended
//   cancelled (or skipped, or never started) says nothing either: the run before it on the same head decides, so a
//   newer run cancelled seconds after leaving draft never hides a green one. A newer run still going is waited for.
// - One batch per base at a time: up to 12 pull requests from the front of the line, once 3 can board, or the one that
//   has waited longest has waited 15 minutes since it could (queued, and its CI green), or one has `queue:priority`
//   (MIN_BATCH, MAX_WAIT). Until then it says it is holding (in its log, and in each held one's position comment with
//   the time from which the batch leaves at the train's next run), and only the first in line lands, if it needs no CI run
//   (green on its own full run, at the base's tip). A batch is built on the base's tip with one squash commit per pull
//   request, in order ("<title> (#n)"). One that conflicts with the base drops out: `queue:conflict`, one comment, `queue`
//   taken off (`queue:conflict` comes off once it has `queue` back, as does `queue:failed`). One that merges cleanly onto
//   the base by itself but conflicts with one aboard ahead of it stays in line and keeps its place: its position comment
//   names that one (merging the base into it, as the conflict comment asks, changes nothing while that one is not on
//   the base yet), and says that once that one lands it conflicts with the base and leaves the line as above; if that
//   one does not land, it boards the next batch. The batch is a pull request from
//   `batch/<base>-<stamp>`; CI runs on it once, and that full run is the gate: a pull request boards on its fast tier
//   alone, and its own full CI run still going is cancelled (when the token may cancel runs; else one log line), which
//   frees runners for the batch. So is the run of one still waiting in line on a green fast tier whose head is behind
//   the base: it never lands on that run. Its position comment says the cancelled checks are not failures. A batch
//   that closes without landing (one aboard left the line, the base moved, a rebuild) has its CI run cancelled too.
// - Green on `dev`: the batch's pull requests are merged one at a time, in the batch's order, each with GitHub's squash
//   merge at the head the batch holds and with the message of the batch's commit of it. So each shows as merged, with
//   a commit GitHub wrote and signed. Before the first merge dev's tip must be the batch's base. After each one, dev's
//   new commit must hold exactly the files (the same tree) of the batch's commit of that pull request: what CI tested
//   is what landed. If it does not, the landing stops with an error, nothing is reverted, the rest go back to the line
//   and the batch closes with a comment that says what happened. A pull request that changed or left the line (new
//   commits, `queue` taken off, turned into a draft, given `queue:hold`, a review started) stops the landing too: the ones ahead of it
//   land, it and the ones after it do not. When all landed, the batch closes with a comment that lists them.
//   - A pull request of a batch is seldom up to date with dev by itself, which dev's ruleset asks for, so the queue
//     app must be on that ruleset's bypass list (pull requests only). Until it is, GitHub refuses the first merge and
//     the batch lands the old way with a warning: its own rebase merge, whose commits GitHub does not sign, and each
//     original closes with "Merged via #<batch>". Only a rule's refusal does that: one that left the line in the
//     meantime (a draft, closed, new commits) stops the landing as above, and "not mergeable" or "Base branch was
//     modified" is asked twice more, 5 s apart, then the batch closes with nothing landed.
//   - A landing that a run left half done (a crash, the API budget) goes on in the next run from what GitHub shows:
//     the first pull requests are merged at the heads the batch holds, and dev's tip still has the tree of the last of
//     them in the batch. If dev holds anything else, the batch closes and the rest go back to the line.
// - Green on an epic: a fast-forward push of the batch's commits; each original closes with "Merged via #<batch>" and
//   loses its labels.
// - Red: the batch closes and its first half becomes the next batch, with the second half noted to go right after it
//   if the first half is green. A batch of one that is red is the culprit: `queue:failed`, a comment, `queue` off.
//   Whatever was not part of the red half goes back to the line at its old place.
// - Red while CI Success on the base itself is red (or still running): nobody is blamed, and the red batch or lone pull
//   request stays in flight, held, until the base moves or its CI turns green. While the base is red, one pull request
//   with `queue:priority` that is not the held one goes ahead of it alone, on the tip, as any lone one does; the held one
//   stays parked in flight. Landed, the base moved, and the held one is rebuilt (or rebased) on the new tip at the next
//   run; red, it is blamed by the usual rules. One whose commits do not rebase onto the tip (a conflict resolved in a
//   merge of the base) cannot go alone, and no batch goes: it leaves the line with `queue:conflict` and a comment saying
//   to rebase it without the merge, and the next one with `queue:priority` goes, in the same run. A red batch or lone
//   pull request that holds a `queue:priority` one is not held for the base's red (only while its CI still runs): it is
//   split, or run once more, as on a green base, so a fix that boarded with others or flaked once is not parked for
//   good. Once the hold has lasted 30 minutes (HOLD_HELP), the position comments say what a person can do: re-run the
//   base's failed jobs, or give its fix `queue:priority`.
// - One pull request alone (the next batch would hold only it) skips the batch: when its head already holds the base's
//   tip and CI Success is green on it, the train merges the pull request itself (dev: GitHub's squash merge at that
//   head; an epic: a fast-forward), with no batch and no new CI run. When it is behind, the train rebases its branch
//   onto the tip (a push with --force-with-lease, so an author's push wins), waits for CI on exactly that commit, and
//   merges it the same way. Red there gets one more run on a fresh rebase, then `queue:failed`. One none of whose runs can
//   count as its own (see the line) waits in line and leaves flight, so the next one goes. A fork, or a head
//   branch the train must never push to (dev, main, an epic, a batch), goes the batch way. So does one whose commits
//   do not rebase onto the tip, or rebase to a tree other than the tip merged with the head: a rebase skips the
//   branch's merges (and commits the base already has), so a conflict resolved, or a change made or taken back, in a
//   merge of the base is lost or comes back, while the batch's squash merge takes the head as it is. If that conflicts
//   too: `queue:conflict`.
// - A pull request that changes a workflow (`.github/workflows/`) never boards a batch, and the train never rebases it:
//   the queue app may not push a branch that does (its token has no `workflows` permission). Up to date with `dev` and
//   green on its own full CI, it lands alone with GitHub's squash merge, which pushes nothing. Behind (or into an
//   epic, which lands by a push), it leaves the line with `queue:hand-merge` and a comment for a coordinator, whose
//   token may update its branch: `queue` again once that head is green (the train takes the label off), or a squash
//   merge by hand. Up to date with its own full CI still running, it waits in line for that run. With none that can
//   count (its newest cancelled, or a green one not its own or planned for other files), its position comment says
//   what starts one that does (the train never starts that run itself). So does one into `dev` whose own files change
//   no workflow but whose branch lacks `dev`'s last workflow change: GitHub refuses the queue app's merge of it (its
//   diff against `dev` holds that workflow), so it leaves the line with `queue:hand-merge` before it boards, for a
//   coordinator to update its branch.
// - Signatures: GitHub writes and signs the commit of a squash merge, so what the train lands on `dev`, alone or in a
//   batch, shows as Verified, with one message format ("<title> (#n)", then one "* <subject>" line per commit). The
//   train reads each new commit back and warns when it is not verified. GitHub never signs a rebase merge, and a
//   fast-forward pushes commits as they are: a batch that fell back to the rebase merge and everything that lands on
//   an epic stay unsigned.
// - Each queued pull request keeps one comment that says where it is ("In line for `dev`: 3rd"). Its hidden marks count
//   only while the train's login wrote that comment last: one another login edited counts as queued again.
//
// The train keeps no state of its own: a batch's members (each with its head and the batch's commit of it) and the half
// that waits after it live in a hidden mark in the batch's body, the commit a lone pull request was rebased to lives in a hidden mark of its position comment, and
// everything else is read again each run.
//
//   node tools/scripts/merge-train.mjs --run | --dry-run | --list-bases [--woken <commit> --run-id <id>]  [--base dev] [--every 120] [--also 12,34]
//
// .github/workflows/merge-queue.yml runs it with the queue app's token (GH_TOKEN); pushes made with the workflow's own
// GITHUB_TOKEN would start no CI. Until that app exists a Mac runs it with its gh login (`gh auth token` when GH_TOKEN
// is unset) and its git credentials for `origin`; --every <seconds> repeats the run. Without --base the workflow runs
// every base that has a queued pull request or a batch open (--list-bases prints them as JSON; with --woken <commit>,
// the head of the CI run that woke the workflow, only the bases where that commit heads one of them or is the base's own
// tip, or the head of a run that waited and that this one, --run-id, replaced), and a Mac runs `dev`
// and every `epic/*` branch, logging them each round. Every request and git call has a timeout, and a round that runs
// past ROUND_DEADLINE is cut and logged, so the loop never stalls silently. --dry-run reads the live repo,
// builds batches in a temporary worktree (never pushed) and prints what it would do; it changes nothing on GitHub.
// --also pretends the listed pull requests carry `queue` (dry runs only). GITHUB_REPOSITORY defaults to this repo.
// tools/scripts/test/merge-train.test.ts drives the train through a fake GitHub and git.

import { execFileSync } from "node:child_process";
import { appendFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

export const LABEL = { queue: "queue", priority: "queue:priority", conflict: "queue:conflict", failed: "queue:failed", handMerge: "queue:hand-merge" };
/** Whether a file is one of the repository's workflows, which the queue app may not push (no `workflows` permission). */
const isWorkflow = (f) => f.startsWith(".github/workflows/");
/**
 * A person's "not yet" (a feature waiting for the next minor, a change waiting on a decision): a pull request with it
 * never boards or lands, even with `queue` or `queue:priority`. It waits in line and keeps its place, and boards once
 * the label comes off. Not in LABEL, the train's own labels that it takes off a pull request leaving the line: only the
 * person who held it lifts a hold.
 */
export const HOLD = "queue:hold";
export const onHold = (p) => !!p?.labels?.includes(HOLD);
/**
 * How long a review that started holds a pull request at most (`reviewHold`): under the 2 hours a reviewer has for one
 * (review-pick's REVIEW_TTL_S), so a reviewer that crashed never holds it for good.
 */
export const REVIEW_HOLD = 90 * 60_000;
// The first line of a review comment: "Review: in progress (head <sha>)" when one starts, then the verdict (markdown,
// emoji or spaces before it are fine), read as review-verdict reads it: the head is a `head <sha>` anywhere on that line
// ("(head `<sha>`)", "head: <sha>", ", head <sha>" too). A GitHub review counts by that line of its body, else by its
// state, on the commit it was given on.
const REVIEW_LINE = /^[\W_]*review:\s*(in progress|approved|changes needed)\b/i;
const HEAD_NAMED = /\bhead\W{0,3}([0-9a-z]+)\b/gi;
const REVIEW_STATES = { APPROVED: "approved", CHANGES_REQUESTED: "changes needed" };
// Who may start one: an account that could put `queue:hold` on it as well. Anyone may comment on a public pull request.
const REVIEWERS = new Set(["OWNER", "MEMBER", "COLLABORATOR"]);
/**
 * A review holding a pull request's head `sha`, { since, until } (ms; `until` null: no time limit), or null. `Review:`
 * comments and GitHub reviews (`comments` holds both) by a reviewer say it, naming this head (all of it, or its first 7
 * or more digits; a GitHub review names the commit it was given on). "Changes needed" on this
 * head holds it with no time limit (as review-verdict reads it) while it is newer than any "approved" on this head,
 * whatever "in progress" comes after it, so a pull request that still has `queue` before its reviewer takes the label
 * off never boards, nor once a re-review that never ends started on it. Else the newest one, "in progress" on this
 * head, holds it until REVIEW_HOLD after it was posted; a later verdict or the bound passing ends that. A new head ends
 * both, with nothing to lift. `priority` (`queue:priority`: a flake, a blocker) skips only the "in progress" hold.
 * While it holds, the pull request is held like one with `queue:hold`: it waits in line, keeps its place, and a batch
 * it is aboard stops before landing it. `sha` may list several heads that are one patch (`reviewedHeads`): a comment on
 * any of them counts as on this head.
 */
export function reviewHold(comments, sha, now, priority = false) {
  const heads = [sha].flat().filter(Boolean).map((s) => s.toLowerCase());
  const onHead = (head) => !!head && heads.some((s) => head === s || (head.length >= 7 && s.startsWith(head)));
  let newest = null;
  let asked = NaN;
  let approved = NaN;
  for (const c of comments ?? []) {
    // A GitHub review a maintainer dismissed no longer stands, whatever its body says.
    if (!REVIEWERS.has(c.author_association) || c.state === "DISMISSED") continue;
    const first = (c.body ?? "").trimStart().split("\n", 1)[0];
    const what = REVIEW_LINE.exec(first)?.[1].toLowerCase() ?? REVIEW_STATES[c.state];
    // A GitHub review not submitted yet has no time.
    const at = Date.parse(c.submitted_at ?? c.created_at);
    if (!what || Number.isNaN(at)) continue;
    const heads = c.commit_id ? [c.commit_id.toLowerCase()] : [...first.matchAll(HEAD_NAMED)].map((h) => h[1].toLowerCase());
    const head = heads.find(onHead);
    if (!(at < newest?.at)) newest = { at, what, head };
    if (!head) continue;
    if (what === "changes needed" && !(at < asked)) asked = at;
    if (what === "approved" && !(at < approved)) approved = at;
  }
  if (!Number.isNaN(asked) && !(asked < approved)) return { since: asked, until: null };
  if (priority || newest?.what !== "in progress" || !onHead(newest.head)) return null;
  return now - newest.at < REVIEW_HOLD ? { since: newest.at, until: newest.at + REVIEW_HOLD } : null;
}
/** Held: by `queue:hold`, or by a review running on its head (`pr.review`, from `reviewHold`). */
export const isHeld = (p) => onHold(p) || !!p?.review;
const hhmm = (ms) => new Date(ms).toISOString().slice(11, 16);
/**
 * GitHub's refusals of a batch's first squash merge that the batch's own rebase merge gets past: dev's rule (the queue
 * app is not a bypass actor yet) and squash merges turned off. Not "not mergeable", a draft or "Base branch was
 * modified": those say the pull request, or the moment, is the trouble, and the rebase merge would land it anyway.
 */
const WHOLE_WAY = /Repository rule violations|merges are not allowed/i;
// 12, not 5: each pull request's own full CI no longer gates boarding (the batch's does), so one batch run covers more
// of the line, and bisection still finds a culprit of 12 in four splits.
export const MAX_BATCH = 12;
// A new batch waits for company: it leaves with MIN_BATCH pull requests that can board, or once the one that has waited
// longest has waited MAX_WAIT since it could board, or at once for `queue:priority`. Pull requests come in minutes
// apart and each batch's CI takes ~20 minutes, one at a time, so leaving with the first one ready made batches of ~2
// (15 batches on 2026-10-15/16: 1 to 4 each): more full CI runs, and a slower line. A run that holds a batch has the
// workflow wake the train just past the deadline (`wakeIn`): GitHub keeps the workflow's schedule only loosely (every
// 5 to 26 hours from 2026-12-01).
export const MIN_BATCH = 3;
export const MAX_WAIT = 15 * 60_000;
/**
 * How long a hold for CI Success red on the base itself lasts before the position comments say what a person can do:
 * re-run the base's failed jobs (a flake), or give the pull request that fixes the base `queue:priority`, which goes
 * ahead of the held one alone (`tick`). The train is the only thing that moves the base, so a red that is no flake
 * holds the line until one of the two happens.
 */
export const HOLD_HELP = 30 * 60_000;
/** The most pages of 100 the train reads of one list (comments, events, pull requests, jobs). */
const PAGES_READ = 10;
/**
 * How many pull requests in line the train reads at once. Each costs ~5 requests (events, CI's runs and jobs, comments,
 * mergeability) at ~0.5 s each, so one at a time a line of 10 took ~30 s a run, and every run grew with the line; a few
 * at once stays far below GitHub's limit on concurrent requests.
 */
export const READS_AT_ONCE = 4;

/**
 * Runs `work` on each item, at most `limit` at once, started in the items' order. After a failure nothing new starts;
 * the ones already going end before the first error is thrown, so no read outlives the run that asked it.
 */
export async function inTurns(items, limit, work) {
  let next = 0;
  let failed = null;
  const worker = async () => {
    while (!failed && next < items.length) {
      const item = items[next++];
      try {
        await work(item);
      } catch (e) {
        failed ??= { e };
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  if (failed) throw failed.e;
}
const POSITION = "<!-- merge-train:position -->";
const HEAD = /<!-- merge-train:head (\w+) -->/;
const STATE = /<!-- merge-train:batch (\{.*?\}) -->/g;
const ALONE = /<!-- merge-train:alone (\{.*?\}) -->/;
const MERGE_REFUSED = /<!-- merge-train:merge-refused (\{.*?\}) -->/;
/** The bases a train runs for; anything else never reaches a URL path, a refspec or a branch name. */
export const BASE = /^(dev|epic\/[A-Za-z0-9._-]+)$/;
/** A batch whose CI has not started after this long (the GITHUB_TOKEN trap, a lost event) is rebuilt. */
export const CI_START_TIMEOUT = 20 * 60_000;
/** One REST request (each attempt), one git call, and one round of every base: past these they fail and are logged. */
export const REQUEST_TIMEOUT = 30_000;
export const GIT_TIMEOUT = 5 * 60_000;
export const ROUND_DEADLINE = 15 * 60_000;

/** The workflow whose "CI Success" job is CI's gate. */
export const CI_WORKFLOW = ".github/workflows/ci.yml";
/** The gate's name in a draft's run: the fast tier (lint, types, the unit tests the change can reach). */
export const DRAFT_GATE = "CI Success (draft)";

/**
 * CI's run for one commit: the newest run (by id) of this repository's ci.yml on exactly that commit, or null. Anyone
 * who can push a branch can post a check run named "CI Success" for any commit (and give it any start time), and a
 * workflow on another branch can be named anything, so only the workflow's file and repository count.
 */
export function ciRun(runs, repo, sha) {
  return ciRuns(runs, repo, sha)[0] ?? null;
}

/**
 * Every run of this repository's ci.yml on exactly that commit, newest (by id) first. A pull request from a fork runs
 * the ci.yml of the base it targets, whatever that base is, so its runs are left out.
 */
export const ciRuns = (runs, repo, sha) =>
  runs
    .filter((r) => r.path?.split("@")[0] === CI_WORKFLOW && r.repository?.full_name === repo && r.head_sha === sha && (!prRun(r) || r.head_repository?.full_name === repo))
    .sort((a, b) => b.id - a.id);

/**
 * A run of a pull request event: it runs ci.yml (and the tests) from the pull request's merge with the base it targeted
 * then, not from its own commit as a push does.
 */
export const prRun = (run) => !!run?.event?.startsWith("pull_request");

/** The fast tier on one commit, from its draft gate (the newest by id): "success", "failure", "pending" or "none". */
export function draftState(jobs) {
  const gate = jobs.filter((r) => r.name === DRAFT_GATE).sort((a, b) => (b.id ?? 0) - (a.id ?? 0))[0];
  if (!gate) return "none";
  if (gate.status !== "completed") return "pending";
  return gate.conclusion === "success" || gate.conclusion === "failure" ? gate.conclusion : "none";
}

/**
 * CI on one commit, from the jobs of its CI run: "success", "failure", "pending" (CI Success has not finished, or has
 * no job yet while other jobs run) or "none" (nothing ran: CI never started). A rerun adds a job with the same name, so
 * the newest (by id, never by a time the caller sets) counts; a draft's gate "CI Success (draft)" does not count.
 */
export function ciState(runs) {
  const gate = runs.filter((r) => r.name === "CI Success").sort((a, b) => (b.id ?? 0) - (a.id ?? 0))[0];
  const running = runs.some((r) => r.status !== "completed");
  if (!gate) return running ? "pending" : "none";
  if (gate.status !== "completed") return "pending";
  if (gate.conclusion === "success") return "success";
  // A run cancelled by a newer one (a push, a rerun) says nothing about the commit until the newer one ends.
  if (gate.conclusion === "cancelled" || gate.conclusion === "skipped") return running ? "pending" : "none";
  return "failure";
}

/**
 * The jobs that turned CI Success red, from the jobs of its run: each one that failed, timed out or was cancelled, but
 * the gate itself, with its page. A job past its `timeout-minutes` ends cancelled, and the gate never runs in a run that
 * was cancelled (ci.yml's matrices never fail fast either), so next to a red gate a cancelled job is one that ran out of
 * time. A rerun adds a job with the same name, so the newest of each name counts.
 */
export function failedJobs(jobs) {
  const newest = new Map();
  for (const j of jobs) {
    const had = newest.get(j.name);
    if (j.name !== "CI Success" && (!had || (j.id ?? 0) >= (had.id ?? 0))) newest.set(j.name, j);
  }
  return [...newest.values()].filter((j) => ["failure", "timed_out", "cancelled"].includes(j.conclusion)).map((j) => ({ name: j.name, url: j.html_url ?? null }));
}

/**
 * Whether one of CI's runs on a commit says nothing about it, so the run before it on the same commit speaks: the run
 * has ended (a run whose status is not given counts as ended) and its gate's state (`ciState`, or `draftState` for the
 * fast tier) is "none": cancelled, skipped, or never started. Leaving draft can make two pull request runs a second
 * apart on one head and cancel the newer one at once; that run never outranks the older one that ended. A run still
 * going speaks ("pending"): it may yet end red, so an older green run waits for it to end.
 */
export const saysNothing = (jobs, run, state = ciState) => (!run?.status || run.status === "completed") && state(jobs) === "none";

/**
 * ci.yml's jobs that its plan (tools/scripts/ci-changes.mjs) may leave out, by the start of their names, each with the
 * gate that decides it. A job left out is listed as skipped under the name ci.yml gives it, a matrix's placeholders
 * unfilled. tools/scripts/test/merge-train.test.ts holds this list to ci.yml.
 */
export const PLANNED_JOBS = {
  "Frontend lint and types": "lint",
  "Frontend tests (app)": "full",
  "Frontend tests (packages ": "packages",
  "Integration tests": "packages",
  "CLI on Linux ARM64": "packages",
  "Frontend builds": "full",
  "Tauri Backend": "rust",
  "Website browser checks": "website_e2e",
  Website: "website",
  "Desktop media": "app",
  "Desktop on macOS": "app",
};

/** The gate that decides a job of ci.yml, from the job's name (the longest start that fits), or undefined. */
export const gateOf = (name) =>
  PLANNED_JOBS[
    Object.keys(PLANNED_JOBS)
      .filter((start) => name?.startsWith(start))
      .sort((a, b) => b.length - a.length)[0]
  ];

/**
 * The gates a run of CI planned off, from its jobs: the ones with a skipped job. ci.yml plans each run from the files
 * its pull request changed against the base it had then, and its CI Success passes a job the plan left out. So a second
 * run on the same commit for another base (the pull request retargeted, or a second one from the same branch) can be
 * green without the tests this pull request's own files need.
 */
export const skippedGates = (jobs) => [...new Set(jobs.filter((j) => j.conclusion === "skipped").map((j) => gateOf(j.name)).filter(Boolean))];

let planner;
/**
 * ci.yml's plan for a ready pull request that changes `files` (null: every gate on), or null when the plan cannot be
 * read. Loaded on first use: `--list-bases` runs from a checkout that holds only this file.
 */
export async function ciPlan(files, { tested = false } = {}) {
  planner ??= import("./ci-changes.mjs").then(
    (m) => m.plan,
    () => null,
  );
  const plan = await planner;
  return plan ? plan(files, { draft: false, tested }) : null;
}

/**
 * A pull request that changes one of these plans its own runs (ci.yml takes both from the pull request's merge with
 * its base), so the plan of the base's copy says nothing about them: its green run counts as it is, as before.
 */
export const PLAN_SOURCES = ["tools/scripts/ci-changes.mjs", ".github/workflows/ci.yml"];

/** How many of CI's runs on one commit are read, newest first, for one that counts. */
export const CI_RUNS_READ = 5;

/** A writer's base change, and GitHub's own when the old base branch was deleted (ci-changes.mjs's BASE_CHANGES). */
const BASE_CHANGES = new Set(["base_ref_changed", "automatic_base_change_succeeded", "automatic_base_change_failed"]);
/**
 * How long after another pull request from the branch was closed a run may still be its own: GitHub makes a pull
 * request's run a little after the event that starts it, so a run made just after the close may be that pull request's.
 */
export const CLOSED_GRACE_MS = 10 * 60_000;

export const ordinal = (n) => {
  const v = n % 100;
  return `${n}${["th", "st", "nd", "rd"][(v - 20) % 10] ?? ["th", "st", "nd", "rd"][v] ?? "th"}`;
};

/**
 * In the line: `queue`, or `queue:priority` alone. A pull request given only `queue:priority` is in the line, first:
 * read as "not queued", it sat for hours while the train had nothing to run (2026-10-09).
 */
export const inLine = (labels) => labels.includes(LABEL.queue) || labels.includes(LABEL.priority);

/**
 * When a pull request joined the line: the latest time it got `queue` (or `queue:priority`, which puts it there too).
 * With `queue` among its `labels`, only that label's times count: `queue:priority` given to one already in line, and
 * maybe taken off again, never moves it back.
 */
export function queuedAt(events, fallback, labels = []) {
  const joins = labels.includes(LABEL.queue) ? (name) => name === LABEL.queue : (name) => inLine([name]);
  const times = events.filter((e) => e.event === "labeled" && joins(e.label?.name)).map((e) => e.created_at);
  return times.sort().at(-1) ?? fallback;
}

/**
 * When a pull request's head was last vouched for: the latest time it got `queue`, the reviewer's label. Given to one
 * that has `queue`, `queue:priority` changes its place only; its time counts only for one in line by it alone.
 */
export function vouchedAt(events, labels, fallback) {
  if (!inLine(labels)) return fallback;
  return queuedAt(events, fallback, labels);
}

/**
 * Whether a queued pull request's base changed at or after the latest `queue`: that label vouched for its head against
 * the old base. Events past the ones read are a doubt the line already waits on (`waiting`), so they do not count here.
 */
export function baseChangedAfterQueue(p) {
  const vouched = Date.parse(vouchedAt(p.events ?? [], p.labels, null));
  if (!vouched) return false;
  return (p.events ?? []).some((e) => BASE_CHANGES.has(e.event) && Date.parse(e.created_at) >= vouched);
}

/** The line: `queue:priority` first, then by the time each joined, then by number. */
export function order(prs) {
  const at = (p) => Date.parse(p.queuedAt) || 0;
  return [...prs].sort((a, b) => Number(b.priority) - Number(a.priority) || at(a) - at(b) || a.number - b.number);
}

/**
 * How a waiting reason ends when its way out is a new head or a new pull request: `queue` vouches for one reviewed head,
 * so a push takes the pull request out of the line (`newCommitsText`), and the line is ordered by the latest `queue`.
 */
const AT_BACK = "again at the back once it is reviewed and queued";
/** The end of `waiting`'s reason for a fork's pull request: no run of the train boards one, so its place leads nowhere. */
const NEVER = "which the train never lands";
/**
 * What starts the run that boards a pull request held for a review (`waiting`): nothing does when a verdict is posted,
 * or when the review's hold ends. The schedule is no bound: GitHub ran the `*\/15` one every 5 to 26 hours from 2026-12-01.
 */
const NEXT_RUN = "a verdict starts no run, so the next comes when CI ends on a pull request in line or on a batch, when one joins the line, when someone starts the Merge queue workflow by hand, or on its schedule, which GitHub has run hours late";

/**
 * Why a green full run of a pull request does not count (`own`, `planned` in `tick`), as what starts one that does, or
 * null. That run, not the fast tier, is what a ready pull request needs, and what one that changes a workflow lands on.
 */
function notCounted(pr) {
  if (pr.shared?.length) return `another pull request from its branch (${pr.shared.map((o) => `#${o.number} into \`${o.base}\`${o.moved ? ", its base changed" : ""}`).join(", ")}) ran CI on the same commit with that base's ci.yml; close it and, ten minutes later, push a new commit; after the push it leaves the line and joins it ${AT_BACK}`;
  if (pr.crowded) return `its branch has more pull requests than the train reads (${PAGES_READ * 100}), so one into another base may have run CI on the same commit; open a new pull request from a new branch, which joins the line ${AT_BACK}`;
  if (pr.retargeted) return `its green CI run on its last commit ran before its base was changed; close and reopen it for a run against this base, which keeps its place (after a pushed commit instead, it leaves the line and joins it ${AT_BACK})`;
  // A re-run plans from the run's own merge commit again (GitHub keeps its sha), so it skips the same jobs: a run
  // planned by an older ci-changes.mjs than the base's stays short. Closing and reopening makes a new merge commit.
  if (pr.misplanned) return "the green CI run on its last commit skipped jobs that its changes need (a run planned for another base, or by an older copy of ci-changes.mjs); close and reopen it for a new run (re-running that run plans it the same way again)";
  return null;
}

/** Why a queued pull request cannot board now, or null. It keeps its place while it waits, unless the reason says otherwise. */
export function waiting(pr) {
  // First of all: no run boards a fork's, so a hold, a review, a draft or a conflict it waits for leads nowhere either.
  if (pr.fork) return `it comes from a fork, ${NEVER}: a maintainer lands it by hand (take \`${LABEL.queue}\` off first), or it is opened again from a branch of this repository`;
  if (onHold(pr)) return `it is on hold (\`${HOLD}\`): it boards once the label comes off`;
  // A pushed fix is a new head, which takes it out of the line (`newCommitsText`): only an approval keeps its place.
  if (pr.review?.until === null) return `a reviewer asked for changes on its head at ${hhmm(pr.review.since)} UTC. A later \`Review: approved\` on this head keeps its place, and it boards on the train's next run after that (${NEXT_RUN}); after a pushed fix it leaves the line and joins it ${AT_BACK}`;
  if (pr.review) return `a review is running on its head since ${hhmm(pr.review.since)} UTC (until ${hhmm(pr.review.until)} UTC at the latest): it boards on the train's next run after the review's verdict is posted, or after that time; ${NEXT_RUN}`;
  if (pr.draft) return "it is a draft";
  // First of the rest: GitHub runs no pull_request workflow on a pull request that conflicts with its base, so no CI
  // remedy below can work until the conflict is resolved. `tick` reads it only for one that waits anyway.
  if (pr.conflict) return `it conflicts with \`${pr.base}\`, and GitHub runs no CI on a pull request until its conflict with the base is resolved; merge \`origin/${pr.base}\` into it. It keeps its place until then; after that push it leaves the line and joins it ${AT_BACK}`;
  if (pr.unread === "comments") return `it has more comments than the train reads (${PAGES_READ * 100}), so it cannot find its own record of the reviewed head; it moves on once a maintainer deletes some of them`;
  if (pr.unread) return `it has more events than the train reads (${PAGES_READ * 100}), so it cannot tell when it was queued or whether its base changed; close it and open a new pull request from the same branch, which joins the line ${AT_BACK}`;
  if (pr.ci === "failure") return `CI Success is red on its last commit. A re-run of a failed job keeps its place; after a pushed fix it leaves the line and joins it ${AT_BACK}`;
  // `tick` reads the files of one that could board: one that changes a workflow lands only alone, on its own full CI.
  // Nothing but a person starts that run again, so one that cannot count (or was cancelled, `cancelled`: the newest
  // run ended so and none before it counts) says what does.
  if (pr.workflows?.length && pr.ci !== "success") {
    const lands = `it changes a workflow (${pr.workflows.map(escapeMark).join(", ")}), which the queue app may not push, so it never boards a batch: it lands alone once CI Success has passed on its last commit`;
    const hint = notCounted(pr) ?? (pr.cancelled ? "its full run was cancelled; re-run CI on its last commit" : null);
    return hint ? `${lands}, and no run there counts yet: ${hint}` : lands;
  }
  // The fast tier is enough to board: the batch's full CI is the gate.
  if (pr.ci === "success" || pr.fast === "success") return null;
  // A green full run that does not count says how to get one that does: that run, not the fast tier, is what a ready
  // pull request needs, so these come before a red fast tier.
  const uncounted = notCounted(pr);
  if (uncounted) return uncounted;
  if (pr.fast === "failure") return "CI Success (draft) is red on its last commit and CI Success has not passed on it yet";
  return "CI Success has not passed on its last commit yet";
}

/**
 * The next batch: the first pull requests of the line that can board, up to `max`. Nobody behind overtakes them. One
 * that changes a workflow (`workflows`, as `tick` reads it) never boards: it lands alone or by hand.
 */
export const pickBatch = (line, max = MAX_BATCH) => line.filter((p) => !waiting(p) && !p.workflows?.length).slice(0, max);

/**
 * Whether the next batch (`next`, from `pickBatch`) waits for more company: null when it may leave, else how many can
 * board and the longest any of them has waited (ms) since it could (`boardableAt`).
 */
export function holdBatch(next, now, { minBatch = MIN_BATCH, maxWait = MAX_WAIT } = {}) {
  if (!next.length || next.length >= minBatch || next.some((p) => p.priority)) return null;
  const waited = Math.max(...next.map((p) => now - (Date.parse(p.boardableAt ?? p.queuedAt) || 0)));
  return waited >= maxWait ? null : { count: next.length, waited };
}

/** How long past a held batch's time the run that wakes for it starts, so that run finds the time passed. */
export const WAKE_MARGIN = 30_000;

/**
 * The seconds a workflow sleeps before it wakes the train for a held batch that leaves at `leavesAt`, or null with
 * nothing held (or a time no hold gives, past MAX_WAIT from now). GitHub ran the `*\/5` schedule only every 10 to 30
 * minutes, and the `*\/15` one every 5 to 26 hours from 2026-12-01, so without this a held batch would wait for those.
 */
export function wakeIn(leavesAt, now, { maxWait = MAX_WAIT } = {}) {
  if (leavesAt === null || leavesAt === undefined || leavesAt - now > maxWait) return null;
  return Math.ceil((Math.max(leavesAt - now, 0) + WAKE_MARGIN) / 1000);
}

/** The hold, as the log says it. */
export const holdText = ({ count, waited }, { minBatch = MIN_BATCH, maxWait = MAX_WAIT } = {}) =>
  `holding: ${count} boardable, oldest waited ${Math.floor(waited / 60_000)} min; a batch leaves at ${minBatch} or at ${Math.round(maxWait / 60_000)} min`;

/** When a gate's newest job (by id) finished, or null. */
export const gateDoneAt = (jobs, name) => jobs.filter((j) => j.name === name).sort((a, b) => (b.id ?? 0) - (a.id ?? 0))[0]?.completed_at ?? null;

/** After a red batch: the culprit (a batch of one), or the half to try now and the half that goes right after it. */
export function bisect(prs) {
  if (prs.length === 1) return { culprit: prs[0], first: [], second: [] };
  const half = Math.ceil(prs.length / 2);
  return { culprit: null, first: prs.slice(0, half), second: prs.slice(half) };
}

// The last mark counts: the train writes it after the members' titles, so a title can't stand in for it.
export const readState = (body) => {
  try {
    return JSON.parse([...(body ?? "").matchAll(STATE)].at(-1)?.[1] ?? "null");
  } catch {
    return null;
  }
};

/** The ones a batch's mark says wait behind one aboard it (`git.build`'s "ahead"): [{ number, with }]. */
const waitsOf = (state) => (Array.isArray(state?.waits) ? state.waits.filter((x) => Number.isInteger(x?.number) && Array.isArray(x.with) && x.with.every(Number.isInteger)) : []);

/** A pull request that looks like a batch: from this repository, on a `batch/<base>-` branch, with a mark. */
const batchShaped = (p, base) => !p.fork && p.branch.startsWith(`batch/${base}-`) && readState(p.body)?.base === base;

/**
 * A batch is a pull request the train opened: shaped like one, opened by the train's own login (`login`), and holding
 * at least one pull request (the train never opens an empty batch). Only the shape is not enough, since anyone who can
 * push a branch can name it `batch/dev-…` and write the mark in its body (and a fork's head could be named `dev`).
 */
export const isBatch = (p, base, login) => !!login && p.author === login && batchShaped(p, base) && readState(p.body).prs?.length > 0;

/**
 * An epic's umbrella, `main`, a release branch or a back-merge of `main` merges into its base with a merge commit, never
 * squashed into a batch: a squash drops the other parent, so the next merge between the two conflicts over everything.
 */
const MERGE_COMMIT_ONLY = /^(main|epic\/.*|release\/.*|chore\/back-merge-.*)$/;
const mergeCommitOnly = (p) => MERGE_COMMIT_ONLY.test(p.branch);

/**
 * A batch's body: what it holds, and the train's mark. `commits` names the batch's commit of each pull request (by
 * number): what CI tested for it, and what its landing on `dev` is checked against.
 */
export function batchBody(base, baseSha, head, prs, next, extra = {}, commits = {}) {
  const state = { base, baseSha, head, prs: prs.map((p) => ({ number: p.number, sha: p.sha, commit: commits[p.number] })), next: next.map((p) => p.number), ...extra };
  return [
    `The merge train lands these pull requests on \`${base}\` together, one commit each, in this order:`,
    "",
    ...prs.map((p) => `- #${p.number} ${p.title.replaceAll("<", "&lt;")}`),
    "",
    next.length ? `If this batch is green, ${next.map((p) => `#${p.number}`).join(" ")} go next (the other half of a red batch).` : "",
    ...waitsOf(state).map((x) => `#${x.number} waits for the next batch: it merges cleanly onto \`${base}\` by itself, but conflicts with ${x.with.map((n) => `#${n}`).join(" ")} here.`),
    base === "dev"
      ? "Green: each of them is merged with GitHub's squash merge, in this order (a commit GitHub signs, checked against the one tested here), and this pull request closes. Red: it is split in halves until the pull request that breaks CI is found."
      : "Green: the base is fast-forwarded to these commits and the originals close as merged via this one. Red: it is split in halves until the pull request that breaks CI is found.",
    `<!-- merge-train:batch ${JSON.stringify(state)} -->`,
  ].join("\n");
}

/** What an aboard pull request's comment says of its own full CI run while `cancelOwnCi` leaves that run be. */
const LEFT_GOING = "The train leaves that run going";

/**
 * The comment that says where a pull request is. It also records the head the train first saw queued (`head`) and,
 * while the train lands it alone, the commit it rebased it to (`alone`: sha, baseSha, at, retried). `held` is CI
 * Success on the base itself ("red" or "still running") while the train holds a red batch or lone pull request for
 * it: the one in flight is no longer waiting for its own CI, and nobody behind it moves. `company` is set while the
 * next batch, this pull request in it, waits for company (`holdBatch`): how many can board, the batch size it waits
 * for, and from when it leaves anyway (a fixed time, so the comment does not change from run to run; it leaves at the
 * train's first run after it, which the workflow starts at that time). `stuck` is the base's
 * commit once a hold for its red has lasted HOLD_HELP: the comment then says what a person can do. A lone pull request
 * whose mark has `past` goes ahead of that held one (`queue:priority`), and says so (its `held` is the base's CI that
 * holds that one, not a hold of its own); one whose has `refused`, GitHub's
 * refusal of the push of its rebase, says that. One with that label that may not go ahead (`cannot`: `canGoAlone`
 * refuses its branch) says why, and its help leaves that advice out. One with `pr.behind` ({ batch,
 * with }) merges cleanly onto the base but conflicts with `with`, aboard the batch in flight: it waits for the next.
 * One with `pr.mergeRefused` ({ sha, message }) was refused by GitHub's squash merge (403) at this head in a green
 * batch: the comment keeps that, and says it leaves the line if it is refused again.
 */
export function positionText(base, pr, place, batch, head = pr.sha, alone = null, held = null, company = null, stuck = null, cannot = false, parked = null) {
  // GitHub's message may hold any text: escaped (JSON.parse reads it back) so none ends the mark.
  const json = (m) => JSON.stringify(m).replaceAll("<", "\\u003c").replaceAll(">", "\\u003e");
  const aloneOf = (m) => `<!-- merge-train:alone ${json(m)} -->`;
  const mark = `<!-- merge-train:head ${head} -->${pr.mergeRefused ? `<!-- merge-train:merge-refused ${json(pr.mergeRefused)} -->` : ""}`;
  const mergeRefused = pr.mergeRefused ? ` GitHub refused to merge it at this head (${escapeMark(pr.mergeRefused.message)}) in an earlier batch; refused again, it leaves the line.` : "";
  const flake = `if that red is a flake, re-run the failed jobs of CI on \`${base}\` (${stuck?.slice(0, 12)})`;
  const help = stuck
    ? ` It has been on hold for ${Math.round(HOLD_HELP / 60_000)} minutes or more: ${cannot ? `${flake}.` : `${flake}; if \`${base}\` needs a fix, give the pull request that fixes it \`queue:priority\`, and the train lands it alone ahead of the held one.`}`
    : "";
  const pinned = cannot
    ? ` It has \`${LABEL.priority}\`, but the train may not push to its branch, so it cannot go ahead of the held one alone: land it by hand, or open it again from a new branch.`
    : "";
  const hold = held ? ` The train is on hold: CI Success on \`${base}\` itself is ${held}, and nobody is blamed until it is green.${help}${pinned}` : "";
  // The train cancels a pull request's own full CI that it does not land on (`cancelOwnCi`), and `gh pr checks` lists
  // each cancelled job as "fail" (the gate under ci.yml's unrendered name): said here, so nobody pushes to "fix" it.
  // It cancels nothing on a head its branch shares or whose list does not read (`pr.sharing`, `sharedHead`'s answer).
  const own = pr.ci !== "success" && pr.ci !== "failure" && !pr.draft;
  const cancelled = " Cancelled checks here are not failures; a push would take it out of the line.";
  const others = pr.sharing?.with ?? [];
  const goes = !pr.sharing
    ? ""
    : others.length
      ? `its branch also heads ${others.map((n) => `#${n}`).join(", ")}, and that run may be ${others.length === 1 ? "that one's" : "one of theirs"}`
      : "it could not read every pull request its branch heads, and that run may be another one's";
  if (alone) {
    const again = alone.retried ? " (a second run, after a red one)" : "";
    // A push GitHub refused (`refused`, its message): the branch never got that commit, so no CI Success is coming.
    // One going ahead of a hold (`past`) is not held itself: `held` there is what holds the one it goes past.
    const where = alone.refused
      ? `Rebased onto \`${base}\` (${alone.baseSha.slice(0, 12)}) as ${alone.sha.slice(0, 12)}${again}, but GitHub refused the push of that rebase to its branch: ${escapeMark(alone.refused)}. The train tries once more at its next run; refused again, it leaves the line.`
      : held && !alone.past ? `Rebased onto \`${base}\` (${alone.baseSha.slice(0, 12)}) as ${alone.sha.slice(0, 12)}${again}.` : `Rebased onto \`${base}\` (${alone.baseSha.slice(0, 12)}), waiting for CI Success on ${alone.sha.slice(0, 12)}${again}.`;
    const past = alone.past ? ` It goes ahead of #${alone.past}, which the train holds while CI Success on \`${base}\` itself is ${held ?? "red"} (\`${LABEL.priority}\`).` : "";
    return `${POSITION}${mark}${aloneOf(alone)}\nMerge train: next into \`${base}\`, alone. ${where}${past}${alone.past ? "" : hold}`;
  }
  if (batch) {
    const note = !own
      ? ""
      : goes
        ? ` Its own full CI is not needed: the batch's CI is its gate. ${LEFT_GOING}, as ${goes}; its result does not hold this pull request back, and a push would take it out of the line.`
        : ` Its own full CI is not needed: the batch's CI is its gate, so the train cancels that run if it is still going.${cancelled}`;
    return `${POSITION}${mark}\nMerge train: in batch #${batch} into \`${base}\`${held ? "." : ", waiting for its CI."}${mergeRefused}${note}${hold}`;
  }
  const why = waiting(pr);
  const note =
    !why && own && pr.fast === "success"
      ? goes
        ? ` It can board on its fast tier (CI Success (draft)). The train leaves its own full CI run going, as ${goes}; should that run go red before it boards, it waits until the failed jobs pass on a re-run, and a push would take it out of the line.`
        : ` It can board on its fast tier (CI Success (draft)): while its head is behind \`${base}\`, the train cancels its own full CI run, which it would not land on.${cancelled}`
      : "";
  // Behind one aboard the batch in flight that it conflicts with (`git.build`'s "ahead"). Once that one lands, the base
  // holds it, so this one conflicts with the base and leaves the line as any other: said now, not "it boards next".
  const ahead = pr.behind?.with ?? [];
  const after = !why && pr.behind
    ? ` Waiting for the next batch: it merges cleanly onto \`${base}\` by itself, but conflicts with ${ahead.map((n) => `#${n}`).join(" ")} in batch #${pr.behind.batch}, ahead of it (merging \`origin/${base}\` into it now changes nothing). Once ${ahead.length === 1 ? `#${ahead[0]} is` : "they are"} on \`${base}\`, it conflicts with \`${base}\` and leaves the line with \`${LABEL.conflict}\`: then merge \`origin/${base}\` into it, push, and add \`queue\` again once CI is green. If batch #${pr.behind.batch} ends without ${ahead.length === 1 ? "it" : "them"} on \`${base}\`, it keeps its place and boards the next batch.`
    : "";
  const wait = !why && company
    ? ` Waiting for company: a batch leaves once ${company.minBatch} can board (${company.count} now), or at the train's first run after ${new Date(company.leavesAt).toISOString().slice(11, 16)} UTC. It keeps its place.`
    : "";
  // A lone one parked in line (`parked`, its mark) keeps the mark, so the run after its hold or draft picks it up again.
  return `${POSITION}${mark}${parked ? aloneOf(parked) : ""}\nMerge train: in line for \`${base}\`: **${ordinal(place)}**.${why ? ` Waiting: ${why}.${why.includes(AT_BACK) || why.includes(NEVER) ? "" : " It keeps its place."}` : `${after}${wait}${note}`}${mergeRefused}${hold}`;
}

/** The head a pull request had when the train first saw it queued (the reviewed one), from its position comment. */
/**
 * Whether a comment is the train's position comment: its own, and starting with the mark (as `positionText` writes
 * it). Not any of its comments that holds the mark: another text of its own may quote a pull request's.
 */
const isPosition = (c, login) => c.user?.login === login && (c.body ?? "").startsWith(POSITION);

export const queuedHead = (sticky) => sticky?.body?.match(HEAD)?.[1] ?? null;
/**
 * The heads a `Review:` comment may name for pull request `p`: its head, and while that head is the train's own rebase
 * of the queued one (its lone mark), the queued (reviewed) head and the train's earlier rebase too: one patch.
 */
export const reviewedHeads = (p) => {
  const ours = !!p.alone && (p.alone.sha === p.sha || p.alone.from === p.sha);
  return [p.sha, ...(ours ? [queuedHead(p.sticky), p.alone.from] : [])].filter(Boolean);
};

const PRIORITY_TOO = ` It had \`${LABEL.priority}\`, which the train took off with \`${LABEL.queue}\`: add both again, or only \`${LABEL.queue}\` if it no longer goes first.`;

const newCommitsText = (what) =>
  `Merge train: this pull request got new commits after it was queued (${what}), so it left the line. Add \`queue\` again once this head is reviewed and green.`;

/** The commit the train rebased a lone pull request to, from its position comment: { sha, baseSha, at, retried, from? }. */
export const aloneMark = (sticky) => {
  try {
    const m = JSON.parse(sticky?.body?.match(ALONE)?.[1] ?? "null");
    return typeof m?.sha === "string" && typeof m.baseSha === "string" ? m : null;
  } catch {
    return null;
  }
};

/** GitHub's 403 refusal of a pull request's squash merge in a green batch, from its position comment, at its head `sha` only. */
export const mergeRefusedMark = (sticky, sha) => {
  try {
    const m = JSON.parse(sticky?.body?.match(MERGE_REFUSED)?.[1] ?? "null");
    return m?.sha === sha && typeof m.message === "string" ? m : null;
  } catch {
    return null;
  }
};

/**
 * Branches a workflow acts on when they are pushed to, besides the train's bases (ci.yml, security.yml): CI and
 * Security run on a push to `claude/security-auto-*`, the security routine's fixes, so only the routine's own commit
 * may ever be that branch's head.
 */
const SHIPS = /^(main|master|claude\/security-auto-.*)$/;

/**
 * Whether the train may land a pull request alone: its head is a branch of this repository it may rebase and push.
 * Never one whose pushes start more than a pull request's CI: the train's rebase holds the base's commits.
 */
export const canGoAlone = (p) => !p.fork && !BASE.test(p.branch) && !SHIPS.test(p.branch) && !p.branch.startsWith("batch/");

/**
 * The message of the one commit a pull request becomes, as `git.build` writes it for a batch: "<title> (#n)", then one
 * "* <subject>" line per commit of the pull request, oldest first. `commits` are GitHub's (`pullCommits`). Nothing
 * else goes in: no trailers, and a message given in full keeps GitHub from writing its own.
 */
export function squashMessage(p, commits) {
  const subjects = commits.map((c) => (c.commit?.message ?? "").split("\n")[0].trim()).filter(Boolean);
  return { title: noSkip(`${p.title} (#${p.number})`), message: noSkip(subjects.map((s) => `* ${s}`).join("\n")) };
}

/**
 * The words that make GitHub start no workflow for a push or a pull request when the head commit's message holds
 * them. A pull request's title or an earlier commit of it may carry one (its own head did not, so its CI ran): in a
 * message the train writes they would stop the batch's CI from ever starting, and the train would rebuild the same
 * batch every 20 minutes for good; on the base they would skip its own CI. So the train writes them in round brackets.
 */
export const SKIP_CI = /\[(skip ci|ci skip|no ci|skip actions|actions skip)\]/gi;
export const noSkip = (text) => text.replace(SKIP_CI, "($1)");

/** GitHub's refusal of a push whose commits change a workflow, by a token without the `workflows` permission. */
const WORKFLOW_PUSH_REFUSED = /without `?workflows`? permission/;
/**
 * A push GitHub itself refused (a branch rule's GH013, a hook, a token without the right): not a lease lost to an
 * author's push (`! [rejected]`), a network error or GitHub's own failure (`[remote rejected] … (Internal Server
 * Error)`, `(failure)`, `(failed to update ref)`), which the next run gets past. Only GitHub's policy reasons count.
 */
const PUSH_REFUSED = /\[remote rejected\] .*\((?:push declined|protected branch hook declined|pre-receive hook declined)|returned error: 403/;
/** A refusal's text as the comment shows it: no credentials, even if a remote's URL held them. */
const refusalText = (message) => message.replace(/\/\/[^/@\s]+@/g, "//");
/** Two refusals are the same one whatever commit each run pushed: git names the rebase's object id, new at every run. */
const sameRefusal = (a, b) => typeof a === "string" && a.replace(/\b[0-9a-f]{7,64}\b/g, "") === b.replace(/\b[0-9a-f]{7,64}\b/g, "");

// A file name may hold any text, the train's marks too: `<` is escaped (as for titles in `batchBody`) so none forms.
const escapeMark = (f) => f.replaceAll("<", "&lt;");
// What a red pull request's author needs first: which jobs to open. The first few, each linked to its log.
const SHOWN_FAILED = 5;
const failedText = (failed) => {
  if (!failed?.length) return "";
  const shown = failed.slice(0, SHOWN_FAILED).map((j) => (j.url ? `[\`${escapeMark(j.name)}\`](${j.url})` : `\`${escapeMark(j.name)}\``));
  return `; red: ${shown.join(", ")}${failed.length > SHOWN_FAILED ? ` and ${failed.length - SHOWN_FAILED} more` : ""}`;
};
// Several aboard whose files GitHub does not list, and a push refused for one workflow: any of them may change it.
// They come back one at a time, in number order, each after the one before it (`after`): told the same thing, all of
// them added `queue` again at once, boarded together and left together again, run after run.
const unlistedText = (workflow, others, after) =>
  `Merge train: GitHub lists no files for this pull request (it changes 3000 files or more, or none), and it refused the batch's push for a workflow (${workflow ? `\`${escapeMark(workflow)}\`: ` : ""}the queue app's token has no \`workflows\` permission). GitHub lists none for ${others.map((o) => `#${o.number}`).join(", ")} either, so the train cannot tell which of them changes it, and all of them left the line: the rest of the line goes on without them. They come back one at a time, in number order, so that only one of them boards at once: ${after ? `once #${after.number} has landed, left the line again or is not coming back, add \`queue\` again` : "add `queue` again now, before the others"}, and it only leaves again if it is the one that changes it (the train takes \`queue:failed\` off).`;
// The coordinator's lane (`queue:hand-merge`): its token may push a workflow. On dev a squash merge pushes nothing, so
// the train lands one that is up to date and green; an epic lands by a push, so there it is all by hand.
const workflowText = (base, workflows) =>
  `Merge train: this pull request changes a workflow (${workflows.map(escapeMark).join(", ")}), and the queue app may not push a branch that does (its token has no \`workflows\` permission), so it never boards a batch and the train cannot ${base === "dev" ? "bring it up to date with" : "land it on"} \`${base}\`. It left the line for a coordinator (\`${LABEL.handMerge}\`): the rest of the line goes on without it. ${
    base === "dev"
      ? `A coordinator updates its branch (\`gh pr update-branch\`) and, once CI Success is green on that head, merges it (\`gh pr merge --squash\`) or adds \`queue\` again: up to date and green, it lands alone with no push`
      : `A coordinator lands it into \`${base}\` by hand, or adds \`queue\` again once the app is given that permission`
  } (the train takes \`${LABEL.handMerge}\` off).`;
// Behind a workflow change on dev: its own files change none, but its diff against dev holds dev's newer workflow.
const workflowBehindText = (base, commit) =>
  `Merge train: the workflows (\`.github/workflows/\`) changed on \`${base}\` since its branch left it (last in ${commit.slice(0, 12)}), so GitHub refuses its merge by the queue app (its token has no \`workflows\` permission), and the train may not push an update of its branch either. It left the line for a coordinator (\`${LABEL.handMerge}\`): the rest of the line goes on without it. A coordinator updates its branch (\`gh pr update-branch\`) and adds \`queue\` again once CI Success is green on that head (the train takes \`${LABEL.handMerge}\` off).`;
const pushRefusedText = (base, message) =>
  `Merge train: GitHub refused the push of its rebase onto \`${base}\` twice (${escapeMark(message)}), so it left the line: the rest of the line goes on without it. A rule on its branch or the queue app's permissions keep the app from pushing it: once that is fixed, add \`queue\` again (the train takes \`queue:failed\` off); or land it by hand into \`${base}\`.`;
const mergeRefusedText = (base, message) =>
  `Merge train: GitHub refused to merge this pull request twice at this head, each time after its batch's CI was green (${escapeMark(message)}), so it left the line: the rest of the line goes on without it. The queue app's permissions or GitHub's state of this pull request keep the app from merging it: add \`queue\` again to try once more (the train takes \`queue:failed\` off), or merge it by hand into \`${base}\`.`;

const conflictText = (base, reason) =>
  reason === "empty"
    ? `Merge train: this pull request has no changes left against \`${base}\`, so it left the line. Close it if it already landed.`
    : `Merge train: this pull request conflicts with \`${base}\`, so it left the line. Rebase it onto \`origin/${base}\` (or merge \`origin/${base}\` into it), push, and add \`queue\` again once CI is green.`;
// Merging the base into it again does not help: that merge is what the rebase skips.
const pastConflictText = (base) =>
  `Merge train: the train is on hold for CI Success red on \`${base}\` itself, and a \`queue:priority\` pull request goes ahead of the held one only alone, rebased onto \`${base}\`. Its commits do not rebase onto \`${base}\` (a conflict resolved in a merge of \`origin/${base}\` comes back once that merge is skipped), so it left the line and the next \`queue:priority\` pull request goes. Rebase it onto \`origin/${base}\` without the merge (\`git rebase origin/${base}\`), push, and once it is reviewed and CI is green add \`queue\` and \`queue:priority\` again.`;

const missingText = (base) =>
  `Merge train: git could not fetch its head (GitHub has no \`refs/pull/<number>/head\` for it, and its branch is not in this repository or no longer holds that head), so it left the line and the rest of \`${base}\`'s line goes on without it. Push to its branch (or open it again from a new one), then add \`queue\` again once CI is green (the train takes \`queue:failed\` off).`;

/** The label and the comment a pull request leaves the line with, for each reason a build or a rebase drops it. */
const leaving = (base, reason) => (reason === "missing" ? [LABEL.failed, missingText(base)] : [reason === "empty" ? null : LABEL.conflict, conflictText(base, reason)]);

/**
 * One run of the train for one base. `gh` reads and writes GitHub, `git` builds and pushes batches (both are fakes
 * in the tests). In a dry run every write is logged instead. Returns the log and what happened.
 */
export async function tick({ gh, git, base, login, dry = false, stamp = new Date().toISOString().replace(/\D/g, "").slice(0, 14), also = [], now = Date.now(), log = [], pause = (ms) => new Promise((r) => setTimeout(r, ms)), minBatch = MIN_BATCH, maxWait = MAX_WAIT }) {
  if (!BASE.test(base)) throw new Error(`Not a train base: ${JSON.stringify(base)}`);
  // The train's own GitHub login: only its comments count as position comments (anyone can write the marks).
  if (!login) throw new Error("The train's own login is required");
  const say = (line) => log.push(line);
  const w = dry ? dryWriter(gh, say) : gh;
  const done = { merged: [], failed: [], dropped: [], opened: [], closed: [] };
  const gone = new Set();

  // Which of CI's runs on a commit count for pull request `p` (null: the base's own commit, where everything runs but
  // on a `tested` push to dev): a
  // green run that skipped a job this pull request's files turn on was planned for other files (see `skippedGates`),
  // so the run before it speaks. The files are read only for a green run that skipped something, once per run of the train.
  const plans = new Map();
  const planned = (p) => async (jobs, run) => {
    const skipped = ciState(jobs) === "success" ? skippedGates(jobs) : [];
    if (!skipped.length) return true;
    const key = p?.number ?? null;
    if (!plans.has(key)) {
      const files = p ? await gh.pullFiles(p.number) : null;
      plans.set(key, files?.some((f) => PLAN_SOURCES.includes(f)) ? "own" : await ciPlan(files));
    }
    const plan = plans.get(key);
    if (plan === "own") return true;
    // dev's own push whose tree a green run already tested runs only Tauri Backend (ci-changes.mjs's testedAs), and its
    // CI Success passes that plan for a push to dev alone: such a run is dev's green CI. Only that push: a pull request's
    // run on the same commit (a branch at dev's tip into an epic, a fork's) skipped those jobs for its own files.
    if (!p && base === "dev" && run?.event === "push" && run?.head_branch === "dev") {
      if (!plans.has("tested")) plans.set("tested", await ciPlan(null, { tested: true }));
      const tested = plans.get("tested");
      if (tested && skipped.every((gate) => !tested[gate])) return true;
    }
    // No plan to read (a checkout without ci-changes.mjs): every gate counts as on.
    const missing = skipped.filter((gate) => !plan || plan[gate]);
    if (!missing.length) return true;
    say(`${p ? `#${p.number}` : `\`${base}\``}: a green CI run skipped what ${p ? "its files turn" : "a push turns"} on (${missing.join(", ")}), so it was planned for other files and does not count.`);
    if (p) p.misplanned = true;
    return false;
  };
  // And a green run of a pull request event counts only if it is this pull request's own (a batch's too): its ci.yml
  // and tests come from the merge with the base it ran for, so a second pull request from the same head into another
  // base (an epic whose ci.yml or tests a writer changed), or this one before its base was changed, ran other checks
  // under the same names, and nothing in its jobs can tell. Its branch must be this pull request's, the run newer than
  // the last change of base, and no other pull request from that branch that is (or ever was) into another base may
  // have been open when the run was made (closed ones too: their runs stay). Their base and head as they are now do
  // not tell: a pull request moved to this base, or closed at another head, keeps the run it made on another base's
  // ci.yml. A run of another event runs the commit's own ci.yml. A red run is not asked.
  const sharing = new Map();
  const siblings = async (p) => {
    if (!sharing.has(p.number)) {
      const pulls = await gh.headPulls(p.branch);
      const others = pulls.filter((o) => o.number !== p.number);
      // Events that fill every page may hide a base change past them: such a pull request counts as moved.
      for (const o of others) {
        if (o.base !== base) continue;
        const events = await gh.events(o.number);
        o.moved = !!events.truncated || events.some((e) => BASE_CHANGES.has(e.event));
      }
      // Nor do pull requests past the ones read tell: one of them may be into another base.
      sharing.set(p.number, Object.assign(others.filter((o) => o.base !== base || o.moved), { truncated: !!pulls.truncated }));
    }
    return sharing.get(p.number);
  };
  /**
   * Why the train may not push to a pull request's branch, or cancel the runs on its head, for another open pull
   * request it heads, or null: `why` names the other ones (`with`, their numbers), or a list of the branch's pull
   * requests that is cut or that GitHub did not give (`with` empty).
   */
  const sharedHead = async (p) => {
    let others;
    try {
      others = await siblings(p);
    } catch (e) {
      if (e instanceof BudgetLow) throw e;
      return { with: [], why: `the train could not read which pull requests its branch \`${p.branch}\` heads (${e.message})` };
    }
    if (others.truncated) return { with: [], why: `its branch \`${p.branch}\` heads more pull requests than the train reads` };
    const open = others.filter((o) => o.open !== false);
    return open.length ? { with: open.map((o) => o.number), why: `its branch \`${p.branch}\` is also the head of ${open.map((o) => `#${o.number} into \`${o.base}\``).join(", ")}` } : null;
  };
  // Open when the run was made, or not known to be closed well before: a time that does not read counts as open.
  const openAt = (o, made) => !(Date.parse(o.createdAt) > made) && (o.open !== false || !(Date.parse(o.closedAt) + CLOSED_GRACE_MS < made));
  const own = async (p, jobs, run) => {
    if (!p || !prRun(run) || ciState(jobs) !== "success") return true;
    let why = null;
    if (run.head_branch !== p.branch) why = `it ran for \`${run.head_branch}\``;
    else {
      p.events ??= await gh.events(p.number);
      if (p.events.truncated) {
        say(`#${p.number}: it has more events than the train reads, so a base change may be missing; its green CI run on ${p.sha.slice(0, 12)} does not count.`);
        return false;
      }
      const moved = p.events.filter((e) => BASE_CHANGES.has(e.event)).map((e) => Date.parse(e.created_at));
      if (moved.length && !(Date.parse(run.created_at) > Math.max(...moved))) {
        why = "it ran before the base was changed";
        p.retargeted = true;
      } else {
        const made = Date.parse(run.created_at);
        const others = await siblings(p);
        p.shared = others.filter((o) => openAt(o, made));
        p.crowded = others.truncated;
        if (p.crowded) why = `its branch has more pull requests than the train reads, so one into another base may have run it`;
        else if (p.shared.length) why = `${p.shared.map((o) => `#${o.number}`).join(", ")} from the same head into another base ran it too`;
      }
    }
    if (why) say(`#${p.number}: a green CI run on ${p.sha.slice(0, 12)} is not its own (${why}), so it does not count.`);
    return !why;
  };
  const counts = (p) => {
    const plan = planned(p);
    return async (jobs, run) => (await own(p, jobs, run)) && plan(jobs, run);
  };

  const open = await gh.pulls(base);
  const batches = open.filter((p) => isBatch(p, base, login)).sort((a, b) => a.number - b.number);
  const queued = open.filter((p) => !isBatch(p, base, login) && (inLine(p.labels) || also.includes(p.number)));
  const comments = new Map();
  await inTurns(queued, READS_AT_ONCE, async (p) => {
    const events = (p.events = await gh.events(p.number));
    p.queuedAt = queuedAt(events, p.createdAt, p.labels);
    p.priority = p.labels.includes(LABEL.priority);
    const jobs = await gh.ciJobs(p.sha, counts(p), p.author);
    p.ci = ciState(jobs);
    p.cancelled = !!jobs.cancelled;
    // The fast tier on the same head: read only when CI Success alone does not decide.
    const drafts = p.ci !== "success" && p.ci !== "failure" ? await gh.draftJobs(p.sha, p.author) : null;
    if (drafts) p.fast = draftState(drafts);
    // It could board from when it was queued, or from when the gate it boards on turned green, whichever is later.
    const greenAt = p.ci === "success" ? gateDoneAt(jobs, "CI Success") : p.fast === "success" ? gateDoneAt(drafts, DRAFT_GATE) : null;
    p.boardableAt = greenAt && Date.parse(greenAt) > Date.parse(p.queuedAt) ? greenAt : p.queuedAt;
    // When its CI Success turned red: a hold for the base's own red counts from the later of the two (`HOLD_HELP`).
    p.redAt = p.ci === "failure" ? gateDoneAt(jobs, "CI Success") : null;
    p.failed = p.ci === "failure" ? failedJobs(jobs) : [];
    const said = await gh.comments(p.number);
    comments.set(p.number, [...said, ...(await gh.reviews(p.number))]);
    p.sticky = said.find((c) => isPosition(c, login));
    // GitHub lists both oldest first, and anyone may comment: past what the train reads, its own position comment (the
    // reviewed head) or the latest `queue` may be missing. That is a doubt, not "none yet": it waits, and gets no new comment.
    if (events.truncated) p.unread = "events";
    else if (!p.sticky && said.truncated) p.unread = "comments";
  });
  // An account that may edit any comment can rewrite the train's own: its marks count only while the train wrote it
  // last. GitHub names a comment's last editor over GraphQL only, so one read asks it for every position comment.
  const writers = await gh.lastEditors(queued.map((p) => p.sticky?.node_id).filter(Boolean));
  await inTurns(queued, READS_AT_ONCE, async (p) => {
    const events = p.events;
    // Edited by another login: it speaks for nobody, and the pull request counts as queued again (as below).
    if (p.sticky && writers.get(p.sticky.node_id) !== login) {
      say(`#${p.number}: its position comment was last edited by ${writers.get(p.sticky.node_id) ?? "someone else"}, so its marks do not count.`);
      [p.stale, p.sticky] = [p.sticky, undefined];
    }
    // Written before the latest `queue` (taken off and added again): it speaks for an earlier head, and the label
    // added since vouches for the one it was added on. It is rewritten (or deleted) like any position comment.
    const relabeled = vouchedAt(events, p.labels, null);
    if (p.sticky && relabeled && Date.parse(p.sticky.updated_at ?? p.sticky.created_at) < Date.parse(relabeled)) [p.stale, p.sticky] = [p.sticky, undefined];
    p.alone = aloneMark(p.sticky);
    p.mergeRefused = mergeRefusedMark(p.sticky, p.sha);
    // A fix with `queue:priority` (a flake, a blocker) does not wait for a review to end, but changes needed holds it too.
    // On the train's own rebase, a verdict on the head the reviewer read (the queued one) counts as well.
    p.review = reviewHold(comments.get(p.number), reviewedHeads(p), now, p.priority);
    // No position comment records the queued head yet: tell it by time, when the branch became this head against the
    // label. A force push the pull request logged counts too, whatever head it left (one put back reads as old).
    if (!p.sticky && inLine(p.labels)) {
      p.labeledAt = vouchedAt(events, p.labels, null);
      p.pushedAt = await gh.headPushedAt(p.sha, p.branch);
      const forced = events.filter((e) => e.event === "head_ref_force_pushed").map((e) => e.created_at).sort().at(-1);
      if (p.pushedAt && forced && Date.parse(forced) > Date.parse(p.pushedAt)) p.pushedAt = forced;
    }
  });
  // Queued again after the train dropped it, as its comment says: the drop label no longer holds, and left on it would
  // read as still dropped next to its place in line. The train's own, so it takes it off (a drop adds it back).
  for (const p of queued) {
    if (!inLine(p.labels)) continue;
    const dropLabels = [LABEL.conflict, LABEL.failed, LABEL.handMerge];
    for (const l of dropLabels) if (p.labels.includes(l)) await w.removeLabel(p.number, l);
    p.labels = p.labels.filter((l) => !dropLabels.includes(l));
  }
  const byNumber = new Map(queued.map((p) => [p.number, p]));
  const line = () => order(queued.filter((p) => !gone.has(p.number)));
  say(`${base}: ${queued.length} in line, ${batches.length} batch(es) open.`);
  // A person who takes `queue` (and `queue:priority`) off one waiting in line takes it out of what the train reads, so
  // nothing rewrote its position comment: it said for good that it was in line and kept its place. The repository's
  // newest events (one page) name the ones a label that puts one in line just came off. Of those still open into this
  // base, out of the line and aboard no open batch (closing that batch deletes their comments, `retire`), the train's
  // position comment goes; queued again, it gets a new one. Only those are read, never every open pull request: a run
  // costs one request more, plus one per pull request a person took out. One the train took off itself went with its
  // comment (`leave`).
  const aboardBatch = new Set(batches.flatMap((b) => readState(b.body).prs.map((s) => s.number)));
  const outOfLine = new Set(open.filter((p) => !isBatch(p, base, login) && !queued.includes(p) && !aboardBatch.has(p.number)).map((p) => p.number));
  let takenOut = [];
  try {
    takenOut = (await gh.recentEvents()).filter((e) => e.event === "unlabeled" && inLine([e.label]) && e.actor !== login && outOfLine.has(e.number)).map((e) => e.number);
  } catch (e) {
    if (e instanceof BudgetLow) throw e;
    say(`::warning::Could not read which pull requests were taken out of the line: ${e.message}`);
  }
  for (const n of new Set(takenOut)) {
    const sticky = (await gh.comments(n)).find((c) => isPosition(c, login));
    if (!sticky) continue;
    say(`LEFT #${n}: it was taken out of the line while it waited, so its position comment goes`);
    await w.deleteComment(sticky.id);
  }
  /**
   * A pull request read again right before it lands, at the head `sha` the run read: its labels, draft and head, and a
   * review that started on that head since (its comments and GitHub reviews, read again too). `out`: closed, pushed
   * to, moved to another base, or out of the line. GitHub merges into the base it has when asked (the merge's `sha`
   * guards only the head), and the run read its events, where a move shows (`baseChangedAfterQueue`), before it: moved
   * since, it lands no more here.
   * `heads`: the heads a `Review:` comment may name for it (`reviewedHeads`), `sha` alone by default.
   */
  const readAgain = async (n, sha, heads = sha) => {
    const read = await gh.pull(n);
    if (read.open && read.sha === sha && !onHold(read)) read.review = reviewHold([...(await gh.comments(n)), ...(await gh.reviews(n))], heads, now, read.labels.includes(LABEL.priority));
    read.out = !read.open || read.sha !== sha || read.base !== base || !(inLine(read.labels) || also.includes(n));
    return read;
  };

  const leave = async (p, label, text) => {
    gone.add(p.number);
    // `queue:priority` comes off with `queue`: a comment that says to add `queue` again says so, or the fix for a red
    // base comes back without it and waits behind the batch held for that red.
    if (text && p.labels.includes(LABEL.priority) && /`queue` again/i.test(text)) text += PRIORITY_TOO;
    if (label) await w.addLabel(p.number, label);
    for (const l of Object.values(LABEL)) if (l !== label && p.labels.includes(l)) await w.removeLabel(p.number, l);
    if (p.sticky ?? p.stale) await w.deleteComment((p.sticky ?? p.stale).id);
    if (text) await w.comment(p.number, text);
  };
  /** Posts or edits a pull request's position comment, and keeps the copy read at the start of the run current. */
  const setSticky = async (p, text) => {
    if (!inLine(p.labels)) return; // --also: pretended, never commented on
    if (!p.sticky && p.stale) {
      await w.editComment(p.stale.id, text);
      p.sticky = { ...p.stale, body: text };
    } else if (!p.sticky) p.sticky = { id: (await w.comment(p.number, text))?.id, body: text };
    else if (p.sticky.body !== text) {
      await w.editComment(p.sticky.id, text);
      p.sticky = { ...p.sticky, body: text };
    }
  };
  // Closed first: a run that stops before the labels are off leaves a closed pull request, never an open one out of line.
  const landed = async (p, batch) => {
    done.merged.push(p.number);
    await w.closePull(p.number);
    await leave(p, null, `Merged via #${batch}.`);
  };
  const retire = async (batch, text) => {
    await w.comment(batch.number, text);
    await w.closePull(batch.number);
    if (batch.branch.startsWith("batch/")) {
      // Closing it cancels nothing: its CI ran on to the end (about an hour of runners, minutes of them on macOS) beside
      // the next batch's, for commits nobody lands, and a job that started after the close went red on its gone merge
      // ref. In the week to 2026-12-12, 2,238 runner-minutes ran after 119 batches closed this way.
      if (mayCancel) await cancelRuns(batch, { ci: `batch #${batch.number}'s CI`, cancelled: `batch #${batch.number}: its CI run` }, "it closed without landing");
      await w.deleteBranch(batch.branch);
    }
    done.closed.push(batch.number);
    // Its pull requests no longer in line (`queue` taken off by a person, closed) are not read again: the place it gave
    // them ("in batch #N, waiting for its CI") would stay for good. The ones in line get a new place in this run.
    for (const s of readState(batch.body).prs) {
      if (byNumber.has(s.number)) continue;
      const sticky = (await gh.comments(s.number)).find((c) => isPosition(c, login));
      if (sticky) await w.deleteComment(sticky.id);
    }
  };

  /** Logs whether GitHub shows a commit it just made as verified, with a warning when it does not: a regression shows in the log. */
  const verifiedLine = (number, sha, c) =>
    say(
      c.verified
        ? `VERIFIED #${number}: GitHub signed ${sha.slice(0, 12)} (verified=true)`
        : `::warning::#${number} landed as ${sha.slice(0, 12)}, which is not verified (verified=false, reason: ${c.reason ?? "unknown"}).`,
    );
  /** The same for a commit not read yet. A read that fails is only a warning: the pull request has landed. */
  const sayVerified = async (number, sha) => {
    let c;
    try {
      c = await gh.commit(sha);
    } catch (e) {
      if (e instanceof BudgetLow) throw e;
      say(`::warning::Could not read whether #${number}'s commit ${sha.slice(0, 12)} is verified: ${e.message}`);
      return;
    }
    verifiedLine(number, sha, c);
  };

  /**
   * Cancels a pull request's own full CI runs still going on its head once it is aboard: the batch's CI is its gate now,
   * and the runners go to the batch. Also while it waits in line with a head behind the base (see `cancelBehind`). A
   * token that may not cancel runs is said once, and nothing is tried after it. Only runs from its own branch are
   * cancelled (another branch at the same commit runs for its own pull requests). Nothing tells which pull request
   * from that branch a run is for (its `pull_requests` lists every one), so on a branch another open pull request
   * heads, or whose list is cut or unread, nothing is cancelled: that one's run would be cancelled too.
   */
  let mayCancel = true;
  /**
   * Cancels pull request `p`'s CI runs still going on its head. The log names them by `ci` ("#11's own CI") when that
   * fails, and by `cancelled` ("#11: its own CI run") with the run ids and `why` when it does.
   */
  const cancelRuns = async (p, { ci, cancelled }, why) => {
    try {
      const r = await w.cancelCi(p.sha, p.branch, p.author);
      if (r.denied) {
        mayCancel = false;
        say(`Not cancelling the boarded pull requests' own CI: this token may not cancel workflow runs (${r.denied}); it needs "Actions: write".`);
      } else if (r.cancelled.length) say(`CANCEL ${cancelled} ${r.cancelled.join(" ")} (${why})`);
    } catch (e) {
      if (e instanceof BudgetLow) throw e;
      say(`::warning::Could not cancel ${ci}: ${e.message}`);
    }
  };
  const cancelOwnCi = async (p, why = "the batch's CI is its gate") => {
    if (!mayCancel || p.ci === "success") return;
    const shared = await sharedHead(p);
    if (shared) {
      say(`Not cancelling #${p.number}'s own CI: ${shared.why}, and a run on its head may be that one's.`);
      return;
    }
    await cancelRuns(p, { ci: `#${p.number}'s own CI`, cancelled: `#${p.number}: its own CI run` }, why);
  };
  /**
   * A pull request waiting in line lands on its own CI only alone, at a head that holds the base's tip (`goAlone`).
   * Behind the tip, it lands on a batch's CI or on the run of the train's rebase, so the full run that leaving draft
   * started only takes runners from the batch until it boards (2026-10-14: 58 such runs in 7 hours, none landed). It
   * is cancelled while it waits, if its fast tier is green on that head: it boards on that alone. Without one, the
   * full run is what lets it board, and it goes on.
   */
  let tipNow;
  const cancelBehind = async (p) => {
    // A held one does not board soon: its own full run is the green it needs when the hold comes off.
    if (!mayCancel || p.draft || isHeld(p) || p.ci !== "pending" || p.fast !== "success") return;
    try {
      tipNow ??= await gh.branchSha(base);
      if ((await gh.behindBy(tipNow, p.sha)) === 0) return;
    } catch (e) {
      if (e instanceof BudgetLow) throw e;
      say(`::warning::Could not tell whether #${p.number} is behind \`${base}\`: ${e.message}`);
      return;
    }
    await cancelOwnCi(p, `its head is behind \`${base}\`: it lands on a batch's CI or on a rebase's`);
  };

  /**
   * Those in line that merge cleanly onto the base but conflict with one aboard a batch ahead of them (`git.build`'s
   * "ahead"), by number: { batch, with }. They wait for the next batch, and their position comments say on whom.
   */
  const behind = new Map();
  /**
   * Builds a batch from `prs` on the base's tip and opens its pull request; `next` waits behind it. `extra.waits` (a
   * rebuild's or a split's, from the batch before) is kept for those still behind one aboard.
   */
  const board = async (prs, next = [], { waits: before = [], ...extra } = {}) => {
    if (!prs.length) return null;
    const built = await git.build(base, prs);
    const waits = before
      .map((x) => ({ number: x.number, with: x.with.filter((n) => built.applied.includes(n)) }))
      .filter((x) => !built.applied.includes(x.number) && x.with.length);
    for (const { number, reason, with: ahead } of built.dropped) {
      if (reason === "ahead") {
        // It merges cleanly onto the base by itself: only the ones aboard ahead of it conflict with it. Told to merge
        // the base, which does not hold them yet, its author changed nothing, and it had lost its place for it: it
        // stays in line and boards with the next batch, after them (then a conflict with the base is one as usual).
        say(`WAIT #${number}: it conflicts only with ${ahead.map((n) => `#${n}`).join(" ")} ahead of it, so it keeps its place and boards the next batch`);
        waits.push({ number, with: ahead });
        continue;
      }
      say(`DROP #${number} (${reason})`);
      // Pushed to after its CI was read: not built now, and on the next run its new head no longer matches the head in
      // its position comment, so it leaves the line until it is reviewed and queued again.
      if (reason === "moved") continue;
      done.dropped.push(number);
      await leave(byNumber.get(number), ...leaving(base, reason));
    }
    const aboard = prs.filter((p) => built.applied.includes(p.number));
    if (!aboard.length) return board(next);
    const branch = `batch/${base}-${stamp}`;
    try {
      await (dry ? say(`(dry run) would push ${built.sha.slice(0, 12)} to ${branch}`) : git.push(branch, built.sha));
    } catch (e) {
      // The queue app's token may not push commits that change a workflow (it has no `workflows` permission): the pull
      // requests aboard that change one leave the line, saying so, and the rest board without them. Else every run
      // failed here, and the whole line waited behind them.
      if (!WORKFLOW_PUSH_REFUSED.test(`${e?.message ?? e}`)) throw e;
      // GitHub lists no files for a pull request of 3000 or more: those leave only when none aboard lists a workflow,
      // naming the one GitHub refused (a push still refused without the others says one of them changes it). With
      // several of them the train cannot tell which one, and each one's comment says so.
      const changing = [];
      const unlisted = [];
      for (const p of aboard) {
        const files = await gh.pullFiles(p.number);
        if (!files) unlisted.push(p);
        const workflows = (files ?? []).filter(isWorkflow);
        if (workflows.length) changing.push([p, LABEL.handMerge, workflowText(base, workflows)]);
      }
      if (!changing.length) {
        const named = `${e?.message ?? e}`.match(/workflow `([^`]+)`/)?.[1];
        const turns = [...unlisted].sort((a, b) => a.number - b.number);
        for (const p of unlisted)
          changing.push(unlisted.length > 1 ? [p, LABEL.failed, unlistedText(named, unlisted.filter((o) => o !== p), turns[turns.indexOf(p) - 1])] : [p, LABEL.handMerge, workflowText(base, [named ?? "a workflow"])]);
      }
      if (!changing.length) throw e;
      for (const [p, label, text] of changing) {
        say(`DROP #${p.number} (changes a workflow, which this token may not push)`);
        done.dropped.push(p.number);
        await leave(p, label, text);
      }
      // From the ones aboard: those the build dropped have left the line already, and building them again drops them twice.
      return board(aboard.filter((p) => !changing.some(([c]) => c === p)), next, { ...extra, waits });
    }
    const title = `train: ${aboard.length} into ${base} (${aboard.map((p) => `#${p.number}`).join(" ")})`;
    const pr = await w.createPull({ base, head: branch, title, body: batchBody(base, built.baseSha, built.sha, aboard, next, { ...extra, ...(waits.length ? { waits } : {}) }, built.commits) });
    say(`OPEN #${pr.number} ${title}`);
    done.opened.push(pr.number);
    for (const p of aboard) await cancelOwnCi(p);
    for (const x of waits) behind.set(x.number, { batch: pr.number, with: x.with });
    return { number: pr.number, branch, sha: built.sha, members: aboard };
  };

  // A run that stopped after landing a batch (a crash, the API budget) left its originals open: close them now. Anyone
  // who may edit a pull request can rewrite a merged batch's body (and so put it among the last updated): its mark
  // counts only while the train wrote it last. Asked only of one that names a pull request still open at its head.
  const named = (b) => readState(b.body).prs.some((s) => byNumber.get(s.number)?.sha === s.sha && !gone.has(s.number));
  const stopped = (await gh.mergedPulls(base)).filter((p) => isBatch(p, base, login) && named(p));
  const bodyWriters = stopped.length ? await gh.lastEditors(stopped.map((b) => b.nodeId).filter(Boolean)) : new Map();
  for (const b of stopped) {
    if (bodyWriters.get(b.nodeId) !== login) {
      say(`#${b.number}: its body was last edited by ${bodyWriters.get(b.nodeId) ?? "someone else"}, so the pull requests its mark names are not closed as merged.`);
      continue;
    }
    for (const s of readState(b.body).prs) {
      const p = byNumber.get(s.number);
      if (p && p.sha === s.sha && !gone.has(p.number)) await landed(p, b.number);
    }
  }

  for (const p of queued.filter((p) => !gone.has(p.number))) {
    if (mergeCommitOnly(p)) {
      say(`DROP #${p.number} (merges with a merge commit)`);
      done.dropped.push(p.number);
      await leave(p, null, `Merge train: \`${p.branch}\` merges into \`${base}\` with a merge commit, never squashed into a batch, so it left the line; it lands by hand with a merge commit when it is ready.`);
    } else if (queuedHead(p.sticky) && queuedHead(p.sticky) !== p.sha && p.alone?.sha !== p.sha && p.alone?.from !== p.sha) {
      // `queue` vouches for the head that was reviewed (or the train's own rebase of it, `from` the one before a push
      // that did not happen): a later push needs a new review.
      say(`DROP #${p.number} (new head since it was queued)`);
      done.dropped.push(p.number);
      await leave(p, null, newCommitsText(`${queuedHead(p.sticky).slice(0, 12)} → ${p.sha.slice(0, 12)}`));
    } else if (!p.sticky && p.labeledAt && p.pushedAt && Date.parse(p.pushedAt) > Date.parse(p.labeledAt)) {
      // A push in the window between the label and the train's first read: `queue` vouched for an earlier head.
      say(`DROP #${p.number} (head pushed after it was queued)`);
      done.dropped.push(p.number);
      await leave(p, null, newCommitsText(`${p.sha.slice(0, 12)} was pushed after \`queue\` was added`));
    } else if (baseChangedAfterQueue(p)) {
      // `queue` vouches for the head against the base it had then: on another base the same head lands another diff
      // (what the old base held and this one lacks), so it needs a new review too. GitHub's own retarget counts as well.
      say(`DROP #${p.number} (base changed since it was queued)`);
      done.dropped.push(p.number);
      await leave(p, null, `Merge train: the base of this pull request changed after it was queued, so it left the line: its Files changed against \`${base}\` are not the ones reviewed. Add \`queue\` again once they are reviewed and green.`);
    }
  }

  // Whether a queued pull request that cannot board conflicts with its base (`waiting` says so first). Asked only of one
  // that waits for a reason the conflict comes before, so a green one costs no request; GitHub answers `unknown` while
  // it still works the mergeability out, so that is asked once more, a moment later.
  await inTurns(queued.filter((p) => !gone.has(p.number) && !isHeld(p) && !p.draft && waiting(p)), READS_AT_ONCE, async (p) => {
    let state = (await gh.pull(p.number)).mergeState;
    if (state === "unknown") {
      await pause(2000);
      state = (await gh.pull(p.number)).mergeState;
    }
    p.conflict = state === "dirty";
  });

  let inFlight = null;
  /** CI Success on the base itself while a red batch or lone pull request waits for it: every position comment says so. */
  let held = null;
  /** The base's commit, once a hold for its red has lasted HOLD_HELP (from the later of the two reds): comments say what to do. */
  let stuck = null;
  const holdSince = (sha, ...reds) => {
    const at = reds.filter(Boolean).map(Date.parse).filter(Number.isFinite);
    if (held === "red" && at.length && now - Math.max(...at) >= HOLD_HELP) stuck = sha;
  };
  for (const extra of batches.slice(1)) await retire(extra, "Merge train: one batch at a time per base; this one closes and its pull requests go back to the line.");
  const batch = batches[0];
  if (batch) {
    const state = readState(batch.body);
    const waits = waitsOf(state);
    for (const x of waits) behind.set(x.number, { batch: batch.number, with: x.with });
    const members = state.prs.map((s) => (gone.has(s.number) ? undefined : byNumber.get(s.number)));
    const next = state.next.map((n) => byNumber.get(n)).filter((p) => p && !gone.has(p.number) && !waiting(p));
    const jobs = await gh.ciJobs(batch.sha, counts(batch), batch.author);
    const ci = ciState(jobs);
    const tip = await gh.branchSha(base);
    const baseJobs = ci === "failure" ? await gh.ciJobs(state.baseSha, planned(null)) : null;
    const baseCi = baseJobs ? ciState(baseJobs) : null;
    const stay = { number: batch.number, members };
    const names = (list) => list.map((s) => `#${s.number}`).join(" ");
    /** Why the landing stops at the ones that changed or left the line, naming those that were put on hold. */
    const changedText = (list, read = (s) => byNumber.get(s.number)) => {
      const holds = list.filter((s) => onHold(read(s)));
      const reviews = list.filter((s) => !onHold(read(s)) && read(s)?.review);
      const running = reviews.filter((s) => read(s).review.until !== null);
      const asked = reviews.filter((s) => read(s).review.until === null);
      const why = [
        holds.length && `${names(holds)} ${holds.length > 1 ? "are" : "is"} on hold, \`${HOLD}\``,
        running.length && `${names(running)} ${running.length > 1 ? "have" : "has"} a review running`,
        asked.length && `a reviewer asked for changes on ${names(asked)}`,
      ].filter(Boolean);
      return `${names(list)} changed or left the line${why.length ? ` (${why.join("; ")})` : ""}`;
    };
    say(`BATCH #${batch.number} [${names(state.prs)}] CI ${ci}`);

    // dev: a green batch lands one pull request at a time, each by GitHub's squash merge (a commit GitHub signs),
    // checked against the batch's own commit of it. That needs those commits in the mark: a batch without them is not
    // one this train built (the body is editable), so it closes and never lands.
    const bySquash = base === "dev" && batch.sha === state.head && state.prs.every((s) => typeof s.commit === "string") && state.prs.at(-1)?.commit === state.head;
    // A landing that stopped half way (a crash, the API budget) left the first pull requests merged and this batch
    // open. GitHub's state says how far it got: the ones no longer open that were merged at the head the batch holds.
    let before = 0;
    if (bySquash) {
      for (const s of state.prs) {
        if (byNumber.has(s.number)) break;
        const was = await gh.pull(s.number);
        if (!was.merged || was.sha !== s.sha) break;
        before++;
        // That run may have stopped before the labels and the position comment went.
        for (const l of Object.values(LABEL)) if (was.labels.includes(l)) await w.removeLabel(s.number, l);
        const sticky = (await gh.comments(s.number)).find((c) => isPosition(c, login));
        if (sticky) await w.deleteComment(sticky.id);
      }
    }
    // Among the ones still to land: which changed or left the line, and the first of them. Nothing lands from it on.
    // One turned into a draft counts where each is merged by itself: GitHub merges no draft. One put on hold counts
    // everywhere: the hold says it must not land (the labels are read again at the start of every run and right before
    // each lands, and a batch never lands in the run that built it).
    const changed = state.prs.filter((s, i) => i >= before && (!members[i] || members[i].sha !== s.sha || isHeld(members[i]) || (bySquash && members[i].draft)));
    const stop = changed.length ? state.prs.indexOf(changed[0]) : state.prs.length;
    /**
     * The same check on a fresh read, right before it lands: a hold put on (or `queue` taken off) while this run reads
     * the line and lands the ones ahead of it counts too. Returns that read when it changed or left the line, else null.
     * Out of the line, it is out of this run too, as in `landAlone`: the rest of the line goes on without it.
     */
    const leftSince = async (s) => {
      const read = await readAgain(s.number, s.sha);
      if (read.out) gone.add(s.number);
      return read.out || isHeld(read) || (bySquash && read.draft) ? read : null;
    };

    /**
     * The batch's commit of each pull request, as GitHub lists them: { sha, tree, title, message }; null when GitHub
     * does not list exactly the mark's commits, in its order (one pushed on top of or in place of the train's).
     */
    const readTested = async () => {
      const commits = await gh.pullCommits(batch.number);
      if (commits.length !== state.prs.length || commits.some((c, i) => c.sha !== state.prs[i].commit)) return null;
      const listed = new Map(commits.map((c) => [c.sha, c]));
      const tested = state.prs.map((s) => listed.get(s.commit));
      if (tested.some((c, i) => !c || !c.commit.message.split("\n")[0].endsWith(` (#${state.prs[i].number})`))) return null;
      return tested.map((c) => {
        const [title, ...rest] = c.commit.message.split("\n");
        return { sha: c.sha, tree: c.commit.tree.sha, title, message: rest.join("\n").trim() };
      });
    };

    /** The whole batch at once: on dev the rebase merge of the batch (GitHub signs none of its commits), on an epic a fast-forward. */
    const landWhole = async () => {
      const reads = new Map();
      for (const s of state.prs) {
        const read = await leftSince(s);
        if (read) reads.set(s.number, read);
      }
      if (reads.size) {
        const left = state.prs.filter((s) => reads.has(s.number));
        await retire(batch, `Merge train: ${changedText(left, (s) => reads.get(s.number))}, so this batch closes; the rest go back to the line.`);
        return null;
      }
      // dev: the rebase merge, which its strict ruleset refuses unless the batch is up to date and green. An epic has
      // no ruleset, so it lands by a fast-forward push of the tested commits: the push fails if the epic moved since.
      const r =
        base === "dev" ? await w.merge(batch.number, batch.sha) : dry ? (say(`(dry run) would fast-forward ${base} to ${batch.sha.slice(0, 12)}`), { ok: true }) : await git.land(base, batch.sha);
      if (!r.ok) {
        say(`::warning::Could not land #${batch.number}: ${r.message}`);
        return stay;
      }
      say(`MERGED #${batch.number}`);
      await w.deleteBranch(batch.branch);
      for (const p of members) await landed(p, batch.number);
      return board(next);
    };

    /**
     * Lands the batch's pull requests from `from` up to `stop` on dev, in order, each by GitHub's squash merge at the
     * head the batch holds, with the title and message of the batch's commit of it. After each one, dev's new commit
     * must hold exactly the files of that batch commit (the same tree): what CI tested is what landed. The caller has
     * checked where dev is: on the batch's base before the first, on the tree of the last landed one when going on.
     */
    const landEach = async (tested, from) => {
      let at = from;
      let why = null;
      let wrong = false;
      for (; at < stop; at++) {
        const s = state.prs[at];
        const left = await leftSince(s);
        if (left) {
          why = changedText([s], () => left);
          break;
        }
        let r = await w.squash(s.number, s.sha, tested[at].title, tested[at].message);
        if (!r.ok && r.status !== 409 && at === from) {
          // The first one refused: read it again (which also has GitHub work its mergeability out). Turned into a draft,
          // closed or pushed to since the run read it, it left the line: nothing lands, nor by the rebase merge below.
          const read = await leftSince(s);
          if (read) {
            why = changedText([s], () => read);
            break;
          }
        }
        // Right after dev moved, GitHub may refuse the next merge for a moment ("Base branch was modified", "not
        // mergeable" while it works that out). A rule's refusal comes back every time: it is not asked again.
        for (let again = 0; !r.ok && r.status !== 409 && !(at === from && WHOLE_WAY.test(r.message ?? "")) && again < 2; again++) {
          await pause(5000);
          r = await w.squash(s.number, s.sha, tested[at].title, tested[at].message);
        }
        if (!r.ok && WHOLE_WAY.test(r.message ?? "") && at === 0 && stop === state.prs.length) {
          // Nothing landed yet and a rule refuses the first: most likely the queue app may not merge past dev's rule yet
          // (a pull request in a batch is seldom up to date with dev by itself), or squash merges are turned off. The
          // batch as a whole still can. Any other refusal stops the landing below, and nothing lands.
          say(
            `::warning::GitHub refused the squash merge of #${s.number} (${r.message}), so batch #${batch.number} lands by the rebase merge and its commits will not be verified. The queue app must be a bypass actor (pull requests only) of \`${base}\`'s ruleset.`,
          );
          return landWhole();
        }
        if (!r.ok) {
          why = r.status === 409 ? `#${s.number} got new commits since this batch was built` : `GitHub refused to merge #${s.number} (${r.message})`;
          // A 403 ("Resource not accessible by integration") came back at every run for hours (2026-12-10), with
          // nothing changed on the pull request: each run boarded it again, a full batch CI each time. Its position
          // comment keeps the first; refused again at the same head, it leaves the line and the rest lands.
          const p = byNumber.get(s.number);
          if (r.status === 403 && p) {
            if (p.mergeRefused) {
              say(`DROP #${s.number} (GitHub refused to merge it twice at this head: ${r.message})`);
              done.dropped.push(s.number);
              await leave(p, LABEL.failed, mergeRefusedText(base, r.message));
              why += `, a second time at this head, so it left the line`;
            } else p.mergeRefused = { sha: s.sha, message: r.message };
          }
          break;
        }
        say(`MERGED #${s.number} (batch #${batch.number}, squash)`);
        done.merged.push(s.number);
        // GitHub merged it, so it shows as merged: only the labels and the position comment go.
        await leave(members[at], null, null);
        if (!r.sha) continue; // a dry run: nothing landed, nothing to read back
        const c = await gh.commit(r.sha);
        verifiedLine(s.number, r.sha, c);
        if (c.tree !== tested[at].tree) {
          wrong = true;
          why = `GitHub's commit for #${s.number} (${r.sha.slice(0, 12)}, tree ${c.tree.slice(0, 12)}) does not hold the files this batch tested for it (${tested[at].sha.slice(0, 12)}, tree ${tested[at].tree.slice(0, 12)}). The train reverts nothing: check \`${base}\` by hand`;
          say(`::error::Batch #${batch.number}: ${why}.`);
          at++;
          break;
        }
      }
      const inBase = state.prs.slice(0, at);
      const rest = state.prs.slice(at);
      if (!rest.length && !wrong) {
        say(`LANDED batch #${batch.number}: ${names(inBase)} (squash)`);
        await w.comment(batch.number, `Merge train: ${names(inBase)} landed on \`${base}\`, each with GitHub's squash merge, so this batch closes.`);
        await w.closePull(batch.number);
        await w.deleteBranch(batch.branch);
        return board(next);
      }
      why ??= changedText(changed);
      const left = rest.length ? ` ${names(rest)} did not land; the ones still queued go back to the line.` : "";
      await retire(batch, `Merge train: ${inBase.length ? `${names(inBase)} landed on \`${base}\`` : "nothing landed"}, and the landing stopped there: ${why}.${left}`);
      // After a commit that is not what was tested, nothing more boards in this run.
      return wrong ? false : null;
    };

    if (batch.sha !== state.head) {
      await retire(batch, "Merge train: this batch's branch holds a commit the train did not build, so it closes; its pull requests go back to the line.");
    } else if (before) {
      // Go on from where the landing stopped, while dev still holds exactly what the batch tested up to there.
      const inBase = state.prs.slice(0, before);
      const rest = state.prs.slice(before);
      say(`RESUME batch #${batch.number}: ${names(inBase)} landed in an earlier run.`);
      const tested = rest.length ? await readTested() : [];
      if (!rest.length) inFlight = await landEach(tested, before);
      else if (ci === "success" && stop > before && tested && (await gh.commit(tip)).tree === tested[before - 1].tree) inFlight = await landEach(tested, before);
      else {
        const why = changed.length && stop === before ? changedText(changed) : ci !== "success" ? "CI Success is no longer green on it" : `\`${base}\` no longer holds what this batch tested`;
        await retire(batch, `Merge train: ${names(inBase)} landed on \`${base}\`, and the landing cannot go on (${why}), so this batch closes; ${names(rest)} did not land, and the ones still queued go back to the line.`);
      }
    } else if (changed.length && bySquash && ci === "success" && stop > 0 && tip === state.baseSha) {
      // Green, but one changed or left: the ones ahead of it land (in the order CI tested), it and the rest do not.
      const tested = await readTested();
      if (tested) inFlight = await landEach(tested, 0);
      else await retire(batch, `Merge train: ${changedText(changed)}, so this batch closes; the rest go back to the line.`);
    } else if (changed.length) {
      await retire(batch, `Merge train: ${changedText(changed)}, so this batch closes; the rest go back to the line.`);
    } else if (tip !== state.baseSha) {
      // Red on an old tip says nothing about the batch on the new one, and green on an old tip must not land.
      await retire(batch, `Merge train: \`${base}\` moved, so this batch is rebuilt on its new tip.`);
      inFlight = await board(members, next, { retried: state.retried, waits });
    } else if (ci === "failure" && (baseCi === "pending" || (baseCi === "failure" && !members.some((p) => p?.priority)))) {
      // A batch with a `queue:priority` member is not held for the base's red: that member is most likely the base's
      // fix, and held it would wait for good (only one not in the held batch goes past it). It is split, as on a green base.
      held = baseCi === "failure" ? "red" : "still running";
      holdSince(state.baseSha, gateDoneAt(jobs, "CI Success"), gateDoneAt(baseJobs, "CI Success"));
      say(`HOLD #${batch.number}: CI Success on \`${base}\` itself is ${held}; nobody is blamed until it is green.`);
      inFlight = stay;
    } else if (ci === "failure") {
      const { culprit, first, second } = bisect(members);
      if (culprit && !state.retried) {
        // One rerun before blaming a single pull request: a flake should not cost its author a review round.
        await retire(batch, `Merge train: CI Success failed with only #${culprit.number} on \`${base}\`; trying once more before calling it.`);
        inFlight = await board([culprit], [], { retried: true, waits });
      } else {
        await retire(batch, culprit ? `Merge train: CI Success failed twice with only #${culprit.number} on \`${base}\`.` : `Merge train: CI Success failed; trying ${first.map((p) => `#${p.number}`).join(" ")} first.`);
        if (culprit) {
          say(`FAILED #${culprit.number}`);
          done.failed.push(culprit.number);
          await leave(culprit, LABEL.failed, `Merge train: CI Success failed twice in a batch with only this pull request on \`${base}\` (last: #${batch.number}${failedText(failedJobs(jobs))}). Fix it, get it reviewed again, and add \`queue\` again.`);
        } else {
          inFlight = await board(first, second, { waits });
        }
      }
    } else if (ci === "success") {
      // The base's tip is the batch's base here (checked above): the first merge starts from what CI tested on. An epic
      // lands the whole batch and closes every pull request its mark names, so it too needs GitHub to list exactly the
      // mark's commits: one written into the editable body, which the batch does not hold, must not close as merged.
      const marked = state.prs.every((s) => typeof s.commit === "string") && state.prs.at(-1)?.commit === state.head;
      const tested = bySquash || (base !== "dev" && marked) ? await readTested() : null;
      if (!tested) {
        const why = marked ? "GitHub does not list exactly the commits its mark names" : "its mark does not name the commits the train built for it";
        await retire(batch, `Merge train: this batch's branch does not hold just the commits the train built (${why}), so it closes; its pull requests go back to the line.`);
      } else inFlight = bySquash ? await landEach(tested, 0) : await landWhole();
    } else if (ci === "none" && now - Date.parse(batch.createdAt) > CI_START_TIMEOUT) {
      await retire(batch, "Merge train: CI never started on this batch, so it is rebuilt.");
      inFlight = await board(members, next, { retried: state.retried, waits });
    } else {
      if (ci === "none") say(`::warning::CI has not started on batch #${batch.number} yet.`);
      inFlight = stay;
    }
  }
  // One pull request alone, with no batch. Each step returns what is in flight now, `null` when the pull request landed
  // or left the line (so the next one may go), or `false` when nothing more boards in this run.

  /**
   * Merges a lone pull request at its head. dev: GitHub's squash merge (refused unless up to date and green), so GitHub
   * writes the commit and signs it. An epic: a fast-forward to the pull request's own commits, which stay unsigned.
   * Read again first, as a batch's members are (`leftSince`): a hold, a review, a draft, a push or `queue` taken off
   * while this run read the line counts too, and it does not land (`left`). Held or a draft, it waits in line and keeps
   * its place and its mark, as `flyAlone` leaves a held one; out of the line, the next run reads it again.
   */
  const landAlone = async (p) => {
    const read = await readAgain(p.number, p.sha, reviewedHeads(p));
    if (read.out || isHeld(read) || read.draft) {
      if (read.out) gone.add(p.number);
      else Object.assign(p, { labels: read.labels, review: read.review, draft: read.draft });
      say(`#${p.number} changed or left the line since this run read it, so it does not land alone.`);
      return { ok: false, left: true };
    }
    let r;
    if (base === "dev") {
      const { title, message } = squashMessage(p, await gh.pullCommits(p.number));
      r = await w.squash(p.number, p.sha, title, message);
    } else r = dry ? (say(`(dry run) would fast-forward ${base} to ${p.sha.slice(0, 12)}`), { ok: true }) : await git.landPull(base, p);
    if (r.ok) {
      say(`MERGED #${p.number} alone`);
      done.merged.push(p.number);
      // Merged already (an epic's pull request shows as merged once the epic holds its head): only the labels and the
      // position comment go.
      await leave(p, null, null);
      // Last, so a run that stops here (the API budget) leaves nothing undone.
      if (r.sha) await sayVerified(p.number, r.sha);
    }
    return r;
  };

  /** The ones that could not go ahead of a held one alone in this run: the next priority one gets its turn. */
  const passed = new Set();
  /** Past a hold no batch can go (one per base): one that would go the batch way waits in line instead. */
  const pastBatchWay = (p, why) => {
    passed.add(p.number);
    say(`::warning::#${p.number} cannot go ahead of the held one alone (${why}); it waits in line.`);
    return null;
  };
  /**
   * Past a hold, one whose commits do not rebase (a conflict resolved in a merge of the base) never goes alone, and
   * the batch way that lands it otherwise waits for the hold: left in line, it was tried first on every run and the
   * priority one behind it never went. It leaves the line as a conflict does, saying what lets it go alone.
   */
  const pastConflict = async (p) => {
    passed.add(p.number);
    say(`DROP #${p.number} (its commits do not rebase onto \`${base}\`, so it cannot go ahead of the held one alone)`);
    done.dropped.push(p.number);
    await leave(p, LABEL.conflict, pastConflictText(base));
    return null;
  };

  /**
   * The next pull request, alone: merged at once when its head holds the base's tip and is green, else rebased onto
   * the tip and pushed for CI. `rerun` rebases even when nothing moved (a fresh commit for a second CI run). So does CI
   * "none": nothing runs on a head at the tip whose own run was cancelled (a batch it boarded closed without it), and
   * none would start there. Not for one whose runs cannot count (`refused`): a fresh commit's would not count either.
   */
  const goAlone = async (p, { retried = false, rerun = false, past = null } = {}) => {
    const tip = await gh.branchSha(base);
    if (!rerun && p.ci === "success" && (await gh.behindBy(tip, p.sha)) === 0) {
      const r = await landAlone(p);
      if (r.ok || r.left) return null;
      if (past) return pastBatchWay(p, r.message);
      // Refused while up to date and green (squash merges turned off, a merge GitHub has not worked out yet): a batch
      // lands another way, so it never blocks the line.
      say(`::warning::Could not merge #${p.number} alone: ${r.message}; it goes the batch way.`);
      return (await board([p])) ?? false;
    }
    // Its branch is also the head of another open pull request (into another base): the push of its rebase would move
    // that one's head too, with the base's commits, and the run on that commit would not count for this one (`own`), so
    // both waited for good. The batch way pushes nothing to its branch, and a batch's CI is its own. So does a list of
    // the branch's pull requests that is cut or does not read: one past what the train reads may be open.
    const shared = await sharedHead(p);
    if (shared) {
      if (past) return pastBatchWay(p, shared.why);
      say(`ALONE #${p.number}: ${shared.why}, so the train does not push to it; it goes the batch way.`);
      return board([p], [], retried ? { retried } : {});
    }
    const built = await git.rebase(base, p, { force: rerun || (p.ci === "none" && !refused(p)) });
    if (built.dropped === "conflict" && past) return pastConflict(p);
    if (built.dropped === "conflict") {
      // A rebase replays the branch's own commits and skips its merges, so a conflict the author resolved in a merge of
      // the base comes back, and a change made or taken back in such a merge is lost or comes back. The batch's squash
      // merge takes the head as it is: it decides whether this is a conflict.
      say(`ALONE #${p.number}: its commits do not rebase onto \`${base}\`; it goes the batch way.`);
      return board([p], [], retried ? { retried } : {});
    }
    if (built.dropped) {
      say(`DROP #${p.number} (${built.dropped})`);
      if (built.dropped === "moved") return false; // pushed after its CI was read: the next run reads it again
      done.dropped.push(p.number);
      await leave(p, ...leaving(base, built.dropped));
      return null;
    }
    // The mark goes first: a run that stops before the push leaves the reviewed head with a mark naming a commit it
    // never got, which the next run reads as nothing in flight. A branch already on the train's own rebase keeps it
    // vouched for in `from`: else, stopped before the push, the next run read it as an author's push and dropped it.
    const from = p.sha !== (queuedHead(p.sticky) ?? p.sha) && (p.alone?.sha === p.sha || p.alone?.from === p.sha) ? p.sha : null;
    const prev = p.alone;
    p.alone = { sha: built.sha, baseSha: built.baseSha, at: new Date(now).toISOString(), retried, ...(from ? { from } : {}), ...(past ? { past } : {}) };
    await setSticky(p, positionText(base, p, 0, 0, queuedHead(p.sticky) ?? p.sha, p.alone));
    say(`ALONE #${p.number}: rebased onto ${built.baseSha.slice(0, 12)} as ${built.sha.slice(0, 12)}${retried ? " (second run)" : ""}`);
    if (built.sha !== p.sha) {
      const pushed = dry ? (say(`(dry run) would push ${built.sha.slice(0, 12)} to ${p.branch} (lease ${p.sha.slice(0, 12)})`), { ok: true }) : await git.pushHead(p.branch, built.sha, p.sha);
      if (!pushed.ok && WORKFLOW_PUSH_REFUSED.test(pushed.message)) {
        // As for a batch's push: it leaves the line, saying so. Else every run rebased it and was refused again, and it
        // waited for good under a comment naming a commit GitHub never took. A diff that lists no workflow (commits
        // that change one and change it back, which the rebase replays) or none at all (3000 files or more) names the one
        // GitHub refused.
        const workflows = ((await gh.pullFiles(p.number)) ?? []).filter(isWorkflow);
        if (!workflows.length) workflows.push(pushed.message.match(/workflow `([^`]+)`/)?.[1] ?? "a workflow");
        say(`DROP #${p.number} (changes a workflow, which this token may not push)`);
        done.dropped.push(p.number);
        await leave(p, LABEL.handMerge, workflowText(base, workflows));
        return null;
      }
      if (!pushed.ok && PUSH_REFUSED.test(pushed.message)) {
        // Any other refusal by GitHub (a branch rule, a push the app's token may not do) comes back on every run too:
        // the comment says so with GitHub's message, and the same refusal at the next run takes it out of the line.
        const refused = refusalText(pushed.message);
        if (sameRefusal(prev?.refused, refused)) {
          say(`DROP #${p.number} (GitHub refused the push of its rebase twice: ${refused})`);
          done.dropped.push(p.number);
          await leave(p, LABEL.failed, pushRefusedText(base, refused));
          return null;
        }
        p.alone.refused = refused;
      }
      if (!pushed.ok) say(`::warning::Could not push the rebase of #${p.number}: ${pushed.message}`);
    }
    return { number: p.number, members: [p], alone: true };
  };

  /**
   * A lone pull request the train rebased and waits on: its head is the commit its mark names, or the train's rebase
   * before it (`from`) when the push of that one never happened.
   */
  const flyAlone = async (p, past = null) => {
    const mark = p.alone;
    const stay = { number: p.number, members: [p], alone: true };
    // Turned into a draft since: GitHub merges no draft, so it waits in line like any draft and keeps its place. Put
    // on hold since: the same, until the label comes off. Before the push below too: a review's hold ends on a new
    // head, so the train's own push would end it.
    if (p.draft || isHeld(p)) return null;
    // Flying again, it is no longer parked: a mark left so would let another parked one take its place next run.
    delete mark.parked;
    // The push failed: the rebase it promised is pushed again, a second run too (its head's red is the first run's).
    if (p.sha !== mark.sha) return goAlone(p, { retried: mark.retried, rerun: mark.retried, past });
    const tip = await gh.branchSha(base);
    say(`ALONE #${p.number} at ${p.sha.slice(0, 12)} CI ${p.ci}`);
    // Red on an old tip says nothing about the new one, and green on an old tip must not land.
    if (tip !== mark.baseSha) return goAlone(p, { retried: mark.retried, past });
    if (p.ci === "failure") {
      // Past a hold, the base is red by definition: the fix it was meant to be is not one, so it is blamed as usual. Nor
      // is a `queue:priority` one held for the base's red: it is most likely the base's fix (as for a batch above).
      const baseJobs = past ? null : await gh.ciJobs(mark.baseSha, planned(null));
      const baseCi = baseJobs && ciState(baseJobs);
      if (baseCi === "pending" || (baseCi === "failure" && !p.priority)) {
        held = baseCi === "failure" ? "red" : "still running";
        holdSince(mark.baseSha, p.redAt, gateDoneAt(baseJobs, "CI Success"));
        say(`HOLD #${p.number}: CI Success on \`${base}\` itself is ${held}; nobody is blamed until it is green.`);
        return stay;
      }
      // One more run before blaming it: a flake should not cost its author a review round. The queue app may not rerun
      // workflows, so the rerun is a fresh rebase (a new committer time, so a new sha: a CI run has passed since).
      if (!mark.retried) return goAlone(p, { retried: true, rerun: true, past });
      say(`FAILED #${p.number}`);
      done.failed.push(p.number);
      await leave(p, LABEL.failed, `Merge train: CI Success failed twice with only this pull request on \`${base}\` (last: ${p.sha.slice(0, 12)}${failedText(p.failed)}). Fix it, get it reviewed again, and add \`queue\` again.`);
      return null;
    }
    if (p.ci === "success") {
      const r = await landAlone(p);
      if (r.ok || r.left) return null;
      // A base or head that moved under the merge: the next run rebases it onto the new tip, or reads its new head.
      if (r.status === 409 || /Base branch was modified/.test(r.message ?? "")) {
        say(`::warning::Could not land #${p.number}: ${r.message}`);
        return stay;
      }
      if (past) return pastBatchWay(p, r.message);
      // Any other refusal (squash merges turned off, a rule the train does not read) comes back on every run, and the
      // whole line waited behind it: as in `goAlone`, it goes the batch way, which lands by another merge.
      say(`::warning::Could not merge #${p.number} alone: ${r.message}; it goes the batch way.`);
      return (await board([p])) ?? false;
    }
    if (p.ci === "none" && now - Date.parse(mark.at) > CI_START_TIMEOUT) {
      say(`CI never started on #${p.number} at ${p.sha.slice(0, 12)}, so it is rebased again.`);
      return goAlone(p, { retried: mark.retried, rerun: true, past });
    }
    if (p.ci === "none") say(`::warning::CI has not started on #${p.number} at ${p.sha.slice(0, 12)} yet.`);
    return stay;
  };

  // A head the train may not push to flies no further, whatever its mark says: its next rebase would be a push.
  // Nor one none of whose runs can count (`own`: more events than it reads, or a run another pull request from its
  // branch into another base made): its CI reads "none", so each run would rebase and push it again for good while
  // nobody behind it moves. It waits in line, as `waiting` says, and the next one goes. (A base changed in flight
  // needs no more: its mark's base is not the new tip, so it is rebased onto it, and that run counts.)
  const refused = (p) => p.unread || (p.ci !== "success" && p.ci !== "failure" && (p.shared?.length || p.crowded));
  if (!inFlight) {
    // One that flew past a hold (`past` below) is not this: with no hold it is back in line like the rest.
    // Not one parked for a hold or a draft (`flyAlone` would leave it be, and nothing else would fly). One parked before
    // (its mark says `parked`) flies only once no other lone one does: another may have gone alone while it waited.
    const lones = line().filter((p) => (p.alone?.sha === p.sha || p.alone?.from === p.sha) && !p.alone.past && !p.draft && !isHeld(p) && canGoAlone(p) && !refused(p));
    const lone = lones.find((p) => !p.alone.parked) ?? lones[0];
    if (lone) inFlight = await flyAlone(lone);
  }
  // Held for CI Success red on the base itself, a batch or lone pull request stays in flight until the base moves, and
  // only the train moves it: a red that is no flake held the line for good, the fix for the base behind it. So one
  // pull request with `queue:priority` (the next in line that can board and go alone) goes ahead of the held one,
  // alone, on the tip; the held one stays parked as it is. Landed, the base moves and the held one is rebuilt (or
  // rebased) on the new tip at the next run. Red, it is blamed by the usual rules (one more run, then `queue:failed`).
  // Its mark (`past`: the held one's number) keeps it flying across runs while the hold lasts; a new one starts only
  // while the base is red, not while its CI still runs. Nothing else boards.
  let past = null;
  /** The `queue:priority` ones in line that cannot go ahead of the held one alone: `canGoAlone` refuses their branch. */
  const cannot = new Set();
  if (held && inFlight) {
    const parked = new Set(inFlight.members.map((p) => p?.number));
    const fits = (p) => p.priority && !parked.has(p.number) && canGoAlone(p) && !refused(p);
    const flying = line().find((p) => p.alone?.sha === p.sha && p.alone.past && fits(p));
    past = flying ? await flyAlone(flying, inFlight.number) : null;
    // One that cannot go (`passed`: refused alone, or out of the line for its commits) gives the next one its turn.
    if (!past && (!flying || passed.has(flying.number)) && held === "red") {
      for (const next of line().filter((p) => fits(p) && !waiting(p) && !passed.has(p.number))) {
        past = await goAlone(next, { past: inFlight.number });
        if (past || !passed.has(next.number)) break;
      }
    }
    past ||= null;
    // A `queue:priority` one whose branch the train may not push to never goes ahead alone, whatever the hold: its
    // comment says so, instead of the help that tells it to add the label it has.
    for (const p of line()) {
      if (!p.priority || p.fork || parked.has(p.number) || canGoAlone(p)) continue;
      cannot.add(p.number);
      say(`::warning::#${p.number} has \`${LABEL.priority}\`, but the train may not push to its branch (${p.branch}), so it cannot go ahead of the held #${inFlight.number} alone.`);
    }
  }
  // Before anything boards: one that changes a workflow never boards a batch, nor is it rebased (both are pushes the
  // queue app may not make). Up to date with dev and green, it lands alone with no push; up to date and not green yet
  // (its own full CI running, not started, or cancelled: red never gets here, `waiting` stops it), it waits in line for
  // that run; else it goes to a coordinator. Files are read only for the ones that could board, and only while nothing
  // is in flight.
  if (!inFlight) {
    const ready = line().filter((p) => !waiting(p));
    await inTurns(ready, READS_AT_ONCE, async (p) => {
      p.workflows = ((await gh.pullFiles(p.number)) ?? []).filter(isWorkflow);
    });
    for (const p of ready.filter((p) => p.workflows.length)) {
      const upToDate = base === "dev" && (await gh.behindBy(await gh.branchSha(base), p.sha)) === 0;
      if (upToDate && p.ci === "success") {
        const r = await landAlone(p);
        if (r.ok || r.left) continue;
        say(`::warning::Could not merge #${p.number} alone: ${r.message}`);
        // A base or head that moved under the merge: the next run reads it again.
        if (r.status === 409 || /Base branch was modified/.test(r.message ?? "")) continue;
      } else if (upToDate) continue;
      say(`HAND-MERGE #${p.number} (changes a workflow, which this token may not push)`);
      done.dropped.push(p.number);
      await leave(p, LABEL.handMerge, workflowText(base, p.workflows));
    }
    // One whose branch lacks dev's last workflow change: its diff against dev holds that workflow, so GitHub refuses its
    // squash merge by the queue app (403 "Resource not accessible by integration"), in a batch that went green. Every
    // one behind such a change boarded, was refused and left as `queue:failed`, run after run. dev is linear (squash and
    // rebase merges only): a branch that holds dev's last workflow change holds every earlier one.
    const behindWorkflow = ready.filter((p) => !p.workflows.length && !gone.has(p.number));
    const changed = base === "dev" && behindWorkflow.length ? await gh.lastChange(await gh.branchSha(base), ".github/workflows") : null;
    for (const p of changed ? behindWorkflow : []) {
      if ((await gh.behindBy(changed, p.sha)) === 0) continue;
      say(`HAND-MERGE #${p.number} (behind a workflow change on \`${base}\`, which this token may not merge)`);
      done.dropped.push(p.number);
      await leave(p, LABEL.handMerge, workflowBehindText(base, changed));
    }
  }
  /** The next batch waiting for company (`holdBatch`), or null. */
  let holding = null;
  /** The pull requests of the held batch: their position comments say it waits, and from when it leaves anyway. */
  let heldBack = new Set();
  while (inFlight === null || inFlight === undefined) {
    const next = pickBatch(line());
    holding = holdBatch(next, now, { minBatch, maxWait });
    heldBack = new Set(holding ? next.map((p) => p.number) : []);
    // While it waits, the front still lands at once when it can with no CI run: green on its own full run, at the tip.
    if (holding) inFlight = canGoAlone(next[0]) && next[0].ci === "success" && (await gh.behindBy(await gh.branchSha(base), next[0].sha)) === 0 ? await goAlone(next[0]) : false;
    else if (next.length === 1 && canGoAlone(next[0])) inFlight = await goAlone(next[0]);
    else inFlight = (await board(next)) ?? false;
  }
  inFlight ||= null;

  const aboard = new Set([...(inFlight?.members ?? []), ...(past?.members ?? [])].map((p) => p.number));
  // The oldest waited `waited` by now: it leaves MAX_WAIT after that one could board, whatever the run.
  const company = holding && !inFlight ? { count: holding.count, minBatch, leavesAt: now - holding.waited + maxWait } : null;
  let place = 0;
  /**
   * A lone one on hold or a draft (`flyAlone` leaves it be), or parked so before and not flown since, whose head is still
   * its rebase, pushed or not: its mark is kept, marked `parked`, until its own flight writes a new one.
   */
  const parks = (p) => (p.alone?.sha === p.sha || p.alone?.from === p.sha) && !p.alone.past && (p.draft || isHeld(p) || !!p.alone.parked);
  for (const p of line()) {
    const after = behind.get(p.number);
    p.behind = after && inFlight && !inFlight.alone && after.batch === inFlight.number && !aboard.has(p.number) ? after : null;
    // Where its comment speaks of its own full CI run: whether `cancelOwnCi` leaves that run be (`positionText`).
    const tells = p.ci !== "success" && p.ci !== "failure" && !p.draft && (aboard.has(p.number) || (!waiting(p) && p.fast === "success"));
    p.sharing = tells ? await sharedHead(p) : null;
    // Aboard, its run was left going at boarding while another pull request headed its branch (its comment said so).
    // That one closed since: the run is cancelled now, as the comment then says, rather than left to the batch.
    const inBatch = aboard.has(p.number) && past?.number !== p.number && !(inFlight?.alone && inFlight.number === p.number);
    if (inBatch && tells && !p.sharing && p.sticky?.body?.includes(LEFT_GOING)) await cancelOwnCi(p);
    // Whoever is still in line passed the head checks above: its head is the one `queue` (or the train) vouches for.
    const text =
      past?.number === p.number
        ? positionText(base, p, 0, 0, queuedHead(p.sticky) ?? p.sha, p.alone, held)
        : inFlight?.alone && inFlight.number === p.number
          ? positionText(base, p, 0, 0, queuedHead(p.sticky) ?? p.sha, p.alone, held, null, stuck)
          : aboard.has(p.number)
            ? positionText(base, p, 0, inFlight.number, p.sha, null, held, null, stuck)
            : parks(p)
              ? positionText(base, p, ++place, 0, queuedHead(p.sticky) ?? p.sha, null, held, null, stuck, false, { ...p.alone, parked: true })
              : positionText(base, p, ++place, 0, p.sha, null, held, heldBack.has(p.number) ? company : null, stuck, cannot.has(p.number));
    if (!p.sticky && p.pushedAt === null) continue; // no CI on its head yet: its comment would record a head of unknown age
    if (p.unread) {
      // A comment posted now would be past what the next run reads too: one more every run.
      say(`::warning::#${p.number} waits: ${waiting(p)}.`);
      continue;
    }
    await setSticky(p, text);
    if (!aboard.has(p.number)) await cancelBehind(p);
  }
  say(inFlight ? `IN FLIGHT #${inFlight.number}${inFlight.alone ? " (alone)" : ""}${past ? `, and #${past.number} alone ahead of it` : ""}` : holding ? holdText(holding, { minBatch, maxWait }) : "Nothing to board.");
  return { log, ...done, inFlight: inFlight?.number ?? null, leavesAt: company?.leavesAt ?? null };
}

/** Logs every write a run would make, and changes nothing. */
function dryWriter(gh, say) {
  let n = 0;
  const would = (what) => say(`(dry run) would ${what}`);
  return {
    addLabel: async (num, l) => would(`label #${num} ${l}`),
    removeLabel: async (num, l) => would(`unlabel #${num} ${l}`),
    comment: async (num, body) => would(`comment on #${num}: ${body.replace(POSITION, "").trim().split("\n")[0]}`),
    editComment: async (id, body) => would(`edit comment ${id}: ${body.replace(POSITION, "").trim()}`),
    deleteComment: async (id) => would(`delete comment ${id}`),
    closePull: async (num) => would(`close #${num}`),
    deleteBranch: async (b) => would(`delete branch ${b}`),
    createPull: async ({ title }) => (would(`open a pull request "${title}"`), { number: `new${++n}` }),
    merge: async (num, sha) => (would(`merge #${num} at ${sha.slice(0, 12)} (rebase)`), { ok: true }),
    squash: async (num, sha, title) => (would(`merge #${num} at ${sha.slice(0, 12)} (squash) as "${title}"`), { ok: true }),
    cancelCi: async (sha, branch) => (would(`cancel CI's runs of \`${branch}\` still going on ${sha.slice(0, 12)}`), { cancelled: [] }),
  };
}

// --------------------------------------------------------------------------------------------------------------------

/** Whether one merge-queue run's jobs show the workflow's own train: a train job running or done, or the app configured. */
export const appTrainIn = (jobs) =>
  jobs.some(
    (j) =>
      (j.name.startsWith("Train into") && (j.status === "in_progress" || (j.status === "completed" && j.conclusion !== "skipped"))) ||
      (j.name === "Bases with a train" && (j.steps ?? []).some((s) => s.name === "Checkout the script" && s.conclusion === "success")),
  );

/** Thrown when the token's REST budget runs low: the run stops, and the next one goes on from what GitHub shows. */
export class BudgetLow extends Error {}

/**
 * GitHub over REST, so the GraphQL quota (a Mac's is shared) stays nearly free: only `lastEditors` asks it. A request that fails to connect (a reset, DNS after a Mac
 * wakes), a 5xx, a 429 or a rate-limited 403 (primary, or secondary with `Retry-After`) is retried with backoff;
 * below `budget` calls left the run stops. An attempt with no answer within `timeout` counts as one that failed to
 * connect; once `signal` aborts (the round's deadline), every request fails at once. A POST retried after a 5xx that
 * GitHub did carry out can leave a second comment, or a 422 "already exists" that fails this run; the next run goes on
 * from GitHub's state. `wait`, `fetchImpl`, `timeout` and `warn` are injectable for the tests.
 */
export function restLayer(token, repo, { budget = 100, wait = (ms) => new Promise((r) => setTimeout(r, ms)), fetchImpl = fetch, timeout = REQUEST_TIMEOUT, signal, warn = (m) => console.log(`::warning::${m}`) } = {}) {
  let warnedChecks = false;
  let warnedActivity = false;
  let cancelDenied = null;
  const backoff = (attempt, after) => wait(Math.min(60, Number(after) || 2 ** attempt * 5) * 1000);
  const api = async (method, path, body, root = `/repos/${repo}`) => {
    const named = (e) => (e?.name === "TimeoutError" ? new Error(`${method} ${path}: no answer within ${timeout / 1000} s`) : e);
    for (let attempt = 0; ; attempt++) {
      signal?.throwIfAborted();
      // The timeout covers the body too: a reply that stalls half way fails instead of hanging the run.
      const cut = signal ? AbortSignal.any([signal, AbortSignal.timeout(timeout)]) : AbortSignal.timeout(timeout);
      let r;
      try {
        r = await fetchImpl(`https://api.github.com${root}${path}`, {
          method,
          headers: { authorization: `Bearer ${token}`, accept: "application/vnd.github+json", "x-github-api-version": "2022-11-28" },
          body: body ? JSON.stringify(body) : undefined,
          signal: cut,
        });
      } catch (e) {
        if (attempt >= 3 || signal?.aborted) throw named(e);
        await backoff(attempt);
        continue;
      }
      const left = Number(r.headers.get("x-ratelimit-remaining") ?? Infinity);
      const limited = r.status === 429 || (r.status === 403 && (left === 0 || r.headers.has("retry-after")));
      if ((r.status >= 500 || limited) && attempt < 3) {
        await backoff(attempt, r.headers.get("retry-after"));
        continue;
      }
      if (left < budget) throw new BudgetLow(`GitHub API budget low (${left} calls left); stopping this run`);
      const text = await r.text().catch((e) => Promise.reject(named(e)));
      let data = null;
      try {
        data = text ? JSON.parse(text) : null;
      } catch {
        data = { message: text.slice(0, 200) }; // an HTML error page (a 502): keep the status readable
      }
      return { ok: r.ok, status: r.status, data };
    }
  };
  const must = async (method, path, body) => {
    const r = await api(method, path, body);
    if (!r.ok && !(method === "DELETE" && (r.status === 404 || r.status === 422))) throw new Error(`${method} ${path}: HTTP ${r.status} ${r.data?.message ?? ""}`);
    return r.data;
  };
  /** Up to `PAGES_READ` pages of 100; a list that fills them all may go on, and says so (`truncated`). */
  const all = async (path) => {
    const out = [];
    for (let page = 1; page <= PAGES_READ; page++) {
      const data = await must("GET", `${path}${path.includes("?") ? "&" : "?"}per_page=100&page=${page}`);
      const list = Array.isArray(data) ? data : (data.jobs ?? data.check_runs);
      out.push(...list);
      if (list.length < 100) return out;
    }
    out.truncated = true;
    return out;
  };
  // CI's runs on a commit and each run's jobs are read once per layer, so once per run of the train: `ciJobs` and
  // `draftJobs` ask about the same commit, and both read the newest run's jobs. A read that failed is asked again.
  const once = (memo, key, read) => {
    if (!memo.has(key)) memo.set(key, read().catch((e) => (memo.delete(key), Promise.reject(e))));
    return memo.get(key);
  };
  const runsRead = new Map();
  const jobsRead = new Map();
  /**
   * The answer to the list of CI's runs on a commit: the runs, or a 403 (a token that may not read Actions). Pages are
   * read, newest first, until `enough` of this repository's own runs are in (see `ciRuns`) or the list ends: anyone can
   * open pull requests from a fork at a public commit, and their runs would fill a first page that holds none of ours.
   * GitHub lists at most 1000 runs for one commit, PAGES_READ pages, so when they all fill without enough of ours, the
   * runs no fork can make are read too, PAGES_READ pages each: a push's (a fork's push runs in the fork) and those of
   * `author`, the pull request's author (a fork's pull request runs as whoever opened, reopened or pushed it).
   */
  const readCiRuns = async (sha, enough, author) => {
    const runs = [];
    const seen = new Set();
    // true when every page filled without enough of ours; a 403 answer as it came.
    const pages = async (by) => {
      for (let page = 1; page <= PAGES_READ; page++) {
        const r = await api("GET", `/actions/workflows/ci.yml/runs?head_sha=${sha}${by}&per_page=100${page > 1 ? `&page=${page}` : ""}`);
        if (!r.ok && r.status !== 403) throw new Error(`GET CI runs of ${sha}: HTTP ${r.status} ${r.data?.message ?? ""}`);
        if (!r.ok) return r;
        const list = r.data?.workflow_runs ?? [];
        for (const run of list) if (!seen.has(run.id)) seen.add(run.id), runs.push(run);
        if (list.length < 100 || ciRuns(runs, repo, sha).length >= enough) return false;
      }
      return true;
    };
    let more = await pages("");
    for (const by of ["&event=push", ...(author ? [`&actor=${encodeURIComponent(author)}`] : [])]) {
      if (more !== true) break;
      more = await pages(by);
      if (more === false) more = ciRuns(runs, repo, sha).length < enough;
    }
    if (more?.status === 403) return more;
    return { ok: true, status: 200, data: { workflow_runs: runs } };
  };
  const ciRunsOn = (sha, author) => once(runsRead, `${sha} ${author ?? ""}`, () => readCiRuns(sha, CI_RUNS_READ, author));
  const runJobs = (id) => once(jobsRead, id, () => all(`/actions/runs/${id}/jobs?filter=latest`));
  const pull = (p) => ({
    number: p.number,
    nodeId: p.node_id,
    title: p.title,
    body: p.body,
    draft: p.draft,
    sha: p.head.sha,
    branch: p.head.ref,
    fork: p.head.repo?.full_name !== repo,
    labels: p.labels.map((l) => l.name),
    createdAt: p.created_at,
    closedAt: p.closed_at,
    open: p.state === "open",
    base: p.base.ref,
    author: p.user?.login,
    // Only `GET /pulls/<n>` has it (lists leave it out): `dirty` when it conflicts with its base, `unknown` while GitHub works it out.
    mergeState: p.mergeable_state,
  });
  return {
    pulls: async (base) => (await all(`/pulls?state=open${base ? `&base=${encodeURIComponent(base)}` : ""}`)).map(pull),
    /** The last pull requests merged into `base` (one page): where a run that stopped half way finds its batch. */
    mergedPulls: async (base) =>
      (await must("GET", `/pulls?state=closed&base=${encodeURIComponent(base)}&sort=updated&direction=desc&per_page=20`)).filter((p) => p.merged_at).map(pull),
    /**
     * Whether the workflow runs the train, so a Mac must not run a second one: a train job is running or ran, or a
     * recent run found the queue app configured (its "Checkout the script" step runs only then), queue empty or not.
     */
    appTrainRuns: async () => {
      const { workflow_runs: runs } = await must("GET", "/actions/workflows/merge-queue.yml/runs?per_page=10");
      for (const run of runs) {
        const { jobs } = await must("GET", `/actions/runs/${run.id}/jobs`);
        if (appTrainIn(jobs)) return true;
      }
      return false;
    },
    /** The merge-queue workflow's last runs, newest first (one page): where a run finds the ones it replaced. */
    queueRuns: async () => (await must("GET", "/actions/workflows/merge-queue.yml/runs?per_page=100")).workflow_runs,
    /** One workflow run's jobs (its latest attempt; one page holds the bases job and every base's train job). */
    runJobs: async (id) => (await must("GET", `/actions/runs/${id}/jobs?per_page=100`)).jobs,
    /** Every `epic/*` branch: the bases a Mac serves besides `dev`. */
    epicBranches: async () => (await must("GET", "/git/matching-refs/heads/epic/")).map((r) => r.ref.replace("refs/heads/", "")),
    events: (n) => all(`/issues/${n}/events`),
    /**
     * The repository's newest issue and pull request events, newest first (one page of 100: a day or so of this
     * repository's), as { number, event, label, actor, created_at }: where a run finds the ones a label just came off.
     */
    recentEvents: async () =>
      (await must("GET", "/issues/events?per_page=100")).map((e) => ({ number: e.issue?.number, event: e.event, label: e.label?.name, actor: e.actor?.login, created_at: e.created_at })),
    /** Every pull request from this repository's branch `branch`, open or closed, into any base. */
    headPulls: async (branch) => {
      const list = await all(`/pulls?state=all&head=${encodeURIComponent(`${repo.split("/")[0]}:${branch}`)}`);
      return Object.assign(list.map(pull), list.truncated ? { truncated: true } : {});
    },
    /**
     * The jobs of CI's own run on a commit (its latest attempt; see `ciRun`), or none when CI has no run there. A token
     * that may not read Actions (a queue app without "Actions: read") gets the commit's check runs from GitHub Actions
     * instead, with a warning once: any workflow of the repository can post one named "CI Success" there. `counts`
     * (given the jobs of a run, and the run: its event and branch) may pass over a run: then the one before it is read,
     * up to CI_RUNS_READ runs. A run that ended saying nothing about the commit (`saysNothing`: cancelled, skipped or
     * never started) is passed over too, so a newer run on the same head counts only once it ran: a cancelled one never
     * hides the green (or red) run before it, and one still going is pending. Check
     * runs are not asked: they mix every run on the commit. `author`: the pull request's (see `readCiRuns`).
     */
    ciJobs: async (sha, counts = () => true, author) => {
      const r = await ciRunsOn(sha, author);
      if (r.status === 403) {
        if (!warnedChecks) warn(`This token may not read Actions (${r.data?.message ?? "HTTP 403"}), so CI is read from check runs, which any workflow of the repository can post. Give the queue app "Actions: read".`);
        warnedChecks = true;
        return (await all(`/commits/${sha}/check-runs?filter=latest`)).filter((c) => c.app?.slug === "github-actions");
      }
      const runs = ciRuns(r.data.workflow_runs, repo, sha).slice(0, CI_RUNS_READ);
      for (const run of runs) {
        const jobs = await runJobs(run.id);
        if (saysNothing(jobs, run)) continue;
        if (await counts(jobs, run)) return jobs;
      }
      // None counts, and the newest ended cancelled: nothing starts another run there by itself (`waiting` says so).
      return runs[0]?.conclusion === "cancelled" ? Object.assign([], { cancelled: true }) : [];
    },
    /**
     * The files a pull request changes against its base, a renamed file by both names (as ci.yml lists them), or null
     * when it changes none or more than GitHub lists (3000): ci.yml turns every gate on then.
     */
    pullFiles: async (n) => {
      const files = [];
      for (let page = 1; page <= 30; page++) {
        const list = await must("GET", `/pulls/${n}/files?per_page=100&page=${page}`);
        files.push(...list);
        if (list.length < 100) break;
      }
      if (!files.length || files.length >= 3000) return null;
      return files.flatMap((f) => (f.previous_filename ? [f.filename, f.previous_filename] : [f.filename]));
    },
    /**
     * The draft gate of the newest of CI's runs on a commit that has one (leaving draft starts a newer, full run on the
     * same commit), from its three newest runs; check runs when the token may not read Actions, as `ciJobs`. A run whose
     * draft gate ended cancelled or skipped is passed over as `ciJobs` passes one (`saysNothing`).
     */
    draftJobs: async (sha, author) => {
      const r = await ciRunsOn(sha, author);
      if (r.status === 403) return (await all(`/commits/${sha}/check-runs?filter=latest`)).filter((c) => c.app?.slug === "github-actions" && c.name === DRAFT_GATE);
      for (const run of ciRuns(r.data.workflow_runs, repo, sha).slice(0, 3)) {
        const gates = (await runJobs(run.id)).filter((j) => j.name === DRAFT_GATE);
        if (gates.length && !saysNothing(gates, run, draftState)) return gates;
      }
      return [];
    },
    /**
     * Cancels CI's pull request runs from branch `branch` still going on a commit: { cancelled: [run ids] }, or
     * { denied } when the token may not (no "Actions: write"); after a denial nothing more is asked. Another branch
     * may point at the same commit with an open pull request of its own: its runs are that one's, never touched. The
     * runs are read afresh, not from what `ciJobs` read earlier in the run: a pull request that left draft since then
     * has a full run that list does not hold.
     */
    cancelCi: async (sha, branch, author) => {
      if (cancelDenied) return { cancelled: [], denied: cancelDenied };
      const r = await readCiRuns(sha, Infinity, author);
      if (r.status === 403) return { cancelled: [], denied: (cancelDenied = `HTTP 403 ${r.data?.message ?? ""}`.trim()) };
      const cancelled = [];
      for (const run of ciRuns(r.data.workflow_runs, repo, sha).filter((x) => x.event === "pull_request" && x.head_branch === branch && x.status !== "completed")) {
        const c = await api("POST", `/actions/runs/${run.id}/cancel`);
        if (c.status === 403) return { cancelled, denied: (cancelDenied = `HTTP 403 ${c.data?.message ?? ""}`.trim()) };
        // 409: it ended meanwhile.
        if (!c.ok && c.status !== 409) throw new Error(`POST cancel of run ${run.id}: HTTP ${c.status} ${c.data?.message ?? ""}`);
        if (c.ok) cancelled.push(run.id);
      }
      return { cancelled };
    },
    /**
     * When a branch became a commit: the later of the commit's earliest check suite (GitHub makes them on the push) and
     * the branch's latest push to it in the repository's activity, or null before any suite. A suite belongs to the
     * commit, not the branch: an earlier head put back, or a commit pushed on another branch first, has one from before.
     * Activity this token may not read leaves the suite's time, with a warning once.
     */
    headPushedAt: async (sha, branch) => {
      const first = (await must("GET", `/commits/${sha}/check-suites?per_page=100`)).check_suites.map((s) => s.created_at).sort()[0] ?? null;
      if (!first || !branch) return first;
      const r = await api("GET", `/activity?ref=${encodeURIComponent(`refs/heads/${branch}`)}&per_page=100`);
      if (r.status === 403 || r.status === 404) {
        if (!warnedActivity) warn(`This token may not read the repository's activity (${r.data?.message ?? `HTTP ${r.status}`}), so a head's push is read from its first check suite only. Give the queue app "Contents: read".`);
        warnedActivity = true;
        return first;
      }
      if (!r.ok) throw new Error(`GET activity of ${branch}: HTTP ${r.status} ${r.data?.message ?? ""}`);
      const moved = (Array.isArray(r.data) ? r.data : []).filter((a) => a.after === sha).map((a) => a.timestamp).sort((a, b) => Date.parse(a) - Date.parse(b)).at(-1);
      return moved && Date.parse(moved) > Date.parse(first) ? moved : first;
    },
    comments: (n) => all(`/issues/${n}/comments`),
    reviews: (n) => all(`/pulls/${n}/reviews`),
    /**
     * Who last wrote each comment, or each pull request's body (by `node_id`): its last editor, else its author, by the
     * login REST gives (a bot's with "[bot]"). One GitHub no longer has, or whose account is gone, is left out. One
     * GraphQL request per 100 (REST does not say who edited one), none when there is none.
     */
    lastEditors: async (ids) => {
      const out = new Map();
      const name = (a) => (a?.login ? `${a.login}${a.__typename === "Bot" ? "[bot]" : ""}` : null);
      const fields = "id author { __typename login } editor { __typename login } lastEditedAt";
      for (let i = 0; i < ids.length; i += 100) {
        const query = `query($ids: [ID!]!) { nodes(ids: $ids) { ... on IssueComment { ${fields} } ... on PullRequest { ${fields} } } }`;
        const r = await api("POST", "/graphql", { query, variables: { ids: ids.slice(i, i + 100) } }, "");
        // A comment deleted since it was listed is a NOT_FOUND error beside a null node.
        const error = r.data?.errors?.find((e) => e.type !== "NOT_FOUND");
        if (!r.ok || error) throw new Error(`POST /graphql (comment editors): HTTP ${r.status} ${error?.message ?? r.data?.message ?? ""}`);
        for (const c of r.data?.data?.nodes ?? []) {
          // Edited by an account that is gone: nobody known wrote it last.
          const who = c?.id && (c.editor ? name(c.editor) : c.lastEditedAt ? null : name(c.author));
          if (who) out.set(c.id, who);
        }
      }
      return out;
    },
    branchSha: async (base) => (await must("GET", `/git/ref/heads/${base}`)).object.sha,
    comment: (n, body) => must("POST", `/issues/${n}/comments`, { body }),
    editComment: (id, body) => must("PATCH", `/issues/comments/${id}`, { body }),
    deleteComment: (id) => must("DELETE", `/issues/comments/${id}`),
    addLabel: (n, label) => must("POST", `/issues/${n}/labels`, { labels: [label] }),
    removeLabel: (n, label) => must("DELETE", `/issues/${n}/labels/${encodeURIComponent(label)}`),
    closePull: (n) => must("PATCH", `/pulls/${n}`, { state: "closed" }),
    deleteBranch: (branch) => must("DELETE", `/git/refs/heads/${branch}`),
    createPull: ({ base, head, title, body }) => must("POST", "/pulls", { base, head, title, body }),
    merge: async (n, sha) => {
      const r = await api("PUT", `/pulls/${n}/merge`, { merge_method: "rebase", sha });
      return { ok: r.ok, message: `HTTP ${r.status} ${r.data?.message ?? ""}` };
    },
    /**
     * GitHub's squash merge of a pull request at `sha`: GitHub writes the one commit (title and message as given) and
     * signs it, which it never does for a rebase merge. `sha` in the answer is that commit.
     */
    squash: async (n, sha, title, message) => {
      const r = await api("PUT", `/pulls/${n}/merge`, { merge_method: "squash", sha, commit_title: title, commit_message: message });
      return { ok: r.ok, status: r.status, sha: r.ok ? r.data?.sha : undefined, message: `HTTP ${r.status} ${r.data?.message ?? ""}` };
    },
    /** One pull request, open or not: as `pulls` gives it, and whether it was merged. */
    pull: async (n) => {
      const p = await must("GET", `/pulls/${n}`);
      return { ...pull(p), merged: p.merged === true };
    },
    /** A pull request's commits, oldest first (GitHub lists at most 250). */
    pullCommits: (n) => all(`/pulls/${n}/commits`),
    /** One commit: whether GitHub shows it as verified (and why not), and its tree. */
    commit: async (sha) => {
      const { commit } = await must("GET", `/commits/${sha}`);
      return { verified: commit.verification?.verified === true, reason: commit.verification?.reason ?? null, tree: commit.tree.sha };
    },
    /** How many commits of `baseSha` the commit `headSha` lacks: 0 when it already holds them. */
    behindBy: async (baseSha, headSha) => (await must("GET", `/compare/${baseSha}...${headSha}?per_page=1`)).behind_by,
    /** The newest commit in the history of `sha` that changed something under `path`, or null when none did. */
    lastChange: async (sha, path) => (await must("GET", `/commits?sha=${sha}&path=${encodeURIComponent(path)}&per_page=1`))[0]?.sha ?? null,
  };
}

/** git's answer to a fetch of a ref the remote does not have. */
const isMissing = (e) => /couldn't find remote ref/.test(`${e?.stderr ?? ""}${e?.message ?? ""}`);

/**
 * Builds batches in a temporary worktree of the repository in `cwd`, from `remote`'s refs. A git call that runs past
 * `timeout` is killed and throws; once `signal` aborts (the round's deadline), nothing more is built, pushed or landed.
 */
export function gitLayer({ cwd = process.cwd(), remote = "origin", timeout = GIT_TIMEOUT, signal } = {}) {
  let dir = null;
  const git = (args, at = dir ?? cwd) => {
    try {
      return execFileSync("git", args, { cwd: at, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout }).trim();
    } catch (e) {
      if (e.code === "ETIMEDOUT") e.message = `git ${args[0]}: no answer within ${timeout / 1000} s`;
      throw e;
    }
  };
  let who = null; // a runner without a git identity commits as the train (GitHub sets the committer on merge anyway)
  const identity = () => {
    if (who) return who;
    try {
      git(["config", "user.email"], cwd);
      who = [];
    } catch {
      who = ["-c", "user.name=merge-train", "-c", "user.email=merge-train@users.noreply.github.com"];
    }
    return who;
  };
  const fetch = (refspecs) => {
    for (let i = 0; ; i++) {
      try {
        return git(["fetch", "-q", "--no-tags", remote, ...refspecs], cwd);
      } catch (e) {
        // other sessions fetch the same repo: "cannot lock ref" passes on a retry; a ref that is not there does not
        if (i === 2 || e.code === "ETIMEDOUT" || isMissing(e)) throw e;
      }
    }
  };
  // Refs of this run only: another run in the same clone never sees or deletes them.
  const ns = `refs/merge-train/${process.pid}-${Date.now()}`;
  /**
   * Fetches the base's tip (`also`) and the pull requests' heads, each as `${ns}/pr-<number>`, and returns the numbers
   * of those it could not. GitHub may make no `refs/pull/<number>/head` for an open pull request (#3449 on 2026-10-19,
   * not even after closing and opening it again): one fetch of every head then failed, and the whole line stopped. So a
   * missing ref is fetched alone, from the pull request's own branch when it is in this repository (the caller checks
   * that what came is the head it read); one that neither has stays out of the batch.
   */
  const fetchPulls = (prs, also = []) => {
    const head = (p) => `+refs/pull/${p.number}/head:${ns}/pr-${p.number}`;
    try {
      fetch([...also, ...prs.map(head)]);
      return [];
    } catch (e) {
      if (!isMissing(e)) throw e;
    }
    if (also.length) fetch(also);
    const missing = [];
    for (const p of prs) {
      const tries = [head(p), ...(!p.fork && p.branch ? [`+refs/heads/${p.branch}:${ns}/pr-${p.number}`] : [])];
      if (!tries.some((spec) => {
        try {
          fetch([spec]);
          return true;
        } catch (e) {
          if (!isMissing(e)) throw e;
          return false;
        }
      })) missing.push(p.number);
    }
    return missing;
  };
  /**
   * Whether `ref` merges cleanly onto the base by itself, so that a squash merge of it that failed in a batch failed only
   * on the pull requests applied before it (`applied`). If so, the ones of them it conflicts with by themselves, each
   * on the base alone (all of them when only their sum conflicts); else null (it conflicts with the base itself).
   */
  const aheadOf = (baseSha, ref, applied) => {
    const clean = (a, b) => {
      try {
        return git(["merge-tree", "--write-tree", a, b]).split("\n")[0];
      } catch (e) {
        if (e.code === "ETIMEDOUT") throw e; // not a conflict
        return null;
      }
    };
    if (!clean(baseSha, ref)) return null;
    const named = applied.filter((n) => {
      const alone = clean(baseSha, `${ns}/pr-${n}`);
      if (!alone) return false;
      const on = git([...identity(), "commit-tree", alone, "-p", baseSha, "-m", `#${n} on its own`]);
      return !clean(on, ref);
    });
    return named.length ? named : [...applied];
  };
  return {
    /**
     * Squash-merges `prs` onto `base`'s tip, one commit each, in order: { baseSha, sha, applied, dropped, commits }. A
     * dropped one's reason: "missing", "moved", "empty", "conflict" (with the base itself), or "ahead": it merges cleanly
     * onto the base by itself but not after the ones applied before it, and `with` names those it conflicts with.
     */
    async build(base, prs) {
      signal?.throwIfAborted();
      const missing = fetchPulls(prs, [`+refs/heads/${base}:${ns}/base`]);
      const baseSha = git(["rev-parse", `${ns}/base`], cwd);
      if (!dir) {
        dir = mkdtempSync(join(tmpdir(), "merge-train-"));
        git(["worktree", "add", "-q", "--detach", dir, baseSha], cwd);
      }
      git(["reset", "-q", "--hard", baseSha]);
      const applied = [];
      const dropped = [];
      const commitOf = {}; // the batch's commit of each pull request aboard, by number
      for (const p of prs) {
        const ref = `${ns}/pr-${p.number}`;
        if (missing.includes(p.number)) {
          dropped.push({ number: p.number, reason: "missing" });
          continue;
        }
        if (git(["rev-parse", ref], cwd) !== p.sha) {
          dropped.push({ number: p.number, reason: "moved" }); // a push after its CI was read: the mark names what was built
          continue;
        }
        try {
          // git asks for an identity before any merge that is not a fast-forward, squashed or not: without one a
          // runner would call every such pull request a conflict.
          git([...identity(), "merge", "-q", "--squash", ref]);
        } catch (e) {
          if (e.code === "ETIMEDOUT") throw e; // not a conflict
          git(["reset", "-q", "--hard", "HEAD"]);
          const ahead = applied.length ? aheadOf(baseSha, ref, applied) : null;
          dropped.push(ahead ? { number: p.number, reason: "ahead", with: ahead } : { number: p.number, reason: "conflict" });
          continue;
        }
        if (!git(["status", "--porcelain"])) {
          dropped.push({ number: p.number, reason: "empty" });
          continue;
        }
        const author = git(["log", "-1", "--format=%an <%ae>", ref]);
        const commits = git(["log", "--reverse", "--format=* %s", `HEAD..${ref}`]);
        git([...identity(), "commit", "-q", "--no-verify", `--author=${author}`, "-m", noSkip(`${p.title} (#${p.number})`), ...(commits ? ["-m", noSkip(commits)] : [])]);
        applied.push(p.number);
        commitOf[p.number] = git(["rev-parse", "HEAD"]);
      }
      return { baseSha, sha: git(["rev-parse", "HEAD"]), applied, dropped, commits: commitOf };
    },
    async push(branch, sha) {
      signal?.throwIfAborted();
      git(["push", "-q", "--force", remote, `${sha}:refs/heads/${branch}`], cwd);
    },
    /** Fast-forwards `base` to `sha` without force: the push is refused if `base` moved since the batch was built. */
    async land(base, sha) {
      signal?.throwIfAborted();
      try {
        git(["push", "-q", remote, `${sha}:refs/heads/${base}`], cwd);
        return { ok: true };
      } catch (e) {
        if (e.code === "ETIMEDOUT") throw e; // it may have landed: the next run reads where the base is
        // git ends with `hint:` lines; the reason is the `! [rejected]` or `error:` line.
        const lines = String(e.stderr ?? e.message).trim().split("\n");
        return { ok: false, message: (lines.find((l) => /^\s*!|^error:|^fatal:/.test(l)) ?? lines.at(-1)).trim() };
      }
    },
    close() {
      if (dir) git(["worktree", "remove", "--force", dir], cwd);
      if (dir) rmSync(dir, { recursive: true, force: true });
      dir = null;
      for (const ref of git(["for-each-ref", "--format=%(refname)", `${ns}/`], cwd).split("\n").filter(Boolean)) git(["update-ref", "-d", ref], cwd);
    },
    /**
     * Rebases one pull request's head onto `base`'s tip in the temporary worktree, without pushing: { baseSha, sha }, or
     * { baseSha, dropped } with "moved" (its head is not `p.sha`), "missing" (git cannot fetch its head), "conflict" (its commits do not replay, which a head
     * that resolved a conflict in a merge of the base does not either, or they replay to a tree other than the base
     * merged with the head) or "empty" (nothing left against the base). `force` makes new commits even when the head already sits on the tip (a fresh commit for another CI run).
     */
    async rebase(base, p, { force = false } = {}) {
      signal?.throwIfAborted();
      const missing = fetchPulls([p], [`+refs/heads/${base}:${ns}/base`]);
      const baseSha = git(["rev-parse", `${ns}/base`], cwd);
      if (missing.length) return { baseSha, dropped: "missing" };
      if (git(["rev-parse", `${ns}/pr-${p.number}`], cwd) !== p.sha) return { baseSha, dropped: "moved" };
      if (!dir) {
        dir = mkdtempSync(join(tmpdir(), "merge-train-"));
        git(["worktree", "add", "-q", "--detach", dir, baseSha], cwd);
      }
      git(["reset", "-q", "--hard", p.sha]);
      // Settings of the machine's own git must not reach this rebase: updateRefs would move its local branches.
      const plain = ["-c", "rebase.updateRefs=false", "-c", "rebase.autoSquash=false", "-c", "rebase.autoStash=false"];
      try {
        git([...identity(), ...plain, "rebase", "-q", "--no-verify", ...(force ? ["--force-rebase"] : []), baseSha]);
      } catch (e) {
        try {
          git(["rebase", "--abort"]);
        } catch {
          // nothing to abort
        }
        git(["reset", "-q", "--hard", baseSha]);
        if (e.code === "ETIMEDOUT") throw e; // not a conflict
        return { baseSha, dropped: "conflict" };
      }
      const sha = git(["rev-parse", "HEAD"]);
      // A rebase skips the branch's merges and the commits the base already has, so what it replays can differ from
      // the reviewed head: a change taken back in a merge of the base comes back, one made there or one the base
      // reverted is lost. What lands must be the base merged with the head, as the batch's squash merge makes it: any
      // other result goes the batch way, like a conflict.
      let merged;
      try {
        merged = git(["merge-tree", "--write-tree", baseSha, p.sha]).split("\n")[0];
      } catch (e) {
        if (e.code === "ETIMEDOUT") throw e; // not a conflict
        merged = null;
      }
      if (git(["rev-parse", `${sha}^{tree}`]) !== merged) {
        git(["reset", "-q", "--hard", baseSha]);
        return { baseSha, dropped: "conflict" };
      }
      if (merged === git(["rev-parse", `${baseSha}^{tree}`])) return { baseSha, dropped: "empty" };
      return { baseSha, sha };
    },
    /** Moves a pull request's branch to `sha`, only while it still points at `expected` (an author's push wins). */
    async pushHead(branch, sha, expected) {
      signal?.throwIfAborted();
      try {
        git(["push", "-q", `--force-with-lease=refs/heads/${branch}:${expected}`, remote, `${sha}:refs/heads/${branch}`], cwd);
        return { ok: true };
      } catch (e) {
        if (e.code === "ETIMEDOUT") throw e; // it may have pushed: the next run reads the head against the mark
        const lines = String(e.stderr ?? e.message).trim().split("\n");
        return { ok: false, message: (lines.find((l) => /^\s*!|^error:|^fatal:/.test(l)) ?? lines.at(-1)).trim() };
      }
    },
    /**
     * An epic's fast-forward to a pull request's head, fetched first (a Mac's clone may not have it), from its branch
     * when GitHub made no `refs/pull/<number>/head` (as `build` and `rebase` do). One git cannot fetch is refused, not
     * thrown: the caller sends it the batch way, whose build drops it as "missing", and the line goes on. A head that
     * moved since it was read is refused as GitHub refuses dev's squash merge then (409): landing the old one left the
     * author's new commits behind a pull request the train called merged.
     */
    async landPull(base, p) {
      if (fetchPulls([p]).length) return { ok: false, message: `git could not fetch the head of #${p.number}` };
      if (git(["rev-parse", `${ns}/pr-${p.number}`], cwd) !== p.sha) return { ok: false, status: 409, message: `the head of #${p.number} moved since it was read` };
      return this.land(base, p.sha);
    },
  };
}

/** A whole commit id, as a CI run names its head. */
const COMMIT = /^[0-9a-f]{40}([0-9a-f]{24})?$/;

/**
 * The bases with a train to run: `dev` and `epic/<name>` branches with a queued pull request or a batch open. `woken`:
 * the head commit of the CI run (or the label's run) that woke the workflow, when one did. Then only the bases where
 * that commit is the head of a queued pull request or of a batch, or the base's own tip (`tips`: each base's tip): the
 * only CI runs that move a train. The base's own CI ending is what a red batch or lone pull request held for it waits on
 * (HOLD in `tick`, which holds only on the tip). A run on a pull request that is not in line (a draft still worked on, a
 * ready one before `queue`) or on a head a push has replaced moves nothing; adding `queue` wakes it with the pull
 * request's head (the label's run). Anything that is not a commit id is no `woken`. A batch counts by its shape here
 * (the train's login is not known yet): the run itself ignores one another login opened.
 */
export const trainBases = (pulls, woken, tips = {}) => {
  const heads = [woken ?? []].flat().filter((w) => COMMIT.test(w));
  return [...new Set(pulls.filter((p) => BASE.test(p.base) && (inLine(p.labels) || batchShaped(p, p.base)) && (!heads.length || heads.includes(p.sha) || heads.includes(tips[p.base]))).map((p) => p.base))].sort();
};

/**
 * --list-bases: the bases whose train runs now (`trainBases`), read with `gh`. `woken`: the head of the CI run that woke
 * the workflow, if any; `runId`: this run, which also serves the wakes it replaced while they waited (`missedWakes`).
 * Woken by CI, the tips of the bases with a train are read too (one request each), so CI ending on a push to a base
 * wakes that base's train.
 */
export const listBases = async (gh, woken, runId) => {
  const pulls = await gh.pulls();
  const missed = COMMIT.test(woken ?? "") && runId ? await missedWakes(await gh.queueRuns(), runId, gh.runJobs) : [];
  const heads = missed && [woken, ...missed].filter((w) => COMMIT.test(w ?? ""));
  if (!heads?.length) return trainBases(pulls, heads);
  const tips = Object.fromEntries(await Promise.all(trainBases(pulls).map(async (b) => [b, await gh.branchSha(b)])));
  return trainBases(pulls, heads, tips);
};

/** The names merge-queue.yml gives a run woken by CI or by a label (queue-label.yml's run): they carry that run's head. */
const WAKE_NAME = /^Merge queue: (?:CI ended|label) on ([0-9a-f]{40}(?:[0-9a-f]{24})?)$/;

/**
 * The wakes the run `id` serves besides its own: the runs that waited in the `bases` job's group and were replaced
 * (cancelled) since the last run before it that ran that job. `runs`: the workflow's runs, newest first; `jobsOf(id)`:
 * a run's jobs. A run whose jobs were all skipped (`skipped`) never joined the group. A cancelled run whose bases job
 * ran to its end was served (its train job was replaced in its base's own group): the walk stops there; one whose jobs
 * say nothing counts as replaced, so no wake is lost. The heads of the CI or label runs that woke them, or null when one
 * was woken by neither (a person's push, the schedule, by hand): then every base. None when `id` is not among
 * `runs`.
 */
export const missedWakes = async (runs, id, jobsOf) => {
  const at = runs.findIndex((r) => r.id === id);
  const heads = [];
  for (const r of at < 0 ? [] : runs.slice(at + 1)) {
    if (r.conclusion === "skipped") continue;
    if (r.conclusion !== "cancelled") break;
    const bases = (await jobsOf(r.id)).find((j) => j.name === "Bases with a train");
    if (bases?.status === "completed" && bases.conclusion !== "cancelled") break;
    const head = r.display_title?.match(WAKE_NAME)?.[1];
    if (!head) return null;
    heads.push(head);
  }
  return heads;
};

/** The bases a Mac serves without --base, the queue app configured or not: `dev` and every `epic/*` branch. */
export const localBases = async (gh) => ["dev", ...(await gh.epicBranches()).filter((b) => BASE.test(b)).sort()];

/**
 * Runs `round(signal)` once, or every `every` seconds. A round never ends the loop: what it throws goes to `report`,
 * and a round still running after `deadline` ms is cut (its signal aborts, so its next request or git call fails), goes
 * to `report` too, and the next round starts on time. A round that returns true stops the loop.
 */
export async function rounds(round, { every = 0, deadline = ROUND_DEADLINE, report, sleep = (ms) => new Promise((r) => setTimeout(r, ms)) }) {
  for (;;) {
    const ac = new AbortController();
    let timer;
    const cut = new Promise((_, reject) => {
      timer = setTimeout(() => {
        const e = new Error(`the round ran past its ${deadline / 1000} s deadline, so it is cut and the next round starts`);
        ac.abort(e);
        reject(e);
      }, deadline);
    });
    const run = round(ac.signal);
    run.catch(() => {}); // a cut round that fails later is not an unhandled rejection
    try {
      if (await Promise.race([run, cut])) return;
    } catch (e) {
      report(e);
    } finally {
      clearTimeout(timer);
    }
    if (!every) return;
    await sleep(every * 1000);
  }
}

/** One train per machine: a lock file holding the pid; a lock whose process is gone is taken over. */
function lock(path) {
  for (;;) {
    try {
      writeFileSync(path, String(process.pid), { flag: "wx" });
      process.on("exit", () => rmSync(path, { force: true }));
      return;
    } catch {
      const pid = Number(readFileSync(path, "utf8"));
      try {
        process.kill(pid, 0);
        throw new Error(`another merge train runs here (pid ${pid}, ${path})`);
      } catch (e) {
        if (e.code !== "ESRCH") throw e;
        rmSync(path, { force: true });
      }
    }
  }
}

async function main() {
  const args = process.argv.slice(2);
  const flag = (name) => args.includes(name);
  const opt = (name) => (flag(name) ? args[args.indexOf(name) + 1] : undefined);
  const dry = flag("--dry-run") || process.env.DRY_RUN === "true";
  if (!dry && !flag("--run") && !flag("--list-bases")) {
    console.error("usage: merge-train.mjs --run | --dry-run | --list-bases [--woken <commit> --run-id <id>]  [--base <branch>] [--every <seconds>] [--also <n,n>]");
    process.exit(2);
  }
  const also = (opt("--also") ?? "").split(",").filter(Boolean).map(Number);
  if (also.length && !dry) throw new Error("--also works in dry runs only");
  const repo = process.env.GITHUB_REPOSITORY || "MiguelMedeiros/ghostly";
  // On a runner: the queue app's token. On a Mac until the app exists: the local gh login. Never printed: git gets
  // its credentials from the checkout or the Mac's own helper (never a URL), and errors are scrubbed of the token.
  const token = process.env.GH_TOKEN || execFileSync("gh", ["auth", "token"], { encoding: "utf8", timeout: 60_000 }).trim();
  const scrub = (s) => String(s).replaceAll(token, "***");
  const gh = restLayer(token, repo);
  if (flag("--list-bases")) {
    return console.log(JSON.stringify(await listBases(gh, opt("--woken"), opt("--run-id") && Number(opt("--run-id")))));
  }
  const local = !process.env.GITHUB_ACTIONS && !dry;
  if (local) lock(join(execFileSync("git", ["rev-parse", "--git-common-dir"], { encoding: "utf8", timeout: 60_000 }).trim(), "merge-train.lock"));
  // The login the train comments as: the app's bot on a runner (set by the workflow), the gh user on a Mac.
  const login = process.env.MERGE_TRAIN_LOGIN || execFileSync("gh", ["api", "user", "-q", ".login"], { encoding: "utf8", timeout: 60_000 }).trim();

  const every = Number(opt("--every")) || 0;
  const print = (base, log) => {
    const lines = log.map(scrub);
    console.log(lines.map((l) => (l.startsWith("::") ? l : `[${new Date().toISOString()}] ${l}`)).join("\n"));
    const summary = process.env.GITHUB_STEP_SUMMARY;
    if (summary) appendFileSync(summary, [`### Merge train: ${base}${dry ? " (dry run)" : ""}`, "", ...lines.map((l) => `    ${l.replace(/^::\w+::/, "")}`), ""].join("\n"));
  };
  const failed = (base, e, log) => {
    log.push(e instanceof BudgetLow ? `::warning::${base}: ${e.message}` : `::error::${base}: ${e.message}`);
    if (!(e instanceof BudgetLow) && !every) process.exitCode = 1;
  };
  // A round never ends the loop: a network error, a low budget or a round cut at its deadline is logged, and the next
  // round tries again.
  const report = (e) => {
    const log = [];
    failed("train", e, log);
    print("train", log);
  };
  await rounds(
    async (signal) => {
      const gh = restLayer(token, repo, { signal });
      if (local && (await gh.appTrainRuns())) {
        console.log("The merge-queue workflow runs the train now (the queue app is configured); this machine stops.");
        return true;
      }
      const bases = opt("--base") ? [opt("--base")] : process.env.GITHUB_ACTIONS ? trainBases(await gh.pulls()) : await localBases(gh);
      if (!opt("--base")) print("train", [`Serving ${bases.join(", ") || "no base"}.`]);
      for (const base of bases) {
        const git = gitLayer({ signal });
        const log = [];
        try {
          const { leavesAt } = await tick({ gh, git, base, login, dry, also, log });
          // A held batch: the workflow's `wake` job sleeps this long and starts the train again (merge-queue.yml).
          const wake = dry ? null : wakeIn(leavesAt, Date.now());
          if (wake !== null && process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, `wake_in=${wake}\n`);
        } catch (e) {
          failed(base, e, log);
        } finally {
          git.close();
        }
        print(base, log);
      }
    },
    { every, report },
  );
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await main();
