import { afterEach, describe, expect, it } from "vitest";
import { createIdentity, createRelayPayload } from "@ghostly/core";
import { RelaysAndDht } from "../src/runtime/mainline";

// covers: headless.daemon, core.relay-client

interface StartedPkarrRelay {
  readonly port: number;
  stats(): { gets: number; subscribers: number };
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

describe("RelaysAndDht live push pass-through", () => {
  it("forwards subscribeKey, networkChanged, and close to RelayTransport for live <50 ms push delivery", async () => {
    const relay = await startRelay({
      port: 0,
      host: "127.0.0.1",
      limits: { requestsPerMinute: 5_000, connectsPerMinutePerIp: 500 },
    });
    cleanups.push(() => relay.close({ stopMs: 500 }));
    const url = `http://127.0.0.1:${relay.port}`;

    const reader = new RelaysAndDht(null, { relays: [url], requestsPerMinute: Infinity, log: () => {} }, true);
    const writer = new RelaysAndDht(null, { relays: [url], push: false, requestsPerMinute: Infinity, log: () => {} }, true);
    cleanups.push(() => reader.close(), () => writer.close());

    const peer = createIdentity();
    const seen: string[] = [];
    let deliveredAt = 0;

    const unsub = reader.subscribeKey(peer.pubKeyZ32, (packet) => {
      deliveredAt = performance.now();
      seen.push(packet.records[0]?.value ?? "");
    });

    const deadline = performance.now() + 2_000;
    while (!reader.relays.isPushed(peer.pubKeyZ32) && performance.now() < deadline) {
      await new Promise((r) => setTimeout(r, 5));
    }
    expect(reader.relays.isPushed(peer.pubKeyZ32)).toBe(true);

    await writer.publish(peer, [{ label: "_v", value: "warm" }]);
    const warmDeadline = performance.now() + 1_000;
    while (!seen.includes("warm") && performance.now() < warmDeadline) {
      await new Promise((r) => setTimeout(r, 2));
    }

    const latencies: number[] = [];
    for (const label of ["cli-1", "cli-2", "cli-3"]) {
      const payload = createRelayPayload(peer, [{ label: "_v", value: label }], writer.relays.nextTimestamp(peer.pubKeyZ32));
      const t0 = performance.now();
      await writer.publishPayload(peer.pubKeyZ32, payload);
      const waitUntil = performance.now() + 1_000;
      while (!seen.includes(label) && performance.now() < waitUntil) {
        await new Promise((r) => setTimeout(r, 1));
      }
      latencies.push(deliveredAt - t0);
    }

    expect(Math.min(...latencies)).toBeLessThan(50);
    expect((await reader.resolve(peer.pubKeyZ32))?.records[0]?.value).toBe("cli-3");
    expect(relay.stats().gets).toBe(0);

    reader.networkChanged();
    unsub();
    reader.close();
    const closeDeadline = performance.now() + 1_000;
    while (relay.stats().subscribers > 0 && performance.now() < closeDeadline) {
      await new Promise((r) => setTimeout(r, 5));
    }
    expect(relay.stats().subscribers).toBe(0);
  });
});
