import { vi } from "vitest";
import type { StoredLink, StoredMessage } from "../../src/shared/types";
import { FakeNativeNet, fakeDescriptor } from "./fakeNative";

/**
 * Two real engines in one process, Alice and Bob, paired in a 1:1 chat over a stand-in for Iroh. Each runs on its own
 * copy of the engine's modules and its own fake-indexeddb database, so each keeps its own store across a restart, and
 * either can be stopped (away: no relay takes anything for it) and started again.
 */

type Copy = {
  GhostlyNode: typeof import("../../src/engine/node").GhostlyNode;
  db: typeof import("../../src/engine/db").db;
  core: typeof import("@ghostly/core");
};

async function loadCopy(dbName: string): Promise<Copy> {
  vi.resetModules();
  const idb = await import("../../src/shared/idb");
  idb.setDatabaseName(dbName);
  const { GhostlyNode } = await import("../../src/engine/node");
  const { db } = await import("../../src/engine/db");
  return { GhostlyNode, db, core: await import("@ghostly/core") };
}

export type Who = "alice" | "bob";
type Node = InstanceType<Copy["GhostlyNode"]>;
type Live = { stored: StoredLink; link?: { supportsEdits?: boolean; isDataLinkOpen?: boolean } };

let worlds = 0;

export async function twoEngines() {
  const net = new FakeNativeNet();
  net.latencyMs = 1;
  const tag = `${Date.now().toString(36)}-${++worlds}`;
  const copies = { alice: await loadCopy(`two-alice-${tag}`), bob: await loadCopy(`two-bob-${tag}`) };
  const core = copies.alice.core;
  const invitation = core.createLink();
  const seeds = { alice: core.createIdentity().seedB64, bob: core.createIdentity().seedB64 };
  const linkId = `two-${tag}`;
  // Relays down while one side is away: nothing waits for it there.
  const relays = { down: false };
  const transport = { publish: async () => { if (relays.down) throw new Error("Relays unreachable"); }, resolve: async () => null, describe: () => ({ protocol: "in-process", relays: [] }) };
  const ep = { alice: `alice-${tag}`, bob: `bob-${tag}` };
  const other = (who: Who): Who => who === "alice" ? "bob" : "alice";
  const nodes = {} as Record<Who, Node | null>;
  const make = (who: Who) => new copies[who].GhostlyNode({ onState: () => {}, onMessages: () => {}, onCallSignal: () => {} } as never, {
    transport, automaticWallets: false,
    nativeTransports: { "iroh/1": async () => {
      const end = net.endpoint("iroh/1", ep[who]), connect = end.connect.bind(end);
      // The contact's endpoint may not be up yet (the two start a moment apart): tried again for a while.
      end.connect = async descriptor => {
        for (let i = 0; ; i++) {
          try { return await connect(descriptor); } catch (error) { if (i > 100 || !/unavailable/.test(String(error))) throw error; await new Promise(r => setTimeout(r, 20)); }
        }
      };
      return end;
    } },
  } as never);
  for (const who of ["alice", "bob"] as Who[]) {
    const { db } = copies[who];
    await db.putSettings({ online: true, nick: who, relays: [], iceServers: [], mints: [], mintsInitialized: true } as never);
    await db.putLink({ ...(who === "alice" ? invitation.mine : invitation.invite), id: linkId, profile: "paired-chat/1", participationSeed: seeds[who], createdAt: 1,
      pairedPeerKey: core.identityFromSeedB64(seeds[other(who)]).pubKeyZ32, peerTrust: { version: 1 },
      peerTransports: ["iroh/1"], peerFallback: true, preferredTransport: "iroh/1", transportFallback: true,
      peerDescriptors: { "iroh/1": fakeDescriptor("iroh/1", ep[other(who)]) } } as never);
  }
  const node = (who: Who): Node => { const n = nodes[who]; if (!n) throw new Error(`${who} is away`); return n; };
  const live = (who: Who) => (node(who) as unknown as { links: Map<string, Live> }).links.get(linkId);
  const start = async (who: Who) => { nodes[who] = make(who); await nodes[who]!.start(); };
  const stop = async (who: Who) => { await nodes[who]?.shutdown(); nodes[who] = null; };
  for (const who of ["alice", "bob"] as Who[]) await start(who);
  /** Both sides live, each showing edits. */
  const ready = () => vi.waitFor(() => {
    for (const who of ["alice", "bob"] as Who[]) {
      const view = node(who).getState().links.find(l => l.id === linkId);
      if (view?.pairing?.status !== "ready" || !live(who)?.link?.supportsEdits) throw new Error(`${who} is not ready`);
    }
  }, { timeout: 20_000, interval: 10 });
  const rows = async (who: Who): Promise<StoredMessage[]> => (await copies[who].db.getMessages(linkId)).filter(m => !m.joinLine && !m.notice);
  const row = async (who: Who, text: string) => (await rows(who)).find(m => m.text === text);
  /** The chat's row as stored on this side. */
  const storedLink = async (who: Who) => (await copies[who].db.getLinks()).find(l => l.id === linkId);
  /** Bob goes away: his app stops, and no relay takes anything for him. */
  const away = async (who: Who) => {
    relays.down = true;
    await stop(who);
    await vi.waitFor(() => { if (live(other(who))?.link?.isDataLinkOpen) throw new Error("still live"); }, { timeout: 20_000, interval: 10 });
  };
  /** Back: his app starts again, the relays with it, and the chat is live once more. */
  const back = async (who: Who) => { relays.down = false; await start(who); await ready(); };
  const close = async () => { for (const who of ["alice", "bob"] as Who[]) await stop(who).catch(() => {}); };
  return { linkId, node, live, start, stop, ready, rows, row, storedLink, away, back, close };
}
