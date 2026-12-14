// covers: transport.pkarr-relay
import net from "node:net";

import { afterEach, describe, expect, it, vi } from "vitest";
import WebSocket from "ws";

import { createIdentity } from "../../../packages/core/src/identity";
import { createRelayPayload } from "../../../packages/core/src/pkarr";
import { startRelay } from "../../../infra/services/pkarr-relay/relay.mjs";

const KEYS = 256;

async function waitFor(check: () => boolean, what: string, timeoutMs = 10_000) {
  const start = Date.now();
  while (!check()) {
    if (Date.now() - start > timeoutMs) throw new Error(`Timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 10));
  }
}

describe("Pkarr relay snapshot writes (infra/services/pkarr-relay)", () => {
  const closers: Array<() => unknown> = [];
  afterEach(async () => {
    vi.restoreAllMocks();
    while (closers.length) await closers.pop()!();
  });

  it("sends a 256-key snapshot to the socket in a few writes, not one per frame, over WebSocket and SSE", async () => {
    const relay = await startRelay({ limits: { newKeysPerMinutePerIp: 1000, requestsPerMinute: 1000, bytesPerSecondPerIp: 8 * 1024 * 1024, burstBytesPerIp: 8 * 1024 * 1024 } });
    closers.push(() => relay.close());
    const base = `http://127.0.0.1:${relay.port}`;
    const t0 = BigInt(Date.now()) * 1000n;
    const keys: string[] = [];
    for (let i = 0; i < KEYS; i++) {
      const id = createIdentity();
      const payload = createRelayPayload(id, [{ label: "_ghostly", value: `${i}`.repeat(100) }], t0 + BigInt(i));
      expect((await fetch(`${base}/${id.pubKeyZ32}`, { method: "PUT", body: new Uint8Array(payload) })).status).toBe(204);
      keys.push(id.pubKeyZ32);
    }

    // Every write the relay's side of a connection hands to the operating system.
    let writes = 0;
    const count = function (this: net.Socket) { if (this.localPort === relay.port) writes++; };
    const proto = net.Socket.prototype as unknown as Record<"_write" | "_writev", (...args: unknown[]) => unknown>;
    for (const name of ["_write", "_writev"] as const) {
      const original = proto[name];
      vi.spyOn(proto, name).mockImplementation(function (this: net.Socket, ...args: unknown[]) {
        count.call(this);
        return original.apply(this, args);
      });
    }

    writes = 0;
    const ws = new WebSocket(`ws://127.0.0.1:${relay.port}/subscribe?keys=${keys.join(",")}`);
    closers.push(() => ws.close());
    let wsFrames = 0;
    ws.on("message", (data) => { if ((data as Buffer).toString("utf8").includes('"op":"update"')) wsFrames++; });
    await new Promise<void>((resolve, reject) => { ws.once("open", () => resolve()); ws.once("error", reject); });
    await waitFor(() => wsFrames === KEYS, "the WebSocket snapshot");
    expect(writes).toBeLessThan(16);

    // SSE already went out in a few writes (Node's HTTP response joins one tick's writes; corking it undid that in
    // Node 22, 266 writes): keep it that way.
    const controller = new AbortController();
    closers.push(() => controller.abort());
    writes = 0;
    const res = await fetch(`${base}/subscribe?keys=${keys.join(",")}`, { signal: controller.signal });
    expect(res.status).toBe(200);
    const reader = res.body!.getReader();
    const decoder = new TextDecoder();
    let text = "";
    const sseFrames = () => text.split("event: update\n").length - 1;
    void (async () => {
      for (;;) {
        const { done, value } = await reader.read().catch(() => ({ done: true, value: undefined }));
        if (done) return;
        text += decoder.decode(value, { stream: true });
      }
    })();
    await waitFor(() => sseFrames() === KEYS, "the SSE snapshot");
    expect(writes).toBeLessThan(16);
  });
});
