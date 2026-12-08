// covers: payments.escrow.engine
import { describe, expect, it } from "vitest";
import { DEFAULT_ESCROW_ESPLORA_URLS, EscrowEsploraClient } from "../src/engine/escrowEsplora";
import { PUBLIC_ESPLORA } from "../src/engine/paymentAdapters/providers/bdkProvider";

// Which chain each public explorer serves. Mutinynet is its own Signet (own genesis), not the public Signet that
// mempool.space/signet and blockstream.info/signet serve; blockstream.info/testnet4 is BIP-94 Testnet4 (genesis
// 00000000da84f2bafbbc53dee25a72ae507ff4914b867c565be350b0da8bf043, as mempool.space/testnet4). A default URL missing here fails the guard below.
const EXPLORER_CHAIN: Readonly<Record<string, string>> = {
  "https://mutinynet.com/api": "mutinynet",
  "https://mempool.space/signet/api": "signet",
  "https://blockstream.info/signet/api": "signet",
  "https://blockstream.info/testnet4/api": "testnet4",
  "https://mempool.space/testnet4/api": "testnet4",
  "https://blockstream.info/testnet/api": "testnet",
  "https://mempool.space/testnet/api": "testnet",
};

const ADDR = "tb1pqqqqp399et2xygdj5xreqhjjvcmzhxw4aywxecjdzew6hylgvsesf3hn0c";
const TXID = "a".repeat(64);
const FUNDING_TXID = "b".repeat(64);
const TX_HEX = "02000000000100000000";

/** Every explorer answers like an Esplora (one UTXO, an unspent outpoint, a broadcast txid) except `down` (503). */
function fakeFetch(down: string, calls: string[]): typeof fetch {
  return (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    calls.push(url);
    if (url.startsWith(down)) return new Response("upstream down", { status: 503 });
    if (url.endsWith("/utxo")) {
      return new Response(JSON.stringify([{ txid: FUNDING_TXID, vout: 0, value: 50_000, status: { confirmed: false } }]), {
        status: 200,
      });
    }
    if (url.includes("/outspend/")) return new Response(JSON.stringify({ spent: false }), { status: 200 });
    if (url.endsWith("/tx") && init?.method === "POST") return new Response(TXID, { status: 200 });
    return new Response("not found", { status: 404 });
  }) as typeof fetch;
}

function hostsOf(calls: string[]): string[] {
  return [...new Set(calls.map((url) => Object.keys(EXPLORER_CHAIN).find((base) => url.startsWith(`${base}/`)) ?? url))];
}

describe("escrow Esplora defaults stay on the escrow's own chain", () => {
  it("lists only explorers of that network for every network", () => {
    for (const [network, urls] of Object.entries(DEFAULT_ESCROW_ESPLORA_URLS)) {
      expect(urls.length, network).toBeGreaterThan(0);
      expect(urls.map((url) => [url, EXPLORER_CHAIN[url] ?? "unknown"]), network).toEqual(
        urls.map((url) => [url, network]),
      );
    }
  });

  it("uses the same explorers as the BDK wallet for Signet and Mutinynet", () => {
    expect([...DEFAULT_ESCROW_ESPLORA_URLS.mutinynet]).toEqual([...PUBLIC_ESPLORA.mutinynet]);
    expect([...DEFAULT_ESCROW_ESPLORA_URLS.signet].sort()).toEqual([...PUBLIC_ESPLORA.signet].sort());
  });

  it("Signet and Testnet4 ask blockstream.info first, so a mempool.space that hangs costs nothing", async () => {
    for (const network of ["signet", "testnet4"] as const) {
      const calls: string[] = [];
      const client = new EscrowEsploraClient({ fetch: fakeFetch(`https://mempool.space/${network}/api`, calls) });
      const blockstream = `https://blockstream.info/${network}/api`;

      expect((await client.fetchAddressUtxos({ network, address: ADDR })).baseUrl, network).toBe(blockstream);
      expect((await client.fetchOutspend({ network, txid: FUNDING_TXID, vout: 0 })).baseUrl, network).toBe(blockstream);
      expect(await client.broadcastTx({ network, txHex: TX_HEX }), network).toMatchObject({ txid: TXID, baseUrl: blockstream });
      expect(hostsOf(calls), network).toEqual([blockstream]);
    }
  });

  it("Signet and Testnet4 with blockstream.info down fall back to mempool.space of that chain, never to Mutinynet", async () => {
    for (const network of ["signet", "testnet4"] as const) {
      const calls: string[] = [];
      const client = new EscrowEsploraClient({ fetch: fakeFetch(`https://blockstream.info/${network}/api`, calls) });
      const mempool = `https://mempool.space/${network}/api`;

      const utxos = await client.fetchAddressUtxos({ network, address: ADDR });
      expect(utxos.baseUrl, network).toBe(mempool);
      expect(utxos.utxos.map((u) => u.txid), network).toEqual([FUNDING_TXID]);
      expect((await client.fetchOutspend({ network, txid: FUNDING_TXID, vout: 0 })).baseUrl, network).toBe(mempool);
      expect(await client.broadcastTx({ network, txHex: TX_HEX }), network).toMatchObject({ txid: TXID, baseUrl: mempool });

      expect(hostsOf(calls), network).toEqual([`https://blockstream.info/${network}/api`, mempool]);
      expect(client.resolveEndpoints(network), network).not.toContain("https://mutinynet.com/api");
    }
  });

  it("Mutinynet with mutinynet.com down fails instead of answering from the public Signet", async () => {
    const calls: string[] = [];
    const client = new EscrowEsploraClient({ fetch: fakeFetch("https://mutinynet.com/api", calls) });

    await expect(client.fetchAddressUtxos({ network: "mutinynet", address: ADDR })).rejects.toThrow(/HTTP 503/);
    await expect(client.fetchOutspend({ network: "mutinynet", txid: FUNDING_TXID, vout: 0 })).rejects.toThrow(
      /HTTP 503/,
    );
    await expect(client.broadcastTx({ network: "mutinynet", txHex: TX_HEX })).rejects.toThrow(/HTTP 503/);

    expect(hostsOf(calls)).toEqual(["https://mutinynet.com/api"]);
    expect(client.resolveEndpoints("mutinynet")).toEqual(["https://mutinynet.com/api"]);
  });
});
