import { mkdtempSync, readdirSync, truncateSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { registerFileBytes } from "@ghostly/browser/shared/fileBytes";
import { fileStore } from "@ghostly/browser/shared/idb";
import type { EngineState, GroupView } from "@ghostly/browser/shared/types";
import { callApi, type ApiContext } from "../src/api";
import { NodeFileBytes } from "../src/runtime/fileBytes";
import { openPersistentIndexedDb } from "../src/runtime/storage";
import { chatViewOf, groupViewOf } from "./support/chatView";
// covers: headless.files

/**
 * A group `file send` the group would refuse anyway (its files of the minute are taken, or this device is not in it) is
 * refused before a byte is copied: a bot retrying until it is let through writes nothing to the files folder.
 */
const group = { id: "g1", name: "Team", status: "active", members: [] } as unknown as GroupView;

let dir: string;
beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), "ghostly-file-group-paced-"));
  await openPersistentIndexedDb(join(dir, "db"));
  registerFileBytes("native", async () => new NodeFileBytes(join(dir, "files")), true);
});

function ctxWith(check: { error: string | null; refused?: boolean }) {
  const node = {
    chatView: chatViewOf, groupView: groupViewOf,
    getState: () => ({ links: [], groups: [group], settings: {}, transport: {}, transfers: {} }) as unknown as EngineState,
    groupFileCheck: vi.fn(async () => check),
    sendGroupFile: vi.fn(async () => check),
    setGroupTyping: vi.fn(async () => {}),
  };
  const ctx = { runtime: { server: { node }, paths: { name: "default" } }, hub: { onEvent: () => () => {}, onState: () => () => {}, lastSeq: 0, replay: () => [] }, mode: "daemon", version: "test" } as unknown as ApiContext;
  return { node, ctx };
}

describe("file send to a group that would refuse it", () => {
  const path = () => {
    const file = join(dir, "burst.bin");
    writeFileSync(file, new Uint8Array(256 * 1024));
    return file;
  };

  it("is refused at the pace before the file is copied in", async () => {
    const stage = vi.spyOn(NodeFileBytes.prototype, "stage");
    const { node, ctx } = ctxWith({ error: "You sent many files to this group just now. Wait a minute." });
    await expect(callApi(ctx, "file.send", { chat: "group:g1", path: path() })).rejects.toMatchObject({ code: "unavailable", message: "You sent many files to this group just now. Wait a minute." });
    expect(node.groupFileCheck).toHaveBeenCalledWith({ groupId: "g1" });
    expect(node.sendGroupFile).not.toHaveBeenCalled();
    expect(stage).not.toHaveBeenCalled();
    expect(await fileStore.listForLink("group:g1")).toEqual([]);
    expect(readdirSync(dir)).not.toContain("files");
    stage.mockRestore();
  });

  it("is refused out of the group before the file is copied in", async () => {
    const stage = vi.spyOn(NodeFileBytes.prototype, "stage");
    const { node, ctx } = ctxWith({ error: "You were removed from this group", refused: true });
    await expect(callApi(ctx, "file.send", { chat: "group:g1", path: path() })).rejects.toMatchObject({ code: "refused", message: "You were removed from this group" });
    expect(node.sendGroupFile).not.toHaveBeenCalled();
    expect(stage).not.toHaveBeenCalled();
    stage.mockRestore();
  });

  it("a file over a group's cap is refused with its name, its size and the way out (a 1:1 chat takes it)", async () => {
    const big = join(dir, "sparse101.bin");
    writeFileSync(big, "");
    truncateSync(big, 105_000_000);
    const { node, ctx } = ctxWith({ error: null });
    await expect(callApi(ctx, "file.send", { chat: "group:g1", path: big })).rejects.toMatchObject({
      code: "refused", message: "Too large for a group: sparse101.bin is 105 MB, a group takes up to 100 MiB (send it in a 1:1 chat)",
      details: { reason: "too_large", size: 105_000_000, max: 104_857_600 },
    });
    expect(node.groupFileCheck).not.toHaveBeenCalled();
  });
});

describe("file send --wait sent to a group", () => {
  // It was `bad_request` "wait must be one of none" (exit 1), where `--wait delivered` is a usage error (exit 2).
  it("is a usage error that says why and what to do", async () => {
    const stage = vi.spyOn(NodeFileBytes.prototype, "stage");
    const { node, ctx } = ctxWith({ error: null });
    const file = join(dir, "mid.bin");
    writeFileSync(file, new Uint8Array(1024));
    await expect(callApi(ctx, "file.send", { chat: "Team", path: file, wait: "sent" })).rejects.toMatchObject({
      code: "usage",
      message: "--wait sent is for a 1:1 chat: in a group each member's app fetches the file itself, so there is nothing to wait for (leave out --wait)",
    });
    expect(node.groupFileCheck).not.toHaveBeenCalled();
    expect(stage).not.toHaveBeenCalled();
    stage.mockRestore();
  });
});
