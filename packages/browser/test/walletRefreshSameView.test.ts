// covers: extension.engine
import "fake-indexeddb/auto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { GhostRecord, Identity, PkarrTransport } from "@ghostly/core";
import { GhostlyNode } from "../src/engine/node";
import { db } from "../src/engine/db";
import { copyingSink } from "../src/engine/copyingSink";
import { STORES, transact } from "../src/shared/idb";
import type { EngineState, StoredPayment } from "../src/shared/types";

/*
 * The extension's port copies each state to each page, and a state carries the wallet only when it is not the object
 * this page was sent last (`copyingSink`). Each payment saved asks for the wallets' view to be made again
 * (`walletChanged`), and that made a new object each time: every open page was sent the whole wallet, its history
 * included, after every payment saved, though nothing in it had changed. A view made again the same is now the one
 * before. The engine here is a real GhostlyNode on fake-indexeddb.
 */

const transport: PkarrTransport = {
  publish: async (_identity: Identity, _records: GhostRecord[]) => {},
  publishPayload: async () => {},
  resolve: async () => null,
  describe: () => ({ protocol: "none", relays: [] }),
};

const TOKEN = `cashuB${"t".repeat(120)}`;
const idOf = (i: number) => `p${String(i).padStart(5, "0")}`;
const record = (i: number): StoredPayment => ({
  id: idOf(i), linkId: `chat-${i % 7}`, kind: i % 3 ? "payment" : "request", direction: i % 2 ? "out" : "in", amount: 100 + i, unit: "sat",
  state: "settled", createdAt: 1_700_000_000_000 + i, network: "testnet",
  ...(i % 3 ? {} : { invoice: `lntbs1${"q".repeat(394)}`, mints: ["https://testnut.cashu.space"] }),
  ...(i % 5 === 1 ? { token: TOKEN } : {}),
} as StoredPayment);

type Desk = { save(payment: StoredPayment): Promise<void>; payment(id: string): StoredPayment | undefined };

const nodes: GhostlyNode[] = [];
beforeEach(async () => {
  const stores = [STORES.settings, STORES.links, STORES.messages, STORES.payments];
  await transact(stores, (s) => { for (const name of stores) s[name].clear(); });
});
afterEach(async () => { for (const node of nodes.splice(0)) await node.shutdown().catch(() => {}); vi.restoreAllMocks(); });

async function engineWith(count: number) {
  await transact([STORES.payments], (s) => { for (let i = 0; i < count; i++) s[STORES.payments].put(record(i)); });
  await db.putSettings({ online: false, nick: "", relays: [], iceServers: [], mints: [], mintsInitialized: true });
  const node = new GhostlyNode({ onState: () => {}, onMessages: () => {}, onCallSignal: () => {} }, { transport, automaticWallets: false });
  nodes.push(node);
  await node.start();
  return { node, desk: (node as unknown as { desk: Desk }).desk };
}

/** What a payment saved asked for done: its view made again (`walletChanged`) and what the wallets await read again (`awaitingSoon`). */
async function settled(node: GhostlyNode) {
  await new Promise((resolve) => setTimeout(resolve, 400));
  await node.refreshWallet();
}

/** A page's port: each state as the JSON it is copied as. */
function page(node: GhostlyNode) {
  const posted: string[] = [];
  const sink = copyingSink((message) => { if (message.kind === "state") posted.push(JSON.stringify(message)); });
  return { posted, post: () => sink.post({ kind: "state", state: node.getState() }), wallets: () => posted.map((text) => JSON.parse(text).state.wallet as EngineState["wallet"] | undefined) };
}

const flip = (payment: StoredPayment): StoredPayment => ({ ...payment, state: payment.state === "settled" ? "failed" : "settled" });

describe("a wallet view made again", () => {
  for (const count of [100, 1_000]) {
    it(`that changed nothing is the same object, and no page is sent the wallet again (${count} payments)`, async () => {
      const { node, desk } = await engineWith(count);
      await settled(node);
      const { posted, post, wallets } = page(node);
      post();
      const shown = node.getState().wallet;
      const request = desk.payment(idOf(0))!;
      await desk.save(flip(request));
      await settled(node);
      post();
      await desk.save(request);
      await settled(node);
      post();
      const bytes = posted.map((text) => text.length);
      console.info(`${count} payments: states ${bytes.join(", ")} B; the wallet ${JSON.stringify(shown).length} B`);
      expect(node.getState().wallet).toBe(shown);
      expect(wallets()[0]).toEqual(JSON.parse(JSON.stringify(shown)));
      expect(wallets().slice(1)).toEqual([undefined, undefined]);
      for (const sent of bytes.slice(1)) expect(sent).toBeLessThan(bytes[0] - JSON.stringify(shown).length);
    }, 120_000);
  }

  it("that changed is a new object, and each page is sent it", async () => {
    const { node, desk } = await engineWith(100);
    await settled(node);
    const { post, wallets } = page(node);
    post();
    const shown = node.getState().wallet;
    // Ecash sent from a federation and not taken yet: the testnet wallets now await it.
    await desk.save({ ...desk.payment(idOf(1))!, state: "failed", federation: "fed-test" } as StoredPayment);
    await settled(node);
    post();
    const now = node.getState().wallet;
    expect(now).not.toBe(shown);
    expect(now.networks?.testnet.awaiting).toContainEqual(expect.objectContaining({ type: "fedimint", kind: "sent", paymentId: idOf(1) }));
    expect(wallets()[1]).toEqual(JSON.parse(JSON.stringify(now)));
    // Made again with nothing more changed: the same object again, and nothing sent.
    await settled(node);
    post();
    expect(node.getState().wallet).toBe(now);
    expect(wallets()[2]).toBeUndefined();
  }, 120_000);
});
