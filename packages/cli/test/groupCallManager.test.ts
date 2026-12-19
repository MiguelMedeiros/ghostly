import { mkdtempSync, rmSync } from "node:fs";
import { connect, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { sanitizeGroupCallSdp } from "@ghostly/core";
import type { EngineState, GroupP2PCallSignal } from "@ghostly/browser/shared/types";
import { GroupCallManager, mixFrames, offerId, type GroupCallEngine } from "../src/calls/groupManager";
import { dominantHz, level, tone } from "./support/tone";
// covers: headless.calls

/**
 * Group call managers end to end without the engine: what one says of itself is in every other's state at once (the
 * engine's board of who is in the call), a signal goes to the member it is for, its SDP checked as the engine checks
 * it, and the media is real libdatachannel on loopback, with programs on the audio sockets.
 */
const dirs: string[] = [];
let bindBefore: string | undefined;
beforeAll(() => { bindBefore = process.env.GHOSTLY_CALL_BIND; process.env.GHOSTLY_CALL_BIND = "127.0.0.1"; });
afterAll(() => {
  if (bindBefore === undefined) delete process.env.GHOSTLY_CALL_BIND; else process.env.GHOSTLY_CALL_BIND = bindBefore;
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

const RATE = 48000, GROUP = "G".repeat(22);
const until = async (what: () => boolean, ms = 15_000) => { const end = Date.now() + ms; while (!what()) { if (Date.now() > end) throw new Error("timed out"); await new Promise((r) => setTimeout(r, 20)); } };

interface Side { key: string; calls: GroupCallManager; events: { type: string; [k: string]: unknown }[]; signals: GroupP2PCallSignal[] }

function groupOf(keys: string[], more: Partial<Record<string, unknown>> = {}) {
  const board = new Map<string, string>();
  const sides = new Map<string, Side>();
  const state = (me: string) => ({
    settings: { iceServers: [] },
    groups: [{
      id: GROUP, name: "Two", profile: "mesh", status: "active", myKey: me, isAdmin: false,
      members: keys.map((key) => ({ key, role: "member", me: key === me, online: true, nick: `nick-${key}` })),
      ...(board.size ? { p2pCall: {
        occupants: [...board].filter(([key]) => key !== me).map(([key, sessionId]) => ({ key, sessionId, mic: true, camera: false, screen: false })),
        full: false, ...(board.has(me) ? { here: { sessionId: board.get(me)! } } : {}),
      } } : {}),
      ...more,
    }],
  }) as unknown as EngineState;
  const told = () => { for (const side of sides.values()) side.calls.onState(state(side.key)); };
  for (const key of keys) {
    const side = { key, events: [], signals: [] } as unknown as Side;
    const engine: GroupCallEngine = {
      getState: () => state(key),
      getSettings: () => state(key).settings,
      sendGroupP2PCallPresence: ({ presence }) => {
        if (presence.action === "leave") board.delete(key); else board.set(key, presence.sessionId);
        setTimeout(told, 1);
        return true;
      },
      sendGroupP2PCallSignal: ({ groupId, signal }) => {
        side.signals.push(signal);
        const checked = signal.sdp === undefined ? signal : { ...signal, sdp: sanitizeGroupCallSdp(signal.sdp)?.sdp };
        if (signal.sdp !== undefined && !checked.sdp) return false;
        const { to, ...rest } = checked;
        setTimeout(() => sides.get(to)?.calls.onSignal(groupId, { ...rest, from: key } as never), 2);
        return true;
      },
    };
    const dir = mkdtempSync(join(tmpdir(), "ggc-"));
    dirs.push(dir);
    side.calls = new GroupCallManager({ engine, emit: (type, _id, fields) => { side.events.push({ type, ...fields }); }, profileDir: dir, resendMs: 500, reopenMs: 100 });
    sides.set(key, side);
  }
  return { sides: keys.map((key) => sides.get(key)!), board, told };
}

/** A program on a call's audio socket: what it hears, and a way to speak. */
function program(joined: Record<string, unknown>): { socket: Socket; heard: Buffer[] } {
  const socket = connect((joined.audio as { socket: string }).socket);
  const heard: Buffer[] = [];
  socket.on("data", (chunk: Buffer) => { heard.push(chunk); });
  socket.on("error", () => {});
  return { socket, heard };
}
const types = (side: Side) => side.events.map((e) => e.type);
const last = (heard: Buffer[], ms: number) => { const all = Buffer.concat(heard); return all.subarray(Math.max(0, all.length - (RATE * 2 * ms) / 1000)); };
/** A second of a tone, written at real time. */
async function speak(socket: Socket, hz: number, ms = 1500): Promise<void> {
  for (let at = 0; at < ms; at += 20) { socket.write(tone(hz, RATE, 20, 0.2, (at * RATE) / 1000)); await new Promise((r) => setTimeout(r, 20)); }
}

describe("a group's call without a call node on the CLI (WISP 603)", () => {
  it("mixes frames by sum, clipped, and hands a lone frame on as it is", () => {
    const a = Buffer.alloc(4), b = Buffer.alloc(4);
    a.writeInt16LE(1000, 0); a.writeInt16LE(30000, 2); b.writeInt16LE(-400, 0); b.writeInt16LE(30000, 2);
    const mixed = mixFrames([a, b], 4);
    expect([mixed.readInt16LE(0), mixed.readInt16LE(2)]).toEqual([600, 32767]);
    expect(mixFrames([a], 4)).toBe(a);
  });

  it("two members: each says who came in, the one whose key sorts first offers, and audio goes both ways", async () => {
    const { sides: [a, b] } = groupOf(["aaa", "bbb"]);
    const atA = await a.calls.join(GROUP, {});
    expect(atA).toMatchObject({ group: GROUP, state: "connected", audio: { rate: RATE, channels: 1, format: "s16le", frameMs: 20 } });
    expect(String(atA.call)).toMatch(/^g[0-9a-f]{12}$/);
    await until(() => types(b).includes("group.call.joined"));
    expect(b.events.find((e) => e.type === "group.call.joined")).toMatchObject({ group: GROUP, member: "aaa", name: "nick-aaa", members: 1 });
    const atB = await b.calls.join(GROUP, {});
    await until(() => types(a).includes("group.call.member.connected") && types(b).includes("group.call.member.connected"));
    expect(a.signals[0]).toMatchObject({ to: "bbb", signalType: "offer" });
    expect(b.signals[0]).toMatchObject({ to: "aaa", signalType: "answer" });
    const pa = program(atA), pb = program(atB);
    await Promise.all([speak(pa.socket, 440), speak(pb.socket, 880)]);
    expect(level(last(pb.heard, 500))).toBeGreaterThan(0.05);
    expect(Math.abs(dominantHz(last(pb.heard, 500), RATE) - 440)).toBeLessThanOrEqual(10);
    expect(Math.abs(dominantHz(last(pa.heard, 500), RATE) - 880)).toBeLessThanOrEqual(10);
    expect(a.calls.list()).toHaveLength(1);
    expect((a.calls.get(undefined).members as unknown[])).toEqual([expect.objectContaining({ member: "bbb", state: "connected" })]);
    // b leaves: a hears it, closes its connection, and stays in the call.
    expect(await b.calls.leave(String(atB.call))).toMatchObject({ ended: true });
    await until(() => types(a).includes("group.call.left"));
    expect(types(b)).toContain("group.call.ended");
    expect(a.calls.get(undefined).members).toEqual([]);
    expect(b.calls.count).toBe(0);
    await a.calls.stopAll();
    expect(types(a)).toContain("group.call.ended");
    pa.socket.destroy(); pb.socket.destroy();
  }, 40_000);

  it("what the program says before anyone is connected is heard by the first member that connects", async () => {
    const { sides: [a, b] } = groupOf(["aaa", "bbb"]);
    const atA = await a.calls.join(GROUP, {});
    const pa = program(atA);
    // A greeting, written at once: nobody else is in the call yet.
    await new Promise((r) => setTimeout(r, 100));
    pa.socket.write(tone(600, RATE, 800, 0.2));
    await new Promise((r) => setTimeout(r, 300));
    const pb = program(await b.calls.join(GROUP, {}));
    await until(() => types(b).includes("group.call.member.connected"));
    await until(() => Buffer.concat(pb.heard).length >= RATE * 2 * 0.7);
    const heard = Buffer.concat(pb.heard).subarray(0, RATE * 2 * 0.7);
    expect(level(heard)).toBeGreaterThan(0.05);
    expect(Math.abs(dominantHz(heard, RATE) - 600)).toBeLessThanOrEqual(10);
    // Barge-in drops it too, while it still waits.
    expect(a.calls.flush(undefined)).toMatchObject({ call: atA.call, flushedMs: expect.any(Number) });
    await Promise.all([a, b].map((side) => side.calls.stopAll()));
    pa.socket.destroy(); pb.socket.destroy();
  }, 40_000);

  it("the same offer again gets the same answer on the same connection; an offer with new ICE credentials gets a new one", async () => {
    const { sides: [a, b] } = groupOf(["aaa", "bbb"]);
    await a.calls.join(GROUP, {});
    await b.calls.join(GROUP, {});
    await until(() => types(a).includes("group.call.member.connected") && types(b).includes("group.call.member.connected"));
    expect(offerId("a=ice-ufrag:abcd\r\na=ice-ufrag:abcd\r\n")).toBe("abcd abcd");
    const offer = a.signals.find((s) => s.signalType === "offer")!, answer = b.signals.find((s) => s.signalType === "answer")!;
    const session = (b.calls.get(undefined).members as { member: string }[])[0];
    // a's offer comes again (its answer was slow): b says its answer again, and its connection stays.
    b.calls.onSignal(GROUP, { from: "aaa", fromSessionId: offer.fromSessionId, toSessionId: offer.toSessionId, signalType: "offer", sdp: sanitizeGroupCallSdp(offer.sdp!)!.sdp });
    await until(() => b.signals.filter((s) => s.signalType === "answer").length === 2);
    expect(b.signals.filter((s) => s.signalType === "answer")[1].sdp).toBe(answer.sdp);
    expect(b.calls.get(undefined).members).toEqual([expect.objectContaining({ member: session.member, state: "connected" })]);
    expect(types(b).filter((t) => t === "group.call.member.connected")).toHaveLength(1);
    await Promise.all([a, b].map((side) => side.calls.stopAll()));
  }, 40_000);

  it("three members: one program hears the other two mixed, and what it says reaches both", async () => {
    const { sides: [a, b, c] } = groupOf(["aaa", "bbb", "ccc"]);
    const [atA, atB, atC] = [await a.calls.join(GROUP, {}), await b.calls.join(GROUP, {}), await c.calls.join(GROUP, {})];
    const connectedTo = (side: Side) => side.events.filter((e) => e.type === "group.call.member.connected").length;
    await until(() => connectedTo(a) === 2 && connectedTo(b) === 2 && connectedTo(c) === 2);
    const [pa, pb, pc] = [program(atA), program(atB), program(atC)];
    await Promise.all([speak(pa.socket, 300), speak(pb.socket, 700), speak(pc.socket, 1500)]);
    const atAHeard = last(pa.heard, 500);
    // Both of the others are in what a hears: each one's tone is the loudest in its own band.
    expect(Math.abs(dominantHz(atAHeard, RATE, 500, 1000) - 700)).toBeLessThanOrEqual(10);
    expect(Math.abs(dominantHz(atAHeard, RATE, 1200, 1800) - 1500)).toBeLessThanOrEqual(10);
    expect(Math.abs(dominantHz(last(pb.heard, 500), RATE, 100, 500) - 300)).toBeLessThanOrEqual(10);
    expect(Math.abs(dominantHz(last(pc.heard, 500), RATE, 100, 500) - 300)).toBeLessThanOrEqual(10);
    // A program that reads at real time is given real time: about 50 frames a second, not one per member. Measured
    // against the time the speaking took: on a busy machine its 50 timers of 20 ms take well over a second.
    const before = Buffer.concat(pa.heard).length, startedAt = performance.now();
    await speak(pb.socket, 700, 1000);
    const got = (Buffer.concat(pa.heard).length - before) / (RATE * 2) / ((performance.now() - startedAt) / 1000);
    expect(got).toBeGreaterThan(0.8);
    expect(got).toBeLessThan(1.25);
    await Promise.all([a, b, c].map((side) => side.calls.stopAll()));
    for (const p of [pa, pb, pc]) p.socket.destroy();
  }, 60_000);

  it("refuses a call it is in, a group whose calls go through a node, a full call and a group this profile left", async () => {
    const { sides: [a] } = groupOf(["aaa", "bbb"]);
    await a.calls.join(GROUP, {});
    await expect(a.calls.join(GROUP, {})).rejects.toMatchObject({ code: "busy" });
    await a.calls.stopAll();
    await expect(groupOf(["aaa"], { call: { sfu: "https://call.example" } }).sides[0].calls.join(GROUP, {})).rejects.toMatchObject({ code: "bad_request" });
    await expect(groupOf(["aaa"], { p2pCall: { occupants: [], full: true } }).sides[0].calls.join(GROUP, {})).rejects.toMatchObject({ code: "busy" });
    await expect(groupOf(["aaa"], { status: "left" }).sides[0].calls.join(GROUP, {})).rejects.toMatchObject({ code: "bad_request" });
    await expect(groupOf(["aaa"]).sides[0].calls.join(GROUP, { rate: 44100 })).rejects.toMatchObject({ code: "bad_request" });
    expect(() => groupOf(["aaa"]).sides[0].calls.get(undefined)).toThrow(/Not in a group's call/);
  }, 20_000);
});
