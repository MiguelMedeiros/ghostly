import "fake-indexeddb/auto";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createNewMintKeys, deriveKeysetId, getDecodedToken } from "@cashu/cashu-ts";
import { dropDataKey, setDataKey } from "../src/engine/dataKey";
import { proofKey, sealRow } from "../src/engine/sealedRows";
import { CashuWallet } from "../src/engine/wallet";
import { createProfileKey } from "../src/shared/profileKey";
import { STORES, setDatabaseName, transact } from "../src/shared/idb";
import type { StoredProof } from "../src/shared/types";
// covers: wallet.cashu.send-scan

/**
 * An ecash send reads the proofs store once for every mint it asks before its turn and once more in the mint's turn,
 * and opens (with the data key) only the free proofs of the mints it asks, each once: not every proof of every mint
 * at each read. The real cashu-ts wallet on real IndexedDB semantics; the sends need no swap.
 */
const POOR = "https://poor.example";
const RICH = "https://rich.example";
const OTHER = "https://other.example";
const { pubKeys: keys } = createNewMintKeys(7, new Uint8Array(32).fill(5));
const pubKeys = Object.fromEntries(Object.entries(keys).map(([amount, key]) => [amount, Buffer.from(key).toString("hex")]));
const KEYSET = deriveKeysetId(pubKeys, { input_fee_ppk: 0, unit: "sat", versionByte: 1 });

function mintAnswering() {
  const answer = (body: object) => new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
    const url = new URL(String(input));
    const method = { method: "bolt11", unit: "sat", min_amount: 1, max_amount: 1_000_000 };
    if (url.pathname === "/v1/info") return answer({ name: "Test", version: "cdk-mintd/0.17.7", nuts: { 4: { methods: [method], disabled: false }, 5: { methods: [method], disabled: false } } });
    if (url.pathname === "/v1/keysets") return answer({ keysets: [{ id: KEYSET, unit: "sat", active: true, input_fee_ppk: 0 }] });
    if (url.pathname === "/v1/keys" || url.pathname === `/v1/keys/${KEYSET}`) return answer({ keysets: [{ id: KEYSET, unit: "sat", active: true, input_fee_ppk: 0, keys: pubKeys }] });
    return new Response("not found", { status: 404 });
  }));
}

const coin = (mint: string, secret: string, reserved = false): StoredProof => ({ mint, id: KEYSET, amount: 1, secret, C: pubKeys[1], ...(reserved ? { reserved } : {}) });
const coins = (mint: string, count: number, reserved = false) => Array.from({ length: count }, (_, i) => coin(mint, `${new URL(mint).hostname}-${reserved ? "held" : "free"}-${i}`, reserved));

/** PBKDF2 at 600,000 rounds costs about a second per call; the derivation runs with fewer rounds here. */
const derive = crypto.subtle.deriveKey.bind(crypto.subtle);
const dataKey = async () => {
  vi.spyOn(crypto.subtle, "deriveKey").mockImplementationOnce(((algorithm: Pbkdf2Params, ...rest: [CryptoKey, AesKeyGenParams, boolean, KeyUsage[]]) =>
    derive({ ...algorithm, iterations: 1_000 }, ...rest)) as typeof crypto.subtle.deriveKey);
  return (await createProfileKey("throwaway passphrase 1", "")).key;
};

async function store(proofs: StoredProof[]): Promise<void> {
  const rows = await Promise.all(proofs.map((p) => sealRow(STORES.proofs, p)));
  await transact([STORES.proofs], (s) => { for (const row of rows) s[STORES.proofs].put(row); });
}

/** How many whole-store reads of the proofs a call makes, and how many sealed values it opens. */
async function counted<T>(work: () => Promise<T>, afterFirstRead?: () => void): Promise<{ result: PromiseSettledResult<T>; reads: number; opens: number }> {
  let reads = 0;
  const { getAll } = IDBObjectStore.prototype;
  const all = vi.spyOn(IDBObjectStore.prototype, "getAll").mockImplementation(function (this: IDBObjectStore, ...args: Parameters<IDBObjectStore["getAll"]>) {
    const request = getAll.apply(this, args);
    if (this.name === STORES.proofs) request.addEventListener("success", () => { if (++reads === 1) afterFirstRead?.(); });
    return request;
  });
  const decrypt = vi.spyOn(crypto.subtle, "decrypt");
  try {
    const [result] = await Promise.allSettled([work()]);
    return { result, reads, opens: decrypt.mock.calls.length };
  } finally { all.mockRestore(); decrypt.mockRestore(); }
}

const wallet = (mints: string[]) =>
  new CashuWallet(() => mints, { onChange: vi.fn(), onTestMintNeeded: vi.fn(async () => {}), onQuotePaid: vi.fn(), onMeltResolved: vi.fn() }, () => mints);
const sent = (result: PromiseSettledResult<{ token: string; mint: string }>) => {
  if (result.status === "rejected") throw result.reason;
  return { mint: result.value.mint, secrets: getDecodedToken(result.value.token, [KEYSET]).proofs.map((p) => p.secret) };
};

beforeAll(() => { setDatabaseName("wallet-send-reads"); });
beforeEach(async () => {
  dropDataKey();
  mintAnswering();
  await transact([STORES.proofs, STORES.swaps, STORES.walletTx, STORES.payments], (s) => { for (const name of Object.keys(s)) s[name].clear(); });
});
afterEach(() => { dropDataKey(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });

describe.each([
  ["without the data key", false],
  ["with the data key", true],
])("an ecash send %s", (_, sealed) => {
  /** Free coins at each mint: 3 at POOR (too few for 8), 200 at RICH beside 50 held by a swap, 1,000 at OTHER. */
  const held = coins(RICH, 50, true);
  beforeEach(async () => {
    if (sealed) setDataKey(await dataKey());
    await store([...coins(POOR, 3), ...coins(RICH, 200), ...held, ...coins(OTHER, 1_000)]);
  });

  it("reads the store once before the mint's turn and once in it, and opens only the free coins of the mints it asks", async () => {
    const at = wallet([POOR, RICH, OTHER]);
    for (let i = 0; i < 3; i++) {
      const { result, reads, opens } = await counted(() => at.createToken(8));
      const { mint, secrets } = sent(result);
      expect(mint, `send ${i}: POOR can't pay 8, RICH can`).toBe(RICH);
      expect(secrets.some((s) => held.some((h) => h.secret === s)), `send ${i}: no coin a swap holds`).toBe(false);
      expect(reads, `send ${i}: whole-store reads`).toBe(2);
      // POOR's 3 and RICH's free coins, opened before RICH's turn; in the turn, nothing changed there.
      expect(opens, `send ${i}: proofs opened`).toBe(sealed ? 3 + 200 - 8 * i : 0);
    }
    expect(await at.balanceAt(RICH), "the sent coins left RICH, the held ones stayed").toBe(200 - 24);
    expect(await at.balanceAt(OTHER)).toBe(1_000);
  });

  it("a send nobody can pay reads the store once and opens each mint's free coins once", async () => {
    const at = wallet([POOR, RICH, OTHER]);
    const { result, reads, opens } = await counted(() => at.createToken(2_000));
    expect(result.status).toBe("rejected");
    expect((result as PromiseRejectedResult).reason).toMatchObject({ engineCode: "notEnoughSats" });
    expect(reads, "whole-store reads").toBe(1);
    expect(opens, "proofs opened").toBe(sealed ? 3 + 200 + 1_000 : 0);
    expect(await at.balanceAt(RICH)).toBe(200);
  });

  it("asks again in the mint's turn: a coin held since the first read is not spent, and the next mint pays", async () => {
    await transact([STORES.proofs], (s) => { s[STORES.proofs].clear(); });
    const few = coins(RICH, 8);
    await store([...few, ...coins(OTHER, 16)]);
    const at = wallet([RICH, OTHER]);
    // Another payment sets one of RICH's coins aside between the read before RICH's turn and the turn itself.
    const taken = await sealRow(STORES.proofs, { ...few[0], reserved: true });
    const { result } = await counted(() => at.createToken(8), () => {
      void transact([STORES.proofs], (s) => { s[STORES.proofs].put(taken); });
    });
    const { mint, secrets } = sent(result);
    expect(mint, "RICH holds 7 free coins in its turn").toBe(OTHER);
    expect(secrets).not.toContain(few[0].secret);
    expect(await at.balanceAt(RICH), "RICH's coins untouched").toBe(7);
    expect(await at.balanceAt(OTHER)).toBe(8);
    if (sealed) expect(taken.secret, "the competing write replaced the sealed row").toBe(proofKey(few[0].secret));
  });

  it("two sends at once spend no coin twice", async () => {
    await transact([STORES.proofs], (s) => { s[STORES.proofs].clear(); });
    await store(coins(RICH, 12));
    const at = wallet([RICH]);
    const [first, second] = await Promise.allSettled([at.createToken(8), at.createToken(8)]);
    expect([first.status, second.status].sort()).toEqual(["fulfilled", "rejected"]);
    const failed = (first.status === "rejected" ? first : second) as PromiseRejectedResult;
    expect(failed.reason).toMatchObject({ engineCode: "notEnoughSats" });
    expect(sent(first.status === "fulfilled" ? first : second).secrets).toHaveLength(8);
    expect(await at.balanceAt(RICH)).toBe(4);
  });
});
