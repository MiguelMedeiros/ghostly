import "fake-indexeddb/auto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { GhostLink, GroupSession, PIN_LIMITS, commitHash, createIdentity, identityFromSeedB64, type GroupCommit, type GroupEdgeFrame } from "@ghostly/core";
import { GhostlyNode } from "../src/engine/node";
import { FAREWELL_OPEN_MS, type Groups, type GroupsHost } from "../src/engine/groups";
import { MeshHubs, removalEpoch } from "../src/engine/meshHubs";
import { db } from "../src/engine/db";
import { STORES, transact } from "../src/shared/idb";
import type { StoredLink, StoredMessage } from "../src/shared/types";
// covers: groups.remove-member, groups.payments.group-request, groups.payments.notes, groups.protocol.reactions, groups.protocol.pins, groups.connection.auto-reconnect

/**
 * What a private group says goes to its members as the roster has them now, and to nobody else (WISP 902 · Group Mesh
 * § Admission and departure). A real engine (`GhostlyNode`, with its group engine, payment desk, group payments,
 * reactions, pins and wake-ups) is the admin; each member is the engine's own edge to it, whose connection the test
 * stands in for: it says when the edge is open and what the member's app announces, and writes down every call that
 * would put something on the wire. The fan-outs of the engine run as in the app; only the socket is missing.
 */

Object.defineProperty(globalThis.navigator, "storage", { value: { estimate: async () => ({ quota: 50 * 1024 ** 3, usage: 10 * 1024 ** 3 }) }, configurable: true });

interface Sent { via: string; args: unknown[] }
interface EdgeEvents {
  onGroupFrame(frame: unknown): unknown;
  onGroupsSupport(supported: boolean): void;
  onDataLinkState(state: "open" | "closed"): void;
  onPeerNick(nick: string | null): void;
  onPaymentRequest(request: unknown): unknown;
  onPayment(payment: unknown): unknown;
}
interface Member { key: string; linkId: string; sent: Sent[]; events: EdgeEvents; wire: { open: boolean; groups: boolean }; comeUp(groups?: boolean): Promise<void> }
interface Inner {
  links: Map<string, { stored: StoredLink; link?: GhostLink }>;
  groups: Groups & { sessions: Map<string, GroupSession>; tick(now?: number): Promise<void> };
  settings: Record<string, unknown>;
  desk: { lightning: Record<string, { createInvoice(amount: number, id: string): Promise<{ invoice: string }> }>; close(id: string, reason: string, told: string): Promise<boolean> };
  groupPayments: { sync(): Promise<void> };
  setGroupWakeMuted(groupId: string, muted: boolean): Promise<void>;
}

const nodes: GhostlyNode[] = [];
beforeEach(async () => {
  const names = Object.values(STORES) as string[];
  await transact(names as never, (s: Record<string, { clear(): void }>) => { for (const name of names) s[name].clear(); });
});
afterEach(async () => { for (const node of nodes.splice(0)) await node.shutdown(); });

const settle = async (ms = 40) => { for (let i = 0; i < 4; i++) await new Promise(resolve => setTimeout(resolve, ms / 4)); };

/**
 * The edge once its link has started. An edge is in the engine's links (its link `null`) while it is being stored, and
 * gets its link only after: `toBeDefined` passed on that `null`, and a busy runner then stood in for no link at all
 * ("Object.defineProperty called on non-object", PR CI of #1333).
 */
async function startedEdge<T extends { link?: GhostLink | null }>(find: () => T | undefined): Promise<T & { link: GhostLink }> {
  return vi.waitFor(() => {
    const live = find();
    expect(live?.link).toBeInstanceOf(GhostLink);
    return live as T & { link: GhostLink };
  }, { timeout: 10_000 });
}

/** Every method of the link that puts something on the wire is written down instead, while the stand-in connection is open. */
function standIn(link: GhostLink, wire: Member["wire"], sent: Sent[]): void {
  const define = (name: string, get: () => unknown) => Object.defineProperty(link, name, { get, configurable: true });
  define("isDataLinkOpen", () => wire.open);
  define("groupsSupport", () => wire.open && wire.groups);
  define("supportsPayments", () => wire.open);
  const set = (name: string, value: unknown) => Object.defineProperty(link, name, { value, configurable: true, writable: true });
  set("supportsGroupVersion", () => wire.open && wire.groups);
  set("allowsPayment", () => true);
  for (const name of Object.getOwnPropertyNames(GhostLink.prototype)) {
    if (!/^send[A-Z]/.test(name) || typeof Object.getOwnPropertyDescriptor(GhostLink.prototype, name)?.value !== "function") continue;
    set(name, (...args: unknown[]) => {
      if (name === "sendGroupFrame" && !(wire.open && wire.groups)) throw new Error("This contact is not connected, or needs an updated Ghostly for groups");
      if (wire.open) sent.push({ via: name, args: structuredClone(args) });
      return undefined;
    });
  }
}

async function adminOf(names: string[]) {
  await db.putSettings({ online: true, nick: "Admin", relays: [], iceServers: [], mints: [], mintsInitialized: true });
  const transport = { publish: vi.fn(async () => {}), resolve: vi.fn(async () => null), describe: () => ({ protocol: "in-process", relays: [] }) };
  const node = new GhostlyNode({ onState: vi.fn(), onMessages: vi.fn(), onCallSignal: vi.fn() } as never, { transport, automaticWallets: false });
  nodes.push(node);
  await node.start();
  const inner = node as unknown as Inner;
  const { groupId } = await node.createGroup({ name: "Ghosts", profile: "mesh" });
  const session = inner.groups.sessions.get(groupId)!;
  const edgeOf = (key: string) => [...inner.links.values()].find(live => live.stored.group === groupId && live.stored.groupPeer === key && !live.stored.groupEntry);

  /** A member admitted, and the admin's edge to it stood in for; `up`: its app is there now. */
  const admit = async (up = true): Promise<Member> => {
    const key = createIdentity().pubKeyZ32;
    await session.admit(key);
    const live = await startedEdge(() => edgeOf(key)), link = live.link!;
    const sent: Sent[] = [], wire = { open: false, groups: true };
    standIn(link, wire, sent);
    const events = (link as unknown as { options: { events: EdgeEvents } }).options.events;
    const member: Member = { key, linkId: live.stored.id, sent, events, wire,
      comeUp: async (groups = true) => { wire.open = true; wire.groups = groups; events.onDataLinkState("open"); if (groups) events.onGroupsSupport(true); await settle(); } };
    if (up) await member.comeUp();
    return member;
  };
  const members: Member[] = [];
  for (const name of names) members.push(await admit(name !== "away"));
  return { node, inner, groupId, session, members, admit, edgeOf };
}

const frames = (member: Member) => member.sent.filter(s => s.via === "sendGroupFrame").map(s => s.args[0] as { t: string; commit?: { e: number; m: [string][] } });
const kinds = (member: Member) => [...new Set(member.sent.map(s => s.via === "sendGroupFrame" ? (s.args[0] as { t: string }).t : s.via))].sort();

/** Everything a group says in a day: each of these goes over the edge of every member. */
async function busy(a: Awaited<ReturnType<typeof adminOf>>, other: Member) {
  const { node, inner, groupId } = a;
  const chat = `group:${groupId}`;
  const said = await node.sendGroupMessage({ groupId, text: "after the removal" });
  expect(said.error).toBeNull();
  const messageId = (said as { messageId: string }).messageId;
  expect((await node.editMessage({ linkId: chat, messageId, text: "after the removal, edited" })).error).toBeNull();
  expect((await node.react({ linkId: chat, messageId, emoji: "👍" })).error).toBeNull();
  expect((await node.pinMessage({ linkId: chat, messageId })).error).toBeNull();
  // A request to the whole group, then closed: the request and its result go to every member; the note about it too.
  for (const lightning of Object.values(inner.desk.lightning)) lightning.createInvoice = async () => ({ invoice: "lnbc1test" });
  const { paymentId } = await node.requestGroupPayment({ groupId, amount: 21, memo: "pizza", timestamp: Date.now(), rail: "lightning" });
  await inner.groupPayments.sync();
  expect(await inner.desk.close(paymentId, "closed here")).toBe(true);
  await inner.groupPayments.sync();
  // Muted, then not: members are told to forget how to wake this app, then how to.
  await inner.setGroupWakeMuted(groupId, true);
  await inner.setGroupWakeMuted(groupId, false);
  await node.renameGroup({ groupId, name: "Ghosts, renamed" });
  await node.updateSettings({ settings: { nick: "Admin, renamed" } });
  // Another member's reaction arrives.
  await other.events.onGroupFrame({ t: "group-react", g: groupId, id: messageId, e: "🎉", n: 1 });
  await settle();
  return { messageId };
}

describe("a private group's traffic goes to its current members only", () => {
  it("a member removed while away gets the commits up to its removal over the kept edge, and nothing else", async () => {
    const a = await adminOf(["bob", "away"]);
    const { node, inner, groupId, session, members: [bob, gone] } = a;
    inner.settings.wake = { endpoint: "https://push.test/abc", p256dh: "p", auth: "a" };
    await node.sendGroupMessage({ groupId, text: "before" });
    const removedAt = session.epoch + 1;
    await node.removeGroupMember({ groupId, key: gone.key });
    await settle();
    // The edge to the removed member is kept, to tell it; its app comes back and announces everything an app can.
    expect(a.edgeOf(gone.key)).toBeDefined();
    bob.sent.length = 0;
    await gone.comeUp();
    await busy(a, bob);
    // Someone else joins, and the keys rotate: two more commits.
    const carol = await a.admit();
    await node.rotateGroup({ groupId });
    await settle();
    // What the removed member's app says on that edge changes nothing here.
    const state = () => JSON.stringify([session.state.nicks, session.roster, session.epoch, inner.links.get(gone.linkId)!.stored.peerWake ?? null]);
    const before = state();
    gone.events.onPeerNick("Not Gone");
    await gone.events.onGroupFrame({ t: "group-typing", g: groupId, e: session.epoch, c: "x", n: "y" });
    await gone.events.onGroupFrame({ t: "group-react", g: groupId, id: `${bob.key}:1:0`, e: "😈", n: 9 });
    await gone.events.onGroupFrame({ t: "group-wake", g: groupId, w: { endpoint: "https://push.test/evil", p256dh: "p", auth: "a", token: "t" } });
    await gone.events.onGroupFrame({ t: "group-pay", g: groupId, id: "x", k: "request" });
    await gone.events.onGroupFrame({ t: "group-leave", g: groupId });
    await gone.events.onPaymentRequest({ id: "evil", timestamp: Date.now(), amount: { value: "1", asset: "sat" }, endpoints: [] });
    await gone.events.onGroupFrame({ t: "group-sync", g: groupId, e: session.epoch + 5, h: "00", have: {}, secrets: [] });
    await settle();
    expect(state()).toBe(before);
    expect(JSON.stringify(node.getState())).not.toContain("evil");

    // The members got all of it: the fan-outs ran.
    expect(kinds(bob)).toEqual(expect.arrayContaining(["group-msg", "group-edit", "group-react", "group-pin", "group-pay", "group-wake", "group-meta", "group-commit", "sendPaymentRequest", "sendPaymentResult", "sendPairedNick"]));
    expect(kinds(carol)).toEqual(expect.arrayContaining(["group-commit"]));
    // The removed member: the commits up to the one that removed it. Zero other frames, of any kind.
    expect(gone.sent.length).toBeGreaterThan(0);
    expect(kinds(gone)).toEqual(["group-commit"]);
    for (const frame of frames(gone)) {
      expect(frame.commit!.e).toBeLessThanOrEqual(removedAt);
      expect("secret" in frame).toBe(false);
    }
    expect(frames(gone).some(f => f.commit!.e === removedAt && !f.commit!.m.some(([key]) => key === gone.key))).toBe(true);
    // A moment later the edge is gone.
    await inner.groups.tick(Date.now() + 16_000);
    await vi.waitFor(() => expect(a.edgeOf(gone.key)).toBeUndefined());
  }, 30_000);

  it("an app that opens the kept edge and never announces groups gets nothing, and the edge closes by itself", async () => {
    const a = await adminOf(["bob", "away"]);
    const { node, inner, groupId, members: [bob, gone] } = a;
    inner.settings.wake = { endpoint: "https://push.test/abc", p256dh: "p", auth: "a" };
    // Its connection is open; it says it takes payments, and nothing about groups: it cannot be told, so nothing starts the 15 s.
    await gone.comeUp(false);
    await node.removeGroupMember({ groupId, key: gone.key });
    await settle();
    expect(a.edgeOf(gone.key)).toBeDefined();
    bob.sent.length = 0; gone.sent.length = 0;
    await busy(a, bob);
    expect(kinds(bob)).toEqual(expect.arrayContaining(["group-msg", "group-react", "group-pin", "sendPaymentRequest", "sendPaymentResult"]));
    expect(gone.sent).toEqual([]);
    await inner.groups.tick(Date.now() + FAREWELL_OPEN_MS - 5_000);
    await settle();
    expect(a.edgeOf(gone.key)).toBeDefined();
    await inner.groups.tick(Date.now() + FAREWELL_OPEN_MS + 1_000);
    await vi.waitFor(() => expect(a.edgeOf(gone.key)).toBeUndefined());
    expect((await db.getGroups()).find(g => g.id === groupId)!.farewells).toBeUndefined();
  }, 30_000);

  it("a member just removed, its edge still open for a moment, hears the commit and nothing after", async () => {
    const a = await adminOf(["bob", "carol"]);
    const { node, inner, groupId, session, members: [bob, carol] } = a;
    inner.settings.wake = { endpoint: "https://push.test/abc", p256dh: "p", auth: "a" };
    // Its edge outlives its place in the roster (as a hub keeps it a while, or until the edges are next set right).
    const closeEdge = vi.spyOn(node as unknown as { closeGroupLink(id: string): Promise<void> }, "closeGroupLink").mockResolvedValue();
    const removedAt = session.epoch + 1;
    await node.removeGroupMember({ groupId, key: carol.key });
    await settle();
    expect(a.edgeOf(carol.key)).toBeDefined();
    expect(kinds(carol)).toContain("group-commit");
    bob.sent.length = 0; carol.sent.length = 0;
    await busy(a, bob);
    await node.rotateGroup({ groupId });
    await settle();
    expect(kinds(bob)).toEqual(expect.arrayContaining(["group-msg", "group-react", "group-pin", "group-pay", "sendPaymentRequest", "sendPaymentResult"]));
    expect(carol.sent).toEqual([]);
    expect(removedAt).toBeLessThan(session.epoch);
    closeEdge.mockRestore();
  }, 30_000);

  it("someone just removed, its edge still open for a moment, is not heard over it", async () => {
    const a = await adminOf(["bob"]);
    const { node, groupId, session } = a;
    const texts = async () => (await node.getMessages(`group:${groupId}`)).map(m => m.text);
    // Carol's app is a session of its own, so what it says is sealed and signed as a member's is.
    const seed = createIdentity().seedB64, key = identityFromSeedB64(seed).pubKeyZ32;
    const invite = session.inviteFrame(), welcome = await session.admit(key);
    const joined = GroupSession.join({ name: invite.name, admin: invite.admin }, welcome.slice(0, -1), welcome[welcome.length - 1], seed);
    if ("error" in joined) throw new Error(joined.error);
    const said: GroupEdgeFrame[] = [];
    const carol = new GroupSession(joined.state, { save: async () => {}, send: (to, frame) => { if (to === session.myKey) said.push(structuredClone(frame)); }, message: () => {}, changed: () => {} });
    const link = (await startedEdge(() => a.edgeOf(key))).link!;
    standIn(link, { open: true, groups: true }, []);
    const events = (link as unknown as { options: { events: EdgeEvents } }).options.events;
    events.onDataLinkState("open"); events.onGroupsSupport(true);
    await settle();
    // A member is heard.
    await carol.sendText("while a member");
    await events.onGroupFrame(said.pop());
    await settle();
    expect(await texts()).toContain("while a member");
    // Its edge outlives its place in the roster (as a hub keeps it a while, or until the edges are next set right), and
    // its app goes on as if it had not been told: it writes under the epoch it was in, whose secret it holds.
    const closeEdge = vi.spyOn(node as unknown as { closeGroupLink(id: string): Promise<void> }, "closeGroupLink").mockResolvedValue();
    await node.removeGroupMember({ groupId, key });
    await settle();
    expect(a.edgeOf(key)).toBeDefined();
    await carol.sendText("after the removal");
    const frame = said.pop()!;
    expect(frame.t).toBe("group-msg");
    await events.onGroupFrame(frame);
    await settle();
    expect(await texts()).not.toContain("after the removal");
    closeEdge.mockRestore();
  }, 30_000);
});

describe("the app back in front reconnects its group's dropped edges at once (WISP 100 § Background retry)", () => {
  interface Edge { myPubKeyZ32: string; autoConnectFailures: number; lastAutoConnectAt: number; session: { events: { onPresence(presence: unknown): void } } }

  it("each edge down forgets its wait, reads its member now, and the side whose turn it is dials as soon as that read says it is there", async () => {
    const a = await adminOf([]);
    // One member whose edge this app dials (its key the lower), one whose edge waits for the member's offer.
    const edges: { link: GhostLink; dials: number }[] = [];
    const dials = (link: GhostLink) => link.myPubKeyZ32 < (link as unknown as { options: { params: { peerPubKeyZ32: string } } }).options.params.peerPubKeyZ32;
    while (edges.length < 2 || edges.every(e => dials(e.link)) || edges.every(e => !dials(e.link))) {
      const member = await a.admit(false);
      edges.push({ link: (await startedEdge(() => a.edgeOf(member.key))).link, dials: 0 });
    }
    const asked: string[] = [], offersAwaited: string[] = [], published: string[] = [];
    for (const edge of edges) {
      const { link } = edge, inner = link as unknown as Edge;
      // Away a while: three failed dials (the next one 160 s off), and the member's last packet says it is gone.
      inner.autoConnectFailures = 3;
      inner.lastAutoConnectAt = Date.now();
      let presence = { online: false, lastPacketAt: 1, seenAt: Date.now() - 600_000, services: [] };
      vi.spyOn(link.session, "peerPresence", "get").mockImplementation(() => presence);
      // The read the wake asks for finds the member there, fresh.
      vi.spyOn(link.session, "pollNow").mockImplementation(() => {
        asked.push(link.myPubKeyZ32);
        presence = { online: true, lastPacketAt: Date.now(), seenAt: Date.now(), services: [] };
        inner.session.events.onPresence(presence);
      });
      vi.spyOn(link.session, "expectPeer").mockImplementation(() => { offersAwaited.push(link.myPubKeyZ32); });
      vi.spyOn(link.session, "publishedRecently").mockReturnValue(false);
      vi.spyOn(link.session, "refreshAdvertisement").mockImplementation(async () => { published.push(link.myPubKeyZ32); });
      vi.spyOn(link as unknown as { dial(): Promise<void> }, "dial").mockImplementation(async () => { edge.dials++; });
    }

    a.node.wake();

    for (const edge of edges) {
      const { link } = edge, inner = link as unknown as Edge, dialler = dials(link);
      expect(asked.filter(k => k === link.myPubKeyZ32)).toHaveLength(1);
      expect(inner.autoConnectFailures, "the wait starts over").toBe(dialler ? 1 : 0);
      // The dialling side dials at once; the other says it is here and looks fast for the member's offer.
      expect(edge.dials).toBe(dialler ? 1 : 0);
      if (!dialler) {
        expect(published).toContain(link.myPubKeyZ32);
        expect(offersAwaited).toContain(link.myPubKeyZ32);
      }
    }
  }, 30_000);

  it("back after a restart, a member live then whose packet no read finds is reconnecting only for presence's window", async () => {
    const a = await adminOf(["bob"]);
    const [bob] = a.members;
    await vi.waitFor(async () => expect((await db.getLinks()).find(l => l.id === bob.linkId)?.edgeLive).toBe(true));
    await a.node.shutdown();
    nodes.splice(nodes.indexOf(a.node), 1);

    // The app starts again; the member's app stays closed and the relays hold no packet of it (`resolve` finds none).
    const transport = { publish: vi.fn(async () => {}), resolve: vi.fn(async () => null), describe: () => ({ protocol: "in-process", relays: [] }) };
    const node = new GhostlyNode({ onState: vi.fn(), onMessages: vi.fn(), onCallSignal: vi.fn() } as never, { transport, automaticWallets: false });
    nodes.push(node);
    await node.start();
    const inner = node as unknown as Inner;
    await startedEdge(() => [...inner.links.values()].find(live => live.stored.id === bob.linkId));
    const edge = () => node.getState().groups.find(g => g.id === a.groupId)?.members.find(m => m.key === bob.key)?.edge;
    // The resume is under way: its reads and its dial go in the first seconds.
    expect(edge()?.reconnecting).toBe(true);
    // Ten minutes on, nothing of the member read: it is not dialled (no presence), so not "Reconnecting…" for good.
    const later = Date.now() + 11 * 60_000;
    vi.spyOn(Date, "now").mockReturnValue(later);
    try { expect(edge()).not.toHaveProperty("reconnecting"); }
    finally { vi.mocked(Date.now).mockRestore(); }
  }, 30_000);
});

describe("a profile no longer in a private group", () => {
  it("is refused a pin with the group's reason, as a reaction is, and nothing is pinned", async () => {
    const { node, inner, groupId } = await adminOf([]);
    const chat = `group:${groupId}`;
    const said = await node.sendGroupMessage({ groupId, text: "before" });
    const messageId = (said as { messageId: string }).messageId;
    // As the group shows to a member the admin removed (`group-removed`): the reason, and no sending.
    const view = inner.groups.view(groupId)!;
    vi.spyOn(inner.groups, "view").mockImplementation(id => id === groupId ? { ...view, status: "removed", statusReason: "You were removed from this group", canSend: false } : undefined);
    expect(await node.react({ linkId: chat, messageId, emoji: "👍" })).toEqual({ error: "You were removed from this group", refused: true });
    expect(await node.pinMessage({ linkId: chat, messageId })).toEqual({ error: "You were removed from this group", refused: true });
    expect(await node.pinMessage({ linkId: chat, remove: true })).toEqual({ error: "You were removed from this group", refused: true });
    vi.restoreAllMocks();
    expect(inner.groups.view(groupId)?.pin).toBeUndefined();
  }, 30_000);

  it("is refused an edit and a delete for everyone with the group's reason, and the message stays as it was", async () => {
    const { node, inner, groupId } = await adminOf([]);
    const chat = `group:${groupId}`;
    const said = await node.sendGroupMessage({ groupId, text: "before" });
    const messageId = (said as { messageId: string }).messageId;
    const view = inner.groups.view(groupId)!;
    vi.spyOn(inner.groups, "view").mockImplementation(id => id === groupId ? { ...view, status: "removed", statusReason: "You were removed from this group", canSend: false } : undefined);
    expect(await node.editMessage({ linkId: chat, messageId, text: "after" })).toEqual({ error: "You were removed from this group", refused: true });
    expect(await node.removeMessage({ linkId: chat, messageId })).toEqual({ error: "You were removed from this group", refused: true });
    vi.restoreAllMocks();
    const kept = await node.getMessage(chat, messageId);
    expect(kept?.text).toBe("before");
    expect(kept?.removed).toBeFalsy();
  }, 30_000);
});

describe("my message in a private group deleted for everyone", () => {
  it("leaves no frame of it with its text in the group's rows once its quotes are forgotten (`message delete --purge`)", async () => {
    const { node, groupId, admit } = await adminOf(["bob"]);
    const chat = `group:${groupId}`;
    const said = await node.sendGroupMessage({ groupId, text: "token sk-made-up-0123456789" });
    const messageId = (said as { messageId: string }).messageId;
    // A commit after it: the record is written whole, its copy of my last frames with it.
    await admit();
    await node.sendGroupMessage({ groupId, text: "the next one" });
    const row = (await node.getMessage(chat, messageId))!;
    // Each row that holds my last frames (the record, the small row and the frames' own rows): which keep a text, by number.
    const texts = async () => {
      const record = (await db.getGroups()).find(g => g.id === groupId)!.state!.sent;
      const live = [...(await db.getGroupLive()).get(groupId)!.state.sent!, ...(await db.getGroupFrames()).get(groupId) ?? []];
      const ids = (sent: typeof live) => sent.filter(f => f.c).map(f => `${f.s}:${f.e}:${f.n}`);
      return { record: ids(record).includes(messageId), live: ids(live).includes(messageId), next: ids(live).length };
    };
    expect(await texts()).toEqual({ record: true, live: true, next: 2 });
    expect(await node.removeMessage({ linkId: chat, messageId })).toMatchObject({ error: null });
    await node.forgetQuotesOf(row);
    expect(await texts()).toEqual({ record: false, live: false, next: 1 });
  }, 30_000);

  /*
   * Said with nobody online, the removal is handed to the group at once and no member takes it: leaving the group then
   * would drop it with the group's record, and the members keep the message. The group's view counts it (what Leave
   * group says), across a restart too, until an edge takes it.
   */
  it("is counted in the group's view while no member took it, across a restart, and not once one did", async () => {
    const { node, groupId, session, members: [away] } = await adminOf(["away"]);
    const chat = `group:${groupId}`;
    const { messageId } = await node.sendGroupMessage({ groupId, text: "oops" }) as { messageId: string };
    const shown = (on: GhostlyNode) => on.getState().groups.find(g => g.id === groupId)?.removalsPending;
    expect(shown(node)).toBeUndefined();
    expect(await node.removeMessage({ linkId: chat, messageId })).toMatchObject({ error: null });
    await vi.waitFor(() => expect(shown(node)).toBe(1));
    // What `group leave` / `group forget` wait on (the CLI's --force): handed to the group, so no longer `pending`, but
    // taken by nobody. Read as `pending` only, it was [] here and the leave went through.
    expect(node.removalsPending({ linkId: chat })).toEqual([messageId]);

    await node.shutdown();
    nodes.splice(nodes.indexOf(node), 1);
    const transport = { publish: vi.fn(async () => {}), resolve: vi.fn(async () => null), describe: () => ({ protocol: "in-process", relays: [] }) };
    const again = new GhostlyNode({ onState: vi.fn(), onMessages: vi.fn(), onCallSignal: vi.fn() } as never, { transport, automaticWallets: false });
    nodes.push(again);
    await again.start();
    expect(shown(again)).toBe(1);

    // The member comes up, its sync holding nothing of mine, and is handed the removal: it reached the group.
    const inner = again as unknown as Inner, live = await startedEdge(() => [...inner.links.values()].find(l => l.stored.id === away.linkId));
    const wire = { open: false, groups: true };
    standIn(live.link, wire, []);
    const events = (live.link as unknown as { options: { events: EdgeEvents } }).options.events;
    wire.open = true;
    events.onDataLinkState("open");
    events.onGroupsSupport(true);
    await settle();
    const top = inner.groups.sessions.get(groupId) ?? session;
    await events.onGroupFrame({ t: "group-sync", g: groupId, e: top.epoch, h: commitHash(top.top), have: {}, secrets: [], mt: "" });
    await vi.waitFor(() => expect(shown(again)).toBeUndefined());
    expect(again.removalsPending({ linkId: chat })).toEqual([]);
  }, 30_000);

  // Alone in the group, nobody is there to take it: leaving waits on nothing, as Leave group says nothing then.
  it("waits on nothing in a group with nobody else in it", async () => {
    const { node, inner, groupId } = await adminOf([]);
    const chat = `group:${groupId}`;
    const { messageId } = await node.sendGroupMessage({ groupId, text: "oops" }) as { messageId: string };
    expect(await node.removeMessage({ linkId: chat, messageId })).toMatchObject({ error: null });
    await settle();
    expect(inner.groups.removals(groupId).map(r => r.id)).toEqual([messageId]);
    expect(node.removalsPending({ linkId: chat })).toEqual([]);
  }, 30_000);
});

describe("a hub and an edge to someone out of the roster", () => {
  const [admin, hub, member, gone] = ["admin", "hub", "member", "gone"];
  // Epochs 0 to 2 have `gone`; the commit of epoch 3 takes it out; 4 is a change after.
  const roster = (...keys: string[]) => keys.map((key, i) => [key, i ? "member" : "admin"]);
  const chain = [roster(admin), roster(admin, hub, gone), roster(admin, hub, gone, member), roster(admin, hub, member), roster(admin, hub, member)]
    .map((m, e) => ({ e, m, by: admin })) as unknown as GroupCommit[];
  const session = { roster: chain[4].m, myKey: hub, state: { chain },
    handOnTo: (to: string, frame: GroupEdgeFrame) => frame.t === "group-commit" ? { ...frame, secret: `sealed for ${to}` } : frame } as unknown as GroupSession;

  function hubs() {
    const sent: { to: string; frame: { t: string; commit?: { e: number } } }[] = [];
    const edges = new Map([[admin, "e-admin"], [member, "e-member"], [gone, "e-gone"]]);
    const host = { edges: () => edges, linkReady: () => true, sendOnLink: (id: string, frame: object) => { sent.push({ to: id, frame: frame as { t: string } }); } } as unknown as GroupsHost;
    const mesh = new MeshHubs(host, { stored: () => undefined, save: () => {} });
    const inner = mesh as unknown as { get(groupId: string, now: number): { hub: boolean }; sayReach(groupId: string, session: GroupSession, live: unknown, now: number): void };
    const live = inner.get("g", 1_000);
    live.hub = true;
    return { mesh, inner, live, sent };
  }

  it("the epoch a key left at is the one after the last roster that had it", () => {
    expect(removalEpoch(chain, gone)).toBe(3);
    expect(removalEpoch(chain, member)).toBe(5);
    expect(removalEpoch(chain, "stranger")).toBe(-1);
  });

  it("passes on to it the commit that took it out, and no commit after, nor anything else", () => {
    const { mesh, sent } = hubs();
    const commit = (e: number) => ({ t: "group-commit", g: "g", commit: chain[e] }) as unknown as GroupEdgeFrame;
    const message = { t: "group-msg", g: "g", e: 4, s: admin, n: 0 } as unknown as GroupEdgeFrame;
    mesh.passOn("g", session, admin, [commit(3), commit(4), message]);
    expect(sent.filter(s => s.to === "e-gone").map(s => [s.frame.t, s.frame.commit?.e])).toEqual([["group-commit", 3]]);
    expect(sent.filter(s => s.to === "e-member").map(s => s.frame.t)).toEqual(["group-commit", "group-commit", "group-msg"]);
  });

  it("passes a commit on to a member with the epoch's secret sealed for it, and none to someone taken out", () => {
    const { mesh, sent } = hubs();
    mesh.passOn("g", session, admin, [{ t: "group-commit", g: "g", commit: chain[3] } as unknown as GroupEdgeFrame]);
    const secrets = Object.fromEntries(sent.map(s => [s.to, (s.frame as { secret?: string }).secret]));
    expect(secrets).toEqual({ "e-member": `sealed for ${member}`, "e-gone": undefined });
  });

  it("does not tell it whom the hub reaches", () => {
    const { inner, live, sent } = hubs();
    inner.sayReach("g", session, live, 100_000);
    expect(sent.map(s => s.to).sort()).toEqual(["e-admin", "e-member"]);
    expect(sent.every(s => !(s.frame as unknown as { k: string[] }).k.includes(gone))).toBe(true);
  });
});

describe("a member's pins in a private group are paced, and one that changes nothing costs nothing", () => {
  it("copies of an older signed pin check no signature and read no history; newer ones are taken at the window's pace", async () => {
    const { node, inner, groupId, session, members: [bob, carol] } = await adminOf(["bob", "carol"]);
    // The clock the windows count by, moved on below past bob's.
    const real = Date.now.bind(Date);
    let ahead = 0;
    const clock = vi.spyOn(Date, "now").mockImplementation(() => real() + ahead);
    const chat = `group:${groupId}`, absent = `${bob.key}:1:999999999`;
    const said = await node.sendGroupMessage({ groupId, text: "the one pinned" });
    const messageId = (said as { messageId: string }).messageId;
    // Signed by a member before the pin shown now, naming a message that is not here.
    const older = session.pinFrame({ id: absent, n: Date.now() - 60_000 });
    expect((await node.pinMessage({ linkId: chat, messageId })).error).toBeNull();
    const shown = () => node.getState().groups.find(g => g.id === groupId)?.pin;
    const pinned = shown();
    expect(pinned?.messageId).toBe(messageId);

    const histories = vi.spyOn(db, "getMessages"), checks = vi.spyOn(session, "signedPin");
    const read = () => histories.mock.calls.filter(([c]) => c === chat).length;
    for (let i = 0; i < 20; i++) await bob.events.onGroupFrame(structuredClone(older));
    await settle();
    expect(checks).toHaveBeenCalledTimes(0);
    expect(read()).toBe(0);
    expect(shown()).toEqual(pinned);

    // Newer ones, from another member's edge: the window's worth is taken, each reading one row and never the history.
    carol.sent.length = 0;
    const n = Date.now() + 1000;
    for (let i = 0; i < PIN_LIMITS.receive + 5; i++) await carol.events.onGroupFrame(session.pinFrame({ id: absent, n: n + i }));
    await settle();
    expect(checks).toHaveBeenCalledTimes(PIN_LIMITS.receive);
    expect(read()).toBe(0);
    expect(shown()).toMatchObject({ id: absent, by: "me" });
    expect(shown()?.messageId).toBeUndefined();
    // And bob's window is still full of the copies: a newer pin over his edge waits for the next one, then is taken
    // once it has room, read at the next tick: the newest held from each edge (carol's n + 14, bob's n + 100), not each
    // one dropped.
    await bob.events.onGroupFrame(session.pinFrame({ id: absent, n: n + 99 }));
    await bob.events.onGroupFrame(session.pinFrame({ id: "", n: n + 100 }));
    await bob.events.onGroupFrame(session.pinFrame({ id: absent, n: n + 98 }));
    await settle();
    expect(checks).toHaveBeenCalledTimes(PIN_LIMITS.receive);
    expect(shown()?.id).toBe(absent);
    await inner.groups.tick();
    expect(checks).toHaveBeenCalledTimes(PIN_LIMITS.receive);
    ahead = PIN_LIMITS.windowMs + 1;
    await inner.groups.tick();
    await settle();
    expect(checks).toHaveBeenCalledTimes(PIN_LIMITS.receive + 2);
    expect(shown()?.id).toBe("");
    expect(inner.groups.pinOf(groupId)?.n).toBe(n + 100);
    await inner.groups.tick();
    expect(checks).toHaveBeenCalledTimes(PIN_LIMITS.receive + 2);
    expect(read()).toBe(0);
    clock.mockRestore();
  });
});

/**
 * A pin that came before its message (pinned while I was away: the pin goes as an edge opens, the catch-up brings the
 * line a moment later) names the row once the row is here, as a 1:1 chat's does. It kept `messageId` null for good.
 */
describe("a private group's pin that came before its message", () => {
  it("names the row once it comes, and no other row names it", async () => {
    const { node, inner, groupId, session, members: [bob] } = await adminOf(["bob"]);
    const chat = `group:${groupId}`;
    const store = (inner as unknown as { storeNewMessage(message: StoredMessage): Promise<boolean> }).storeNewMessage.bind(inner);
    const row = (id: string, text: string): StoredMessage => ({ linkId: chat, id, text, sender: "peer", member: bob.key, timestamp: Date.now() } as StoredMessage);
    const shown = () => node.getState().groups.find(g => g.id === groupId)?.pin;
    const late = `${bob.key}:1:3`;
    await bob.events.onGroupFrame(session.pinFrame({ id: late, n: Date.now() }));
    await vi.waitFor(() => expect(shown()?.id).toBe(late));
    expect(shown()?.messageId).toBeUndefined();
    expect(await store(row(late, "pinned before it came"))).toBe(true);
    await vi.waitFor(() => expect(shown()).toMatchObject({ id: late, messageId: late }));
    expect(inner.groups.pinOf(groupId)?.messageId).toBe(late);

    // A newer pin of a message not here yet, then another member's row: the pin stays without a row.
    const later = `${bob.key}:1:5`;
    await bob.events.onGroupFrame(session.pinFrame({ id: later, n: Date.now() + 1000 }));
    await vi.waitFor(() => expect(shown()?.id).toBe(later));
    expect(await store(row(`${bob.key}:1:4`, "not the pinned one"))).toBe(true);
    await settle();
    expect(shown()?.messageId).toBeUndefined();
    expect(await store(row(later, "pinned too"))).toBe(true);
    await vi.waitFor(() => expect(shown()).toMatchObject({ id: later, messageId: later }));
  }, 30_000);
});

/**
 * A group has no receipts: `group react --wait sent` waits for an edge to take my reaction (`groupTaken`), as `group
 * send` does for a message. A one-shot's reaction counted for nothing, so the CLI could only leave before it went.
 */
describe("my reaction in a private group counts once an edge took it", () => {
  it("each open edge that takes it counts; one that was down counts when it opens and hears it again", async () => {
    const { node, groupId, members: [bob, away] } = await adminOf(["bob", "away"]);
    const chat = `group:${groupId}`;
    const { messageId } = await node.sendGroupMessage({ groupId, text: "react to me" }) as { messageId: string };
    const first = await node.react({ linkId: chat, messageId, emoji: "👍" });
    expect(first).toEqual({ error: null, n: expect.any(Number) });
    const taken = (n: number) => node.groupTaken({ groupId, messageId, reaction: n });
    expect(frames(bob).filter(f => f.t === "group-react")).toHaveLength(1);
    expect(taken(first.n!)).toBe(1);
    // A new reaction is a new number: the old one taken says nothing of it, and it is not taken while nobody is there.
    bob.wire.open = false;
    bob.events.onDataLinkState("closed");
    const second = await node.react({ linkId: chat, messageId, emoji: "🎉" });
    expect(second.n).toBeGreaterThan(first.n!);
    expect(taken(second.n!)).toBe(0);
    // The member that was away comes up and hears my latest reaction again: that edge took it.
    await away.comeUp();
    await vi.waitFor(() => expect(taken(second.n!)).toBe(1));
    expect(frames(away).filter(f => f.t === "group-react")).toMatchObject([{ n: second.n, e: "🎉" }]);
  }, 30_000);
});

/**
 * `pin <group> --wait sent` waits for an edge to take my pin (`groupTaken` with its number), as `group react` does for
 * a reaction. A one-shot's pin counted for nothing, so the CLI answered before it went and the pin left with it.
 */
describe("my pin in a private group counts once an edge took it", () => {
  it("each open edge that takes it counts; one that was down counts when it opens and hears it", async () => {
    const { node, groupId, members: [bob, away] } = await adminOf(["bob", "away"]);
    const chat = `group:${groupId}`;
    const { messageId } = await node.sendGroupMessage({ groupId, text: "pin me" }) as { messageId: string };
    const first = await node.pinMessage({ linkId: chat, messageId });
    expect(first).toEqual({ error: null, n: expect.any(Number) });
    const taken = (n: number) => node.groupTaken({ groupId, messageId, pin: n });
    expect(frames(bob).filter(f => f.t === "group-pin")).toHaveLength(1);
    expect(taken(first.n!)).toBe(1);
    // An unpin is a new number: the pin taken says nothing of it, and it is not taken while nobody is there.
    bob.wire.open = false;
    bob.events.onDataLinkState("closed");
    const second = await node.pinMessage({ linkId: chat, remove: true });
    expect(second.n).toBeGreaterThan(first.n!);
    expect(taken(second.n!)).toBe(0);
    // The member that was away comes up and hears the group's pin: that edge took it.
    await away.comeUp();
    await vi.waitFor(() => expect(taken(second.n!)).toBe(1));
    expect(frames(away).filter(f => f.t === "group-pin")).toMatchObject([{ n: second.n, id: "" }]);
  }, 30_000);

  it("a pin whose message was deleted for everyone shows unpinned, and there is nothing to unpin: no unpin goes", async () => {
    const { node, groupId, members: [bob] } = await adminOf(["bob"]);
    const chat = `group:${groupId}`;
    const { messageId } = await node.sendGroupMessage({ groupId, text: "pin me" }) as { messageId: string };
    expect(await node.pinMessage({ linkId: chat, messageId })).toEqual({ error: null, n: expect.any(Number) });
    expect(await node.removeMessage({ linkId: chat, messageId })).toMatchObject({ error: null });
    await vi.waitFor(() => expect(node.getState().groups.find(g => g.id === groupId)?.pin?.id ?? "").toBe(""));
    const pins = frames(bob).filter(f => f.t === "group-pin").length;
    expect(await node.pinMessage({ linkId: chat, remove: true })).toEqual({ error: "Nothing is pinned in this group" });
    expect(frames(bob).filter(f => f.t === "group-pin")).toHaveLength(pins);
  }, 30_000);
});
/**
 * A one-shot `group rename` waits for an edge to take the new name (`groupChangeTaken`), as `group react` does for a
 * reaction. Nothing counted it, so the CLI answered at once and left before any edge was open: the members kept the old name.
 */
describe("my rename of a private group counts once an edge took it", () => {
  it("each open edge that takes it counts; one that was down counts when it opens and hears it", async () => {
    const { node, groupId, session, members: [bob, away] } = await adminOf(["bob", "away"]);
    const taken = () => node.groupChangeTaken({ groupId, change: "meta" });
    expect(taken()).toBe(0);
    await node.renameGroup({ groupId, name: "Ghosts, renamed" });
    expect(frames(bob).filter(f => f.t === "group-meta")).toHaveLength(1);
    expect(taken()).toBe(1);
    // A new rename is a new statement: the old one taken says nothing of it, and it is not taken while nobody is there.
    bob.wire.open = false;
    bob.events.onDataLinkState("closed");
    await node.renameGroup({ groupId, name: "Ghosts, again" });
    expect(taken()).toBe(0);
    // The member that was away comes up, its sync holding no statement, and is handed the newest: that edge took it.
    await away.comeUp();
    await away.events.onGroupFrame({ t: "group-sync", g: groupId, e: session.epoch, h: commitHash(session.top), have: {}, secrets: [], mt: "" });
    await vi.waitFor(() => expect(taken()).toBe(1));
  }, 30_000);
});

