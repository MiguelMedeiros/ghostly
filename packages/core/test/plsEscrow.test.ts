// covers: payments.escrow.protocol
import { describe, expect, it } from "vitest";
import { hexToBytes as fromHex } from "@noble/curves/utils.js";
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
  checkEscrowAddressReuse,
  checkStatusCard,
  computePlsMarketListingDigest,
  computeTapscriptSighash,
  createEscrowMachineState,
  derivePlsEscrowTaproot,
  encodeEscrowFrame,
  escrowXonlyPubkeyFromSecret,
  formatPlsContractFile,
  formatPlsMarketBlock,
  normalizeEscrowXonlyPubkey,
  parseEscrowFrame,
  parsePlsMarketBlock,
  plsCanonicalJson,
  plsHashFromJsonHex,
  readStatusCard,
  reduceEscrowState,
  reducePlsMarketListings,
  signEscrowRoleBind,
  signEscrowTapscriptSpend,
  signPlsContractDigest,
  signPlsMarketListing,
  statusCardText,
  toZ32,
  validateEscrowPayoutAddress,
  validateEscrowSpendPlan,
  verifyEscrowAddress,
  verifyEscrowCosign,
  verifyEscrowRoleBind,
  verifyPlsContractSignature,
  verifyPlsMarketListing,
  type EscrowCard,
  type EscrowCosignFrame,
  type EscrowProposeFrame,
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

const NOW = 1_796_040_000_000;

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

    // `web_compat.rs` Mainnet vector works ONLY under the explicit test-only flag and fails closed without it.
    const mainnetVec = derivePlsEscrowTaproot(
      {
        buyerXonly: BUYER_VEC,
        sellerXonly: SELLER_VEC,
        arbitrators: [ARB1_VEC, ARB2_VEC],
        quorum: 2,
        termsHash: TERMS_HASH,
        amountSats: 50_000,
        network: "bitcoin",
      },
      { __unsafeAllowMainnetForTests: true },
    );
    expect(mainnetVec.address).toBe("bc1p0nhum0qksu4ryzq7z03vgvf3hth0j4r8yhtgpcmma8ms704f97wqavynqy");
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
        buyer: { peer: buyerPeer, xonly: buyerBind.xonly, roleBindSig: buyerBind.roleBindSig },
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
        outputs: [{ address: GOLDEN_SPEND.destAddress, sats: 84_820 }],
        feeSats: 180,
        psbtsMetadata: [{ psbtHex: "70736274ff0100000000", pubkeys: [`02${PK_BUYER}`, `02${PK_SELLER}`] }],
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
        buyer: { peer: buyerPeer, xonly: buyerBind.xonly, roleBindSig: buyerBind.roleBindSig },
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

    const makeCosign = (proposalId: string, intent: EscrowCosignFrame["intent"], feeSats: number, ts: number): EscrowCosignFrame => ({
      t: "escrow",
      v: 1,
      op: "escrow.cosign",
      id: contractId,
      ts,
      proposalId,
      intent,
      maxFeePercent: 10,
      outputs: [{ address: GOLDEN_SPEND.destAddress, sats: 85_000 - feeSats }],
      feeSats,
      psbtsMetadata: [{ psbtHex: "70736274ff0100000000", pubkeys: [`02${PK_SELLER}`, `02${PK_ARB}`] }],
    });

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
        buyer: { peer: buyerPeer },
        seller: { peer: sellerPeer, payoutAddress: GOLDEN_SPEND.destAddress },
        arbitrator: { peer: arbPeer },
      },
    };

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
      createdAt: 1_796_040_100,
    });

    expect(arbListing.kind).toBe(PLS_MARKET_KIND);
    expect(arbListing.authorXonly).toBe(PK_ARB);
    expect(arbListing.sig).toMatch(/^[0-9a-f]{128}$/);
    expect(verifyPlsMarketListing(arbListing)).toBe(true);

    // Digest changes whenever title, summary, description, priceSats, status, or ghostlyPeer changes
    const d1 = computePlsMarketListingDigest(arbListing);
    const d2 = computePlsMarketListingDigest({ ...arbListing, priceSats: null });
    expect(d1).not.toEqual(d2);

    // Tampering with any signed field invalidates BIP-340 verification
    expect(verifyPlsMarketListing({ ...arbListing, title: "Tampered Title" })).toBe(false);
    expect(verifyPlsMarketListing({ ...arbListing, priceSats: 0 })).toBe(false);
    expect(verifyPlsMarketListing({ ...arbListing, authorXonly: PK_BUYER })).toBe(false);
    expect(verifyPlsMarketListing({ ...arbListing, ghostlyPeer: sellerZ32Peer })).toBe(false);
    expect(verifyPlsMarketListing({ ...arbListing, ghostlyPeer: "not-a-valid-52-char-z32-key" })).toBe(false);

    // Fenced ```pls-market block round-trip inside chat/group prose
    const fenced = formatPlsMarketBlock(arbListing);
    const chatMessage = `Available to arbitrate Signet escrows this week:\n\n${fenced}\n\nDM or mention to invite.`;
    const parsed = parsePlsMarketBlock(chatMessage);
    expect(parsed).toEqual({ ok: true, listing: arbListing });

    // Rejects tampered block, missing fence, unclosed fence (in linear O(n) time without ReDoS), or multiple fences
    const tamperedFence = fenced.replace("1500", "999999");
    expect(parsePlsMarketBlock(tamperedFence)).toMatchObject({ ok: false, code: "invalid_signature" });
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
      createdAt: 1_796_040_010,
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
      createdAt: 1_796_040_050,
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
      createdAt: 1_796_040_030,
    });
    // Listing closed in the exact same Unix second as its open (`createdAt = 1_796_040_020`) stays closed in any gossip order
    const ephemeralOpen = signPlsMarketListing(SK_ARB, {
      id: "pls-temp-slot",
      listingType: "arbitrator",
      title: "Weekend arbitration slot",
      summary: "",
      description: "",
      status: "active",
      createdAt: 1_796_040_020,
    });
    const ephemeralClose = signPlsMarketListing(SK_ARB, {
      id: "pls-temp-slot",
      listingType: "arbitrator",
      title: "Weekend arbitration slot",
      summary: "",
      description: "",
      status: "closed",
      createdAt: 1_796_040_020,
    });

    const forged = { ...v2Updated, priceSats: 1_000 };

    const reducedForward = reducePlsMarketListings([
      formatPlsMarketBlock(v1),
      forged,
      "```pls-market\n{not-json}\n```",
      v2Updated,
      otherAuthorSameId,
      ephemeralOpen,
      ephemeralClose,
    ]);
    const reducedReverse = reducePlsMarketListings([
      ephemeralClose,
      ephemeralOpen,
      otherAuthorSameId,
      v2Updated,
      forged,
      v1,
    ]);

    expect(reducedForward).toEqual([v2Updated, otherAuthorSameId]);
    expect(reducedReverse).toEqual(reducedForward);
  });
});
