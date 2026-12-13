import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { irohRelays, pkarrRelays, publicStun, withoutPublicStun } from "../src/runtime/engine";
import { ghostly, home, ok, Running } from "./support/cli";
import {
  desktopPublicNetworkIn, desktopTestNetworkEnv, isolatedDesktopNetworkEnv, isolatedNetworkEnv, PUBLIC_NET_OPT_IN, publicNetworkIn, testNetworkEnv,
} from "./support/network";
// covers: headless.daemon

/**
 * A test's `ghostly` stays on this machine: no public Pkarr relay, Mainline DHT, HyperDHT bootstrap, Iroh relay or STUN
 * server, unless the run opts in (GHOSTLY_TEST_PUBLIC_NET=1). Each case sets the opt-in itself, off or on, so a shell
 * or a CI job that opts in does not change what it checks.
 */
const OFF = { [PUBLIC_NET_OPT_IN]: "0" };
const ON = { [PUBLIC_NET_OPT_IN]: "1" };

describe("a test's network", () => {
  it("is loopback or nowhere by default, for every network the CLI reaches", () => {
    const env = isolatedNetworkEnv(OFF);
    expect(publicNetworkIn(env)).toEqual([]);
    expect(env).toMatchObject({ GHOSTLY_DHT: "0", GHOSTLY_STUN: "0", GHOSTLY_HYPERDHT_BOOTSTRAP: "127.0.0.1:9", GHOSTLY_PKARR_RELAYS: "http://127.0.0.1:9", GHOSTLY_IROH_RELAYS: "http://127.0.0.1:9" });
    // The e2e infra's Iroh relay, when the shell has it.
    expect(isolatedNetworkEnv({ ...OFF, GHOSTLY_IROH_RELAY_URL: "http://127.0.0.1:47085" }).GHOSTLY_IROH_RELAYS).toBe("http://127.0.0.1:47085");
  });

  it("names each public network a test's environment would reach", () => {
    expect(publicNetworkIn({})).toHaveLength(5);
    const base = isolatedNetworkEnv(OFF);
    expect(publicNetworkIn({ ...base, GHOSTLY_PKARR_RELAYS: "http://127.0.0.1:4000,https://pkarr.pubky.app" })).toEqual(["Pkarr relay https://pkarr.pubky.app"]);
    expect(publicNetworkIn({ ...base, GHOSTLY_IROH_RELAYS: "https://use1-1.relay.n0.iroh.link/" })).toEqual(["Iroh relay https://use1-1.relay.n0.iroh.link/"]);
    expect(publicNetworkIn({ ...base, GHOSTLY_HYPERDHT_BOOTSTRAP: "node1.hyperdht.org:49737" })).toEqual(["HyperDHT node node1.hyperdht.org:49737"]);
    expect(publicNetworkIn({ ...base, GHOSTLY_DHT: "1", GHOSTLY_DHT_BOOTSTRAP: "router.bittorrent.com:6881" })).toEqual(["Mainline DHT node router.bittorrent.com:6881"]);
    expect(publicNetworkIn({ ...base, GHOSTLY_STUN: "1" })).toEqual(["WebRTC: the apps' public STUN servers (no GHOSTLY_STUN=0)"]);
    // Loopback testnets and relays are fine; so is WebRTC off, STUN and all.
    expect(publicNetworkIn({ ...base, GHOSTLY_DHT: "1", GHOSTLY_DHT_BOOTSTRAP: "127.0.0.1:6881", GHOSTLY_HYPERDHT_BOOTSTRAP: "localhost:1,127.0.0.1:2" })).toEqual([]);
    expect(publicNetworkIn({ ...base, GHOSTLY_STUN: undefined, GHOSTLY_WEBRTC: "0" })).toEqual([]);
  });

  it("refuses a test's own environment that reaches a public network, unless the run opts in", () => {
    expect(() => testNetworkEnv(OFF, { GHOSTLY_PKARR_RELAYS: "https://relay.pkarr.org" })).toThrow(/public network[\s\S]*Pkarr relay https:\/\/relay\.pkarr\.org/);
    expect(() => testNetworkEnv(OFF, { GHOSTLY_STUN: undefined })).toThrow(/STUN/);
    expect(testNetworkEnv(OFF, { GHOSTLY_PKARR_RELAYS: "http://127.0.0.1:4000" })).toMatchObject({ GHOSTLY_PKARR_RELAYS: "http://127.0.0.1:4000", GHOSTLY_STUN: "0" });
    // Opted in: the app's own networks (the Mainline DHT still off).
    const open = testNetworkEnv(ON, { GHOSTLY_PKARR_RELAYS: undefined, GHOSTLY_HYPERDHT_BOOTSTRAP: undefined, GHOSTLY_IROH_RELAYS: undefined, GHOSTLY_STUN: undefined });
    expect(open.GHOSTLY_DHT).toBe("0");
    expect(publicNetworkIn(open).length).toBeGreaterThan(0);
  });
});

describe("a Desktop app's network under the e2e drivers", () => {
  it("is loopback or nowhere by default, in the knobs Desktop reads", () => {
    const env = isolatedDesktopNetworkEnv(OFF);
    expect(desktopPublicNetworkIn(env)).toEqual([]);
    // GHOSTLY_PKARR_RELAYS alone: those relays and no Mainline DHT (apps/desktop/src/pkarr_network.rs).
    expect(env).toEqual({ GHOSTLY_PKARR_RELAYS: "http://127.0.0.1:9", GHOSTLY_HYPERDHT_BOOTSTRAP: "127.0.0.1:9", GHOSTLY_IROH_RELAYS: "http://127.0.0.1:9" });
    expect(isolatedDesktopNetworkEnv({ ...OFF, GHOSTLY_IROH_RELAY_URL: "http://127.0.0.1:47085" }).GHOSTLY_IROH_RELAYS).toBe("http://127.0.0.1:47085");
    expect(isolatedDesktopNetworkEnv(ON)).toEqual({});
  });

  it("names each public network a Desktop app's environment would reach", () => {
    expect(desktopPublicNetworkIn({})).toHaveLength(3);
    const base = isolatedDesktopNetworkEnv(OFF);
    expect(desktopPublicNetworkIn({ ...base, GHOSTLY_PKARR_RELAYS: "" })).toEqual(["Pkarr: no GHOSTLY_PKARR_RELAYS, so the public relays and the public Mainline DHT"]);
    expect(desktopPublicNetworkIn({ ...base, GHOSTLY_PKARR_RELAYS: "https://pkarr.pubky.app" })).toEqual(["Pkarr relay https://pkarr.pubky.app"]);
    expect(desktopPublicNetworkIn({ ...base, GHOSTLY_PKARR_DHT_BOOTSTRAP: "67.215.246.10:6881" })).toEqual(["Mainline DHT node 67.215.246.10:6881"]);
    expect(desktopPublicNetworkIn({ ...base, GHOSTLY_HYPERDHT_BOOTSTRAP: "node1.hyperdht.org:49737" })).toEqual(["HyperDHT node node1.hyperdht.org:49737"]);
    expect(desktopPublicNetworkIn({ ...base, GHOSTLY_IROH_RELAYS: "https://use1-1.relay.n0.iroh.link/" })).toEqual(["Iroh relay https://use1-1.relay.n0.iroh.link/"]);
    // A test's own loopback network: a relay, a Mainline testnet, a HyperDHT testnet.
    expect(desktopPublicNetworkIn({ ...base, GHOSTLY_PKARR_RELAYS: "http://127.0.0.1:4000", GHOSTLY_PKARR_DHT_BOOTSTRAP: "127.0.0.1:6881", GHOSTLY_HYPERDHT_BOOTSTRAP: "127.0.0.1:2" })).toEqual([]);
  });

  it("goes under the test's own environment, and refuses one that reaches a public network unless the run opts in", () => {
    const env = desktopTestNetworkEnv(OFF, { GHOSTLY_PROFILE: "e2e-a" }, { GHOSTLY_PKARR_RELAYS: "http://127.0.0.1:4000" });
    expect(env).toMatchObject({ GHOSTLY_PROFILE: "e2e-a", GHOSTLY_PKARR_RELAYS: "http://127.0.0.1:4000", GHOSTLY_HYPERDHT_BOOTSTRAP: "127.0.0.1:9", GHOSTLY_IROH_RELAYS: "http://127.0.0.1:9" });
    expect(Object.values(env).every((value) => typeof value === "string")).toBe(true);
    expect(() => desktopTestNetworkEnv(OFF, { GHOSTLY_IROH_RELAYS: "https://euc1-1.relay.n0.iroh.link/" })).toThrow(/Desktop app would reach a public network[\s\S]*Iroh relay/);
    expect(() => desktopTestNetworkEnv(OFF, { GHOSTLY_PKARR_RELAYS: "" })).toThrow(/Pkarr/);
    const open = desktopTestNetworkEnv(ON, { GHOSTLY_PKARR_RELAYS: undefined, GHOSTLY_HYPERDHT_BOOTSTRAP: undefined, GHOSTLY_IROH_RELAYS: undefined });
    expect(desktopPublicNetworkIn(open)).toHaveLength(3);
  });

  it("is what every e2e driver starts the Desktop app with", () => {
    const e2e = fileURLToPath(new URL("../../../e2e/", import.meta.url));
    const files = (dir: string): string[] => readdirSync(dir, { withFileTypes: true }).flatMap((entry) =>
      entry.isDirectory() ? (entry.name === "node_modules" ? [] : files(join(dir, entry.name))) : entry.name.endsWith(".ts") ? [join(dir, entry.name)] : []);
    // GHOSTLY_E2E: "1" marks an app a test starts (no default Mainnet wallets); each start goes through the guard.
    const starters = files(e2e).filter((file) => readFileSync(file, "utf8").includes('GHOSTLY_E2E: "1"'));
    expect(starters.map((file) => file.slice(e2e.length)).sort()).toEqual(["desktop/single-instance.spec.ts", "support/desktop.ts", "support/desktopMac.ts", "support/streamCheck.ts"]);
    for (const file of starters) {
      const source = readFileSync(file, "utf8");
      expect(source.split('GHOSTLY_E2E: "1"').length - 1, file).toBe(source.split("desktopTestNetworkEnv({").length - 1);
    }
  });
});

describe("the CLI's knobs for a private network", () => {
  it("GHOSTLY_IROH_RELAYS: the only Iroh relays, https or http on loopback", () => {
    expect(irohRelays({})).toBeNull();
    expect(irohRelays({ GHOSTLY_IROH_RELAYS: " http://127.0.0.1:4020 , https://iroh.lan/ ," })).toEqual(["http://127.0.0.1:4020", "https://iroh.lan/"]);
    expect(() => irohRelays({ GHOSTLY_IROH_RELAYS: "http://iroh.lan" })).toThrow(expect.objectContaining({ code: "usage", message: expect.stringMatching(/GHOSTLY_IROH_RELAYS: Use an https:\/\/ relay/) }));
    // A host no DNS name has, as the irohRelays setting refuses: one relay that never resolves.
    expect(() => irohRelays({ GHOSTLY_IROH_RELAYS: "https://iroh.lan/,https://relay*x.lan/" })).toThrow(expect.objectContaining({ code: "usage", message: "GHOSTLY_IROH_RELAYS: Not a relay address: https://relay*x.lan/" }));
    // The Iroh endpoint takes five at most: a sixth left the profile with no Iroh at all, each chat's endpoint refused.
    const relays = (n: number) => Array.from({ length: n }, (_, i) => `https://iroh${i}.lan/`).join(",");
    expect(irohRelays({ GHOSTLY_IROH_RELAYS: relays(5) })).toHaveLength(5);
    expect(() => irohRelays({ GHOSTLY_IROH_RELAYS: relays(6) })).toThrow(expect.objectContaining({ code: "usage", message: "GHOSTLY_IROH_RELAYS: use at most 5 Iroh relays, not 6" }));
  });

  it("GHOSTLY_IROH_RELAYS and GHOSTLY_PKARR_RELAYS refused: the relay named without its user:password@ or ?query", () => {
    // The refusal lands on stderr and in daemon.log, which people paste: a relay's credentials stay out of it.
    const iroh: [string, string][] = [
      ["https://alice:s3cret@iroh.lan/?token=t0k", "GHOSTLY_IROH_RELAYS: Not a relay address: https://iroh.lan/"],
      ["http://alice:s3cret@iroh.lan/#t0k", "GHOSTLY_IROH_RELAYS: Use an https:// relay address: http://iroh.lan/"],
      ["https://alice:s3cret@iroh lan?token=t0k", "GHOSTLY_IROH_RELAYS: Not a relay address: https://iroh lan"],
      ["http://iroh.lan", "GHOSTLY_IROH_RELAYS: Use an https:// relay address: http://iroh.lan"],
      // A ? or # before the last @: that @ may be in the password or in the query, so neither is said, only the scheme.
      ["https://alice:s3cr#et@relay.example", "GHOSTLY_IROH_RELAYS: Not a relay address: https://…"],
      ["https://relay.example.org/?user=me@example.org&token=s3cr3t", "GHOSTLY_IROH_RELAYS: Not a relay address: https://…"],
      ["https://relay.example.org/#a@s3cr3t", "GHOSTLY_IROH_RELAYS: Not a relay address: https://…"],
      // A comma in the password splits the address before its @: only the refused piece's scheme is said.
      ["https://alice:hunter,s3cr3t@relay.example", "GHOSTLY_IROH_RELAYS: Not a relay address: https://…"],
    ];
    for (const [value, message] of iroh) expect(() => irohRelays({ GHOSTLY_IROH_RELAYS: value }), value).toThrow(expect.objectContaining({ code: "usage", message }));
    const pkarr: [string, string][] = [
      ["http://alice:s3cret@relay lan?token=t0k", 'GHOSTLY_PKARR_RELAYS takes http:// or https:// URLs, comma-separated, not "http://relay lan"'],
      ["relay.lan", 'GHOSTLY_PKARR_RELAYS takes http:// or https:// URLs, comma-separated, not "relay.lan"'],
      ["http://alice:s3cr?et@relay.example", 'GHOSTLY_PKARR_RELAYS takes http:// or https:// URLs, comma-separated, not "http://…"'],
      ["http://alice:hunter,s3cr3t@relay.example", 'GHOSTLY_PKARR_RELAYS takes http:// or https:// URLs, comma-separated, not "http://…"'],
    ];
    for (const [value, message] of pkarr) expect(() => pkarrRelays({ GHOSTLY_PKARR_RELAYS: value }), value).toThrow(expect.objectContaining({ code: "usage", message }));
  });

  it("GHOSTLY_IROH_RELAYS and GHOSTLY_PKARR_RELAYS: a long list of refused pieces is read at once", () => {
    const value = "a,".repeat(65536);
    for (const read of [() => irohRelays({ GHOSTLY_IROH_RELAYS: value }), () => pkarrRelays({ GHOSTLY_PKARR_RELAYS: value })]) {
      const start = performance.now();
      expect(read).toThrow(expect.objectContaining({ code: "usage" }));
      expect(performance.now() - start).toBeLessThan(2000);
    }
  });

  it("GHOSTLY_STUN=0: the apps' public STUN servers out, the profile's own kept", () => {
    expect(publicStun({})).toBe(true);
    expect(publicStun({ GHOSTLY_STUN: "0" })).toBe(false);
    const config = { iceServers: [{ urls: "stun:stun.l.google.com:19302" }, { urls: ["stun:stun1.l.google.com:19302", "stun:127.0.0.1:3478"] }, { urls: "turn:turn.lan", username: "u", credential: "p" }] };
    expect(withoutPublicStun(config)?.iceServers).toEqual([{ urls: ["stun:127.0.0.1:3478"] }, { urls: ["turn:turn.lan"], username: "u", credential: "p" }]);
    expect(withoutPublicStun(undefined)).toBeUndefined();
  });
});

describe("a daemon the helpers start", { timeout: 60_000 }, () => {
  const dir = home("isolated");
  let daemon: Running;
  beforeAll(() => { daemon = new Running(["--home", dir, "daemon"], OFF); });
  afterAll(() => daemon?.stop());

  it("homes Pkarr and Iroh on loopback only", async () => {
    await daemon.waitFor((line) => line.daemon === "ready");
    const state = ok(await ghostly(["--home", dir, "engine", "getState"], { env: OFF })) as { transport: { relays: string[]; iroh?: { relays: string[] } } };
    const hosts = [...state.transport.relays, ...(state.transport.iroh?.relays ?? [])].map((url) => new URL(url).hostname);
    expect(state.transport.iroh?.relays.length).toBeGreaterThan(0);
    expect(hosts.length).toBeGreaterThan(1);
    expect(hosts.filter((host) => !["127.0.0.1", "localhost", "[::1]"].includes(host))).toEqual([]);
  });
});
