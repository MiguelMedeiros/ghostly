import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { registerFileBytes } from "@ghostly/browser/shared/fileBytes";
import { fileStore } from "@ghostly/browser/shared/idb";
import type { EngineState, LinkView } from "@ghostly/browser/shared/types";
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

beforeAll(async () => {
  const dir = mkdtempSync(join(tmpdir(), "ghostly-file-action-waiting-"));
  await openPersistentIndexedDb(join(dir, "db"));
  registerFileBytes("native", async () => new NodeFileBytes(join(dir, "files")), true);
  await fileStore.put({ id: OUT, linkId: "chat-one", createdAt: 1, direction: "out", metadata: { name: "s1.bin", size: 1_048_576, mime: "application/octet-stream", timestamp: 1 },
    transfer: { state: "transferring", transferred: 0, size: 1_048_576 } } as never);
});

function world() {
  const node = {
    getState: () => ({ links: [link], groups: [], settings: {}, transport: {}, transfers: {} }) as unknown as EngineState,
    chatView: chatViewOf,
    get transfers() { return transfersOf(this); },
    fileMessages: vi.fn(async () => [{ id: "me_5", file: { id: OUT } }]),
    // As the engine answers: it has no transfer of a file still in the outbox.
    fileAction: vi.fn(() => { throw new Error("No such file transfer"); }),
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
});
