import type { Server } from "node:http";
import { connect, type Socket } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ghostly, home, hyperdhtTestnet, localRelay, ok, Running } from "./support/cli";
import { dominantHz, level, tone } from "./support/tone";
// covers: headless.calls, headless.groups

/**
 * A private group's call between three headless daemons (WISP 603), on loopback: real engines carry the presences and
 * the signals on the group's edges, each daemon comes in with `call join`, and programs on the calls' sockets hear
 * each other.
 */
const RATE = 48000;
let relays: { url: string; server: Server }[] = [];
let hyperdht: Awaited<ReturnType<typeof hyperdhtTestnet>> | undefined;
const running = new Map<string, Running>();
const homes = [home("call-a"), home("call-b"), home("call-c")];
const [a, b, c] = homes;
const pinned = (): NodeJS.ProcessEnv => ({
  GHOSTLY_PKARR_RELAYS: relays.map((relay) => relay.url).join(","),
  GHOSTLY_CALL_BIND: "127.0.0.1",
  ...(hyperdht ? { GHOSTLY_HYPERDHT_BOOTSTRAP: hyperdht.bootstrap } : {}),
});
const as = (dir: string, ...args: string[]) => ghostly(["--home", dir, ...args], { env: pinned() });

async function until<T>(what: string, read: () => Promise<T>, done: (value: T) => boolean, ms = 180_000): Promise<T> {
  const end = Date.now() + ms;
  let value = await read();
  while (!done(value)) {
    if (Date.now() > end) throw new Error(`${what}: not done in ${ms / 1000} s; last ${JSON.stringify(value).slice(0, 1500)}`);
    await new Promise((r) => setTimeout(r, 500));
    value = await read();
  }
  return value;
}
type Call = { call: string; group: string; members: { member: string; state: string }[]; audio: { socket: string } };
const groupCalls = async (dir: string) => ok(await as(dir, "call", "list")).groupCalls as Call[];
function program(call: Call): { socket: Socket; heard: Buffer[] } {
  const socket = connect(call.audio.socket);
  const heard: Buffer[] = [];
  socket.on("data", (chunk: Buffer) => { heard.push(chunk); });
  socket.on("error", () => {});
  return { socket, heard };
}
async function speak(socket: Socket, hz: number, ms: number): Promise<void> {
  for (let at = 0; at < ms; at += 20) { socket.write(tone(hz, RATE, 20, 0.2, (at * RATE) / 1000)); await new Promise((r) => setTimeout(r, 20)); }
}
const last = (heard: Buffer[], ms: number) => { const all = Buffer.concat(heard); return all.subarray(Math.max(0, all.length - (RATE * 2 * ms) / 1000)); };

beforeAll(async () => { relays = [await localRelay(), await localRelay()]; hyperdht = await hyperdhtTestnet(); }, 30_000);
afterAll(async () => {
  await Promise.all([...running.values()].map((daemon) => daemon.stop()));
  for (const relay of relays) relay.server.close();
  await hyperdht?.destroy();
}, 60_000);

describe("a private group's call between three headless daemons", { timeout: 480_000 }, () => {
  let group = "";

  it("each daemon comes into the call, every pair connects, and each program hears the others", async () => {
    for (const [i, dir] of homes.entries()) {
      ok(await as(dir, "settings", "set", "relays", JSON.stringify(relays.map((relay) => relay.url))));
      ok(await as(dir, "profile", "set", "--name", `Caller ${i}`));
    }
    await Promise.all(homes.map(async (dir) => {
      const daemon = new Running(["--home", dir, "daemon"], pinned());
      running.set(dir, daemon);
      await daemon.waitFor((l) => l.daemon === "ready");
    }));
    group = ok(await as(a, "group", "create", "Calls", "--mesh")).group as string;
    const link = ok(await as(a, "group", "link", group)).link as string;
    for (const dir of [b, c]) {
      ok(await as(dir, "group", "join", link));
      await until("admitted", async () => ok(await as(dir, "group", "show", group)).status, (s) => s === "active");
    }
    for (const dir of homes) await until(`${dir} reaches everyone`, async () => ok(await as(dir, "group", "show", group)).members as { online: boolean }[], (m) => m.length === 3 && m.every((x) => x.online));

    // Nothing rings: a comes in, and b's daemon says so.
    const watch = new Running(["--home", b, "listen", "--type", "group.call."], pinned());
    const atA = ok(await as(a, "call", "join", group)) as unknown as Call;
    expect(atA.call).toMatch(/^g[0-9a-f]{12}$/);
    const joined = await watch.waitFor((l) => l.type === "group.call.joined");
    expect(joined).toMatchObject({ group, name: "Caller 0", members: 1 });
    await watch.stop();

    const atB = ok(await as(b, "call", "join", "Calls")) as unknown as Call;
    const atC = ok(await as(c, "call", "join", group)) as unknown as Call;
    for (const dir of homes) await until(`${dir} is connected to both`, () => groupCalls(dir), (calls) => calls.length === 1 && calls[0].members.length === 2 && calls[0].members.every((m) => m.state === "connected"));

    const [pa, pb, pc] = [program(atA), program(atB), program(atC)];
    await Promise.all([speak(pa.socket, 300, 2000), speak(pb.socket, 700, 2000), speak(pc.socket, 1500, 2000)]);
    const atAHeard = last(pa.heard, 600);
    expect(level(atAHeard)).toBeGreaterThan(0.05);
    expect(Math.abs(dominantHz(atAHeard, RATE, 500, 1000) - 700)).toBeLessThanOrEqual(10);
    expect(Math.abs(dominantHz(atAHeard, RATE, 1200, 1800) - 1500)).toBeLessThanOrEqual(10);
    expect(Math.abs(dominantHz(last(pb.heard, 600), RATE, 100, 500) - 300)).toBeLessThanOrEqual(10);
    expect(Math.abs(dominantHz(last(pc.heard, 600), RATE, 100, 500) - 300)).toBeLessThanOrEqual(10);

    // `call pipe` takes a group's call: c's audio on stdout (it takes the socket from c's program), until c leaves.
    pc.socket.destroy();
    const piped = as(c, "call", "pipe", atC.call);
    await speak(pa.socket, 300, 1500);
    // c leaves by its group's name; the other two go on, connected to each other alone.
    expect(ok(await as(c, "call", "hangup", "Calls"))).toMatchObject({ call: atC.call, ended: true });
    const pipe = await piped;
    expect(pipe.code, pipe.stderr).toBe(0);
    expect(pipe.stdout.length).toBeGreaterThan(RATE);
    expect(pipe.stderr).toMatch(/the call ended/);
    for (const dir of [a, b]) await until(`${dir} sees c gone`, () => groupCalls(dir), (calls) => calls[0]?.members.length === 1);
    expect(await groupCalls(c)).toEqual([]);
    // With no name, the only call on is the group's.
    expect(ok(await as(a, "call", "hangup"))).toMatchObject({ call: atA.call, ended: true });
    expect(ok(await as(b, "call", "hangup", atB.call))).toMatchObject({ ended: true });
    for (const p of [pa, pb, pc]) p.socket.destroy();
  });
});
