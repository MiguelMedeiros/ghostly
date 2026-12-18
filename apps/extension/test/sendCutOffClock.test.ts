import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { FakeWorld } from "./fakeChrome";
import { engineControl, resetEngine } from "./fakeEngine";
import { bootExtension } from "./extension";

// covers: extension.engine, extension.reconnecting

vi.mock("@ghostly/browser/engine/server", async () => (await import("./fakeEngine")).engineServerModule);

/**
 * The page's side of the extension's peer, when the device clock is stepped (an NTP correction after sleep, the time
 * set by hand) while a group text is cut off by the peer's document going away, or before a new peer is told the
 * person's presence. The page reads the kept row, and the time away, on a clock a step does not move.
 */

let world: FakeWorld;
interface Row { id: string; linkId: string; text: string; sender: "me"; timestamp: number }
/** The group as the peer's database keeps it: shared by every peer. */
let rows: Row[];
/** The device clock's step (ms): what `Date.now` reads on top of the real time. */
let step = 0;
/** Real time passed (ms) on top of the real clocks: moves the wall clock and the monotonic one alike. */
let passed = 0;
const realNow = Date.now.bind(Date);
const realPerf = performance.now.bind(performance);

beforeEach(() => {
  resetEngine();
  rows = [];
  step = 0;
  passed = 0;
  vi.spyOn(Date, "now").mockImplementation(() => realNow() + passed + step);
  vi.spyOn(performance, "now").mockImplementation(() => realPerf() + passed);
});
afterEach(() => vi.restoreAllMocks());

/** `stored`: when the peer stores the row (at once, or once released); its send then waits on the network for good. */
function groupPeer(stored: Promise<void> | null = Promise.resolve()): void {
  engineControl().answer = (method, params) => {
    if (method === "sendGroupMessage") {
      const { groupId, text } = params as { groupId: string; text: string };
      void stored?.then(() => rows.push({ id: `g_${rows.length}`, linkId: `group:${groupId}`, text: text.trim(), sender: "me", timestamp: Date.now() }));
      return new Promise(() => {});
    }
    if (method === "messagePage") {
      const { linkId, after, before } = params as { linkId: string; after: number; before: number };
      return Promise.resolve({ messages: rows.filter((r) => r.linkId === linkId && r.timestamp > after && r.timestamp < before), more: false });
    }
    return method.startsWith("set") ? Promise.resolve(null) : undefined;
  };
}

async function page() {
  world = await bootExtension();
  await vi.waitFor(() => expect(engineControl().servers).toHaveLength(1));
  const { extensionHost } = await world.load("page", () => import("../src/host.ts"));
  const { engine } = await world.load("page", async () => {
    (await import("@ghostly/browser/host")).setBrowserHost(extensionHost);
    return import("@ghostly/browser/platform/engine");
  });
  await engine.connect();
  return engine;
}

const sentToPeer = () => engineControl().servers[0].handled.some(({ request }) => request.method === "sendGroupMessage");

describe("a group text cut off by the peer going away, with the device clock stepped meanwhile", () => {
  it.each([
    ["back 5 s", -5_000],
    ["back 60 s", -60_000],
    ["back 1 h", -3_600_000],
    ["forward 1 h", 3_600_000],
    ["not at all", 0],
  ] as const)("stepped %s after the peer stored it: answered as sent, so it is not sent to the group twice", async (_name, by) => {
    groupPeer();
    const engine = await page();
    const sending = engine.call("sendGroupMessage", { groupId: "g1", text: "on my way" });
    await vi.waitFor(() => expect(rows).toHaveLength(1));
    step = by;

    world.endOffscreen();
    await expect(sending).resolves.toEqual({ error: null, messageId: "g_0" });
    expect(rows.map((r) => r.id)).toEqual(["g_0"]);
  }, 15_000);

  it.each([
    ["back 5 s", -5_000],
    ["forward 1 h", 3_600_000],
  ] as const)("stepped %s before the peer stored it (its turn came later): answered as sent", async (_name, by) => {
    let release!: () => void;
    groupPeer(new Promise<void>((resolve) => (release = resolve)));
    const engine = await page();
    const sending = engine.call("sendGroupMessage", { groupId: "g1", text: "on my way" });
    await vi.waitFor(() => expect(sentToPeer()).toBe(true));
    step = by;
    release();
    await vi.waitFor(() => expect(rows).toHaveLength(1));

    world.endOffscreen();
    await expect(sending).resolves.toEqual({ error: null, messageId: "g_0" });
  }, 15_000);

  it("stored 3 s after the call (a starting peer, the group's queue), then stepped back 1 h: answered as sent", async () => {
    let release!: () => void;
    groupPeer(new Promise<void>((resolve) => (release = resolve)));
    const engine = await page();
    const sending = engine.call("sendGroupMessage", { groupId: "g1", text: "on my way" });
    await vi.waitFor(() => expect(sentToPeer()).toBe(true));
    passed = 3_000;
    release();
    await vi.waitFor(() => expect(rows).toHaveLength(1));
    step = -3_600_000;

    world.endOffscreen();
    await expect(sending).resolves.toEqual({ error: null, messageId: "g_0" });
  }, 15_000);

  it.each([
    ["back 5 s", -5_000],
    ["back 1 h", -3_600_000],
    ["forward 1 h", 3_600_000],
  ] as const)("stepped %s and not kept: still the peer lost, and the words come back to be sent", async (_name, by) => {
    groupPeer(null);
    const engine = await page();
    const sending = engine.call("sendGroupMessage", { groupId: "g1", text: "on my way" });
    await vi.waitFor(() => expect(sentToPeer()).toBe(true));
    step = by;

    world.endOffscreen();
    await expect(sending).rejects.toThrow("Lost the Ghostly peer");
  }, 15_000);

  it("stepped back 1 h and not kept, with the same words said half an hour before: not taken for this one", async () => {
    // Dated between the time after the step and the time of the send: in neither span the row could carry.
    rows = [{ id: "g_old", linkId: "group:g1", text: "on my way", sender: "me", timestamp: Date.now() - 1_800_000 }];
    groupPeer(null);
    const engine = await page();
    const sending = engine.call("sendGroupMessage", { groupId: "g1", text: "on my way" });
    await vi.waitFor(() => expect(sentToPeer()).toBe(true));
    step = -3_600_000;

    world.endOffscreen();
    await expect(sending).rejects.toThrow("Lost the Ghostly peer");
  }, 15_000);
});

describe("the person's presence told to the next peer, with the device clock stepped since", () => {
  it.each([
    ["active 20 min before, clock back 1 h", "idle", 20 * 60_000, -3_600_000],
    ["active 20 min before, clock back 5 s", "idle", 20 * 60_000, -5_000],
    ["active 20 min before, no step", "idle", 20 * 60_000, 0],
    ["active 1 min before, clock forward 1 h", "active", 60_000, 3_600_000],
    ["active 1 min before, no step", "active", 60_000, 0],
  ] as const)("%s: told %s", async (_name, told, ago, by) => {
    groupPeer();
    const engine = await page();
    await engine.call("setPresence", { presence: "active" });
    passed = ago;
    step = by;

    world.endOffscreen();
    await vi.waitFor(() => expect(engineControl().servers[1]?.handled.some(({ request }) => request.method === "setPresence")).toBe(true), { timeout: 5_000 });
    const presence = engineControl().servers[1].handled.filter(({ request }) => request.method === "setPresence").map(({ request }) => request.params);
    expect(presence).toEqual([{ presence: told }]);
  }, 15_000);
});
