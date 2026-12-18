import "fake-indexeddb/auto";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createNewMintKeys, deriveKeysetId } from "@cashu/cashu-ts";
import { dropDataKey, setDataKey } from "../src/engine/dataKey";
import { sealRow } from "../src/engine/sealedRows";
import { CashuWallet } from "../src/engine/wallet";
import { createProfileKey } from "../src/shared/profileKey";
import { STORES, setDatabaseName, store, transact, wrap } from "../src/shared/idb";
import type { PendingSwap, StoredProof } from "../src/shared/types";
// covers: wallet.cashu.send-scan

/**
 * What the wallet shows (each refresh, each payment request's mints), its balance, and the restored-ecash check at
 * each start need only what a proof keeps in the clear: its mint, amount, and whether it is reserved or unchecked.
 * With the data key, none of them opens a proof it does not spend or rewrite. The real cashu-ts wallet on real
 * IndexedDB semantics; the mints answer only their info and keys.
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
    // Asked which proofs are spent: the mint does not answer, so the check stays for later.
    return new Response("not found", { status: 404 });
  }));
}

type Flags = Pick<StoredProof, "reserved" | "unchecked">;
const coin = (mint: string, secret: string, flags: Flags = {}): StoredProof => ({ mint, id: KEYSET, amount: 1, secret, C: pubKeys[1], ...flags });
const coins = (mint: string, count: number, flags: Flags = {}, tag = "free") => Array.from({ length: count }, (_, i) => coin(mint, `${new URL(mint).hostname}-${tag}-${i}`, flags));

/** PBKDF2 at 600,000 rounds costs about a second per call; the derivation runs with fewer rounds here. */
const derive = crypto.subtle.deriveKey.bind(crypto.subtle);
const dataKey = async () => {
  vi.spyOn(crypto.subtle, "deriveKey").mockImplementationOnce(((algorithm: Pbkdf2Params, ...rest: [CryptoKey, AesKeyGenParams, boolean, KeyUsage[]]) =>
    derive({ ...algorithm, iterations: 1_000 }, ...rest)) as typeof crypto.subtle.deriveKey);
  return (await createProfileKey("throwaway passphrase 1", "")).key;
};

async function put(proofs: StoredProof[]): Promise<void> {
  const rows = await Promise.all(proofs.map((p) => sealRow(STORES.proofs, p)));
  await transact([STORES.proofs], (s) => { for (const row of rows) s[STORES.proofs].put(row); });
}

/** How many sealed values a call opens. */
async function opened<T>(work: () => Promise<T>): Promise<{ result: T; opens: number }> {
  const decrypt = vi.spyOn(crypto.subtle, "decrypt");
  try {
    const result = await work();
    return { result, opens: decrypt.mock.calls.length };
  } finally { decrypt.mockRestore(); }
}

const wallet = (mints: string[]) =>
  new CashuWallet(() => mints, { onChange: vi.fn(), onTestMintNeeded: vi.fn(async () => {}), onQuotePaid: vi.fn(), onMeltResolved: vi.fn() }, () => mints);
/** The wallet's own checks, as its start and a proof spent elsewhere run them. */
const checks = (at: CashuWallet) => at as unknown as { checkRestored(): Promise<void>; recheck(mint: string): Promise<void> };
const rows = async () => wrap<StoredProof[]>((await store(STORES.proofs, "readonly")).getAll());

beforeAll(() => { setDatabaseName("wallet-refresh-reads"); });
beforeEach(async () => {
  dropDataKey();
  mintAnswering();
  await transact([STORES.proofs, STORES.swaps, STORES.walletTx, STORES.payments], (s) => { for (const name of Object.keys(s)) s[name].clear(); });
});
afterEach(() => { dropDataKey(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });

describe.each([
  ["without the data key", false],
  ["with the data key", true],
])("the Cashu wallet %s", (_, sealed) => {
  /** 3 free at POOR, 200 free at RICH beside 50 a swap holds, 1,000 free at OTHER. */
  const held = coins(RICH, 50, { reserved: true }, "held");
  beforeEach(async () => {
    if (sealed) setDataKey(await dataKey());
    await put([...coins(POOR, 3), ...coins(RICH, 200), ...held, ...coins(OTHER, 1_000)]);
  });

  it("shows every mint's balance and what is set aside without opening a proof", async () => {
    const at = wallet([POOR, RICH, OTHER]);
    const { result: view, opens } = await opened(async () => at.view(undefined, await at.readStored()));
    expect(view.mints.map((m) => [m.url, m.balance])).toEqual([[POOR, 3], [RICH, 200], [OTHER, 1_000]]);
    expect(view).toMatchObject({ balance: 1_203, setAside: 50 });
    expect(opens, "proofs opened").toBe(0);
    // A payment request reads the view for its mints alone.
    expect((await opened(() => at.view("mainnet"))).opens, "a request's view").toBe(0);
  });

  it("adds up a balance without opening a proof", async () => {
    const at = wallet([POOR, RICH, OTHER]);
    const { result, opens } = await opened(async () => [await at.balance(), await at.balanceAt(RICH)]);
    expect(result).toEqual([1_203, 200]);
    expect(opens).toBe(0);
  });

  it("does not count as set aside the inputs of a send its mint read spent and cannot say what it gave for", async () => {
    const spent = held.slice(0, 20);
    const swap: PendingSwap = { id: "stuck", mint: RICH, kind: "send", swap: { inputs: spent.map(({ mint: _mint, ...p }) => p), keepOutputs: [], sendOutputs: [] }, createdAt: Date.now(), stuck: 1 };
    const row = await sealRow(STORES.swaps, swap);
    await transact([STORES.swaps], (s) => { s[STORES.swaps].put(row); });
    const at = wallet([POOR, RICH, OTHER]);
    const { result: view, opens } = await opened(() => at.view());
    expect(view).toMatchObject({ balance: 1_203, setAside: 30, openSwaps: 1, unconfirmed: 20 });
    // The swap itself is opened; no proof is.
    expect(opens).toBe(sealed ? 1 : 0);
  });

  it("opens no proof at a start with nothing restored waiting, and only the waiting ones when some are", async () => {
    const at = wallet([POOR, RICH, OTHER]);
    expect((await opened(() => checks(at).checkRestored())).opens, "nothing waiting").toBe(0);
    const waiting = coins(OTHER, 10, { unchecked: true }, "restored");
    await put(waiting);
    const { opens } = await opened(() => checks(at).checkRestored());
    // Asked for, the mint does not answer: they stay waiting.
    expect(opens).toBe(sealed ? 10 : 0);
    expect((await rows()).filter((p) => p.unchecked)).toHaveLength(10);
    await at.stop();
  });

  it("a proof spent elsewhere marks only its mint's free proofs to ask about, opening those alone", async () => {
    const at = wallet([POOR, RICH, OTHER]);
    const { opens } = await opened(() => checks(at).recheck(RICH));
    // Each of RICH's 200 free proofs opened to be written back marked, then once more for the mint to be asked.
    expect(opens).toBe(sealed ? 400 : 0);
    const marked = (await rows()).filter((p) => p.unchecked);
    expect(marked).toHaveLength(200);
    expect(marked.every((p) => p.mint === RICH && !p.reserved)).toBe(true);
    await at.stop();
  });
});
