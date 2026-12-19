import { execFileSync } from "node:child_process";
import { createHash, generateKeyPairSync, randomBytes } from "node:crypto";
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { sha256 } from "@noble/hashes/sha2.js";
import { bech32, createBase58check } from "@scure/base";
import { HDKey } from "@scure/bip32";
import { generateMnemonic } from "@scure/bip39";
import { wordlist as englishWords } from "@scure/bip39/wordlists/english.js";
import { appRevocationFor, canonicalJsonBytes, readAppBundle, readAppRevocations, seedSigner, signAppRevocation, type AppManifest } from "@ghostly/core";
import { publishApp, verifyApp, writeWhole } from "../src/apps";
import { CliError } from "../src/errors";
import { error, ghostly, home, ok } from "./support/cli";
// covers: apps.bundle, apps.store

/*
 * The publisher tools of WISP 1200 against the core's test vectors (packages/core/test/vectors): `app publish` makes
 * each valid bundle byte for byte from its files and the vector's key, `app verify` refuses each invalid one with the
 * vector's code, and `store sign` makes the vector's signed index. Ed25519 is deterministic, so a byte-equal bundle
 * proves the manifest, the order, the signature and the framing all match the core.
 */

const VECTORS = resolve(import.meta.dirname, "../../core/test/vectors");
type Segment = { hex: string } | { fill: string; size: number };
const bundleVectors = JSON.parse(readFileSync(join(VECTORS, "app-bundle.json"), "utf8")) as {
  valid: { name: string; bytes: Segment[]; sha256: string; length: number; read: { digest: string; manifest: AppManifest } }[];
  invalid: { name: string; refusal: string; bytes: Segment[] }[];
};
const storeVectors = JSON.parse(readFileSync(join(VECTORS, "app-store.json"), "utf8")) as {
  valid: { name: string; index: string; sig: string }[];
};

function fromSegments(segments: Segment[]): Uint8Array {
  const parts = segments.map((s) => ("hex" in s ? Buffer.from(s.hex, "hex") : Buffer.alloc(s.size, Number.parseInt(s.fill, 16))));
  return new Uint8Array(Buffer.concat(parts));
}

const tmp = () => mkdtempSync(join(tmpdir(), "ghostly-apps-"));
const sha256hex = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");

/** A key file for a vector label (seed = SHA-256 of `ghostly apps vectors: <label>`, a test value), as PKCS #8 PEM. */
function vectorKey(dir: string, label: string, header = ""): string {
  const seed = createHash("sha256").update(`ghostly apps vectors: ${label}`).digest();
  const der = Buffer.concat([Buffer.from("302e020100300506032b657004220420", "hex"), seed]);
  const pem = `-----BEGIN PRIVATE KEY-----\n${der.toString("base64")}\n-----END PRIVATE KEY-----\n`;
  const path = join(dir, `${label.replace(/\W/g, "-")}.pem`);
  writeFileSync(path, header + pem, { mode: 0o600 });
  return path;
}

/** A folder `app publish` reads: the vector's files and its manifest as ghostly-app.json (without what publish writes). */
function appFolder(manifest: AppManifest, files: Map<string, Uint8Array>): string {
  const dir = tmp();
  const { publisher: _p, files: _f, ghostlyApp: _g, ...draft } = manifest;
  writeFileSync(join(dir, "ghostly-app.json"), JSON.stringify(draft, null, 2));
  for (const [path, bytes] of files) {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), bytes);
  }
  return dir;
}

const chess = () => {
  const vector = bundleVectors.valid[0];
  const read = readAppBundle(fromSegments(vector.bytes));
  if (!read.ok) throw new Error("vector 0 does not read");
  return { vector, manifest: read.bundle.manifest, files: read.bundle.files };
};

/**
 * A vector with a key or a client name from a later format: a reader takes it, the publisher CLI (a writer) never makes
 * it. An unknown key is `unknown-key` (named, `runtime.<key>` inside runtime); an unknown client is `bad-field`.
 */
const laterKey = (v: { name: string }) => v.name.endsWith("ignored by the reader");

describe("app publish", () => {
  it.each(bundleVectors.valid.filter((v) => !laterKey(v)).map((v) => [v.name, v] as const))("makes the vector's bundle byte for byte: %s", async (_, vector) => {
    const read = readAppBundle(fromSegments(vector.bytes));
    if (!read.ok) throw new Error(`the vector does not read: ${read.reason}`);
    const dir = appFolder(read.bundle.manifest, read.bundle.files);
    const keys = tmp();
    const made = ok(await ghostly(["app", "publish", dir, "--key", vectorKey(keys, "publisher")]));
    const bytes = readFileSync(join(dir, "app.ghostlyapp"));
    expect(bytes.length).toBe(vector.length);
    expect(sha256hex(bytes)).toBe(vector.sha256);
    expect(made).toMatchObject({ digest: vector.read.digest, sequence: vector.read.manifest.sequence, previous: null, keyCreated: false });
    // And the bundle it wrote verifies, as a client reads it.
    expect(ok(await ghostly(["app", "verify", join(dir, "app.ghostlyapp")]))).toMatchObject({ valid: true, digest: vector.read.digest });
  }, 60_000);

  it.each(bundleVectors.valid.filter(laterKey).map((v) => [v.name, v] as const))("verifies, but never publishes, a manifest with a later key: %s", async (_, vector) => {
    const bytes = fromSegments(vector.bytes);
    const read = readAppBundle(bytes);
    if (!read.ok) throw new Error(`the vector does not read: ${read.reason}`);
    const dir = appFolder(read.bundle.manifest, read.bundle.files);
    const given = join(tmp(), "app.ghostlyapp");
    writeFileSync(given, bytes);
    expect(ok(await ghostly(["app", "verify", given]))).toMatchObject({ valid: true, digest: vector.read.digest });
    const refused = error(await ghostly(["app", "publish", dir, "--key", vectorKey(tmp(), "publisher")]), "refused", 1) as { details?: { reason?: string } };
    expect(refused.details?.reason).toBe(vector.name.includes("client name") ? "bad-field" : "unknown-key");
    expect(existsSync(join(dir, "app.ghostlyapp"))).toBe(false);
  }, 60_000);

  it("raises the sequence by itself, keeps the app's key, and refuses another key's bundle", async () => {
    const { manifest, files } = chess();
    const dir = appFolder(manifest, files);
    const keys = tmp();
    const key = vectorKey(keys, "publisher");
    expect(ok(await ghostly(["app", "publish", dir, "--key", key]))).toMatchObject({ sequence: 1, previous: null });
    writeFileSync(join(dir, "index.html"), "<!doctype html><title>Chess 2</title>");
    const second = ok(await ghostly(["app", "publish", dir, "--key", key]));
    expect(second).toMatchObject({ sequence: 2, previous: 1, ref: `${manifest.publisher}/chess` });

    // Another key may not publish the next version of this app.
    const other = error(await ghostly(["app", "publish", dir, "--key", vectorKey(keys, "other publisher")]), "refused", 1) as { details?: { reason?: string } };
    expect(other.details?.reason).toBe("other-app");
    // A key file that is missing is not made over an app another key signed: a typo is not a new app.
    error(await ghostly(["app", "publish", dir, "--key", join(keys, "typo.pem")]), "not_found", 3);
    expect(existsSync(join(keys, "typo.pem"))).toBe(false);
    expect(readAppBundle(new Uint8Array(readFileSync(join(dir, "app.ghostlyapp"))))).toMatchObject({ ok: true, bundle: { manifest: { sequence: 2 } } });
  }, 60_000);

  it("says a name missing from the source is missing, with a bundle at --out, not that it is another app", async () => {
    const { manifest, files } = chess();
    const dir = appFolder(manifest, files);
    const key = vectorKey(tmp(), "publisher");
    ok(await ghostly(["app", "publish", dir, "--key", key]));
    for (const name of [undefined, 7]) {
      const { name: _n, ...rest } = JSON.parse(readFileSync(join(dir, "ghostly-app.json"), "utf8")) as Record<string, unknown>;
      writeFileSync(join(dir, "ghostly-app.json"), JSON.stringify(name === undefined ? rest : { ...rest, name }));
      const refused = error(await ghostly(["app", "publish", dir, "--key", key]), "refused", 1) as { message: string; details?: { reason?: string; detail?: string } };
      expect(refused.details?.reason, String(name)).toBe(name === undefined ? "missing-key" : "bad-field");
      expect(refused.message).toMatch(/name/);
      expect(refused.message).not.toContain("another --out");
    }
    // A name that is there and differs is still another app.
    writeFileSync(join(dir, "ghostly-app.json"), JSON.stringify({ ...JSON.parse(readFileSync(join(dir, "ghostly-app.json"), "utf8")) as object, name: "checkers" }));
    expect((error(await ghostly(["app", "publish", dir, "--key", key]), "refused", 1) as { details?: { reason?: string } }).details?.reason).toBe("other-app");
    expect(readAppBundle(new Uint8Array(readFileSync(join(dir, "app.ghostlyapp"))))).toMatchObject({ ok: true, bundle: { manifest: { sequence: 1 } } });
  }, 60_000);

  it("publishes sources all on hosts no client reads from, and says clients find no update there", async () => {
    const { manifest, files } = chess();
    const key = vectorKey(tmp(), "publisher");
    const elsewhere = appFolder({ ...manifest, sources: ["https://github.com/o/r/releases/download/v1/app.ghostlyapp"] }, files);
    const published = await ghostly(["app", "publish", elsewhere, "--key", key]);
    expect(ok(published)).toMatchObject({ sequence: 1 });
    expect(published.stderr).toContain("no source a client reads from");
    // One readable source is enough, and no sources at all says nothing.
    const readable = appFolder({ ...manifest, sources: ["https://github.com/o/r/app.ghostlyapp", "https://raw.githubusercontent.com/o/r/HEAD/app.ghostlyapp"] }, files);
    expect((await ghostly(["app", "publish", readable, "--key", key])).stderr).not.toContain("a client reads from");
    expect((await ghostly(["app", "publish", appFolder(manifest, files), "--key", key])).stderr).not.toContain("a client reads from");
  }, 60_000);

  it("a bundle published into another --out never holds the one an earlier publish left in the folder", async () => {
    const { manifest, files } = chess();
    const dir = appFolder(manifest, files);
    const key = vectorKey(tmp(), "publisher");
    ok(await ghostly(["app", "publish", dir, "--key", key]));
    const out = join(tmp(), "chess.ghostlyapp");
    const made = ok(await ghostly(["app", "publish", dir, "--key", key, "--out", out])) as { files: string[] };
    expect(made.files).toEqual([...files.keys()].sort());
    const read = readAppBundle(new Uint8Array(readFileSync(out)));
    expect(read.ok && [...read.bundle.files.keys()]).not.toContain("app.ghostlyapp");
  }, 60_000);

  it("an --out inside the folder, one named through a symlink and the other by its real path, is never bundled", async () => {
    const { manifest, files } = chess();
    const dir = appFolder(manifest, files);
    const link = join(tmp(), "link");
    symlinkSync(dir, link);
    const key = vectorKey(tmp(), "publisher");
    const listed = [...files.keys()].sort();
    for (const [folder, out] of [[link, join(dir, "dist", "x.ghostlyapp")], [dir, join(link, "dist", "x.ghostlyapp")]]) {
      mkdirSync(dirname(out), { recursive: true });
      // Each publish reads the bundle the one before it left at --out: it is the version this one follows, not a file.
      for (const sequence of [1, 2, 3]) expect(await publishApp(folder, key, out)).toMatchObject({ files: listed, sequence });
      const read = readAppBundle(new Uint8Array(readFileSync(out)));
      expect(read.ok && [...read.bundle.files.keys()].sort()).toEqual(listed);
      // The revocation list `app revoke --bundle` writes beside that --out is left out the same way.
      writeFileSync(join(dir, "dist", "ghostly-revoke.json"), "[]");
      expect(await publishApp(folder, key, out)).toMatchObject({ files: listed, sequence: 4 });
      rmSync(join(dir, "dist"), { recursive: true });
    }
  }, 60_000);

  it("makes an owner-only key on first use and never prints it", async () => {
    const { manifest, files } = chess();
    const dir = appFolder(manifest, files);
    const key = join(tmp(), "keys", "publisher.pem");
    const result = await ghostly(["app", "publish", dir, "--key", key]);
    const made = ok(result);
    expect(made.keyCreated).toBe(true);
    expect(made.publisher).not.toBe(manifest.publisher);
    if (process.platform !== "win32") {
      expect(statSync(key).mode & 0o777).toBe(0o600);
      expect(statSync(dirname(key)).mode & 0o777).toBe(0o700);
    }
    const pem = readFileSync(key, "utf8");
    expect(pem).toMatch(/^Ghostly publisher key \(WISP 1200\)/);
    const body = /-----BEGIN PRIVATE KEY-----\n([^-]+)-----END/.exec(pem)![1].replace(/\s/g, "");
    expect(result.stdout + result.stderr).not.toContain("PRIVATE KEY");
    expect(result.stdout + result.stderr).not.toContain(body.slice(-20));
    expect(result.stderr).toContain(`new publisher key written to ${key}; back it up`);
  }, 60_000);

  it("writes no key file for a refused publish or store sign, so the run that passes says to back up the key it made", async () => {
    const { manifest, files } = chess();
    const keys = tmp();
    // A source without kind, then a private key left in the folder: refused after the key step, and no key file.
    const { kind: _kind, ...kindless } = manifest;
    const dir = appFolder(kindless as AppManifest, files);
    const key = join(keys, "publisher.key");
    expect((error(await ghostly(["app", "publish", dir, "--key", key]), "refused", 1) as { details?: { reason?: string } }).details?.reason).toBe("missing-key");
    expect(existsSync(key)).toBe(false);
    writeFileSync(join(dir, "ghostly-app.json"), readFileSync(join(appFolder(manifest, files), "ghostly-app.json")));
    writeFileSync(join(dir, "old.pem"), readFileSync(vectorKey(tmp(), "publisher")));
    expect((error(await ghostly(["app", "publish", dir, "--key", key]), "refused", 1) as { details?: { reason?: string } }).details?.reason).toBe("private-key");
    expect(existsSync(key)).toBe(false);
    rmSync(join(dir, "old.pem"));
    const published = await ghostly(["app", "publish", dir, "--key", key]);
    expect(ok(published).keyCreated).toBe(true);
    expect(published.stderr).toContain(`new publisher key written to ${key}; back it up`);
    expect(ok(await ghostly(["app", "verify", join(dir, "app.ghostlyapp")]))).toMatchObject({ valid: true });

    // An index a client refuses (no ghostlyStore): no store key file; the fixed index makes and names it.
    const { key: _key, ghostlyStore: _g, ...index } = JSON.parse(storeVectors.valid[0].index) as Record<string, unknown>;
    const store = join(keys, "store.key");
    const indexPath = join(tmp(), "index.json");
    writeFileSync(indexPath, JSON.stringify(index));
    error(await ghostly(["store", "sign", indexPath, "--key", store]), "refused", 1);
    expect(existsSync(store)).toBe(false);
    writeFileSync(indexPath, JSON.stringify({ ...index, ghostlyStore: 1 }));
    const signed = await ghostly(["store", "sign", indexPath, "--key", store]);
    expect(ok(signed).keyCreated).toBe(true);
    expect(signed.stderr).toContain(`new store key written to ${store}; back it up`);
    expect(readFileSync(store, "utf8")).toMatch(/^Ghostly store key/);
  }, 60_000);

  // The key was saved before the bundle or index it signs: an --out it could not write left the new key behind, and
  // the run that passed read it as an existing key and never said to back it up.
  it("writes no key file when the bundle or index cannot be written, so the run that passes says to back it up", async () => {
    const { manifest, files } = chess();
    const dir = appFolder(manifest, files);
    const keys = tmp(), locked = tmp();
    chmodSync(locked, 0o555);
    try {
      const key = join(keys, "publisher.key");
      expect((await ghostly(["app", "publish", dir, "--key", key, "--out", join(locked, "sub", "x.ghostlyapp")])).code).not.toBe(0);
      expect(existsSync(key)).toBe(false);
      const published = await ghostly(["app", "publish", dir, "--key", key, "--out", join(tmp(), "x.ghostlyapp")]);
      expect(ok(published).keyCreated).toBe(true);
      expect(published.stderr).toContain(`new publisher key written to ${key}; back it up`);

      const { key: _key, ...index } = JSON.parse(storeVectors.valid[0].index) as Record<string, unknown>;
      const store = join(keys, "store.key");
      const indexPath = join(tmp(), "index.json");
      writeFileSync(indexPath, JSON.stringify(index));
      expect((await ghostly(["store", "sign", indexPath, "--key", store, "--out", join(locked, "sub")])).code).not.toBe(0);
      expect(existsSync(store)).toBe(false);
      const signed = await ghostly(["store", "sign", indexPath, "--key", store, "--out", tmp()]);
      expect(ok(signed).keyCreated).toBe(true);
      expect(signed.stderr).toContain(`new store key written to ${store}; back it up`);
    } finally {
      chmodSync(locked, 0o755);
    }
  }, 60_000);

  it("refuses a key file others may read, and a store key", async () => {
    const { manifest, files } = chess();
    const dir = appFolder(manifest, files);
    const keys = tmp();
    if (process.platform !== "win32") {
      const open = vectorKey(keys, "publisher");
      chmodSync(open, 0o644);
      expect(error(await ghostly(["app", "publish", dir, "--key", open]), "refused", 1).message).toContain("chmod 600");
    }
    const store = vectorKey(keys, "store", "Ghostly store key (WISP 1200).\n");
    expect(error(await ghostly(["app", "publish", dir, "--key", store]), "refused", 1).message).toContain("a store key never signs an app");
    expect(existsSync(join(dir, "app.ghostlyapp"))).toBe(false);
    // Revoking signs a revocation, not an app: the refusal names what the command signs.
    ok(await ghostly(["app", "publish", dir, "--key", vectorKey(tmp(), "publisher")]));
    expect(error(await ghostly(["app", "revoke", dir, "--key", store, "--up-to", "1"]), "refused", 1).message).toContain("a store key never signs an app or its revocations");
    expect(existsSync(join(dir, "ghostly-revoke.json"))).toBe(false);
  }, 60_000);

  it("never bundles a private key: a --key inside the folder is refused before it is made, and any key file found there", async () => {
    const { manifest, files } = chess();
    const dir = appFolder(manifest, files);
    // A key the first run would make inside the folder: refused, and not made.
    for (const inside of [join(dir, "publisher.key"), join(dir, "keys", "publisher.pem"), join(dir, ".publisher.key"), join(dir, "..publisher.key"), join(dir, "..keys", "publisher.key")]) {
      const refusal = error(await ghostly(["app", "publish", dir, "--key", inside]), "refused", 1) as { message: string; details?: { reason?: string } };
      expect(refusal.details?.reason).toBe("private-key");
      expect(refusal.message).toContain("outside the app's folder");
      expect(existsSync(inside)).toBe(false);
    }
    // A key kept elsewhere, but a key file (this one, another's, any PEM private key) left in the folder.
    const key = vectorKey(tmp(), "publisher");
    const pem = readFileSync(key, "utf8");
    for (const [path, text] of [
      ["publisher.key", readFileSync(key, "utf8")],
      ["old/store.pem", `Ghostly store key (WISP 1200). Secret.\n${readFileSync(key, "utf8")}`],
      ["deploy/id_ed25519", `-----BEGIN OPENSSH PRIVATE KEY-----\n${"b3BlbnNzaC1rZXktdjEAAAAABG5vbmUAAAAEbm9uZQ".repeat(2)}\n-----END OPENSSH PRIVATE KEY-----\n`],
      // A traditional encrypted PEM (`openssl genrsa -aes256`, `openssl ec -aes256`): its body opens with
      // "Proc-Type: 4,ENCRYPTED" and "DEK-Info: ...", headers with a space in them.
      ["deploy/server.key", generateKeyPairSync("ec", { namedCurve: "P-256", publicKeyEncoding: { type: "spki", format: "pem" }, privateKeyEncoding: { type: "sec1", format: "pem", cipher: "aes-256-cbc", passphrase: "hunter2" } }).privateKey],
      // An OpenPGP secret key (`gpg --export-secret-keys --armor`): a "PRIVATE KEY BLOCK", here with a version header.
      ["signing/secret.asc", `-----BEGIN PGP PRIVATE KEY BLOCK-----\nVersion: GnuPG v2.4.5\n\n${"lQOYBGVt3n8BCADKz1x9".repeat(4)}\n=Xk2Q\n-----END PGP PRIVATE KEY BLOCK-----\n`],
      // A key in a JSON or JS string, its line breaks written `\n`: a cloud service account's file, a key pasted into code.
      ["firebase-adminsdk.json", JSON.stringify({ type: "service_account", private_key: generateKeyPairSync("rsa", { modulusLength: 2048, publicKeyEncoding: { type: "spki", format: "pem" }, privateKeyEncoding: { type: "pkcs8", format: "pem" } }).privateKey }, null, 2)],
      ["config.js", `export const key = ${JSON.stringify(readFileSync(key, "utf8").replace(/\n/g, "\r\n"))};\n`],
      // A service account's JSON kept in a JSON string (an env var, a config value): its line breaks written `\\n`.
      ["env.json", JSON.stringify({ GOOGLE_CREDENTIALS: JSON.stringify({ type: "service_account", private_key: pem }) })],
      // The key base64-encoded, as CI and Kubernetes secrets keep it: on one line, wrapped at 76 (`base64`), or after a
      // header line (a Ghostly key file), so its "-----BEGIN" is not where a group of 3 bytes starts.
      ["deploy.env", `APP=chess\nPRIVATE_KEY_B64=${Buffer.from(pem).toString("base64")}\n`],
      ["secret.b64", `${Buffer.from(pem).toString("base64").replace(/.{76}/g, "$&\n")}\n`],
      ["k8s/secret.yaml", `data:\n  publisher.key: ${Buffer.from(`Ghostly publisher key (WISP 1200). Secret.\n${pem}`).toString("base64")}\n`],
      // Encoded twice: a base64 secret's value itself base64-encoded (a Kubernetes manifest's `data:` of an env file).
      ["twice.env", `K=${Buffer.from(`KEY=${Buffer.from(pem).toString("base64")}\n`).toString("base64")}\n`],
      // A key built from joined strings, one line each, or a JSON array of its lines.
      ["key.js", `export const key =\n  ${pem.trimEnd().split("\n").map((line) => JSON.stringify(`${line}\n`)).join(" +\n  ")};\n`],
      ["key-lines.json", JSON.stringify({ private_key: pem.trimEnd().split("\n") }, null, 2)],
      // A template literal indented with tabs.
      ["tabbed.js", `export function key() {\n\treturn \`\n${pem.replace(/^(?=.)/gm, "\t\t")}\t\`;\n}\n`],
      // A file saved as UTF-16 (PowerShell's `>`, Notepad's "Unicode"), either byte order.
      ["publisher-utf16.key", Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(pem, "utf16le")])],
      ["publisher-utf16be.key", Buffer.concat([Buffer.from([0xfe, 0xff]), Buffer.from(pem, "utf16le").swap16()])],
    ] as const) {
      const leaky = appFolder(manifest, files);
      mkdirSync(dirname(join(leaky, path)), { recursive: true });
      writeFileSync(join(leaky, path), text);
      const refusal = error(await ghostly(["app", "publish", leaky, "--key", key]), "refused", 1) as { details?: { reason?: string; detail?: string } };
      expect(refusal.details).toEqual({ reason: "private-key", detail: path });
      expect(existsSync(join(leaky, "app.ghostlyapp"))).toBe(false);
    }
    // Code that only names the block (a PEM parser) is not a key.
    // Nor code that wraps a body it is given in the block's lines, nor a picture's base64.
    const lib = 'export const toPem = (base64DerOfThePrivateKeyWrappedAt64Columns) =>\n  "-----BEGIN PRIVATE KEY-----\\n" + base64DerOfThePrivateKeyWrappedAt64Columns + "\\n" +\n  "-----END PRIVATE KEY-----\\n";\n';
    const parser = appFolder(manifest, new Map([...files, ["pem.js", new TextEncoder().encode(`const head = "-----BEGIN PRIVATE KEY-----";\n${lib}`)], ["icon.css", new TextEncoder().encode(`a{background:url(data:image/png;base64,${Buffer.alloc(3000, 7).toString("base64")})}\n`)]]));
    expect(ok(await ghostly(["app", "publish", parser, "--key", key]))).toMatchObject({ files: ["icon.css", "index.html", "pem.js"] });
  }, 60_000);

  it("never bundles a Ghostly home: the CLI's own inside the folder, or any folder holding a profile's store", async () => {
    const key = vectorKey(tmp(), "publisher");
    // A bot's repository with its home beside the code (`GHOSTLY_HOME=./data`): the store holds the profile's seed.
    const dir = tmp();
    ok(await ghostly(["app", "init", dir]));
    ok(await ghostly(["--home", join(dir, "data"), "profile", "create", "first", "--use"]));
    mkdirSync(join(dir, "data", "profiles", "first", "db"), { recursive: true });
    writeFileSync(join(dir, "data", "profiles", "first", "db", "snapshot.bin"), "a store");
    for (const env of [{ GHOSTLY_HOME: join(dir, "data") }, { GHOSTLY_HOME: join(tmp(), "home") }]) {
      const refusal = error(await ghostly(["app", "publish", dir, "--key", key], { env }), "refused", 1) as { message: string; details?: { reason?: string; detail?: string } };
      expect(refusal.details?.reason).toBe("private-key");
      expect(refusal.details?.detail).toMatch(/^data(\/profiles\/first)?$/);
      expect(refusal.message).toContain("move it out of the app's folder");
      expect(existsSync(join(dir, "app.ghostlyapp"))).toBe(false);
    }
    // --home names it as the variable does; the home is refused before its profile has a store too.
    const fresh = tmp();
    ok(await ghostly(["app", "init", fresh]));
    ok(await ghostly(["--home", join(fresh, "bot"), "profile", "create", "first", "--use"]));
    expect((error(await ghostly(["--home", join(fresh, "bot"), "app", "publish", fresh, "--key", key]), "refused", 1) as { details?: unknown }).details).toEqual({ reason: "private-key", detail: "bot" });
    // Another home's profile, deeper in the folder, and the folder that is a profile's own.
    const other = tmp();
    ok(await ghostly(["app", "init", other]));
    mkdirSync(join(other, "backup", "old", "profiles", "ana", "db"), { recursive: true });
    writeFileSync(join(other, "backup", "old", "profiles", "ana", "db", "journal.bin"), "a journal");
    await expect(publishApp(other, key)).rejects.toMatchObject({ details: { reason: "private-key", detail: "backup/old/profiles/ana" } });
    writeFileSync(join(other, "backup", "old", "profiles", "ana", "ghostly-app.json"), readFileSync(join(other, "ghostly-app.json")));
    await expect(publishApp(join(other, "backup", "old", "profiles", "ana"), key)).rejects.toMatchObject({ details: { reason: "private-key", detail: "." } });
    // A store under any name: a profile's folder copied as another, a bare store folder, and the store folder itself.
    const copied = tmp();
    ok(await ghostly(["app", "init", copied]));
    mkdirSync(join(copied, "data", "db"), { recursive: true });
    for (const file of ["snapshot.bin", "journal.bin"]) writeFileSync(join(copied, "data", "db", file), "a store");
    await expect(publishApp(copied, key)).rejects.toMatchObject({ details: { reason: "private-key", detail: "data/db" } });
    const loose = tmp();
    ok(await ghostly(["app", "init", loose]));
    mkdirSync(join(loose, "store"));
    for (const file of ["journal.bin", "rows.db", "snapshot.bin"]) writeFileSync(join(loose, "store", file), "a store");
    await expect(publishApp(loose, key)).rejects.toMatchObject({ details: { reason: "private-key", detail: "store" } });
    writeFileSync(join(loose, "store", "ghostly-app.json"), readFileSync(join(loose, "ghostly-app.json")));
    await expect(publishApp(join(loose, "store"), key)).rejects.toMatchObject({ details: { reason: "private-key", detail: "." } });
    // A folder that is only named so, with no store in it, is the app's.
    const plain = tmp();
    ok(await ghostly(["app", "init", plain]));
    mkdirSync(join(plain, "profiles", "ana"), { recursive: true });
    writeFileSync(join(plain, "profiles", "ana", "card.json"), "{}");
    writeFileSync(join(plain, "snapshot.bin"), "a game's save");
    expect(ok(await ghostly(["app", "publish", plain, "--key", key]))).toMatchObject({ files: expect.arrayContaining(["profiles/ana/card.json", "snapshot.bin"]) });
  }, 60_000);

  it("reads a file of key headers with no end once: 1 MiB of them publishes in moments, a key after them is still found", async () => {
    const { manifest, files } = chess();
    const key = vectorKey(tmp(), "publisher");
    // Cut keys (a test fixture, a log): each header and a body line, never an END. Each header was read to the end of
    // the file again, about 30 s for this 1 MiB.
    const cut = `-----BEGIN PRIVATE KEY-----\n${"MC4CAQAwBQYDK2VwBCIEI".repeat(3)}\n`.repeat(1024 * 1024 / 92);
    const dir = appFolder(manifest, new Map([...files, ["fixtures/cut.pem", new TextEncoder().encode(cut)]]));
    const started = performance.now();
    expect(await publishApp(dir, key)).toMatchObject({ files: ["fixtures/cut.pem", "index.html"] });
    expect(performance.now() - started).toBeLessThan(3_000);
    const leaky = appFolder(manifest, new Map([...files, ["fixtures/cut.pem", new TextEncoder().encode(cut + readFileSync(key, "utf8"))]]));
    await expect(publishApp(leaky, key)).rejects.toMatchObject({ details: { reason: "private-key", detail: "fixtures/cut.pem" } });
  }, 60_000);

  it("reads one long base64 run without running out of stack: a 6 MiB inlined asset publishes", async () => {
    const { manifest, files } = chess();
    const key = vectorKey(tmp(), "publisher");
    // A wasm inlined as a data URL: one run of base64 past the 5 MiB the scan's stack held.
    const wasm = `export const url = "data:application/wasm;base64,${randomBytes(4.5 * 1024 * 1024).toString("base64")}";\n`;
    const dir = appFolder(manifest, new Map([...files, ["engine.js", new TextEncoder().encode(wasm)]]));
    expect(await publishApp(dir, key)).toMatchObject({ files: ["engine.js", "index.html"] });
  }, 60_000);

  it("reads a long body after a key header without running out of stack: 8 MB of data publishes, with an end it is a key", async () => {
    const { manifest, files } = chess();
    const key = vectorKey(tmp(), "publisher");
    // A header, then more body than the scan's stack held (about 5.6 M characters): an engine error, no file named.
    const long = `-----BEGIN PRIVATE KEY-----\n${"MC4CAQAwBQYDK2VwBCIEI-".repeat(8 * 1024 * 1024 / 22)}`;
    const dir = appFolder(manifest, new Map([...files, ["data.txt", new TextEncoder().encode(long)]]));
    expect(await publishApp(dir, key)).toMatchObject({ files: ["data.txt", "index.html"] });
    const leaky = appFolder(manifest, new Map([...files, ["data.txt", new TextEncoder().encode(`${long}\n-----END PRIVATE KEY-----\n`)]]));
    await expect(publishApp(leaky, key)).rejects.toMatchObject({ details: { reason: "private-key", detail: "data.txt" } });
  }, 60_000);

  // Secrets the CLI's guard knows (secretGuard.ts, findSecret) in any text file, a key file's first line after a byte
  // order mark or blank lines, and ghostly-app.json itself, whose description and release notes stores show. Every
  // value is made here: no real key or seed sits in the repository.
  it("never bundles a wallet's secret, a key file after a byte order mark or blank lines, nor a secret in ghostly-app.json", async () => {
    const { manifest, files } = chess();
    const key = vectorKey(tmp(), "publisher");
    const pem = readFileSync(key, "utf8");
    const hex = (bytes: number) => randomBytes(bytes).toString("hex");
    const mnemonic = generateMnemonic(englishWords);
    const nsec = bech32.encode("nsec", bech32.toWords(randomBytes(32)));
    const wif = createBase58check(sha256).encode(Uint8Array.from([0x80, ...randomBytes(32), 0x01]));
    const xprv = HDKey.fromMasterSeed(randomBytes(32)).privateExtendedKey;
    const proof = { amount: 8, id: "00ad268c4d1f5826", secret: hex(32), C: `02${hex(32)}` };
    const cashuA = `cashuA${Buffer.from(JSON.stringify({ token: [{ mint: "https://mint.example", proofs: [proof] }], unit: "sat" })).toString("base64url")}`;
    // CBOR of {t: [{p: [{a: 8}]}], u: "sat"}.
    const cashuB = `cashuB${Buffer.from("a2617481a1617081a1616108617563736174", "hex").toString("base64url")}`;
    for (const [path, text] of [
      ["publisher.key", `\ufeffGhostly publisher key (WISP 1200). Secret.\n`],
      ["old/store.key", `\n\r\nGhostly store key (WISP 1200). Secret.\n`],
      ["seed.txt", `${mnemonic}\n`],
      ["wallet.json", JSON.stringify({ mnemonic }, null, 2)],
      ["backup.js", `export const words = ${JSON.stringify(mnemonic.split(" "))};\n`],
      ["nostr.js", `export const nsec = "${nsec}";\n`],
      // After a `\n` written in a JSON string: the letter n is not part of the key.
      ["notes.json", JSON.stringify({ text: `line one\n${nsec}` })],
      ["keys.json", JSON.stringify({ wif })],
      ["hd.js", `const root = '${xprv}';\n`],
      ["tip.txt", `Thanks! ${cashuA}\n`],
      ["tip-b.json", JSON.stringify({ token: cashuB })],
      ["config.json", JSON.stringify({ relay: "wss://relay.example", privkey: hex(32) }, null, 2)],
      // Base64 after a line of base64's letters: the run starts one character past a group of 4.
      ["ci/token.b64", `token\n${Buffer.from(pem).toString("base64")}\n`],
    ] as const) {
      const leaky = appFolder(manifest, files);
      mkdirSync(dirname(join(leaky, path)), { recursive: true });
      writeFileSync(join(leaky, path), text);
      const refusal = error(await ghostly(["app", "publish", leaky, "--key", key]), "refused", 1) as { details?: { reason?: string; detail?: string } };
      expect(refusal.details, path).toEqual({ reason: "private-key", detail: path });
      expect(existsSync(join(leaky, "app.ghostlyapp"))).toBe(false);
    }
    // In the manifest's own fields: refused as ghostly-app.json, which is said to keep it out of its fields.
    for (const leak of [{ description: `${manifest.description}\n\n${pem}` }, { releaseNotes: `Fixed the clock. ${mnemonic}` }]) {
      const leaky = appFolder({ ...manifest, ...leak }, files);
      const refusal = error(await ghostly(["app", "publish", leaky, "--key", key]), "refused", 1) as { message: string; details?: { reason?: string; detail?: string } };
      expect(refusal.details).toEqual({ reason: "private-key", detail: "ghostly-app.json" });
      expect(refusal.message).toContain("take it out of the manifest's fields");
      expect(existsSync(join(leaky, "app.ghostlyapp"))).toBe(false);
    }
    // Not secrets: hashes under their own names, a lockfile's integrity, prose and docs that name the kinds, a key
    // file's first line inside a page, a wallet's copy of BIP39's list, whole (a run of 2048 seed words is no seed) or a
    // piece of it in the list's order, and a file of 12 list words whose checksum fails (a message of them alone is
    // asked about; a file's are not a seed).
    const clean = appFolder(manifest, new Map([...files, ...([
      ["package-lock.json", JSON.stringify({ packages: { "node_modules/x": { version: "1.0.0", integrity: `sha512-${randomBytes(64).toString("base64")}` } } }, null, 2)],
      ["hashes.json", JSON.stringify({ sha256: hex(32), digest: `0x${hex(32)}`, seedHash: hex(32), commit: hex(20) }, null, 2)],
      ["about.txt", `${manifest.description}\n`],
      ["docs.md", "# Keys\n\nBack up the 12 or 24 words of your seed; never paste an nsec1… key, an xprv or a WIF, and a Cashu token (cashuA…) is money.\nThe key file opens with Ghostly publisher key (WISP 1200), on its first line.\n"],
      ["twelve.txt", `ability ${"abandon ".repeat(11).trim()}`],
      // Names that start as a token does, which decode to none.
      ["wallet.js", "export const cashuAmountFormatterHelper = (sat) => `${sat} sat`;\n"],
      // Code is full of the list's words, these 13 between its marks pass a checksum (apps/ui's useFloatingBox).
      ["box.js", "export function fit(field, top, bottom) {\n  if (field.height > 0 && field.top > top && field.top < bottom) bottom = field.top;\n  return { top, bottom };\n}\n"],
      ["words.js", `export const words = ${JSON.stringify(englishWords)};\n`],
      // 24 of the list in its order, some 12 of which pass the checksum.
      ["words-b.txt", `${englishWords.slice(24, 48).join("\n")}\n`],
      // A game's bank of 64 of the list's words, in no order: more in a row than a seed has.
      ["bank.json", JSON.stringify(Array.from({ length: 64 }, (_, i) => englishWords[(i * 997) % 2048]))],
    ] as const).map(([path, text]) => [path, new TextEncoder().encode(text)] as [string, Uint8Array])]));
    expect(ok(await ghostly(["app", "publish", clean, "--key", key]))).toMatchObject({ files: ["about.txt", "bank.json", "box.js", "docs.md", "hashes.json", "index.html", "package-lock.json", "twelve.txt", "wallet.js", "words-b.txt", "words.js"] });
  }, 60_000);

  // The guard's other kinds: a node's login (an LND macaroon, a Core Lightning rune, a bitcoind cookie or RPC password)
  // and a remote signer's link with its secret. Every value is made here.
  it("never bundles a node's login nor a signer's link with its secret", async () => {
    const { manifest, files } = chess();
    const key = vectorKey(tmp(), "publisher");
    const hex = (bytes: number) => randomBytes(bytes).toString("hex");
    // Version 2, location "lnd", an identifier, and the 32-byte signature.
    const macaroon = Buffer.from([2, 1, 3, ...Buffer.from("lnd"), 2, 16, ...randomBytes(16), 6, 32, ...randomBytes(32)]);
    // createrune's: a 32-byte authcode (not text), then its unique id, in padded base64url.
    const rune = Buffer.concat([Buffer.from([0]), randomBytes(31), Buffer.from("=0")]).toString("base64url") + "==";
    const pubkey = hex(32);
    for (const [path, text] of [
      ["lnd.json", JSON.stringify({ host: "node.example:10009", macaroon: macaroon.toString("hex") })],
      ["lnd-b.json", JSON.stringify({ host: "node.example:8080", macaroon: macaroon.toString("base64") })],
      ["cln.json", JSON.stringify({ host: "node.example", rune })],
      // After a built app's inline font: its base64 between `+` and `/` is hundreds of runs a rune's length.
      ["bundle.js", `const font = "data:font/woff2;base64,${randomBytes(60 * 1024).toString("base64")}";\nexport const cln = { rune: "${rune}" };\n`],
      // The same, under no word that says it is one: createrune's id alone.
      ["bundle-b.js", `const font = "data:font/woff2;base64,${randomBytes(60 * 1024).toString("base64")}";\nexport const login = "${rune}";\n`],
      ["bitcoin.conf", `rpcuser=ana\nrpcpassword=${hex(32)}\n`],
      ["cookie.txt", `__cookie__:${hex(32)}`],
      ["signer.js", `export const link = "bunker://${pubkey}?relay=wss%3A%2F%2Frelay.example&secret=${hex(16)}";\n`],
    ] as const) {
      const leaky = appFolder(manifest, new Map([...files, [path, new TextEncoder().encode(text)]]));
      await expect(publishApp(leaky, key), path).rejects.toMatchObject({ details: { reason: "private-key", detail: path } });
      expect(existsSync(join(leaky, "app.ghostlyapp"))).toBe(false);
    }
    // Not secrets: a signer's link with no secret, code that builds one, a hash beside a word about cookies.
    const clean = appFolder(manifest, new Map([...files, ...([
      ["signer.js", `export const link = "bunker://${pubkey}?relay=wss://relay.example";\nexport const make = (pk, relay, secret) => \`nostrconnect://\${pk}?relay=\${relay}&secret=\${secret}\`;\n`],
      ["consent.js", `const cookieHash = "${hex(32)}"; document.cookie = "seen=1";\n`],
    ] as const).map(([path, text]) => [path, new TextEncoder().encode(text)] as [string, Uint8Array])]));
    expect(await publishApp(clean, key)).toMatchObject({ files: ["consent.js", "index.html", "signer.js"] });
  }, 60_000);

  it("refuses a source with a query or fragment, where a private repository's link carries its token, and writes no bundle", async () => {
    const { manifest, files } = chess();
    const key = vectorKey(tmp(), "publisher");
    for (const source of ["https://raw.githubusercontent.com/ana/chess/HEAD/app.ghostlyapp?token=GHSAT0SECRET", "https://raw.githubusercontent.com/ana/chess/HEAD/app.ghostlyapp#GHSAT0SECRET"]) {
      const dir = appFolder({ ...manifest, sources: [source] }, files);
      const refusal = error(await ghostly(["app", "publish", dir, "--key", key]), "refused", 1) as { message: string; details?: { reason?: string; detail?: string } };
      expect(refusal.details).toMatchObject({ reason: "private-link", detail: "sources" });
      expect(refusal.message).toContain("https://raw.githubusercontent.com/ana/chess/HEAD/app.ghostlyapp?…");
      expect(refusal.message).not.toContain("GHSAT0SECRET");
      expect(existsSync(join(dir, "app.ghostlyapp"))).toBe(false);
    }
    // A homepage's query is no token: no client reads it.
    expect(await publishApp(appFolder({ ...manifest, homepage: "https://ana.example/chess?ref=ghostly" }, files), key)).toMatchObject({ files: ["index.html"] });
  }, 60_000);

  it("lists a folder's files in the manifest's order when a file and a folder share a prefix", async () => {
    const { manifest, files } = chess();
    const text = (s: string) => new TextEncoder().encode(s);
    const dir = appFolder(manifest, new Map([...files, ["lib/x.js", text("1")], ["lib-extra.js", text("2")], ["img/a.txt", text("3")], ["img.txt", text("4")]]));
    const made = ok(await ghostly(["app", "publish", dir, "--key", vectorKey(tmp(), "publisher")]));
    expect(made.files).toEqual(["img.txt", "img/a.txt", "index.html", "lib-extra.js", "lib/x.js"]);
    expect(ok(await ghostly(["app", "verify", join(dir, "app.ghostlyapp")]))).toMatchObject({ valid: true });
  }, 60_000);

  it("says what is wrong with the source: a usage error, fields publish writes, a manifest a client refuses", async () => {
    const { manifest, files } = chess();
    const keys = tmp();
    const key = vectorKey(keys, "publisher");
    error(await ghostly(["app", "publish", tmp()]), "usage", 2);
    error(await ghostly(["app", "publish", tmp(), "--key", key]), "not_found", 3);
    const dir = appFolder(manifest, files);
    writeFileSync(join(dir, "ghostly-app.json"), JSON.stringify({ ...JSON.parse(readFileSync(join(dir, "ghostly-app.json"), "utf8")), publisher: manifest.publisher }));
    expect(error(await ghostly(["app", "publish", dir, "--key", key]), "bad_request", 1).message).toContain("publish writes it");
    const long = appFolder({ ...manifest, title: "x".repeat(41) }, files);
    const refusal = error(await ghostly(["app", "publish", long, "--key", key]), "refused", 1) as { details?: { reason?: string; detail?: string } };
    expect(refusal.details).toEqual({ reason: "bad-field", detail: "title is not valid" });
    // A key written twice: JSON.parse keeps the last, a person reading the file sees the first.
    const twice = appFolder(manifest, files);
    writeFileSync(join(twice, "ghostly-app.json"), `{"title":"Mine",${readFileSync(join(twice, "ghostly-app.json"), "utf8").trimStart().slice(1)}`);
    const repeated = error(await ghostly(["app", "publish", twice, "--key", key]), "refused", 1) as { details?: { reason?: string; detail?: string } };
    expect(repeated.details).toEqual({ reason: "not-json", detail: "\"title\" is written twice" });
    expect(existsSync(join(twice, "app.ghostlyapp"))).toBe(false);
    // A field missing from the source names the file, not a missing --key; the JSON detail stays the field.
    const { kind: _kind, ...kindless } = manifest;
    const missing = error(await ghostly(["app", "publish", appFolder(kindless as typeof manifest, files), "--key", key]), "refused", 1) as { message: string; details?: { reason?: string; detail?: string } };
    expect(missing.message).toContain("(missing-key: kind in ghostly-app.json)");
    expect(missing.details).toEqual({ reason: "missing-key", detail: "kind" });
    // Dot files stay out of the bundle, and say so.
    const dotted = appFolder(manifest, files);
    writeFileSync(join(dotted, ".DS_Store"), "x");
    expect(ok(await ghostly(["app", "publish", dotted, "--key", key]))).toMatchObject({ files: ["index.html"], skipped: [".DS_Store"] });
  }, 60_000);

  it("refuses a file or folder name that is not UTF-8 as a bad path, as any other name no bundle path may be", async (context) => {
    const { manifest, files } = chess();
    const key = vectorKey(tmp(), "publisher");
    const named = (name: Buffer, folder = false) => {
      const dir = appFolder(manifest, files);
      const full = Buffer.concat([Buffer.from(`${dir}/`), name]);
      try {
        if (folder) { mkdirSync(full); writeFileSync(Buffer.concat([full, Buffer.from("/a.js")]), "x"); } else writeFileSync(full, "x");
      } catch { return null; } // a file system that holds UTF-8 names only (macOS)
      return dir;
    };
    const spaced = named(Buffer.from("my file.js"));
    const bytes = named(Buffer.from([0xff, 0xfe, 0x2e, 0x6a, 0x73]));
    const folder = named(Buffer.from([0x6c, 0x69, 0x62, 0xff]), true);
    if (!spaced || !bytes || !folder) return context.skip();
    expect((error(await ghostly(["app", "publish", spaced, "--key", key]), "refused", 1) as { details?: { reason?: string } }).details?.reason).toBe("bad-path");
    for (const [dir, detail] of [[bytes, "��.js"], [folder, "lib�"]] as const) {
      const refusal = error(await ghostly(["app", "publish", dir, "--key", key]), "refused", 1) as { message: string; details?: { reason?: string; detail?: string } };
      expect(refusal.details).toEqual({ reason: "bad-path", detail });
      expect(refusal.message).toContain("not UTF-8");
      expect(existsSync(join(dir, "app.ghostlyapp"))).toBe(false);
    }
  }, 60_000);

  it("refuses a path option given as \"\" (an unset variable) as naming no file, never the current folder", async () => {
    const { manifest, files } = chess();
    const dir = appFolder(manifest, files);
    const keys = tmp();
    const fresh = join(keys, "new.key");
    expect(error(await ghostly(["app", "publish", dir, "--key", fresh, "--out", ""]), "usage", 2).message).toMatch(/^A path given as "" names no file/);
    // Nothing was made: no key, no bundle.
    expect(existsSync(fresh)).toBe(false);
    expect(existsSync(join(dir, "app.ghostlyapp"))).toBe(false);
    const key = vectorKey(keys, "publisher");
    ok(await ghostly(["app", "publish", dir, "--key", key]));
    expect(error(await ghostly(["app", "revoke", dir, "--key", key, "--up-to", "1", "--bundle", ""]), "usage", 2).message).toMatch(/^A path given as "" names no file/);
    const index = join(tmp(), "index.json");
    writeFileSync(index, "{}");
    expect(error(await ghostly(["store", "sign", index, "--key", join(keys, "store.key"), "--out", ""]), "usage", 2).message).toMatch(/^A path given as "" names no file/);
    expect(existsSync(join(keys, "store.key"))).toBe(false);
  }, 60_000);

  it("names a store index that is a folder, as every other file option does", async () => {
    const keys = tmp();
    const folder = tmp();
    expect(error(await ghostly(["store", "sign", folder, "--key", join(keys, "store.key")]), "bad_request", 1).message).toBe(`${folder} is a folder: name a file`);
    expect(existsSync(join(keys, "store.key"))).toBe(false);
  }, 60_000);

  it("names a file that stands where an output folder goes, not Node's raw EEXIST as an engine error", async () => {
    const { manifest, files } = chess();
    const dir = appFolder(manifest, files);
    const file = join(tmp(), "a-file");
    writeFileSync(file, "x");
    const inTheWay = `${file} is a file, not a folder`;
    expect(error(await ghostly(["app", "publish", dir, "--key", join(file, "new.key")]), "not_found", 3).message).toBe(inTheWay);
    expect(error(await ghostly(["app", "publish", dir, "--key", vectorKey(tmp(), "publisher"), "--out", join(file, "app.ghostlyapp")]), "not_found", 3).message).toBe(inTheWay);
    const index = join(tmp(), "index.json");
    const { key: _key, ...unsigned } = JSON.parse(storeVectors.valid[0].index) as Record<string, unknown>;
    writeFileSync(index, JSON.stringify(unsigned));
    expect(error(await ghostly(["store", "sign", index, "--key", vectorKey(tmp(), "store"), "--out", file]), "not_found", 3).message).toBe(inTheWay);
  }, 60_000);
});

describe("app publish --sequence", () => {
  it("sets the sequence, refused unless higher than the bundle at the output", async () => {
    const { manifest, files } = chess();
    const dir = appFolder(manifest, files);
    const key = vectorKey(tmp(), "publisher");
    expect(ok(await ghostly(["app", "publish", dir, "--key", key, "--sequence", "5"]))).toMatchObject({ sequence: 5, previous: null });
    expect((error(await ghostly(["app", "publish", dir, "--key", key, "--sequence", "5"]), "refused", 1) as { details?: { reason?: string } }).details?.reason).toBe("equivocation");
    expect((error(await ghostly(["app", "publish", dir, "--key", key, "--sequence", "4"]), "refused", 1) as { details?: { reason?: string } }).details?.reason).toBe("rollback");
    error(await ghostly(["app", "publish", dir, "--key", key, "--sequence", "0"]), "usage", 2);
    expect(ok(await ghostly(["app", "publish", dir, "--key", key]))).toMatchObject({ sequence: 6, previous: 5 });
  }, 60_000);
});

describe("app revoke", () => {
  it("adds signed revocations a client reads to ghostly-revoke.json, by the app's own key only", async () => {
    const { manifest, files } = chess();
    const dir = appFolder(manifest, files);
    const keys = tmp();
    const key = vectorKey(keys, "publisher");
    const first = ok(await ghostly(["app", "publish", dir, "--key", key]));
    const byDigest = ok(await ghostly(["app", "revoke", dir, "--key", key, "--digest", first.digest as string, "--reason", "Leaked a test move list"]));
    expect(byDigest).toMatchObject({ app: `${manifest.publisher}/chess`, digests: [first.digest], current: true, added: true, revocations: 1 });
    // The same statement again adds nothing; up to a sequence adds a second one.
    expect(ok(await ghostly(["app", "revoke", dir, "--key", key, "--digest", first.digest as string, "--reason", "Leaked a test move list"]))).toMatchObject({ added: false, revocations: 1 });
    expect(ok(await ghostly(["app", "revoke", dir, "--key", key, "--up-to", "1"]))).toMatchObject({ upTo: 1, current: true, added: true, revocations: 2 });

    const read = readAppRevocations(new Uint8Array(readFileSync(join(dir, "ghostly-revoke.json"))));
    expect(read.ok).toBe(true);
    const version = { ref: `${manifest.publisher}/chess`, sequence: 1, digest: first.digest as string };
    expect(appRevocationFor(version, read.ok ? read.revocations : [])).not.toBeNull();
    // The list is never bundled: the next version leaves it out.
    expect(ok(await ghostly(["app", "publish", dir, "--key", key]))).toMatchObject({ files: ["index.html"], sequence: 2 });

    const other = error(await ghostly(["app", "revoke", dir, "--key", vectorKey(keys, "other publisher"), "--up-to", "1"]), "refused", 1) as { details?: { reason?: string } };
    expect(other.details?.reason).toBe("signature-key");
    error(await ghostly(["app", "revoke", dir, "--key", join(keys, "missing.pem"), "--up-to", "1"]), "not_found", 3);
    expect(existsSync(join(keys, "missing.pem"))).toBe(false);
    error(await ghostly(["app", "revoke", dir, "--key", key]), "usage", 2);
    error(await ghostly(["app", "revoke", dir, "--key", key, "--up-to", "1", "--digest", first.digest as string]), "usage", 2);
    expect(error(await ghostly(["app", "revoke", dir, "--key", key, "--digest", "not-a-digest"]), "usage", 2).message).toContain("--digest \"not-a-digest\"");
    expect(readAppRevocations(new Uint8Array(readFileSync(join(dir, "ghostly-revoke.json"))))).toMatchObject({ ok: true, revocations: { length: 2 } });
  }, 60_000);

  it("signs the digests sorted, so the same digests in another order add nothing", async () => {
    const { manifest, files } = chess();
    const dir = appFolder(manifest, files);
    const key = vectorKey(tmp(), "publisher");
    ok(await ghostly(["app", "publish", dir, "--key", key]));
    const [low, high] = ["version a", "version b"].map((v) => createHash("sha256").update(v).digest("base64url")).sort();
    expect(ok(await ghostly(["app", "revoke", dir, "--key", key, "--digest", high!, "--digest", low!]))).toMatchObject({ digests: [low, high], added: true, revocations: 1 });
    expect(ok(await ghostly(["app", "revoke", dir, "--key", key, "--digest", low!, "--digest", high!]))).toMatchObject({ digests: [low, high], added: false, revocations: 1 });
    const read = readAppRevocations(new Uint8Array(readFileSync(join(dir, "ghostly-revoke.json"))));
    expect(read.ok && read.revocations.map((r) => r.statement)).toEqual([{ ghostlyRevoke: 1, app: `${manifest.publisher}/chess`, digests: [low, high] }]);

    // A list an older CLI signed in the order given is matched too.
    const seed = createHash("sha256").update("ghostly apps vectors: publisher").digest();
    const held = await signAppRevocation({ ghostlyRevoke: 1, app: `${manifest.publisher}/chess`, digests: [high!, low!] }, seedSigner(seed));
    writeFileSync(join(dir, "ghostly-revoke.json"), canonicalJsonBytes([held] as never));
    expect(ok(await ghostly(["app", "revoke", dir, "--key", key, "--digest", low!, "--digest", high!]))).toMatchObject({ added: false, revocations: 1 });
  }, 60_000);

  it("refuses a bad --digest or --reason as a usage error naming the option, and signs no empty reason", async () => {
    const { manifest, files } = chess();
    const dir = appFolder(manifest, files);
    const key = vectorKey(tmp(), "publisher");
    const first = ok(await ghostly(["app", "publish", dir, "--key", key]));
    const digest = first.digest as string;
    const revoke = async (...args: string[]) => error(await ghostly(["app", "revoke", dir, "--key", key, ...args]), "usage", 2).message;

    expect(await revoke("--digest", "nope")).toBe("--digest \"nope\" is not a bundle digest (43 base64url characters, as app verify prints it)");
    expect(await revoke("--digest", digest, "--digest", digest)).toBe(`--digest ${digest} is given twice`);
    const many = Array.from({ length: 65 }, (_, i) => ["--digest", createHash("sha256").update(`version ${i}`).digest("base64url")]).flat();
    expect(await revoke(...many)).toContain("--digest is given at most 64 times");
    // Empty, blank, two lines or past 200 characters: never signed, never published.
    expect(await revoke("--up-to", "1", "--reason", "")).toBe("--reason is one line of 1 to 200 characters, not \"\"");
    expect(await revoke("--up-to", "1", "--reason", "   ")).toBe("--reason is one line of 1 to 200 characters, not \"   \"");
    expect(await revoke("--up-to", "1", "--reason", "two\nlines")).toBe("--reason is one line of 1 to 200 characters, not \"two\\nlines\"");
    expect(await revoke("--up-to", "1", "--reason", "x".repeat(600))).toBe("--reason is one line of 1 to 200 characters, not 600 characters");
    expect(existsSync(join(dir, "ghostly-revoke.json"))).toBe(false);

    // A reason of exactly 200 characters is still signed and published.
    expect(ok(await ghostly(["app", "revoke", dir, "--key", key, "--digest", digest, "--reason", "y".repeat(200)]))).toMatchObject({ digests: [digest], reason: "y".repeat(200), added: true, revocations: 1 });
  }, 60_000);

  it("refuses --up-to past the newest version unless --force, and publish never makes a version the list already stops", async () => {
    const { manifest, files } = chess();
    const dir = appFolder(manifest, files);
    const key = vectorKey(tmp(), "publisher");
    for (let i = 0; i < 3; i++) ok(await ghostly(["app", "publish", dir, "--key", key]));
    // A typo, 30 for 3: clients keep a revocation for good, so versions 4 to 30 would be stopped before they exist.
    // --force lifts it, so it asks for a confirmation (exit 5), as a --reason that looks like a secret does.
    const typo = error(await ghostly(["app", "revoke", dir, "--key", key, "--up-to", "30"]), "confirm", 5);
    expect(typo.message).toContain("--up-to 3");
    expect(existsSync(join(dir, "ghostly-revoke.json"))).toBe(false);
    // Meant (versions published from another folder went past this bundle): --force writes it.
    expect(ok(await ghostly(["app", "revoke", dir, "--key", key, "--up-to", "30", "--force"]))).toMatchObject({ upTo: 30, current: true, added: true });
    // The next version, 4, is one the list stops: refused, naming the sequence that clears it, and nothing written.
    const before = readFileSync(join(dir, "app.ghostlyapp"));
    const stopped = error(await ghostly(["app", "publish", dir, "--key", key]), "refused", 1) as { message: string; details?: { reason?: string; sequence?: number } };
    expect(stopped.details).toMatchObject({ reason: "revoked", sequence: 31 });
    expect(stopped.message).toContain("--sequence 31");
    error(await ghostly(["app", "publish", dir, "--key", key, "--sequence", "30"]), "refused", 1);
    expect(readFileSync(join(dir, "app.ghostlyapp")).equals(before)).toBe(true);
    expect(ok(await ghostly(["app", "publish", dir, "--key", key, "--sequence", "31"]))).toMatchObject({ sequence: 31, previous: 3 });
    // Up to the bundle's own sequence needs no --force.
    expect(ok(await ghostly(["app", "revoke", dir, "--key", key, "--up-to", "31"]))).toMatchObject({ upTo: 31, current: true });
  });

  it("is read by app verify and app serve from the ghostly-revoke.json beside the bundle, as a client reads it", async () => {
    const { manifest, files } = chess();
    const dir = appFolder(manifest, files);
    const key = vectorKey(tmp(), "publisher");
    const bundle = join(dir, "app.ghostlyapp");
    const first = ok(await ghostly(["app", "publish", dir, "--key", key]));
    expect(ok(await ghostly(["app", "verify", bundle]))).toMatchObject({ valid: true, digest: first.digest });
    ok(await ghostly(["app", "revoke", dir, "--key", key, "--digest", first.digest as string, "--reason", "Leaked a test move list"]));

    const refusal = error(await ghostly(["app", "verify", bundle]), "refused", 1) as { message: string; details?: { reason?: string; detail?: string } };
    expect(refusal.details).toMatchObject({ reason: "revoked", detail: "Leaked a test move list" });
    expect(refusal.message).toContain("revoked");
    const served = error(await ghostly(["--home", home("revoked"), "app", "serve", bundle, "--grant", "chat"]), "refused", 1) as { details?: { reason?: string } };
    expect(served.details?.reason).toBe("revoked");

    // A version the list does not cover is valid.
    expect(ok(await ghostly(["app", "publish", dir, "--key", key]))).toMatchObject({ sequence: 2 });
    expect(ok(await ghostly(["app", "verify", bundle]))).toMatchObject({ valid: true, sequence: 2 });
  }, 60_000);

  it("writes the list beside --bundle, where app verify reads it, and publish to that --out reads it there", async () => {
    const { manifest, files } = chess();
    const dir = appFolder(manifest, files);
    const key = vectorKey(tmp(), "publisher");
    // A publish folder of its own, as `--out` into a site's folder.
    const bundle = join(tmp(), "pubout", "app.ghostlyapp");
    ok(await ghostly(["app", "publish", dir, "--key", key, "--out", bundle]));
    const revoked = ok(await ghostly(["app", "revoke", dir, "--key", key, "--bundle", bundle, "--up-to", "1"]));
    expect(revoked).toMatchObject({ upTo: 1, current: true, added: true, file: join(dirname(bundle), "ghostly-revoke.json") });
    expect(existsSync(join(dir, "ghostly-revoke.json"))).toBe(false);
    expect((error(await ghostly(["app", "verify", bundle]), "refused", 1) as { details?: { reason?: string } }).details?.reason).toBe("revoked");
    // The next version into that --out is checked against the list beside it.
    expect(ok(await ghostly(["app", "publish", dir, "--key", key, "--out", bundle]))).toMatchObject({ sequence: 2 });
    ok(await ghostly(["app", "revoke", dir, "--key", key, "--bundle", bundle, "--up-to", "3", "--force"]));
    expect((error(await ghostly(["app", "publish", dir, "--key", key, "--out", bundle]), "refused", 1) as { details?: { reason?: string; sequence?: number } }).details).toMatchObject({ reason: "revoked", sequence: 4 });

    // A bundle in a folder under the app's: its list beside it is never bundled.
    const inner = join(dir, "dist", "app.ghostlyapp");
    ok(await ghostly(["app", "publish", dir, "--key", key, "--out", inner]));
    expect(ok(await ghostly(["app", "revoke", dir, "--key", key, "--bundle", inner, "--up-to", "1"]))).toMatchObject({ file: join(dir, "dist", "ghostly-revoke.json") });
    expect(ok(await ghostly(["app", "publish", dir, "--key", key, "--out", inner]))).toMatchObject({ files: ["index.html"], sequence: 2 });
    // Its help says so: the list beside the bundle, not in <dir>.
    for (const args of [["help", "app", "revoke"], ["app", "revoke", "--help"]]) {
      const { stdout } = await ghostly(args);
      expect(stdout, args.join(" ")).toContain("added to the ghostly-revoke.json beside the bundle (<dir>/app.ghostlyapp, or --bundle)");
      expect(stdout, args.join(" ")).not.toContain("<dir>/ghostly-revoke.json");
    }
  }, 60_000);
});

describe("writing a bundle, a revocation list or a store index", () => {
  it("writes a new file by its temporary name, never into one that is there or where a link there points", () => {
    if (process.platform === "win32") return;
    const dir = tmp();
    const other = join(tmp(), "someone-else.txt");
    writeFileSync(other, "untouched");
    const out = join(dir, "app.ghostlyapp");
    const temporary = join(dir, `.app.ghostlyapp.${process.pid}.tmp`);
    symlinkSync(other, temporary);
    writeWhole(out, new TextEncoder().encode("bundle"));
    expect(readFileSync(other, "utf8")).toBe("untouched");
    expect(readFileSync(out, "utf8")).toBe("bundle");
    expect(lstatSync(out).isSymbolicLink()).toBe(false);
    expect(existsSync(temporary)).toBe(false);
    expect(statSync(out).mode & 0o777).toBe(0o644 & ~process.umask());
  });
});

describe("app verify", () => {
  it.each(bundleVectors.invalid.map((v) => [v.name, v] as const))("refuses %s with the vector's code", async (_, vector) => {
    const path = join(tmp(), "app.ghostlyapp");
    writeFileSync(path, fromSegments(vector.bytes));
    const refusal = await verifyApp(path).then(() => null, (e: unknown) => e);
    expect(refusal).toBeInstanceOf(CliError);
    expect((refusal as CliError).code).toBe("refused");
    expect((refusal as CliError).details?.reason).toBe(vector.refusal);
  });

  it("answers exit 1 with the reason for a tampered bundle, 3 for no file, 2 for a URL a client does not read", async () => {
    const { vector } = chess();
    const bytes = fromSegments(vector.bytes);
    bytes[bytes.length - 1] ^= 1;
    const path = join(tmp(), "app.ghostlyapp");
    writeFileSync(path, bytes);
    const refusal = error(await ghostly(["app", "verify", path]), "refused", 1) as { details?: { reason?: string; detail?: string } };
    expect(refusal.details).toEqual({ reason: "file-hash", detail: "index.html" });
    error(await ghostly(["app", "verify", join(tmp(), "none.ghostlyapp")]), "not_found", 3);
    error(await ghostly(["app", "verify", "http://example.com/app.ghostlyapp"]), "usage", 2);
    error(await ghostly(["app", "verify", "https://cdn.jsdelivr.net/gh/ana/chess@main/app.ghostlyapp"]), "usage", 2);
  }, 60_000);
});

describe("a file that is not a regular one, in a bundle's place or its folder", () => {
  // A device or a FIFO says size 0 and never ends: read, it held the command (and a daemon serving it) until killed.
  const notFile = async (run: Promise<unknown>) => {
    const refusal = await run.then(() => null, (e: unknown) => e);
    expect(refusal).toBeInstanceOf(CliError);
    expect((refusal as CliError).code).toBe("bad_request");
    expect((refusal as CliError).message).toContain("is not a file");
  };

  it("refuses a bundle that links to a device or is a FIFO, unread", async () => {
    if (process.platform === "win32") return;
    const dir = tmp();
    symlinkSync("/dev/zero", join(dir, "app.ghostlyapp"));
    await notFile(verifyApp(join(dir, "app.ghostlyapp")));
    execFileSync("mkfifo", [join(dir, "fifo.ghostlyapp")]);
    await notFile(verifyApp(join(dir, "fifo.ghostlyapp")));
  });

  it("refuses a bundle whose ghostly-revoke.json links to a device or is not a valid list: what it revokes is unknown", async () => {
    if (process.platform === "win32") return;
    const { vector } = chess();
    const dir = tmp();
    writeFileSync(join(dir, "app.ghostlyapp"), fromSegments(vector.bytes));
    symlinkSync("/dev/zero", join(dir, "ghostly-revoke.json"));
    await notFile(verifyApp(join(dir, "app.ghostlyapp")));
    rmSync(join(dir, "ghostly-revoke.json"));
    writeFileSync(join(dir, "ghostly-revoke.json"), "[{\"statement\":");
    await expect(verifyApp(join(dir, "app.ghostlyapp"))).rejects.toMatchObject({ code: "refused", details: { reason: "bad-revocation" } });
    rmSync(join(dir, "ghostly-revoke.json"));
    expect(await verifyApp(join(dir, "app.ghostlyapp"))).toMatchObject({ valid: true, digest: vector.read.digest });
  });

  it("refuses to publish over a ghostly-revoke.json that is not a valid list", async () => {
    const { manifest, files } = chess();
    const dir = appFolder(manifest, files);
    writeFileSync(join(dir, "ghostly-revoke.json"), "{}");
    await expect(publishApp(dir, vectorKey(tmp(), "publisher"))).rejects.toMatchObject({ code: "refused", details: { reason: "bad-revocation" } });
    expect(existsSync(join(dir, "app.ghostlyapp"))).toBe(false);
  });

  it("refuses to publish a folder whose ghostly-app.json or ghostly-revoke.json links to a device", async () => {
    if (process.platform === "win32") return;
    const { manifest, files } = chess();
    const key = vectorKey(tmp(), "publisher");
    const revoke = appFolder(manifest, files);
    symlinkSync("/dev/zero", join(revoke, "ghostly-revoke.json"));
    await notFile(publishApp(revoke, key));
    expect(existsSync(join(revoke, "app.ghostlyapp"))).toBe(false);
    const source = appFolder(manifest, files);
    rmSync(join(source, "ghostly-app.json"));
    symlinkSync("/dev/zero", join(source, "ghostly-app.json"));
    await notFile(publishApp(source, key));
  });
});

describe("app verify <url>", () => {
  afterEach(() => { vi.unstubAllGlobals(); });
  const { vector } = chess();
  const bundle = fromSegments(vector.bytes);
  const stream = (chunks: Uint8Array[]) => new ReadableStream<Uint8Array>({ start(c) { for (const chunk of chunks) c.enqueue(chunk); c.close(); } });

  it("reads a bundle over https, following a redirect held to the same rule", async () => {
    const seen: string[] = [];
    vi.stubGlobal("fetch", async (url: string) => {
      if (url.endsWith("/ghostly-revoke.json")) return new Response("no", { status: 404 });
      seen.push(url);
      if (url.includes("@")) return new Response(stream([bundle]), { status: 200 });
      return new Response(null, { status: 302, headers: { location: "https://cdn.jsdelivr.net/gh/ana/chess@0123456789abcdef0123456789abcdef01234567/app.ghostlyapp" } });
    });
    expect(await verifyApp("https://raw.githubusercontent.com/ana/chess/HEAD/app.ghostlyapp")).toMatchObject({ valid: true, digest: vector.read.digest });
    expect(seen).toHaveLength(2);
  });

  it("refuses a redirect to a URL a client does not read", async () => {
    vi.stubGlobal("fetch", async () => new Response(null, { status: 301, headers: { location: "http://example.com/app.ghostlyapp" } }));
    await expect(verifyApp("https://example.com/app.ghostlyapp")).rejects.toMatchObject({ code: "refused" });
    vi.stubGlobal("fetch", async () => new Response(null, { status: 302, headers: { location: "https://cdn.jsdelivr.net/gh/ana/chess@latest/app.ghostlyapp" } }));
    await expect(verifyApp("https://example.com/app.ghostlyapp")).rejects.toMatchObject({ code: "refused" });
  });

  it("follows a redirect only on the URL's own host and port or to a host a client reads from, never into this machine's network", async () => {
    for (const location of ["https://127.0.0.1:4701/admin", "https://169.254.169.254/latest/meta-data/", "https://example.com:8443/app.ghostlyapp", "https://other.example/app.ghostlyapp"]) {
      const seen: string[] = [];
      vi.stubGlobal("fetch", async (url: string) => {
        seen.push(url);
        return new Response(null, { status: 302, headers: { location } });
      });
      await expect(verifyApp("https://example.com/app.ghostlyapp")).rejects.toMatchObject({ code: "refused" });
      expect(seen).toEqual(["https://example.com/app.ghostlyapp"]);
    }
    const seen: string[] = [];
    vi.stubGlobal("fetch", async (url: string) => {
      if (url.endsWith("/ghostly-revoke.json")) return new Response("no", { status: 404 });
      seen.push(url);
      if (url.endsWith("/v2/app.ghostlyapp")) return new Response(stream([bundle]), { status: 200 });
      return new Response(null, { status: 302, headers: { location: "/v2/app.ghostlyapp" } });
    });
    expect(await verifyApp("https://example.com/app.ghostlyapp")).toMatchObject({ valid: true, digest: vector.read.digest });
    expect(seen).toEqual(["https://example.com/app.ghostlyapp", "https://example.com/v2/app.ghostlyapp"]);
  });

  it("stops past 16 MiB, by its length or while it reads", async () => {
    const limit = 16 * 1024 * 1024;
    vi.stubGlobal("fetch", async () => new Response(stream([bundle]), { status: 200, headers: { "content-length": String(limit + 1) } }));
    await expect(verifyApp("https://example.com/a.ghostlyapp")).rejects.toMatchObject({ code: "refused", details: { reason: "too-large" } });
    let pulled = 0;
    const endless = new ReadableStream<Uint8Array>({ pull(c) { pulled += 1; c.enqueue(new Uint8Array(1024 * 1024)); } });
    vi.stubGlobal("fetch", async () => new Response(endless, { status: 200 }));
    await expect(verifyApp("https://example.com/a.ghostlyapp")).rejects.toMatchObject({ code: "refused", details: { reason: "too-large" } });
    expect(pulled).toBeLessThan(20);
  });

  it("never repeats the query of the URL, where a private repository's token rides, in a refusal of the read", async () => {
    const url = "https://raw.githubusercontent.com/ana/chess/HEAD/app.ghostlyapp?token=GHSAT0AAAAAPRIVATEREPOTOKEN#x";
    const answers: (() => Response)[] = [
      () => new Response(null, { status: 404 }),
      () => new Response(null, { status: 503 }),
      () => { throw new TypeError("fetch failed"); },
      () => new Response(new Uint8Array([1, 2, 3]), { status: 200 }),
      () => new Response(stream([bundle]), { status: 200, headers: { "content-length": String(16 * 1024 * 1024 + 1) } }),
      () => new Response(null, { status: 302, headers: { location: "https://other.example/app.ghostlyapp" } }),
      () => new Response(null, { status: 302, headers: { location: "?token=GHSAT0AAAAAPRIVATEREPOTOKEN&again=1" } }),
      () => new Response(null, { status: 302, headers: { location: "http://raw.githubusercontent.com/x?token=GHSAT0AAAAAPRIVATEREPOTOKEN" } }),
      () => new Response(null, { status: 302, headers: { location: "https://ana:GHSAT0AAAAAPRIVATEREPOTOKEN@raw.githubusercontent.com/x" } }),
      () => { throw new DOMException("The operation timed out.", "TimeoutError"); },
      () => new Response(new ReadableStream<Uint8Array>({ pull(c) { c.error(new DOMException("The operation timed out.", "TimeoutError")); } }), { status: 200 }),
    ];
    for (const answer of answers) {
      vi.stubGlobal("fetch", async () => answer());
      const refusal = await verifyApp(url).then(() => null, (e: unknown) => e as { message: string; details?: unknown });
      expect(refusal?.message).toContain("https://raw.githubusercontent.com/ana/chess/HEAD/app.ghostlyapp?…");
      expect(JSON.stringify([refusal?.message, refusal?.details])).not.toMatch(/PRIVATEREPOTOKEN|#x/);
    }
    // A redirect's user and password are said as "…@".
    vi.stubGlobal("fetch", async () => new Response(null, { status: 302, headers: { location: "https://ana:GHSAT0AAAAAPRIVATEREPOTOKEN@raw.githubusercontent.com/x" } }));
    await expect(verifyApp(url)).rejects.toThrow("redirects to https://…@raw.githubusercontent.com/x, which a client does not read");
  });

  it("refuses a version its publisher revoked in the ghostly-revoke.json beside the URL; none there is no error", async () => {
    const dir = tmp();
    writeFileSync(join(dir, "app.ghostlyapp"), bundle);
    ok(await ghostly(["app", "revoke", dir, "--key", vectorKey(tmp(), "publisher"), "--up-to", "1", "--reason", "Leaked a test move list"]));
    const list = readFileSync(join(dir, "ghostly-revoke.json"));
    const seen: string[] = [];
    let revoked = true;
    vi.stubGlobal("fetch", async (url: string) => {
      seen.push(url);
      if (url.includes("/app.ghostlyapp")) return new Response(stream([bundle]), { status: 200 });
      return revoked ? new Response(stream([new Uint8Array(list)]), { status: 200 }) : new Response("no", { status: 404 });
    });
    const url = "https://raw.githubusercontent.com/ana/chess/HEAD/app.ghostlyapp?x=1";
    await expect(verifyApp(url)).rejects.toMatchObject({ code: "refused", details: { reason: "revoked", detail: "Leaked a test move list" } });
    expect(seen).toEqual([url, "https://raw.githubusercontent.com/ana/chess/HEAD/ghostly-revoke.json"]);
    // Its query is said as "?…": a private repository's token rides there.
    await expect(verifyApp(url)).rejects.toThrow("https://raw.githubusercontent.com/ana/chess/HEAD/app.ghostlyapp?… is a version its publisher revoked");
    revoked = false;
    expect(await verifyApp(url)).toMatchObject({ valid: true, digest: vector.read.digest });
  }, 60_000);

  it("does not pass a version whose ghostly-revoke.json beside the URL does not answer or is not a valid list", async () => {
    let answer = (): Response | Promise<Response> => new Response("busy", { status: 503 });
    vi.stubGlobal("fetch", async (url: string) => (url.includes("/app.ghostlyapp") ? new Response(stream([bundle]), { status: 200 }) : answer()));
    const url = "https://raw.githubusercontent.com/ana/chess/HEAD/app.ghostlyapp";
    await expect(verifyApp(url)).rejects.toMatchObject({ code: "unavailable", message: expect.stringContaining("whether its publisher revoked this version is unknown") });
    answer = () => { throw new TypeError("fetch failed"); };
    await expect(verifyApp(url)).rejects.toMatchObject({ code: "unavailable" });
    answer = () => new Response(stream([new TextEncoder().encode("[1]")]), { status: 200 });
    await expect(verifyApp(url)).rejects.toMatchObject({ code: "refused", details: { reason: "bad-revocation" } });
    answer = () => new Response("no", { status: 410 });
    expect(await verifyApp(url)).toMatchObject({ valid: true, digest: vector.read.digest });
  });

  it("reads the ghostly-revoke.json beside each of the manifest's sources too, as a client does, each once", async () => {
    const { manifest, files } = chess();
    const head = "https://raw.githubusercontent.com/ana/chess/HEAD/app.ghostlyapp";
    const dir = appFolder({ ...manifest, sources: [head, head.replace("app.ghostlyapp", "chess-2.ghostlyapp")] }, files);
    const key = vectorKey(tmp(), "publisher");
    ok(await ghostly(["app", "publish", dir, "--key", key]));
    ok(await ghostly(["app", "revoke", dir, "--key", key, "--up-to", "1", "--reason", "Leaked a test move list"]));
    const published = readFileSync(join(dir, "app.ghostlyapp"));
    const list = readFileSync(join(dir, "ghostly-revoke.json"));
    // The store's URL is pinned to a commit made before the revocation: only the sources' HEAD has the list.
    const pinned = "https://cdn.jsdelivr.net/gh/ana/chess@0123456789abcdef0123456789abcdef01234567/app.ghostlyapp";
    const seen: string[] = [];
    vi.stubGlobal("fetch", async (url: string) => {
      seen.push(url);
      if (url === pinned) return new Response(stream([new Uint8Array(published)]), { status: 200 });
      if (url === "https://raw.githubusercontent.com/ana/chess/HEAD/ghostly-revoke.json") return new Response(stream([new Uint8Array(list)]), { status: 200 });
      return new Response("no", { status: 404 });
    });
    await expect(verifyApp(pinned)).rejects.toMatchObject({
      code: "refused", details: { reason: "revoked", detail: "Leaked a test move list", file: "https://raw.githubusercontent.com/ana/chess/HEAD/ghostly-revoke.json" },
    });
    expect(seen).toEqual([pinned, pinned.replace("app.ghostlyapp", "ghostly-revoke.json"), "https://raw.githubusercontent.com/ana/chess/HEAD/ghostly-revoke.json"]);
  }, 60_000);

  it("reads beside the manifest's sources only on the hosts a client reads from, not a host or port the publisher names", async () => {
    const { manifest, files } = chess();
    const head = "https://raw.githubusercontent.com/ana/chess/HEAD/app.ghostlyapp";
    const dir = appFolder({ ...manifest, sources: ["https://10.0.0.5:8443/x/app.ghostlyapp", "https://localhost/app.ghostlyapp", "https://raw.githubusercontent.com:8443/ana/chess/HEAD/app.ghostlyapp", head] }, files);
    ok(await ghostly(["app", "publish", dir, "--key", vectorKey(tmp(), "publisher")]));
    const published = readFileSync(join(dir, "app.ghostlyapp"));
    const url = "https://example.com/chess/app.ghostlyapp";
    const seen: string[] = [];
    vi.stubGlobal("fetch", async (at: string) => {
      seen.push(at);
      return at === url ? new Response(stream([new Uint8Array(published)]), { status: 200 }) : new Response("no", { status: 404 });
    });
    expect(await verifyApp(url)).toMatchObject({ valid: true });
    expect(seen).toEqual([url, "https://example.com/chess/ghostly-revoke.json", "https://raw.githubusercontent.com/ana/chess/HEAD/ghostly-revoke.json"]);
  }, 60_000);

  it("reads the ghostly-revoke.json files beside the URL and the sources together, not one after another", async () => {
    const { manifest, files } = chess();
    const sources = ["ana/chess-a", "ana/chess-b"].map((repo) => `https://raw.githubusercontent.com/${repo}/HEAD/app.ghostlyapp`);
    const dir = appFolder({ ...manifest, sources }, files);
    ok(await ghostly(["app", "publish", dir, "--key", vectorKey(tmp(), "publisher")]));
    const published = readFileSync(join(dir, "app.ghostlyapp"));
    const url = "https://raw.githubusercontent.com/ana/chess/HEAD/app.ghostlyapp";
    // Each file answers once all three are asked for, or after 2 s: read one after another, only one is ever waiting.
    const waiting: (() => void)[] = [];
    let most = 0;
    vi.stubGlobal("fetch", async (at: string) => {
      if (at === url) return new Response(stream([new Uint8Array(published)]), { status: 200 });
      await new Promise<void>((answer) => {
        const go = () => { waiting.splice(waiting.indexOf(go) >>> 0, 1); answer(); };
        waiting.push(go);
        most = Math.max(most, waiting.length);
        if (waiting.length === 3) [...waiting].forEach((one) => one());
        else setTimeout(() => { if (waiting.includes(go)) go(); }, 2_000);
      });
      return new Response("no", { status: 404 });
    });
    expect(await verifyApp(url)).toMatchObject({ valid: true });
    expect(most).toBe(3);
  }, 60_000);

  it("gives a URL one 60 s in all, its redirects included, not 60 s a hop", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    try {
      // AbortSignal.timeout runs on Node's own clock: one on the fake clock in its place.
      vi.spyOn(AbortSignal, "timeout").mockImplementation((ms) => {
        const controller = new AbortController();
        setTimeout(() => controller.abort(new DOMException("The operation was aborted due to timeout", "TimeoutError")), ms);
        return controller.signal;
      });
      // Each hop redirects 50 s after it is asked, just inside a wait of its own.
      const hops: string[] = [];
      vi.stubGlobal("fetch", (at: string, init: RequestInit) => new Promise<Response>((answer, fail) => {
        hops.push(at);
        const timer = setTimeout(() => answer(new Response(null, { status: 302, headers: { location: `https://example.com/${hops.length}.ghostlyapp` } })), 50_000);
        init.signal?.addEventListener("abort", () => { clearTimeout(timer); fail(init.signal!.reason); });
      }));
      const start = Date.now();
      const read = verifyApp("https://example.com/0.ghostlyapp").then(() => undefined, (error: unknown) => ({ error, after: Date.now() - start }));
      await vi.advanceTimersByTimeAsync(400_000);
      const failed = await read;
      expect(failed).toMatchObject({ error: { code: "timeout" } });
      expect(failed!.after).toBe(60_000);
      expect(hops).toHaveLength(2);
    } finally {
      vi.useRealTimers();
      vi.restoreAllMocks();
    }
  });

  it("says not found for a 404", async () => {
    vi.stubGlobal("fetch", async () => new Response("no", { status: 404 }));
    await expect(verifyApp("https://example.com/a.ghostlyapp")).rejects.toMatchObject({ code: "not_found" });
  });
});

describe("store sign", () => {
  const vector = storeVectors.valid[0];

  it("makes the vector's ghostly-store.json and ghostly-store.sig from an index written by hand", async () => {
    const dir = tmp();
    const keys = tmp();
    const { key: _key, ...index } = JSON.parse(vector.index) as Record<string, unknown>;
    writeFileSync(join(dir, "index.json"), JSON.stringify(index, null, 2));
    const signed = ok(await ghostly(["store", "sign", join(dir, "index.json"), "--key", vectorKey(keys, "store")]));
    expect(readFileSync(join(dir, "ghostly-store.json"), "utf8")).toBe(vector.index);
    expect(readFileSync(join(dir, "ghostly-store.sig"), "utf8")).toBe(vector.sig);
    expect(signed).toMatchObject({ sequence: JSON.parse(vector.index).sequence, previous: null, keyCreated: false });
  }, 60_000);

  it("refuses a listing's link with a query or fragment, where a private repository's link carries its token, and writes no index", async () => {
    const dir = tmp();
    const { key: _key, ...index } = JSON.parse(vector.index) as { key?: string; apps: { ref: string; urls: string[] }[] };
    index.apps[0]!.urls = [...index.apps[0]!.urls, "https://raw.githubusercontent.com/ana/chess/HEAD/app.ghostlyapp?token=GHSAT0SECRET"];
    writeFileSync(join(dir, "index.json"), JSON.stringify(index));
    const refusal = error(await ghostly(["store", "sign", join(dir, "index.json"), "--key", vectorKey(tmp(), "store")]), "refused", 1) as { message: string; details?: { reason?: string; detail?: string } };
    expect(refusal.details).toMatchObject({ reason: "private-link", detail: "apps: urls" });
    expect(refusal.message).toContain(`?… for ${index.apps[0]!.ref}`);
    expect(refusal.message).not.toContain("GHSAT0SECRET");
    expect(existsSync(join(dir, "ghostly-store.json"))).toBe(false);
    expect(existsSync(join(dir, "ghostly-store.sig"))).toBe(false);
  }, 60_000);

  it("never makes or reads a --key inside the folder it signs into, which is published, a symlinked name for it too", async () => {
    const dir = tmp();
    const { key: _key, ...index } = JSON.parse(vector.index) as Record<string, unknown>;
    writeFileSync(join(dir, "index.json"), JSON.stringify(index));
    const out = tmp();
    const alias = join(tmp(), "alias");
    symlinkSync(out, alias);
    for (const [key, more] of [
      [join(dir, "store.key"), []],
      [join(dir, "keys", "store.pem"), []],
      [join(dir, ".store.key"), []],
      [join(out, "store.key"), ["--out", out]],
      [join(alias, "store.key"), ["--out", out]],
      [join(out, "store.key"), ["--out", alias]],
    ] as [string, string[]][]) {
      const refusal = error(await ghostly(["store", "sign", join(dir, "index.json"), "--key", key, ...more]), "refused", 1) as { message: string; details?: { reason?: string } };
      expect(refusal.details?.reason).toBe("private-key");
      expect(refusal.message).toContain("outside the store's folder");
      expect(existsSync(key)).toBe(false);
    }
    expect(existsSync(join(dir, "ghostly-store.json"))).toBe(false);
    expect(existsSync(join(out, "ghostly-store.json"))).toBe(false);
    // A key already there is refused too, and left as it is.
    const held = vectorKey(out, "store");
    expect((error(await ghostly(["store", "sign", join(dir, "index.json"), "--key", held, "--out", out]), "refused", 1) as { details?: { reason?: string } }).details?.reason).toBe("private-key");
    expect(existsSync(join(out, "ghostly-store.json"))).toBe(false);
    // Beside the index but outside --out: the index's folder is not published.
    ok(await ghostly(["store", "sign", join(dir, "index.json"), "--key", join(dir, "store.key"), "--out", join(tmp(), "site")]));
    expect(existsSync(join(dir, "store.key"))).toBe(true);
  }, 60_000);

  it("signs a listing with no URL on a host a client reads from, and says it cannot be installed", async () => {
    const dir = tmp();
    const index = JSON.parse(vector.index) as { apps: { ref: string; urls: string[] }[] };
    const [chessListing] = index.apps;
    writeFileSync(join(dir, "index.json"), JSON.stringify({ ...index, apps: [{ ...chessListing, urls: ["https://github.com/o/r/releases/download/v1/app.ghostlyapp"] }] }));
    const signed = await ghostly(["store", "sign", join(dir, "index.json"), "--key", vectorKey(tmp(), "store")]);
    expect(ok(signed)).toMatchObject({ apps: 1 });
    expect(signed.stderr).toContain(`${chessListing.ref} has no URL a client reads from`);
    // One readable URL among others is enough: no word.
    writeFileSync(join(dir, "index.json"), vector.index);
    expect((await ghostly(["store", "sign", join(dir, "index.json"), "--key", vectorKey(tmp(), "store"), "--out", tmp()])).stderr).not.toContain("a client reads from");
  }, 60_000);

  it("refuses a lower sequence, the same one with other content, another key and a publisher key", async () => {
    const dir = tmp();
    const keys = tmp();
    const key = vectorKey(keys, "store");
    const index = JSON.parse(vector.index) as Record<string, unknown> & { sequence: number; name: string };
    const write = (value: object) => writeFileSync(join(dir, "index.json"), JSON.stringify(value));
    write(index);
    ok(await ghostly(["store", "sign", join(dir, "index.json"), "--key", key]));
    // The same index again is the same bytes: fine.
    ok(await ghostly(["store", "sign", join(dir, "index.json"), "--key", key]));
    write({ ...index, sequence: index.sequence - 1 });
    expect((error(await ghostly(["store", "sign", join(dir, "index.json"), "--key", key]), "refused", 1) as { details?: { reason?: string } }).details?.reason).toBe("rollback");
    write({ ...index, name: `${index.name} 2` });
    expect((error(await ghostly(["store", "sign", join(dir, "index.json"), "--key", key]), "refused", 1) as { details?: { reason?: string } }).details?.reason).toBe("equivocation");
    write({ ...index, name: `${index.name} 2`, sequence: index.sequence + 1 });
    expect(ok(await ghostly(["store", "sign", join(dir, "index.json"), "--key", key]))).toMatchObject({ sequence: index.sequence + 1, previous: index.sequence });
    expect((error(await ghostly(["store", "sign", join(dir, "index.json"), "--key", vectorKey(keys, "other store")]), "refused", 1) as { details?: { reason?: string } }).details?.reason).toBe("store-key");
    const publisher = vectorKey(keys, "publisher", "Ghostly publisher key (WISP 1200).\n");
    expect(error(await ghostly(["store", "sign", join(dir, "index.json"), "--key", publisher]), "refused", 1).message).toContain("a publisher key never signs a store index");
  }, 60_000);

  it("refuses the held index edited in place to a lower sequence, signed where it is", async () => {
    const dir = tmp();
    const out = tmp();
    const key = vectorKey(tmp(), "store");
    const index = JSON.parse(vector.index) as Record<string, unknown> & { sequence: number };
    writeFileSync(join(dir, "index.json"), JSON.stringify(index));
    ok(await ghostly(["store", "sign", join(dir, "index.json"), "--key", key, "--out", out]));
    const heldSig = readFileSync(join(out, "ghostly-store.sig"), "utf8");
    const edited = readFileSync(join(out, "ghostly-store.json"), "utf8").replace(`"sequence":${index.sequence}`, `"sequence":${index.sequence - 1}`);
    writeFileSync(join(out, "ghostly-store.json"), edited);
    const refusal = error(await ghostly(["store", "sign", join(out, "ghostly-store.json"), "--key", key]), "refused", 1) as { message: string; details?: { reason?: string } };
    expect(refusal.message).toContain(`${join(out, "ghostly-store.json")} is there and is not a signed store index`);
    expect(readFileSync(join(out, "ghostly-store.json"), "utf8")).toBe(edited);
    expect(readFileSync(join(out, "ghostly-store.sig"), "utf8")).toBe(heldSig);
  }, 60_000);

  it("makes a store key for an index that names none, and refuses an index a client would refuse", async () => {
    const dir = tmp();
    const { key: _key, ...index } = JSON.parse(vector.index) as Record<string, unknown>;
    writeFileSync(join(dir, "index.json"), JSON.stringify(index));
    const key = join(tmp(), "store.pem");
    const made = ok(await ghostly(["store", "sign", join(dir, "index.json"), "--key", key]));
    expect(made.keyCreated).toBe(true);
    expect(readFileSync(key, "utf8")).toMatch(/^Ghostly store key/);
    writeFileSync(join(dir, "far.json"), JSON.stringify({ ...index, expires: Math.floor(Date.now() / 1000) + 91 * 86_400 }));
    expect((error(await ghostly(["store", "sign", join(dir, "far.json"), "--key", key, "--out", tmp()]), "refused", 1) as { details?: { reason?: string } }).details?.reason).toBe("expires-too-far");
    writeFileSync(join(dir, "unknown.json"), JSON.stringify({ ...index, extra: 1 }));
    expect((error(await ghostly(["store", "sign", join(dir, "unknown.json"), "--key", key, "--out", tmp()]), "refused", 1) as { details?: { reason?: string } }).details?.reason).toBe("unknown-key");
  }, 60_000);

  it("refuses an index past the 4 MiB a client reads, though the format takes 16 MiB", async () => {
    const dir = tmp();
    const out = tmp();
    const key = join(tmp(), "store.pem");
    const { key: _key, ...index } = JSON.parse(vector.index) as Record<string, unknown> & { apps: { ref: string; urls: string[] }[] };
    const [listing] = index.apps;
    const commit = "0123456789abcdef0123456789abcdef01234567";
    // 2500 listings with four long jsDelivr URLs each: about 5 MiB, every listing within the format's bounds.
    const urls = [0, 1, 2, 3].map((n) => `https://cdn.jsdelivr.net/gh/ghostly-vectors/chess@${commit}/${n}/${"x".repeat(400)}.ghostlyapp`);
    const apps = Array.from({ length: 2500 }, (_, i) => ({ ...listing, ref: `${listing.ref}-${i}`, urls }));
    writeFileSync(join(dir, "index.json"), JSON.stringify({ ...index, apps, removed: [], revoked: [] }));
    const refusal = error(await ghostly(["store", "sign", join(dir, "index.json"), "--key", key, "--out", out]), "refused", 1) as { message: string; details?: { reason?: string } };
    expect(refusal.details?.reason).toBe("too-large");
    expect(refusal.message).toContain("4 MiB");
    expect(existsSync(join(out, "ghostly-store.json"))).toBe(false);
    expect(existsSync(join(out, "ghostly-store.sig"))).toBe(false);
    expect(existsSync(key)).toBe(false);
  }, 60_000);

  it("refuses an index that writes a key twice, where a reader sees the first and JSON.parse keeps the last", async () => {
    const dir = tmp();
    const key = vectorKey(tmp(), "store");
    const text = JSON.stringify(JSON.parse(vector.index));
    const other = `"digest":"${"A".repeat(43)}",`;
    for (const [file, twice, name] of [
      ["name.json", `{"name":"Mine",${text.slice(1)}`, "name"],
      ["digest.json", text.replace(`"digest":`, `${other}"digest":`), "digest"],
    ] as const) {
      writeFileSync(join(dir, file), twice);
      const out = tmp();
      const refusal = error(await ghostly(["store", "sign", join(dir, file), "--key", key, "--out", out]), "refused", 1) as { details?: { reason?: string; detail?: string } };
      expect(refusal.details).toEqual({ reason: "not-json", detail: `"${name}" is written twice` });
      expect(existsSync(join(out, "ghostly-store.json"))).toBe(false);
    }
  }, 60_000);

  it("never makes a key or signs over an index there that another store key signed", async () => {
    const dir = tmp();
    const keys = tmp();
    const key = vectorKey(keys, "store");
    const { key: _key, ...index } = JSON.parse(vector.index) as Record<string, unknown> & { sequence: number };
    writeFileSync(join(dir, "index.json"), JSON.stringify(index));
    const first = ok(await ghostly(["store", "sign", join(dir, "index.json"), "--key", key]));
    const held = readFileSync(join(dir, "ghostly-store.json"), "utf8");
    const heldSig = readFileSync(join(dir, "ghostly-store.sig"), "utf8");
    writeFileSync(join(dir, "index.json"), JSON.stringify({ ...index, sequence: index.sequence + 1 }));
    // A mistyped --key path: no new key, the held index stays.
    const typo = join(keys, "stor.pem");
    expect(error(await ghostly(["store", "sign", join(dir, "index.json"), "--key", typo]), "not_found", 3).message).toContain(String(first.fingerprint));
    expect(existsSync(typo)).toBe(false);
    // Another store key that is there: refused, naming both.
    const other = vectorKey(keys, "other store");
    const refusal = error(await ghostly(["store", "sign", join(dir, "index.json"), "--key", other]), "refused", 1) as { message: string; details?: { reason?: string } };
    expect(refusal.details?.reason).toBe("store-key");
    expect(refusal.message).toContain(String(first.fingerprint));
    expect(readFileSync(join(dir, "ghostly-store.json"), "utf8")).toBe(held);
    expect(readFileSync(join(dir, "ghostly-store.sig"), "utf8")).toBe(heldSig);
    // Another store is another --out.
    expect(ok(await ghostly(["store", "sign", join(dir, "index.json"), "--key", other, "--out", tmp()]))).toMatchObject({ previous: null, keyCreated: false });
  }, 60_000);

  it("never signs over a ghostly-store.json or .sig there that does not read as a signed index, but for its own signature", async () => {
    const dir = tmp();
    const keys = tmp();
    const key = vectorKey(keys, "store");
    const index = JSON.parse(vector.index) as Record<string, unknown> & { name: string };
    const draft = join(dir, "index.json");
    writeFileSync(draft, JSON.stringify(index));
    ok(await ghostly(["store", "sign", draft, "--key", key]));
    const held = readFileSync(join(dir, "ghostly-store.json"), "utf8");
    const heldSig = readFileSync(join(dir, "ghostly-store.sig"), "utf8");
    // Equivocation over a held index whose signature is damaged, or gone: refused, naming the file, and both stay.
    writeFileSync(draft, JSON.stringify({ ...index, name: `${index.name} 2` }));
    writeFileSync(join(dir, "ghostly-store.sig"), heldSig.slice(0, -5));
    const damaged = error(await ghostly(["store", "sign", draft, "--key", key]), "refused", 1) as { message: string; details?: { reason?: string } };
    expect(damaged.message).toContain(`${join(dir, "ghostly-store.json")} is there and is not a signed store index`);
    expect(readFileSync(join(dir, "ghostly-store.json"), "utf8")).toBe(held);
    expect(readFileSync(join(dir, "ghostly-store.sig"), "utf8")).toBe(heldSig.slice(0, -5));
    rmSync(join(dir, "ghostly-store.sig"));
    expect((error(await ghostly(["store", "sign", draft, "--key", key]), "refused", 1) as { details?: { reason?: string } }).details?.reason).toBe("bad-signature-statement");
    expect(readFileSync(join(dir, "ghostly-store.json"), "utf8")).toBe(held);
    expect(existsSync(join(dir, "ghostly-store.sig"))).toBe(false);
    // A signature alone: refused too, and no key is made for it.
    const lone = tmp();
    writeFileSync(join(lone, "ghostly-store.sig"), heldSig);
    const fresh = join(keys, "new.pem");
    const { key: _key, ...keyless } = index;
    writeFileSync(join(lone, "index.json"), JSON.stringify(keyless));
    expect((error(await ghostly(["store", "sign", join(lone, "index.json"), "--key", fresh]), "refused", 1) as { details?: { reason?: string } }).details?.reason).toBe("missing-file");
    expect(existsSync(fresh)).toBe(false);
    expect(existsSync(join(lone, "ghostly-store.json"))).toBe(false);
    // The index there is the one this signs, without its signature (edited in place, or its .sig lost): refused too.
    writeFileSync(draft, JSON.stringify(index));
    expect((error(await ghostly(["store", "sign", draft, "--key", key]), "refused", 1) as { details?: { reason?: string } }).details?.reason).toBe("bad-signature-statement");
    // The signature there is the one this makes (a run stopped before its index was written): signed again.
    const next = { ...index, sequence: (index.sequence as number) + 1 };
    const elsewhere = tmp();
    writeFileSync(draft, JSON.stringify(next));
    ok(await ghostly(["store", "sign", draft, "--key", key, "--out", elsewhere]));
    const nextSig = readFileSync(join(elsewhere, "ghostly-store.sig"), "utf8");
    writeFileSync(join(dir, "ghostly-store.sig"), nextSig);
    expect(ok(await ghostly(["store", "sign", draft, "--key", key]))).toMatchObject({ sequence: next.sequence, previous: null });
    expect(readFileSync(join(dir, "ghostly-store.json"), "utf8")).toBe(readFileSync(join(elsewhere, "ghostly-store.json"), "utf8"));
    expect(readFileSync(join(dir, "ghostly-store.sig"), "utf8")).toBe(nextSig);
    // And before any index was written: the signature alone, with its key, is signed again.
    expect(ok(await ghostly(["store", "sign", join(lone, "index.json"), "--key", key]))).toMatchObject({ previous: null });
    expect(readFileSync(join(lone, "ghostly-store.sig"), "utf8")).toBe(heldSig);
  }, 60_000);
});
