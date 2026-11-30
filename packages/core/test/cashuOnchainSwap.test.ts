// covers: wallet.cashu.onchain-swap.protocol
import { describe, expect, it } from "vitest";
import { schnorr, secp256k1 } from "@noble/curves/secp256k1.js";
import { bytesToHex as toHex, bytesToNumberBE, hexToBytes as fromHex, numberToBytesBE } from "@noble/curves/utils.js";
import { ripemd160 } from "@noble/hashes/legacy.js";
import { sha256 } from "@noble/hashes/sha2.js";
import { bech32, bech32m, createBase58check } from "@scure/base";
import {
  ALLOWED_ONCHAIN_DESTINATION_TYPES,
  CASHU_ONCHAIN_LIMITS,
  TAPROOT_LEAF_VERSION,
  aggregateBoltzMusigPubkeys,
  buildBoltzReverseClaimTx,
  buildBoltzReverseSwapRequest,
  buildBoltzReverseSwapTree,
  buildCashuMeltOnchainRequest,
  buildCashuMeltQuoteOnchainRequest,
  calculateCashuL1WithdrawalQuote,
  computeTapBranchHash,
  computeTapLeafHash,
  decodeBolt11,
  decodeTx,
  detectMintOnchainMeltSupport,
  encodeBitcoinScriptIntPush,
  encodeBoltzReverseClaimLeafScript,
  encodeBoltzReverseRefundLeafScript,
  encodeTx,
  estimateBoltzReverseClaimVsize,
  formatCashuL1WithdrawalSummary,
  generateBoltzReverseSwapSecrets,
  parseBoltzReversePairInfo,
  parseCashuMeltQuoteOnchainResponse,
  validateCashuOnchainDestination,
  verifyBoltzReverseClaimTx,
  verifyBoltzReverseSwapInvoice,
  verifyBoltzReverseSwapResponse,
  verifyBoltzReverseSwapTree,
  walletModeForBitcoinNetwork,
  zeroizeSwapSecret,
  type BoltzReversePairInfo,
} from "../src/index";

const base58check = createBase58check(sha256);

// ---- Pure-JS BOLT11 Test Fixture Minter ----

const BOLT11_CHARSET = "qpzry9x8gf2tvdw0s3jn54khce6mua7l";
const BOLT11_GEN = [0x3b6a57b2, 0x26508e6d, 0x1ea119fa, 0x3d4233dd, 0x2a1462b3];

function bolt11Polymod(values: number[]): number {
  let chk = 1;
  for (const value of values) {
    const top = chk >>> 25;
    chk = ((chk & 0x1ffffff) << 5) ^ value;
    for (let i = 0; i < 5; i++) {
      if ((top >>> i) & 1) chk ^= BOLT11_GEN[i]!;
    }
  }
  return chk >>> 0;
}

function bolt11ExpandHrp(hrp: string): number[] {
  const high: number[] = [];
  const low: number[] = [];
  for (const ch of hrp) {
    high.push(ch.charCodeAt(0) >>> 5);
    low.push(ch.charCodeAt(0) & 31);
  }
  return [...high, 0, ...low];
}

function intTo5BitWords(value: number, wordCount?: number): number[] {
  if (value === 0) {
    return wordCount ? new Array<number>(wordCount).fill(0) : [0];
  }
  const rev: number[] = [];
  let rem = value;
  while (rem > 0) {
    rev.push(rem & 31);
    rem = Math.floor(rem / 32);
  }
  rev.reverse();
  if (wordCount !== undefined) {
    while (rev.length < wordCount) rev.unshift(0);
  }
  return rev;
}

function bytesTo5BitWords(bytes: Uint8Array): number[] {
  const words: number[] = [];
  let buffer = 0;
  let bits = 0;
  for (const b of bytes) {
    buffer = (buffer << 8) | b;
    bits += 8;
    while (bits >= 5) {
      bits -= 5;
      words.push((buffer >>> bits) & 31);
    }
  }
  if (bits > 0) {
    words.push((buffer << (5 - bits)) & 31);
  }
  return words;
}

function encodeTagField(tag: string, payloadWords: number[]): number[] {
  const tagIdx = BOLT11_CHARSET.indexOf(tag);
  const len = payloadWords.length;
  return [tagIdx, Math.floor(len / 32), len % 32, ...payloadWords];
}

function mintTestBolt11(opts: {
  prefix: "bc" | "tb" | "tbs" | "bcrt";
  amountMsat: bigint | null;
  paymentHashHex?: string;
  createdAtSec?: number;
  expirySec?: number;
  expiryWordsRaw?: number[];
  description?: string;
}): string {
  let amountPart = "";
  if (opts.amountMsat !== null) {
    if (opts.amountMsat % 100n === 0n) {
      amountPart = `${(opts.amountMsat / 100n).toString()}n`;
    } else {
      amountPart = `${(opts.amountMsat * 10n).toString()}p`;
    }
  }
  const hrp = `ln${opts.prefix}${amountPart}`;
  const createdAt = opts.createdAtSec ?? 1_760_000_000;
  const dataWords: number[] = [...intTo5BitWords(createdAt, 7)];

  if (opts.paymentHashHex !== undefined) {
    dataWords.push(...encodeTagField("p", bytesTo5BitWords(fromHex(opts.paymentHashHex))));
  }
  if (opts.description !== undefined) {
    dataWords.push(...encodeTagField("d", bytesTo5BitWords(new TextEncoder().encode(opts.description))));
  }
  if (opts.expiryWordsRaw !== undefined) {
    dataWords.push(...encodeTagField("x", opts.expiryWordsRaw));
  } else if (opts.expirySec !== undefined) {
    dataWords.push(...encodeTagField("x", intTo5BitWords(opts.expirySec)));
  }

  const sigWords = new Array<number>(104).fill(0);
  const checksumInput = [...bolt11ExpandHrp(hrp), ...dataWords, ...sigWords, 0, 0, 0, 0, 0, 0];
  const mod = bolt11Polymod(checksumInput) ^ 1;
  const checksumWords = [0, 1, 2, 3, 4, 5].map((i) => (mod >>> (5 * (5 - i))) & 31);
  const allWords = [...dataWords, ...sigWords, ...checksumWords];
  return `${hrp}1${allWords.map((w) => BOLT11_CHARSET[w]!).join("")}`;
}

function makeStandardAddresses(net: "mainnet" | "testnet" | "regtest") {
  const hrp = net === "mainnet" ? "bc" : net === "regtest" ? "bcrt" : "tb";
  const pkhVer = net === "mainnet" ? 0x00 : 0x6f;
  const shVer = net === "mainnet" ? 0x05 : 0xc4;
  const prog20 = new Uint8Array(20).fill(0x22);
  const prog32 = new Uint8Array(32).fill(0x33);

  return {
    p2tr: bech32m.encode(hrp, [1, ...bech32m.toWords(prog32)]),
    p2wpkh: bech32.encode(hrp, [0, ...bech32.toWords(prog20)]),
    p2wsh: bech32.encode(hrp, [0, ...bech32.toWords(prog32)]),
    p2pkh: base58check.encode( Uint8Array.from([pkhVer, ...prog20]) ),
    p2sh: base58check.encode( Uint8Array.from([shVer, ...prog20]) ),
    p2a: bech32m.encode(hrp, [1, ...bech32m.toWords(Uint8Array.of(0x4e, 0x73))]),
    segwitV2: bech32m.encode(hrp, [2, ...bech32m.toWords(prog32)]),
  };
}

const SAMPLE_BOLTZ_PAIR: BoltzReversePairInfo = {
  pairHash: "a1b2c3d4e5f60718293a4b5c6d7e8f90",
  minInvoiceSats: 25_000,
  maxInvoiceSats: 25_000_000,
  feePercentage: 0.25,
  lockupMinerFeeSats: 140,
  claimMinerFeeSats: 112,
};

describe("WISP / v1.17 Cashu -> Bitcoin Layer 1 Swap Core (cashuOnchainSwap)", () => {
  describe("1. Destination address validation & strict network isolation", () => {
    it("accepts all 5 standard output types on Mainnet, Testnet/Signet, and Regtest", () => {
      expect(ALLOWED_ONCHAIN_DESTINATION_TYPES).toEqual(["p2tr", "p2wpkh", "p2wsh", "p2pkh", "p2sh"]);

      const mainAddrs = makeStandardAddresses("mainnet");
      for (const kind of ALLOWED_ONCHAIN_DESTINATION_TYPES) {
        const res = validateCashuOnchainDestination(mainAddrs[kind], "mainnet", "bitcoin");
        expect(res.ok).toBe(true);
        if (res.ok) {
          expect(res.destination.type).toBe(kind);
          expect(res.destination.walletMode).toBe("mainnet");
          expect(res.destination.bitcoinNetwork).toBe("bitcoin");
        }
      }

      const testAddrs = makeStandardAddresses("testnet");
      for (const kind of ALLOWED_ONCHAIN_DESTINATION_TYPES) {
        const res = validateCashuOnchainDestination(testAddrs[kind], "testnet", "signet");
        expect(res.ok).toBe(true);
        if (res.ok) {
          expect(res.destination.type).toBe(kind);
          expect(res.destination.walletMode).toBe("testnet");
          expect(res.destination.bitcoinNetwork).toBe("signet");
        }
      }

      const regAddrs = makeStandardAddresses("regtest");
      for (const kind of ["p2tr", "p2wpkh", "p2wsh"] as const) {
        const res = validateCashuOnchainDestination(regAddrs[kind], "testnet", "regtest");
        expect(res.ok).toBe(true);
        if (res.ok) {
          expect(res.destination.type).toBe(kind);
        }
      }
    });

    it("rejects BIP-431 Pay-to-Anchor (P2A) and SegWit v2..v16 witness-unknown addresses", () => {
      const mainAddrs = makeStandardAddresses("mainnet");
      const testAddrs = makeStandardAddresses("testnet");
      const regAddrs = makeStandardAddresses("regtest");

      expect(mainAddrs.p2a).toBe("bc1pfeessrawgf");
      expect(testAddrs.p2a).toBe("tb1pfees9rn5nz");
      expect(regAddrs.p2a).toBe("bcrt1pfeesnyr2tx");

      const p2aMain = validateCashuOnchainDestination(mainAddrs.p2a, "mainnet", "bitcoin");
      expect(p2aMain).toMatchObject({ ok: false, code: "unsupported_address_type" });

      const p2aTest = validateCashuOnchainDestination(testAddrs.p2a, "testnet", "signet");
      expect(p2aTest).toMatchObject({ ok: false, code: "unsupported_address_type" });

      const p2aReg = validateCashuOnchainDestination(regAddrs.p2a, "testnet", "regtest");
      expect(p2aReg).toMatchObject({ ok: false, code: "unsupported_address_type" });

      const v2Main = validateCashuOnchainDestination(mainAddrs.segwitV2, "mainnet", "bitcoin");
      expect(v2Main).toMatchObject({ ok: false, code: "unsupported_address_type" });

      const v2Test = validateCashuOnchainDestination(testAddrs.segwitV2, "testnet", "testnet");
      expect(v2Test).toMatchObject({ ok: false, code: "unsupported_address_type" });
    });

    it("blocks cross-network destinations between Mainnet, Signet/Testnet, and Regtest", () => {
      const mainAddrs = makeStandardAddresses("mainnet");
      const testAddrs = makeStandardAddresses("testnet");
      const regAddrs = makeStandardAddresses("regtest");

      // Testnet Cashu -> Mainnet bc1 / 1... / 3... MUST fail with network_mismatch
      expect(validateCashuOnchainDestination(mainAddrs.p2tr, "testnet", "signet")).toMatchObject({
        ok: false,
        code: "network_mismatch",
      });
      expect(validateCashuOnchainDestination(mainAddrs.p2pkh, "testnet")).toMatchObject({
        ok: false,
        code: "network_mismatch",
      });

      // Mainnet Cashu -> Testnet tb1 / m... / bcrt1... MUST fail with network_mismatch
      expect(validateCashuOnchainDestination(testAddrs.p2tr, "mainnet", "bitcoin")).toMatchObject({
        ok: false,
        code: "network_mismatch",
      });
      expect(validateCashuOnchainDestination(testAddrs.p2sh, "mainnet")).toMatchObject({
        ok: false,
        code: "network_mismatch",
      });
      expect(validateCashuOnchainDestination(regAddrs.p2wpkh, "mainnet")).toMatchObject({
        ok: false,
        code: "network_mismatch",
      });

      // Signet vs Regtest SegWit HRP mismatch
      expect(validateCashuOnchainDestination(regAddrs.p2tr, "testnet", "signet")).toMatchObject({
        ok: false,
        code: "network_mismatch",
      });
      expect(validateCashuOnchainDestination(testAddrs.p2tr, "testnet", "regtest")).toMatchObject({
        ok: false,
        code: "network_mismatch",
      });

      // Conflicting walletMode vs bitcoinNetwork parameter
      expect(validateCashuOnchainDestination(mainAddrs.p2tr, "testnet", "bitcoin")).toMatchObject({
        ok: false,
        code: "network_mismatch",
      });
      expect(walletModeForBitcoinNetwork("bitcoin")).toBe("mainnet");
      expect(walletModeForBitcoinNetwork("mutinynet")).toBe("testnet");
    });
  });

  describe("2. BIP-327 MuSig2 KeyAgg & tweaking vectors", () => {
    const BIP327_PK = {
      pk0: "02F9308A019258C31049344F85F89D5229B531C845836F99B08601F113BCE036F9",
      pk1: "03DFF1D77F2A671C5F36183726DB2341BE58FEAE1DA2DECED843240F7B502BA659",
      pk2: "023590A94E768F8E1815C2F24B4D80A8E3149316C3518CE7B7AD338368D038CA66",
      pk7: "03F9308A019258C31049344F85F89D5229B531C845836F99B08601F113BCE036F9",
    };

    it("matches official BIP-327 key_agg_vectors.json test cases byte-for-byte", () => {
      const v0 = aggregateBoltzMusigPubkeys([BIP327_PK.pk0, BIP327_PK.pk1, BIP327_PK.pk2]);
      expect(v0.ok).toBe(true);
      if (v0.ok) {
        expect(v0.keyAgg.aggPubkeyXonlyHex).toBe(
          "90539eede565f5d054f32cc0c220126889ed1e5d193baf15aef344fe59d4610c",
        );
      }

      // Order sensitivity (Boltz server key first vs client key first produces distinct keys!)
      const v1 = aggregateBoltzMusigPubkeys([BIP327_PK.pk2, BIP327_PK.pk1, BIP327_PK.pk0]);
      expect(v1.ok).toBe(true);
      if (v1.ok) {
        expect(v1.keyAgg.aggPubkeyXonlyHex).toBe(
          "6204de8b083426dc6eaf9502d27024d53fc826bf7d2012148a0575435df54b2b",
        );
      }

      // All-identical pubkeys [0, 0, 0] (no second distinct key pk2 -> every key uses KeyAgg coefficient)
      const v2 = aggregateBoltzMusigPubkeys([BIP327_PK.pk0, BIP327_PK.pk0, BIP327_PK.pk0]);
      expect(v2.ok).toBe(true);
      if (v2.ok) {
        expect(v2.keyAgg.aggPubkeyXonlyHex).toBe(
          "b436e3bad62b8cd409969a224731c193d051162d8c5ae8b109306127da3aa935",
        );
      }

      // Duplicate pairs [pk0, pk0, pk1, pk1]
      const v3 = aggregateBoltzMusigPubkeys([
        BIP327_PK.pk0,
        BIP327_PK.pk0,
        BIP327_PK.pk1,
        BIP327_PK.pk1,
      ]);
      expect(v3.ok).toBe(true);
      if (v3.ok) {
        expect(v3.keyAgg.aggPubkeyXonlyHex).toBe(
          "69bc22bfa5d106306e48a20679de1d7389386124d07571d0d872686028c26a3e",
        );
      }

      // Opposite-parity points [pk0, -pk0] (does NOT cancel to infinity because pk2 = -pk0 gets coeff=1!)
      const v4 = aggregateBoltzMusigPubkeys([BIP327_PK.pk0, BIP327_PK.pk7]);
      expect(v4.ok).toBe(true);
      if (v4.ok) {
        expect(v4.keyAgg.aggPubkeyXonlyHex).toBe(
          "a886a992e178fb725fa308586018634d0936ae8cc27299675d90947ffce0b4a6",
        );
      }
    });

    it("applies x-only TapTweak with even-Y normalization and rejects invalid pubkeys or tweaks", () => {
      const untweaked = aggregateBoltzMusigPubkeys([BIP327_PK.pk0, BIP327_PK.pk1]);
      expect(untweaked.ok).toBe(true);
      if (!untweaked.ok) return;

      const tweak = sha256(new TextEncoder().encode("test-taproot-merkle-root"));
      const tweaked = aggregateBoltzMusigPubkeys([BIP327_PK.pk0, BIP327_PK.pk1], [tweak], [true]);
      expect(tweaked.ok).toBe(true);
      if (!tweaked.ok) return;

      // Cross-verify against independent BIP-341 lift_x(internalXonly) + t*G
      const liftedEven = schnorr.utils.lift_x(bytesToNumberBE(untweaked.keyAgg.aggPubkeyXonly));
      const expectedPt = liftedEven.add(secp256k1.Point.BASE.multiply(bytesToNumberBE(tweak)));
      expect(tweaked.keyAgg.aggPubkeyXonlyHex).toBe(toHex(numberToBytesBE(expectedPt.x, 32)));
      expect(tweaked.keyAgg.parity).toBe((expectedPt.y & 1n) === 1n ? 1 : 0);

      // Reject < 2 keys, invalid curve point, uncompressed 65-byte key, and tweak >= curve order n
      expect(aggregateBoltzMusigPubkeys([BIP327_PK.pk0])).toMatchObject({
        ok: false,
        code: "invalid_pubkey",
      });
      expect(
        aggregateBoltzMusigPubkeys([
          "020000000000000000000000000000000000000000000000000000000000000005",
          BIP327_PK.pk1,
        ]),
      ).toMatchObject({ ok: false, code: "invalid_pubkey" });
      expect(
        aggregateBoltzMusigPubkeys(
          [BIP327_PK.pk0, BIP327_PK.pk1],
          ["fffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141"],
          [true],
        ),
      ).toMatchObject({ ok: false, code: "invalid_tweak" });
    });
  });

  describe("3. Boltz v2 secrets, BOLT11 preimage/amount guards, and golden Taproot Reverse Swap claim", () => {
    it("generates CSPRNG secrets and zeroizes secret buffers cleanly", () => {
      const gen = generateBoltzReverseSwapSecrets();
      expect(gen.ok).toBe(true);
      if (!gen.ok) return;

      expect(gen.secrets.preimage).toHaveLength(32);
      expect(gen.secrets.claimSecretKey).toHaveLength(32);
      expect(gen.secrets.claimPublicKey).toHaveLength(33);
      expect(gen.secrets.claimXonlyPubkey).toHaveLength(32);
      expect(gen.secrets.preimageHashHex).toBe(toHex(sha256(gen.secrets.preimage)));
      expect(gen.secrets.preimageHash160Hex).toBe(toHex(ripemd160(gen.secrets.preimageHash)));

      zeroizeSwapSecret(gen.secrets.preimage);
      zeroizeSwapSecret(gen.secrets.claimSecretKey);
      expect(gen.secrets.preimage.every((b) => b === 0)).toBe(true);
      expect(gen.secrets.claimSecretKey.every((b) => b === 0)).toBe(true);
      zeroizeSwapSecret(null);
      zeroizeSwapSecret(undefined);
    });

    it("verifies canonical boltz-core hash160 + checksigverify swapTree and claims across all 5 address types", () => {
      const secretsRes = generateBoltzReverseSwapSecrets({
        preimage: "11".repeat(32),
        claimSecretKey: "22".repeat(32),
      });
      expect(secretsRes.ok).toBe(true);
      if (!secretsRes.ok) return;
      const { secrets } = secretsRes;

      const boltzServerSk = fromHex("33".repeat(32));
      const refundPublicKeyHex = toHex(secp256k1.getPublicKey(boltzServerSk, true));
      const timeoutBlockHeight = 250_500;
      const invoiceAmountSats = 50_000;
      const onchainAmountSats = 49_735;
      const nowSec = 1_760_000_100;

      // Verify request builder
      const reqRes = buildBoltzReverseSwapRequest({
        invoiceAmountSats,
        preimageHash: secrets.preimageHash,
        claimPublicKey: secrets.claimPublicKey,
        pairHash: SAMPLE_BOLTZ_PAIR.pairHash,
      });
      expect(reqRes.ok).toBe(true);
      if (reqRes.ok) {
        expect(reqRes.body).toEqual({
          from: "BTC",
          to: "BTC",
          invoiceAmount: invoiceAmountSats,
          preimageHash: secrets.preimageHashHex,
          claimPublicKey: secrets.claimPublicKeyHex,
          pairHash: SAMPLE_BOLTZ_PAIR.pairHash,
        });
      }

      // Build canonical Boltz v2 swap tree on Signet
      const treeRes = buildBoltzReverseSwapTree({
        preimageHash: secrets.preimageHash,
        claimPublicKey: secrets.claimPublicKey,
        refundPublicKey: refundPublicKeyHex,
        timeoutBlockHeight,
        bitcoinNetwork: "signet",
      });
      expect(treeRes.ok).toBe(true);
      if (!treeRes.ok) return;

      // Verify exact boltz-core script lengths:
      // claimLeaf: OP_SIZE(1) + push(32)(2) + OP_EQUALVERIFY(1) + OP_HASH160(1) + push20(21) + OP_EQUALVERIFY(1) + push32(33) + OP_CHECKSIG(1) = 61 bytes
      expect(treeRes.tree.claimLeaf.script).toHaveLength(61);
      expect(treeRes.tree.lockupAddress.startsWith("tb1p")).toBe(true);

      const invoice = mintTestBolt11({
        prefix: "tbs",
        amountMsat: BigInt(invoiceAmountSats) * 1000n,
        paymentHashHex: secrets.preimageHashHex,
        createdAtSec: 1_760_000_000,
        expirySec: 3600,
        description: "Boltz Reverse Swap",
      });
      expect(decodeBolt11(invoice)?.paymentHash).toBe(secrets.preimageHashHex);

      // Full response verification (both object and JSON string swapTree)
      const verifiedSwap = verifyBoltzReverseSwapResponse({
        response: {
          id: "boltz-rev-001",
          invoice,
          onchainAmount: onchainAmountSats,
          timeoutBlockHeight,
          lockupAddress: treeRes.tree.lockupAddress,
          refundPublicKey: refundPublicKeyHex,
          swapTree: JSON.stringify(treeRes.tree.swapTreeWire),
        },
        expectedPreimageHash: secrets.preimageHash,
        claimPublicKey: secrets.claimPublicKey,
        expectedInvoiceAmountSats: invoiceAmountSats,
        expectedMinOnchainAmountSats: 49_700,
        bitcoinNetwork: "signet",
        currentBlockHeight: 250_356,
        nowSec,
      });
      expect(verifiedSwap.ok).toBe(true);
      if (!verifiedSwap.ok) return;

      const testAddrs = makeStandardAddresses("testnet");
      const utxo = {
        txid: "aa".repeat(32),
        vout: 1,
        amountSats: onchainAmountSats,
        scriptPubKeyHex: verifiedSwap.swap.tree.scriptPubKeyHex,
      };

      // Build and consensus-verify script-path Taproot claim tx across all 5 standard destination types
      for (const addrKind of ALLOWED_ONCHAIN_DESTINATION_TYPES) {
        const destAddr = testAddrs[addrKind];
        const claimRes = buildBoltzReverseClaimTx({
          verifiedTree: verifiedSwap.swap.tree,
          utxo,
          preimage: secrets.preimage,
          claimSecretKey: secrets.claimSecretKey,
          destinationAddress: destAddr,
          feeRateSatPerVb: 3,
          expectedOnchainAmountSats: onchainAmountSats,
          currentBlockHeight: 250_356,
        });
        expect(claimRes.ok).toBe(true);
        if (!claimRes.ok) continue;

        const destInfo = validateCashuOnchainDestination(destAddr, "testnet", "signet");
        expect(destInfo.ok).toBe(true);
        if (destInfo.ok) {
          expect(claimRes.claim.vsize).toBe(
            estimateBoltzReverseClaimVsize(destInfo.destination.scriptPubKey.length, 61),
          );
        }
        expect(claimRes.claim.tx.lockTime).toBe(250_356);
        expect(claimRes.claim.tx.inputs[0]!.sequence).toBe(0xfffffffd); // RBF enabled by default
        expect(claimRes.claim.payoutSats).toBe(onchainAmountSats - claimRes.claim.feeSats);

        const verifyRes = verifyBoltzReverseClaimTx({
          txHex: claimRes.claim.txHex,
          verifiedTree: verifiedSwap.swap.tree,
          utxo,
          expectedDestinationAddress: destAddr,
        });
        expect(verifyRes).toEqual({
          ok: true,
          payoutSats: claimRes.claim.payoutSats,
          feeSats: claimRes.claim.feeSats,
          txid: claimRes.claim.txid,
          preimageHex: secrets.preimageHex,
        });
      }
    });

    it("also supports and verifies OP_SHA256 claimLeaf + cltv-drop-checksig refundLeaf templates on Mainnet & Regtest", () => {
      const secretsRes = generateBoltzReverseSwapSecrets({
        preimage: "44".repeat(32),
        claimSecretKey: "55".repeat(32),
      });
      expect(secretsRes.ok).toBe(true);
      if (!secretsRes.ok) return;

      const refundPkHex = toHex(secp256k1.getPublicKey(fromHex("66".repeat(32)), true));

      for (const net of ["bitcoin", "regtest"] as const) {
        const treeBuilt = buildBoltzReverseSwapTree({
          preimageHash: secretsRes.secrets.preimageHash,
          claimPublicKey: secretsRes.secrets.claimPublicKey,
          refundPublicKey: refundPkHex,
          timeoutBlockHeight: 890_100,
          bitcoinNetwork: net,
          claimHashMode: "sha256",
          refundScriptMode: "cltv-drop-checksig",
        });
        expect(treeBuilt.ok).toBe(true);
        if (!treeBuilt.ok) continue;

        expect(treeBuilt.tree.claimLeaf.script).toHaveLength(73);
        expect(treeBuilt.tree.lockupAddress.startsWith(net === "bitcoin" ? "bc1p" : "bcrt1p")).toBe(true);

        const verified = verifyBoltzReverseSwapTree({
          swapTree: treeBuilt.tree.swapTreeWire,
          lockupAddress: treeBuilt.tree.lockupAddress,
          refundPublicKey: refundPkHex,
          claimPublicKey: secretsRes.secrets.claimPublicKey,
          expectedPreimageHash: secretsRes.secrets.preimageHash,
          timeoutBlockHeight: 890_100,
          bitcoinNetwork: net,
          currentBlockHeight: 890_000,
        });
        expect(verified.ok).toBe(true);
        if (!verified.ok) continue;
        expect(verified.tree.claimHashMode).toBe("sha256");
        expect(verified.tree.refundScriptMode).toBe("cltv-drop-checksig");

        const destAddrs = makeStandardAddresses(net === "bitcoin" ? "mainnet" : "regtest");
        const claim = buildBoltzReverseClaimTx({
          verifiedTree: verified.tree,
          utxo: { txid: "bb".repeat(32), vout: 0, amountSats: 100_000 },
          preimage: secretsRes.secrets.preimage,
          claimSecretKey: secretsRes.secrets.claimSecretKey,
          destinationAddress: destAddrs.p2tr,
          feeSats: 250,
          enableRbf: false,
          currentBlockHeight: 890_000,
        });
        expect(claim.ok).toBe(true);
        if (claim.ok) {
          expect(claim.claim.tx.inputs[0]!.sequence).toBe(0xfffffffe);
          expect(claim.claim.payoutSats).toBe(99_750);
        }
      }
    });
  });

  describe("4. Adversarial MITM swap server & consensus defenses", () => {
    const secretsRes = generateBoltzReverseSwapSecrets({
      preimage: "71".repeat(32),
      claimSecretKey: "72".repeat(32),
    });
    if (!secretsRes.ok) throw new Error("Fixture generation failed");
    const secrets = secretsRes.secrets;
    const refundPkHex = toHex(secp256k1.getPublicKey(fromHex("73".repeat(32)), true));
    const attackerPkHex = toHex(secp256k1.getPublicKey(fromHex("74".repeat(32)), true));
    const attackerXonly = fromHex(attackerPkHex).subarray(1, 33);

    const baseTreeRes = buildBoltzReverseSwapTree({
      preimageHash: secrets.preimageHash,
      claimPublicKey: secrets.claimPublicKey,
      refundPublicKey: refundPkHex,
      timeoutBlockHeight: 300_144,
      bitcoinNetwork: "signet",
    });
    if (!baseTreeRes.ok) throw new Error("Tree fixture failed");
    const validTree = baseTreeRes.tree;

    it("blocks rogue BOLT11 invoices with mismatched paymentHash, wrong/sub-satoshi/null amount, cross-network, or short expiry", () => {
      const wrongHashHex = toHex(sha256(fromHex("99".repeat(32))));
      const rogueHashInv = mintTestBolt11({
        prefix: "tbs",
        amountMsat: 50_000_000n,
        paymentHashHex: wrongHashHex,
      });
      expect(
        verifyBoltzReverseSwapInvoice({
          invoice: rogueHashInv,
          expectedPreimageHash: secrets.preimageHash,
          expectedInvoiceAmountSats: 50_000,
          walletMode: "testnet",
          nowSec: 1_760_000_100,
        }),
      ).toMatchObject({ ok: false, code: "payment_hash_mismatch" });

      // Wrong satoshi amount (50_001 sats instead of 50_000 sats)
      const overchargedInv = mintTestBolt11({
        prefix: "tbs",
        amountMsat: 50_001_000n,
        paymentHashHex: secrets.preimageHashHex,
      });
      expect(
        verifyBoltzReverseSwapInvoice({
          invoice: overchargedInv,
          expectedPreimageHash: secrets.preimageHash,
          expectedInvoiceAmountSats: 50_000,
          walletMode: "testnet",
          nowSec: 1_760_000_100,
        }),
      ).toMatchObject({ ok: false, code: "invoice_amount_mismatch" });

      // Sub-satoshi millisatoshi discrepancy (50_000_001 msat rounds up in display but != 50_000_000 msat!)
      const subSatTrapInv = mintTestBolt11({
        prefix: "tbs",
        amountMsat: 50_000_001n,
        paymentHashHex: secrets.preimageHashHex,
      });
      expect(
        verifyBoltzReverseSwapInvoice({
          invoice: subSatTrapInv,
          expectedPreimageHash: secrets.preimageHash,
          expectedInvoiceAmountSats: 50_000,
          walletMode: "testnet",
          nowSec: 1_760_000_100,
        }),
      ).toMatchObject({ ok: false, code: "invoice_amount_mismatch" });

      // Amountless invoice
      const amountlessInv = mintTestBolt11({
        prefix: "tbs",
        amountMsat: null,
        paymentHashHex: secrets.preimageHashHex,
      });
      expect(
        verifyBoltzReverseSwapInvoice({
          invoice: amountlessInv,
          expectedPreimageHash: secrets.preimageHash,
          expectedInvoiceAmountSats: 50_000,
          walletMode: "testnet",
          nowSec: 1_760_000_100,
        }),
      ).toMatchObject({ ok: false, code: "invoice_amount_mismatch" });

      // Cross-network: Mainnet lnbc invoice rejected in Testnet mode unless explicitly opted in
      const mainInv = mintTestBolt11({
        prefix: "bc",
        amountMsat: 50_000_000n,
        paymentHashHex: secrets.preimageHashHex,
      });
      expect(
        verifyBoltzReverseSwapInvoice({
          invoice: mainInv,
          expectedPreimageHash: secrets.preimageHash,
          expectedInvoiceAmountSats: 50_000,
          walletMode: "testnet",
          nowSec: 1_760_000_100,
        }),
      ).toMatchObject({ ok: false, code: "network_mismatch" });

      expect(
        verifyBoltzReverseSwapInvoice({
          invoice: mainInv,
          expectedPreimageHash: secrets.preimageHash,
          expectedInvoiceAmountSats: 50_000,
          walletMode: "testnet",
          allowMainnetInvoiceInTestnet: true,
          nowSec: 1_760_000_100,
        }).ok,
      ).toBe(true);

      // Expired / near-expiry invoice rejected
      const shortExpiryInv = mintTestBolt11({
        prefix: "tbs",
        amountMsat: 50_000_000n,
        paymentHashHex: secrets.preimageHashHex,
        createdAtSec: 1_760_000_000,
        expirySec: 90,
      });
      expect(
        verifyBoltzReverseSwapInvoice({
          invoice: shortExpiryInv,
          expectedPreimageHash: secrets.preimageHash,
          expectedInvoiceAmountSats: 50_000,
          walletMode: "testnet",
          nowSec: 1_760_000_050,
          minExpiryBufferSec: 60,
        }),
      ).toMatchObject({ ok: false, code: "invoice_expired" });

      // Mixed-case Bech32 BOLT11 rejected, while all-uppercase (QR mode) with lightning: prefix succeeds
      const validLowerInv = mintTestBolt11({
        prefix: "tbs",
        amountMsat: 50_000_000n,
        paymentHashHex: secrets.preimageHashHex,
        createdAtSec: 1_760_000_000,
        expirySec: 3600,
      });
      const mixedInv = `Ln${validLowerInv.slice(2)}`;
      expect(
        verifyBoltzReverseSwapInvoice({
          invoice: mixedInv,
          expectedPreimageHash: secrets.preimageHash,
          expectedInvoiceAmountSats: 50_000,
          walletMode: "testnet",
          nowSec: 1_760_000_100,
        }),
      ).toMatchObject({ ok: false, code: "invalid_invoice" });
      expect(
        verifyBoltzReverseSwapInvoice({
          invoice: `lightning:${validLowerInv.toUpperCase()}`,
          expectedPreimageHash: secrets.preimageHash,
          expectedInvoiceAmountSats: 50_000,
          walletMode: "testnet",
          nowSec: 1_760_000_100,
        }).ok,
      ).toBe(true);

      // x-tag Infinity overflow (>= 205 words), > MAX_SAFE_INTEGER (12 words), 0-sec, and multi-day hold-invoice griefing rejected
      const infExpiryInv = mintTestBolt11({
        prefix: "tbs",
        amountMsat: 50_000_000n,
        paymentHashHex: secrets.preimageHashHex,
        expiryWordsRaw: new Array<number>(210).fill(31),
      });
      expect(decodeBolt11(infExpiryInv)?.expiresAt).toBe(Number.POSITIVE_INFINITY);
      expect(
        verifyBoltzReverseSwapInvoice({
          invoice: infExpiryInv,
          expectedPreimageHash: secrets.preimageHash,
          expectedInvoiceAmountSats: 50_000,
          walletMode: "testnet",
          nowSec: 1_760_000_100,
        }),
      ).toMatchObject({ ok: false, code: "invalid_invoice" });

      const unsafeExpiryInv = mintTestBolt11({
        prefix: "tbs",
        amountMsat: 50_000_000n,
        paymentHashHex: secrets.preimageHashHex,
        expiryWordsRaw: new Array<number>(12).fill(31),
      });
      expect(
        verifyBoltzReverseSwapInvoice({
          invoice: unsafeExpiryInv,
          expectedPreimageHash: secrets.preimageHash,
          expectedInvoiceAmountSats: 50_000,
          walletMode: "testnet",
          nowSec: 1_760_000_100,
        }),
      ).toMatchObject({ ok: false, code: "invalid_invoice" });

      const multiWeekGriefInv = mintTestBolt11({
        prefix: "tbs",
        amountMsat: 50_000_000n,
        paymentHashHex: secrets.preimageHashHex,
        expirySec: 30 * 86_400,
      });
      expect(
        verifyBoltzReverseSwapInvoice({
          invoice: multiWeekGriefInv,
          expectedPreimageHash: secrets.preimageHash,
          expectedInvoiceAmountSats: 50_000,
          walletMode: "testnet",
          nowSec: 1_760_000_100,
        }),
      ).toMatchObject({ ok: false, code: "invalid_invoice" });

      // Regtest (lnbcrt) invoice rejected on signet, mutinynet, and testnet
      const regtestInv = mintTestBolt11({
        prefix: "bcrt",
        amountMsat: 50_000_000n,
        paymentHashHex: secrets.preimageHashHex,
        expirySec: 3600,
      });
      for (const net of ["signet", "mutinynet", "testnet"] as const) {
        expect(
          verifyBoltzReverseSwapInvoice({
            invoice: regtestInv,
            expectedPreimageHash: secrets.preimageHash,
            expectedInvoiceAmountSats: 50_000,
            walletMode: "testnet",
            bitcoinNetwork: net,
            nowSec: 1_760_000_100,
          }),
        ).toMatchObject({ ok: false, code: "network_mismatch" });
      }
    });

    it("rejects tampered swapTree leaves, extra covenant leaves, swapped MuSig2 keys, and short/timestamp timelocks", () => {
      // 1. Tampered claimLeaf pubkey (attacker substitutes their own claimXonlyPubkey)
      const evilClaimScript = encodeBoltzReverseClaimLeafScript(secrets.preimageHash, attackerXonly, "hash160");
      expect(
        verifyBoltzReverseSwapTree({
          swapTree: {
            claimLeaf: { version: TAPROOT_LEAF_VERSION, output: toHex(evilClaimScript) },
            refundLeaf: validTree.swapTreeWire.refundLeaf,
          },
          lockupAddress: validTree.lockupAddress,
          refundPublicKey: refundPkHex,
          claimPublicKey: secrets.claimPublicKey,
          expectedPreimageHash: secrets.preimageHash,
          timeoutBlockHeight: 300_144,
          bitcoinNetwork: "signet",
        }),
      ).toMatchObject({ ok: false, code: "invalid_swap_tree" });

      // 2. Tampered claimLeaf OP_SIZE <20> instead of <32> (makes 32-byte preimage unspendable!)
      const opSize20Script = new Uint8Array(validTree.claimLeaf.script);
      opSize20Script[2] = 0x14; // 20 instead of 32
      expect(
        verifyBoltzReverseSwapTree({
          swapTree: {
            claimLeaf: { version: TAPROOT_LEAF_VERSION, output: toHex(opSize20Script) },
            refundLeaf: validTree.swapTreeWire.refundLeaf,
          },
          lockupAddress: validTree.lockupAddress,
          refundPublicKey: refundPkHex,
          claimPublicKey: secrets.claimPublicKey,
          expectedPreimageHash: secrets.preimageHash,
          timeoutBlockHeight: 300_144,
          bitcoinNetwork: "signet",
        }),
      ).toMatchObject({ ok: false, code: "invalid_swap_tree" });

      // 3. Tampered refundLeaf timeoutBlockHeight
      const earlyRefundScript = encodeBoltzReverseRefundLeafScript(
        validTree.refundXonlyPubkey,
        300_001,
        "boltz-v2-checksigverify",
      );
      expect(
        verifyBoltzReverseSwapTree({
          swapTree: {
            claimLeaf: validTree.swapTreeWire.claimLeaf,
            refundLeaf: { version: TAPROOT_LEAF_VERSION, output: toHex(earlyRefundScript) },
          },
          lockupAddress: validTree.lockupAddress,
          refundPublicKey: refundPkHex,
          claimPublicKey: secrets.claimPublicKey,
          expectedPreimageHash: secrets.preimageHash,
          timeoutBlockHeight: 300_144,
          bitcoinNetwork: "signet",
        }),
      ).toMatchObject({ ok: false, code: "invalid_swap_tree" });

      // 4. Extra hidden leaf in swapTree (e.g., rogue backdoor leaf)
      expect(
        verifyBoltzReverseSwapTree({
          swapTree: {
            ...validTree.swapTreeWire,
            covenantClaimLeaf: validTree.swapTreeWire.claimLeaf,
          },
          lockupAddress: validTree.lockupAddress,
          refundPublicKey: refundPkHex,
          claimPublicKey: secrets.claimPublicKey,
          expectedPreimageHash: secrets.preimageHash,
          timeoutBlockHeight: 300_144,
          bitcoinNetwork: "signet",
        }),
      ).toMatchObject({ ok: false, code: "unexpected_swap_tree_leaf" });

      // 5. timeoutBlockHeight too close to current chain tip
      expect(
        verifyBoltzReverseSwapTree({
          swapTree: validTree.swapTreeWire,
          lockupAddress: validTree.lockupAddress,
          refundPublicKey: refundPkHex,
          claimPublicKey: secrets.claimPublicKey,
          expectedPreimageHash: secrets.preimageHash,
          timeoutBlockHeight: 300_144,
          bitcoinNetwork: "signet",
          currentBlockHeight: 300_138, // delta = 6 < 12
        }),
      ).toMatchObject({ ok: false, code: "timelock_too_close" });

      // 6. Unix timestamp (>= 500_000_000) smuggled as timeoutBlockHeight
      expect(
        verifyBoltzReverseSwapTree({
          swapTree: validTree.swapTreeWire,
          lockupAddress: validTree.lockupAddress,
          refundPublicKey: refundPkHex,
          claimPublicKey: secrets.claimPublicKey,
          expectedPreimageHash: secrets.preimageHash,
          timeoutBlockHeight: 500_000_000,
          bitcoinNetwork: "signet",
        }),
      ).toMatchObject({ ok: false, code: "invalid_timelock" });

      // 7. Spoofed lockupAddress (valid swapTree, but server points lockupAddress to attacker P2TR!)
      const attackerP2tr = bech32m.encode("tb", [1, ...bech32m.toWords(attackerXonly)]);
      expect(
        verifyBoltzReverseSwapTree({
          swapTree: validTree.swapTreeWire,
          lockupAddress: attackerP2tr,
          refundPublicKey: refundPkHex,
          claimPublicKey: secrets.claimPublicKey,
          expectedPreimageHash: secrets.preimageHash,
          timeoutBlockHeight: 300_144,
          bitcoinNetwork: "signet",
        }),
      ).toMatchObject({ ok: false, code: "lockup_address_mismatch" });

      // 8. Duplicate pubkeys (refundPublicKey === claimPublicKey)
      expect(
        buildBoltzReverseSwapTree({
          preimageHash: secrets.preimageHash,
          claimPublicKey: secrets.claimPublicKey,
          refundPublicKey: secrets.claimPublicKey,
          timeoutBlockHeight: 300_144,
          bitcoinNetwork: "signet",
        }),
      ).toMatchObject({ ok: false, code: "duplicate_pubkey" });
    });

    it("enforces claim tx fee bounds, dust floor, UTXO script/amount checks, and rejects tampered witnesses", () => {
      const testAddrs = makeStandardAddresses("testnet");
      const utxo = {
        txid: "cc".repeat(32),
        vout: 0,
        amountSats: 20_000,
        scriptPubKeyHex: validTree.scriptPubKeyHex,
      };

      // Excessive feeSats > maxFeeSats
      expect(
        buildBoltzReverseClaimTx({
          verifiedTree: validTree,
          utxo,
          preimage: secrets.preimage,
          claimSecretKey: secrets.claimSecretKey,
          destinationAddress: testAddrs.p2wpkh,
          feeSats: 2_000,
          maxFeeSats: 1_500,
        }),
      ).toMatchObject({ ok: false, code: "fee_above_cap" });

      // Excessive fee percentage (> 20% default cap)
      expect(
        buildBoltzReverseClaimTx({
          verifiedTree: validTree,
          utxo,
          preimage: secrets.preimage,
          claimSecretKey: secrets.claimSecretKey,
          destinationAddress: testAddrs.p2wpkh,
          feeSats: 5_000, // 25% of 20,000
        }),
      ).toMatchObject({ ok: false, code: "fee_above_cap" });

      // Fee below minimum relay floor (< 1 sat/vB)
      expect(
        buildBoltzReverseClaimTx({
          verifiedTree: validTree,
          utxo,
          preimage: secrets.preimage,
          claimSecretKey: secrets.claimSecretKey,
          destinationAddress: testAddrs.p2wpkh,
          feeRateSatPerVb: 0.5,
        }),
      ).toMatchObject({ ok: false, code: "fee_below_relay_floor" });

      // Underfunded lockup UTXO
      expect(
        buildBoltzReverseClaimTx({
          verifiedTree: validTree,
          utxo,
          preimage: secrets.preimage,
          claimSecretKey: secrets.claimSecretKey,
          destinationAddress: testAddrs.p2wpkh,
          expectedOnchainAmountSats: 25_000,
        }),
      ).toMatchObject({ ok: false, code: "underfunded_lockup" });

      // Mismatched UTXO scriptPubKeyHex
      expect(
        buildBoltzReverseClaimTx({
          verifiedTree: validTree,
          utxo: { ...utxo, scriptPubKeyHex: `5120${"ee".repeat(32)}` },
          preimage: secrets.preimage,
          claimSecretKey: secrets.claimSecretKey,
          destinationAddress: testAddrs.p2wpkh,
        }),
      ).toMatchObject({ ok: false, code: "lockup_script_mismatch" });

      // Net payout below 546-sat dust floor (feeSats = 150 >= 140 vB relay floor, 680 - 150 = 530 < 546)
      expect(
        buildBoltzReverseClaimTx({
          verifiedTree: validTree,
          utxo: { ...utxo, amountSats: 680 },
          preimage: secrets.preimage,
          claimSecretKey: secrets.claimSecretKey,
          destinationAddress: testAddrs.p2wpkh,
          feeSats: 150,
          maxFeePercent: 50,
        }),
      ).toMatchObject({ ok: false, code: "dust_amount" });

      // Tamper with witness signature, preimage, and controlBlock on a valid claim tx
      const validClaim = buildBoltzReverseClaimTx({
        verifiedTree: validTree,
        utxo,
        preimage: secrets.preimage,
        claimSecretKey: secrets.claimSecretKey,
        destinationAddress: testAddrs.p2wpkh,
        feeSats: 200,
      });
      expect(validClaim.ok).toBe(true);
      if (!validClaim.ok) return;

      // Flip 1 bit in signature
      const badSigTx = decodeTx(fromHex(validClaim.claim.txHex));
      badSigTx.inputs[0]!.witness[0]![0] ^= 0x01;
      expect(
        verifyBoltzReverseClaimTx({
          txHex: encodeTx(badSigTx, true),
          verifiedTree: validTree,
          utxo,
        }),
      ).toMatchObject({ ok: false, code: "invalid_signature" });

      // Flip 1 bit in witness preimage
      const badPreTx = decodeTx(fromHex(validClaim.claim.txHex));
      badPreTx.inputs[0]!.witness[1]![0] ^= 0x01;
      expect(
        verifyBoltzReverseClaimTx({
          txHex: encodeTx(badPreTx, true),
          verifiedTree: validTree,
          utxo,
        }),
      ).toMatchObject({ ok: false, code: "preimage_mismatch" });

      // Flip parity bit in control block
      const badCbTx = decodeTx(fromHex(validClaim.claim.txHex));
      badCbTx.inputs[0]!.witness[3]![0] ^= 0x01;
      expect(
        verifyBoltzReverseClaimTx({
          txHex: encodeTx(badCbTx, true),
          verifiedTree: validTree,
          utxo,
        }),
      ).toMatchObject({ ok: false, code: "lockup_script_mismatch" });

      // Reject claim nLockTime >= swap timeoutBlockHeight (would be non-final until Boltz refund unlocks!)
      expect(
        buildBoltzReverseClaimTx({
          verifiedTree: validTree,
          utxo,
          preimage: secrets.preimage,
          claimSecretKey: secrets.claimSecretKey,
          destinationAddress: testAddrs.p2wpkh,
          feeSats: 200,
          currentBlockHeight: validTree.timeoutBlockHeight,
        }),
      ).toMatchObject({ ok: false, code: "timelock_too_close" });

      // verifyBoltzReverseClaimTx never throws on NaN UTXO amountSats and rejects P2A output scripts
      expect(() =>
        verifyBoltzReverseClaimTx({
          txHex: validClaim.claim.txHex,
          verifiedTree: validTree,
          utxo: { ...utxo, amountSats: Number.NaN },
        }),
      ).not.toThrow();
      const p2aOutTx = decodeTx(fromHex(validClaim.claim.txHex));
      p2aOutTx.outputs[0]!.script = Uint8Array.of(0x51, 0x02, 0x4e, 0x73);
      expect(
        verifyBoltzReverseClaimTx({
          txHex: encodeTx(p2aOutTx, true),
          verifiedTree: validTree,
          utxo,
        }),
      ).toMatchObject({ ok: false, code: "unsupported_address_type" });

      // Reject BIP-68 relative locktime sequence (< 0x80000000) and final 0xffffffff sequence when lockTime > 0
      const bip68SeqTx = decodeTx(fromHex(validClaim.claim.txHex));
      bip68SeqTx.inputs[0]!.sequence = 5000;
      expect(
        verifyBoltzReverseClaimTx({
          txHex: encodeTx(bip68SeqTx, true),
          verifiedTree: validTree,
          utxo,
        }),
      ).toMatchObject({ ok: false, code: "invalid_tx_or_witness" });

      const finalSeqWithLocktimeTx = decodeTx(fromHex(validClaim.claim.txHex));
      finalSeqWithLocktimeTx.lockTime = 200_000;
      finalSeqWithLocktimeTx.inputs[0]!.sequence = 0xffffffff;
      expect(
        verifyBoltzReverseClaimTx({
          txHex: encodeTx(finalSeqWithLocktimeTx, true),
          verifiedTree: validTree,
          utxo,
        }),
      ).toMatchObject({ ok: false, code: "invalid_timelock" });

      // Standalone verifyBoltzReverseClaimTx enforces minRelaySatPerVb (1-sat & 0-sat fee) and maxFeePercent (99% burn) / maxFeeSats
      const oneSatFeeTx = decodeTx(fromHex(validClaim.claim.txHex));
      oneSatFeeTx.outputs[0]!.value = BigInt(utxo.amountSats - 1);
      expect(
        verifyBoltzReverseClaimTx({
          txHex: encodeTx(oneSatFeeTx, true),
          verifiedTree: validTree,
          utxo,
        }),
      ).toMatchObject({ ok: false, code: "fee_below_relay_floor" });

      const zeroFeeTx = decodeTx(fromHex(validClaim.claim.txHex));
      zeroFeeTx.outputs[0]!.value = BigInt(utxo.amountSats);
      expect(
        verifyBoltzReverseClaimTx({
          txHex: encodeTx(zeroFeeTx, true),
          verifiedTree: validTree,
          utxo,
        }),
      ).toMatchObject({ ok: false, code: "fee_below_relay_floor" });

      const feeBurnTx = decodeTx(fromHex(validClaim.claim.txHex));
      feeBurnTx.outputs[0]!.value = 546n;
      expect(
        verifyBoltzReverseClaimTx({
          txHex: encodeTx(feeBurnTx, true),
          verifiedTree: validTree,
          utxo,
        }),
      ).toMatchObject({ ok: false, code: "fee_above_cap" });

      expect(
        verifyBoltzReverseClaimTx({
          txHex: validClaim.claim.txHex,
          verifiedTree: validTree,
          utxo,
          maxFeeSats: 150, // validClaim has feeSats = 200 > 150
        }),
      ).toMatchObject({ ok: false, code: "fee_above_cap" });
    });
  });

  describe("5. Cashu NUT-05 / NUT-30 method: 'onchain' capability detection & codecs", () => {
    it("detects NUT-05/NUT-30 onchain melt support and survives hostile/malformed mint info JSON", () => {
      const nut30Mint = {
        name: "Test Signet Mint",
        nuts: {
          "4": { methods: [{ method: "bolt11", unit: "sat" }] },
          "5": {
            methods: [
              { method: "bolt11", unit: "sat", min_amount: 1, max_amount: 1_000_000 },
              {
                method: "onchain",
                unit: "sat",
                min_amount: 10_000,
                max_amount: 5_000_000,
                options: { confirmations: 1 },
              },
            ],
            disabled: false,
          },
        },
      };

      expect(detectMintOnchainMeltSupport(nut30Mint)).toEqual({
        supported: true,
        method: "onchain",
        unit: "sat",
        minAmountSats: 10_000,
        maxAmountSats: 5_000_000,
        confirmations: 1,
      });

      // Disabled NUT-05
      expect(
        detectMintOnchainMeltSupport({
          nuts: { "5": { ...nut30Mint.nuts["5"], disabled: true } },
        }),
      ).toEqual({ supported: false });

      // Bolt11-only mint (like testnut.cashu.space)
      expect(
        detectMintOnchainMeltSupport({
          nuts: { "5": { methods: [{ method: "bolt11", unit: "sat" }] } },
        }),
      ).toEqual({ supported: false });

      // Hostile inputs: null, array, NaN bounds, inverted min > max, prototype-polluted JSON
      expect(detectMintOnchainMeltSupport(null)).toEqual({ supported: false });
      expect(detectMintOnchainMeltSupport("not-an-object")).toEqual({ supported: false });
      expect(
        detectMintOnchainMeltSupport({
          nuts: {
            "5": {
              methods: [
                { method: "onchain", unit: "sat", min_amount: Number.NaN, max_amount: 1000 },
                { method: "onchain", unit: "sat", min_amount: 5000, max_amount: 1000 },
              ],
            },
          },
        }),
      ).toEqual({ supported: false });
      expect(
        detectMintOnchainMeltSupport(
          JSON.parse('{"__proto__":{"polluted":true},"nuts":{"5":{"methods":[{"method":"onchain","unit":"sat"}]}}}'),
        ),
      ).toEqual({ supported: false });
    });

    it("builds and validates NUT-30 fee_options + outpoint and legacy NUT-05 fee_reserve + txid quotes", () => {
      const testAddrs = makeStandardAddresses("testnet");
      const req = buildCashuMeltQuoteOnchainRequest({
        address: testAddrs.p2wpkh,
        amountSats: 25_000,
        walletMode: "testnet",
        bitcoinNetwork: "signet",
        feerateSatPerVb: 4,
        minAmountSats: 10_000,
        maxAmountSats: 1_000_000,
      });
      expect(req.ok).toBe(true);
      if (req.ok) {
        expect(req.body).toEqual({
          request: testAddrs.p2wpkh,
          unit: "sat",
          amount: 25_000,
          options: { feerate: 4 },
        });
      }

      // NUT-30 multi-tier fee_options + outpoint
      const nut30QuoteRes = parseCashuMeltQuoteOnchainResponse(
        {
          quote: "q-nut30-01",
          amount: 25_000,
          unit: "sat",
          state: "PAID",
          expiry: 1_760_003_600,
          request: testAddrs.p2wpkh,
          fee_options: [
            { fee_index: 0, fee_reserve: 450, estimated_blocks: 1 },
            { fee_index: 1, fee_reserve: 220, estimated_blocks: 6 },
          ],
          selected_fee_index: 1,
          outpoint: `${"dd".repeat(32)}:2`,
        },
        {
          address: testAddrs.p2wpkh,
          amountSats: 25_000,
          walletMode: "testnet",
          bitcoinNetwork: "signet",
        },
      );
      expect(nut30QuoteRes.ok).toBe(true);
      if (!nut30QuoteRes.ok) return;
      expect(nut30QuoteRes.quote.feeReserveSats).toBe(220);
      expect(nut30QuoteRes.quote.txid).toBe("dd".repeat(32));
      expect(nut30QuoteRes.quote.vout).toBe(2);

      // Legacy NUT-05 single fee_reserve + payment_preimage txid
      const legacyQuoteRes = parseCashuMeltQuoteOnchainResponse(
        {
          quote: "q-legacy-01",
          amount: 15_000,
          unit: "sat",
          fee_reserve: 300,
          state: "UNPAID",
          expiry: 1_760_003_600,
          payment_preimage: "ee".repeat(32),
        },
        { amountSats: 15_000 },
      );
      expect(legacyQuoteRes.ok).toBe(true);
      if (!legacyQuoteRes.ok) return;
      expect(legacyQuoteRes.quote.feeReserveSats).toBe(300);
      expect(legacyQuoteRes.quote.txid).toBe("ee".repeat(32));

      // Reject mint-substituted amount or substituted destination address!
      expect(
        parseCashuMeltQuoteOnchainResponse(
          {
            quote: "q-evil-amt",
            amount: 24_000,
            unit: "sat",
            fee_reserve: 300,
            state: "UNPAID",
            expiry: 1_760_003_600,
          },
          { amountSats: 25_000 },
        ),
      ).toMatchObject({ ok: false, code: "quote_amount_mismatch" });

      expect(
        parseCashuMeltQuoteOnchainResponse(
          {
            quote: "q-evil-addr",
            amount: 25_000,
            unit: "sat",
            fee_reserve: 300,
            state: "UNPAID",
            expiry: 1_760_003_600,
            request: testAddrs.p2tr,
          },
          { address: testAddrs.p2wpkh, amountSats: 25_000, walletMode: "testnet" },
        ),
      ).toMatchObject({ ok: false, code: "destination_mismatch" });

      // Conflicting request and address fields rejected, Base58Check case mismatch rejected, expired UNPAID quote rejected
      expect(
        parseCashuMeltQuoteOnchainResponse(
          {
            quote: "q-conflict-addr",
            amount: 25_000,
            unit: "sat",
            fee_reserve: 300,
            state: "UNPAID",
            expiry: 1_760_003_600,
            request: testAddrs.p2wpkh,
            address: testAddrs.p2tr,
          },
          { address: testAddrs.p2wpkh, amountSats: 25_000, walletMode: "testnet" },
        ),
      ).toMatchObject({ ok: false, code: "destination_mismatch" });

      expect(
        parseCashuMeltQuoteOnchainResponse(
          {
            quote: "q-bad-b58",
            amount: 25_000,
            unit: "sat",
            fee_reserve: 300,
            state: "UNPAID",
            expiry: 1_760_003_600,
            request: testAddrs.p2pkh.toLowerCase(),
          },
          { address: testAddrs.p2pkh, amountSats: 25_000 },
        ),
      ).toMatchObject({ ok: false, code: "invalid_address" });

      // Validate request/address even when expected is omitted (reject blank, non-string, and P2A), and reject tb1 vs bcrt1 HRP substitution
      const regAddrs = makeStandardAddresses("regtest");
      expect(
        parseCashuMeltQuoteOnchainResponse({
          quote: "q-blank-req",
          amount: 25_000,
          unit: "sat",
          fee_reserve: 300,
          state: "UNPAID",
          expiry: 1_760_003_600,
          request: "   ",
        }),
      ).toMatchObject({ ok: false, code: "invalid_quote" });
      expect(
        parseCashuMeltQuoteOnchainResponse({
          quote: "q-nonstring-req",
          amount: 25_000,
          unit: "sat",
          fee_reserve: 300,
          state: "UNPAID",
          expiry: 1_760_003_600,
          request: 12345,
        }),
      ).toMatchObject({ ok: false, code: "invalid_quote" });
      expect(
        parseCashuMeltQuoteOnchainResponse({
          quote: "q-p2a-req",
          amount: 25_000,
          unit: "sat",
          fee_reserve: 300,
          state: "UNPAID",
          expiry: 1_760_003_600,
          request: "bc1pfeessrawgf",
        }),
      ).toMatchObject({ ok: false, code: "unsupported_address_type" });
      expect(
        parseCashuMeltQuoteOnchainResponse(
          {
            quote: "q-hrp-sub",
            amount: 25_000,
            unit: "sat",
            fee_reserve: 300,
            state: "UNPAID",
            expiry: 1_760_003_600,
            request: regAddrs.p2wpkh,
          },
          { address: testAddrs.p2wpkh, amountSats: 25_000 },
        ),
      ).toMatchObject({ ok: false, code: "destination_mismatch" });

      expect(
        parseCashuMeltQuoteOnchainResponse(
          {
            quote: "q-expired-time",
            amount: 25_000,
            unit: "sat",
            fee_reserve: 300,
            state: "UNPAID",
            expiry: 1_760_000_000,
            request: testAddrs.p2wpkh.toUpperCase(),
          },
          { address: testAddrs.p2wpkh, amountSats: 25_000, nowSec: 1_760_000_001 },
        ),
      ).toMatchObject({ ok: false, code: "invalid_quote" });

      // Build melt execution body (with valid on-curve C/B_ and validated 64-hex dleq)
      const dummyC = toHex(secp256k1.getPublicKey(fromHex("81".repeat(32)), true));
      const execOk = buildCashuMeltOnchainRequest({
        quote: legacyQuoteRes.quote,
        inputs: [
          {
            id: "00ad268c4d1f5826",
            amount: 16_384,
            secret: "sec-1",
            C: dummyC,
            dleq: { e: "ab".repeat(32), s: "cd".repeat(32), r: "ef".repeat(32) },
          },
        ],
        outputs: [{ amount: 0, id: "00ad268c4d1f5826", B_: dummyC }],
        keysetInputFeeSats: 2,
      });
      expect(execOk.ok).toBe(true);
      if (execOk.ok) {
        expect(execOk.requiredSats).toBe(15_302);
        expect(execOk.body.fee_index).toBe(0);
        expect(execOk.body.inputs[0]?.dleq).toEqual({
          e: "ab".repeat(32),
          s: "cd".repeat(32),
          r: "ef".repeat(32),
        });
      }

      // Off-curve C / B_ (x = 5 is not on secp256k1) and malformed dleq rejected
      const offCurveHex = "020000000000000000000000000000000000000000000000000000000000000005";
      expect(
        buildCashuMeltOnchainRequest({
          quote: legacyQuoteRes.quote,
          inputs: [{ id: "00ad268c4d1f5826", amount: 16_384, secret: "sec-1", C: offCurveHex }],
        }),
      ).toMatchObject({ ok: false, code: "invalid_pubkey" });
      expect(
        buildCashuMeltOnchainRequest({
          quote: legacyQuoteRes.quote,
          inputs: [{ id: "00ad268c4d1f5826", amount: 16_384, secret: "sec-1", C: dummyC }],
          outputs: [{ amount: 0, id: "00ad268c4d1f5826", B_: offCurveHex }],
        }),
      ).toMatchObject({ ok: false, code: "invalid_pubkey" });
      expect(
        buildCashuMeltOnchainRequest({
          quote: legacyQuoteRes.quote,
          inputs: [
            {
              id: "00ad268c4d1f5826",
              amount: 16_384,
              secret: "sec-1",
              C: dummyC,
              dleq: { e: "not-hex", s: "cd".repeat(32) },
            },
          ],
        }),
      ).toMatchObject({ ok: false, code: "invalid_input" });
      expect(
        buildCashuMeltOnchainRequest({
          quote: legacyQuoteRes.quote,
          inputs: [
            {
              id: "00ad268c4d1f5826",
              amount: 16_384,
              secret: "sec-1",
              C: dummyC,
              dleq: { e: "ab".repeat(32), s: "cd".repeat(32), extra: "bad" } as unknown as {
                e: string;
                s: string;
              },
            },
          ],
        }),
      ).toMatchObject({ ok: false, code: "invalid_input" });

      // Insufficient proofs rejected
      expect(
        buildCashuMeltOnchainRequest({
          quote: legacyQuoteRes.quote,
          inputs: [{ id: "00ad268c4d1f5826", amount: 8_192, secret: "sec-1", C: dummyC }],
        }),
      ).toMatchObject({ ok: false, code: "amount_below_minimum" });
    });
  });

  describe("6. Boltz pair parser, withdrawal fee calculator & hostile input fuzzing", () => {
    it("parses GET /v2/swap/reverse pair info and computes exact Boltz & NUT-05 withdrawal quotes", () => {
      const parsedPair = parseBoltzReversePairInfo({
        BTC: {
          BTC: {
            hash: SAMPLE_BOLTZ_PAIR.pairHash,
            limits: { minimal: 25_000, maximal: 25_000_000 },
            fees: {
              percentage: 0.25,
              minerFees: { lockup: 140, claim: 112 },
            },
          },
        },
      });
      expect(parsedPair).toEqual({ ok: true, pair: SAMPLE_BOLTZ_PAIR });

      // Mode A: Exact L1 delivery (`receiveOnchainSats = 50_000`) via Boltz Reverse Swap
      const exactBoltz = calculateCashuL1WithdrawalQuote({
        route: "boltz_reverse_swap",
        receiveOnchainSats: 50_000,
        pair: SAMPLE_BOLTZ_PAIR,
        claimMinerFeeSats: 150,
        cashuMeltFeeReserveSats: 100,
        keysetInputFeeSats: 3,
      });
      expect(exactBoltz.ok).toBe(true);
      if (exactBoltz.ok) {
        expect(exactBoltz.quote.netReceiveOnchainSats).toBeGreaterThanOrEqual(50_000);
        // Monotonicity check: invoiceAmountSats - 1 would yield < 50_000!
        const oneLessInv = exactBoltz.quote.invoiceAmountSats - 1;
        const oneLessLockup =
          oneLessInv - Math.ceil(oneLessInv * (SAMPLE_BOLTZ_PAIR.feePercentage / 100)) - SAMPLE_BOLTZ_PAIR.lockupMinerFeeSats;
        expect(oneLessLockup - 150).toBeLessThan(50_000);
        expect(exactBoltz.quote.totalCashuSats).toBe(exactBoltz.quote.invoiceAmountSats + 100 + 3);
        const summary = formatCashuL1WithdrawalSummary(exactBoltz.quote, "tb1qw508d6qejxtdg4y5r3zarvary0c5xw7kxpjzsx");
        expect(summary).toContain("boltz_reverse_swap");
        // The review says the claim waits for the lockup's first confirmation.
        expect(summary).toMatch(/claimed once Boltz's lockup has 1 confirmation$/);
      }

      // Mode B: Budget sweep (`sendCashuSats = 40_000`) via Boltz Reverse Swap
      const sweepBoltz = calculateCashuL1WithdrawalQuote({
        route: "boltz_reverse_swap",
        sendCashuSats: 40_000,
        pair: SAMPLE_BOLTZ_PAIR,
        claimMinerFeeSats: 120,
        cashuMeltFeeReserveSats: 80,
        keysetInputFeeSats: 2,
      });
      expect(sweepBoltz.ok).toBe(true);
      if (sweepBoltz.ok) {
        expect(sweepBoltz.quote.totalCashuSats).toBe(40_000);
        expect(sweepBoltz.quote.invoiceAmountSats).toBe(39_918);
        const expectedService = Math.ceil(39_918 * 0.0025); // 100
        expect(sweepBoltz.quote.boltzServiceFeeSats).toBe(expectedService);
        expect(sweepBoltz.quote.onchainLockupSats).toBe(39_918 - expectedService - 140);
        expect(sweepBoltz.quote.netReceiveOnchainSats).toBe(sweepBoltz.quote.onchainLockupSats - 120);
      }

      // Mode C: NUT-05 direct onchain melt (both receiveOnchainSats and sendCashuSats)
      const nutReceive = calculateCashuL1WithdrawalQuote({
        route: "nut05_onchain",
        receiveOnchainSats: 20_000,
        mintFeeReserveSats: 250,
        keysetInputFeeSats: 4,
        minAmountSats: 10_000,
        maxAmountSats: 1_000_000,
      });
      expect(nutReceive.ok).toBe(true);
      if (nutReceive.ok) {
        expect(nutReceive.quote.totalCashuSats).toBe(20_254);
        expect(nutReceive.quote.netReceiveOnchainSats).toBe(20_000);
        expect(nutReceive.quote.totalFeeSats).toBe(254);
      }

      const nutSweep = calculateCashuL1WithdrawalQuote({
        route: "nut05_onchain",
        sendCashuSats: 20_254,
        mintFeeReserveSats: 250,
        keysetInputFeeSats: 4,
      });
      expect(nutSweep.ok).toBe(true);
      if (nutSweep.ok) {
        expect(nutSweep.quote.netReceiveOnchainSats).toBe(20_000);
      }
    });

    it("enforces dust floor, min/max bounds, fee-cap guardrails, and never throws on NaN/Infinity/hostile inputs", () => {
      // Dust refusal
      expect(
        calculateCashuL1WithdrawalQuote({
          route: "nut05_onchain",
          receiveOnchainSats: 545,
          mintFeeReserveSats: 50,
        }),
      ).toMatchObject({ ok: false, code: "dust_amount" });

      // Below Boltz minimum (25,000 sats)
      expect(
        calculateCashuL1WithdrawalQuote({
          route: "boltz_reverse_swap",
          receiveOnchainSats: 5_000,
          pair: SAMPLE_BOLTZ_PAIR,
          claimMinerFeeSats: 112,
        }),
      ).toMatchObject({ ok: false, code: "amount_below_minimum" });

      // Above Boltz maximum (25,000,000 sats)
      expect(
        calculateCashuL1WithdrawalQuote({
          route: "boltz_reverse_swap",
          receiveOnchainSats: 30_000_000,
          pair: SAMPLE_BOLTZ_PAIR,
          claimMinerFeeSats: 112,
        }),
      ).toMatchObject({ ok: false, code: "amount_above_maximum" });

      // Fee above safety cap (> 25%)
      expect(
        calculateCashuL1WithdrawalQuote({
          route: "nut05_onchain",
          receiveOnchainSats: 1_000,
          mintFeeReserveSats: 500, // 500 / 1500 = 33.3% > 25%
        }),
      ).toMatchObject({ ok: false, code: "fee_above_cap" });

      // Hostile / NaN / Infinity / ambiguous inputs MUST return { ok: false } without throwing
      for (const badVal of [Number.NaN, Number.POSITIVE_INFINITY, -100, 0, 1.5, CASHU_ONCHAIN_LIMITS.maxSats + 1]) {
        expect(() =>
          calculateCashuL1WithdrawalQuote({
            route: "boltz_reverse_swap",
            receiveOnchainSats: badVal,
            pair: SAMPLE_BOLTZ_PAIR,
            claimMinerFeeSats: 112,
          }),
        ).not.toThrow();
        expect(
          calculateCashuL1WithdrawalQuote({
            route: "boltz_reverse_swap",
            receiveOnchainSats: badVal,
            pair: SAMPLE_BOLTZ_PAIR,
            claimMinerFeeSats: 112,
          }).ok,
        ).toBe(false);
      }

      // Both receiveOnchainSats and sendCashuSats specified -> invalid_input
      expect(
        calculateCashuL1WithdrawalQuote({
          route: "nut05_onchain",
          receiveOnchainSats: 10_000,
          sendCashuSats: 10_500,
          mintFeeReserveSats: 100,
        }),
      ).toMatchObject({ ok: false, code: "invalid_input" });

      // Regression for near-100% Boltz feePercentage IEEE-754 ULP DoS (must finish in O(log(maxSats)) without hanging!)
      const hostilePairRes = parseBoltzReversePairInfo({
        BTC: {
          BTC: {
            hash: SAMPLE_BOLTZ_PAIR.pairHash,
            limits: { minimal: 25_000, maximal: CASHU_ONCHAIN_LIMITS.maxSats },
            fees: {
              percentage: 99.99999999999,
              minerFees: { lockup: 140, claim: 112 },
            },
          },
        },
      });
      expect(hostilePairRes.ok).toBe(true);
      if (hostilePairRes.ok) {
        const startMs = Date.now();
        const ulpRes = calculateCashuL1WithdrawalQuote({
          route: "boltz_reverse_swap",
          receiveOnchainSats: 50_000,
          pair: hostilePairRes.pair,
          claimMinerFeeSats: 150,
          maxTotalFeePercent: 100,
        });
        expect(Date.now() - startMs).toBeLessThan(50);
        expect(ulpRes).toMatchObject({ ok: false, code: "amount_above_maximum" });
      }

      // 51-step binary search solves high feePercentage (99.9999%) accurately in < 50ms
      const highFeeQuote = calculateCashuL1WithdrawalQuote({
        route: "boltz_reverse_swap",
        receiveOnchainSats: 50_000,
        pair: {
          ...SAMPLE_BOLTZ_PAIR,
          maxInvoiceSats: CASHU_ONCHAIN_LIMITS.maxSats,
          feePercentage: 99.9999,
        },
        claimMinerFeeSats: 150,
        maxTotalFeePercent: 100,
      });
      expect(highFeeQuote.ok).toBe(true);
      if (highFeeQuote.ok) {
        expect(highFeeQuote.quote.netReceiveOnchainSats).toBeGreaterThanOrEqual(50_000);
        const prevInv = highFeeQuote.quote.invoiceAmountSats - 1;
        const prevLockup = prevInv - Math.ceil(prevInv * 0.999999) - SAMPLE_BOLTZ_PAIR.lockupMinerFeeSats;
        expect(prevLockup - 150).toBeLessThan(50_000);
      }

      // Verify CScriptNum helper edge cases (0, -1, 1..16, >= 128 sign-bit padding, negative integers)
      expect(toHex(encodeBitcoinScriptIntPush(0))).toBe("00");
      expect(toHex(encodeBitcoinScriptIntPush(-1))).toBe("4f");
      expect(toHex(encodeBitcoinScriptIntPush(16))).toBe("60");
      expect(toHex(encodeBitcoinScriptIntPush(32))).toBe("0120");
      expect(toHex(encodeBitcoinScriptIntPush(128))).toBe("028000");
      expect(toHex(encodeBitcoinScriptIntPush(-128))).toBe("028080");

      // Verify computeTapLeafHash & computeTapBranchHash symmetry
      const leafA = computeTapLeafHash(Uint8Array.of(0x51));
      const leafB = computeTapLeafHash(Uint8Array.of(0x52));
      expect(toHex(computeTapBranchHash(leafA, leafB))).toBe(toHex(computeTapBranchHash(leafB, leafA)));
    });
  });
});
