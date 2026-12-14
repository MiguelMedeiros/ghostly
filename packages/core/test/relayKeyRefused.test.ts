import { describe, expect, it } from "vitest";
import { BatchCapabilityCache, RelayTransport, createIdentity, createRelayPayload, toBase64 } from "../src";

// covers: core.relay-client, core.relay-breaker

const RELAY = "https://relay.test";
const refusal = () => new Response(JSON.stringify({ error: "Invalid public key" }), { status: 400, headers: { "content-type": "application/json" } });

/** A relay that answers `400 Invalid public key` for `refused` (alone or in a batch) and serves `packets`. */
function relayFetch(packets: Map<string, Uint8Array>, refused: string, seen: { method: string; keys?: string[] }[]): typeof fetch {
  return (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input)), method = init?.method ?? "GET";
    if (method === "POST" && url.pathname === "/batch") {
      const keys = (JSON.parse(String(init?.body)) as { keys: string[] }).keys;
      seen.push({ method, keys });
      if (keys.includes(refused)) return refusal();
      const out: Record<string, string | null> = {};
      for (const k of keys) out[k] = packets.has(k) ? toBase64(packets.get(k)!) : null;
      return new Response(JSON.stringify({ packets: out }), { status: 200, headers: { "content-type": "application/json" } });
    }
    const key = url.pathname.slice(1);
    seen.push({ method });
    if (key === refused) return refusal();
    const bytes = packets.get(key);
    return bytes ? new Response(bytes as BodyInit, { status: 200 }) : new Response(null, { status: 404 });
  }) as typeof fetch;
}

describe("a relay refusing one key", () => {
  const ids = Array.from({ length: 3 }, () => createIdentity());
  const packets = new Map(ids.map((id, i) => [id.pubKeyZ32, createRelayPayload(id, [{ label: "_ts", value: String(i) }], BigInt(30 + i))]));
  const refused = createIdentity().pubKeyZ32;

  it("fails that key's read only: the relay is not cooled down nor left alone for the others", async () => {
    const seen: { method: string }[] = [];
    const relay = new RelayTransport({ freshReadMs: 0, batch: false, relays: [RELAY], fetch: relayFetch(packets, refused, seen), log: () => {} });

    for (let i = 0; i < 4; i++) await expect(relay.resolve(refused)).rejects.toThrow();
    expect(seen).toHaveLength(4);
    expect((await relay.resolve(ids[0].pubKeyZ32))?.timestampMicros).toBe(30n);
    expect(seen).toHaveLength(5);
    expect(relay.discovery().relays[0].state).toBe("ok");
  });

  it("keeps the relay's batch: a batch holding the key falls back to single reads and the next batch is sent", async () => {
    const seen: { method: string; keys?: string[] }[] = [];
    const relay = new RelayTransport({ freshReadMs: 0, requestsPerMinute: Infinity, relays: [RELAY], fetch: relayFetch(packets, refused, seen), log: () => {} });

    const first = await Promise.allSettled([refused, ...ids.map((id) => id.pubKeyZ32)].map((key) => relay.resolve(key)));
    expect(first[0].status).toBe("rejected");
    expect(first.slice(1).map((r) => r.status === "fulfilled" && r.value?.timestampMicros)).toEqual([30n, 31n, 32n]);
    expect(relay.batchSupport(RELAY)).not.toBe("unsupported");

    seen.length = 0;
    const second = await Promise.all(ids.map((id) => relay.resolve(id.pubKeyZ32)));
    expect(second.map((p) => p?.timestampMicros)).toEqual([30n, 31n, 32n]);
    expect(seen).toEqual([{ method: "POST", keys: ids.map((id) => id.pubKeyZ32) }]);
    expect(relay.discovery().relays[0].state).toBe("ok");
  });

  it("lets a learned batch cap expire though batches keep succeeding", () => {
    const cache = new BatchCapabilityCache(10_000);
    cache.mark(RELAY, true, 1_000, 8);
    cache.mark(RELAY, true, 9_000);
    expect(cache.maxKeys(RELAY, 10_999)).toBe(8);
    expect(cache.maxKeys(RELAY, 11_000)).toBeUndefined();
    expect(cache.get(RELAY, 11_000)).toBe("supported");
  });
});
