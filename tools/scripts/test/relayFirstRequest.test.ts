import { connect, type Socket } from "node:net";
import { describe, expect, it } from "vitest";
import WebSocket from "ws";
import { startRelay as startHyperdht, WAITING_PER_ADDRESS as hyperdhtWaiting } from "../../../infra/services/hyperdht-relay/relay.mjs";
import { startRelay as startPkarr, WAITING_PER_ADDRESS as pkarrWaiting } from "../../../infra/services/pkarr-relay/relay.mjs";
import { startRelay as startPush, WAITING_PER_ADDRESS as pushWaiting } from "../../../infra/services/push-relay/relay.mjs";

// covers: transport.pkarr-relay, transport.hyperdht-relay, push.wake.send

type Relay = { port: number; close: () => Promise<unknown> };

const relays: [string, number, boolean, (requestMs: number, proxies?: number) => Promise<Relay>][] = [
  ["push", pushWaiting, false, (requestMs, proxies = 0) => startPush({ proxies, limits: { requestMs } })],
  ["Pkarr", pkarrWaiting, true, (requestMs, proxies = 0) => startPkarr({ proxies, limits: { requestMs } })],
  ["HyperDHT", hyperdhtWaiting, true, (requestMs, proxies = 0) => startHyperdht({ testnet: 3, proxies, limits: { requestMs } })],
];

const closesWithin = (closed: Promise<number>, ms: number) => Promise.race([closed.then(() => true), new Promise<boolean>((resolve) => setTimeout(() => resolve(false), ms))]);

const open = async (port: number, first?: string) => {
  const socket = connect(port, "127.0.0.1");
  socket.on("error", () => {});
  let answer = "";
  // Read, or the relay's 408 left unread would keep this end from seeing the close.
  socket.on("data", (data) => { answer += String(data); });
  const closed = new Promise<number>((resolve) => socket.once("close", () => resolve(Date.now())));
  await new Promise((resolve) => socket.once("connect", resolve));
  if (first !== undefined) socket.write(first);
  return { socket, closed, answer: () => answer };
};

const healthy = async (port: number) => (await fetch(`http://127.0.0.1:${port}/healthz`)).status;

describe.each(relays)("the %s relay's connections before their first request", (_name, waiting, upgrades, start) => {
  it("are closed once requestMs has passed with no whole request, and a health check still answers", async () => {
    const requestMs = 500;
    const relay = await start(requestMs);
    const sockets: Socket[] = [];
    try {
      const started = Date.now();
      // Nothing, the first byte of a request line, and a request line with no header after it.
      const opened = await Promise.all([undefined, "G", "GET / HTTP/1.1\r\n"].flatMap((first) => Array.from({ length: 10 }, () => open(relay.port, first))));
      sockets.push(...opened.map(({ socket }) => socket));
      const closedAt = await Promise.all(opened.map(({ closed }) => Promise.race([closed, new Promise<number>((resolve) => setTimeout(() => resolve(Infinity), requestMs + 3_000))])));
      expect(Math.max(...closedAt) - started).toBeLessThan(requestMs + 1_500);
      // Answered as Node answers a request past its headersTimeout.
      expect(opened.at(-1)!.answer()).toMatch(/^HTTP\/1\.1 408/);
      expect(await healthy(relay.port)).toBe(200);
    } finally {
      for (const socket of sockets) socket.destroy();
      await relay.close();
    }
  }, 30_000);

  it("lets one address hold only so many that have not sent their request", async () => {
    const relay = await start(10_000);
    const sockets: Socket[] = [];
    try {
      const opened = await Promise.all(Array.from({ length: waiting }, () => open(relay.port)));
      sockets.push(...opened.map(({ socket }) => socket));
      // Room for the server to count all of them before the one past the limit arrives.
      await new Promise((resolve) => setTimeout(resolve, 100));
      const extra = await open(relay.port);
      sockets.push(extra.socket);
      expect(await closesWithin(extra.closed, 2_000)).toBe(true);
      // Once those are gone, the address is let in again.
      for (const socket of opened.map(({ socket }) => socket)) socket.destroy();
      await new Promise((resolve) => setTimeout(resolve, 100));
      expect(await healthy(relay.port)).toBe(200);
    } finally {
      for (const socket of sockets) socket.destroy();
      await relay.close();
    }
  }, 30_000);

  it("does not count them by address behind a proxy, where all come from the proxy", async () => {
    const relay = await start(10_000, 1);
    const sockets: Socket[] = [];
    try {
      const opened = await Promise.all(Array.from({ length: waiting + 1 }, () => open(relay.port)));
      sockets.push(...opened.map(({ socket }) => socket));
      expect(await closesWithin(Promise.race(opened.map(({ closed }) => closed)), 500)).toBe(false);
    } finally {
      for (const socket of sockets) socket.destroy();
      await relay.close();
    }
  }, 30_000);

  it.runIf(upgrades)("leaves a WebSocket open past requestMs once it has upgraded", async () => {
    const requestMs = 500;
    const relay = await start(requestMs);
    try {
      const ws = new WebSocket(`ws://127.0.0.1:${relay.port}/`);
      await new Promise((resolve, reject) => { ws.once("open", resolve); ws.once("error", reject); });
      await new Promise((resolve) => setTimeout(resolve, requestMs * 4));
      expect(ws.readyState).toBe(WebSocket.OPEN);
      ws.close();
    } finally {
      await relay.close();
    }
  }, 30_000);
});
