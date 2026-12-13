// covers: core.relay-client, groups.community.join
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createIdentity, type Identity } from "../src/identity";
import { createRelayPayload } from "../src/pkarr";
import { BACKGROUND_REQUESTS_PER_MINUTE, BACKGROUND_WHILE_SIGNALING, KNOCK_BELL_SHARE, RelayTransport, REQUESTS_PER_MINUTE } from "../src/relay";
import { withRequestOptions } from "../src/transport";

/**
 * An app at the door of 8 communities: their beacon writes and lobby reads spend each relay's background share, and
 * the first joiner's edges signal while a second one knocks (`BACKGROUND_WHILE_SIGNALING`). The door reads each bell
 * every 15 s (`knockRecordsToRead`: `knockPollMs` 4 s times the 8 communities it is a hub of, at most
 * `otherHubKnockPollMs`). Relays kept in memory, three of them as in the default list; fake time.
 */

const NOW = 1_800_000_000_000;
const RELAYS = ["https://a.test", "https://b.test", "https://c.test"];
const BELL_PACE_MS = 15_000;

beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime(NOW); });
afterEach(() => { vi.useRealTimers(); });

type Request = { relay: string; method: string; key: string; at: number };

/** Relays kept in memory, one store behind their names, every request they took logged; a hub's transport over them. */
function hub(communities: number, relays = RELAYS) {
  const stored = new Map<string, Uint8Array>(), log: Request[] = [];
  const fetchFn = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input)), key = url.pathname.slice(1), method = init?.method ?? "GET";
    log.push({ relay: url.origin, method, key, at: Date.now() });
    if (method === "PUT") { stored.set(key, new Uint8Array(init!.body as ArrayBuffer)); return new Response(null, { status: 204 }); }
    const body = stored.get(key);
    return body ? new Response(body as BodyInit, { status: 200 }) : new Response(null, { status: 404 });
  }) as typeof fetch;
  const relay = new RelayTransport({ relays, log: () => {}, fetch: fetchFn });
  const group = withRequestOptions(relay, { group: true });
  const each = Array.from({ length: communities }, () => ({ bell: createIdentity(), beacon: createIdentity(), lobby: createIdentity() }));
  const edge = createIdentity();
  const put = (id: Identity, value: string, seq: number) => stored.set(id.pubKeyZ32, createRelayPayload(id, [{ label: "k", value }], BigInt(seq) * 1_000_000n));
  for (const c of each) { put(c.bell, "0", 1); put(c.beacon, "0", 1); put(c.lobby, "0", 1); }
  put(edge, "0", 1);
  /** A joiner knocks in community `c`: a newer packet under its bell's key. */
  const knock = (c: number, n: number) => put(each[c].bell, String(n), n + 1);
  /**
   * The other communities' looks at second `t`, as the lab's tally of each relay's minute: each beacon republished every
   * 70 s (written by the hub as the door's), each beacon and lobby read every 30 s. Their phases spread over the pace.
   */
  const looks = async (t: number) => {
    for (let c = 0; c < communities; c++) {
      const phase = c * 1_500;
      if ((t - phase) % 70_000 === 0) await group.publish(each[c].beacon, [{ label: "_ts", value: String(t) }], { background: true, door: true }).catch(() => {});
      if ((t - phase) % 30_000 === 0) await group.resolve(each[c].beacon.pubKeyZ32, { background: true }).catch(() => {});
      if ((t - phase - 500) % 30_000 === 0) await group.resolve(each[c].lobby.pubKeyZ32, { background: true }).catch(() => {});
    }
  };
  /** The first joiner's edge, as long as `signaling` says: it looks fast for its member's signal, every 2 s. */
  const signal = async (t: number) => { if (t % 2_000 === 0) await group.resolve(edge.pubKeyZ32, { urgent: true }).catch(() => {}); };
  /** The door's read of a bell (`answerKnocks`): the knock it shows. */
  const readBell = async (c: number) => {
    const packet = await group.resolve(each[c].bell.pubKeyZ32, { background: true, bell: true }).catch(() => null);
    return packet ? Number(packet.records.find((r) => r.label === "k")?.value) : -1;
  };
  /** Requests a relay took in the minute up to `at`, those matching `which`. */
  const inMinute = (relay: string, at: number, which: (r: Request) => boolean = () => true) =>
    log.filter((r) => r.relay === relay && r.at > at - 60_000 && r.at <= at && which(r)).length;
  const keysOf = (pick: "bell" | "beacon" | "lobby") => new Set(each.map((c) => c[pick].pubKeyZ32));
  return { log, each, knock, looks, signal, readBell, inMinute, keysOf, edgeKey: edge.pubKeyZ32 };
}

describe("relay transport: a door of many communities reads its knock bells first", () => {
  it("sees a knock at the first bell read after it, while the others' looks spend the share and an edge signals", async () => {
    const communities = 8;
    const { knock, looks, signal, readBell, inMinute, log, keysOf } = hub(communities);
    const knocks: { c: number; n: number; at: number; seenAt?: number }[] = [];
    let n = 0;
    for (let t = 0; t < 10 * 60_000; t += 500) {
      if (t) await vi.advanceTimersByTimeAsync(500);
      const now = Date.now();
      // Two minutes of the other communities' looks first; then a joiner knocks every 40 s, in turn in each community,
      // and the first joiner's edges signal for the minute after each knock (the second one knocks while they do).
      const signaling = t >= 120_000 && (t - 120_000) % 80_000 < 60_000;
      if (t >= 120_000 && (t - 120_000) % 40_000 === 0) knocks.push({ c: knocks.length % communities, n: ++n, at: now });
      for (const k of knocks) if (k.at === now) knock(k.c, k.n);
      await looks(t);
      if (signaling) await signal(t);
      // The door reads each bell every 15 s, the 8 of them spread over that time.
      for (let c = 0; c < communities; c++) {
        if ((t - c * 1_500) % BELL_PACE_MS !== 0 || t < c * 1_500) continue;
        const shown = await readBell(c);
        for (const k of knocks) if (k.c === c && k.seenAt === undefined && shown >= k.n) k.seenAt = now;
      }
    }
    expect(knocks.length).toBeGreaterThanOrEqual(12);
    // Each knock is seen at the door's first read of that bell after it: within one pace. Before, the bell reads were
    // held back with the others' looks and answered the bell as it was: knocks seen 2.5 to 5 minutes late, or not at all.
    const delays = knocks.map((k) => (k.seenAt === undefined ? Infinity : k.seenAt - k.at));
    expect(Math.max(...delays)).toBeLessThanOrEqual(BELL_PACE_MS);
    // Within each relay's minute, every request counted: the limit is never past, and the bells read ahead of the others
    // take their share of the minute at most past the background's.
    const bells = keysOf("bell"), beacons = keysOf("beacon"), lobbies = keysOf("lobby");
    const background = (q: Request) => bells.has(q.key) || beacons.has(q.key) || lobbies.has(q.key);
    let most = 0, mostBackground = 0;
    for (const relay of RELAYS) {
      for (const r of log) {
        most = Math.max(most, inMinute(relay, r.at));
        mostBackground = Math.max(mostBackground, inMinute(relay, r.at, background));
      }
    }
    // Before the edges signal, once the first minute is past: the bells' reads ahead of the others take their part of
    // the background's share, and the others leave it to them (a request or two past it, as the bells ask when it is full).
    let mostQuiet = 0;
    for (const relay of RELAYS) for (const r of log) if (r.at >= NOW + 80_000 && r.at < NOW + 120_000) mostQuiet = Math.max(mostQuiet, inMinute(relay, r.at, background));
    expect(mostQuiet).toBeLessThanOrEqual(BACKGROUND_REQUESTS_PER_MINUTE + 2);
    expect(most).toBeLessThanOrEqual(REQUESTS_PER_MINUTE);
    expect(mostBackground).toBeLessThanOrEqual(BACKGROUND_REQUESTS_PER_MINUTE + Math.floor(REQUESTS_PER_MINUTE * KNOCK_BELL_SHARE));
    // The others' looks wait, and still go: every beacon written at least every other time it was due, and every
    // beacon and lobby read after the knocks began.
    const after = NOW + 120_000, end = NOW + 10 * 60_000;
    const longestGap = (key: string, method: string) => {
      const at = [after, ...log.filter((r) => r.key === key && r.method === method && r.at >= after).map((r) => r.at), end];
      return Math.max(...at.slice(1).map((t, i) => t - at[i]));
    };
    for (const key of beacons) expect(longestGap(key, "PUT"), "a beacon's writes").toBeLessThanOrEqual(2 * 70_000);
    for (const key of [...beacons, ...lobbies]) expect(log.some((r) => r.key === key && r.method === "GET" && r.at >= after), "a beacon or lobby read").toBe(true);
  });

  it("keeps the bells ahead of the others to their share of the minute, however many doors, while an edge signals", async () => {
    // One relay, 20 doors (80 bell reads a minute asked), an edge signaling all along: the bells go ahead of the other
    // background requests only within `KNOCK_BELL_SHARE` of the minute, past it as any background read (the smaller
    // share while a link signals), and the edge keeps the rest of the minute.
    const relay = RELAYS[0], communities = 20;
    const { looks, signal, readBell, inMinute, log, keysOf, edgeKey: edge } = hub(communities, [relay]);
    for (let t = 0; t < 5 * 60_000; t += 500) {
      if (t) await vi.advanceTimersByTimeAsync(500);
      await looks(t);
      await signal(t);
      for (let c = 0; c < communities; c++) if ((t - c * 750) % BELL_PACE_MS === 0 && t >= c * 750) await readBell(c);
    }
    const bells = keysOf("bell"), cap = Math.floor(REQUESTS_PER_MINUTE * KNOCK_BELL_SHARE);
    let mostBells = 0;
    for (const r of log) {
      if (r.at < NOW + 60_000) continue;
      expect(inMinute(relay, r.at)).toBeLessThanOrEqual(REQUESTS_PER_MINUTE);
      mostBells = Math.max(mostBells, inMinute(relay, r.at, (q) => bells.has(q.key)));
    }
    // The bells ahead of the others: their share, and what a background read may take while a link signals.
    expect(mostBells).toBeGreaterThanOrEqual(cap);
    expect(mostBells).toBeLessThanOrEqual(cap + BACKGROUND_WHILE_SIGNALING);
    // The edge's fast reads keep the rest of the minute: at least 14 of its 30 a minute.
    const at = NOW + 5 * 60_000 - 500;
    expect(inMinute(relay, at, (q) => q.key === edge)).toBeGreaterThanOrEqual(REQUESTS_PER_MINUTE - cap - BACKGROUND_WHILE_SIGNALING - 1);
  });
});
