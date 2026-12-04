import { mkdtempSync, readFileSync, readdirSync } from "node:fs";
import { open } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { fileStore } from "@ghostly/browser/shared/idb";
import type { EngineState } from "@ghostly/browser/shared/types";
import { callApi, type ApiContext } from "../src/api";
import { openPersistentIndexedDb } from "../src/runtime/storage";
import { transfersOf } from "./support/chatView";
// covers: headless.files

/**
 * `file save` writes each chunk whole. One `FileHandle.write` may take only part of what it is given (a disk filling)
 * and says so only in `bytesWritten`. Before, the save counted the whole chunk: the file was left cut short while the
 * answer said its whole size.
 */
type Write = (...args: unknown[]) => Promise<{ bytesWritten: number }>;
let dir: string, proto: { write: Write }, real: Write;
const report = "r".repeat(3000);
beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), "ghostly-file-save-short-"));
  await openPersistentIndexedDb(join(dir, "db"));
  await fileStore.put({
    id: "chat-one-in-r", linkId: "chat-one", blob: new Blob([report]), createdAt: 1, direction: "in",
    metadata: { name: "report.txt", size: report.length, mime: "text/plain", timestamp: 1 },
    transfer: { state: "done", transferred: report.length, size: report.length },
  } as never);
  const probe = await open(join(dir, "probe"), "w");
  proto = Object.getPrototypeOf(probe);
  real = proto.write;
  await probe.close();
});
afterEach(() => { vi.restoreAllMocks(); });

/** Each write takes at most `room` bytes of what it is given. */
function writesAtMost(room: number) {
  vi.spyOn(proto, "write").mockImplementation(function (this: unknown, ...args: unknown[]) {
    const buffer = args[0] as Uint8Array, offset = (args[1] as number | undefined) ?? 0;
    const length = (args[2] as number | undefined) ?? buffer.length - offset;
    return real.call(this, buffer, offset, Math.min(length, room), args[3] ?? null);
  });
}

const node = { getState: () => ({ links: [], groups: [], settings: {}, transport: {}, transfers: {} }) as unknown as EngineState, get transfers() { return transfersOf(this); } };
const ctx = { runtime: { server: { node }, paths: { name: "default" } }, hub: { onEvent: () => () => {}, onState: () => () => {}, lastSeq: 0, replay: () => [] }, mode: "daemon", version: "test" } as unknown as ApiContext;

describe("file save on a disk that takes part of a write", () => {
  it("writes the rest, and the file saved is whole", async () => {
    const folder = mkdtempSync(join(dir, "part-"));
    writesAtMost(1000);
    expect(await callApi(ctx, "file.save", { file: "chat-one-in-r", dir: folder })).toMatchObject({ size: 3000 });
    expect(readFileSync(join(folder, "report.txt"), "utf8")).toBe(report);
    expect(readdirSync(folder)).toEqual(["report.txt"]);
  });

  it("fails as a full disk naming the file when a write takes nothing, and leaves no file", async () => {
    const folder = mkdtempSync(join(dir, "full-"));
    writesAtMost(0);
    await expect(callApi(ctx, "file.save", { file: "chat-one-in-r", dir: folder })).rejects.toMatchObject({
      code: "unavailable",
      message: expect.stringContaining(join(folder, "report.txt")),
    });
    expect(readdirSync(folder)).toEqual([]);
  });
});
