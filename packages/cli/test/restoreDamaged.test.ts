import { existsSync, mkdtempSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { BackupWriter, memorySink } from "@ghostly/browser/backup/stream";
import { restoreProfile } from "../src/backup";
import { profilePaths } from "../src/profiles";
// covers: headless.backup

/*
 * Whoever made a backup chose every record in it. One that names a file twice, a file inside a file, a name no disk
 * takes or a second store is refused as damaged, as every other broken record is, not with the error of a write
 * into the restore's own folder.
 */

/** PBKDF2 at the real 600,000 rounds is slow on a loaded machine: run fewer (the restore derives its key as bits). */
beforeEach(() => {
  const derive = crypto.subtle.deriveKey.bind(crypto.subtle), deriveBits = crypto.subtle.deriveBits.bind(crypto.subtle);
  vi.spyOn(crypto.subtle, "deriveKey").mockImplementation(((algorithm: Pbkdf2Params, ...rest: [CryptoKey, AesKeyGenParams, boolean, KeyUsage[]]) => derive({ ...algorithm, iterations: 1_000 }, ...rest)) as typeof crypto.subtle.deriveKey);
  vi.spyOn(crypto.subtle, "deriveBits").mockImplementation(((algorithm: Pbkdf2Params, ...rest: [CryptoKey, number]) => deriveBits({ ...algorithm, iterations: 1_000 }, ...rest)) as typeof crypto.subtle.deriveBits);
});
afterEach(() => { vi.restoreAllMocks(); });

const PASS = "correct horse battery";

/** A backup as `profile backup` writes it, with empty file records `extra` after its store. */
async function backup(dir: string, extra: object[]): Promise<string> {
  const sink = memorySink();
  const writer = await BackupWriter.start(sink, PASS);
  const put = (record: object) => writer.json(JSON.stringify(record));
  await put({ t: "profile", format: "ghostly-cli-profile/2", createdAt: Date.now(), files: extra.length, bytes: 0 });
  await put({ t: "file", kind: "store", size: 5 });
  await writer.bytes(new TextEncoder().encode("STORE"));
  for (const record of extra) await put(record);
  await put({ t: "end", files: extra.length, bytes: 0 });
  await writer.finish();
  const file = join(dir, "made.ghostly-backup");
  writeFileSync(file, sink.bytes());
  return file;
}

const file = (path: string) => ({ t: "file", kind: "file", path, size: 0 });

it.each([
  ["the same file twice", [file("a"), file("a")]],
  ["a file inside a file", [file("a"), file("a/b")]],
  ["a file inside a file's folder", [file("a"), file("a/b/c")]],
  ["a file where a folder is", [file("a/b"), file("a")]],
  ["a file name with a NUL in it", [file("a\u0000b")]],
  ["a second store", [{ t: "file", kind: "store", size: 0 }]],
])("refuses a backup with %s as damaged, and leaves no profile", async (_, extra) => {
  const dir = mkdtempSync(join(tmpdir(), "restore-damaged-"));
  const made = await backup(dir, extra);
  await expect(restoreProfile(dir, "back", made, PASS)).rejects.toMatchObject({ code: "refused", message: "This backup is damaged: it was changed or cut short" });
  expect(existsSync(profilePaths(dir, "back").dir)).toBe(false);
  expect(readdirSync(join(dir, "profiles")).filter((entry) => entry.startsWith(".restoring-"))).toEqual([]);
});

it("restores files in folders beside each other", async () => {
  const dir = mkdtempSync(join(tmpdir(), "restore-damaged-"));
  const made = await backup(dir, [file("a/b"), file("a/c"), file("d")]);
  const paths = await restoreProfile(dir, "back", made, PASS);
  expect(readdirSync(join(paths.files, "a")).sort()).toEqual(["b", "c"]);
});
