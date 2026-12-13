import { afterEach, describe, expect, it } from "vitest";
import { FRESH_READ_MS, createIdentity, createRelayPayload, parseRelayPayload, type SignedPacket } from "@ghostly/core";
import { RelaysAndDht, type Mainline } from "../src/runtime/mainline";

// covers: headless.daemon, core.relay-client, settings.network.relay-only

interface StartedPkarrRelay {
  readonly port: number;
  close(options?: { stopMs?: number }): Promise<void>;
}

interface PkarrRelayModule {
  startRelay(options?: {
    port?: number;
    host?: string;
    limits?: Record<string, number>;
  }): Promise<StartedPkarrRelay>;
}

const pkarrRelayModulePath = new URL("../../../infra/services/pkarr-relay/relay.mjs", import.meta.url).href;
const { startRelay } = (await import(/* @vite-ignore */ pkarrRelayModulePath)) as PkarrRelayModule;

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop()!;
    await fn();
  }
});

describe("RelaysAndDht discovery().path accuracy", () => {
  it("stops reporting dht when Hide my IP closes the DHT, and updates to the relay that answers", async () => {
    const packets = new Map<string, Uint8Array>();
    let relaysDown = true;
    const fetchFn = (async (input: RequestInfo | URL, init?: RequestInit) => {
      if (relaysDown) return new Response("down", { status: 500 });
      const key = new URL(String(input)).pathname.slice(1);
      if (init?.method === "PUT") {
        packets.set(key, new Uint8Array(init.body as ArrayBuffer));
        return new Response(null, { status: 204 });
      }
      const found = packets.get(key);
      return found ? new Response(found as BodyInit) : new Response(null, { status: 404 });
    }) as typeof fetch;

    const peer = createIdentity();
    const dhtPayload = createRelayPayload(peer, [{ label: "_v", value: "from-dht" }], BigInt(Date.now()) * 1000n);
    const dhtPacket = parseRelayPayload(peer.pubKeyZ32, dhtPayload);
    let stopped = 0;
    const dht = {
      get: async (key: string): Promise<SignedPacket | null> => (key === peer.pubKeyZ32 ? dhtPacket : null),
      put: async () => 8,
      stop: async () => { stopped += 1; },
    } as unknown as Mainline;

    const transport = new RelaysAndDht(dht, { relays: ["https://relay-one.test"], fetch: fetchFn, push: false, log: () => {} });
    cleanups.push(() => transport.close());

    expect((await transport.resolve(peer.pubKeyZ32))?.records[0]?.value).toBe("from-dht");
    expect(transport.discovery().path).toEqual({ via: "dht" });

    // Turning Hide my IP on closes the DHT node: discovery() must no longer claim direct DHT reads.
    transport.configure({ relays: ["https://relay-one.test"], readRelays: true, dhtDirect: false });
    expect(stopped).toBe(1);
    expect(transport.discovery().path).toBeNull();

    // Subsequent reads go through the HTTP relay alone and record that relay as the active discovery path,
    // including after Hide my IP is turned off again before any new DHT read happens.
    relaysDown = false;
    transport.networkChanged();
    packets.set(peer.pubKeyZ32, createRelayPayload(peer, [{ label: "_v", value: "from-relay" }], BigInt(Date.now() + 1_000) * 1000n));
    await new Promise((r) => setTimeout(r, FRESH_READ_MS + 50));
    expect((await transport.resolve(peer.pubKeyZ32))?.records[0]?.value).toBe("from-relay");
    expect(transport.discovery().path).toEqual({ via: "relay", relay: "https://relay-one.test" });

    transport.configure({ relays: ["https://relay-one.test"], readRelays: false, dhtDirect: true });
    expect(transport.discovery().path).toEqual({ via: "relay", relay: "https://relay-one.test" });
  });

  it("switches discovery().path from dht back to relay when a live push frame arrives via subscribeKey", async () => {
    const relay = await startRelay({
      port: 0,
      host: "127.0.0.1",
      limits: { requestsPerMinute: 5_000, connectsPerMinutePerIp: 500 },
    });
    cleanups.push(() => relay.close({ stopMs: 500 }));
    const url = `http://127.0.0.1:${relay.port}`;

    const firstPeer = createIdentity();
    const dhtPayload = createRelayPayload(firstPeer, [{ label: "_v", value: "dht-first" }], BigInt(Date.now()) * 1000n);
    const dhtPacket = parseRelayPayload(firstPeer.pubKeyZ32, dhtPayload);
    let failHttp = true;
    const realFetch = globalThis.fetch;
    const fetchFn = (async (input: RequestInfo | URL, init?: RequestInit) => {
      if (failHttp && !String(input).includes("/subscribe")) return new Response("down", { status: 500 });
      return realFetch(input, init);
    }) as typeof fetch;

    const dht = {
      get: async (key: string): Promise<SignedPacket | null> => (key === firstPeer.pubKeyZ32 ? dhtPacket : null),
      put: async () => 8,
      stop: async () => {},
    } as unknown as Mainline;

    const reader = new RelaysAndDht(dht, { relays: [url], fetch: fetchFn, requestsPerMinute: Infinity, log: () => {} }, true);
    const writer = new RelaysAndDht(null, { relays: [url], push: false, requestsPerMinute: Infinity, log: () => {} }, true);
    cleanups.push(() => reader.close(), () => writer.close());

    expect((await reader.resolve(firstPeer.pubKeyZ32))?.records[0]?.value).toBe("dht-first");
    expect(reader.discovery().path).toEqual({ via: "dht" });

    failHttp = false;
    const watched = createIdentity();
    const received: string[] = [];
    const unsub = reader.subscribeKey(watched.pubKeyZ32, (packet) => {
      received.push(packet.records[0]?.value ?? "");
    });
    cleanups.push(unsub);

    const subDeadline = performance.now() + 2_000;
    while (!reader.relays.isPushed(watched.pubKeyZ32) && performance.now() < subDeadline) {
      await new Promise((r) => setTimeout(r, 5));
    }
    expect(reader.relays.isPushed(watched.pubKeyZ32)).toBe(true);

    await writer.publish(watched, [{ label: "_v", value: "pushed" }]);
    const pushDeadline = performance.now() + 1_000;
    while (!received.includes("pushed") && performance.now() < pushDeadline) {
      await new Promise((r) => setTimeout(r, 5));
    }
    expect(received).toEqual(["pushed"]);
    expect(reader.discovery().path).toEqual({ via: "relay", relay: url });
  });

  it("updates discovery().path to relay when a hedged read of an unpublished key fails on the DHT and answers 404 on the relay", async () => {
    let slow404 = false;
    const fetchFn = (async () => {
      if (!slow404) return new Response("down", { status: 500 });
      await new Promise((r) => setTimeout(r, 1_700));
      return new Response(null, { status: 404 });
    }) as typeof fetch;

    const peer = createIdentity();
    const dhtPayload = createRelayPayload(peer, [{ label: "_v", value: "from-dht" }], BigInt(Date.now()) * 1000n);
    const dhtPacket = parseRelayPayload(peer.pubKeyZ32, dhtPayload);
    let dhtFails = false;
    const dht = {
      get: async (key: string): Promise<SignedPacket | null> => {
        if (dhtFails) throw new Error("DHT unreachable");
        return key === peer.pubKeyZ32 ? dhtPacket : null;
      },
      put: async () => 8,
      stop: async () => {},
    } as unknown as Mainline;

    const transport = new RelaysAndDht(dht, { relays: ["https://relay-one.test"], fetch: fetchFn, push: false, log: () => {} });
    cleanups.push(() => transport.close());

    expect((await transport.resolve(peer.pubKeyZ32))?.records[0]?.value).toBe("from-dht");
    expect(transport.discovery().path).toEqual({ via: "dht" });

    // Wait out the GET network error cooldown or reset via networkChanged(), then run a hedged 404 read where DHT fails.
    transport.networkChanged();
    slow404 = true;
    dhtFails = true;
    expect(await transport.resolve(createIdentity().pubKeyZ32)).toBeNull();
    expect(transport.discovery().path).toEqual({ via: "relay", relay: "https://relay-one.test" });
  });
});
