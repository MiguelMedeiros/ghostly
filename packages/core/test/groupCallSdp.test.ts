import { describe, expect, it } from "vitest";
import * as fc from "fast-check";
import {
  GROUP_CALL_SDP_MAX_BYTES,
  SCREEN_SHARE_MAX_BITRATE_BPS,
  recommendedCameraMaxBitrateBps,
  sanitizeGroupCallCandidate,
  sanitizeGroupCallSdp,
} from "../src";

// covers: calls.group

const FP = "4A:AD:B9:B1:3F:82:18:3B:54:02:12:DF:3E:5D:49:6B:19:E5:7C:AB:3C:9E:9E:2D:3A:6E:8B:7F:1D:C0:A1:FF";
const UFRAG = "Kq9x";
const PWD = "Q2m1yU7tX8nB4vL0pR6sZ3aW";
const HOST = "candidate:1467250027 1 udp 2122260223 192.168.1.20 46243 typ host generation 0 network-id 1";
const MDNS = "candidate:2 1 udp 2122260223 4b1c3a6e-2f0d-4b8e-9d3c-7a1b2c3d4e5f.local 50000 typ host generation 0";
const SRFLX = "candidate:842163049 1 udp 1686052607 203.0.113.7 46243 typ srflx raddr 192.168.1.20 rport 46243 generation 0";
const RELAY = "candidate:3 1 udp 41885439 198.51.100.9 3478 typ relay raddr 203.0.113.7 rport 46243 generation 0";

/** A Chromium Unified Plan offer: microphone, camera, screen and the screen's sound, its fingerprint in each section. */
function chromeOffer({ candidates = [HOST, SRFLX, RELAY], sections = ["audio", "video", "video", "audio"] } = {}): string {
  const mids = sections.map((_, i) => String(i));
  return [
    "v=0",
    "o=- 4611731400430051336 2 IN IP4 127.0.0.1",
    "s=-",
    "t=0 0",
    `a=group:BUNDLE ${mids.join(" ")}`,
    "a=extmap-allow-mixed",
    "a=msid-semantic: WMS stream",
    ...sections.flatMap((kind, i) => [
      kind === "audio" ? "m=audio 46243 UDP/TLS/RTP/SAVPF 111 63 9 0 8 13 110 126" : "m=video 46243 UDP/TLS/RTP/SAVPF 96 97 102 103",
      "c=IN IP4 203.0.113.7",
      "a=rtcp:9 IN IP4 0.0.0.0",
      ...candidates.map((c) => `a=${c}`),
      `a=ice-ufrag:${UFRAG}`,
      `a=ice-pwd:${PWD}`,
      "a=ice-options:trickle",
      `a=fingerprint:sha-256 ${FP}`,
      "a=setup:actpass",
      `a=mid:${i}`,
      "a=extmap:1 urn:ietf:params:rtp-hdrext:ssrc-audio-level",
      "a=sendrecv",
      `a=msid:stream track-${i}`,
      "a=rtcp-mux",
      kind === "audio" ? "a=rtpmap:111 opus/48000/2" : "a=rtpmap:96 VP8/90000",
      kind === "audio" ? "a=fmtp:111 minptime=10;useinbandfec=1" : "a=rtcp-fb:96 nack pli",
      `a=ssrc:${1000 + i} cname:Zr0eTjHn+3iVYzcL`,
    ]),
  ].join("\r\n") + "\r\n";
}

/** A Firefox offer: fingerprint, ICE options and BUNDLE at session level, upper-case UDP, a lower-case fingerprint. */
function firefoxOffer(): string {
  return [
    "v=0",
    "o=mozilla...THIS_IS_SDPARTA-99.0 7213628296547291337 0 IN IP4 0.0.0.0",
    "s=-",
    "t=0 0",
    `a=fingerprint:sha-256 ${FP.toLowerCase()}`,
    "a=group:BUNDLE 0 1 2 3",
    "a=ice-options:trickle",
    "a=msid-semantic:WMS *",
    ...["audio", "video", "video", "audio"].flatMap((kind, i) => [
      kind === "audio" ? "m=audio 9 UDP/TLS/RTP/SAVPF 109 9 0 8 101" : "m=video 9 UDP/TLS/RTP/SAVPF 120 124 121 125",
      "c=IN IP4 0.0.0.0",
      "a=sendrecv",
      `a=mid:${i}`,
      "a=msid:{5f3a0b2e-1d4c-4e8a-9b6f-0c1d2e3f4a5b} {6a7b8c9d-0e1f-4a2b-8c3d-4e5f6a7b8c9d}",
      "a=rtcp-mux",
      kind === "audio" ? "a=rtpmap:109 opus/48000/2" : "a=rtpmap:120 VP8/90000",
      "a=setup:actpass",
      `a=ice-ufrag:${UFRAG}`,
      `a=ice-pwd:${PWD}`,
      "a=candidate:0 1 UDP 2122252543 4b1c3a6e-2f0d-4b8e-9d3c-7a1b2c3d4e5f.local 53051 typ host",
      "a=candidate:1 1 UDP 8331263 198.51.100.9 3478 typ relay raddr 203.0.113.7 rport 53051",
      "a=end-of-candidates",
      `a=ssrc:${2000 + i} cname:{7c8d9e0f-1a2b-4c3d-8e4f-5a6b7c8d9e0f}`,
    ]),
  ].join("\r\n") + "\r\n";
}

/** A Safari answer: Chromium's shape, LF endings, two sections (it only answers what was offered). */
function safariAnswer(): string {
  return chromeOffer({ sections: ["audio", "video"], candidates: [MDNS] }).replace(/a=setup:actpass/g, "a=setup:active").replace(/\r\n/g, "\n");
}

describe("sanitizeGroupCallSdp", () => {
  it("takes a Chromium offer with four sections and gives the fingerprint and the count", () => {
    const out = sanitizeGroupCallSdp(chromeOffer());
    expect(out).not.toBeNull();
    expect(out!.fingerprint).toBe(FP);
    expect(out!.mediaCount).toBe(4);
    expect(out!.sdp.endsWith("\r\n")).toBe(true);
    expect(out!.sdp.split("\r\n").filter((l) => l.startsWith("m="))).toHaveLength(4);
    expect(out!.sdp).toContain("a=group:BUNDLE 0 1 2 3");
    expect(out!.sdp).toContain("a=rtpmap:111 opus/48000/2");
    expect(out!.sdp).toContain("a=ssrc:1003 cname:Zr0eTjHn+3iVYzcL");
  });

  it("takes a Firefox offer, the session-level fingerprint written in upper case", () => {
    const out = sanitizeGroupCallSdp(firefoxOffer());
    expect(out).toMatchObject({ fingerprint: FP, mediaCount: 4 });
    expect(out!.sdp).toContain(`a=fingerprint:sha-256 ${FP}\r\n`);
    expect(out!.sdp).toContain("a=candidate:0 1 udp 2122252543 4b1c3a6e-2f0d-4b8e-9d3c-7a1b2c3d4e5f.local 53051 typ host\r\n");
    expect(out!.sdp).toContain("a=end-of-candidates");
  });

  it("takes a Safari answer with LF line endings and writes CRLF", () => {
    const out = sanitizeGroupCallSdp(safariAnswer());
    expect(out).toMatchObject({ fingerprint: FP, mediaCount: 2 });
    expect(out!.sdp).toContain("a=setup:active\r\n");
    expect(out!.sdp).not.toMatch(/[^\r]\n/);
  });

  it("gives what it wrote back unchanged when read again", () => {
    for (const sdp of [chromeOffer(), firefoxOffer(), safariAnswer()]) {
      for (const relayOnly of [false, true]) {
        const once = sanitizeGroupCallSdp(sdp, { relayOnly })!;
        expect(sanitizeGroupCallSdp(once.sdp, { relayOnly })).toEqual(once);
      }
    }
  });

  it("never sends the o= line's address", () => {
    const sdp = chromeOffer({ candidates: [RELAY] }).replace("IN IP4 127.0.0.1", "IN IP4 192.168.1.20");
    const out = sanitizeGroupCallSdp(sdp)!;
    expect(out.sdp).toContain("o=- 4611731400430051336 2 IN IP4 0.0.0.0\r\n");
    expect(out.sdp).not.toContain("192.168.1.20 ");
    expect(sanitizeGroupCallSdp(sdp.replace("IN IP4 192.168.1.20", "IN IP6 fd00::1"))!.sdp).not.toContain("fd00::1");
  });

  it("with relayOnly keeps relay candidates alone and names no address of the device", () => {
    const out = sanitizeGroupCallSdp(chromeOffer(), { relayOnly: true })!;
    const candidates = out.sdp.split("\r\n").filter((l) => l.startsWith("a=candidate:"));
    expect(candidates).toHaveLength(4);
    expect(candidates.every((c) => / typ relay( |$)/.test(c))).toBe(true);
    for (const leak of ["192.168.1.20", "203.0.113.7", "46243", "raddr", "rport"]) expect(out.sdp).not.toContain(leak);
    expect(out.sdp).toContain("c=IN IP4 0.0.0.0");
    expect(out.sdp).toContain("m=audio 9 UDP/TLS/RTP/SAVPF");
    expect(out.sdp).toContain("a=rtcp:9 IN IP4 0.0.0.0");
  });

  it("without relayOnly keeps every UDP candidate but drops the related address", () => {
    const out = sanitizeGroupCallSdp(chromeOffer())!;
    expect(out.sdp).toContain("typ host generation 0 network-id 1");
    expect(out.sdp).toContain("a=candidate:842163049 1 udp 1686052607 203.0.113.7 46243 typ srflx generation 0\r\n");
    expect(out.sdp).not.toContain("raddr");
    expect(out.sdp).toContain("c=IN IP4 203.0.113.7");
  });

  it("refuses a data channel section and any media or protocol a call does not send", () => {
    const base = chromeOffer({ sections: ["audio", "video"] });
    const withSection = (m: string) => base.replace("a=group:BUNDLE 0 1", "a=group:BUNDLE 0 1 2") + `${m}\r\na=mid:2\r\n`;
    expect(sanitizeGroupCallSdp(withSection("m=audio 9 UDP/TLS/RTP/SAVPF 111"))).not.toBeNull();
    expect(sanitizeGroupCallSdp(withSection("m=application 9 UDP/DTLS/SCTP webrtc-datachannel"))).toBeNull();
    expect(sanitizeGroupCallSdp(withSection("m=text 9 UDP/TLS/RTP/SAVPF 98"))).toBeNull();
    expect(sanitizeGroupCallSdp(withSection("m=audio 9 RTP/AVP 0"))).toBeNull();
    expect(sanitizeGroupCallSdp(withSection("m=video 9 UDP/TLS/RTP/SAVPF"))).toBeNull();
    expect(sanitizeGroupCallSdp(withSection("m=video 70000 UDP/TLS/RTP/SAVPF 96"))).toBeNull();
  });

  it("refuses a fifth section, and more than maxMediaSections asks", () => {
    expect(sanitizeGroupCallSdp(chromeOffer({ sections: ["audio", "video", "video", "audio", "video"] }))).toBeNull();
    expect(sanitizeGroupCallSdp(chromeOffer(), { maxMediaSections: 3 })).toBeNull();
    expect(sanitizeGroupCallSdp(chromeOffer({ sections: ["audio", "video", "video"] }), { maxMediaSections: 3 })).not.toBeNull();
    // A higher limit asked is still four.
    expect(sanitizeGroupCallSdp(chromeOffer({ sections: ["audio", "video", "video", "audio", "video"] }), { maxMediaSections: 8 })).toBeNull();
    expect(sanitizeGroupCallSdp(chromeOffer(), { maxMediaSections: 0 })).toBeNull();
    expect(sanitizeGroupCallSdp(chromeOffer(), { maxMediaSections: Number.NaN })).toBeNull();
  });

  it("refuses two certificates, another hash, a malformed fingerprint or none", () => {
    const other = FP.replace(/^4A/, "4B");
    const sdp = chromeOffer();
    const lastAt = sdp.lastIndexOf(FP);
    expect(sanitizeGroupCallSdp(sdp.slice(0, lastAt) + other + sdp.slice(lastAt + FP.length))).toBeNull();
    expect(sanitizeGroupCallSdp(sdp.replace("sha-256", "sha-1"))).toBeNull();
    expect(sanitizeGroupCallSdp(sdp.replace(`sha-256 ${FP}`, `sha-256 ${FP}:00`))).toBeNull();
    expect(sanitizeGroupCallSdp(sdp.replace(`sha-256 ${FP}`, `sha-256 ${FP.slice(0, -3)}`))).toBeNull();
    expect(sanitizeGroupCallSdp(sdp.split("\r\n").filter((l) => !l.startsWith("a=fingerprint:")).join("\r\n"))).toBeNull();
  });

  it("refuses a description that is not a session's", () => {
    const sdp = chromeOffer();
    expect(sanitizeGroupCallSdp(sdp.replace("v=0", "v=1"))).toBeNull();
    expect(sanitizeGroupCallSdp(sdp.replace("s=-", "s=Ghostly"))).toBeNull();
    expect(sanitizeGroupCallSdp(sdp.replace("t=0 0", "t=1 2"))).toBeNull();
    expect(sanitizeGroupCallSdp(sdp.replace(/o=[^\r]*\r\n/, ""))).toBeNull();
    expect(sanitizeGroupCallSdp(sdp.replace("o=- 4611731400430051336", "o=- x"))).toBeNull();
    expect(sanitizeGroupCallSdp(sdp.replace("s=-\r\n", "s=-\r\ns=-\r\n"))).toBeNull();
    expect(sanitizeGroupCallSdp(sdp.replace("v=0\r\n", "v=0\r\nc=IN IP4 0.0.0.0\r\n"))).toBeNull();
    expect(sanitizeGroupCallSdp(sdp.replace("s=-\r\nt=0 0\r\n", "t=0 0\r\ns=-\r\n"))).toBeNull();
    expect(sanitizeGroupCallSdp(sdp.replace("a=sendrecv", "a=sendrecv\r\nv=0"))).toBeNull();
    expect(sanitizeGroupCallSdp(sdp.split("\r\n").filter((l) => !l.startsWith("m=")).join("\r\n"))).toBeNull();
    expect(sanitizeGroupCallSdp("")).toBeNull();
    expect(sanitizeGroupCallSdp(null as unknown as string)).toBeNull();
  });

  it("refuses a line kind no call uses: a key in the clear, a URI, an e-mail", () => {
    const sdp = chromeOffer();
    for (const line of ["k=clear:secret", "u=https://example.com", "e=a@example.com", "i=info", "z=0 0", "x=1", "junk"]) {
      expect(sanitizeGroupCallSdp(sdp.replace("t=0 0\r\n", `t=0 0\r\n${line}\r\n`)), line).toBeNull();
    }
  });

  it("refuses a BUNDLE that names no section, leaves one out, or comes twice", () => {
    const sdp = chromeOffer();
    expect(sanitizeGroupCallSdp(sdp.replace("BUNDLE 0 1 2 3", "BUNDLE 0 1 2 3 9"))).toBeNull();
    expect(sanitizeGroupCallSdp(sdp.replace("BUNDLE 0 1 2 3", "BUNDLE 0 1 2"))).toBeNull();
    expect(sanitizeGroupCallSdp(sdp.replace("BUNDLE 0 1 2 3", "BUNDLE 0 0 1 2 3"))).toBeNull();
    expect(sanitizeGroupCallSdp(sdp.replace("BUNDLE 0 1 2 3", "BUNDLE"))).toBeNull();
    expect(sanitizeGroupCallSdp(sdp.replace("a=extmap-allow-mixed", "a=group:BUNDLE 0 1 2 3"))).toBeNull();
    expect(sanitizeGroupCallSdp(sdp.split("\r\n").filter((l) => !l.startsWith("a=group:")).join("\r\n"))).toBeNull();
    // Two sections with one name, or a section with none.
    expect(sanitizeGroupCallSdp(sdp.replace("a=mid:3", "a=mid:2"))).toBeNull();
    expect(sanitizeGroupCallSdp(sdp.replace("a=mid:3\r\n", ""))).toBeNull();
    expect(sanitizeGroupCallSdp(sdp.replace("a=mid:3", "a=mid:3\r\na=mid:4"))).toBeNull();
  });

  it("takes a rejected section (port 0) left out of the BUNDLE", () => {
    const sdp = chromeOffer().replace("BUNDLE 0 1 2 3", "BUNDLE 0 1 2");
    const at = sdp.lastIndexOf("m=audio 46243");
    const out = sanitizeGroupCallSdp(sdp.slice(0, at) + sdp.slice(at).replace("m=audio 46243", "m=audio 0"), { relayOnly: true });
    expect(out?.mediaCount).toBe(4);
    expect(out!.sdp).toContain("m=audio 0 UDP/TLS/RTP/SAVPF");
    // Rejected or not, a section has its name.
    const unnamed = sdp.slice(0, at) + sdp.slice(at).replace("m=audio 46243", "m=audio 0").replace("a=mid:3\r\n", "");
    expect(sanitizeGroupCallSdp(unnamed)).toBeNull();
  });

  it("keeps a bandwidth line and leaves out a group other than BUNDLE", () => {
    const sdp = chromeOffer().replace("a=mid:1\r\n", "a=mid:1\r\nb=AS:2000\r\n").replace("a=extmap-allow-mixed", "a=group:LS 0 1\r\na=extmap-allow-mixed");
    const out = sanitizeGroupCallSdp(sdp)!;
    expect(out.sdp).toContain("b=AS:2000\r\n");
    expect(out.sdp).not.toContain("a=group:LS");
    expect(sanitizeGroupCallSdp(sdp.replace("b=AS:2000", "b=X-YZ:2000"))).toBeNull();
  });

  it("refuses a malformed candidate, and one on a name a peer would look up", () => {
    const sdp = chromeOffer({ candidates: [HOST] });
    for (const bad of [
      "candidate:1 1 udp 2122260223 evil.example.com 46243 typ host",
      "candidate:1 1 udp 2122260223 192.168.1.20 46243 typ bogus",
      "candidate:1 1 udp 99999999999 192.168.1.20 46243 typ host",
      "candidate:1 1 udp 1 192.168.1.20 46243 typ host generation",
      "candidate:1 1 udp 1 192.168.1.20 46243 typ srflx raddr evil.example.com rport 1",
      "candidate:1 1 udp 1 192.168.1.20 46243 typ host x=y 1",
      "candidate:1 0 udp 1 192.168.1.20 46243 typ host",
    ]) {
      expect(sanitizeGroupCallSdp(sdp.replace(HOST, bad)), bad).toBeNull();
    }
    // A TCP candidate is no path a call takes: left out, not refused.
    const tcp = sanitizeGroupCallSdp(sdp.replaceAll(HOST,"candidate:5 1 tcp 1518280447 192.168.1.20 9 typ host tcptype active"));
    expect(tcp?.sdp).not.toContain("a=candidate:");
  });

  it("leaves out attributes a Unified Plan offer does not have", () => {
    const sdp = chromeOffer({ sections: ["audio"] }).replace(
      "a=rtcp-mux\r\n",
      "a=rtcp-mux\r\na=crypto:1 AES_CM_128_HMAC_SHA1_80 inline:secretkey\r\na=sctp-port:5000\r\na=max-message-size:262144\r\na=x-anything:1\r\n",
    ).replace("a=extmap-allow-mixed", "a=extmap-allow-mixed\r\na=ice-lite\r\na=identity:abc");
    const out = sanitizeGroupCallSdp(sdp)!;
    for (const gone of ["crypto", "sctp-port", "max-message-size", "x-anything", "ice-lite", "identity"]) expect(out.sdp).not.toContain(gone);
    expect(out.sdp).toContain("a=rtcp-mux");
  });

  it("refuses control characters, bad ICE credentials and a bad setup role", () => {
    const sdp = chromeOffer();
    expect(sanitizeGroupCallSdp(sdp.replace("a=sendrecv", "a=sendrecv\x00"))).toBeNull();
    expect(sanitizeGroupCallSdp(sdp.replace("a=sendrecv", "a=sendrecv\ra=x"))).toBeNull();
    expect(sanitizeGroupCallSdp(sdp.replace(`a=ice-ufrag:${UFRAG}`, "a=ice-ufrag:ab"))).toBeNull();
    expect(sanitizeGroupCallSdp(sdp.replace(`a=ice-pwd:${PWD}`, "a=ice-pwd:short"))).toBeNull();
    expect(sanitizeGroupCallSdp(sdp.replace("a=setup:actpass", "a=setup:holdconn"))).toBeNull();
    expect(sanitizeGroupCallSdp(sdp.replace("a=rtcp:9 IN IP4 0.0.0.0", "a=rtcp:99999"))).toBeNull();
    expect(sanitizeGroupCallSdp(sdp.replace("a=rtcp:9 IN IP4 0.0.0.0", "a=rtcp:9 IN IP4 evil.example.com"))).toBeNull();
    expect(sanitizeGroupCallSdp(sdp.replace("a=rtcp:9 IN IP4 0.0.0.0", "a=rtcp:9"))).not.toBeNull();
    expect(sanitizeGroupCallSdp(sdp.replace("c=IN IP4 203.0.113.7", "c=IN IP4 evil.example.com"))).toBeNull();
    expect(sanitizeGroupCallSdp(sdp.replace("c=IN IP4 203.0.113.7", "c=IN IP4 4b1c3a6e-2f0d-4b8e-9d3c-7a1b2c3d4e5f.local"))).toBeNull();
    expect(sanitizeGroupCallSdp(sdp.replace("a=sendrecv", `a=ssrc:1 cname:${"x".repeat(1100)}`))).toBeNull();
  });

  it("refuses a description over 16 KiB, counted in bytes", () => {
    const sdp = chromeOffer();
    const room = GROUP_CALL_SDP_MAX_BYTES - sdp.length;
    // Lines of 500 characters (516 with `a=msid:stream ` and CRLF), each under the length one attribute may have.
    const pad = (lines: number, char: string) => sdp.replace("a=sendrecv", `${`a=msid:stream ${char.repeat(500)}\r\n`.repeat(lines)}a=sendrecv`);
    const fits = Math.floor(room / 516);
    expect(sanitizeGroupCallSdp(pad(fits, "x"))).not.toBeNull();
    expect(sanitizeGroupCallSdp(pad(fits + 1, "x"))).toBeNull();
    // Under the limit in characters, over it in UTF-8 bytes.
    const wide = pad(fits, "é");
    expect(wide.length).toBeLessThanOrEqual(GROUP_CALL_SDP_MAX_BYTES);
    expect(new TextEncoder().encode(wide).length).toBeGreaterThan(GROUP_CALL_SDP_MAX_BYTES);
    expect(sanitizeGroupCallSdp(wide)).toBeNull();
  });

  it("takes payload types up to 127 and refuses one above, which no RTP packet can carry", () => {
    const sdp = chromeOffer({ sections: ["audio", "video"] });
    const withAudioPt = (pt: number) => sdp
      .replace("SAVPF 111 63", `SAVPF ${pt} 63`)
      .replace("a=rtpmap:111 opus", `a=rtpmap:${pt} opus`)
      .replace("a=fmtp:111 ", `a=fmtp:${pt} `);
    const out = sanitizeGroupCallSdp(withAudioPt(127));
    expect(out!.sdp).toContain("m=audio 46243 UDP/TLS/RTP/SAVPF 127 63 9 0 8 13 110 126\r\n");
    expect(out!.sdp).toContain("a=rtpmap:127 opus/48000/2\r\n");
    expect(sanitizeGroupCallSdp(withAudioPt(0))).not.toBeNull();
    expect(sanitizeGroupCallSdp(withAudioPt(200))).toBeNull();
    expect(sanitizeGroupCallSdp(withAudioPt(128))).toBeNull();
    // One line alone over 127 is enough: the m= line, a codec, its parameters or its feedback.
    expect(sanitizeGroupCallSdp(sdp.replace("SAVPF 96 97", "SAVPF 96 128"))).toBeNull();
    expect(sanitizeGroupCallSdp(sdp.replace("a=rtpmap:96 VP8", "a=rtpmap:128 VP8"))).toBeNull();
    expect(sanitizeGroupCallSdp(sdp.replace("a=fmtp:111 ", "a=fmtp:999 "))).toBeNull();
    expect(sanitizeGroupCallSdp(sdp.replace("a=rtcp-fb:96 ", "a=rtcp-fb:128 "))).toBeNull();
    expect(sanitizeGroupCallSdp(sdp.replace("a=rtcp-fb:96 ", "a=rtcp-fb:x "))).toBeNull();
    expect(sanitizeGroupCallSdp(sdp.replace("a=rtpmap:96 VP8/90000", "a=rtpmap"))).toBeNull();
    // Feedback for every payload type of the section.
    expect(sanitizeGroupCallSdp(sdp.replace("a=rtcp-fb:96 nack pli", "a=rtcp-fb:* nack"))!.sdp).toContain("a=rtcp-fb:* nack\r\n");
  });

  it("takes a whole Chromium audio and video offer, every codec's payload type in the low and the high dynamic range", () => {
    const fb = (pt: number) => [`a=rtcp-fb:${pt} goog-remb`, `a=rtcp-fb:${pt} transport-cc`, `a=rtcp-fb:${pt} ccm fir`, `a=rtcp-fb:${pt} nack`, `a=rtcp-fb:${pt} nack pli`];
    const video: [number, string, string | null][] = [
      [96, "VP8", null], [97, "rtx", "apt=96"], [98, "VP9", "profile-id=0"], [99, "rtx", "apt=98"], [100, "VP9", "profile-id=2"], [101, "rtx", "apt=100"],
      [45, "AV1", "level-idx=5;profile=0;tier=0"], [46, "rtx", "apt=45"],
      [103, "H264", "level-asymmetry-allowed=1;packetization-mode=1;profile-level-id=42001f"], [104, "rtx", "apt=103"],
      [107, "H264", "level-asymmetry-allowed=1;packetization-mode=0;profile-level-id=42001f"], [108, "rtx", "apt=107"],
      [109, "H264", "level-asymmetry-allowed=1;packetization-mode=1;profile-level-id=42e01f"], [114, "rtx", "apt=109"],
      [39, "H264", "level-asymmetry-allowed=1;packetization-mode=1;profile-level-id=4d001f"], [40, "rtx", "apt=39"],
      [123, "red", null], [124, "rtx", "apt=123"], [125, "ulpfec", null], [35, "flexfec-03", "repair-window=10000000"],
    ];
    const sdp = [
      "v=0", "o=- 8202357812938764310 2 IN IP4 127.0.0.1", "s=-", "t=0 0", "a=group:BUNDLE 0 1", "a=extmap-allow-mixed", "a=msid-semantic: WMS 3f1c",
      "m=audio 9 UDP/TLS/RTP/SAVPF 111 63 9 0 8 13 110 126", "c=IN IP4 0.0.0.0", "a=rtcp:9 IN IP4 0.0.0.0", `a=ice-ufrag:${UFRAG}`, `a=ice-pwd:${PWD}`,
      "a=ice-options:trickle", `a=fingerprint:sha-256 ${FP}`, "a=setup:actpass", "a=mid:0",
      "a=extmap:1 urn:ietf:params:rtp-hdrext:ssrc-audio-level", "a=extmap:2 http://www.webrtc.org/experiments/rtp-hdrext/abs-send-time",
      "a=extmap:3 http://www.ietf.org/id/draft-holmer-rmcat-transport-wide-cc-extensions-01", "a=extmap:4 urn:ietf:params:rtp-hdrext:sdes:mid",
      "a=sendrecv", "a=msid:3f1c 9a2e", "a=rtcp-mux", "a=rtcp-rsize",
      "a=rtpmap:111 opus/48000/2", "a=rtcp-fb:111 transport-cc", "a=fmtp:111 minptime=10;useinbandfec=1", "a=rtpmap:63 red/48000/2", "a=fmtp:63 111/111",
      "a=rtpmap:9 G722/8000", "a=rtpmap:0 PCMU/8000", "a=rtpmap:8 PCMA/8000", "a=rtpmap:13 CN/8000", "a=rtpmap:110 telephone-event/48000",
      "a=rtpmap:126 telephone-event/8000", "a=ssrc:1374920153 cname:Zr0eTjHn+3iVYzcL", "a=ssrc:1374920153 msid:3f1c 9a2e",
      `m=video 9 UDP/TLS/RTP/SAVPF ${video.map(([pt]) => pt).join(" ")}`, "c=IN IP4 0.0.0.0", "a=rtcp:9 IN IP4 0.0.0.0", `a=ice-ufrag:${UFRAG}`,
      `a=ice-pwd:${PWD}`, "a=ice-options:trickle", `a=fingerprint:sha-256 ${FP}`, "a=setup:actpass", "a=mid:1",
      "a=extmap:14 urn:ietf:params:rtp-hdrext:toffset", "a=extmap:13 urn:3gpp:video-orientation", "a=sendrecv", "a=msid:3f1c 5b7d",
      "a=rtcp-mux", "a=rtcp-rsize",
      ...video.flatMap(([pt, codec, fmtp]) => [
        `a=rtpmap:${pt} ${codec}/90000`, ...(codec === "rtx" || codec === "red" || codec === "ulpfec" || codec === "flexfec-03" ? [] : fb(pt)), ...(fmtp ? [`a=fmtp:${pt} ${fmtp}`] : []),
      ]),
      "a=ssrc-group:FID 2231627014 632943048", "a=ssrc:2231627014 cname:Zr0eTjHn+3iVYzcL", "a=ssrc:632943048 cname:Zr0eTjHn+3iVYzcL",
    ].join("\r\n") + "\r\n";
    const out = sanitizeGroupCallSdp(sdp);
    expect(out).toMatchObject({ fingerprint: FP, mediaCount: 2 });
    const kept = new Set(out!.sdp.split("\r\n"));
    for (const line of sdp.split("\r\n").filter((l) => /^(m=|a=(rtpmap|fmtp|rtcp-fb):)/.test(l))) expect(kept.has(line), line).toBe(true);
    expect(sanitizeGroupCallSdp(out!.sdp)).toEqual(out);
  });

  it("never throws, and what it takes has no line it would refuse", async () => {
    const lines = chromeOffer().split("\r\n");
    await fc.assert(fc.property(fc.array(fc.nat(lines.length - 1), { maxLength: 8 }), fc.string({ maxLength: 40 }), (drops, junk) => {
      const mutated = lines.filter((_, i) => !drops.includes(i));
      mutated.splice(drops[0] ?? 0, 0, junk);
      const out = sanitizeGroupCallSdp(mutated.join("\r\n"), { relayOnly: drops.length % 2 === 0 });
      if (out) expect(sanitizeGroupCallSdp(out.sdp, { relayOnly: drops.length % 2 === 0 })).toEqual(out);
    }), { numRuns: 400 });
  });
});

describe("sanitizeGroupCallCandidate", () => {
  it("writes a trickled candidate again from its parts, the related address left out", () => {
    expect(sanitizeGroupCallCandidate(SRFLX)).toBe("candidate:842163049 1 udp 1686052607 203.0.113.7 46243 typ srflx generation 0");
    expect(sanitizeGroupCallCandidate(`a=${HOST}`)).toBe(HOST);
    expect(sanitizeGroupCallCandidate(MDNS)).toBe(MDNS);
    expect(sanitizeGroupCallCandidate("candidate:1 1 UDP 2 2001:db8::1 9 typ host ufrag Kq9x network-cost 50 tcptype x")).toBe(
      "candidate:1 1 udp 2 2001:db8::1 9 typ host ufrag Kq9x network-cost 50",
    );
  });

  it("with relayOnly takes a relay candidate alone, without the device's address behind it", () => {
    expect(sanitizeGroupCallCandidate(RELAY, { relayOnly: true })).toBe("candidate:3 1 udp 41885439 198.51.100.9 3478 typ relay generation 0");
    for (const c of [HOST, MDNS, SRFLX, "candidate:4 1 udp 1 203.0.113.7 5 typ prflx"]) {
      expect(sanitizeGroupCallCandidate(c, { relayOnly: true }), c).toBeNull();
      expect(sanitizeGroupCallCandidate(c), c).not.toBeNull();
    }
  });

  it("refuses what is not a usable UDP candidate", () => {
    for (const bad of [
      "",
      "1 1 udp 1 192.168.1.20 46243 typ host",
      "candidate:1 1 tcp 1 192.168.1.20 9 typ host tcptype active",
      "candidate:1 1 udp 1 192.168.1.20 0 typ host",
      "candidate:1 1 udp 1 192.168.1.20 65536 typ host",
      "candidate:1 1 udp 1 stun.example.com 3478 typ relay",
      "candidate:1 1 udp 1 192.168.1.20 9 type host",
      "candidate:1 1 udp 1 192.168.1.20 9 typ host\r\na=candidate:2",
      "candidate:1 1 udp 1 192.168.1.20 9 typ host raddr 0.0.0.0 rport x",
      `candidate:1 1 udp 1 192.168.1.20 9 typ host ${"generation 0 ".repeat(50)}`,
      "candidate:föo 1 udp 1 192.168.1.20 9 typ host",
    ]) {
      expect(sanitizeGroupCallCandidate(bad), bad).toBeNull();
    }
    expect(sanitizeGroupCallCandidate(undefined as unknown as string)).toBeNull();
  });
});

describe("recommendedCameraMaxBitrateBps", () => {
  it("sends each peer less as the call grows, down to a full mesh of eight", () => {
    const table = [0, 1, 2, 3, 4, 5, 6, 7, 12].map((n) => recommendedCameraMaxBitrateBps(n));
    expect(table).toEqual([500_000, 500_000, 300_000, 300_000, 180_000, 180_000, 120_000, 120_000, 120_000]);
    expect(recommendedCameraMaxBitrateBps(Number.NaN)).toBe(500_000);
    expect(SCREEN_SHARE_MAX_BITRATE_BPS).toBe(1_200_000);
  });
});
