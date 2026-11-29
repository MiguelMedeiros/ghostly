import "fake-indexeddb/auto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { EngineState, Settings, StoredMessage } from "@ghostly/browser/shared/types";
import { CompanionManager, type CompanionHostEngine } from "../src/companion";
import { EventHub } from "../src/events";
// covers: headless.companion, devices.companion.protocol

function stubEngine(initial?: Partial<{ state: EngineState; messages: Record<string, StoredMessage[]> }>): {
  engine: CompanionHostEngine;
  setState(next: EngineState): void;
} {
  let currentState: EngineState =
    initial?.state ??
    ({
      links: [],
      groups: [],
      settings: { online: true, nick: "Pi Companion", shareProfile: true } as Settings,
      transport: { protocol: "pkarr", relays: [] },
    } as unknown as EngineState);
  const messages = initial?.messages ?? {};
  return {
    engine: {
      getState: () => currentState,
      getSettings: () => currentState.settings,
      messagePage: async ({ linkId, limit }) => ({
        messages: (messages[linkId] ?? []).slice(-limit),
        more: false,
      }),
      getMessage: async (linkId, id) => (messages[linkId] ?? []).find((m) => m.id === id),
    },
    setState(next: EngineState) {
      currentState = next;
    },
  };
}

describe("CLI CompanionManager group edit metadata and group pins", () => {
  const dirs: string[] = [];
  let seq = 0;

  afterEach(() => {
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  it("preserves sender, member, nick, and mention flags on group.message.edited and message.edited, and captures group.pinned", async () => {
    const dir = mkdtempSync(join(tmpdir(), "cli-companion-group-"));
    dirs.push(dir);
    const hub = new EventHub(join(dir, "events.jsonl"), Date.now, `seen-cli-group-${++seq}`);
    await hub.open();
    const messages: Record<string, StoredMessage[]> = {
      "group:g2": [
        { id: "gm_own_pin", linkId: "group:g2", sender: "me", text: "Pinned own message", timestamp: 5_000, via: "datalink" },
      ],
    };
    const { engine, setState } = stubEngine({ messages });
    const manager = new CompanionManager({
      engine,
      hub,
      runtime: { webrtc: false, transport: null, createHyperEndpoint: null },
      profileDir: dir,
      live: false,
    });
    await manager.enable({ role: "companion" });

    // Emit initial group message mentioning me, then edit removing @me, then edit on gm_2 adding @me.
    (hub as unknown as { emit(type: string, id: string, fields: Record<string, unknown>): void }).emit(
      "group.message",
      "group.message:g1:gm_1",
      {
        group: "g1",
        message: { id: "gm_1", from: "peer", member: "alicekey", nick: "Alice", text: "Hi @me", timestamp: 1_000, mentioned: true },
      },
    );
    (hub as unknown as { emit(type: string, id: string, fields: Record<string, unknown>): void }).emit(
      "group.message.edited",
      "group.message.edited:g1:gm_1:1",
      {
        group: "g1",
        messageId: "gm_1",
        edits: 1,
        message: { id: "gm_1", from: "peer", member: "alicekey", nick: "Alice", text: "Hi team", timestamp: 1_000, mentioned: false },
      },
    );

    (hub as unknown as { emit(type: string, id: string, fields: Record<string, unknown>): void }).emit(
      "group.message",
      "group.message:g1:gm_2",
      {
        group: "g1",
        message: { id: "gm_2", from: "peer", member: "alicekey", nick: "Alice", text: "No mention yet", timestamp: 2_000, mentioned: false },
      },
    );
    (hub as unknown as { emit(type: string, id: string, fields: Record<string, unknown>): void }).emit(
      "group.message.edited",
      "group.message.edited:g1:gm_2:1",
      {
        group: "g1",
        messageId: "gm_2",
        edits: 1,
        message: { id: "gm_2", from: "peer", member: "alicekey", nick: "Alice", text: "Added @me later", timestamp: 2_000, mentioned: true },
      },
    );

    // Emit 1:1 message + edit preserving from="me" and replyToId.
    (hub as unknown as { emit(type: string, id: string, fields: Record<string, unknown>): void }).emit(
      "message.sent",
      "message.sent:c1:me_1",
      {
        chat: "c1",
        message: { id: "me_1", from: "me", text: "Draft", timestamp: 3_000, sentAt: 3_000, replyTo: { id: "orig_1" } },
      },
    );
    (hub as unknown as { emit(type: string, id: string, fields: Record<string, unknown>): void }).emit(
      "message.edited",
      "message.edited:c1:me_1:1",
      {
        chat: "c1",
        messageId: "me_1",
        edits: 1,
        message: { id: "me_1", from: "me", text: "Polished", timestamp: 3_000, sentAt: 3_000, replyTo: { id: "orig_1" } },
      },
    );

    // Emit group.pinned + group.deleted on pinned message.
    (hub as unknown as { emit(type: string, id: string, fields: Record<string, unknown>): void }).emit(
      "group.pinned",
      "group.pinned:g1:gm_2:4000",
      {
        group: "g1",
        messageId: "gm_2",
        ref: "gm_2",
        by: "alicekey",
        removed: false,
      },
    );

    const syncEngine = (manager as unknown as { engine: { getItem(s: string, id: string): { payload: Record<string, unknown> } | undefined; hasTombstone(s: string, id: string): boolean } }).engine;
    expect(syncEngine.getItem("group:g1", "gm_1")?.payload).toMatchObject({
      id: "gm_1",
      from: "peer",
      member: "alicekey",
      nick: "Alice",
      text: "Hi team",
      edits: 1,
      mentioned: false,
    });
    expect(syncEngine.getItem("group:g1", "gm_2")?.payload).toMatchObject({
      id: "gm_2",
      from: "peer",
      member: "alicekey",
      nick: "Alice",
      text: "Added @me later",
      edits: 1,
      mentioned: true,
      mentionedByEdit: true,
    });
    expect(syncEngine.getItem("chat:c1", "me_1")?.payload).toMatchObject({
      id: "me_1",
      from: "me",
      text: "Polished",
      edits: 1,
      sentAt: 3_000,
      replyToId: "orig_1",
    });
    expect(syncEngine.getItem("group:g1", "pin")?.payload).toMatchObject({
      messageId: "gm_2",
      ref: "gm_2",
      by: "alicekey",
    });

    // Deleting gm_2 tombstones the group pin item too.
    (hub as unknown as { emit(type: string, id: string, fields: Record<string, unknown>): void }).emit(
      "group.deleted",
      "group.deleted:g1:gm_2",
      { group: "g1", messageId: "gm_2" },
    );
    expect(syncEngine.getItem("group:g1", "pin")).toBeUndefined();
    expect(syncEngine.hasTombstone("group:g1", "pin")).toBe(true);

    // State capture also records own group pins on state.groups.
    setState({
      links: [],
      groups: [
        {
          id: "g2",
          name: "State Pin Group",
          profile: "mesh",
          status: "active",
          members: [{ key: "mekey", role: "admin" }],
          createdAt: 1_000,
          lastMessageAt: 1_000,
          pin: { id: "gm_own_pin", messageId: "gm_own_pin", by: "me", at: 6_000 },
        },
      ],
      settings: { online: true } as Settings,
      transport: { protocol: "pkarr", relays: [] },
    } as unknown as EngineState);
    await manager.reconcileAndFlush();
    expect(syncEngine.getItem("group:g2", "pin")?.payload).toMatchObject({
      messageId: "gm_own_pin",
      ref: "gm_own_pin",
      by: "me",
    });

    // Removing gm_own_pin from the backing store causes reconcileAndFlush to tombstone the group pin.
    messages["group:g2"] = [];
    await manager.reconcileAndFlush();
    expect(syncEngine.getItem("group:g2", "pin")).toBeUndefined();
    expect(syncEngine.hasTombstone("group:g2", "pin")).toBe(true);
  });
});
