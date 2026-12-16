import { afterEach, describe, expect, it, vi } from "vitest";
import type { EngineState, LinkView } from "@ghostly/browser/shared/types";
import { ResumeTurns } from "@ghostly/browser/engine/resumeTurns";
import { callApi, type ApiContext } from "../src/api";
import { chatViewOf } from "./support/chatView";
// covers: headless.chat

/**
 * `chat wait --until live` on a chat still waiting its turn to resume after a daemon's restart (`ResumeTurns`, a few
 * chats at a time): the wait is someone wanting that chat now, as opening it or writing to it is. It asks the engine
 * once to start that chat ahead of the line; the chats waiting with it keep their order, and the wait still ends at
 * its timeout. With more chats than turns, the chat waited on used to wait past the 60 s default.
 */
const CHATS = 6, AT_ONCE = 2;
const ids = Array.from({ length: CHATS }, (_, i) => `chat-${i}`);
/** A chat not live, carrying no text and with no contact's key read: every `--until` waits on it. */
const offline = (id: string) => ({ id, label: id, peerPubKeyZ32: `p${id}`, createdAt: 1, lastMessageAt: 0, profile: "paired-chat/1",
  textDelivery: "unavailable", deliveryMode: "stream", dataLink: "closed", pairing: { status: "connecting" } }) as unknown as LinkView;
const live = (id: string) => ({ ...offline(id), textDelivery: "stream", dataLink: "open", pairing: { status: "ready", transport: "webrtc/1" } }) as unknown as LinkView;

/** A daemon just restarted: every chat in line for its turn, `AT_ONCE` of them resuming. `started`: each start, in order. */
function restarted(liveNow: string[] = []) {
  const chats = new Map(ids.map((id) => [id, liveNow.includes(id) ? live(id) : offline(id)]));
  const started: string[] = [];
  const turns = new ResumeTurns(AT_ONCE, (id) => { started.push(id); return true; });
  for (const id of ids) if (!liveNow.includes(id)) turns.add(id);
  const now = vi.spyOn(turns, "now");
  const listeners = new Set<(state: EngineState) => void>();
  const getState = () => ({ links: [...chats.values()], groups: [], settings: {}, transport: {} }) as unknown as EngineState;
  const node = { chatView: chatViewOf, getState, resumeTurns: turns };
  const hub = {
    onEvent: () => () => {}, emit: () => {}, lastSeq: 0, replay: () => [], wasLive: () => false,
    onState: (listener: (state: EngineState) => void) => { listeners.add(listener); return () => listeners.delete(listener); },
  };
  const ctx = { runtime: { server: { node }, paths: { name: "default", dir: "/nonexistent" } }, hub, mode: "daemon", version: "test" } as unknown as ApiContext;
  /** The engine pushes its state, as it does at each change. */
  const push = () => { for (const listener of [...listeners]) listener(getState()); };
  /** The chat is back: live, its turn to the next in line. */
  const back = (id: string) => { chats.set(id, live(id)); turns.finished(id); push(); };
  return { ctx, turns, now, started, push, back };
}

afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

describe("chat wait --until live, with more chats waiting to resume than turns", () => {
  it("starts the chat waited on ahead of the line, once, and the others keep their order", async () => {
    vi.useFakeTimers();
    const { ctx, now, started, push, back } = restarted();
    expect(started).toEqual(["chat-0", "chat-1"]);
    const wait = callApi(ctx, "chat.wait", { chat: "chat-5", until: "live", timeout: 60 });
    await vi.advanceTimersByTimeAsync(0);
    // Started at once, past the turns: not after chat-2, chat-3 and chat-4.
    expect(started).toEqual(["chat-0", "chat-1", "chat-5"]);
    expect(now).toHaveBeenCalledTimes(1);
    expect(now).toHaveBeenCalledWith("chat-5");
    // The engine's pushes while it waits ask nothing again.
    push(); push();
    expect(now).toHaveBeenCalledTimes(1);
    // It holds a turn while it resumes, as a chat opened does: the cap stays, and the next in line start in the order
    // they had as turns come free.
    back("chat-0");
    expect(started).toEqual(["chat-0", "chat-1", "chat-5"]);
    back("chat-1");
    expect(started).toEqual(["chat-0", "chat-1", "chat-5", "chat-2"]);
    back("chat-5");
    expect(await wait).toMatchObject({ id: "chat-5", live: true });
    expect(started).toEqual(["chat-0", "chat-1", "chat-5", "chat-2", "chat-3"]);
    back("chat-2");
    expect(started).toEqual(["chat-0", "chat-1", "chat-5", "chat-2", "chat-3", "chat-4"]);
    expect(now).toHaveBeenCalledTimes(1);
  });

  it("is the default --until", async () => {
    vi.useFakeTimers();
    const { ctx, now, started } = restarted();
    const wait = callApi(ctx, "chat.wait", { chat: "chat-4", timeout: 1 }).catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(0);
    expect(now).toHaveBeenCalledTimes(1);
    expect(started).toEqual(["chat-0", "chat-1", "chat-4"]);
    await vi.advanceTimersByTimeAsync(1_000);
    // Its deadline holds: started is not live, and the wait still ends at its timeout.
    expect(await wait).toMatchObject({ code: "timeout", message: expect.stringMatching(/^Timed out after 1 s waiting for chat chat-4 /) });
    expect(now).toHaveBeenCalledTimes(1);
  });

  it.each(["text", "paired"])("asks nothing for --until %s", async (until) => {
    vi.useFakeTimers();
    const { ctx, now, started, turns } = restarted();
    const wait = callApi(ctx, "chat.wait", { chat: "chat-5", until, timeout: 1 }).catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(await wait).toMatchObject({ code: "timeout" });
    expect(now).not.toHaveBeenCalled();
    expect(started).toEqual(["chat-0", "chat-1"]);
    expect(turns.waits("chat-5")).toBe(true);
  });

  it("asks nothing for a chat live already", async () => {
    const { ctx, now, started } = restarted(["chat-5"]);
    expect(await callApi(ctx, "chat.wait", { chat: "chat-5", until: "live" })).toMatchObject({ id: "chat-5", live: true });
    expect(now).not.toHaveBeenCalled();
    expect(started).toEqual(["chat-0", "chat-1"]);
  });

  it("starts nothing while the line is empty (offline: the engine cleared it)", async () => {
    vi.useFakeTimers();
    const { ctx, now, started, turns } = restarted();
    turns.clear();
    const wait = callApi(ctx, "chat.wait", { chat: "chat-5", until: "live", timeout: 1 }).catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(await wait).toMatchObject({ code: "timeout" });
    expect(now).toHaveBeenCalledTimes(1);
    expect(started).toEqual(["chat-0", "chat-1"]);
  });
});
