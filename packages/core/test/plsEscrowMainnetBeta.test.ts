// covers: payments.escrow.protocol
import { describe, expect, it } from "vitest";
import { hexToBytes as fromHex } from "@noble/curves/utils.js";
import { bech32m } from "@scure/base";
import {
  ESCROW_MAINNET_ENABLED,
  ESCROW_NETWORKS,
  ESCROW_TEST_NETWORKS,
  PlsEscrowError,
  buildPlsUnsignedContract,
  buildSignedEscrowPsbtMetadata,
  checkStatusCard,
  createEscrowMachineState,
  decodeBitcoinAddress,
  decodeTx,
  derivePlsEscrowTaproot,
  encodeTx,
  escrowXonlyPubkeyFromSecret,
  parseEscrowFrame,
  readStatusCard,
  reduceEscrowState,
  signEscrowPayoutBind,
  signEscrowRoleBind,
  signEscrowTapscriptSpend,
  signPlsContractDigest,
  statusCardText,
  toZ32,
  validateEscrowPayoutAddress,
  validateEscrowSpendPlan,
  verifyEscrowAddress,
  verifyEscrowCosign,
  type EscrowCard,
  type EscrowProposeFrame,
  type Tx,
} from "../src";

function scalarBytes(seed: number): Uint8Array {
  const out = new Uint8Array(32);
  out[31] = seed;
  return out;
}

const SK_BUYER = scalarBytes(11);
const SK_SELLER = scalarBytes(22);
const SK_ARB = scalarBytes(33);
const PK_BUYER = escrowXonlyPubkeyFromSecret(SK_BUYER);
const PK_SELLER = escrowXonlyPubkeyFromSecret(SK_SELLER);
const PK_ARB = escrowXonlyPubkeyFromSecret(SK_ARB);

const BUYER_VEC = "b55f16363d70ae5034cc39554e8ce151254ab380bed2029cc7344807c22e6c1b";
const SELLER_VEC = "8677177e7ce4f8090f07661ac39636e4ea921bf28f7e45ba24dcf6ea56aa5f97";
const ARB1_VEC = "017f1ce0d34892be7e930c8eea77f54ce300386dea5e883bf1da60f47d64f547";
const ARB2_VEC = "af0c7e8b8cf586f762ce1377a51fc6b7228a9caed4a5dcb43b180acf6824f7c9";

const TERMS_HASH = "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";
const CONTRACT_ID = "esc_mainnetbeta01";
const NOW = 1_795_900_000_000;

const BUYER_PEER = toZ32(new Uint8Array(32).fill(1));
const SELLER_PEER = toZ32(new Uint8Array(32).fill(2));
const ARB_PEER = toZ32(new Uint8Array(32).fill(3));

const MAINNET_BUYER_P2TR = bech32m.encode("bc", [1, ...bech32m.toWords(fromHex(PK_BUYER))]);
const MAINNET_SELLER_P2TR = bech32m.encode("bc", [1, ...bech32m.toWords(fromHex(PK_SELLER))]);
const TESTNET_SELLER_P2TR = bech32m.encode("tb", [1, ...bech32m.toWords(fromHex(PK_SELLER))]);
const REGTEST_SELLER_P2TR = bech32m.encode("bcrt", [1, ...bech32m.toWords(fromHex(PK_SELLER))]);
const MAINNET_P2PKH = "1A1zP1eP5QGefi2DMPTfTL5SLmv7DivfNa";
const MAINNET_P2SH = "3J98t1WpEZ73CNmQviecrnyiWrnqRhWNLy";

describe("WISP 208 Mainnet (Beta) opt-in policy and strict network prefix isolation", () => {
  it("keeps ESCROW_MAINNET_ENABLED false by default and refuses Mainnet across every helper without allowMainnet", () => {
    expect(ESCROW_MAINNET_ENABLED).toBe(false);
    expect(ESCROW_TEST_NETWORKS).toEqual(["signet", "mutinynet", "testnet", "testnet4", "regtest"]);
    expect(ESCROW_NETWORKS).toContain("bitcoin");

    expect(() =>
      derivePlsEscrowTaproot({
        buyerXonly: PK_BUYER,
        sellerXonly: PK_SELLER,
        arbitratorXonly: PK_ARB,
        termsHash: TERMS_HASH,
        amountSats: 50_000,
        network: "bitcoin",
      }),
    ).toThrow(/mainnet_disabled|Mainnet escrow is disabled/);

    expect(
      verifyEscrowAddress(
        {
          buyerXonly: PK_BUYER,
          sellerXonly: PK_SELLER,
          arbitratorXonly: PK_ARB,
          termsHash: TERMS_HASH,
          amountSats: 50_000,
          network: "bitcoin",
        },
        MAINNET_BUYER_P2TR,
      ),
    ).toMatchObject({ ok: false, code: "mainnet_disabled" });

    expect(validateEscrowPayoutAddress(MAINNET_BUYER_P2TR)).toMatchObject({
      ok: false,
      code: "mainnet_disabled",
    });
    expect(validateEscrowPayoutAddress(MAINNET_BUYER_P2TR, "bitcoin")).toMatchObject({
      ok: false,
      code: "mainnet_disabled",
    });
    expect(() =>
      signEscrowPayoutBind(SK_BUYER, {
        contractId: CONTRACT_ID,
        role: "buyer",
        payoutAddress: MAINNET_BUYER_P2TR,
        termsHash: TERMS_HASH,
      }),
    ).toThrow(PlsEscrowError);
  });

  it("derives deterministic bc1p 2-of-3 Taproot contracts and CSV recovery leaves when allowMainnet is true", () => {
    const q2Mainnet = derivePlsEscrowTaproot(
      {
        buyerXonly: BUYER_VEC,
        sellerXonly: SELLER_VEC,
        arbitrators: [ARB1_VEC, ARB2_VEC],
        quorum: 2,
        termsHash: TERMS_HASH,
        amountSats: 50_000,
        network: "bitcoin",
      },
      { allowMainnet: true },
    );
    expect(q2Mainnet.network).toBe("bitcoin");
    expect(q2Mainnet.plsNetwork).toBe("bitcoin");
    expect(q2Mainnet.hrp).toBe("bc");
    expect(q2Mainnet.address).toBe("bc1p0nhum0qksu4ryzq7z03vgvf3hth0j4r8yhtgpcmma8ms704f97wqavynqy");

    const verified = verifyEscrowAddress(
      {
        buyerXonly: BUYER_VEC,
        sellerXonly: SELLER_VEC,
        arbitrators: [ARB1_VEC, ARB2_VEC],
        quorum: 2,
        termsHash: TERMS_HASH,
        amountSats: 50_000,
        network: "bitcoin",
      },
      q2Mainnet.address,
      { allowMainnet: true },
    );
    expect(verified).toMatchObject({ ok: true, derived: { address: q2Mainnet.address } });

    // CSV recovery leaf works identically on Mainnet bc1p and enforces BIP-68 sequence >= timelockBlocks
    const csvMainnet = derivePlsEscrowTaproot(
      {
        buyerXonly: PK_BUYER,
        sellerXonly: PK_SELLER,
        arbitratorXonly: PK_ARB,
        termsHash: TERMS_HASH,
        amountSats: 60_000,
        collateralType: "taproot-csv-v1",
        timelockBlocks: 144,
        network: "bitcoin",
      },
      { allowMainnet: true },
    );
    expect(csvMainnet.address.startsWith("bc1p")).toBe(true);
    const csvLeaf = csvMainnet.leaves[3]!;
    expect(csvLeaf.kind).toBe("csv_recovery");

    const buyerOutScript = decodeBitcoinAddress(MAINNET_BUYER_P2TR, "mainnet").scriptPubKey;
    const unsignedCsvTx: Tx = {
      version: 2,
      lockTime: 0,
      inputs: [
        {
          txid: fromHex("33".repeat(32)),
          vout: 0,
          scriptSig: new Uint8Array(0),
          sequence: 144,
          witness: [],
        },
      ],
      outputs: [{ value: 59_500n, script: buyerOutScript }],
    };
    const sig = signEscrowTapscriptSpend(
      SK_BUYER,
      unsignedCsvTx,
      [{ value: 60_000n, script: csvMainnet.scriptPubKey }],
      csvLeaf.leafHash,
    );
    const finalCsvTx: Tx = {
      ...unsignedCsvTx,
      inputs: [
        {
          ...unsignedCsvTx.inputs[0]!,
          witness: [fromHex(sig.signaturesHex[0]!), csvLeaf.script, csvLeaf.controlBlock],
        },
      ],
    };
    expect(
      verifyEscrowCosign({
        derived: csvMainnet,
        tx: decodeTx(encodeTx(finalCsvTx)),
        prevoutValuesSats: [60_000],
        proof: { mode: "finalized_witness" },
      }),
    ).toMatchObject({ ok: true });
    expect(
      verifyEscrowCosign({
        derived: csvMainnet,
        tx: { ...finalCsvTx, inputs: [{ ...finalCsvTx.inputs[0]!, sequence: 143 }] },
        prevoutValuesSats: [60_000],
        proof: { mode: "finalized_witness" },
      }),
    ).toMatchObject({ ok: false, code: "invalid_timelock" });
  });

  it("enforces strict network and prefix isolation even when allowMainnet is true", () => {
    const optIn = { allowMainnet: true } as const;

    // Valid mainnet payouts on "bitcoin"
    expect(validateEscrowPayoutAddress(MAINNET_BUYER_P2TR, "bitcoin", optIn)).toEqual({
      ok: true,
      address: MAINNET_BUYER_P2TR,
    });
    expect(validateEscrowPayoutAddress(MAINNET_P2PKH, "bitcoin", optIn)).toEqual({
      ok: true,
      address: MAINNET_P2PKH,
    });
    expect(validateEscrowPayoutAddress(MAINNET_P2SH, "bitcoin", optIn)).toEqual({
      ok: true,
      address: MAINNET_P2SH,
    });

    // Testnet / Regtest addresses rejected on "bitcoin" with network_mismatch
    expect(validateEscrowPayoutAddress(TESTNET_SELLER_P2TR, "bitcoin", optIn)).toMatchObject({
      ok: false,
      code: "network_mismatch",
    });
    expect(validateEscrowPayoutAddress(REGTEST_SELLER_P2TR, "bitcoin", optIn)).toMatchObject({
      ok: false,
      code: "network_mismatch",
    });

    // Mainnet addresses rejected on every test network with network_mismatch even when allowMainnet is true
    for (const net of ESCROW_TEST_NETWORKS) {
      expect(validateEscrowPayoutAddress(MAINNET_BUYER_P2TR, net, optIn)).toMatchObject({
        ok: false,
        code: "network_mismatch",
      });
      expect(validateEscrowPayoutAddress(MAINNET_P2PKH, net, optIn)).toMatchObject({
        ok: false,
        code: "network_mismatch",
      });
      expect(validateEscrowPayoutAddress(MAINNET_P2SH, net, optIn)).toMatchObject({
        ok: false,
        code: "network_mismatch",
      });
    }

    // verifyEscrowAddress rejects cross-network prefixes in both directions
    const specBase = {
      buyerXonly: PK_BUYER,
      sellerXonly: PK_SELLER,
      arbitratorXonly: PK_ARB,
      termsHash: TERMS_HASH,
      amountSats: 40_000,
    };
    const btcTree = derivePlsEscrowTaproot({ ...specBase, network: "bitcoin" }, optIn);
    const mutinyTree = derivePlsEscrowTaproot({ ...specBase, network: "mutinynet" }, optIn);
    expect(verifyEscrowAddress({ ...specBase, network: "bitcoin" }, mutinyTree.address, optIn)).toMatchObject({
      ok: false,
      code: "network_mismatch",
    });
    expect(verifyEscrowAddress({ ...specBase, network: "mutinynet" }, btcTree.address, optIn)).toMatchObject({
      ok: false,
      code: "network_mismatch",
    });
  });

  it("drives a complete Mainnet (bitcoin) state machine lifecycle and rejects mixed-network frames", () => {
    const optIn = { allowMainnet: true, now: NOW } as const;
    const buyerRoleBind = signEscrowRoleBind(SK_BUYER, {
      contractId: CONTRACT_ID,
      role: "buyer",
      ghostlyPeerKey: BUYER_PEER,
      termsHash: TERMS_HASH,
    });
    const buyerPayoutBind = signEscrowPayoutBind(
      SK_BUYER,
      {
        contractId: CONTRACT_ID,
        role: "buyer",
        payoutAddress: MAINNET_BUYER_P2TR,
        termsHash: TERMS_HASH,
        network: "bitcoin",
      },
      optIn,
    );

    const propose: EscrowProposeFrame = {
      t: "escrow",
      v: 1,
      op: "escrow.propose",
      id: CONTRACT_ID,
      ts: NOW,
      title: "Mainnet Beta audit milestone",
      network: "bitcoin",
      collateralType: "taproot-v0",
      amountSats: 100_000,
      sellerBondSats: 0,
      minConfirmations: 1,
      timelockBlocks: 0,
      termsHash: TERMS_HASH,
      quorum: 1,
      roles: {
        buyer: {
          peer: BUYER_PEER,
          xonly: buyerRoleBind.xonly,
          payoutAddress: MAINNET_BUYER_P2TR,
          payoutBindSig: buyerPayoutBind.payoutBindSig,
          roleBindSig: buyerRoleBind.roleBindSig,
        },
        seller: { peer: SELLER_PEER },
        arbitrator: { peer: ARB_PEER },
      },
    };

    // Refused when allowMainnet is omitted
    expect(parseEscrowFrame(propose, NOW)).toMatchObject({ ok: false, code: "mainnet_disabled" });
    expect(createEscrowMachineState(BUYER_PEER, propose, { now: NOW })).toMatchObject({
      ok: false,
      code: "mainnet_disabled",
    });

    // Cross-network tb1p payout on a "bitcoin" propose is rejected even with allowMainnet
    expect(
      parseEscrowFrame(
        {
          ...propose,
          roles: {
            ...propose.roles,
            buyer: { ...propose.roles.buyer, payoutAddress: TESTNET_SELLER_P2TR },
          },
        },
        NOW,
        optIn,
      ),
    ).toMatchObject({ ok: false, code: "network_mismatch" });

    const created = createEscrowMachineState(BUYER_PEER, propose, optIn);
    expect(created.ok).toBe(true);
    if (!created.ok) throw new Error(created.reason);

    const built = buildPlsUnsignedContract(
      {
        buyerXonly: PK_BUYER,
        sellerXonly: PK_SELLER,
        arbitratorXonly: PK_ARB,
        quorum: 1,
        termsHash: TERMS_HASH,
        amountSats: 100_000,
        network: "bitcoin",
      },
      optIn,
    );
    expect(built.derived.address.startsWith("bc1p")).toBe(true);

    const sellerRoleBind = signEscrowRoleBind(SK_SELLER, {
      contractId: CONTRACT_ID,
      role: "seller",
      ghostlyPeerKey: SELLER_PEER,
      termsHash: TERMS_HASH,
    });
    const sellerPayoutBind = signEscrowPayoutBind(
      SK_SELLER,
      {
        contractId: CONTRACT_ID,
        role: "seller",
        payoutAddress: MAINNET_SELLER_P2TR,
        termsHash: TERMS_HASH,
        network: "bitcoin",
      },
      optIn,
    );
    const arbRoleBind = signEscrowRoleBind(SK_ARB, {
      contractId: CONTRACT_ID,
      role: "arbitrator",
      ghostlyPeerKey: ARB_PEER,
      termsHash: TERMS_HASH,
    });

    // Rejects seller trying to join a "bitcoin" contract with a tb1p payout address
    expect(
      reduceEscrowState(
        created.state,
        {
          type: "wire",
          authorPeer: SELLER_PEER,
          frame: {
            t: "escrow",
            v: 1,
            op: "escrow.join",
            id: CONTRACT_ID,
            ts: NOW + 1_000,
            role: "seller",
            xonly: sellerRoleBind.xonly,
            payoutAddress: TESTNET_SELLER_P2TR,
            roleBindSig: sellerRoleBind.roleBindSig,
          },
        },
        optIn,
      ),
    ).toMatchObject({ ok: false, code: "network_mismatch" });

    const s1 = reduceEscrowState(
      created.state,
      {
        type: "wire",
        authorPeer: SELLER_PEER,
        frame: {
          t: "escrow",
          v: 1,
          op: "escrow.join",
          id: CONTRACT_ID,
          ts: NOW + 1_000,
          role: "seller",
          xonly: sellerRoleBind.xonly,
          payoutAddress: MAINNET_SELLER_P2TR,
          payoutBindSig: sellerPayoutBind.payoutBindSig,
          roleBindSig: sellerRoleBind.roleBindSig,
        },
      },
      optIn,
    );
    if (!s1.ok) throw new Error(s1.reason);

    const arbSig = signPlsContractDigest(SK_ARB, built.digest);
    const s2 = reduceEscrowState(
      s1.state,
      {
        type: "wire",
        authorPeer: ARB_PEER,
        frame: {
          t: "escrow",
          v: 1,
          op: "escrow.join",
          id: CONTRACT_ID,
          ts: NOW + 2_000,
          role: "arbitrator",
          xonly: arbRoleBind.xonly,
          roleBindSig: arbRoleBind.roleBindSig,
          recomputedAddress: built.derived.address,
          contractSig: arbSig.signature,
        },
      },
      optIn,
    );
    if (!s2.ok) throw new Error(s2.reason);

    const buyerSig = signPlsContractDigest(SK_BUYER, built.digest);
    const s3 = reduceEscrowState(
      s2.state,
      {
        type: "wire",
        authorPeer: BUYER_PEER,
        frame: {
          t: "escrow",
          v: 1,
          op: "escrow.join",
          id: CONTRACT_ID,
          ts: NOW + 3_000,
          role: "buyer",
          xonly: buyerRoleBind.xonly,
          payoutAddress: MAINNET_BUYER_P2TR,
          payoutBindSig: buyerPayoutBind.payoutBindSig,
          roleBindSig: buyerRoleBind.roleBindSig,
          recomputedAddress: built.derived.address,
          contractSig: buyerSig.signature,
        },
      },
      optIn,
    );
    if (!s3.ok) throw new Error(s3.reason);

    const sellerSig = signPlsContractDigest(SK_SELLER, built.digest);
    const joined = reduceEscrowState(
      s3.state,
      {
        type: "wire",
        authorPeer: SELLER_PEER,
        frame: {
          t: "escrow",
          v: 1,
          op: "escrow.join",
          id: CONTRACT_ID,
          ts: NOW + 4_000,
          role: "seller",
          xonly: sellerRoleBind.xonly,
          payoutAddress: MAINNET_SELLER_P2TR,
          payoutBindSig: sellerPayoutBind.payoutBindSig,
          roleBindSig: sellerRoleBind.roleBindSig,
          recomputedAddress: built.derived.address,
          contractSig: sellerSig.signature,
        },
      },
      optIn,
    );
    if (!joined.ok) throw new Error(joined.reason);
    expect(joined.state.state).toBe("joined");
    expect(joined.state.recomputedAddress).toBe(built.derived.address);

    const fundingUtxo = { txid: "44".repeat(32), vout: 1, sats: 100_000, confirmations: 2 };
    const funded = reduceEscrowState(
      joined.state,
      {
        type: "chain.funding_verified",
        address: built.derived.address,
        utxos: [fundingUtxo],
        at: NOW + 5_000,
      },
      optIn,
    );
    if (!funded.ok) throw new Error(funded.reason);
    expect(funded.state.state).toBe("funded_confirmed");

    // Spend plan fails closed if allowMainnet is omitted, and succeeds when allowMainnet is true
    const outputs = [{ address: MAINNET_SELLER_P2TR, sats: 99_500 }];
    expect(
      validateEscrowSpendPlan({ derived: built.derived, utxos: funded.state.verifiedUtxos, outputs }),
    ).toMatchObject({ ok: false, code: "mainnet_disabled" });
    expect(
      validateEscrowSpendPlan({ derived: built.derived, utxos: funded.state.verifiedUtxos, outputs }, optIn),
    ).toMatchObject({ ok: true, feeSats: 500 });

    // Mixed Mainnet + Testnet outputs in a single cosign frame fail closed at parse time
    expect(
      parseEscrowFrame(
        {
          t: "escrow",
          v: 1,
          op: "escrow.cosign",
          id: CONTRACT_ID,
          ts: NOW + 6_000,
          proposalId: "sp_mixednet001",
          intent: "release",
          feeSats: 500,
          outputs: [
            { address: MAINNET_SELLER_P2TR, sats: 50_000 },
            { address: TESTNET_SELLER_P2TR, sats: 49_500 },
          ],
          psbtsMetadata: [{ psbtHex: "70736274ff0100000000", pubkeys: [`02${PK_BUYER}`, `02${PK_SELLER}`] }],
        },
        NOW + 6_000,
        optIn,
      ),
    ).toMatchObject({ ok: false, code: "network_mismatch" });

    const psbtsMetadata = buildSignedEscrowPsbtMetadata(
      {
        derived: built.derived,
        secretKey: SK_BUYER,
        utxos: [fundingUtxo],
        outputs,
      },
      optIn,
    );
    const settling = reduceEscrowState(
      funded.state,
      {
        type: "wire",
        authorPeer: BUYER_PEER,
        frame: {
          t: "escrow",
          v: 1,
          op: "escrow.cosign",
          id: CONTRACT_ID,
          ts: NOW + 6_000,
          proposalId: "sp_mainnetrel1",
          intent: "release",
          maxFeePercent: 10,
          outputs,
          feeSats: 500,
          psbtsMetadata,
        },
      },
      optIn,
    );
    if (!settling.ok) throw new Error(settling.reason);
    expect(settling.state.state).toBe("settling");

    const settled = reduceEscrowState(
      settling.state,
      {
        type: "chain.settlement_verified",
        settlementTxid: "55".repeat(32),
        resolution: "release",
        confirmations: 1,
        at: NOW + 7_000,
      },
      optIn,
    );
    if (!settled.ok) throw new Error(settled.reason);
    expect(settled.state.state).toBe("settled");
  });

  it("parses valid bitcoin EscrowCard status cards with bc1p addresses and renders sats instead of test sats", () => {
    const btcCard: EscrowCard = {
      kind: "escrow",
      id: CONTRACT_ID,
      title: "Mainnet Beta design milestone",
      state: "funded_confirmed",
      network: "bitcoin",
      collateralType: "taproot-v0",
      amountSats: 120_000,
      sellerBondSats: 10_000,
      termsHash: TERMS_HASH,
      address: "bc1p0nhum0qksu4ryzq7z03vgvf3hth0j4r8yhtgpcmma8ms704f97wqavynqy",
      roles: {
        buyer: { label: "Miguel", signed: true },
        seller: { label: "Ana", signed: true },
        arbitrator: { label: "Leo", signed: true },
      },
      confirmations: 3,
      minConfirmations: 1,
    };

    expect(checkStatusCard(btcCard, NOW)).toEqual({ card: btcCard });
    expect(readStatusCard(btcCard, NOW)).toEqual(btcCard);

    const text = statusCardText(btcCard);
    expect(text).toContain("Locked (3/1 conf) · 120000 sats + 10000 sats bond · Bitcoin");
    expect(text).not.toContain("test sats");

    // Strict prefix isolation on status cards
    expect(readStatusCard({ ...btcCard, address: TESTNET_SELLER_P2TR }, NOW)).toBeUndefined();
    expect(readStatusCard({ ...btcCard, address: REGTEST_SELLER_P2TR }, NOW)).toBeUndefined();
    expect(readStatusCard({ ...btcCard, address: MAINNET_P2PKH }, NOW)).toBeUndefined();
    expect(readStatusCard({ ...btcCard, network: "mutinynet" }, NOW)).toBeUndefined();
    expect(checkStatusCard({ ...btcCard, network: "mainnet" }, NOW)).toHaveProperty("error");
  });
});
