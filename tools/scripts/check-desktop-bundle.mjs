#!/usr/bin/env node
/**
 * The Desktop build really does carry its Desktop wiring.
 *
 * Every client now injects its `UiPlatformAdapter` explicitly at bootstrap via
 * `registerPlatformHost()` in `apps/ui/src/lib/platformHost.ts` rather than
 * swapping `apps/ui/src/` modules silently in Vite's `resolveId`.
 *
 * Four invariants are verified against source and `apps/ui/dist/`:
 *
 *  1. `packages/browser/vite-plugin.ts` performs zero silent `apps/ui/src/`
 *     file swaps (`PLATFORM_MODULES` stays retired).
 *  2. `apps/ui/src/main.tsx` explicitly registers `desktopPlatformHost` via
 *     `registerPlatformHost(...)`.
 *  3. Every Rust invocation or custom protocol referenced by `apps/ui/src/main.tsx`
 *     and `apps/ui/src/desktop/` survived into `apps/ui/dist/`.
 *  4. Retired page-chat Rust commands (`publish_messages`, `resolve_messages`,
 *     `encrypt_text`, `decrypt_text`, `create_keypair`) do not ship in the UI
 *     bundle, and the `PlatformHost` runtime boot guard is present.
 *
 *   npm run build && npm run check:desktop-bundle
 */
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";

/**
 * Desktop modules whose calls into Rust only a build with a flag on carries: without it the module's code is dead and
 * the minifier drops it, as it should. Their calls are required only when the check runs with that flag set, as the
 * build did (the same job's environment).
 */
const BEHIND_A_BUILD_FLAG = {
  "apps/ui/src/desktop/translate.ts": "VITE_TRANSLATE",
};

/**
 * Retired Tauri page-chat invocations from before Desktop moved onto the shared
 * peer and explicit `PlatformHost` dependency injection.
 */
const RETIRED_PAGE_INVOCATIONS = [
  "create_keypair",
  "publish_messages",
  "resolve_messages",
  "generate_enc_key",
  "encrypt_text",
  "decrypt_text",
];

const BOOT_GUARD_MARK = "No platform host registered: call registerPlatformHost() before mounting the UI";

const root = fileURLToPath(new URL("../..", import.meta.url));
const problems = [];

function walk(dir) {
  const found = [];
  for (const entry of readdirSync(dir)) {
    const path = join(dir, entry);
    if (statSync(path).isDirectory()) found.push(...walk(path));
    else found.push(path);
  }
  return found;
}

// 1. No silent Vite file-swapping of `apps/ui/src/` modules, and explicit DI in `apps/ui/src/main.tsx`.
const plugin = readFileSync(join(root, "packages/browser/vite-plugin.ts"), "utf8");
if (/\bPLATFORM_MODULES\b|apps\/ui\/src/.test(plugin)) {
  problems.push(
    "packages/browser/vite-plugin.ts still references PLATFORM_MODULES or apps/ui/src/. " +
      "Wire UI platform capabilities explicitly through registerPlatformHost() in apps/ui/src/lib/platformHost.ts instead.",
  );
}
const mainSource = readFileSync(join(root, "apps/ui/src/main.tsx"), "utf8");
if (!/\bregisterPlatformHost\s*\(\s*desktopPlatformHost\s*\)/.test(mainSource)) {
  problems.push("apps/ui/src/main.tsx does not call registerPlatformHost(desktopPlatformHost).");
}

// 2. What Desktop's own modules ask of Rust survived into the built app.
const own = [
  join(root, "apps/ui/src/main.tsx"),
  join(root, "packages/browser/src/platform/desktopSqliteStorage.ts"),
  ...walk(join(root, "apps/ui/src/desktop")),
].filter((path) => /\.tsx?$/.test(path));
const wanted = new Map();
const flagged = new Set();
// A call into Rust by its name: Tauri's `invoke`, or the `ask` translate.ts sends each of its commands through.
const INVOCATION = /\b(?:invoke|ask)\s*(?:<[\s\S]*?>)?\s*\(\s*"([^"]+)"/g;
for (const [path, flag] of Object.entries(BEHIND_A_BUILD_FLAG)) {
  if (!existsSync(join(root, path))) problems.push(`${path} is gone - drop it from BEHIND_A_BUILD_FLAG.`);
  else if (![...readFileSync(join(root, path), "utf8").matchAll(INVOCATION)].length) {
    // Flag on or off: with none found, the flag would ask nothing of the bundle.
    problems.push(`${path} is behind ${flag}, and the check finds no command of it - has its call into Rust changed shape?`);
  } else if (process.env[flag] !== "1") flagged.add(join(root, path));
}
for (const path of own) {
  const source = readFileSync(path, "utf8");
  if (flagged.has(path)) {
    for (const [, needle] of source.matchAll(INVOCATION)) wanted.set(needle, null);
    continue;
  }
  const found = [
    ...source.matchAll(INVOCATION),
    ...source.matchAll(/\bprotocol:\s*"([^"]+)"/g),
  ];
  for (const [, needle] of found) wanted.set(needle, relative(root, path));
}
if (wanted.size === 0) problems.push("Found nothing Desktop asks of Rust - has this check gone stale?");

const dist = join(root, "apps/ui/dist");
const bundle = existsSync(dist)
  ? walk(dist)
      .filter((path) => path.endsWith(".js"))
      .map((path) => readFileSync(path, "utf8"))
      .join("\n")
  : "";
if (bundle.length === 0) {
  problems.push("No JavaScript in apps/ui/dist/. Run `npm run build` first.");
} else {
  for (const [needle, source] of wanted) {
    if (source === null) continue; // behind a build flag that is off
    if (!bundle.includes(needle)) problems.push(`${JSON.stringify(needle)}, from ${source}, is not in the built app.`);
  }
  // 3. Retired page-chat Rust commands stay out of the UI bundle, and the runtime boot guard is present.
  const shippedRetired = RETIRED_PAGE_INVOCATIONS.filter((needle) => !wanted.has(needle) && new RegExp(`["'\`]${needle}["'\`]`).test(bundle));
  if (shippedRetired.length > 0) {
    problems.push(`Retired page-chat Rust commands shipped in apps/ui/dist/: ${shippedRetired.map((n) => JSON.stringify(n)).join(", ")}.`);
  }
  if (!bundle.includes(BOOT_GUARD_MARK)) {
    problems.push("PlatformHost runtime boot guard is missing from apps/ui/dist/.");
  }
}

// 4. Desktop SQLite message-store commands are granted exclusively to the `main` window and never to `app-*` windows.
const defaultCap = JSON.parse(readFileSync(join(root, "apps/desktop/capabilities/default.json"), "utf8"));
const appCap = JSON.parse(readFileSync(join(root, "apps/desktop/capabilities/app.json"), "utf8"));
if (JSON.stringify(defaultCap.windows) !== JSON.stringify(["main"])) {
  problems.push("apps/desktop/capabilities/default.json must stay scoped to windows: [\"main\"].");
}
const defaultPerms = new Set(defaultCap.permissions ?? []);
const appPerms = new Set(appCap.permissions ?? []);
for (const cmd of wanted.keys()) {
  if (!cmd.startsWith("message_store_")) continue;
  const perm = `allow-${cmd.replaceAll("_", "-")}`;
  if (!defaultPerms.has(perm)) problems.push(`${perm} is missing from apps/desktop/capabilities/default.json.`);
  if (appPerms.has(perm)) problems.push(`${perm} must never be granted in apps/desktop/capabilities/app.json.`);
}

if (problems.length > 0) {
  console.error("The Desktop build does not carry its own wiring:\n");
  for (const problem of problems) console.error(`  - ${problem}`);
  console.error("");
  process.exit(1);
}

console.log(`Desktop build carries its own wiring (${wanted.size} invocations, explicit PlatformHost DI verified).`);
