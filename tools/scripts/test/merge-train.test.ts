import { execFileSync } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { aloneMark, appTrainIn, inTurns, READS_AT_ONCE, REVIEW_HOLD, reviewHold, batchBody, bisect, noSkip, BudgetLow, canGoAlone, ciPlan, ciRun, ciState, draftState, failedJobs, gateOf, gitLayer, HOLD, HOLD_HELP, holdBatch, holdText, isBatch, LABEL, listBases, MAX_WAIT, MIN_BATCH, localBases, missedWakes, order, ordinal, pickBatch, PLANNED_JOBS, positionText, queuedAt, readState, restLayer, rounds, skippedGates, squashMessage, tick, trainBases, waiting, vouchedAt, wakeIn } from "../merge-train.mjs";

type Pr = { number: number; title: string; body: string; draft: boolean; sha: string; branch: string; fork: boolean; labels: string[]; createdAt: string; closedAt?: string; open: boolean; base: string; merged?: boolean; author?: string; nodeId?: string; editor?: string };
const green = [{ name: "CI Success", status: "completed", conclusion: "success", started_at: "2026-10-08T00:00:00Z", id: 1 }];
const red = [{ name: "CI Success", status: "completed", conclusion: "failure", started_at: "2026-10-08T00:00:00Z", id: 1 }];
/** A red run as CI ends one: a job failed (its log at `html_url`), so CI Success did. */
const LINT_LOG = "https://github.com/MiguelMedeiros/ghostly/actions/runs/7/job/70";
const redRun = [{ name: "Frontend lint and types", status: "completed", conclusion: "failure", html_url: LINT_LOG, id: 2 }, { name: "Web unit tests", status: "completed", conclusion: "success", id: 3 }, ...red];
const running = [{ name: "CI Success", status: "in_progress", conclusion: null, started_at: "2026-10-08T00:00:00Z", id: 1 }];
const fastGreen = [{ name: "CI Success (draft)", status: "completed", conclusion: "success", id: 1 }];
const fastRed = [{ name: "CI Success (draft)", status: "completed", conclusion: "failure", id: 1 }];
/** A green run planned from files in docs/ only: ci.yml left out the packages' tests, the CLI on ARM64 and the macOS jobs. */
const greenForDocs = [
  ...green,
  ...["Frontend tests (packages ${{ matrix.shard }}/4)", "CLI on Linux ARM64", "Desktop media (macOS WKWebView)", "Desktop on macOS", "Website browser checks (${{ matrix.shard }}/4)", "Affected unit tests (draft)"].map((name, i) => ({ name, status: "completed", conclusion: "skipped", id: 10 + i })),
  ...["Changed paths", "Frontend lint and types", "Frontend tests (app)", "Frontend builds", "Tauri Backend (apps/desktop)", "Website"].map((name, i) => ({ name, status: "completed", conclusion: "success", id: 20 + i })),
];
/** A push to dev whose tree a green run already tested (ci-changes.mjs's testedAs): only Tauri Backend ran. */
const greenTested = [
  ...green,
  ...["Frontend lint and types", "Frontend tests (app)", "Frontend tests (packages ${{ matrix.shard }}/4)", "CLI on Linux ARM64", "Frontend builds", "Website", "Website browser checks (${{ matrix.shard }}/4)", "Desktop media (macOS WKWebView)", "Desktop on macOS", "Affected unit tests (draft)"].map((name, i) => ({ name, status: "completed", conclusion: "skipped", id: 10 + i })),
  ...["Changed paths", "Tauri Backend (apps/desktop)"].map((name, i) => ({ name, status: "completed", conclusion: "success", id: 30 + i })),
];

/** A fake repository: pull requests, labels, label events, comments, CI per commit, and the base's tip. */
function fakeRepo() {
  const pulls = new Map<number | string, Pr>();
  const events = new Map<number, { event: string; label?: { name: string }; created_at: string; actor?: string }[]>();
  /** `editor`: who last wrote the comment, when not its author (an edit by another login). */
  const comments = new Map<number | string, { id: number; node_id?: string; body: string; user?: { login: string }; editor?: string; created_at?: string; author_association?: string }[]>();
  /** The GitHub reviews of each pull request (`gh pr review`): a body, a state, the commit it was given on. */
  const reviews = new Map<number, { id: number; body: string; state: string; commit_id: string; submitted_at?: string; author_association?: string }[]>();
  const runs = new Map<string, object[]>();
  /** CI's runs on a commit before the newest one (newest first), and the files each pull request changes (unset: one source file). */
  const earlier = new Map<string, object[][]>();
  /** What started the newest run on a commit, where it is not a push to dev. */
  const kinds = new Map<string, { event: string; head_branch: string }>();
  /** The run a list of jobs comes from, where it is not what `kinds` (or a push to dev) says. */
  const meta = new Map<object[], { event: string; head_branch: string; created_at?: string }>();
  const files = new Map<number, string[] | null>();
  /** The draft gate's jobs per commit (the fast tier), and CI's runs still going on each head, which the train may cancel. */
  const drafts = new Map<string, object[]>();
  const going = new Map<string, number[]>();
  /** The branch a run in `going` is from, where set: a cancel asked for another branch leaves it be. */
  const runBranch = new Map<number, string>();
  const cancelled: number[] = [];
  const cancelAccess = { denied: null as string | null };
  /** When each head was pushed (its first check suite); unset: long before anything was queued, null: no suite yet. */
  const pushed = new Map<string, string | null>();
  /** When a branch was last pushed to a head (`<branch> <sha>`), from the repository's activity: the later time counts. */
  const moves = new Map<string, string>();
  const tips: Record<string, string> = { dev: "dev0", "epic/x": "epic0" };
  const landed: string[] = [];
  /** The base tip each head sits on: a head holds the tip when it sits on exactly it. */
  const sitsOn = new Map<string, string>();
  /** Heads the train made by rebasing a pull request, and its pushes to pull requests' branches. */
  const rebased = new Set<string>();
  const pushes: string[] = [];
  const moved = new Set<number>();
  let ids = 1;
  let next = 9000;
  let clock = 0;
  let rebases = 0;
  /** Every merge asked of GitHub ("rebase #9000", "squash #11"), and the title and message given with each squash. */
  const merges: string[] = [];
  const squashes = new Map<number, { title: string; message: string }>();
  /** Each pull request's commit messages (two commits unless set), and the commits GitHub does not show as verified. */
  const commits = new Map<number, string[]>();
  const unsigned = new Set<string>();
  /** The files each commit holds (its tree): a base's plus "+<n>" per pull request on top. A batch's commits, by sha. */
  const trees = new Map<string, string>();
  const treeOf = (sha: string) => trees.get(sha) ?? `tree:${sha}`;
  const made = new Map<string, { message: string; tree: string }>();
  /** Whether the train may merge a batch's pull requests past dev's rule, and the ones GitHub would squash to other files. */
  const rules = { bypass: true };
  const skewed = new Set<number>();
  /** The newest commit of the base that changed a workflow (`.github/workflows/`), or null: none the train reads. */
  const workflowsAt = { sha: null as string | null };
  /** What `GET /pulls/<n>` answers as mergeable_state, one per read and the last kept (unset: clean), and each such read. */
  const mergeStates = new Map<number, string[]>();
  const pullReads: number[] = [];
  /** Each pull request whose comments were listed, and how many times the repository's newest events were read. */
  const commentReads: number[] = [];
  const reads = { recent: 0 };
  /** A lone pull request merges only at its head, and only while that head sits on the base's tip. */
  const mergeAlone = (p: Pr, sha: string) => {
    if (p.sha !== sha || sitsOn.get(sha) !== tips[p.base]) return { ok: false, message: "HTTP 405 not up to date" };
    landed.push(`#${p.number}`);
    tips[p.base] = sha;
    Object.assign(p, { open: false, merged: true });
    return { ok: true };
  };
  /** As the REST layer reads a list: its first 1000, oldest first, marked `truncated` when they fill every page. */
  const read = <T,>(list: T[]) => (list.length >= 1000 ? Object.assign(list.slice(0, 1000), { truncated: true }) : list);
  const gh = {
    pulls: async (base: string) => [...pulls.values()].filter((p) => p.open && p.base === base).map((p) => ({ ...p, labels: [...p.labels] })),
    mergedPulls: async (base: string) => [...pulls.values()].filter((p) => p.merged && p.base === base).map((p) => ({ ...p, labels: [...p.labels] })),
    events: async (n: number) => read(events.get(n) ?? []),
    headPulls: async (branch: string) => read([...pulls.values()].filter((p) => p.branch === branch).map((p) => ({ ...p, labels: [...p.labels] }))),
    /**
     * The newest run on the commit, then the ones before it (`earlier`): the first the train counts. Each is a push to
     * dev unless `kinds` says what the newest one was (a pull request's run on the same commit), or `meta` what a run was.
     */
    ciJobs: async (sha: string, counts: (jobs: object[], run: { event: string; head_branch: string }) => boolean | Promise<boolean> = () => true) => {
      const push = { event: "push", head_branch: "dev" };
      const newest = runs.get(sha) ?? [];
      for (const [jobs, run] of [[newest, meta.get(newest) ?? kinds.get(sha) ?? push], ...(earlier.get(sha) ?? []).map((jobs) => [jobs, meta.get(jobs) ?? push])] as [object[], typeof push][])
        if (await counts(jobs, run)) return jobs;
      return [];
    },
    pullFiles: async (n: number) => (readState(pulls.get(n)?.body) ? readState(pulls.get(n)!.body).prs.flatMap((m: { number: number }) => files.get(m.number) ?? [`packages/core/src/fix${m.number}.ts`]) : files.has(n) ? files.get(n)! : [`packages/core/src/fix${n}.ts`]),
    draftJobs: async (sha: string) => drafts.get(sha) ?? [],
    cancelCi: async (sha: string, branch: string) => {
      if (cancelAccess.denied) return { cancelled: [], denied: cancelAccess.denied };
      const all = going.get(sha) ?? [];
      const ids = all.filter((id) => (runBranch.get(id) ?? branch) === branch);
      const left = all.filter((id) => !ids.includes(id));
      if (left.length) going.set(sha, left);
      else going.delete(sha);
      cancelled.push(...ids);
      return { cancelled: ids };
    },
    headPushedAt: async (sha: string, branch: string) => {
      const first = pushed.has(sha) ? pushed.get(sha)! : "2026-10-01T00:00:00Z";
      const moved = moves.get(`${branch} ${sha}`);
      return first && moved && moved > first ? moved : first;
    },
    comments: async (n: number) => (commentReads.push(n), read(comments.get(n) ?? [])),
    reviews: async (n: number) => read(reviews.get(n) ?? []),
    /** The repository's newest events, every pull request's together (one page of 100, newest first). */
    recentEvents: async () => {
      reads.recent++;
      const all = [...events].flatMap(([number, list]) => list.map((e) => ({ number, event: e.event, label: e.label?.name, actor: e.actor, created_at: e.created_at })));
      return all.sort((a, b) => Date.parse(b.created_at) - Date.parse(a.created_at)).slice(0, 100);
    },
    /** Who last wrote each comment, or each pull request's body (`editor`, when not its author). */
    lastEditors: async (ids: string[]) => {
      const all = [...[...comments.values()].flat().map((c) => ({ id: c.node_id, who: c.editor ?? c.user?.login })), ...[...pulls.values()].map((p) => ({ id: p.nodeId, who: p.editor ?? p.author }))];
      return new Map(ids.flatMap((id) => all.filter((c) => c.id === id).map((c) => [id, c.who])));
    },
    branchSha: async (base: string) => tips[base],
    behindBy: async (tip: string, head: string) => (sitsOn.get(head) === tip ? 0 : 3),
    lastChange: async (_sha: string, path: string) => (path === ".github/workflows" ? workflowsAt.sha : null),
    comment: async (n: number, body: string) => {
      const id = ids++;
      const c = { id, node_id: `IC_${id}`, body, user: { login: "train" } };
      comments.set(n, [...(comments.get(n) ?? []), c]);
      return { id: c.id };
    },
    editComment: async (id: number, body: string) => {
      for (const list of comments.values()) for (const c of list) if (c.id === id) Object.assign(c, { body, editor: "train" });
    },
    deleteComment: async (id: number) => {
      for (const [n, list] of comments) comments.set(n, list.filter((c) => c.id !== id));
    },
    addLabel: async (n: number, l: string) => void pulls.get(n)!.labels.push(l),
    removeLabel: async (n: number, l: string) => void (pulls.get(n)!.labels = pulls.get(n)!.labels.filter((x) => x !== l)),
    closePull: async (n: number) => void (pulls.get(n)!.open = false),
    deleteBranch: async () => {},
    createPull: async ({ base, head, title, body }: { base: string; head: string; title: string; body: string }) => {
      const number = next++;
      pulls.set(number, { number, title, body, draft: false, sha: built.get(head)!, branch: head, fork: false, labels: [], createdAt: "", open: true, base, author: "train", nodeId: `PR_${number}` });
      return { number };
    },
    /** A pull request's commits: a batch's are the ones the train built (one per member), with their trees. */
    pullCommits: async (n: number) => {
      const state = readState(pulls.get(n)?.body);
      if (state) return state.prs.filter((m: { commit?: string }) => made.has(m.commit!)).map((m: { commit: string }) => ({ sha: m.commit, commit: { message: made.get(m.commit)!.message, tree: { sha: made.get(m.commit)!.tree } } }));
      return (commits.get(n) ?? [`part one of ${n}`, `part two of ${n}\n\nIts body.`]).map((message) => ({ commit: { message } }));
    },
    pull: async (n: number) => {
      pullReads.push(n);
      const states = mergeStates.get(n) ?? [];
      const mergeState = (states.length > 1 ? states.shift() : states[0]) ?? "clean";
      return { ...pulls.get(n)!, labels: [...pulls.get(n)!.labels], merged: !!pulls.get(n)!.merged, mergeState };
    },
    commit: async (sha: string) => ({ verified: !unsigned.has(sha), reason: unsigned.has(sha) ? "unsigned" : "valid", tree: treeOf(sha) }),
    /**
     * GitHub's squash merge: one new commit on the base (`s<n>`), written and signed by GitHub, holding the base's
     * files plus the pull request's. Refused (409) at another head, and (405) for a head that does not sit on the
     * base's tip, unless it is aboard a batch and the train may bypass the rule.
     */
    squash: async (n: number, sha: string, title: string, message: string) => {
      const p = pulls.get(n)!;
      merges.push(`squash #${n}`);
      const aboard = [...pulls.values()].some((b) => b.open && readState(b.body)?.prs.some((m: { number: number }) => m.number === n));
      if (p.sha !== sha) return { ok: false, status: 409, message: "HTTP 409 Head branch was modified. Review and try the merge again." };
      if (!p.open) return { ok: false, status: 405, message: "HTTP 405 Pull Request is not mergeable" };
      if (sitsOn.get(sha) !== tips[p.base] && !(aboard && rules.bypass)) return { ok: false, status: 405, message: "HTTP 405 Repository rule violations found" };
      // A head that lacks the base's newest workflow change: its diff against the base holds that workflow, which the
      // queue app's token (no `workflows` permission) may not merge.
      if (workflowsAt.sha && sitsOn.get(sha) !== workflowsAt.sha) return { ok: false, status: 403, message: "HTTP 403 Resource not accessible by integration" };
      const tip = `s${n}`;
      trees.set(tip, `${treeOf(tips[p.base])}+${n}${skewed.has(n) ? "?" : ""}`);
      landed.push(`#${n}`);
      tips[p.base] = tip;
      Object.assign(p, { open: false, merged: true });
      squashes.set(n, { title, message });
      return { ok: true, status: 200, sha: tip };
    },
    merge: async (n: number, sha: string) => {
      const p = pulls.get(n)!;
      const state = readState(p.body);
      merges.push(`rebase #${n}`);
      if (!state) return mergeAlone(p, sha);
      if (p.sha !== sha || tips[p.base] !== state.baseSha) return { ok: false, message: "HTTP 405 not up to date" };
      for (const m of state.prs) landed.push(`#${m.number}`);
      tips[p.base] = `${tips[p.base]}+${state.prs.map((m: { number: number }) => m.number).join("+")}`;
      p.open = false;
      p.merged = true;
      return { ok: true };
    },
  };
  const built = new Map<string, string>();
  const conflicts = new Set<number>();
  /** Pull requests whose commits do not replay on the tip while their head merges cleanly (a conflict resolved in a merge of the base). */
  const unrebasable = new Set<number>();
  /** Pull requests git cannot fetch: GitHub made no `refs/pull/N/head` for them, and their branch does not hold their head. */
  const missing = new Set<number>();
  /** Pull requests that merge cleanly onto the base but conflict with these others (each on the base by itself). */
  const clashes = new Map<number, number[]>();
  let lastSha = "";
  const git = {
    build: async (base: string, prs: Pr[]) => {
      const applied: number[] = [];
      const dropped: { number: number; reason: string; with?: number[] }[] = [];
      for (const p of prs) {
        const ahead = (clashes.get(p.number) ?? []).filter((n) => applied.includes(n));
        if (missing.has(p.number) || conflicts.has(p.number)) dropped.push({ number: p.number, reason: missing.has(p.number) ? "missing" : "conflict" });
        else if (ahead.length) dropped.push({ number: p.number, reason: "ahead", with: ahead });
        else applied.push(p.number);
      }
      lastSha = `${tips[base]}:${applied.join(",")}`;
      // One commit per pull request aboard, each holding the files of the one before plus its own.
      const commitOf: Record<number, string> = {};
      let tree = treeOf(tips[base]);
      applied.forEach((n, i) => {
        commitOf[n] = `${tips[base]}:${applied.slice(0, i + 1).join(",")}`;
        tree = `${tree}+${n}`;
        trees.set(commitOf[n], tree);
        made.set(commitOf[n], { message: `${pulls.get(n)!.title} (#${n})\n\n* part one of ${n}\n* part two of ${n}`, tree });
      });
      return { baseSha: tips[base], sha: lastSha, applied, dropped, commits: commitOf };
    },
    push: async (branch: string, sha: string) => void built.set(branch, sha),
    /** An epic's fast-forward: refused unless the epic's tip is the batch's base. */
    land: async (base: string, sha: string) => {
      const p = [...pulls.values()].find((x) => x.open && x.sha === sha)!;
      const state = readState(p.body);
      if (!state) return mergeAlone(p, sha);
      if (tips[base] !== state.baseSha) return { ok: false, message: "rejected (fetch first)" };
      for (const m of state.prs) landed.push(`#${m.number}`);
      tips[base] = sha;
      Object.assign(p, { open: false, merged: true });
      return { ok: true };
    },
    landPull: async (base: string, p: Pr) => git.land(base, p.sha),
    /** A rebase onto the tip: a new head that sits on it, unless the head already does and nothing forces new commits. */
    rebase: async (base: string, p: Pr, { force = false } = {}) => {
      if (moved.has(p.number)) return { baseSha: tips[base], dropped: "moved" };
      if (missing.has(p.number)) return { baseSha: tips[base], dropped: "missing" };
      if (conflicts.has(p.number) || unrebasable.has(p.number)) return { baseSha: tips[base], dropped: "conflict" };
      if (!force && sitsOn.get(p.sha) === tips[base]) return { baseSha: tips[base], sha: p.sha };
      const sha = `r${p.number}x${++rebases}`; // a head a `Review:` comment can name, as a real sha
      sitsOn.set(sha, tips[base]);
      rebased.add(sha);
      return { baseSha: tips[base], sha };
    },
    /** A push with a lease: refused once the branch is no longer at `expected`. It moves every open pull request the branch heads. */
    pushHead: async (branch: string, sha: string, expected: string) => {
      const heads = [...pulls.values()].filter((x) => x.open && x.branch === branch);
      if (heads[0].sha !== expected) return { ok: false, message: "! [rejected] (stale info)" };
      for (const p of heads) p.sha = sha;
      pushes.push(`${branch}=${sha}`);
      return { ok: true };
    },
  };
  /** A pull request with `queue`; its head sits on the base's tip unless it is `behind`. */
  const add = (number: number, { ci = green as object[], draft = false, priority = false, priorityOnly = false, base = "dev", behind = false } = {}) => {
    const sha = `h${number}`;
    pulls.set(number, { number, title: `fix ${number}`, body: "", draft, sha, branch: `fix-${number}`, fork: false, labels: priorityOnly ? [LABEL.priority] : [LABEL.queue, ...(priority ? [LABEL.priority] : [])], createdAt: "2026-10-01T00:00:00Z", open: true, base });
    events.set(number, [{ event: "labeled", label: { name: priorityOnly ? LABEL.priority : LABEL.queue }, created_at: new Date(Date.UTC(2026, 9, 8, 0, 0, clock++)).toISOString() }]);
    runs.set(sha, ci);
    sitsOn.set(sha, behind ? "old" : tips[base]);
  };
  /** CI ends on every open batch and on every head the train rebased: red when it holds one of `bad`. */
  const settle = (bad: number[] = []) => {
    for (const p of pulls.values()) {
      if (p.open && rebased.has(p.sha)) runs.set(p.sha, bad.includes(p.number) ? redRun : green);
      if (!p.open || !readState(p.body)) continue;
      runs.set(p.sha, readState(p.body).prs.some((m: { number: number }) => bad.includes(m.number)) ? redRun : green);
    }
  };
  const batch = () => [...pulls.values()].find((p) => p.open && readState(p.body));
  const members = () => readState(batch()?.body)?.prs.map((m: { number: number }) => m.number) ?? [];
  /** The train's mark on a lone pull request (from its own position comment), or null. */
  const alone = (n: number) => aloneMark(comments.get(n)?.find((c) => c.user?.login === "train" && c.body.includes("merge-train:position")));
  /** What is in flight: a batch's members, or the one pull request rebased alone whose head is the mark's commit. */
  const flight = () => (batch() ? members() : [...pulls.values()].filter((p) => p.open && alone(p.number)?.sha === p.sha).map((p) => p.number));
  let stamp = 0;
  const run = (opts = {}) => tick({ gh, git, base: "dev", login: "train", stamp: String(stamp++), pause: async () => {}, ...opts });
  /** A person (`actor`) takes `labels` off a pull request at `at`: GitHub logs an `unlabeled` event for each. */
  const takeOff = (n: number, labels: string[], at: string, actor = "reviewer") => {
    pulls.get(n)!.labels = pulls.get(n)!.labels.filter((l) => !labels.includes(l));
    events.set(n, [...(events.get(n) ?? []), ...labels.map((name) => ({ event: "unlabeled", label: { name }, created_at: at, actor }))]);
  };
  return { gh, git, pulls, events, comments, reviews, runs, earlier, kinds, meta, files, drafts, going, runBranch, cancelled, cancelAccess, pushed, moves, tips, landed, conflicts, clashes, unrebasable, missing, moved, pushes, sitsOn, merges, squashes, commits, unsigned, trees, made, rules, skewed, workflowsAt, mergeStates, pullReads, commentReads, reads, add, takeOff, settle, batch, members, alone, flight, run };
}

describe("the line", () => {
  it("puts queue:priority first, then the time each got queue, then the number", () => {
    const line = order([
      { number: 5, priority: false, queuedAt: "2026-10-08T03:00:00Z" },
      { number: 9, priority: false, queuedAt: "2026-10-08T01:00:00Z" },
      { number: 7, priority: true, queuedAt: "2026-10-08T05:00:00Z" },
      { number: 3, priority: false, queuedAt: "2026-10-08T01:00:00Z" },
    ]);
    expect(line.map((p) => p.number)).toEqual([7, 3, 9, 5]);
  });

  it("counts the latest time queue was added, so taking it off and on goes to the back", () => {
    const at = (name: string, created_at: string, event = "labeled") => ({ event, label: { name }, created_at });
    expect(queuedAt([at("queue", "2026-10-08T01:00:00Z"), at("queue", "2026-10-08T01:00:00Z", "unlabeled"), at("queue", "2026-10-08T04:00:00Z"), at("bug", "2026-10-08T09:00:00Z")], "x")).toBe("2026-10-08T04:00:00Z");
    expect(queuedAt([], "2026-10-01T00:00:00Z")).toBe("2026-10-01T00:00:00Z");
    // queue:priority alone puts a pull request in the line, so the time it was given counts too.
    expect(queuedAt([at("queue:priority", "2026-10-08T02:00:00Z"), at("bug", "2026-10-08T09:00:00Z")], "x")).toBe("2026-10-08T02:00:00Z");
    // With queue on it, only queue's times count: queue:priority given (and taken off) since moves it nowhere.
    const both = [at("queue", "2026-10-08T01:00:00Z"), at("queue:priority", "2026-10-08T03:00:00Z")];
    expect(queuedAt(both, "x", ["queue"])).toBe("2026-10-08T01:00:00Z");
    expect(queuedAt(both, "x", ["queue", "queue:priority"])).toBe("2026-10-08T01:00:00Z");
    expect(queuedAt(both, "x", ["queue:priority"])).toBe("2026-10-08T03:00:00Z");
  });

  it("takes the head as vouched for when queue was added; queue:priority's time only for one in line by it alone", () => {
    const at = (name: string, created_at: string) => ({ event: "labeled", label: { name }, created_at });
    const events = [at("queue", "2026-10-08T01:00:00Z"), at("queue:priority", "2026-10-08T03:00:00Z")];
    expect(vouchedAt(events, ["queue", "queue:priority"], null)).toBe("2026-10-08T01:00:00Z");
    expect(vouchedAt(events, ["queue:priority"], null)).toBe("2026-10-08T03:00:00Z");
    expect(vouchedAt([at("queue:priority", "2026-10-08T03:00:00Z")], ["queue", "queue:priority"], null)).toBeNull();
    expect(vouchedAt(events, [], null)).toBeNull();
  });

  it("lets only ready, green pull requests board, twelve at most", () => {
    const pr = (number: number, extra = {}) => ({ number, ci: "success", draft: false, fork: false, ...extra });
    expect(waiting(pr(1, { draft: true }))).toMatch(/draft/);
    expect(waiting(pr(1, { fork: true }))).toMatch(/fork/);
    expect(waiting(pr(1, { ci: "failure" }))).toMatch(/red/);
    expect(waiting(pr(1, { ci: "pending" }))).toMatch(/not passed/);
    const line = [pr(1), pr(2, { ci: "pending" }), ...Array.from({ length: 13 }, (_, i) => pr(i + 3))];
    expect(pickBatch(line).map((p) => p.number)).toEqual([1, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13]);
  });

  it("puts a conflict with the base before every reason but a fork, a hold or a draft", () => {
    const pr = (extra = {}) => ({ number: 1, ci: "failure", draft: false, fork: false, base: "epic/x", conflict: true, labels: [LABEL.queue], ...extra });
    expect(waiting(pr())).toBe("it conflicts with `epic/x`, and GitHub runs no CI on a pull request until its conflict with the base is resolved; merge `origin/epic/x` into it. It keeps its place until then; after that push it leaves the line and joins it again at the back once it is reviewed and queued");
    for (const extra of [{ ci: "pending", fast: "failure" }, { ci: "pending", misplanned: true }, { unread: "events" }]) expect(waiting(pr(extra))).toMatch(/^it conflicts with `epic\/x`/);
    expect(waiting(pr({ fork: true }))).toMatch(/^it comes from a fork/);
    expect(waiting(pr({ draft: true }))).toBe("it is a draft");
    expect(waiting(pr({ labels: [LABEL.queue, HOLD] }))).toMatch(/on hold/);
    expect(waiting(pr({ conflict: false }))).toMatch(/^CI Success is red/);
  });

  it("lets a ready pull request board on its fast tier alone, unless CI Success is red", () => {
    const pr = (extra = {}) => ({ number: 1, ci: "pending", draft: false, fork: false, ...extra });
    expect(waiting(pr({ fast: "success" }))).toBeNull();
    expect(waiting(pr({ ci: "none", fast: "success" }))).toBeNull();
    expect(waiting(pr({ fast: "failure" }))).toMatch(/CI Success \(draft\) is red/);
    expect(waiting(pr({ fast: "none" }))).toMatch(/not passed/);
    expect(waiting(pr({ fast: "pending" }))).toMatch(/not passed/);
    expect(waiting(pr({ ci: "failure", fast: "success" }))).toMatch(/CI Success is red/);
    expect(waiting(pr({ draft: true, fast: "success" }))).toMatch(/draft/);
  });

  it("tells a pull request whose green full run does not count how to get one that does, even with its fast tier red", () => {
    const pr = (extra = {}) => ({ number: 1, ci: "pending", draft: false, fork: false, fast: "failure", ...extra });
    expect(waiting(pr({ misplanned: true }))).toMatch(/skipped jobs that its changes need.*close and reopen it for a new run/);
    expect(waiting(pr({ retargeted: true }))).toMatch(/before its base was changed; close and reopen it/);
    expect(waiting(pr({ shared: [{ number: 2, base: "epic/x" }] }))).toMatch(/another pull request from its branch \(#2 into `epic\/x`\)/);
    expect(waiting(pr({ crowded: true }))).toMatch(/more pull requests than the train reads/);
    expect(waiting(pr({ shared: [] }))).toMatch(/CI Success \(draft\) is red/);
    expect(waiting(pr({ draft: true, misplanned: true }))).toBe("it is a draft");
  });

  it("splits a red batch in halves down to one culprit", () => {
    expect(bisect([1, 2, 3, 4, 5])).toEqual({ culprit: null, first: [1, 2, 3], second: [4, 5] });
    expect(bisect([7])).toEqual({ culprit: 7, first: [], second: [] });
  });

  it("says places in words", () => {
    expect([1, 2, 3, 4, 11, 12, 13, 21, 22, 101, 111].map(ordinal)).toEqual(["1st", "2nd", "3rd", "4th", "11th", "12th", "13th", "21st", "22nd", "101st", "111th"]);
  });

  it("keeps a batch's members in a hidden mark of its body", () => {
    const body = batchBody("dev", "abc", "b1", [{ number: 1, sha: "s1", title: "one" }], [{ number: 2, sha: "s2", title: "two" }]);
    expect(body).toMatch(/- #1 one/);
    expect(readState(body)).toEqual({ base: "dev", baseSha: "abc", head: "b1", prs: [{ number: 1, sha: "s1" }], next: [2] });
    expect(readState("a plain pull request")).toBeNull();
  });

  it("never lets a member's title stand in for the batch's mark", () => {
    const forged = `<!-- merge-train:batch ${JSON.stringify({ base: "dev", baseSha: "x", head: "x", prs: [], next: [] })} -->`;
    const body = batchBody("dev", "abc", "b1", [{ number: 1, sha: "s1", title: `one ${forged}` }], []);
    expect(readState(body)).toMatchObject({ baseSha: "abc", prs: [{ number: 1, sha: "s1" }] });
  });

  it("counts as a batch only a pull request the train opened from this repository on a batch/<base>- branch", () => {
    const body = batchBody("dev", "abc", "b1", [{ number: 1, sha: "s1", title: "one" }], []);
    const own = { fork: false, branch: "batch/dev-1", body, author: "train" };
    expect(isBatch(own, "dev", "train")).toBe(true);
    expect(isBatch({ ...own, fork: true }, "dev", "train")).toBe(false);
    expect(isBatch({ ...own, branch: "dev" }, "dev", "train")).toBe(false);
    expect(isBatch({ ...own, branch: "batch/epic/x-1" }, "dev", "train")).toBe(false);
    expect(isBatch({ ...own, author: "stranger" }, "dev", "train")).toBe(false);
    expect(isBatch(own, "dev", undefined)).toBe(false);
    // The train never opens a batch of nobody.
    expect(isBatch({ ...own, body: batchBody("dev", "abc", "b1", [], []) }, "dev", "train")).toBe(false);
  });
});

describe("work in turns", () => {
  it("starts the items in order, at most `limit` at once", async () => {
    const started: number[] = [];
    let going = 0;
    let most = 0;
    await inTurns([1, 2, 3, 4, 5, 6, 7], 3, async (n: number) => {
      started.push(n);
      most = Math.max(most, ++going);
      await new Promise((r) => setTimeout(r, 8 - n));
      going--;
    });
    expect(started).toEqual([1, 2, 3, 4, 5, 6, 7]);
    expect(most).toBe(3);
  });

  it("starts nothing after a failure, and throws it once the ones going have ended", async () => {
    const ended: number[] = [];
    const failing = inTurns([1, 2, 3, 4, 5], 2, async (n: number) => {
      if (n === 1) throw new Error("one");
      await new Promise((r) => setTimeout(r, 5));
      ended.push(n);
    });
    await expect(failing).rejects.toThrow("one");
    expect(ended).toEqual([2]);
  });

  it("does nothing for no items", async () => {
    await expect(inTurns([], 4, async () => { throw new Error("never"); })).resolves.toBeUndefined();
  });
});

describe("a run of the train", () => {
  it("takes a pull request with queue:priority and no queue as in the line, first", async () => {
    const repo = fakeRepo();
    for (const n of [31, 32]) repo.add(n);
    repo.add(33, { priorityOnly: true });
    const r = await repo.run();
    expect(repo.members()).toEqual([33, 31, 32]);
    expect(repo.comments.get(33)![0].body).toMatch(new RegExp(`in batch #${r.inFlight}`));

    // Alone in the line it is still a line: the train has something to run.
    const lone = fakeRepo();
    lone.add(41, { priorityOnly: true });
    await lone.run();
    expect(lone.landed).toEqual(["#41"]);
  });

  it("keeps the place of a pull request given queue:priority and then not, since it kept queue all along", async () => {
    const repo = fakeRepo();
    for (const n of [21, 22, 23]) repo.add(n, { ci: running });
    repo.events.get(21)!.push(
      { event: "labeled", label: { name: LABEL.priority }, created_at: "2026-10-08T01:00:00Z" },
      { event: "unlabeled", label: { name: LABEL.priority }, created_at: "2026-10-08T01:05:00Z" },
    );
    await repo.run();
    expect(repo.comments.get(21)![0].body).toMatch(/1st\*\*\. /);
    expect(repo.comments.get(22)![0].body).toMatch(/2nd\*\*\. /);
    expect(repo.comments.get(23)![0].body).toMatch(/3rd\*\*\. /);
  });

  it("boards the twelve oldest green pull requests and tells everyone in line where they are", async () => {
    const repo = fakeRepo();
    const twelve = [11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22];
    for (const n of [...twelve, 23, 24]) repo.add(n);
    const r = await repo.run();
    expect(repo.members()).toEqual(twelve);
    expect(r.inFlight).toBe(repo.batch()!.number);
    expect(repo.comments.get(11)![0].body).toMatch(new RegExp(`in batch #${r.inFlight}`));
    expect(repo.comments.get(23)![0].body).toMatch(/\*\*1st\*\*/);
    expect(repo.comments.get(24)![0].body).toMatch(/\*\*2nd\*\*/);

    repo.runs.set(repo.batch()!.sha, running);
    const again = await repo.run(); // CI still running: nothing moves, and the position comments are not posted again
    expect(again.inFlight).toBe(r.inFlight);
    expect(again.log.join("\n")).not.toMatch(/warning/);
    expect(repo.members()).toEqual(twelve);
    expect(repo.comments.get(23)).toHaveLength(1);
  });

  it("lands a green batch one pull request at a time, each merged by GitHub, closes the batch, and boards the next", async () => {
    const repo = fakeRepo();
    const twelve = [11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22];
    for (const n of [...twelve, 23]) repo.add(n);
    const first = (await repo.run()).inFlight;
    repo.settle();
    const r = await repo.run();
    expect(r.merged).toEqual(twelve);
    expect(repo.landed).toEqual(twelve.map((n) => `#${n}`));
    expect(repo.merges).toEqual(twelve.map((n) => `squash #${n}`)); // in the batch's order, never the rebase merge
    for (const n of twelve) {
      expect(repo.pulls.get(n)).toMatchObject({ open: false, merged: true, labels: [] }); // merged, not closed
      expect(repo.comments.get(n)).toEqual([]); // the position comment goes, and no "Merged via"
      // The title and message of the batch's own commit of it: what CI tested is what `git log` shows.
      expect(repo.squashes.get(n)).toEqual({ title: `fix ${n} (#${n})`, message: `* part one of ${n}\n* part two of ${n}` });
      expect(r.log).toContain(`VERIFIED #${n}: GitHub signed s${n} (verified=true)`);
    }
    // dev holds exactly the files of the batch's last commit, and the batch closes with a comment that lists them.
    expect(repo.trees.get(repo.tips.dev)).toBe(repo.trees.get(repo.pulls.get(first)!.sha));
    expect(repo.pulls.get(first)).toMatchObject({ open: false });
    expect(repo.pulls.get(first)!.merged).toBeUndefined();
    expect(repo.comments.get(first)!.map((c) => c.body)).toEqual([`Merge train: ${twelve.map((n) => `#${n}`).join(" ")} landed on \`dev\`, each with GitHub's squash merge, so this batch closes.`]);
    expect(r.closed).toEqual([]);
    expect(r.log.join("\n")).not.toMatch(/::(warning|error)::/);
    // #23 is next, alone: dev moved under it, so the train rebases its branch instead of opening a batch.
    expect(r.inFlight).toBe(23);
    expect(repo.batch()).toBeUndefined();
    expect(repo.flight()).toEqual([23]);
  });

  it("drops a conflicting pull request with one comment and boards the rest", async () => {
    const repo = fakeRepo();
    for (const n of [11, 12, 13]) repo.add(n);
    repo.conflicts.add(12);
    const r = await repo.run();
    expect(r.dropped).toEqual([12]);
    expect(repo.members()).toEqual([11, 13]);
    expect(repo.pulls.get(12)!.labels).toEqual([LABEL.conflict]);
    expect(repo.comments.get(12)!.map((c) => c.body)).toEqual([expect.stringMatching(/conflicts with `dev`/)]);
  });

  describe("a pull request that merges cleanly onto dev but conflicts with one ahead of it in the batch", () => {
    const waitsFor = (n: number, batch: number | string) =>
      `Merge train: in line for \`dev\`: **1st**. Waiting for the next batch: it merges cleanly onto \`dev\` by itself, but conflicts with #${n} in batch #${batch}, ahead of it (merging \`origin/dev\` into it now changes nothing). Once #${n} is on \`dev\`, it conflicts with \`dev\` and leaves the line with \`queue:conflict\`: then merge \`origin/dev\` into it, push, and add \`queue\` again once CI is green. If batch #${batch} ends without it on \`dev\`, it keeps its place and boards the next batch.`;
    const said = (repo: ReturnType<typeof fakeRepo>, n: number) => repo.comments.get(n)!.map((c) => c.body.replace(/^<!--[^\n]*\n/, ""));

    it("keeps its queue and its place, names the one it conflicts with, and boards right after it lands", async () => {
      // #12 and #11 change the same lines; each is clean against dev (2026-11-06: ghostly#5391 behind #5397).
      const repo = fakeRepo();
      for (const n of [11, 12, 13]) repo.add(n);
      repo.clashes.set(11, [12]);
      repo.clashes.set(12, [11]);
      const r = await repo.run();
      expect(r.dropped).toEqual([]);
      expect(repo.members()).toEqual([11, 13]);
      expect(r.log).toContain("WAIT #12: it conflicts only with #11 ahead of it, so it keeps its place and boards the next batch");
      expect(repo.pulls.get(12)!.labels).toEqual([LABEL.queue]);
      expect(said(repo, 12)).toEqual([waitsFor(11, r.inFlight!)]);
      expect(repo.batch()!.body).toContain("#12 waits for the next batch: it merges cleanly onto `dev` by itself, but conflicts with #11 here.");

      // While the batch's CI runs, the comment still says on whom it waits.
      repo.runs.set(repo.batch()!.sha, running);
      await repo.run();
      expect(said(repo, 12)).toEqual([waitsFor(11, r.inFlight!)]);

      // Green: #11 and #13 land, and #12 goes next, first in line (alone, so rebased onto the new dev).
      repo.settle();
      const landed = await repo.run();
      expect(landed.merged).toEqual([11, 13]);
      expect(landed.inFlight).toBe(12);
      expect(repo.flight()).toEqual([12]);
      expect(repo.pulls.get(12)!.labels).toEqual([LABEL.queue]);
      expect(said(repo, 12)).toEqual([expect.stringMatching(/^Merge train: next into `dev`, alone\./)]);
    });

    it("leaves with queue:conflict and the base's own text when it conflicts with dev once the one ahead landed", async () => {
      const repo = fakeRepo();
      for (const n of [11, 12]) repo.add(n);
      repo.clashes.set(12, [11]);
      const first = await repo.run();
      expect(repo.members()).toEqual([11]);
      expect(repo.pulls.get(12)!.labels).toEqual([LABEL.queue]);
      // Its comment says what comes next, not that it boards once the batch is done (2026-11-13, a real git: with #11
      // on dev, #12 conflicts with dev by construction, since #11 alone was what it conflicted with).
      expect(said(repo, 12)).toEqual([waitsFor(11, first.inFlight!)]);
      // #11 on dev now: #12 conflicts with dev itself, which merging origin/dev into it resolves.
      repo.conflicts.add(12);
      repo.settle();
      const r = await repo.run();
      expect(r.merged).toEqual([11]);
      expect(r.dropped).toEqual([12]);
      expect(repo.pulls.get(12)!.labels).toEqual([LABEL.conflict]);
      expect(repo.comments.get(12)!.map((c) => c.body)).toEqual([
        "Merge train: this pull request conflicts with `dev`, so it left the line. Rebase it onto `origin/dev` (or merge `origin/dev` into it), push, and add `queue` again once CI is green.",
      ]);
    });

    it("names all the ones ahead it conflicts with, and what happens once they land", () => {
      const text = positionText("dev", { number: 12, sha: "a".repeat(40), labels: [LABEL.queue], ci: "success", behind: { batch: 9000, with: [11, 13] } }, 1, null);
      expect(text).toContain("conflicts with #11 #13 in batch #9000, ahead of it (merging `origin/dev` into it now changes nothing). Once they are on `dev`, it conflicts with `dev`");
      expect(text).toContain("If batch #9000 ends without them on `dev`, it keeps its place and boards the next batch.");
    });

    it("lets the one first in line go: queue:priority ahead, the other waits whichever was queued first", async () => {
      const repo = fakeRepo();
      repo.add(11);
      repo.add(12);
      repo.add(13, { priority: true });
      repo.clashes.set(11, [13]);
      repo.clashes.set(13, [11]);
      const r = await repo.run();
      expect(repo.members()).toEqual([13, 12]);
      expect(repo.pulls.get(11)!.labels).toEqual([LABEL.queue]);
      expect(said(repo, 11)).toEqual([waitsFor(13, r.inFlight!)]);
    });

    it("still names the one ahead when the batch is rebuilt on a new tip or split after a red", async () => {
      const repo = fakeRepo();
      for (const n of [11, 12, 13]) repo.add(n);
      repo.clashes.set(12, [11]);
      await repo.run();
      repo.tips.dev = "dev1";
      const rebuilt = await repo.run();
      expect(repo.members()).toEqual([11, 13]);
      expect(said(repo, 12)).toEqual([waitsFor(11, rebuilt.inFlight!)]);

      // Red: the first half (#11) goes alone, #13 after it; #12 still waits on #11.
      repo.settle([13]);
      const split = await repo.run();
      expect(repo.members()).toEqual([11]);
      expect(said(repo, 12)).toEqual([waitsFor(11, split.inFlight!)]);
      expect(repo.pulls.get(12)!.labels).toEqual([LABEL.queue]);
    });
  });

  it("tells a queue:priority pull request it drops that queue:priority came off too, to add it again with queue", async () => {
    const repo = fakeRepo();
    for (const n of [11, 13]) repo.add(n);
    repo.add(12, { priority: true });
    repo.add(14, { priority: true });
    repo.add(15);
    for (const n of [12, 15]) repo.conflicts.add(n);
    repo.missing.add(14);
    const r = await repo.run();
    expect(r.dropped).toEqual([12, 14, 15]);
    expect(repo.members()).toEqual([11, 13]);
    // Taken off with `queue`: back with `queue` alone, the fix for a red `dev` waits behind the batch held for that red.
    expect(repo.pulls.get(12)!.labels).toEqual([LABEL.conflict]);
    expect(repo.pulls.get(14)!.labels).toEqual([LABEL.failed]);
    for (const n of [12, 14]) expect(repo.comments.get(n)![0].body).toMatch(/ It had `queue:priority`, which the train took off with `queue`: add both again, or only `queue` if it no longer goes first\.$/);
    // One without it is told nothing about it.
    expect(repo.comments.get(15)![0].body).not.toMatch(/priority/);
  });

  const conflictSaid = /Waiting: it conflicts with `dev`, and GitHub runs no CI on a pull request until its conflict with the base is resolved; merge `origin\/dev` into it\. It keeps its place until then; after that push it leaves the line and joins it again at the back once it is reviewed and queued\.$/;

  it("says first that a queued pull request that waits conflicts with its base, which GitHub runs no CI on, and keeps it in line", async () => {
    const repo = fakeRepo();
    repo.add(11, { ci: running });
    repo.add(12, { ci: red });
    for (const n of [11, 12]) repo.mergeStates.set(n, ["dirty"]);
    const r = await repo.run();
    expect(repo.pullReads).toEqual([11, 12]);
    expect(repo.comments.get(11)![0].body).toMatch(/1st\*\*\. /);
    expect(repo.comments.get(11)![0].body).toMatch(conflictSaid);
    // Before its red CI too: no re-run starts while it conflicts.
    expect(repo.comments.get(12)![0].body).toMatch(/2nd\*\*\. /);
    expect(repo.comments.get(12)![0].body).toMatch(conflictSaid);
    // Only the reason changes: no label, no drop, and nobody boards.
    for (const n of [11, 12]) expect(repo.pulls.get(n)!.labels).toEqual([LABEL.queue]);
    expect(r.dropped).toEqual([]);
    expect(repo.batch()).toBeUndefined();
  });

  it("asks once more when GitHub has not worked out whether a waiting pull request conflicts yet", async () => {
    const repo = fakeRepo();
    repo.add(11, { ci: running });
    repo.mergeStates.set(11, ["unknown", "dirty"]);
    repo.add(12, { ci: running });
    repo.mergeStates.set(12, ["unknown", "unknown", "dirty"]);
    const pauses: number[] = [];
    await repo.run({ pause: async (ms: number) => void pauses.push(ms) });
    // Both are read at once (`inTurns`), so their reads interleave.
    expect([...repo.pullReads].sort()).toEqual([11, 11, 12, 12]);
    expect(pauses).toEqual([2000, 2000]);
    expect(repo.comments.get(11)![0].body).toMatch(conflictSaid);
    // Still unknown after the second ask: today's reason, and the next run asks again.
    expect(repo.comments.get(12)![0].body).toMatch(/2nd\*\*\. Waiting: CI Success has not passed on its last commit yet\. It keeps its place\.$/);
  });

  it("reads the pull requests in line a few at a time, not one after another", async () => {
    const repo = fakeRepo();
    for (const n of [11, 12, 13, 14, 15, 16]) repo.add(n, { ci: running });
    // Every read of a pull request's events takes a moment: how many are asked at once.
    const events = repo.gh.events;
    let going = 0;
    let most = 0;
    repo.gh.events = async (n: number) => {
      most = Math.max(most, ++going);
      await new Promise((r) => setTimeout(r, 5));
      going--;
      return events(n);
    };
    const log: string[] = [];
    await repo.run({ log });
    expect(most).toBe(READS_AT_ONCE);
    // The same line as one at a time: all six read, each in its place.
    expect(log[0]).toBe("dev: 6 in line, 0 batch(es) open.");
    for (const [i, n] of [11, 12, 13, 14, 15, 16].entries()) expect(repo.comments.get(n)![0].body).toContain(`**${ordinal(i + 1)}**.`);
  });

  it("reads no mergeable state for a pull request that boards, or one that waits on a draft or a hold", async () => {
    const repo = fakeRepo();
    for (const n of [11, 12]) repo.add(n);
    repo.add(13, { ci: running, draft: true });
    for (const n of [11, 12, 13]) repo.mergeStates.set(n, ["dirty"]);
    await repo.run();
    expect(repo.members()).toEqual([11, 12]);
    expect(repo.pullReads).toEqual([]);
    expect(repo.comments.get(13)![0].body).toMatch(/Waiting: it is a draft\. It keeps its place\.$/);
  });

  it("keeps today's reasons for a waiting pull request that does not conflict", async () => {
    const repo = fakeRepo();
    repo.add(11, { ci: running });
    repo.mergeStates.set(11, ["blocked"]);
    repo.add(12, { ci: red });
    repo.mergeStates.set(12, ["clean"]);
    await repo.run();
    expect(repo.pullReads).toEqual([11, 12]);
    expect(repo.comments.get(11)![0].body).toMatch(/1st\*\*\. Waiting: CI Success has not passed on its last commit yet\. It keeps its place\.$/);
    expect(repo.comments.get(12)![0].body).toMatch(/2nd\*\*\. Waiting: CI Success is red on its last commit\. A re-run/);
  });

  it("drops a pull request git cannot fetch with queue:failed and one comment, and boards the rest (2026-10-19: one stopped the line)", async () => {
    const repo = fakeRepo();
    for (const n of [11, 12, 13]) repo.add(n);
    repo.missing.add(12);
    const r = await repo.run();
    expect(r.dropped).toEqual([12]);
    expect(repo.members()).toEqual([11, 13]);
    expect(repo.pulls.get(12)!.labels).toEqual([LABEL.failed]);
    expect(repo.comments.get(12)!.map((c) => c.body)).toEqual([expect.stringMatching(/could not fetch its head/)]);
    // Its step back into line is `queue` again: the drop took `queue` off, so removing `queue:failed` alone leaves it out.
    expect(repo.comments.get(12)![0].body).toMatch(/add `queue` again[^.]*\(the train takes `queue:failed` off\)\.$/);
  });

  it("finds the culprit of a red batch by halves, and lands everyone else", async () => {
    const repo = fakeRepo();
    for (const n of [11, 12, 13, 14]) repo.add(n);
    await repo.run();
    const seen: number[][] = [repo.flight()];
    for (let i = 0; i < 10 && repo.flight().length; i++) {
      repo.settle([13]);
      await repo.run();
      seen.push(repo.flight());
    }
    // [13] alone is red twice (one rerun for a flake) before it is called the culprit; [14], last, goes alone.
    expect(seen).toEqual([[11, 12, 13, 14], [11, 12], [13, 14], [13], [13], [14], []]);
    expect(repo.landed).toEqual(["#11", "#12", "#14"]);
    expect(repo.pulls.get(13)!.labels).toEqual([LABEL.failed]);
    expect(repo.comments.get(13)!.at(-1)!.body).toMatch(/failed twice in a batch with only this pull request on `dev`/);
    // Which job to open, linked to its log: the batch's page is one more step away, and CI Success alone says nothing.
    expect(repo.comments.get(13)!.at(-1)!.body).toContain(`; red: [\`Frontend lint and types\`](${LINT_LOG})). Fix it,`);
  });

  it("boards ready pull requests on a green fast tier while their own full CI runs, and cancels those runs", async () => {
    const repo = fakeRepo();
    for (const n of [11, 12, 13]) {
      repo.add(n, { ci: running });
      repo.drafts.set(`h${n}`, fastGreen);
      repo.going.set(`h${n}`, [100 + n]);
    }
    repo.add(14); // CI Success green already: nothing of its own to cancel
    const r = await repo.run();
    expect(repo.members()).toEqual([11, 12, 13, 14]);
    expect(repo.cancelled).toEqual([111, 112, 113]);
    expect(r.log).toContain("CANCEL #11: its own CI run 111 (the batch's CI is its gate)");
    // `gh pr checks` lists a cancelled job as "fail": the comment says these are not failures, so nobody pushes for them.
    for (const n of [11, 12, 13]) expect(repo.comments.get(n)!.at(-1)!.body).toMatch(/the train cancels that run if it is still going\. Cancelled checks here are not failures/);
    expect(repo.comments.get(14)!.at(-1)!.body).not.toMatch(/cancel/i);
    // The batch's own CI is the gate: nothing lands until it is green.
    expect(repo.landed).toEqual([]);
    repo.settle();
    await repo.run();
    expect(repo.landed).toEqual(["#11", "#12", "#13", "#14"]);
  });

  it("cancels the own full CI of a pull request waiting in line once its head is behind the base and its fast tier is green", async () => {
    const repo = fakeRepo();
    for (const n of [11, 12]) repo.add(n);
    await repo.run();
    expect(repo.members()).toEqual([11, 12]);
    // In line behind the batch in flight, each with its own full CI still going.
    repo.add(13, { ci: running, behind: true }); // behind dev, fast tier green: that run can never be the one it lands on
    repo.add(14, { ci: running }); // holds dev's tip: alone, it may land at this head on that run
    repo.add(15, { ci: running, behind: true }); // no fast tier: without that run it could not board
    repo.add(16, { ci: running, behind: true, draft: true }); // a draft's run is its fast tier
    for (const n of [13, 14, 16]) repo.drafts.set(`h${n}`, fastGreen);
    for (const n of [13, 14, 15, 16]) repo.going.set(`h${n}`, [100 + n]);
    const r = await repo.run();
    expect(repo.members()).toEqual([11, 12]);
    expect(repo.cancelled).toEqual([113]);
    expect(r.log).toContain("CANCEL #13: its own CI run 113 (its head is behind `dev`: it lands on a batch's CI or on a rebase's)");
    const said = (n: number) => repo.comments.get(n)!.at(-1)!.body;
    expect(said(13)).toMatch(/1st\*\*\. It can board on its fast tier .*the train cancels its own full CI run.* Cancelled checks here are not failures/);
    expect(said(14)).toMatch(/Cancelled checks here are not failures/);
    // Its full run is what lets #15 board, and a draft's run is not cancelled: neither is told so.
    for (const n of [15, 16]) expect(said(n)).not.toMatch(/cancel/i);
    // Its place holds, and it boards the next batch on its fast tier.
    repo.settle();
    await repo.run();
    expect(repo.landed).toEqual(["#11", "#12"]);
    expect(repo.members()).toContain(13);
  });

  it("keeps a failed read of whether a waiting pull request is behind from stopping the train", async () => {
    const repo = fakeRepo();
    for (const n of [11, 12]) repo.add(n);
    await repo.run();
    repo.add(13, { ci: running, behind: true });
    repo.drafts.set("h13", fastGreen);
    repo.going.set("h13", [113]);
    repo.gh.behindBy = async () => Promise.reject(new Error("GET compare: HTTP 502"));
    const r = await repo.run();
    expect(repo.cancelled).toEqual([]);
    expect(r.log).toContain("::warning::Could not tell whether #13 is behind `dev`: GET compare: HTTP 502");
    expect(r.inFlight).toBe(repo.batch()!.number);
  });

  it("does not board a pull request whose fast tier is red or missing on its head, or green only on an older commit", async () => {
    const repo = fakeRepo();
    for (const n of [11, 12, 13, 14, 15]) repo.add(n, { ci: running });
    repo.drafts.set("h11", fastRed);
    repo.drafts.set("h13", fastGreen);
    repo.drafts.set("h12-older", fastGreen); // #12's head is h12: a green fast tier elsewhere does not count
    repo.drafts.set("h15", fastGreen);
    repo.going.set("h11", [111]);
    const r = await repo.run();
    expect(repo.members()).toEqual([13, 15]);
    expect(repo.cancelled).toEqual([]);
    expect(repo.comments.get(11)![0].body).toMatch(/1st\*\*\. Waiting: CI Success \(draft\) is red/);
    expect(repo.comments.get(12)![0].body).toMatch(/2nd\*\*\. Waiting: CI Success has not passed/);
    expect(repo.comments.get(14)![0].body).toMatch(/3rd\*\*\. Waiting: CI Success has not passed/);
    expect(r.dropped).toEqual([]);
  });

  it("boards without cancelling, and says so once, when the token may not cancel workflow runs", async () => {
    const repo = fakeRepo();
    repo.cancelAccess.denied = "HTTP 403 Resource not accessible by integration";
    for (const n of [11, 12]) {
      repo.add(n, { ci: running });
      repo.drafts.set(`h${n}`, fastGreen);
      repo.going.set(`h${n}`, [100 + n]);
    }
    const r = await repo.run();
    expect(repo.members()).toEqual([11, 12]);
    expect(repo.cancelled).toEqual([]);
    expect(r.log.filter((l) => l.startsWith("Not cancelling"))).toEqual([
      `Not cancelling the boarded pull requests' own CI: this token may not cancel workflow runs (HTTP 403 Resource not accessible by integration); it needs "Actions: write".`,
    ]);
    expect(r.log.join("\n")).not.toMatch(/::(warning|error)::/);
  });

  it("keeps a failed cancel from stopping the train", async () => {
    const repo = fakeRepo();
    repo.gh.cancelCi = async () => Promise.reject(new Error("POST cancel of run 1: HTTP 500"));
    for (const n of [11, 12]) {
      repo.add(n, { ci: running });
      repo.drafts.set(`h${n}`, fastGreen);
    }
    const r = await repo.run();
    expect(repo.members()).toEqual([11, 12]);
    expect(r.log).toContain("::warning::Could not cancel #11's own CI: POST cancel of run 1: HTTP 500");
  });

  it("finds the culprit of a red batch boarded on fast tiers by the same halves", async () => {
    const repo = fakeRepo();
    for (const n of [11, 12, 13, 14]) {
      repo.add(n, { ci: running });
      repo.drafts.set(`h${n}`, fastGreen);
    }
    await repo.run();
    const seen: number[][] = [repo.flight()];
    for (let i = 0; i < 10 && repo.flight().length; i++) {
      repo.settle([13]);
      await repo.run();
      seen.push(repo.flight());
    }
    expect(seen).toEqual([[11, 12, 13, 14], [11, 12], [13, 14], [13], [13], [14], []]);
    expect(repo.landed).toEqual(["#11", "#12", "#14"]);
    expect(repo.pulls.get(13)!.labels).toEqual([LABEL.failed]);
  });

  it("never lets a newer pull request overtake an older one (FIFO)", async () => {
    const repo = fakeRepo();
    // Numbers out of order: the time each got `queue` decides, as with #1488 behind newer, faster pull requests.
    for (const n of [1488, 1501, 1490, 1477, 1503, 1495, 1499]) repo.add(n);
    await repo.run();
    for (let i = 0; i < 6; i++) {
      repo.add(1600 + i); // more arrive while the train runs
      repo.settle();
      await repo.run();
    }
    for (let i = 0; i < 10 && repo.flight().length; i++) {
      repo.settle();
      await repo.run();
    }
    expect(repo.landed).toEqual(["#1488", "#1501", "#1490", "#1477", "#1503", "#1495", "#1499", ...[0, 1, 2, 3, 4, 5].map((i) => `#${1600 + i}`)]);
  });

  it("lets a waiting pull request keep its place: it boards ahead of newer ones once green", async () => {
    const repo = fakeRepo();
    repo.add(1, { ci: red });
    repo.add(2);
    await repo.run();
    expect(repo.landed).toEqual(["#2"]); // alone, up to date and green: merged at once
    expect(repo.comments.get(1)![0].body).toMatch(/1st\*\*\. Waiting: CI Success is red/);
    repo.add(3);
    repo.runs.set("h1", green);
    repo.settle();
    await repo.run();
    expect(repo.members()).toEqual([1, 3]);
  });

  it("tells a red one what its fix costs: a re-run keeps its place, a pushed fix takes it out of the line", async () => {
    const repo = fakeRepo();
    repo.add(1, { ci: red });
    await repo.run();
    const said = repo.comments.get(1)![0].body;
    expect(said).toMatch(/1st\*\*\. Waiting: CI Success is red on its last commit\. A re-run of a failed job keeps its place; after a pushed fix it leaves the line and joins it again at the back once it is reviewed and queued\.$/);
    expect(said).not.toMatch(/It keeps its place/);
    // It follows the advice: the push drops it, as the comment said.
    repo.pulls.get(1)!.sha = "h1b";
    expect((await repo.run()).dropped).toEqual([1]);
  });

  it("says no fix that needs a push or a new pull request keeps the place", () => {
    const pr = (extra = {}) => ({ number: 1, ci: "pending", draft: false, fork: false, sha: "h1", ...extra });
    const cases = [
      pr({ shared: [{ number: 2, base: "epic/x" }] }),
      pr({ retargeted: true }),
      pr({ unread: "events" }),
      pr({ crowded: true }),
    ];
    for (const p of cases) {
      const said = positionText("dev", p, 2, null);
      expect(said).toMatch(/joins (it|the line) again at the back once it is reviewed and queued\)?\.$/);
      expect(said).not.toMatch(/It keeps its place/);
    }
    // A wait whose way out needs no push still keeps its place.
    expect(positionText("dev", pr({ draft: true }), 2, null)).toMatch(/Waiting: it is a draft\. It keeps its place\.$/);
    expect(positionText("dev", pr({ misplanned: true }), 2, null)).toMatch(/close and reopen it for a new run \(re-running that run plans it the same way again\)\. It keeps its place\.$/);
  });

  it("tells a fork's pull request that the train never lands it, and what does, not that it keeps its place", () => {
    const fork = { number: 1, ci: "success", draft: false, fork: true, sha: "h1" };
    const lands = "it comes from a fork, which the train never lands: a maintainer lands it by hand (take `queue` off first), or it is opened again from a branch of this repository";
    expect(waiting(fork)).toBe(lands);
    const said = positionText("dev", fork, 2, null);
    expect(said).toMatch(/in line for `dev`: \*\*2nd\*\*\. Waiting: it comes from a fork, which the train never lands: .*a branch of this repository\.$/);
    expect(said).not.toMatch(/It keeps its place/);
  });

  it("tells a fork's pull request that the train never lands it whatever else it waits for", () => {
    const start = Date.parse("2026-12-08T03:00:00Z");
    const fork = (extra) => ({ number: 1, ci: "success", draft: false, fork: true, sha: "h1", base: "dev", labels: [LABEL.queue], ...extra });
    const cases = [
      { labels: [LABEL.queue, HOLD] },
      { review: { since: start, until: null } },
      { review: { since: start, until: start + REVIEW_HOLD } },
      { draft: true },
      { conflict: true },
    ];
    for (const extra of cases) {
      expect(waiting(fork(extra))).toMatch(/^it comes from a fork, which the train never lands/);
      expect(positionText("dev", fork(extra), 2, null)).not.toMatch(/It keeps its place|keeps its place|boards once/);
    }
  });

  it("rebuilds a batch on the new tip when the base moved under it", async () => {
    const repo = fakeRepo();
    repo.add(11);
    repo.add(12, { priority: true });
    const first = (await repo.run()).inFlight;
    expect(repo.members()).toEqual([12, 11]);
    repo.tips.dev = "dev1";
    const r = await repo.run();
    expect(r.closed).toEqual([first]);
    expect(repo.members()).toEqual([12, 11]);
    expect(readState(repo.batch()!.body).baseSha).toBe("dev1");
  });

  it("closes a batch whose member changed, and boards the rest", async () => {
    const repo = fakeRepo();
    repo.add(11);
    repo.add(12);
    await repo.run();
    repo.pulls.get(12)!.sha = "h12b"; // a new push: its CI has not run yet
    const r = await repo.run();
    expect(r.dropped).toEqual([12]);
    expect(repo.landed).toEqual(["#11"]); // the rest is #11 alone, still on dev's tip and green
  });

  it("never merges or deletes anything for a mark in a pull request it did not open", async () => {
    const repo = fakeRepo();
    const deleted: string[] = [];
    repo.gh.deleteBranch = async (b: string) => void deleted.push(b);
    const mark = (prs: object[]) => `<!-- merge-train:batch ${JSON.stringify({ base: "dev", baseSha: "dev0", head: "evil", prs, next: [] })} -->`;
    const forged = { title: "x", draft: false, sha: "evil", fork: true, labels: [], createdAt: "", open: true, base: "dev" };
    repo.pulls.set(50, { ...forged, number: 50, body: mark([]), branch: "dev" });
    repo.pulls.set(51, { ...forged, number: 51, body: mark([{ number: 1, sha: "x" }]), branch: "epic/apps-1.2" });
    repo.runs.set("evil", green);
    const r = await repo.run();
    expect(repo.landed).toEqual([]);
    expect(r.closed).toEqual([]);
    expect(deleted).toEqual([]);
  });

  it("never merges a batch branch of this repository that another login opened, nor lets it retire the train's", async () => {
    const repo = fakeRepo();
    repo.add(11);
    repo.add(12);
    const real = (await repo.run()).inFlight;
    const mark = (prs: object[]) => `<!-- merge-train:batch ${JSON.stringify({ base: "dev", baseSha: "dev0", head: "evil", prs, next: [] })} -->`;
    const forged = { title: "x", draft: false, sha: "evil", fork: false, labels: [], createdAt: "", open: true, base: "dev" };
    repo.pulls.set(1, { ...forged, number: 1, body: mark([]), branch: "batch/dev-20261008", author: "stranger" });
    repo.pulls.set(2, { ...forged, number: 2, body: mark([{ number: 11, sha: "h11" }]), branch: "batch/dev-20261009", author: "stranger" });
    repo.runs.set("evil", green);
    const r = await repo.run();
    expect(repo.landed).toEqual([]);
    expect(r.closed).toEqual([]);
    expect(r.inFlight).toBe(real);
    expect(repo.pulls.get(1)!.open && repo.pulls.get(2)!.open).toBe(true);
  });

  /** The queue app's git: GitHub refuses any push whose commits hold one of `changing`'s (no `workflows` permission). */
  const refuseWorkflows = (repo: ReturnType<typeof fakeRepo>, changing: number[]) => {
    const tried: string[] = [];
    const refused = (sha: string, branch: string) => new Error(`Command failed: git push -q --force origin ${sha}:refs/heads/${branch}\n ! [remote rejected]   ${sha} -> ${branch} (refusing to allow a GitHub App to create or update workflow \`.github/workflows/ci.yml\` without \`workflows\` permission)\nerror: failed to push some refs`);
    const push = repo.git.push;
    repo.git.push = async (branch: string, sha: string) => {
      tried.push(branch);
      if (sha.split(":")[1]?.split(",").some((n) => changing.includes(Number(n)))) throw refused(sha, branch);
      return push(branch, sha);
    };
    const pushHead = repo.git.pushHead;
    repo.git.pushHead = async (branch: string, sha: string, expected: string) => {
      tried.push(branch);
      return changing.some((n) => branch === `fix-${n}`) ? { ok: false, message: refused(sha, branch).message } : pushHead(branch, sha, expected);
    };
    return tried;
  };

  it("sends a pull request that changes a workflow and is behind dev to a coordinator, never into a batch's push", async () => {
    // It boarded a batch with others, GitHub refused the batch's push, and it left the line with `queue:failed`: a
    // coordinator found it by chance, updated its branch and landed it by hand.
    const repo = fakeRepo();
    repo.add(11);
    repo.add(12, { behind: true });
    repo.add(13);
    repo.files.set(12, [".github/workflows/ci.yml", "tools/scripts/ci-changes.mjs"]);
    const tried = refuseWorkflows(repo, [12]);
    const r = await repo.run();
    expect(r.dropped).toEqual([12]);
    expect(r.log).toContain("HAND-MERGE #12 (changes a workflow, which this token may not push)");
    expect(tried.filter((b) => b === "fix-12")).toEqual([]);
    expect(repo.members()).toEqual([11, 13]);
    expect(repo.pulls.get(12)!.labels).toEqual([LABEL.handMerge]);
    const said = repo.comments.get(12)!.map((c) => c.body);
    expect(said).toHaveLength(1);
    expect(said[0]).toMatch(/changes a workflow \(\.github\/workflows\/ci\.yml\)/);
    expect(said[0]).toMatch(/`queue:hand-merge`/);
    expect(said[0]).toMatch(/`gh pr update-branch`[^.]*`gh pr merge --squash`[^.]*\(the train takes `queue:hand-merge` off\)\.$/);
  });

  it("sends a pull request behind a workflow change on dev to a coordinator before it boards, so its squash merge is never refused", async () => {
    // After a workflow change landed on dev, every pull request behind it boarded, its batch went green, and GitHub
    // refused its squash merge by the queue app (403): its diff against dev holds dev's newer workflow. Nothing merged
    // for hours, and each left the line as `queue:failed` until a coordinator updated its branch by hand.
    const repo = fakeRepo();
    repo.workflowsAt.sha = repo.tips.dev;
    repo.add(11);
    repo.add(12, { behind: true });
    repo.add(13);
    const r = await repo.run();
    expect(r.dropped).toEqual([12]);
    expect(r.log).toContain("HAND-MERGE #12 (behind a workflow change on `dev`, which this token may not merge)");
    expect(repo.members()).toEqual([11, 13]);
    expect(repo.pulls.get(12)!.labels).toEqual([LABEL.handMerge]);
    const said = repo.comments.get(12)!.map((c) => c.body);
    expect(said).toHaveLength(1);
    expect(said[0]).toMatch(/workflows \(`\.github\/workflows\/`\) changed on `dev` since its branch left it/);
    expect(said[0]).toMatch(/`gh pr update-branch`[^.]*adds `queue` again[^.]*\(the train takes `queue:hand-merge` off\)\.$/);
    repo.settle();
    await repo.run();
    expect(repo.landed).toEqual(["#11", "#13"]);
    expect(repo.merges).toEqual(["squash #11", "squash #13"]);
  });

  it("boards a pull request behind dev whose branch already holds dev's last workflow change", async () => {
    const repo = fakeRepo();
    repo.add(11);
    repo.add(12, { behind: true });
    repo.add(13);
    // dev's last workflow change is older than the commits 12 lacks: its branch holds it.
    repo.workflowsAt.sha = "w1";
    repo.sitsOn.set("h12", "w1");
    for (const n of [11, 13]) repo.sitsOn.set(`h${n}`, "w1");
    const behindBy = repo.gh.behindBy;
    repo.gh.behindBy = async (base: string, head: string) => (base === "w1" ? 0 : behindBy(base, head));
    const r = await repo.run();
    expect(r.dropped).toEqual([]);
    expect(repo.members()).toEqual([11, 12, 13]);
    repo.settle();
    await repo.run();
    expect(repo.landed).toEqual(["#11", "#12", "#13"]);
  });

  it("lands a pull request that changes a workflow alone, with no push, when it is up to date with dev and green", async () => {
    // Up to date and green it needs no push: GitHub's squash merge. In a batch it was pushed, and refused.
    const repo = fakeRepo();
    repo.add(11);
    repo.add(12);
    repo.add(13);
    repo.files.set(12, [".github/workflows/ci.yml"]);
    const tried = refuseWorkflows(repo, [12]);
    const r = await repo.run();
    expect(r.dropped).toEqual([]);
    expect(r.merged).toEqual([12]);
    expect(repo.merges).toEqual(["squash #12"]);
    expect(tried.filter((b) => b === "fix-12")).toEqual([]);
    expect(repo.members()).toEqual([11, 13]);
    expect(repo.pulls.get(12)!.labels).toEqual([]);
  });

  it("keeps a pull request that changes a workflow in line, out of the batch, while its own full CI runs on a head up to date with dev", async () => {
    // The fast tier lets others board: a batch's full CI is their gate. This one lands only on its own.
    const repo = fakeRepo();
    repo.add(11);
    repo.add(12, { ci: running });
    repo.drafts.set("h12", fastGreen);
    repo.add(13);
    repo.files.set(12, [".github/workflows/e2e-full.yml"]);
    refuseWorkflows(repo, [12]);
    const r = await repo.run();
    expect(r.dropped).toEqual([]);
    expect(repo.members()).toEqual([11, 13]);
    expect(repo.pulls.get(12)!.labels).toEqual([LABEL.queue]);
    expect(repo.comments.get(12)!.at(-1)!.body).toMatch(/Waiting: it changes a workflow \(\.github\/workflows\/e2e-full\.yml\)[^.]*never boards a batch: it lands alone once CI Success has passed/);
  });

  it("keeps a pull request that changes a workflow in line while its full CI has not started on a head up to date with dev", async () => {
    // Its CI reads none (the fast tier green, no full run yet): it needs no update, only its own run, so no coordinator.
    const repo = fakeRepo();
    repo.add(11);
    repo.add(12, { ci: [] });
    repo.drafts.set("h12", fastGreen);
    repo.add(13);
    repo.files.set(12, [".github/workflows/e2e-full.yml"]);
    refuseWorkflows(repo, [12]);
    const r = await repo.run();
    expect(r.dropped).toEqual([]);
    expect(repo.members()).toEqual([11, 13]);
    expect(repo.pulls.get(12)!.labels).toEqual([LABEL.queue]);
    expect(repo.comments.get(12)!.at(-1)!.body).toMatch(/Waiting: it changes a workflow \(\.github\/workflows\/e2e-full\.yml\)[^.]*never boards a batch: it lands alone once CI Success has passed on its last commit\. It keeps its place\.$/);
  });

  it("tells a pull request that changes a workflow, waiting on a green full run that does not count, what starts one that does", async () => {
    // Its only full run ran before its base was changed: nothing the train does starts another, so the comment says how.
    const repo = fakeRepo();
    repo.add(12, { ci: [] });
    const before = [...green];
    repo.meta.set(before, { event: "pull_request", head_branch: "fix-12", created_at: "2026-10-07T23:00:00Z" });
    repo.runs.set("h12", before);
    repo.events.get(12)!.unshift({ event: "base_ref_changed", created_at: "2026-10-07T23:30:00Z" });
    repo.drafts.set("h12", fastGreen);
    repo.files.set(12, [".github/workflows/e2e-full.yml"]);
    refuseWorkflows(repo, [12]);
    const r = await repo.run();
    expect(r.dropped).toEqual([]);
    expect(r.merged).toEqual([]);
    expect(repo.pulls.get(12)!.labels).toEqual([LABEL.queue]);
    expect(repo.comments.get(12)!.at(-1)!.body).toMatch(
      /Waiting: it changes a workflow \(\.github\/workflows\/e2e-full\.yml\)[^.]*it lands alone once CI Success has passed on its last commit, and no run there counts yet: its green CI run on its last commit ran before its base was changed; close and reopen it for a run against this base/,
    );
  });

  it("adds to a waiting workflow pull request's reason the hint each run that cannot count already gives, and only that", () => {
    const pr = (extra = {}) => ({ number: 1, ci: "none", fast: "success", draft: false, fork: false, workflows: [".github/workflows/e2e-full.yml"], ...extra });
    const lands = "it changes a workflow (.github/workflows/e2e-full.yml), which the queue app may not push, so it never boards a batch: it lands alone once CI Success has passed on its last commit";
    // No run yet (or one still going): today's words, unchanged.
    expect(waiting(pr())).toBe(lands);
    expect(waiting(pr({ ci: "pending", shared: [] }))).toBe(lands);
    // Each reason a run does not count, in the words the same reason gives a pull request that changes no workflow.
    const reasons = [{ shared: [{ number: 2, base: "epic/x" }] }, { crowded: true }, { retargeted: true }, { misplanned: true }];
    for (const extra of reasons) {
      const plain = waiting({ ...pr(extra), workflows: undefined, fast: "none" });
      expect(plain).not.toMatch(/workflow|has not passed/);
      expect(waiting(pr(extra))).toBe(`${lands}, and no run there counts yet: ${plain}`);
    }
    expect(waiting(pr({ cancelled: true }))).toBe(`${lands}, and no run there counts yet: its full run was cancelled; re-run CI on its last commit`);
    // A run that does not count says more than a cancelled one newer than it: a re-run would not count either.
    expect(waiting(pr({ cancelled: true, retargeted: true }))).toMatch(/counts yet: its green CI run on its last commit ran before its base was changed/);
    // Green on its last commit: it waits for nothing, whatever an older run said.
    for (const extra of [{}, ...reasons, { cancelled: true }]) expect(waiting(pr({ ci: "success", ...extra }))).toBeNull();
    // Red stays red; a pull request that changes no workflow is told nothing new about a cancelled run.
    expect(waiting(pr({ ci: "failure", cancelled: true }))).toMatch(/^CI Success is red/);
    expect(waiting(pr({ cancelled: true, workflows: [], fast: "none" }))).toBe("CI Success has not passed on its last commit yet");
    // Its position comment keeps its place for a re-run, as for a reason that needs no push.
    expect(positionText("dev", { ...pr({ cancelled: true }), sha: "h1" }, 2, null)).toMatch(/re-run CI on its last commit\. It keeps its place\.$/);
  });

  it("lands a hand-merge pull request alone once a coordinator updated it and added queue again, and takes queue:hand-merge off", async () => {
    const repo = fakeRepo();
    repo.add(21, { behind: true });
    repo.files.set(21, [".github/workflows/ci.yml"]);
    const tried = refuseWorkflows(repo, [21]);
    expect((await repo.run()).dropped).toEqual([21]);
    expect(repo.pulls.get(21)!.labels).toEqual([LABEL.handMerge]);
    // The coordinator's `gh pr update-branch` (a token that may push a workflow), CI green on that head, then `queue`.
    Object.assign(repo.pulls.get(21)!, { sha: "h21u" });
    repo.sitsOn.set("h21u", repo.tips.dev);
    repo.runs.set("h21u", green);
    repo.pushed.set("h21u", "2026-10-08T12:00:00Z");
    repo.pulls.get(21)!.labels.push(LABEL.queue);
    repo.events.get(21)!.push({ event: "labeled", label: { name: LABEL.queue }, created_at: "2026-10-09T00:00:00Z" });
    const r = await repo.run();
    expect(r.merged).toEqual([21]);
    expect(repo.landed).toEqual(["#21"]);
    expect(tried).toEqual([]);
    expect(repo.pulls.get(21)!.labels).toEqual([]);
  });

  it("sends a pull request that changes a workflow into an epic to a coordinator, green and up to date too", async () => {
    // An epic lands by a push (a fast-forward), which GitHub refuses for it as well.
    const repo = fakeRepo();
    repo.add(31, { base: "epic/x" });
    repo.files.set(31, [".github/workflows/ci.yml"]);
    const tried = refuseWorkflows(repo, [31]);
    const r = await repo.run({ base: "epic/x" });
    expect(r.dropped).toEqual([31]);
    expect(tried).toEqual([]);
    expect(repo.landed).toEqual([]);
    expect(repo.pulls.get(31)!.labels).toEqual([LABEL.handMerge]);
    expect(repo.comments.get(31)!.at(-1)!.body).toMatch(/cannot land it on `epic\/x`[^]*A coordinator lands it into `epic\/x` by hand/);
  });

  it("still takes the run's error for a batch's push refused for any other reason", async () => {
    const repo = fakeRepo();
    repo.add(11);
    repo.add(12);
    repo.add(13);
    repo.git.push = async () => { throw new Error("Command failed: git push\nfatal: unable to access"); };
    await expect(repo.run()).rejects.toThrow(/unable to access/);
  });

  it("drops a conflicting pull request once when the batch's push is then refused for a workflow", async () => {
    // The batch is built again without the one that changes a workflow: built from the whole line, the one that
    // conflicted was dropped a second time, with a second comment and its labels taken off again.
    const repo = fakeRepo();
    for (const n of [11, 12, 13, 14]) repo.add(n);
    repo.conflicts.add(13);
    // One that lists a workflow never boards: here GitHub lists no files for it (3000 or more).
    repo.files.set(12, null);
    const push = repo.git.push;
    repo.git.push = async (branch: string, sha: string) => {
      if (sha.split(":")[1]?.split(",").includes("12")) throw new Error("! [remote rejected] (refusing to allow a GitHub App to create or update workflow `.github/workflows/ci.yml` without `workflows` permission)");
      return push(branch, sha);
    };
    const r = await repo.run();
    expect(repo.members()).toEqual([11, 14]);
    expect(r.dropped).toEqual([13, 12]);
    expect(r.log.filter((line: string) => line.startsWith("DROP #13"))).toHaveLength(1);
    expect(repo.comments.get(13)).toHaveLength(1);
  });

  it("takes out a pull request whose files GitHub does not list when the batch's push is refused for a workflow", async () => {
    // GitHub lists no files for a pull request of 3000 or more: every run threw on the list it could not read, and the
    // line waited behind it. One that lists a workflow leaves first (before boarding); the unlisted one only when the
    // push is refused.
    const repo = fakeRepo();
    repo.add(11);
    repo.add(12);
    repo.add(13);
    repo.add(14, { behind: true });
    repo.files.set(12, null);
    repo.files.set(14, [".github/workflows/ci.yml"]);
    const push = repo.git.push;
    repo.git.push = async (branch: string, sha: string) => {
      const aboard = sha.split(":")[1]?.split(",") ?? [];
      if (aboard.includes("12") || aboard.includes("14")) throw new Error(`! [remote rejected] (refusing to allow a GitHub App to create or update workflow \`.github/workflows/big.yml\` without \`workflows\` permission)`);
      return push(branch, sha);
    };
    const r = await repo.run();
    expect(repo.members()).toEqual([11, 13]);
    expect(r.dropped).toEqual([14, 12]);
    expect(repo.pulls.get(12)!.labels).toEqual([LABEL.handMerge]);
    expect(repo.pulls.get(14)!.labels).toEqual([LABEL.handMerge]);
    expect(repo.comments.get(12)!.at(-1)!.body).toMatch(/changes a workflow \(\.github\/workflows\/big\.yml\)/);
    expect(repo.comments.get(14)!.at(-1)!.body).toMatch(/changes a workflow \(\.github\/workflows\/ci\.yml\)/);
  });

  it("tells pull requests whose files GitHub does not list that it cannot tell which one changes the refused workflow", async () => {
    // Two aboard with no file list and the push refused: both leave, but only one (or neither alone) changes the
    // workflow. Each was told it changes it and lands by hand, which is false for at least one of them.
    const repo = fakeRepo();
    for (const n of [11, 12, 13]) repo.add(n);
    repo.files.set(12, null);
    repo.files.set(13, null);
    const push = repo.git.push;
    repo.git.push = async (branch: string, sha: string) => {
      if ((sha.split(":")[1]?.split(",") ?? []).includes("13")) throw new Error("! [remote rejected] (refusing to allow a GitHub App to create or update workflow `.github/workflows/big.yml` without `workflows` permission)");
      return push(branch, sha);
    };
    const r = await repo.run();
    expect(repo.members()).toEqual([11]);
    expect(r.dropped).toEqual([12, 13]);
    for (const [n, other] of [[12, 13], [13, 12]]) {
      const body = repo.comments.get(n)!.at(-1)!.body;
      expect(repo.pulls.get(n)!.labels).toEqual([LABEL.failed]);
      expect(body).not.toMatch(/this pull request changes a workflow/);
      expect(body).not.toMatch(/lands by hand/);
      expect(body).toMatch(/GitHub lists no files for this pull request/);
      expect(body).toContain("`.github/workflows/big.yml`");
      expect(body).toContain(`#${other}`);
      expect(body).toMatch(/add `queue` again[^.]*\(the train takes `queue:failed` off\)\.$/);
    }
  });

  it("brings pull requests whose files GitHub does not list back one at a time, so following their comments ends", async () => {
    // Each was told to add `queue` again "once the others are out of the line", which they were at once: all of them
    // came back together, boarded together and left together again, with the same comment, run after run.
    const repo = fakeRepo();
    for (const n of [11, 14, 12, 13]) repo.add(n);
    for (const n of [12, 13, 14]) repo.files.set(n, null);
    const refused = "! [remote rejected] (refusing to allow a GitHub App to create or update workflow `.github/workflows/big.yml` without `workflows` permission)";
    const push = repo.git.push;
    repo.git.push = async (branch: string, sha: string) => {
      if ((sha.split(":")[1]?.split(",") ?? []).includes("13")) throw new Error(refused);
      return push(branch, sha);
    };
    // Alone, the train rebases it and pushes its branch: GitHub refuses that push too.
    const pushHead = repo.git.pushHead;
    repo.git.pushHead = async (branch: string, sha: string, expected: string) => (branch === "fix-13" ? { ok: false, message: refused } : pushHead(branch, sha, expected));
    expect((await repo.run()).dropped).toEqual([14, 12, 13]);
    repo.settle();
    await repo.run();
    expect(repo.landed).toEqual(["#11"]);
    const told = (n: number) => repo.comments.get(n)!.at(-1)!.body;
    expect(told(12)).toMatch(/GitHub lists no files for this pull request \(it changes 3000 files or more, or none\)/);
    expect(told(12)).toMatch(/one at a time, in number order[^.]*: add `queue` again now, before the others,/);
    expect(told(13)).toMatch(/: once #12 has landed, left the line again or is not coming back, add `queue` again,/);
    expect(told(14)).toMatch(/: once #13 has landed, left the line again or is not coming back, add `queue` again,/);
    // Each does what its comment says, in turn: the two that change no workflow land, and the one that does leaves alone.
    let at = 0;
    const requeue = (n: number) => {
      repo.pulls.get(n)!.labels.push(LABEL.queue);
      repo.events.get(n)!.push({ event: "labeled", label: { name: LABEL.queue }, created_at: `2026-10-09T00:00:0${at++}Z` });
    };
    for (const n of [12, 13, 14]) {
      requeue(n);
      const r = await repo.run();
      if (n === 13) {
        expect(r.dropped).toEqual([13]);
        expect(told(13)).toMatch(/this pull request changes a workflow \(\.github\/workflows\/big\.yml\)/);
        continue;
      }
      expect(r.dropped).toEqual([]);
      repo.settle();
      await repo.run();
    }
    expect(repo.landed).toEqual(["#11", "#12", "#14"]);
  });

  it("quotes no mark from a workflow's file name, and takes no comment of its own but a position comment as one", async () => {
    // A file name can hold the train's marks: quoted as is in the drop comment, the train's own comment then read as
    // #12's position comment, naming a head pushed later, and one still in line (queue:priority added during that run)
    // landed on a head nobody reviewed.
    const repo = fakeRepo();
    repo.add(11);
    repo.add(12, { priority: true, behind: true });
    repo.add(13);
    const planted = ".github/workflows/<!-- merge-train:position --><!-- merge-train:head h12later -->.yml";
    repo.files.set(12, [planted]);
    const push = repo.git.push;
    repo.git.push = async (branch: string, sha: string) => {
      if (sha.split(":")[1]?.split(",").includes("12")) throw new Error(`! [remote rejected] (refusing to allow a GitHub App to create or update workflow \`${planted}\` without \`workflows\` permission)`);
      return push(branch, sha);
    };
    expect((await repo.run()).dropped).toEqual([12]);
    const said = repo.comments.get(12)!.at(-1)!.body;
    expect(said).toMatch(/changes a workflow \(\.github\/workflows\/&lt;!-- merge-train:position -->&lt;!-- merge-train:head h12later -->\.yml\)/);
    expect(said).not.toContain("<!--");
    // queue:priority added again while that run went on; then the head the name named is pushed, after it.
    repo.pulls.get(12)!.labels.push(LABEL.priority);
    repo.events.get(12)!.push({ event: "labeled", label: { name: LABEL.priority }, created_at: "2026-10-08T01:00:00Z" });
    repo.pulls.get(12)!.sha = "h12later";
    repo.runs.set("h12later", green);
    repo.pushed.set("h12later", "2026-10-08T02:00:00Z");
    repo.files.set(12, ["README.md"]);
    // Even a train comment that holds the marks past its start (as an unescaped one did) is not a position comment.
    repo.comments.get(12)!.at(-1)!.body = `Merge train: this pull request changes a workflow (${planted}), …`;
    const r = await repo.run();
    expect(r.dropped).toEqual([12]);
    expect(r.log.join("\n")).toMatch(/DROP #12 \(head pushed after it was queued\)/);
    expect(repo.landed).not.toContain("#12");
  });

  it("closes a batch whose branch got a commit the train did not build", async () => {
    const repo = fakeRepo();
    repo.add(11);
    repo.add(12);
    const first = (await repo.run()).inFlight;
    repo.pulls.get(first)!.sha = "pushed-by-hand";
    repo.runs.set("pushed-by-hand", green);
    const r = await repo.run();
    expect(repo.landed).toEqual([]);
    expect(r.closed).toEqual([first]);
    expect(repo.members()).toEqual([11, 12]);
  });

  it("drops an epic's umbrella from the line instead of squashing it", async () => {
    const repo = fakeRepo();
    repo.add(60);
    repo.add(61);
    repo.pulls.get(60)!.branch = "epic/apps-1.2";
    const r = await repo.run();
    expect(r.dropped).toEqual([60]);
    expect(repo.landed).toEqual(["#61"]);
    expect(repo.pulls.get(60)!.labels).toEqual([]);
    expect(repo.comments.get(60)!.map((c) => c.body)).toEqual([expect.stringMatching(/merge commit/)]);
  });

  // A squash would drop `main` as a parent, so the next `dev` → `main` merge would conflict over everything (1.1.7).
  it.each(["chore/back-merge-1.1.7", "release/1.2.1"])("drops %s from the line instead of squashing it", async (branch) => {
    const repo = fakeRepo();
    repo.add(60);
    repo.add(61);
    repo.pulls.get(60)!.branch = branch;
    const r = await repo.run();
    expect(r.dropped).toEqual([60]);
    expect(repo.landed).toEqual(["#61"]);
    expect(repo.pulls.get(60)!.labels).toEqual([]);
    expect(repo.comments.get(60)!.map((c) => c.body)).toEqual([expect.stringMatching(/merge commit/)]);
  });

  it("drops an already-landed pull request without calling it a conflict", async () => {
    const repo = fakeRepo();
    repo.add(11);
    repo.add(12);
    const build = repo.git.build;
    repo.git.build = async (base: string, prs: Pr[]) => {
      const r = await build(base, prs.filter((p) => p.number !== 12));
      return { ...r, dropped: [...r.dropped, ...(prs.some((p) => p.number === 12) ? [{ number: 12, reason: "empty" }] : [])] };
    };
    await repo.run();
    expect(repo.pulls.get(12)!.labels).toEqual([]);
    expect(repo.comments.get(12)!.map((c) => c.body)).toEqual([expect.stringMatching(/no changes left/)]);
  });

  it("refuses a base that is not dev or an epic", async () => {
    await expect(fakeRepo().run({ base: "dev/../../x" })).rejects.toThrow(/Not a train base/);
  });

  it("blames nobody while the base itself is red, and goes on once it is green", async () => {
    const repo = fakeRepo();
    for (const n of [11, 12]) repo.add(n);
    repo.add(13, { ci: [] }); // no CI yet: it stays in line behind the batch
    await repo.run();
    repo.runs.set("dev0", red);
    repo.settle([11, 12]);
    const held = await repo.run();
    expect(held.log.join("\n")).toMatch(/HOLD .*itself is red/);
    expect(held.failed).toEqual([]);
    expect(repo.members()).toEqual([11, 12]);
    // Everyone in line is told why nothing moves, not "waiting for its CI" under a batch that is already red.
    for (const n of [11, 12, 13]) expect(repo.comments.get(n)!.at(-1)!.body).toMatch(/on hold: CI Success on `dev` itself is red/);
    expect(repo.comments.get(11)!.at(-1)!.body).not.toMatch(/waiting for its CI/);
    repo.runs.set("dev0", green);
    await repo.run();
    expect(repo.members()).toEqual([11]); // now it bisects
    for (const n of [11, 12, 13]) expect(repo.comments.get(n)!.at(-1)!.body).not.toMatch(/on hold/);
  });

  it("tries a single red pull request once more before failing it (a flake lands)", async () => {
    const repo = fakeRepo();
    repo.add(11);
    repo.add(12);
    await repo.run();
    repo.settle([11]);
    await repo.run(); // red: [11] first, [12] after it
    repo.settle([11]);
    await repo.run();
    expect(readState(repo.batch()!.body)).toMatchObject({ prs: [{ number: 11 }], retried: true });
    repo.settle();
    await repo.run();
    expect(repo.landed).toEqual(["#11"]);
  });

  it("trusts only its own position comments: a planted mark neither drops a pull request nor vouches for a head", async () => {
    const repo = fakeRepo();
    const plant = (n: number, head: string) => repo.comments.set(n, [{ id: 900 + n, body: `<!-- merge-train:position --><!-- merge-train:head ${head} -->`, user: { login: "stranger" } }]);
    repo.add(11);
    plant(11, "0000000"); // would read as "new commits since queued"
    repo.add(12);
    plant(12, "h12later"); // would pre-approve a head nobody reviewed
    const r = await repo.run();
    expect(r.dropped).toEqual([]);
    expect(repo.members()).toEqual([11, 12]);
    for (const n of [11, 12]) expect(repo.comments.get(n)![0].user!.login).toBe("stranger"); // never deleted by the train
    repo.pulls.get(12)!.sha = "h12later";
    repo.runs.set("h12later", green);
    const again = await repo.run();
    expect(again.dropped).toEqual([12]); // the train's own record (h12) counts, not the planted one
  });

  it("trusts the marks of its position comment only while it wrote it last: edited by another login, the pull request counts as queued again", async () => {
    const repo = fakeRepo();
    repo.add(11, { ci: red }); // waits in line, so its position comment records h11
    await repo.run();
    // An account that may edit any comment pushes a head nobody reviewed, and edits the train's comment to vouch for it.
    repo.pulls.get(11)!.sha = "h11b";
    repo.runs.set("h11b", green);
    repo.pushed.set("h11b", "2026-10-08T00:05:00Z");
    const c = repo.comments.get(11)![0];
    Object.assign(c, { body: c.body.replace("merge-train:head h11 ", "merge-train:head h11b "), editor: "admin" });
    const r = await repo.run();
    expect(r.dropped).toEqual([11]);
    expect(r.log).toContain("#11: its position comment was last edited by admin, so its marks do not count.");
    expect(repo.landed).toEqual([]);
    expect(repo.comments.get(11)!.map((x) => x.body)).toEqual([expect.stringMatching(/h11b was pushed after `queue` was added/)]);
  });

  it("rewrites a position comment another login edited, and trusts it again once it wrote it", async () => {
    const repo = fakeRepo();
    repo.add(11, { ci: red });
    await repo.run();
    const c = repo.comments.get(11)![0];
    Object.assign(c, { body: c.body.replace("merge-train:head h11 ", "merge-train:head 0000000 "), editor: "admin" }); // would read as new commits
    expect((await repo.run()).dropped).toEqual([]);
    expect(repo.comments.get(11)).toHaveLength(1);
    expect(repo.comments.get(11)![0]).toMatchObject({ editor: "train", body: expect.stringMatching(/merge-train:head h11 /) });
    repo.pulls.get(11)!.sha = "h11c"; // the train's own record counts again
    repo.runs.set("h11c", green);
    expect((await repo.run()).dropped).toEqual([11]);
  });

  it("does not land a head that another login's edit of its alone mark names", async () => {
    const repo = fakeRepo();
    repo.add(11, { behind: true });
    await repo.run();
    expect(repo.alone(11)).toMatchObject({ baseSha: "dev0" });
    // A push of an unreviewed head that sits on dev's tip and is green, and the alone mark edited to name it.
    repo.pulls.get(11)!.sha = "h11x";
    repo.runs.set("h11x", green);
    repo.sitsOn.set("h11x", "dev0");
    repo.pushed.set("h11x", "2026-10-08T00:05:00Z");
    const c = repo.comments.get(11)![0];
    Object.assign(c, { body: c.body.replace(/"sha":"[^"]+"/, '"sha":"h11x"'), editor: "admin" });
    const r = await repo.run();
    expect(repo.landed).toEqual([]);
    expect(r.dropped).toEqual([11]);
  });

  it("needs its own login", async () => {
    await expect(fakeRepo().run({ login: "" })).rejects.toThrow(/own login/);
  });

  it("drops a pull request that got new commits after it was queued: queue vouches for the reviewed head", async () => {
    const repo = fakeRepo();
    repo.add(11, { ci: red }); // waits in line, so its position comment records h11
    await repo.run();
    expect(repo.comments.get(11)![0].body).toMatch(/merge-train:head h11 /);
    repo.pulls.get(11)!.sha = "abc123def";
    repo.runs.set("abc123def", green);
    const r = await repo.run();
    expect(r.dropped).toEqual([11]);
    expect(repo.pulls.get(11)!.labels).toEqual([]);
    expect(repo.comments.get(11)!.map((c) => c.body)).toEqual([expect.stringMatching(/new commits after it was queued/)]);
    expect(repo.batch()).toBeUndefined();
  });

  it("drops a pull request whose head was pushed after it got queue, before the train first saw it", async () => {
    const repo = fakeRepo();
    repo.add(11); // queue added at 2026-10-08T00:00:00Z
    repo.add(12);
    repo.pulls.get(11)!.sha = "h11b";
    repo.runs.set("h11b", green);
    repo.pushed.set("h11b", "2026-10-08T00:05:00Z");
    const r = await repo.run();
    expect(r.dropped).toEqual([11]);
    expect(repo.pulls.get(11)!.labels).toEqual([]);
    expect(repo.comments.get(11)!.map((c) => c.body)).toEqual([expect.stringMatching(/new commits after it was queued \(h11b was pushed after `queue` was added\)/)]);
    expect(repo.landed).toEqual(["#12"]); // alone, on dev's tip and green
  });

  it("lets a queue added again after a push vouch for the new head: the position comment from before it is stale", async () => {
    const repo = fakeRepo();
    repo.add(11, { ci: red }); // waits in line, so its position comment records h11
    await repo.run();
    repo.comments.get(11)![0] = { ...repo.comments.get(11)![0], updated_at: "2026-10-08T00:00:30Z" } as never;
    repo.pulls.get(11)!.labels = []; // queue taken off with no event the train reads (past the repository's newest page): its comment stays
    expect((await repo.run()).dropped).toEqual([]);
    repo.pulls.get(11)!.sha = "h11b"; // a fix pushed, reviewed, and queue added again
    repo.runs.set("h11b", green);
    repo.pushed.set("h11b", "2026-10-08T00:05:00Z");
    repo.pulls.get(11)!.labels = [LABEL.queue];
    const events = await repo.gh.events(11);
    events.push({ event: "unlabeled", label: { name: LABEL.queue }, created_at: "2026-10-08T00:01:00Z" }, { event: "labeled", label: { name: LABEL.queue }, created_at: "2026-10-08T00:10:00Z" });
    const r = await repo.run();
    expect(r.dropped).toEqual([]);
    expect(repo.comments.get(11)).toHaveLength(1); // the stale comment is rewritten, not joined by a second one
    expect(repo.comments.get(11)![0].body).toMatch(/merge-train:head h11b /);
  });

  it("still drops a pull request pushed to after queue was added again over a stale position comment", async () => {
    const repo = fakeRepo();
    repo.add(11, { ci: red });
    await repo.run();
    repo.comments.get(11)![0] = { ...repo.comments.get(11)![0], updated_at: "2026-10-08T00:00:30Z" } as never;
    (await repo.gh.events(11)).push({ event: "labeled", label: { name: LABEL.queue }, created_at: "2026-10-08T00:10:00Z" });
    repo.pulls.get(11)!.sha = "h11c";
    repo.runs.set("h11c", green);
    repo.pushed.set("h11c", "2026-10-08T00:15:00Z");
    const r = await repo.run();
    expect(r.dropped).toEqual([11]);
    expect(repo.comments.get(11)!.map((c) => c.body)).toEqual([expect.stringMatching(/h11c was pushed after `queue` was added/)]);
  });

  it("drops a pull request pushed to after it was queued when queue:priority is added later: only queue vouches", async () => {
    const repo = fakeRepo();
    repo.add(11, { ci: red }); // waits in line, so its position comment records h11
    await repo.run();
    repo.comments.get(11)![0] = { ...repo.comments.get(11)![0], updated_at: "2026-10-08T00:00:30Z" } as never;
    repo.pulls.get(11)!.sha = "h11b"; // pushed, not reviewed, CI green
    repo.runs.set("h11b", green);
    repo.pushed.set("h11b", "2026-10-08T00:05:00Z");
    repo.pulls.get(11)!.labels = [LABEL.queue, LABEL.priority];
    (await repo.gh.events(11)).push({ event: "labeled", label: { name: LABEL.priority }, created_at: "2026-10-08T00:10:00Z" });
    const r = await repo.run();
    expect(r.dropped).toEqual([11]);
    expect(repo.comments.get(11)!.map((c) => c.body)).toEqual([expect.stringMatching(/new commits after it was queued \(h11 → h11b\)/)]);
    expect(repo.landed).toEqual([]);

    // No position comment yet: the time check reads queue's time, not queue:priority's.
    const fresh = fakeRepo();
    fresh.add(21); // queue added at 2026-10-08T00:00:00Z
    fresh.pulls.get(21)!.sha = "h21b";
    fresh.runs.set("h21b", green);
    fresh.pushed.set("h21b", "2026-10-08T00:05:00Z");
    fresh.pulls.get(21)!.labels = [LABEL.queue, LABEL.priority];
    (await fresh.gh.events(21)).push({ event: "labeled", label: { name: LABEL.priority }, created_at: "2026-10-08T00:10:00Z" });
    expect((await fresh.run()).dropped).toEqual([21]);
    expect(fresh.landed).toEqual([]);
  });

  it("keeps a pull request whose head is older than its queue label, as the auto-queue labels it after green CI", async () => {
    const repo = fakeRepo();
    repo.pushed.set("h11", "2026-10-07T23:40:00Z"); // pushed, CI green, then `queue` at 2026-10-08T00:00:00Z
    repo.add(11);
    const r = await repo.run();
    expect(r.dropped).toEqual([]);
    expect(repo.landed).toEqual(["#11"]); // alone, on dev's tip and green
  });

  it("drops a pull request whose branch was put back, after queue, to a head first pushed before it", async () => {
    // h11 was the head before (its first suite long before the label), h11b was reviewed and queued, then h11 put back.
    const repo = fakeRepo();
    repo.add(11); // queue added at 2026-10-08T00:00:00Z, on h11b
    repo.add(12);
    repo.moves.set("fix-11 h11", "2026-10-08T00:05:00Z");
    const r = await repo.run();
    expect(r.dropped).toEqual([11]);
    expect(repo.comments.get(11)!.map((c) => c.body)).toEqual([expect.stringMatching(/h11 was pushed after `queue` was added/)]);
    expect(repo.landed).toEqual(["#12"]);

    // The activity unread (the fake's time is the suite's alone): the force push the pull request logged decides.
    const forced = fakeRepo();
    forced.add(11);
    (await forced.gh.events(11)).push({ event: "head_ref_force_pushed", created_at: "2026-10-08T00:05:00Z" });
    expect((await forced.run()).dropped).toEqual([11]);
    expect(forced.landed).toEqual([]);
  });

  it("drops a pull request fast-forwarded, after queue, to a commit first pushed on another branch", async () => {
    const repo = fakeRepo();
    repo.add(11);
    repo.pulls.get(11)!.sha = "elsewhere";
    repo.runs.set("elsewhere", green);
    repo.pushed.set("elsewhere", "2026-10-07T12:00:00Z"); // its first suite, on the other branch
    repo.moves.set("fix-11 elsewhere", "2026-10-08T00:05:00Z");
    expect((await repo.run()).dropped).toEqual([11]);
    expect(repo.landed).toEqual([]);
  });

  it("keeps a pull request force-pushed and pushed to before it got queue", async () => {
    const repo = fakeRepo();
    repo.pushed.set("h11", "2026-10-07T23:40:00Z");
    repo.moves.set("fix-11 h11", "2026-10-07T23:50:00Z");
    repo.add(11); // queue at 2026-10-08T00:00:00Z
    (await repo.gh.events(11)).unshift({ event: "head_ref_force_pushed", created_at: "2026-10-07T23:50:00Z" });
    expect((await repo.run()).dropped).toEqual([]);
    expect(repo.landed).toEqual(["#11"]);
  });

  it("records no head for a pull request with no CI on its head yet, and lets the time decide once it has", async () => {
    const repo = fakeRepo();
    repo.add(11, { ci: [] });
    repo.pushed.set("h11", null);
    const r = await repo.run();
    expect(r.dropped).toEqual([]);
    expect(repo.comments.get(11)).toBeUndefined();
    repo.pushed.set("h11", "2026-10-08T00:01:00Z"); // its first CI started after the label: pushed after it
    repo.runs.set("h11", green);
    expect((await repo.run()).dropped).toEqual([11]);
  });

  it("finishes a landing that a run left half done", async () => {
    const repo = fakeRepo();
    for (const n of [11, 12]) repo.add(n);
    const b = (await repo.run()).inFlight;
    repo.settle();
    await repo.gh.merge(b, repo.pulls.get(b)!.sha); // the run stopped right after this merge
    const r = await repo.run();
    expect(r.merged).toEqual([11, 12]);
    for (const n of [11, 12]) expect(repo.pulls.get(n)!.open).toBe(false);
    expect(repo.comments.get(11)!.at(-1)!.body).toBe(`Merged via #${b}.`);
    expect(r.opened).toEqual([]);
  });

  it("closes no pull request as merged via a merged batch whose body another login edited last", async () => {
    // An old batch the train merged, whose mark someone rewrote to name #11 at its current head.
    const old = (editor?: string) => {
      const repo = fakeRepo();
      for (const n of [11, 12]) repo.add(n);
      const body = batchBody("dev", "old0", "oldhead", [{ number: 11, sha: "h11", title: "fix 11" } as Pr], []);
      repo.pulls.set(8000, { number: 8000, title: "train: 1 into dev (#11)", body, draft: false, sha: "oldhead", branch: "batch/dev-1", fork: false, labels: [], createdAt: "2026-10-01T00:00:00Z", open: false, merged: true, base: "dev", author: "train", nodeId: "PR_8000", editor });
      return repo;
    };
    const repo = old("admin");
    const r = await repo.run();
    expect(r.merged).not.toContain(11);
    expect(repo.pulls.get(11)).toMatchObject({ open: true, labels: [LABEL.queue] });
    expect(repo.pulls.get(11)!.merged).toBeFalsy();
    expect(repo.members()).toEqual([11, 12]); // still in line: it boards with #12
    expect(repo.comments.get(11)?.map((c) => c.body) ?? []).not.toContain("Merged via #8000.");
    expect(r.log).toContain("#8000: its body was last edited by admin, so the pull requests its mark names are not closed as merged.");
    // The control: a mark the train wrote last still closes the ones a run that stopped half way left open.
    const control = old();
    expect((await control.run()).merged).toContain(11);
    expect(control.pulls.get(11)).toMatchObject({ open: false, labels: [] });
    expect(control.comments.get(11)!.at(-1)!.body).toBe("Merged via #8000.");
  });

  it("rebuilds a batch whose CI never started", async () => {
    const repo = fakeRepo();
    repo.add(11);
    repo.add(12);
    const first = (await repo.run()).inFlight;
    repo.pulls.get(first)!.createdAt = "2026-10-08T00:00:00Z";
    expect((await repo.run({ now: Date.parse("2026-10-08T00:10:00Z") })).closed).toEqual([]);
    const r = await repo.run({ now: Date.parse("2026-10-08T00:30:00Z") });
    expect(r.closed).toEqual([first]);
    expect(repo.members()).toEqual([11, 12]);
  });

  it("closes a green batch whose mark names no commits, and lands nothing from it", async () => {
    const repo = fakeRepo();
    const build = repo.git.build;
    repo.git.build = async (base: string, prs: Pr[]) => ({ ...(await build(base, prs)), commits: undefined as never });
    repo.add(11);
    repo.add(12);
    const b = (await repo.run()).inFlight as number;
    repo.settle();
    const r = await repo.run();
    expect(repo.merges).toEqual([]);
    expect(repo.landed).toEqual([]);
    expect(r.closed).toEqual([b]);
    expect(repo.comments.get(b)!.at(-1)!.body).toBe(
      "Merge train: this batch's branch does not hold just the commits the train built (its mark does not name the commits the train built for it), so it closes; its pull requests go back to the line.",
    );
  });

  it("closes a green batch when GitHub does not list the commits the mark names", async () => {
    const repo = fakeRepo();
    repo.add(11);
    repo.add(12);
    const b = (await repo.run()).inFlight as number;
    repo.settle();
    repo.made.clear();
    const r = await repo.run();
    expect(repo.merges).toEqual([]);
    expect(r.closed).toEqual([b]);
    expect(repo.comments.get(b)!.at(-1)!.body).toMatch(/GitHub does not list exactly the commits its mark names/);
  });

  it("never merges a head someone pushed to the batch's branch and wrote into its body with no commits", async () => {
    const repo = fakeRepo();
    repo.add(11);
    repo.add(12);
    const b = (await repo.run()).inFlight as number;
    // A writer pushes X to the batch's branch and rewrites the mark: dev's tip, head X, one pull request, no commits.
    const p = repo.pulls.get(b)!;
    p.sha = "X";
    p.body = batchBody("dev", repo.tips.dev, "X", [repo.pulls.get(11)!], []);
    repo.runs.set("X", green);
    const r = await repo.run();
    expect(repo.merges).not.toContain(`rebase #${b}`);
    expect(repo.landed).not.toContain("#11");
    expect(r.closed).toContain(b);
    expect(repo.comments.get(11)?.at(-1)?.body).not.toBe(`Merged via #${b}.`);
  });

  it("never falls back to the rebase merge of a batch whose branch holds a commit its mark does not name", async () => {
    const repo = fakeRepo();
    repo.rules.bypass = false;
    for (const n of [11, 12]) repo.add(n, { behind: true });
    const b = (await repo.run()).inFlight as number;
    repo.settle();
    // GitHub lists one more commit on the batch than the train built (pushed on top, the mark kept as it was).
    const listed = repo.gh.pullCommits;
    repo.gh.pullCommits = async (n: number) => [...(await listed(n)), { sha: "X", commit: { message: "x (#12)", tree: { sha: "tree:X" } } }] as never;
    const r = await repo.run();
    expect(repo.merges).not.toContain(`rebase #${b}`);
    expect(repo.landed).toEqual([]);
    expect(r.closed).toContain(b);
  });

  it("lands an epic's batch by a fast-forward of exactly the tested commits", async () => {
    const repo = fakeRepo();
    repo.add(11, { base: "epic/x" });
    repo.add(12, { base: "epic/x" });
    const b = (await repo.run({ base: "epic/x" })).inFlight;
    const tested = repo.pulls.get(b)!.sha;
    repo.settle();
    await repo.run({ base: "epic/x" });
    expect(repo.merges).toEqual([]); // no merge asked of GitHub: a push
    expect(repo.landed).toEqual(["#11", "#12"]);
    expect(repo.tips["epic/x"]).toBe(tested);
  });

  it("never closes as merged a pull request someone wrote into an open epic batch's mark", async () => {
    const repo = fakeRepo();
    repo.add(11, { base: "epic/x" });
    repo.add(12, { base: "epic/x" });
    const b = (await repo.run({ base: "epic/x" })).inFlight as number;
    repo.settle();
    // A writer adds a queued pull request the batch does not hold to its mark, at that pull request's head.
    repo.add(13, { base: "epic/x" });
    const p = repo.pulls.get(b)!;
    p.body = p.body.replace(/(<!-- merge-train:batch )(\{.*\})( -->)/, (_, a, json, z) => {
      const state = JSON.parse(json);
      return `${a}${JSON.stringify({ ...state, prs: [...state.prs, { number: 13, sha: repo.pulls.get(13)!.sha }] })}${z}`;
    });
    expect(readState(p.body).prs.map((s) => s.number)).toEqual([11, 12, 13]);
    const r = await repo.run({ base: "epic/x" });
    expect(repo.tips["epic/x"]).toBe("epic0");
    expect(repo.landed).toEqual([]);
    expect(r.closed).toContain(b);
    expect(repo.pulls.get(13)!.open).toBe(true);
    expect(repo.comments.get(13)?.at(-1)?.body).not.toBe(`Merged via #${b}.`);
  });

  it("leaves a pull request in line when its branch moved after its CI was read", async () => {
    const repo = fakeRepo();
    repo.add(11);
    repo.add(12);
    const build = repo.git.build;
    repo.git.build = async (base: string, prs: Pr[]) => {
      const r = await build(base, prs.filter((p) => p.number !== 11));
      return { ...r, dropped: [...r.dropped, { number: 11, reason: "moved" }] };
    };
    const r = await repo.run();
    expect(r.dropped).toEqual([]);
    expect(repo.members()).toEqual([12]);
    expect(repo.pulls.get(11)!.labels).toEqual([LABEL.queue]);
  });

  it("changes nothing in a dry run", async () => {
    const repo = fakeRepo();
    for (const n of [11, 12]) repo.add(n);
    await repo.run();
    repo.settle();
    const before = JSON.stringify([...repo.pulls.values()]) + JSON.stringify([...repo.comments.entries()]);
    const r = await repo.run({ dry: true });
    expect(JSON.stringify([...repo.pulls.values()]) + JSON.stringify([...repo.comments.entries()])).toBe(before);
    expect(repo.landed).toEqual([]);
    expect(r.log.join("\n")).toMatch(/\(dry run\) would merge #11 at h11 \(squash\) as "fix 11 \(#11\)"\n[^]*\(dry run\) would merge #12 at h12 \(squash\)[^]*\(dry run\) would close #9000/);
    expect(r.log.join("\n")).not.toMatch(/verified/i);
  });

  it("takes its drop label off a pull request queued again, and puts it back if it drops again", async () => {
    const repo = fakeRepo();
    for (const n of [11, 12, 13]) repo.add(n);
    repo.conflicts.add(12);
    await repo.run();
    expect(repo.pulls.get(12)!.labels).toEqual([LABEL.conflict]);

    // Fixed and queued again as the comment says, with the drop label left on; and one that failed, queued again.
    repo.conflicts.delete(12);
    repo.pulls.get(12)!.labels.push(LABEL.queue);
    repo.add(14);
    repo.pulls.get(14)!.labels.push(LABEL.failed);
    const dry = await repo.run({ dry: true });
    expect(dry.log.join("\n")).toMatch(/\(dry run\) would unlabel #12 queue:conflict/);
    expect(repo.pulls.get(12)!.labels).toEqual([LABEL.conflict, LABEL.queue]);
    await repo.run();
    expect(repo.pulls.get(12)!.labels).toEqual([LABEL.queue]);
    expect(repo.pulls.get(14)!.labels).toEqual([LABEL.queue]);
    expect(repo.comments.get(12)!.at(-1)!.body).toMatch(/in line for `dev`: \*\*1st\*\*/);

    // Conflicting again: dropped with the label, as the first time.
    repo.conflicts.add(12);
    repo.settle();
    await repo.run();
    await repo.run();
    expect(repo.pulls.get(12)!.labels).toEqual([LABEL.conflict]);
  });
});

describe("a batch that waits for company", () => {
  const at = (min: number) => Date.parse("2026-10-08T00:00:00Z") + min * 60_000;
  const queued = (number: number, min = 0, more = {}) => ({ number, priority: false, queuedAt: new Date(at(min)).toISOString(), ...more });

  it("leaves with MIN_BATCH (3), after MAX_WAIT (15 min) since the oldest could board, or at once for queue:priority", () => {
    expect([MIN_BATCH, MAX_WAIT]).toEqual([3, 15 * 60_000]);
    expect(holdBatch([queued(1), queued(2, 1)], at(5))).toEqual({ count: 2, waited: 5 * 60_000 });
    expect(holdBatch([queued(1), queued(2), queued(3)], at(5))).toBeNull();
    expect(holdBatch([queued(1), queued(2, 10)], at(16))).toBeNull();
    expect(holdBatch([queued(1, 0, { priority: true })], at(0))).toBeNull();
    expect(holdBatch([], at(0))).toBeNull();
    // From when its CI turned green, when that came after `queue`.
    expect(holdBatch([queued(1, 0, { boardableAt: new Date(at(10)).toISOString() })], at(16))).toEqual({ count: 1, waited: 6 * 60_000 });
    expect(holdText({ count: 2, waited: 6.5 * 60_000 })).toBe("holding: 2 boardable, oldest waited 6 min; a batch leaves at 3 or at 15 min");
  });

  it("wakes the train just past a held batch's time, not at GitHub's next scheduled run", () => {
    // Seconds to sleep: to the time, plus a margin so the run that wakes finds it passed.
    expect(wakeIn(at(15), at(5))).toBe(10 * 60 + 30);
    expect(wakeIn(at(15), at(15) - 1_500)).toBe(32);
    // Passed already (a slow run): soon.
    expect(wakeIn(at(15), at(16))).toBe(30);
    // Nothing held, or a time no hold gives (a clock gone wrong): no wake, the schedule stays.
    expect(wakeIn(null, at(5))).toBeNull();
    expect(wakeIn(at(60), at(5))).toBeNull();
  });

  it("holds 2 boardable pull requests at 5 minutes, and says so", async () => {
    const repo = fakeRepo();
    repo.add(11, { behind: true });
    repo.add(12, { behind: true });
    const r = await repo.run({ now: at(5) });
    expect(r.opened).toEqual([]);
    expect(r.inFlight).toBeNull();
    expect(repo.pushes).toEqual([]);
    expect(r.log.at(-1)).toBe("holding: 2 boardable, oldest waited 5 min; a batch leaves at 3 or at 15 min");
    // When it leaves: the workflow wakes the train then (`wakeIn`), since GitHub's schedule may not come for 30 minutes.
    expect(r.leavesAt).toBe(at(15));
    // Each held one's comment says why it does not board, and from when the batch leaves anyway: a time that does not
    // change from run to run, so the comment is not edited again until something does. Not "at the latest": the train
    // acts only when something wakes it, and GitHub runs its 5-minute schedule 10 to 30 minutes apart.
    const said = "Waiting for company: a batch leaves once 3 can board (2 now), or at the train's first run after 00:15 UTC. It keeps its place.";
    expect(repo.comments.get(11)![0].body).toContain(`**1st**. ${said}`);
    expect(repo.comments.get(12)![0].body).toContain(`**2nd**. ${said}`);
    const edits = repo.comments.get(11)!.map((c) => c.body);
    await repo.run({ now: at(8) });
    expect(repo.comments.get(11)!.map((c) => c.body)).toEqual(edits);
  });

  it("boards 3 boardable pull requests at once", async () => {
    const repo = fakeRepo();
    for (const n of [11, 12, 13]) repo.add(n, { behind: true });
    const r = await repo.run({ now: at(1) });
    expect(r.opened).toHaveLength(1);
    expect(repo.members()).toEqual([11, 12, 13]);
    expect(r.leavesAt).toBeNull();
  });

  it("boards 2 once the oldest has waited 15 minutes", async () => {
    const repo = fakeRepo();
    repo.add(11, { behind: true });
    repo.add(12, { behind: true });
    expect((await repo.run({ now: at(14) })).opened).toEqual([]);
    const r = await repo.run({ now: at(16) });
    expect(r.opened).toHaveLength(1);
    expect(repo.members()).toEqual([11, 12]);
  });

  it("sends one with queue:priority at once", async () => {
    const repo = fakeRepo();
    repo.add(11, { behind: true, priorityOnly: true });
    const r = await repo.run({ now: at(0) });
    expect(r.inFlight).toBe(11);
    expect(repo.alone(11)).toBeTruthy();
  });

  it("counts the wait from when CI turned green, when that came after queue", async () => {
    const repo = fakeRepo();
    repo.add(11, { behind: true, ci: [{ ...green[0], completed_at: new Date(at(10)).toISOString() }] });
    expect((await repo.run({ now: at(20) })).log.at(-1)).toBe("holding: 1 boardable, oldest waited 10 min; a batch leaves at 3 or at 15 min");
    expect((await repo.run({ now: at(26) })).inFlight).toBe(11);
  });

  it("still lands the front at once when it needs no CI run (green, at the tip), and holds the rest", async () => {
    const repo = fakeRepo();
    repo.add(11);
    repo.add(12, { behind: true });
    const r = await repo.run({ now: at(2) });
    expect(r.merged).toEqual([11]);
    expect(r.opened).toEqual([]);
    expect(r.inFlight).toBeNull();
    expect(r.log.at(-1)).toBe("holding: 1 boardable, oldest waited 1 min; a batch leaves at 3 or at 15 min");
  });

  it("never holds a red batch's halves or a green batch's next half", async () => {
    const repo = fakeRepo();
    for (const n of [11, 12, 13, 14]) repo.add(n, { behind: true });
    await repo.run({ now: at(1) });
    repo.settle([14]);
    await repo.run({ now: at(1) });
    expect(repo.members()).toEqual([11, 12]);
    repo.settle([14]);
    const r = await repo.run({ now: at(1) });
    expect(r.merged).toEqual([11, 12]);
    expect(repo.members()).toEqual([13, 14]);
  });
});

describe("a pull request a person takes out of the line", () => {
  const now0 = Date.parse("2026-11-17T20:00:00Z");
  const iso = (ms: number) => new Date(ms).toISOString();
  type Repo = ReturnType<typeof fakeRepo>;
  /** The train's position comments on a pull request. */
  const positions = (repo: Repo, n: number) => (repo.comments.get(n) ?? []).filter((c) => c.user?.login === "train" && c.body.startsWith("<!-- merge-train:position -->")).map((c) => c.body);
  const say = (repo: Repo, n: number, body: string, at: number) =>
    repo.comments.set(n, [...(repo.comments.get(n) ?? []), { id: 60_000 + n * 10 + (repo.comments.get(n)?.length ?? 0), node_id: `R_${n}_${at}`, body, user: { login: "MiguelMedeiros" }, created_at: iso(at), author_association: "OWNER" }]);
  /** #11 #12 #13 board; #14 waits in line for the review running on it, #15 for its red CI. */
  const line = async () => {
    const repo = fakeRepo();
    for (const n of [11, 12, 13, 14]) repo.add(n, { behind: true });
    say(repo, 14, "Review: in progress (head h14)", now0 - 60_000);
    repo.add(15, { ci: red, behind: true });
    await repo.run({ now: now0 });
    expect(repo.members()).toEqual([11, 12, 13]);
    expect(positions(repo, 14)).toEqual([expect.stringMatching(/in line for `dev`: \*\*1st\*\*\. Waiting: a review is running/)]);
    expect(positions(repo, 15)).toEqual([expect.stringMatching(/in line for `dev`: \*\*2nd\*\*\. Waiting: .*red/)]);
    return repo;
  };

  it("deletes the position comment of one waiting in line once queue comes off, at the next run", async () => {
    const repo = await line();
    // The reviewer asks for changes and takes `queue` off #14; someone takes it off #15 too.
    say(repo, 14, "Review: changes needed (head h14)", now0 + 60_000);
    repo.takeOff(14, [LABEL.queue], iso(now0 + 61_000));
    repo.takeOff(15, [LABEL.queue], iso(now0 + 62_000));
    const r = await repo.run({ now: now0 + 5 * 60_000 });
    expect(positions(repo, 14)).toEqual([]);
    expect(positions(repo, 15)).toEqual([]);
    expect(r.log).toEqual(expect.arrayContaining([expect.stringMatching(/^LEFT #14: /), expect.stringMatching(/^LEFT #15: /)]));
    // Nothing else is written on them, the reviewer's comments stay, and the batch in flight goes on as it was.
    expect(repo.comments.get(14)!.map((c) => c.body)).toEqual(["Review: in progress (head h14)", "Review: changes needed (head h14)"]);
    expect(repo.comments.get(15)).toEqual([]);
    expect(repo.members()).toEqual([11, 12, 13]);
    for (const n of [11, 12, 13]) expect(positions(repo, n)).toEqual([expect.stringMatching(/in batch #\d+ into `dev`/)]);
    // Later runs write nothing more on them.
    for (const t of [60, 24 * 60]) await repo.run({ now: now0 + t * 60_000 });
    expect(repo.comments.get(14)).toHaveLength(2);
    expect(repo.comments.get(15)).toEqual([]);
  });

  it("deletes it when queue:priority alone put it in line, and not while queue keeps it there", async () => {
    const repo = fakeRepo();
    repo.add(11, { ci: red, priorityOnly: true });
    repo.add(12, { ci: red, priority: true });
    await repo.run({ now: now0 });
    const kept = repo.comments.get(12)!.map((c) => c.id);
    repo.takeOff(11, [LABEL.priority], iso(now0 + 60_000));
    repo.takeOff(12, [LABEL.priority], iso(now0 + 60_000));
    await repo.run({ now: now0 + 120_000 });
    expect(positions(repo, 11)).toEqual([]);
    expect(positions(repo, 12)).toEqual([expect.stringMatching(/in line for `dev`: \*\*1st\*\*/)]);
    expect(repo.comments.get(12)!.map((c) => c.id)).toEqual(kept); // the same comment, never deleted and written again
  });

  it("in a batch waiting for company: the one that left loses its comment, the other's count drops", async () => {
    const repo = fakeRepo();
    repo.add(11);
    repo.add(12, { behind: true });
    for (const n of [11, 12]) repo.events.set(n, [{ event: "labeled", label: { name: LABEL.queue }, created_at: iso(now0 - 60_000) }]);
    repo.runs.set("h11", running);
    repo.drafts.set("h11", fastGreen);
    const r = await repo.run({ now: now0 });
    expect(r.leavesAt).not.toBeNull();
    expect(positions(repo, 11)).toEqual([expect.stringContaining("**1st**. Waiting for company: a batch leaves once 3 can board (2 now)")]);
    expect(positions(repo, 12)).toEqual([expect.stringContaining("**2nd**. Waiting for company: a batch leaves once 3 can board (2 now)")]);
    repo.takeOff(12, [LABEL.queue], iso(now0 + 30_000));
    await repo.run({ now: now0 + 60_000 });
    expect(positions(repo, 11)).toEqual([expect.stringContaining("**1st**. Waiting for company: a batch leaves once 3 can board (1 now)")]);
    expect(positions(repo, 12)).toEqual([]);
  });

  it("still deletes the comment of one taken off while aboard, as the batch closes, and reads it once", async () => {
    const repo = fakeRepo();
    for (const n of [21, 22, 23]) repo.add(n, { behind: true });
    await repo.run({ now: now0 });
    const first = repo.batch()!.number;
    repo.runs.set(repo.batch()!.sha, running);
    repo.takeOff(22, [LABEL.queue], iso(now0 + 30_000));
    repo.commentReads.length = 0;
    const r = await repo.run({ now: now0 + 60_000 });
    expect(r.closed).toEqual([first]);
    expect(positions(repo, 22)).toEqual([]);
    // Closing the batch deletes it (as before); the pull requests taken out of the line are left to that.
    expect(repo.commentReads.filter((n) => n === 22)).toHaveLength(1);
    expect(r.log.filter((l) => l.startsWith("LEFT #22"))).toEqual([]);
  });

  it("gives one queued again later a new position comment", async () => {
    const repo = await line();
    repo.takeOff(15, [LABEL.queue], iso(now0 + 60_000));
    await repo.run({ now: now0 + 120_000 });
    expect(positions(repo, 15)).toEqual([]);
    repo.pulls.get(15)!.labels = [LABEL.queue];
    repo.events.get(15)!.push({ event: "labeled", label: { name: LABEL.queue }, created_at: iso(now0 + 180_000), actor: "reviewer" });
    const r = await repo.run({ now: now0 + 240_000 });
    expect(r.dropped).toEqual([]);
    expect(positions(repo, 15)).toEqual([expect.stringMatching(/merge-train:head h15 [\s\S]*in line for `dev`: \*\*2nd\*\*/)]);
    expect(repo.comments.get(15)).toHaveLength(1);
  });

  it("reads only the repository's newest events and the comments of the ones a person took out, never every open pull request's", async () => {
    const repo = await line();
    // Thirty open pull requests never in line, some with labels coming and going, and one the train dropped itself
    // (its `queue` taken off by the train, with its comment, as `leave` does).
    for (let n = 100; n < 130; n++) {
      repo.pulls.set(n, { number: n, title: `wip ${n}`, body: "", draft: n % 2 === 0, sha: `h${n}`, branch: `wip-${n}`, fork: false, labels: [], createdAt: "2026-10-01T00:00:00Z", open: true, base: "dev" });
      repo.events.set(n, [{ event: "labeled", label: { name: "bug" }, created_at: iso(now0 - n * 1000), actor: "someone" }, { event: "unlabeled", label: { name: "bug" }, created_at: iso(now0 - n * 500), actor: "someone" }]);
    }
    repo.events.get(129)!.push({ event: "unlabeled", label: { name: LABEL.queue }, created_at: iso(now0 - 1000), actor: "train" });
    // One taken out of the line on another base: that base's train deletes its comment.
    repo.pulls.set(140, { number: 140, title: "epic fix", body: "", draft: false, sha: "h140", branch: "epic-fix", fork: false, labels: [], createdAt: "2026-10-01T00:00:00Z", open: true, base: "epic/x" });
    repo.events.set(140, [{ event: "unlabeled", label: { name: LABEL.queue }, created_at: iso(now0 - 2000), actor: "reviewer" }]);
    repo.commentReads.length = 0;
    repo.reads.recent = 0;
    await repo.run({ now: now0 + 60_000 });
    expect(repo.reads.recent).toBe(1);
    expect(repo.commentReads.filter((n) => n >= 100)).toEqual([]);
    // With #15 taken out: one more read, its own.
    repo.takeOff(15, [LABEL.queue], iso(now0 + 90_000));
    repo.commentReads.length = 0;
    await repo.run({ now: now0 + 120_000 });
    expect(repo.reads.recent).toBe(2);
    expect(repo.commentReads.filter((n) => n >= 15)).toEqual([15]);
    expect(positions(repo, 15)).toEqual([]);
  });

  it("goes on without the cleanup when the repository's events cannot be read", async () => {
    const repo = await line();
    repo.takeOff(15, [LABEL.queue], iso(now0 + 60_000));
    repo.gh.recentEvents = async () => {
      throw new Error("GET /issues/events: HTTP 403 Resource not accessible by integration");
    };
    repo.settle();
    const r = await repo.run({ now: now0 + 120_000 });
    expect(r.log).toContain("::warning::Could not read which pull requests were taken out of the line: GET /issues/events: HTTP 403 Resource not accessible by integration");
    expect(r.merged).toEqual([11, 12, 13]);
    expect(positions(repo, 15)).toHaveLength(1);
  });
});

describe("a batch that closes without landing", () => {
  /** A batch of #11-#13 on dev whose CI run (900) is still going. */
  const going = async () => {
    const repo = fakeRepo();
    for (const n of [11, 12, 13]) repo.add(n, { behind: true });
    const b = (await repo.run()).inFlight as number;
    const sha = repo.pulls.get(b)!.sha;
    repo.runs.set(sha, running);
    repo.going.set(sha, [900]);
    return { repo, b, sha };
  };

  it("cancels the batch's CI run when one of its pull requests leaves the line: nobody lands what it tests", async () => {
    const { repo, b, sha } = await going();
    repo.pulls.get(12)!.draft = true;
    const r = await repo.run();
    expect(r.closed).toEqual([b]);
    expect(repo.cancelled).toEqual([900]);
    expect(repo.going.has(sha)).toBe(false);
    expect(r.log).toContain(`CANCEL batch #${b}: its CI run 900 (it closed without landing)`);
  });

  it("cancels the old batch's CI run when dev moves and the batch is rebuilt, and leaves the members' own runs be", async () => {
    const { repo, b } = await going();
    repo.going.set("h11", [111]); // #11's own run, on its own branch
    repo.runBranch.set(111, "fix-11");
    repo.tips.dev = "dev1";
    const r = await repo.run();
    expect(r.closed).toEqual([b]);
    expect(repo.cancelled).toEqual([900]);
    expect(repo.going.get("h11")).toEqual([111]);
    expect(repo.batch()!.number).not.toBe(b);
    expect(repo.members()).toEqual([11, 12, 13]);
  });

  it("says once that it may not cancel, and closes the batch all the same", async () => {
    const { repo, b } = await going();
    repo.cancelAccess.denied = "HTTP 403 Resource not accessible by integration";
    repo.pulls.get(12)!.draft = true;
    const r = await repo.run();
    expect(r.closed).toEqual([b]);
    expect(repo.cancelled).toEqual([]);
    expect(r.log.filter((l: string) => l.includes("may not cancel workflow runs"))).toHaveLength(1);
  });
});

describe("a green batch landing on dev", () => {
  /** A batch of `numbers`, built on dev's tip and green. `behind`: their heads do not sit on that tip (the usual case). */
  const greenBatch = async (numbers = [11, 12, 13], opts: { behind?: boolean } = {}) => {
    const repo = fakeRepo();
    for (const n of numbers) repo.add(n, opts);
    const b = (await repo.run()).inFlight as number;
    repo.settle();
    return { repo, b };
  };
  const last = (repo: ReturnType<typeof fakeRepo>, n: number) => repo.comments.get(n)!.at(-1)!.body;

  it("keeps the batch's commit of each pull request in its mark", async () => {
    const { repo, b } = await greenBatch([11, 12], { behind: true });
    expect(readState(repo.pulls.get(b)!.body).prs).toEqual([
      { number: 11, sha: "h11", commit: "dev0:11" },
      { number: 12, sha: "h12", commit: "dev0:11,12" },
    ]);
    expect(repo.pulls.get(b)!.body).toMatch(/Green: each of them is merged with GitHub's squash merge, in this order/);
    expect(batchBody("epic/x", "a", "b", [], [])).toMatch(/Green: the base is fast-forwarded to these commits/);
    // Pull requests that are behind dev land all the same: the batch, not each head, is what CI tested on dev's tip.
    await repo.run();
    expect(repo.landed).toEqual(["#11", "#12"]);
  });

  it("lands nothing when dev is no longer the batch's base: the batch is rebuilt", async () => {
    const { repo, b } = await greenBatch();
    repo.tips.dev = "dev1";
    const r = await repo.run();
    expect(repo.merges).toEqual([]);
    expect(r.closed).toEqual([b]);
    expect(repo.members()).toEqual([11, 12, 13]);
    expect(readState(repo.batch()!.body).baseSha).toBe("dev1");
  });

  it("stops at a commit that does not hold the files the batch tested, reverts nothing, and says so", async () => {
    const { repo, b } = await greenBatch();
    repo.skewed.add(12); // GitHub's squash of #12 comes out with other files than the batch's commit of it
    const r = await repo.run();
    expect(repo.merges).toEqual(["squash #11", "squash #12"]);
    expect(repo.landed).toEqual(["#11", "#12"]);
    expect(repo.tips.dev).toBe("s12"); // no revert by the train
    expect(r.merged).toEqual([11, 12]);
    expect(r.log.join("\n")).toMatch(/::error::Batch #9000: GitHub's commit for #12 \(s12, tree [^)]+\) does not hold the files this batch tested for it \(dev0:11,12, tree [^)]+\)\. The train reverts nothing: check `dev` by hand\./);
    expect(repo.pulls.get(13)).toMatchObject({ open: true, labels: [LABEL.queue] });
    expect(repo.pulls.get(13)!.merged).toBeUndefined();
    expect(repo.pulls.get(b)!.open).toBe(false);
    expect(last(repo, b)).toMatch(/^Merge train: #11 #12 landed on `dev`, and the landing stopped there: GitHub's commit for #12 .* check `dev` by hand\. #13 did not land; the ones still queued go back to the line\.$/);
    // Nothing more boards in that run; #13 is in line again and goes on the next one.
    expect(r.inFlight).toBeNull();
    expect(r.opened).toEqual([]);
    expect(repo.pushes).toEqual([]);
    expect(last(repo, 13)).toMatch(/in line for `dev`: \*\*1st\*\*/);
    expect((await repo.run()).inFlight).toBe(13);
  });

  it("flags a wrong commit even when it is the batch's last", async () => {
    const { repo, b } = await greenBatch([11, 12]);
    repo.skewed.add(12);
    const r = await repo.run();
    expect(r.log.join("\n")).toMatch(/::error::Batch #9000: GitHub's commit for #12/);
    expect(r.log.join("\n")).not.toMatch(/LANDED batch/);
    expect(last(repo, b)).toMatch(/#11 #12 landed on `dev`, and the landing stopped there: .* by hand\.$/);
  });

  it("goes on after a run that stopped half way, from what GitHub shows alone", async () => {
    const { repo, b } = await greenBatch();
    const commit = repo.gh.commit;
    repo.gh.commit = async (sha: string) => (sha === "s12" ? Promise.reject(new Error("GET /commits/s12: HTTP 502")) : commit(sha));
    await expect(repo.run()).rejects.toThrow(/HTTP 502/); // the run dies right after #12 merged
    expect(repo.landed).toEqual(["#11", "#12"]);
    expect(repo.pulls.get(b)!.open).toBe(true);
    repo.gh.commit = commit;
    const r = await repo.run();
    expect(r.log).toContain(`RESUME batch #${b}: #11 #12 landed in an earlier run.`);
    expect(repo.merges).toEqual(["squash #11", "squash #12", "squash #13"]); // nobody merged twice
    expect(r.merged).toEqual([13]);
    expect(repo.trees.get(repo.tips.dev)).toBe(repo.trees.get(repo.pulls.get(b)!.sha));
    expect(repo.pulls.get(b)!.open).toBe(false);
    expect(last(repo, b)).toBe("Merge train: #11 #12 #13 landed on `dev`, each with GitHub's squash merge, so this batch closes.");
  });

  it("closes a batch whose pull requests all landed before the run stopped", async () => {
    const { repo, b } = await greenBatch([11, 12]);
    const close = repo.gh.closePull;
    repo.gh.closePull = async () => Promise.reject(new Error("PATCH: HTTP 502"));
    await expect(repo.run()).rejects.toThrow(/HTTP 502/);
    expect(repo.landed).toEqual(["#11", "#12"]);
    repo.gh.closePull = close;
    const r = await repo.run();
    expect(repo.merges).toEqual(["squash #11", "squash #12"]);
    expect(r.merged).toEqual([]);
    expect(repo.pulls.get(b)!.open).toBe(false);
    expect(r.inFlight).toBeNull();
  });

  it("after a run that stopped half way, sends the rest back to the line when dev no longer holds what was tested", async () => {
    const { repo, b } = await greenBatch();
    const removeLabel = repo.gh.removeLabel;
    repo.gh.removeLabel = async (n: number, l: string) => (n === 11 ? Promise.reject(new Error("DELETE label: HTTP 502")) : removeLabel(n, l));
    await expect(repo.run()).rejects.toThrow(/HTTP 502/); // the run dies between #11's merge and its labels
    expect(repo.pulls.get(11)).toMatchObject({ merged: true, labels: [LABEL.queue] });
    expect(repo.comments.get(11)).toHaveLength(1);
    repo.gh.removeLabel = removeLabel;
    repo.tips.dev = "byhand"; // and something else landed on dev meanwhile
    const r = await repo.run();
    expect(repo.pulls.get(11)!.labels).toEqual([]); // what that run left undone
    expect(repo.comments.get(11)).toEqual([]);
    expect(repo.merges).toEqual(["squash #11"]);
    expect(r.closed).toEqual([b]);
    expect(repo.comments.get(b)!.at(-1)!.body).toBe(
      "Merge train: #11 landed on `dev`, and the landing cannot go on (`dev` no longer holds what this batch tested), so this batch closes; #12 #13 did not land, and the ones still queued go back to the line.",
    );
    expect(repo.members()).toEqual([12, 13]); // a new batch on dev's tip, with its own CI run
    expect(readState(repo.batch()!.body).baseSha).toBe("byhand");
  });

  it("does not go on after a stop when one of the rest changed", async () => {
    const { repo, b } = await greenBatch();
    const commit = repo.gh.commit;
    repo.gh.commit = async (sha: string) => (sha === "s11" ? Promise.reject(new Error("HTTP 502")) : commit(sha));
    await expect(repo.run()).rejects.toThrow(/HTTP 502/);
    repo.gh.commit = commit;
    repo.pulls.get(12)!.sha = "h12b";
    repo.runs.set("h12b", green);
    const r = await repo.run();
    expect(repo.landed).toEqual(["#11"]);
    expect(r.dropped).toEqual([12]);
    expect(last(repo, b)).toMatch(/#11 landed on `dev`, and the landing cannot go on \(#12 changed or left the line\)/);
    expect(r.inFlight).toBe(13); // alone now, rebased onto dev
  });

  it("lands the ones ahead of a pull request that got new commits, and neither it nor the ones after it", async () => {
    const { repo, b } = await greenBatch([11, 12, 13, 14]);
    repo.pulls.get(13)!.sha = "h13b";
    repo.runs.set("h13b", green);
    const r = await repo.run();
    expect(repo.merges).toEqual(["squash #11", "squash #12"]);
    expect(r.merged).toEqual([11, 12]);
    expect(r.dropped).toEqual([13]); // a new head needs a new review
    expect(last(repo, b)).toBe("Merge train: #11 #12 landed on `dev`, and the landing stopped there: #13 changed or left the line. #13 #14 did not land; the ones still queued go back to the line.");
    expect(repo.pulls.get(14)).toMatchObject({ open: true, labels: [LABEL.queue] });
    expect(r.inFlight).toBe(14);
  });

  it("stops when a head moves during the landing: the merge names the head the batch holds", async () => {
    const { repo, b } = await greenBatch();
    const squash = repo.gh.squash;
    repo.gh.squash = async (n: number, sha: string, title: string, message: string) => {
      if (n === 12) repo.pulls.get(12)!.sha = "h12b"; // pushed after this run read it
      return squash(n, sha, title, message);
    };
    await repo.run();
    expect(repo.merges).toEqual(["squash #11", "squash #12"]); // asked once: a moved head is not tried again
    expect(repo.landed).toEqual(["#11"]);
    expect(repo.comments.get(b)!.map((c) => c.body)).toContainEqual(
      "Merge train: #11 landed on `dev`, and the landing stopped there: #12 got new commits since this batch was built. #12 #13 did not land; the ones still queued go back to the line.",
    );
    for (const n of [12, 13]) expect(repo.pulls.get(n)).toMatchObject({ open: true });
    for (const n of [12, 13]) expect(repo.pulls.get(n)!.merged).toBeUndefined();
  });

  it("lands the ones ahead of a pull request that left the line", async () => {
    const { repo, b } = await greenBatch();
    repo.pulls.get(13)!.labels = [];
    const r = await repo.run();
    expect(r.merged).toEqual([11, 12]);
    expect(last(repo, b)).toMatch(/#11 #12 landed on `dev`, and the landing stopped there: #13 changed or left the line\. #13 did not land/);
    expect(repo.pulls.get(13)).toMatchObject({ open: true });
    expect(r.inFlight).toBeNull();
  });

  it("stops at a pull request turned into a draft, which waits in line and keeps its label", async () => {
    const { repo, b } = await greenBatch();
    repo.pulls.get(12)!.draft = true;
    const r = await repo.run();
    expect(repo.merges).toEqual(["squash #11"]); // GitHub merges no draft: not asked
    expect(last(repo, b)).toMatch(/#11 landed on `dev`, and the landing stopped there: #12 changed or left the line\. #12 #13 did not land/);
    expect(repo.pulls.get(12)).toMatchObject({ open: true, labels: [LABEL.queue] });
    expect(last(repo, 12)).toMatch(/Waiting: it is a draft/);
    expect(r.inFlight).toBe(13);
  });

  it("closes the batch as before when its first pull request changed, or it is not green yet", async () => {
    const first = await greenBatch();
    first.repo.pulls.get(11)!.labels = [];
    expect((await first.repo.run()).closed).toEqual([first.b]);
    expect(first.repo.merges).toEqual([]);
    const pending = await greenBatch();
    pending.repo.runs.set(pending.repo.pulls.get(pending.b)!.sha, running);
    pending.repo.pulls.get(12)!.labels = [];
    expect((await pending.repo.run()).closed).toEqual([pending.b]);
    expect(pending.repo.merges).toEqual([]);
  });

  it("takes the position comment off a pull request whose `queue` a person took off while it was aboard", async () => {
    const { repo, b } = await greenBatch([11, 12, 13, 14]);
    repo.runs.set(repo.pulls.get(b)!.sha, running);
    const placed = (n: number) => repo.comments.get(n)!.filter((c) => c.body.startsWith("<!-- merge-train:position -->"));
    expect(placed(12)).toHaveLength(1);
    repo.pulls.get(12)!.labels = [];
    expect((await repo.run()).closed).toEqual([b]);
    expect(last(repo, b)).toMatch(/#12 changed or left the line/);
    expect(placed(12)).toEqual([]); // no "in batch #N, waiting for its CI" for good
    expect(repo.members()).toEqual([11, 13, 14]);
    for (const n of [11, 13, 14]) expect(placed(n)).toHaveLength(1);
  });

  it("falls back to the rebase merge of the batch, with a warning, while the train may not merge past dev's rule", async () => {
    const { repo, b } = await greenBatch([11, 12], { behind: true });
    repo.rules.bypass = false;
    const r = await repo.run();
    expect(repo.merges).toEqual(["squash #11", `rebase #${b}`]); // asked once, then the batch as a whole
    expect(repo.landed).toEqual(["#11", "#12"]);
    expect(r.merged).toEqual([11, 12]);
    expect(r.log).toContain(
      `::warning::GitHub refused the squash merge of #11 (HTTP 405 Repository rule violations found), so batch #${b} lands by the rebase merge and its commits will not be verified. The queue app must be a bypass actor (pull requests only) of \`dev\`'s ruleset.`,
    );
    expect(repo.pulls.get(b)).toMatchObject({ open: false, merged: true });
    for (const n of [11, 12]) expect(last(repo, n)).toBe(`Merged via #${b}.`);
  });

  // Only a rule's refusal sends the batch the rebase way: a first pull request that left the line during the run, or a
  // refusal of the moment, never lands the batch unsigned.
  it("lands nothing when the first pull request turns into a draft during the run", async () => {
    const { repo, b } = await greenBatch([11, 12, 13], { behind: true });
    const squash = repo.gh.squash;
    repo.gh.squash = async (n: number, sha: string, title: string, message: string) => {
      if (n !== 11) return squash(n, sha, title, message);
      repo.merges.push(`squash #${n}`);
      repo.pulls.get(11)!.draft = true;
      return { ok: false, status: 405, message: "HTTP 405 Pull Request is still a draft" };
    };
    const r = await repo.run();
    expect(repo.merges).toEqual(["squash #11"]);
    expect(repo.landed).toEqual([]);
    expect(r.merged).toEqual([]);
    expect(last(repo, b)).toBe("Merge train: nothing landed, and the landing stopped there: #11 changed or left the line. #11 #12 #13 did not land; the ones still queued go back to the line.");
    expect(repo.pulls.get(11)).toMatchObject({ open: true, draft: true });
    expect(repo.pulls.get(11)!.merged).toBeUndefined();
  });

  it("lands nothing when the first pull request is closed during the run", async () => {
    const { repo, b } = await greenBatch([11, 12, 13], { behind: true });
    const squash = repo.gh.squash;
    repo.gh.squash = async (n: number, sha: string, title: string, message: string) => {
      if (n === 11) repo.pulls.get(11)!.open = false;
      return squash(n, sha, title, message);
    };
    const r = await repo.run();
    expect(repo.merges).toEqual(["squash #11"]);
    expect(repo.landed).toEqual([]);
    expect(r.merged).toEqual([]);
    expect(last(repo, b)).toMatch(/^Merge train: nothing landed, and the landing stopped there: #11 changed or left the line\./);
    expect(repo.comments.get(11)?.map((c) => c.body) ?? []).not.toContain(`Merged via #${b}.`);
    expect(repo.pulls.get(11)!.merged).toBeUndefined();
  });

  it("asks a first merge refused for a moment again, and never lands the batch by the rebase merge for it", async () => {
    const { repo, b } = await greenBatch([11, 12, 13], { behind: true });
    const squash = repo.gh.squash;
    let refusals = 1;
    repo.gh.squash = async (n: number, sha: string, title: string, message: string) => {
      if (n === 11 && refusals-- > 0) return { ok: false, status: 405, message: "HTTP 405 Base branch was modified. Review and try the merge again." };
      return squash(n, sha, title, message);
    };
    const pauses: number[] = [];
    const r = await repo.run({ pause: async (ms: number) => void pauses.push(ms) });
    expect(pauses).toEqual([5000]);
    expect(repo.pullReads).toContain(11); // read once, so GitHub works its mergeability out
    expect(r.merged).toEqual([11, 12, 13]);
    expect(repo.merges).not.toContain(`rebase #${b}`);
    expect(r.log.join("\n")).not.toMatch(/::(warning|error)::/);
  });

  it("closes the batch with nothing landed when GitHub keeps saying the first one is not mergeable", async () => {
    const { repo, b } = await greenBatch([11, 12], { behind: true });
    const squash = repo.gh.squash;
    repo.gh.squash = async (n: number, sha: string, title: string, message: string) => {
      if (n !== 11) return squash(n, sha, title, message);
      repo.merges.push(`squash #${n}`);
      return { ok: false, status: 405, message: "HTTP 405 Pull Request is not mergeable" };
    };
    const pauses: number[] = [];
    const r = await repo.run({ pause: async (ms: number) => void pauses.push(ms) });
    expect(repo.merges).toEqual(["squash #11", "squash #11", "squash #11"]);
    expect(pauses).toEqual([5000, 5000]);
    expect(repo.landed).toEqual([]);
    expect(r.closed).toContain(b);
    expect(last(repo, b)).toBe("Merge train: nothing landed, and the landing stopped there: GitHub refused to merge #11 (HTTP 405 Pull Request is not mergeable). #11 #12 did not land; the ones still queued go back to the line.");
    for (const n of [11, 12]) expect(repo.pulls.get(n)).toMatchObject({ open: true, labels: [LABEL.queue] });
  });

  // 2026-12-10: GitHub refused the squash merge of two Dependabot pull requests with a 403 for 3 hours, and each run
  // boarded them again on a new batch, with a new full CI run (21 batches). Its position comment remembers the first.
  it("takes a pull request GitHub refuses to merge (403) in two green batches at the same head out of the line", async () => {
    const { repo, b } = await greenBatch([11, 12, 13], { behind: true });
    const squash = repo.gh.squash;
    const refusal = "HTTP 403 Resource not accessible by integration";
    repo.gh.squash = async (n: number, sha: string, title: string, message: string) => {
      if (n !== 11) return squash(n, sha, title, message);
      repo.merges.push(`squash #${n}`);
      return { ok: false, status: 403, message: refusal };
    };
    const first = await repo.run();
    expect(first.closed).toEqual([b]);
    expect(first.dropped).toEqual([]);
    expect(repo.members()).toEqual([11, 12, 13]); // once: it may be GitHub's state of the moment
    expect(last(repo, 11)).toMatch(/in batch #\d+ into `dev`, waiting for its CI\. GitHub refused to merge it at this head \(HTTP 403 Resource not accessible by integration\) in an earlier batch; refused again, it leaves the line\./);

    repo.settle();
    const second = await repo.run();
    expect(second.dropped).toEqual([11]);
    expect(last(repo, second.closed[0])).toBe(
      `Merge train: nothing landed, and the landing stopped there: GitHub refused to merge #11 (${refusal}), a second time at this head, so it left the line. #11 #12 #13 did not land; the ones still queued go back to the line.`,
    );
    expect(second.log).toContain(`DROP #11 (GitHub refused to merge it twice at this head: ${refusal})`);
    expect(repo.pulls.get(11)).toMatchObject({ open: true, labels: [LABEL.failed] });
    expect(repo.comments.get(11)!.map((c) => c.body)).toEqual([
      `Merge train: GitHub refused to merge this pull request twice at this head, each time after its batch's CI was green (${refusal}), so it left the line: the rest of the line goes on without it. The queue app's permissions or GitHub's state of this pull request keep the app from merging it: add \`queue\` again to try once more (the train takes \`queue:failed\` off), or merge it by hand into \`dev\`.`,
    ]);
    expect(repo.members()).toEqual([12, 13]);
    repo.settle();
    await repo.run();
    expect(repo.landed).toEqual(["#12", "#13"]);
  });

  it("never blocks when only the first one could merge without a bypass: the rest go back to the line", async () => {
    const repo = fakeRepo();
    repo.rules.bypass = false;
    repo.add(11); // up to date with dev by itself
    repo.add(12, { behind: true });
    repo.add(13, { behind: true });
    const b = (await repo.run()).inFlight as number;
    repo.settle();
    const pauses: number[] = [];
    const r = await repo.run({ pause: async (ms: number) => void pauses.push(ms) });
    expect(repo.merges).toEqual(["squash #11", "squash #12", "squash #12", "squash #12"]);
    expect(pauses).toEqual([5000, 5000]);
    expect(repo.landed).toEqual(["#11"]);
    expect(r.closed).toEqual([b]);
    expect(repo.comments.get(b)!.map((c) => c.body)).toContainEqual(
      "Merge train: #11 landed on `dev`, and the landing stopped there: GitHub refused to merge #12 (HTTP 405 Repository rule violations found). #12 #13 did not land; the ones still queued go back to the line.",
    );
    expect(repo.members()).toEqual([12, 13]); // a new batch at once
    repo.settle();
    const again = await repo.run();
    expect(again.log.join("\n")).toMatch(/::warning::GitHub refused the squash merge of #12 .* lands by the rebase merge/);
    expect(repo.landed).toEqual(["#11", "#12", "#13"]);
  });

  it("tries a merge again when GitHub refuses it right after dev moved", async () => {
    const { repo } = await greenBatch();
    const squash = repo.gh.squash;
    let refusals = 2;
    repo.gh.squash = async (n: number, sha: string, title: string, message: string) => {
      if (n === 12 && refusals-- > 0) return { ok: false, status: 405, message: "HTTP 405 Base branch was modified. Review and try the merge again." };
      return squash(n, sha, title, message);
    };
    const pauses: number[] = [];
    const r = await repo.run({ pause: async (ms: number) => void pauses.push(ms) });
    expect(pauses).toEqual([5000, 5000]);
    expect(r.merged).toEqual([11, 12, 13]);
    expect(r.log.join("\n")).not.toMatch(/::(warning|error)::/);
  });

  it("says for each commit whether GitHub shows it as verified", async () => {
    const { repo } = await greenBatch();
    repo.unsigned.add("s12");
    const r = await repo.run();
    expect(r.log).toContain("VERIFIED #11: GitHub signed s11 (verified=true)");
    expect(r.log).toContain("::warning::#12 landed as s12, which is not verified (verified=false, reason: unsigned).");
    expect(r.log).toContain("VERIFIED #13: GitHub signed s13 (verified=true)");
    expect(r.merged).toEqual([11, 12, 13]); // a missing signature is a warning: the files are the tested ones
  });

  it("lands the half that waits behind a green half the same way", async () => {
    const repo = fakeRepo();
    for (const n of [11, 12, 13, 14]) repo.add(n);
    await repo.run();
    repo.settle([14]);
    await repo.run(); // red: [11 12] first, [13 14] noted to go right after
    repo.settle([14]);
    const r = await repo.run();
    expect(r.merged).toEqual([11, 12]);
    expect(repo.merges).toEqual(["squash #11", "squash #12"]);
    expect(repo.members()).toEqual([13, 14]);
  });
});

describe("one pull request alone", () => {
  it("merges an up-to-date, green pull request itself: no batch, no new CI run, no comment left", async () => {
    const repo = fakeRepo();
    repo.add(11, { ci: running });
    await repo.run(); // waits in line first, so it has a position comment
    expect(repo.comments.get(11)).toHaveLength(1);
    repo.runs.set("h11", green);
    const r = await repo.run();
    expect(r.merged).toEqual([11]);
    expect(r.opened).toEqual([]);
    expect(r.inFlight).toBeNull();
    expect(repo.landed).toEqual(["#11"]);
    expect(repo.tips.dev).toBe("s11");
    expect(repo.pulls.get(11)).toMatchObject({ open: false, merged: true, labels: [] });
    expect(repo.comments.get(11)).toEqual([]); // the position comment goes, and no "Merged via"
    expect(repo.pushes).toEqual([]);
  });

  it("rebases a pull request that is behind, then merges it once CI is green on exactly that commit", async () => {
    const repo = fakeRepo();
    repo.add(11, { behind: true });
    const r = await repo.run();
    expect(r.opened).toEqual([]);
    expect(r.inFlight).toBe(11);
    const head = repo.pulls.get(11)!.sha;
    expect(repo.pushes).toEqual([`fix-11=${head}`]);
    expect(repo.alone(11)).toMatchObject({ sha: head, baseSha: "dev0", retried: false });
    expect(repo.comments.get(11)![0].body).toMatch(/next into `dev`, alone/);
    expect(repo.comments.get(11)![0].body).toMatch(/merge-train:head h11 /); // the reviewed head stays on record

    // A second pull request queued meanwhile waits behind it, and the flight survives a restart (state is re-read).
    repo.add(12, { behind: true });
    repo.runs.set(head, running);
    const wait = await repo.run();
    expect(wait.inFlight).toBe(11);
    expect(repo.comments.get(12)![0].body).toMatch(/\*\*1st\*\*/);
    expect(repo.landed).toEqual([]);

    repo.settle();
    const done = await repo.run();
    expect(done.merged).toEqual([11]);
    expect(repo.landed).toEqual(["#11"]);
    expect(repo.pulls.get(11)).toMatchObject({ merged: true, labels: [] });
    expect(repo.comments.get(11)).toEqual([]);
    expect(done.inFlight).toBe(12); // next, alone: rebased onto the new tip in the same run
    expect(repo.alone(12)).toMatchObject({ baseSha: "s11" }); // dev's tip is GitHub's squash commit of #11
  });

  it("re-evaluates from scratch when the author pushes during the flight: the new head leaves the line", async () => {
    const repo = fakeRepo();
    repo.add(11, { behind: true });
    await repo.run();
    repo.pulls.get(11)!.sha = "h11b";
    repo.runs.set("h11b", green);
    const r = await repo.run();
    expect(r.dropped).toEqual([11]);
    expect(r.inFlight).toBeNull();
    expect(repo.landed).toEqual([]);
    expect(repo.pulls.get(11)!.labels).toEqual([]);
    expect(repo.comments.get(11)!.map((c) => c.body)).toEqual([expect.stringMatching(/new commits after it was queued/)]);
  });

  it("starts over when its push lost the lease: the reviewed head stays vouched for", async () => {
    const repo = fakeRepo();
    repo.add(11, { behind: true });
    const push = repo.git.pushHead;
    repo.git.pushHead = async () => ({ ok: false, message: "! [rejected] (stale info)" });
    const r = await repo.run();
    expect(r.log.join("\n")).toMatch(/Could not push the rebase of #11/);
    expect(repo.pulls.get(11)!.sha).toBe("h11");
    repo.git.pushHead = push;
    const again = await repo.run();
    expect(again.dropped).toEqual([]);
    expect(again.inFlight).toBe(11);
    expect(repo.pulls.get(11)!.sha).toBe(repo.alone(11)!.sha);
  });

  it("keeps a lone pull request in line when the push of a second rebase fails: the train's first rebase stays vouched for", async () => {
    // Its mark named the second rebase, which the branch never got: the next run read the first one as an author's push.
    const repo = fakeRepo();
    repo.add(11, { behind: true });
    await repo.run();
    const first = repo.pulls.get(11)!.sha;
    expect(first).not.toBe("h11");
    repo.settle();
    repo.tips.dev = "dev1";
    const push = repo.git.pushHead;
    repo.git.pushHead = async () => ({ ok: false, message: "fatal: unable to access 'https://github.com/…': Could not resolve host: github.com" });
    const r = await repo.run();
    expect(r.log.join("\n")).toMatch(/Could not push the rebase of #11/);
    expect(repo.pulls.get(11)!.sha).toBe(first);
    expect(repo.alone(11)!.sha).not.toBe(first);
    repo.git.pushHead = push;
    const again = await repo.run();
    expect(again.dropped).toEqual([]);
    expect(again.inFlight).toBe(11);
    expect(repo.pulls.get(11)!.sha).toBe(repo.alone(11)!.sha);
    expect(repo.pulls.get(11)!.labels).toContain(LABEL.queue);
    // An author's push on top of it still leaves the line.
    repo.git.pushHead = async () => ({ ok: false, message: "fatal: unable to access" });
    repo.settle();
    repo.tips.dev = "dev2";
    await repo.run();
    repo.pulls.get(11)!.sha = "h11b";
    repo.runs.set("h11b", green);
    expect((await repo.run()).dropped).toEqual([11]);
  });

  it("pushes the second run again when the push of a red lone pull request's second rebase failed, and blames it only after that run", async () => {
    // Its head stayed on the train's first rebase, red: not in flight (the mark names the second one) and not boardable
    // (red), it sat in line under "CI Success is red" with no second run and no `queue:failed`.
    const repo = fakeRepo();
    repo.add(11, { behind: true });
    await repo.run();
    const first = repo.pulls.get(11)!.sha;
    repo.settle([11]);
    const push = repo.git.pushHead;
    repo.git.pushHead = async () => ({ ok: false, message: "fatal: unable to access 'https://github.com/…': Could not resolve host: github.com" });
    await repo.run();
    expect(repo.pulls.get(11)!.sha).toBe(first);
    expect(repo.alone(11)).toMatchObject({ retried: true, from: first });
    repo.git.pushHead = push;
    const again = await repo.run();
    expect(again.inFlight).toBe(11);
    const second = repo.pulls.get(11)!.sha;
    expect(second).not.toBe(first);
    expect(repo.alone(11)).toMatchObject({ sha: second, retried: true });
    expect(repo.pulls.get(11)!.labels).toContain(LABEL.queue);
    repo.settle([11]);
    expect((await repo.run()).failed).toEqual([11]);
    expect(repo.pulls.get(11)!.labels).toEqual([LABEL.failed]);
  });

  describe("a lone pull request whose second rebase was never pushed, held or a draft since", () => {
    // Its head is still the first rebase, so the mark's sha is not its head. That pushed the second rebase again before
    // looking at a hold: a held branch was force-pushed, and a review's hold, which ends on a new head, ended on the
    // train's own push, so a pull request with changes needed landed. Parked, its position comment lost the mark, so after
    // the hold nothing pushed that rebase and a red first one waited for good.
    const unpushed = async () => {
      const repo = fakeRepo();
      repo.add(11, { behind: true });
      await repo.run();
      const first = repo.pulls.get(11)!.sha;
      repo.settle([11]);
      const push = repo.git.pushHead;
      repo.git.pushHead = async () => ({ ok: false, message: "fatal: unable to access 'https://github.com/…': Could not resolve host: github.com" });
      await repo.run();
      repo.git.pushHead = push;
      expect(repo.alone(11)).toMatchObject({ retried: true, from: first });
      return { repo, first, pushes: repo.pushes.length };
    };

    /** The hold is over: the next run pushes the promised second rebase, with `retried` kept. */
    const pushedAfter = async (repo: ReturnType<typeof fakeRepo>, first: string, pushes: number, now?: number) => {
      expect((await repo.run(now === undefined ? undefined : { now })).inFlight).toBe(11);
      expect(repo.pushes).toHaveLength(pushes + 1);
      const second = repo.pulls.get(11)!.sha;
      expect(second).not.toBe(first);
      expect(repo.alone(11)).toMatchObject({ sha: second, retried: true });
    };

    it("leaves a branch put on hold alone, and pushes the second rebase once the hold comes off", async () => {
      const { repo, first, pushes } = await unpushed();
      repo.pulls.get(11)!.labels.push(HOLD);
      for (let i = 0; i < 2; i++) expect((await repo.run()).inFlight).toBeNull();
      expect(repo.pulls.get(11)!.sha).toBe(first);
      expect(repo.pushes).toHaveLength(pushes);
      expect(repo.alone(11)).toMatchObject({ retried: true, from: first });
      repo.pulls.get(11)!.labels = repo.pulls.get(11)!.labels.filter((l) => l !== HOLD);
      await pushedAfter(repo, first, pushes);
      repo.settle([11]);
      expect((await repo.run()).failed).toEqual([11]);
      expect(repo.pulls.get(11)!.labels).toEqual([LABEL.failed]);
    });

    it("leaves a draft alone, and pushes the second rebase once it is ready again", async () => {
      const { repo, first, pushes } = await unpushed();
      repo.pulls.get(11)!.draft = true;
      await repo.run();
      expect(repo.pulls.get(11)!.sha).toBe(first);
      expect(repo.pushes).toHaveLength(pushes);
      repo.pulls.get(11)!.draft = false;
      await pushedAfter(repo, first, pushes);
      repo.settle();
      await repo.run();
      expect(repo.landed).toContain("#11");
    });

    it("does not land one a reviewer asked changes of on its head, and pushes the second rebase once approved", async () => {
      const { repo, first, pushes } = await unpushed();
      const now = Date.now();
      const review = (id: number, verdict: string, at: number) => ({ id, body: `Review: ${verdict} (head ${first.slice(0, 7)})`, user: { login: "MiguelMedeiros" }, created_at: new Date(at).toISOString(), author_association: "OWNER" });
      repo.comments.set(11, [...(repo.comments.get(11) ?? []), review(777, "changes needed", now - 60_000)]);
      await repo.run({ now });
      expect(repo.pushes).toHaveLength(pushes);
      repo.settle();
      await repo.run({ now: now + 60_000 });
      expect(repo.landed).not.toContain("#11");
      expect(repo.pushes).toHaveLength(pushes);
      repo.comments.set(11, [...(repo.comments.get(11) ?? []), review(778, "approved", now + 90_000)]);
      await pushedAfter(repo, first, pushes, now + 120_000);
      repo.settle();
      await repo.run({ now: now + 180_000 });
      expect(repo.landed).toContain("#11");
    });

    it("does not push the second rebase of one with changes needed on its queued (reviewed) head", async () => {
      const { repo, first, pushes } = await unpushed();
      const now = Date.now();
      repo.comments.get(11)!.push({ id: 779, body: "Review: changes needed (head h11)", user: { login: "MiguelMedeiros" }, created_at: new Date(now - 60_000).toISOString(), author_association: "OWNER" });
      await repo.run({ now });
      expect(repo.pulls.get(11)!.sha).toBe(first);
      expect(repo.pushes).toHaveLength(pushes);
    });

    it("does not land the pushed second rebase of one with changes needed on the train's first rebase", async () => {
      const { repo, first, pushes } = await unpushed();
      await pushedAfter(repo, first, pushes);
      const now = Date.now();
      repo.comments.get(11)!.push({ id: 780, body: `Review: changes needed (head ${first.slice(0, 7)})`, user: { login: "MiguelMedeiros" }, created_at: new Date(now - 60_000).toISOString(), author_association: "OWNER" });
      repo.settle();
      await repo.run({ now });
      expect(repo.landed).not.toContain("#11");
    });

    it("keeps the mark of one whose rebase was pushed, held while its CI ran: red after the hold, it gets its second run", async () => {
      const repo = fakeRepo();
      repo.add(11, { behind: true });
      await repo.run();
      const first = repo.pulls.get(11)!.sha;
      const pushes = repo.pushes.length;
      repo.pulls.get(11)!.labels.push(HOLD);
      expect((await repo.run()).inFlight).toBeNull();
      expect(repo.alone(11)).toMatchObject({ sha: first, retried: false });
      repo.settle([11]);
      repo.pulls.get(11)!.labels = repo.pulls.get(11)!.labels.filter((l) => l !== HOLD);
      await pushedAfter(repo, first, pushes);
    });

    it("lets another one go alone while it is parked, and that one keeps its mark: red, it gets its second run, then the parked one flies", async () => {
      const repo = fakeRepo();
      repo.add(11, { behind: true });
      await repo.run();
      repo.pulls.get(11)!.labels.push(HOLD);
      repo.add(12, { behind: true });
      expect((await repo.run()).inFlight).toBe(12);
      const first = repo.pulls.get(12)!.sha;
      repo.settle([12]);
      for (let i = 0; i < 2; i++) await repo.run();
      repo.pulls.get(11)!.labels = repo.pulls.get(11)!.labels.filter((l) => l !== HOLD);
      expect(repo.alone(11)).not.toBeNull();
      const r = await repo.run();
      expect(r.inFlight).toBe(12);
      expect(repo.pulls.get(12)!.sha).not.toBe(first);
      expect(repo.alone(12)).toMatchObject({ sha: repo.pulls.get(12)!.sha, retried: true });
      expect(repo.alone(11)).not.toBeNull();
      repo.settle([12]);
      expect((await repo.run()).failed).toEqual([12]);
      expect(repo.pulls.get(12)!.labels).toEqual([LABEL.failed]);
      repo.settle();
      for (let i = 0; i < 3 && !repo.landed.includes("#11"); i++) {
        await repo.run();
        repo.settle();
      }
      expect(repo.landed).toContain("#11");
    });

    it("keeps one parked before in flight once it flies again, when another parked one's hold ends after", async () => {
      const repo = fakeRepo();
      repo.add(11, { behind: true });
      await repo.run();
      repo.pulls.get(11)!.labels.push(HOLD);
      repo.add(12, { behind: true });
      expect((await repo.run()).inFlight).toBe(12);
      const rebase = repo.pulls.get(12)!.sha;
      repo.pulls.get(12)!.labels.push(HOLD);
      await repo.run();
      expect(repo.alone(12)).toMatchObject({ sha: rebase, parked: true });
      repo.pulls.get(12)!.labels = repo.pulls.get(12)!.labels.filter((l) => l !== HOLD);
      expect((await repo.run()).inFlight).toBe(12);
      expect(repo.alone(12)).not.toHaveProperty("parked");
      // 11's hold ends while 12's CI runs: 12 stays in flight, on the same rebase.
      repo.pulls.get(11)!.labels = repo.pulls.get(11)!.labels.filter((l) => l !== HOLD);
      expect((await repo.run()).inFlight).toBe(12);
      expect(repo.pulls.get(12)!.sha).toBe(rebase);
      repo.settle();
      await repo.run();
      expect(repo.landed[0]).toBe("#12");
    });
  });

  it("sends a lone pull request that changes a workflow and is behind dev to a coordinator, with no rebase push", async () => {
    // Before, it was rebased and pushed, GitHub refused the push, and it left the line with `queue:failed`.
    const repo = fakeRepo();
    repo.add(21, { behind: true });
    repo.files.set(21, [".github/workflows/ci.yml"]);
    let tries = 0;
    repo.git.pushHead = async (branch: string, sha: string) => {
      tries++;
      return { ok: false, message: `! [remote rejected] ${sha} -> ${branch} (refusing to allow a GitHub App to create or update workflow \`.github/workflows/ci.yml\` without \`workflows\` permission)` };
    };
    const r = await repo.run();
    expect(r.dropped).toEqual([21]);
    expect(r.inFlight).toBeNull();
    expect(repo.pulls.get(21)!.labels).toEqual([LABEL.handMerge]);
    expect(repo.comments.get(21)!.map((c) => c.body)).toEqual([expect.stringMatching(/changes a workflow \(\.github\/workflows\/ci\.yml\)/)]);
    expect(repo.comments.get(21)![0].body).toMatch(/adds `queue` again[^.]*\(the train takes `queue:hand-merge` off\)\.$/);
    await repo.run();
    expect(tries).toBe(0);
    // A diff that lists no workflow (changed and changed back): the push of its rebase is refused, and the comment
    // names the one GitHub refused.
    repo.add(22, { behind: true });
    repo.files.set(22, ["README.md"]);
    expect((await repo.run()).dropped).toEqual([22]);
    expect(repo.pulls.get(22)!.labels).toEqual([LABEL.handMerge]);
    expect(repo.comments.get(22)!.at(-1)!.body).toMatch(/changes a workflow \(\.github\/workflows\/ci\.yml\)/);
    // GitHub lists no files for a pull request of 3000 or more: the same, where every run threw on the list.
    repo.add(23, { behind: true });
    repo.files.set(23, null);
    expect((await repo.run()).dropped).toEqual([23]);
    expect(repo.comments.get(23)!.at(-1)!.body).toMatch(/changes a workflow \(\.github\/workflows\/ci\.yml\)/);
    expect(tries).toBe(2);
  });

  it("says so when GitHub refuses the push of a lone pull request's rebase, and takes it out of the line the second time", async () => {
    // A branch rule, or a push the queue app's token may not do: else every run rebased it again, and its comment waited
    // for CI Success on a commit its branch never got.
    const repo = fakeRepo();
    repo.add(11, { behind: true });
    // git names the commit it pushed, a new rebase at every run: still the same refusal.
    let run = 0;
    repo.git.pushHead = async () => ({ ok: false, message: `! [remote rejected] ${String(++run).repeat(40)} -> fix-11 (push declined due to repository rule violations)` });
    const r = await repo.run();
    expect(r.dropped).toEqual([]);
    expect(repo.pulls.get(11)!.sha).toBe("h11");
    const position = repo.comments.get(11)!.at(-1)!.body;
    expect(position).toMatch(/GitHub refused the push of that rebase to its branch: ! \[remote rejected\] 1{40} -> fix-11 \(push declined due to repository rule violations\)\./);
    expect(position).not.toMatch(/waiting for CI Success/);
    const again = await repo.run();
    expect(again.dropped).toEqual([11]);
    expect(again.inFlight).toBeNull();
    expect(repo.pulls.get(11)!.labels).toEqual([LABEL.failed]);
    expect(repo.comments.get(11)!.map((c) => c.body)).toEqual([expect.stringMatching(/refused the push of its rebase onto `dev` twice \(! \[remote rejected\] .*rule violations\)\)/)]);
  });

  it("sends a lone pull request refused for a workflow to a coordinator even after GitHub refused its push for another rule", async () => {
    // Two refusals in a row take it out with `queue:failed`, but a workflow refusal is the coordinator's lane.
    const repo = fakeRepo();
    repo.add(11, { behind: true });
    let run = 0;
    repo.git.pushHead = async () =>
      ++run === 1
        ? { ok: false, message: `! [remote rejected] ${"1".repeat(40)} -> fix-11 (push declined due to repository rule violations)` }
        : { ok: false, message: `! [remote rejected] ${"2".repeat(40)} -> fix-11 (refusing to allow a GitHub App to create or update workflow \`.github/workflows/ci.yml\` without \`workflows\` permission)` };
    expect((await repo.run()).dropped).toEqual([]);
    expect((await repo.run()).dropped).toEqual([11]);
    expect(repo.pulls.get(11)!.labels).toEqual([LABEL.handMerge]);
    expect(repo.comments.get(11)!.at(-1)!.body).toMatch(/changes a workflow \(\.github\/workflows\/ci\.yml\)/);
  });

  it("keeps a lone pull request in line when its push fails for a reason that passes (network, GitHub's own error), run after run", async () => {
    // GitHub's own failures come as `[remote rejected]` too: two in a row (an incident between runs) said a branch rule
    // refused the push and dropped a good pull request.
    for (const message of [
      "fatal: unable to access 'https://github.com/o/r/': Could not resolve host: github.com",
      "error: RPC failed; HTTP 500 curl 22 The requested URL returned error: 500",
      `! [remote rejected] ${"a".repeat(40)} -> fix-11 (Internal Server Error)`,
      `! [remote rejected] ${"a".repeat(40)} -> fix-11 (failure)`,
      `! [remote rejected] ${"a".repeat(40)} -> fix-11 (failed to update ref)`,
    ]) {
      const repo = fakeRepo();
      repo.add(11, { behind: true });
      repo.git.pushHead = async () => ({ ok: false, message });
      for (let i = 0; i < 3; i++) expect((await repo.run()).dropped).toEqual([]);
      expect(repo.pulls.get(11)!.labels).toContain(LABEL.queue);
      expect(repo.comments.get(11)!.at(-1)!.body).not.toMatch(/refused/);
    }
  });

  it("keeps its mark whole when GitHub's refusal holds `<!--` or `-->`, and reads it back at the next run", async () => {
    const repo = fakeRepo();
    repo.add(11, { behind: true });
    const message = "! [remote rejected] fix-11 -> fix-11 (pre-receive hook declined: <!-- merge-train:x --> no)";
    repo.git.pushHead = async () => ({ ok: false, message });
    await repo.run();
    const position = repo.comments.get(11)!.at(-1)!.body;
    const mark = position.match(/<!-- merge-train:alone (.*?) -->/)![1];
    expect(JSON.parse(mark).refused).toBe(message);
    expect(position).not.toContain("<!-- merge-train:x");
    expect((await repo.run()).dropped).toEqual([11]);
  });

  it("leaves out of its comment any credentials in the URL of a refused push", async () => {
    const repo = fakeRepo();
    repo.add(11, { behind: true });
    repo.git.pushHead = async () => ({ ok: false, message: "fatal: unable to access 'https://x-access-token:secret@github.com/o/r/': The requested URL returned error: 403" });
    await repo.run();
    const position = repo.comments.get(11)!.at(-1)!.body;
    expect(position).toContain("unable to access 'https://github.com/o/r/': The requested URL returned error: 403");
    expect(position).not.toContain("secret");
  });

  it("gives a red pull request one more run on a fresh rebase, then queue:failed", async () => {
    const repo = fakeRepo();
    repo.add(11, { behind: true });
    await repo.run();
    const first = repo.pulls.get(11)!.sha;
    repo.settle([11]);
    await repo.run();
    const second = repo.pulls.get(11)!.sha;
    expect(second).not.toBe(first);
    expect(repo.alone(11)).toMatchObject({ sha: second, retried: true });
    expect(repo.comments.get(11)![0].body).toMatch(/a second run, after a red one/);
    repo.settle([11]);
    const r = await repo.run();
    expect(r.failed).toEqual([11]);
    expect(r.opened).toEqual([]);
    expect(repo.pulls.get(11)!.labels).toEqual([LABEL.failed]);
    expect(repo.comments.get(11)!.map((c) => c.body)).toEqual([expect.stringMatching(/failed twice with only this pull request on `dev`/)]);
    expect(repo.comments.get(11)![0].body).toContain(`; red: [\`Frontend lint and types\`](${LINT_LOG})). Fix it,`);
  });

  it("lands a flake on its second run", async () => {
    const repo = fakeRepo();
    repo.add(11, { behind: true });
    await repo.run();
    repo.settle([11]);
    await repo.run();
    repo.settle();
    await repo.run();
    expect(repo.landed).toEqual(["#11"]);
  });

  it("blames nobody while the base itself is red", async () => {
    const repo = fakeRepo();
    repo.add(11, { behind: true });
    await repo.run();
    const head = repo.pulls.get(11)!.sha;
    repo.runs.set("dev0", red);
    repo.settle([11]);
    const held = await repo.run();
    expect(held.log.join("\n")).toMatch(/HOLD #11: .*itself is red/);
    expect(repo.pulls.get(11)!.sha).toBe(head);
    expect(repo.alone(11)!.retried).toBe(false);
    // Its own CI Success is red: the comment says the train waits for `dev`, not for its CI.
    const said = repo.comments.get(11)!.at(-1)!.body;
    expect(said).toMatch(/on hold: CI Success on `dev` itself is red/);
    expect(said).not.toMatch(/waiting for CI Success/);
    expect(repo.alone(11)).toMatchObject({ sha: head });
  });

  it("rebases again when the base moves under it, and never lands green on an old tip", async () => {
    const repo = fakeRepo();
    repo.add(11, { behind: true });
    await repo.run();
    const head = repo.pulls.get(11)!.sha;
    repo.settle();
    repo.tips.dev = "dev1";
    const r = await repo.run();
    expect(repo.landed).toEqual([]);
    expect(r.inFlight).toBe(11);
    expect(repo.pulls.get(11)!.sha).not.toBe(head);
    expect(repo.alone(11)).toMatchObject({ baseSha: "dev1" });
  });

  it("lets one turned into a draft mid-flight wait in line, its rebased head still vouched for", async () => {
    const repo = fakeRepo();
    repo.add(11, { behind: true });
    await repo.run();
    const head = repo.pulls.get(11)!.sha;
    repo.settle();
    repo.pulls.get(11)!.draft = true;
    repo.add(12);
    const r = await repo.run();
    expect(repo.landed).toEqual(["#12"]); // a draft waits and others go, as in the batch line
    expect(repo.comments.get(11)![0].body).toMatch(/1st\*\*\. Waiting: it is a draft/);
    repo.pulls.get(11)!.draft = false;
    const again = await repo.run();
    expect(r.dropped).toEqual([]);
    expect(again.dropped).toEqual([]);
    expect(again.inFlight).toBe(11); // dev moved (#12): rebased again from the train's own head
    expect(repo.pulls.get(11)!.sha).not.toBe(head);
  });

  it("rebases again when CI never started on its commit", async () => {
    const repo = fakeRepo();
    repo.add(11, { behind: true });
    await repo.run({ now: Date.parse("2026-10-08T00:00:00Z"), maxWait: 0 });
    const head = repo.pulls.get(11)!.sha;
    await repo.run({ now: Date.parse("2026-10-08T00:10:00Z"), maxWait: 0 });
    expect(repo.pulls.get(11)!.sha).toBe(head);
    await repo.run({ now: Date.parse("2026-10-08T00:30:00Z"), maxWait: 0 });
    expect(repo.pulls.get(11)!.sha).not.toBe(head);
  });

  it("pushes a fresh commit at once for one back from a closed batch at the tip, whose own CI the batch cancelled", async () => {
    const repo = fakeRepo();
    const at = (min: number) => Date.parse("2026-10-08T00:00:00Z") + min * 60_000;
    repo.add(31, { ci: running }); // holds dev's tip
    repo.drafts.set("h31", fastGreen);
    repo.going.set("h31", [777]);
    repo.add(32, { behind: true });
    repo.add(33, { behind: true });
    await repo.run({ now: at(0), maxWait: 0 });
    expect(repo.members()).toEqual([31, 32, 33]);
    expect(repo.cancelled).toEqual([777]);
    // The batch closes without landing it (the others lost `queue`): #31 is back with its own run cancelled.
    repo.runs.set("h31", [{ ...running[0], status: "completed", conclusion: "cancelled" }]);
    for (const n of [32, 33]) repo.pulls.get(n)!.labels = [];
    const r = await repo.run({ now: at(1), maxWait: 0 });
    expect(r.inFlight).toBe(31);
    // No run is going on h31 and none would start there: a new head starts one, without waiting CI_START_TIMEOUT.
    expect(repo.pulls.get(31)!.sha).not.toBe("h31");
    expect(repo.pushes).toEqual([`fix-31=${repo.pulls.get(31)!.sha}`]);
    expect(repo.alone(31)?.sha).toBe(repo.pulls.get(31)!.sha);
    repo.settle();
    expect((await repo.run({ now: at(6), maxWait: 0 })).merged).toEqual([31]);
  });

  it.each(["sibling", "events"])("takes a lone pull request whose runs never count out of flight (%s), so the line goes on", async (why) => {
    const repo = fakeRepo();
    const at = (min: number) => Date.parse("2026-10-08T00:00:00Z") + min * 60_000;
    repo.add(11, { behind: true });
    expect((await repo.run({ now: at(0), maxWait: 0 })).inFlight).toBe(11);
    const head = repo.pulls.get(11)!.sha;
    repo.add(12, { behind: true });
    if (why === "sibling") repo.pulls.set(13, { ...repo.pulls.get(11)!, number: 13, base: "epic/x", labels: [], open: true });
    else repo.events.get(11)!.push(...Array.from({ length: 1000 }, () => ({ event: "mentioned", created_at: "2026-10-08T00:01:00Z" })));
    // CI is green on the train's rebase, from the pull request event on its branch: a run own() refuses.
    repo.runs.set(head, green);
    repo.kinds.set(head, { event: "pull_request", head_branch: "fix-11" });
    const r = await repo.run({ now: at(21), maxWait: 0 });
    const log = r.log.join("\n");
    expect(log).not.toMatch(/CI never started on #11/);
    expect(r.inFlight).toBe(12);
    expect(repo.pushes.filter((p) => p.startsWith("fix-11="))).toEqual([`fix-11=${head}`]); // not rebased again
    if (why === "sibling") expect(repo.comments.get(11)![0].body).toMatch(/Waiting: another pull request from its branch \(#13 into `epic\/x`\)/);
    else expect(log).toMatch(/#11 waits: it has more events than the train reads/);
    repo.settle();
    const later = await repo.run({ now: at(42), maxWait: 0 });
    expect(later.merged).toEqual([12]);
    expect(later.log.join("\n")).not.toMatch(/CI never started on #11/);
    expect(repo.pushes.filter((p) => p.startsWith("fix-11="))).toHaveLength(1);
  });

  /** #12 from #11's branch into `epic/x`, open and not queued: one head, two pull requests. */
  const twin = (repo: ReturnType<typeof fakeRepo>, extra: Partial<Pr> = {}) => repo.pulls.set(12, { ...repo.pulls.get(11)!, number: 12, base: "epic/x", labels: [], open: true, ...extra });

  it("goes the batch way, pushing nothing to its branch, when another open pull request into another base heads it, and lands there", async () => {
    // Alone, the train rebased fix-11 onto dev and pushed it: #12's head moved too (the epic's pull request then held
    // dev's commits), and the next run refused #11's green run as not its own (#12 ran it too), so neither moved.
    const repo = fakeRepo();
    repo.add(11, { ci: running, behind: true });
    repo.drafts.set("h11", fastGreen);
    twin(repo);
    const r = await repo.run();
    expect(repo.pushes).toEqual([]);
    expect(repo.pulls.get(11)!.sha).toBe("h11");
    expect(repo.pulls.get(12)!.sha).toBe("h11");
    expect(repo.members()).toEqual([11]);
    expect(r.inFlight).toBe(repo.batch()!.number);
    expect(r.log.join("\n")).toMatch(/ALONE #11: its branch `fix-11` is also the head of #12 into `epic\/x`, so the train does not push to it; it goes the batch way/);
    repo.settle();
    const done = await repo.run();
    expect(done.merged).toEqual([11]);
    expect(repo.landed).toEqual(["#11"]);
    expect(repo.pushes).toEqual([]);
    expect(repo.pulls.get(12)).toMatchObject({ open: true, sha: "h11" });
    expect(repo.pulls.get(12)!.merged).toBeFalsy();
  });

  it("cancels no CI run on a head another open pull request into another base shares, boarding or waiting behind", async () => {
    // The runs on a commit do not tell whose they are: #12's full run on that head was cancelled with #11's, and nothing
    // started it again.
    const repo = fakeRepo();
    for (const n of [11, 13, 14]) {
      repo.add(n, { ci: running });
      repo.drafts.set(`h${n}`, fastGreen);
      repo.going.set(`h${n}`, [100 + n]);
    }
    twin(repo);
    const r = await repo.run();
    expect(repo.members()).toEqual([11, 13, 14]);
    expect(repo.cancelled).toEqual([113, 114]);
    expect(r.log).toContain("Not cancelling #11's own CI: its branch `fix-11` is also the head of #12 into `epic/x`, and a run on its head may be that one's.");
    // Waiting in line behind the base on a green fast tier: the same.
    const next = fakeRepo();
    for (const n of [15, 16]) next.add(n);
    await next.run();
    next.add(11, { ci: running, behind: true });
    next.drafts.set("h11", fastGreen);
    next.going.set("h11", [111]);
    twin(next);
    const waiting = await next.run();
    expect(next.cancelled).toEqual([]);
    expect(waiting.log).toContain("Not cancelling #11's own CI: its branch `fix-11` is also the head of #12 into `epic/x`, and a run on its head may be that one's.");
  });

  it.each(["cut", "unread"])("cancels no CI run on a boarding pull request's head when the list of its branch's pull requests is %s", async (how) => {
    const repo = fakeRepo();
    repo.add(11, { ci: running });
    repo.drafts.set("h11", fastGreen);
    repo.going.set("h11", [111]);
    repo.gh.headPulls = how === "cut" ? async () => Object.assign([], { truncated: true }) : async () => Promise.reject(new Error("HTTP 502 Bad Gateway"));
    const r = await repo.run();
    expect(repo.members()).toEqual([11]);
    expect(repo.cancelled).toEqual([]);
    expect(r.log.join("\n")).toMatch(/Not cancelling #11's own CI: (its branch `fix-11` heads more pull requests than the train reads|the train could not read which pull requests its branch `fix-11` heads \(HTTP 502 Bad Gateway\))/);
  });

  it("tells a pull request on a head another open pull request shares that its own CI run goes on, aboard or waiting behind", async () => {
    // Its comment said the train cancels that run, while the run went on (and could go red on its page).
    const repo = fakeRepo();
    for (const n of [11, 13]) {
      repo.add(n, { ci: running });
      repo.drafts.set(`h${n}`, fastGreen);
      repo.going.set(`h${n}`, [100 + n]);
    }
    twin(repo);
    await repo.run();
    expect(repo.members()).toEqual([11, 13]);
    const said = (r: typeof repo, n: number) => r.comments.get(n)!.at(-1)!.body;
    expect(said(repo, 11)).toContain(
      "Its own full CI is not needed: the batch's CI is its gate. The train leaves that run going, as its branch also heads #12, and that run may be that one's; its result does not hold this pull request back, and a push would take it out of the line.",
    );
    expect(said(repo, 11)).not.toMatch(/cancel/i);
    // Its own branch only: unchanged.
    expect(said(repo, 13)).toMatch(/the batch's CI is its gate, so the train cancels that run if it is still going\. Cancelled checks here are not failures/);
    // Waiting in line behind the base on a green fast tier: its full run goes on, and a red one would hold it.
    const next = fakeRepo();
    for (const n of [15, 16]) next.add(n);
    await next.run();
    for (const n of [11, 17]) {
      next.add(n, { ci: running, behind: true });
      next.drafts.set(`h${n}`, fastGreen);
      next.going.set(`h${n}`, [100 + n]);
    }
    twin(next);
    await next.run();
    expect(next.cancelled).toEqual([117]);
    expect(said(next, 11)).toContain(
      "1st**. It can board on its fast tier (CI Success (draft)). The train leaves its own full CI run going, as its branch also heads #12, and that run may be that one's; should that run go red before it boards, it waits until the failed jobs pass on a re-run, and a push would take it out of the line.",
    );
    expect(said(next, 11)).not.toMatch(/cancel/i);
    expect(said(next, 17)).toMatch(/2nd\*\*\. It can board on its fast tier \(CI Success \(draft\)\): while its head is behind `dev`, the train cancels its own full CI run, which it would not land on\. Cancelled checks here are not failures/);
  });

  it.each(["cut", "unread"])("tells a pull request whose branch's list of pull requests is %s that its own CI run goes on, aboard or waiting behind", async (how) => {
    const lost = (r: ReturnType<typeof fakeRepo>) => {
      r.gh.headPulls = how === "cut" ? async () => Object.assign([], { truncated: true }) : async () => Promise.reject(new Error("HTTP 502 Bad Gateway"));
    };
    const repo = fakeRepo();
    repo.add(11, { ci: running });
    repo.drafts.set("h11", fastGreen);
    repo.going.set("h11", [111]);
    lost(repo);
    await repo.run();
    expect(repo.members()).toEqual([11]);
    const said = (r: typeof repo, n: number) => r.comments.get(n)!.at(-1)!.body;
    expect(said(repo, 11)).toContain("The train leaves that run going, as it could not read every pull request its branch heads, and that run may be another one's; its result does not hold this pull request back");
    expect(said(repo, 11)).not.toMatch(/cancel/i);
    const next = fakeRepo();
    for (const n of [15, 16]) next.add(n);
    await next.run();
    next.add(11, { ci: running, behind: true });
    next.drafts.set("h11", fastGreen);
    next.going.set("h11", [111]);
    lost(next);
    await next.run();
    expect(next.cancelled).toEqual([]);
    expect(said(next, 11)).toContain("The train leaves its own full CI run going, as it could not read every pull request its branch heads, and that run may be another one's; should that run go red");
    expect(said(next, 11)).not.toMatch(/cancel/i);
  });

  it.each(["dev", "epic/x"])("cancels only its own branch's runs on a head an open pull request from another branch into %s shares, boarding or waiting behind", async (into) => {
    // A second branch at the same commit (a copy of the branch, opened again) ran CI for its own pull request: that
    // run was cancelled with #11's, and nothing started it again.
    const copy = (r: ReturnType<typeof fakeRepo>) => r.pulls.set(22, { ...r.pulls.get(11)!, number: 22, branch: "copy-11", base: into, labels: [], open: true });
    const repo = fakeRepo();
    for (const n of [11, 13, 14]) {
      repo.add(n, { ci: running });
      repo.drafts.set(`h${n}`, fastGreen);
      repo.going.set(`h${n}`, [100 + n]);
    }
    repo.going.set("h11", [1100, 2200]);
    repo.runBranch.set(1100, "fix-11").set(2200, "copy-11");
    copy(repo);
    const r = await repo.run();
    expect(repo.members()).toEqual([11, 13, 14]);
    expect(repo.cancelled).toEqual([1100, 113, 114]);
    expect(repo.going.get("h11")).toEqual([2200]);
    expect(r.log).toContain("CANCEL #11: its own CI run 1100 (the batch's CI is its gate)");
    // Waiting in line behind the base on a green fast tier: the same.
    const next = fakeRepo();
    for (const n of [15, 16]) next.add(n);
    await next.run();
    next.add(11, { ci: running, behind: true });
    next.drafts.set("h11", fastGreen);
    next.going.set("h11", [1110, 2210]);
    next.runBranch.set(1110, "fix-11").set(2210, "copy-11");
    copy(next);
    await next.run();
    expect(next.cancelled).toEqual([1110]);
    expect(next.going.get("h11")).toEqual([2210]);
  });

  it("cancels an aboard pull request's own run once the other pull request from its branch closes, as its comment then says", async () => {
    // Its comment switched to "the train cancels that run if it is still going" while nothing cancelled it.
    const repo = fakeRepo();
    for (const n of [11, 13]) {
      repo.add(n, { ci: running });
      repo.drafts.set(`h${n}`, fastGreen);
      repo.going.set(`h${n}`, [100 + n]);
    }
    twin(repo);
    await repo.run();
    expect(repo.members()).toEqual([11, 13]);
    expect(repo.cancelled).toEqual([113]);
    const said = () => repo.comments.get(11)!.at(-1)!.body;
    expect(said()).toContain("The train leaves that run going, as its branch also heads #12");
    // #12 still open: the run goes on, run after run.
    const still = await repo.run();
    expect(repo.cancelled).toEqual([113]);
    expect(still.log.join("\n")).not.toMatch(/CANCEL #11/);
    Object.assign(repo.pulls.get(12)!, { open: false, closedAt: "2026-10-08T00:10:00Z" });
    const r = await repo.run();
    expect(r.inFlight).toBe(repo.batch()!.number);
    expect(repo.cancelled).toEqual([113, 111]);
    expect(r.log).toContain("CANCEL #11: its own CI run 111 (the batch's CI is its gate)");
    expect(said()).toMatch(/the batch's CI is its gate, so the train cancels that run if it is still going\. Cancelled checks here are not failures/);
    // Asked once: later runs read no more runs for it.
    repo.going.set("h11", [112]);
    await repo.run();
    expect(repo.cancelled).toEqual([113, 111]);
  });

  it("still goes alone when the only other pull request from its branch is closed", async () => {
    const repo = fakeRepo();
    repo.add(11, { behind: true });
    twin(repo, { open: false, closedAt: "2026-10-02T00:00:00Z" });
    const r = await repo.run();
    expect(r.inFlight).toBe(11);
    expect(r.opened).toEqual([]);
    const head = repo.pulls.get(11)!.sha;
    expect(repo.pushes).toEqual([`fix-11=${head}`]);
    expect(repo.pulls.get(12)!.sha).toBe("h11");
  });

  it.each(["cut", "unread"])("goes the batch way when the list of its branch's pull requests is %s", async (how) => {
    const repo = fakeRepo();
    repo.add(11, { behind: true });
    repo.gh.headPulls = how === "cut" ? async () => Object.assign([], { truncated: true }) : async () => Promise.reject(new Error("HTTP 502 Bad Gateway"));
    const r = await repo.run();
    expect(repo.pushes).toEqual([]);
    expect(repo.members()).toEqual([11]);
    expect(r.log.join("\n")).toMatch(how === "cut" ? /ALONE #11: its branch `fix-11` heads more pull requests than the train reads/ : /ALONE #11: the train could not read which pull requests its branch `fix-11` heads \(HTTP 502 Bad Gateway\)/);
  });

  it("goes the batch way instead of rebasing a lone pull request again once another open pull request heads its branch", async () => {
    const repo = fakeRepo();
    repo.add(11, { behind: true });
    expect((await repo.run()).inFlight).toBe(11);
    const head = repo.pulls.get(11)!.sha;
    repo.runs.set(head, running);
    twin(repo);
    repo.tips.dev = "dev1"; // dev moved under the flight: alone, it would be rebased and pushed again
    const r = await repo.run();
    expect(repo.pushes).toEqual([`fix-11=${head}`]);
    expect(repo.pulls.get(12)!.sha).toBe(head);
    expect(repo.members()).toEqual([11]);
    expect(r.log.join("\n")).toMatch(/ALONE #11: its branch `fix-11` is also the head of #12 into `epic\/x`/);
  });

  it("takes a pull request that conflicts with the tip out of the line with queue:conflict", async () => {
    const repo = fakeRepo();
    repo.conflicts.add(11);
    repo.add(11, { behind: true });
    const r = await repo.run();
    expect(r.dropped).toEqual([11]);
    expect(r.inFlight).toBeNull();
    expect(repo.pushes).toEqual([]);
    expect(repo.pulls.get(11)!.labels).toEqual([LABEL.conflict]);
    expect(repo.comments.get(11)!.map((c) => c.body)).toEqual([expect.stringMatching(/conflicts with `dev`/)]);
  });

  it("takes a pull request git cannot fetch out of the line with queue:failed, alone too", async () => {
    const repo = fakeRepo();
    repo.missing.add(11);
    repo.add(11, { behind: true });
    const r = await repo.run();
    expect(r.dropped).toEqual([11]);
    expect(r.inFlight).toBeNull();
    expect(repo.pushes).toEqual([]);
    expect(repo.pulls.get(11)!.labels).toEqual([LABEL.failed]);
    expect(repo.comments.get(11)!.map((c) => c.body)).toEqual([expect.stringMatching(/could not fetch its head/)]);
    expect(repo.comments.get(11)![0].body).toMatch(/add `queue` again[^.]*\(the train takes `queue:failed` off\)\.$/);
    // Doing what the comment says puts it back in line: a new head pushed, its CI green, and `queue` added again.
    repo.missing.delete(11);
    repo.pulls.get(11)!.sha = "h11b";
    repo.runs.set("h11b", green);
    repo.pulls.get(11)!.labels.push(LABEL.queue);
    expect((await repo.run()).dropped).toEqual([]);
    expect(repo.pulls.get(11)!.labels).not.toContain(LABEL.failed);
    expect(repo.pushes).not.toEqual([]);
  });

  it("sends one that resolved its conflict in a merge of the base the batch way, where its head merges cleanly", async () => {
    const repo = fakeRepo();
    repo.unrebasable.add(11);
    repo.add(11, { behind: true });
    const r = await repo.run();
    expect(r.dropped).toEqual([]);
    expect(r.log).toContain("ALONE #11: its commits do not rebase onto `dev`; it goes the batch way.");
    expect(r.opened).toHaveLength(1);
    expect(repo.members()).toEqual([11]);
    expect(repo.pushes).toEqual([]); // its branch stays as the author left it
    expect(repo.pulls.get(11)!.labels).toEqual([LABEL.queue]);
    repo.settle();
    expect((await repo.run()).merged).toEqual([11]);
    expect(repo.landed).toEqual(["#11"]);
  });

  it("sends a rebased one the batch way when the base moves and its commits no longer replay, with its rerun still spent", async () => {
    const repo = fakeRepo();
    repo.add(11, { behind: true });
    await repo.run();
    repo.settle([11]);
    await repo.run(); // red once: a second run on a fresh rebase
    expect(repo.alone(11)!.retried).toBe(true);
    repo.tips.dev = "dev1";
    repo.unrebasable.add(11);
    const r = await repo.run();
    expect(repo.members()).toEqual([11]);
    expect(readState(repo.batch()!.body).retried).toBe(true);
    repo.settle([11]);
    const red = await repo.run();
    expect(red.failed).toEqual([11]); // no third run
    expect(r.dropped).toEqual([]);
  });

  it("still builds a batch for two or more, and never pushes to their branches", async () => {
    const repo = fakeRepo();
    repo.add(11, { behind: true });
    repo.add(12);
    const r = await repo.run();
    expect(r.opened).toHaveLength(1);
    expect(repo.members()).toEqual([11, 12]);
    expect(repo.pushes).toEqual([]);
  });

  it("fast-forwards an epic to the pull request's head, behind or not", async () => {
    const repo = fakeRepo();
    repo.add(11, { base: "epic/x" });
    const first = await repo.run({ base: "epic/x" });
    expect(repo.tips["epic/x"]).toBe("h11");
    repo.add(12, { base: "epic/x", behind: true });
    await repo.run({ base: "epic/x" });
    const head = repo.pulls.get(12)!.sha;
    expect(repo.alone(12)).toMatchObject({ baseSha: "h11" });
    repo.settle();
    await repo.run({ base: "epic/x" });
    expect(repo.merges).toEqual([]); // no merge asked of GitHub: the pull request's own commits, pushed as they are
    expect(first.log.join("\n")).not.toMatch(/verified/i); // so nothing GitHub signed to read back
    expect(repo.landed).toEqual(["#11", "#12"]);
    expect(repo.tips["epic/x"]).toBe(head);
  });

  it("lands on dev by GitHub's squash merge, with the title and message a batch gives a pull request", async () => {
    const repo = fakeRepo();
    repo.add(11);
    repo.commits.set(11, ["fix(chat): the first change\n\nA body that stays out.", "test(chat): cover it", "  "]);
    const r = await repo.run();
    expect(repo.merges).toEqual(["squash #11"]); // never the rebase merge, which GitHub does not sign
    expect(repo.squashes.get(11)).toEqual({ title: "fix 11 (#11)", message: "* fix(chat): the first change\n* test(chat): cover it" });
    expect(repo.tips.dev).toBe("s11"); // GitHub's own commit, not the pull request's head
    expect(r.log).toContain("VERIFIED #11: GitHub signed s11 (verified=true)");
    expect(r.log.join("\n")).not.toMatch(/::warning::/);
    expect(squashMessage({ title: "feat: x", number: 7 }, [])).toEqual({ title: "feat: x (#7)", message: "" });
  });

  it("writes the words that make GitHub skip CI in round brackets, in every message it composes", () => {
    // In a batch's head commit they stop the batch's CI from ever starting: the train then rebuilds the same batch
    // every 20 minutes for good. A title edited while queued, or an earlier commit of the pull request, can carry them.
    for (const words of ["skip ci", "ci skip", "no ci", "skip actions", "actions skip", "Skip CI"]) expect(noSkip(`docs: typo [${words}]`)).toBe(`docs: typo (${words})`);
    expect(noSkip("fix: [skip] a [ci] label")).toBe("fix: [skip] a [ci] label");
    const commits = [{ commit: { message: "docs: typo [skip ci]\n\nbody" } }, { commit: { message: "fix: the real change" } }];
    expect(squashMessage({ title: "fix: x [ci skip]", number: 7 }, commits)).toEqual({ title: "fix: x (ci skip) (#7)", message: "* docs: typo (skip ci)\n* fix: the real change" });
  });

  it("lands a rebased pull request by the same squash merge, at the commit CI passed on", async () => {
    const repo = fakeRepo();
    repo.add(11, { behind: true });
    await repo.run();
    expect(repo.merges).toEqual([]);
    repo.settle();
    const r = await repo.run();
    expect(repo.merges).toEqual(["squash #11"]);
    expect(repo.squashes.get(11)!.title).toBe("fix 11 (#11)");
    expect(r.log).toContain("VERIFIED #11: GitHub signed s11 (verified=true)");
  });

  it("warns when the commit it landed is not verified, or cannot be read", async () => {
    const repo = fakeRepo();
    repo.add(11);
    repo.unsigned.add("s11");
    const r = await repo.run();
    expect(r.merged).toEqual([11]);
    expect(r.log).toContain("::warning::#11 landed as s11, which is not verified (verified=false, reason: unsigned).");
    expect(repo.pulls.get(11)).toMatchObject({ merged: true, labels: [] });

    repo.add(12, { behind: true });
    await repo.run();
    repo.settle();
    repo.gh.commit = async () => Promise.reject(new Error("GET /commits/s12: HTTP 502"));
    const unread = await repo.run();
    expect(unread.merged).toEqual([12]); // landed all the same
    expect(unread.log.join("\n")).toMatch(/::warning::Could not read whether #12's commit s12 is verified: GET \/commits\/s12: HTTP 502/);

    // The API budget running out on that read stops the run like anywhere else, after the labels and comment went.
    repo.add(13, { behind: true });
    await repo.run();
    repo.settle();
    repo.gh.commit = async () => Promise.reject(new BudgetLow("GitHub API budget low"));
    await expect(repo.run()).rejects.toBeInstanceOf(BudgetLow);
    expect(repo.pulls.get(13)).toMatchObject({ merged: true, labels: [] });
    expect(repo.comments.get(13)).toEqual([]);
  });

  it("sends a pull request whose squash merge GitHub refuses the batch way, so it never blocks the line", async () => {
    const repo = fakeRepo();
    repo.gh.squash = async () => ({ ok: false, message: "HTTP 405 Squash merges are not allowed on this repository." });
    repo.add(11);
    const r = await repo.run();
    expect(r.log.join("\n")).toMatch(/Could not merge #11 alone: HTTP 405 Squash merges are not allowed on this repository\.; it goes the batch way/);
    expect(repo.members()).toEqual([11]);
    expect(repo.landed).toEqual([]);
    repo.settle();
    await repo.run();
    expect(repo.merges).toEqual([`rebase #${r.opened[0]}`]); // a batch still lands by the rebase merge
    expect(repo.landed).toEqual(["#11"]);
  });

  it("keeps a rebased pull request in flight when its squash merge is refused", async () => {
    const repo = fakeRepo();
    repo.add(11, { behind: true });
    await repo.run();
    repo.settle();
    const squash = repo.gh.squash;
    repo.gh.squash = async () => ({ ok: false, message: "HTTP 405 Base branch was modified. Review and try the merge again." });
    const r = await repo.run();
    expect(r.log.join("\n")).toMatch(/::warning::Could not land #11: HTTP 405 Base branch was modified/);
    expect(r.inFlight).toBe(11);
    repo.gh.squash = squash;
    expect((await repo.run()).merged).toEqual([11]);
  });

  it("sends a rebased pull request the batch way when GitHub refuses its squash merge for good, so the line moves on", async () => {
    // Kept in flight, it was picked first on every run while dev stood still, and nobody behind it boarded.
    const repo = fakeRepo();
    repo.add(11, { behind: true });
    await repo.run();
    repo.settle();
    repo.gh.squash = async () => ({ ok: false, status: 405, message: "HTTP 405 Squash merges are not allowed on this repository." });
    repo.add(12);
    const r = await repo.run();
    expect(r.log.join("\n")).toMatch(/Could not merge #11 alone: HTTP 405 Squash merges are not allowed on this repository\.; it goes the batch way/);
    expect(r.inFlight).not.toBe(11);
    expect(repo.members()).toEqual([11]);
    repo.settle();
    await repo.run();
    expect(repo.landed).toEqual(["#11"]); // the batch lands by the rebase merge
    expect((await repo.run()).inFlight).toBe(12); // next, alone: rebased onto the tip #11 landed on
  });

  it("goes the batch way for a head the train must never push to", async () => {
    expect(canGoAlone({ fork: false, branch: "fix-1" })).toBe(true);
    for (const branch of ["dev", "main", "epic/x", "batch/dev-1"]) expect(canGoAlone({ fork: false, branch })).toBe(false);
    expect(canGoAlone({ fork: true, branch: "fix-1" })).toBe(false);
    const repo = fakeRepo();
    repo.add(11, { base: "epic/x", behind: true });
    repo.pulls.get(11)!.branch = "dev";
    await repo.run({ base: "epic/x" });
    expect(repo.pushes).toEqual([]);
    expect(repo.members()).toEqual([11]);
  });

  it("never pushes its rebase to a branch whose pushes a workflow acts on", async () => {
    // Every branch a workflow names under `on.push` (or under a `workflow_run` that follows such a push): CI and
    // Security run on a push to `claude/security-auto-*`, the security routine's fixes.
    const dir = resolve(import.meta.dirname, "../../../.github/workflows");
    const named = new Set<string>();
    for (const file of readdirSync(dir)) {
      const text = readFileSync(resolve(dir, file), "utf8");
      for (const m of text.matchAll(/^ {2}(?:push|workflow_run):\n(?: {4}.*\n)*? {4}branches: \[(.*)\]/gm)) for (const b of m[1].split(",")) named.add(b.trim().replace(/^"|"$/g, ""));
    }
    expect([...named]).toEqual(expect.arrayContaining(["main", "dev", "claude/security-auto-**", "epic/**"]));
    for (const pattern of named) expect([pattern, canGoAlone({ fork: false, branch: pattern.replace(/\*+/, "20261008") })]).toEqual([pattern, false]);

    const repo = fakeRepo();
    repo.add(11, { behind: true });
    repo.pulls.get(11)!.branch = "claude/security-auto-20261008";
    const r = await repo.run();
    expect(repo.pushes).toEqual([]);
    expect(repo.pulls.get(11)!.sha).toBe("h11"); // the routine's own commit stays the branch's head
    expect(repo.alone(11)).toBeNull();
    expect(repo.members()).toEqual([11]);
    expect(r.inFlight).toBe(repo.batch()!.number);
  });

  it("stops flying alone a head it may no longer push to: the next rebase is a batch", async () => {
    const repo = fakeRepo();
    repo.add(11, { behind: true });
    await repo.run();
    const head = repo.pulls.get(11)!.sha;
    expect(repo.pushes).toEqual([`fix-11=${head}`]);
    repo.pulls.get(11)!.branch = "claude/security-auto-20261008"; // a mark left by a train that still pushed there
    repo.tips.dev = "dev1";
    expect((await repo.run()).inFlight).toBeNull(); // in line like any other, until CI is green on its head
    repo.settle();
    await repo.run();
    expect(repo.pushes).toHaveLength(1);
    expect(repo.pulls.get(11)!.sha).toBe(head);
    expect(repo.members()).toEqual([11]);
  });

  it("changes nothing in a dry run, and says what it would do", async () => {
    const repo = fakeRepo();
    repo.add(11);
    repo.add(12, { base: "epic/x", behind: true });
    const merged = await repo.run({ dry: true });
    expect(merged.log.join("\n")).toMatch(/\(dry run\) would merge #11 at h11 \(squash\) as "fix 11 \(#11\)"/);
    expect(merged.log.join("\n")).not.toMatch(/verified/i); // nothing landed, so nothing to read back
    const rebased = await repo.run({ dry: true, base: "epic/x" });
    expect(rebased.log.join("\n")).toMatch(/\(dry run\) would push r12x\d+ to fix-12/);
    expect(repo.landed).toEqual([]);
    expect(repo.pushes).toEqual([]);
    expect([...repo.comments.values()].flat()).toEqual([]);
    expect(repo.pulls.get(11)!.labels).toEqual([LABEL.queue]);
  });

  it("trusts only its own alone mark", async () => {
    const repo = fakeRepo();
    repo.add(11, { behind: true });
    repo.comments.set(11, [{ id: 911, body: `<!-- merge-train:position --><!-- merge-train:head h11 --><!-- merge-train:alone {"sha":"h11","baseSha":"dev0","at":"2026-10-08T00:00:00Z","retried":false} -->`, user: { login: "stranger" } }]);
    await repo.run();
    expect(repo.landed).toEqual([]); // the planted mark would say "rebased onto dev0, green": the train rebases it itself
    expect(repo.pushes).toHaveLength(1);
  });
});

describe("a queue:priority pull request while CI Success on the base itself is red", () => {
  const said = (repo: ReturnType<typeof fakeRepo>, n: number) => repo.comments.get(n)!.at(-1)!.body;
  /** Batch #9000 [#11 #12] red on dev0, and CI Success red on dev0 itself: the train holds the batch. */
  const heldBatch = async () => {
    const repo = fakeRepo();
    for (const n of [11, 12]) repo.add(n);
    await repo.run();
    repo.runs.set("dev0", red);
    repo.settle([11, 12]);
    expect((await repo.run()).log.join("\n")).toMatch(/HOLD #9000: .*itself is red/);
    return repo;
  };
  /** #11 alone, rebased and red on dev0, with CI Success red on dev0 itself: the train holds it. */
  const heldLone = async () => {
    const repo = fakeRepo();
    repo.add(11, { behind: true });
    await repo.run();
    repo.runs.set("dev0", red);
    repo.settle([11]);
    expect((await repo.run()).log.join("\n")).toMatch(/HOLD #11: .*itself is red/);
    return repo;
  };

  it("lands alone ahead of the held batch, which stays open and is rebuilt on the new tip at the next run", async () => {
    const repo = await heldBatch();
    repo.add(13, { priority: true }); // the fix for dev: green on its own full run, at dev's tip
    const r = await repo.run();
    expect(r.merged).toEqual([13]);
    expect(repo.landed).toEqual(["#13"]);
    expect(repo.tips.dev).toBe("s13");
    // The held batch is parked, not closed: still in flight, its members still aboard.
    expect(r.inFlight).toBe(9000);
    expect(r.closed).toEqual([]);
    expect(repo.members()).toEqual([11, 12]);
    const next = await repo.run();
    expect(next.closed).toEqual([9000]);
    expect(repo.members()).toEqual([11, 12]);
    expect(readState(repo.batch()!.body)).toMatchObject({ baseSha: "s13" });
    expect(repo.batch()!.number).toBe(9001);
  });

  it("flies alone on a rebase past the held batch, across runs, and lands once green", async () => {
    const repo = await heldBatch();
    repo.add(13, { priority: true, behind: true });
    const r = await repo.run();
    expect(r.inFlight).toBe(9000);
    const head = repo.pulls.get(13)!.sha;
    expect(repo.pushes).toEqual([`fix-13=${head}`]);
    expect(repo.alone(13)).toMatchObject({ sha: head, baseSha: "dev0", past: 9000 });
    expect(repo.comments.get(13)!.at(-1)!.body).toMatch(/next into `dev`, alone\. Rebased onto `dev` \(dev0\), waiting for CI Success on .* ahead of #9000/);
    // A fresh run reads both from GitHub: the held batch from its body, the flight from #13's position comment.
    repo.runs.set(head, running);
    const wait = await repo.run();
    expect(wait.inFlight).toBe(9000);
    expect(repo.pulls.get(13)!.sha).toBe(head);
    expect(repo.alone(13)).toMatchObject({ sha: head, past: 9000 });
    expect(repo.landed).toEqual([]);
    repo.settle([11, 12]); // #13's rebase goes green, the batch stays red
    const done = await repo.run();
    expect(done.merged).toEqual([13]);
    expect(repo.landed).toEqual(["#13"]);
    await repo.run();
    expect(repo.members()).toEqual([11, 12]);
    expect(readState(repo.batch()!.body)).toMatchObject({ baseSha: "s13" });
  });

  it("says the base's CI is still running in the flying one's comment too, once dev's failed jobs are re-run", async () => {
    const repo = await heldBatch();
    repo.add(13, { priority: true, behind: true });
    await repo.run();
    expect(repo.comments.get(13)!.at(-1)!.body).toMatch(/ahead of #9000, which the train holds while CI Success on `dev` itself is red/);
    repo.runs.set("dev0", running); // someone re-ran dev's failed jobs, as the hold's help asks
    expect((await repo.run()).log.join("\n")).toMatch(/HOLD #9000: .*itself is still running/);
    expect(repo.alone(13)).toMatchObject({ past: 9000 });
    expect(said(repo, 11)).toMatch(/CI Success on `dev` itself is still running/);
    const flying = repo.comments.get(13)!.at(-1)!.body;
    expect(flying).toMatch(/ahead of #9000, which the train holds while CI Success on `dev` itself is still running/);
    // It is not held itself: still waiting for its own CI, with no hold of its own.
    expect(flying).toMatch(/waiting for CI Success on /);
    expect(flying).not.toMatch(/The train is on hold/);
  });

  it("lands ahead of a held red lone pull request, which keeps its flight and is rebased onto the new tip", async () => {
    const repo = await heldLone();
    const held = repo.pulls.get(11)!.sha;
    repo.add(13, { priority: true });
    const r = await repo.run();
    expect(r.merged).toEqual([13]);
    expect(r.inFlight).toBe(11);
    expect(repo.alone(11)).toMatchObject({ sha: held, baseSha: "dev0", retried: false });
    const next = await repo.run();
    expect(next.inFlight).toBe(11);
    expect(repo.alone(11)).toMatchObject({ baseSha: "s13", retried: false });
    expect(repo.pulls.get(11)!.sha).not.toBe(held);
  });

  it("flies a priority pull request on a rebase past a held lone one too", async () => {
    const repo = await heldLone();
    repo.add(13, { priority: true, behind: true });
    await repo.run();
    expect(repo.alone(13)).toMatchObject({ baseSha: "dev0", past: 11 });
    expect(repo.alone(11)).toMatchObject({ baseSha: "dev0" });
    repo.settle([11]);
    const done = await repo.run();
    expect(done.merged).toEqual([13]);
    expect(done.inFlight).toBe(11);
  });

  it("fails a red priority pull request by the usual rules, and the held batch keeps holding with nothing else aboard", async () => {
    const repo = await heldBatch();
    repo.add(13, { priority: true, behind: true });
    repo.add(14);
    await repo.run();
    const first = repo.pulls.get(13)!.sha;
    repo.settle([11, 12, 13]);
    await repo.run(); // red: one more run on a fresh rebase, not a hold
    expect(repo.pulls.get(13)!.sha).not.toBe(first);
    expect(repo.alone(13)).toMatchObject({ retried: true, past: 9000 });
    repo.settle([11, 12, 13]);
    const r = await repo.run();
    expect(r.failed).toEqual([13]);
    expect(repo.pulls.get(13)!.labels).toEqual([LABEL.failed]);
    expect(said(repo, 13)).toMatch(/failed twice with only this pull request on `dev`/);
    expect(r.inFlight).toBe(9000);
    expect(repo.members()).toEqual([11, 12]);
    expect(repo.landed).toEqual([]);
    const after = await repo.run();
    expect(after.opened).toEqual([]);
    expect(repo.alone(14)).toBeNull();
    expect(said(repo, 14)).toMatch(/\*\*1st\*\*.*on hold/);
  });

  it("splits a red batch that holds a priority pull request instead of holding it, so the fix lands and the line moves", async () => {
    const repo = fakeRepo();
    repo.add(11);
    repo.add(13, { priority: true }); // the fix for dev, queued while #11 waited: it boards with it at once
    await repo.run();
    expect(repo.members()).toEqual([13, 11]);
    repo.runs.set("dev0", red);
    repo.settle([11]);
    const r = await repo.run();
    expect(r.log.join("\n")).not.toMatch(/HOLD/);
    expect(repo.members()).toEqual([13]);
    expect(said(repo, 13)).not.toMatch(/on hold/);
    repo.settle([11]);
    const done = await repo.run();
    expect(done.merged).toEqual([13]);
    expect(repo.members()).toEqual([11]);
  });

  it("gives a red lone priority pull request its second run while the base is red, as with a green base", async () => {
    const repo = fakeRepo();
    repo.add(13, { priority: true, behind: true });
    await repo.run();
    const first = repo.pulls.get(13)!.sha;
    repo.runs.set("dev0", red);
    repo.settle([13]); // a flake on its own run
    const r = await repo.run();
    expect(r.log.join("\n")).not.toMatch(/HOLD/);
    expect(repo.pulls.get(13)!.sha).not.toBe(first);
    expect(repo.alone(13)).toMatchObject({ retried: true });
    repo.settle();
    expect((await repo.run()).merged).toEqual([13]);
  });

  it("still holds a red batch with a priority pull request while CI on the base is still running", async () => {
    const repo = fakeRepo();
    repo.add(11);
    repo.add(13, { priority: true });
    await repo.run();
    repo.runs.set("dev0", running);
    repo.settle([11]);
    expect((await repo.run()).log.join("\n")).toMatch(/HOLD #9000: .*itself is still running/);
    expect(repo.members()).toEqual([13, 11]);
  });

  it("lets one priority pull request go at a time", async () => {
    const repo = await heldBatch();
    repo.add(13, { priority: true, behind: true });
    repo.add(14, { priority: true, behind: true });
    await repo.run();
    expect(repo.alone(13)).toMatchObject({ past: 9000 });
    expect(repo.alone(14)).toBeNull();
    repo.runs.set(repo.pulls.get(13)!.sha, running);
    await repo.run();
    expect(repo.alone(14)).toBeNull();
    expect(repo.pushes).toHaveLength(1);
  });

  // Its branch merged origin/dev and resolved a conflict in that merge: its commits do not rebase onto dev, and past a
  // hold no batch (whose squash merge would take its head as it is) can go.
  const unrebasable = /commits do not rebase onto `dev`.*left the line.*`git rebase origin\/dev`/;

  it("takes a priority pull request whose commits do not rebase out of the line, and the next priority one goes in the same run", async () => {
    const repo = await heldBatch();
    repo.add(13, { priority: true, behind: true });
    repo.unrebasable.add(13);
    repo.add(14, { priority: true }); // the real fix: green on its own full run, at dev's tip
    const r = await repo.run();
    expect(r.dropped).toEqual([13]);
    expect(repo.pulls.get(13)!.labels).toEqual([LABEL.conflict]);
    expect(said(repo, 13)).toMatch(unrebasable);
    expect(r.merged).toEqual([14]);
    expect(repo.landed).toEqual(["#14"]);
    expect(r.inFlight).toBe(9000);
    expect(repo.members()).toEqual([11, 12]);
  });

  it("flies the next priority pull request on a rebase once the first leaves the line", async () => {
    const repo = await heldBatch();
    repo.add(13, { priority: true, behind: true });
    repo.unrebasable.add(13);
    repo.add(14, { priority: true, behind: true });
    const r = await repo.run();
    expect(r.dropped).toEqual([13]);
    expect(repo.alone(14)).toMatchObject({ baseSha: "dev0", past: 9000 });
    repo.settle([11, 12]);
    expect((await repo.run()).merged).toEqual([14]);
  });

  it("does not try a lone priority pull request whose commits do not rebase again on every run", async () => {
    const repo = await heldBatch();
    repo.add(13, { priority: true, behind: true });
    repo.unrebasable.add(13);
    const r = await repo.run();
    expect(r.dropped).toEqual([13]);
    expect(repo.pulls.get(13)!.labels).toEqual([LABEL.conflict]);
    expect(said(repo, 13)).toMatch(unrebasable);
    expect(r.inFlight).toBe(9000);
    const again = await repo.run();
    expect(again.log.join("\n")).not.toMatch(/#13/);
    expect(again.inFlight).toBe(9000);
    expect(repo.comments.get(13)!.filter((c) => unrebasable.test(c.body))).toHaveLength(1);
  });

  it("passes over a priority pull request whose merge alone is refused, in line, and the next priority one goes", async () => {
    const repo = await heldBatch();
    repo.add(13, { priority: true });
    repo.add(14, { priority: true });
    const squash = repo.gh.squash;
    repo.gh.squash = async (n: number, sha: string, title: string, message: string) => (n === 13 ? { ok: false, status: 405, message: "HTTP 405 Squash merges are not allowed" } : squash(n, sha, title, message));
    const r = await repo.run();
    expect(r.log.join("\n")).toMatch(/#13 cannot go ahead of the held one alone \(HTTP 405 Squash merges are not allowed\)/);
    expect(r.merged).toEqual([14]);
    expect(r.dropped).toEqual([]);
    expect(repo.pulls.get(13)!.labels).toEqual([LABEL.queue, LABEL.priority]);
  });

  it("boards nothing past the hold that lacks queue:priority, nor anything while CI on the base is still running", async () => {
    const repo = await heldBatch();
    repo.add(13);
    const r = await repo.run();
    expect(r.merged).toEqual([]);
    expect(r.opened).toEqual([]);
    expect(repo.alone(13)).toBeNull();
    expect(said(repo, 13)).toMatch(/\*\*1st\*\*.*on hold: CI Success on `dev` itself is red/);

    const pending = fakeRepo();
    for (const n of [11, 12]) pending.add(n);
    await pending.run();
    pending.runs.set("dev0", running);
    pending.settle([11, 12]);
    pending.add(13, { priority: true });
    const p = await pending.run();
    expect(p.log.join("\n")).toMatch(/HOLD #9000: .*itself is still running/);
    expect(p.merged).toEqual([]);
    expect(pending.landed).toEqual([]);
  });

  it("goes the normal way while the base is green: a red batch is split, and the priority pull request waits for it", async () => {
    const repo = fakeRepo();
    for (const n of [11, 12]) repo.add(n);
    await repo.run();
    repo.settle([11]);
    repo.add(13, { priority: true });
    const r = await repo.run();
    expect(r.merged).toEqual([]);
    expect(repo.members()).toEqual([11]);
    expect(repo.alone(13)).toBeNull();
  });

  it("says what a person can do once the hold has lasted HOLD_HELP", async () => {
    const repo = await heldBatch();
    const at = "2026-10-08T01:00:00Z";
    repo.runs.set("dev0", [{ ...red[0], completed_at: "2026-10-08T00:50:00Z" }]);
    repo.runs.set(repo.batch()!.sha, [{ ...red[0], completed_at: at }]);
    repo.add(13);
    const help = /re-run the failed jobs of CI on `dev` \(dev0\).*`queue:priority`/;
    await repo.run({ now: Date.parse(at) + HOLD_HELP - 60_000 });
    for (const n of [11, 12, 13]) expect(said(repo, n)).not.toMatch(help);
    const r = await repo.run({ now: Date.parse(at) + HOLD_HELP });
    for (const n of [11, 12, 13]) expect(said(repo, n)).toMatch(help);
    expect(r.log.join("\n")).toMatch(/HOLD #9000: .*itself is red; nobody is blamed until it is green\./);

    const lone = await heldLone();
    const head = lone.pulls.get(11)!.sha;
    lone.runs.set(head, [{ ...red[0], completed_at: at }]);
    await lone.run({ now: Date.parse(at) + HOLD_HELP });
    expect(said(lone, 11)).toMatch(help);
  });

  it("says why a priority pull request on a branch it may not push to cannot go ahead, instead of telling it to add the label", async () => {
    const repo = await heldBatch();
    const at = "2026-10-08T01:00:00Z";
    repo.runs.set("dev0", [{ ...red[0], completed_at: "2026-10-08T00:50:00Z" }]);
    repo.runs.set(repo.batch()!.sha, [{ ...red[0], completed_at: at }]);
    repo.add(13, { priority: true }); // green on its own full run, at dev's tip: only its branch keeps it from going
    repo.pulls.get(13)!.branch = "claude/security-auto-fix-1";
    repo.add(14);
    const advice = /give the pull request that fixes it `queue:priority`/;
    const cannot = /It has `queue:priority`, but the train may not push to its branch, so it cannot go ahead of the held one alone: land it by hand, or open it again from a new branch\./;
    const r = await repo.run({ now: Date.parse(at) + HOLD_HELP });
    expect(r.inFlight).toBe(9000);
    expect(repo.pushes).toEqual([]);
    expect(repo.landed).toEqual([]);
    expect(r.log.filter((l) => /#13/.test(l))).toEqual(["::warning::#13 has `queue:priority`, but the train may not push to its branch (claude/security-auto-fix-1), so it cannot go ahead of the held #9000 alone."]);
    expect(said(repo, 13)).toMatch(/\*\*1st\*\*.*on hold.*re-run the failed jobs of CI on `dev` \(dev0\)\./);
    expect(said(repo, 13)).toMatch(cannot);
    expect(said(repo, 13)).not.toMatch(advice);
    // The others keep the advice: a fix from a branch the train may push to still goes ahead.
    expect(said(repo, 14)).toMatch(advice);
    expect(said(repo, 14)).not.toMatch(cannot);
  });
});

describe("a pull request on hold (queue:hold)", () => {
  const holdReason = "it is on hold (`queue:hold`): it boards once the label comes off";
  const said = (repo: ReturnType<typeof fakeRepo>, n: number) => repo.comments.get(n)!.at(-1)!.body;
  // The label by its name, so the run on a train that does not know it shows what that train does with it.
  const HELD = "queue:hold";
  const hold = (repo: ReturnType<typeof fakeRepo>, n: number) => repo.pulls.get(n)!.labels.push(HELD);

  it("waits with either queue label, whatever its CI, and never boards", () => {
    const pr = (number: number, labels: string[], extra = {}) => ({ number, ci: "success", draft: false, fork: false, labels, ...extra });
    expect(HOLD).toBe(HELD);
    expect(waiting(pr(1, [LABEL.queue, HELD]))).toBe(holdReason);
    expect(waiting(pr(1, [LABEL.priority, HELD]))).toBe(holdReason);
    expect(waiting(pr(1, [LABEL.queue, LABEL.priority, HELD], { fast: "success" }))).toBe(holdReason);
    // The hold is what its comment names, even as a draft or red: lifting it is the step that is not up to CI.
    expect(waiting(pr(1, [LABEL.queue, HELD], { draft: true }))).toBe(holdReason);
    expect(waiting(pr(1, [LABEL.queue, HELD], { ci: "failure" }))).toBe(holdReason);
    // The others are as before.
    expect(waiting(pr(1, [LABEL.queue]))).toBeNull();
    expect(waiting(pr(1, [LABEL.priority]))).toBeNull();
    expect(waiting(pr(1, [LABEL.queue], { draft: true }))).toMatch(/draft/);
    const line = [pr(1, [LABEL.queue]), pr(2, [LABEL.queue, HELD]), pr(3, [LABEL.priority, HELD]), pr(4, [LABEL.queue])];
    expect(pickBatch(line).map((p) => p.number)).toEqual([1, 4]);
    expect(positionText("dev", pr(2, [LABEL.queue, HELD]), 2, null)).toMatch(/in line for `dev`: \*\*2nd\*\*\. Waiting: it is on hold \(`queue:hold`\): it boards once the label comes off\. It keeps its place\.$/);
  });

  it("never merges a held one alone, even green at the tip, and keeps both labels; it lands once the hold comes off", async () => {
    const repo = fakeRepo();
    repo.add(11);
    hold(repo, 11);
    const r = await repo.run();
    expect(repo.merges).toEqual([]);
    expect(repo.landed).toEqual([]);
    expect(r.inFlight).toBeNull();
    expect(repo.pushes).toEqual([]);
    expect(repo.pulls.get(11)).toMatchObject({ open: true, labels: [LABEL.queue, HELD] }); // the train lifts no hold
    expect(said(repo, 11)).toMatch(/1st\*\*\. Waiting: it is on hold \(`queue:hold`\): it boards once the label comes off\. It keeps its place\.$/);
    repo.pulls.get(11)!.labels = [LABEL.queue];
    await repo.run();
    expect(repo.landed).toEqual(["#11"]);
  });

  it("leaves a held one with queue:priority alone out of the batch, in its place", async () => {
    const repo = fakeRepo();
    repo.add(11, { priorityOnly: true });
    hold(repo, 11);
    for (const n of [12, 13, 14]) repo.add(n, { behind: true });
    const r = await repo.run();
    expect(repo.members()).toEqual([12, 13, 14]);
    expect(r.opened).toHaveLength(1);
    expect(repo.pulls.get(11)).toMatchObject({ open: true, labels: [LABEL.priority, HELD] });
    expect(said(repo, 11)).toMatch(/1st\*\*\. Waiting: it is on hold/);
    repo.settle();
    await repo.run();
    expect(repo.landed).toEqual(["#12", "#13", "#14"]);
  });

  it("stops a green batch's landing on dev at one put on hold since it boarded: the ones ahead land, it and the rest do not", async () => {
    const repo = fakeRepo();
    for (const n of [11, 12, 13]) repo.add(n, { behind: true });
    const b = (await repo.run()).inFlight as number;
    expect(repo.members()).toEqual([11, 12, 13]);
    repo.settle();
    hold(repo, 12);
    const r = await repo.run();
    expect(repo.merges).toEqual(["squash #11"]);
    expect(r.merged).toEqual([11]);
    expect(said(repo, b)).toBe("Merge train: #11 landed on `dev`, and the landing stopped there: #12 changed or left the line (#12 is on hold, `queue:hold`). #12 #13 did not land; the ones still queued go back to the line.");
    expect(repo.pulls.get(12)).toMatchObject({ open: true, labels: [LABEL.queue, HELD] });
    expect(repo.pulls.get(12)!.merged).toBeUndefined();
    expect(said(repo, 12)).toMatch(/Waiting: it is on hold/);
    expect(r.inFlight).toBe(13); // the rest go on without it
    expect(repo.members()).not.toContain(12);
  });

  it("stops a green batch's landing on dev at one put on hold while the ones ahead of it land", async () => {
    const repo = fakeRepo();
    for (const n of [11, 12, 13]) repo.add(n, { behind: true });
    const b = (await repo.run()).inFlight as number;
    repo.settle();
    // The hold goes on #13 right after GitHub merges #11, in the run that lands the batch.
    const squash = repo.gh.squash;
    repo.gh.squash = async (n, ...rest) => {
      const r = await squash(n, ...rest);
      if (n === 11) hold(repo, 13);
      return r;
    };
    const r = await repo.run();
    expect(repo.merges).toEqual(["squash #11", "squash #12"]);
    expect(r.merged).toEqual([11, 12]);
    expect(said(repo, b)).toBe("Merge train: #11 #12 landed on `dev`, and the landing stopped there: #13 changed or left the line (#13 is on hold, `queue:hold`). #13 did not land; the ones still queued go back to the line.");
    expect(repo.pulls.get(13)).toMatchObject({ open: true, labels: [LABEL.queue, HELD] });
    expect(repo.pulls.get(13)!.merged).toBeUndefined();
  });

  it("stops a green batch's landing on dev at one taken out of the line while the ones ahead of it land", async () => {
    const repo = fakeRepo();
    for (const n of [11, 12, 13]) repo.add(n, { behind: true });
    const b = (await repo.run()).inFlight as number;
    repo.settle();
    const squash = repo.gh.squash;
    repo.gh.squash = async (n, ...rest) => {
      const r = await squash(n, ...rest);
      if (n === 11) repo.pulls.get(12)!.labels = [];
      return r;
    };
    await repo.run();
    expect(repo.merges).toEqual(["squash #11"]);
    expect(said(repo, b)).toBe("Merge train: #11 landed on `dev`, and the landing stopped there: #12 changed or left the line. #12 #13 did not land; the ones still queued go back to the line.");
    expect(repo.pulls.get(12)!.merged).toBeUndefined();
  });

  it("lands nothing of a green batch on an epic with one put on hold while the run reads it", async () => {
    const repo = fakeRepo();
    for (const n of [11, 12, 13]) repo.add(n, { base: "epic/x", behind: true });
    const b = (await repo.run({ base: "epic/x" })).inFlight as number;
    repo.settle();
    // The hold goes on #13 after the run read the line, while it reads the batch's commits just before the push.
    const pullCommits = repo.gh.pullCommits;
    repo.gh.pullCommits = async (n) => {
      if (n === b) hold(repo, 13);
      return pullCommits(n);
    };
    const r = await repo.run({ base: "epic/x" });
    expect(repo.landed).toEqual([]);
    expect(repo.tips["epic/x"]).toBe("epic0");
    expect(r.closed).toContain(b);
    expect(said(repo, b)).toMatch(/#13 changed or left the line \(#13 is on hold, `queue:hold`\), so this batch closes/);
  });

  it("closes a green batch with a held first one, and lands nothing of it", async () => {
    const repo = fakeRepo();
    for (const n of [11, 12, 13]) repo.add(n, { behind: true });
    const b = (await repo.run()).inFlight as number;
    repo.settle();
    hold(repo, 11);
    const r = await repo.run();
    expect(repo.merges).toEqual([]);
    expect(r.closed).toContain(b);
    expect(said(repo, b)).toBe("Merge train: #11 changed or left the line (#11 is on hold, `queue:hold`), so this batch closes; the rest go back to the line.");
    expect(repo.pulls.get(11)).toMatchObject({ open: true, labels: [LABEL.queue, HELD] });
  });

  it("lands nothing of a green batch on an epic with a held one aboard", async () => {
    const repo = fakeRepo();
    for (const n of [11, 12, 13]) repo.add(n, { base: "epic/x", behind: true });
    const b = (await repo.run({ base: "epic/x" })).inFlight as number;
    repo.settle();
    hold(repo, 13);
    const r = await repo.run({ base: "epic/x" });
    expect(repo.landed).toEqual([]);
    expect(repo.tips["epic/x"]).toBe("epic0");
    expect(r.closed).toContain(b);
    expect(said(repo, b)).toMatch(/#13 changed or left the line \(#13 is on hold, `queue:hold`\), so this batch closes/);
    expect(repo.pulls.get(13)).toMatchObject({ open: true, labels: [LABEL.queue, HELD] });
  });

  it("never merges a lone one put on hold mid-flight: it waits in line and the others go", async () => {
    const repo = fakeRepo();
    repo.add(11, { behind: true });
    expect((await repo.run()).inFlight).toBe(11);
    repo.settle(); // green on the train's rebase: without the hold it would land now
    hold(repo, 11);
    repo.add(12);
    const r = await repo.run();
    expect(repo.landed).toEqual(["#12"]);
    expect(r.dropped).toEqual([]);
    expect(repo.pulls.get(11)).toMatchObject({ open: true, labels: [LABEL.queue, HELD] });
    expect(said(repo, 11)).toMatch(/1st\*\*\. Waiting: it is on hold/);
  });

  // A lone one is read again right before its merge, as a batch's members are: a change made after the run read the
  // line (here in its read of the position comments' editors, the first one after) counts too.
  const meanwhile = (repo: ReturnType<typeof fakeRepo>, change: () => void) => {
    const lastEditors = repo.gh.lastEditors;
    repo.gh.lastEditors = async (ids) => (change(), (repo.gh.lastEditors = lastEditors), lastEditors(ids));
  };

  it("never merges a lone one in flight put on hold while the run that would land it reads the line; it keeps its place and mark", async () => {
    const repo = fakeRepo();
    repo.add(11, { behind: true });
    await repo.run();
    repo.settle();
    const mark = repo.alone(11);
    meanwhile(repo, () => hold(repo, 11));
    const r = await repo.run();
    expect(repo.merges).toEqual([]);
    expect(r.merged).toEqual([]);
    expect(r.log).toContain("#11 changed or left the line since this run read it, so it does not land alone.");
    expect(repo.pulls.get(11)).toMatchObject({ open: true, labels: [LABEL.queue, HELD] });
    expect(said(repo, 11)).toMatch(/1st\*\*\. Waiting: it is on hold/);
    expect(repo.alone(11)).toMatchObject({ sha: mark!.sha, baseSha: mark!.baseSha });
    repo.pulls.get(11)!.labels = [LABEL.queue];
    expect((await repo.run()).merged).toEqual([11]);
  });

  it("never merges a lone one up to date and green put on hold while the run reads the line", async () => {
    const repo = fakeRepo();
    repo.add(11);
    meanwhile(repo, () => hold(repo, 11));
    const r = await repo.run();
    expect(repo.merges).toEqual([]);
    expect(r).toMatchObject({ merged: [], dropped: [], inFlight: null });
    expect(repo.pulls.get(11)).toMatchObject({ open: true, labels: [LABEL.queue, HELD] });
    expect(said(repo, 11)).toMatch(/1st\*\*\. Waiting: it is on hold/);
  });

  it("never fast-forwards an epic to a lone one put on hold while the run reads the line", async () => {
    const repo = fakeRepo();
    repo.add(11, { base: "epic/x", behind: true });
    await repo.run({ base: "epic/x" });
    repo.settle();
    meanwhile(repo, () => hold(repo, 11));
    const r = await repo.run({ base: "epic/x" });
    expect(repo.landed).toEqual([]);
    expect(repo.tips["epic/x"]).toBe("epic0");
    expect(r.merged).toEqual([]);
  });

  it("never merges a lone one in flight taken out of the line while the run reads it", async () => {
    const repo = fakeRepo();
    repo.add(11, { behind: true });
    await repo.run();
    repo.settle();
    meanwhile(repo, () => (repo.pulls.get(11)!.labels = []));
    const r = await repo.run();
    expect(repo.merges).toEqual([]);
    expect(r.merged).toEqual([]);
    expect(repo.pulls.get(11)).toMatchObject({ open: true, labels: [] });
  });

  it("never merges a lone one in flight with changes needed on its head posted while the run reads the line", async () => {
    const repo = fakeRepo();
    repo.add(11, { behind: true });
    await repo.run();
    repo.settle();
    const head = repo.pulls.get(11)!.sha;
    meanwhile(repo, () => repo.comments.get(11)!.push({ id: 8000, body: `Review: changes needed (head ${head})`, user: { login: "MiguelMedeiros" }, created_at: "2026-10-09T10:00:00Z", author_association: "OWNER" }));
    const r = await repo.run();
    expect(repo.merges).toEqual([]);
    expect(r.merged).toEqual([]);
    expect(repo.comments.get(11)!.filter((c) => c.user?.login === "train").at(-1)!.body).toMatch(/Waiting: a reviewer asked for changes on its head at 10:00 UTC/);
  });

  it("never merges a lone one in flight with changes needed on its queued (reviewed) head posted right before it lands", async () => {
    const repo = fakeRepo();
    repo.add(11, { behind: true });
    await repo.run();
    repo.settle();
    expect(repo.pulls.get(11)!.sha).not.toBe("h11"); // its head is the train's rebase; its mark keeps h11
    // Posted after the run read the line and decided to land it: only the read right before the merge sees it.
    const pull = repo.gh.pull;
    repo.gh.pull = async (n) => {
      repo.gh.pull = pull;
      repo.comments.get(11)!.push({ id: 8000, body: "Review: changes needed (head h11)", user: { login: "MiguelMedeiros" }, created_at: "2026-10-09T10:00:00Z", author_association: "OWNER" });
      return pull(n);
    };
    const r = await repo.run();
    expect(repo.merges).toEqual([]);
    expect(r.merged).toEqual([]);
    expect(r.log).toContain("#11 changed or left the line since this run read it, so it does not land alone.");
  });

  it("never merges a lone one in flight with a GitHub review asking changes on its queued head given right before it lands", async () => {
    const repo = fakeRepo();
    repo.add(11, { behind: true });
    await repo.run();
    repo.settle();
    expect(repo.pulls.get(11)!.sha).not.toBe("h11");
    const pull = repo.gh.pull;
    repo.gh.pull = async (n) => {
      repo.gh.pull = pull;
      repo.reviews.set(11, [{ id: 8001, body: "", state: "CHANGES_REQUESTED", commit_id: "h11", submitted_at: "2026-10-09T10:00:00Z", author_association: "OWNER" }]);
      return pull(n);
    };
    const r = await repo.run();
    expect(repo.merges).toEqual([]);
    expect(r.merged).toEqual([]);
    expect(r.log).toContain("#11 changed or left the line since this run read it, so it does not land alone.");
  });

  it("does not cancel a held one's own full CI while it waits behind the base", async () => {
    const repo = fakeRepo();
    for (const n of [11, 12]) repo.add(n);
    await repo.run();
    repo.add(13, { ci: running, behind: true });
    hold(repo, 13);
    repo.drafts.set("h13", fastGreen);
    repo.going.set("h13", [113]);
    await repo.run();
    expect(repo.cancelled).toEqual([]);
    expect(said(repo, 13)).not.toMatch(/cancel/i);
  });
});

describe("a pull request moved to another base while the run reads the line", () => {
  // GitHub merges a pull request into the base it has when asked, and the merge's `sha` guards only the head: the read
  // right before a landing must still find the base this run reads the line for. The run read its events before the
  // move, so the check at the start of the run (`baseChangedAfterQueue`) does not see it.
  const meanwhile = (repo: ReturnType<typeof fakeRepo>, change: () => void) => {
    const lastEditors = repo.gh.lastEditors;
    repo.gh.lastEditors = async (ids) => (change(), (repo.gh.lastEditors = lastEditors), lastEditors(ids));
  };
  /** GitHub logs the move, past the events the run already read (a new list: the run keeps the one it read). */
  const retarget = (repo: ReturnType<typeof fakeRepo>, n: number, to: string) => {
    repo.pulls.get(n)!.base = to;
    repo.events.set(n, [...repo.events.get(n)!, { event: "base_ref_changed", created_at: "2026-10-09T10:00:00Z" }]);
  };
  const left = (n: number) => `#${n} changed or left the line since this run read it, so it does not land alone.`;

  it("never merges a lone one up to date and green into the base it was moved to", async () => {
    const repo = fakeRepo();
    repo.tips.main = "dev0"; // main at dev's commit, as right after a release: GitHub would merge it there
    repo.add(11);
    meanwhile(repo, () => retarget(repo, 11, "main"));
    const r = await repo.run();
    expect(repo.merges).toEqual([]);
    expect(r).toMatchObject({ merged: [], dropped: [], inFlight: null });
    expect(r.log).toContain(left(11));
    expect(repo.tips).toMatchObject({ dev: "dev0", main: "dev0" });
    expect(repo.pulls.get(11)).toMatchObject({ open: true, base: "main" });
  });

  it("never merges a lone one in flight on its rebase into the base it was moved to", async () => {
    const repo = fakeRepo();
    repo.add(11, { behind: true });
    await repo.run();
    repo.settle();
    repo.tips.main = repo.tips.dev;
    meanwhile(repo, () => retarget(repo, 11, "main"));
    const r = await repo.run();
    expect(repo.merges).toEqual([]);
    expect(r.merged).toEqual([]);
    expect(r.log).toContain(left(11));
    expect(repo.tips).toMatchObject({ dev: "dev0", main: "dev0" });
  });

  it("leaves one moved to another train's base to that train, which takes it out as one whose base changed", async () => {
    const repo = fakeRepo();
    repo.tips["epic/x"] = "dev0";
    repo.add(11);
    meanwhile(repo, () => retarget(repo, 11, "epic/x"));
    expect((await repo.run()).merged).toEqual([]);
    const r = await repo.run({ base: "epic/x" });
    expect(r.dropped).toEqual([11]);
    expect(r.log.join("\n")).toMatch(/DROP #11 \(base changed since it was queued\)/);
    expect(repo.comments.get(11)!.at(-1)!.body).toMatch(/base of this pull request changed after it was queued/);
    expect(repo.landed).toEqual([]);
  });

  it("still takes out one moved before the run reads the line, as before", async () => {
    const repo = fakeRepo();
    repo.tips["epic/x"] = "dev0";
    repo.add(11);
    retarget(repo, 11, "epic/x");
    expect((await repo.run()).merged).toEqual([]); // dev's run no longer lists it
    const r = await repo.run({ base: "epic/x" });
    expect(r.dropped).toEqual([11]);
    expect(repo.merges).toEqual([]);
    expect(repo.landed).toEqual([]);
  });

  it("never merges one that changes a workflow, up to date and green, into the base it was moved to, nor sends it to a coordinator", async () => {
    const repo = fakeRepo();
    repo.tips.main = "dev0";
    repo.add(12);
    repo.files.set(12, [".github/workflows/ci.yml"]);
    meanwhile(repo, () => retarget(repo, 12, "main"));
    const r = await repo.run();
    expect(repo.merges).toEqual([]);
    expect(r).toMatchObject({ merged: [], dropped: [] });
    expect(r.log).toContain(left(12));
    expect(repo.pulls.get(12)!.labels).toEqual([LABEL.queue]);
  });

  it("never merges a queue:priority one going ahead of a held batch into the base it was moved to", async () => {
    const repo = fakeRepo();
    for (const n of [11, 12]) repo.add(n);
    await repo.run();
    repo.runs.set("dev0", red);
    repo.settle([11, 12]);
    expect((await repo.run()).log.join("\n")).toMatch(/HOLD #9000: .*itself is red/);
    repo.tips.main = "dev0";
    repo.add(13, { priority: true });
    meanwhile(repo, () => retarget(repo, 13, "main"));
    const r = await repo.run();
    expect(repo.merges).toEqual([]);
    expect(r.merged).toEqual([]);
    expect(r.log).toContain(left(13));
    expect(r.inFlight).toBe(9000);
    expect(repo.members()).toEqual([11, 12]);
  });

  it("lands the ones of a green batch ahead of a member moved to another base, never that one, and the rest go on without it", async () => {
    const repo = fakeRepo();
    for (const n of [11, 12, 13]) repo.add(n);
    await repo.run();
    const b = repo.batch()!.number;
    repo.settle();
    repo.tips.main = "s11"; // where dev is once #11 landed: GitHub would squash #12 there
    meanwhile(repo, () => retarget(repo, 12, "main"));
    const r = await repo.run();
    expect(repo.merges).toEqual(["squash #11"]);
    expect(r.merged).toEqual([11]);
    expect(repo.tips).toMatchObject({ dev: "s11", main: "s11" });
    expect(repo.comments.get(b)!.at(-1)!.body).toMatch(/#11 landed on `dev`, and the landing stopped there: #12 changed or left the line\. #12 #13 did not land/);
    expect(repo.pulls.get(12)).toMatchObject({ open: true, base: "main" });
    expect(repo.pulls.get(12)!.merged).toBeUndefined();
    expect(repo.batch()).toBeUndefined(); // #12 boards no new batch on dev in this run
    expect(r.inFlight).toBe(13); // alone now, rebased onto dev
    repo.settle();
    expect((await repo.run()).merged).toEqual([13]);
    expect(repo.landed).toEqual(["#11", "#13"]);
  });

  it("never closes as merged a member of an epic's batch moved to another base: the batch closes, and the rest land on the epic", async () => {
    const repo = fakeRepo();
    for (const n of [11, 12]) repo.add(n, { base: "epic/x" });
    await repo.run({ base: "epic/x" });
    const b = repo.batch()!.number;
    repo.settle();
    meanwhile(repo, () => retarget(repo, 12, "dev"));
    const r = await repo.run({ base: "epic/x" });
    expect(r.closed).toContain(b);
    expect(repo.comments.get(b)!.map((c) => c.body)).toContain("Merge train: #12 changed or left the line, so this batch closes; the rest go back to the line.");
    expect(repo.pulls.get(12)).toMatchObject({ open: true, base: "dev" });
    expect(repo.pulls.get(12)!.merged).toBeUndefined();
    expect(repo.comments.get(12)!.map((c) => c.body)).not.toContain(`Merged via #${b}.`);
    expect(repo.landed).toEqual(["#11"]);
    expect(r.merged).toEqual([11]);
    expect(repo.tips.dev).toBe("dev0");
  });
});

describe("a pull request with a review running (Review: in progress)", () => {
  const said = (repo: ReturnType<typeof fakeRepo>, n: number) => repo.comments.get(n)!.filter((c) => c.user?.login === "train").at(-1)!.body;
  const start = Date.parse("2026-11-17T19:45:00Z");
  let id = 9000;
  const note = (body: string, at = start, author_association = "OWNER") => ({ id: id++, body, user: { login: "MiguelMedeiros" }, created_at: new Date(at).toISOString(), author_association });
  const review = (repo: ReturnType<typeof fakeRepo>, n: number, body = `Review: in progress (head h${n})`, at = start) =>
    repo.comments.set(n, [...(repo.comments.get(n) ?? []), note(body, at)]);

  it("reads the newest Review: comment by a reviewer, on this head, for REVIEW_HOLD at most", () => {
    const sha = "d06086e5a1b2c3d4e5f60718293a4b5c6d7e8f90";
    const now = start + 30 * 60_000;
    const until = start + REVIEW_HOLD;
    expect(REVIEW_HOLD).toBe(90 * 60_000);
    expect(reviewHold([note("Review: in progress (head d06086e)")], sha, now)).toEqual({ since: start, until });
    expect(reviewHold([note(`**Review: in progress (head ${sha})**\nreviewer: hermes-one`)], sha, now)).toEqual({ since: start, until });
    // A verdict after it ends it: approved on any head, changes needed on another head; an older verdict does not.
    expect(reviewHold([note("Review: in progress (head d06086e)"), note("Review: approved (head d06086e)", start + 60_000)], sha, now)).toBeNull();
    expect(reviewHold([note("Review: in progress (head d06086e)"), note("Review: changes needed (head bc29edd)", start + 60_000)], sha, now)).toBeNull();
    expect(reviewHold([note("Review: changes needed (head 1111111)", start - 60_000), note("Review: in progress (head d06086e)")], sha, now)).toEqual({ since: start, until });
    // Another head (a push since), a head too short to tell, no head, or the bound passed: nothing held.
    expect(reviewHold([note("Review: in progress (head bc29edd)")], sha, now)).toBeNull();
    expect(reviewHold([note("Review: in progress (head d06)")], sha, now)).toBeNull();
    expect(reviewHold([note("Review: in progress")], sha, now)).toBeNull();
    expect(reviewHold([note("Review: in progress (head d06086e)")], sha, until)).toBeNull();
    expect(reviewHold([note("Review: in progress (head d06086e)")], sha, until - 1)).toEqual({ since: start, until });
    // Anyone may comment on a public pull request: only an account that could hold it by label counts.
    for (const who of ["NONE", "CONTRIBUTOR", "FIRST_TIME_CONTRIBUTOR"]) expect(reviewHold([note("Review: in progress (head d06086e)", start, who)], sha, now)).toBeNull();
    expect(reviewHold([{ ...note("Review: in progress (head d06086e)"), author_association: undefined }], sha, now)).toBeNull();
    for (const who of ["MEMBER", "COLLABORATOR"]) expect(reviewHold([note("Review: in progress (head d06086e)", start, who)], sha, now)).not.toBeNull();
    // Not on its first line: a quote of one, not one.
    expect(reviewHold([note("Merge train: see\nReview: in progress (head d06086e)")], sha, now)).toBeNull();
  });

  it("holds one with changes needed on its head with no time limit, until a later approved or a new head", () => {
    const sha = "d06086e5a1b2c3d4e5f60718293a4b5c6d7e8f90";
    const asked = [note("Review: in progress (head d06086e)"), note("**Review: changes needed (head d06086e)**", start + 60_000)];
    expect(reviewHold(asked, sha, start + 2 * 60_000)).toEqual({ since: start + 60_000, until: null });
    expect(reviewHold(asked, sha, start + REVIEW_HOLD + 60_000)).toEqual({ since: start + 60_000, until: null });
    expect(reviewHold(asked, sha, start + 30 * 24 * 60 * 60_000)).toEqual({ since: start + 60_000, until: null });
    expect(reviewHold([note("Review: changes needed (head d06086e)")], sha, start + REVIEW_HOLD * 10)).toEqual({ since: start, until: null });
    // A later approved releases it; a new head (the fix pushed) does too, and so does changes needed on an older head.
    expect(reviewHold([...asked, note("Review: approved (head d06086e)", start + 5 * 60_000)], sha, start + 6 * 60_000)).toBeNull();
    expect(reviewHold(asked, "bc29edd5a1b2c3d4e5f60718293a4b5c6d7e8f90", start + 2 * 60_000)).toBeNull();
    expect(reviewHold([note("Review: changes needed (head bc29edd)")], sha, start + 60_000)).toBeNull();
    expect(reviewHold([note("Review: changes needed")], sha, start + 60_000)).toBeNull();
    // A re-review on the head after it does not end it, even once its bound passed; only its approval does. An approval
    // of another head does not either.
    const again = [...asked, note("Review: in progress (head d06086e)", start + 5 * 60_000)];
    expect(reviewHold(again, sha, start + 6 * 60_000)).toEqual({ since: start + 60_000, until: null });
    expect(reviewHold(again, sha, start + 5 * 60_000 + 2 * REVIEW_HOLD)).toEqual({ since: start + 60_000, until: null });
    expect(reviewHold([...again, note("Review: approved (head d06086e)", start + 20 * 60_000)], sha, start + 21 * 60_000)).toBeNull();
    expect(reviewHold([...asked, note("Review: approved (head bc29edd)", start + 5 * 60_000)], sha, start + 6 * 60_000)).toEqual({ since: start + 60_000, until: null });
    // Changes needed again after an approval holds it again.
    expect(reviewHold([...asked, note("Review: approved (head d06086e)", start + 5 * 60_000), note("Review: changes needed (head d06086e)", start + 9 * 60_000)], sha, start + 10 * 60_000)).toEqual({ since: start + 9 * 60_000, until: null });
    // Only a reviewer's verdict holds it.
    expect(reviewHold([note("Review: changes needed (head d06086e)", start, "NONE")], sha, start + 60_000)).toBeNull();
  });

  it("reads the head a verdict names as review-verdict does: any `head <sha>` on its first line", () => {
    const sha = "d06086e5a1b2c3d4e5f60718293a4b5c6d7e8f90";
    const held = { since: start, until: null };
    for (const line of ["Review: changes needed (head `d06086e`)", "Review: changes needed (head: d06086e)", "Review: changes needed, head d06086e", "Review: changes needed (head d06086e, after the rebase)", "Review: changes needed: the test is red (head D06086E)"])
      expect(reviewHold([note(line)], sha, start + 60_000), line).toEqual(held);
    expect(reviewHold([note("Review: in progress, head `d06086e`")], sha, start + 60_000)).toEqual({ since: start, until: start + REVIEW_HOLD });
    expect(reviewHold([note("Review: changes needed (head: d06086e)"), note("Review: approved, head `d06086e`", start + 60_000)], sha, start + 2 * 60_000)).toBeNull();
    // Still only a head it names: another one, one too short to tell, or a word that only looks like one.
    for (const line of ["Review: changes needed (head: bc29edd)", "Review: changes needed (head: d06)", "Review: changes needed (ahead d06086e)", "Review: changes needed (head d06086e5a1b2c3d4e5f60718293a4b5c6d7e8f90ff)"])
      expect(reviewHold([note(line)], sha, start + 60_000), line).toBeNull();
  });

  it("reads a reviewer's GitHub review too: its body, else its state, on the commit it was given on", () => {
    const sha = "d06086e5a1b2c3d4e5f60718293a4b5c6d7e8f90";
    const given = (body: string, state: string, at = start, commit_id = sha, author_association = "OWNER") => ({ id: id++, body, state, commit_id, submitted_at: new Date(at).toISOString(), author_association });
    const held = { since: start, until: null };
    expect(reviewHold([given("Review: changes needed\n\nThe test is red.", "COMMENTED")], sha, start + 60_000)).toEqual(held);
    expect(reviewHold([given("", "CHANGES_REQUESTED")], sha, start + 60_000)).toEqual(held);
    expect(reviewHold([given("Review: in progress", "COMMENTED")], sha, start + 60_000)).toEqual({ since: start, until: start + REVIEW_HOLD });
    // A later approval ends it, as a review or as a comment; a review given on another commit says nothing of this head.
    expect(reviewHold([given("", "CHANGES_REQUESTED"), given("", "APPROVED", start + 60_000)], sha, start + 2 * 60_000)).toBeNull();
    expect(reviewHold([given("", "CHANGES_REQUESTED"), note("Review: approved (head d06086e)", start + 60_000)], sha, start + 2 * 60_000)).toBeNull();
    expect(reviewHold([given("", "CHANGES_REQUESTED", start, "bc29edd5a1b2c3d4e5f60718293a4b5c6d7e8f90")], sha, start + 60_000)).toBeNull();
    // A plain comment review, one by an account that may not hold it, or one not submitted yet: nothing.
    expect(reviewHold([given("Looks fine so far", "COMMENTED")], sha, start + 60_000)).toBeNull();
    expect(reviewHold([given("", "CHANGES_REQUESTED", start, sha, "NONE")], sha, start + 60_000)).toBeNull();
    expect(reviewHold([{ ...given("Review: changes needed", "PENDING"), submitted_at: undefined }], sha, start + 60_000)).toBeNull();
    // One a maintainer dismissed says nothing, whatever its body says.
    expect(reviewHold([given("Review: changes needed", "DISMISSED")], sha, start + 60_000)).toBeNull();
    expect(reviewHold([given("Review: in progress", "DISMISSED")], sha, start + 60_000)).toBeNull();
    expect(reviewHold([given("", "CHANGES_REQUESTED"), given("Review: approved", "DISMISSED", start + 60_000)], sha, start + 2 * 60_000)).toEqual(held);
  });

  it("never lands one with changes needed in a GitHub review on its head; it lands after a later approved", async () => {
    const repo = fakeRepo();
    repo.add(11);
    repo.reviews.set(11, [{ id: 1, body: "Review: changes needed", state: "COMMENTED", commit_id: "h11", submitted_at: new Date(start).toISOString(), author_association: "OWNER" }]);
    await repo.run({ now: start + REVIEW_HOLD + 60_000 });
    expect(repo.merges).toEqual([]);
    expect(said(repo, 11)).toMatch(/Waiting: a reviewer asked for changes on its head at 19:45 UTC/);
    review(repo, 11, "Review: approved (head `h11`)", start + 2 * REVIEW_HOLD);
    await repo.run({ now: start + 2 * REVIEW_HOLD + 60_000 });
    expect(repo.landed).toEqual(["#11"]);
  });

  it("counts no verdict from a GitHub review a maintainer dismissed, whatever its body says; a live one still counts by its body", async () => {
    const given = (state: string, body: string) => ({ id: id++, body, state, commit_id: "h11", submitted_at: new Date(start + 10 * 60_000).toISOString(), author_association: "OWNER" });
    const asked = "Waiting: a reviewer asked for changes on its head";
    const cases: [string, string[], ReturnType<typeof given>, boolean][] = [
      // A dismissed approval does not end a changes-needed hold, with a `Review:` line or without one.
      ["dismissed approval with a Review: line", ["Review: changes needed (head h11)"], given("DISMISSED", "Review: approved (head h11)"), false],
      ["dismissed approval with no body", ["Review: changes needed (head h11)"], given("DISMISSED", ""), false],
      // A dismissed request for changes holds nothing, with a `Review:` line or without one.
      ["dismissed changes needed with a Review: line", [], given("DISMISSED", "Review: changes needed (head h11)"), true],
      ["dismissed changes requested with no body", [], given("DISMISSED", ""), true],
      // A live review still counts by its body first.
      ["live review approving by its Review: line", ["Review: changes needed (head h11)"], given("COMMENTED", "Review: approved (head h11)"), true],
      ["live review asking changes by its Review: line", [], given("COMMENTED", "Review: changes needed (head h11)"), false],
    ];
    for (const [name, comments, gr, lands] of cases) {
      const repo = fakeRepo();
      repo.add(11);
      for (const body of comments) review(repo, 11, body);
      repo.reviews.set(11, [gr]);
      await repo.run({ now: start + 30 * 60_000 });
      expect(repo.landed, name).toEqual(lands ? ["#11"] : []);
      if (!lands) expect(said(repo, 11), name).toMatch(asked);
    }
  });

  // GitHub ran the `*/15` schedule every 5 to 26 hours from 2026-12-01: a verdict waits for whatever starts the next run.
  it("says a held one boards on the train's next run after the verdict, and what starts that run, with no time promised", () => {
    const next =
      "a verdict starts no run, so the next comes when CI ends on a pull request in line or on a batch, when one joins the line, when someone starts the Merge queue workflow by hand, or on its schedule, which GitHub has run hours late";
    expect(waiting({ review: { since: start, until: start + REVIEW_HOLD } })).toBe(
      `a review is running on its head since 19:45 UTC (until 21:15 UTC at the latest): it boards on the train's next run after the review's verdict is posted, or after that time; ${next}`,
    );
    expect(waiting({ review: { since: start, until: null } })).toBe(
      `a reviewer asked for changes on its head at 19:45 UTC. A later \`Review: approved\` on this head keeps its place, and it boards on the train's next run after that (${next}); after a pushed fix it leaves the line and joins it again at the back once it is reviewed and queued`,
    );
  });

  it("tells one with changes needed that a pushed fix takes it out of the line, as the next run does", async () => {
    const repo = fakeRepo();
    repo.add(11);
    review(repo, 11, "Review: changes needed (head h11)");
    await repo.run({ now: start + 60_000 });
    expect(said(repo, 11)).toMatch(/after a pushed fix it leaves the line and joins it again at the back once it is reviewed and queued\.$/);
    expect(said(repo, 11)).not.toMatch(/It keeps its place\.|or a new head/);
    repo.pulls.get(11)!.sha = "h11b";
    repo.runs.set("h11b", green);
    const r = await repo.run({ now: start + 2 * 60_000 });
    expect(r.dropped).toEqual([11]);
    expect(repo.pulls.get(11)!.labels).toEqual([]);
    expect(said(repo, 11)).toMatch(/new commits after it was queued/);
  });

  it("never lands one with changes needed on its head, past REVIEW_HOLD; it lands after a later approved", async () => {
    const repo = fakeRepo();
    repo.add(11);
    review(repo, 11);
    review(repo, 11, "Review: changes needed (head h11)", start + 20 * 60_000);
    await repo.run({ now: start + REVIEW_HOLD + 60 * 60_000 });
    expect(repo.merges).toEqual([]);
    expect(said(repo, 11)).toMatch(/Waiting: a reviewer asked for changes on its head at 20:05 UTC/);
    review(repo, 11, "Review: approved (head h11)", start + 3 * REVIEW_HOLD);
    await repo.run({ now: start + 3 * REVIEW_HOLD + 60_000 });
    expect(repo.landed).toEqual(["#11"]);
  });

  it("never merges a lone one green at the tip while its review runs; it lands once the verdict is posted", async () => {
    const repo = fakeRepo();
    repo.add(11);
    review(repo, 11);
    const r = await repo.run({ now: start + 10 * 60_000 });
    expect(repo.merges).toEqual([]);
    expect(r.inFlight).toBeNull();
    expect(said(repo, 11)).toMatch(/1st\*\*\. Waiting: a review is running on its head since 19:45 UTC \(until 21:15 UTC at the latest\): it boards on the train's next run after the review's verdict is posted, or after that time; a verdict starts no run, .*, which GitHub has run hours late\. It keeps its place\.$/);
    review(repo, 11, "Review: approved (head h11)", start + 30 * 60_000);
    await repo.run({ now: start + 31 * 60_000 });
    expect(repo.landed).toEqual(["#11"]);
  });

  it("lets it go once the bound passes, with no verdict", async () => {
    const repo = fakeRepo();
    repo.add(11);
    review(repo, 11);
    await repo.run({ now: start + REVIEW_HOLD - 60_000 });
    expect(repo.landed).toEqual([]);
    await repo.run({ now: start + REVIEW_HOLD });
    expect(repo.landed).toEqual(["#11"]);
  });

  it("counts a review only on the head it names, and not for queue:priority", async () => {
    const other = fakeRepo();
    other.add(11);
    review(other, 11, "Review: in progress (head h10)");
    await other.run({ now: start + 10 * 60_000 });
    expect(other.landed).toEqual(["#11"]);
    const fix = fakeRepo();
    fix.add(11, { priority: true });
    review(fix, 11);
    await fix.run({ now: start + 10 * 60_000 });
    expect(fix.landed).toEqual(["#11"]);
  });

  it("holds a queue:priority one with changes needed on its head all the same: priority skips only a review running", async () => {
    const sha = "d06086e5a1b2c3d4e5f60718293a4b5c6d7e8f90";
    expect(reviewHold([note("Review: in progress (head d06086e)")], sha, start + 60_000, true)).toBeNull();
    expect(reviewHold([note("Review: changes needed (head d06086e)")], sha, start + 60_000, true)).toEqual({ since: start, until: null });
    const repo = fakeRepo();
    repo.add(11, { priority: true });
    review(repo, 11, "Review: changes needed (head h11)");
    await repo.run({ now: start + REVIEW_HOLD + 60_000 });
    expect(repo.merges).toEqual([]);
    expect(said(repo, 11)).toMatch(/Waiting: a reviewer asked for changes on its head at 19:45 UTC/);
    review(repo, 11, "Review: approved (head h11)", start + 2 * REVIEW_HOLD);
    await repo.run({ now: start + 2 * REVIEW_HOLD + 60_000 });
    expect(repo.landed).toEqual(["#11"]);
  });

  it("never lands one with changes needed on its head whose re-review never posts a verdict", async () => {
    const repo = fakeRepo();
    repo.add(11);
    review(repo, 11, "Review: changes needed (head h11)");
    review(repo, 11, "Review: in progress (head h11)", start + 10 * 60_000);
    await repo.run({ now: start + 10 * 60_000 + 2 * REVIEW_HOLD });
    expect(repo.merges).toEqual([]);
    expect(said(repo, 11)).toMatch(/Waiting: a reviewer asked for changes on its head at 19:45 UTC/);
  });

  it("never merges a lone one the train rebased and flies alone while its review runs: it waits in line and the others go", async () => {
    const repo = fakeRepo();
    repo.add(11, { behind: true });
    expect((await repo.run({ now: start - 60 * 60_000 })).inFlight).toBe(11);
    repo.settle(); // green on the train's rebase: without the review it would land now
    review(repo, 11, `Review: in progress (head ${repo.pulls.get(11)!.sha})`);
    repo.add(12);
    const r = await repo.run({ now: start + 5 * 60_000 });
    expect(repo.landed).toEqual(["#12"]);
    expect(r.dropped).toEqual([]);
    expect(repo.pulls.get(11)).toMatchObject({ open: true, labels: [LABEL.queue] });
    expect(said(repo, 11)).toMatch(/1st\*\*\. Waiting: a review is running on its head/);
  });

  describe("a lone one the train rebased: a verdict on the queued (reviewed) head counts on the train's rebase", () => {
    const lone = async (body: string, priority = false) => {
      const repo = fakeRepo();
      repo.add(11, { behind: true, priority });
      expect((await repo.run({ now: start - 60 * 60_000 })).inFlight).toBe(11);
      expect(repo.pulls.get(11)!.sha).not.toBe("h11"); // its head is the train's rebase; its mark keeps h11
      review(repo, 11, body);
      repo.settle(); // green on the train's rebase: without the review it would land now
      await repo.run({ now: start + 5 * 60_000 });
      return repo;
    };

    it("holds it with changes needed on the queued head, queue:priority too", async () => {
      for (const priority of [false, true]) {
        const repo = await lone("Review: changes needed (head h11)", priority);
        expect(repo.landed).toEqual([]);
        expect(said(repo, 11)).toMatch(/Waiting: a reviewer asked for changes on its head at 19:45 UTC/);
      }
    });

    it("holds it with a review running on the queued head, but not one with queue:priority", async () => {
      expect((await lone("Review: in progress (head h11)")).landed).toEqual([]);
      expect((await lone("Review: in progress (head h11)", true)).landed).toEqual(["#11"]);
    });

    it("holds it with changes needed on the train's rebase, and lets it land on an approval of the queued head", async () => {
      const repo = fakeRepo();
      repo.add(11, { behind: true });
      await repo.run({ now: start - 60 * 60_000 });
      review(repo, 11, `Review: changes needed (head ${repo.pulls.get(11)!.sha})`);
      repo.settle();
      await repo.run({ now: start + 5 * 60_000 });
      expect(repo.landed).toEqual([]);
      review(repo, 11, "Review: approved (head h11)", start + 10 * 60_000);
      await repo.run({ now: start + 11 * 60_000 });
      expect(repo.landed).toEqual(["#11"]);
    });
  });

  it("stops a green batch's landing on dev at one whose review started since it boarded", async () => {
    const repo = fakeRepo();
    for (const n of [11, 12, 13]) repo.add(n, { behind: true });
    const b = (await repo.run({ now: start - 60 * 60_000 })).inFlight as number;
    repo.settle();
    review(repo, 12);
    const r = await repo.run({ now: start + 5 * 60_000 });
    expect(repo.merges).toEqual(["squash #11"]);
    expect(r.merged).toEqual([11]);
    expect(said(repo, b)).toBe("Merge train: #11 landed on `dev`, and the landing stopped there: #12 changed or left the line (#12 has a review running). #12 #13 did not land; the ones still queued go back to the line.");
    expect(repo.pulls.get(12)).toMatchObject({ open: true, labels: [LABEL.queue] });
    expect(said(repo, 12)).toMatch(/Waiting: a review is running/);
  });

  it("stops the landing at one whose review starts while the ones ahead of it land", async () => {
    const repo = fakeRepo();
    for (const n of [11, 12, 13]) repo.add(n, { behind: true });
    const b = (await repo.run({ now: start - 60 * 60_000 })).inFlight as number;
    repo.settle();
    // The reviewer posts on #13 right after GitHub merges #11, in the run that lands the batch (the 1 s of ghostly#8096).
    const squash = repo.gh.squash;
    repo.gh.squash = async (n, ...rest) => {
      const r = await squash(n, ...rest);
      if (n === 11) review(repo, 13, "Review: in progress (head h13)", start + 60_000);
      return r;
    };
    await repo.run({ now: start });
    expect(repo.merges).toEqual(["squash #11", "squash #12"]);
    expect(said(repo, b)).toMatch(/#13 changed or left the line \(#13 has a review running\)/);
    expect(repo.pulls.get(13)!.merged).toBeUndefined();
  });

  it("stops a green batch's landing on dev at one a reviewer asked changes on since it boarded", async () => {
    const repo = fakeRepo();
    for (const n of [11, 12, 13]) repo.add(n, { behind: true });
    const b = (await repo.run({ now: start - 60 * 60_000 })).inFlight as number;
    repo.settle();
    review(repo, 12, "Review: changes needed (head h12)");
    await repo.run({ now: start + REVIEW_HOLD + 5 * 60_000 });
    expect(repo.merges).toEqual(["squash #11"]);
    expect(said(repo, b)).toMatch(/#12 changed or left the line \(a reviewer asked for changes on #12\)/);
    expect(said(repo, 12)).toMatch(/Waiting: a reviewer asked for changes on its head/);
  });

  it("stops the landing at a queue:priority one a reviewer asked changes on since it boarded, not at one whose review runs", async () => {
    const repo = fakeRepo();
    for (const n of [11, 12, 13]) repo.add(n, { behind: true });
    const b = (await repo.run({ now: start - 60 * 60_000 })).inFlight as number;
    repo.settle();
    for (const n of [12, 13]) repo.pulls.get(n)!.labels.push(LABEL.priority);
    review(repo, 12);
    review(repo, 13, "Review: changes needed (head h13)");
    await repo.run({ now: start + 5 * 60_000 });
    expect(repo.merges).toEqual(["squash #11", "squash #12"]);
    expect(said(repo, b)).toMatch(/#13 changed or left the line \(a reviewer asked for changes on #13\)/);
    expect(repo.pulls.get(13)!.merged).toBeUndefined();
  });
});

describe("a pull request with more comments or events than the train reads", () => {
  const strangers = (n: number, from = 5000) => Array.from({ length: n }, (_, i) => ({ id: from + i, body: "+1", user: { login: "stranger" } }));
  const trainSaid = (repo: ReturnType<typeof fakeRepo>, n: number) => (repo.comments.get(n) ?? []).filter((c) => c.user?.login === "train");

  it("holds one whose own position comment could be past the first 1000 comments: no rebase, no new comment every run", async () => {
    const repo = fakeRepo();
    repo.add(11, { behind: true });
    repo.comments.set(11, strangers(1000));
    for (let i = 0; i < 3; i++) {
      const r = await repo.run();
      expect(r).toMatchObject({ merged: [], dropped: [], opened: [], inFlight: null });
      expect(r.log.join("\n")).toMatch(/#11 waits: it has more comments than the train reads \(1000\)/);
    }
    expect(repo.pushes).toEqual([]); // never rebased, so its own push never reads as one after `queue`
    expect(trainSaid(repo, 11)).toEqual([]);
    expect(repo.pulls.get(11)!.labels).toEqual([LABEL.queue]);

    // Under the cap again (a maintainer deleted some): it goes on, alone, and its position comment is found next run.
    repo.comments.set(11, strangers(990));
    expect((await repo.run()).inFlight).toBe(11);
    repo.settle();
    expect((await repo.run()).merged).toEqual([11]);
  });

  it("does not let other people's comments hide a later push: the reviewed head on record still drops it", async () => {
    const repo = fakeRepo();
    repo.add(11, { ci: running }); // its position comment records h11
    await repo.run();
    // 1001 comments: the train's own is the 1000th, the last one read.
    repo.comments.set(11, [...strangers(999), ...repo.comments.get(11)!, ...strangers(1, 9000)]);
    repo.pulls.get(11)!.sha = "x11"; // an older head, green before the review, pushed back
    repo.runs.set("x11", green);
    repo.pushed.set("x11", "2026-10-07T00:00:00Z");
    const r = await repo.run();
    expect(r.dropped).toEqual([11]);
    expect(repo.landed).toEqual([]);
  });

  it("holds one whose events go past what it reads, and counts no green run on it: a base change may be missing", async () => {
    const repo = fakeRepo();
    repo.add(11);
    repo.events.get(11)!.push(...Array.from({ length: 999 }, () => ({ event: "mentioned", created_at: "2026-10-08T00:10:00Z" })));
    repo.events.get(11)!.push({ event: "base_ref_changed", created_at: "2026-10-08T00:20:00Z" }); // past the cap
    repo.kinds.set("h11", { event: "pull_request", head_branch: "fix-11" });
    const r = await repo.run();
    expect(r).toMatchObject({ merged: [], opened: [], dropped: [] });
    expect(r.log.join("\n")).toMatch(/#11: it has more events than the train reads, so a base change may be missing/);
    expect(r.log.join("\n")).toMatch(/#11 waits: it has more events than the train reads/);
    expect(repo.landed).toEqual([]);
    expect(trainSaid(repo, 11)).toEqual([]);
  });

  it("says so when a list fills every page it reads (REST)", async () => {
    const page = (n: number, from: number) => Array.from({ length: n }, (_, i) => ({ id: from + i }));
    const sent: string[] = [];
    const lists: Record<number, number> = { 1: 1000, 2: 950 };
    const fetchImpl = async (url: string) => {
      const [, n, p] = url.match(/issues\/(\d+)\/comments\?per_page=100&page=(\d+)/)!.map(Number);
      sent.push(url);
      const left = Math.max(0, lists[n] - (p - 1) * 100);
      return { status: 200, ok: true, headers: new Headers({ "x-ratelimit-remaining": "4000" }), text: async () => JSON.stringify(page(Math.min(100, left), (p - 1) * 100)) };
    };
    const gh = restLayer("t", "o/r", { fetchImpl, wait: async () => {} });
    const full = await gh.comments(1);
    expect(full).toHaveLength(1000);
    expect(full.truncated).toBe(true);
    const short = await gh.comments(2);
    expect(short).toHaveLength(950);
    expect(short.truncated).toBeUndefined();
    expect(sent).toHaveLength(20);
  });
});

describe("CI on a commit", () => {
  const run = (name: string, status: string, conclusion: string | null = null, started_at = "2026-10-07T10:00:00Z", id = 1) => ({ name, status, conclusion, started_at, id });

  it("reads CI Success, the newest run of it", () => {
    expect(ciState([run("CI Success", "completed", "success")])).toBe("success");
    expect(ciState([run("CI Success", "completed", "failure")])).toBe("failure");
    expect(ciState([run("CI Success", "in_progress")])).toBe("pending");
    expect(ciState([run("CI Success", "completed", "failure", "2026-10-07T10:00:00Z", 1), run("CI Success", "completed", "success", "2026-10-07T11:00:00Z", 2)])).toBe("success");
  });

  it("ignores the draft gate", () => {
    expect(ciState([run("CI Success (draft)", "completed", "success")])).toBe("none");
  });

  it("is pending while CI runs before its gate exists, and none when nothing ever started", () => {
    expect(ciState([run("Frontend lint and types", "in_progress")])).toBe("pending");
    expect(ciState([])).toBe("none");
    expect(ciState([run("Security", "completed", "success")])).toBe("none");
  });

  it("does not count a cancelled run as red", () => {
    expect(ciState([run("CI Success", "completed", "cancelled"), run("Changed paths", "queued")])).toBe("pending");
    expect(ciState([run("CI Success", "completed", "cancelled")])).toBe("none");
  });

  it("takes the newest gate by id, never by a start time the caller set", () => {
    const forged = run("CI Success", "completed", "success", "2099-01-01T00:00:00Z", 5);
    expect(ciState([run("CI Success", "completed", "failure", "2026-10-07T10:00:00Z", 4), forged])).toBe("success");
    expect(ciState([forged, run("CI Success", "completed", "failure", "2026-10-07T12:00:00Z", 6)])).toBe("failure");
  });

  it("names the jobs that turned CI Success red: failed, timed out or cancelled, the newest of each name, never the gate", () => {
    const failed = failedJobs([
      run("Frontend lint and types", "completed", "failure"),
      { ...run("CLI on Linux ARM64", "completed", "failure", "2026-10-07T10:00:00Z", 2), html_url: "https://example.test/job/2" },
      run("CLI on Linux ARM64", "completed", "success", "2026-10-07T11:00:00Z", 3), // a rerun that passed
      run("E2E", "completed", "timed_out", "2026-10-07T10:00:00Z", 4),
      run("Security", "completed", "skipped"),
      run("Web unit tests", "completed", "cancelled"),
      run("CI Success", "completed", "failure", "2026-10-07T10:00:00Z", 9),
    ]);
    expect(failed).toEqual([{ name: "Frontend lint and types", url: null }, { name: "E2E", url: null }, { name: "Web unit tests", url: null }]);
    expect(failedJobs([run("CI Success", "completed", "failure")])).toEqual([]);
  });

  it("names a job past its timeout-minutes: GitHub ends it cancelled, and CI Success says it ended cancelled", () => {
    // ci.yml's matrices never fail fast, and its gate does not run in a cancelled run: next to a red gate, a cancelled
    // job is one GitHub stopped at its time limit (e.g. Tauri Backend's 60 minutes).
    const failed = failedJobs([
      { ...run("Tauri Backend (apps/desktop)", "completed", "cancelled", "2026-10-07T10:00:00Z", 2), html_url: "https://example.test/job/2" },
      run("Frontend lint and types", "completed", "failure", "2026-10-07T10:00:00Z", 3),
      run("CI Success", "completed", "failure", "2026-10-07T11:00:00Z", 9),
    ]);
    expect(failed).toEqual([{ name: "Tauri Backend (apps/desktop)", url: "https://example.test/job/2" }, { name: "Frontend lint and types", url: null }]);
  });

  it("is CI's own run: the newest run of this repository's ci.yml on exactly that commit", () => {
    const wf = (id: number, path = ".github/workflows/ci.yml", repo = "o/r", head_sha = "abc") => ({ id, path, head_sha, repository: { full_name: repo } });
    expect(ciRun([wf(1), wf(3), wf(2)], "o/r", "abc")?.id).toBe(3);
    expect(ciRun([wf(1), wf(9, ".github/workflows/forge.yml"), wf(8, ".github/workflows/ci.yml", "evil/r"), wf(7, ".github/workflows/ci.yml", "o/r", "def")], "o/r", "abc")?.id).toBe(1);
    expect(ciRun([wf(9, ".github/workflows/forge.yml")], "o/r", "abc")).toBeNull();
  });
});

describe("a green CI run planned for other files", () => {
  it("names the gate of every job ci.yml's plan may leave out", () => {
    const yml = readFileSync(resolve(import.meta.dirname, "../../../.github/workflows/ci.yml"), "utf8");
    // Each job's name and condition: `  <id>:`, then `    name: ...` and, within its first lines, `    if: needs.changes.outputs.<gate> == 'true'`
    // (Frontend lint and types adds `|| <a push to dev>`: a pull request's run still skips it by its gate alone).
    const gated = [...yml.matchAll(/^ {2}[\w-]+:\n {4}name: (.+)\n(?: {4}.+\n){0,3}? {4}if: needs\.changes\.outputs\.(\w+) == 'true'(?: \|\| \(github\.event_name == 'push' && github\.ref == 'refs\/heads\/dev'\))?$/gm)].map((m) => ({ name: m[1], gate: m[2] }));
    expect(gated.map((j) => j.gate).sort()).toEqual(["affected", "app", "app", "full", "full", "lint", "packages", "packages", "packages", "rust", "website", "website_e2e"]);
    // The draft tier's job is skipped in every full run: it is no path gate.
    for (const { name, gate } of gated) expect([name, gateOf(name)]).toEqual([name, gate === "affected" ? undefined : gate]);
    expect(Object.keys(PLANNED_JOBS).filter((start) => !gated.some((j) => j.name.startsWith(start)))).toEqual([]);
    expect(gateOf("Frontend tests (packages 3/4)")).toBe("packages");
    expect(gateOf("Desktop on macOS / Desktop calls and shared apps (macOS WKWebView)")).toBe("app");
    expect(gateOf("CI Success")).toBeUndefined();
  });

  it("reads the gates a run planned off from its skipped jobs", () => {
    expect(skippedGates(green)).toEqual([]);
    expect(skippedGates(greenForDocs).sort()).toEqual(["app", "packages", "website_e2e"]);
  });

  it("plans as ci.yml does for a ready pull request", async () => {
    expect(await ciPlan(["docs/NOTES.md"])).toMatchObject({ packages: false, app: false, website: false, full: true, rust: false });
    expect(await ciPlan(["packages/core/src/x.ts", "docs/NOTES.md"])).toMatchObject({ packages: true, app: true });
    expect(await ciPlan(["apps/desktop/src/lib.rs"])).toMatchObject({ rust: true });
    expect(await ciPlan(null)).toMatchObject({ packages: true, app: true, website: true, website_e2e: true });
  });

  it("does not land a pull request on it: its own red run still speaks", async () => {
    const repo = fakeRepo();
    repo.add(21, { ci: greenForDocs });
    repo.earlier.set("h21", [red]);
    repo.files.set(21, ["packages/core/src/x.ts", "docs/NOTES.md"]);
    const r = await repo.run();
    expect(r.merged).toEqual([]);
    expect(repo.landed).toEqual([]);
    expect(repo.comments.get(21)![0].body).toMatch(/1st\*\*\. Waiting: CI Success is red on its last commit/);
    expect(r.log.join("\n")).toMatch(/#21: a green CI run skipped what its files turn on \(packages, app\)/);
  });

  it("keeps the pull request waiting when that run is the only one, and says to run CI again", async () => {
    const repo = fakeRepo();
    repo.add(21, { ci: greenForDocs });
    const r = await repo.run();
    expect(r.merged).toEqual([]);
    expect(repo.landed).toEqual([]);
    expect(repo.comments.get(21)![0].body).toMatch(/Waiting: the green CI run on its last commit skipped jobs that its changes need/);
  });

  it("asks for a new run, not a re-run: a re-run plans from the same merge commit and skips the same jobs", async () => {
    // A run planned by the ci-changes.mjs of its merge commit, older than the base's (a file added to a gate since),
    // skipped what the base's plan now turns on. GitHub re-runs a run at its own sha, so the same jobs skip again.
    const repo = fakeRepo();
    repo.add(21, { ci: greenForDocs });
    await repo.run();
    const said = repo.comments.get(21)![0].body;
    expect(said).toMatch(/close and reopen it for a new run \(re-running that run plans it the same way again\)\. It keeps its place\.$/);
    expect(said).not.toMatch(/run CI on it again/);
  });

  it("passes over it for the pull request's own green run before it", async () => {
    const repo = fakeRepo();
    repo.add(21, { ci: greenForDocs });
    repo.earlier.set("h21", [green]);
    expect((await repo.run()).merged).toEqual([21]);
  });

  it("lands a pull request whose own files skip those jobs", async () => {
    const repo = fakeRepo();
    repo.add(21, { ci: greenForDocs });
    repo.files.set(21, ["docs/NOTES.md"]);
    expect((await repo.run()).merged).toEqual([21]);
    expect(repo.landed).toEqual(["#21"]);
  });

  it("lands a pull request that changes the plan itself: its runs are planned by its own copy", async () => {
    const repo = fakeRepo();
    repo.add(21, { ci: greenForDocs });
    repo.files.set(21, ["tools/scripts/ci-changes.mjs", "tools/scripts/test/ci-changes.test.ts"]);
    expect((await repo.run()).merged).toEqual([21]);
  });

  it("does not land a batch on it", async () => {
    const repo = fakeRepo();
    repo.add(11);
    repo.add(12);
    await repo.run();
    expect(repo.members()).toEqual([11, 12]);
    repo.runs.set(repo.batch()!.sha, greenForDocs);
    const r = await repo.run();
    expect(r.merged).toEqual([]);
    expect(repo.landed).toEqual([]);
    // Every member changes only docs/: the same run is the batch's own.
    repo.files.set(11, ["docs/A.md"]);
    repo.files.set(12, ["docs/B.md"]);
    expect((await repo.run()).merged).toEqual([11, 12]);
  });

  it("counts dev's own run planned `tested` (only Tauri Backend ran) as dev's green CI", async () => {
    const repo = fakeRepo();
    repo.add(11);
    repo.add(12);
    await repo.run();
    repo.runs.set("dev0", greenTested);
    // An older red run on the same commit must not speak for it.
    repo.earlier.set("dev0", [red]);
    repo.settle([11, 12]);
    const r = await repo.run();
    expect(r.log.join("\n")).not.toMatch(/does not count|HOLD/);
    expect(repo.members()).toEqual([11]); // it bisects
  });

  // agents#1585: a push dev moved past before its `changes` job ran gets the `tested` shape (ci-changes.mjs's
  // supersededBy) on a tree no run tested, and that run counts as dev's green CI. It never speaks for a red batch: dev
  // moved past that commit before the run was planned, so the batch built on it is rebuilt on the new tip (and a lone
  // pull request rebased) before the base's CI is asked. Nobody is bisected or blamed on it.
  it("rebuilds a red batch whose base ran the `tested` jobs because dev moved past it: nobody is bisected on it", async () => {
    const repo = fakeRepo();
    repo.add(11);
    repo.add(12);
    await repo.run();
    repo.runs.set("dev0", greenTested);
    // A second push by hand landed on top of dev0: its full run is red, because of the first.
    repo.tips.dev = "dev1";
    repo.sitsOn.set("dev1", "dev0");
    repo.runs.set("dev1", red);
    repo.settle([11, 12]);
    const r = await repo.run();
    expect(r.failed).toEqual([]);
    expect(repo.members()).toEqual([11, 12]);
    expect(readState(repo.batch()!.body).baseSha).toBe("dev1");
    // Red on dev1 too: it holds, as for any red base.
    repo.settle([11, 12]);
    expect((await repo.run()).log.join("\n")).toMatch(/HOLD .*itself is red/);
  });

  it("still passes over a dev run that skipped more than a `tested` push does", async () => {
    const repo = fakeRepo();
    repo.add(11);
    repo.add(12);
    await repo.run();
    repo.runs.set("dev0", greenTested.map((j) => (j.name.startsWith("Tauri Backend") ? { ...j, conclusion: "skipped" } : j)));
    repo.earlier.set("dev0", [red]);
    repo.settle([11, 12]);
    const r = await repo.run();
    expect(r.log.join("\n")).toMatch(/`dev`: a green CI run skipped what a push turns on \(.*rust.*\)/);
    expect(r.log.join("\n")).toMatch(/HOLD .*itself is red/);
  });

  it("does not count a pull request's green run on dev's commit that skipped those jobs for its own files", async () => {
    // A branch at dev's tip opened into an epic, or a fork's: its run on dev's commit was planned from its own files.
    for (const kind of [{ event: "pull_request", head_branch: "x-at-dev-tip" }, { event: "pull_request", head_branch: "dev" }]) {
      const repo = fakeRepo();
      repo.add(11);
      repo.add(12);
      await repo.run();
      repo.runs.set("dev0", greenForDocs);
      repo.kinds.set("dev0", kind);
      repo.earlier.set("dev0", [red]);
      repo.settle([11, 12]);
      const r = await repo.run();
      expect(r.log.join("\n")).toMatch(/`dev`: a green CI run skipped what a push turns on/);
      expect(r.log.join("\n")).toMatch(/HOLD .*itself is red/);
      expect(repo.members()).toEqual([11, 12]);
    }
  });

  it("does not count a `tested` shape on an epic: only a push to dev may plan less", async () => {
    const repo = fakeRepo();
    repo.add(11, { base: "epic/x" });
    repo.add(12, { base: "epic/x" });
    await repo.run({ base: "epic/x" });
    repo.runs.set("epic0", greenTested);
    repo.earlier.set("epic0", [red]);
    repo.settle([11, 12]);
    const r = await repo.run({ base: "epic/x" });
    expect(r.log.join("\n")).toMatch(/HOLD .*itself is red/);
  });

  it("is passed over over REST: the run before it is read, and the files are the pull request's, renames by both names", async () => {
    const sent: string[] = [];
    const wf = (id: number, event: string) => ({ id, event, head_branch: "dev", path: ".github/workflows/ci.yml", head_sha: "abc", repository: { full_name: "o/r" }, head_repository: { full_name: "o/r" } });
    const answers: Record<string, object> = {
      "/actions/workflows/ci.yml/runs?head_sha=abc&per_page=100": { workflow_runs: [wf(5001, "push"), wf(5002, "pull_request")] },
      "/actions/runs/5002/jobs?filter=latest&per_page=100&page=1": { jobs: greenForDocs },
      "/actions/runs/5001/jobs?filter=latest&per_page=100&page=1": { jobs: red },
      "/pulls/21/files?per_page=100&page=1": [{ filename: "docs/NOTES.md" }, { filename: "packages/core/src/new.ts", previous_filename: "packages/core/src/old.ts" }],
      "/pulls/22/files?per_page=100&page=1": [],
    };
    const fetchImpl = async (url: string) => {
      const path = url.replace("https://api.github.com/repos/o/r", "");
      sent.push(path);
      return { status: 200, ok: true, headers: new Headers({ "x-ratelimit-remaining": "4000" }), text: async () => JSON.stringify(answers[path] ?? {}) };
    };
    const gh = restLayer("t", "o/r", { fetchImpl, wait: async () => {} });
    expect(await gh.pullFiles(21)).toEqual(["docs/NOTES.md", "packages/core/src/new.ts", "packages/core/src/old.ts"]);
    expect(await gh.pullFiles(22)).toBeNull();
    expect(ciState(await gh.ciJobs("abc"))).toBe("success"); // nobody asked: the newest, as before
    const seen: string[] = [];
    // Each run is asked about with what started it: a push to dev's `tested` plan counts, a pull request's run does not.
    const counts = async (jobs: { name: string }[], run: { event: string }) => (seen.push(`${run.event} ${ciState(jobs)}`), skippedGates(jobs).length === 0);
    expect(ciState(await gh.ciJobs("abc", counts))).toBe("failure");
    expect(seen).toEqual(["pull_request success", "push failure"]);
    expect(ciState(await gh.ciJobs("abc", () => false))).toBe("none");
    // Each run's jobs are read once for the three questions.
    expect(sent.filter((p) => p.includes("/jobs"))).toEqual(["/actions/runs/5002/jobs?filter=latest&per_page=100&page=1", "/actions/runs/5001/jobs?filter=latest&per_page=100&page=1"]);
  });
});

describe("when a branch became its head", () => {
  const layer = (activity: { status: number; body: unknown }, suites: string[] = ["2026-10-07T12:00:00Z", "2026-10-07T11:00:00Z"]) => {
    const sent: string[] = [];
    const warned: string[] = [];
    const fetchImpl = async (url: string) => {
      const path = url.replace("https://api.github.com/repos/o/r", "");
      sent.push(path);
      const [status, body] = path.startsWith("/activity") ? [activity.status, activity.body] : [200, { check_suites: suites.map((created_at) => ({ created_at })) }];
      return { status, ok: status < 300, headers: new Headers({ "x-ratelimit-remaining": "4000" }), text: async () => JSON.stringify(body) };
    };
    return { gh: restLayer("t", "o/r", { fetchImpl, wait: async () => {}, warn: (m: string) => void warned.push(m) }), sent, warned };
  };
  const push = (after: string, timestamp: string, activity_type = "force_push") => ({ after, timestamp, activity_type, ref: "refs/heads/fix/21" });

  it("reads the branch's latest push to the head, not the commit's first suite, when that push came later", async () => {
    const { gh, sent } = layer({ status: 200, body: [push("abc", "2026-10-08T00:05:00Z"), push("def", "2026-10-08T00:01:00Z", "push"), push("abc", "2026-10-07T11:00:00Z", "push")] });
    expect(await gh.headPushedAt("abc", "fix/21")).toBe("2026-10-08T00:05:00Z");
    expect(sent).toContain("/activity?ref=refs%2Fheads%2Ffix%2F21&per_page=100");
  });

  it("keeps the commit's first suite when it is the later, or the activity has no push to the head", async () => {
    expect(await layer({ status: 200, body: [push("abc", "2026-10-07T10:00:00Z", "push")] }).gh.headPushedAt("abc", "fix/21")).toBe("2026-10-07T11:00:00Z");
    expect(await layer({ status: 200, body: [push("def", "2026-10-08T00:05:00Z")] }).gh.headPushedAt("abc", "fix/21")).toBe("2026-10-07T11:00:00Z");
  });

  it("reads no activity for a head with no suite yet", async () => {
    const { gh, sent } = layer({ status: 200, body: [push("abc", "2026-10-08T00:05:00Z")] }, []);
    expect(await gh.headPushedAt("abc", "fix/21")).toBeNull();
    expect(sent.some((p) => p.startsWith("/activity"))).toBe(false);
  });

  it("falls back on the first suite, warning once, when the token may not read the activity; fails on another error", async () => {
    const { gh, warned } = layer({ status: 403, body: { message: "Resource not accessible by integration" } });
    expect(await gh.headPushedAt("abc", "fix/21")).toBe("2026-10-07T11:00:00Z");
    expect(await gh.headPushedAt("abc", "fix/21")).toBe("2026-10-07T11:00:00Z");
    expect(warned).toEqual([expect.stringMatching(/may not read the repository's activity \(Resource not accessible by integration\)/)]);
    await expect(layer({ status: 500, body: { message: "boom" } }).gh.headPushedAt("abc", "fix/21")).rejects.toThrow(/GET activity of fix\/21: HTTP 500/);
  });
});

describe("a green pull request run that is not the pull request's own", () => {
  /** A run of CI from a pull request event on `branch`, with these jobs (a fresh list, so it has a run of its own). */
  const prRunOf = (repo: ReturnType<typeof fakeRepo>, jobs: object[], branch: string, created_at = "2026-10-08T01:00:00Z") => {
    const list = [...jobs];
    repo.meta.set(list, { event: "pull_request", head_branch: branch, created_at });
    return list;
  };
  /** #21's own run is red; a writer opens a second pull request from its branch into an epic whose ci.yml passes it. */
  const sharedHead = (open = true) => {
    const repo = fakeRepo();
    repo.add(21);
    repo.runs.set("h21", prRunOf(repo, green, "fix-21", "2026-10-08T02:00:00Z"));
    repo.earlier.set("h21", [prRunOf(repo, red, "fix-21")]);
    repo.pulls.set(22, { ...repo.pulls.get(21)!, number: 22, base: "epic/x", labels: [], open });
    return repo;
  };

  it("does not land a lone pull request on a run of a second pull request from its head into another base", async () => {
    const repo = sharedHead();
    const r = await repo.run();
    expect(r.merged).toEqual([]);
    expect(repo.landed).toEqual([]);
    expect(r.log.join("\n")).toMatch(/#21: a green CI run on h21 is not its own \(#22 from the same head into another base ran it too\)/);
    expect(repo.comments.get(21)![0].body).toMatch(/Waiting: CI Success is red on its last commit/);
  });

  it("nor when that pull request was closed: its run stays on the commit", async () => {
    const repo = sharedHead(false);
    expect((await repo.run()).merged).toEqual([]);
    expect(repo.landed).toEqual([]);
  });

  it("nor when that pull request was moved to this base since, or closed at another head: it was open when the run was made", async () => {
    // Moved to dev, then closed: its base reads dev now, and its events hold the change.
    const moved = sharedHead(false);
    Object.assign(moved.pulls.get(22)!, { base: "dev", closedAt: "2026-10-08T02:30:00Z" });
    moved.events.set(22, [{ event: "base_ref_changed", created_at: "2026-10-08T02:20:00Z" }]);
    const r = await moved.run();
    expect(r.merged).toEqual([]);
    expect(moved.landed).toEqual([]);
    expect(moved.comments.get(21)![0].body).toMatch(/Waiting: CI Success is red on its last commit/);
    moved.earlier.delete("h21");
    await moved.run();
    expect(moved.comments.get(21)![0].body).toMatch(/#22 into `dev`, its base changed/);
    // Into the epic, closed after another push: its head reads another commit now.
    const pushed = sharedHead(false);
    Object.assign(pushed.pulls.get(22)!, { sha: "h21b", closedAt: "2026-10-08T02:30:00Z" });
    expect((await pushed.run()).merged).toEqual([]);
    expect(pushed.landed).toEqual([]);
    // GitHub moved it when its epic was deleted: the same.
    const auto = sharedHead(false);
    Object.assign(auto.pulls.get(22)!, { base: "dev", closedAt: "2026-10-08T02:30:00Z" });
    auto.events.set(22, [{ event: "automatic_base_change_succeeded", created_at: "2026-10-08T02:20:00Z" }]);
    expect((await auto.run()).merged).toEqual([]);
  });

  it("nor when that pull request's base change is past the events it reads: it counts as moved", async () => {
    const repo = sharedHead(false);
    Object.assign(repo.pulls.get(22)!, { base: "dev", closedAt: "2026-10-08T02:30:00Z" });
    repo.events.set(22, [...Array.from({ length: 1000 }, () => ({ event: "mentioned", created_at: "2026-10-08T00:10:00Z" })), { event: "base_ref_changed", created_at: "2026-10-08T02:20:00Z" }]);
    const r = await repo.run();
    expect(r.merged).toEqual([]);
    expect(repo.landed).toEqual([]);
    expect(r.log.join("\n")).toMatch(/#21: a green CI run on h21 is not its own \(#22 from the same head into another base ran it too\)/);
  });

  it("nor when its branch has more pull requests than it reads: one past them may be into another base", async () => {
    const repo = sharedHead(false);
    const sibling = repo.pulls.get(22)!;
    repo.pulls.delete(22);
    for (let n = 100; n < 1099; n++) repo.pulls.set(n, { ...sibling, number: n, base: "dev", closedAt: "2026-10-08T00:30:00Z" });
    repo.pulls.set(2000, { ...sibling, number: 2000 });
    const r = await repo.run();
    expect(r.merged).toEqual([]);
    expect(repo.landed).toEqual([]);
    expect(r.log.join("\n")).toMatch(/#21: a green CI run on h21 is not its own \(its branch has more pull requests than the train reads/);
    repo.earlier.delete("h21");
    await repo.run();
    expect(repo.comments.get(21)![0].body).toMatch(/Waiting: its branch has more pull requests than the train reads \(1000\)/);
  });

  it("reads a branch's pull requests as cut short when they fill every page (REST)", async () => {
    const pull = (number: number) => ({ number, title: "x", body: "", draft: false, head: { sha: "abc", ref: "fix-21", repo: { full_name: "o/r" } }, base: { ref: "dev" }, labels: [], created_at: "", state: "closed", closed_at: "" });
    const fetchImpl = async (url: string) => {
      const p = Number(url.match(/page=(\d+)/)![1]);
      return { status: 200, ok: true, headers: new Headers({ "x-ratelimit-remaining": "4000" }), text: async () => JSON.stringify(Array.from({ length: 100 }, (_, i) => pull(p * 100 + i))) };
    };
    const gh = restLayer("t", "o/r", { fetchImpl, wait: async () => {} });
    const read = await gh.headPulls("fix-21");
    expect(read).toHaveLength(1000);
    expect(read.truncated).toBe(true);
  });

  it("lands on its own run made after that pull request was closed, or before it was opened", async () => {
    const closed = sharedHead(false);
    Object.assign(closed.pulls.get(22)!, { createdAt: "2026-10-08T00:00:00Z", closedAt: "2026-10-08T01:00:00Z" });
    expect((await closed.run()).merged).toEqual([21]);
    // Closed only minutes before the run was made: the run may still be its, so it holds.
    const late = sharedHead(false);
    Object.assign(late.pulls.get(22)!, { createdAt: "2026-10-08T00:00:00Z", closedAt: "2026-10-08T01:55:00Z" });
    expect((await late.run()).merged).toEqual([]);
    const later = sharedHead();
    Object.assign(later.pulls.get(22)!, { createdAt: "2026-10-08T03:00:00Z" });
    expect((await later.run()).merged).toEqual([21]);
  });

  it("says why when no run of its own is left, so its author can start one", async () => {
    const repo = sharedHead();
    repo.earlier.delete("h21");
    expect((await repo.run()).merged).toEqual([]);
    expect(repo.comments.get(21)![0].body).toMatch(/Waiting: another pull request from its branch \(#22 into `epic\/x`\) ran CI on the same commit/);
  });

  it("pushes no fresh commit for one alone at the tip on its fast tier whose runs are not its own: its sibling runs that one too, so it goes the batch way", async () => {
    const repo = sharedHead();
    repo.earlier.delete("h21");
    repo.drafts.set("h21", fastGreen);
    const r = await repo.run();
    expect(repo.pushes).toEqual([]);
    expect(r.inFlight).toBe(repo.batch()!.number);
    expect(repo.members()).toEqual([21]);
    // A batch's CI is its own: it lands there, and #22's head stays where it was.
    repo.settle();
    expect((await repo.run()).merged).toEqual([21]);
    expect(repo.pulls.get(22)).toMatchObject({ open: true, sha: "h21" });
  });

  it("does not count a green pull request run from another branch on the same commit", async () => {
    const repo = fakeRepo();
    repo.add(21);
    repo.runs.set("h21", prRunOf(repo, green, "other", "2026-10-08T02:00:00Z"));
    repo.earlier.set("h21", [prRunOf(repo, red, "fix-21")]);
    const r = await repo.run();
    expect(r.merged).toEqual([]);
    expect(r.log.join("\n")).toMatch(/not its own \(it ran for `other`\)/);
  });

  it("does not count a green run from before its base was changed, and counts the next one", async () => {
    const repo = fakeRepo();
    repo.add(21);
    // Moved before it was queued (after, it leaves the line: see below).
    repo.runs.set("h21", prRunOf(repo, green, "fix-21", "2026-10-07T23:00:00Z"));
    repo.events.get(21)!.unshift({ event: "base_ref_changed", created_at: "2026-10-07T23:30:00Z" });
    expect((await repo.run()).merged).toEqual([]);
    expect(repo.comments.get(21)![0].body).toMatch(/Waiting: its green CI run on its last commit ran before its base was changed/);
    // Closed and reopened: a run against this base.
    repo.earlier.set("h21", [repo.runs.get("h21")!]);
    repo.runs.set("h21", prRunOf(repo, green, "fix-21", "2026-10-08T03:00:00Z"));
    expect((await repo.run()).merged).toEqual([21]);
  });

  it("does not count a green run from before GitHub changed its base, when its old base branch was deleted", async () => {
    for (const event of ["automatic_base_change_succeeded", "automatic_base_change_failed"]) {
      const repo = fakeRepo();
      repo.add(21);
      repo.runs.set("h21", prRunOf(repo, green, "fix-21", "2026-10-07T23:00:00Z"));
      repo.events.get(21)!.unshift({ event, created_at: "2026-10-07T23:30:00Z" });
      expect((await repo.run()).merged).toEqual([]);
      expect(repo.comments.get(21)![0].body).toMatch(/Waiting: its green CI run on its last commit ran before its base was changed/);
    }
  });

  it("takes out one whose base changed after it was queued: `queue` vouched for its diff against the old base", async () => {
    // Reviewed into epic/x (whose tip holds commits dev lacks), queued, flown alone there, then moved to dev: the same
    // head against dev also lands what the epic held, which nobody reviewed.
    const repo = fakeRepo();
    repo.add(7, { base: "epic/x", behind: true });
    await repo.run({ base: "epic/x" });
    const rebasedHead = repo.alone(7)!.sha;
    expect(repo.pulls.get(7)!.sha).toBe(rebasedHead);
    repo.pulls.get(7)!.base = "dev";
    repo.events.get(7)!.push({ event: "base_ref_changed", created_at: "2026-10-08T01:00:00Z" });
    repo.runs.set(rebasedHead, prRunOf(repo, green, "fix-7", "2026-10-08T02:00:00Z"));
    const pushes = repo.pushes.length;
    const r = await repo.run();
    expect(r.dropped).toEqual([7]);
    expect(r.log.join("\n")).toMatch(/DROP #7 \(base changed since it was queued\)/);
    expect(repo.pulls.get(7)!.labels).not.toContain(LABEL.queue);
    expect(repo.comments.get(7)!.at(-1)!.body).toMatch(/base of this pull request changed after it was queued/);
    expect(repo.pushes.length).toBe(pushes);
    expect(repo.batch()).toBeUndefined();
    expect(repo.landed).toEqual([]);
    // GitHub's own move (its old base deleted) is a new base too; one queued again after the move stays.
    for (const event of ["base_ref_changed", "automatic_base_change_succeeded", "automatic_base_change_failed"]) {
      const moved = fakeRepo();
      moved.add(21);
      moved.add(22);
      moved.events.get(21)!.push({ event, created_at: "2026-10-08T01:00:00Z" });
      moved.events.get(22)!.unshift({ event, created_at: "2026-10-07T23:00:00Z" });
      const m = await moved.run();
      expect(m.dropped).toEqual([21]);
      expect(moved.landed).toEqual(["#22"]);
    }
  });

  it("still lands on its own run: another pull request from its branch into the same base, a push's run", async () => {
    const repo = fakeRepo();
    repo.add(21);
    repo.runs.set("h21", prRunOf(repo, green, "fix-21"));
    repo.pulls.set(22, { ...repo.pulls.get(21)!, number: 22, labels: [] });
    expect((await repo.run()).merged).toEqual([21]);
    const push = fakeRepo();
    push.add(31);
    push.pulls.set(32, { ...push.pulls.get(31)!, number: 32, base: "epic/x", labels: [] });
    expect((await push.run()).merged).toEqual([31]); // a run of no pull request event runs the commit's own ci.yml
  });

  it("does not land a batch on a run of a pull request from the batch's branch into another base", async () => {
    const repo = fakeRepo();
    repo.add(31);
    repo.add(32);
    await repo.run();
    const b = repo.batch()!;
    expect(repo.members()).toEqual([31, 32]);
    repo.runs.set(b.sha, prRunOf(repo, green, b.branch, "2026-10-08T02:00:00Z"));
    repo.earlier.set(b.sha, [prRunOf(repo, red, b.branch)]);
    repo.pulls.set(23, { ...b, number: 23, base: "epic/x", body: "", labels: [] });
    const r = await repo.run();
    expect(repo.landed).toEqual([]);
    expect(r.log.join("\n")).toMatch(new RegExp(`#${b.number}: a green CI run on .* is not its own \\(#23 from the same head`));
    expect(r.log.join("\n")).toMatch(/BATCH #9000 \[#31 #32\] CI failure\nOPEN #9001 train: 1 into dev \(#31\)/);
  });

  it("is read over REST: a fork's pull request runs are left out, the run goes to `counts`, and the branch's pull requests are listed", async () => {
    const sent: string[] = [];
    const wf = (id: number, extra = {}) => ({ id, path: ".github/workflows/ci.yml", head_sha: "abc", repository: { full_name: "o/r" }, ...extra });
    const answers: Record<string, object> = {
      "/actions/workflows/ci.yml/runs?head_sha=abc&per_page=100": {
        workflow_runs: [wf(5001, { event: "pull_request", head_repository: { full_name: "o/r" } }), wf(5002, { event: "pull_request", head_repository: { full_name: "fork/r" } })],
      },
      "/actions/runs/5001/jobs?filter=latest&per_page=100&page=1": { jobs: red },
      "/actions/runs/5002/jobs?filter=latest&per_page=100&page=1": { jobs: green },
      "/pulls?state=all&head=o%3Afix-21&per_page=100&page=1": [{ number: 22, title: "x", body: "", draft: false, head: { sha: "abc", ref: "fix-21", repo: { full_name: "o/r" } }, base: { ref: "epic/x" }, labels: [], created_at: "", state: "closed", closed_at: "2026-10-08T00:00:00Z" }],
    };
    const fetchImpl = async (url: string) => {
      const path = url.replace("https://api.github.com/repos/o/r", "");
      sent.push(path);
      return { status: 200, ok: true, headers: new Headers({ "x-ratelimit-remaining": "4000" }), text: async () => JSON.stringify(answers[path] ?? {}) };
    };
    const gh = restLayer("t", "o/r", { fetchImpl, wait: async () => {} });
    const seen: number[] = [];
    expect(ciState(await gh.ciJobs("abc", (_jobs: object[], run: { id: number }) => (seen.push(run.id), true)))).toBe("failure");
    expect(seen).toEqual([5001]);
    expect(sent).not.toContain("/actions/runs/5002/jobs?filter=latest&per_page=100&page=1");
    expect((await gh.headPulls("fix-21")).map((p: { number: number; base: string; sha: string; open: boolean; closedAt: string }) => [p.number, p.base, p.sha, p.open, p.closedAt])).toEqual([[22, "epic/x", "abc", false, "2026-10-08T00:00:00Z"]]);
  });
});

describe("the fast tier on a commit", () => {
  it("reads the newest draft gate, and nothing else", () => {
    const gate = (status: string, conclusion: string | null, id = 1) => ({ name: "CI Success (draft)", status, conclusion, id });
    expect(draftState([gate("completed", "success")])).toBe("success");
    expect(draftState([gate("completed", "failure")])).toBe("failure");
    expect(draftState([gate("in_progress", null)])).toBe("pending");
    expect(draftState([gate("completed", "cancelled")])).toBe("none");
    expect(draftState([gate("completed", "failure", 1), gate("completed", "success", 2)])).toBe("success");
    expect(draftState([{ name: "CI Success", status: "completed", conclusion: "success", id: 3 }])).toBe("none");
    expect(draftState([])).toBe("none");
  });
});

describe("a cancelled CI run newer than one that ended on the same head", () => {
  const reply = (body: object) => ({ status: 200, ok: true, headers: new Headers({ "x-ratelimit-remaining": "4000" }), text: async () => JSON.stringify(body) });
  /** One of ci.yml's pull request runs on `sha` (from the branch fix-21), as GitHub lists it: green unless `extra` says. */
  const wf = (id: number, sha: string, extra: Record<string, unknown> = {}) => ({
    id,
    path: ".github/workflows/ci.yml",
    head_sha: sha,
    head_branch: "fix-21",
    event: "pull_request",
    created_at: "2026-11-06T00:10:45Z",
    status: "completed",
    conclusion: "success",
    repository: { full_name: "o/r" },
    head_repository: { full_name: "o/r" },
    ...extra,
  });
  /** A REST layer over recorded answers: each commit's runs (newest first, as GitHub lists them) and each run's jobs. */
  const layer = (runsOn: Record<string, object[]>, jobsOf: Record<number, object[]>) =>
    restLayer("t", "o/r", {
      wait: async () => {},
      fetchImpl: async (url: string) => {
        const path = url.replace("https://api.github.com/repos/o/r", "");
        const sha = /ci\.yml\/runs\?head_sha=(\w+)/.exec(path)?.[1];
        if (sha) return reply({ workflow_runs: runsOn[sha] ?? [] });
        const id = Number(/\/actions\/runs\/(\d+)\/jobs/.exec(path)?.[1]);
        return reply({ jobs: jobsOf[id] ?? [] });
      },
    });
  const job = (id: number, name: string, status: string, conclusion: string | null) => ({ id, name, status, conclusion, started_at: "2026-11-06T00:10:50Z", completed_at: "2026-11-06T00:22:00Z" });
  /** Leaving draft's second run, cancelled after 4 s: every job cancelled, the gate under ci.yml's unrendered name. */
  const cutShort = [job(201, "Changed paths", "completed", "cancelled"), job(202, "${{ needs.changes.outputs.draft == 'true' && 'CI Success (draft)' || 'CI Success' }}", "completed", "cancelled")];
  /** A green full run that skipped only what a change in packages/core turns off (Tauri Backend, Website, its browser checks). */
  const greenForCore = [
    job(101, "CI Success", "completed", "success"),
    ...["Changed paths", "Frontend lint and types", "Frontend tests (app)", "Frontend tests (packages 1/4)", "CLI on Linux ARM64", "Frontend builds", "Desktop media (macOS WKWebView)", "Desktop on macOS"].map((name, i) => job(110 + i, name, "completed", "success")),
    ...["Tauri Backend (apps/desktop)", "Website", "Website browser checks (${{ matrix.shard }}/4)", "Affected unit tests (draft)"].map((name, i) => job(130 + i, name, "completed", "skipped")),
  ];
  const failed = [job(301, "CI Success", "completed", "failure")];
  const going = [job(401, "Changed paths", "completed", "success"), job(402, "CI Success", "queued", null)];

  it("reads the green run before a cancelled one (the recorded case: two runs a second apart when it left draft), and the train lands it", async () => {
    const repo = fakeRepo();
    repo.add(21);
    repo.files.set(21, ["packages/core/src/x.ts"]);
    // The real REST layer reads CI, over GitHub's recorded answers: run 41939375958 (cancelled after 4 s) is the newer.
    const rest = layer(
      { h21: [wf(41939375958, "h21", { created_at: "2026-11-06T00:10:46Z", conclusion: "cancelled" }), wf(41939374808, "h21")] },
      { 41939375958: cutShort, 41939374808: greenForCore },
    );
    Object.assign(repo.gh, { ciJobs: rest.ciJobs, draftJobs: rest.draftJobs });
    const r = await repo.run();
    expect(r.log.join("\n")).not.toMatch(/does not count/);
    expect(repo.comments.get(21)?.map((c) => c.body).join("\n") ?? "").not.toMatch(/CI Success has not passed/);
    expect(r.merged).toEqual([21]);
    expect(repo.landed).toEqual(["#21"]);
  });

  it("tells a pull request in line what the run before a cancelled one says: red is red, and a run still going is waited for", async () => {
    const repo = fakeRepo();
    for (const n of [22, 23, 24]) repo.add(n);
    const rest = layer(
      {
        h22: [wf(32, "h22", { conclusion: "cancelled" }), wf(31, "h22", { conclusion: "failure" })],
        h23: [wf(34, "h23", { status: "in_progress", conclusion: null }), wf(33, "h23")],
        h24: [wf(35, "h24", { conclusion: "cancelled" })],
      },
      { 31: failed, 32: cutShort, 33: greenForCore, 34: going, 35: cutShort },
    );
    Object.assign(repo.gh, { ciJobs: rest.ciJobs, draftJobs: rest.draftJobs });
    await repo.run();
    expect(repo.comments.get(22)![0].body).toMatch(/Waiting: CI Success is red on its last commit/);
    expect(repo.comments.get(23)![0].body).toMatch(/Waiting: CI Success has not passed on its last commit yet/);
    expect(repo.comments.get(24)![0].body).toMatch(/Waiting: CI Success has not passed on its last commit yet/);
    expect(repo.landed).toEqual([]);
  });

  it("tells a pull request that changes a workflow, whose only full run was cancelled, to re-run CI", async () => {
    const repo = fakeRepo();
    repo.add(21);
    repo.files.set(21, [".github/workflows/e2e-full.yml"]);
    repo.drafts.set("h21", [job(501, "CI Success (draft)", "completed", "success")]);
    const rest = layer({ h21: [wf(35, "h21", { conclusion: "cancelled" })] }, { 35: cutShort });
    Object.assign(repo.gh, { ciJobs: rest.ciJobs });
    const r = await repo.run();
    expect(r.dropped).toEqual([]);
    expect(repo.landed).toEqual([]);
    expect(repo.comments.get(21)!.at(-1)!.body).toMatch(/it lands alone once CI Success has passed on its last commit, and no run there counts yet: its full run was cancelled; re-run CI on its last commit\. It keeps its place\.$/);
    // Only a cancelled run that is the newest and leaves nothing to count says so.
    const gh = layer(
      { a: [wf(2, "a", { conclusion: "cancelled" })], b: [wf(4, "b", { conclusion: "cancelled" }), wf(3, "b")], c: [], d: [wf(5, "d", { status: "in_progress", conclusion: null })], e: [wf(7, "e"), wf(6, "e", { conclusion: "cancelled" })] },
      { 2: cutShort, 3: greenForCore, 4: cutShort, 5: going, 6: cutShort, 7: greenForCore },
    );
    expect((await gh.ciJobs("a")).cancelled).toBe(true);
    expect(ciState(await gh.ciJobs("b"))).toBe("success");
    expect((await gh.ciJobs("b")).cancelled).toBeUndefined();
    expect((await gh.ciJobs("c")).cancelled).toBeUndefined();
    expect((await gh.ciJobs("d")).cancelled).toBeUndefined();
    // A newer run that ran, green but not counted (`counts`), is what to fix, not the cancelled one under it.
    expect((await gh.ciJobs("e", () => false)).cancelled).toBeUndefined();
  });

  it("decides by the newest run that ended or is still going: red over green, red under a cancelled one, pending over green", async () => {
    const gh = layer(
      {
        // A failure newer than a success: red.
        a: [wf(3, "a"), wf(2, "a")],
        // A cancelled run newer than a failure: still red.
        b: [wf(5, "b", { conclusion: "cancelled" }), wf(4, "b")],
        // Only a cancelled run: nothing, never green.
        c: [wf(6, "c", { conclusion: "cancelled" })],
        // A run still going newer than a green one: it may yet end red, so it is waited for.
        d: [wf(8, "d", { status: "in_progress", conclusion: null }), wf(7, "d")],
        // A cancelled run whose other jobs still run (a re-run starting): pending, as before.
        e: [wf(10, "e", { status: "in_progress", conclusion: null }), wf(9, "e")],
        // Two cancelled runs over a green one: the green one.
        f: [wf(13, "f", { conclusion: "cancelled" }), wf(12, "f", { conclusion: "cancelled" }), wf(11, "f")],
      },
      { 2: greenForCore, 3: failed, 4: failed, 5: cutShort, 6: cutShort, 7: greenForCore, 8: going, 9: greenForCore, 10: [job(501, "CI Success", "completed", "cancelled"), job(502, "Changed paths", "in_progress", null)], 11: greenForCore, 12: cutShort, 13: [] },
    );
    expect(ciState(await gh.ciJobs("a"))).toBe("failure");
    expect(ciState(await gh.ciJobs("b"))).toBe("failure");
    expect(ciState(await gh.ciJobs("c"))).toBe("none");
    expect(ciState(await gh.ciJobs("d"))).toBe("pending");
    expect(ciState(await gh.ciJobs("e"))).toBe("pending");
    expect(ciState(await gh.ciJobs("f"))).toBe("success");
    // A cancelled run is never handed to `counts`: a green run that does not count still passes to the run before it.
    const asked: number[] = [];
    expect(ciState(await gh.ciJobs("f", (_jobs: object[], run: { id: number }) => (asked.push(run.id), false)))).toBe("none");
    expect(asked).toEqual([11]);
  });

  it("reads the fast tier past a draft gate that was cancelled, and waits for one still going", async () => {
    const draftGate = (id: number, status: string, conclusion: string | null) => [job(id, "CI Success (draft)", status, conclusion)];
    const gh = layer(
      {
        a: [wf(22, "a", { conclusion: "cancelled" }), wf(21, "a")],
        b: [wf(24, "b", { status: "in_progress", conclusion: null }), wf(23, "b")],
        c: [wf(26, "c", { conclusion: "cancelled" }), wf(25, "c", { conclusion: "failure" })],
        d: [wf(27, "d", { conclusion: "cancelled" })],
      },
      { 21: draftGate(1, "completed", "success"), 22: draftGate(2, "completed", "cancelled"), 23: draftGate(3, "completed", "success"), 24: draftGate(4, "in_progress", null), 25: draftGate(5, "completed", "failure"), 26: draftGate(6, "completed", "cancelled"), 27: draftGate(7, "completed", "cancelled") },
    );
    expect(draftState(await gh.draftJobs("a"))).toBe("success");
    expect(draftState(await gh.draftJobs("b"))).toBe("pending");
    expect(draftState(await gh.draftJobs("c"))).toBe("failure");
    expect(draftState(await gh.draftJobs("d"))).toBe("none");
  });
});

describe("the bases with a train", () => {
  it("are dev and epic branches with a queued pull request or an open batch", () => {
    const pr = (base: string, labels: string[] = [], body = "", branch = "fix", fork = false) => ({ base, labels, body, branch, fork });
    const batch = batchBody("epic/apps-1.2", "abc", "b1", [], []);
    const pulls = [pr("dev", [LABEL.queue]), pr("dev", [LABEL.queue]), pr("epic/apps-1.2", [], batch, "batch/epic/apps-1.2-1"), pr("epic/x"), pr("main", [LABEL.queue]), pr("dev")];
    expect(trainBases(pulls)).toEqual(["dev", "epic/apps-1.2"]);
    expect(trainBases([pr("dev", ["bug"])])).toEqual([]);
    // queue:priority alone is in the line: the base has a train to run (three green fixes waited 8 h without it).
    expect(trainBases([pr("dev", [LABEL.priority])])).toEqual(["dev"]);
    // Only bases tick accepts, so a strange epic name never turns the workflow red; a forged batch names no base.
    expect(trainBases([pr("epic/a/b", [LABEL.queue]), pr("epic/z", [], batchBody("epic/z", "a", "b", [], []), "batch/epic/z-1", true)])).toEqual([]);
  });

  it("woken by a CI run are only those where its commit is the head of a queued pull request or of a batch", () => {
    const a = "a".repeat(40), b = "b".repeat(40), c = "c".repeat(40), d = "d".repeat(40);
    const pr = (base: string, sha: string, labels: string[] = [], body = "", branch = "fix") => ({ base, sha, labels, body, branch, fork: false });
    const pulls = [pr("dev", a, [LABEL.queue]), pr("dev", b), pr("epic/x", c, [], batchBody("epic/x", "abc", c, [], []), "batch/epic/x-1"), pr("epic/y", d, [LABEL.priority])];
    // No CI run woke it (the schedule, a label, a push, by hand): every base with a train, as before.
    expect(trainBases(pulls)).toEqual(["dev", "epic/x", "epic/y"]);
    // The head of a queued pull request, and of a batch: its base's train alone.
    expect(trainBases(pulls, a)).toEqual(["dev"]);
    expect(trainBases(pulls, c)).toEqual(["epic/x"]);
    expect(trainBases(pulls, d)).toEqual(["epic/y"]);
    // A pull request not in line (a draft still worked on, a ready one before `queue`), and a commit that heads none
    // (the head a queued one had before a push): no train can do anything with that run.
    expect(trainBases(pulls, b)).toEqual([]);
    expect(trainBases(pulls, "e".repeat(40))).toEqual([]);
    // The same commit at the head of two pull requests (a fork of a queued branch): the base of the queued one.
    expect(trainBases([...pulls, pr("epic/y", a)], a)).toEqual(["dev"]);
    // Not a commit (the workflow gave nothing, or something else): every base, never none by mistake.
    expect(trainBases(pulls, "")).toEqual(["dev", "epic/x", "epic/y"]);
    expect(trainBases(pulls, "abc")).toEqual(["dev", "epic/x", "epic/y"]);
  });

  it("woken by a CI run are read from the open pull requests' heads as GitHub lists them", async () => {
    const queued = "1".repeat(40), draft = "2".repeat(40);
    const open = (number: number, sha: string, labels: string[]) => ({ number, title: "t", body: "", draft: false, head: { sha, ref: `fix-${number}`, repo: { full_name: "o/r" } }, labels: labels.map((name) => ({ name })), created_at: "2026-10-12T00:00:00Z", base: { ref: "dev" } });
    const gh = restLayer("t", "o/r", { fetchImpl: async () => ({ status: 200, ok: true, headers: new Headers({ "x-ratelimit-remaining": "4000" }), text: async () => JSON.stringify([open(1, queued, [LABEL.queue]), open(2, draft, [])]) }), wait: async () => {} });
    const pulls = await gh.pulls();
    expect(trainBases(pulls, queued)).toEqual(["dev"]);
    expect(trainBases(pulls, draft)).toEqual([]);
  });

  // A run that waits in the `bases` job's group is replaced by the next one that joins it (merge-queue.yml): that one
  // serves it too, so a queued pull request's CI ending is never lost to a draft's CI ending just after it.
  it("woken by a CI run are also those of the runs it replaced while they waited", async () => {
    const a = "a".repeat(40), b = "b".repeat(40), c = "c".repeat(40), d = "d".repeat(40);
    const pr = (base: string, sha: string, labels: string[] = []) => ({ base, sha, labels, body: "", branch: "fix", fork: false });
    const pulls = [pr("dev", a, [LABEL.queue]), pr("dev", b), pr("epic/x", c, [LABEL.queue]), pr("epic/y", d, [LABEL.queue])];
    const ci = (id: number, head: string, conclusion: string | null) => ({ id, conclusion, display_title: `Merge queue: CI ended on ${head}` });
    const run = (id: number, display_title: string, conclusion: string | null) => ({ id, conclusion, display_title });
    // Each cancelled one waited: its bases job was cancelled before it started.
    const waited = async () => [{ name: "Bases with a train", status: "completed", conclusion: "cancelled", steps: [] }];
    // Newest first, as GitHub lists them: 9 runs now; 8 (a draft's CI, after 7) and 6 (the queued pull request's CI)
    // waited and were replaced; 7 was the train's own label (all skipped); 5 ran; 4 waited before 5 ran and is served.
    const runs = [run(10, "Merge queue", null), ci(9, b, null), ci(8, b, "cancelled"), run(7, "fix: x", "skipped"), ci(6, a, "cancelled"), ci(5, d, "success"), ci(4, c, "cancelled")];
    expect(await missedWakes(runs, 9, waited)).toEqual([b, a]);
    expect(trainBases(pulls, [b, ...(await missedWakes(runs, 9, waited))!])).toEqual(["dev"]);
    // Before: the draft's CI alone, so no train ran until the schedule.
    expect(trainBases(pulls, b)).toEqual([]);
    // Nothing replaced (the one before ran, or is running), and a run not on the page: its own head alone.
    expect(await missedWakes(runs, 6, waited)).toEqual([]);
    expect(await missedWakes([ci(2, a, null), ci(1, b, null)], 2, waited)).toEqual([]);
    expect(await missedWakes(runs, 11, waited)).toEqual([]);
    expect(trainBases(pulls, [b])).toEqual([]);
    // A replaced run that was not woken by CI (a `queue` label, a person's push, the schedule): every base.
    const label = [ci(3, b, null), run(2, "perf(chat): rows", "cancelled"), ci(1, a, "success")];
    expect(await missedWakes(label, 3, waited)).toBeNull();
    expect(trainBases(pulls, null)).toEqual(["dev", "epic/x", "epic/y"]);
    // A name that only looks like a head is no head.
    expect(await missedWakes([ci(2, b, null), run(1, "Merge queue: CI ended on abc", "cancelled")], 2, waited)).toBeNull();
  });

  // A run whose bases job ran but whose train job was replaced in its base's own group ends `cancelled` too: it was
  // served, so the walk stops there, and the `queue` label run before it never makes this one wake every base.
  it("woken by a CI run stop at a cancelled run whose bases job ran", async () => {
    const a = "a".repeat(40), b = "b".repeat(40), e = "e".repeat(40);
    const pr = (base: string, sha: string, labels: string[] = []) => ({ base, sha, labels, body: "", branch: "fix", fork: false });
    const pulls = [pr("dev", a, [LABEL.queue]), pr("dev", b), pr("epic/x", "c".repeat(40), [LABEL.queue]), pr("epic/y", e, [LABEL.queue])];
    const ci = (id: number, head: string, conclusion: string | null) => ({ id, conclusion, display_title: `Merge queue: CI ended on ${head}` });
    const job = (name: string, conclusion: string, steps: { name: string; conclusion: string }[] = []) => ({ name, status: "completed", conclusion, steps });
    const waited = [job("Bases with a train", "cancelled"), job("Train into ${{ matrix.base }}", "cancelled")];
    const listed = [job("Bases with a train", "success", [{ name: "List the bases", conclusion: "success" }]), job("Train into epic/y", "cancelled")];
    const jobs: Record<number, ReturnType<typeof job>[]> = { 8: waited, 7: listed, 6: listed };
    const asked: number[] = [];
    const jobsOf = async (id: number) => (asked.push(id), jobs[id] ?? []);
    // Newest first: 9 lists now; 8 waited and was replaced; 7 listed epic/y and its train job was replaced in
    // `merge-train-epic/y`; 6 (a `queue` label) the same; 5 ran.
    const runs = [ci(9, b, null), ci(8, a, "cancelled"), ci(7, e, "cancelled"), { id: 6, conclusion: "cancelled", display_title: "fix: x" }, ci(5, e, "success")];
    expect(await missedWakes(runs, 9, jobsOf)).toEqual([a]);
    expect(trainBases(pulls, [b, a])).toEqual(["dev"]);
    expect(asked).toEqual([8, 7]);
    // A run whose jobs could not be told (none listed) counts as one that waited: no wake is lost.
    expect(await missedWakes([ci(3, b, null), ci(2, a, "cancelled"), ci(1, e, "success")], 3, async () => [])).toEqual([a]);
    // A bases job cancelled after it started (by hand, or its time ran out) listed nothing: that wake is served here.
    const cut = [job("Bases with a train", "cancelled", [{ name: "List the bases", conclusion: "cancelled" }])];
    expect(await missedWakes([ci(3, b, null), ci(2, a, "cancelled"), ci(1, e, "success")], 3, async () => cut)).toEqual([a]);
  });

  // A red batch (or lone pull request) is held while CI Success on the base's tip still runs, and only that CI ending
  // moves it: CI on a push to the base woke nothing, so it waited for the schedule (20 to 64 minutes apart).
  it("woken by CI on a push to a base are that base, while the commit is its tip and the base has a train", () => {
    const a = "a".repeat(40), tip = "1".repeat(40), old = "2".repeat(40), epicTip = "3".repeat(40);
    const pr = (base: string, sha: string, labels: string[] = []) => ({ base, sha, labels, body: "", branch: "fix", fork: false });
    const pulls = [pr("dev", a, [LABEL.queue]), pr("epic/x", "c".repeat(40), [LABEL.queue])];
    const tips = { dev: tip, "epic/x": epicTip };
    expect(trainBases(pulls, tip, tips)).toEqual(["dev"]);
    expect(trainBases(pulls, epicTip, tips)).toEqual(["epic/x"]);
    // A commit the base has moved past: a newer push's CI (or a push's own run of the train) serves the tip.
    expect(trainBases(pulls, old, tips)).toEqual([]);
    // A base with no train: nothing to hold, nothing to run.
    expect(trainBases([pr("epic/x", "c".repeat(40), [LABEL.queue])], tip, tips)).toEqual([]);
    // With the tips unread (or a base whose tip is not known), a base's commit wakes nothing, as before.
    expect(trainBases(pulls, tip)).toEqual([]);
    expect(trainBases(pulls, [old, tip], tips)).toEqual(["dev"]);
  });

  /** The workflow's view of `repo` for --list-bases: every open pull request, and this run alone among its runs. */
  const listing = (repo: ReturnType<typeof fakeRepo>) => {
    const reads: string[] = [];
    const gh = {
      ...repo.gh,
      pulls: async () => [...repo.pulls.values()].filter((p) => p.open).map((p) => ({ ...p, labels: [...p.labels] })),
      queueRuns: async () => [{ id: 7, conclusion: null, display_title: "Merge queue: CI ended on x" }],
      runJobs: async () => [],
      branchSha: async (base: string) => (reads.push(base), repo.gh.branchSha(base)),
    };
    return { gh, reads };
  };
  const DEV = "d".repeat(40);

  it("woken by dev's own CI ending: a red batch held while it ran goes on at once", async () => {
    const repo = fakeRepo();
    repo.tips.dev = DEV;
    for (const n of [11, 12]) repo.add(n);
    await repo.run();
    repo.runs.set(DEV, running);
    repo.settle([11, 12]);
    expect((await repo.run()).log.join("\n")).toMatch(/HOLD #9000: .*itself is still running/);
    // dev's CI ends green: its run wakes the workflow, which lists dev, and the train blames the batch's own red.
    repo.runs.set(DEV, green);
    const { gh, reads } = listing(repo);
    expect(await listBases(gh, DEV, 7)).toEqual(["dev"]);
    expect(reads).toEqual(["dev"]);
    const r = await repo.run();
    expect(r.log.join("\n")).not.toMatch(/HOLD/);
    expect(repo.members()).toEqual([11]);
    // Ended red: listed too; the train then says the hold is for dev's red, not its CI still running.
    const pending = fakeRepo();
    pending.tips.dev = DEV;
    for (const n of [11, 12]) pending.add(n);
    await pending.run();
    pending.runs.set(DEV, running);
    pending.settle([11, 12]);
    await pending.run();
    pending.runs.set(DEV, red);
    expect(await listBases(listing(pending).gh, DEV, 7)).toEqual(["dev"]);
    expect((await pending.run()).log.join("\n")).toMatch(/HOLD #9000: .*itself is red/);
  });

  it("woken by dev's own CI ending: a lone pull request held while it ran goes on at once", async () => {
    const repo = fakeRepo();
    repo.tips.dev = DEV;
    repo.add(11, { behind: true });
    await repo.run();
    repo.runs.set(DEV, running);
    repo.settle([11]);
    expect((await repo.run()).log.join("\n")).toMatch(/HOLD #11: .*itself is still running/);
    repo.runs.set(DEV, green);
    expect(await listBases(listing(repo).gh, DEV, 7)).toEqual(["dev"]);
    const first = repo.pulls.get(11)!.sha;
    const r = await repo.run();
    expect(r.log.join("\n")).not.toMatch(/HOLD/);
    // Its one more run on a fresh rebase, as for any lone pull request red on a green base.
    expect(repo.pulls.get(11)!.sha).not.toBe(first);
    expect(repo.alone(11)).toMatchObject({ retried: true });
  });

  it("woken by a pull request's CI are as before: dev's tip is read, and lists dev once at most", async () => {
    const repo = fakeRepo();
    repo.tips.dev = DEV;
    repo.add(11);
    repo.pulls.set(20, { number: 20, title: "draft", body: "", draft: true, sha: "e".repeat(40), branch: "wip", fork: false, labels: [], createdAt: "", open: true, base: "dev" });
    const queued = "f".repeat(40);
    repo.pulls.get(11)!.sha = queued;
    // A draft's CI, or any commit that heads nothing in line and is no base's tip: no train.
    expect(await listBases(listing(repo).gh, "e".repeat(40), 7)).toEqual([]);
    expect(await listBases(listing(repo).gh, "0".repeat(40), 7)).toEqual([]);
    // A queued one's CI: dev, once, even when a replaced wake was dev's own CI.
    expect(await listBases(listing(repo).gh, queued, 7)).toEqual(["dev"]);
    expect(trainBases([...repo.pulls.values()], [queued, DEV], { dev: DEV })).toEqual(["dev"]);
    // Not woken by CI (the schedule, a label, a push, by hand): every base with a train, and no tip is read.
    const { gh, reads } = listing(repo);
    expect(await listBases(gh, undefined, 7)).toEqual(["dev"]);
    expect(await listBases(gh, "", 7)).toEqual(["dev"]);
    expect(reads).toEqual([]);
  });

  it("on a Mac are dev and every epic branch, queued or not, with no queue app", async () => {
    const refs = ["refs/heads/epic/x", "refs/heads/epic/apps-1.2", "refs/heads/epic/a/b"].map((ref) => ({ ref }));
    const gh = restLayer("t", "o/r", { fetchImpl: async () => ({ status: 200, ok: true, headers: new Headers({ "x-ratelimit-remaining": "4000" }), text: async () => JSON.stringify(refs) }), wait: async () => {} });
    expect(await localBases(gh)).toEqual(["dev", "epic/apps-1.2", "epic/x"]);
    expect(await localBases({ epicBranches: async () => [] })).toEqual(["dev"]);
  });
});

describe("GitHub over REST", () => {
  const reply = (status: number, body: object | string, headers: Record<string, string> = {}) => ({
    status,
    ok: status < 300,
    headers: new Headers({ "x-ratelimit-remaining": "4000", ...headers }),
    text: async () => (typeof body === "string" ? body : JSON.stringify(body)),
  });

  it("retries a request that failed to connect, and a secondary rate limit", async () => {
    let calls = 0;
    const answers = [reply(403, { message: "secondary rate limit" }, { "retry-after": "3" }), reply(200, { object: { sha: "abc" } })];
    const waits: number[] = [];
    const fetchImpl = async () => {
      if (++calls === 1) throw new TypeError("fetch failed");
      return answers.shift();
    };
    const gh = restLayer("t", "o/r", { fetchImpl, wait: async (ms: number) => void waits.push(ms) });
    expect(await gh.branchSha("dev")).toBe("abc");
    expect(waits).toEqual([5000, 3000]);
    const down = restLayer("t", "o/r", { fetchImpl: async () => Promise.reject(new TypeError("fetch failed")), wait: async () => {} });
    await expect(down.branchSha("dev")).rejects.toThrow(/fetch failed/);
  });

  it("retries a 502 and a rate-limited 403 with backoff, then answers", async () => {
    const answers = [reply(502, "<html>bad gateway</html>"), reply(403, { message: "rate" }, { "x-ratelimit-remaining": "0", "retry-after": "7" }), reply(200, { object: { sha: "abc" } })];
    const waits: number[] = [];
    const gh = restLayer("t", "o/r", { budget: 0, fetchImpl: async () => answers.shift(), wait: async (ms: number) => void waits.push(ms) });
    expect(await gh.branchSha("dev")).toBe("abc");
    expect(waits).toEqual([5000, 7000]);
  });

  it("reads who last wrote each comment in one GraphQL request: the editor, else the author, a bot by its REST login", async () => {
    const sent: { url: string; body: { query: string; variables: { ids: string[] } } }[] = [];
    const nodes = [
      { id: "IC_1", author: { __typename: "Bot", login: "queue-app" }, editor: null },
      { id: "IC_2", author: { __typename: "Bot", login: "queue-app" }, editor: { __typename: "User", login: "admin" } },
      { id: "IC_3", author: { __typename: "Bot", login: "queue-app" }, editor: { __typename: "Bot", login: "queue-app" } },
      { id: "IC_4", author: null, editor: null }, // its author's account is gone
      { id: "IC_5", author: { __typename: "Bot", login: "queue-app" }, editor: null, lastEditedAt: "2026-10-08T00:00:00Z" }, // its editor's account is gone
      null, // deleted since it was listed
    ];
    const errors = [{ type: "NOT_FOUND", message: "Could not resolve to a node with the global id of 'IC_6'" }];
    const fetchImpl = async (url: string, init: { body: string }) => (sent.push({ url, body: JSON.parse(init.body) }), reply(200, { data: { nodes }, errors }));
    const gh = restLayer("t", "o/r", { fetchImpl, wait: async () => {} });
    expect(await gh.lastEditors([])).toEqual(new Map());
    expect(sent).toEqual([]); // nothing to ask, nothing asked
    const editors = await gh.lastEditors(["IC_1", "IC_2", "IC_3", "IC_4", "IC_5", "IC_6"]);
    expect(editors).toEqual(new Map([["IC_1", "queue-app[bot]"], ["IC_2", "admin"], ["IC_3", "queue-app[bot]"]]));
    expect(sent).toHaveLength(1);
    expect(sent[0].url).toBe("https://api.github.com/graphql");
    expect(sent[0].body.variables.ids).toEqual(["IC_1", "IC_2", "IC_3", "IC_4", "IC_5", "IC_6"]);
    // A pull request's body too, by the same fields.
    expect(sent[0].body.query).toMatch(/\.\.\. on PullRequest \{ id author \{ __typename login \} editor \{ __typename login \} lastEditedAt \}/);
    const failing = restLayer("t", "o/r", { fetchImpl: async () => reply(200, { errors: [{ message: "Something went wrong" }] }), wait: async () => {} });
    await expect(failing.lastEditors(["IC_1"])).rejects.toThrow(/Something went wrong/);
  });

  it("keeps the status of an HTML error page readable once retries run out", async () => {
    const gh = restLayer("t", "o/r", { fetchImpl: async () => reply(502, "<html>bad gateway</html>"), wait: async () => {} });
    await expect(gh.branchSha("dev")).rejects.toThrow(/HTTP 502 <html>bad gateway/);
  });

  it("reads the repository's newest events in one request: each one's pull request, label and who did it", async () => {
    const urls: string[] = [];
    const listed = [
      { event: "unlabeled", label: { name: "queue" }, actor: { login: "reviewer" }, issue: { number: 7, pull_request: {} }, created_at: "2026-12-06T04:10:51Z" },
      { event: "closed", actor: { login: "queue-app[bot]" }, issue: { number: 8 }, created_at: "2026-12-06T04:00:00Z" },
    ];
    const fetchImpl = async (url: string) => (urls.push(url), reply(200, listed));
    const gh = restLayer("t", "o/r", { fetchImpl, wait: async () => {} });
    expect(await gh.recentEvents()).toEqual([
      { number: 7, event: "unlabeled", label: "queue", actor: "reviewer", created_at: "2026-12-06T04:10:51Z" },
      { number: 8, event: "closed", label: undefined, actor: "queue-app[bot]", created_at: "2026-12-06T04:00:00Z" },
    ]);
    expect(urls).toEqual(["https://api.github.com/repos/o/r/issues/events?per_page=100"]);
  });

  it("keeps a pull request's mergeable state as GitHub answers it for one pull request", async () => {
    const one = { number: 7, title: "t", body: "", draft: false, head: { sha: "abc", ref: "fix-7", repo: { full_name: "o/r" } }, labels: [], created_at: "", state: "open", base: { ref: "dev" }, user: { login: "a" }, merged: false };
    const answers = [reply(200, { ...one, mergeable_state: "dirty" }), reply(200, [one])];
    const gh = restLayer("t", "o/r", { fetchImpl: async () => answers.shift(), wait: async () => {} });
    expect(await gh.pull(7)).toMatchObject({ number: 7, mergeState: "dirty", merged: false });
    expect((await gh.pulls("dev"))[0].mergeState).toBeUndefined(); // a list leaves it out
  });

  it("asks for a squash merge at a head with a title and a message, and reads back what GitHub made", async () => {
    const sent: { method: string; url: string; body: unknown }[] = [];
    const answers = [
      reply(200, { sha: "new1", merged: true, message: "Pull Request successfully merged" }),
      reply(409, { message: "Head branch was modified. Review and try the merge again." }),
      reply(200, [{ commit: { message: "one\n\nbody" } }, { commit: { message: "two" } }]),
      reply(200, { sha: "new1", commit: { tree: { sha: "t1" }, verification: { verified: true, reason: "valid" } } }),
      reply(200, { sha: "old1", commit: { tree: { sha: "t0" }, verification: { verified: false, reason: "unsigned" } } }),
      reply(200, { sha: "b9", merged: true }),
    ];
    const fetchImpl = async (url: string, init: { method: string; body?: string }) => {
      sent.push({ method: init.method, url: url.replace("https://api.github.com/repos/o/r", ""), body: init.body ? JSON.parse(init.body) : undefined });
      return answers.shift();
    };
    const gh = restLayer("t", "o/r", { fetchImpl, wait: async () => {} });
    expect(await gh.squash(7, "abc", "fix: x (#7)", "* one\n* two")).toEqual({ ok: true, status: 200, sha: "new1", message: "HTTP 200 Pull Request successfully merged" });
    expect(await gh.squash(8, "def", "fix: y (#8)", "* one")).toEqual({ ok: false, status: 409, sha: undefined, message: "HTTP 409 Head branch was modified. Review and try the merge again." });
    expect(squashMessage({ title: "fix: x", number: 7 }, await gh.pullCommits(7))).toEqual({ title: "fix: x (#7)", message: "* one\n* two" });
    expect(await gh.commit("new1")).toEqual({ verified: true, reason: "valid", tree: "t1" });
    expect(await gh.commit("old1")).toEqual({ verified: false, reason: "unsigned", tree: "t0" });
    await gh.merge(9000, "b1"); // a batch: the rebase merge, as before
    expect(sent).toEqual([
      { method: "PUT", url: "/pulls/7/merge", body: { merge_method: "squash", sha: "abc", commit_title: "fix: x (#7)", commit_message: "* one\n* two" } },
      { method: "PUT", url: "/pulls/8/merge", body: { merge_method: "squash", sha: "def", commit_title: "fix: y (#8)", commit_message: "* one" } },
      { method: "GET", url: "/pulls/7/commits?per_page=100&page=1", body: undefined },
      { method: "GET", url: "/commits/new1", body: undefined },
      { method: "GET", url: "/commits/old1", body: undefined },
      { method: "PUT", url: "/pulls/9000/merge", body: { merge_method: "rebase", sha: "b1" } },
    ]);
  });

  it("reads CI from the jobs of ci.yml's own run, never from check runs a workflow can post", async () => {
    const sent: string[] = [];
    const ciYml = { id: 41, path: ".github/workflows/ci.yml", head_sha: "abc", repository: { full_name: "o/r" } };
    const forge = { id: 42, path: ".github/workflows/forge.yml", head_sha: "abc", repository: { full_name: "o/r" } };
    const gate = (id: number, conclusion: string, started_at: string) => ({ id, name: "CI Success", status: "completed", conclusion, started_at });
    const answers: Record<string, object> = {
      "/actions/workflows/ci.yml/runs?head_sha=abc&per_page=100": { workflow_runs: [ciYml, forge] },
      "/actions/runs/41/jobs?filter=latest&per_page=100&page=1": { total_count: 1, jobs: [gate(7, "failure", "2026-10-09T00:30:00Z")] },
      "/actions/workflows/ci.yml/runs?head_sha=def&per_page=100": { workflow_runs: [] },
      "/commits/abc/check-runs?filter=latest&per_page=100&page=1": { check_runs: [gate(9, "success", "2099-01-01T00:00:00Z")] },
    };
    const fetchImpl = async (url: string) => {
      const path = url.replace("https://api.github.com/repos/o/r", "");
      sent.push(path);
      return reply(200, answers[path] ?? {});
    };
    const gh = restLayer("t", "o/r", { fetchImpl, wait: async () => {} });
    expect(ciState(await gh.ciJobs("abc"))).toBe("failure");
    expect(await gh.ciJobs("def")).toEqual([]);
    expect(sent.some((p) => p.includes("check-runs"))).toBe(false);
  });

  it("finds CI's own run behind pages of runs pull requests from forks made on the same commit", async () => {
    const sent: string[] = [];
    const wf = (id: number, extra = {}) => ({ id, path: ".github/workflows/ci.yml", head_sha: "abc", repository: { full_name: "o/r" }, event: "pull_request", head_repository: { full_name: "o/r" }, status: "completed", ...extra });
    // Newest first: 150 runs of fork pull requests at the batch's head, then the batch's own green run 1000.
    const runs = [...Array.from({ length: 150 }, (_, i) => wf(2150 - i, { head_repository: { full_name: "fork/r" }, head_branch: "fix-1", status: "in_progress" })), wf(1000)];
    const fetchImpl = async (url: string, init: { method: string }) => {
      const path = url.replace("https://api.github.com/repos/o/r", "");
      sent.push(`${init.method} ${path}`);
      if (init.method === "POST") return reply(202, {});
      if (path.startsWith("/actions/runs/1000/jobs")) return reply(200, { jobs: [{ id: 7, name: "CI Success", status: "completed", conclusion: "success" }] });
      const page = Number(/&page=(\d+)/.exec(path)?.[1] ?? 1);
      return reply(200, { workflow_runs: runs.slice((page - 1) * 100, page * 100) });
    };
    const gh = restLayer("t", "o/r", { fetchImpl, wait: async () => {} });
    expect(ciState(await gh.ciJobs("abc"))).toBe("success");
    expect(sent.filter((s) => s.includes("ci.yml/runs"))).toEqual(["GET /actions/workflows/ci.yml/runs?head_sha=abc&per_page=100", "GET /actions/workflows/ci.yml/runs?head_sha=abc&per_page=100&page=2"]);
    // The cancel never touches a fork's runs, however many pages they take, even from a branch of the same name.
    expect(await gh.cancelCi("abc", "fix-1")).toEqual({ cancelled: [] });
    expect(sent.filter((s) => s.startsWith("POST"))).toEqual([]);
  });

  it("finds CI's own run behind more runs of forks' pull requests than GitHub lists, by its author or its push", async () => {
    const sent: string[] = [];
    const wf = (id: number, extra = {}) => ({ id, path: ".github/workflows/ci.yml", head_sha: "abc", repository: { full_name: "o/r" }, event: "pull_request", head_repository: { full_name: "o/r" }, actor: { login: "train[bot]" }, status: "completed", ...extra });
    // Newest first: 1000 runs of fork pull requests (all GitHub lists for one commit), then the batch's own green run 7
    // and dev's push run 6 on the same commit.
    const forks = Array.from({ length: 1000 }, (_, i) => wf(3000 - i, { head_repository: { full_name: "fork/r" }, actor: { login: "x" }, status: "in_progress" }));
    const runs = [...forks, wf(7, { status: "in_progress", head_branch: "batch/dev-1" }), wf(6, { event: "push", head_branch: "dev", actor: { login: "someone" } })];
    const fetchImpl = async (url: string, init: { method: string }) => {
      const path = url.replace("https://api.github.com/repos/o/r", "");
      sent.push(`${init.method} ${path}`);
      if (init.method === "POST") return reply(202, {});
      if (/\/actions\/runs\/[67]\/jobs/.test(path)) return reply(200, { jobs: [{ id: 7, name: "CI Success", status: "completed", conclusion: "success" }] });
      const q = new URL(`https://x${path}`).searchParams;
      const page = Number(q.get("page") ?? 1);
      const listed = runs.filter((r) => (!q.get("event") || r.event === q.get("event")) && (!q.get("actor") || r.actor.login === q.get("actor"))).slice(0, 1000);
      return reply(200, { workflow_runs: listed.slice((page - 1) * 100, page * 100) });
    };
    const gh = restLayer("t", "o/r", { fetchImpl, wait: async () => {} });
    expect(ciState(await gh.ciJobs("abc", undefined, "train[bot]"))).toBe("success");
    expect(sent.filter((s) => /event=|actor=/.test(s))).toEqual([
      "GET /actions/workflows/ci.yml/runs?head_sha=abc&event=push&per_page=100",
      "GET /actions/workflows/ci.yml/runs?head_sha=abc&actor=train%5Bbot%5D&per_page=100",
    ]);
    // dev's own push run, for the base's commit (no pull request).
    const base = restLayer("t", "o/r", { fetchImpl, wait: async () => {} });
    expect(ciState(await base.ciJobs("abc"))).toBe("success");
    // The cancel reaches the batch's own run, never a fork's.
    sent.length = 0;
    expect(await gh.cancelCi("abc", "batch/dev-1", "train[bot]")).toEqual({ cancelled: [7] });
    expect(sent.filter((s) => s.startsWith("POST"))).toEqual(["POST /actions/runs/7/cancel"]);
  });

  it("falls back to GitHub Actions' check runs, with one warning, when the token may not read Actions", async () => {
    const warnings: string[] = [];
    const checks = [
      { id: 7, name: "CI Success", status: "completed", conclusion: "failure", app: { slug: "github-actions" } },
      { id: 9, name: "CI Success", status: "completed", conclusion: "success", app: { slug: "some-other-app" } },
    ];
    const fetchImpl = async (url: string) =>
      url.includes("/actions/") ? reply(403, { message: "Resource not accessible by integration" }) : reply(200, { total_count: 2, check_runs: checks });
    const gh = restLayer("t", "o/r", { fetchImpl, wait: async () => {}, warn: (m: string) => void warnings.push(m) });
    expect(ciState(await gh.ciJobs("abc"))).toBe("failure");
    expect(ciState(await gh.ciJobs("def"))).toBe("failure");
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toMatch(/Actions: read/);
  });

  it("reads the fast tier from the newest of CI's runs on a commit that has a draft gate", async () => {
    const wf = (id: number, extra = {}) => ({ id, path: ".github/workflows/ci.yml", head_sha: "abc", repository: { full_name: "o/r" }, event: "pull_request", head_repository: { full_name: "o/r" }, status: "completed", ...extra });
    const answers: Record<string, object> = {
      // 52: the full run leaving draft started; 51: the draft's run; 60: another workflow.
      "/actions/workflows/ci.yml/runs?head_sha=abc&per_page=100": { workflow_runs: [wf(51), wf(52, { status: "in_progress" }), wf(60, { path: ".github/workflows/forge.yml" })] },
      "/actions/runs/52/jobs?filter=latest&per_page=100&page=1": { jobs: [{ id: 9, name: "CI Success", status: "queued", conclusion: null }] },
      "/actions/runs/51/jobs?filter=latest&per_page=100&page=1": { jobs: [{ id: 5, name: "CI Success (draft)", status: "completed", conclusion: "success" }] },
      "/actions/workflows/ci.yml/runs?head_sha=def&per_page=100": { workflow_runs: [] },
    };
    const gh = restLayer("t", "o/r", { fetchImpl: async (url: string) => reply(200, answers[url.replace("https://api.github.com/repos/o/r", "")] ?? {}), wait: async () => {} });
    expect(draftState(await gh.draftJobs("abc"))).toBe("success");
    expect(draftState(await gh.draftJobs("def"))).toBe("none");
    const checks = [
      { id: 7, name: "CI Success (draft)", status: "completed", conclusion: "success", app: { slug: "github-actions" } },
      { id: 8, name: "CI Success (draft)", status: "completed", conclusion: "success", app: { slug: "some-other-app" } },
    ];
    const noActions = restLayer("t", "o/r", { fetchImpl: async (url: string) => (url.includes("/actions/") ? reply(403, { message: "no" }) : reply(200, { check_runs: checks })), wait: async () => {} });
    expect((await noActions.draftJobs("abc")).map((c: { id: number }) => c.id)).toEqual([7]);
  });

  it("reads CI's runs on a commit and each run's jobs once per run of the train, and the runs again only to cancel", async () => {
    const sent: string[] = [];
    const wf = (id: number, extra = {}) => ({ id, path: ".github/workflows/ci.yml", head_sha: "abc", repository: { full_name: "o/r" }, event: "pull_request", head_repository: { full_name: "o/r" }, status: "completed", ...extra });
    const answers: Record<string, object> = {
      // 52: the full run leaving draft started; 51: the draft's run.
      "/actions/workflows/ci.yml/runs?head_sha=abc&per_page=100": { workflow_runs: [wf(51), wf(52, { status: "in_progress", head_branch: "fix-1" })] },
      "/actions/runs/52/jobs?filter=latest&per_page=100&page=1": { jobs: [{ id: 9, name: "CI Success", status: "queued", conclusion: null }] },
      "/actions/runs/51/jobs?filter=latest&per_page=100&page=1": { jobs: [{ id: 5, name: "CI Success (draft)", status: "completed", conclusion: "success" }] },
    };
    const fetchImpl = async (url: string, init: { method: string }) => {
      const path = url.replace("https://api.github.com/repos/o/r", "");
      sent.push(`${init.method} ${path}`);
      return init.method === "POST" ? reply(202, {}) : reply(200, answers[path] ?? {});
    };
    const gh = restLayer("t", "o/r", { fetchImpl, wait: async () => {} });
    // What one run of the train asks about a pull request on the fast tier.
    expect(ciState(await gh.ciJobs("abc"))).toBe("pending");
    expect(draftState(await gh.draftJobs("abc"))).toBe("success");
    expect(sent).toEqual([
      "GET /actions/workflows/ci.yml/runs?head_sha=abc&per_page=100",
      "GET /actions/runs/52/jobs?filter=latest&per_page=100&page=1",
      "GET /actions/runs/51/jobs?filter=latest&per_page=100&page=1",
    ]);
    // The same commit asked again in the same run (a base's commit, by two failed batches): nothing more is read.
    expect(ciState(await gh.ciJobs("abc"))).toBe("pending");
    expect(sent).toHaveLength(3);
    // Boarding: the cancel reads the runs afresh, since a full run may have started since.
    expect(await gh.cancelCi("abc", "fix-1")).toEqual({ cancelled: [52] });
    expect(sent.slice(3)).toEqual(["GET /actions/workflows/ci.yml/runs?head_sha=abc&per_page=100", "POST /actions/runs/52/cancel"]);
    // The next run of the train has its own layer, and reads again.
    const next = restLayer("t", "o/r", { fetchImpl, wait: async () => {} });
    expect(ciState(await next.ciJobs("abc"))).toBe("pending");
    expect(sent).toHaveLength(7);
  });

  it("asks again in the same run for runs or jobs whose read failed", async () => {
    let down = true;
    const wf = { id: 41, path: ".github/workflows/ci.yml", head_sha: "abc", repository: { full_name: "o/r" } };
    const fetchImpl = async (url: string) => {
      if (down) return reply(404, { message: "Not Found" });
      return url.includes("/jobs") ? reply(200, { jobs: [{ id: 7, name: "CI Success", status: "completed", conclusion: "success" }] }) : reply(200, { workflow_runs: [wf] });
    };
    const gh = restLayer("t", "o/r", { fetchImpl, wait: async () => {} });
    await expect(gh.ciJobs("abc")).rejects.toThrow(/GET CI runs of abc: HTTP 404/);
    await expect(gh.draftJobs("abc")).rejects.toThrow(/GET CI runs of abc: HTTP 404/);
    down = false;
    expect(ciState(await gh.ciJobs("abc"))).toBe("success");
  });

  it("cancels only CI's pull request runs from the branch still going on the commit, never another branch's at that commit", async () => {
    const sent: string[] = [];
    const wf = (id: number, extra = {}) => ({ id, path: ".github/workflows/ci.yml", head_sha: "abc", head_branch: "fix-11", repository: { full_name: "o/r" }, event: "pull_request", head_repository: { full_name: "o/r" }, status: "in_progress", ...extra });
    // 8: another branch at the same commit, with an open pull request of its own: its run, not fix-11's.
    const runs = [wf(1, { status: "completed" }), wf(2), wf(3, { status: "queued" }), wf(4, { event: "push" }), wf(5, { path: ".github/workflows/e2e.yml" }), wf(6, { head_sha: "def" }), wf(7), wf(8, { head_branch: "copy-11" })];
    const fetchImpl = async (url: string, init: { method: string }) => {
      const path = url.replace("https://api.github.com/repos/o/r", "");
      sent.push(`${init.method} ${path}`);
      if (path === "/actions/runs/7/cancel") return reply(409, { message: "Cannot cancel a workflow run that is completed." });
      return init.method === "POST" ? reply(202, {}) : reply(200, { workflow_runs: runs });
    };
    const gh = restLayer("t", "o/r", { fetchImpl, wait: async () => {} });
    expect(await gh.cancelCi("abc", "fix-11")).toEqual({ cancelled: [3, 2] });
    expect(sent.filter((s) => s.startsWith("POST"))).toEqual(["POST /actions/runs/7/cancel", "POST /actions/runs/3/cancel", "POST /actions/runs/2/cancel"]);
  });

  it("asks nothing more once the token may not cancel runs, and never throws for it", async () => {
    let calls = 0;
    const wf = { id: 2, path: ".github/workflows/ci.yml", head_sha: "abc", head_branch: "fix-1", repository: { full_name: "o/r" }, event: "pull_request", head_repository: { full_name: "o/r" }, status: "in_progress" };
    const fetchImpl = async (_url: string, init: { method: string }) => {
      calls++;
      return init.method === "POST" ? reply(403, { message: "Resource not accessible by integration" }) : reply(200, { workflow_runs: [wf] });
    };
    const gh = restLayer("t", "o/r", { fetchImpl, wait: async () => {} });
    expect(await gh.cancelCi("abc", "fix-1")).toEqual({ cancelled: [], denied: "HTTP 403 Resource not accessible by integration" });
    expect(await gh.cancelCi("abc", "fix-1")).toEqual({ cancelled: [], denied: "HTTP 403 Resource not accessible by integration" });
    expect(calls).toBe(2);
    const noRead = restLayer("t", "o/r", { fetchImpl: async () => reply(403, { message: "no" }), wait: async () => {} });
    expect(await noRead.cancelCi("abc", "fix-1")).toEqual({ cancelled: [], denied: "HTTP 403 no" });
  });

  it("stops the run when the token's budget runs low", async () => {
    const gh = restLayer("t", "o/r", { fetchImpl: async () => reply(200, []), wait: async () => {} });
    const low = restLayer("t", "o/r", { fetchImpl: async () => reply(200, [], { "x-ratelimit-remaining": "40" }), wait: async () => {} });
    expect(await gh.comments(1)).toEqual([]);
    await expect(low.comments(1)).rejects.toBeInstanceOf(BudgetLow);
  });
});

describe("building a batch with git", () => {
  it("makes one commit per pull request, and names each one's commit", async () => {
    const root = mkdtempSync(join(tmpdir(), "merge-train-test-"));
    const origin = join(root, "origin");
    const git = (args: string[], cwd = origin) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
    const env = { GIT_CONFIG_GLOBAL: process.env.GIT_CONFIG_GLOBAL, GIT_CONFIG_NOSYSTEM: process.env.GIT_CONFIG_NOSYSTEM };
    try {
      git(["init", "-q", "-b", "dev", "origin"], root);
      git(["commit", "-q", "--allow-empty", "-m", "base"]);
      const prs = [1, 2].map((number) => {
        git(["checkout", "-q", "-b", `fix-${number}`, "dev"]);
        for (const part of ["first", "second"]) {
          writeFileSync(join(origin, `${part}-${number}.txt`), "x\n");
          git(["add", `${part}-${number}.txt`]);
          git(["commit", "-q", "-m", `${part} of ${number}${number === 2 && part === "first" ? " [skip ci]" : ""}`, "-m", "A body that stays out."]);
        }
        git(["update-ref", `refs/pull/${number}/head`, "HEAD"]);
        return { number, title: `fix: number ${number}${number === 2 ? " [no ci]" : ""}`, sha: git(["rev-parse", "HEAD"]) };
      });
      git(["clone", "-q", "origin", "clone"], root);
      const clone = join(root, "clone");
      // A runner with no git identity at all: the train commits as itself, and a merge that is no fast-forward (the
      // second pull request) asks git for an identity too.
      writeFileSync(join(root, "gitconfig"), "[user]\n\tuseConfigOnly = true\n");
      process.env.GIT_CONFIG_GLOBAL = join(root, "gitconfig");
      process.env.GIT_CONFIG_NOSYSTEM = "1";
      const layer = gitLayer({ cwd: clone });
      const built = await layer.build("dev", prs);
      expect(built.applied).toEqual([1, 2]);
      // In order, on the base: the second one's commit is the batch's head, and its parent is the first one's.
      expect(built.commits[2]).toBe(built.sha);
      expect(git(["rev-parse", `${built.sha}^`], clone)).toBe(built.commits[1]);
      expect(git(["rev-parse", `${built.commits[1]}^`], clone)).toBe(built.baseSha);
      expect(git(["log", "-1", "--format=%B", built.commits[1]], clone)).toBe("fix: number 1 (#1)\n\n* first of 1\n* second of 1");
      // The batch's head commit never holds the words that make GitHub start no CI for it.
      expect(git(["log", "-1", "--format=%B", built.sha], clone)).toBe("fix: number 2 (no ci) (#2)\n\n* first of 2 (skip ci)\n* second of 2");
      expect(batchBody("dev", built.baseSha, built.sha, prs, [], {}, built.commits)).toContain(`{"number":2,"sha":"${prs[1].sha}","commit":"${built.sha}"}`);
      layer.close();
    } finally {
      for (const [key, value] of Object.entries(env)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
      rmSync(root, { recursive: true, force: true });
    }
  }, 60_000); // some forty git calls: slow on a busy machine

  it("fetches a pull request GitHub made no refs/pull/N/head for from its branch, and drops one it cannot fetch at all", async () => {
    // 2026-10-19: GitHub never made refs/pull/3449/head, and the one fetch of every head failed: the whole line stopped.
    const root = mkdtempSync(join(tmpdir(), "merge-train-test-"));
    const origin = join(root, "origin");
    const git = (args: string[], cwd = origin) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
    try {
      git(["init", "-q", "-b", "dev", "origin"], root);
      git(["commit", "-q", "--allow-empty", "-m", "base"]);
      const make = (number: number, { ref = true, fork = false } = {}) => {
        git(["checkout", "-q", "-b", `fix-${number}`, "dev"]);
        writeFileSync(join(origin, `${number}.txt`), "x\n");
        git(["add", `${number}.txt`]);
        git(["commit", "-q", "-m", `fix ${number}`]);
        if (ref) git(["update-ref", `refs/pull/${number}/head`, "HEAD"]);
        return { number, title: `fix: number ${number}`, sha: git(["rev-parse", "HEAD"]), branch: `fix-${number}`, fork };
      };
      // #1 as GitHub makes them; #2 with no refs/pull/2/head; #3 a fork's, with neither (its branch is in another repository).
      const prs = [make(1), make(2, { ref: false }), make(3, { ref: false, fork: true })];
      git(["checkout", "-q", "dev"]);
      git(["branch", "-q", "-D", "fix-3"]);
      git(["clone", "-q", "origin", "clone"], root);
      const layer = gitLayer({ cwd: join(root, "clone") });
      const built = await layer.build("dev", prs);
      expect(built.applied).toEqual([1, 2]);
      expect(built.dropped).toEqual([{ number: 3, reason: "missing" }]);
      // Alone, the same: #2 from its branch, #3 nowhere.
      expect(await layer.rebase("dev", prs[1])).toMatchObject({ sha: expect.any(String) });
      expect(await layer.rebase("dev", prs[2])).toEqual({ baseSha: git(["rev-parse", "dev"]), dropped: "missing" });
      // An epic's lone landing, the same: #2 fast-forwards from its branch; #3 is refused, not thrown, so its batch way
      // drops it and the line goes on (it threw on every run, and nothing behind it boarded).
      git(["branch", "-q", "epic/x", "dev"]);
      expect(await layer.landPull("epic/x", prs[1])).toEqual({ ok: true });
      expect(git(["rev-parse", "epic/x"])).toBe(prs[1].sha);
      expect(await layer.landPull("epic/x", prs[2])).toEqual({ ok: false, message: "git could not fetch the head of #3" });
      layer.close();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }, 60_000);

  it("lands an epic's lone pull request only at the head it read, as dev's squash merge does", async () => {
    const root = mkdtempSync(join(tmpdir(), "merge-train-test-"));
    const origin = join(root, "origin");
    const git = (args: string[], cwd = origin) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
    try {
      git(["init", "-q", "-b", "dev", "origin"], root);
      git(["commit", "-q", "--allow-empty", "-m", "base"]);
      git(["branch", "-q", "epic/x", "dev"]);
      git(["checkout", "-q", "-b", "fix-1", "dev"]);
      git(["commit", "-q", "--allow-empty", "-m", "fix 1"]);
      git(["update-ref", "refs/pull/1/head", "HEAD"]);
      const p = { number: 1, title: "fix: number 1", sha: git(["rev-parse", "HEAD"]), branch: "fix-1", fork: false };
      // The author pushes once more after the train read the head (and its CI) and before it lands.
      git(["commit", "-q", "--allow-empty", "-m", "fix 1, again"]);
      git(["update-ref", "refs/pull/1/head", "HEAD"]);
      const epic = git(["rev-parse", "epic/x"]);
      git(["clone", "-q", "origin", "clone"], root);
      const layer = gitLayer({ cwd: join(root, "clone") });
      // Refused as GitHub refuses dev's squash merge of a moved head (409): the next run reads the new head.
      expect(await layer.landPull("epic/x", p)).toMatchObject({ ok: false, status: 409 });
      expect(git(["rev-parse", "epic/x"])).toBe(epic);
      layer.close();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }, 60_000);

  it("tells a pull request that conflicts only with one applied before it from one that conflicts with the base", async () => {
    // Each of #10, #11 and #12 changes the same line of file.txt, and each merges cleanly onto dev by itself; #13 changes
    // a line dev changed too, after it branched. (2026-11-07: ghostly#5693 and #5694 both behind #5696.)
    const root = mkdtempSync(join(tmpdir(), "merge-train-test-"));
    const origin = join(root, "origin");
    const git = (args: string[], cwd = origin) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
    const write = (file: string, text: string, message: string) => {
      writeFileSync(join(origin, file), text);
      git(["add", file]);
      git(["commit", "-q", "-m", message]);
    };
    try {
      git(["init", "-q", "-b", "dev", "origin"], root);
      write("file.txt", "one\ntwo\nthree\n", "base");
      write("other.txt", "other\n", "base, other");
      const make = (number: number, file: string, text: string) => {
        git(["checkout", "-q", "-b", `fix-${number}`, "dev"]);
        write(file, text, `fix ${number}`);
        git(["update-ref", `refs/pull/${number}/head`, "HEAD"]);
        git(["checkout", "-q", "dev"]);
        return { number, title: `fix: number ${number}`, sha: git(["rev-parse", `fix-${number}`]) };
      };
      const [x, a, b, c] = [make(10, "file.txt", "one\nTWO by x\nthree\n"), make(11, "file.txt", "one\nTWO by a\nthree\n"), make(12, "file.txt", "one\nTWO by b\nthree\n"), make(13, "other.txt", "other, by 13\n")];
      write("other.txt", "other, by dev\n", "dev moves");
      git(["clone", "-q", "origin", "clone"], root);
      const clone = join(root, "clone");
      for (const p of [x, a, b]) expect(git(["merge-tree", "--write-tree", "origin/dev", p.sha], clone)).toMatch(/^\w+$/);
      const layer = gitLayer({ cwd: clone });
      // Two that conflict only with each other: the first goes, the second waits, naming it.
      expect(await layer.build("dev", [a, b])).toMatchObject({ applied: [11], dropped: [{ number: 12, reason: "ahead", with: [11] }] });
      // Both behind one they each conflict with: each names that one, not the other one that waits.
      // One that conflicts with dev itself is a conflict as before, even with others applied ahead of it.
      const built = await layer.build("dev", [x, a, b, c]);
      expect(built.applied).toEqual([10]);
      expect(built.dropped).toEqual([
        { number: 11, reason: "ahead", with: [10] },
        { number: 12, reason: "ahead", with: [10] },
        { number: 13, reason: "conflict" },
      ]);
      expect(git(["show", `${built.sha}:file.txt`], clone)).toBe("one\nTWO by x\nthree");
      expect(git(["rev-parse", `${built.sha}^`], clone)).toBe(built.baseSha);
      layer.close();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }, 60_000);

  it("takes a head that resolved a conflict in a merge of the base, which a rebase of its commits cannot", async () => {
    const root = mkdtempSync(join(tmpdir(), "merge-train-test-"));
    const origin = join(root, "origin");
    const git = (args: string[], cwd = origin) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
    const write = (text: string, message: string) => {
      writeFileSync(join(origin, "file.txt"), text);
      git(["add", "file.txt"]);
      git(["commit", "-q", "-m", message]);
    };
    try {
      git(["init", "-q", "-b", "dev", "origin"], root);
      write("base\n", "base");
      git(["checkout", "-q", "-b", "fix-1"]);
      write("theirs\n", "the fix");
      git(["checkout", "-q", "dev"]);
      write("ours\n", "dev moves");
      // The author merges dev in and resolves the conflict there: the branch's own commit still conflicts by itself.
      git(["checkout", "-q", "fix-1"]);
      expect(() => git(["merge", "-q", "dev"])).toThrow();
      write("ours and theirs\n", "Merge dev");
      git(["update-ref", "refs/pull/1/head", "HEAD"]);
      const pr = { number: 1, title: "fix: number 1", sha: git(["rev-parse", "HEAD"]) };
      git(["checkout", "-q", "dev"]);
      git(["clone", "-q", "origin", "clone"], root);
      const clone = join(root, "clone");
      const layer = gitLayer({ cwd: clone });
      expect(await layer.rebase("dev", pr)).toEqual({ baseSha: git(["rev-parse", "dev"]), dropped: "conflict" });
      const built = await layer.build("dev", [pr]);
      expect(built).toMatchObject({ applied: [1], dropped: [] });
      expect(git(["show", `${built.sha}:file.txt`], clone)).toBe("ours and theirs");
      expect(git(["rev-parse", `${built.sha}^`], clone)).toBe(built.baseSha);
      layer.close();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }, 60_000);

  describe("a head whose rebase would land something other than the base merged with it", () => {
    /** A repository with `dev` at "base" (a.txt, b.txt), and `make` builds the pull request's branch in it. */
    const setup = (make: (git: (args: string[]) => string, write: (file: string, text: string) => void) => void) => {
      const root = mkdtempSync(join(tmpdir(), "merge-train-test-"));
      const origin = join(root, "origin");
      const git = (args: string[], cwd = origin) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
      const write = (file: string, text: string) => {
        writeFileSync(join(origin, file), text);
        git(["add", file]);
      };
      git(["init", "-q", "-b", "dev", "origin"], root);
      write("a.txt", "a\n");
      write("b.txt", "b\n");
      git(["commit", "-q", "-m", "base"]);
      make(git, write);
      git(["update-ref", "refs/pull/1/head", "HEAD"]);
      const pr = { number: 1, title: "fix: number 1", sha: git(["rev-parse", "HEAD"]) };
      git(["checkout", "-q", "dev"]);
      git(["clone", "-q", "origin", "clone"], root);
      const clone = join(root, "clone");
      // What the reviewed head makes of dev's tip, as the batch's squash merge (and GitHub's) makes it.
      const merged = git(["merge-tree", "--write-tree", "dev", pr.sha]).split("\n")[0];
      return { root, git, clone, pr, merged, layer: gitLayer({ cwd: clone }) };
    };
    const landsMerged = async ({ root, git, clone, pr, merged, layer }: ReturnType<typeof setup>) => {
      try {
        expect(await layer.rebase("dev", pr)).toEqual({ baseSha: git(["rev-parse", "dev"]), dropped: "conflict" });
        const built = await layer.build("dev", [pr]);
        expect(built).toMatchObject({ applied: [1], dropped: [] });
        expect(git(["rev-parse", `${built.sha}^{tree}`], clone)).toBe(merged);
        layer.close();
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    };

    it("sends the batch way a branch that took a change back in a merge of the base, which its rebase would land", async () => {
      await landsMerged(
        setup((git, write) => {
          git(["checkout", "-q", "-b", "fix-1"]);
          write("a.txt", "a, and a hidden change\n");
          git(["commit", "-q", "-m", "the hidden change"]);
          git(["checkout", "-q", "dev"]);
          write("c.txt", "c\n");
          git(["commit", "-q", "-m", "dev moves"]);
          // The merge of dev puts a.txt back: the reviewed diff is only docs.md.
          git(["checkout", "-q", "fix-1"]);
          git(["merge", "-q", "--no-commit", "dev"]);
          write("a.txt", "a\n");
          write("docs.md", "docs\n");
          git(["commit", "-q", "-m", "Merge branch 'dev' into fix-1"]);
          git(["checkout", "-q", "dev"]);
          write("d.txt", "d\n");
          git(["commit", "-q", "-m", "dev moves again"]);
          git(["checkout", "-q", "fix-1"]);
        }),
      );
    }, 60_000);

    it("sends the batch way a branch that made a change in a merge of the base, which its rebase would lose", async () => {
      await landsMerged(
        setup((git, write) => {
          git(["checkout", "-q", "-b", "fix-1"]);
          write("notes.md", "notes\n");
          git(["commit", "-q", "-m", "notes"]);
          git(["checkout", "-q", "dev"]);
          write("c.txt", "c\n");
          git(["commit", "-q", "-m", "dev moves"]);
          git(["checkout", "-q", "fix-1"]);
          git(["merge", "-q", "--no-commit", "dev"]);
          write("b.txt", "b, reviewed\n");
          git(["commit", "-q", "-m", "Merge branch 'dev' into fix-1"]);
          git(["checkout", "-q", "dev"]);
          write("d.txt", "d\n");
          git(["commit", "-q", "-m", "dev moves again"]);
          git(["checkout", "-q", "fix-1"]);
        }),
      );
    }, 60_000);

    it("sends the batch way a branch that lands a change again after the base reverted it, which its rebase would skip", async () => {
      await landsMerged(
        setup((git, write) => {
          git(["checkout", "-q", "-b", "fix-1"]);
          write("a.txt", "a, fixed\n");
          git(["commit", "-q", "-m", "the fix"]);
          // dev takes the same change and then reverts it: the rebase skips the branch's commit as already applied.
          git(["checkout", "-q", "dev"]);
          write("c.txt", "c\n");
          git(["commit", "-q", "-m", "dev moves"]);
          git(["cherry-pick", "fix-1"]);
          git(["revert", "--no-edit", "HEAD"]);
          git(["checkout", "-q", "fix-1"]);
        }),
      );
    }, 60_000);

    it("sends the batch way a branch that repeats a change the base has and then takes it back", async () => {
      await landsMerged(
        setup((git, write) => {
          // dev lands the fix; the branch repeats it, takes it back, and adds docs: its diff is docs.md only.
          write("a.txt", "a, fixed\n");
          git(["commit", "-q", "-m", "the fix"]);
          git(["checkout", "-q", "-b", "fix-1", "HEAD^"]);
          write("a.txt", "a, fixed\n");
          git(["commit", "-q", "-m", "the fix, again"]);
          write("a.txt", "a\n");
          write("docs.md", "docs\n");
          git(["commit", "-q", "-m", "docs: a harmless doc change"]);
        }),
      );
    }, 60_000);

    it("still rebases a branch whose merge of the base holds nothing of its own", async () => {
      const { root, git, clone, pr, merged, layer } = setup((git, write) => {
        git(["checkout", "-q", "-b", "fix-1"]);
        write("notes.md", "notes\n");
        git(["commit", "-q", "-m", "notes"]);
        git(["checkout", "-q", "dev"]);
        write("c.txt", "c\n");
        git(["commit", "-q", "-m", "dev moves"]);
        git(["checkout", "-q", "fix-1"]);
        git(["merge", "-q", "--no-edit", "dev"]);
        git(["checkout", "-q", "dev"]);
        write("d.txt", "d\n");
        git(["commit", "-q", "-m", "dev moves again"]);
        git(["checkout", "-q", "fix-1"]);
      });
      try {
        const built = await layer.rebase("dev", pr);
        expect(built).toMatchObject({ baseSha: git(["rev-parse", "dev"]), sha: expect.any(String) });
        expect(git(["rev-parse", `${built.sha}^{tree}`], clone)).toBe(merged);
        layer.close();
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    }, 60_000);
  });
});

describe("a stalled request or git call", () => {
  /** A fetch that never answers: it ends only when its signal aborts. */
  const hung = (url: string, { signal }: { signal: AbortSignal }) => new Promise((_, reject) => signal.addEventListener("abort", () => reject(signal.reason)));

  it("times out a request with no answer, retried like one that failed to connect", async () => {
    let calls = 0;
    const gh = restLayer("t", "o/r", { timeout: 20, wait: async () => {}, fetchImpl: (url: string, init: { signal: AbortSignal }) => (calls++, hung(url, init)) });
    await expect(gh.branchSha("dev")).rejects.toThrow(/GET \/git\/ref\/heads\/dev: no answer within 0.02 s/);
    expect(calls).toBe(4);
  });

  it("times out a reply whose body stalls", async () => {
    const stalled = async (url: string, { signal }: { signal: AbortSignal }) => ({ status: 200, ok: true, headers: new Headers(), text: () => hung(url, { signal }) });
    await expect(restLayer("t", "o/r", { timeout: 20, fetchImpl: stalled }).branchSha("dev")).rejects.toThrow(/no answer within/);
  });

  it("fails every request at once after the round's deadline", async () => {
    const ac = new AbortController();
    ac.abort(new Error("cut"));
    let calls = 0;
    const gh = restLayer("t", "o/r", { signal: ac.signal, fetchImpl: async () => void calls++ });
    await expect(gh.branchSha("dev")).rejects.toThrow(/cut/);
    expect(calls).toBe(0);
  });

  it("kills a git fetch that hangs", async () => {
    const root = mkdtempSync(join(tmpdir(), "merge-train-test-"));
    const git = (args: string[]) => execFileSync("git", args, { cwd: root, stdio: "ignore" });
    try {
      git(["init", "-q", "-b", "dev", "origin"]);
      git(["-C", "origin", "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "--allow-empty", "-m", "x"]);
      git(["clone", "-q", "origin", "clone"]);
      git(["-C", "clone", "config", "remote.origin.uploadpack", "sleep 10; git-upload-pack"]); // a remote that never answers
      const layer = gitLayer({ cwd: join(root, "clone"), timeout: 300 });
      const started = Date.now();
      await expect(layer.build("dev", [])).rejects.toThrow(/git fetch: no answer within 0.3 s/);
      expect(Date.now() - started).toBeLessThan(5000); // once: a timeout is not retried like a locked ref
      layer.close();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("cuts a round past its deadline, logs it, and runs the next round", async () => {
    const signals: AbortSignal[] = [];
    const reports: string[] = [];
    let n = 0;
    await rounds(
      async (signal: AbortSignal) => {
        signals.push(signal);
        if (++n === 1) return new Promise(() => {}); // stalls for good
        if (n === 2) throw new Error("network down");
        return true; // the workflow took over: stop
      },
      { every: 300, deadline: 20, sleep: async () => {}, report: (e: Error) => void reports.push(e.message) },
    );
    expect(n).toBe(3);
    expect(reports).toEqual([expect.stringMatching(/past its 0.02 s deadline/), "network down"]);
    expect(signals.map((s) => s.aborted)).toEqual([true, false, false]);
  });
});

describe("the Mac's stop signal", () => {
  const job = (name: string, status: string, conclusion: string | null, steps: object[] = []) => ({ name, status, conclusion, steps });
  const checkout = (conclusion: string) => [{ name: "Check the queue app", conclusion: "success" }, { name: "Checkout the script", conclusion }];

  it("is a configured app, queue empty or not, or a train job running or done", () => {
    expect(appTrainIn([job("Bases with a train", "completed", "success", checkout("success")), job("Train into ${{ matrix.base }}", "completed", "skipped")])).toBe(true);
    expect(appTrainIn([job("Train into dev", "in_progress", null)])).toBe(true);
    expect(appTrainIn([job("Train into dev", "completed", "failure")])).toBe(true);
  });

  it("is not an unconfigured app, or a train job that only waits to be skipped", () => {
    expect(appTrainIn([job("Bases with a train", "completed", "success", checkout("skipped")), job("Train into ${{ matrix.base }}", "completed", "skipped")])).toBe(false);
    expect(appTrainIn([job("Train into ${{ matrix.base }}", "queued", null)])).toBe(false);
    expect(appTrainIn([])).toBe(false);
  });
});
