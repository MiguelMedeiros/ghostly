import { describe, expect, it, vi } from "vitest";
import { nodeHoldFetch } from "../src/runtime/holdFetch";
import { publicOnly } from "../src/runtime/pushSend";
import { oddStatusServer } from "./support/oddStatusServer";

// covers: delivery.hold.protocol

describe("the CLI's held-item reads (WISP 404)", () => {
  it("does not connect when the storage's name resolves to this machine", async () => {
    await expect(nodeHoldFetch()("https://localhost/b/o")).rejects.toThrow(/not a public address/);
  });

  it("does not connect when the storage's name resolves to a private address, even among public ones", async () => {
    // What a name the contact set up to point into this device's network answers.
    const lying = publicOnly((_host, _options, callback) => callback(null, [{ address: "142.250.64.74", family: 4 }, { address: "192.168.1.1", family: 4 }]));
    await expect(nodeHoldFetch(lying)("https://s3.example.com/b/o")).rejects.toThrow(/not a public address/);
    const intranet = publicOnly((_host, _options, callback) => callback(null, [{ address: "10.0.0.5", family: 4 }]));
    await expect(nodeHoldFetch(intranet)(new URL("https://storage.example.com/b/o"))).rejects.toThrow(/not a public address/);
  });

  it("a storage's answer a Response cannot carry (205 with a body, a status of 600, a 101) is said at once, not thrown out of the request", async () => {
    const server = await oddStatusServer("s3.example.com");
    vi.stubEnv("NODE_TLS_REJECT_UNAUTHORIZED", "0");
    const thrown: unknown[] = [];
    const caught = (error: unknown) => { thrown.push(error); };
    process.on("uncaughtException", caught);
    try {
      const read = nodeHoldFetch(server.lookup);
      const started = Date.now();
      server.state.status = 205;
      expect((await read(`${server.origin}/b/o`, { signal: AbortSignal.timeout(3_000) })).status).toBe(205);
      for (const status of [600, 999, 101]) {
        server.state.status = status;
        await expect(read(`${server.origin}/b/o`, { signal: AbortSignal.timeout(3_000) }), String(status)).rejects.toThrow(String(status));
      }
      expect(Date.now() - started).toBeLessThan(5_000);
      expect(thrown).toEqual([]);
    } finally {
      process.off("uncaughtException", caught);
      vi.unstubAllEnvs();
      await server.close();
    }
  }, 30_000);
});
