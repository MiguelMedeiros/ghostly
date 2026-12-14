// covers: core.relay-client
import { afterEach, describe, expect, it, vi } from "vitest";
import { utf8Encode } from "../src/bytes";
import { createIdentity } from "../src/identity";
import { RelayPushSubscriber } from "../src/relaySubscribe";

const cleanups: Array<() => void> = [];

afterEach(() => {
  while (cleanups.length > 0) cleanups.pop()!();
});

/** Splits `bytes` into `step`-byte slices (`step = 1` sends one byte per read). */
function sliceBytes(bytes: Uint8Array, step: number): Uint8Array[] {
  const out: Uint8Array[] = [];
  for (let offset = 0; offset < bytes.byteLength; offset += step) {
    out.push(bytes.subarray(offset, Math.min(bytes.byteLength, offset + step)));
  }
  return out;
}

/** A push relay reached over SSE only whose one stream writes `chunks` (each its own read) and stays open. */
function sseRelay(chunks: (key: string) => Uint8Array[], idleTimeoutMs?: number) {
  let opened = 0;
  const key = createIdentity().pubKeyZ32;
  const sub = new RelayPushSubscriber({
    relays: ["https://sse-line-scan.test"],
    createWebSocket: null,
    idleTimeoutMs,
    maxInboundBytesPerSec: 64 * 1024 * 1024,
    fetch: (async (_url, init) => {
      opened++;
      const pieces = chunks(key);
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          for (const piece of pieces) controller.enqueue(piece);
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
  it("scans a long line sent in small pieces linearly in its length", async () => {
    const rawLine = utf8Encode(`: ${"x".repeat(60 * 1024)}\n`);
    const linePieces = sliceBytes(rawLine, 4);
    const beforeChars = RelayPushSubscriber.sseLineScanChars;
    const { sub, key, opened } = sseRelay((k) => [...linePieces, utf8Encode(subscribed(k))], 0);
    await vi.waitFor(() => expect(sub.isPushed(key)).toBe(true), { timeout: 20_000, interval: 5 });
    const scannedChars = RelayPushSubscriber.sseLineScanChars - beforeChars;
    expect(opened()).toBe(1);
    // Linear open-line buffering scans each piece once plus the joined line once (~2x length); quadratic rescanning did ~472M char checks (>7,600x length).
    expect(scannedChars).toBeGreaterThanOrEqual(rawLine.byteLength);
    expect(scannedChars).toBeLessThan(rawLine.byteLength * 4);
  }, 30_000);

  it("still reads an event whose every byte, multibyte UTF-8 and `\\r\\n` included, comes on its own", async () => {
    const { sub, key, opened } = sseRelay((k) => sliceBytes(utf8Encode(`: ping 👻\r\n${subscribed(k)}`), 1));
    await vi.waitFor(() => expect(sub.isPushed(key)).toBe(true), { timeout: 5_000, interval: 5 });
    expect(opened()).toBe(1);
  });

  it("still reads an event sent in one piece after a line sent in pieces", async () => {
    const { sub, key, opened } = sseRelay((k) => [": pi", "ng", "\r", `\n${subscribed(k)}`].map(utf8Encode));
    await vi.waitFor(() => expect(sub.isPushed(key)).toBe(true), { timeout: 5_000, interval: 5 });
    expect(opened()).toBe(1);
  });
});
