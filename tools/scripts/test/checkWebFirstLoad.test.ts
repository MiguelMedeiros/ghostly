// guards: #6391
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, truncateSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

const CHECK = join(import.meta.dirname, "../check-web-first-load.mjs");
const dirs: string[] = [];

/**
 * The chunks today's build keeps for later, each a file of its own: the online-only ones, a group call, OpenPGP, the
 * Lightning and on-chain sources' clients, the wallets of each kind, the Cashu on-chain withdrawal engine, the escrow
 * engine.
 */
const LATER = [
  "pubky-a1.js", "esm-a7.js", "usdt-c3.js", "arkade-d4.js", "groupCallLivekit-e5.js", "openpgp.min-f6.js",
  "lnd-g1.js", "coreLightning-g2.js", "webln-g3.js", "bdk-g4.js", "breez-g5.js", "nwc-g6.js", "bitcoind-g7.js",
  "arkWallet-h1.js", "barkWallet-h2.js", "fedimintWallet-h3.js", "fedimintSdk-h4.js", "fedimint-h5.js", "sparkWallet-h6.js", "usdtWallet-h7.js",
  "cashuOnchain-h9.js", "escrowOps-m1.js", "plsEscrow-m2.js",
  "providerRegistry-i1.js", "registry-i2.js", "pubkyProof-i3.js", "readers-i4.js", "activity-i5.js", "nostrSocial-i6.js",
  "ContactIdentitiesPanel-j1.js", "ComposerIdentities-j2.js", "AddIdentityDialog-j3.js", "LightningAddressPay-j4.js",
  "apps-k1.js", "appFetch-k2.js", "webAppsRuntime-k3.js", "Apps-k4.js",
  "AppInstallDialog-k5.js", "ChatAppPanel-k6.js", "ChatAppsDialog-k7.js", "AppCardView-k8.js",
  "companionPeer-l1.js", "CompanionSyncSection-l2.js", "profileBackup-l3.js", "stream-l4.js",
  "emojiNames_pt-n1.js", "emojiNames_es-n2.js", "emojiNames_fr-n3.js", "emojiNames_it-n4.js", "emojiNames_zh-n5.js", "emojiNames_ja-n6.js", "emojiNames_ar-n7.js",
];

interface Page { src: string[]; preload?: string[] }

/**
 * A web build as vite writes it: its two pages (each `src` a module script, each `preload` a modulepreload), and in
 * assets/ every file a page names plus `assets` (today's later chunks by default), each of `bytes` bytes or 1 KB of
 * code, or the text `text` gives it.
 */
function dist(app: Page, signIn: Page, { assets = LATER, bytes = {}, text = {} }: { assets?: string[]; bytes?: Record<string, number>; text?: Record<string, string> } = {}): string {
  const dir = mkdtempSync(join(tmpdir(), "ghostly-web-first-load-"));
  dirs.push(dir);
  const page = ({ src, preload = [] }: Page) => [
    "<!doctype html><html><head>",
    ...src.map((file) => `    <script type="module" crossorigin src="/assets/${file}"></script>`),
    ...preload.map((file) => `    <link rel="modulepreload" crossorigin href="/assets/${file}">`),
    "</head><body></body></html>",
  ].join("\n");
  writeFileSync(join(dir, "index.html"), page(app));
  writeFileSync(join(dir, "oidc-callback.html"), page(signIn));
  mkdirSync(join(dir, "assets"));
  for (const file of new Set([...app.src, ...(app.preload ?? []), ...signIn.src, ...(signIn.preload ?? []), ...assets])) {
    const path = join(dir, "assets", file);
    if (text[file] !== undefined) {
      writeFileSync(path, text[file]);
    } else {
      writeFileSync(path, `import{a as e}from"./vendor-v.js";export const run=()=>e();`);
      truncateSync(path, bytes[file] ?? 1024);
    }
  }
  return dir;
}

const check = (dir: string) => spawnSync(process.execPath, [CHECK, dir], { encoding: "utf8" });

/** Today's first load: the runtime, popup, vendor and main, with main at its 4.5 MB. */
const TODAY = { src: ["rolldown-runtime-a.js", "popup-b.js", "vendor-v.js", "main-c.js"] };
const SIGN_IN = { src: ["oidcCallback-d.js"], preload: ["popup-b.js"] };

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("check-web-first-load", () => {
  it("passes the app in one main file beside the runtime and vendor, its later chunks on their own, and a sign-in page sharing only popup", () => {
    const result = check(dist(TODAY, SIGN_IN, { bytes: { "main-c.js": 4_499_914 } }));
    expect(result.stderr).toBe("");
    expect(result.status).toBe(0);
  });

  it("fails a first load split into many files again", () => {
    const split = Array.from({ length: 90 }, (_, i) => `chunk${i}-x.js`);
    const result = check(dist({ src: ["main-c.js"], preload: split }, { src: ["oidcCallback-d.js"] }));
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("index.html asks for 91 scripts (at most 4)");
  });

  it("fails an entry not named main-*.js, which the e2e specs hold back", () => {
    const result = check(dist({ src: ["rolldown-runtime-a.js", "initial-c.js"] }, { src: ["oidcCallback-d.js"] }));
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("names 0 main-*.js files");
  });

  it("fails a sign-in page that loads the app", () => {
    const result = check(dist({ src: ["rolldown-runtime-a.js", "main-c.js"] }, { src: ["oidcCallback-d.js"], preload: ["rolldown-runtime-a.js", "main-c.js"] }));
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("oidc-callback.html loads the app's own /assets/main-c.js");
  });

  it("fails without a build", () => {
    const result = check(join(tmpdir(), "ghostly-web-first-load-none"));
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("Run `npm run build:web` first.");
  });

  it("fails pages it finds no script in, rather than passing them unchecked", () => {
    const dir = dist({ src: [] }, { src: [] });
    // A relative base: the same first load under ./assets, which the check does not read.
    writeFileSync(join(dir, "index.html"), `<script type="module" crossorigin src="./assets/main-c.js"></script>`);
    const result = check(dir);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("index.html names no /assets/*.js script, so there is nothing to check");
    expect(result.stderr).toContain("oidc-callback.html names no /assets/*.js script");
  });

  it("fails an online-only chunk folded into the entry, as main's group without its $initial tag does", () => {
    // What that build leaves: a pubky file of a hundred bytes re-exporting main's. Main grown by pubky alone stays
    // under the ceiling, so this rule is what catches it.
    const stub = `export{$t as AuthFlow,en as AuthFlowKind,ln as GrantAuthFlow,Sn as Pubky}from"./main-c.js";`;
    const result = check(dist(TODAY, SIGN_IN, { text: { "pubky-a1.js": stub }, bytes: { "main-c.js": 4_400_000 + 80_000 } }));
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("pubky-a1.js only passes on main's exports: pubky was folded into main");
    expect(result.stderr).not.toContain("ceiling");
  });

  it("fails OPAQUE folded into the entry, which a static import of it anywhere on the first load does", () => {
    // What the build leaves of @serenity-kit/opaque's chunk (named after its esm/index.js) once main takes it in.
    const stub = `export{N as client,P as ready,F as server}from"./main-c.js";`;
    const result = check(dist(TODAY, SIGN_IN, { text: { "esm-a7.js": stub }, bytes: { "main-c.js": 4_499_914 + 422_699 } }));
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("esm-a7.js only passes on main's exports: esm was folded into main");
  });

  it("fails a later chunk of packages alone that imports from main, which every deploy renames", () => {
    // OpenPGP as the build left it while the preload helper was in main: unchanged code, a new name at each deploy.
    const openpgp = `import{qu as e}from"./main-c.js";` + "var t=1;".repeat(200);
    const result = check(dist(TODAY, SIGN_IN, { text: { "openpgp.min-f6.js": openpgp } }));
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("openpgp.min-f6.js imports from main, so every deploy renames it");
  });

  it("passes a later chunk of the app's own code that imports from main", () => {
    const usdt = `import{a as e}from"./vendor-v.js";import{R as s}from"./main-c.js";` + "var t=1;".repeat(200);
    const result = check(dist(TODAY, SIGN_IN, { text: { "usdt-c3.js": usdt } }));
    expect(result.stderr).toBe("");
    expect(result.status).toBe(0);
  });

  it("fails a later chunk with no file of its own", () => {
    const result = check(dist(TODAY, SIGN_IN, { assets: LATER.filter((file) => !file.startsWith("usdt-")) }));
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("No usdt-*.js in assets/: it was folded into another chunk, likely main");
  });

  it("fails a Lightning source's client imported statically, which folds it into main", () => {
    const result = check(dist(TODAY, SIGN_IN, { assets: LATER.filter((file) => !file.startsWith("lnd-") && !file.startsWith("bdk-")) }));
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("No lnd-*.js in assets/: it was folded into another chunk, likely main");
    expect(result.stderr).toContain("No bdk-*.js in assets/");
  });

  it("fails a wallet class imported statically, which folds it into main", () => {
    const result = check(dist(TODAY, SIGN_IN, { assets: LATER.filter((file) => !file.startsWith("fedimintWallet-")) }));
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("No fedimintWallet-*.js in assets/: it was folded into another chunk, likely main");
  });

  it("fails the Cashu on-chain withdrawal engine imported statically, which folds it and core's swap codecs into main", () => {
    const result = check(dist(TODAY, SIGN_IN, { assets: LATER.filter((file) => !file.startsWith("cashuOnchain-")) }));
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("No cashuOnchain-*.js in assets/: it was folded into another chunk, likely main");
  });

  it("fails the escrow engine or core's escrow machine imported statically, which folds them into main", () => {
    for (const name of ["escrowOps", "plsEscrow"]) {
      const result = check(dist(TODAY, SIGN_IN, { assets: LATER.filter((file) => !file.startsWith(`${name}-`)) }));
      expect(result.status).toBe(1);
      expect(result.stderr).toContain(`No ${name}-*.js in assets/: it was folded into another chunk, likely main`);
    }
  });

  it("passes a later chunk with a facade of its name beside it, passing on its exports to a dynamic import", () => {
    // What the build leaves for the Fedimint wallet, imported both on its own and with its SDK loader.
    const facade = `export{t as FedimintWallet,n as MAX_FEDERATIONS}from"./fedimintWallet-h3.js";`;
    const result = check(dist(TODAY, SIGN_IN, { assets: [...LATER, "fedimintWallet-h8.js"], text: { "fedimintWallet-h8.js": facade } }));
    expect(result.stderr).toBe("");
    expect(result.status).toBe(0);
  });

  it("fails the regtest fakes in the first load, which a release build leaves out", () => {
    const main = `var a={id:"fake-lightning",label:"Fake Lightning (test)"},b={id:"fake-onchain",label:"Fake Bitcoin wallet (test)"};`;
    const result = check(dist(TODAY, SIGN_IN, { text: { "main-c.js": main } }));
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("/assets/main-c.js holds Fake Lightning (test), Fake Bitcoin wallet (test): the regtest fakes ship in the first load");
  });

  it("passes the fakes' ids alone in the first load: a device handoff names them", () => {
    const main = `var m=new Set(["nwc","core-lightning","fake-lightning"]),o=new Set(["bdk","fake-onchain"]);`;
    const result = check(dist(TODAY, SIGN_IN, { text: { "main-c.js": main } }));
    expect(result.stderr).toBe("");
    expect(result.status).toBe(0);
  });

  it("fails the regtest fakes in the providerRegistry chunk, which a release build leaves out", () => {
    const chunk = `var a={id:"fake-lightning",label:"Fake Lightning (test)"},b={id:"fake-onchain",label:"Fake Bitcoin wallet (test)"};` + "var t=1;".repeat(60);
    const result = check(dist(TODAY, SIGN_IN, { text: { "providerRegistry-i1.js": chunk } }));
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("/assets/providerRegistry-i1.js holds Fake Lightning (test), Fake Bitcoin wallet (test): the regtest fakes ship in the provider registry chunk");
  });

  it("fails identity or optional wallet provider registries folded into main", () => {
    const result = check(dist(TODAY, SIGN_IN, { assets: LATER.filter((file) => !file.startsWith("registry-") && !file.startsWith("providerRegistry-") && !file.startsWith("nwc-") && !file.startsWith("bitcoind-")) }));
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("No registry-*.js in assets/");
    expect(result.stderr).toContain("No providerRegistry-*.js in assets/");
    expect(result.stderr).toContain("No nwc-*.js in assets/");
    expect(result.stderr).toContain("No bitcoind-*.js in assets/");
  });

  it("fails Mini-Apps runtime or UI chunks folded into main", () => {
    const result = check(dist(TODAY, SIGN_IN, {
      assets: LATER.filter((file) =>
        !file.startsWith("apps-") &&
        !file.startsWith("appFetch-") &&
        !file.startsWith("webAppsRuntime-") &&
        !file.startsWith("AppInstallDialog-") &&
        !file.startsWith("ChatAppPanel-") &&
        !file.startsWith("ChatAppsDialog-") &&
        !file.startsWith("AppCardView-")),
    }));
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("No apps-*.js in assets/");
    expect(result.stderr).toContain("No appFetch-*.js in assets/");
    expect(result.stderr).toContain("No webAppsRuntime-*.js in assets/");
    expect(result.stderr).toContain("No AppInstallDialog-*.js in assets/");
    expect(result.stderr).toContain("No ChatAppPanel-*.js in assets/");
    expect(result.stderr).toContain("No ChatAppsDialog-*.js in assets/");
    expect(result.stderr).toContain("No AppCardView-*.js in assets/");
  });

  it("fails profileBackup or backup stream folded into main", () => {
    for (const name of ["profileBackup", "stream"]) {
      const result = check(dist(TODAY, SIGN_IN, { assets: LATER.filter((file) => !file.startsWith(`${name}-`)) }));
      expect(result.status).toBe(1);
      expect(result.stderr).toContain(`No ${name}-*.js in assets/: it was folded into another chunk, likely main`);
    }
  });

  it("fails a later chunk the first load asks for", () => {
    const result = check(dist({ src: [...TODAY.src, "openpgp.min-f6.js"] }, SIGN_IN));
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("index.html loads /assets/openpgp.min-f6.js, which the app should load only when it is used");
  });

  it("fails a first load over the byte ceiling, whatever grew it", () => {
    const result = check(dist(TODAY, SIGN_IN, { bytes: { "main-c.js": 5_500_000 } }));
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("index.html's scripts weigh 5,503,072 B, over the 5,500,000 B ceiling");
  });
});
