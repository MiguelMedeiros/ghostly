import "fake-indexeddb/auto";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import type { Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { CompanionRoster, CompanionSyncEngine, createIdentity, fromBase64Url, RelayTransport, toBase64Url } from "@ghostly/core";
import type { EngineState, Settings, StoredMessage } from "@ghostly/browser/shared/types";
import { CompanionManager, parseCompanionDeviceSpec, type CompanionHostEngine } from "../src/companion";
import { EventHub } from "../src/events";
import { error, ghostly, home, hyperdhtTestnet, localRelay, ok, Running } from "./support/cli";
// covers: headless.companion, devices.companion.protocol

function stubEngine(initial?: Partial<{ state: EngineState; messages: Record<string, StoredMessage[]> }>): {
  engine: CompanionHostEngine;
  messages: Record<string, StoredMessage[]>;
  setState(next: EngineState): void;
} {
  let currentState: EngineState = initial?.state ?? {
    links: [],
    groups: [],
    settings: { online: true, nick: "Pi Companion", shareProfile: true } as Settings,
    transport: { protocol: "pkarr", relays: [] },
  } as unknown as EngineState;
  const hasBackingMessages = initial?.messages !== undefined;
  const messages = initial?.messages ?? {};
  return {
    engine: {
      getState: () => currentState,
      getSettings: () => currentState.settings,
      messagePage: async ({ linkId, limit, before }) => {
        const list = messages[linkId] ?? [];
        let end = list.length;
        if (typeof before === "string") {
          const idx = list.findIndex((m) => m.id === before);
          end = idx === -1 ? 0 : idx;
        } else if (typeof before === "number") {
          const idx = list.findIndex((m) => m.timestamp >= before);
          end = idx === -1 ? list.length : idx;
        }
        const start = Math.max(0, end - limit);
        return {
          messages: list.slice(start, end),
          more: start > 0,
        };
      },
      ...(hasBackingMessages
        ? {
            getMessage: async (linkId: string, id: string) => (messages[linkId] ?? []).find((m) => m.id === id),
          }
        : {}),
    },
    messages,
    setState(next: EngineState) {
      currentState = next;
    },
  };
}

describe("CompanionManager unit, storage permissions, and Mainnet safety boundaries", () => {
  const dirs: string[] = [];
  let dbCounter = 0;

  afterEach(() => {
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  async function createUnitManager(live = false) {
    const dir = mkdtempSync(join(tmpdir(), "companion-unit-"));
    dirs.push(dir);
    const hub = new EventHub(join(dir, "events.jsonl"), Date.now, `seen-companion-${++dbCounter}`);
    await hub.open();
    const { engine, setState } = stubEngine();
    const manager = new CompanionManager({
      engine,
      hub,
      runtime: { webrtc: false, transport: null, createHyperEndpoint: null },
      profileDir: dir,
      live,
    });
    return { dir, hub, engine, setState, manager };
  }

  it("leaves untouched profiles clean and writes companion.json with 0600 permissions when enabled", async () => {
    const { dir, manager } = await createUnitManager();
    const companionPath = join(dir, "companion.json");

    expect(existsSync(companionPath)).toBe(false);
    expect(manager.status()).toEqual({
      enabled: false,
      running: false,
      role: "companion",
      deviceId: null,
      deviceKey: null,
      deviceSetSecret: null,
      scopes: {},
      scopeCounts: {},
      bufferedDeltas: 0,
      devices: [],
    });

    const sibling = createIdentity();
    const enabled = await manager.enable({
      devices: [`${sibling.pubKeyZ32}:Laptop`],
      showSecret: true,
    });
    expect(existsSync(companionPath)).toBe(true);
    if (process.platform !== "win32") {
      expect(statSync(companionPath).mode & 0o777).toBe(0o600);
    }
    expect(enabled.enabled).toBe(true);
    expect(enabled.deviceId).toMatch(/^[a-z0-9]{52}$/);
    expect(enabled.deviceKey).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(enabled.deviceSetSecret).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(enabled.devices).toHaveLength(1);
    expect(enabled.devices[0]).toMatchObject({
      deviceId: sibling.pubKeyZ32,
      role: "client",
      name: "Laptop",
      connected: false,
    });

    // Without showSecret, deviceSetSecret is masked and deviceSeed never appears in status output.
    const masked = manager.status();
    expect(masked.deviceSetSecret).toBe("<hidden>");
    expect(JSON.stringify(masked)).not.toContain("deviceSeed");

    await manager.close();
  });

  it("leaves the revoked devices as they were when companion on is refused", async () => {
    const { manager } = await createUnitManager();
    const laptop = createIdentity(), phone = createIdentity();
    const own = (await manager.enable({ devices: [`${laptop.pubKeyZ32}:Laptop`, `${phone.pubKeyZ32}:Phone`] })).deviceKey!;
    // Before, the refused line had revoked Laptop already: the next save wrote it revoked, and sync said so.
    await expect(manager.enable({ revoke: ["Laptop"], devices: ["bogus"] })).rejects.toThrow("--device takes a 52-char z-base-32 deviceId");
    await manager.enable({});
    expect(manager.status().devices.map((d) => d.name).sort()).toEqual(["Laptop", "Phone"]);
    await expect(manager.sync({ device: laptop.pubKeyZ32 })).resolves.toBeDefined();
    // And a refused line that enrolls a revoked device again had taken it off the revoked list.
    await manager.enable({ revoke: ["Phone"] });
    await expect(manager.enable({ devices: [phone.pubKeyZ32, own] })).rejects.toThrow("Cannot enroll this profile's own companion device key");
    await expect(manager.sync({ device: phone.pubKeyZ32 })).rejects.toThrow("has been revoked");
    await manager.close();
  });

  it("answers a device name nothing enrolled has as not found, in --revoke and sync alike", async () => {
    const { manager } = await createUnitManager();
    const laptop = createIdentity();
    await manager.enable({ devices: [`${laptop.pubKeyZ32}:Laptop`] });
    // Before: bad_request "device takes a 52-char z-base-32 deviceId or 43-char base64url Ed25519 key", a flag nobody has.
    const missing = { code: "not_found", message: 'No enrolled companion device "Laptp" (ghostly companion status)' };
    await expect(manager.enable({ revoke: ["Laptp"] })).rejects.toMatchObject(missing);
    await expect(manager.sync({ device: "Laptp" })).rejects.toMatchObject(missing);
    expect(manager.status().devices.map((d) => d.name)).toEqual(["Laptop"]);
    await manager.close();
  });

  it("answers a mistyped or cut deviceId with what a key looks like, under the flag typed", async () => {
    const { manager } = await createUnitManager();
    const laptop = createIdentity();
    await manager.enable({ devices: [`${laptop.pubKeyZ32}:Laptop`] });
    const mistyped = `l${laptop.pubKeyZ32.slice(1)}`; // 'l' is outside z-base-32
    const cut = laptop.pubKeyZ32.slice(0, 51);
    for (const bad of [mistyped, cut]) {
      await expect(manager.enable({ revoke: [bad] })).rejects.toMatchObject({
        code: "bad_request",
        message: expect.stringMatching(/^--revoke takes a 52-char z-base-32 deviceId/),
      });
      await expect(manager.sync({ device: bad })).rejects.toMatchObject({
        code: "bad_request",
        message: expect.stringMatching(/^<device> takes a 52-char z-base-32 deviceId/),
      });
    }
    expect(manager.status().devices.map((d) => d.name)).toEqual(["Laptop"]);
    await manager.close();
  });

  it("parses sibling device specs in z32, base64url, and explicit role forms", () => {
    const peer = createIdentity();
    expect(parseCompanionDeviceSpec(peer.pubKeyZ32, "client")).toMatchObject({ role: "client" });
    expect(parseCompanionDeviceSpec(`${toBase64Url(peer.publicKey)}:Phone`, "client")).toMatchObject({
      role: "client",
      name: "Phone",
    });
    expect(parseCompanionDeviceSpec(`companion:${peer.pubKeyZ32}:Home Pi`, "client")).toMatchObject({
      role: "companion",
      name: "Home Pi",
    });
    expect(() => parseCompanionDeviceSpec("", "client")).toThrow("--device takes <key>[:<name>]");
    expect(() => parseCompanionDeviceSpec(`${peer.pubKeyZ32}:`, "client")).toThrow("non-empty device name");
  });

  it("looks again only at the chats whose view changed on each engine state", async () => {
    const { dir, hub, manager } = await createUnitManager();
    await manager.enable({ devices: [`${createIdentity().pubKeyZ32}:Laptop`] });
    const links = Array.from({ length: 300 }, (_, i) => ({ id: `chat${String(i).padStart(12, "0")}`, label: `Contact ${i}`, peerPubKeyZ32: `peer${i}`, peerNick: `nick${i}` }));
    const stateOf = (chats: typeof links) => ({
      links: chats, groups: [], settings: { online: true, nick: "Pi Companion", shareProfile: true }, transport: { protocol: "pkarr", relays: [] },
    }) as unknown as EngineState;
    hub.sink.post({ kind: "state", state: stateOf(links) });
    const lookups = vi.spyOn(CompanionSyncEngine.prototype, "hasTombstone");
    const contactLookups = () => lookups.mock.calls.filter(([scope]) => scope === "contacts").map(([, itemId]) => itemId);
    try {
      // A new state every 50 ms under traffic, each chat's view the same object while it does not change: 2,000 chats
      // were walked whole on each, 3.4 ms a state.
      for (let i = 0; i < 20; i++) hub.sink.post({ kind: "state", state: stateOf(links) });
      expect(contactLookups()).toEqual([]);
      const renamed = links.map((link, i) => (i === 7 ? { ...link, label: "Renamed" } : link));
      hub.sink.post({ kind: "state", state: stateOf(renamed) });
      expect(contactLookups().filter((itemId) => itemId !== `contact:${links[7]!.id}`)).toEqual([]);
      // A chat gone from a state and back with the view it had: the companion forgot its shape, so it is taken again.
      hub.sink.post({ kind: "state", state: stateOf(renamed.filter((_, i) => i !== 9)) });
      hub.sink.post({ kind: "state", state: stateOf(renamed) });
    } finally {
      lookups.mockRestore();
    }
    await manager.flush();
    const saved = JSON.parse(readFileSync(join(dir, "companion.json"), "utf8")) as {
      snapshot: { scopes: Record<string, { log: { itemId: string; payload: Record<string, unknown> }[] }> };
    };
    const contacts = saved.snapshot.scopes.contacts!.log;
    expect(contacts.filter((r) => r.payload.chat === links[7]!.id).map((r) => r.payload.label)).toEqual(["Renamed"]);
    expect(new Set(contacts.map((r) => r.payload.chat)).size).toBe(300);
    expect(contacts.find((r) => r.payload.chat === links[9]!.id)).toMatchObject({ kind: "contact.upsert", payload: { label: "Contact 9" } });
    await manager.close();
  });

  it("captures live 1:1, group, contact, and safe setting deltas while strictly refusing Mainnet wallet and secret state", async () => {
    const { dir, hub, setState, manager } = await createUnitManager(true);
    const sibling = createIdentity();
    await manager.enable({ devices: [`${sibling.pubKeyZ32}:Phone`] });

    // Direct policy and schema guards reject Mainnet spends, wallet key sync, wallet scopes, Cashu tokens, and secrets.
    expect(
      manager.recordDelta(
        { scope: "chat:alice123", itemId: "m1", revision: 1, kind: "chat.message", timestamp: 100, payload: { text: "ok" } },
        { kind: "wallet.spend", network: "mainnet", explicitOwnerConfirm: true },
      ),
    ).toMatchObject({ ok: false, error: "walletMainnetForbidden" });

    expect(
      manager.recordDelta(
        { scope: "chat:alice123", itemId: "m1", revision: 1, kind: "chat.message", timestamp: 100, payload: { text: "ok" } },
        { kind: "wallet.key-sync", network: "testnet" },
      ),
    ).toMatchObject({ ok: false, error: "walletMainnetForbidden" });

    expect(
      manager.recordDelta({
        scope: "chat:alice123",
        itemId: "m-ecash",
        revision: 1,
        kind: "chat.message",
        timestamp: 100,
        payload: { text: `cashuA${"x".repeat(32)}` },
      }),
    ).toEqual({ ok: false, error: "walletMainnetForbidden" });

    expect(
      manager.recordDelta({
        scope: "chat:alice123",
        itemId: "m-seed",
        revision: 1,
        kind: "chat.message",
        timestamp: 100,
        payload: { ratchetState: "secret" },
      }),
    ).toEqual({ ok: false, error: "secretMaterialForbidden" });

    await expect(manager.sync({ scopes: ["wallet:mainnet"] })).rejects.toMatchObject({
      code: "refused",
      details: { reason: "walletMainnetForbidden" },
    });

    // Live EventHub events: payment events and payment-bearing messages are ignored; chat and group events are buffered.
    hub.emit("payment.created", "payment.created:p1", {
      chat: "alicechat1234567",
      payment: { id: "p1", amount: 500, network: "mainnet", state: "settled" },
    });
    hub.emit("message.received", "message.received:alicechat1234567:pay_msg", {
      chat: "alicechat1234567",
      message: { id: "pay_msg", from: "peer", text: "Paid 500 sats", timestamp: 1_000, payment: { id: "p1" } },
    });
    hub.emit("message.received", "message.received:alicechat1234567:peer_1", {
      chat: "alicechat1234567",
      message: { id: "peer_1", from: "peer", text: "Hello while you were away", timestamp: 1_100, nick: "Alice" },
    });
    hub.emit("message.sent", "message.sent:alicechat1234567:me_1", {
      chat: "alicechat1234567",
      message: { id: "me_1", from: "me", text: "Auto-reply from companion", timestamp: 1_200 },
    });
    hub.emit("group.message", "group.message:crewgroup123:gm_1", {
      group: "crewgroup123",
      message: { id: "gm_1", from: "peer", text: "Deploy green", timestamp: 1_300, member: sibling.pubKeyZ32, nick: "Bob" },
    });

    // State update with a contact + inviteCode + storageCredentials: secrets never enter the delta store.
    const nextState = {
      links: [
        {
          id: "alicechat1234567",
          peerPubKeyZ32: sibling.pubKeyZ32,
          label: "Alice",
          peerNick: "Alice W",
          peerVerified: true,
          inviteCode: "ghostly1secretinvite",
          wakeToken: "secretwaketoken",
        },
      ],
      groups: [
        {
          id: "crewgroup123",
          name: "Crew",
          profile: "community",
          status: "active",
          entryLink: "ghostly-group-secret-link",
          members: [{ key: sibling.pubKeyZ32, me: false }],
        },
      ],
      settings: {
        online: true,
        nick: "Pi Updated",
        shareProfile: true,
        storageCredentials: { secretAccessKey: "TOP_SECRET_S3_KEY" },
      },
      transport: { protocol: "pkarr", relays: [] },
    } as unknown as EngineState;
    setState(nextState);
    hub.sink.post({ kind: "state", state: nextState });

    const inspected = await manager.sync({
      scopes: ["chat:alicechat1234567", "group:crewgroup123", "contacts", "settings"],
    });
    const records = inspected.records as Record<string, { itemId: string; payload: Record<string, unknown> }[]>;
    expect(records["chat:alicechat1234567"].map((r) => r.itemId)).toEqual(["me_1", "peer_1"]);
    expect(records["group:crewgroup123"].map((r) => r.itemId)).toEqual(["gm_1", "meta"]);
    expect(records.contacts).toHaveLength(1);
    expect(records.contacts[0].payload).toEqual({
      chat: "alicechat1234567",
      peer: sibling.pubKeyZ32,
      label: "Alice",
      peerName: "Alice W",
      verified: true,
    });
    const rawOnDisk = readFileSync(join(dir, "companion.json"), "utf8");
    expect(rawOnDisk).not.toContain("TOP_SECRET_S3_KEY");
    expect(rawOnDisk).not.toContain("ghostly1secretinvite");
    expect(rawOnDisk).not.toContain("ghostly-group-secret-link");
    expect(rawOnDisk).not.toContain("secretwaketoken");

    await manager.close();

    // Reloading from disk preserves all buffered deltas and pending counts, while rejecting Mainnet tampering.
    const reloaded = new CompanionManager({
      engine: stubEngine({ state: nextState }).engine,
      hub,
      runtime: { webrtc: false, transport: null, createHyperEndpoint: null },
      profileDir: dir,
      live: false,
    });
    const st = reloaded.status();
    expect(st.devices[0].pendingDeltas).toBeGreaterThanOrEqual(5);
    await reloaded.close();

    const parsedDisk = JSON.parse(rawOnDisk) as { snapshot: { scopes: Record<string, unknown> } };
    parsedDisk.snapshot.scopes["wallet:mainnet"] = { headSeq: 1, minRetainedSeq: 1, log: [] };
    const tamperedBytes = JSON.stringify(parsedDisk);
    writeFileSync(join(dir, "companion.json"), tamperedBytes, { mode: 0o600 });
    chmodSync(join(dir, "companion.json"), 0o600);

    // Constructor keeps the profile host alive while disabling companion sync and surfacing the safety error.
    const tampered = new CompanionManager({
      engine: stubEngine().engine,
      hub,
      runtime: { webrtc: false, transport: null, createHyperEndpoint: null },
      profileDir: dir,
      live: false,
    });
    expect(tampered.status()).toMatchObject({
      enabled: false,
      running: false,
      error: "walletMainnetForbidden",
      errorDetail: expect.stringContaining("walletMainnetForbidden"),
    });
    await expect(tampered.enable({})).rejects.toMatchObject({
      code: "refused",
      details: { reason: "walletMainnetForbidden" },
    });
    await expect(tampered.sync()).rejects.toMatchObject({
      code: "refused",
      details: { reason: "walletMainnetForbidden" },
    });
    expect(readFileSync(join(dir, "companion.json"), "utf8")).toBe(tamperedBytes);
    await tampered.close();
  });

  it("purges chat:<id> and group:<id> scopes from memory and companion.json when a chat is removed or a group is left", async () => {
    const { dir, hub, setState, manager } = await createUnitManager(true);
    const sibling = createIdentity();
    const initialState = {
      links: [
        {
          id: "alicechat1234567",
          peerPubKeyZ32: sibling.pubKeyZ32,
          label: "Alice",
          peerNick: "Alice",
          peerVerified: true,
        },
      ],
      groups: [
        {
          id: "crewgroup123",
          name: "Crew",
          profile: "community",
          status: "active",
          members: [{ key: sibling.pubKeyZ32, me: false }],
        },
      ],
      settings: { online: true, nick: "Pi", shareProfile: true },
      transport: { protocol: "pkarr", relays: [] },
    } as unknown as EngineState;
    setState(initialState);
    await manager.enable({ devices: [`${sibling.pubKeyZ32}:Phone`] });

    hub.emit("message.received", "message.received:alicechat1234567:m1", {
      chat: "alicechat1234567",
      message: { id: "m1", from: "peer", text: "PRIVATE_CHAT_TEXT_123", timestamp: 2_000 },
    });
    hub.emit("group.message", "group.message:crewgroup123:gm1", {
      group: "crewgroup123",
      message: { id: "gm1", from: "peer", text: "PRIVATE_GROUP_TEXT_456", timestamp: 2_100, member: sibling.pubKeyZ32 },
    });
    await manager.flush();

    const beforeRemoveDisk = readFileSync(join(dir, "companion.json"), "utf8");
    expect(beforeRemoveDisk).toContain("PRIVATE_CHAT_TEXT_123");
    expect(beforeRemoveDisk).toContain("PRIVATE_GROUP_TEXT_456");

    // Remove the chat and leave the group in EngineState.
    const emptyState = {
      links: [],
      groups: [],
      settings: { online: true, nick: "Pi", shareProfile: true },
      transport: { protocol: "pkarr", relays: [] },
    } as unknown as EngineState;
    setState(emptyState);
    hub.sink.post({ kind: "state", state: emptyState });
    await manager.flush();

    const afterRemoveDisk = readFileSync(join(dir, "companion.json"), "utf8");
    expect(afterRemoveDisk).not.toContain("PRIVATE_CHAT_TEXT_123");
    expect(afterRemoveDisk).not.toContain("PRIVATE_GROUP_TEXT_456");

    const afterSync = await manager.sync({
      scopes: ["chat:alicechat1234567", "group:crewgroup123", "contacts"],
    });
    const records = afterSync.records as Record<string, unknown[]>;
    expect(records["chat:alicechat1234567"]).toEqual([]);
    expect(records["group:crewgroup123"]).toEqual([]);
    expect(records.contacts).toEqual([]);
    expect(manager.status().scopes["chat:alicechat1234567"]).toBeUndefined();
    expect(manager.status().scopes["group:crewgroup123"]).toBeUndefined();

    await manager.close();

    // Reload from disk to confirm neither scope comes back.
    const reopened = new CompanionManager({
      engine: stubEngine({ state: emptyState }).engine,
      hub,
      runtime: { webrtc: false, transport: null, createHyperEndpoint: null },
      profileDir: dir,
      live: false,
    });
    expect(reopened.status().scopes["chat:alicechat1234567"]).toBeUndefined();
    expect(reopened.status().scopes["group:crewgroup123"]).toBeUndefined();
    await reopened.close();
  });

  it("coalesces a burst of 200 incoming deltas into at most 2 debounced async 0600 disk writes and flushes on close", async () => {
    const dir = mkdtempSync(join(tmpdir(), "companion-coalesce-"));
    dirs.push(dir);
    const hub = new EventHub(join(dir, "events.jsonl"), Date.now, `seen-coalesce-${++dbCounter}`);
    await hub.open();
    const { engine } = stubEngine();
    const manager = new CompanionManager({
      engine,
      hub,
      runtime: { webrtc: false, transport: null, createHyperEndpoint: null },
      profileDir: dir,
      live: true,
      saveDebounceMs: 80,
    });
    const sibling = createIdentity();
    await manager.enable({ devices: [`${sibling.pubKeyZ32}:Laptop`] });
    const writesBefore = manager.diskWriteCount;

    for (let i = 1; i <= 200; i++) {
      const chat = `burstchat${String(i % 10).padStart(2, "0")}`;
      hub.emit("message.received", `message.received:${chat}:msg_${i}`, {
        chat,
        message: { id: `msg_${i}`, from: "peer", text: `Burst payload ${i}`, timestamp: 10_000 + i },
      });
    }

    // Synchronous event ingestion does zero blocking disk writes on the event loop.
    expect(manager.diskWriteCount - writesBefore).toBe(0);

    await manager.close();
    const writesDuringBurst = manager.diskWriteCount - writesBefore;
    expect(writesDuringBurst).toBeGreaterThanOrEqual(1);
    expect(writesDuringBurst).toBeLessThanOrEqual(2);

    const companionPath = join(dir, "companion.json");
    if (process.platform !== "win32") {
      expect(statSync(companionPath).mode & 0o777).toBe(0o600);
    }
    const raw = readFileSync(companionPath, "utf8");
    // Compact single-line JSON + trailing newline (no pretty-printed multi-line bloat).
    expect(raw.trim().split("\n")).toHaveLength(1);

    const reopened = new CompanionManager({
      engine,
      hub,
      runtime: { webrtc: false, transport: null, createHyperEndpoint: null },
      profileDir: dir,
      live: false,
    });
    expect(reopened.status().bufferedDeltas).toBeGreaterThanOrEqual(200);
    await reopened.close();
  });

  it("never overwrites a corrupt or truncated companion.json and refuses companion on with reason corrupt", async () => {
    const { dir, hub, manager } = await createUnitManager(false);
    const sibling = createIdentity();
    const initial = await manager.enable({ devices: [`${sibling.pubKeyZ32}:Phone`], showSecret: true });
    await manager.close();

    const companionPath = join(dir, "companion.json");
    const fullText = readFileSync(companionPath, "utf8");
    const truncatedText = fullText.slice(0, fullText.length - 4);
    writeFileSync(companionPath, truncatedText, { mode: 0o600 });

    const broken = new CompanionManager({
      engine: stubEngine().engine,
      hub,
      runtime: { webrtc: false, transport: null, createHyperEndpoint: null },
      profileDir: dir,
      live: false,
    });
    expect(broken.status()).toMatchObject({
      enabled: false,
      running: false,
      error: "corrupt",
      deviceId: null,
      devices: [],
    });
    await expect(broken.enable({})).rejects.toMatchObject({
      code: "refused",
      details: { reason: "corrupt" },
    });
    // Truncated file is preserved byte-for-byte rather than overwritten with a new deviceId/secret.
    expect(readFileSync(companionPath, "utf8")).toBe(truncatedText);
    expect(initial.deviceId).toBeTruthy();
    await broken.close();
  });

  it("reconciles deleted and edited chat and group messages while disabled and on seedFromCurrentEngine and startLive", async () => {
    const dir = mkdtempSync(join(tmpdir(), "companion-reconcile-unit-"));
    dirs.push(dir);
    const hub = new EventHub(join(dir, "events.jsonl"), Date.now, `seen-reconcile-unit-${++dbCounter}`);
    await hub.open();
    const sibling = createIdentity();
    const state = {
      links: [
        {
          id: "alicechat1234567",
          peerPubKeyZ32: sibling.pubKeyZ32,
          label: "Alice",
          peerNick: "Alice",
          peerVerified: true,
        },
      ],
      groups: [
        {
          id: "crewgroup123",
          name: "Crew",
          profile: "community",
          status: "active",
          members: [{ key: sibling.pubKeyZ32, me: false }],
        },
      ],
      settings: { online: true, nick: "Pi", shareProfile: true },
      transport: { protocol: "pkarr", relays: [] },
    } as unknown as EngineState;

    const { engine, messages } = stubEngine({
      state,
      messages: {
        alicechat1234567: [
          { linkId: "alicechat1234567", id: "m_event_del", text: "OFF_EVENT_DELETE_TEXT", sender: "me", timestamp: 1_000, via: "datalink" },
          { linkId: "alicechat1234567", id: "m_store_del", text: "STORE_RECONCILE_DELETE_TEXT", sender: "peer", timestamp: 1_100, via: "datalink" },
          { linkId: "alicechat1234567", id: "m_store_edit", text: "STORE_BEFORE_EDIT_TEXT", sender: "me", timestamp: 1_200, via: "datalink" },
          { linkId: "alicechat1234567", id: "m_keep", text: "STILL_PRESENT_TEXT", sender: "peer", timestamp: 1_300, via: "datalink" },
        ],
        "group:crewgroup123": [
          { linkId: "group:crewgroup123", id: "gm_store_del", text: "GROUP_RECONCILE_DELETE_TEXT", sender: "me", timestamp: 2_000, via: "datalink" },
          { linkId: "group:crewgroup123", id: "gm_store_edit", text: "GROUP_BEFORE_EDIT_TEXT", sender: "me", timestamp: 2_100, via: "datalink" },
        ],
      },
    });

    const manager = new CompanionManager({
      engine,
      hub,
      runtime: { webrtc: false, transport: null, createHyperEndpoint: null },
      profileDir: dir,
      live: true,
      saveDebounceMs: 10,
    });
    await manager.enable({ devices: [`${sibling.pubKeyZ32}:Laptop`] });

    // Attach a reaction on m_store_del to verify it is tombstoned when m_store_del is reconciled out.
    hub.emit("message.reaction", "message.reaction:alicechat1234567:m_store_del:me", {
      chat: "alicechat1234567",
      messageId: "m_store_del",
      by: "me",
      emoji: "+",
    });
    await manager.flush();

    const companionPath = join(dir, "companion.json");
    expect(readFileSync(companionPath, "utf8")).toContain("OFF_EVENT_DELETE_TEXT");
    expect(readFileSync(companionPath, "utf8")).toContain("STORE_RECONCILE_DELETE_TEXT");
    expect(readFileSync(companionPath, "utf8")).toContain("GROUP_RECONCILE_DELETE_TEXT");

    // Disable companion mode: deletions for already-stored items still update companion.json, while new messages stay out.
    await manager.disable();
    messages.alicechat1234567 = messages.alicechat1234567.filter((m) => m.id !== "m_event_del");
    hub.emit("message.deleted", "message.deleted:alicechat1234567:m_event_del", {
      chat: "alicechat1234567",
      messageId: "m_event_del",
    });
    hub.emit("message.received", "message.received:alicechat1234567:m_while_off", {
      chat: "alicechat1234567",
      message: { id: "m_while_off", from: "peer", text: "ARRIVED_WHILE_DISABLED", timestamp: 1_500 },
    });
    await manager.flush();

    const diskWhileOff = readFileSync(companionPath, "utf8");
    expect(diskWhileOff).not.toContain("OFF_EVENT_DELETE_TEXT");
    expect(diskWhileOff).not.toContain("ARRIVED_WHILE_DISABLED");

    // Mutate the backing store directly (as in an offline one-shot delete/edit with no daemon running), then re-enable.
    messages.alicechat1234567 = messages.alicechat1234567
      .filter((m) => m.id !== "m_store_del")
      .map((m) => (m.id === "m_store_edit" ? { ...m, text: "STORE_AFTER_EDIT_TEXT", edit: { seq: 1, at: 1_600 } as StoredMessage["edit"] } : m));
    messages["group:crewgroup123"] = messages["group:crewgroup123"]
      .filter((m) => m.id !== "gm_store_del")
      .map((m) => (m.id === "gm_store_edit" ? { ...m, text: "GROUP_AFTER_EDIT_TEXT", edit: { seq: 1, at: 2_600 } as StoredMessage["edit"] } : m));

    await manager.enable({});

    const diskAfterOn = readFileSync(companionPath, "utf8");
    expect(diskAfterOn).not.toContain("OFF_EVENT_DELETE_TEXT");
    expect(diskAfterOn).not.toContain("STORE_RECONCILE_DELETE_TEXT");
    expect(diskAfterOn).not.toContain("STORE_BEFORE_EDIT_TEXT");
    expect(diskAfterOn).not.toContain("GROUP_RECONCILE_DELETE_TEXT");
    expect(diskAfterOn).not.toContain("GROUP_BEFORE_EDIT_TEXT");
    expect(diskAfterOn).toContain("STORE_AFTER_EDIT_TEXT");
    expect(diskAfterOn).toContain("GROUP_AFTER_EDIT_TEXT");
    expect(diskAfterOn).toContain("STILL_PRESENT_TEXT");

    const parsedAfterOn = JSON.parse(diskAfterOn) as {
      snapshot: { scopes: Record<string, { log: { itemId: string; kind: string; deleted?: boolean; payload: Record<string, unknown> }[] }> };
    };
    const chatLog = parsedAfterOn.snapshot.scopes["chat:alicechat1234567"].log;
    expect(chatLog.find((e) => e.itemId === "m_event_del")).toMatchObject({ kind: "chat.delete", deleted: true, payload: {} });
    expect(chatLog.find((e) => e.itemId === "m_store_del")).toMatchObject({ kind: "chat.delete", deleted: true, payload: {} });
    expect(chatLog.find((e) => e.itemId === "rx:m_store_del:me")).toMatchObject({ kind: "chat.reaction", deleted: true, payload: {} });
    const groupLog = parsedAfterOn.snapshot.scopes["group:crewgroup123"].log;
    expect(groupLog.find((e) => e.itemId === "gm_store_del")).toMatchObject({ kind: "group.delete", deleted: true, payload: {} });

    const synced = await manager.sync({ scopes: ["chat:alicechat1234567", "group:crewgroup123"] });
    const records = synced.records as Record<string, { itemId: string; payload: Record<string, unknown> }[]>;
    expect(records["chat:alicechat1234567"].map((r) => [r.itemId, r.payload.text])).toEqual([
      ["m_keep", "STILL_PRESENT_TEXT"],
      ["m_store_edit", "STORE_AFTER_EDIT_TEXT"],
    ]);
    expect(records["group:crewgroup123"].filter((r) => r.itemId !== "meta").map((r) => [r.itemId, r.payload.text])).toEqual([
      ["gm_store_edit", "GROUP_AFTER_EDIT_TEXT"],
    ]);

    await manager.close();

    // Also verify startLive() on a fresh daemon restart reconciles items removed while the daemon was stopped.
    messages.alicechat1234567 = messages.alicechat1234567.filter((m) => m.id !== "m_keep");
    const restarted = new CompanionManager({
      engine,
      hub,
      runtime: { webrtc: false, transport: null, createHyperEndpoint: null },
      profileDir: dir,
      live: true,
      saveDebounceMs: 10,
    });
    await restarted.startLive();
    expect(readFileSync(companionPath, "utf8")).not.toContain("STILL_PRESENT_TEXT");
    const afterRestart = await restarted.sync({ scopes: ["chat:alicechat1234567"] });
    expect((afterRestart.records as Record<string, { itemId: string }[]>)["chat:alicechat1234567"].map((r) => r.itemId)).toEqual(["m_store_edit"]);

    // Verify close() on a live manager reconciles and flushes messages stored right before shutdown (with no EventHub event yet).
    messages.alicechat1234567.push({
      linkId: "alicechat1234567",
      id: "m_right_before_stop",
      text: "STORED_JUST_BEFORE_STOP",
      sender: "peer",
      timestamp: 3_000,
      via: "datalink",
    });
    await restarted.close();
    expect(readFileSync(companionPath, "utf8")).toContain("STORED_JUST_BEFORE_STOP");
  });

  it("scans only scope keys on EngineState updates without building snapshots across 20,000 buffered items", async () => {
    const dir = mkdtempSync(join(tmpdir(), "companion-state-perf-"));
    dirs.push(dir);
    const hub = new EventHub(join(dir, "events.jsonl"), Date.now, `seen-state-perf-${++dbCounter}`);
    await hub.open();
    const sibling = createIdentity();

    const chatIds = Array.from({ length: 20 }, (_, i) => `chat_${String(i).padStart(2, "0")}_perf`);
    const makeState = (ids: readonly string[]) =>
      ({
        links: ids.map((id) => ({
          id,
          peerPubKeyZ32: sibling.pubKeyZ32,
          label: id,
          peerNick: id,
          peerVerified: true,
        })),
        groups: [],
        settings: { online: true, nick: "Pi", shareProfile: true },
        transport: { protocol: "pkarr", relays: [] },
      }) as unknown as EngineState;

    const fullState = makeState(chatIds);
    const { engine, setState } = stubEngine({ state: fullState, messages: {} });
    const manager = new CompanionManager({
      engine,
      hub,
      runtime: { webrtc: false, transport: null, createHyperEndpoint: null },
      profileDir: dir,
      live: true,
      saveDebounceMs: 500,
    });
    await manager.enable({ devices: [`${sibling.pubKeyZ32}:Laptop`] });

    for (const id of chatIds) {
      for (let m = 0; m < 1_000; m++) {
        manager.recordDelta({
          scope: `chat:${id}`,
          itemId: `m_${m}`,
          revision: 1,
          kind: "chat.message",
          timestamp: 10_000 + m,
          payload: { id: `m_${m}`, from: "peer", text: `line ${m}`, timestamp: 10_000 + m },
        });
      }
    }

    const spyAll = vi.spyOn(CompanionSyncEngine.prototype, "getAllSnapshots");
    const spyScope = vi.spyOn(CompanionSyncEngine.prototype, "getScopeSnapshot");
    try {
      const enabledStates = Array.from({ length: 10 }, () => makeState(chatIds));
      const t0 = performance.now();
      for (const st of enabledStates) {
        hub.sink.post({ kind: "state", state: st });
      }
      const enabledElapsedMs = performance.now() - t0;

      await manager.disable();
      const disabledStates = Array.from({ length: 10 }, () => makeState(chatIds));
      const t1 = performance.now();
      for (const st of disabledStates) {
        hub.sink.post({ kind: "state", state: st });
      }
      const disabledElapsedMs = performance.now() - t1;

      expect(spyAll).toHaveBeenCalledTimes(0);
      expect(spyScope).toHaveBeenCalledTimes(0);
      expect(enabledElapsedMs).toBeLessThan(20);
      expect(disabledElapsedMs).toBeLessThan(20);

      // Removing one chat while disabled (or enabled) still purges that scope in O(scopes) without getAllSnapshots.
      const reducedIds = chatIds.filter((id) => id !== "chat_07_perf");
      const reducedState = makeState(reducedIds);
      setState(reducedState);
      hub.sink.post({ kind: "state", state: reducedState });

      expect(spyAll).toHaveBeenCalledTimes(0);
      expect(spyScope).toHaveBeenCalledTimes(0);
      expect(manager.status().scopeCounts["chat:chat_07_perf"]).toBeUndefined();
      expect(manager.status().scopeCounts["chat:chat_00_perf"]).toBe(1_000);
    } finally {
      spyAll.mockRestore();
      spyScope.mockRestore();
      await manager.close();
    }
  });

  it("keeps a sibling's newer setting and contact label after a restart instead of writing this device's older values back", async () => {
    const dir = mkdtempSync(join(tmpdir(), "companion-unit-restart-"));
    dirs.push(dir);
    const peer = createIdentity();
    const laptop = createIdentity();
    const stateWith = (nick: string, label: string) =>
      ({
        links: [{ id: "alicechat1234567", peerPubKeyZ32: peer.pubKeyZ32, label, peerNick: "Alice", peerVerified: false }],
        groups: [],
        settings: { online: true, nick, shareProfile: true },
        transport: { protocol: "pkarr", relays: [] },
      }) as unknown as EngineState;
    const stub = stubEngine({ state: stateWith("Old", "alice") });
    const open = async () => {
      const hub = new EventHub(join(dir, `events-${++dbCounter}.jsonl`), Date.now, `seen-companion-restart-${dbCounter}`);
      await hub.open();
      const manager = new CompanionManager({
        engine: stub.engine,
        hub,
        runtime: { webrtc: false, transport: null, createHyperEndpoint: null },
        profileDir: dir,
        live: false,
        saveDebounceMs: 0,
      });
      const engine = () => (manager as unknown as { engine: CompanionSyncEngine }).engine;
      return { hub, manager, engine };
    };

    const first = await open();
    const ownId = (await first.manager.enable({ devices: [`${laptop.pubKeyZ32}:Laptop`] })).deviceId!;
    expect(first.engine().getItem("settings", "nick")).toMatchObject({ authorDevice: ownId, payload: { value: "Old" } });

    // The Laptop's newer nick and chat name arrive (the CLI keeps its own engine's values: it does not take them in).
    const laptopEngine = new CompanionSyncEngine({
      deviceKey: laptop.publicKey,
      role: "client",
      roster: new CompanionRoster(new Uint8Array(32).fill(7), [{ key: laptop.publicKey, role: "client" }]),
    });
    const nick = laptopEngine.appendDelta({
      scope: "settings",
      itemId: "nick",
      revision: 5,
      kind: "setting.set",
      timestamp: 5_000,
      payload: { key: "nick", value: "NewFromLaptop" },
    });
    const contact = laptopEngine.appendDelta({
      scope: "contacts",
      itemId: "contact:alicechat1234567",
      revision: 5,
      kind: "contact.upsert",
      timestamp: 5_000,
      payload: { chat: "alicechat1234567", peer: peer.pubKeyZ32, label: "Alice (work)", peerName: "Alice", verified: false },
    });
    if (!nick.ok || !contact.ok) throw new Error("sibling records");
    expect(first.engine().applyDeltas([nick.value, contact.value]).ok).toBe(true);
    (first.manager as unknown as { scheduleSave(): void }).scheduleSave();
    await first.manager.close();

    // Restart: the next run hears the profile's state as it is (nick "Old", label "alice").
    const second = await open();
    second.hub.sink.post({ kind: "state", state: stub.engine.getState() });
    expect(second.engine().getItem("settings", "nick")).toMatchObject({ revision: 5, authorDevice: laptop.pubKeyZ32, payload: { value: "NewFromLaptop" } });
    expect(second.engine().getItem("contacts", "contact:alicechat1234567")).toMatchObject({
      revision: 5,
      authorDevice: laptop.pubKeyZ32,
      payload: { label: "Alice (work)" },
    });

    // A real change on this device still goes out.
    stub.setState(stateWith("Mine", "alice home"));
    second.hub.sink.post({ kind: "state", state: stub.engine.getState() });
    expect(second.engine().getItem("settings", "nick")).toMatchObject({ revision: 6, authorDevice: ownId, payload: { value: "Mine" } });
    expect(second.engine().getItem("contacts", "contact:alicechat1234567")).toMatchObject({ authorDevice: ownId, payload: { label: "alice home" } });
    await second.manager.close();
  });
});

describe("ghostly companion CLI and two-daemon E2E sync over loopback", { timeout: 180_000 }, () => {
  let relays: { url: string; server: Server }[] = [];
  let dht: { bootstrap: string; destroy(): Promise<void> };
  let env: NodeJS.ProcessEnv;
  const running: Running[] = [];
  const companionHome = home("companion-pi");
  const laptopHome = home("companion-laptop");
  const aliceHome = home("companion-alice");

  const as = (dir: string, args: string[], input?: string) => ghostly(["--home", dir, ...args], { env, input });

  async function startDaemon(dir: string): Promise<Running> {
    const daemon = new Running(["--home", dir, "daemon"], env);
    running.push(daemon);
    await daemon.waitFor((l) => l.daemon === "ready");
    return daemon;
  }

  beforeAll(async () => {
    relays = await Promise.all([localRelay(), localRelay()]);
    dht = await hyperdhtTestnet();
    env = {
      GHOSTLY_HYPERDHT_BOOTSTRAP: dht.bootstrap,
      GHOSTLY_PKARR_RELAYS: relays.map((r) => r.url).join(","),
      GHOSTLY_CALL_BIND: "127.0.0.1",
      GHOSTLY_TEST_RELAY_REQUESTS_PER_MINUTE: "1000",
    };
  }, 30_000);

  afterAll(async () => {
    await Promise.all(running.map((r) => r.stop()));
    await dht?.destroy();
    for (const relay of relays) relay.server.close();
  }, 30_000);

  it("validates CLI usage, buffers 24/7 offline chat and group traffic, converges on sibling reconnect, emits companion.* events, and enforces revocation", async () => {
    // CLI usage and refusal checks before any daemon runs.
    error(await as(companionHome, ["companion"]), "usage", 2);
    error(await as(companionHome, ["companion", "on", "--secret-file", ""]), "usage", 2);
    error(await as(companionHome, ["companion", "sync", "--scope", "wallet:mainnet"]), "refused", 1);

    // Start the 24/7 companion daemon and external contact Alice's daemon.
    await startDaemon(companionHome);
    await startDaemon(aliceHome);

    // Listen for companion.* stream events on the companion daemon.
    const since0 = (ok(await as(companionHome, ["status"])).events as { lastSeq: number }).lastSeq;
    const listener = new Running(["--home", companionHome, "listen", "--since", String(since0), "--type", "companion."], env);
    running.push(listener);

    // Initialize companion mode on the Pi daemon and client mode on the Laptop profile (still offline).
    const piInit = ok(await as(companionHome, ["companion", "on", "--show-secret"]));
    const sharedSecret = String(piInit.deviceSetSecret);
    const piKey = String(piInit.deviceKey);
    const piDeviceId = String(piInit.deviceId);
    expect(sharedSecret).toMatch(/^[A-Za-z0-9_-]{43}$/);

    const companionFile = join(companionHome, "profiles", "default", "companion.json");
    expect(existsSync(companionFile)).toBe(true);
    if (process.platform !== "win32") {
      expect(statSync(companionFile).mode & 0o777).toBe(0o600);
    }

    const laptopInit = ok(
      await as(
        laptopHome,
        ["companion", "on", "--role", "client", "--secret-file", "-", "--device", `companion:${piKey}:Home Pi`],
        `${sharedSecret}\n`,
      ),
    );
    const laptopKey = String(laptopInit.deviceKey);
    const laptopDeviceId = String(laptopInit.deviceId);
    expect(laptopInit.deviceSetSecret).toBe("<hidden>");

    // Enroll the Laptop on the Pi daemon.
    const piEnrolled = ok(await as(companionHome, ["companion", "on", "--device", `${laptopKey}:Laptop`]));
    expect((piEnrolled.devices as { name: string }[])[0].name).toBe("Laptop");
    await listener.waitFor((e) => e.type === "companion.enabled" && e.deviceId === piDeviceId);

    // Pair a 1:1 chat and a group with Alice while the Laptop daemon is completely offline!
    const created = ok(await as(companionHome, ["invite", "create", "--label", "alice"]));
    const chatId = String(created.chat);
    const aliceJoin = ok(await as(aliceHome, ["invite", "join", "--label", "pi"], `${String(created.invite)}\n`));
    const aliceChatId = String(aliceJoin.chat);
    ok(await as(companionHome, ["chat", "wait", chatId, "--until", "live", "--timeout", "30"]));
    ok(await as(aliceHome, ["chat", "wait", aliceChatId, "--until", "live", "--timeout", "30"]));

    ok(await as(aliceHome, ["send", aliceChatId, "Offline ping 1 from Alice", "--wait", "delivered"]));
    ok(await as(aliceHome, ["send", aliceChatId, "Offline ping 2 from Alice", "--wait", "delivered"]));
    ok(await as(companionHome, ["send", chatId, "Buffered reply from Pi", "--wait", "delivered"]));

    const groupCreated = ok(await as(companionHome, ["group", "create", "Ops Room"]));
    const groupId = String(groupCreated.group);
    const groupLink = ok(await as(companionHome, ["group", "link", groupId]));
    ok(await as(aliceHome, ["group", "join"], `${String(groupLink.link)}\n`));
    // Wait until Alice is admitted and sends a group message while Laptop is still offline.
    const until = Date.now() + 30_000;
    while (Date.now() < until) {
      const g = ok(await as(aliceHome, ["group", "show", groupId]));
      if (g.status === "active") break;
      await new Promise((r) => setTimeout(r, 400));
    }
    ok(await as(aliceHome, ["group", "send", groupId, "Group alert while laptop slept", "--wait", "sent"]));
    // Give the group message a brief moment to arrive on companionHome.
    const msgDeadline = Date.now() + 15_000;
    while (Date.now() < msgDeadline) {
      const st = ok(await as(companionHome, ["companion", "status"]));
      const scopes = st.scopes as Record<string, number>;
      if ((scopes[`group:${groupId}`] ?? 0) >= 2) break;
      await new Promise((r) => setTimeout(r, 250));
    }

    const beforeReconnect = ok(await as(companionHome, ["companion", "status"]));
    const laptopBefore = (beforeReconnect.devices as { deviceId: string; connected: boolean; pendingDeltas: number }[])[0];
    expect(laptopBefore.deviceId).toBe(laptopDeviceId);
    expect(laptopBefore.connected).toBe(false);
    expect(laptopBefore.pendingDeltas).toBeGreaterThanOrEqual(5);

    // Now start the Laptop daemon and run `ghostly companion sync` to converge all offline deltas!
    const laptopDaemon = await startDaemon(laptopHome);
    // Wake Pi's link if it backed off while Laptop was offline, then run sync from Laptop and await both calls cleanly.
    const piWakeSync = as(companionHome, ["companion", "sync", "--timeout", "20"]);
    await listener.waitFor((e) => e.type === "companion.connected" && e.peerDeviceId === laptopDeviceId, 30_000);

    const [piWakeRes, laptopSyncRes] = await Promise.all([
      piWakeSync,
      as(laptopHome, [
        "companion",
        "sync",
        "--scope",
        `chat:${chatId}`,
        "--scope",
        `group:${groupId}`,
        "--scope",
        "contacts",
        "--scope",
        "settings",
        "--timeout",
        "20",
      ]),
    ]);
    ok(piWakeRes);
    const synced = ok(laptopSyncRes);
    expect(synced.syncedDevices).toBe(1);
    const syncedPeer = (synced.devices as { deviceId: string; connected: boolean; synced: boolean; pendingDeltas: number }[])[0];
    expect(syncedPeer).toMatchObject({
      deviceId: piDeviceId,
      connected: true,
      synced: true,
      pendingDeltas: 0,
    });

    await listener.waitFor((e) => e.type === "companion.synced" && e.peerDeviceId === laptopDeviceId, 20_000);

    const records = synced.records as Record<string, { kind: string; payload: Record<string, unknown> }[]>;
    const chatTexts = records[`chat:${chatId}`].map((r) => r.payload.text);
    expect(chatTexts).toContain("Offline ping 1 from Alice");
    expect(chatTexts).toContain("Offline ping 2 from Alice");
    expect(chatTexts).toContain("Buffered reply from Pi");
    const groupTexts = records[`group:${groupId}`].filter((r) => r.kind === "group.message").map((r) => r.payload.text);
    expect(groupTexts).toContain("Group alert while laptop slept");
    expect(records.contacts.some((r) => r.payload.label === "alice")).toBe(true);

    // Verify Pi's pendingDeltas for Laptop converged to 0.
    const piAfterSync = ok(await as(companionHome, ["companion", "status"]));
    expect((piAfterSync.devices as { pendingDeltas: number }[])[0].pendingDeltas).toBe(0);

    // Revoke Laptop on Pi: emits companion.revoked, closes the channel, and blocks post-revocation deltas.
    const afterRevoke = ok(await as(companionHome, ["companion", "on", "--revoke", laptopDeviceId]));
    expect(afterRevoke.devices).toEqual([]);
    await listener.waitFor((e) => e.type === "companion.revoked" && e.peerDeviceId === laptopDeviceId, 10_000);

    ok(await as(aliceHome, ["send", aliceChatId, "Post-revocation secret message", "--wait", "delivered"]));
    const laptopPostRevoke = ok(await as(laptopHome, ["companion", "sync", "--scope", `chat:${chatId}`, "--timeout", "2"]));
    const postTexts = ((laptopPostRevoke.records as Record<string, { payload: Record<string, unknown> }[]>)[`chat:${chatId}`] ?? []).map(
      (r) => r.payload.text,
    );
    expect(postTexts).not.toContain("Post-revocation secret message");

    // Turn companion mode off on Pi: emits companion.disabled while keeping buffered deltas on disk.
    const disabled = ok(await as(companionHome, ["companion", "off"]));
    expect(disabled.enabled).toBe(false);
    expect(Number(disabled.bufferedDeltas)).toBeGreaterThan(0);
    await listener.waitFor((e) => e.type === "companion.disabled" && e.deviceId === piDeviceId, 10_000);

    await laptopDaemon.stop();

    // Non-companion CLI commands (openHost) remain usable even when companion.json is tampered or truncated.
    const degradedHome = home("companion-degraded");
    ok(await as(degradedHome, ["companion", "on"]));
    const degradedFile = join(degradedHome, "profiles", "default", "companion.json");
    const degradedOrig = readFileSync(degradedFile, "utf8");

    // 1. Tampered snapshot (`wallet:mainnet`): `ghostly status` still succeeds; `companion status` shows error; `companion on` refuses.
    const tamperedJson = JSON.parse(degradedOrig) as { snapshot: { scopes: Record<string, unknown> } };
    tamperedJson.snapshot.scopes["wallet:mainnet"] = { headSeq: 1, minRetainedSeq: 1, log: [] };
    writeFileSync(degradedFile, JSON.stringify(tamperedJson), { mode: 0o600 });
    ok(await as(degradedHome, ["status"]));
    const degradedStatus = ok(await as(degradedHome, ["companion", "status"]));
    expect(degradedStatus).toMatchObject({ enabled: false, error: "walletMainnetForbidden" });
    error(await as(degradedHome, ["companion", "on"]), "refused", 1);

    // 2. Truncated `companion.json`: `ghostly status` still succeeds; `companion on` refuses without overwriting the file.
    const truncated = degradedOrig.slice(0, 24);
    writeFileSync(degradedFile, truncated, { mode: 0o600 });
    ok(await as(degradedHome, ["status"]));
    expect(ok(await as(degradedHome, ["companion", "status"]))).toMatchObject({ enabled: false, error: "corrupt" });
    error(await as(degradedHome, ["companion", "on"]), "refused", 1);
    expect(readFileSync(degradedFile, "utf8")).toBe(truncated);
  });

  it("purges a removed chat and a left group across both Laptop and Pi over bidirectional catch-up without resurrection, persists on reload, and allows newer re-join", async () => {
    const { createHyperEndpoint } = await import("../../../native/transports/hyperdht/endpoint.mjs");
    const piDir = mkdtempSync(join(tmpdir(), "companion-bidir-pi-"));
    const laptopDir = mkdtempSync(join(tmpdir(), "companion-bidir-laptop-"));
    const peerIdentity = createIdentity();
    let seenCounter = 0;

    const makePeerManager = async (dir: string, initialState?: EngineState) => {
      const hub = new EventHub(join(dir, "events.jsonl"), Date.now, `seen-bidir-${++seenCounter}`);
      await hub.open();
      const { engine, setState } = stubEngine(initialState ? { state: initialState } : undefined);
      const transport = new RelayTransport({ relays: relays.map((r) => r.url) });
      const hyperFactory = (seedB64: string) =>
        createHyperEndpoint(fromBase64Url(seedB64), { bootstrap: [dht.bootstrap], host: "127.0.0.1" });
      const manager = new CompanionManager({
        engine,
        hub,
        runtime: { webrtc: false, transport, createHyperEndpoint: hyperFactory },
        profileDir: dir,
        live: true,
        saveDebounceMs: 20,
      });
      await manager.startLive();
      return {
        hub,
        setState,
        manager,
        stop: async () => {
          await manager.close();
          (transport as { close?: () => void }).close?.();
        },
      };
    };

    try {
      const activeState = {
        links: [
          {
            id: "alicechat1234567",
            peerPubKeyZ32: peerIdentity.pubKeyZ32,
            label: "Alice",
            peerNick: "Alice",
            peerVerified: true,
          },
        ],
        groups: [
          {
            id: "crewgroup123",
            name: "Crew",
            profile: "community",
            status: "active",
            members: [{ key: peerIdentity.pubKeyZ32, me: false }],
          },
        ],
        settings: { online: true, nick: "Pi", shareProfile: true },
        transport: { protocol: "pkarr", relays: [] },
      } as unknown as EngineState;

      const pi = await makePeerManager(piDir, activeState);
      const laptop = await makePeerManager(laptopDir);

      const piOn = await pi.manager.enable({ showSecret: true });
      const laptopOn = await laptop.manager.enable({
        role: "client",
        deviceSetSecret: piOn.deviceSetSecret!,
        devices: [`companion:${piOn.deviceKey!}:Pi`],
      });
      await pi.manager.enable({ devices: [`client:${laptopOn.deviceKey!}:Laptop`] });

      pi.hub.emit("message.received", "message.received:alicechat1234567:m1", {
        chat: "alicechat1234567",
        message: { id: "m1", from: "peer", text: "PRIVATE_CHAT", timestamp: 5_000 },
      });
      pi.hub.emit("group.message", "group.message:crewgroup123:gm1", {
        group: "crewgroup123",
        message: { id: "gm1", from: "peer", text: "PRIVATE_GROUP", timestamp: 5_100, member: peerIdentity.pubKeyZ32 },
      });

      // Bidirectional sync 1: Laptop and Pi both hold PRIVATE_CHAT and PRIVATE_GROUP.
      const sync1Laptop = await laptop.manager.sync({
        scopes: ["chat:alicechat1234567", "group:crewgroup123", "contacts"],
        timeoutSeconds: 20,
      });
      await pi.manager.sync({ timeoutSeconds: 20 });
      expect((sync1Laptop.records as Record<string, { payload: Record<string, unknown> }[]>)["chat:alicechat1234567"].map((r) => r.payload.text)).toContain(
        "PRIVATE_CHAT",
      );
      expect(readFileSync(join(laptopDir, "companion.json"), "utf8")).toContain("PRIVATE_CHAT");
      expect(readFileSync(join(laptopDir, "companion.json"), "utf8")).toContain("PRIVATE_GROUP");

      // Pi removes the chat AND leaves/forgets the group.
      const emptyState = {
        links: [],
        groups: [],
        settings: { online: true, nick: "Pi", shareProfile: true },
        transport: { protocol: "pkarr", relays: [] },
      } as unknown as EngineState;
      pi.setState(emptyState);
      pi.hub.sink.post({ kind: "state", state: emptyState });
      await pi.manager.flush();

      // Bidirectional catch-up in BOTH directions (Laptop -> Pi and Pi -> Laptop, twice): neither peer resurrects either scope!
      await laptop.manager.sync({ timeoutSeconds: 15 });
      await pi.manager.sync({ timeoutSeconds: 15 });
      const afterLaptop = await laptop.manager.sync({
        scopes: ["chat:alicechat1234567", "group:crewgroup123", "contacts"],
        timeoutSeconds: 15,
      });
      const afterPi = await pi.manager.sync({
        scopes: ["chat:alicechat1234567", "group:crewgroup123", "contacts"],
        timeoutSeconds: 15,
      });

      expect((afterPi.records as Record<string, unknown[]>)["chat:alicechat1234567"]).toEqual([]);
      expect((afterPi.records as Record<string, unknown[]>)["group:crewgroup123"]).toEqual([]);
      expect((afterLaptop.records as Record<string, unknown[]>)["chat:alicechat1234567"]).toEqual([]);
      expect((afterLaptop.records as Record<string, unknown[]>)["group:crewgroup123"]).toEqual([]);

      await pi.stop();
      await laptop.stop();

      const piDiskAfterPurge = readFileSync(join(piDir, "companion.json"), "utf8");
      const laptopDiskAfterPurge = readFileSync(join(laptopDir, "companion.json"), "utf8");
      expect(piDiskAfterPurge).not.toContain("PRIVATE_CHAT");
      expect(piDiskAfterPurge).not.toContain("PRIVATE_GROUP");
      expect(laptopDiskAfterPurge).not.toContain("PRIVATE_CHAT");
      expect(laptopDiskAfterPurge).not.toContain("PRIVATE_GROUP");

      // Reload BOTH managers from companion.json, run bidirectional sync again, and confirm both stay empty.
      const piReload = await makePeerManager(piDir, emptyState);
      const laptopReload = await makePeerManager(laptopDir);
      await laptopReload.manager.sync({ timeoutSeconds: 15 });
      const piReloadInspect = await piReload.manager.sync({
        scopes: ["chat:alicechat1234567", "group:crewgroup123"],
        timeoutSeconds: 15,
      });
      expect((piReloadInspect.records as Record<string, unknown[]>)["chat:alicechat1234567"]).toEqual([]);
      expect((piReloadInspect.records as Record<string, unknown[]>)["group:crewgroup123"]).toEqual([]);

      // A remote `contact.upsert` from Pi alone must NOT un-drop Laptop's purged scopes while Laptop still holds emptyState.
      piReload.setState(activeState);
      piReload.hub.sink.post({ kind: "state", state: activeState });
      piReload.hub.emit("message.received", "message.received:alicechat1234567:m2", {
        chat: "alicechat1234567",
        message: { id: "m2", from: "peer", text: "REJOINED_CHAT", timestamp: 9_000 },
      });
      piReload.hub.emit("group.message", "group.message:crewgroup123:gm2", {
        group: "crewgroup123",
        message: { id: "gm2", from: "peer", text: "REJOINED_GROUP", timestamp: 9_100, member: peerIdentity.pubKeyZ32 },
      });

      const beforeLocalRejoin = await laptopReload.manager.sync({
        scopes: ["chat:alicechat1234567", "group:crewgroup123"],
        timeoutSeconds: 15,
      });
      expect((beforeLocalRejoin.records as Record<string, unknown[]>)["chat:alicechat1234567"]).toEqual([]);
      expect((beforeLocalRejoin.records as Record<string, unknown[]>)["group:crewgroup123"]).toEqual([]);

      // Once Laptop also locally re-adds the contact and re-joins the group, catch-up resumes syncing new messages.
      laptopReload.setState(activeState);
      laptopReload.hub.sink.post({ kind: "state", state: activeState });

      const rejoinedLaptop = await laptopReload.manager.sync({
        scopes: ["chat:alicechat1234567", "group:crewgroup123"],
        timeoutSeconds: 20,
      });
      const rejoinedRecords = rejoinedLaptop.records as Record<string, { kind: string; payload: Record<string, unknown> }[]>;
      expect(rejoinedRecords["chat:alicechat1234567"].map((r) => r.payload.text)).toEqual(["REJOINED_CHAT"]);
      expect(rejoinedRecords["group:crewgroup123"].filter((r) => r.kind === "group.message").map((r) => r.payload.text)).toEqual([
        "REJOINED_GROUP",
      ]);

      await piReload.stop();
      await laptopReload.stop();
    } finally {
      rmSync(piDir, { recursive: true, force: true });
      rmSync(laptopDir, { recursive: true, force: true });
    }
  });

  it("ignores late local events for a removed chat while a sibling is offline so reconnecting never pulls purged history back", async () => {
    const { createHyperEndpoint } = await import("../../../native/transports/hyperdht/endpoint.mjs");
    const piDir = mkdtempSync(join(tmpdir(), "companion-late-pi-"));
    const laptopDir = mkdtempSync(join(tmpdir(), "companion-late-laptop-"));
    const peerIdentity = createIdentity();
    let seenCounter = 0;

    const makePeerManager = async (dir: string, initialState?: EngineState) => {
      const hub = new EventHub(join(dir, "events.jsonl"), Date.now, `seen-late-${++seenCounter}`);
      await hub.open();
      const { engine, setState } = stubEngine(initialState ? { state: initialState } : undefined);
      const transport = new RelayTransport({ relays: relays.map((r) => r.url) });
      const hyperFactory = (seedB64: string) =>
        createHyperEndpoint(fromBase64Url(seedB64), { bootstrap: [dht.bootstrap], host: "127.0.0.1" });
      const manager = new CompanionManager({
        engine,
        hub,
        runtime: { webrtc: false, transport, createHyperEndpoint: hyperFactory },
        profileDir: dir,
        live: true,
        saveDebounceMs: 20,
      });
      await manager.startLive();
      return {
        hub,
        setState,
        manager,
        stop: async () => {
          await manager.close();
          (transport as { close?: () => void }).close?.();
        },
      };
    };

    try {
      const activeState = {
        links: [
          {
            id: "alicechat1234567",
            peerPubKeyZ32: peerIdentity.pubKeyZ32,
            label: "Alice",
            peerNick: "Alice",
            peerVerified: true,
          },
        ],
        groups: [],
        settings: { online: true, nick: "Pi", shareProfile: true },
        transport: { protocol: "pkarr", relays: [] },
      } as unknown as EngineState;

      const pi = await makePeerManager(piDir, activeState);
      const laptop1 = await makePeerManager(laptopDir);

      const piOn = await pi.manager.enable({ showSecret: true });
      const laptopOn = await laptop1.manager.enable({
        role: "client",
        deviceSetSecret: piOn.deviceSetSecret!,
        devices: [`companion:${piOn.deviceKey!}:Pi`],
      });
      await pi.manager.enable({ devices: [`client:${laptopOn.deviceKey!}:Laptop`] });

      pi.hub.emit("message.received", "message.received:alicechat1234567:m1", {
        chat: "alicechat1234567",
        message: { id: "m1", from: "peer", text: "PRIVATE_CHAT", timestamp: 5_000 },
      });

      await laptop1.manager.sync({ timeoutSeconds: 20 });
      await pi.manager.sync({ timeoutSeconds: 20 });
      expect(readFileSync(join(laptopDir, "companion.json"), "utf8")).toContain("PRIVATE_CHAT");

      // Laptop goes offline; Pi removes the chat, then receives a late `message.reaction` for that removed chat.
      await laptop1.stop();

      const emptyState = {
        links: [],
        groups: [],
        settings: { online: true, nick: "Pi", shareProfile: true },
        transport: { protocol: "pkarr", relays: [] },
      } as unknown as EngineState;
      pi.setState(emptyState);
      pi.hub.sink.post({ kind: "state", state: emptyState });
      await pi.manager.flush();
      expect(readFileSync(join(piDir, "companion.json"), "utf8")).not.toContain("PRIVATE_CHAT");

      pi.hub.emit("message.reaction", "message.reaction:alicechat1234567:m1:peer", {
        chat: "alicechat1234567",
        messageId: "m1",
        by: "peer",
        emoji: "+",
      });
      await pi.manager.flush();

      // Laptop reconnects and both sync: neither Pi nor Laptop may hold PRIVATE_CHAT.
      const laptop2 = await makePeerManager(laptopDir);
      await laptop2.manager.sync({ timeoutSeconds: 20 });
      await pi.manager.sync({ timeoutSeconds: 20 });

      const piInspect = await pi.manager.sync({ scopes: ["chat:alicechat1234567"], timeoutSeconds: 15 });
      const laptopInspect = await laptop2.manager.sync({ scopes: ["chat:alicechat1234567"], timeoutSeconds: 15 });
      expect((piInspect.records as Record<string, unknown[]>)["chat:alicechat1234567"]).toEqual([]);
      expect((laptopInspect.records as Record<string, unknown[]>)["chat:alicechat1234567"]).toEqual([]);

      await pi.stop();
      await laptop2.stop();

      const piHas = readFileSync(join(piDir, "companion.json"), "utf8").includes("PRIVATE_CHAT");
      const laptopHas = readFileSync(join(laptopDir, "companion.json"), "utf8").includes("PRIVATE_CHAT");
      expect({ piHas, laptopHas }).toEqual({ piHas: false, laptopHas: false });
    } finally {
      rmSync(piDir, { recursive: true, force: true });
      rmSync(laptopDir, { recursive: true, force: true });
    }
  });

  it("moves a running daemon's open links to a new device-set secret at once, without a restart", async () => {
    const { createHyperEndpoint } = await import("../../../native/transports/hyperdht/endpoint.mjs");
    const piDir = mkdtempSync(join(tmpdir(), "companion-rotate-pi-"));
    const laptopDir = mkdtempSync(join(tmpdir(), "companion-rotate-laptop-"));
    let seenCounter = 0;

    const makePeerManager = async (dir: string) => {
      const hub = new EventHub(join(dir, "events.jsonl"), Date.now, `seen-rotate-${++seenCounter}`);
      await hub.open();
      const { engine } = stubEngine();
      const transport = new RelayTransport({ relays: relays.map((r) => r.url) });
      const hyperFactory = (seedB64: string) =>
        createHyperEndpoint(fromBase64Url(seedB64), { bootstrap: [dht.bootstrap], host: "127.0.0.1" });
      const manager = new CompanionManager({
        engine,
        hub,
        runtime: { webrtc: false, transport, createHyperEndpoint: hyperFactory },
        profileDir: dir,
        live: true,
        saveDebounceMs: 20,
      });
      await manager.startLive();
      return {
        manager,
        stop: async () => {
          await manager.close();
          (transport as { close?: () => void }).close?.();
        },
      };
    };
    const peerOf = (res: Record<string, unknown>) => (res.devices as { connected: boolean; synced: boolean }[])[0];

    const pi = await makePeerManager(piDir);
    let laptop = await makePeerManager(laptopDir);
    try {
      const piOn = await pi.manager.enable({ showSecret: true });
      const laptopOn = await laptop.manager.enable({
        role: "client",
        deviceSetSecret: piOn.deviceSetSecret!,
        devices: [`companion:${piOn.deviceKey!}:Pi`],
      });
      await pi.manager.enable({ devices: [`client:${laptopOn.deviceKey!}:Laptop`] });
      const [laptopFirst] = await Promise.all([
        laptop.manager.sync({ timeoutSeconds: 20 }),
        pi.manager.sync({ timeoutSeconds: 20 }),
      ]);
      expect(peerOf(laptopFirst)).toMatchObject({ connected: true, synced: true });

      // Both devices take a new device-set secret while running; only the Laptop restarts afterwards.
      const nextSecret = toBase64Url(crypto.getRandomValues(new Uint8Array(32)));
      await pi.manager.enable({ deviceSetSecret: nextSecret });
      await laptop.manager.enable({ deviceSetSecret: nextSecret });
      await laptop.stop();
      laptop = await makePeerManager(laptopDir);

      const [laptopAfter, piAfter] = await Promise.all([
        laptop.manager.sync({ timeoutSeconds: 30 }),
        pi.manager.sync({ timeoutSeconds: 30 }),
      ]);
      expect(peerOf(laptopAfter)).toMatchObject({ connected: true, synced: true });
      expect(peerOf(piAfter)).toMatchObject({ connected: true, synced: true });
    } finally {
      await pi.stop();
      await laptop.stop();
      rmSync(piDir, { recursive: true, force: true });
      rmSync(laptopDir, { recursive: true, force: true });
    }
  });

  it("reconciles single deleted messages across companion off/on and one-shot message delete while daemon is stopped", async () => {
    const recPiHome = home("companion-rec-pi");
    const recLaptopHome = home("companion-rec-laptop");
    const recPeerHome = home("companion-rec-peer");

    let piDaemon = await startDaemon(recPiHome);
    const laptopDaemon = await startDaemon(recLaptopHome);
    const peerDaemon = await startDaemon(recPeerHome);

    try {
      const piInit = ok(await as(recPiHome, ["companion", "on", "--show-secret"]));
      const sharedSecret = String(piInit.deviceSetSecret);
      const piKey = String(piInit.deviceKey);
      const laptopInit = ok(
        await as(
          recLaptopHome,
          ["companion", "on", "--role", "client", "--secret-file", "-", "--device", `companion:${piKey}:Pi`],
          `${sharedSecret}\n`,
        ),
      );
      ok(await as(recPiHome, ["companion", "on", "--device", `${String(laptopInit.deviceKey)}:Laptop`]));

      const created = ok(await as(recPiHome, ["invite", "create", "--label", "peer"]));
      const chatId = String(created.chat);
      const peerJoin = ok(await as(recPeerHome, ["invite", "join", "--label", "pi"], `${String(created.invite)}\n`));
      const peerChatId = String(peerJoin.chat);
      ok(await as(recPiHome, ["chat", "wait", chatId, "--until", "live", "--timeout", "30"]));
      ok(await as(recPeerHome, ["chat", "wait", peerChatId, "--until", "live", "--timeout", "30"]));

      // Scenario A: companion on -> sync "DELETE_WHILE_OFF_123" -> companion off -> delete message -> companion on.
      const sentOff = ok(await as(recPiHome, ["send", chatId, "DELETE_WHILE_OFF_123", "--wait", "delivered"]));
      const msgOffId = String(sentOff.messageId);
      const sentKeep = ok(await as(recPiHome, ["send", chatId, "KEEP_ACROSS_RECONCILE_789", "--wait", "delivered"]));
      const msgKeepId = String(sentKeep.messageId);

      const [initialPiRes, initialLaptopRes] = await Promise.all([
        as(recPiHome, ["companion", "sync", "--scope", `chat:${chatId}`, "--timeout", "20"]),
        as(recLaptopHome, ["companion", "sync", "--scope", `chat:${chatId}`, "--timeout", "20"]),
      ]);
      ok(initialPiRes);
      const initialLaptopSync = ok(initialLaptopRes);
      const initialTexts = ((initialLaptopSync.records as Record<string, { payload: Record<string, unknown> }[]>)[`chat:${chatId}`] ?? []).map(
        (r) => r.payload.text,
      );
      expect(initialTexts).toContain("DELETE_WHILE_OFF_123");
      expect(initialTexts).toContain("KEEP_ACROSS_RECONCILE_789");

      const piCompanionPath = join(recPiHome, "profiles", "default", "companion.json");
      const laptopCompanionPath = join(recLaptopHome, "profiles", "default", "companion.json");
      expect(readFileSync(piCompanionPath, "utf8")).toContain("DELETE_WHILE_OFF_123");
      expect(readFileSync(laptopCompanionPath, "utf8")).toContain("DELETE_WHILE_OFF_123");

      ok(await as(recPiHome, ["companion", "off"]));
      ok(await as(recPiHome, ["message", "delete", chatId, msgOffId]));
      ok(await as(recPiHome, ["companion", "on"]));

      const piDiskAfterScenarioA = readFileSync(piCompanionPath, "utf8");
      expect(piDiskAfterScenarioA).not.toContain("DELETE_WHILE_OFF_123");
      const piSnapA = JSON.parse(piDiskAfterScenarioA) as {
        snapshot: { scopes: Record<string, { log: { itemId: string; kind: string; deleted?: boolean; payload: Record<string, unknown> }[] }> };
      };
      expect(piSnapA.snapshot.scopes[`chat:${chatId}`].log.find((e) => e.itemId === msgOffId)).toMatchObject({
        kind: "chat.delete",
        deleted: true,
        payload: {},
      });

      const [piScenarioARes, laptopScenarioARes] = await Promise.all([
        as(recPiHome, ["companion", "sync", "--scope", `chat:${chatId}`, "--timeout", "20"]),
        as(recLaptopHome, ["companion", "sync", "--scope", `chat:${chatId}`, "--timeout", "20"]),
      ]);
      const piAfterScenarioA = ok(piScenarioARes);
      const laptopAfterScenarioA = ok(laptopScenarioARes);
      const piTextsA = (
        (piAfterScenarioA.records as Record<string, { itemId: string; payload: Record<string, unknown> }[]>)[`chat:${chatId}`] ?? []
      ).map((r) => r.payload.text);
      const laptopTextsA = (
        (laptopAfterScenarioA.records as Record<string, { itemId: string; payload: Record<string, unknown> }[]>)[`chat:${chatId}`] ?? []
      ).map((r) => r.payload.text);
      expect(piTextsA).not.toContain("DELETE_WHILE_OFF_123");
      expect(piTextsA).toContain("KEEP_ACROSS_RECONCILE_789");
      expect(laptopTextsA).not.toContain("DELETE_WHILE_OFF_123");
      expect(laptopTextsA).toContain("KEEP_ACROSS_RECONCILE_789");
      expect(readFileSync(laptopCompanionPath, "utf8")).not.toContain("DELETE_WHILE_OFF_123");

      // Scenario B: daemon with companion on -> message "DELETE_ONESHOT_456" -> stop daemon -> one-shot message delete -> start daemon.
      ok(await as(recPeerHome, ["send", peerChatId, "DELETE_ONESHOT_456", "--wait", "delivered"]));
      const hist = ok(await as(recPiHome, ["chat", "history", chatId])).messages as { id: string; text?: string }[];
      const msgOneshotId = hist.find((m) => m.text === "DELETE_ONESHOT_456")!.id;

      const [piWithOneshotRes, laptopWithOneshotRes] = await Promise.all([
        as(recPiHome, ["companion", "sync", "--scope", `chat:${chatId}`, "--timeout", "20"]),
        as(recLaptopHome, ["companion", "sync", "--scope", `chat:${chatId}`, "--timeout", "20"]),
      ]);
      ok(piWithOneshotRes);
      const laptopWithOneshot = ok(laptopWithOneshotRes);
      expect(
        ((laptopWithOneshot.records as Record<string, { payload: Record<string, unknown> }[]>)[`chat:${chatId}`] ?? []).map((r) => r.payload.text),
      ).toContain("DELETE_ONESHOT_456");
      expect(readFileSync(piCompanionPath, "utf8")).toContain("DELETE_ONESHOT_456");
      expect(readFileSync(laptopCompanionPath, "utf8")).toContain("DELETE_ONESHOT_456");

      await piDaemon.stop();
      const idx = running.indexOf(piDaemon);
      if (idx !== -1) running.splice(idx, 1);

      ok(await as(recPiHome, ["message", "delete", chatId, msgOneshotId]));
      expect(readFileSync(piCompanionPath, "utf8")).not.toContain("DELETE_ONESHOT_456");

      piDaemon = await startDaemon(recPiHome);
      const piDiskAfterScenarioB = readFileSync(piCompanionPath, "utf8");
      expect(piDiskAfterScenarioB).not.toContain("DELETE_ONESHOT_456");
      const piSnapB = JSON.parse(piDiskAfterScenarioB) as {
        snapshot: { scopes: Record<string, { log: { itemId: string; kind: string; deleted?: boolean; payload: Record<string, unknown> }[] }> };
      };
      expect(piSnapB.snapshot.scopes[`chat:${chatId}`].log.find((e) => e.itemId === msgOneshotId)).toMatchObject({
        kind: "chat.delete",
        deleted: true,
        payload: {},
      });

      const [piScenarioBRes, laptopScenarioBRes] = await Promise.all([
        as(recPiHome, ["companion", "sync", "--scope", `chat:${chatId}`, "--timeout", "20"]),
        as(recLaptopHome, ["companion", "sync", "--scope", `chat:${chatId}`, "--timeout", "20"]),
      ]);
      const piAfterScenarioB = ok(piScenarioBRes);
      const laptopAfterScenarioB = ok(laptopScenarioBRes);
      const piItemsB = (piAfterScenarioB.records as Record<string, { itemId: string; payload: Record<string, unknown> }[]>)[`chat:${chatId}`] ?? [];
      const laptopItemsB =
        (laptopAfterScenarioB.records as Record<string, { itemId: string; payload: Record<string, unknown> }[]>)[`chat:${chatId}`] ?? [];
      expect(piItemsB.map((r) => r.payload.text)).not.toContain("DELETE_ONESHOT_456");
      expect(piItemsB.map((r) => r.payload.text)).not.toContain("DELETE_WHILE_OFF_123");
      expect(piItemsB.some((r) => r.itemId === msgKeepId && r.payload.text === "KEEP_ACROSS_RECONCILE_789")).toBe(true);
      expect(laptopItemsB.map((r) => r.payload.text)).not.toContain("DELETE_ONESHOT_456");
      expect(laptopItemsB.map((r) => r.payload.text)).not.toContain("DELETE_WHILE_OFF_123");
      expect(laptopItemsB.some((r) => r.itemId === msgKeepId && r.payload.text === "KEEP_ACROSS_RECONCILE_789")).toBe(true);
      expect(readFileSync(laptopCompanionPath, "utf8")).not.toContain("DELETE_ONESHOT_456");
    } finally {
      await Promise.all([piDaemon.stop(), laptopDaemon.stop(), peerDaemon.stop()]);
    }
  });

  it("paginates 120 offline messages across pages and syncs pre-existing, added-while-off, and removed-while-off chat and group reactions to siblings", async () => {
    const { createHyperEndpoint } = await import("../../../native/transports/hyperdht/endpoint.mjs");
    const piDir = mkdtempSync(join(tmpdir(), "companion-page120-pi-"));
    const laptopDir = mkdtempSync(join(tmpdir(), "companion-page120-laptop-"));
    const peerIdentity = createIdentity();
    let seenCounter = 0;

    const activeState = {
      links: [
        {
          id: "alicechat1234567",
          peerPubKeyZ32: peerIdentity.pubKeyZ32,
          label: "Alice",
          peerNick: "Alice",
          peerVerified: true,
        },
      ],
      groups: [
        {
          id: "crewgroup123",
          name: "Crew",
          profile: "community",
          status: "active",
          members: [{ key: peerIdentity.pubKeyZ32, me: false }],
        },
      ],
      settings: { online: true, nick: "Pi", shareProfile: true },
      transport: { protocol: "pkarr", relays: [] },
    } as unknown as EngineState;

    const piStub = stubEngine({
      state: activeState,
      messages: {
        alicechat1234567: [
          {
            linkId: "alicechat1234567",
            id: "m_000",
            text: "Before first enable",
            sender: "peer",
            timestamp: 1_000,
            via: "datalink",
            reactions: {
              me: { e: "👍", n: 1, at: 1_010 },
              peer: { e: "🎉", n: 1, at: 1_020 },
            },
          },
        ],
        "group:crewgroup123": [
          {
            linkId: "group:crewgroup123",
            id: "gm_000",
            text: "Group before enable",
            sender: "peer",
            member: peerIdentity.pubKeyZ32,
            timestamp: 1_050,
            via: "datalink",
            reactions: {
              [peerIdentity.pubKeyZ32]: { e: "🚀", n: 1, at: 1_060 },
            },
          },
        ],
      },
    });
    const laptopStub = stubEngine();

    const openManager = async (dir: string, engine: CompanionHostEngine) => {
      const hub = new EventHub(join(dir, "events.jsonl"), Date.now, `seen-page120-${++seenCounter}`);
      await hub.open();
      const transport = new RelayTransport({ relays: relays.map((r) => r.url) });
      const hyperFactory = (seedB64: string) =>
        createHyperEndpoint(fromBase64Url(seedB64), { bootstrap: [dht.bootstrap], host: "127.0.0.1" });
      const manager = new CompanionManager({
        engine,
        hub,
        runtime: { webrtc: false, transport, createHyperEndpoint: hyperFactory },
        profileDir: dir,
        live: true,
        saveDebounceMs: 20,
      });
      await manager.startLive();
      return {
        manager,
        stop: async () => {
          await manager.close();
          (transport as { close?: () => void }).close?.();
        },
      };
    };

    const pi = await openManager(piDir, piStub.engine);
    const laptop = await openManager(laptopDir, laptopStub.engine);

    try {
      // Initial `companion on`: pre-existing chat and group messages AND their reactions must be seeded.
      const piOn = await pi.manager.enable({ showSecret: true });
      const laptopOn = await laptop.manager.enable({
        role: "client",
        deviceSetSecret: piOn.deviceSetSecret!,
        devices: [`companion:${piOn.deviceKey!}:Pi`],
      });
      await pi.manager.enable({ devices: [`client:${laptopOn.deviceKey!}:Laptop`] });

      const firstSync = await laptop.manager.sync({
        scopes: ["chat:alicechat1234567", "group:crewgroup123"],
        timeoutSeconds: 20,
      });
      const firstRecords = firstSync.records as Record<string, { itemId: string; kind: string; payload: Record<string, unknown> }[]>;
      expect(firstRecords["chat:alicechat1234567"].filter((r) => r.kind === "chat.reaction")).toEqual([
        expect.objectContaining({ itemId: "rx:m_000:me", kind: "chat.reaction", payload: { messageId: "m_000", by: "me", emoji: "👍" } }),
        expect.objectContaining({ itemId: "rx:m_000:peer", kind: "chat.reaction", payload: { messageId: "m_000", by: "peer", emoji: "🎉" } }),
      ]);
      expect(firstRecords["group:crewgroup123"].filter((r) => r.kind === "group.reaction")).toEqual([
        expect.objectContaining({
          itemId: `rx:gm_000:${peerIdentity.pubKeyZ32}`,
          kind: "group.reaction",
          payload: { messageId: "gm_000", by: peerIdentity.pubKeyZ32, emoji: "🚀" },
        }),
      ]);

      // Turn companion off on Pi; while off:
      // 1) 120 new messages (m_001 .. m_120) arrive in alicechat1234567 and 65 new messages (gm_001 .. gm_065) arrive in crewgroup123;
      // 2) `peer`'s reaction on m_000 is removed (`e: ""`), `me`'s reaction on m_000 changes to "❤️", and a reaction is added on m_005 & gm_010!
      await pi.manager.disable();

      piStub.messages.alicechat1234567[0] = {
        ...piStub.messages.alicechat1234567[0]!,
        reactions: {
          me: { e: "❤️", n: 2, at: 2_000 },
          peer: { e: "", n: 2, at: 2_010 },
        },
      };
      for (let i = 1; i <= 120; i++) {
        const id = `m_${String(i).padStart(3, "0")}`;
        piStub.messages.alicechat1234567.push({
          linkId: "alicechat1234567",
          id,
          text: `Offline batch message ${i}`,
          sender: i % 2 === 0 ? "me" : "peer",
          timestamp: 2_000 + i * 10,
          via: "datalink",
          ...(i === 5 ? { reactions: { peer: { e: "🔥", n: 1, at: 2_055 } } } : {}),
        });
      }
      for (let i = 1; i <= 65; i++) {
        const id = `gm_${String(i).padStart(3, "0")}`;
        piStub.messages["group:crewgroup123"].push({
          linkId: "group:crewgroup123",
          id,
          text: `Offline group message ${i}`,
          sender: "peer",
          member: peerIdentity.pubKeyZ32,
          timestamp: 4_000 + i * 10,
          via: "datalink",
          ...(i === 10 ? { reactions: { me: { e: "✅", n: 1, at: 4_105 } } } : {}),
        });
      }

      // Re-enable companion on Pi and sync Laptop: all 121 chat messages (0..120), all 66 group messages (0..65), and updated reactions converge!
      await pi.manager.enable({});
      const afterReEnable = await laptop.manager.sync({
        scopes: ["chat:alicechat1234567", "group:crewgroup123"],
        timeoutSeconds: 20,
      });
      await pi.manager.sync({ timeoutSeconds: 15 });

      const syncedRecords = afterReEnable.records as Record<
        string,
        { itemId: string; seq: number; kind: string; payload: Record<string, unknown> }[]
      >;
      const chatMsgs = syncedRecords["chat:alicechat1234567"].filter((r) => r.kind === "chat.message");
      expect(chatMsgs).toHaveLength(121);
      expect(chatMsgs[0]!.itemId).toBe("m_000");
      expect(chatMsgs[1]!.itemId).toBe("m_001");
      expect(chatMsgs[70]!.itemId).toBe("m_070");
      expect(chatMsgs[120]!.itemId).toBe("m_120");
      // Verify m_001 .. m_120 were appended in chronological seq order (m_001.seq < m_070.seq < m_120.seq).
      expect(chatMsgs[1]!.seq).toBeLessThan(chatMsgs[70]!.seq);
      expect(chatMsgs[70]!.seq).toBeLessThan(chatMsgs[120]!.seq);

      const chatRxs = syncedRecords["chat:alicechat1234567"].filter((r) => r.kind === "chat.reaction");
      expect(chatRxs).toEqual([
        expect.objectContaining({ itemId: "rx:m_000:me", payload: { messageId: "m_000", by: "me", emoji: "❤️" } }),
        expect.objectContaining({ itemId: "rx:m_005:peer", payload: { messageId: "m_005", by: "peer", emoji: "🔥" } }),
      ]);

      const groupMsgs = syncedRecords["group:crewgroup123"].filter((r) => r.kind === "group.message");
      expect(groupMsgs).toHaveLength(66);
      expect(groupMsgs[0]!.itemId).toBe("gm_000");
      expect(groupMsgs[1]!.itemId).toBe("gm_001");
      expect(groupMsgs[65]!.itemId).toBe("gm_065");

      const groupRxs = syncedRecords["group:crewgroup123"].filter((r) => r.kind === "group.reaction");
      expect(groupRxs).toEqual([
        expect.objectContaining({
          itemId: `rx:gm_000:${peerIdentity.pubKeyZ32}`,
          payload: { messageId: "gm_000", by: peerIdentity.pubKeyZ32, emoji: "🚀" },
        }),
        expect.objectContaining({ itemId: "rx:gm_010:me", payload: { messageId: "gm_010", by: "me", emoji: "✅" } }),
      ]);
    } finally {
      await Promise.all([pi.stop(), laptop.stop()]);
      rmSync(piDir, { recursive: true, force: true });
      rmSync(laptopDir, { recursive: true, force: true });
    }
  });

  it("preserves peer-authored items and newer peer edits across sync/close/restart and never resurrects remotely dropped scopes while links stay open", async () => {
    const { createHyperEndpoint } = await import("../../../native/transports/hyperdht/endpoint.mjs");
    const piDir = mkdtempSync(join(tmpdir(), "companion-peerpreserve-pi-"));
    const laptopDir = mkdtempSync(join(tmpdir(), "companion-peerpreserve-laptop-"));
    const peerIdentity = createIdentity();
    let seenCounter = 0;

    const activeState = {
      links: [
        {
          id: "alicechat1234567",
          peerPubKeyZ32: peerIdentity.pubKeyZ32,
          label: "Alice",
          peerNick: "Alice",
          peerVerified: true,
        },
      ],
      groups: [
        {
          id: "crewgroup123",
          name: "Crew",
          profile: "community",
          status: "active",
          members: [{ key: peerIdentity.pubKeyZ32, me: false }],
        },
      ],
      settings: { online: true, nick: "Pi", shareProfile: true },
      transport: { protocol: "pkarr", relays: [] },
    } as unknown as EngineState;

    const emptyState = {
      links: [],
      groups: [],
      settings: { online: true, nick: "Pi", shareProfile: true },
      transport: { protocol: "pkarr", relays: [] },
    } as unknown as EngineState;

    // Pi holds unedited v1 rows in its backing messages store (with `getMessage` enabled).
    const piStub = stubEngine({
      state: activeState,
      messages: {
        alicechat1234567: [
          {
            linkId: "alicechat1234567",
            id: "m_shared",
            text: "v1 local",
            sender: "me",
            timestamp: 1_000,
            via: "datalink",
          },
        ],
        "group:crewgroup123": [
          {
            linkId: "group:crewgroup123",
            id: "gm_shared",
            text: "group v1 local",
            sender: "me",
            timestamp: 1_100,
            via: "datalink",
          },
        ],
      },
    });
    const laptopStub = stubEngine();

    const openManager = async (dir: string, engine: CompanionHostEngine) => {
      const hub = new EventHub(join(dir, "events.jsonl"), Date.now, `seen-peerpreserve-${++seenCounter}`);
      await hub.open();
      const transport = new RelayTransport({ relays: relays.map((r) => r.url) });
      const hyperFactory = (seedB64: string) =>
        createHyperEndpoint(fromBase64Url(seedB64), { bootstrap: [dht.bootstrap], host: "127.0.0.1" });
      const manager = new CompanionManager({
        engine,
        hub,
        runtime: { webrtc: false, transport, createHyperEndpoint: hyperFactory },
        profileDir: dir,
        live: true,
        saveDebounceMs: 20,
      });
      await manager.startLive();
      return {
        hub,
        manager,
        stop: async () => {
          await manager.close();
          (transport as { close?: () => void }).close?.();
        },
      };
    };

    let pi = await openManager(piDir, piStub.engine);
    const laptop = await openManager(laptopDir, laptopStub.engine);

    try {
      const piOn = await pi.manager.enable({ showSecret: true });
      const laptopOn = await laptop.manager.enable({
        role: "client",
        deviceSetSecret: piOn.deviceSetSecret!,
        devices: [`companion:${piOn.deviceKey!}:Pi`],
      });
      await pi.manager.enable({ devices: [`client:${laptopOn.deviceKey!}:Laptop`] });

      // Converge initial v1 rows to Laptop.
      await Promise.all([laptop.manager.sync({ timeoutSeconds: 20 }), pi.manager.sync({ timeoutSeconds: 20 })]);

      // 1 & 2) Laptop authors peer-only messages, reactions, and pin PLUS newer edits (edits: 1, revision: 2) for m_shared and gm_shared.
      expect(
        laptop.manager.recordDelta({
          scope: "chat:alicechat1234567",
          itemId: "m_from_laptop",
          revision: 1,
          kind: "chat.message",
          timestamp: 2_000,
          payload: { id: "m_from_laptop", from: "me", text: "SENT_ON_LAPTOP", timestamp: 2_000 },
        }).ok,
      ).toBe(true);
      expect(
        laptop.manager.recordDelta({
          scope: "chat:alicechat1234567",
          itemId: "rx:m_from_laptop:me",
          revision: 1,
          kind: "chat.reaction",
          timestamp: 2_010,
          payload: { messageId: "m_from_laptop", by: "me", emoji: "⭐" },
        }).ok,
      ).toBe(true);
      expect(
        laptop.manager.recordDelta({
          scope: "chat:alicechat1234567",
          itemId: "pin",
          revision: 1,
          kind: "chat.pin",
          timestamp: 2_020,
          payload: { messageId: "m_from_laptop", ref: "m_from_laptop", by: "me" },
        }).ok,
      ).toBe(true);
      expect(
        laptop.manager.recordDelta({
          scope: "chat:alicechat1234567",
          itemId: "m_shared",
          revision: 2,
          kind: "chat.edit",
          timestamp: 2_030,
          payload: { id: "m_shared", text: "v2 edited on laptop", edits: 1, timestamp: 1_000 },
        }).ok,
      ).toBe(true);
      expect(
        laptop.manager.recordDelta({
          scope: "group:crewgroup123",
          itemId: "gm_from_laptop",
          revision: 1,
          kind: "group.message",
          timestamp: 2_100,
          payload: { id: "gm_from_laptop", from: "me", text: "GROUP_ON_LAPTOP", timestamp: 2_100 },
        }).ok,
      ).toBe(true);
      expect(
        laptop.manager.recordDelta({
          scope: "group:crewgroup123",
          itemId: "rx:gm_from_laptop:me",
          revision: 1,
          kind: "group.reaction",
          timestamp: 2_110,
          payload: { messageId: "gm_from_laptop", by: "me", emoji: "🎯" },
        }).ok,
      ).toBe(true);
      expect(
        laptop.manager.recordDelta({
          scope: "group:crewgroup123",
          itemId: "gm_shared",
          revision: 2,
          kind: "group.edit",
          timestamp: 2_120,
          payload: { id: "gm_shared", text: "group v2 edited on laptop", edits: 1, timestamp: 1_100 },
        }).ok,
      ).toBe(true);

      // Sync both peers, then run live sync(), close(), and full daemon restart on Pi while Pi's store still has only v1 rows!
      await Promise.all([laptop.manager.sync({ timeoutSeconds: 20 }), pi.manager.sync({ timeoutSeconds: 20 })]);
      await pi.stop();
      pi = await openManager(piDir, piStub.engine);

      const [piAfterRestart, laptopAfterRestart] = await Promise.all([
        pi.manager.sync({ scopes: ["chat:alicechat1234567", "group:crewgroup123"], timeoutSeconds: 20 }),
        laptop.manager.sync({ scopes: ["chat:alicechat1234567", "group:crewgroup123"], timeoutSeconds: 20 }),
      ]);

      for (const snap of [piAfterRestart, laptopAfterRestart]) {
        const recs = snap.records as Record<string, { itemId: string; kind: string; payload: Record<string, unknown> }[]>;
        const chatById = new Map(recs["chat:alicechat1234567"].map((r) => [r.itemId, r]));
        expect(chatById.get("m_from_laptop")?.payload.text).toBe("SENT_ON_LAPTOP");
        expect(chatById.get("rx:m_from_laptop:me")?.payload.emoji).toBe("⭐");
        expect(chatById.get("pin")?.payload.messageId).toBe("m_from_laptop");
        expect(chatById.get("m_shared")?.payload.text).toBe("v2 edited on laptop");

        const groupById = new Map(recs["group:crewgroup123"].map((r) => [r.itemId, r]));
        expect(groupById.get("gm_from_laptop")?.payload.text).toBe("GROUP_ON_LAPTOP");
        expect(groupById.get("rx:gm_from_laptop:me")?.payload.emoji).toBe("🎯");
        expect(groupById.get("gm_shared")?.payload.text).toBe("group v2 edited on laptop");
      }

      // 3) Laptop remotely removes BOTH the chat and the group (`contact.remove`) while Pi STILL holds them in `state.links` / `state.groups`!
      expect(
        laptop.manager.recordDelta({
          scope: "contacts",
          itemId: "contact:alicechat1234567",
          revision: 5,
          kind: "contact.remove",
          timestamp: 3_000,
          deleted: true,
          payload: { chat: "alicechat1234567" },
        }).ok,
      ).toBe(true);
      expect(
        laptop.manager.recordDelta({
          scope: "contacts",
          itemId: "group:crewgroup123",
          revision: 5,
          kind: "contact.remove",
          timestamp: 3_010,
          deleted: true,
          payload: { group: "crewgroup123" },
        }).ok,
      ).toBe(true);

      await Promise.all([laptop.manager.sync({ timeoutSeconds: 20 }), pi.manager.sync({ timeoutSeconds: 20 })]);

      // Run sync(), close(), and a full daemon restart on Pi while `activeState` and `piStub.messages` STILL hold both scopes!
      await pi.manager.sync({ timeoutSeconds: 15 });
      await pi.stop();
      expect(readFileSync(join(piDir, "companion.json"), "utf8")).not.toContain("v1 local");
      expect(readFileSync(join(piDir, "companion.json"), "utf8")).not.toContain("SENT_ON_LAPTOP");
      expect(readFileSync(join(piDir, "companion.json"), "utf8")).not.toContain("GROUP_ON_LAPTOP");

      pi = await openManager(piDir, piStub.engine);
      const [piStillDropped, laptopStillDropped] = await Promise.all([
        pi.manager.sync({ scopes: ["chat:alicechat1234567", "group:crewgroup123"], timeoutSeconds: 20 }),
        laptop.manager.sync({ scopes: ["chat:alicechat1234567", "group:crewgroup123"], timeoutSeconds: 20 }),
      ]);
      expect((piStillDropped.records as Record<string, unknown[]>)["chat:alicechat1234567"]).toEqual([]);
      expect((piStillDropped.records as Record<string, unknown[]>)["group:crewgroup123"]).toEqual([]);
      expect((laptopStillDropped.records as Record<string, unknown[]>)["chat:alicechat1234567"]).toEqual([]);
      expect((laptopStillDropped.records as Record<string, unknown[]>)["group:crewgroup123"]).toEqual([]);

      // Locally removing and then newly re-adding the chat/group on Pi cleanly un-drops on Pi, and converges to Laptop once Laptop also re-adds locally!
      piStub.setState(emptyState);
      pi.hub.sink.post({ kind: "state", state: emptyState });
      piStub.messages.alicechat1234567 = [
        {
          linkId: "alicechat1234567",
          id: "m_readded",
          text: "READDED_LOCALLY",
          sender: "peer",
          timestamp: 5_000,
          via: "datalink",
        },
      ];
      piStub.setState(activeState);
      pi.hub.sink.post({ kind: "state", state: activeState });
      pi.hub.emit("message.received", "message.received:alicechat1234567:m_readded", {
        chat: "alicechat1234567",
        message: { id: "m_readded", from: "peer", text: "READDED_LOCALLY", timestamp: 5_000 },
      });

      const [piReadded, beforeLaptopLocalReadd] = await Promise.all([
        pi.manager.sync({ scopes: ["chat:alicechat1234567"], timeoutSeconds: 20 }),
        laptop.manager.sync({ scopes: ["chat:alicechat1234567"], timeoutSeconds: 15 }),
      ]);
      expect(
        ((piReadded.records as Record<string, { payload: Record<string, unknown> }[]>)[`chat:alicechat1234567`] ?? []).map(
          (r) => r.payload.text,
        ),
      ).toContain("READDED_LOCALLY");
      expect((beforeLaptopLocalReadd.records as Record<string, unknown[]>)[`chat:alicechat1234567`]).toEqual([]);

      laptopStub.setState(activeState);
      laptop.hub.sink.post({ kind: "state", state: activeState });
      const [, laptopReadded] = await Promise.all([
        pi.manager.sync({ timeoutSeconds: 20 }),
        laptop.manager.sync({ scopes: ["chat:alicechat1234567"], timeoutSeconds: 20 }),
      ]);
      expect(
        ((laptopReadded.records as Record<string, { payload: Record<string, unknown> }[]>)[`chat:alicechat1234567`] ?? []).map(
          (r) => r.payload.text,
        ),
      ).toContain("READDED_LOCALLY");
    } finally {
      await Promise.all([pi.stop(), laptop.stop()]);
      rmSync(piDir, { recursive: true, force: true });
      rmSync(laptopDir, { recursive: true, force: true });
    }
  });

  it("keeps applying a sibling's later changes on open links after this device's role changes", async () => {
    const { createHyperEndpoint } = await import("../../../native/transports/hyperdht/endpoint.mjs");
    const piDir = mkdtempSync(join(tmpdir(), "companion-rolechange-pi-"));
    const laptopDir = mkdtempSync(join(tmpdir(), "companion-rolechange-laptop-"));
    const stateWithNick = (nick: string) =>
      ({
        links: [],
        groups: [],
        settings: { online: true, nick, shareProfile: true },
        transport: { protocol: "pkarr", relays: [] },
      }) as unknown as EngineState;
    const piStub = stubEngine({ state: stateWithNick("Pi") });
    const laptopStub = stubEngine({ state: stateWithNick("Laptop") });
    let seenCounter = 0;

    const openManager = async (dir: string, engine: CompanionHostEngine) => {
      const hub = new EventHub(join(dir, "events.jsonl"), Date.now, `seen-rolechange-${++seenCounter}`);
      await hub.open();
      const transport = new RelayTransport({ relays: relays.map((r) => r.url) });
      const hyperFactory = (seedB64: string) =>
        createHyperEndpoint(fromBase64Url(seedB64), { bootstrap: [dht.bootstrap], host: "127.0.0.1" });
      const manager = new CompanionManager({
        engine,
        hub,
        runtime: { webrtc: false, transport, createHyperEndpoint: hyperFactory },
        profileDir: dir,
        live: true,
        saveDebounceMs: 20,
      });
      await manager.startLive();
      return {
        hub,
        manager,
        stop: async () => {
          await manager.close();
          (transport as { close?: () => void }).close?.();
        },
      };
    };

    const pi = await openManager(piDir, piStub.engine);
    const laptop = await openManager(laptopDir, laptopStub.engine);
    // What the Laptop's `companion sync --scope settings` answers for the nick, once it reports the Pi synced.
    const laptopNickAfterSync = async (want: string) => {
      const deadline = Date.now() + 20_000;
      for (;;) {
        const res = await laptop.manager.sync({ scopes: ["settings"], timeoutSeconds: 5 });
        const settings = (res.records as Record<string, { authorDevice: string; payload: Record<string, unknown> }[]>).settings ?? [];
        const nick = settings.find((r) => r.payload.key === "nick" && r.authorDevice !== res.deviceId)?.payload.value;
        const peer = (res.devices as { connected: boolean; synced: boolean }[])[0];
        if ((nick === want && peer.synced) || Date.now() > deadline) return { nick, connected: peer.connected, synced: peer.synced, devices: res.devices };
        await new Promise((r) => setTimeout(r, 250));
      }
    };

    try {
      const piOn = await pi.manager.enable({ showSecret: true });
      const laptopOn = await laptop.manager.enable({
        role: "client",
        deviceSetSecret: piOn.deviceSetSecret!,
        devices: [`companion:${piOn.deviceKey!}:Pi`],
      });
      await pi.manager.enable({ devices: [`client:${laptopOn.deviceKey!}:Laptop`] });
      await Promise.all([laptop.manager.sync({ timeoutSeconds: 20 }), pi.manager.sync({ timeoutSeconds: 20 })]);

      piStub.setState(stateWithNick("ControlNick"));
      pi.hub.sink.post({ kind: "state", state: stateWithNick("ControlNick") });
      expect(await laptopNickAfterSync("ControlNick")).toMatchObject({ nick: "ControlNick", connected: true, synced: true });

      const switched = await laptop.manager.enable({ role: "companion" });
      expect(switched.role).toBe("companion");

      piStub.setState(stateWithNick("AfterRoleNick"));
      pi.hub.sink.post({ kind: "state", state: stateWithNick("AfterRoleNick") });
      expect(await laptopNickAfterSync("AfterRoleNick")).toMatchObject({ nick: "AfterRoleNick", connected: true, synced: true });
    } finally {
      await Promise.all([pi.stop(), laptop.stop()]);
      rmSync(piDir, { recursive: true, force: true });
      rmSync(laptopDir, { recursive: true, force: true });
    }
  });
});
