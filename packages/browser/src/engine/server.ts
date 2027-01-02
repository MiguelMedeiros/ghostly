import { BURST_RING_MS, parseCallSignal, QUICK_REDIAL_MS } from "@ghostly/core";
import type { MessageChanges } from "../shared/messageChanges";
import type { AttachMark, AttentionEvent, EngineEvent, RpcRequest, RpcResponse } from "../shared/rpc";
import type { MessagePage, StoredMessage } from "../shared/types";
import { idbStoragePort, type StoragePort } from "./db";
import { errorLine, profileOpenFailure } from "../shared/idb";
import type { PeerServer, PeerStopOptions } from "../devices/linkOnly";
import { GhostlyNode, LIMITED_MODE_ERROR, LIMITED_MODE_METHODS, type NodeOptions } from "./node";

/**
 * How long after a page's hang-up its `null` is still that hang-up's clear: a page sends it 5 s after (useWebRTC), later
 * in a tab whose timers are held back, and never as late as a call that rings since rings out (a minute).
 */
const HANG_UP_CLEAR_MS = 30_000;

/**
 * The peer plus what it takes to serve UI clients: answer their calls, and
 * tell every one of them what changes. How clients are attached (an extension
 * port, a function call in the same page) is the host's business.
 */
export interface EngineClientSink {
  post(message: EngineEvent | RpcResponse): void;
}

export class EngineServer implements PeerServer {
  /** The whole engine: never made on a device that is not the active one (`devices/peer.ts` decides, WISP 06 § The gate). */
  readonly gated = false;
  readonly node: GhostlyNode;
  readonly ready: Promise<void>;
  private readonly storage: StoragePort;
  private readonly clients = new Set<EngineClientSink>();
  /**
   * Per client, the chats and groups whose whole history it was sent. It hears only what changes in those; one it
   * does not have yet is sent first (read once, when its first change comes), then what changes: whole, or as its newest
   * page to a client that attached for those (`newest`), which gets a group only as it changes until it asks for it.
   */
  private readonly histories = new WeakMap<EngineClientSink, Set<string>>();
  /** The clients that attached with `newest`, and how many rows of a chat they get before they ask for the rest. */
  private readonly newest = new WeakMap<EngineClientSink, number>();
  /** Per chat or group, what is still being sent (a whole history being read): what comes next waits for it. */
  private readonly sending = new Map<string, Promise<void>>();
  /**
   * Per chat, the contact's call offer that nothing here has answered yet. A client that attaches while it rings hears
   * it too: the extension's peer runs with no tab open, and a tab opened during the ring used to show no call. `at`: when
   * it came, on the monotonic clock: it began to ring then.
   */
  private readonly offers = new Map<string, { signal: string; at: number }>();
  /**
   * Per client, the chats whose last call signal from it was a hang-up, and when (on the monotonic clock). The `null`
   * that clears it a few seconds later (`HANG_UP_CLEAR_MS`) is about that call: it leaves a call that rings since alone.
   */
  private readonly hungUp = new WeakMap<EngineClientSink, Map<string, number>>();
  /**
   * The clients a call is on in (`setCallOn`): the engine hears whether any is, so a handoff waits for every page's
   * call (WISP 06 § States and events). A client that goes away (a tab closed mid-call) is taken out with it.
   */
  private readonly onCall = new Set<EngineClientSink>();
  /**
   * The clients whose last presence word (`setPresence`) was `active`: the engine hears `idle` only once none is, so a
   * tab hidden, locked or closed does not tell the contacts the profile is idle while another tab is in use. A client
   * that goes away is taken out with it.
   */
  private readonly present = new Set<EngineClientSink>();
  /**
   * Per client, the chat or group it shows (`setActiveLink`): the engine's chats on screen are all of them, and a client
   * that goes away (a tab closed or moved elsewhere, which says nothing first) takes its own with it.
   */
  private readonly shown = new Map<EngineClientSink, string>();
  /** How many history changes the engine told; per chat or group, the count at its last one (`historyMark`). */
  private changes = 0;
  private readonly changedAt = new Map<string, number>();
  /** This engine among the ones a page's mark (`AttachMark`) may come from: another counts its changes from nothing. */
  readonly epoch: string = crypto.randomUUID();
  /** The clients that attached for marks, once their attach was sent, and the last mark each was told. */
  private readonly marking = new Map<EngineClientSink, number>();
  /** A mark is on its way to them: it waits for what changed to be sent. */
  private markDue = false;
  /**
   * An attention event while no client is attached to hear it: the host tells the person itself. The extension's peer
   * runs with no tab open, and a message that came then showed nothing until Ghostly was opened.
   */
  unheardAttention?: (event: AttentionEvent) => void;
  /**
   * A contact's call that rings while no client is attached (`signal`, its offer), and the end of one told so (`null`:
   * the contact hung up, or a page that opened since answered or declined it): the host tells the person itself, as it
   * does a message (`unheardAttention`). A ring nobody answers sends nothing more: the host ends it after the app's ring.
   */
  unheardCall?: (linkId: string, signal: string | null) => void;
  /**
   * A contact's call that rang with no client attached and was missed (`offer`): the contact hung up before any page
   * answered it, or it was held back as a quick redial (`QUICK_REDIAL_MS`). Only a page wrote its Missed call line, so
   * one that rang with every tab closed left nothing once its notification went: the host keeps the line, as a page
   * would have (useWebRTC). Not when a page attached meanwhile: that page rang it, and writes it.
   */
  unheardMissed?: (linkId: string, offer: string) => void;
  /** The chats whose ringing call the host was told of (`unheardCall`) and not yet of its end: when it began to ring, and its offer. */
  private readonly unheardRings = new Map<string, { at: number; offer: string }>();
  /**
   * Per chat, when the contact's last call told to the host was missed after it barely rang, or held back since
   * (`QUICK_REDIAL_MS`, on the monotonic clock): the next one that comes this soon is not told, as a page does not ring it.
   */
  private readonly unheardMissedAt = new Map<string, number>();

  /**
   * `keepNewest`: the start keeps each chat's and group's newest rows that many, from the whole histories it reads anyway,
   * for `takeStartNewest` (the CLI's event check at start, which read them again).
   */
  constructor(options: NodeOptions & { keepNewest?: number } = {}) {
    this.storage = options.storage ?? idbStoragePort;
    if (options.keepNewest) this.storage.keepNewest(options.keepNewest);
    this.node = new GhostlyNode(
      {
        onAttention: (event) => (this.clients.size ? this.broadcast({kind:"attention", event}) : this.unheardAttention?.(event)),
        onState: (state) => this.broadcast({ kind: "state", state }),
        onMessages: (linkId, messages) => { this.changed(linkId); void this.inOrder(linkId, () => this.sendHistory(linkId, messages)).catch(() => {}); },
        onMessageChanges: (linkId, changes) => { this.changed(linkId); void this.inOrder(linkId, () => this.sendChanges(linkId, changes)).catch(() => {}); },
        onCallSignal: (linkId, signal) => {
          const kind = signalKind(signal);
          if (kind === "o") this.offers.set(linkId, { signal, at: performance.now() });
          else this.offers.delete(linkId);
          this.broadcast({ kind: "call-signal", linkId, signal });
          // With no page to ring, the host does (the extension's peer runs with no tab open); and stops once it ends.
          if (kind === "o" && !this.clients.size && parseCallSignal(signal)?.t === "o") this.ringUnheard(linkId, signal);
          else if (kind === "h") this.unheardRingEnded(linkId, true);
        },
        // A member's signal in a private group's call (WISP 603): to the pages, where the call runs. Never stored.
        onGroupP2PCallSignal: (groupId, signal) => this.broadcast({ kind: "group-call-p2p-signal", groupId, signal }),
        // A contact's mini-app frame (WISP 1200 § In a chat): to the pages, where the app runs. Never stored.
        onAppFrame: (linkId, event) => this.broadcast({ kind: "app-frame", linkId, event }),
        // A range the contact's app asks of a served file: the page that served it reads it and answers.
        onAppRange: (linkId, range) => this.broadcast({ kind: "app-range", linkId, range }),
        // An update check of the installed apps ran: the pages read them again, and stop one it stopped.
        onAppsChecked: ({ stores }) => this.broadcast({ kind: "apps-checked", stores }),
        // Another device took the turn (WISP 06): the pages show the standby screen and start again into the gate.
        onDeviceGate: (gate) => this.broadcast({ kind: "device-gate", gate }),
      },
      options,
    );
    this.ready = this.node.start();
    // A start that fails is told to each client as it attaches; nothing else may be left to report it as unhandled.
    // Nobody takes what it kept then.
    this.ready.catch(() => { if (options.keepNewest) this.storage.keepNewest(0); });
  }

  /**
   * Once the engine has started: per chat or group, its newest rows (`keepNewest`) as `messagePage` reads them, from the
   * history or tip window the start read. A history written since that read is not in it; one changed since the engine
   * was made may be (`historyChanged` says). Keeping stops: a second call gets none.
   */
  takeStartNewest(): Map<string, MessagePage> {
    return this.storage.takeNewest();
  }

  /** A point in the engine's history changes: a history read after it can be handed to `attach` as read. */
  get historyMark(): number {
    return this.changes;
  }

  /** Whether a chat's or group's history changed after `mark` (`historyMark`); with none, since this engine was made. */
  historyChanged(id: string, mark = 0): boolean {
    return (this.changedAt.get(id) ?? 0) > mark;
  }

  /**
   * `read`: the chats and groups whose whole history the client read itself, after `mark` (`historyMark`). One that has
   * not changed since is not read and sent again: the client hears only what changes in it from now on.
   * `newest`: each chat's newest rows that many (`messagePage`), not its whole history, which the client asks for when
   * it needs it (`HistoryRequest`). What changes in the chat goes to it on top of that page.
   * `marks`: the client is told a `mark` once its attach was sent, and again as changes settle. With `since`, a mark of
   * this engine's it was told, a chat that has not changed since is not sent: it has it (the extension's pages mirror
   * every chat into the stored chats they share). Its newest page goes with its first change, as a chat's the client
   * does not have.
   * `restored`: the snapshot is sent once the chats are restored (`GhostlyNode.restored`), not once the start is over (its
   * links started too: seconds at hundreds of chats). A start that fails after that is told to the client then.
   */
  attach(client: EngineClientSink, read?: { mark: number; ids: Iterable<string> }, scope: { newest?: number; marks?: boolean; since?: AttachMark; restored?: boolean } = {}): void {
    this.clients.add(client);
    const sent = new Set<string>();
    if (read) for (const id of read.ids) if ((this.changedAt.get(id) ?? 0) <= read.mark) sent.add(id);
    this.histories.set(client, sent);
    if (scope.newest) this.newest.set(client, scope.newest);
    else this.newest.delete(client);
    const since = scope.since?.epoch === this.epoch && typeof scope.since.mark === "number" ? scope.since.mark : undefined;
    let failed = false;
    // The peer never started (the profile's database did not open): the client is told why, so the app says so
    // instead of showing a chat list that looks alive. Before, this was dropped here and nothing was said.
    const fail = (error: unknown) => {
      if (failed) return;
      failed = true;
      this.post(client, { kind: "start-failed", failure: profileOpenFailure(error) });
    };
    if (scope.restored) this.ready.catch(fail);
    void (scope.restored ? this.node.restored : this.ready).then(async () => {
      if (!this.clients.has(client) || failed) return;
      client.post({ kind: "state", state: this.node.getState() });
      // A call still ringing; one too old to answer is forgotten (the client would refuse it too).
      for (const [linkId, { signal }] of this.offers) {
        if (parseCallSignal(signal)?.t === "o") client.post({ kind: "call-signal", linkId, signal });
        else this.offers.delete(linkId);
      }
      const skipped: string[] = [];
      for (const link of this.node.getState().links) {
        if (sent.has(link.id)) continue;
        if (since !== undefined && (this.changedAt.get(link.id) ?? 0) <= since) {
          skipped.push(link.id);
          continue;
        }
        await this.inOrder(link.id, async () => {
          if (!this.clients.has(client)) return;
          client.post(scope.newest ? await this.newestOf(link.id, scope.newest) : this.historyEvent(link.id, await this.node.getMessages(link.id)));
          this.histories.get(client)?.add(link.id);
        });
      }
      if (!scope.marks && !scope.since) return;
      const mark = await this.settledMark();
      if (!this.clients.has(client)) return;
      this.marking.set(client, mark);
      client.post({ kind: "mark", epoch: this.epoch, mark, ...(since !== undefined && { skipped }) });
    }, fail).catch(() => {
      // The client went away mid-snapshot (dropped, as broadcast does).
      this.clients.delete(client);
    });
  }

  stop(options: PeerStopOptions = {}): Promise<void> {
    return this.node.shutdown({ quitting: options.quitting === true });
  }

  detach(client: EngineClientSink): void {
    this.clients.delete(client);
    this.histories.delete(client);
    this.marking.delete(client);
    if (this.shown.delete(client) && this.clients.size > 0) this.node.setOnScreen(this.shown.values());
    if (this.clients.size === 0) {
      this.shown.clear();
      this.node.setActiveLink({ linkId: null });
      // Apps run in the pages: with none left, none runs, and the contacts hear so.
      this.node.appsCloseAll();
      // A contact's call still ringing in the last page, which leaves it to ring out on the caller's side and writes no
      // Missed call line (useWebRTC on `pagehide`): it rang with no page from now on, and its hang-up keeps the line
      // (`unheardMissed`). Not told as ringing anew: the page rang it, and the person left it.
      for (const [linkId, { signal, at }] of this.offers) {
        if (parseCallSignal(signal)?.t !== "o") this.offers.delete(linkId);
        else if (!this.unheardRings.has(linkId)) this.unheardRings.set(linkId, { at, offer: signal });
      }
    }
    if (this.onCall.delete(client)) this.node.setCallOn({ on: this.onCall.size > 0 });
    if (this.present.delete(client) && this.present.size === 0) this.node.setPresence({ presence: "idle" });
  }

  async handle(client: EngineClientSink, request: RpcRequest): Promise<void> {
    if (request?.kind !== "request") return;
    const response: RpcResponse = { kind: "response", id: request.id };
    // This app answered, declined or called in that chat: the contact's offer is not one to ring for any more.
    if (request.method === "setCallSignal") this.callHandled(client, request.params);
    let params: unknown = request.params;
    // One page's call: the engine is told whether a call is on in any of them.
    if (request.method === "setCallOn") {
      if ((request.params as { on?: unknown } | undefined)?.on === true) this.onCall.add(client);
      else this.onCall.delete(client);
      params = { on: this.onCall.size > 0 };
    }
    // One page's presence: `active` is told as it comes (it keeps the engine from going idle by itself); another word
    // only once no page is active, else it is answered and not told.
    let tell = true;
    if (request.method === "setPresence") {
      if ((request.params as { presence?: unknown } | undefined)?.presence === "active") this.present.add(client);
      else {
        this.present.delete(client);
        tell = this.present.size === 0;
      }
    }
    try {
      // The passphrase the start waits for (WISP 04, Encrypted profile): answered while every other call waits for it.
      if (request.method === "unlockProfile") response.result = await this.node.unlockProfile(params as { passphrase: string });
      else {
        // A group's newest page and its history are reads of the store: they answer once the groups are loaded, not after
        // every chat's whole history is read and every link started. A group shown at start stayed empty until then.
        await (readsGroupHistory(request) ? Promise.race([this.ready, this.node.groupsRead]) : this.ready);
        const method = this.node[request.method] as (params: unknown) => unknown;
        if (typeof method !== "function") throw new Error(`Unknown method: ${request.method}`);
        // Limited mode (WISP 06): only what reads history, writes messages and changes settings.
        if (this.node.limited && !LIMITED_MODE_METHODS.has(String(request.method))) throw new Error(LIMITED_MODE_ERROR);
        if (request.method === "setActiveLink") response.result = this.show(client, params);
        else if (tell) response.result = await method.call(this.node, params);
      }
    } catch (error) {
      response.error = errorLine(error);
      const code = (error as { code?: unknown } | undefined)?.code;
      if (typeof code === "string") response.code = code;
    }
    try {
      client.post(response);
    } catch {
      // the client went away
    }
  }

  /** One client's chat or group on screen (none: `linkId` null): the engine hears every client's, this one's just opened. */
  private show(client: EngineClientSink, params: unknown): void {
    const linkId = (params as { linkId?: unknown } | undefined)?.linkId;
    if (typeof linkId === "string" && linkId) {
      if (this.clients.has(client)) this.shown.set(client, linkId);
    } else this.shown.delete(client);
    this.node.setOnScreen(this.shown.values(), typeof linkId === "string" && linkId && this.shown.has(client) ? linkId : null);
  }

  /**
   * Sends what one chat or group needs sent after what is still being sent for it, or at once when nothing is: its
   * events reach each client in the order they happened. The step's failure is the caller's; the next step runs anyway.
   */
  private inOrder(linkId: string, step: () => void | Promise<void>): Promise<void> {
    const before = this.sending.get(linkId);
    if (before) return this.track(linkId, before.then(step));
    try {
      const result = step();
      return result instanceof Promise ? this.track(linkId, result) : Promise.resolve();
    } catch (error) {
      return Promise.reject(error);
    }
  }

  /** A chat's newest page, as a `messages` event: `more` when older rows are left out. */
  private async newestOf(linkId: string, limit: number): Promise<EngineEvent> {
    const page = await this.node.messagePage({ linkId, limit });
    return this.historyEvent(linkId, page.messages, page.more);
  }

  /**
   * A chat's or group's whole history, to this client alone as a `messages` event, after what is still being sent for it
   * (a `HistoryRequest`, which the host hands here): what changes while it is read follows it. A group's, once the groups
   * are read, as `groupMessages` answers: a group that opens while the engine starts is not left on its newest page.
   */
  async history(client: EngineClientSink, linkId: unknown): Promise<void> {
    if (typeof linkId !== "string" || !this.clients.has(client)) return;
    try {
      await (linkId.startsWith("group:") ? Promise.race([this.ready, this.node.groupsRead]) : this.ready);
      await this.inOrder(linkId, async () => {
        if (!this.clients.has(client)) return;
        const messages = await this.node.getMessages(linkId);
        if (this.clients.has(client) && this.post(client, this.historyEvent(linkId, messages))) this.histories.get(client)?.add(linkId);
      });
    } catch {
      // The peer never started (the client was told at its attach), or the read failed: nothing is sent.
    }
  }

  private changed(linkId: string): void {
    this.changedAt.set(linkId, ++this.changes);
    if (!this.marking.size || this.markDue) return;
    this.markDue = true;
    void this.settledMark().then((mark) => {
      this.markDue = false;
      for (const [client, told] of [...this.marking]) {
        if (told >= mark) continue;
        this.marking.set(client, mark);
        this.post(client, { kind: "mark", epoch: this.epoch, mark });
      }
    });
  }

  /**
   * The mark once nothing is left being sent: every change up to it went to each client, as a change or in a chat's page
   * read for it (`inOrder`). A change that comes meanwhile is waited for too.
   */
  private async settledMark(): Promise<number> {
    for (;;) {
      const mark = this.changes;
      await Promise.all(this.sending.values());
      if (mark === this.changes && !this.sending.size) return mark;
    }
  }

  private track(linkId: string, running: Promise<void>): Promise<void> {
    const settled = running.catch(() => {});
    this.sending.set(linkId, settled);
    void settled.then(() => { if (this.sending.get(linkId) === settled) this.sending.delete(linkId); });
    return running;
  }

  /**
   * A history (whole, or its newest page with `more`) as a client gets it: with the ids the engine deleted in it, which
   * a list cannot show.
   */
  private historyEvent(linkId: string, messages: StoredMessage[], more?: boolean): EngineEvent {
    const deleted = this.node.deletedIdsOf(linkId);
    return { kind: "messages", linkId, messages, ...(more ? { more: true as const } : {}), ...(deleted.length > 0 && { deleted }) };
  }

  private sendHistory(linkId: string, messages: StoredMessage[]): void {
    this.broadcast(this.historyEvent(linkId, messages));
    for (const client of this.clients) this.histories.get(client)?.add(linkId);
  }

  private sendChanges(linkId: string, changes: MessageChanges): void | Promise<void> {
    const behind: EngineClientSink[] = [];
    for (const client of this.clients) {
      if (!this.histories.get(client)?.has(linkId)) { behind.push(client); continue; }
      this.post(client, { kind: "message-changes", linkId, ...changes });
    }
    if (!behind.length) return;
    return this.catchUp(linkId, behind, changes);
  }

  /**
   * A chat or group these clients do not have, read now: it holds the changes that brought it here, and what changes next
   * follows it. A client that attached with `newest` gets that page, and asks for the rest when it shows the chat: a group
   * is in no attach, and the first message of each one went whole, as JSON, to every tab, whether or not one showed it.
   * A group, to such a client, is not read: it gets only what changed, and reads the group when it shows it (its newest
   * page, then its whole history). Its newest page, 400 rows, went to every tab after each reload, at each group's first
   * message, though no tab showed the group.
   */
  private async catchUp(linkId: string, behind: EngineClientSink[], changes: MessageChanges): Promise<void> {
    let whole: StoredMessage[] | undefined;
    for (const client of behind) {
      const newest = this.newest.get(client);
      if (newest && linkId.startsWith("group:")) {
        this.post(client, { kind: "message-changes", linkId, ...changes });
        continue;
      }
      const event = newest ? await this.newestOf(linkId, newest) : this.historyEvent(linkId, whole ??= await this.node.getMessages(linkId));
      if (this.clients.has(client) && this.post(client, event)) this.histories.get(client)?.add(linkId);
    }
  }

  private post(client: EngineClientSink, event: EngineEvent): boolean {
    try {
      client.post(event);
      return true;
    } catch {
      this.clients.delete(client);
      return false;
    }
  }

  private broadcast(event: EngineEvent): void {
    for (const client of [...this.clients]) this.post(client, event);
  }

  /**
   * A page sent a call signal in a chat. While the contact's offer rang there, an answer or a hang-up is that page taking
   * the call or declining it: the other pages (the extension's tabs share one engine) stop ringing. Before, they rang
   * on to their timeout and then wrote "Missed call" into the history of a call that was on, and a Decline pressed in
   * one of them ended it.
   * A clear (`null`) is no page taking the call, and is told nothing. One that rings out forgets the offer, so a page
   * opened later does not ring it again; the clear a page sends a few seconds after its own hang-up does not: the
   * contact may be calling right back, and a page that answers that call later must still stop the others ringing it.
   */
  private callHandled(from: EngineClientSink, params: unknown): void {
    const { linkId, signal } = (params ?? {}) as { linkId?: unknown; signal?: unknown };
    if (typeof linkId !== "string") return;
    const kind = typeof signal === "string" ? signalKind(signal) : undefined;
    let hungUp = this.hungUp.get(from);
    const hungUpAt = hungUp?.get(linkId);
    hungUp?.delete(linkId);
    if (kind === "h") {
      if (!hungUp) this.hungUp.set(from, (hungUp = new Map()));
      hungUp.set(linkId, performance.now());
    }
    const clearsHangUp = signal === null && hungUpAt !== undefined && performance.now() - hungUpAt < HANG_UP_CLEAR_MS;
    if (clearsHangUp || !this.offers.delete(linkId)) return;
    if (kind !== "a" && kind !== "h") return;
    this.unheardRingEnded(linkId);
    for (const client of [...this.clients]) if (client !== from) this.post(client, { kind: "call-handled", linkId });
  }

  /**
   * The contact's offer with no page to ring it: the host is told, unless it came right after a call that barely rang
   * (`QUICK_REDIAL_MS`), which a bot looping call and hang-up places and a page keeps as missed with no ring or
   * notification (useWebRTC). Held back, it starts the wait over, so a burst rings once.
   */
  private ringUnheard(linkId: string, signal: string): void {
    const now = performance.now(), missedAt = this.unheardMissedAt.get(linkId);
    if (!this.unheardRings.has(linkId) && missedAt !== undefined && now - missedAt >= 0 && now - missedAt < QUICK_REDIAL_MS) {
      this.unheardMissedAt.set(linkId, now);
      // Kept as missed, as a page keeps it: counted on the burst's line.
      this.unheardMissed?.(linkId, signal);
      return;
    }
    this.unheardRings.set(linkId, { at: now, offer: signal });
    this.unheardCall?.(linkId, signal);
  }

  /**
   * A ring the host was told of (`unheardCall`) is over: it is told so, once. `byContact`: the contact hung up, which
   * holds their next call back when it barely rang (`BURST_RING_MS`), and nothing when it rang a while; with no page
   * attached, it was missed (`unheardMissed`).
   */
  private unheardRingEnded(linkId: string, byContact = false): void {
    const ring = this.unheardRings.get(linkId);
    if (ring === undefined) return;
    this.unheardRings.delete(linkId);
    const now = performance.now();
    if (byContact && now - ring.at < BURST_RING_MS) this.unheardMissedAt.set(linkId, now);
    else this.unheardMissedAt.delete(linkId);
    this.unheardCall?.(linkId, null);
    if (byContact && !this.clients.size) this.unheardMissed?.(linkId, ring.offer);
  }
}

/** Whether a call only reads a group's stored history (`GhostlyNode.groupsRead`). */
function readsGroupHistory(request: RpcRequest): boolean {
  if (request.method === "groupMessages") return true;
  const linkId = (request.params as { linkId?: unknown } | undefined)?.linkId;
  return request.method === "messagePage" && typeof linkId === "string" && linkId.startsWith("group:");
}

/** A call signal's kind (`o` for an offer), read as the client reads it; checked in full before it is replayed. */
function signalKind(signal: string): unknown {
  try {
    return (JSON.parse(signal) as { t?: unknown } | null)?.t;
  } catch {
    return undefined;
  }
}
