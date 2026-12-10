// covers: headless.backup
import { existsSync, mkdtempSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { BackupWriter, memorySink } from "@ghostly/browser/backup/stream";
import { restoreProfile } from "../src/backup";
import { asCliError } from "../src/errors";
import { profilePaths } from "../src/profiles";

/*
 * A version 2 backup names its files as whoever made it chose. One whose file name is longer than the disk takes, or
 * whose path is longer than the system allows while every name in it is short, is answered `bad_request` without the
 * restore's hidden `.restoring-` folder in the message, and leaves no profile and no hidden folder behind.
 */

/** PBKDF2 at the real 600,000 rounds is slow on a loaded machine: run fewer (the restore derives its key as bits). */
beforeEach(() => {
  const derive = crypto.subtle.deriveKey.bind(crypto.subtle), deriveBits = crypto.subtle.deriveBits.bind(crypto.subtle);
  vi.spyOn(crypto.subtle, "deriveKey").mockImplementation(((algorithm: Pbkdf2Params, ...rest: [CryptoKey, AesKeyGenParams, boolean, KeyUsage[]]) => derive({ ...algorithm, iterations: 1_000 }, ...rest)) as typeof crypto.subtle.deriveKey);
  vi.spyOn(crypto.subtle, "deriveBits").mockImplementation(((algorithm: Pbkdf2Params, ...rest: [CryptoKey, number]) => deriveBits({ ...algorithm, iterations: 1_000 }, ...rest)) as typeof crypto.subtle.deriveBits);
});
afterEach(() => { vi.restoreAllMocks(); });

const PASS = "correct horse battery";

/** A backup as `profile backup` writes it, with one empty file at `path` after its store. */
async function backup(dir: string, path: string): Promise<string> {
  const sink = memorySink();
  const writer = await BackupWriter.start(sink, PASS);
  const put = (record: object) => writer.json(JSON.stringify(record));
  await put({ t: "profile", format: "ghostly-cli-profile/2", createdAt: Date.now(), files: 1, bytes: 0 });
  await put({ t: "file", kind: "store", size: 5 });
  await writer.bytes(new TextEncoder().encode("STORE"));
  await put({ t: "file", kind: "file", path, size: 0 });
  await put({ t: "end", files: 1, bytes: 0 });
  await writer.finish();
  const file = join(dir, "made.ghostly-backup");
  writeFileSync(file, sink.bytes());
  return file;
}

it.each([
  ["a file name of 300 bytes", "x".repeat(300)],
  // Every name under 255 bytes, the whole path over the system's limit (1,024 bytes on macOS, 4,096 on Linux).
  ["a path of 24 folders of 200 bytes", [...Array.from({ length: 24 }, (_, at) => String.fromCharCode(97 + at).repeat(200)), "f"].join("/")],
])("answers a version 2 backup with %s without the restore's hidden folder, and leaves no profile", async (_, path) => {
  const dir = mkdtempSync(join(tmpdir(), "restore-too-long-"));
  const made = await backup(dir, path);
  const error = asCliError(await restoreProfile(dir, "back", made, PASS).then(() => null, (thrown: unknown) => thrown));
  expect(error.code).toBe("bad_request");
  expect(error.message).toBe("A file name or folder path in this backup is too long for this file system");
  expect(error.message).not.toContain(".restoring-");
  expect(existsSync(profilePaths(dir, "back").dir)).toBe(false);
  expect(readdirSync(join(dir, "profiles")).filter((entry) => entry.startsWith(".restoring-"))).toEqual([]);
});
