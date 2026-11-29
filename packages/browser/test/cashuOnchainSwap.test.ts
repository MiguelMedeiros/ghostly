// covers: wallet.cashu.onchain-swap.engine, wallet.cashu.onchain-swap.protocol
import "fake-indexeddb/auto";
import { bytesToHex, hexToBytes } from "@noble/hashes/utils.js";
import { secp256k1 } from "@noble/curves/secp256k1.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Amount, OutputData, type Proof } from "@cashu/cashu-ts";
import {
  buildBoltzReverseSwapTree,
  encodeTx,
  txHash,
  validateCashuOnchainDestination,
  verifyBoltzReverseClaimTx,
  type BitcoinNetwork,
  type Tx,
} from "@ghostly/core";
import { CashuWallet } from "../src/engine/wallet";
import { CashuOnchainSwapError, swapStorageKey, type StoredOnchainSwap } from "../src/engine/cashuOnchain";
import { dropDataKey, setDataKey } from "../src/engine/dataKey";
import { fakeAddress, fakeInvoice } from "../src/engine/paymentAdapters/providers/testing";
import { TEST_MINT } from "../src/shared/mints";
import { STORES, store, transact, wrap } from "../src/shared/idb";
import type { PendingMelt, StoredProof, WalletTx } from "../src/shared/types";

const MAINNET_MINT = "https://mint.example";
const KEYSET = "009a1f293253e41e";
const PROOF_C = `02${"ab".repeat(32)}`;
const BOLTZ_REFUND_SK = hexToBytes("22".repeat(32));
const BOLTZ_REFUND_PK_HEX = bytesToHex(secp256k1.getPublicKey(BOLTZ_REFUND_SK, true));

const mintControl = vi.hoisted(() => ({
  nut05Onchain: false,
  createMeltQuoteBolt11: vi.fn(),
  checkMeltQuoteBolt11: vi.fn(),
  prepareMelt: vi.fn(),
  completeMelt: vi.fn(),
  checkProofsStates: vi.fn(),
  createMeltChangeProofs: vi.fn(),
}));

vi.mock("@cashu/cashu-ts", async (importOriginal) => {
  const real = await importOriginal<typeof import("@cashu/cashu-ts")>();
  return {
    ...real,
    Wallet: class {
      constructor(readonly url: string) {}
      mint = { _request: vi.fn() };
      async loadMint(): Promise<void> {}
      keyChain = { getKeysets: () => [{ id: KEYSET, isActive: true, fee: 0 }] };
      getKeyset = () => ({ id: KEYSET, keys: { 1: PROOF_C, 2: PROOF_C, 4: PROOF_C, 8: PROOF_C, 16: PROOF_C, 32: PROOF_C, 64: PROOF_C } });
      getMintInfo = () => {
        const methods = [
          { method: "bolt11", unit: "sat", min_amount: 1, max_amount: 1_000_000 },
          ...(mintControl.nut05Onchain
            ? [{ method: "onchain", unit: "sat", min_amount: 1_000, max_amount: 500_000 }]
            : []),
        ];
        const cache = {
          name: "Test Mint",
          version: "cdk/0.18.0",
          nuts: {
            4: { methods: [{ method: "bolt11", unit: "sat" }], disabled: false },
            5: { methods, disabled: false },
            9: { supported: true },
          },
        };
        return {
          name: "Test Mint",
          version: "cdk/0.18.0",
          cache,
          nuts: cache.nuts,
          isSupported: (nut: number) =>
            nut === 9
              ? { supported: true, params: [] }
              : { supported: true, params: methods },
          supportsNut04Description: () => true,
          supportsAmountless: () => false,
        };
      };
      sendOffline = (amount: number, proofs: { id: string; amount: number; secret: string; C: string }[]) => {
        let sum = 0;
        const picked: Proof[] = [];
        for (const p of proofs) {
          if (sum + p.amount <= amount) {
            picked.push({ id: p.id, amount: real.Amount.from(p.amount), secret: p.secret, C: p.C } as Proof);
            sum += p.amount;
          }
          if (sum === amount) return { keep: [], send: picked };
        }
        throw new Error("No exact offline match");
      };
      getFeesForProofs = () => real.Amount.zero();
      getFeesToInclude = () => real.Amount.zero();
      selectProofsToSend = (proofs: { id: string; amount: number; secret: string; C: string }[], amount: number) => {
        let sum = 0;
        const send: Proof[] = [];
        const keep: Proof[] = [];
        for (const p of proofs) {
          const asProof = { id: p.id, amount: real.Amount.from(p.amount), secret: p.secret, C: p.C } as Proof;
          if (sum < amount) {
            send.push(asProof);
            sum += p.amount;
          } else {
            keep.push(asProof);
          }
        }
        return { keep, send: sum >= amount ? send : [] };
      };
      prepareSwapToSend = async (amount: number, proofs: { id: string; amount: number; secret: string; C: string }[]) => {
        let sum = 0;
        const inputs: Proof[] = [];
        for (const p of proofs) {
          inputs.push({ id: p.id, amount: real.Amount.from(p.amount), secret: p.secret, C: p.C } as Proof);
          sum += p.amount;
          if (sum >= amount) break;
        }
        const changeAmount = sum - amount;
        return {
          amount: real.Amount.from(amount),
          fees: real.Amount.zero(),
          keysetId: KEYSET,
          inputs,
          keepOutputs: changeAmount > 0 ? [real.OutputData.createSingleRandomData(changeAmount, KEYSET)] : [],
          sendOutputs: [real.OutputData.createSingleRandomData(amount, KEYSET)],
        };
      };
      completeSwap = async (preview: { keepOutputs?: OutputData[]; sendOutputs?: OutputData[] }) => ({
        keep: (preview.keepOutputs ?? []).map((o) => ({
          id: KEYSET,
          amount: real.Amount.from(o.blindedMessage.amount),
          secret: new TextDecoder().decode(o.secret),
          C: PROOF_C,
        })),
        send: (preview.sendOutputs ?? []).map((o) => ({
          id: KEYSET,
          amount: real.Amount.from(o.blindedMessage.amount),
          secret: new TextDecoder().decode(o.secret),
          C: PROOF_C,
        })),
      });
      ensureOperableKeysets = async () => {};
      createMeltQuoteBolt11 = (invoice: string) => mintControl.createMeltQuoteBolt11(invoice);
      checkMeltQuoteBolt11 = (quote: string) => mintControl.checkMeltQuoteBolt11(quote);
      prepareMelt = (...args: unknown[]) => mintControl.prepareMelt(...args);
      completeMelt = (preview: unknown) => mintControl.completeMelt(preview);
      checkProofsStates = (proofs: unknown) => mintControl.checkProofsStates(proofs);
      createMeltChangeProofs = (...args: unknown[]) => mintControl.createMeltChangeProofs(...args);
    },
  };
});

function storedProof(mint: string, amount: number, secret: string): StoredProof {
  return { mint, id: KEYSET, amount, secret, C: PROOF_C };
}

async function allRows<T>(name: string): Promise<T[]> {
  return wrap<T[]>((await store(name, "readonly")).getAll());
}

async function seedProofs(mint: string, coins: readonly [number, string][]): Promise<void> {
  await transact([STORES.proofs], (stores) => {
    for (const [amount, secret] of coins) {
      stores[STORES.proofs].put(storedProof(mint, amount, secret));
    }
  });
}

function buildLockupRawTx(scriptPubKey: Uint8Array, amountSats: number): { rawHex: string; txid: string; vout: number } {
  const tx: Tx = {
    version: 2,
    lockTime: 0,
    inputs: [
      {
        txid: new Uint8Array(32).fill(0x42),
        vout: 0,
        scriptSig: new Uint8Array(0),
        sequence: 0xfffffffd,
        witness: [new Uint8Array(64).fill(0x11)],
      },
    ],
    outputs: [
      {
        value: BigInt(amountSats),
        script: scriptPubKey,
      },
    ],
  };
  return {
    rawHex: bytesToHex(encodeTx(tx, true)),
    txid: bytesToHex(txHash(tx).slice().reverse()),
    vout: 0,
  };
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function textResponse(body: string, status = 200): Response {
  return new Response(body, {
    status,
    headers: { "content-type": "text/plain" },
  });
}

describe("Durable Cashu -> Bitcoin Layer 1 swap engine (CashuOnchainManager)", () => {
  beforeEach(async () => {
    vi.clearAllMocks();
    dropDataKey();
    mintControl.nut05Onchain = false;
    await transact(
      [STORES.proofs, STORES.payments, STORES.walletTx, STORES.swaps, STORES.melts, STORES.quotes, STORES.settings],
      (stores) => {
        for (const s of Object.values(stores)) s.clear();
      },
    );

    mintControl.prepareMelt.mockImplementation(
      async (_method: string, quote: { quote: string; amount: Amount }, proofsToSend: Proof[]) => ({
        method: _method,
        quote,
        inputs: proofsToSend,
        outputData: [
          OutputData.createSingleRandomData(1, KEYSET),
          OutputData.createSingleRandomData(1, KEYSET),
        ],
      }),
    );
    mintControl.createMeltChangeProofs.mockImplementation(
      (outputs: OutputData[], sigs: { id: string; amount: number | Amount; C_: string }[]) =>
        sigs.map((sig, idx) => ({
          id: sig.id,
          amount: Amount.from(sig.amount),
          secret: new TextDecoder().decode(outputs[idx]!.secret),
          C: PROOF_C,
        })),
    );
    mintControl.checkProofsStates.mockImplementation(async (inputs: { secret: string }[]) =>
      inputs.map(() => ({ state: "UNSPENT" })),
    );
  });

  afterEach(() => {
    dropDataKey();
  });

  it("1. executes direct NUT-05 method=onchain melt when supported, persists write-ahead state, and saves NUT-08 change proofs", async () => {
    mintControl.nut05Onchain = true;
    await seedProofs(TEST_MINT, [
      [10_000, "p-10000"],
      [2_000, "p-2000"],
      [500, "p-500"],
    ]);

    const destAddress = fakeAddress();
    const expectedTxid = "aa".repeat(32);
    let sawPersistedBeforeHttpMelt = false;

    const mockFetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
      const url = String(input);
      if (url.endsWith("/fee-estimates")) {
        return jsonResponse({ "3": 2 });
      }
      if (url === `${TEST_MINT}/v1/melt/quote/onchain`) {
        const reqBody = JSON.parse(String(init?.body)) as { request: string; amount: number; unit: string };
        expect(reqBody).toMatchObject({ request: destAddress, amount: 10_000, unit: "sat" });
        return jsonResponse({
          quote: "nut05_q_1",
          amount: 10_000,
          unit: "sat",
          state: "UNPAID",
          expiry: Math.floor(Date.now() / 1000) + 1800,
          address: destAddress,
          fee_options: [{ fee_index: 0, fee_reserve: 2_000, estimated_blocks: 3 }],
        });
      }
      if (url === `${TEST_MINT}/v1/melt/onchain`) {
        // Verify write-ahead persistence in IndexedDB BEFORE the mint receives the proofs.
        const savedSwap = await wrap<StoredOnchainSwap | undefined>(
          (await store(STORES.settings, "readonly")).get(swapStorageKey("nut05-nut05_q_1")),
        );
        const allProofs = await allRows<StoredProof>(STORES.proofs);
        sawPersistedBeforeHttpMelt =
          savedSwap?.state === "melting" &&
          Boolean(savedSwap.sealedSecrets) &&
          allProofs.filter((p) => p.reserved).reduce((s, p) => s + p.amount, 0) === 12_000;

        return jsonResponse({
          quote: "nut05_q_1",
          amount: 10_000,
          unit: "sat",
          state: "PAID",
          expiry: Math.floor(Date.now() / 1000) + 1800,
          address: destAddress,
          fee_options: [{ fee_index: 0, fee_reserve: 2_000, estimated_blocks: 3 }],
          selected_fee_index: 0,
          outpoint: `${expectedTxid}:0`,
          change: [{ id: KEYSET, amount: 450, C_: PROOF_C }],
        });
      }
      throw new Error(`Unexpected fetch URL: ${url}`);
    });

    const events = {
      onChange: vi.fn(),
      onTestMintNeeded: vi.fn(),
      onQuotePaid: vi.fn(),
      onMeltResolved: vi.fn(),
    };
    const wallet = new CashuWallet(() => [TEST_MINT], events, () => [TEST_MINT], {
      fetch: mockFetch as unknown as typeof fetch,
      pollIntervalMs: 30,
      watchTimeoutMs: 5_000,
    });

    const quoted = await wallet.quoteCashuToOnchain({
      amountSats: 10_000,
      destination: destAddress,
      network: "testnet",
      bitcoinNetwork: "regtest",
    });
    expect(quoted.route).toBe("nut05_onchain");
    expect(quoted.quote.netReceiveOnchainSats).toBe(10_000);
    expect(quoted.quote.totalCashuSats).toBe(12_000);

    const settled = await wallet.withdrawCashuToOnchain({
      amountSats: 10_000,
      destination: destAddress,
      network: "testnet",
      bitcoinNetwork: "regtest",
      note: "Cold storage sweep",
    });

    expect(sawPersistedBeforeHttpMelt).toBe(true);
    expect(settled).toMatchObject({
      id: "nut05-nut05_q_1",
      route: "nut05_onchain",
      state: "claimed",
      txid: expectedTxid,
      payoutSats: 10_000,
      totalCashuSats: 11_550,
      totalFeeSats: 1_550,
    });

    // 500 sat untouched + 450 sat NUT-08 unblinded change = 950 sats free balance.
    expect(await wallet.balance("testnet")).toBe(950);

    // Sealed secrets are wiped at rest once terminal.
    const storedSwap = await wrap<StoredOnchainSwap | undefined>(
      (await store(STORES.settings, "readonly")).get(swapStorageKey(settled.id)),
    );
    expect(storedSwap?.sealedSecrets).toBeUndefined();

    const history = await allRows<WalletTx>(STORES.walletTx);
    expect(history).toMatchObject([
      {
        kind: "onchain-out",
        amount: 10_000,
        fee: 1_550,
        txid: expectedTxid,
        note: "Cold storage sweep",
      },
    ]);
    await wallet.stop();
  });

  it("2. executes atomic Boltz v2 Reverse Submarine Swap (concurrent HODL melt + lockup UTXO watcher + Taproot script-path claim broadcast)", async () => {
    mintControl.nut05Onchain = false;
    await seedProofs(TEST_MINT, [
      [15_000, "b-15000"],
      [5_000, "b-5000"],
    ]);

    const destAddress = fakeAddress();
    const boltzUrl = "http://127.0.0.1:9001";
    const esploraUrl = "http://127.0.0.1:47002";

    let verifiedTreeFromServer: ReturnType<typeof buildBoltzReverseSwapTree> extends { ok: true; tree: infer T } | { ok: false } ? T : never;
    let lockupUtxo: { rawHex: string; txid: string; vout: number; amountSats: number } | undefined;
    let broadcastedClaimHex: string | undefined;
    let resolveHodlMelt: (() => void) | undefined;
    const hodlMeltSettled = new Promise<void>((resolve) => {
      resolveHodlMelt = resolve;
    });

    mintControl.createMeltQuoteBolt11.mockImplementation(async (invoice: string) => {
      const match = /^lnbcrt(\d+)n1/i.exec(invoice);
      const amountSats = match ? Number(match[1]) / 10 : 0;
      return {
        quote: "boltz_melt_q1",
        request: invoice,
        amount: Amount.from(amountSats),
        fee_reserve: Amount.from(150),
        state: "UNPAID",
        expiry: Math.floor(Date.now() / 1000) + 3600,
      };
    });

    mintControl.completeMelt.mockImplementation(async () => {
      // Simulate HODL invoice staying pending until our claim transaction reveals the preimage on-chain!
      await hodlMeltSettled;
      return {
        quote: { quote: "boltz_melt_q1", state: "PAID" },
        change: [{ id: KEYSET, amount: Amount.from(50), secret: "boltz-melt-change-50", C: PROOF_C } as Proof],
        outputData: [],
      };
    });

    const mockFetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
      const url = String(input);
      if (url === `${esploraUrl}/fee-estimates`) return jsonResponse({ "3": 2 });
      if (url === `${esploraUrl}/blocks/tip/height`) return textResponse("500");
      if (url === `${boltzUrl}/v2/swap/reverse` && (!init?.method || init.method === "GET")) {
        return jsonResponse({
          BTC: {
            BTC: {
              hash: "pair_regtest_1",
              limits: { minimal: 1_000, maximal: 10_000_000 },
              fees: { percentage: 0.5, minerFees: { lockup: 150, claim: 140 } },
            },
          },
        });
      }
      if (url === `${boltzUrl}/v2/swap/reverse` && init?.method === "POST") {
        const body = JSON.parse(String(init.body)) as {
          invoiceAmount: number;
          preimageHash: string;
          claimPublicKey: string;
        };
        const builtTree = buildBoltzReverseSwapTree({
          preimageHash: body.preimageHash,
          claimPublicKey: body.claimPublicKey,
          refundPublicKey: BOLTZ_REFUND_PK_HEX,
          timeoutBlockHeight: 644,
          bitcoinNetwork: "regtest",
        });
        if (!builtTree.ok) throw new Error(builtTree.reason);
        verifiedTreeFromServer = builtTree.tree;
        const onchainAmount = body.invoiceAmount - Math.ceil(body.invoiceAmount * 0.005) - 150;
        const lockup = buildLockupRawTx(builtTree.tree.scriptPubKey, onchainAmount);
        lockupUtxo = { ...lockup, amountSats: onchainAmount };
        return jsonResponse(
          {
            id: "boltz_swap_1",
            invoice: fakeInvoice(body.invoiceAmount, hexToBytes(body.preimageHash)),
            onchainAmount,
            timeoutBlockHeight: 644,
            lockupAddress: builtTree.tree.lockupAddress,
            refundPublicKey: BOLTZ_REFUND_PK_HEX,
            swapTree: {
              claimLeaf: { version: 0xc0, output: builtTree.tree.claimLeaf.scriptHex },
              refundLeaf: { version: 0xc0, output: builtTree.tree.refundLeaf.scriptHex },
            },
          },
          201,
        );
      }
      if (url.startsWith(`${esploraUrl}/address/`) && url.endsWith("/utxo")) {
        if (!lockupUtxo) return jsonResponse([]);
        return jsonResponse([
          { txid: lockupUtxo.txid, vout: lockupUtxo.vout, value: lockupUtxo.amountSats },
        ]);
      }
      if (url === `${boltzUrl}/v2/chain/BTC/transaction` && init?.method === "POST") {
        const parsed = JSON.parse(String(init.body)) as { hex: string };
        broadcastedClaimHex = parsed.hex;
        resolveHodlMelt?.();
        return jsonResponse({ id: "accepted" }, 201);
      }
      if (url === `${esploraUrl}/tx` && init?.method === "POST") {
        broadcastedClaimHex = String(init.body);
        resolveHodlMelt?.();
        const verified = verifyBoltzReverseClaimTx({
          txHex: broadcastedClaimHex,
          verifiedTree: verifiedTreeFromServer!,
          utxo: {
            txid: lockupUtxo!.txid,
            vout: lockupUtxo!.vout,
            amountSats: lockupUtxo!.amountSats,
            scriptPubKeyHex: verifiedTreeFromServer!.scriptPubKeyHex,
          },
          expectedDestinationAddress: destAddress,
        });
        expect(verified.ok).toBe(true);
        return textResponse(verified.ok ? verified.txid : "");
      }
      throw new Error(`Unexpected fetch URL: ${url}`);
    });

    const wallet = new CashuWallet(
      () => [TEST_MINT],
      { onChange: vi.fn(), onTestMintNeeded: vi.fn(), onQuotePaid: vi.fn(), onMeltResolved: vi.fn() },
      () => [TEST_MINT],
      {
        fetch: mockFetch as unknown as typeof fetch,
        pollIntervalMs: 20,
        watchTimeoutMs: 5_000,
      },
    );

    const swapView = await wallet.withdrawCashuToOnchain({
      amountSats: 10_000,
      destination: destAddress,
      network: "testnet",
      bitcoinNetwork: "regtest",
      boltzUrl,
      esploraUrls: [esploraUrl],
      feeRateSatPerVb: 2,
      note: "Boltz atomic withdrawal",
    });

    expect(swapView.route).toBe("boltz_reverse_swap");
    expect(swapView.state).toBe("claimed");
    expect(swapView.txid).toMatch(/^[0-9a-f]{64}$/);
    expect(swapView.payoutSats).toBeGreaterThanOrEqual(10_000);
    expect(broadcastedClaimHex).toBeDefined();

    // PendingMelt must be settled and gone, and 50-sat change proof saved.
    expect(await allRows<PendingMelt>(STORES.melts)).toEqual([]);
    const history = await allRows<WalletTx>(STORES.walletTx);
    expect(history).toHaveLength(1);
    expect(history[0]).toMatchObject({
      kind: "onchain-out",
      amount: swapView.payoutSats,
      txid: swapView.txid,
      note: "Boltz atomic withdrawal",
    });

    const storedSwap = await wrap<StoredOnchainSwap | undefined>(
      (await store(STORES.settings, "readonly")).get(swapStorageKey("boltz_swap_1")),
    );
    expect(storedSwap?.sealedSecrets).toBeUndefined();
    await wallet.stop();
  });

  it("3. recovers after crash/restart mid-swap (sealed DataKey secrets decrypted on boot, claim tx broadcast automatically)", async () => {
    const profileDataKey = await crypto.subtle.generateKey({ name: "AES-GCM", length: 256 }, false, [
      "encrypt",
      "decrypt",
    ]);
    setDataKey(profileDataKey);

    await seedProofs(TEST_MINT, [[20_000, "crash-20000"]]);
    const destAddress = fakeAddress();
    const boltzUrl = "http://127.0.0.1:9001";
    const esploraUrl = "http://127.0.0.1:47002";

    let lockupVisibleInMempool = false;
    let lockupUtxo: { rawHex: string; txid: string; vout: number; amountSats: number } | undefined;
    let verifiedTreeFromServer: ReturnType<typeof buildBoltzReverseSwapTree> extends { ok: true; tree: infer T } | { ok: false } ? T : never;
    let claimBroadcastCount = 0;

    mintControl.createMeltQuoteBolt11.mockImplementation(async (invoice: string) => {
      const match = /^lnbcrt(\d+)n1/i.exec(invoice);
      const amountSats = match ? Number(match[1]) / 10 : 0;
      return {
        quote: "crash_melt_q1",
        request: invoice,
        amount: Amount.from(amountSats),
        fee_reserve: Amount.from(100),
        state: "UNPAID",
        expiry: Math.floor(Date.now() / 1000) + 3600,
      };
    });

    // First run crashes/drops connection during completeMelt before lockup UTXO is visible.
    mintControl.completeMelt.mockRejectedValueOnce(new TypeError("Network connection lost during crash"));
    mintControl.checkMeltQuoteBolt11.mockImplementation(async () => ({
      quote: "crash_melt_q1",
      state: claimBroadcastCount > 0 ? "PAID" : "PENDING",
      change: [],
    }));

    const mockFetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
      const url = String(input);
      if (url === `${esploraUrl}/fee-estimates`) return jsonResponse({ "3": 2 });
      if (url === `${esploraUrl}/blocks/tip/height`) return textResponse("510");
      if (url === `${boltzUrl}/v2/swap/reverse` && (!init?.method || init.method === "GET")) {
        return jsonResponse({
          BTC: {
            BTC: {
              hash: "pair_crash",
              limits: { minimal: 1_000, maximal: 10_000_000 },
              fees: { percentage: 0.5, minerFees: { lockup: 150, claim: 140 } },
            },
          },
        });
      }
      if (url === `${boltzUrl}/v2/swap/reverse` && init?.method === "POST") {
        const body = JSON.parse(String(init.body)) as {
          invoiceAmount: number;
          preimageHash: string;
          claimPublicKey: string;
        };
        const builtTree = buildBoltzReverseSwapTree({
          preimageHash: body.preimageHash,
          claimPublicKey: body.claimPublicKey,
          refundPublicKey: BOLTZ_REFUND_PK_HEX,
          timeoutBlockHeight: 660,
          bitcoinNetwork: "regtest",
        });
        if (!builtTree.ok) throw new Error(builtTree.reason);
        verifiedTreeFromServer = builtTree.tree;
        const onchainAmount = body.invoiceAmount - Math.ceil(body.invoiceAmount * 0.005) - 150;
        const lockup = buildLockupRawTx(builtTree.tree.scriptPubKey, onchainAmount);
        lockupUtxo = { ...lockup, amountSats: onchainAmount };
        return jsonResponse(
          {
            id: "boltz_crash_swap",
            invoice: fakeInvoice(body.invoiceAmount, hexToBytes(body.preimageHash)),
            onchainAmount,
            timeoutBlockHeight: 660,
            lockupAddress: builtTree.tree.lockupAddress,
            refundPublicKey: BOLTZ_REFUND_PK_HEX,
            swapTree: {
              claimLeaf: { version: 0xc0, output: builtTree.tree.claimLeaf.scriptHex },
              refundLeaf: { version: 0xc0, output: builtTree.tree.refundLeaf.scriptHex },
            },
          },
          201,
        );
      }
      if (url.startsWith(`${esploraUrl}/address/`) && url.endsWith("/utxo")) {
        if (!lockupVisibleInMempool || !lockupUtxo) return jsonResponse([]);
        return jsonResponse([{ txid: lockupUtxo.txid, vout: lockupUtxo.vout, value: lockupUtxo.amountSats }]);
      }
      if (url.includes("/v2/swap/") && !url.endsWith("/reverse")) {
        return jsonResponse({ status: "invoice.set" });
      }
      if (url === `${boltzUrl}/v2/chain/BTC/transaction` && init?.method === "POST") {
        claimBroadcastCount += 1;
        return jsonResponse({ id: "ok" }, 201);
      }
      if (url === `${esploraUrl}/tx` && init?.method === "POST") {
        const txHex = String(init.body);
        const verified = verifyBoltzReverseClaimTx({
          txHex,
          verifiedTree: verifiedTreeFromServer!,
          utxo: {
            txid: lockupUtxo!.txid,
            vout: lockupUtxo!.vout,
            amountSats: lockupUtxo!.amountSats,
            scriptPubKeyHex: verifiedTreeFromServer!.scriptPubKeyHex,
          },
          expectedDestinationAddress: destAddress,
        });
        expect(verified.ok).toBe(true);
        claimBroadcastCount += 1;
        return textResponse(verified.ok ? verified.txid : "");
      }
      throw new Error(`Unexpected fetch URL: ${url}`);
    });

    const walletBeforeCrash = new CashuWallet(
      () => [TEST_MINT],
      { onChange: vi.fn(), onTestMintNeeded: vi.fn(), onQuotePaid: vi.fn(), onMeltResolved: vi.fn() },
      () => [TEST_MINT],
      {
        fetch: mockFetch as unknown as typeof fetch,
        pollIntervalMs: 25,
        watchTimeoutMs: 60,
      },
    );

    const interrupted = await walletBeforeCrash.withdrawCashuToOnchain({
      amountSats: 8_000,
      destination: destAddress,
      network: "testnet",
      bitcoinNetwork: "regtest",
      boltzUrl,
      esploraUrls: [esploraUrl],
      feeRateSatPerVb: 2,
    });
    expect(interrupted.state).toBe("melting");
    expect(claimBroadcastCount).toBe(0);

    // Verify secrets in IndexedDB are AES-GCM v2 sealed (never plaintext).
    const rawSaved = await wrap<StoredOnchainSwap | undefined>(
      (await store(STORES.settings, "readonly")).get(swapStorageKey("boltz_crash_swap")),
    );
    expect(rawSaved?.sealedSecrets).toMatchObject({ v: 2 });
    expect(JSON.stringify(rawSaved)).not.toContain("claimSecretKeyHex");

    await walletBeforeCrash.stop();

    // While the app was closed, Boltz broadcast the lockup UTXO into the mempool.
    lockupVisibleInMempool = true;

    // Restart a fresh CashuWallet instance on the same IndexedDB and trigger recovery.
    const walletAfterRestart = new CashuWallet(
      () => [TEST_MINT],
      { onChange: vi.fn(), onTestMintNeeded: vi.fn(), onQuotePaid: vi.fn(), onMeltResolved: vi.fn() },
      () => [TEST_MINT],
      {
        fetch: mockFetch as unknown as typeof fetch,
        pollIntervalMs: 25,
        watchTimeoutMs: 5_000,
      },
    );

    const recovered = await walletAfterRestart.recoverPendingOnchainSwaps({ network: "testnet" });
    const recoveredSwap = recovered.find((s) => s.id === "boltz_crash_swap");
    expect(recoveredSwap).toMatchObject({
      id: "boltz_crash_swap",
      state: "claimed",
      txid: expect.stringMatching(/^[0-9a-f]{64}$/),
    });
    expect(claimBroadcastCount).toBeGreaterThanOrEqual(1);

    const wipedAfterClaim = await wrap<StoredOnchainSwap | undefined>(
      (await store(STORES.settings, "readonly")).get(swapStorageKey("boltz_crash_swap")),
    );
    expect(wipedAfterClaim?.sealedSecrets).toBeUndefined();
    await walletAfterRestart.stop();
  });

  it("4. aborts immediately with 0 Cashu proofs melted if a rogue Boltz server returns a mismatched paymentHash or tampered swapTree", async () => {
    await seedProofs(TEST_MINT, [[25_000, "safe-25000"]]);
    const destAddress = fakeAddress();
    const boltzUrl = "http://127.0.0.1:9001";
    const esploraUrl = "http://127.0.0.1:47002";

    let attackMode: "wrong_payment_hash" | "tampered_swap_tree" = "wrong_payment_hash";

    const mockFetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
      const url = String(input);
      if (url === `${esploraUrl}/fee-estimates`) return jsonResponse({ "3": 2 });
      if (url === `${esploraUrl}/blocks/tip/height`) return textResponse("500");
      if (url === `${boltzUrl}/v2/swap/reverse` && (!init?.method || init.method === "GET")) {
        return jsonResponse({
          BTC: {
            BTC: {
              hash: "pair_rogue",
              limits: { minimal: 1_000, maximal: 10_000_000 },
              fees: { percentage: 0.5, minerFees: { lockup: 150, claim: 140 } },
            },
          },
        });
      }
      if (url === `${boltzUrl}/v2/swap/reverse` && init?.method === "POST") {
        const body = JSON.parse(String(init.body)) as {
          invoiceAmount: number;
          preimageHash: string;
          claimPublicKey: string;
        };
        const builtTree = buildBoltzReverseSwapTree({
          preimageHash: body.preimageHash,
          claimPublicKey: body.claimPublicKey,
          refundPublicKey: BOLTZ_REFUND_PK_HEX,
          timeoutBlockHeight: 644,
          bitcoinNetwork: "regtest",
        });
        if (!builtTree.ok) throw new Error(builtTree.reason);
        const onchainAmount = body.invoiceAmount - Math.ceil(body.invoiceAmount * 0.005) - 150;

        if (attackMode === "wrong_payment_hash") {
          // Rogue Boltz substitutes its own paymentHash so client could never claim on-chain.
          const attackerHash = new Uint8Array(32).fill(0x99);
          return jsonResponse(
            {
              id: "rogue_hash_swap",
              invoice: fakeInvoice(body.invoiceAmount, attackerHash),
              onchainAmount,
              timeoutBlockHeight: 644,
              lockupAddress: builtTree.tree.lockupAddress,
              refundPublicKey: BOLTZ_REFUND_PK_HEX,
              swapTree: {
                claimLeaf: { version: 0xc0, output: builtTree.tree.claimLeaf.scriptHex },
                refundLeaf: { version: 0xc0, output: builtTree.tree.refundLeaf.scriptHex },
              },
            },
            201,
          );
        }

        // Rogue Boltz tampers with claimLeaf script (substituting its own refund pubkey in claimLeaf).
        const tamperedClaimHex = builtTree.tree.claimLeaf.scriptHex.replace(
          bytesToHex(builtTree.tree.claimXonlyPubkey),
          bytesToHex(hexToBytes(BOLTZ_REFUND_PK_HEX).subarray(1, 33)),
        );
        return jsonResponse(
          {
            id: "rogue_tree_swap",
            invoice: fakeInvoice(body.invoiceAmount, hexToBytes(body.preimageHash)),
            onchainAmount,
            timeoutBlockHeight: 644,
            lockupAddress: builtTree.tree.lockupAddress,
            refundPublicKey: BOLTZ_REFUND_PK_HEX,
            swapTree: {
              claimLeaf: { version: 0xc0, output: tamperedClaimHex },
              refundLeaf: { version: 0xc0, output: builtTree.tree.refundLeaf.scriptHex },
            },
          },
          201,
        );
      }
      throw new Error(`Unexpected fetch URL: ${url}`);
    });

    const wallet = new CashuWallet(
      () => [TEST_MINT],
      { onChange: vi.fn(), onTestMintNeeded: vi.fn(), onQuotePaid: vi.fn(), onMeltResolved: vi.fn() },
      () => [TEST_MINT],
      { fetch: mockFetch as unknown as typeof fetch },
    );

    await expect(
      wallet.withdrawCashuToOnchain({
        amountSats: 10_000,
        destination: destAddress,
        network: "testnet",
        bitcoinNetwork: "regtest",
        boltzUrl,
        esploraUrls: [esploraUrl],
      }),
    ).rejects.toMatchObject({
      name: "CashuOnchainSwapError",
      code: "payment_hash_mismatch",
    });

    attackMode = "tampered_swap_tree";
    await expect(
      wallet.withdrawCashuToOnchain({
        amountSats: 10_000,
        destination: destAddress,
        network: "testnet",
        bitcoinNetwork: "regtest",
        boltzUrl,
        esploraUrls: [esploraUrl],
      }),
    ).rejects.toMatchObject({
      name: "CashuOnchainSwapError",
      code: "invalid_swap_tree",
    });

    // Zero Cashu melt calls, zero reserved proofs, full 25,000 sats intact!
    expect(mintControl.createMeltQuoteBolt11).not.toHaveBeenCalled();
    expect(mintControl.prepareMelt).not.toHaveBeenCalled();
    expect(mintControl.completeMelt).not.toHaveBeenCalled();
    expect(await wallet.balance("testnet")).toBe(25_000);
    expect((await allRows<StoredProof>(STORES.proofs)).every((p) => !p.reserved)).toBe(true);
    await wallet.stop();
  });

  it("5. unreserves Cashu proofs cleanly when an unpaid swap expires, and guards wallet removal while in flight", async () => {
    await seedProofs(TEST_MINT, [[15_000, "exp-15000"]]);
    const destAddress = fakeAddress();
    const boltzUrl = "http://127.0.0.1:9001";
    const esploraUrl = "http://127.0.0.1:47002";

    let swapExpiredOnBoltz = false;

    mintControl.createMeltQuoteBolt11.mockImplementation(async (invoice: string) => {
      const match = /^lnbcrt(\d+)n1/i.exec(invoice);
      const amountSats = match ? Number(match[1]) / 10 : 0;
      return {
        quote: "exp_melt_q1",
        request: invoice,
        amount: Amount.from(amountSats),
        fee_reserve: Amount.from(100),
        state: "UNPAID",
        expiry: Math.floor(Date.now() / 1000) + 3600,
      };
    });
    mintControl.completeMelt.mockRejectedValueOnce(new TypeError("Mint timeout"));
    mintControl.checkMeltQuoteBolt11.mockResolvedValue({
      quote: "exp_melt_q1",
      state: "UNPAID",
      change: [],
    });
    mintControl.checkProofsStates.mockResolvedValue([{ state: "UNSPENT" }]);

    const mockFetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
      const url = String(input);
      if (url === `${esploraUrl}/fee-estimates`) return jsonResponse({ "3": 2 });
      if (url === `${esploraUrl}/blocks/tip/height`) return textResponse(swapExpiredOnBoltz ? "700" : "500");
      if (url === `${boltzUrl}/v2/swap/reverse` && (!init?.method || init.method === "GET")) {
        return jsonResponse({
          BTC: {
            BTC: {
              hash: "pair_exp",
              limits: { minimal: 1_000, maximal: 10_000_000 },
              fees: { percentage: 0.5, minerFees: { lockup: 150, claim: 140 } },
            },
          },
        });
      }
      if (url === `${boltzUrl}/v2/swap/reverse` && init?.method === "POST") {
        const body = JSON.parse(String(init.body)) as {
          invoiceAmount: number;
          preimageHash: string;
          claimPublicKey: string;
        };
        const builtTree = buildBoltzReverseSwapTree({
          preimageHash: body.preimageHash,
          claimPublicKey: body.claimPublicKey,
          refundPublicKey: BOLTZ_REFUND_PK_HEX,
          timeoutBlockHeight: 650,
          bitcoinNetwork: "regtest",
        });
        if (!builtTree.ok) throw new Error(builtTree.reason);
        const onchainAmount = body.invoiceAmount - Math.ceil(body.invoiceAmount * 0.005) - 150;
        return jsonResponse(
          {
            id: "boltz_exp_swap",
            invoice: fakeInvoice(body.invoiceAmount, hexToBytes(body.preimageHash)),
            onchainAmount,
            timeoutBlockHeight: 650,
            lockupAddress: builtTree.tree.lockupAddress,
            refundPublicKey: BOLTZ_REFUND_PK_HEX,
            swapTree: {
              claimLeaf: { version: 0xc0, output: builtTree.tree.claimLeaf.scriptHex },
              refundLeaf: { version: 0xc0, output: builtTree.tree.refundLeaf.scriptHex },
            },
          },
          201,
        );
      }
      if (url.startsWith(`${esploraUrl}/address/`) && url.endsWith("/utxo")) {
        return jsonResponse([]);
      }
      if (url.includes("/v2/swap/reverse/boltz_exp_swap/transaction")) {
        return jsonResponse({}, 404);
      }
      if (url === `${boltzUrl}/v2/swap/boltz_exp_swap`) {
        return jsonResponse({ status: swapExpiredOnBoltz ? "swap.expired" : "invoice.set" });
      }
      throw new Error(`Unexpected fetch URL: ${url}`);
    });

    const wallet = new CashuWallet(
      () => [TEST_MINT],
      { onChange: vi.fn(), onTestMintNeeded: vi.fn(), onQuotePaid: vi.fn(), onMeltResolved: vi.fn() },
      () => [TEST_MINT],
      {
        fetch: mockFetch as unknown as typeof fetch,
        pollIntervalMs: 25,
        watchTimeoutMs: 60,
      },
    );

    const inFlight = await wallet.withdrawCashuToOnchain({
      amountSats: 6_000,
      destination: destAddress,
      network: "testnet",
      bitcoinNetwork: "regtest",
      boltzUrl,
      esploraUrls: [esploraUrl],
    });
    expect(inFlight.state).toBe("melting");
    expect(await wallet.balance("testnet")).toBe(15_000 - inFlight.totalCashuSats);
    expect((await wallet.view("testnet")).setAside).toBe(inFlight.totalCashuSats);
    expect((await wallet.view("testnet")).pendingOnchainSwaps).toHaveLength(1);

    // Wallet removal is refused while an on-chain withdrawal is in flight.
    await expect(wallet.forget([TEST_MINT], true)).rejects.toThrow(/still in flight/i);

    // Now Boltz swap expires and mint confirms UNPAID + UNSPENT.
    swapExpiredOnBoltz = true;
    const afterRecovery = await wallet.recoverPendingOnchainSwaps({ network: "testnet" });
    expect(afterRecovery.find((s) => s.id === "boltz_exp_swap")?.state).toBe("failed");

    // Full 15,000 sats unreserved and spendable again!
    expect(await wallet.balance("testnet")).toBe(15_000);
    expect((await wallet.view("testnet")).setAside).toBe(0);
    expect((await wallet.view("testnet")).pendingOnchainSwaps).toBeUndefined();
    expect(await allRows<PendingMelt>(STORES.melts)).toEqual([]);
    await wallet.stop();
  });

  it("6. enforces Mainnet confirmedReal gate, strict Testnet/Mainnet address isolation, and 1-tap BDK destination resolution", async () => {
    mintControl.nut05Onchain = true;
    await seedProofs(TEST_MINT, [[20_000, "t-20000"]]);
    await seedProofs(MAINNET_MINT, [[20_000, "m-20000"]]);

    const mainnetBech32 = "bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t4";
    const testnetSignetBech32 = "tb1qw508d6qejxtdg4y5r3zarvary0c5xw7kxpjzsx";
    expect(validateCashuOnchainDestination(mainnetBech32, "mainnet").ok).toBe(true);
    expect(validateCashuOnchainDestination(testnetSignetBech32, "testnet").ok).toBe(true);

    const bdkGeneratedAddress = fakeAddress();
    const resolveBdkDestination = vi.fn(async (network: "testnet" | "mainnet") => ({
      address: network === "mainnet" ? mainnetBech32 : bdkGeneratedAddress,
      bitcoinNetwork: (network === "mainnet" ? "bitcoin" : "regtest") as BitcoinNetwork,
      esploraUrls: network === "mainnet" ? ["https://blockstream.info/api"] : ["http://127.0.0.1:47002"],
    }));

    const mockFetch = vi.fn(async (input: RequestInfo | URL): Promise<Response> => {
      const url = String(input);
      if (url.endsWith("/fee-estimates")) return jsonResponse({ "3": 3 });
      if (url === `${TEST_MINT}/v1/melt/quote/onchain`) {
        return jsonResponse({
          quote: "bdk_q1",
          amount: 5_000,
          unit: "sat",
          state: "UNPAID",
          expiry: Math.floor(Date.now() / 1000) + 1800,
          address: bdkGeneratedAddress,
          fee_reserve: 400,
        });
      }
      throw new Error(`Unexpected fetch URL: ${url}`);
    });

    const wallet = new CashuWallet(
      (net) => (net === "mainnet" ? [MAINNET_MINT] : [TEST_MINT]),
      { onChange: vi.fn(), onTestMintNeeded: vi.fn(), onQuotePaid: vi.fn(), onMeltResolved: vi.fn() },
      () => [TEST_MINT, MAINNET_MINT],
      {
        fetch: mockFetch as unknown as typeof fetch,
        resolveBdkDestination,
      },
    );

    // 6a. Mainnet withdrawal without confirmedReal === true is hard-refused before any network call!
    await expect(
      wallet.withdrawCashuToOnchain({
        amountSats: 5_000,
        destination: mainnetBech32,
        network: "mainnet",
      }),
    ).rejects.toThrow(/real money/i);
    expect(mockFetch).not.toHaveBeenCalled();

    // 6b. Testnet mode rejects Mainnet bc1... addresses (`network_mismatch`).
    await expect(
      wallet.quoteCashuToOnchain({
        amountSats: 5_000,
        destination: mainnetBech32,
        network: "testnet",
      }),
    ).rejects.toBeInstanceOf(CashuOnchainSwapError);
    await expect(
      wallet.quoteCashuToOnchain({
        amountSats: 5_000,
        destination: mainnetBech32,
        network: "testnet",
      }),
    ).rejects.toMatchObject({ code: "network_mismatch" });

    // 6c. Mainnet mode (even with confirmedReal: true) rejects Testnet tb1... addresses (`network_mismatch`).
    await expect(
      wallet.withdrawCashuToOnchain({
        amountSats: 5_000,
        destination: testnetSignetBech32,
        network: "mainnet",
        confirmedReal: true,
      }),
    ).rejects.toMatchObject({ code: "network_mismatch" });

    // 6d. Omitted destination or `"bdk"` resolves a fresh address from BDK on the matching network!
    const bdkQuote = await wallet.quoteCashuToOnchain({
      amountSats: 5_000,
      destination: "bdk",
      network: "testnet",
    });
    expect(resolveBdkDestination).toHaveBeenCalledWith("testnet");
    expect(bdkQuote.destinationSource).toBe("bdk");
    expect(bdkQuote.destinationAddress).toBe(bdkGeneratedAddress);
    expect(bdkQuote.bitcoinNetwork).toBe("regtest");

    await wallet.stop();
  });
});
