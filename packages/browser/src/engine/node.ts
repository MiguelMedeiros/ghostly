import { iceServerProblem, iceServerSetting, relayOnlyProblem } from "../shared/ice";
import { settingsPatchProblem } from "../shared/settingsPatch";
import type { FedimintWallet } from "./paymentAdapters/fedimintWallet";
import { LightningCards } from "./paymentAdapters/providers/lightningCards";
import { BitcoinService } from "./paymentAdapters/providers/bitcoinService";
import type { ProviderRegistry } from "./paymentAdapters/providers/registry";
import type { EngineApi } from "../shared/rpc";
import { testBuild } from '../shared/features';
import { type AppRangeTask, type AppSendError } from "@ghostly/core";
import { effectiveNostrSettings } from './lazyNostrSocial';
import { normalizeNostrRelays } from '../nostr/relays';
import type { NostrDraft, NostrDraftRequest, NostrLookupRequest, NostrLookupResult, NostrNoteView, NostrPublishResult } from '../nostr/types';
import { type ProfileChoice } from '../profiles/proof';
import { withRequestOptions, type StatusCard, type WireEdit } from "@ghostly/core";
import { type ForwardResult } from "./forwards";
import { type PersonStatus, type Presence } from "@ghostly/core";
import { type TypingKind, WALLET_NETWORKS, type GroupMention, type PaymentReview, type WalletNetwork } from "@ghostly/core";
import { type PerNetwork } from "./paymentAdapters/perNetwork";
import { ClockWatch, DirectPathWatch } from "@ghostly/core";
import { type GroupCallModerationAct, type GroupCallSource } from "@ghostly/core";
import { type WakeKind, type WakeTarget } from "@ghostly/core";
import { type WirePin } from "@ghostly/core";
import { type DhtFileAnnouncement, type DhtPacketFacts, type CapsRecord } from "@ghostly/core";
import { type WireReply, type LinkPreview, MAX_ICE_SERVERS, MAX_NETWORK_ADDRESS_LENGTH, MAX_PKARR_RELAYS, normalizeRelayUrl, sanitizeAvatar, type ProofChallenge, type ProofEvidence, type ProofAdapter, type PaymentMethodName } from "@ghostly/core";
import { currentRelays, GhostLink, type DeliveryMode, RELAY_POLL_INTERVALS, type DeviceKind, RelayTransport, webLocalFetch, type ClientRequest, type ClientResponse, type FileSink, type HostedHttpService, type LinkParams, type LocalFetch, type PkarrTransport, type PollIntervals, type ServiceAd, type NativeEndpoint, type NativeTransport, type PairedTransport, type GroupEntryLink } from "@ghostly/core";
import type { AttentionCue, AttentionEvent, EngineImplementation } from "../shared/rpc";
import { clearProfileStores } from "../shared/idb";
import { type LazyApps } from "./lazyApps";
import type { AppDataExport, AppDataExportText, AppFileAt, AppCheckResult, AppPreview, AppRunEntry, AppRunStatus, AppSource, AppStorePreview, AppStoreSummary, BuiltInAppOffer, InstalledAppView } from "./apps";
import { knownDeviceGate, type DeviceGateView } from "../devices/gate";
import { EnrollInviter, EnrollJoiner, type EnrollView } from "../devices/enroll";
import { DeviceLinks, type DeviceSetView } from "../devices/links";
import { moveDevice } from "../devices/store";
import { HandoffGiver, type BusyReport, type HandoffView, type QuiesceCancel } from "../devices/handoff";
import { type HandoffVerifier } from "../devices/handoffPake";
import { type SetMovePorts } from "../devices/remove";
import { isRestoreUnchecked, type TurnPeek } from "../devices/restoreGuard";
import { type HandoffTakerFacts, type HandoffWalletPlan } from "../devices/handoffWallets";
import { type GroupCallModerationResult, type GroupCallOccupancyResult, type GroupCallPass } from "./groupCall";
import type { CashuOnchainQuoteRequest, CashuOnchainQuoteView, CashuOnchainSwapView, CashuOnchainWithdrawRequest, CompanionPairParams, CompanionStatusView, CompanionSyncResultView, ContactLinkView, EngineState, GroupEdgeView, LinkView, MessageDetailsView, MessageFile, CardIndexRow, PendingOnchainSwapView, SavedMessage, MessagePage, MessageReply, GroupView, Settings, SettingsPatch, StoredLink, StoredMessage, StoredPin, StoredService, WalletCreate, WalletRemove, WalletTestCoins, TestCoinsResult, WalletInstanceView, WalletTx, WalletType, WalletView, PublicGraphView, PublicPostImageView, PublicPostsView } from "../shared/types";
import type { GroupP2PCallPresence, GroupP2PCallSignal, WakeSubscription } from "../shared/types";
import { EditQueue } from "./edits";
import { type RemovedQuotes } from "./removals";
import { idbStoragePort, type MessageSearchCursor, type MessageSearchPage, type StoragePort } from "./db";
import { EdgeOpenRows } from "./edgeOpenRows";
import { Groups } from "./groups";
import { parsePayLink } from "./communityPay";
import { Outbox } from "./outbox";
import { HoldEngine } from "./hold";
import { ResumeTurns } from "./resumeTurns";
import { ProfilePeek, readPathOf, type PeekResult } from "./profilePeek";
import { PaymentDesk } from "./payments";
import { type Cue } from "./cues";
import { CATCH_UP_SLACK_MS, CLOCK_SAMPLES, messageAttention, writtenAt } from "./attention";
import { DEFAULT_HYPERDHT_RELAY, hyperdhtRelayProblem } from "../shared/hyperdhtRelay";
import { pushRelayProblem } from "../shared/pushRelay";
import { shownAddress } from "../shared/shownAddress";
import { MAX_IROH_RELAYS, irohRelayProblem } from "../platform/irohWeb";
import { CLEAR_WITHDRAW_MS, LINK_OUT_MS, DEFAULT_SETTINGS, FEEDBACK_KEPT, type LiveLink, LinkMap, linkFilesFrom, type SpareInvite, STARTUP_QUIET_MS, newLiveLink, type NodeOptions, type NodeEvents, refusingWhileLimited, blockedKeys, outgoingFileId } from "./nodeTypes";
import { StateSnapshot } from "./stateSnapshot";
import { IdentityOps } from "./identityOps";
import { DeviceOps } from "./deviceOps";
import { WalletOps } from "./walletOps";
import { GroupOps, runGroupCallModerate, runGroupCallToken } from "./groupOps";
import { TransportOps } from "./transportOps";
import { FileOps } from "./fileOps";
import { ChatOps, node_fileMessages, node_getMessage, node_getMessages, node_messagePage, node_messagesByWireId, node_pagePlace, node_searchMessages, node_statusCardIndex, node_storedPage } from "./chatOps";
import { AppOps } from "./appOps";
import type {
  EscrowActionResult,
  EscrowArbitrateRequest,
  EscrowCommandResult,
  EscrowDisputeRequest,
  EscrowFundRequest,
  EscrowJoinRequest,
  EscrowMarketPostRequest,
  EscrowMarketPostResult,
  EscrowProposeRequest,
  EscrowSettleRequest,
  EscrowSweepRequest,
  EscrowView,
} from "./escrowOps";
import { LazyEscrowOps } from "./escrowLazy";
import type { PlsMarketListingFrame, PlsMarketListingType } from "@ghostly/core";
import { bootMark } from "../shared/bootMarks";
import { dropDataKey, hasDataKey } from "./dataKey";
import { unlockProfile } from "./profileEncryption";

/** A start or an unlock the engine's stop overtook. */
const STOPPED = "The engine stopped";

/** The same items, each as many times, in any order: a list sent again reordered is not a new one. */
function sameItems(a: readonly unknown[], b: readonly unknown[]): boolean {
  const sorted = (list: readonly unknown[]) => JSON.stringify(list.map((item) => JSON.stringify(item)).sort());
  return a.length === b.length && sorted(a) === sorted(b);
}

export { GROUP_NATIVE_SLOTS, GROUP_IROH_WEB_SLOTS, CLEAR_WITHDRAW_MS, NATIVE_HOLD_MS, PAIRED_TAKES_MS, NATIVE_GONE_MS, GROUP_ANCHOR_ANSWER_MS, GROUP_ANCHOR_PASSED_MS, RESUME_SPENT_MS, CARD_RESTORE_EVERY_MS, UNRESOLVED_QUOTES_MAX, cardRestoreTiming, FEEDBACK_KEPT, BUTTON_PRESS_MS, SPARE_INVITE_WARM_AFTER_TAKE_MS, SPARE_INVITE_MIN_AGE_MS, STARTUP_QUIET_MS, RESUMES_AT_ONCE, WARM_DATED_BACK_MS, removalTiming, type NativeFactory, type NodeOptions, type NodeEvents, type StartCheck, LIMITED_MODE_ERROR, LIMITED_MODE_METHODS, LimitedModeError } from "./nodeTypes";

export class GhostlyNode implements EngineImplementation {

  readonly storage: StoragePort;
  /** What an edge of a private group that opens hears again from, kept as the group's rows are written (`storage`). */
  readonly edgeOpenRows: EdgeOpenRows;

  settings: Settings = DEFAULT_SETTINGS;

  /** Limited mode (`NodeOptions.limited`): on from the start until `leaveLimited()`. */
  limitedMode = false;

  /** The read at start (`NodeOptions.startCheck`) is still out: limited mode until it answers, and the pages ask nothing. */
  startChecking = false;

  /** Whether this engine is in limited mode (WISP 06 § When a device checks). */
  get limited(): boolean { return this.limitedMode; }

  /**
   * Whether this engine may use the network for the profile: the person's own switch, and never in limited mode.
   * Everything that publishes, dials, polls or settles asks this, not the stored setting.
   */
  get networkOn(): boolean { return !!this.settings.online && !this.limitedMode && !this.options.offline; }

  /** The chats found saved at start that this run leaves unstarted (`NodeOptions.deferChats`). */
  readonly deferredChats = new Set<string>();

  /** The groups whose edges this run leaves unstarted (`NodeOptions.deferChats`): every saved one, until a command names it. */
  readonly deferredGroups = new Set<string>();

  readonly transport: PkarrTransport;

  /** The same, for groups' requests: a relay budget keeps a chat's share from them (`CHAT_RESERVE`). */
  readonly groupTransport: PkarrTransport;

  readonly relays: RelayTransport | null;

  /** Other profiles of this device, looked at for new messages (WISP 04 § Checking other profiles). */
  readonly profilePeek: ProfilePeek;

  /** Whether this device's WebRTC attempts say direct connections are blocked on its network (`directPath.ts`). */
  readonly directPath = new DirectPathWatch(blocked => {
    if (this.shuttingDown) return;
    this.metaChanged();
    // Every group link still on WebRTC goes native: the ones this side answers on fail with no evidence of their own.
    if (blocked) for (const [linkId, live] of this.links) if (live.stored.group && !live.link?.isDataLinkOpen) void this.transportOps.edgeWithoutRtc(linkId);
  });

  /** Whether this device's clock seems to be off, from what the relays' answers and several contacts' packets say (`clockWatch.ts`). */
  readonly clock = new ClockWatch(() => { if (!this.shuttingDown) this.metaChanged(); });

  clockOff: (() => void) | undefined;

  /** The pace the app gave (`NodeOptions.pollIntervals`): the Desktop's is the DHT's. */
  readonly ownPollIntervals: PollIntervals;

  readonly localFetch: LocalFetch;

  readonly links = new LinkMap();

  services: StoredService[] = [];

  /**
   * The chats (link ids) and groups (`group:<id>`) on screen: one per page that shows one (`setOnScreen`), so two tabs
   * of the extension on two chats both count.
   */
  readonly onScreen = new Set<string>();

  /** When each chat or group (`group:<id>`) was last on screen, for handing native listeners out least recently used first (`lastUsed`). */
  readonly openedAt = new Map<string, number>();

  shuttingDown = false;

  /** Settles as `shutdown` begins: what is still starting is not waited for past it. */
  stopBegan!: () => void;

  readonly stopping = new Promise<null>((resolve) => { this.stopBegan = () => resolve(null); });

  /** `start` has put the kept transfers back (EngineState.transfersRestored). */
  transfersRestored = false;

  /** `start` has loaded the groups (EngineState.groupsLoaded). */
  groupsLoaded = false;

  /** Settles as `start` has loaded the groups: a group's history reads as stored from then on (`EngineServer.handle`). */
  groupsLoadedNow!: () => void;

  readonly groupsRead = new Promise<void>((resolve) => { this.groupsLoadedNow = resolve; });

  private chatsRestoredNow!: () => void;

  /**
   * Settles once `start` has restored the chats, before it starts their links (`startLinks`, in paced slices: seconds at
   * hundreds of chats): the state lists every chat from then on, and a page may be sent it (`EngineServer.attach`'s
   * `restored`). Rejects as `start` does when it fails first; a start that fails later still rejects `start`'s promise.
   */
  restored = new Promise<void>((resolve) => { this.chatsRestoredNow = resolve; });

  readonly feedbackStartedAt = Date.now();

  readonly feedbackIds = new Set<string>();

  walletFeedbackReady = false;

  readonly walletFeedbackIds = new Set<string>();

  /** `cue`: a finer sound the page plays instead of the event's own when its category is on (apps/ui/src/lib/cues.ts). */
  feedback(type: AttentionEvent["type"], id: string, linkId?: string, mention = false, cue?: AttentionCue) {
    // Do not disturb (WISP 401 § Presence and status): messages, mentions and reactions come quietly; calls still ring.
    if ((type === "message" || type === "reaction") && this.doNotDisturb) return;
    const key = type + ":" + id;
    if (this.feedbackIds.has(key)) return;
    this.feedbackIds.add(key);
    if (this.feedbackIds.size > FEEDBACK_KEPT) this.feedbackIds.delete(this.feedbackIds.values().next().value!);
    this.events.onAttention?.({type, id:key, at:Date.now(), ...(linkId ? {linkId} : {}), ...(mention ? {mention:true} : {}), ...(cue ? {cue} : {})});
  }

  /** A fact that had no sound before the sound categories: its cue is its only sound (engine/cues.ts). */
  cueFeedback({ cue, key }: Cue, linkId?: string) {
    this.feedback("cue", cue + ":" + key, linkId, false, cue);
  }

  /** The newest time written in each chat while this engine runs: a message written well before it is a catch-up. */
  readonly newestAt = new Map<string, number>();

  /**
   * The chats deleted while this engine runs (`removeLink`), with how many times each was: a row that comes for one
   * later is not stored, nor one whose store was under way as it was deleted (`storeNewMessage`), the same invite
   * joined again meanwhile or not.
   */
  readonly removedChats = new Map<string, number>();

  /** The chats whose contact's joined line came while this engine runs (`firstContactRow`), whatever `stored` says. */
  readonly contactSpoke = new WeakSet<LiveLink>();

  /** Per group: when the last message written well before it came, came. What comes after it, as old, is its catch-up. */
  readonly lateAt = new Map<string, number>();

  /** The last place given in each chat while this engine runs (`arrivalKey`). */
  readonly placedAt = new Map<string, number>();

  /**
   * Each 1:1 chat's contact, and each group's member (`clockOf`): how far the time its latest live messages said was
   * from when they came (`CLOCK_SAMPLES` of them). What tells a clock that is behind from a message that is late (`writtenAt`).
   */
  readonly clockLeads = new Map<string, number[]>();

  /** Whose clock a row's time is: a 1:1 chat's contact, or the group's member who wrote it. */
  clockOf(message: StoredMessage): string {
    return message.linkId.startsWith("group:") ? `${message.linkId} ${message.member ?? ""}` : message.linkId;
  }

  /**
   * A contact's row came on the live session of a 1:1 chat, or a member's as it was written (`live`: straight from its
   * author, or in a community handed on at once by a hub that says so; never one caught up): what it says of that clock is kept.
   */
  clockSample(message: StoredMessage, live = false): void {
    if (message.sender !== "peer" || message.sentAt === undefined || message.event || message.via !== "datalink") return;
    if (message.linkId.startsWith("group:") && !(live && message.member)) return;
    const clock = this.clockOf(message);
    this.clockLeads.set(clock, [...(this.clockLeads.get(clock) ?? []), message.sentAt - message.timestamp].slice(-CLOCK_SAMPLES));
  }

  /** Only a new message, or mine going out, says anything (engine/attention.ts): judged by when it was written. */
  messageFeedback(type: "message" | "sent", message: StoredMessage, newest = this.newestAt.get(message.linkId)) {
    const written = writtenAt(message, this.clockLeads.get(this.clockOf(message))), now = Date.now();
    const group = type === "message" && message.linkId.startsWith("group:"), lateAt = group ? this.lateAt.get(message.linkId) : undefined;
    const attention = messageAttention(type, { ...message, timestamp: written }, { startedAt: this.feedbackStartedAt, newest, now, ...(lateAt !== undefined && { lateAt }) });
    if (group && !message.event && now - written > CATCH_UP_SLACK_MS) this.lateAt.set(message.linkId, now);
    if (attention) this.feedback(attention.type, message.linkId + ":" + message.id, message.linkId, attention.mention, attention.cue);
  }

  /**
   * The chat a link's facts belong to, as the pages mute it: a group member's edge, or a community member's
   * payment link, files them in the group (as `storeMessage` does); any other link is its own chat.
   */
  chatOf(linkId: string | undefined): string | undefined {
    if (!linkId) return undefined;
    const edge = this.links.get(linkId)?.stored;
    if (edge?.group && edge.groupPeer && !edge.groupEntry) return `group:${edge.group}`;
    const pay = parsePayLink(linkId);
    return pay ? `group:${pay.groupId}` : linkId;
  }

  readonly stateSnapshot: StateSnapshot;
  readonly fileOps: FileOps;
  readonly walletOps: WalletOps;
  readonly deviceOps: DeviceOps;
  readonly identityOps: IdentityOps;
  readonly chatOps: ChatOps;
  readonly groupOps: GroupOps;
  readonly transportOps: TransportOps;
  readonly appOps: AppOps;
  /** The PLS escrow engine, loaded on first need (a stored contract, an escrow block in a message, an escrow command). */
  readonly escrowOps: LazyEscrowOps;

  constructor(
    readonly events: NodeEvents,
    readonly options: NodeOptions = {},
  ) {
    this.edgeOpenRows = new EdgeOpenRows(chat => this.storage.getMessages(chat));
    this.storage = this.edgeOpenRows.watch(options.storage ?? idbStoragePort);
    this.relays = options.transport ? null : new RelayTransport();
    this.limitedMode = options.limited === true;
    this.startChecking = options.startCheck !== undefined;
    this.transport = this.limitedMode ? refusingWhileLimited(options.transport ?? this.relays!, () => this.limitedMode) : options.transport ?? this.relays!;
    this.groupTransport = withRequestOptions(this.transport, { group: true });
    this.profilePeek = new ProfilePeek({
      transport: this.transport, direct: !!this.transport.configure, online: () => this.networkOn,
      ...(options.singleDevice ? { runsHere: async () => true } : {}),
      readPath: () => readPathOf(this.relays ? { relays: this.relays.describe().relays } : this.settings, !!this.transport.configure),
    });
    this.ownPollIntervals = options.pollIntervals ?? RELAY_POLL_INTERVALS;
    this.localFetch = options.localFetch ?? webLocalFetch;

    this.stateSnapshot = new StateSnapshot(this);
    this.fileOps = new FileOps(this);
    this.walletOps = new WalletOps(this);
    this.deviceOps = new DeviceOps(this);
    this.deviceOps.turnGoodAt = options.turnReadAt ?? null;
    this.identityOps = new IdentityOps(this);
    this.chatOps = new ChatOps(this);
    this.groupOps = new GroupOps(this);
    this.transportOps = new TransportOps(this);
    this.appOps = new AppOps(this);
    this.escrowOps = new LazyEscrowOps(this);

    this.transport.subscribe?.(() => this.metaChanged());
    this.clockOff = this.transport.onServerTime?.((time) => this.clock.server(time.source, time.date, time.sent, time.received));
  }


  /**
   * The Desktop reaches the DHT itself: the relays in Settings are written to, and read from only when the person chose
   * so. With Hide my IP from contacts on, it does not reach the DHT at all: reads and writes go through the relays.
   */
  configureDirect(): void {
    this.transport.configure?.({ relays: this.settings.relays, readRelays: this.settings.readRelays === true, dhtDirect: this.settings.relayOnly !== true });
  }


  /**
   * How often links read Pkarr. The Desktop that keeps to the relays (Hide my IP from contacts) reads every packet from
   * them, background reads too, so it goes at the relays' pace, not the DHT's: at the DHT's, one waiting invite was 45
   * relay reads a minute, against a browser's 30. Links take it as they start; turning the switch restarts them.
   */
  get pollIntervals(): PollIntervals {
    return this.transport.configure && this.settings.relayOnly === true ? RELAY_POLL_INTERVALS : this.ownPollIntervals;
  }


  /** The start in progress or done, and whether it succeeded: `leaveLimited` waits for it. */
  starting: Promise<boolean> | null = null;

  /** Whether the start waits for the profile's passphrase (`profileKey`): known once `start()` read for its record. */
  private passphraseNeeded: Promise<boolean> | null = null;
  private waiting = false;
  private opened: () => void = () => {};
  private readonly passphraseGiven = new Promise<void>((resolve) => { this.opened = resolve; });

  /** Whether the start waits for the profile's passphrase. */
  get waitsForPassphrase(): boolean {
    return this.waiting;
  }

  /**
   * The start gate of an encrypted profile: nothing below `start()` runs before the passphrase opened it. A stop ends
   * it: the start fails ("The engine stopped"), so what waits for it (`ready`, `starting`, the queued calls) settles.
   */
  private async startGate(): Promise<void> {
    const key = this.options.profileKey;
    this.passphraseNeeded = (async () => {
      this.waiting = !!key && !hasDataKey() && !!(await key.home.read());
      return this.waiting;
    })();
    if (await this.passphraseNeeded) await this.passphraseGiven;
    if (this.shuttingDown) throw new Error(STOPPED);
  }

  /**
   * The passphrase of an encrypted profile, while the start waits for it: "Wrong passphrase" reads nothing else and the
   * start keeps waiting; the right one puts the data key in the engine's slot, finishes a migration cut short, and the
   * start goes on. Answered before the start has ended, unlike every other call.
   */
  async unlockProfile(params: { passphrase: string }): Promise<void> {
    const key = this.options.profileKey;
    if (this.shuttingDown) throw new Error(STOPPED);
    if (!key || !this.passphraseNeeded || !(await this.passphraseNeeded) || !this.waiting) throw new Error("This profile is not waiting for its passphrase");
    await unlockProfile(key.home, params.passphrase, key.profile);
    // Stopped while the passphrase was checked: the key would outlive the stop's own drop, and the next engine in the
    // page would take it as its own unlock.
    if (this.shuttingDown) { dropDataKey(); throw new Error(STOPPED); }
    this.waiting = false;
    this.opened();
  }

  start(): Promise<void> {
    const run = this.startGate().then(() => this.startNow());
    this.starting = run.then(() => true, () => false);
    this.restored = Promise.race([this.restored, run]);
    this.restored.catch(() => {});
    return run;
  }

  async startNow(): Promise<void> {
    // Each step of the start, for the page's start-up times (shared/bootMarks.ts): local reads until `engine-chats`.
    bootMark("engine-start");
    if (!this.options.singleDevice && !this.limitedMode && (knownDeviceGate()?.state ?? "single") === "single" && isRestoreUnchecked(await this.deviceOps.restoreMark())) {
      this.limitedMode = true;
      this.restoreCheck = "checking";
    }
    await this.deviceOps.raiseCounters();
    const stored = await this.storage.getSettings();
    this.settings = { ...DEFAULT_SETTINGS, ...stored };
    bootMark("engine-settings");
    const blocked = blockedKeys(this.settings.blockedContacts);
    if (blocked.length) this.settings.blockedContacts = blocked;
    else delete this.settings.blockedContacts;
    this.chatOps.armOwnStatusEnd();
    this.settings.relays = currentRelays(this.settings.relays);
    this.relays?.setRelays(this.settings.relays);
    this.configureDirect();
    this.services = await this.storage.getServices();
    this.backupsLoaded = true;
    await this.identityOps.loadAndStart();
    bootMark("engine-identities");
    if (!this.limitedMode) await this.startWallets();
    bootMark("engine-wallets");

    const links = await this.storage.getLinks();
    this.appOps.unshareServicesOfGone(links);
    this.lastRunDeparted = await this.deviceOps.takeDepartedMark();
    if (this.options.deferChats) for (const row of links) {
      if (!row.group) this.deferredChats.add(row.id);
      else if (!row.groupEntry) this.deferredGroups.add(row.group);
    }
    for (const row of links) if (row.group) this.links.set(row.id, newLiveLink(row, 0, linkFilesFrom(row.id, [], [])));
    // Read and opened once (decrypted on an encrypted profile): settling a history writes its messages, not the record.
    const groups = await this.storage.getGroups();
    for (const group of groups) await this.chatOps.settleHistory(`group:${group.id}`);
    await this.groups.load(this.limitedMode, !!this.options.offline || !!this.options.deferGroups, groups);
    if (!this.limitedMode) await this.deviceOps.dropUnheldGroupMutes();
    this.groupsLoaded = true;
    this.groupsLoadedNow();
    bootMark("engine-groups");
    // The pages hear it now, not after `emitState`'s wait: the chat list draws once it has the groups and every chat
    // (apps/ui/src/lib/sessionHydration.ts), and in the web app the wait ran on the same thread as the chats' reads.
    this.emitState(0);
    this.stateSnapshot.flushPending();
    for (const row of links) {
      if (row.group) continue;
      const newestAt = await this.chatOps.settleHistory(row.id);
      if (this.deferredChats.has(row.id)) {
        this.links.set(row.id, newLiveLink(row, newestAt));
        this.chatOps.chatRestores.set(row.id, null);
        continue;
      }
      await this.chatOps.restoreChat(row);
    }
    this.transfersRestored = true;
    this.chatsRestoredNow();
    bootMark("engine-chats");
    // The state with every chat goes to the pages now as well: left to the wait, it went out once the escrow, the
    // public profiles and the links had started (110 ms later at 40 chats on a phone's pace), and the list waited.
    this.metaChanged(0);
    this.stateSnapshot.flushPending();
    await this.escrowOps.start().catch(() => {});
    this.walletOps.awaitingSoon();
    this.publicProfiles.start();
    if (!this.limitedMode && this.options.enableAppCompanion !== false) await this.deviceOps.companion.start().catch(() => {});
    await this.transportOps.startLinks(links.map((row) => row.id), (linkId) => {
      if (!this.links.get(linkId)?.stored.group) void this.refreshPublicProfiles({ linkId }).catch(() => {});
    });
    if (this.shuttingDown) return;
    bootMark("engine-links");
    this.emitState();
    if (this.networkOn) { this.hold.start(); this.startGroupEntries(); this.prepareSpare(STARTUP_QUIET_MS); this.announceOnline(); }
    // Off the network (`NodeOptions.offline`): no payment asked about, no source, SDK or first-run wallet opened.
    if (!this.limitedMode && !this.options.offline) this.openStartedWallets();
    if (this.appOps.appsOn && !this.appOps.appsWireOnly) void this.appStore.start().catch(() => {});
    if (!this.options.singleDevice && this.networkOn && knownDeviceGate()?.state === "active") void this.startDeviceSet().catch(() => {});
    if (this.options.startCheck) void this.deviceOps.afterStartCheck(this.options.startCheck);
    else if (!this.options.singleDevice && this.limitedMode && knownDeviceGate()?.state === "active") this.deviceOps.readTurnWhileLimited();
    if (this.restoreCheck === "checking" && this.limitedMode) this.deviceOps.checkRestoredTurn(0);
  }

  static readonly RESTORE_CHECK_EVERY_MS = 30_000;


  /** How long an action that needs a fresh turn read waits for one before it is refused (WISP 06 § When a device checks). */
  static readonly TURN_CONFIRM_WAIT_MS = 15_000;

  async shutdown(options: { quiet?: boolean; quitting?: boolean } = {}): Promise<void> {
    const quiet = options.quiet === true || this.deviceOps.gatedOut;
    // A community's link replaced or turned off here and not yet taken by any edge: it goes now, or nobody learns it
    // until this app runs again, and the members keep letting people in with the old link (`LINK_OUT_MS`).
    // Awaited only then: the goodbyes below go out at once otherwise, as the stop's first step.
    if (!quiet && this.groups.linksUntaken().length) await this.linksOut(LINK_OUT_MS);
    this.shuttingDown = true;
    // A start still waiting for the passphrase ends (`startGate`).
    this.waiting = false;
    this.opened();
    this.stopBegan();
    const deviceLinks = this.deviceOps.stopTimers();
    this.appOps.stop();
    if (!quiet) this.depart({ quitting: options.quitting === true });
    const linksStopped = Promise.allSettled([...this.links.values()].map(async (live) => {
      live.carried?.stop();
      await Promise.all([live.link?.stop(!quiet), live.caps?.stop()]);
    }));
    this.directPath.close();
    this.clock.close();
    this.clockOff?.();
    this.transportOps.stopTimers();
    this.walletOps.stopTimers();
    const chatCards = this.chatOps.stopTimers();
    const didClosed = this.identityOps.stop();
    const groupCards = this.groupOps.stopTimers();
    this.fileOps.stop();
    this.escrowOps.stop();
    await Promise.allSettled([
      linksStopped,
      deviceLinks?.stop(),
      this.deviceOps.companion.stop(),
      this.quoteSweeps.stop().then(() => this.groups.flush()),
      this.identities.published(),
      didClosed,
      chatCards,
      groupCards,
      ...this.walletOps.stopAsync(),
      this.nativeQueue,
      this.chatOps.stopOutboxes().then(() => this.hold.stop()),
    ]);
    await this.chatOps.waitDeletions();
    // A state asked for while it stopped would reach the pages after the engine stopped.
    this.stateSnapshot.stop();
    // Stopped, as "Lock and stop" or a profile switch stops it: the data key goes, with every secret opened with it and
    // kept in memory (WISP 04, Unlock and lock). Written last: what was still being written above was sealed with it.
    if (hasDataKey()) dropDataKey();
  }

  /** Waits up to `ms` until an edge took every community link change made here (`Groups.linksUntaken`). */
  private async linksOut(ms: number): Promise<void> {
    const until = performance.now() + ms;
    while (this.groups.linksUntaken().length && performance.now() < until) await new Promise((resolve) => setTimeout(resolve, 100));
  }

  async clearProfileData(): Promise<void> {
    const withdraw = Promise.allSettled([this.hold.withdrawAll(), ...this.identityOps.withdrawAll()]);
    await Promise.race([withdraw, new Promise((resolve) => setTimeout(resolve, CLEAR_WITHDRAW_MS))]);
    await this.shutdown();
    await clearProfileStores();
  }


  /** The settings `getState` gives, without the view of every chat it builds (a host reading one setting). */
  getSettings(): Settings { return this.settings; }


  /**
   * One look at another profile of this device for messages waiting for it (WISP 04 § Checking other profiles): reads
   * only, over this profile's read path, and only when that profile reads the same way. The UI paces it.
   */
  peekProfile({ profile, dbName }: { profile: string; dbName: string }): Promise<PeekResult> {
    return this.profilePeek.peek(profile, dbName);
  }


  /**
   * The window or tab is back in front: every chat looks now, and dropped ones reconnect at once (`returned`: back from
   * hidden or sleep). Back online (`network`): what this run learnt about direct paths and group edges on the old
   * network is forgotten too.
   */
  wake(params: { network?: boolean; returned?: boolean } = {}): void {
    const resetRelays = Boolean(params.network || params.returned);
    // A return on the same network keeps the relays' pushed streams that are still up: opening them again had the relay
    // send a snapshot of every chat's key at each return.
    if (resetRelays) this.transport.networkChanged?.(params.network ? undefined : { returned: true });
    if (params.network) this.directPath.reset();
    // An edge held native on the old network may try WebRTC again on its member's next return.
    if (params.network) { for (const off of this.transportOps.edgeRtcOff.values()) off.held = false; this.transportOps.edgeRtcRetried.clear(); }
    // A group link whose native listener failed to start on the old network tries again at the next tick, its wait anew.
    if (params.network) for (const failed of this.nativeFailed.values()) { failed.at = 0; failed.wait = 0; }
    for (const id of this.onScreen) {
      if (id.startsWith("group:") && this.networkOn) this.transportOps.groupOnScreen(id.slice("group:".length));
    }
    for (const [linkId, live] of this.links) {
      if (resetRelays && live.discoveryError && !live.link?.isDataLinkOpen) { live.discoveryError = undefined; this.chatChanged(linkId); }
      const reconnect = resetRelays && this.networkOn && this.onScreen.has(linkId) && !live.stored.group
        && !!live.stored.pairedPeerKey && live.stored.deliveryMode !== "dht" && !this.deviceOps.blockedChat(live.stored);
      if (reconnect) {
        this.resumeTurns.now(linkId);
        void this.ensureNativeEndpoints(linkId);
      }
      const wakeParams = params.network !== undefined || params.returned !== undefined || reconnect
        ? {
            ...(params.network !== undefined && { network: params.network }),
            ...(params.returned !== undefined && { returned: params.returned }),
            ...(reconnect && { reconnect: true }),
          }
        : undefined;
      live.link?.wake(wakeParams);
    }
    this.hold.wake();
    this.escrowOps.wake();
    if (this.options.enableAppCompanion !== false) this.deviceOps.companion.wake(resetRelays);
    // An Ark, Bark or Spark wallet whose server stopped answering reads (or connects) now, not at the end of its wait;
    // a Fedimint federation waiting to be opened (joined) again is tried now.
    for (const network of WALLET_NETWORKS) for (const wallets of [this.arkWallets, this.barkWallets, this.sparkWallets, this.fedimintWallets]) wallets[network].wake();
    // A wallet source that could not be reached at start-up (no network yet, a server asleep) tries again.
    for (const network of WALLET_NETWORKS) { this.lightnings[network].wake(); this.bitcoins[network].sources.wake(); this.usdtWallets[network].wake(); }
    // An Ark, Bark, Spark or USDT read that came due while the window was hidden or the network switch off: once now.
    this.walletOps.walletPace.catchUp();
  }

  /** An e2e run playing an app from before forward secrecy (WISP 4xx): no ratchet/1, no ratchet, as that app. A release build ignores the key. */
  private static testNoRatchet(): boolean {
    try { return testBuild() && typeof localStorage !== "undefined" && localStorage.getItem("ghostly-test-no-ratchet") === "1"; } catch { return false; }
  }
  static outgoingFileId(linkId: string, wireId: string): string { return outgoingFileId(linkId, wireId); }


  /** The contact can take a file on the open session: files/2 or files/3. */
  static takesFiles(link: GhostLink): boolean { return link.supportsFiles || !!link.supportsLargeFiles; }


  /**
   * Whether both sides take files/3 on the open session. A session that just opened has not heard the
   * contact's capabilities yet: they come in the first second, so this waits for them a little.
   */
  static async largeFilesAgreed(link: GhostLink): Promise<boolean> {
    for (let waited = 0; waited < 4_000 && link.isDataLinkOpen && !link.supportsLargeFiles && link.sessionOffers?.peer === null; waited += 100) {
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    return link.supportsLargeFiles;
  }


  // -- settings ------------------------------------------------------------

  /** The name contacts are told: none while this profile does not share it. */
  get sharedNick(): string | undefined { return this.settings.shareProfile === false ? undefined : this.settings.nick || undefined; }

  get sharedAvatar(): string | undefined { return this.settings.shareProfile === false ? undefined : this.settings.avatar || undefined; }


  async updateSettings({ settings: patch }: { settings: SettingsPatch }): Promise<void> {
    // A value of the wrong kind (from outside the apps) is refused before anything is written.
    const wrongKind = settingsPatchProblem(patch);
    if (wrongKind) throw new Error(wrongKind);
    const { nostr, ...rest } = patch;
    const settings: Partial<Settings> = rest;
    // The backup reminders are the engine's: only a wallet's backup, a profile backup or "Later" changes them.
    delete settings.backupReminders;
    // This profile's status is set and cleared only through `setOwnStatus`, which checks it.
    delete settings.ownStatus;
    const wasOnline = this.networkOn;
    // Checked before anything changes: a relay list with no relay, or a TURN server a browser rejects,
    // would leave this peer unreachable or without WebRTC.
    if (Array.isArray(settings.iceServers)) settings.iceServers = settings.iceServers.map(iceServerSetting);
    // No more than the device record's copy of the settings holds (and a grant): past it, adding a device failed. The
    // servers kept now, sent again (in any order), are not new: a list saved over the cap before keeps working.
    if (settings.iceServers && settings.iceServers.length > MAX_ICE_SERVERS && !sameItems(settings.iceServers, this.settings.iceServers ?? [])) throw new Error(`Use at most ${MAX_ICE_SERVERS} ICE servers`);
    for (const server of settings.iceServers ?? []) { const problem = iceServerProblem(server); if (problem) throw new Error(problem); }
    // Nor addresses longer than the copy holds: the new device refused the grant, so adding one always failed. A server
    // whose addresses are kept now, sent again, is not new.
    if (settings.iceServers?.some((server) => server.urls.length > MAX_NETWORK_ADDRESS_LENGTH && !(this.settings.iceServers ?? []).some((saved) => saved.urls === server.urls))) throw new Error("Use a shorter TURN server address");
    // "Hide my IP from contacts" needs the TURN server every connection to a contact then goes through: it is not
    // turned on without one, and the one it has is not taken away while it is on.
    if (settings.relayOnly !== undefined && typeof settings.relayOnly !== "boolean") throw new Error("relayOnly is on or off");
    const relayOnlyBefore = this.settings.relayOnly === true;
    if ((settings.relayOnly ?? relayOnlyBefore) && relayOnlyProblem(settings.iceServers ?? this.settings.iceServers)) {
      throw new Error(settings.relayOnly ? "Add a TURN server first" : "Hide my IP from contacts needs a TURN server. Turn it off first");
    }
    if (settings.avatar !== undefined && settings.avatar !== "" && typeof sanitizeAvatar(settings.avatar) !== "string") throw new Error("Use a small JPEG picture");
    if (settings.relays && (this.relays || this.transport.configure) && !settings.relays.some((relay) => normalizeRelayUrl(relay))) throw new Error("Enter at least one relay address (https://…)");
    // No more Pkarr relays than the device record's copy holds (and a grant), counted as kept below: each once. The
    // relays kept now, sent again (in any order), are not new: Settings' Read relays and Hide my IP switches send them,
    // and a list saved over the cap before keeps working until it is changed.
    if (settings.relays) {
      const kept = (list: readonly string[]) => this.relays || this.transport.configure ? [...new Set(list.map(normalizeRelayUrl).filter((relay) => relay !== null))] : list;
      const relays = kept(settings.relays);
      if (relays.length > MAX_PKARR_RELAYS && !sameItems(relays, kept(this.settings.relays ?? []))) throw new Error(`Use at most ${MAX_PKARR_RELAYS} Pkarr relays`);
      // Nor one longer than the copy holds: it refused the whole copy, and the new device the grant. One kept now is not new.
      const saved = kept(this.settings.relays ?? []);
      const long = relays.find((relay) => relay.length > MAX_NETWORK_ADDRESS_LENGTH && !saved.includes(relay));
      if (long) throw new Error(`Use a shorter relay address: ${shownAddress(long)}`);
    }
    if (settings.readRelays !== undefined && typeof settings.readRelays !== "boolean") throw new Error("readRelays is on or off");
    if (settings.irohRelays) {
      if (settings.irohRelays.length > MAX_IROH_RELAYS) throw new Error("Use at most five Iroh relays");
      for (const relay of settings.irohRelays) { const problem = irohRelayProblem(relay); if (problem) throw new Error(problem); }
    }
    const irohRelaysChanged = settings.irohRelays !== undefined && JSON.stringify(settings.irohRelays) !== JSON.stringify(this.settings.irohRelays ?? []);
    if (settings.hyperdhtRelay !== undefined) {
      if (typeof settings.hyperdhtRelay !== "string") throw new Error("Enter a relay address (wss://…)");
      settings.hyperdhtRelay = settings.hyperdhtRelay.trim();
      const problem = settings.hyperdhtRelay && hyperdhtRelayProblem(settings.hyperdhtRelay);
      if (problem) throw new Error(problem);
    }
    if (settings.pushRelay !== undefined) {
      if (typeof settings.pushRelay !== "string") throw new Error("Enter a relay address (https://…)");
      settings.pushRelay = settings.pushRelay.trim();
      const problem = settings.pushRelay && pushRelayProblem(settings.pushRelay, this.settings.pushRelay);
      if (problem) throw new Error(problem);
    }
    // Only through setWakeSubscription, which checks it and gives every chat a new token.
    delete (settings as Partial<Settings>).wake;
    delete (settings as Partial<Settings>).wakeRotate;
    delete (settings as Partial<Settings>).wakeOnline;
    delete (settings as Partial<Settings>).wakeMutedGroups;
    delete (settings as Partial<Settings>).wakeHeldBy;
    // Only through setContactBlocked, which also tells each blocked contact not to wake this app.
    delete (settings as Partial<Settings>).blockedContacts;
    delete (settings as Partial<Settings>).wakeRenew;
    // Only through setGroupTransport, which starts the group's edges again on it.
    delete (settings as Partial<Settings>).groupTransports;
    // The first-run wallet setup's record: the engine's alone.
    delete (settings as Partial<Settings>).walletSetup;
    const relayBefore = this.hyperdhtRelay;
    // Of the Nostr settings, only what the patch names changes; the rest stays as stored (or the defaults).
    if (nostr) {
      const current = effectiveNostrSettings(this.settings.nostr);
      settings.nostr = { relays: normalizeNostrRelays(nostr.relays ?? current.relays), autoLoadProfiles: (nostr.autoLoadProfiles ?? current.autoLoadProfiles) === true, publish: (nostr.publish ?? current.publish) === true };
    }
    this.settings = { ...this.settings, ...settings };
    if (!this.settings.irohRelays?.length) delete this.settings.irohRelays;
    if (this.settings.relayOnly !== true) delete this.settings.relayOnly;
    const relayOnlyChanged = (this.settings.relayOnly === true) !== relayOnlyBefore;
    // Pinned relays (`options.irohRelays`) stay whatever the setting says.
    if (irohRelaysChanged && !this.options.irohRelays?.length) void this.transportOps.rehomeIroh();
    if (settings.relays) {
      this.relays?.setRelays(settings.relays);
      if (this.relays) this.settings.relays = this.relays.describe().relays;
      // The Desktop writes to them: kept as the browsers keep theirs. Elsewhere (a transport of one's own) as given.
      else if (this.transport.configure) this.settings.relays = [...new Set(settings.relays.map(normalizeRelayUrl).filter((relay): relay is string => relay !== null))];
    }
    if (settings.relays || settings.readRelays !== undefined || relayOnlyChanged) {
      if (this.settings.readRelays !== true) delete this.settings.readRelays;
      this.configureDirect();
    }
    await this.storage.putSettings(this.settings);

    if (settings.avatar !== undefined) {
      if (!this.settings.avatar) delete this.settings.avatar;
      await this.storage.putSettings(this.settings);
    }
    if (settings.shareProfile !== undefined) {
      if (settings.shareProfile !== false) delete this.settings.shareProfile;
      await this.storage.putSettings(this.settings);
    }
    // Send typing indicator: absent means on; turned off, a `start` standing anywhere is ended now.
    if (settings.sendTyping !== undefined) {
      if (settings.sendTyping !== false) delete this.settings.sendTyping;
      else this.settings.sendTyping = false;
      await this.storage.putSettings(this.settings);
      if (settings.sendTyping === false) { for (const live of this.links.values()) live.link?.setTyping(false); this.groups.stopTyping(); }
    }
    // Share when I'm online: absent means on; either way every live contact hears it at once (WISP 401 § Presence and status).
    if (settings.sharePresence !== undefined) {
      if (settings.sharePresence !== false) delete this.settings.sharePresence;
      else this.settings.sharePresence = false;
      await this.storage.putSettings(this.settings);
      this.chatOps.sayStatus();
    }
    // A headless daemon's presence (the CLI's `daemonPresence`): absent means off, as kept; the daemon says it.
    if (settings.daemonPresence !== undefined) {
      if (settings.daemonPresence !== true) delete this.settings.daemonPresence;
      await this.storage.putSettings(this.settings);
    }
    // Automatic downloads and serving group files (WISP 503): absent means on, as kept.
    for (const key of ["autoDownloads", "serveFiles"] as const) {
      if (settings[key] === undefined) continue;
      if (settings[key] !== false) delete this.settings[key];
      else this.settings[key] = false;
      await this.storage.putSettings(this.settings);
      // Off: what was chosen to fetch by itself and is not here yet stops coming.
      if (key === "autoDownloads" && settings[key] === false) await this.groups.autoDownloadsOff();
    }
    // Load public profiles: absent means on; turned off, nothing read before is kept.
    if (settings.publicProfiles !== undefined) {
      if (settings.publicProfiles !== false) delete this.settings.publicProfiles;
      else this.settings.publicProfiles = false;
      await this.storage.putSettings(this.settings);
      if (settings.publicProfiles === false) { await this.publicProfiles.clear(); this.identityOps.publicActivity.clear(); }
    }
    // Contacts connected now are told at once, the others on their next session.
    if (settings.avatar !== undefined || settings.shareProfile !== undefined) {
      for (const live of this.links.values()) if (!this.groupOps.quietEdge(live.stored)) live.link?.setAvatar(this.sharedAvatar);
    }
    if (settings.nick !== undefined || settings.shareProfile !== undefined) {
      // GhostLink tells a paired peer directly; a legacy one still reads the record.
      for (const live of this.links.values()) if (!this.groupOps.quietEdge(live.stored)) live.link?.setNick(this.sharedNick);
      // A chat that is not live learns the name from the capability record.
      this.capsChanged();
    }
    if (settings.hyperdhtRelay !== undefined) {
      // The default is kept as no setting at all, so a later default reaches whoever never chose.
      if (settings.hyperdhtRelay === DEFAULT_HYPERDHT_RELAY) delete this.settings.hyperdhtRelay;
      await this.storage.putSettings(this.settings);
      if (this.hyperdhtRelay !== relayBefore && this.networkOn) await this.transportOps.relayChanged();
    }
    if (settings.pushRelay !== undefined) {
      if (!this.settings.pushRelay) delete this.settings.pushRelay;
      await this.storage.putSettings(this.settings);
    }
    if (settings.escrowAutoApproveSats !== undefined) {
      if (!this.settings.escrowAutoApproveSats) delete this.settings.escrowAutoApproveSats;
      await this.storage.putSettings(this.settings);
    }
    if (settings.escrowOwnerChat !== undefined) {
      this.settings.escrowOwnerChat = this.settings.escrowOwnerChat?.trim();
      if (!this.settings.escrowOwnerChat) delete this.settings.escrowOwnerChat;
      await this.storage.putSettings(this.settings);
    }
    if (settings.escrowMainnetBeta !== undefined) {
      if (settings.escrowMainnetBeta !== true) delete this.settings.escrowMainnetBeta;
      await this.storage.putSettings(this.settings);
    }
    if (settings.holdStorage !== undefined) {
      if (!this.settings.holdStorage) delete this.settings.holdStorage;
      await this.storage.putSettings(this.settings);
      this.hold.storageChanged();
    }
    if (wasOnline && !this.networkOn) {
      // Add a device stops too, and says why: its one-time link would read the relays until its code ran out.
      void this.enrollment?.cancel("offline").catch(() => {});
      // The chats still waiting to resume wait for the network now: it starts them anew when it is back.
      this.transportOps.resumeLine?.clear();
      await Promise.allSettled(
        [...this.links.values()].map(async (live) => {
          live.carried?.stop();
          await live.link?.stop(true); await live.caps?.stop(); live.caps = undefined;
          live.link = null;
          live.status = "offline";
          live.dataLink = "idle";
        }),
      );
      await this.deviceOps.stopDeviceSet();
      if (this.options.enableAppCompanion !== false) await this.deviceOps.companion.onlineChanged(false);
    } else if (!wasOnline && this.networkOn && await this.deviceOps.turnBeforeOnline()) {
      await this.transportOps.startLinks([...this.links.keys()]);
      this.hold.start();
      this.startGroupEntries();
      this.prepareSpare(STARTUP_QUIET_MS);
      this.announceOnline();
      void this.did.publishNow().catch(() => {});
      this.identities.networkBack();
      if (this.options.enableAppCompanion !== false) void this.deviceOps.companion.onlineChanged(true);
      // As at a start online: the links to the other devices, on the good read just made.
      if (!this.options.singleDevice && knownDeviceGate()?.state === "active") void this.startDeviceSet({ justRead: true }).catch(() => {});
    } else if (wasOnline && this.networkOn && relayOnlyChanged) await this.transportOps.restartLinksForRelayOnly();
    // Off: what contacts held and was left waiting on their storage is picked up now.
    if (relayOnlyChanged && this.settings.relayOnly !== true) this.hold.wake();
    if (wasOnline && !this.networkOn) this.transportOps.stopGroupEntries();
    if (wasOnline && !this.networkOn) await this.hold.stop();
    // On again: each wallet read that came due while it was off, once.
    if (!wasOnline && this.networkOn) this.walletOps.walletPace.catchUp();
    // A profile with a device set: its standbys go through these relays and servers, and stay off with the network.
    const gate = knownDeviceGate();
    if (((gate && gate.state !== "single") || this.deviceLinks) && (["online", "relays", "readRelays", "irohRelays", "iceServers", "pushRelay", "hyperdhtRelay", "relayOnly"] as const).some((key) => key in settings)) {
      await this.syncDeviceNetwork().catch(() => {});
    }
    const viewsChanged = wasOnline !== this.networkOn || relayOnlyChanged || irohRelaysChanged
      || (settings.hyperdhtRelay !== undefined && this.hyperdhtRelay !== relayBefore)
      || settings.holdStorage !== undefined || settings.publicProfiles !== undefined;
    if (viewsChanged) this.emitState();
    else this.metaChanged();
  }


  /** How often a running active device reads the turn (WISP 06 § When a device checks: every 10 minutes, with jitter). */
  static readonly ACTIVE_TURN_EVERY_MS = 10 * 60_000;

  /** How often the tombstones are put again (WISP 06: every hour while the profile exists). */
  static TOMBSTONE_EVERY_MS = 60 * 60_000;


  /**
   * Whether a group's link (an edge, an entry session) runs native endpoints (WISP 902 § Transports): where this app has
   * no WebRTC (the Linux Desktop), and where the member's has none, as its packet said. Between two apps that have
   * WebRTC it runs none, as before: a group of eight would otherwise hold seven listeners per transport for nothing.
   */
  private keepsGroupNative(stored: StoredLink): boolean {
    if (this.options.webrtcGroupLinks) return false;
    return !this.contactRtc() || this.transportOps.edgeRtcOff.has(stored.id) || (!!stored.peerTransports && !stored.peerTransports.includes("webrtc/1"))
      || this.transportOps.groupNativeChoice(stored) !== undefined;
  }


  /**
   * Whether chats and group edges run WebRTC: where the page has it, but not while Hide my IP from contacts is on where
   * that WebRTC does not keep to the relay (`webrtcIgnoresRelayOnly`, the CLI). Calls are refused there on their own.
   */
  private contactRtc(): boolean {
    return typeof RTCPeerConnection !== "undefined" && !(this.options.webrtcIgnoresRelayOnly && this.settings.relayOnly === true);
  }

  // -- Domain Manager Delegators ---------------------------------------------
  get nativeQueues() { return this.transportOps.nativeQueues; }
  get nativeQueue(): Promise<void> { return this.transportOps.nativeQueue; }
  get spare(): SpareInvite | null { return this.chatOps.spare; }
  set spare(value: SpareInvite | null) { this.chatOps.spare = value; }
  get outboxes() { return this.chatOps.outboxes; }
  get editQueues() { return this.chatOps.editQueues; }
  get editBuffer() { return this.chatOps.editBuffer; }
  get quoteSweeps() { return this.chatOps.quoteSweeps; }
  get unresolvedQuotes() { return this.chatOps.unresolvedQuotes; }
  get quotesIndexed() { return this.chatOps.quotesIndexed; }
  get wakeLimiter() { return this.deviceOps.wakeLimiter; }
  get transfers() { return this.fileOps.transfers; }
  get fileDesk() { return this.fileOps.fileDesk; }
  get stateTimer(): ReturnType<typeof setTimeout> | null { return this.stateSnapshot.stateTimer; }
  set stateTimer(value: ReturnType<typeof setTimeout> | null) { this.stateSnapshot.stateTimer = value; }
  noteOpenReviews(reviews: readonly PaymentReview[]): void { return this.walletOps.noteOpenReviews(reviews); }
  get groupEntryTimer(): ReturnType<typeof setInterval> | null { return this.transportOps.groupEntryTimer; }
  set groupEntryTimer(value: ReturnType<typeof setInterval> | null) { this.transportOps.groupEntryTimer = value; }
  get walletView(): WalletView { return this.walletOps.walletView; }
  set walletView(value: WalletView) { this.walletOps.walletView = value; }
  get walletSetup() { return this.walletOps.walletSetup; }
  get usdtWallets() { return this.walletOps.usdtWallets; }
  get arkWallets() { return this.walletOps.arkWallets; }
  get barkWallets() { return this.walletOps.barkWallets; }
  get fedimintWallets() { return this.walletOps.fedimintWallets; }
  get sparkWallets() { return this.walletOps.sparkWallets; }
  net(network?: WalletNetwork): WalletNetwork { return this.walletOps.net(network); }
  fedimintOf(federation: string | undefined): FedimintWallet | undefined { return this.walletOps.fedimintOf(federation); }
  get paymentCoordinator() { return this.walletOps.paymentCoordinator; }
  networkMints(network?: WalletNetwork): string[] { return this.walletOps.networkMints(network); }
  get wallet() { return this.walletOps.wallet; }
  requestClosed(paymentId: string): boolean { return this.walletOps.requestClosed(paymentId); }
  providers(): ProviderRegistry { return this.walletOps.providers(); }
  loadWalletProviders(): Promise<void> { return this.walletOps.loadWalletProviders(); }
  walletPage(params: { open: boolean; wallet?: string }): void { this.walletOps.walletPage(params); }
  get lightnings(): PerNetwork<LightningCards> { return this.walletOps.lightnings; }
  get bitcoins(): PerNetwork<BitcoinService> { return this.walletOps.bitcoins; }
  get desk(): PaymentDesk { return this.walletOps.desk; }
  get hold(): HoldEngine { return this.deviceOps.hold; }
  get identities() { return this.identityOps.identities; }
  get did() { return this.identityOps.did; }
  get contactLinks() { return this.identityOps.contactLinks; }
  contactAskerHeard(linkId: string, frame: unknown, keys: { mine: string; peer: string }): Promise<void> { return this.identityOps.contactAskerHeard(linkId, frame, keys); }
  get contactAsks() { return this.identityOps.contactAsks; }
  get nostrSocial() { return this.identityOps.nostrSocial; }
  get publicProfiles() { return this.identityOps.publicProfiles; }
  get reactionNotes() { return this.chatOps.reactionNotes; }
  get reactionNotesBefore() { return this.chatOps.reactionNotesBefore; }
  get reactionNotesWhole() { return this.chatOps.reactionNotesWhole; }
  get reactions() { return this.chatOps.reactions; }
  get groups(): Groups { return this.groupOps.groups; }
  get groupEdits() { return this.groupOps.groupEdits; }
  forgetGroupMessage(chat: string, id: string, row?: StoredMessage): Promise<void> { return this.groupOps.forgetGroupMessage(chat, id, row); }
  membership(groupId: string): { me: string; members: ReadonlySet<string> } | undefined { return this.groupOps.membership(groupId); }
  paymentLink(linkId: string) { return this.groupOps.paymentLink(linkId); }
  get groupPayments() { return this.groupOps.groupPayments; }
  refreshWallet(): Promise<void> { return this.walletOps.refreshWallet(); }
  refreshWalletNow(): Promise<void> { return this.walletOps.refreshWalletNow(); }
  get backupsLoaded(): boolean { return this.walletOps.backupsLoaded; }
  set backupsLoaded(value: boolean) { this.walletOps.backupsLoaded = value; }
  observeBackups(): Promise<void> { return this.walletOps.observeBackups(); }
  copied<T>(type: WalletType, network: WalletNetwork | undefined, work: () => T | Promise<T>): Promise<T> { return this.walletOps.copied(type, network, work); }
  walletBackupReminder(params: { event: "later"; wallet: string } | { event: "profile" }): Promise<void> { return this.walletOps.walletBackupReminder(params); }
  pollPaymentStatus(): Promise<void> { return this.walletOps.pollPaymentStatus(); }
  get restoreCheck(): "checking" | "removed" | null { return this.deviceOps.restoreCheck; }
  set restoreCheck(value: "checking" | "removed" | null) { this.deviceOps.restoreCheck = value; }
  readRestoredTurn(): Promise<"wait" | "done"> { return this.deviceOps.readRestoredTurn(); }
  deviceRestoreStartOwn(): Promise<void> { return this.deviceOps.deviceRestoreStartOwn(); }
  startWallets(): Promise<void> { return this.walletOps.startWallets(); }
  openStartedWallets(): void { return this.walletOps.openStartedWallets(); }
  leaveLimited(readAt?: number | null): Promise<void> { return this.deviceOps.leaveLimited(readAt); }
  walletSetupRetry(arg0: { type: WalletType }): Promise<void> { return this.walletOps.walletSetupRetry(arg0); }
  walletSetupDismiss(arg0: { type: WalletType }): Promise<void> { return this.walletOps.walletSetupDismiss(arg0); }
  openWallets(network: WalletNetwork) { return this.walletOps.openWallets(network); }
  get singleWritersWaiting(): boolean { return this.deviceOps.singleWritersWaiting; }
  set singleWritersWaiting(value: boolean) { this.deviceOps.singleWritersWaiting = value; }
  openSingleWriters(): Promise<void> { return this.deviceOps.openSingleWriters(); }
  get turnGoodAt(): number | null { return this.deviceOps.turnGoodAt; }
  set turnGoodAt(value: number | null) { this.deviceOps.turnGoodAt = value; }
  noteGoodTurn(at?: number): void { return this.deviceOps.noteGoodTurn(at); }
  singleWriterTurn(): Promise<boolean> { return this.deviceOps.singleWriterTurn(); }
  depart(options?: { quitting?: boolean }): void { return this.deviceOps.depart(options); }
  get lastRunDeparted(): boolean { return this.deviceOps.lastRunDeparted; }
  set lastRunDeparted(value: boolean) { this.deviceOps.lastRunDeparted = value; }
  get appStore(): LazyApps { return this.appOps.appStore; }
  appList(): Promise<InstalledAppView[]> { return this.appOps.appList(); }
  appBuiltIns(): Promise<BuiltInAppOffer[]> { return this.appOps.appBuiltIns(); }
  appStoreList(): Promise<AppStoreSummary[]> { return this.appOps.appStoreList(); }
  appStorePreview(params: { url: string }): Promise<AppStorePreview> { return this.appOps.appStorePreview(params); }
  appStoreAdd(params: { url: string; key?: string }): Promise<AppStoreSummary> { return this.appOps.appStoreAdd(params); }
  appStoreRemove(params: { key: string }): Promise<void> { return this.appOps.appStoreRemove(params); }
  appStoreRefresh(params?: { key?: string }): Promise<AppStoreSummary[]> { return this.appOps.appStoreRefresh(params); }
  appPreview(params: AppSource): Promise<AppPreview> { return this.appOps.appPreview(params); }
  appInstall(params: { stage?: string; digest: string; grant: string[]; asks?: string[] }): Promise<InstalledAppView> { return this.appOps.appInstall(params); }
  appUpdateAccept(params: { ref: string; sequence?: number; added?: string[] }): Promise<InstalledAppView> { return this.appOps.appUpdateAccept(params); }
  appCheckUpdates(): Promise<AppCheckResult[]> { return this.appOps.appCheckUpdates(); }
  appUninstall(params: { ref: string }): Promise<void> { return this.appOps.appUninstall(params); }
  appRunCheck(params: { ref: string }): Promise<AppRunStatus> { return this.appOps.appRunCheck(params); }
  appFetchFiles(params: { ref: string }): Promise<AppRunStatus> { return this.appOps.appFetchFiles(params); }
  appEntry(params: { ref: string; runAnyway?: boolean }): Promise<AppRunEntry> { return this.appOps.appEntry(params); }
  appRunnable(params: { ref: string; digest?: string }): Promise<void> { return this.appOps.appRunnable(params); }
  appFile(params: { ref: string; path: string; digest?: string }): Promise<Uint8Array> { return this.appOps.appFile(params); }
  appFileAt(params: { ref: string; path: string; digest?: string }): Promise<AppFileAt | null> { return this.appOps.appFileAt(params); }
  appStorageGet(params: { ref: string; scope: string; key: string; digest?: string }): Promise<{ value: import("@ghostly/core").JsonValue } | null> { return this.appOps.appStorageGet(params); }
  appStorageSet(params: { ref: string; scope: string; key: string; value: unknown; digest?: string }): Promise<void> { return this.appOps.appStorageSet(params); }
  appStorageDelete(params: { ref: string; scope: string; key: string; digest?: string }): Promise<void> { return this.appOps.appStorageDelete(params); }
  appStorageKeys(params: { ref: string; scope: string; digest?: string }): Promise<string[]> { return this.appOps.appStorageKeys(params); }
  appDataExport(params: { ref: string }): Promise<AppDataExport[]> { return this.appOps.appDataExport(params); }
  appDataExportText(params: { ref: string }): Promise<AppDataExportText[]> { return this.appOps.appDataExportText(params); }
  chatView(linkId: string): LinkView | undefined { return this.stateSnapshot.chatView(linkId); }
  getState(): EngineState { return this.stateSnapshot.getState(); }
  pushedState(): EngineState { return this.stateSnapshot.pushedState(); }
  groupView(groupId: string): GroupView | undefined { return this.stateSnapshot.groupView(groupId); }
  groupStateView(group: GroupView, edges: Map<string, Map<string, LiveLink>>, wakeTokens: Map<string, string[]>): GroupView { return this.stateSnapshot.groupStateView(group, edges, wakeTokens); }
  groupWakeView(group: GroupView, wakeTokens?: Map<string, string[]>): Pick<GroupView, "wakeTokens" | "wakeMuted"> { return this.stateSnapshot.groupWakeView(group, wakeTokens); }
  groupPaymentHello(arg0: { groupId: string; member: string }): Promise<void> { return this.groupOps.groupPaymentHello(arg0); }
  edgeView(groupId: string, member: string, edges?: Map<string, Map<string, LiveLink>>): GroupEdgeView | undefined { return this.stateSnapshot.edgeView(groupId, member, edges); }
  getMessages(linkId: string): Promise<StoredMessage[]> { return node_getMessages(this, linkId); }
  fileMessages(linkId: string): Promise<StoredMessage[]> { return node_fileMessages(this, linkId); }
  chatsFound(params: { query: string; linkIds: string[] }): Promise<string[]> { return this.chatOps.chatsFound(params); }
  searchMessages(params: {
    query: string;
    linkId?: string;
    linkIds?: readonly string[];
    limit?: number;
    cursor?: MessageSearchCursor;
    maxScan?: number;
  }): Promise<MessageSearchPage> { return node_searchMessages(this, params); }
  deletedIdsOf(linkId: string): string[] { return this.chatOps.deletedIdsOf(linkId); }
  getMessage(linkId: string, id: string): Promise<StoredMessage | undefined> { return node_getMessage(this, linkId, id); }
  messagesByWireId(linkId: string, wireId: string): Promise<StoredMessage[]> { return node_messagesByWireId(this, linkId, wireId); }
  messagePage(asked: { linkId: string; limit?: number; before?: string | number; after?: string | number }): Promise<MessagePage> { return node_messagePage(this, asked); }
  storedPage(arg0: { linkId: string; limit?: number; before?: string | number; after?: string | number }): Promise<MessagePage> { return node_storedPage(this, arg0); }
  pagePlace(linkId: string, bound: string | number, side: "before" | "after"): Promise<{ timestamp: number; id?: string }> { return node_pagePlace(this, linkId, bound, side); }
  saveMessage(params: { linkId: string; messageId: string; remove?: boolean }): Promise<{ error: string | null; removed?: boolean }> { return this.chatOps.saveMessage(params); }
  savedMessages(): Promise<SavedMessage[]> { return this.chatOps.savedMessages(); }
  statusCardIndex(): Promise<CardIndexRow[]> { return node_statusCardIndex(this); }
  createLink(): Promise<{ linkId: string; inviteCode: string }> { return this.chatOps.createLink(); }
  takeInvite(): { mine: LinkParams; inviteCode: string } { return this.chatOps.takeInvite(); }
  prepareSpare(after?: number, aged?: boolean): void { return this.chatOps.prepareSpare(after, aged); }
  joinLink(arg0: { inviteCode: string }): Promise<{ linkId: string }> { return this.chatOps.joinLink(arg0); }
  ensureLink(arg0: LinkParams & { inviteCode?: string }): Promise<{ linkId: string }> { return this.chatOps.ensureLink(arg0); }
  choosePublicProfile(arg0: { linkId: string; choice: ProfileChoice }): Promise<void> { return this.identityOps.choosePublicProfile(arg0); }
  refreshPublicProfiles(arg0: { linkId: string; force?: boolean }): Promise<void> { return this.identityOps.refreshPublicProfiles(arg0); }
  preparePeerProof(arg0: { linkId: string; externalKey: string; adapter?: ProofAdapter }): Promise<ProofChallenge> { return this.identityOps.preparePeerProof(arg0); }
  submitPeerProof(arg0: { linkId: string; challenge: ProofChallenge; event: ProofEvidence }): Promise<void> { return this.identityOps.submitPeerProof(arg0); }
  withdrawPeerProof(arg0: { linkId: string; adapter?: ProofAdapter }): Promise<void> { return this.identityOps.withdrawPeerProof(arg0); }
  beginIdentityProof(params: { provider: string; subject: string; validityDays?: number }) { return this.identityOps.beginIdentityProof(params); }
  completeIdentityProof(params: { draftId: string; evidence: unknown }) { return this.identityOps.completeIdentityProof(params); }
  cancelIdentityProof(params: { draftId: string }): void { return this.identityOps.cancelIdentityProof(params); }
  removeIdentityProof(params: { id: string }): Promise<void> { return this.identityOps.removeIdentityProof(params); }
  shareIdentityProof(params: { linkId: string; id: string }): Promise<void> { return this.identityOps.shareIdentityProof(params); }
  withdrawIdentityProof(params: { linkId: string; id: string }): Promise<void> { return this.identityOps.withdrawIdentityProof(params); }
  recheckIdentityProof(params: { linkId: string; id: string }): Promise<void> { return this.identityOps.recheckIdentityProof(params); }
  newX401HolderKey() { return this.identityOps.newX401HolderKey(); }
  addX401Credential(params: { credential: string; label?: string }) { return this.identityOps.addX401Credential(params); }
  x401Credentials(params?: { values?: boolean }) { return this.identityOps.x401Credentials(params); }
  removeX401Credential(params: { id: string }): Promise<boolean> { return this.identityOps.removeX401Credential(params); }
  setDidListed(params: { id: string; listed: boolean }): Promise<void> { return this.identityOps.setDidListed(params); }
  createContactLink(): Promise<ContactLinkView> { return this.identityOps.createContactLink(); }
  turnOffContactLink(): Promise<void> { return this.identityOps.turnOffContactLink(); }
  contactLinkShown(): void { return this.identityOps.contactLinkShown(); }
  acceptContactRequest(arg0: { id: string }): Promise<{ linkId: string }> { return this.identityOps.acceptContactRequest(arg0); }
  declineContactRequest(arg0: { id: string }): Promise<void> { return this.identityOps.declineContactRequest(arg0); }
  askContactLink(params: { code: string; name: string; text: string; label?: string }): Promise<{ chatId: string }> { return this.identityOps.askContactLink(params); }
  lookupIdentityDisplay(params: { linkId: string; id: string }): Promise<void> { return this.identityOps.lookupIdentityDisplay(params); }
  loadPublicProfile(params: { provider: string; subject: string; force?: boolean }): Promise<void> { return this.identityOps.loadPublicProfile(params); }
  loadPublicPosts(params: { provider: string; subject: string; more?: boolean; force?: boolean }): Promise<PublicPostsView | null> { return this.identityOps.loadPublicPosts(params); }
  loadPublicGraph(params: { provider: string; subject: string; force?: boolean }): Promise<PublicGraphView | null> { return this.identityOps.loadPublicGraph(params); }
  loadPublicPostImage(params: { provider: string; subject: string; postId: string; index: number }): Promise<PublicPostImageView> { return this.identityOps.loadPublicPostImage(params); }
  nostrLoadContact(params: { linkId: string; subject: string; what: "profile" | "follows" | "notes"; more?: boolean }): Promise<void> { return this.identityOps.nostrLoadContact(params); }
  nostrForgetContact(params: { linkId: string; subject: string }): Promise<void> { return this.identityOps.nostrForgetContact(params); }
  nostrLoadOwn(params: { subject: string }): Promise<void> { return this.identityOps.nostrLoadOwn(params); }
  nostrOwnFollows(params: { subject: string }): string[] { return this.identityOps.nostrOwnFollows(params); }
  nostrContactNotes(params: { linkId: string; subject: string }): NostrNoteView[] { return this.identityOps.nostrContactNotes(params); }
  nostrLookup(params: NostrLookupRequest): Promise<NostrLookupResult> { return this.identityOps.nostrLookup(params); }
  nostrDraft(params: NostrDraftRequest): Promise<NostrDraft> { return this.identityOps.nostrDraft(params); }
  nostrPublish(params: { draftId: string; event: unknown }): Promise<NostrPublishResult> { return this.identityOps.nostrPublish(params); }
  confirmPair(arg0: { linkId: string; code: string }): Promise<void> { return this.transportOps.confirmPair(arg0); }
  pollNow(arg0: { linkId: string }): void { return this.transportOps.pollNow(arg0); }
  setWakeSubscription(arg0: { subscription: WakeSubscription | null }): Promise<void> { return this.deviceOps.setWakeSubscription(arg0); }
  setContactBlocked(params: { peerPubKeyZ32: string; blocked: boolean }): Promise<void> { return this.deviceOps.setContactBlocked(params); }
  setWakeMuted(arg0: { linkId: string; muted: boolean }): Promise<void> { return this.deviceOps.setWakeMuted(arg0); }
  wakeConfirm(arg0: { endpoint: string }): Promise<void> { return this.deviceOps.wakeConfirm(arg0); }
  deviceWakeReceived(from: string, target: WakeTarget | null): Promise<void> { return this.deviceOps.deviceWakeReceived(from, target); }
  ownWakeWins(): Promise<void> { return this.deviceOps.ownWakeWins(); }
  rotateWake(): Promise<void> { return this.deviceOps.rotateWake(); }
  syncDeviceTokens(): void { return this.deviceOps.syncDeviceTokens(); }
  shareWake(linkId: string): Promise<void> { return this.deviceOps.shareWake(linkId); }
  setWakeOnline(arg0: { on: boolean }): Promise<void> { return this.deviceOps.setWakeOnline(arg0); }
  announceOnline(): void { return this.deviceOps.announceOnline(); }
  sayOnline(now?: number): void { return this.deviceOps.sayOnline(now); }
  groupMembersChanged(groupId: string): void { return this.deviceOps.groupMembersChanged(groupId); }
  groupHistoryGone(groupId: string): void { return this.deviceOps.groupHistoryGone(groupId); }
  setGroupWakeMuted(groupId: string, muted: boolean): Promise<void> { return this.deviceOps.setGroupWakeMuted(groupId, muted); }
  shareGroupWake(linkId: string): Promise<void> { return this.deviceOps.shareGroupWake(linkId); }
  receiveGroupWake(linkId: string, frame: Record<string, unknown>): void { return this.deviceOps.receiveGroupWake(linkId, frame); }
  wakePeer(live: LiveLink, kind?: WakeKind): void { return this.deviceOps.wakePeer(live, kind); }
  wakeForCall(arg0: { linkId: string }): Promise<boolean> { return this.deviceOps.wakeForCall(arg0); }
  removeLink(arg0: { linkId: string }): void { return this.chatOps.removeLink(arg0); }
  renameLink(arg0: { linkId: string; label: string }): void { return this.chatOps.renameLink(arg0); }
  setActiveLink(arg0: { linkId: string | null }): void { return this.chatOps.setActiveLink(arg0); }
  setOnScreen(linkIds: Iterable<string>, opened?: string | null): void { return this.chatOps.setOnScreen(linkIds, opened); }
  exportLinks() { return this.chatOps.exportLinks(); }
  noteChats(arg0: { linkIds: string[] }): Promise<void> { return this.chatOps.noteChats(arg0); }
  sendMessage(params: { linkId: string; text: string; timestamp?: number; preview?: LinkPreview; replyTo?: string; card?: unknown; button?: string }): Promise<{ error: string | null; refused?: boolean; messageId?: string }> { return this.chatOps.sendMessage(params); }
  sendChatText(live: LiveLink, trimmed: string, timestamp: number, preview?: LinkPreview, reply?: MessageReply, forwarded?: number, card?: StatusCard): Promise<{ error: string | null; refused?: boolean; messageId?: string }> { return this.chatOps.sendChatText(live, trimmed, timestamp, preview, reply, forwarded, card); }
  replyRefusal(linkId: string, messageId: string): Promise<string | null> { return this.chatOps.replyRefusal(linkId, messageId); }
  replyFor(linkId: string, messageId: unknown): Promise<MessageReply | string> { return this.chatOps.replyFor(linkId, messageId); }
  resolveReply(message: StoredMessage): Promise<StoredMessage> { return this.chatOps.resolveReply(message); }
  editMessage(params: { linkId: string; messageId: string; text: string; preview?: LinkPreview; mentions?: GroupMention[]; card?: unknown; held?: boolean }): Promise<{ error: string | null; refused?: boolean; missing?: boolean; messageId?: string; note?: string }> { return this.chatOps.editMessage(params); }
  receiveEdit(linkId: string, edit: WireEdit): Promise<boolean> { return this.chatOps.receiveEdit(linkId, edit); }
  cardWentBare(linkId: string, message: Pick<StoredMessage, "id" | "card" | "cardRestore" | "buttonsRestore">): Promise<void> { return this.chatOps.cardWentBare(linkId, message); }
  restoreCards(linkId: string): Promise<void> { return this.chatOps.restoreCards(linkId); }
  editsFor(linkId: string): EditQueue { return this.chatOps.editsFor(linkId); }
  retryMessage(arg0: { linkId: string; messageId: string }): Promise<void> { return this.chatOps.retryMessage(arg0); }
  setChatHold(arg0: { linkId: string; enabled: boolean }): Promise<void> { return this.deviceOps.setChatHold(arg0); }
  outboxFor(linkId: string): Outbox { return this.chatOps.outboxFor(linkId); }
  messageDetails(arg0: { linkId: string; messageId: string }): Promise<MessageDetailsView | null> { return this.chatOps.messageDetails(arg0); }
  noteFileEnd(linkId: string, fileId: string, error?: string, again?: boolean): Promise<void> { return this.fileOps.noteFileEnd(linkId, fileId, error, again); }
  notePaymentReceipt(linkId: string, paymentId: string): Promise<void> { return this.chatOps.notePaymentReceipt(linkId, paymentId); }
  deleteMessage(arg0: { linkId: string; messageId: string }): { everyone: boolean } { return this.chatOps.deleteMessage(arg0); }
  deleteMessageNow(arg0: { linkId: string; messageId: string }): Promise<{ everyone: boolean }> { return this.chatOps.deleteMessageNow(arg0); }
  removeMessage(arg0: { linkId: string; messageId: string }): Promise<{ error: string | null; refused?: boolean; e?: number }> { return this.chatOps.removeMessage(arg0); }
  removalPending(arg0: { linkId: string; messageId: string }): boolean { return this.chatOps.removalPending(arg0); }
  removalsPending(arg0: { linkId: string }): string[] { return this.chatOps.removalsPending(arg0); }
  namesMine(linkId: string, wireId: string): Promise<boolean> { return this.chatOps.namesMine(linkId, wireId); }
  forgetMessage(linkId: string, messageId: string, removed?: StoredMessage | boolean): Promise<void> { return this.chatOps.forgetMessage(linkId, messageId, removed); }
  forgetQuotes(linkId: string, removed: RemovedQuotes): Promise<string[]> { return this.chatOps.forgetQuotes(linkId, removed); }
  forgetQuotesOf(message: StoredMessage): Promise<void> { return this.chatOps.forgetQuotesOf(message); }
  sendFile(arg0: { linkId: string; file: MessageFile; timestamp: number; replyTo?: string; forwarded?: number }): Promise<void> { return this.fileOps.sendFile(arg0); }
  transferFile(live: LiveLink, file: MessageFile, wireId: string, timestamp: number, fail: (error: string) => void, reply?: WireReply, forwarded?: number): Promise<void> { return this.fileOps.transferFile(live, file, wireId, timestamp, fail, reply, forwarded); }
  fileAction(arg0: { linkId: string; fileId: string; action: "accept" | "decline" | "pause" | "resume" | "cancel" | "resend" | "request" }): void | Promise<void> { return this.fileOps.fileAction(arg0); }
  sayFileOnFloor(live: LiveLink, message: StoredMessage, cancelled?: () => boolean): Promise<void> { return this.fileOps.sayFileOnFloor(live, message, cancelled); }
  floorFilesOf(live: LiveLink): Promise<Map<string, string>> { return this.fileOps.floorFilesOf(live); }
  fileAnnounced(linkId: string, said: DhtFileAnnouncement & { timestamp: number; reply?: { i: string }; forwarded?: number }, packet: DhtPacketFacts): Promise<void> { return this.fileOps.fileAnnounced(linkId, said, packet); }
  sendWaiting(linkId: string): Promise<void> { return this.fileOps.sendWaiting(linkId); }
  receiveFile(linkId: string, wire: { id: string; name: string; size: number; mime: string; timestamp: number; voice?: MessageFile["voice"]; video?: MessageFile["video"]; image?: MessageFile["image"]; reply?: WireReply; forwarded?: number }): FileSink | string { return this.fileOps.receiveFile(linkId, wire); }
  fileProgress(fileId: string | undefined, transferred: number): void { return this.fileOps.fileProgress(fileId, transferred); }
  setDeliveryMode(arg0: { linkId: string; mode: DeliveryMode }): Promise<void> { return this.transportOps.setDeliveryMode(arg0); }
  setTransportPreference(arg0: { linkId: string; preferred: PairedTransport; fallback: boolean }, chosen?: boolean): Promise<void> { return this.transportOps.setTransportPreference(arg0, chosen); }
  setChatTransport(arg0: { linkId: string; transport: PairedTransport | "auto" | "dht" }): Promise<void> { return this.transportOps.setChatTransport(arg0); }
  setGroupTransport(arg0: { groupId: string; transport: PairedTransport | "auto" }): Promise<void> { return this.transportOps.setGroupTransport(arg0); }
  observeTransport(linkId: string): void { return this.transportOps.observeTransport(linkId); }
  noteRtt(live: LiveLink, ms: number): void { return this.transportOps.noteRtt(live, ms); }
  setChatPaymentMethods(arg0: { linkId: string; methods: Partial<Record<PaymentMethodName, boolean>>; networks?: Partial<Record<PaymentMethodName, WalletNetwork[]>> }): Promise<void> { return this.walletOps.setChatPaymentMethods(arg0); }
  connect(arg0: { linkId: string }): Promise<void> { return this.transportOps.connect(arg0); }
  disconnect(arg0: { linkId: string }): void { return this.transportOps.disconnect(arg0); }
  createGroup(arg0: { name: string; profile?: "community" | "mesh" }): Promise<{ groupId: string }> { return this.groupOps.createGroup(arg0); }
  inviteToGroup(arg0: { groupId: string; linkId: string }): Promise<void> { return this.groupOps.inviteToGroup(arg0); }
  acceptGroupInvitation(arg0: { groupId: string }): Promise<void> { return this.groupOps.acceptGroupInvitation(arg0); }
  declineGroupInvitation(arg0: { groupId: string }): Promise<void> { return this.groupOps.declineGroupInvitation(arg0); }
  keepGroup(arg0: { groupId: string }): Promise<void> { return this.groupOps.keepGroup(arg0); }
  switchGroup(arg0: { groupId: string; to: string }): Promise<void> { return this.groupOps.switchGroup(arg0); }
  enableGroupLink(arg0: { groupId: string; reset?: boolean }): Promise<{ link: string }> { return this.groupOps.enableGroupLink(arg0); }
  disableGroupLink(arg0: { groupId: string }): Promise<void> { return this.groupOps.disableGroupLink(arg0); }
  groupLinkTaken(arg0: { groupId: string }): number | null { return this.groupOps.groupLinkTaken(arg0); }
  joinGroupByLink(arg0: { link: string }): Promise<{ groupId: string }> { return this.groupOps.joinGroupByLink(arg0); }
  sendGroupMessage(arg0: { groupId: string; text: string; mentions?: GroupMention[]; replyTo?: string; card?: unknown; button?: string }): Promise<{ error: string | null; messageId?: string; refused?: boolean }> { return this.groupOps.sendGroupMessage(arg0); }
  sendGroupFile(arg0: { groupId: string; file: MessageFile; caption?: string; replyTo?: string; forwarded?: number }): Promise<{ error: string | null; messageId?: string; refused?: boolean }> { return this.groupOps.sendGroupFile(arg0); }
  groupFileCheck(arg0: { groupId: string }): { error: string | null; refused?: boolean } { return this.groupOps.groupFileCheck(arg0); }
  groupMessages(arg0: { groupId: string }): Promise<StoredMessage[]> { return this.groupOps.groupMessages(arg0); }
  pressButton(params: { linkId: string; messageId: string; buttonId: string }): Promise<{ error: string | null; refused?: boolean; paced?: true; messageId?: string }> { return this.chatOps.pressButton(params); }
  forwardMessages(params: { linkId: string; messageIds: string[]; to: string[] }): Promise<{ results: ForwardResult[] }> { return this.chatOps.forwardMessages(params); }
  groupTaken(arg0: { groupId: string; messageId: string; edit?: number; reaction?: number; pin?: number }): number { return this.groupOps.groupTaken(arg0); }
  groupChangeTaken(arg0: { groupId: string; change: "meta" }): number { return this.groupOps.groupChangeTaken(arg0); }
  chatUnconfirmed(arg0: { linkId: string }): { reactions: number[]; pin: number | null } { return this.chatOps.chatUnconfirmed(arg0); }
  react(arg0: { linkId: string; messageId: string; emoji: string }): Promise<{ error: string | null; refused?: boolean; n?: number }> { return this.chatOps.react(arg0); }
  resendGroupReactions(groupId: string, linkId: string): Promise<void> { return this.groupOps.resendGroupReactions(groupId, linkId); }
  pinMessage(arg0: { linkId: string; messageId?: string; remove?: boolean }): Promise<{ error: string | null; refused?: boolean; n?: number }> { return this.chatOps.pinMessage(arg0); }
  appId(arg0: { linkId: string; ref: string }): { app: string } { return this.appOps.appId(arg0); }
  appIsOpen(arg0: { linkId: string; ref: string }): boolean { return this.appOps.appIsOpen(arg0); }
  appOpen(arg0: { linkId: string; ref: string; version: string; digest?: string }): Promise<{ app: string }> { return this.appOps.appOpen(arg0); }
  appClose(arg0: { linkId: string; ref: string }): void { return this.appOps.appClose(arg0); }
  appSend(arg0: { linkId: string; ref: string; data: unknown; digest?: string }): Promise<{ error: AppSendError | null }> { return this.appOps.appSend(arg0); }
  get appRanges() { return this.appOps.appRanges; }
  appRangeAsked(linkId: string, task: AppRangeTask): void { return this.appOps.appRangeAsked(linkId, task); }
  appServe(arg0: { linkId: string; ref: string; file: string; digest?: string }): Promise<{ serve: string } | { error: "not-open" | "offline" | "peer-closed" }> { return this.appOps.appServe(arg0); }
  appUnserve(arg0: { linkId: string; serve: string }): void { return this.appOps.appUnserve(arg0); }
  appRangeAnswer(arg0: { linkId: string; app: string; request: number; bytes?: Uint8Array; size?: number; error?: "changed" | "gone" }): Promise<void> { return this.appOps.appRangeAnswer(arg0); }
  appRemoteRead(arg0: { linkId: string; ref: string; serve: string; offset: number; length: number; digest?: string }): Promise<{ bytes: Uint8Array; size: number } | { error: string }> { return this.appOps.appRemoteRead(arg0); }
  appsCloseAll(): void { return this.appOps.appsCloseAll(); }
  appsCloseOf(ref: string): void { return this.appOps.appsCloseOf(ref); }
  pinCame(chat: string, by: string, pin: WirePin): Promise<StoredPin> { return this.chatOps.pinCame(chat, by, pin); }
  leaveGroup(arg0: { groupId: string }): Promise<{ admin?: string }> { return this.groupOps.leaveGroup(arg0); }
  removeGroupMember(arg0: { groupId: string; key: string }): Promise<void> { return this.groupOps.removeGroupMember(arg0); }
  makeGroupAdmin(arg0: { groupId: string; key: string }): Promise<void> { return this.groupOps.makeGroupAdmin(arg0); }
  setGroupHub(arg0: { groupId: string; key: string; role: "pin" | "exclude" | null }): Promise<void> { return this.groupOps.setGroupHub(arg0); }
  rotateGroup(arg0: { groupId: string }): Promise<void> { return this.groupOps.rotateGroup(arg0); }
  setGroupPicture(arg0: { groupId: string; picture: string | null }): Promise<void> { return this.groupOps.setGroupPicture(arg0); }
  renameGroup(arg0: { groupId: string; name: string }): Promise<void> { return this.groupOps.renameGroup(arg0); }
  setGroupCall(arg0: { groupId: string; sfu: string | null; e2ee?: boolean }): Promise<void> { return this.groupOps.setGroupCall(arg0); }
  forgetGroup(arg0: { groupId: string }): Promise<void> { return this.groupOps.forgetGroup(arg0); }
  groupCallToken(params: { groupId: string }): Promise<GroupCallPass> { return runGroupCallToken(this, params); }
  groupCallModerate(params: { groupId: string; act: GroupCallModerationAct; target?: string; src?: GroupCallSource[] }): Promise<GroupCallModerationResult> { return runGroupCallModerate(this, params); }
  groupCallOccupancy(arg0: { groupId: string }): Promise<GroupCallOccupancyResult> { return this.groupOps.groupCallOccupancy(arg0); }
  groupCallKey(arg0: { groupId: string }): { epoch: number; key: string } | null { return this.groupOps.groupCallKey(arg0); }
  setCallSignal(arg0: { linkId: string; signal: string | null }): Promise<void> { return this.chatOps.setCallSignal(arg0); }
  callOfferHeld(arg0: { linkId: string; ts: number }): void { return this.chatOps.callOfferHeld(arg0); }
  setTyping(arg0: { linkId: string; typing: boolean; kind?: TypingKind; status?: string }): void { return this.chatOps.setTyping(arg0); }
  setGroupTyping(arg0: { groupId: string; typing: boolean; kind?: TypingKind; status?: string }): void { return this.groupOps.setGroupTyping(arg0); }
  sendGroupP2PCallPresence(arg0: { groupId: string; presence: GroupP2PCallPresence }): boolean { return this.groupOps.sendGroupP2PCallPresence(arg0); }
  sendGroupP2PCallSignal(arg0: { groupId: string; signal: GroupP2PCallSignal }): boolean { return this.groupOps.sendGroupP2PCallSignal(arg0); }
  get idleTimer(): ReturnType<typeof setTimeout> | undefined { return this.chatOps.idleTimer; }
  set idleTimer(value: ReturnType<typeof setTimeout> | undefined) { this.chatOps.idleTimer = value; }
  setPresence(arg0: { presence: Presence | null }): void { return this.chatOps.setPresence(arg0); }
  setOwnStatus(arg0: { status: PersonStatus }): Promise<void> { return this.chatOps.setOwnStatus(arg0); }
  clearOwnStatus(): Promise<void> { return this.chatOps.clearOwnStatus(); }
  getOwnStatus(): { presence?: Presence; status?: PersonStatus; sharePresence: boolean } { return this.chatOps.getOwnStatus(); }
  get doNotDisturb(): boolean { return this.chatOps.doNotDisturb; }
  setFastPoll(arg0: { linkId: string; fast: boolean }): void { return this.transportOps.setFastPoll(arg0); }
  request(peerPubKeyZ32: string, serviceId: string, request: ClientRequest): Promise<ClientResponse> { return this.appOps.request(peerPubKeyZ32, serviceId, request); }
  walletAddMint(arg0: { url: string; primary?: boolean; network?: WalletNetwork }): Promise<{ url: string; name: string }> { return this.walletOps.walletAddMint(arg0); }
  walletCreate(params: WalletCreate): Promise<WalletInstanceView> { return this.walletOps.walletCreate(params); }
  walletHistory(arg0: { network: WalletNetwork; limit: number }): Promise<WalletTx[]> { return this.walletOps.walletHistory(arg0); }
  walletTestCoins(arg0: WalletTestCoins): Promise<TestCoinsResult> { return this.walletOps.walletTestCoins(arg0); }
  walletRemove(arg0: WalletRemove): Promise<void> { return this.walletOps.walletRemove(arg0); }
  acceptsNetwork(stored: StoredLink | undefined, method: PaymentMethodName, network: WalletNetwork): boolean { return this.walletOps.acceptsNetwork(stored, method, network); }
  walletSetPrimaryMint(arg0: { url: string }): Promise<void> { return this.walletOps.walletSetPrimaryMint(arg0); }
  walletRemoveMint(arg0: { url: string; acceptLoss?: boolean }): Promise<void> { return this.walletOps.walletRemoveMint(arg0); }
  walletReceiveLightning(arg0: { amount: number; via?: "cashu"; network?: WalletNetwork; card?: string }) { return this.walletOps.walletReceiveLightning(arg0); }
  walletWatchInvoice(arg0: { invoice: string; network?: WalletNetwork }) { return this.walletOps.walletWatchInvoice(arg0); }
  walletQuoteInvoice(arg0: { invoice: string; via?: "cashu"; network?: WalletNetwork; card?: string; amount?: number }) { return this.walletOps.walletQuoteInvoice(arg0); }
  walletPayQuote(arg0: { quote: string; mint: string; note?: string; confirmedReal?: boolean; linkId?: string; invoice?: string }) { return this.walletOps.walletPayQuote(arg0); }
  lnurlResolve(arg0: { text: string; network?: WalletNetwork }) { return this.walletOps.lnurlResolve(arg0); }
  lnurlInvoice(arg0: { id: string; amount: number; comment?: string; network?: WalletNetwork }) { return this.walletOps.lnurlInvoice(arg0); }
  checkPayment(params: { linkId: string; paymentId: string }) { return this.walletOps.checkPayment(params); }
  lightningSetSource(arg0: { providerId: string; values: Record<string, string>; network?: WalletNetwork; card?: string }) { return this.walletOps.lightningSetSource(arg0); }
  lightningClearSource(params?: { network?: WalletNetwork; card?: string }) { return this.walletOps.lightningClearSource(params); }
  lightningRetrySource(params?: { network?: WalletNetwork; card?: string }) { return this.walletOps.lightningRetrySource(params); }
  lightningReconfigureSource(arg0: { values: Record<string, string>; network?: WalletNetwork; card?: string }) { return this.walletOps.lightningReconfigureSource(arg0); }
  lightningRefresh(params?: { network?: WalletNetwork; card?: string }) { return this.walletOps.lightningRefresh(params); }
  lightningSetReceive(arg0: { network: WalletNetwork; card: string }) { return this.walletOps.lightningSetReceive(arg0); }
  lightningRename(arg0: { network: WalletNetwork; card: string; name: string }) { return this.walletOps.lightningRename(arg0); }
  bitcoinSetSource(arg0: { providerId: string; values: Record<string, string>; network?: WalletNetwork }) { return this.walletOps.bitcoinSetSource(arg0); }
  bitcoinClearSource(params?: { network?: WalletNetwork }) { return this.walletOps.bitcoinClearSource(params); }
  bitcoinRetrySource(params?: { network?: WalletNetwork }) { return this.walletOps.bitcoinRetrySource(params); }
  bitcoinReconfigureSource(arg0: { values: Record<string, string>; network?: WalletNetwork }) { return this.walletOps.bitcoinReconfigureSource(arg0); }
  bitcoinReceiveAddress(params?: { network?: WalletNetwork }) { return this.walletOps.bitcoinReceiveAddress(params); }
  bitcoinRefresh(params?: { network?: WalletNetwork }) { return this.walletOps.bitcoinRefresh(params); }
  walletInspectCashu(arg0: { text: string }) { return this.walletOps.walletInspectCashu(arg0); }
  walletReceiveToken(arg0: { token: string }) { return this.walletOps.walletReceiveToken(arg0); }
  walletExport(params?: { network?: WalletNetwork }) { return this.walletOps.walletExport(params); }
  usdtCreate(params: Parameters<EngineApi["usdtCreate"]>[0]) { return this.walletOps.usdtCreate(params); }
  usdtUnlock(params: { password: string; network?: WalletNetwork }) { return this.walletOps.usdtUnlock(params); }
  usdtReveal(params: { password?: string; network?: WalletNetwork }) { return this.walletOps.usdtReveal(params); }
  usdtLock(params?: { network?: WalletNetwork }) { return this.walletOps.usdtLock(params); }
  usdtRefresh(params?: { network?: WalletNetwork }) { return this.walletOps.usdtRefresh(params); }
  usdtExportBackup(params: { password: string; network?: WalletNetwork }) { return this.walletOps.usdtExportBackup(params); }
  usdtRestoreBackup(params: { text: string; password: string; network?: WalletNetwork }) { return this.walletOps.usdtRestoreBackup(params); }
  arkCreate(params: Parameters<EngineApi["arkCreate"]>[0]) { return this.walletOps.arkCreate(params); }
  arkUnlock(params: { password: string; network?: WalletNetwork }) { return this.walletOps.arkUnlock(params); }
  arkLock(params?: { network?: WalletNetwork }) { return this.walletOps.arkLock(params); }
  arkBackup(params: { password?: string; network?: WalletNetwork }) { return this.walletOps.arkBackup(params); }
  arkExportBackup(params: { password: string; network?: WalletNetwork }) { return this.walletOps.arkExportBackup(params); }
  arkRestoreBackup(params: { text: string; password: string; network?: WalletNetwork }) { return this.walletOps.arkRestoreBackup(params); }
  arkRefresh(params?: { network?: WalletNetwork }) { return this.walletOps.arkRefresh(params); }
  arkRecover(params?: { network?: WalletNetwork }) { return this.walletOps.arkRecover(params); }
  barkCreate(params: Parameters<EngineApi["barkCreate"]>[0]) { return this.walletOps.barkCreate(params); }
  barkBackup(params?: { network?: WalletNetwork }) { return this.walletOps.barkBackup(params); }
  barkExportBackup(params: { password: string; network?: WalletNetwork }) { return this.walletOps.barkExportBackup(params); }
  barkRestoreBackup(params: { text: string; password: string; network?: WalletNetwork }) { return this.walletOps.barkRestoreBackup(params); }
  barkRefresh(params?: { network?: WalletNetwork }) { return this.walletOps.barkRefresh(params); }
  barkBoard(params?: { network?: WalletNetwork }) { return this.walletOps.barkBoard(params); }
  fedimintPreview(params: { invite: string; network?: WalletNetwork }) { return this.walletOps.fedimintPreview(params); }
  fedimintJoin(params: { invite: string; recover?: boolean; network?: WalletNetwork }) { return this.walletOps.fedimintJoin(params); }
  fedimintLeave(params: { federation: string }) { return this.walletOps.fedimintLeave(params); }
  fedimintRefresh(params?: { network?: WalletNetwork }) { return this.walletOps.fedimintRefresh(params); }
  fedimintSpendNotes(params: { federation: string; amount: number; confirmedReal?: boolean }) { return this.walletOps.fedimintSpendNotes(params); }
  fedimintReceiveNotes(params: { notes: string; network?: WalletNetwork }) { return this.walletOps.fedimintReceiveNotes(params); }
  fedimintInvoice(params: { federation: string; amount: number; memo?: string }) { return this.walletOps.fedimintInvoice(params); }
  fedimintTakeBack(params: { federation: string; operation: string }) { return this.walletOps.fedimintTakeBack(params); }
  fedimintBackup(params?: { network?: WalletNetwork }) { return this.walletOps.fedimintBackup(params); }
  fedimintExportBackup(params: { password: string; network?: WalletNetwork }) { return this.walletOps.fedimintExportBackup(params); }
  fedimintRestoreBackup(params: { text: string; password: string; network?: WalletNetwork }) { return this.walletOps.fedimintRestoreBackup(params); }
  fedimintRestorePhrase(params: { mnemonic: string; invites: string[]; network?: WalletNetwork }) { return this.walletOps.fedimintRestorePhrase(params); }
  sparkCreate(params: Parameters<EngineApi["sparkCreate"]>[0]) { return this.walletOps.sparkCreate(params); }
  sparkBackup(params?: { network?: WalletNetwork }) { return this.walletOps.sparkBackup(params); }
  sparkExportBackup(params: { password: string; network?: WalletNetwork }) { return this.walletOps.sparkExportBackup(params); }
  sparkRestoreBackup(params: { text: string; password: string; apiKey?: string; network?: WalletNetwork }) { return this.walletOps.sparkRestoreBackup(params); }
  sparkRefresh(params?: { network?: WalletNetwork }) { return this.walletOps.sparkRefresh(params); }
  sparkUseForLightning(params?: { network?: WalletNetwork }) { return this.walletOps.sparkUseForLightning(params); }
  preparePayment(params: Parameters<EngineApi["preparePayment"]>[0]) { return this.walletOps.preparePayment(params); }
  refreshNetwork(review: PaymentReview) { return this.walletOps.refreshNetwork(review); }
  approvePayment(params: {id:string;confirmedReal?:boolean}) { return this.walletOps.approvePayment(params); }
  reconcilePayment(params: {id:string}) { return this.walletOps.reconcilePayment(params); }
  cancelPayment(params: {id:string}) { return this.walletOps.cancelPayment(params); }
  dropStaleReviews(now?: number): Promise<PaymentReview[]> { return this.walletOps.dropStaleReviews(now); }
  sendPayment(params: { linkId: string; amount: number; memo?: string; timestamp: number; network?: WalletNetwork; confirmedReal?: boolean }) { return this.walletOps.sendPayment(params); }
  requestPayment(params: { linkId: string; amount: number; memo?: string; timestamp: number; method?: "cashu" | "arkade" | "usdt" | "bark" | "bitcoin" | "fedimint" | "spark"; rail?: "cashu" | "lightning"; network?: WalletNetwork; card?: string }) { return this.walletOps.requestPayment(params); }
  requestGroupPayment(params: { groupId: string; amount: number; memo?: string; timestamp: number; rail: "cashu" | "lightning"; network?: WalletNetwork; card?: string }) { return this.walletOps.requestGroupPayment(params); }
  askToPay(params: { linkId: string; amount: number; method: "arkade" | "usdt" | "bark" | "bitcoin" | "spark" | "fedimint"; memo?: string; timestamp: number; network?: WalletNetwork }) { return this.walletOps.askToPay(params); }
  payRequest(params: { linkId: string; paymentId: string; via?: "lightning"; maxFee?: number; network?: WalletNetwork; confirmedReal?: boolean; card?: string }) { return this.walletOps.payRequest(params); }
  reclaimPayment(arg0: { paymentId: string }): Promise<void> { return this.walletOps.reclaimPayment(arg0); }
  quoteCashuToOnchain(params: CashuOnchainQuoteRequest): Promise<CashuOnchainQuoteView> { return this.walletOps.quoteCashuToOnchain(params); }
  withdrawCashuToOnchain(params: CashuOnchainWithdrawRequest): Promise<CashuOnchainSwapView> { return this.walletOps.withdrawCashuToOnchain(params); }
  listPendingOnchainSwaps(params?: { network?: WalletNetwork; includeTerminal?: boolean }): Promise<PendingOnchainSwapView[]> { return this.walletOps.listPendingOnchainSwaps(params); }
  recoverPendingOnchainSwaps(params?: { network?: WalletNetwork }): Promise<PendingOnchainSwapView[]> { return this.walletOps.recoverPendingOnchainSwaps(params); }
  addService(arg0: { name: string; target: string }): { serviceId: string } { return this.appOps.addService(arg0); }
  removeService(arg0: { serviceId: string }): void { return this.appOps.removeService(arg0); }
  setServiceShared(arg0: { serviceId: string; peerPubKeyZ32: string; shared: boolean }): void { return this.appOps.setServiceShared(arg0); }
  setServiceEnabled(arg0: { serviceId: string; enabled: boolean }): void { return this.appOps.setServiceEnabled(arg0); }
  get saved() { return this.chatOps.saved; }
  setGroupManage(arg0: { groupId: string; on: boolean }): Promise<void> { return this.deviceOps.setGroupManage(arg0); }
  syncDeviceVerifier(): Promise<void> { return this.deviceOps.syncDeviceVerifier(); }
  syncDeviceNetwork(): Promise<void> { return this.deviceOps.syncDeviceNetwork(); }
  get enrollment(): EnrollInviter | EnrollJoiner | null { return this.deviceOps.enrollment; }
  set enrollment(value: EnrollInviter | EnrollJoiner | null) { this.deviceOps.enrollment = value; }
  get deviceLinks(): DeviceLinks | null { return this.deviceOps.deviceLinks; }
  set deviceLinks(value: DeviceLinks | null) { this.deviceOps.deviceLinks = value; }
  get ownDeviceKey(): string | null { return this.deviceOps.ownDeviceKey; }
  set ownDeviceKey(value: string | null) { this.deviceOps.ownDeviceKey = value; }
  contactRtcConfig(): RTCConfiguration { return this.deviceOps.contactRtcConfig(); }
  enrollAllowed(): void { return this.deviceOps.enrollAllowed(); }
  startDeviceSet(arg0?: { justRead?: boolean; added?: string }): Promise<void> { return this.deviceOps.startDeviceSet(arg0); }
  get activeTurnTimer(): ReturnType<typeof setTimeout> | null { return this.deviceOps.activeTurnTimer; }
  set activeTurnTimer(value: ReturnType<typeof setTimeout> | null) { this.deviceOps.activeTurnTimer = value; }
  watchActiveTurn(): void { return this.deviceOps.watchActiveTurn(); }
  readActiveTurn(): Promise<void> { return this.deviceOps.readActiveTurn(); }
  get settingMove(): Promise<unknown> | null { return this.deviceOps.settingMove; }
  set settingMove(value: Promise<unknown> | null) { this.deviceOps.settingMove = value; }
  setMovePorts(): Promise<SetMovePorts | null> { return this.deviceOps.setMovePorts(); }
  deviceSetChanging(): boolean { return this.deviceOps.deviceSetChanging(); }
  moveDeviceSet(remove?: string): Promise<DeviceSetView> { return this.deviceOps.moveDeviceSet(remove); }
  afterDeviceRemoved(key: string): Promise<void> { return this.deviceOps.afterDeviceRemoved(key); }
  finishRemovals(): Promise<void> { return this.deviceOps.finishRemovals(); }
  deviceRemove(arg0: { key: string }): Promise<DeviceSetView> { return this.deviceOps.deviceRemove(arg0); }
  deviceRename(arg0: { key: string; name: string }): Promise<DeviceSetView> { return this.deviceOps.deviceRename(arg0); }
  deviceNewSecret(): Promise<DeviceSetView> { return this.deviceOps.deviceNewSecret(); }
  deviceSecretOfferDismiss(): Promise<void> { return this.deviceOps.deviceSecretOfferDismiss(); }
  deviceSetNoticeSeen(): Promise<void> { return this.deviceOps.deviceSetNoticeSeen(); }
  companionStatus(arg0?: { showSecret?: boolean }): Promise<CompanionStatusView> { return this.deviceOps.companionStatus(arg0); }
  pairCompanion(arg0?: CompanionPairParams): Promise<CompanionStatusView> { return this.deviceOps.pairCompanion(arg0); }
  revokeCompanion(arg0: { device: string; rotateSecret?: boolean }): Promise<CompanionStatusView> { return this.deviceOps.revokeCompanion(arg0); }
  companionSetEnabled(arg0: { enabled: boolean }): Promise<CompanionStatusView> { return this.deviceOps.companionSetEnabled(arg0); }
  syncCompanionNow(arg0?: { device?: string; scopes?: string[]; timeoutSeconds?: number }): Promise<CompanionSyncResultView> { return this.deviceOps.syncCompanionNow(arg0); }
  companionMarkRead(arg0: { scope: string; upToTimestamp: number; messageId?: string }): Promise<void> { return this.deviceOps.companionMarkRead(arg0); }
  deviceTurnCheck(): Promise<null> { return this.deviceOps.deviceTurnCheck(); }
  devicePushState(): Promise<null> { return this.deviceOps.devicePushState(); }
  devicePushSet(): Promise<void> { return this.deviceOps.devicePushSet(); }
  stopReplaced(view: DeviceGateView): Promise<void> { return this.deviceOps.stopReplaced(view); }
  deviceEnrollInvite(arg0: { name: string }): Promise<EnrollView> { return this.deviceOps.deviceEnrollInvite(arg0); }
  deviceEnrollConfirm(arg0: { match: boolean }): Promise<EnrollView> { return this.deviceOps.deviceEnrollConfirm(arg0); }
  deviceEnrollCancel(): Promise<void> { return this.deviceOps.deviceEnrollCancel(); }
  deviceEnrollView(): EnrollView | null { return this.deviceOps.deviceEnrollView(); }
  deviceEnrollJoin(arg0: { code: string; name: string; kind?: DeviceKind; app?: string }): Promise<EnrollView> { return this.deviceOps.deviceEnrollJoin(arg0); }
  deviceEnrollReady(): Promise<"ready" | "set" | "in-use" | "loading"> { return this.deviceOps.deviceEnrollReady(); }
  deviceSet(): Promise<DeviceSetView> { return this.deviceOps.deviceSet(); }
  get handoffGiver(): HandoffGiver | null { return this.deviceOps.handoffGiver; }
  set handoffGiver(value: HandoffGiver | null) { this.deviceOps.handoffGiver = value; }
  get callOn(): boolean { return this.deviceOps.callOn; }
  set callOn(value: boolean) { this.deviceOps.callOn = value; }
  setCallOn(arg0: { on: boolean }): void { return this.deviceOps.setCallOn(arg0); }
  get offersWaiting() { return this.deviceOps.offersWaiting; }
  callSignalHeard(linkId: string, signal: string): void { return this.deviceOps.callSignalHeard(linkId, signal); }
  deviceFetchLeftFiles(arg0: { key: string }): Promise<DeviceSetView> { return this.deviceOps.deviceFetchLeftFiles(arg0); }
  handoffVerifier(): Promise<HandoffVerifier | null> { return this.deviceOps.handoffVerifier(); }
  deviceHandoffVerifier(arg0: { password: string; current?: string }): Promise<void> { return this.deviceOps.deviceHandoffVerifier(arg0); }
  handoffPlan(taker: HandoffTakerFacts | undefined, options?: { view?: WalletView; final?: boolean; pinned?: string[] }): Promise<HandoffWalletPlan> { return this.deviceOps.handoffPlan(taker, options); }
  handoffBusy(taker?: HandoffTakerFacts): Promise<BusyReport | null> { return this.deviceOps.handoffBusy(taker); }
  cardFacts(): Promise<{ pinned: string[]; breez: Map<string, string> }> { return this.deviceOps.cardFacts(); }
  get walletsStarted(): boolean { return this.walletOps.walletsStarted; }
  set walletsStarted(value: boolean) { this.walletOps.walletsStarted = value; }
  quiesceForHandoff(patch: Parameters<typeof moveDevice>[2], taker?: HandoffTakerFacts, cancel?: QuiesceCancel): Promise<BusyReport | null> { return this.deviceOps.quiesceForHandoff(patch, taker, cancel); }
  cancelPendingReviews(): Promise<void> { return this.deviceOps.cancelPendingReviews(); }
  deviceHandoffPush(arg0: { key: string }): Promise<HandoffView | null> { return this.deviceOps.deviceHandoffPush(arg0); }
  deviceHandoffView(): Promise<HandoffView | null> { return this.deviceOps.deviceHandoffView(); }
  deviceHandoffCancel(): Promise<void> { return this.deviceOps.deviceHandoffCancel(); }
  deviceHandoffPull(): Promise<HandoffView | null> { return this.deviceOps.deviceHandoffPull(); }
  deviceHandoffAccept(): Promise<HandoffView | null> { return this.deviceOps.deviceHandoffAccept(); }
  deviceHandoffSettle(): Promise<HandoffView | null> { return this.deviceOps.deviceHandoffSettle(); }
  deviceTakeoverInfo(): { offered: boolean } { return this.deviceOps.deviceTakeoverInfo(); }
  deviceTakeover(): Promise<{ kind: string }> { return this.deviceOps.deviceTakeover(); }
  deviceForkDiscard(arg0: { database: string }): Promise<void> { return this.deviceOps.deviceForkDiscard(arg0); }
  deviceTurnPeek(arg0: { d: string }): Promise<TurnPeek> { return this.deviceOps.deviceTurnPeek(arg0); }
  deviceHandoffAllow(arg0: { key: string }): Promise<void> { return this.deviceOps.deviceHandoffAllow(arg0); }
  devicePing(arg0: { key: string }): Promise<{ ms: number }> { return this.deviceOps.devicePing(arg0); }
  deviceEnrollFinish(): Promise<{ finished: boolean }> { return this.deviceOps.deviceEnrollFinish(); }
  deviceEnrollRemove(): Promise<void> { return this.deviceOps.deviceEnrollRemove(); }
  addLink(params: LinkParams, inviteCode?: string): Promise<string> { return this.chatOps.addLink(params, inviteCode); }
  advertisedServices(peerPubKeyZ32: string): ServiceAd[] { return this.appOps.advertisedServices(peerPubKeyZ32); }
  hostedService(id: string, peerPubKeyZ32: string): HostedHttpService | undefined { return this.appOps.hostedService(id, peerPubKeyZ32); }
  closeGroupLink(linkId: string): Promise<void> { return this.transportOps.closeGroupLink(linkId); }
  openEdge(state: { id: string; seedB64: string }, peer: string, expectPeer?: boolean): Promise<string> { return this.transportOps.openEdge(state, peer, expectPeer); }
  openEntry(link: GroupEntryLink, role: "host" | "guest", seedB64: string, peer: string): Promise<string> { return this.transportOps.openEntry(link, role, seedB64, peer); }
  startGroupEntries(): void { return this.transportOps.startGroupEntries(); }
  startEdge(linkId: string): void { return this.transportOps.startEdge(linkId); }
  startDeferredChat(linkId: string): Promise<void> { return this.transportOps.startDeferredChat(linkId); }
  startDeferredChats(): Promise<void> { return this.transportOps.startDeferredChats(); }
  readDeferredChat(linkId: string): Promise<void> { return this.transportOps.readDeferredChat(linkId); }
  startDeferredGroup(groupId: string): void { return this.transportOps.startDeferredGroup(groupId); }
  startLink(linkId: string): void { return this.transportOps.startLink(linkId); }
  runnableTransports(live: LiveLink | undefined): PairedTransport[] { return this.transportOps.runnableTransports(live); }
  capsChanged(linkId?: string): void { return this.transportOps.capsChanged(linkId); }
  peerCapsChanged(linkId: string, record: CapsRecord): void { return this.transportOps.peerCapsChanged(linkId, record); }
  get nativeFactories(): Partial<Record<NativeTransport, (seedB64: string) => Promise<NativeEndpoint>>> { return this.transportOps.nativeFactories; }
  get deviceNativeFactories(): Partial<Record<NativeTransport, (seedB64: string) => Promise<NativeEndpoint>>> { return this.transportOps.deviceNativeFactories; }
  get irohRelays(): string[] { return this.transportOps.irohRelays; }
  get hyperdhtRelay(): string { return this.transportOps.hyperdhtRelay; }
  get relaysHyperdht(): boolean { return this.transportOps.relaysHyperdht; }
  retryRelayLater(): void { return this.transportOps.retryRelayLater(); }
  groupEdgesByRank(groupId: string, view: GroupView | undefined): LiveLink[] { return this.transportOps.groupEdgesByRank(groupId, view); }
  get anchorCheckAt(): number { return this.transportOps.anchorCheckAt; }
  set anchorCheckAt(value: number) { this.transportOps.anchorCheckAt = value; }
  unanswered(live: LiveLink, now: number): boolean { return this.transportOps.unanswered(live, now); }
  ensureNativeEndpoints(linkId: string, inUse?: boolean, only?: NativeTransport): Promise<void> { return this.transportOps.ensureNativeEndpoints(linkId, inUse, only); }
  nativeStartOrder(linkIds: string[]): string[] { return this.transportOps.nativeStartOrder(linkIds); }
  get resumeTurns(): ResumeTurns { return this.transportOps.resumeTurns; }
  get groupNativeWaiting() { return this.transportOps.groupNativeWaiting; }
  get groupNativeRetryAt(): number { return this.transportOps.groupNativeRetryAt; }
  set groupNativeRetryAt(value: number) { this.transportOps.groupNativeRetryAt = value; }
  get nativeFailed() { return this.transportOps.nativeFailed; }
  retryNative(): void { return this.transportOps.retryNative(); }
  completeGroupMessage(message: StoredMessage): Promise<StoredMessage | void> { return this.groupOps.completeGroupMessage(message); }
  messagesChanged(linkId: string, ids: readonly string[], options?: { fromCompanionSync?: boolean }): Promise<void> { return this.chatOps.messagesChanged(linkId, ids, options); }
  placed(message: StoredMessage, place?: number): StoredMessage { return this.chatOps.placed(message, place); }
  placeAgain(linkId: string, ids: readonly string[]): Promise<void> { return this.chatOps.placeAgain(linkId, ids); }
  placeAbove(linkId: string, id: string): Promise<number | undefined> { return this.chatOps.placeAbove(linkId, id); }
  storeMessage(message: StoredMessage): Promise<void> { return this.chatOps.storeMessage(message); }
  storeNewMessage(message: StoredMessage, straight?: boolean, place?: number): Promise<boolean> { return this.chatOps.storeNewMessage(message, straight, place); }
  viewOf(live: LiveLink): LinkView { return this.stateSnapshot.viewOf(live); }
  emitState(delayMs?: number): void { return this.stateSnapshot.emitState(delayMs); }
  metaChanged(delayMs?: number): void { return this.stateSnapshot.metaChanged(delayMs); }
  chatChanged(linkId: string, delayMs?: number): void { return this.stateSnapshot.chatChanged(linkId, delayMs); }
  groupChanged(groupId: string, delayMs?: number): void { return this.stateSnapshot.groupChanged(groupId, delayMs); }
  historyChanged(linkId: string): void { return this.stateSnapshot.historyChanged(linkId); }
  scheduleState(delayMs: number): void { return this.stateSnapshot.scheduleState(delayMs); }
  flushState(linkId: string): void { return this.stateSnapshot.flushState(linkId); }
  brief(id: string): void { return this.fileOps.brief(id); }
  dropBriefViews(): void { return this.fileOps.dropBriefViews(); }
  escrowPropose(params: EscrowProposeRequest): Promise<EscrowCommandResult> { return this.escrowOps.escrowPropose(params); }
  escrowJoin(params: EscrowJoinRequest): Promise<EscrowCommandResult> { return this.escrowOps.escrowJoin(params); }
  escrowStatus(params: { id: string; linkId?: string; refresh?: boolean; esploraUrl?: string }): Promise<EscrowView> { return this.escrowOps.escrowStatus(params); }
  escrowList(params?: { linkId?: string; state?: string }): Promise<EscrowView[]> { return this.escrowOps.escrowList(params); }
  escrowFund(params: EscrowFundRequest): Promise<EscrowActionResult> { return this.escrowOps.escrowFund(params); }
  escrowRelease(params: EscrowSettleRequest): Promise<EscrowActionResult> { return this.escrowOps.escrowRelease(params); }
  escrowRefund(params: EscrowSettleRequest): Promise<EscrowActionResult> { return this.escrowOps.escrowRefund(params); }
  escrowDispute(params: EscrowDisputeRequest): Promise<EscrowCommandResult> { return this.escrowOps.escrowDispute(params); }
  escrowArbitrate(params: EscrowArbitrateRequest): Promise<EscrowActionResult> { return this.escrowOps.escrowArbitrate(params); }
  escrowCancel(params: { id: string; linkId?: string; reason?: string }): Promise<EscrowCommandResult> { return this.escrowOps.escrowCancel(params); }
  escrowSweepPayout(params: EscrowSweepRequest): Promise<EscrowActionResult> { return this.escrowOps.escrowSweepPayout(params); }
  escrowMarketPost(params: EscrowMarketPostRequest): Promise<EscrowMarketPostResult> { return this.escrowOps.escrowMarketPost(params); }
  escrowMarketList(params?: { linkId?: string; listingType?: PlsMarketListingType; search?: string }): Promise<PlsMarketListingFrame[]> { return this.escrowOps.escrowMarketList(params); }
  escrowMarketClose(params: { linkId: string; id: string }): Promise<EscrowMarketPostResult> { return this.escrowOps.escrowMarketClose(params); }
  escrowCheckOwnerChat(rawOwner: string): Promise<void> { return this.escrowOps.escrowCheckOwnerChat(rawOwner); }
}
