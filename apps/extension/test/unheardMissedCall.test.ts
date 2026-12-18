import { beforeEach, describe, expect, it, vi } from "vitest";
import { settle, type FakeWorld } from "./fakeChrome";
import { resetEngine, engineControl } from "./fakeEngine";
import { bootExtension, engine, PEER } from "./extension";
import { getUnreadCount } from "../../ui/src/lib/storage";
import type { ChatSession } from "../../ui/src/lib/types";

// covers: calls.paired, extension.engine

vi.mock("@ghostly/browser/engine/server", async () => (await import("./fakeEngine")).engineServerModule);

/**
 * The peer runs with no Ghostly tab open (docs/BROWSER.md). A contact's call that rang then showed "Incoming call" and
 * took it back at the hang-up, and a tab opened after showed nothing of it: only a tab wrote the Missed call line. Now the
 * peer writes it into the chat's stored record, as a tab would have, and the tab that opens next shows it, unread.
 */

const CHAT = "chat-a";
const LINK = "link-a";

let world: FakeWorld;

beforeEach(async () => {
  resetEngine();
  engineControl().links = [{ id: LINK, peerPubKeyZ32: PEER, peerServices: null }];
  world = await bootExtension();
  world.storage.set(`ghostly_${CHAT}`, JSON.stringify({ id: CHAT, mySeedB64: "seed", peerPubKeyB64: PEER, encKeyB64: "key", createdAt: 1, messages: [] }));
});

const ICE = { u: "abcd", p: "abcdefghijklmnopqrstuv", f: "a".repeat(64), s: "actpass" };
const offer = (ts = Date.now(), video = false) => JSON.stringify({ t: "o", ts, ...ICE, ...(video && { v: 1 }) });
const stored = () => JSON.parse(world.storage.get(`ghostly_${CHAT}`)!) as ChatSession;
const lines = () => stored().messages.map((m) => [m.id, m.text, m.callEvent?.count ?? 1]);

/** The contact's call of `ring` was missed with no tab open; settled once the peer wrote what it writes. */
async function missed(ring: string): Promise<void> {
  const before = world.storage.get(`ghostly_${CHAT}`);
  engine().missed(LINK, ring);
  await vi.waitFor(() => expect(world.storage.get(`ghostly_${CHAT}`)).not.toBe(before), { timeout: 4_000 });
  await settle();
}

describe("a call missed with no Ghostly tab open", () => {
  it("leaves the chat a Missed call line, unread, whatever Settings → Notifications says", async () => {
    const ts = Date.now() - 8_000;
    await missed(offer(ts));
    expect(lines()).toEqual([[`system_call_call_missed_${ts}`, "Missed audio call", 1]]);
    expect(stored().messages[0]!.callEvent).toEqual({ type: "call_missed", hasVideo: false });
    expect(getUnreadCount(stored())).toBe(1);
  });

  it("once per call: the same offer told again (the peer restarted) adds nothing", async () => {
    const ring = offer();
    await missed(ring);
    engine().missed(LINK, ring);
    await settle();
    expect(lines()).toHaveLength(1);
    expect(stored().messages[0]!.callEvent?.count).toBeUndefined();
  });

  it("a burst is one line, as a tab counts it; a line already read, or one the chat moved on from, is not counted on", async () => {
    const first = Date.now() - 60_000;
    await missed(offer(first));
    await missed(offer(first + 20_000));
    await missed(offer(first + 40_000));
    expect(lines()).toEqual([[`system_call_call_missed_${first}`, "3 missed audio calls", 3]]);
    expect(getUnreadCount(stored())).toBe(3);

    // A video call is a line of its own.
    await missed(offer(first + 50_000, true));
    expect(lines().at(-1)).toEqual([`system_call_call_missed_${first + 50_000}`, "Missed video call", 1]);

    // Read in a tab since (its read mark, by the time of the line read): the next call starts a line.
    const video = stored().messages.at(-1)!;
    world.storage.set(`ghostly_read_${CHAT}`, "2");
    world.storage.set(`ghostly_read_id_${CHAT}`, video.id);
    world.storage.set(`ghostly_read_at_${CHAT}`, String(video.timestamp));
    await missed(offer(first + 55_000, true));
    expect(lines()).toHaveLength(3);
  });

  it("not counted on a line a message came after: the chat's last row is the engine's", async () => {
    const first = Date.now() - 60_000;
    await missed(offer(first));
    engineControl().links![0]!.lastMessageAt = Date.now() + 1;
    await missed(offer(first + 20_000));
    expect(lines().map(([, , count]) => count)).toEqual([1, 1]);
  });

  it("nothing for a chat the peer does not know, nor for an offer that is not one", async () => {
    engine().missed("link-unknown", offer());
    engine().missed(LINK, JSON.stringify({ t: "h", ts: Date.now() }));
    await settle();
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(lines()).toEqual([]);
  });
});
