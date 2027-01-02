import { getBrowserHost, type EngineConnection } from "../host";
import { STATUS_IDLE_AFTER_MS, type AppFrameEvent } from "@ghostly/core";
import type { AppRangeAsk, AttachMark, AttentionEvent, EngineApi, EngineMethod, KeptPayments, KeptPictures, KeptViews, PostedEvent, PostedState } from "../shared/rpc";
import type { EngineState, GroupP2PCallSignalIn, GroupView, LinkView, StoredMessage } from "../shared/types";
import { applyMessageChanges, type MessageChanges } from "../shared/messageChanges";
import { identityPicture, nostrPicture, picturesBack } from "../shared/keptPictures";
import type { ProfileOpenFailure } from "../shared/idb";
import type { DeviceGateView } from "../devices/gate";
import { bootMark } from "../shared/bootMarks";

type Result<M extends EngineMethod> = Awaited<ReturnType<EngineApi[M]>>;

/**
 * How long what changed in a chat waits for what changes next before the listeners hear of it: the engine sends one
 * change per stored row, and a group catching up stores hundreds in a row; each told on its own makes the page draw the
 * whole history again for each.
 */
export const MESSAGE_CHANGES_TICK_MS = 50;

/**
 * The longest a page waits between two tries to connect again after the peer went away: each try that fails doubles the
 * wait, from half a second up to this, until one succeeds (a tab in the background calls nothing that would reconnect it).
 */
export const RECONNECT_MAX_MS = 30_000;

/**
 * What changed in a chat's list since `from`, the list its listeners last heard: the rows added or changed, as they are
 * now, and the ids deleted. A listener that kept what it made of `from` has only these to look at.
 */
export interface ListChanges extends MessageChanges {
  from: StoredMessage[];
}

/**
 * A listener of a chat's messages: the whole list as it is now, and what changed since the last one it heard, if known.
 * A group this page holds no list of (`engine.messages` has none) is told only what changed, with an empty list.
 */
export type MessagesListener = (linkId: string, messages: StoredMessage[], changes?: ListChanges) => void;

/**
 * The page's lists, by chat: what changes in one (`change`) is held and made on its list once, when the list is next
 * read, so a burst of K one-row changes (a delivery mark per text) costs one pass over a history of N, not K. Every
 * read (`get`, iterating) sees each list as it is now.
 */
class Histories extends Map<string, StoredMessage[]> {
  private readonly owed = new Map<string, { rows: Map<string, StoredMessage>; deleted: Set<string> }>();

  /** Holds these changes for this chat's list, which is here: as `applyMessageChanges` has it, a row both given and deleted goes. */
  change(linkId: string, changes: MessageChanges): void {
    let owed = this.owed.get(linkId);
    if (!owed) this.owed.set(linkId, owed = { rows: new Map(), deleted: new Set() });
    for (const id of changes.deleted) { owed.rows.delete(id); owed.deleted.add(id); }
    for (const row of changes.messages) {
      if (changes.deleted.includes(row.id)) continue;
      owed.rows.set(row.id, row);
      owed.deleted.delete(row.id);
    }
  }

  override get(linkId: string): StoredMessage[] | undefined {
    const owed = this.owed.get(linkId);
    if (!owed) return super.get(linkId);
    this.owed.delete(linkId);
    const made = applyMessageChanges(super.get(linkId)!, { messages: [...owed.rows.values()], deleted: [...owed.deleted] });
    super.set(linkId, made);
    return made;
  }

  override set(linkId: string, messages: StoredMessage[]): this {
    this.owed.delete(linkId);
    return super.set(linkId, messages);
  }

  override delete(linkId: string): boolean {
    this.owed.delete(linkId);
    return super.delete(linkId);
  }

  override clear(): void {
    this.owed.clear();
    super.clear();
  }

  override forEach(each: (messages: StoredMessage[], linkId: string, map: Map<string, StoredMessage[]>) => void, self?: unknown): void {
    for (const [linkId, messages] of this.entries()) each.call(self, messages, linkId, this);
  }

  override entries(): MapIterator<[string, StoredMessage[]]> {
    for (const linkId of [...this.owed.keys()]) this.get(linkId);
    return super.entries();
  }

  override values(): MapIterator<StoredMessage[]> {
    for (const linkId of [...this.owed.keys()]) this.get(linkId);
    return super.values();
  }

  override [Symbol.iterator](): MapIterator<[string, StoredMessage[]]> {
    return this.entries();
  }
}

/**
 * This page's connection to the Ghostly peer, wherever the host keeps it. The
 * peer owns the network; pages only ask it to do things.
 */
class EngineClient {
  state: EngineState | null = null;
  private readonly histories = new Histories();
  readonly messages: Map<string, StoredMessage[]> = this.histories;
  /** Per chat, the ids the engine deleted in it, as its last whole history said (the `messages` event's `deleted`). */
  readonly deletedIds = new Map<string, readonly string[]>();
  /** The chats whose list here is only their newest page (a `messages` event with `more`): the peer has older rows. */
  private readonly partial = new Set<string>();
  /** The partial chats and the groups whose whole history this connection asked for (`askWhole`, `history`), once each. */
  private readonly asked = new Set<string>();
  /** The chats and groups whose whole history this connection was sent: their list here is kept current since. */
  private readonly held = new Set<string>();
  /** Per chat, how many readers hold its whole history here (`keepWhole`). */
  private readonly kept = new Map<string, number>();
  /** The group asked for last (`history`): the one the page shows, or showed last. */
  private lastGroup: string | null = null;
  /** That group, held or asked for when the peer went away: the next connection asks its whole history again. */
  private readonly reread = new Set<string>();
  /**
   * What this page last told the peer about itself that the peer keeps only in memory (`sessionWord`): the chat on
   * screen, whether the person is here, a call on. A peer that starts again (the extension's offscreen document,
   * replaced) knows none of it, and the page says it only when it changes: each connection is told it again. `at` is
   * the monotonic time it was said (`performance.now()`), so a device clock set back or forward moves no word's age.
   */
  private readonly said = new Map<string, { method: EngineMethod; params: unknown; at: number }>();
  /** Per `said` key, the calls waiting for a connection to send it: the newest word goes with them, not before. */
  private readonly due = new Map<string, number>();
  /**
   * Why the peer did not start, when it did not (the profile's database did not open): the app shows this and nothing
   * of the profile. Null while it runs or is still starting. State listeners hear of it.
   */
  startFailure: ProfileOpenFailure | null = null;
  /**
   * Set when this device is not the active one for the profile (WISP 06 § The gate): no engine runs, and the app
   * shows the standby screen and nothing of the profile. State listeners hear of it.
   */
  deviceGate: DeviceGateView | null = null;
  /**
   * Set while the peer went away and a try to connect again failed: the page waits for the next one, and nothing it
   * shows is current until one succeeds. Cleared once connected again. State listeners hear of it.
   */
  reconnecting = false;
  /**
   * How many times this page lost its peer. The extension's peer starts again under a page that stays (its offscreen
   * document replaced): what the peer before said is not what this one knows (a long chat's first page, read at its start).
   */
  lost = 0;
  /**
   * `lost` when the state this page holds came: until the next peer posts its own, `state` is still the one before's,
   * and what is read from it (a chat renamed meanwhile, a try to connect that failed) is that peer's word, not the new one's.
   */
  stateLost = 0;

  private connection: EngineConnection | null = null;
  private connecting: Promise<void> | null = null;
  private nextId = 1;
  /** `kept`: a call that keeps what it does before it answers, which the next peer may send (`MAYBE_KEPT`). */
  private readonly pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void; text?: SentText; kept?: true }>();
  /** Per chat, the rows this page's last texts were answered with: a text lost later is never taken for one of them. */
  private readonly answeredRows = new Map<string, string[]>();
  private readonly stateListeners = new Set<() => void>();
  private readonly messageListeners = new Set<MessagesListener>();
  private readonly attentionListeners = new Set<(event: AttentionEvent) => void>();
  private readonly callListeners = new Set<(linkId: string, signal: string) => void>();
  private readonly callHandledListeners = new Set<(linkId: string) => void>();
  private readonly appListeners = new Set<(linkId: string, event: AppFrameEvent) => void>();
  private readonly groupCallP2PListeners = new Set<(groupId: string, signal: GroupP2PCallSignalIn) => void>();
  private readonly appRangeListeners = new Set<(linkId: string, range: AppRangeAsk) => void>();
  private readonly appsCheckedListeners = new Set<(stores: boolean) => void>();
  /** The chats whose messages changed since their listeners last heard, and what changed, told together when the tick ends. */
  private readonly changed = new Map<string, { from: StoredMessage[]; rows: Map<string, StoredMessage>; deleted: Set<string> }>();
  private changesTimer: ReturnType<typeof setTimeout> | null = null;
  /**
   * The latest call offer per link, until something answers or ends it: a chat that is not open
   * when the call comes in is loaded because of it, and then reads the offer it would have missed.
   * Offers expire by themselves (`parseCallSignal` refuses old ones).
   */
  private readonly offers = new Map<string, string>();
  /**
   * Where the page keeps the peer's marks (`mark` events): each connection attaches with the one read, so the peer sends
   * no chat the stored chats have as it is now, and each one heard is kept once what came before it was told.
   */
  private marks: { read(): AttachMark | undefined; keep(mark: AttachMark): void } | null = null;

  keepMarks(marks: { read(): AttachMark | undefined; keep(mark: AttachMark): void }): void {
    this.marks = marks;
  }

  subscribe(listener: () => void): () => void {
    this.stateListeners.add(listener);
    return () => this.stateListeners.delete(listener);
  }

  onMessages(listener: MessagesListener): () => void {
    this.messageListeners.add(listener);
    return () => this.messageListeners.delete(listener);
  }

  /** Whether this chat's list here is its whole history, not only its newest page. */
  whole(linkId: string): boolean {
    return !this.partial.has(linkId);
  }

  /**
   * Asks the peer for this chat's whole history, when only its newest page is here: the listeners hear it when it comes.
   * Once per connection; nothing to ask for a whole one.
   */
  askWhole(linkId: string): void {
    if (!this.partial.has(linkId) || this.asked.has(linkId) || !this.connection) return;
    this.asked.add(linkId);
    this.connection.send({ kind: "history", linkId });
  }

  /**
   * A chat's or group's whole history as this connection was sent it, kept current since. When it was not (a group no
   * reader asked for yet), undefined: it is asked for, once per connection, and the listeners hear it when it comes. A
   * group that opens reads it here, not from the store on each open.
   */
  history(linkId: string): StoredMessage[] | undefined {
    if (linkId.startsWith("group:")) this.lastGroup = linkId;
    if (this.held.has(linkId)) return this.messages.get(linkId);
    if (!this.connection) {
      void this.connect().then(() => void this.history(linkId)).catch(() => {});
      return undefined;
    }
    if (this.asked.has(linkId)) return undefined;
    this.asked.add(linkId);
    this.connection.send({ kind: "history", linkId });
    return undefined;
  }

  /**
   * Forgets every history held here, and what the page told the peer about itself, as a page that just loaded holds
   * none: each test of the UI is a page of its own.
   */
  forgetHistories(): void {
    this.said.clear();
    this.messages.clear();
    this.partial.clear();
    this.asked.clear();
    this.held.clear();
    this.reread.clear();
    this.lastGroup = null;
    this.changed.clear();
  }

  /**
   * While held, this chat's whole history is here for a reader that shows all of it (the chat open): asked for
   * now if only its newest page is, and whenever only its newest page comes later (a page that connects again). The
   * returned function lets it go.
   */
  keepWhole(linkId: string): () => void {
    this.kept.set(linkId, (this.kept.get(linkId) ?? 0) + 1);
    this.askWhole(linkId);
    let held = true;
    return () => {
      if (!held) return;
      held = false;
      const left = (this.kept.get(linkId) ?? 1) - 1;
      if (left) this.kept.set(linkId, left);
      else this.kept.delete(linkId);
    };
  }

  /** Whether this chat's list changed since its listeners last heard: they hear of it when the tick ends. */
  changing(linkId: string): boolean {
    return this.changed.has(linkId);
  }

  /**
   * Ends the tick now: its listeners hear what changed at once. A call whose change the engine told before answering (a
   * message of mine deleted for everyone) is then mirrored before its caller goes on, from what changed only.
   */
  tellChangesNow(): void {
    if (!this.changesTimer) return;
    clearTimeout(this.changesTimer);
    this.tellChanges();
  }

  onAttention(listener: (event: AttentionEvent) => void): () => void {
    this.attentionListeners.add(listener);
    return () => this.attentionListeners.delete(listener);
  }

  /** The pending offer for this link, taken: it is handed out once. */
  takeCallOffer(linkId: string): string | undefined {
    const offer = this.offers.get(linkId);
    this.offers.delete(linkId);
    return offer;
  }

  /**
   * Puts an offer back for this link, to be taken again: a chat that rang while the app was locked since it started
   * hands its call to the chat the app opens once unlocked (apps/ui/src/lib/lockedRing.ts).
   */
  keepCallOffer(linkId: string, signal: string): void {
    this.offers.set(linkId, signal);
  }

  /** A member's WebRTC signal for this side's session in a group's call without a call node (WISP 603), its SDP checked. */
  onGroupP2PCallSignal(listener: (groupId: string, signal: GroupP2PCallSignalIn) => void): () => void {
    this.groupCallP2PListeners.add(listener);
    return () => this.groupCallP2PListeners.delete(listener);
  }

  /** A contact's mini-app frame in a 1:1 chat (`apps/1`, WISP 1200 § In a chat). */
  onAppFrame(listener: (linkId: string, event: AppFrameEvent) => void): () => void {
    this.appListeners.add(listener);
    return () => this.appListeners.delete(listener);
  }

  /** A range the contact's app asks of a file an app here serves (`appServe`): the page that served it answers. */
  onAppRange(listener: (linkId: string, range: AppRangeAsk) => void): () => void {
    this.appRangeListeners.add(listener);
    return () => this.appRangeListeners.delete(listener);
  }

  /**
   * An update check of the installed mini-apps ran (the scheduled one too), or one changed: what is installed, and may
   * run, can have changed. `stores`: the stores may have changed too (read every one again, added, removed); true when
   * an engine from before it says nothing of them.
   */
  onAppsChecked(listener: (stores: boolean) => void): () => void {
    this.appsCheckedListeners.add(listener);
    return () => this.appsCheckedListeners.delete(listener);
  }

  onCallSignal(listener: (linkId: string, signal: string) => void): () => void {
    this.callListeners.add(listener);
    return () => this.callListeners.delete(listener);
  }

  /** Another page on this engine (an extension tab) answered or declined the call ringing in a chat. */
  onCallHandled(listener: (linkId: string) => void): () => void {
    this.callHandledListeners.add(listener);
    return () => this.callHandledListeners.delete(listener);
  }

  /** A chat by its peer's key, or the edge of a group toward a member (payments with that member use it). */
  linkByPeer(peerPubKeyZ32: string): LinkView | undefined {
    return linkOfPeer(this.state?.links, peerPubKeyZ32) ?? linkOfPeer(this.state?.edges, peerPubKeyZ32);
  }

  async call<M extends EngineMethod>(method: M, ...params: Parameters<EngineApi[M]>): Promise<Result<M>> {
    const word = sessionWord(method, params[0]);
    if (word) {
      // The newest word is the one a later connection is told, even when this call never reaches a peer.
      if (word.kept) this.said.set(word.key, { method, params: params[0], at: performance.now() });
      else this.said.delete(word.key);
      this.due.set(word.key, (this.due.get(word.key) ?? 0) + 1);
    }
    try {
      await this.connect();
    } finally {
      if (word) {
        const left = (this.due.get(word.key) ?? 1) - 1;
        if (left) this.due.set(word.key, left);
        else this.due.delete(word.key);
      }
    }
    const connection = this.connection;
    if (!connection) throw new Error("Ghostly is starting…");
    const id = this.nextId++;
    const text = method === "sendMessage" ? sentText(params[0] as Parameters<EngineApi["sendMessage"]>[0])
      : method === "sendGroupMessage" ? sentGroupText(params[0] as Parameters<EngineApi["sendGroupMessage"]>[0])
      : method === "sendFile" ? sentFile(params[0] as Parameters<EngineApi["sendFile"]>[0])
      : method === "sendGroupFile" ? sentGroupFile(params[0] as Parameters<EngineApi["sendGroupFile"]>[0]) : undefined;
    return new Promise<Result<M>>((resolve, reject) => {
      const answered = text ? (result: unknown) => { this.noteAnswered(text.linkId, result); resolve(result as Result<M>); } : resolve as (v: unknown) => void;
      this.pending.set(id, { resolve: answered, reject, ...(text && { text }), ...(MAYBE_KEPT.has(method) && { kept: true }) });
      connection.send({ kind: "request", id, method, params: params[0] } as Parameters<EngineConnection["send"]>[0]);
    });
  }

  /** Pages call this once at startup; calls made earlier wait for it. */
  connect(): Promise<void> {
    if (this.connection) return Promise.resolve();
    this.connecting ??= getBrowserHost()
      .connect(
        (message) => this.handle(message),
        () => {
          this.connection = null;
          this.lost++;
          // The next connection is sent each chat again: what it asked for, it asks again. A group's list here is no
          // longer kept current: read again once connected for the group open now (it asks nothing again), and for any
          // other when it is opened. Not every group opened since the page loaded: each was read whole, in every tab.
          const open = this.lastGroup;
          if (open && (this.held.has(open) || this.asked.has(open))) this.reread.add(open);
          this.asked.clear();
          this.held.clear();
          const lostAt: LostAt = { wall: Date.now(), mono: performance.now() };
          const texts: { resolve: (v: unknown) => void; reject: (e: Error) => void; text: SentText }[] = [];
          for (const { resolve, reject, text, kept } of this.pending.values()) {
            if (text) texts.push({ resolve, reject, text });
            else reject(new Error(kept ? MAYBE_SENT : "Lost the Ghostly peer"));
          }
          // The peer stores a text or a file before its send answers, and the next peer sends what it stored: one kept is
          // sent, not handed back to be sent twice. Only one not in the chat failed; one the next peer could not be asked
          // of may have gone. One at a time, in the order they were sent, and no row taken twice: of two "ok" in flight,
          // the one that did not go comes back to the field.
          void texts.reduce(async (before, { resolve, reject, text }) => {
            await before;
            const lost = new Error("Lost the Ghostly peer");
            const messageId = await this.keptRow(text, lostAt).catch(() => null);
            if (messageId === null) reject(new Error(MAYBE_SENT));
            else if (messageId) resolve(text.bare ? undefined : { error: null, messageId }); else reject(lost);
          }, Promise.resolve());
          this.pending.clear();
          this.reconnect(500);
        },
        this.marks?.read(),
      )
      .then((connection) => {
        this.connection = connection;
        this.setReconnecting(false);
        this.sayAgain(connection);
        const reread = [...this.reread];
        this.reread.clear();
        for (const id of reread) this.history(id);
      })
      .finally(() => (this.connecting = null));
    return this.connecting;
  }

  /**
   * The page's first connection. One that fails (an extension tab opened while the peer does not start) is tried again
   * as after a lost one, and the page says so meanwhile: before, it looked alive and stayed apart from the peer for good.
   */
  start(): void {
    void this.connect().catch(() => {
      this.setReconnecting(true);
      this.reconnect(500);
    });
  }

  /**
   * The id of the row a text or a file cut off by the peer going away was kept under, read from the next peer; none when
   * not kept. `lostAt`: when the peer went, the latest a group's row can be dated (`rowSpans`).
   */
  private async keptRow(sent: SentText, lostAt: LostAt): Promise<string | undefined> {
    const { linkId, text, fileId } = sent;
    for (const [first, last] of rowSpans(sent, lostAt)) {
      const { messages } = await this.call("messagePage", { linkId, after: first - 1, before: last + 1, limit: 100 });
      const taken = this.answeredRows.get(linkId) ?? [];
      const kept = messages.find((m) => m.sender === "me" && m.timestamp >= first && m.timestamp <= last
        && (fileId ? m.file?.id === fileId : m.text === text && !taken.includes(m.id)));
      if (kept) return kept.id;
    }
    return undefined;
  }

  /** A text's send answered with its row (or a lost one found kept): that row is this send's, and no later one's. */
  private noteAnswered(linkId: string, result: unknown): void {
    const messageId = (result as { messageId?: unknown } | null)?.messageId;
    if (typeof messageId !== "string") return;
    this.answeredRows.set(linkId, [...(this.answeredRows.get(linkId) ?? []), messageId].slice(-ANSWERED_KEPT));
  }

  /**
   * Tells a new connection what the page said of itself to the one before (`said`): a peer that started again heard
   * none of it. A word a call is about to send itself is left to that call, so nothing goes twice on a first connection
   * and an older word never follows a newer one. Nobody waits for the answers.
   */
  private sayAgain(connection: EngineConnection): void {
    for (const [key, { method, params, at }] of this.said) {
      if (this.due.has(key)) continue;
      // The peer before went idle by itself 10 minutes after the last "active" (`STATUS_IDLE_AFTER_MS`): so does this one.
      // Counted on the monotonic clock, as that peer's own idle timer ran: a clock step is not time away.
      const said = method === "setPresence" && (params as { presence?: unknown }).presence === "active" && performance.now() - at >= STATUS_IDLE_AFTER_MS
        ? { presence: "idle" } : params;
      connection.send({ kind: "request", id: this.nextId++, method, params: said } as Parameters<EngineConnection["send"]>[0]);
    }
  }

  /** Connects again after `delay`, and again after twice as long while the tries fail. */
  private reconnect(delay: number): void {
    setTimeout(() => void this.connect().catch(() => {
      this.setReconnecting(true);
      this.reconnect(Math.min(delay * 2, RECONNECT_MAX_MS));
    }), delay);
  }

  private setReconnecting(reconnecting: boolean): void {
    if (this.reconnecting === reconnecting) return;
    this.reconnecting = reconnecting;
    for (const listener of this.stateListeners) listener();
  }

  private handle(message: PostedEvent): void {
    switch (message.kind) {
      case "attention":
        for (const listener of this.attentionListeners) listener(message.event);
        break;
      case "start-failed":
        this.startFailure = message.failure;
        for (const listener of this.stateListeners) listener();
        break;
      case "device-gate":
        this.deviceGate = message.gate;
        for (const listener of this.stateListeners) listener();
        break;
      case "state":
        if (message.state.groupsLoaded) bootMark("engine-state");
        if (message.state.transfersRestored) bootMark("engine-state-chats");
        // A peer that runs (the extension's, started again) takes the notice away.
        this.startFailure = null;
        this.deviceGate = null;
        this.state = keptState(message.state, this.state);
        this.stateLost = this.lost;
        for (const listener of this.stateListeners) listener();
        break;
      case "messages":
        // The whole history holds what changed before it: told now, and not again when the tick ends.
        this.changed.delete(message.linkId);
        if (message.more) {
          this.partial.add(message.linkId);
          this.held.delete(message.linkId);
        } else {
          this.partial.delete(message.linkId);
          this.asked.delete(message.linkId);
          this.held.add(message.linkId);
        }
        this.messages.set(message.linkId, message.messages);
        if (message.deleted?.length) this.deletedIds.set(message.linkId, message.deleted);
        else this.deletedIds.delete(message.linkId);
        for (const listener of this.messageListeners) listener(message.linkId, message.messages);
        if (this.kept.has(message.linkId)) this.askWhole(message.linkId);
        break;
      case "message-changes": {
        // Only what changed, in a history the peer sent whole first: listeners still get the whole list, as it is now.
        // The list here reads current at once; its listeners hear once per tick, of every change in it together.
        if (!this.messages.has(message.linkId)) {
          // A group this page has no list of (the peer sends a tab only its changes until it shows it): no list is made
          // of them; its listeners hear what changed, with nothing as its list (`engine.messages` has none).
          if (message.linkId.startsWith("group:")) {
            const changes: ListChanges = { from: [], messages: message.messages, deleted: message.deleted };
            for (const listener of this.messageListeners) listener(message.linkId, [], changes);
          }
          break;
        }
        // The first change in the tick reads the list its listeners last heard; the list is made once the changes are read.
        let since = this.changed.get(message.linkId);
        if (!since) this.changed.set(message.linkId, since = { from: this.messages.get(message.linkId)!, rows: new Map(), deleted: new Set() });
        this.histories.change(message.linkId, message);
        // As `applyMessageChanges` has it: a row both given and deleted goes.
        for (const id of message.deleted) { since.rows.delete(id); since.deleted.add(id); }
        for (const row of message.messages) {
          if (message.deleted.includes(row.id)) continue;
          since.rows.set(row.id, row);
          since.deleted.delete(row.id);
        }
        this.changesTimer ??= setTimeout(() => this.tellChanges(), MESSAGE_CHANGES_TICK_MS);
        break;
      }
      case "call-signal": {
        let kind: unknown;
        try { kind = (JSON.parse(message.signal) as { t?: unknown })?.t; } catch { kind = undefined; }
        if (kind === "o") this.offers.set(message.linkId, message.signal);
        else this.offers.delete(message.linkId);
        for (const listener of this.callListeners) listener(message.linkId, message.signal);
        break;
      }
      case "call-handled":
        // A chat opened later must not ring with it either.
        this.offers.delete(message.linkId);
        for (const listener of this.callHandledListeners) listener(message.linkId);
        break;
      case "group-call-p2p-signal":
        for (const listener of this.groupCallP2PListeners) listener(message.groupId, message.signal);
        break;
      case "app-frame":
        for (const listener of this.appListeners) listener(message.linkId, message.event);
        break;
      case "app-range":
        for (const listener of this.appRangeListeners) listener(message.linkId, message.range);
        break;
      case "apps-checked":
        for (const listener of this.appsCheckedListeners) listener(message.stores !== false);
        break;
      case "mark": {
        // A chat the peer did not send (the stored chats have it): its list here is not its whole history, which is asked
        // for as a newest page's is. Its newest page comes with its first change.
        for (const id of message.skipped ?? []) {
          if (this.messages.has(id)) continue;
          this.partial.add(id);
          if (this.kept.has(id)) this.askWhole(id);
        }
        // What changed before the mark is told first: the mark is kept once the stored chats have it.
        if (this.changesTimer) {
          clearTimeout(this.changesTimer);
          this.tellChanges();
        }
        this.marks?.keep({ epoch: message.epoch, mark: message.mark });
        break;
      }
      case "response": {
        const pending = this.pending.get(message.id);
        this.pending.delete(message.id);
        if (message.error !== undefined) {
          pending?.reject(
            Object.assign(new Error(message.error), message.code ? { code: message.code } : {}),
          );
        } else pending?.resolve(message.result);
        break;
      }
    }
  }

  private tellChanges(): void {
    this.changesTimer = null;
    const changed = [...this.changed];
    this.changed.clear();
    for (const [linkId, { from, rows, deleted }] of changed) {
      const messages = this.messages.get(linkId);
      if (!messages) continue;
      const changes: ListChanges = { from, messages: [...rows.values()], deleted: [...deleted] };
      for (const listener of this.messageListeners) listener(linkId, messages, changes);
    }
  }
}

/**
 * What a page says of itself that the peer keeps only in memory, and only hears when it changes: the chat or group on
 * screen (`setActiveLink`), whether the person is here (`setPresence`), whether a call is on in the page (`setCallOn`;
 * the engine server counts it per page), and a chat polled fast while a call connects over the DHT (`setFastPoll`).
 * `key` names the word (the newest per key counts); `kept` is false for what a new peer already starts with (nothing
 * on screen, no presence said, no call, no fast poll), which needs no saying again. Anything else (a send, a setting
 * the peer stores) is no such word: undefined.
 */
function sessionWord(method: string, params: unknown): { key: string; kept: boolean } | undefined {
  const p = (params ?? {}) as Record<string, unknown>;
  switch (method) {
    case "setActiveLink":
      return { key: method, kept: typeof p.linkId === "string" };
    case "setPresence":
      return { key: method, kept: p.presence === "active" || p.presence === "idle" };
    case "setCallOn":
      return { key: method, kept: p.on === true };
    case "setFastPoll":
      return typeof p.linkId === "string" ? { key: `${method} ${p.linkId}`, kept: p.fast === true } : undefined;
    default:
      return undefined;
  }
}

/**
 * A text sent, and the times its row can carry: what finds that row in the chat. A chat's is dated at the page's own time
 * (`sendMessage`'s `timestamp`); a group's at the peer's, after the page asked and before the peer went (no `until`;
 * `sentAt`, the monotonic time of the page's call, measures that span whatever the device clock did: `rowSpans`).
 * A file's row is found by the file's id (`fileId`), its own to this send, not by its text; `bare`: its send answers
 * nothing (a chat's file), so a kept one answers nothing either.
 */
interface SentText {
  linkId: string;
  text?: string;
  fileId?: string;
  bare?: true;
  from: number;
  until?: number;
  sentAt?: number;
}

/**
 * Calls that keep what they do before they answer, and whose next peer may send it, but whose row the page cannot tell
 * apart in the next peer: one cut off by the peer going away may have gone (`MAYBE_SENT`), never said lost.
 */
const MAYBE_KEPT: ReadonlySet<string> = new Set(["forwardMessages", "pressButton", "editMessage", "react"]);

/** What a call that may have gone before the peer went away rejects with (`MAYBE_KEPT`, a send the next peer was not asked of). */
export const MAYBE_SENT = "Ghostly went away before this was confirmed";

/** When the peer went: the wall clock (what rows are dated by) and the monotonic one (`performance.now()`). */
interface LostAt {
  wall: number;
  mono: number;
}

function sentText(params: Parameters<EngineApi["sendMessage"]>[0]): SentText | undefined {
  const { linkId, text, timestamp } = params ?? {};
  return typeof linkId === "string" && typeof text === "string" && text.trim() && Number.isSafeInteger(timestamp)
    ? { linkId, text: text.trim(), from: timestamp!, until: timestamp! } : undefined;
}

/** The rows of a chat's last texts kept per chat (`answeredRows`). */
const ANSWERED_KEPT = 20;

/**
 * How long before the page's call a group text's row may be dated: a community dates its rows by the clock its last
 * tick read, moved on since (`CommunityGroups.sendTime`), which runs behind this one by what that tick awaited.
 */
const GROUP_ROW_SLACK_MS = 2_000;

/** A group text is saved before its send answers too (`GroupSession.sendText`), and the next peer says it (`resume`). */
function sentGroupText(params: Parameters<EngineApi["sendGroupMessage"]>[0]): SentText | undefined {
  const { groupId, text } = params ?? {};
  return typeof groupId === "string" && typeof text === "string" && text.trim()
    ? { linkId: `group:${groupId}`, text: text.trim(), from: Date.now() - GROUP_ROW_SLACK_MS, sentAt: performance.now() } : undefined;
}

/** A chat's file: its row is stored at the page's time (`me_<timestamp>`) before its send answers (`FileOps.sendFile`). */
function sentFile(params: Parameters<EngineApi["sendFile"]>[0]): SentText | undefined {
  const { linkId, file, timestamp } = params ?? {};
  return typeof linkId === "string" && typeof file?.id === "string" && Number.isSafeInteger(timestamp)
    ? { linkId, fileId: file.id, bare: true, from: timestamp, until: timestamp } : undefined;
}

/** A group's file: announced and saved as a group text is (`sendGroupMessage`), at the peer's time. */
function sentGroupFile(params: Parameters<EngineApi["sendGroupFile"]>[0]): SentText | undefined {
  const { groupId, file } = params ?? {};
  return typeof groupId === "string" && typeof file?.id === "string"
    ? { linkId: `group:${groupId}`, fileId: file.id, from: Date.now() - GROUP_ROW_SLACK_MS, sentAt: performance.now() } : undefined;
}

/**
 * The spans of wall-clock time a cut-off text's row can be dated in, oldest first. A chat's: its own time. A group's: the
 * peer's clock between the page's call and the peer going away. The device clock may be stepped in that while (set back
 * or forward), and the row then carries a time on either side of the step: so each end is counted from the other by
 * the monotonic time between them. With no step the two spans are the same one; with a step they are read apart, never
 * the hours between them (an older row in the same words there is not this send's).
 */
function rowSpans({ from, until, sentAt }: SentText, lostAt: LostAt): [number, number][] {
  if (until !== undefined) return [[from, until]];
  const elapsed = sentAt === undefined ? 0 : Math.max(0, lostAt.mono - sentAt);
  const before: [number, number] = [from, from + GROUP_ROW_SLACK_MS + elapsed];
  const after: [number, number] = [lostAt.wall - elapsed - GROUP_ROW_SLACK_MS, lostAt.wall];
  if (before[1] < after[0] || after[1] < before[0]) return before[0] < after[0] ? [before, after] : [after, before];
  return [[Math.min(before[0], after[0]), Math.max(before[1], after[1])]];
}

/** A state the peer sent, whole: what it left out (`PostedState`) is what this page has from the state before. */
function keptState(posted: PostedState, before: EngineState | null): EngineState {
  const kept = posted.keptPictures, views = posted.keptViews, keptPay = posted.keptPayments;
  const payments = keptPay ? keptPayments(posted.payments ?? {}, before?.payments, keptPay) : "payments" in posted ? undefined : before?.payments;
  const wallet = "wallet" in posted ? undefined : before?.wallet;
  const escrows = posted.keptEscrows ? before?.escrows : undefined;
  if (!payments && !wallet && !kept && !views && !posted.keptEscrows) return posted as EngineState;
  const { keptPictures: _, keptViews: __, keptPayments: ___, keptEscrows: ____, ...sent } = posted;
  const state = views ? keptViews(sent, before, views) : sent;
  return {
    ...state, ...(payments ? { payments } : {}), ...(wallet ? { wallet } : {}), ...(escrows ? { escrows } : {}),
    ...(kept && keptPictures(state, before, kept)),
  } as EngineState;
}

/**
 * The payments a state left out (`KeptPayments`), from the state before: the ones the page has, in their order, each the
 * one sent now if it changed and none of those gone, then the new ones sent, in the order sent.
 */
function keptPayments(sent: EngineState["payments"], had: EngineState["payments"] | undefined, kept: KeptPayments): EngineState["payments"] {
  const changed = new Map(Object.entries(sent)), gone = new Set(kept.gone);
  const entries = Object.entries(had ?? {}).flatMap(([id, view]) => (gone.has(id) ? [] : [[id, changed.get(id) ?? view] as const]));
  const known = new Set(entries.map(([id]) => id));
  for (const [id, view] of changed) if (!known.has(id)) entries.push([id, view]);
  return Object.fromEntries(entries);
}

/** The chats, group edges and groups a state left out (`KeptViews`), from the state before: each list whole again, in the order the ids give. */
function keptViews<S extends Pick<EngineState, "links" | "edges" | "groups">>(state: S, before: EngineState | null, views: KeptViews): S {
  const back = <T extends { id: string }>(list: T[], ids: string[] | undefined, had: T[] | undefined): T[] => {
    if (!ids) return list;
    const sent = new Map(list.map((view) => [view.id, view])), kept = new Map(had?.map((view) => [view.id, view]));
    return ids.flatMap((id) => sent.get(id) ?? kept.get(id) ?? []);
  };
  // The groups sent without their member list (`members`): each keeps the one it had.
  const withMembers = (list: GroupView[]): GroupView[] => {
    if (!views.members?.length) return list;
    const ids = new Set(views.members), had = new Map(before?.groups.map((group) => [group.id, group.members]));
    return list.map((group) => (ids.has(group.id) && !group.members ? { ...group, members: had.get(group.id) ?? [] } : group));
  };
  return {
    ...state, links: back(state.links, views.links, before?.links), groups: withMembers(back(state.groups, views.groups, before?.groups)),
    ...(state.edges && { edges: back(state.edges, views.edges, before?.edges) }),
  };
}

/** The pictures a state left out (`KeptPictures`), from the state before: each the one it was sent last. */
function keptPictures(state: Omit<PostedState, "keptPictures">, before: EngineState | null, kept: KeptPictures): Pick<EngineState, "settings" | "links" | "groups" | "edges"> & Partial<Pick<EngineState, "identityProofs" | "nostr">> {
  const back = <T extends { id: string }>(list: T[], ids: string[] | undefined, had: T[] | undefined, field: keyof T & ("peerAvatar" | "picture")): T[] => {
    if (!ids?.length) return list;
    const names = new Set(ids), pictures = new Map((had ?? []).map((item) => [item.id, item[field]]));
    return list.map((item) => (names.has(item.id) ? { ...item, [field]: pictures.get(item.id) } : item));
  };
  const linksBefore = new Map(before?.links.map((link) => [link.id, link]));
  // A contact's public profile pictures: their identities' and Nostr keys', from the same chat before.
  const contactProfiles = (link: LinkView): LinkView => {
    const received = kept.received?.[link.id], nostr = kept.nostr?.[link.id], had = linksBefore.get(link.id);
    if (!received && !nostr) return link;
    return {
      ...link,
      ...(received && link.identities && { identities: { ...link.identities, received: picturesBack(link.identities.received, received, had?.identities?.received, identityPicture) } }),
      ...(nostr && link.nostr && { nostr: picturesBack(link.nostr, nostr, had?.nostr, nostrPicture) }),
    };
  };
  return {
    settings: kept.avatar ? { ...state.settings, avatar: before?.settings.avatar } : state.settings,
    links: back(state.links, kept.links, before?.links, "peerAvatar").map(contactProfiles),
    groups: back(state.groups, kept.groups, before?.groups, "picture"),
    ...(state.edges && { edges: back(state.edges, kept.edges, before?.edges, "peerAvatar") }),
    ...(kept.identityProofs && { identityProofs: picturesBack(state.identityProofs, kept.identityProofs, before?.identityProofs, identityPicture) }),
    ...(kept.nostrOwn && { nostr: { ...state.nostr, own: picturesBack(state.nostr.own, kept.nostrOwn, before?.nostr.own, nostrPicture) } }),
  };
}

/** Per list of a state (its chats, its group edges), each view by its contact's key: made once per state, not per lookup. */
const byPeer = new WeakMap<readonly LinkView[], Map<string, LinkView>>();

/**
 * The view in `list` with this contact's key (the first, as `find` would): each row of the chat list looks its contact
 * up on every engine state, and a pass over the whole list for each made N rows cost N x N.
 */
export function linkOfPeer(list: readonly LinkView[] | undefined, peerPubKeyZ32: string | undefined): LinkView | undefined {
  if (!list || peerPubKeyZ32 === undefined) return undefined;
  let index = byPeer.get(list);
  if (!index) {
    index = new Map();
    for (const view of list) if (!index.has(view.peerPubKeyZ32)) index.set(view.peerPubKeyZ32, view);
    byPeer.set(list, index);
  }
  return index.get(peerPubKeyZ32);
}

export const engine = new EngineClient();
