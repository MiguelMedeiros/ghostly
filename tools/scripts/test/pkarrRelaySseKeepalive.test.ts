// covers: transport.pkarr-relay
import { afterEach, describe, expect, it, vi } from "vitest";
import { createIdentity } from "../../../packages/core/src/identity";
/** The relay's SSE keepalive turn the app waits on (dev exports it from core relaySubscribe as PUSH_SSE_KEEPALIVE_MS). */
const PUSH_SSE_KEEPALIVE_MS = 30_000;
import { startRelay } from "../../../infra/services/pkarr-relay/relay.mjs";

const closers: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (closers.length) await closers.pop()!();
  vi.useRealTimers();
});

describe("Pkarr relay SSE keepalive (infra/services/pkarr-relay)", () => {
  it("writes its keepalive comment by the client's keepalive turn even with GHOSTLY_RELAY_PING_MS set longer", async () => {
    // Only the relay's intervals are fake; the sockets and the read timeout below run on real time.
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    const relay = await startRelay({ limits: { pingMs: 120_000 } });
    closers.push(() => relay.close());
    const controller = new AbortController();
    closers.push(() => controller.abort());

    const res = await fetch(`http://127.0.0.1:${relay.port}/subscribe?keys=${createIdentity().pubKeyZ32}&initial=0`, {
      signal: controller.signal,
    });
    expect(res.status).toBe(200);
    const reader = res.body!.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    const readUntil = async (needle: string, timeoutMs = 2_000) => {
      const deadline = Date.now() + timeoutMs;
      while (!buffer.includes(needle)) {
        const left = deadline - Date.now();
        if (left <= 0) return false;
        const chunk = await Promise.race([
          reader.read(),
          new Promise<null>((done) => setTimeout(() => done(null), left)),
        ]);
        if (chunk === null) return false;
        if (chunk.done) throw new Error("SSE stream closed early");
        buffer += decoder.decode(chunk.value, { stream: true });
      }
      return true;
    };

    expect(await readUntil("event: subscribed")).toBe(true);
    buffer = "";
    // The app takes an SSE stream with no byte past this turn (and a short margin) as dead and reopens it, its keys'
    // snapshot sent again; past PUSH_IDLE_TIMEOUT_MS it reopens even with the app in front.
    vi.advanceTimersByTime(PUSH_SSE_KEEPALIVE_MS);
    expect(await readUntil(": ping")).toBe(true);
    expect(relay.stats().subscribers).toBe(1);
    await reader.cancel().catch(() => {});
  });
});
