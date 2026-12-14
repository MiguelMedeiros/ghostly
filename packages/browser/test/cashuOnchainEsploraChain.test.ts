// covers: wallet.cashu.onchain-swap.engine
import "fake-indexeddb/auto";
import { describe, expect, it, vi } from "vitest";
import {
  CashuOnchainManager,
  type CashuWalletOnchainHost,
  type StoredOnchainSwap,
} from "../src/engine/cashuOnchain";

// A Cashu on-chain withdrawal reads the lockup, the tip height and the claim from Esplora servers, which must be on the
// withdrawal's chain. A test-network path on a Mainnet host (or the reverse) is refused when the URL is read, and each
// server's block 0 is checked once per run: one on another chain, or one that cannot say, is not read.

const MAINNET_ADDRESS = "bc1qar0srrr7xfkvy5l643lydnw9re59gtzzwf5mdq";
const SIGNET_ADDRESS = "tb1qw508d6qejxtdg4y5r3zarvary0c5xw7kxpjzsx";

const REGTEST_GENESIS = "0f9188f13cb7b2c71f2a335e3a4fc328bf5beb436012afca590b1a11466e2206";
const TESTNET3_GENESIS = "000000000933ea01ad0ee984209779baaec3ced90fa3f408719526f8d77f4943";

type Endpoints = {
  resolveTargetAndEndpoints(params: {
    destination: string;
    network: "mainnet" | "testnet";
    bitcoinNetwork?: string;
    esploraUrls?: readonly string[];
    boltzUrl?: string;
  }): Promise<{ esploraUrls: string[] }>;
};

function endpoints(): Endpoints {
  const manager = new CashuOnchainManager({} as CashuWalletOnchainHost, { fetch: vi.fn() as unknown as typeof fetch });
  return manager as unknown as Endpoints;
}

const mainnet = (esplora: string) =>
  endpoints().resolveTargetAndEndpoints({ destination: MAINNET_ADDRESS, network: "mainnet", esploraUrls: [esplora] });
const signet = (esplora: string) =>
  endpoints().resolveTargetAndEndpoints({
    destination: SIGNET_ADDRESS,
    network: "testnet",
    bitcoinNetwork: "signet",
    boltzUrl: "https://boltz.example/api",
    esploraUrls: [esplora],
  });

describe("an Esplora URL's network, read from its path", () => {
  it.each([
    "https://mempool.space/testnet/api",
    "https://mempool.space/testnet4/api",
    "https://mempool.space/signet/api",
    "https://blockstream.info/testnet/api",
    "https://esplora.example/api/testnet",
    "https://esplora.example/api/signet/",
  ])("refuses the test-network explorer %s in Mainnet mode", async (url) => {
    await expect(mainnet(url)).rejects.toMatchObject({ code: "network_mismatch" });
  });

  it.each(["https://mempool.space/api", "https://blockstream.info/api", "https://www.mempool.space/api/"])(
    "refuses the Mainnet explorer %s in Testnet mode",
    async (url) => {
      await expect(signet(url)).rejects.toMatchObject({ code: "network_mismatch" });
    },
  );

  it("keeps each mode's own explorers", async () => {
    expect((await mainnet("https://mempool.space/api")).esploraUrls).toEqual(["https://mempool.space/api"]);
    expect((await signet("https://mempool.space/signet/api")).esploraUrls).toEqual(["https://mempool.space/signet/api"]);
    // A path that only contains a network's name in a longer word is not a test-network path.
    expect((await mainnet("https://esplora.example/testnetwork-free/api")).esploraUrls).toEqual([
      "https://esplora.example/testnetwork-free/api",
    ]);
  });
});

const WRONG = "https://wrong-chain.example/api";
const RIGHT = "https://right-chain.example/api";
const LOCKUP_ADDRESS = "bcrt1plockuplockuplockuplockuplockuplockuplockuplockupq0";
const LOCKUP_TXID = "ab".repeat(32);

function boltzSwap(esploraUrls: string[]): StoredOnchainSwap {
  return {
    id: "boltz-swap1",
    route: "boltz_reverse_swap",
    state: "melting",
    network: "testnet",
    bitcoinNetwork: "regtest",
    mint: "https://testnut.cashu.space",
    destinationAddress: "bcrt1qexampleexampleexampleexampleexample0",
    destinationSource: "explicit",
    invoiceAmountSats: 6_000,
    expectedOnchainAmountSats: 6_000,
    totalCashuSats: 6_100,
    feeRateSatPerVb: 2,
    meltQuoteId: "quote-swap1",
    outlaySats: 6_100,
    createdAt: 1,
    updatedAt: 1,
    esploraUrls,
    timeoutBlockHeight: 500,
  };
}

const json = (body: unknown) => new Response(JSON.stringify(body), { headers: { "content-type": "application/json" } });
const lockupListing = [{ txid: LOCKUP_TXID, vout: 0, value: 6_000, status: { confirmed: true, block_height: 99 } }];

type Inspect = {
  inspectBoltzLockup(
    swap: StoredOnchainSwap,
    tree: { lockupAddress: string; scriptPubKeyHex: string },
  ): Promise<{ utxo?: { txid: string }; tipHeight?: number }>;
};

/** Each server answers `genesis` for block 0 (or fails to); `lists` are the servers that list the lockup. */
function chain(genesis: Record<string, string | "fail">, lists: readonly string[]) {
  return vi.fn(async (input: string | URL | Request) => {
    const url = String(input);
    const server = [WRONG, RIGHT].find((s) => url.startsWith(`${s}/`))!;
    if (url.endsWith("/block-height/0")) {
      if (genesis[server] === "fail") throw new TypeError("Failed to fetch");
      return new Response(genesis[server]);
    }
    if (url.endsWith("/blocks/tip/height")) return new Response("100");
    if (url.includes("/address/")) return json(lists.includes(server) ? lockupListing : []);
    return new Response("not found", { status: 404 });
  });
}

function inspector(fetcher: ReturnType<typeof chain>) {
  const manager = new CashuOnchainManager({} as CashuWalletOnchainHost, { fetch: fetcher as unknown as typeof fetch });
  const inspect = () =>
    (manager as unknown as Inspect).inspectBoltzLockup(boltzSwap([WRONG, RIGHT]), {
      lockupAddress: LOCKUP_ADDRESS,
      scriptPubKeyHex: `5120${"cd".repeat(32)}`,
    });
  return inspect;
}

const asked = (fetcher: ReturnType<typeof chain>, server: string) =>
  fetcher.mock.calls.map(([url]) => String(url)).filter((url) => url.startsWith(`${server}/`));

describe("an Esplora server's chain, read from its block 0", () => {
  it("skips a server on another chain and reads the next one, asking block 0 once per run", async () => {
    const fetcher = chain({ [WRONG]: TESTNET3_GENESIS, [RIGHT]: REGTEST_GENESIS }, [WRONG]);
    const inspect = inspector(fetcher);

    expect(await inspect()).toEqual({ tipHeight: 100 });
    expect(await inspect()).toEqual({ tipHeight: 100 });
    // The wrong-chain server lists a lockup, but only its block 0 was asked, once.
    expect(asked(fetcher, WRONG)).toEqual([`${WRONG}/block-height/0`]);
    expect(asked(fetcher, RIGHT).filter((url) => url.endsWith("/block-height/0"))).toHaveLength(1);
    expect(asked(fetcher, RIGHT).some((url) => url.includes("/address/"))).toBe(true);
  });

  it("reads a lockup from a server on the withdrawal's chain", async () => {
    const fetcher = chain({ [WRONG]: TESTNET3_GENESIS, [RIGHT]: REGTEST_GENESIS }, [RIGHT]);

    expect((await inspector(fetcher)()).utxo).toMatchObject({ txid: LOCKUP_TXID });
  });

  it("does not trust a server whose block 0 could not be read, and asks it again later", async () => {
    const genesis: Record<string, string> = { [WRONG]: "fail", [RIGHT]: "fail" };
    const fetcher = chain(genesis, [WRONG, RIGHT]);
    const inspect = inspector(fetcher);

    // No server could say which chain it is on: none is read, so no lockup and no tip height.
    expect(await inspect()).toEqual({ tipHeight: undefined });
    expect(fetcher.mock.calls.map(([url]) => String(url)).every((url) => url.endsWith("/block-height/0"))).toBe(true);

    genesis[RIGHT] = REGTEST_GENESIS;
    expect((await inspect()).utxo).toMatchObject({ txid: LOCKUP_TXID });
    expect(asked(fetcher, RIGHT).filter((url) => url.endsWith("/block-height/0"))).toHaveLength(2);
  });

  it("does not trust a server whose block 0 answer is not a block hash", async () => {
    const fetcher = chain({ [WRONG]: "<html>maintenance</html>", [RIGHT]: "fail" }, [WRONG]);

    expect(await inspector(fetcher)()).toEqual({ tipHeight: undefined });
  });
});

describe("a signet server's chain, read from its block 1", () => {
  // Public signet and Mutinynet share block 0 (every signet does): their block 1 tells them apart.
  const SIGNET_GENESIS = "00000008819873e925422c1ff0f99f7cc9bbb232af63a077a480a3633bee1ef6";
  const BLOCK_1: Record<string, string> = {
    [WRONG]: "00000086d6b2636cb2a392d45edc4ec544a10024d30141c9adf4bfd9de533b53",
    [RIGHT]: "000002855893a0a9b24eaffc5efc770558a326fee4fc10c9da22fc19cd2954f9",
  };
  type OnChain = { esplorasOnChain(urls: readonly string[], network: string): Promise<string[]> };

  function signetServers() {
    const fetcher = vi.fn(async (input: string | URL | Request) => {
      const url = String(input);
      const server = [WRONG, RIGHT].find((s) => url.startsWith(`${s}/`))!;
      if (url.endsWith("/block-height/0")) return new Response(SIGNET_GENESIS);
      if (url.endsWith("/block-height/1")) return new Response(BLOCK_1[server]);
      return new Response("not found", { status: 404 });
    });
    const manager = new CashuOnchainManager({} as CashuWalletOnchainHost, { fetch: fetcher as unknown as typeof fetch });
    return manager as unknown as OnChain;
  }

  it("keeps a public signet server out of a Mutinynet withdrawal, and the reverse", async () => {
    // WRONG is on public signet, RIGHT on Mutinynet.
    expect(await signetServers().esplorasOnChain([WRONG, RIGHT], "mutinynet")).toEqual([RIGHT]);
    expect(await signetServers().esplorasOnChain([WRONG, RIGHT], "signet")).toEqual([WRONG]);
  });
});
