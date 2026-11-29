import "fake-indexeddb/auto";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import type { Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { createIdentity, fromBase64Url, RelayTransport, toBase64Url } from "@ghostly/core";
import type { EngineState, Settings, StoredMessage } from "@ghostly/browser/shared/types";
import { CompanionManager, parseCompanionDeviceSpec, type CompanionHostEngine } from "../src/companion";
import { EventHub } from "../src/events";
import { error, ghostly, home, hyperdhtTestnet, localRelay, ok, Running } from "./support/cli";
// covers: headless.companion, devices.companion.protocol

function stubEngine(initial?: Partial<{ state: EngineState; messages: Record<string, StoredMessage[]> }>): {
  engine: CompanionHostEngine;
  setState(next: EngineState): void;
} {
  let currentState: EngineState = initial?.state ?? {
    links: [],
    groups: [],
    settings: { online: true, nick: "Pi Companion", shareProfile: true } as Settings,
    transport: { protocol: "pkarr", relays: [] },
  } as unknown as EngineState;
  const messages = initial?.messages ?? {};
  return {
    engine: {
      getState: () => currentState,
      getSettings: () => currentState.settings,
      messagePage: async ({ linkId, limit }) => ({
        messages: (messages[linkId] ?? []).slice(-limit),
        more: false,
      }),
    },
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
});

describe("ghostly companion CLI and two-daemon E2E sync over loopback", { timeout: 120_000 }, () => {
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
    // Wake Pi's link if it backed off while Laptop was offline, then run sync from Laptop.
    void as(companionHome, ["companion", "sync", "--timeout", "15"]);
    await listener.waitFor((e) => e.type === "companion.connected" && e.peerDeviceId === laptopDeviceId, 30_000);

    const synced = ok(
      await as(laptopHome, [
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
    );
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
      manager.startLive();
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
      manager.startLive();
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
});
