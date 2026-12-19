import { randomBytes } from "node:crypto";
import type { PeerConnection, Track } from "node-datachannel";
import type { CallIceServer } from "@ghostly/core";
import { CallAudio } from "./audio";
import { bindable, callIceServers, callUsesTurn, gathering, trackSend, type CallStack, type IceView, type MediaState } from "./media";
import type { CallRate, PlaybackQueue } from "./pcm";
import { CliError } from "../errors";
import { rtcThreads } from "../runtime/rtcThreads";

/**
 * One member's connection in a group's call without a call node (WISP 603), on Node: the description is a whole SDP
 * (a 1:1 call's is rebuilt from a compact signal, `./media.ts`), the other member's candidates may come after it, and
 * an app's offer has four sections (its microphone, camera, screen and the screen's sound). Audio only: this side
 * sends and reads the first audio section, and every other one is offered or answered closed (`inactive`), so no app
 * sends a picture nobody reads.
 */

/** The sections an app's offer opens, in order (apps/ui useP2PGroupCall `SLOT_KINDS`): this side offers the same. */
export const GROUP_CALL_SLOTS = ["audio", "video", "video", "audio"] as const;

const VIDEO_CODECS = ["VP8", "H264", "VP9", "AV1"] as const;
type VideoCodec = (typeof VIDEO_CODECS)[number];

/** A media section of an offer, as this side answers it: its Opus payload type, or the video codec it is closed with. */
export interface OfferedSection { kind: "audio" | "video"; mid: string; opus?: number; video?: { codec: VideoCodec; payloadType: number } }

/** The media sections of an offer (already checked by the engine: the group call SDP sanitizer), in order. */
export function offeredSections(sdp: string): OfferedSection[] {
  const sections: (OfferedSection & { maps: Map<string, number> })[] = [];
  for (const line of sdp.split(/\r?\n/)) {
    const media = /^m=(audio|video) /.exec(line);
    if (media) { sections.push({ kind: media[1] as "audio" | "video", mid: "", maps: new Map() }); continue; }
    const section = sections[sections.length - 1];
    if (!section) continue;
    if (line.startsWith("a=mid:")) section.mid = line.slice(6);
    const map = /^a=rtpmap:(\d{1,3}) ([A-Za-z0-9]+)\//.exec(line);
    if (map && !section.maps.has(map[2].toUpperCase())) section.maps.set(map[2].toUpperCase(), Number(map[1]));
  }
  return sections.map(({ kind, mid, maps }) => {
    if (kind === "audio") return { kind, mid, ...(maps.has("OPUS") ? { opus: maps.get("OPUS")! } : {}) };
    const codec = VIDEO_CODECS.find((name) => maps.has(name));
    return { kind, mid, ...(codec ? { video: { codec, payloadType: maps.get(codec)! } } : {}) };
  });
}

export interface GroupMediaOptions {
  rate: CallRate;
  /** A 20 ms frame of this member's audio. */
  onFrame(frame: Buffer): void;
  onState(state: MediaState): void;
  /** This member's own queue of the program's audio. */
  queue: PlaybackQueue;
  iceServers?: readonly CallIceServer[];
  log?(line: string): void;
}

export class GroupCallMedia {
  private closed = false;
  private remoteSet = false;
  /** Candidates that came before the other member's description (an offerer hears them before the answer). */
  private early: string[] = [];
  readonly ice: IceView = { state: "new", pair: null };

  private constructor(
    private readonly pc: PeerConnection,
    private readonly tracks: Track[],
    readonly audio: CallAudio,
    /** This side's description, with the candidates gathered so far: an offer, or the answer to the member's offer. */
    readonly sdp: string,
    /** The section candidates are added on (every section is bundled on the first). */
    private readonly mid: string,
    private readonly released: () => void,
    private readonly log: (line: string) => void,
  ) {}

  /** This side's offer to a member whose key sorts after its own (WISP 603 § Who offers). */
  static offer(stack: CallStack, options: GroupMediaOptions): Promise<GroupCallMedia> {
    return GroupCallMedia.create(stack, options, null);
  }

  /** The answer to a member's offer. */
  static answer(stack: CallStack, offerSdp: string, options: GroupMediaOptions): Promise<GroupCallMedia> {
    return GroupCallMedia.create(stack, options, offerSdp);
  }

  private static async create(stack: CallStack, options: GroupMediaOptions, offerSdp: string | null): Promise<GroupCallMedia> {
    const { ndc } = stack;
    const offered = offerSdp === null ? null : offeredSections(offerSdp);
    const heard = offered?.find((section) => section.kind === "audio" && section.opus !== undefined);
    if (offered && !heard) throw new CliError("bad_request", "The member's offer has no Opus audio section");
    const bind = process.env.GHOSTLY_CALL_BIND;
    if (bind && !(await bindable(bind))) throw new CliError("unavailable", "Calls can't start: GHOSTLY_CALL_BIND is not an address of this machine now");
    const iceServers = callIceServers(options.iceServers);
    const pc = new ndc.PeerConnection("ghostly-group-call", { iceServers, ...(bind ? { bindAddress: bind } : {}) });
    const released = rtcThreads.opened();
    const born = Date.now();
    const sink = options.log ?? (() => {});
    const log = (line: string) => sink(`+${Date.now() - born}ms ${line}`);
    const tracks: Track[] = [];
    let media: GroupCallMedia | null = null;
    pc.onIceStateChange((state) => {
      if (!media || media.closed) return;
      media.ice.state = state;
      if (state === "connected" || state === "completed") {
        try {
          const pair = pc.getSelectedCandidatePair();
          media.ice.pair = pair ? `${pair.local.address}:${pair.local.port} ${pair.local.type} <-> ${pair.remote.address}:${pair.remote.port} ${pair.remote.type}` : null;
        } catch { /* none yet */ }
      }
      log(`ice ${state}${media.ice.pair ? ` over ${media.ice.pair}` : ""}`);
    });
    pc.onStateChange((state) => {
      if (!media || media.closed) return;
      log(`connection ${state}`);
      if (state === "connected" || state === "failed" || state === "closed") options.onState(state);
    });
    try {
      const payloadType = heard?.opus ?? 111;
      const ssrc = randomBytes(4).readUInt32BE(0) || 1;
      const closedAudio = (mid: string, type: number) => { const section = new ndc.Audio(mid, "Inactive"); section.addOpusCodec(type); return section; };
      const closedVideo = (mid: string, video: { codec: VideoCodec; payloadType: number }) => {
        const section = new ndc.Video(mid, "Inactive");
        if (video.codec === "VP8") section.addVP8Codec(video.payloadType);
        else if (video.codec === "H264") section.addH264Codec(video.payloadType);
        else if (video.codec === "VP9") section.addVP9Codec(video.payloadType);
        else section.addAV1Codec(video.payloadType);
        return section;
      };
      let audioTrack: Track | null = null;
      const sections: OfferedSection[] = offered ?? GROUP_CALL_SLOTS.map((kind, slot) => (kind === "audio" ? { kind, mid: String(slot), opus: 111 } : { kind, mid: String(slot), video: { codec: "VP8", payloadType: 96 } }));
      const mine = heard?.mid ?? "0";
      for (const section of sections) {
        if (section.kind === "audio" && section.mid === mine) {
          const open = new ndc.Audio(section.mid, "SendRecv");
          open.addOpusCodec(payloadType);
          open.addSSRC(ssrc, "ghostly", "stream", "audio0");
          audioTrack = pc.addTrack(open);
          tracks.push(audioTrack);
          continue;
        }
        // A section in a codec this side cannot name is left to libdatachannel, which answers it as it was offered:
        // what comes on it is dropped as it comes.
        const closed = section.kind === "audio" ? (section.opus === undefined ? null : closedAudio(section.mid, section.opus)) : section.video ? closedVideo(section.mid, section.video) : null;
        if (!closed) continue;
        const track = pc.addTrack(closed);
        track.onMessage(() => {});
        tracks.push(track);
      }
      if (!audioTrack) throw new Error("No audio section");
      const gathered = gathering(pc, { turn: callUsesTurn(iceServers) });
      if (offerSdp !== null) pc.setRemoteDescription(offerSdp, "offer");
      else pc.setLocalDescription("offer");
      await gathered;
      const sdp = pc.localDescription()?.sdp;
      if (!sdp) throw new Error("No local description");
      const listeners: ((packet: Buffer) => void)[] = [];
      audioTrack.onMessage((packet) => { for (const listener of listeners) listener(packet); });
      const audio = new CallAudio({
        rate: options.rate, payloadType, ssrc,
        track: { send: trackSend(audioTrack), onPacket: (listener) => listeners.push(listener) },
        encoder: stack.opus(options.rate), decoder: stack.opus(options.rate), onFrame: options.onFrame, queue: options.queue,
      });
      media = new GroupCallMedia(pc, tracks, audio, sdp, sections[0]?.mid || "0", released, log);
      media.remoteSet = offerSdp !== null;
      try { media.ice.state = pc.iceState(); } catch { /* keeps "new" */ }
      const started = audioTrack;
      started.onOpen(() => audio.start());
      if (started.isOpen()) audio.start();
      return media;
    } catch (error) {
      for (const track of tracks) { try { track.close(); } catch { /* closed with the connection */ } }
      try { pc.close(); } finally { released(); }
      throw error;
    }
  }

  /** The member's answer to this side's offer; the candidates heard before it go in after it. */
  applyAnswer(sdp: string): void {
    if (this.closed || this.remoteSet) return;
    this.pc.setRemoteDescription(sdp, "answer");
    this.remoteSet = true;
    this.log("answer applied");
    const early = this.early;
    this.early = [];
    this.addCandidates(early);
  }

  /** Whether this side's offer has its answer (an answer sent twice is applied once). */
  get answered(): boolean { return this.remoteSet; }

  /** Candidates the member found after its description (`candidate:...`, each checked by the engine). */
  addCandidates(candidates: readonly string[]): void {
    if (this.closed) return;
    if (!this.remoteSet) { this.early.push(...candidates.slice(0, 64 - this.early.length)); return; }
    for (const candidate of candidates) {
      try { this.pc.addRemoteCandidate(candidate, this.mid); } catch (error) { this.log(`candidate refused: ${error instanceof Error ? error.message : String(error)}`); }
    }
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.audio.stop();
    for (const track of this.tracks) { try { track.close(); } catch { /* closed with the connection */ } }
    try { this.pc.close(); } catch { /* already */ }
    this.released();
  }
}
