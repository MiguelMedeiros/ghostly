// covers: wallet.usdt.create, wallet.usdt.send
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { describe, expect, it } from "vitest";
import { build, type Plugin } from "vite";
import { ghostlyPlatformModules, leftOutBip39Wordlist, repositoryRoot } from "../vite-plugin";

/**
 * The USDT wallet's libraries import `bip39`, whose `_wordlists.js` requires its ten word lists, each in a try/catch.
 * The app hands WDK seed bytes, never a phrase, so a build leaves out the nine besides English (66 KB gzip of the USDT
 * chunk). What bip39 does with English must not change: it stays its default list and its phrases check and derive.
 */

const WORDLISTS = "/repo/node_modules/bip39/src/_wordlists.js";
const LEFT_OUT = ["czech", "chinese_simplified", "chinese_traditional", "korean", "french", "italian", "spanish", "japanese", "portuguese"];

/** BIP39's first test vector (passphrase "TREZOR"). */
const PHRASE = "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about";
const SEED =
  "c55257c360c07c72029aebc1b53c05ed0362ada38ead3e3e9efa3708e53495531f09a6987599d18264c1e1c92f2cf141630c7a3c4ab7c81b2f001698e7463b04";

/** The part of bip39's API this test calls. */
type Bip39 = {
  wordlists: Record<string, string[]>;
  getDefaultWordlist(): string;
  validateMnemonic(phrase: string): boolean;
  generateMnemonic(): string;
  mnemonicToSeedSync(phrase: string, passphrase?: string): Uint8Array;
};

/**
 * bip39 as the USDT wallet's libraries load it: resolved from the WDK package that declares it (this workspace declares
 * that package, not bip39), so the test never names an undeclared dependency.
 */
const wdkWalletEvm = createRequire(import.meta.url).resolve("@tetherto/wdk-wallet-evm");
const bip39Path = createRequire(wdkWalletEvm).resolve("bip39");

/** `bip39` bundled the way the app's builds bundle it (imported as a namespace, like WDK), as code. */
async function bundleBip39(plugins: Plugin[]): Promise<string> {
  const entry = "\0bip39-entry";
  const entryPlugin: Plugin = {
    name: "bip39-entry",
    resolveId: (source) => (source === "bip39-entry" ? entry : null),
    load: (id) =>
      id === entry
        ? `import * as bip39 from ${JSON.stringify(bip39Path)}; export const { wordlists, getDefaultWordlist, validateMnemonic, generateMnemonic, mnemonicToSeedSync } = bip39;`
        : null,
  };
  /** Minified, as the app's builds are: a word list is then `JSON.parse(`[...]`)`, its words in plain quotes. */
  const result = await build({
    configFile: false,
    envFile: false,
    logLevel: "silent",
    root: repositoryRoot,
    plugins: [...plugins, entryPlugin],
    build: { write: false, rolldownOptions: { input: "bip39-entry", preserveEntrySignatures: "strict", output: { format: "es" } } },
  });
  const outputs = (Array.isArray(result) ? result : [result]).flatMap((one) => ("output" in one ? one.output : []));
  const chunks = outputs.filter((one) => one.type === "chunk");
  expect(chunks).toHaveLength(1);
  return chunks[0].code;
}

async function load(code: string): Promise<Bip39> {
  const dir = await mkdtemp(join(tmpdir(), "bip39-bundle-"));
  try {
    const file = join(dir, "bip39.mjs");
    await writeFile(file, code);
    return (await import(/* @vite-ignore */ pathToFileURL(file).href)) as Bip39;
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

describe("bip39's word lists in a build", () => {
  it("leaves out the nine lists besides English, required from bip39's _wordlists.js only", () => {
    for (const language of LEFT_OUT) {
      expect(leftOutBip39Wordlist(`./wordlists/${language}.json`, WORDLISTS)).toBe(language);
      expect(leftOutBip39Wordlist(`./wordlists/${language}.json`, "C:\\repo\\node_modules\\bip39\\src\\_wordlists.js")).toBe(language);
    }
    expect(leftOutBip39Wordlist("./wordlists/english.json", WORDLISTS)).toBeNull();
    expect(leftOutBip39Wordlist("./wordlists/czech.json", "/repo/node_modules/other/src/_wordlists.js")).toBeNull();
    expect(leftOutBip39Wordlist("./_wordlists", "/repo/node_modules/bip39/src/index.js")).toBeNull();
  });

  it("keeps English as bip39's default: phrases check, generate and derive as before", { timeout: 60_000 }, async () => {
    const whole = await bundleBip39([]);
    const code = await bundleBip39([ghostlyPlatformModules()]);
    // The words are in the bundle without the plugin, so their absence below is the plugin's doing. (Booleans: a
    // failed toContain prints the whole bundle.)
    expect(whole.includes('"abdikace"')).toBe(true);
    expect(code.includes('"abdikace"'), "czech").toBe(false);
    expect(code.includes('"abaisser"'), "french").toBe(false);
    expect(code.includes('"abandon"'), "english").toBe(true);
    expect(code.length).toBeLessThan(whole.length - 100_000);

    const bip39 = await load(code);
    expect(Object.keys(bip39.wordlists).sort()).toEqual(["EN", "english"]);
    expect(bip39.getDefaultWordlist()).toBe("english");
    expect(bip39.validateMnemonic(PHRASE)).toBe(true);
    expect(bip39.validateMnemonic(PHRASE.replace(/about$/, "abandon"))).toBe(false);
    expect(Buffer.from(bip39.mnemonicToSeedSync(PHRASE, "TREZOR")).toString("hex")).toBe(SEED);
    const fresh = bip39.generateMnemonic();
    expect(fresh.split(" ")).toHaveLength(12);
    expect(bip39.validateMnemonic(fresh)).toBe(true);
  });
});
