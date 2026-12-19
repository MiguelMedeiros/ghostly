import "fake-indexeddb/auto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { GhostlyNode } from "../src/engine/node";
import { db } from "../src/engine/db";
import { standbyNetwork } from "../src/devices/network";
import { irohRelayProblem } from "../src/platform/irohWeb";
import { createRelayedHyperEndpoint } from "../src/platform/hyperdhtRelay";
import { hyperdhtRelayProblem } from "../src/shared/hyperdhtRelay";
import { pushRelayProblem } from "../src/shared/pushRelay";
// covers: settings.network.iroh-relays, settings.network.hyperdht-relay, push.wake.send

/*
 * The Iroh relays, the push relay and the HyperDHT relay hold their host to what a Pkarr relay's is (`relayHostname`):
 * a DNS name or an IP address. `new URL` keeps a comma and `!$&'()*+;=` in a host, so two relays pasted on one line
 * (`https://a.example,https://b.example`) were saved as one relay that never resolves, without a word.
 */

const SUB_DELIMS = ["!", "$", "&", "'", "(", ")", "*", "+", ",", ";", "="];
const badHosts = (scheme: string) => [
  `${scheme}://a.example,${scheme}://b.example`,
  `${scheme}://relay,example.org`,
  ...SUB_DELIMS.map((c) => `${scheme}://relay${c}x.example.org`),
];
const goodHosts = (scheme: string) => [
  `${scheme}://relay.example.org`,
  `${scheme}://relay.example.org:8443`,
  `${scheme}://relay.example.org/relay`,
  `${scheme}://my_relay.example.org`,
  `${scheme}://relé.example.org`,
  `${scheme}://xn--rel-dma.example.org`,
  `${scheme}://203.0.113.5:8443`,
  `${scheme}://[2001:db8::1]:8443`,
];

describe("a relay setting's host", () => {
  it("refuses a comma or a sub-delimiter in an Iroh relay's host, and keeps names, IDNs, ports and IP literals", () => {
    for (const bad of badHosts("https")) expect(irohRelayProblem(bad), bad).toBe(`Not a relay address: ${bad}`);
    for (const good of [...goodHosts("https"), "http://[::1]:3340", "http://localhost:3340", "https://use1-1.relay.n0.iroh.link./"]) expect(irohRelayProblem(good), good).toBeNull();
  });

  it("refuses a comma or a sub-delimiter in the push relay's host, and keeps names, IDNs, ports and IP literals", () => {
    for (const bad of badHosts("https")) expect(pushRelayProblem(bad), bad).toBe(`Not a relay address: ${bad}`);
    for (const good of [...goodHosts("https"), "http://[::1]:8080", "http://127.0.0.1:8080"]) expect(pushRelayProblem(good), good).toBeNull();
    // Another scheme is still said as one.
    expect(pushRelayProblem("http://relay,example.org")).toBe("Use an https:// relay address: http://relay,example.org");
  });

  it("refuses a comma or a sub-delimiter in the HyperDHT relay's host, and keeps names, IDNs, ports and IP literals", () => {
    for (const bad of badHosts("wss")) expect(hyperdhtRelayProblem(bad), bad).toBe(`Not a relay address: ${bad}`);
    for (const good of [...goodHosts("wss"), "ws://[::1]:49443", "ws://localhost:49443"]) expect(hyperdhtRelayProblem(good), good).toBeNull();
  });
});

describe("the engine's relay settings", () => {
  const transport = { publish: async () => {}, resolve: async () => null, describe: () => ({ protocol: "fixture", relays: [] }) };
  let node: GhostlyNode | undefined;
  afterEach(async () => { await node?.shutdown(); node = undefined; vi.unstubAllGlobals(); });
  async function started() {
    vi.stubGlobal("RTCPeerConnection", undefined);
    node = new GhostlyNode({ onState: vi.fn(), onMessages: vi.fn(), onCallSignal: vi.fn() }, { transport: transport as never, automaticWallets: false, nativeTransports: {} });
    await node.start();
    return node;
  }

  it("refuses two relays pasted on one line in each relay setting, and keeps what was set", async () => {
    await db.putSettings({ online: false, nick: "", relays: [], iceServers: [], mints: [], mintsInitialized: true, irohRelays: ["https://iroh.example.org/"], pushRelay: "https://push.example.org", hyperdhtRelay: "wss://dht.example.org" });
    const engine = await started();
    const iroh = "https://a.example,https://b.example";
    await expect(engine.updateSettings({ settings: { irohRelays: ["https://iroh.example.org/", iroh] } })).rejects.toThrow(`Not a relay address: ${iroh}`);
    await expect(engine.updateSettings({ settings: { pushRelay: "https://relay,example.org" } })).rejects.toThrow("Not a relay address: https://relay,example.org");
    await expect(engine.updateSettings({ settings: { hyperdhtRelay: "wss://a.example,wss://b.example" } })).rejects.toThrow("Not a relay address: wss://a.example,wss://b.example");
    expect(engine.getSettings()).toMatchObject({ irohRelays: ["https://iroh.example.org/"], pushRelay: "https://push.example.org", hyperdhtRelay: "wss://dht.example.org" });
    expect((await db.getSettings())).toMatchObject({ irohRelays: ["https://iroh.example.org/"], pushRelay: "https://push.example.org", hyperdhtRelay: "wss://dht.example.org" });
  });

  // Said as "Not a relay address" with the address without them, an address the field takes: a typo looked for in vain.
  it("refuses an Iroh or HyperDHT relay with a user and password in it as such, never saying the password, and keeps what was set", async () => {
    await db.putSettings({ online: false, nick: "", relays: [], iceServers: [], mints: [], mintsInitialized: true, irohRelays: ["https://iroh.example.org/"], hyperdhtRelay: "wss://dht.example.org" });
    const engine = await started();
    const refusals = [
      { irohRelays: ["https://iroh.example.org/", "https://user:secret@relay.example.org"] },
      { hyperdhtRelay: "wss://user:secret@relay.example.org" },
    ];
    for (const settings of refusals) {
      const error = await engine.updateSettings({ settings }).then(() => null, (e: unknown) => e as Error);
      expect(error?.message).toBe("Leave the user and password out of the address");
      expect(`${error?.message} ${error?.stack}`).not.toContain("secret");
    }
    // Any other problem in it is said as before, the address named without its user and password.
    const other = await engine.updateSettings({ settings: { irohRelays: ["https://user:secret@relay,example.org"] } }).then(() => null, (e: unknown) => e as Error);
    expect(other?.message).toBe("Not a relay address: https://relay,example.org");
    expect(`${other?.message} ${other?.stack}`).not.toContain("secret");
    expect(engine.getSettings()).toMatchObject({ irohRelays: ["https://iroh.example.org/"], hyperdhtRelay: "wss://dht.example.org" });
  });

  it("loads relays saved before their host was checked as saved: none dropped, no defaults in their place", async () => {
    // Refused at load, the Iroh relays would turn into n0's defaults, and the push relay into none, without a word.
    const saved = { irohRelays: ["https://a.example,https://b.example/"], pushRelay: "https://relay,example.org", hyperdhtRelay: "wss://relay*x.example.org" };
    await db.putSettings({ online: false, nick: "", relays: [], iceServers: [], mints: [], mintsInitialized: true, ...saved });
    const engine = await started();
    expect(engine.getSettings()).toMatchObject(saved);
    expect(engine.irohRelays).toEqual(saved.irohRelays);
    // A standby's copy of them (the device record) too.
    expect(standbyNetwork(saved).irohRelays).toEqual(saved.irohRelays);
    // The HyperDHT endpoint tries the saved relay, as before, and fails as a relay that does not answer.
    const opened: string[] = [];
    const createSocket = (url: string): WebSocket => { opened.push(url); throw new Error("no network in this test"); };
    await expect(createRelayedHyperEndpoint(Buffer.alloc(32, 7).toString("base64url"), saved.hyperdhtRelay, { createSocket })).rejects.toThrow("no network in this test");
    expect(opened).toEqual([saved.hyperdhtRelay]);
  });
});
