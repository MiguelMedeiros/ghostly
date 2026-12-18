import { connect } from "node:net";
import { randomBytes } from "node:crypto";
import { expect, it, vi } from "vitest";
import DHT from "hyperdht";
import RelayedDHT from "@hyperswarm/dht-relay";
import WebSocketStream from "@hyperswarm/dht-relay/ws";
import { startRelay } from "../../../infra/services/hyperdht-relay/relay.mjs";

// covers: transport.hyperdht-relay

/**
 * On a full relay the share holds across an IPv6 /48 too, not only per /64: clients from many /64s of one /48 give way
 * to a newcomer from elsewhere, while another /64 of that /48 takes nothing more.
 */

type Server = { listen(keyPair: unknown): Promise<void> };
type Relay = Awaited<ReturnType<typeof startRelay>>;

/** A client from `address` (behind one proxy) that listens once on a key of its own. Resolves once its listen has. */
async function holder(relay: Relay, address: string) {
  const socket = new WebSocket(relay.url, { headers: { "x-forwarded-for": address } } as never);
  let closed = false;
  socket.addEventListener("close", () => { closed = true; });
  await new Promise((resolve, reject) => {
    socket.addEventListener("open", resolve, { once: true });
    socket.addEventListener("error", () => reject(new Error(`${address} was refused`)), { once: true });
  });
  const node = new RelayedDHT(new WebSocketStream(true, socket), { custodial: false }) as { createServer(): Server };
  const dropped = new Promise((_, reject) => socket.addEventListener("close", () => reject(new Error(`${address} was dropped`)), { once: true }));
  dropped.catch(() => {});
  await Promise.race([node.createServer().listen(DHT.keyPair()), dropped]);
  return { socket, open: () => !closed };
}

/** The code the relay answers an upgrade from `address` with (101: a WebSocket, closed again at once). */
const upgrade = (relay: Relay, address: string) => new Promise<number>((resolve, reject) => {
  const socket = connect(relay.port, "127.0.0.1");
  socket.on("error", reject);
  socket.write(`GET / HTTP/1.1\r\nHost: 127.0.0.1\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: ${randomBytes(16).toString("base64")}\r\nSec-WebSocket-Version: 13\r\nX-Forwarded-For: ${address}\r\n\r\n`);
  socket.once("data", chunk => { socket.destroy(); resolve(Number(/^HTTP\/1\.1 (\d+)/.exec(chunk.toString("latin1"))?.[1])); });
});

it("makes room on a relay filled from many /64s of one IPv6 /48, and gives that /48 no more", async () => {
  const clients = 24;
  const relay = await startRelay({ testnet: 3, proxies: 1, limits: { clients } });
  const held: Awaited<ReturnType<typeof holder>>[] = [];
  const gone = () => held.filter(client => !client.open());
  try {
    // One client from each of `clients` /64s of 2001:db8:77::/48: the whole relay.
    held.push(...await Promise.all(Array.from({ length: clients }, (_, i) => holder(relay, `2001:db8:77:${(i + 1).toString(16)}::1`))));
    expect(relay.stats()).toMatchObject({ clients, dropped: 0 });

    // A fresh IPv4 address gets in, in place of one of the /48's clients.
    const newcomers = [await holder(relay, "198.51.100.7")];
    await vi.waitFor(() => expect(gone()).toHaveLength(1));
    // So does a /64 of another /48.
    newcomers.push(await holder(relay, "2001:db8:99:1::1"));
    await vi.waitFor(() => expect(gone()).toHaveLength(2));
    expect(relay.stats().clients).toBe(clients);
    // Another /64 of the same /56 takes nothing back: the /48 still holds the most, and so does its /56.
    expect(await upgrade(relay, "2001:db8:77:ff::1")).toBe(503);
    expect(await upgrade(relay, "2001:db8:77:1:2::1")).toBe(503);
    await new Promise(resolve => setTimeout(resolve, 200));
    expect(gone()).toHaveLength(2);
    // A /64 in another /56 of that /48 gets in only in place of one of the /48's own clients.
    held.push(await holder(relay, "2001:db8:77:ff00::1"));
    await vi.waitFor(() => expect(gone()).toHaveLength(3));
    expect(newcomers.every(client => client.open())).toBe(true);
    expect(relay.stats().clients).toBe(clients);
    for (const client of newcomers) client.socket.close();
  } finally {
    for (const client of held) client.socket.close();
    await relay.close();
  }
}, 60_000);
