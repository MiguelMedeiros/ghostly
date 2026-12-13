import { existsSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { seal } from "@ghostly/browser/backup/envelope";
import { restoreProfile } from "../src/backup";
import { profilePaths } from "../src/profiles";
// covers: headless.backup

/*
 * A version 1 backup (one sealed JSON document) names its files as whoever made it chose. One that names a file twice,
 * a file inside a file or a name with a NUL in it is refused as damaged, as a version 2 one is, not with the error of a
 * write into the restore's own folder.
 */

/** PBKDF2 at the real 600,000 rounds is slow on a loaded machine: run fewer. */
beforeEach(() => {
  const derive = crypto.subtle.deriveKey.bind(crypto.subtle), deriveBits = crypto.subtle.deriveBits.bind(crypto.subtle);
  vi.spyOn(crypto.subtle, "deriveKey").mockImplementation(((algorithm: Pbkdf2Params, ...rest: [CryptoKey, AesKeyGenParams, boolean, KeyUsage[]]) => derive({ ...algorithm, iterations: 1_000 }, ...rest)) as typeof crypto.subtle.deriveKey);
  vi.spyOn(crypto.subtle, "deriveBits").mockImplementation(((algorithm: Pbkdf2Params, ...rest: [CryptoKey, number]) => deriveBits({ ...algorithm, iterations: 1_000 }, ...rest)) as typeof crypto.subtle.deriveBits);
});
afterEach(() => { vi.restoreAllMocks(); });

const PASS = "correct horse battery";

/** A version 1 backup holding `files`, each with `data` as its bytes. */
async function backup(dir: string, files: string[]): Promise<string> {
  const payload = { format: "ghostly-cli-profile/1", createdAt: 1, store: Buffer.from("STORE").toString("base64"), files: files.map((path) => ({ path, data: Buffer.from(path).toString("base64") })) };
  const file = join(dir, "old.ghostly-backup");
  writeFileSync(file, await seal(JSON.stringify(payload), PASS));
  return file;
}

it.each([
  ["the same file twice", ["a", "a"]],
  ["a file inside a file", ["a", "a/b"]],
  ["a file inside a file's folder", ["a", "a/b/c"]],
  ["a file where a folder is", ["a/b", "a"]],
  ["a file name with a NUL in it", ["a\u0000b"]],
])("refuses a version 1 backup with %s as damaged, and leaves no profile", async (_, files) => {
  const dir = mkdtempSync(join(tmpdir(), "restore-damaged-v1-"));
  const made = await backup(dir, files);
  await expect(restoreProfile(dir, "back", made, PASS)).rejects.toMatchObject({ code: "refused", message: "This backup is damaged: it was changed or cut short" });
  expect(existsSync(profilePaths(dir, "back").dir)).toBe(false);
  expect(readdirSync(join(dir, "profiles")).filter((entry) => entry.startsWith(".restoring-"))).toEqual([]);
});

it.each([
  ["a null file entry", null],
  ["a file whose data is a number", { path: "a", data: 7 }],
  ["a file whose data is an array", { path: "a", data: [104, 105] }],
  ["a file whose data is missing", { path: "a" }],
])("refuses a version 1 backup with %s as damaged, and leaves no profile", async (_, entry) => {
  const dir = mkdtempSync(join(tmpdir(), "restore-damaged-v1-"));
  const payload = { format: "ghostly-cli-profile/1", createdAt: 1, store: Buffer.from("STORE").toString("base64"), files: [entry] };
  const made = join(dir, "old.ghostly-backup");
  writeFileSync(made, await seal(JSON.stringify(payload), PASS));
  await expect(restoreProfile(dir, "back", made, PASS)).rejects.toMatchObject({ code: "refused", message: "This backup is damaged: it was changed or cut short" });
  expect(existsSync(profilePaths(dir, "back").dir)).toBe(false);
  expect(readdirSync(join(dir, "profiles")).filter((entry) => entry.startsWith(".restoring-"))).toEqual([]);
});

it.each([
  ["a file name of 300 bytes", "x".repeat(300)],
  // Every name under 255 bytes, the whole path over the system's limit (1,024 bytes on macOS, 4,096 on Linux).
  ["a path of 24 folders of 200 bytes", [...Array.from({ length: 24 }, (_, at) => String.fromCharCode(97 + at).repeat(200)), "f"].join("/")],
])("answers a version 1 backup with %s without the restore's hidden folder, and leaves no profile", async (_, path) => {
  const dir = mkdtempSync(join(tmpdir(), "restore-damaged-v1-"));
  const made = await backup(dir, [path]);
  await expect(restoreProfile(dir, "back", made, PASS)).rejects.toMatchObject({ code: "bad_request", message: "A file name or folder path in this backup is too long for this file system" });
  expect(existsSync(profilePaths(dir, "back").dir)).toBe(false);
  expect(readdirSync(join(dir, "profiles")).filter((entry) => entry.startsWith(".restoring-"))).toEqual([]);
});

it("restores a version 1 backup's files in folders beside each other", async () => {
  const dir = mkdtempSync(join(tmpdir(), "restore-damaged-v1-"));
  const made = await backup(dir, ["a/b", "a/c", "d"]);
  const paths = await restoreProfile(dir, "back", made, PASS);
  expect(readdirSync(join(paths.files, "a")).sort()).toEqual(["b", "c"]);
  expect(readFileSync(join(paths.files, "a", "c"), "utf8")).toBe("a/c");
});
