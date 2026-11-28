import { afterEach, describe, expect, it, vi } from "vitest";
import { createIdentity } from "../src/identity";
import { createRelayPayload, RELAY_PAYLOAD_MAX_BYTES } from "../src/pkarr";
import { didDhtDocument, encodeDidDhtPacket, signDidDhtPacket } from "../src/didDht";
import { DEFAULT_RELAYS, RelayTransport, normalizeRelayUrl, readRelayBody, relayUrlProblem } from "../src/relay";
import { DiscoveryBudgetError, heldBackError, isDiscoveryBudgetError } from "../src/transport";
import { BREAKER_THRESHOLD } from "../src/relayBreaker";

// covers: core.relay-client

const id = createIdentity();
const packet = (micros: bigint) => new Response(createRelayPayload(id, [{ label: "_ts", value: String(micros) }], micros) as BodyInit);

afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });

describe("relay URLs", () => {
  it("keeps http(s) origins and paths without trailing slashes, and refuses anything else", () => {
    expect(normalizeRelayUrl(" https://relay.test/pkarr/// ")).toBe("https://relay.test/pkarr");
    expect(normalizeRelayUrl("http://relay.test")).toBe("http://relay.test");
    expect(normalizeRelayUrl("https://relay.test/?q=1#x")).toBe("https://relay.test");
    for (const bad of ["ftp://relay.test", "javascript:alert(1)", "relay.test", "", "file:///etc/passwd"]) expect(normalizeRelayUrl(bad)).toBeNull();
  });

  // `new URL` takes a comma (and `!$&'()*+;=`) in a host, which no DNS name has: two relays pasted on one line saved as
  // one relay that never resolves.
  it("refuses a host a DNS name cannot be, and keeps IP literals, localhost and underscores", () => {
    for (const bad of ["https://relay-a.example.org,https://relay-b.example.org", "https://relay,example.org", "https://relay;example.org", "https://relay*.example.org", "http://a!b.example"]) {
      expect(normalizeRelayUrl(bad)).toBeNull();
      expect(relayUrlProblem(bad)).toBe(`Not a relay address: ${bad}`);
    }
    expect(normalizeRelayUrl("http://127.0.0.1:8080/")).toBe("http://127.0.0.1:8080");
    expect(normalizeRelayUrl("http://[::1]:8080")).toBe("http://[::1]:8080");
    expect(normalizeRelayUrl("http://localhost:6881")).toBe("http://localhost:6881");
    expect(normalizeRelayUrl("https://my_relay.example.org")).toBe("https://my_relay.example.org");
    expect(normalizeRelayUrl("https://relé.example.org")).toBe("https://xn--rel-dma.example.org");
  });

  it("says why a relay list's line is not a relay, with the line as typed: https:// for a host alone or another scheme", () => {
    expect(relayUrlProblem(" https://relay.test/pkarr ")).toBeNull();
    for (const meant of ["wss://relay.example.org", "relay.example.org", "ftp://relay.example.org"]) expect(relayUrlProblem(meant)).toBe(`Use an https:// relay address: ${meant}`);
    for (const bad of ["not a url", "https://relay .example.org", "javascript:alert(1)"]) expect(relayUrlProblem(bad)).toBe(`Not a relay address: ${bad}`);
    for (const meant of [".relay.example.org", "a.b://", "wss://.relay.example"]) expect(relayUrlProblem(meant)).toBe(`Use an https:// relay address: ${meant}`);
    for (const bad of [".relay", "relay.", "a/b.c", "a:b.c"]) expect(relayUrlProblem(bad)).toBe(`Not a relay address: ${bad}`);
  });

  it("answers a long pasted line at once", () => {
    const line = "a.".repeat(60_000) + " x";
    const start = performance.now();
    expect(relayUrlProblem(line)).toBe(`Not a relay address: ${line}`);
    expect(performance.now() - start).toBeLessThan(100);
  });

  it("defaults to the public relays, drops invalid and duplicate ones, and describes itself", () => {
    expect(new RelayTransport().describe().relays).toEqual(DEFAULT_RELAYS);
    const relay = new RelayTransport({ relays: ["https://a.test/", "https://a.test", "nope", "ftp://b.test"], fetch: vi.fn() });
    expect(relay.describe()).toEqual({ protocol: expect.stringContaining("Pkarr"), relays: ["https://a.test"] });
  });

  it("refuses to publish or resolve with no relays configured", async () => {
    const relay = new RelayTransport({ relays: [], fetch: vi.fn() });
    await expect(relay.publish(id, [])).rejects.toThrow("No Pkarr relays configured");
    await expect(relay.resolve(id.pubKeyZ32)).rejects.toThrow("No Pkarr relays configured");
  });

  it("uses the global fetch when none is given, and asks for fresh data", async () => {
    const fetchMock = vi.fn(async () => new Response(null, { status: 404 }));
    vi.stubGlobal("fetch", fetchMock);
    const relay = new RelayTransport({ relays: ["https://a.test"] });
    expect(await relay.resolve(id.pubKeyZ32)).toBeNull();
    expect(fetchMock).toHaveBeenCalledWith(`https://a.test/${id.pubKeyZ32}`, expect.objectContaining({ method: "GET", cache: "no-store" }));
  });
});

describe("publishing", () => {
  it("puts a payload signed elsewhere byte for byte, its own sequence number as the next If-Match, and refuses a forged one", async () => {
    const seen: { url: string; body: Uint8Array; ifMatch?: string }[] = [];
    const relay = new RelayTransport({ relays: ["https://a.test", "https://b.test"], fetch: (async (url: RequestInfo | URL, init?: RequestInit) => {
      seen.push({ url: String(url), body: init!.body as Uint8Array, ifMatch: (init!.headers as Record<string, string> | undefined)?.["If-Match"] });
      return new Response(null, { status: 204 });
    }) as typeof fetch });
    const payload = signDidDhtPacket(id, encodeDidDhtPacket(didDhtDocument(id.publicKey)), 1_790_000_000);
    await relay.publishPayload(id.pubKeyZ32, payload, { background: true });
    await relay.publishPayload(id.pubKeyZ32, payload);
    expect(seen.map((s) => s.url)).toEqual([`https://a.test/${id.pubKeyZ32}`, `https://b.test/${id.pubKeyZ32}`, `https://a.test/${id.pubKeyZ32}`, `https://b.test/${id.pubKeyZ32}`]);
    for (const s of seen) expect(s.body).toEqual(payload);
    expect(seen.map((s) => s.ifMatch)).toEqual([undefined, undefined, "1790000000", "1790000000"]);
    await expect(relay.publishPayload(createIdentity().pubKeyZ32, payload)).rejects.toThrow("Invalid signature");
    await expect(new RelayTransport({ relays: [], fetch: vi.fn() }).publishPayload(id.pubKeyZ32, payload)).rejects.toThrow("No Pkarr relays configured");
  });

  it("uses strictly increasing sequence numbers even within one millisecond", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const stamps: bigint[] = [];
    const relay = new RelayTransport({ relays: ["https://a.test"], fetch: (async (_url: RequestInfo | URL, init?: RequestInit) => {
      const body = init!.body as Uint8Array;
      stamps.push(new DataView(body.buffer, body.byteOffset + 64, 8).getBigUint64(0));
      return new Response(null, { status: 204 });
    }) as typeof fetch });
    for (let i = 0; i < 3; i++) await relay.publish(id, []);
    expect(stamps[1]).toBe(stamps[0] + 1n);
    expect(stamps[2]).toBe(stamps[0] + 2n);
  });

  it("succeeds when one relay accepts, and reports every relay's failure when none does", async () => {
    const ok = new RelayTransport({ relays: ["https://a.test", "https://b.test"], fetch: (async (url: RequestInfo | URL) =>
      new Response(null, { status: String(url).includes("a.test") ? 500 : 204 })) as typeof fetch });
    await expect(ok.publish(id, [])).resolves.toBeUndefined();
    const down = new RelayTransport({ relays: ["https://a.test", "https://b.test"], fetch: (async () => new Response(null, { status: 503 })) as typeof fetch });
    await expect(down.publish(id, [])).rejects.toThrow(/Publish failed on every relay: .*a\.test responded 503.*b\.test responded 503/);
  });

  it("refuses records too large for a packet before any request", async () => {
    const fetchMock = vi.fn();
    const relay = new RelayTransport({ relays: ["https://a.test"], fetch: fetchMock });
    await expect(relay.publish(id, [{ label: "_big", value: "x".repeat(2000) }])).rejects.toThrow(/too large/);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("cools a relay down for 15 seconds after a 429 without a usable Retry-After, and for at most two minutes", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    for (const [retryAfter, seconds] of [[null, 15], ["soon", 15], ["0", 1], ["9999", 120]] as const) {
      let calls = 0;
      const relay = new RelayTransport({ relays: ["https://a.test"], fetch: (async () => {
        calls++;
        return new Response(null, { status: 429, headers: retryAfter === null ? {} : { "retry-after": retryAfter } });
      }) as typeof fetch });
      await expect(relay.publish(id, [])).rejects.toThrow();
      vi.setSystemTime(Date.now() + seconds * 1000 - 1);
      await expect(relay.publish(id, [])).rejects.toThrow("cooling down");
      expect(calls).toBe(1);
      vi.setSystemTime(Date.now() + 2);
      await expect(relay.publish(id, [])).rejects.toThrow("responded 429");
      expect(calls).toBe(2);
    }
  });

  it("says a relay that refused the connection did not answer, by its address, not that it cools down", async () => {
    const relay = new RelayTransport({ relays: ["https://a.test", "https://b.test"], fetch: (async () => { throw new TypeError("fetch failed"); }) as typeof fetch });
    const first = await relay.publish(id, []).then(() => "", (e: Error) => e.message);
    // It said "TypeError: fetch failed", once per relay: Node's words, no relay named.
    expect(first).toBe("Publish failed on every relay: Error: https://a.test did not answer; Error: https://b.test did not answer");
    const error = await relay.publish(id, []).then(() => "", (e: Error) => e.message);
    expect(error).toContain("https://a.test did not answer a moment ago");
    expect(error).toContain("https://b.test did not answer a moment ago");
    expect(error).not.toContain("cooling down");
  });
});

describe("resolving", () => {
  it("gives up on a relay that does not answer within the timeout and tries the next", async () => {
    const relay = new RelayTransport({ relays: ["https://slow.test", "https://b.test"], timeoutMs: 5, fetch: ((url: RequestInfo | URL, init?: RequestInit) => {
      if (String(url).includes("b.test")) return Promise.resolve(packet(4n));
      return new Promise((_, reject) => init!.signal!.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError"))));
    }) as typeof fetch });
    expect((await relay.resolve(id.pubKeyZ32))?.timestampMicros).toBe(4n);
  });

  /** A relay at a.test that answers 200 with `body`, and b.test with a good packet. */
  const behind = (body: ReadableStream<Uint8Array>, headers?: Record<string, string>, timeoutMs?: number) => new RelayTransport({
    relays: ["https://a.test", "https://b.test"], timeoutMs,
    fetch: (async (url: RequestInfo | URL) => String(url).includes("a.test") ? new Response(body, { headers }) : packet(7n)) as typeof fetch,
  });

  it("refuses an answer whose content-length is over a payload's size without reading it, and tries the next", async () => {
    let pulled = 0;
    const body = new ReadableStream<Uint8Array>({ pull(c) { pulled++; c.enqueue(new Uint8Array(4096)); } }, { highWaterMark: 0 });
    const relay = behind(body, { "content-length": String(RELAY_PAYLOAD_MAX_BYTES + 1) });
    expect((await relay.resolve(id.pubKeyZ32))?.timestampMicros).toBe(7n);
    expect(pulled).toBe(0);
  });

  it("stops reading an endless answer once it passes a payload's size, and tries the next", async () => {
    let sent = 0, cancelled = false;
    const body = new ReadableStream<Uint8Array>({
      pull(c) { sent += 256; c.enqueue(new Uint8Array(256)); },
      cancel() { cancelled = true; },
    }, { highWaterMark: 0 });
    expect((await behind(body).resolve(id.pubKeyZ32))?.timestampMicros).toBe(7n);
    expect(sent).toBeLessThanOrEqual(RELAY_PAYLOAD_MAX_BYTES + 256);
    expect(cancelled).toBe(true);
  });

  it("gives up on an answer that trickles past the timeout after its headers, and tries the next", async () => {
    let cancelled = false;
    // Headers and one byte right away, then nothing: the body is not tied to the request's signal.
    const body = new ReadableStream<Uint8Array>({ start(c) { c.enqueue(new Uint8Array(1)); }, pull: () => new Promise(() => {}), cancel() { cancelled = true; } });
    const started = Date.now();
    expect((await behind(body, undefined, 30).resolve(id.pubKeyZ32))?.timestampMicros).toBe(7n);
    expect(Date.now() - started).toBeLessThan(2_000);
    expect(cancelled).toBe(true);
  });

  it("reads a body of exactly a payload's size, and nothing larger", async () => {
    const signal = new AbortController().signal;
    const exact = new Uint8Array(RELAY_PAYLOAD_MAX_BYTES).fill(1);
    expect(await readRelayBody(new Response(exact as BodyInit), signal)).toEqual(exact);
    await expect(readRelayBody(new Response(new Uint8Array(RELAY_PAYLOAD_MAX_BYTES + 1) as BodyInit), signal)).rejects.toThrow(/larger than 1072 bytes/);
    // No content-length, chunks that only add up to too much.
    const chunks = new ReadableStream<Uint8Array>({ start(c) { for (let i = 0; i < 5; i++) c.enqueue(new Uint8Array(250)); c.close(); } });
    await expect(readRelayBody(new Response(chunks), signal)).rejects.toThrow(/larger than/);
  });

  it("treats a malformed or forged packet as a failed relay and tries the next", async () => {
    const relay = new RelayTransport({ relays: ["https://a.test", "https://b.test"], fetch: (async (url: RequestInfo | URL) =>
      String(url).includes("a.test") ? new Response(new Uint8Array(10) as BodyInit) : packet(6n)) as typeof fetch });
    expect((await relay.resolve(id.pubKeyZ32))?.timestampMicros).toBe(6n);
  });

  it("never replaces a newer packet with an older one", async () => {
    let next = 9n;
    const relay = new RelayTransport({ freshReadMs: 0, relays: ["https://a.test"], fetch: (async () => packet(next)) as typeof fetch });
    expect((await relay.resolve(id.pubKeyZ32))?.timestampMicros).toBe(9n);
    next = 3n;
    expect((await relay.resolve(id.pubKeyZ32))?.timestampMicros).toBe(9n);
    next = 12n;
    expect((await relay.resolve(id.pubKeyZ32))?.timestampMicros).toBe(12n);
  });

  it("answers from what it knows while every relay is cooling down, and fails if it knows nothing", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    let limited = false;
    const relay = new RelayTransport({ relays: ["https://a.test"], fetch: (async () =>
      limited ? new Response(null, { status: 429, headers: { "retry-after": "30" } }) : packet(8n)) as typeof fetch });
    expect((await relay.resolve(id.pubKeyZ32))?.timestampMicros).toBe(8n);
    limited = true;
    expect((await relay.resolve(id.pubKeyZ32))?.timestampMicros).toBe(8n);
    // Knowing nothing, it says the read waits for the relay's Retry-After: a wait, not an outage.
    await expect(relay.resolve(createIdentity().pubKeyZ32)).rejects.toBeInstanceOf(DiscoveryBudgetError);
  });

  it("recovers a relay once its budget window has passed", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    let requests = 0;
    const relay = new RelayTransport({ freshReadMs: 0, relays: ["https://a.test"], fetch: (async () => { requests++; return packet(1n); }) as typeof fetch });
    for (let i = 0; i < 31; i++) await relay.resolve(id.pubKeyZ32);
    expect(requests).toBe(30);
    vi.setSystemTime(Date.now() + 60_000);
    await relay.resolve(id.pubKeyZ32);
    expect(requests).toBe(31);
  });
});

describe("publishing past a slow relay", () => {
  /** A fetch whose answers are held on the hosts in `slow` until `release` hands each one its response. */
  function gated(answer: (host: string, init: RequestInit, attempt: number) => Response, slow: string[]) {
    const held: { host: string; resolve: (response: Response) => void; init: RequestInit }[] = [];
    const attempts = new Map<string, number>();
    const fetchFn = ((url: RequestInfo | URL, init?: RequestInit) => {
      const host = new URL(String(url)).host;
      const attempt = (attempts.get(host) ?? 0) + 1;
      attempts.set(host, attempt);
      if (!slow.includes(host)) return Promise.resolve(answer(host, init!, attempt));
      return new Promise<Response>((resolve, reject) => {
        held.push({ host, init: init!, resolve: (response) => resolve(response) });
        init!.signal!.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")));
      });
    }) as typeof fetch;
    const release = (answerFor: (init: RequestInit) => Response) => { for (const h of held.splice(0)) h.resolve(answerFor(h.init)); };
    return { fetchFn, attempts, release, held };
  }
  const settleSoon = () => new Promise((resolve) => setTimeout(resolve, 0));

  it("returns once one relay took the packet, while a slow one is still answering", async () => {
    const { fetchFn, held, release } = gated(() => new Response(null, { status: 204 }), ["slow.test"]);
    const relay = new RelayTransport({ relays: ["https://slow.test", "https://fast.test"], fetch: fetchFn });
    await relay.publish(id, []);
    // Out on fast.test; slow.test still holds its request.
    expect(held.map((h) => h.host)).toEqual(["slow.test"]);
    release(() => new Response(null, { status: 204 }));
  });

  it("keeps the slow relay's put going: its 412 is retried without If-Match after the publish returned", async () => {
    const { fetchFn, attempts, held, release } = gated(() => new Response(null, { status: 204 }), ["slow.test"]);
    const relay = new RelayTransport({ relays: ["https://slow.test", "https://fast.test"], fetch: fetchFn });
    await relay.publish(id, []);
    release(() => new Response(null, { status: 204 }));
    await settleSoon();
    // The next publish replaces the first one: slow.test never got it and says 412.
    await relay.publish(id, []);
    expect((held[0].init.headers as Record<string, string>)["If-Match"]).toBeDefined();
    release(() => new Response(null, { status: 412 }));
    await settleSoon();
    expect(attempts.get("slow.test")).toBe(3);
    expect(held[0].init.headers).toBeUndefined();
    release(() => new Response(null, { status: 204 }));
  });

  it("counts a slow relay's timeout after the publish returned: it is left alone for the next one", async () => {
    const { fetchFn, attempts } = gated(() => new Response(null, { status: 204 }), ["slow.test"]);
    const relay = new RelayTransport({ relays: ["https://slow.test", "https://fast.test"], timeoutMs: 5, fetch: fetchFn });
    await relay.publish(id, []);
    await new Promise((resolve) => setTimeout(resolve, 30));
    await relay.publish(id, []);
    // The first PUT to slow.test timed out after the publish returned; the second publish skipped it.
    expect(attempts.get("slow.test")).toBe(1);
    expect(attempts.get("fast.test")).toBe(2);
  });

  it("lets reads go on a relay that refused the write as soon as another took it, the slow one still answering", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const gets: string[] = [];
    const { fetchFn, release } = gated((host, init) => {
      if (init.method === "PUT") return new Response(null, { status: 204 });
      gets.push(host); return packet(3n);
    }, ["slow.test"]);
    const relay = new RelayTransport({ relays: ["https://a.test", "https://fast.test", "https://slow.test"], requestsPerMinute: 1, fetch: fetchFn });
    const start = Date.now();
    // A read fills a's minute; near its end a refuses a link's packet, fast.test takes it, slow.test holds it.
    await relay.resolve(id.pubKeyZ32);
    vi.setSystemTime(start + 58_000);
    await relay.publish(id, []);
    // a's minute frees up while slow.test still answers: the packet is out, so a has no write to let go first.
    vi.setSystemTime(start + 60_500);
    await relay.resolve(id.pubKeyZ32);
    expect(gets).toEqual(["a.test", "a.test"]);
    release(() => new Response(null, { status: 204 }));
  });

  it("fails when every relay fails, waiting for the slow one to say why", async () => {
    const { fetchFn, release } = gated(() => new Response(null, { status: 503 }), ["slow.test"]);
    const relay = new RelayTransport({ relays: ["https://slow.test", "https://fast.test"], fetch: fetchFn });
    let outcome: unknown = "pending";
    const publishing = relay.publish(id, []).then(() => "published", (error: unknown) => error);
    void publishing.then((value) => { outcome = value; });
    await settleSoon();
    // fast.test failed at once, but slow.test may still take it.
    expect(outcome).toBe("pending");
    release(() => new Response(null, { status: 500 }));
    const error = await publishing;
    expect(error).toBeInstanceOf(Error);
    expect(isDiscoveryBudgetError(error)).toBe(false);
    expect((error as Error).message).toMatch(/Publish failed on every relay: .*slow\.test responded 500.*fast\.test responded 503/);
  });

  it("is a wait for the soonest relay when every one held it back for its budget", async () => {
    const limited = (seconds: number) => new Response(null, { status: 429, headers: { "retry-after": String(seconds) } });
    const { fetchFn, release } = gated(() => limited(40), ["slow.test"]);
    const relay = new RelayTransport({ relays: ["https://slow.test", "https://fast.test"], fetch: fetchFn });
    const publishing = relay.publish(id, []).then(() => null, (error: unknown) => error);
    await settleSoon();
    release(() => limited(25));
    const error = await publishing;
    expect(error).toBeInstanceOf(DiscoveryBudgetError);
    expect((error as DiscoveryBudgetError).retryInMs).toBe(25_000);
    expect((error as Error).message).toContain("Publish held back on every relay");
  });

  it("is a failure, not a wait, when a slow relay fails where the other held it back", async () => {
    const { fetchFn, release } = gated(() => new Response(null, { status: 429, headers: { "retry-after": "20" } }), ["slow.test"]);
    const relay = new RelayTransport({ relays: ["https://slow.test", "https://fast.test"], fetch: fetchFn });
    const publishing = relay.publish(id, []).then(() => null, (error: unknown) => error);
    await settleSoon();
    release(() => new Response(null, { status: 502 }));
    const error = await publishing;
    expect(isDiscoveryBudgetError(error)).toBe(false);
    expect((error as Error).message).toContain("Publish failed on every relay");
  });

  it("is a wait when the relays it did not ask are left alone for failing and the others held it back (phone, 2026-10-07)", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const asked: string[] = [];
    const fetchFn = (async (input: RequestInfo | URL) => {
      const host = new URL(String(input)).host;
      asked.push(host);
      return new Response(null, { status: host === "down.test" ? 500 : 204 });
    }) as typeof fetch;
    const relay = new RelayTransport({ relays: ["https://down.test", "https://a.test", "https://b.test"], requestsPerMinute: 1, fetch: fetchFn });
    // down.test fails BREAKER_THRESHOLD times in a row, a minute apart (each minute frees the others' one request).
    for (let i = 0; i < BREAKER_THRESHOLD; i++) { await relay.publish(id, []); vi.setSystemTime(Date.now() + 61_000); }
    // Its breaker tripped at the last one; a and b spent this minute's request on the publish just before it.
    vi.setSystemTime(Date.now() - 61_000 + 1_000);
    asked.length = 0;
    const error = await relay.publish(id, []).then(() => null, (e: unknown) => e);
    // Nothing went out now: down.test is left alone, a and b wait for their budget. A wait, never "Publish failed".
    expect(asked).toEqual([]);
    expect(isDiscoveryBudgetError(error)).toBe(true);
    expect((error as DiscoveryBudgetError).retryInMs).toBeGreaterThan(50_000);
    expect((error as Error).message).not.toContain("Publish failed");
  });

  it("is still a failure when every relay is left alone for failing", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const relay = new RelayTransport({ relays: ["https://a.test", "https://b.test"], fetch: (async () => new Response(null, { status: 500 })) as typeof fetch });
    for (let i = 0; i < BREAKER_THRESHOLD; i++) await relay.publish(id, []).catch(() => {});
    vi.setSystemTime(Date.now() + 1_000);
    const error = await relay.publish(id, []).then(() => null, (e: unknown) => e);
    expect(isDiscoveryBudgetError(error)).toBe(false);
    expect((error as Error).message).toContain("Publish failed on every relay");
  });
});

describe("a publish Ghostly Desktop's Rust held back (heldBackError)", () => {
  it("reads the wait Rust says in words as a DiscoveryBudgetError; a failure stays one", () => {
    // As Tauri rejects an invoke: the command's error string.
    const mixed = heldBackError("Publish held back on every relay not left alone; retry in 15000 ms: a: left alone after failing; asked again in 40 s; b: rate limited");
    expect(isDiscoveryBudgetError(mixed)).toBe(true);
    expect((mixed as DiscoveryBudgetError).retryInMs).toBe(15_000);
    const all = heldBackError(new Error("Publish held back on every relay; retry in 900 ms: a: rate limited"));
    expect(isDiscoveryBudgetError(all)).toBe(true);
    expect((all as DiscoveryBudgetError).retryInMs).toBe(900);
    for (const failure of ["Publish error: a: left alone after failing; asked again in 40 s; b: status 503", "Publish error: nowhere to publish"]) {
      expect(heldBackError(failure)).toBe(failure);
      expect(isDiscoveryBudgetError(heldBackError(failure))).toBe(false);
    }
  });
});
