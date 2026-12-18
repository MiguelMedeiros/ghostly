import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
// covers: transport.hyperdht, transport.hyperdht-relay

/**
 * HyperDHT takes at most one random-NAT holepunch per `randomPunchInterval` (20 s) on a node: when one ends it stamps
 * `dht._lastRandomPunch = Date.now()`, and both holepunch paths refuse the next while `Date.now()` is within the
 * interval of that stamp. A host clock set back an hour kept them refusing for the hour. The spacing now measures
 * monotonic time: in the repository's copies through tools/patches/hyperdht (the CLI, the Desktop's sidecar), and on
 * the relay for browsers through relay.mjs, whose image installs hyperdht without the repository's patches.
 */

const HOUR = 3_600_000;
const RELAY = resolve(import.meta.dirname, "../../../infra/services/hyperdht-relay/relay.mjs");

type Node = { _randomPunches: number; _randomPunchLimit: number; _randomPunchInterval: number; _lastRandomPunch: number };

// Both clocks, shifted from the real ones and never back across tests: `elapse` is time going by (both move),
// `stepWallClock` a step of the host clock (the wall clock alone).
let wallShift = 0;
let monotonicShift = 0;
const realDateNow = Date.now.bind(Date);
const realPerformanceNow = performance.now.bind(performance);
const elapse = (ms: number) => { wallShift += ms; monotonicShift += ms; };
const stepWallClock = (ms: number) => { wallShift += ms; };
const fakeClocks = () => {
  vi.spyOn(Date, "now").mockImplementation(() => realDateNow() + wallShift);
  vi.spyOn(performance, "now").mockImplementation(() => realPerformanceNow() + monotonicShift);
};
afterEach(() => { vi.restoreAllMocks(); });

/**
 * The gate as lib/server.js (an incoming punch) and lib/connect.js (a dial) read it: the first test fails if either
 * stops reading it this way, so a bump that moves the gate gets this test reviewed with it.
 */
const refused = (node: Node) => node._randomPunches >= node._randomPunchLimit || Date.now() - node._lastRandomPunch < node._randomPunchInterval;

/** A random punch on `node` starts and ends, stamped by the library itself (Holepuncher). */
const randomPunch = (load: NodeJS.Require, node: Node) => {
  const Holepuncher = load("hyperdht/lib/holepuncher.js");
  const punch = { randomized: false, dht: node };
  Holepuncher.prototype._incrementRandomized.call(punch);
  expect(refused(node)).toBe(true);
  Holepuncher.prototype._decrementRandomized.call(punch);
};

const spacing = (load: NodeJS.Require, node: () => Node) => {
  it("reads the gate both holepunch paths read, open on a node that took no random punch yet", () => {
    const lib = join(dirname(load.resolve("hyperdht")), "lib");
    expect(readFileSync(join(lib, "server.js"), "utf8")).toContain("Date.now() - this.dht._lastRandomPunch < this.dht._randomPunchInterval");
    expect(readFileSync(join(lib, "connect.js"), "utf8")).toContain("Date.now() - c.dht._lastRandomPunch < c.dht._randomPunchInterval");
    expect(readFileSync(join(lib, "holepuncher.js"), "utf8")).toContain("this.dht._lastRandomPunch = Date.now()");
    fakeClocks();
    expect(refused(node())).toBe(false);
  });

  it("takes the next random punch 20 s after the last one", () => {
    fakeClocks();
    randomPunch(load, node());
    elapse(19_000);
    expect(refused(node())).toBe(true);
    elapse(1_500);
    expect(refused(node())).toBe(false);
  });

  it("takes the next random punch 20 s after the last one though the clock was set back an hour meanwhile", () => {
    fakeClocks();
    randomPunch(load, node());
    elapse(1_000);
    stepWallClock(-HOUR);
    elapse(18_000);
    expect(refused(node())).toBe(true);
    // Before: refused for the hour, so no contact behind a random NAT could be reached or reach this node.
    elapse(1_500);
    expect(refused(node())).toBe(false);
  });

  it("takes no random punch before the 20 s are up though the clock was set forward an hour", () => {
    fakeClocks();
    randomPunch(load, node());
    elapse(1_000);
    stepWallClock(HOUR);
    // Before: open at once, a second random punch 1 s after the first.
    expect(refused(node())).toBe(true);
    elapse(18_000);
    expect(refused(node())).toBe(true);
    elapse(1_500);
    expect(refused(node())).toBe(false);
  });
};

describe("a native HyperDHT node (tools/patches/hyperdht)", () => {
  const load = createRequire(import.meta.url);
  let testnet: { nodes: Node[]; destroy(): Promise<void> } | undefined;
  beforeAll(async () => { testnet = await load("hyperdht/testnet.js")(2, { host: "127.0.0.1" }); });
  afterAll(async () => { await testnet?.destroy(); });
  spacing(load, () => testnet!.nodes[1]!);
});

describe("the HyperDHT relay's node (relay.mjs)", () => {
  // The relay's own hyperdht, or the repository's when the relay's folder has no node_modules (as in CI).
  const load = createRequire(RELAY);
  let relay: { dht: Node; close(): Promise<void> } | undefined;
  beforeAll(async () => {
    // As in the relay's image, where hyperdht has no patch: only relay.mjs's own change is left to space the punches.
    // Off both copies relay.mjs may load: its folder's, and the repository's, which the test runner can hand it.
    for (const copy of [load, createRequire(import.meta.url)]) delete (copy("hyperdht").prototype as Partial<Node>)._lastRandomPunch;
    const { startRelay } = await import(RELAY);
    relay = await startRelay({ testnet: 2 });
  });
  afterAll(async () => { await relay?.close(); });
  spacing(load, () => relay!.dht);
});
