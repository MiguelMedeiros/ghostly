import "fake-indexeddb/auto";
import { afterEach, expect, it, vi } from "vitest";
import { GhostlyNode } from "../src/engine/node";
import { db } from "../src/engine/db";
// covers: headless.wallets

/**
 * A run that stays off the network (`NodeOptions.offline`: the CLI's one-shot reads, `status`, `chat list`, `wallet
 * list`) opened the wallets as any start does: the Cashu wallet asked each mint for its info, keysets and keys, three
 * requests a read, whose answers the run never waited for. It loads what the wallets store, and asks nothing.
 */

const MINT = "https://mint.offline.test";
let node: GhostlyNode | undefined;
afterEach(async () => { await node?.shutdown(); node = undefined; vi.unstubAllGlobals(); });

async function mintRequestsAtStart(offline: boolean): Promise<{ asked: string[] }> {
  await db.putSettings({ online: true, nick: "", relays: [], iceServers: [], mints: [MINT], mintsInitialized: true });
  const asked: string[] = [];
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
    const url = String(input instanceof Request ? input.url : input);
    if (url.startsWith(MINT)) asked.push(new URL(url).pathname);
    throw new TypeError("fetch failed");
  }));
  node = new GhostlyNode({ onState: vi.fn(), onMessages: vi.fn(), onCallSignal: vi.fn() }, { automaticWallets: false, offline });
  await node.start();
  // Long enough for the start's mint checks to have gone out.
  await new Promise((resolve) => setTimeout(resolve, 300));
  return { asked };
}

it("an offline start asks the wallets' mints nothing", async () => {
  expect((await mintRequestsAtStart(false)).asked.length, "a start online asks the mint").toBeGreaterThan(0);
  await node!.shutdown();
  node = undefined;
  vi.unstubAllGlobals();
  expect((await mintRequestsAtStart(true)).asked).toEqual([]);
});

it("an offline start opens no wallet source, SDK or payment check (`openStartedWallets`), an online one does", async () => {
  const opened = vi.spyOn(GhostlyNode.prototype, "openStartedWallets");
  try {
    await mintRequestsAtStart(true);
    expect(opened).not.toHaveBeenCalled();
    await node!.shutdown();
    node = undefined;
    await mintRequestsAtStart(false);
    expect(opened).toHaveBeenCalledTimes(1);
  } finally { opened.mockRestore(); }
});
