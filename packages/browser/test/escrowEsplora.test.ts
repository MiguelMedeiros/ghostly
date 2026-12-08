// covers: payments.escrow.engine
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  DEFAULT_ESCROW_ESPLORA_URLS,
  ESCROW_ESPLORA_COOLDOWN_MS,
  EscrowEsploraClient,
} from "../src/engine/escrowEsplora";
import { PUBLIC_ESPLORA } from "../src/engine/paymentAdapters/providers/bdkProvider";

// Which chain each public explorer serves. Mutinynet is its own Signet (own genesis), not the public Signet that
// mempool.space/signet and blockstream.info/signet serve. A default URL missing here fails the guard below.
const EXPLORER_CHAIN: Readonly<Record<string, string>> = {
  "https://mutinynet.com/api": "mutinynet",
  "https://mempool.space/signet/api": "signet",
  "https://blockstream.info/signet/api": "signet",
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

  it("Signet with mempool.space down falls back to blockstream.info Signet, never to Mutinynet", async () => {
    const calls: string[] = [];
    const client = new EscrowEsploraClient({ fetch: fakeFetch("https://mempool.space/signet/api", calls) });

    const utxos = await client.fetchAddressUtxos({ network: "signet", address: ADDR });
    expect(utxos.baseUrl).toBe("https://blockstream.info/signet/api");
    expect(utxos.utxos.map((u) => u.txid)).toEqual([FUNDING_TXID]);

    const outspend = await client.fetchOutspend({ network: "signet", txid: FUNDING_TXID, vout: 0 });
    expect(outspend.baseUrl).toBe("https://blockstream.info/signet/api");

    const sent = await client.broadcastTx({ network: "signet", txHex: TX_HEX });
    expect(sent).toMatchObject({ txid: TXID, baseUrl: "https://blockstream.info/signet/api" });

    expect(hostsOf(calls)).toEqual(["https://mempool.space/signet/api", "https://blockstream.info/signet/api"]);
    expect(client.resolveEndpoints("signet")).not.toContain("https://mutinynet.com/api");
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

describe("an escrow explorer that failed is asked last for a while", () => {
  const FIRST = "https://first.example/signet/api";
  const SECOND = "https://second.example/signet/api";
  const urlsByNetwork = { signet: [FIRST, SECOND] };

  afterEach(() => {
    vi.useRealTimers();
  });

  /** SECOND answers like an Esplora; FIRST does what `first` says (hang until aborted, a status, or a network error). */
  function twoExplorers(first: "hang" | "network" | number, calls: string[]): typeof fetch {
    const answers = fakeFetch("https://nobody.example", []);
    return (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      calls.push(url.startsWith(FIRST) ? "first" : "second");
      if (url.startsWith(FIRST)) {
        if (first === "hang") {
          return new Promise<Response>((_, reject) =>
            init?.signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true }),
          );
        }
        if (first === "network") throw new TypeError("fetch failed");
        if (first !== 200) return new Response("no", { status: first });
      }
      return answers(url.replace(FIRST, SECOND), init);
    }) as typeof fetch;
  }

  async function refresh(client: EscrowEsploraClient): Promise<string[]> {
    return [
      (await client.fetchAddressUtxos({ network: "signet", address: ADDR })).baseUrl,
      (await client.fetchOutspend({ network: "signet", txid: FUNDING_TXID, vout: 0 })).baseUrl,
      (await client.broadcastTx({ network: "signet", txHex: TX_HEX })).baseUrl,
    ];
  }

  it.each(["hang", "network", 429, 502, 503] as const)(
    "after %s, the next calls of a refresh go straight to the explorer that answered",
    async (first) => {
      vi.useFakeTimers({ toFake: ["Date"] });
      const calls: string[] = [];
      const client = new EscrowEsploraClient({ fetch: twoExplorers(first, calls), timeoutMs: 20, urlsByNetwork });

      expect(await refresh(client)).toEqual([SECOND, SECOND, SECOND]);
      expect(calls).toEqual(["first", "second", "second", "second"]);
    },
  );

  it("asks the failed explorer first again once its cooldown is over, and keeps it first when it answers", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    let first: "network" | 200 = "network";
    const calls: string[] = [];
    const client = new EscrowEsploraClient({
      fetch: ((input: RequestInfo | URL, init?: RequestInit) => twoExplorers(first, calls)(input, init)) as typeof fetch,
      urlsByNetwork,
    });

    await client.fetchAddressUtxos({ network: "signet", address: ADDR });
    vi.advanceTimersByTime(ESCROW_ESPLORA_COOLDOWN_MS - 1);
    await client.fetchAddressUtxos({ network: "signet", address: ADDR });
    expect(calls).toEqual(["first", "second", "second"]);

    first = 200;
    calls.length = 0;
    vi.advanceTimersByTime(1);
    expect((await client.fetchAddressUtxos({ network: "signet", address: ADDR })).baseUrl).toBe(FIRST);
    expect((await client.fetchAddressUtxos({ network: "signet", address: ADDR })).baseUrl).toBe(FIRST);
    expect(calls).toEqual(["first", "first"]);
  });

  it("an explorer that answers 404 or 400 is not put last: that is an answer about the request", async () => {
    for (const status of [400, 404]) {
      const calls: string[] = [];
      const client = new EscrowEsploraClient({ fetch: twoExplorers(status, calls), urlsByNetwork });

      await client.fetchAddressUtxos({ network: "signet", address: ADDR });
      await client.fetchAddressUtxos({ network: "signet", address: ADDR });
      expect(calls, String(status)).toEqual(["first", "second", "first", "second"]);
    }
  });

  it("still asks an explorer that is cooling down when no other answers", async () => {
    const calls: string[] = [];
    const client = new EscrowEsploraClient({
      fetch: (async (input: RequestInfo | URL) => {
        calls.push(String(input).startsWith(FIRST) ? "first" : "second");
        return new Response("down", { status: 503 });
      }) as typeof fetch,
      urlsByNetwork,
    });

    await expect(client.fetchAddressUtxos({ network: "signet", address: ADDR })).rejects.toThrow(/HTTP 503/);
    await expect(client.fetchAddressUtxos({ network: "signet", address: ADDR })).rejects.toThrow(/HTTP 503/);
    expect(calls).toEqual(["first", "second", "first", "second"]);
  });
});
