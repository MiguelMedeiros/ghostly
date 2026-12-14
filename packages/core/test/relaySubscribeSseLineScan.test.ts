// covers: core.relay-client
import { afterEach, describe, expect, it, vi } from "vitest";
import { utf8Encode } from "../src/bytes";
import { createIdentity } from "../src/identity";
import { RelayPushSubscriber } from "../src/relaySubscribe";

const cleanups: Array<() => void> = [];

afterEach(() => {
  while (cleanups.length > 0) cleanups.pop()!();
});

/** A push relay reached over SSE only whose one stream writes `chunks` (each its own read) and stays open. */
function sseRelay(chunks: (key: string) => string[]) {
  let opened = 0;
  const key = createIdentity().pubKeyZ32;
  const sub = new RelayPushSubscriber({
    relays: ["https://sse-line-scan.test"],
    createWebSocket: null,
    maxInboundBytesPerSec: 64 * 1024 * 1024,
    fetch: (async (_url, init) => {
      opened++;
      const pieces = chunks(key);
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          for (const piece of pieces) controller.enqueue(utf8Encode(piece));
          init?.signal?.addEventListener("abort", () => {
            try { controller.close(); } catch { /* already closed */ }
          });
        },
      });
      return new Response(stream, { status: 200, headers: { "Content-Type": "text/event-stream" } });
    }) as typeof fetch,
  });
  cleanups.push(() => sub.close());
  sub.watch(key, () => {});
  return { sub, key, opened: () => opened };
}

const subscribed = (key: string) => `event: subscribed\r\ndata: {"keys":["${key}"],"count":1}\r\n\r\n`;

describe("RelayPushSubscriber: SSE lines that arrive in small pieces", () => {
  it("reads a long line sent one byte at a time in time linear in its length", async () => {
    const lineBytes = Array.from(utf8Encode(`: ${"x".repeat(60 * 1024)}\n`), (b) => new Uint8Array([b]));
    let opened = 0;
    const key = createIdentity().pubKeyZ32;
    const tail = utf8Encode(subscribed(key));
    const started = performance.now();
    const sub = new RelayPushSubscriber({
      relays: ["https://sse-line-scan.test"],
      createWebSocket: null,
      maxInboundBytesPerSec: 64 * 1024 * 1024,
      fetch: (async (_url, init) => {
        opened++;
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            for (const piece of lineBytes) controller.enqueue(piece);
            controller.enqueue(tail);
            init?.signal?.addEventListener("abort", () => {
              try { controller.close(); } catch { /* already closed */ }
            });
          },
        });
        return new Response(stream, { status: 200, headers: { "Content-Type": "text/event-stream" } });
      }) as typeof fetch,
    });
    cleanups.push(() => sub.close());
    sub.watch(key, () => {});
    await vi.waitFor(() => expect(sub.isPushed(key)).toBe(true), { timeout: 20_000, interval: 5 });
    const elapsed = performance.now() - started;
    expect(opened).toBe(1);
    // Scanning the open line again at every byte took ~18 s on shared CI runners (~4 s locally); read once it stays well under 2 s.
    expect(elapsed).toBeLessThan(2_500);
  }, 30_000);

  it("still reads an event whose every byte, `\\r\\n` included, comes on its own", async () => {
    const { sub, key, opened } = sseRelay((k) => [": ping\r\n", ...subscribed(k).split("")]);
    await vi.waitFor(() => expect(sub.isPushed(key)).toBe(true), { timeout: 5_000, interval: 5 });
    expect(opened()).toBe(1);
  });

  it("still reads an event sent in one piece after a line sent in pieces", async () => {
    const { sub, key, opened } = sseRelay((k) => [": pi", "ng", "\r", `\n${subscribed(k)}`]);
    await vi.waitFor(() => expect(sub.isPushed(key)).toBe(true), { timeout: 5_000, interval: 5 });
    expect(opened()).toBe(1);
  });
});
