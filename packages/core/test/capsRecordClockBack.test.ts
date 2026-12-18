import { afterEach, describe, expect, it, vi } from "vitest";
import { createIdentity } from "../src/identity";
import { createLink } from "../src/invite";
import type { GhostRecord, SignedPacket } from "../src/pkarr";
import { CAPS_PUBLISH_SPACING_MS, CAPS_REFRESH_MS, CapsExchange, capsDescriptors, emptyCapsState, type CapsContent, type CapsState } from "../src/capsRecord";
import type { PairingCredentials } from "../src/pairedSession";

// covers: chat.caps-record, chat.paired.clock-skew

// `vi.useFakeTimers()` fakes Date, the timers and `performance.now()` together; `setSystemTime` then steps the wall clock
// alone, as an NTP correction or a user changing the time does, while the timers and the monotonic clock run on.

const MIN = 60_000, HOUR = 60 * MIN, DAY = 24 * HOUR;
const IROH = { id: "ab".repeat(32), relay: "https://euw1-1.relay.n0.iroh.iroh.link./", addresses: ["192.0.2.1:4433"] };
const hyper = (k: string) => ({ publicKey: k.repeat(32), host: "192.0.2.7", port: 49737 });
function content(key: string, name = "Ada"): CapsContent {
  return { versions: [1], transports: ["iroh/1", "hyperdht/1", "webrtc/1"], capabilities: ["chat/1", "dht-text/1"],
    extensions: ["ping/1"], descriptors: capsDescriptors({ "iroh/1": IROH, "hyperdht/1": hyper(key) }), name };
}

/** An in-memory Pkarr: what is published under a key is what a read of that key returns. */
function memoryPkarr() {
  const packets = new Map<string, SignedPacket>();
  return {
    publish: vi.fn(async (identity: { pubKeyZ32: string }, records: GhostRecord[]) => {
      packets.set(identity.pubKeyZ32, { pubKeyZ32: identity.pubKeyZ32, timestampMicros: 0n, records });
    }),
    resolve: vi.fn(async (key: string) => packets.get(key) ?? null),
    describe: () => ({ protocol: "memory", relays: [] }),
  };
}

/** One side of a pinned chat, published at 12:00 and run for 5 minutes. */
async function started() {
  vi.useFakeTimers(); vi.setSystemTime(new Date("2026-12-17T12:00:00Z"));
  const link = createLink(), transport = memoryPkarr();
  const credentials: PairingCredentials = { seedB64: createIdentity().seedB64, peerKey: createIdentity().pubKeyZ32 };
  const box = { key: "cd", saved: emptyCapsState() as CapsState };
  const make = (state?: CapsState) => new CapsExchange({ params: link.mine, credentials, transport, local: () => content(box.key), state,
    save: async s => { box.saved = s; } });
  const caps = make();
  caps.start(); await vi.advanceTimersByTimeAsync(0);
  expect(transport.publish).toHaveBeenCalledTimes(1);
  await vi.advanceTimersByTimeAsync(5 * MIN);
  return { transport, box, caps, make };
}

/** The minutes, over `span`, at which a publication went out. */
async function publicationsOver(transport: ReturnType<typeof memoryPkarr>, span: number): Promise<number[]> {
  const base = transport.publish.mock.calls.length, at: number[] = [];
  for (let m = 1; m <= span; m++) {
    await vi.advanceTimersByTimeAsync(MIN);
    while (transport.publish.mock.calls.length > base + at.length) at.push(m);
  }
  return at;
}

afterEach(() => vi.useRealTimers());

const STEPS: [string, number][] = [["no step", 0], ["back 30 min", -30 * MIN], ["back 1 h", -HOUR], ["back 1 day", -DAY], ["forward 1 h", HOUR]];

describe("capability record publication across a device clock step", () => {
  for (const [label, step] of STEPS) {
    it(`a changed record (new HyperDHT key) goes out at once, ${label}, and the spacing holds from there`, async () => {
      const { transport, box, caps } = await started();
      vi.setSystemTime(Date.now() + step);
      box.key = "ef"; await caps.update();
      expect(transport.publish, "the change went out at the update, not after the step").toHaveBeenCalledTimes(2);
      expect(box.saved.rev).toBe(2);
      expect(box.saved.publishedAt, "stamped on the clock as it is now").toBe(Date.now());
      // A second change right after it waits for the spacing again: the step did not turn the spacing off.
      box.key = "01"; await caps.update();
      expect(transport.publish).toHaveBeenCalledTimes(2);
      await vi.advanceTimersByTimeAsync(CAPS_PUBLISH_SPACING_MS);
      expect(transport.publish).toHaveBeenCalledTimes(3);
      expect(box.saved.rev).toBe(3);
      await caps.stop();
    });

    it(`the hourly republish keeps its hour, ${label}`, async () => {
      const { transport, caps } = await started();
      vi.setSystemTime(Date.now() + step);
      expect(await publicationsOver(transport, 4 * 60)).toEqual([55, 115, 175, 235]);
      await caps.stop();
    });
  }

  for (const [label, step] of [["back 1 h", -HOUR], ["back 1 day", -DAY]] as const) {
    it(`a restart with a saved publication dated after now (${label}) republishes at once, then hourly`, async () => {
      const { transport, box, caps, make } = await started();
      await caps.stop();
      vi.setSystemTime(Date.now() + step);
      expect(box.saved.publishedAt! > Date.now()).toBe(true);
      const again = make(box.saved);
      again.start(); await vi.advanceTimersByTimeAsync(0);
      expect(transport.publish, "the refresh went out at start").toHaveBeenCalledTimes(2);
      expect((transport.publish.mock.lastCall as unknown[])[2], "as upkeep: nothing changed").toEqual({ background: true });
      expect(box.saved.rev).toBe(1);
      expect(await publicationsOver(transport, 3 * 60), "one extra publication at most, then the hour").toEqual([60, 120, 180]);
      await again.stop();
    });
  }

  it("a restart with no step keeps the hour of the last publication", async () => {
    const { transport, box, caps, make } = await started();
    await caps.stop();
    const again = make(box.saved);
    again.start(); await vi.advanceTimersByTimeAsync(0);
    expect(transport.publish).toHaveBeenCalledTimes(1);
    expect(await publicationsOver(transport, 2 * 60)).toEqual([55, 115]);
    await again.stop();
  });

  it("a clock set back by less than the time since the publication, then an update with nothing new, keeps the hour", async () => {
    const { transport, caps } = await started();
    await vi.advanceTimersByTimeAsync(35 * MIN);
    vi.setSystemTime(Date.now() - 30 * MIN);
    await caps.update();
    expect(transport.publish, "40 min after the publication: nothing due yet").toHaveBeenCalledTimes(1);
    expect(await publicationsOver(transport, 90)).toEqual([20, 80]);
    await caps.stop();
  });

  it("a step forward makes one republish at the next update, not a flood", async () => {
    const { transport, caps } = await started();
    vi.setSystemTime(Date.now() + HOUR);
    for (let i = 0; i < 5; i++) await caps.update();
    expect(transport.publish).toHaveBeenCalledTimes(2);
    expect(await publicationsOver(transport, 2 * 60)).toEqual([60, 120]);
    await caps.stop();
  });

  it("a newer revision a contact names after a step back is read at once, not after the step", async () => {
    vi.useFakeTimers(); vi.setSystemTime(new Date("2026-12-17T12:00:00Z"));
    const link = createLink(), transport = memoryPkarr(), a = createIdentity(), b = createIdentity();
    let aKey = "cd";
    const aSide = new CapsExchange({ params: link.mine, credentials: { seedB64: a.seedB64, peerKey: b.pubKeyZ32 }, transport,
      local: () => content(aKey), save: async () => {} });
    const bSide = new CapsExchange({ params: link.invite, credentials: { seedB64: b.seedB64, peerKey: a.pubKeyZ32 }, transport,
      local: () => content("99", "Bo"), save: async () => {} });
    aSide.start(); await vi.advanceTimersByTimeAsync(0);
    bSide.start(); await vi.advanceTimersByTimeAsync(0);
    expect(bSide.peer).toMatchObject({ rev: 1 });
    await vi.advanceTimersByTimeAsync(5 * MIN);
    // The contact's new HyperDHT key is out before the step; the envelope naming it arrives after.
    aKey = "ef"; await aSide.update();
    expect(transport.publish).toHaveBeenCalledTimes(3);
    vi.setSystemTime(Date.now() - DAY);
    bSide.peerRev(2); await vi.advanceTimersByTimeAsync(CAPS_PUBLISH_SPACING_MS);
    expect(bSide.peer, "the contact's new HyperDHT key is known").toMatchObject({ rev: 2 });
    await aSide.stop(); await bSide.stop();
  });

  it("with no step, the hourly republish still waits out the hour after a change", async () => {
    const { transport, box, caps } = await started();
    box.key = "ef"; await caps.update();
    expect(transport.publish).toHaveBeenCalledTimes(2);
    expect(await publicationsOver(transport, CAPS_REFRESH_MS / MIN + 1)).toEqual([60]);
    await caps.stop();
  });

  it("a change right after a publication waits only what is left of the spacing when the clock goes back a few seconds", async () => {
    const { transport, box, caps } = await started();
    box.key = "ef"; await caps.update();
    expect(transport.publish).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(20_000);
    vi.setSystemTime(Date.now() - 15_000);
    box.key = "01"; await caps.update();
    expect(transport.publish, "still within the spacing").toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(CAPS_PUBLISH_SPACING_MS - 20_000);
    expect(transport.publish, "the spacing ran out on its own clock, not 15 s later").toHaveBeenCalledTimes(3);
    await caps.stop();
  });
});
