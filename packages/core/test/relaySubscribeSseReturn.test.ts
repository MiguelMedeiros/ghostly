// covers: core.relay-client
import { afterEach, describe, expect, it, vi } from "vitest";
import { utf8Encode } from "../src/bytes";
import { createIdentity } from "../src/identity";
import {
  PUSH_IDLE_TIMEOUT_MS,
  PUSH_RETURN_PONG_TIMEOUT_MS,
  PUSH_SSE_KEEPALIVE_MS,
  RelayPushSubscriber,
} from "../src/relaySubscribe";

const cleanups: Array<() => void> = [];

afterEach(() => {
  while (cleanups.length > 0) cleanups.pop()!();
  vi.useRealTimers();
});

/** A push relay reached over SSE only, on a fake stream per opening; `push(i, text)` writes on opening `i`. */
function sseRelay() {
  const streams: ReadableStreamDefaultController<Uint8Array>[] = [];
  const reconnectingAt: number[] = [];
  const startedAt = Date.now();
  const key = createIdentity().pubKeyZ32;
  const sub = new RelayPushSubscriber({
    relays: ["https://sse-return.test"],
    createWebSocket: null,
    reconnectBaseMs: 100,
    random: () => 0,
    onRelayState: (event) => {
      if (event.state === "reconnecting") reconnectingAt.push(Date.now() - startedAt);
    },
    fetch: (async (_url, init) => {
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          streams.push(controller);
          controller.enqueue(utf8Encode(`event: subscribed\ndata: {"keys":["${key}"],"count":1}\n\n`));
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
  const push = (i: number, text: string) => streams[i].enqueue(utf8Encode(text));
  return { sub, key, streams, reconnectingAt, startedAt, push };
}

describe("RelayPushSubscriber: an SSE stream kept across a return to the app", () => {
  it("reopens within the return wait when its path died silently while the app was away (not after the idle timeout)", async () => {
    vi.useFakeTimers();
    const { sub, key, streams, reconnectingAt } = sseRelay();
    await vi.advanceTimersByTimeAsync(1);
    expect(streams).toHaveLength(1);
    expect(sub.isPushed(key)).toBe(true);

    // Away 40 s, longer than the keepalive: the path died meanwhile with no close, no byte comes any more.
    await vi.advanceTimersByTimeAsync(40_000);
    sub.networkChanged({ returned: true });
    expect(streams).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(PUSH_RETURN_PONG_TIMEOUT_MS - 10);
    expect(streams).toHaveLength(1);
    expect(sub.isPushed(key)).toBe(true);
    await vi.advanceTimersByTimeAsync(20);
    expect(reconnectingAt).toEqual([40_001 + PUSH_RETURN_PONG_TIMEOUT_MS]);
    await vi.advanceTimersByTimeAsync(200);
    expect(streams).toHaveLength(2);
    expect(sub.isPushed(key)).toBe(true);
    expect(40_001 + PUSH_RETURN_PONG_TIMEOUT_MS).toBeLessThan(PUSH_IDLE_TIMEOUT_MS);
  });

  it("keeps a stream that delivers its keepalive comment soon after the return", async () => {
    vi.useFakeTimers();
    const { sub, key, streams, reconnectingAt, push } = sseRelay();
    await vi.advanceTimersByTimeAsync(1);
    await vi.advanceTimersByTimeAsync(40_000);
    sub.networkChanged({ returned: true });
    await vi.advanceTimersByTimeAsync(300);
    // The keepalive the relay wrote while the app was away: a comment line, no event.
    push(0, ": ping\n\n");
    await vi.advanceTimersByTimeAsync(PUSH_RETURN_PONG_TIMEOUT_MS * 3);
    expect(streams).toHaveLength(1);
    expect(reconnectingAt).toEqual([]);
    expect(sub.isPushed(key)).toBe(true);
  });

  it("gives a stream heard from just before the return until its keepalive's turn, then reopens it if nothing came", async () => {
    vi.useFakeTimers();
    const { sub, streams, reconnectingAt, startedAt, push } = sseRelay();
    await vi.advanceTimersByTimeAsync(1);
    await vi.advanceTimersByTimeAsync(20_000);
    push(0, ": ping\n\n");
    await vi.advanceTimersByTimeAsync(1);
    const lastByteAt = 20_001;
    await vi.advanceTimersByTimeAsync(5_000);
    sub.networkChanged({ returned: true });

    // Not at the return's 5 s: the next keepalive is not due before lastByteAt + 30 s.
    await vi.advanceTimersByTimeAsync(PUSH_RETURN_PONG_TIMEOUT_MS + 1_000);
    expect(streams).toHaveLength(1);
    const deadline = lastByteAt + PUSH_SSE_KEEPALIVE_MS + PUSH_RETURN_PONG_TIMEOUT_MS;
    await vi.advanceTimersByTimeAsync(deadline - 10 - (Date.now() - startedAt));
    expect(streams).toHaveLength(1);
    expect(reconnectingAt).toEqual([]);
    await vi.advanceTimersByTimeAsync(300);
    expect(streams).toHaveLength(2);
    expect(reconnectingAt).toHaveLength(1);
    expect(Math.abs(reconnectingAt[0] - deadline)).toBeLessThanOrEqual(2);
  });

  it("keeps a stream heard from just before the return whose keepalive comes on time", async () => {
    vi.useFakeTimers();
    const { sub, streams, reconnectingAt, push } = sseRelay();
    await vi.advanceTimersByTimeAsync(1);
    await vi.advanceTimersByTimeAsync(20_000);
    push(0, ": ping\n\n");
    await vi.advanceTimersByTimeAsync(5_000);
    sub.networkChanged({ returned: true });
    await vi.advanceTimersByTimeAsync(PUSH_SSE_KEEPALIVE_MS - 5_000);
    push(0, ": ping\n\n");
    await vi.advanceTimersByTimeAsync(PUSH_RETURN_PONG_TIMEOUT_MS * 3);
    expect(streams).toHaveLength(1);
    expect(reconnectingAt).toEqual([]);
  });

  it("closing during the wait leaves no timer behind", async () => {
    vi.useFakeTimers();
    const { sub } = sseRelay();
    await vi.advanceTimersByTimeAsync(40_000);
    sub.networkChanged({ returned: true });
    sub.close();
    expect(vi.getTimerCount()).toBe(0);
  });
});
