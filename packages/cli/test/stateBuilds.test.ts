import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { registerFileBytes } from "@ghostly/browser/shared/fileBytes";
import { fileStore } from "@ghostly/browser/shared/idb";
import type { EngineState, FileTransferView, GroupView, LinkView, PaymentView } from "@ghostly/browser/shared/types";
import { callApi, startOnceFound, type ApiContext } from "../src/api";
import { NodeFileBytes } from "../src/runtime/fileBytes";
import { openPersistentIndexedDb } from "../src/runtime/storage";
import { chatDetailsJson, chatJson } from "../src/views";
import { paymentJson } from "../src/wallets";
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
    // The engine's payments, the record its state lists (`PaymentDesk.views`).
    desk: { views: vi.fn(() => s.payments) },
    chatView: vi.fn((id: string) => links.find((link) => link.id === id)),
    groupView: vi.fn((id: string) => s.groups.find((group) => group.id === id)),
    sendMessage: vi.fn(async () => ({ messageId: "me_1" })),
    sendGroupMessage: vi.fn(async () => ({ error: null, messageId: "gm_1" })),
    groupTaken: vi.fn(() => 1),
    setGroupTyping: vi.fn(),
    getMessage: vi.fn(async (linkId: string, id: string) => ({ linkId, id, text: "hi", sender: "me", timestamp: 1, delivery: "sent" })),
    forwardMessages: vi.fn(async () => ({})),
    resumeTurns: { now: vi.fn() },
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
    const proof = { id: "proof1", provider: "ssh", subject: "bot", verified: true, issuedAt: 1, expiresAt: 4_102_444_800, sharedWith: 0 };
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
    // The wait's first look and what it says at its end both read the chat alone.
    expect(await builds("chat.wait", { chat: "chat1", timeout: 1 })).toMatchObject({ answer: expect.stringContaining("DHT only"), builds: 0 });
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

/** What a call answers or refuses, and how many times it built the engine state for it. */
const counting = (ctx: ApiContext, node: ReturnType<typeof fake>["node"]) => async (method: string, params: Record<string, unknown>) => {
  node.getState.mockClear();
  const answer = await callApi(ctx, method, params).catch((error: { code?: string; message?: string; details?: unknown }) => ({ code: error.code, message: error.message, details: error.details }));
  return { answer, builds: node.getState.mock.calls.length };
};

describe("chat forward naming its chats and groups by their ids", () => {
  /**
   * What a bot forwards with the ids its events give: each chat's and group's view alone, and a 1:1 chat's DHT-only
   * note from that chat's view. It built every chat's and group's view once, and once more per 1:1 chat forwarded to (5
   * for 4 chats). Named otherwise, the list is built once for all of them. The answers are the same either way.
   */
  it("builds no engine state, and one for any number of names", async () => {
    const { ctx, node } = fake();
    const s = node.getState();
    s.links.push(...[3, 4].map((i) => ({ ...s.links[1]!, id: `chat${i}`, label: `Friend ${i}`, peerPubKeyZ32: `p${i}`, peerParticipationKey: `k${i}`, createdAt: i }) as LinkView));
    // chat2 is on DHT only: a long text's copy there waits, and its result says why.
    Object.assign(node.chatView("chat2")!, { deliveryMode: "dht" });
    Object.assign(node, {
      getMessage: vi.fn(async (linkId: string, id: string) => ({ linkId, id, text: "x".repeat(300), sender: "me", timestamp: 1, delivery: "waiting" })),
      forwardMessages: vi.fn(async ({ to }: { to: string[] }) => ({ results: to.map((linkId) => ({ messageIds: [`fw_${linkId}`], sent: [], error: null })) })),
    });
    const builds = counting(ctx, node);
    const chat = (id: string, note?: string) => ({ to: id, kind: "chat", messageIds: [`fw_${id}`], sent: [], error: null, ...(note ? { note } : {}) });
    const crew = { to: "crew", kind: "group", messageIds: ["fw_group:crew"], sent: [], error: null, edges: 1 };
    const noteFor = (ref: string) => expect.stringMatching(new RegExp(`DHT only.*${ref}|${ref}.*DHT only`, "s"));
    expect(await builds("chat.forward", { chat: "chat0", messages: ["me_1"], to: ["chat1"] }))
      .toEqual({ answer: { from: "chat0", results: [chat("chat1")] }, builds: 0 });
    expect(await builds("chat.forward", { chat: "chat0", messages: ["me_1"], to: ["chat1", "chat2", "chat3", "chat4"] }))
      .toEqual({ answer: { from: "chat0", results: [chat("chat1"), chat("chat2", noteFor("chat2")), chat("chat3"), chat("chat4")] }, builds: 0 });
    expect(await builds("chat.forward", { chat: "chat0", messages: ["me_1"], to: ["chat1", "group:crew"] }))
      .toEqual({ answer: { from: "chat0", results: [chat("chat1"), crew] }, builds: 0 });
    expect(await builds("chat.forward", { chat: "group:crew", messages: ["me_1"], to: ["chat2"] }))
      .toEqual({ answer: { from: "crew", results: [chat("chat2", noteFor("chat2"))] }, builds: 0 });
    // A chat named by its id and its name too is one of them.
    expect(await builds("chat.forward", { chat: "chat0", messages: ["me_1"], to: ["chat1", "Friend 1"] }))
      .toEqual({ answer: { from: "chat0", results: [chat("chat1")] }, builds: 1 });
    // Named otherwise, the list is built once for all of them, mixed with ids.
    expect(await builds("chat.forward", { chat: "Friend 0", messages: ["me_1"], to: ["Friend 1", "Friend 2", "chat3", "Crew"] }))
      .toEqual({ answer: { from: "chat0", results: [chat("chat1"), chat("chat2", noteFor("Friend 2")), chat("chat3"), crew] }, builds: 1 });
    expect(await builds("chat.forward", { chat: "chat0", messages: ["me_1"], to: ["chat1", "Friend 2", "Crew"] }))
      .toEqual({ answer: { from: "chat0", results: [chat("chat1"), chat("chat2", noteFor("Friend 2")), crew] }, builds: 1 });
    // Refused as before: a name nothing has, and a group named as `group:<id>` that is no group.
    expect(await builds("chat.forward", { chat: "chat0", messages: ["me_1"], to: ["chat1", "Nobody"] }))
      .toEqual({ answer: { code: "not_found", message: 'No chat or group "Nobody" (ghostly chat list, ghostly group list)', details: undefined }, builds: 1 });
    expect(await builds("chat.forward", { chat: "chat0", messages: ["me_1"], to: ["group:nope"] }))
      .toMatchObject({ answer: { code: "not_found", message: expect.stringContaining("nope") }, builds: 1 });
  });
});

describe("a payment named by its id", () => {
  /**
   * `chat pay-request`, `payment check` and `payment reclaim` read the payment from the engine's payments alone (the
   * record the state lists, `paymentsOf`) and a chat named by its id alone: each built every chat's and group's view
   * once (`chat pay-request` twice when it paid), 30-80 ms at 2,000 chats. What they answer and refuse is the same.
   */
  it("builds no engine state, and answers and refuses as before", async () => {
    const { ctx, node } = fake();
    const s = node.getState();
    const pay2 = { id: "pay2", linkId: "chat1", kind: "request", direction: "in", amount: 7, createdAt: 3, state: "pending", network: "testnet" } as unknown as PaymentView;
    const pay5 = { id: "pay5", linkId: "chat1", kind: "request", direction: "out", amount: 9, createdAt: 4, state: "pending", network: "testnet" } as unknown as PaymentView;
    Object.assign(s.payments, { pay2, pay5 });
    const paid = { ...pay2, state: "paid" } as unknown as PaymentView;
    // Paying it changes the engine's record: the answer reads it after.
    const payRequest = vi.fn(async () => { Object.assign(s.payments, { pay2: paid }); });
    const checkPayment = vi.fn(async () => {}), reclaimPayment = vi.fn(async () => {});
    Object.assign(node, { payRequest, checkPayment, reclaimPayment });
    const builds = counting(ctx, node);
    const listed = "(ghostly payment list --chat chat1)";
    expect(await builds("chat.payRequest", { chat: "chat1", payment: "nope" }))
      .toEqual({ answer: { code: "not_found", message: `No request "nope" in this chat ${listed}`, details: undefined }, builds: 0 });
    expect(await builds("chat.payRequest", { chat: "chat0", payment: "pay2" }))
      .toEqual({ answer: { code: "not_found", message: 'No request "pay2" in this chat (ghostly payment list --chat chat0)', details: undefined }, builds: 0 });
    expect(await builds("chat.payRequest", { chat: "chat0", payment: "pay1" }))
      .toMatchObject({ answer: { code: "not_found", message: expect.stringContaining('"pay1" is a payment you sent, not a request') }, builds: 0 });
    expect(await builds("chat.payRequest", { chat: "chat1", payment: "pay5" }))
      .toEqual({ answer: { code: "bad_request", message: '"pay5" is your own request: the contact pays it', details: undefined }, builds: 0 });
    expect(await builds("payment.check", { chat: "chat1", payment: "pay2" })).toEqual({ answer: { chat: "chat1", paymentId: "pay2" }, builds: 0 });
    expect(await builds("payment.check", { chat: "chat1", payment: "pay1" }))
      .toEqual({ answer: { code: "not_found", message: `No payment "pay1" in this chat ${listed}`, details: undefined }, builds: 0 });
    expect(await builds("payment.check", { chat: "chat1", payment: "pay5" }))
      .toEqual({ answer: { code: "bad_request", message: '"pay5" is your own request: payment check is for a request the contact made of you', details: undefined }, builds: 0 });
    expect(await builds("payment.reclaim", { payment: "pay1" })).toEqual({ answer: paymentJson(s.payments.pay1!), builds: 0 });
    expect(await builds("payment.reclaim", { payment: "nope" }))
      .toEqual({ answer: { code: "not_found", message: 'No payment "nope" (ghostly payment list)', details: undefined }, builds: 0 });
    expect(checkPayment).toHaveBeenCalledTimes(1);
    expect(reclaimPayment).toHaveBeenCalledTimes(1);
    // The chat by its name: the list is read once, to find it.
    expect(await builds("payment.check", { chat: "Friend 1", payment: "pay2" })).toEqual({ answer: { chat: "chat1", paymentId: "pay2" }, builds: 1 });
    // Paid: the answer is the payment as the engine has it after.
    expect(await builds("chat.payRequest", { chat: "chat1", payment: "pay2" })).toEqual({ answer: paymentJson(paid), builds: 0 });
    expect(payRequest).toHaveBeenCalledWith({ linkId: "chat1", paymentId: "pay2", network: "testnet" });
    expect(await builds("chat.payRequest", { chat: "Friend 1", payment: "pay2" })).toEqual({ answer: paymentJson(paid), builds: 1 });
  });
});

describe("file send and a service command named by their ids", () => {
  /**
   * What a bot runs with the ids its events give: `file send` to a chat or a group (`group:<id>`) reads that chat's or
   * group's view alone, and `service share`, `enable` and `remove` read the engine's services: each built every chat's
   * and group's view once (~10 ms at 1,000 chats). Named otherwise, the list is read once; the answers are the same.
   */
  it("builds no engine state, and answers and refuses as before", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ghostly-state-builds-send-"));
    try {
      await openPersistentIndexedDb(join(dir, "db"));
      registerFileBytes("native", async () => new NodeFileBytes(join(dir, "files")), true);
      const { ctx, node } = fake();
      // The engine keeps its services in the order they changed; a state lists them oldest first, with their requests.
      const kept = [
        { id: "notes-2", name: "Notes", target: "http://127.0.0.1:8082", enabled: true, sharedWith: [], createdAt: 3 },
        { id: "web", name: "Web", target: "http://127.0.0.1:8080", enabled: true, sharedWith: [], createdAt: 2 },
        { id: "notes", name: "Notes", target: "http://127.0.0.1:8081", enabled: true, sharedWith: [], createdAt: 1 },
      ];
      Object.assign(node.getState(), { services: [...kept].sort((a, b) => a.createdAt - b.createdAt).map((s) => ({ ...s, requests: 0 })) });
      const sendFile = vi.fn(async (_sent: unknown) => {});
      const sendGroupFile = vi.fn(async (_sent: unknown) => ({ error: null, messageId: "gm_2" }));
      Object.assign(node, {
        services: kept,
        sendFile,
        groupFileCheck: vi.fn(async () => ({ error: null })),
        sendGroupFile,
        setServiceShared: vi.fn(async () => {}), setServiceEnabled: vi.fn(async () => {}), removeService: vi.fn(async () => {}),
        startDeferredChats: vi.fn(async () => {}),
      });
      (ctx as unknown as { hub: unknown }).hub = { onEvent: () => () => {}, onState: () => () => {} };
      const path = join(dir, "a.txt");
      writeFileSync(path, "hello");
      const builds = counting(ctx, node);
      const sent = { name: "a.txt", size: 5, mime: "text/plain" };
      expect(await builds("file.send", { chat: "chat1", path, wait: "none" })).toMatchObject({ answer: { chat: "chat1", messageId: expect.stringMatching(/^me_/), file: sent }, builds: 0 });
      expect(sendFile).toHaveBeenLastCalledWith(expect.objectContaining({ linkId: "chat1", file: expect.objectContaining(sent) }));
      expect(await builds("file.send", { chat: "group:crew", path })).toMatchObject({ answer: { group: "crew", messageId: "gm_2", file: sent }, builds: 0 });
      expect(sendGroupFile).toHaveBeenLastCalledWith(expect.objectContaining({ groupId: "crew" }));
      expect(await builds("service.share", { service: "web", chat: "chat1" })).toEqual({ answer: { service: "web", chat: "chat1", shared: true }, builds: 0 });
      expect(await builds("service.enable", { service: "Web", enabled: false })).toEqual({ answer: { service: "web", enabled: false }, builds: 0 });
      expect(await builds("service.remove", { service: "web" })).toEqual({ answer: { removed: "web" }, builds: 0 });
      // A name two services have: their ids in the order `service list` shows them, as before.
      expect(await builds("service.enable", { service: "NOTES" })).toEqual({
        answer: { code: "not_found", message: 'No service with id "NOTES". "NOTES" is the name of 2 services, notes and notes-2: use one of their ids (ghostly service list)', details: undefined }, builds: 0,
      });
      expect(await builds("service.remove", { service: "nope" })).toEqual({ answer: { code: "not_found", message: 'No service "nope" (ghostly service list)', details: undefined }, builds: 0 });
      // A one-shot's look before any chat starts (`startOnceFound`) reads them alone too.
      node.getState.mockClear();
      await startOnceFound(ctx, "service.enable", { service: "web" });
      await expect(startOnceFound(ctx, "service.remove", { service: "nope" })).rejects.toMatchObject({ code: "not_found" });
      expect(node.getState).not.toHaveBeenCalled();
      // By a name, the list is read once, to find it; nothing by that name is refused as before.
      expect(await builds("file.send", { chat: "Friend 1", path, wait: "none" })).toMatchObject({ answer: { chat: "chat1", file: sent }, builds: 1 });
      expect(await builds("file.send", { chat: "Crew", path })).toMatchObject({ answer: { group: "crew", file: sent }, builds: 1 });
      expect(await builds("file.send", { chat: "Nobody", path })).toEqual({ answer: { code: "not_found", message: 'No chat or group "Nobody" (ghostly chat list, ghostly group list)', details: undefined }, builds: 1 });
      expect(await builds("file.send", { chat: "group:nope", path })).toMatchObject({ answer: { code: "not_found", message: expect.stringContaining("nope") }, builds: 1 });
      expect(await builds("service.share", { service: "web", chat: "Friend 1" })).toEqual({ answer: { service: "web", chat: "chat1", shared: true }, builds: 1 });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("a command reading a setting", () => {
  it("builds no engine state", async () => {
    const { ctx, node } = fake();
    for (const method of ["settings.get", "profile.get"]) await callApi(ctx, method, {});
    expect(node.getSettings).toHaveBeenCalledTimes(2);
    expect(node.getState).not.toHaveBeenCalled();
  });

  it("status show reads whether the profile is online without building the state", async () => {
    const { ctx, node } = fake();
    const own = { status: null, sharePresence: true, presence: "active" };
    Object.assign(node, { getOwnStatus: vi.fn(() => own) });
    Object.assign(node.getSettings(), { online: true });
    expect(await callApi(ctx, "status.get", {})).toMatchObject({ presence: "active" });
    Object.assign(node.getSettings(), { online: false });
    expect(await callApi(ctx, "status.get", {})).toMatchObject({ presence: null });
    expect(node.getState).not.toHaveBeenCalled();
  });
});

describe("a one-shot wallet command waiting for a federation to open", () => {
  /**
   * The wait looks at the federations every 250 ms, for up to 30 s, from the engine's wallets alone (`walletView`): each
   * look built every chat's and group's view once per network (8 a second, up to 240 in one wait, ~38 ms each at 2,000
   * chats), on the thread the federation was opening on.
   */
  it("builds no engine state while it waits", async () => {
    const { ctx, node } = fake();
    (ctx as { mode: string }).mode = "one-shot";
    const federation = { id: "fed1", status: "connecting" };
    const wallet = { wallets: [], offers: [], networks: { testnet: { fedimint: { federations: [federation] } } } };
    Object.assign(node.getState(), { wallet });
    Object.assign(node, { walletView: wallet, options: {} });
    setTimeout(() => { federation.status = "ready"; }, 600);
    node.getState.mockClear();
    expect(await callApi(ctx, "wallet.list", {})).toEqual({ wallets: [], offers: [], withdrawals: [] });
    // The list's answer itself reads the state once, as before; the looks of the wait none.
    expect(node.getState).toHaveBeenCalledTimes(1);
  });
});

describe("a chat command on a chat named by its id", () => {
  /**
   * What they answer (the chat as it is now) or wait on is that chat's view alone, and `payment list --chat` and `chat
   * request` read the engine's payments alone: each built every chat's and group's view once or twice, 30-80 ms at
   * 2,000 chats on a daemon. By its name the list is read once, to find it.
   */
  it("builds no engine state", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ghostly-state-builds-"));
    try {
      const { ctx, node } = fake();
      const listeners = new Set<(s: EngineState) => void>();
      const hub = { onEvent: () => () => {}, onState: (l: (s: EngineState) => void) => { listeners.add(l); return () => listeners.delete(l); }, emit: vi.fn(), wasLive: () => false };
      Object.assign(ctx, { hub, calls: { list: () => [] } });
      Object.assign((ctx as unknown as { runtime: { paths: { dir: string } } }).runtime.paths, { dir });
      const s = node.getState();
      // Two payments of chat1 made in the same millisecond keep the order the list had.
      Object.assign(s.payments, {
        pay2: { id: "pay2", linkId: "chat1", kind: "request", direction: "in", amount: 7, createdAt: 3, state: "pending" },
        pay3: { id: "pay3", linkId: "chat1", kind: "payment", direction: "out", amount: 8, createdAt: 3, state: "done" },
        pay4: { id: "pay4", linkId: "chat1", kind: "payment", direction: "in", amount: 9, createdAt: 2, state: "done" },
      });
      Object.assign(node.chatView("chat1")!, { profile: "paired-chat/1", pairing: { status: "ready", code: "1234 5678" } });
      Object.assign(node, {
        walletView: { networks: {} },
        renameLink: vi.fn(async () => {}),
        setChatTransport: vi.fn(async () => {}),
        setDeliveryMode: vi.fn(async () => {}),
        connect: vi.fn(async () => {}),
        disconnect: vi.fn(),
        confirmPair: vi.fn(async () => {}),
        requestPayment: vi.fn(async () => ({ paymentId: "pay2" })),
        setChatPaymentMethods: vi.fn(async () => {}),
      });
      const builds: Record<string, number> = {};
      const counted = async (label: string, method: string, params: Record<string, unknown>) => {
        node.getState.mockClear();
        const answer = await callApi(ctx, method, params);
        builds[label] = node.getState.mock.calls.length;
        return answer;
      };
      const chat1 = () => s.links.find((l) => l.id === "chat1")!;
      expect(await counted("chat rename", "chat.rename", { chat: "chat1", name: "Pal" })).toEqual(chatJson(chat1()));
      expect(await counted("chat transport", "chat.transport", { chat: "chat1", transport: "auto" })).toEqual(chatDetailsJson(chat1()));
      expect(await counted("chat connect", "chat.connect", { chat: "chat1", timeout: 5 })).toEqual(chatJson(chat1()));
      expect(await counted("chat disconnect", "chat.disconnect", { chat: "chat1" })).toEqual(chatJson(chat1()));
      expect(await counted("chat disconnect --hold 5", "chat.disconnect", { chat: "chat1", hold: 5 })).toMatchObject({ id: "chat1", heldUntil: expect.any(Number) });
      expect(await counted("chat disconnect --hold 0", "chat.disconnect", { chat: "chat1", hold: 0 })).toEqual({ ...chatJson(chat1()), heldUntil: null });
      expect(await counted("chat verify", "chat.verify", { chat: "chat1", code: "1234-5678" })).toEqual(chatJson(chat1()));
      expect(await counted("chat wait --until paired", "chat.wait", { chat: "chat1", until: "paired" })).toEqual(chatJson(chat1()));
      expect(await counted("chat request", "chat.request", { chat: "chat1", amount: 7 })).toEqual({ chat: "chat1", paymentId: "pay2", amount: 7 });
      expect(await counted("chat accept", "chat.accept", { chat: "chat1", method: "cashu" })).toMatchObject({ chat: "chat1" });
      // Newest first; the two of the same millisecond in the order the engine lists them, as before.
      const listed = await counted("payment list --chat", "payment.list", { chat: "chat1" }) as { payments: { id: string }[] };
      expect(listed.payments.map((p) => p.id)).toEqual(["pay2", "pay3", "pay4"]);
      expect(listed).toEqual({ payments: Object.values(s.payments).filter((p) => p.linkId === "chat1").sort((a, b) => b.createdAt - a.createdAt).map((p) => paymentJson(p)) });
      // A wait that is not over at once: the states the engine pushes are read, never one built.
      node.getState.mockClear();
      const live = callApi(ctx, "chat.wait", { chat: "chat2", until: "live", timeout: 5 });
      await new Promise((resolve) => setTimeout(resolve, 0));
      const pushed = { ...s, links: s.links.map((l) => (l.id === "chat2" ? { ...l, textDelivery: "stream", dataLink: "open" } as LinkView : l)) };
      for (const listener of listeners) listener(pushed);
      expect(await live).toMatchObject({ id: "chat2" });
      builds["chat wait --until live"] = node.getState.mock.calls.length;
      expect(Object.entries(builds).filter(([, n]) => n > 0)).toEqual([]);
      expect(node.chatView).toHaveBeenCalledWith("chat1");
      // By its name, the list is read once, to find it.
      expect(await counted("payment list --chat Friend 1", "payment.list", { chat: "Friend 1" })).toEqual(listed);
      expect(await counted("chat rename Friend 1", "chat.rename", { chat: "Friend 1", name: "Pal" })).toMatchObject({ id: "chat1" });
      expect([builds["payment list --chat Friend 1"], builds["chat rename Friend 1"]]).toEqual([1, 1]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("still says a chat removed meanwhile, and a wait for it ends", async () => {
    const { ctx, node } = fake();
    const listeners = new Set<(s: EngineState) => void>();
    Object.assign(ctx, { hub: { onEvent: () => () => {}, onState: (l: (s: EngineState) => void) => { listeners.add(l); return () => listeners.delete(l); }, emit: vi.fn(), wasLive: () => false } });
    const s = node.getState();
    const wait = callApi(ctx, "chat.wait", { chat: "chat2", until: "live", timeout: 5 }).catch((error: unknown) => error);
    await new Promise((resolve) => setTimeout(resolve, 0));
    for (const listener of listeners) listener({ ...s, links: s.links.filter((l) => l.id !== "chat2") });
    expect(await wait).toMatchObject({ code: "not_found", message: "Chat chat2 was removed" });
    // Gone between the change and the answer: `findChat`'s refusal, as before.
    Object.assign(node, { renameLink: vi.fn(async () => { s.links.splice(s.links.findIndex((l) => l.id === "chat2"), 1); }) });
    await expect(callApi(ctx, "chat.rename", { chat: "chat2", name: "Pal" })).rejects.toMatchObject({ code: "not_found", message: 'No chat "chat2" (ghostly chat list)' });
  });
});
