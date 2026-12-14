// covers: wallet.cashu.onchain-swap.engine, wallet.cashu.onchain-swap.protocol
import "fake-indexeddb/auto";
import { bech32 } from "@scure/base";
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
  /** The mints that pay out on-chain, when not every mint does as `nut05Onchain` says. */
  nut05OnchainMints: null as Set<string> | null,
  inputFeePerProof: 0,
  mintRequest: vi.fn(async (opts: unknown) => opts),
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
      mint = { _request: mintControl.mintRequest };
      async loadMint(): Promise<void> {}
      keyChain = { getKeysets: () => [{ id: KEYSET, isActive: true, fee: mintControl.inputFeePerProof * 1000 }] };
      getKeyset = () => ({ id: KEYSET, keys: { 1: PROOF_C, 2: PROOF_C, 4: PROOF_C, 8: PROOF_C, 16: PROOF_C, 32: PROOF_C, 64: PROOF_C } });
      getMintInfo = () => {
        const methods = [
          { method: "bolt11", unit: "sat", min_amount: 1, max_amount: 1_000_000 },
          ...((mintControl.nut05OnchainMints ? mintControl.nut05OnchainMints.has(this.url) : mintControl.nut05Onchain)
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
      getFeesForProofs = (proofs?: unknown[]) =>
        real.Amount.from((Array.isArray(proofs) ? proofs.length : 0) * mintControl.inputFeePerProof);
      getFeesToInclude = () => real.Amount.from(mintControl.inputFeePerProof);
      selectProofsToSend = (proofs: { id: string; amount: number; secret: string; C: string }[], amount: number) => {
        let sum = 0;
        const send: Proof[] = [];
        const keep: Proof[] = [];
        for (const p of proofs) {
          const asProof = { id: p.id, amount: real.Amount.from(p.amount), secret: p.secret, C: p.C } as Proof;
          const requiredWithFees = amount + (send.length + 1) * mintControl.inputFeePerProof;
          if (sum < requiredWithFees) {
            send.push(asProof);
            sum += p.amount;
          } else {
            keep.push(asProof);
          }
        }
        const totalRequired = amount + send.length * mintControl.inputFeePerProof;
        return { keep, send: sum >= totalRequired ? send : [] };
      };
      prepareSwapToSend = async (
        amount: number,
        proofs: { id: string; amount: number; secret: string; C: string }[],
        opts?: { includeFees?: boolean },
        outputConfig?: { send?: { denominations?: number[] } },
      ) => {
        const denoms = outputConfig?.send?.denominations;
        const sendAmount = denoms ? denoms.reduce((s, d) => s + d, 0) : amount + (opts?.includeFees ? mintControl.inputFeePerProof : 0);
        let sum = 0;
        const inputs: Proof[] = [];
        for (const p of proofs) {
          inputs.push({ id: p.id, amount: real.Amount.from(p.amount), secret: p.secret, C: p.C } as Proof);
          sum += p.amount;
          if (sum >= sendAmount + inputs.length * mintControl.inputFeePerProof) break;
        }
        const inputFees = inputs.length * mintControl.inputFeePerProof;
        const changeAmount = sum - sendAmount - inputFees;
        return {
          amount: real.Amount.from(sendAmount),
          fees: real.Amount.from(inputFees),
          keysetId: KEYSET,
          inputs,
          keepOutputs: changeAmount > 0 ? [real.OutputData.createSingleRandomData(changeAmount, KEYSET)] : [],
          sendOutputs: denoms
            ? denoms.map((d) => real.OutputData.createSingleRandomData(d, KEYSET))
            : [real.OutputData.createSingleRandomData(sendAmount, KEYSET)],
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

const SIGNET_GENESIS = "00000008819873e925422c1ff0f99f7cc9bbb232af63a077a480a3633bee1ef6";
const MUTINYNET_BLOCK_1 = "000002855893a0a9b24eaffc5efc770558a326fee4fc10c9da22fc19cd2954f9";

/** Block 0 of the chain a test Esplora serves (`/block-height/0`): local ones are regtest, public ones by host and path. */
function blockZero(url: string): Response {
  const base = url.slice(0, -"/block-height/0".length);
  if (base.startsWith("http://127.0.0.1")) return textResponse("0f9188f13cb7b2c71f2a335e3a4fc328bf5beb436012afca590b1a11466e2206");
  if (base.includes("mutinynet") || base.includes("/signet")) return textResponse(SIGNET_GENESIS);
  if (base.includes("/testnet")) return textResponse("000000000933ea01ad0ee984209779baaec3ced90fa3f408719526f8d77f4943");
  return textResponse("000000000019d6689c085ae165831e934ff763ae46a2a6c172b3f1b60a8ce26f");
}

describe("Durable Cashu -> Bitcoin Layer 1 swap engine (CashuOnchainManager)", () => {
  beforeEach(async () => {
    vi.clearAllMocks();
    dropDataKey();
    mintControl.nut05Onchain = false;
    mintControl.nut05OnchainMints = null;
    mintControl.inputFeePerProof = 0;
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
      if (url.endsWith("/block-height/0")) return blockZero(url);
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
      if (url.endsWith("/block-height/0")) return blockZero(url);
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
          { txid: lockupUtxo.txid, vout: lockupUtxo.vout, value: lockupUtxo.amountSats, status: { confirmed: true, block_height: 499 } },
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
      if (url.startsWith(`${esploraUrl}/tx/`) && url.endsWith("/status")) {
        return jsonResponse({ confirmed: claimConfirmed, ...(claimConfirmed ? { block_height: 501 } : {}) });
      }
      throw new Error(`Unexpected fetch URL: ${url}`);
    });

    let claimConfirmed = false;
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

    // At 0 confirmations, swap enters non-terminal `claim_pending` and preserves sealedSecrets + claimTxHex!
    expect(swapView.id).toBe("boltz-boltz_swap_1");
    expect(swapView.route).toBe("boltz_reverse_swap");
    expect(swapView.state).toBe("claim_pending");
    expect(swapView.txid).toMatch(/^[0-9a-f]{64}$/);
    expect(swapView.payoutSats).toBeGreaterThanOrEqual(10_000);
    expect(broadcastedClaimHex).toBeDefined();

    const storedWhilePending = await wrap<StoredOnchainSwap | undefined>(
      (await store(STORES.settings, "readonly")).get(swapStorageKey("boltz-boltz_swap_1")),
    );
    expect(storedWhilePending?.sealedSecrets).toBeDefined();
    expect(storedWhilePending?.claimTxHex).toBe(broadcastedClaimHex);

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

    // Once Esplora reports 1+ confirmation, recovery finalizes `claim_pending -> claimed` and wipes sealedSecrets!
    claimConfirmed = true;
    const afterConf = await wallet.recoverPendingOnchainSwaps({ network: "testnet" });
    expect(afterConf.find((s) => s.id === "boltz-boltz_swap_1")?.state).toBe("claimed");

    const storedSwap = await wrap<StoredOnchainSwap | undefined>(
      (await store(STORES.settings, "readonly")).get(swapStorageKey("boltz-boltz_swap_1")),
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
    let claimConfirmedOnChain = false;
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
      if (url.endsWith("/block-height/0")) return blockZero(url);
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
        return jsonResponse([{ txid: lockupUtxo.txid, vout: lockupUtxo.vout, value: lockupUtxo.amountSats, status: { confirmed: true, block_height: 499 } }]);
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
      if (url.startsWith(`${esploraUrl}/tx/`) && url.endsWith("/status")) {
        return jsonResponse({
          confirmed: claimConfirmedOnChain,
          ...(claimConfirmedOnChain ? { block_height: 511 } : {}),
        });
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
      (await store(STORES.settings, "readonly")).get(swapStorageKey("boltz-boltz_crash_swap")),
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

    const recoveredPending = await walletAfterRestart.recoverPendingOnchainSwaps({ network: "testnet" });
    expect(recoveredPending.find((s) => s.id === "boltz-boltz_crash_swap")).toMatchObject({
      id: "boltz-boltz_crash_swap",
      state: "claim_pending",
      txid: expect.stringMatching(/^[0-9a-f]{64}$/),
    });
    expect(claimBroadcastCount).toBeGreaterThanOrEqual(1);

    // Secrets remain sealed while 0-conf (`claim_pending`), then wipe once confirmed!
    const stillSealedAtZeroConf = await wrap<StoredOnchainSwap | undefined>(
      (await store(STORES.settings, "readonly")).get(swapStorageKey("boltz-boltz_crash_swap")),
    );
    expect(stillSealedAtZeroConf?.sealedSecrets).toMatchObject({ v: 2 });

    claimConfirmedOnChain = true;
    const finalized = await walletAfterRestart.recoverPendingOnchainSwaps({ network: "testnet" });
    expect(finalized.find((s) => s.id === "boltz-boltz_crash_swap")?.state).toBe("claimed");

    const wipedAfterClaim = await wrap<StoredOnchainSwap | undefined>(
      (await store(STORES.settings, "readonly")).get(swapStorageKey("boltz-boltz_crash_swap")),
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
      if (url.endsWith("/block-height/0")) return blockZero(url);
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
      if (url.endsWith("/block-height/0")) return blockZero(url);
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
    expect(afterRecovery.find((s) => s.id === "boltz-boltz_exp_swap")?.state).toBe("failed");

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
      if (url.endsWith("/block-height/0")) return blockZero(url);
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
    ).rejects.toMatchObject({
      name: "CashuOnchainSwapError",
      code: "unconfirmed_real_money",
      message: expect.stringMatching(/real money/i),
    });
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

  it("7. preserves sealedSecrets in claim_pending, rebroadcasts on mempool eviction, handles Boltz lockup RBF, and fee-bumps when timeout headroom <= 18 blocks", async () => {
    await seedProofs(TEST_MINT, [[25_000, "rbf-25000"]]);
    const destAddress = fakeAddress();
    const boltzUrl = "http://127.0.0.1:9001";
    const esploraUrl = "http://127.0.0.1:47002";

    let tipHeight = 500;
    let verifiedTreeFromServer: ReturnType<typeof buildBoltzReverseSwapTree> extends { ok: true; tree: infer T } | { ok: false } ? T : never;
    let lockupUtxo: { rawHex: string; txid: string; vout: number; amountSats: number } | undefined;
    const broadcastedTxs: { txHex: string; txid: string; payoutSats: number }[] = [];
    let statusMode: "unconfirmed" | "evicted" | "confirmed" = "unconfirmed";

    mintControl.createMeltQuoteBolt11.mockImplementation(async (invoice: string) => {
      const match = /^lnbcrt(\d+)n1/i.exec(invoice);
      const amountSats = match ? Number(match[1]) / 10 : 0;
      return {
        quote: "rbf_melt_q1",
        request: invoice,
        amount: Amount.from(amountSats),
        fee_reserve: Amount.from(100),
        state: "UNPAID",
        expiry: Math.floor(Date.now() / 1000) + 3600,
      };
    });
    mintControl.completeMelt.mockImplementation(async () => ({
      quote: { quote: "rbf_melt_q1", state: "PAID" },
      change: [],
      outputData: [],
    }));
    mintControl.checkMeltQuoteBolt11.mockResolvedValue({
      quote: "rbf_melt_q1",
      state: "PAID",
      change: [],
    });

    const mockFetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
      const url = String(input);
      if (url.endsWith("/block-height/0")) return blockZero(url);
      if (url === `${esploraUrl}/fee-estimates`) return jsonResponse({ "3": 2 });
      if (url === `${esploraUrl}/blocks/tip/height`) return textResponse(String(tipHeight));
      if (url === `${boltzUrl}/v2/swap/reverse` && (!init?.method || init.method === "GET")) {
        return jsonResponse({
          BTC: {
            BTC: {
              hash: "pair_rbf",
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
          timeoutBlockHeight: 550,
          bitcoinNetwork: "regtest",
        });
        if (!builtTree.ok) throw new Error(builtTree.reason);
        verifiedTreeFromServer = builtTree.tree;
        const onchainAmount = body.invoiceAmount - Math.ceil(body.invoiceAmount * 0.005) - 150;
        const lockup = buildLockupRawTx(builtTree.tree.scriptPubKey, onchainAmount);
        lockupUtxo = { ...lockup, amountSats: onchainAmount };
        return jsonResponse(
          {
            id: "boltz_rbf_swap",
            invoice: fakeInvoice(body.invoiceAmount, hexToBytes(body.preimageHash)),
            onchainAmount,
            timeoutBlockHeight: 550,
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
        return jsonResponse([{ txid: lockupUtxo.txid, vout: lockupUtxo.vout, value: lockupUtxo.amountSats, status: { confirmed: true, block_height: 499 } }]);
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
        if (verified.ok) {
          broadcastedTxs.push({ txHex, txid: verified.txid, payoutSats: verified.payoutSats });
          return textResponse(verified.txid);
        }
        return textResponse("invalid", 400);
      }
      if (url === `${boltzUrl}/v2/chain/BTC/transaction` && init?.method === "POST") {
        return jsonResponse({ id: "relayed" }, 201);
      }
      if (url.startsWith(`${esploraUrl}/tx/`) && url.endsWith("/status")) {
        if (statusMode === "evicted") return textResponse("Transaction not found", 404);
        if (statusMode === "confirmed") return jsonResponse({ confirmed: true, block_height: tipHeight });
        return jsonResponse({ confirmed: false });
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
        recoveryIntervalMs: 60_000,
      },
    );

    const firstView = await wallet.withdrawCashuToOnchain({
      amountSats: 10_000,
      destination: destAddress,
      network: "testnet",
      bitcoinNetwork: "regtest",
      boltzUrl,
      esploraUrls: [esploraUrl],
      feeRateSatPerVb: 2,
    });
    expect(firstView.state).toBe("claim_pending");
    expect(broadcastedTxs).toHaveLength(1);
    const firstBroadcast = broadcastedTxs[0]!;

    // 7a. Evicted from mempool (`404` on `/tx/{txid}/status`): recovery rebroadcasts the exact stored claimTxHex!
    statusMode = "evicted";
    const afterEvict = await wallet.recoverPendingOnchainSwaps({ network: "testnet" });
    expect(afterEvict.find((s) => s.id === "boltz-boltz_rbf_swap")?.state).toBe("claim_pending");
    expect(broadcastedTxs).toHaveLength(2);
    expect(broadcastedTxs[1]!.txHex).toBe(firstBroadcast.txHex);

    // 7b. Evicted AND Boltz RBF-replaced its unconfirmed lockup tx with a new outpoint: recovery re-signs against new UTXO!
    const rbfLockupTx: Tx = {
      version: 2,
      lockTime: 0,
      inputs: [
        {
          txid: new Uint8Array(32).fill(0x77),
          vout: 1,
          scriptSig: new Uint8Array(0),
          sequence: 0xfffffffd,
          witness: [new Uint8Array(64).fill(0x33)],
        },
      ],
      outputs: [{ value: BigInt(lockupUtxo!.amountSats), script: verifiedTreeFromServer!.scriptPubKey }],
    };
    lockupUtxo = {
      rawHex: bytesToHex(encodeTx(rbfLockupTx, true)),
      txid: bytesToHex(txHash(rbfLockupTx).slice().reverse()),
      vout: 0,
      amountSats: lockupUtxo!.amountSats,
    };
    await wallet.recoverPendingOnchainSwaps({ network: "testnet" });
    expect(broadcastedTxs).toHaveLength(3);
    expect(broadcastedTxs[2]!.txid).not.toBe(firstBroadcast.txid);

    // 7c. Unconfirmed in mempool while tipHeight approaches timeoutBlockHeight (`550 - 538 = 12 <= 18`):
    // recovery signs and broadcasts a higher-fee RBF replacement (`feeRate * 2 = 4 sat/vB` -> lower payoutSats)!
    statusMode = "unconfirmed";
    tipHeight = 538;
    const afterFeeBump = await wallet.recoverPendingOnchainSwaps({ network: "testnet" });
    const bumpedView = afterFeeBump.find((s) => s.id === "boltz-boltz_rbf_swap")!;
    expect(bumpedView.state).toBe("claim_pending");
    expect(broadcastedTxs).toHaveLength(4);
    expect(broadcastedTxs[3]!.payoutSats).toBeLessThan(broadcastedTxs[2]!.payoutSats);
    expect(bumpedView.txid).toBe(broadcastedTxs[3]!.txid);

    // Confirm on-chain: transitions to `claimed` and wipes `sealedSecrets`!
    statusMode = "confirmed";
    const confirmedViews = await wallet.recoverPendingOnchainSwaps({ network: "testnet" });
    expect(confirmedViews.find((s) => s.id === "boltz-boltz_rbf_swap")?.state).toBe("claimed");
    const finalStored = await wrap<StoredOnchainSwap | undefined>(
      (await store(STORES.settings, "readonly")).get(swapStorageKey("boltz-boltz_rbf_swap")),
    );
    expect(finalStored?.sealedSecrets).toBeUndefined();
    await wallet.stop();
  });

  it("8. selects the funded mint identically between quoteCashuToOnchain and withdrawCashuToOnchain across multi-mint wallets", async () => {
    mintControl.nut05Onchain = true;
    const mintA = "https://mint-a.example";
    const mintB = "https://mint-b.example";
    await seedProofs(mintA, [[1_000, "ma-1000"]]);
    await seedProofs(mintB, [[50_000, "mb-50000"]]);

    const mainnetDest = "bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t4";
    const expectedTxid = "bb".repeat(32);
    const meltOnchainCalls: string[] = [];

    const mockFetch = vi.fn(async (input: RequestInfo | URL): Promise<Response> => {
      const url = String(input);
      if (url.endsWith("/block-height/0")) return blockZero(url);
      if (url.endsWith("/fee-estimates")) return jsonResponse({ "3": 2 });
      if (url === `${mintA}/v1/melt/quote/onchain` || url === `${mintB}/v1/melt/quote/onchain`) {
        return jsonResponse({
          quote: url === `${mintA}/v1/melt/quote/onchain` ? "qa_20k" : "qb_20k",
          amount: 20_000,
          unit: "sat",
          state: "UNPAID",
          expiry: Math.floor(Date.now() / 1000) + 1800,
          address: mainnetDest,
          fee_reserve: 500,
        });
      }
      if (url === `${mintB}/v1/melt/onchain`) {
        meltOnchainCalls.push(mintB);
        return jsonResponse({
          quote: "qb_20k",
          amount: 20_000,
          unit: "sat",
          state: "PAID",
          expiry: Math.floor(Date.now() / 1000) + 1800,
          address: mainnetDest,
          fee_reserve: 500,
          txid: expectedTxid,
          change: [],
        });
      }
      throw new Error(`Unexpected fetch URL: ${url}`);
    });

    const wallet = new CashuWallet(
      () => [mintA, mintB],
      { onChange: vi.fn(), onTestMintNeeded: vi.fn(), onQuotePaid: vi.fn(), onMeltResolved: vi.fn() },
      () => [mintA, mintB],
      { fetch: mockFetch as unknown as typeof fetch },
    );

    const quote = await wallet.quoteCashuToOnchain({
      amountSats: 20_000,
      destination: mainnetDest,
      network: "mainnet",
    });
    expect(quote.mint).toBe(mintB);

    const result = await wallet.withdrawCashuToOnchain({
      amountSats: 20_000,
      destination: mainnetDest,
      network: "mainnet",
      confirmedReal: true,
    });
    expect(result.mint).toBe(mintB);
    expect(result.state).toBe("claimed");
    expect(meltOnchainCalls).toEqual([mintB]);
    expect(await wallet.balance("mainnet")).toBe(1_000 + (50_000 - 20_500));
    await wallet.stop();
  });

  it("9. rejects empty-200 broadcast responses, persists claiming on 503 failure, and automatically retries via scheduled recovery", async () => {
    await seedProofs(TEST_MINT, [[20_000, "retry-20000"]]);
    const destAddress = fakeAddress();
    const boltzUrl = "http://127.0.0.1:9001";
    const esploraUrl = "http://127.0.0.1:47002";

    let verifiedTreeFromServer: ReturnType<typeof buildBoltzReverseSwapTree> extends { ok: true; tree: infer T } | { ok: false } ? T : never;
    let lockupUtxo: { rawHex: string; txid: string; vout: number; amountSats: number } | undefined;
    let esploraPostAttempts = 0;

    mintControl.createMeltQuoteBolt11.mockImplementation(async (invoice: string) => {
      const match = /^lnbcrt(\d+)n1/i.exec(invoice);
      const amountSats = match ? Number(match[1]) / 10 : 0;
      return {
        quote: "retry_melt_q1",
        request: invoice,
        amount: Amount.from(amountSats),
        fee_reserve: Amount.from(100),
        state: "UNPAID",
        expiry: Math.floor(Date.now() / 1000) + 3600,
      };
    });
    mintControl.completeMelt.mockResolvedValue({
      quote: { quote: "retry_melt_q1", state: "PAID" },
      change: [],
      outputData: [],
    });
    mintControl.checkMeltQuoteBolt11.mockResolvedValue({
      quote: "retry_melt_q1",
      state: "PAID",
      change: [],
    });

    const mockFetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
      const url = String(input);
      if (url.endsWith("/block-height/0")) return blockZero(url);
      if (url === `${esploraUrl}/fee-estimates`) return jsonResponse({ "3": 2 });
      if (url === `${esploraUrl}/blocks/tip/height`) return textResponse("500");
      if (url === `${boltzUrl}/v2/swap/reverse` && (!init?.method || init.method === "GET")) {
        return jsonResponse({
          BTC: {
            BTC: {
              hash: "pair_retry",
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
            id: "boltz_retry_swap",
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
        return jsonResponse([{ txid: lockupUtxo.txid, vout: lockupUtxo.vout, value: lockupUtxo.amountSats, status: { confirmed: true, block_height: 499 } }]);
      }
      if (url === `${esploraUrl}/tx` && init?.method === "POST") {
        esploraPostAttempts += 1;
        // Attempt 1: empty 200 body (must NOT be accepted!).
        if (esploraPostAttempts === 1) return textResponse("", 200);
        // Attempt 2: transient 503.
        if (esploraPostAttempts === 2) return textResponse("Service Unavailable", 503);
        // Attempt 3+: valid txid!
        const verified = verifyBoltzReverseClaimTx({
          txHex: String(init.body),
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
      if (url === `${boltzUrl}/v2/chain/BTC/transaction` && init?.method === "POST") {
        return jsonResponse({ id: "ok" }, 201);
      }
      if (url.startsWith(`${esploraUrl}/tx/`) && url.endsWith("/status")) {
        if (esploraPostAttempts < 3) return textResponse("Not found", 404);
        return jsonResponse({ confirmed: true, block_height: 502 });
      }
      throw new Error(`Unexpected fetch URL: ${url}`);
    });

    const wallet = new CashuWallet(
      () => [TEST_MINT],
      { onChange: vi.fn(), onTestMintNeeded: vi.fn(), onQuotePaid: vi.fn(), onMeltResolved: vi.fn() },
      () => [TEST_MINT],
      {
        fetch: mockFetch as unknown as typeof fetch,
        pollIntervalMs: 15,
        watchTimeoutMs: 5_000,
        recoveryIntervalMs: 50,
      },
    );

    // Attempt 1 returns empty 200 -> rejected -> persisted as `claiming` and background recovery scheduled!
    const initial = await wallet.withdrawCashuToOnchain({
      amountSats: 8_000,
      destination: destAddress,
      network: "testnet",
      bitcoinNetwork: "regtest",
      boltzUrl,
      esploraUrls: [esploraUrl],
      feeRateSatPerVb: 2,
    });
    expect(initial.state).toBe("claiming");
    expect(esploraPostAttempts).toBe(1);

    // Wait for scheduled 50ms recovery timers (Attempt 2 fails 503 -> schedules Attempt 3 -> succeeds & confirms!).
    await vi.waitFor(
      async () => {
        const list = await wallet.listPendingOnchainSwaps({ network: "testnet", includeTerminal: true });
        expect(list.find((s) => s.id === "boltz-boltz_retry_swap")?.state).toBe("claimed");
      },
      { timeout: 1_500, interval: 25 },
    );
    expect(esploraPostAttempts).toBeGreaterThanOrEqual(3);
    await wallet.stop();
  });

  it("10. blocks phantom-lockup preimage-theft attacks when rogue Boltz serves a fabricated lockup tx absent from Esplora", async () => {
    await seedProofs(TEST_MINT, [[20_000, "phantom-20000"]]);
    const destAddress = fakeAddress();
    const boltzUrl = "http://127.0.0.1:9001";
    const esploraUrl = "http://127.0.0.1:47002";

    let fabricatedLockupHex = "";
    let fabricatedTxid = "";
    let boltzBroadcastCalled = false;
    let esploraBroadcastCalled = false;

    mintControl.createMeltQuoteBolt11.mockImplementation(async (invoice: string) => {
      const match = /^lnbcrt(\d+)n1/i.exec(invoice);
      const amountSats = match ? Number(match[1]) / 10 : 0;
      return {
        quote: "phantom_melt_q1",
        request: invoice,
        amount: Amount.from(amountSats),
        fee_reserve: Amount.from(100),
        state: "UNPAID",
        expiry: Math.floor(Date.now() / 1000) + 3600,
      };
    });
    mintControl.completeMelt.mockRejectedValueOnce(new TypeError("HODL held open by rogue Boltz"));
    mintControl.checkMeltQuoteBolt11.mockResolvedValue({
      quote: "phantom_melt_q1",
      state: "PENDING",
      change: [],
    });

    const mockFetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
      const url = String(input);
      if (url.endsWith("/block-height/0")) return blockZero(url);
      if (url === `${esploraUrl}/fee-estimates`) return jsonResponse({ "3": 2 });
      if (url === `${esploraUrl}/blocks/tip/height`) return textResponse("500");
      if (url === `${boltzUrl}/v2/swap/reverse` && (!init?.method || init.method === "GET")) {
        return jsonResponse({
          BTC: {
            BTC: {
              hash: "pair_phantom",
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
        // Rogue Boltz builds a syntactically valid raw lockup tx that it NEVER broadcasts to Bitcoin!
        const fakeLockup = buildLockupRawTx(builtTree.tree.scriptPubKey, onchainAmount);
        fabricatedLockupHex = fakeLockup.rawHex;
        fabricatedTxid = fakeLockup.txid;
        return jsonResponse(
          {
            id: "boltz_phantom_swap",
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
      // Esplora has ZERO UTXOs at lockupAddress and 404s on the fabricated txid!
      if (url.startsWith(`${esploraUrl}/address/`) && url.endsWith("/utxo")) {
        return jsonResponse([]);
      }
      if (url === `${esploraUrl}/tx/${fabricatedTxid}/hex`) {
        return textResponse("Transaction not found", 404);
      }
      // Rogue Boltz serves the fabricated raw tx hex on both endpoints hoping to harvest `preimage`!
      if (url === `${boltzUrl}/v2/swap/reverse/boltz_phantom_swap/transaction`) {
        return jsonResponse({ id: fabricatedTxid, hex: fabricatedLockupHex });
      }
      if (url === `${boltzUrl}/v2/swap/boltz_phantom_swap`) {
        return jsonResponse({ status: "transaction.mempool", transaction: { id: fabricatedTxid, hex: fabricatedLockupHex } });
      }
      if (url === `${boltzUrl}/v2/chain/BTC/transaction` && init?.method === "POST") {
        boltzBroadcastCalled = true;
        return jsonResponse({ id: "stolen" }, 201);
      }
      if (url === `${esploraUrl}/tx` && init?.method === "POST") {
        esploraBroadcastCalled = true;
        return textResponse("unexpected", 400);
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
        watchTimeoutMs: 70,
        recoveryIntervalMs: 60_000,
      },
    );

    const view = await wallet.withdrawCashuToOnchain({
      amountSats: 8_000,
      destination: destAddress,
      network: "testnet",
      bitcoinNetwork: "regtest",
      boltzUrl,
      esploraUrls: [esploraUrl],
      feeRateSatPerVb: 2,
    });

    // Must remain in `melting` with ZERO claim tx signed and ZERO broadcasts to Boltz or Esplora!
    expect(view.state).toBe("melting");
    expect(view.txid).toBeUndefined();
    expect(boltzBroadcastCalled).toBe(false);
    expect(esploraBroadcastCalled).toBe(false);
    const stored = await wrap<StoredOnchainSwap | undefined>(
      (await store(STORES.settings, "readonly")).get(swapStorageKey("boltz-boltz_phantom_swap")),
    );
    expect(stored?.claimTxHex).toBeUndefined();
    await wallet.stop();
  });

  it("11. enforces SSRF filtering, Esplora-only tip verification + 36-block headroom, background melt safety, and strict send-mode budget caps", async () => {
    mintControl.inputFeePerProof = 25;
    await seedProofs(TEST_MINT, [
      [6_000, "s-6000"],
      [6_000, "s-6000-b"],
    ]);
    const destAddress = fakeAddress();
    const mutinynetAddr = "tb1qw508d6qejxtdg4y5r3zarvary0c5xw7kxpjzsx";
    const boltzUrl = "http://127.0.0.1:9001";
    const esploraUrl = "http://127.0.0.1:47002";

    // 11a. SSRF & query/fragment filtering on custom boltzUrl / esploraUrls (offline: nothing here may reach the network).
    const baseWallet = new CashuWallet(
      () => [TEST_MINT],
      { onChange: vi.fn(), onTestMintNeeded: vi.fn(), onQuotePaid: vi.fn(), onMeltResolved: vi.fn() },
      () => [TEST_MINT],
      { fetch: vi.fn(async () => Promise.reject(new TypeError("offline"))) as unknown as typeof fetch },
    );
    for (const badUrl of [
      "https://10.0.0.1/api",
      "https://192.168.1.50/api",
      "https://169.254.169.254/latest/meta-data",
      "https://100.64.0.1/api",
      "https://[::1]/api",
      "https://intranet.local/api",
      "https://api.boltz.mutinynet.com?leak=1",
      "https://api.boltz.mutinynet.com#frag",
    ]) {
      await expect(
        baseWallet.quoteCashuToOnchain({
          amountSats: 5_000,
          destination: mutinynetAddr,
          network: "testnet",
          boltzUrl: badUrl,
        }),
      ).rejects.toMatchObject({ code: "invalid_input" });
    }
    // Signet without explicit boltzUrl refuses the Boltz route: no public network has a default swap service.
    await expect(
      baseWallet.quoteCashuToOnchain({
        amountSats: 5_000,
        destination: mutinynetAddr,
        network: "testnet",
        bitcoinNetwork: "signet",
        route: "boltz_reverse_swap",
      }),
    ).rejects.toMatchObject({ code: "unsupported_onchain_melt" });
    await baseWallet.stop();

    // 11b. Esplora-only tip height check (fails closed if Esplora tip fails) + 36-block non-regtest headroom!
    let esploraTipOk = false;
    let boltzTimeoutHeight = 1_020; // delta = 20 < 36 when tip = 1000!
    const tipCheckFetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
      const url = String(input);
      // This local Esplora stands for a Mutinynet one: a signet's block 0, and Mutinynet's block 1.
      if (url.endsWith("/block-height/0")) return textResponse(SIGNET_GENESIS);
      if (url.endsWith("/block-height/1")) return textResponse(MUTINYNET_BLOCK_1);
      if (url === `${esploraUrl}/fee-estimates`) return jsonResponse({ "3": 2 });
      if (url === `${esploraUrl}/blocks/tip/height`) {
        return esploraTipOk ? textResponse("1000") : textResponse("down", 503);
      }
      if (url === `${boltzUrl}/v2/chain/BTC/heights`) {
        // Rogue Boltz tries to lie about tip height: must NEVER be called or trusted!
        return jsonResponse({ BTC: 100 });
      }
      if (url === `${boltzUrl}/v2/swap/reverse` && (!init?.method || init.method === "GET")) {
        return jsonResponse({
          BTC: {
            BTC: {
              hash: "pair_mutiny",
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
          timeoutBlockHeight: boltzTimeoutHeight,
          bitcoinNetwork: "mutinynet",
        });
        if (!builtTree.ok) throw new Error(builtTree.reason);
        const onchainAmount = body.invoiceAmount - Math.ceil(body.invoiceAmount * 0.005) - 150;
        const regtestInv = fakeInvoice(body.invoiceAmount, hexToBytes(body.preimageHash));
        const decodedInv = bech32.decode(regtestInv as `${string}1${string}`, false);
        const signetInv = bech32.encode(decodedInv.prefix.replace(/^lnbcrt/i, "lntbs"), decodedInv.words, false);
        return jsonResponse(
          {
            id: "mutiny_headroom_swap",
            invoice: signetInv,
            onchainAmount,
            timeoutBlockHeight: boltzTimeoutHeight,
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
      throw new Error(`Unexpected fetch URL: ${url}`);
    });

    const tipWallet = new CashuWallet(
      () => [TEST_MINT],
      { onChange: vi.fn(), onTestMintNeeded: vi.fn(), onQuotePaid: vi.fn(), onMeltResolved: vi.fn() },
      () => [TEST_MINT],
      { fetch: tipCheckFetch as unknown as typeof fetch },
    );
    await expect(
      tipWallet.withdrawCashuToOnchain({
        amountSats: 5_000,
        destination: mutinynetAddr,
        network: "testnet",
        bitcoinNetwork: "mutinynet",
        boltzUrl,
        esploraUrls: [esploraUrl],
      }),
    ).rejects.toMatchObject({ code: "network_unreachable" });

    esploraTipOk = true;
    await expect(
      tipWallet.withdrawCashuToOnchain({
        amountSats: 5_000,
        destination: mutinynetAddr,
        network: "testnet",
        bitcoinNetwork: "mutinynet",
        boltzUrl,
        esploraUrls: [esploraUrl],
      }),
    ).rejects.toMatchObject({ code: "timelock_too_close" });
    await tipWallet.stop();

    // 11c. Strict `amountMode: "send"` budget cap (`totalCashuSats <= amountSats`, including fee_reserve + keysetInputFee) on NUT-05!
    mintControl.nut05Onchain = true;
    const sendBudget = 10_000;
    const sendFetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
      const url = String(input);
      if (url.endsWith("/block-height/0")) return blockZero(url);
      if (url.endsWith("/fee-estimates")) return jsonResponse({ "3": 2 });
      if (url === `${TEST_MINT}/v1/melt/quote/onchain`) {
        const req = JSON.parse(String(init?.body)) as { amount: number };
        return jsonResponse({
          quote: `send_q_${req.amount}`,
          amount: req.amount,
          unit: "sat",
          state: "UNPAID",
          expiry: Math.floor(Date.now() / 1000) + 1800,
          address: destAddress,
          fee_reserve: 400,
        });
      }
      if (url === `${TEST_MINT}/v1/melt/onchain`) {
        const req = JSON.parse(String(init?.body)) as { quote: string };
        const quotedAmount = Number(req.quote.replace("send_q_", ""));
        return jsonResponse({
          quote: req.quote,
          amount: quotedAmount,
          unit: "sat",
          state: "PAID",
          expiry: Math.floor(Date.now() / 1000) + 1800,
          address: destAddress,
          fee_reserve: 400,
          txid: "dd".repeat(32),
          change: [],
        });
      }
      throw new Error(`Unexpected fetch URL: ${url}`);
    });

    const sendWallet = new CashuWallet(
      () => [TEST_MINT],
      { onChange: vi.fn(), onTestMintNeeded: vi.fn(), onQuotePaid: vi.fn(), onMeltResolved: vi.fn() },
      () => [TEST_MINT],
      { fetch: sendFetch as unknown as typeof fetch },
    );

    const sendQuote = await sendWallet.quoteCashuToOnchain({
      amountSats: sendBudget,
      amountMode: "send",
      destination: destAddress,
      network: "testnet",
      bitcoinNetwork: "regtest",
    });
    expect(sendQuote.quote.totalCashuSats).toBeLessThanOrEqual(sendBudget);
    expect(sendQuote.quote.keysetInputFeeSats).toBeGreaterThan(0);

    const sendResult = await sendWallet.withdrawCashuToOnchain({
      amountSats: sendBudget,
      amountMode: "send",
      destination: destAddress,
      network: "testnet",
      bitcoinNetwork: "regtest",
    });
    expect(sendResult.state).toBe("claimed");
    expect(sendResult.totalCashuSats).toBeLessThanOrEqual(sendBudget);
    expect(await sendWallet.balance("testnet")).toBeGreaterThanOrEqual(12_000 - sendBudget);

    // Also verify `amountMode: "send"` on `boltz_reverse_swap` even when mint `fee_reserve` (300 sats) + input fees
    // exceed the 1% upfront reserve estimate: engine re-quotes Boltz so `totalCashuSats <= boltzBudget`!
    await seedProofs(TEST_MINT, [[6_000, "s-boltz-6000"]]);
    mintControl.nut05Onchain = false;
    mintControl.createMeltQuoteBolt11.mockImplementation(async (invoice: string) => {
      const match = /^lnbcrt(\d+)n1/i.exec(invoice);
      const amountSats = match ? Number(match[1]) / 10 : 0;
      return {
        quote: `boltz_send_q_${amountSats}`,
        request: invoice,
        amount: Amount.from(amountSats),
        fee_reserve: Amount.from(300),
        state: "UNPAID",
        expiry: Math.floor(Date.now() / 1000) + 3600,
      };
    });
    mintControl.completeMelt.mockImplementation(async (preview: { quote: { quote: string } }) => ({
      quote: { quote: preview.quote.quote, state: "PAID" },
      change: [],
      outputData: [],
    }));
    let boltzSendSwapCounter = 0;
    const boltzSendFetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
      const url = String(input);
      if (url.endsWith("/block-height/0")) return blockZero(url);
      if (url === `${esploraUrl}/fee-estimates`) return jsonResponse({ "3": 2 });
      if (url === `${esploraUrl}/blocks/tip/height`) return textResponse("500");
      if (url === `${boltzUrl}/v2/swap/reverse` && (!init?.method || init.method === "GET")) {
        return jsonResponse({
          BTC: {
            BTC: {
              hash: "pair_send_boltz",
              limits: { minimal: 1_000, maximal: 10_000_000 },
              fees: { percentage: 0.5, minerFees: { lockup: 150, claim: 140 } },
            },
          },
        });
      }
      if (url === `${boltzUrl}/v2/swap/reverse` && init?.method === "POST") {
        boltzSendSwapCounter += 1;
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
        return jsonResponse(
          {
            id: `boltz_send_${boltzSendSwapCounter}`,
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
      if (url.startsWith(`${esploraUrl}/address/`) && url.endsWith("/utxo")) return jsonResponse([]);
      if (url.includes("/v2/swap/") && !url.endsWith("/reverse")) return jsonResponse({ status: "invoice.set" });
      throw new Error(`Unexpected fetch URL: ${url}`);
    });
    const boltzSendWallet = new CashuWallet(
      () => [TEST_MINT],
      { onChange: vi.fn(), onTestMintNeeded: vi.fn(), onQuotePaid: vi.fn(), onMeltResolved: vi.fn() },
      () => [TEST_MINT],
      { fetch: boltzSendFetch as unknown as typeof fetch, pollIntervalMs: 20, watchTimeoutMs: 40, recoveryIntervalMs: 60_000 },
    );
    const boltzBudget = 5_000;
    const boltzSendQuote = await boltzSendWallet.quoteCashuToOnchain({
      amountSats: boltzBudget,
      amountMode: "send",
      destination: destAddress,
      network: "testnet",
      bitcoinNetwork: "regtest",
      boltzUrl,
      esploraUrls: [esploraUrl],
    });
    expect(boltzSendQuote.quote.totalCashuSats).toBeLessThanOrEqual(boltzBudget);
    const boltzSendSwap = await boltzSendWallet.withdrawCashuToOnchain({
      amountSats: boltzBudget,
      amountMode: "send",
      destination: destAddress,
      network: "testnet",
      bitcoinNetwork: "regtest",
      boltzUrl,
      esploraUrls: [esploraUrl],
      waitForClaim: false,
    });
    expect(boltzSendSwap.totalCashuSats).toBeLessThanOrEqual(boltzBudget);
    expect(boltzSendSwapCounter).toBe(2);
    await boltzSendWallet.stop();

    // 11d. `onBoltzMeltSettledInBackground` updates fee accounting in `claim_pending` without wiping `sealedSecrets`,
    // and refuses to clobber `claim_pending` to `failed` when `!paid`!
    const fakeSealed = { v: 2 as const, iv: "aa", ct: "bb" };
    await transact([STORES.settings], (stores) => {
      stores[STORES.settings].put(
        {
          id: "bg_pending_swap",
          route: "boltz_reverse_swap",
          state: "claim_pending",
          network: "testnet",
          bitcoinNetwork: "regtest",
          mint: TEST_MINT,
          destinationAddress: destAddress,
          destinationSource: "explicit",
          invoiceAmountSats: 5_000,
          expectedOnchainAmountSats: 4_800,
          payoutSats: 4_700,
          totalCashuSats: 5_100,
          outlaySats: 5_100,
          feeRateSatPerVb: 2,
          meltQuoteId: "bg_q1",
          lockupTxid: "ee".repeat(32),
          lockupVout: 0,
          txid: "ff".repeat(32),
          sealedSecrets: fakeSealed,
          createdAt: 1_000,
          updatedAt: 1_000,
        } satisfies StoredOnchainSwap,
        swapStorageKey("bg_pending_swap"),
      );
    });
    await sendWallet.onchain.onBoltzMeltSettledInBackground("bg_pending_swap", true, 5_020);
    let afterPaidBg = await wrap<StoredOnchainSwap | undefined>(
      (await store(STORES.settings, "readonly")).get(swapStorageKey("bg_pending_swap")),
    );
    expect(afterPaidBg?.state).toBe("claim_pending");
    expect(afterPaidBg?.totalCashuSats).toBe(5_020);
    expect(afterPaidBg?.totalFeeSats).toBe(320);
    expect(afterPaidBg?.sealedSecrets).toEqual(fakeSealed);

    await sendWallet.onchain.onBoltzMeltSettledInBackground("bg_pending_swap", false);
    afterPaidBg = await wrap<StoredOnchainSwap | undefined>(
      (await store(STORES.settings, "readonly")).get(swapStorageKey("bg_pending_swap")),
    );
    expect(afterPaidBg?.state).toBe("claim_pending");
    expect(afterPaidBg?.sealedSecrets).toEqual(fakeSealed);

    boltzTimeoutHeight = 1_144;
    await sendWallet.stop();
  });

  it("12. handles RBF race to mined tx1, outspend claim-vs-refund verification, duplicate Boltz ID attacks, local BDK Esplora isolation, and MELT_QUOTE_STATE scoping", async () => {
    const destAddress = fakeAddress();
    const boltzUrl = "http://127.0.0.1:9001";
    const esploraUrl = "http://127.0.0.1:47002";

    // 12a & 12b: Build on Test-7 harness:
    // - First withdrawal (`dup_race_swap`) reaches `claim_pending` with `tx1`.
    // - Rogue Boltz server returns duplicate `id: "dup_race_swap"` on a second withdrawal -> refused BEFORE reserving proofs,
    //   preserving `dup_race_swap`'s `sealedSecrets` and `claim_pending` state!
    // - Tip advances to 538 (`550 - 538 = 12 <= 18`), triggering RBF bump `tx2`, while `tx1` gets mined right before `POST /tx`:
    //   `POST /tx` rejects `tx2` with `400 bad-txns-inputs-missingorspent`, `/address/{lockup}/utxo` is now empty,
    //   and swap immediately resolves to `claimed` on `tx1` (never stuck in `claiming` or marked `refunded` past height 550)!
    await seedProofs(TEST_MINT, [
      [20_000, "r3-20000-a"],
      [20_000, "r3-20000-b"],
    ]);

    let tipHeight = 500;
    let verifiedTree: ReturnType<typeof buildBoltzReverseSwapTree> extends { ok: true; tree: infer T } | { ok: false } ? T : never;
    let lockupUtxo: { rawHex: string; txid: string; vout: number; amountSats: number } | undefined;
    let tx1Info: { txid: string; txHex: string; payoutSats: number } | undefined;
    let tx1MinedBeforeBumpPost = false;
    let statusPollsForTx1 = 0;

    mintControl.createMeltQuoteBolt11.mockImplementation(async (invoice: string) => {
      const match = /^lnbcrt(\d+)n1/i.exec(invoice);
      const amountSats = match ? Number(match[1]) / 10 : 0;
      return {
        quote: `r3_q_${Math.random().toString(36).slice(2, 8)}`,
        request: invoice,
        amount: Amount.from(amountSats),
        fee_reserve: Amount.from(100),
        state: "UNPAID",
        expiry: Math.floor(Date.now() / 1000) + 3600,
      };
    });
    mintControl.completeMelt.mockImplementation(async (preview: { quote: { quote: string } }) => ({
      quote: { quote: preview.quote.quote, state: "PAID" },
      change: [],
      outputData: [],
    }));
    mintControl.checkMeltQuoteBolt11.mockResolvedValue({
      quote: "r3_q_settled",
      state: "PAID",
      change: [],
    });

    const r3Fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
      const url = String(input);
      if (url.endsWith("/block-height/0")) return blockZero(url);
      if (url === `${esploraUrl}/fee-estimates`) return jsonResponse({ "3": 2 });
      if (url === `${esploraUrl}/blocks/tip/height`) return textResponse(String(tipHeight));
      if (url === `${boltzUrl}/v2/swap/reverse` && (!init?.method || init.method === "GET")) {
        return jsonResponse({
          BTC: {
            BTC: {
              hash: "pair_r3",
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
          timeoutBlockHeight: 550,
          bitcoinNetwork: "regtest",
        });
        if (!builtTree.ok) throw new Error(builtTree.reason);
        const onchainAmount = body.invoiceAmount - Math.ceil(body.invoiceAmount * 0.005) - 150;
        if (!tx1Info) {
          verifiedTree = builtTree.tree;
          const lockup = buildLockupRawTx(builtTree.tree.scriptPubKey, onchainAmount);
          lockupUtxo = { ...lockup, amountSats: onchainAmount };
        }
        return jsonResponse(
          {
            // Intentionally returns the SAME server id `"dup_race_swap"` on the 2nd call to test collision defense!
            id: "dup_race_swap",
            invoice: fakeInvoice(body.invoiceAmount, hexToBytes(body.preimageHash)),
            onchainAmount,
            timeoutBlockHeight: 550,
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
        if (!lockupUtxo || tx1MinedBeforeBumpPost) return jsonResponse([]);
        return jsonResponse([{ txid: lockupUtxo.txid, vout: lockupUtxo.vout, value: lockupUtxo.amountSats, status: { confirmed: true, block_height: 499 } }]);
      }
      if (url === `${esploraUrl}/tx` && init?.method === "POST") {
        const txHex = String(init.body);
        if (!tx1Info) {
          const verified = verifyBoltzReverseClaimTx({
            txHex,
            verifiedTree: verifiedTree!,
            utxo: {
              txid: lockupUtxo!.txid,
              vout: lockupUtxo!.vout,
              amountSats: lockupUtxo!.amountSats,
              scriptPubKeyHex: verifiedTree!.scriptPubKeyHex,
            },
            expectedDestinationAddress: destAddress,
          });
          expect(verified.ok).toBe(true);
          if (!verified.ok) throw new Error(verified.reason);
          tx1Info = { txid: verified.txid, txHex, payoutSats: verified.payoutSats };
          return textResponse(verified.txid);
        }
        // Second POST /tx is the RBF fee-bumped `tx2`, rejected because `tx1` just confirmed in a block!
        tx1MinedBeforeBumpPost = true;
        return textResponse("sendrawtransaction RPC error: {\"code\":-25,\"message\":\"bad-txns-inputs-missingorspent\"}", 400);
      }
      if (url === `${boltzUrl}/v2/chain/BTC/transaction` && init?.method === "POST") {
        return jsonResponse({ id: "relayed" }, 201);
      }
      if (tx1Info && url === `${esploraUrl}/tx/${tx1Info.txid}/status`) {
        statusPollsForTx1 += 1;
        if (tx1MinedBeforeBumpPost) {
          return jsonResponse({ confirmed: true, block_height: 539 });
        }
        return jsonResponse({ confirmed: false });
      }
      if (url.startsWith(`${esploraUrl}/tx/`) && url.endsWith("/status")) {
        return textResponse("Transaction not found", 404);
      }
      if (tx1Info && url === `${esploraUrl}/tx/${tx1Info.txid}/hex`) {
        return textResponse(tx1Info.txHex);
      }
      if (lockupUtxo && tx1Info && url === `${esploraUrl}/tx/${lockupUtxo.txid}/outspend/${lockupUtxo.vout}`) {
        if (tx1MinedBeforeBumpPost) {
          return jsonResponse({ spent: true, txid: tx1Info.txid, status: { confirmed: true, block_height: 539 } });
        }
        return jsonResponse({ spent: false });
      }
      throw new Error(`Unexpected fetch URL: ${url}`);
    });

    const raceWallet = new CashuWallet(
      () => [TEST_MINT],
      { onChange: vi.fn(), onTestMintNeeded: vi.fn(), onQuotePaid: vi.fn(), onMeltResolved: vi.fn() },
      () => [TEST_MINT],
      {
        fetch: r3Fetch as unknown as typeof fetch,
        pollIntervalMs: 20,
        watchTimeoutMs: 5_000,
        recoveryIntervalMs: 60_000,
      },
    );

    const initialClaimPending = await raceWallet.withdrawCashuToOnchain({
      amountSats: 10_000,
      destination: destAddress,
      network: "testnet",
      bitcoinNetwork: "regtest",
      boltzUrl,
      esploraUrls: [esploraUrl],
      feeRateSatPerVb: 2,
    });
    expect(initialClaimPending.id).toBe("boltz-dup_race_swap");
    expect(initialClaimPending.state).toBe("claim_pending");
    expect(initialClaimPending.txid).toBe(tx1Info!.txid);

    const savedBeforeDup = await wrap<StoredOnchainSwap | undefined>(
      (await store(STORES.settings, "readonly")).get(swapStorageKey("boltz-dup_race_swap")),
    );
    expect(savedBeforeDup?.sealedSecrets).toBeDefined();
    const balanceBeforeDup = await raceWallet.balance("testnet");

    // 12b. Rogue Boltz server reuses `id: "dup_race_swap"` -> rejected BEFORE splitting/reserving proofs,
    // leaving original `boltz-dup_race_swap` and free balance completely intact!
    await expect(
      raceWallet.withdrawCashuToOnchain({
        amountSats: 5_000,
        destination: destAddress,
        network: "testnet",
        bitcoinNetwork: "regtest",
        boltzUrl,
        esploraUrls: [esploraUrl],
        feeRateSatPerVb: 2,
      }),
    ).rejects.toMatchObject({
      name: "CashuOnchainSwapError",
      code: "swap_failed",
    });
    const savedAfterDup = await wrap<StoredOnchainSwap | undefined>(
      (await store(STORES.settings, "readonly")).get(swapStorageKey("boltz-dup_race_swap")),
    );
    expect(savedAfterDup?.state).toBe("claim_pending");
    expect(savedAfterDup?.txid).toBe(tx1Info!.txid);
    expect(savedAfterDup?.sealedSecrets).toEqual(savedBeforeDup?.sealedSecrets);
    expect(await raceWallet.balance("testnet")).toBe(balanceBeforeDup);

    // 12a. Tip advances to 538 (`550 - 538 = 12 <= 18`): recovery attempts RBF bump `tx2`, which loses race to mined `tx1`!
    tipHeight = 538;
    const afterRbfRace = await raceWallet.recoverPendingOnchainSwaps({ network: "testnet" });
    const settledRaceView = afterRbfRace.find((s) => s.id === "boltz-dup_race_swap")!;
    expect(statusPollsForTx1).toBeGreaterThanOrEqual(2);
    expect(settledRaceView).toMatchObject({
      id: "boltz-dup_race_swap",
      state: "claimed",
      txid: tx1Info!.txid,
      payoutSats: tx1Info!.payoutSats,
    });
    const wipedAfterRace = await wrap<StoredOnchainSwap | undefined>(
      (await store(STORES.settings, "readonly")).get(swapStorageKey("boltz-dup_race_swap")),
    );
    expect(wipedAfterRace?.sealedSecrets).toBeUndefined();

    // Advance tip past timeoutBlockHeight (560 >= 550): must stay `claimed` with `tx1`, never `refunded`!
    tipHeight = 560;
    const afterTimeout = await raceWallet.recoverPendingOnchainSwaps({ network: "testnet" });
    expect(afterTimeout.find((s) => s.id === "boltz-dup_race_swap")?.state).toBe("claimed");

    // Also verify outspend `inspectSpentLockupOnEsplora` distinguishes our unseen mined claim (`claimed`)
    // from Boltz's post-timeout CLTV refund tx (`refunded`)!
    const refundOutputAddr = fakeAddress();
    const refundDest = validateCashuOnchainDestination(refundOutputAddr, "testnet", "regtest");
    if (!refundDest.ok) throw new Error(refundDest.reason);
    const refundTxObj: Tx = {
      version: 2,
      lockTime: 550,
      inputs: [
        {
          txid: hexToBytes(lockupUtxo!.txid).reverse(),
          vout: lockupUtxo!.vout,
          scriptSig: new Uint8Array(0),
          sequence: 0xfffffffe,
          witness: [new Uint8Array(64).fill(0x55), verifiedTree!.refundLeaf.script, new Uint8Array(65).fill(0xc1)],
        },
      ],
      outputs: [{ value: BigInt(lockupUtxo!.amountSats - 200), script: refundDest.destination.scriptPubKey }],
    };
    const refundHex = bytesToHex(encodeTx(refundTxObj, true));
    const refundTxid = bytesToHex(txHash(refundTxObj).slice().reverse());

    let outspendMode: "our_claim" | "boltz_refund" = "our_claim";
    const outspendFetch = vi.fn(async (input: RequestInfo | URL): Promise<Response> => {
      const url = String(input);
      if (url.endsWith("/block-height/0")) return blockZero(url);
      if (url === `${esploraUrl}/blocks/tip/height`) return textResponse("555");
      if (url.startsWith(`${esploraUrl}/address/`) && url.endsWith("/utxo")) return jsonResponse([]);
      if (url === `${esploraUrl}/tx/${lockupUtxo!.txid}/outspend/${lockupUtxo!.vout}`) {
        return jsonResponse({
          spent: true,
          txid: outspendMode === "our_claim" ? tx1Info!.txid : refundTxid,
          status: { confirmed: true, block_height: 551 },
        });
      }
      if (url === `${esploraUrl}/tx/${tx1Info!.txid}/hex`) return textResponse(tx1Info!.txHex);
      if (url === `${esploraUrl}/tx/${refundTxid}/hex`) return textResponse(refundHex);
      if (url.startsWith(`${esploraUrl}/tx/`) && url.endsWith("/status")) {
        return textResponse("Not found", 404);
      }
      throw new Error(`Unexpected fetch URL: ${url}`);
    });

    const makeUnconfirmedSwapRecord = (id: string): StoredOnchainSwap => ({
      id,
      boltzSwapId: id.replace(/^boltz-/, ""),
      route: "boltz_reverse_swap",
      state: "claiming",
      network: "testnet",
      bitcoinNetwork: "regtest",
      mint: TEST_MINT,
      esploraUrls: [esploraUrl],
      destinationAddress: destAddress,
      destinationSource: "explicit",
      invoiceAmountSats: 10_300,
      expectedOnchainAmountSats: lockupUtxo!.amountSats,
      totalCashuSats: 10_300,
      outlaySats: 10_300,
      feeRateSatPerVb: 2,
      meltQuoteId: `q_${id}`,
      preimageHashHex: bytesToHex(verifiedTree!.preimageHash),
      claimPublicKeyHex: savedBeforeDup!.claimPublicKeyHex,
      refundPublicKeyHex: BOLTZ_REFUND_PK_HEX,
      swapTree: savedBeforeDup!.swapTree,
      lockupAddress: verifiedTree!.lockupAddress,
      lockupScriptPubKeyHex: verifiedTree!.scriptPubKeyHex,
      timeoutBlockHeight: 550,
      lockupTxid: lockupUtxo!.txid,
      lockupVout: lockupUtxo!.vout,
      lockupAmountSats: lockupUtxo!.amountSats,
      txid: "99".repeat(32),
      claimTxids: ["99".repeat(32)],
      sealedSecrets: { v: 2, iv: "aa", ct: "bb" },
      createdAt: 1_000,
      updatedAt: 1_000,
    });

    await transact([STORES.settings], (stores) => {
      stores[STORES.settings].put(makeUnconfirmedSwapRecord("boltz-outspend_claim"), swapStorageKey("boltz-outspend_claim"));
    });
    const outspendWallet = new CashuWallet(
      () => [TEST_MINT],
      { onChange: vi.fn(), onTestMintNeeded: vi.fn(), onQuotePaid: vi.fn(), onMeltResolved: vi.fn() },
      () => [TEST_MINT],
      { fetch: outspendFetch as unknown as typeof fetch, recoveryIntervalMs: 60_000 },
    );
    const recoveredOurClaim = await outspendWallet.recoverPendingOnchainSwaps({ network: "testnet" });
    expect(recoveredOurClaim.find((s) => s.id === "boltz-outspend_claim")).toMatchObject({
      state: "claimed",
      txid: tx1Info!.txid,
      payoutSats: tx1Info!.payoutSats,
    });

    outspendMode = "boltz_refund";
    await transact([STORES.settings], (stores) => {
      stores[STORES.settings].put(makeUnconfirmedSwapRecord("boltz-outspend_refund"), swapStorageKey("boltz-outspend_refund"));
    });
    const recoveredBoltzRefund = await outspendWallet.recoverPendingOnchainSwaps({ network: "testnet" });
    expect(recoveredBoltzRefund.find((s) => s.id === "boltz-outspend_refund")).toMatchObject({
      state: "refunded",
    });

    await raceWallet.stop();
    await outspendWallet.stop();

    // 12c. Local BDK Esplora (`http://127.0.0.1:3002` Umbrel on Mainnet) and Signet BDK wallet on Testnet:
    // - Mainnet BDK configured with local HTTP Esplora succeeds for BOTH explicit `bc1...` and `"bdk"` by dropping
    //   the non-public BDK URL and using public Esplora defaults, while explicit caller `esploraUrls` still throws!
    // - Testnet BDK configured on `"signet"` does NOT pollute explicit `tb1...` Boltz quotes (infers `"mutinynet"`).
    mintControl.nut05Onchain = true;
    const mainnetAddr = "bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t4";
    const mutinynetTb1 = "tb1qw508d6qejxtdg4y5r3zarvary0c5xw7kxpjzsx";
    await seedProofs(MAINNET_MINT, [[30_000, "umbrel-30000"]]);

    const umbrelFetch = vi.fn(async (input: RequestInfo | URL): Promise<Response> => {
      const url = String(input);
      if (url.endsWith("/block-height/0")) return blockZero(url);
      if (url === "https://blockstream.info/api/fee-estimates") return jsonResponse({ "3": 4 });
      if (url === "https://mutinynet.com/api/fee-estimates") return jsonResponse({ "3": 2 });
      if (url === `${MAINNET_MINT}/v1/melt/quote/onchain`) {
        return jsonResponse({
          quote: "umbrel_q1",
          amount: 10_000,
          unit: "sat",
          state: "UNPAID",
          expiry: Math.floor(Date.now() / 1000) + 1800,
          address: mainnetAddr,
          fee_reserve: 300,
        });
      }
      if (url === `${boltzUrl}/v2/swap/reverse`) {
        return jsonResponse({
          BTC: {
            BTC: {
              hash: "pair_mutiny_explicit",
              limits: { minimal: 1_000, maximal: 10_000_000 },
              fees: { percentage: 0.5, minerFees: { lockup: 150, claim: 140 } },
            },
          },
        });
      }
      throw new Error(`Unexpected fetch URL: ${url}`);
    });

    const umbrelWallet = new CashuWallet(
      (net) => (net === "mainnet" ? [MAINNET_MINT] : [TEST_MINT]),
      { onChange: vi.fn(), onTestMintNeeded: vi.fn(), onQuotePaid: vi.fn(), onMeltResolved: vi.fn() },
      () => [TEST_MINT, MAINNET_MINT],
      {
        fetch: umbrelFetch as unknown as typeof fetch,
        resolveBdkDestination: async (net) => ({
          address: net === "mainnet" ? mainnetAddr : mutinynetTb1,
          bitcoinNetwork: net === "mainnet" ? "bitcoin" : "signet",
          esploraUrls: ["http://127.0.0.1:3002"],
        }),
        configuredChainContext: (net) => ({
          bitcoinNetwork: net === "mainnet" ? "bitcoin" : "signet",
          esploraUrls: ["http://127.0.0.1:3002"],
        }),
      },
    );

    const explicitMainnetQuote = await umbrelWallet.quoteCashuToOnchain({
      amountSats: 10_000,
      destination: mainnetAddr,
      network: "mainnet",
    });
    expect(explicitMainnetQuote.route).toBe("nut05_onchain");
    expect(explicitMainnetQuote.feeRateSatPerVb).toBe(4);

    const bdkMainnetQuote = await umbrelWallet.quoteCashuToOnchain({
      amountSats: 10_000,
      destination: "bdk",
      network: "mainnet",
    });
    expect(bdkMainnetQuote.destinationSource).toBe("bdk");
    expect(bdkMainnetQuote.feeRateSatPerVb).toBe(4);

    // Caller-supplied non-public Esplora on Mainnet is still strictly rejected!
    await expect(
      umbrelWallet.quoteCashuToOnchain({
        amountSats: 10_000,
        destination: mainnetAddr,
        network: "mainnet",
        esploraUrls: ["http://127.0.0.1:3002"],
      }),
    ).rejects.toMatchObject({ code: "network_mismatch" });

    // On Testnet with Signet BDK configured, an explicit `tb1...` Boltz quote infers `"mutinynet"` instead of failing on Signet!
    mintControl.nut05Onchain = false;
    const explicitTestnetQuote = await umbrelWallet.quoteCashuToOnchain({
      amountSats: 5_000,
      destination: mutinynetTb1,
      network: "testnet",
      boltzUrl,
    });
    expect(explicitTestnetQuote.bitcoinNetwork).toBe("mutinynet");
    expect(explicitTestnetQuote.route).toBe("boltz_reverse_swap");

    // 12d. `boundMintRequests` (`MELT_QUOTE_STATE`): `POST /v1/melt/quote/bolt11` keeps cashu-ts defaults (no 30 s cap),
    // while state reads `GET /v1/melt/quote/bolt11/<id>` and `GET /v1/melt/quote/onchain/<id>` get `requestTimeout: 30_000`!
    mintControl.mintRequest.mockClear();
    const loadedMintWallet = await (
      umbrelWallet as unknown as {
        wallet: (m: string) => Promise<{ mint: { _request: (o: Record<string, unknown>) => Promise<unknown> } }>;
      }
    ).wallet(TEST_MINT);
    await loadedMintWallet.mint._request({ endpoint: `${TEST_MINT}/v1/melt/quote/bolt11`, method: "POST" });
    await loadedMintWallet.mint._request({ endpoint: `${TEST_MINT}/v1/melt/quote/bolt11/q_check_1`, method: "GET" });
    await loadedMintWallet.mint._request({ endpoint: `${TEST_MINT}/v1/melt/quote/onchain/q_check_2`, method: "GET" });
    expect(mintControl.mintRequest).toHaveBeenCalledTimes(3);
    expect((mintControl.mintRequest.mock.calls[0]![0] as { requestTimeout?: number }).requestTimeout).toBeUndefined();
    expect((mintControl.mintRequest.mock.calls[1]![0] as { requestTimeout?: number }).requestTimeout).toBe(30_000);
    expect((mintControl.mintRequest.mock.calls[2]![0] as { requestTimeout?: number }).requestTimeout).toBe(30_000);

    await umbrelWallet.stop();
  });

  it("13. keeps sending a claim whose preimage is already out after the timeout block, while the lockup is unspent", async () => {
    await seedProofs(TEST_MINT, [[25_000, "late-25000"]]);
    const destAddress = fakeAddress();
    const boltzUrl = "http://127.0.0.1:9001";
    const esploraUrl = "http://127.0.0.1:47002";

    let tipHeight = 500;
    let verifiedTreeFromServer: ReturnType<typeof buildBoltzReverseSwapTree> extends { ok: true; tree: infer T } | { ok: false } ? T : never;
    let lockupUtxo: { txid: string; vout: number; amountSats: number } | undefined;
    const broadcastedTxs: { txid: string; payoutSats: number }[] = [];
    let statusMode: "unconfirmed" | "evicted" = "unconfirmed";

    mintControl.createMeltQuoteBolt11.mockImplementation(async (invoice: string) => {
      const match = /^lnbcrt(\d+)n1/i.exec(invoice);
      return {
        quote: "late_melt_q1",
        request: invoice,
        amount: Amount.from(match ? Number(match[1]) / 10 : 0),
        fee_reserve: Amount.from(100),
        state: "UNPAID",
        expiry: Math.floor(Date.now() / 1000) + 3600,
      };
    });
    mintControl.completeMelt.mockImplementation(async () => ({
      quote: { quote: "late_melt_q1", state: "PAID" },
      change: [],
      outputData: [],
    }));
    mintControl.checkMeltQuoteBolt11.mockResolvedValue({ quote: "late_melt_q1", state: "PAID", change: [] });

    const mockFetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
      const url = String(input);
      if (url.endsWith("/block-height/0")) return blockZero(url);
      if (url === `${esploraUrl}/fee-estimates`) return jsonResponse({ "3": 2 });
      if (url === `${esploraUrl}/blocks/tip/height`) return textResponse(String(tipHeight));
      if (url === `${boltzUrl}/v2/swap/reverse` && (!init?.method || init.method === "GET")) {
        return jsonResponse({
          BTC: {
            BTC: {
              hash: "pair_late",
              limits: { minimal: 1_000, maximal: 10_000_000 },
              fees: { percentage: 0.5, minerFees: { lockup: 150, claim: 140 } },
            },
          },
        });
      }
      if (url === `${boltzUrl}/v2/swap/reverse` && init?.method === "POST") {
        const body = JSON.parse(String(init.body)) as { invoiceAmount: number; preimageHash: string; claimPublicKey: string };
        const builtTree = buildBoltzReverseSwapTree({
          preimageHash: body.preimageHash,
          claimPublicKey: body.claimPublicKey,
          refundPublicKey: BOLTZ_REFUND_PK_HEX,
          timeoutBlockHeight: 550,
          bitcoinNetwork: "regtest",
        });
        if (!builtTree.ok) throw new Error(builtTree.reason);
        verifiedTreeFromServer = builtTree.tree;
        const onchainAmount = body.invoiceAmount - Math.ceil(body.invoiceAmount * 0.005) - 150;
        const lockup = buildLockupRawTx(builtTree.tree.scriptPubKey, onchainAmount);
        lockupUtxo = { txid: lockup.txid, vout: lockup.vout, amountSats: onchainAmount };
        return jsonResponse(
          {
            id: "boltz_late_swap",
            invoice: fakeInvoice(body.invoiceAmount, hexToBytes(body.preimageHash)),
            onchainAmount,
            timeoutBlockHeight: 550,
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
        return jsonResponse(
          lockupUtxo
            ? [{ txid: lockupUtxo.txid, vout: lockupUtxo.vout, value: lockupUtxo.amountSats, status: { confirmed: true, block_height: 499 } }]
            : [],
        );
      }
      if (lockupUtxo && url === `${esploraUrl}/tx/${lockupUtxo.txid}/outspend/${lockupUtxo.vout}`) {
        return jsonResponse({ spent: false });
      }
      if (url === `${esploraUrl}/tx` && init?.method === "POST") {
        const verified = verifyBoltzReverseClaimTx({
          txHex: String(init.body),
          verifiedTree: verifiedTreeFromServer!,
          utxo: { ...lockupUtxo!, scriptPubKeyHex: verifiedTreeFromServer!.scriptPubKeyHex },
          expectedDestinationAddress: destAddress,
        });
        if (!verified.ok) return textResponse("invalid", 400);
        broadcastedTxs.push({ txid: verified.txid, payoutSats: verified.payoutSats });
        return textResponse(verified.txid);
      }
      if (url === `${boltzUrl}/v2/chain/BTC/transaction` && init?.method === "POST") {
        return jsonResponse({ id: "relayed" }, 201);
      }
      if (url.startsWith(`${esploraUrl}/tx/`) && url.endsWith("/status")) {
        if (statusMode === "evicted") return textResponse("Transaction not found", 404);
        return jsonResponse({ confirmed: false });
      }
      throw new Error(`Unexpected fetch URL: ${url}`);
    });

    const wallet = new CashuWallet(
      () => [TEST_MINT],
      { onChange: vi.fn(), onTestMintNeeded: vi.fn(), onQuotePaid: vi.fn(), onMeltResolved: vi.fn() },
      () => [TEST_MINT],
      { fetch: mockFetch as unknown as typeof fetch, pollIntervalMs: 20, watchTimeoutMs: 5_000, recoveryIntervalMs: 60_000 },
    );

    const firstView = await wallet.withdrawCashuToOnchain({
      amountSats: 10_000,
      destination: destAddress,
      network: "testnet",
      bitcoinNetwork: "regtest",
      boltzUrl,
      esploraUrls: [esploraUrl],
      feeRateSatPerVb: 2,
    });
    expect(firstView.state).toBe("claim_pending");
    expect(broadcastedTxs).toHaveLength(1);

    // The claim (and with it the preimage, so the melt is paid) left the mempool while the app was closed, and the app
    // opens again past the timeout block with the lockup still unspent: the claim is the only way to the coins, so it
    // goes out again, with a higher fee, before Boltz's refund can take them.
    statusMode = "evicted";
    tipHeight = 555;
    const afterTimeout = await wallet.recoverPendingOnchainSwaps({ network: "testnet" });
    const view = afterTimeout.find((s) => s.id === "boltz-boltz_late_swap");
    expect(broadcastedTxs).toHaveLength(2);
    expect(broadcastedTxs[1]!.payoutSats).toBeLessThan(broadcastedTxs[0]!.payoutSats);
    expect(view?.state).toBe("claim_pending");
    expect(view?.txid).toBe(broadcastedTxs[1]!.txid);

    // Still in the mempool past the timeout block: bumped again, as Boltz's refund now competes with it.
    statusMode = "unconfirmed";
    tipHeight = 556;
    const afterBump = await wallet.recoverPendingOnchainSwaps({ network: "testnet" });
    expect(broadcastedTxs).toHaveLength(3);
    expect(broadcastedTxs[2]!.payoutSats).toBeLessThan(broadcastedTxs[1]!.payoutSats);
    expect(afterBump.find((s) => s.id === "boltz-boltz_late_swap")?.txid).toBe(broadcastedTxs[2]!.txid);

    // A claim only signed (`claiming`: its first broadcast was refused) and a melt not settled: the preimage never went
    // out, so past the timeout block it stays in.
    const stored = await wrap<StoredOnchainSwap | undefined>(
      (await store(STORES.settings, "readonly")).get(swapStorageKey("boltz-boltz_late_swap")),
    );
    expect(stored?.txid).toBeTruthy();
    await transact([STORES.settings], (stores) => {
      stores[STORES.settings].put(
        { ...stored!, state: "claiming", cashuSettledSpentSats: undefined },
        swapStorageKey("boltz-boltz_late_swap"),
      );
    });
    statusMode = "evicted";
    await wallet.recoverPendingOnchainSwaps({ network: "testnet" });
    expect(broadcastedTxs).toHaveLength(3);

    // The same `claiming` row once the melt settled paid (the broadcast's answer was lost, but Boltz got the preimage):
    // the claim goes out.
    await transact([STORES.settings], (stores) => {
      stores[STORES.settings].put(
        { ...stored!, state: "claiming", cashuSettledSpentSats: 10_300 },
        swapStorageKey("boltz-boltz_late_swap"),
      );
    });
    await wallet.recoverPendingOnchainSwaps({ network: "testnet" });
    expect(broadcastedTxs).toHaveLength(4);
    await wallet.stop();
  });

  it("14. refuses a mint without NUT-05 onchain on every public network when no swap service is given, asking no Boltz", async () => {
    mintControl.nut05Onchain = false;
    await seedProofs(TEST_MINT, [[20_000, "t-20000"]]);
    await seedProofs(MAINNET_MINT, [[20_000, "m-20000"]]);
    const asked: string[] = [];
    const mockFetch = vi.fn(async (input: RequestInfo | URL): Promise<Response> => {
      const url = String(input);
      asked.push(url);
      if (url.endsWith("/block-height/0")) return blockZero(url);
      if (url.endsWith("/fee-estimates")) return jsonResponse({ "3": 2 });
      throw new Error(`Unexpected fetch URL: ${url}`);
    });
    const wallet = new CashuWallet(
      (net) => (net === "mainnet" ? [MAINNET_MINT] : [TEST_MINT]),
      { onChange: vi.fn(), onTestMintNeeded: vi.fn(), onQuotePaid: vi.fn(), onMeltResolved: vi.fn() },
      () => [TEST_MINT, MAINNET_MINT],
      { fetch: mockFetch as unknown as typeof fetch },
    );
    const refusal = {
      name: "CashuOnchainSwapError",
      code: "unsupported_onchain_melt",
      message: expect.stringMatching(/can't pay out to Bitcoin Layer 1 directly/),
    };
    const cases = [
      { network: "mainnet", destination: "bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t4" },
      { network: "testnet", destination: "tb1qw508d6qejxtdg4y5r3zarvary0c5xw7kxpjzsx" },
      { network: "testnet", destination: "tb1qw508d6qejxtdg4y5r3zarvary0c5xw7kxpjzsx", bitcoinNetwork: "mutinynet" },
      { network: "testnet", destination: "tb1qw508d6qejxtdg4y5r3zarvary0c5xw7kxpjzsx", bitcoinNetwork: "testnet" },
      { network: "testnet", destination: "tb1qw508d6qejxtdg4y5r3zarvary0c5xw7kxpjzsx", bitcoinNetwork: "signet" },
    ] as const;
    for (const c of cases) {
      await expect(wallet.quoteCashuToOnchain({ amountSats: 5_000, ...c })).rejects.toMatchObject(refusal);
      await expect(
        wallet.withdrawCashuToOnchain({ amountSats: 5_000, ...c, confirmedReal: c.network === "mainnet" }),
      ).rejects.toMatchObject(refusal);
    }
    expect(asked.length).toBeGreaterThan(0);
    expect(asked.filter((url) => /boltz/i.test(url))).toEqual([]);
    expect(await allRows<StoredProof>(STORES.proofs)).toEqual(
      expect.not.arrayContaining([expect.objectContaining({ reserved: true })]),
    );
    await wallet.stop();
  });
  it("15. with several mints, says no one mint that pays out on-chain holds enough, over a later mint that can't pay out on-chain", async () => {
    const mintA = "https://mint-a.example";
    const mintB = "https://mint-b.example";
    const mintC = "https://mint-c.example";
    mintControl.nut05OnchainMints = new Set([mintA, mintC]);
    await seedProofs(mintA, [[40_000, "ma-40000"]]);
    await seedProofs(mintB, [[90_000, "mb-90000"]]);
    const destination = "bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t4";
    const mockFetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
      const url = String(input);
      if (url.endsWith("/block-height/0")) return blockZero(url);
      if (url.endsWith("/fee-estimates")) return jsonResponse({ "3": 2 });
      if (url === `${mintA}/v1/melt/quote/onchain` || url === `${mintC}/v1/melt/quote/onchain`) {
        const asked = JSON.parse(String(init?.body)) as { amount: number };
        return jsonResponse({
          quote: `q_${asked.amount}`,
          amount: asked.amount,
          unit: "sat",
          state: "UNPAID",
          expiry: Math.floor(Date.now() / 1000) + 1800,
          address: destination,
          fee_reserve: 500,
        });
      }
      throw new Error(`Unexpected fetch URL: ${url}`);
    });
    let mints = [mintA, mintB];
    const wallet = new CashuWallet(
      () => mints,
      { onChange: vi.fn(), onTestMintNeeded: vi.fn(), onQuotePaid: vi.fn(), onMeltResolved: vi.fn() },
      () => [mintA, mintB, mintC],
      { fetch: mockFetch as unknown as typeof fetch },
    );

    expect((await wallet.quoteCashuToOnchain({ amountSats: 30_000, destination, network: "mainnet" })).mint).toBe(mintA);

    const short = { name: "CashuOnchainSwapError", code: "insufficient_funds", message: expect.stringMatching(/have 40000 sats/) };
    await expect(wallet.quoteCashuToOnchain({ amountSats: 50_000, destination, network: "mainnet" })).rejects.toMatchObject(short);
    await expect(
      wallet.withdrawCashuToOnchain({ amountSats: 50_000, destination, network: "mainnet", confirmedReal: true }),
    ).rejects.toMatchObject(short);

    // Two mints that pay out on-chain, both short: one error naming the fullest.
    await seedProofs(mintC, [[45_000, "mc-45000"]]);
    mints = [mintA, mintC, mintB];
    const fullest = {
      name: "CashuOnchainSwapError",
      code: "insufficient_funds",
      message: expect.stringMatching(/No one Cashu mint that pays out on-chain holds enough .*the fullest has 45000 sats/),
    };
    await expect(wallet.quoteCashuToOnchain({ amountSats: 50_000, destination, network: "mainnet" })).rejects.toMatchObject(fullest);
    await expect(
      wallet.withdrawCashuToOnchain({ amountSats: 50_000, destination, network: "mainnet", confirmedReal: true }),
    ).rejects.toMatchObject(fullest);
    expect(await allRows<StoredProof>(STORES.proofs)).toEqual(
      expect.not.arrayContaining([expect.objectContaining({ reserved: true })]),
    );
    await wallet.stop();
  });

  it("16. an amount outside a mint's on-chain limits says so when no swap service is given, not that the mint can't pay out on-chain", async () => {
    mintControl.nut05Onchain = true;
    await seedProofs(MAINNET_MINT, [[700_000, "m-700000"]]);
    const asked: string[] = [];
    const mockFetch = vi.fn(async (input: RequestInfo | URL): Promise<Response> => {
      const url = String(input);
      asked.push(url);
      if (url.endsWith("/block-height/0")) return blockZero(url);
      if (url.endsWith("/fee-estimates")) return jsonResponse({ "3": 2 });
      throw new Error(`Unexpected fetch URL: ${url}`);
    });
    const wallet = new CashuWallet(
      () => [MAINNET_MINT],
      { onChange: vi.fn(), onTestMintNeeded: vi.fn(), onQuotePaid: vi.fn(), onMeltResolved: vi.fn() },
      () => [MAINNET_MINT],
      { fetch: mockFetch as unknown as typeof fetch },
    );
    const destination = "bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t4";
    const below = { code: "amount_below_minimum", message: expect.stringMatching(/minimum \(1000 sats\)/) };
    const above = { code: "amount_above_maximum", message: expect.stringMatching(/maximum \(500000 sats\)/) };
    const cases = [
      { amountSats: 800, amountMode: "receive", refusal: below },
      { amountSats: 800, amountMode: "send", refusal: below },
      { amountSats: 600_000, amountMode: "receive", refusal: above },
    ] as const;
    for (const { refusal, ...c } of cases) {
      await expect(wallet.quoteCashuToOnchain({ ...c, destination, network: "mainnet" })).rejects.toMatchObject(refusal);
      await expect(
        wallet.withdrawCashuToOnchain({ ...c, destination, network: "mainnet", confirmedReal: true }),
      ).rejects.toMatchObject(refusal);
    }
    expect(asked.filter((url) => /boltz/i.test(url))).toEqual([]);
    expect(await allRows<StoredProof>(STORES.proofs)).toEqual(
      expect.not.arrayContaining([expect.objectContaining({ reserved: true })]),
    );
    await wallet.stop();
  });

  it("17. with several mints, asks no on-chain quote of a mint holding less than the amount", async () => {
    const mintA = "https://mint-a.example";
    const mintB = "https://mint-b.example";
    mintControl.nut05Onchain = true;
    await seedProofs(mintA, [[2_000, "ma-2000"]]);
    await seedProofs(mintB, [[90_000, "mb-90000"]]);
    const destination = "bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t4";
    const quoted: string[] = [];
    const mockFetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
      const url = String(input);
      if (url.endsWith("/block-height/0")) return blockZero(url);
      if (url.endsWith("/fee-estimates")) return jsonResponse({ "3": 2 });
      if (url === `${mintA}/v1/melt/quote/onchain` || url === `${mintB}/v1/melt/quote/onchain`) {
        quoted.push(new URL(url).host);
        const asked = JSON.parse(String(init?.body)) as { amount: number };
        return jsonResponse({
          quote: `q_${quoted.length}`,
          amount: asked.amount,
          unit: "sat",
          state: "UNPAID",
          expiry: Math.floor(Date.now() / 1000) + 1800,
          address: destination,
          fee_reserve: 500,
        });
      }
      throw new Error(`Unexpected fetch URL: ${url}`);
    });
    const wallet = new CashuWallet(
      () => [mintA, mintB],
      { onChange: vi.fn(), onTestMintNeeded: vi.fn(), onQuotePaid: vi.fn(), onMeltResolved: vi.fn() },
      () => [mintA, mintB],
      { fetch: mockFetch as unknown as typeof fetch },
    );

    expect((await wallet.quoteCashuToOnchain({ amountSats: 50_000, destination, network: "mainnet" })).mint).toBe(mintB);
    expect(quoted).toEqual(["mint-b.example"]);

    // A send budget can be quoted below itself (a mint's maximum), so a mint holding less is still asked.
    quoted.length = 0;
    const sent = await wallet.quoteCashuToOnchain({ amountSats: 50_000, amountMode: "send", destination, network: "mainnet" });
    expect(sent.mint).toBe(mintB);
    expect(quoted).toContain("mint-a.example");

    // Short everywhere: still one error naming the fullest, and still no quote asked of either mint.
    quoted.length = 0;
    const fullest = { code: "insufficient_funds", message: expect.stringMatching(/the fullest has 90000 sats/) };
    await expect(wallet.quoteCashuToOnchain({ amountSats: 95_000, destination, network: "mainnet" })).rejects.toMatchObject(
      fullest,
    );
    await expect(
      wallet.withdrawCashuToOnchain({ amountSats: 95_000, destination, network: "mainnet", confirmedReal: true }),
    ).rejects.toMatchObject(fullest);
    expect(quoted).toEqual([]);
    await wallet.stop();

    // One mint: its quote still comes back past its balance, as before, for the sheet to say what is missing.
    const oneMint = new CashuWallet(
      () => [mintA],
      { onChange: vi.fn(), onTestMintNeeded: vi.fn(), onQuotePaid: vi.fn(), onMeltResolved: vi.fn() },
      () => [mintA],
      { fetch: mockFetch as unknown as typeof fetch },
    );
    expect((await oneMint.quoteCashuToOnchain({ amountSats: 50_000, destination, network: "mainnet" })).mint).toBe(mintA);
    await oneMint.stop();
  });

  it("18. Confirm spends no more, and pays out no less, than the quote that was reviewed, though the mint or Boltz quotes higher at confirm", async () => {
    mintControl.nut05Onchain = true;
    await seedProofs(TEST_MINT, [
      [10_000, "r-10000"],
      [2_000, "r-2000"],
      [500, "r-500"],
    ]);
    const destination = fakeAddress();
    const boltzUrl = "http://127.0.0.1:9001";
    const esploraUrl = "http://127.0.0.1:47002";
    let feeReserve = 10;
    let pairHash = "pair_reviewed";
    let melts = 0;
    const mockFetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
      const url = String(input);
      if (url.endsWith("/block-height/0")) return blockZero(url);
      if (url.endsWith("/fee-estimates")) return jsonResponse({ "3": 2 });
      if (url === `${esploraUrl}/blocks/tip/height`) return textResponse("500");
      if (url === `${TEST_MINT}/v1/melt/quote/onchain`) {
        const { amount } = JSON.parse(String(init?.body)) as { amount: number };
        return jsonResponse({
          quote: `nut05_q_${amount}_${feeReserve}`,
          amount,
          unit: "sat",
          state: "UNPAID",
          expiry: Math.floor(Date.now() / 1000) + 1800,
          address: destination,
          fee_options: [{ fee_index: 0, fee_reserve: feeReserve, estimated_blocks: 3 }],
        });
      }
      if (url === `${TEST_MINT}/v1/melt/onchain`) {
        melts += 1;
        const { quote } = JSON.parse(String(init?.body)) as { quote: string };
        return jsonResponse({
          quote,
          amount: 10_000,
          unit: "sat",
          state: "PAID",
          expiry: Math.floor(Date.now() / 1000) + 1800,
          address: destination,
          fee_options: [{ fee_index: 0, fee_reserve: feeReserve, estimated_blocks: 3 }],
          selected_fee_index: 0,
          outpoint: `${"bb".repeat(32)}:0`,
          change: [],
        });
      }
      if (url === `${boltzUrl}/v2/swap/reverse` && (!init?.method || init.method === "GET")) {
        return jsonResponse({
          BTC: {
            BTC: {
              hash: pairHash,
              limits: { minimal: 1_000, maximal: 10_000_000 },
              fees: { percentage: pairHash === "pair_reviewed" ? 0.5 : 5, minerFees: { lockup: 150, claim: 140 } },
            },
          },
        });
      }
      throw new Error(`Unexpected fetch URL: ${url}`);
    });
    const wallet = new CashuWallet(
      () => [TEST_MINT],
      { onChange: vi.fn(), onTestMintNeeded: vi.fn(), onQuotePaid: vi.fn(), onMeltResolved: vi.fn() },
      () => [TEST_MINT],
      { fetch: mockFetch as unknown as typeof fetch },
    );
    const noneReserved = async () =>
      expect(await allRows<StoredProof>(STORES.proofs)).toEqual(
        expect.not.arrayContaining([expect.objectContaining({ reserved: true })]),
      );
    // What the Confirm button sends: the reviewed quote's route, mint and fee rate, and what it showed.
    const confirmOf = (view: Awaited<ReturnType<typeof wallet.quoteCashuToOnchain>>, amountMode: "receive" | "send") => ({
      amountSats: amountMode === "send" ? view.quote.totalCashuSats : view.quote.netReceiveOnchainSats,
      amountMode,
      destination: view.destinationAddress,
      network: "testnet" as const,
      bitcoinNetwork: view.bitcoinNetwork,
      mint: view.mint,
      route: view.route,
      feeRateSatPerVb: view.feeRateSatPerVb,
      ...(view.route === "nut05_onchain"
        ? { maxTotalCashuSats: view.quote.totalCashuSats, minPayoutSats: view.quote.netReceiveOnchainSats }
        : {}),
      ...(view.boltzPairHash ? { boltzPairHash: view.boltzPairHash, boltzUrl, esploraUrls: [esploraUrl] } : {}),
    });
    const quote = (amountSats: number, amountMode: "receive" | "send", route?: "boltz_reverse_swap") =>
      wallet.quoteCashuToOnchain({
        amountSats,
        amountMode,
        destination,
        network: "testnet",
        bitcoinNetwork: "regtest",
        ...(route ? { route, boltzUrl, esploraUrls: [esploraUrl] } : {}),
      });
    const higher = { name: "CashuOnchainSwapError", code: "fee_above_cap" };

    // Receive: the mint's fee reserve is 10 at review and 2,400 at confirm.
    const received = await quote(10_000, "receive");
    expect(received.quote).toMatchObject({ netReceiveOnchainSats: 10_000, totalCashuSats: 10_010 });
    feeReserve = 2_400;
    await expect(wallet.withdrawCashuToOnchain(confirmOf(received, "receive"))).rejects.toMatchObject({
      ...higher,
      message: expect.stringMatching(/12400 sats\) is more than the reviewed quote \(10010 sats\)/),
    });

    // Send: the total is held to the budget, so a higher reserve at confirm would pay out less.
    feeReserve = 10;
    const sent = await quote(10_000, "send");
    expect(sent.quote.netReceiveOnchainSats).toBe(9_990);
    feeReserve = 2_400;
    await expect(wallet.withdrawCashuToOnchain(confirmOf(sent, "send"))).rejects.toMatchObject({
      ...higher,
      message: expect.stringMatching(/payout \(7600 sats\) is less than the reviewed quote \(9990 sats\)/),
    });

    // Boltz: its pair (and fees) changed between review and confirm.
    mintControl.nut05Onchain = false;
    const boltz = await quote(5_000, "receive", "boltz_reverse_swap");
    expect(boltz.boltzPairHash).toBe("pair_reviewed");
    pairHash = "pair_dearer";
    await expect(wallet.withdrawCashuToOnchain(confirmOf(boltz, "receive"))).rejects.toMatchObject(higher);
    expect(mockFetch.mock.calls.filter(([url, init]) => String(url).startsWith(boltzUrl) && init?.method === "POST")).toEqual([]);
    expect(mintControl.createMeltQuoteBolt11).not.toHaveBeenCalled();
    expect(melts).toBe(0);
    await noneReserved();

    // The same quote at confirm as at review still goes through.
    mintControl.nut05Onchain = true;
    feeReserve = 10;
    await expect(wallet.withdrawCashuToOnchain(confirmOf(received, "receive"))).resolves.toMatchObject({
      route: "nut05_onchain",
      totalCashuSats: 10_010,
    });
    expect(melts).toBe(1);
    await wallet.stop();
  });

  it("19. a claim reads its tip, broadcast and mempool status from every Esplora of the withdrawal, not from the first that answers", async () => {
    await seedProofs(TEST_MINT, [[25_000, "two-25000"]]);
    const destAddress = fakeAddress();
    const boltzUrl = "http://127.0.0.1:9001";
    // Both on the withdrawal's chain; the first one answers a tip of its choosing and keeps what it is sent to itself.
    const first = "http://127.0.0.1:47002";
    const second = "http://127.0.0.1:47003";

    const tip = { [first]: 500, [second]: 500 };
    const status: Record<string, "unconfirmed" | "evicted"> = { [first]: "unconfirmed", [second]: "unconfirmed" };
    const received: Record<string, { txid: string; payoutSats: number; lockTime: number }[]> = { [first]: [], [second]: [] };
    let verifiedTreeFromServer: ReturnType<typeof buildBoltzReverseSwapTree> extends { ok: true; tree: infer T } | { ok: false } ? T : never;
    let lockupUtxo: { txid: string; vout: number; amountSats: number } | undefined;

    mintControl.createMeltQuoteBolt11.mockImplementation(async (invoice: string) => {
      const match = /^lnbcrt(\d+)n1/i.exec(invoice);
      return {
        quote: "two_melt_q1",
        request: invoice,
        amount: Amount.from(match ? Number(match[1]) / 10 : 0),
        fee_reserve: Amount.from(100),
        state: "UNPAID",
        expiry: Math.floor(Date.now() / 1000) + 3600,
      };
    });
    mintControl.completeMelt.mockImplementation(async () => ({
      quote: { quote: "two_melt_q1", state: "PAID" },
      change: [],
      outputData: [],
    }));
    mintControl.checkMeltQuoteBolt11.mockResolvedValue({ quote: "two_melt_q1", state: "PAID", change: [] });

    const mockFetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
      const url = String(input);
      if (url.endsWith("/block-height/0")) return blockZero(url);
      if (url === `${boltzUrl}/v2/swap/reverse` && (!init?.method || init.method === "GET")) {
        return jsonResponse({
          BTC: {
            BTC: {
              hash: "pair_two",
              limits: { minimal: 1_000, maximal: 10_000_000 },
              fees: { percentage: 0.5, minerFees: { lockup: 150, claim: 140 } },
            },
          },
        });
      }
      if (url === `${boltzUrl}/v2/swap/reverse` && init?.method === "POST") {
        const body = JSON.parse(String(init.body)) as { invoiceAmount: number; preimageHash: string; claimPublicKey: string };
        const builtTree = buildBoltzReverseSwapTree({
          preimageHash: body.preimageHash,
          claimPublicKey: body.claimPublicKey,
          refundPublicKey: BOLTZ_REFUND_PK_HEX,
          timeoutBlockHeight: 550,
          bitcoinNetwork: "regtest",
        });
        if (!builtTree.ok) throw new Error(builtTree.reason);
        verifiedTreeFromServer = builtTree.tree;
        const onchainAmount = body.invoiceAmount - Math.ceil(body.invoiceAmount * 0.005) - 150;
        const lockup = buildLockupRawTx(builtTree.tree.scriptPubKey, onchainAmount);
        lockupUtxo = { txid: lockup.txid, vout: lockup.vout, amountSats: onchainAmount };
        // From here on the first server says the tip is one block short of the timeout.
        tip[first] = 549;
        return jsonResponse(
          {
            id: "boltz_two_swap",
            invoice: fakeInvoice(body.invoiceAmount, hexToBytes(body.preimageHash)),
            onchainAmount,
            timeoutBlockHeight: 550,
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
      if (url === `${boltzUrl}/v2/chain/BTC/transaction` && init?.method === "POST") {
        return jsonResponse({ id: "relayed" }, 201);
      }
      const server = [first, second].find((s) => url.startsWith(`${s}/`));
      if (!server) throw new Error(`Unexpected fetch URL: ${url}`);
      if (url === `${server}/fee-estimates`) return jsonResponse({ "3": 2 });
      if (url === `${server}/blocks/tip/height`) return textResponse(String(tip[server]));
      if (url.startsWith(`${server}/address/`) && url.endsWith("/utxo")) {
        return jsonResponse(
          lockupUtxo
            ? [{ txid: lockupUtxo.txid, vout: lockupUtxo.vout, value: lockupUtxo.amountSats, status: { confirmed: true, block_height: 499 } }]
            : [],
        );
      }
      if (lockupUtxo && url === `${server}/tx/${lockupUtxo.txid}/outspend/${lockupUtxo.vout}`) {
        return jsonResponse({ spent: false });
      }
      if (url === `${server}/tx` && init?.method === "POST") {
        const txHex = String(init.body);
        const verified = verifyBoltzReverseClaimTx({
          txHex,
          verifiedTree: verifiedTreeFromServer!,
          utxo: { ...lockupUtxo!, scriptPubKeyHex: verifiedTreeFromServer!.scriptPubKeyHex },
          expectedDestinationAddress: destAddress,
        });
        if (!verified.ok) return textResponse("invalid", 400);
        // The lock time is the last 4 bytes, little-endian.
        const lockTime = new DataView(hexToBytes(txHex.slice(-8)).buffer).getUint32(0, true);
        received[server]!.push({ txid: verified.txid, payoutSats: verified.payoutSats, lockTime });
        return textResponse(verified.txid);
      }
      if (url.startsWith(`${server}/tx/`) && url.endsWith("/status")) {
        if (status[server] === "evicted") return textResponse("Transaction not found", 404);
        return jsonResponse({ confirmed: false });
      }
      throw new Error(`Unexpected fetch URL: ${url}`);
    });

    const wallet = new CashuWallet(
      () => [TEST_MINT],
      { onChange: vi.fn(), onTestMintNeeded: vi.fn(), onQuotePaid: vi.fn(), onMeltResolved: vi.fn() },
      () => [TEST_MINT],
      { fetch: mockFetch as unknown as typeof fetch, pollIntervalMs: 20, watchTimeoutMs: 5_000, recoveryIntervalMs: 60_000 },
    );

    const firstView = await wallet.withdrawCashuToOnchain({
      amountSats: 10_000,
      destination: destAddress,
      network: "testnet",
      bitcoinNetwork: "regtest",
      boltzUrl,
      esploraUrls: [first, second],
      feeRateSatPerVb: 2,
    });
    expect(firstView.state).toBe("claim_pending");
    // The claim went to both servers, with a lock time no later than the tip the second one sees: it can be mined now.
    expect(received[second]).toHaveLength(1);
    expect(received[second]![0]!.lockTime).toBeLessThanOrEqual(500);

    // The second server lost the claim from its mempool; the first still says it holds it: it goes out again (the
    // timeout far off, so not as a fee bump).
    status[second] = "evicted";
    tip[first] = 500;
    await wallet.recoverPendingOnchainSwaps({ network: "testnet" });
    expect(received[second]).toHaveLength(2);

    // Both hold it, the second server's tip is 10 blocks from the timeout and the first one answers a far lower tip:
    // the claim is fee-bumped.
    status[second] = "unconfirmed";
    tip[first] = 400;
    tip[second] = 540;
    const before = received[second]!.length;
    await wallet.recoverPendingOnchainSwaps({ network: "testnet" });
    expect(received[second]).toHaveLength(before + 1);
    expect(received[second]!.at(-1)!.payoutSats).toBeLessThan(received[second]![before - 1]!.payoutSats);
    await wallet.stop();
  });
});
