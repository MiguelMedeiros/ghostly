import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { heardCallSignal } from "@ghostly/core";
import type { EngineState, LinkView } from "@ghostly/browser/shared/types";
import { callApi } from "../src/api";
import type { ApiContext } from "../src/apiKit";
import { CallManager } from "../src/calls/manager";
// covers: headless.calls

/**
 * `ghostly engine setContactBlocked` during a call: the engine drops every call signal of a blocked contact, their
 * hang-up too, so a call left on would ring here until it went stale, or never hear the end of a call that is on. The
 * call ends with the block, as the apps' Block contact ends it. No media: the stack is missing, and the calls only ring.
 */
const dirs: string[] = [];
afterAll(() => { for (const d of dirs) rmSync(d, { recursive: true, force: true }); });

let quiet: ReturnType<typeof vi.spyOn>;
beforeEach(() => { quiet = vi.spyOn(process.stderr, "write").mockImplementation(() => true); });
afterEach(() => quiet.mockRestore());

const KEY = "o".repeat(52), OTHER = "y".repeat(52);

/**
 * A daemon on two chats, one with each contact; the engine's `setContactBlocked` marks the contact's chat blocked.
 * `hold`: each `setCallSignal` waits until the test lets it through (`release`), as a publish that takes a while.
 */
function daemon(hold = false) {
  const dir = mkdtempSync(join(tmpdir(), "gcblock-"));
  dirs.push(dir);
  const links: Partial<LinkView>[] = [
    { id: "chat-ana", peerPubKeyZ32: KEY, profile: "paired-chat/1", callsUnavailable: null, label: "ana" },
    { id: "chat-bob", peerPubKeyZ32: OTHER, profile: "paired-chat/1", callsUnavailable: null, label: "bob" },
  ];
  const state = () => ({ links, groups: [], settings: { iceServers: [] } }) as unknown as EngineState;
  const signals: { chat: string; signal: string | null }[] = [];
  const events: { type: string; fields: Record<string, unknown> }[] = [];
  const waiting: (() => void)[] = [];
  const release = () => { for (const go of waiting.splice(0)) go(); };
  const reads = {
    getState: state, chatView: (id: string) => state().links.find((l) => l.id === id), getSettings: () => state().settings,
  };
  const calls = new CallManager({
    engine: {
      ...reads,
      setCallSignal: ({ linkId, signal }) => {
        signals.push({ chat: linkId, signal });
        if (hold) return new Promise<void>((resolve) => waiting.push(resolve));
      },
    },
    emit: (type, _id, fields) => { events.push({ type, fields }); }, profileDir: dir, stack: async () => "no media in this test",
  });
  const node = {
    ...reads,
    setContactBlocked: async ({ peerPubKeyZ32, blocked }: { peerPubKeyZ32: string; blocked: boolean }) => {
      for (const link of links) if (link.peerPubKeyZ32 === peerPubKeyZ32) link.blocked = blocked ? true : undefined;
    },
  };
  const ctx = { runtime: { server: { node }, paths: { name: "default", dir } }, calls, mode: "daemon", version: "test" } as unknown as ApiContext;
  return { ctx, calls, signals, events, release, links };
}

/** The contact's call ringing in `chat`: an offer as the engine hands it on. */
function ring(calls: CallManager, chat: string, ts = Date.now()): void {
  const offer = { t: "o", ts, u: "ufra", p: "p".repeat(22), f: "ab".repeat(32), s: "actpass", c: [], v: 0 };
  calls.onSignal(chat, heardCallSignal(JSON.stringify(offer), Date.now()));
}

const block = (ctx: ApiContext, peerPubKeyZ32: string, blocked: boolean) =>
  callApi(ctx, "engine.call", { method: "setContactBlocked", params: { peerPubKeyZ32, blocked } });

describe("a contact blocked while its call rings here", () => {
  it("stops the ring with nothing sent to the contact, and leaves another contact's ringing", async () => {
    const { ctx, calls, signals } = daemon();
    ring(calls, "chat-ana");
    ring(calls, "chat-bob");
    expect(calls.list()).toMatchObject([{ chat: "chat-ana", state: "ringing" }, { chat: "chat-bob", state: "ringing" }]);
    await block(ctx, KEY, true);
    expect(calls.list()).toMatchObject([{ chat: "chat-bob", state: "ringing" }]);
    // No decline: as if this side were closed.
    expect(signals.filter(({ signal }) => signal && JSON.parse(signal).t === "h")).toEqual([]);
    await calls.stopAll();
  });

  it("stops the ring when blocked by `contact block`, too", async () => {
    const { ctx, calls } = daemon();
    ring(calls, "chat-ana");
    ring(calls, "chat-bob");
    await callApi(ctx, "contact.block", { chat: "ana" });
    expect(calls.list()).toMatchObject([{ chat: "chat-bob", state: "ringing" }]);
    await calls.stopAll();
  });
});

describe("a contact blocked while its quick redial is held back here", () => {
  it("drops the held call: unblocked, it neither rings again nor refuses a call placed to them", async () => {
    const { ctx, calls, signals } = daemon();
    // Their call barely rang and was missed, then they called again at once: that one is held back (QUICK_REDIAL_MS)
    // until its hang-up, which the block keeps from being heard.
    const t = Date.now();
    ring(calls, "chat-ana", t);
    calls.onSignal("chat-ana", heardCallSignal(JSON.stringify({ t: "h", ts: t + 1 }), Date.now()));
    ring(calls, "chat-ana", t + 2);
    expect(calls.list()).toEqual([]);
    await block(ctx, KEY, true);
    await block(ctx, KEY, false);
    const error = await calls.start("chat-ana", {}).then(() => null, (e: { code?: string; message?: string }) => e);
    // The call is placed: here it stops at the missing media, not at a call that is long over.
    expect({ code: error?.code, message: error?.message }).toEqual({ code: "unavailable", message: "no media in this test" });
    expect(calls.list()).toEqual([]);
    expect(signals.filter(({ signal }) => signal && JSON.parse(signal).t === "o")).toEqual([]);
    await calls.stopAll();
  });
});

describe("a contact blocked while their newer offer takes their ringing call's place", () => {
  it("rings nothing once the older call has ended", async () => {
    const { ctx, calls, events, release } = daemon(true);
    const t = Date.now();
    ring(calls, "chat-ana", t);
    // Their app called again with no hang-up between: the call that rings ends as missed, its signal cleared, and the
    // newer offer would ring once that is done. The block comes while it is cleared.
    ring(calls, "chat-ana", t + 1);
    await block(ctx, KEY, true);
    release();
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(calls.list()).toEqual([]);
    expect(events.filter(({ type }) => type === "call.incoming")).toHaveLength(1);
    await calls.stopAll();
  });

  it("rings nothing for a chat removed meanwhile", async () => {
    const { calls, events, release, links } = daemon(true);
    const t = Date.now();
    ring(calls, "chat-ana", t);
    ring(calls, "chat-ana", t + 1);
    links.splice(links.findIndex((l) => l.id === "chat-ana"), 1);
    release();
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(calls.list()).toEqual([]);
    expect(events.filter(({ type }) => type === "call.incoming")).toHaveLength(1);
    await calls.stopAll();
  });
});
