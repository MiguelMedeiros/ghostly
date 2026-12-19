import "fake-indexeddb/auto";
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { HOLD_LIMITS, LIMITS, createIdentity, createLink, cutToUtf8Bytes, dhtFileId, sanitizeNick, type FileSink, type GhostLinkOptions } from "@ghostly/core";
import { GROUP_ANCHOR_ANSWER_MS, GROUP_IROH_WEB_SLOTS, GROUP_NATIVE_SLOTS, GhostlyNode, NATIVE_HOLD_MS, RESUME_SPENT_MS, type NodeOptions } from "../src/engine/node";
import { db } from "../src/engine/db";
import { setJoinTraceSink } from "../src/engine/joinTrace";
import { EditQueue } from "../src/engine/edits";
import { mayReach } from "../src/engine/serviceAccess";
import { STORES, fileStore, transact } from "../src/shared/idb";
import { endedFileTransfer, storedBlob } from "../src/shared/storedFiles";
import type { EngineState, GroupEdgeView, StoredLink } from "../src/shared/types";
// covers: core.peer-keys, chat.paired.send, chat.paired.receipts, chat.paired.nickname-sync, files.paired.send, files.size-limit, files.persistence, delivery.hold.text, delivery.hold.picture, groups.protocol.link-frames, chat.waiting, chat.caps-record

/**
 * GhostLink is replaced by a recorder: the engine builds it with its callbacks, and a test plays the peer by
 * calling them. No networking, no WebRTC.
 */
type Recorded = {
  options: Omit<GhostLinkOptions, "events" | "pairing" | "params"> & { params: StoredLink; events: Required<NonNullable<GhostLinkOptions["events"]>>; pairing: NonNullable<GhostLinkOptions["pairing"]> };
  isDataLinkOpen: boolean; supportsFiles: boolean; sent: Uint8Array[];
  stop: ReturnType<typeof vi.fn>; connect: ReturnType<typeof vi.fn>; sendFile: ReturnType<typeof vi.fn>; sendMessage: ReturnType<typeof vi.fn>; validateText: ReturnType<typeof vi.fn>;
};
const links = vi.hoisted(() => [] as Recorded[]);
vi.mock("@ghostly/core", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@ghostly/core")>();
  class RecordedLink {
    availableTransports = ["webrtc/1"];
    isDataLinkOpen = true;
    supportsFiles = true;
    canSendText = true;
    textRoom = true;
    textDelivery = "stream";
    groupsSupport = false;
    supportsGroupVersion = vi.fn(() => false);
    identitySupport = false;
    peerProofAdapters: string[] = [];
    session = { setActive: vi.fn(), pollNow: vi.fn(), setFastPoll: vi.fn() };
    setChatActive = (active: boolean) => this.session.setActive(active);
    learnPeerTransports = vi.fn();
    learnPeerChoice = vi.fn();
    registerEndpoint = vi.fn((endpoint: { transport: string }) => { this.availableTransports = [...this.availableTransports, endpoint.transport]; });
    canReleaseEndpoint = vi.fn(() => true);
    releaseEndpoint = vi.fn(async (transport: string) => { this.availableTransports = this.availableTransports.filter((t) => t !== transport); });
    /** As the real one: live over the transport, and unused for `idleMs` (`lastActivityAt`); a call holds it (`callOn`). */
    lastActivityAt = Date.now();
    callOn = false;
    canYieldEndpoint = vi.fn((transport: string, idleMs: number) => this.isDataLinkOpen && this.availableTransports.includes(transport)
      && !this.callOn && Date.now() - this.lastActivityAt >= idleMs);
    yieldEndpoint = vi.fn(async (transport: string, idleMs: number) => {
      if (!this.canYieldEndpoint(transport, idleMs)) return false;
      this.isDataLinkOpen = false;
      this.availableTransports = this.availableTransports.filter((t) => t !== transport);
      return true;
    });
    nativeDescriptors = {};
    relayedTransports: string[] = [];
    start = vi.fn();
    stop = vi.fn(async () => {});
    wake = vi.fn();
    expectPeer = vi.fn();
    depart = vi.fn();
    endCall = vi.fn(() => false);
    connect = vi.fn(async () => {});
    disconnect = vi.fn();
    sendFile = vi.fn(async (_wire: unknown, source: AsyncIterable<Uint8Array>) => { for await (const chunk of source) this.sent.push(chunk); });
    sent: Uint8Array[] = [];
    sendMessage = vi.fn(async () => null);
    validateText = vi.fn(() => null);
    setCallSignal = vi.fn(async () => {});
    setTyping = vi.fn();
    refreshServices = vi.fn(async () => {});
    confirmPair = vi.fn(async () => {});
    peerAllowsPayment = vi.fn((m: string) => m === "cashu");
    // Its choice, wallets aside: Lightning too, which it has no wallet of (peerAllowsPayment leaves it out).
    peerChoosesPayment = vi.fn((m: string) => m === "cashu" || m === "lightning");
    allowsPayment = vi.fn(() => true);
    /** Nothing of mine waits on the DHT floor here. */
    dhtHolds = vi.fn(() => false);
    withdrawDht = vi.fn(async () => {});
    constructor(readonly options: GhostLinkOptions) { links.push(this as never); }
  }
  return { ...actual, GhostLink: RecordedLink };
});

/** Iroh's browser build (`NodeOptions.irohWeb`) is replaced by a recorder too: no wasm, no relay. */
const irohWeb = vi.hoisted(() => ({ start: vi.fn() }));
vi.mock("../src/platform/irohWeb", async (importOriginal) => ({ ...await importOriginal<typeof import("../src/platform/irohWeb")>(), createIrohWebEndpoint: irohWeb.start }));

const fixture = { publish: async () => {}, resolve: async () => null, describe: () => ({ protocol: "fixture", relays: [] }) };
const nodes: GhostlyNode[] = [];
function engine(options: Partial<NodeOptions> = {}) {
  const events = { onState: vi.fn(), onMessages: vi.fn(), onCallSignal: vi.fn(), onAttention: vi.fn() };
  const node = new GhostlyNode(events, { automaticWallets: false, transport: fixture, ...options });
  nodes.push(node);
  return { node, events };
}
function row(stored: Partial<StoredLink> = {}): StoredLink {
  return { id: `chat-${crypto.randomUUID().slice(0, 8)}`, profile: "paired-chat/1", createdAt: 1, seedB64: createIdentity().seedB64,
    encKeyB64: createIdentity().seedB64, peerPubKeyZ32: createIdentity().pubKeyZ32, participationSeed: createIdentity().seedB64, ...stored };
}
/** An engine started with these chats saved, each running on a recorded link. */
async function started(...rows: StoredLink[]) {
  return startedWith({}, ...rows);
}
async function startedWith(options: Partial<NodeOptions>, ...rows: StoredLink[]) {
  for (const r of rows) await db.putLink(r);
  const setup = engine(options);
  await setup.node.start();
  const linkOf = (id: string) => links.find((l) => l.options.params.id === id)!;
  return { ...setup, linkOf };
}
/**
 * A group's link toward a member, opened by hand. The group's session never asked for it, so its next tick (the engine
 * runs one a second) closes it as a link nobody wants: on a busy host that landed in the middle of a test, and a link
 * closed while its row was being written was never made at all. The session's tick is held from here on.
 */
async function openEdge(node: GhostlyNode, state: unknown, member: string): Promise<string> {
  vi.spyOn(node["groups"], "tick").mockResolvedValue();
  return node["openEdge"](state as never, member);
}
const saved = async (id: string) => (await db.getLinks()).find((l) => l.id === id);
const bytes = (text: string) => new TextEncoder().encode(text);

beforeEach(async () => {
  links.length = 0;
  await db.putSettings({ online: true, nick: "", relays: [], iceServers: [], mints: [], mintsInitialized: true });
  await transact([STORES.links, STORES.messages, STORES.files, STORES.payments], (s) => { for (const n of [STORES.links, STORES.messages, STORES.files, STORES.payments]) s[n].clear(); });
});
afterEach(async () => { for (const node of nodes.splice(0)) await node.shutdown(); vi.restoreAllMocks(); });

describe("a chat as the contact drives it", () => {
  it("the first message from the contact retires the invite, and is stored under the contact's id", async () => {
    const chat = row({ inviteCode: "invite" });
    const { node, events, linkOf } = await started(chat);
    await linkOf(chat.id).options.events.onMessage({ id: "w1", text: "hello", timestamp: Date.now() + 1_000, via: "datalink", nick: "Bob" });
    expect(await db.getMessages(chat.id)).toMatchObject([{ id: "peer_w1", text: "hello", sender: "peer" }]);
    expect(node.getState().links[0].inviteCode).toBeUndefined();
    await vi.waitFor(async () => expect((await saved(chat.id))?.inviteCode).toBeUndefined());
    // It names its chat, so a page can mute that one chat's notifications (apps/ui/src/lib/chatMute.ts).
    expect(events.onAttention).toHaveBeenCalledWith(expect.objectContaining({ type: "message", linkId: chat.id }));
  });

  it("remembers the contact's nick and picture, and writes only what changed", async () => {
    const chat = row();
    const { node, linkOf } = await started(chat);
    const patch = vi.spyOn(db, "patchLink");
    const { events } = linkOf(chat.id).options;
    events.onPeerNick("Bob");
    events.onPeerNick("Bob");
    events.onPresence({ online: true, lastPacketAt: 10, services: null, nick: "Bob" });
    events.onPeerAvatar("data:image/jpeg;base64,AAAA");
    events.onPeerAvatar("data:image/jpeg;base64,AAAA");
    events.onPeerAvatar(null);
    expect(patch.mock.calls.map(([, p]) => p)).toEqual([{ peerNick: "Bob" }, { peerAvatar: "data:image/jpeg;base64,AAAA" }, { peerAvatar: undefined }]);
    expect(node.getState().links[0]).toMatchObject({ peerNick: "Bob", peerOnline: true, peerLastSeenAt: 10, peerAvatar: undefined });
  });

  it("a paired contact's removed name is kept as none, and only the session says it", async () => {
    const chat = row({ peerNick: "Bob" });
    const { node, linkOf } = await started(chat);
    const { events } = linkOf(chat.id).options;
    events.onPeerNick(null);
    expect(node.getState().links[0].peerNick).toBe("");
    await vi.waitFor(async () => expect((await saved(chat.id))?.peerNick).toBe(""));
    // What the record says (possibly older than the session) does not bring it back.
    events.onPresence({ online: false, lastPacketAt: 11, services: null, nick: "Bob" });
    expect(node.getState().links[0].peerNick).toBe("");
    events.onPeerNick("Robert");
    expect(node.getState().links[0].peerNick).toBe("Robert");
  });

  it("a legacy contact's name comes from its record", async () => {
    const chat = row({ profile: undefined, participationSeed: undefined });
    const { node, linkOf } = await started(chat);
    linkOf(chat.id).options.events.onPresence({ online: true, lastPacketAt: 9, services: null, nick: "Old timer" });
    expect(node.getState().links[0].peerNick).toBe("Old timer");
  });

  it("a read that finds the contact as before, and a round trip about the same as the one shown, post no state", async () => {
    const chat = row();
    const { node, linkOf } = await started(chat);
    const { events } = linkOf(chat.id).options;
    const emits = vi.spyOn(node as never as { scheduleState(): void }, "scheduleState");
    const read = (lastPacketAt: number) => events.onPresence({ online: true, lastPacketAt, seenAt: 5, nick: "Bob", services: [{ id: "web", type: "http" }] });
    read(10);
    expect(emits).toHaveBeenCalledTimes(1);
    // Every read parses the packet again: equal services in a new array are the same.
    read(10); read(10);
    expect(emits).toHaveBeenCalledTimes(1);
    read(11);
    expect(emits).toHaveBeenCalledTimes(2);
    expect(node.getState().links[0]).toMatchObject({ peerOnline: true, peerLastSeenAt: 5, peerServices: [{ id: "web", type: "http" }] });

    // The round trip a state carries is the link's (`rttMs`): a pong within 10 ms of it shows nothing new.
    emits.mockClear();
    (linkOf(chat.id) as never as { rttMs: number }).rttMs = 40;
    events.onRtt(40);
    expect(emits).toHaveBeenCalledTimes(1);
    expect(node.getState().links[0].transportRttMs).toBe(40);
    events.onRtt(43); events.onRtt(37);
    expect(emits).toHaveBeenCalledTimes(1);
    events.onRtt(55);
    expect(emits).toHaveBeenCalledTimes(2);
  });

  it("an attempt to go live that ended names its chat, and builds no other chat's view", async () => {
    const a = row(), b = row();
    const { node, linkOf } = await started(a, b);
    const unnamed = vi.spyOn(node as never as { emitState(): void }, "emitState");
    const named = vi.spyOn(node as never as { chatChanged(linkId: string): void }, "chatChanged");
    // A contact that looks online but is not reached: each dial that ends says so, every 20 s to 3 min.
    const attempt = { at: Date.now(), side: "dialled" as const, failed: [{ transport: "iroh/1" as const, error: "unreachable" }], retryAt: Date.now() + 20_000 };
    (linkOf(b.id) as never as { liveAttempt: unknown }).liveAttempt = attempt;
    linkOf(b.id).options.events.onLiveAttempt!(attempt);
    expect(unnamed).not.toHaveBeenCalled();
    expect(named.mock.calls).toEqual([[b.id]]);
    expect(node.getState().links.find((link) => link.id === b.id)!.liveAttempt).toEqual(attempt);
  });

  it("a wait for the chosen transport that changed names its chat, and builds no other chat's view", async () => {
    const a = row(), b = row();
    const { node, linkOf } = await started(a, b);
    const unnamed = vi.spyOn(node as never as { emitState(): void }, "emitState");
    const named = vi.spyOn(node as never as { chatChanged(linkId: string): void }, "chatChanged");
    // Iroh chosen with no fallback, the contact not reached on it: each attempt that fails says so, at every dial.
    const wait = { transport: "iroh/1" as const, reason: "unreachable" as const, failures: 3, retryAt: Date.now() + 20_000 };
    (linkOf(b.id) as never as { transportWait: unknown }).transportWait = wait;
    linkOf(b.id).options.events.onTransportWait!(wait);
    expect(unnamed).not.toHaveBeenCalled();
    expect(new Set(named.mock.calls.map(([id]) => id))).toEqual(new Set([b.id]));
    expect(node.getState().links.find((link) => link.id === b.id)!.transportWait).toEqual(wait);
  });

  it("a waiting invite's pairing progress and a failed read of the contact name their chat, and build no other chat's view", async () => {
    const a = row(), b = row({ inviteCode: "invite" });
    const { node, linkOf } = await started(a, b);
    const unnamed = vi.spyOn(node as never as { emitState(): void }, "emitState");
    const named = vi.spyOn(node as never as { chatChanged(linkId: string): void }, "chatChanged");
    // The relays out of reach: an invite's publish fails again every 4 s, and each failure is its progress.
    const progress = { role: "inviter" as const, stage: "failed" as const, since: 1, startedAt: 1, attempt: 1, reason: "publish" as const, retryable: true };
    linkOf(b.id).options.events.onPairingProgress!(progress);
    linkOf(b.id).options.events.onDiscoveryError!("Could not read discovery: offline");
    expect(unnamed).not.toHaveBeenCalled();
    expect(named.mock.calls).toEqual([[b.id], [b.id]]);
    expect(node.getState().links.find((link) => link.id === b.id)).toMatchObject({ pairingProgress: progress, discoveryError: "Could not read discovery: offline" });
  });

  it("an acknowledgement moves a legacy chat's read mark, never a paired one's", async () => {
    const legacy = row({ profile: undefined, participationSeed: undefined }), paired = row();
    const { node, linkOf } = await started(legacy, paired);
    linkOf(legacy.id).options.events.onPeerAck(42);
    linkOf(paired.id).options.events.onPeerAck(42);
    const view = (id: string) => node.getState().links.find((l) => l.id === id)!;
    expect(view(legacy.id).peerAck).toBe(42);
    expect(view(paired.id).peerAck).toBe(0);
  });

  it("the contact's wake target said again on a new session is not written again; the chat is drawn again only when it gains or loses one", async () => {
    const chat = row();
    const { node, linkOf } = await started(chat);
    const writes = vi.spyOn(node["storage"], "patchLink");
    const drawn = vi.spyOn(node as never as { chatChanged(linkId: string): void }, "chatChanged");
    const wakeWrites = () => writes.mock.calls.filter(([id, patch]) => id === chat.id && "peerWake" in patch).length;
    const redraws = () => drawn.mock.calls.filter(([id]) => id === chat.id).length;
    const target = { endpoint: "https://web.push.apple.com/QAB", p256dh: "p", auth: "a", vapid: { publicKey: "vp", privateKey: "vk" }, token: "t".repeat(22) };
    const { onPeerWake } = linkOf(chat.id).options.events;
    onPeerWake(target);
    // The same target with its members in another order (a row read back) is the same.
    onPeerWake({ token: target.token, vapid: { privateKey: "vk", publicKey: "vp" }, auth: "a", p256dh: "p", endpoint: target.endpoint });
    expect([wakeWrites(), redraws()]).toEqual([1, 1]);
    expect(node.getState().links.find((l) => l.id === chat.id)?.peerWakes).toBe(true);
    // Another target is kept, but the chat shows the same: it is not drawn again.
    onPeerWake({ ...target, token: "u".repeat(22) });
    expect([wakeWrites(), redraws()]).toEqual([2, 1]);
    await vi.waitFor(async () => expect((await saved(chat.id))?.peerWake?.token).toBe("u".repeat(22)));
    onPeerWake(null);
    onPeerWake(null);
    expect([wakeWrites(), redraws()]).toEqual([3, 2]);
    expect(node.getState().links.find((l) => l.id === chat.id)?.peerWakes).toBe(false);
  });

  it("a call's fast poll reads a legacy chat's record, never a paired one's: its signals go only over the session", async () => {
    const legacy = row({ profile: undefined, participationSeed: undefined }), paired = row();
    const { node, linkOf } = await started(legacy, paired);
    for (const fast of [true, false]) {
      node.setFastPoll({ linkId: legacy.id, fast });
      node.setFastPoll({ linkId: paired.id, fast });
    }
    const polls = (id: string) => (linkOf(id) as never as { session: { setFastPoll: ReturnType<typeof vi.fn> } }).session.setFastPoll;
    expect(polls(legacy.id).mock.calls).toEqual([[true], [false]]);
    expect(polls(paired.id)).not.toHaveBeenCalled();
  });

  it("an open data link replays pending payments; a closed one sends the waiting messages back to retry", async () => {
    const chat = row();
    const { node, linkOf } = await started(chat);
    const replay = vi.spyOn(node["desk"], "replay").mockResolvedValue();
    const disconnected = vi.spyOn(node["outboxFor"](chat.id), "disconnected");
    const { events } = linkOf(chat.id).options;
    events.onDataLinkState("open");
    expect(replay).toHaveBeenCalledWith(chat.id);
    events.onPairingState({ status: "error", error: "bad code" });
    events.onDataLinkState("idle");
    expect(disconnected).toHaveBeenCalledOnce();
    expect(node.getState().links[0]).toMatchObject({ dataLink: "idle", pairing: { status: "error" } });
    events.onPairingState({ status: "ready" });
    events.onDataLinkState("connecting");
    expect(node.getState().links[0].pairing).toEqual({ status: "connecting" });
  });

  it("texts the contact had no room for go once the link says there is room, not at their backoff check", async () => {
    // Written while the contact was away, their checks were minutes apart: back, the ones past the contact's burst
    // waited that long again, though the contact took more 10 s later.
    const chat = row();
    const { linkOf, node } = await started(chat);
    const flush = vi.spyOn(node["outboxFor"](chat.id), "flush");
    linkOf(chat.id).options.events.onTextRoom();
    expect(flush).toHaveBeenCalledOnce();
  });

  it("a removed chat's link closing as it stops makes none of its outbox or files again", async () => {
    // A bot that paired with new contacts and removed their chats kept both for every chat it ever removed.
    const chat = row();
    const { node, linkOf } = await started(chat);
    const link = linkOf(chat.id);
    node["outboxFor"](chat.id);
    link.options.events.onFilesSession(true);
    // As the real link does: stopping closes its data link and its files session.
    link.stop.mockImplementation(async () => { await null; link.options.events.onDataLinkState("idle"); link.options.events.onFilesSession(false); });
    node.removeLink({ linkId: chat.id });
    expect(link.stop).toHaveBeenCalledOnce();
    await link.stop.mock.results[0]!.value;
    expect(node["outboxes"].has(chat.id)).toBe(false);
    expect(node["fileDesk"]["chats"].has(chat.id)).toBe(false);
  });

  it("a removed chat's contact no longer reaches the services shared with it, nor again once the same invite is joined anew", async () => {
    const chat = row(), other = row(), twin = row({ peerPubKeyZ32: other.peerPubKeyZ32 });
    const { node } = await started(chat, other, twin);
    onTestFinished(async () => { for (const s of await db.getServices()) await db.deleteService(s.id); });
    const { serviceId } = node.addService({ name: "web", target: "http://127.0.0.1:3400" });
    for (const { peerPubKeyZ32 } of [chat, other]) node.setServiceShared({ serviceId, peerPubKeyZ32, shared: true });
    const service = () => node.getState().services.find((s) => s.id === serviceId)!;
    node.removeLink({ linkId: chat.id });
    // Another chat with the same contact still has it: only the chat's own contact is cut off.
    node.removeLink({ linkId: twin.id });
    expect(mayReach(service(), chat.peerPubKeyZ32)).toBe(false);
    expect(service().sharedWith).toEqual([other.peerPubKeyZ32]);
    await vi.waitFor(async () => expect((await db.getServices()).find((s) => s.id === serviceId)?.sharedWith).toEqual([other.peerPubKeyZ32]));
    // The same invite joined again is a chat of the same id and contact key: nothing is shared with it.
    await node.shutdown();
    const again = await started(chat);
    expect(again.node.getState().services.find((s) => s.id === serviceId)?.sharedWith).toEqual([other.peerPubKeyZ32]);
  });

  it("a service still shared with a contact whose chat is gone (deleted by an older release) is no longer shared with it at start", async () => {
    const gone = row(), other = row();
    onTestFinished(async () => { for (const s of await db.getServices()) await db.deleteService(s.id); });
    await db.putService({ id: "web", name: "web", target: "http://127.0.0.1:3400", enabled: true, createdAt: 1,
      sharedWith: [gone.peerPubKeyZ32, other.peerPubKeyZ32] });
    const { node } = await started(other);
    const service = () => node.getState().services.find((s) => s.id === "web")!;
    expect(service().sharedWith).toEqual([other.peerPubKeyZ32]);
    // The same invite joined again (the same contact key) is not served.
    expect(mayReach(service(), gone.peerPubKeyZ32)).toBe(false);
    await vi.waitFor(async () => expect((await db.getServices()).find((s) => s.id === "web")?.sharedWith).toEqual([other.peerPubKeyZ32]));
  });

  it("a ready session remembers which ways of paying the contact chose, wallets aside, for requests held while it is away", async () => {
    const chat = row();
    const { node, linkOf } = await started(chat);
    const remember = vi.spyOn(node["hold"], "rememberPeerMethods");
    linkOf(chat.id).options.events.onPairingState({ status: "ready" });
    expect(remember).toHaveBeenCalledWith(chat.id, ["cashu", "lightning"]);
  });

  it("status, polling, discovery and call signals are passed on", async () => {
    const chat = row();
    const { node, events: nodeEvents, linkOf } = await started(chat);
    const { events } = linkOf(chat.id).options;
    events.onStatus("online");
    events.onPoll({ polling: true, nextInMs: 1_000 });
    events.onDiscoveryError("no relay");
    events.onCallSignal("offer");
    await events.onTransportDiscovery({ "iroh/1": {} }, ["iroh/1"], false);
    expect(node.getState().links[0]).toMatchObject({ status: "online", poll: { polling: true, interval: 1_000 }, discoveryError: "no relay" });
    expect(node.getState().links[0].lastSyncAt).toBeGreaterThan(0);
    expect(nodeEvents.onCallSignal).toHaveBeenCalledWith(chat.id, "offer");
    expect(await saved(chat.id)).toMatchObject({ peerTransports: ["iroh/1"], peerFallback: false });
  });

  it("a chat that never synced and whose reads fail (no network) shows its first sync under way once, not a state at every read", async () => {
    const chat = row();
    const { node, linkOf } = await started(chat);
    const { events } = linkOf(chat.id).options;
    const emit = vi.spyOn(node as unknown as { scheduleState(): void }, "scheduleState");
    events.onPoll({ polling: true, nextInMs: 0 });
    expect(node.getState().links[0].poll.polling, "the first sync under way").toBe(true);
    events.onStatus("error");
    events.onPoll({ polling: false, nextInMs: 2_000 });
    expect(node.getState().links[0].poll.polling).toBe(false);
    const first = emit.mock.calls.length;
    expect(first).toBeGreaterThan(0);
    for (let i = 0; i < 10; i++) {
      events.onPoll({ polling: true, nextInMs: 0 });
      // A read under way after the first one is no first sync under way: the list shows none, whenever it is drawn.
      expect(node.getState().links[0].poll.polling).toBe(false);
      events.onStatus("error");
      events.onPoll({ polling: false, nextInMs: 2_000 });
    }
    expect(emit.mock.calls.length - first, "ten failed reads").toBe(0);
    // The read that works is news: the chat synced.
    events.onPoll({ polling: true, nextInMs: 0 });
    events.onStatus("online");
    expect(emit.mock.calls.length).toBeGreaterThan(first);
    expect(node.getState().links[0].lastSyncAt).toBeGreaterThan(0);
  });

  it("once paired, the chat is pinned to that contact: another key is refused, and a failed save pins nothing", async () => {
    const chat = row();
    const { node, linkOf } = await started(chat);
    const { pairing } = linkOf(chat.id).options;
    const first = createIdentity().pubKeyZ32;
    const pin = vi.spyOn(db, "pinPeer").mockRejectedValueOnce(new Error("disk full"));
    await expect(pairing.pinPeer(first, true)).rejects.toThrow("disk full");
    expect(node["links"].get(chat.id)!.stored.pairedPeerKey).toBeUndefined();
    pin.mockRestore();
    await pairing.pinPeer(first, true);
    await expect(pairing.pinPeer(createIdentity().pubKeyZ32, true)).rejects.toThrow("Already paired");
    await pairing.verifyPeer!(first);
    expect(await saved(chat.id)).toMatchObject({ pairedPeerKey: first, requireSignedSignals: true, peerTrust: { verifiedKey: first } });
    expect(node.getState().links[0]).toMatchObject({ peerVerified: true, peerParticipationKey: first });
  });
});

describe("an app restarting (WISP 100, Back after a restart)", () => {
  /** A native endpoint that never connects: what these tests read is how each link was made. */
  const idle = (transport: "iroh/1" | "hyperdht/1") => vi.fn(async () => ({ transport, descriptor: { id: "ab".repeat(32), relay: "https://relay.test./", addresses: [] },
    connect: vi.fn(), close: vi.fn(async () => {}), onConnection: null, onDescriptor: null }));
  /** An app that runs every transport: WebRTC, Iroh and HyperDHT. */
  const everything = () => {
    vi.stubGlobal("RTCPeerConnection", class {});
    onTestFinished(() => { vi.unstubAllGlobals(); });
    return { nativeTransports: { "iroh/1": idle("iroh/1"), "hyperdht/1": idle("hyperdht/1") } } as unknown as Partial<NodeOptions>;
  };

  it("a chat live when the app last ran resumes on that transport; one that ended off live, DHT only or unpaired does not", async () => {
    const paired = { pairedPeerKey: createIdentity().pubKeyZ32 };
    const live = row({ ...paired, transportHistory: [{ at: 1, kind: "live", transport: "iroh/1" }] });
    const switched = row({ ...paired, transportHistory: [{ at: 1, kind: "live", transport: "webrtc/1" }, { at: 2, kind: "switched", from: "webrtc/1", transport: "hyperdht/1" }] });
    const dropped = row({ ...paired, transportHistory: [{ at: 1, kind: "live", transport: "iroh/1" }, { at: 2, kind: "down", from: "iroh/1" }] });
    const dhtOnly = row({ ...paired, deliveryMode: "dht", transportHistory: [{ at: 1, kind: "live", transport: "iroh/1" }] });
    const unpaired = row({ transportHistory: [{ at: 1, kind: "live", transport: "iroh/1" }] });
    const { linkOf } = await startedWith(everything(), live, switched, dropped, dhtOnly, unpaired);
    expect([live, switched, dropped, dhtOnly, unpaired].map(chat => linkOf(chat.id).options.resume))
      .toEqual(["iroh/1", "hyperdht/1", undefined, undefined, undefined]);
  });

  it("a chat not live again within the contact's liveness bound is not resumed at the next start; one live again is", async () => {
    // #966 follow-up: a chat that never came back after its last live stretch said "live at last run" at every start,
    // and knocked every time (all ten chats of the repro).
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"], shouldAdvanceTime: true });
    onTestFinished(() => { vi.useRealTimers(); });
    const paired = () => ({ pairedPeerKey: createIdentity().pubKeyZ32 });
    const gone = row({ ...paired(), transportHistory: [{ at: 1, kind: "live", transport: "iroh/1" }] });
    const back = row({ ...paired(), transportHistory: [{ at: 1, kind: "live", transport: "iroh/1" }] });
    const runs = everything();
    const first = await startedWith(runs, gone, back);
    expect([gone, back].map((chat) => first.linkOf(chat.id).options.resume)).toEqual(["iroh/1", "iroh/1"]);
    // One is live again in this run; the other's contact never comes back.
    first.node["links"].get(back.id)!.pairing = { status: "ready", transport: "iroh/1" } as never;
    first.node["links"].get(back.id)!.dataLink = "open";
    first.node["observeTransport"](back.id);
    // Not yet past the bound: a run this short says nothing (the contact may still hold the session).
    await vi.advanceTimersByTimeAsync(RESUME_SPENT_MS - 1_000);
    expect((await saved(gone.id))?.transportHistory).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1_000);
    await vi.waitFor(async () => expect((await saved(gone.id))?.transportHistory?.at(-1)).toMatchObject({ kind: "down", from: "iroh/1", restart: true }));
    expect((await saved(back.id))?.transportHistory?.at(-1)).toMatchObject({ kind: "live", transport: "iroh/1" });
    await first.node.shutdown();
    nodes.splice(nodes.indexOf(first.node), 1);
    links.length = 0;
    const again = await startedWith(runs);
    expect([gone, back].map((chat) => again.linkOf(chat.id).options.resume)).toEqual([undefined, "iroh/1"]);
  });

  it("after a handoff from a device that ran a transport this app lacks: resumed on one both run, with no floor of that device's session", async () => {
    // WISP 06: the Desktop on Linux was live with the contact on HyperDHT when the profile moved back to this web page,
    // which runs WebRTC and no HyperDHT. Resumed on HyperDHT, the link held every dial for its wait and never knocked.
    vi.stubGlobal("RTCPeerConnection", class {});
    onTestFinished(() => { vi.unstubAllGlobals(); });
    const paired = () => ({ pairedPeerKey: createIdentity().pubKeyZ32 });
    const fromLinux = row({ ...paired(), peerTransports: ["webrtc/1", "iroh/1", "hyperdht/1"], transportHistory: [{ at: 1, kind: "live", transport: "hyperdht/1" }] });
    const nothingShared = row({ ...paired(), peerTransports: ["hyperdht/1"], transportHistory: [{ at: 1, kind: "live", transport: "hyperdht/1" }] });
    const own = row({ ...paired(), peerTransports: ["webrtc/1"], transportHistory: [{ at: 5, kind: "live", transport: "webrtc/1" }] });
    const { linkOf } = await started(fromLinux, nothingShared, own);
    expect([fromLinux, nothingShared, own].map((chat) => linkOf(chat.id).options.resume)).toEqual(["webrtc/1", undefined, "webrtc/1"]);
    expect([fromLinux, nothingShared, own].map((chat) => linkOf(chat.id).options.resumeFloor)).toEqual([undefined, undefined, 5]);
  });

  // covers: transport.native-pool
  describe("more paired chats than native slots (eight per transport)", () => {
    const paired = () => ({ pairedPeerKey: createIdentity().pubKeyZ32 });
    const endpoint = () => ({ transport: "iroh/1" as const, descriptor: { id: "ab".repeat(32), relay: "https://relay.test./", addresses: [] },
      connect: vi.fn(), close: vi.fn(async () => {}), onConnection: null, onDescriptor: null });
    /** Started as a Linux Desktop is: Iroh native, no WebRTC to fall back on. */
    async function nativeStarted(...rows: StoredLink[]) {
      for (const r of rows) await db.putLink(r);
      const events = { onState: vi.fn(), onMessages: vi.fn(), onCallSignal: vi.fn(), onAttention: vi.fn() };
      const node = new GhostlyNode(events, { automaticWallets: false, transport: fixture, nativeTransports: { "iroh/1": vi.fn(async () => endpoint()) } });
      nodes.push(node);
      await node.start();
      await node["nativeQueue"];
      const linkOf = (id: string) => links.filter((l) => l.options.params.id === id).at(-1)! as unknown as Recorded & {
        registerEndpoint: ReturnType<typeof vi.fn>; releaseEndpoint: ReturnType<typeof vi.fn>; canReleaseEndpoint: ReturnType<typeof vi.fn> };
      return { node, linkOf };
    }
    // Stored first (the links store reads back in id order), each idle since long ago.
    const older = () => Array.from({ length: 10 }, (_, i) => row({ ...paired(), id: `chat-a${i}` }));

    it("a paired chat whose listener failed to start (Iroh's relay out of reach) starts it again on a later tick, and at once when the network is back", async () => {
      // A CLI daemon started while its Iroh relay was down (2026-10-13): two minutes after the relay was back, its chat
      // still had no Iroh listener, and a contact with no WebRTC could not dial it. Only opening the chat on screen
      // started one again, and a daemon's chats are never on screen.
      const chat = row({ ...paired() });
      await db.putLink(chat);
      const iroh = vi.fn(async () => endpoint());
      iroh.mockRejectedValueOnce(new Error("Iroh relay unreachable"));
      const events = { onState: vi.fn(), onMessages: vi.fn(), onCallSignal: vi.fn(), onAttention: vi.fn() };
      const node = new GhostlyNode(events, { automaticWallets: false, transport: fixture, nativeTransports: { "iroh/1": iroh } });
      nodes.push(node);
      await node.start();
      const linkOf = () => links.filter((l) => l.options.params.id === chat.id).at(-1)! as unknown as Recorded & { registerEndpoint: ReturnType<typeof vi.fn> };
      await vi.waitFor(() => expect(node["links"].get(chat.id)?.transportErrors?.["iroh/1"]).toBe("Iroh relay unreachable"));
      expect(linkOf().registerEndpoint).not.toHaveBeenCalled();
      // The next tick before the wait is over: nothing yet.
      node["retryNative"]();
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(iroh).toHaveBeenCalledOnce();
      // One retry period later, the tick starts it again, and the chat has it.
      const now = Date.now();
      const clock = vi.spyOn(Date, "now").mockReturnValue(now + 16_000);
      onTestFinished(() => { clock.mockRestore(); });
      node["retryNative"]();
      await vi.waitFor(() => expect(linkOf().registerEndpoint).toHaveBeenCalledOnce());
      expect(iroh).toHaveBeenCalledTimes(2);
      expect(node["links"].get(chat.id)?.transportErrors?.["iroh/1"]).toBeUndefined();
      // Failed again: the network coming back starts it at the next tick, its wait anew.
      linkOf().availableTransports = ["webrtc/1"];
      iroh.mockRejectedValueOnce(new Error("Iroh relay unreachable"));
      void node["ensureNativeEndpoints"](chat.id);
      await vi.waitFor(() => expect(node["nativeFailed"].has(chat.id)).toBe(true));
      node.wake({ network: true });
      node["retryNative"]();
      await vi.waitFor(() => expect(linkOf().registerEndpoint).toHaveBeenCalledTimes(2));
    });

    it("a listener started again with its seed already stored writes no link row", async () => {
      // A CLI daemon with its Iroh relay out of reach (bug hunt, 2026-11-08): with 30 chats or more the failed starts'
      // retries kept the queue busy, one every 10 s, and each wrote its chat's whole row back unchanged, a disk sync
      // each: nearly every write of a daemon whose contacts were away.
      const chat = row({ ...paired() });
      await db.putLink(chat);
      const iroh = vi.fn(async () => endpoint());
      iroh.mockRejectedValueOnce(new Error("Iroh relay unreachable"));
      const events = { onState: vi.fn(), onMessages: vi.fn(), onCallSignal: vi.fn(), onAttention: vi.fn() };
      const node = new GhostlyNode(events, { automaticWallets: false, transport: fixture, nativeTransports: { "iroh/1": iroh } });
      nodes.push(node);
      await node.start();
      await vi.waitFor(() => expect(node["nativeFailed"].has(chat.id)).toBe(true));
      const seed = (await db.getLinks()).find((l) => l.id === chat.id)?.transportSeeds?.["iroh/1"];
      expect(seed).toBeTruthy();
      const patches = vi.spyOn(db, "patchLink");
      onTestFinished(() => { patches.mockRestore(); });
      iroh.mockRejectedValueOnce(new Error("Iroh relay unreachable"));
      await node["ensureNativeEndpoints"](chat.id);
      expect(iroh).toHaveBeenCalledTimes(2);
      await node["ensureNativeEndpoints"](chat.id);
      expect(iroh).toHaveBeenCalledTimes(3);
      expect(iroh.mock.calls.map((call) => (call as unknown[])[0])).toEqual([seed, seed, seed]);
      expect(patches.mock.calls.filter(([, patch]) => "transportSeeds" in patch)).toEqual([]);
    });

    it("the chat live most recently takes one first, among chats live when the app quit", async () => {
      // Omarchy (2026-09-30): both apps restarted, and the chat they had just been live in got no listener on one side:
      // the chats stored before it took all eight. Its contact dialled it every 20 s for minutes, never answered.
      const now = Date.now();
      const liveLongAgo = { transportHistory: [{ at: now - 3_600_000, kind: "live" as const, transport: "iroh/1" as const }] };
      const rows = [...older().map((r, i) => i < 8 ? { ...r, ...liveLongAgo } : r),
        row({ ...paired(), id: "chat-z", transportHistory: [{ at: now - 60_000, kind: "live", transport: "iroh/1" }] })];
      const { linkOf } = await nativeStarted(...rows);
      const listening = rows.filter((r) => linkOf(r.id).registerEndpoint.mock.calls.length > 0).map((r) => r.id);
      expect(listening).toHaveLength(8);
      expect(listening).toContain("chat-z");
      expect(listening).not.toContain("chat-a8");
      expect(listening).not.toContain("chat-a9");
    });

    it("a chat whose contact left just before this app quit, ahead of chats live when an older run ended", async () => {
      // Both apps quitting together: one hears the other's goodbye first and the chat ends off live there. The chats
      // that were live an hour ago and never came back since still end on that live stretch, run after run.
      const now = Date.now();
      const liveLongAgo = { transportHistory: [{ at: now - 3_600_000, kind: "live" as const, transport: "iroh/1" as const }] };
      const droppedLately = row({ ...paired(), id: "chat-y", transportHistory: [{ at: now - 60_000, kind: "live", transport: "iroh/1" }, { at: now - 5_000, kind: "down", from: "iroh/1" }] });
      const rows = [...older().map((r) => ({ ...r, ...liveLongAgo })), droppedLately];
      const { linkOf } = await nativeStarted(...rows);
      const listening = rows.filter((r) => linkOf(r.id).registerEndpoint.mock.calls.length > 0).map((r) => r.id);
      expect(listening).toHaveLength(8);
      expect(listening).toContain("chat-y");
    });

    it("on an app with WebRTC, chats whose contact has none take them first, each class most recent first", async () => {
      // #966 follow-up: a web app's listeners went to its most recent chats, contacts with WebRTC among them, and a
      // Linux Desktop (or a CLI with WebRTC off), which can reach it only natively, was left with none.
      vi.stubGlobal("RTCPeerConnection", class {});
      onTestFinished(() => { vi.unstubAllGlobals(); });
      const now = Date.now();
      const record = (transports: string[]) => ({ rev: 1, issued: now, author: createIdentity().pubKeyZ32, versions: [1], transports,
        capabilities: [], extensions: [], descriptors: {}, name: "" });
      const liveAt = (at: number) => [{ at, kind: "live" as const, transport: "iroh/1" as const }];
      const withRtc = Array.from({ length: 8 }, (_, i) => row({ ...paired(), id: `chat-w${i}`, transportHistory: liveAt(now - (i + 1) * 60_000),
        capsState: { rev: 1, peer: record(["iroh/1", "hyperdht/1", "webrtc/1"]) } }));
      const nativeOnly = [0, 1].map((i) => row({ ...paired(), id: `chat-n${i}`, transportHistory: liveAt(now - (i + 1) * 3_600_000),
        capsState: { rev: 1, peer: record(["iroh/1"]) } }));
      const rows = [...withRtc, ...nativeOnly];
      const { linkOf } = await nativeStarted(...rows);
      const listening = rows.filter((r) => linkOf(r.id).registerEndpoint.mock.calls.length > 0).map((r) => r.id);
      expect(listening).toHaveLength(8);
      expect(listening).toEqual(expect.arrayContaining(["chat-n0", "chat-n1"]));
      // Among the contacts with WebRTC, #966's order: the two least recent are the ones left without.
      expect(listening).not.toContain("chat-w6");
      expect(listening).not.toContain("chat-w7");
    });

    it("the chat on screen gets one as soon as one is free, when every one was busy as it opened", async () => {
      const rows = [...older().slice(0, 8), row({ ...paired(), id: "chat-z" })];
      const { node, linkOf } = await nativeStarted(...rows);
      const holders = rows.slice(0, 8).map((r) => linkOf(r.id));
      for (const holder of holders) expect(holder.registerEndpoint).toHaveBeenCalled();
      // Each one dialling its contact (an app back after a restart dials every chat at once): none can let go.
      for (const holder of holders) holder.canReleaseEndpoint.mockReturnValue(false);
      node.setActiveLink({ linkId: "chat-z" });
      await node["nativeQueue"];
      expect(linkOf("chat-z").registerEndpoint).not.toHaveBeenCalled();
      expect(node.getState().links.find((l) => l.id === "chat-z")?.transportErrors?.["iroh/1"]).toMatch(/slots are in use/);
      // A dial ends (it timed out): that chat can let its listener go, and the chat on screen takes it.
      holders[3].canReleaseEndpoint.mockReturnValue(true);
      await vi.waitFor(() => expect(linkOf("chat-z").registerEndpoint).toHaveBeenCalled(), { timeout: 10_000 });
      expect(holders.filter((h) => h.releaseEndpoint.mock.calls.length > 0)).toEqual([holders[3]]);
    }, 15_000);

    it("two chats on screen in two tabs each get one as soon as one is free, when every one was busy as they opened", async () => {
      // The extension's tabs each count (`setOnScreen`): the second chat that found no slot took the first's retry away.
      const rows = [...older().slice(0, 8), row({ ...paired(), id: "chat-y" }), row({ ...paired(), id: "chat-z" })];
      const { node, linkOf } = await nativeStarted(...rows);
      const holders = rows.slice(0, 8).map((r) => linkOf(r.id));
      for (const holder of holders) holder.canReleaseEndpoint.mockReturnValue(false);
      node.setOnScreen(["chat-y"], "chat-y");
      await node["nativeQueue"];
      node.setOnScreen(["chat-y", "chat-z"], "chat-z");
      await node["nativeQueue"];
      for (const id of ["chat-y", "chat-z"]) expect(node.getState().links.find((l) => l.id === id)?.transportErrors?.["iroh/1"]).toMatch(/slots are in use/);
      holders[3].canReleaseEndpoint.mockReturnValue(true);
      holders[5].canReleaseEndpoint.mockReturnValue(true);
      await vi.waitFor(() => {
        expect(linkOf("chat-y").registerEndpoint).toHaveBeenCalled();
        expect(linkOf("chat-z").registerEndpoint).toHaveBeenCalled();
      }, { timeout: 10_000 });
    }, 15_000);

    it("a chat opened again while every one is busy keeps one retry, not one more per opening", async () => {
      const rows = [...older().slice(0, 8), row({ ...paired(), id: "chat-y" })];
      const { node, linkOf } = await nativeStarted(...rows);
      for (const r of rows.slice(0, 8)) linkOf(r.id).canReleaseEndpoint.mockReturnValue(false);
      for (let i = 0; i < 3; i++) {
        node.setOnScreen(["chat-y"], "chat-y");
        await node["nativeQueue"];
      }
      const tries = vi.spyOn(node as never as { ensureNativeEndpoints(linkId: string): Promise<void> }, "ensureNativeEndpoints");
      await new Promise((resolve) => setTimeout(resolve, 3_500));
      expect(tries.mock.calls.filter(([id]) => id === "chat-y")).toHaveLength(1);
    }, 15_000);

    describe("every listener carrying a live session (a Linux Desktop or a CLI bot talking to more contacts than that)", () => {
      type Holder = Recorded & { registerEndpoint: ReturnType<typeof vi.fn>; releaseEndpoint: ReturnType<typeof vi.fn>; canReleaseEndpoint: ReturnType<typeof vi.fn>;
        yieldEndpoint: ReturnType<typeof vi.fn>; lastActivityAt: number; callOn: boolean };
      /** Eight chats live over Iroh, each last used this many minutes ago, and a ninth with no listener. */
      async function allLive(minutesAgo: number[], ninth: Partial<StoredLink> = {}) {
        const rows = [...older().slice(0, 8), row({ ...paired(), id: "chat-z", ...ninth })];
        const started = await nativeStarted(...rows);
        const linkOf = (id: string) => started.linkOf(id) as unknown as Holder;
        const holders = rows.slice(0, 8).map((r) => linkOf(r.id));
        const now = Date.now();
        holders.forEach((holder, i) => {
          expect(holder.registerEndpoint).toHaveBeenCalled();
          // Each carries a session: none can simply let its listener go.
          holder.canReleaseEndpoint.mockReturnValue(false);
          holder.lastActivityAt = now - minutesAgo[i] * 60_000;
        });
        const nine = linkOf("chat-z");
        nine.isDataLinkOpen = false;
        expect(nine.registerEndpoint).not.toHaveBeenCalled();
        return { node: started.node, linkOf, holders, nine };
      }
      const yielded = (holders: Holder[]) => holders.filter((h) => h.yieldEndpoint.mock.results.some((r) => r.type === "return"
        && !h.availableTransports.includes("iroh/1")));

      it("the chat on screen takes the listener of the session unused longest, once that is two minutes", async () => {
        // #1006: chat ten, made while eight others were live over Iroh, stayed "On DHT · retrying live" for as long as they did.
        const { node, holders, nine } = await allLive([1, 5, 3, 9, 0, 2.5, 4, 1]);
        node.setActiveLink({ linkId: "chat-z" });
        await node["nativeQueue"];
        expect(nine.registerEndpoint).toHaveBeenCalled();
        expect(yielded(holders)).toEqual([holders[3]]);
        expect(holders[3].yieldEndpoint).toHaveBeenCalledWith("iroh/1", NATIVE_HOLD_MS);
        expect(node.getState().links.find((l) => l.id === "chat-z")?.transportErrors?.["iroh/1"]).toBeUndefined();
        expect(node.getState().links.find((l) => l.id === holders[3].options.params.id)?.transportErrors?.["iroh/1"]).toMatch(/quiet/);
      });

      it("a chat paired while every listener was in use takes one once a chat goes quiet, though it is not on screen", async () => {
        // A CLI daemon's ninth chat, paired while eight chats used in the last two minutes held the listeners,
        // stayed "waiting" for 10+ minutes: it was in use only while its invite was on screen, and its retries could take
        // only a free listener. Its error said it would take one once a chat went quiet.
        const { node, holders, nine } = await allLive([1, 1, 1, 1, 1, 1, 1, 1], { pairedPeerKey: undefined });
        expect(nine.registerEndpoint).not.toHaveBeenCalled();
        await nine.options.pairing.pinPeer(createIdentity().pubKeyZ32, true);
        await node["nativeQueue"];
        expect(node.getState().links.find((l) => l.id === "chat-z")?.transportErrors?.["iroh/1"]).toMatch(/slots are in use/);
        expect(yielded(holders)).toEqual([]);
        // Three minutes later, nobody has written in any of them: its next try takes the listener of the quietest.
        holders[4].lastActivityAt -= 30_000;
        const clock = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 3 * 60_000);
        onTestFinished(() => { clock.mockRestore(); });
        node["retryNative"]();
        await vi.waitFor(() => expect(nine.registerEndpoint).toHaveBeenCalled());
        expect(yielded(holders)).toEqual([holders[4]]);
      });

      it("a chat paired in this run takes one only until it has gone live, or for ten minutes", async () => {
        const { node, holders, nine } = await allLive([1, 1, 1, 1, 1, 1, 1, 1], { pairedPeerKey: undefined });
        await nine.options.pairing.pinPeer(createIdentity().pubKeyZ32, true);
        await node["nativeQueue"];
        const live = node["links"].get("chat-z")!;
        expect(live.pairedAt).toBeGreaterThan(0);
        // Its next try eleven minutes on, the others quiet by then: it is a chat like any other not in use, and waits.
        const clock = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 11 * 60_000);
        onTestFinished(() => { clock.mockRestore(); });
        node["retryNative"]();
        await new Promise((resolve) => setTimeout(resolve, 50));
        await node["nativeQueue"];
        expect(nine.registerEndpoint).not.toHaveBeenCalled();
        expect(yielded(holders)).toEqual([]);
        // Live once, it no longer counts as just paired.
        (nine.options as unknown as { events: { onDataLinkState(state: string): void } }).events.onDataLinkState("open");
        expect(live.pairedAt).toBeUndefined();
      });

      it("never one with a call on, nor one used in the last two minutes: the chat on screen waits until one goes quiet", async () => {
        const { node, holders, nine } = await allLive([1, 1, 30, 1, 1, 1, 1, 1]);
        // The quietest has a call on: its media runs elsewhere, the session itself says nothing for half an hour.
        holders[2].callOn = true;
        node.setActiveLink({ linkId: "chat-z" });
        await node["nativeQueue"];
        expect(nine.registerEndpoint).not.toHaveBeenCalled();
        expect(yielded(holders)).toEqual([]);
        expect(node.getState().links.find((l) => l.id === "chat-z")?.transportErrors?.["iroh/1"]).toMatch(/slots are in use/);
        // One goes quiet: the chat on screen, asking again in a moment, takes its listener.
        holders[5].lastActivityAt = Date.now() - 3 * 60_000;
        await vi.waitFor(() => expect(nine.registerEndpoint).toHaveBeenCalled(), { timeout: 10_000 });
        expect(yielded(holders)).toEqual([holders[5]]);
      }, 15_000);

      it("no ping-pong: the chat a listener was taken from does not take it straight back", async () => {
        const { node, holders, nine } = await allLive([10, 1, 1, 1, 1, 1, 1, 1]);
        node.setActiveLink({ linkId: "chat-z" });
        await node["nativeQueue"];
        expect(yielded(holders)).toEqual([holders[0]]);
        // Back to the chat it was taken from, while the ninth still dials (no session: it could simply let go).
        node.setActiveLink({ linkId: holders[0].options.params.id });
        await node["nativeQueue"];
        expect(nine.releaseEndpoint).not.toHaveBeenCalled();
        expect(nine.availableTransports).toContain("iroh/1");
        expect(holders[0].registerEndpoint).toHaveBeenCalledOnce();
        // Live now, and just used: still not.
        nine.isDataLinkOpen = true;
        nine.lastActivityAt = Date.now();
        node.setActiveLink({ linkId: holders[0].options.params.id });
        await node["nativeQueue"];
        expect(nine.availableTransports).toContain("iroh/1");
        expect(holders[0].registerEndpoint).toHaveBeenCalledOnce();
        node.setActiveLink({ linkId: null });
      });

      it("on an app with WebRTC, a chat whose contact has WebRTC too ends nobody's session for one", async () => {
        vi.stubGlobal("RTCPeerConnection", class {});
        onTestFinished(() => { vi.unstubAllGlobals(); });
        const record = (transports: string[]) => ({ rev: 1, issued: Date.now(), author: createIdentity().pubKeyZ32, versions: [1], transports,
          capabilities: [], extensions: [], descriptors: {}, name: "" });
        const { node, holders, nine } = await allLive([10, 9, 8, 7, 6, 5, 4, 3], { capsState: { rev: 1, peer: record(["iroh/1", "webrtc/1"]) } });
        node.setActiveLink({ linkId: "chat-z" });
        await node["nativeQueue"];
        expect(nine.registerEndpoint).not.toHaveBeenCalled();
        expect(yielded(holders)).toEqual([]);
        node.setActiveLink({ linkId: null });
      });

      it("on a network that blocks direct connections (a VPN), a chat whose contact has WebRTC takes one too: WebRTC is no way there", async () => {
        // An app behind a VPN that drops UDP, its eight listeners held by contacts with no WebRTC: the chat with a contact
        // that has WebRTC (a CLI) went down with the VPN and had nothing else to go live on, for as long as the VPN was on.
        vi.stubGlobal("RTCPeerConnection", class {});
        onTestFinished(() => { vi.unstubAllGlobals(); });
        const record = (transports: string[]) => ({ rev: 1, issued: Date.now(), author: createIdentity().pubKeyZ32, versions: [1], transports,
          capabilities: [], extensions: [], descriptors: {}, name: "" });
        const { node, holders, nine } = await allLive([10, 9, 8, 7, 6, 5, 4, 3], { capsState: { rev: 1, peer: record(["iroh/1", "webrtc/1"]) } });
        // This device's own WebRTC attempts gathered no public candidate: no STUN server answers through the VPN.
        const directPath = node["directPath"] as { note(peer: string, evidence: string): void; blocked: boolean };
        directPath.note(createIdentity().pubKeyZ32, "no-public");
        directPath.note(createIdentity().pubKeyZ32, "no-public");
        expect(directPath.blocked).toBe(true);
        await nine.options.events.onMessage({ id: "dht-1", text: "are you there?", timestamp: Date.now(), via: "pkarr" });
        await node["nativeQueue"];
        expect(nine.registerEndpoint).toHaveBeenCalled();
        expect(yielded(holders)).toEqual([holders[0]]);
      });

      it("a text over the DHT in a chat not on screen takes one too: a bot has no chat on screen", async () => {
        const { node, holders, nine } = await allLive([3, 4, 5, 6, 7, 8, 9, 10]);
        await nine.options.events.onMessage({ id: "dht-1", text: "are you there?", timestamp: Date.now(), via: "pkarr" });
        await node["nativeQueue"];
        expect(nine.registerEndpoint).toHaveBeenCalled();
        expect(yielded(holders)).toEqual([holders[7]]);
      });

      describe("groups take listeners least recently used first, as chats do (WISP 902 § Transports)", () => {
        /** A group's edges toward these many members, each reached only natively (an app with no WebRTC, or a VPN). */
        async function groupOf(node: GhostlyNode, members: number, options: { hub?: number; used?: boolean; admin?: number; order?: (keys: string[], me: string) => string[] } = {}) {
          const { groupId } = await node.createGroup({ name: "Plaza" });
          const state = (await db.getGroups()).find((g) => g.id === groupId)!.community;
          const keys = Array.from({ length: members }, () => createIdentity().pubKeyZ32);
          // A member the group's beacon names as a hub, and one that is the group's admin.
          if (options.hub !== undefined || options.admin !== undefined) {
            const groups = node["groups"] as { view(id: string): { id: string; members: unknown[] } | undefined };
            // Over a spy an earlier group of the test left: that one's answer, not the spy again.
            const view = vi.isMockFunction(groups.view) ? groups.view.getMockImplementation()! : groups.view.bind(groups);
            const added = [...(options.hub !== undefined ? [{ key: keys[options.hub], role: "member", me: false, online: false, missing: 0, hub: true }] : []),
              ...(options.admin !== undefined ? [{ key: keys[options.admin], role: "admin", me: false, online: false, missing: 0 }] : [])];
            vi.spyOn(groups, "view").mockImplementation((id) => { const g = view(id); return !g || g.id !== groupId ? g : { ...g, members: [...g.members, ...added] }; });
          }
          // A private group's roster in admission order (`meshOrder`), with that admin.
          if (options.order) {
            const me = createIdentity().pubKeyZ32, order = options.order(keys, me), groups = node["groups"];
            const meshOrder = vi.isMockFunction(groups.meshOrder) ? groups.meshOrder.getMockImplementation()! : groups.meshOrder.bind(groups);
            vi.spyOn(groups, "meshOrder").mockImplementation((id) => id === groupId ? { order, admin: options.admin !== undefined ? keys[options.admin] : order[0], me } : meshOrder(id));
          }
          // A text in it a moment ago: it was in use more lately than the chats, each quiet for minutes.
          if (options.used) expect((await node.sendGroupMessage({ groupId, text: "hi" })).error).toBeNull();
          const edgeIds: string[] = [];
          for (const key of keys) edgeIds.push(await openEdge(node, state, key));
          await node["nativeQueues"].get("iroh/1");
          return { groupId, edgeIds };
        }

        it("a group opened takes listeners for its edges from the chats unused longest, with every listener held by a chat", async () => {
          // A Mac on a VPN (2026-10-18): eight chats held the eight listeners, and no group edge ever got one: "0 of 2 reachable".
          const { node, linkOf, holders } = await allLive([4, 12, 3, 9, 5, 2.5, 6, 3]);
          const { groupId, edgeIds } = await groupOf(node, 3);
          const onIroh = () => edgeIds.filter((id) => linkOf(id).availableTransports.includes("iroh/1"));
          node.setActiveLink({ linkId: `group:${groupId}` });
          await vi.waitFor(() => expect(onIroh()).toHaveLength(3));
          expect(new Set(yielded(holders))).toEqual(new Set([holders[1], holders[3], holders[6]]));
          node.setActiveLink({ linkId: null });
        });

        it("a group not on screen keeps one edge, to its hub; opened, it takes more as chats unused for two minutes let theirs go", async () => {
          const { node, linkOf, holders } = await allLive([10, 9, 8, 7, 6, 1, 1, 1]);
          const { groupId, edgeIds } = await groupOf(node, 10, { hub: 4, used: true });
          const onIroh = () => edgeIds.filter((id) => linkOf(id).availableTransports.includes("iroh/1"));
          await vi.waitFor(() => expect(onIroh()).toEqual([edgeIds[4]]));
          expect(yielded(holders)).toEqual([holders[0]]);
          const waiting = () => edgeIds.filter((id) => (node["edgeView"](groupId, linkOf(id).options.params.groupPeer!) as GroupEdgeView | undefined)?.noSlot);
          expect(waiting()).toHaveLength(9);
          // Opened: four more, from the chats quiet longest; the three used a minute ago keep theirs.
          node.setActiveLink({ linkId: `group:${groupId}` });
          await vi.waitFor(() => expect(onIroh()).toHaveLength(5));
          await node["nativeQueues"].get("iroh/1");
          expect(new Set(yielded(holders))).toEqual(new Set(holders.slice(0, 5)));
          expect(onIroh()).toContain(edgeIds[4]);
          node.setActiveLink({ linkId: null });
        });

        it("a group not on screen keeps the edge to the member seen last when it has no hub", async () => {
          const { node, linkOf } = await allLive([10, 9, 8, 7, 6, 1, 1, 1]);
          const { groupId } = await node.createGroup({ name: "Plaza" });
          expect((await node.sendGroupMessage({ groupId, text: "hi" })).error).toBeNull();
          const state = (await db.getGroups()).find((g) => g.id === groupId)!.community;
          // Two edges whose members were heard from before any listener was free, the second one later.
          vi.spyOn(node["groups"], "tick").mockResolvedValue();
          const [early, late] = [createIdentity().pubKeyZ32, createIdentity().pubKeyZ32];
          const made = [early, late].map((key) => node["openEdge"](state as never, key));
          const edgeIds = await Promise.all(made);
          await node["nativeQueues"].get("iroh/1");
          const onIroh = () => edgeIds.filter((id) => linkOf(id).availableTransports.includes("iroh/1"));
          // Whichever took the floor first, the member seen last ends up holding it.
          const now = Date.now();
          node["links"].get(edgeIds[0])!.lastSyncAt = now - 60_000;
          node["links"].get(edgeIds[1])!.lastSyncAt = now - 1_000;
          for (const id of edgeIds) linkOf(id).availableTransports = ["webrtc/1"];
          node["groupNativeRetryAt"] = 0;
          for (const id of edgeIds) node["groupNativeWaiting"].add(id);
          node["retryNative"]();
          await vi.waitFor(() => expect(onIroh()).toEqual([edgeIds[1]]));
        });

        it("no thrash: a chat and a group both used within two minutes do not take each other's listener", async () => {
          const { node, linkOf, holders } = await allLive([10, 1, 1, 1, 1, 1, 1, 1]);
          const { groupId, edgeIds: [edge] } = await groupOf(node, 1);
          node.setActiveLink({ linkId: `group:${groupId}` });
          await vi.waitFor(() => expect(linkOf(edge).availableTransports).toContain("iroh/1"));
          expect(yielded(holders)).toEqual([holders[0]]);
          // Back to the chat it took from, a moment later: the group was on screen just now, and keeps its edge.
          const chat = holders[0].options.params.id;
          node.setActiveLink({ linkId: chat });
          await node["nativeQueues"].get("iroh/1");
          expect(linkOf(edge).availableTransports).toContain("iroh/1");
          expect(holders[0].registerEndpoint).toHaveBeenCalledOnce();
          // And back to the group: the chat was just used too, and nothing moves.
          node.setActiveLink({ linkId: `group:${groupId}` });
          await node["nativeQueues"].get("iroh/1");
          expect(linkOf(edge).availableTransports).toContain("iroh/1");
          expect(holders[0].registerEndpoint).toHaveBeenCalledOnce();
          expect(yielded(holders)).toEqual([holders[0]]);
          node.setActiveLink({ linkId: null });
        });

        it("a retry with many groups' edges waiting reads the view of each group it decides on, never every group's per edge", async () => {
          // A CLI bot in many groups: each waiting edge's turn, per transport, built every group's whole view, every 15 s
          // (1.8 s at twenty groups of fifteen members).
          const { node } = await allLive([10, 9, 8, 7, 6, 5, 4, 3]);
          for (let i = 0; i < 5; i++) await groupOf(node, 4);
          expect(node["groupNativeWaiting"].size).toBeGreaterThan(10);
          const groups = node["groups"];
          const views = vi.spyOn(groups, "views"), view = vi.spyOn(groups, "view");
          node["groupNativeRetryAt"] = 0;
          node["anchorCheckAt"] = 0;
          node["retryNative"]();
          await node["nativeQueues"].get("iroh/1");
          expect(view).toHaveBeenCalled();
          expect(views).not.toHaveBeenCalled();
        });

        describe("both ends keep the same edge", () => {
          type Edge = Holder;
          const irohSaid = (edge: Edge) => edge.options.events.onPacketTransports(["iroh/1"], { "iroh/1": { id: "cd".repeat(32), relay: "https://relay.test./", addresses: [] } } as never);
          /** An admin with these many chats live and three groups of two members each, made one after another. */
          async function admin(chats: number) {
            const started = await nativeStarted(...older().slice(0, chats));
            const linkOf = (id: string) => started.linkOf(id) as unknown as Edge;
            const groups = [];
            for (let i = 0; i < 3; i++) groups.push(await groupOf(started.node, 2));
            await started.node["nativeQueues"].get("iroh/1");
            const onIroh = (ids: string[]) => ids.filter((id) => linkOf(id).availableTransports.includes("iroh/1"));
            return { ...started, linkOf, groups, onIroh };
          }

          it("the admin answers the edge its third group's member keeps to it, past its own four group listeners", async () => {
            // Zero's lab (bh-zero50): groups one and two held the admin's four group listeners, its third group kept
            // the edge to the other member, and the edge the member kept to the admin met "no slot" for good.
            const { node, linkOf, groups, onIroh } = await admin(2);
            const [, , [first, second]] = groups.map((g) => g.edgeIds);
            expect(onIroh(groups.flatMap((g) => g.edgeIds))).toHaveLength(5);
            expect(onIroh([first, second])).toEqual([first]);
            // Each member's packet says it holds a listener on its edge to the admin: the one it keeps.
            irohSaid(linkOf(first));
            irohSaid(linkOf(second));
            await vi.waitFor(() => expect(onIroh([second])).toEqual([second]));
            await node["nativeQueues"].get("iroh/1");
            expect(onIroh(groups.flatMap((g) => g.edgeIds))).toHaveLength(6);
          });

          it("with every listener taken, it takes one from its own edge past a group's one, never from a chat", async () => {
            const { node, linkOf, groups, onIroh } = await admin(3);
            const chats = older().slice(0, 3).map((r) => linkOf(r.id));
            for (const chat of chats) chat.canReleaseEndpoint.mockReturnValue(false);
            const [[a1, a2], [b1, b2], [, second]] = groups.map((g) => g.edgeIds);
            // Three chats, four group listeners and the third group's own: all eight taken.
            expect(onIroh([a1, a2, b1, b2])).toHaveLength(4);
            expect(onIroh([second])).toEqual([]);
            irohSaid(linkOf(groups[2].edgeIds[0]));
            irohSaid(linkOf(second));
            await vi.waitFor(() => expect(onIroh([second])).toEqual([second]));
            // One of the edges past their group's one gave its listener up, and no chat did.
            expect(onIroh([a2, b2])).toHaveLength(1);
            expect(onIroh([a1, b1])).toHaveLength(2);
            for (const chat of chats) expect(chat.releaseEndpoint).not.toHaveBeenCalled();
            await node["nativeQueues"].get("iroh/1");
          });

          it("a member whose kept edge gets no answer in twenty seconds keeps the next one, and the first gives its listener up", async () => {
            const { node, linkOf } = await allLive([10, 9, 8, 7, 6, 1, 1, 1]);
            const { groupId, edgeIds } = await groupOf(node, 3, { hub: 0, used: true });
            const onIroh = () => edgeIds.filter((id) => linkOf(id).availableTransports.includes("iroh/1"));
            await vi.waitFor(() => expect(onIroh()).toEqual([edgeIds[0]]));
            for (const id of edgeIds) linkOf(id).isDataLinkOpen = false;
            // Each member is there, its packet saying no listener for its edge here (all its own taken).
            for (const id of edgeIds) { const live = node["links"].get(id)!; live.presence = { ...live.presence, online: true }; }
            // The member heard from last comes after the hub.
            node["links"].get(edgeIds[2])!.lastSyncAt = Date.now() - 1_000;
            const check = () => { node["anchorCheckAt"] = 0; node["retryNative"](); };
            // Up for less than twenty seconds: it waits.
            check();
            expect(onIroh()).toEqual([edgeIds[0]]);
            node["links"].get(edgeIds[0])!.nativeUpAt = { "iroh/1": Date.now() - GROUP_ANCHOR_ANSWER_MS - 1 };
            check();
            await vi.waitFor(() => expect(onIroh()).toEqual([edgeIds[2]]));
            expect(linkOf(edgeIds[0]).releaseEndpoint).toHaveBeenCalledWith("iroh/1");
            expect(node["groupEdgesByRank"](groupId, undefined)[0].stored.id).toBe(edgeIds[2]);
            // That one goes unanswered too: the group keeps the last one left.
            node["links"].get(edgeIds[2])!.nativeUpAt = { "iroh/1": Date.now() - GROUP_ANCHOR_ANSWER_MS - 1 };
            check();
            await vi.waitFor(() => expect(onIroh()).toEqual([edgeIds[1]]));
            // Every other one passed over lately: the last stays, its listener kept.
            node["links"].get(edgeIds[1])!.nativeUpAt = { "iroh/1": Date.now() - GROUP_ANCHOR_ANSWER_MS - 1 };
            check();
            await node["nativeQueues"].get("iroh/1");
            expect(onIroh()).toEqual([edgeIds[1]]);
            expect(linkOf(edgeIds[1]).releaseEndpoint).not.toHaveBeenCalled();
          });

          it("no move while the member holds a listener for it and is there, nor while another edge of the group is live", async () => {
            const { node, linkOf } = await allLive([10, 9, 8, 7, 6, 1, 1, 1]);
            const { edgeIds } = await groupOf(node, 3, { hub: 0, used: true });
            const onIroh = () => edgeIds.filter((id) => linkOf(id).availableTransports.includes("iroh/1"));
            await vi.waitFor(() => expect(onIroh()).toEqual([edgeIds[0]]));
            for (const id of edgeIds) linkOf(id).isDataLinkOpen = false;
            const hub = node["links"].get(edgeIds[0])!;
            hub.nativeUpAt = { "iroh/1": Date.now() - GROUP_ANCHOR_ANSWER_MS - 1 };
            irohSaid(linkOf(edgeIds[0]));
            hub.presence = { ...hub.presence, online: true };
            const check = () => { node["anchorCheckAt"] = 0; node["retryNative"](); };
            check();
            await node["nativeQueues"].get("iroh/1");
            expect(linkOf(edgeIds[0]).releaseEndpoint).not.toHaveBeenCalled();
            // Away, with another edge of the group live: the group is reachable through that one.
            hub.presence = { ...hub.presence, online: false };
            linkOf(edgeIds[1]).isDataLinkOpen = true;
            check();
            await node["nativeQueues"].get("iroh/1");
            expect(linkOf(edgeIds[0]).releaseEndpoint).not.toHaveBeenCalled();
            expect(onIroh()).toEqual([edgeIds[0]]);
          });

          it("in a private group, the edge kept goes to the member admitted just before, not to the admin; a community keeps the admin's", async () => {
            // Without WebRTC, every member kept its edge to the admin: an admin with five chats live and four groups of six
            // had twenty to answer within its eight listeners, and members of the fourth group were left with no edge at all.
            const { node, linkOf } = await allLive([10, 9, 8, 7, 6, 1, 1, 1]);
            // Admitted in this order: the admin (keys[0]), keys[1], keys[2], me, keys[3].
            const { groupId, edgeIds } = await groupOf(node, 4, { admin: 0, used: true, order: (keys, me) => [keys[0], keys[1], keys[2], me, keys[3]] });
            const onIroh = () => edgeIds.filter((id) => linkOf(id).availableTransports.includes("iroh/1"));
            await vi.waitFor(() => expect(onIroh()).toEqual([edgeIds[2]]));
            expect(node["groupEdgesByRank"](groupId, node["groups"].view(groupId)).map((live: { stored: { id: string } }) => live.stored.id)[0]).toBe(edgeIds[2]);
            // The newest keeps the admin's: it admitted it, and knows it at once.
            const newest = await groupOf(node, 4, { admin: 0, used: true, order: (keys, me) => [keys[0], keys[1], keys[2], keys[3], me] });
            expect(node["groupEdgesByRank"](newest.groupId, node["groups"].view(newest.groupId))[0].stored.id).toBe(newest.edgeIds[0]);
            // A community: the admin's edge first, as before.
            const community = await groupOf(node, 4, { admin: 0, used: true });
            expect(node["groupEdgesByRank"](community.groupId, node["groups"].view(community.groupId))[0].stored.id).toBe(community.edgeIds[0]);
          });

          it("in a private group whose kept edge goes unanswered, the next is the edge a member keeps to it, then the admin's", async () => {
            const { node, linkOf } = await allLive([10, 9, 8, 7, 6, 1, 1, 1]);
            const { groupId, edgeIds } = await groupOf(node, 4, { admin: 0, used: true, order: (keys, me) => [keys[0], keys[1], me, keys[2], keys[3]] });
            const ranked = () => node["groupEdgesByRank"](groupId, node["groups"].view(groupId)).map((live: { stored: { id: string } }) => live.stored.id);
            // Kept: the one admitted before (keys[1]); then keys[2], which keeps its edge to me by the rule; then the admin.
            expect(ranked().slice(0, 3)).toEqual([edgeIds[1], edgeIds[2], edgeIds[0]]);
            await vi.waitFor(() => expect(edgeIds.filter((id) => linkOf(id).availableTransports.includes("iroh/1"))).toEqual([edgeIds[1]]));
          });

          it("every member away past twenty seconds: no edge is passed over, and each has its listener when they come back", async () => {
            // A hub with no WebRTC, its three members stopped for minutes: the edge passed over while they were away gave
            // its listener up, nothing asked for one again, and its member stayed offline here once back (12 min seen).
            const { node, linkOf } = await nativeStarted();
            const { edgeIds } = await groupOf(node, 3);
            const onIroh = () => edgeIds.filter((id) => linkOf(id).availableTransports.includes("iroh/1"));
            expect(onIroh()).toEqual(edgeIds);
            for (const id of edgeIds) {
              linkOf(id).isDataLinkOpen = false;
              irohSaid(linkOf(id) as never);
              const live = node["links"].get(id)!;
              live.presence = { ...live.presence, online: false };
              live.nativeUpAt = { "iroh/1": Date.now() - GROUP_ANCHOR_ANSWER_MS - 1 };
            }
            const check = () => { node["anchorCheckAt"] = 0; node["retryNative"](); };
            for (let i = 0; i < 3; i++) { check(); await node["nativeQueues"].get("iroh/1"); }
            for (const id of edgeIds) expect(linkOf(id).releaseEndpoint).not.toHaveBeenCalled();
            // Back: each member's packet is there again, and every edge still listens for it.
            for (const id of edgeIds) { const live = node["links"].get(id)!; live.presence = { ...live.presence, online: true }; }
            check();
            await node["nativeQueues"].get("iroh/1");
            expect(onIroh()).toEqual(edgeIds);
          });
        });
      });
    });
  });

  it("shutting down says goodbye on every link before anything else it waits for", async () => {
    const chat = row({ pairedPeerKey: createIdentity().pubKeyZ32 });
    const { node, linkOf } = await started(chat);
    const link = linkOf(chat.id) as unknown as { depart: ReturnType<typeof vi.fn>; stop: ReturnType<typeof vi.fn> };
    const stopping = node.shutdown();
    // Said synchronously, as the page may be gone by the next tick.
    expect(link.depart).toHaveBeenCalledOnce();
    await stopping;
    expect(link.stop).toHaveBeenCalled();
    expect(link.depart.mock.invocationCallOrder[0]).toBeLessThan(link.stop.mock.invocationCallOrder[0]);
  });

  it("after the goodbye nothing more goes out: the links and their records stop at once, whatever else the stop still waits for", async () => {
    const publish = vi.spyOn(fixture, "publish");
    const chat = row({ pairedPeerKey: createIdentity().pubKeyZ32 });
    const { node, linkOf } = await started(chat);
    const caps = node["links"].get(chat.id)!.caps!;
    const records = () => publish.mock.calls.filter(([identity]) => (identity as { pubKeyZ32: string }).pubKeyZ32 === caps.address).length;
    await vi.waitFor(() => expect(records()).toBe(1));
    // Held items still being written: the stop waits for them, and no longer than that.
    const writing = new Promise<void>((resolve) => setTimeout(resolve, 1_000));
    vi.spyOn(node["hold"], "stop").mockImplementation(() => writing);
    let done = false;
    const stopping = node.shutdown().then(() => { done = true; });
    await new Promise((r) => setTimeout(r, 20));
    // The link's own stop sends its leave packet, the last word; nothing it would dial or offer next goes out.
    expect(linkOf(chat.id).stop).toHaveBeenCalledWith(true);
    // A record due again meanwhile (its content changed, past the spacing) is not published either.
    (caps as unknown as { state: { publishedAt: number } }).state.publishedAt -= 60_000;
    (linkOf(chat.id) as unknown as { setHoldSupport: () => void }).setHoldSupport = vi.fn();
    await node.setChatHold({ linkId: chat.id, enabled: true }).catch(() => {});
    await new Promise((r) => setTimeout(r, 20));
    expect(records()).toBe(1);
    expect(done, "the hold's writes are waited for").toBe(false);
    await stopping;
    nodes.splice(nodes.indexOf(node), 1);
  });

  it("stops what it waits for side by side: slow wallets, the hold and the links take as long as the slowest, not their sum", async () => {
    const chat = row({ pairedPeerKey: createIdentity().pubKeyZ32 });
    const { node, linkOf } = await started(chat);
    const slow = () => new Promise<void>((resolve) => setTimeout(resolve, 300));
    for (const kind of ["arkWallets", "barkWallets", "fedimintWallets", "sparkWallets", "usdtWallets", "lightnings", "bitcoins"] as const) {
      for (const wallet of Object.values(node[kind] as Record<string, { stop(): Promise<void> }>)) vi.spyOn(wallet, "stop").mockImplementation(slow);
    }
    vi.spyOn(node["wallet"], "stop").mockImplementation(slow);
    vi.spyOn(node["hold"], "stop").mockImplementation(slow);
    linkOf(chat.id).stop.mockImplementation(slow);
    const began = Date.now();
    await node.shutdown();
    nodes.splice(nodes.indexOf(node), 1);
    // One by one this was 17 waits of 300 ms (5 s).
    expect(Date.now() - began).toBeLessThan(1_000);
    expect(linkOf(chat.id).stop).toHaveBeenCalled();
  }, 15_000);

  it("does not wait for a native listener still starting, and dials nothing once it is up: it is closed", async () => {
    // HyperDHT takes seconds to listen on a busy machine: a daemon stopped soon after it started waited 3 to 5 s for it.
    const close = vi.fn(async () => {});
    const made = { transport: "iroh/1" as const, descriptor: { id: "ab".repeat(32), relay: "https://relay.test./", addresses: [] },
      connect: vi.fn(), close, onConnection: null, onDescriptor: null };
    const iroh = vi.fn(() => new Promise((resolve) => setTimeout(() => resolve(made), 2_000)));
    // The side that dials a native contact as soon as its listeners are up (the lower key).
    const [mine, theirs] = [createIdentity(), createIdentity()].sort((a, b) => (a.pubKeyZ32 < b.pubKeyZ32 ? -1 : 1));
    const chat = row({ seedB64: mine.seedB64, peerPubKeyZ32: theirs.pubKeyZ32, pairedPeerKey: createIdentity().pubKeyZ32, peerTransports: ["iroh/1"] });
    const { node, linkOf } = await startedWith({ nativeTransports: { "iroh/1": iroh } } as unknown as Partial<NodeOptions>, chat);
    await vi.waitFor(() => expect(iroh).toHaveBeenCalled());
    let done = false;
    const stopping = node.shutdown().then(() => { done = true; });
    await new Promise((r) => setTimeout(r, 100));
    expect(done).toBe(true);
    await vi.waitFor(() => expect(close).toHaveBeenCalled(), { timeout: 3_000 });
    // A dial after the goodbye was an offer published 3 s after it (#1452).
    expect(linkOf(chat.id).connect).not.toHaveBeenCalled();
    await stopping;
    nodes.splice(nodes.indexOf(node), 1);
  });
});

describe("the capability record of a chat (WISP 03)", () => {
  it("is published once for its content, and again when what it says changes", async () => {
    const publish = vi.spyOn(fixture, "publish");
    const chat = row({ pairedPeerKey: createIdentity().pubKeyZ32 });
    const { node, linkOf } = await started(chat);
    // Only what goes to the record's own key: the engine publishes presence and warmed invites too.
    const address = node["links"].get(chat.id)!.caps!.address;
    const records = () => publish.mock.calls.filter(([identity]) => (identity as { pubKeyZ32: string }).pubKeyZ32 === address).length;
    await vi.waitFor(() => expect(records()).toBe(1));
    await vi.waitFor(async () => expect((await saved(chat.id))?.capsState).toMatchObject({ rev: 1 }));
    node["capsChanged"](chat.id);
    await new Promise(r => setTimeout(r, 20));
    expect(records(), "nothing changed").toBe(1);
    (linkOf(chat.id) as unknown as { setHoldSupport: () => void }).setHoldSupport = vi.fn();
    // Past the spacing between two publications (CAPS_PUBLISH_SPACING_MS), as a person turning Hold on later is.
    (node["links"].get(chat.id)!.caps as unknown as { state: { publishedAt: number } }).state.publishedAt -= 60_000;
    await node.setChatHold({ linkId: chat.id, enabled: true });
    await vi.waitFor(() => expect(records()).toBe(2));
    await vi.waitFor(async () => expect((await saved(chat.id))?.capsState?.rev).toBe(2));
  });

  it("while no session is open, gives the contact's name, hold consent and ways of paying", async () => {
    const chat = row({ peerNick: "" });
    const { node, linkOf } = await started(chat);
    linkOf(chat.id).isDataLinkOpen = false;
    const said = vi.spyOn(node["hold"], "peerSaid"), methods = vi.spyOn(node["hold"], "rememberPeerMethods");
    const record = { rev: 3, issued: 1, author: createIdentity().pubKeyZ32, versions: [1], transports: ["webrtc/1"], extensions: [], descriptors: {},
      capabilities: ["chat/1", "dht-text/1", "hold/1", "payments/1", "payments-lightning/1"], name: "Bob", choice: "iroh/1" };
    node["peerCapsChanged"](chat.id, record);
    expect(node.getState().links[0].peerNick).toBe("Bob");
    // A choice the contact made meanwhile, from a record just read (WISP 100): the link tells it and dials it first.
    expect(linkOf(chat.id).learnPeerChoice).toHaveBeenCalledWith("iroh/1", true);
    expect(said).toHaveBeenCalledWith(chat.id, { peerAllows: true });
    expect(methods).toHaveBeenCalledWith(chat.id, ["lightning"]);
    // On an open session the session's own word stands.
    linkOf(chat.id).isDataLinkOpen = true;
    node["peerCapsChanged"](chat.id, { ...record, rev: 4, name: "Mallory" });
    expect(node.getState().links[0].peerNick).toBe("Bob");
  });

  it("keeps the whole name a session gave over the record's cut of it (64 bytes), and takes a new one", async () => {
    // 30 characters of CJK: 90 bytes, a name the name step takes (64 characters) but the record carries only 21 of.
    const whole = "山田花子".repeat(7) + "山田";
    const chat = row({ peerNick: whole });
    const { node, linkOf } = await started(chat);
    linkOf(chat.id).isDataLinkOpen = false;
    // The name as the record reader returns it (`CapsExchange.open` cleans it).
    const record = { rev: 3, issued: 1, author: createIdentity().pubKeyZ32, versions: [1], transports: ["webrtc/1"], extensions: [], descriptors: {},
      capabilities: ["chat/1", "dht-text/1"], name: sanitizeNick(cutToUtf8Bytes(whole, 64)) ?? "" };
    node["peerCapsChanged"](chat.id, record);
    expect(node.getState().links[0].peerNick).toBe(whole);
    expect((await saved(chat.id))?.peerNick).toBe(whole);
    // An app before 1.14 cut it by code points; the same name.
    node["peerCapsChanged"](chat.id, { ...record, rev: 4, name: sanitizeNick([...whole].slice(0, 21).join("")) ?? "" });
    expect(node.getState().links[0].peerNick).toBe(whole);
    // A name the contact changed while away is taken, a shorter start of the old one too.
    node["peerCapsChanged"](chat.id, { ...record, rev: 5, name: "山田" });
    expect(node.getState().links[0].peerNick).toBe("山田");
  });

  it("keeps the whole name when the record's cut of it ends at a space the reader trims", async () => {
    // 20 characters, an ideographic space, then the given name: the 64-byte cut ends at the space (63 bytes).
    const whole = "山田花子".repeat(5) + "　太郎さん";
    const chat = row({ peerNick: whole });
    const { node, linkOf } = await started(chat);
    linkOf(chat.id).isDataLinkOpen = false;
    const record = { rev: 3, issued: 1, author: createIdentity().pubKeyZ32, versions: [1], transports: ["webrtc/1"], extensions: [], descriptors: {},
      capabilities: ["chat/1", "dht-text/1"], name: sanitizeNick(cutToUtf8Bytes(whole, 64)) ?? "" };
    expect(record.name).toBe("山田花子".repeat(5));
    node["peerCapsChanged"](chat.id, record);
    expect(node.getState().links[0].peerNick).toBe(whole);
    expect((await saved(chat.id))?.peerNick).toBe(whole);
    // The code-point cut of an app before 1.14, as read.
    node["peerCapsChanged"](chat.id, { ...record, rev: 4, name: sanitizeNick([...whole].slice(0, 21).join("")) ?? "" });
    expect(node.getState().links[0].peerNick).toBe(whole);
  });
});

describe("files a contact sends", () => {
  async function incoming() {
    const chat = row();
    const setup = await started(chat);
    const events = setup.linkOf(chat.id).options.events;
    const announce = (id: string, size = 5, timestamp = 7) => events.onFileIncoming({ id, name: "a.txt", size, mime: "text/html", timestamp }) as FileSink | string;
    return { ...setup, chat, events, announce };
  }

  it("keeps the bytes under a local id of its own, served as something inert, and shows the transfer done", async () => {
    const { node, chat, events, announce } = await incoming();
    // The "." is outside the base64url alphabet of a local id, so no random id can contain this one by chance.
    const wire = "w.1";
    const sink = announce(wire) as FileSink;
    sink.write(bytes("hello"));
    events.onFileProgress(wire, 3, "in");
    const [file] = await vi.waitFor(async () => { const m = await db.getMessages(chat.id); expect(m).toHaveLength(1); return m.map((x) => x.file!); });
    expect(file.id).toMatch(new RegExp(`^${chat.id}-in-[A-Za-z0-9_-]{16}$`));
    expect(file.id).not.toContain(wire);
    expect(node.getState().transfers[file.id]).toMatchObject({ state: "transferring", transferred: 3 });
    await sink.close("digest-1");
    events.onFileComplete(wire, "in");
    expect(node.getState().transfers[file.id]).toMatchObject({ state: "done", transferred: 5 });
    const stored = await fileStore.get(file.id);
    expect(stored).toMatchObject({ direction: "in", wireId: wire, digest: "digest-1", metadata: { name: "a.txt", mime: "text/html" } });
    // Written to file storage as it came, never gathered whole: here IndexedDB pieces, the tests' storage.
    expect(stored!.blob).toBeUndefined();
    expect(stored!.bytes).toBe("idb");
    expect(await (await storedBlob(stored!, "application/octet-stream"))!.text()).toBe("hello");
    // Asked whether it is already here: only an exact match of what was announced says yes.
    expect(await events.onFileStored({ id: wire, name: "a.txt", size: 5, mime: "text/html", timestamp: 7 })).toBe("digest-1");
    expect(await events.onFileStored({ id: wire, name: "b.txt", size: 5, mime: "text/html", timestamp: 7 })).toBeUndefined();
    // Said done in a state, then left to its record: a view kept for each would go into every state until the next start.
    const app = node["events"] as unknown as { onState: ReturnType<typeof vi.fn> };
    await vi.waitFor(() => expect(app.onState.mock.calls.some(([s]) => s.transfers[file.id]?.state === "done")).toBe(true));
    await vi.waitFor(() => expect(node.getState().transfers[file.id]).toBeUndefined());
  });

  it("the app has a file's transfer before the message that shows it: a file still arriving never reads as gone", async () => {
    const { node, chat, announce } = await incoming();
    // The engine's own events (what the app hears), not the link's.
    const events = node["events"] as unknown as { onState: ReturnType<typeof vi.fn>; onMessages: ReturnType<typeof vi.fn> };
    // Whatever the start left to say has been said.
    await new Promise((resolve) => setTimeout(resolve, 100));
    const order: string[] = [];
    events.onState.mockImplementation((state: { transfers: Record<string, unknown> }) => {
      if (Object.keys(state.transfers).some((id) => id.startsWith(`${chat.id}-in-`))) order.push("transfer");
    });
    events.onMessages.mockImplementation((_linkId: string, messages: { file?: unknown }[]) => { if (messages.some((m) => m.file)) order.push("message"); });
    announce("w.first");
    await vi.waitFor(() => expect(order).toContain("message"));
    expect(order[0]).toBe("transfer");
  });

  it("a wire id is used once, and a contact cannot announce more than the room it has here", async () => {
    const { node, chat, events, announce } = await incoming();
    expect(typeof announce("w1")).toBe("object");
    expect(announce("w1")).toBe("duplicate file id");
    expect(announce("big", LIMITS.maxStoredIncomingBytesPerPeer)).toBe("no room for more files");
    // A transfer that failed gives its room and its id back.
    events.onFileFailed("w1", "cancelled", "in");
    expect(node["links"].get(chat.id)!.files.receivedBytes).toBe(0);
    expect(typeof announce("w1", 5, 8)).toBe("object");
    expect(node["receiveFile"]("unknown", { id: "x", name: "x", size: 1, mime: "", timestamp: 1 }), "a chat that is not there").toBe("refused");
  });

  it("two files announced at the same time each get a message of their own: no bytes without one", async () => {
    const { chat, events, announce } = await incoming();
    const first = announce("w1", 5, 9) as FileSink, second = announce("w2", 5, 9) as FileSink;
    for (const sink of [first, second]) sink.write(bytes("hello"));
    await first.close("d1"); await second.close("d2");
    events.onFileComplete("w1", "in"); events.onFileComplete("w2", "in");
    const messages = await db.getMessages(chat.id);
    expect(messages.map((m) => m.wireId).sort()).toEqual(["w1", "w2"]);
    // The first keeps the id the sender's reactions, edits and deletes name; the other has one of its own.
    expect(messages.find((m) => m.wireId === "w1")!.id).toBe("peer_9");
    expect(messages.find((m) => m.wireId === "w2")!.id).not.toBe("peer_9");
    const stored = await fileStore.listForLink(chat.id);
    expect(stored.map((f) => f.id).sort()).toEqual(messages.map((m) => m.file!.id).sort());
    // Nor does a message already there at that time take a file's place (an app whose texts are named by their time).
    await db.addMessage({ linkId: chat.id, id: "peer_11", text: "hi", sender: "peer", timestamp: 11, via: "datalink" });
    const third = announce("w3", 5, 11) as FileSink;
    third.write(bytes("hello")); await third.close("d3");
    const after = await db.getMessages(chat.id);
    expect(after.find((m) => m.id === "peer_11")!.text).toBe("hi");
    expect(after.find((m) => m.wireId === "w3")!.file!.id).toBe((await fileStore.listForLink(chat.id)).find((f) => f.wireId === "w3")!.id);
  });

  it("a file sent again after its transfer failed lands in the message it had, not in bytes of nobody's", async () => {
    const { chat, events, announce } = await incoming();
    const first = announce("w1", 5, 9) as FileSink;
    await vi.waitFor(async () => expect(await db.getMessages(chat.id)).toHaveLength(1));
    first.abort();
    events.onFileFailed("w1", "cancelled", "in");
    const again = announce("w1", 5, 9) as FileSink;
    again.write(bytes("hello")); await again.close("d1");
    events.onFileComplete("w1", "in");
    const messages = await db.getMessages(chat.id);
    expect(messages).toHaveLength(1);
    const [stored] = await fileStore.listForLink(chat.id);
    expect(messages[0].file!.id).toBe(stored.id);
  });

  it("a cancelled transfer or one whose message was deleted leaves no bytes behind", async () => {
    const { node, chat, announce } = await incoming();
    const cancelled = announce("w1", 5, 1) as FileSink;
    cancelled.write(bytes("hello"));
    cancelled.abort();
    await expect(cancelled.close()).rejects.toThrow("cancelled");
    const deleted = announce("w2", 5, 2) as FileSink;
    await vi.waitFor(async () => expect(await db.getMessages(chat.id)).toHaveLength(2));
    node.deleteMessage({ linkId: chat.id, messageId: "peer_2" });
    await expect(deleted.close()).rejects.toThrow("deleted");
    expect(await fileStore.listForLink(chat.id)).toEqual([]);
  });

  it("files received before a restart still count against the contact's room; interrupted transfers show as failed", async () => {
    const chat = row();
    await db.putLink(chat);
    const blob = new Blob([new Uint8Array(1_000)]);
    await fileStore.put({ id: `${chat.id}-in-a`, linkId: chat.id, blob, createdAt: 1, direction: "in", wireId: "a" });
    await fileStore.put({ id: `${chat.id}-legacy`, linkId: chat.id, blob, createdAt: 1 });
    await fileStore.put({ id: `${chat.id}-out-b`, linkId: chat.id, blob, createdAt: 1, direction: "out", wireId: "b", transfer: { state: "transferring", transferred: 10, size: 1_000 } });
    await db.addMessage({ linkId: chat.id, id: "peer_1", text: "📎", sender: "peer", timestamp: 1, via: "datalink", file: { id: `${chat.id}-legacy`, name: "l", size: 1_000, mime: "" } });
    const { node, linkOf } = await started();
    const live = node["links"].get(chat.id)!;
    expect(live.files.receivedBytes).toBe(2_000);
    expect([...live.files.wireIds].sort()).toEqual(["a", "b", "legacy"]);
    expect(node.getState().transfers[`${chat.id}-out-b`]).toMatchObject({ state: "failed", error: expect.stringContaining("interrupted") });
    expect(linkOf(chat.id).options.events.onFileIncoming({ id: "a", name: "x", size: 1, mime: "", timestamp: 3 })).toBe("duplicate file id");
  });

  it("files that ended before a restart carry no transfer in the state, after the session opens too; a failed one's record says how", async () => {
    // A view for each ended file went into every state the engine built: its cost grew with the chat's file history.
    const chat = row();
    await db.putLink(chat);
    const blob = new Blob([new Uint8Array(8)]);
    const record = (id: string, state: "done" | "failed") => ({ id, direction: "in" as const, file: { id, name: `${id}.bin`, size: 8, mime: "" }, state, confirmed: state === "done" ? 8 : 0, since: 1, agreed: true, ...(state === "failed" && { error: "Damaged" }) });
    await fileStore.put({ id: `${chat.id}-in-old`, linkId: chat.id, blob, createdAt: 1, direction: "in", wireId: "old", transfer: { state: "done", transferred: 8, size: 8 } });
    await fileStore.put({ id: `${chat.id}-in-w3`, linkId: chat.id, blob, createdAt: 1, direction: "in", wireId: "w3", transfer: { state: "done", transferred: 8, size: 8 }, wire3: record("w3", "done") });
    await fileStore.put({ id: `${chat.id}-in-bad`, linkId: chat.id, blob, createdAt: 1, direction: "in", wireId: "bad", transfer: { state: "failed", transferred: 0, size: 8 }, wire3: record("bad", "failed") });
    const { node, linkOf } = await started();
    linkOf(chat.id).options.events.onFilesSession!(true);
    const { transfers } = node.getState();
    expect(transfers[`${chat.id}-in-old`]).toBeUndefined();
    expect(transfers[`${chat.id}-in-w3`]).toBeUndefined();
    expect(transfers[`${chat.id}-in-bad`]).toBeUndefined();
    expect(endedFileTransfer(await fileStore.get(`${chat.id}-in-bad`))).toMatchObject({ state: "failed", error: "Damaged" });
  });

  it("asked whether it holds a file, a chat that never took it reads none of its stored files", async () => {
    const chat = row();
    await db.putLink(chat);
    const wire = { id: "a", name: "a.txt", size: 5, mime: "text/plain", timestamp: 7 };
    await fileStore.put({ id: `${chat.id}-in-a`, linkId: chat.id, blob: new Blob([bytes("hello")]), createdAt: 1, direction: "in", wireId: "a", digest: "digest-a",
      metadata: { name: wire.name, size: wire.size, mime: wire.mime, timestamp: wire.timestamp } });
    const { linkOf } = await started();
    const { onFileStored } = linkOf(chat.id).options.events;
    const stored = vi.spyOn(fileStore, "listForLink");
    // A new file, as nearly every one is: the chat knows the wire ids it holds, and this is none of them.
    expect(await onFileStored!({ ...wire, id: "new" })).toBeUndefined();
    expect(stored).not.toHaveBeenCalled();
    // One it holds is answered with its digest, when the question names the same file.
    expect(await onFileStored!(wire)).toBe("digest-a");
    expect(await onFileStored!({ ...wire, size: 6 })).toBeUndefined();
  });
});

describe("files sent to a contact", () => {
  it("streams the stored bytes and records the transfer; nothing starts twice", async () => {
    const chat = row();
    const { node, linkOf } = await started(chat);
    const file = { id: `${chat.id}-out-w1`, name: "a.txt", size: 5, mime: "text/plain" };
    await fileStore.put({ id: file.id, linkId: chat.id, blob: new Blob([bytes("hello")]), createdAt: 1, direction: "out", wireId: "w1" });
    node.sendFile({ linkId: chat.id, file, timestamp: 3 });
    node.sendFile({ linkId: chat.id, file, timestamp: 3 });
    const link = linkOf(chat.id);
    await vi.waitFor(() => expect(link.sendFile).toHaveBeenCalledOnce());
    expect(link.sendFile.mock.calls[0][0]).toEqual({ id: "w1", name: "a.txt", size: 5, mime: "text/plain", timestamp: 3 });
    await vi.waitFor(() => expect(new TextDecoder().decode(link.sent[0])).toBe("hello"));
    link.options.events.onFileProgress("w1", 5, "out");
    link.options.events.onFileComplete("w1", "out");
    expect(node.getState().transfers[file.id]).toMatchObject({ state: "done", transferred: 5 });
    expect((await db.getMessages(chat.id))[0]).toMatchObject({ id: "me_3", file: { id: file.id } });
  });

  it("a file can answer a message: the reply goes with it, stays on its row, and goes again when it is sent again", async () => {
    const chat = row();
    const { node, linkOf } = await started(chat);
    const wireId = "AbCdEfGhIjKlMnOpQrStUv";
    await db.putMessage({ linkId: chat.id, id: `peer_${wireId}`, wireId, text: "shall we?", sender: "peer", timestamp: 1 });
    const file = { id: `${chat.id}-out-w2`, name: "yes.webm", size: 5, mime: "audio/webm" };
    await fileStore.put({ id: file.id, linkId: chat.id, blob: new Blob([bytes("hello")]), createdAt: 1, direction: "out", wireId: "w2" });
    await expect(node.sendFile({ linkId: chat.id, file, timestamp: 3, replyTo: "peer_nothing" })).rejects.toThrow(/not in this chat/);
    await node.sendFile({ linkId: chat.id, file, timestamp: 3, replyTo: `peer_${wireId}` });
    const link = linkOf(chat.id);
    await vi.waitFor(() => expect(link.sendFile).toHaveBeenCalledOnce());
    expect(link.sendFile.mock.calls[0][0]).toMatchObject({ id: "w2", reply: { i: wireId, s: "shall we?", f: "recipient" } });
    await vi.waitFor(async () => expect((await db.getMessages(chat.id)).find(m => m.id === "me_3")?.replyTo)
      .toEqual({ id: wireId, snippet: "shall we?", from: "peer", messageId: `peer_${wireId}` }));
    link.options.events.onFileFailed("w2", "interrupted", "out");
    await node.sendFile({ linkId: chat.id, file, timestamp: 3 });
    await vi.waitFor(() => expect(link.sendFile).toHaveBeenCalledTimes(2));
    expect(link.sendFile.mock.calls[1][0]).toMatchObject({ id: "w2", reply: { i: wireId, s: "shall we?", f: "recipient" } });
  });

  it("waits while the chat is not live and nothing holds it, and goes when the session opens", async () => {
    const chat = row();
    const { node, linkOf } = await started(chat);
    vi.spyOn(node["desk"], "replay").mockResolvedValue();
    const link = linkOf(chat.id);
    link.isDataLinkOpen = false; link.supportsFiles = false;
    const file = { id: `${chat.id}-out-w9`, name: "a.txt", size: 5, mime: "text/plain" };
    await fileStore.put({ id: file.id, linkId: chat.id, blob: new Blob([bytes("hello")]), createdAt: 1, direction: "out", wireId: "w9" });
    node.sendFile({ linkId: chat.id, file, timestamp: 3 });
    await vi.waitFor(async () => expect((await db.getMessages(chat.id))[0]).toMatchObject({ id: "me_3", delivery: "waiting", file: { id: file.id } }));
    expect(link.sendFile).not.toHaveBeenCalled();
    expect(node.getState().transfers[file.id]).toBeUndefined();
    link.isDataLinkOpen = true; link.supportsFiles = true;
    link.options.events.onDataLinkState("open");
    await vi.waitFor(() => expect(link.sendFile).toHaveBeenCalledOnce());
    expect(link.sendFile.mock.calls[0][0]).toMatchObject({ id: "w9", name: "a.txt", timestamp: 3 });
    const [sent] = await db.getMessages(chat.id);
    expect(sent.delivery, "from now on it shows by its transfer").toBeUndefined();
  });

  it("a file still waiting for live when the app restarts keeps waiting, not an interrupted transfer, and goes when the session opens", async () => {
    // Found with two headless CLIs: a file sent to a contact who was away, then the sender's app restarted. The file
    // said "Transfer interrupted" (`file wait` failed at once) while its message still said it goes once live, and it did.
    const chat = row();
    await db.putLink(chat);
    const file = { id: `${chat.id}-out-w8`, name: "a.txt", size: 5, mime: "text/plain" };
    await fileStore.put({ id: file.id, linkId: chat.id, blob: new Blob([bytes("hello")]), createdAt: 1, direction: "out", wireId: "w8",
      transfer: { state: "transferring", transferred: 0, size: 5 } });
    await db.addMessage({ linkId: chat.id, id: "me_3", text: "📎 a.txt", sender: "me", timestamp: 3, via: "datalink", file,
      delivery: "waiting", deliveryError: "Sent when you are live." });
    const { node, linkOf } = await started();
    vi.spyOn(node["desk"], "replay").mockResolvedValue();
    expect(node.getState().transfers[file.id]).toBeUndefined();
    const link = linkOf(chat.id);
    link.options.events.onDataLinkState("open");
    await vi.waitFor(() => expect(link.sendFile).toHaveBeenCalledOnce());
    expect(link.sendFile.mock.calls[0][0]).toMatchObject({ id: "w8", name: "a.txt", timestamp: 3 });
    expect(node.getState().transfers[file.id]).toMatchObject({ state: "transferring" });
  });

  it("a waiting file for an app that takes no files fails with that reason; a cancelled one never goes", async () => {
    const chat = row();
    const { node, linkOf } = await started(chat);
    vi.spyOn(node["desk"], "replay").mockResolvedValue();
    const link = linkOf(chat.id);
    link.isDataLinkOpen = false; link.supportsFiles = false;
    const file = (n: number) => ({ id: `${chat.id}-out-f${n}`, name: `${n}.txt`, size: 1, mime: "text/plain" });
    node.sendFile({ linkId: chat.id, file: file(1), timestamp: 1 });
    node.sendFile({ linkId: chat.id, file: file(2), timestamp: 2 });
    await vi.waitFor(async () => expect(await db.getMessages(chat.id)).toHaveLength(2));
    node.deleteMessage({ linkId: chat.id, messageId: "me_2" });
    await vi.waitFor(async () => expect(await db.getMessages(chat.id)).toHaveLength(1));
    link.isDataLinkOpen = true;
    link.options.events.onDataLinkState("open");
    await vi.waitFor(async () => expect((await db.getMessages(chat.id))[0]).toMatchObject({ id: "me_1", delivery: "failed", deliveryError: "Your contact's app cannot receive files." }));
    expect(link.sendFile).not.toHaveBeenCalled();
  });

  it("a session that opens sends what waited for it by reading those messages, not the chat's whole history", async () => {
    const chat = row();
    await db.putLink(chat);
    const request = (n: number) => ({ linkId: chat.id, id: `me_${n}`, text: `⚡ Requested ${n} sats`, sender: "me" as const, timestamp: n, via: "datalink" as const,
      paymentId: `p${n}`, delivery: "waiting" as const, deliveryError: "Sent when you are live." });
    // One that waited when the app started, two written in this run (one of them deleted since).
    await db.addMessage(request(3));
    const { node, events: pages, linkOf } = await started();
    // As the CLI and the web app host it: the pages hear the rows that changed, not the whole history.
    Object.assign(pages, { onMessageChanges: vi.fn() });
    await node["storeMessage"](request(4));
    await node["storeMessage"](request(5));
    await db.deleteMessage(chat.id, "me_5");
    Object.assign(linkOf(chat.id), { supportsPayments: true });
    const history = vi.spyOn(db, "getMessages"), rows = vi.spyOn(db, "getMessage");
    await node["sendWaiting"](chat.id);
    expect(history).not.toHaveBeenCalled();
    expect(rows).toHaveBeenCalledWith(chat.id, "me_5");
    for (const id of ["me_3", "me_4"]) {
      const sent = (await db.getMessage(chat.id, id))!;
      expect(sent.delivery, id).toBeUndefined();
      expect(sent.details?.sentAt, id).toBeTypeOf("number");
    }
    // Gone: the next session has nothing to look for.
    rows.mockClear();
    await node["sendWaiting"](chat.id);
    expect(history).not.toHaveBeenCalled();
    expect(rows).not.toHaveBeenCalled();
  });

  it("fails visibly when offline, for an id not of this chat, a peer without files, or bytes that are gone", async () => {
    const chat = row(), away = row();
    const { node, linkOf } = await started(chat, away);
    node["links"].get(away.id)!.link = null;
    const failed = (id: string) => node.getState().transfers[id];
    const file = (id: string) => ({ id, name: "a", size: 1, mime: "" });
    // Refused before anything starts: the transfer says so, and the call rejects with the same reason.
    await expect(node.sendFile({ linkId: away.id, file: file(`${away.id}-out-1`), timestamp: 1 })).rejects.toThrow("You are offline");
    expect(failed(`${away.id}-out-1`)).toMatchObject({ state: "failed", error: "You are offline" });
    await expect(node.sendFile({ linkId: chat.id, file: file("someone-elses-file"), timestamp: 1 })).rejects.toThrow("Invalid file id");
    expect(failed("someone-elses-file")).toMatchObject({ state: "failed", error: "Invalid file id" });
    node.sendFile({ linkId: chat.id, file: file(`${chat.id}-out-gone`), timestamp: 2 });
    await vi.waitFor(() => expect(failed(`${chat.id}-out-gone`)).toMatchObject({ state: "failed", error: "The file is gone" }));
    linkOf(chat.id).supportsFiles = false;
    await expect(node.sendFile({ linkId: chat.id, file: file(`${chat.id}-out-2`), timestamp: 3 })).rejects.toThrow("updated peer");
    expect(failed(`${chat.id}-out-2`)).toMatchObject({ state: "failed", error: expect.stringContaining("updated peer") });
  });
});

describe("text in a chat", () => {
  it("a paired chat keeps the message before it goes out, and hands it to the outbox", async () => {
    const chat = row();
    const { node, linkOf } = await started(chat);
    expect(await node.sendMessage({ linkId: chat.id, text: "  hi  ", timestamp: 4 })).toEqual({ error: null, messageId: expect.stringMatching(/^me_/) });
    const [message] = await db.getMessages(chat.id);
    expect(message).toMatchObject({ text: "hi", sender: "me", via: "datalink" });
    expect(linkOf(chat.id).sendMessage).toHaveBeenCalledWith("hi", 4, message.wireId);
    linkOf(chat.id).validateText.mockReturnValueOnce("Payment tokens are not text" as never);
    expect(await node.sendMessage({ linkId: chat.id, text: "cashuA" })).toMatchObject({ error: "Payment tokens are not text", refused: true });
    expect(await db.getMessages(chat.id)).toHaveLength(1);
  });

  it("a text within 16 KiB whose frame passes the contact's frame limit once encoded is refused before it is kept", async () => {
    const chat = row();
    const { node, linkOf } = await started(chat);
    // 16,384 UTF-8 bytes of control characters: six characters each in the frame's JSON, past the 60 K a session takes.
    const controls = `j1 ${"\u0001".repeat(16_381)}`;
    expect(await node.sendMessage({ linkId: chat.id, text: controls, timestamp: 4 }))
      .toEqual({ error: "Message too long once encoded. Shorten it or send it as a file.", refused: true });
    expect(await db.getMessages(chat.id)).toEqual([]);
    expect(linkOf(chat.id).sendMessage).not.toHaveBeenCalled();
    // As many quotes (two characters each) fit, and go.
    expect(await node.sendMessage({ linkId: chat.id, text: "\"".repeat(16_384), timestamp: 5 })).toEqual({ error: null, messageId: expect.stringMatching(/^me_/) });
  });

  it("the receipt of a message I sent reads that message, not the chat's whole history", async () => {
    const chat = row();
    const { node, events: pages, linkOf } = await started(chat);
    // As the CLI and the web app host it: the pages hear the rows that changed, not the whole history.
    Object.assign(pages, { onMessageChanges: vi.fn() });
    const { messageId } = await node.sendMessage({ linkId: chat.id, text: "hi", timestamp: 4 });
    const sent = (await db.getMessage(chat.id, messageId!))!;
    await db.patchMessage(chat.id, sent.id, () => ({ edit: { seq: 1, at: 5, pending: true } }));
    const { events } = linkOf(chat.id).options;
    const history = vi.spyOn(db, "getMessages");
    const fileReads = vi.spyOn(db, "getFileMessages");
    const flush = vi.spyOn(EditQueue.prototype, "flush").mockResolvedValue();
    await events.onMessageReceipt(sent.wireId!);
    expect((await db.getMessage(chat.id, sent.id))?.delivery).toBe("delivered");
    expect(history).not.toHaveBeenCalled();
    expect(fileReads).not.toHaveBeenCalled();
    // Its edit waited for this receipt: it goes now.
    expect(flush).toHaveBeenCalledOnce();
    // An id no message of mine has (a file's offer or an edit said on the DHT floor) is looked up via the file index, never whole history.
    await events.onMessageReceipt("floor-id");
    expect(history).not.toHaveBeenCalled();
    expect(fileReads).toHaveBeenCalledWith(chat.id);
    fileReads.mockRestore();
    history.mockRestore();
  });

  it("forty texts asked for at once, as a bot's workers do, read the rows on their way, not the chat's whole history", async () => {
    const chat = row();
    const { node, events: pages, linkOf } = await started(chat);
    // As the CLI and the web app host it: the pages hear the rows that changed, not the whole history.
    Object.assign(pages, { onMessageChanges: vi.fn() });
    await node.sendMessage({ linkId: chat.id, text: "first", timestamp: 1 });
    const history = vi.spyOn(db, "getMessages");
    const texts =Array.from({ length: 40 }, (_, i) => `m${i}`);
    const sends = await Promise.all(texts.map((text, i) => node.sendMessage({ linkId: chat.id, text, timestamp: 2 + i })));
    expect(sends.every(sent => sent.error === null)).toBe(true);
    // Past the sixteenth on its way (or awaiting its receipt), each one's turn read the history.
    expect(history).not.toHaveBeenCalled();
    expect(linkOf(chat.id).sendMessage.mock.calls.map(([text]) => text)).toEqual(["first", ...texts]);
  });

  it("a receipt for a file said on the DHT floor finds it without reading the chat's whole history again", async () => {
    const chat = row();
    const { node, events: pages, linkOf } = await started(chat);
    // As the CLI and the web app host it: the pages hear the rows that changed, not the whole history.
    Object.assign(pages, { onMessageChanges: vi.fn() });
    const link = linkOf(chat.id), { events } = link.options;
    const waiting = (wireId: string, at: number, fileOnFloor?: "sent") => ({ linkId: chat.id, id: `me_${at}`, text: "a.txt", sender: "me" as const, timestamp: at, via: "datalink" as const,
      delivery: "waiting" as const, file: { id: `${chat.id}-out-${wireId}`, name: "a.txt", size: 1, mime: "text/plain" }, ...(fileOnFloor && { fileOnFloor }) });
    const seen = { fileOnFloor: "seen", deliveryError: "Your contact sees it. The file goes when you are live." };
    // Said on the floor in an earlier run: the chat's history is where it is found, once.
    await db.addMessage(waiting("w1", 1, "sent"));
    // The first id no message of mine has: the outbox, the edits and the floor's files each learn what waits, once.
    await events.onMessageReceipt("an-edit-on-the-floor");
    const history = vi.spyOn(db, "getMessages");
    await events.onMessageReceipt(dhtFileId("w1"));
    expect(await db.getMessage(chat.id, "me_1")).toMatchObject(seen);
    // Said on the floor in this run: known from the moment it is said.
    await db.addMessage(waiting("w2", 2));
    Object.assign(link, { isDataLinkOpen: false, fileAnnounceError: () => null, announceFile: vi.fn(async () => null), dhtPendingId: dhtFileId("w2") });
    await node["sayFileOnFloor"](node["links"].get(chat.id)!, (await db.getMessage(chat.id, "me_2"))!);
    expect((await db.getMessage(chat.id, "me_2"))?.fileOnFloor).toBe("sent");
    await events.onMessageReceipt(dhtFileId("w2"));
    expect(await db.getMessage(chat.id, "me_2")).toMatchObject(seen);
    // A receipt that names no file of mine changes nothing, and reads nothing.
    await events.onMessageReceipt(dhtFileId("w3"));
    expect(history).not.toHaveBeenCalled();
  });

  // covers: chat.dht.files
  /**
   * A waiting file's offer goes on the DHT floor while the chat is not live (WISP 403 § Files), and Cancel sending comes
   * while it is being said there (a relay publication: hundreds of ms or more). The delete read a row that did not say
   * `fileOnFloor` yet and withdrew nothing: no `pf-abort` ever went, and the contact's bubble waited a week for the file
   * instead of saying it was cancelled. `back`: when the publication ends, after the cancel.
   */
  async function cancelOnFloor(back: "once the row is gone" | "at once" | "a moment later" | "said before the cancel") {
    const chat = row();
    const { node, linkOf } = await started(chat);
    vi.spyOn(node["desk"], "replay").mockResolvedValue();
    const link = linkOf(chat.id), wireId = `floor${crypto.randomUUID().slice(0, 8)}`, messageId = "me_7";
    const gone = async () => !(await db.getMessage(chat.id, messageId));
    const cancel = () => node.deleteMessage({ linkId: chat.id, messageId });
    const announceFile = vi.fn(async (offer: { wireId: string }) => {
      if (back !== "said before the cancel") {
        cancel();
        if (back === "once the row is gone") await vi.waitFor(async () => expect(await gone()).toBe(true));
        if (back === "a moment later") await new Promise((resolve) => setTimeout(resolve, 20));
      }
      Object.assign(link, { dhtPendingId: dhtFileId(offer.wireId) });
      return null;
    });
    const settleDht = vi.fn(async () => {}), sendFilesFrame = vi.fn(() => true);
    // Away: the file waits for the live link, and its offer goes on the floor meanwhile.
    Object.assign(link, { isDataLinkOpen: false, supportsFiles: false, fileAnnounceError: () => null, announceFile, settleDht, sendFilesFrame });
    node.sendFile({ linkId: chat.id, file: { id: `${chat.id}-out-${wireId}`, name: "a.txt", size: 1, mime: "text/plain" }, timestamp: 7 });
    await vi.waitFor(async () => expect((await db.getMessage(chat.id, messageId))?.delivery).toBe("waiting"));
    // A text written after it: the outbox looks at what waits, and the file's offer goes on the floor first (`sendWaitingFile`).
    void node.sendMessage({ linkId: chat.id, text: "after it", timestamp: 8 });
    await vi.waitFor(async () => expect((await db.getMessages(chat.id)).filter((m) => m.delivery === "waiting")).toHaveLength(2));
    // A read of the mailbox (the contact is away): the outbox looks at what waits.
    link.options.events.onDhtDelivery({ peerMode: "dht" } as never);
    await vi.waitFor(() => expect(announceFile).toHaveBeenCalledOnce());
    if (back === "said before the cancel") {
      await vi.waitFor(async () => expect((await db.getMessage(chat.id, messageId))?.fileOnFloor).toBe("sent"));
      cancel();
    }
    await vi.waitFor(async () => expect(await gone()).toBe(true));
    // Whatever was going to happen to it has happened by now.
    await new Promise((resolve) => setTimeout(resolve, 100));
    // Withdrawn: a new envelope without it takes its place on the floor (not only settled there), and the chat keeps
    // its id for the next session.
    expect(link.withdrawDht).toHaveBeenCalledWith(dhtFileId(wireId));
    expect(settleDht).not.toHaveBeenCalled();
    expect((await saved(chat.id))?.withdrawnFiles).toEqual([wireId]);
    expect(await gone()).toBe(true);
    expect((await saved(chat.id))?.deletedIds).toContain(messageId);
    // The next session that carries files tells the contact's bubble it was cancelled ("Cancelled by the sender").
    link.isDataLinkOpen = true;
    link.options.events.onFilesSession(true);
    expect(sendFilesFrame).toHaveBeenCalledWith({ t: "pf-abort", id: wireId });
    await vi.waitFor(async () => expect((await saved(chat.id))?.withdrawnFiles).toBeUndefined());
    expect(link.sendFile).not.toHaveBeenCalled();
  }

  for (const [run, back] of (["once the row is gone", "at once", "a moment later"] as const).entries()) {
    it(`Cancel sending while a waiting file's offer is being said on the DHT floor withdraws it, as one cancelled after (run ${run + 1}: it ends ${back})`, async () => {
      await cancelOnFloor(back);
    });
  }

  it("Cancel sending once a waiting file's offer was said on the DHT floor withdraws it", async () => {
    await cancelOnFloor("said before the cancel");
  });

  /**
   * A one-shot CLI ends with its answer. `deleteMessage` answers before its work is done, and a waiting file's delete
   * withdraws its offer from the floor before its row goes: the one-shot left in between, so the message stayed and its
   * offer went when the contact came back. `deleteMessageNow` answers once the row is gone.
   */
  it("deleteMessageNow answers once a waiting file said on the DHT floor is gone and withdrawn", async () => {
    const chat = row();
    const { node, linkOf } = await started(chat);
    const link = linkOf(chat.id), wireId = "floorslow", messageId = "me_5";
    let withdraw = () => {};
    link.withdrawDht.mockImplementation(() => new Promise<void>((resolve) => { withdraw = resolve; }));
    await db.addMessage({ linkId: chat.id, id: messageId, text: "📎 a.txt", sender: "me", timestamp: 5, via: "datalink", delivery: "waiting", fileOnFloor: "sent",
      file: { id: `${chat.id}-out-${wireId}`, name: "a.txt", size: 1, mime: "text/plain" } });
    let answered = false;
    const answer = node.deleteMessageNow({ linkId: chat.id, messageId }).then((result) => { answered = true; return result; });
    await vi.waitFor(() => expect(link.withdrawDht).toHaveBeenCalledWith(dhtFileId(wireId)));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(answered).toBe(false);
    withdraw();
    expect(await answer).toEqual({ everyone: false });
    expect(await db.getMessage(chat.id, messageId)).toBeUndefined();
    expect((await saved(chat.id))?.withdrawnFiles).toEqual([wireId]);
  });

  /**
   * Delete for everyone while a waiting file's offer is being said on the DHT floor (its publication takes seconds, the
   * moment right after sending a wrong file): the delete read a row with no `fileOnFloor` yet and took the file for one
   * that never left, so no removal went, and the contact's chat kept its bubble and name as "Cancelled by the sender".
   */
  it("Delete for everyone while a waiting file's offer is being said on the DHT floor sends its removal", async () => {
    const chat = row();
    const { node, linkOf } = await started(chat);
    vi.spyOn(node["desk"], "replay").mockResolvedValue();
    const link = linkOf(chat.id), wireId = `floor${crypto.randomUUID().slice(0, 8)}`, messageId = "me_7";
    let removed: Promise<unknown> | undefined;
    const announceFile = vi.fn(async (offer: { wireId: string }) => {
      removed = node.removeMessage({ linkId: chat.id, messageId });
      await removed;
      Object.assign(link, { dhtPendingId: dhtFileId(offer.wireId) });
      return null;
    });
    Object.assign(link, { isDataLinkOpen: false, supportsFiles: false, fileAnnounceError: () => null, announceFile, settleDht: vi.fn(async () => {}), sendFilesFrame: vi.fn(() => true) });
    node.sendFile({ linkId: chat.id, file: { id: `${chat.id}-out-${wireId}`, name: "a.txt", size: 1, mime: "text/plain" }, timestamp: 7 });
    await vi.waitFor(async () => expect((await db.getMessage(chat.id, messageId))?.delivery).toBe("waiting"));
    void node.sendMessage({ linkId: chat.id, text: "after it", timestamp: 8 });
    await vi.waitFor(async () => expect((await db.getMessages(chat.id)).filter((m) => m.delivery === "waiting")).toHaveLength(2));
    link.options.events.onDhtDelivery({ peerMode: "dht" } as never);
    await vi.waitFor(() => expect(announceFile).toHaveBeenCalledOnce());
    expect(await removed).toEqual({ error: null });
    await vi.waitFor(async () => expect(await db.getMessage(chat.id, messageId)).toBeUndefined());
    // Its removal goes to the contact once live, as for one deleted for everyone after its offer was said.
    expect(node.removalPending({ linkId: chat.id, messageId })).toBe(true);
    expect((await saved(chat.id))?.removals?.map((r) => r.wireId)).toEqual([wireId]);
  });

  // covers: groups.files
  it("a group edge's waiting file deleted while the session waits for the member's capabilities stays gone and never goes", async () => {
    const { node } = await started();
    const { groupId } = await node.createGroup({ name: "Friends", profile: "mesh" });
    const state = (await db.getGroups()).find((g) => g.id === groupId)!.state;
    const edgeId = await openEdge(node, state, createIdentity().pubKeyZ32);
    const edge = links.filter((l) => l.options.params.id === edgeId).at(-1)!;
    const file = { id: `${edgeId}-out-e1`, name: "a.txt", size: 1, mime: "text/plain" };
    await db.addMessage({ linkId: edgeId, id: "me_9", text: "📎 a.txt", sender: "me", timestamp: 9, via: "datalink", file, delivery: "waiting", deliveryError: "Sent when you are live." });
    Object.assign(edge, { isDataLinkOpen: true });
    const engine = GhostlyNode as unknown as { takesFiles: (link: unknown) => boolean; largeFilesAgreed: (link: unknown) => Promise<boolean> };
    // Deleted here while the session asks the member's capabilities; it takes files once they come.
    let asked = false;
    vi.spyOn(engine, "takesFiles").mockImplementation(() => asked);
    const agreed = vi.spyOn(engine, "largeFilesAgreed").mockImplementation(async () => {
      if (!asked) await db.deleteMessage(edgeId, "me_9");
      asked = true;
      return true;
    });
    await node["sendWaiting"](edgeId);
    expect(agreed).toHaveBeenCalled();
    // Never written back as sent, and its transfer never began.
    expect(await db.getMessage(edgeId, "me_9")).toBeUndefined();
    expect(node.getState().transfers[file.id]).toBeUndefined();
    expect(edge.sendFile).not.toHaveBeenCalled();
  });

  // covers: chat.link-preview.wire
  it("a link preview is kept with the message and goes with it; one of a link the text lacks is dropped", async () => {
    const chat = row();
    const { node, linkOf } = await started(chat);
    const preview = { u: "https://news.example/a", t: "A story" };
    expect(await node.sendMessage({ linkId: chat.id, text: "see https://news.example/a?utm_source=x", timestamp: 5, preview })).toEqual({ error: null, messageId: expect.stringMatching(/^me_/) });
    const [message] = await db.getMessages(chat.id);
    expect(message.preview).toEqual(preview);
    expect(linkOf(chat.id).sendMessage).toHaveBeenCalledWith("see https://news.example/a?utm_source=x", 5, message.wireId, preview);
    expect(await node.sendMessage({ linkId: chat.id, text: "no link here", timestamp: 6, preview })).toEqual({ error: null, messageId: expect.stringMatching(/^me_/) });
    const second = (await db.getMessages(chat.id)).find(m => m.text === "no link here")!;
    expect(second.preview).toBeUndefined();
    expect(linkOf(chat.id).sendMessage).toHaveBeenLastCalledWith("no link here", 6, second.wireId);
  });

  it("a legacy chat refuses what the DHT cannot carry before keeping it, and a delivered message moves the read mark", async () => {
    const chat = row({ profile: undefined, participationSeed: undefined });
    const { node, linkOf } = await started(chat);
    const link = linkOf(chat.id);
    link.isDataLinkOpen = false;
    expect(await node.sendMessage({ linkId: chat.id, text: "x".repeat(600) })).toMatchObject({ refused: true });
    expect(await db.getMessages(chat.id)).toEqual([]);
    link.isDataLinkOpen = true;
    expect(await node.sendMessage({ linkId: chat.id, text: "x".repeat(600), timestamp: 9 })).toEqual({ error: null, messageId: expect.stringMatching(/^me_/) });
    expect(node.getState().links[0].peerAck).toBe(9);
    expect((await db.getMessages(chat.id))[0]).toMatchObject({ id: "me_9", via: "datalink" });
  });

  it("a legacy chat's read mark never goes back: the contact's record still carrying an older acknowledgement leaves a delivered text delivered", async () => {
    const chat = row({ profile: undefined, participationSeed: undefined });
    const { node, linkOf } = await started(chat);
    const link = linkOf(chat.id);
    link.options.events.onPeerAck(1000);
    link.isDataLinkOpen = true;
    await node.sendMessage({ linkId: chat.id, text: "hi", timestamp: 5000 });
    expect(node.getState().links[0].peerAck).toBe(5000);
    link.options.events.onPeerAck(1000);
    expect(node.getState().links[0].peerAck).toBe(5000);
    link.options.events.onPeerAck(6000);
    expect(node.getState().links[0].peerAck).toBe(6000);
  });

  it("for an away contact that allows it, a text is held in storage, and never above the held-text limit", async () => {
    const chat = row();
    const { node, linkOf } = await started(chat);
    linkOf(chat.id).isDataLinkOpen = false;
    vi.spyOn(node["hold"], "canHold").mockReturnValue(true);
    const hold = vi.spyOn(node["hold"], "hold").mockResolvedValue();
    expect((await node.sendMessage({ linkId: chat.id, text: "x".repeat(70_000) })).error).toContain("16384");
    expect(await node.sendMessage({ linkId: chat.id, text: "later", timestamp: 3 })).toEqual({ error: null, messageId: expect.stringMatching(/^me_/) });
    expect((await db.getMessages(chat.id))[0]).toMatchObject({ text: "later", via: "hold", delivery: "sending" });
    expect(hold).toHaveBeenCalledWith(chat.id, expect.objectContaining({ kind: "text", timestamp: 3 }));
    expect(node.getState().links[0]).toMatchObject({ textDelivery: "hold", canSendText: true });
    await expect(node.sendPayment({ linkId: chat.id, amount: 1, timestamp: 1 })).rejects.toThrow("not held");
  });
});

describe("an away contact", () => {
  async function away() {
    const chat = row();
    const setup = await started(chat);
    setup.linkOf(chat.id).isDataLinkOpen = false;
    setup.linkOf(chat.id).supportsFiles = false;
    vi.spyOn(setup.node["hold"], "canHold").mockReturnValue(true);
    const hold = vi.spyOn(setup.node["hold"], "hold").mockResolvedValue();
    return { ...setup, chat, hold };
  }

  it("a held message that was dropped is held again under the same message", async () => {
    const { node, chat, hold } = await away();
    vi.spyOn(node["hold"], "retry").mockResolvedValue(false);
    await db.addMessage({ linkId: chat.id, id: "me_w9", wireId: "w9", text: "later", sender: "me", timestamp: 4, via: "hold", delivery: "failed" });
    await node.retryMessage({ linkId: chat.id, messageId: "me_w9" });
    expect((await db.getMessages(chat.id))[0].delivery).toBe("sending");
    expect(hold).toHaveBeenCalledWith(chat.id, { kind: "text", id: "w9", messageId: "me_w9", bytes: 5, timestamp: 4 });
  });

  it("sealing a held text, retrying it and opening its details read that message, not the chat's whole history", async () => {
    const { node, events: pages, chat, hold } = await away();
    // As the CLI and the web app host it: the pages hear the rows that changed, not the whole history.
    Object.assign(pages, { onMessageChanges: vi.fn() });
    vi.spyOn(node["hold"], "retry").mockResolvedValue(false);
    await db.addMessage({ linkId: chat.id, id: "me_w8", wireId: "w8", text: "before", sender: "me", timestamp: 3, via: "datalink", delivery: "delivered" });
    await db.addMessage({ linkId: chat.id, id: "me_w9", wireId: "w9", text: "later", sender: "me", timestamp: 4, via: "hold", delivery: "failed", forwarded: 2 });
    const host = node["hold"]["host"] as { text(linkId: string, messageId: string): Promise<string | null>; reply(linkId: string, messageId: string): Promise<unknown>; forwarded(linkId: string, messageId: string): Promise<number | undefined> };
    const history = vi.spyOn(db, "getMessages");
    // What the hold asks for when it seals the text: the text, what it answers, how far it was forwarded.
    expect(await host.text(chat.id, "me_w9")).toBe("later");
    expect(await host.text(chat.id, "me_gone")).toBeNull();
    expect(await host.reply(chat.id, "me_w9")).toBeUndefined();
    expect(await host.forwarded(chat.id, "me_w9")).toBe(2);
    await node.retryMessage({ linkId: chat.id, messageId: "me_w9" });
    expect(hold).toHaveBeenCalledWith(chat.id, { kind: "text", id: "w9", messageId: "me_w9", bytes: 5, timestamp: 4 });
    expect(await node.messageDetails({ linkId: chat.id, messageId: "me_w9" })).toMatchObject({ message: { id: "me_w9", kind: "text", via: "hold" } });
    expect(await node.messageDetails({ linkId: chat.id, messageId: "me_gone" })).toBeNull();
    expect(history).not.toHaveBeenCalled();
  });

  it("a file waits in storage for the contact, within the size of one held item; a larger one waits for live", async () => {
    const { node, chat, hold } = await away();
    const big = { id: `${chat.id}-out-big`, name: "big", size: 64 * 1024 * 1024, mime: "" };
    node.sendFile({ linkId: chat.id, file: big, timestamp: 1 });
    await vi.waitFor(async () => expect((await db.getMessages(chat.id)).find((m) => m.id === "me_1")).toMatchObject({ delivery: "waiting", file: { id: big.id } }));
    expect(hold).not.toHaveBeenCalled();
    await db.deleteMessage(chat.id, "me_1");
    const small = { id: `${chat.id}-out-w1`, name: "small", size: 3, mime: "" };
    node.sendFile({ linkId: chat.id, file: small, timestamp: 2 });
    await vi.waitFor(() => expect(hold).toHaveBeenCalledWith(chat.id, { kind: "file", id: "w1", messageId: "me_2", ref: small.id, bytes: 3, timestamp: 2 }));
    expect((await db.getMessages(chat.id))[0]).toMatchObject({ via: "hold", delivery: "sending", file: { id: small.id } });
    // Once picked up, the transfer shows done.
    const host = node["hold"]["host"] as { delivery(linkId: string, messageId: string, state: string): Promise<void> };
    await host.delivery(chat.id, "me_2", "held");
    expect(node.getState().transfers[small.id]).toMatchObject({ state: "done", transferred: 3 });
  });

  it("a video whose poster would carry its bundle past one held item waits for live; the same file without one is held", async () => {
    // The 4 KiB a bundle keeps for its header covers a name and a reply, not a video's poster (up to 12 KiB, ~16 KiB as
    // base64url): a video just under the limit was held, sealed past one bundle and failed "at most 8 MB".
    const { node, chat, hold } = await away();
    const size = HOLD_LIMITS.maxBundleBytes - 8192;
    const video = { duration: 1000, width: 320, height: 240, poster: "A".repeat(16_384) };
    const clip = { id: `${chat.id}-out-v1`, name: "clip.mp4", size, mime: "video/mp4", video };
    node.sendFile({ linkId: chat.id, file: clip, timestamp: 1 });
    await vi.waitFor(async () => expect((await db.getMessages(chat.id)).find((m) => m.id === "me_1")).toMatchObject({ delivery: "waiting", file: { id: clip.id } }));
    expect(hold).not.toHaveBeenCalled();
    const plain = { id: `${chat.id}-out-v2`, name: "clip.mp4", size, mime: "video/mp4" };
    node.sendFile({ linkId: chat.id, file: plain, timestamp: 2 });
    await vi.waitFor(() => expect(hold).toHaveBeenCalledWith(chat.id, expect.objectContaining({ kind: "file", messageId: "me_2", ref: plain.id, bytes: size })));
  });

  it.each(["held", "delivered"] as const)("a file %s through storage still reads as sent after the app restarts, not as an interrupted transfer", async (delivery) => {
    // A voice message sent to a contact who was away: its record kept the "transferring" the app wrote when it was picked,
    // so after a restart it said "Transfer interrupted. Retry when connected." though storage held it or it had arrived.
    const { node, chat } = await away();
    const file = { id: `${chat.id}-out-w5`, name: "voice.webm", size: 5, mime: "audio/webm" };
    await fileStore.put({ id: file.id, linkId: chat.id, blob: new Blob([bytes("hello")]), createdAt: 1, direction: "out", wireId: "w5",
      transfer: { state: "transferring", transferred: 0, size: 5 } });
    node.sendFile({ linkId: chat.id, file, timestamp: 5 });
    await vi.waitFor(async () => expect((await db.getMessages(chat.id))[0]).toMatchObject({ via: "hold", file: { id: file.id } }));
    const host = node["hold"]["host"] as { delivery(linkId: string, messageId: string, state: string): Promise<void> };
    await host.delivery(chat.id, "me_5", delivery);
    expect((await fileStore.get(file.id))?.transfer).toMatchObject({ state: "done", transferred: 5 });
    await node.shutdown();
    const { node: again } = await started();
    expect(again.getState().transfers[file.id]?.state ?? "done").toBe("done");
  });

  it("a held file kept before its delivery wrote its record (an earlier version) reads as sent after a restart", async () => {
    const chat = row();
    await db.putLink(chat);
    const file = { id: `${chat.id}-out-w6`, name: "voice.webm", size: 5, mime: "audio/webm" };
    await fileStore.put({ id: file.id, linkId: chat.id, blob: new Blob([bytes("hello")]), createdAt: 1, direction: "out", wireId: "w6",
      transfer: { state: "transferring", transferred: 0, size: 5 } });
    await db.addMessage({ linkId: chat.id, id: "me_6", text: "🎤", sender: "me", timestamp: 6, via: "hold", file, delivery: "delivered" });
    const { node } = await started();
    expect(node.getState().transfers[file.id]).toBeUndefined();
  });

  it("reconnecting needs the engine online", async () => {
    const chat = row();
    const { node, linkOf } = await started(chat);
    await node.connect({ linkId: chat.id });
    expect(linkOf(chat.id).connect).toHaveBeenCalledOnce();
    await expect(node.connect({ linkId: "missing" })).rejects.toThrow("Go online before reconnecting");
  });

  it("reconnecting dials at once where WebRTC can carry the chat, beside a native listener still starting; a native-only chat waits for it", async () => {
    // Iroh's relay out of reach: its listener takes 10 s to give up. Reconnect waited for it before it dialed.
    vi.stubGlobal("RTCPeerConnection", class {});
    const starting: (() => void)[] = [];
    const made = () => ({ transport: "iroh/1" as const, descriptor: { id: "ab".repeat(32), relay: "https://relay.test./", addresses: [] },
      connect: vi.fn(), close: vi.fn(async () => {}), onConnection: null, onDescriptor: null });
    const iroh = vi.fn(() => new Promise((resolve) => { starting.push(() => resolve(made())); }));
    const both = row({ pairedPeerKey: createIdentity().pubKeyZ32, peerTransports: ["webrtc/1", "iroh/1"] });
    const native = row({ pairedPeerKey: createIdentity().pubKeyZ32, peerTransports: ["iroh/1"] });
    const pinned = row({ pairedPeerKey: createIdentity().pubKeyZ32, peerTransports: ["webrtc/1", "iroh/1"], preferredTransport: "iroh/1", transportFallback: false });
    try {
      const { node, linkOf } = await startedWith({ nativeTransports: { "iroh/1": iroh } } as unknown as Partial<NodeOptions>, both, native, pinned);
      for (const chat of [both, native, pinned]) linkOf(chat.id).availableTransports = ["webrtc/1"];
      const began = Date.now();
      await node.connect({ linkId: both.id });
      expect(Date.now() - began).toBeLessThan(500);
      expect(linkOf(both.id).connect).toHaveBeenCalledOnce();
      // Nothing to dial without the listener: these wait for it, as before.
      const waiting = [node.connect({ linkId: native.id }), node.connect({ linkId: pinned.id })];
      await new Promise((r) => setTimeout(r, 50));
      expect(linkOf(native.id).connect).not.toHaveBeenCalled();
      expect(linkOf(pinned.id).connect).not.toHaveBeenCalled();
      // The listeners come up, one after another in Iroh's queue: then they dial.
      await vi.waitFor(() => { for (const start of starting.splice(0)) start(); expect(linkOf(pinned.id).connect).toHaveBeenCalled(); }, { timeout: 3_000 });
      await Promise.all(waiting);
      // (The engine also dials a native contact itself once its listener is up, as the lower key.)
      expect(linkOf(native.id).connect).toHaveBeenCalled();
    } finally { vi.unstubAllGlobals(); }
  });
});

describe("a 1:1 session that opens", () => {
  // Each open of a session read the chat's whole history three times beside what it sent: the outbox's look twice (the
  // link says it is open, and that it switched transport) and the edit queue's relearning, with nothing to send again.
  const WIRE_OLD = "o".repeat(22);
  async function chatWithHistory(rows = 300) {
    const chat = row();
    await db.putLink(chat);
    for (let i = 0; i < rows; i++) await db.putMessage({ linkId: chat.id, id: `peer_${i}`, text: `hello ${i}`, sender: "peer", timestamp: 1_000 + i, via: "datalink" });
    await db.putMessage({ linkId: chat.id, id: `me_${WIRE_OLD}`, wireId: WIRE_OLD, text: "old", sender: "me", timestamp: 900, via: "datalink", delivery: "delivered" });
    return chat;
  }
  /** The recorded link, live or not, with edits as the real one takes them: only on a live session. */
  function wire(link: Recorded, open: boolean) {
    Object.assign(link, { isDataLinkOpen: open, supportsEdits: open });
    (link as unknown as { sendEdit: ReturnType<typeof vi.fn> }).sendEdit ??= vi.fn(() => link.isDataLinkOpen ? null : "Not live");
    return (link as unknown as { sendEdit: ReturnType<typeof vi.fn> }).sendEdit;
  }
  /** A session opens as GhostLink says so: its data link is open, then the transport it settled on. */
  function opens(link: Recorded) {
    wire(link, true);
    link.options.events.onDataLinkState("open");
    link.options.events.onTransportSwitched("webrtc/1", "iroh/1");
  }
  function closes(link: Recorded) {
    wire(link, false);
    link.options.events.onDataLinkState("idle");
  }
  const settle = () => new Promise(resolve => setTimeout(resolve, 150));
  /** The chat's whole-history reads while `run` goes and what it started settles. */
  async function historyReads(linkId: string, run: () => unknown): Promise<number> {
    const whole = vi.spyOn(db, "getMessages");
    try {
      await run();
      await settle();
      return whole.mock.calls.filter(([id]) => id === linkId).length;
    } finally { whole.mockRestore(); }
  }
  const wires = (link: Recorded) => link.sendMessage.mock.calls.map(call => call[2] as string);
  /** An engine with these chats, hosted as the CLI and the web app host it: the pages hear the rows that changed, not the whole history. */
  async function hosted(...chats: StoredLink[]) {
    const setup = await started(...chats);
    Object.assign(setup.events, { onMessageChanges: vi.fn() });
    vi.spyOn(setup.node["desk"], "replay").mockResolvedValue();
    return setup;
  }

  it("with nothing to send again, a session that opens reads none of the chat's history", async () => {
    const chat = await chatWithHistory();
    const { linkOf } = await hosted(chat);
    const link = linkOf(chat.id);
    // The run's first session: the edit queue learns once what waits in the chat.
    const first = await historyReads(chat.id, () => opens(link));
    for (let n = 0; n < 3; n++) {
      closes(link);
      await settle();
      expect.soft(await historyReads(chat.id, () => opens(link)), `whole-history reads at reconnect ${n + 1}`).toBe(0);
    }
    expect.soft(first).toBeLessThanOrEqual(1);
    expect(link.sendMessage).not.toHaveBeenCalled();
  });

  it("a text awaiting its receipt goes again on the new transport, and what waited while away goes when the session opens, without a whole-history read", async () => {
    const chat = await chatWithHistory();
    const { node, linkOf } = await hosted(chat);
    const link = linkOf(chat.id);
    const sendEdit = wire(link, true);
    await historyReads(chat.id, () => opens(link));
    // Sent, no receipt: a transport switch sends it again at once, under the same id.
    const awaiting = await node.sendMessage({ linkId: chat.id, text: "are you there?" });
    await vi.waitFor(async () => expect((await db.getMessage(chat.id, awaiting.messageId!))?.delivery).toBe("sent"));
    const awaitingWire = (await db.getMessage(chat.id, awaiting.messageId!))!.wireId!;
    expect.soft(await historyReads(chat.id, () => link.options.events.onTransportSwitched("iroh/1", "hyperdht/1")), "whole-history reads at a switch").toBe(0);
    await vi.waitFor(() => expect(wires(link)).toEqual([awaitingWire, awaitingWire]));
    // The contact goes away: a text written meanwhile waits, and so does an edit.
    closes(link);
    await vi.waitFor(async () => expect((await db.getMessage(chat.id, awaiting.messageId!))?.delivery).toBe("queued"));
    const away = await node.sendMessage({ linkId: chat.id, text: "written while you were away" });
    await vi.waitFor(async () => expect((await db.getMessage(chat.id, away.messageId!))?.delivery).toBe("waiting"));
    expect(await node.editMessage({ linkId: chat.id, messageId: `me_${WIRE_OLD}`, text: "old, edited" })).toMatchObject({ error: null });
    await settle();
    expect(sendEdit).not.toHaveBeenCalledWith(expect.objectContaining({ m: "old, edited" }), expect.anything());
    const awayWire = (await db.getMessage(chat.id, away.messageId!))!.wireId!;
    // Back: oldest first, then the edit.
    expect.soft(await historyReads(chat.id, () => opens(link)), "whole-history reads at the reopen").toBe(0);
    await vi.waitFor(() => expect(wires(link).slice(2)).toEqual([awaitingWire, awayWire]));
    await vi.waitFor(() => expect(sendEdit).toHaveBeenCalledWith(expect.objectContaining({ id: WIRE_OLD, m: "old, edited" }), expect.anything()));
  });

  it("after a restart, what was queued, unconfirmed or edited while away goes when the session opens", async () => {
    const chat = await chatWithHistory();
    const first = await hosted(chat);
    const link = first.linkOf(chat.id);
    wire(link, true);
    const unconfirmed = await first.node.sendMessage({ linkId: chat.id, text: "no receipt" });
    await vi.waitFor(async () => expect((await db.getMessage(chat.id, unconfirmed.messageId!))?.delivery).toBe("sent"));
    closes(link);
    const away = await first.node.sendMessage({ linkId: chat.id, text: "written while you were away" });
    await vi.waitFor(async () => expect((await db.getMessage(chat.id, away.messageId!))?.delivery).toBe("waiting"));
    expect(await first.node.editMessage({ linkId: chat.id, messageId: `me_${WIRE_OLD}`, text: "old, edited" })).toMatchObject({ error: null });
    const [unconfirmedWire, awayWire] = await Promise.all([unconfirmed, away].map(async sent => (await db.getMessage(chat.id, sent.messageId!))!.wireId!));
    await first.node.shutdown();
    nodes.splice(nodes.indexOf(first.node), 1);
    links.length = 0;

    const again = await hosted();
    const back = again.linkOf(chat.id);
    const sendEdit = wire(back, false);
    // The edit queue and the outbox both have what the start read: the first open reads no history.
    expect.soft(await historyReads(chat.id, () => opens(back)), "whole-history reads at the first open after a restart").toBe(0);
    await vi.waitFor(() => expect(wires(back)).toEqual([unconfirmedWire, awayWire]));
    await vi.waitFor(() => expect(sendEdit).toHaveBeenCalledWith(expect.objectContaining({ id: WIRE_OLD, m: "old, edited" }), expect.anything()));
    closes(back);
    await settle();
    expect.soft(await historyReads(chat.id, () => opens(back)), "whole-history reads at the next open").toBe(0);
  });

  // Delete chat said nothing of a removal still on its way: the chat's row took it with it, and the contact kept the
  // message for good. The chat's view counts them, so the app can say so before the chat goes.
  it("a removal of mine on its way is counted in the chat's view until it goes, and not before one is made", async () => {
    const chat = await chatWithHistory(0);
    const { node, linkOf, events } = await hosted(chat);
    const link = linkOf(chat.id);
    closes(link);
    // As the app last heard it: the state the engine pushed, not one read anew.
    const view = () => events.onState.mock.calls.map(([state]) => (state as EngineState).links?.find((l) => l.id === chat.id)).findLast(Boolean);
    expect(view()?.removalsPending).toBeUndefined();
    expect(await node.removeMessage({ linkId: chat.id, messageId: `me_${WIRE_OLD}` })).toMatchObject({ error: null });
    await vi.waitFor(() => expect(view()?.removalsPending).toBe(1));
    // Back: the removal goes, and once the contact has it, the count goes too.
    const sendEdit = wire(link, true);
    opens(link);
    await vi.waitFor(() => expect(sendEdit).toHaveBeenCalledWith(expect.objectContaining({ id: WIRE_OLD }), expect.anything()));
    expect(view()?.removalsPending).toBe(1);
    const { e } = sendEdit.mock.calls.at(-1)![0] as { e: number };
    link.options.events.onEditReceipt!(WIRE_OLD, e);
    await vi.waitFor(() => expect(view()?.removalsPending).toBeUndefined());
  });

  it("from the start to its first session open, the chat's history is hydrated via bounded pages with zero whole-history reads", async () => {
    const chat = await chatWithHistory();
    const whole = vi.spyOn(db, "getMessages");
    const pages = vi.spyOn(db, "getMessagePage");
    try {
      const { linkOf } = await hosted(chat);
      const startPages = pages.mock.calls.filter(([id]) => id === chat.id).length;
      expect(startPages).toBeGreaterThan(0);
      opens(linkOf(chat.id));
      await settle();
      // The start's bounded read seeds what a session open needs: what waits to go, cards due, and my edits on their way.
      expect(whole.mock.calls.filter(([id]) => id === chat.id)).toHaveLength(0);
      expect(pages.mock.calls.filter(([id]) => id === chat.id)).toHaveLength(startPages);
    } finally { pages.mockRestore(); whole.mockRestore(); }
  });

  it("after a restart, my edit and my removal on their way go when the session opens, found from the start's read", async () => {
    const chat = await chatWithHistory();
    const WIRE_GONE = "g".repeat(22);
    await db.putMessage({ linkId: chat.id, id: `me_${WIRE_GONE}`, wireId: WIRE_GONE, text: "to delete", sender: "me", timestamp: 950, via: "datalink", delivery: "delivered" });
    const first = await hosted(chat);
    closes(first.linkOf(chat.id));
    expect(await first.node.editMessage({ linkId: chat.id, messageId: `me_${WIRE_OLD}`, text: "old, edited" })).toMatchObject({ error: null });
    expect(await first.node.removeMessage({ linkId: chat.id, messageId: `me_${WIRE_GONE}` })).toMatchObject({ error: null });
    await settle();
    await first.node.shutdown();
    nodes.splice(nodes.indexOf(first.node), 1);
    links.length = 0;

    const whole = vi.spyOn(db, "getMessages");
    try {
      const again = await hosted();
      const back = again.linkOf(chat.id);
      const sendEdit = wire(back, false);
      opens(back);
      await vi.waitFor(() => expect(sendEdit).toHaveBeenCalledWith(expect.objectContaining({ id: WIRE_OLD, m: "old, edited" }), expect.anything()));
      await vi.waitFor(() => expect(sendEdit).toHaveBeenCalledWith(expect.objectContaining({ id: WIRE_GONE, rm: true }), expect.anything()));
      await settle();
      expect(whole.mock.calls.filter(([id]) => id === chat.id), "whole-history reads from the start to the session open").toHaveLength(0);
    } finally { whole.mockRestore(); }
  });

  it("an edit made after the start, before the session opens, goes when it opens", async () => {
    const chat = await chatWithHistory();
    const whole = vi.spyOn(db, "getMessages");
    try {
      const { node, linkOf } = await hosted(chat);
      const link = linkOf(chat.id);
      const sendEdit = wire(link, false);
      expect(await node.editMessage({ linkId: chat.id, messageId: `me_${WIRE_OLD}`, text: "edited before the session" })).toMatchObject({ error: null });
      await settle();
      expect(sendEdit).not.toHaveBeenCalled();
      opens(link);
      await vi.waitFor(() => expect(sendEdit).toHaveBeenCalledWith(expect.objectContaining({ id: WIRE_OLD, m: "edited before the session" }), expect.anything()));
      await settle();
      expect(whole.mock.calls.filter(([id]) => id === chat.id)).toHaveLength(0);
    } finally { whole.mockRestore(); }
  });

  it("a chat added during the run, which the start never read, learns its edits on their way from one read of its history", async () => {
    const { node, linkOf } = await hosted();
    const { linkId } = await node.ensureLink({ ...createLink().mine, profile: "paired-chat/1" });
    const link = linkOf(linkId);
    const sendEdit = wire(link, false);
    // An edit on its way the queue was never told of (written by another run of the profile): the history has it.
    await db.putMessage({ linkId, id: `me_${WIRE_OLD}`, wireId: WIRE_OLD, text: "edited elsewhere", sender: "me", timestamp: 900, via: "datalink", delivery: "delivered",
      edit: { seq: 1, at: Date.now(), history: [], pending: true } });
    // Its other lookups read it lazily too (what waits to go, cards due); the edit queue's is one read.
    const read = db.getMessages.bind(db), byQueue: string[] = [];
    const whole = vi.spyOn(db, "getMessages").mockImplementation((...args) => {
      if (args[0] === linkId && /EditQueue/.test(new Error().stack ?? "")) byQueue.push(args[0]);
      return read(...args);
    });
    try {
      opens(link);
      await vi.waitFor(() => expect(sendEdit).toHaveBeenCalledWith(expect.objectContaining({ id: WIRE_OLD, m: "edited elsewhere" }), expect.anything()));
      closes(link);
      await settle();
      opens(link);
      await settle();
      expect(byQueue, "the edit queue's whole-history reads in the run").toHaveLength(1);
    } finally { whole.mockRestore(); }
  });
});

describe("what arrives from held storage", () => {
  it("a held file lands once, its bytes before its message, and not in a chat that deleted it", async () => {
    const chat = row({ deletedIds: ["peer_gone"] });
    const { node } = await started(chat);
    const host = node["hold"]["host"] as { receiveFile(linkId: string, wire: object, bytes: Uint8Array, digest: string): Promise<string | null> };
    const wire = (wireId: string) => ({ wireId, name: "h.txt", size: 4, mime: "text/plain", timestamp: 5 });
    expect(await host.receiveFile("unknown", wire("a"), bytes("held"), "d")).toBe("unknown chat");
    expect(await host.receiveFile(chat.id, wire("gone"), bytes("held"), "d")).toBeNull();
    expect(await fileStore.listForLink(chat.id)).toEqual([]);
    expect(await host.receiveFile(chat.id, wire("a"), bytes("held"), "d")).toBeNull();
    expect(await host.receiveFile(chat.id, wire("a"), bytes("held"), "d")).toBe("duplicate file id");
    const [message] = await db.getMessages(chat.id);
    expect(message).toMatchObject({ id: "peer_a", via: "hold" });
    const stored = await fileStore.get(message.file!.id);
    expect(stored).toMatchObject({ direction: "in", digest: "d" });
    // In file storage as every other file, not a Blob in its record: the CLI keeps the files store in memory, and in
    // its snapshot, so 60 held pictures took a daemon from 172 to 650 MB.
    expect(stored!.blob).toBeUndefined();
    expect(stored!.bytes).toBe("idb");
    expect(await (await storedBlob(stored!, "text/plain"))!.text()).toBe("held");
  });

  it("a held file counts against the same per-contact budget as files taken live, files/3 ones included", async () => {
    const chat = row();
    const { node } = await started(chat);
    const host = node["hold"]["host"] as { receiveFile(linkId: string, wire: object, bytes: Uint8Array, digest: string): Promise<string | null> };
    const MiB = 1024 * 1024;
    const wire = (wireId: string) => ({ wireId, name: "h.bin", size: 8 * MiB, mime: "application/octet-stream", timestamp: 5 });
    // 495 MiB of files/3 files taken without asking: the file desk counts them, not the chat's received bytes.
    const taken = vi.spyOn(node["fileDesk"], "autoTaken").mockReturnValue(495 * MiB);
    expect(await host.receiveFile(chat.id, wire("over"), bytes("held"), "d")).toBe("no room for more files");
    expect(await db.getMessages(chat.id)).toEqual([]);
    taken.mockReturnValue(0);
    expect(await host.receiveFile(chat.id, wire("room"), bytes("held"), "d")).toBeNull();
  });

  it("a held file, received or sent, says done in one state and then leaves the states: a device up for days carries none", async () => {
    const chat = row();
    const { node, events } = await started(chat);
    const host = node["hold"]["host"] as {
      receiveFile(linkId: string, wire: object, bytes: Uint8Array, digest: string): Promise<string | null>;
      delivery(linkId: string, messageId: string, state: string): Promise<void>;
    };
    const said = new Set<string>();
    events.onState.mockImplementation((state: { transfers: Record<string, { state: string }> }) => {
      for (const [id, transfer] of Object.entries(state.transfers)) if (transfer.state === "done") said.add(id);
    });
    for (let i = 0; i < 20; i++) expect(await host.receiveFile(chat.id, { wireId: `v${i}`, name: "v.ogg", size: 4, mime: "audio/ogg", timestamp: 10 + i }, bytes("held"), "d")).toBeNull();
    const sent = { id: `${chat.id}-out-s1`, name: "s.txt", size: 3, mime: "text/plain" };
    await fileStore.put({ id: sent.id, linkId: chat.id, blob: new Blob(["abc"]), createdAt: 1, direction: "out", wireId: "s1",
      metadata: { name: sent.name, size: 3, mime: sent.mime, timestamp: 1 }, transfer: { state: "transferring", transferred: 0, size: 3 } });
    await db.addMessage({ linkId: chat.id, id: "me_1", text: "s.txt", sender: "me", timestamp: 1, via: "hold", delivery: "sending", file: sent });
    await host.delivery(chat.id, "me_1", "held");
    await host.delivery(chat.id, "me_1", "delivered");
    const files = (await db.getMessages(chat.id)).flatMap((m) => m.file ? [m.file.id] : []);
    expect(files).toHaveLength(21);
    // Each said done once (the CLI's `file.done`, the bubble's pop), then left to its record.
    await vi.waitFor(() => expect([...said]).toEqual(expect.arrayContaining(files)));
    await vi.waitFor(() => expect(Object.keys(node.getState().transfers)).toEqual([]));
    // The sent file's record says it arrived: `file wait` reads it so once the view is gone, and so does the next start.
    expect((await fileStore.get(sent.id))!.transfer).toMatchObject({ state: "done", transferred: 3 });
  });
});

describe("private groups through the engine", () => {
  it("refuses a nameless group, an invitation to a contact that is not paired, and joining while offline", async () => {
    const legacy = row({ profile: undefined, participationSeed: undefined });
    const { node } = await started(legacy);
    await expect(node.createGroup({ name: "   " })).rejects.toThrow("Give the group a name");
    // A name a group cannot have is refused, as a rename refuses it: it was cut at 48 without a word.
    await expect(node.createGroup({ name: "x".repeat(65), profile: "mesh" })).rejects.toThrow("A group's name is 1 to 64 characters on one line");
    // A new line is a space, and 64 characters fit.
    const { groupId } = await node.createGroup({ name: " Book\nclub ", profile: "mesh" });
    expect(node.getState().groups.find(g => g.id === groupId)?.name).toBe("Book club");
    const long = await node.createGroup({ name: "y".repeat(64), profile: "mesh" });
    expect(node.getState().groups.find(g => g.id === long.groupId)?.name).toBe("y".repeat(64));
    expect(() => node.inviteToGroup({ groupId: "g", linkId: legacy.id })).toThrow("Invite a paired contact");
    await expect(node.joinGroupByLink({ link: 42 as never })).rejects.toThrow("not a link to a group");
    await node.updateSettings({ settings: { online: false } });
    await expect(node.joinGroupByLink({ link: "ghostly://group" })).rejects.toThrow("Go online");
    expect(await node.sendGroupMessage({ groupId: "g", text: 1 as never })).toEqual({ error: "Nothing to send" });
  });

  it("invites no contact whose chat stopped on a key change", async () => {
    const contact = row();
    const { node } = await started(contact);
    const { groupId } = await node.createGroup({ name: "Friends", profile: "mesh" });
    node["links"].get(contact.id)!.pairing = { status: "error", keyMismatch: true, error: "This chat stopped: your contact's key changed." } as never;
    expect(() => node.inviteToGroup({ groupId, linkId: contact.id })).toThrow("This chat stopped: your contact's key changed.");
    expect((await db.getGroups()).find((g) => g.id === groupId)?.invited).toBeUndefined();
  });

  it("a group's edge is a link the engine runs, pinned to the member, never shown or exported as a chat", async () => {
    const { node } = await started();
    const { groupId } = await node.createGroup({ name: "  Friends  ", profile: "mesh" });
    const state = (await db.getGroups()).find((g) => g.id === groupId)!.state;
    const member = createIdentity().pubKeyZ32;
    const edgeId = await openEdge(node, state,member);
    expect(await openEdge(node, state,member)).toBe(edgeId);
    expect(node.getState().links).toEqual([]);
    expect(node.exportLinks()).toEqual([]);
    const edge = links.find((l) => l.options.params.id === edgeId)!;
    await expect(edge.options.pairing.pinPeer(createIdentity().pubKeyZ32)).rejects.toThrow("Not the member");
    await expect(edge.options.pairing.pinPeer(member)).resolves.toBeUndefined();
    edge.options.events.onPresence({ online: true, lastPacketAt: 1, services: null, nick: "Carol" });
    const host = node["groups"]["host"] as { edgeNick(id: string): string | undefined; closeEdge(id: string): Promise<void>; edges(g: string): Map<string, string> };
    expect(host.edgeNick(edgeId)).toBe("Carol");
    expect(host.edges(groupId)).toEqual(new Map([[member, edgeId]]));
    await host.closeEdge(edgeId);
    expect(edge.stop).toHaveBeenCalledWith(true);
    expect(await saved(edgeId)).toBeUndefined();
  });

  it("an edge live when the app quit is dialled at once when it starts again; one that dropped before is not", async () => {
    // An app with WebRTC: the edge resumes on it.
    vi.stubGlobal("RTCPeerConnection", class {});
    onTestFinished(() => { vi.unstubAllGlobals(); });
    const { node } = await started();
    // A community: its edges are kept as the app starts (a private group's to keys not in its roster go at once).
    const { groupId } = await node.createGroup({ name: "Plaza" });
    const state = (await db.getGroups()).find((g) => g.id === groupId)!.community;
    const [kept, dropped] = [createIdentity().pubKeyZ32, createIdentity().pubKeyZ32];
    const keptId = await openEdge(node, state,kept), droppedId = await openEdge(node, state,dropped);
    const edge = (id: string) => links.filter((l) => l.options.params.id === id).at(-1)!;
    expect(edge(keptId).options.resume).toBeUndefined();
    // Both sessions open; one drops while the app runs (the member went away), then the app quits with the other up.
    for (const id of [keptId, droppedId]) edge(id).options.events.onGroupsSupport(true);
    await vi.waitFor(async () => expect((await saved(keptId))?.edgeLive).toBe(true));
    edge(droppedId).options.events.onGroupsSupport(false);
    await vi.waitFor(async () => expect((await saved(droppedId))?.edgeLive).toBeFalsy());
    // The member of a dropped edge is back once it published since the drop (the community waits longer for it then).
    const host = node["groups"]["host"] as { linkBack(id: string): boolean };
    const { events } = edge(droppedId).options;
    events.onDataLinkState("open"); events.onDataLinkState("idle");
    const dropAt = Date.now();
    events.onPresence({ online: true, lastPacketAt: dropAt - 5_000, services: [] });
    expect(host.linkBack(droppedId)).toBe(false);
    events.onPresence({ online: true, lastPacketAt: dropAt + 1_000, services: [] });
    expect(host.linkBack(droppedId)).toBe(true);
    const stopping = node.shutdown();
    // Its links ending as the app quits say nothing about the next run.
    edge(keptId).options.events.onGroupsSupport(false);
    await stopping;
    nodes.splice(nodes.indexOf(node), 1);
    expect((await saved(keptId))?.edgeLive).toBe(true);
    const before = links.length;
    await started();
    expect(links.length).toBeGreaterThan(before);
    expect([keptId, droppedId].map(id => edge(id).options.resume)).toEqual(["webrtc/1", undefined]);
  });

  it("an edge back up after a restart keeps that session's start, so the next restart does not answer an offer from before it", async () => {
    vi.stubGlobal("RTCPeerConnection", class {});
    onTestFinished(() => { vi.unstubAllGlobals(); });
    let { node } = await started();
    const { groupId } = await node.createGroup({ name: "Plaza" });
    const state = (await db.getGroups()).find((g) => g.id === groupId)!.community;
    const edgeId = await openEdge(node, state,createIdentity().pubKeyZ32);
    const edge = () => links.filter((l) => l.options.params.id === edgeId).at(-1)!;
    const restart = async () => {
      await node.shutdown();
      nodes.splice(nodes.indexOf(node), 1);
      ({ node } = await started());
    };
    edge().options.events.onGroupsSupport(true);
    await vi.waitFor(async () => expect((await saved(edgeId))?.edgeLiveSince).toBeTypeOf("number"));
    const first = (await saved(edgeId))!.edgeLiveSince!;
    await restart();
    expect(edge().options.resumeFloor).toBe(first);
    // The member answers the resumed dial (or this app its offer): a session of this run, which began later.
    await new Promise((resolve) => setTimeout(resolve, 5));
    edge().options.events.onGroupsSupport(true);
    await vi.waitFor(async () => expect((await saved(edgeId))?.edgeLiveSince).toBeGreaterThan(first));
    const second = (await saved(edgeId))!.edgeLiveSince!;
    // The same session said again changes nothing.
    edge().options.events.onGroupsSupport(true);
    await restart();
    // An offer the member made for that session, before it began, is not answered when the app is back again.
    expect(edge().options.resumeFloor).toBe(second);
    expect(edge().options.resume).toBe("webrtc/1");
  });

  it("an edge's link counts a member never seen from when the edge was made, not from each start, as a chat's does", async () => {
    // Counted from each start, an edge to a member away for a day (no packet at the relays) was read every 4 s for the
    // first ten minutes of every start, as an invite just sent: 16 such members of a group asked the relays for 240 a minute.
    const { node } = await started();
    const { groupId } = await node.createGroup({ name: "Plaza" });
    const state = (await db.getGroups()).find((g) => g.id === groupId)!.community;
    const edgeId = await openEdge(node, state, createIdentity().pubKeyZ32);
    const edge = () => links.filter((l) => l.options.params.id === edgeId).at(-1)!;
    // Made just now (a member just admitted): its join is still awaited.
    expect(edge().options.madeAt).toBe((await saved(edgeId))!.createdAt);
    // Made a month ago: after a restart, nothing is awaited.
    const monthAgo = Date.now() - 30 * 86_400_000;
    await db.putLink({ ...(await saved(edgeId))!, createdAt: monthAgo });
    await node.shutdown();
    nodes.splice(nodes.indexOf(node), 1);
    await started();
    expect(edge().options.madeAt).toBe(monthAgo);
  });

  // covers: groups.native-links
  describe("native transports on a group's links (WISP 902 § Transports)", () => {
    const endpoint = () => ({ transport: "iroh/1" as const, descriptor: { id: "ab".repeat(32), relay: "https://relay.test./", addresses: [] },
      connect: vi.fn(), close: vi.fn(async () => {}), onConnection: null, onDescriptor: null });
    /** An engine running Iroh as the Desktop does (the host's own adapter). */
    async function nativeEngine() {
      const iroh = vi.fn(async () => endpoint());
      const events = { onState: vi.fn(), onMessages: vi.fn(), onCallSignal: vi.fn(), onAttention: vi.fn() };
      const node = new GhostlyNode(events, { automaticWallets: false, transport: fixture, nativeTransports: { "iroh/1": iroh } });
      nodes.push(node);
      await node.start();
      return { node, iroh };
    }
    const edgeOf = (id: string) => links.filter((l) => l.options.params.id === id).at(-1)!;

    it("an edge whose listener failed to start (Iroh's relay out of reach) starts it again on a later tick, and at once when the network is back", async () => {
      const { node, iroh } = await nativeEngine();
      iroh.mockRejectedValueOnce(new Error("Iroh relay unreachable"));
      const { groupId } = await node.createGroup({ name: "Plaza" });
      const state = (await db.getGroups()).find((g) => g.id === groupId)!.community;
      const edgeId = await openEdge(node, state,createIdentity().pubKeyZ32);
      await vi.waitFor(() => expect(node["links"].get(edgeId)?.transportErrors?.["iroh/1"]).toBe("Iroh relay unreachable"));
      // The next tick before the wait is over: nothing yet.
      node["retryNative"]();
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(iroh).toHaveBeenCalledOnce();
      // One retry period later, the tick starts it again, and the edge has it.
      const now = Date.now();
      const clock = vi.spyOn(Date, "now").mockReturnValue(now + 16_000);
      onTestFinished(() => { clock.mockRestore(); });
      node["retryNative"]();
      await vi.waitFor(() => expect(edgeOf(edgeId).registerEndpoint).toHaveBeenCalledOnce());
      expect(iroh).toHaveBeenCalledTimes(2);
      expect(node["links"].get(edgeId)?.transportErrors?.["iroh/1"]).toBeUndefined();
      // Failed again (the network went down once more): the network coming back starts it at the next tick.
      edgeOf(edgeId).availableTransports = ["webrtc/1"];
      iroh.mockRejectedValueOnce(new Error("Iroh relay unreachable"));
      node["nativeFailed"].clear();
      void node["ensureNativeEndpoints"](edgeId);
      await vi.waitFor(() => expect(node["nativeFailed"].has(edgeId)).toBe(true));
      node.wake({ network: true });
      node["retryNative"]();
      await vi.waitFor(() => expect(edgeOf(edgeId).registerEndpoint).toHaveBeenCalledTimes(2));
    });

    it("an app with WebRTC takes an endpoint on an edge only once the member's packet says it has none, and again after a restart", async () => {
      vi.stubGlobal("RTCPeerConnection", class {});
      onTestFinished(() => { vi.unstubAllGlobals(); });
      const { node, iroh } = await nativeEngine();
      expect(node.getState().transport.groupLinks).toBeUndefined();
      const { groupId } = await node.createGroup({ name: "Plaza" });
      const state = (await db.getGroups()).find((g) => g.id === groupId)!.community;
      const edgeId = await openEdge(node, state,createIdentity().pubKeyZ32);
      expect(edgeOf(edgeId).options.packetTransports).toBe(true);
      // Two apps with WebRTC: no endpoint, as before.
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(iroh).not.toHaveBeenCalled();
      // The member's app has none (a Linux Desktop): this side starts Iroh for that edge, and keeps what it said.
      const descriptors = { "iroh/1": { id: "cd".repeat(32), relay: null, addresses: [], relayed: true } };
      edgeOf(edgeId).options.events.onPacketTransports(["iroh/1", "hyperdht/1"], descriptors);
      await vi.waitFor(() => expect(edgeOf(edgeId).registerEndpoint).toHaveBeenCalledTimes(1));
      expect(iroh).toHaveBeenCalledTimes(1);
      await vi.waitFor(async () => expect((await saved(edgeId))?.peerTransports).toEqual(["iroh/1", "hyperdht/1"]));
      // Started again, with the edge live when it quit: Iroh at once, the member dialled how it said, resumed on Iroh.
      await db.patchLink(edgeId, { edgeLive: true, edgeLiveSince: Date.now() });
      await node.shutdown();
      nodes.splice(nodes.indexOf(node), 1);
      const again = await nativeEngine();
      await vi.waitFor(() => expect(again.iroh).toHaveBeenCalledTimes(1));
      expect(edgeOf(edgeId).options.native).toMatchObject({ peerTransports: ["iroh/1", "hyperdht/1"], peerDescriptors: descriptors });
      expect(edgeOf(edgeId).options.resume).toBe("iroh/1");
    });

    it("an app with no WebRTC takes an endpoint on every edge at once, and can make groups", async () => {
      const { node, iroh } = await nativeEngine();
      expect(node.getState().transport).toMatchObject({ webrtc: false });
      expect(node.getState().transport.groupLinks).toBeUndefined();
      const { groupId } = await node.createGroup({ name: "Penguins" });
      const state = (await db.getGroups()).find((g) => g.id === groupId)!.community;
      const edgeId = await openEdge(node, state,createIdentity().pubKeyZ32);
      await vi.waitFor(() => expect(edgeOf(edgeId).registerEndpoint).toHaveBeenCalledTimes(1));
      expect(iroh).toHaveBeenCalled();
    });

    it("an edge whose WebRTC connects nothing goes on over a native transport, as on an app with no WebRTC; one that connects stays as it is", async () => {
      // A member behind a VPN or a firewall: both apps have WebRTC, so the edge ran nothing else, and never went live.
      vi.stubGlobal("RTCPeerConnection", class {});
      onTestFinished(() => { vi.unstubAllGlobals(); });
      const { node, iroh } = await nativeEngine();
      const { groupId } = await node.createGroup({ name: "Plaza" });
      const state = (await db.getGroups()).find((g) => g.id === groupId)!.community;
      const blocked = await openEdge(node, state,createIdentity().pubKeyZ32);
      const fine = await openEdge(node, state,createIdentity().pubKeyZ32);
      await node["nativeQueue"];
      expect(iroh).not.toHaveBeenCalled();
      const first = edgeOf(blocked), other = edgeOf(fine);
      expect(first.options.rtcAvailable).toBe(true);

      other.options.events.onDirectEvidence("open");
      first.options.events.onDirectEvidence("no-path");
      await vi.waitFor(() => expect(edgeOf(blocked)).not.toBe(first));
      // No goodbye: the member must not take the restart for a leave.
      expect(first.stop).toHaveBeenCalledWith(false);
      const again = edgeOf(blocked);
      expect(again.options.rtcAvailable).toBe(false);
      await vi.waitFor(() => expect(again.registerEndpoint).toHaveBeenCalledOnce());
      expect(iroh).toHaveBeenCalledOnce();
      // The edge that connects keeps WebRTC, and takes no listener.
      expect(edgeOf(fine)).toBe(other);
      expect(other.registerEndpoint).not.toHaveBeenCalled();
      // Said again (the old link's last words, a later attempt): nothing more happens.
      first.options.events.onDirectEvidence("no-public");
      again.options.events.onDirectEvidence("no-path");
      await node["nativeQueue"];
      expect(edgeOf(blocked)).toBe(again);
      expect(iroh).toHaveBeenCalledOnce();
    });

    // A web member already in the group, its VPN on: each edge's offer is answered and connects nothing. The edge waited
    // for ICE to give up (15 s in Chromium, 90 s where the connection never says `failed`) before it went native, and the
    // member's group messages waited all that while, where its 1:1 chats went on over Iroh's relay in seconds (2026-10-16).
    it("an edge on the web whose answered offer connects nothing goes on over Iroh's relay at once, not when ICE gives up", async () => {
      vi.stubGlobal("RTCPeerConnection", class {});
      onTestFinished(() => { vi.unstubAllGlobals(); });
      irohWeb.start.mockImplementation(async () => endpoint());
      const events = { onState: vi.fn(), onMessages: vi.fn(), onCallSignal: vi.fn(), onAttention: vi.fn() };
      const node = new GhostlyNode(events, { automaticWallets: false, transport: fixture, irohWeb: true });
      nodes.push(node);
      await node.start();
      const { groupId } = await node.createGroup({ name: "Plaza" });
      const state = (await db.getGroups()).find((g) => g.id === groupId)!.community;
      const stalled = await openEdge(node, state, createIdentity().pubKeyZ32);
      await node["nativeQueue"];
      const first = edgeOf(stalled);
      expect(first.options.rtcAvailable).toBe(true);
      expect(irohWeb.start).not.toHaveBeenCalled();
      first.options.events.onRtcStalled();
      await vi.waitFor(() => expect(edgeOf(stalled)).not.toBe(first));
      // No goodbye: the member must not take the restart for a leave.
      expect(first.stop).toHaveBeenCalledWith(false);
      const again = edgeOf(stalled);
      expect(again.options.rtcAvailable).toBe(false);
      await vi.waitFor(() => expect(again.registerEndpoint).toHaveBeenCalledOnce());
      expect(irohWeb.start).toHaveBeenCalledOnce();
      // A stall is no evidence about this device's network: the notice stays as it was.
      expect(node.getState().transport.directBlocked).toBeUndefined();
    });

    // A member whose app quit in the middle of the attempt (one-shot CLI commands while its daemon was down) looked like a
    // network that blocks: its edge stayed native for this whole run, and past 4 such edges members stayed unreachable.
    it("an edge gone native tries WebRTC again once its member is seen online after a packet said it was gone, not while it stays online", async () => {
      vi.stubGlobal("RTCPeerConnection", class {});
      onTestFinished(() => { vi.unstubAllGlobals(); });
      const { node, iroh } = await nativeEngine();
      const { groupId } = await node.createGroup({ name: "Plaza" });
      const state = (await db.getGroups()).find((g) => g.id === groupId)!.community;
      const edgeId = await openEdge(node, state, createIdentity().pubKeyZ32);
      const presence = (online: boolean, at: number) => ({ online, lastPacketAt: at, services: online ? [] : null });
      const first = edgeOf(edgeId);
      first.options.events.onDirectEvidence("no-path");
      await vi.waitFor(() => expect(edgeOf(edgeId)).not.toBe(first));
      const native = edgeOf(edgeId);
      expect(native.options.rtcAvailable).toBe(false);
      await vi.waitFor(() => expect(native.registerEndpoint).toHaveBeenCalledOnce());
      // Online all along (a network that really blocks): the edge stays native, whatever packets it publishes.
      native.options.events.onPresence(presence(true, 1));
      native.options.events.onPresence(presence(true, 2));
      await node["nativeQueue"];
      expect(edgeOf(edgeId)).toBe(native);
      // Gone (its goodbye, or a packet gone stale), and back: WebRTC again, no native endpoint, and no goodbye.
      native.options.events.onPresence(presence(false, 3));
      expect(edgeOf(edgeId)).toBe(native);
      native.options.events.onPresence(presence(true, 4));
      await vi.waitFor(() => expect(edgeOf(edgeId)).not.toBe(native));
      expect(native.stop).toHaveBeenCalledWith(false);
      const back = edgeOf(edgeId);
      expect(back.options.rtcAvailable).toBe(true);
      // It ran an endpoint there: its packet says it has WebRTC again, and the member's app goes back to it.
      expect(back.options.packetTransportsSaid).toBe(true);
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(back.registerEndpoint).not.toHaveBeenCalled();
      // A network that really blocks: one more failed attempt, and native again.
      back.options.events.onDirectEvidence("no-path");
      await vi.waitFor(() => expect(edgeOf(edgeId)).not.toBe(back));
      expect(edgeOf(edgeId).options.rtcAvailable).toBe(false);
      await vi.waitFor(() => expect(edgeOf(edgeId).registerEndpoint).toHaveBeenCalledOnce());
      expect(iroh).toHaveBeenCalledTimes(2);
    });

    // A member on a VPN, in a group, the VPN turned on with the edges live: every WebRTC connection closed and none came
    // back. The edges this side offers on said so (`no-path`) and went native; one it answers on said nothing, and stayed
    // on WebRTC, down, while the member's 1:1 chats went on over Iroh's relay (2026-10-16).
    it("an open edge whose WebRTC died goes on over a native transport once this device's attempts say its network blocks direct connections", async () => {
      vi.stubGlobal("RTCPeerConnection", class {});
      onTestFinished(() => { vi.unstubAllGlobals(); });
      const { node, iroh } = await nativeEngine();
      const { groupId } = await node.createGroup({ name: "Plaza" });
      const state = (await db.getGroups()).find((g) => g.id === groupId)!.community;
      const offered: string[] = [];
      for (let i = 0; i < 3; i++) offered.push(await openEdge(node, state, createIdentity().pubKeyZ32));
      const answered = await openEdge(node, state, createIdentity().pubKeyZ32);
      await node["nativeQueue"];
      const quiet = edgeOf(answered);
      for (const id of [...offered, answered]) edgeOf(id).options.events.onDirectEvidence("open");
      // The VPN comes on: each connection ends.
      for (const id of [...offered, answered]) { edgeOf(id).isDataLinkOpen = false; edgeOf(id).options.events.onDirectEvidence("closed"); }
      await node["nativeQueue"];
      expect(edgeOf(answered)).toBe(quiet);
      // This side's offers on three edges are answered and connect nothing.
      for (const id of offered) {
        const first = edgeOf(id);
        first.options.events.onDirectEvidence("no-path");
        await vi.waitFor(() => expect(edgeOf(id)).not.toBe(first));
      }
      expect(node.getState().transport.directBlocked).toBe(true);
      // The edge it answers on goes native too, with no goodbye.
      await vi.waitFor(() => expect(edgeOf(answered)).not.toBe(quiet));
      expect(quiet.stop).toHaveBeenCalledWith(false);
      expect(edgeOf(answered).options.rtcAvailable).toBe(false);
      await vi.waitFor(() => expect(edgeOf(answered).registerEndpoint).toHaveBeenCalledOnce());
      expect(iroh).toHaveBeenCalledTimes(4);
    });

    // A member's packet that carries a WebRTC answer and its `_tr` can leave its `_svc` out for size, and reads as gone;
    // the next one reads as back. Each such pair put the edge back on WebRTC, which died again on the VPN (2026-10-16).
    it("an edge gone native does not go back to WebRTC on a return once WebRTC failed again after one, or once it went live natively", async () => {
      vi.stubGlobal("RTCPeerConnection", class {});
      onTestFinished(() => { vi.unstubAllGlobals(); });
      const { node } = await nativeEngine();
      const { groupId } = await node.createGroup({ name: "Plaza" });
      const state = (await db.getGroups()).find((g) => g.id === groupId)!.community;
      const presence = (online: boolean, at: number) => ({ online, lastPacketAt: at, services: online ? [] : null });
      const flicker = async (link: ReturnType<typeof edgeOf>, at: number) => {
        link.options.events.onPresence(presence(false, at));
        link.options.events.onPresence(presence(true, at + 1));
        await node["nativeQueue"];
      };
      const edgeId = await openEdge(node, state, createIdentity().pubKeyZ32);
      const first = edgeOf(edgeId);
      first.options.events.onDirectEvidence("no-path");
      await vi.waitFor(() => expect(edgeOf(edgeId)).not.toBe(first));
      // Gone and back once: WebRTC again, as before.
      await flicker(edgeOf(edgeId), 1);
      await vi.waitFor(() => expect(edgeOf(edgeId).options.rtcAvailable).toBe(true));
      // It failed again: native, and there it stays, whatever the member's packets say.
      edgeOf(edgeId).options.events.onDirectEvidence("no-path");
      await vi.waitFor(() => expect(edgeOf(edgeId).options.rtcAvailable).toBe(false));
      const held = edgeOf(edgeId);
      await flicker(held, 3);
      await flicker(held, 5);
      expect(edgeOf(edgeId)).toBe(held);

      // Another edge gone native whose session opened over Iroh: the member is reachable, WebRTC is not.
      const liveId = await openEdge(node, state, createIdentity().pubKeyZ32);
      const rtc = edgeOf(liveId);
      rtc.options.events.onDirectEvidence("no-path");
      await vi.waitFor(() => expect(edgeOf(liveId)).not.toBe(rtc));
      const native = edgeOf(liveId);
      native.options.events.onDataLinkState("open");
      native.options.events.onDataLinkState("idle");
      await flicker(native, 7);
      expect(edgeOf(liveId)).toBe(native);
      // The network changed: what failed on the old one says nothing of this one, and a return tries WebRTC again.
      node.wake({ network: true });
      await flicker(native, 9);
      await vi.waitFor(() => expect(edgeOf(liveId)).not.toBe(native));
      expect(edgeOf(liveId).options.rtcAvailable).toBe(true);
    });

    // libdatachannel's race on a loaded core refused every answer to the edge's offers, through the pauses after them:
    // the next offer would wait minutes of backoff while the member is there (meshSignals on CI, 2026-10-11).
    it("an edge whose answers WebRTC here keeps refusing goes on over a native transport, as one whose WebRTC connected nothing", async () => {
      vi.stubGlobal("RTCPeerConnection", class {});
      onTestFinished(() => { vi.unstubAllGlobals(); });
      const { node, iroh } = await nativeEngine();
      const { groupId } = await node.createGroup({ name: "Plaza" });
      const state = (await db.getGroups()).find((g) => g.id === groupId)!.community;
      const refused = await openEdge(node, state, createIdentity().pubKeyZ32);
      const fine = await openEdge(node, state, createIdentity().pubKeyZ32);
      await node["nativeQueue"];
      expect(iroh).not.toHaveBeenCalled();
      const first = edgeOf(refused), other = edgeOf(fine);
      first.options.events.onAnswersRefused();
      await vi.waitFor(() => expect(edgeOf(refused)).not.toBe(first));
      // No goodbye: the member must not take the restart for a leave.
      expect(first.stop).toHaveBeenCalledWith(false);
      const again = edgeOf(refused);
      expect(again.options.rtcAvailable).toBe(false);
      await vi.waitFor(() => expect(again.registerEndpoint).toHaveBeenCalledOnce());
      expect(edgeOf(fine)).toBe(other);
      expect(other.registerEndpoint).not.toHaveBeenCalled();
      // Said again by the old link: nothing more.
      first.options.events.onAnswersRefused();
      await node["nativeQueue"];
      expect(edgeOf(refused)).toBe(again);
      expect(iroh).toHaveBeenCalledOnce();
    });

    // A joiner or an admin behind a VPN: the admin's packet was seen on the entry session, which never went live, and the
    // join stayed at "Let in: getting the group's keys" until it was cancelled (2026-10-16).
    it.each(["guest", "host"] as const)("an entry session (%s side) whose WebRTC connects nothing goes on over a native transport, as an edge does", async (role) => {
      vi.stubGlobal("RTCPeerConnection", class {});
      onTestFinished(() => { vi.unstubAllGlobals(); });
      const { node, iroh } = await nativeEngine();
      vi.spyOn(node["groups"], "tick").mockResolvedValue();
      const { groupId } = await node.createGroup({ name: "Plaza" });
      const me = createIdentity(), other = createIdentity();
      const entryId = await node["openEntry"]({ g: groupId, host: other.pubKeyZ32 }, role, me.seedB64, other.pubKeyZ32);
      await node["nativeQueue"];
      expect(iroh).not.toHaveBeenCalled();
      const first = edgeOf(entryId);
      expect(first.options.rtcAvailable).toBe(true);
      // Said in the join's trace, which a CLI daemon writes to its log.
      const traced: string[] = [];
      setJoinTraceSink((line) => traced.push(JSON.parse(line).step));
      onTestFinished(() => { setJoinTraceSink(null); });
      first.options.events.onDirectEvidence("no-path");
      await vi.waitFor(() => expect(edgeOf(entryId)).not.toBe(first));
      expect(first.stop).toHaveBeenCalledWith(false);
      const again = edgeOf(entryId);
      expect(again.options.rtcAvailable).toBe(false);
      // Still the one admission it carries, on the same pinned session.
      expect(again.options).toMatchObject({ oneShot: true, paymentMethods: { cashu: false } });
      expect(again.expectPeer).toHaveBeenCalled();
      expect(traced).toContain("link.native");
      await vi.waitFor(() => expect(again.registerEndpoint).toHaveBeenCalledOnce());
      expect(iroh).toHaveBeenCalledOnce();
    });

    it("an edge that ran a native endpoint says its transports on from then, and one that never did says none", async () => {
      // An edge whose WebRTC failed once said `_tr = ["iroh/1"]` for that run. Back with WebRTC it ran no endpoint and
      // published no `_tr` at all, so the member's app kept dialling the Iroh endpoint of the run before, for good.
      vi.stubGlobal("RTCPeerConnection", class {});
      onTestFinished(() => { vi.unstubAllGlobals(); });
      const { node } = await nativeEngine();
      const { groupId } = await node.createGroup({ name: "Plaza" });
      const state = (await db.getGroups()).find((g) => g.id === groupId)!.community;
      const blocked = await openEdge(node, state,createIdentity().pubKeyZ32);
      const fine = await openEdge(node, state,createIdentity().pubKeyZ32);
      expect(edgeOf(blocked).options.packetTransportsSaid).toBe(false);
      const first = edgeOf(blocked);
      first.options.events.onDirectEvidence("no-path");
      await vi.waitFor(() => expect(edgeOf(blocked)).not.toBe(first));
      await vi.waitFor(() => expect(edgeOf(blocked).registerEndpoint).toHaveBeenCalledOnce());
      // The member's app answers in kind: it has WebRTC, and runs Iroh for this edge now.
      edgeOf(blocked).options.events.onPacketTransports(["webrtc/1", "iroh/1"], { "iroh/1": { id: "cd".repeat(32), relay: null, addresses: [], relayed: true } });
      await vi.waitFor(async () => expect((await saved(blocked))?.peerTransports).toEqual(["webrtc/1", "iroh/1"]));
      await node.shutdown();
      nodes.splice(nodes.indexOf(node), 1);
      // The next run: WebRTC again, no endpoint (the member's app has WebRTC), and the edge says so.
      const again = await nativeEngine();
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(again.iroh).not.toHaveBeenCalled();
      expect(edgeOf(blocked).options.rtcAvailable).toBe(true);
      expect(edgeOf(blocked).options.packetTransportsSaid).toBe(true);
      // The edge that never left WebRTC says nothing, as before.
      expect(edgeOf(fine).options.packetTransportsSaid).toBe(false);
    });

    it("what a member's packet said is forgotten once its packet says none any more, for the next start too", async () => {
      vi.stubGlobal("RTCPeerConnection", class {});
      onTestFinished(() => { vi.unstubAllGlobals(); });
      const { node, iroh } = await nativeEngine();
      const { groupId } = await node.createGroup({ name: "Plaza" });
      const state = (await db.getGroups()).find((g) => g.id === groupId)!.community;
      const member = createIdentity().pubKeyZ32;
      const edgeId = await openEdge(node, state,member);
      // The member's WebRTC failed once: its edge said it had none, and this app keeps that.
      const descriptors = { "iroh/1": { id: "cd".repeat(32), relay: null, addresses: [], relayed: true } };
      edgeOf(edgeId).options.events.onPacketTransports(["iroh/1"], descriptors);
      await vi.waitFor(() => expect(edgeOf(edgeId).registerEndpoint).toHaveBeenCalledOnce());
      await vi.waitFor(async () => expect((await saved(edgeId))?.peerTransports).toEqual(["iroh/1"]));
      // Its app is back with WebRTC, and from before it said so itself: its packet carries no `_tr` (two minutes of it).
      edgeOf(edgeId).options.events.onPacketTransportsGone();
      await vi.waitFor(async () => expect(await saved(edgeId)).toMatchObject({ id: edgeId, transportSeeds: { "iroh/1": expect.any(String) } }));
      await vi.waitFor(async () => {
        const kept = await saved(edgeId);
        expect(kept?.peerTransports).toBeUndefined();
        expect(kept?.peerDescriptors).toBeUndefined();
        expect(kept?.peerFallback).toBeUndefined();
      });
      await db.patchLink(edgeId, { edgeLive: true, edgeLiveSince: Date.now() });
      await node.shutdown();
      nodes.splice(nodes.indexOf(node), 1);
      // Started again: an edge between two apps with WebRTC, which takes no listener and resumes on WebRTC.
      const again = await nativeEngine();
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(again.iroh).not.toHaveBeenCalled();
      expect(iroh).toHaveBeenCalledOnce();
      expect(edgeOf(edgeId).options.native).toMatchObject({ peerTransports: undefined, peerDescriptors: undefined });
      expect(edgeOf(edgeId).options.resume).toBe("webrtc/1");
      // It ran an endpoint here, so it says what it runs now: the member's app kept its `["webrtc/1", "iroh/1"]`.
      expect(edgeOf(edgeId).options.packetTransportsSaid).toBe(true);
    });

    it("a link waiting for a native slot waits for none once its member's packet says it has WebRTC, or says no transports any more", async () => {
      // Five saved contacts and three group links hold the eight listeners: the next two group links wait.
      const chats = Array.from({ length: 5 }, () => row({ pairedPeerKey: createIdentity().pubKeyZ32 }));
      for (const r of chats) await db.putLink(r);
      vi.stubGlobal("RTCPeerConnection", class {});
      onTestFinished(() => { vi.unstubAllGlobals(); });
      const { node } = await nativeEngine();
      await vi.waitFor(() => { for (const chat of chats) expect(edgeOf(chat.id).registerEndpoint).toHaveBeenCalled(); });
      const { groupId } = await node.createGroup({ name: "Plaza" });
      const state = (await db.getGroups()).find((g) => g.id === groupId)!.community;
      const members = Array.from({ length: 5 }, () => createIdentity().pubKeyZ32);
      const edgeIds: string[] = [];
      for (const member of members) edgeIds.push(await openEdge(node, state,member));
      // Each member's app said it has no WebRTC.
      for (const id of edgeIds) edgeOf(id).options.events.onPacketTransports(["iroh/1"], {});
      const waiting = () => members.filter((member) => (node["edgeView"](groupId, member) as GroupEdgeView | undefined)?.noSlot);
      await vi.waitFor(() => expect(waiting()).toHaveLength(2));
      const [one, two] = waiting().map((member) => edgeIds[members.indexOf(member)]);
      edgeOf(one).options.events.onPacketTransports(["webrtc/1"], {});
      await vi.waitFor(() => expect(waiting()).toHaveLength(1));
      edgeOf(two).options.events.onPacketTransportsGone();
      await vi.waitFor(() => expect(waiting()).toHaveLength(0));
    });

    it("an app with no WebRTC offers to be no private group's hub, and gives its groups the listeners its 1:1 chats leave, four at least", async () => {
      const iroh = vi.fn(async () => endpoint());
      const events = { onState: vi.fn(), onMessages: vi.fn(), onCallSignal: vi.fn(), onAttention: vi.fn() };
      const node = new GhostlyNode(events, { automaticWallets: false, transport: fixture, platform: "desktop", nativeTransports: { "iroh/1": iroh } });
      nodes.push(node);
      await node.start();
      const host = node["groups"]["host"] as { staysOnline(): boolean; peerRoom(groupId: string): number | undefined };
      // A Linux Desktop: native listeners only, a few of them. A Mac (WebRTC) stays a hub candidate, as before.
      expect(host.staysOnline()).toBe(false);
      const { groupId } = await node.createGroup({ name: "Plaza" });
      // No 1:1 chats: all eight listeners. A private group of seven keeps an edge with each of its six other members,
      // where four left two of them unreached for good.
      expect(host.peerRoom(groupId)).toBe(8);
      // Another group's links take from the same eight.
      const other = await node.createGroup({ name: "Other" });
      const state = (await db.getGroups()).find((g) => g.id === other.groupId)!.community;
      await openEdge(node, state,createIdentity().pubKeyZ32);
      expect(host.peerRoom(groupId)).toBe(7);
      vi.stubGlobal("RTCPeerConnection", class {});
      onTestFinished(() => { vi.unstubAllGlobals(); });
      expect(host.staysOnline()).toBe(true);
      expect(host.peerRoom(groupId)).toBeUndefined();
    });

    // An admin with no WebRTC in two groups with members: the third group's link let nobody in, its entry session found
    // the groups' four listeners held and waited for good (2026-10-19).
    it.each(["host", "guest"] as const)("an entry session (%s side) takes a free listener once two groups hold the groups' four", async (role) => {
      const { node } = await nativeEngine();
      for (const name of ["One", "Two"]) {
        const { groupId } = await node.createGroup({ name });
        const state = (await db.getGroups()).find((g) => g.id === groupId)!.community;
        for (let i = 0; i < 2; i++) await openEdge(node, state, createIdentity().pubKeyZ32);
      }
      const edges = () => links.filter((l) => node["links"].get(l.options.params.id)?.stored.group && l.availableTransports.includes("iroh/1"));
      await vi.waitFor(() => expect(edges()).toHaveLength(GROUP_NATIVE_SLOTS));
      const { groupId } = await node.createGroup({ name: "Three" });
      const me = createIdentity(), other = createIdentity();
      const entryId = await node["openEntry"]({ g: groupId, host: other.pubKeyZ32 }, role, me.seedB64, other.pubKeyZ32);
      await vi.waitFor(() => expect(edgeOf(entryId).registerEndpoint).toHaveBeenCalledOnce());
    });

    it("an entry session with every listener held takes one from a group's edge past the one its group keeps, never a chat's", async () => {
      const chats = Array.from({ length: 4 }, () => row({ pairedPeerKey: createIdentity().pubKeyZ32 }));
      for (const r of chats) await db.putLink(r);
      const { node } = await nativeEngine();
      await vi.waitFor(() => { for (const chat of chats) expect(edgeOf(chat.id).registerEndpoint).toHaveBeenCalled(); });
      const { groupId: one } = await node.createGroup({ name: "One" });
      const state = (await db.getGroups()).find((g) => g.id === one)!.community;
      const edgeIds: string[] = [];
      for (let i = 0; i < GROUP_NATIVE_SLOTS; i++) edgeIds.push(await openEdge(node, state, createIdentity().pubKeyZ32));
      await vi.waitFor(() => { for (const id of edgeIds) expect(edgeOf(id).registerEndpoint).toHaveBeenCalled(); });
      const { groupId } = await node.createGroup({ name: "Two" });
      const me = createIdentity(), other = createIdentity();
      const entryId = await node["openEntry"]({ g: groupId, host: other.pubKeyZ32 }, "host", me.seedB64, other.pubKeyZ32);
      await vi.waitFor(() => expect(edgeOf(entryId).registerEndpoint).toHaveBeenCalledOnce());
      expect(edgeIds.filter((id) => edgeOf(id).releaseEndpoint.mock.calls.length > 0)).toHaveLength(1);
      for (const chat of chats) expect(edgeOf(chat.id).releaseEndpoint).not.toHaveBeenCalled();
    });

    it("an app with no WebRTC leaves its groups the listeners its 1:1 chats do not hold, and four however many chats hold one", async () => {
      const chats = Array.from({ length: 6 }, () => row({ pairedPeerKey: createIdentity().pubKeyZ32 }));
      for (const r of chats.slice(0, 2)) await db.putLink(r);
      const { node } = await nativeEngine();
      await vi.waitFor(() => { for (const chat of chats.slice(0, 2)) expect(edgeOf(chat.id).registerEndpoint).toHaveBeenCalled(); });
      const host = node["groups"]["host"] as { peerRoom(groupId: string): number | undefined };
      const { groupId } = await node.createGroup({ name: "Team" });
      // Two chats hold a listener each: six for the groups.
      expect(host.peerRoom(groupId)).toBe(6);
      await node.shutdown();
      nodes.splice(nodes.indexOf(node), 1);
      // Six chats: the four kept for groups, as before.
      for (const r of chats.slice(2)) await db.putLink(r);
      const again = await nativeEngine();
      await vi.waitFor(() => { for (const chat of chats) expect(edgeOf(chat.id).registerEndpoint).toHaveBeenCalled(); });
      expect((again.node["groups"]["host"] as typeof host).peerRoom(groupId)).toBe(GROUP_NATIVE_SLOTS);
    });

    it("an app whose Iroh is the browser build holds twelve Iroh listeners for group links, and answers past them the edge each member keeps to it", async () => {
      // As the CLI runs (the web app the same, its HyperDHT through a relay): Iroh's wasm, HyperDHT of its own, WebRTC.
      vi.stubGlobal("RTCPeerConnection", class {});
      onTestFinished(() => { vi.unstubAllGlobals(); });
      irohWeb.start.mockImplementation(async () => endpoint());
      const hyper = vi.fn(async () => ({ ...endpoint(), transport: "hyperdht/1" as const, descriptor: { publicKey: "ef".repeat(32) } }));
      const events = { onState: vi.fn(), onMessages: vi.fn(), onCallSignal: vi.fn(), onAttention: vi.fn() };
      const node = new GhostlyNode(events, { automaticWallets: false, transport: fixture, irohWeb: true, nativeTransports: { "hyperdht/1": hyper } });
      nodes.push(node);
      await node.start();
      const { groupId } = await node.createGroup({ name: "Team" });
      const state = (await db.getGroups()).find((g) => g.id === groupId)!.community;
      const members: string[] = [], edgeIds: string[] = [];
      const join = async (count: number) => {
        for (let i = 0; i < count; i++) {
          const member = createIdentity().pubKeyZ32;
          members.push(member);
          edgeIds.push(await openEdge(node, state, member));
          // The member's app said it has no WebRTC on this link (a Linux Desktop, or an edge whose WebRTC connected nothing).
          edgeOf(edgeIds.at(-1)!).options.events.onPacketTransports(["iroh/1", "hyperdht/1"], {});
        }
      };
      const running = (transport: string) => edgeIds.filter((id) => edgeOf(id).availableTransports.includes(transport));
      const waiting = () => members.filter((member) => (node["edgeView"](groupId, member) as GroupEdgeView | undefined)?.noSlot);
      await join(6);
      await vi.waitFor(() => expect(running("iroh/1")).toHaveLength(6));
      // HyperDHT keeps its four: a link needs one native transport, and none of the six waits.
      await vi.waitFor(() => expect(running("hyperdht/1")).toHaveLength(GROUP_NATIVE_SLOTS));
      expect(waiting()).toHaveLength(0);
      // Thirteen in all, each keeping its edge to its admin (its packet says it listens there): each is answered, past
      // the twelve a group's other edges may hold, on one transport each.
      await join(7);
      await vi.waitFor(() => expect(running("iroh/1")).toHaveLength(GROUP_IROH_WEB_SLOTS + 1));
      await node["nativeQueues"].get("hyperdht/1");
      expect(waiting()).toHaveLength(0);
      expect(running("hyperdht/1")).toHaveLength(GROUP_NATIVE_SLOTS);
      // With no WebRTC (GHOSTLY_WEBRTC=0), its groups may have all sixteen Iroh listeners with no 1:1 chat holding one.
      vi.unstubAllGlobals();
      expect((node["groups"]["host"] as { peerRoom(groupId: string): number | undefined }).peerRoom(groupId)).toBe(16);
      expect(GROUP_IROH_WEB_SLOTS).toBe(12);
    });

    it("1:1 chats hold eight of the browser build's sixteen Iroh listeners as before, and group links what they leave", async () => {
      // Nine saved contacts: eight keep a listener, as on every app; the ninth takes one when its chat is in use.
      const chats = Array.from({ length: 9 }, () => row({ pairedPeerKey: createIdentity().pubKeyZ32 }));
      for (const r of chats) await db.putLink(r);
      vi.stubGlobal("RTCPeerConnection", class {});
      onTestFinished(() => { vi.unstubAllGlobals(); });
      irohWeb.start.mockImplementation(async () => endpoint());
      await db.putSettings({ ...(await db.getSettings()), hyperdhtRelay: "" });
      const events = { onState: vi.fn(), onMessages: vi.fn(), onCallSignal: vi.fn(), onAttention: vi.fn() };
      const node = new GhostlyNode(events, { automaticWallets: false, transport: fixture, irohWeb: true });
      nodes.push(node);
      await node.start();
      const onIroh = (ids: string[]) => ids.filter((id) => edgeOf(id).availableTransports.includes("iroh/1"));
      await vi.waitFor(() => expect(onIroh(chats.map((c) => c.id))).toHaveLength(8));
      await node["nativeQueues"].get("iroh/1");
      expect(onIroh(chats.map((c) => c.id))).toHaveLength(8);
      const { groupId } = await node.createGroup({ name: "Team" });
      const state = (await db.getGroups()).find((g) => g.id === groupId)!.community;
      const members = Array.from({ length: 9 }, () => createIdentity().pubKeyZ32);
      const edgeIds: string[] = [];
      for (const member of members) edgeIds.push(await openEdge(node, state, member));
      for (const id of edgeIds) edgeOf(id).options.events.onPacketTransports(["iroh/1"], {});
      // Eight of the nine links take the eight listeners the chats leave; the ninth waits, and no chat lost its own.
      const waiting = () => members.filter((member) => (node["edgeView"](groupId, member) as GroupEdgeView | undefined)?.noSlot);
      await vi.waitFor(() => expect(waiting()).toHaveLength(1));
      expect(onIroh(edgeIds)).toHaveLength(8);
      expect(onIroh(chats.map((c) => c.id))).toHaveLength(8);
    });

    it("on Iroh relays that are not n0's the browser build holds 64 Iroh listeners, 32 of them at most for 1:1 chats", async () => {
      // A relay of the person's own (Settings, Network): a lab relay held 128 per app, n0's refused bursts of sixteen.
      const chats = Array.from({ length: 34 }, () => row({ pairedPeerKey: createIdentity().pubKeyZ32 }));
      for (const r of chats) await db.putLink(r);
      vi.stubGlobal("RTCPeerConnection", class {});
      onTestFinished(() => { vi.unstubAllGlobals(); });
      irohWeb.start.mockImplementation(async () => endpoint());
      await db.putSettings({ ...(await db.getSettings()), hyperdhtRelay: "", irohRelays: ["https://relay.example.com/"] });
      const events = { onState: vi.fn(), onMessages: vi.fn(), onCallSignal: vi.fn(), onAttention: vi.fn() };
      const node = new GhostlyNode(events, { automaticWallets: false, transport: fixture, irohWeb: true });
      nodes.push(node);
      await node.start();
      const onIroh = (ids: string[]) => ids.filter((id) => edgeOf(id).availableTransports.includes("iroh/1"));
      await vi.waitFor(() => expect(onIroh(chats.map((c) => c.id))).toHaveLength(32), { timeout: 3_000 });
      await node["nativeQueues"].get("iroh/1");
      expect(onIroh(chats.map((c) => c.id))).toHaveLength(32);
      for (const [, options] of irohWeb.start.mock.calls) expect(options).toEqual({ relays: ["https://relay.example.com/"] });
      // With no WebRTC, its groups may have the 60 the four kept for chats leave.
      const { groupId } = await node.createGroup({ name: "Team" });
      vi.unstubAllGlobals();
      expect((node["groups"]["host"] as { peerRoom(groupId: string): number | undefined }).peerRoom(groupId)).toBe(60);
    });

    it("group links hold at most half the native slots, a chat takes one back from an idle group link, and a link with none says it waits", async () => {
      // Five saved contacts: each keeps a native listener (five of eight).
      const chats = Array.from({ length: 5 }, () => row({ pairedPeerKey: createIdentity().pubKeyZ32 }));
      const later = row();
      for (const r of [...chats, later]) await db.putLink(r);
      const { node } = await nativeEngine();
      await vi.waitFor(() => { for (const chat of chats) expect(edgeOf(chat.id).registerEndpoint).toHaveBeenCalled(); });
      const { groupId } = await node.createGroup({ name: "Plaza" });
      const state = (await db.getGroups()).find((g) => g.id === groupId)!.community;
      const members = Array.from({ length: 5 }, () => createIdentity().pubKeyZ32);
      const edgeIds: string[] = [];
      for (const member of members) edgeIds.push(await openEdge(node, state,member));
      await node["nativeQueue"];
      await vi.waitFor(() => expect(edgeIds.filter((id) => edgeOf(id).availableTransports.includes("iroh/1"))).toHaveLength(3));
      // Three of the five got the three slots left (eight in all); the other two wait, and their rows say so.
      // (What each member's row shows: the edge's view.)
      const members$ = () => members.map((member) => ({ edge: node["edgeView"](groupId, member) as GroupEdgeView | undefined }));
      await vi.waitFor(() => expect(members$().filter((m) => m.edge?.noSlot)).toHaveLength(2));
      // Opening a chat with no listener takes one from a group link that carries nothing, never from a chat.
      node.setActiveLink({ linkId: later.id });
      await vi.waitFor(() => expect(edgeOf(later.id).registerEndpoint).toHaveBeenCalled());
      for (const chat of chats) expect(edgeOf(chat.id).releaseEndpoint).not.toHaveBeenCalled();
      expect(edgeIds.filter((id) => edgeOf(id).availableTransports.includes("iroh/1"))).toHaveLength(2);
      await vi.waitFor(() => expect(members$().filter((m) => m.edge?.noSlot)).toHaveLength(3));
    });

    it("an app with neither WebRTC nor a native transport says its group links have none", async () => {
      const { node } = await started();
      expect(node.getState().transport).toMatchObject({ webrtc: false, groupLinks: false });
    });
  });

  it("a member's name stays while their edge is down, and only the member removes it", async () => {
    const { node } = await started();
    const { groupId } = await node.createGroup({ name: "Friends", profile: "mesh" });
    const state = (await db.getGroups()).find((g) => g.id === groupId)!.state;
    const member = createIdentity().pubKeyZ32;
    const edgeId = await openEdge(node, state,member);
    const edge = links.find((l) => l.options.params.id === edgeId)!;
    const session = node["groups"]["sessions"].get(groupId)!;
    const hooks = session["hooks"], changed = hooks.changed;
    let changes = 0;
    hooks.changed = () => { changes++; changed(); };
    const nick = async () => { await session["serialize"](async () => {}); return session.state.nicks[member]; };
    const { events } = edge.options;
    // As GhostLink says it: an open edge before and after the member's own `paired-nick`, then the edge closing.
    const opens = async (name: string | null) => {
      edge.isDataLinkOpen = true;
      events.onPresence({ online: true, lastPacketAt: 0, services: null });
      events.onPeerNick?.(name);
      events.onPresence({ online: true, lastPacketAt: 0, services: null, nick: name ?? undefined });
    };
    const closes = () => { edge.isDataLinkOpen = false; events.onPresence({ online: false, lastPacketAt: 0, services: null }); };
    await opens("Carol");
    expect(await nick()).toBe("Carol");
    expect(changes).toBe(1);
    for (let i = 0; i < 3; i++) {
      closes();
      expect(await nick()).toBe("Carol");
      await opens("Carol");
      expect(await nick()).toBe("Carol");
    }
    expect(changes).toBe(1);
    // A new name, and a name the member removed on purpose, are theirs to say.
    await opens("Caz");
    expect(await nick()).toBe("Caz");
    await opens(null);
    expect(await nick()).toBeUndefined();
    closes();
    expect(await nick()).toBeUndefined();
    // While it is down, the member's packet can still bring a new name.
    events.onPresence({ online: true, lastPacketAt: 5, services: null, nick: "Cee" });
    expect(await nick()).toBe("Cee");
    expect(changes).toBe(4);
  });

  it("a name the member said over its edge stays when the edge closes on a packet from before it", async () => {
    // The member renamed over the open edge, then left: the edge closed on the packet it published before the rename,
    // whose name took the new one's place, for good, in every member's history.
    const { node } = await started();
    const { groupId } = await node.createGroup({ name: "Friends", profile: "mesh" });
    const state = (await db.getGroups()).find((g) => g.id === groupId)!.state;
    const member = createIdentity().pubKeyZ32;
    const edgeId = await openEdge(node, state, member);
    const edge = links.find((l) => l.options.params.id === edgeId)!;
    const session = node["groups"]["sessions"].get(groupId)!;
    const nick = async () => { await session["serialize"](async () => {}); return session.state.nicks[member]; };
    const { events } = edge.options;
    edge.isDataLinkOpen = true;
    events.onPresence({ online: true, lastPacketAt: 10, services: null, nick: "Bob" });
    events.onPeerNick?.("Bob");
    expect(await nick()).toBe("Bob");
    events.onPeerNick?.("Robert");
    events.onPresence({ online: true, lastPacketAt: 10, services: null, nick: "Robert" });
    expect(await nick()).toBe("Robert");
    // Closed: GhostLink's presence holds the name of the packet read before the rename again.
    edge.isDataLinkOpen = false;
    events.onPresence({ online: false, lastPacketAt: 10, services: null, nick: "Bob" });
    expect(await nick()).toBe("Robert");
    // A packet the member published since brings its name.
    events.onPresence({ online: false, lastPacketAt: 11, services: null, nick: "Rob" });
    expect(await nick()).toBe("Rob");
  });

  it("a community group is what a group is by default; its link is group2 and every member's", async () => {
    const { node } = await started();
    const { groupId } = await node.createGroup({ name: "Plaza" });
    const stored = (await db.getGroups()).find((g) => g.id === groupId)!;
    expect(stored.community?.profile).toBe("group-community/1");
    expect(stored.state).toBeUndefined();
    const { link } = await node.enableGroupLink({ groupId });
    expect(link).toMatch(new RegExp(`^group2/${groupId}/`));
    expect(node.getState().groups.find(g => g.id === groupId)).toMatchObject({ profile: "community", isAdmin: true, entryLink: link });
  });
});

describe("the page's chats, as the engine keeps them", () => {
  it("a link the page said it keeps a chat for says so in exportLinks, after a restart too; others and unknown ids change nothing", async () => {
    const kept = row(), other = row();
    const { node } = await started(kept, other);
    await node.noteChats({ linkIds: [kept.id, kept.id, "no-such-chat"] });
    const exported = () => node.exportLinks().map((l) => [l.peerPubKeyZ32, l.hasChat]);
    expect(exported()).toEqual(expect.arrayContaining([[kept.peerPubKeyZ32, true], [other.peerPubKeyZ32, undefined]]));
    expect((await saved(kept.id))?.hasChat).toBe(true);
    expect((await saved(other.id))?.hasChat).toBeUndefined();
    await node.shutdown();

    const again = engine();
    await again.node.start();
    expect(again.node.exportLinks().find((l) => l.peerPubKeyZ32 === kept.peerPubKeyZ32)?.hasChat).toBe(true);
  });
});
