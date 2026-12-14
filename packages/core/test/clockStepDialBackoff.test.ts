import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { GhostLink } from "../src/ghostlink";
import { identityFromSeedB64 } from "../src/identity";
import { DHT_POLL_INTERVALS } from "../src/link";
import { emptyDhtDeliveryState, type DhtDeliveryState } from "../src/dhtDelivery";
import { setLinkTraceSink } from "../src/linkTrace";
import { DESKTOP_NETWORK, MemoryPkarr, closeWorld, fakePeerConnection, invitationWhere, yieldToLoop, type Side } from "./support/pairingWorld";
import { NativeWorld } from "./support/nativeWorld";

// covers: chat.paired.reconnect

/**
 * The device clock ran ahead and is set right (an NTP step, or automatic date and time turned on after the connection
 * panel's clock hint) while the app that dials waits out its backoff after a failed dial. The wait is a span of time,
 * not a date: the clock's step adds nothing to it.
 */

interface App { name: string; side: Side; link: GhostLink; dhtState: DhtDeliveryState; stopped?: Promise<void> }
const apps: App[] = [];
const peerKeyOf = (side: Side) => identityFromSeedB64(side.seedB64).pubKeyZ32;

function startApp(world: { pkarr: MemoryPkarr; native: NativeWorld }, name: string, side: Side, contact: { side: Side; name: string }, dhtState: DhtDeliveryState, wasLive = false): App {
  const app = { name, side, dhtState } as unknown as App;
  app.link = new GhostLink({
    params: side.params,
    rtcAvailable: false,
    pairing: { credentials: { seedB64: side.seedB64, peerKey: peerKeyOf(contact.side) }, pinPeer: async () => {}, trustOnFirstUse: true },
    dht: { state: dhtState, save: async state => { app.dhtState = state; } },
    native: { peerDescriptors: { "hyperdht/1": { publicKey: world.native.key("hyperdht/1", contact.name) } }, peerTransports: ["hyperdht/1"], peerFallback: true, automatic: true },
    ...(wasLive ? { resume: "hyperdht/1" as const } : {}),
    transport: world.pkarr.transport(),
    pollIntervals: DHT_POLL_INTERVALS,
    autoConnect: true,
    createPeerConnection: () => fakePeerConnection(name),
    localFetch: vi.fn(), getServices: () => [{ id: "chat", type: "chat" }], getHostedHttpService: () => undefined,
  });
  apps.push(app);
  app.link.start();
  app.link.setChatActive(false);
  app.link.registerEndpoint(world.native.endpoint("hyperdht/1", name));
  if (app.link.myPubKeyZ32 < side.params.peerPubKeyZ32) void app.link.connect().catch(() => {});
  return app;
}

async function run(ms: number): Promise<void> {
  for (let t = 0; t < ms; t += 100) { await vi.advanceTimersByTimeAsync(100); await yieldToLoop(); }
}
/** Fake time run until `check` holds, read on the timers' own count (the wall clock steps in these tests). */
async function until(check: () => boolean, limit: number): Promise<number> {
  let ran = 0;
  while (!check()) { if (ran > limit) return Infinity; await run(100); ran += 100; }
  return ran;
}

// The world's fake timers, and its monotonic clock, which a step of the wall clock (`vi.setSystemTime`) does not move.
beforeEach(() => vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date", "performance"] }));
afterEach(async () => {
  setLinkTraceSink(null);
  let stopped = false;
  const stopping = Promise.all(apps.splice(0).map(app => app.stopped ?? app.link.stop(false))).finally(() => { stopped = true; });
  for (let i = 0; !stopped && i < 300; i++) await run(100);
  await stopping;
  await closeWorld();
});

describe("a HyperDHT-only chat whose dialling app waits out a failed dial while the device clock is set back", () => {
  it.each([[0], [3_600_000]])("dials again when the wait is over (clock set back %s ms)", async (stepMs) => {
    const world = { pkarr: new MemoryPkarr(DESKTOP_NETWORK), native: new NativeWorld() };
    world.native.dialMs = 30;
    const made = invitationWhere("inviter");
    let dials = startApp(world, "dials", made.inviter, { side: made.joiner, name: "stays" }, emptyDhtDeliveryState());
    const stays = startApp(world, "stays", made.joiner, { side: made.inviter, name: "dials" }, emptyDhtDeliveryState());
    expect(dials.link.myPubKeyZ32 < stays.link.myPubKeyZ32, "the app that restarts dials").toBe(true);
    expect(await until(() => dials.link.isDataLinkOpen && stays.link.isDataLinkOpen, 120_000)).toBeLessThan(Infinity);
    await run(20_000);
    dials.link.depart(); await run(300);
    world.native.kill("dials");
    dials.stopped = dials.link.stop(false);
    await run(10_000);
    // Back, its first dials do not reach the contact: a real attempt failed, and the next waits its backoff.
    world.native.dialsLost.add("dials");
    const steps: string[] = [];
    setLinkTraceSink(line => { const { me, step } = JSON.parse(line) as { me: string; step: string }; if (dials.link.myPubKeyZ32.startsWith(me)) steps.push(step); });
    dials = startApp(world, "dials", made.inviter, { side: made.joiner, name: "stays" }, dials.dhtState, true);
    expect(await until(() => steps.includes("dial-backoff"), 60_000), "a dial failed and the next waits").toBeLessThan(Infinity);
    world.native.dialsLost.delete("dials");
    vi.setSystemTime(Date.now() - stepMs);
    // Before: 35.5 s with no step, 3635.5 s after a 1 h step back (the step, then the same wait). After: 35.5 s and
    // 52.4 s (the retry's look goes on time, 34.9 s in; its read of the contact goes 17 s later).
    const liveMs = await until(() => dials.link.isDataLinkOpen && stays.link.isDataLinkOpen, 300_000);
    console.log(`clock set back ${stepMs} ms: live again ${liveMs} ms after the backoff began`);
    expect(liveMs, "from the backoff's start to live on both sides").toBeLessThan(60_000);
  }, 600_000);
});
