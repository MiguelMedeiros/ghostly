// covers: headless.secret-guard
import { generateKeyPairSync } from "node:crypto";
import { describe, expect, it } from "vitest";
import { guardText } from "../src/secretGuard";
import { secretIn } from "../src/statusCards";

/**
 * The secret guard reads a text whole, however long, where nothing caps it first: an escrow's terms (`escrow propose
 * --terms-file`, or a raw `escrowPropose`), which leave the device only as their hash. On 6 MiB in one run (hex or
 * base64) both guards threw a RangeError ("Maximum call stack size exceeded"), an internal error instead of an answer;
 * on 6 MiB of short words they held the daemon's thread 2 to 6 s.
 */
const MiB = 1024 * 1024;
const SEED = "legal winner thank year wave sausage worth useful legal winner thank yellow";
const TEXTS: [string, string][] = [["hex", "ab".repeat(3 * MiB)], ["base64", "QUJD".repeat(1.5 * MiB)], ["short words", "a ".repeat(3 * MiB)]];
/**
 * A bound against a hang only, not a measure of speed: secretIn on 6 MiB of short words takes ~1 s here and took 3.5 s
 * on a CI runner (about 3x slower, and shared), so a bound near that fails a sound guard. What these guard is the
 * RangeError, which no time tells.
 */
const HANG = 15_000;

/** What `read` returns, held to the hang bound. */
const unhung = <T>(read: () => T): T => {
  const start = performance.now();
  const value = read();
  expect(performance.now() - start).toBeLessThan(HANG);
  return value;
};

describe("the secret guard on a text of several MiB", { timeout: 60_000 }, () => {
  it.each(TEXTS)("6 MiB of %s go through guardText and secretIn without an error", (_, text) => {
    expect(() => unhung(() => guardText(text, false, "terms", "propose it"))).not.toThrow();
    // It reads the text twice, as given and as a card carries it.
    expect(unhung(() => secretIn({ title: "terms", items: [text] }))).toBeNull();
  });

  it.each(TEXTS)("a seed at the end of 6 MiB of %s is still refused", (_, text) => {
    const terms = `${text} ${SEED}`;
    expect(() => guardText(terms, false, "terms", "propose it")).toThrow(/The terms looks like a secret \(a seed or a private key\); propose it with --force/);
    expect(secretIn({ items: [terms] })).toEqual({ kind: "mnemonic" });
    expect(() => guardText(terms, true, "terms", "propose it")).not.toThrow();
  });

  it.each(TEXTS)("a private key file at the end of 6 MiB of %s is refused as one", (_, text) => {
    // Made here and thrown away: no key is kept in the repository.
    const key = generateKeyPairSync("ed25519").privateKey.export({ type: "pkcs8", format: "pem" }) as string;
    const terms = `${text}\n${key}`;
    expect(() => unhung(() => guardText(terms, false, "terms", "propose it"))).toThrow(/The terms looks like a secret \(a private key file: an SSH, TLS or PGP key\); propose it with --force/);
    expect(secretIn({ items: [terms] })).toEqual({ kind: "private-key" });
    expect(() => guardText(terms, true, "terms", "propose it")).not.toThrow();
  });
});
