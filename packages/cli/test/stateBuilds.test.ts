import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { fileStore } from "@ghostly/browser/shared/idb";
import type { EngineState, FileTransferView, GroupView, LinkView, PaymentView } from "@ghostly/browser/shared/types";
import { callApi, type ApiContext } from "../src/api";
import { openPersistentIndexedDb } from "../src/runtime/storage";
// covers: headless.api

/**
 * Each engine state the CLI reads is built whole (a view of every chat, about 15-20 µs a chat on the daemon's thread).
 * A command that names a chat built it once per list it read: `send` twice, `payment list --chat` three times, `chat
 * forward` once per chat it forwards to. At 10,000 chats a `send` took 0.4-1 s. One lookup builds it once.
 */
function fake() {
  const links = Array.from({ length: 3 }, (_, i) => ({
    id: `chat${i}`, label: `Friend ${i}`, peerPubKeyZ32: `p${i}`, peerParticipationKey: `k${i}`, createdAt: i, lastMessageAt: 0, pairing: { status: "ready" },
  }) as unknown as LinkView);
  const payment = { id: "pay1", linkId: "chat0", kind: "payment", direction: "out", amount: 5, createdAt: 1, status: "done" } as unknown as PaymentView;
  const crew = { id: "crew", name: "Crew", profile: "mesh", status: "active", members: [{ key: "me", me: true }, { key: "ann", online: true }] } as unknown as GroupView;
  const s = {
    links, groups: [crew],
    settings: { nick: "Bot" }, transport: {}, transfers: {}, payments: { pay1: payment },
  } as unknown as EngineState;
  const node = {
    getState: vi.fn(() => s),
    getSettings: vi.fn(() => s.settings),
    chatView: vi.fn((id: string) => links.find((link) => link.id === id)),
    groupView: vi.fn((id: string) => s.groups.find((group) => group.id === id)),
    sendMessage: vi.fn(async () => ({ messageId: "me_1" })),
    sendGroupMessage: vi.fn(async () => ({ error: null, messageId: "gm_1" })),
    groupTaken: vi.fn(() => 1),
    setGroupTyping: vi.fn(),
    getMessage: vi.fn(async (linkId: string, id: string) => ({ linkId, id, text: "hi", sender: "me", timestamp: 1, delivery: "sent" })),
    forwardMessages: vi.fn(async () => ({})),
  };
  const ctx = { runtime: { server: { node }, paths: { name: "default" } }, mode: "daemon", version: "test" } as unknown as ApiContext;
  return { ctx, node };
}

describe("a command naming a chat", () => {
  it("builds the engine state once to find it", async () => {
    const { ctx, node } = fake();
    const builds = async (method: string, params: Record<string, unknown>) => {
      node.getState.mockClear();
      await callApi(ctx, method, params).catch(() => {});
      return node.getState.mock.calls.length;
    };
    expect(await callApi(ctx, "chat.send", { chat: "Friend 1", text: "hi", wait: "none" })).toMatchObject({ chat: "chat1", messageId: "me_1" });
    expect(await builds("chat.send", { chat: "Friend 1", text: "hi", wait: "none" })).toBe(1);
    expect(await callApi(ctx, "payment.list", { chat: "Friend 0" })).toMatchObject({ payments: [{ id: "pay1" }] });
    expect(await builds("payment.list", { chat: "Friend 0" })).toBe(1);
    // By its id (as a bot names it, from an event), only that chat's view is built.
    node.chatView.mockClear();
    expect(await builds("chat.send", { chat: "chat1", text: "hi", wait: "none" })).toBe(0);
    expect(node.chatView).toHaveBeenCalledWith("chat1");
    expect(await builds("chat.forward", { chat: "Friend 0", messages: ["me_1"], to: ["Friend 1", "Friend 2", "Crew"] })).toBe(1);
    expect(node.getMessage).toHaveBeenCalled();
  });
});

describe("a write in a chat named by its id", () => {
  it("asks whether someone joined it without building every chat", async () => {
    const { ctx, node } = fake();
    const card = { kind: "task", id: "t1", status: "running", title: "Build", startedAt: 1, updatedAt: 1 };
    const sent = { linkId: "chat1", id: "me_1", text: "", sender: "me", timestamp: 1, delivery: "sent", card };
    Object.assign(node, {
      getMessage: vi.fn(async () => sent),
      getMessages: vi.fn(async () => [sent]),
      editMessage: vi.fn(async () => ({})),
      reactToMessage: vi.fn(async () => ({})),
    });
    (ctx as unknown as { hub: unknown }).hub = { onEvent: () => () => {} };
    const builds: Record<string, number> = {};
    for (const mode of ["daemon", "one-shot"] as const) {
      (ctx as { mode: string }).mode = mode;
      for (const [method, params] of [
        ["task.send", { chat: "chat1", card: { title: "Build" }, wait: "none" }],
        ["task.update", { chat: "chat1", task: "t1", card: { step: "Tests" }, wait: "none" }],
        ["usage.send", { chat: "chat1", card: { label: "Tokens", left: 10 }, wait: "none" }],
        ["chat.edit", { chat: "chat1", message: "me_1", text: "hi again", wait: "none" }],
      ] as const) {
        node.getState.mockClear();
        await callApi(ctx, method, params);
        builds[`${mode} ${method}`] = node.getState.mock.calls.length;
      }
    }
    expect(Object.entries(builds).filter(([, n]) => n > 0)).toEqual([]);
  });
});

describe("a group command naming the group by its id", () => {
  /**
   * As a bot names it, from an event's `group`: only that group's view is built. `group send` built every chat's view
   * twice (once to find the group, once to say whether anybody else is in it), 47 ms at 2,000 chats; `--wait sent` once
   * more per poll; `group typing` twice too.
   */
  it("builds no engine state", async () => {
    const { ctx, node } = fake();
    const builds = async (method: string, params: Record<string, unknown>) => {
      node.getState.mockClear();
      const answer = await callApi(ctx, method, params);
      return { answer, builds: node.getState.mock.calls.length };
    };
    expect(await builds("group.send", { group: "crew", text: "hi" })).toMatchObject({ answer: { group: "crew", messageId: "gm_1", sent: true }, builds: 0 });
    expect(await builds("group.send", { group: "group:crew", text: "hi" })).toMatchObject({ answer: { group: "crew" }, builds: 0 });
    // No edge took it at first: the wait polls, and each poll reads the group alone.
    node.groupTaken.mockReturnValueOnce(0).mockReturnValueOnce(0);
    expect(await builds("group.send", { group: "crew", text: "hi", wait: "sent" })).toMatchObject({ answer: { sent: true, edges: 1 }, builds: 0 });
    expect(await builds("group.typing", { group: "crew" })).toMatchObject({ answer: { group: "crew", typing: true, reached: 1 }, builds: 0 });
    expect(node.groupView).toHaveBeenCalledWith("crew");
    // By its name, the list is read once.
    expect(await builds("group.send", { group: "Crew", text: "hi" })).toMatchObject({ answer: { group: "crew" }, builds: 1 });
  });
});

describe("an identity command", () => {
  /**
   * The profile's own proofs are read alone (`identities.views()`, what the state lists as `identityProofs`): `identity
   * list`, `remove` and `share` built every chat's and group's view for them, 32 ms at 2,000 chats.
   */
  it("builds no engine state for the profile's proofs or a chat named by its id", async () => {
    const { ctx, node } = fake();
    const proof = { id: "proof1", provider: "ssh", subject: "bot", verified: true, issuedAt: 1, expiresAt: 2, sharedWith: 0 };
    Object.assign(node.getState(), { identityProofs: [proof] });
    Object.assign(node, {
      identities: { views: vi.fn(() => [proof]) },
      removeIdentityProof: vi.fn(async () => {}),
      shareIdentityProof: vi.fn(async () => {}),
    });
    const builds = async (method: string, params: Record<string, unknown>) => {
      node.getState.mockClear();
      const answer = await callApi(ctx, method, params);
      return { answer, builds: node.getState.mock.calls.length };
    };
    expect(await builds("identity.list", {})).toMatchObject({ answer: { proofs: [{ id: "proof1" }] }, builds: 0 });
    expect(await builds("identity.share", { chat: "chat1", id: "proof1" })).toMatchObject({ answer: { chat: "chat1", shared: "proof1" }, builds: 0 });
    expect(await builds("identity.remove", { id: "proof1" })).toMatchObject({ answer: { removed: "proof1" }, builds: 0 });
    await expect(callApi(ctx, "identity.remove", { id: "proof2" })).rejects.toThrow(/No identity proof/);
    // By its name, the list is read once.
    expect(await builds("identity.share", { chat: "Friend 1", id: "proof1" })).toMatchObject({ answer: { chat: "chat1" }, builds: 1 });
  });
});

describe("file list and chat typing on a chat or group named by its id", () => {
  /**
   * What a bot polls (`file list`) and runs before each reply (`chat typing`): the chat's or group's view alone and the
   * engine's transfers, never the whole state. `file list` built every chat's view twice (once to find the chat, once
   * for the transfers), ~140 ms at 2,000 chats; `chat typing` once, for its chat's link and a setting.
   */
  it("builds no engine state", async () => {
    const { ctx, node } = fake();
    const sentFile = { linkId: "chat1", id: "me_2", text: "", sender: "me", timestamp: 2, file: { id: "chat1-out-f1", name: "a.txt", size: 3, mime: "text/plain" } };
    const groupFile = { linkId: "group:crew", id: "gm_2", text: "", sender: "me", timestamp: 3, file: { id: "group-crew-out-f2", name: "b.txt", size: 4, mime: "text/plain" } };
    const moving = { state: "transferring", stage: "sending", transferred: 1, size: 3, direction: "out" };
    Object.assign(node, {
      fileMessages: vi.fn(async (linkId: string) => (linkId === "chat1" ? [sentFile] : linkId === "group:crew" ? [groupFile] : [])),
      transfers: new Map([["chat1-out-f1", moving]]),
      setTyping: vi.fn(),
    });
    Object.assign(node.getState(), { transfers: { "chat1-out-f1": moving } });
    Object.assign(node.chatView("chat1")!, { dataLink: "open" });
    const builds = async (method: string, params: Record<string, unknown>) => {
      node.getState.mockClear();
      const answer = await callApi(ctx, method, params);
      return { answer, builds: node.getState.mock.calls.length };
    };
    expect(await builds("file.list", { chat: "chat1" })).toEqual({
      answer: { chat: "chat1", files: [{ messageId: "me_2", from: "me", timestamp: 2, file: sentFile.file, transfer: moving }] },
      builds: 0,
    });
    expect(await builds("file.list", { chat: "group:crew" })).toMatchObject({
      answer: { group: "crew", files: [{ messageId: "gm_2", file: { id: "group-crew-out-f2" }, transfer: null }] },
      builds: 0,
    });
    expect(await builds("chat.typing", { chat: "chat1" })).toMatchObject({ answer: { chat: "chat1", typing: true, live: true, sendTyping: true }, builds: 0 });
    (node.getSettings() as { sendTyping?: boolean }).sendTyping = false;
    expect(await builds("chat.typing", { chat: "chat2" })).toMatchObject({ answer: { chat: "chat2", live: false, sendTyping: false }, builds: 0 });
    // By its name, the list is read once.
    expect(await builds("file.list", { chat: "Friend 1" })).toMatchObject({ answer: { chat: "chat1" }, builds: 1 });
    expect(await builds("file.list", { chat: "Crew" })).toMatchObject({ answer: { group: "crew" }, builds: 1 });
  });
});

describe("a command on a received file", () => {
  /**
   * What a bot runs on a file its events named: `file accept` on the offer, `file save` once it is done, `file wait`.
   * The file's chat or group is found by the file's id, and its transfer read from the engine's: every chat's view was
   * built for them 1-4 times per command, 30-80 ms each at 2,000 chats.
   */
  it("builds no engine state", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ghostly-state-builds-files-"));
    await openPersistentIndexedDb(join(dir, "db"));
    const { ctx, node } = fake();
    const done = { state: "done", transferred: 5, size: 5, direction: "in" } as FileTransferView;
    const offered = { state: "transferring", stage: "asking", transferred: 0, size: 40_000_000, direction: "in" } as FileTransferView;
    const coming = { state: "transferring", stage: "queued", transferred: 1, size: 9, direction: "in" } as FileTransferView;
    const transfers = new Map([["chat1-in-f1", done], ["chat1-in-f2", offered], ["chat1-in-f3", coming], ["group-crew-in-f4", coming]]);
    Object.assign(node, { transfers, fileAction: vi.fn(async () => {}) });
    Object.assign(node.getState(), { transfers: Object.fromEntries(transfers) });
    (ctx as unknown as { hub: unknown }).hub = { onEvent: () => () => {}, onState: () => () => {} };
    await fileStore.put({
      id: "chat1-in-f1", linkId: "chat1", blob: new Blob(["hello"]), createdAt: 1, direction: "in",
      metadata: { name: "hello.txt", size: 5, mime: "text/plain", timestamp: 1 }, transfer: { state: "done", transferred: 5, size: 5 },
    } as never);
    const builds = async (method: string, params: Record<string, unknown>) => {
      node.getState.mockClear();
      const answer = await callApi(ctx, method, params).catch((error: unknown) => error);
      return { answer, builds: node.getState.mock.calls.length };
    };
    expect(await builds("file.save", { file: "chat1-in-f1", path: join(dir, "a.txt") })).toMatchObject({ answer: { file: "chat1-in-f1", size: 5 }, builds: 0 });
    expect(await builds("file.save", { file: "chat1-in-f1", chat: "chat1", path: join(dir, "b.txt") })).toMatchObject({ answer: { size: 5 }, builds: 0 });
    expect(await builds("file.action", { file: "chat1-in-f2", action: "accept" })).toMatchObject({ answer: { chat: "chat1", action: "accept", transfer: offered }, builds: 0 });
    expect(await builds("file.action", { file: "chat1-in-f2", chat: "chat1", action: "decline" })).toMatchObject({ answer: { chat: "chat1", action: "decline" }, builds: 0 });
    expect(await builds("file.action", { file: "chat1-in-f3", action: "cancel" })).toMatchObject({ answer: { chat: "chat1", action: "cancel" }, builds: 0 });
    expect(await builds("file.action", { file: "group-crew-in-f4", action: "cancel" })).toMatchObject({ answer: { group: "crew", action: "cancel" }, builds: 0 });
    expect(await builds("file.action", { file: "group-crew-in-f4", chat: "group:crew", action: "pause" })).toMatchObject({ answer: { group: "crew", action: "pause" }, builds: 0 });
    expect(await builds("file.wait", { file: "chat1-in-f1" })).toMatchObject({ answer: { chat: "chat1", state: "done" }, builds: 0 });
    expect(await builds("file.wait", { file: "chat1-in-f2" })).toMatchObject({ answer: { code: "confirm" }, builds: 0 });
    expect(await builds("file.wait", { file: "chat1-in-f3", timeout: 1 })).toMatchObject({ answer: { code: "timeout", details: { transferred: 1, stage: "queued" } }, builds: 0 });
    // A file of another chat than the one named, or of none: refused as before.
    expect(await builds("file.action", { file: "chat1-in-f2", chat: "chat2", action: "accept" })).toMatchObject({ answer: { code: "not_found" }, builds: 0 });
    expect(await builds("file.action", { file: "group-crew-in-f4", chat: "chat1", action: "accept" })).toMatchObject({ answer: { code: "not_found" }, builds: 0 });
    expect(await builds("file.action", { file: "chat9-in-f9", action: "accept" })).toMatchObject({ answer: { code: "not_found" }, builds: 0 });
    // By its chat's name, the list is read once.
    expect(await builds("file.save", { file: "chat1-in-f1", chat: "Friend 1", path: join(dir, "c.txt") })).toMatchObject({ answer: { size: 5 }, builds: 1 });
  });
});

describe("a note on a 1:1 chat named by its id", () => {
  /**
   * Why a pin, a removal or a text does not go by itself, or a chat never went live, is read from the chat's view alone.
   * A pin through a daemon is pending until the contact confirms it, so every one of them built every chat's view for
   * its note (~30 ms at 2,000 chats).
   */
  it("builds no engine state", async () => {
    const { ctx, node } = fake();
    Object.assign(node, {
      pinMessage: vi.fn(async () => ({})),
      chatUnconfirmed: vi.fn(() => ({ pin: 1 })),
    });
    (ctx as unknown as { hub: unknown }).hub = { onState: () => () => {}, onEvent: () => () => {} };
    Object.assign(node.chatView("chat1")!, { deliveryMode: "dht" });
    const builds = async (method: string, params: Record<string, unknown>) => {
      node.getState.mockClear();
      const answer = await callApi(ctx, method, params).catch((error: Error) => error.message);
      return { answer, builds: node.getState.mock.calls.length };
    };
    expect(await builds("chat.pin", { chat: "chat1", message: "me_1" })).toMatchObject({
      answer: { chat: "chat1", messageId: "me_1", confirmed: false, note: expect.stringContaining("DHT only") }, builds: 0,
    });
    // The wait itself reads the state once to begin with; what it says at its end reads the chat alone.
    expect(await builds("chat.wait", { chat: "chat1", timeout: 1 })).toMatchObject({ answer: expect.stringContaining("DHT only"), builds: 1 });
    // A removal and a long text that wait for a live session, their waits run out.
    Object.assign(node, {
      removeMessage: vi.fn(async () => ({})),
      removalPending: vi.fn(() => true),
      getMessage: vi.fn(async (linkId: string, id: string) => ({ linkId, id, text: "x".repeat(300), sender: "me", timestamp: 1, delivery: "waiting" })),
    });
    expect(await builds("chat.delete", { chat: "chat1", message: "me_1", everyone: true, wait: "confirmed", timeout: 1 })).toMatchObject({ answer: expect.stringContaining("DHT only"), builds: 0 });
    expect(await builds("chat.send", { chat: "chat1", text: "x".repeat(300), wait: "sent", timeout: 1 })).toMatchObject({ answer: expect.stringContaining("DHT only"), builds: 0 });
    // By its name, the list is read once.
    expect(await builds("chat.pin", { chat: "Friend 1", message: "me_1" })).toMatchObject({ answer: { chat: "chat1", note: expect.stringContaining("DHT only") }, builds: 1 });
  }, 10_000);
});

describe("a command reading a setting", () => {
  it("builds no engine state", async () => {
    const { ctx, node } = fake();
    for (const method of ["settings.get", "profile.get"]) await callApi(ctx, method, {});
    expect(node.getSettings).toHaveBeenCalledTimes(2);
    expect(node.getState).not.toHaveBeenCalled();
  });
});
