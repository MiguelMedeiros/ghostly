import { connect, type Socket } from "node:net";
import { randomBytes } from "node:crypto";
import { expect, it } from "vitest";
import { startRelay as startPkarrRelay } from "../../../infra/services/pkarr-relay/relay.mjs";
import { startRelay as startHyperdhtRelay } from "../../../infra/services/hyperdht-relay/relay.mjs";

// covers: transport.pkarr-relay, transport.hyperdht-relay

/**
 * The app's clients send each WebSocket message whole, so a relay takes only a few fragments of one message and closes
 * (1008) a socket that keeps sending the pieces of a message it never finishes. A message past the largest one is
 * closed too (1009). The operator's log says which limit cut the client and the setting that moves it, as for every
 * other limit: before, the HyperDHT relay wrote `dropped socket error`, as for a broken connection, and the Pkarr
 * relay nothing.
 */

/** A raw WebSocket on the relay at `path`, upgraded. */
const upgraded = (port: number, path: string) => new Promise<Socket>((resolve, reject) => {
  const socket = connect(port, "127.0.0.1");
  socket.on("error", reject);
  socket.write(`GET ${path} HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: ${randomBytes(16).toString("base64")}\r\nSec-WebSocket-Version: 13\r\n\r\n`);
  let head = "";
  const onData = (chunk: Buffer) => {
    head += chunk.toString("latin1");
    if (!head.includes("\r\n\r\n")) return;
    socket.off("data", onData);
    if (head.startsWith("HTTP/1.1 101")) resolve(socket); else reject(new Error(head.split("\r\n")[0]));
  };
  socket.on("data", onData);
});

/** The first `count` masked one-byte fragments of a message that never gets its final one. */
const unfinished = (count: number, opcode: number) => {
  const frames: Buffer[] = [];
  for (let i = 0; i < count; i++) frames.push(Buffer.from([i === 0 ? opcode : 0x00, 0x81, 0, 0, 0, 0, 0x20]));
  return Buffer.concat(frames);
};

/** One whole masked message of `bytes` spaces (a 16-bit length). */
const whole = (bytes: number, opcode: number) => Buffer.concat([Buffer.from([0x80 | opcode, 0xfe, bytes >> 8, bytes & 0xff, 0, 0, 0, 0]), Buffer.alloc(bytes, 0x20)]);

/** The close code the relay sent on `socket` within `ms`, or undefined. */
const closeCode = (socket: Socket, ms: number) => new Promise<number | undefined>(resolve => {
  let seen = Buffer.alloc(0);
  const timer = setTimeout(() => resolve(undefined), ms);
  socket.on("data", (chunk: Buffer) => {
    seen = Buffer.concat([seen, chunk]);
    const at = seen.indexOf(0x88);
    if (at === -1 || seen.length < at + 4) return;
    clearTimeout(timer);
    resolve(seen.readUInt16BE(at + 2));
  });
  socket.on("close", () => { clearTimeout(timer); resolve(undefined); });
});

/** The close code and the relay's log lines once `frames` went out on a fresh socket at `path`. */
async function cut(relay: { port: number; close(): Promise<void> }, lines: string[], path: string, frames: Buffer) {
  let socket: Socket | undefined;
  try {
    socket = await upgraded(relay.port, path);
    socket.on("error", () => {});
    const code = closeCode(socket, 2_000);
    socket.write(frames);
    return { code: await code, lines };
  } finally {
    socket?.destroy();
    await relay.close();
  }
}

const pkarr = async (frames: Buffer) => {
  const lines: string[] = [];
  const relay = await startPkarrRelay({ limits: { wsMaxPayloadBytes: 1024, wsMaxFragments: 4 }, log: (...words: unknown[]) => { lines.push(words.join(" ")); } });
  return cut(relay, lines, "/subscribe", frames);
};

const hyperdht = async (frames: Buffer) => {
  const lines: string[] = [];
  const relay = await startHyperdhtRelay({ testnet: 2, limits: { payloadBytes: 1024, messageFragments: 4 }, log: (...words: unknown[]) => { lines.push(words.join(" ")); } });
  const result = await cut(relay, lines, "/", frames);
  return { ...result, lines: result.lines.filter(line => line.startsWith("dropped")) };
};

it("the Pkarr relay closes a socket that sends the pieces of a message it never finishes, and says which limit", async () => {
  const { code, lines } = await pkarr(unfinished(1_000, 0x01));
  // Before: ws took up to 16,384 fragments of one message and kept the socket open.
  expect(code).toBe(1008);
  expect(lines).toContain("refused ws message fragments (4 fragments a message)");
});

it("the Pkarr relay closes a socket that sends a message past the largest one, and says which limit", async () => {
  const { code, lines } = await pkarr(whole(2_048, 0x01));
  expect(code).toBe(1009);
  expect(lines).toContain("refused ws message size (1024 bytes a message)");
});

it("the HyperDHT relay closes a socket that sends the pieces of a message it never finishes, and says which limit", async () => {
  const { code, lines } = await hyperdht(unfinished(1_000, 0x02));
  expect(code).toBe(1008);
  expect(lines).toEqual(["dropped message fragments: 4 fragments of one message (GHOSTLY_RELAY_MESSAGE_FRAGMENTS)"]);
}, 30_000);

it("the HyperDHT relay closes a socket that sends a message past the largest one, and says which limit", async () => {
  const { code, lines } = await hyperdht(whole(2_048, 0x02));
  expect(code).toBe(1009);
  expect(lines).toEqual(["dropped message size: 1024 bytes in one message (GHOSTLY_RELAY_PAYLOAD_BYTES)"]);
}, 30_000);
