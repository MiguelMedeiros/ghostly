import { EXTERNAL_IDENTITIES_ENABLED } from '../shared/features';
import { RATCHET_CAPABILITY, RatchetBox, emptyRatchetState } from "@ghostly/core";
import { EDIT_CAPABILITY, UPGRADE_CAPABILITY } from "@ghostly/core";
import { traceLink, cutToUtf8Bytes, sanitizeNick } from "@ghostly/core";
import { GROUP_WAKE_FRAME } from "@ghostly/core";
import { pinIsNewer } from "@ghostly/core";
import { sinceRepeat, waitLeft } from "@ghostly/core";
import { canonicalJson } from "@ghostly/core";
import { CAPS_LIMITS, CapsExchange, DHT_FILE_CAPABILITY, DHT_TEXT_CAPABILITY, HOLD_CAPABILITY, TRANSPORTS, automaticTransport, capsDescriptors, dialDescriptors, type CapsContent, type CapsRecord, type PairingCredentials } from "@ghostly/core";
import { type PaymentRequest, type PaymentAsk, type Payment, type PaymentResult } from "@ghostly/core";
import { presenceSeenAt, GhostLink, type DeliveryMode, fromBase64Url, CarriedTransport, createIdentity, edgeParams, identityFromSeedB64, type PeerPresence, type NativeEndpoint, type NativeTransport, type PairedTransport, type GroupEntryLink, entryParams, pacer } from "@ghostly/core";
import { fileStore } from "../shared/idb";
import { fileBytes } from "../shared/fileBytes";
import type { GroupView, StoredLink } from "../shared/types";
import { receivedPairedReply } from "../shared/replies";
import { meshEdgeIntervals } from "./groups";
import { communityEdgeIntervals } from "./communityEdgePace";
import { keptMeshPeer, meshPeersKeeping } from "./groupEdges";
import { RTT_STEP_MS, TransportLog, resumeHere } from "./transportLog";
import { ResumeTurns } from "./resumeTurns";
import { knockCue, transportCue, transportMark } from "./cues";
import { DEFAULT_HYPERDHT_RELAY } from "../shared/hyperdhtRelay";
import { traceJoin } from "./joinTrace";
import { DEFAULT_IROH_RELAYS, createIrohWebEndpoint, onPublicIrohRelay } from "../platform/irohWeb";
import { RELAY_RETRY_MS, BLOCKED_GROUP_FRAMES, RELAY_HOLD_MS, RELAY_HOLD_RETRY_MS, NATIVE_SLOTS, IROH_WEB_SLOTS, IROH_WEB_OWN_RELAY_SLOTS, CHAT_NATIVE_SLOTS, NATIVE_RETRY_MS, NATIVE_FAILED_MAX_MS, ACTIVE_SLOT_RETRY_MS, NATIVE_HOLD_MS, PAIRED_TAKES_MS, NATIVE_GONE_MS, NATIVE_GONE_CHECK_MS, GONE_TRANSPORT, GROUP_ANCHOR_ANSWER_MS, GROUP_ANCHOR_PASSED_MS, GROUP_ANCHOR_CHECK_MS, RESUME_SPENT_MS, RTT_SAVE_MS, whileChat, type LiveLink, samePresence, STARTUP_QUIET_MS, START_SLICE_MS, RESUMES_AT_ONCE, newLiveLink, PAYMENT_METHODS, testNoEdit, receivedTextDetails } from "./nodeTypes";
import type { GhostlyNode } from "./node";

/**
 * Whether a wait of `wait` set to end at `at` (`now + wait` when it was set) is over at `now`. One ending further off
 * than `wait` was set before the device clock went back: it is over (`waitLeft`, counted from when it began), or it
 * would last the whole step on top. A clock set forward only ends it early, once.
 */
function waitOver(at: number, wait: number, now: number): boolean {
  return waitLeft(at - wait, wait, now) === 0;
}


export class TransportOps {
  readonly node: GhostlyNode;

  constructor(node: GhostlyNode) {
    this.node = node;
  }

  /**
   * Edges of groups whose WebRTC did not connect (`edgeWithoutRtc`): they go on as an app with no WebRTC does, over a
   * native transport, until the member is seen online again after a packet said it was gone (`away`, `edgeRtcPresence`).
   * Not kept: the next start tries WebRTC first again. `held`: it stays native on a return too, until the network changes.
   */
  readonly edgeRtcOff = new Map<string, { away: boolean; held: boolean }>();

  /** Edges put back on WebRTC by a return (`edgeRtcPresence`) since the network last changed: failing again holds them native. */
  readonly edgeRtcRetried = new Set<string>();

  /**
   * Native listeners start one at a time per transport (`ensureNativeEndpoints`): their slots are counted per transport.
   * Not one queue for all: a transport slow to start held every other chat's listeners of every kind behind it.
   */
  readonly nativeQueues = new Map<NativeTransport, Promise<void>>();

  /** Per transport, whether a start is under way, and the starts waiting their turn (`nativeTurn`). */
  readonly nativeTurns = new Map<NativeTransport, { busy: boolean; waiting: { linkId: string; inUse: boolean; go: () => void }[] }>();

  /** Every listener start asked for so far has ended. */
  get nativeQueue(): Promise<void> { return Promise.all(this.nativeQueues.values()).then(() => {}); }

  /** Per chat, how many transport choices it was given (`setChatTransport`): one still settling knows a later one came. */
  readonly transportChoices = new Map<string, number>();
  /**
   * Per chat leaving DHT only: the choice it had before the first pick still waiting for its listener, and how many
   * wait. A later pick read its own `had` from the row the earlier one had already written.
   */
  private readonly leavingDhtOnly = new Map<string, { had: PairedTransport | undefined; waiting: number }>();

  /** Group links: admins read knocks, joiners knock (WISP 902 § Entry link). */
  groupEntryTimer: ReturnType<typeof setInterval> | null = null;

  /** The WebRTC connections of 1:1 chats, kept (with a budget only) until closed: they count against `peerBudget`. */
  readonly chatPeers = new Set<RTCPeerConnection>();

  chatPeer(pc: RTCPeerConnection): RTCPeerConnection {
    if (this.node.options.peerBudget !== undefined) this.chatPeers.add(pc);
    return pc;
  }

  /** The 1:1 chats' connections not closed yet (`close()` fires no event, so this looks at each). */
  openChatPeers(): number {
    for (const pc of this.chatPeers) if (pc.connectionState === "closed") this.chatPeers.delete(pc);
    return this.chatPeers.size;
  }


  async confirmPair({ linkId, code }: { linkId: string; code: string }): Promise<void> {
    const link = this.node.links.get(linkId)?.link;
    if (!link) throw new Error("Peer is offline");
    await link.confirmPair(code);
  }


  pollNow({ linkId }: { linkId: string }): void {
    this.node.links.get(linkId)?.link?.session.pollNow();
  }


  /**
   * DHT only, or back to a live link. Back, it answers once the link has left DHT only: the native listeners start
   * behind it and join the chat as each comes up (`registerEndpoint`). It waited for them before, 10 to 25 s with
   * Iroh's relay or the HyperDHT out of reach, so `chat disconnect --hold 0` blocked that long. A chat waiting for its
   * turn to resume (`ResumeTurns`) starts now: it has no link yet, and was refused until its turn came. Put on DHT
   * only, it starts there: started as it was, it sent its contact a resume offer first, the hold asked for none.
   */
  async setDeliveryMode({ linkId, mode }: { linkId: string; mode: DeliveryMode }): Promise<void> {
    const waiting = this.node.links.get(linkId);
    if (mode === "dht" && waiting && this.resumeTurns.waits(linkId)) {
      // `switchDeliveryMode` saves it; one that did not start (offline) stays as it was.
      const before = waiting.stored.deliveryMode;
      waiting.stored = { ...waiting.stored, deliveryMode: "dht" };
      this.resumeTurns.now(linkId);
      // Started there, it resumes no live session (`resumesAtStart`): no resume window or data link ends its turn, and
      // the chats behind it in line never started. It gives the turn back at once.
      this.resumeTurns.finished(linkId);
      if (!waiting.link) waiting.stored = { ...waiting.stored, deliveryMode: before };
    } else this.resumeTurns.now(linkId);
    await this.switchDeliveryMode(linkId, mode);
  }


  /**
   * `setDeliveryMode`; `native`: back on a live link, wait for a native listener too: the one a choice names, or every
   * one (Automatic on an app with no WebRTC). Not every one for a named choice: HyperDHT chosen waited 10 s for Iroh's
   * listener with its relay out of reach, the chat live on the HyperDHT at 2 s.
   */
  async switchDeliveryMode(linkId: string, mode: DeliveryMode, native?: NativeTransport | "all"): Promise<void> {
    const live = this.node.links.get(linkId);
    if (!live?.stored.profile || !live.link || (mode !== "stream" && mode !== "dht")) throw new Error("Delivery method unavailable.");
    await this.node.storage.patchLink(linkId, { deliveryMode: mode });
    live.stored = { ...live.stored, deliveryMode: mode };
    await live.link.setDeliveryMode(mode);
    if (mode === "stream") {
      const listening = this.node.ensureNativeEndpoints(linkId, false, native === "all" ? undefined : native);
      if (native) await listening;
    }
    this.node.observeTransport(linkId);
    this.node.chatChanged(linkId);
  }


  /**
   * `chosen`: a choice from the chat's Connection menu, a row in its timeline even when it names the transport already
   * set. Left out (the RPC), only a change of transport is: the Fallback switch sends the same preference again, and
   * is neither a row nor a switch intent. On Automatic it sends back the transport Automatic names: only the fallback
   * changes (and with it what Automatic names), and the chat stays on Automatic. A chat waiting for its turn to resume
   * (`ResumeTurns`) starts now, as `setDeliveryMode`.
   */
  async setTransportPreference({ linkId, preferred, fallback }: { linkId: string; preferred: PairedTransport; fallback: boolean }, chosen?: boolean): Promise<void> {
    if (typeof fallback !== "boolean") throw new Error("Transport unavailable");
    // A pick out of DHT only that names a transport, still waiting for its listener (`setChatTransport`): the store
    // names the pick already, while the link runs on what it had until the pick lands and refuses the switch meanwhile.
    // The store took it all the same, and the chat came back with the other Fallback after a restart. Refused here,
    // before anything is written; once the pick lands, the switch is taken. An Automatic pick that waits (an app with no
    // WebRTC waits for every listener) is not: the link takes the switch once the transport Automatic names is up (the
    // HyperDHT), and with none up the check below refuses it, before anything is written too.
    if (this.leavingDhtOnly.has(linkId) && this.node.links.get(linkId)?.stored.preferredTransport !== undefined) throw new Error("Transport unavailable");
    this.resumeTurns.now(linkId);
    const live = this.node.links.get(linkId);
    // The transport the chat chose, its listener down for now (Iroh's relay out of reach): the chat waits for it
    // (WISP 100), and the Fallback switch on it is taken, so another transport may carry the chat meanwhile. Choosing
    // a transport still needs its listener up; one this app does not run at all is refused either way.
    const waited = chosen !== true && live?.stored.preferredTransport === preferred && this.runnableTransports(live).includes(preferred);
    if (!live?.stored.profile || !live.link || (!live.link.availableTransports.includes(preferred) && !waited)) throw new Error("Transport unavailable");
    // What Automatic names with either Fallback (`automaticTransport`): the view the switch read names it with the old
    // one, and may be from before the Iroh endpoint came up (WebRTC, as with Fallback off). Another transport is a choice.
    const available = live.link.availableTransports;
    if (chosen === undefined && live.stored.preferredTransport === undefined && [true, false].some(f => preferred === automaticTransport(available, f))) {
      await this.node.storage.patchLink(linkId, { transportFallback: fallback });
      live.stored = { ...live.stored, transportFallback: fallback }; this.node.chatChanged(linkId);
      await live.link.setTransportPreference(automaticTransport(available, fallback), fallback, true, false);
      this.node.capsChanged(linkId);
      return;
    }
    chosen ??= live.stored.preferredTransport !== preferred;
    const patch = { preferredTransport: preferred, transportFallback: fallback };
    await this.node.storage.patchLink(linkId, patch);
    live.stored = { ...live.stored, ...patch }; this.node.chatChanged(linkId);
    const log = chosen ? this.transportLogOf(live) : undefined;
    if (log?.chose("you", preferred, Date.now())) this.saveTransportLog(live, log);
    // Not a choice (the Fallback switch): no switch intent on the wire either, or it could beat the contact's.
    await live.link.setTransportPreference(preferred, fallback, false, chosen);
    // The capability record names the chat's choice, for a contact with no session to hear it on.
    this.node.capsChanged(linkId);
  }


  /**
   * One chat's connection, chosen from its menu: a transport both sides can use (it overrides the app's rule for
   * this chat, and is remembered for the next reconnect), `auto` to go back to the app's rule, or `dht` for DHT only
   * (WISP 400: it travels as the DHT envelope's mode; either side choosing it keeps both off the live link). Choosing
   * anything else while on DHT only leaves it first. Fallback stays as it was. A live session moves over without
   * reconnecting; if the new transport fails, it stays where it was.
   *
   * The last choice wins: one still waiting for its listener when a later one comes stops there, the chat as the later
   * one left it (as that one is recorded, so it stays after a restart). It ended on the earlier one, with nothing
   * said, the later one already answered (Automatic 3 s after HyperDHT, Iroh's relay out of reach: bug hunt, 2026-11-17).
   */
  async setChatTransport({ linkId, transport }: { linkId: string; transport: PairedTransport | "auto" | "dht" }): Promise<void> {
    if (transport !== "auto" && transport !== "dht" && !TRANSPORTS.includes(transport)) throw new Error("Transport unavailable");
    // Waiting for its turn to resume (`ResumeTurns`): chosen for, it is wanted now, and starts (DHT only: as
    // `setDeliveryMode` starts it, there).
    if (transport !== "dht") this.resumeTurns.now(linkId);
    const live = this.node.links.get(linkId);
    const choice = (this.transportChoices.get(linkId) ?? 0) + 1;
    this.transportChoices.set(linkId, choice);
    if (transport === "dht") { await this.node.setDeliveryMode({ linkId, mode: "dht" }); return; }
    if (live?.stored.deliveryMode === "dht") {
      // The choice is recorded first, so the line that says the chat left DHT only names it. The native adapters
      // were released with DHT only: the preference reaches the link once they are back. Only a choice that names one
      // waits, for that one's listener alone: WebRTC, or Automatic on an app with WebRTC, goes live without them, and
      // waiting kept the web's Connection panel greyed out 24 to 44 s with Iroh's relay out of reach, the chat live
      // again in a second.
      const leaving = this.leavingDhtOnly.get(linkId) ?? { had: live.stored.preferredTransport, waiting: 0 };
      leaving.waiting++;
      this.leavingDhtOnly.set(linkId, leaving);
      const since = Date.now();
      let applied = false;
      try {
        const preferredTransport = transport === "auto" ? undefined : transport, had = leaving.had;
        const native = transport === "auto" ? (live.link?.availableTransports.includes("webrtc/1") ? undefined : "all")
          : transport === "webrtc/1" ? undefined : transport;
        live.stored = { ...live.stored, preferredTransport };
        await this.node.storage.patchLink(linkId, { preferredTransport });
        await this.switchDeliveryMode(linkId, "stream", native);
        if (this.transportChoices.get(linkId) !== choice) {
          // Put back on DHT only meanwhile: this choice is not where the chat is, as it said before (a hold made then,
          // `chat disconnect --hold`, stays). Refused, it is not kept either: left recorded, the chat said it was chosen
          // while its link ran on Automatic, and the next start applied it once the chat left DHT only.
          const now = this.node.links.get(linkId);
          if (now?.stored.deliveryMode !== "dht") return;
          if (now.stored.preferredTransport === preferredTransport && preferredTransport !== had) {
            now.stored = { ...now.stored, preferredTransport: had };
            await this.node.storage.patchLink(linkId, { preferredTransport: had });
            this.node.chatChanged(linkId);
          }
          throw new Error("Transport unavailable");
        }
        // Its listener failed to start (Iroh's relay out of reach): the choice is refused below, so the chat keeps the
        // one it had. Left recorded, the chat said it was chosen while its link ran on the other, and nothing applied it
        // once the listener came back, until the next start did.
        const now = this.node.links.get(linkId);
        if (preferredTransport && now && !now.link?.availableTransports.includes(preferredTransport)) {
          now.stored = { ...now.stored, preferredTransport: had };
          await this.node.storage.patchLink(linkId, { preferredTransport: had });
          this.node.chatChanged(linkId);
          // Said as its listener failed ("Iroh relay unreachable", which the apps say with its next step): "Transport
          // unavailable" read in English in every language, with nothing to do about it.
          throw new Error(now.transportErrors?.[preferredTransport] ?? "Transport unavailable");
        }
        applied = true;
      } finally {
        if (!applied && transport !== "auto") this.pickNotApplied(linkId, transport, leaving.had, since);
        if (--leaving.waiting === 0 && this.leavingDhtOnly.get(linkId) === leaving) this.leavingDhtOnly.delete(linkId);
      }
    } else if (transport !== "auto" && transport !== "webrtc/1" && live?.link && !live.link.availableTransports.includes(transport)
      && transport in this.nativeFactories) {
      // Just started (it waited its turn): its listeners come up behind it, HyperDHT's in 1 to 6 s. The one it names
      // was not there yet, and the choice was refused. Chosen for, the chat is in use: its start goes before every
      // other chat's in the transport's queue, which waited for each one's (83 s with 12 chats, HyperDHT out of reach).
      await this.node.ensureNativeEndpoints(linkId, true, transport);
      if (this.transportChoices.get(linkId) !== choice) return;
    }
    // A choice that lands is the one a pick out of DHT only made later puts back, not what the chat had before an
    // earlier pick that still waits.
    this.leavingDhtOnly.delete(linkId);
    if (transport !== "auto") {
      // A choice on the wire too; out of DHT only, the log leaves the row to the one that says so (it names it).
      await this.node.setTransportPreference({ linkId, preferred: transport, fallback: live?.stored.transportFallback ?? true }, true);
      return;
    }
    if (!live?.stored.profile || !live.link) throw new Error("Transport unavailable");
    const patch = { preferredTransport: undefined, transportFallback: undefined };
    await this.node.storage.patchLink(linkId, patch);
    live.stored = { ...live.stored, ...patch }; this.node.chatChanged(linkId);
    const log = this.transportLogOf(live);
    if (log?.chose("you", "automatic", Date.now())) this.saveTransportLog(live, log);
    // The app's rule (`automaticTransport`): Iroh first where it runs, then WebRTC, then HyperDHT; fallback on.
    await live.link.setTransportPreference(automaticTransport(live.link.availableTransports), true, true);
    this.node.capsChanged(linkId);
  }


  /**
   * A group's transport, chosen on this device (WISP 902 § Transports): Iroh or HyperDHT runs that one alone on the
   * group's edges, with no WebRTC, and each edge's `_tr` says so; WebRTC says `["webrtc/1"]`; `auto` is the rule every
   * edge had before. A member that chose otherwise, or whose app has no WebRTC, is met on a native transport, as
   * before. Each of the group's edges starts again on it (no goodbye); its entry sessions keep the rule.
   */
  async setGroupTransport({ groupId, transport }: { groupId: string; transport: PairedTransport | "auto" }): Promise<void> {
    if (!this.node.groups.view(groupId)) throw new Error("Group not found");
    const runs = transport === "webrtc/1" ? this.node["contactRtc"]() : transport !== "auto" && TRANSPORTS.includes(transport) && transport in this.nativeFactories;
    if (transport !== "auto" && !runs) throw new Error("Transport unavailable");
    if ((this.node.settings.groupTransports?.[groupId] ?? "auto") === transport) return;
    const { [groupId]: _, ...others } = this.node.settings.groupTransports ?? {};
    const next = transport === "auto" ? others : { ...others, [groupId]: transport };
    this.node.settings = { ...this.node.settings, groupTransports: next };
    if (!Object.keys(next).length) delete this.node.settings.groupTransports;
    await this.node.storage.putSettings(this.node.settings);
    const edges = [...this.node.links.ofGroup(groupId)].filter(live => !live.stored.groupEntry);
    await Promise.all(edges.filter(live => live.link).map(live => this.restartEdge(live.stored.id)));
    for (const live of edges) this.node.chatChanged(live.stored.id);
    this.node.groupChanged(groupId);
  }


  /** The chat's connection story, for paired chats (not group edges). */
  /**
   * The chat's ratchet (WISP 4xx), made once per chat: its keys are read from the chat's row when used (each start of
   * the link has credentials of its own), so a contact pinned later is the one it seals to. Saved in the row as
   * `ratchetState`, which no backup or handoff takes along.
   */
  ratchetOf(linkId: string, live: LiveLink, credentials: PairingCredentials): RatchetBox {
    return live.ratchet ??= new RatchetBox(() => ({
      seed: fromBase64Url(live.stored.participationSeed ?? credentials.seedB64), self: identityFromSeedB64(live.stored.participationSeed ?? credentials.seedB64).pubKeyZ32,
      peer: live.stored.pairedPeerKey ?? credentials.peerKey!,
      rendezvous: [identityFromSeedB64(live.stored.seedB64).pubKeyZ32, live.stored.peerPubKeyZ32], secret: fromBase64Url(live.stored.encKeyB64),
    }), live.stored.ratchetState ?? emptyRatchetState(), async state => {
      await this.node.storage.patchLink(linkId, { ratchetState: state });
      live.stored = { ...live.stored, ratchetState: state };
    });
  }

  transportLogOf(live: LiveLink): TransportLog | undefined {
    if (!live.stored.profile || live.stored.group) return undefined;
    if (live.transportLog) return live.transportLog;
    const log = live.transportLog = new TransportLog(live.stored.transportLog, live.stored.transportHistory);
    // Rows an older release stored by its rules (every restart and reconnect): kept by today's, messages untouched.
    if (log.compacted) this.saveTransportLog(live, log);
    return log;
  }


  /** Looks at the chat's link and adds a line to its story when the transport changed. */
  observeTransport(linkId: string): void {
    const live = this.node.links.get(linkId), log = live && this.transportLogOf(live);
    if (!live || !log || !live.link || this.node.shuttingDown) return;
    const pairing = live.pairing, mark = transportMark(log.entries, log.history);
    const changed = log.observe({
      live: live.dataLink === "open" && pairing?.status === "ready" && !!pairing.transport && live.link.isDataLinkOpen,
      transport: pairing?.transport,
      relayed: !!pairing?.transport && live.link.relayedTransports.includes(pairing.transport),
      text: this.node.deviceOps.holdingFor(live) ? "hold" : live.link.textDelivery,
      dhtOnly: live.stored.deliveryMode === "dht",
      peerDhtOnly: live.link.dhtDelivery?.peerMode === "dht",
      preferred: live.stored.preferredTransport,
      transitionError: pairing?.transitionError,
      transitionTarget: pairing?.transitionTarget,
      error: pairing?.status === "error" ? pairing.error : undefined,
      waiting: live.link.transportWait,
    }, Date.now());
    if (!changed) return;
    this.saveTransportLog(live, log);
    const cue = transportCue(mark, log.entries, log.history);
    if (cue) this.node.cueFeedback(cue, linkId);
  }


  /** `toDisk: false` shows the story and leaves the disk as it is; `relaxed`: written with no disk sync of its own. */
  saveTransportLog(live: LiveLink, log: TransportLog, { toDisk = true, relaxed = false } = {}): void {
    const transportLog = log.entries.map(e => ({ ...e })), transportHistory = log.history.map(e => ({ ...e }));
    live.stored = { ...live.stored, transportLog, transportHistory };
    if (toDisk) {
      live.rttUnsaved = false;
      void this.node.storage.patchLink(live.stored.id, { transportLog, transportHistory }, relaxed).catch(() => {});
    }
    // The chat's own story: its view alone is built again.
    this.node.chatChanged(live.stored.id);
  }


  /**
   * A transport picked out of DHT only did not apply (`setChatTransport`: refused, or another choice came first): the
   * line it wrote as the chat left DHT only names what the chat kept (`had`), unless the chat is set to it after all.
   */
  private pickNotApplied(linkId: string, transport: PairedTransport, had: PairedTransport | undefined, since: number): void {
    const live = this.node.links.get(linkId), log = live && this.transportLogOf(live);
    if (!live || !log || live.stored.preferredTransport === transport) return;
    if (log.notApplied(transport, had, since)) this.saveTransportLog(live, log);
  }


  /** A round trip measured on the chat's transport: in the view at once, on disk at most every `RTT_SAVE_MS`. */
  noteRtt(live: LiveLink, ms: number): void {
    // A pong comes every few seconds on every live chat: one that shows about the same round trip posts no state, and
    // one that moved builds only its chat's view (a group's edge: its group's).
    const moved = live.rttPosted === undefined || Math.abs(live.rttPosted - ms) >= RTT_STEP_MS;
    const log = this.transportLogOf(live);
    if (!log) { if (moved) this.node.chatChanged(live.stored.id); return; }
    const changed = log.rtt(ms);
    if (changed) live.rttUnsaved = true;
    const now = Date.now();
    // A save dated after now was taken before the device clock went back: long ago, so the step stops no save.
    if (live.rttUnsaved && (live.rttSavedAt === undefined || sinceRepeat(live.rttSavedAt, now) >= RTT_SAVE_MS)) {
      live.rttSavedAt = now;
      this.saveTransportLog(live, log, { relaxed: true });
    } else if (changed) this.saveTransportLog(live, log, { toDisk: false });
    else if (moved) this.node.chatChanged(live.stored.id);
  }


  async connect({ linkId }: { linkId: string }): Promise<void> {
    this.resumeTurns.now(linkId);
    const link = this.node.links.get(linkId)?.link;
    if (!link) throw new Error("You are offline. Go online before reconnecting.");
    const live = this.node.links.get(linkId)!, native = this.node.ensureNativeEndpoints(linkId);
    // It dials at once where WebRTC can carry the chat, and each native listener joins the dial as it comes up
    // (`registerEndpoint`): waiting for them all first cost 10 s a reconnect with Iroh's relay out of reach. A chat that
    // goes live only natively, or is set to a native transport with Fallback off, has nothing to dial until they are up.
    const { preferredTransport: preferred, transportFallback: fallback } = live.stored;
    if (this.reachedOnlyNatively(live) || (fallback === false && preferred && preferred !== "webrtc/1")) await native;
    await link.connect();
  }


  disconnect({ linkId }: { linkId: string }): void {
    this.node.links.get(linkId)?.link?.disconnect();
  }


  /**
   * A call's signaling: read the contact's record fast, for its `_call`. A compatibility chat's only: a paired chat's
   * signals go only over its live session (WISP 601), so a read finds nothing for the call, and its data link keeps
   * its own fast reads (an offer's look would be cut short by a call's `fast: false`).
   */
  setFastPoll({ linkId, fast }: { linkId: string; fast: boolean }): void {
    const live = this.node.links.get(linkId);
    if (live?.stored.profile) return;
    live?.link?.session.setFastPoll(fast);
  }


  async closeGroupLink(linkId: string): Promise<void> {
    const live = this.node.links.get(linkId);
    if (!live?.stored.group) return;
    this.node.links.delete(linkId);
    if (!live.stored.groupEntry) this.node.stateSnapshot.changedGroups.add(live.stored.group);
    this.edgeRtcOff.delete(linkId);
    this.edgeRtcRetried.delete(linkId);
    this.node.deviceOps.groupWakeReceived.delete(linkId);
    this.node.groupOps.quietEdges.delete(linkId);
    // Its native slot, if it held one, is free: a group link waiting for one tries at the next tick.
    this.groupNativeWaiting.delete(linkId);
    this.nativeFailed.delete(linkId);
    this.anchorPassedOver.delete(linkId);
    this.groupNativeRetryAt = 0;
    // A member who held the subscription and is no longer in the group (removed, or I left): the app replaces it.
    // An edge a group on hubs no longer keeps is still a member's: nothing to replace.
    // An edge a group on hubs no longer keeps is still a member's: it is remembered as holding the subscription, which
    // is replaced once that member leaves the roster (`groupMembersChanged`).
    if (live.stored.wakeToken && this.node.deviceOps.meshEdge(live.stored)) {
      const group = live.stored.group, peer = live.stored.groupPeer!;
      if (!this.node.membership(group)?.members.has(peer)) void this.node.rotateWake().then(() => this.node.metaChanged());
      else if (this.node.settings.wake && !this.node.settings.wakeHeldBy?.[group]?.includes(peer)) {
        this.node.settings = { ...this.node.settings, wakeHeldBy: { ...this.node.settings.wakeHeldBy, [group]: [...this.node.settings.wakeHeldBy?.[group] ?? [], peer] } };
        await this.node.storage.putSettings(this.node.settings);
      }
    }
    // An entry session is over once the admission is (or was given up): nobody waits on it, so it goes
    // without a last packet saying so, which would only spend two of the relays' requests at a busy moment.
    live.carried?.stop();
    await live.link?.stop(!live.stored.groupEntry); await live.caps?.stop();
    await this.node.storage.deleteLink(linkId);
  }


  /**
   * An edge's session opened or ended: kept, so that an app starting again knows which edges were live when it quit
   * (`edgeLive`, `resume`). Nothing is written while the app shuts down: an edge live then was live when it quit.
   *
   * Each session's start is kept, the first one of a run too: an edge live when the app quit is still marked live as
   * it starts again, and its next session used to leave the start of the one before. An offer from between the two
   * then passed the floor after the next restart (`resumeFloor`): the member had put it on the relays for the session
   * that came up, a relay missed its clearing, and the returning app answered it and waited 40 s for an attempt the
   * member had given up (2026-10-03).
   */
  noteEdgeLive(linkId: string, up: boolean): void {
    const live = this.node.links.get(linkId);
    if (!live || this.node.shuttingDown || (up ? live.edgeSessionNoted : !live.stored.edgeLive)) return;
    live.edgeSessionNoted = up;
    const since = up ? Date.now() : undefined;
    live.stored = { ...live.stored, edgeLive: up || undefined, edgeLiveSince: since };
    void this.node.storage.patchLink(linkId, { edgeLive: up || undefined, edgeLiveSince: since }).catch(() => {});
  }


  /** The edge of a group toward one member: a paired link pinned to that member's key, carrying group frames and nothing else. */
  async openEdge(state: { id: string; seedB64: string }, peer: string, expectPeer = false): Promise<string> {
    const me = identityFromSeedB64(state.seedB64);
    const params = edgeParams(state.id, me.seed, me.pubKeyZ32, peer);
    const id = identityFromSeedB64(params.seedB64).pubKeyZ32.slice(0, 16);
    if (this.node.links.has(id)) return id;
    const stored: StoredLink = { id, ...params, participationSeed: state.seedB64, pairedPeerKey: peer, requireSignedSignals: true,
      peerTrust: { version: 1, verifiedKey: peer }, group: state.id, groupPeer: peer, createdAt: Date.now() };
    this.node.links.set(id, newLiveLink(stored, 0));
    try { await this.node.storage.putLink(stored); }
    catch (error) { this.node.links.delete(id); throw error; }
    if (this.node.networkOn) this.node.startLink(id);
    // A member a hub just let in, or the hub that let it in: nothing reaches it until this edge is up.
    if (expectPeer) this.node.links.get(id)?.link?.expectPeer(true);
    return id;
  }


  /**
   * An entry session of a group's link: a paired link derived like an edge, from the entry key and
   * the joiner's member key, pinned to the other one in advance. It carries the admission and nothing else.
   */
  async openEntry(link: GroupEntryLink, role: "host" | "guest", seedB64: string, peer: string): Promise<string> {
    const me = identityFromSeedB64(seedB64);
    const params = entryParams(link, me.seed, me.pubKeyZ32, peer);
    const id = identityFromSeedB64(params.seedB64).pubKeyZ32.slice(0, 16);
    if (this.node.links.has(id)) return id;
    const stored: StoredLink = { id, ...params, participationSeed: seedB64, pairedPeerKey: peer, requireSignedSignals: true,
      peerTrust: { version: 1, verifiedKey: peer }, group: link.g, groupPeer: peer, groupEntry: role, createdAt: Date.now() };
    this.node.links.set(id, newLiveLink(stored, 0));
    try { await this.node.storage.putLink(stored); }
    catch (error) { this.node.links.delete(id); throw error; }
    if (this.node.networkOn) this.node.startLink(id);
    // The other side is due any moment (the admin's app answers a knock in seconds): look fast meanwhile.
    this.node.links.get(id)?.link?.expectPeer();
    return id;
  }


  startGroupEntries(): void {
    if (this.groupEntryTimer || this.node.shuttingDown || this.node.options.deferGroups) return;
    this.groupEntryTimer = setInterval(() => { void this.node.groups.tick().catch(() => {}); this.node.retryNative(); }, 1_000);
  }

  stopGroupEntries(): void {
    if (this.groupEntryTimer) clearInterval(this.groupEntryTimer);
    this.groupEntryTimer = null;
  }


  startEdge(linkId: string): void {
    const live = this.node.links.get(linkId);
    if (!live || live.link || this.node.options.deferGroups || (!live.stored.groupEntry && this.node.deferredGroups.has(live.stored.group!))) return;
    const { stored } = live;
    const group = stored.group!, peer = stored.groupPeer!, entry = !!stored.groupEntry;
    const role = stored.groupEntry ?? "edge";
    // A private group's edge to someone out of its roster (a member removed while away, kept to tell it so:
    // `StoredGroup.farewells`) carries the group's own frames only, which `Groups` answers: no payment, no note about
    // one, no reaction said again, no way to wake this app.
    const member = () => entry || this.node.groups.isCommunityGroup(group) || this.node.groups.inRoster(group, peer);
    // An edge's change is its group's. Closed (`closeGroupLink`), the edge is out of `links` before its link stops: what
    // the link says as it stops, taken for a chat no longer here, built every group's view again.
    const changed = () => { if (this.node.links.has(linkId)) this.node.chatChanged(linkId); else this.node.groupChanged(group); };
    let seen = false;
    // The member's packet when it last said its name over the edge: a closed edge takes the name of a newer one only.
    let nickPacketAt: number | undefined;
    // Native where one side has no WebRTC (WISP 902 § Transports): an edge back after a restart resumes on a native transport both run.
    const native = this.node["keepsGroupNative"](stored);
    // A transport chosen for the group (`setGroupTransport`): that one, with no WebRTC.
    const natives = this.groupNatives(stored), chosen = this.groupChoice(stored);
    const resumeOn: PairedTransport | undefined = native
      ? TRANSPORTS.find(t => t !== "webrtc/1" && natives.includes(t) && !!stored.peerTransports?.includes(t)) : "webrtc/1";
    live.pairing = { status: "connecting" };
    live.edgeStartedAt = Date.now();
    // A private group's edge signals through members that reach both ends, beside the relays (WISP 902 § Signaling through members).
    live.carried?.stop();
    live.carried = entry || this.node.groups.isCommunityGroup(group) ? undefined : new CarriedTransport(this.node.groupTransport, live.myPubKeyZ32, stored.peerPubKeyZ32, {
      carry: payload => this.node.groups.carrySignal(group, peer, payload),
      canCarry: () => this.node.groups.canCarrySignal(group, peer),
      open: () => !!live.link?.isDataLinkOpen,
      look: () => live.link?.look(),
      direct: payload => this.node.groups.directSignal(group, peer, linkId, payload),
      // Started again (`restartEdge`): its packets are dated past the last one the edge signed before.
      after: live.carried?.lastDated(),
    });
    const waiting = live.carried && this.node.groups.takeSignal(group, peer);
    if (waiting) live.carried!.accept(waiting);
    live.link = new GhostLink({
      ownRecords: true,
      // An edge carries payments with its member (WISP 902 § Payments), as a chat does; an entry session does not.
      paymentMethods: entry ? { cashu: false, lightning: false, arkade: false, usdt: false, bark: false, bitcoin: false, fedimint: false, spark: false } : stored.paymentMethods,
      arkPaymentsSupport: !entry,
      usdtPaymentsSupport: !entry,
      barkPaymentsSupport: !entry,
      // An edge carries the bytes of the group's files between its two members (WISP 503); an entry session does not.
      largeFilesSupport: !entry,
      binaryFilesSupport: !entry,
      params: stored,
      rtcAvailable: this.node["contactRtc"]() && !this.edgeRtcOff.has(linkId) && !this.groupNativeChoice(stored),
      // Live when this app last ran: the member likely watches for this app to come back, and is dialled at once,
      // whichever end's turn it is, rather than left to its offer and a read at the background pace (WISP 100).
      // WebRTC, unless one side has none: then the native transport both run.
      resume: !entry && stored.edgeLive ? resumeOn : undefined,
      // How the member's app said to dial it, where one side has no WebRTC (`_tr`, `onPacketTransports`).
      native: { peerDescriptors: stored.peerDescriptors, peerTransports: stored.peerTransports, peerFallback: stored.peerFallback, automatic: true },
      packetTransports: !this.node.options.webrtcGroupLinks,
      // It ran a native endpoint on this link in some run (its seed is kept), so it said a `_tr` there: it says what it
      // runs now, WebRTC alone too, and the member's app stops dialling what an earlier run said. So does an edge of a
      // group whose transport this device chose: WebRTC chosen says `["webrtc/1"]` from its first packet.
      packetTransportsSaid: (!!stored.transportSeeds && Object.keys(stored.transportSeeds).length > 0) || !!chosen,
      // An offer from before that session began is not answered after a restart (a relay that missed its clearing).
      resumeFloor: !entry && stored.edgeLive ? stored.edgeLiveSince : undefined,
      // Pinned in advance to the member the roster names: there is nothing to trust on first use.
      pairing: { credentials: { seedB64: stored.participationSeed!, peerKey: peer, requireSignedSignals: true, verifiedPeerKey: peer },
        pinPeer: async key => { if (key !== peer) throw new Error("Not the member this edge belongs to"); }, trustOnFirstUse: false },
      transport: live.carried ?? this.node.groupTransport,
      nick: !entry && this.node.groupOps.quietEdge(stored) ? undefined : this.node.sharedNick,
      // A private group's edges look at Pkarr more slowly as it grows: one edge per member (WISP 902 § Cost per member). A
      // community's connected edges, as this app holds more of them there: a hub's, one per member it carries.
      pollIntervals: entry ? this.node.pollIntervals
        : this.node.groups.isCommunityGroup(group) ? communityEdgeIntervals(this.node.pollIntervals, () => this.node.groupOps.groupEdges(group).size)
        : meshEdgeIntervals(this.node.pollIntervals, () => this.node.groups.meshSize(group)),
      // A member never seen is awaited from when the edge was made, as a chat's contact is: from each start, every edge
      // to a member away for a day was read every 4 s for ten minutes of every start, as an invite just sent.
      madeAt: stored.createdAt,
      autoConnect: true,
      // An entry session carries one admission and closes. The member's side always dials (the joiner's key is
      // drawn so), and the joiner's packet is already there: its offer goes in its first packet.
      ...(entry ? { oneShot: true, firstPublish: stored.groupEntry === "host" ? "after-first-poll" as const : "at-start" as const } : {}),
      createPeerConnection: () => this.contactPeerConnection(),
      localFetch: this.node.localFetch,
      getServices: () => [{ id: "chat", type: "chat" }],
      getHostedHttpService: () => undefined,
      groupsSupport: true,
      events: {
        // An entry session carries the admission frames a contact chat would; an edge, the group's own, and what the group sees of payments.
        onGroupFrame: frame => entry ? this.node.groups.handleContactFrame(linkId, frame)
          : !member() ? this.node.groups.handleEdgeFrame(group, peer, frame)
          : (frame as { t?: unknown }).t === "group-pay" ? this.node.groupPayments.receive(group, peer, frame)
          : (frame as { t?: unknown }).t === GROUP_WAKE_FRAME ? this.node.receiveGroupWake(linkId, frame as Record<string, unknown>)
          : this.node.groups.handleEdgeFrame(group, peer, frame),
        onGroupsSupport: supported => {
          if (supported) traceJoin(group, "link.ready", { role });
          if (!entry) this.noteEdgeLive(linkId, supported);
          if (supported) live.carried?.linkReady();
          if (supported) {
            if (entry) this.node.groups.entryReady(group, linkId, peer);
            else if (!member()) this.node.groups.edgeReady(group, peer, linkId);
            else {
              this.node.groups.edgeReady(group, peer, linkId); void this.node.groupPayments.edgeReady(group, linkId).catch(() => {});
              if (!this.node.groups.isCommunityGroup(group)) void this.node.resendGroupReactions(group, linkId).catch(() => {});
              // Live again: the next mention while it is away may wake it at once; and it learns how to wake me.
              this.node.deviceOps.groupWakeLimiter.reset(peer);
              void this.node.shareGroupWake(linkId).catch(() => {});
            }
          }
          // The edge's own change: its group's view alone is built again (`pushedState`), not every chat's and group's.
          changed();
        },
        // The member's packet says what its app runs here: one with no WebRTC is reached over a native transport, and
        // this side starts its endpoints for it (and says how to dial them in its own packet). Kept for the next start.
        onPacketTransports: (peerTransports, peerDescriptors) => {
          const patch = { peerTransports, peerDescriptors, peerFallback: true };
          live.stored = { ...live.stored, ...patch };
          live.peerSaidAt = Date.now();
          void this.node.storage.patchLink(linkId, patch).catch(() => {});
          // It holds a listener here: this edge is one the member keeps, which this side answers (`chosenByPeer`).
          if (this.chosenByPeer(live)) this.anchorPassedOver.delete(linkId);
          if (this.node["keepsGroupNative"](live.stored)) void this.node.ensureNativeEndpoints(linkId);
          // It has WebRTC (again): this link waits for no native slot any more.
          else if (this.groupNativeWaiting.delete(linkId)) changed();
        },
        // The member's app publishes no `_tr` (any more): what an earlier packet said is not kept for the next start,
        // or an app that said it had no WebRTC once (its attempt failed, `edgeWithoutRtc` there) would stay so here.
        onPacketTransportsGone: () => {
          const patch = { peerTransports: undefined, peerDescriptors: undefined, peerFallback: undefined };
          live.stored = { ...live.stored, ...patch };
          live.peerSaidAt = undefined;
          void this.node.storage.patchLink(linkId, patch).catch(() => {});
          if (!this.node["keepsGroupNative"](live.stored)) this.groupNativeWaiting.delete(linkId);
          changed();
        },
        ...(entry ? {} : {
          onPaymentRequest: (request: PaymentRequest) => member() ? this.node.desk.onPaymentRequest(linkId, request) : undefined,
          onPaymentAsk: (ask: PaymentAsk) => member() ? this.node.desk.onPaymentAsk(linkId, ask) : undefined,
          onPayment: (payment: Payment) => member() ? this.node.desk.onPayment(linkId, payment) : undefined,
          onPaymentResult: (result: PaymentResult) => member() ? this.node.desk.onPaymentResult(linkId, result) : undefined,
          // The member says its name on every session over the edge, and an empty one when it removed it.
          onPeerNick: (nick: string | null) => { nickPacketAt = live.presence.lastPacketAt; this.node.groups.edgeNick(group, peer, nick ?? undefined); },
          // A group file's bytes (WISP 503): they belong to the group's message, never to the edge as a chat.
          onFilesFrame: (frame: Record<string, unknown>) => member() ? this.node.groups.filesFrame(group, peer, linkId, frame) : undefined,
          onFilesSession: (open: boolean) => this.node.groups.fileSession(group, peer, linkId, open),
        }),
        onPresence: presence => {
          if (presence.online && !seen) { seen = true; traceJoin(group, "link.presence", { role }); }
          if (presence.lastPacketAt !== live.presence.lastPacketAt) traceJoin(group, "link.packet", { role, packetAt: presence.lastPacketAt });
          const same = samePresence(live.presence, presence);
          live.presence = presence;
          // An open edge's name comes from `onPeerNick`. A closed one keeps the last name: an edge going down says no
          // name, and taking that would drop the member's name and set it again on every drop and reopen. Nor the name of a
          // packet from before the one the member last said its name over the edge on: closing, the edge falls back to it,
          // and a member who renamed and then left was named by the old name again for good.
          if (!entry && presence.nick && !live.link?.isDataLinkOpen && (nickPacketAt === undefined || presence.lastPacketAt > nickPacketAt)) this.node.groups.edgeNick(group, peer, presence.nick);
          if (!entry) this.edgeRtcPresence(linkId, presence);
          // Every member's packet, read again at each of its republishes: only its own group's view is built again.
          if (!same) changed(); },
        onPairingState: state => { live.pairing = state; changed(); },
        onDirectEvidence: evidence => {
          this.node.directPath.note(peer, evidence);
          if (evidence !== "open" && evidence !== "closed") void this.edgeWithoutRtc(linkId);
        },
        // WebRTC here refused every answer to the edge's offers, through the pauses after them: the next offer would
        // wait minutes of backoff while the member is there. The edge goes on over a native transport for this run, as
        // one whose WebRTC connected nothing does.
        onAnswersRefused: () => { void this.edgeWithoutRtc(linkId); },
        // This side's offer was answered and connected nothing in a few seconds (`RACE_ANSWERED_MS`): there is no direct
        // path, as a chat's race takes it. Waiting for ICE to give up (15 s in Chromium, the attempt's 90 s where it never
        // says `failed`) held a member behind a VPN, and its group messages, that long, where its chats went on over Iroh's
        // relay in seconds (2026-10-16). Not evidence about this device's network (`directPath`): the member's may block.
        onRtcStalled: () => { void this.edgeWithoutRtc(linkId); },
        onDataLinkState: state => {
          traceJoin(group, `link.${state}`, { role });
          // The last moment the member was reachable on it: when it opens, and when it stops being open.
          if (state === "open" || live.dataLink === "open") live.lastSyncAt = Date.now();
          if (state === "open" && !entry) this.node.groups.edgeOpen(group, peer);
          // Answered: the group may keep this edge again (`groupAnchorsAnswered`).
          if (state === "open") this.anchorPassedOver.delete(linkId);
          // Live over a native transport after WebRTC failed: the member is reachable and WebRTC is not. A return no
          // longer says the failure was its app going (`edgeRtcPresence`).
          if (state === "open") { const off = this.edgeRtcOff.get(linkId); if (off) off.held = true; }
          // Payments with this member that did not get through go again, never twice.
          if (state === "open" && !entry && member()) void this.node.desk.replay(linkId).catch(() => {});
          live.dataLink = state;
          // The joiner closed its side on the welcome: the session goes now. Left to itself, it would dial
          // the joiner again (its packet still looks online), spending an offer and fast polls on nobody.
          if (entry && state !== "open" && live.entryDone) void this.node.closeGroupLink(linkId).catch(() => {});
          if (state !== "open" && live.pairing?.status !== "error") live.pairing = { status: "connecting" };
          changed();
        },
        // Said on every read: the pages hear only of a change.
        onStatus: status => { if (status !== live.status) { live.status = status; changed(); } },
        onDiscoveryError: error => { if ((error ?? undefined) !== live.discoveryError) { live.discoveryError = error ?? undefined; changed(); } },
      },
    });
    traceJoin(group, "link.start", { role });
    live.link.start();
    if (!entry) changed();
    if (native) void this.node.ensureNativeEndpoints(linkId);
  }


  /** What this device chose for the group of an edge (`setGroupTransport`); undefined on Automatic, and for an entry session. */
  groupChoice(stored: StoredLink): PairedTransport | undefined {
    return stored.group && !stored.groupEntry ? this.node.settings.groupTransports?.[stored.group] : undefined;
  }

  /** The native transport chosen for the group of an edge, where this app runs it. */
  groupNativeChoice(stored: StoredLink): NativeTransport | undefined {
    const chosen = this.groupChoice(stored);
    return chosen && chosen !== "webrtc/1" && chosen in this.nativeFactories ? chosen : undefined;
  }


  /**
   * The native transports a group's link may listen on (WISP 902 § Transports): every one this app runs, or the one
   * chosen for its group. A member whose `_tr` lists neither WebRTC nor that one (it chose another, or its app runs only
   * that other) is met on its own too: the two would have nothing in common.
   */
  groupNatives(stored: StoredLink): NativeTransport[] {
    const all = Object.keys(this.nativeFactories) as NativeTransport[], chosen = this.groupNativeChoice(stored);
    if (!chosen) return all;
    const theirs = stored.peerTransports;
    return theirs && !theirs.includes("webrtc/1") && !theirs.includes(chosen) ? all.filter(t => t === chosen || theirs.includes(t)) : [chosen];
  }


  /**
   * An edge's WebRTC attempt exchanged both descriptions and connected nothing, or found no candidate at all
   * (`DirectEvidence`): a network that lets no direct connection through (a VPN, a firewall, on either side). WebRTC is
   * all an edge between two apps that have it runs, and there is no TURN server unless someone set one, so the edge
   * never went live, and the member stayed unreachable for as long as that network lasted. The edge starts again as on an
   * app with no WebRTC (WISP 902 § Transports): it runs its native endpoints and says so in its packet (`_tr`, with no
   * `webrtc/1`), the member's app starts its own for it as it does for a Linux Desktop, and the two meet over Iroh
   * through its relay. Until the member comes back (`edgeRtcPresence`), or for this run of the app.
   * An entry session of a group's link too: there, the admin's packet was seen and the session never went live, and the
   * join stayed at "Let in: getting the group's keys" for as long as the joiner waited (2026-10-16).
   */
  async edgeWithoutRtc(linkId: string): Promise<void> {
    const live = this.node.links.get(linkId);
    if (!live?.link || !live.stored.group || this.node.shuttingDown || this.node.options.webrtcGroupLinks) return;
    if (this.edgeRtcOff.has(linkId) || this.node["keepsGroupNative"](live.stored) || !Object.keys(this.nativeFactories).length) return;
    // Failed again after a return put it back on WebRTC: it was the network, and the edge stays native.
    this.edgeRtcOff.set(linkId, { away: false, held: this.edgeRtcRetried.has(linkId) });
    traceLink(live.myPubKeyZ32, "edge-rtc-off", {});
    if (live.stored.groupEntry) traceJoin(live.stored.group, "link.native", { role: live.stored.groupEntry });
    await this.restartEdge(linkId);
  }


  /**
   * A member whose edge went native here (`edgeWithoutRtc`) is seen online again after a packet said it was gone: the
   * attempt that failed may have been its app quitting in the middle of it (a one-shot CLI command, a quick restart),
   * not a network that blocks direct connections. Held native for this whole run, the edge said so in its packet, the
   * member's app followed on its next starts, and past the group links' native slots members stayed unreachable for as
   * long as this app ran (2026-10-09). The edge tries WebRTC again, its `_tr` with `webrtc/1` again (WISP 902 §
   * Transports). Not an edge held native (`held`: it failed again after a return, or went live natively), nor while
   * this device's attempts say its network blocks direct connections: a member's packet that carries a WebRTC signal
   * and its `_tr` can leave its `_svc` out for size and read as gone, and on a VPN each such return put the edge back on
   * a WebRTC that died again (2026-10-16). A network that really blocks it costs one more failed attempt per network.
   */
  edgeRtcPresence(linkId: string, presence: PeerPresence): void {
    const off = this.edgeRtcOff.get(linkId);
    if (!off) return;
    if (!presence.online) { off.away = true; return; }
    if (!off.away || off.held || this.node.directPath.blocked) return;
    const live = this.node.links.get(linkId);
    this.edgeRtcOff.delete(linkId);
    this.edgeRtcRetried.add(linkId);
    if (live) traceLink(live.myPubKeyZ32, "edge-rtc-back", {});
    // Its native slot, if it held one, is free: a group link waiting for one tries at the next tick.
    this.groupNativeWaiting.delete(linkId);
    this.nativeFailed.delete(linkId);
    this.groupNativeRetryAt = 0;
    void this.restartEdge(linkId);
  }


  /** An edge starts again, on what `keepsGroupNative` says now. */
  async restartEdge(linkId: string): Promise<void> {
    const live = this.node.links.get(linkId), link = live?.link;
    if (!live || !link) return;
    live.link = null;
    // No goodbye: the edge is back in a moment, and the member must not take this for a leave.
    await link.stop(false).catch(() => {});
    if (this.node.links.get(linkId) !== live || live.link || this.node.shuttingDown || !this.node.networkOn) {
      if (this.node.links.get(linkId) === live && !live.stored.groupEntry && !this.node.shuttingDown) this.node.chatChanged(linkId);
      return;
    }
    this.node.startEdge(linkId);
    // An entry session's other side is there now: its packet, with the transports it starts for this one, is looked for fast.
    if (live.stored.groupEntry) this.node.links.get(linkId)?.link?.expectPeer();
  }


  /**
   * "Hide my IP from contacts" was turned on or off: every chat and group edge starts over, so no connection made
   * before keeps a direct path (a WebRTC one gathered with STUN, an Iroh or HyperDHT endpoint of this app's own) and
   * the next ones follow the setting. No goodbye: the contacts see the chat back in a moment.
   */
  async restartLinksForRelayOnly(): Promise<void> {
    this.resumeLine?.clear();
    await Promise.allSettled([...this.node.links.values()].map(async (live) => {
      const link = live.link;
      live.carried?.stop();
      live.link = null;
      await link?.stop(false); await live.caps?.stop(); live.caps = undefined;
      live.status = "offline";
      live.dataLink = "idle";
    }));
    await this.startLinks([...this.node.links.keys()]);
  }


  /**
   * Starts these chats' and groups' links, the chats most recently live first (`nativeStartOrder`), in slices that let
   * the page go: each link derives its keys and seals its capability record as it starts, and 50 chats and 20 groups in
   * one task held the page for 575-762 ms at 4x CPU, right as the chat list appeared. A chat not started yet reads as
   * offline until its turn. The chats live when this app last ran resume a few at a time, in that order
   * (`ResumeTurns`). `started`: after each link started or took its place in that line. Gone offline or shut down
   * meanwhile: the links left start with the network, if ever.
   */
  async startLinks(linkIds: string[], started?: (linkId: string) => void): Promise<void> {
    const pause = pacer(START_SLICE_MS);
    for (const linkId of this.node.nativeStartOrder(linkIds)) {
      if (!this.node.networkOn || this.node.shuttingDown) break;
      const live = this.node.links.get(linkId);
      if (!live) continue;
      if (!live.link && !this.node.deferredChats.has(linkId) && this.resumesAtStart(live).resume) this.resumeTurns.add(linkId);
      else this.node.startLink(linkId);
      started?.(linkId);
      await pause();
    }
  }


  /**
   * Starts a chat this run left unstarted (`NodeOptions.deferChats`): the one a one-shot names, once the command has
   * found it. Its history is read first (`restoreDeferred`), offline too: the command reads what it knows. Any other
   * chat, or one already started, is left as it is.
   */
  async startDeferredChat(linkId: string): Promise<void> {
    if (!this.node.deferredChats.has(linkId)) return;
    await this.node.chatOps.restoreDeferred(linkId);
    if (!this.node.deferredChats.delete(linkId)) return;
    if (this.node.networkOn && !this.node.shuttingDown) this.node.startLink(linkId);
  }


  /**
   * Starts every chat and group this run left unstarted (`NodeOptions.deferChats`), as a run that left none does: each
   * chat's history read first, then the links in `startLinks`' order and turns. A one-shot whose call names its thing by
   * an id of no chat (a proof, a service, a payment) looks it up first and starts them only when it names something.
   */
  async startDeferredChats(): Promise<void> {
    const chats = [...this.node.deferredChats];
    for (const linkId of chats) await this.node.chatOps.restoreDeferred(linkId);
    if (this.node.shuttingDown) return;
    const groups = new Set(this.node.deferredGroups);
    this.node.deferredChats.clear();
    this.node.deferredGroups.clear();
    const edges = [...this.node.links.values()].flatMap(({ stored }) => (stored.group && !stored.groupEntry && groups.has(stored.group) ? [stored.id] : []));
    this.node.walletOps.awaitingSoon();
    await this.startLinks([...chats, ...edges], linkId => {
      if (!this.node.links.get(linkId)?.stored.group) void this.node.refreshPublicProfiles({ linkId }).catch(() => {});
    });
  }


  /**
   * Reads the history of a chat this run left unstarted (`restoreDeferred`) and leaves it unstarted: what a read the
   * one-shot makes beside its call (a pin's notice reads its chat) needs, with nothing put on the relays for it.
   */
  async readDeferredChat(linkId: string): Promise<void> {
    if (this.node.deferredChats.has(linkId)) await this.node.chatOps.restoreDeferred(linkId);
  }


  /**
   * Starts the edges of a group this run left unstarted (`NodeOptions.deferChats`): the one a one-shot names. Each
   * group's edges put their records and read their members' on the relays: started, six groups shared with one member
   * asked the relays about three times what the named group alone does, and a `group react` behind them waited out its
   * 60 s with no edge up. Any other group, or one already started, is left as it is.
   */
  startDeferredGroup(groupId: string): void {
    if (!this.node.deferredGroups.delete(groupId) || !this.node.networkOn || this.node.shuttingDown) return;
    for (const [linkId, live] of this.node.links) if (live.stored.group === groupId) this.node.startEdge(linkId);
  }


  startLink(linkId: string): void {
    const live = this.node.links.get(linkId);
    if (!live || live.link || this.node.deferredChats.has(linkId)) return;
    const { stored } = live;
    if (stored.group) return this.node.startEdge(linkId);
    if (stored.profile) live.pairing = { status: "connecting" };
    const lastSeenTimestamp = live.pkarrSeenAt ?? 0;

    // One set of credentials for the link and its capability record: a pin by either is seen by both.
    const credentials: PairingCredentials | undefined = stored.profile && stored.participationSeed ? {
      seedB64: stored.participationSeed, peerKey: stored.pairedPeerKey, requireSignedSignals: stored.requireSignedSignals,
      verifiedPeerKey: stored.peerTrust ? stored.peerTrust.verifiedKey : stored.pairedPeerKey, expectedPeerKey: stored.peerParticipationKeyZ32 } : undefined;
    // Back after a restart, or after a handoff from another device (`resumeHere`): on a transport this app runs.
    const resumed = this.resumesAtStart(live);
    // The DHT delivery view the pages last heard of (`onDhtDelivery`).
    let dhtShown: string | undefined;
    // The DHT delivery view the outbox last looked at (`onDhtDelivery`).
    let dhtFlushed: string | undefined;
    // Whether the chat's invite was taken from this side, as last heard (`onDhtDelivery`).
    let wasTaken = false;
    live.link = new GhostLink({
      paymentMethods: stored.paymentMethods,
      paymentNetworks: this.node.walletOps.chatNetworks(stored),
      holdSupport: !!stored.hold?.enabled,
      arkPaymentsSupport: true,
      usdtPaymentsSupport: true,
      barkPaymentsSupport: true,
      params: stored,
      rtcAvailable: this.node["contactRtc"](),
      // Call media is a WebRTC connection of its own, whatever carries the chat: the page's, or the host's own
      // (Ghostly Desktop on Linux, where WebKitGTK has none, brings GStreamer's).
      callsSupport: this.node.options.callsSupport ?? typeof RTCPeerConnection !== "undefined",
      callsMissing: this.node.options.callsUnavailable,
      largeFilesSupport: true,
      binaryFilesSupport: true,
      // 1:1 chats only: group edges (startEdge) never offer it.
      typingSupport: true,
      statusSupport: !stored.group,
      reactionsSupport: this.node.options.reactions !== false,
      // 1:1 chats only, as typing. `ghostly-test-no-edit` makes this app an older one for the e2e.
      editSupport: !testNoEdit(),
      // 1:1 chats only: a group's pin goes in its own frames.
      pinSupport: true,
      // 1:1 chats only: a group's card rides in its own boxes, and its members' apps take a card's edits or drop them.
      statusCardSupport: true,
      buttonsSupport: true,
      // 1:1 chats only, as typing: a wake-up names a chat, and a group edge is none.
      wakeSupport: true,
      // 1:1 chats only: back after an absence over a relay at once, then to a direct path on the session (WISP 100).
      upgradeSupport: true,
      peerUpgrades: () => !!live.caps?.peer?.capabilities.includes(UPGRADE_CAPABILITY),
      // 1:1 chats only, where apps are on: what this side has open outlives the link, so a restarted one says it again.
      appsSupport: this.node.appOps.appsOn,
      // A store's wire-only engine runs no app, so it has no file to serve: it offers apps/1 alone.
      appRangesSupport: this.node.appOps.appsOn && !this.node.appOps.appsWireOnly,
      appsOpen: this.node.appOps.appsOn ? (live.appsOpen ??= new Map()) : undefined,
      servicesSupport: this.node.options.servicesSupport ?? (this.node.options.platform ?? "web") !== "web",
      dht: stored.profile ? { state: stored.dhtDeliveryState, save: async state => {
        await this.node.storage.patchLink(linkId, { dhtDeliveryState: state });
        live.stored = { ...live.stored, dhtDeliveryState: state };
      },
        // Started again: the first control envelope goes after the links' first packets (a text or a receipt at once),
        // or at once in the place of one the relays may still hold with something withdrawn meanwhile (`floorReplace`).
        firstControlAfterMs: live.floorReplace ? 0 : STARTUP_QUIET_MS,
        ...(this.node.options.peerDhtPollMs ? { peerDhtPollMs: this.node.options.peerDhtPollMs } : {}),
        // The capability record's revision rides every envelope; a newer one from the contact is read (WISP 03).
        capsRev: () => live.caps?.rev, peerCapsRev: rev => live.caps?.peerRev(rev),
        // A contact whose record lacks dht-text/1 gets nothing on the DHT: what would go there waits for live.
        peerAcceptsText: () => { const peer = live.caps?.peer; return !peer || peer.capabilities.includes(DHT_TEXT_CAPABILITY); },
        // A file's offer goes on the floor only to an app that says it shows one (WISP 403 § Files): an older one would
        // show its name as a text.
        peerAcceptsFile: () => !!live.caps?.peer?.capabilities.includes(DHT_FILE_CAPABILITY),
        reactions: () => live.stored.reactionsOut ?? [],
        ratchet: credentials && !(this.node.constructor as typeof GhostlyNode)["testNoRatchet"]() ? { box: this.ratchetOf(linkId, live, credentials), peerSupports: () => this.node.chatOps.peerRatchets(live) } : undefined,
      } : undefined,
      native: { peerDescriptors: stored.peerDescriptors, peerTransports: stored.peerTransports,
        peerFallback: stored.peerFallback, preferred: stored.preferredTransport, fallback: stored.transportFallback,
        automatic: stored.preferredTransport === undefined },
      // Live when this app last ran: the contact may still hold that session, and is reached again at once (WISP 100).
      resume: resumed.resume,
      // That run ended with no goodbye: the contact answers only once it finds the session gone.
      resumeUnannounced: !!resumed.resume && !this.node.lastRunDeparted,
      // An offer from before that live stretch began is not answered after a restart (a relay that missed its clearing).
      resumeFloor: resumed.floor,
      pairing: credentials ? {
        credentials,
        verifyPeer: async key => {
          await this.node.storage.verifyPeer(stored.id, key);
          live.stored = { ...live.stored, peerTrust: { version: 1, verifiedKey: key, verifiedAt: Date.now() } };
          this.node.chatChanged(stored.id);
        },
        pinPeer: async (key, signedSignals) => {
          if (live.stored.pairedPeerKey && live.stored.pairedPeerKey !== key) throw new Error("Already paired");
          // A ghostly1 invite named the inviter: anyone else holding a copy of it cannot answer as them.
          if (live.stored.peerParticipationKeyZ32 && live.stored.peerParticipationKeyZ32 !== key) throw new Error("Not the key this invite named");
          const previous = live.stored;
          live.stored = { ...live.stored, peerTrust: live.stored.peerTrust ?? { version: 1, verifiedKey: live.stored.pairedPeerKey }, pairedPeerKey: key, requireSignedSignals: live.stored.requireSignedSignals || signedSignals, inviteCode: undefined };
          try { await this.node.storage.pinPeer(stored.id, key, signedSignals); }
          catch (error) { live.stored = previous; throw error; }
          // Pinned just now (not a later session or envelope confirming the same key): the record is sealed
          // anew for the contact alone, and the contact's is read. The chat is a contact's now and takes its native
          // listeners, as at start (`keepsNativeEndpoints`): an invite from before a restart had none, and a joiner
          // with no WebRTC found nothing to dial until someone wrote in the chat.
          if (!previous.pairedPeerKey) {
            if (!live.stored.group) live.pairedAt = Date.now();
            if (!live.stored.group && live.stored.deliveryMode !== "dht") void this.node.ensureNativeEndpoints(stored.id);
            void live.caps?.update().catch(() => {}); live.caps?.refresh(true);
          }
        },
      } : undefined,
      // A chat never paired: the one who made the invite still holds it; the one who joined does not.
      pairingProgress: stored.profile && stored.participationSeed && !stored.pairedPeerKey
        ? { role: stored.inviteCode ? "inviter" : "joiner", startedAt: stored.createdAt } : undefined,
      // An invite sent ten minutes ago or more is no longer awaited at the active pace, however often the app starts.
      madeAt: stored.createdAt,
      transport: this.node.transport,
      nick: this.node.sharedNick,
      avatar: this.node.sharedAvatar,
      lastSeenTimestamp,
      pollIntervals: this.node.pollIntervals,
      ...(this.node.options.watchPeerIdleMs ? { watchPeerIdleMs: this.node.options.watchPeerIdleMs } : {}),
      autoConnect: true,
      createPeerConnection: () => this.chatPeer(this.contactPeerConnection()),
      localFetch: this.node.localFetch,
      getServices: () => stored.profile ? [{ id: "chat", type: "chat" }] : this.node.advertisedServices(stored.peerPubKeyZ32),
      // A paired contact learns only the apps granted to it, on the open session; nothing is published.
      getPairedServices: () => this.node.advertisedServices(stored.peerPubKeyZ32).filter((service) => service.type === "http"),
      getHostedHttpService: (id) => this.node.hostedService(id, stored.peerPubKeyZ32),
      // Private groups are announced on paired chats; their admission frames arrive here.
      groupsSupport: !!stored.profile,
      // Heard only while this is the chat's link: once the chat is deleted, nothing it hears is acted on.
      events: whileChat({
        // Its chat's view alone is built again: with the relays out of reach, each waiting invite's publish fails every 4 s,
        // and 40 of them built every chat's and group's view about 40 times a minute on an idle daemon (bug hunt, 2026-11-25).
        onPairingProgress: progress => {
          if (knockCue(live.pairingProgress, progress)) this.node.cueFeedback({ cue: "knock", key: `${linkId}:${progress.startedAt}` }, linkId);
          live.pairingProgress = progress;
          this.node.chatChanged(linkId);
        },
        // A blocked contact's group invitation is dropped, and so is its accept of one made before the block (it would let
        // the contact into the group); the signaling of groups we are both in still goes through.
        onGroupFrame: stored.profile ? frame => BLOCKED_GROUP_FRAMES.has(frame.t as string) && this.node.deviceOps.blockedChat(live.stored) ? undefined : this.node.groups.handleContactFrame(linkId, frame) : undefined,
        onGroupsSupport: () => this.node.chatChanged(linkId),
        // The contact takes texts again: those paced out wait for no backoff check (minutes after the contact was away).
        onTextRoom: () => void this.node.outboxes.get(linkId)?.flush().catch(() => {}),
        onDhtDelivery: view => {
          // Every read of the mailbox says so, whatever it found: the outbox looks again only when the view changed (a
          // receipt cleared `pendingUntil`, the contact's mode, an error gone). Looked at on each read, waiting texts read
          // the chat's whole history every 4-30 s for up to their 7 days: 11.7% of a core for 30 away contacts.
          // Their own backoff timers and a receipt (`Outbox.received`) still look.
          const viewed = JSON.stringify(view);
          if (stored.profile && !stored.group && viewed !== dhtFlushed) {
            dhtFlushed = viewed;
            void this.node.outboxes.get(linkId)?.flush().catch(() => {}).then(() => this.node.editQueues.get(linkId)?.flush()).catch(() => {});
          }
          this.node.observeTransport(linkId);
          // The invite was not taken after all: the chat takes back the listeners it gave up (`takenFromUs`).
          const taken = !!live.link?.takenFromUs;
          if (taken !== wasTaken) {
            wasTaken = taken;
            if (!taken && live.stored.deliveryMode !== "dht" && this.keepsNativeEndpoints(linkId, live.stored)) void this.node.ensureNativeEndpoints(linkId);
          }
          // Every read of the mailbox says so: the pages hear only of one that changed what the chat shows.
          const shown = JSON.stringify(view);
          if (shown !== dhtShown) { dhtShown = shown; this.node.chatChanged(linkId); }
        },
        onHold: (state) => this.node.hold.peerSaid(linkId, state),
        // A blocked contact's proofs are not taken: nothing of the contact changes while it is blocked.
        onPeerProof: EXTERNAL_IDENTITIES_ENABLED ? async frame => { if (!this.node.deviceOps.blockedChat(live.stored)) await (await this.node.identityOps.proofsFor(linkId)).receive(frame); } : undefined,
        onIdentityProof: stored.profile ? async frame => { if (!this.node.deviceOps.blockedChat(live.stored)) await this.node.identities.frame(linkId, frame); } : undefined,
        onContactAsker: stored.profile ? (frame, keys) => { void this.node.contactAskerHeard(linkId, frame, keys).catch(() => {}); } : undefined,
        onTransportsChanged: () => {
          if (live.link && !live.link.availableTransports.includes("hyperdht/1")) this.node.retryRelayLater();
          // How to dial this side changed (an endpoint went, or homed on a relay): the capability record says so.
          this.node.capsChanged(linkId);
          this.node.chatChanged(linkId);
        },
        onPeerTransportChoice: (transport, apart) => {
          const log = this.transportLogOf(live);
          // Heard apart from a session's intent (its record, or a session it chose before): a row only if it is news.
          if (!log || (apart && log.lastChoice("contact") === transport)) return;
          if (log.chose("contact", transport, Date.now())) this.saveTransportLog(live, log);
        },
        onTransportSwitched: () => {
          // Frames of the old channel may have been cut short: what the contact has not confirmed goes again at
          // once over the new one (it acknowledges a repeated id without showing it twice), and so do payments.
          if (stored.profile && !stored.group) {
            this.node.editsFor(linkId).reopened();
            void this.node.outboxFor(linkId).flush({ reopened: true }).catch(() => {}).then(() => this.node.editsFor(linkId).flush()).catch(() => {});
          }
          void this.node.desk.replay(linkId).catch(() => {});
          this.node.observeTransport(linkId);
        },
        onTransportSwitchFailed: (target, reason) => {
          const log = this.transportLogOf(live);
          if (log?.switchFailed(target, reason ?? "It did not connect", Date.now())) this.saveTransportLog(live, log);
        },
        // Waiting for a chosen transport (WISP 100): the header, the panel and the menu say so; the history keeps attempts.
        // Each failed attempt says it again (its count, its next retry): its chat's view alone is built again.
        onTransportWait: () => { this.node.observeTransport(linkId); this.node.chatChanged(linkId); },
        // Why the chat is not live: what the last attempt tried (WISP 100), never a silent retry loop. A contact that looks
        // online but is not reached ends one every 20 s to 3 min: its chat's view alone is built again (an edge: its group's).
        onLiveAttempt: () => this.node.chatChanged(linkId),
        onRtt: ms => this.node.noteRtt(live, ms),
        // Said on every read (no error is `null`): the pages hear only of a change.
        onDiscoveryError: error => {
          if ((error ?? undefined) === live.discoveryError) return;
          live.discoveryError = error ?? undefined;
          // The contact's packet cannot be read: the listener let go while it was away listens again (`contactGone`).
          if (live.goneListener && this.contactUnread(live)) this.listenAgain(live);
          this.node.chatChanged(linkId);
        },
        // Said with the contact's policy on every session's start (`TransportSwitch.begin`): one that says what is kept
        // writes nothing, and a change builds this chat's view alone. A reconnect wave at 2,000 chats wrote each row and
        // built every chat's and group's view once per chat (9.8 s of state builds in 15 s; bug hunt, 2026-11-27).
        onTransportDiscovery: async (peerDescriptors, peerTransports, peerFallback) => {
          const patch = { peerDescriptors, peerTransports, peerFallback };
          const kept = live.stored;
          if (kept.peerFallback === peerFallback && JSON.stringify(kept.peerTransports) === JSON.stringify(peerTransports)
            && JSON.stringify(kept.peerDescriptors) === JSON.stringify(peerDescriptors)) return;
          await this.node.storage.patchLink(linkId, patch);
          live.stored = { ...live.stored, ...patch }; this.node.chatChanged(linkId);
        },
        onPairingState: state => {
          live.pairing = state;
          if (state.status === "ready") { this.node.identities.ready(linkId); this.node.identityOps.sayContactAsker(linkId); } else this.node.identities.closed(linkId);
          // What the contact allows is remembered for requests held while it is away, or waiting for live: its choice,
          // not whether it had a wallet then (it may make one meanwhile), as its capability record says too.
          if (state.status === "ready" && live.link) void this.node.hold.rememberPeerMethods(linkId, PAYMENT_METHODS.filter(m => live.link!.peerChoosesPayment(m))).catch(() => {});
          if (EXTERNAL_IDENTITIES_ENABLED && state.status === "ready") void this.node.identityOps.proofsFor(linkId).then(p => p.resendWithdrawals()).catch(() => {});
          else live.proofs?.stop();
          this.node.observeTransport(linkId);
          this.node.chatChanged(linkId);
        },
        onStatus: (status) => {
          const was = live.status, synced = live.lastSyncAt;
          live.status = status;
          if (status === "online") live.lastSyncAt = Date.now();
          // A read like the one before changes no row: only the open chat's panel shows its time, and a group's
          // members when they were last seen. A failed read of a chat that never synced is like the one before too.
          if (status !== was || (!synced && status === "online") || stored.group || this.node.onScreen.has(linkId)) this.node.chatChanged(linkId);
        },
        onPoll: ({ polling, nextInMs }) => {
          const was = live.poll.polling, first = !live.lastSyncAt && !live.firstReadDone;
          live.poll = { polling, nextAt: Date.now() + nextInMs, interval: nextInMs || live.poll.interval };
          if (was && !polling) live.firstReadDone = true;
          // Back after a restart, a read that found the contact away ends the chat's turn: the next in line takes it.
          if (was && !polling && !live.presence.online && this.node.transport.readAnsweredAt?.(stored.peerPubKeyZ32) !== undefined) this.resumeTurns.finished(linkId);
          // Shown in the open chat's panel, and in the list only as a chat's first sync under way: its first read, not
          // every read of a chat whose reads fail (no network), which was a state a read for each such chat.
          if (this.node.onScreen.has(linkId) || (first && polling !== was)) this.node.chatChanged(linkId);
        },
        onMessageReceipt: async id => {
          const oneToOne = !!stored.profile && !stored.group;
          // The receipt of one of my messages (the usual case) names neither a floor file nor a floor edit: those looks
          // read the chat's whole history, so they are left for the ids no message of mine has.
          const mine = oneToOne ? await this.node.storage.getMessage(linkId, `me_${id}`) : undefined;
          // A file's offer said on the floor: its bubble is in place on the contact's side, and the floor is free.
          if (oneToOne && !mine) await this.node.fileOps.fileSeenOnFloor(linkId, id);
          await this.node.outboxFor(linkId).received(id);
          // An edit that went on the DHT floor under an id of its own; and a message that waited went: its edit may follow.
          if (oneToOne && !mine) await this.node.editsFor(linkId).receivedOnDht(id).catch(() => {});
          if (oneToOne && (!mine || mine.edit?.pending)) void this.node.editsFor(linkId).flush().catch(() => {});
        },
        onMessageEdit: stored.profile && !stored.group ? edit => this.node.receiveEdit(linkId, edit) : undefined,
        onEditReceipt: stored.profile && !stored.group ? (id, e) => this.node.editsFor(linkId).received(id, e) : undefined,
        // Edits agreed on a new session: questions whose buttons went on the floor or into a hold get them now, then what waits goes.
        onEditSupport: supported => {
          if (supported && stored.profile && !stored.group) this.node.chatOps.restoreCardsSoon(linkId);
        },
        onWakeSupport: supported => { if (supported && stored.profile && !stored.group) void this.node.shareWake(linkId); },
        onPeerWake: target => {
          if (!stored.profile || stored.group) return;
          // The contact says it again on every session: the same target is neither written again nor redrawn, and
          // the chat's view (which shows only whether there is one) is drawn again only when that changes.
          const had = live.stored.peerWake;
          if (canonicalJson(target ?? null) === canonicalJson(had ?? null)) return;
          live.stored = { ...live.stored, peerWake: target ?? undefined };
          void this.node.storage.patchLink(linkId, { peerWake: target ?? undefined });
          if (!had !== !target) this.node.chatChanged(linkId);
        },
        onPeerAck: (ack) => {
          if (stored.profile) return;
          // Never back: the contact's record keeps an older ack than a text that reached it over the data link (sendMessage).
          if (ack <= live.peerAck) return;
          live.peerAck = ack;
          this.node.chatChanged(linkId);
        },
        onDirectEvidence: evidence => this.node.directPath.note(stored.peerPubKeyZ32, evidence),
        // A pinned contact only, by the key that is the person: a group's edges and a contact's other chats are the same device again.
        onPeerClock: (packetAt, readBefore, readAt) => { const peer = live.stored.pairedPeerKey; if (peer && !live.stored.group) this.node.clock.peer(peer, packetAt, readBefore, readAt); },
        onDataLinkState: (state) => {
          // A removed chat's link closes as it stops: nothing of the chat is made again for it.
          if (this.node.links.get(linkId) !== live) return;
          const was = live.dataLink;
          live.dataLink = state;
          if (state === "open") {
            live.pairedAt = undefined;
            // Live again: done resuming, and the next chat in line takes the turn (`ResumeTurns`).
            this.resumeTurns.finished(linkId);
            // Live again: the next time it is away, the first message may wake it at once.
            this.node.wakeLimiter.reset(linkId);
            void this.node.desk.replay(linkId).catch(() => {}).then(() => this.node.sendWaiting(linkId)).catch(() => {});
            this.node.identities.ready(linkId);
            this.node.identityOps.sayContactAsker(linkId);
          }
          if (state !== "open") { live.proofs?.stop(); this.node.identities.closed(linkId); }
          if (stored.profile && live.stored.deliveryMode !== "dht" && state !== "open") void this.node.outboxFor(linkId).disconnected().catch(() => {});
          // Dropped to the DHT: what the contact's app accepts there is read again (WISP 03).
          if (state !== "open" && was === "open") live.caps?.refresh();
          // Back live: what the contact has not confirmed goes again at once, under the same ids.
          // Edits after the messages they change: the contact knows the message first.
          // The edit queue starts over now, before edits are agreed on this session and anything goes (`reopened`).
          if (stored.profile && !stored.group && state === "open") {
            this.node.editsFor(linkId).reopened();
            void this.node.outboxFor(linkId).flush({ reopened: true }).catch(() => {}).then(() => this.node.editsFor(linkId).flush()).catch(() => {});
          }
          if (stored.profile && state !== "open" && live.pairing?.status !== "error") live.pairing = { status: "connecting" };
          this.node.observeTransport(linkId);
          // Its chat's view alone is built again: a daemon back, or the relays, plays this and the pairing state on every
          // chat, and each built every chat's and group's view (119 states, 9.4 s of a core in 15 s at 2,000 chats).
          this.node.chatChanged(linkId);
        },
        // A blocked contact keeps the name and picture it had here.
        onPeerAvatar: (avatar) => {
          if ((avatar ?? undefined) === live.stored.peerAvatar || this.node.deviceOps.blockedChat(live.stored)) return;
          live.stored = { ...live.stored, peerAvatar: avatar ?? undefined };
          void this.node.storage.patchLink(linkId, { peerAvatar: avatar ?? undefined });
          this.node.chatChanged(linkId);
        },
        // A paired contact says its name on every session, and an empty one when it has none to show.
        onPeerNick: (nick) => {
          if ((nick ?? "") === live.stored.peerNick || this.node.deviceOps.blockedChat(live.stored)) return;
          live.stored = { ...live.stored, peerNick: nick ?? "" };
          void this.node.storage.patchLink(linkId, { peerNick: nick ?? "" });
          this.node.stateSnapshot.contactNamed(linkId);
        },
        onPresence: (presence) => {
          // Every read of the contact's packet says its presence: one that finds it as before shows nothing new.
          let same = samePresence(live.presence, presence);
          live.presence = presence;
          if (presence.online) {
            live.onlineSeenAt = Date.now();
            // Back: the listener let go while it was away listens again (`releaseGoneListeners`).
            if (live.goneListener) this.listenAgain(live);
          }
          // A legacy contact's name is in its record; a paired one's comes only from `onPeerNick`.
          if (!stored.profile && presence.nick && presence.nick !== live.stored.peerNick) {
            live.stored = { ...live.stored, peerNick: presence.nick };
            void this.node.storage.patchLink(linkId, { peerNick: presence.nick });
            this.node.stateSnapshot.groupViews = null;
            same = false;
          }
          if (!same) this.node.chatChanged(linkId);
        },
        onMessage: (message) => {
          if (live.stored.inviteCode) {
            live.stored = { ...live.stored, inviteCode: undefined };
            void this.node.storage.patchLink(linkId, { inviteCode: undefined });
          }
          // A text over the DHT: the chat is in use, and takes a listener to go live as the chat on screen would. Not a
          // blocked contact's, which is dropped: it took another chat's listener each time it wrote.
          if (message.via !== "datalink" && !this.node.deviceOps.blockedChat(live.stored)) this.chatInUse(live);
          return this.node.storeMessage({
            linkId,
            id: `peer_${message.id ?? message.timestamp}`,
            text: message.text,
            sender: "peer",
            timestamp: message.timestamp,
            via: message.via,
            nick: message.nick,
            details: receivedTextDetails(!!stored.profile, message),
            ...(message.preview && { preview: message.preview }),
            ...(stored.profile && message.reply && { replyTo: receivedPairedReply(message.reply) }),
            ...(stored.profile && message.forwarded && { forwarded: message.forwarded }),
            ...(stored.profile && message.card && { card: message.card }),
          });
        },
        // A blocked contact's never rings: no page, host or CLI hears it, and nothing answers it.
        onCallSignal: (signal) => {
          if (this.node.deviceOps.blockedChat(live.stored)) return;
          this.node.callSignalHeard(linkId, signal); this.node.events.onCallSignal(linkId, signal);
        },
        // Presence, not a message: only the state shows it, nothing is stored or counted.
        onPeerTyping: () => this.node.chatChanged(linkId),
        // So are presence and a set status; a status that ends leaves the view when it does.
        onPeerStatus: state => { this.node.chatChanged(linkId); this.node.chatOps.redrawAtStatusEnd(linkId, state.status?.until); },
        // Taken (shown, older than what is shown, or waiting for its message) is confirmed; no room left is not.
        // A blocked contact's is confirmed and dropped, so it is not said again.
        onReaction: async reaction => this.node.deviceOps.blockedChat(live.stored) || (await this.node.reactions.receive(linkId, "peer", reaction)) !== "dropped",
        onReactionReceipt: n => this.node.chatOps.reactionReceipt(linkId, n),
        onReactionsTaken: n => this.node.chatOps.reactionReceipt(linkId, n, true),
        // A new session: everything not confirmed is said again on it.
        onReactionsSupport: supported => { this.node.chatOps.reactionsSent.delete(linkId); if (supported) this.node.chatOps.flushReactions(linkId); },
        // A pin is always taken (shown, or older than the one shown), so always confirmed.
        // One that would not be kept (`keepLinkPin`'s rule) reads no row; confirmed all the same, so it is not said again.
        onPin: async pin => {
          if (this.node.deviceOps.blockedChat(live.stored)) return true;
          if (pinIsNewer(this.node.links.get(linkId)?.stored.pin, pin)) await this.node.chatOps.keepLinkPin(linkId, await this.node.pinCame(linkId, "peer", pin));
          return true;
        },
        onPinReceipt: n => this.node.chatOps.pinReceipt(linkId, n),
        onPinSupport: supported => { if (supported) this.node.chatOps.flushPin(linkId); },
        // A blocked contact's shared apps reach no page and no app.
        onAppFrame: this.node.appOps.appsOn ? event => { if (!this.node.deviceOps.blockedChat(live.stored)) this.node.events.onAppFrame?.(linkId, event); } : undefined,
        // A blocked contact's ask is refused, which frees the place it took among its app's asks.
        onAppRangeTask: this.node.appOps.appsOn ? task => this.node.deviceOps.blockedChat(live.stored) ? live.link?.failAppRange(task, "gone") : this.node.appRangeAsked(linkId, task) : undefined,
        // Each way of paying is checked where it is used: what this chat does not allow is dropped or refused.
        // A blocked contact's request, ask or payment is not answered: its ecash stays its own to take back. Its result
        // is heard without its words (`onPaymentResult`): a paid or closed request has no Pay left, our refused ecash comes back.
        onPaymentRequest: (request) => this.node.deviceOps.blockedChat(live.stored) ? undefined : this.node.desk.onPaymentRequest(linkId, request),
        onPaymentAsk: (ask) => this.node.deviceOps.blockedChat(live.stored) ? undefined : this.node.desk.onPaymentAsk(linkId, ask),
        onPayment: (payment) => this.node.deviceOps.blockedChat(live.stored) ? undefined : this.node.desk.onPayment(linkId, payment),
        onPaymentResult: async (result) => {
          await this.node.desk.onPaymentResult(linkId, result, { blocked: this.node.deviceOps.blockedChat(live.stored) });
          // Its receipt, whatever the answer (the bubble says taken or refused): the contact's app has the payment.
          void this.node.notePaymentReceipt(linkId, result.id).catch(() => {});
        },
        onFileStored: async wire => {
          // A file this chat never took, as nearly every one asked about is: the chat knows the wire id of each file
          // it stores (`linkFilesFrom`, `receiveFile`), so none of its file records is read for it. A group's edge
          // keeps no such list of what the group stores: it reads, as before.
          if (!stored.group && !this.node.links.get(linkId)?.files.wireIds.has(wire.id)) return undefined;
          const held = (await fileStore.listForLink(linkId)).find(file => file.direction === "in" && file.wireId === wire.id);
          if (!held?.digest || !held.metadata) return undefined;
          if (held.metadata.name !== wire.name || held.metadata.size !== wire.size || held.metadata.mime !== wire.mime || held.metadata.timestamp !== wire.timestamp) return undefined;
          return held.digest;
        },
        onFileIncoming: (file) => this.node.receiveFile(linkId, file),
        onFileRoom: async () => (await fileBytes()).room(),
        onFileProgress: (id, transferred, direction) =>
          this.node.fileProgress(this.node.fileOps.localFileId(linkId, id, direction), transferred),
        onFileComplete: (id, direction) =>
          this.node.fileOps.fileSettled(this.node.fileOps.localFileId(linkId, id, direction, { failed: false }), undefined, linkId, direction),
        // A deleted chat's link, still up while the ends of its files get out (`removeLink`), makes it no files again.
        // A blocked contact's files frames go unanswered, as if this app were closed: an offer is neither taken nor
        // declined (a decline would tell the contact), and nothing of it is written. Its answers about a file I send there
        // still come in: dropped, each file sent to it stayed "transferring" for good, the contact waiting for its bytes.
        onFilesFrame: (frame) => this.node.links.get(linkId) !== live || (this.node.deviceOps.blockedChat(live.stored) && !this.node.fileDesk.answersMine(linkId, frame))
          ? Promise.resolve() : this.node.fileDesk.handle(linkId, frame),
        onFilesSession: (open) => { if (this.node.links.get(linkId) !== live) return; this.node.fileDesk.session(linkId, open); if (open) this.node.fileOps.sayWithdrawnFiles(linkId); },
        onFileAnnounced: stored.profile && !stored.group ? (file, packet) => this.node.fileAnnounced(linkId, file, packet) : undefined,
        onFileFailed: (id, reason, direction) =>
          this.node.fileOps.fileSettled(this.node.fileOps.localFileId(linkId, id, direction, { failed: true }), reason, linkId, direction),
      }, () => this.node.links.get(linkId) === live),
    });
    const link = live.link;
    // Said once: this link's first envelope takes the place of the one a withdrawal while no link ran left (`floorReplace`).
    live.floorReplace = undefined;
    // Kept by the link across its sessions: said on each one whose contact offers status/1 (a new link says none).
    const said = stored.profile && !stored.group ? this.node.chatOps.statusToSay() : {};
    if (said.presence || said.status) link.setStatus(said);
    // The chat may be on screen already: a new chat's page opens it while the engine is still saving it, before this
    // link exists, so `setActiveLink` found none to tell (the inviter read its contact every 30 s in the background).
    if (this.node.onScreen.has(linkId)) link.setChatActive(true);
    link.start(); this.node.chatChanged(linkId);
    if (resumed.resume) {
      const last = this.transportLogOf(live)?.liveAtLastRun;
      traceLink(live.myPubKeyZ32, "resume", { transport: resumed.resume, ...(last !== resumed.resume ? { last } : {}) });
      this.watchResume(linkId, link);
    }
    // Unused invites need discovery, not two native listeners (`keepsNativeEndpoints`). Saved contacts
    // retain background listeners within the real native capacity.
    const nativeUp = stored.deliveryMode !== "dht" && this.keepsNativeEndpoints(linkId, stored) ? this.node.ensureNativeEndpoints(linkId) : undefined;
    if (credentials && !stored.group) {
      const caps = live.caps = new CapsExchange({
        params: stored, credentials, transport: this.node.transport, state: stored.capsState,
        local: () => this.capsContent(linkId),
        save: async state => { await this.node.storage.patchLink(linkId, { capsState: state }); live.stored = { ...live.stored, capsState: state }; },
        changed: record => this.node.peerCapsChanged(linkId, record),
        published: () => live.link?.announceCapsRevision(),
        // A record that was not taken left no word anywhere: why a chat had nothing to dial was a guess.
        refused: error => traceLink(live.myPubKeyZ32, "caps-refused", { reason: error.reason }),
      });
      // A saved contact's record goes once this chat's native endpoints are up, with what dials them (or after
      // `STARTUP_QUIET_MS`): started at once, it went out without them and again as each came up, and so did an envelope
      // naming each revision (bug hunt r7a). Mostly it is then the record already out, and nothing goes.
      if (stored.pairedPeerKey && nativeUp) {
        const late = setTimeout(() => caps.start(), STARTUP_QUIET_MS);
        const go = () => { clearTimeout(late); caps.start(); };
        void nativeUp.then(go, go);
      } else caps.start();
      // The contact's record as last read: what its app runs, before any session says more (WISP 03).
      const peer = caps.peer;
      if (peer) {
        link.learnPeerTransports(peer.transports.filter((t): t is PairedTransport => (TRANSPORTS as readonly string[]).includes(t)), dialDescriptors(peer.descriptors));
        link.learnPeerChoice(peer.choice);
      }
    }
    void nativeUp?.then(() => {
      // Stopping: no dial after the goodbye (its offer went out 3 s after it, #1452).
      if (!this.node.shuttingDown && live.link === link && stored.peerTransports && stored.preferredTransport !== "webrtc/1" && live.myPubKeyZ32 < stored.peerPubKeyZ32)
        void link.connect().catch(() => {});
    });
  }


  /**
   * What this side's capability record says in a chat (WISP 03): the layer-0 capabilities (`dht-text/1`,
   * `hold/1` when Hold messages is on), what layer 1 would carry as this chat allows it, and the shared name.
   * Only what the other side needs to decide what to send, hold or queue: the whole offer does not fit 1,000 bytes.
   */
  capsContent(linkId: string): CapsContent {
    const live = this.node.links.get(linkId);
    const methods = live?.stored.paymentMethods ?? {};
    const cashu = methods.cashu !== false, lightning = methods.lightning !== false;
    const name = cutToUtf8Bytes(this.node.sharedNick ?? "", CAPS_LIMITS.nameBytes);
    return {
      versions: [1],
      transports: this.node.runnableTransports(live),
      capabilities: ["chat/1", DHT_TEXT_CAPABILITY, DHT_FILE_CAPABILITY, ...((this.node.constructor as typeof GhostlyNode)["testNoRatchet"]() ? [] : [RATCHET_CAPABILITY]), ...(live?.stored.hold?.enabled ? [HOLD_CAPABILITY] : []), "files/2",
        // A session live on a relay moves to a direct path (WISP 100): the contact knocks there at once.
        UPGRADE_CAPABILITY,
        // Edits on the DHT floor too (WISP 403 § Edits): an app from before would show one as a new message.
        ...(testNoEdit() ? [] : [EDIT_CAPABILITY]),
        ...(cashu || lightning ? ["payments/1"] : []), ...(cashu ? ["payments-cashu/1"] : []), ...(lightning ? ["payments-lightning/1"] : [])],
      extensions: ["ping/1"],
      descriptors: capsDescriptors(live?.link?.nativeDescriptors),
      name,
      // The transport chosen for this chat, for a contact with no session to hear it on (WISP 100).
      ...(live?.link?.choice ? { choice: live.link.choice } : {}),
    };
  }


  /**
   * Every layer-1 transport this app runs for a chat, started or not (WISP 03): those it has started, in their order,
   * then WebRTC where the page has it, then the native adapters it can start. `descriptors` names the started ones,
   * so a contact tells one still starting from one this app lacks (WISP 100).
   */
  runnableTransports(live: LiveLink | undefined): PairedTransport[] {
    const started = live?.link?.availableTransports ?? [];
    const can = this.transportsHere();
    return [...started, ...TRANSPORTS.filter(t => can.includes(t) && !started.includes(t))];
  }


  /** The layer-1 transports this app can run at all: WebRTC where the page has it, then its native adapters. */
  transportsHere(): PairedTransport[] {
    return [...(this.node["contactRtc"]() ? ["webrtc/1" as const] : []), ...Object.keys(this.nativeFactories) as NativeTransport[]];
  }


  /** A chat's or group edge's WebRTC connection; none (an offer is neither made nor answered) where `contactRtc` says so. */
  contactPeerConnection(): RTCPeerConnection {
    if (!this.node["contactRtc"]()) throw new Error("No WebRTC for contacts here");
    return new RTCPeerConnection(this.node.contactRtcConfig());
  }


  /** Something the capability record carries changed here: every chat publishes its record anew if it differs. */
  capsChanged(linkId?: string): void {
    for (const live of linkId ? [this.node.links.get(linkId)] : this.node.links.values()) void live?.caps?.update().catch(() => {});
  }


  /**
   * The contact's capability record changed. While no session is open it is the contact's latest word on its
   * name, on held items and on the ways of paying it takes: a chat that never went live still shows a name,
   * can hold, and can have requests wait for it. An open session's own word stays authoritative.
   */
  peerCapsChanged(linkId: string, record: CapsRecord): void {
    const live = this.node.links.get(linkId);
    if (!live) return;
    // Native transports to try without WebRTC first, and how to dial them as the contact last said; a choice it made
    // meanwhile (WISP 100, "A choice made while not live").
    live.link?.learnPeerTransports(record.transports.filter((t): t is PairedTransport => (TRANSPORTS as readonly string[]).includes(t)), dialDescriptors(record.descriptors), true);
    live.link?.learnPeerChoice(record.choice, true);
    if (live.link?.isDataLinkOpen) return;
    // The record carries 64 bytes of a name (`capsContent`; by code points before 1.14) and a session the whole of it:
    // the record's cut of the name a session gave is that name, not a new one. The reader cleans (trims) the cut it read.
    const known = live.stored.peerNick ?? "", bytes = (s: string) => new TextEncoder().encode(s).length, asRead = (s: string) => sanitizeNick(s) ?? "";
    const byCodePoints = () => { const cps = [...known]; while (bytes(cps.join("")) > CAPS_LIMITS.nameBytes) cps.pop(); return cps.join(""); };
    const cutOfKnown = bytes(known) > CAPS_LIMITS.nameBytes && (record.name === asRead(cutToUtf8Bytes(known, CAPS_LIMITS.nameBytes)) || record.name === asRead(byCodePoints()));
    const named = record.name !== known && !cutOfKnown;
    if (named) {
      live.stored = { ...live.stored, peerNick: record.name };
      void this.node.storage.patchLink(linkId, { peerNick: record.name });
    }
    void this.node.hold.peerSaid(linkId, { peerAllows: record.capabilities.includes(HOLD_CAPABILITY) });
    const methods = (["cashu", "lightning"] as const).filter(m => record.capabilities.includes(`payments-${m}/1`));
    void this.node.hold.rememberPeerMethods(linkId, methods).catch(() => {});
    if (named) this.node.stateSnapshot.contactNamed(linkId);
    else this.node.chatChanged(linkId);
  }


  /**
   * The native transports this engine runs for its contacts: the host's, Iroh's browser build where it runs in the
   * page, and HyperDHT through a relay where one is set and the host has no HyperDHT of its own. While "Hide my IP from
   * contacts" is on, not the host's own: its endpoints tell a contact this device's addresses (an Iroh descriptor lists
   * them, HyperDHT connects directly); HyperDHT then goes through the relay, as in a browser. Iroh's browser build stays,
   * dialling a contact only on one of the person's own Iroh relays: through the relay the contact names, a contact who
   * runs it would see this device's address.
   */
  get nativeFactories(): Partial<Record<NativeTransport, (seedB64: string) => Promise<NativeEndpoint>>> {
    return this.nativeFactoriesFor(this.node.settings.relayOnly === true);
  }

  /** The native transports of this profile's own devices' links: "Hide my IP from contacts" is not about them. */
  get deviceNativeFactories(): Partial<Record<NativeTransport, (seedB64: string) => Promise<NativeEndpoint>>> {
    return this.nativeFactoriesFor(false);
  }

  nativeFactoriesFor(relayOnly: boolean): Partial<Record<NativeTransport, (seedB64: string) => Promise<NativeEndpoint>>> {
    const relay = relayOnly || this.relaysHyperdhtNatively ? this.hyperdhtRelay : "";
    return {
      // Loaded only now: a browser that never uses a relay never downloads the HyperDHT client.
      ...(relay ? { "hyperdht/1": async (seedB64: string) => (await import("../platform/hyperdhtRelay")).createRelayedHyperEndpoint(seedB64, relay) } : {}),
      ...(relayOnly ? {} : this.node.options.nativeTransports),
      // The host's own Iroh on the person's Iroh relays, read when the endpoint starts; on its own defaults without.
      ...(this.ownIrohRelays && !relayOnly ? { "iroh/1": (seedB64: string) => this.node.options.nativeTransports!["iroh/1"]!(seedB64, this.node.settings.irohRelays?.length ? { relays: [...this.node.settings.irohRelays] } : {}) } : {}),
      ...(this.node.options.irohWeb ? { "iroh/1": (seedB64: string) => createIrohWebEndpoint(seedB64, { relays: this.irohRelays, ...(relayOnly && { ownRelaysOnly: true }),
        ...(this.node.options.irohPublicRelay && { publicRelay: this.node.options.irohPublicRelay }) }) } : {}),
    };
  }

  /** The host runs Iroh itself and homes it on the relays it is given (the Desktop). */
  get ownIrohRelays(): boolean { return !!this.node.options.nativeIrohRelays && !!this.node.options.nativeTransports?.["iroh/1"]; }

  get irohRelays(): string[] {
    if (this.node.options.irohRelays?.length) return [...this.node.options.irohRelays];
    return this.node.settings.irohRelays?.length ? this.node.settings.irohRelays : [...DEFAULT_IROH_RELAYS];
  }


  /** New Iroh relays: idle endpoints move now; one carrying a chat keeps its relay until that session ends (`moveNative`). */
  async rehomeIroh(): Promise<void> {
    if (!this.node.options.irohWeb && !this.ownIrohRelays) return;
    this.node.deviceLinks?.nativeChanged(["iroh/1"]);
    for (const [linkId, live] of this.node.links) {
      const link = live.link;
      if (!link?.availableTransports.includes("iroh/1")) continue;
      if (!link.canReleaseEndpoint("iroh/1")) { this.nativeMoved(linkId).add("iroh/1"); continue; }
      await link.releaseEndpoint("iroh/1");
      void this.node.ensureNativeEndpoints(linkId);
    }
  }


  /**
   * Chats and group links whose listener of a transport is on a relay the person changed or removed, kept while a
   * session ran on it (or a dial or a switch was under way), by link id. Before, it stayed there until the app restarted:
   * its record went on naming the old relay, and a contact dialled it there.
   */
  readonly movedNative = new Map<string, Set<NativeTransport>>();

  nativeMoved(linkId: string): Set<NativeTransport> {
    let moved = this.movedNative.get(linkId);
    if (!moved) this.movedNative.set(linkId, moved = new Set());
    return moved;
  }

  /** Each second: those whose session ended let the old relay go, and start again on the new one (none where it was removed). */
  moveNative(): void {
    for (const [linkId, moved] of this.movedNative) {
      const link = this.node.links.get(linkId)?.link;
      for (const key of [...moved]) {
        if (!link?.availableTransports.includes(key)) { moved.delete(key); continue; }
        if (!link.canReleaseEndpoint(key)) continue;
        moved.delete(key);
        void link.releaseEndpoint(key).then(() => {
          const live = this.node.links.get(linkId);
          if (this.node.shuttingDown || live?.link !== link) return;
          if (key === "iroh/1") { void this.node.ensureNativeEndpoints(linkId); return; }
          if (live.transportErrors) delete live.transportErrors[key];
          if (this.hyperdhtRelay) void this.node.ensureNativeEndpoints(linkId);
          this.node.chatChanged(linkId);
        }, () => {});
      }
      if (!moved.size) this.movedNative.delete(linkId);
    }
  }


  /** The HyperDHT relay a browser reaches the HyperDHT through; empty when none is set. */
  get hyperdhtRelay(): string { return (this.node.settings.hyperdhtRelay ?? DEFAULT_HYPERDHT_RELAY).trim(); }

  /** HyperDHT goes through the relay here: the host runs none of its own (the Desktop does). */
  get relaysHyperdhtNatively(): boolean { return !this.node.options.nativeTransports?.["hyperdht/1"]; }

  /** HyperDHT goes through the relay for contacts: the host runs none of its own, or "Hide my IP from contacts" is on. */
  get relaysHyperdht(): boolean { return this.relaysHyperdhtNatively || this.node.settings.relayOnly === true; }


  /**
   * Whether a chat keeps native listeners: a contact's, the chat on screen, and one this side joined from a `ghostly1`
   * invite that is still pairing. The joiner dials, and without an endpoint of its own an app with no WebRTC (the Linux
   * Desktop) offered nothing the inviter could take: someone who went back to the chat list right after joining waited
   * out the connect (90 s) before the chat went live. An invite of this side's that nobody used yet keeps none.
   */
  keepsNativeEndpoints(linkId: string, stored: StoredLink): boolean {
    return !!stored.pairedPeerKey || !!stored.peerParticipationKeyZ32 || this.node.onScreen.has(linkId);
  }


  /**
   * A relayed endpoint went away (the relay restarted, the network dropped): try again in a while, for every
   * chat that keeps native listeners, as opening a chat would.
   */
  relayRetry: ReturnType<typeof setTimeout> | null = null;

  retryRelayLater(): void {
    if (!this.relaysHyperdht || !this.hyperdhtRelay || this.relayRetry || this.node.shuttingDown) return;
    this.relayRetry = setTimeout(() => {
      this.relayRetry = null;
      // The chats whose listener went with the relay connection first (`relayHolds`): they start first in the queue.
      const held = (linkId: string) => this.relayHeld(linkId, Date.now());
      const ids = [...this.node.links.keys()].sort((a, b) => Number(held(b)) - Number(held(a)));
      for (const linkId of ids) {
        const live = this.node.links.get(linkId)!;
        if (live.link && live.stored.profile && (!live.stored.group || this.node["keepsGroupNative"](live.stored)) && live.stored.deliveryMode !== "dht" && !live.link.availableTransports.includes("hyperdht/1")
          && this.keepsNativeEndpoints(linkId, live.stored)) void this.node.ensureNativeEndpoints(linkId);
      }
    }, RELAY_RETRY_MS / 2 + Math.random() * RELAY_RETRY_MS);
  }


  /** Chats whose relayed HyperDHT listener went with the relay connection, by link id: until when they keep first claim on a slot. */
  readonly relayHolds = new Map<string, number>();

  relayHeld(linkId: string, now: number): boolean {
    let until = this.relayHolds.get(linkId);
    // One further off than a hold lasts was set before the device clock went back: it holds a hold's length from now at
    // most, and is kept so (capped again from each read's own now, it would last the whole step anyway).
    if (until !== undefined && until - now > RELAY_HOLD_MS) this.relayHolds.set(linkId, until = now + RELAY_HOLD_MS);
    if (until !== undefined && now >= until) this.relayHolds.delete(linkId);
    return until !== undefined && now < until;
  }


  /** A new relay (or none): chats give up their endpoints on the old one, as soon as none of them carries a session. */
  async relayChanged(): Promise<void> {
    if (!this.relaysHyperdht) return;
    // A device link moves its HyperDHT to the new relay too (or lets it go), where it runs native endpoints.
    this.node.deviceLinks?.nativeChanged(["hyperdht/1"]);
    for (const [linkId, live] of this.node.links) {
      const link = live.link;
      if (!link?.availableTransports.includes("hyperdht/1")) {
        // Its error was the old relay's ("unreachable" and its next step, Settings): not said of the new one, nor of none.
        if (live.transportErrors && "hyperdht/1" in live.transportErrors) {
          delete live.transportErrors["hyperdht/1"];
          this.node.chatChanged(linkId);
        }
        if (this.hyperdhtRelay && link && this.keepsNativeEndpoints(linkId, live.stored)) void this.node.ensureNativeEndpoints(linkId);
        continue;
      }
      if (!link.canReleaseEndpoint("hyperdht/1")) { this.nativeMoved(linkId).add("hyperdht/1"); continue; }
      await link.releaseEndpoint("hyperdht/1");
      if (live.transportErrors) delete live.transportErrors["hyperdht/1"];
      if (this.hyperdhtRelay) void this.node.ensureNativeEndpoints(linkId);
      this.node.chatChanged(linkId);
    }
    this.node.metaChanged();
  }


  /**
   * A text going or coming in a 1:1 chat with no live session: the chat is in use, and takes the native listeners it
   * lacks as the chat on screen would (a bot answering its ninth contact has no chat on screen).
   */
  chatInUse(live: LiveLink): void {
    const link = live.link;
    if (live.stored.group || !link || link.isDataLinkOpen || !this.keepsNativeEndpoints(live.stored.id, live.stored)) return;
    if (Object.keys(this.nativeFactories).every(t => link.availableTransports.includes(t as NativeTransport))) return;
    void this.node.ensureNativeEndpoints(live.stored.id, true);
  }


  /**
   * Whether the chat goes live only over a native transport: this app has no WebRTC, or its contact has none (its record
   * lists no `webrtc/1`). Not known yet (no record read) counts as only natively, as a chat before its first record must.
   * So does every chat while this device's own attempts say its network blocks direct connections (`directPath`, a VPN
   * that drops UDP): WebRTC carries none there, and a chat with a contact that has WebRTC was left with no listener
   * behind eight chats with contacts that have none, down for as long as the VPN was on.
   */
  reachedOnlyNatively(live: LiveLink): boolean {
    const theirs = live.stored.capsState?.peer?.transports ?? live.stored.peerTransports;
    return !this.node["contactRtc"]() || !theirs || !theirs.includes("webrtc/1") || this.node.directPath.blocked;
  }


  /**
   * When a chat or a group (for one of its edges) was last in use, for handing native listeners out least recently used
   * first: now while on screen, else the later of when it was last on screen and its newest message.
   */
  lastUsed(live: LiveLink, viewOf: (groupId: string) => GroupView | undefined): number {
    const group = live.stored.group, key = group ? `group:${group}` : live.stored.id;
    if (this.node.onScreen.has(key)) return Date.now();
    return Math.max(this.node.openedAt.get(key) ?? 0, group ? viewOf(group)?.lastMessageAt ?? 0 : live.lastMessageAt);
  }


  /** Stamps found dated after now (`stateAge`), by chat or edge and by what they stamp: the stamp, and when it was first read so. */
  private readonly aheadStamps = new WeakMap<LiveLink, Map<string, { stamp: number; at: number }>>();

  /**
   * How long a state that began at `since` (the contact last seen, the chat last used, paired, a listener up, an edge
   * passed over) has held at `now`. One dated after now (the device clock went back since it was taken, or a message's
   * time from a contact whose clock runs ahead) began when it was first read so, and its age runs on from there: read
   * from the stamp alone it stays 0 for the whole step, and a contact gone, a chat quiet or a window over waits out the
   * step on top of its own length.
   */
  stateAge(live: LiveLink, what: string, since: number, now: number): number {
    let ahead = this.aheadStamps.get(live);
    if (since <= now) { ahead?.delete(what); return now - since; }
    if (!ahead) this.aheadStamps.set(live, ahead = new Map());
    let first = ahead.get(what);
    if (!first || first.stamp !== since || first.at > now) ahead.set(what, first = { stamp: since, at: now });
    return now - first.at;
  }


  /**
   * A group's edges that run native transports (`keepsGroupNative`), the one it keeps while it is not on screen first
   * (WISP 902 § Transports): to a hub, then, in a private group, the one the rule gives this member (`keptMeshPeer`:
   * spread over the members, not every member's to the admin), or in a community the admin; then one the member keeps
   * itself (`chosenByPeer`), then, in a private group, one whose member keeps it by the rule, then the admin, then one
   * that holds a listener already (so the one it keeps does not change hands each time another member is heard), then
   * the member seen last. One passed over lately (`groupAnchorsAnswered`: its member never answered) comes after all of
   * them. The mesh's catch-up brings the group's messages through any member.
   */
  groupEdgesByRank(groupId: string, view: GroupView | undefined): LiveLink[] {
    const native = Object.keys(this.nativeFactories) as NativeTransport[], now = Date.now();
    const mesh = this.node.groups.meshOrder(groupId);
    const kept = mesh && keptMeshPeer(mesh.order, mesh.admin, mesh.me), keeping = new Set(mesh ? meshPeersKeeping(mesh.order, mesh.admin, mesh.me) : []);
    const lead = new Map(view?.members.filter(member => !member.me && (member.hub || member.role === "admin")).map(member => [member.key, member.hub ? 2 : 1]));
    // The admin leads in a community; in a private group only a hub does, and the admin comes after the edges the rule gives.
    const leads = (peer: string) => mesh && lead.get(peer) === 1 ? 0 : lead.get(peer) ?? 0;
    const rank = (live: LiveLink) => {
      const peer = live.stored.groupPeer!;
      return [Number(!this.anchorPassed(live, now)), leads(peer), Number(peer === kept), Number(this.chosenByPeer(live)), Number(keeping.has(peer)),
        Number(!!mesh && lead.get(peer) === 1), Number(native.some(t => live.link!.availableTransports.includes(t))),
        live.link!.groupsSupport ? now : Math.max(presenceSeenAt(live.presence), live.lastSyncAt)];
    };
    const edges = [...this.node.links.ofGroup(groupId)].filter(live => !live.stored.groupEntry && live.link && this.node["keepsGroupNative"](live.stored));
    const ranks = new Map(edges.map(live => [live, rank(live)]));
    return edges.sort((a, b) => {
      const x = ranks.get(a)!, y = ranks.get(b)!;
      for (let i = 0; i < x.length; i++) if (y[i] !== x[i]) return y[i] - x[i];
      return 0;
    });
  }


  /**
   * A group's edge the member keeps (WISP 902 § Transports): its packet, read in this run, says its app holds a native
   * listener there that this app runs too (`_tr`; an app publishes a native transport there only while it listens).
   * Each side picks the one edge it keeps on its own (`groupEdgesByRank`), and a member's pick is not this side's: this
   * side keeps that edge too, or the member's listener meets none here (the admin, its four group
   * listeners taken by two other groups, answered "no slot" to the edge its third group's member kept to it).
   */
  chosenByPeer(live: LiveLink, key?: NativeTransport): boolean {
    if (!live.stored.group || live.stored.groupEntry || live.peerSaidAt === undefined) return false;
    const theirs = live.stored.peerTransports ?? [];
    const common = TRANSPORTS.filter((t): t is NativeTransport => t !== "webrtc/1" && t in this.nativeFactories && theirs.includes(t));
    if (!key) return common.length > 0;
    // A link needs one native transport both run: the one it holds already, else the first (`TRANSPORTS`, Iroh
    // first) that has not failed to start here, not one of each.
    const failed = this.nativeFailed.has(live.stored.id);
    return (common.find(t => live.link?.availableTransports.includes(t)) ?? common.find(t => !(failed && live.transportErrors?.[t])) ?? common[0]) === key;
  }


  /** Group edges passed over as the one their group keeps (`groupAnchorsAnswered`), by link id: when. */
  readonly anchorPassedOver = new Map<string, number>();

  anchorPassed(live: LiveLink, now: number): boolean {
    return this.stateAge(live, "passed", this.anchorPassedOver.get(live.stored.id) ?? -Infinity, now) < GROUP_ANCHOR_PASSED_MS;
  }

  anchorCheckAt = 0;


  /**
   * A group's edge whose native listener has been up `GROUP_ANCHOR_ANSWER_MS` with no session, and whose member is there
   * and says in its packet it holds none for it: nobody answers it. Not one whose member is away: no other edge would
   * be answered either, and the one passed over gave its listener up and asked for none again once its member came
   * back, whose texts then came only through another member (a hub with no WebRTC, 2026-10-20); nor did passing stop
   * while every member was away, a listener moving from edge to edge every few minutes for nothing.
   */
  unanswered(live: LiveLink, now: number): boolean {
    const link = live.link;
    if (!link || link.isDataLinkOpen || !live.presence.online) return false;
    const up = (Object.keys(this.nativeFactories) as NativeTransport[]).filter(t => link.availableTransports.includes(t)).map(t => live.nativeUpAt?.[t] ?? now);
    if (!up.length || this.stateAge(live, "up", Math.min(...up), now) < GROUP_ANCHOR_ANSWER_MS) return false;
    return !this.chosenByPeer(live);
  }


  /**
   * Every few seconds, each group not on screen whose edges run native transports: the one edge it keeps has a
   * listener (or waits for one, `groupNativeWaiting`), and when its member has not answered it in
   * `GROUP_ANCHOR_ANSWER_MS` (it is there with no listener for it: all its own taken), the group keeps the next
   * one instead (in `groupEdgesByRank`'s order), whose member answers the edge it keeps
   * (`chosenByPeer`). Not while any edge of the group is live: the group is reachable through it. Every other one passed
   * over lately too: the one it keeps stays, without its listener going back and forth.
   */
  groupAnchorsAnswered(): void {
    const native = Object.keys(this.nativeFactories) as NativeTransport[], now = Date.now();
    if (!native.length || !waitOver(this.anchorCheckAt, GROUP_ANCHOR_CHECK_MS, now)) return;
    this.anchorCheckAt = now + GROUP_ANCHOR_CHECK_MS;
    const groups = new Set<string>();
    for (const live of this.node.links.values()) {
      const group = live.stored.group;
      if (group && !live.stored.groupEntry && live.link && !this.node.onScreen.has(`group:${group}`) && this.node["keepsGroupNative"](live.stored)) groups.add(group);
    }
    if (!groups.size) return;
    for (const groupId of groups) {
      const edges = this.node.groupEdgesByRank(groupId, this.node.groups.view(groupId));
      if (!edges.length || edges.some(live => live.link!.isDataLinkOpen)) continue;
      const [anchor, next] = edges;
      if (next && !this.anchorPassed(next, now) && this.node.unanswered(anchor, now)) {
        this.anchorPassedOver.set(anchor.stored.id, now);
        this.groupNativeWaiting.delete(anchor.stored.id);
        traceLink(anchor.myPubKeyZ32, "group-anchor-passed", { group: groupId });
        void this.passAnchor(anchor, next.stored.id);
        continue;
      }
      // The one it keeps has no listener (one passed over is its turn again, or none was free): it asks for one.
      // Not one already waiting for a slot or for its next try after a failed start (`retryNative`).
      const id = anchor.stored.id;
      if (!native.some(t => anchor.link!.availableTransports.includes(t)) && !this.groupNativeWaiting.has(id) && !this.nativeFailed.has(id)) {
        void this.node.ensureNativeEndpoints(id);
      }
    }
  }


  /** The edge passed over gives its listeners up (its member holds none for it), and the next one takes one now. */
  async passAnchor(passed: LiveLink, nextId: string): Promise<void> {
    const link = passed.link;
    for (const key of Object.keys(this.nativeFactories) as NativeTransport[]) {
      if (!link || !link.availableTransports.includes(key) || !link.canReleaseEndpoint(key)) continue;
      await link.releaseEndpoint(key).catch(() => {});
    }
    if (this.node.shuttingDown) return;
    this.groupNativeWaiting.add(nextId);
    await this.node.ensureNativeEndpoints(nextId);
  }


  /** A group opened on screen: its edges with no native listener take one as a chat on screen does, the one it keeps first. */
  groupOnScreen(groupId: string): void {
    const native = Object.keys(this.nativeFactories) as NativeTransport[];
    for (const live of this.node.groupEdgesByRank(groupId, this.node.groups.view(groupId))) {
      if (native.every(t => live.link!.availableTransports.includes(t))) continue;
      void this.node.ensureNativeEndpoints(live.stored.id);
    }
  }


  /**
   * `inUse`: a text is going or coming in the chat now, which counts as the chat on screen does for taking a listener.
   * `only`: what it answers on is that transport's start alone (each still starts); otherwise every one's.
   */
  ensureNativeEndpoints(linkId: string, inUse = false, only?: NativeTransport): Promise<void> {
    const expected = this.node.links.get(linkId)?.link;
    // Each transport's listener starts in that transport's own queue, the transports side by side. HyperDHT with its
    // DHT out of reach (UDP blocked, a VPN) takes 6 s to listen, and a browser's Iroh up to 10 s for its relay: in one
    // queue, every chat after the first waited that long per chat before its Iroh listener even started, and a chat
    // whose WebRTC cannot connect has nothing else to go live on.
    const starts = Object.entries(this.nativeFactories).map(([transport, factory]) => {
      const key = transport as NativeTransport;
      const operation = this.nativeTurn(key, linkId, inUse).then(() => factory ? this.startNativeEndpoint(linkId, expected, key, factory, inUse) : false)
        .finally(() => this.nextNativeTurn(key, true));
      this.nativeQueues.set(key, Promise.all([this.nativeQueues.get(key), operation.then(() => {}, () => {})]).then(() => {}));
      return operation;
    });
    const named = only ? Object.keys(this.nativeFactories).indexOf(only) : -1;
    const all = Promise.all(starts).then(full => {
      const live = this.node.links.get(linkId), link = live?.link;
      if (this.node.shuttingDown || !live || !link || link !== expected) return;
      // A group's link with no native endpoint because none was free: its member's row says so, and it is tried
      // again as slots free up (`retryNative`).
      const group = !!live.stored.group;
      if (group && this.node["keepsGroupNative"](live.stored)) {
        const waiting = full.includes("no-slot") && !link.availableTransports.some(t => t !== "webrtc/1");
        if (waiting) this.groupNativeWaiting.add(linkId); else this.groupNativeWaiting.delete(linkId);
      }
      // A chat or a group's link whose listener failed to start (Iroh's relay out of reach while the network was down)
      // tries again later. Started once, it stayed without it for as long as the app ran, unless its chat was opened
      // on screen: a CLI daemon's chats never were, and a contact with no WebRTC could not dial them any more.
      if ((group ? this.node["keepsGroupNative"](live.stored) : this.keepsNativeEndpoints(linkId, live.stored)) && full.includes("failed")) {
        // One whose listener went with the relay connection tries every few seconds while it keeps its claim: the relay
        // lets its key go any time within that.
        const wait = this.relayHeld(linkId, Date.now()) ? RELAY_HOLD_RETRY_MS
          : Math.min(Math.max(NATIVE_RETRY_MS, (this.nativeFailed.get(linkId)?.wait ?? 0) * 2), NATIVE_FAILED_MAX_MS);
        this.nativeFailed.set(linkId, { at: Date.now() + wait, wait });
      } else this.nativeFailed.delete(linkId);
      this.node.chatChanged(linkId);
    });
    if (named < 0) return all;
    void all.catch(() => {});
    return starts[named].then(() => {});
  }


  /**
   * A start's turn in its transport's queue: one at a time, in the order asked, but the chat in use (on screen, a text
   * going or coming in it, an edge of the group on screen) goes before the others waiting. With the relay out of reach
   * each start takes 10 s to fail, and the chat opened waited for every other chat's retry before its own started or
   * said why: 331 s with 40 chats.
   */
  nativeTurn(key: NativeTransport, linkId: string, inUse: boolean): Promise<void> {
    let lane = this.nativeTurns.get(key);
    if (!lane) this.nativeTurns.set(key, lane = { busy: false, waiting: [] });
    const turn = new Promise<void>(go => lane.waiting.push({ linkId, inUse, go }));
    this.nextNativeTurn(key);
    return turn;
  }

  /** `ended`: the start under way ended. The next one waiting starts: the first in use, or else the first asked. */
  nextNativeTurn(key: NativeTransport, ended = false): void {
    const lane = this.nativeTurns.get(key);
    if (!lane) return;
    if (ended) lane.busy = false;
    if (lane.busy || !lane.waiting.length) return;
    const onScreen = (linkId: string) => {
      const stored = this.node.links.get(linkId)?.stored;
      return !!stored && this.node.onScreen.has(stored.group ? `group:${stored.group}` : stored.id);
    };
    const next = lane.waiting.findIndex(start => start.inUse || onScreen(start.linkId));
    const [start] = lane.waiting.splice(Math.max(next, 0), 1);
    lane.busy = true;
    start.go();
  }


  /**
   * The listeners this app may hold for a transport: for Iroh's browser build sixteen (`IROH_WEB_SLOTS`), or 64 where
   * none of its relays is n0's (`IROH_WEB_OWN_RELAY_SLOTS`); eight for the others. They start one at a time either way.
   */
  nativeSlots(key: NativeTransport): number {
    if (key !== "iroh/1" || !this.node.options.irohWeb) return NATIVE_SLOTS;
    return onPublicIrohRelay(this.irohRelays) ? IROH_WEB_SLOTS : IROH_WEB_OWN_RELAY_SLOTS;
  }

  /** Of those, the most 1:1 chats hold: eight, or half of them where there are more. */
  chatNativeSlots(key: NativeTransport): number {
    return Math.max(NATIVE_SLOTS, this.nativeSlots(key) / 2);
  }

  /** Of those, what its groups' links may hold, all groups together. */
  groupNativeSlots(key: NativeTransport): number {
    return this.nativeSlots(key) - CHAT_NATIVE_SLOTS;
  }

  /**
   * The links its groups may have on an app with no WebRTC (`peerRoom`): the transport's listeners that 1:1 chats do
   * not hold, and what is kept for groups (`groupNativeSlots`) at least. Capped at that alone, a Desktop with no chats
   * opened four edges in a private group of seven, and the two members left out were never reached, even on screen
   * with half its listeners free: an edge of the group on screen takes a free listener, or a held one (WISP 902 § Transports).
   */
  groupNativeRoom(key: NativeTransport): number {
    let chats = 0;
    for (const live of this.node.links.values()) if (!live.stored.group && live.link?.availableTransports.includes(key)) chats++;
    return Math.max(this.groupNativeSlots(key), this.nativeSlots(key) - chats);
  }


  /**
   * One transport's listener for one chat, in that transport's queue. "no-slot" when a group's link found no slot free,
   * "failed" when the listener could not start.
   */
  async startNativeEndpoint(linkId: string, expected: GhostLink | null | undefined, key: NativeTransport,
    factory: (seedB64: string) => Promise<NativeEndpoint>, inUse: boolean): Promise<"no-slot" | "failed" | false> {
    const live = this.node.links.get(linkId), link = live?.link;
    // Nor a chat whose invite someone else used first: its listener is on the joiner's key every copy derives (`takenFromUs`).
    if (this.node.shuttingDown || !live?.stored.profile || live.stored.deliveryMode === "dht" || !link || link !== expected || link.takenFromUs) return false;
    // A group's link runs them only where one side has no WebRTC (`keepsGroupNative`).
    const group = !!live.stored.group;
    if (group && !this.node["keepsGroupNative"](live.stored)) return false;
    // Nor one other than the transport chosen for its group (`groupNatives`).
    if (group && !this.groupNatives(live.stored).includes(key)) return false;
    if (link.availableTransports.includes(key)) return false;
    // Nor a HyperDHT listener for a contact who is gone (`releaseGoneListeners`), unless the chat is in use.
    if (key === GONE_TRANSPORT && !inUse && this.contactGone(live, Date.now())) { live.goneListener = true; return false; }
    live.transportErrors ??= {};
    try {
      // The native SDKs each allow eight listeners, Iroh's browser build sixteen (`nativeSlots`). They go to the chats
      // and groups in use, least recently used first out (WISP 902 § Transports).
      const owners = [...this.node.links.values()].filter(other => other.link?.availableTransports.includes(key));
      const slots = this.nativeSlots(key), groups = owners.filter(other => other.stored.group).length;
      const now = Date.now();
      // Each group's view (newest message, hubs, admins), read once for this decision and only if needed: that one
      // group's, not every group's per edge.
      const views = new Map<string, GroupView | undefined>();
      const viewOf = (groupId: string) => {
        if (!views.has(groupId)) views.set(groupId, this.node.groups.view(groupId));
        return views.get(groupId);
      };
      const anchors = new Map<string, LiveLink | undefined>();
      const anchorOf = (groupId: string) => {
        if (!anchors.has(groupId)) anchors.set(groupId, this.node.groupEdgesByRank(groupId, viewOf(groupId))[0]);
        return anchors.get(groupId);
      };
      const onScreen = (other: LiveLink) => this.node.onScreen.has(other.stored.group ? `group:${other.stored.group}` : other.stored.id);
      const used = (other: LiveLink) => now - this.stateAge(other, "used", this.lastUsed(other, viewOf), now);
      // A group's edge past the one its group keeps while it is not on screen (`groupEdgesByRank`), and not one its
      // member keeps (`chosenByPeer`): that one this side answers as its own, past its own edges of other groups.
      const extra = (other: LiveLink) => !!other.stored.group && !other.stored.groupEntry && !onScreen(other) && anchorOf(other.stored.group) !== other
        && !this.chosenByPeer(other, key);
      const full = owners.length >= slots, entry = !!live.stored.groupEntry;
      // The slots of chats whose listener went with the relay connection stay theirs for a while (`relayHolds`): another
      // chat takes a free one only past them, unless it is in use, which may take a held one anyway.
      const claiming = key === "hyperdht/1" && this.relayHeld(linkId, now);
      const reserved = key !== "hyperdht/1" || inUse || this.node.onScreen.has(linkId) ? 0 : [...this.relayHolds.keys()].filter(id => {
        const other = this.node.links.get(id)?.link;
        return id !== linkId && this.relayHeld(id, now) && !!other && !other.availableTransports.includes(key);
      }).length;
      const free = slots - owners.length, chatFree = this.chatNativeSlots(key) - (owners.length - groups);
      if (reserved && free > 0 && (group || chatFree > 0) && (free <= reserved || (!group && chatFree <= reserved))) {
        traceLink(live.myPubKeyZ32, "native-held-for-relay", { transport: key, reserved, group });
        if (group) return "no-slot";
        throw new Error("All native connection slots are in use. This chat takes one once a chat live over one has been quiet for 2 minutes. Disconnect a native connection in another chat to free one now.");
      }
      // Such an edge takes a free listener only once its group's one has one, and within what 1:1 chats leave (all but
      // four); it never takes one that is held. One that finds none waits for a slot.
      if (group && extra(live) && (full || groups >= this.groupNativeSlots(key) || !anchorOf(live.stored.group!)?.link?.availableTransports.includes(key))) return "no-slot";
      // An entry session (a join) is short-lived and in use right then: it takes any free listener, past the groups'
      // room too (two groups with members held the four, and a third group's link let nobody in), or, every one held,
      // one from a group's edge past its group's one. Never a chat's, nor another group's one.
      if (entry && full && !owners.some(other => extra(other) && other.link?.canReleaseEndpoint(key))) return "no-slot";
      // A chat finds none free once every listener is taken, or the chats hold their eight (of Iroh's sixteen in a
      // browser; half of its 64 on relays that are not n0's).
      if (full || (!group && owners.length - groups >= this.chatNativeSlots(key))) {
        // Who may take one that is held: the chat in use (on screen, or a text going or coming in it), one paired in this
        // run and not live yet (as used when it was paired), an edge of the group on screen, and the one edge a group
        // keeps while it is not.
        const pairedFor = !group && live.pairedAt !== undefined ? this.stateAge(live, "paired", live.pairedAt, now) : Infinity;
        const paired = pairedFor < PAIRED_TAKES_MS ? now - pairedFor : undefined;
        const taking = group || this.node.onScreen.has(linkId) || inUse || paired !== undefined;
        const mine = taking && (inUse || onScreen(live)) ? now : Math.max(paired ?? 0, used(live));
        // First a group's edge past its group's one that carries no session, any chat taking it: the group stays
        // reachable through the one it keeps (mesh catch-up), and the edge waits for another.
        const groupVictim = !full ? undefined : owners.filter(other => other !== live && extra(other) && other.link?.canReleaseEndpoint(key))
          .sort((a, b) => (a.link?.isDataLinkOpen ? 1 : 0) - (b.link?.isDataLinkOpen ? 1 : 0) || used(a) - used(b))[0];
        // Then, for one that may take, from the chat or group unused longest, once that is NATIVE_HOLD_MS and longer
        // than the one taking: not on screen, no text in it, nor its listener taken moments ago. Two used within that
        // time never take each other's (no ping-pong); one that lost its listener takes one again once it is in use.
        // Past the chats' eight of Iroh's sixteen in a browser, only a chat's helps. A take dated after now was before the
        // device clock went back: long ago.
        const quiet = (other: LiveLink) => other !== live && (full || !other.stored.group) && !other.stored.groupEntry && !onScreen(other)
          && sinceRepeat(other.nativeTakenAt?.[key] ?? 0, now) >= NATIVE_HOLD_MS && used(other) <= now - NATIVE_HOLD_MS && used(other) < mine;
        // One that carries no session first.
        const victim = groupVictim ?? (taking ? owners.filter(other => quiet(other) && other.link?.canReleaseEndpoint(key))
          .sort((a, b) => used(a) - used(b))[0] : undefined);
        // Every one carrying a session: the one unused longest (its session too, NATIVE_HOLD_MS at least), a group's
        // edge past its one first, and never one with a call on or a file moving. Only for a chat that can go live no
        // other way: one whose contact has WebRTC, on an app with WebRTC, ends nobody's session. A group's edge runs
        // a native transport only where it can go live no other way (`keepsGroupNative`).
        const idle = victim || !taking || (!group && !this.reachedOnlyNatively(live)) ? undefined : owners
          .filter(other => quiet(other) && !this.node.fileDesk.moving(other.stored.id) && other.link?.canYieldEndpoint(key, NATIVE_HOLD_MS))
          .sort((a, b) => Number(extra(b)) - Number(extra(a)) || Math.max(used(a), a.link!.lastActivityAt) - Math.max(used(b), b.link!.lastActivityAt))[0];
        const idleFor = idle ? now - idle.link!.lastActivityAt : 0;
        if (idle && await idle.link!.yieldEndpoint(key, NATIVE_HOLD_MS)) {
          traceLink(live.myPubKeyZ32, "native-take", { transport: key, idle: idleFor, active: this.node.onScreen.has(linkId), group });
          idle.transportErrors ??= {};
          idle.transportErrors[key] = "Listener given to a chat in use: this one was quiet. Open this chat to take one back; your messages and transport identity are saved.";
          if (idle.stored.group) this.groupNativeWaiting.add(idle.stored.id);
          this.node.chatChanged(idle.stored.id);
        } else if (!victim) {
          traceLink(live.myPubKeyZ32, "native-no-slot", { transport: key, active: this.node.onScreen.has(linkId), group });
          if (group) return "no-slot";
          // Only waiting to get back the listener that went with the relay connection: it tries again in a moment,
          // and keeps saying why it went (the relay's answer), not that the slots are in use.
          if (claiming) return "failed";
          // Each busy for now (dialling, switching, carrying a session): the chat on screen asks again in a moment.
          if (this.node.onScreen.has(linkId)) this.retryActiveSlot(linkId);
          throw new Error("All native connection slots are in use. This chat takes one once a chat live over one has been quiet for 2 minutes. Disconnect a native connection in another chat to free one now.");
        } else {
          await victim.link!.releaseEndpoint(key);
          victim.transportErrors ??= {};
          victim.transportErrors[key] = "Listener released for another chat. Open this chat to restore it; your messages and transport identity are saved.";
          if (victim.stored.group) this.groupNativeWaiting.add(victim.stored.id);
          this.node.chatChanged(victim.stored.id);
        }
        // Not taken straight back (no ping-pong).
        live.nativeTakenAt = { ...live.nativeTakenAt, [key]: Date.now() };
      }
      if (this.node.shuttingDown || live.link !== link) return false;
      const stored = live.stored.transportSeeds?.[key];
      const seed = stored ?? createIdentity().seedB64;
      // Kept before anything is awaited: another transport's listener for this chat starts beside this one, and
      // each must write the seeds the other already drew. One already stored is not written again: with Iroh's relay
      // out of reach, the failed starts' retries wrote a chat's row back unchanged every 10 s (bug hunt, 2026-11-08).
      if (!stored) {
        const transportSeeds = { ...live.stored.transportSeeds, [key]: seed };
        live.stored = { ...live.stored, transportSeeds };
        await this.node.storage.patchLink(linkId, { transportSeeds });
      }
      // A stop does not wait for a listener still starting (HyperDHT takes seconds to listen on a busy machine, and a
      // daemon stopped soon after it started waited 3 to 5 s for it): it is closed once it is up, its seed already saved.
      const starting = factory(seed);
      const endpoint = await Promise.race([starting, this.node.stopping]);
      if (!endpoint) { void starting.then((late) => late.close(), () => {}); return false; }
      if (this.node.shuttingDown || live.stored.deliveryMode === "dht" || live.link !== link || !this.node.links.has(linkId) || link.takenFromUs) { await endpoint.close(); return false; }
      link.registerEndpoint(endpoint);
      this.relayHolds.delete(linkId);
      // A relayed listener that goes with the relay connection (not one let go here, whose close says nothing): the chat
      // keeps first claim on a slot while the relay may still hold its key on the old connection.
      if (key === "hyperdht/1" && this.relaysHyperdht) {
        const gone = endpoint.onUnavailable;
        endpoint.onUnavailable = () => {
          if (this.node.links.get(linkId)?.link === link) this.relayHolds.set(linkId, Date.now() + RELAY_HOLD_MS);
          gone?.();
        };
      }
      // Back after it was let go for a contact who was gone: the contact is dialled now (`knockOnReturn`).
      if (key === GONE_TRANSPORT && live.goneListener) { live.goneListener = false; link.knockOnReturn(key); }
      if (group) live.nativeUpAt = { ...live.nativeUpAt, [key]: Date.now() };
      delete live.transportErrors[key];
      // The record says how to dial it, so a contact whose WebRTC never connects can try it (WISP 03).
      this.node.capsChanged(linkId);
      // Told now: the chat need not wait for a slower transport's listener to say it runs this one.
      this.node.chatChanged(linkId);
    } catch (error) {
      live.transportErrors[key] = error instanceof Error ? error.message : "Native adapter could not start. Reopen this chat to retry.";
      return "failed";
    }
    return false;
  }


  /**
   * The order saved chats start in, which is the order they take native listeners in (`NATIVE_SLOTS` per transport):
   * the 1:1 chats written in, or live, most recently first, then the group links in the order given. In the order they were
   * stored, an app with more paired chats than slots left a chat that was live a moment before with no listener, and a
   * contact with no WebRTC (the Linux Desktop) never reached it again (Omarchy, 2026-09-30: "On DHT · retrying live" for
   * minutes after both apps restarted). Not "live when this app last ran" first: a chat that heard its contact leave as
   * both quit is not.
   *
   * On an app with WebRTC, the chats whose contact has none (its capability record lists no `webrtc/1`: a Linux Desktop,
   * a CLI with WebRTC off) come first, each class in that order: they reach this app over a native transport or not
   * live at all, while a contact with WebRTC still has it when no listener is left here.
   *
   * The chats before every group link, whatever order they come in: leaving limited mode, the network back on and
   * "Hide my IP" switched start the links in the engine's order, every private group's edges first, and with 10 mesh
   * groups of 32 the chat about to be opened waited for 310 edges to derive their keys and seal their records.
   *
   * Chats last live in the same millisecond (a restart brings many back on one round of relay answers) go in the order
   * of their ids, whatever order they come in: the line was the caller's list before (the stored order at start, the
   * order chats were added in when the network came back), so which of them took the first turns hung on who asked.
   */
  nativeStartOrder(linkIds: string[]): string[] {
    const isChat = (id: string) => { const stored = this.node.links.get(id)?.stored; return !!stored && !stored.group; };
    const rtc = this.node["contactRtc"]();
    const rank = new Map(linkIds.filter(isChat).map(id => {
      const live = this.node.links.get(id)!;
      const theirs = live.stored.capsState?.peer?.transports ?? live.stored.peerTransports;
      return [id, { recent: Math.max(live.lastMessageAt, this.transportLogOf(live)?.lastLiveAt ?? 0),
        nativeOnly: rtc && !!theirs && !theirs.includes("webrtc/1") }] as const;
    }));
    const chats = [...rank.keys()].sort((a, b) => {
      const x = rank.get(a)!, y = rank.get(b)!;
      return Number(y.nativeOnly) - Number(x.nativeOnly) || y.recent - x.recent || (a < b ? -1 : a > b ? 1 : 0);
    });
    chats.forEach((id, place) => traceLink(this.node.links.get(id)!.myPubKeyZ32, "native-order", { place, ...rank.get(id) }));
    return [...chats, ...linkIds.filter(id => !rank.has(id))];
  }


  /**
   * A chat started as "live when this app last ran" (it resumes, and knocks): if this run is not live in it within
   * `RESUME_SPENT_MS`, its history says that stretch is over, so the next start does not resume it again.
   */
  readonly resumeTimers = new Map<string, ReturnType<typeof setTimeout>>();

  watchResume(linkId: string, link: GhostLink): void {
    const before = this.resumeTimers.get(linkId);
    if (before) clearTimeout(before);
    this.resumeTimers.set(linkId, setTimeout(() => {
      this.resumeTimers.delete(linkId);
      const live = this.node.links.get(linkId);
      // Only this link's window: one stopped since (the network went and came back) left the chat waiting its turn
      // again, and taking it out of the line then left it never started, offline until opened or written to.
      if (!live || live.link !== link) return;
      // Its window is over, live or not: the next chat in line takes its turn.
      this.resumeTurns.finished(linkId);
      const log = this.transportLogOf(live);
      if (this.node.shuttingDown || !log) return;
      if (!log.notBackAfterRestart(Date.now())) return;
      traceLink(live.myPubKeyZ32, "resume-spent", {});
      this.saveTransportLog(live, log);
    }, RESUME_SPENT_MS));
  }


  /** The chats back after a restart, resuming a few at a time (`RESUMES_AT_ONCE`). */
  resumeLine?: ResumeTurns;

  get resumeTurns(): ResumeTurns {
    return this.resumeLine ??= new ResumeTurns(this.node.options.resumesAtOnce ?? RESUMES_AT_ONCE, (linkId) => {
      const live = this.node.links.get(linkId);
      if (!live || live.link || !this.node.networkOn || this.node.shuttingDown) return false;
      this.node.startLink(linkId);
      return !!live.link;
    });
  }

  /** A chat that resumes when it starts: it was live when this app last ran (`resumeHere`). */
  resumesAtStart(live: LiveLink): { resume?: PairedTransport; floor?: number } {
    const { stored } = live;
    return stored.pairedPeerKey && stored.deliveryMode !== "dht" && !stored.group
      ? resumeHere(this.transportLogOf(live), this.transportsHere(), stored.peerTransports ?? live.caps?.peer?.transports) : {};
  }


  /**
   * A chat on screen found every native slot busy: it tries again in a moment, while it stays on screen. One timer per
   * chat: two tabs on two chats each count (`setOnScreen`), and one chat's retry no longer takes the other's away.
   */
  readonly activeSlotRetries = new Map<string, ReturnType<typeof setTimeout>>();

  retryActiveSlot(linkId: string): void {
    clearTimeout(this.activeSlotRetries.get(linkId));
    this.activeSlotRetries.delete(linkId);
    if (this.node.shuttingDown) return;
    this.activeSlotRetries.set(linkId, setTimeout(() => {
      this.activeSlotRetries.delete(linkId);
      if (this.node.onScreen.has(linkId) && !this.node.shuttingDown) void this.node.ensureNativeEndpoints(linkId);
    }, ACTIVE_SLOT_RETRY_MS));
  }


  /** Group links waiting for a free native slot (`ensureNativeEndpoints`), by link id. */
  readonly groupNativeWaiting = new Set<string>();

  /**
   * Whether a 1:1 chat's contact is gone: no packet read in this run that says it is online for `NATIVE_GONE_MS` (since
   * the chat started, before the first), and the chat neither live, nor on screen, nor used in that time (a text either
   * way, opened), nor paired in this run and not live yet. Nor while its packet cannot be read (`contactUnread`): the
   * contact may be back and only out of sight. With the Pkarr relays down, a contact back on the HyperDHT dialled a
   * listener let go here, and no read said it was online: the chat stayed offline for the whole outage, both apps up.
   */
  contactGone(live: LiveLink, now: number): boolean {
    if (live.stored.group || live.presence.online || live.link?.isDataLinkOpen || live.pairedAt !== undefined) return false;
    if (this.contactUnread(live)) return false;
    if (this.node.onScreen.has(live.stored.id)) return false;
    const seen = Math.max(live.onlineSeenAt ?? 0, this.node.openedAt.get(live.stored.id) ?? 0, live.lastMessageAt);
    return this.stateAge(live, "seen", seen, now) >= NATIVE_GONE_MS;
  }

  /** The last read of the contact's packet failed (the Pkarr relays out of reach), as its link says (`onDiscoveryError`). */
  contactUnread(live: LiveLink): boolean {
    return !!live.discoveryError?.includes("Could not read discovery");
  }

  goneCheckAt = 0;

  /**
   * Every `NATIVE_GONE_CHECK_MS`, the 1:1 chats whose contact is gone (`contactGone`) let their HyperDHT listener go, as
   * one whose slot another chat takes does (its record then says it runs none). Not one dialling or switching
   * (`canReleaseEndpoint`).
   */
  releaseGoneListeners(): void {
    const now = Date.now();
    if (!this.nativeFactories[GONE_TRANSPORT] || !waitOver(this.goneCheckAt, NATIVE_GONE_CHECK_MS, now)) return;
    this.goneCheckAt = now + NATIVE_GONE_CHECK_MS;
    for (const live of this.node.links.values()) {
      const link = live.link;
      if (!link || !link.availableTransports.includes(GONE_TRANSPORT) || !this.contactGone(live, now) || !link.canReleaseEndpoint(GONE_TRANSPORT)) continue;
      live.goneListener = true;
      traceLink(live.myPubKeyZ32, "native-gone", { transport: GONE_TRANSPORT, seen: now - (live.onlineSeenAt ?? 0) });
      void link.releaseEndpoint(GONE_TRANSPORT).then(() => this.node.chatChanged(live.stored.id), () => {});
    }
  }

  /**
   * The contact of a chat whose HyperDHT listener was let go is back (`releaseGoneListeners`): it listens again (and
   * dials the contact once it does, `startNativeEndpoint`).
   */
  listenAgain(live: LiveLink): void {
    const link = live.link;
    if (this.node.shuttingDown || !link || link.availableTransports.includes(GONE_TRANSPORT) || !this.keepsNativeEndpoints(live.stored.id, live.stored)) return;
    void this.node.ensureNativeEndpoints(live.stored.id);
  }


  groupNativeRetryAt = 0;

  /** Chats and group links whose native listener failed to start, by link id: when each tries again, and how long it waited last. */
  readonly nativeFailed = new Map<string, { at: number; wait: number }>();

  /** Of those, the ones whose start is queued or under way: a transport's starts go one after another. */
  readonly nativeRetrying = new Set<string>();

  /**
   * Now and then, the group links that found no free native slot try again: a chat or another group may have let one go.
   * Chats and group links whose listener failed to start try again once their wait is over.
   */
  retryNative(): void {
    this.groupAnchorsAnswered();
    this.moveNative();
    this.releaseGoneListeners();
    const now = Date.now();
    for (const [linkId, failed] of this.nativeFailed) {
      if (!waitOver(failed.at, failed.wait, now) || this.nativeRetrying.has(linkId)) continue;
      if (!this.node.links.get(linkId)?.link) { this.nativeFailed.delete(linkId); continue; }
      // Not again while this start waits or is under way: with its relay out of reach each start takes 10 s to fail
      // (Iroh's online wait, the HyperDHT relay's open wait), and with 20 chats a start queued again every 15 s kept
      // the queue growing for as long as the relay stayed away.
      failed.at = now + failed.wait;
      this.nativeRetrying.add(linkId);
      void this.node.ensureNativeEndpoints(linkId).finally(() => this.nativeRetrying.delete(linkId));
    }
    if (!this.groupNativeWaiting.size || !waitOver(this.groupNativeRetryAt, NATIVE_RETRY_MS, now)) return;
    this.groupNativeRetryAt = now + NATIVE_RETRY_MS;
    for (const linkId of [...this.groupNativeWaiting]) {
      if (!this.node.links.get(linkId)?.link) { this.groupNativeWaiting.delete(linkId); continue; }
      void this.node.ensureNativeEndpoints(linkId);
    }
  }

  stopTimers(): void {
    if (this.relayRetry) { clearTimeout(this.relayRetry); this.relayRetry = null; }
    for (const timer of this.activeSlotRetries.values()) clearTimeout(timer);
    this.activeSlotRetries.clear();
    for (const timer of this.resumeTimers.values()) clearTimeout(timer);
    this.resumeTimers.clear();
    this.resumeLine?.clear();
    this.stopGroupEntries();
  }
}
