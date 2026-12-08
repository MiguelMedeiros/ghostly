import { describe, expect, it, vi } from "vitest";
import { addressBytes, isPublicIp, nodePushSend, publicOnly, publicOnlyLookup } from "../src/runtime/pushSend";
import { oddStatusServer } from "./support/oddStatusServer";

// covers: push.wake.send

// The endpoint check, let through for a test server on this machine (it names a port) when `local.on` is set.
const local = vi.hoisted(() => ({ on: false }));
vi.mock("@ghostly/core", async (importOriginal) => {
  const core = await importOriginal<typeof import("@ghostly/core")>();
  return { ...core, checkPushEndpoint: (endpoint: string) => local.on ? new URL(endpoint) : core.checkPushEndpoint(endpoint) };
});

const push = (url: string) => ({ url, headers: { Authorization: "vapid t=a.b.c, k=K", TTL: "60" }, body: new Uint8Array(4) });

describe("the CLI's wake-up push (WISP 401 § Wake-up push)", () => {
  it("reads addresses as bytes", () => {
    expect([...addressBytes("10.1.2.3")!]).toEqual([10, 1, 2, 3]);
    expect(addressBytes("::1")![15]).toBe(1);
    expect([...addressBytes("::ffff:127.0.0.1")!.subarray(10)]).toEqual([0xff, 0xff, 127, 0, 0, 1]);
    expect(addressBytes("2001:db8::1")![0]).toBe(0x20);
    expect(addressBytes("fcm.googleapis.com")).toBeNull();
  });

  it.each(["127.0.0.1", "10.0.0.8", "192.168.1.1", "169.254.169.254", "100.81.12.32", "::1", "fe80::1", "fd00::1", "::ffff:10.0.0.1", "0.0.0.0"])("%s is not public", (address) => {
    expect(isPublicIp(address)).toBe(false);
  });

  it.each(["142.250.64.74", "2607:f8b0:4004:c1b::5f"])("%s is public", (address) => {
    expect(isPublicIp(address)).toBe(true);
  });

  it("posts to push services only", async () => {
    for (const url of ["https://push.example.com/x", "https://127.0.0.1.nip.io/x", "https://fcm.googleapis.com:8443/x", "http://fcm.googleapis.com/x"]) {
      await expect(nodePushSend(push(url))).rejects.toThrow();
    }
  });

  it("refuses a name that resolves to a local address", async () => {
    const error = await new Promise<Error | null>((resolve) => publicOnlyLookup("localhost", {}, (e) => resolve(e)));
    expect(error?.message).toMatch(/not a public address/);
  });

  it("does not connect when the push service's name resolves to a private address", async () => {
    // What a poisoned or rebinding resolver answers for a push service's name.
    const lying = publicOnly((_host, _options, callback) => callback(null, [{ address: "142.250.64.74", family: 4 }, { address: "127.0.0.1", family: 4 }]));
    await expect(nodePushSend(push("https://fcm.googleapis.com/fcm/send/x"), lying)).rejects.toThrow(/not a public address/);
  });

  it("a push service answering 101 is refused at once, not left pending for good", async () => {
    const server = await oddStatusServer("fcm.googleapis.com");
    vi.stubEnv("NODE_TLS_REJECT_UNAUTHORIZED", "0");
    local.on = true;
    try {
      server.state.status = 201;
      expect(await nodePushSend(push(`${server.origin}/fcm/send/x`), server.lookup)).toBe(201);
      server.state.status = 101;
      const started = Date.now();
      const sent = nodePushSend(push(`${server.origin}/fcm/send/x`), server.lookup).then(() => "sent", (error: Error) => error.message);
      // The request's own 10 s timeout never ends it: the socket is gone once Node has read the 101.
      const hung = new Promise<string>((resolve) => setTimeout(() => resolve("pending"), 12_000));
      expect(await Promise.race([sent, hung])).toMatch(/101/);
      expect(Date.now() - started).toBeLessThan(5_000);
    } finally {
      local.on = false;
      vi.unstubAllEnvs();
      await server.close();
    }
  }, 30_000);
});
