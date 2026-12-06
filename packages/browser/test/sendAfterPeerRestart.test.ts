import "fake-indexeddb/auto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { GhostLink, RELAY_POLL_INTERVALS, emptyDhtDeliveryState, identityFromSeedB64, type DhtDeliveryState, type PkarrTransport } from "@ghostly/core";
import { GhostlyNode } from "../src/engine/node";
import { db } from "../src/engine/db";
import { STORES, transact } from "../src/shared/idb";
import type { StoredLink } from "../src/shared/types";
import { DESKTOP_NETWORK, MemoryPkarr, closeWorld, fakePeerConnection, invitationWhere, killRtc, run, useFakeWorld, type Side } from "../../core/test/support/pairingWorld";

// covers: chat.paired.reconnect, core.liveness

/**
 * A contact's text sent right after the other side's app started again, its data link left half-open on the contact's
 * side (an extension's peer whose offscreen document went, a tab killed): the text went on that link, nowhere, and
 * waited for the contact's next liveness ping to go unanswered (up to 15 s, and 4 s more) before the restarted app's
 * new packet was read and the text went again on the new session: 19-41 s in about 1 restart of 8 between two
 * extensions.
 *
 * The contact is an engine (its outbox, which sends an unconfirmed text again once the session it went on is gone);
 * the app is a link as the engine makes one. Both over WebRTC (pairingWorld), an in-memory relay with the network's
 * delays, fake time.
 */

const peerKeyOf = (side: Side) => identityFromSeedB64(side.seedB64).pubKeyZ32;

interface Requests { gets: number; puts: number }
function counted(pkarr: MemoryPkarr, requests: Requests): PkarrTransport {
  const inner = pkarr.transport();
  return {
    publish: async (identity, records) => { requests.puts++; return inner.publish(identity, records); },
    resolve: async (key, options) => { requests.gets++; return inner.resolve(key, options); },
    describe: inner.describe,
  };
}

const links: GhostLink[] = [];
const nodes: GhostlyNode[] = [];
interface App { link: GhostLink; got: { id: string; text: string; via: string; at: number }[]; dhtState: DhtDeliveryState }
/** The app's side, its chat open: a link as the engine makes one. `resume`: it was live when it last ran. */
function startApp(me: Side, contact: Side, pkarr: MemoryPkarr, dhtState: DhtDeliveryState, resume: boolean): App {
  const app = { got: [], dhtState } as unknown as App;
  app.link = new GhostLink({
    params: me.params, rtcAvailable: true,
    pairing: { credentials: { seedB64: me.seedB64, peerKey: peerKeyOf(contact) }, pinPeer: async () => {}, trustOnFirstUse: true },
    dht: { state: dhtState, save: async (state) => { app.dhtState = state; } },
    native: { peerTransports: ["webrtc/1"], peerFallback: true, automatic: true },
    ...(resume ? { resume: "webrtc/1" as const } : {}),
    madeAt: Date.now() - 30 * 86_400_000, transport: pkarr.transport(), pollIntervals: RELAY_POLL_INTERVALS, autoConnect: true,
    createPeerConnection: () => fakePeerConnection("app"),
    localFetch: vi.fn(), getServices: () => [{ id: "chat", type: "chat" }], getHostedHttpService: () => undefined,
    events: { onMessage: (m) => { app.got.push({ id: m.id, text: m.text, via: m.via, at: Date.now() }); } },
  });
  links.push(app.link); app.link.start(); app.link.setChatActive(true);
  if (app.link.myPubKeyZ32 < me.params.peerPubKeyZ32) void app.link.connect().catch(() => {});
  return app;
}

async function settled<T>(work: Promise<T>): Promise<T> {
  let done = false;
  void work.finally(() => { done = true; }).catch(() => {});
  for (let i = 0; !done && i < 600; i++) await run(100);
  return work;
}

beforeEach(async () => {
  useFakeWorld();
  await transact([STORES.links, STORES.messages], (s) => { s[STORES.links].clear(); s[STORES.messages].clear(); });
  await db.putSettings({ online: true, nick: "", relays: [], iceServers: [], mints: [], mintsInitialized: true });
  vi.stubGlobal("RTCPeerConnection", class { constructor() { return fakePeerConnection("contact"); } });
});
afterEach(async () => {
  await settled(Promise.all([...nodes.splice(0).map((node) => node.shutdown()), ...links.splice(0).map((link) => link.stop(false))]));
  await closeWorld();
  vi.unstubAllGlobals();
}, 120_000);

/** The contact's engine and the app, paired and live over WebRTC, the contact's chat open. `restarts`: which key the app has. */
async function live(restarts: "lower" | "higher") {
  const pkarr = new MemoryPkarr(DESKTOP_NETWORK);
  const made = invitationWhere("inviter");
  const [appSide, contactSide] = restarts === "lower" ? [made.inviter, made.joiner] : [made.joiner, made.inviter];
  const requests: Requests = { gets: 0, puts: 0 };
  const row = {
    ...contactSide.params, id: "chat-0", label: "app", createdAt: contactSide.createdAt, participationSeed: contactSide.seedB64,
    pairedPeerKey: peerKeyOf(appSide), peerTrust: { version: 1, verifiedKey: peerKeyOf(appSide) }, peerTransports: ["webrtc/1"],
  } as unknown as StoredLink;
  await db.putLink(row);
  const node = new GhostlyNode({ onState: () => {}, onMessages: () => {}, onCallSignal: () => {} }, {
    transport: counted(pkarr, requests), automaticWallets: false, nativeTransports: {}, singleDevice: true,
  });
  nodes.push(node);
  await settled(node.start());
  node.setActiveLink({ linkId: row.id });
  const app = startApp(appSide, contactSide, pkarr, emptyDhtDeliveryState(), false);
  const contactLink = () => node["links"].get(row.id)?.link as GhostLink | undefined;
  for (let t = 0; t < 120_000 && !(contactLink()?.isDataLinkOpen && app.link.isDataLinkOpen); t += 100) await run(100);
  expect(contactLink()?.isDataLinkOpen && app.link.isDataLinkOpen, "live at first").toBe(true);
  return { pkarr, node, row, app, appSide, contactSide, requests, contactLink };
}

/** Runs on until the app has `text` (or `limitMs` passes): how long after `from` it came. */
async function arrival(app: () => App, text: string, from: number, limitMs = 60_000): Promise<number> {
  for (let t = 0; t < limitMs; t += 100) {
    const got = app().got.find((m) => m.text === text);
    if (got) return got.at - from;
    await run(100);
  }
  return Infinity;
}

describe("a text sent right after the contact's app started again, the data link left half-open on this side", () => {
  /**
   * `liveForMs`: how long the chat was live before the app went, which sets where the contact's liveness pings fall
   * (every 15 s from the open). The app is back 300 ms later, as an offscreen document is, and the contact writes
   * 200 ms after that.
   */
  it.each([
    ["lower", 1_000], ["lower", 8_000], ["lower", 13_000], ["higher", 1_000], ["higher", 8_000], ["higher", 13_000],
  ] as const)("the app with the %s key, live %i ms before it went: the text arrives within seconds, once", async (restarts, liveForMs) => {
    const t = await live(restarts);
    await run(liveForMs);
    expect(t.contactLink()?.isDataLinkOpen, "still live").toBe(true);
    // The app's peer goes with nothing said, and the contact's connection never says so.
    killRtc("app", undefined, 10 * 60_000);
    await settled(t.app.link.stop(false));
    links.splice(links.indexOf(t.app.link), 1);
    await run(300);
    const app = startApp(t.appSide, t.contactSide, t.pkarr, t.app.dhtState, true);
    await run(200);
    const sentAt = Date.now();
    expect((await t.node.sendMessage({ linkId: t.row.id, text: "are you back?" })).error).toBeNull();
    const ms = await arrival(() => app, "are you back?", sentAt);
    // Before: 19.5, 15.2 and 7.2 s (lower key), 19.8, 15.5 and 7.5 s (higher), by where the next ping fell; 5.2-5.5 s now.
    expect(ms, "from the send to the app").toBeLessThanOrEqual(6_000);
    await run(30_000);
    const copies = app.got.filter((m) => m.text === "are you back?");
    expect(copies, "one bubble").toHaveLength(1);
    expect(new Set(app.got.map((m) => m.id)).size, "no id twice").toBe(app.got.length);
  }, 300_000);

  it("on a session that answers, texts go as before: nothing more is read or written on the relays", async () => {
    const t = await live("lower");
    await run(30_000);
    const poll = vi.spyOn(t.contactLink()!.session, "pollNow");
    // Two windows of a minute each, the same pace of reads and records: the first with no text, the second with one
    // every 6 s.
    const window = async (texts: boolean) => {
      const from = { ...t.requests };
      for (let i = 0; i < 10; i++) {
        if (texts) expect((await t.node.sendMessage({ linkId: t.row.id, text: `text ${i}` })).error).toBeNull();
        await run(6_000);
      }
      return { gets: t.requests.gets - from.gets, puts: t.requests.puts - from.puts };
    };
    const quiet = await window(false), chatty = await window(true);
    console.log("HEALTHY", quiet, chatty);
    expect(chatty).toEqual(quiet);
    expect(poll, "no read for an answer late").not.toHaveBeenCalled();
    for (let i = 0; i < 10; i++) expect(t.app.got.filter((m) => m.text === `text ${i}`).map((m) => m.via), `text ${i}`).toEqual(["datalink"]);
  }, 300_000);
});
