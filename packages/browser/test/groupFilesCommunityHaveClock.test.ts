import { afterEach, expect, it } from "vitest";
import { GROUP_FILE_LIMITS, type GroupFileMeta } from "@ghostly/core";
import { GroupFileDesk, type GroupFileStore } from "../src/engine/groupFiles";
// covers: groups.files

const MIN = 60_000, H = 60 * MIN, D = 24 * H;
const elapsed = performance.now;
afterEach(() => { performance.now = elapsed; });

/**
 * A community member's file desk, with its device's wall clock (`deps.now`) and its monotonic clock (`performance.now`,
 * a few seconds after the page loaded) apart. `keep` holds a new file of mine, as an announcement of mine does; `pass`
 * moves both clocks a second at a time, ticking the desk each second. `haves`: the `group-have`s said to the community.
 */
function member() {
  const clock = { wall: 1_800_000_000_000, mono: 5_000 };
  performance.now = () => clock.mono;
  const records = new Set<string>(), haves: string[][] = [];
  const store = { get: async (id: string) => (records.has(id) ? { id } : undefined), patch: async () => {} } as unknown as GroupFileStore;
  const desk = new GroupFileDesk({
    store, transfers: new Map(), brief() {}, settings: () => ({ autoDownloads: true, serveFiles: true }),
    sendFiles: () => true, send: () => true, edges: () => new Map(), ready: () => true,
    membership: () => ({ me: "me", community: true, inRoster: () => true, couldRead: () => true }),
    sendApp: async (_groupId, frame) => { if (frame.t === "group-have") haves.push(frame.ids as string[]); },
    changed() {}, now: () => clock.wall,
  });
  let n = 0;
  const kept: string[] = [];
  const keep = async () => {
    const i = n++, id = `file-${i}`, message = `m-${i}`;
    const meta: GroupFileMeta = { name: `${i}.jpg`, size: 1_000, mime: "image/jpeg", d: `${i}`.padEnd(43, "x") };
    records.add(id);
    desk.outgoing("g", id, meta);
    await desk.announced("g", { id: message, sender: "me", file: meta }, "me");
    kept.push(message);
  };
  /** `ms` gone by, a second at a time, a new file kept every `every` ms. */
  const pass = async (ms: number, every: number) => {
    for (let at = 1_000; at <= ms; at += 1_000) {
      clock.wall += 1_000; clock.mono += 1_000;
      if (at % every === 0) await keep();
      desk.tick();
    }
  };
  return { clock, desk, haves, kept, keep, pass };
}

it("a community member's first file is said on the next tick, however soon after the page loaded", async () => {
  const { desk, haves, keep } = member();
  await keep();
  desk.tick();
  expect(haves).toEqual([["m-0"]]);
});

it.each([
  ["no step", 0],
  ["set back an hour", -H],
  ["set back a day", -D],
  ["set ahead an hour", H],
])("a community member says what it holds once a minute after its device's clock is %s", async (_, step) => {
  const { clock, desk, haves, kept, keep, pass } = member();
  await keep();
  desk.tick();
  expect(haves).toHaveLength(1);
  // Half a minute on, the clock steps; then a new file every 30 s for 10 minutes.
  await pass(30_000, Infinity);
  clock.wall += step;
  haves.length = 0;
  await pass(10 * MIN, 30_000);
  // As with no step: one `group-have` a minute (no silence for the step back, no flood ahead), naming each file kept
  // since the last one; the file kept last waits for the next minute.
  expect(haves).toHaveLength(10 * MIN / GROUP_FILE_LIMITS.communityHaveEveryMs);
  expect(haves.flat()).toEqual(kept.slice(1, -1));
  await pass(MIN, Infinity);
  expect(haves.at(-1)).toEqual(kept.slice(-1));
  expect(haves).toHaveLength(11);
});
