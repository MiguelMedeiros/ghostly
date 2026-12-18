// covers: backup.light
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { registerFileBytes } from "@ghostly/browser/shared/fileBytes";
import { fileStore } from "@ghostly/browser/shared/idb";
import { markLeftOutFiles } from "@ghostly/browser/shared/restoredRows";
import type { EngineState, FileTransferView, LinkView, MessageFile } from "@ghostly/browser/shared/types";
import { callApi, type ApiContext } from "../src/api";
import { NodeFileBytes } from "../src/runtime/fileBytes";
import { openPersistentIndexedDb } from "../src/runtime/storage";
import { chatViewOf, transfersOf } from "./support/chatView";

/**
 * A profile restored from a light backup (`profile backup --light`, then `profile restore`): the files it left out are
 * not in this backup for every file command, as `file save` says. `file list` read them as done, `file request` and
 * `file accept` as all here, `file resend` as arrived whole, and `file wait` answered done at once.
 */
const link = { id: "chat-lite", label: "Alice", peerPubKeyZ32: "palice", createdAt: 1, lastMessageAt: 0, profile: "paired-chat/1", dataLink: "open",
  capabilities: { files: true, largeFiles: true }, pairing: { status: "ready" } } as unknown as LinkView;

const MIB = 1024 * 1024;
const PHOTO = "chat-lite-in-photo", VOICE = "chat-lite-in-voice", SENT = "chat-lite-out-doc", SMALL = "chat-lite-in-small", COMING = "chat-lite-in-coming";
const SENDING = "chat-lite-out-going", WAITING = "chat-lite-out-waiting";
const files: Record<string, { size: number; direction: "in" | "out"; voice?: boolean; transfer: { state: "done" | "transferring"; transferred: number; size: number } }> = {
  [PHOTO]: { size: 2 * MIB, direction: "in", transfer: { state: "done", transferred: 2 * MIB, size: 2 * MIB } },
  [VOICE]: { size: 5 * MIB, direction: "in", voice: true, transfer: { state: "done", transferred: 5 * MIB, size: 5 * MIB } },
  [SENT]: { size: 2 * MIB, direction: "out", transfer: { state: "done", transferred: 2 * MIB, size: 2 * MIB } },
  [SMALL]: { size: 500_000, direction: "in", transfer: { state: "done", transferred: 500_000, size: 500_000 } },
  // Still coming when the backup was made: the engine has it under way again, and it comes whole.
  [COMING]: { size: 3 * MIB, direction: "in", transfer: { state: "transferring", transferred: MIB, size: 3 * MIB } },
  // Sent, and the contact was still fetching it: its bytes were only here, so it stays left out.
  [SENDING]: { size: 3 * MIB, direction: "out", transfer: { state: "transferring", transferred: MIB, size: 3 * MIB } },
  // Sent while the contact was away: it still waited in the chat's outbox (no transfer in the engine's state).
  [WAITING]: { size: 2 * MIB, direction: "out", transfer: { state: "transferring", transferred: 0, size: 2 * MIB } },
};
const LEFT_OUT = [PHOTO, VOICE, SENT, COMING, SENDING, WAITING];
const coming = { state: "transferring", transferred: MIB, size: 3 * MIB, direction: "in" } as FileTransferView;
const sending = { state: "transferring", transferred: MIB, size: 3 * MIB, direction: "out" } as FileTransferView;

beforeAll(async () => {
  const dir = mkdtempSync(join(tmpdir(), "ghostly-file-left-out-"));
  await openPersistentIndexedDb(join(dir, "db"));
  registerFileBytes("native", async () => new NodeFileBytes(join(dir, "files")), true);
  for (const [id, f] of Object.entries(files)) {
    await fileStore.put({ id, linkId: link.id, createdAt: 1, direction: f.direction, bytes: "native",
      metadata: { name: `${id}.bin`, size: f.size, mime: f.voice ? "audio/webm" : "application/octet-stream", timestamp: 1, ...(f.voice ? { voice: { duration: 600_000, peaks: [1] } } : {}) } });
    await fileStore.patch(id, { transfer: f.transfer });
  }
  // As the restored profile's first start marks them (runtime/engine.ts, from the backup's `light.ids`).
  await markLeftOutFiles(LEFT_OUT);
});

function world() {
  const messages = Object.entries(files).map(([id, f], i) => ({ id: `m${i}`, sender: f.direction === "out" ? "me" : "palice", timestamp: i + 1,
    file: { id, name: `${id}.bin`, size: f.size, mime: "application/octet-stream" } as MessageFile }));
  const node = {
    getState: () => ({ links: [link], groups: [], settings: {}, transport: {}, transfers: { [COMING]: coming, [SENDING]: sending } }) as unknown as EngineState,
    chatView: chatViewOf,
    get transfers() { return transfersOf(this); },
    fileMessages: vi.fn(async () => messages),
    fileAction: vi.fn(),
  };
  const ctx = { runtime: { server: { node }, paths: { name: "default" } }, hub: { onEvent: () => () => {}, onState: () => () => {}, lastSeq: 0, replay: () => [] }, mode: "daemon", version: "test" } as unknown as ApiContext;
  return { ctx, node };
}

const notInBackup = { code: "not_found", message: "Not in this backup: the light backup this profile was restored from left the file out" };

describe("a profile restored from a light backup", () => {
  it("lists each file left out as left out, with no transfer, and every other file as before", async () => {
    const { ctx } = world();
    const { files: rows } = await callApi(ctx, "file.list", { chat: "Alice" }) as { files: { file: { id: string }; transfer: unknown; leftOut?: boolean }[] };
    const row = (id: string) => rows.find((r) => r.file.id === id)!;
    for (const id of [PHOTO, VOICE, SENT, SENDING, WAITING]) expect(row(id), id).toMatchObject({ transfer: null, leftOut: true });
    expect(row(SMALL)).toEqual(expect.objectContaining({ transfer: { state: "done", transferred: 500_000, size: 500_000, direction: "in" } }));
    expect(row(SMALL)).not.toHaveProperty("leftOut");
    // One the engine has under way again reads as its transfer: it is coming.
    expect(row(COMING).transfer).toEqual(coming);
    expect(row(COMING)).not.toHaveProperty("leftOut");
  });

  it("refuses to ask for, take, stop or send again a file left out, saying it is not in this backup", async () => {
    const { ctx, node } = world();
    for (const action of ["request", "accept", "resume", "cancel"]) {
      for (const file of [PHOTO, VOICE]) await expect(callApi(ctx, "file.action", { file, action }), `${action} ${file}`).rejects.toMatchObject(notInBackup);
    }
    for (const file of [SENT, SENDING]) {
      await expect(callApi(ctx, "file.action", { file, action: "resend" }), file).rejects.toMatchObject(notInBackup);
      await expect(callApi(ctx, "file.action", { file, action: "cancel" }), file).rejects.toMatchObject(notInBackup);
    }
    expect(node.fileAction).not.toHaveBeenCalled();
    // A file kept whole is all here, as before; one coming again is asked for.
    await expect(callApi(ctx, "file.action", { file: SMALL, action: "request" })).rejects.toMatchObject({ code: "refused", message: "Nothing to ask for: the file is all here" });
    await expect(callApi(ctx, "file.action", { file: COMING, action: "request" })).resolves.toMatchObject({ file: COMING, action: "request" });
    expect(node.fileAction).toHaveBeenCalledTimes(1);
  });

  it("says a sent file left out while it waited for the contact is not in this backup, not that it waits", async () => {
    const { ctx, node } = world();
    // Its record still says `transferring` and its message is in the chat, but its bytes are not here: it will not go.
    for (const action of ["cancel", "pause", "resume", "resend"]) {
      await expect(callApi(ctx, "file.action", { file: WAITING, action }), action).rejects.toMatchObject(notInBackup);
    }
    // The wrong direction is still said as before.
    await expect(callApi(ctx, "file.action", { file: WAITING, action: "request" })).rejects.toMatchObject({ code: "bad_request" });
    expect(node.fileAction).not.toHaveBeenCalled();
  });

  it("file wait and file save say a file left out is not in this backup", async () => {
    const { ctx } = world();
    for (const file of [PHOTO, VOICE]) await expect(callApi(ctx, "file.wait", { file, timeout: 1 }), file).rejects.toMatchObject(notInBackup);
    for (const file of [PHOTO, VOICE, SENT]) await expect(callApi(ctx, "file.save", { file, dir: tmpdir() }), file).rejects.toMatchObject(notInBackup);
    await expect(callApi(ctx, "file.save", { file: PHOTO, dir: tmpdir(), wait: true, timeout: 1 })).rejects.toMatchObject(notInBackup);
  });
});
