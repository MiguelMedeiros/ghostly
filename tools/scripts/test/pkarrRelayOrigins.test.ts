// covers: transport.pkarr-relay
import { afterEach, describe, expect, it } from "vitest";
import WebSocket from "ws";
import { createIdentity } from "../../../packages/core/src/identity";
import { createRelayPayload } from "../../../packages/core/src/pkarr";
import { startRelay } from "../../../infra/services/pkarr-relay/relay.mjs";

const closers: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (closers.length) await closers.pop()!();
});

/** How a WebSocket upgrade to `url` ends: `open`, or the HTTP status it was refused with. */
function upgrade(url: string, headers: Record<string, string>): Promise<string> {
  return new Promise((done) => {
    const ws = new WebSocket(url, { headers });
    ws.on("open", () => { ws.close(); done("open"); });
    ws.on("unexpected-response", (_request, response) => done(`HTTP ${response.statusCode}`));
    ws.on("error", (error) => done(`error ${error.message}`));
  });
}

describe("Pkarr relay origins (infra/services/pkarr-relay)", () => {
  // Only browsers send `Origin`: the Desktop and Android reach Pkarr relays through Rust, the CLI through Node's fetch.
  it("with GHOSTLY_RELAY_ORIGINS set, lets a client without an Origin read, publish and subscribe; refuses an origin not listed", async () => {
    const relay = await startRelay({ origins: ["https://app.example"] });
    closers.push(() => relay.close());
    const base = `http://127.0.0.1:${relay.port}`;
    const identity = createIdentity();
    const payload = Buffer.from(createRelayPayload(identity, [{ label: "_ghostly", value: "hello" }], BigInt(Date.now()) * 1000n));

    expect((await fetch(`${base}/${identity.pubKeyZ32}`, { method: "PUT", body: payload })).status).toBe(204);
    const read = await fetch(`${base}/${identity.pubKeyZ32}`);
    expect(read.status).toBe(200);
    expect(Buffer.from(await read.arrayBuffer()).equals(payload)).toBe(true);
    const batch = await fetch(`${base}/batch`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ keys: [identity.pubKeyZ32] }) });
    expect(batch.status).toBe(200);
    expect(await upgrade(`ws://127.0.0.1:${relay.port}/subscribe`, {})).toBe("open");

    // A page of another origin is still turned away, on HTTP and on the upgrade.
    const evil = { Origin: "https://evil.example" };
    const refused = await fetch(`${base}/${identity.pubKeyZ32}`, { headers: evil });
    expect(refused.status).toBe(403);
    expect(await refused.json()).toEqual({ error: "Origin not allowed" });
    expect((await fetch(`${base}/${identity.pubKeyZ32}`, { method: "PUT", headers: evil, body: payload })).status).toBe(403);
    expect(await upgrade(`ws://127.0.0.1:${relay.port}/subscribe`, evil)).toBe("HTTP 403");
    // The listed one gets in.
    expect((await fetch(`${base}/${identity.pubKeyZ32}`, { headers: { Origin: "https://app.example" } })).status).toBe(200);
    expect(await upgrade(`ws://127.0.0.1:${relay.port}/subscribe`, { Origin: "https://app.example" })).toBe("open");
  });
});
