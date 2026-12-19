import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { sanitizeGroupCallSdp } from "@ghostly/core";
import { GROUP_CALL_SLOTS, GroupCallMedia, offeredSections } from "../src/calls/groupMedia";
import { loadCallStack, type CallStack, type MediaState } from "../src/calls/media";
import { PlaybackQueue } from "../src/calls/pcm";
import { dominantHz, level, tone } from "./support/tone";
// covers: headless.calls

let bindBefore: string | undefined;
beforeAll(() => { bindBefore = process.env.GHOSTLY_CALL_BIND; process.env.GHOSTLY_CALL_BIND = "127.0.0.1"; });
afterAll(() => { if (bindBefore === undefined) delete process.env.GHOSTLY_CALL_BIND; else process.env.GHOSTLY_CALL_BIND = bindBefore; });

const RATE = 48000;
const until = async (what: () => boolean, ms = 10_000) => { const end = Date.now() + ms; while (!what()) { if (Date.now() > end) throw new Error("timed out"); await new Promise((r) => setTimeout(r, 20)); } };

/** A Chromium offer of a group's call, cut to what the sanitizer keeps: four sections, the app's `SLOT_KINDS`. */
const section = (kind: "audio" | "video", mid: number, lines: string[]) => [
  `m=${kind} 9 UDP/TLS/RTP/SAVPF ${kind === "audio" ? "111 63" : "96 97 103"}`, "c=IN IP4 0.0.0.0", "a=rtcp:9 IN IP4 0.0.0.0",
  "a=ice-ufrag:abcd", "a=ice-pwd:0123456789abcdefghijklmn", "a=fingerprint:sha-256 " + Array(32).fill("AB").join(":"), "a=setup:actpass",
  `a=mid:${mid}`, "a=sendrecv", "a=rtcp-mux", ...lines,
];
const APP_OFFER = [
  "v=0", "o=- 1 2 IN IP4 127.0.0.1", "s=-", "t=0 0", "a=group:BUNDLE 0 1 2 3",
  ...section("audio", 0, ["a=rtpmap:111 opus/48000/2", "a=rtpmap:63 red/48000/2"]),
  ...section("video", 1, ["a=rtpmap:96 VP8/90000", "a=rtpmap:97 rtx/90000", "a=rtpmap:103 H264/90000"]),
  ...section("video", 2, ["a=rtpmap:96 VP8/90000", "a=rtpmap:97 rtx/90000", "a=rtpmap:103 H264/90000"]),
  ...section("audio", 3, ["a=rtpmap:111 opus/48000/2", "a=rtpmap:63 red/48000/2"]),
].join("\r\n") + "\r\n";

describe("a group call's media (WISP 603)", () => {
  it("reads an app's offer: its sections, the Opus payload type and a video codec to close each picture with", () => {
    expect(offeredSections(APP_OFFER)).toEqual([
      { kind: "audio", mid: "0", opus: 111 }, { kind: "video", mid: "1", video: { codec: "VP8", payloadType: 96 } },
      { kind: "video", mid: "2", video: { codec: "VP8", payloadType: 96 } }, { kind: "audio", mid: "3", opus: 111 },
    ]);
  });

  it("offers the apps' four sections with only the first audio open, answers the same way, and audio goes both ways", async () => {
    const stack = await loadCallStack();
    if (typeof stack === "string") throw new Error(stack);
    const heard = { a: [] as Buffer[], b: [] as Buffer[] };
    const states = { a: [] as MediaState[], b: [] as MediaState[] };
    const queues = { a: new PlaybackQueue(RATE), b: new PlaybackQueue(RATE) };
    const side = (name: "a" | "b") => ({ rate: RATE as 48000, queue: queues[name], onFrame: (f: Buffer) => { heard[name].push(f); }, onState: (s: MediaState) => { states[name].push(s); } });
    const a = await GroupCallMedia.offer(stack as CallStack, side("a"));
    // What the engine does to a description before it goes, and again as it comes.
    const offer = sanitizeGroupCallSdp(a.sdp);
    expect(offer?.mediaCount).toBe(GROUP_CALL_SLOTS.length);
    expect(offer!.sdp.match(/^a=(sendrecv|inactive)$/gm)).toEqual(["a=sendrecv", "a=inactive", "a=inactive", "a=inactive"]);
    const b = await GroupCallMedia.answer(stack as CallStack, offer!.sdp, side("b"));
    const answer = sanitizeGroupCallSdp(b.sdp);
    expect(answer?.mediaCount).toBe(GROUP_CALL_SLOTS.length);
    expect(answer!.sdp.match(/^a=(sendrecv|inactive)$/gm)).toEqual(["a=sendrecv", "a=inactive", "a=inactive", "a=inactive"]);
    try {
      a.applyAnswer(answer!.sdp);
      await until(() => states.a.includes("connected") && states.b.includes("connected"));
      queues.a.push(tone(440, RATE, 1000));
      queues.b.push(tone(880, RATE, 1000));
      await until(() => heard.a.length >= 45 && heard.b.length >= 45);
      const atB = Buffer.concat(heard.b.slice(-25)), atA = Buffer.concat(heard.a.slice(-25));
      expect(level(atB)).toBeGreaterThan(0.05);
      expect(Math.abs(dominantHz(atB, RATE) - 440)).toBeLessThanOrEqual(10);
      expect(Math.abs(dominantHz(atA, RATE) - 880)).toBeLessThanOrEqual(10);
    } finally {
      a.close();
      b.close();
    }
  }, 30_000);

  it("answers an app's offer: its microphone section open, its camera, screen and screen sound closed", async () => {
    const stack = await loadCallStack();
    if (typeof stack === "string") throw new Error(stack);
    const b = await GroupCallMedia.answer(stack as CallStack, sanitizeGroupCallSdp(APP_OFFER)!.sdp, { rate: RATE, queue: new PlaybackQueue(RATE), onFrame: () => {}, onState: () => {} });
    try {
      const answer = sanitizeGroupCallSdp(b.sdp);
      expect(answer?.mediaCount).toBe(4);
      expect(answer!.sdp.match(/^a=(sendrecv|sendonly|recvonly|inactive)$/gm)).toEqual(["a=sendrecv", "a=inactive", "a=inactive", "a=inactive"]);
      expect(answer!.sdp.match(/^a=mid:.*$/gm)).toEqual(["a=mid:0", "a=mid:1", "a=mid:2", "a=mid:3"]);
    } finally {
      b.close();
    }
  }, 30_000);
});
