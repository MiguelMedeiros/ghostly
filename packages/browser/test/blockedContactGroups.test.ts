// covers: chat.paired.block, groups.invite
import "fake-indexeddb/auto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createIdentity, type GhostLinkOptions } from "@ghostly/core";
import { GhostlyNode } from "../src/engine/node";
import { db } from "../src/engine/db";
import { STORES, transact } from "../src/shared/idb";
import type { StoredLink } from "../src/shared/types";

/**
 * A blocked contact and private groups. My app drops its accept and its welcome, and sends it no accept of mine
 * (`BLOCKED_GROUP_FRAMES`, `BLOCKED_GROUP_SENDS`). An invitation to it went out anyway and held one of the group's
 * places for a week. One kept from it offered Accept, which went on to "Joining…" and then "unanswered". Now both are
 * refused with nothing sent, and an invitation of mine still unanswered is taken back when its contact is blocked.
 * GhostLink is replaced by a recorder, as in blockedContact.test.ts: a test plays the contact by calling its callbacks.
 */
type Recorded = {
  options: Omit<GhostLinkOptions, "events" | "params"> & { params: StoredLink; events: Required<NonNullable<GhostLinkOptions["events"]>> };
  sendGroupFrame: ReturnType<typeof vi.fn>;
};
const links = vi.hoisted(() => [] as Recorded[]);
vi.mock("@ghostly/core", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@ghostly/core")>();
  class RecordedLink {
    availableTransports = ["webrtc/1"];
    isDataLinkOpen = true;
    supportsFiles = true;
    supportsWake = true;
    canSendText = true;
    textRoom = true;
    textDelivery = "stream";
    groupsSupport = true;
    supportsGroupVersion = vi.fn(() => true);
    identitySupport = false;
    peerProofAdapters: string[] = [];
    session = { setActive: vi.fn(), pollNow: vi.fn(), setFastPoll: vi.fn() };
    setChatActive = (active: boolean) => this.session.setActive(active);
    learnPeerTransports = vi.fn();
    learnPeerChoice = vi.fn();
    registerEndpoint = vi.fn();
    canReleaseEndpoint = vi.fn(() => true);
    releaseEndpoint = vi.fn(async () => {});
    lastActivityAt = Date.now();
    callOn = false;
    canYieldEndpoint = vi.fn(() => false);
    yieldEndpoint = vi.fn(async () => false);
    nativeDescriptors = {};
    relayedTransports: string[] = [];
    start = vi.fn();
    stop = vi.fn(async () => {});
    wake = vi.fn();
    expectPeer = vi.fn();
    depart = vi.fn();
    connect = vi.fn(async () => {});
    disconnect = vi.fn();
    sendFile = vi.fn(async () => {});
    sendMessage = vi.fn(async () => null);
    sendWake = vi.fn();
    sendGroupFrame = vi.fn();
    validateText = vi.fn(() => null);
    setCallSignal = vi.fn(async () => {});
    setTyping = vi.fn();
    setStatus = vi.fn();
    refreshServices = vi.fn(async () => {});
    confirmPair = vi.fn(async () => {});
    peerAllowsPayment = vi.fn(() => true);
    peerChoosesPayment = vi.fn(() => true);
    allowsPayment = vi.fn(() => true);
    dhtHolds = vi.fn(() => false);
    withdrawDht = vi.fn(async () => {});
    handled = vi.fn(async () => true);
    framesWaiting = vi.fn(() => 0);
    constructor(readonly options: GhostLinkOptions) { links.push(this as never); }
  }
  return { ...actual, GhostLink: RecordedLink };
});

const fixture = { publish: async () => {}, resolve: async () => null, describe: () => ({ protocol: "fixture", relays: [] }) };
const nodes: GhostlyNode[] = [];
function row(stored: Partial<StoredLink> = {}): StoredLink {
  return { id: `chat-${crypto.randomUUID().slice(0, 8)}`, profile: "paired-chat/1", createdAt: 1, seedB64: createIdentity().seedB64,
    encKeyB64: createIdentity().seedB64, peerPubKeyZ32: createIdentity().pubKeyZ32, participationSeed: createIdentity().seedB64, ...stored };
}
async function started(...rows: StoredLink[]) {
  for (const r of rows) await db.putLink(r);
  const node = new GhostlyNode({ onState: vi.fn(), onMessages: vi.fn(), onCallSignal: vi.fn(), onAttention: vi.fn(), onAppFrame: vi.fn() }, { automaticWallets: false, transport: fixture });
  nodes.push(node);
  await node.start();
  const linkOf = (id: string) => links.find((l) => l.options.params.id === id)!;
  return { node, linkOf };
}
const groupOf = (node: GhostlyNode, id: string) => node.getState().groups.find((g) => g.id === id)!;
/** The group frames sent over a chat, by their kind. */
const sent = (link: Recorded, t: string) => link.sendGroupFrame.mock.calls.map(([frame]) => frame as { t: string; g?: string }).filter((frame) => frame.t === t);
/** What a call answers, thrown at once or rejected later: an error either way. */
const refusal = async (call: () => Promise<unknown>) => { try { await call(); } catch (error) { return error as { engineCode?: string; message: string }; } return expect.fail("not refused"); };

beforeEach(async () => {
  links.length = 0;
  await db.putSettings({ online: true, nick: "", relays: [], iceServers: [], mints: [], mintsInitialized: true });
  await transact([STORES.links, STORES.messages, STORES.groups], (s) => { for (const n of [STORES.links, STORES.messages, STORES.groups]) s[n].clear(); });
});
afterEach(async () => { for (const node of nodes.splice(0)) await node.shutdown(); vi.restoreAllMocks(); });

describe("a blocked contact and my private groups", () => {
  it("is not invited: refused with its reason and nothing sent; unblocked, the invitation goes", async () => {
    const chat = row();
    const { node, linkOf } = await started(chat);
    const { groupId } = await node.createGroup({ name: "Crew", profile: "mesh" });
    await node.setContactBlocked({ peerPubKeyZ32: chat.peerPubKeyZ32!, blocked: true });
    const refused = await refusal(() => node.inviteToGroup({ groupId, linkId: chat.id }));
    expect(refused).toMatchObject({ engineCode: "groupContactBlocked", message: "You blocked this contact. Unblock them to invite them to a group" });
    expect(linkOf(chat.id).sendGroupFrame).not.toHaveBeenCalled();
    expect(groupOf(node, groupId).invited).toEqual([]);

    await node.setContactBlocked({ peerPubKeyZ32: chat.peerPubKeyZ32!, blocked: false });
    await node.inviteToGroup({ groupId, linkId: chat.id });
    expect(sent(linkOf(chat.id), "group-invite")).toHaveLength(1);
    expect(groupOf(node, groupId).invited).toEqual([chat.id]);
  });

  it("an invitation of mine still unanswered is taken back when its contact is blocked: the place is free again", async () => {
    const chat = row(), other = row();
    const { node, linkOf } = await started(chat, other);
    const { groupId } = await node.createGroup({ name: "Crew", profile: "mesh" });
    await node.inviteToGroup({ groupId, linkId: chat.id });
    await node.inviteToGroup({ groupId, linkId: other.id });
    expect(groupOf(node, groupId).invited).toEqual([chat.id, other.id]);
    await node.setContactBlocked({ peerPubKeyZ32: chat.peerPubKeyZ32!, blocked: true });
    // The `group-decline` that takes an invitation back, as when the group goes from this app: no new frame.
    expect(sent(linkOf(chat.id), "group-decline")).toEqual([{ t: "group-decline", g: groupId }]);
    expect(groupOf(node, groupId).invited).toEqual([other.id]);
    expect((await db.getGroups()).find((g) => g.id === groupId)?.invited).toEqual({ [other.id]: expect.any(Number) });
    // Another contact's invitation stays, and is not told anything.
    expect(sent(linkOf(other.id), "group-decline")).toEqual([]);
  });

  it("an invitation to a contact blocked before (on this version or an older one) is taken back on the groups' next tick", async () => {
    const chat = row();
    const { node, linkOf } = await started(chat);
    const { groupId } = await node.createGroup({ name: "Crew", profile: "mesh" });
    await node.inviteToGroup({ groupId, linkId: chat.id });
    // Blocked with no take-back: the list as an older version left it.
    node.settings = { ...node.settings, blockedContacts: [chat.peerPubKeyZ32!] };
    await node["groups"].tick();
    expect(sent(linkOf(chat.id), "group-decline")).toEqual([{ t: "group-decline", g: groupId }]);
    expect(groupOf(node, groupId).invited).toEqual([]);
  });

  it("its invitation kept from before the block says so, and is not accepted: nothing is sent; unblocked, Accept goes", async () => {
    const chat = row({ peerNick: "Bob" });
    const { node, linkOf } = await started(chat);
    const g = "b".repeat(22);
    await linkOf(chat.id).options.events.onGroupFrame({ t: "group-invite", g, admin: createIdentity().pubKeyZ32, name: "Bob's", e: 0, n: 3 });
    expect(groupOf(node, g).invitation).toMatchObject({ linkId: chat.id, accepted: false });
    expect(groupOf(node, g).invitation).not.toHaveProperty("blocked");

    await node.setContactBlocked({ peerPubKeyZ32: chat.peerPubKeyZ32!, blocked: true });
    expect(groupOf(node, g).invitation).toMatchObject({ linkId: chat.id, blocked: true });
    const refused = await refusal(() => node.acceptGroupInvitation({ groupId: g }));
    expect(refused).toMatchObject({ engineCode: "groupInviterBlocked", message: "You blocked the contact who invited you. Unblock them to accept the invitation" });
    expect(sent(linkOf(chat.id), "group-accept")).toEqual([]);
    expect(groupOf(node, g).invitation).toMatchObject({ accepted: false });

    await node.setContactBlocked({ peerPubKeyZ32: chat.peerPubKeyZ32!, blocked: false });
    expect(groupOf(node, g).invitation).not.toHaveProperty("blocked");
    await node.acceptGroupInvitation({ groupId: g });
    expect(sent(linkOf(chat.id), "group-accept")).toHaveLength(1);
    expect(groupOf(node, g).invitation).toMatchObject({ accepted: true });
  });

  it("its kept invitation can still be declined, which clears it", async () => {
    const chat = row();
    const { node, linkOf } = await started(chat);
    const g = "c".repeat(22);
    await linkOf(chat.id).options.events.onGroupFrame({ t: "group-invite", g, admin: createIdentity().pubKeyZ32, name: "Theirs", e: 0, n: 2 });
    await node.setContactBlocked({ peerPubKeyZ32: chat.peerPubKeyZ32!, blocked: true });
    await node.declineGroupInvitation({ groupId: g });
    expect(groupOf(node, g)).toBeUndefined();
  });
});
