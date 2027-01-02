import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { Plugin, UserConfig } from "vite";

const here = fileURLToPath(new URL(".", import.meta.url));
/**
 * A module as Vite names it: with `/` on every system (its `normalizePath`), where `node:path` writes `\` on Windows.
 * The Windows app is built on Windows, and a list keyed by `node:path` paths matched nothing there (ghostly#1864).
 */
const viteId = (path: string) => path.replace(/\\/g, "/");
const platform = (path: string) => viteId(resolve(here, "src/platform", path));
const sdk = (path: string) => viteId(resolve(here, "../sdk/src", path));

/** One `.env` for every client. */
export const repositoryRoot = resolve(here, "../..");

/**
 * Inside the app, `@ghostlytools/sdk` is its source: a plugin bundled with the app shares one copy of the
 * contracts and the registry with the engine, whatever its `node_modules` holds.
 */
const SDK_MODULES = new Map([
  ["@ghostlytools/sdk", sdk("index.ts")],
  ["@ghostlytools/sdk/fakes", sdk("fakes.ts")],
  ["@ghostlytools/sdk/testing", sdk("testing.ts")],
  ["@ghostlytools/sdk/core", sdk("core.ts")],
]);

/**
 * The adapter plugins a build compiles in: `GHOSTLY_PLUGINS` lists their modules, comma-separated,
 * as paths from the repository root; each default-exports a `GhostlyAdapterPlugin`. Unset in release
 * builds. `packages/browser/src/plugins/bundled.ts` is swapped for a module importing them.
 */
export function bundledPluginModules(env = process.env.GHOSTLY_PLUGINS): string[] {
  return (env ?? "").split(/[,\n]/).map((entry) => entry.trim()).filter(Boolean).map((entry) => resolve(repositoryRoot, entry));
}
const BUNDLED = viteId(resolve(here, "src/plugins/bundled.ts"));
const VIRTUAL_BUNDLED = "\0ghostly-bundled-plugins";

/**
 * Packages a browser build replaces. `noise-curve-ed` (HyperDHT's Noise curve, which dht-relay's client
 * loads) needs a libsodium call sodium-javascript lacks; the stand-in computes the same on noble curves.
 */
const BROWSER_PACKAGES = new Map([
  ["noise-curve-ed", platform("noiseCurveEd.ts")],
]);

/**
 * nostr-tools pins exact, older versions of the noble and scure libraries; the app and its other libraries share
 * newer ones of the same major. nostr-tools gets those, or every browser build carries a second secp256k1, SHA-2 and
 * base encoders in its first load. Only nostr-tools: other libraries' copies are of an older major (ethers' noble 1.x).
 */
const PINNED_CRYPTO = /^@(noble\/(ciphers|curves|hashes)|scure\/(base|bip32|bip39))(\/|$)/;
const NOSTR_TOOLS = "/node_modules/nostr-tools/";

/**
 * The Ark SDK pins exact versions of the same libraries (`@noble/ciphers` too, from 0.5.22), of `@scure/btc-signer`
 * and of `micro-packed`, and the root btc-signer the descriptor libraries get is the one it pins: once the browser
 * package moved past them, the Ark wallet's chunk carried a second secp256k1, SHA-2, base encoders and btc-signer.
 * Both get the browser package's.
 */
const ARK_PINNED = /^(@noble\/(ciphers|curves|hashes)|@scure\/(base|bip39|btc-signer)|micro-packed)(\/|$)/;
const ARK_SDK = /\/node_modules\/(@arkade-os\/sdk|@bitcoinerlab\/[^/]+)\//;
const FROM_BROWSER = viteId(resolve(repositoryRoot, "packages/browser/package.json"));

/**
 * The Bitcoin descriptor libraries are CommonJS and `require()` noble's secp256k1; a `require()` keeps every export
 * of the module it loads, so they get a module with only the two they use (src/platform/nobleSecp256k1.ts).
 */
const NOBLE_SECP256K1 = /^@noble\/curves\/secp256k1(\.js)?$/;
const DESCRIPTORS = "/node_modules/@bitcoinerlab/";
const FROM_ROOT = viteId(resolve(repositoryRoot, "package.json"));

/**
 * The USDT wallet's libraries (`@tetherto/wdk-wallet`, `wdk-wallet-evm`) import `bip39`, whose `_wordlists.js` requires
 * its ten BIP39 word lists, each in a try/catch ("Bundles may remove wordlists they don't need"): the nine besides
 * English were a third of the USDT chunk (195 KB, 66 KB gzip). The app never hands WDK a phrase: it derives the seed
 * with `@scure/bip39` and passes the bytes (paymentAdapters/usdt.ts), and WDK reads a list only for a phrase. A build
 * gives each of the nine a module of its own that throws, as a missing file would: the require's catch skips it, so
 * `bip39.wordlists` lacks it rather than holding a value its `getDefaultWordlist()` would trip on (one shared module
 * would throw once, then hand the later requires an empty `exports`). English stays, and stays bip39's default.
 */
const BIP39_WORDLISTS = "/node_modules/bip39/src/_wordlists.js";
const BIP39_WORDLIST = /^\.\/wordlists\/(\w+)\.json$/;
const BIP39_KEPT_WORDLIST = "english";
const LEFT_OUT_WORDLIST = "\0ghostly-left-out-bip39-wordlist:";

/** Which of bip39's word lists a build leaves out, by the `require()` in its `_wordlists.js`: null for one it keeps. */
export function leftOutBip39Wordlist(source: string, importer: string): string | null {
  if (!viteId(importer).endsWith(BIP39_WORDLISTS)) return null;
  const language = BIP39_WORDLIST.exec(source)?.[1];
  return language && language !== BIP39_KEPT_WORDLIST ? language : null;
}

/**
 * `@synonymdev/pubky`'s browser entry carries its wasm (2.5 MB) as base64 and compiles it at once: its chunk was 1.1 MB
 * gzip, 0.34 MB more than the wasm file it ships beside it. A build swaps the inline copy for that file, fetched and
 * compiled as it arrives, the way the wallets load theirs (bdkSdk.ts), when `pubkyWasmReady()` is first called: the
 * package is only usable once it settles, so the app loads it through `loadPubky` (proofs/pubkySdk.ts). Not a
 * top-level await: one anywhere in the graph turns off Rolldown's merging of shared chunks (Desktop's first load went
 * from 49 files to 80). The same five lines, so the source map holds.
 */
const PUBKY_ENTRY = /[\\/]node_modules[\\/]@synonymdev[\\/]pubky[\\/]index\.js$/;
const PUBKY_INLINE_WASM =
  /const bytes = __toBinary\("([A-Za-z0-9+/=]+)"\);(\s*)const wasmModule = new WebAssembly\.Module\(bytes\);(\s*)let wasmInstance = new WebAssembly\.Instance\(wasmModule, __wbg_get_imports\(\)\);(\s*)let wasm = wasmInstance\.exports;(\s*)wasm\.__wbindgen_start\(\);/;

function pubkyWasmFile(code: string, file: string): string | null {
  const inline = PUBKY_INLINE_WASM.exec(code);
  // Only the very bytes of the file beside it: other ones would not be the wasm the glue around them was made for.
  if (!inline || !Buffer.from(inline[1], "base64").equals(readFileSync(resolve(dirname(file), "pubky_bg.wasm")))) return null;
  const [whole, , ...gaps] = inline;
  const lines = [
    `import pubkyWasmUrl from "./pubky_bg.wasm?url"; let wasm, pubkyWasmLoad; const pubkyWasmReady = () => pubkyWasmLoad ??= (async () => { const wasmResponse = await fetch(pubkyWasmUrl); if (!wasmResponse.ok) throw new Error(\`pubky_bg.wasm: HTTP \${wasmResponse.status}\`);`,
    "const wasmImports = __wbg_get_imports();",
    "let wasmInstance; try { ({ instance: wasmInstance } = await WebAssembly.instantiateStreaming(wasmResponse.clone(), wasmImports)); } catch { ({ instance: wasmInstance } = await WebAssembly.instantiate(await wasmResponse.arrayBuffer(), wasmImports)); }",
    "wasm = wasmInstance.exports;",
    // A failed load (offline) is forgotten: the next use fetches again.
    "wasm.__wbindgen_start(); })().catch((e) => { pubkyWasmLoad = undefined; throw e; }); export { pubkyWasmReady };",
  ];
  return code.replace(whole, () => lines.map((line, i) => line + (gaps[i] ?? "")).join(""));
}

export function ghostlyPlatformModules(): Plugin {
  return {
    name: "ghostly-platform-modules",
    enforce: "pre",
    transform: {
      filter: { id: PUBKY_ENTRY },
      handler(code, id) {
        // Dev serves the package prebundled as it is; only a build ships it.
        if (this.environment.mode !== "build") return null;
        const swapped = pubkyWasmFile(code, id);
        if (swapped === null) this.error(`@synonymdev/pubky: ${id} no longer inlines pubky_bg.wasm as this build expects; check the swap in packages/browser/vite-plugin.ts`);
        return { code: swapped, map: null };
      },
    },
    async resolveId(source, importer, options) {
      const sdkModule = SDK_MODULES.get(source) ?? BROWSER_PACKAGES.get(source);
      if (sdkModule) return sdkModule;
      if (!importer || viteId(importer).startsWith(platform(""))) return null;
      const leftOut = leftOutBip39Wordlist(source, importer);
      if (leftOut) return LEFT_OUT_WORDLIST + leftOut;
      if (NOBLE_SECP256K1.test(source) && viteId(importer).includes(DESCRIPTORS)) return platform("nobleSecp256k1.ts");
      if (PINNED_CRYPTO.test(source) && viteId(importer).includes(NOSTR_TOOLS)) return this.resolve(source, FROM_ROOT, { ...options, skipSelf: true });
      if (ARK_PINNED.test(source) && ARK_SDK.test(viteId(importer))) return this.resolve(source, FROM_BROWSER, { ...options, skipSelf: true });
      if (!bundledPluginModules().length) return null;
      const resolved = await this.resolve(source, importer, { ...options, skipSelf: true });
      if (resolved && viteId(resolved.id) === BUNDLED) return VIRTUAL_BUNDLED;
      return null;
    },
    load(id) {
      if (id.startsWith(LEFT_OUT_WORDLIST)) {
        // CommonJS, so the module runs only when `_wordlists.js` requires it, inside that require's try.
        const message = `bip39's ${id.slice(LEFT_OUT_WORDLIST.length)} word list is left out of this build (packages/browser/vite-plugin.ts)`;
        return `module.exports = (() => { throw new Error(${JSON.stringify(message)}); })();\n`;
      }
      if (id !== VIRTUAL_BUNDLED) return null;
      const modules = bundledPluginModules();
      return [
        ...modules.map((module, i) => `import plugin${i} from ${JSON.stringify(module)};`),
        `export const BUNDLED_PLUGINS = [${modules.map((_, i) => `plugin${i}`).join(", ")}];`,
        "",
      ].join("\n");
    },
  };
}

/** There is no Tauri in a browser. */
export const tauriAliases: NonNullable<UserConfig["resolve"]>["alias"] = {
  "@tauri-apps/plugin-notification": platform("nativeNotifications.ts"),
  "@tauri-apps/api/core": platform("tauri.ts"),
  "@tauri-apps/api/app": platform("tauri.ts"),
  "@tauri-apps/api/event": platform("tauri.ts"),
};
