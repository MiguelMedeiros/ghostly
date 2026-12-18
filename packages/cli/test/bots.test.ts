import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type { EngineState, FileTransferView, LinkView } from "@ghostly/browser/shared/types";
import { callApi, type ApiContext } from "../src/api";
import type { GhostlyEvent } from "../src/events";
import type { CliError } from "../src/errors";
import { holdOf, resumeHolds } from "../src/holds";
import { openPersistentIndexedDb } from "../src/runtime/storage";
import { chatViewOf } from "./support/chatView";
// covers: headless.files, headless.typing, headless.chat, headless.api

/**
 * What a bot leans on, over a fake engine: waiting for a file, typing kept alive, and a chat held off its direct
 * link for a while.
 */
beforeAll(async () => {
  await openPersistentIndexedDb(join(mkdtempSync(join(tmpdir(), "ghostly-bots-")), "db"));
});
afterEach(() => { vi.useRealTimers(); });

const link = (id: string, fields: Partial<LinkView> = {}) => ({ id, peerPubKeyZ32: "p" + id, createdAt: 1, lastMessageAt: 0, profile: "paired-chat/1", textDelivery: "stream", dataLink: "open", pairing: { status: "ready" }, runnableTransports: ["webrtc/1"], ...fields }) as unknown as LinkView;

function fake(mode: "daemon" | "one-shot" = "daemon") {
  const events = new Set<(e: GhostlyEvent) => void>();
  const states = new Set<(s: EngineState) => void>();
  const emitted: GhostlyEvent[] = [];
  const s = {
    links: [link("chat-one", { label: "Alice" }), link("chat-two", { peerNick: "Bob" })],
    groups: [], settings: {}, transport: {}, transfers: {} as Record<string, FileTransferView>,
  } as unknown as EngineState;
  const node = {
    chatView: chatViewOf, getState: () => s, getSettings: () => s.settings,
    // The engine's map the state copies (`EngineState.transfers`).
    get transfers() { return new Map(Object.entries(s.transfers)); },
    setTyping: vi.fn(),
    sendMessage: vi.fn(async () => ({ error: null, messageId: "me_1" })),
    getMessages: vi.fn(async () => []),
    fileMessages: vi.fn(async () => []),
    getMessage: vi.fn(async () => undefined),
    fileAction: vi.fn(async () => undefined),
    disconnect: vi.fn(),
    connect: vi.fn(async () => undefined),
    setChatTransport: vi.fn(async ({ linkId, transport }: { linkId: string; transport: string }) => { setLink(linkId, transport === "dht" ? { deliveryMode: "dht", textDelivery: "dht" } : { deliveryMode: "stream" }); }),
    setDeliveryMode: vi.fn(async ({ linkId, mode: m }: { linkId: string; mode: string }) => { setLink(linkId, { deliveryMode: m as never }); }),
    removeLink: vi.fn(({ linkId }: { linkId: string }) => { s.links = s.links.filter((l) => l.id !== linkId); }),
    removalsPending: () => [],
    resumeTurns: { now: vi.fn() },
  };
  const setLink = (linkId: string, fields: Partial<LinkView>) => { s.links = s.links.map((l) => (l.id === linkId ? { ...l, ...fields } : l)); };
  const dir = mkdtempSync(join(tmpdir(), "ghostly-bots-profile-"));
  /** The calls on, as `call.list` shows them. */
  const calls: { call: string; chat: string; state: string; direction?: string }[] = [];
  const ctx = {
    runtime: { server: { node }, paths: { name: "default", dir } },
    calls: { list: () => calls, forgetChat: () => {}, hangup: vi.fn(async (ref: string) => { calls.splice(calls.findIndex((c) => c.call === ref), 1); return {}; }) },
    groupAuto: { get: () => ({ on: false, from: [] }), forgetChat: () => {} },
    hub: {
      onEvent: (l: (e: GhostlyEvent) => void) => { events.add(l); return () => events.delete(l); },
      onState: (l: (s: EngineState) => void) => { states.add(l); return () => states.delete(l); },
      emit: (type: string, id: string, fields: Record<string, unknown> = {}) => { const e = { seq: emitted.length + 1, id, type, at: 1, ...fields }; emitted.push(e); for (const l of events) l(e); return e; },
      lastSeq: 0, replay: () => [],
    },
    mode, version: "test",
  } as unknown as ApiContext;
  const transfer = (id: string, t: FileTransferView) => { s.transfers = { ...s.transfers, [id]: t }; for (const l of states) l(s); };
  const event = (e: Partial<GhostlyEvent>) => { for (const l of events) l({ seq: 0, id: "x", at: 1, type: "x", ...e }); };
  /** A chat's link changes, and the engine says its state changed. */
  const linkChanged = (linkId: string, fields: Partial<LinkView>) => { setLink(linkId, fields); for (const l of states) l(s); };
  return { ctx, node, s, dir, emitted, calls, transfer, event, setLink, linkChanged };
}

describe("file wait", () => {
  it("answers once the file is all here, by its id alone or with its chat", async () => {
    const { ctx, transfer } = fake();
    transfer("chat-one-in-a", { state: "transferring", transferred: 10, size: 100, direction: "in" });
    const waiting = callApi(ctx, "file.wait", { file: "chat-one-in-a", timeout: 5 });
    transfer("chat-one-in-a", { state: "done", transferred: 100, size: 100, direction: "in" });
    expect(await waiting).toEqual({ chat: "chat-one", file: "chat-one-in-a", state: "done", size: 100 });
    expect(await callApi(ctx, "file.wait", { chat: "Alice", file: "chat-one-in-a" })).toMatchObject({ state: "done" });
    await expect(callApi(ctx, "file.wait", { chat: "Bob", file: "chat-one-in-a" })).rejects.toMatchObject({ code: "not_found" });
  });

  it("fails with the transfer's error, and says whether it can be sent again", async () => {
    const { ctx, transfer } = fake();
    transfer("chat-one-out-b", { state: "transferring", transferred: 0, size: 9, direction: "out" });
    const waiting = callApi(ctx, "file.wait", { file: "chat-one-out-b" });
    transfer("chat-one-out-b", { state: "failed", transferred: 3, size: 9, direction: "out", error: "The contact declined it", retry: true });
    await expect(waiting).rejects.toMatchObject({ code: "engine", message: "The contact declined it", details: { file: "chat-one-out-b", chat: "chat-one", retry: true } });
  });

  it("times out with how far it got; an unknown file is not found", async () => {
    const { ctx, transfer } = fake();
    transfer("chat-one-in-c", { state: "transferring", transferred: 40, size: 100, direction: "in", stage: "paused" });
    await expect(callApi(ctx, "file.wait", { file: "chat-one-in-c", timeout: 1 })).rejects.toMatchObject({ code: "timeout", message: "Timed out after 1 s waiting for file chat-one-in-c to arrive (40 of 100 bytes, paused here (file resume))", details: { transferred: 40, size: 100, stage: "paused" } });
    await expect(callApi(ctx, "file.wait", { file: "chat-one-in-nothing" })).rejects.toMatchObject({ code: "not_found" });
    await expect(callApi(ctx, "file.wait", { file: "nochat-in-x" })).rejects.toMatchObject({ code: "not_found" });
  }, 10_000);

  it("file save --wait waits first; the file commands take the file alone", async () => {
    const { ctx, node, transfer } = fake();
    transfer("chat-two-in-d", { state: "transferring", transferred: 0, size: 5, direction: "in", stage: "asking" });
    expect(await callApi(ctx, "file.action", { file: "chat-two-in-d", action: "accept" })).toMatchObject({ chat: "chat-two", action: "accept" });
    expect(node.fileAction).toHaveBeenLastCalledWith({ linkId: "chat-two", fileId: "chat-two-in-d", action: "accept" });
    await expect(callApi(ctx, "file.action", { chat: "Alice", file: "chat-two-in-d", action: "cancel" })).rejects.toMatchObject({ code: "not_found" });
    transfer("chat-two-in-d", { state: "transferring", transferred: 0, size: 5, direction: "in", stage: "queued" });
    // The bytes are not in this fake's store: saving fails after the wait, not before it.
    const saving = callApi(ctx, "file.save", { file: "chat-two-in-d", wait: true, timeout: 5 });
    let settled = false;
    void saving.catch(() => {}).finally(() => { settled = true; });
    await new Promise((r) => setTimeout(r, 50));
    expect(settled).toBe(false);
    transfer("chat-two-in-d", { state: "done", transferred: 5, size: 5, direction: "in" });
    await expect(saving).rejects.toMatchObject({ code: "not_found", message: 'No file "chat-two-in-d" (ghostly file list <chat|group>)' });
  });

  it("a received file that waits for file accept says so at once, whether it waited so from the start or came to", async () => {
    const { ctx, transfer } = fake();
    const confirm = { code: "confirm", message: "The file (40 MB) waits for you to take it: ghostly file accept chat-one-in-e (or file decline)", details: { file: "chat-one-in-e", chat: "chat-one", size: 40_000_000, stage: "asking" } };
    transfer("chat-one-in-e", { state: "transferring", transferred: 0, size: 40_000_000, direction: "in", stage: "asking" });
    const started = Date.now();
    await expect(callApi(ctx, "file.wait", { file: "chat-one-in-e", timeout: 30 })).rejects.toMatchObject(confirm);
    await expect(callApi(ctx, "file.save", { file: "chat-one-in-e", wait: true, timeout: 30 })).rejects.toMatchObject(confirm);
    expect(Date.now() - started).toBeLessThan(5_000);
    // Not there yet when the wait began: the offer reaches this side during it.
    transfer("chat-one-in-f", { state: "transferring", transferred: 0, size: 26_214_401, direction: "in", stage: "waiting" });
    const waiting = callApi(ctx, "file.wait", { file: "chat-one-in-f", timeout: 30 });
    transfer("chat-one-in-f", { state: "transferring", transferred: 0, size: 26_214_401, direction: "in", stage: "asking" });
    await expect(waiting).rejects.toMatchObject({ code: "confirm", message: expect.stringContaining("(26.2 MB) waits for you to take it: ghostly file accept chat-one-in-f") });
    // A file sent from here that waits for the contact's person goes on waiting: only they can take it.
    transfer("chat-one-out-g", { state: "transferring", transferred: 0, size: 40_000_000, direction: "out", stage: "asking" });
    await expect(callApi(ctx, "file.wait", { file: "chat-one-out-g", timeout: 1 })).rejects.toMatchObject({ code: "timeout", message: expect.stringContaining("(0 of 40000000 bytes, waiting for the contact to take it)"), details: { stage: "asking" } });
  }, 10_000);

  it("times out naming where the transfer stands in words, the stage's id in details", async () => {
    const { ctx, transfer } = fake();
    const words = async (t: Partial<FileTransferView>) => {
      transfer("chat-one-in-h", { state: "transferring", transferred: 0, size: 9, direction: "in", ...t });
      return ((await callApi(ctx, "file.wait", { file: "chat-one-in-h", timeout: 1 }).catch((e: CliError) => e)) as CliError).message.replace(/^.*bytes, /, "");
    };
    expect(await words({ stage: "waiting" })).toBe("waiting for a connection to the contact)");
    expect(await words({ stage: "paused", pausedBy: "peer" })).toBe("paused by the contact)");
    expect(await words({ stage: "queued" })).toBe("waiting its turn)");
    expect(await words({ stage: "verifying", transferred: 9 })).toBe("every byte here, checking it)");
  }, 10_000);
});

describe("file list", () => {
  it("says whose decision a file waits for: mine for one received, the contact's for one sent", async () => {
    const { ctx, node, transfer } = fake();
    const message = (id: string, file: string) => ({ id, sender: id.startsWith("me_") ? "me" : "peer", timestamp: 1, file: { id: file, name: "big.bin", size: 40_000_000, mime: "application/octet-stream" } });
    node.fileMessages.mockResolvedValueOnce([message("peer_1", "chat-one-in-i"), message("me_2", "chat-one-out-j"), message("peer_3", "chat-one-in-k")] as never);
    transfer("chat-one-in-i", { state: "transferring", transferred: 0, size: 40_000_000, direction: "in", stage: "asking" });
    transfer("chat-one-out-j", { state: "transferring", transferred: 0, size: 40_000_000, direction: "out", stage: "asking" });
    transfer("chat-one-in-k", { state: "transferring", transferred: 0, size: 40_000_000, direction: "in", stage: "queued" });
    const { files } = await callApi(ctx, "file.list", { chat: "Alice" }) as { files: { transfer: Record<string, unknown> }[] };
    expect(files.map((f) => f.transfer.waitingFor)).toEqual(["me", "contact", undefined]);
    expect(files[0].transfer).toMatchObject({ state: "transferring", stage: "asking", direction: "in" });
  });
});

describe("typing --for", () => {
  it("says it again until the time is up, then says it stopped", async () => {
    vi.useFakeTimers();
    const { ctx, node } = fake();
    const answer = await callApi(ctx, "chat.typing", { chat: "Alice", for: 5 }) as { until: number };
    expect(answer).toMatchObject({ chat: "chat-one", typing: true, live: true });
    expect(answer.until).toBeGreaterThan(Date.now());
    expect(node.setTyping).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(4_600);
    expect(node.setTyping.mock.calls.filter(([a]) => a.typing).length).toBeGreaterThanOrEqual(4);
    vi.advanceTimersByTime(500);
    expect(node.setTyping).toHaveBeenLastCalledWith({ linkId: "chat-one", typing: false });
    const calls = node.setTyping.mock.calls.length;
    vi.advanceTimersByTime(10_000);
    expect(node.setTyping).toHaveBeenCalledTimes(calls);
  });

  it("ends with a message to the chat (sent here or from anywhere) or a stop", async () => {
    vi.useFakeTimers();
    const { ctx, node, event } = fake();
    await callApi(ctx, "chat.typing", { chat: "Alice", for: 60 });
    await callApi(ctx, "chat.send", { chat: "Alice", text: "hi" });
    let calls = node.setTyping.mock.calls.length;
    vi.advanceTimersByTime(10_000);
    expect(node.setTyping).toHaveBeenCalledTimes(calls);

    await callApi(ctx, "chat.typing", { chat: "Alice", for: 60 });
    event({ type: "message.sent", chat: "chat-two" });
    vi.advanceTimersByTime(2_000);
    expect(node.setTyping.mock.calls.length).toBeGreaterThan(calls + 1);
    event({ type: "message.sent", chat: "chat-one" });
    calls = node.setTyping.mock.calls.length;
    vi.advanceTimersByTime(10_000);
    expect(node.setTyping).toHaveBeenCalledTimes(calls);

    await callApi(ctx, "chat.typing", { chat: "Alice", for: 60 });
    await callApi(ctx, "chat.typing", { chat: "Alice", stop: true });
    calls = node.setTyping.mock.calls.length;
    expect(node.setTyping).toHaveBeenLastCalledWith({ linkId: "chat-one", typing: false });
    vi.advanceTimersByTime(10_000);
    expect(node.setTyping).toHaveBeenCalledTimes(calls);
    await expect(callApi(ctx, "chat.typing", { chat: "Alice", for: 5, stop: true })).rejects.toMatchObject({ code: "bad_request" });
    await expect(callApi(ctx, "chat.typing", { chat: "Alice", for: 601 })).rejects.toMatchObject({ code: "bad_request" });
  });

  it("a one-shot stays until the time is up", async () => {
    vi.useFakeTimers();
    const { ctx, node } = fake("one-shot");
    let done = false;
    const typing = callApi(ctx, "chat.typing", { chat: "Alice", for: 2 }).then(() => { done = true; });
    await vi.advanceTimersByTimeAsync(1_000);
    expect(done).toBe(false);
    await vi.advanceTimersByTimeAsync(1_100);
    await typing;
    expect(node.setTyping).toHaveBeenLastCalledWith({ linkId: "chat-one", typing: false });
  });

  // Without a daemon, `--for 600` on a chat whose contact is away held the terminal, and the profile, for 10 minutes
  // with nobody to see it: `typing --stop` and `send` from another shell answered busy.
  // It then answered `typing: true` with an `until` to come and no note: a script believed the contact saw it.
  it("a one-shot whose chat is not live within 15 s stops there, and says it is off and reached nobody", async () => {
    vi.useFakeTimers();
    const { ctx, node, setLink } = fake("one-shot");
    setLink("chat-one", { dataLink: "connecting", textDelivery: "dht" });
    let answer: Record<string, unknown> | undefined;
    const typing = callApi(ctx, "chat.typing", { chat: "Alice", for: 600, kind: "thinking", status: "Working" }).then((a) => { answer = a as Record<string, unknown>; });
    await vi.advanceTimersByTimeAsync(14_900);
    expect(answer).toBeUndefined();
    await vi.advanceTimersByTimeAsync(200);
    await typing;
    expect(answer).toMatchObject({ chat: "chat-one", typing: false, live: false, note: expect.stringMatching(/reached nobody.*ghostly daemon --detach/) });
    expect(answer).not.toHaveProperty("until");
    expect(answer).not.toHaveProperty("kind");
    const calls = node.setTyping.mock.calls.length;
    await vi.advanceTimersByTimeAsync(10_000);
    expect(node.setTyping, "nothing kept on after it").toHaveBeenCalledTimes(calls);
  });

  it("a one-shot --for shorter than the wait that ends before the chat is live says it reached nobody too", async () => {
    vi.useFakeTimers();
    const { ctx, setLink } = fake("one-shot");
    setLink("chat-one", { dataLink: "connecting", textDelivery: "dht" });
    let answer: Record<string, unknown> | undefined;
    const typing = callApi(ctx, "chat.typing", { chat: "Alice", for: 3 }).then((a) => { answer = a as Record<string, unknown>; });
    await vi.advanceTimersByTimeAsync(3_100);
    await typing;
    expect(answer).toMatchObject({ typing: false, live: false, note: expect.stringContaining("reached nobody") });
    expect(answer).not.toHaveProperty("until");
  });

  it("a one-shot whose chat comes live within 15 s stays the whole time", async () => {
    vi.useFakeTimers();
    const { ctx, setLink, linkChanged } = fake("one-shot");
    setLink("chat-one", { dataLink: "connecting", textDelivery: "dht" });
    let answer: { live?: boolean } | undefined;
    const typing = callApi(ctx, "chat.typing", { chat: "Alice", for: 30 }).then((a) => { answer = a as { live: boolean }; });
    await vi.advanceTimersByTimeAsync(3_000);
    linkChanged("chat-one", { dataLink: "open", textDelivery: "stream" });
    await vi.advanceTimersByTimeAsync(26_900);
    expect(answer).toBeUndefined();
    await vi.advanceTimersByTimeAsync(200);
    await typing;
    expect(answer).toMatchObject({ typing: true, live: true });
    expect(answer).not.toHaveProperty("note");
  });
});

describe("chat disconnect --hold", () => {
  it("puts the chat on DHT only for that long, keeps it in the profile folder, and chat connect ends it", async () => {
    const { ctx, node, dir, emitted } = fake();
    const held = await callApi(ctx, "chat.disconnect", { chat: "Alice", hold: 30 }) as { heldUntil: number };
    expect(node.setChatTransport).toHaveBeenCalledWith({ linkId: "chat-one", transport: "dht" });
    expect(held.heldUntil).toBeGreaterThan(Date.now() + 29 * 60_000);
    expect(JSON.parse(readFileSync(join(dir, "holds.json"), "utf8"))["chat-one"].until).toBe(held.heldUntil);
    expect(await callApi(ctx, "chat.get", { chat: "Alice" })).toMatchObject({ heldUntil: held.heldUntil, deliveryMode: "dht" });
    // Again: from now, with no second switch.
    await callApi(ctx, "chat.disconnect", { chat: "Alice", hold: 60 });
    expect(node.setChatTransport).toHaveBeenCalledTimes(1);
    await callApi(ctx, "chat.connect", { chat: "Alice" });
    expect(node.setDeliveryMode).toHaveBeenCalledWith({ linkId: "chat-one", mode: "stream" });
    expect(node.connect).toHaveBeenCalled();
    expect(await callApi(ctx, "chat.get", { chat: "Alice" })).toMatchObject({ heldUntil: null, deliveryMode: "stream" });
    expect(emitted.map((e) => [e.type, e.reason ?? null])).toEqual([["chat.held", null], ["chat.held", null], ["chat.released", "connect"]]);
    // Without --hold, disconnect is what it was.
    await callApi(ctx, "chat.disconnect", { chat: "Bob" });
    expect(node.disconnect).toHaveBeenCalledWith({ linkId: "chat-two" });
  });

  it("never takes back a DHT only the chat chose itself; --hold 0 ends a hold now", async () => {
    const { ctx, node, setLink, emitted } = fake();
    setLink("chat-two", { deliveryMode: "dht" });
    await expect(callApi(ctx, "chat.disconnect", { chat: "Bob", hold: 5 })).rejects.toMatchObject({ code: "refused" });
    await expect(callApi(ctx, "chat.connect", { chat: "Bob" })).rejects.toMatchObject({ code: "refused", details: { reason: "dht-only" } });
    expect(node.setDeliveryMode).not.toHaveBeenCalled();
    await callApi(ctx, "chat.disconnect", { chat: "Alice", hold: 5 });
    await callApi(ctx, "chat.disconnect", { chat: "Alice", hold: 0 });
    expect(node.setDeliveryMode).toHaveBeenCalledWith({ linkId: "chat-one", mode: "stream" });
    expect(emitted.at(-1)).toMatchObject({ type: "chat.released", chat: "chat-one", reason: "lifted" });
    await expect(callApi(ctx, "chat.disconnect", { chat: "Alice", hold: 10_081 })).rejects.toMatchObject({ code: "bad_request" });
  });

  // Held mid-call, the call talked on over its own connection while its signals had no way across: one side's hang-up
  // never reached the other, whose call ended only when its media stalled out 16 s later, as failed.
  it("is refused while a call is on in the chat, which stays live; another chat is held", async () => {
    const { ctx, node, calls, dir, emitted } = fake();
    calls.push({ call: "c1", chat: "chat-one", state: "connected" });
    const refused = await callApi(ctx, "chat.disconnect", { chat: "Alice", hold: 1 }).then(() => undefined, (error: unknown) => error as CliError);
    expect(refused).toMatchObject({ code: "busy", details: { call: "c1" } });
    expect(refused?.message).toMatch(/^A call is on in this chat: hang it up first \(ghostly call hangup chat-one\)/);
    expect(node.setChatTransport).not.toHaveBeenCalled();
    expect(existsSync(join(dir, "holds.json"))).toBe(false);
    expect(emitted).toEqual([]);
    // Without --hold the chat reconnects at once, and a signal the session could not carry goes on the next one.
    await callApi(ctx, "chat.disconnect", { chat: "Alice" });
    expect(node.disconnect).toHaveBeenCalledWith({ linkId: "chat-one" });
    await callApi(ctx, "chat.disconnect", { chat: "Bob", hold: 1 });
    expect(node.setChatTransport).toHaveBeenCalledWith({ linkId: "chat-two", transport: "dht" });
    calls.length = 0;
    await callApi(ctx, "chat.disconnect", { chat: "Alice", hold: 1 });
    expect(node.setChatTransport).toHaveBeenCalledWith({ linkId: "chat-one", transport: "dht" });
  });

  // `chat transport dht` is the switch a hold makes, with the same lost hang-up: refused the same way mid-call.
  it("chat transport dht is refused while a call is on in the chat; another transport or chat is not", async () => {
    const { ctx, node, calls } = fake();
    calls.push({ call: "c1", chat: "chat-one", state: "connected" });
    const refused = await callApi(ctx, "chat.transport", { chat: "Alice", transport: "dht" }).then(() => undefined, (error: unknown) => error as CliError);
    expect(refused).toMatchObject({ code: "busy", details: { call: "c1" } });
    expect(refused?.message).toMatch(/^A call is on in this chat: hang it up first \(ghostly call hangup chat-one\)/);
    expect(node.setChatTransport).not.toHaveBeenCalled();
    await callApi(ctx, "chat.transport", { chat: "Alice", transport: "iroh" });
    expect(node.setChatTransport).toHaveBeenCalledWith({ linkId: "chat-one", transport: "iroh/1" });
    await callApi(ctx, "chat.transport", { chat: "Bob", transport: "dht" });
    expect(node.setChatTransport).toHaveBeenCalledWith({ linkId: "chat-two", transport: "dht" });
    calls.length = 0;
    await callApi(ctx, "chat.transport", { chat: "Alice", transport: "dht" });
    expect(node.setChatTransport).toHaveBeenCalledWith({ linkId: "chat-one", transport: "dht" });
  });

  // Removed mid-call, the chat was gone and its call talked on (sound both ways, `call list` naming a chat `chat show`
  // could not find); a hang-up then had no chat to cross, and the contact's call ended only when its media stalled out.
  it("chat remove is refused while a call is on in the chat, which stays; another chat is removed", async () => {
    const { ctx, node, calls } = fake();
    calls.push({ call: "c1", chat: "chat-one", state: "connected" });
    await expect(callApi(ctx, "chat.remove", { chat: "Alice" })).rejects.toMatchObject({ code: "confirm" });
    const refused = await callApi(ctx, "chat.remove", { chat: "Alice", yes: true }).then(() => undefined, (error: unknown) => error as CliError);
    expect(refused).toMatchObject({ code: "busy", details: { call: "c1" } });
    expect(refused?.message).toBe("A call is on in this chat: hang it up first (ghostly call hangup chat-one), then remove the chat");
    expect(node.removeLink).not.toHaveBeenCalled();
    expect(await callApi(ctx, "chat.remove", { chat: "Bob", yes: true })).toEqual({ removed: "chat-two" });
    calls.length = 0;
    expect(await callApi(ctx, "chat.remove", { chat: "Alice", yes: true })).toEqual({ removed: "chat-one" });
    expect(node.removeLink).toHaveBeenCalledWith({ linkId: "chat-one" });
  });

  // A contact who called again as soon as their call was declined kept the chat from ever being removed: `call hangup`,
  // then `chat remove`, met their next call in between. A call that only rings in is declined, and the chat goes.
  it("chat remove and engine removeLink decline a call that only rings in the chat, then remove it", async () => {
    const { ctx, node, calls } = fake();
    // A call this side placed that still rings out is on: refused, as a connected one is.
    calls.push({ call: "c0", chat: "chat-one", state: "ringing", direction: "out" });
    await expect(callApi(ctx, "chat.remove", { chat: "Alice", yes: true })).rejects.toMatchObject({ code: "busy", details: { call: "c0" } });
    expect(ctx.calls.hangup).not.toHaveBeenCalled();
    expect(node.removeLink).not.toHaveBeenCalled();
    calls.length = 0;

    calls.push({ call: "c1", chat: "chat-one", state: "ringing", direction: "in" });
    expect(await callApi(ctx, "chat.remove", { chat: "Alice", yes: true })).toEqual({ removed: "chat-one" });
    expect(ctx.calls.hangup).toHaveBeenCalledWith("c1");
    expect(node.removeLink).toHaveBeenCalledWith({ linkId: "chat-one" });

    calls.push({ call: "c2", chat: "chat-two", state: "ringing", direction: "in" });
    await callApi(ctx, "engine.call", { method: "removeLink", params: { linkId: "chat-two" }, yes: true });
    expect(ctx.calls.hangup).toHaveBeenCalledWith("c2");
    expect(node.removeLink).toHaveBeenCalledWith({ linkId: "chat-two" });
  });

  // The same contact kept the chat on its direct link, too: DHT only and a hold were refused while their call rang in.
  // A call that only rings in is declined, while the live link is there for the decline to cross, and the chat goes to
  // the DHT; a call this side placed still refuses.
  it("chat transport dht, disconnect --hold and the raw DHT only calls decline a call that only rings in, then go through", async () => {
    const { ctx, node, calls } = fake();
    calls.push({ call: "c0", chat: "chat-one", state: "ringing", direction: "out" });
    await expect(callApi(ctx, "chat.transport", { chat: "Alice", transport: "dht" })).rejects.toMatchObject({ code: "busy", details: { call: "c0" } });
    await expect(callApi(ctx, "chat.disconnect", { chat: "Alice", hold: 1 })).rejects.toMatchObject({ code: "busy", details: { call: "c0" } });
    expect(ctx.calls.hangup).not.toHaveBeenCalled();
    expect(node.setChatTransport).not.toHaveBeenCalled();
    calls.length = 0;

    const declinedFirst = (ref: string, then: { mock: { invocationCallOrder: number[] } }) => {
      expect(ctx.calls.hangup).toHaveBeenCalledWith(ref);
      const declined = vi.mocked(ctx.calls.hangup).mock.invocationCallOrder.at(-1)!;
      expect(declined).toBeLessThan(then.mock.invocationCallOrder.at(-1)!);
    };
    calls.push({ call: "c1", chat: "chat-one", state: "ringing", direction: "in" });
    await callApi(ctx, "chat.transport", { chat: "Alice", transport: "dht" });
    expect(node.setChatTransport).toHaveBeenCalledWith({ linkId: "chat-one", transport: "dht" });
    declinedFirst("c1", node.setChatTransport);

    calls.push({ call: "c2", chat: "chat-two", state: "ringing", direction: "in" });
    await callApi(ctx, "chat.disconnect", { chat: "Bob", hold: 1 });
    expect(node.setChatTransport).toHaveBeenCalledWith({ linkId: "chat-two", transport: "dht" });
    declinedFirst("c2", node.setChatTransport);

    calls.push({ call: "c3", chat: "chat-one", state: "ringing", direction: "in" });
    await callApi(ctx, "engine.call", { method: "setChatTransport", params: { linkId: "chat-one", transport: "dht" }, yes: true });
    declinedFirst("c3", node.setChatTransport);
    calls.push({ call: "c4", chat: "chat-one", state: "ringing", direction: "in" });
    await callApi(ctx, "engine.call", { method: "setDeliveryMode", params: { linkId: "chat-one", mode: "dht" }, yes: true });
    expect(node.setDeliveryMode).toHaveBeenCalledWith({ linkId: "chat-one", mode: "dht" });
    declinedFirst("c4", node.setDeliveryMode);
    expect(calls).toEqual([]);
  });

  // `engine removeLink`, `setChatTransport dht` and `setDeliveryMode dht` are the same switches, refused the same way.
  it("the raw engine calls that remove the chat or put it on DHT only are refused while a call is on in it", async () => {
    const { ctx, node, calls } = fake();
    calls.push({ call: "c1", chat: "chat-one", state: "connected" });
    const raw = (method: string, params: Record<string, unknown>) => callApi(ctx, "engine.call", { method, params, yes: true });
    for (const [method, params, then] of [
      ["removeLink", { linkId: "chat-one" }, "remove the chat"],
      ["setChatTransport", { linkId: "chat-one", transport: "dht" }, "put the chat on DHT only"],
      ["setDeliveryMode", { linkId: "chat-one", mode: "dht" }, "put the chat on DHT only"],
    ] as const) {
      const refused = await raw(method, params).then(() => undefined, (error: unknown) => error as CliError);
      expect(refused, method).toMatchObject({ code: "busy", details: { call: "c1" } });
      expect(refused?.message).toBe(`A call is on in this chat: hang it up first (ghostly call hangup chat-one), then ${then}`);
    }
    expect(node.removeLink).not.toHaveBeenCalled();
    expect(node.setChatTransport).not.toHaveBeenCalled();
    expect(node.setDeliveryMode).not.toHaveBeenCalled();
    // Back on the live link, another chat, or no call: they go through.
    await raw("setDeliveryMode", { linkId: "chat-one", mode: "stream" });
    expect(node.setDeliveryMode).toHaveBeenCalledWith({ linkId: "chat-one", mode: "stream" });
    await raw("setChatTransport", { linkId: "chat-two", transport: "dht" });
    expect(node.setChatTransport).toHaveBeenCalledWith({ linkId: "chat-two", transport: "dht" });
    calls.length = 0;
    await raw("removeLink", { linkId: "chat-one" });
    expect(node.removeLink).toHaveBeenCalledWith({ linkId: "chat-one" });
  });

  // `engine clearProfileData` removes every chat at once: mid-call, the call's hang-up had no chat left to cross either.
  it("engine clearProfileData is refused while a call is on in any chat, and clears once it is hung up", async () => {
    const { ctx, node, calls } = fake("one-shot");
    const clearProfileData = vi.fn(async () => undefined);
    Object.assign(node, { clearProfileData });
    calls.push({ call: "c1", chat: "chat-two", state: "connected" });
    const refused = await callApi(ctx, "engine.call", { method: "clearProfileData", yes: true }).then(() => undefined, (error: unknown) => error as CliError);
    expect(refused).toMatchObject({ code: "busy", details: { call: "c1" } });
    expect(refused?.message).toBe("A call is on in a chat: hang it up first (ghostly call hangup chat-two), then clear the profile");
    expect(clearProfileData).not.toHaveBeenCalled();
    calls.length = 0;
    expect(await callApi(ctx, "engine.call", { method: "clearProfileData", yes: true })).toEqual({ cleared: { chats: 2, groups: 0 } });
    expect(clearProfileData).toHaveBeenCalledOnce();
  });

  // The engine refused it as `engine`, "Both peers must choose a live method first", though this side had: a bot retried.
  it("chat connect on a chat the contact keeps on DHT only is refused, naming the contact's choice", async () => {
    const { ctx, node, setLink } = fake();
    setLink("chat-two", { deliveryMode: "stream", dhtDelivery: { mode: "stream", peerMode: "dht", authenticated: true, maxTextBytes: 256 } });
    const refused = await callApi(ctx, "chat.connect", { chat: "Bob" }).then(() => undefined, (error: unknown) => error as CliError);
    expect(refused).toMatchObject({ code: "refused", details: { reason: "peer-dht-only" } });
    expect(refused?.message).toMatch(/^Your contact keeps this chat on DHT only/);
    expect(node.connect).not.toHaveBeenCalled();
    // A hold of this side's ends first; the contact's choice still keeps the chat off its live link.
    await callApi(ctx, "chat.disconnect", { chat: "Bob", hold: 5 });
    await expect(callApi(ctx, "chat.connect", { chat: "Bob" })).rejects.toMatchObject({ details: { reason: "peer-dht-only" } });
    expect(await callApi(ctx, "chat.get", { chat: "Bob" })).toMatchObject({ heldUntil: null, deliveryMode: "stream" });
    setLink("chat-two", { dhtDelivery: { mode: "stream", peerMode: "stream", authenticated: true, maxTextBytes: 256 } });
    await callApi(ctx, "chat.connect", { chat: "Bob" });
    expect(node.connect).toHaveBeenCalledWith({ linkId: "chat-two" });
  });

  // The check ran before the dial only: the contact's choice, read from the DHT while the dial waited (up to 30 s
  // later), ended it as `engine`, the line the refusal above replaced.
  it("chat connect whose contact's DHT only is learned while it dials is refused the same way", async () => {
    const { ctx, node, setLink } = fake();
    node.connect.mockImplementationOnce(async () => {
      setLink("chat-two", { dhtDelivery: { mode: "stream", peerMode: "dht", authenticated: true, maxTextBytes: 256 } });
      throw new Error("DHT-only delivery does not open a live connection. Both peers must choose a live method first.");
    });
    const refused = await callApi(ctx, "chat.connect", { chat: "Bob" }).then(() => undefined, (error: unknown) => error as CliError);
    expect(refused).toMatchObject({ code: "refused", details: { reason: "peer-dht-only" } });
    expect(refused?.message).toMatch(/^Your contact keeps this chat on DHT only/);
    // Any other failure is still the engine's.
    node.connect.mockRejectedValueOnce(new Error("Link is closed"));
    setLink("chat-two", { dhtDelivery: { mode: "stream", peerMode: "stream", authenticated: true, maxTextBytes: 256 } });
    await expect(callApi(ctx, "chat.connect", { chat: "Bob" })).rejects.toMatchObject({ message: "Link is closed" });
  });

  // It waited its whole --timeout (a bot's up to a day) and said only "Timed out after N s waiting for chat <id> to be
  // live", exit 4, read as a slow network, while the chat could never go live and `chat connect` refused it at once.
  it("chat wait --until live on a chat on DHT only on this side is refused at once, as chat connect refuses it; the contact's choice and a hold are waited for", async () => {
    const { ctx, setLink } = fake();
    const failure = (chat: string, until?: string, timeout = 1) => callApi(ctx, "chat.wait", { chat, timeout, ...(until && { until }) }).then(() => undefined, (error: unknown) => error as CliError);
    setLink("chat-two", { deliveryMode: "dht", textDelivery: "dht" });
    const from = Date.now();
    expect(await failure("Bob", undefined, 30)).toMatchObject({ code: "refused", message: "This chat is on DHT only on this side: choose a live method first (chat transport auto)", details: { reason: "dht-only" } });
    expect(Date.now() - from).toBeLessThan(1000);
    // The contact's choice is their last word on the DHT: one taken back may not be read yet, so the wait goes on, and
    // its timeout says why.
    setLink("chat-two", { deliveryMode: "stream", textDelivery: "dht", dhtDelivery: { mode: "stream", peerMode: "dht", authenticated: true, maxTextBytes: 256 } });
    const theirs = await failure("Bob", "live");
    expect(theirs).toMatchObject({ code: "timeout", message: "Timed out after 1 s waiting for chat Bob to be live. Your contact keeps this chat on DHT only: it goes live once they choose a live method. Short texts still go on the DHT" });
    expect(theirs?.details).toBeUndefined();
    // Other states are not about a live session: a DHT only chat carries text, or waits for it as before.
    expect(await callApi(ctx, "chat.wait", { chat: "Bob", until: "text", timeout: 1 })).toMatchObject({ id: "chat-two" });
    // A hold of this side's ends by itself: waited for, its timeout said with when it ends and what ends it now.
    await callApi(ctx, "chat.disconnect", { chat: "Alice", hold: 30 });
    const held = await failure("Alice");
    expect(held).toMatchObject({ code: "timeout" });
    // The hold's end carries its day when it is not today: a run from 23:30 crosses midnight.
    expect(held?.message).toMatch(/^Timed out after 1 s waiting for chat Alice to be live\. This chat is held on the DHT only until (\d{4}-\d\d-\d\d )?\d\d:\d\d: it goes live then, or now with ghostly chat connect Alice$/);
    expect(held?.details).toBeUndefined();
    // Off DHT only: the usual words, the chat as given.
    setLink("chat-two", { dhtDelivery: { mode: "stream", peerMode: "stream", authenticated: true, maxTextBytes: 256 } });
    expect(await failure("Bob")).toMatchObject({ code: "timeout", message: "Timed out after 1 s waiting for chat Bob to be live" });
    setLink("chat-two", { deliveryMode: "dht", textDelivery: "unavailable" });
    expect(await failure("Bob", "text")).toMatchObject({ code: "timeout", message: "Timed out after 1 s waiting for chat Bob to carry text" });
  });

  it("chat wait --until live on a chat this side turns DHT only while it waits is refused then; a contact's or a hold's chat that goes live answers", async () => {
    const { ctx, linkChanged } = fake();
    const from = Date.now();
    const waiting = callApi(ctx, "chat.wait", { chat: "Bob", timeout: 5 }).then(() => undefined, (error: unknown) => error as CliError);
    await new Promise((r) => setTimeout(r, 20));
    linkChanged("chat-two", { deliveryMode: "dht", textDelivery: "dht" });
    expect(await waiting).toMatchObject({ code: "refused", details: { reason: "dht-only" } });
    expect(Date.now() - from).toBeLessThan(1000);
    // Both sides back on `auto`, the contact's word not read yet: the wait answers once it comes and the chat is live.
    linkChanged("chat-two", { deliveryMode: "stream", dhtDelivery: { mode: "stream", peerMode: "dht", authenticated: true, maxTextBytes: 256 } });
    const back = callApi(ctx, "chat.wait", { chat: "Bob", timeout: 5 });
    await new Promise((r) => setTimeout(r, 20));
    linkChanged("chat-two", { textDelivery: "stream", dhtDelivery: { mode: "stream", peerMode: "stream", authenticated: true, maxTextBytes: 256 }, pairing: { status: "ready", transport: "iroh/1" } as LinkView["pairing"] });
    expect(await back).toMatchObject({ id: "chat-two", live: true });
    // A hold is not refused: the chat goes live when it ends.
    await callApi(ctx, "chat.disconnect", { chat: "Alice", hold: 30 });
    const live = callApi(ctx, "chat.wait", { chat: "Alice", timeout: 5 });
    await new Promise((r) => setTimeout(r, 20));
    linkChanged("chat-one", { deliveryMode: "stream", textDelivery: "stream", pairing: { status: "ready", transport: "iroh/1" } as LinkView["pairing"] });
    expect(await live).toMatchObject({ id: "chat-one", live: true });
  });

  // A hold is no choice of this side's: it said "on DHT only on this side: choose a live method first (chat transport
  // auto)", and that only lifted the hold while the contact's choice kept the chat off its live link.
  it("chat wait --until live on a held chat the contact keeps on DHT only names the contact's choice", async () => {
    const { ctx, setLink } = fake();
    await callApi(ctx, "chat.disconnect", { chat: "Bob", hold: 30 });
    setLink("chat-two", { dhtDelivery: { mode: "dht", peerMode: "dht", authenticated: true, maxTextBytes: 256 } });
    const failed = await callApi(ctx, "chat.wait", { chat: "Bob", timeout: 1 }).then(() => undefined, (error: unknown) => error as CliError);
    expect(failed?.code).toBe("timeout");
    expect(failed?.message).toBe("Timed out after 1 s waiting for chat Bob to be live. Your contact keeps this chat on DHT only: it goes live once they choose a live method. Short texts still go on the DHT");
  });

  // A `chat transport dht` chosen during a hold was taken back when the hold's time was up, and one that left DHT
  // only kept `heldUntil` in `chat show` while the chat was live, then said it was released when nothing was held.
  it("ends when the chat's transport is chosen meanwhile, and leaves that choice as it is", async () => {
    vi.useFakeTimers();
    const { ctx, node, dir, emitted } = fake();
    await callApi(ctx, "chat.disconnect", { chat: "Alice", hold: 5 });
    await callApi(ctx, "chat.transport", { chat: "Alice", transport: "dht" });
    expect(await callApi(ctx, "chat.get", { chat: "Alice" })).toMatchObject({ heldUntil: null, deliveryMode: "dht" });
    expect(emitted.at(-1)).toMatchObject({ type: "chat.released", chat: "chat-one", reason: "lifted" });
    expect(JSON.parse(readFileSync(join(dir, "holds.json"), "utf8"))).toEqual({});
    await vi.advanceTimersByTimeAsync(6 * 60_000);
    expect(node.setDeliveryMode).not.toHaveBeenCalled();
    expect(await callApi(ctx, "chat.get", { chat: "Alice" })).toMatchObject({ deliveryMode: "dht" });

    await callApi(ctx, "chat.disconnect", { chat: "Bob", hold: 5 });
    await callApi(ctx, "chat.transport", { chat: "Bob", transport: "auto" });
    expect(await callApi(ctx, "chat.get", { chat: "Bob" })).toMatchObject({ heldUntil: null, deliveryMode: "stream" });
    const released = emitted.length;
    await vi.advanceTimersByTimeAsync(6 * 60_000);
    expect(emitted.length, "no second release when the time is up").toBe(released);
    expect(node.setDeliveryMode).not.toHaveBeenCalled();
  });

  it("ends by itself when the time is up, also after a restart", async () => {
    const first = fake();
    await callApi(first.ctx, "chat.disconnect", { chat: "Alice", hold: 1 });
    // The daemon went away; the next start finds a hold whose time is up.
    const holds = join(first.dir, "holds.json");
    writeFileSync(holds, JSON.stringify({ "chat-one": { until: Date.now() - 1, since: 1 } }));
    const second = fake();
    (second.ctx.runtime.paths as { dir: string }).dir = first.dir;
    second.setLink("chat-one", { deliveryMode: "dht" });
    resumeHolds(second.ctx);
    await vi.waitFor(() => expect(second.node.setDeliveryMode).toHaveBeenCalledWith({ linkId: "chat-one", mode: "stream" }));
    await vi.waitFor(() => expect(JSON.parse(readFileSync(holds, "utf8"))).toEqual({}));
    expect(second.emitted.at(-1)).toMatchObject({ type: "chat.released", reason: "expired" });
    expect(existsSync(holds)).toBe(true);
  });

  // Each hold read holds.json before its engine call and wrote that copy back after it: five at once on a daemon kept
  // one, and the four others stayed on DHT only for good (no record, so neither the timer nor --hold 0 took them back).
  it("five chats held at once keep every hold, and each comes back when its time is up", async () => {
    vi.useFakeTimers();
    const { ctx, node, s, dir, setLink } = fake();
    s.links = ["a", "b", "c", "d", "e"].map((n) => link(`chat-${n}`, { label: n }));
    // The engine's switch takes a turn of the event loop, as its store's write does.
    node.setChatTransport.mockImplementation(async ({ linkId }) => {
      await new Promise((r) => setTimeout(r, 5));
      setLink(linkId, { deliveryMode: "dht", textDelivery: "dht" });
    });
    const held = Promise.all(s.links.map((l, i) => callApi(ctx, "chat.disconnect", { chat: l.id, hold: 1 + i }) as Promise<{ heldUntil: number }>));
    await vi.advanceTimersByTimeAsync(10);
    const answers = await held;
    const file = () => JSON.parse(readFileSync(join(dir, "holds.json"), "utf8")) as Record<string, { until: number }>;
    expect(Object.keys(file()).sort()).toEqual(["chat-a", "chat-b", "chat-c", "chat-d", "chat-e"]);
    for (const [i, l] of s.links.entries()) {
      expect(file()[l.id].until).toBe(answers[i].heldUntil);
      expect(await callApi(ctx, "chat.get", { chat: l.id })).toMatchObject({ heldUntil: answers[i].heldUntil, deliveryMode: "dht" });
    }
    await vi.advanceTimersByTimeAsync(6 * 60_000);
    expect(file()).toEqual({});
    expect(node.setDeliveryMode.mock.calls.map(([p]) => p.linkId).sort()).toEqual(["chat-a", "chat-b", "chat-c", "chat-d", "chat-e"]);
    expect(s.links.map((l) => l.deliveryMode)).toEqual(["stream", "stream", "stream", "stream", "stream"]);
  });

  it("a hold that ends while another chat is being held stays ended", async () => {
    vi.useFakeTimers();
    const { ctx, node, dir, emitted, setLink } = fake();
    await callApi(ctx, "chat.disconnect", { chat: "Alice", hold: 1 });
    // Bob's switch is still under way when Alice's time is up, and her release writes the file.
    let switched!: () => void;
    node.setChatTransport.mockImplementationOnce(async ({ linkId }) => {
      await new Promise<void>((r) => { switched = r; });
      setLink(linkId, { deliveryMode: "dht", textDelivery: "dht" });
    });
    const bob = callApi(ctx, "chat.disconnect", { chat: "Bob", hold: 30 }) as Promise<{ heldUntil: number }>;
    await vi.advanceTimersByTimeAsync(61_000);
    expect(emitted.at(-1)).toMatchObject({ type: "chat.released", chat: "chat-one", reason: "expired" });
    switched();
    const { heldUntil } = await bob;
    expect(JSON.parse(readFileSync(join(dir, "holds.json"), "utf8"))).toEqual({ "chat-two": { until: heldUntil, since: expect.any(Number) } });
    expect(await callApi(ctx, "chat.get", { chat: "Alice" })).toMatchObject({ heldUntil: null, deliveryMode: "stream" });
    // Nothing takes Alice back to DHT only later, and her release is said once.
    await vi.advanceTimersByTimeAsync(60_000);
    expect(emitted.filter((e) => e.type === "chat.released")).toHaveLength(1);
  });

  // A removed chat's hold stayed in the folder until its time was up: a backup carried it, a chat joined again from the
  // same invite showed its heldUntil, and its end said chat.released for a chat that was gone.
  it("goes with its chat when the chat is removed, with no release said", async () => {
    vi.useFakeTimers();
    const { ctx, node, dir, emitted } = fake();
    await callApi(ctx, "chat.disconnect", { chat: "Alice", hold: 5 });
    await callApi(ctx, "chat.disconnect", { chat: "Bob", hold: 5 });
    expect(await callApi(ctx, "chat.remove", { chat: "Alice", yes: true })).toEqual({ removed: "chat-one" });
    expect(Object.keys(JSON.parse(readFileSync(join(dir, "holds.json"), "utf8")) as object)).toEqual(["chat-two"]);
    expect(holdOf(ctx, "chat-one")).toBeNull();
    // Bob's hold runs on and ends on time; Alice's end is never said.
    await vi.advanceTimersByTimeAsync(6 * 60_000);
    expect(JSON.parse(readFileSync(join(dir, "holds.json"), "utf8"))).toEqual({});
    expect(emitted.map((e) => [e.type, e.chat])).toEqual([["chat.held", "chat-one"], ["chat.held", "chat-two"], ["chat.released", "chat-two"]]);
    expect(node.setDeliveryMode).toHaveBeenCalledTimes(1);
    expect(node.setDeliveryMode).toHaveBeenCalledWith({ linkId: "chat-two", mode: "stream" });
  });

  // The engine's own calls on the socket (`ghostly engine removeLink|setChatTransport|setDeliveryMode`) left the hold as
  // it was: a removed chat's end said chat.released for a chat that was gone, and a DHT only chosen meanwhile was taken
  // back to the live link when the hold's time was up.
  it("goes with its chat removed by the engine's own call, with no release said", async () => {
    vi.useFakeTimers();
    const { ctx, dir, emitted } = fake();
    await callApi(ctx, "chat.disconnect", { chat: "Alice", hold: 5 });
    await callApi(ctx, "engine.call", { method: "removeLink", params: { linkId: "chat-one" }, yes: true });
    expect(JSON.parse(readFileSync(join(dir, "holds.json"), "utf8"))).toEqual({});
    await vi.advanceTimersByTimeAsync(6 * 60_000);
    expect(emitted.map((e) => [e.type, e.chat])).toEqual([["chat.held", "chat-one"]]);
  });

  it("ends when the engine's own call chooses the chat's transport, which stays as chosen", async () => {
    vi.useFakeTimers();
    const { ctx, node, dir, emitted } = fake();
    await callApi(ctx, "chat.disconnect", { chat: "Alice", hold: 5 });
    await callApi(ctx, "chat.disconnect", { chat: "Bob", hold: 5 });
    await callApi(ctx, "engine.call", { method: "setChatTransport", params: { linkId: "chat-one", transport: "dht" } });
    await callApi(ctx, "engine.call", { method: "setDeliveryMode", params: { linkId: "chat-two", mode: "dht" } });
    expect(JSON.parse(readFileSync(join(dir, "holds.json"), "utf8"))).toEqual({});
    expect(emitted.filter((e) => e.type === "chat.released").map((e) => [e.chat, e.reason])).toEqual([["chat-one", "lifted"], ["chat-two", "lifted"]]);
    await vi.advanceTimersByTimeAsync(6 * 60_000);
    expect(node.setDeliveryMode).toHaveBeenCalledTimes(1);
    expect(await callApi(ctx, "chat.get", { chat: "Alice" })).toMatchObject({ heldUntil: null, deliveryMode: "dht" });
    expect(await callApi(ctx, "chat.get", { chat: "Bob" })).toMatchObject({ heldUntil: null, deliveryMode: "dht" });
  });

  // A one-shot that only read (`chat show`, `chat list`, `status`) opens no chat, and the engine refuses to switch one
  // it has not opened: each said on stderr that the hold "could not end: Delivery method unavailable." and `chat show`
  // still gave its past `heldUntil`, until a command that opened the chat ran.
  it("whose time is up in a run that has not opened the chat reports no hold, says nothing, and ends once the chat opens", async () => {
    vi.useFakeTimers();
    const first = fake();
    await callApi(first.ctx, "chat.disconnect", { chat: "Alice", hold: 1 });
    const holds = join(first.dir, "holds.json");
    const second = fake("one-shot");
    (second.ctx.runtime.paths as { dir: string }).dir = first.dir;
    second.setLink("chat-one", { deliveryMode: "dht", runnableTransports: undefined });
    second.node.setDeliveryMode.mockRejectedValue(new Error("Delivery method unavailable."));
    vi.setSystemTime(Date.now() + 66_000);
    const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    try {
      resumeHolds(second.ctx);
      await vi.advanceTimersByTimeAsync(1_000);
      expect(stderr).not.toHaveBeenCalled();
    } finally { stderr.mockRestore(); }
    expect(await callApi(second.ctx, "chat.get", { chat: "Alice" })).toMatchObject({ heldUntil: null });
    expect(second.node.setDeliveryMode).not.toHaveBeenCalled();
    // The run opens the chat (a `send`): the hold ends then, as its time is up.
    second.node.setDeliveryMode.mockImplementation(async ({ linkId, mode: m }) => { second.setLink(linkId, { deliveryMode: m as never }); });
    second.linkChanged("chat-one", { runnableTransports: ["webrtc/1"] });
    await vi.waitFor(() => expect(JSON.parse(readFileSync(holds, "utf8"))).toEqual({}));
    expect(second.node.setDeliveryMode).toHaveBeenCalledWith({ linkId: "chat-one", mode: "stream" });
    expect(second.emitted.at(-1)).toMatchObject({ type: "chat.released", reason: "expired" });
  });
});
