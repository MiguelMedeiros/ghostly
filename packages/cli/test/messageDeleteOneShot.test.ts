import { describe, expect, it, vi } from "vitest";
import type { EngineState, LinkView, StoredMessage } from "@ghostly/browser/shared/types";
import { callApi, type ApiContext } from "../src/api";
import { chatViewOf } from "./support/chatView";
// covers: headless.chat

/**
 * `message delete` of a file waiting for an away contact, as a one-shot: the engine's delete answered before the message
 * was gone (its offer is read back from the DHT floor first), and the one-shot ended with that answer. The message stayed,
 * its offer went when the contact came back, and the contact kept a file with no bytes. The answer said `deleted`.
 */
const link = { id: "chat-one", label: "Alice", peerPubKeyZ32: "pchat-one", createdAt: 1, lastMessageAt: 0, profile: "paired-chat/1", pairing: { status: "ready" } } as unknown as LinkView;
const waiting = { linkId: "chat-one", id: "me_5", text: "📎 a.bin", sender: "me", timestamp: 5, via: "datalink", delivery: "waiting", fileOnFloor: "sent",
  file: { id: "chat-one-out-w", name: "a.bin", size: 1, mime: "application/octet-stream" } } as StoredMessage;

function world(mode: "one-shot" | "daemon") {
  const rows = new Map([[waiting.id, waiting]]);
  // As the engine: the row goes on a later turn, once the floor took the offer back.
  const takeOut = (messageId: string) => new Promise<void>((resolve) => setTimeout(() => { rows.delete(messageId); resolve(); }, 30));
  const node = {
    chatView: chatViewOf,
    getState: () => ({ links: [link], groups: [], settings: {}, transport: {} }) as unknown as EngineState,
    getMessage: async (_: string, id: string) => rows.get(id),
    deleteMessage: vi.fn(({ messageId }: { messageId: string }) => { void takeOut(messageId); return { everyone: false }; }),
    deleteMessageNow: vi.fn(async ({ messageId }: { messageId: string }) => { await takeOut(messageId); return { everyone: false }; }),
  };
  const ctx = { runtime: { server: { node }, paths: { name: "default" } }, hub: { onEvent: () => () => {}, onState: () => () => {}, lastSeq: 0, replay: () => [] }, mode, version: "test" } as unknown as ApiContext;
  return { ctx, node, rows };
}

describe("message delete as a one-shot", () => {
  it("answers once the message is gone", async () => {
    const { ctx, rows } = world("one-shot");
    await expect(callApi(ctx, "chat.delete", { chat: "Alice", message: "me_5" })).resolves.toEqual({ chat: "chat-one", messageId: "me_5", deleted: "me_5", everyone: false });
    expect(rows.has("me_5")).toBe(false);
  });

  it("a daemon answers at once and goes on deleting", async () => {
    const { ctx, node, rows } = world("daemon");
    await expect(callApi(ctx, "chat.delete", { chat: "Alice", message: "me_5" })).resolves.toMatchObject({ deleted: "me_5" });
    expect(node.deleteMessageNow).not.toHaveBeenCalled();
    await vi.waitFor(() => expect(rows.has("me_5")).toBe(false));
  });
});

/** The same delete as the engine's raw call (`ghostly engine deleteMessage … --yes`): a one-shot answered before it was gone. */
describe("engine deleteMessage as a one-shot", () => {
  const params = { method: "deleteMessage", params: { linkId: "chat-one", messageId: "me_5" }, yes: true };

  it("answers once the message is gone", async () => {
    const { ctx, rows } = world("one-shot");
    await expect(callApi(ctx, "engine.call", params)).resolves.toEqual({ everyone: false });
    expect(rows.has("me_5")).toBe(false);
  });

  it("a daemon answers at once and goes on deleting", async () => {
    const { ctx, node, rows } = world("daemon");
    await expect(callApi(ctx, "engine.call", params)).resolves.toEqual({ everyone: false });
    expect(node.deleteMessageNow).not.toHaveBeenCalled();
    await vi.waitFor(() => expect(rows.has("me_5")).toBe(false));
  });
});
