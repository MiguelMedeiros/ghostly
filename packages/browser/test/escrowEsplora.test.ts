// covers: payments.escrow.engine
import { describe, expect, it } from "vitest";
import {
  DEFAULT_ESCROW_ESPLORA_URLS,
  EscrowEsploraClient,
  assertAllowedEscrowNetwork,
  escrowExplorerTxUrl,
} from "../src/engine/escrowEsplora";
import { PUBLIC_ESPLORA } from "../src/engine/paymentAdapters/providers/bdkProvider";

// Which chain each public explorer serves. Mutinynet is its own Signet (own genesis), not the public Signet that
// blockstream.info/signet and mempool.space/signet serve. A default URL missing here fails the guard below.
const EXPLORER_CHAIN: Readonly<Record<string, string>> = {
  "https://blockstream.info/api": "bitcoin",
  "https://mempool.space/api": "bitcoin",
  "https://mutinynet.com/api": "mutinynet",
  "https://blockstream.info/signet/api": "signet",
  "https://mempool.space/signet/api": "signet",
  "https://blockstream.info/testnet4/api": "testnet4",
  "https://mempool.space/testnet4/api": "testnet4",
  "https://blockstream.info/testnet/api": "testnet",
  "https://mempool.space/testnet/api": "testnet",
};

const ADDR = "tb1pqqqqp399et2xygdj5xreqhjjvcmzhxw4aywxecjdzew6hylgvsesf3hn0c";
const TXID = "a".repeat(64);
const FUNDING_TXID = "b".repeat(64);
const TX_HEX = "02000000000100000000";

/** Every explorer answers like an Esplora (one UTXO, an unspent outpoint, a broadcast txid) except `isDown`. */
function fakeFetch(
  isDown: (baseUrl: string) => number | "network_error" | false,
  calls: string[],
): typeof fetch {
  return (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    calls.push(url);
    const base = Object.keys(EXPLORER_CHAIN).find((candidate) => url.startsWith(`${candidate}/`)) ?? url;
    const failure = isDown(base);
    if (failure === "network_error") {
      throw new TypeError(`fetch failed for ${base}`);
    }
    if (typeof failure === "number") {
      return new Response("upstream failure", { status: failure });
    }
    if (url.endsWith("/utxo")) {
      return new Response(
        JSON.stringify([{ txid: FUNDING_TXID, vout: 0, value: 50_000, status: { confirmed: false } }]),
        { status: 200 },
      );
    }
    if (url.includes("/outspend/")) return new Response(JSON.stringify({ spent: false }), { status: 200 });
    if (url.endsWith(`/tx/${TXID}`) && (!init?.method || init.method === "GET")) {
      return new Response(
        JSON.stringify({
          vin: [{ txid: FUNDING_TXID, vout: 0 }],
          vout: [{ value: 49_500 }],
        }),
        { status: 200 },
      );
    }
    if (url.endsWith("/fee-estimates")) {
      return new Response(JSON.stringify({ "1": 14.5, "3": 10.2, "6": 7.0, invalid: "x" }), { status: 200 });
    }
    if (url.endsWith("/tx") && init?.method === "POST") return new Response(TXID, { status: 200 });
    return new Response("not found", { status: 404 });
  }) as typeof fetch;
}

function baseOf(url: string): string {
  return Object.keys(EXPLORER_CHAIN).find((base) => url.startsWith(`${base}/`)) ?? url;
}

function hostsOf(calls: string[]): string[] {
  return [...new Set(calls.map(baseOf))];
}

describe("escrow Esplora defaults stay on the escrow's own chain and prioritize reachable upstreams", () => {
  it("lists only explorers of that network for every network, with blockstream.info before mempool.space", () => {
    for (const [network, urls] of Object.entries(DEFAULT_ESCROW_ESPLORA_URLS)) {
      expect(urls.length, network).toBeGreaterThan(0);
      expect(urls.map((url) => [url, EXPLORER_CHAIN[url] ?? "unknown"]), network).toEqual(
        urls.map((url) => [url, network]),
      );
    }

    expect([...DEFAULT_ESCROW_ESPLORA_URLS.bitcoin]).toEqual([
      "https://blockstream.info/api",
      "https://mempool.space/api",
    ]);
    expect([...DEFAULT_ESCROW_ESPLORA_URLS.mutinynet]).toEqual([...PUBLIC_ESPLORA.mutinynet]);
    expect([...DEFAULT_ESCROW_ESPLORA_URLS.signet]).toEqual([...PUBLIC_ESPLORA.signet]);
    expect([...DEFAULT_ESCROW_ESPLORA_URLS.testnet4]).toEqual([
      "https://blockstream.info/testnet4/api",
      "https://mempool.space/testnet4/api",
    ]);
    expect([...DEFAULT_ESCROW_ESPLORA_URLS.testnet]).toEqual([
      "https://blockstream.info/testnet/api",
      "https://mempool.space/testnet/api",
    ]);
  });

  it("aligns default explorer tx links with blockstream.info and uses the public fallback explorer on broadcast", async () => {
    expect(escrowExplorerTxUrl("bitcoin", TXID)).toBe(`https://mempool.space/tx/${TXID}`);
    expect(escrowExplorerTxUrl("mutinynet", TXID)).toBe(`https://mutinynet.com/tx/${TXID}`);
    expect(escrowExplorerTxUrl("signet", TXID)).toBe(`https://blockstream.info/signet/tx/${TXID}`);
    expect(escrowExplorerTxUrl("testnet4", TXID)).toBe(`https://blockstream.info/testnet4/tx/${TXID}`);
    expect(escrowExplorerTxUrl("testnet", TXID)).toBe(`https://blockstream.info/testnet/tx/${TXID}`);
    expect(escrowExplorerTxUrl("regtest", TXID)).toBeUndefined();

    const calls: string[] = [];
    const client = new EscrowEsploraClient({
      fetch: fakeFetch((b) => (b === "https://blockstream.info/testnet4/api" ? 503 : false), calls),
    });
    const sent = await client.broadcastTx({ network: "testnet4", txHex: TX_HEX });
    expect(sent).toEqual({
      txid: TXID,
      baseUrl: "https://mempool.space/testnet4/api",
      explorerUrl: `https://mempool.space/testnet4/tx/${TXID}`,
    });
  });

  it("Signet and Testnet4 answer straight from blockstream.info when mempool.space is unreachable", async () => {
    const calls: string[] = [];
    const client = new EscrowEsploraClient({
      fetch: fakeFetch((b) => (b.includes("mempool.space") ? "network_error" : false), calls),
    });

    const signetUtxos = await client.fetchAddressUtxos({ network: "signet", address: ADDR });
    expect(signetUtxos.baseUrl).toBe("https://blockstream.info/signet/api");

    const t4Utxos = await client.fetchAddressUtxos({ network: "testnet4", address: ADDR });
    expect(t4Utxos.baseUrl).toBe("https://blockstream.info/testnet4/api");

    expect(calls.map(baseOf)).toEqual([
      "https://blockstream.info/signet/api",
      "https://blockstream.info/testnet4/api",
    ]);
  });

  it("Signet with blockstream.info down falls back to mempool.space Signet and sticks to it for the TTL window", async () => {
    let clock = 1_000_000;
    let blockstreamDown: number | "network_error" | false = 503;
    const calls: string[] = [];
    const client = new EscrowEsploraClient({
      stickyTtlMs: 60_000,
      now: () => clock,
      fetch: fakeFetch((b) => (b === "https://blockstream.info/signet/api" ? blockstreamDown : false), calls),
    });

    const utxos = await client.fetchAddressUtxos({ network: "signet", address: ADDR });
    expect(utxos.baseUrl).toBe("https://mempool.space/signet/api");
    expect(utxos.utxos.map((u) => u.txid)).toEqual([FUNDING_TXID]);
    expect(calls.map(baseOf)).toEqual([
      "https://blockstream.info/signet/api",
      "https://mempool.space/signet/api",
    ]);

    // Consecutive calls within the sticky TTL skip the broken primary (zero repeated timeout/503 retries).
    calls.length = 0;
    clock += 15_000;
    const outspend = await client.fetchOutspend({ network: "signet", txid: FUNDING_TXID, vout: 0 });
    expect(outspend.baseUrl).toBe("https://mempool.space/signet/api");

    clock += 15_000;
    const sent = await client.broadcastTx({ network: "signet", txHex: TX_HEX });
    expect(sent).toMatchObject({ txid: TXID, baseUrl: "https://mempool.space/signet/api" });
    expect(calls.map(baseOf)).toEqual([
      "https://mempool.space/signet/api",
      "https://mempool.space/signet/api",
    ]);

    // After the original sticky TTL expires, the primary is re-probed even though polling continued.
    calls.length = 0;
    blockstreamDown = false;
    clock = 1_000_000 + 60_001;
    const recovered = await client.fetchAddressUtxos({ network: "signet", address: ADDR });
    expect(recovered.baseUrl).toBe("https://blockstream.info/signet/api");
    expect(calls.map(baseOf)).toEqual(["https://blockstream.info/signet/api"]);
    expect(client.resolveEndpoints("signet")).not.toContain("https://mutinynet.com/api");
  });

  it("sticks after HTTP 429 or timeout, fails back immediately if the sticky host itself goes down, and does not stick on 404", async () => {
    let clock = 5_000;
    let mode: "primary_429" | "fallback_down" | "primary_404" = "primary_429";
    const calls: string[] = [];
    const client = new EscrowEsploraClient({
      stickyTtlMs: 120_000,
      now: () => clock,
      fetch: fakeFetch((b) => {
        if (mode === "primary_429" && b === "https://blockstream.info/testnet4/api") return 429;
        if (mode === "fallback_down" && b === "https://mempool.space/testnet4/api") return "network_error";
        if (mode === "primary_404" && b === "https://blockstream.info/testnet4/api") return 404;
        return false;
      }, calls),
    });

    // 1. Primary 429 promotes fallback to sticky.
    const first = await client.fetchAddressUtxos({ network: "testnet4", address: ADDR });
    expect(first.baseUrl).toBe("https://mempool.space/testnet4/api");
    calls.length = 0;
    const second = await client.fetchAddressUtxos({ network: "testnet4", address: ADDR });
    expect(second.baseUrl).toBe("https://mempool.space/testnet4/api");
    expect(calls.map(baseOf)).toEqual(["https://mempool.space/testnet4/api"]);

    // 2. If the sticky fallback itself fails while primary is healthy again, it fails back to primary and clears sticky.
    calls.length = 0;
    mode = "fallback_down";
    clock += 1_000;
    const failedBack = await client.fetchAddressUtxos({ network: "testnet4", address: ADDR });
    expect(failedBack.baseUrl).toBe("https://blockstream.info/testnet4/api");
    expect(calls.map(baseOf)).toEqual([
      "https://mempool.space/testnet4/api",
      "https://blockstream.info/testnet4/api",
    ]);

    // 3. A 404 on /tx/:txid (mempool gossip lag) falls back for that tx lookup without demoting the healthy primary.
    calls.length = 0;
    mode = "primary_404";
    const spent = await client.verifyTxSpendsOutpoint({
      network: "testnet4",
      txid: TXID,
      prevTxid: FUNDING_TXID,
      prevVout: 0,
    });
    expect(spent).toBe(true);
    expect(calls.map(baseOf)).toEqual([
      "https://blockstream.info/testnet4/api",
      "https://mempool.space/testnet4/api",
    ]);

    calls.length = 0;
    mode = "fallback_down";
    const nextPoll = await client.fetchAddressUtxos({ network: "testnet4", address: ADDR });
    expect(nextPoll.baseUrl).toBe("https://blockstream.info/testnet4/api");
    expect(calls.map(baseOf)).toEqual(["https://blockstream.info/testnet4/api"]);
  });

  it("reads waiting for a slot when blockstream.info times out go straight to the fallback it stuck to", async () => {
    const primary = "https://blockstream.info/signet/api";
    const calls: string[] = [];
    const answering = fakeFetch(() => false, calls);
    // blockstream.info takes every connection and never answers, as a blackholed host does: each try costs a timeout.
    const hanging = ((input: RequestInfo | URL, init?: RequestInit) => {
      if (!String(input).startsWith(`${primary}/`)) return answering(input, init);
      calls.push(String(input));
      return new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")), {
          once: true,
        });
      });
    }) as typeof fetch;
    const client = new EscrowEsploraClient({ fetch: hanging, timeoutMs: 50 });

    // The watcher reads every due escrow at once; two go out, the other four wait for a slot.
    const reads = await Promise.all(
      Array.from({ length: 6 }, () => client.fetchAddressUtxos({ network: "signet", address: ADDR })),
    );

    expect(reads.map((r) => r.baseUrl)).toEqual(Array(6).fill("https://mempool.space/signet/api"));
    // Only the two reads already out wait on blockstream.info; the four behind them no longer each wait a timeout there.
    expect(calls.filter((url) => baseOf(url) === primary)).toHaveLength(2);
  });

  it("a read waiting for a slot that passes over blockstream.info still tries it when the fallback fails", async () => {
    let blockstreamAnswers = 0;
    const calls: string[] = [];
    const client = new EscrowEsploraClient({
      maxConcurrent: 1,
      fetch: fakeFetch((b) => {
        // blockstream.info answers 503 once, then is back; mempool.space is unreachable throughout.
        if (b === "https://blockstream.info/testnet4/api") return blockstreamAnswers++ === 0 ? 503 : false;
        if (b === "https://mempool.space/testnet4/api") return "network_error";
        return false;
      }, calls),
    });

    const first = client.fetchAddressUtxos({ network: "testnet4", address: ADDR });
    const queued = client.fetchAddressUtxos({ network: "testnet4", address: ADDR });
    await expect(first).rejects.toThrow(/could not be reached/);
    expect((await queued).baseUrl).toBe("https://blockstream.info/testnet4/api");
  });

  it("Mutinynet with mutinynet.com down fails instead of answering from the public Signet", async () => {
    const calls: string[] = [];
    const client = new EscrowEsploraClient({
      fetch: fakeFetch((b) => (b === "https://mutinynet.com/api" ? 503 : false), calls),
    });

    await expect(client.fetchAddressUtxos({ network: "mutinynet", address: ADDR })).rejects.toThrow(/HTTP 503/);
    await expect(client.fetchOutspend({ network: "mutinynet", txid: FUNDING_TXID, vout: 0 })).rejects.toThrow(
      /HTTP 503/,
    );
    await expect(client.broadcastTx({ network: "mutinynet", txHex: TX_HEX })).rejects.toThrow(/HTTP 503/);

    expect(hostsOf(calls)).toEqual(["https://mutinynet.com/api"]);
    expect(client.resolveEndpoints("mutinynet")).toEqual(["https://mutinynet.com/api"]);
  });

  it("refuses Mainnet by default and supports opt-in bitcoin Esplora failover and fee-estimates when allowMainnet is true", async () => {
    expect(() => assertAllowedEscrowNetwork("bitcoin")).toThrow(/mainnet_disabled|Mainnet escrow is disabled/);
    expect(() => assertAllowedEscrowNetwork("mainnet")).toThrow(/mainnet_disabled|Mainnet escrow is disabled/);
    expect(assertAllowedEscrowNetwork("bitcoin", { allowMainnet: true })).toBe("bitcoin");
    expect(assertAllowedEscrowNetwork("mainnet", { allowMainnet: true })).toBe("bitcoin");

    const calls: string[] = [];
    const btcAddress = "bc1p0nhum0qksu4ryzq7z03vgvf3hth0j4r8yhtgpcmma8ms704f97wqavynqy";
    const client = new EscrowEsploraClient({
      fetch: fakeFetch((b) => (b === "https://blockstream.info/api" ? 503 : false), calls),
    });

    await expect(client.fetchAddressUtxos({ network: "bitcoin", address: btcAddress })).rejects.toThrow(
      /mainnet_disabled|Mainnet escrow is disabled/,
    );
    expect(calls).toHaveLength(0);

    client.setAllowMainnet(true);
    const utxosRes = await client.fetchAddressUtxos({ network: "bitcoin", address: btcAddress });
    expect(utxosRes.baseUrl).toBe("https://mempool.space/api");
    expect(utxosRes.utxos).toHaveLength(1);

    const feesRes = await client.fetchFeeEstimates({ network: "bitcoin" });
    expect(feesRes.baseUrl).toBe("https://mempool.space/api");
    expect(feesRes.feeEstimates).toEqual({ "1": 14.5, "3": 10.2, "6": 7.0 });

    // Even if profile toggle is turned off later, per-call allowMainnet lets already-funded Mainnet contracts settle
    client.setAllowMainnet(false);
    await expect(client.fetchOutspend({ network: "bitcoin", txid: FUNDING_TXID, vout: 0 })).rejects.toThrow(
      /mainnet_disabled|Mainnet escrow is disabled/,
    );
    const recoveryOutspend = await client.fetchOutspend({
      network: "bitcoin",
      txid: FUNDING_TXID,
      vout: 0,
      allowMainnet: true,
    });
    expect(recoveryOutspend.outspend.spent).toBe(false);
  });
});
