import { createSocket } from "node:dgram";
import { describe, expect, it, vi } from "vitest";
import { CallAudio, type OpusCodec, type RtpTrack } from "../src/calls/audio";
import { callIceServers, CallMedia, callUsesTurn, gathering, HOST_GATHER_MS, loadCallStack, trackSend, type CallStack } from "../src/calls/media";
import { bytesToMs, frameBytes, PARTIAL_WAIT_MS, PlaybackQueue, type CallRate } from "../src/calls/pcm";
import { isRtcp, parseRtp, ReorderBuffer, RtpWriter, sequenceDelta, TICKS_PER_FRAME, type RtpPacket } from "../src/calls/rtp";
import { dominantHz, level, tone } from "./support/tone";
// covers: headless.calls

describe("the playback queue (program to call)", () => {
  it("gives 20 ms frames in order, then silence", () => {
    // A still clock: on a busy runner PARTIAL_WAIT_MS could pass before the last next(), which then plays the padded rest.
    const q = new PlaybackQueue(48000, () => 0);
    expect(frameBytes(48000)).toBe(1920);
    expect(frameBytes(16000)).toBe(640);
    const audio = tone(440, 48000, 50);
    q.push(audio.subarray(0, 1000));
    q.push(audio.subarray(1000));
    expect(q.queuedMs).toBe(50);
    const first = q.next(), second = q.next();
    expect(first.silent).toBe(false);
    expect(Buffer.concat([first.frame, second.frame])).toEqual(audio.subarray(0, 3840));
    // 10 ms left: a partial frame waits for the rest of it.
    expect(q.next().silent).toBe(true);
    expect(q.queuedMs).toBe(10);
  });

  it("plays a partial frame padded once nothing came for a while", () => {
    let now = 0;
    const q = new PlaybackQueue(16000, () => now);
    q.push(Buffer.alloc(100, 1));
    expect(q.next().silent).toBe(true);
    now += PARTIAL_WAIT_MS;
    const { frame, silent } = q.next();
    expect(silent).toBe(false);
    expect(frame.length).toBe(640);
    expect(frame.subarray(0, 100)).toEqual(Buffer.alloc(100, 1));
    expect(frame.subarray(100)).toEqual(Buffer.alloc(540));
  });

  it("keeps an odd byte for its other half", () => {
    let now = 0;
    const q = new PlaybackQueue(16000, () => now);
    q.push(Buffer.from([1, 2, 3]));
    now += PARTIAL_WAIT_MS;
    const first = q.next();
    expect(first.frame.subarray(0, 2)).toEqual(Buffer.from([1, 2]));
    q.push(Buffer.from([4]));
    now += PARTIAL_WAIT_MS * 2;
    expect(q.next().frame.subarray(0, 2)).toEqual(Buffer.from([3, 4]));
  });

  it("a program writing in tiny pieces costs each frame well under its 20 ms", () => {
    // 60 s at 48 kHz in 16-byte writes: 360,000 chunks queued. Each chunk used up must not copy the whole queue.
    const q = new PlaybackQueue(48000, () => 0);
    const piece = Buffer.alloc(16, 1);
    for (let i = 0; i < (48000 * 2 * 60) / 16; i++) q.push(piece);
    const frames = 50;
    const start = performance.now();
    for (let i = 0; i < frames; i++) q.next();
    expect((performance.now() - start) / frames).toBeLessThan(1);
    expect(q.queuedMs).toBe(60_000 - frames * 20);
  });

  it("gives back every byte, in order, from many small odd writes", () => {
    const q = new PlaybackQueue(16000, () => 0);
    const audio = tone(440, 16000, 2000);
    for (let at = 0; at < audio.length; at += 7) q.push(audio.subarray(at, at + 7));
    const out: Buffer[] = [];
    out.push(q.next().frame);
    expect(q.skip(40)).toBe(40);
    while (q.queuedMs >= 20) out.push(q.next().frame);
    const frame = frameBytes(16000);
    expect(Buffer.concat(out)).toEqual(Buffer.concat([audio.subarray(0, frame), audio.subarray(3 * frame)]));
  });

  it("holds none of the audio it already sent", () => {
    // 15 min at 48 kHz in 64 KiB writes, about a second ahead: what went out must not stay referenced.
    let t = 0;
    const q = new PlaybackQueue(48000, () => t);
    const inner = q as unknown as { chunks: Buffer[] };
    const piece = Buffer.alloc(65536, 1);
    let worst = 0;
    for (let tick = 0; tick < (15 * 60_000) / 20; tick++) {
      while (q.queuedMs < 1000) q.push(piece);
      q.next();
      t += 20;
      if (tick % 50 === 0) worst = Math.max(worst, inner.chunks.reduce((n, c) => n + c.length, 0));
    }
    expect(worst).toBeLessThanOrEqual(48 * 2 * 1000 + 2 * piece.length);
  });

  it("drops the used-up chunks of tiny writes as it goes, and reads on after a flush or a new writer", () => {
    const q = new PlaybackQueue(16000, () => 0);
    const inner = q as unknown as { chunks: Buffer[] };
    const perFrame = frameBytes(16000) / 4;
    let worst = 0;
    for (let tick = 0; tick < 3000; tick++) {
      for (let k = 0; k < perFrame; k++) q.push(Buffer.alloc(4, 1));
      q.next();
      worst = Math.max(worst, inner.chunks.length);
    }
    expect(worst).toBeLessThan(2048 + perFrame);
    for (const reset of [() => q.flush(), () => q.newWriter()]) {
      for (let k = 0; k < perFrame * 3; k++) q.push(Buffer.alloc(4, 1));
      q.next();
      reset();
      q.push(Buffer.alloc(frameBytes(16000), 2));
      expect(q.next().frame[0]).toBe(2);
    }
  });

  it("flush drops everything queued and says how much", () => {
    const q = new PlaybackQueue(48000);
    q.push(tone(440, 48000, 2000));
    q.next();
    expect(q.flush()).toBe(1980);
    expect(q.queuedMs).toBe(0);
    expect(q.next().silent).toBe(true);
  });

  // A program streams in chunks of any size (a TTS body piped through): a flush that dropped half a sample read every
  // sample after it a byte off, loud noise until the call ended.
  it("a flush with half a sample queued drops its other half too, and the samples after it read right", () => {
    const q = new PlaybackQueue(8000, () => 0);
    const stream = Buffer.alloc(2 * 400);
    for (let i = 0; i < 400; i++) stream.writeInt16LE(1000 + i, i * 2);
    q.push(stream.subarray(0, 3));
    q.flush();
    q.push(stream.subarray(3));
    expect(q.next().frame.readInt16LE(0)).toBe(1002);
  });

  it("a full queue that drops an odd number of bytes drops the next byte too, and the samples after it read right", () => {
    const q = new PlaybackQueue(8000, Date.now, 100);
    q.push(Buffer.alloc(1600));
    expect(q.push(Buffer.alloc(3))).toBe(3);
    q.flush();
    const rest = Buffer.alloc(2 * 160 + 1);
    for (let i = 0; i < 160; i++) rest.writeInt16LE(-500, 1 + i * 2);
    q.push(rest);
    expect(q.next().frame.readInt16LE(0)).toBe(-500);
  });

  it("drops what goes past its cap", () => {
    const q = new PlaybackQueue(8000, Date.now, 100);
    expect(q.push(Buffer.alloc(3000))).toBe(3000 - 1600);
    expect(q.queuedMs).toBe(100);
    expect(q.dropped).toBe(1400);
    expect(bytesToMs(8000, 1600)).toBe(100);
  });
});

function packet(sequence: number, payload = [sequence & 0xff], ssrc = 7): RtpPacket {
  return { payloadType: 111, marker: false, sequence, timestamp: sequence * TICKS_PER_FRAME, ssrc, payload: Buffer.from(payload) };
}
const played = (out: ReturnType<ReorderBuffer["push"]>) => out.map((o) => ("lost" in o ? "lost" : o.payload[0]));

describe("RTP", () => {
  it("writes packets and reads them back, stepping over CSRCs, an extension and padding", () => {
    const writer = new RtpWriter(0xdeadbeef, 111);
    const a = parseRtp(writer.packet(Buffer.from([1, 2, 3]), true))!;
    const b = parseRtp(writer.packet(Buffer.from([4])))!;
    expect(a).toMatchObject({ payloadType: 111, marker: true, ssrc: 0xdeadbeef, payload: Buffer.from([1, 2, 3]) });
    expect(sequenceDelta(b.sequence, a.sequence)).toBe(1);
    expect((b.timestamp - a.timestamp) >>> 0).toBe(960);
    // V=2, P=1, X=1, CC=1; one CSRC; a one-word extension; 3 bytes of padding.
    const raw = Buffer.from([0xb1, 111, 0, 5, 0, 0, 0, 9, 0, 0, 0, 7, 1, 1, 1, 1, 0xbe, 0xde, 0, 1, 9, 9, 9, 9, 42, 43, 0, 0, 3]);
    expect(parseRtp(raw)).toMatchObject({ sequence: 5, timestamp: 9, ssrc: 7, payload: Buffer.from([42, 43]) });
    // RTCP on the muxed port (a receiver report) is not RTP.
    const rr = Buffer.from([0x80, 201, 0, 1, 0, 0, 0, 1]);
    expect(isRtcp(rr)).toBe(true);
    expect(parseRtp(rr)).toBeNull();
    expect(parseRtp(Buffer.from([0x40, 111, 0, 0]))).toBeNull();
  });

  it("puts packets back in order, gives up on a lost one, drops late ones and duplicates", () => {
    const r = new ReorderBuffer(2);
    expect(played(r.push(packet(10)))).toEqual([10]);
    expect(played(r.push(packet(12)))).toEqual([]);
    expect(played(r.push(packet(11)))).toEqual([11, 12]);
    expect(played(r.push(packet(11)))).toEqual([]);
    // 13 never comes: once two wait behind it, it is lost.
    expect(played(r.push(packet(14)))).toEqual([]);
    expect(played(r.push(packet(15)))).toEqual([]);
    expect(played(r.push(packet(16)))).toEqual(["lost", 14, 15, 16]);
    expect(played(r.push(packet(13)))).toEqual([]);
  });

  it("wraps its sequence, caps the silence of a long gap, and restarts on a new stream", () => {
    const r = new ReorderBuffer(2);
    expect(played(r.push(packet(65535)))).toEqual([255]);
    expect(played(r.push(packet(0)))).toEqual([0]);
    r.push(packet(50)); r.push(packet(51));
    expect(played(r.push(packet(52)))).toEqual(["lost", "lost", "lost", 50, 51, 52]);
    expect(played(r.push(packet(9000, [1], 8)))).toEqual([1]);
  });
});

describe("a call's ICE servers", () => {
  it("the apps' STUN servers first, then the profile's TURN and STUN servers as libdatachannel takes them", () => {
    expect(callIceServers([], {})).toEqual(["stun:stun.l.google.com:19302", "stun:stun1.l.google.com:19302"]);
    // GHOSTLY_STUN=0 (a private network, the tests): the profile's own only.
    expect(callIceServers([{ urls: "stun:127.0.0.1:3478" }], { GHOSTLY_STUN: "0" })).toEqual(["stun:127.0.0.1:3478"]);
    expect(callIceServers([
      { urls: "turn:turn.example.org:3478 turn:turn.example.org:443?transport=tcp", username: "u", credential: "p" },
      { urls: "turns:relay.example.org", username: "u", credential: "p" },
      { urls: "stun:stun.example.org" },
      { urls: "https://not-ice" },
    ], {}).slice(2)).toEqual([
      { hostname: "turn.example.org", port: 3478, username: "u", password: "p", relayType: "TurnUdp" },
      { hostname: "turn.example.org", port: 443, username: "u", password: "p", relayType: "TurnTcp" },
      { hostname: "relay.example.org", port: 5349, username: "u", password: "p", relayType: "TurnTls" },
      "stun:stun.example.org:3478",
    ]);
  });
});

describe("a call's candidates", () => {
  it("go out with the host ones after a short wait when the STUN server never answers, not after the whole 5 s", async () => {
    const stack = await loadCallStack();
    if (typeof stack === "string") throw new Error(stack);
    // A STUN server that swallows every request, as on a network that blocks UDP to it (many offices and hotels).
    const silent = createSocket("udp4");
    let asked = 0;
    silent.on("message", () => { asked++; });
    await new Promise<void>((bound) => silent.bind(0, "127.0.0.1", bound));
    const before = { bind: process.env.GHOSTLY_CALL_BIND, stun: process.env.GHOSTLY_STUN };
    process.env.GHOSTLY_CALL_BIND = "127.0.0.1";
    process.env.GHOSTLY_STUN = "0";
    let media: CallMedia | undefined;
    try {
      const started = Date.now();
      media = await CallMedia.offer(stack, { rate: 48000, onFrame: () => {}, onState: () => {}, iceServers: [{ urls: `stun:127.0.0.1:${silent.address().port}` }] });
      const took = Date.now() - started;
      expect(asked, "the STUN server was asked").toBeGreaterThan(0);
      expect(media.local.c?.length, "the offer has its host candidate").toBeGreaterThan(0);
      expect(took, "it did wait for an answer").toBeGreaterThanOrEqual(HOST_GATHER_MS - 100);
      expect(took, "but not the whole cap").toBeLessThan(HOST_GATHER_MS + 1500);
    } finally {
      media?.close();
      silent.close();
      for (const [name, value] of [["GHOSTLY_CALL_BIND", before.bind], ["GHOSTLY_STUN", before.stun]] as const) {
        if (value === undefined) delete process.env[name]; else process.env[name] = value;
      }
    }
  }, 20_000);

  it("wait a moment after a server reflexive one, end at once when gathering completes, and up to 5 s for a first one", async () => {
    vi.useFakeTimers();
    try {
      /** A connection whose candidates and gathering state come when the test says, and when its wait ended. */
      const waiting = () => {
        let candidate: (line: string) => void = () => {}, state: (state: string) => void = () => {};
        const started = Date.now();
        let ended: number | null = null;
        void gathering({ onLocalCandidate: (cb) => { candidate = cb as typeof candidate; }, onGatheringStateChange: (cb) => { state = cb as typeof state; } }).then(() => { ended = Date.now() - started; });
        return { candidate: (line: string) => candidate(line), state: (s: string) => state(s), ended: () => ended };
      };
      const host = "a=candidate:1 1 UDP 2122317823 192.168.1.20 50000 typ host", srflx = "a=candidate:2 1 UDP 1686109951 203.0.113.7 50000 typ srflx raddr 192.168.1.20 rport 50000";

      // The STUN server answers: the reflexive candidate, and 150 ms for what comes with it (the signal keeps that one).
      const answered = waiting();
      answered.candidate(host);
      await vi.advanceTimersByTimeAsync(30);
      answered.candidate(srflx);
      await vi.advanceTimersByTimeAsync(5000);
      expect(answered.ended()).toBe(180);

      // It never answers: the host candidate goes after the bounded wait.
      const silent = waiting();
      silent.candidate(host);
      await vi.advanceTimersByTimeAsync(5000);
      expect(silent.ended()).toBe(HOST_GATHER_MS);

      // Gathering completes (no server to ask): at once.
      const complete = waiting();
      complete.candidate(host);
      await vi.advanceTimersByTimeAsync(5);
      complete.state("complete");
      await vi.advanceTimersByTimeAsync(5000);
      expect(complete.ended()).toBe(5);

      // Not one candidate yet when the bounded wait ends: the cap, as before.
      const late = waiting();
      await vi.advanceTimersByTimeAsync(HOST_GATHER_MS + 500);
      late.candidate(host);
      await vi.advanceTimersByTimeAsync(5000);
      expect(late.ended()).toBe(5000);
    } finally {
      vi.useRealTimers();
    }
  });

  it("with a TURN server, wait for the relay candidate, not the reflexive one: a far TURN server's comes after it", async () => {
    vi.useFakeTimers();
    try {
      const waiting = (turn: boolean) => {
        let candidate: (line: string) => void = () => {};
        const started = Date.now();
        let ended: number | null = null;
        void gathering({ onLocalCandidate: (cb) => { candidate = cb as typeof candidate; }, onGatheringStateChange: () => {} }, { turn }).then(() => { ended = Date.now() - started; });
        return { candidate: (line: string) => candidate(line), ended: () => ended };
      };
      const host = "a=candidate:1 1 UDP 2122317823 192.168.1.20 50000 typ host", srflx = "a=candidate:2 1 UDP 1686109951 203.0.113.7 50000 typ srflx raddr 192.168.1.20 rport 50000";
      const relay = "a=candidate:3 1 UDP 16777215 198.51.100.9 60000 typ relay raddr 203.0.113.7 rport 50000";

      // STUN at once, the TURN allocation (two round trips) 300 ms later: the relay goes in the description.
      const far = waiting(true);
      far.candidate(host);
      far.candidate(srflx);
      await vi.advanceTimersByTimeAsync(300);
      expect(far.ended()).toBeNull();
      far.candidate(relay);
      await vi.advanceTimersByTimeAsync(5000);
      expect(far.ended()).toBe(450);

      // A TURN server that never answers: what was gathered goes after the bounded wait.
      const silent = waiting(true);
      silent.candidate(host);
      silent.candidate(srflx);
      await vi.advanceTimersByTimeAsync(5000);
      expect(silent.ended()).toBe(HOST_GATHER_MS);
    } finally {
      vi.useRealTimers();
    }
  });

  it("know a call's ICE servers have a TURN server", () => {
    expect(callUsesTurn(callIceServers([], { GHOSTLY_STUN: "1" }))).toBe(false);
    expect(callUsesTurn(callIceServers([{ urls: "stun:stun.example.org" }], { GHOSTLY_STUN: "1" }))).toBe(false);
    expect(callUsesTurn(callIceServers([{ urls: "turn:turn.example.org", username: "u", credential: "p" }], { GHOSTLY_STUN: "0" }))).toBe(true);
  });
});

describe("a call's track", () => {
  it("drops the frame of a track that closes between isOpen and the send, and the next tick still sends", async () => {
    const stack = await loadCallStack();
    if (typeof stack === "string") throw new Error(stack);
    // libdatachannel's own words when the connection fails while a frame goes out.
    let closing = true;
    const sent: Buffer[] = [];
    const track = {
      isOpen: () => true,
      sendMessageBinary: (packet: Buffer) => {
        if (closing) throw new Error("libdatachannel error while sending track message: Track is not open");
        sent.push(packet);
        return true;
      },
    };
    const audio = new CallAudio({ rate: 48000, payloadType: 111, ssrc: 1, track: { send: trackSend(track), onPacket: () => {} }, encoder: stack.opus(48000), decoder: stack.opus(48000), onFrame: () => {} });
    expect(() => audio.tick()).not.toThrow();
    closing = false;
    audio.tick();
    expect(sent).toHaveLength(1);
    audio.stop();
  });

  it("sends nothing on a track that is not open", () => {
    const sendMessageBinary = vi.fn(() => true);
    trackSend({ isOpen: () => false, sendMessageBinary })(Buffer.alloc(12));
    expect(sendMessageBinary).not.toHaveBeenCalled();
  });
});

/** Two CallAudio ends joined by a fake track, with the real Opus codec. */
async function pair(rate: CallRate) {
  const stack = await loadCallStack();
  if (typeof stack === "string") throw new Error(stack);
  const heard = { a: [] as Buffer[], b: [] as Buffer[] };
  const lanes: Record<"a" | "b", ((p: Buffer) => void)[]> = { a: [], b: [] };
  const track = (me: "a" | "b", them: "a" | "b"): RtpTrack => ({ send: (p) => lanes[them].forEach((l) => l(p)), onPacket: (l) => lanes[me].push(l) });
  const make = (me: "a" | "b", them: "a" | "b", s: CallStack) => new CallAudio({ rate, payloadType: 111, ssrc: me === "a" ? 1 : 2, track: track(me, them), encoder: s.opus(rate), decoder: s.opus(rate), onFrame: (f) => heard[me].push(f) });
  return { a: make("a", "b", stack), b: make("b", "a", stack), heard };
}

/**
 * An event loop turned by hand, in libuv's order: the timers that are due when the turn starts, then what came in
 * meanwhile (the program's writes, read from its socket), then the immediates. A timer set during a turn waits for
 * the next one, as a 0 ms timer does in Node.
 */
function handLoop() {
  let time = 1_000_000;
  let timers: { at: number; run: () => void }[] = [];
  let immediates: (() => void)[] = [];
  vi.stubGlobal("setTimeout", (run: () => void, ms = 0) => { const timer = { at: time + Math.max(1, ms), run }; timers.push(timer); return timer; });
  vi.stubGlobal("clearTimeout", (timer: unknown) => { timers = timers.filter((t) => t !== timer); });
  vi.stubGlobal("setImmediate", (run: () => void) => { immediates.push(run); });
  vi.spyOn(Date, "now").mockImplementation(() => time);
  // The call's own clock (`monotonic`) too: the loop's time is what passed, whatever the time of day says.
  vi.spyOn(performance, "now").mockImplementation(() => time);
  return {
    turn(ms: number, read: () => void): void {
      time += ms;
      const due = timers.filter((t) => t.at <= time).sort((x, y) => x.at - y.at);
      timers = timers.filter((t) => t.at > time);
      for (const timer of due) timer.run();
      read();
      const check = immediates;
      immediates = [];
      for (const run of check) run();
    },
    restore(): void { vi.unstubAllGlobals(); vi.restoreAllMocks(); },
  };
}

// A daemon in three calls or more at once: each call's encoder and decoder keep to their own memory. opusscript's PCM
// views started at twice their block's address, over other codecs' blocks: once ended calls' blocks were taken again,
// audio turned to noise and the module threw ("memory access out of bounds").
describe("several calls' Opus codecs at once", () => {
  it("each call's audio is what one codec alone makes, while calls end and new ones start beside it", async () => {
    const stack = await loadCallStack();
    if (typeof stack === "string") throw new Error(stack);
    const rate = 48000, samples = rate / 50, length = 200;
    const frames = Array.from({ length }, (_, i) => tone(300 + 7 * (i % 100), rate, 20));
    // Now and then a packet is lost: the decoder conceals it (an empty packet), which writes far more than a frame.
    const lost = (i: number) => i % 25 === 24;
    const hear = (decoder: OpusCodec, packet: Buffer, i: number) => decoder.decode(lost(i) ? Buffer.alloc(0) : packet);
    const lone = (() => {
      const encoder = stack.opus(rate), decoder = stack.opus(rate);
      const out = frames.map((frame, i) => { const packet = encoder.encode(frame, samples); return { packet, pcm: hear(decoder, packet, i) }; });
      encoder.delete?.(); decoder.delete?.();
      return out;
    })();
    let seed = 7;
    const next = () => (seed = (seed * 1_103_515_245 + 12_345) % 2 ** 31);
    const wrong: string[] = [];
    const say = (where: string, error: unknown) => wrong.push(`${where}: ${error instanceof Error ? error.message : String(error)}`);
    const start = () => ({ encoder: stack.opus(rate), decoder: stack.opus(rate), at: 0 });
    const end = (call: ReturnType<typeof start>, where: string) => { try { call.encoder.delete?.(); call.decoder.delete?.(); } catch (error) { say(`${where} delete`, error); } };
    const calls = Array.from({ length: 6 }, start);
    for (let round = 0; round < 60 && wrong.length < 5; round++) {
      // 20 ms ticks, interleaved as the calls' are.
      for (let tick = 0; tick < 20; tick++) calls.forEach((call, n) => {
        if (call.at === length) { end(call, `round ${round} call ${n}`); calls[n] = call = start(); }
        const i = call.at++;
        try {
          const packet = call.encoder.encode(frames[i], samples);
          if (!packet.equals(lone[i].packet) || !hear(call.decoder, packet, i).equals(lone[i].pcm)) wrong.push(`round ${round} call ${n} frame ${i}: differs`);
        } catch (error) { say(`round ${round} call ${n} frame ${i}`, error); }
      });
      // One to three calls end, and as many start: they take the blocks just freed, in their own order.
      for (let k = 1 + (next() % 3); k > 0; k--) { const n = next() % calls.length; end(calls[n], `round ${round} call ${n}`); calls[n] = start(); }
    }
    calls.forEach((call, n) => end(call, `last call ${n}`));
    expect(wrong).toEqual([]);
  });
});

describe("a call's audio through Opus", () => {
  for (const rate of [48000, 16000] as const) {
    it(`carries a tone at ${rate} Hz in 20 ms frames, and silence when nothing is queued`, async () => {
      const { a, b, heard } = await pair(rate);
      a.queue.push(tone(440, rate, 1000));
      b.queue.push(tone(660, rate, 1000));
      for (let i = 0; i < 50; i++) { a.tick(); b.tick(); }
      expect(heard.b.length).toBe(50);
      expect(heard.b.every((f) => f.length === frameBytes(rate))).toBe(true);
      // Opus needs a few frames to settle; the rest is the tone.
      expect(dominantHz(Buffer.concat(heard.b.slice(10)), rate)).toBeCloseTo(440, -1);
      expect(dominantHz(Buffer.concat(heard.a.slice(10)), rate)).toBeCloseTo(660, -1);
      for (let i = 0; i < 25; i++) a.tick();
      expect(level(Buffer.concat(heard.b.slice(-10)))).toBeLessThan(0.01);
      a.stop(); b.stop();
    });
  }

  for (const rate of [48000, 16000] as const) {
    it(`does not encode silence again once its packet stopped changing, at ${rate} Hz: the contact still gets one every 20 ms`, async () => {
      const stack = await loadCallStack();
      if (typeof stack === "string") throw new Error(stack);
      const real = stack.opus(rate), decoder = stack.opus(rate);
      let encodes = 0;
      const packets: RtpPacket[] = [];
      const audio = new CallAudio({
        rate, payloadType: 111, ssrc: 1, track: { send: (p) => packets.push(parseRtp(p)!), onPacket: () => {} },
        encoder: { encode: (pcm, size) => { encodes++; return real.encode(pcm, size); }, decode: (packet) => real.decode(packet), delete: () => real.delete?.(), fec: (on) => real.fec?.(on) },
        decoder: stack.opus(rate), onFrame: () => {},
      });
      const ticks = (count: number) => { const from = encodes; for (let i = 0; i < count; i++) audio.tick(); return encodes - from; };
      audio.queue.push(tone(440, rate, 1000));
      expect(ticks(50)).toBe(50);
      // The program has nothing to say for three seconds: the encoder runs until its packet settled, within a second.
      expect(ticks(150)).toBeLessThanOrEqual(50);
      // Silence the program writes itself (a microphone that is muted) is the same silence.
      audio.queue.push(Buffer.alloc(frameBytes(rate) * 100));
      expect(ticks(100)).toBe(0);
      // Its audio again: every frame of it is encoded, and silence after it settles anew.
      audio.queue.push(tone(660, rate, 1000));
      expect(ticks(50)).toBe(50);
      const again = ticks(150);
      expect(again).toBeGreaterThan(0);
      expect(again).toBeLessThanOrEqual(50);

      // What the contact got: a packet per frame, numbered and timed in step, a talkspurt marked where the program's
      // audio starts after the queue's own silence, as before.
      expect(packets.length).toBe(500);
      for (let i = 1; i < packets.length; i++) {
        expect(sequenceDelta(packets[i].sequence, packets[i - 1].sequence)).toBe(1);
        expect((packets[i].timestamp - packets[i - 1].timestamp) >>> 0).toBe(TICKS_PER_FRAME);
      }
      expect(packets.flatMap((p, i) => (p.marker ? [i] : []))).toEqual([0, 200]);
      // And what it hears: the tone, silence all through the three seconds and the two that follow, the next tone, silence.
      const heard = packets.map((p) => Buffer.from(decoder.decode(p.payload)));
      expect(dominantHz(Buffer.concat(heard.slice(10, 50)), rate)).toBeCloseTo(440, -1);
      expect(level(Buffer.concat(heard.slice(60, 300)))).toBeLessThan(0.01);
      expect(dominantHz(Buffer.concat(heard.slice(310, 350)), rate)).toBeCloseTo(660, -1);
      expect(level(Buffer.concat(heard.slice(310, 350)))).toBeGreaterThan(0.1);
      expect(level(Buffer.concat(heard.slice(360)))).toBeLessThan(0.01);
      audio.stop();
      decoder.delete?.();
    });
  }

  for (const [rate, start] of [[48000, "talking"], [16000, "talking"], [48000, "silent"], [16000, "silent"]] as const) {
    it(`does not decode the contact's silence again once it decodes the same, at ${rate} Hz on a call that starts ${start}: the program gets the same frames`, async () => {
      const stack = await loadCallStack();
      if (typeof stack === "string") throw new Error(stack);
      // The contact's side: a tone (or nothing yet), three seconds of nothing, a tone, as a person who stops talking.
      const packets: Buffer[] = [];
      const contact = new CallAudio({ rate, payloadType: 111, ssrc: 2, track: { send: (p) => packets.push(p), onPacket: () => {} }, encoder: stack.opus(rate), decoder: stack.opus(rate), onFrame: () => {} });
      if (start === "talking") contact.queue.push(tone(440, rate, 1000));
      for (let i = 0; i < 200; i++) contact.tick();
      contact.queue.push(tone(660, rate, 1000));
      for (let i = 0; i < 50; i++) contact.tick();
      contact.stop();
      // Packet 120 is lost on the way, in the middle of the silence.
      const arriving = packets.filter((_, i) => i !== 120);
      const real = stack.opus(rate);
      let decodes = 0;
      const frames: Buffer[] = [];
      let listener: (p: Buffer) => void = () => {};
      const audio = new CallAudio({
        rate, payloadType: 111, ssrc: 1, encoder: stack.opus(rate), onFrame: (f) => frames.push(f), track: { send: () => {}, onPacket: (l) => { listener = l; } },
        decoder: { encode: () => Buffer.alloc(0), decode: (packet) => { if (packet.length) decodes++; return real.decode(packet); }, delete: () => real.delete?.() },
      });
      const during = (from: number, to: number) => { const before = decodes; for (const packet of arriving.slice(from, to)) listener(packet); return decodes - before; };
      expect(during(0, 50)).toBeGreaterThanOrEqual(start === "talking" ? 50 : 1);
      expect(during(50, 199)).toBeLessThanOrEqual(10);
      expect(during(199, arriving.length)).toBe(50);
      // What a decoder that reads every packet hands on, byte for byte.
      const reference = stack.opus(rate), expected: Buffer[] = [];
      for (let i = 0; i < packets.length; i++) expected.push(Buffer.from(i === 120 ? reference.decode(Buffer.alloc(0)).subarray(0, frameBytes(rate)) : reference.decode(parseRtp(packets[i])!.payload)));
      expect(frames.length).toBe(250);
      expect(frames.map((f, i) => f.equals(expected[i]) ? -1 : i).filter((i) => i !== -1)).toEqual([]);
      audio.stop();
      reference.delete?.();
    });
  }

  it("catches up after the daemon stalls, so a program writing at real time is not heard later and later", async () => {
    vi.useFakeTimers();
    // A stall is time that passed with nothing run: the call's own clock (`monotonic`) moves with the faked one.
    const clock = vi.spyOn(performance, "now").mockImplementation(() => Date.now());
    try {
      const { a, b } = await pair(48000);
      const frame = tone(440, 48000, 20);
      // A program writing 20 ms every 20 ms, as a microphone does.
      const writer = setInterval(() => a.queue.push(frame), 20);
      a.start();
      await vi.advanceTimersByTimeAsync(1000);
      expect(a.queue.queuedMs).toBeLessThanOrEqual(20);
      for (const stall of [150, 300, 800]) {
        // The event loop is busy (a journal fsync, a Pkarr publish): nothing runs for a while. The program kept
        // writing meanwhile; what it wrote is read once the loop is free.
        vi.setSystemTime(Date.now() + stall);
        for (let i = 0; i < stall / 20; i++) a.queue.push(frame);
        await vi.advanceTimersByTimeAsync(500);
        expect(a.queue.queuedMs, `after a ${stall} ms stall`).toBeLessThanOrEqual(40);
      }
      // A stall past MAX_CATCH_UP_MS is not replayed as a burst of that much audio.
      const sent = a.sent;
      vi.setSystemTime(Date.now() + 5000);
      await vi.advanceTimersByTimeAsync(20);
      expect(a.sent - sent).toBeLessThanOrEqual(2);
      clearInterval(writer);
      a.stop(); b.stop();
    } finally {
      clock.mockRestore();
      vi.useRealTimers();
    }
  });

  it("keeps up while the daemon's loop turns slower than a frame, as it does while a large file goes out", async () => {
    const { a, b } = await pair(48000);
    const loop = handLoop();
    try {
      const frame = tone(440, 48000, 20);
      // A program writing 20 ms every 20 ms: a turn of the loop reads what it wrote since the last one.
      const turns = (count: number, ms: number) => { for (let i = 0; i < count; i++) loop.turn(ms, () => { for (let w = 0; w < ms / 20; w++) a.queue.push(frame); }); };
      a.start();
      turns(50, 20);
      const sent = a.sent;
      turns(200, 40);
      expect(a.sent - sent).toBeGreaterThanOrEqual(398);
      expect(a.queue.queuedMs).toBeLessThanOrEqual(40);
      turns(50, 20);
      expect(a.queue.queuedMs).toBeLessThanOrEqual(20);
    } finally {
      a.stop(); b.stop();
      loop.restore();
    }
  });

  it("is back at real time after a stall too long to catch up, and keeps a clip that was written ahead", async () => {
    const { a, b } = await pair(48000);
    const loop = handLoop();
    try {
      const frame = tone(440, 48000, 20);
      const turns = (count: number, ms: number) => { for (let i = 0; i < count; i++) loop.turn(ms, () => { for (let w = 0; w < ms / 20; w++) a.queue.push(frame); }); };
      a.start();
      turns(50, 20);
      const sent = a.sent;
      turns(1, 2000);
      // Not replayed as two seconds of audio at once, and not left in the queue either.
      expect(a.sent - sent).toBeLessThanOrEqual(2);
      expect(a.queue.queuedMs).toBeLessThanOrEqual(20);
      // A longer one does not fit the program's socket: the rest of what it wrote comes on the next turn.
      loop.turn(3000, () => { for (let w = 0; w < 50; w++) a.queue.push(frame); });
      loop.turn(20, () => { for (let w = 0; w < 101; w++) a.queue.push(frame); });
      turns(50, 20);
      expect(a.queue.queuedMs).toBeLessThanOrEqual(40);

      // A clip written ahead (speech from a TTS) is not what the stall left behind: all of it is still played.
      a.queue.flush();
      a.queue.push(tone(440, 48000, 5000));
      for (let i = 0; i < 10; i++) loop.turn(20, () => {});
      const queued = a.queue.queuedMs;
      loop.turn(2000, () => {});
      expect(a.queue.queuedMs).toBe(queued - 20);
    } finally {
      a.stop(); b.stop();
      loop.restore();
    }
  });

  it("moves the RTP timestamp on by the time a stall too long to catch up skipped, the sequence still continuous", async () => {
    const stack = await loadCallStack();
    if (typeof stack === "string") throw new Error(stack);
    const loop = handLoop();
    const packets: RtpPacket[] = [];
    const audio = new CallAudio({
      rate: 48000, payloadType: 111, ssrc: 1, track: { send: (p) => packets.push(parseRtp(p)!), onPacket: () => {} },
      encoder: stack.opus(48000), decoder: stack.opus(48000), onFrame: () => {},
    });
    try {
      const frame = tone(440, 48000, 20);
      const turns = (count: number, ms: number) => { for (let i = 0; i < count; i++) loop.turn(ms, () => { for (let w = 0; w < ms / 20; w++) audio.queue.push(frame); }); };
      audio.start();
      turns(50, 20);
      const before = packets.length;
      turns(1, 2980);
      turns(5, 20);
      const steps = packets.slice(before - 1).map((p, i, all) => i && [sequenceDelta(p.sequence, all[i - 1].sequence), (p.timestamp - all[i - 1].timestamp) >>> 0]).slice(1);
      // The timestamp is the sampling time (RFC 3550): the packet after the stall is 2980 ms after the one before it,
      // and the contact's jitter buffer does not read the gap as seconds of jitter.
      expect(steps).toEqual([[1, 2980 * 48], [1, TICKS_PER_FRAME], [1, TICKS_PER_FRAME], [1, TICKS_PER_FRAME], [1, TICKS_PER_FRAME], [1, TICKS_PER_FRAME]]);
    } finally {
      audio.stop();
      loop.restore();
    }
  });

  for (const rate of [48000, 16000] as const) {
    it(`conceals a packet lost on the way at ${rate} Hz, not 20 ms of silence (a click) in what the program gets`, async () => {
      const stack = await loadCallStack();
      if (typeof stack === "string") throw new Error(stack);
      const frames: Buffer[] = [];
      let listener: (p: Buffer) => void = () => {};
      const audio = new CallAudio({
        rate, payloadType: 111, ssrc: 1, encoder: stack.opus(rate), decoder: stack.opus(rate), onFrame: (f) => frames.push(f),
        track: { send: () => {}, onPacket: (l) => { listener = l; } },
      });
      // The contact's side: a steady tone; packet 20 never arrives, nor 30 and 31. An encoder with no FEC planned for
      // loss, as an app's is until its RTCP reports some: one that plans for 10% (the CLI's own, agents#1741) makes
      // SILK lean less on the frames before, and a decoder that cannot read FEC (opusscript's) fades the second of
      // two lost frames to near silence.
      const encoder = stack.opus(rate), writer = new RtpWriter(2, 111);
      encoder.fec?.(false);
      for (let k = 0; k < 50; k++) {
        const packet = writer.packet(encoder.encode(tone(440, rate, 20, 0.3, (k * rate) / 50), rate / 50));
        if (k !== 20 && k !== 30 && k !== 31) listener(packet);
      }
      // A frame handed on for each one, lost or not, and every one of them the tone (Opus settles in a few).
      expect(frames.length).toBe(50);
      const levels = frames.map(level);
      expect(Math.min(...levels.slice(5)), `levels ${levels.slice(15, 35).map((x) => x.toFixed(3))}`).toBeGreaterThan(0.05);
      expect(dominantHz(Buffer.concat(frames.slice(18, 34)), rate)).toBeCloseTo(440, -1);
      audio.stop();
      encoder.delete?.();
    });
  }

  for (const rate of [48000, 16000, 8000] as const) {
    it(`hands on no audio at ${rate} Hz for a packet with no payload (header only, or padding only), nor a gap after it`, async () => {
      const stack = await loadCallStack();
      if (typeof stack === "string") throw new Error(stack);
      const frames: Buffer[] = [];
      let listener: (p: Buffer) => void = () => {};
      const audio = new CallAudio({
        rate, payloadType: 111, ssrc: 1, encoder: stack.opus(rate), decoder: stack.opus(rate), onFrame: (f) => frames.push(f),
        track: { send: () => {}, onPacket: (l) => { listener = l; } },
      });
      const encoder = stack.opus(rate), writer = new RtpWriter(2, 111);
      const speech = (k: number) => writer.packet(encoder.encode(tone(440, rate, 20, 0.3, (k * rate) / 50), rate / 50));
      // RFC 3550 padding only: P set, the payload all padding, its last byte the count (a WebRTC bandwidth probe).
      const paddingOnly = () => { const header = writer.packet(Buffer.alloc(0)); header[0] |= 0x20; return Buffer.concat([header, Buffer.from([0, 0, 0, 4])]); };
      for (let k = 0; k < 10; k++) listener(speech(k));
      for (let k = 0; k < 100; k++) listener(k % 2 ? paddingOnly() : writer.packet(Buffer.alloc(0)));
      for (let k = 10; k < 20; k++) listener(speech(k));
      // One 20 ms frame for each packet of speech: an empty packet is not libopus's loss concealment (up to 120 ms of
      // made-up audio each), and the sequence numbers it took are no loss to conceal either.
      expect(frames.length).toBe(20);
      audio.stop();
      encoder.delete?.();
    });
  }

  it("stops sending the program's audio the moment it is flushed", async () => {
    const { a, b, heard } = await pair(48000);
    a.queue.push(tone(440, 48000, 3000));
    for (let i = 0; i < 20; i++) a.tick();
    expect(a.queue.flush()).toBe(2600);
    for (let i = 0; i < 20; i++) a.tick();
    expect(level(Buffer.concat(heard.b.slice(-10)))).toBeLessThan(0.01);
    a.stop(); b.stop();
  });
});
