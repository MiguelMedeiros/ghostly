// covers: core.relay-client
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createLink } from "../src/invite";
import { LinkSession, PRESENCE_HEARTBEAT, RELAY_POLL_INTERVALS } from "../src/link";
import { RelayTransport } from "../src/relay";
import type { PublishFailedError } from "../src/transport";

/**
 * A chat's publish that failed, not for the relays' budget. Every 4 s for good, an idle daemon with 400 chats and its
 * relays out of reach tried 6,000 publishes a minute, each refused without a request. Now: relays that refuse it here
 * (left alone for failing, their network cooling down) get it when one is asked again, and that try is what finds them
 * back; relays that were asked and failed it get it less and less often, at most a minute apart. A publish that goes
 * out, and the network back, start the waits over; something new to say goes at once.
 */

const NOW = 1_800_000_000_000;
const MINUTE = 60_000;
beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime(NOW); });
afterEach(() => void vi.useRealTimers());

/** `mode`: "unreachable" (a refused connection: the request never left), "refusing" (each PUT answered 400), or "up". */
function setup() {
  let mode: "unreachable" | "refusing" | "up" = "unreachable";
  const requests: { at: number; method: string }[] = [];
  const fetchFn = (async (input: RequestInfo | URL, init?: RequestInit) => {
    void input;
    const method = init?.method ?? "GET";
    if (mode === "unreachable") throw Object.assign(new TypeError("fetch failed"), { cause: { code: "ECONNREFUSED" } });
    requests.push({ at: Date.now(), method });
    if (method === "PUT") return new Response(null, { status: mode === "up" ? 204 : 400 });
    return new Response(null, { status: 404 });
  }) as typeof fetch;
  const transport = new RelayTransport({ relays: ["https://a.test", "https://b.test"], requestsPerMinute: Infinity, log: () => {}, fetch: fetchFn });
  // Each publish the link tried, and when the relays that failed it said they would be asked again.
  const tries: { at: number; failed: boolean; askedAgainInMs: number }[] = [];
  const publish = transport.publish.bind(transport);
  vi.spyOn(transport, "publish").mockImplementation(async (...args: Parameters<typeof publish>) => {
    const at = Date.now();
    try {
      await publish(...args);
      tries.push({ at, failed: false, askedAgainInMs: 0 });
    } catch (error) {
      tries.push({ at, failed: true, askedAgainInMs: (error as PublishFailedError).askedAgainInMs ?? 0 });
      throw error;
    }
  });
  const { mine } = createLink();
  const link = new LinkSession({ params: mine, transport, pollIntervals: RELAY_POLL_INTERVALS, getServices: () => [{ id: "chat", type: "chat" }] });
  return { link, transport, tries, requests, setMode: (value: typeof mode) => { mode = value; } };
}

const gaps = (tries: { at: number }[]) => tries.slice(1).map((t, i) => t.at - tries[i].at);

it("every relay out of reach: a chat's publish goes again when a relay is asked again, and that try finds them back", async () => {
  const { link, tries, requests, setMode } = setup();
  try {
    link.start();
    await vi.advanceTimersByTimeAsync(10 * MINUTE);
    expect(tries.every((t) => t.failed)).toBe(true);
    // Every 4 s, that was 75 tries in five minutes; now one each time the relays are asked again (every 15 s, their probe).
    const firstFive = tries.filter((t) => t.at - NOW < 5 * MINUTE);
    expect(firstFive.length, JSON.stringify(gaps(tries))).toBeLessThanOrEqual(21);
    // Each failure said when a relay is asked again, and the next try went right then (4 s at the least), but for the
    // presence heartbeat's.
    for (const [i, t] of tries.slice(0, -1).entries()) {
      expect(t.askedAgainInMs, `try ${i}`).toBeGreaterThan(0);
      if ((tries[i + 1].at - NOW) % PRESENCE_HEARTBEAT === 0) continue;
      expect(tries[i + 1].at - t.at, `try ${i}`).toBe(Math.min(MINUTE, Math.max(4_000, t.askedAgainInMs)));
    }

    // The relays answer again: the next try asks them, and the packet goes out.
    setMode("up");
    const back = Date.now();
    await vi.advanceTimersByTimeAsync(30_000);
    const put = requests.find((r) => r.method === "PUT");
    expect(put, "a publish reached a relay").toBeDefined();
    expect(put!.at - back).toBeLessThanOrEqual(20_000);
    expect(tries.at(-1)!.failed).toBe(false);
  } finally {
    await link.stop(false);
  }
}, 20_000);

it("relays that answer and refuse it: a chat's publish goes again less and less often, at most a minute apart", async () => {
  const { link, tries, setMode } = setup();
  setMode("refusing");
  try {
    link.start();
    await vi.advanceTimersByTimeAsync(10 * MINUTE);
    expect(tries.every((t) => t.failed && t.askedAgainInMs === 0)).toBe(true);
    const firstFive = tries.filter((t) => t.at - NOW < 5 * MINUTE);
    expect(firstFive.length, JSON.stringify(gaps(tries))).toBeLessThanOrEqual(10);
    expect(gaps(tries).slice(0, 5)).toEqual([4_000, 8_000, 16_000, 32_000, MINUTE]);
    for (const gap of gaps(tries)) expect(gap).toBeLessThanOrEqual(MINUTE);
  } finally {
    await link.stop(false);
  }
}, 20_000);

it("a publish that goes out starts the waits over, and something new to say goes at once whatever the wait", async () => {
  const { link, tries, setMode } = setup();
  setMode("refusing");
  try {
    link.start();
    await vi.advanceTimersByTimeAsync(5 * MINUTE);
    expect(gaps(tries).at(-1)).toBe(MINUTE);

    // Something new to say does not wait for the next try.
    const before = tries.length;
    await link.sendMessage("still there?");
    expect(tries.length).toBe(before + 1);

    // The relays take the next try, then refuse again: a publish that fails then goes again 4 s later.
    setMode("up");
    await vi.advanceTimersByTimeAsync(MINUTE);
    expect(tries.at(-1)!.failed).toBe(false);
    setMode("refusing");
    const from = tries.length;
    link.refreshAdvertisement().catch(() => {});
    await vi.advanceTimersByTimeAsync(10_000);
    const again = tries.slice(from);
    expect(again.length, JSON.stringify(gaps(again))).toBeGreaterThanOrEqual(2);
    expect(again[0].failed).toBe(true);
    expect(again[1].at - again[0].at).toBe(4_000);
  } finally {
    await link.stop(false);
  }
}, 20_000);

it("the network back sends the waiting publish at once, and starts the waits over", async () => {
  const { link, transport, tries, setMode } = setup();
  setMode("refusing");
  try {
    link.start();
    await vi.advanceTimersByTimeAsync(5 * MINUTE);
    expect(gaps(tries).at(-1)).toBe(MINUTE);

    const from = tries.length;
    const at = Date.now();
    transport.networkChanged();
    link.networkBack();
    await vi.advanceTimersByTimeAsync(10_000);
    const again = tries.slice(from);
    expect(again.length, JSON.stringify(gaps(again))).toBeGreaterThanOrEqual(2);
    expect(again[0].at).toBe(at);
    expect(again[1].at - again[0].at).toBe(4_000);
  } finally {
    await link.stop(false);
  }
}, 20_000);
