// covers: payments.escrow.protocol
import { describe, expect, it } from "vitest";
import { schnorr } from "@noble/curves/secp256k1.js";
import { bytesToHex as toHex, hexToBytes as fromHex } from "@noble/curves/utils.js";
import {
  computeTapLeafHash,
  computeTaprootKeyPathSighash,
  computeTapscriptSighash,
  concatBytes,
  decodeTx,
  u32,
  u64,
  varBytes,
  type TxOutput,
} from "../src/index";

// BIP-341 wallet-test-vectors.json, keyPathSpending[0]: the one input signed with SIGHASH_DEFAULT (txinIndex 4).
const BIP341_RAW_UNSIGNED_TX =
  "02000000097de20cbff686da83a54981d2b9bab3586f4ca7e48f57f5b55963115f3b334e9c010000000000000000d7b7cab57b1393ace2d064f4d4a2cb8af6def61273e127517d44759b6dafdd990000000000fffffffff8e1f583384333689228c5d28eac13366be082dc57441760d957275419a418420000000000fffffffff0689180aa63b30cb162a73c6d2a38b7eeda2a83ece74310fda0843ad604853b0100000000feffffffaa5202bdf6d8ccd2ee0f0202afbbb7461d9264a25e5bfd3c5a52ee1239e0ba6c0000000000feffffff956149bdc66faa968eb2be2d2faa29718acbfe3941215893a2a3446d32acd050000000000000000000e664b9773b88c09c32cb70a2a3e4da0ced63b7ba3b22f848531bbb1d5d5f4c94010000000000000000e9aa6b8e6c9de67619e6a3924ae25696bb7b694bb677a632a74ef7eadfd4eabf0000000000ffffffffa778eb6a263dc090464cd125c466b5a99667720b1c110468831d058aa1b82af10100000000ffffffff0200ca9a3b000000001976a91406afd46bcdfd22ef94ac122aa11f241244a37ecc88ac807840cb0000000020ac9a87f5594be208f8532db38cff670c450ed2fea8fcdefcc9a663f78bab962b0065cd1d";
const BIP341_UTXOS_SPENT: Array<[string, number]> = [
  ["512053a1f6e454df1aa2776a2814a721372d6258050de330b3c6d10ee8f4e0dda343", 420000000],
  ["5120147c9c57132f6e7ecddba9800bb0c4449251c92a1e60371ee77557b6620f3ea3", 462000000],
  ["76a914751e76e8199196d454941c45d1b3a323f1433bd688ac", 294000000],
  ["5120e4d810fd50586274face62b8a807eb9719cef49c04177cc6b76a9a4251d5450e", 504000000],
  ["512091b64d5324723a985170e4dc5a0f84c041804f2cd12660fa5dec09fc21783605", 630000000],
  ["00147dd65592d0ab2fe0d0257d571abf032cd9db93dc", 378000000],
  ["512075169f4001aa68f15bbed28b218df1d0a62cbbcf1188c6665110c293c907b831", 672000000],
  ["5120712447206d7a5238acc7ff53fbe94a3b64539ad291c7cdbc490b7577e4b17df5", 546000000],
  ["512077e30a5522dd9f894c3f8b8bd4c4b2cf82ca7da8a3ea6a239655c39c050ab220", 588000000],
];
const BIP341_INPUT_INDEX = 4;
const BIP341_SIG_MSG =
  "0000020000000065cd1de3b33bb4ef3a52ad1fffb555c0d82828eb22737036eaeb02a235d82b909c4c3f58a6964a4f5f8f0b642ded0a8a553be7622a719da71d1f5befcefcdee8e0fde623ad0f61ad2bca5ba6a7693f50fce988e17c3780bf2b1e720cfbb38fbdd52e2118959c7221ab5ce9e26c3cd67b22c24f8baa54bac281d8e6b05e400e6c3a957ea2e6dab7c1f0dcd297c8d61647fd17d821541ea69c3cc37dcbad7f90d4eb4bc50004000000";
const BIP341_SIG_HASH = "4f900a0bae3f1446fd48490c2958b5a023228f01661cda3496a11da502a7f7ef";

function bip341Fixture() {
  const tx = decodeTx(fromHex(BIP341_RAW_UNSIGNED_TX));
  const prevouts: TxOutput[] = BIP341_UTXOS_SPENT.map(([spk, sats]) => ({ value: BigInt(sats), script: fromHex(spk) }));
  return { tx, prevouts };
}

describe("shared BIP-341 TapSighash (key path and script path)", () => {
  it("key path matches the BIP-341 SIGHASH_DEFAULT vector byte for byte", () => {
    const { tx, prevouts } = bip341Fixture();
    expect(toHex(schnorr.utils.taggedHash("TapSighash", fromHex(BIP341_SIG_MSG)))).toBe(BIP341_SIG_HASH);
    expect(toHex(computeTaprootKeyPathSighash(tx, prevouts, BIP341_INPUT_INDEX))).toBe(BIP341_SIG_HASH);
  });

  it("script path is the BIP-341 message with spend_type 0x02 and the BIP-342 leaf extension", () => {
    const { tx, prevouts } = bip341Fixture();
    const leafHash = computeTapLeafHash(fromHex("20" + "11".repeat(32) + "ac"));
    // The key-path message ends with spend_type (1 byte) and input_index (4 bytes); BIP-342 swaps spend_type to
    // ext_flag = 1 and appends tapleaf_hash, key_version = 0x00 and codesep_pos = 0xffffffff.
    const keyPathMsg = fromHex(BIP341_SIG_MSG);
    const scriptPathMsg = concatBytes(
      keyPathMsg.subarray(0, keyPathMsg.length - 5),
      Uint8Array.of(0x02),
      u32(BIP341_INPUT_INDEX),
      leafHash,
      Uint8Array.of(0x00),
      fromHex("ffffffff"),
    );
    const expected = toHex(schnorr.utils.taggedHash("TapSighash", scriptPathMsg));
    expect(toHex(computeTapscriptSighash(tx, prevouts, BIP341_INPUT_INDEX, leafHash))).toBe(expected);
    expect(expected).not.toBe(BIP341_SIG_HASH);
  });

  it("keeps each entry point's input guards", () => {
    const { tx, prevouts } = bip341Fixture();
    const leafHash = new Uint8Array(32);
    expect(() => computeTaprootKeyPathSighash(tx, prevouts.slice(1), 0)).toThrow(/prevouts length/);
    expect(() => computeTaprootKeyPathSighash(tx, prevouts, prevouts.length)).toThrow(/inputIndex out of range/);
    expect(() => computeTapscriptSighash(tx, prevouts, 0, leafHash, 0x01)).toThrow(/SIGHASH_DEFAULT/);
    expect(() => computeTapscriptSighash(tx, prevouts.slice(1), 0, leafHash)).toThrow(/prevouts length/);
    expect(() => computeTapscriptSighash(tx, prevouts, -1, leafHash)).toThrow(/inputIndex out of range/);
    expect(() => computeTapscriptSighash(tx, prevouts, 0, new Uint8Array(31))).toThrow(/leafHash must be 32 bytes/);
    expect(() => computeTapscriptSighash(tx, prevouts, 0, undefined as unknown as Uint8Array)).toThrow(
      /leafHash must be 32 bytes/,
    );
  });
});

describe("core byte writers used by the key-path sweep", () => {
  it("u32 is 4-byte little-endian over the edge values", () => {
    expect(toHex(u32(0))).toBe("00000000");
    expect(toHex(u32(1))).toBe("01000000");
    expect(toHex(u32(0x12345678))).toBe("78563412");
    expect(toHex(u32(0xfffffffd))).toBe("fdffffff");
    expect(toHex(u32(0xffffffff))).toBe("ffffffff");
  });

  it("u64 is 8-byte little-endian over bigint edge values", () => {
    expect(toHex(u64(0n))).toBe("0000000000000000");
    expect(toHex(u64(1n))).toBe("0100000000000000");
    expect(toHex(u64(0x0102030405060708n))).toBe("0807060504030201");
    expect(toHex(u64(2_100_000_000_000_000n))).toBe("0040075af0750700");
    expect(toHex(u64(2n ** 64n - 1n))).toBe("ffffffffffffffff");
  });

  it("varBytes prefixes the Bitcoin CompactSize length at each boundary", () => {
    const prefixHex = (len: number) => {
      const out = varBytes(new Uint8Array(len).fill(0xab));
      expect(out.length - len).toBe(len < 0xfd ? 1 : len <= 0xffff ? 3 : 5);
      expect(out.subarray(out.length - len).every((b) => b === 0xab)).toBe(true);
      return toHex(out.subarray(0, out.length - len));
    };
    expect(prefixHex(0)).toBe("00");
    expect(prefixHex(34)).toBe("22");
    expect(prefixHex(0xfc)).toBe("fc");
    expect(prefixHex(0xfd)).toBe("fdfd00");
    expect(prefixHex(0x0100)).toBe("fd0001");
    expect(prefixHex(0xffff)).toBe("fdffff");
    expect(prefixHex(0x10000)).toBe("fe00000100");
  });
});
