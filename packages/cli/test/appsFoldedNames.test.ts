import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative, resolve, sep } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { initApp, publishApp, signStore } from "../src/apps";
import { CliError } from "../src/errors";
// covers: apps.bundle, apps.store

/*
 * A volume that ignores letter case and Unicode form (macOS's APFS by default, Windows' NTFS) names one folder
 * `myapp`, `MyApp` and `MYAPP`, and `café` in NFC or NFD. Node's `realpathSync` keeps a name as written, so no string
 * comparison tells those apart. Under `volume.root`, every fs call here reads a name as such a volume does (the
 * spelling on disk when one matches), and `realpathSync` keeps it as written, as on macOS.
 */
const volume = vi.hoisted(() => ({ root: "" }));
vi.mock("node:fs", async (original) => {
  const real = await original<typeof import("node:fs")>();
  const folded = (name: string) => name.normalize("NFC").toLowerCase();
  const onDisk = (path: string) => {
    if (!volume.root || !path.startsWith(volume.root + sep)) return path;
    let at = volume.root;
    for (const name of relative(volume.root, path).split(sep)) {
      let found: string | undefined;
      if (!real.existsSync(join(at, name))) try { found = real.readdirSync(at).find((n) => folded(n) === folded(name)); } catch { /* not a folder */ }
      at = join(at, found ?? name);
    }
    return at;
  };
  // The path arguments: the first, and the second of the calls that take two.
  const TWO_PATHS = new Set(["renameSync", "linkSync", "copyFileSync", "cpSync"]);
  const mapped = (fn: (...args: unknown[]) => unknown, paths = 1) => (...args: unknown[]) =>
    fn(...args.map((a, i) => (i < paths && typeof a === "string" ? onDisk(resolve(a)) : a)));
  const wrapped: Record<string, unknown> = {};
  for (const [name, value] of Object.entries(real)) {
    if (name.endsWith("Sync") && typeof value === "function") wrapped[name] = mapped(value as (...args: unknown[]) => unknown, TWO_PATHS.has(name) ? 2 : 1);
  }
  const realpathSync = Object.assign((path: string, ...rest: unknown[]) => {
    const target = onDisk(resolve(path));
    (real.realpathSync as (...args: unknown[]) => string)(target, ...rest);
    return target === resolve(path) ? (real.realpathSync as (...args: unknown[]) => string)(target, ...rest) : resolve(path);
  }, { native: mapped(real.realpathSync.native as (...args: unknown[]) => unknown) });
  Object.assign(wrapped, { realpathSync });
  return { ...real, ...wrapped, default: { ...real, ...wrapped } };
});

const VECTORS = resolve(import.meta.dirname, "../../core/test/vectors");
const storeVectors = JSON.parse(readFileSync(join(VECTORS, "app-store.json"), "utf8")) as { valid: { index: string }[] };
const NFD = "café";

let base: string;
beforeEach(() => {
  base = realpathSync(mkdtempSync(join(tmpdir(), "ghostly-folded-")));
  volume.root = base;
});

async function refusedKey(run: Promise<unknown>) {
  const refusal = await run.then(() => null, (e: unknown) => e);
  expect(refusal).toBeInstanceOf(CliError);
  expect((refusal as CliError & { details?: { reason?: string } }).details?.reason).toBe("private-key");
}

function storeIndex(out: string): { path: string; expires: number } {
  const { key: _key, ...index } = JSON.parse(storeVectors.valid[0].index) as Record<string, unknown> & { expires: number };
  mkdirSync(out, { recursive: true });
  const path = join(out, "index.json");
  writeFileSync(path, JSON.stringify(index));
  return { path, expires: index.expires };
}

describe("a key named through another spelling of the published folder", () => {
  it("the volume stand-in reads another case and NFD as the folder on disk", () => {
    mkdirSync(join(base, "myapp"));
    mkdirSync(join(base, "café"));
    expect(existsSync(join(base, "MyApp"))).toBe(true);
    expect(existsSync(join(base, NFD))).toBe(true);
    expect(realpathSync(join(base, "MyApp"))).toBe(join(base, "MyApp"));
  });

  it("store sign refuses a key in --out named with another letter case, and makes none there", async () => {
    const out = join(base, "mystore");
    const { path, expires } = storeIndex(out);
    await refusedKey(signStore(path, join(base, "MyStore", "store.key"), out, expires - 3600));
    await refusedKey(signStore(path, join(base, "MYSTORE", "keys", "store.key"), out, expires - 3600));
    expect(readdirSync(out)).toEqual(["index.json"]);
    // Neither made yet: the two names are still one folder once made.
    const index = storeIndex(join(base, "src")).path;
    await refusedKey(signStore(index, join(base, "NewStore", "store.key"), join(base, "newstore"), expires - 3600));
    expect(existsSync(join(base, "newstore"))).toBe(false);
    // A key outside is still taken.
    expect((await signStore(path, join(base, "keys", "store.key"), out, expires - 3600)).keyCreated).toBe(true);
  });

  it("app publish refuses a key in the folder named with another letter case or Unicode form", async () => {
    const dir = join(base, "myapp");
    await initApp(dir, { name: "myapp" });
    await refusedKey(publishApp(dir, join(base, "MyApp", "pub.key"), undefined, undefined, join(base, "home")));
    const cafe = join(base, "café");
    await initApp(cafe, { name: "cafe" });
    await refusedKey(publishApp(cafe, join(base, NFD, "pub.key"), undefined, undefined, join(base, "home")));
    expect(existsSync(join(dir, "pub.key"))).toBe(false);
    expect(existsSync(join(cafe, "pub.key"))).toBe(false);
  });

  it("app publish leaves out the earlier bundle at --out named with another letter case", async () => {
    const dir = join(base, "myapp"), key = join(base, "keys", "pub.key"), home = join(base, "home");
    await initApp(dir, { name: "myapp" });
    await publishApp(dir, key, join(dir, "v.ghostlyapp"), undefined, home);
    const again = await publishApp(dir, key, join(base, "MyApp", "v.ghostlyapp"), undefined, home);
    expect(again.files).not.toContain("v.ghostlyapp");
  });
});
