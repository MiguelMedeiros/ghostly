// covers: extension.engine
import "fake-indexeddb/auto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { GhostRecord, Identity, PkarrTransport } from "@ghostly/core";
import { GhostlyNode } from "../src/engine/node";
import { db } from "../src/engine/db";
import { copyingSink } from "../src/engine/copyingSink";
import type { EngineClientSink } from "../src/engine/server";
import { STORES, transact } from "../src/shared/idb";
import type { PostedEvent } from "../src/shared/rpc";
import type { EngineState, StoredPayment } from "../src/shared/types";

/*
 * The extension's port copies each state to each page. A state leaves the payments out while they are the object this
 * page was sent last (`copyingSink`), but one status flip makes that object again (`PaymentBook.views`), and every
 * payment went to every page: 1.6 MB at 5,000 payments, two or three times per Cashu send. Now only the payments whose
 * view changed go, with the ids gone, and the page puts them over the ones it has (`keptState`). The engine here is a
 * real GhostlyNode on fake-indexeddb; each page is the real page client (`platform/engine`) behind a JSON copy.
 */

const transport: PkarrTransport = {
  publish: async (_identity: Identity, _records: GhostRecord[]) => {},
  publishPayload: async () => {},
  resolve: async () => null,
  describe: () => ({ protocol: "none", relays: [] }),
};

/** A Cashu token: money, which stays with the engine and is never posted. */
const TOKEN = `cashuB${"t".repeat(120)}`;
const idOf = (i: number) => `p${String(i).padStart(5, "0")}`;
const record = (i: number, linkId = `chat-${i % 7}`): StoredPayment => ({
  id: idOf(i), linkId, kind: i % 3 ? "payment" : "request", direction: i % 2 ? "out" : "in", amount: 100 + i, unit: "sat",
  state: "settled", createdAt: 1_700_000_000_000 + i, network: "testnet",
  ...(i % 3 ? {} : { invoice: `lntbs1${"q".repeat(394)}`, mints: ["https://testnut.cashu.space"] }),
  ...(i % 5 === 1 ? { token: TOKEN } : {}),
} as StoredPayment);

type Desk = {
  save(payment: StoredPayment): Promise<void>;
  payment(id: string): StoredPayment | undefined;
  records(): StoredPayment[];
  forgetLink(linkId: string): Promise<void>;
};

const nodes: GhostlyNode[] = [];
beforeEach(async () => {
  const stores = [STORES.settings, STORES.links, STORES.messages, STORES.payments];
  await transact(stores, (s) => { for (const name of stores) s[name].clear(); });
});
afterEach(async () => { for (const node of nodes.splice(0)) await node.shutdown().catch(() => {}); vi.restoreAllMocks(); });

/** An engine whose desk keeps `count` payments. */
async function engineWith(count: number) {
  await transact([STORES.payments], (s) => { for (let i = 0; i < count; i++) s[STORES.payments].put(record(i)); });
  await db.putSettings({ online: false, nick: "", relays: [], iceServers: [], mints: [], mintsInitialized: true });
  const node = new GhostlyNode({ onState: () => {}, onMessages: () => {}, onCallSignal: () => {} }, { transport, automaticWallets: false });
  nodes.push(node);
  await node.start();
  const desk = (node as unknown as { desk: Desk }).desk;
  expect(desk.records()).toHaveLength(count);
  return { node, desk };
}

/** The engine's payments as a page must have them: what a JSON copy of them holds, in the same order. */
const engineSide = (node: GhostlyNode) => JSON.parse(JSON.stringify(node.getState().payments)) as EngineState["payments"];

const flip = (payment: StoredPayment): StoredPayment => ({ ...payment, state: payment.state === "settled" ? "failed" : "settled" });

describe("a payment change over the extension's port", () => {
  for (const count of [100, 1_000, 5_000]) {
    it(`posts the changed payment, not all ${count.toLocaleString("en")} of them`, async () => {
      const { node, desk } = await engineWith(count);
      const posted: string[] = [];
      const sink = copyingSink((message) => { if (message.kind === "state") posted.push(JSON.stringify(message)); });
      const post = () => sink.post({ kind: "state", state: node.getState() });
      post();
      // A request withdrawn and put back: two changes of one payment.
      const request = desk.payment(idOf(0))!;
      await desk.save(flip(request));
      post();
      await desk.save(request);
      post();
      // The wallet goes again whenever the engine's object is a new one (the sink's rule for it, not this one): a refresh
      // the saves scheduled (WALLET_CHANGE_MS) lands between two posts on a slow runner, so a change counts without it.
      const withoutWallet = (text: string) => { const { state, ...message } = JSON.parse(text); delete state.wallet; return JSON.stringify({ ...message, state }).length; };
      const [first, ...changes] = [posted[0].length, ...posted.slice(1).map(withoutWallet)];
      const rest = JSON.stringify({ kind: "state", state: { ...node.getState(), payments: {}, wallet: undefined } }).length;
      console.info(`payments ${count}: first state ${first} B, each change ${changes.join(", ")} B (the state without payments ${rest} B)`);
      expect(first).toBeGreaterThan(rest + count * 250);
      for (const bytes of changes) expect(bytes).toBeLessThan(rest + 1_500);
      expect(posted.some((text) => text.includes(TOKEN))).toBe(false);
      // The flip is the change sent.
      const change = JSON.parse(posted[1]).state;
      expect(Object.keys(change.payments)).toEqual([idOf(0)]);
      expect(change.payments[idOf(0)].state).toBe("failed");
      expect(change.keptPayments).toEqual({ gone: [] });
    }, 120_000);
  }

  it("a page's payments are the engine's after a seeded run of changes, a page attached midway and a page connected again", async () => {
    const { node, desk } = await engineWith(300);
    const sinks = new Set<EngineClientSink>();
    const sent = { whole: 0, delta: 0, none: 0 };
    const post = () => { const state = node.getState(); for (const sink of sinks) sink.post({ kind: "state", state }); };

    /** A page: the real page client, as its own module (`vi.resetModules`), whose port copies each message as JSON. */
    const page = async () => {
      vi.resetModules();
      const host = await import("../src/host");
      const { engine } = await import("../src/platform/engine");
      let lose = () => {}, connects = 0, connected = false;
      host.setBrowserHost({
        version: "test", features: { shareLocalServices: false, openServices: false }, requestLocalAccess: async () => false, openService: async () => {},
        connect: async (onMessage: (message: PostedEvent) => void, onDisconnect: () => void) => {
          connects++;
          const sink = copyingSink((message) => {
            if (message.kind === "state") {
              if (!("payments" in message.state)) sent.none++;
              else if (message.state.keptPayments) sent.delta++;
              else sent.whole++;
            }
            const text = JSON.stringify(message);
            expect(text.includes(TOKEN)).toBe(false);
            onMessage(JSON.parse(text));
          });
          sinks.add(sink);
          connected = true;
          lose = () => { sinks.delete(sink); connected = false; onDisconnect(); };
          // As the engine server does: a page attached is sent the state at once.
          sink.post({ kind: "state", state: node.getState() });
          return { send: () => {} };
        },
      } as Parameters<typeof host.setBrowserHost>[0]);
      await engine.connect();
      return { engine, lose: () => lose(), connects: () => connects, connected: () => connected };
    };
    const pages = [await page()];
    const same = () => {
      const want = engineSide(node);
      for (const { engine, connected } of pages) {
        if (!connected()) continue;
        expect(engine.state!.payments).toEqual(want);
        expect(Object.keys(engine.state!.payments)).toEqual(Object.keys(want));
      }
    };
    same();

    // mulberry32, seeded: the same run each time.
    let seed = 9903;
    const random = () => {
      seed = (seed + 0x6d2b79f5) | 0;
      let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
    };
    const pick = <T>(list: T[]): T => list[Math.floor(random() * list.length)];
    let next = 300;
    const removed: StoredPayment[] = [];
    const forget = async (linkId: string) => {
      const going = desk.records().filter((p) => p.linkId === linkId);
      await desk.forgetLink(linkId);
      removed.push(...going.filter((p) => !desk.payment(p.id)));
    };

    for (let step = 0; step < 240; step++) {
      if (step === 100) pages.push(await page());
      if (step === 150) pages[0].lose();
      if (step === 165) await vi.waitFor(() => expect(pages[0].connects()).toBe(2), { timeout: 10_000, interval: 50 });
      const roll = random();
      if (roll < 0.35) await desk.save(flip(pick(desk.records())));
      else if (roll < 0.55) {
        // Many at once: flips, amounts, new payments, before one state.
        for (let n = 1 + Math.floor(random() * 20); n > 0; n--) {
          const payment = pick(desk.records());
          await desk.save(random() < 0.5 ? flip(payment) : { ...payment, amount: payment.amount + 1, memo: `step ${step}` });
          if (random() < 0.2) await desk.save(record(next++, `chat-${Math.floor(random() * 7)}`));
        }
      } else if (roll < 0.7) await desk.save(record(next++, `chat-${Math.floor(random() * 7)}`));
      else if (roll < 0.78) await forget(`chat-${Math.floor(random() * 7)}`);
      else if (roll < 0.86 && removed.length) {
        // One gone and kept again, after the page had it gone: new to the page, last in the engine's order.
        const back = removed.splice(Math.floor(random() * removed.length), 1)[0];
        await desk.save(back);
      } else if (roll < 0.92) {
        // Gone and kept again before the next state: the engine's order is not the page's, so they go whole.
        const linkId = `chat-${Math.floor(random() * 7)}`;
        const going = desk.records().filter((p) => p.linkId === linkId && !p.token);
        await forget(linkId);
        for (const payment of going.slice(0, 3)) await desk.save(payment);
      }
      // Else nothing changed: the state leaves the payments out.
      post();
      same();
    }
    expect(pages[0].connects()).toBe(2);
    expect(pages[1].connects()).toBe(1);
    console.info(`states posted: ${sent.delta} with the changed payments only, ${sent.whole} with all of them, ${sent.none} without any`);
    expect(sent.delta).toBeGreaterThan(150);
    expect(sent.whole).toBeLessThan(40);
    expect(sent.none).toBeGreaterThan(5);
  }, 180_000);
});
