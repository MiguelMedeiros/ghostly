import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { registerFileBytes } from "@ghostly/browser/shared/fileBytes";
import { fileStore } from "@ghostly/browser/shared/idb";
import type { EngineState, FileTransferView, LinkView } from "@ghostly/browser/shared/types";
import { callApi, type ApiContext } from "../src/api";
import { NodeFileBytes } from "../src/runtime/fileBytes";
import { openPersistentIndexedDb } from "../src/runtime/storage";
import { chatViewOf, transfersOf } from "./support/chatView";
// covers: headless.files

/**
 * A file sent while the contact was away, with nothing to hold it: it waits in the chat's outbox (WISP 500) and the
 * engine has no transfer of it, only its record (`file list` says it waits for the contact). Cancel, pause and resume
 * answered the engine's "No such file transfer", and resend "it arrived whole", of a file that never left.
 */
const link = { id: "chat-one", label: "Alice", peerPubKeyZ32: "palice", createdAt: 1, lastMessageAt: 0, profile: "paired-chat/1", dataLink: "closed",
  capabilities: { files: true, largeFiles: true }, pairing: { status: "ready" } } as unknown as LinkView;
const OUT = "chat-one-out-w";
// Beside it: sent files the engine has a transfer of (under way, paused here), one all there, and one coming in.
const MOVING = "chat-one-out-moving", PAUSED = "chat-one-out-paused", DONE = "chat-one-out-done", IN = "chat-one-in-coming";
// Sent while the contact was away, with this profile's storage holding for them.
const HELD = "chat-one-out-held";
// Being sent over the live link (files/2): the engine's view of it has no direction.
const LIVE = "chat-one-out-live";
const transfers = {
  [MOVING]: { state: "transferring", transferred: 1000, size: 1_048_576, direction: "out" },
  [PAUSED]: { state: "transferring", transferred: 1000, size: 1_048_576, direction: "out", stage: "paused", pausedBy: "me" },
} as Record<string, FileTransferView>;
const record = (id: string, direction: "in" | "out", state: "transferring" | "done") => fileStore.put({ id, linkId: "chat-one", createdAt: 1, direction,
  metadata: { name: `${id}.bin`, size: 1_048_576, mime: "application/octet-stream", timestamp: 1 }, transfer: { state, transferred: state === "done" ? 1_048_576 : 1000, size: 1_048_576 } } as never);

beforeAll(async () => {
  const dir = mkdtempSync(join(tmpdir(), "ghostly-file-action-waiting-"));
  await openPersistentIndexedDb(join(dir, "db"));
  registerFileBytes("native", async () => new NodeFileBytes(join(dir, "files")), true);
  await fileStore.put({ id: OUT, linkId: "chat-one", createdAt: 1, direction: "out", metadata: { name: "s1.bin", size: 1_048_576, mime: "application/octet-stream", timestamp: 1 },
    transfer: { state: "transferring", transferred: 0, size: 1_048_576 } } as never);
  await record(MOVING, "out", "transferring");
  await record(PAUSED, "out", "transferring");
  await record(IN, "in", "transferring");
  await record(DONE, "out", "done");
  await record(HELD, "out", "transferring");
  await record(LIVE, "out", "transferring");
});

function world(more: Record<string, FileTransferView> = {}) {
  const node = {
    getState: () => ({ links: [link], groups: [], settings: {}, transport: {}, transfers: { ...transfers, ...more } }) as unknown as EngineState,
    chatView: chatViewOf,
    get transfers() { return transfersOf(this); },
    fileMessages: vi.fn(async () => [{ id: "me_5", file: { id: OUT } }]),
    // As the engine answers: it has no transfer of a file still in the outbox.
    fileAction: vi.fn(({ fileId }: { fileId: string }) => { if (fileId === OUT || fileId === HELD) throw new Error("No such file transfer"); }),
  };
  const ctx = { runtime: { server: { node }, paths: { name: "default" } }, hub: { onEvent: () => () => {}, onState: () => () => {}, lastSeq: 0, replay: () => [] }, mode: "daemon", version: "test" } as unknown as ApiContext;
  return { ctx, node };
}

describe("file actions on a sent file waiting for the contact", () => {
  it("cancel is refused naming the message delete that cancels it", async () => {
    const { ctx, node } = world();
    await expect(callApi(ctx, "file.action", { chat: "Alice", file: OUT, action: "cancel" })).rejects.toMatchObject({
      code: "refused", message: "Not sent yet: it waits for the contact. Deleting its message cancels it (ghostly message delete Alice me_5)",
      details: { reason: "waiting", chat: "chat-one", messageId: "me_5" },
    });
    expect(node.fileAction).not.toHaveBeenCalled();
  });

  it("pause, resume and resend are refused: it goes when the chat is live", async () => {
    const { ctx, node } = world();
    for (const action of ["pause", "resume", "resend"]) {
      await expect(callApi(ctx, "file.action", { file: OUT, action })).rejects.toMatchObject({
        code: "refused", message: "Not sent yet: it waits for the contact and goes when the chat is live (ghostly message delete chat-one me_5 cancels it)",
        details: { reason: "waiting", chat: "chat-one", messageId: "me_5" },
      });
    }
    expect(node.fileAction).not.toHaveBeenCalled();
  });

  it("a sent file under way, or paused here, still reaches the engine", async () => {
    const { ctx, node } = world();
    for (const [file, action] of [[MOVING, "pause"], [MOVING, "cancel"], [PAUSED, "resume"], [PAUSED, "cancel"]] as const) {
      await expect(callApi(ctx, "file.action", { file, action })).resolves.toMatchObject({ file, action });
    }
    expect(node.fileAction).toHaveBeenCalledTimes(4);
  });

  it("a sent file all there is not taken for one waiting", async () => {
    await expect(callApi(world().ctx, "file.action", { file: DONE, action: "cancel" })).rejects.toMatchObject({ code: "refused", message: "Nothing to stop: the file is all here" });
  });

  // Sent to a contact who is away while this profile's storage holds for them: the engine's transfer says it is under
  // way (no direction: it is no files/3 transfer) until storage has it, and it has nothing to pause or cancel.
  it("one being put in storage for the contact is refused as one waiting, naming its message delete", async () => {
    const { ctx, node } = world({ [HELD]: { state: "transferring", transferred: 0, size: 1_048_576 } as FileTransferView });
    node.fileMessages.mockResolvedValue([{ id: "me_7", file: { id: HELD }, via: "hold", delivery: "sending" }] as never);
    await expect(callApi(ctx, "file.action", { chat: "Alice", file: HELD, action: "cancel" })).rejects.toMatchObject({
      code: "refused", message: "Not sent yet: your storage is taking it for the contact. Deleting its message cancels it (ghostly message delete Alice me_7)",
      details: { reason: "held", chat: "chat-one", messageId: "me_7" },
    });
    for (const action of ["pause", "resume", "resend"]) {
      await expect(callApi(ctx, "file.action", { file: HELD, action })).rejects.toMatchObject({
        code: "refused", message: "Not sent yet: your storage is taking it for the contact, who gets it from there (ghostly message delete chat-one me_7 cancels it)",
        details: { reason: "held", chat: "chat-one", messageId: "me_7" },
      });
    }
    expect(node.fileAction).not.toHaveBeenCalled();
  });

  // Storage has it, or the contact picked it up, while its record still says `transferring` (kept before the delivery
  // wrote the record): it is not "not sent yet", and the actions answer as for any other file.
  it("one storage already has, or the contact picked up, is not refused as not sent", async () => {
    for (const delivery of ["held", "delivered"]) {
      const { ctx, node } = world();
      node.fileMessages.mockResolvedValue([{ id: "me_7", file: { id: HELD }, via: "hold", delivery }] as never);
      await expect(callApi(ctx, "file.action", { file: HELD, action: "resend" })).rejects.toMatchObject({ code: "refused", message: "Nothing to send again: it arrived whole" });
      await expect(callApi(ctx, "file.action", { file: HELD, action: "cancel" })).rejects.toThrow("No such file transfer");
      expect(node.fileAction).toHaveBeenCalledTimes(1);
    }
  });

  // A files/2 send under way over a live link: the engine's view has no direction either, and the message no hold.
  it("a directionless send under way over the live link still reaches the engine", async () => {
    const { ctx, node } = world({ [LIVE]: { state: "transferring", transferred: 0, size: 1_048_576 } as FileTransferView });
    node.fileMessages.mockResolvedValue([{ id: "me_8", file: { id: LIVE }, via: "datalink", delivery: "sending" }] as never);
    for (const action of ["cancel", "pause", "resume", "resend"]) {
      await expect(callApi(ctx, "file.action", { file: LIVE, action })).resolves.toMatchObject({ file: LIVE, action });
    }
    expect(node.fileAction).toHaveBeenCalledTimes(4);
  });

  it("request of a waiting sent file and pause of a received one answer as before", async () => {
    const { ctx } = world();
    await expect(callApi(ctx, "file.action", { file: OUT, action: "request" })).rejects.toMatchObject({ code: "bad_request" });
    await expect(callApi(ctx, "file.action", { file: IN, action: "pause" })).resolves.toMatchObject({ file: IN });
  });
});
