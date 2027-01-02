// covers: headless.companion, devices.companion.protocol
import "fake-indexeddb/auto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { CompanionDeltaRecord } from "@ghostly/core";
import type { EngineState, Settings, StoredMessage } from "@ghostly/browser/shared/types";
import { CompanionManager, type CompanionHostEngine } from "../src/companion";
import { EventHub } from "../src/events";

/**
 * The CLI's `chat.delete` / `group.delete` items say whether the message went for everyone (WISP 07 § Delete items):
 * a `message delete` without `--everyone` says `everyone: false` and leaves the chat's pin item as it is, so my other
 * devices keep the pin and the quotes of it; a removal says `true` and takes the pin item with it, as before.
 */

const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

describe("the CLI companion's delete items", () => {
  it("say a delete here as one, keep its pin, and say a later removal of it for everyone", async () => {
    const dir = mkdtempSync(join(tmpdir(), "cli-companion-delete-here-"));
    dirs.push(dir);
    const hub = new EventHub(join(dir, "events.jsonl"), Date.now, "seen-cli-delete-here");
    await hub.open();
    const t = Date.now();
    const row = (id: string, linkId: string, sender: "me" | "peer", timestamp: number) => ({ id, linkId, sender, text: id, timestamp, via: "datalink" }) as StoredMessage;
    const messages: Record<string, StoredMessage[]> = {
      c1: [row("m_peer_1", "c1", "peer", t - 3_000), row("m_me_1", "c1", "me", t - 2_000)],
      "group:g1": [row("gm_1", "group:g1", "me", t - 1_000)],
    };
    const state = {
      links: [{ id: "c1", label: "Bob", peerPubKeyZ32: "bobkey" }],
      groups: [{ id: "g1", name: "G", status: "active", members: [] }],
      settings: { online: true } as Settings,
      transport: { protocol: "pkarr", relays: [] },
    } as unknown as EngineState;
    const engine: CompanionHostEngine = {
      getState: () => state,
      getSettings: () => state.settings,
      messagePage: async ({ linkId, limit }) => ({ messages: (messages[linkId] ?? []).slice(-limit), more: false }),
      getMessage: async (linkId, id) => (messages[linkId] ?? []).find((m) => m.id === id),
      groups: { pinShown: (groupId) => (groupId === "g1" ? { id: "gm_1", n: 1, by: "me", at: t - 500, messageId: "gm_1" } : undefined) },
    };
    const manager = new CompanionManager({ engine, hub, runtime: { webrtc: false, transport: null, createHyperEndpoint: null }, profileDir: dir, live: false });
    await manager.enable({ role: "companion" });
    hub.onEvent(() => {});
    const log = (manager as unknown as { engine: { getItem(s: string, id: string): CompanionDeltaRecord | undefined; getWinning(s: string, id: string): CompanionDeltaRecord | undefined } }).engine;
    const emit = (type: string, id: string, fields: Record<string, unknown>) => (hub as unknown as { emit(t: string, i: string, f: Record<string, unknown>): void }).emit(type, id, fields);
    // The contact pins m_peer_1.
    emit("chat.pinned", `chat.pinned:c1:wire_peer_1:${t - 1_000}`, { chat: "c1", messageId: "m_peer_1", ref: "wire_peer_1", by: "peer", removed: false });
    expect(log.getItem("chat:c1", "pin")?.payload).toMatchObject({ messageId: "m_peer_1" });

    // `message delete c1 m_peer_1`: here only. Its `message.deleted` event comes after, and says no more.
    messages.c1 = messages.c1!.filter((m) => m.id !== "m_peer_1");
    expect(manager.noteMessageDeleted("chat:c1", "m_peer_1", undefined, false)).toBe(true);
    emit("message.deleted", "message.deleted:c1:m_peer_1", { chat: "c1", messageId: "m_peer_1" });
    const here = log.getWinning("chat:c1", "m_peer_1");
    expect(here).toMatchObject({ kind: "chat.delete", deleted: true, payload: { everyone: false } });
    expect(log.getItem("chat:c1", "pin")?.payload, "the pin stays, here and on my other devices").toMatchObject({ messageId: "m_peer_1" });

    // The contact removes it afterwards: said again, for everyone, and its pin item goes.
    expect(manager.noteMessageDeleted("chat:c1", "m_peer_1", undefined, true)).toBe(true);
    expect(log.getWinning("chat:c1", "m_peer_1")!.revision).toBeGreaterThan(here!.revision);
    expect(log.getWinning("chat:c1", "m_peer_1")!.payload).toEqual({ everyone: true });
    expect(log.getItem("chat:c1", "pin")).toBeUndefined();

    // `message delete --everyone`, and a delete only an event tells of: for everyone.
    expect(manager.noteMessageDeleted("chat:c1", "m_me_1", undefined, true)).toBe(true);
    expect(log.getWinning("chat:c1", "m_me_1")!.payload).toEqual({ everyone: true });
    emit("group.deleted", "group.deleted:g1:gm_1", { group: "g1", messageId: "gm_1" });
    expect(log.getWinning("group:g1", "gm_1")).toMatchObject({ kind: "group.delete", deleted: true, payload: { everyone: true } });
    await manager.close();
  });
});
