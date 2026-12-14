// covers: transport.pkarr-relay
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { localRelay, type LocalRelay } from "./support/cli";

/** A packet of `size` bytes whose sequence (the 8 bytes at 64, after the signature) is `seq`, filled with `fill`. */
function packet(seq: number, fill: number, size = 80): Uint8Array<ArrayBuffer> {
  const body = Buffer.alloc(size, fill);
  body.writeBigUInt64BE(BigInt(seq), 64);
  return new Uint8Array(body);
}

/**
 * The relay the CLI tests serve on loopback keeps the public relays' rules, so a test on it sees a CLI that publishes
 * an older or a cut packet as a relay would: an older sequence keeps the stored packet, and a PUT shorter than a
 * signature and a timestamp (72 bytes) is refused.
 */
describe("the tests' loopback Pkarr relay", () => {
  let relay: LocalRelay;
  beforeAll(async () => { relay = await localRelay(); });
  afterAll(() => relay?.close());

  const put = async (key: string, body: Uint8Array<ArrayBuffer>) => (await fetch(`${relay.url}/${key}`, { method: "PUT", body })).status;
  const get = async (key: string) => {
    const response = await fetch(`${relay.url}/${key}`);
    return { status: response.status, body: new Uint8Array(await response.arrayBuffer()) };
  };

  it("keeps the stored packet when an older sequence comes after it", async () => {
    expect(await put("older", packet(5, 1))).toBe(204);
    expect(await put("older", packet(4, 2))).toBe(204);
    expect(await get("older")).toEqual({ status: 200, body: packet(5, 1) });
    // The same sequence again and a newer one each replace it.
    expect(await put("older", packet(5, 3))).toBe(204);
    expect(await get("older")).toEqual({ status: 200, body: packet(5, 3) });
    expect(await put("older", packet(6, 4))).toBe(204);
    expect(await get("older")).toEqual({ status: 200, body: packet(6, 4) });
  });

  it("refuses a PUT under 72 bytes with 400 and keeps what it had", async () => {
    expect(await put("short", new Uint8Array(71))).toBe(400);
    expect((await get("short")).status).toBe(404);
    expect(await put("short", packet(1, 1, 72))).toBe(204);
    expect(await put("short", new Uint8Array(71))).toBe(400);
    expect(await get("short")).toEqual({ status: 200, body: packet(1, 1, 72) });
  });

  it("logs each request's method and each PUT's key, refused ones included", async () => {
    relay.requests.length = 0;
    relay.puts.length = 0;
    await put("logged", packet(1, 1));
    await put("cut", new Uint8Array(10));
    await get("logged");
    expect({ requests: relay.requests, puts: relay.puts }).toEqual({ requests: ["PUT", "PUT", "GET"], puts: ["logged", "cut"] });
  });

  it("silent: takes a request, logs it, and never answers it", async () => {
    relay.requests.length = 0;
    relay.silent = true;
    try {
      await expect(fetch(`${relay.url}/logged`, { signal: AbortSignal.timeout(500) })).rejects.toThrow();
      expect(relay.requests).toEqual(["GET"]);
    } finally {
      relay.silent = false;
    }
    expect((await get("logged")).status).toBe(200);
  });
});
