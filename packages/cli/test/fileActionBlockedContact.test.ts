import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { registerFileBytes } from "@ghostly/browser/shared/fileBytes";
import type { EngineState, LinkView, FileTransferView } from "@ghostly/browser/shared/types";
import { callApi, type ApiContext } from "../src/api";
import { EXIT } from "../src/errors";
import { NodeFileBytes } from "../src/runtime/fileBytes";
import { openPersistentIndexedDb } from "../src/runtime/storage";
import { chatViewOf, groupViewOf } from "./support/chatView";
// covers: headless.files

/**
 * A file still coming from a contact blocked here is held where it stands (the engine's `blocked` view): nothing of it is
 * said to the contact, so asking for it again, resuming or taking it moved nothing. The CLI answered them with exit 0, as
 * if the file went on; now each is refused with the reason, and the engine is not asked.
 */
const link = { id: "chat-one", label: "Alice", peerPubKeyZ32: "palice", createdAt: 1, lastMessageAt: 0, profile: "paired-chat/1", dataLink: "open",
  capabilities: { files: true, largeFiles: true }, pairing: { status: "ready" }, blocked: true } as unknown as LinkView;

beforeAll(async () => {
  const dir = mkdtempSync(join(tmpdir(), "ghostly-file-action-blocked-"));
  await openPersistentIndexedDb(join(dir, "db"));
  registerFileBytes("native", async () => new NodeFileBytes(join(dir, "files")), true);
});

function world(transfers: Record<string, FileTransferView>) {
  const node = {
    chatView: chatViewOf, groupView: groupViewOf, transfers: new Map(Object.entries(transfers)),
    getState: () => ({ links: [link], groups: [], settings: {}, transport: {}, transfers }) as unknown as EngineState,
    fileAction: vi.fn(),
  };
  const ctx = { runtime: { server: { node }, paths: { name: "default" } }, hub: { onEvent: () => () => {}, onState: () => () => {}, lastSeq: 0, replay: () => [] }, mode: "daemon", version: "test" } as unknown as ApiContext;
  return { ctx, node };
}

const IN = "chat-one-in-a";
const held = { state: "transferring", stage: "paused", blocked: true, transferred: 1_245_184, size: 10_485_760, direction: "in" } as FileTransferView;

describe("file actions on a file still coming from a blocked contact", () => {
  it("request, resume and accept are refused with the reason (exit 1, reason blocked), and the engine is not asked", async () => {
    const { ctx, node } = world({ [IN]: held });
    for (const action of ["request", "resume", "accept"]) {
      const error = await callApi(ctx, "file.action", { file: IN, action }).then(() => null, (e: unknown) => e as { code: string; toJSON(): unknown });
      expect(error).toMatchObject({ code: "refused", message: "You blocked this contact. Unblock them to receive it", details: { reason: "blocked" } });
      expect(error!.toJSON()).toEqual({ code: "refused", message: "You blocked this contact. Unblock them to receive it", details: { reason: "blocked" } });
    }
    expect(EXIT.refused).toBe(1);
    expect(node.fileAction).not.toHaveBeenCalled();
  });

  it("cancel still goes: it ends the file and frees what it holds here", async () => {
    const { ctx, node } = world({ [IN]: held });
    await expect(callApi(ctx, "file.action", { file: IN, action: "cancel" })).resolves.toMatchObject({ action: "cancel" });
    expect(node.fileAction).toHaveBeenCalledWith({ linkId: "chat-one", fileId: IN, action: "cancel" });
  });

  it("once unblocked (no `blocked` on its view), request goes as before", async () => {
    const { ctx, node } = world({ [IN]: { state: "transferring", transferred: 1_245_184, size: 10_485_760, direction: "in", stalled: true } as FileTransferView });
    await expect(callApi(ctx, "file.action", { file: IN, action: "request" })).resolves.toMatchObject({ action: "request" });
    expect(node.fileAction).toHaveBeenCalledTimes(1);
  });
});
