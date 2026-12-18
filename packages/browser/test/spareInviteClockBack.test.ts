// covers: chat.paired.pair-timing
import "fake-indexeddb/auto";
import { afterEach, expect, it, vi } from "vitest";
import { createRelayPayload, decodeInviteCode, identityFromSeedB64, parseRelayPayload, type SignedPacket } from "@ghostly/core";
import { GhostlyNode, SPARE_INVITE_MIN_AGE_MS, STARTUP_QUIET_MS } from "../src/engine/node";
import { db } from "../src/engine/db";

/**
 * The spare invite's warm stamps (when its keys were warmed, when it was made) are wall-clock times. After the device
 * clock is set back (an NTP step, automatic date and time turned on) they are dated after now: the warmed spare read as
 * too young to hand out, so every invite of the step went out on cold keys, the contact's key was not warmed again for
 * the step, and the spare was kept and warmed for the whole step past its 15 min.
 */

const HOUR = 60 * 60_000;
const packets = new Map<string, SignedPacket>();
/** The warm-ups: an empty packet goes out by `publishPayload`, dated a day back. */
const warms: string[] = [];
/**
 * The profile's DID goes out by `publishPayload` too, 15 s after the start (`FIRST_PUBLISH_MS`): inside the quiet the
 * tests wait out, it read as a third key warmed before the clock moved. It is no warm. Every node here loads the same
 * DID from the database, and the last test's publish can land in the next one's start: kept for the whole file.
 */
const notWarms = new Set<string>();
const transport = {
  publish: async (identity: Parameters<typeof createRelayPayload>[0], records: Parameters<typeof createRelayPayload>[1]) => {
    packets.set(identity.pubKeyZ32, parseRelayPayload(identity.pubKeyZ32, createRelayPayload(identity, records)));
  },
  publishPayload: async (key: string, payload: Uint8Array) => {
    if (notWarms.has(key)) return;
    warms.push(key);
    const packet = parseRelayPayload(key, payload);
    if (!packets.has(key) || packets.get(key)!.timestampMicros < packet.timestampMicros) packets.set(key, packet);
  },
  resolve: async (key: string) => packets.get(key) ?? null,
  describe: () => ({ protocol: "signed packet fixture", relays: [] }),
};
type Inner = { prepareSpare(after?: number, aged?: boolean): void; chatOps: { warmInviteKey(inviteCode: string): void } };
const key = (seedB64: string) => identityFromSeedB64(seedB64).pubKeyZ32;
const keysOf = (taken: { mine: { seedB64: string }; inviteCode: string }) => [key(taken.mine.seedB64), key(decodeInviteCode(taken.inviteCode)!.seedB64)];
const warmsOf = (k: string) => warms.filter((w) => w === k).length;

async function started(): Promise<GhostlyNode> {
  await db.putSettings({ online: true, nick: "", relays: [], iceServers: [], mints: [], mintsInitialized: true });
  vi.stubGlobal("RTCPeerConnection", undefined);
  const node = new GhostlyNode({ onState: vi.fn(), onMessages: vi.fn(), onCallSignal: vi.fn() }, { transport, automaticWallets: false, nativeTransports: {} });
  await node.start();
  notWarms.add(node.did.id.slice("did:dht:".length));
  return node;
}

afterEach(async () => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  packets.clear();
  warms.length = 0;
  for (const link of await db.getLinks()) await db.deleteLink(link.id);
});

it("after the clock is set back an hour, the warmed spare is handed out and the contact's key is warmed again, once", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  const node = await started();
  const inner = node as unknown as Inner;
  try {
    inner.prepareSpare();
    const warmed = [...warms];
    expect(warmed).toHaveLength(2);
    // A few seconds later the clock goes an hour back. The spare is settled, and the next chat is made on its keys.
    vi.setSystemTime(Date.now() + SPARE_INVITE_MIN_AGE_MS - HOUR);
    const made = await node.createLink();
    const link = (await db.getLinks()).find((l) => l.id === made.linkId)!;
    const contact = key(decodeInviteCode(made.inviteCode)!.seedB64);
    expect([key(link.seedB64), contact].sort(), "the chat is the warmed spare's").toEqual([...warmed].sort());
    // Its warm is dated an hour ahead, so it is long ago: the contact's key is warmed again, dated by the clock as it is.
    await vi.waitFor(() => expect(warmsOf(contact), "the contact's key warmed again").toBe(2));
    // That warm is the new stamp: asked again, the key is not warmed a third time.
    inner.chatOps.warmInviteKey(made.inviteCode);
    await new Promise((r) => setTimeout(r, 50));
    expect(warmsOf(contact)).toBe(2);
  } finally { await node.shutdown(); }
}, 20_000);

it("a spare made before the clock was set back an hour is replaced on time, not kept and warmed for the step", async () => {
  vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
  const node = await started();
  try {
    await vi.advanceTimersByTimeAsync(STARTUP_QUIET_MS + 1_000);
    const first = [...warms];
    expect(first).toHaveLength(2);
    vi.setSystemTime(Date.now() - HOUR);
    for (let i = 0; i < 20; i++) await vi.advanceTimersByTimeAsync(60_000);
    // Its age counts from the first warm after the step (4 min): warmed at 0, 4, 8, 12 and 16 min, then replaced.
    expect(new Set(warms).size, "spares warmed in the 20 min after the step").toBe(4);
    for (const k of first) expect(warmsOf(k), "warms of the spare made before the step").toBe(5);
    // The one handed out now is the new spare, warmed a minute ago.
    const taken = node.takeInvite();
    expect(keysOf(taken).sort()).toEqual(warms.slice(-2).sort());
  } finally { await node.shutdown(); }
}, 30_000);

it("after the clock is set forward an hour, the spare is replaced at its next timer and nothing is warmed twice", async () => {
  vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
  const node = await started();
  try {
    await vi.advanceTimersByTimeAsync(STARTUP_QUIET_MS + 1_000);
    const first = [...warms];
    expect(first).toHaveLength(2);
    vi.setSystemTime(Date.now() + HOUR);
    for (let i = 0; i < 5; i++) await vi.advanceTimersByTimeAsync(60_000);
    // Past its age by the clock: replaced at the 4 min timer, the new spare warmed once, the old one not again.
    expect(warms).toHaveLength(4);
    expect(new Set(warms).size).toBe(4);
    const taken = node.takeInvite();
    expect(keysOf(taken).sort(), "the warmed spare is handed out").toEqual(warms.slice(2).sort());
    // Warmed a minute ago: the contact's key is not warmed again for the chat.
    (node as unknown as Inner).chatOps.warmInviteKey(taken.inviteCode);
    expect(warms).toHaveLength(4);
  } finally { await node.shutdown(); }
}, 30_000);
