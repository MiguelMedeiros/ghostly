// covers: services.http
import { afterEach, describe, expect, it, vi } from "vitest";
import { CHUNK_KIND, LIMITS, MAX_CHUNK_PAYLOAD_BYTES, decodeControl, type ControlFrame, type FrameChannel } from "../src/frames";
import { HttpClient, type ClientResponse } from "../src/http";

afterEach(() => vi.useRealTimers());

const MiB = 1024 * 1024;

/** A client over a link that records what it sends, and the total of response bytes no reader took yet. */
function client() {
  const sent: string[] = [];
  const channel: FrameChannel = {
    bufferedAmount: 0, drained: async () => {}, close() {}, onMessage: null, onClose: null,
    send(data) {
      if (typeof data === "string") sent.push(data);
    },
  };
  const c = new HttpClient(channel);
  const controls = () => sent.map((s) => decodeControl(s) as ControlFrame);
  const unread = () => (c as unknown as { unread: { held: number } }).unread.held;
  const chunk = (id: number, bytes: number, end = false) =>
    c.handleChunk({ kind: CHUNK_KIND.responseBody, id, end, payload: new Uint8Array(bytes) });
  /** Sends a request and answers its head, with a body to come. */
  const answer = async (path: string, signal?: AbortSignal) => {
    const pending = c.request("atlas", { method: "GET", path, signal });
    const id = (controls().filter((f) => f.t === "req").at(-1) as { id: number }).id;
    c.handleResponse({ t: "res", id, st: 206, h: [], b: true });
    return { id, response: await pending };
  };
  /** Hands over `bytes` of body in full chunks, none read yet. */
  const fill = (id: number, bytes: number, end = false) => {
    const count = Math.ceil(bytes / MAX_CHUNK_PAYLOAD_BYTES);
    for (let i = 0; i < count; i++) chunk(id, MAX_CHUNK_PAYLOAD_BYTES, end && i === count - 1);
    return count * MAX_CHUNK_PAYLOAD_BYTES;
  };
  return { c, controls, unread, chunk, answer, fill };
}

type Client = ReturnType<typeof client>;
type End = "abort" | "rst" | "idle";

/** Ends an answer that holds unread bytes the way a page or a host does. */
async function end(k: Client, how: End, id: number, ac: AbortController) {
  if (how === "abort") ac.abort();
  else if (how === "rst") k.c.handleReset({ t: "rst", id, d: "s", e: "gone" });
  else await vi.advanceTimersByTimeAsync(LIMITS.bodyIdleTimeoutMs + 10);
}

const readAll = async (response: ClientResponse) => {
  let got = 0;
  for await (const part of response.body) got += part.length;
  return got;
};

describe("the client's total of unread response bytes", () => {
  for (const how of ["abort", "rst", "idle"] as const) {
    it(`takes off what an answer ended by ${how} still held, so a large answer after 20 of them is read whole`, async () => {
      vi.useFakeTimers();
      const k = client();
      for (let i = 0; i < 20; i++) {
        // A seek in a video: 3.5 MiB of the range arrived, the page asks for another one and reads this one no more.
        const ac = new AbortController();
        const { id, response } = await k.answer(`/video?seek=${i}`, ac.signal);
        k.fill(id, 3.5 * MiB);
        expect(k.unread()).toBeGreaterThan(3 * MiB);
        await end(k, how, id, ac);
        expect(k.unread()).toBe(0);
        await expect(response.bytes()).rejects.toMatchObject({ code: how === "abort" ? "aborted" : how === "rst" ? "reset" : "timeout" });
      }

      // A reader one turn behind a fast link: 6 MiB handed over at once, read 100 ms later.
      const { id, response } = await k.answer("/video?seek=next");
      const reading = new Promise((resolve) => setTimeout(resolve, 100)).then(() => readAll(response));
      const sent = k.fill(id, 6 * MiB, true);
      await vi.advanceTimersByTimeAsync(5_000);
      expect(await reading).toBe(sent);
      expect(k.controls().filter((f) => f.t === "rst" && f.id === id)).toEqual([]);
      expect(k.unread()).toBe(0);
    });
  }

  it("takes off what each end path held exactly once, however many times it ends", async () => {
    vi.useFakeTimers();
    const k = client();
    const cases: [string, (id: number, ac: AbortController, response: ClientResponse) => void | Promise<void>][] = [
      ["abort twice", (_id, ac) => { ac.abort(); ac.abort(); }],
      ["rst twice", (id) => { k.c.handleReset({ t: "rst", id, d: "s", e: "x" }); k.c.handleReset({ t: "rst", id, d: "s", e: "x" }); }],
      ["idle, then abort and rst", async (id, ac) => { await vi.advanceTimersByTimeAsync(LIMITS.bodyIdleTimeoutMs + 10); ac.abort(); k.c.handleReset({ t: "rst", id, d: "s", e: "x" }); }],
      ["past its size bound", (id) => { k.chunk(id, LIMITS.maxResponseBodyBytes); }],
      // Arrived whole, it is still its reader's to take: a stray reset and abort after that change nothing.
      ["read whole after a stray rst and abort", async (id, ac, response) => {
        k.chunk(id, 0, true);
        k.c.handleReset({ t: "rst", id, d: "s", e: "x" });
        ac.abort();
        expect((await response.bytes()).length).toBeGreaterThan(2 * MiB - MAX_CHUNK_PAYLOAD_BYTES);
      }],
    ];
    // An answer that arrived whole and stays unread keeps its bytes counted all along: the total must come back to
    // exactly its share each time.
    const { id: keptId, response: kept } = await k.answer("/kept");
    const keptBytes = k.fill(keptId, MiB, true);
    for (const [name, endIt] of cases) {
      const ac = new AbortController();
      const { id, response } = await k.answer(`/${name}`, ac.signal);
      k.fill(id, 2 * MiB);
      await endIt(id, ac, response);
      expect(k.unread(), name).toBe(keptBytes);
      if (!name.startsWith("read whole")) await expect(response.bytes(), name).rejects.toBeInstanceOf(Error);
      expect(k.unread(), name).toBe(keptBytes);
    }
    // The link closing ends what is still open; the kept answer is still there to read, whole.
    const ac = new AbortController();
    const { id, response } = await k.answer("/open at close", ac.signal);
    k.fill(id, 2 * MiB);
    k.c.close();
    ac.abort();
    expect(k.unread()).toBe(keptBytes);
    await expect(response.bytes()).rejects.toMatchObject({ code: "closed" });
    expect((await kept.bytes()).length).toBe(keptBytes);
    expect(k.unread()).toBe(0);
  });

  it("takes off what an answer let go unread held once, though it is then reset or the link closes", async () => {
    vi.useFakeTimers();
    const k = client();
    const { id, response } = await k.answer("/");
    k.fill(id, LIMITS.maxUnreadResponseBytes + MiB);
    await vi.advanceTimersByTimeAsync(LIMITS.unreadStallMs);
    expect(k.controls().at(-1)).toMatchObject({ t: "rst", id });
    expect(k.unread()).toBe(0);
    k.c.handleReset({ t: "rst", id, d: "s", e: "x" });
    k.c.close();
    expect(k.unread()).toBe(0);
    await expect(response.bytes()).rejects.toMatchObject({ code: "unread" });
  });

  it("takes off what is queued when the reader leaves the body, ended or still arriving, and keeps none of what follows", async () => {
    const k = client();
    // Arrived whole, the reader takes one chunk and leaves (the opener on "cancel" once the answer had come in).
    const whole = await k.answer("/whole");
    k.fill(whole.id, 2 * MiB, true);
    for await (const _ of whole.response.body) break;
    expect(k.unread()).toBe(0);
    await expect(whole.response.bytes()).rejects.toMatchObject({ code: "aborted" });

    // Still arriving: what comes after the reader left is not kept either.
    const live = await k.answer("/live");
    k.fill(live.id, MiB);
    for await (const _ of live.response.body) break;
    expect(k.unread()).toBe(0);
    k.fill(live.id, 2 * MiB, true);
    expect(k.unread()).toBe(0);
    await expect(live.response.bytes()).rejects.toMatchObject({ code: "aborted" });
  });

  it("counts each queued chunk as at least what keeping it costs, so an answer in tiny chunks left unread is reset", async () => {
    vi.useFakeTimers();
    const k = client();
    const { id, response } = await k.answer("/");
    // Each queued chunk costs a few hundred bytes of heap however small its payload: one byte at a time, the answer
    // must reach the unread bound long before it holds 4 MiB of payload (millions of chunks).
    const count = LIMITS.maxUnreadResponseBytes / 256 + 1_000;
    for (let i = 0; i < count; i++) k.chunk(id, 1);
    await vi.advanceTimersByTimeAsync(LIMITS.unreadStallMs);
    expect(k.controls().at(-1)).toMatchObject({ t: "rst", id });
    expect(k.unread()).toBe(0);
    await expect(response.bytes()).rejects.toMatchObject({ code: "unread" });
  });

  it("gives an answer in many tiny chunks to a reader that keeps up, whole and in order, and counts it back to 0", async () => {
    const k = client();
    const { id, response } = await k.answer("/");
    const count = 50_000;
    for (let i = 0; i < count; i++) k.c.handleChunk({ kind: CHUNK_KIND.responseBody, id, end: false, payload: Uint8Array.of(i & 0xff) });
    k.chunk(id, 0, true);
    const body = await response.bytes();
    expect(body.length).toBe(count);
    expect(body.every((b, i) => b === (i & 0xff))).toBe(true);
    expect(k.unread()).toBe(0);
  });

  it("counts an answer's bytes until its reader takes them, and gives a body read to its end whole", async () => {
    const k = client();
    const { id, response } = await k.answer("/");
    const sent = k.fill(id, 3 * MiB, true);
    // Arrived whole and not read yet: still the reader's to take, so still counted.
    expect(k.unread()).toBe(sent);
    expect((await response.bytes()).length).toBe(sent);
    expect(k.unread()).toBe(0);
    // Read again after its end: nothing more, no error.
    expect((await response.bytes()).length).toBe(0);

    const second = await k.answer("/2");
    const reading = readAll(second.response);
    const more = k.fill(second.id, 2 * MiB);
    k.chunk(second.id, 0, true);
    expect(await reading).toBe(more);
    expect(k.unread()).toBe(0);
  });
});
