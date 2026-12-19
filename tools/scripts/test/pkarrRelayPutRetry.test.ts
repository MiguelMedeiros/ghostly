// covers: transport.pkarr-relay
import { afterEach, describe, expect, it } from "vitest";

import { createIdentity } from "../../../packages/core/src/identity";
import { createRelayPayload } from "../../../packages/core/src/pkarr";
import { decodeZ32PublicKey, startRelay, upstreamReason } from "../../../infra/services/pkarr-relay/relay.mjs";

/**
 * An upstream Pkarr relay answers a PUT with 500 when no DHT node confirmed the store. The front relay puts the same
 * bytes once more after `upstreamPutRetryMs` (when that still fits the client's time), and logs the reason the upstream
 * gave, without anything shaped like a key or an address.
 */

const UPSTREAM = "http://upstream.test";

type Answer = { status: number; body?: string } | Promise<{ status: number; body?: string }>;
type Call = { method: string; key: string; body: Buffer | null };

function makePacket(identity = createIdentity(), value = "hello", seq?: bigint) {
  const ts = seq ?? BigInt(Date.now()) * 1000n;
  const payload = Buffer.from(createRelayPayload(identity, [{ label: "_ghostly", value }], ts));
  return { identity, key: identity.pubKeyZ32, seq: ts, payload };
}

/** A scripted upstream behind `fetchFn`: `answer` gives each PUT's answer; a GET finds nothing (404). */
function fakeUpstream(answer: (call: Call, n: number) => Answer) {
  const calls: Call[] = [];
  const fetchFn = async (url: string | URL, init: RequestInit = {}) => {
    const method = init.method ?? "GET";
    const call = { method, key: new URL(String(url)).pathname.slice(1), body: init.body ? Buffer.from(init.body as Uint8Array) : null };
    calls.push(call);
    if (method !== "PUT") return new Response(null, { status: 404 });
    const { status, body } = await answer(call, calls.filter((c) => c.method === "PUT").length);
    return new Response(status === 204 ? null : body ?? null, { status });
  };
  return { calls, puts: () => calls.filter((c) => c.method === "PUT"), fetchFn: fetchFn as unknown as typeof fetch };
}

/** A `sleepFn` that records each wait and ends it at once, or when `release()` is called if `held`. */
function fakeSleep({ held = false } = {}) {
  const waits: number[] = [];
  let release = () => {};
  let started: () => void = () => {};
  const waiting = new Promise<void>((resolve) => { started = resolve; });
  const sleepFn = (ms: number) => {
    waits.push(ms);
    started();
    return held ? new Promise<void>((resolve) => { release = resolve; }) : Promise.resolve();
  };
  return { waits, sleepFn, waiting, release: () => release() };
}

const closers: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  while (closers.length) await closers.pop()!();
});

async function boot(opts: {
  fetchFn: typeof fetch;
  sleepFn: (ms: number) => Promise<void>;
  putClock?: () => number;
  timeoutSignal?: (ms: number) => AbortSignal;
  limits?: Record<string, number>;
}) {
  const lines: string[] = [];
  const relay = await startRelay({
    port: 0,
    host: "127.0.0.1",
    upstreams: [UPSTREAM],
    log: (...args: unknown[]) => lines.push(args.join(" ")),
    ...opts,
    limits: { upstreamRefreshMs: 0, ...opts.limits },
  } as unknown as Parameters<typeof startRelay>[0]);
  closers.push(() => relay.close());
  return { base: `http://127.0.0.1:${relay.port}`, lines };
}

const put = (base: string, p: { key: string; payload: Buffer }) => fetch(`${base}/${p.key}`, { method: "PUT", body: new Uint8Array(p.payload) });

describe("Pkarr relay: an upstream PUT answered 500 is tried once more", () => {
  it("retries a 500 once with the same bytes, then answers 204 and caches the packet", async () => {
    const upstream = fakeUpstream((_call, n) => (n === 1 ? { status: 500, body: "DHT query timed out" } : { status: 204 }));
    const sleep = fakeSleep();
    const { base } = await boot({ fetchFn: upstream.fetchFn, sleepFn: sleep.sleepFn });
    const p = makePacket();

    expect((await put(base, p)).status).toBe(204);
    expect(upstream.puts()).toHaveLength(2);
    expect(upstream.puts().every((c) => c.body!.equals(p.payload))).toBe(true);
    expect(sleep.waits).toEqual([1500]);

    // Held here: the read is answered from the cache, without asking upstream.
    const got = await fetch(`${base}/${p.key}`);
    expect(got.status).toBe(200);
    expect(Buffer.from(await got.arrayBuffer()).equals(p.payload)).toBe(true);
    expect(upstream.calls).toHaveLength(2);
  });

  it("answers 502 after a second 500 and keeps nothing: exactly two upstream PUTs", async () => {
    const upstream = fakeUpstream(() => ({ status: 500, body: "DHT query timed out" }));
    const sleep = fakeSleep();
    const { base } = await boot({ fetchFn: upstream.fetchFn, sleepFn: sleep.sleepFn });
    const p = makePacket();

    const res = await put(base, p);
    expect(res.status).toBe(502);
    expect(await res.json()).toEqual({ error: "Upstream relay unavailable" });
    expect(upstream.puts()).toHaveLength(2);
    // Not cached: the read goes upstream and finds nothing there.
    expect((await fetch(`${base}/${p.key}`)).status).toBe(404);
    expect(upstream.calls.map((c) => c.method)).toEqual(["PUT", "PUT", "GET"]);
  });

  it.each([
    [409, 409],
    [400, 502],
    [429, 502],
    [502, 502],
    [503, 502],
    [504, 502],
  ])("never retries an upstream %i (client gets %i)", async (status, clientStatus) => {
    const upstream = fakeUpstream(() => ({ status, body: "nope" }));
    const sleep = fakeSleep();
    const { base } = await boot({ fetchFn: upstream.fetchFn, sleepFn: sleep.sleepFn });

    expect((await put(base, makePacket())).status).toBe(clientStatus);
    expect(upstream.puts()).toHaveLength(1);
    expect(sleep.waits).toEqual([]);
  });

  it("skips the retry when less than upstreamPutRetryMinMs of the budget is left after its wait", async () => {
    const upstream = fakeUpstream((_call, n) => (n === 1 ? { status: 500 } : { status: 204 }));
    const sleep = fakeSleep();
    // 1500 ms wait + 4000 ms least retry > 5000 ms budget, however fast the first answer came.
    const { base } = await boot({ fetchFn: upstream.fetchFn, sleepFn: sleep.sleepFn, limits: { upstreamPutBudgetMs: 5_000 } });

    expect((await put(base, makePacket())).status).toBe(502);
    expect(upstream.puts()).toHaveLength(1);
    expect(sleep.waits).toEqual([]);
  });

  it("does not retry with upstreamPutRetryMs 0", async () => {
    const upstream = fakeUpstream((_call, n) => (n === 1 ? { status: 500 } : { status: 204 }));
    const sleep = fakeSleep();
    const { base } = await boot({ fetchFn: upstream.fetchFn, sleepFn: sleep.sleepFn, limits: { upstreamPutRetryMs: 0 } });

    expect((await put(base, makePacket())).status).toBe(502);
    expect(upstream.puts()).toHaveLength(1);
  });

  it("retries a PUT /batch entry too", async () => {
    const upstream = fakeUpstream((_call, n) => (n === 1 ? { status: 500 } : { status: 204 }));
    const sleep = fakeSleep();
    const { base } = await boot({ fetchFn: upstream.fetchFn, sleepFn: sleep.sleepFn });
    const p = makePacket();

    const res = await fetch(`${base}/batch`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ packets: { [p.key]: p.payload.toString("base64") } }),
    });
    expect(res.status).toBe(200);
    expect(((await res.json()) as { results: Record<string, { status: string }> }).results[p.key].status).toBe("ok");
    expect(upstream.puts()).toHaveLength(2);
  });

  it("drops the retry when a newer packet for the key was stored during the wait", async () => {
    const id = createIdentity();
    const older = makePacket(id, "older");
    const newer = makePacket(id, "newer", older.seq + 1_000_000n);
    const upstream = fakeUpstream((call) => (call.body!.equals(older.payload) ? { status: 500 } : { status: 204 }));
    const sleep = fakeSleep({ held: true });
    const { base } = await boot({ fetchFn: upstream.fetchFn, sleepFn: sleep.sleepFn });

    const olderRes = put(base, older);
    await sleep.waiting;
    expect((await put(base, newer)).status).toBe(204);
    sleep.release();

    expect((await olderRes).status).toBe(409);
    expect(upstream.puts().map((c) => c.body!.equals(older.payload) ? "older" : "newer")).toEqual(["older", "newer"]);
    const got = await fetch(`${base}/${id.pubKeyZ32}`);
    expect(Buffer.from(await got.arrayBuffer()).equals(newer.payload)).toBe(true);
  });

  it("drops the retry when a newer packet for the key is still being put upstream", async () => {
    const id = createIdentity();
    const older = makePacket(id, "older");
    const newer = makePacket(id, "newer", older.seq + 1_000_000n);
    let answerNewer: (a: { status: number }) => void = () => {};
    let newerAsked: () => void = () => {};
    const newerSent = new Promise<void>((resolve) => { newerAsked = resolve; });
    const upstream = fakeUpstream((call) => {
      if (call.body!.equals(older.payload)) return { status: 500 };
      newerAsked();
      return new Promise((resolve) => { answerNewer = resolve; });
    });
    const sleep = fakeSleep({ held: true });
    const { base } = await boot({ fetchFn: upstream.fetchFn, sleepFn: sleep.sleepFn });

    const olderRes = put(base, older);
    await sleep.waiting;
    const newerRes = put(base, newer);
    await newerSent;
    sleep.release();

    expect((await olderRes).status).toBe(409);
    answerNewer({ status: 204 });
    expect((await newerRes).status).toBe(204);
    expect(upstream.puts()).toHaveLength(2);
  });
});

describe("Pkarr relay: a PUT retry is fit in the client's time, whatever the upstream timeout", () => {
  /**
   * A relay whose PUT budget runs on a clock the test moves: the first upstream PUT answers 500 after `firstMs`, the
   * wait before the retry takes `waitMs` (default: the wait asked), and the retry answers `retry` or, when `"hang"`,
   * only fails when its timeout signal fires (`expire`). Each upstream PUT's timeout is recorded in `timeouts`.
   */
  async function budgetRelay(opts: { firstMs: number; waitMs?: number; retry: { status: number } | "hang"; limits?: Record<string, number> }) {
    let now = 0;
    const timeouts: number[] = [];
    const signals: AbortController[] = [];
    const waits: number[] = [];
    let puts = 0;
    let retryAsked: () => void = () => {};
    const retrySent = new Promise<void>((resolve) => { retryAsked = resolve; });
    const fetchFn = (async (_url: string | URL, init: RequestInit = {}) => {
      if (init.method !== "PUT") return new Response(null, { status: 404 });
      puts++;
      if (puts === 1) {
        now += opts.firstMs;
        return new Response("DHT query timed out", { status: 500 });
      }
      retryAsked();
      if (opts.retry !== "hang") return new Response(null, { status: opts.retry.status });
      const signal = init.signal!;
      return new Promise<Response>((_resolve, reject) => signal.addEventListener("abort", () => reject(signal.reason), { once: true }));
    }) as unknown as typeof fetch;
    const { base } = await boot({
      fetchFn,
      sleepFn: async (ms) => { waits.push(ms); now += opts.waitMs ?? ms; },
      putClock: () => now,
      timeoutSignal: (ms) => {
        timeouts.push(ms);
        const controller = new AbortController();
        signals.push(controller);
        return controller.signal;
      },
      limits: opts.limits,
    });
    return {
      base,
      timeouts,
      waits,
      puts: () => puts,
      retrySent,
      expire: (i: number) => signals[i].abort(new DOMException("The operation was aborted due to timeout", "TimeoutError")),
    };
  }

  it("retries a 500 that came after 2 s with a 25 s upstream timeout, giving the retry what is left of the budget", async () => {
    const relay = await budgetRelay({ firstMs: 2_000, retry: { status: 204 }, limits: { upstreamTimeoutMs: 25_000 } });

    expect((await put(relay.base, makePacket())).status).toBe(204);
    expect(relay.puts()).toBe(2);
    expect(relay.waits).toEqual([1500]);
    // The first PUT keeps the whole upstream timeout; the retry gets 9000 - 2000 - 1500.
    expect(relay.timeouts).toEqual([25_000, 5_500]);
  });

  it("aborts that retry where the budget ends: the client gets 502 without waiting for the upstream timeout", async () => {
    const relay = await budgetRelay({ firstMs: 2_000, retry: "hang", limits: { upstreamTimeoutMs: 25_000 } });

    const res = put(relay.base, makePacket());
    await relay.retrySent;
    expect(relay.timeouts).toEqual([25_000, 5_500]);
    relay.expire(1);
    const answered = await res;
    expect(answered.status).toBe(502);
    expect(await answered.json()).toEqual({ error: "Upstream relay unavailable" });
    expect(relay.puts()).toBe(2);
  });

  it.each([
    // [first answer after (ms), retried, the retry's timeout]
    [3_500, true, 4_000],
    [3_600, false, undefined],
    [6_000, false, undefined],
  ])("a 500 after %i ms with a 25 s upstream timeout: retried %s", async (firstMs, retried, retryTimeout) => {
    const relay = await budgetRelay({ firstMs, retry: { status: 204 }, limits: { upstreamTimeoutMs: 25_000 } });

    expect((await put(relay.base, makePacket())).status).toBe(retried ? 204 : 502);
    expect(relay.puts()).toBe(retried ? 2 : 1);
    expect(relay.waits).toEqual(retried ? [1500] : []);
    expect(relay.timeouts).toEqual(retried ? [25_000, retryTimeout] : [25_000]);
  });

  it("drops the retry when its wait ran long and less than upstreamPutRetryMinMs is left", async () => {
    // 9000 - 2000 - 3100 = 3900 left after the wait, under the 4000 a retry needs.
    const relay = await budgetRelay({ firstMs: 2_000, waitMs: 3_100, retry: { status: 204 }, limits: { upstreamTimeoutMs: 25_000 } });

    expect((await put(relay.base, makePacket())).status).toBe(502);
    expect(relay.waits).toEqual([1500]);
    expect(relay.puts()).toBe(1);
  });

  it("with the default 5 s upstream timeout, the retry gets at most that timeout", async () => {
    const relay = await budgetRelay({ firstMs: 500, retry: { status: 204 } });

    expect((await put(relay.base, makePacket())).status).toBe(204);
    expect(relay.timeouts).toEqual([5_000, 5_000]);
  });

  it("asks a retry for no more than the upstream timeout when that is under upstreamPutRetryMinMs", async () => {
    // 9000 - 4000 - 1500 = 3500 left: under the 4000 least retry, but a 2000 ms upstream timeout fits.
    const relay = await budgetRelay({ firstMs: 4_000, retry: { status: 204 }, limits: { upstreamTimeoutMs: 2_000 } });

    expect((await put(relay.base, makePacket())).status).toBe(204);
    expect(relay.timeouts).toEqual([2_000, 2_000]);
  });
});

describe("Pkarr relay: the reason of an upstream 5xx in the log", () => {
  it("logs the reason after the status, without keys, addresses, packets or control bytes", async () => {
    const p = makePacket();
    const hexKey = Buffer.from(decodeZ32PublicKey(p.key)!).toString("hex");
    const body = `DHT query timed out\r\nfor ${p.key} at 203.0.113.7:6881 and [2001:db8::1]:6881 ${hexKey} ${p.payload.toString("base64")}\u0000\u00ff`;
    const upstream = fakeUpstream(() => ({ status: 500, body }));
    const { base, lines } = await boot({ fetchFn: upstream.fetchFn, sleepFn: fakeSleep().sleepFn });

    expect((await put(base, p)).status).toBe(502);
    const logged = lines.filter((l) => l.startsWith("upstream "));
    // The retry's identical failure is counted under the first line, not logged again.
    expect(logged).toEqual(["upstream put_http_500 DHT query timed out for at :6881 and :6881"]);
    for (const line of lines) {
      expect(line).not.toContain(p.key);
      expect(line).not.toContain("203.0.113.7");
      expect(line).not.toContain("2001:db8");
      expect(line).not.toContain(hexKey.slice(0, 16));
      expect(line).toMatch(/^[\x20-\x7e]*$/);
    }
  });

  it("gives each distinct reason one line, and counts the rest under the status past the cap", async () => {
    let n = 0;
    const upstream = fakeUpstream(() => ({ status: 500, body: `reason ${String.fromCharCode(97 + (n++ >> 1))}` }));
    const { base, lines } = await boot({ fetchFn: upstream.fetchFn, sleepFn: fakeSleep().sleepFn, limits: { upstreamBreakerThreshold: 1000 } });

    for (let i = 0; i < 12; i++) expect((await put(base, makePacket())).status).toBe(502);
    const logged = lines.filter((l) => l.startsWith("upstream "));
    expect(logged).toEqual([
      ...["a", "b", "c", "d", "e", "f", "g", "h"].map((r) => `upstream put_http_500 reason ${r}`),
      "upstream put_http_500",
    ]);
  });

  it("keeps an error's name and cuts the reason to one short line", () => {
    expect(upstreamReason(Buffer.from("NoClosestNodes: TooFewNodesResponded too_few_nodes_responded"))).toBe("NoClosestNodes: TooFewNodesResponded too_few_nodes_responded");
    expect(upstreamReason(Buffer.from("x".repeat(15) + " " + "y".repeat(200)))).toBe("x".repeat(15));
    expect(upstreamReason(Buffer.from("a ".repeat(100))).length).toBeLessThanOrEqual(80);
    expect(upstreamReason(Buffer.from("\u0000\u0001"))).toBe("");
    // An answer that broke off after these bytes: the run it split is dropped, however short.
    expect(upstreamReason(Buffer.from("DHT query timed out ybndrfg8"), true)).toBe("DHT query timed out");
  });
});
