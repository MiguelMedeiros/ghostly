/**
 * The SDP and ICE candidates of a P2P group call (a mesh, no SFU), checked before they reach a peer connection.
 *
 * A 1:1 call's signal is rebuilt from a few fields (`buildSdpFromSignal`), one audio and one video section in a DHT
 * packet. A group call's offers and answers ride whole in the group's encrypted frames, so each member can keep its
 * microphone, camera, shared screen and the screen's sound (`mic`, `camera`, `screen`, `screenAudio`) on at once: one
 * Unified Plan media section each. What a member sends is still a stranger's text going into this device's
 * `setRemoteDescription`, so it is read line by line and written out again from what passed:
 *
 * - at most 16 KiB; `v=0`, `o=`, `s=-`, `t=0 0` and one `a=group:BUNDLE` whose names are the sections' `a=mid`s;
 * - up to four `audio`/`video` sections over `UDP/TLS/RTP/SAVPF` (no data channel, no other media or protocol);
 * - payload types 0-127 in each `m=` line and on `a=rtpmap`, `a=fmtp` and `a=rtcp-fb` (`*` too): RTP has seven bits;
 * - one DTLS certificate: every `a=fingerprint` is SHA-256 and the same;
 * - candidates as `sanitizeGroupCallCandidate` leaves them, a malformed one refusing the whole description;
 * - attributes a browser's Unified Plan offer has, anything else (SDES keys, SCTP ports, ...) left out.
 *
 * The `o=` line's address never goes out (`0.0.0.0`). `relayOnly` ("Hide my IP from contacts"): relay candidates
 * only, and every `c=` and `a=rtcp` address `0.0.0.0` with port 9, so the description names no address of the device.
 */

import { isCandidateAddress } from "./callSignal";

/** The most bytes a group call's offer or answer may have. */
export const GROUP_CALL_SDP_MAX_BYTES = 16_384;
/** The media sections a member sends at most: microphone, camera, shared screen and the screen's sound. */
export const GROUP_CALL_MAX_MEDIA_SECTIONS = 4;
/** The bitrate a shared screen is sent at most, to each peer. */
export const SCREEN_SHARE_MAX_BITRATE_BPS = 1_200_000;

/**
 * The bitrate a camera is sent at most to each of `peerCount` peers: a mesh sends one copy per peer, so a home
 * connection's upload holds a full call of eight (seven peers) only when each copy gets smaller.
 */
export function recommendedCameraMaxBitrateBps(peerCount: number): number {
  if (!(peerCount >= 2)) return 500_000;
  if (peerCount <= 3) return 300_000;
  if (peerCount <= 5) return 180_000;
  return 120_000;
}

const ICE_FOUNDATION = /^[A-Za-z0-9+/]{1,32}$/;
const ICE_UFRAG = /^[A-Za-z0-9+/]{4,256}$/;
const ICE_PWD = /^[A-Za-z0-9+/]{22,256}$/;
const DIGITS = /^\d{1,10}$/;
const EXTENSION_TOKEN = /^[A-Za-z0-9+/._-]{1,64}$/;
/** The candidate extensions that go on: what a browser needs to match a trickled candidate to its generation. */
const KEPT_EXTENSIONS = new Set(["generation", "ufrag", "network-id", "network-cost"]);
const CANDIDATE_TYPES = new Set(["host", "srflx", "prflx", "relay"]);
const FINGERPRINT = /^sha-256 ((?:[0-9A-Fa-f]{2}:){31}[0-9A-Fa-f]{2})$/;
const MID = /^[A-Za-z0-9_.-]{1,32}$/;
/** Printable ASCII and anything beyond it (a track's name), no control character. */
// eslint-disable-next-line no-control-regex
const TEXT = /^[^\x00-\x1f\x7f]*$/;
const MEDIA = /^m=(audio|video) (\d{1,5}) UDP\/TLS\/RTP\/SAVPF((?: \d{1,3}){1,64})$/;
const ORIGIN = /^o=(\S{1,64}) (\d{1,20}) (\d{1,20}) IN IP[46] \S{1,64}$/;
const CONNECTION = /^c=IN IP[46] (\S{1,64})$/;
const BANDWIDTH = /^b=(AS|TIAS|CT):\d{1,10}$/;
const RTCP = /^(\d{1,5})(?: IN IP[46] (\S{1,64}))?$/;

/** An IPv4 or IPv6 literal: what `c=` and `a=rtcp` name, never a host name (`.local` ones included). */
const isIpAddress = (address: string) => isCandidateAddress(address) && !address.endsWith(".local");

/** The attributes a Unified Plan description of Chromium, Firefox or Safari has, at session level or in a section. */
const SESSION_ATTRIBUTES = new Set(["group", "extmap-allow-mixed", "msid-semantic", "ice-options", "ice-ufrag", "ice-pwd", "fingerprint", "setup"]);
const MEDIA_ATTRIBUTES = new Set([
  "mid", "ice-ufrag", "ice-pwd", "ice-options", "fingerprint", "setup", "extmap", "extmap-allow-mixed",
  "sendrecv", "sendonly", "recvonly", "inactive", "msid", "rtcp", "rtcp-mux", "rtcp-mux-only", "rtcp-rsize",
  "rtpmap", "rtcp-fb", "fmtp", "ssrc", "ssrc-group", "rid", "simulcast", "ptime", "maxptime",
  "candidate", "end-of-candidates",
]);

function uint(value: string, max: number): number | null {
  if (!DIGITS.test(value)) return null;
  const n = Number(value);
  return n <= max ? n : null;
}

/** An RTP payload type: the packet header carries seven bits of it, so no packet has one above 127. */
const isPayloadType = (text: string) => uint(text, 127) !== null;
/** The attributes that start with a payload type (`a=rtcp-fb:*` is feedback for every one of the section's). */
const PAYLOAD_ATTRIBUTES = new Set(["rtpmap", "fmtp", "rtcp-fb"]);

/** A candidate read from its parts: `null` malformed, `undefined` well formed but not one a peer may use. */
function readCandidate(text: string, relayOnly: boolean): string | null | undefined {
  if (text.length > 512) return null;
  const parts = text.split(" ");
  if (parts.length < 8 || parts[6] !== "typ") return null;
  const [foundation, componentText, transport, priorityText, address, portText, , type] = parts;
  const component = uint(componentText, 256);
  const priority = uint(priorityText, 0xffffffff);
  const port = uint(portText, 65535);
  if (!ICE_FOUNDATION.test(foundation) || component === null || component < 1 || priority === null || port === null) return null;
  if (!/^[A-Za-z]{1,8}$/.test(transport) || !CANDIDATE_TYPES.has(type)) return null;
  const rest = parts.slice(8);
  if (rest.length % 2 !== 0) return null;
  const extensions: string[] = [];
  for (let i = 0; i < rest.length; i += 2) {
    const [name, value] = [rest[i], rest[i + 1]];
    if (!EXTENSION_TOKEN.test(name)) return null;
    if (name === "raddr") {
      if (!isCandidateAddress(value)) return null;
    } else if (name === "rport") {
      if (uint(value, 65535) === null) return null;
    } else if (!EXTENSION_TOKEN.test(value)) return null;
    // The related address is this device's (its LAN address behind a reflexive candidate, its public one behind a
    // relay one) and no peer needs it: left out, as every extension the browser does not match candidates by.
    else if (KEPT_EXTENSIONS.has(name)) extensions.push(name, value);
  }
  // A name other than a browser's mDNS one would have the peer's ICE agent look up a name the sender chose.
  if (!isCandidateAddress(address)) return null;
  if (transport.toLowerCase() !== "udp" || port === 0 || (relayOnly && type !== "relay")) return undefined;
  return [foundation, component, "udp", priority, address, port, "typ", type, ...extensions].join(" ");
}

/**
 * A trickled ICE candidate of a group call (`RTCIceCandidate.candidate`, `candidate:...`) written out again from its
 * checked parts, or `null`: malformed, not UDP, on a name other than an address or a browser's `.local` one, or (with
 * `relayOnly`) not a relay candidate. The related address (`raddr`, `rport`) never goes on.
 */
export function sanitizeGroupCallCandidate(rawCandidate: string, { relayOnly = false }: { relayOnly?: boolean } = {}): string | null {
  if (typeof rawCandidate !== "string") return null;
  const text = rawCandidate.startsWith("a=") ? rawCandidate.slice(2) : rawCandidate;
  if (!text.startsWith("candidate:")) return null;
  const candidate = readCandidate(text.slice("candidate:".length), relayOnly);
  return candidate ? `candidate:${candidate}` : null;
}

interface Section {
  lines: string[];
  mid: string | null;
  port: number;
}

/**
 * A group call's offer or answer checked and written out again (see the top of this file), with its DTLS certificate's
 * SHA-256 fingerprint (`AB:CD:...`) and how many media sections it has, or `null` when it is not one a peer may take.
 * `maxMediaSections` lowers the limit of four, never raises it.
 */
export function sanitizeGroupCallSdp(
  rawSdp: string,
  { relayOnly = false, maxMediaSections = GROUP_CALL_MAX_MEDIA_SECTIONS }: { relayOnly?: boolean; maxMediaSections?: number } = {},
): { sdp: string; fingerprint: string; mediaCount: number } | null {
  if (typeof rawSdp !== "string" || rawSdp.length > GROUP_CALL_SDP_MAX_BYTES) return null;
  if (new TextEncoder().encode(rawSdp).length > GROUP_CALL_SDP_MAX_BYTES) return null;
  const maxSections = Math.min(GROUP_CALL_MAX_MEDIA_SECTIONS, Math.floor(maxMediaSections));
  if (!(maxSections >= 1)) return null;

  const lines = rawSdp.split(/\r?\n/);
  if (lines[lines.length - 1] === "") lines.pop();
  if (!lines.every((line) => TEXT.test(line))) return null;
  // The four lines every browser starts with, in this order, once.
  const origin = ORIGIN.exec(lines[1] ?? "");
  if (lines[0] !== "v=0" || !origin || lines[2] !== "s=-" || lines[3] !== "t=0 0") return null;

  const session: string[] = ["v=0", `o=${origin[1]} ${origin[2]} ${origin[3]} IN IP4 0.0.0.0`, "s=-", "t=0 0"];
  const sections: Section[] = [];
  let bundle: string[] | null = null;
  let fingerprint: string | null = null;

  for (const line of lines.slice(4)) {
    const section = sections[sections.length - 1];
    const out = section ? section.lines : session;
    const kind = line.slice(0, 2);
    if (kind === "m=") {
      const media = MEDIA.exec(line);
      if (!media || sections.length >= maxSections) return null;
      const port = Number(media[2]);
      if (port > 65535 || !media[3].slice(1).split(" ").every(isPayloadType)) return null;
      // With relayOnly, a section that is not rejected (port 0) names no port of the device's either: its candidates do.
      sections.push({ lines: [`m=${media[1]} ${port === 0 ? 0 : relayOnly ? 9 : port} UDP/TLS/RTP/SAVPF${media[3]}`], mid: null, port });
    } else if (kind === "c=") {
      const c = CONNECTION.exec(line);
      if (!c || !isIpAddress(c[1])) return null;
      out.push(relayOnly ? "c=IN IP4 0.0.0.0" : line);
    } else if (kind === "b=") {
      if (!BANDWIDTH.test(line)) return null;
      out.push(line);
    } else if (kind === "a=") {
      const colon = line.indexOf(":");
      const attribute = colon < 0 ? line.slice(2) : line.slice(2, colon);
      const value = colon < 0 ? null : line.slice(colon + 1);
      if (!(section ? MEDIA_ATTRIBUTES : SESSION_ATTRIBUTES).has(attribute)) continue;
      if (attribute === "group") {
        if (!value?.startsWith("BUNDLE")) continue;
        if (bundle) return null;
        bundle = value.split(" ").slice(1);
        if (!bundle.length || !bundle.every((mid) => MID.test(mid)) || new Set(bundle).size !== bundle.length) return null;
        out.push(`a=group:BUNDLE ${bundle.join(" ")}`);
      } else if (attribute === "fingerprint") {
        const f = FINGERPRINT.exec(value ?? "");
        if (!f) return null;
        const canonical = f[1].toUpperCase();
        if (fingerprint && fingerprint !== canonical) return null;
        fingerprint = canonical;
        out.push(`a=fingerprint:sha-256 ${canonical}`);
      } else if (attribute === "mid") {
        if (!value || !MID.test(value) || section!.mid !== null || sections.some((s) => s.mid === value)) return null;
        section!.mid = value;
        out.push(line);
      } else if (attribute === "ice-ufrag" || attribute === "ice-pwd") {
        if (!(attribute === "ice-ufrag" ? ICE_UFRAG : ICE_PWD).test(value ?? "")) return null;
        out.push(line);
      } else if (attribute === "setup") {
        if (value !== "actpass" && value !== "active" && value !== "passive") return null;
        out.push(line);
      } else if (attribute === "rtcp") {
        const rtcp = RTCP.exec(value ?? "");
        if (!rtcp || Number(rtcp[1]) > 65535 || (rtcp[2] !== undefined && !isIpAddress(rtcp[2]))) return null;
        out.push(relayOnly ? "a=rtcp:9 IN IP4 0.0.0.0" : line);
      } else if (attribute === "candidate") {
        const candidate = readCandidate(value ?? "", relayOnly);
        if (candidate === null) return null;
        if (candidate) out.push(`a=candidate:${candidate}`);
      } else {
        if (line.length > 1024) return null;
        if (PAYLOAD_ATTRIBUTES.has(attribute)) {
          const pt = (value ?? "").split(" ")[0];
          if (!isPayloadType(pt) && !(attribute === "rtcp-fb" && pt === "*")) return null;
        }
        out.push(line);
      }
    } else {
      // A second v=, o=, s= or t=, and i=, u=, e=, p=, k=, r=, z=: no call has them, and k= carries a key in the clear.
      return null;
    }
  }

  if (!sections.length || !fingerprint || !bundle) return null;
  // Every section on the wire is bundled, every bundled name is a section's.
  const mids = sections.map((s) => s.mid);
  if (mids.some((mid) => mid === null)) return null;
  if (!bundle.every((mid) => mids.includes(mid))) return null;
  if (sections.some((s) => s.port !== 0 && !bundle!.includes(s.mid!))) return null;

  const sdp = [...session, ...sections.flatMap((s) => s.lines)].join("\r\n") + "\r\n";
  return { sdp, fingerprint, mediaCount: sections.length };
}
