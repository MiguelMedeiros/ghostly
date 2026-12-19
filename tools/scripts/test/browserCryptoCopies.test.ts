import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { ArkAddress as PinnedArkAddress, MnemonicIdentity as PinnedMnemonicIdentity } from "@arkade-os/sdk";
import { Output as unbundledOutput } from "@bitcoinerlab/descriptors-scure";
import { finalizeEvent as pinnedFinalize, getPublicKey as pinnedPublicKey, nip44 as pinnedNip44, verifyEvent as pinnedVerify } from "nostr-tools";
import { build, type Plugin, type Rollup } from "vite";
import { expect, it } from "vitest";
import { ghostlyPlatformModules } from "../../../packages/browser/vite-plugin";

const ROOT = join(import.meta.dirname, "../../..");
const PINNED = ["@noble/ciphers", "@noble/curves", "@noble/hashes", "@scure/base", "@scure/bip32", "@scure/bip39"];
const ARK_PINNED = /^(@noble\/|@scure\/|micro-packed$)/;
const version = (path: string): string => JSON.parse(readFileSync(join(ROOT, "node_modules", path, "package.json"), "utf8")).version;

/**
 * nostr-tools pins exact versions of the noble and scure libraries, older than the ones the app and its other
 * libraries share. Left alone, a browser build bundled both copies, a second secp256k1 among them, in the web
 * app's first load.
 */
it("a browser build bundles nostr-tools on the app's own noble and scure libraries, and it signs and seals as on its pinned ones", async () => {
  const dir = mkdtempSync(join(ROOT, "node_modules/.ghostly-crypto-copies-"));
  const modules: string[] = [];
  const collect: Plugin = { name: "collect", moduleParsed: (info) => void modules.push(info.id) };
  try {
    writeFileSync(join(dir, "entry.js"), [
      `import { finalizeEvent, getPublicKey, verifyEvent } from "nostr-tools/pure";`,
      `import { nip44 } from "nostr-tools";`,
      `import { secp256k1 } from "@noble/curves/secp256k1.js";`,
      `export { finalizeEvent, getPublicKey, verifyEvent, nip44, secp256k1 };`,
    ].join("\n"));
    const output = await build({
      root: dir, configFile: false, logLevel: "silent", plugins: [ghostlyPlatformModules(), collect],
      build: { write: false, minify: false, lib: { entry: join(dir, "entry.js"), formats: ["es"], fileName: "bundle" } },
    }) as Rollup.RollupOutput[];
    const chunk = output[0].output.find((file) => file.type === "chunk") as Rollup.OutputChunk;
    writeFileSync(join(dir, "bundle.mjs"), chunk.code);
    const bundled = await import(pathToFileURL(join(dir, "bundle.mjs")).href);

    const crypto = modules.filter((id) => /node_modules\/@(noble|scure)\//.test(id));
    expect(crypto.some((id) => id.includes("/@noble/curves/secp256k1.js"))).toBe(true);
    expect(crypto.filter((id) => id.includes("/nostr-tools/node_modules/"))).toEqual([]);

    const alice = new Uint8Array(32).fill(1), bob = new Uint8Array(32).fill(2);
    expect(bundled.getPublicKey(alice)).toBe(pinnedPublicKey(alice));
    const event = { kind: 1, created_at: 1_700_000_000, tags: [["p", pinnedPublicKey(bob)]], content: "hello" };
    expect(pinnedVerify(bundled.finalizeEvent({ ...event }, alice))).toBe(true);
    expect(bundled.verifyEvent(pinnedFinalize({ ...event }, alice))).toBe(true);
    const key = bundled.nip44.v2.utils.getConversationKey(alice, pinnedPublicKey(bob));
    expect(key).toEqual(pinnedNip44.v2.utils.getConversationKey(alice, pinnedPublicKey(bob)));
    const nonce = new Uint8Array(32).fill(7);
    const sealed = bundled.nip44.v2.encrypt("a message for Bob", key, nonce);
    expect(sealed).toBe(pinnedNip44.v2.encrypt("a message for Bob", key, nonce));
    expect(pinnedNip44.v2.decrypt(sealed, pinnedNip44.v2.utils.getConversationKey(bob, pinnedPublicKey(alice)))).toBe("a message for Bob");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}, 60_000);

/**
 * The Bitcoin descriptor libraries (the Ark wallet's) are CommonJS and `require()` noble's secp256k1. A `require()`
 * keeps every export of the module it loads, so the shared secp256k1 chunk of the web app's first load carried
 * noble's FROST threshold signing (about 28 KB) that nothing in Ghostly calls.
 */
it("a browser build keeps only the secp256k1 the descriptor libraries use, and their addresses are unchanged", async () => {
  const dir = mkdtempSync(join(ROOT, "node_modules/.ghostly-crypto-copies-"));
  try {
    writeFileSync(join(dir, "entry.js"), [
      `import { Output } from "@bitcoinerlab/descriptors-scure";`,
      `import { secp256k1 } from "@noble/curves/secp256k1.js";`,
      `export { Output, secp256k1 };`,
    ].join("\n"));
    const output = await build({
      root: dir, configFile: false, logLevel: "silent", plugins: [ghostlyPlatformModules()],
      build: { write: false, minify: false, lib: { entry: join(dir, "entry.js"), formats: ["es"], fileName: "bundle" } },
    }) as Rollup.RollupOutput[];
    const chunk = output[0].output.find((file) => file.type === "chunk") as Rollup.OutputChunk;
    expect(chunk.code).not.toContain("FROST-secp256k1");
    writeFileSync(join(dir, "bundle.mjs"), chunk.code);
    const bundled = await import(pathToFileURL(join(dir, "bundle.mjs")).href);

    const key = Buffer.from(bundled.secp256k1.getPublicKey(new Uint8Array(32).fill(3))).toString("hex");
    for (const descriptor of [`wpkh(${key})`, `tr(${key.slice(2)})`, `wsh(and_v(v:pk(${key}),older(144)))`]) {
      expect(new bundled.Output({ descriptor }).getAddress(), descriptor).toBe(new unbundledOutput({ descriptor }).getAddress());
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}, 60_000);

/**
 * The Ark SDK pins exact versions of the noble and scure libraries, `@scure/btc-signer` and `micro-packed`; once the
 * app moved past them (2.4 to 2.5), the Ark wallet's chunk carried a second secp256k1, SHA-2, base encoders and
 * btc-signer beside the browser package's.
 */
it("a browser build bundles the Ark SDK and the descriptor libraries on the browser package's crypto, and Ark keys, signatures and addresses are unchanged", async () => {
  const dir = mkdtempSync(join(ROOT, "node_modules/.ghostly-crypto-copies-"));
  const modules: string[] = [];
  const collect: Plugin = { name: "collect", moduleParsed: (info) => void modules.push(info.id) };
  try {
    writeFileSync(join(dir, "entry.js"), `export { MnemonicIdentity, ArkAddress } from "@arkade-os/sdk";\n`);
    const output = await build({
      root: dir, configFile: false, logLevel: "silent", plugins: [ghostlyPlatformModules(), collect],
      build: { write: false, minify: false, lib: { entry: join(dir, "entry.js"), formats: ["es"], fileName: "bundle" } },
    }) as Rollup.RollupOutput[];
    writeFileSync(join(dir, "bundle.mjs"), (output[0].output.find((file) => file.type === "chunk") as Rollup.OutputChunk).code);
    const bundled = await import(pathToFileURL(join(dir, "bundle.mjs")).href);

    const ids = modules.map((id) => id.split(/[?#]/)[0]);
    expect(ids.some((id) => id.includes("/@scure/btc-signer/"))).toBe(true);
    expect(ids.filter((id) => /\/node_modules\/.+\/node_modules\/@(noble|scure)\//.test(id) && !id.startsWith(join(ROOT, "packages/browser/node_modules/")))).toEqual([]);
    expect(ids.filter((id) => id.startsWith(join(ROOT, "node_modules/@scure/btc-signer/")) || id.startsWith(join(ROOT, "node_modules/micro-packed/")))).toEqual([]);

    const phrase = "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about";
    const ours = bundled.MnemonicIdentity.fromMnemonic(phrase, { isMainnet: false });
    const pinned = PinnedMnemonicIdentity.fromMnemonic(phrase, { isMainnet: false });
    const key = await ours.xOnlyPublicKey();
    expect(key).toEqual(await pinned.xOnlyPublicKey());
    const message = new Uint8Array(32).fill(9);
    expect(await ours.signMessage(message, "ecdsa")).toEqual(await pinned.signMessage(message, "ecdsa"));
    const server = new Uint8Array(32).fill(4);
    expect(new bundled.ArkAddress(server, key, "tark").encode()).toBe(new PinnedArkAddress(server, key, "tark").encode());
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}, 60_000);

/** The browser package's copies may stand in for the Ark SDK's pins only while they are of the same major. */
it("the Ark SDK's pinned crypto versions share a major with the browser package's", () => {
  const pins = JSON.parse(readFileSync(join(ROOT, "node_modules/@arkade-os/sdk/package.json"), "utf8")).dependencies as Record<string, string>;
  const major = (v: string) => v.replace(/^[^\d]*/, "").split(".")[0];
  const pinned = Object.keys(pins).filter((name) => ARK_PINNED.test(name));
  expect(pinned).toContain("@scure/btc-signer");
  for (const name of pinned) {
    const own = join(ROOT, "packages/browser/node_modules", name, "package.json");
    const installed = JSON.parse(readFileSync(existsSync(own) ? own : join(ROOT, "node_modules", name, "package.json"), "utf8")).version;
    expect(major(installed), name).toBe(major(pins[name]));
  }
});

/** The app's copies may stand in for nostr-tools' pins only while they are of the same major. */
it("nostr-tools' pinned noble and scure versions share a major with the app's", () => {
  const pins = JSON.parse(readFileSync(join(ROOT, "node_modules/nostr-tools/package.json"), "utf8")).dependencies as Record<string, string>;
  const major = (v: string) => v.replace(/^[^\d]*/, "").split(".")[0];
  for (const name of PINNED) expect(major(version(name)), name).toBe(major(pins[name]));
});
