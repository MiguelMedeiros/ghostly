import { request as httpRequest, type IncomingMessage } from "node:http";
import { setFlagsFromString } from "node:v8";
import { runInNewContext } from "node:vm";
import { afterEach, describe, expect, it } from "vitest";
import { LIMITS, type ClientRequest, type ClientResponse } from "@ghostly/core";
import { openServiceServer, type OpenedService, type ServiceSend } from "../src/services";
// covers: headless.services

const servers: OpenedService[] = [];
const ends: (() => void)[] = [];
afterEach(async () => {
  for (const end of ends.splice(0)) end();
  for (const s of servers.splice(0)) await new Promise<void>((r) => { s.server.close(() => r()); s.server.closeAllConnections(); });
});

async function opened(send: ServiceSend): Promise<{ service: OpenedService; cookie: string }> {
  const service = await openServiceServer(send);
  servers.push(service);
  const url = new URL(service.url);
  const first = await call(service, url.pathname, {});
  first.resume();
  return { service, cookie: String(first.headers["set-cookie"]).split(";")[0] };
}

/** A request to the opened service; `parts` are written one by one with a pause between, so they arrive apart. */
function call(opened: OpenedService, path: string, { cookie, method = "GET", parts = [] }: { cookie?: string; method?: string; parts?: Uint8Array[] }): Promise<IncomingMessage> {
  const port = Number(opened.host.split(":")[1]);
  return new Promise((resolve, reject) => {
    const req = httpRequest({ host: "127.0.0.1", port, path, method, headers: { host: opened.host, ...(cookie ? { cookie } : {}) } }, resolve);
    req.on("error", reject);
    void (async () => {
      while (parts.length) {
        req.write(parts.shift()!);
        await new Promise((r) => setTimeout(r, 10));
      }
      req.end();
    })();
  });
}

/** An answer whose body stays open until the test ends it, as an event stream or a long download does. */
function openAnswer(): ClientResponse {
  let end = () => {};
  const ended = new Promise<void>((resolve) => { end = resolve; });
  ends.push(end);
  const body = (async function* () {
    yield new TextEncoder().encode("x");
    await ended;
  })();
  return { status: 200, headers: [["content-type", "text/event-stream"]], body, bytes: async () => { throw new Error("gathered, not streamed"); } };
}

function bytes(length: number, seed: number): Uint8Array {
  const out = new Uint8Array(length);
  for (let i = 0; i < length; i++) out[i] = (i * 31 + seed) & 0xff;
  return out;
}

/** An opened service hands the contact the upload's bytes exactly as they came, whole, in one copy of their own. */
describe("an opened service's request body", () => {
  it("is the upload's bytes, whatever pieces it came in; no body is none", async () => {
    const seen: (ClientRequest["body"])[] = [];
    const { service, cookie } = await opened((request) => {
      seen.push(request.body);
      return Promise.resolve(openAnswer());
    });
    const small = bytes(100, 1), pieces = [bytes(3, 2), bytes(5000, 3), bytes(1, 4), bytes(70_000, 5)], large = bytes(3 * 1024 * 1024 + 7, 6);
    const half = LIMITS.maxRequestBodyBytes / 2, full = [bytes(half, 9), bytes(half, 10)];
    const cases: [string, Uint8Array[], Uint8Array | null][] = [
      ["GET", [], null],
      ["POST", [], null],
      ["POST", [small], small],
      ["POST", pieces.map((p) => p.slice()), Buffer.concat(pieces)],
      ["PUT", [large], large],
      // Exactly at the limit, in two pieces: still sent on, whole.
      ["POST", full.map((p) => p.slice()), Buffer.concat(full)],
    ];
    for (const [method, parts, expected] of cases) {
      (await call(service, "/upload", { cookie, method, parts })).resume();
      const body = seen.at(-1);
      if (expected === null) {
        expect(body, method).toBeNull();
        continue;
      }
      expect(body).toBeInstanceOf(Uint8Array);
      expect(Buffer.from(body!.buffer, body!.byteOffset, body!.byteLength).equals(expected)).toBe(true);
      // Its own memory, never a slice of a pool shared with other bytes: whatever reads its `.buffer` reads only it.
      expect([body!.byteOffset, body!.buffer.byteLength]).toEqual([0, expected.length]);
    }
    expect(seen).toHaveLength(cases.length);
  });

  it("one byte over the limit, in pieces, is refused here with 413 and never sent on", async () => {
    let asked = 0;
    const { service, cookie } = await opened(() => { asked++; return Promise.resolve(openAnswer()); });
    const half = LIMITS.maxRequestBodyBytes / 2;
    const answer = await call(service, "/upload", { cookie, method: "POST", parts: [bytes(half, 11), bytes(half, 12), bytes(1, 13)] });
    answer.resume();
    expect(answer.statusCode).toBe(413);
    expect(asked).toBe(0);
  });

  it("is kept neither whole nor in its pieces by the opened service while the answer is still coming", async () => {
    setFlagsFromString("--expose-gc");
    const gc = runInNewContext("gc") as () => void;
    const pieces: WeakRef<Buffer>[] = [];
    let sent: WeakRef<Uint8Array> | undefined;
    const { service, cookie } = await opened((request) => {
      sent = new WeakRef(request.body!);
      return Promise.resolve(openAnswer());
    });
    // The pieces as the opened service gets them from Node, before it gathers them.
    service.server.prependListener("request", (request: IncomingMessage) => request.prependListener("data", (piece: Buffer) => { pieces.push(new WeakRef(piece)); }));
    const answer = await call(service, "/upload", { cookie, method: "POST", parts: [bytes(1024 * 1024, 7), bytes(1024 * 1024, 8)] });
    expect(answer.statusCode).toBe(200);
    const kept = () => pieces.filter((piece) => piece.deref()).length + (sent?.deref() ? 1 : 0);
    for (let tries = 0; tries < 10 && kept(); tries++) {
      await new Promise((r) => setTimeout(r, 20));
      gc();
    }
    expect(sent).toBeDefined();
    expect(pieces.length).toBeGreaterThan(1);
    expect({ pieces: pieces.filter((piece) => piece.deref()).length, body: sent!.deref() !== undefined }).toEqual({ pieces: 0, body: false });
    answer.resume();
  });
});
