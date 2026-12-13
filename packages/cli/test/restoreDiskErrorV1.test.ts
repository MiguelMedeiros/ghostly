import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
// covers: headless.backup

/* A disk that fails as a version 1 backup's file is made (full, not allowed) keeps its own answer: not blamed on the backup. */
const fail = vi.hoisted(() => ({ code: "" }));
vi.mock("node:fs/promises", async (importOriginal) => {
  const real = await importOriginal<typeof import("node:fs/promises")>();
  const writeFile = (async (path: string, ...rest: unknown[]) => {
    if (fail.code && String(path).endsWith(join("files", "a"))) throw Object.assign(new Error(`${fail.code}: open '${path}'`), { code: fail.code, syscall: "open", path });
    return (real.writeFile as (...a: unknown[]) => unknown)(path, ...rest);
  }) as typeof real.writeFile;
  return { ...real, default: { ...real, writeFile }, writeFile };
});
const { seal } = await import("@ghostly/browser/backup/envelope");
const { restoreProfile } = await import("../src/backup");
const { asCliError } = await import("../src/errors");

/** PBKDF2 at the real 600,000 rounds is slow on a loaded machine: run fewer. */
beforeEach(() => {
  const derive = crypto.subtle.deriveKey.bind(crypto.subtle), deriveBits = crypto.subtle.deriveBits.bind(crypto.subtle);
  vi.spyOn(crypto.subtle, "deriveKey").mockImplementation(((algorithm: Pbkdf2Params, ...rest: [CryptoKey, AesKeyGenParams, boolean, KeyUsage[]]) => derive({ ...algorithm, iterations: 1_000 }, ...rest)) as typeof crypto.subtle.deriveKey);
  vi.spyOn(crypto.subtle, "deriveBits").mockImplementation(((algorithm: Pbkdf2Params, ...rest: [CryptoKey, number]) => deriveBits({ ...algorithm, iterations: 1_000 }, ...rest)) as typeof crypto.subtle.deriveBits);
});
afterEach(() => { vi.restoreAllMocks(); fail.code = ""; });

const PASS = "correct horse battery";

it.each([["ENOSPC", "unavailable"], ["EACCES", "refused"], ["EIO", "engine"]])("a disk answering %s as a version 1 backup is restored keeps that answer (%s), not \"damaged\"", async (code, answer) => {
  const dir = mkdtempSync(join(tmpdir(), "restore-disk-v1-"));
  const payload = { format: "ghostly-cli-profile/1", createdAt: 1, store: Buffer.from("STORE").toString("base64"), files: [{ path: "a", data: "" }] };
  writeFileSync(join(dir, "old.ghostly-backup"), await seal(JSON.stringify(payload), PASS));
  fail.code = code;
  const error = await restoreProfile(dir, "back", join(dir, "old.ghostly-backup"), PASS).catch((thrown: unknown) => thrown);
  expect(asCliError(error).code).toBe(answer);
  expect(asCliError(error).message).not.toContain("damaged");
});
