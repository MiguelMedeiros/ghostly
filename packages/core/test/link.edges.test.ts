import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createIdentity, identityFromSeedB64, type Identity } from "../src/identity";
import { BACKGROUND_REQUESTS_PER_MINUTE, DEFAULT_RELAYS, RELAY_REQUESTS_PER_MINUTE, RelayTransport } from "../src/relay";
import { fromBase64Url } from "../src/bytes";
import { buildLinkRecords, emptyLinkRecords } from "../src/records";
import { createLink, type LinkParams } from "../src/invite";
import {
  EXPECT_PEER_MS,
  AWAITING_PEER_MS,
  IDLE_THRESHOLD,
  LinkSession,
  MAX_DHT_TEXT_BYTES,
  OFFER_FAST_MS,
  PRESENCE_HEARTBEAT,
  PRESENCE_WINDOW,
  presenceSeenAt,
  RELAY_POLL_INTERVALS,
  SIGNAL_DUE_READS,
  SIGNAL_OUT_READS,
  STALLED_LOOK_MS,
  TRANSPORTS_GONE_MS,
  WATCH_PEER_MS,
  DEPARTED_READ_MS,
  UNUSED_INVITE_WAIT_MAX_MS,
  countUnusedInvite,
  offerLookWait,
  type LinkSessionEvents,
  type LinkSessionOptions,
} from "../src/link";
import { PKARR_FUTURE_SKEW_MS, type GhostRecord, type SignedPacket } from "../src/pkarr";
import { offerIsFresh } from "../src/signal";
import { DiscoveryBudgetError, type PkarrTransport } from "../src/transport";

// covers: chat.legacy.send, core.records, chat.paired.clock-skew, app.clock-off

const NOW = 1_800_000_000_000;
const I = RELAY_POLL_INTERVALS;

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(NOW);
});
afterEach(() => void vi.useRealTimers());

/** An in-memory Pkarr: the latest packet per key, stamped with the (fake) clock. */
function network() {
  const packets = new Map<string, SignedPacket>();
  const transport = () => {
    const t = {
      failPublish: null as unknown,
      failResolve: null as unknown,
      /** The transport hands back the copy it kept (its budget held the read, its relays rest): the network answered nothing. */
      kept: false,
      answered: new Map<string, number>(),
      readAnsweredAt: (key: string) => t.answered.get(key),
      publish: vi.fn(async (identity: Identity, records: GhostRecord[]) => {
        if (t.failPublish !== null) throw t.failPublish;
        packets.set(identity.pubKeyZ32, { pubKeyZ32: identity.pubKeyZ32, timestampMicros: BigInt(Date.now()) * 1000n, records });
      }),
      resolve: vi.fn(async (key: string) => {
        if (t.failResolve !== null) throw t.failResolve;
        if (t.kept) return t.last.get(key) ?? null;
        t.answered.set(key, Date.now());
        t.last.set(key, packets.get(key) ?? null);
        return packets.get(key) ?? null;
      }),
      describe: () => ({ protocol: "memory", relays: [] }),
      last: new Map<string, SignedPacket | null>(),
    };
    return t satisfies PkarrTransport;
  };
  return { packets, transport };
}

function events() {
  return {
    onDiscoveryError: vi.fn(),
    onMessages: vi.fn(),
    onPresence: vi.fn(),
    onPeerAck: vi.fn(),
    onCallSignal: vi.fn(),
    onRtcSignal: vi.fn(),
    onPeerClock: vi.fn(),
    onStatus: vi.fn(),
    onPoll: vi.fn(),
  } satisfies LinkSessionEvents;
}

function session(params: LinkParams, transport: ReturnType<ReturnType<typeof network>["transport"]>, options: Partial<LinkSessionOptions> = {}) {
  const ev = events();
  const s = new LinkSession({ params, transport, pollIntervals: I, events: ev, ...options });
  return { s, ev, transport };
}

/** Two sessions of the same link on one in-memory network. */
function pair(optionsA: Partial<LinkSessionOptions> = {}, optionsB: Partial<LinkSessionOptions> = {}) {
  const net = network();
  const params = createLink();
  return { net, params, a: session(params.mine, net.transport(), optionsA), b: session(params.invite, net.transport(), optionsB) };
}

const settle = () => vi.advanceTimersByTimeAsync(0);
const lastPoll = (ev: ReturnType<typeof events>) => ev.onPoll.mock.calls.filter(([p]) => !p.polling).at(-1)?.[0].nextInMs;

describe("LinkSession lifecycle", () => {
  it("starts once, and only announces itself when it has something to say", async () => {
    const { a } = pair();
    a.s.start();
    a.s.start();
    await settle();
    expect(a.transport.resolve).toHaveBeenCalledOnce();
    expect(a.transport.publish).not.toHaveBeenCalled();
    expect(a.ev.onStatus.mock.calls.map(([s]) => s)).toEqual(["connecting", "online"]);
    await a.s.stop();
  });

  it("publishes presence at start when advertising services or owing an acknowledgement", async () => {
    const withServices = pair({ getServices: () => [] });
    withServices.a.s.start();
    await settle();
    expect(withServices.a.transport.publish).toHaveBeenCalled();

    const owing = pair({ lastSeenTimestamp: 5 });
    owing.a.s.start();
    await settle();
    expect(owing.a.transport.publish).toHaveBeenCalled();
  });

  it("stops polling once stopped, announces the departure without services, and stops only once", async () => {
    const { a, b } = pair({ getServices: () => [{ id: "atlas", type: "http" }] });
    a.s.start();
    b.s.start();
    await settle();
    await a.s.stop();
    await a.s.stop();
    expect(a.ev.onStatus).toHaveBeenLastCalledWith("offline");
    const resolves = a.transport.resolve.mock.calls.length;
    await vi.advanceTimersByTimeAsync(I.background * 3);
    expect(a.transport.resolve).toHaveBeenCalledTimes(resolves);
    a.s.pollNow();
    expect(a.transport.resolve).toHaveBeenCalledTimes(resolves);

    b.s.pollNow();
    await settle();
    expect(b.ev.onPresence).toHaveBeenLastCalledWith(expect.objectContaining({ online: false, services: null }));
    await b.s.stop(false);
  });

  it("stops quietly without announcing, and survives a failing announcement", async () => {
    const { a } = pair();
    a.s.start();
    await settle();
    await a.s.stop(false);
    expect(a.transport.publish).not.toHaveBeenCalled();

    const other = pair();
    other.a.s.start();
    await settle();
    other.a.transport.failPublish = new Error("relay down");
    await expect(other.a.s.stop()).resolves.toBeUndefined();
  });

  it("ignores results of a poll that finishes after stop", async () => {
    const { a, b } = pair();
    await b.s.sendMessage("hello");
    let answer!: (packet: SignedPacket | null) => void;
    a.transport.resolve.mockImplementationOnce(() => new Promise((resolve) => (answer = resolve)));
    a.s.start();
    await a.s.stop(false);
    answer(null);
    await settle();
    expect(a.ev.onMessages).not.toHaveBeenCalled();
    expect(a.ev.onStatus.mock.calls.map(([s]) => s)).toEqual(["connecting", "offline"]);
  });
});

describe("LinkSession messages", () => {
  it("delivers new messages once, acknowledges them, and the sender drops them on the ack", async () => {
    const { a, b } = pair();
    a.s.start();
    b.s.start();
    await settle();
    expect(await a.s.sendMessage("one", NOW - 2)).toBeNull();
    expect(await a.s.sendMessage("two", NOW - 1)).toBeNull();

    b.s.pollNow();
    await settle();
    expect(b.ev.onMessages).toHaveBeenCalledOnce();
    expect(b.ev.onMessages.mock.calls[0][0].map((m: { text: string }) => m.text)).toEqual(["one", "two"]);
    b.s.pollNow();
    await settle();
    expect(b.ev.onMessages).toHaveBeenCalledOnce();

    a.s.pollNow();
    await settle();
    expect(a.ev.onPeerAck).toHaveBeenCalledWith(NOW - 1);
    expect(a.s.takeUnacknowledged()).toEqual([]);
    await a.s.stop(false);
    await b.s.stop(false);
  });

  it("does not deliver messages older than what is already stored", async () => {
    const { a, b } = pair({}, { lastSeenTimestamp: NOW - 1 });
    await a.s.sendMessage("old", NOW - 1);
    b.s.start();
    await settle();
    expect(b.ev.onMessages).not.toHaveBeenCalled();
    await a.s.sendMessage("new", NOW);
    b.s.pollNow();
    await settle();
    expect(b.ev.onMessages.mock.calls[0][0].map((m: { text: string }) => m.text)).toEqual(["new"]);
    await b.s.stop(false);
  });

  it("accepts a message of exactly the DHT limit in bytes and refuses one byte more", async () => {
    const { a } = pair();
    expect(await a.s.sendMessage("é".repeat(MAX_DHT_TEXT_BYTES / 2))).toBeNull();
    const refused = await a.s.sendMessage(`${"é".repeat(MAX_DHT_TEXT_BYTES / 2)}x`);
    expect(refused).toContain(`${MAX_DHT_TEXT_BYTES + 1} bytes, max ${MAX_DHT_TEXT_BYTES}`);
    expect(a.transport.publish).toHaveBeenCalledOnce();
  });

  it("queues a message whose publish failed and retries it later", async () => {
    const { a } = pair();
    a.s.start();
    await settle();
    a.transport.failPublish = new Error("relay down");
    expect(await a.s.sendMessage("queued")).toBeNull();
    expect(a.ev.onStatus).toHaveBeenLastCalledWith("error");
    const attempts = a.transport.publish.mock.calls.length;
    a.transport.failPublish = null;
    await vi.advanceTimersByTimeAsync(4_000);
    expect(a.transport.publish.mock.calls.length).toBeGreaterThan(attempts);
    expect(a.s.takeUnacknowledged().map((m) => m.m)).toEqual(["queued"]);
    await a.s.stop(false);
  });

  it("hands unacknowledged messages over to the data link once, reporting them as acknowledged", async () => {
    const { a } = pair();
    await a.s.sendMessage("x", 10);
    await a.s.sendMessage("y", 30);
    await a.s.sendMessage("z", 20);
    expect(a.s.takeUnacknowledged().map((m) => m.m)).toEqual(["x", "y", "z"]);
    expect(a.ev.onPeerAck).toHaveBeenCalledWith(30);
    expect(a.s.takeUnacknowledged()).toEqual([]);
    expect(a.ev.onPeerAck).toHaveBeenCalledOnce();
  });
});

describe("LinkSession presence and signals", () => {
  it("sees an advertising peer as online with its nick, and offline once its packet is too old", async () => {
    const { a, b } = pair({}, { getServices: () => [{ id: "atlas", type: "http" }], nick: "Bob" });
    b.s.start();
    await settle();
    await b.s.stop(false);
    a.s.start();
    await settle();
    expect(a.s.peerPresence).toEqual({ online: true, lastPacketAt: NOW, seenAt: NOW, nick: "Bob", services: [{ id: "atlas", type: "http" }] });

    vi.setSystemTime(NOW + PRESENCE_WINDOW);
    a.s.pollNow();
    await settle();
    expect(a.s.peerPresence).toMatchObject({ online: false, lastPacketAt: NOW, services: null });
    await a.s.stop(false);
  });

  it("clears an empty nick and publishes the new one", async () => {
    const { a, b } = pair({ nick: "Alice" });
    a.s.setNick("");
    await a.s.refreshAdvertisement();
    b.s.start();
    await settle();
    expect(b.s.peerPresence.nick).toBeUndefined();
    a.s.setNick("Al");
    await a.s.refreshAdvertisement();
    b.s.pollNow();
    await settle();
    expect(b.s.peerPresence.nick).toBe("Al");
    await b.s.stop(false);
  });

  it("republishes presence on the heartbeat only while advertising", async () => {
    let services: { id: string; type: string }[] | undefined = [];
    const { a } = pair({ getServices: () => services });
    a.s.start();
    await settle();
    const before = a.transport.publish.mock.calls.length;
    await vi.advanceTimersByTimeAsync(PRESENCE_HEARTBEAT);
    expect(a.transport.publish.mock.calls.length).toBe(before + 1);
    services = undefined;
    await vi.advanceTimersByTimeAsync(PRESENCE_HEARTBEAT);
    expect(a.transport.publish.mock.calls.length).toBe(before + 1);
    await a.s.stop(false);
  });

  it("republishes presence in the background while the data link is up, and as a chat's write otherwise or with something new", async () => {
    // A profile's live chats must not take the relays' requests its groups need (a daemon with 30 live chats, 2026-10-08).
    const { a, b } = pair({ getServices: () => [] }, { getServices: () => [] });
    a.s.start();
    b.s.start();
    await settle();
    const lastPublish = () => (a.transport.publish.mock.lastCall as unknown[] | undefined)?.[2];
    a.s.setDataLinkOpen(true);
    await vi.advanceTimersByTimeAsync(PRESENCE_HEARTBEAT);
    expect(lastPublish()).toEqual({ background: true });
    // Held back by the budget, it goes again in the background.
    a.transport.failPublish = new DiscoveryBudgetError(1_000);
    await vi.advanceTimersByTimeAsync(PRESENCE_HEARTBEAT);
    a.transport.failPublish = null;
    const held = a.transport.publish.mock.calls.length;
    await vi.advanceTimersByTimeAsync(5_000);
    expect(a.transport.publish.mock.calls.length).toBeGreaterThan(held);
    expect(lastPublish()).toEqual({ background: true });
    // A change to say is not upkeep.
    await a.s.refreshAdvertisement();
    expect(lastPublish()).toBeUndefined();
    // Nor is the heartbeat once the data link is down: the contact may be looking for this side.
    a.s.setDataLinkOpen(false);
    await vi.advanceTimersByTimeAsync(PRESENCE_HEARTBEAT);
    expect(lastPublish()).toBeUndefined();
    // An offer goes as a signal; taking it back (the session opened, or the attempt ended) is upkeep.
    await a.s.setRtcSignal('{"t":"o"}');
    expect(lastPublish()).toEqual({ signal: true });
    await a.s.setRtcSignal(null);
    expect(lastPublish()).toEqual({ background: true });
    // The contact went away (its last packet says so): nobody waits on the heartbeat, it is upkeep again.
    await b.s.stop(true);
    await vi.advanceTimersByTimeAsync(PRESENCE_HEARTBEAT);
    expect(a.s.peerPresence.online).toBe(false);
    expect(lastPublish()).toEqual({ background: true });
    // Something new for it is not.
    await a.s.sendMessage("for later");
    expect(lastPublish()).toBeUndefined();
    await a.s.stop(false);
  });

  it("a background write the budget holds back for a while goes again when its share frees, not every 4 s; a chat's write keeps its turn", async () => {
    // An idle admin's daemon built and signed 1,041 packets in 9 minutes that the budget refused again (bug hunt, 2026-10-19).
    const { a, b } = pair({ getServices: () => [] }, { getServices: () => [] });
    a.s.start();
    b.s.start();
    await settle();
    const lastPublish = () => (a.transport.publish.mock.lastCall as unknown[] | undefined)?.[2];
    a.s.setDataLinkOpen(true);
    a.transport.failPublish = new DiscoveryBudgetError(30_000);
    await vi.advanceTimersByTimeAsync(PRESENCE_HEARTBEAT);
    expect(lastPublish()).toEqual({ background: true });
    const held = a.transport.publish.mock.calls.length;
    await vi.advanceTimersByTimeAsync(25_000);
    expect(a.transport.publish.mock.calls.length).toBe(held);
    // Its share frees: it goes.
    a.transport.failPublish = null;
    await vi.advanceTimersByTimeAsync(5_000);
    expect(a.transport.publish.mock.calls.length).toBe(held + 1);
    expect(lastPublish()).toEqual({ background: true });
    // A chat's write held back the same way tries again within 4 s, which keeps it first in line (`WRITE_FIRST_MS`).
    a.transport.failPublish = new DiscoveryBudgetError(30_000);
    expect(await a.s.sendMessage("held")).toBeNull();
    expect(lastPublish()).toBeUndefined();
    const chat = a.transport.publish.mock.calls.length;
    await vi.advanceTimersByTimeAsync(4_000);
    expect(a.transport.publish.mock.calls.length).toBeGreaterThan(chat);
    a.transport.failPublish = null;
    await a.s.stop(false);
  });

  it("raises each call and RTC signal once, not on every poll", async () => {
    const { a, b } = pair();
    b.s.start();
    await b.s.setCallSignal("ring");
    await b.s.setRtcSignal('{"t":"o"}');
    a.s.start();
    await settle();
    a.s.pollNow();
    await settle();
    expect(a.ev.onCallSignal.mock.calls).toEqual([["ring"]]);
    // The first read of the run found it: nothing says since when it can be there.
    expect(a.ev.onRtcSignal.mock.calls).toEqual([['{"t":"o"}', undefined]]);

    await b.s.setCallSignal("ring again");
    a.s.pollNow();
    await settle();
    expect(a.ev.onCallSignal.mock.calls).toEqual([["ring"], ["ring again"]]);
    await a.s.stop(false);
    await b.s.stop(false);
  });

  it("says how a signal was seen to come: the read before it, and the peer's packet that read found", async () => {
    const { a, b } = pair({}, { getServices: () => [] });
    b.s.start();
    await settle();
    a.s.start();
    await settle();
    // The peer's packet was there at NOW, with no signal; the signal comes in its next one.
    vi.setSystemTime(NOW + 4_000);
    await b.s.setRtcSignal('{"t":"o"}');
    vi.setSystemTime(NOW + 6_000);
    a.s.pollNow();
    await settle();
    expect(a.ev.onRtcSignal.mock.calls).toEqual([['{"t":"o"}', { since: NOW, after: NOW }]]);
    await a.s.stop(false);
    await b.s.stop(false);
  });

  it.each([
    ["ten years", BigInt(NOW + 10 * 365 * 86_400_000) * 1000n], ["as far as a packet's date goes", 2n ** 64n - 1n],
  ])("a packet under the peer's key dated %s ahead holds the peer's later offers against no later than readers take a date", async (_, timestampMicros) => {
    // Anyone holding the invite holds the key the peer's records go under, and dates its packet as it likes.
    const { net, params, a, b } = pair({}, { getServices: () => [] });
    const theirs = identityFromSeedB64(params.invite.seedB64).pubKeyZ32;
    b.s.start();
    await settle();
    a.s.start();
    await settle();
    const ahead = buildLinkRecords(theirs, { messages: [], ackTimestamp: 0, services: [] }, fromBase64Url(params.invite.encKeyB64)).records;
    net.packets.set(theirs, { pubKeyZ32: theirs, timestampMicros, records: ahead });
    vi.setSystemTime(NOW + 4_000);
    a.s.pollNow();
    await settle();
    // The peer's own packet replaces it, its offer in it, made once that far date's bound has passed.
    const offerAt = NOW + 4_000 + PKARR_FUTURE_SKEW_MS + 1_000, offer = JSON.stringify({ t: "o", ts: offerAt });
    vi.setSystemTime(offerAt);
    await b.s.setRtcSignal(offer);
    vi.setSystemTime(offerAt + 2_000);
    a.s.pollNow();
    await settle();
    expect(a.ev.onRtcSignal.mock.calls).toEqual([[offer, { since: NOW + 4_000, after: NOW + 4_000 + PKARR_FUTURE_SKEW_MS }]]);
    expect(offerIsFresh(offerAt, a.ev.onRtcSignal.mock.calls[0][1], offerAt + 2_000)).toBe(true);
    await a.s.stop(false);
    await b.s.stop(false);
  });

  it("a read that found nothing of the peer's, or only the inviter's empty packet, says so: there is no packet to hold a signal against", async () => {
    for (const placeholder of [false, true]) {
      const { net, params, a, b } = pair(); const theirs = identityFromSeedB64(params.invite.seedB64).pubKeyZ32;
      if (placeholder) net.packets.set(theirs, { pubKeyZ32: theirs, timestampMicros: BigInt(NOW - 60_000) * 1000n, records: emptyLinkRecords() });
      a.s.start();
      await settle();
      vi.setSystemTime(NOW + 4_000);
      b.s.start();
      await b.s.setRtcSignal('{"t":"o"}');
      vi.setSystemTime(NOW + 6_000);
      a.s.pollNow();
      await settle();
      expect(a.ev.onRtcSignal.mock.calls, placeholder ? "after the empty packet" : "after nothing").toEqual([['{"t":"o"}', { since: NOW, after: null }]]);
      await a.s.stop(false);
      await b.s.stop(false);
      vi.setSystemTime(NOW);
    }
  });

  it("a copy the transport kept is not a read: a signal that shows up after one was not seen to come", async () => {
    // The relays' budget held the read, or every relay rested: `resolve` handed back what it had, and the record may
    // have held the signal all along (a relay that lagged, a packet days old).
    const { a, b } = pair();
    a.transport.kept = true;
    a.s.start();
    await settle();
    a.s.pollNow();
    await settle();
    vi.setSystemTime(NOW + 4_000);
    b.s.start();
    await b.s.setRtcSignal('{"t":"o"}');
    a.transport.kept = false;
    vi.setSystemTime(NOW + 6_000);
    a.s.pollNow();
    await settle();
    expect(a.ev.onRtcSignal.mock.calls).toEqual([['{"t":"o"}', undefined]]);
    // Nor does a transport that cannot say whether the network answered give one.
    const blind = pair();
    (blind.a.transport as { readAnsweredAt?: unknown }).readAnsweredAt = undefined;
    blind.a.s.start();
    await settle();
    blind.b.s.start();
    await blind.b.s.setRtcSignal('{"t":"o"}');
    blind.a.s.pollNow();
    await settle();
    expect(blind.a.ev.onRtcSignal.mock.calls).toEqual([['{"t":"o"}', undefined]]);
    for (const side of [a, b, blind.a, blind.b]) await side.s.stop(false);
  });

  /** The peer's packet as its own clock dated it: `skew` ms from this one. */
  const dateBy = (net: ReturnType<typeof network>, skew: number) => {
    for (const [key, packet] of net.packets) net.packets.set(key, { ...packet, timestampMicros: packet.timestampMicros + BigInt(skew) * 1000n });
  };

  it.each([
    ["two minutes behind", -2 * 60_000], ["an hour behind", -60 * 60_000], ["two minutes ahead", 2 * 60_000], ["an hour ahead", 60 * 60_000],
  ])("counts how long ago a peer whose clock is %s published on this clock, once it has read its record before", async (_, skew) => {
    const { net, a, b } = pair({}, { getServices: () => [] });
    a.s.start();
    await settle();
    vi.setSystemTime(NOW + 5_000);
    b.s.start();
    await settle();
    await b.s.stop(false);
    dateBy(net, skew);
    vi.setSystemTime(NOW + 8_000);
    a.s.pollNow();
    await settle();
    // Its packet is named by its own time, and was seen to come between this run's last two reads.
    expect(a.s.peerPresence).toMatchObject({ online: true, lastPacketAt: NOW + 5_000 + skew });
    expect(presenceSeenAt(a.s.peerPresence)).toBeGreaterThanOrEqual(NOW);
    expect(presenceSeenAt(a.s.peerPresence)).toBeLessThanOrEqual(NOW + 8_000);
    // The same packet read again is no newer.
    const seen = presenceSeenAt(a.s.peerPresence);
    vi.setSystemTime(NOW + 20_000);
    a.s.pollNow();
    await settle();
    expect(presenceSeenAt(a.s.peerPresence)).toBe(seen);
    // Gone once it is as old as presence lasts, counted here.
    vi.setSystemTime(seen + PRESENCE_WINDOW);
    a.s.pollNow();
    await settle();
    expect(a.s.peerPresence).toMatchObject({ online: false, services: null });
    await a.s.stop(false);
  });

  it("the first read of a run has only the packet's own time: never newer than the read, and a clock behind looks that much older", async () => {
    const ahead = pair({}, { getServices: () => [] });
    ahead.b.s.start();
    await settle();
    await ahead.b.s.stop(false);
    dateBy(ahead.net, 60 * 60_000);
    vi.setSystemTime(NOW + 1_000);
    ahead.a.s.start();
    await settle();
    expect(ahead.a.s.peerPresence).toMatchObject({ online: true, lastPacketAt: NOW + 60 * 60_000, seenAt: NOW + 1_000 });
    await ahead.a.s.stop(false);

    vi.setSystemTime(NOW);
    const behind = pair({}, { getServices: () => [] });
    behind.b.s.start();
    await settle();
    await behind.b.s.stop(false);
    dateBy(behind.net, -60 * 60_000);
    behind.a.s.start();
    await settle();
    expect(behind.a.s.peerPresence).toMatchObject({ online: false, seenAt: NOW - 60 * 60_000 });
    await behind.a.s.stop(false);
  });

  it("says what a peer's clock reads against this one when its packet comes between two reads, and nothing for one the first read finds", async () => {
    const { net, a, b } = pair({}, { getServices: () => [] });
    a.s.start();
    await settle();
    vi.setSystemTime(NOW + 4_000);
    b.s.start();
    await settle();
    await b.s.stop(false);
    // The peer's clock is two minutes ahead: that is what dated its packet.
    for (const [key, packet] of net.packets) net.packets.set(key, { ...packet, timestampMicros: packet.timestampMicros + 120_000_000n });
    vi.setSystemTime(NOW + 6_000);
    a.s.pollNow();
    await settle();
    expect(a.ev.onPeerClock.mock.calls).toEqual([[NOW + 4_000 + 120_000, NOW, NOW + 6_000]]);
    // The same packet read again says nothing new.
    a.s.pollNow();
    await settle();
    expect(a.ev.onPeerClock).toHaveBeenCalledOnce();
    await a.s.stop(false);

    // A session that starts with the packet already there cannot tell how long it has been there.
    const late = pair({}, { getServices: () => [] });
    late.b.s.start();
    await settle();
    late.a.s.start();
    await settle();
    expect(late.a.ev.onPeerClock).not.toHaveBeenCalled();
    await late.a.s.stop(false);
    await late.b.s.stop(false);
  });

  it("keeps the RTC signal out of packets published while not running", async () => {
    const { a, b } = pair();
    await b.s.setRtcSignal("sig");
    a.s.start();
    await settle();
    expect(a.ev.onRtcSignal).not.toHaveBeenCalled();
    await a.s.stop(false);
  });

  it("does not republish an unchanged RTC signal, and reports a failed publish only when asked", async () => {
    const { a } = pair();
    await a.s.setRtcSignal("sig");
    await a.s.setRtcSignal("sig");
    expect(a.transport.publish).toHaveBeenCalledOnce();

    a.transport.failPublish = new Error("relay down");
    await expect(a.s.setRtcSignal("other")).resolves.toBeUndefined();
    await expect(a.s.setRtcSignal(null, true)).rejects.toThrow("relay down");
  });

  it("marks as signaling the publish of a new offer or answer, the fast reads for the answer to its offer and the first ones after its answer, nothing else", async () => {
    const { a } = pair({ getServices: () => [] });
    a.s.start();
    await settle();
    const lastPublish = () => (a.transport.publish.mock.lastCall as unknown[] | undefined)?.[2];
    const lastRead = () => (a.transport.resolve.mock.lastCall as unknown[] | undefined)?.[1];
    expect(lastPublish()).toBeUndefined();
    expect(lastRead()).not.toHaveProperty("signal");
    // An offer: its publish is signaling, and so are the fast reads for its answer once it is out.
    a.s.setFastPoll(true, true);
    await a.s.setRtcSignal('{"t":"o"}');
    expect(lastPublish()).toEqual({ signal: true });
    a.s.pollNow();
    await settle();
    expect(lastRead()).toMatchObject({ urgent: true, signal: true });
    // The same signal again (a presence refresh) is not.
    await a.s.refreshAdvertisement();
    expect(lastPublish()).toBeUndefined();
    // Fast reads that wait for no answer of ours (an answer sent, the peer expected) are not signaling.
    a.s.setFastPoll(true);
    a.s.pollNow();
    await settle();
    expect(lastRead()).toMatchObject({ urgent: true });
    expect(lastRead()).not.toHaveProperty("signal");
    // An answer: its first fast reads are signaling (the offerer may have given up the offer it answered and made another).
    await a.s.setRtcSignal('{"t":"a"}');
    expect(lastPublish()).toEqual({ signal: true });
    // (The first read is the one a new signal makes at once.)
    await settle();
    expect(lastRead()).toMatchObject({ urgent: true, signal: true });
    for (let i = 1; i < SIGNAL_OUT_READS; i++) {
      a.s.pollNow();
      await settle();
      expect(lastRead()).toMatchObject({ urgent: true, signal: true });
    }
    a.s.pollNow();
    await settle();
    expect(lastRead()).not.toHaveProperty("signal");
    await a.s.stop(false);
  });

  it("marks as signaling the first fast reads once the contact's offer is due, not one the budget held back, until one finds it", async () => {
    const { a, b } = pair({ getServices: () => [] }, { getServices: () => [] });
    a.s.start();
    b.s.start();
    await settle();
    const lastRead = () => (a.transport.resolve.mock.lastCall as unknown[] | undefined)?.[1];
    // The peer expected: fast reads, not signaling.
    a.s.expectPeer();
    await settle();
    expect(lastRead()).toMatchObject({ urgent: true });
    expect(lastRead()).not.toHaveProperty("signal");
    // Its offer due now (the chat left DHT only on both sides): the first reads are.
    a.s.expectPeer(false, true);
    await settle();
    expect(lastRead()).toMatchObject({ urgent: true, signal: true });
    // One the relays' budget held back asked them nothing: it is not counted.
    a.transport.failResolve = new DiscoveryBudgetError(5_000);
    a.s.pollNow();
    await settle();
    a.transport.failResolve = null;
    for (let i = 1; i < SIGNAL_DUE_READS; i++) {
      a.s.pollNow();
      await settle();
      expect(lastRead()).toMatchObject({ urgent: true, signal: true });
    }
    a.s.pollNow();
    await settle();
    expect(lastRead()).not.toHaveProperty("signal");
    // Due again, and the first read finds the offer: what follows reads as its answer's, not as more of these.
    await b.s.setRtcSignal('{"t":"o"}');
    a.s.expectPeer(false, true);
    await settle();
    expect(lastRead()).toMatchObject({ signal: true });
    expect(a.ev.onRtcSignal).toHaveBeenCalledOnce();
    a.s.pollNow();
    await settle();
    expect(lastRead()).not.toHaveProperty("signal");
    await a.s.stop(false);
    await b.s.stop(false);
  });

  it("does not publish the RTC signal or services in its departure packet", async () => {
    const { a, b } = pair({ getServices: () => [] });
    a.s.start();
    await a.s.setRtcSignal("sig");
    await a.s.stop();
    b.s.start();
    await settle();
    expect(b.ev.onRtcSignal).not.toHaveBeenCalled();
    expect(b.s.peerPresence.online).toBe(false);
    await b.s.stop(false);
  });

  it("tells whether an RTC signal still fits in the packet", () => {
    const { a } = pair();
    expect(a.s.fitsRtcSignal("x".repeat(100))).toBe(true);
    expect(a.s.fitsRtcSignal("x".repeat(5_000))).toBe(false);
  });
});

describe("LinkSession discovery errors", () => {
  it("reports read failures and clears them when a read succeeds", async () => {
    const { a } = pair();
    a.transport.failResolve = new Error("timeout");
    a.s.start();
    await settle();
    expect(a.ev.onDiscoveryError).toHaveBeenLastCalledWith("Could not read discovery: timeout");
    expect(a.ev.onStatus).toHaveBeenLastCalledWith("error");
    a.transport.failResolve = null;
    a.s.pollNow();
    await settle();
    expect(a.ev.onDiscoveryError).toHaveBeenLastCalledWith(null);
    expect(a.ev.onStatus).toHaveBeenLastCalledWith("online");
    await a.s.stop(false);
  });

  it("reports publish and read failures together, including thrown non-errors", async () => {
    const { a } = pair();
    a.transport.failResolve = "offline";
    a.transport.failPublish = 503;
    a.s.start();
    await settle();
    await a.s.refreshAdvertisement();
    expect(a.ev.onDiscoveryError).toHaveBeenLastCalledWith("Could not read discovery: offline. Could not publish discovery: 503");
    await a.s.stop(false);
  });

  it("retries a failed publish after a pause while running", async () => {
    const { a } = pair();
    a.s.start();
    await settle();
    a.transport.failPublish = new Error("down");
    await a.s.setCallSignal("ring");
    const attempts = a.transport.publish.mock.calls.length;
    a.transport.failPublish = null;
    await vi.advanceTimersByTimeAsync(4_000);
    expect(a.transport.publish.mock.calls.length).toBe(attempts + 1);
    expect(a.ev.onDiscoveryError).toHaveBeenLastCalledWith(null);
    await a.s.stop(false);
  });

  it("coalesces publishes requested while one is in flight into a single follow-up", async () => {
    const { a } = pair();
    let release!: () => void;
    a.transport.publish.mockImplementationOnce(() => new Promise<void>((resolve) => (release = resolve)));
    a.s.start();
    const first = a.s.refreshAdvertisement();
    const more = [a.s.refreshAdvertisement(), a.s.refreshAdvertisement(), a.s.refreshAdvertisement()];
    release();
    await Promise.all([first, ...more]);
    expect(a.transport.publish).toHaveBeenCalledTimes(2);
    await a.s.stop(false);
  });
});

describe("LinkSession poll pacing", () => {
  it("resume offers that share their looks wait their count's share, and one on screen, stopped or answered leaves the count", async () => {
    const net = network();
    const relays = net.transport();
    const chats = Array.from({ length: 5 }, () => session(createLink().mine, relays));
    const look = async (chat: (typeof chats)[number]) => { chat.s.pollNow(); await settle(); return lastPoll(chat.ev); };
    for (const chat of chats) chat.s.start();
    await settle();
    for (const chat of chats) { chat.s.setFastPoll(true, true, true); await chat.s.setRtcSignal('{"t":"o"}'); }
    await settle();
    for (const chat of chats) expect(await look(chat)).toBe(offerLookWait(5));
    // The chat on screen looks at its own pace, and is no longer counted.
    chats[0].s.setActive(true);
    expect(await look(chats[0])).toBe(I.fast);
    expect(await look(chats[4])).toBe(offerLookWait(4));
    // A chat that stops (removed) leaves the count at once.
    await chats[1].s.stop(false);
    expect(await look(chats[4])).toBe(offerLookWait(3));
    // So does one whose offer was answered (its window ended), at its next read.
    chats[2].s.setFastPoll(false);
    await look(chats[2]);
    expect(await look(chats[4])).toBe(offerLookWait(2));
    // Another app's relays (another transport) share nothing with these.
    const other = session(createLink().mine, net.transport());
    other.s.start();
    await settle();
    other.s.setFastPoll(true, true, true);
    await other.s.setRtcSignal('{"t":"o"}');
    expect(await look(other)).toBe(offerLookWait(1));
    for (const chat of [...chats, other]) await chat.s.stop(false);
  });

  it("waits at the active pace for a contact never seen, then falls back to the background pace", async () => {
    const { a } = pair();
    a.s.start();
    await settle();
    expect(lastPoll(a.ev)).toBe(I.active);
    vi.setSystemTime(NOW + AWAITING_PEER_MS);
    a.s.pollNow();
    await settle();
    expect(lastPoll(a.ev)).toBe(I.background);
    await a.s.stop(false);
  });

  it("a clock set back during a read took no time: the next read waits its interval, not the step on top", async () => {
    const { a } = pair();
    a.s.start();
    await settle();
    expect(lastPoll(a.ev)).toBe(I.active);
    let answer!: () => void;
    a.transport.resolve.mockImplementationOnce(async () => { await new Promise<void>(resolve => { answer = resolve; }); return null; });
    a.s.pollNow();
    await settle();
    // The system clock is corrected an hour back while the relays answer.
    vi.setSystemTime(NOW - 3_600_000);
    answer();
    await settle();
    expect(lastPoll(a.ev)).toBe(I.active);
    await a.s.stop(false);
  });

  it("reads an invite nobody used less often once no longer awaited, and at the background pace once its contact shows", async () => {
    const { a, b } = pair({ invite: () => true }, { getServices: () => [{ id: "atlas", type: "http" }] });
    // Among enough other unused invites of the app that their count asks for the longest wait.
    for (let i = 0; i < 29; i++) countUnusedInvite(a.transport, {}, true);
    a.s.start();
    await settle();
    vi.setSystemTime(NOW + 3 * AWAITING_PEER_MS);
    a.s.pollNow();
    await settle();
    expect(lastPoll(a.ev)).toBe(UNUSED_INVITE_WAIT_MAX_MS);
    b.s.start();
    await settle();
    a.s.pollNow();
    await settle();
    expect(a.s.peerPresence.lastPacketAt).toBeGreaterThan(0);
    expect(lastPoll(a.ev)).toBe(I.background);
    await a.s.stop(false);
    await b.s.stop(false);
  });

  it("counts that wait from when the chat was made: a saved chat reads in the background from its first read of a start", async () => {
    // Made a month ago, its contact away since (no packet at the relays): no invite just sent.
    const old = pair({ awaitingSince: NOW - 30 * 86_400_000 });
    old.a.s.start();
    await settle();
    expect(old.a.transport.resolve).toHaveBeenLastCalledWith(old.params.mine.peerPubKeyZ32, { background: true, urgent: false }, false);
    expect(lastPoll(old.a.ev)).toBe(I.background);
    await old.a.s.stop(false);
    // Made three minutes ago, and the app opened again: the invite is awaited for the seven minutes left.
    const recent = pair({ awaitingSince: NOW - 3 * 60_000 });
    recent.a.s.start();
    await settle();
    expect(lastPoll(recent.a.ev)).toBe(I.active);
    vi.setSystemTime(NOW + AWAITING_PEER_MS - 3 * 60_000);
    recent.a.s.pollNow();
    await settle();
    expect(lastPoll(recent.a.ev)).toBe(I.background);
    await recent.a.s.stop(false);
    // Made when this device's clock was ahead: awaited ten minutes from this start, no longer.
    vi.setSystemTime(NOW);
    const ahead = pair({ awaitingSince: NOW + 86_400_000 });
    ahead.a.s.start();
    await settle();
    expect(lastPoll(ahead.a.ev)).toBe(I.active);
    vi.setSystemTime(NOW + AWAITING_PEER_MS);
    ahead.a.s.pollNow();
    await settle();
    expect(lastPoll(ahead.a.ev)).toBe(I.background);
    await ahead.a.s.stop(false);
  });

  it("says the chat is on screen while it is not live, in its reads and its offer", async () => {
    const { a } = pair();
    a.s.start();
    await settle();
    const options = (fn: { mock: { calls: unknown[][] } }, at: number) => fn.mock.calls.at(-1)?.[at] as { front?: boolean } | undefined;
    expect(options(a.transport.resolve, 1)?.front).toBeUndefined();
    a.s.setActive(true);
    await settle();
    expect(options(a.transport.resolve, 1)?.front).toBe(true);
    await a.s.setRtcSignal("offer");
    expect(options(a.transport.publish, 2)).toMatchObject({ signal: true, front: true });
    a.s.setDataLinkOpen(true);
    await vi.advanceTimersByTimeAsync(I.connected + 1_000);
    expect(options(a.transport.resolve, 1)?.front).toBeUndefined();
    await a.s.stop(false);
  });

  it("50 saved chats started together leave the relays' minute room for what the app writes", async () => {
    const requests: { at: number; method: string; host: string }[] = [];
    const fetchFn = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const method = init?.method ?? "GET";
      requests.push({ at: Date.now() - NOW, method, host: new URL(String(input)).host });
      return new Response(null, { status: method === "PUT" ? 204 : 404 });
    }) as typeof fetch;
    const relays = new RelayTransport({ relays: DEFAULT_RELAYS, fetch: fetchFn, log: () => {} });
    // Chats made a month ago, their contacts away: nothing under their keys.
    const chats = Array.from({ length: 50 }, () => new LinkSession({ params: createLink().mine, transport: relays, pollIntervals: I, awaitingSince: NOW - 30 * 86_400_000 }));
    for (const chat of chats) chat.start();
    // The app's own records go out 15 s into a start (the DID record), a message whenever it is sent.
    await vi.advanceTimersByTimeAsync(15_000);
    const reads = requests.filter((r) => r.method === "GET").length;
    await expect(relays.publish(createIdentity(), [{ label: "_ts", value: "1" }])).resolves.toBeUndefined();
    expect(requests.filter((r) => r.method === "PUT").map((r) => r.at)).toEqual(DEFAULT_RELAYS.map(() => 15_000));
    // The chats' reads took the background share of each relay's minute, not the minute: 20 on a relay of 30 or 60,
    // two thirds of pkarr.miguelmedeiros.dev's 5, so its write still went out there.
    expect(reads).toBe(2 * BACKGROUND_REQUESTS_PER_MINUTE + Math.ceil(RELAY_REQUESTS_PER_MINUTE["https://pkarr.miguelmedeiros.dev"] * 2 / 3));
    for (const chat of chats) await chat.stop(false);
  });

  it("polls fast while signaling, for a bounded time", async () => {
    const { a } = pair();
    a.s.start();
    await settle();
    a.s.setFastPoll(true);
    await settle();
    expect(lastPoll(a.ev)).toBe(I.fast);
    vi.setSystemTime(NOW + 45_000);
    a.s.pollNow();
    await settle();
    expect(lastPoll(a.ev)).toBe(I.active);
    a.s.setFastPoll(false);
    await a.s.stop(false);
  });

  it("looks fast for a while when an offer is on its way, then falls back; a longer fast window is kept", async () => {
    const { a, b } = pair();
    await b.s.refreshAdvertisement();
    a.s.start();
    await settle();
    expect(lastPoll(a.ev)).toBe(I.background); // the peer was seen: no longer awaiting it
    const polls = a.transport.resolve.mock.calls.length;
    a.s.expectPeer();
    await settle();
    expect(a.transport.resolve).toHaveBeenCalledTimes(polls + 1); // looks at once
    expect(lastPoll(a.ev)).toBe(I.fast);
    vi.setSystemTime(NOW + EXPECT_PEER_MS - 1);
    a.s.pollNow();
    await settle();
    expect(lastPoll(a.ev)).toBe(I.fast);
    // Then it slows down step by step: twice the fast pace, then as long as the window has been over, up to its pace.
    vi.setSystemTime(NOW + EXPECT_PEER_MS);
    a.s.pollNow();
    await settle();
    expect(lastPoll(a.ev)).toBe(2 * I.fast);
    const steps: number[] = [];
    for (const after of [6_000, 12_000, 24_000, I.background, 2 * I.background]) {
      vi.setSystemTime(NOW + EXPECT_PEER_MS + after);
      a.s.pollNow();
      await settle();
      steps.push(lastPoll(a.ev));
    }
    expect(steps).toEqual([6_000, 12_000, 24_000, I.background, I.background]);

    // Signaling's own fast window (45 s) is longer: awaiting an offer does not cut it short, nor poll again.
    a.s.setFastPoll(true);
    await settle();
    const before = a.transport.resolve.mock.calls.length;
    a.s.expectPeer();
    await settle();
    expect(a.transport.resolve).toHaveBeenCalledTimes(before);
    vi.setSystemTime(NOW + EXPECT_PEER_MS + 40_000);
    a.s.pollNow();
    await settle();
    expect(lastPoll(a.ev)).toBe(I.fast);
    await a.s.stop(false);
  });

  it("a clock set back while looking fast or watching a contact gone ends those windows on time, not the step later", async () => {
    const { a, b } = pair();
    await b.s.refreshAdvertisement();
    a.s.start();
    await settle();
    expect(lastPoll(a.ev)).toBe(I.background);
    // The contact left a live session: fast, then the active pace for WATCH_PEER_MS. The clock is set an hour back.
    a.s.watchPeer();
    await settle();
    expect(lastPoll(a.ev)).toBe(I.fast);
    vi.setSystemTime(NOW - 3_600_000);
    await vi.advanceTimersByTimeAsync(EXPECT_PEER_MS + 1_000);
    // Past the fast window: the reads slow down, not 2 s apart for the hour on top.
    expect(lastPoll(a.ev)).toBeGreaterThan(I.fast);
    await vi.advanceTimersByTimeAsync(WATCH_PEER_MS);
    const reads = a.transport.resolve.mock.calls.length;
    await vi.advanceTimersByTimeAsync(10 * I.background);
    // And past the watch: the background pace, where the active one read every 4 s.
    expect(a.transport.resolve.mock.calls.length - reads).toBeLessThanOrEqual(11);
    expect(lastPoll(a.ev)).toBe(I.background);
    await a.s.stop(false);
    await b.s.stop(false);
  });

  it("a clock set back while the data link stalled ends its fast reads on time", async () => {
    const { a } = pair();
    a.s.start();
    await settle();
    a.s.setDataLinkOpen(true);
    a.s.setDataLinkStalled(true);
    await settle();
    expect(lastPoll(a.ev)).toBe(I.fast);
    vi.setSystemTime(Date.now() - 3_600_000);
    await vi.advanceTimersByTimeAsync(STALLED_LOOK_MS + 3_000);
    expect(lastPoll(a.ev)).toBe(I.connected);
    await a.s.stop(false);
  });

  it("a clock set back as a contact went away ends the reads that say it departed on time", async () => {
    const { a } = pair();
    a.s.start();
    await settle();
    const last = () => (a.transport.resolve.mock.calls.at(-1) as unknown[] | undefined)?.[1] as { departed?: boolean } | undefined;
    a.s.watchPeer();
    await settle();
    expect(last()?.departed).toBe(true);
    vi.setSystemTime(Date.now() - 3_600_000);
    await vi.advanceTimersByTimeAsync(DEPARTED_READ_MS + 5_000);
    const reads = a.transport.resolve.mock.calls.length;
    await vi.advanceTimersByTimeAsync(10_000);
    expect(a.transport.resolve.mock.calls.length).toBeGreaterThan(reads);
    expect(a.transport.resolve.mock.calls.slice(reads).some((call) => ((call as unknown[])[1] as { departed?: boolean } | undefined)?.departed)).toBe(false);
    await a.s.stop(false);
  });

  it("a clock set back while an offer is out steps its looks down on time", async () => {
    const { a, b } = pair();
    await b.s.refreshAdvertisement();
    a.s.start();
    await settle();
    a.s.setFastPoll(true, true);
    await settle();
    expect(lastPoll(a.ev)).toBe(I.fast);
    vi.setSystemTime(Date.now() - 3_600_000);
    await vi.advanceTimersByTimeAsync(OFFER_FAST_MS + 3_000);
    // Past its first seconds of fast looks, inside its window: less often, not 2 s apart for the hour on top.
    expect(lastPoll(a.ev)).toBeGreaterThan(I.fast);
    expect(lastPoll(a.ev)).toBeLessThan(I.background);
    await a.s.stop(false);
    await b.s.stop(false);
  });

  it("a clock set back as the contact was due steps the reads down after the window, not the background pace at once", async () => {
    const { a, b } = pair();
    await b.s.refreshAdvertisement();
    a.s.start();
    await settle();
    a.s.expectPeer();
    await settle();
    expect(lastPoll(a.ev)).toBe(I.fast);
    vi.setSystemTime(Date.now() - 3_600_000);
    await vi.advanceTimersByTimeAsync(EXPECT_PEER_MS + 1_000);
    expect(lastPoll(a.ev)).toBe(2 * I.fast);
    await a.s.stop(false);
    await b.s.stop(false);
  });

  it("a clock set back while a peer is awaited ends the reads that go as a resume's on time", async () => {
    const { a } = pair({}, { getServices: () => [] });
    a.s.start();
    await settle();
    a.s.expectPeer(true);
    await settle();
    expect((a.transport.resolve.mock.calls.at(-1) as unknown[])[1]).toMatchObject({ resume: true });
    vi.setSystemTime(Date.now() - 3_600_000);
    await vi.advanceTimersByTimeAsync(EXPECT_PEER_MS + 5_000);
    const reads = a.transport.resolve.mock.calls.length;
    await vi.advanceTimersByTimeAsync(10_000);
    expect(a.transport.resolve.mock.calls.length).toBeGreaterThan(reads);
    expect(a.transport.resolve.mock.calls.slice(reads).some((call) => ((call as unknown[])[1] as { resume?: boolean } | undefined)?.resume)).toBe(false);
    await a.s.stop(false);
  });

  it("an offer that goes out after the clock was set back, before any read saw it, keeps its first fast looks", async () => {
    const { a, b } = pair();
    await b.s.refreshAdvertisement();
    a.s.start();
    await settle();
    a.s.setFastPoll(true, true);
    await settle();
    vi.setSystemTime(Date.now() - 3_600_000);
    await a.s.setRtcSignal('{"t":"o"}');
    await vi.advanceTimersByTimeAsync(I.fast + 100);
    expect(lastPoll(a.ev)).toBe(I.fast);
    await a.s.setRtcSignal(null);
    await a.s.stop(false);
    await b.s.stop(false);
  });

  it("a window that opens after the clock was set back, before any read saw it, keeps its fast reads", async () => {
    const { a, b } = pair();
    await b.s.refreshAdvertisement();
    a.s.start();
    await settle();
    expect(lastPoll(a.ev)).toBe(I.background);
    // An offer starts right after the step.
    vi.setSystemTime(Date.now() - 3_600_000);
    a.s.setFastPoll(true, true);
    await settle();
    expect(lastPoll(a.ev), "offer").toBe(I.fast);
    a.s.setFastPoll(false);
    a.s.calm();
    // The contact is due.
    vi.setSystemTime(Date.now() - 3_600_000);
    a.s.expectPeer();
    await settle();
    expect(lastPoll(a.ev), "expectPeer").toBe(I.fast);
    a.s.calm();
    // The contact left a live session.
    vi.setSystemTime(Date.now() - 3_600_000);
    a.s.watchPeer();
    await settle();
    expect(lastPoll(a.ev), "watchPeer").toBe(I.fast);
    expect((a.transport.resolve.mock.calls.at(-1) as unknown[])[1], "watchPeer").toMatchObject({ departed: true });
    a.s.calm();
    // The data link stalls.
    a.s.setDataLinkOpen(true);
    a.s.pollNow();
    await settle();
    expect(lastPoll(a.ev)).toBe(I.connected);
    vi.setSystemTime(Date.now() - 3_600_000);
    a.s.setDataLinkStalled(true);
    await settle();
    expect(lastPoll(a.ev), "stalled").toBe(I.fast);
    await a.s.stop(false);
    await b.s.stop(false);
  });

  it.each([
    ["an hour back", 1, 3_600_000],
    ["three days back", 1, 3 * 86_400_000],
    ["20 s back every 10 s", 60, 20_000],
  ])("a contact never seen, no longer awaited, is not awaited again after a clock set %s", async (_, times, step) => {
    const { a, params } = pair({ ownInvite: () => true });
    a.s.start();
    await settle();
    vi.setSystemTime(NOW + AWAITING_PEER_MS + 60_000);
    a.s.pollNow();
    await settle();
    expect(lastPoll(a.ev)).toBe(I.background);
    for (let i = 0; i < times; i++) {
      vi.setSystemTime(Date.now() - step);
      await vi.advanceTimersByTimeAsync(10_000);
    }
    await vi.advanceTimersByTimeAsync(I.background);
    // The background pace, not the active one every 4 s with the invite's knock read as awaited.
    expect(lastPoll(a.ev)).toBe(I.background);
    expect(a.transport.resolve).toHaveBeenLastCalledWith(params.mine.peerPubKeyZ32, { background: true, urgent: false }, false);
    await a.s.stop(false);
  });

  it("a chat on screen and quiet stays at the idle pace after a clock set back an hour", async () => {
    const { a, b } = pair();
    await b.s.refreshAdvertisement();
    a.s.start();
    await settle();
    a.s.setActive(true);
    await settle();
    vi.setSystemTime(NOW + IDLE_THRESHOLD + 1);
    a.s.pollNow();
    await settle();
    expect(lastPoll(a.ev)).toBe(I.idle);
    vi.setSystemTime(Date.now() - 3_600_000);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(lastPoll(a.ev)).toBe(I.idle);
    await a.s.stop(false);
    await b.s.stop(false);
  });

  it("a packet published before a clock set back an hour is not taken as published lately for the hour", async () => {
    const { a } = pair({ getServices: () => [] });
    await a.s.refreshAdvertisement();
    expect(a.s.publishedRecently(60_000)).toBe(true);
    await vi.advanceTimersByTimeAsync(2 * 60_000);
    vi.setSystemTime(Date.now() - 3_600_000);
    expect(a.s.publishedRecently(60_000)).toBe(false);
  });

  it("a contact's transports unsaid since before a clock set back an hour are gone on time, not the step later", async () => {
    const gone = vi.fn();
    const { a, b } = pair({ events: { ...events(), onPeerTransportsGone: gone } }, { getServices: () => [] });
    b.s.start();
    b.s.setTransports("w");
    await settle();
    a.s.start();
    await settle();
    b.s.setTransports(null);
    await settle();
    a.s.pollNow();
    await settle();
    vi.setSystemTime(Date.now() - 3_600_000);
    await vi.advanceTimersByTimeAsync(TRANSPORTS_GONE_MS + 30_000);
    a.s.pollNow();
    await settle();
    expect(gone).toHaveBeenCalledOnce();
    await a.s.stop(false);
    await b.s.stop(false);
  });

  it("says its reads watch a contact that went away until the contact shows itself back (the relays' budget gives them a share)", async () => {
    const { a, b } = pair({}, { getServices: () => [] });
    b.s.start();
    a.s.start();
    await settle();
    expect(a.s.peerPresence.online).toBe(true);
    const watched = () => ((a.transport.resolve.mock.calls.at(-1) as unknown[] | undefined)?.[1] as { watch?: boolean } | undefined)?.watch === true;
    a.s.pollNow();
    await settle();
    expect(watched()).toBe(false);
    // The contact's app closes, leaving a last packet that advertises nothing: still watched.
    a.s.watchPeer();
    vi.setSystemTime(NOW + 1_000);
    await b.s.stop();
    await settle();
    expect(watched()).toBe(true);
    a.s.pollNow();
    await settle();
    expect(a.s.peerPresence.online).toBe(false);
    expect(watched()).toBe(true);
    // Back: the next read is the contact's like any other.
    vi.setSystemTime(NOW + 5_000);
    b.s.start();
    await settle();
    a.s.pollNow();
    await settle();
    expect(a.s.peerPresence.online).toBe(true);
    a.s.pollNow();
    await settle();
    expect(watched()).toBe(false);
    // A contact killed leaves no last packet: its old one is not a sign it is back.
    a.s.watchPeer();
    a.s.pollNow();
    await settle();
    expect(watched()).toBe(true);
    // Nor after the two minutes.
    vi.setSystemTime(NOW + 5_000 + WATCH_PEER_MS);
    a.s.pollNow();
    await settle();
    expect(watched()).toBe(false);
    await a.s.stop(false);
    await b.s.stop(false);
  });

  it("says its reads of a contact that just went away are its first ones (the relays' budget lets a few go over)", async () => {
    const { a, b } = pair({}, { getServices: () => [] });
    b.s.start();
    a.s.start();
    await settle();
    const last = () => (a.transport.resolve.mock.calls.at(-1) as unknown[] | undefined)?.[1] as { watch?: boolean; departed?: boolean } | undefined;
    a.s.pollNow();
    await settle();
    expect(last()?.departed).toBeUndefined();
    a.s.watchPeer();
    vi.setSystemTime(NOW + 1_000);
    await b.s.stop();
    a.s.pollNow();
    await settle();
    expect(last()).toMatchObject({ watch: true, departed: true });
    // A packet the contact put just before its goodbye, read after it, advertises: the reads stop watching, yet are still
    // the first ones (the contact's offer, once it is back, is what they look for).
    vi.setSystemTime(NOW + 2_000);
    b.s.start();
    await settle();
    a.s.pollNow();
    await settle();
    expect(a.s.peerPresence.online).toBe(true);
    a.s.pollNow();
    await settle();
    expect(last()?.watch).toBeUndefined();
    expect(last()?.departed).toBe(true);
    // Past its first seconds, a read is the contact's like any other.
    vi.setSystemTime(NOW + DEPARTED_READ_MS);
    a.s.pollNow();
    await settle();
    expect(last()?.departed).toBeUndefined();
    await a.s.stop(false);
    await b.s.stop(false);
  });

  it("says its reads of an invite it just made are awaited, until the joiner shows (the relays' budget lets a few go over)", async () => {
    // An invite this side made: its reads say so while its joiner is due.
    const { a, b } = pair({ ownInvite: () => true, awaitingSince: NOW }, { getServices: () => [] });
    const last = () => (a.transport.resolve.mock.calls.at(-1) as unknown[] | undefined)?.[1] as { awaited?: boolean } | undefined;
    a.s.start();
    await settle();
    expect(last()?.awaited).toBe(true);
    // The joiner's packet read: the next reads are the contact's like any other.
    b.s.start();
    await settle();
    a.s.pollNow();
    await settle();
    expect(a.s.peerPresence.lastPacketAt).toBeGreaterThan(0);
    a.s.pollNow();
    await settle();
    expect(last()?.awaited).toBeUndefined();
    await a.s.stop(false);
    await b.s.stop(false);
    // Not one this side joined, nor an invite no longer awaited.
    for (const options of [{ awaitingSince: NOW }, { ownInvite: () => true, awaitingSince: NOW - AWAITING_PEER_MS }]) {
      const other = pair(options);
      other.a.s.start();
      await settle();
      expect(other.a.transport.resolve).toHaveBeenCalled();
      expect(((other.a.transport.resolve.mock.calls.at(-1) as unknown[] | undefined)?.[1] as { awaited?: boolean } | undefined)?.awaited).toBeUndefined();
      await other.a.s.stop(false);
    }
  });

  it("says its reads are a resume's back after a restart, until one is answered (a group edge's go on the relays' floor)", async () => {
    const { a, b } = pair({ resumed: true, firstPublish: "after-first-poll" }, { getServices: () => [] });
    b.s.start();
    await settle();
    const last = () => (a.transport.resolve.mock.calls.at(-1) as unknown[] | undefined)?.[1] as { resume?: boolean } | undefined;
    // The relays' budget holds the first read back: the next one still waits on it.
    a.transport.failResolve = new DiscoveryBudgetError(1_000);
    a.s.start();
    await settle();
    expect(last()?.resume).toBe(true);
    a.transport.failResolve = null;
    a.s.pollNow();
    await settle();
    expect(last()?.resume).toBe(true);
    expect(a.s.peerPresence.online).toBe(true);
    // Answered: from then on a read is the contact's like any other.
    a.s.pollNow();
    await settle();
    expect(last()?.resume).toBeUndefined();
    await a.s.stop(false);
    await b.s.stop(false);
  });

  // agents#1740: the edge to a member a hub just let in polled as plain fast reads, which the hub's admissions in a row
  // had spent: 22-39 s before the newcomer could send, receive or leave.
  it("an awaited peer's reads go as a resume's (the relays' floor) until its packet is read", async () => {
    const { a, b } = pair({}, { getServices: () => [] });
    a.s.start();
    await settle();
    const last = () => (a.transport.resolve.mock.calls.at(-1) as unknown[] | undefined)?.[1] as { resume?: boolean } | undefined;
    expect(last()?.resume).toBeUndefined();
    a.s.expectPeer(true);
    await settle();
    expect(last()?.resume).toBe(true);
    // Not there yet: still awaited.
    a.s.pollNow();
    await settle();
    expect(last()?.resume).toBe(true);
    // Its packet read: a read like any other.
    b.s.start();
    await settle();
    a.s.pollNow();
    await settle();
    expect(a.s.peerPresence.online).toBe(true);
    a.s.pollNow();
    await settle();
    expect(last()?.resume).toBeUndefined();
    // A plain expectPeer (an entry session, a chat) never says so.
    a.s.expectPeer();
    await settle();
    expect(last()?.resume).toBeUndefined();
    await a.s.stop(false);
    await b.s.stop(false);
  });

  it("never says so when it was not live when the app last ran", async () => {
    const { a, b } = pair({}, { getServices: () => [] });
    b.s.start();
    a.s.start();
    await settle();
    a.s.pollNow();
    await settle();
    expect(a.transport.resolve.mock.calls.every((call) => !((call as unknown[])[1] as { resume?: boolean } | undefined)?.resume)).toBe(true);
    await a.s.stop(false);
    await b.s.stop(false);
  });

  it("watches a contact that went away fast, then at the active pace: the step-down never slows that", async () => {
    const { a, b } = pair();
    await b.s.refreshAdvertisement();
    a.s.start();
    await settle();
    a.s.watchPeer();
    await settle();
    expect(lastPoll(a.ev)).toBe(I.fast);
    const paces: number[] = [];
    for (const after of [0, 10_000, 60_000]) {
      vi.setSystemTime(NOW + EXPECT_PEER_MS + after);
      a.s.pollNow();
      await settle();
      paces.push(lastPoll(a.ev));
    }
    expect(paces).toEqual([I.active, I.active, I.active]);
    await a.s.stop(false);
  });

  it("slows down while the data link carries everything, and looks at once when it drops", async () => {
    const { a } = pair();
    a.s.start();
    await settle();
    a.s.setDataLinkOpen(true);
    a.s.setFastPoll(true);
    await settle();
    expect(lastPoll(a.ev)).toBe(I.connected);
    const polls = a.transport.resolve.mock.calls.length;
    a.s.setDataLinkOpen(false);
    await settle();
    expect(a.transport.resolve).toHaveBeenCalledTimes(polls + 1);
    expect(lastPoll(a.ev)).toBe(I.fast);
    await a.s.stop(false);
  });

  it("reads fast while the data link's connection is disconnected, and never past its bound", async () => {
    const { a } = pair();
    a.s.start();
    await settle();
    a.s.setDataLinkOpen(true);
    a.s.pollNow();
    await settle();
    expect(lastPoll(a.ev)).toBe(I.connected);
    const polls = a.transport.resolve.mock.calls.length;
    a.s.setDataLinkStalled(true);
    await settle();
    expect(a.transport.resolve, "read as it goes disconnected").toHaveBeenCalledTimes(polls + 1);
    expect(lastPoll(a.ev)).toBe(I.fast);
    // Back: the connected pace again.
    a.s.setDataLinkStalled(false);
    a.s.pollNow();
    await settle();
    expect(lastPoll(a.ev)).toBe(I.connected);
    // Nobody says what became of the connection: fast for `STALLED_LOOK_MS` only.
    a.s.setDataLinkStalled(true);
    await settle();
    expect(lastPoll(a.ev)).toBe(I.fast);
    vi.setSystemTime(Date.now() + STALLED_LOOK_MS);
    a.s.pollNow();
    await settle();
    expect(lastPoll(a.ev)).toBe(I.connected);
    await a.s.stop(false);
  });

  it("polls at chat pace while looked at, and at the idle pace after a quiet minute", async () => {
    const { a, b } = pair();
    await b.s.refreshAdvertisement();
    a.s.start();
    await settle();
    a.s.setActive(true);
    await settle();
    expect(lastPoll(a.ev)).toBe(I.active);
    vi.setSystemTime(NOW + IDLE_THRESHOLD + 1);
    a.s.pollNow();
    await settle();
    expect(lastPoll(a.ev)).toBe(I.idle);
    a.s.setActive(false);
    a.s.pollNow();
    await settle();
    expect(lastPoll(a.ev)).toBe(I.background);
    await a.s.stop(false);
  });

  it("does not start a second poll while one is running", async () => {
    const { a } = pair();
    let answer!: (packet: SignedPacket | null) => void;
    a.transport.resolve.mockImplementationOnce(() => new Promise((resolve) => (answer = resolve)));
    a.s.start();
    a.s.pollNow();
    a.s.pollNow();
    expect(a.transport.resolve).toHaveBeenCalledOnce();
    answer(null);
    await settle();
    await a.s.stop(false);
  });
});

describe("LinkSession and an empty packet", () => {
  it("reads the packet an inviter puts under the contact's key as nobody there", async () => {
    const { transport, packets } = network();
    const link = createLink();
    const me = identityFromSeedB64(link.mine.seedB64), contact = identityFromSeedB64(link.invite.seedB64);
    const encKey = fromBase64Url(link.mine.encKeyB64);
    // The inviter warms the contact's key: a packet with nothing in it.
    packets.set(contact.pubKeyZ32, { pubKeyZ32: contact.pubKeyZ32, timestampMicros: BigInt(NOW - 60_000) * 1000n, records: emptyLinkRecords() });
    const onPresence = vi.fn();
    const session = new LinkSession({ params: { ...link.mine, profile: "paired-chat/1" }, transport: transport(), pollIntervals: I, getServices: () => [{ id: "chat", type: "chat" }], events: { onPresence } });
    session.start();
    await vi.advanceTimersByTimeAsync(I.active * 3);
    expect(onPresence).not.toHaveBeenCalled();
    expect(session.peerPresence).toEqual({ online: false, lastPacketAt: 0, services: null });
    // Then the contact's real first packet, which says they are here.
    packets.set(contact.pubKeyZ32, { pubKeyZ32: contact.pubKeyZ32, timestampMicros: BigInt(Date.now()) * 1000n,
      records: buildLinkRecords(contact.pubKeyZ32, { messages: [], ackTimestamp: 0, services: [{ id: "chat", type: "chat" }] }, encKey).records });
    await vi.advanceTimersByTimeAsync(I.active * 2);
    expect(session.peerPresence.online).toBe(true);
    expect(me.pubKeyZ32).not.toBe(contact.pubKeyZ32);
    await session.stop(false);
  });
});
