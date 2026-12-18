import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { randomBytes, toBase64Url } from "../src/bytes";
import { beaconKeys, beaconRecords, readBeacon, type Hub } from "../src/communityRendezvous";
import { createIdentity, type Identity } from "../src/identity";
import { createRelayPayload, parseRelayPayload, PKARR_FUTURE_SKEW_MS, type SignedPacket } from "../src/pkarr";
import { RelayTransport } from "../src/relay";
// covers: core.relay-client, groups.protocol.community-topology, groups.community.catch-up

/**
 * A community's beacon (and each hub's lobby) is one Pkarr key every member writes. When one member's clock runs an
 * hour ahead for a moment, the packet it puts then is dated an hour ahead, and every relay keeps it: a packet dated
 * before it is refused (409). Members whose clocks are right could not write the key for that hour, and a member that
 * had read the beacon before kept that packet over the one dated ahead, so it never found the hub that held the new
 * admin's link change. The skew a reader allows (`PKARR_FUTURE_SKEW_MS`) stays as it is.
 */
const NOW = 1_800_000_000_000;
const HOUR = 3_600_000;
const micros = (ms: number) => BigInt(ms) * 1000n;
const LIMIT = () => micros(Date.now() + PKARR_FUTURE_SKEW_MS);

/**
 * Relays as Pkarr's: 400 to a bad signature, the packet dated latest per key, 409 to one not dated after it. With
 * `farAheadRule` (true: every host; a list: those hosts), as the self-hosted Pkarr relay (`comparePacketSeq`): a packet
 * dated past the skew of the relay's clock gives way to one dated now, and one dated past it is refused while it holds
 * one dated now.
 */
function relays(hosts: string[], farAheadRule: boolean | string[] = false) {
  const held = new Map(hosts.map((host) => [host, new Map<string, Uint8Array>()]));
  const puts: { host: string; status: number; at: bigint }[] = [];
  const dated = (payload: Uint8Array) => new DataView(payload.buffer, payload.byteOffset + 64, 8).getBigUint64(0);
  let deviceAheadMs = 0;
  const newer = (host: string, incoming: bigint, existing: bigint) => {
    // The relay's own clock is right while the device's runs ahead (`device`).
    const ahead = (seq: bigint) => seq > micros(Date.now() - deviceAheadMs + PKARR_FUTURE_SKEW_MS);
    const farAhead = farAheadRule === true || (Array.isArray(farAheadRule) && farAheadRule.includes(host));
    if (farAhead && ahead(existing) !== ahead(incoming)) return ahead(existing);
    return incoming > existing;
  };
  const fetchFn = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input)), key = url.pathname.slice(1), store = held.get(url.host)!;
    if (init?.method === "PUT") {
      const body = init.body as Uint8Array, known = store.get(key);
      let status: number;
      try { parseRelayPayload(key, body); status = known && !newer(url.host, dated(body), dated(known)) ? 409 : 204; } catch { status = 400; }
      if (status === 204) store.set(key, body);
      puts.push({ host: url.host, status, at: dated(body) });
      return new Response(null, { status });
    }
    const packet = store.get(key);
    return packet ? new Response(packet as BodyInit) : new Response(null, { status: 404 });
  }) as typeof fetch;
  const transport = (order = hosts) => new RelayTransport({ freshReadMs: 0, relays: order.map((h) => `https://${h}`), fetch: fetchFn });
  const at = (host: string, identity: Identity) => parseRelayPayload(identity.pubKeyZ32, held.get(host)!.get(identity.pubKeyZ32)!);
  /** Bytes a relay hands out under a key, as they are (a packet someone put there). */
  const put = (identity: Identity, payload: Uint8Array, on: string[]) => { for (const host of on) held.get(host)!.set(identity.pubKeyZ32, payload); };
  /** The device clock runs `ms` ahead of the relays' (0: set right again). */
  const device = (ms: number) => { vi.setSystemTime(Date.now() - deviceAheadMs + ms); deviceAheadMs = ms; };
  return { transport, at, put, puts, device };
}

function community() {
  const keys = beaconKeys(toBase64Url(randomBytes(32)), "g-ran-ahead");
  const hub = (who: Identity, ts: number): Hub => ({ key: who.pubKeyZ32, ts, load: 1, since: ts });
  const listed = (packet: SignedPacket | null) => (packet ? readBeacon(keys, packet.records).map((h) => h.key) : []);
  return { keys, hub, listed };
}

/** Reads the key from each relay in turn (a read starts at the relay after the last one): the answer after both. */
async function readBoth(reader: RelayTransport, key: Identity): Promise<SignedPacket | null> {
  await reader.resolve(key.pubKeyZ32);
  return reader.resolve(key.pubKeyZ32);
}

beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime(NOW); });
afterEach(() => { vi.useRealTimers(); });

describe("a group's key that a clock an hour ahead wrote for a moment", () => {
  it("a member that read the beacon before takes the new admin's next beacon, dated past its own", async () => {
    const net = relays(["a.test", "b.test"]), { keys, hub, listed } = community();
    const member = createIdentity(), admin = createIdentity();
    const memberT = net.transport(), formerAdmin = net.transport(), adminT = net.transport();
    await memberT.publish(keys.identity, beaconRecords(keys, [hub(member, NOW)]));
    await vi.advanceTimersByTimeAsync(0);
    expect(listed(await readBoth(formerAdmin, keys.identity))).toEqual([member.pubKeyZ32]);

    // The new admin's clock runs an hour ahead for 2.4 s: its beacon goes out dated then, and every relay takes it.
    vi.setSystemTime(NOW + HOUR);
    await adminT.publish(keys.identity, beaconRecords(keys, [hub(admin, NOW + HOUR), hub(member, NOW)]));
    await vi.advanceTimersByTimeAsync(0);
    vi.setSystemTime(NOW + 2_400);

    // Back on time, it publishes again (the link reset said through its beacon entry), dated past its own last packet.
    vi.setSystemTime(NOW + 30_000);
    await adminT.publish(keys.identity, beaconRecords(keys, [hub(admin, NOW + 30_000), hub(member, NOW)]));
    await vi.advanceTimersByTimeAsync(0);
    expect(net.at("a.test", keys.identity).timestampMicros).toBeGreaterThan(LIMIT());

    // The former admin had a packet dated now: the one dated ahead, never read here before, is preferred to it.
    const read = await readBoth(formerAdmin, keys.identity);
    expect(listed(read)).toEqual([admin.pubKeyZ32, member.pubKeyZ32]);
    expect(readBeacon(keys, read!.records)[0].ts).toBe(NOW + 30_000);
  });

  it("a member whose clock is right writes the key again, dated just past the packet every relay holds, and readers take it", async () => {
    const net = relays(["a.test", "b.test"]), { keys, hub, listed } = community();
    const member = createIdentity(), admin = createIdentity();
    const formerAdmin = net.transport();
    await net.transport().publish(keys.identity, beaconRecords(keys, [hub(member, NOW)]));
    await vi.advanceTimersByTimeAsync(0);
    await readBoth(formerAdmin, keys.identity);

    vi.setSystemTime(NOW + HOUR);
    await net.transport().publish(keys.identity, beaconRecords(keys, [hub(admin, NOW + HOUR)]));
    await vi.advanceTimersByTimeAsync(0);
    const ahead = net.at("a.test", keys.identity).timestampMicros;
    vi.setSystemTime(NOW + 2_400);

    // The admin's app back from a restart with its clock right, or any other member: refused everywhere, then past it.
    vi.setSystemTime(NOW + 10_000);
    const writer = net.transport();
    await writer.publish(keys.identity, beaconRecords(keys, [hub(admin, NOW + 10_000), hub(member, NOW)]));
    await vi.advanceTimersByTimeAsync(0);
    for (const host of ["a.test", "b.test"]) expect(net.at(host, keys.identity).timestampMicros).toBe(ahead + 1n);
    // One round refused (one 409 a relay), one read of what a relay holds, one round taken: no loop.
    expect(net.puts.filter((p) => p.at < ahead).map((p) => p.status)).toEqual([204, 204, 409, 409]);
    expect(listed(await readBoth(formerAdmin, keys.identity))).toEqual([admin.pubKeyZ32, member.pubKeyZ32]);

    // Its next packets under the key go past it with no refusal, until its clock passes the date ahead.
    await vi.advanceTimersByTimeAsync(30_000);
    const refused = net.puts.filter((p) => p.status === 409).length;
    await writer.publish(keys.identity, beaconRecords(keys, [hub(admin, Date.now())]));
    await vi.advanceTimersByTimeAsync(0);
    expect(net.puts.filter((p) => p.status === 409)).toHaveLength(refused);
    expect(net.at("b.test", keys.identity).timestampMicros).toBe(ahead + 2n);
    expect(readBeacon(keys, (await readBoth(formerAdmin, keys.identity))!.records)[0].ts).toBe(NOW + 40_000);
  });

  it("on relays that let a packet dated now replace one dated past the skew, the writer whose clock ran ahead dates by its clock again once refused", async () => {
    const net = relays(["a.test", "b.test"], true), { keys, hub, listed } = community();
    const member = createIdentity(), admin = createIdentity();
    const formerAdmin = net.transport(), adminT = net.transport();
    await net.transport().publish(keys.identity, beaconRecords(keys, [hub(member, NOW)]));
    await vi.advanceTimersByTimeAsync(0);
    await readBoth(formerAdmin, keys.identity);

    // Its clock an hour ahead for 2.4 s: the relays, whose clocks are right, refuse the beacon it dates then.
    net.device(HOUR);
    await expect(adminT.publish(keys.identity, beaconRecords(keys, [hub(admin, Date.now())]))).rejects.toThrow(/responded 409/);
    await vi.advanceTimersByTimeAsync(2_400);
    net.device(0);

    // Set right, it publishes the reset: its dates under the key no longer follow the one it signed an hour ahead.
    await vi.advanceTimersByTimeAsync(10_000);
    const at = Date.now();
    await adminT.publish(keys.identity, beaconRecords(keys, [hub(admin, at), hub(member, NOW)]));
    await vi.advanceTimersByTimeAsync(0);
    for (const host of ["a.test", "b.test"]) expect(net.at(host, keys.identity).timestampMicros).toBe(micros(at));
    expect(listed(await readBoth(formerAdmin, keys.identity))).toEqual([admin.pubKeyZ32, member.pubKeyZ32]);
    // And its next one goes at once, dated by its clock.
    await vi.advanceTimersByTimeAsync(30_000);
    const refused = net.puts.filter((p) => p.status === 409).length;
    await adminT.publish(keys.identity, beaconRecords(keys, [hub(admin, Date.now())]));
    await vi.advanceTimersByTimeAsync(0);
    expect(net.puts.filter((p) => p.status === 409)).toHaveLength(refused);
    expect(net.at("a.test", keys.identity).timestampMicros).toBe(micros(at + 30_000));
  });

  describe("on the default relays: two on Pkarr's rule, the self-hosted one on the far-ahead rule", () => {
    const hosts = ["a.test", "b.test", "c.test"];
    /** What each put of a list did, by relay: dated by the writer's clock (`now`) or past the skew (`ahead`). */
    const outcome = (puts: { host: string; status: number; at: bigint }[]) => puts.map((p) => `${p.host} ${p.status} ${p.at > LIMIT() ? "ahead" : "now"}`).sort();

    /**
     * The hand-over: the former admin read a member's beacon; the new admin's clock runs an hour ahead for 2.4 s while it
     * publishes (the Pkarr relays take that packet, the self-hosted one refuses it), then, set right, it resets the link.
     */
    async function handOver() {
      const net = relays(hosts, ["c.test"]), { keys, hub, listed } = community();
      const member = createIdentity(), admin = createIdentity();
      const formerAdmin = net.transport(), adminT = net.transport();
      await net.transport().publish(keys.identity, beaconRecords(keys, [hub(member, NOW)]));
      await vi.advanceTimersByTimeAsync(0);
      expect(listed(await readBoth(formerAdmin, keys.identity))).toEqual([member.pubKeyZ32]);
      net.device(HOUR);
      await adminT.publish(keys.identity, beaconRecords(keys, [hub(admin, Date.now()), hub(member, NOW)]));
      await vi.advanceTimersByTimeAsync(2_400);
      net.device(0);
      // Set right, it resets the link half a minute later (beacon entries are dated to the second).
      await vi.advanceTimersByTimeAsync(30_600);
      const resetAt = Date.now(), before = net.puts.length;
      await adminT.publish(keys.identity, beaconRecords(keys, [hub(admin, resetAt), hub(member, NOW)]));
      await vi.advanceTimersByTimeAsync(0);
      const adminTs = (packet: SignedPacket | null) => (packet ? readBeacon(keys, packet.records).find((h) => h.key === admin.pubKeyZ32)?.ts : undefined);
      return { net, keys, hub, listed, member, admin, formerAdmin, adminT, resetAt, resetPuts: net.puts.slice(before), adminTs };
    }

    it("the new admin's reset reaches the self-hosted relay at once, dated by its clock, and its next beacon goes there with no redating", async () => {
      const { net, keys, hub, admin, adminT, resetAt, resetPuts } = await handOver();
      expect(net.at("c.test", keys.identity).timestampMicros).toBe(micros(resetAt));
      for (const host of ["a.test", "b.test"]) expect(net.at(host, keys.identity).timestampMicros).toBeGreaterThan(LIMIT());
      // Dated past its own packet from an hour ahead, the Pkarr relays take it and the self-hosted one refuses it: that
      // relay is read, and the records go again dated by its clock, once (the Pkarr relays refuse that one).
      expect(outcome(resetPuts)).toEqual(["a.test 204 ahead", "a.test 409 now", "b.test 204 ahead", "b.test 409 now", "c.test 204 now", "c.test 409 ahead"]);
      // Its next beacon is dated by its clock: the self-hosted relay takes it, and nothing goes again.
      await vi.advanceTimersByTimeAsync(10_000);
      const at = Date.now(), before = net.puts.length;
      await adminT.publish(keys.identity, beaconRecords(keys, [hub(admin, at)]));
      await vi.advanceTimersByTimeAsync(0);
      expect(outcome(net.puts.slice(before))).toEqual(["a.test 409 now", "b.test 409 now", "c.test 204 now"]);
      expect(net.at("c.test", keys.identity).timestampMicros).toBe(micros(at));
    });

    it("the former admin, and members reading the relays in any order, end on the new admin's latest beacon and stay there", async () => {
      const { net, keys, hub, listed, member, admin, formerAdmin, adminT, resetAt, adminTs } = await handOver();
      const fresh = net.transport(), selfHostedFirst = net.transport(["c.test", "a.test", "b.test"]);
      for (const reader of [formerAdmin, fresh, selfHostedFirst]) {
        for (let i = 0; i < 4; i++) {
          const read = await reader.resolve(keys.identity.pubKeyZ32);
          expect(listed(read)).toEqual([admin.pubKeyZ32, member.pubKeyZ32]);
          expect(adminTs(read)).toBe(resetAt);
        }
      }
      // The admin's next beacon is on the self-hosted relay only: after one read of each relay, every reader is on it,
      // and a packet dated ahead read again on a Pkarr relay does not take it back.
      await vi.advanceTimersByTimeAsync(10_000);
      const at = Date.now();
      await adminT.publish(keys.identity, beaconRecords(keys, [hub(admin, at), hub(member, NOW)]));
      await vi.advanceTimersByTimeAsync(0);
      const late = net.transport(["c.test", "a.test", "b.test"]);
      for (const reader of [formerAdmin, fresh, selfHostedFirst, late]) {
        for (let i = 0; i < hosts.length; i++) await reader.resolve(keys.identity.pubKeyZ32);
        for (let i = 0; i < 2 * hosts.length; i++) expect(adminTs(await reader.resolve(keys.identity.pubKeyZ32))).toBe(at);
      }
    });
  });

  it("a packet dated ahead that a reader saw once never comes back over one dated now read after it", async () => {
    const net = relays(["a.test", "b.test"]), { keys, hub, listed } = community();
    const member = createIdentity(), stale = createIdentity(), reader = net.transport();
    await net.transport().publish(keys.identity, beaconRecords(keys, [hub(member, NOW)]));
    await vi.advanceTimersByTimeAsync(0);
    await readBoth(reader, keys.identity);
    // Only a.test holds the packet dated ahead; b.test keeps taking packets dated now.
    net.put(keys.identity, createRelayPayload(keys.identity, beaconRecords(keys, [hub(stale, NOW)]), micros(NOW + HOUR)), ["a.test"]);
    await vi.advanceTimersByTimeAsync(5_000);
    await net.transport().publish(keys.identity, beaconRecords(keys, [hub(member, NOW + 5_000)]));
    await vi.advanceTimersByTimeAsync(0);
    expect(net.at("b.test", keys.identity).timestampMicros).toBeLessThanOrEqual(LIMIT());
    // The reader sees it once (new to it), then the packet dated now on b.test; a.test's again does not win back.
    for (let i = 0; i < 3; i++) await readBoth(reader, keys.identity);
    expect(listed((await reader.resolve(keys.identity.pubKeyZ32))!)).toEqual([member.pubKeyZ32]);
    expect(listed((await reader.resolve(keys.identity.pubKeyZ32))!)).toEqual([member.pubKeyZ32]);
  });

  it("held on one relay only, it moves no date of a writer: the other relay takes its packets dated now", async () => {
    const net = relays(["a.test", "b.test"]), { keys, hub } = community();
    const member = createIdentity(), writer = net.transport();
    await writer.publish(keys.identity, beaconRecords(keys, [hub(member, NOW)]));
    await vi.advanceTimersByTimeAsync(0);
    net.put(keys.identity, createRelayPayload(keys.identity, beaconRecords(keys, []), micros(NOW + HOUR)), ["a.test"]);
    for (let i = 1; i <= 3; i++) {
      await vi.advanceTimersByTimeAsync(5_000);
      await writer.publish(keys.identity, beaconRecords(keys, [hub(member, Date.now())]));
      await vi.advanceTimersByTimeAsync(0);
    }
    expect(net.puts.filter((p) => p.status === 204).every((p) => p.at <= LIMIT())).toBe(true);
    expect(net.at("b.test", keys.identity).timestampMicros).toBe(micros(NOW + 15_000));
  });

  it.each([["two days", 2 * 24 * HOUR], ["a day and a minute", 24 * HOUR + 60_000]])("dated %s ahead on every relay, it is neither followed by a writer nor preferred to a packet dated now", async (_, aheadMs) => {
    const net = relays(["a.test", "b.test"]), { keys, hub, listed } = community();
    const member = createIdentity(), stale = createIdentity(), reader = net.transport();
    await net.transport().publish(keys.identity, beaconRecords(keys, [hub(member, NOW)]));
    await vi.advanceTimersByTimeAsync(0);
    await readBoth(reader, keys.identity);
    net.put(keys.identity, createRelayPayload(keys.identity, beaconRecords(keys, [hub(stale, NOW)]), micros(NOW + aheadMs)), ["a.test", "b.test"]);
    await vi.advanceTimersByTimeAsync(5_000);
    await expect(net.transport().publish(keys.identity, beaconRecords(keys, [hub(member, NOW + 5_000)]))).rejects.toThrow(/responded 409/);
    expect(net.puts.filter((p) => p.status !== 204).every((p) => p.status === 409 && p.at <= LIMIT())).toBe(true);
    expect(listed(await readBoth(reader, keys.identity))).toEqual([member.pubKeyZ32]);
  });

  it("a packet dated ahead under the key but not signed by it is never taken, nor followed", async () => {
    const net = relays(["a.test", "b.test"]), { keys, hub, listed } = community();
    const member = createIdentity(), outsider = createIdentity(), reader = net.transport();
    await net.transport().publish(keys.identity, beaconRecords(keys, [hub(member, NOW)]));
    await vi.advanceTimersByTimeAsync(0);
    await readBoth(reader, keys.identity);
    // Someone without the group's secret signs a packet dated ahead with its own key; a relay serves it under the beacon's.
    net.put(keys.identity, createRelayPayload(outsider, beaconRecords(keys, [hub(outsider, NOW)]), micros(NOW + HOUR)), ["a.test", "b.test"]);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(listed(await readBoth(reader, keys.identity))).toEqual([member.pubKeyZ32]);
    const before = net.puts.length;
    await net.transport().publish(keys.identity, beaconRecords(keys, [hub(member, NOW + 5_000)])).catch(() => {});
    await vi.advanceTimersByTimeAsync(0);
    expect(net.puts.slice(before).every((p) => p.at <= LIMIT())).toBe(true);
  });
});
