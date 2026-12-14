import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { GhostLink, LIVENESS_MISSED_PINGS, LIVENESS_PING_MS, SWITCH_RETIRE_MS, type GhostLinkEvents, type GhostLinkOptions } from "../src/ghostlink";
import { createLink, type LinkParams } from "../src/invite";
import { createIdentity } from "../src/identity";
import { CHUNK_KIND, LIMITS, encodeChunk, type FrameChannel } from "../src/frames";
import { MAX_NICK_LENGTH, sanitizeNick } from "../src/text";
import { randomBytes, toBase64Url, utf8Decode, utf8Encode } from "../src/bytes";
import type { HostedHttpService, LocalFetch } from "../src/http";
import type { FileSink } from "../src/files";
import type { BoundChannel, NativeBinding, NativeEndpoint } from "../src/pairedTransports";
import { signPairedSignal } from "../src/pairedSignal";
import { createChannelPair } from "./helpers";
import { SESSION_RECEIVE_PENDING } from "../src/pairedSession";
import { IDENTITY_FRAME_LIMIT, IDENTITY_FRAME_WINDOW_MS } from "../src/identityProofs";
import { CALL_RATE_WINDOW_MS, CALL_RECEIVE_LIMIT } from "../src/pairedCalls";
import { SESSION_CAPABILITIES_FRAME } from "../src/pairedCapabilities";
import { reactionFrame } from "../src/reactions";
import { pinFrame } from "../src/pins";
import { editFrame } from "../src/pairedEdits";

// covers: chat.paired.session, chat.paired.send, chat.paired.receipts, chat.paired.reconnect, chat.paired.nickname-sync, chat.legacy.send, core.liveness, core.capabilities, transport.switch, payments.chat.frames

type Side = Partial<Omit<GhostLinkOptions, "params" | "transport" | "events">> & { events?: GhostLinkEvents; profile?: boolean };
type Frame = string | Uint8Array | Record<string, unknown> | unknown[];
type Internal = { attach(channel: FrameChannel): void; channel: FrameChannel | null };

/** Iroh descriptors in the shape the adapter makes: a link keeps no other of what its contact tells. */
const IROH_N = { id: "aa".repeat(32), relay: null, addresses: ["127.0.0.1:1"] };
const IROH_B = { id: "bb".repeat(32), relay: null, addresses: ["127.0.0.1:1"] };
const live: GhostLink[] = [];
afterEach(async () => {
  vi.useRealTimers();
  await Promise.all(live.splice(0).map(link => link.stop(false)));
});

const newId = () => toBase64Url(randomBytes(16));
const wire = (frame: Frame) => typeof frame === "string" || frame instanceof Uint8Array ? frame : JSON.stringify(frame);

function makeLink(params: LinkParams, side: Side): GhostLink {
  const { events, profile = true, ...rest } = side;
  const link = new GhostLink({
    params: profile ? { ...params, profile: "paired-chat/1" } : params,
    pairing: profile ? { credentials: { seedB64: createIdentity().seedB64 }, pinPeer: vi.fn(async () => {}), trustOnFirstUse: true } : undefined,
    transport: { publish: vi.fn(async () => {}), resolve: async () => null, describe: () => ({ protocol: "test", relays: [] }) },
    createPeerConnection: () => { throw new Error("no dial in this test"); },
    localFetch: vi.fn(), getServices: () => [], getHostedHttpService: () => undefined,
    // A full app: calls and shared apps offered on its paired sessions (`paired-capabilities`).
    callsSupport: profile, servicesSupport: profile,
    ...rest, events,
  });
  // The paired handshake binds to the DTLS fingerprints of the WebRTC connection; these stand in for them.
  Object.defineProperty(link.dataLink, "fingerprints", { get: () => ["a".repeat(64), "b".repeat(64)] });
  live.push(link);
  return link;
}

/**
 * Two links on the two ends of one in-memory channel, as if the data link had opened. `toA` / `toB`
 * put raw frames on the wire exactly as the other side's app would, so what one side makes of
 * arbitrary peer input can be observed.
 */
function linkedPair(sides: [Side, Side] = [{}, {}], drop?: (data: string | Uint8Array) => boolean,
  rewrite?: (data: string | Uint8Array) => string | Uint8Array) {
  const invitation = createLink();
  const onMessageA = vi.fn(), onMessageB = vi.fn();
  const a = makeLink(invitation.mine, { ...sides[0], events: { onMessage: onMessageA, ...sides[0].events } });
  const b = makeLink(invitation.invite, { ...sides[1], events: { onMessage: onMessageB, ...sides[1].events } });
  const [ca, cb] = createChannelPair();
  if (drop || rewrite) for (const channel of [ca, cb]) {
    const send = channel.send.bind(channel);
    channel.send = data => { if (!drop?.(data)) send(rewrite ? rewrite(data) : data); };
  }
  (a as unknown as Internal).attach(ca);
  (b as unknown as Internal).attach(cb);
  const toB = (frame: Frame) => ca.send(wire(frame));
  const toA = (frame: Frame) => cb.send(wire(frame));
  /** Frames are handled in order: once a later chat message arrives, everything sent before it was handled. */
  const settle = async (to: "a" | "b") => {
    const id = newId();
    const onMessage = to === "a" ? onMessageA : onMessageB;
    (to === "a" ? toA : toB)({ t: "paired-message", id, ts: 1, m: "barrier" });
    await vi.waitFor(() => expect(onMessage).toHaveBeenCalledWith(expect.objectContaining({ id })));
    return id;
  };
  const ready = async () => {
    await vi.waitFor(() => { expect(a.isDataLinkOpen).toBe(true); expect(b.isDataLinkOpen).toBe(true); });
    await settle("a"); await settle("b");
  };
  return { a, b, ca, cb, toA, toB, settle, ready, onMessageA, onMessageB };
}

/** Two legacy (pre-pairing) links back to back on one in-memory channel. */
function legacyPair(sides: [Side, Side] = [{}, {}]) {
  const invitation = createLink();
  const a = makeLink(invitation.mine, { ...sides[0], profile: false });
  const b = makeLink(invitation.invite, { ...sides[1], profile: false });
  const [ca, cb] = createChannelPair();
  return {
    a, b, ca, cb,
    attach: () => { (a as unknown as Internal).attach(ca); (b as unknown as Internal).attach(cb); },
    toB: (frame: Frame) => ca.send(wire(frame)),
  };
}

/** What went out through a spied `send`, JSON frames parsed. */
const sentFrames = (send: { mock: { calls: unknown[][] } }): Record<string, unknown>[] =>
  send.mock.calls.map(([data]) => typeof data === "string" ? JSON.parse(data) as Record<string, unknown> : { binary: data });

const jpegAvatar = (() => {
  const app0 = [0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0x01, 0x00, 0x00, 0x01, 0x00, 0x01, 0x00, 0x00];
  const sof = [0xff, 0xc0, 0x00, 0x11, 0x08, 0, 64, 0, 64, 0x03, 1, 0x22, 0, 2, 0x11, 1, 3, 0x11, 1];
  const bytes = [0xff, 0xd8, ...app0, ...sof, 0xff, 0xda, 0x00, 0x02, 0xff, 0xd9];
  return "data:image/jpeg;base64," + btoa(String.fromCharCode(...bytes));
})();

async function* bytesOf(data: Uint8Array) { yield data; }
function memorySink() {
  const chunks: Uint8Array[] = [];
  const sink: FileSink = { write: chunk => { chunks.push(chunk.slice()); }, close: vi.fn(), abort: vi.fn() };
  return { sink, text: () => utf8Decode(Uint8Array.from(chunks.flatMap(c => [...c]))) };
}
const webService = (id: string): HostedHttpService | undefined => id === "web" ? { id: "web", target: { origin: "http://localhost:3400", basePath: "" } } : undefined;
const okFetch = () => vi.fn<LocalFetch>(async () => ({ status: 200, headers: [["content-type", "text/plain"]], body: [utf8Encode("ok")] }));
const payEvents = () => ({ onPayment: vi.fn(), onPaymentRequest: vi.fn(), onPaymentResult: vi.fn(), onPaymentAsk: vi.fn() });

describe("paired chat messages from the peer", () => {
  it("delivers a message once and settles only the sender's own pending id on its receipt", async () => {
    const onMessageReceipt = vi.fn();
    const t = linkedPair([{ events: { onMessageReceipt } }, {}]);
    await t.ready();
    const id = newId();
    expect(await t.a.sendMessage("  hello  ", 42, id)).toBeNull();
    await vi.waitFor(() => expect(onMessageReceipt).toHaveBeenCalledWith(id));
    expect(t.onMessageB).toHaveBeenCalledWith({ id, text: "hello", timestamp: 42, via: "datalink" });
    // A repeated receipt, and one for a message never sent, change nothing.
    t.toA({ t: "paired-received", id });
    t.toA({ t: "paired-received", id: newId() });
    await t.settle("a");
    expect(onMessageReceipt).toHaveBeenCalledOnce();
  });

  // covers: chat.link-preview.wire
  it("carries a link preview with the message, and delivers the message without a preview that does not check", async () => {
    const onMessageReceipt = vi.fn();
    const t = linkedPair([{ events: { onMessageReceipt } }, {}]);
    await t.ready();
    const id = newId(), text = "read https://news.example/a?utm_source=x";
    const preview = { u: "https://news.example/a", t: "A story", s: "News", i: jpegAvatar };
    expect(await t.a.sendMessage(text, 42, id, preview)).toBeNull();
    await vi.waitFor(() => expect(onMessageReceipt).toHaveBeenCalledWith(id));
    expect(t.onMessageB).toHaveBeenCalledWith({ id, text, timestamp: 42, via: "datalink", preview });
    // A preview of a link the text does not have, or of the wrong shape: the text still arrives, and is acknowledged.
    const send = vi.spyOn(t.cb, "send");
    const other = newId(), shape = newId();
    t.toB({ t: "paired-message", id: other, ts: 43, m: text, pv: { ...preview, u: "https://bank.example/" } });
    t.toB({ t: "paired-message", id: shape, ts: 44, m: text, pv: "https://news.example/a" });
    await t.settle("b");
    expect(t.onMessageB).toHaveBeenCalledWith({ id: other, text, timestamp: 43, via: "datalink" });
    expect(t.onMessageB).toHaveBeenCalledWith({ id: shape, text, timestamp: 44, via: "datalink" });
    expect(sentFrames(send).filter(f => f.t === "paired-received").map(f => f.id)).toEqual(expect.arrayContaining([other, shape]));
  });

  it("acknowledges a resent id again, so a sender whose receipt was lost settles it without a second message", async () => {
    const onMessageReceipt = vi.fn();
    const t = linkedPair([{ events: { onMessageReceipt } }, {}]);
    await t.ready();
    const send = vi.spyOn(t.cb, "send");
    const id = newId();
    // The first copy arrived; its receipt is lost with the old session. The resend carries the same id.
    t.toB({ t: "paired-message", id, ts: 7, m: "once" });
    await t.settle("b");
    expect(await t.a.sendMessage("once", 7, id)).toBeNull();
    await vi.waitFor(() => expect(onMessageReceipt).toHaveBeenCalledWith(id));
    const receipts = sentFrames(send).filter(f => f.t === "paired-received" && f.id === id);
    expect(receipts).toHaveLength(2);
    // Both copies reach the engine under one id, which its storage keeps once (pairedStorage.test.ts).
    expect(t.onMessageB.mock.calls.filter(([m]) => m.id === id).map(([m]) => m.text)).toEqual(["once", "once"]);
  });

  it("drops messages with a malformed id, text or timestamp and sends no receipt for them", async () => {
    const t = linkedPair();
    await t.ready();
    const send = vi.spyOn(t.cb, "send");
    const good = { t: "paired-message", ts: 5, m: "x" };
    for (const bad of [
      { ...good, id: "short" },
      { ...good, id: newId() + "A" },
      { ...good, id: "a".repeat(21) + "=" },
      { ...good, id: 12345 },
      { ...good, id: newId(), m: 42 },
      // 8193 two-byte characters: under the limit counted in characters, over it counted in bytes.
      { ...good, id: newId(), m: "é".repeat(8193) },
      { ...good, id: newId(), ts: 0 },
      { ...good, id: newId(), ts: -5 },
      { ...good, id: newId(), ts: 1.5 },
      { ...good, id: newId(), ts: "5" },
      { ...good, id: newId(), ts: 2 ** 53 },
      { t: "paired-message", id: newId(), m: "no timestamp" },
    ]) t.toB(bad);
    const before = t.onMessageB.mock.calls.length;
    const exactly = newId();
    t.toB({ ...good, id: exactly, m: "é".repeat(8192) });
    const barrier = await t.settle("b");
    expect(t.onMessageB.mock.calls.slice(before).map(([m]) => m.id)).toEqual([exactly, barrier]);
    const receipts = sentFrames(send).filter(f => (f as { t?: string }).t === "paired-received").map(f => (f as { id: string }).id);
    expect(receipts).toEqual([exactly, barrier]);
  });

  it("ignores data that is not a JSON object, binary data and unknown frames, and stays open", async () => {
    const t = linkedPair();
    await t.ready();
    for (const junk of ["not json", "null", "5", '"text"', "[]", "{}", '{"t":42}', new Uint8Array([1, 2, 3]),
      { t: "paired-unknown" }, { t: "paired-unknown", id: newId() }]) t.toB(junk);
    await t.settle("b");
    expect(t.onMessageB).toHaveBeenCalledTimes(2);
    expect(t.b.isDataLinkOpen).toBe(true);
  });

  it("refuses to send an empty, oversized or badly identified message", async () => {
    const t = linkedPair();
    await t.ready();
    const send = vi.spyOn(t.ca, "send");
    expect(await t.a.sendMessage("   ")).toBeNull();
    expect(await t.a.sendMessage("é".repeat(8193))).toBe("Message exceeds 16 KiB");
    expect(await t.a.sendMessage("hi", 1, "not-an-id")).toBe("Invalid message ID");
    expect(send).not.toHaveBeenCalled();
    send.mockImplementation(() => { throw new Error("closed"); });
    expect(await t.a.sendMessage("hi")).toMatch(/closed before sending/);
  });

  it("refuses a 16 KiB text whose frame passes the contact's frame limit once JSON escapes it, and the session stays open", async () => {
    const t = linkedPair();
    await t.ready();
    // 16,384 UTF-8 bytes: each U+0001 is six characters in the frame's JSON, ~98 K against the 60 K a session takes.
    const controls = `j1 ${"\u0001".repeat(16_381)}`;
    expect(utf8Encode(controls).length).toBe(LIMITS.maxChatMessageBytes);
    expect(await t.a.sendMessage(controls)).toBe("Message too long once encoded. Shorten it or send it as a file.");
    // Quotes are two characters each: ~33 K, which goes.
    const quotes = "\"".repeat(LIMITS.maxChatMessageBytes);
    expect(await t.a.sendMessage(quotes)).toBeNull();
    await vi.waitFor(() => expect(t.onMessageB).toHaveBeenCalledWith(expect.objectContaining({ text: quotes })));
    expect(t.a.isDataLinkOpen && t.b.isDataLinkOpen).toBe(true);
  });

  it("remembers at most 128 unacknowledged messages: a receipt for an evicted one is ignored", async () => {
    const onMessageReceipt = vi.fn();
    const t = linkedPair([{ events: { onMessageReceipt } }, {}]);
    await t.ready();
    vi.spyOn(t.ca, "send").mockImplementation(() => {});
    const ids = Array.from({ length: 129 }, newId);
    for (const id of ids) expect(await t.a.sendMessage("m", 1, id)).toBeNull();
    for (const id of [ids[0], ids[1], ids[128]]) t.toA({ t: "paired-received", id });
    await t.settle("a");
    expect(onMessageReceipt.mock.calls.map(([id]) => id)).toEqual([ids[1], ids[128]]);
  });
});

describe("paired session teardown", () => {
  it("a burst of group frames handled slowly keeps the session: a member's catch-up on a phone (2026-10-07)", async () => {
    // Each group frame is awaited (decrypted, checked, stored) before the next; here none is handled until the burst is in.
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const frames: unknown[] = [], onPairingState = vi.fn();
    const t = linkedPair([{ groupsSupport: true }, { groupsSupport: true, events: { onPairingState, onGroupFrame: async frame => { await gate; frames.push(frame); } } }]);
    await t.ready();
    await vi.waitFor(() => expect(t.b.groupsSupport).toBe(true));
    // A sync answer: commits, kept messages, handed-on ones, edits, reactions. Well past the 64 the session took before.
    for (let i = 0; i < 200; i++) t.toB({ t: "group-msg", g: "g", n: i, c: "x".repeat(200) });
    await new Promise(resolve => setTimeout(resolve, 20));
    expect(t.b.isDataLinkOpen).toBe(true);
    release();
    await vi.waitFor(() => expect(frames).toHaveLength(200));
    expect(onPairingState).not.toHaveBeenCalledWith(expect.objectContaining({ status: "error" }));
    expect(t.b.isDataLinkOpen).toBe(true);
  });

  it("more than it can hold at once ends the session as no rejection of the contact: the chat may dial again", async () => {
    const gate = new Promise<void>(() => {});
    const onPairingState = vi.fn();
    const t = linkedPair([{ groupsSupport: true }, { groupsSupport: true, events: { onPairingState, onGroupFrame: async () => { await gate; } } }]);
    await t.ready();
    await vi.waitFor(() => expect(t.b.groupsSupport).toBe(true));
    for (let i = 0; i <= SESSION_RECEIVE_PENDING.frames; i++) t.toB({ t: "group-msg", g: "g", n: i });
    await vi.waitFor(() => expect(t.b.isDataLinkOpen).toBe(false));
    expect(onPairingState).toHaveBeenCalledWith(expect.objectContaining({ status: "error", error: "Session receive queue full" }));
    // Not a security rejection: no "unauthenticated" stop of the DHT layer, and a later session reports as any other.
    expect((t.b as unknown as { securityRejected: boolean }).securityRejected).toBe(false);
  });

  it("an oversized frame from the peer ends the session and leaves no way to send text", async () => {
    const onPairingState = vi.fn(), onDataLinkState = vi.fn();
    const t = linkedPair([{}, { events: { onPairingState, onDataLinkState } }]);
    await t.ready();
    t.toB("x".repeat(61 * 1024));
    await vi.waitFor(() => expect(t.b.isDataLinkOpen).toBe(false));
    expect(onPairingState).toHaveBeenLastCalledWith(expect.objectContaining({ status: "error", error: "Session frame too large" }));
    expect(t.b.textDelivery).toBe("unavailable");
    expect(t.b.canSendText).toBe(false);
    await vi.waitFor(() => expect(t.a.isDataLinkOpen).toBe(false));
    expect(await t.a.sendMessage("after")).toMatch(/connect before sending/);
  });

  it("a hang-up on one side closes the session on the other and clears what the peer said", async () => {
    const onGroupsSupport = vi.fn();
    const t = linkedPair([{ groupsSupport: true }, { groupsSupport: true, events: { onGroupsSupport } }]);
    await t.ready();
    t.toB({ t: "paired-nick", n: "Alice" });
    t.toB({ t: "paired-services", s: { v: 1, s: ["web"] } });
    await t.settle("b");
    expect(t.b.presence).toMatchObject({ online: true, nick: "Alice", services: [{ id: "web", type: "web" }] });
    expect(t.b.groupsSupport).toBe(true);
    t.a.disconnect();
    await vi.waitFor(() => expect(t.b.isDataLinkOpen).toBe(false));
    expect(t.b.presence).toMatchObject({ online: false });
    expect(t.b.presence.nick).not.toBe("Alice");
    expect(t.b.presence.services ?? []).toEqual([]);
    expect(onGroupsSupport).toHaveBeenLastCalledWith(false);
    expect(t.b.supportsPayments).toBe(false);
    expect(() => t.b.sendGroupFrame({ t: "group-x" })).toThrow();
  });

  it("a peer that answered pings and then goes silent is disconnected after the missed pings", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval"] });
    const t = linkedPair();
    await t.ready();
    // B answers the first ping, so A knows this peer understands them.
    await vi.advanceTimersByTimeAsync(LIVENESS_PING_MS);
    await t.settle("a");
    await vi.advanceTimersByTimeAsync(LIVENESS_PING_MS * 3);
    expect(t.a.isDataLinkOpen).toBe(true);
    t.cb.onMessage = null; // B hears nothing from now on
    await vi.advanceTimersByTimeAsync(LIVENESS_PING_MS * LIVENESS_MISSED_PINGS);
    expect(t.a.isDataLinkOpen).toBe(true);
    await vi.advanceTimersByTimeAsync(LIVENESS_PING_MS);
    expect(t.a.isDataLinkOpen).toBe(false);
  });

  it("a peer that said it answers pings and freezes before the first one is disconnected all the same", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval"] });
    const t = linkedPair();
    await t.ready();
    t.cb.onMessage = null; // B's app stops right after the open, before any ping went out
    await vi.advanceTimersByTimeAsync(LIVENESS_PING_MS * LIVENESS_MISSED_PINGS);
    expect(t.a.isDataLinkOpen).toBe(true);
    await vi.advanceTimersByTimeAsync(LIVENESS_PING_MS);
    expect(t.a.isDataLinkOpen).toBe(false);
  });

  it("an older app, whose offer does not say it answers pings, is not cut off for staying silent from the open", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval"] });
    const unsaid = (data: string | Uint8Array) => {
      if (typeof data !== "string" || !data.startsWith('{"t":"pair-offer"')) return data;
      const { extensions: _, ...offer } = JSON.parse(data) as Record<string, unknown>;
      return JSON.stringify(offer);
    };
    const t = linkedPair(undefined, undefined, unsaid);
    await t.ready();
    t.cb.onMessage = null;
    await vi.advanceTimersByTimeAsync(LIVENESS_PING_MS * 20);
    expect(t.a.isDataLinkOpen).toBe(true);
  });

  it("a ping that cannot be sent drops the session at once", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval"] });
    const t = linkedPair();
    await t.ready();
    vi.spyOn(t.ca, "send").mockImplementation(() => { throw new Error("gone"); });
    await vi.advanceTimersByTimeAsync(LIVENESS_PING_MS);
    expect(t.a.isDataLinkOpen).toBe(false);
  });

  it("answers the peer's ping with a pong", async () => {
    const t = linkedPair();
    await t.ready();
    const send = vi.spyOn(t.cb, "send");
    t.toB({ t: "paired-ping" });
    await t.settle("b");
    expect(sentFrames(send)).toContainEqual({ t: "paired-pong" });
  });

  it("confirming refuses a wrong code and a link with no session waiting", async () => {
    const t = linkedPair();
    await t.ready();
    await expect(t.a.confirmPair("0000 0000 0000 0000 0000 0000")).rejects.toThrow(/Compare the current code again/);
    const lone = makeLink(createLink().mine, {});
    await expect(lone.confirmPair("x")).rejects.toThrow("No peer is waiting for confirmation");
  });
});

describe("what a paired peer says about itself", () => {
  it("shows the peer's nickname only after sanitising it, and ignores a repeat", async () => {
    const onPresence = vi.fn();
    const t = linkedPair([{}, { events: { onPresence } }]);
    await t.ready();
    const raw = `  Mal\u202Elory\u200B${"x".repeat(100)}`;
    t.toB({ t: "paired-nick", n: raw });
    await t.settle("b");
    expect(t.b.presence.nick).toBe(sanitizeNick(raw));
    expect(t.b.presence.nick).not.toMatch(/[\u202E\u200B]/);
    expect([...t.b.presence.nick!].length).toBeLessThanOrEqual(MAX_NICK_LENGTH);
    const calls = onPresence.mock.calls.length;
    t.toB({ t: "paired-nick", n: raw });
    await t.settle("b");
    expect(onPresence).toHaveBeenCalledTimes(calls);
    // Something that is not text clears it.
    t.toB({ t: "paired-nick", n: { evil: true } });
    await t.settle("b");
    expect(t.b.presence.nick).toBeUndefined();
  });

  it("tells a nickname change to the connected peer", async () => {
    const t = linkedPair();
    await t.ready();
    t.a.setNick("Bob");
    await t.settle("b");
    expect(t.b.presence.nick).toBe("Bob");
    t.a.setNick(undefined);
    await t.settle("b");
    expect(t.b.presence.nick).toBeUndefined();
  });

  it("each side says its name and picture as soon as the session is ready, the invited side included", async () => {
    const peerA = { onPeerNick: vi.fn(), onPeerAvatar: vi.fn() }, peerB = { onPeerNick: vi.fn(), onPeerAvatar: vi.fn() };
    const t = linkedPair([{ nick: "Alice", avatar: jpegAvatar, events: peerA }, { nick: "Bob", events: peerB }]);
    await t.ready();
    expect(peerB.onPeerNick).toHaveBeenCalledWith("Alice");
    expect(peerB.onPeerAvatar).toHaveBeenCalledWith(jpegAvatar);
    // The inviter learns the invited side's too; a side with no picture says so.
    expect(peerA.onPeerNick).toHaveBeenCalledWith("Bob");
    expect(peerA.onPeerAvatar).toHaveBeenCalledWith(null);
  });

  it("a name removed is said as none, and a malformed one is not taken as a removal", async () => {
    const onPeerNick = vi.fn();
    const t = linkedPair([{ nick: "Alice" }, { events: { onPeerNick } }]);
    await t.ready();
    expect(onPeerNick).toHaveBeenLastCalledWith("Alice");
    t.a.setNick(undefined);
    await t.settle("b");
    expect(onPeerNick).toHaveBeenLastCalledWith(null);
    t.a.setNick("Alice again");
    await t.settle("b");
    expect(onPeerNick).toHaveBeenLastCalledWith("Alice again");
    onPeerNick.mockClear();
    t.toB({ t: "paired-nick", n: { evil: true } });
    t.toB({ t: "paired-nick" });
    await t.settle("b");
    expect(onPeerNick).not.toHaveBeenCalled();
  });

  it("what changed while the contact was away is said again on the next session", async () => {
    const peerB = { onPeerNick: vi.fn(), onPeerAvatar: vi.fn() };
    const t = linkedPair([{ nick: "Alice" }, { events: peerB }]);
    await t.ready();
    t.a.disconnect();
    await vi.waitFor(() => expect(t.b.isDataLinkOpen).toBe(false));
    // Changed while no session is open: nothing can be sent now.
    t.a.setNick("Alice (new)");
    t.a.setAvatar(jpegAvatar);
    expect(peerB.onPeerNick).not.toHaveBeenCalledWith("Alice (new)");
    const [ca, cb] = createChannelPair();
    (t.a as unknown as Internal).attach(ca);
    (t.b as unknown as Internal).attach(cb);
    await vi.waitFor(() => { expect(t.a.isDataLinkOpen).toBe(true); expect(t.b.isDataLinkOpen).toBe(true); });
    await vi.waitFor(() => expect(peerB.onPeerNick).toHaveBeenLastCalledWith("Alice (new)"));
    expect(peerB.onPeerAvatar).toHaveBeenLastCalledWith(jpegAvatar);
  });

  it("a name or picture changing without end is read a handful of times a minute, and the newest still counts", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"], shouldAdvanceTime: true });
    try {
      const peer = { onPeerNick: vi.fn(), onPeerAvatar: vi.fn() };
      const t = linkedPair([{}, { events: peer }]);
      await t.ready();
      peer.onPeerNick.mockClear(); peer.onPeerAvatar.mockClear();
      for (let i = 0; i < 100; i++) {
        t.toB({ t: "paired-nick", n: `Alice ${i}` });
        t.toB({ t: "paired-avatar", a: i % 2 ? jpegAvatar : "" });
      }
      await t.settle("b");
      // Each was said once as the session opened: five more get through, the rest wait as one.
      expect(peer.onPeerNick).toHaveBeenCalledTimes(5);
      expect(peer.onPeerAvatar).toHaveBeenCalledTimes(5);
      await vi.advanceTimersByTimeAsync(60_000);
      expect(peer.onPeerNick).toHaveBeenCalledTimes(6);
      expect(peer.onPeerNick).toHaveBeenLastCalledWith("Alice 99");
      expect(peer.onPeerAvatar).toHaveBeenCalledTimes(6);
      expect(peer.onPeerAvatar).toHaveBeenLastCalledWith(jpegAvatar);
      expect(t.b.presence.nick).toBe("Alice 99");
      await vi.advanceTimersByTimeAsync(120_000);
      expect(peer.onPeerNick).toHaveBeenCalledTimes(6);
    } finally { vi.useRealTimers(); }
  });

  it("the contact's word on held items, ways of paying and adapters changing without end are read a handful of times a minute, and the newest still counts", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"], shouldAdvanceTime: true });
    try {
      const peer = { onHold: vi.fn(), onPairingState: vi.fn(), onTransportDiscovery: vi.fn(async () => {}) };
      const t = linkedPair([{}, { holdSupport: true, events: peer }]);
      await t.ready();
      await t.settle("b");
      peer.onHold.mockClear(); peer.onTransportDiscovery.mockClear();
      const pairing = () => peer.onPairingState.mock.calls.length;
      const before = pairing();
      for (let i = 0; i < 200; i++) {
        t.toB({ t: "paired-hold", on: i % 2 === 0 });
        t.toB({ t: "paired-payments", m: [i % 2 ? "lightning" : "cashu"] });
        t.toB({ t: "paired-adapters", descriptors: i % 2 ? { "iroh/1": IROH_N } : {} });
      }
      await t.settle("b");
      // Six a minute each at most, the session's own included; the rest wait as one.
      expect(peer.onHold.mock.calls.length).toBeLessThanOrEqual(6);
      expect(peer.onTransportDiscovery.mock.calls.length).toBeLessThanOrEqual(6);
      expect(pairing() - before).toBeLessThanOrEqual(12);
      await vi.advanceTimersByTimeAsync(60_000);
      expect(peer.onHold.mock.calls.length).toBeLessThanOrEqual(7);
      expect(peer.onHold).toHaveBeenLastCalledWith({ peerAllows: false, peerTop: undefined });
      expect(t.b.peerAllowsHold).toBe(false);
      expect(peer.onTransportDiscovery.mock.calls.length).toBeLessThanOrEqual(7);
      expect((peer.onTransportDiscovery.mock.lastCall as unknown[] | undefined)?.[0]).toEqual({ "iroh/1": IROH_N });
      expect([...(t.b as unknown as { peerPaymentMethods: Set<string> }).peerPaymentMethods]).toEqual(["lightning"]);
      expect(pairing() - before).toBeLessThanOrEqual(14);
      const settled = [peer.onHold.mock.calls.length, peer.onTransportDiscovery.mock.calls.length, pairing()];
      await vi.advanceTimersByTimeAsync(120_000);
      expect([peer.onHold.mock.calls.length, peer.onTransportDiscovery.mock.calls.length, pairing()]).toEqual(settled);
    } finally { vi.useRealTimers(); }
  });

  it("the contact's shared apps changing without end are read a handful of times a minute, and the newest still counts", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"], shouldAdvanceTime: true });
    try {
      const onPresence = vi.fn();
      const t = linkedPair([{}, { events: { onPresence } }]);
      await t.ready();
      await t.settle("b");
      const said = () => onPresence.mock.calls.filter(([p]) => (p as { services?: { id: string }[] }).services?.some(s => s.id === "x" || s.id === "y" || s.id === "z")).length;
      for (let i = 0; i < 200; i++) t.toB({ t: "paired-services", s: { v: 1, s: [i % 2 ? "y" : "x"] } });
      // The last list is one no earlier frame sent, so only the newest held list can show it.
      t.toB({ t: "paired-services", s: { v: 1, s: ["z"] } });
      await t.settle("b");
      // Each a new list to show (the chat redraws, every tab is told): six a minute at most, the rest wait as one.
      expect(said()).toBeLessThanOrEqual(6);
      await vi.advanceTimersByTimeAsync(60_000);
      expect(said()).toBeLessThanOrEqual(7);
      expect(t.b.presence.services?.map(s => s.id)).toEqual(["z"]);
      const settled = said();
      await vi.advanceTimersByTimeAsync(120_000);
      expect(said()).toBe(settled);
    } finally { vi.useRealTimers(); }
  });

  it("a shared-apps list still waiting is dropped once the contact stops offering apps", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"], shouldAdvanceTime: true });
    try {
      const t = linkedPair([{}, {}]);
      await t.ready();
      await t.settle("b");
      for (let i = 0; i < 20; i++) t.toB({ t: "paired-services", s: { v: 1, s: [i % 2 ? "y" : "x"] } });
      await t.settle("b");
      t.toB({ t: "paired-capabilities", c: ["calls/1"] });
      await t.settle("b");
      expect(t.b.presence.services ?? []).toEqual([]);
      await vi.advanceTimersByTimeAsync(61_000);
      expect(t.b.presence.services ?? []).toEqual([]);
    } finally { vi.useRealTimers(); }
  });

  it("what the contact offers changing without end is read a handful of times a minute, and the newest still counts", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"], shouldAdvanceTime: true });
    try {
      const peer = { onPairingState: vi.fn(), onReactionsSupport: vi.fn() };
      const t = linkedPair([{ reactionsSupport: true }, { reactionsSupport: true, events: peer }]);
      await t.ready();
      await t.settle("b");
      // The session's own announcement was read at once.
      expect(t.b.supportsReactions).toBe(true);
      peer.onReactionsSupport.mockClear();
      const send = vi.spyOn(t.cb, "send");
      const pairing = () => peer.onPairingState.mock.calls.length;
      const before = pairing();
      for (let i = 0; i < 200; i++) t.toB({ t: "paired-capabilities", c: i % 2 ? ["calls/1", "services/1", "react/1"] : ["calls/1"] });
      await t.settle("b");
      // Each read is a pairing state (the chat and every tab redraw), support events and frames back: six a minute.
      expect(pairing() - before).toBeLessThanOrEqual(6);
      expect(peer.onReactionsSupport.mock.calls.length).toBeLessThanOrEqual(6);
      expect(sentFrames(send).filter(f => f.t === "paired-services").length).toBeLessThanOrEqual(6);
      await vi.advanceTimersByTimeAsync(60_000);
      expect(pairing() - before).toBeLessThanOrEqual(7);
      expect(peer.onReactionsSupport).toHaveBeenLastCalledWith(true);
      expect(t.b.supportsReactions).toBe(true);
      const settled = [pairing(), peer.onReactionsSupport.mock.calls.length];
      await vi.advanceTimersByTimeAsync(120_000);
      expect([pairing(), peer.onReactionsSupport.mock.calls.length]).toEqual(settled);
    } finally { vi.useRealTimers(); }
  });

  describe("what the contact offers, paced", () => {
    const fakeTime = () => vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"], shouldAdvanceTime: true });
    const flip = (i: number) => ({ t: "paired-capabilities", c: i % 2 ? ["calls/1", "services/1", "react/1"] : ["calls/1"] });
    /** Two sides offering reactions, with the window for what B reads of A's offer spent and a change (reactions off) waiting. */
    async function flooded(events: GhostLinkEvents = {}) {
      const t = linkedPair([{ reactionsSupport: true }, { reactionsSupport: true, events }]);
      await t.ready();
      for (let i = 0; i < 40; i++) t.toB(flip(i));
      t.toB(flip(0));
      await t.settle("b");
      expect(t.b.supportsReactions).toBe(true);
      return t;
    }
    /** A new session between the same two links, as after a reconnect. */
    async function reconnect(t: Awaited<ReturnType<typeof flooded>>) {
      t.a.disconnect();
      await vi.waitFor(() => expect(t.b.isDataLinkOpen).toBe(false));
      const [ca, cb] = createChannelPair();
      (t.a as unknown as Internal).attach(ca);
      (t.b as unknown as Internal).attach(cb);
      await vi.waitFor(() => { expect(t.a.isDataLinkOpen).toBe(true); expect(t.b.isDataLinkOpen).toBe(true); });
      return ca;
    }

    it("reads each session's first word at once, the window spent or not", async () => {
      fakeTime();
      try {
        const t = await flooded();
        for (let i = 0; i < 8; i++) {
          await reconnect(t);
          await vi.waitFor(() => expect(t.b.supportsReactions).toBe(true), { timeout: 1_000 });
        }
      } finally { vi.useRealTimers(); }
    });

    it("has a window of its own: a flood of it does not hold back the contact's name", async () => {
      fakeTime();
      try {
        const onPeerNick = vi.fn();
        const t = await flooded({ onPeerNick });
        t.toB({ t: "paired-nick", n: "Alice" });
        await t.settle("b");
        expect(onPeerNick).toHaveBeenLastCalledWith("Alice");
      } finally { vi.useRealTimers(); }
    });

    it("drops a change still waiting when the session goes: the next session's word stands", async () => {
      fakeTime();
      try {
        const t = await flooded();
        await reconnect(t);
        await vi.waitFor(() => expect(t.b.supportsReactions).toBe(true));
        await vi.advanceTimersByTimeAsync(121_000);
        expect(t.b.supportsReactions).toBe(true);
      } finally { vi.useRealTimers(); }
    });

    it("a malformed list neither waits nor replaces the change waiting", async () => {
      fakeTime();
      try {
        const t = await flooded();
        t.toB({ t: "paired-capabilities", c: "not a list" });
        await t.settle("b");
        await vi.advanceTimersByTimeAsync(61_000);
        expect(t.b.supportsReactions).toBe(false);
      } finally { vi.useRealTimers(); }
    });
  });

  it("takes a small JPEG avatar or its removal and ignores anything else", async () => {
    const onPeerAvatar = vi.fn();
    const t = linkedPair([{}, { events: { onPeerAvatar } }]);
    await t.ready();
    onPeerAvatar.mockClear();
    for (const bad of ["https://tracker.example/pixel.jpg", "data:image/svg+xml;base64," + btoa("<svg onload=alert(1)>"), 42, { a: 1 }]) {
      t.toB({ t: "paired-avatar", a: bad });
    }
    await t.settle("b");
    expect(onPeerAvatar).not.toHaveBeenCalled();
    t.a.setAvatar(jpegAvatar);
    await t.settle("b");
    expect(onPeerAvatar).toHaveBeenLastCalledWith(jpegAvatar);
    t.a.setAvatar(undefined);
    await t.settle("b");
    expect(onPeerAvatar).toHaveBeenLastCalledWith(null);
  });

  it("takes the peer's shared web apps only when the list is well formed", async () => {
    const t = linkedPair([{ getPairedServices: () => [{ id: "web", type: "http", name: "Board" }] }, {}]);
    await t.ready();
    expect(t.b.presence.services).toEqual([{ id: "web", type: "http", name: "Board" }]);
    for (const bad of [null, "web", { v: 0, s: ["x"] }, { v: 1, s: "x" }]) t.toB({ t: "paired-services", s: bad });
    await t.settle("b");
    expect(t.b.presence.services).toEqual([{ id: "web", type: "http", name: "Board" }]);
  });

  it("refreshing services re-announces the paired list on the open session", async () => {
    let shared = [{ id: "a", type: "a" }];
    const t = linkedPair([{ getPairedServices: () => shared }, {}]);
    await t.ready();
    shared = [{ id: "b", type: "b" }];
    await t.a.refreshServices();
    await t.settle("b");
    expect(t.b.presence.services).toEqual([{ id: "b", type: "b" }]);
  });

  it("accepts a well-formed paired-hold and ignores malformed ones", async () => {
    const onHold = vi.fn();
    const t = linkedPair([{}, { holdSupport: true, events: { onHold } }]);
    await t.ready();
    expect(t.b.peerAllowsHold).toBe(false);
    onHold.mockClear();
    for (const bad of [{ on: "yes" }, { on: true, top: -1 }, { on: true, top: 1.5 }, { on: true, top: 2 ** 53 }, { on: true, top: "3" }]) {
      t.toB({ t: "paired-hold", ...bad });
    }
    await t.settle("b");
    expect(onHold).not.toHaveBeenCalled();
    t.a.setHoldSupport(true, 5);
    await t.settle("b");
    expect(onHold).toHaveBeenLastCalledWith({ peerAllows: true, peerTop: 5 });
    expect(t.b.peerAllowsHold).toBe(true);
    expect(t.b.supportsHold).toBe(true);
    t.toB({ t: "paired-hold", on: false });
    await t.settle("b");
    expect(onHold).toHaveBeenLastCalledWith({ peerAllows: false, peerTop: undefined });
    expect(t.b.supportsHold).toBe(false);
  });

  it("turns groups on only for a well-formed announcement that includes version 1", async () => {
    const onGroupsSupport = vi.fn();
    const t = linkedPair([{}, { groupsSupport: true, events: { onGroupsSupport } }]);
    await t.ready();
    for (const v of [1, "1", [0], [1.5], [-1], ["1"], [1, 1, 1, 1, 1, 1, 1, 1, 1], [2]]) t.toB({ t: "paired-groups", v });
    t.toB({ t: "group-invite", g: "early" });
    await t.settle("b");
    expect(t.b.groupsSupport).toBe(false);
    expect(onGroupsSupport).not.toHaveBeenCalled();
    t.toB({ t: "paired-groups", v: [2, 1] });
    await t.settle("b");
    expect(t.b.groupsSupport).toBe(true);
    expect(onGroupsSupport).toHaveBeenCalledWith(true);
  });

  it("turns groups on once a session: off again, a later announcement does not turn them back on", async () => {
    const onGroupsSupport = vi.fn();
    const t = linkedPair([{}, { groupsSupport: true, events: { onGroupsSupport } }]);
    await t.ready();
    for (let i = 0; i < 50; i++) t.toB({ t: "paired-groups", v: i % 2 ? [2] : [1, 2] });
    await t.settle("b");
    expect(onGroupsSupport.mock.calls).toEqual([[true], [false]]);
    expect(t.b.groupsSupport).toBe(false);
  });

  it("ignores an old reconnect request and its acknowledgement", async () => {
    const t = linkedPair();
    await t.ready();
    const send = vi.spyOn(t.cb, "send");
    t.toB({ t: "paired-reconnect" });
    t.toB({ t: "paired-reconnect-ack" });
    await t.settle("b");
    expect(sentFrames(send)).not.toContainEqual({ t: "paired-reconnect-ack" });
    expect(t.b.isDataLinkOpen).toBe(true);
  });

  it("keeps only known native transports from the peer's adapters and drops malformed lists", async () => {
    const onTransportDiscovery = vi.fn(async () => {});
    const t = linkedPair([{}, { events: { onTransportDiscovery } }]);
    await t.ready();
    onTransportDiscovery.mockClear();
    for (const descriptors of [undefined, "iroh", { "iroh/1": "x".repeat(5000) }]) t.toB({ t: "paired-adapters", descriptors });
    await t.settle("b");
    expect(onTransportDiscovery).not.toHaveBeenCalled();
    t.toB({ t: "paired-adapters", descriptors: { "iroh/1": IROH_N, "evil/9": { x: 1 }, "hyperdht/1": null } });
    await t.settle("b");
    expect(onTransportDiscovery).toHaveBeenCalledOnce();
    expect(onTransportDiscovery.mock.calls[0]).toEqual([{ "iroh/1": IROH_N }, ["webrtc/1"], true]);
  });

  it("keeps of the peer's adapters only descriptors in the shape an adapter makes, as its capability record is read", async () => {
    const onTransportDiscovery = vi.fn(async () => {});
    const t = linkedPair([{}, { events: { onTransportDiscovery } }]);
    await t.ready();
    onTransportDiscovery.mockClear();
    t.toB({ t: "paired-adapters", descriptors: {
      "iroh/1": { id: 42, relay: "http://192.168.1.10:8080/x" }, "hyperdht/1": { publicKey: "not a key", relay: "ftp://relay.test" } } });
    await t.settle("b");
    expect(onTransportDiscovery.mock.calls[0]).toEqual([{}, ["webrtc/1"], true]);
    // One bad descriptor does not take the good one with it, and a field no adapter makes is not kept.
    t.toB({ t: "paired-adapters", descriptors: {
      "iroh/1": { ...IROH_N, relay: "http://192.168.1.10:8080/x" }, "hyperdht/1": { publicKey: "cd".repeat(32), relayed: true, relay: "wss://relay.test/", more: { x: 1 } } } });
    await t.settle("b");
    expect(onTransportDiscovery.mock.calls[1]).toEqual([{ "hyperdht/1": { publicKey: "cd".repeat(32), relayed: true, relay: "wss://relay.test/" } }, ["webrtc/1"], true]);
  });

  it("ignores ICE signaling on the session while no transport change is pending", async () => {
    const t = linkedPair();
    await t.ready();
    const handleSignal = vi.spyOn(t.b.dataLink, "handleSignal");
    t.toB({ t: "paired-rtc", signal: "anything" });
    await t.settle("b");
    expect(handleSignal).not.toHaveBeenCalled();
  });
});

describe("paired payments", () => {
  const request = { id: "request-1", timestamp: 10, amount: { value: "21", asset: "sat" }, memo: "coffee", endpoints: [["cashu", '{"mints":[]}']] as [string, string][] };

  it("carries requests, asks, payments and results between two chats that allow them", async () => {
    const eb = payEvents();
    const t = linkedPair([{ events: payEvents() }, { events: eb }]);
    await t.ready();
    expect(t.a.supportsPayments).toBe(true);
    await t.a.sendPaymentRequest(request);
    await t.a.sendPaymentAsk({ id: "ask-00001", timestamp: 11, amount: { value: "1.5", asset: "usdt" }, method: "usdt" });
    await t.a.sendPayment({ id: "payment-1", timestamp: 12, requestId: "request-1", amount: { value: "21", asset: "sat" }, endpoint: ["cashu", "cashuAtoken"] });
    t.a.sendPaymentResult({ id: "payment-2", ok: false, error: "no" });
    await t.settle("b");
    expect(eb.onPaymentRequest).toHaveBeenCalledWith({ ...request, ask: undefined });
    expect(eb.onPaymentAsk).toHaveBeenCalledWith({ id: "ask-00001", timestamp: 11, amount: { value: "1.5", asset: "usdt" }, method: "usdt", memo: undefined });
    expect(eb.onPayment).toHaveBeenCalledWith({ id: "payment-1", timestamp: 12, requestId: "request-1", amount: { value: "21", asset: "sat" }, memo: undefined, endpoint: ["cashu", "cashuAtoken"] });
    expect(eb.onPaymentResult).toHaveBeenCalledWith({ id: "payment-2", ok: false, credited: undefined, error: "no" });
  });

  it("drops malformed payment frames", async () => {
    const eb = payEvents();
    const t = linkedPair([{ events: payEvents() }, { events: eb }]);
    await t.ready();
    for (const bad of [
      { t: "pay-req", id: "short", ts: 1, v: "1", u: "sat", e: [["cashu", "x"]] },
      { t: "pay-req", id: "request-1", ts: 1, v: "1e5", u: "sat", e: [["cashu", "x"]] },
      { t: "pay-req", id: "request-1", ts: 1, v: "1", u: "SAT", e: [["cashu", "x"]] },
      { t: "pay-req", id: "request-1", ts: 1, v: "1", u: "sat", e: [] },
      { t: "pay", id: "payment-1", ts: 1, v: "1", u: "sat", e: ["Cashu!", "x"] },
      { t: "pay-ask", id: "ask-00001", ts: 1, v: "1", u: "sat", m: "cashu" },
      { t: "pay-res", id: "payment-1", ok: "yes" },
    ]) t.toB(bad);
    await t.settle("b");
    for (const event of Object.values(eb)) expect(event).not.toHaveBeenCalled();
  });

  it("narrows payments to the peer's latest list, ignoring unknown methods and malformed lists", async () => {
    const t = linkedPair([{ events: payEvents() }, { events: payEvents() }]);
    await t.ready();
    expect(t.b.allowsPayment("lightning")).toBe(true);
    for (const m of ["cashu", [1], Array.from({ length: 17 }, () => "cashu")]) t.toB({ t: "paired-payments", m });
    await t.settle("b");
    expect(t.b.allowsPayment("lightning")).toBe(true);
    t.toB({ t: "paired-payments", m: ["cashu", "bitcoin", "spark", "future-coin"] });
    await t.settle("b");
    expect(t.b.allowsPayment("cashu")).toBe(true);
    expect(t.b.allowsPayment("lightning")).toBe(false);
    expect(t.b.peerAllowsPayment("lightning")).toBe(false);
    expect(t.b.supportsBitcoinPayments).toBe(true);
    expect(t.b.supportsSparkPayments).toBe(true);
    expect(t.b.supportsFedimintPayments, "not in the list").toBe(false);
    t.toB({ t: "paired-payments", m: ["cashu", "fedimint"] });
    await t.settle("b");
    expect(t.b.supportsFedimintPayments).toBe(true);
    expect(t.b.supportsSparkPayments, "not in the list any more").toBe(false);
    t.toB({ t: "paired-payments", m: ["cashu", "lightning"] });
    await t.settle("b");
    expect(t.b.supportsBitcoinPayments).toBe(false);
    expect(t.b.supportsFedimintPayments).toBe(false);
    expect(t.b.supportsSparkPayments).toBe(false);
    // The contact turning a method off locally is told on the open session.
    t.a.setPaymentMethods({ cashu: false });
    await t.settle("b");
    expect(t.b.allowsPayment("cashu")).toBe(false);
    expect(t.b.supportsPayments).toBe(true);
  });

  it("says the networks of its wallets per way of paying, and reads the contact's; an older contact's none means any", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"], shouldAdvanceTime: true });
    onTestFinished(() => { vi.useRealTimers(); });
    const t = linkedPair([{ events: payEvents(), paymentNetworks: { cashu: ["testnet"], arkade: ["mainnet", "testnet"] } }, { events: payEvents() }]);
    await t.ready();
    await t.settle("b");
    expect(t.b.peerPaymentNetworks("cashu")).toEqual(["testnet"]);
    expect(t.b.peerPaymentNetworks("arkade")).toEqual(["mainnet", "testnet"]);
    expect(t.b.peerPaymentNetworks("usdt"), "said, and none: no USDT wallet").toEqual([]);
    expect(t.b.peerAllowsPayment("usdt"), "a way with no wallet is not offered").toBe(false);
    expect(t.b.peerWalletNetworks(), "the map as said: no entry for a way with no wallet").toEqual({ cashu: ["testnet"], arkade: ["mainnet", "testnet"] });
    expect(t.a.peerWalletNetworks()).toBeUndefined();
    expect(t.b.peerAllowsPayment("cashu")).toBe(true);
    // B said no networks at all (as an older app): anything may meet.
    expect(t.a.peerPaymentNetworks("cashu")).toBeUndefined();
    // A new wallet is told at once on the open session.
    t.a.setPaymentNetworks({ cashu: ["testnet", "mainnet"], arkade: ["mainnet", "testnet"] });
    await t.settle("b");
    expect(t.b.peerPaymentNetworks("cashu")).toEqual(["testnet", "mainnet"]);
    // A malformed map is ignored and the last good word stays; an unknown method is left out.
    for (const n of [["testnet"], { cashu: "testnet" }, { cashu: ["regtest"] }, Object.fromEntries(Array.from({ length: 17 }, (_, i) => [`m${i}`, []]))]) t.toB({ t: "paired-payments", m: ["cashu"], n });
    await t.settle("b");
    expect(t.b.peerPaymentNetworks("cashu")).toEqual(["testnet", "mainnet"]);
    // Ways of paying are read six times a minute: the burst above used this minute's.
    await vi.advanceTimersByTimeAsync(60_000);
    expect(t.b.peerPaymentNetworks("cashu")).toEqual(["testnet", "mainnet"]);
    t.toB({ t: "paired-payments", m: ["cashu", "future-coin"], n: { cashu: ["mainnet"], "future-coin": ["testnet"] } });
    await t.settle("b");
    expect(t.b.peerPaymentNetworks("cashu")).toEqual(["mainnet"]);
    // A list with no networks at all is an older app again.
    t.toB({ t: "paired-payments", m: ["cashu"] });
    await t.settle("b");
    expect(t.b.peerPaymentNetworks("cashu")).toBeUndefined();
    // No wallet at all: nothing is offered, and the contact sees payments off.
    t.a.setPaymentNetworks({});
    await t.settle("b");
    expect(t.b.supportsPayments).toBe(false);
    expect(t.b.peerAllowsPayment("cashu")).toBe(false);
    // A wallet whose networks are all off in this chat still names its way (the chat turned it off, not the wallet).
    t.a.setPaymentNetworks({ cashu: [] });
    await t.settle("b");
    expect(t.b.peerAllowsPayment("cashu")).toBe(true);
    expect(t.b.peerPaymentNetworks("cashu")).toEqual([]);
    // A way turned off in this chat still says its wallets' networks: the contact tells "off here" from "no wallet".
    t.a.setPaymentMethods({ cashu: false });
    await t.settle("b");
    expect(t.b.peerAllowsPayment("cashu")).toBe(false);
    expect(t.b.peerWalletNetworks()).toEqual({ cashu: [] });
  });

  it("remembers the contact's choice apart from its wallets: a way it has no wallet of is as its handshake said", async () => {
    const t = linkedPair([{ events: payEvents(), paymentNetworks: {} }, { events: payEvents() }]);
    await t.ready();
    await t.settle("b");
    // No wallet at all: nothing can be paid now, but the contact did not turn Cashu or Lightning off.
    expect(t.b.peerAllowsPayment("cashu")).toBe(false);
    expect(t.b.peerChoosesPayment("cashu")).toBe(true);
    expect(t.b.peerChoosesPayment("lightning")).toBe(true);
    expect(t.b.peerChoosesPayment("usdt"), "not in its handshake either").toBe(t.b.peerAllowsPayment("usdt"));
    // A wallet made: in the list, chosen.
    t.a.setPaymentNetworks({ cashu: ["mainnet"] });
    await t.settle("b");
    expect(t.b.peerChoosesPayment("cashu")).toBe(true);
    // Turned off with a wallet: its networks name it, so the list leaving it out is its choice.
    t.a.setPaymentMethods({ cashu: false });
    await t.settle("b");
    expect(t.b.peerChoosesPayment("cashu")).toBe(false);
    expect(t.b.peerChoosesPayment("lightning"), "no wallet: as the handshake said").toBe(true);
    // An older contact says no networks: its list is its choice.
    t.toB({ t: "paired-payments", m: ["lightning"] });
    await t.settle("b");
    expect(t.b.peerChoosesPayment("cashu")).toBe(false);
    expect(t.b.peerChoosesPayment("lightning")).toBe(true);
  });

  it("an older contact that did not offer payments in its handshake is sent no payment frames", async () => {
    const onPaymentRequest = vi.fn();
    // An older app never says its payment list on the session, so only the handshake offer counts.
    const t = linkedPair([{ events: payEvents() }, { events: { onPaymentRequest } }], data => typeof data === "string" && data.includes('"paired-payments"'));
    await t.ready();
    expect(t.a.supportsPayments).toBe(false);
    await expect(t.a.sendPaymentRequest(request)).rejects.toThrow("Your contact has payments off in this chat, or needs an updated Ghostly");
    const send = vi.spyOn(t.ca, "send");
    t.a.sendPaymentResult({ id: "payment-1", ok: true });
    expect(send).not.toHaveBeenCalled();
    expect(onPaymentRequest).not.toHaveBeenCalled();
  });

  // The app's rule (Chat.tsx): a contact whose networks name no wallet offers no way until it makes one. Both ran the
  // same release, and the refusal said they needed an updated Ghostly.
  it("a contact with no wallet is refused as having no wallet yet; one with a wallet and nothing on, as off or older", async () => {
    const t = linkedPair([{ events: payEvents(), paymentNetworks: {} }, { events: payEvents() }]);
    await t.ready();
    await t.settle("b");
    const noWallet = await t.b.requirePaymentSupport().catch((e: unknown) => e);
    expect(noWallet).toMatchObject({ engineCode: "contactNoWallet", message: "Your contact has no wallet yet: they need one to pay or be paid" });
    expect(String(noWallet)).not.toMatch(/updated/);
    // A wallet, and every way it has turned off in this chat: off here, or an app that cannot say more.
    t.a.setPaymentNetworks({ cashu: ["testnet"] });
    t.a.setPaymentMethods({ cashu: false });
    await t.settle("b");
    await expect(t.b.requirePaymentSupport()).rejects.toMatchObject({ engineCode: "contactNoPayments", message: "Your contact has payments off in this chat, or needs an updated Ghostly" });
    // A wallet made and on: nothing refused.
    t.a.setPaymentMethods({});
    await t.settle("b");
    await expect(t.b.requirePaymentSupport()).resolves.toBeUndefined();
  });

  it("a contact that turned all payments off is told apart from one that allows them", async () => {
    const onPaymentRequest = vi.fn();
    const off = { cashu: false, lightning: false, arkade: false, usdt: false, bark: false, bitcoin: false, fedimint: false, spark: false };
    const t = linkedPair([{ events: payEvents() }, { paymentMethods: off, events: { ...payEvents(), onPaymentRequest } }]);
    await t.ready();
    expect(t.a.supportsPayments).toBe(false);
    expect(t.a.peerAllowsPayment("cashu")).toBe(false);
    t.toB({ t: "pay-req", id: "request-1", ts: 1, v: "1", u: "sat", e: [["cashu", "x"]] });
    await t.settle("b");
    expect(onPaymentRequest).not.toHaveBeenCalled();
  });

  it("refuses every payment when this chat turned them all off", async () => {
    const off = { cashu: false, lightning: false, arkade: false, usdt: false, bark: false, bitcoin: false, fedimint: false, spark: false };
    const t = linkedPair([{ paymentMethods: off, events: payEvents() }, { events: payEvents() }]);
    await t.ready();
    await expect(t.a.sendPaymentRequest(request)).rejects.toThrow("Payments are turned off in this chat.");
    expect(t.a.allowsPayment("cashu")).toBe(false);
  });
});

describe("paired proofs", () => {
  it("delivers identity and peer proof frames when both sides offer them, with matching scopes", async () => {
    const onIdentityProof = vi.fn(async () => {}), onPeerProof = vi.fn(async () => {});
    const t = linkedPair([{ events: { onIdentityProof: vi.fn(async () => {}), onPeerProof: vi.fn(async () => {}) } }, { events: { onIdentityProof, onPeerProof } }]);
    await t.ready();
    expect(t.a.identitySupport).toBe(true);
    expect(t.a.peerProofSupport).toBe(true);
    expect(t.a.peerProofAdapters.length).toBeGreaterThan(0);
    t.a.sendIdentityProof({ t: "idp-offer", x: 1 });
    t.a.sendPeerProof({ t: "proof-offer", x: 2 });
    await t.settle("b");
    expect(onIdentityProof).toHaveBeenCalledWith({ t: "idp-offer", x: 1 });
    expect(onPeerProof).toHaveBeenCalledWith({ t: "proof-offer", x: 2 });

    const [ia, ib] = [t.a.identityScope(), t.b.identityScope()];
    expect(ia.context).toBe(ib.context);
    expect(ia.session).toBe(ib.session);
    expect(ia.subject).toBe(ib.audience);
    expect(ib.subject).toBe(ia.audience);
    const [pa, pb] = await Promise.all([t.a.peerProofScope(), t.b.peerProofScope()]);
    expect(pa).toEqual({ subject: ia.subject, audience: ia.audience, context: ia.context, session: ia.session });
    expect(pb.subject).toBe(pa.audience);
    expect(t.a.proofSession).toBe(ia.session);
  });

  it("refuses proofs that are too large", async () => {
    const t = linkedPair([{ events: { onIdentityProof: vi.fn(async () => {}), onPeerProof: vi.fn(async () => {}) } },
      { events: { onIdentityProof: vi.fn(async () => {}), onPeerProof: vi.fn(async () => {}) } }]);
    await t.ready();
    expect(() => t.a.sendIdentityProof({ t: "idp-x", pad: "x".repeat(32 * 1024) })).toThrow("Identity proof too large");
    expect(() => t.a.sendPeerProof({ t: "proof-x", pad: "x".repeat(8192) })).toThrow("Proof too large");
  });

  it("reads a bounded number of identity frames from the contact per window, dropping the rest", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const onIdentityProof = vi.fn(async () => {});
    const t = linkedPair([{ events: { onIdentityProof: vi.fn(async () => {}) } }, { events: { onIdentityProof } }]);
    await t.ready();
    for (let i = 0; i < IDENTITY_FRAME_LIMIT + 25; i++) t.a.sendIdentityProof({ t: "idp-request", i });
    await t.settle("b");
    expect(onIdentityProof).toHaveBeenCalledTimes(IDENTITY_FRAME_LIMIT);
    vi.setSystemTime(Date.now() + IDENTITY_FRAME_WINDOW_MS);
    t.a.sendIdentityProof({ t: "idp-request", i: -1 });
    await t.settle("b");
    expect(onIdentityProof).toHaveBeenLastCalledWith({ t: "idp-request", i: -1 });
    vi.useRealTimers();
  });

  it("keeps proof frames away from an app that did not offer proofs, and refuses to send them", async () => {
    const onIdentityProof = vi.fn(async () => {}), onPeerProof = vi.fn(async () => {});
    const t = linkedPair([{ events: { onIdentityProof, onPeerProof } }, {}]);
    await t.ready();
    expect(t.a.identitySupport).toBe(false);
    expect(t.a.peerProofSupport).toBe(false);
    expect(t.a.peerProofAdapters).toEqual([]);
    expect(t.a.proofSession).toBeUndefined();
    expect(() => t.a.sendIdentityProof({ t: "idp-x" })).toThrow(/unavailable/);
    expect(() => t.a.sendPeerProof({ t: "proof-x" })).toThrow(/unavailable/);
    expect(() => t.a.identityScope()).toThrow("Connect to this contact first");
    await expect(t.a.peerProofScope()).rejects.toThrow(/supporting optional proofs/);
    t.toA({ t: "idp-offer" });
    t.toA({ t: "proof-offer" });
    await t.settle("a");
    expect(onIdentityProof).not.toHaveBeenCalled();
    expect(onPeerProof).not.toHaveBeenCalled();
  });
});

describe("paired files and web apps", () => {
  const file = { id: "abcdefgh12345678", name: "note.txt", mime: "text/plain", size: 5, timestamp: 1 };

  it("sends a file to a contact that offers files", async () => {
    const { sink, text } = memorySink();
    const onFileComplete = vi.fn();
    const onFileIncoming = vi.fn(() => sink);
    const t = linkedPair([{ events: { onFileIncoming: () => null, onFileComplete } }, { events: { onFileIncoming } }]);
    await t.ready();
    expect(t.a.supportsFiles).toBe(true);
    await t.a.sendFile(file, bytesOf(utf8Encode("hello")));
    expect(onFileIncoming).toHaveBeenCalledWith(expect.objectContaining({ id: file.id, name: "note.txt", size: 5 }));
    expect(text()).toBe("hello");
    expect(onFileComplete).toHaveBeenCalledWith(file.id, "out");
  });

  it("refuses files with a contact that does not offer them and ignores file frames from it", async () => {
    const onFileIncoming = vi.fn(() => null);
    const t = linkedPair([{ events: { onFileIncoming } }, {}]);
    await t.ready();
    expect(t.a.supportsFiles).toBe(false);
    await expect(t.a.sendFile(file, bytesOf(utf8Encode("hello")))).rejects.toThrow(/does not support files/);
    t.toA({ t: "pf-offer", id: file.id, n: "x", s: 1, m: "text/plain", ts: 1 });
    await t.settle("a");
    expect(onFileIncoming).not.toHaveBeenCalled();
  });

  it("reaches a web app the contact shares over the session", async () => {
    const localFetch = okFetch();
    const t = linkedPair([{}, { getHostedHttpService: webService, localFetch }]);
    await t.ready();
    const response = await t.a.request("web", { method: "GET", path: "/hello" });
    expect(response.status).toBe(200);
    expect(utf8Decode(await response.bytes())).toBe("ok");
    expect(localFetch).toHaveBeenCalledWith(expect.objectContaining({ url: "http://localhost:3400/hello", method: "GET" }));
  });
});

describe("paired connecting", () => {
  it("connect reports a WebRTC attempt that could not start and rejects its waiter", async () => {
    const onPairingState = vi.fn();
    const link = makeLink(createLink().mine, { events: { onPairingState } });
    await expect(link.connect()).rejects.toThrow("Could not connect to the peer");
    expect(onPairingState).toHaveBeenCalledWith({ status: "connecting" });
  });

  it("connect gives up after its timeout, and a hang-up cancels a pending attempt", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const link = makeLink(createLink().mine, {});
    vi.spyOn(link.dataLink, "connect").mockReturnValue(new Promise(() => {}));
    const timedOut = link.connect(1_000).catch((error: Error & { code?: string }) => error);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(await timedOut).toMatchObject({ code: "timeout" });
    const cancelled = link.connect(1_000).catch((error: Error) => error);
    link.disconnect();
    expect(await cancelled).toMatchObject({ message: "Connection attempt cancelled" });
  });

  it("without WebRTC or a native transport there is nothing to dial", async () => {
    const onPairingState = vi.fn();
    const link = makeLink(createLink().mine, { rtcAvailable: false, events: { onPairingState } });
    await expect(link.connect()).rejects.toThrow(/No transport both apps allow/);
    expect(onPairingState).toHaveBeenLastCalledWith(expect.objectContaining({ status: "error" }));
  });

  it("an open session connects at once, and refuses an unavailable transport preference", async () => {
    const t = linkedPair();
    await t.ready();
    await expect(t.a.connect()).resolves.toBeUndefined();
    await expect(t.a.setTransportPreference("iroh/1", true)).rejects.toThrow("Transport unavailable in this runtime");
    await expect(t.a.setDeliveryMode("dht")).rejects.toThrow(/DHT delivery is unavailable/);
  });

  it("takes the Fallback switch on the chosen transport while its endpoint is down, and still refuses choosing it", async () => {
    // Iroh chosen with Fallback off, its endpoint down (its relay out of reach): the chat waits for it, on the DHT
    // (WISP 100). Fallback on was refused, so no other transport could carry the chat meanwhile.
    const link = makeLink(createLink().mine, { native: { preferred: "iroh/1", fallback: false } });
    const offer = () => (link as unknown as { transportOffer(): string[] }).transportOffer();
    expect(link.availableTransports).toEqual(["webrtc/1"]);
    expect(offer()).toEqual([]);
    await link.setTransportPreference("iroh/1", true, false, false);
    expect(offer()).toEqual(["webrtc/1"]);
    await link.setTransportPreference("iroh/1", false, false, false);
    expect(offer()).toEqual([]);
    // A choice of it, another transport, or Automatic naming it: refused as before.
    await expect(link.setTransportPreference("iroh/1", true)).rejects.toThrow("Transport unavailable in this runtime");
    await expect(link.setTransportPreference("hyperdht/1", true, false, false)).rejects.toThrow("Transport unavailable in this runtime");
    await expect(link.setTransportPreference("iroh/1", true, true, false)).rejects.toThrow("Transport unavailable in this runtime");
    expect(offer()).toEqual([]);
  });

  it("a native endpoint is refused by a legacy chat and by a stopped one", async () => {
    const legacy = makeLink(createLink().mine, { profile: false });
    const close = vi.fn(async () => {});
    legacy.registerEndpoint({ transport: "iroh/1", descriptor: {}, onConnection: null, onDescriptor: null, connect: vi.fn(), close });
    expect(close).toHaveBeenCalledOnce();
    expect(legacy.availableTransports).toEqual(["webrtc/1"]);
    await expect(legacy.setTransportPreference("webrtc/1", true)).rejects.toThrow(/unavailable/);
    const stopped = makeLink(createLink().mine, {});
    await stopped.stop(false);
    stopped.registerEndpoint({ transport: "iroh/1", descriptor: {}, onConnection: null, onDescriptor: null, connect: vi.fn(), close });
    expect(close).toHaveBeenCalledTimes(2);
  });

  it("an endpoint that becomes unavailable is forgotten, and a free one can be released", async () => {
    const onTransportsChanged = vi.fn();
    const link = makeLink(createLink().mine, { events: { onTransportsChanged } });
    const close = vi.fn(async () => {});
    const endpoint = { transport: "iroh/1" as const, descriptor: {}, onConnection: null, onDescriptor: null, onUnavailable: null as null | (() => void), connect: vi.fn(), close };
    link.registerEndpoint(endpoint);
    expect(link.availableTransports).toEqual(["webrtc/1", "iroh/1"]);
    endpoint.onUnavailable!();
    expect(link.availableTransports).toEqual(["webrtc/1"]);
    expect(onTransportsChanged).toHaveBeenCalledOnce();
    link.registerEndpoint(endpoint);
    expect(link.canReleaseEndpoint("iroh/1")).toBe(true);
    await link.releaseEndpoint("iroh/1");
    expect(close).toHaveBeenCalledOnce();
    expect(link.availableTransports).toEqual(["webrtc/1"]);
  });
});

describe("legacy data link frames", () => {
  it("greets with version, services and nick, and flushes messages still waiting in Pkarr", async () => {
    const onPresence = vi.fn(), onMessage = vi.fn();
    const t = legacyPair([{ nick: "Ann", getServices: () => [{ id: "web", type: "http" }] }, { events: { onPresence, onMessage } }]);
    const send = vi.spyOn(t.ca, "send");
    await t.a.session.sendMessage("queued", 7);
    t.attach();
    expect(sentFrames(send)[0]).toEqual({ t: "hello", v: 1, svc: { v: 1, s: [{ i: "web", t: "http" }] }, nick: "Ann" });
    await vi.waitFor(() => expect(onMessage).toHaveBeenCalledWith({ text: "queued", timestamp: 7, via: "datalink" }));
    expect(t.b.presence).toMatchObject({ online: true, services: [{ id: "web", type: "http" }] });
    expect(t.b.isDataLinkOpen).toBe(true);
  });

  it("carries chat and call signals, falling back to Pkarr for a message too long for the link", async () => {
    const onMessage = vi.fn(), onCallSignal = vi.fn();
    const t = legacyPair([{}, { events: { onMessage, onCallSignal } }]);
    t.attach();
    const pkarr = vi.spyOn(t.a.session, "sendMessage").mockResolvedValue(null);
    const call = vi.spyOn(t.a.session, "setCallSignal").mockResolvedValue();
    expect(await t.a.sendMessage("hi", 3)).toBeNull();
    const ring = JSON.stringify({ t: "h", ts: Date.now() });
    await t.a.setCallSignal(ring);
    await vi.waitFor(() => expect(onCallSignal).toHaveBeenCalledWith(expect.stringContaining(ring.slice(0, -1))));
    expect(onMessage).toHaveBeenCalledWith({ text: "hi", timestamp: 3, via: "datalink" });
    expect(call).toHaveBeenCalledWith(ring);
    expect(pkarr).not.toHaveBeenCalled();
    const long = "x".repeat(16 * 1024 / 4 + 1);
    await t.a.sendMessage(long, 4);
    expect(pkarr).toHaveBeenCalledWith(long, 4);
    vi.spyOn(t.ca, "send").mockImplementation(() => { throw new Error("closing"); });
    await t.a.sendMessage("fallback", 5);
    expect(pkarr).toHaveBeenLastCalledWith("fallback", 5);
    await t.a.setCallSignal("ring again");
    expect(call).toHaveBeenLastCalledWith("ring again");
  });

  it("ignores malformed control frames and chunks, and answers a ping with the same timestamp", async () => {
    const onMessage = vi.fn(), onCallSignal = vi.fn(), onPaymentRequest = vi.fn();
    const t = legacyPair([{}, { events: { onMessage, onCallSignal, onPaymentRequest } }]);
    t.attach();
    const send = vi.spyOn(t.cb, "send");
    for (const bad of [
      "garbage", "null", '{"t":"unknown"}',
      { t: "m", ts: "1", m: "x" }, { t: "m", ts: 1, m: "x".repeat(16 * 1024 + 1) },
      { t: "call", s: 5 }, { t: "pay-req", id: "x", ts: 1, v: "1", u: "sat", e: [] },
      { t: "rst", id: 1, d: "z" }, { t: "ping", ts: "now" },
      { t: "svc", svc: { v: 0, s: [] } },
      new Uint8Array([1, 2]), new Uint8Array([9, 0, 0, 0, 1, 0, 1]), new Uint8Array(16 * 1024 + 1),
    ]) t.toB(bad);
    // Resets and stray chunks for streams nobody opened are harmless.
    for (const d of ["q", "s", "f"]) t.toB({ t: "rst", id: 77, d, e: "gone" });
    for (const kind of Object.values(CHUNK_KIND)) t.toB(encodeChunk({ kind, id: 77, end: true, payload: new Uint8Array([1]) }));
    t.toB({ t: "pong", ts: 1 });
    t.toB({ t: "ping", ts: 99 });
    await vi.waitFor(() => expect(sentFrames(send)).toContainEqual({ t: "pong", ts: 99 }));
    expect(onMessage).not.toHaveBeenCalled();
    expect(onCallSignal).not.toHaveBeenCalled();
    expect(onPaymentRequest).not.toHaveBeenCalled();
    expect(t.b.isDataLinkOpen).toBe(true);
  });

  it("takes at most the call receive limit of signals per window, counted before they are read, and none twice", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const onCallSignal = vi.fn();
    const t = legacyPair([{}, { events: { onCallSignal } }]);
    t.attach();
    const base = Date.now();
    const signal = (i: number) => JSON.stringify({ t: "h", ts: base + i });
    for (let i = 0; i <= CALL_RECEIVE_LIMIT; i++) t.toB({ t: "call", s: signal(i) });
    await vi.waitFor(() => expect(onCallSignal).toHaveBeenCalledTimes(CALL_RECEIVE_LIMIT));
    await new Promise(resolve => setTimeout(resolve, 50));
    expect(onCallSignal).toHaveBeenCalledTimes(CALL_RECEIVE_LIMIT);
    // The next window takes them again; one already heard is not news, and a malformed one is not handed on.
    vi.setSystemTime(Date.now() + CALL_RATE_WINDOW_MS);
    t.toB({ t: "call", s: signal(CALL_RECEIVE_LIMIT - 1) });
    t.toB({ t: "call", s: "not a signal" });
    t.toB({ t: "call", s: signal(CALL_RECEIVE_LIMIT) });
    await vi.waitFor(() => expect(onCallSignal).toHaveBeenCalledTimes(CALL_RECEIVE_LIMIT + 1));
    await new Promise(resolve => setTimeout(resolve, 50));
    expect(onCallSignal).toHaveBeenCalledTimes(CALL_RECEIVE_LIMIT + 1);
    expect(onCallSignal).toHaveBeenLastCalledWith(expect.stringContaining(`"ts":${base + CALL_RECEIVE_LIMIT}`));
    expect(t.b.isDataLinkOpen).toBe(true);
  });

  it("the contact's shared apps changing without end are read a handful of times a minute, and the newest still counts", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"], shouldAdvanceTime: true });
    try {
      const onPresence = vi.fn();
      const t = legacyPair([{}, { events: { onPresence } }]);
      t.attach();
      const said = () => onPresence.mock.calls.filter(([p]) => (p as { services?: { id: string }[] }).services?.some(s => s.id === "x" || s.id === "y")).length;
      for (let i = 0; i < 200; i++) t.toB({ t: "svc", svc: { v: 1, s: [i % 2 ? "y" : "x"] } });
      await vi.advanceTimersByTimeAsync(0);
      // Each a new list to show (the chat redraws, every tab is told): six a minute at most, the rest wait as one.
      expect(said()).toBeLessThanOrEqual(6);
      await vi.advanceTimersByTimeAsync(60_000);
      expect(said()).toBeLessThanOrEqual(7);
      expect(t.b.presence.services?.map(s => s.id)).toEqual(["y"]);
      const settled = said();
      await vi.advanceTimersByTimeAsync(120_000);
      expect(said()).toBe(settled);
    } finally { vi.useRealTimers(); }
  });

  it("offers only Cashu and Lightning and carries payments, but never an ask", async () => {
    const eb = payEvents();
    const t = legacyPair([{}, { events: eb }]);
    t.attach();
    expect(t.a.allowsPayment("cashu")).toBe(true);
    expect(t.a.allowsPayment("lightning")).toBe(true);
    expect(t.a.allowsPayment("arkade")).toBe(false);
    expect(t.a.peerAllowsPayment("cashu")).toBe(false);
    expect(t.a.peerAllowsHold).toBe(false);
    await expect(t.a.sendPaymentAsk({ id: "ask-00001", timestamp: 1, amount: { value: "1", asset: "sat" }, method: "bark" })).rejects.toThrow(/paired chat/);
    await t.a.sendPaymentRequest({ id: "request-1", timestamp: 1, amount: { value: "2", asset: "sat" }, endpoints: [["cashu", "{}"]] });
    await t.a.sendPayment({ id: "payment-1", timestamp: 2, amount: { value: "2", asset: "sat" }, endpoint: ["cashu", "token"] });
    t.a.sendPaymentResult({ id: "payment-0", ok: true, credited: "1" });
    await vi.waitFor(() => expect(eb.onPaymentResult).toHaveBeenCalledWith({ id: "payment-0", ok: true, credited: "1", error: undefined }));
    expect(eb.onPaymentRequest).toHaveBeenCalledWith(expect.objectContaining({ id: "request-1", amount: { value: "2", asset: "sat" } }));
    expect(eb.onPayment).toHaveBeenCalledWith(expect.objectContaining({ id: "payment-1", endpoint: ["cashu", "token"] }));
  });

  it("serves HTTP requests and files over the link", async () => {
    const localFetch = okFetch();
    const { sink, text } = memorySink();
    const onFileComplete = vi.fn();
    const t = legacyPair([{ events: { onFileComplete } }, { getHostedHttpService: webService, localFetch, events: { onFileIncoming: () => sink } }]);
    t.attach();
    const response = await t.a.request("web", { method: "GET", path: "/x" });
    expect(response.status).toBe(200);
    expect(utf8Decode(await response.bytes())).toBe("ok");
    await expect(t.a.sendFile({ id: "bad id!", name: "a.txt", mime: "text/plain", size: 5, timestamp: 1 }, bytesOf(utf8Encode("abcde"))))
      .rejects.toThrow("The peer refused the file");
    await t.a.sendFile({ id: "abcdefgh12345678", name: "a.txt", mime: "text/plain", size: 5, timestamp: 1 }, bytesOf(utf8Encode("abcde")));
    await vi.waitFor(() => expect(onFileComplete).toHaveBeenCalledWith("abcdefgh12345678", "out"));
    expect(text()).toBe("abcde");
  });

  it("a file the receiver refuses is refused, and one whose link drops mid-send says the connection was lost", async () => {
    const onFileFailed = vi.fn();
    const t = legacyPair([{ events: { onFileFailed } }, { events: { onFileIncoming: (file) => file.id === "abcdefgh12345678" ? null : memorySink().sink } }]);
    t.attach();
    await expect(t.a.sendFile({ id: "abcdefgh12345678", name: "a.txt", mime: "text/plain", size: 5, timestamp: 1 }, bytesOf(utf8Encode("abcde"))))
      .rejects.toThrow("The peer refused the file");
    expect(onFileFailed).toHaveBeenLastCalledWith("abcdefgh12345678", "The peer refused the file", "out");

    let release!: () => void;
    const sending = t.a.sendFile({ id: "abcdefgh87654321", name: "b.txt", mime: "text/plain", size: 5, timestamp: 2 }, (async function* () {
      await new Promise<void>((resolve) => (release = resolve));
      yield utf8Encode("abcde");
    })());
    await vi.waitFor(() => expect(release).toBeTypeOf("function"));
    // The connection drops: the channel closes and the data link's close detaches the link, as a WebRTC close does.
    t.ca.close();
    (t.a as unknown as { detach(): void }).detach();
    release();
    await expect(sending).rejects.toThrow("Connection lost");
    expect(onFileFailed).toHaveBeenLastCalledWith("abcdefgh87654321", "Connection lost", "out");
  });

  it("re-announces services on the link and in Pkarr, and a hang-up closes everything", async () => {
    let services = [{ id: "a", type: "a" }];
    const t = legacyPair([{ getServices: () => services }, {}]);
    t.attach();
    const advertise = vi.spyOn(t.a.session, "refreshAdvertisement").mockResolvedValue();
    services = [{ id: "b", type: "b" }];
    await t.a.refreshServices();
    expect(advertise).toHaveBeenCalled();
    await vi.waitFor(() => expect(t.b.presence.services).toEqual([{ id: "b", type: "b" }]));
    t.a.disconnect();
    expect(t.a.isDataLinkOpen).toBe(false);
    await expect(t.a.sendPayment({ id: "payment-1", timestamp: 2, amount: { value: "2", asset: "sat" }, endpoint: ["cashu", "t"] })).rejects.toThrow();
  });
});

describe("native transports", () => {
  const binding: NativeBinding = { transport: "iroh/1", context: "c".repeat(64), identities: ["a".repeat(64), "b".repeat(64)] };
  const endpoint = (connect: NativeEndpoint["connect"] = vi.fn()) =>
    ({ transport: "iroh/1" as const, descriptor: IROH_N, onConnection: null, onDescriptor: null, connect, close: vi.fn(async () => {}) }) as unknown as NativeEndpoint & { onConnection: (c: BoundChannel) => void };
  const irohFirst: Side = { native: { preferred: "iroh/1", fallback: true } };

  function nativePair(dialer?: NativeEndpoint["connect"]) {
    const invitation = createLink();
    const onDataLinkState = vi.fn();
    const a = makeLink(invitation.mine, { ...irohFirst, events: { onDataLinkState } });
    const b = makeLink(invitation.invite, irohFirst);
    const ea = endpoint(dialer), eb = endpoint();
    a.registerEndpoint(ea); b.registerEndpoint(eb);
    return { a, b, ea, eb, onDataLinkState };
  }
  const open = async (...links: GhostLink[]) => vi.waitFor(() => { for (const link of links) expect(link.isDataLinkOpen).toBe(true); });

  it("an incoming native connection opens a paired session, and a second one while open that does not authenticate is closed", async () => {
    const t = nativePair();
    const [ca, cb] = createChannelPair();
    t.ea.onConnection({ channel: ca, binding });
    t.eb.onConnection({ channel: cb, binding });
    await open(t.a, t.b);
    expect(t.onDataLinkState).toHaveBeenLastCalledWith("open");
    // A second connection is the contact dialling afresh (its app restarted) only once it proves to be the contact.
    const [extra, far] = createChannelPair();
    const close = vi.spyOn(extra, "close");
    t.ea.onConnection({ channel: extra, binding });
    far.send(JSON.stringify({ t: "pair-offer", v: 1 }));
    await vi.waitFor(() => expect(close).toHaveBeenCalled());
    expect(t.a.isDataLinkOpen).toBe(true);
    expect(t.b.isDataLinkOpen).toBe(true);
    // A native session going away is reported as the link going idle.
    t.a.disconnect();
    expect(t.onDataLinkState).toHaveBeenLastCalledWith("idle");
  });

  it("an old reconnect request leaves the open session to a dial that does not authenticate", async () => {
    const t = nativePair();
    const [ca, cb] = createChannelPair();
    t.ea.onConnection({ channel: ca, binding });
    t.eb.onConnection({ channel: cb, binding });
    await open(t.a, t.b);
    const sent = vi.spyOn(ca, "send");
    cb.send(JSON.stringify({ t: "paired-reconnect" }));
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(sentFrames(sent)).not.toContainEqual({ t: "paired-reconnect-ack" });
    // Anyone may dial the endpoint: until the dial proves to be the contact, the live session stays.
    const [extra, far] = createChannelPair();
    const close = vi.spyOn(extra, "close");
    t.ea.onConnection({ channel: extra, binding });
    far.send(JSON.stringify({ t: "pair-offer", v: 1 }));
    await vi.waitFor(() => expect(close).toHaveBeenCalled());
    expect((ca as FrameChannel & { closed: boolean }).closed).toBe(false);
    expect((t.a as unknown as Internal).channel).toBe(ca);
    expect(t.a.isDataLinkOpen).toBe(true);
  });

  it("an incoming connection on a transport this side does not offer is closed", async () => {
    const link = makeLink(createLink().mine, { native: { preferred: "webrtc/1", fallback: false } });
    const e = endpoint();
    link.registerEndpoint(e);
    const [channel] = createChannelPair();
    const close = vi.spyOn(channel, "close");
    e.onConnection({ channel, binding });
    expect(close).toHaveBeenCalled();
    expect(link.isDataLinkOpen).toBe(false);
  });

  it("dials the contact's remembered native transport and resolves once the session is open", async () => {
    const invitation = createLink();
    const [ca, cb] = createChannelPair();
    const a = makeLink(invitation.mine, { native: { preferred: "iroh/1", fallback: true, peerDescriptors: { "iroh/1": IROH_B }, peerTransports: ["iroh/1"] } });
    const b = makeLink(invitation.invite, irohFirst);
    const dial = vi.fn(async () => ({ channel: ca, binding }));
    a.registerEndpoint(endpoint(dial));
    const eb = endpoint();
    b.registerEndpoint(eb);
    const connecting = a.connect();
    await vi.waitFor(() => expect(dial).toHaveBeenCalledWith(IROH_B));
    eb.onConnection({ channel: cb, binding });
    await expect(connecting).resolves.toBeUndefined();
    expect(a.canReleaseEndpoint("iroh/1")).toBe(false);
  });

  it("reports a native dial that fails, and one with no known address for the contact", async () => {
    const failing = makeLink(createLink().mine, { native: { preferred: "iroh/1", fallback: false, peerDescriptors: { "iroh/1": IROH_N }, peerTransports: ["iroh/1"] } });
    failing.registerEndpoint(endpoint(vi.fn(async () => { throw new Error("iroh: no route"); })));
    await expect(failing.connect()).rejects.toThrow("iroh: no route");
    const unknown = makeLink(createLink().mine, { native: { preferred: "iroh/1", fallback: false, peerTransports: ["iroh/1"] } });
    unknown.registerEndpoint(endpoint());
    await expect(unknown.connect()).rejects.toThrow(/Peer native address unavailable/);
    // A descriptor kept from before they were checked, in no shape an adapter makes: not dialled, as one never told.
    const dial = vi.fn();
    const kept = makeLink(createLink().mine, { native: { preferred: "iroh/1", fallback: false, peerTransports: ["iroh/1"],
      peerDescriptors: { "iroh/1": { id: "aa".repeat(32), relay: "http://192.168.1.10:8080/x", addresses: [] } } } });
    kept.registerEndpoint(endpoint(dial));
    await expect(kept.connect()).rejects.toThrow(/Peer native address unavailable/);
    expect(dial).not.toHaveBeenCalled();
  });

  it("with no WebRTC between the two apps, a contact's unknown address is not left to a WebRTC session that cannot happen", async () => {
    // The contact's app gave this chat's listener to another chat (or never said it): over WebRTC, a session tells it.
    const NO_RTC = "Peer native address unavailable; the contact's app has not given it yet";
    const both = makeLink(createLink().mine, { native: { preferred: "iroh/1", fallback: true, peerTransports: ["iroh/1", "webrtc/1"] } });
    both.registerEndpoint(endpoint());
    await expect(both.connect()).rejects.toThrow("Peer native address unavailable; reconnect WebRTC once to exchange endpoints");
    // The contact's app runs no WebRTC (a Linux Desktop, the CLI): it says the address itself, once it uses the chat.
    const theirs = makeLink(createLink().mine, { native: { preferred: "iroh/1", fallback: false, peerTransports: ["iroh/1"] } });
    theirs.registerEndpoint(endpoint());
    await expect(theirs.connect()).rejects.toThrow(NO_RTC);
    // Nor does this app.
    const mine = makeLink(createLink().mine, { rtcAvailable: false, native: { preferred: "iroh/1", fallback: false, peerTransports: ["iroh/1", "webrtc/1"] } });
    mine.registerEndpoint(endpoint());
    await expect(mine.connect()).rejects.toThrow(NO_RTC);
  });
});

describe("changing transport on an open session", () => {
  const binding: NativeBinding = { transport: "iroh/1", context: "d".repeat(64), identities: ["a".repeat(64), "b".repeat(64)] };

  /**
   * Two links open over WebRTC that can also reach each other over iroh, through an in-memory "network". The frame kinds
   * in `held` that A sends on iroh wait until `release()`. `sideB` is B's alone, over `side`.
   */
  function switchable(dialFails = false, side: Side = {}, held = new Set<string>(), sideB: Side = {}) {
    const invitation = createLink();
    const onPairingStateA = vi.fn(), onPairingStateB = vi.fn(), onMessageB = vi.fn(), onPeerNickB = vi.fn();
    const onReactionB = vi.fn(async () => true), onPinB = vi.fn(async () => true), onMessageEditB = vi.fn(async () => true);
    const onGroupFrameB = vi.fn(), onGroupsSupportB = vi.fn();
    const links = [
      makeLink(invitation.mine, { ...side, native: { preferred: "webrtc/1", fallback: true }, events: { onMessage: vi.fn(), onPairingState: onPairingStateA } }),
      makeLink(invitation.invite, { ...side, ...sideB, native: { preferred: "webrtc/1", fallback: true }, events: { onMessage: onMessageB, onPairingState: onPairingStateB, onPeerNick: onPeerNickB, onReaction: onReactionB, onPin: onPinB, onMessageEdit: onMessageEditB, onGroupFrame: onGroupFrameB, onGroupsSupport: onGroupsSupportB } }),
    ];
    const waiting: (() => void)[] = [];
    const hold = (end: FrameChannel) => {
      const send = end.send.bind(end);
      end.send = data => {
        if (typeof data === "string" && held.has(data.match(/^{"t":"([^"]+)"/)?.[1] ?? "")) waiting.push(() => send(data));
        else send(data);
      };
    };
    /** Each side's end of the iroh connection, once one was dialled. */
    const iroh: (FrameChannel | undefined)[] = [undefined, undefined];
    const endpoints = links.map(() => ({ transport: "iroh/1" as const, descriptor: IROH_N, onConnection: null, onDescriptor: null,
      close: vi.fn(async () => {}) })) as unknown as (NativeEndpoint & { onConnection: (c: BoundChannel) => void })[];
    const dials = [vi.fn(), vi.fn()];
    endpoints.forEach((endpoint, i) => {
      endpoint.connect = async () => {
        dials[i]();
        if (dialFails) throw new Error("iroh: no route");
        const [mine, theirs] = createChannelPair();
        iroh[i] = mine; iroh[1 - i] = theirs;
        hold(iroh[0]!);
        queueMicrotask(() => endpoints[1 - i].onConnection({ channel: theirs, binding }));
        return { channel: mine, binding };
      };
      links[i].registerEndpoint(endpoint);
    });
    const [ca, cb] = createChannelPair();
    (links[0] as unknown as Internal).attach(ca);
    (links[1] as unknown as Internal).attach(cb);
    const release = () => { held.clear(); for (const send of waiting.splice(0)) send(); };
    return { a: links[0], b: links[1], ca, cb, dials, iroh, onPairingStateA, onPairingStateB, onMessageB, onPeerNickB, onReactionB, onPinB, onMessageEditB, onGroupFrameB, onGroupsSupportB, release };
  }
  const transportOf = (state: ReturnType<typeof vi.fn>) => state.mock.lastCall?.[0]?.transport;

  it("moves an open session onto iroh once the new connection authenticates, and closes the old one", async () => {
    const t = switchable();
    await vi.waitFor(() => { expect(t.a.isDataLinkOpen).toBe(true); expect(t.b.isDataLinkOpen).toBe(true); });
    await t.a.setTransportPreference("iroh/1", false);
    await vi.waitFor(() => { expect(transportOf(t.onPairingStateA)).toBe("iroh/1"); expect(transportOf(t.onPairingStateB)).toBe("iroh/1"); });
    await vi.waitFor(() => expect(t.a.isDataLinkOpen && t.b.isDataLinkOpen).toBe(true));
    // The old channel is closed only once the contact has had time to move too, not while it may still be on it.
    expect((t.ca as FrameChannel & { closed: boolean }).closed).toBe(false);
    await vi.waitFor(() => expect((t.ca as FrameChannel & { closed: boolean }).closed).toBe(true), { timeout: SWITCH_RETIRE_MS + 2_000 });
    expect(t.a.isDataLinkOpen && t.b.isDataLinkOpen).toBe(true);
    expect(t.dials[0].mock.calls.length + t.dials[1].mock.calls.length).toBe(1);
    expect(await t.a.sendMessage("over iroh")).toBeNull();
  }, SWITCH_RETIRE_MS + 10_000);

  it("a change the contact offers on the moved session is read, whatever waited on the old one", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"], shouldAdvanceTime: true });
    try {
      const t = switchable(false, { reactionsSupport: true });
      await vi.waitFor(() => { expect(t.a.isDataLinkOpen).toBe(true); expect(t.b.isDataLinkOpen).toBe(true); });
      for (let i = 0; i < 20; i++) t.ca.send(JSON.stringify({ t: "paired-capabilities", c: i % 2 ? ["calls/1"] : ["calls/1", "services/1", "react/1"] }));
      await t.a.setTransportPreference("iroh/1", false);
      await vi.waitFor(() => { expect(transportOf(t.onPairingStateA)).toBe("iroh/1"); expect(transportOf(t.onPairingStateB)).toBe("iroh/1"); });
      await vi.waitFor(() => expect(t.b.supportsReactions).toBe(true));
      t.iroh[0]!.send(JSON.stringify({ t: "paired-capabilities", c: ["calls/1"] }));
      await vi.advanceTimersByTimeAsync(130_000);
      expect(t.b.supportsReactions).toBe(false);
    } finally { vi.useRealTimers(); }
  });

  it("keeps the WebRTC session when the iroh connection cannot be made and both allow fallback", async () => {
    const t = switchable(true);
    await vi.waitFor(() => { expect(t.a.isDataLinkOpen).toBe(true); expect(t.b.isDataLinkOpen).toBe(true); });
    await t.a.setTransportPreference("iroh/1", true);
    await vi.waitFor(() => expect(t.dials[0].mock.calls.length + t.dials[1].mock.calls.length).toBeGreaterThan(0));
    await vi.waitFor(() => expect(t.a.isDataLinkOpen && t.b.isDataLinkOpen).toBe(true));
    expect(transportOf(t.onPairingStateA)).toBe("webrtc/1");
    expect((t.ca as FrameChannel & { closed: boolean }).closed).toBe(false);
    expect(await t.a.sendMessage("still on webrtc")).toBeNull();
  });

  it("while moving back to WebRTC, takes ICE signaling on the session only when the contact's key signed it", async () => {
    const invitation = createLink();
    const seeds = [createIdentity().seedB64, createIdentity().seedB64];
    const nativeBinding: NativeBinding = { transport: "iroh/1", context: "e".repeat(64), identities: ["a".repeat(64), "b".repeat(64)] };
    const received = [vi.fn(), vi.fn()];
    const links = [invitation.mine, invitation.invite].map((params, i) => {
      const link = makeLink(params, { native: { preferred: "iroh/1", fallback: true }, events: { onMessage: received[i] } });
      (link as unknown as { options: GhostLinkOptions }).options.pairing!.credentials.seedB64 = seeds[i];
      return link;
    });
    const endpoints = links.map(() => ({ transport: "iroh/1" as const, descriptor: IROH_N, onConnection: null, onDescriptor: null,
      connect: vi.fn(), close: vi.fn(async () => {}) })) as unknown as (NativeEndpoint & { onConnection: (c: BoundChannel) => void })[];
    endpoints.forEach((endpoint, i) => links[i].registerEndpoint(endpoint));
    const [ca, cb] = createChannelPair();
    endpoints[0].onConnection({ channel: ca, binding: nativeBinding });
    endpoints[1].onConnection({ channel: cb, binding: nativeBinding });
    await vi.waitFor(() => { expect(links[0].isDataLinkOpen).toBe(true); expect(links[1].isDataLinkOpen).toBe(true); });
    const rtc = links.map(link => vi.spyOn(link.dataLink, "connect").mockReturnValue(new Promise(() => {})));
    const handled = links.map(link => vi.spyOn(link.dataLink, "handleSignal").mockResolvedValue());
    await links[0].setTransportPreference("webrtc/1", true);
    await vi.waitFor(() => expect(rtc[0].mock.calls.length + rtc[1].mock.calls.length).toBe(1));
    const dialer = rtc[0].mock.calls.length ? 0 : 1, other = 1 - dialer;
    // The dialling side receives the answer from the other one.
    const channelTo = dialer === 0 ? cb : ca;
    const signal = JSON.stringify({ t: "a", ts: Date.now(), u: "ufrag", p: "password", f: "a".repeat(64), s: "active", c: [] });
    const from = links[other].myPubKeyZ32, to = links[dialer].myPubKeyZ32;
    const forged = signPairedSignal(signal, createIdentity().seedB64, from, to);
    channelTo.send(JSON.stringify({ t: "paired-rtc", signal: forged }));
    channelTo.send(JSON.stringify({ t: "paired-rtc", signal: 42 }));
    channelTo.send(JSON.stringify({ t: "paired-rtc", signal }));
    const genuine = signPairedSignal(signal, seeds[other], from, to);
    channelTo.send(JSON.stringify({ t: "paired-rtc", signal: genuine }));
    const barrier = newId();
    channelTo.send(JSON.stringify({ t: "paired-message", id: barrier, ts: 1, m: "barrier" }));
    await vi.waitFor(() => expect(received[dialer]).toHaveBeenCalledWith(expect.objectContaining({ id: barrier })));
    expect(handled[dialer]).toHaveBeenCalledOnce();
    expect(handled[dialer].mock.calls[0][0]).toContain('"u":"ufrag"');
  });

  it("waits for a transport this side limits itself to when it does not connect, and blocks the old transport", async () => {
    const t = switchable(true);
    await vi.waitFor(() => { expect(t.a.isDataLinkOpen).toBe(true); expect(t.b.isDataLinkOpen).toBe(true); });
    await t.a.setTransportPreference("iroh/1", false);
    // Not a failure (WISP 100): both wait for Iroh, and the side that dialled knows why.
    await vi.waitFor(() => expect([t.a.transportWait, t.b.transportWait].some(w => w?.reason === "unreachable" && /iroh: no route/.test(w.error ?? ""))).toBe(true));
    expect(t.a.transportWait).toMatchObject({ transport: "iroh/1", by: "you", failures: 1 });
    expect(t.b.transportWait).toMatchObject({ transport: "iroh/1", by: "contact", failures: 1 });
    for (const state of [t.onPairingStateA, t.onPairingStateB].map(s => s.mock.lastCall?.[0])) {
      expect(state).toMatchObject({ status: "negotiating" });
      expect(state.transitionError).toBeUndefined();
    }
    expect(t.a.isDataLinkOpen).toBe(false);
    // No DHT floor in this harness: nothing carries the text meanwhile.
    expect(await t.a.sendMessage("blocked")).toMatch(/connect before sending/);
  });

  it("a name the contact says on the new session after a move still counts when the old session left one waiting", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"], shouldAdvanceTime: true });
    const t = switchable();
    await vi.waitFor(() => { expect(t.a.isDataLinkOpen).toBe(true); expect(t.b.isDataLinkOpen).toBe(true); });
    // A flood on the WebRTC session: past the window, the newest waits there.
    for (let i = 0; i < 20; i++) t.ca.send(JSON.stringify({ t: "paired-nick", n: `old ${i}` }));
    const barrier = newId();
    t.ca.send(JSON.stringify({ t: "paired-message", id: barrier, ts: 1, m: "barrier" }));
    await vi.waitFor(() => expect(t.onMessageB).toHaveBeenCalledWith(expect.objectContaining({ id: barrier })));
    expect(t.onPeerNickB).not.toHaveBeenCalledWith("old 19");
    await t.a.setTransportPreference("iroh/1", false);
    await vi.waitFor(() => { expect(transportOf(t.onPairingStateA)).toBe("iroh/1"); expect(transportOf(t.onPairingStateB)).toBe("iroh/1"); }, { timeout: 10_000 });
    await vi.waitFor(() => expect(t.a.isDataLinkOpen && t.b.isDataLinkOpen).toBe(true));
    // The newest name, said on the new session only.
    t.iroh[0]!.send(JSON.stringify({ t: "paired-nick", n: "Alice newest" }));
    await vi.advanceTimersByTimeAsync(130_000);
    expect(t.onPeerNickB).toHaveBeenLastCalledWith("Alice newest");
    expect(t.b.presence.nick).toBe("Alice newest");
  }, 60_000);

  it("a reaction, a pin and an edit the contact sent on the old session are read while it retires, before the contact says its features on the new one", async () => {
    const t = switchable(false, { reactionsSupport: true, pinSupport: true, editSupport: true }, new Set([SESSION_CAPABILITIES_FRAME]));
    await vi.waitFor(() => { expect(t.b.supportsReactions && t.b.supportsPins && t.b.supportsEdits).toBe(true); });
    await t.a.setTransportPreference("iroh/1", false);
    await vi.waitFor(() => { expect(transportOf(t.onPairingStateA)).toBe("iroh/1"); expect(transportOf(t.onPairingStateB)).toBe("iroh/1"); });
    // B moved and forgot what A offers; A's word on iroh has not come yet. A's last frames on WebRTC come now.
    expect(t.b.supportsReactions).toBe(false);
    const id = newId();
    t.ca.send(reactionFrame({ id, e: "❤️", n: 1 }));
    t.ca.send(pinFrame({ id, n: Date.now() }));
    t.ca.send(editFrame({ id, e: 1, ts: Date.now(), m: "fixed" }));
    const barrier = newId();
    t.ca.send(JSON.stringify({ t: "paired-message", id: barrier, ts: 1, m: "barrier" }));
    await vi.waitFor(() => expect(t.onMessageB).toHaveBeenCalledWith(expect.objectContaining({ id: barrier })));
    t.release();
    await vi.waitFor(() => expect(t.b.supportsReactions).toBe(true));
    expect([t.onReactionB, t.onPinB, t.onMessageEditB].map(f => f.mock.calls.length)).toEqual([1, 1, 1]);
  });

  it("a group's frames the member sent on the old session are read while it retires, and nothing else of the group's upkeep", async () => {
    const t = switchable(false, { groupsSupport: true });
    await vi.waitFor(() => expect(t.b.groupsSupport).toBe(true));
    const g = "g".repeat(22);
    t.ca.send(JSON.stringify({ t: "group-msg", g, n: 0 }));
    await vi.waitFor(() => expect(t.onGroupFrameB).toHaveBeenCalledTimes(1));
    await t.a.setTransportPreference("iroh/1", false);
    await vi.waitFor(() => { expect(transportOf(t.onPairingStateA)).toBe("iroh/1"); expect(transportOf(t.onPairingStateB)).toBe("iroh/1"); });
    // B moved; A's last frames on WebRTC come now: a message, a reaction, an edit, a pin, its sync and its typing.
    const kinds = ["group-msg", "group-react", "group-edit", "group-pin", "group-sync", "group-typing"];
    kinds.forEach((kind, n) => t.ca.send(JSON.stringify({ t: kind, g, n: n + 1 })));
    // Not a group's frame: what the contact says of its groups is the session's, and the old one's word is not read.
    t.ca.send(JSON.stringify({ t: "paired-groups", v: [2] }));
    const barrier = newId();
    t.ca.send(JSON.stringify({ t: "paired-message", id: barrier, ts: 1, m: "barrier" }));
    await vi.waitFor(() => expect(t.onMessageB).toHaveBeenCalledWith(expect.objectContaining({ id: barrier })));
    expect(t.onGroupFrameB.mock.calls.slice(1).map(([frame]) => frame)).toEqual(kinds.map((kind, n) => ({ t: kind, g, n: n + 1 })));
    expect(t.b.groupsSupport).toBe(true);
    expect(t.onGroupsSupportB).not.toHaveBeenCalledWith(false);
  });

  it("a group frame on the old session is still dropped when the contact never said groups", async () => {
    const t = switchable(false, {}, new Set(), { groupsSupport: true });
    await vi.waitFor(() => expect(t.a.isDataLinkOpen && t.b.isDataLinkOpen).toBe(true));
    expect(t.b.groupsSupport).toBe(false);
    await t.a.setTransportPreference("iroh/1", false);
    await vi.waitFor(() => { expect(transportOf(t.onPairingStateA)).toBe("iroh/1"); expect(transportOf(t.onPairingStateB)).toBe("iroh/1"); });
    t.ca.send(JSON.stringify({ t: "group-msg", g: "g".repeat(22), n: 1 }));
    const barrier = newId();
    t.ca.send(JSON.stringify({ t: "paired-message", id: barrier, ts: 1, m: "barrier" }));
    await vi.waitFor(() => expect(t.onMessageB).toHaveBeenCalledWith(expect.objectContaining({ id: barrier })));
    expect(t.onGroupFrameB).not.toHaveBeenCalled();
  });
});

describe("dialling on its own", () => {
  const online = { online: true, lastPacketAt: 1, services: [] };

  it("only the side with the lower key dials when the contact is seen, and failed attempts wait longer each time, up to a cap", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(1_000_000);
    const invitation = createLink();
    const links = [makeLink(invitation.mine, { autoConnect: true }), makeLink(invitation.invite, { autoConnect: true })];
    const dials = links.map(link => {
      vi.spyOn(link.session, "peerPresence", "get").mockReturnValue(online);
      vi.spyOn(link.session, "pollNow").mockImplementation(() => {});
      vi.spyOn(link.session, "refreshAdvertisement").mockResolvedValue();
      return vi.spyOn(link.dataLink, "connect").mockResolvedValue();
    });
    for (const link of links) link.wake();
    await vi.waitFor(() => expect(dials[0].mock.calls.length + dials[1].mock.calls.length).toBe(1));
    const lower = links[0].myPubKeyZ32 < links[1].myPubKeyZ32 ? 0 : 1;
    expect(dials[lower]).toHaveBeenCalledOnce();
    const again = () => (links[lower] as unknown as { maybeAutoConnect(p: typeof online): void }).maybeAutoConnect(online);
    const count = async () => { await Promise.resolve(); return dials[lower].mock.calls.length; };
    // Waits after each attempt that did not open a session: 40 s, 80 s, 160 s, then at most 3 minutes.
    let at = 1_000_000, expected = 1;
    for (const wait of [40_000, 80_000, 160_000, 180_000, 180_000]) {
      vi.setSystemTime(at + wait - 1);
      again();
      expect(await count(), `still waiting ${wait} ms`).toBe(expected);
      at += wait;
      vi.setSystemTime(at);
      again();
      expect(await count()).toBe(++expected);
    }
    // Someone opening the chat starts the wait over.
    links[lower].wake();
    expect(await count()).toBe(expected + 1);
  });

  it("a link without auto-connect never dials on its own", async () => {
    const link = makeLink(createLink().mine, {});
    vi.spyOn(link.session, "peerPresence", "get").mockReturnValue(online);
    vi.spyOn(link.session, "pollNow").mockImplementation(() => {});
    vi.spyOn(link.session, "refreshAdvertisement").mockResolvedValue();
    const dial = vi.spyOn(link.dataLink, "connect").mockResolvedValue();
    link.wake();
    await Promise.resolve();
    expect(dial).not.toHaveBeenCalled();
  });
});

describe("DHT-only delivery", () => {
  function dhtLink(peerKey?: string) {
    const credentials = { seedB64: createIdentity().seedB64, peerKey };
    const verifyPeer = vi.fn(async () => {});
    const onPairingState = vi.fn();
    const link = new GhostLink({ params: { ...createLink().mine, profile: "paired-chat/1" },
      pairing: { credentials, pinPeer: vi.fn(async () => {}), verifyPeer },
      dht: { state: { sequence: 0, peerSequence: 0 }, save: vi.fn(async () => {}) },
      transport: { publish: vi.fn(async () => {}), resolve: async () => null, describe: () => ({ protocol: "test", relays: [] }) },
      createPeerConnection: () => { throw new Error("no dial in this test"); }, localFetch: vi.fn(), getServices: () => [], getHostedHttpService: () => undefined,
      events: { onPairingState } });
    live.push(link);
    return { link, credentials, verifyPeer, onPairingState };
  }

  it("the online wake clears a DHT read error from while the device was offline, and reads the mailbox again", async () => {
    vi.useFakeTimers();
    let down = true;
    const resolve = vi.fn(async () => { if (down) throw new Error("No Pkarr relay reachable"); return null; });
    const link = new GhostLink({ params: { ...createLink().mine, profile: "paired-chat/1" },
      pairing: { credentials: { seedB64: createIdentity().seedB64, peerKey: createIdentity().pubKeyZ32 }, pinPeer: vi.fn(async () => {}) },
      dht: { state: { sequence: 0, peerSequence: 0 }, save: vi.fn(async () => {}), pollMs: 5 * 60_000 },
      transport: { publish: vi.fn(async () => {}), resolve, describe: () => ({ protocol: "test", relays: [] }) },
      createPeerConnection: () => { throw new Error("no dial in this test"); }, localFetch: vi.fn(), getServices: () => [], getHostedHttpService: () => undefined });
    live.push(link);
    vi.spyOn(link.session, "start").mockImplementation(() => {});
    link.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(link.dhtDelivery?.error).toMatch(/Could not read DHT delivery: No Pkarr relay reachable/);
    down = false;
    const reads = resolve.mock.calls.length;
    link.wake({ network: true });
    expect(link.dhtDelivery?.error).toBeUndefined();
    await vi.advanceTimersByTimeAsync(0);
    expect(resolve.mock.calls.length).toBeGreaterThan(reads);
    expect(link.dhtDelivery?.error).toBeUndefined();
  });

  it("switching to DHT-only closes live delivery and validates text for the DHT, and switching back restarts discovery", async () => {
    const { link, onPairingState } = dhtLink();
    const stop = vi.spyOn(link.session, "stop"), start = vi.spyOn(link.session, "start").mockImplementation(() => {});
    expect(link.textDelivery).toBe("unavailable");
    expect(link.validateText("hi", 1, newId())).toBe("No authenticated text delivery method is available.");
    await link.setDeliveryMode("dht");
    expect(stop).toHaveBeenCalledWith(false);
    expect(link.textDelivery).toBe("dht");
    expect(link.dhtDelivery).toBeDefined();
    expect(onPairingState).toHaveBeenLastCalledWith(expect.objectContaining({ status: "connecting" }));
    expect(link.validateText("hi", 1, "bad id")).toBe("Invalid message.");
    expect(link.validateText("x".repeat(64 * 1024), 1, newId())).toMatch(/DHT text is limited/);
    await expect(link.connect()).rejects.toThrow(/DHT-only delivery does not open a live connection/);
    await link.setDeliveryMode("stream");
    expect(start).toHaveBeenCalled();
    expect(link.textDelivery).toBe("unavailable");
  });

  it("switching to DHT-only stops the link session and closes the native endpoints before it waits on the mailbox", async () => {
    const { link } = dhtLink();
    const close = vi.fn(async () => {});
    link.registerEndpoint({ transport: "hyperdht/1", descriptor: {}, onConnection: null, onDescriptor: null, connect: vi.fn(), close } as unknown as NativeEndpoint);
    const stop = vi.spyOn(link.session, "stop");
    // A relay that takes its time: the mailbox's pending work, and with it `setMode`, has not finished.
    let settle!: () => void;
    const inner = link as unknown as { dht: { setMode(mode: string): Promise<void> } };
    vi.spyOn(inner.dht, "setMode").mockImplementation(() => new Promise<void>(resolve => { settle = resolve; }));
    const switched = link.setDeliveryMode("dht");
    await vi.waitFor(() => expect(close).toHaveBeenCalledOnce());
    expect(stop).toHaveBeenCalledWith(false);
    settle();
    await switched;
  });

  it("an edit the DHT packet cannot carry with its element says so at once, though its text alone fits as a text", async () => {
    const { link } = dhtLink();
    const edit = (m: string) => ({ id: newId(), e: 1, ts: Date.now(), m });
    // Off the floor nothing is asked: an edit goes on the live session.
    expect(link.dhtEditTooBig(edit("x".repeat(256)))).toBeNull();
    await link.setDeliveryMode("dht");
    // The longest ASCII text the packet carries now, measured as the floor does: the same bytes as an edit go with its
    // element (the message's id and the edit's number), and no longer fit. It waited for good, said nowhere.
    let bound = 256;
    while (link.validateText("x".repeat(bound), Date.now(), newId())) bound--;
    expect(bound).toBeGreaterThan(200);
    for (const text of ["x".repeat(bound), "é".repeat(Math.floor(bound / 2)), "x".repeat(257)]) {
      expect(link.dhtEditTooBig(edit(text)), `${utf8Encode(text).length} bytes`).toBe("Text and authentication exceed the DHT packet budget. Shorten the message.");
    }
    // A short one fits.
    expect(link.dhtEditTooBig(edit("a short edit"))).toBeNull();
  });

  it("confirming a DHT contact needs the current comparison code", async () => {
    const { link, credentials, verifyPeer, onPairingState } = dhtLink(createIdentity().pubKeyZ32);
    await link.setDeliveryMode("dht");
    const code = onPairingState.mock.lastCall?.[0].code as string;
    expect(code).toMatch(/^[0-9a-f]{4}( [0-9a-f]{4}){5}$/);
    expect(onPairingState).toHaveBeenLastCalledWith(expect.objectContaining({ status: "ready", verified: false }));
    await expect(link.confirmPair("0000 0000 0000 0000 0000 0000")).rejects.toThrow("Compare the current code again.");
    expect(verifyPeer).not.toHaveBeenCalled();
    await link.confirmPair(code);
    expect(onPairingState).toHaveBeenLastCalledWith(expect.objectContaining({ verified: true }));
    expect(verifyPeer).toHaveBeenCalledWith(credentials.peerKey);
    expect((credentials as { verifiedPeerKey?: string }).verifiedPeerKey).toBe(credentials.peerKey);
  });

  it("a fresh link packet from a DHT-only contact is it leaving DHT-only: its mailbox is read at once and at the DHT pace for a while, once per packet", async () => {
    const { link } = dhtLink(createIdentity().pubKeyZ32);
    const inner = link as unknown as { dht: { expect(ms?: number): void; state: { peerMode?: string } }; peerMayHaveLeftDht(p: object): void };
    const read = vi.spyOn(inner.dht, "expect").mockImplementation(() => {});
    const packet = (age: number) => ({ online: true, lastPacketAt: Date.now() - age, services: [] });
    inner.peerMayHaveLeftDht(packet(0));
    expect(read, "the contact is not known to be DHT-only").not.toHaveBeenCalled();
    inner.dht.state.peerMode = "dht";
    inner.peerMayHaveLeftDht(packet(5 * 60_000));
    expect(read, "an old packet, from before it went DHT-only").not.toHaveBeenCalled();
    inner.peerMayHaveLeftDht({ ...packet(0), online: false, services: null });
    expect(read, "a packet that advertises nothing (a DHT-only app publishes one when it wakes)").not.toHaveBeenCalled();
    const fresh = packet(1_000);
    inner.peerMayHaveLeftDht(fresh);
    inner.peerMayHaveLeftDht(fresh);
    expect(read).toHaveBeenCalledOnce();
    await link.setDeliveryMode("dht");
    inner.peerMayHaveLeftDht(packet(0));
    expect(read, "this side is DHT-only itself").toHaveBeenCalledOnce();
  });
});
