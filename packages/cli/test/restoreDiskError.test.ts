import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
// covers: headless.backup

/* A disk that fails as a backup's file is made (full, not allowed) keeps its own answer: not blamed on the backup. */
const fail = vi.hoisted(() => ({ code: "" }));
vi.mock("node:fs/promises", async (importOriginal) => {
  const real = await importOriginal<typeof import("node:fs/promises")>();
  const open = (async (path: string, ...rest: unknown[]) => {
    if (fail.code && String(path).endsWith(join("files", "a"))) throw Object.assign(new Error(`${fail.code}: open '${path}'`), { code: fail.code, syscall: "open", path });
    return (real.open as (...a: unknown[]) => unknown)(path, ...rest);
  }) as typeof real.open;
  return { ...real, default: { ...real, open }, open };
});
const { BackupWriter, memorySink } = await import("@ghostly/browser/backup/stream");
const { restoreProfile } = await import("../src/backup");
const { asCliError } = await import("../src/errors");

/** PBKDF2 at the real 600,000 rounds is slow on a loaded machine: run fewer (the restore derives its key as bits). */
beforeEach(() => {
  const derive = crypto.subtle.deriveKey.bind(crypto.subtle), deriveBits = crypto.subtle.deriveBits.bind(crypto.subtle);
  vi.spyOn(crypto.subtle, "deriveKey").mockImplementation(((algorithm: Pbkdf2Params, ...rest: [CryptoKey, AesKeyGenParams, boolean, KeyUsage[]]) => derive({ ...algorithm, iterations: 1_000 }, ...rest)) as typeof crypto.subtle.deriveKey);
  vi.spyOn(crypto.subtle, "deriveBits").mockImplementation(((algorithm: Pbkdf2Params, ...rest: [CryptoKey, number]) => deriveBits({ ...algorithm, iterations: 1_000 }, ...rest)) as typeof crypto.subtle.deriveBits);
});
afterEach(() => { vi.restoreAllMocks(); fail.code = ""; });

it.each([["ENOSPC", "unavailable"], ["EACCES", "refused"], ["EIO", "engine"]])("a disk answering %s keeps that answer (%s), not \"damaged\"", async (code, answer) => {
  const dir = mkdtempSync(join(tmpdir(), "restore-disk-"));
  const sink = memorySink();
  const writer = await BackupWriter.start(sink, "correct horse battery");
  const put = (record: object) => writer.json(JSON.stringify(record));
  await put({ t: "profile", format: "ghostly-cli-profile/2", createdAt: Date.now(), files: 1, bytes: 0 });
  await put({ t: "file", kind: "store", size: 5 });
  await writer.bytes(new TextEncoder().encode("STORE"));
  await put({ t: "file", kind: "file", path: "a", size: 0 });
  await put({ t: "end", files: 1, bytes: 0 });
  await writer.finish();
  writeFileSync(join(dir, "made.ghostly-backup"), sink.bytes());
  fail.code = code;
  const error = await restoreProfile(dir, "back", join(dir, "made.ghostly-backup"), "correct horse battery").catch((thrown: unknown) => thrown);
  expect(asCliError(error).code).toBe(answer);
  expect(asCliError(error).message).not.toContain("damaged");
});
