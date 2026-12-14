// covers: payments.escrow.protocol
import { describe, expect, it } from "vitest";
import { bytesToHex as toHex, hexToBytes as fromHex } from "@noble/curves/utils.js";
import { sha256 } from "@noble/hashes/sha2.js";
import { bech32, bech32m, createBase58check } from "@scure/base";
import {
  decodeTx,
  encodeTx,
  KNOWN_SESSION_CAPABILITIES,
  PLS_ESCROW_CAPABILITY,
  PLS_ESCROW_PAYMENT_METHOD,
  PLS_INTERNAL_PUBKEY_COMPRESSED,
  PLS_INTERNAL_PUBKEY_XONLY,
  ESCROW_MAINNET_ENABLED,
  ESCROW_LIMITS,
  PLS_MARKET_KIND,
  PlsEscrowError,
  buildPlsUnsignedContract,
  buildSignedEscrowPsbtMetadata,
  checkEscrowAddressReuse,
  checkStatusCard,
  computeEscrowCancelDigest,
  computeEscrowDisputeDigest,
  computeEscrowPayoutBindDigest,
  computeEscrowSettledDigest,
  computePlsMarketListingDigest,
  computeTapscriptSighash,
  createEscrowMachineState,
  decodeEscrowPsbt,
  decodeWitness,
  derivePlsEscrowTaproot,
  encodeEscrowFrame,
  encodeEscrowPsbt,
  escrowPayoutBindDigest,
  escrowXonlyPubkeyFromSecret,
  formatPlsContractFile,
  formatPlsMarketBlock,
  isUnpinnedEscrowPeer,
  normalizeEscrowXonlyPubkey,
  parseEscrowFrame,
  parsePlsMarketBlock,
  plsCanonicalJson,
  plsHashFromJsonHex,
  readStatusCard,
  reduceEscrowState,
  reducePlsMarketListings,
  signEscrowCancel,
  signEscrowDispute,
  signEscrowPayoutBind,
  signEscrowRoleBind,
  signEscrowSettled,
  signEscrowTapscriptSpend,
  signPlsContractDigest,
  signPlsMarketListing,
  statusCardText,
  toZ32,
  validateEscrowPayoutAddress,
  validateEscrowSpendPlan,
  verifyEscrowAddress,
  verifyEscrowCancel,
  verifyEscrowCosign,
  verifyEscrowDispute,
  verifyEscrowPayoutBind,
  verifyEscrowRoleBind,
  verifyEscrowSettled,
  verifyPlsContractSignature,
  verifyPlsMarketListing,
  type EscrowCard,
  type EscrowCosignFrame,
  type EscrowProposeFrame,
  type EscrowMachineState,
  type Tx,
} from "../src/index";
import * as shipped101 from "./fixtures/statusCards-1.0.1";

const TERMS_HASH = "2af0626b060567c52ecbaa98afd0c45d70c320b21409d520c7e3690242a8432e";

// Public x-only test keys from `pls-core/tests/web_compat.rs`.
const BUYER_VEC = "b55f16363d70ae5034cc39554e8ce151254ab380bed2029cc7344807c22e6c1b";
const SELLER_VEC = "8677177e7ce4f8090f07661ac39636e4ea921bf28f7e45ba24dcf6ea56aa5f97";
const ARB1_VEC = "017f1ce0d34892be7e930c8eea77f54ce300386dea5e883bf1da60f47d64f547";
const ARB2_VEC = "af0c7e8b8cf586f762ce1377a51fc6b7228a9caed4a5dcb43b180acf6824f7c9";
const ARB3_VEC = "79be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798";
const ARB4_VEC = "c6047f9441ed7d6d3045406e95c07cd85c778e4b8cef3ca7abac09b95c709ee5";

// Deterministic textbook curve multiples (1*G, 2*G, 3*G, 4*G) for signature tests.
function scalarBytes(n: number): Uint8Array {
  const b = new Uint8Array(32);
  b[31] = n;
  return b;
}

const SK_BUYER = scalarBytes(1);
const SK_SELLER = scalarBytes(2);
const SK_ARB = scalarBytes(3);
const SK_OUTSIDER = scalarBytes(4);

const PK_BUYER = escrowXonlyPubkeyFromSecret(SK_BUYER);
const PK_SELLER = escrowXonlyPubkeyFromSecret(SK_SELLER);
const PK_ARB = escrowXonlyPubkeyFromSecret(SK_ARB);

// Golden BIP-342 spend transaction generated directly by `pls-bitcoin-lib` 0.4.1 WASM + `bitcoinjs-lib`
// for (1*G, 2*G, 3*G) spending 85,000 sats to `tb1pet7ep3czdu9k4wvdlz2fp5p8x2yp7t6ttyqg2c6cmh0lgeuu9lasvfnc28` (84,820 sats, 180 fee).
const GOLDEN_SPEND = {
  multisigAddress: "tb1p0lzvd6emr5uy9rshe7vs2m9nz62aktzlvgk8vvhk84htp4y6hs4s76z62k",
  destAddress: "tb1pet7ep3czdu9k4wvdlz2fp5p8x2yp7t6ttyqg2c6cmh0lgeuu9lasvfnc28",
  controlBlockHex:
    "c150929b74c1a04954b78b4b6035e97a5e078a5a0f28ec96d547bfee9ace803ac05cc5bc536143a782563e73fc207cd732356232b972da267a4b75723286d2ab93",
  txHex:
    "0200000000010111111111111111111111111111111111111111111111111111111111111111110000000000fdffffff01544b010000000000225120cafd90c7026f0b6ab98df89490d02732881f2f4b5900856358dddff4679c2ffb044003e17fc1838916cc2cdf5dac750e2b95de9e15350a4c75bcc7d29e52214afad47d11af15002a1aef3c549b1d86abb51feadcf276ebf48a46b29f6d4b3773c92f405249d472348a29c002751d3773a0f11311719b9075dfeffa3b953526f8463ae56342643dcfbf968bb1b35b6f796422c263f097b4d81fa872a872c27e27b52160462079be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798ac20c6047f9441ed7d6d3045406e95c07cd85c778e4b8cef3ca7abac09b95c709ee5ba529c41c150929b74c1a04954b78b4b6035e97a5e078a5a0f28ec96d547bfee9ace803ac05cc5bc536143a782563e73fc207cd732356232b972da267a4b75723286d2ab9300000000",
} as const;

const BUYER_PAYOUT = bech32m.encode("tb", [1, ...bech32m.toWords(fromHex(PK_BUYER))]);
const SELLER_PAYOUT = GOLDEN_SPEND.destAddress;
const OUTSIDER_PAYOUT = bech32m.encode("tb", [1, ...bech32m.toWords(fromHex(escrowXonlyPubkeyFromSecret(SK_OUTSIDER)))]);

const NOW = 1_795_900_000_000;

describe("WISP 208 capabilities and constants", () => {
  it("registers pls-escrow/1 in paired session capabilities and enforces Mainnet off", () => {
    expect(PLS_ESCROW_CAPABILITY).toBe("pls-escrow/1");
    expect(PLS_ESCROW_PAYMENT_METHOD).toBe("payments.escrow.taproot/1");
    expect(KNOWN_SESSION_CAPABILITIES).toContain(PLS_ESCROW_CAPABILITY);
    expect(ESCROW_MAINNET_ENABLED).toBe(false);
    expect(PLS_INTERNAL_PUBKEY_COMPRESSED).toBe(`02${PLS_INTERNAL_PUBKEY_XONLY}`);
  });
});

describe("pls-bitcoin-lib 0.4.1 byte-for-byte Taproot golden vectors", () => {
  it("matches the 2-of-3 Signet contract address, Tapscript leaves, and hashFromJSON digest", () => {
    const built = buildPlsUnsignedContract({
      buyerXonly: BUYER_VEC,
      sellerXonly: SELLER_VEC,
      arbitratorXonly: ARB1_VEC,
      quorum: 1,
      termsHash: TERMS_HASH,
      amountSats: 85_000,
      network: "mutinynet",
    });

    expect(built.derived.address).toBe("tb1pszsrfeavu5cauef6sfq0e03mykprtyfrd86p2pecpw4jgvwaf4eqdr7v64");
    expect(built.digestHex).toBe("b5bf4b6cb0e63c8503b9bd6f1eebb97df16e98800d8bc20197f5ff72637bb061");
    expect(built.derived.leaves).toHaveLength(3);
    expect(built.derived.leaves[0]!.scriptHex).toBe(
      "20b55f16363d70ae5034cc39554e8ce151254ab380bed2029cc7344807c22e6c1bac208677177e7ce4f8090f07661ac39636e4ea921bf28f7e45ba24dcf6ea56aa5f97ba529c",
    );
    expect(built.derived.leaves[1]!.scriptHex).toBe(
      "20b55f16363d70ae5034cc39554e8ce151254ab380bed2029cc7344807c22e6c1bac20017f1ce0d34892be7e930c8eea77f54ce300386dea5e883bf1da60f47d64f547ba529c",
    );
    expect(built.derived.leaves[2]!.scriptHex).toBe(
      "208677177e7ce4f8090f07661ac39636e4ea921bf28f7e45ba24dcf6ea56aa5f97ac20017f1ce0d34892be7e930c8eea77f54ce300386dea5e883bf1da60f47d64f547ba529c",
    );
    // Weight-5 cooperative leaf sits at depth 1 (65-byte control block); weight-1 dispute leaves sit at depth 2 (97 bytes).
    expect(built.derived.leaves[0]!.controlBlock.length).toBe(65);
    expect(built.derived.leaves[1]!.controlBlock.length).toBe(97);
    expect(built.derived.leaves[2]!.controlBlock.length).toBe(97);
  });

  it("matches pls-bitcoin-lib Huffman tree tie-breaking across multi-arbitrator quorums", () => {
    const cases: { arbitrators: string[]; quorum: number; expected: string }[] = [
      {
        arbitrators: [ARB1_VEC, ARB2_VEC],
        quorum: 1,
        expected: "tb1pyn4575t7s3x4w0g5xzyrd857ty687sdfzy0rkcg4dwtwm2x2mmesttetsu",
      },
      {
        arbitrators: [ARB1_VEC, ARB2_VEC],
        quorum: 2,
        expected: "tb1p0nhum0qksu4ryzq7z03vgvf3hth0j4r8yhtgpcmma8ms704f97wq2yju6t",
      },
      {
        arbitrators: [ARB1_VEC, ARB2_VEC, ARB3_VEC],
        quorum: 1,
        expected: "tb1pqp3spqzmf89ag67870nh5p3vrnhq0zmyk3ptdzd0fyrccdspwl8sc43rq0",
      },
      {
        arbitrators: [ARB1_VEC, ARB2_VEC, ARB3_VEC],
        quorum: 2,
        expected: "tb1pvd5h0jra5ppjwr47gtsmv548zdeg8czkey84nne07pj767gmtqgsjnv8vh",
      },
      {
        arbitrators: [ARB1_VEC, ARB2_VEC, ARB3_VEC, ARB4_VEC],
        quorum: 2,
        expected: "tb1p6lmjn3422e030g4r9djfnekfgneq2z025h2ugccykszz83spyflqll6a7u",
      },
    ];

    for (const c of cases) {
      const tree = derivePlsEscrowTaproot({
        buyerXonly: BUYER_VEC,
        sellerXonly: SELLER_VEC,
        arbitrators: c.arbitrators,
        quorum: c.quorum,
        termsHash: TERMS_HASH,
        amountSats: 50_000,
        network: "testnet",
      });
      expect(tree.address).toBe(c.expected);
    }

    // Mainnet is unconditionally refused with no public option bypass, while the network-independent tweaked
    // output key matches the `web_compat.rs` 2-of-2 arbitrator vector byte-for-byte.
    expect(() =>
      derivePlsEscrowTaproot({
        buyerXonly: BUYER_VEC,
        sellerXonly: SELLER_VEC,
        arbitrators: [ARB1_VEC, ARB2_VEC],
        quorum: 2,
        termsHash: TERMS_HASH,
        amountSats: 50_000,
        network: "bitcoin",
      }),
    ).toThrow(/mainnet_disabled|Mainnet escrow is disabled/);
    const q2Testnet = derivePlsEscrowTaproot({
      buyerXonly: BUYER_VEC,
      sellerXonly: SELLER_VEC,
      arbitrators: [ARB1_VEC, ARB2_VEC],
      quorum: 2,
      termsHash: TERMS_HASH,
      amountSats: 50_000,
      network: "testnet",
    });
    expect(bech32m.encode("bc", [1, ...bech32m.toWords(q2Testnet.outputPubkey)])).toBe(
      "bc1p0nhum0qksu4ryzq7z03vgvf3hth0j4r8yhtgpcmma8ms704f97wqavynqy",
    );
  });

  it("verifies the exact BIP-342 finalized witness and control block produced by pls-bitcoin-lib", () => {
    const derived = derivePlsEscrowTaproot({
      buyerXonly: PK_BUYER,
      sellerXonly: PK_SELLER,
      arbitratorXonly: PK_ARB,
      quorum: 1,
      termsHash: TERMS_HASH,
      amountSats: 85_000,
      network: "signet",
    });

    expect(derived.address).toBe(GOLDEN_SPEND.multisigAddress);
    expect(derived.leaves[0]!.controlBlockHex).toBe(GOLDEN_SPEND.controlBlockHex);

    const tx = decodeTx(fromHex(GOLDEN_SPEND.txHex));
    const verified = verifyEscrowCosign({
      derived,
      tx,
      prevoutValuesSats: [85_000],
      proof: { mode: "finalized_witness" },
    });
    expect(verified.ok).toBe(true);
    if (verified.ok) expect(verified.leaf.kind).toBe("cooperative");

    // Flipping one bit in the top signature fails closed.
    const tampered = decodeTx(fromHex(GOLDEN_SPEND.txHex));
    tampered.inputs[0]!.witness[0]![0]! ^= 0x01;
    const rejected = verifyEscrowCosign({
      derived,
      tx: tampered,
      prevoutValuesSats: [85_000],
      proof: { mode: "finalized_witness" },
    });
    expect(rejected).toMatchObject({ ok: false, code: "invalid_signature" });
  });
});

describe("plsCanonicalJson and plsHashFromJson parity with pls-core/src/hash.rs", () => {
  it("converts arrays to indexed objects and orders uint32 keys numerically before UTF-16 keys", () => {
    expect(plsCanonicalJson({ b: ["x", "y"], a: 1 })).toBe('{"a":1,"b":{"0":"x","1":"y"}}');
    const items = Array.from({ length: 12 }, (_, i) => String(i));
    expect(plsCanonicalJson({ z: items, "10": true, a: false })).toBe(
      '{"10":true,"a":false,"z":{"0":"0","1":"1","2":"2","3":"3","4":"4","5":"5","6":"6","7":"7","8":"8","9":"9","10":"10","11":"11"}}',
    );
    expect(() => plsCanonicalJson({ a: null })).toThrow(/null/);
    expect(() => plsCanonicalJson({ a: 1.5 })).toThrow(/integer/);
    expect(plsHashFromJsonHex({ a: 1 })).toHaveLength(64);
  });

  it("formats contract.json with 4-space indentation and no trailing newline", () => {
    const { contract, digest } = buildPlsUnsignedContract({
      buyerXonly: PK_BUYER,
      sellerXonly: PK_SELLER,
      arbitratorXonly: PK_ARB,
      termsHash: TERMS_HASH,
      amountSats: 10_000,
      network: "signet",
    });
    const s1 = signPlsContractDigest(SK_BUYER, digest);
    const s2 = signPlsContractDigest(SK_SELLER, digest);
    const s3 = signPlsContractDigest(SK_ARB, digest);
    const formatted = formatPlsContractFile({
      ...contract,
      signatures: {
        [s3.xonly]: s3.signature,
        [s1.xonly]: s1.signature,
        [s2.xonly]: s2.signature,
      },
    });
    expect(formatted.endsWith("\n")).toBe(false);
    expect(formatted).toContain('    "version": 0,');
  });
});

describe("verifyEscrowAddress and fail-closed safety invariants", () => {
  const baseSpec = {
    buyerXonly: BUYER_VEC,
    sellerXonly: SELLER_VEC,
    arbitratorXonly: ARB1_VEC,
    termsHash: TERMS_HASH,
    amountSats: 25_000,
    network: "mutinynet" as const,
  };
  const validAddr = "tb1pszsrfeavu5cauef6sfq0e03mykprtyfrd86p2pecpw4jgvwaf4eqdr7v64";

  it("accepts exact recomputed address and normalized compressed pubkeys", () => {
    const res = verifyEscrowAddress(
      { ...baseSpec, buyerXonly: `02${BUYER_VEC.toUpperCase()}` },
      validAddr,
    );
    expect(res.ok).toBe(true);
    expect(normalizeEscrowXonlyPubkey(`03${SELLER_VEC}`)).toBe(SELLER_VEC);
  });

  it("fails closed on Mainnet, tampered address, wrong HRP, mixed case, duplicate keys, off-curve keys, and dust", () => {
    expect(verifyEscrowAddress({ ...baseSpec, network: "bitcoin" }, validAddr)).toMatchObject({
      ok: false,
      code: "mainnet_disabled",
    });
    expect(verifyEscrowAddress({ ...baseSpec, network: "mainnet" }, validAddr)).toMatchObject({
      ok: false,
      code: "mainnet_disabled",
    });
    expect(
      verifyEscrowAddress(baseSpec, "bc1p0nhum0qksu4ryzq7z03vgvf3hth0j4r8yhtgpcmma8ms704f97wqavynqy"),
    ).toMatchObject({ ok: false, code: "mainnet_disabled" });

    // Single-character address substitution (attacker swapping address in card)
    expect(
      verifyEscrowAddress(baseSpec, "tb1pyn4575t7s3x4w0g5xzyrd857ty687sdfzy0rkcg4dwtwm2x2mmesttetsu"),
    ).toMatchObject({ ok: false, code: "address_mismatch" });

    // Regtest address claimed on Signet
    const regtestTree = derivePlsEscrowTaproot({ ...baseSpec, network: "regtest" });
    expect(verifyEscrowAddress(baseSpec, regtestTree.address)).toMatchObject({
      ok: false,
      code: "network_mismatch",
    });

    // Mixed-case bech32m
    expect(verifyEscrowAddress(baseSpec, `TB1P${validAddr.slice(4)}`)).toMatchObject({
      ok: false,
      code: "invalid_address",
    });

    // Duplicate party keys (buyer == seller, or arbitrator == buyer)
    expect(verifyEscrowAddress({ ...baseSpec, sellerXonly: BUYER_VEC }, validAddr)).toMatchObject({
      ok: false,
      code: "duplicate_pubkey",
    });
    expect(verifyEscrowAddress({ ...baseSpec, arbitratorXonly: SELLER_VEC }, validAddr)).toMatchObject({
      ok: false,
      code: "duplicate_pubkey",
    });

    // Off-curve x coordinate (x = 5 has x^3 + 7 = 132, which is not a quadratic residue mod p? Check 00..00)
    expect(verifyEscrowAddress({ ...baseSpec, buyerXonly: "00".repeat(32) }, validAddr)).toMatchObject({
      ok: false,
      code: "invalid_pubkey",
    });

    // Dust and zero/negative amounts
    expect(verifyEscrowAddress({ ...baseSpec, amountSats: 0 }, validAddr)).toMatchObject({
      ok: false,
      code: "dust_amount",
    });
    expect(verifyEscrowAddress({ ...baseSpec, amountSats: 545 }, validAddr)).toMatchObject({
      ok: false,
      code: "dust_amount",
    });
    expect(verifyEscrowAddress({ ...baseSpec, sellerBondSats: 200 }, validAddr)).toMatchObject({
      ok: false,
      code: "dust_amount",
    });

    // Combinatorial DoS cap (> 7 arbitrators)
    expect(() =>
      derivePlsEscrowTaproot({
        ...baseSpec,
        arbitrators: Array.from({ length: ESCROW_LIMITS.maxArbitrators + 1 }, (_, i) =>
          escrowXonlyPubkeyFromSecret(scalarBytes(i + 10)),
        ),
      }),
    ).toThrow(PlsEscrowError);
  });
});

describe("taproot-csv-v1 unilateral buyer recovery leaf and BIP-342 co-signing", () => {
  it("builds a 4-leaf CSV tree and enforces relative sequence timelocks on witness verification", () => {
    const derived = derivePlsEscrowTaproot({
      buyerXonly: PK_BUYER,
      sellerXonly: PK_SELLER,
      arbitratorXonly: PK_ARB,
      termsHash: TERMS_HASH,
      amountSats: 50_000,
      collateralType: "taproot-csv-v1",
      timelockBlocks: 144,
      network: "signet",
    });

    expect(derived.leaves).toHaveLength(4);
    const csvLeaf = derived.leaves[3]!;
    expect(csvLeaf.kind).toBe("csv_recovery");
    // 144 = 0x0090 in minimal CScriptNum -> push 2 bytes `90 00`, OP_CSV `b2`, OP_DROP `75`, push 32 `20 <buyer>`, OP_CHECKSIG `ac`
    expect(csvLeaf.scriptHex).toBe(`029000b27520${PK_BUYER}ac`);

    const dest = decodeTx(fromHex(GOLDEN_SPEND.txHex)).outputs[0]!;
    const unsignedTx: Tx = {
      version: 2,
      lockTime: 0,
      inputs: [
        {
          txid: fromHex("22".repeat(32)),
          vout: 0,
          scriptSig: new Uint8Array(0),
          sequence: 144,
          witness: [],
        },
      ],
      outputs: [{ value: 49_800n, script: dest.script }],
    };
    const prevouts = [{ value: 50_000n, script: derived.scriptPubKey }];
    const partial = signEscrowTapscriptSpend(SK_BUYER, unsignedTx, prevouts, csvLeaf.leafHash);

    expect(
      verifyEscrowCosign({
        derived,
        tx: unsignedTx,
        prevoutValuesSats: [50_000],
        proof: { mode: "partial", signerXonly: partial.signerXonly, leafHashHex: csvLeaf.leafHashHex, signaturesHex: partial.signaturesHex },
      }),
    ).toMatchObject({ ok: true });

    // Outsider cannot co-sign
    const outsiderSig = signEscrowTapscriptSpend(SK_OUTSIDER, unsignedTx, prevouts, csvLeaf.leafHash);
    expect(
      verifyEscrowCosign({
        derived,
        tx: unsignedTx,
        prevoutValuesSats: [50_000],
        proof: { mode: "partial", signerXonly: outsiderSig.signerXonly, leafHashHex: csvLeaf.leafHashHex, signaturesHex: outsiderSig.signaturesHex },
      }),
    ).toMatchObject({ ok: false, code: "invalid_signature" });

    // Finalized CSV witness succeeds at sequence = 144 and fails at sequence = 143
    const finalTx: Tx = {
      ...unsignedTx,
      inputs: [
        {
          ...unsignedTx.inputs[0]!,
          witness: [fromHex(partial.signaturesHex[0]!), csvLeaf.script, csvLeaf.controlBlock],
        },
      ],
    };
    expect(
      verifyEscrowCosign({ derived, tx: decodeTx(encodeTx(finalTx)), prevoutValuesSats: [50_000], proof: { mode: "finalized_witness" } }),
    ).toMatchObject({ ok: true });

    const prematureTx: Tx = {
      ...finalTx,
      inputs: [{ ...finalTx.inputs[0]!, sequence: 143 }],
    };
    expect(
      verifyEscrowCosign({ derived, tx: prematureTx, prevoutValuesSats: [50_000], proof: { mode: "finalized_witness" } }),
    ).toMatchObject({ ok: false, code: "invalid_timelock" });

    // BIP-68 requires tx.version >= 2: even a validly signed version=1 CSV spend MUST fail closed in partial and finalized modes.
    const v1Unsigned: Tx = { ...unsignedTx, version: 1 };
    const v1Partial = signEscrowTapscriptSpend(SK_BUYER, v1Unsigned, prevouts, csvLeaf.leafHash);
    expect(
      verifyEscrowCosign({
        derived,
        tx: v1Unsigned,
        prevoutValuesSats: [50_000],
        proof: { mode: "partial", signerXonly: v1Partial.signerXonly, leafHashHex: csvLeaf.leafHashHex, signaturesHex: v1Partial.signaturesHex },
      }),
    ).toMatchObject({ ok: false, code: "invalid_timelock" });
    const v1Final: Tx = {
      ...v1Unsigned,
      inputs: [{ ...v1Unsigned.inputs[0]!, witness: [fromHex(v1Partial.signaturesHex[0]!), csvLeaf.script, csvLeaf.controlBlock] }],
    };
    expect(
      verifyEscrowCosign({ derived, tx: v1Final, prevoutValuesSats: [50_000], proof: { mode: "finalized_witness" } }),
    ).toMatchObject({ ok: false, code: "invalid_timelock" });

    // BIP-68 / BIP-112 type mismatch: bit 22 (`0x00400000`, 512s time units) on a block-height CSV leaf MUST fail closed.
    const timeTypedUnsigned: Tx = {
      ...unsignedTx,
      inputs: [{ ...unsignedTx.inputs[0]!, sequence: 0x00400000 | 144 }],
    };
    const timeTypedPartial = signEscrowTapscriptSpend(SK_BUYER, timeTypedUnsigned, prevouts, csvLeaf.leafHash);
    expect(
      verifyEscrowCosign({
        derived,
        tx: timeTypedUnsigned,
        prevoutValuesSats: [50_000],
        proof: {
          mode: "partial",
          signerXonly: timeTypedPartial.signerXonly,
          leafHashHex: csvLeaf.leafHashHex,
          signaturesHex: timeTypedPartial.signaturesHex,
        },
      }),
    ).toMatchObject({ ok: false, code: "invalid_timelock" });
    const timeTypedFinal: Tx = {
      ...timeTypedUnsigned,
      inputs: [
        {
          ...timeTypedUnsigned.inputs[0]!,
          witness: [fromHex(timeTypedPartial.signaturesHex[0]!), csvLeaf.script, csvLeaf.controlBlock],
        },
      ],
    };
    expect(
      verifyEscrowCosign({ derived, tx: timeTypedFinal, prevoutValuesSats: [50_000], proof: { mode: "finalized_witness" } }),
    ).toMatchObject({ ok: false, code: "invalid_timelock" });

    // Disable flag (`0x80000000`) also fails closed.
    const disabledSeqUnsigned: Tx = {
      ...unsignedTx,
      inputs: [{ ...unsignedTx.inputs[0]!, sequence: 0x80000000 | 144 }],
    };
    const disabledSeqPartial = signEscrowTapscriptSpend(SK_BUYER, disabledSeqUnsigned, prevouts, csvLeaf.leafHash);
    expect(
      verifyEscrowCosign({
        derived,
        tx: disabledSeqUnsigned,
        prevoutValuesSats: [50_000],
        proof: {
          mode: "partial",
          signerXonly: disabledSeqPartial.signerXonly,
          leafHashHex: csvLeaf.leafHashHex,
          signaturesHex: disabledSeqPartial.signaturesHex,
        },
      }),
    ).toMatchObject({ ok: false, code: "invalid_timelock" });

    // Non-default sighash is rejected
    expect(() => computeTapscriptSighash(unsignedTx, prevouts, 0, csvLeaf.leafHash, 0x01)).toThrow(/SIGHASH_DEFAULT/);
  });
});

describe("spend plan, fee bounds, and address-reuse guardrails", () => {
  const derived = derivePlsEscrowTaproot({
    buyerXonly: PK_BUYER,
    sellerXonly: PK_SELLER,
    arbitratorXonly: PK_ARB,
    termsHash: TERMS_HASH,
    amountSats: 75_000,
    network: "signet",
  });
  const utxo = { txid: "33".repeat(32), vout: 0, sats: 75_000, scriptPubKeyHex: derived.scriptPubKeyHex };

  it("enforces >= 1 sat/vB relay floor, <= 10% fee ceiling, cross-leaf output equality, and address reuse refusal", () => {
    const okPlan = validateEscrowSpendPlan({
      derived,
      utxos: [utxo],
      outputs: [{ address: GOLDEN_SPEND.destAddress, sats: 74_800 }],
      expectedRecipient: { address: GOLDEN_SPEND.destAddress, minSats: 74_800 },
    });
    expect(okPlan).toMatchObject({ ok: true, feeSats: 200 });

    // Sub-relay fee (10 sats < ~155 vB)
    expect(
      validateEscrowSpendPlan({
        derived,
        utxos: [utxo],
        outputs: [{ address: GOLDEN_SPEND.destAddress, sats: 74_990 }],
      }),
    ).toMatchObject({ ok: false, code: "fee_below_relay_floor" });

    // Forgotten change output (25,000 sats = 33.3% burned to miners, matching `web_compat.rs`)
    expect(
      validateEscrowSpendPlan({
        derived,
        utxos: [utxo],
        outputs: [{ address: GOLDEN_SPEND.destAddress, sats: 50_000 }],
      }),
    ).toMatchObject({ ok: false, code: "fee_above_cap" });

    // Candidate PSBTs paying different outputs
    expect(
      validateEscrowSpendPlan({
        derived,
        utxos: [utxo],
        outputs: [{ address: GOLDEN_SPEND.destAddress, sats: 74_800 }],
        candidateOutputsList: [
          [{ address: GOLDEN_SPEND.destAddress, sats: 74_800 }],
          [{ address: GOLDEN_SPEND.multisigAddress, sats: 74_800 }],
        ],
      }),
    ).toMatchObject({ ok: false, code: "mismatched_outputs" });

    // Foreign UTXO scriptPubKey
    expect(
      validateEscrowSpendPlan({
        derived,
        utxos: [{ ...utxo, scriptPubKeyHex: "5120" + "aa".repeat(32) }],
        outputs: [{ address: GOLDEN_SPEND.destAddress, sats: 74_800 }],
      }),
    ).toMatchObject({ ok: false, code: "foreign_utxo" });

    // Address reuse guard
    expect(checkEscrowAddressReuse({ observedUtxos: [utxo] })).toMatchObject({
      ok: false,
      code: "address_in_use",
    });
    expect(
      checkEscrowAddressReuse({
        observedUtxos: [utxo],
        allowedOutpoints: new Set([`${utxo.txid}:0`]),
      }),
    ).toEqual({ ok: true });
  });
});

describe("wire codecs, monotonic state reducer, and WISP 405 escrow status cards", () => {
  const contractId = "esc_9f4k2m8x1p7q3r5t";
  const buyerPeer = "peer_buyer_01";
  const sellerPeer = "peer_seller_02";
  const arbPeer = "peer_arb_03";

  it("drives a complete verified 3-party lifecycle and refuses unverified chain hints or role spoofing", () => {
    const buyerBind = signEscrowRoleBind(SK_BUYER, {
      contractId,
      role: "buyer",
      ghostlyPeerKey: buyerPeer,
      termsHash: TERMS_HASH,
    });
    expect(
      verifyEscrowRoleBind({
        xonly: buyerBind.xonly,
        roleBindSig: buyerBind.roleBindSig,
        contractId,
        role: "seller",
        ghostlyPeerKey: buyerPeer,
        termsHash: TERMS_HASH,
      }),
    ).toBe(false);

    const rawPropose: EscrowProposeFrame = {
      t: "escrow",
      v: 1,
      op: "escrow.propose",
      id: contractId,
      ts: NOW,
      title: "Fix WebRTC ICE restart race",
      network: "mutinynet",
      collateralType: "taproot-v0",
      amountSats: 85_000,
      sellerBondSats: 0,
      minConfirmations: 1,
      timelockBlocks: 0,
      termsHash: TERMS_HASH,
      quorum: 1,
      roles: {
        buyer: {
          peer: buyerPeer,
          xonly: buyerBind.xonly,
          payoutAddress: BUYER_PAYOUT,
          roleBindSig: buyerBind.roleBindSig,
        },
        seller: { peer: sellerPeer },
        arbitrator: { peer: arbPeer },
      },
    };
    const parsedPropose = parseEscrowFrame(encodeEscrowFrame(rawPropose), NOW);
    expect(parsedPropose.ok).toBe(true);

    const init = createEscrowMachineState(buyerPeer, rawPropose);
    expect(init.ok).toBe(true);
    if (!init.ok) return;

    // Seller joins (roleBindSig only; 3rd key not known yet)
    const sellerBind = signEscrowRoleBind(SK_SELLER, {
      contractId,
      role: "seller",
      ghostlyPeerKey: sellerPeer,
      termsHash: TERMS_HASH,
    });
    const afterSeller = reduceEscrowState(init.state, {
      type: "wire",
      authorPeer: sellerPeer,
      frame: {
        t: "escrow",
        v: 1,
        op: "escrow.join",
        id: contractId,
        ts: NOW + 1_000,
        role: "seller",
        xonly: sellerBind.xonly,
        payoutAddress: GOLDEN_SPEND.destAddress,
        roleBindSig: sellerBind.roleBindSig,
      },
    });
    expect(afterSeller.ok && afterSeller.state.state).toBe("proposed");
    if (!afterSeller.ok) return;

    // Compute canonical contract digest so all 3 parties sign
    const expectedContract = buildPlsUnsignedContract({
      buyerXonly: PK_BUYER,
      sellerXonly: PK_SELLER,
      arbitratorXonly: PK_ARB,
      termsHash: TERMS_HASH,
      amountSats: 85_000,
      network: "mutinynet",
    });
    const arbBind = signEscrowRoleBind(SK_ARB, {
      contractId,
      role: "arbitrator",
      ghostlyPeerKey: arbPeer,
      termsHash: TERMS_HASH,
    });
    const arbContractSig = signPlsContractDigest(SK_ARB, expectedContract.digest);
    expect(verifyPlsContractSignature(PK_ARB, expectedContract.digest, arbContractSig.signature)).toBe(true);

    // Arbitrator joins with its contractSig; wrong claimed address is rejected
    expect(
      reduceEscrowState(afterSeller.state, {
        type: "wire",
        authorPeer: arbPeer,
        frame: {
          t: "escrow",
          v: 1,
          op: "escrow.join",
          id: contractId,
          ts: NOW + 2_000,
          role: "arbitrator",
          xonly: arbBind.xonly,
          roleBindSig: arbBind.roleBindSig,
          recomputedAddress: "tb1pyn4575t7s3x4w0g5xzyrd857ty687sdfzy0rkcg4dwtwm2x2mmesttetsu",
          contractSig: arbContractSig.signature,
        },
      }),
    ).toMatchObject({ ok: false, code: "address_mismatch" });

    const afterArb = reduceEscrowState(afterSeller.state, {
      type: "wire",
      authorPeer: arbPeer,
      frame: {
        t: "escrow",
        v: 1,
        op: "escrow.join",
        id: contractId,
        ts: NOW + 2_000,
        role: "arbitrator",
        xonly: arbBind.xonly,
        roleBindSig: arbBind.roleBindSig,
        recomputedAddress: GOLDEN_SPEND.multisigAddress,
        contractSig: arbContractSig.signature,
      },
    });
    expect(afterArb.ok && afterArb.state.state).toBe("proposed");
    if (!afterArb.ok) return;

    // Buyer and Seller attach their contractSigs -> transitions to `joined`!
    const afterBuyerSig = reduceEscrowState(afterArb.state, {
      type: "wire",
      authorPeer: buyerPeer,
      frame: {
        t: "escrow",
        v: 1,
        op: "escrow.join",
        id: contractId,
        ts: NOW + 3_000,
        role: "buyer",
        xonly: buyerBind.xonly,
        roleBindSig: buyerBind.roleBindSig,
        recomputedAddress: GOLDEN_SPEND.multisigAddress,
        contractSig: signPlsContractDigest(SK_BUYER, expectedContract.digest).signature,
      },
    });
    if (!afterBuyerSig.ok) throw new Error(afterBuyerSig.reason);

    const joined = reduceEscrowState(afterBuyerSig.state, {
      type: "wire",
      authorPeer: sellerPeer,
      frame: {
        t: "escrow",
        v: 1,
        op: "escrow.join",
        id: contractId,
        ts: NOW + 4_000,
        role: "seller",
        xonly: sellerBind.xonly,
        roleBindSig: sellerBind.roleBindSig,
        recomputedAddress: GOLDEN_SPEND.multisigAddress,
        contractSig: signPlsContractDigest(SK_SELLER, expectedContract.digest).signature,
      },
    });
    expect(joined).toMatchObject({
      ok: true,
      state: { state: "joined", recomputedAddress: GOLDEN_SPEND.multisigAddress },
    });
    if (!joined.ok) return;

    // Peer `escrow.tx_status` hint alone NEVER marks `funded_*`
    const hinted = reduceEscrowState(joined.state, {
      type: "wire",
      authorPeer: buyerPeer,
      frame: {
        t: "escrow",
        v: 1,
        op: "escrow.tx_status",
        id: contractId,
        ts: NOW + 5_000,
        utxos: [{ txid: "11".repeat(32), vout: 0, sats: 85_000, confirmations: 3 }],
      },
    });
    expect(hinted.ok && hinted.state.state).toBe("joined");
    if (!hinted.ok) return;

    // Independent chain verification advances `joined -> funded_mempool -> funded_confirmed`
    const mempool = reduceEscrowState(hinted.state, {
      type: "chain.funding_verified",
      at: NOW + 6_000,
      address: GOLDEN_SPEND.multisigAddress,
      utxos: [{ txid: "11".repeat(32), vout: 0, sats: 85_000, confirmations: 0 }],
    });
    expect(mempool.ok && mempool.state.state).toBe("funded_mempool");
    if (!mempool.ok) return;

    const confirmed = reduceEscrowState(mempool.state, {
      type: "chain.funding_verified",
      at: NOW + 36_000,
      address: GOLDEN_SPEND.multisigAddress,
      utxos: [{ txid: "11".repeat(32), vout: 0, sats: 85_000, confirmations: 1 }],
    });
    expect(confirmed.ok && confirmed.state.state).toBe("funded_confirmed");
    if (!confirmed.ok) return;

    // Cannot cancel once funded
    expect(
      reduceEscrowState(confirmed.state, {
        type: "wire",
        authorPeer: buyerPeer,
        frame: { t: "escrow", v: 1, op: "escrow.cancel", id: contractId, ts: NOW + 37_000 },
      }),
    ).toMatchObject({ ok: false, code: "invalid_transition" });

    // Buyer proposes cooperative release -> `settling`
    const releaseOutputs = [{ address: SELLER_PAYOUT, sats: 84_820 }];
    const releasePsbts = buildSignedEscrowPsbtMetadata({
      secretKey: SK_BUYER,
      derived: expectedContract.derived,
      utxos: confirmed.state.verifiedUtxos,
      outputs: releaseOutputs,
    });
    const cosignParsed = parseEscrowFrame(
      {
        t: "escrow",
        v: 1,
        op: "escrow.cosign",
        id: contractId,
        ts: NOW + 40_000,
        proposalId: "sp_release123456",
        intent: "release",
        maxFeePercent: 10,
        outputs: releaseOutputs,
        feeSats: 180,
        psbtsMetadata: releasePsbts,
      },
      NOW + 40_000,
    );
    expect(cosignParsed.ok).toBe(true);
    if (!cosignParsed.ok || cosignParsed.frame.op !== "escrow.cosign") return;

    const settling = reduceEscrowState(confirmed.state, {
      type: "wire",
      authorPeer: buyerPeer,
      frame: cosignParsed.frame,
    });
    expect(settling.ok && settling.state.state).toBe("settling");
    if (!settling.ok) return;

    // Dispute branch with content-addressed WISP 501/503 evidence
    const disputeParsed = parseEscrowFrame(
      {
        t: "escrow",
        v: 1,
        op: "escrow.dispute",
        id: contractId,
        ts: NOW + 41_000,
        openedBy: "seller",
        reason: "Buyer requested extra scope outside deal.txt",
        evidence: [{ fileId: "pf_evidence01", name: "spec-diff.txt", size: 2048, sha256: "ab".repeat(32) }],
      },
      NOW + 41_000,
    );
    expect(disputeParsed.ok).toBe(true);
    if (!disputeParsed.ok || disputeParsed.frame.op !== "escrow.dispute") return;

    const disputed = reduceEscrowState(settling.state, {
      type: "wire",
      authorPeer: sellerPeer,
      frame: disputeParsed.frame,
    });
    expect(disputed.ok && disputed.state.state).toBe("disputed");
    if (!disputed.ok) return;

    // A deposit that leaves the chain unspent takes the escrow out of funded and clears its proposals
    const lostAt = (state: typeof joined.state, at = NOW + 50_000) =>
      reduceEscrowState(state, { type: "chain.funding_lost", at, address: GOLDEN_SPEND.multisigAddress });
    for (const from of [mempool.state, confirmed.state, settling.state]) {
      const lost = lostAt(from);
      expect(lost).toMatchObject({ ok: true, state: { state: "joined", verifiedUtxos: [], confirmations: 0 } });
      if (lost.ok) expect(lost.state.activeProposal).toBeUndefined();
    }
    const lostInDispute = lostAt(disputed.state);
    expect(lostInDispute).toMatchObject({ ok: true, state: { state: "disputed", verifiedUtxos: [], confirmations: 0 } });
    expect(lostAt(joined.state)).toMatchObject({ ok: false, code: "invalid_transition" });
    expect(
      reduceEscrowState(confirmed.state, { type: "chain.funding_lost", at: NOW + 50_000, address: "tb1qwrong" }),
    ).toMatchObject({ ok: false, code: "address_mismatch" });

    // Chain-verified settlement reaches terminal `settled` and rejects further transitions
    const settled = reduceEscrowState(disputed.state, {
      type: "chain.settlement_verified",
      at: NOW + 70_000,
      settlementTxid: "44".repeat(32),
      resolution: "dispute_award",
      confirmations: 1,
    });
    expect(settled.ok && settled.state.state).toBe("settled");
    if (!settled.ok) return;

    expect(
      reduceEscrowState(settled.state, {
        type: "wire",
        authorPeer: buyerPeer,
        frame: { t: "escrow", v: 1, op: "escrow.cancel", id: contractId, ts: NOW + 80_000 },
      }),
    ).toMatchObject({ ok: false, code: "invalid_transition" });
  });

  it("validates WISP 405 kind='escrow' status cards and preserves older-client plain-text fallback", () => {
    const rawCard: EscrowCard = {
      kind: "escrow",
      id: contractId,
      title: "Landing page copy and SVG illustrations",
      state: "funded_confirmed",
      network: "mutinynet",
      collateralType: "taproot-v0",
      amountSats: 85_000,
      termsHash: TERMS_HASH,
      address: GOLDEN_SPEND.multisigAddress,
      roles: {
        buyer: { label: "Miguel", signed: true },
        seller: { label: "Ana", signed: true },
        arbitrator: { label: "Leo", signed: true },
      },
      fundingTxid: "7a".repeat(32),
      fundingVout: 0,
      confirmations: 2,
      minConfirmations: 1,
      links: [{ url: `https://mutinynet.com/tx/${"7a".repeat(32)}`, label: "Funding TX" }],
    };

    const checked = checkStatusCard(rawCard, NOW);
    expect(checked).toEqual({ card: rawCard });
    expect(readStatusCard(rawCard, NOW)).toEqual(rawCard);

    const text = statusCardText(rawCard);
    expect(text).toContain("🔒 Taproot Escrow · Landing page copy and SVG illustrations");
    expect(text).toContain("Locked (2/1 conf) · 85000 test sats · Mutinynet Signet");
    expect(text).toContain("Buyer: Miguel ✓ · Seller: Ana ✓ · Referee: Leo ✓");
    expect(text).not.toMatch(/[\u2013\u2014]/);

    // Shipped 1.0.1 reader drops unknown `kind: "escrow"` cleanly so older clients render `statusCardText`.
    expect(shipped101.readStatusCard(JSON.parse(JSON.stringify(rawCard)), NOW)).toBeUndefined();

    // Mainnet `bitcoin` or `bc1p...` cards are rejected by both `checkStatusCard` and `readStatusCard`.
    expect(readStatusCard({ ...rawCard, network: "bitcoin" }, NOW)).toBeUndefined();
    expect(checkStatusCard({ ...rawCard, network: "bitcoin" }, NOW)).toHaveProperty("error");
    expect(
      readStatusCard(
        { ...rawCard, address: "bc1p0nhum0qksu4ryzq7z03vgvf3hth0j4r8yhtgpcmma8ms704f97wqavynqy" },
        NOW,
      ),
    ).toBeUndefined();
    expect(readStatusCard({ ...rawCard, amountSats: 500 }, NOW)).toBeUndefined();

    // minConfirmations is 1 to 144 (`ESCROW_LIMITS.min/maxMinConfirmations`): outside it the reader drops the field
    // and the check names the same bound as before the constant.
    expect(ESCROW_LIMITS).toMatchObject({ minMinConfirmations: 1, maxMinConfirmations: 144 });
    expect(readStatusCard({ ...rawCard, minConfirmations: 144 }, NOW)).toMatchObject({ minConfirmations: 144 });
    for (const minConfirmations of [0, 145, 1.5]) {
      expect(readStatusCard({ ...rawCard, minConfirmations }, NOW)).not.toHaveProperty("minConfirmations");
      expect(checkStatusCard({ ...rawCard, minConfirmations }, NOW)).toEqual({ error: "minConfirmations is a whole number from 1 to 144" });
    }
  });

  it("gates dispute_award strictly to arbitrator, permits arbitrator fee-bumps in settling, and blocks client overwrite", () => {
    const buyerBind = signEscrowRoleBind(SK_BUYER, {
      contractId,
      role: "buyer",
      ghostlyPeerKey: buyerPeer,
      termsHash: TERMS_HASH,
    });
    const sellerBind = signEscrowRoleBind(SK_SELLER, {
      contractId,
      role: "seller",
      ghostlyPeerKey: sellerPeer,
      termsHash: TERMS_HASH,
    });
    const arbBind = signEscrowRoleBind(SK_ARB, {
      contractId,
      role: "arbitrator",
      ghostlyPeerKey: arbPeer,
      termsHash: TERMS_HASH,
    });
    const expectedContract = buildPlsUnsignedContract({
      buyerXonly: PK_BUYER,
      sellerXonly: PK_SELLER,
      arbitratorXonly: PK_ARB,
      termsHash: TERMS_HASH,
      amountSats: 85_000,
      network: "mutinynet",
    });

    const init = createEscrowMachineState(buyerPeer, {
      t: "escrow",
      v: 1,
      op: "escrow.propose",
      id: contractId,
      ts: NOW,
      title: "Arbitration fee-bump and lockout guard",
      network: "mutinynet",
      collateralType: "taproot-v0",
      amountSats: 85_000,
      sellerBondSats: 0,
      minConfirmations: 1,
      timelockBlocks: 0,
      termsHash: TERMS_HASH,
      quorum: 1,
      roles: {
        buyer: {
          peer: buyerPeer,
          xonly: buyerBind.xonly,
          payoutAddress: BUYER_PAYOUT,
          roleBindSig: buyerBind.roleBindSig,
        },
        seller: { peer: sellerPeer },
        arbitrator: { peer: arbPeer },
      },
    });
    if (!init.ok) throw new Error(init.reason);

    const s1 = reduceEscrowState(init.state, {
      type: "wire",
      authorPeer: sellerPeer,
      frame: {
        t: "escrow",
        v: 1,
        op: "escrow.join",
        id: contractId,
        ts: NOW + 1_000,
        role: "seller",
        xonly: sellerBind.xonly,
        payoutAddress: SELLER_PAYOUT,
        roleBindSig: sellerBind.roleBindSig,
      },
    });
    if (!s1.ok) throw new Error(s1.reason);
    const s2 = reduceEscrowState(s1.state, {
      type: "wire",
      authorPeer: arbPeer,
      frame: {
        t: "escrow",
        v: 1,
        op: "escrow.join",
        id: contractId,
        ts: NOW + 2_000,
        role: "arbitrator",
        xonly: arbBind.xonly,
        roleBindSig: arbBind.roleBindSig,
        recomputedAddress: GOLDEN_SPEND.multisigAddress,
        contractSig: signPlsContractDigest(SK_ARB, expectedContract.digest).signature,
      },
    });
    if (!s2.ok) throw new Error(s2.reason);
    const s3 = reduceEscrowState(s2.state, {
      type: "wire",
      authorPeer: buyerPeer,
      frame: {
        t: "escrow",
        v: 1,
        op: "escrow.join",
        id: contractId,
        ts: NOW + 3_000,
        role: "buyer",
        xonly: buyerBind.xonly,
        roleBindSig: buyerBind.roleBindSig,
        recomputedAddress: GOLDEN_SPEND.multisigAddress,
        contractSig: signPlsContractDigest(SK_BUYER, expectedContract.digest).signature,
      },
    });
    if (!s3.ok) throw new Error(s3.reason);
    const s4 = reduceEscrowState(s3.state, {
      type: "wire",
      authorPeer: sellerPeer,
      frame: {
        t: "escrow",
        v: 1,
        op: "escrow.join",
        id: contractId,
        ts: NOW + 4_000,
        role: "seller",
        xonly: sellerBind.xonly,
        roleBindSig: sellerBind.roleBindSig,
        recomputedAddress: GOLDEN_SPEND.multisigAddress,
        contractSig: signPlsContractDigest(SK_SELLER, expectedContract.digest).signature,
      },
    });
    if (!s4.ok) throw new Error(s4.reason);
    const confirmed = reduceEscrowState(s4.state, {
      type: "chain.funding_verified",
      at: NOW + 5_000,
      address: GOLDEN_SPEND.multisigAddress,
      utxos: [{ txid: "55".repeat(32), vout: 0, sats: 85_000, confirmations: 2 }],
    });
    if (!confirmed.ok) throw new Error(confirmed.reason);

    const makeCosign = (
      proposalId: string,
      intent: EscrowCosignFrame["intent"],
      feeSats: number,
      ts: number,
      signerSecret: Uint8Array = intent === "dispute_award" ? SK_ARB : SK_BUYER,
    ): EscrowCosignFrame => {
      const dest = intent === "refund" ? BUYER_PAYOUT : SELLER_PAYOUT;
      const outputs = [{ address: dest, sats: 85_000 - feeSats }];
      return {
        t: "escrow",
        v: 1,
        op: "escrow.cosign",
        id: contractId,
        ts,
        proposalId,
        intent,
        maxFeePercent: 10,
        outputs,
        feeSats,
        psbtsMetadata: buildSignedEscrowPsbtMetadata({
          secretKey: signerSecret,
          derived: expectedContract.derived,
          utxos: confirmed.state.verifiedUtxos,
          outputs,
        }),
      };
    };

    // Arbitrator cannot propose dispute_award before a dispute is opened
    expect(
      reduceEscrowState(confirmed.state, {
        type: "wire",
        authorPeer: arbPeer,
        frame: makeCosign("sp_early_arb01", "dispute_award", 200, NOW + 6_000),
      }),
    ).toMatchObject({ ok: false, code: "invalid_transition" });

    // Buyer proposes an un-co-signed release -> `settling`
    const clientProposed = reduceEscrowState(confirmed.state, {
      type: "wire",
      authorPeer: buyerPeer,
      frame: makeCosign("sp_client_rel01", "release", 200, NOW + 7_000),
    });
    expect(clientProposed.ok && clientProposed.state.state).toBe("settling");
    if (!clientProposed.ok) return;

    // Arbitrator still cannot arbitrate while in `settling` without a dispute
    expect(
      reduceEscrowState(clientProposed.state, {
        type: "wire",
        authorPeer: arbPeer,
        frame: makeCosign("sp_no_disp_arb", "dispute_award", 200, NOW + 8_000),
      }),
    ).toMatchObject({ ok: false, code: "invalid_transition" });

    // Seller opens dispute -> `disputed` (with old un-co-signed client proposal still on record)
    const disputed = reduceEscrowState(clientProposed.state, {
      type: "wire",
      authorPeer: sellerPeer,
      frame: {
        t: "escrow",
        v: 1,
        op: "escrow.dispute",
        id: contractId,
        ts: NOW + 9_000,
        openedBy: "seller",
        reason: "Counterparty proposed wrong payout split",
        evidence: [],
      },
    });
    expect(disputed.ok && disputed.state.state).toBe("disputed");
    if (!disputed.ok) return;

    // Buyer and Seller MUST NOT send `intent: "dispute_award"` even when disputed
    expect(
      reduceEscrowState(disputed.state, {
        type: "wire",
        authorPeer: buyerPeer,
        frame: makeCosign("sp_fake_award1", "dispute_award", 200, NOW + 10_000),
      }),
    ).toMatchObject({ ok: false, code: "invalid_transition" });
    expect(
      reduceEscrowState(disputed.state, {
        type: "wire",
        authorPeer: sellerPeer,
        frame: makeCosign("sp_fake_award2", "dispute_award", 200, NOW + 10_500),
      }),
    ).toMatchObject({ ok: false, code: "invalid_transition" });

    // Arbitrator MUST NOT send `intent: "release"` or `"refund"`
    expect(
      reduceEscrowState(disputed.state, {
        type: "wire",
        authorPeer: arbPeer,
        frame: makeCosign("sp_arb_rel_bad", "release", 200, NOW + 11_000),
      }),
    ).toMatchObject({ ok: false, code: "invalid_transition" });

    // Arbitrator `dispute_award` supersedes the un-co-signed client proposal and transitions to `settling`
    const arbRuling1 = reduceEscrowState(disputed.state, {
      type: "wire",
      authorPeer: arbPeer,
      frame: makeCosign("sp_arb_award01", "dispute_award", 220, NOW + 12_000),
    });
    expect(arbRuling1).toMatchObject({
      ok: true,
      state: {
        state: "settling",
        activeProposal: { proposalId: "sp_arb_award01", intent: "dispute_award", feeSats: 220 },
      },
    });
    if (!arbRuling1.ok) return;

    // Arbitrator CAN replace/fee-bump its active `dispute_award` while `state === "settling"` (no lockout!)
    const arbRuling2 = reduceEscrowState(arbRuling1.state, {
      type: "wire",
      authorPeer: arbPeer,
      frame: makeCosign("sp_arb_award02", "dispute_award", 450, NOW + 13_000),
    });
    expect(arbRuling2).toMatchObject({
      ok: true,
      state: {
        state: "settling",
        activeProposal: { proposalId: "sp_arb_award02", intent: "dispute_award", feeSats: 450 },
      },
    });
    if (!arbRuling2.ok) return;

    // Unilateral client `cosign` CANNOT overwrite the active arbitrator `dispute_award`
    expect(
      reduceEscrowState(arbRuling2.state, {
        type: "wire",
        authorPeer: buyerPeer,
        frame: makeCosign("sp_clobber_try", "refund", 300, NOW + 14_000),
      }),
    ).toMatchObject({ ok: false, code: "invalid_transition" });
  });

  it("strictly decodes payoutAddress and cosign outputs against Mainnet Base58, Regtest HRP, and malformed strings", () => {
    const mainnetP2pkh = "1A1zP1eP5QGefi2DMPTfTL5SLmv7DivfNa";
    const mainnetP2sh = "3J98t1WpEZ73CNmQviecrnyiWrnqRhWNLy";
    const regtestP2tr = derivePlsEscrowTaproot({
      buyerXonly: PK_BUYER,
      sellerXonly: PK_SELLER,
      arbitratorXonly: PK_ARB,
      termsHash: TERMS_HASH,
      amountSats: 10_000,
      network: "regtest",
    }).address;

    expect(validateEscrowPayoutAddress(mainnetP2pkh, "mutinynet")).toMatchObject({
      ok: false,
      code: "mainnet_disabled",
    });
    expect(validateEscrowPayoutAddress(mainnetP2sh, "signet")).toMatchObject({
      ok: false,
      code: "mainnet_disabled",
    });
    expect(validateEscrowPayoutAddress(regtestP2tr, "mutinynet")).toMatchObject({
      ok: false,
      code: "network_mismatch",
    });
    expect(validateEscrowPayoutAddress(GOLDEN_SPEND.destAddress, "regtest")).toMatchObject({
      ok: false,
      code: "network_mismatch",
    });
    expect(validateEscrowPayoutAddress("not_a_bitcoin_address_12345", "mutinynet")).toMatchObject({
      ok: false,
      code: "invalid_address",
    });
    expect(validateEscrowPayoutAddress(GOLDEN_SPEND.destAddress, "mutinynet")).toEqual({
      ok: true,
      address: GOLDEN_SPEND.destAddress,
    });

    const buyerBind = signEscrowRoleBind(SK_BUYER, {
      contractId,
      role: "buyer",
      ghostlyPeerKey: buyerPeer,
      termsHash: TERMS_HASH,
    });
    const basePropose = {
      t: "escrow" as const,
      v: 1 as const,
      op: "escrow.propose" as const,
      id: contractId,
      ts: NOW,
      title: "Payout validation test",
      network: "mutinynet" as const,
      collateralType: "taproot-v0" as const,
      amountSats: 20_000,
      sellerBondSats: 0,
      minConfirmations: 1,
      timelockBlocks: 0,
      termsHash: TERMS_HASH,
      quorum: 1 as const,
      roles: {
        buyer: {
          peer: buyerPeer,
          xonly: buyerBind.xonly,
          payoutAddress: BUYER_PAYOUT,
          roleBindSig: buyerBind.roleBindSig,
        },
        seller: { peer: sellerPeer },
        arbitrator: { peer: arbPeer },
      },
    };

    // `escrow.propose` takes minConfirmations 1 to 144, in the same words as before `ESCROW_LIMITS` named the bound
    for (const minConfirmations of [0, 145]) {
      expect(parseEscrowFrame({ ...basePropose, minConfirmations }, NOW)).toEqual({ ok: false, code: "invalid_frame", reason: "minConfirmations must be 1..144" });
    }
    expect(parseEscrowFrame({ ...basePropose, minConfirmations: 144 }, NOW)).not.toMatchObject({ reason: "minConfirmations must be 1..144" });

    // `escrow.propose` rejects Mainnet Base58, Regtest `bcrt1...` on Mutinynet, and malformed payoutAddress
    expect(
      parseEscrowFrame(
        { ...basePropose, roles: { ...basePropose.roles, seller: { peer: sellerPeer, payoutAddress: mainnetP2pkh } } },
        NOW,
      ),
    ).toMatchObject({ ok: false, code: "mainnet_disabled" });
    expect(
      parseEscrowFrame(
        { ...basePropose, roles: { ...basePropose.roles, seller: { peer: sellerPeer, payoutAddress: mainnetP2sh } } },
        NOW,
      ),
    ).toMatchObject({ ok: false, code: "mainnet_disabled" });
    expect(
      parseEscrowFrame(
        { ...basePropose, roles: { ...basePropose.roles, seller: { peer: sellerPeer, payoutAddress: regtestP2tr } } },
        NOW,
      ),
    ).toMatchObject({ ok: false, code: "network_mismatch" });
    expect(
      parseEscrowFrame(
        { ...basePropose, roles: { ...basePropose.roles, seller: { peer: sellerPeer, payoutAddress: "tb1pbadchecksum000000" } } },
        NOW,
      ),
    ).toMatchObject({ ok: false, code: "invalid_address" });

    // `escrow.join` rejects Mainnet Base58 at parse time and Regtest `bcrt1...` on Mutinynet at reduce time
    const sellerBind = signEscrowRoleBind(SK_SELLER, {
      contractId,
      role: "seller",
      ghostlyPeerKey: sellerPeer,
      termsHash: TERMS_HASH,
    });
    expect(
      parseEscrowFrame(
        {
          t: "escrow",
          v: 1,
          op: "escrow.join",
          id: contractId,
          ts: NOW,
          role: "seller",
          xonly: sellerBind.xonly,
          payoutAddress: mainnetP2pkh,
          roleBindSig: sellerBind.roleBindSig,
        },
        NOW,
      ),
    ).toMatchObject({ ok: false, code: "mainnet_disabled" });

    const init = createEscrowMachineState(buyerPeer, basePropose);
    if (!init.ok) throw new Error(init.reason);
    expect(
      reduceEscrowState(init.state, {
        type: "wire",
        authorPeer: sellerPeer,
        frame: {
          t: "escrow",
          v: 1,
          op: "escrow.join",
          id: contractId,
          ts: NOW + 1_000,
          role: "seller",
          xonly: sellerBind.xonly,
          payoutAddress: regtestP2tr,
          roleBindSig: sellerBind.roleBindSig,
        },
      }),
    ).toMatchObject({ ok: false, code: "network_mismatch" });

    // `escrow.cosign` also rejects Mainnet Base58 output addresses up front
    expect(
      parseEscrowFrame(
        {
          t: "escrow",
          v: 1,
          op: "escrow.cosign",
          id: contractId,
          ts: NOW,
          proposalId: "sp_base58test01",
          intent: "release",
          feeSats: 200,
          outputs: [{ address: mainnetP2sh, sats: 19_800 }],
          psbtsMetadata: [{ psbtHex: "70736274ff0100000000", pubkeys: [`02${PK_BUYER}`, `02${PK_SELLER}`] }],
        },
        NOW,
      ),
    ).toMatchObject({ ok: false, code: "mainnet_disabled" });
  });
});

describe("WISP 208 signed pls-market/1 arbitrator and offer marketplace codec", () => {
  const arbZ32Peer = toZ32(new Uint8Array(32).fill(7));
  const sellerZ32Peer = toZ32(new Uint8Array(32).fill(9));

  it("signs, verifies, formats, and parses fenced pls-market/1 listings and rejects tampering", () => {
    const arbListing = signPlsMarketListing(SK_ARB, {
      id: "pls-arb_rust_sec",
      listingType: "arbitrator",
      title: "Rust & Bitcoin Taproot Arbitrator",
      summary: "24h turnaround on protocol and frontend bounties (1% fee)",
      description: "Experienced auditor for TypeScript, Rust, and BIP-340/341/342 disputes.\nEvidence via WISP 501/503.",
      priceSats: 1_500,
      status: "active",
      ghostlyPeer: arbZ32Peer,
      createdAt: 1_795_900_100,
    });

    expect(arbListing.kind).toBe(PLS_MARKET_KIND);
    expect(arbListing.authorXonly).toBe(PK_ARB);
    expect(arbListing.sig).toMatch(/^[0-9a-f]{128}$/);
    // Unbound ghostlyPeer is rejected by default unless senderPeer matches or allowUnboundSender is explicitly set.
    expect(verifyPlsMarketListing(arbListing)).toBe(false);
    expect(verifyPlsMarketListing(arbListing, { senderPeer: arbZ32Peer })).toBe(true);
    expect(verifyPlsMarketListing(arbListing, { allowUnboundSender: true })).toBe(true);

    // Digest changes whenever title, summary, description, priceSats, status, or ghostlyPeer changes
    const d1 = computePlsMarketListingDigest(arbListing);
    const d2 = computePlsMarketListingDigest({ ...arbListing, priceSats: null });
    expect(d1).not.toEqual(d2);

    // Tampering with any signed field invalidates BIP-340 verification
    expect(verifyPlsMarketListing({ ...arbListing, title: "Tampered Title" }, { senderPeer: arbZ32Peer })).toBe(false);
    expect(verifyPlsMarketListing({ ...arbListing, priceSats: 0 }, { senderPeer: arbZ32Peer })).toBe(false);
    expect(verifyPlsMarketListing({ ...arbListing, authorXonly: PK_BUYER }, { senderPeer: arbZ32Peer })).toBe(false);
    expect(verifyPlsMarketListing({ ...arbListing, ghostlyPeer: sellerZ32Peer }, { senderPeer: sellerZ32Peer })).toBe(false);
    expect(verifyPlsMarketListing({ ...arbListing, ghostlyPeer: "not-a-valid-52-char-z32-key" }, { allowUnboundSender: true })).toBe(false);

    // Fenced ```pls-market block round-trip inside chat/group prose
    const fenced = formatPlsMarketBlock(arbListing);
    const chatMessage = `Available to arbitrate Signet escrows this week:\n\n${fenced}\n\nDM or mention to invite.`;
    expect(parsePlsMarketBlock(chatMessage)).toMatchObject({ ok: false, code: "invalid_signature" });
    const parsed = parsePlsMarketBlock(chatMessage, { senderPeer: arbZ32Peer });
    expect(parsed).toEqual({ ok: true, listing: arbListing });

    // Rejects tampered block, missing fence, unclosed fence (in linear O(n) time without ReDoS), or multiple fences
    const tamperedFence = fenced.replace("1500", "999999");
    expect(parsePlsMarketBlock(tamperedFence, { senderPeer: arbZ32Peer })).toMatchObject({ ok: false, code: "invalid_signature" });
    expect(parsePlsMarketBlock("plain chat message with no listing")).toMatchObject({ ok: false, code: "invalid_frame" });
    expect(parsePlsMarketBlock(`\`\`\`pls-market\n${"\t".repeat(20_000)}`)).toMatchObject({ ok: false, code: "invalid_frame" });
    expect(parsePlsMarketBlock(`${fenced}\n${fenced}`)).toMatchObject({ ok: false, code: "invalid_frame" });

    // Rejects invalid id, bidi override characters, or wrong secret key / authorXonly pairing
    expect(() =>
      signPlsMarketListing(SK_ARB, {
        id: "bad_prefix",
        listingType: "offer",
        title: "Invalid ID",
        summary: "",
        description: "",
        status: "active",
        createdAt: 1_796_040_100,
      }),
    ).toThrow(PlsEscrowError);
    expect(() =>
      signPlsMarketListing(SK_ARB, {
        id: "pls-bidi-test",
        listingType: "offer",
        title: "Spoofed \u202eeltiT",
        summary: "",
        description: "",
        status: "active",
        createdAt: 1_796_040_100,
      }),
    ).toThrow(PlsEscrowError);
    expect(() =>
      signPlsMarketListing(SK_ARB, {
        id: "pls-key-mismatch",
        listingType: "offer",
        title: "Key mismatch",
        summary: "",
        description: "",
        status: "active",
        authorXonly: PK_BUYER,
        createdAt: 1_796_040_100,
      }),
    ).toThrow(PlsEscrowError);
  });

  it("reduces marketplace listings commutatively by authorXonly:id, keeping newest createdAt and honoring closes", () => {
    const v1 = signPlsMarketListing(SK_SELLER, {
      id: "pls-offer-ui",
      listingType: "offer",
      title: "Svelte + React UI polish",
      summary: "Early price",
      description: "Responsive cards and a11y audit.",
      priceSats: 50_000,
      status: "active",
      ghostlyPeer: sellerZ32Peer,
      createdAt: 1_795_900_010,
    });
    const v2Updated = signPlsMarketListing(SK_SELLER, {
      id: "pls-offer-ui",
      listingType: "offer",
      title: "Svelte + React UI polish (v2)",
      summary: "Updated rate",
      description: "Responsive cards, dark mode, and Playwright tests.",
      priceSats: 65_000,
      status: "active",
      ghostlyPeer: sellerZ32Peer,
      createdAt: 1_795_900_050,
    });
    // Distinct author using the exact same local `id` does NOT collide with seller's listing
    const otherAuthorSameId = signPlsMarketListing(SK_BUYER, {
      id: "pls-offer-ui",
      listingType: "request",
      title: "Need CLI integration tests",
      summary: "Free / negotiable",
      description: "Looking for Signet test suite coverage.",
      priceSats: null,
      status: "active",
      createdAt: 1_795_900_030,
    });
    // Listing closed in the exact same Unix second as its open (`createdAt = 1_795_900_020`) stays closed in any gossip order
    const ephemeralOpen = signPlsMarketListing(SK_ARB, {
      id: "pls-temp-slot",
      listingType: "arbitrator",
      title: "Weekend arbitration slot",
      summary: "",
      description: "",
      status: "active",
      createdAt: 1_795_900_020,
    });
    const ephemeralClose = signPlsMarketListing(SK_ARB, {
      id: "pls-temp-slot",
      listingType: "arbitrator",
      title: "Weekend arbitration slot",
      summary: "",
      description: "",
      status: "closed",
      createdAt: 1_795_900_020,
    });

    const forged = { ...v2Updated, priceSats: 1_000 };

    const reducedForward = reducePlsMarketListings([
      { senderPeer: sellerZ32Peer, content: formatPlsMarketBlock(v1) },
      { senderPeer: sellerZ32Peer, listing: forged },
      "```pls-market\n{not-json}\n```",
      { senderPeer: sellerZ32Peer, listing: v2Updated },
      otherAuthorSameId,
      ephemeralOpen,
      ephemeralClose,
    ]);
    const reducedReverse = reducePlsMarketListings([
      ephemeralClose,
      ephemeralOpen,
      otherAuthorSameId,
      { senderPeer: sellerZ32Peer, listing: v2Updated },
      { senderPeer: sellerZ32Peer, listing: forged },
      { senderPeer: sellerZ32Peer, listing: v1 },
    ]);

    expect(reducedForward).toEqual([v2Updated, otherAuthorSameId]);
    expect(reducedReverse).toEqual(reducedForward);
  });
});

describe("Round 3 cryptographic and protocol review regressions (#9329)", () => {
  const contractId = "esc_r3hardened9329a";
  const buyerPeer = "peer_buyer_r3";
  const sellerPeer = "peer_seller_r3";
  const arbPeer = "peer_arb_r3";

  function bootstrapJoinedAndConfirmed(opts?: {
    amountSats?: number;
    minConfirmations?: number;
    initialConfirmations?: number;
    txid?: string;
  }): {
    joined: EscrowMachineState;
    funded: EscrowMachineState;
    derived: ReturnType<typeof derivePlsEscrowTaproot>;
  } {
    const amountSats = opts?.amountSats ?? 85_000;
    const minConfirmations = opts?.minConfirmations ?? 1;
    const initialConfirmations = opts?.initialConfirmations ?? 2;
    const txid = opts?.txid ?? "0102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f20";

    const buyerBind = signEscrowRoleBind(SK_BUYER, {
      contractId,
      role: "buyer",
      ghostlyPeerKey: buyerPeer,
      termsHash: TERMS_HASH,
    });
    const sellerBind = signEscrowRoleBind(SK_SELLER, {
      contractId,
      role: "seller",
      ghostlyPeerKey: sellerPeer,
      termsHash: TERMS_HASH,
    });
    const arbBind = signEscrowRoleBind(SK_ARB, {
      contractId,
      role: "arbitrator",
      ghostlyPeerKey: arbPeer,
      termsHash: TERMS_HASH,
    });
    const built = buildPlsUnsignedContract({
      buyerXonly: PK_BUYER,
      sellerXonly: PK_SELLER,
      arbitratorXonly: PK_ARB,
      termsHash: TERMS_HASH,
      amountSats,
      network: "mutinynet",
    });

    const init = createEscrowMachineState(buyerPeer, {
      t: "escrow",
      v: 1,
      op: "escrow.propose",
      id: contractId,
      ts: NOW,
      title: "Round 3 verification fixture",
      network: "mutinynet",
      collateralType: "taproot-v0",
      amountSats,
      sellerBondSats: 0,
      minConfirmations,
      timelockBlocks: 0,
      termsHash: TERMS_HASH,
      quorum: 1,
      roles: {
        buyer: {
          peer: buyerPeer,
          xonly: buyerBind.xonly,
          payoutAddress: BUYER_PAYOUT,
          roleBindSig: buyerBind.roleBindSig,
        },
        seller: { peer: sellerPeer },
        arbitrator: { peer: arbPeer },
      },
    });
    if (!init.ok) throw new Error(init.reason);

    const j1 = reduceEscrowState(init.state, {
      type: "wire",
      authorPeer: sellerPeer,
      frame: {
        t: "escrow",
        v: 1,
        op: "escrow.join",
        id: contractId,
        ts: NOW + 1_000,
        role: "seller",
        xonly: sellerBind.xonly,
        payoutAddress: SELLER_PAYOUT,
        roleBindSig: sellerBind.roleBindSig,
      },
    });
    if (!j1.ok) throw new Error(j1.reason);

    const j2 = reduceEscrowState(j1.state, {
      type: "wire",
      authorPeer: arbPeer,
      frame: {
        t: "escrow",
        v: 1,
        op: "escrow.join",
        id: contractId,
        ts: NOW + 2_000,
        role: "arbitrator",
        xonly: arbBind.xonly,
        roleBindSig: arbBind.roleBindSig,
        recomputedAddress: built.derived.address,
        contractSig: signPlsContractDigest(SK_ARB, built.digest).signature,
      },
    });
    if (!j2.ok) throw new Error(j2.reason);

    const j3 = reduceEscrowState(j2.state, {
      type: "wire",
      authorPeer: buyerPeer,
      frame: {
        t: "escrow",
        v: 1,
        op: "escrow.join",
        id: contractId,
        ts: NOW + 3_000,
        role: "buyer",
        xonly: buyerBind.xonly,
        roleBindSig: buyerBind.roleBindSig,
        recomputedAddress: built.derived.address,
        contractSig: signPlsContractDigest(SK_BUYER, built.digest).signature,
      },
    });
    if (!j3.ok) throw new Error(j3.reason);

    const joinedRes = reduceEscrowState(j3.state, {
      type: "wire",
      authorPeer: sellerPeer,
      frame: {
        t: "escrow",
        v: 1,
        op: "escrow.join",
        id: contractId,
        ts: NOW + 4_000,
        role: "seller",
        xonly: sellerBind.xonly,
        roleBindSig: sellerBind.roleBindSig,
        recomputedAddress: built.derived.address,
        contractSig: signPlsContractDigest(SK_SELLER, built.digest).signature,
      },
    });
    if (!joinedRes.ok) throw new Error(joinedRes.reason);

    const fundedRes = reduceEscrowState(joinedRes.state, {
      type: "chain.funding_verified",
      at: NOW + 5_000,
      address: built.derived.address,
      utxos: [{ txid, vout: 0, sats: amountSats, confirmations: initialConfirmations }],
    });
    if (!fundedRes.ok) throw new Error(fundedRes.reason);

    return { joined: joinedRes.state, funded: fundedRes.state, derived: built.derived };
  }

  it("#1 clamps proposer maxFeePercent to local policy cap and cryptographically verifies every PSBT", () => {
    const { funded, derived } = bootstrapJoinedAndConfirmed();

    // 1a. Peer sends maxFeePercent: 100 burning 90% of collateral (76,500 / 85,000 sats) -> refused by local 10% cap!
    const burnOutputs = [{ address: SELLER_PAYOUT, sats: 8_500 }];
    const burnPsbts = buildSignedEscrowPsbtMetadata({
      secretKey: SK_BUYER,
      derived,
      utxos: funded.verifiedUtxos,
      outputs: burnOutputs,
    });
    expect(
      reduceEscrowState(funded, {
        type: "wire",
        authorPeer: buyerPeer,
        frame: {
          t: "escrow",
          v: 1,
          op: "escrow.cosign",
          id: contractId,
          ts: NOW + 10_000,
          proposalId: "sp_burn90pct001",
          intent: "release",
          maxFeePercent: 100,
          outputs: burnOutputs,
          feeSats: 76_500,
          psbtsMetadata: burnPsbts,
        },
      }),
    ).toMatchObject({ ok: false, code: "fee_above_cap" });

    // Caller-supplied local policy cap override works only when explicitly granted in options.
    const honestOutputs = [{ address: SELLER_PAYOUT, sats: 84_800 }];
    const honestPsbts = buildSignedEscrowPsbtMetadata({
      secretKey: SK_BUYER,
      derived,
      utxos: funded.verifiedUtxos,
      outputs: honestOutputs,
    });

    // 1b. Unparseable dummy PSBT hex ("00".repeat(10)) is refused.
    expect(
      reduceEscrowState(funded, {
        type: "wire",
        authorPeer: buyerPeer,
        frame: {
          t: "escrow",
          v: 1,
          op: "escrow.cosign",
          id: contractId,
          ts: NOW + 11_000,
          proposalId: "sp_dummypsbt001",
          intent: "release",
          maxFeePercent: 10,
          outputs: honestOutputs,
          feeSats: 200,
          psbtsMetadata: [{ psbtHex: "00".repeat(10), pubkeys: [`02${PK_BUYER}`, `02${PK_SELLER}`] }],
        },
      }),
    ).toMatchObject({ ok: false, code: "invalid_psbt_or_tx" });

    // 1c. PSBT whose actual outputs pay BUYER_PAYOUT while frame.outputs claims SELLER_PAYOUT is refused.
    const baitSwitchPsbts = buildSignedEscrowPsbtMetadata({
      secretKey: SK_BUYER,
      derived,
      utxos: funded.verifiedUtxos,
      outputs: [{ address: BUYER_PAYOUT, sats: 84_800 }],
    });
    expect(
      reduceEscrowState(funded, {
        type: "wire",
        authorPeer: buyerPeer,
        frame: {
          t: "escrow",
          v: 1,
          op: "escrow.cosign",
          id: contractId,
          ts: NOW + 12_000,
          proposalId: "sp_baitswitch01",
          intent: "release",
          maxFeePercent: 10,
          outputs: honestOutputs,
          feeSats: 200,
          psbtsMetadata: baitSwitchPsbts,
        },
      }),
    ).toMatchObject({ ok: false, code: "mismatched_outputs" });

    // 1d. Candidate PSBTs carrying mismatched lockTime values across leaves are refused.
    const lock0 = buildSignedEscrowPsbtMetadata({
      secretKey: SK_BUYER,
      derived,
      utxos: funded.verifiedUtxos,
      outputs: honestOutputs,
      lockTime: 0,
      leafKinds: ["cooperative"],
    });
    const lock500 = buildSignedEscrowPsbtMetadata({
      secretKey: SK_BUYER,
      derived,
      utxos: funded.verifiedUtxos,
      outputs: honestOutputs,
      lockTime: 500,
      leafKinds: ["buyer_dispute"],
    });
    expect(
      reduceEscrowState(funded, {
        type: "wire",
        authorPeer: buyerPeer,
        frame: {
          t: "escrow",
          v: 1,
          op: "escrow.cosign",
          id: contractId,
          ts: NOW + 13_000,
          proposalId: "sp_lockmismatch",
          intent: "release",
          maxFeePercent: 10,
          outputs: honestOutputs,
          feeSats: 200,
          psbtsMetadata: [...lock0, ...lock500],
        },
      }),
    ).toMatchObject({ ok: false, code: "mismatched_outputs" });

    // 1e. PSBT spending an unverified/foreign UTXO outpoint is refused.
    const wrongUtxoPsbts = buildSignedEscrowPsbtMetadata({
      secretKey: SK_BUYER,
      derived,
      utxos: [{ txid: "ff".repeat(32), vout: 0, sats: 85_000, scriptPubKeyHex: derived.scriptPubKeyHex }],
      outputs: honestOutputs,
    });
    expect(
      reduceEscrowState(funded, {
        type: "wire",
        authorPeer: buyerPeer,
        frame: {
          t: "escrow",
          v: 1,
          op: "escrow.cosign",
          id: contractId,
          ts: NOW + 14_000,
          proposalId: "sp_foreignutxo1",
          intent: "release",
          maxFeePercent: 10,
          outputs: honestOutputs,
          feeSats: 200,
          psbtsMetadata: wrongUtxoPsbts,
        },
      }),
    ).toMatchObject({ ok: false, code: "foreign_utxo" });

    // 1f. PSBT with tampered pubkeys metadata or signed by seller while claimed by buyer is refused.
    expect(
      reduceEscrowState(funded, {
        type: "wire",
        authorPeer: buyerPeer,
        frame: {
          t: "escrow",
          v: 1,
          op: "escrow.cosign",
          id: contractId,
          ts: NOW + 15_000,
          proposalId: "sp_wrongpks0001",
          intent: "release",
          maxFeePercent: 10,
          outputs: honestOutputs,
          feeSats: 200,
          psbtsMetadata: [{ psbtHex: honestPsbts[0]!.psbtHex, pubkeys: [`02${PK_SELLER}`, `02${PK_BUYER}`] }],
        },
      }),
    ).toMatchObject({ ok: false, code: "invalid_psbt_or_tx" });

    const sellerSignedCoop = buildSignedEscrowPsbtMetadata({
      secretKey: SK_SELLER,
      derived,
      utxos: funded.verifiedUtxos,
      outputs: honestOutputs,
      leafKinds: ["cooperative"],
    });
    expect(
      reduceEscrowState(funded, {
        type: "wire",
        authorPeer: buyerPeer,
        frame: {
          t: "escrow",
          v: 1,
          op: "escrow.cosign",
          id: contractId,
          ts: NOW + 16_000,
          proposalId: "sp_missingsig01",
          intent: "release",
          maxFeePercent: 10,
          outputs: honestOutputs,
          feeSats: 200,
          psbtsMetadata: sellerSignedCoop,
        },
      }),
    ).toMatchObject({ ok: false, code: "invalid_signature" });

    // Unsigned PSBT (no tap_script_sigs) is refused.
    const decodedHonest = decodeEscrowPsbt(honestPsbts[0]!.psbtHex);
    expect(decodedHonest.ok).toBe(true);
    if (decodedHonest.ok) {
      const unsignedPsbtHex = toHex(
        encodeEscrowPsbt({
          tx: decodedHonest.psbt.tx,
          witnessUtxos: decodedHonest.psbt.inputs.map((i) => i.witnessUtxo),
          leaf: derived.leaves[0]!,
        }),
      );
      expect(
        reduceEscrowState(funded, {
          type: "wire",
          authorPeer: buyerPeer,
          frame: {
            t: "escrow",
            v: 1,
            op: "escrow.cosign",
            id: contractId,
            ts: NOW + 16_500,
            proposalId: "sp_unsigned0001",
            intent: "release",
            maxFeePercent: 10,
            outputs: honestOutputs,
            feeSats: 200,
            psbtsMetadata: [{ psbtHex: unsignedPsbtHex, pubkeys: [`02${PK_BUYER}`, `02${PK_SELLER}`] }],
          },
        }),
      ).toMatchObject({ ok: false, code: "invalid_signature" });
    }
  });

  it("#2 binds spend outputs strictly to intent and bound buyer/seller payoutAddresses by scriptPubKey bytes", () => {
    const { funded, derived } = bootstrapJoinedAndConfirmed();

    // Release paying outsider or buyer instead of seller is refused with mismatched_outputs.
    for (const [idx, badDest] of [OUTSIDER_PAYOUT, BUYER_PAYOUT].entries()) {
      const outs = [{ address: badDest, sats: 84_800 }];
      expect(
        reduceEscrowState(funded, {
          type: "wire",
          authorPeer: buyerPeer,
          frame: {
            t: "escrow",
            v: 1,
            op: "escrow.cosign",
            id: contractId,
            ts: NOW + 10_000 + idx,
            proposalId: `sp_badrel00000${idx}`,
            intent: "release",
            maxFeePercent: 10,
            outputs: outs,
            feeSats: 200,
            psbtsMetadata: buildSignedEscrowPsbtMetadata({
              secretKey: SK_BUYER,
              derived,
              utxos: funded.verifiedUtxos,
              outputs: outs,
            }),
          },
        }),
      ).toMatchObject({ ok: false, code: "mismatched_outputs" });
    }

    // Refund paying seller or outsider instead of buyer is refused with mismatched_outputs.
    for (const [idx, badDest] of [OUTSIDER_PAYOUT, SELLER_PAYOUT].entries()) {
      const outs = [{ address: badDest, sats: 84_800 }];
      expect(
        reduceEscrowState(funded, {
          type: "wire",
          authorPeer: sellerPeer,
          frame: {
            t: "escrow",
            v: 1,
            op: "escrow.cosign",
            id: contractId,
            ts: NOW + 11_000 + idx,
            proposalId: `sp_badref00000${idx}`,
            intent: "refund",
            maxFeePercent: 10,
            outputs: outs,
            feeSats: 200,
            psbtsMetadata: buildSignedEscrowPsbtMetadata({
              secretKey: SK_SELLER,
              derived,
              utxos: funded.verifiedUtxos,
              outputs: outs,
            }),
          },
        }),
      ).toMatchObject({ ok: false, code: "mismatched_outputs" });
    }

    // Uppercase Bech32m address with identical scriptPubKey bytes matches SELLER_PAYOUT on release.
    const upperSellerOuts = [{ address: SELLER_PAYOUT.toUpperCase(), sats: 84_800 }];
    expect(
      reduceEscrowState(funded, {
        type: "wire",
        authorPeer: buyerPeer,
        frame: {
          t: "escrow",
          v: 1,
          op: "escrow.cosign",
          id: contractId,
          ts: NOW + 12_000,
          proposalId: "sp_upperspk0001",
          intent: "release",
          maxFeePercent: 10,
          outputs: upperSellerOuts,
          feeSats: 200,
          psbtsMetadata: buildSignedEscrowPsbtMetadata({
            secretKey: SK_BUYER,
            derived,
            utxos: funded.verifiedUtxos,
            outputs: upperSellerOuts,
          }),
        },
      }),
    ).toMatchObject({ ok: true, state: { state: "settling" } });

    // In dispute, arbitrator dispute_award paying a non-party is refused, while a buyer+seller split succeeds.
    const disp = reduceEscrowState(funded, {
      type: "wire",
      authorPeer: buyerPeer,
      frame: {
        t: "escrow",
        v: 1,
        op: "escrow.dispute",
        id: contractId,
        ts: NOW + 13_000,
        openedBy: "buyer",
        reason: "Partial milestone completed",
        evidence: [],
      },
    });
    if (!disp.ok) throw new Error(disp.reason);

    const outsiderAwardOuts = [{ address: OUTSIDER_PAYOUT, sats: 84_800 }];
    expect(
      reduceEscrowState(disp.state, {
        type: "wire",
        authorPeer: arbPeer,
        frame: {
          t: "escrow",
          v: 1,
          op: "escrow.cosign",
          id: contractId,
          ts: NOW + 14_000,
          proposalId: "sp_arboutsider1",
          intent: "dispute_award",
          maxFeePercent: 10,
          outputs: outsiderAwardOuts,
          feeSats: 200,
          psbtsMetadata: buildSignedEscrowPsbtMetadata({
            secretKey: SK_ARB,
            derived,
            utxos: funded.verifiedUtxos,
            outputs: outsiderAwardOuts,
          }),
        },
      }),
    ).toMatchObject({ ok: false, code: "mismatched_outputs" });

    const splitOuts = [
      { address: BUYER_PAYOUT, sats: 42_400 },
      { address: SELLER_PAYOUT, sats: 42_350 },
    ];
    expect(
      reduceEscrowState(disp.state, {
        type: "wire",
        authorPeer: arbPeer,
        frame: {
          t: "escrow",
          v: 1,
          op: "escrow.cosign",
          id: contractId,
          ts: NOW + 15_000,
          proposalId: "sp_arbsplit0001",
          intent: "dispute_award",
          maxFeePercent: 10,
          outputs: splitOuts,
          feeSats: 250,
          psbtsMetadata: buildSignedEscrowPsbtMetadata({
            secretKey: SK_ARB,
            derived,
            utxos: funded.verifiedUtxos,
            outputs: splitOuts,
          }),
        },
      }),
    ).toMatchObject({ ok: true, state: { state: "settling" } });
  });

  it("#3 allows buyer and seller to settle cooperatively after re-disputing an arbitrator dispute_award", () => {
    const { funded, derived } = bootstrapJoinedAndConfirmed();

    const d1 = reduceEscrowState(funded, {
      type: "wire",
      authorPeer: buyerPeer,
      frame: {
        t: "escrow",
        v: 1,
        op: "escrow.dispute",
        id: contractId,
        ts: NOW + 10_000,
        openedBy: "buyer",
        reason: "Initial disagreement",
        evidence: [],
      },
    });
    if (!d1.ok) throw new Error(d1.reason);

    const awardOuts = [{ address: BUYER_PAYOUT, sats: 84_800 }];
    const afterAward = reduceEscrowState(d1.state, {
      type: "wire",
      authorPeer: arbPeer,
      frame: {
        t: "escrow",
        v: 1,
        op: "escrow.cosign",
        id: contractId,
        ts: NOW + 11_000,
        proposalId: "sp_awardbuyer01",
        intent: "dispute_award",
        maxFeePercent: 10,
        outputs: awardOuts,
        feeSats: 200,
        psbtsMetadata: buildSignedEscrowPsbtMetadata({
          secretKey: SK_ARB,
          derived,
          utxos: funded.verifiedUtxos,
          outputs: awardOuts,
        }),
      },
    });
    expect(afterAward.ok && afterAward.state.state).toBe("settling");
    if (!afterAward.ok) return;

    // Seller disputes again -> state returns to `disputed`
    const d2 = reduceEscrowState(afterAward.state, {
      type: "wire",
      authorPeer: sellerPeer,
      frame: {
        t: "escrow",
        v: 1,
        op: "escrow.dispute",
        id: contractId,
        ts: NOW + 12_000,
        openedBy: "seller",
        reason: "Delivered fix, agreed with buyer to settle cooperatively",
        evidence: [],
      },
    });
    expect(d2.ok && d2.state.state).toBe("disputed");
    if (!d2.ok) return;

    // Buyer can now propose a cooperative release without permanent lockout!
    const coopOuts = [{ address: SELLER_PAYOUT, sats: 84_800 }];
    const coopRelease = reduceEscrowState(d2.state, {
      type: "wire",
      authorPeer: buyerPeer,
      frame: {
        t: "escrow",
        v: 1,
        op: "escrow.cosign",
        id: contractId,
        ts: NOW + 13_000,
        proposalId: "sp_cooprecover1",
        intent: "release",
        maxFeePercent: 10,
        outputs: coopOuts,
        feeSats: 200,
        psbtsMetadata: buildSignedEscrowPsbtMetadata({
          secretKey: SK_BUYER,
          derived,
          utxos: funded.verifiedUtxos,
          outputs: coopOuts,
        }),
      },
    });
    expect(coopRelease).toMatchObject({
      ok: true,
      state: {
        state: "disputed",
        activeProposal: { proposalId: "sp_cooprecover1", intent: "release" },
        clientProposal: { proposalId: "sp_cooprecover1", intent: "release" },
        arbitratorProposal: { proposalId: "sp_awardbuyer01", intent: "dispute_award" },
      },
    });
  });

  it("#4 refuses replayed/older cosign and dispute frames and forbids reusing proposalId with different contents", () => {
    const { funded, derived } = bootstrapJoinedAndConfirmed();

    const out1 = [{ address: SELLER_PAYOUT, sats: 84_800 }];
    const buyerFrame10: EscrowCosignFrame = {
      t: "escrow",
      v: 1,
      op: "escrow.cosign",
      id: contractId,
      ts: NOW + 10_000,
      proposalId: "sp_aaaaaaaa1",
      intent: "release",
      maxFeePercent: 10,
      outputs: out1,
      feeSats: 200,
      psbtsMetadata: buildSignedEscrowPsbtMetadata({
        secretKey: SK_BUYER,
        derived,
        utxos: funded.verifiedUtxos,
        outputs: out1,
      }),
    };
    const out2 = [{ address: BUYER_PAYOUT, sats: 84_750 }];
    const sellerFrame20: EscrowCosignFrame = {
      t: "escrow",
      v: 1,
      op: "escrow.cosign",
      id: contractId,
      ts: NOW + 20_000,
      proposalId: "sp_bbbbbbbb1",
      intent: "refund",
      maxFeePercent: 10,
      outputs: out2,
      feeSats: 250,
      psbtsMetadata: buildSignedEscrowPsbtMetadata({
        secretKey: SK_SELLER,
        derived,
        utxos: funded.verifiedUtxos,
        outputs: out2,
      }),
    };

    const s10 = reduceEscrowState(funded, { type: "wire", authorPeer: buyerPeer, frame: buyerFrame10 });
    if (!s10.ok) throw new Error(s10.reason);
    const s20 = reduceEscrowState(s10.state, { type: "wire", authorPeer: sellerPeer, frame: sellerFrame20 });
    if (!s20.ok) throw new Error(s20.reason);
    expect(s20.state.activeProposal?.proposalId).toBe("sp_bbbbbbbb1");

    // Replaying buyer's ts +10 frame is refused; activeProposal remains sp_bbbbbbbb1.
    expect(
      reduceEscrowState(s20.state, { type: "wire", authorPeer: buyerPeer, frame: buyerFrame10 }),
    ).toMatchObject({ ok: false, code: "invalid_transition" });

    // A delayed frame at ts +15 (< activeProposal.ts +20) from buyer is also refused.
    expect(
      reduceEscrowState(s20.state, {
        type: "wire",
        authorPeer: buyerPeer,
        frame: { ...buyerFrame10, proposalId: "sp_cccccccc1", ts: NOW + 15_000 },
      }),
    ).toMatchObject({ ok: false, code: "invalid_transition" });

    // Reusing `sp_bbbbbbbb1` at a newer ts +25 with different outputs/fee is refused.
    const outMutated = [{ address: SELLER_PAYOUT, sats: 84_700 }];
    expect(
      reduceEscrowState(s20.state, {
        type: "wire",
        authorPeer: buyerPeer,
        frame: {
          t: "escrow",
          v: 1,
          op: "escrow.cosign",
          id: contractId,
          ts: NOW + 25_000,
          proposalId: "sp_bbbbbbbb1",
          intent: "release",
          maxFeePercent: 10,
          outputs: outMutated,
          feeSats: 300,
          psbtsMetadata: buildSignedEscrowPsbtMetadata({
            secretKey: SK_BUYER,
            derived,
            utxos: funded.verifiedUtxos,
            outputs: outMutated,
          }),
        },
      }),
    ).toMatchObject({ ok: false, code: "invalid_transition" });

    // Old dispute (ts +18 <= activeProposal.ts +20) cannot roll `settling` back into `disputed`.
    expect(
      reduceEscrowState(s20.state, {
        type: "wire",
        authorPeer: buyerPeer,
        frame: {
          t: "escrow",
          v: 1,
          op: "escrow.dispute",
          id: contractId,
          ts: NOW + 18_000,
          openedBy: "buyer",
          reason: "Stale dispute packet",
          evidence: [],
        },
      }),
    ).toMatchObject({ ok: false, code: "invalid_transition" });

    // And after a real dispute at +30 followed by an arbitrator award at +40, replaying the +30 dispute is refused.
    const disp30Frame = {
      t: "escrow" as const,
      v: 1 as const,
      op: "escrow.dispute" as const,
      id: contractId,
      ts: NOW + 30_000,
      openedBy: "buyer" as const,
      reason: "Fresh dispute",
      evidence: [],
    };
    const d30 = reduceEscrowState(s20.state, { type: "wire", authorPeer: buyerPeer, frame: disp30Frame });
    if (!d30.ok) throw new Error(d30.reason);
    const arb40 = reduceEscrowState(d30.state, {
      type: "wire",
      authorPeer: arbPeer,
      frame: {
        t: "escrow",
        v: 1,
        op: "escrow.cosign",
        id: contractId,
        ts: NOW + 40_000,
        proposalId: "sp_arbaward4000",
        intent: "dispute_award",
        maxFeePercent: 10,
        outputs: out1,
        feeSats: 200,
        psbtsMetadata: buildSignedEscrowPsbtMetadata({
          secretKey: SK_ARB,
          derived,
          utxos: funded.verifiedUtxos,
          outputs: out1,
        }),
      },
    });
    if (!arb40.ok) throw new Error(arb40.reason);
    expect(arb40.state.state).toBe("settling");
    expect(
      reduceEscrowState(arb40.state, { type: "wire", authorPeer: buyerPeer, frame: disp30Frame }),
    ).toMatchObject({ ok: false, code: "invalid_transition" });
  });

  it("#5 forbids proposer from setting seller/arbitrator payoutAddress, requires propose roleBindSig, and requires buyer+seller payoutAddress before joined", () => {
    const buyerBind = signEscrowRoleBind(SK_BUYER, {
      contractId,
      role: "buyer",
      ghostlyPeerKey: buyerPeer,
      termsHash: TERMS_HASH,
    });
    const sellerBind = signEscrowRoleBind(SK_SELLER, {
      contractId,
      role: "seller",
      ghostlyPeerKey: sellerPeer,
      termsHash: TERMS_HASH,
    });
    const arbBind = signEscrowRoleBind(SK_ARB, {
      contractId,
      role: "arbitrator",
      ghostlyPeerKey: arbPeer,
      termsHash: TERMS_HASH,
    });
    const built = buildPlsUnsignedContract({
      buyerXonly: PK_BUYER,
      sellerXonly: PK_SELLER,
      arbitratorXonly: PK_ARB,
      termsHash: TERMS_HASH,
      amountSats: 50_000,
      network: "mutinynet",
    });

    const validPropose: EscrowProposeFrame = {
      t: "escrow",
      v: 1,
      op: "escrow.propose",
      id: contractId,
      ts: NOW,
      title: "Payout slot isolation",
      network: "mutinynet",
      collateralType: "taproot-v0",
      amountSats: 50_000,
      sellerBondSats: 0,
      minConfirmations: 1,
      timelockBlocks: 0,
      termsHash: TERMS_HASH,
      quorum: 1,
      roles: {
        buyer: {
          peer: buyerPeer,
          xonly: buyerBind.xonly,
          payoutAddress: BUYER_PAYOUT,
          roleBindSig: buyerBind.roleBindSig,
        },
        seller: { peer: sellerPeer },
        arbitrator: { peer: arbPeer },
      },
    };

    // Missing roleBindSig on propose is refused.
    expect(
      parseEscrowFrame(
        {
          ...validPropose,
          roles: { ...validPropose.roles, buyer: { peer: buyerPeer, payoutAddress: BUYER_PAYOUT } },
        },
        NOW,
      ),
    ).toMatchObject({ ok: false, code: "invalid_signature" });

    // Buyer attempting to plant seller.payoutAddress or arbitrator.payoutAddress in propose is refused.
    const hijackSellerPropose: EscrowProposeFrame = {
      ...validPropose,
      roles: {
        ...validPropose.roles,
        seller: { peer: sellerPeer, payoutAddress: BUYER_PAYOUT },
      },
    };
    expect(parseEscrowFrame(hijackSellerPropose, NOW)).toMatchObject({ ok: false, code: "invalid_frame" });
    expect(createEscrowMachineState(buyerPeer, hijackSellerPropose)).toMatchObject({ ok: false, code: "invalid_frame" });

    const hijackArbPropose: EscrowProposeFrame = {
      ...validPropose,
      roles: {
        ...validPropose.roles,
        arbitrator: { peer: arbPeer, payoutAddress: BUYER_PAYOUT },
      },
    };
    expect(parseEscrowFrame(hijackArbPropose, NOW)).toMatchObject({ ok: false, code: "invalid_frame" });
    expect(createEscrowMachineState(buyerPeer, hijackArbPropose)).toMatchObject({ ok: false, code: "invalid_frame" });

    // Seller joining and signing without ever supplying seller.payoutAddress cannot reach `joined`.
    const init = createEscrowMachineState(buyerPeer, validPropose);
    if (!init.ok) throw new Error(init.reason);

    const s1 = reduceEscrowState(init.state, {
      type: "wire",
      authorPeer: sellerPeer,
      frame: {
        t: "escrow",
        v: 1,
        op: "escrow.join",
        id: contractId,
        ts: NOW + 1_000,
        role: "seller",
        xonly: sellerBind.xonly,
        roleBindSig: sellerBind.roleBindSig,
      },
    });
    if (!s1.ok) throw new Error(s1.reason);
    const s2 = reduceEscrowState(s1.state, {
      type: "wire",
      authorPeer: arbPeer,
      frame: {
        t: "escrow",
        v: 1,
        op: "escrow.join",
        id: contractId,
        ts: NOW + 2_000,
        role: "arbitrator",
        xonly: arbBind.xonly,
        roleBindSig: arbBind.roleBindSig,
        recomputedAddress: built.derived.address,
        contractSig: signPlsContractDigest(SK_ARB, built.digest).signature,
      },
    });
    if (!s2.ok) throw new Error(s2.reason);
    const s3 = reduceEscrowState(s2.state, {
      type: "wire",
      authorPeer: buyerPeer,
      frame: {
        t: "escrow",
        v: 1,
        op: "escrow.join",
        id: contractId,
        ts: NOW + 3_000,
        role: "buyer",
        xonly: buyerBind.xonly,
        roleBindSig: buyerBind.roleBindSig,
        recomputedAddress: built.derived.address,
        contractSig: signPlsContractDigest(SK_BUYER, built.digest).signature,
      },
    });
    if (!s3.ok) throw new Error(s3.reason);

    // Final signature without seller.payoutAddress is refused.
    expect(
      reduceEscrowState(s3.state, {
        type: "wire",
        authorPeer: sellerPeer,
        frame: {
          t: "escrow",
          v: 1,
          op: "escrow.join",
          id: contractId,
          ts: NOW + 4_000,
          role: "seller",
          xonly: sellerBind.xonly,
          roleBindSig: sellerBind.roleBindSig,
          recomputedAddress: built.derived.address,
          contractSig: signPlsContractDigest(SK_SELLER, built.digest).signature,
        },
      }),
    ).toMatchObject({ ok: false, code: "invalid_address" });

    // Buyer also cannot mutate its already-bound payoutAddress in join.
    expect(
      reduceEscrowState(s2.state, {
        type: "wire",
        authorPeer: buyerPeer,
        frame: {
          t: "escrow",
          v: 1,
          op: "escrow.join",
          id: contractId,
          ts: NOW + 3_500,
          role: "buyer",
          xonly: buyerBind.xonly,
          payoutAddress: OUTSIDER_PAYOUT,
          roleBindSig: buyerBind.roleBindSig,
        },
      }),
    ).toMatchObject({ ok: false, code: "invalid_transition" });
  });

  it("#6 requires mutual cancel in joined and lifts cancelled into funded state when verified on-chain collateral arrives", () => {
    const { joined, derived } = bootstrapJoinedAndConfirmed();

    // Seller alone sending escrow.cancel in `joined` records approval but keeps state `joined`.
    const sellerCancelOnly = reduceEscrowState(joined, {
      type: "wire",
      authorPeer: sellerPeer,
      frame: { t: "escrow", v: 1, op: "escrow.cancel", id: contractId, ts: NOW + 6_000, reason: "Changed mind" },
    });
    expect(sellerCancelOnly).toMatchObject({ ok: true, state: { state: "joined" } });
    if (!sellerCancelOnly.ok) return;

    // Buyer also cancelling completes mutual cancellation in `joined`.
    const mutualCancelled = reduceEscrowState(sellerCancelOnly.state, {
      type: "wire",
      authorPeer: buyerPeer,
      frame: { t: "escrow", v: 1, op: "escrow.cancel", id: contractId, ts: NOW + 7_000, reason: "Agreed" },
    });
    expect(mutualCancelled).toMatchObject({ ok: true, state: { state: "cancelled" } });
    if (!mutualCancelled.ok) return;

    // Even after `cancelled`, if real collateral was already broadcast to recomputedAddress, `chain.funding_verified`
    // lifts the contract out of `cancelled` so locked funds are never stranded!
    const liftedMempool = reduceEscrowState(mutualCancelled.state, {
      type: "chain.funding_verified",
      at: NOW + 8_000,
      address: derived.address,
      utxos: [{ txid: "aa".repeat(32), vout: 0, sats: 85_000, confirmations: 0 }],
    });
    expect(liftedMempool).toMatchObject({
      ok: true,
      state: { state: "funded_mempool", confirmations: 0 },
    });
    if (!liftedMempool.ok) return;

    const liftedConfirmed = reduceEscrowState(liftedMempool.state, {
      type: "chain.funding_verified",
      at: NOW + 9_000,
      address: derived.address,
      utxos: [{ txid: "aa".repeat(32), vout: 0, sats: 85_000, confirmations: 2 }],
    });
    expect(liftedConfirmed).toMatchObject({
      ok: true,
      state: { state: "funded_confirmed", confirmations: 2 },
    });
  });

  it("#7 accepts verified chain funding updates in disputed and settling, and refuses cosign on 0-conf UTXOs", () => {
    const { funded: mempoolFunded, derived } = bootstrapJoinedAndConfirmed({
      minConfirmations: 1,
      initialConfirmations: 0,
    });
    expect(mempoolFunded.state).toBe("funded_mempool");
    expect(mempoolFunded.confirmations).toBe(0);

    // Buyer opens dispute while funding is still at 0 confirmations.
    const disp0 = reduceEscrowState(mempoolFunded, {
      type: "wire",
      authorPeer: buyerPeer,
      frame: {
        t: "escrow",
        v: 1,
        op: "escrow.dispute",
        id: contractId,
        ts: NOW + 10_000,
        openedBy: "buyer",
        reason: "Seller unresponsive",
        evidence: [],
      },
    });
    expect(disp0.ok && disp0.state.state).toBe("disputed");
    if (!disp0.ok) return;

    // Arbitrator `dispute_award` on 0-conf collateral (< minConfirmations) MUST be refused!
    const awardOuts = [{ address: BUYER_PAYOUT, sats: 84_800 }];
    expect(
      reduceEscrowState(disp0.state, {
        type: "wire",
        authorPeer: arbPeer,
        frame: {
          t: "escrow",
          v: 1,
          op: "escrow.cosign",
          id: contractId,
          ts: NOW + 11_000,
          proposalId: "sp_0confaward01",
          intent: "dispute_award",
          maxFeePercent: 10,
          outputs: awardOuts,
          feeSats: 200,
          psbtsMetadata: buildSignedEscrowPsbtMetadata({
            secretKey: SK_ARB,
            derived,
            utxos: disp0.state.verifiedUtxos,
            outputs: awardOuts,
          }),
        },
      }),
    ).toMatchObject({ ok: false, code: "invalid_transition" });

    // Chain watcher reports 3 confirmations while in `disputed` -> accepted, keeps `disputed`, updates confirmations = 3!
    const disp3 = reduceEscrowState(disp0.state, {
      type: "chain.funding_verified",
      at: NOW + 12_000,
      address: derived.address,
      utxos: [{ txid: disp0.state.verifiedUtxos[0]!.txid, vout: 0, sats: 85_000, confirmations: 3 }],
    });
    expect(disp3).toMatchObject({
      ok: true,
      state: { state: "disputed", confirmations: 3 },
    });
    if (!disp3.ok) return;

    // Arbitrator ruling now succeeds (`settling`)!
    const settling3 = reduceEscrowState(disp3.state, {
      type: "wire",
      authorPeer: arbPeer,
      frame: {
        t: "escrow",
        v: 1,
        op: "escrow.cosign",
        id: contractId,
        ts: NOW + 13_000,
        proposalId: "sp_3confaward01",
        intent: "dispute_award",
        maxFeePercent: 10,
        outputs: awardOuts,
        feeSats: 200,
        psbtsMetadata: buildSignedEscrowPsbtMetadata({
          secretKey: SK_ARB,
          derived,
          utxos: disp3.state.verifiedUtxos,
          outputs: awardOuts,
        }),
      },
    });
    expect(settling3).toMatchObject({ ok: true, state: { state: "settling", confirmations: 3 } });
    if (!settling3.ok) return;

    // Chain updates in `settling` also refresh confirmations without disturbing `settling`!
    const settling6 = reduceEscrowState(settling3.state, {
      type: "chain.funding_verified",
      at: NOW + 14_000,
      address: derived.address,
      utxos: [{ txid: disp3.state.verifiedUtxos[0]!.txid, vout: 0, sats: 85_000, confirmations: 6 }],
    });
    expect(settling6).toMatchObject({ ok: true, state: { state: "settling", confirmations: 6 } });
  });

  it("#8 rejects anyone-can-spend witness-unknown addresses (SegWit v2..v16 and non-32-byte v1) while accepting v0/v1/Base58", () => {
    const derived = derivePlsEscrowTaproot({
      buyerXonly: PK_BUYER,
      sellerXonly: PK_SELLER,
      arbitratorXonly: PK_ARB,
      termsHash: TERMS_HASH,
      amountSats: 100_000,
      network: "signet",
    });
    const utxo = { txid: "77".repeat(32), vout: 0, sats: 100_000, scriptPubKeyHex: derived.scriptPubKeyHex };

    const witnessV2 = bech32m.encode("tb", [2, ...bech32m.toWords(new Uint8Array(32).fill(7))]);
    const witnessV16 = bech32m.encode("tb", [16, ...bech32m.toWords(new Uint8Array(20).fill(9))]);
    const witnessV1Len20 = bech32m.encode("tb", [1, ...bech32m.toWords(new Uint8Array(20).fill(5))]);

    for (const badAddr of [witnessV2, witnessV16, witnessV1Len20]) {
      expect(validateEscrowPayoutAddress(badAddr, "signet")).toMatchObject({
        ok: false,
        code: "invalid_address",
      });
      expect(
        validateEscrowSpendPlan({
          derived,
          utxos: [utxo],
          outputs: [{ address: badAddr, sats: 99_000 }],
        }),
      ).toMatchObject({
        ok: false,
        code: "invalid_address",
      });
    }

    // Valid standard testnet output types (P2WPKH, P2WSH, P2PKH, P2SH, P2TR) remain accepted.
    const base58check = createBase58check(sha256);
    const validP2wpkh = bech32.encode("tb", [0, ...bech32.toWords(new Uint8Array(20).fill(3))]);
    const validP2wsh = bech32.encode("tb", [0, ...bech32.toWords(new Uint8Array(32).fill(4))]);
    const validP2pkh = base58check.encode(Uint8Array.of(0x6f, ...new Uint8Array(20).fill(6)));
    const validP2sh = base58check.encode(Uint8Array.of(0xc4, ...new Uint8Array(20).fill(8)));

    for (const goodAddr of [validP2wpkh, validP2wsh, validP2pkh, validP2sh, SELLER_PAYOUT]) {
      expect(validateEscrowPayoutAddress(goodAddr, "signet")).toEqual({ ok: true, address: goodAddr });
      expect(
        validateEscrowSpendPlan({
          derived,
          utxos: [utxo],
          outputs: [{ address: goodAddr, sats: 99_000 }],
        }),
      ).toMatchObject({ ok: true, feeSats: 1_000 });
    }
  });

  it("#9 requires UTXO scriptPubKeyHex, guards hostile non-string/sparse/NaN inputs, checks address reuse in reducer, and handles unsigned CSV nVersion", () => {
    const derived = derivePlsEscrowTaproot({
      buyerXonly: PK_BUYER,
      sellerXonly: PK_SELLER,
      arbitratorXonly: PK_ARB,
      termsHash: TERMS_HASH,
      amountSats: 75_000,
      network: "signet",
    });

    // Missing scriptPubKeyHex or non-string scriptPubKeyHex fails closed with foreign_utxo (never throws TypeError).
    expect(
      validateEscrowSpendPlan({
        derived,
        utxos: [{ txid: "33".repeat(32), vout: 0, sats: 75_000 }],
        outputs: [{ address: SELLER_PAYOUT, sats: 74_800 }],
      }),
    ).toMatchObject({ ok: false, code: "foreign_utxo" });

    expect(
      validateEscrowSpendPlan({
        derived,
        utxos: [{ txid: "33".repeat(32), vout: 0, sats: 75_000, scriptPubKeyHex: 5 as unknown as string }],
        outputs: [{ address: SELLER_PAYOUT, sats: 74_800 }],
      }),
    ).toMatchObject({ ok: false, code: "foreign_utxo" });

    // expectedRecipient.minSats: NaN fails closed instead of silently passing `paid < NaN === false`.
    expect(
      validateEscrowSpendPlan({
        derived,
        utxos: [{ txid: "33".repeat(32), vout: 0, sats: 75_000, scriptPubKeyHex: derived.scriptPubKeyHex }],
        outputs: [{ address: SELLER_PAYOUT, sats: 74_800 }],
        expectedRecipient: { address: BUYER_PAYOUT, minSats: Number.NaN },
      }),
    ).toMatchObject({ ok: false, code: "amount_out_of_range" });

    // verifyEscrowCosign without signaturesHex or without witness array returns structured failure instead of throwing.
    const tx = decodeTx(fromHex(GOLDEN_SPEND.txHex));
    expect(
      verifyEscrowCosign({
        derived,
        tx,
        prevoutValuesSats: [85_000],
        proof: {
          mode: "partial",
          signerXonly: PK_BUYER,
          leafHashHex: derived.leaves[0]!.leafHashHex,
          signaturesHex: undefined as unknown as string[],
        },
      }),
    ).toMatchObject({ ok: false, code: "invalid_signature" });

    expect(
      verifyEscrowCosign({
        derived,
        tx: { ...tx, inputs: [{ ...tx.inputs[0]!, witness: undefined as unknown as Uint8Array[] }] },
        prevoutValuesSats: [85_000],
        proof: { mode: "finalized_witness" },
      }),
    ).toMatchObject({ ok: false, code: "invalid_psbt_or_tx" });

    // checkEscrowAddressReuse with non-string txid returns structured failure instead of throwing TypeError.
    expect(
      checkEscrowAddressReuse({
        observedUtxos: [{ txid: 42 as unknown as string, vout: 0, sats: 10_000 }],
      }),
    ).toMatchObject({ ok: false, code: "invalid_psbt_or_tx" });

    // Sparse array in plsCanonicalJson throws PlsEscrowError("invalid_frame"), never TypeError.
    // eslint-disable-next-line no-sparse-arrays
    const sparse = [1, , 2];
    expect(() => plsCanonicalJson({ a: sparse })).toThrow(PlsEscrowError);

    // Reducer enforces checkEscrowAddressReuse when observedUtxos are supplied at join or funding time.
    const { joined } = bootstrapJoinedAndConfirmed();
    expect(
      reduceEscrowState(
        joined,
        {
          type: "chain.funding_verified",
          at: NOW + 9_000,
          address: joined.recomputedAddress!,
          utxos: [{ txid: "88".repeat(32), vout: 0, sats: 85_000, confirmations: 1 }],
        },
        {
          observedUtxos: [
            { txid: "88".repeat(32), vout: 0, sats: 85_000 },
            { txid: "99".repeat(32), vout: 1, sats: 12_000 },
          ],
          allowedOutpoints: new Set([`${"88".repeat(32)}:0`]),
        },
      ),
    ).toMatchObject({ ok: false, code: "address_in_use" });

    // Unsigned uint32 version >= 2 (`0x80000000`, decoded as negative signed i32) passes BIP-112 version check.
    const csvTree = derivePlsEscrowTaproot({
      buyerXonly: PK_BUYER,
      sellerXonly: PK_SELLER,
      arbitratorXonly: PK_ARB,
      termsHash: TERMS_HASH,
      amountSats: 50_000,
      collateralType: "taproot-csv-v1",
      timelockBlocks: 10,
      network: "signet",
    });
    const csvLeaf = csvTree.leaves[3]!;
    const highBitVersionTx = decodeTx(
      encodeTx({
        version: 0x80000000 | 0,
        lockTime: 0,
        inputs: [{ txid: fromHex("22".repeat(32)), vout: 0, scriptSig: new Uint8Array(0), sequence: 10, witness: [] }],
        outputs: [{ value: 49_800n, script: tx.outputs[0]!.script }],
      }),
    );
    const highVerSig = signEscrowTapscriptSpend(
      SK_BUYER,
      highBitVersionTx,
      [{ value: 50_000n, script: csvTree.scriptPubKey }],
      csvLeaf.leafHash,
    );
    expect(
      verifyEscrowCosign({
        derived: csvTree,
        tx: highBitVersionTx,
        prevoutValuesSats: [50_000],
        proof: {
          mode: "partial",
          signerXonly: highVerSig.signerXonly,
          leafHashHex: csvLeaf.leafHashHex,
          signaturesHex: highVerSig.signaturesHex,
        },
      }),
    ).toMatchObject({ ok: true });
  });

  it("#10 binds pls-market/1 ghostlyPeer to senderPeer, bounds createdAt against future/ms/MAX_SAFE_INTEGER, and ignores nested fences", () => {
    const honestPeer = toZ32(new Uint8Array(32).fill(11));
    const victimPeer = toZ32(new Uint8Array(32).fill(22));
    const attackerPeer = toZ32(new Uint8Array(32).fill(33));
    const refNowSec = 1_796_040_200;

    // 10a. Impersonation listing signed by SK_OUTSIDER claiming victimPeer as ghostlyPeer:
    const impersonatingListing = signPlsMarketListing(SK_OUTSIDER, {
      id: "pls-fake-arb01",
      listingType: "arbitrator",
      title: "Trusted Arbitrator",
      summary: "Points at victim Ghostly peer",
      description: "",
      priceSats: 500,
      status: "active",
      ghostlyPeer: victimPeer,
      createdAt: refNowSec - 20,
    });
    expect(verifyPlsMarketListing(impersonatingListing, { senderPeer: attackerPeer, now: refNowSec })).toBe(false);
    expect(verifyPlsMarketListing(impersonatingListing, { senderPeer: victimPeer, now: refNowSec })).toBe(true);
    expect(
      parsePlsMarketBlock(formatPlsMarketBlock(impersonatingListing), { senderPeer: attackerPeer, now: refNowSec }),
    ).toMatchObject({ ok: false, code: "invalid_signature" });

    const honestListing = signPlsMarketListing(SK_ARB, {
      id: "pls-honest-arb",
      listingType: "arbitrator",
      title: "Verified Arbitrator",
      summary: "Sender matches ghostlyPeer",
      description: "",
      priceSats: 1_000,
      status: "active",
      ghostlyPeer: honestPeer,
      createdAt: refNowSec - 10,
    });
    expect(
      reducePlsMarketListings(
        [
          { senderPeer: attackerPeer, content: formatPlsMarketBlock(impersonatingListing) },
          { senderPeer: honestPeer, content: formatPlsMarketBlock(honestListing) },
          // Unauthenticated bare entry mixed into an authenticated feed cannot smuggle a ghostlyPeer either:
          impersonatingListing,
        ],
        { now: refNowSec },
      ),
    ).toEqual([honestListing]);

    // 10b. createdAt: Number.MAX_SAFE_INTEGER, millisecond timestamps, and future timestamps > now + skew are rejected!
    expect(() =>
      signPlsMarketListing(SK_ARB, {
        id: "pls-maxint-ts",
        listingType: "offer",
        title: "Pinned forever",
        summary: "",
        description: "",
        status: "active",
        createdAt: Number.MAX_SAFE_INTEGER,
      }),
    ).toThrow(PlsEscrowError);

    expect(() =>
      signPlsMarketListing(SK_ARB, {
        id: "pls-millis-ts",
        listingType: "offer",
        title: "Accidental milliseconds",
        summary: "",
        description: "",
        status: "active",
        createdAt: 1_796_040_200_000,
      }),
    ).toThrow(PlsEscrowError);

    const futureListing = signPlsMarketListing(SK_ARB, {
      id: "pls-future-ts",
      listingType: "offer",
      title: "1 hour ahead of clock",
      summary: "",
      description: "",
      status: "active",
      createdAt: refNowSec + 3_600,
    });
    expect(verifyPlsMarketListing(futureListing, { now: refNowSec })).toBe(false);
    expect(parsePlsMarketBlock(formatPlsMarketBlock(futureListing), { now: refNowSec })).toMatchObject({
      ok: false,
      code: "invalid_frame",
    });
    expect(
      reducePlsMarketListings([futureListing, { senderPeer: honestPeer, listing: honestListing }], { now: refNowSec }),
    ).toEqual([honestListing]);

    // 10c. Nested `pls-market` fences inside outer 4-backtick, tilde, 3-backtick markdown fences, or blockquotes are ignored!
    const fencedHonest = formatPlsMarketBlock(honestListing);
    const nestedInQuadBackticks = `Example doc:\n\`\`\`\`markdown\n${fencedHonest}\n\`\`\`\``;
    const nestedInTildes = `Example doc:\n~~~\n${fencedHonest}\n~~~`;
    const nestedInTripleText = `Example doc:\n\`\`\`text\n${fencedHonest}\n\`\`\``;
    const nestedInBlockquote = fencedHonest
      .split("\n")
      .map((l) => `> ${l}`)
      .join("\n");

    for (const quoted of [nestedInQuadBackticks, nestedInTildes, nestedInTripleText, nestedInBlockquote]) {
      expect(parsePlsMarketBlock(quoted, { now: refNowSec })).toMatchObject({
        ok: false,
        code: "invalid_frame",
      });
    }

    // Inline code span on prose line + quoted example + one real top-level listing parses ONLY the top-level listing!
    const combinedMsg = `Run \`\`\`pls --via ghostly\`\`\` (format shown below):\n\`\`\`\`\n${formatPlsMarketBlock(impersonatingListing)}\n\`\`\`\`\n\n${fencedHonest}`;
    expect(parsePlsMarketBlock(combinedMsg, { senderPeer: honestPeer, now: refNowSec })).toEqual({
      ok: true,
      listing: honestListing,
    });
  });
});

describe("Round 4 cryptographic, DoS, and pls-agent wire-parity regressions (#9329)", () => {
  const buyerPeer = "peer_r4_buyer";
  const sellerPeer = "peer_r4_seller";
  const arbPeer = "peer_r4_arb";
  const outsiderPeer = "peer_r4_outsider";

  function bootstrapR4Confirmed(contractId = "esc_r4hardened9329a", minConfirmations = 1) {
    const buyerBind = signEscrowRoleBind(SK_BUYER, {
      contractId,
      role: "buyer",
      ghostlyPeerKey: buyerPeer,
      termsHash: TERMS_HASH,
    });
    const buyerPayoutBind = signEscrowPayoutBind(SK_BUYER, {
      contractId,
      role: "buyer",
      payoutAddress: BUYER_PAYOUT,
      termsHash: TERMS_HASH,
    });
    const sellerBind = signEscrowRoleBind(SK_SELLER, {
      contractId,
      role: "seller",
      ghostlyPeerKey: sellerPeer,
      termsHash: TERMS_HASH,
    });
    const sellerPayoutBind = signEscrowPayoutBind(SK_SELLER, {
      contractId,
      role: "seller",
      payoutAddress: SELLER_PAYOUT,
      termsHash: TERMS_HASH,
    });
    const arbBind = signEscrowRoleBind(SK_ARB, {
      contractId,
      role: "arbitrator",
      ghostlyPeerKey: arbPeer,
      termsHash: TERMS_HASH,
    });
    const built = buildPlsUnsignedContract({
      buyerXonly: buyerBind.xonly,
      sellerXonly: sellerBind.xonly,
      arbitratorXonly: arbBind.xonly,
      quorum: 1,
      termsHash: TERMS_HASH,
      amountSats: 85_000,
      network: "mutinynet",
    });

    const init = createEscrowMachineState(
      buyerPeer,
      {
        t: "escrow",
        v: 1,
        op: "escrow.propose",
        id: contractId,
        ts: NOW,
        title: "Round 4 hardened escrow",
        network: "mutinynet",
        collateralType: "taproot-v0",
        amountSats: 85_000,
        sellerBondSats: 0,
        minConfirmations,
        timelockBlocks: 0,
        termsHash: TERMS_HASH,
        quorum: 1,
        roles: {
          buyer: {
            peer: buyerPeer,
            label: "Buyer",
            xonly: buyerBind.xonly,
            payoutAddress: BUYER_PAYOUT,
            payoutBindSig: buyerPayoutBind.payoutBindSig,
            roleBindSig: buyerBind.roleBindSig,
          },
          seller: { peer: sellerPeer, label: "Seller" },
          arbitrator: { peer: arbPeer, label: "Arbitrator" },
        },
      },
      { now: NOW },
    );
    if (!init.ok) throw new Error(init.reason);

    const j1 = reduceEscrowState(
      init.state,
      {
        type: "wire",
        authorPeer: sellerPeer,
        frame: {
          t: "escrow",
          v: 1,
          op: "escrow.join",
          id: contractId,
          ts: NOW + 1_000,
          role: "seller",
          peer: sellerPeer,
          label: "Seller",
          xonly: sellerBind.xonly,
          payoutAddress: SELLER_PAYOUT,
          payoutBindSig: sellerPayoutBind.payoutBindSig,
          roleBindSig: sellerBind.roleBindSig,
        },
      },
      { now: NOW + 1_000 },
    );
    if (!j1.ok) throw new Error(j1.reason);

    const j2 = reduceEscrowState(
      j1.state,
      {
        type: "wire",
        authorPeer: arbPeer,
        frame: {
          t: "escrow",
          v: 1,
          op: "escrow.join",
          id: contractId,
          ts: NOW + 2_000,
          role: "arbitrator",
          peer: arbPeer,
          xonly: arbBind.xonly,
          roleBindSig: arbBind.roleBindSig,
          recomputedAddress: built.derived.address,
          contractSig: signPlsContractDigest(SK_ARB, built.digest).signature,
        },
      },
      { now: NOW + 2_000 },
    );
    if (!j2.ok) throw new Error(j2.reason);

    const j3 = reduceEscrowState(
      j2.state,
      {
        type: "wire",
        authorPeer: buyerPeer,
        frame: {
          t: "escrow",
          v: 1,
          op: "escrow.join",
          id: contractId,
          ts: NOW + 3_000,
          role: "buyer",
          xonly: buyerBind.xonly,
          roleBindSig: buyerBind.roleBindSig,
          recomputedAddress: built.derived.address,
          contractSig: signPlsContractDigest(SK_BUYER, built.digest).signature,
        },
      },
      { now: NOW + 3_000 },
    );
    if (!j3.ok) throw new Error(j3.reason);

    const joined = reduceEscrowState(
      j3.state,
      {
        type: "wire",
        authorPeer: sellerPeer,
        frame: {
          t: "escrow",
          v: 1,
          op: "escrow.join",
          id: contractId,
          ts: NOW + 4_000,
          role: "seller",
          xonly: sellerBind.xonly,
          payoutAddress: SELLER_PAYOUT,
          payoutBindSig: sellerPayoutBind.payoutBindSig,
          roleBindSig: sellerBind.roleBindSig,
          recomputedAddress: built.derived.address,
          contractSig: signPlsContractDigest(SK_SELLER, built.digest).signature,
        },
      },
      { now: NOW + 4_000 },
    );
    if (!joined.ok) throw new Error(joined.reason);

    const funded = reduceEscrowState(
      joined.state,
      {
        type: "chain.funding_verified",
        at: NOW + 5_000,
        address: built.derived.address,
        utxos: [{ txid: "aa".repeat(32), vout: 0, sats: 85_000, confirmations: Math.max(1, minConfirmations) }],
      },
      { now: NOW + 5_000 },
    );
    if (!funded.ok) throw new Error(funded.reason);
    return { contractId, joined: joined.state, funded: funded.state, derived: built.derived, digest: built.digest };
  }

  it("R4-A1 rejects 18-byte compactSize 0x02000000 PSBT heap-amplification DoS in O(1) memory and pins tx version, sequence, and nLockTime", () => {
    // 18-byte crafted PSBT claiming 33,554,432 inputs (`fe00000002`) with 0 bytes remaining:
    const bombPsbtHex = "70736274ff01000902000000fe0000000200";
    // Crafted raw tx with 1 valid input followed by outCount = 33,554,432 (`fe00000002`):
    const bombOutTxBytes = fromHex(`0200000001${"11".repeat(32)}0000000000fffffffffe0000000200000000`);
    // Crafted raw witness claiming 33,554,432 witness items:
    const bombWitnessBytes = fromHex("fe00000002");

    const heapBefore = process.memoryUsage().heapUsed;
    const t0 = performance.now();

    expect(decodeEscrowPsbt(bombPsbtHex)).toMatchObject({ ok: false, code: "invalid_psbt_or_tx" });
    expect(() => decodeTx(bombOutTxBytes)).toThrow(/Truncated data/);
    expect(() => decodeWitness(bombWitnessBytes)).toThrow(/Truncated data/);

    const { contractId, funded, derived } = bootstrapR4Confirmed("esc_r4dospsbt001");
    const bombCosignRes = reduceEscrowState(
      funded,
      {
        type: "wire",
        authorPeer: buyerPeer,
        frame: {
          t: "escrow",
          v: 1,
          op: "escrow.cosign",
          id: contractId,
          ts: NOW + 10_000,
          proposalId: "sp_bomb_dos_01",
          intent: "release",
          maxFeePercent: 10,
          outputs: [{ address: SELLER_PAYOUT, sats: 84_820 }],
          feeSats: 180,
          psbtsMetadata: Array.from({ length: 32 }, () => ({
            psbtHex: bombPsbtHex,
            pubkeys: [`02${PK_BUYER}`, `02${PK_SELLER}`],
          })),
        },
      },
      { now: NOW + 10_000 },
    );
    const elapsedMs = performance.now() - t0;
    const heapDelta = Math.max(0, process.memoryUsage().heapUsed - heapBefore);

    expect(bombCosignRes).toMatchObject({ ok: false, code: "invalid_psbt_or_tx" });
    expect(elapsedMs).toBeLessThan(200);
    // Without the remaining-bytes check, 32 candidates would allocate ~8.2 GB; verify well under 32 MB.
    expect(heapDelta).toBeLessThan(32 * 1024 * 1024);

    // Non-standard tx.version (3), disabled non-zero lockTime (sequence 0xffffffff), unexpected BIP-68 sequence,
    // and unbounded height/timestamp lockTimes are all rejected in reduceEscrowState:
    const coopLeaf = derived.leaves[0]!;
    const outRes = [{ address: SELLER_PAYOUT, sats: 84_820 }];
    const destScript = decodeTx(fromHex(GOLDEN_SPEND.txHex)).outputs[0]!.script;
    const witnessUtxos = [{ value: 85_000n, script: derived.scriptPubKey }];
    const txidInternal = fromHex("aa".repeat(32)).slice().reverse();

    const makeCustomPsbtMeta = (version: number, sequence: number, lockTime: number) => {
      const customTx: Tx = {
        version,
        lockTime,
        inputs: [{ txid: txidInternal, vout: 0, scriptSig: new Uint8Array(0), sequence, witness: [] }],
        outputs: [{ value: 84_820n, script: destScript }],
      };
      const signed = signEscrowTapscriptSpend(SK_BUYER, customTx, witnessUtxos, coopLeaf.leafHash);
      const psbtBytes = encodeEscrowPsbt({
        tx: customTx,
        witnessUtxos,
        leaf: coopLeaf,
        tapScriptSigs: [[{ pubkeyXonly: signed.signerXonly, leafHash: coopLeaf.leafHash, signatureHex: signed.signaturesHex[0]! }]],
      });
      return [{ psbtHex: toHex(psbtBytes), pubkeys: coopLeaf.keys.map((k) => `02${k}`) }];
    };

    // 1. version = 3 -> invalid_psbt_or_tx
    expect(
      reduceEscrowState(
        funded,
        {
          type: "wire",
          authorPeer: buyerPeer,
          frame: {
            t: "escrow",
            v: 1,
            op: "escrow.cosign",
            id: contractId,
            ts: NOW + 11_000,
            proposalId: "sp_bad_ver3_01",
            intent: "release",
            maxFeePercent: 10,
            outputs: outRes,
            feeSats: 180,
            psbtsMetadata: makeCustomPsbtMeta(3, 0xffffffff, 0),
          },
        },
        { now: NOW + 11_000 },
      ),
    ).toMatchObject({ ok: false, code: "invalid_psbt_or_tx" });

    // 2. lockTime = 100 with sequence = 0xffffffff (BIP-65 disabled lockTime) -> invalid_timelock
    expect(
      reduceEscrowState(
        funded,
        {
          type: "wire",
          authorPeer: buyerPeer,
          frame: {
            t: "escrow",
            v: 1,
            op: "escrow.cosign",
            id: contractId,
            ts: NOW + 12_000,
            proposalId: "sp_dead_lock_01",
            intent: "release",
            maxFeePercent: 10,
            outputs: outRes,
            feeSats: 180,
            psbtsMetadata: makeCustomPsbtMeta(2, 0xffffffff, 100),
          },
        },
        { now: NOW + 12_000, maxLockTime: 500 },
      ),
    ).toMatchObject({ ok: false, code: "invalid_timelock" });

    // 3. 2-of-2 cosign smuggling BIP-68 relative locktime (sequence = 50_000, bit 31 clear) -> invalid_timelock
    expect(
      reduceEscrowState(
        funded,
        {
          type: "wire",
          authorPeer: buyerPeer,
          frame: {
            t: "escrow",
            v: 1,
            op: "escrow.cosign",
            id: contractId,
            ts: NOW + 13_000,
            proposalId: "sp_bip68_smuggle",
            intent: "release",
            maxFeePercent: 10,
            outputs: outRes,
            feeSats: 180,
            psbtsMetadata: makeCustomPsbtMeta(2, 50_000, 0),
          },
        },
        { now: NOW + 13_000 },
      ),
    ).toMatchObject({ ok: false, code: "invalid_timelock" });

    // 4. nLockTime = 499_999_999 or 0xffffffff rejected by default (maxLockTime = 0), while bounded height lockTime passes when allowed:
    for (const badLock of [499_999_999, 500_000_000, 0xffffffff]) {
      expect(
        reduceEscrowState(
          funded,
          {
            type: "wire",
            authorPeer: buyerPeer,
            frame: {
              t: "escrow",
              v: 1,
              op: "escrow.cosign",
              id: contractId,
              ts: NOW + 14_000,
              proposalId: "sp_huge_locktime",
              intent: "release",
              maxFeePercent: 10,
              outputs: outRes,
              feeSats: 180,
              psbtsMetadata: makeCustomPsbtMeta(2, 0xfffffffd, badLock),
            },
          },
          { now: NOW + 14_000 },
        ),
      ).toMatchObject({ ok: false, code: "invalid_timelock" });
    }
    expect(
      reduceEscrowState(
        funded,
        {
          type: "wire",
          authorPeer: buyerPeer,
          frame: {
            t: "escrow",
            v: 1,
            op: "escrow.cosign",
            id: contractId,
            ts: NOW + 15_000,
            proposalId: "sp_snipe_height",
            intent: "release",
            maxFeePercent: 10,
            outputs: outRes,
            feeSats: 180,
            psbtsMetadata: makeCustomPsbtMeta(2, 0xfffffffd, 210_500),
          },
        },
        { now: NOW + 15_000, maxLockTime: 210_505 },
      ),
    ).toMatchObject({ ok: true, state: { state: "settling" } });
  });

  it("R4-A2 achieves 100% wire parity with pls-agent: payoutBindSig, dispute/settled/cancel sigs & defaults, open slots, and 546-sat P2TR dust", () => {
    const contractId = "esc_plsagentwire01";
    // 1. Unified 546-sat dust floor across P2TR and non-P2TR outputs:
    expect(ESCROW_LIMITS.p2trOutputDustSats).toBe(546);
    const { funded, derived } = bootstrapR4Confirmed("esc_r4dust546check");
    expect(
      validateEscrowSpendPlan({
        derived,
        utxos: funded.verifiedUtxos,
        outputs: [
          { address: SELLER_PAYOUT, sats: 84_300 },
          { address: BUYER_PAYOUT, sats: 500 }, // 500 < 546 -> dust_amount!
        ],
      }),
    ).toMatchObject({ ok: false, code: "dust_amount" });

    // 2. Open-slot `escrow.propose` ("open:seller", "open:arbitrator", and "*") + `payoutBindSig` after key binding:
    expect(isUnpinnedEscrowPeer("*")).toBe(true);
    expect(isUnpinnedEscrowPeer("open:seller", "seller")).toBe(true);
    expect(isUnpinnedEscrowPeer("open:buyer", "seller")).toBe(false);
    expect(isUnpinnedEscrowPeer(sellerPeer, "seller")).toBe(false);

    const buyerBind = signEscrowRoleBind(SK_BUYER, {
      contractId,
      role: "buyer",
      ghostlyPeerKey: buyerPeer,
      termsHash: TERMS_HASH,
    });
    // Buyer proposes WITHOUT payoutAddress initially and with wildcard "*" open slots for seller and arbitrator:
    const openProposeJson = JSON.stringify({
      t: "escrow",
      v: 1,
      op: "escrow.propose",
      id: contractId,
      ts: NOW,
      title: "pls propose --via ghostly open group contract",
      network: "signet",
      collateralType: "taproot-v0",
      amountSats: 85_000,
      sellerBondSats: 0,
      minConfirmations: 1,
      timelockBlocks: 0,
      termsHash: TERMS_HASH,
      quorum: 1,
      roles: {
        buyer: { peer: buyerPeer, label: "Buyer", xonly: buyerBind.xonly, roleBindSig: buyerBind.roleBindSig },
        seller: { peer: "*" },
        arbitrator: { peer: "*" },
      },
    });
    const parsedOpen = parseEscrowFrame(openProposeJson, NOW);
    expect(parsedOpen.ok).toBe(true);
    if (!parsedOpen.ok || parsedOpen.frame.op !== "escrow.propose") return;

    const init = createEscrowMachineState(buyerPeer, parsedOpen.frame, { now: NOW });
    expect(init.ok).toBe(true);
    if (!init.ok) return;

    // Buyer cannot also claim the open seller slot (`duplicate_pubkey`):
    const dupSellerBind = signEscrowRoleBind(SK_SELLER, {
      contractId,
      role: "seller",
      ghostlyPeerKey: buyerPeer,
      termsHash: TERMS_HASH,
    });
    expect(
      reduceEscrowState(
        init.state,
        {
          type: "wire",
          authorPeer: buyerPeer,
          frame: {
            t: "escrow",
            v: 1,
            op: "escrow.join",
            id: contractId,
            ts: NOW + 500,
            role: "seller",
            xonly: dupSellerBind.xonly,
            roleBindSig: dupSellerBind.roleBindSig,
          },
        },
        { now: NOW + 500 },
      ),
    ).toMatchObject({ ok: false, code: "duplicate_pubkey" });

    // Real seller claims the open "*" seller slot, locking `roles.seller.peer = sellerPeer`:
    const sellerBind = signEscrowRoleBind(SK_SELLER, {
      contractId,
      role: "seller",
      ghostlyPeerKey: sellerPeer,
      termsHash: TERMS_HASH,
    });
    const sellerPayoutBind = signEscrowPayoutBind(SK_SELLER, {
      contractId,
      role: "seller",
      payoutAddress: SELLER_PAYOUT,
      termsHash: TERMS_HASH,
    });
    expect(escrowPayoutBindDigest(contractId, "seller", SELLER_PAYOUT, TERMS_HASH)).toEqual(
      computeEscrowPayoutBindDigest(contractId, "seller", SELLER_PAYOUT, TERMS_HASH),
    );
    const afterSellerClaim = reduceEscrowState(
      init.state,
      {
        type: "wire",
        authorPeer: sellerPeer,
        frame: {
          t: "escrow",
          v: 1,
          op: "escrow.join",
          id: contractId,
          ts: NOW + 1_000,
          role: "seller",
          peer: sellerPeer,
          xonly: sellerBind.xonly,
          payoutAddress: SELLER_PAYOUT,
          payoutBindSig: sellerPayoutBind.payoutBindSig,
          roleBindSig: sellerBind.roleBindSig,
        },
      },
      { now: NOW + 1_000 },
    );
    expect(afterSellerClaim).toMatchObject({
      ok: true,
      state: { roles: { seller: { peer: sellerPeer, payoutBindSig: sellerPayoutBind.payoutBindSig } } },
    });
    if (!afterSellerClaim.ok) return;

    // Outsider cannot hijack seller slot once pinned:
    expect(
      reduceEscrowState(
        afterSellerClaim.state,
        {
          type: "wire",
          authorPeer: outsiderPeer,
          frame: {
            t: "escrow",
            v: 1,
            op: "escrow.join",
            id: contractId,
            ts: NOW + 1_500,
            role: "seller",
            xonly: sellerBind.xonly,
            roleBindSig: sellerBind.roleBindSig,
          },
        },
        { now: NOW + 1_500 },
      ),
    ).toMatchObject({ ok: false, code: "invalid_transition" });

    // Arbitrator claims open "*" arbitrator slot:
    const arbBind = signEscrowRoleBind(SK_ARB, {
      contractId,
      role: "arbitrator",
      ghostlyPeerKey: arbPeer,
      termsHash: TERMS_HASH,
    });
    const built = buildPlsUnsignedContract({
      buyerXonly: buyerBind.xonly,
      sellerXonly: sellerBind.xonly,
      arbitratorXonly: arbBind.xonly,
      quorum: 1,
      termsHash: TERMS_HASH,
      amountSats: 85_000,
      network: "signet",
    });
    const afterArbClaim = reduceEscrowState(
      afterSellerClaim.state,
      {
        type: "wire",
        authorPeer: arbPeer,
        frame: {
          t: "escrow",
          v: 1,
          op: "escrow.join",
          id: contractId,
          ts: NOW + 2_000,
          role: "arbitrator",
          peer: arbPeer,
          xonly: arbBind.xonly,
          roleBindSig: arbBind.roleBindSig,
          recomputedAddress: built.derived.address,
          contractSig: signPlsContractDigest(SK_ARB, built.digest).signature,
        },
      },
      { now: NOW + 2_000 },
    );
    if (!afterArbClaim.ok) throw new Error(afterArbClaim.reason);

    // Buyer (whose xonly was ALREADY bound on propose without payoutAddress!) MUST supply valid payoutBindSig to bind payoutAddress on join:
    expect(
      reduceEscrowState(
        afterArbClaim.state,
        {
          type: "wire",
          authorPeer: buyerPeer,
          frame: {
            t: "escrow",
            v: 1,
            op: "escrow.join",
            id: contractId,
            ts: NOW + 2_500,
            role: "buyer",
            xonly: buyerBind.xonly,
            payoutAddress: BUYER_PAYOUT,
            roleBindSig: buyerBind.roleBindSig,
            recomputedAddress: built.derived.address,
            contractSig: signPlsContractDigest(SK_BUYER, built.digest).signature,
          },
        },
        { now: NOW + 2_500 },
      ),
    ).toMatchObject({ ok: false, code: "invalid_signature" });

    const buyerPayoutBind = signEscrowPayoutBind(SK_BUYER, {
      contractId,
      role: "buyer",
      payoutAddress: BUYER_PAYOUT,
      termsHash: TERMS_HASH,
    });
    expect(
      verifyEscrowPayoutBind({
        xonly: buyerBind.xonly,
        payoutBindSig: buyerPayoutBind.payoutBindSig,
        contractId,
        role: "buyer",
        payoutAddress: BUYER_PAYOUT.toUpperCase(),
        termsHash: TERMS_HASH,
      }),
    ).toBe(true);

    const afterBuyerSign = reduceEscrowState(
      afterArbClaim.state,
      {
        type: "wire",
        authorPeer: buyerPeer,
        frame: {
          t: "escrow",
          v: 1,
          op: "escrow.join",
          id: contractId,
          ts: NOW + 3_000,
          role: "buyer",
          xonly: buyerBind.xonly,
          payoutAddress: BUYER_PAYOUT,
          payoutBindSig: buyerPayoutBind.payoutBindSig,
          roleBindSig: buyerBind.roleBindSig,
          recomputedAddress: built.derived.address,
          contractSig: signPlsContractDigest(SK_BUYER, built.digest).signature,
        },
      },
      { now: NOW + 3_000 },
    );
    if (!afterBuyerSign.ok) throw new Error(afterBuyerSign.reason);

    const joinedRes = reduceEscrowState(
      afterBuyerSign.state,
      {
        type: "wire",
        authorPeer: sellerPeer,
        frame: {
          t: "escrow",
          v: 1,
          op: "escrow.join",
          id: contractId,
          ts: NOW + 4_000,
          role: "seller",
          xonly: sellerBind.xonly,
          payoutAddress: SELLER_PAYOUT,
          payoutBindSig: sellerPayoutBind.payoutBindSig,
          roleBindSig: sellerBind.roleBindSig,
          recomputedAddress: built.derived.address,
          contractSig: signPlsContractDigest(SK_SELLER, built.digest).signature,
        },
      },
      { now: NOW + 4_000 },
    );
    expect(joinedRes).toMatchObject({ ok: true, state: { state: "joined" } });
    if (!joinedRes.ok) return;

    // 3. `pls-agent` reasonless `escrow.cancel` (`reason: ""`, `by`, `sig`) wire parity:
    const signedCancelBuyer = signEscrowCancel(SK_BUYER, {
      contractId,
      ts: NOW + 4_500,
      by: "buyer",
    });
    const plsAgentCancelWire = JSON.stringify({
      t: "escrow",
      v: 1,
      op: "escrow.cancel",
      id: contractId,
      ts: NOW + 4_500,
      by: "buyer",
      reason: "",
      sig: signedCancelBuyer.sig,
    });
    expect(
      toHex(computeEscrowCancelDigest({ contractId, ts: NOW + 4_500, by: "buyer", reason: "" })),
    ).toBe(
      toHex(
        sha256(
          new TextEncoder().encode(`ghostly-pls-escrow/1 cancel\n${contractId}\n${NOW + 4_500}\nbuyer\n`),
        ),
      ),
    );
    const parsedCancel = parseEscrowFrame(plsAgentCancelWire, NOW + 4_500);
    expect(parsedCancel).toEqual({
      ok: true,
      frame: {
        t: "escrow",
        v: 1,
        op: "escrow.cancel",
        id: contractId,
        ts: NOW + 4_500,
        by: "buyer",
        sig: signedCancelBuyer.sig,
      },
    });
    if (!parsedCancel.ok) return;

    // Wrong signer key on `escrow.cancel` is rejected with `invalid_signature`:
    const forgedCancel = signEscrowCancel(SK_SELLER, { contractId, ts: NOW + 4_500, by: "buyer" });
    expect(
      reduceEscrowState(
        joinedRes.state,
        { type: "wire", authorPeer: buyerPeer, frame: forgedCancel },
        { now: NOW + 4_500, requireActionSignatures: true },
      ),
    ).toMatchObject({ ok: false, code: "invalid_signature" });

    const cancelAccepted = reduceEscrowState(
      joinedRes.state,
      { type: "wire", authorPeer: buyerPeer, frame: parsedCancel.frame },
      { now: NOW + 4_500, requireActionSignatures: true },
    );
    expect(cancelAccepted).toMatchObject({ ok: true, state: { state: "joined" } });

    // 4. `pls-agent` `escrow.dispute` (`requestedSplit: []`, `sig`) & `escrow.settled` (`by`, `proposalId: ""`, `sig`) wire parity:
    const fundedState = reduceEscrowState(
      joinedRes.state,
      {
        type: "chain.funding_verified",
        at: NOW + 5_000,
        address: built.derived.address,
        utxos: [{ txid: "bb".repeat(32), vout: 0, sats: 85_000, confirmations: 1 }],
      },
      { now: NOW + 5_000 },
    );
    if (!fundedState.ok) throw new Error(fundedState.reason);

    const signedDispute = signEscrowDispute(SK_BUYER, {
      contractId,
      ts: NOW + 6_000,
      openedBy: "buyer",
      reason: "Deliverable hash mismatch",
      evidence: [{ fileId: "pf_ev01", name: "build.log", size: 512, sha256: "cd".repeat(32) }],
    });
    expect(
      toHex(
        computeEscrowDisputeDigest({
          contractId,
          ts: NOW + 6_000,
          openedBy: "buyer",
          reason: "Deliverable hash mismatch",
          evidence: [{ sha256: "cd".repeat(32) }],
        }),
      ),
    ).toBe(
      toHex(
        sha256(
          new TextEncoder().encode(
            `ghostly-pls-escrow/1 dispute\n${contractId}\n${NOW + 6_000}\nbuyer\nDeliverable hash mismatch\n${"cd".repeat(32)}`,
          ),
        ),
      ),
    );
    const plsAgentDisputeWire = JSON.stringify({
      t: "escrow",
      v: 1,
      op: "escrow.dispute",
      id: contractId,
      ts: NOW + 6_000,
      openedBy: "buyer",
      reason: "Deliverable hash mismatch",
      requestedSplit: [],
      evidence: [{ fileId: "pf_ev01", name: "build.log", size: 512, sha256: "cd".repeat(32) }],
      sig: signedDispute.sig,
    });
    const parsedDispute = parseEscrowFrame(plsAgentDisputeWire, NOW + 6_000);
    expect(parsedDispute.ok).toBe(true);
    if (!parsedDispute.ok || parsedDispute.frame.op !== "escrow.dispute") return;
    expect(
      verifyEscrowDispute({
        xonly: buyerBind.xonly,
        sig: signedDispute.sig,
        contractId,
        ts: NOW + 6_000,
        openedBy: "buyer",
        reason: "Deliverable hash mismatch",
        evidence: parsedDispute.frame.evidence,
      }),
    ).toBe(true);

    // Tampering with reason invalidates sig in reduceEscrowState:
    expect(
      reduceEscrowState(
        fundedState.state,
        {
          type: "wire",
          authorPeer: buyerPeer,
          frame: { ...parsedDispute.frame, reason: "Mutated dispute reason" },
        },
        { now: NOW + 6_000 },
      ),
    ).toMatchObject({ ok: false, code: "invalid_signature" });

    const disputedRes = reduceEscrowState(
      fundedState.state,
      { type: "wire", authorPeer: buyerPeer, frame: parsedDispute.frame },
      { now: NOW + 6_000, requireActionSignatures: true },
    );
    expect(disputedRes).toMatchObject({ ok: true, state: { state: "disputed" } });
    if (!disputedRes.ok) return;

    const signedSettled = signEscrowSettled(SK_SELLER, {
      contractId,
      ts: NOW + 7_000,
      by: "seller",
      resolution: "release",
      settlementTxid: "55".repeat(32),
    });
    expect(
      toHex(
        computeEscrowSettledDigest({
          contractId,
          ts: NOW + 7_000,
          by: "seller",
          resolution: "release",
          settlementTxid: "55".repeat(32),
        }),
      ),
    ).toBe(
      toHex(
        sha256(
          new TextEncoder().encode(
            `ghostly-pls-escrow/1 settled\n${contractId}\n${NOW + 7_000}\nseller\n\nrelease\n${"55".repeat(32)}`,
          ),
        ),
      ),
    );
    const plsAgentSettledWire = JSON.stringify({
      t: "escrow",
      v: 1,
      op: "escrow.settled",
      id: contractId,
      ts: NOW + 7_000,
      by: "seller",
      proposalId: "",
      resolution: "release",
      settlementTxid: "55".repeat(32),
      sig: signedSettled.sig,
    });
    const parsedSettled = parseEscrowFrame(plsAgentSettledWire, NOW + 7_000);
    expect(parsedSettled.ok).toBe(true);
    if (!parsedSettled.ok || parsedSettled.frame.op !== "escrow.settled") return;
    expect(
      verifyEscrowSettled({
        xonly: sellerBind.xonly,
        sig: signedSettled.sig,
        contractId,
        ts: NOW + 7_000,
        by: "seller",
        resolution: "release",
        settlementTxid: "55".repeat(32),
      }),
    ).toBe(true);
    expect(
      verifyEscrowCancel({
        xonly: buyerBind.xonly,
        sig: signedCancelBuyer.sig,
        contractId,
        ts: NOW + 4_500,
        by: "buyer",
      }),
    ).toBe(true);

    // Mismatched `by` vs `authorPeer` or tampered txid is rejected:
    expect(
      reduceEscrowState(
        disputedRes.state,
        { type: "wire", authorPeer: buyerPeer, frame: parsedSettled.frame },
        { now: NOW + 7_000 },
      ),
    ).toMatchObject({ ok: false, code: "invalid_signature" });

    const settledHintRes = reduceEscrowState(
      disputedRes.state,
      { type: "wire", authorPeer: sellerPeer, frame: parsedSettled.frame },
      { now: NOW + 7_000, requireActionSignatures: true },
    );
    expect(settledHintRes).toMatchObject({
      ok: true,
      state: { state: "disputed", peerClaimedTxid: "55".repeat(32) },
    });
  });

  it("R4-B1 rejects far-future ts frames and prevents +5-minute clock skew from locking out other roles", () => {
    const { contractId, funded, derived } = bootstrapR4Confirmed("esc_r4futurets01");
    const refundOutputs = [{ address: BUYER_PAYOUT, sats: 84_820 }];
    const buyerRefundPsbts = buildSignedEscrowPsbtMetadata({
      secretKey: SK_BUYER,
      derived,
      utxos: funded.verifiedUtxos,
      outputs: refundOutputs,
    });

    // 1. Far-future `ts: Number.MAX_SAFE_INTEGER` (even without passing explicit options.now) is rejected with invalid_frame:
    expect(
      reduceEscrowState(funded, {
        type: "wire",
        authorPeer: buyerPeer,
        frame: {
          t: "escrow",
          v: 1,
          op: "escrow.cosign",
          id: contractId,
          ts: Number.MAX_SAFE_INTEGER,
          proposalId: "sp_max_ts_lock",
          intent: "refund",
          maxFeePercent: 10,
          outputs: refundOutputs,
          feeSats: 180,
          psbtsMetadata: buyerRefundPsbts,
        },
      }),
    ).toMatchObject({ ok: false, code: "invalid_frame" });

    expect(
      reduceEscrowState(
        funded,
        {
          type: "wire",
          authorPeer: buyerPeer,
          frame: {
            t: "escrow",
            v: 1,
            op: "escrow.dispute",
            id: contractId,
            ts: NOW + 1_000_000,
            openedBy: "buyer",
            reason: "Too far ahead of receiver clock",
            evidence: [],
          },
        },
        { now: NOW + 10_000 },
      ),
    ).toMatchObject({ ok: false, code: "invalid_frame" });

    // 2. Buyer stamps +299,000 ms ahead (just inside 5-minute MESSAGE_CLOCK_SKEW_MS) at receiverNow = NOW + 10_000:
    const receiverT = NOW + 10_000;
    const skewedBuyerCosign = reduceEscrowState(
      funded,
      {
        type: "wire",
        authorPeer: buyerPeer,
        frame: {
          t: "escrow",
          v: 1,
          op: "escrow.cosign",
          id: contractId,
          ts: receiverT + 299_000,
          proposalId: "sp_skewed_buyer1",
          intent: "refund",
          maxFeePercent: 10,
          outputs: refundOutputs,
          feeSats: 180,
          psbtsMetadata: buyerRefundPsbts,
        },
      },
      { now: receiverT },
    );
    expect(skewedBuyerCosign).toMatchObject({
      ok: true,
      state: { state: "settling", activeProposalAcceptedAt: receiverT },
    });
    if (!skewedBuyerCosign.ok) return;

    // 1 second later (`receiverT + 1_000`), Seller opens an honest dispute (`ts: receiverT + 1_000`) and Arbitrator issues a ruling (`ts: receiverT + 2_000`) without waiting 5 minutes!
    const honestSellerDispute = reduceEscrowState(
      skewedBuyerCosign.state,
      {
        type: "wire",
        authorPeer: sellerPeer,
        frame: {
          t: "escrow",
          v: 1,
          op: "escrow.dispute",
          id: contractId,
          ts: receiverT + 1_000,
          openedBy: "seller",
          reason: "Honest clock dispute",
          evidence: [],
        },
      },
      { now: receiverT + 1_000 },
    );
    expect(honestSellerDispute).toMatchObject({ ok: true, state: { state: "disputed" } });
    if (!honestSellerDispute.ok) return;

    const releaseOutputs = [{ address: SELLER_PAYOUT, sats: 84_820 }];
    const arbAwardPsbts = buildSignedEscrowPsbtMetadata({
      secretKey: SK_ARB,
      derived,
      utxos: funded.verifiedUtxos,
      outputs: releaseOutputs,
    });
    const honestArbAward = reduceEscrowState(
      honestSellerDispute.state,
      {
        type: "wire",
        authorPeer: arbPeer,
        frame: {
          t: "escrow",
          v: 1,
          op: "escrow.cosign",
          id: contractId,
          ts: receiverT + 2_000,
          proposalId: "sp_honest_arb01",
          intent: "dispute_award",
          maxFeePercent: 10,
          outputs: releaseOutputs,
          feeSats: 180,
          psbtsMetadata: arbAwardPsbts,
        },
      },
      { now: receiverT + 2_000 },
    );
    expect(honestArbAward).toMatchObject({
      ok: true,
      state: { state: "settling", activeProposal: { proposalId: "sp_honest_arb01" } },
    });
  });

  it("R4-B2 blocks proposed-then-cancelled funding bypass when 3-of-3 contractSigs or seller payoutAddress were never bound", () => {
    const contractId = "esc_r4cancelbypass";
    const buyerBind = signEscrowRoleBind(SK_BUYER, {
      contractId,
      role: "buyer",
      ghostlyPeerKey: buyerPeer,
      termsHash: TERMS_HASH,
    });
    const sellerBind = signEscrowRoleBind(SK_SELLER, {
      contractId,
      role: "seller",
      ghostlyPeerKey: sellerPeer,
      termsHash: TERMS_HASH,
    });
    const arbBind = signEscrowRoleBind(SK_ARB, {
      contractId,
      role: "arbitrator",
      ghostlyPeerKey: arbPeer,
      termsHash: TERMS_HASH,
    });

    const init = createEscrowMachineState(
      buyerPeer,
      {
        t: "escrow",
        v: 1,
        op: "escrow.propose",
        id: contractId,
        ts: NOW,
        title: "Unsigned cancel bypass repro",
        network: "mutinynet",
        collateralType: "taproot-v0",
        amountSats: 85_000,
        sellerBondSats: 0,
        minConfirmations: 1,
        timelockBlocks: 0,
        termsHash: TERMS_HASH,
        quorum: 1,
        roles: {
          buyer: {
            peer: buyerPeer,
            xonly: buyerBind.xonly,
            payoutAddress: BUYER_PAYOUT,
            roleBindSig: buyerBind.roleBindSig,
          },
          seller: { peer: sellerPeer },
          arbitrator: { peer: arbPeer },
        },
      },
      { now: NOW },
    );
    if (!init.ok) throw new Error(init.reason);

    // Seller and Arbitrator bind xonly + roleBindSig ONLY (populating `recomputedAddress` while `state` stays `proposed`, with NO contractSigs and NO seller.payoutAddress):
    const s1 = reduceEscrowState(
      init.state,
      {
        type: "wire",
        authorPeer: sellerPeer,
        frame: {
          t: "escrow",
          v: 1,
          op: "escrow.join",
          id: contractId,
          ts: NOW + 1_000,
          role: "seller",
          xonly: sellerBind.xonly,
          roleBindSig: sellerBind.roleBindSig,
        },
      },
      { now: NOW + 1_000 },
    );
    if (!s1.ok) throw new Error(s1.reason);

    const s2 = reduceEscrowState(
      s1.state,
      {
        type: "wire",
        authorPeer: arbPeer,
        frame: {
          t: "escrow",
          v: 1,
          op: "escrow.join",
          id: contractId,
          ts: NOW + 2_000,
          role: "arbitrator",
          xonly: arbBind.xonly,
          roleBindSig: arbBind.roleBindSig,
        },
      },
      { now: NOW + 2_000 },
    );
    if (!s2.ok) throw new Error(s2.reason);
    expect(s2.state.state).toBe("proposed");
    expect(s2.state.recomputedAddress).toBeDefined();

    // Buyer cancels unilaterally in `proposed`:
    const cancelled = reduceEscrowState(
      s2.state,
      {
        type: "wire",
        authorPeer: buyerPeer,
        frame: { t: "escrow", v: 1, op: "escrow.cancel", id: contractId, ts: NOW + 3_000 },
      },
      { now: NOW + 3_000 },
    );
    if (!cancelled.ok) throw new Error(cancelled.reason);
    expect(cancelled.state.state).toBe("cancelled");

    // `chain.funding_verified` MUST NOT lift this unsigned cancelled proposal into `funded_confirmed`!
    expect(
      reduceEscrowState(
        cancelled.state,
        {
          type: "chain.funding_verified",
          at: NOW + 4_000,
          address: cancelled.state.recomputedAddress!,
          utxos: [{ txid: "cc".repeat(32), vout: 0, sats: 85_000, confirmations: 2 }],
        },
        { now: NOW + 4_000 },
      ),
    ).toMatchObject({ ok: false, code: "incomplete_signatures" });
  });

  it("R4-B3 rejects 5,000-deep nested raw.op arrays, JSON strings, and objects without RangeError stack overflow", () => {
    let deepArray: unknown = "escrow.cancel";
    let deepObject: Record<string, unknown> = { leaf: 1 };
    for (let i = 0; i < 5_000; i++) {
      deepArray = [deepArray];
      deepObject = { nested: deepObject };
    }

    // 1. 5,000-deep `raw.op` array (fits under 32 KiB JSON but previously blew stack on `String(raw.op)`):
    expect(
      parseEscrowFrame({ t: "escrow", v: 1, id: "esc_12345678", ts: NOW, op: deepArray }, NOW),
    ).toMatchObject({ ok: false, code: "invalid_frame" });

    // 2. 5,000-deep JSON strings in `parseEscrowFrame` and `parsePlsMarketBlock`:
    const deepJsonText = `${"{".repeat(5_000)}${"}".repeat(5_000)}`;
    expect(parseEscrowFrame(deepJsonText, NOW)).toMatchObject({ ok: false, code: "invalid_frame" });
    expect(parsePlsMarketBlock(`\`\`\`pls-market\n${"[".repeat(5_000)}${"]".repeat(5_000)}\n\`\`\``)).toMatchObject({
      ok: false,
      code: "invalid_frame",
    });

    // 3. 5,000-deep object in `plsCanonicalJson` throws structured PlsEscrowError, never RangeError:
    expect(() => plsCanonicalJson(deepObject)).toThrow(PlsEscrowError);
  });

  it("R4-B4 invalidates stale activeProposal / dispute_award when UTXO outpoints swap or confirmations reorg below minConfirmations", () => {
    const { contractId, funded, derived } = bootstrapR4Confirmed("esc_r4utxoswap01", 2);
    const releaseOutputs = [{ address: SELLER_PAYOUT, sats: 84_820 }];

    // Dispute + arbitrator `dispute_award` spending original UTXO `"aa".repeat(32):0`:
    const disputed = reduceEscrowState(
      funded,
      {
        type: "wire",
        authorPeer: buyerPeer,
        frame: {
          t: "escrow",
          v: 1,
          op: "escrow.dispute",
          id: contractId,
          ts: NOW + 10_000,
          openedBy: "buyer",
          reason: "Initial dispute",
          evidence: [],
        },
      },
      { now: NOW + 10_000 },
    );
    if (!disputed.ok) throw new Error(disputed.reason);

    const oldAwardPsbts = buildSignedEscrowPsbtMetadata({
      secretKey: SK_ARB,
      derived,
      utxos: funded.verifiedUtxos,
      outputs: releaseOutputs,
    });
    const settlingOld = reduceEscrowState(
      disputed.state,
      {
        type: "wire",
        authorPeer: arbPeer,
        frame: {
          t: "escrow",
          v: 1,
          op: "escrow.cosign",
          id: contractId,
          ts: NOW + 11_000,
          proposalId: "sp_old_utxo_aw1",
          intent: "dispute_award",
          maxFeePercent: 10,
          outputs: releaseOutputs,
          feeSats: 180,
          psbtsMetadata: oldAwardPsbts,
        },
      },
      { now: NOW + 11_000 },
    );
    if (!settlingOld.ok) throw new Error(settlingOld.reason);
    expect(settlingOld.state.state).toBe("settling");
    expect(settlingOld.state.activeProposal?.proposalId).toBe("sp_old_utxo_aw1");

    // Reorg / RBF replaces `"aa".repeat(32):0` with `"dd".repeat(32):1` at 2 confirmations:
    const afterSwap = reduceEscrowState(
      settlingOld.state,
      {
        type: "chain.funding_verified",
        at: NOW + 12_000,
        address: derived.address,
        utxos: [{ txid: "dd".repeat(32), vout: 1, sats: 85_000, confirmations: 2 }],
      },
      { now: NOW + 12_000 },
    );
    expect(afterSwap.ok).toBe(true);
    if (!afterSwap.ok) return;
    expect(afterSwap.state.state).toBe("disputed");
    expect(afterSwap.state.activeProposal).toBeUndefined();
    expect(afterSwap.state.arbitratorProposal).toBeUndefined();
    expect(afterSwap.state.clientProposal).toBeUndefined();

    // Now Buyer can propose a cooperative settlement spending the NEW UTXO `"dd".repeat(32):1`:
    const newCoopPsbts = buildSignedEscrowPsbtMetadata({
      secretKey: SK_BUYER,
      derived,
      utxos: afterSwap.state.verifiedUtxos,
      outputs: releaseOutputs,
    });
    const freshCoop = reduceEscrowState(
      afterSwap.state,
      {
        type: "wire",
        authorPeer: buyerPeer,
        frame: {
          t: "escrow",
          v: 1,
          op: "escrow.cosign",
          id: contractId,
          ts: NOW + 13_000,
          proposalId: "sp_new_utxo_cp1",
          intent: "release",
          maxFeePercent: 10,
          outputs: releaseOutputs,
          feeSats: 180,
          psbtsMetadata: newCoopPsbts,
        },
      },
      { now: NOW + 13_000 },
    );
    expect(freshCoop).toMatchObject({
      ok: true,
      state: { activeProposal: { proposalId: "sp_new_utxo_cp1" } },
    });

    // Also verify block reorg dropping confirmations below minConfirmations (2 -> 1) updates confirmations cleanly:
    const reorged = reduceEscrowState(
      funded,
      {
        type: "chain.funding_verified",
        at: NOW + 14_000,
        address: derived.address,
        utxos: [{ txid: "aa".repeat(32), vout: 0, sats: 85_000, confirmations: 1 }],
      },
      { now: NOW + 14_000 },
    );
    expect(reorged).toMatchObject({
      ok: true,
      state: { state: "funded_mempool", confirmations: 1 },
    });
  });

  it("R4-B5 binds pls-market/1 ghostlyPeer by default, rejects invisible zero-width titles, and guards null leaves/roles", () => {
    const claimedPeer = toZ32(new Uint8Array(32).fill(44));
    const refNowSec = 1_795_900_200;

    const listingWithPeer = signPlsMarketListing(SK_OUTSIDER, {
      id: "pls-default-bind",
      listingType: "arbitrator",
      title: "Peer-bound listing",
      summary: "Requires senderPeer by default",
      description: "",
      priceSats: 500,
      status: "active",
      ghostlyPeer: claimedPeer,
      createdAt: refNowSec - 5,
    });
    const fenced = formatPlsMarketBlock(listingWithPeer);

    // Rejected by default when caller omits senderPeer:
    expect(verifyPlsMarketListing(listingWithPeer, { now: refNowSec })).toBe(false);
    expect(parsePlsMarketBlock(fenced, { now: refNowSec })).toMatchObject({ ok: false, code: "invalid_signature" });
    expect(reducePlsMarketListings([listingWithPeer, fenced], { now: refNowSec })).toEqual([]);

    // Accepted when senderPeer matches OR tool explicitly opts into allowUnboundSender:
    expect(verifyPlsMarketListing(listingWithPeer, { now: refNowSec, senderPeer: claimedPeer })).toBe(true);
    expect(verifyPlsMarketListing(listingWithPeer, { now: refNowSec, allowUnboundSender: true })).toBe(true);

    // Invisible / zero-width / line-separator titles are rejected:
    for (const invisibleTitle of ["\u200b\u200b", "\ufeff", "\u2060", "\u00ad", "Line\u2028Break", "\u200d\u200d", "\u2800"]) {
      expect(() =>
        signPlsMarketListing(SK_ARB, {
          id: "pls-hidden-txt",
          listingType: "offer",
          title: invisibleTitle,
          summary: "",
          description: "",
          status: "active",
          createdAt: refNowSec - 5,
        }),
      ).toThrow(PlsEscrowError);
    }

    // Hostile `derived.leaves: [null]` and `current.roles.buyer: null` return `{ ok: false }` without TypeError:
    const { funded, derived } = bootstrapR4Confirmed("esc_r4nullguards1");
    expect(
      validateEscrowSpendPlan({
        derived: { ...derived, leaves: [null as never] },
        utxos: funded.verifiedUtxos,
        outputs: [{ address: SELLER_PAYOUT, sats: 84_820 }],
      }),
    ).toMatchObject({ ok: false, code: "invalid_psbt_or_tx" });

    expect(
      reduceEscrowState(
        { ...funded, roles: { ...funded.roles, buyer: null as never } },
        {
          type: "wire",
          authorPeer: sellerPeer,
          frame: { t: "escrow", v: 1, op: "escrow.cancel", id: funded.id, ts: NOW + 20_000 },
        },
        { now: NOW + 20_000 },
      ),
    ).toMatchObject({ ok: false, code: "invalid_frame" });
  });
});
