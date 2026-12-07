import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { heardCallSignal } from "@ghostly/core";
import type { EngineState, LinkView } from "@ghostly/browser/shared/types";
import { CallManager } from "../src/calls/manager";
// covers: headless.calls

/**
 * `ghostly daemon stop` / `daemon restart` (or a one-shot host that heard the ring exiting) while a contact's call still
 * rings here: a plain hang-up would reach the caller as a decline, so the ring stops with nothing sent, as the apps let a
 * call that only rings in ring out. No media: the stack is missing, and the call only rings.
 */
const dirs: string[] = [];
afterAll(() => { for (const d of dirs) rmSync(d, { recursive: true, force: true }); });

let quiet: ReturnType<typeof vi.spyOn>;
beforeEach(() => { quiet = vi.spyOn(process.stderr, "write").mockImplementation(() => true); });
afterEach(() => quiet.mockRestore());

function daemon() {
  const dir = mkdtempSync(join(tmpdir(), "gcstop-"));
  dirs.push(dir);
  const links: Partial<LinkView>[] = [{ id: "chat-ana", peerPubKeyZ32: "o".repeat(52), profile: "paired-chat/1", callsUnavailable: null, label: "ana" }];
  const state = () => ({ links, groups: [], settings: { iceServers: [] } }) as unknown as EngineState;
  const signals: { chat: string; signal: string | null }[] = [];
  const ended: unknown[] = [];
  const calls = new CallManager({
    engine: { getState: state, chatView: (id) => state().links.find((l) => l.id === id), getSettings: () => state().settings, setCallSignal: ({ linkId, signal }) => { signals.push({ chat: linkId, signal }); } },
    emit: (event, _key, data) => { if (event === "call.ended") ended.push(data); }, profileDir: dir, stack: async () => "no media in this test",
  });
  return { calls, signals, ended };
}

describe("the daemon stopping while a contact's call rings here", () => {
  it("stops the ring with no hang-up sent, so the caller does not read it as declined", async () => {
    const { calls, signals, ended } = daemon();
    const offer = { t: "o", ts: Date.now(), u: "ufra", p: "p".repeat(22), f: "ab".repeat(32), s: "actpass", c: [], v: 0 };
    calls.onSignal("chat-ana", heardCallSignal(JSON.stringify(offer), Date.now()));
    expect(calls.list()).toMatchObject([{ chat: "chat-ana", direction: "in", state: "ringing" }]);
    await calls.stopAll();
    expect(calls.list()).toEqual([]);
    expect(ended).toMatchObject([{ chat: "chat-ana", direction: "in", reason: "stopped" }]);
    expect(signals.filter(({ signal }) => signal && JSON.parse(signal).t === "h")).toEqual([]);
  });
});
