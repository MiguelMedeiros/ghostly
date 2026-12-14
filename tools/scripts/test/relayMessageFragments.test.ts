import { connect, type Socket } from "node:net";
import { randomBytes } from "node:crypto";
import { expect, it } from "vitest";
import { startRelay as startPkarrRelay } from "../../../infra/services/pkarr-relay/relay.mjs";
import { startRelay as startHyperdhtRelay } from "../../../infra/services/hyperdht-relay/relay.mjs";

// covers: transport.pkarr-relay, transport.hyperdht-relay

/**
 * The app's clients send each WebSocket message whole, so a relay takes only a few fragments of one message and closes
 * (1008) a socket that keeps sending the pieces of a message it never finishes.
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

it("the Pkarr relay closes a socket that sends the pieces of a message it never finishes", async () => {
  const relay = await startPkarrRelay({});
  let socket: Socket | undefined;
  try {
    socket = await upgraded(relay.port, "/subscribe");
    socket.on("error", () => {});
    const code = closeCode(socket, 2_000);
    socket.write(unfinished(1_000, 0x01));
    // Before: ws took up to 16,384 fragments of one message and kept the socket open.
    expect(await code).toBe(1008);
  } finally {
    socket?.destroy();
    await relay.close();
  }
});

it("the HyperDHT relay closes a socket that sends the pieces of a message it never finishes", async () => {
  const relay = await startHyperdhtRelay({ testnet: 2 });
  let socket: Socket | undefined;
  try {
    socket = await upgraded(relay.port, "/");
    socket.on("error", () => {});
    const code = closeCode(socket, 2_000);
    socket.write(unfinished(1_000, 0x02));
    expect(await code).toBe(1008);
  } finally {
    socket?.destroy();
    await relay.close();
  }
}, 30_000);
