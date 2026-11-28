// covers: headless.files
import { mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { open } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { fileStore } from "@ghostly/browser/shared/idb";
import type { EngineState } from "@ghostly/browser/shared/types";
import { callApi, type ApiContext } from "../src/api";
import { openPersistentIndexedDb } from "../src/runtime/storage";
import { transfersOf } from "./support/chatView";

/**
 * `file save` puts the saved bytes on the disk (`sync`) before they take the file's name, as `profile backup` does.
 * Before, the hidden file was closed and renamed over the one --force replaces with its bytes maybe still only in
 * memory: a crash or power loss just after left that file empty or cut short.
 */
type Sync = () => Promise<void>;
let dir: string, proto: { sync: Sync }, real: Sync;
beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), "ghostly-file-save-synced-"));
  await openPersistentIndexedDb(join(dir, "db"));
  await fileStore.put({
    id: "chat-one-in-r", linkId: "chat-one", blob: new Blob(["new report"]), createdAt: 1, direction: "in",
    metadata: { name: "report.txt", size: 10, mime: "text/plain", timestamp: 1 },
    transfer: { state: "done", transferred: 10, size: 10 },
  } as never);
  const probe = await open(join(dir, "probe"), "w");
  proto = Object.getPrototypeOf(probe);
  real = proto.sync;
  await probe.close();
});
afterEach(() => { vi.restoreAllMocks(); });

const node = { getState: () => ({ links: [], groups: [], settings: {}, transport: {}, transfers: {} }) as unknown as EngineState, get transfers() { return transfersOf(this); } };
const ctx = { runtime: { server: { node }, paths: { name: "default" } }, hub: { onEvent: () => () => {}, onState: () => () => {}, lastSeq: 0, replay: () => [] }, mode: "daemon", version: "test" } as unknown as ApiContext;

describe("file save --force syncs before it replaces", () => {
  it("syncs the new bytes while the file there is still the old one, then replaces it", async () => {
    const folder = mkdtempSync(join(dir, "ok-"));
    const target = join(folder, "report.txt");
    writeFileSync(target, "an older, longer report");
    const seen: { target: string; beside: string[] }[] = [];
    vi.spyOn(proto, "sync").mockImplementation(function (this: unknown) {
      seen.push({ target: readFileSync(target, "utf8"), beside: readdirSync(folder).filter((name) => name.endsWith(".partial")) });
      return real.call(this);
    });
    expect(await callApi(ctx, "file.save", { file: "chat-one-in-r", path: target, force: true })).toMatchObject({ path: target, size: 10 });
    expect(seen).toEqual([{ target: "an older, longer report", beside: [expect.stringMatching(/^\.ghostly-save-/)] }]);
    expect(readFileSync(target, "utf8")).toBe("new report");
    expect(readdirSync(folder)).toEqual(["report.txt"]);
  });

  it("a sync that fails leaves the file it was to replace as it was, and nothing beside it", async () => {
    const folder = mkdtempSync(join(dir, "fail-"));
    const target = join(folder, "keep.txt");
    writeFileSync(target, "my own notes");
    const sync = vi.spyOn(proto, "sync").mockRejectedValue(Object.assign(new Error("EIO: i/o error, fsync"), { code: "EIO" }));
    await expect(callApi(ctx, "file.save", { file: "chat-one-in-r", path: target, force: true })).rejects.toBeTruthy();
    expect(sync).toHaveBeenCalledTimes(1);
    expect(readFileSync(target, "utf8")).toBe("my own notes");
    expect(readdirSync(folder)).toEqual(["keep.txt"]);
  });
});
