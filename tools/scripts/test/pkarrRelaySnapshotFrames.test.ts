// covers: transport.pkarr-relay
import { afterEach, describe, expect, it, vi } from "vitest";
import WebSocket from "ws";

import { createIdentity } from "../../../packages/core/src/identity";
import { createRelayPayload } from "../../../packages/core/src/pkarr";
import { startRelay } from "../../../infra/services/pkarr-relay/relay.mjs";

type Packet = { key: string; seq: bigint; payload: Buffer };
type Subscriber = { frames: string[]; close: () => void };

function makePacket(identity: ReturnType<typeof createIdentity>, value: string, seq: bigint): Packet {
  const payload = Buffer.from(createRelayPayload(identity, [{ label: "_ghostly", value }], seq));
  return { key: identity.pubKeyZ32, seq, payload };
}

/** The update frames as the relay wrote them before they were kept per record: the wire bytes these must keep. */
function goldenFrames({ key, seq, payload }: Packet) {
  const packetB64 = payload.toString("base64");
  const seqStr = seq.toString();
  return {
    ws: JSON.stringify({ op: "update", key, seq: seqStr, packet: packetB64 }),
    sse: `event: update\nid: ${seqStr}\ndata: ${JSON.stringify({ key, seq: seqStr, packet: packetB64 })}\n\n`,
  };
}

/** A WebSocket subscriber of `keys` that keeps every `update` message as the exact text the relay sent. */
async function wsSubscriber(port: number, keys: string[]) {
  const ws = new WebSocket(`ws://127.0.0.1:${port}/subscribe?keys=${keys.join(",")}`);
  const frames: string[] = [];
  ws.on("message", (data) => {
    const text = (data as Buffer).toString("utf8");
    if ((JSON.parse(text) as { op: string }).op === "update") frames.push(text);
  });
  await new Promise<void>((resolve, reject) => {
    ws.once("open", () => resolve());
    ws.once("error", reject);
  });
  return { frames, close: () => ws.close() };
}

/** An SSE subscriber of `keys` that keeps every `update` event as the exact text the relay sent. */
async function sseSubscriber(port: number, keys: string[]) {
  const controller = new AbortController();
  const res = await fetch(`http://127.0.0.1:${port}/subscribe?keys=${keys.join(",")}`, { signal: controller.signal });
  expect(res.status).toBe(200);
  const frames: string[] = [];
  const reader = res.body!.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  void (async () => {
    for (;;) {
      const { done, value } = await reader.read().catch(() => ({ done: true, value: undefined }));
      if (done) return;
      buffer += decoder.decode(value, { stream: true });
      let end: number;
      while ((end = buffer.indexOf("\n\n")) !== -1) {
        const event = `${buffer.slice(0, end)}\n\n`;
        buffer = buffer.slice(end + 2);
        if (event.startsWith("event: update\n")) frames.push(event);
      }
    }
  })();
  return { frames, close: () => controller.abort() };
}

async function waitFor(check: () => boolean, what: string, timeoutMs = 10_000) {
  const start = Date.now();
  while (!check()) {
    if (Date.now() - start > timeoutMs) throw new Error(`Timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 10));
  }
}

describe("Pkarr relay update frames (infra/services/pkarr-relay)", () => {
  const closers: Array<() => unknown> = [];
  afterEach(async () => {
    vi.restoreAllMocks();
    while (closers.length) await closers.pop()!();
  });

  it("builds a record's frame once per form for all its subscribers, snapshot and fan-out alike, with the same bytes", async () => {
    const relay = await startRelay({});
    closers.push(() => relay.close());
    const base = `http://127.0.0.1:${relay.port}`;
    const put = async (record: Packet) => {
      expect((await fetch(`${base}/${record.key}`, { method: "PUT", body: new Uint8Array(record.payload) })).status).toBe(204);
    };
    const t0 = BigInt(Date.now()) * 1000n;
    const identities = [createIdentity(), createIdentity(), createIdentity()];
    const records = identities.map((id, i) => makePacket(id, `${i}`.repeat(400), t0 + BigInt(i)));
    for (const record of records) await put(record);
    const keys = records.map((r) => r.key);
    const newer = makePacket(identities[0], "n".repeat(400), records[0].seq + 1000n);
    const goldens = new Map([...records, newer].map((r) => [r, goldenFrames(r)]));

    // Each frame a relay builds starts by base64-encoding the record's packet: count those encodings per record.
    const toString = vi.spyOn(Buffer.prototype, "toString");
    const encodings = (payload: Buffer) => toString.mock.calls.filter((call, i) =>
      call[0] === "base64" && payload.equals(toString.mock.contexts[i] as Buffer)).length;

    const ws: Subscriber[] = [];
    for (let i = 0; i < 5; i++) ws.push(await wsSubscriber(relay.port, keys));
    const sse: Subscriber[] = [];
    for (let i = 0; i < 3; i++) sse.push(await sseSubscriber(relay.port, keys));
    for (const sub of [...ws, ...sse]) closers.push(sub.close);
    await waitFor(() => [...ws, ...sse].every((s) => s.frames.length === records.length), "the snapshots");

    for (const record of records) {
      const golden = goldens.get(record)!;
      for (const sub of ws) expect(sub.frames).toContain(golden.ws);
      for (const sub of sse) expect(sub.frames).toContain(golden.sse);
      // One WebSocket frame and one SSE frame per record, not one per subscriber.
      expect(encodings(record.payload)).toBe(2);
    }

    // A newer record of the first key replaces its frames: every subscriber gets the new bytes, live and in later
    // snapshots, and the live fan-out's frame is the one later snapshots reuse.
    await put(newer);
    const golden = goldens.get(newer)!;
    await waitFor(() => [...ws, ...sse].every((s) => s.frames.length === records.length + 1), "the live update");
    for (const sub of ws) expect(sub.frames.at(-1)).toBe(golden.ws);
    for (const sub of sse) expect(sub.frames.at(-1)).toBe(golden.sse);

    const late: Subscriber[] = [];
    for (let i = 0; i < 4; i++) late.push(await wsSubscriber(relay.port, [newer.key]));
    for (const sub of late) closers.push(sub.close);
    await waitFor(() => late.every((s) => s.frames.length === 1), "the later snapshots");
    for (const sub of late) expect(sub.frames).toEqual([golden.ws]);
    expect(encodings(newer.payload)).toBe(2);
  });
});
