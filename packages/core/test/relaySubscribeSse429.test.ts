// covers: core.relay-client
import { afterEach, describe, expect, it, vi } from "vitest";
import { utf8Encode } from "../src/bytes";
import { createIdentity } from "../src/identity";
import { RelayPushSubscriber } from "../src/relaySubscribe";

const CONNECT_TIMEOUT_MS = 100;
const RECONNECT_BASE_MS = 100;

const cleanups: Array<() => void> = [];

afterEach(() => {
  while (cleanups.length > 0) cleanups.pop()!();
  vi.useRealTimers();
});

/**
 * A push relay reached over SSE only that answers every `/subscribe` with 429. `body: "never"` sends the headers and
 * then nothing (a relay, or a proxy in front of it, whose path dies after the headers); `body: "cap"` sends the usual
 * JSON error at once.
 */
function relayAnswering429(body: "never" | "cap", retryAfter = "0") {
  const subscribedAt: number[] = [];
  const states: string[] = [];
  const startedAt = Date.now();
  let cancelled = 0;
  const key = createIdentity().pubKeyZ32;
  const sub = new RelayPushSubscriber({
    relays: ["https://sse-429.test"],
    createWebSocket: null,
    connectTimeoutMs: CONNECT_TIMEOUT_MS,
    idleTimeoutMs: 200,
    reconnectBaseMs: RECONNECT_BASE_MS,
    random: () => 0,
    onRelayState: (event) => states.push(event.state),
    fetch: (async () => {
      subscribedAt.push(Date.now() - startedAt);
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          if (body === "cap") {
            controller.enqueue(utf8Encode(JSON.stringify({
              code: "max_keys_per_connection",
              error: "At most 64 keys per connection",
            })));
            controller.close();
          }
        },
        cancel() {
          cancelled++;
        },
      });
      return new Response(stream, {
        status: 429,
        headers: { "Content-Type": "application/json", "Retry-After": retryAfter },
      });
    }) as typeof fetch,
  });
  cleanups.push(() => sub.close());
  sub.watch(key, () => {});
  return { sub, key, subscribedAt, states, cancelled: () => cancelled };
}

describe("RelayPushSubscriber: a 429 on /subscribe whose body never comes", () => {
  it("gives up on the body after the connect timeout, cancels it and asks again", async () => {
    vi.useFakeTimers();
    const relay = relayAnswering429("never");
    await vi.advanceTimersByTimeAsync(1);
    expect(relay.subscribedAt).toHaveLength(1);
    expect(relay.cancelled()).toBe(0);

    await vi.advanceTimersByTimeAsync(CONNECT_TIMEOUT_MS);
    expect(relay.cancelled()).toBe(1);

    // The usual backoff after a 429: half the base delay with `random: () => 0`, then the stream is asked for again.
    await vi.advanceTimersByTimeAsync(RECONNECT_BASE_MS);
    expect(relay.subscribedAt).toHaveLength(2);

    await vi.advanceTimersByTimeAsync(3_000);
    expect(relay.subscribedAt.length).toBeGreaterThan(2);
    // Every body that never came was dropped, not left with a read pending.
    expect(relay.cancelled()).toBeGreaterThanOrEqual(relay.subscribedAt.length - 1);
  });

  it("still waits out the 429's Retry-After before asking again", async () => {
    vi.useFakeTimers();
    const relay = relayAnswering429("never", "2");
    await vi.advanceTimersByTimeAsync(1 + CONNECT_TIMEOUT_MS + 1);
    expect(relay.cancelled()).toBe(1);
    await vi.advanceTimersByTimeAsync(2_000 - 10);
    expect(relay.subscribedAt).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(20);
    expect(relay.subscribedAt).toHaveLength(2);
  });

  it("drops the body it waits for when the subscriber closes meanwhile, and asks no more", async () => {
    vi.useFakeTimers();
    const relay = relayAnswering429("never");
    await vi.advanceTimersByTimeAsync(1);
    relay.sub.close();
    await vi.advanceTimersByTimeAsync(1);
    expect(relay.cancelled()).toBe(1);
    await vi.advanceTimersByTimeAsync(3_000);
    expect(relay.subscribedAt).toHaveLength(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("drops the body it waits for when the network changes, and leaves the stream opened anew alone", async () => {
    vi.useFakeTimers();
    const relay = relayAnswering429("never");
    await vi.advanceTimersByTimeAsync(20);
    relay.sub.networkChanged();
    await vi.advanceTimersByTimeAsync(1);
    expect(relay.cancelled()).toBe(1);
    expect(relay.subscribedAt).toEqual([0, 20]);
    // The new /subscribe waits for its own body until its connect timeout; the old one schedules nothing over it.
    await vi.advanceTimersByTimeAsync(CONNECT_TIMEOUT_MS - 10);
    expect(relay.subscribedAt).toHaveLength(2);
    expect(relay.cancelled()).toBe(1);
    await vi.advanceTimersByTimeAsync(10 + RECONNECT_BASE_MS / 2);
    expect(relay.subscribedAt).toHaveLength(3);
    expect(relay.cancelled()).toBe(2);
  });

  it("reads a body that comes at once as before, and leaves only the reconnect timer behind", async () => {
    vi.useFakeTimers();
    const relay = relayAnswering429("cap");
    await vi.advanceTimersByTimeAsync(1);
    expect(relay.subscribedAt).toHaveLength(1);
    // No wait for the body: the reconnect is already scheduled and the body's timer is gone.
    expect(relay.states.at(-1)).toBe("reconnecting");
    expect(vi.getTimerCount()).toBe(1);
    await vi.advanceTimersByTimeAsync(RECONNECT_BASE_MS / 2);
    expect(relay.subscribedAt).toEqual([0, RECONNECT_BASE_MS / 2]);
  });
});
