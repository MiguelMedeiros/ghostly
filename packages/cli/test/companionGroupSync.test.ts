import "fake-indexeddb/auto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { CompanionDeltaRecord } from "@ghostly/core";
import type { EngineState, Settings, StoredMessage, StoredPin } from "@ghostly/browser/shared/types";
import { CompanionManager, type CompanionHostEngine } from "../src/companion";
import { EventHub } from "../src/events";
// covers: headless.companion, devices.companion.protocol

function stubEngine(initial?: Partial<{ state: EngineState; messages: Record<string, StoredMessage[]> }>): {
  engine: CompanionHostEngine;
  setState(next: EngineState): void;
  setGroupPin(groupId: string, pin: StoredPin | undefined): void;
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
  const groupPins: Record<string, StoredPin | undefined> = {};
  return {
    engine: {
      getState: () => currentState,
      getSettings: () => currentState.settings,
      messagePage: async ({ linkId, limit }) => ({
        messages: (messages[linkId] ?? []).slice(-limit),
        more: false,
      }),
      getMessage: async (linkId, id) => (messages[linkId] ?? []).find((m) => m.id === id),
      groups: {
        pinShown: (groupId) => groupPins[groupId],
      },
    },
    setState(next: EngineState) {
      currentState = next;
    },
    setGroupPin(groupId: string, pin: StoredPin | undefined) {
      groupPins[groupId] = pin;
    },
  };
}

describe("CLI CompanionManager group edit metadata, reaction removals, and group pins", () => {
  const dirs: string[] = [];
  let seq = 0;

  afterEach(() => {
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  it("preserves sender/member/nick/mention flags on edits, includes messageId/by on reaction-removal tombstones, and carries n/k/sig on group pins", async () => {
    const dir = mkdtempSync(join(tmpdir(), "cli-companion-group-"));
    dirs.push(dir);
    const hub = new EventHub(join(dir, "events.jsonl"), Date.now, `seen-cli-group-${++seq}`);
    await hub.open();
    const messages: Record<string, StoredMessage[]> = {
      "group:g2": [
        {
          id: "gm_own_pin",
          linkId: "group:g2",
          sender: "me",
          text: "Pinned own message",
          timestamp: 5_000,
          via: "datalink",
          reactions: { me: { e: "👍", n: 2, at: 5_100 } },
        },
      ],
    };
    const { engine, setState, setGroupPin } = stubEngine({ messages });
    const manager = new CompanionManager({
      engine,
      hub,
      runtime: { webrtc: false, transport: null, createHyperEndpoint: null },
      profileDir: dir,
      live: false,
    });
    await manager.enable({ role: "companion" });

    const emit = (type: string, id: string, fields: Record<string, unknown>) =>
      (hub as unknown as { emit(t: string, i: string, f: Record<string, unknown>): void }).emit(type, id, fields);

    // 1) Group edits: removing @me vs adding @me by edit.
    emit("group.message", "group.message:g1:gm_1", {
      group: "g1",
      message: { id: "gm_1", from: "peer", member: "alicekey", nick: "Alice", text: "Hi @me", timestamp: 1_000, mentioned: true },
    });
    emit("group.message.edited", "group.message.edited:g1:gm_1:1", {
      group: "g1",
      messageId: "gm_1",
      edits: 1,
      message: { id: "gm_1", from: "peer", member: "alicekey", nick: "Alice", text: "Hi team", timestamp: 1_000, mentioned: false },
    });

    emit("group.message", "group.message:g1:gm_2", {
      group: "g1",
      message: { id: "gm_2", from: "peer", member: "alicekey", nick: "Alice", text: "No mention yet", timestamp: 2_000, mentioned: false },
    });
    emit("group.message.edited", "group.message.edited:g1:gm_2:1", {
      group: "g1",
      messageId: "gm_2",
      edits: 1,
      message: { id: "gm_2", from: "peer", member: "alicekey", nick: "Alice", text: "Added @me later", timestamp: 2_000, mentioned: true },
    });

    // 2) 1:1 message + edit preserving from="me", sentAt, replyToId.
    emit("message.sent", "message.sent:c1:me_1", {
      chat: "c1",
      message: { id: "me_1", from: "me", text: "Draft", timestamp: 3_000, sentAt: 3_000, replyTo: { id: "orig_1" } },
    });
    emit("message.edited", "message.edited:c1:me_1:1", {
      chat: "c1",
      messageId: "me_1",
      edits: 1,
      message: { id: "me_1", from: "me", text: "Polished", timestamp: 3_000, sentAt: 3_000, replyTo: { id: "orig_1" } },
    });

    // 3) Reaction add + removal events must carry { messageId, by, emoji: "" } on the tombstone record!
    emit("group.reaction", "group.reaction:g1:gm_1:alicekey:1", {
      group: "g1",
      messageId: "gm_1",
      by: "alicekey",
      emoji: "🔥",
      removed: false,
    });
    emit("group.reaction", "group.reaction:g1:gm_1:alicekey:2", {
      group: "g1",
      messageId: "gm_1",
      by: "alicekey",
      emoji: "",
      removed: true,
    });
    emit("message.reaction", "message.reaction:c1:me_1:peer:1", {
      chat: "c1",
      messageId: "me_1",
      by: "peer",
      emoji: "❤️",
      removed: false,
    });
    emit("message.reaction", "message.reaction:c1:me_1:peer:2", {
      chat: "c1",
      messageId: "me_1",
      by: "peer",
      emoji: "",
      removed: true,
    });

    // 4) group.pinned carries n/k/sig when present in engine.groups.pinShown.
    setGroupPin("g1", { id: "gm_2", messageId: "gm_2", by: "alicekey", at: 4_000, n: 4_005, k: "alicekey", sig: "sig_g1" });
    setState({
      links: [],
      groups: [
        {
          id: "g1",
          name: "Mesh One",
          profile: "mesh",
          status: "active",
          members: [{ key: "alicekey", role: "admin" }],
          createdAt: 1_000,
          lastMessageAt: 2_000,
          pin: { id: "gm_2", messageId: "gm_2", by: "alicekey", at: 4_000 },
        },
      ],
      settings: { online: true } as Settings,
      transport: { protocol: "pkarr", relays: [] },
    } as unknown as EngineState);

    emit("group.pinned", "group.pinned:g1:gm_2:4000", {
      group: "g1",
      messageId: "gm_2",
      ref: "gm_2",
      by: "alicekey",
      removed: false,
    });

    const syncEngine = (
      manager as unknown as {
        engine: {
          getItem(s: string, id: string): { payload: Record<string, unknown> } | undefined;
          hasTombstone(s: string, id: string): boolean;
          exportSnapshot(): { scopes: Record<string, { log: CompanionDeltaRecord[] }> };
        };
      }
    ).engine;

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
      n: 4_005,
      k: "alicekey",
      sig: "sig_g1",
    });

    // If statePin has already moved on to another pin before group.pinned is processed, sigFields must NOT copy the mismatched signature!
    setGroupPin("g1", { id: "gm_other", messageId: "gm_other", by: "alicekey", at: 4_100, n: 4_105, k: "alicekey", sig: "sig_mismatched" });
    emit("group.pinned", "group.pinned:g1:gm_1:4050", {
      group: "g1",
      messageId: "gm_1",
      ref: "gm_1",
      by: "alicekey",
      removed: false,
    });
    const mismatchedPayload = syncEngine.getItem("group:g1", "pin")?.payload;
    expect(mismatchedPayload).toMatchObject({
      messageId: "gm_1",
      ref: "gm_1",
      by: "alicekey",
    });
    expect(mismatchedPayload?.sig).toBeUndefined();
    expect(mismatchedPayload?.n).toBeUndefined();

    // Re-pin gm_2 with matching statePin before testing group.deleted(gm_2):
    setGroupPin("g1", { id: "gm_2", messageId: "gm_2", by: "alicekey", at: 4_200, n: 4_205, k: "alicekey", sig: "sig_g1_v2" });
    emit("group.pinned", "group.pinned:g1:gm_2:4200", {
      group: "g1",
      messageId: "gm_2",
      ref: "gm_2",
      by: "alicekey",
      removed: false,
    });

    // Verify reaction removal tombstones in the log carry { messageId, by, emoji: "" }.
    const snap1 = syncEngine.exportSnapshot();
    const g1RxTombstone = snap1.scopes["group:g1"]?.log.find((r) => r.itemId === "rx:gm_1:alicekey" && r.deleted);
    const c1RxTombstone = snap1.scopes["chat:c1"]?.log.find((r) => r.itemId === "rx:me_1:peer" && r.deleted);
    expect(g1RxTombstone?.payload).toEqual({ messageId: "gm_1", by: "alicekey", emoji: "" });
    expect(c1RxTombstone?.payload).toEqual({ messageId: "me_1", by: "peer", emoji: "" });

    // Deleting gm_2 tombstones the group pin item too.
    emit("group.deleted", "group.deleted:g1:gm_2", { group: "g1", messageId: "gm_2" });
    expect(syncEngine.getItem("group:g1", "pin")).toBeUndefined();
    expect(syncEngine.hasTombstone("group:g1", "pin")).toBe(true);

    // State capture records own group pins with n/k/sig, and reconcileAndFlush emits reaction-removal payload when cleared in store.
    setGroupPin("g2", { id: "gm_own_pin", messageId: "gm_own_pin", by: "me", at: 6_000, n: 6_001, k: "mekey", sig: "sig_own" });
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
          lastMessageAt: 5_000,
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
      n: 6_001,
      k: "mekey",
      sig: "sig_own",
    });
    expect(syncEngine.getItem("group:g2", "rx:gm_own_pin:me")?.payload).toEqual({
      messageId: "gm_own_pin",
      by: "me",
      emoji: "👍",
    });

    // Clear reaction in backing store -> reconcileScopeItems tombstones with { messageId, by, emoji: "" }.
    messages["group:g2"] = [
      {
        id: "gm_own_pin",
        linkId: "group:g2",
        sender: "me",
        text: "Pinned own message",
        timestamp: 5_000,
        via: "datalink",
        reactions: { me: { e: "", n: 3, at: 5_200 } },
      },
    ];
    await manager.reconcileAndFlush();
    const g2RxTombstone = syncEngine.exportSnapshot().scopes["group:g2"]?.log.find((r) => r.itemId === "rx:gm_own_pin:me" && r.deleted);
    expect(g2RxTombstone?.payload).toEqual({ messageId: "gm_own_pin", by: "me", emoji: "" });

    // Removing gm_own_pin from the backing store causes reconcileAndFlush to tombstone the group pin.
    messages["group:g2"] = [];
    await manager.reconcileAndFlush();
    expect(syncEngine.getItem("group:g2", "pin")).toBeUndefined();
    expect(syncEngine.hasTombstone("group:g2", "pin")).toBe(true);
  });

  it("a 1:1 chat's pin and unpin made here sync as the contact's do, and never come back over another device's newer one", async () => {
    const dir = mkdtempSync(join(tmpdir(), "cli-companion-group-"));
    dirs.push(dir);
    const hub = new EventHub(join(dir, "events.jsonl"), Date.now, `seen-cli-group-${++seq}`);
    await hub.open();
    hub.onEvent(() => {});
    const message = (id: string, sender: "me" | "peer", timestamp: number): StoredMessage =>
      ({ id, linkId: "c1", sender, text: id, timestamp, via: "datalink" }) as StoredMessage;
    const { engine, setState } = stubEngine({
      messages: { c1: [message("m_me_1", "me", 1_000), message("m_peer_1", "peer", 2_000), message("m_phone", "me", 3_000)] },
    });
    const manager = new CompanionManager({
      engine,
      hub,
      runtime: { webrtc: false, transport: null, createHyperEndpoint: null },
      profileDir: dir,
      live: false,
    });
    await manager.enable({ role: "companion" });
    const internals = manager as unknown as {
      engine: {
        getItem(s: string, id: string): CompanionDeltaRecord | undefined;
        getItemRevision(s: string, id: string): number;
        hasTombstone(s: string, id: string): boolean;
        appendDelta(input: Omit<CompanionDeltaRecord, "seq" | "authorDevice" | "digest">): unknown;
      };
      chatPinShapes: Map<string, string>;
    };
    const syncEngine = internals.engine;
    const withPin = (pin: { id: string; by: string; at: number; messageId?: string }) =>
      setState({
        links: [{ id: "c1", label: "Bob", peerPubKeyZ32: "bobkey", pin }],
        groups: [],
        settings: { online: true } as Settings,
        transport: { protocol: "pkarr", relays: [] },
      } as unknown as EngineState);
    const t = Date.now();

    withPin({ id: "wire_me_1", by: "me", at: t, messageId: "m_me_1" });
    await manager.reconcileAndFlush();
    expect(syncEngine.getItem("chat:c1", "pin")?.payload).toEqual({ messageId: "m_me_1", ref: "wire_me_1", by: "me" });

    // The contact pins another: its event says so, the state follows.
    (hub as unknown as { emit(t: string, i: string, f: Record<string, unknown>): void }).emit("chat.pinned", `chat.pinned:c1:wire_peer_1:${t + 5_000}`, {
      chat: "c1",
      messageId: "m_peer_1",
      ref: "wire_peer_1",
      by: "peer",
      removed: false,
    });
    withPin({ id: "wire_peer_1", by: "peer", at: t + 5_000, messageId: "m_peer_1" });
    await manager.reconcileAndFlush();
    expect(syncEngine.getItem("chat:c1", "pin")?.payload).toMatchObject({ ref: "wire_peer_1", by: "peer" });

    // I unpin it here.
    withPin({ id: "", by: "me", at: t + 10_000 });
    await manager.reconcileAndFlush();
    expect(syncEngine.getItem("chat:c1", "pin")).toBeUndefined();
    expect(syncEngine.hasTombstone("chat:c1", "pin")).toBe(true);

    // Another device pins later, and this CLI restarts (its state still says my unpin): the newer pin stays.
    withPin({ id: "wire_me_1", by: "me", at: t + 15_000, messageId: "m_me_1" });
    await manager.reconcileAndFlush();
    const phonePin = (at: number, deleted: boolean) =>
      syncEngine.appendDelta({
        scope: "chat:c1",
        itemId: "pin",
        revision: syncEngine.getItemRevision("chat:c1", "pin") + 1,
        kind: "chat.pin",
        timestamp: at,
        deleted,
        payload: deleted ? {} : { messageId: "m_phone", ref: "wire_phone", by: "me" },
      });
    phonePin(t + 20_000, false);
    internals.chatPinShapes.clear();
    await manager.reconcileAndFlush();
    expect(syncEngine.getItem("chat:c1", "pin")?.payload).toMatchObject({ ref: "wire_phone" });

    // Another device unpins later, and this CLI restarts again: the pin does not come back.
    phonePin(t + 25_000, true);
    internals.chatPinShapes.clear();
    await manager.reconcileAndFlush();
    expect(syncEngine.getItem("chat:c1", "pin")).toBeUndefined();
    expect(syncEngine.hasTombstone("chat:c1", "pin")).toBe(true);
  });

  it("an edit event whose message names me no more (messageJson writes no `mentioned`) syncs mentioned: false", async () => {
    const dir = mkdtempSync(join(tmpdir(), "cli-companion-group-"));
    dirs.push(dir);
    const hub = new EventHub(join(dir, "events.jsonl"), Date.now, `seen-cli-group-${++seq}`);
    await hub.open();
    const { engine } = stubEngine();
    const manager = new CompanionManager({
      engine,
      hub,
      runtime: { webrtc: false, transport: null, createHyperEndpoint: null },
      profileDir: dir,
      live: false,
    });
    await manager.enable({ role: "companion" });
    const emit = (type: string, id: string, fields: Record<string, unknown>) =>
      (hub as unknown as { emit(t: string, i: string, f: Record<string, unknown>): void }).emit(type, id, fields);

    emit("group.message", "group.message:g1:gm_1", {
      group: "g1",
      message: { id: "gm_1", from: "peer", member: "alicekey", nick: "Alice", text: "Hi @me", timestamp: 1_000, mentioned: true },
    });
    emit("group.message.edited", "group.message.edited:g1:gm_1:1", {
      group: "g1",
      messageId: "gm_1",
      edits: 1,
      message: { id: "gm_1", from: "peer", member: "alicekey", nick: "Alice", text: "Hi team", timestamp: 1_000, edits: 1 },
    });

    const syncEngine = (manager as unknown as { engine: { getItem(s: string, id: string): { payload: Record<string, unknown> } | undefined } }).engine;
    expect(syncEngine.getItem("group:g1", "gm_1")?.payload).toMatchObject({ text: "Hi team", edits: 1, mentioned: false });
  });

  it("a text I forwarded from here syncs with its forwarded mark, and keeps it after an edit, for 1:1 chats and groups", async () => {
    const dir = mkdtempSync(join(tmpdir(), "cli-companion-group-"));
    dirs.push(dir);
    const hub = new EventHub(join(dir, "events.jsonl"), Date.now, `seen-cli-group-${++seq}`);
    await hub.open();
    const { engine } = stubEngine();
    const manager = new CompanionManager({
      engine,
      hub,
      runtime: { webrtc: false, transport: null, createHyperEndpoint: null },
      profileDir: dir,
      live: false,
    });
    await manager.enable({ role: "companion" });
    const emit = (type: string, id: string, fields: Record<string, unknown>) =>
      (hub as unknown as { emit(t: string, i: string, f: Record<string, unknown>): void }).emit(type, id, fields);
    const syncEngine = (manager as unknown as { engine: { getItem(s: string, id: string): { payload: Record<string, unknown> } | undefined } }).engine;
    const link = "https://pics.example.net:8443/cat.png";

    emit("message.sent", "message.sent:c1:me_fw", { chat: "c1", message: { id: "me_fw", from: "me", text: link, timestamp: 1_000, forwarded: 1 } });
    emit("group.sent", "group.sent:g1:gm_fw", { group: "g1", message: { id: "gm_fw", from: "me", member: "mekey", text: link, timestamp: 1_100, forwarded: 2 } });
    expect(syncEngine.getItem("chat:c1", "me_fw")?.payload).toMatchObject({ from: "me", forwarded: 1 });
    expect(syncEngine.getItem("group:g1", "gm_fw")?.payload).toMatchObject({ from: "me", forwarded: 2 });

    // An edit's item replaces the message's: a device that catches up later reads only it.
    emit("message.edited", "message.edited:c1:me_fw:1", { chat: "c1", messageId: "me_fw", edits: 1, message: { id: "me_fw", from: "me", text: `${link} `, timestamp: 1_000 } });
    emit("group.message.edited", "group.message.edited:g1:gm_fw:1", { group: "g1", messageId: "gm_fw", edits: 1, message: { id: "gm_fw", from: "me", member: "mekey", text: `${link} `, timestamp: 1_100 } });
    expect(syncEngine.getItem("chat:c1", "me_fw")?.payload).toMatchObject({ edits: 1, forwarded: 1 });
    expect(syncEngine.getItem("group:g1", "gm_fw")?.payload).toMatchObject({ edits: 1, forwarded: 2 });

    // A row of the profile store (catch-up after a restart) says it too; a bad hop count is not sent.
    const row = (id: string, linkId: string, forwarded: unknown): StoredMessage =>
      ({ id, linkId, sender: "me", text: link, timestamp: 2_000, via: "datalink", forwarded }) as StoredMessage;
    expect(manager.noteStoredMessage("chat:c1", row("me_row", "c1", 3))).toBe(true);
    expect(manager.noteStoredMessage("group:g1", row("gm_row", "group:g1", 4))).toBe(true);
    expect(manager.noteStoredMessage("chat:c1", row("me_bad", "c1", 0))).toBe(true);
    expect(syncEngine.getItem("chat:c1", "me_row")?.payload).toMatchObject({ forwarded: 3 });
    expect(syncEngine.getItem("group:g1", "gm_row")?.payload).toMatchObject({ forwarded: 4 });
    expect(syncEngine.getItem("chat:c1", "me_bad")?.payload).not.toHaveProperty("forwarded");
  });

  it("a refused payment's line, reported as chat.notice, syncs as the chat's row as when it was a message.received", async () => {
    const dir = mkdtempSync(join(tmpdir(), "cli-companion-group-"));
    dirs.push(dir);
    const hub = new EventHub(join(dir, "events.jsonl"), Date.now, `seen-cli-group-${++seq}`);
    await hub.open();
    const { engine } = stubEngine();
    const manager = new CompanionManager({
      engine,
      hub,
      runtime: { webrtc: false, transport: null, createHyperEndpoint: null },
      profileDir: dir,
      live: false,
    });
    await manager.enable({ role: "companion" });
    const text = "Could not receive 21 sats: The mint did not answer";
    (hub as unknown as { emit(t: string, i: string, f: Record<string, unknown>): void }).emit("chat.notice", "chat.notice:c1:peer_5_refused", {
      chat: "c1",
      message: { id: "peer_5_refused", from: "system", notice: { type: "paymentRefused", amount: 21, reason: "The mint did not answer" }, text, timestamp: 5_000 },
      notice: { type: "paymentRefused", amount: 21, reason: "The mint did not answer" },
    });

    const syncEngine = (manager as unknown as { engine: { getItem(s: string, id: string): { kind: string; payload: Record<string, unknown> } | undefined } }).engine;
    expect(syncEngine.getItem("chat:c1", "peer_5_refused")).toMatchObject({ kind: "chat.message", payload: { id: "peer_5_refused", from: "system", text } });
  });
});
