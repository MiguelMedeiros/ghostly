import { iceServerProblem, iceServerSetting, relayOnlyProblem } from "../shared/ice";
import { settingsPatchProblem } from "../shared/settingsPatch";
import type { UsdtPrepared } from "./paymentAdapters/usdt";
import { arkMode, barkMode, sparkMode, sparkNetworkFor, usdtMode } from "./paymentAdapters/walletModes";
import { lazyArkWallet, lazyBarkWallet, lazyFedimintWallet, lazySparkWallet, lazyUsdtWallet } from "./paymentAdapters/lazyWallet";
import type { FedimintWallet } from "./paymentAdapters/fedimintWallet";
import type { FedimintPrepared } from "./paymentAdapters/fedimint";
import type { FedimintSdk } from "./paymentAdapters/fedimintSdk";
import type { BarkPrepared } from "./paymentAdapters/bark";
import type { SparkPrepared } from "./paymentAdapters/spark";
import { PaymentCoordinator } from "./paymentAdapters/coordinator";
import { intentRepository } from "./paymentAdapters/persistence";
import type { ArkPrepared } from "./paymentAdapters/arkade";
import { CashuAdapter, swapSettledAt } from "./paymentAdapters/cashu";
import { AskBackoff } from "./askBackoff";
import type { CashuPrepared } from "./wallet";
import { CASHU_CARD, LightningCards } from "./paymentAdapters/providers/lightningCards";
import { BitcoinService, type BitcoinPrepared } from "./paymentAdapters/providers/bitcoinService";
import { cashuMint } from "./paymentAdapters/providers/cashuMint";
import { BREEZ_SOURCE, CASHU_MINT_SOURCE, normalizePhrase } from "./paymentAdapters/providers/ids";
import { hasSavedCustomProviders, loadedProviderRegistry, loadProviderRegistry } from "./paymentAdapters/providers/load";
import type { ProviderRegistry } from "./paymentAdapters/providers/registry";
import { onAdaptersChanged, registeredLightningProviders, registeredOnchainProviders } from "../plugins/registry";
import type { ProviderHost, ProviderPlatform } from "./paymentAdapters/providers/types";
import type { EngineApi } from "../shared/rpc";
import { APPS_ENABLED, EXTERNAL_IDENTITIES_ENABLED, testBuild, testSwitch } from '../shared/features';
import { RATCHET_CAPABILITY, RatchetBox, emptyRatchetState } from "@ghostly/core";
import { parseCallSignal } from "@ghostly/core";
import { REQUESTS_PER_MINUTE } from "@ghostly/core";
import { APP_RANGE_LIMITS, chatAppId, isAppRef, isAppVersion, isServeId, publicKeyFromZ32, type AppFrameEvent, type AppRangeTask, type AppSendError } from "@ghostly/core";
import { FILE_LIMITS, GROUP_FILE_LIMITS, formatFileSize, groupFileFallback, readGroupFileMeta } from "@ghostly/core";
import { IdentityProofs } from './identities';
import { X401Credentials } from './x401';
import { setOwnDidSource } from '../proofs/ownDid';
import { setPkarrRelaySource } from '../proofs/pkarrRelays';
import { ProfileDid } from './did';
import { ContactLinks } from './contactLinks';
import { ContactAsks } from './contactAsks';
import { effectiveNostrSettings, lazyNostrSocial } from './lazyNostrSocial';
import { PublicProfiles, type ProfileSubject } from './publicProfiles';
import { boundedIdentityFetch } from '../proofs/verify';
import { PublicActivity } from './publicActivity';
import { normalizeNostrRelays } from '../nostr/relays';
import type { NostrDraft, NostrDraftRequest, NostrLookupRequest, NostrLookupResult, NostrNoteView, NostrPublishResult } from '../nostr/types';
import { readPubkyProof } from '../proofs/storage';
import { currentProfileProof, PROFILE_RETRY, PROFILE_TTL, type ProfileChoice } from '../profiles/proof';
import { APPS_CAPABILITY, BUTTON_ID, BUTTONS_CAPABILITY, EDIT_CAPABILITY, STATUS_CARD_CAPABILITY, UPGRADE_CAPABILITY, MAX_EDITS_PER_MESSAGE, STATUS_CARD_LIMITS, checkStatusCard, forwardedAgain, readForwarded, statusCardText, withRequestOptions, type StatusCard, type WireEdit } from "@ghostly/core";
import { FORWARD_MESSAGES, FORWARD_MESSAGE_GONE, FORWARD_TARGETS, copyForForward, forwardError, forwardKind, type ForwardResult } from "./forwards";
import { STATUS_IDLE_AFTER_MS, liveStatus, personStatus, type PersonStatus, type Presence, type StatusState } from "@ghostly/core";
import { TEST_USDT_FAUCET_AMOUNT, arrivalKey, claimedTime, heardTime, receivedTimestamp, shownTime, typingActivity, type TypingActivity, type TypingKind, WALLET_NETWORKS, walletNetworkOf, type GroupMention, type PaymentNetworks, type PaymentReview, type PaymentTarget, type WalletNetwork } from "@ghostly/core";
import { ModeChanged, networkLabel, WrongNetworkError } from "./paymentAdapters/modeGate";
import { assertConfirmedReal, createTiming, WALLET_NAMES, createFailure, crossNetwork, paymentNetwork, paymentNetworksOf, walletInstances } from "./paymentAdapters/walletInstances";
import { migrateWalletNetworks } from "./paymentAdapters/walletNetworks";
import { perNetwork, type PerNetwork } from "./paymentAdapters/perNetwork";
import { COMMUNITY_EDIT_FRAME, INVITE_TAKEN, LIVENESS_MISSED_PINGS, LIVENESS_PING_MS, MAX_GROUP_NAME_LENGTH, engineError, engineText, groupName, parseCommunityEdit, parseEngineError, sanitizeDisplayText, traceLink, cutToUtf8Bytes, sanitizeNick } from "@ghostly/core";
import { ClockWatch, DirectPathWatch, firstDeviceSetSecret } from "@ghostly/core";
import { GROUP_CALL_MODERATION_ACTS, GROUP_CALL_SOURCES, isZ32Key, type GroupCallModerationAct, type GroupCallSource } from "@ghostly/core";
import { GROUP_WAKE_FRAME, GROUP_WAKE_RECEIVE_LIMIT, GroupWakeLimiter, RateWindow, WAKE_CALL_INTERVAL_MS, WAKE_ONLINE_BATCH, WAKE_ONLINE_BATCH_MS, WAKE_ONLINE_DELAY_MS, WAKE_ONLINE_INTERVAL_MS, WakeLimiter, groupWakeFrame, groupWakes, parseGroupWakeFrame, checkPushEndpoint, newWakeToken, vapidKeysMatch, wakeRequest, type PushRequest, type WakeKind, type WakeTarget } from "@ghostly/core";
import { COMMUNITY_REACTION_FRAME, GROUP_REACTION_FRAME, REACTION_LIMITS, ReactionWindow, queueReaction, readReaction, validReactionNumber, wireReaction, type WireReaction } from "@ghostly/core";
import { COMMUNITY_PIN_FRAME, PIN_LIMITS, mayPin, pinIsNewer, pinNumberHolds, readPin, type GroupPinFrame, type WirePin } from "@ghostly/core";
import { CAPS_LIMITS, CapsExchange, DHT_FILE_CAPABILITY, DHT_FILE_TOO_LARGE, DHT_TEXT_CAPABILITY, HOLD_CAPABILITY, dhtFileId, type DhtFileAnnouncement, type DhtPacketFacts, TRANSPORTS, automaticTransport, capsDescriptors, dialDescriptors, type CapsContent, type CapsRecord, type PairingCredentials } from "@ghostly/core";
import { fileMessageText, parseLinkPreview, pairedMessageFrame, pairedMessageFits, pairedEditFits, PAIRED_FRAME_TOO_LARGE, MESSAGE_PACED, type WireReply, type LinkPreview, type PaymentRequest, type PaymentAsk, type Payment, type PaymentResult, HOLD_LIMITS, MAX_DHT_TEXT_BYTES, normalizeRelayUrl, sanitizeAvatar, PeerProofs, emptyProofLedger, emptyIdentityLedger, lastSharedWithMe, receivedIdentityStatus, type ProofChallenge, type ProofEvidence, type ProofAdapter, type ProofScope, type PaymentMethodName } from "@ghostly/core";
import {
  presenceSeenAt,
  DEFAULT_RELAYS,
  currentRelays,
  GhostLink,
  type GhostLinkEvents,
  utf8Encode,
  type IncomingMessage,
  emptyLinkRecords,
  createRelayPayload,
  type Identity,
  DHT_TEXT_BYTES, DHT_MESSAGE_TTL, type DeliveryMode,
  GhostlyHttpError,
  HTTP_SERVICE_PROTO,
  LEGACY_SERVICES,
  MAX_SHARED_APPS,
  LIMITS,
  RELAY_POLL_INTERVALS,
  RTC_CONFIG,
  contactRtcConfig,
  type DeviceKind,
  fromBase64Url,
  type TurnNetwork,
  turnKeys,
  RelayTransport,
  CarriedTransport,
  createChatInvite,
  createIdentity,
  decodeInviteCode,
  inviteOwnership,
  contactAskerHolds,
  OwnInviteError,
  encodeInviteCode,
  edgeParams,
  formatLocalTarget,
  identityFromSeedB64,
  identityFromSeed,
  parseLocalTarget,
  randomBytes,
  serviceIdFromName,
  toBase64Url,
  webLocalFetch,
  type ClientRequest,
  type ClientResponse,
  type DataLinkState,
  type FileSink,
  type HostedHttpService,
  type LinkParams,
  type LinkStatus,
  type LocalFetch,
  type PkarrTransport,
  type PollIntervals,
  type PeerPresence,
  type ServiceAd,
  type PairingProgress,
  type PairingState,
  type NativeEndpoint,
  type NativeTransport,
  type PairedTransport,
  type GroupEntryLink,
  entryParams,
  pacer,
} from "@ghostly/core";
import type { AppRangeAsk, AttentionCue, AttentionEvent, EngineImplementation } from "../shared/rpc";
import { SavedMessages } from "./saved";
import { ChatTextSearch } from "./chatSearch";
import { DEPARTED_KEY, STORES, clearProfileStores, databaseName, fileStore, openDb, store, wrap, committed, type StoredFile } from "../shared/idb";
import { Apps, type AppDataExport, type AppDataExportText, type AppFileAt, type AppCheckResult, type AppPreview, type AppRunEntry, type AppRunStatus, type AppSource, type AppStorePreview, type AppStoreSummary, type BuiltInAppOffer, type InstalledAppView } from "./apps";
import { boundedAppFetch } from "./appFetch";
import { knownDeviceGate, viewOf, type DeviceGateView } from "../devices/gate";
import { deviceNetworkOf, saveDeviceNetwork } from "../devices/network";
import { EnrollCodeError, EnrollInviter, EnrollJoiner, EnrollRefusal, ghostLinkEnrollChannel, recoverEnrollment, type EnrollView, type OpenEnrollChannel } from "../devices/enroll";
import { DeviceLinks, deviceSetView, type DeviceSetView } from "../devices/links";
import { amendDevice, enrollDevice, forgetDevice, moveDevice, readDeviceRecord } from "../devices/store";
import { HandoffGiver, type BusyReport, type HandoffStay, type HandoffView, type QuiesceCancel } from "../devices/handoff";
import { WALLET_SDK_PINS, handoffProfileHost, handoffSelf, meteredConnection, onConnectionChange } from "../devices/handoffHost";
import { LeftFilesFetcher, type LeftFilesStore } from "../devices/handoffFiles";
import { handoffLinks, profileRecords } from "../devices/handoffStandby";
import { handoffPakeReady, isHandoffVerifier, makeHandoffVerifier, provesHandoffPassword, type HandoffVerifier } from "../devices/handoffPake";
import { deviceIdentity, openTurnKeeper } from "../devices/setup";
import { moveSet, resumeSetMove, type SetMovePorts } from "../devices/remove";
import { renameDevice, renamedDeviceName } from "../devices/rename";
import { newDeviceSecretDue } from "../devices/rotate";
import { RESTORE_UNCHECKED_KEY, isRestoreUnchecked, peekTurn, restoreCheckOf, restoredStandby, type TurnPeek } from "../devices/restoreGuard";
import { createDeviceSigningKey } from "../devices/signingKey";
import { afterStop, money, planHandoffWallets, type HandoffTakerFacts, type HandoffWalletPlan, type WalletHome } from "../devices/handoffWallets";
import { clearWalletHomes, readWalletHomes, writeWalletHomes } from "../devices/walletHomes";
import { PushRelayRefusal, postPush, profileWakeAfter, profileWakeOnRemoval, wakeOwnerOf } from "../devices/push";
import { MAX_ALLOWED_TOKENS, forkTimes } from "../devices/state";
import { awayFrom, setAwayWallets, setSingleWriterGate, refuseAway } from "./paymentAdapters/away";
import { breezDatabaseInUse } from "./paymentAdapters/providers/breezDatabases";
import { journaledPayment, lightningPaying } from "./paymentAdapters/providers/lightningService";
import { COUNTER_RAISE_KEY, GROUP_ADMIN_OFF_KEY, PENDING_RAISE_KEY, applyCounterRaise, isCounterRaise, isGroupAdminOff, isPendingRaise, type PendingRaise } from "../devices/raise";
import { FILE_BYTES_STEP, blobDigest, fileBytes, fileBytesOf } from "../shared/fileBytes";
import { isRefusalId } from "../shared/refusals";
import { FileAppender, readStored, removeStored, storedSize, streamStored } from "../shared/storedFiles";
import { FileDesk } from "./fileDesk";
import { groupFileId, storedGroupFiles } from "./groupFiles";
import {
  fetchGroupCallOccupancy, fetchGroupCallToken, groupCallSfu, groupCallStamp, sendGroupCallModeration, type GroupCallModerationResult, type GroupCallOccupancyResult, type GroupCallPass,
} from "./groupCall";
import { DEFAULT_MINTS, TEST_MINT, mintNetwork } from "../shared/mints";
import type {
  ContactLinkView,
  EngineState,
  GroupEdgeView,
  FileTransferView,
  LinkView,
  MessageDetails,
  MessageDetailsView,
  MessageFile,
  CardIndexRow,
  SavedMessage,
  MessagePage,
  MessagePress,
  MessageReply,
  ReactionNote,
  MessageSend,
  GroupView,
  Settings,
  SettingsPatch,
  StoredLink,
  StoredMessage,
  StoredPayment,
  StoredPin,
  StoredService,
  NetworkWalletsView,
  WalletAwaitingView,
  MintView,
  WalletCreate,
  WalletRemove,
  WalletTestCoins,
  TestCoinsResult,
  WalletInstanceView,
  WalletOffer,
  WalletTx,
  WalletType,
  WalletView,
  PublicGraphView,
  PublicPostImageView,
  PublicPostsView,
} from "../shared/types";
import { WALLET_TYPES } from "../shared/types";
import type { PushRelayRefused, WakeSubscription } from "../shared/types";
import { forgetWallet, mainnetBalances, markBackedUp, observeBalances, putOff, type BackupReminders } from "../shared/backupReminder";
import { withoutFrame, type MessageChanges } from "../shared/messageChanges";
import { pairedWireReply, receivedPairedReply, replyRef, replyTo as replyToOriginal } from "../shared/replies";
import { paymentAlias } from "../shared/paymentIds";
import { buttonPress, buttonsState, messageButtons } from "../shared/buttons";
import { canEdit, canRemove, isJoinNotice, takesPeerEdit, withEdit } from "../shared/edits";
import { CardEditPacer, EditBuffer, EditQueue } from "./edits";
import { QuotePurges, QuoteSweeps, patchRemoval, removalNumber, removalRow, withRemoval, type Removal, type RemovedQuotes } from "./removals";
import { ENGLISH_REMOVAL, removalRisksFunds, walletRemoval } from "../shared/walletRemoval";
import { mintAwaiting, sentUntaken, walletAwaiting } from "./walletAwaiting";
import type { WalletRemoval } from "../shared/walletRemoval";
import { TEST_COINS_SATS, faucetError } from "./paymentAdapters/testCoins";
import { composeDetails, fileWire, pathSnapshot, withSend, type PathSnapshot } from "./messageDetails";
import { idbStoragePort, type MessageSearchCursor, type MessageSearchPage, type StoragePort } from "./db";
import { settleAhead } from "./arrival";
import { Groups, meshEdgeIntervals, otherEndSeen, pinKey, reactionKey } from "./groups";
import { communityEdgeIntervals } from "./communityEdgePace";
import { AUTHOR_ORDER_ROOM } from "./groupAuthorOrder";
import { edgeView, keptMeshPeer, meshPeersKeeping } from "./groupEdges";
import { GroupPayments, paymentsMembership } from "./groupPayments";
import { Reactions,groupReactionsToResend, latestReaction, noteAfterChange, noteIfStanding } from "./reactions";
import { mayPinIn, myPin, pinView, pinnedRow, type PinsHost } from "./pins";
import { GroupEdits } from "./groupEdits";
import { CommunityPay, groupLinkId, parsePayLink } from "./communityPay";
import { mayReach } from "./serviceAccess";
import { NotSent, Outbox, RESEND_POLICY } from "./outbox";
import { HoldEngine, holdStoragePlace } from "./hold";
import { RTT_STEP_MS, TransportLog, resumeHere } from "./transportLog";
import { ResumeTurns } from "./resumeTurns";
import { ProfilePeek, readPathOf, type PeekResult } from "./profilePeek";
import { S3Store } from "../backup/s3";
import type { HoldStore } from "../backup/storage";
import { PaymentDesk, refusedLine } from "./payments";
import { CashuWallet, TEST_COINS_NOTE, normalizeMintUrl } from "./wallet";
import { identityCues, knockCue, paymentCue, transportCue, transportMark, type Cue } from "./cues";
import { CATCH_UP_SLACK_MS, CLOCK_SAMPLES, messageAttention, writtenAt } from "./attention";
import { DEFAULT_HYPERDHT_RELAY, hyperdhtRelayProblem } from "../shared/hyperdhtRelay";
import { pushRelayProblem } from "../shared/pushRelay";
import { traceJoin } from "./joinTrace";
import { SETUP_NETWORK, WalletSetup } from "./walletSetup";
import { DEFAULT_IROH_RELAYS, MAX_IROH_RELAYS, createIrohWebEndpoint, irohRelayProblem, onPublicIrohRelay } from "../platform/irohWeb";

/**
 * How long a chat waits, on average, before listening again after its HyperDHT relay went away. Each app draws its own
 * wait within half of it either side: a relay that restarts closes every app's socket at once, and with one fixed wait
 * they all came back in the same instant, more listens than its one HyperDHT node sends out in time.
 */
const RELAY_RETRY_MS = 30_000;
/**
 * The group frames a blocked contact's chat drops (`setContactBlocked`): its invitation, and its accept of one made
 * before the block, which would let it into the group; and the chain and welcome of its group, which would let me into
 * its own by an invitation I accepted before the block. A group both are in already goes on (its signaling, a leave).
 */
const BLOCKED_GROUP_FRAMES = new Set(["group-invite", "group-accept", "group-chain", "group-welcome"]);
/** What a blocked contact's chat is not sent: my accept of its invitation (pressed, or said again), which asks into its group. */
const BLOCKED_GROUP_SENDS = new Set(["group-accept"]);
/**
 * A chat's relayed HyperDHT listener went with the relay connection (`relayHolds`): for this long the chat keeps first
 * claim on a listener, and another chat does not take the slot it held. A socket closed with no close reaching the relay
 * (a network switch, a NAT that forgot it) leaves the old connection holding the chat's key until the relay's ping drops
 * it, 30 to 60 s (55 s measured), and the relay refuses the key to the new connection meanwhile: chats with free keys
 * took every slot, and the chats used most stayed without a listener until each was used again. The relay's worst ping
 * drop plus a margin.
 */
const RELAY_HOLD_MS = 90_000;
/** How often such a chat tries to listen again within that time, while the relay still refuses its key. */
const RELAY_HOLD_RETRY_MS = 10_000;
/** Native listeners an app may hold per transport (the Desktop's Rust Iroh allows eight, `paired_transport.rs`). */
const NATIVE_SLOTS = 8;
/**
 * Iroh's listeners where it is the browser build (the web app, the extension, the CLI): Rust's eight are not its limit.
 * Each is a WebSocket to its relay and about 0.2 MiB: a phone-sized Chromium page held 128 of them, and the public
 * relays took sixteen started one after another, as the queue here starts them (six of sixteen started at once were
 * refused). 1:1 chats hold eight of them at most, as before: the rest is room for group links. HyperDHT keeps eight
 * there too: a page's listeners share one WebSocket to its relay, which drops a client past sixteen listens (device
 * links listen there as well).
 */
const IROH_WEB_SLOTS = 16;
/**
 * The same where none of its Iroh relays is n0's (a relay of the person's own, or Ghostly's): measured on a lab
 * `iroh-relay` 1.3, a Chromium page (phone-sized too) and the CLI each held 128 with none refused, started one after
 * another or all at once, at about 0.2 MiB and one WebSocket each, and the relay about 30 KiB each. Half of that:
 * Firefox opens 200 WebSockets at most, and a listener dialling a contact on another relay opens one more. 1:1 chats
 * hold half of them at most.
 */
const IROH_WEB_OWN_RELAY_SLOTS = 64;
/** Of a transport's listeners, the ones a group's links never hold: 1:1 chats keep that room. */
const CHAT_NATIVE_SLOTS = 4;
/**
 * What a group's links (edges, entry sessions) may hold of a transport's listeners where one side has no WebRTC (WISP
 * 902 § Transports). It is also the least of the group links' budget of connections on an app with no WebRTC (`peerRoom`).
 */
export const GROUP_NATIVE_SLOTS = NATIVE_SLOTS - CHAT_NATIVE_SLOTS;
/** The same, of Iroh's listeners where it is the browser build. */
export const GROUP_IROH_WEB_SLOTS = IROH_WEB_SLOTS - CHAT_NATIVE_SLOTS;
/** How often a group link that found no free native slot tries again, and the first wait of a listener that failed to start. */
const NATIVE_RETRY_MS = 15_000;
/** The longest a chat or a group link whose native listener failed to start waits before trying again (its wait doubles up to it). */
const NATIVE_FAILED_MAX_MS = 5 * 60_000;
/** "Clear all data": how long taking things back from the network may hold up the clear, in all. */
export const CLEAR_WITHDRAW_MS = 6_000;
/**
 * How soon the chat on screen tries again for a native slot when every one was busy (each dialling, or carrying a
 * session): a dial to a contact that is not there ends within its 20 s timeout, and leaves its slot free until the next.
 */
const ACTIVE_SLOT_RETRY_MS = 3_000;
/**
 * Every native listener taken, each by a chat live over it: the chat in use (on screen, or a text going or coming in
 * it) takes the one of the chat whose session has gone unused longest, once that is this long (no text, receipt,
 * typing, reaction or file; never with a call on). It is also how long a listener taken that way is kept from going
 * straight back: a session that just started has been unused for none of it, and one still dialling is not taken from.
 */
export const NATIVE_HOLD_MS = 2 * 60_000;
/**
 * A chat paired in this run takes a held native listener as a chat in use does, until it has gone live once, for this
 * long after the pairing (`LiveLink.pairedAt`): long enough for its failed-start retries (`retryNative`) to find a chat
 * gone quiet for `NATIVE_HOLD_MS`.
 */
export const PAIRED_TAKES_MS = 10 * 60_000;
/**
 * A 1:1 chat whose contact has not been seen this long (no packet that says it is online, no session, no text either
 * way, not on screen) lets its HyperDHT listener go: hyperdht keeps an announced listener reachable by pinging three DHT
 * nodes every 3 s, about 62 requests a minute, for a contact who is not there to dial it. It listens again as soon as
 * the contact is seen online (its next packet read: half a minute at most at the background pace), a text goes either
 * way, the chat is opened, or the contact's packet cannot be read (the relays out of reach: no read would say it is
 * back); its transport key is kept. A contact gone a little while (an app restarted, a laptop asleep for a few
 * minutes) finds it as before.
 */
export const NATIVE_GONE_MS = 10 * 60_000;
/** How often the chats are looked at for that (`releaseGoneListeners`). */
const NATIVE_GONE_CHECK_MS = 15_000;
/** The transport that lets a gone contact's listener go: the one whose waiting costs the network (`NATIVE_GONE_MS`). */
const GONE_TRANSPORT: NativeTransport = "hyperdht/1";
/**
 * A group not on screen keeps one edge (`groupEdgesByRank`): when its listener has been up this long and the member
 * has not answered (no session, and its packet says it holds no listener here, or it is away), the group keeps the
 * next one instead (WISP 902 § Transports).
 */
export const GROUP_ANCHOR_ANSWER_MS = 20_000;
/** How long an edge passed over that way ranks after the others, before the group tries it again. */
export const GROUP_ANCHOR_PASSED_MS = 5 * 60_000;
/** How often the edges groups keep are looked at for that (`groupAnchorsAnswered`). */
const GROUP_ANCHOR_CHECK_MS = 5_000;
/**
 * How long a chat live when the app last ran may take to be live again before that stretch counts as over
 * (`TransportLog.notBackAfterRestart`): past the contact's liveness bound (three pings missed), the session it held is
 * gone too. Shorter, an app started twice in quick succession would not knock the second time on a contact still
 * holding the session.
 */
export const RESUME_SPENT_MS = LIVENESS_PING_MS * (LIVENESS_MISSED_PINGS + 1);

const DEFAULT_SETTINGS: Settings = {
  online: true,
  nick: "",
  relays: DEFAULT_RELAYS,
  iceServers: [],
  mints: [],
  mintsInitialized: false,
};

/** How many deleted ids a link remembers: enough to outlast what a peer republishes. */
const MAX_DELETED_IDS = 500;
/** A link's `removedRefs` with `ref`, the newest `MAX_DELETED_IDS`. */
const withRemovedRef = (refs: readonly string[] | undefined, ref: string) => [...(refs ?? []).filter(r => r !== ref), ref].slice(-MAX_DELETED_IDS);
/**
 * A 1:1 chat's `deletedIds` with `id`. Full (`MAX_DELETED_IDS`), the oldest of the side that has the most goes (the one
 * just noted's own on a tie), as a group's removed ids by author (`withRemovedId`): my deletions, as many as I make,
 * never push out an id of the contact's, so a copy of theirs that comes again stays deleted, nor theirs one of mine.
 */
const withDeletedId = (ids: readonly string[] | undefined, id: string) => {
  const next = [...(ids ?? []), id];
  if (next.length <= MAX_DELETED_IDS) return next;
  const theirs = (row: string) => row.startsWith("peer_");
  const peer = next.filter(theirs).length;
  const side = peer * 2 === next.length ? theirs(id) : peer * 2 > next.length;
  next.splice(next.findIndex(row => theirs(row) === side), 1);
  return next;
};
/**
 * A card that went on the DHT floor or into a hold goes again live (`restoreCards`) only for the newest this many
 * messages of a chat, sent within this long: an old chat's cards are not worth a burst of edits.
 */
const CARD_RESTORE_MOST = 50;
const CARD_RESTORE_MS = 7 * 24 * 60 * 60_000;
/**
 * A look for those cards reads the chat's whole history, so a chat starts one at a time, at most once this often: a
 * contact that says `edit/1` again and again on a session gets one look now and one more after the gap, whatever the count.
 */
export const CARD_RESTORE_EVERY_MS = 30_000;
/** Maximum unresolved reply quotes (`replyTo` without `messageId`) retained and persisted per chat or group. */
export const UNRESOLVED_QUOTES_MAX = 500;
/** `CARD_RESTORE_EVERY_MS` as the looks read it (tests shorten it). */
export const cardRestoreTiming = { everyMs: CARD_RESTORE_EVERY_MS };
/**
 * A round trip that moved is shown at once, and written to disk by itself (relaxed, no disk sync of its own) at most
 * this often: a 15 s sample on an internet path moves by 10 ms most of the time. A power cut loses at most this much
 * of the round trip's drift, never a row; any other change to the story writes the latest round trip with it.
 */
const RTT_SAVE_MS = 5 * 60_000;
/** A reaction said on the live session and not confirmed is said again after this long. */
const REACTION_RESEND_MS = 30_000;
/** An edit the DHT packet cannot carry, in a chat that goes live (`editMessage`): kept, it waits for the live session. */
const DHT_EDIT_WAITS = "Too long for the DHT packet as an edit: it goes when you are live.";
/** A text within 256 bytes the DHT packet cannot carry, in a chat that goes live (`sendChatText`): it waits for the live session. */
const DHT_TEXT_WAITS = "Too long for the DHT packet: it is sent when you are live.";
/** How long a deleted chat's session stays up once the ends of its moving files are said, so they get there (as a yield's goodbye). */
const FILES_END_MS = 300;
/** A link event that only asks something and acts on nothing: a deleted chat's link may still ask it (`whileChat`). */
const ASKS_ONLY: ReadonlySet<string> = new Set(["onFileRoom"]);

/**
 * A chat's link events, acted on only while `current` says the link is still the chat's. A deleted chat's link stays
 * up a moment to say the ends of its files (`removeLink`): what it hears meanwhile (a text, a reaction, a pin, a
 * payment, a call signal) is not taken. Each handler the chat has stays there, so the link offers what it offered.
 */
function whileChat(events: GhostLinkEvents, current: () => boolean): GhostLinkEvents {
  return Object.fromEntries(Object.entries(events).map(([name, handler]) => [name,
    typeof handler !== "function" || ASKS_ONLY.has(name) ? handler
      : (...args: unknown[]) => current() ? (handler as (...args: unknown[]) => unknown)(...args) : undefined])) as GhostLinkEvents;
}
/** A chat's reactions shown on the chat list before the one shown now, kept to show again when that one is taken back. */
const REACTION_NOTES_KEPT = 8;
/**
 * The newest facts the pages heard of (`feedback`), kept so the same one is not heard twice: past this many the oldest
 * goes, or a contact's reactions (each one a new fact) would grow it for as long as the engine runs.
 */
export const FEEDBACK_KEPT = 4096;
/** A second press of one message's buttons waits this long (WISP 406 · Message Buttons). */
export const BUTTON_PRESS_MS = 1_000;

interface LiveLink {
  /** The chat's layer-0 capability record exchange (WISP 03); paired chats only. */
  caps?: CapsExchange;
  transportErrors?: Partial<Record<PairedTransport, string>>;
  discoveryError?: string;
  proofs?: PeerProofs;
  proofError?: string;
  pairing?: PairingState;
  pairingProgress?: PairingProgress;
  stored: StoredLink;
  myPubKeyZ32: string;
  link: GhostLink | null;
  status: LinkStatus;
  dataLink: DataLinkState;
  presence: PeerPresence;
  lastMessageAt: number;
  peerAck: number;
  lastSyncAt: number;
  poll: LinkView["poll"];
  /** Its first read ended, whatever it found: a read after it is no first sync under way. */
  firstReadDone?: boolean;
  files: LinkFiles;
  /** The files of mine said on the DHT floor and not seen there yet, by floor id; read once in a run (`floorFilesOf`). */
  floorFiles?: Promise<Map<string, string>>;
  /**
   * Something of mine left the DHT floor while no link ran (`withdrawFromFloor`), and its envelope may still be on the
   * relays: the chat's next link puts its first envelope out at once, not after the start's quiet (`STARTUP_QUIET_MS`).
   */
  floorReplace?: boolean;
  /** The chat's connection story (paired chats), made from `stored.transportLog` on first use. */
  transportLog?: TransportLog;
  /** When a round trip alone last wrote the story to disk (`noteRtt`), and whether one shown since is not on disk yet. */
  rttSavedAt?: number;
  rttUnsaved?: boolean;
  /** The round trip the last state carried (`viewOf`): one within `RTT_STEP_MS` of it posts no state (`noteRtt`). */
  rttPosted?: number;
  /** A group's entry session whose admission is done: it closes once its data link does (`GroupsHost.entryDone`). */
  entryDone?: boolean;
  /** A group's edge whose session in this run is kept as its `edgeLiveSince` (`noteEdgeLive`). */
  edgeSessionNoted?: boolean;
  /** A group's edge: when its link started in this run (`startEdge`), which a resume's "Reconnecting…" is bounded by (`edgeView`). */
  edgeStartedAt?: number;
  /** A private group's edge: its Pkarr transport, which members carry packets for (WISP 902 § Signaling through members). */
  carried?: CarriedTransport;
  /**
   * A chat paired in this run (`pinPeer`) that has not gone live since: when it was paired. It takes a held native
   * listener as a chat in use does (`ensureNativeEndpoints`), for `PAIRED_TAKES_MS`: it was in use only while its
   * invite was on screen, and a CLI daemon's chat stopped being on screen once paired, so it never took one as the
   * chats holding them went quiet.
   */
  pairedAt?: number;
  /** When this chat last took a native listener from an idle live session (`ensureNativeEndpoints`), by transport. */
  nativeTakenAt?: Partial<Record<NativeTransport, number>>;
  /** A group's edge: when its native listener last came up, by transport (`groupAnchorsAnswered`). */
  nativeUpAt?: Partial<Record<NativeTransport, number>>;
  /**
   * A 1:1 chat: when its contact was last seen online in this run (a packet that said so, read here), or when the chat
   * started in this run before that (`contactGone`).
   */
  onlineSeenAt?: number;
  /**
   * A 1:1 chat whose HyperDHT listener was let go (or not started) because its contact is gone (`releaseGoneListeners`),
   * until it listens again.
   */
  goneListener?: boolean;
  /** A group's edge: when the member's packet last said, in this run, which transports its app runs here (`_tr`). */
  peerSaidAt?: number;
  /** The mini-apps this side has open in this chat (chat app id to version), for this run (`apps/1`, WISP 1200). */
  appsOpen?: Map<string, string>;
  /** The public key of `stored.participationSeed`, derived once for that seed (`participationKeyOf`). */
  participationKey?: { seed: string; key: string };
  /**
   * The chat's ratchet (WISP 4xx): one per chat for as long as the engine runs, shared by the DHT floor and held items,
   * so its one lock covers both, a link started again included.
   */
  ratchet?: RatchetBox;
  /**
   * The messages of mine that wait for the live link and go from `sendWaiting` (`waitsForLive`), by their id. Read from
   * the chat's history once in a run (with the chat, at the start), then kept as they are stored (`storeNewMessage`).
   */
  waitingSends?: Promise<Set<string>>;
  /**
   * The messages of mine whose card is due to go again live (`cardDue`, `restoreCards`), by their id. Read from the
   * chat's history once in a run (with the chat, at the start), then kept as rows come due and go.
   */
  cardsDue?: Promise<Set<string>>;
  /**
   * When the contact's newest message over the DHT was sent (`GhostLinkOptions.lastSeenTimestamp`): from the chat's
   * history read at the start, then kept as they are stored (`storeNewMessage`). A link started again needs no history.
   */
  pkarrSeenAt?: number;
}

/** When the contact's newest message over the DHT in these was sent (`LiveLink.pkarrSeenAt`). */
const pkarrSeenAt = (messages: readonly StoredMessage[]): number =>
  messages.reduce((max, m) => (m.sender === "peer" && m.via === "pkarr" ? Math.max(max, m.sentAt ?? m.timestamp) : max), 0);

/** A file or a payment request of mine that waits for the chat to be live (a text that waits is its outbox's). */
const waitsForLive = (m: StoredMessage) => m.sender === "me" && m.delivery === "waiting" && (!!m.file || !!m.paymentId);

/** A message of mine whose card went as its text alone and is due to go again live (`restoreCards`). */
const cardDue = (m: StoredMessage) => m.sender === "me" && (m.cardRestore ?? m.buttonsRestore) === "due";

/** A message of mine not yet terminal in the outbox (`Outbox.recover`). */
const isOutboxPending = (m: StoredMessage): boolean =>
  m.sender === "me" && m.via !== "hold" && (m.delivery === "sending" || m.delivery === "sent" || m.delivery === "queued" || m.delivery === "waiting");

const byMessageTimeAndId = (a: StoredMessage, b: StoredMessage): number =>
  a.timestamp - b.timestamp || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);

/**
 * A row id of the contact's own in a 1:1 chat: not the note a contact request carried (the chat's first row on the side
 * that accepted it, before the contact's joined line), nor a line of this app's about their payment (`shared/refusals.ts`).
 */
const contactRowId = (id: string) => id.startsWith("peer_") && !id.startsWith("peer_contact_") && !isRefusalId(id);

/** A row of the contact's own (`contactRowId`) in the words of the chat's joined line. */
const contactJoinRow = (m: StoredMessage) => m.sender === "peer" && contactRowId(m.id) && isJoinNotice(m.text);

/** Bounded recent-message window read per 1:1 chat at start (`restoreChat`), and cap when extending across the resend window. */
const CHAT_BOOT_WINDOW = 256;
const CHAT_BOOT_MAX_ROWS = 1024;

/**
 * Whether a 1:1 chat holds a row of the contact's in the joined line's words (`contactJoinRow`) other than `except`:
 * oldest first, a page at a time.
 */
async function contactJoinRowStored(storage: StoragePort, linkId: string, except: string): Promise<boolean> {
  for (let after: { timestamp: number; id?: string } = { timestamp: -Infinity }; ;) {
    const page = await storage.getMessagePageAfter(linkId, { limit: 64, after });
    if (page.messages.some((m) => m.id !== except && contactJoinRow(m))) return true;
    const last = page.messages[page.messages.length - 1];
    if (!page.more || !last) return false;
    after = { timestamp: last.timestamp, id: last.id };
  }
}

/** This side's participation key in a chat: derived from its seed once, not at every state built. */
/** A read of the contact's packet that found it as the last one did: online the same, the same packet, name and services. */
const samePresence = (a: PeerPresence, b: PeerPresence): boolean => a.online === b.online && a.lastPacketAt === b.lastPacketAt
  && a.seenAt === b.seenAt && a.nick === b.nick && JSON.stringify(a.services) === JSON.stringify(b.services);

function participationKeyOf(live: LiveLink): string | undefined {
  const seed = live.stored.participationSeed;
  if (!seed) return undefined;
  if (live.participationKey?.seed !== seed) live.participationKey = { seed, key: identityFromSeedB64(seed).pubKeyZ32 };
  return live.participationKey.key;
}

/** What one peer has sent us, so it can neither fill the disk nor reuse an id. */
interface LinkFiles {
  /** Received bytes stored, plus those announced by transfers still in flight. */
  receivedBytes: number;
  /** Wire ids already used on this link, in either direction. */
  wireIds: Set<string>;
  /** Transfers in flight from the peer, by wire id. */
  incoming: Map<string, { localId: string; size: number }>;
  /** files/2 message ids taken since the app started, by the wire id of the file whose message it is. */
  messageIds?: Map<string, string>;
}

function emptyLinkFiles(): LinkFiles {
  return { receivedBytes: 0, wireIds: new Set(), incoming: new Map() };
}

/** Rebuilds the per-link file bookkeeping from what is stored. */
function linkFilesFrom(linkId: string, files: StoredFile[], messages: StoredMessage[]): LinkFiles {
  const result = emptyLinkFiles();
  // Files stored before ids had a direction: the chat message says who sent them.
  const fromPeer = new Set(messages.flatMap((m) => (m.sender === "peer" && m.file ? [m.file.id] : [])));
  for (const file of files) {
    // Said on the DHT floor, its offer not come yet (WISP 403 § Files): the offer must still find its id free.
    if (file.announced && !file.wire3) continue;
    const legacy = !file.direction;
    result.wireIds.add(file.wireId ?? file.id.slice(linkId.length + 1));
    // files/3 transfers count in the file desk, which knows which were taken without asking.
    if (file.wire3) continue;
    if (file.direction === "in" || (legacy && fromPeer.has(file.id))) result.receivedBytes += storedSize(file);
  }
  return result;
}

interface SpareInvite { mine: LinkParams; inviteKey: ReturnType<typeof identityFromSeedB64>; inviteCode: string; madeAt: number; warmedAt?: number }
/** A spare invite is warmed again this often while it waits, and handed out only between these ages. */
const SPARE_INVITE_WARM_EVERY_MS = 4 * 60_000;
/**
 * The spare that replaces one handed out is warmed this long after, not in the second the new chat is made: its two
 * packets spent a pairing's requests while it signals, and in a burst of invites the next chat came too soon to take
 * it anyway. Three pairings in a minute are the whole of a page's relay budget (2026-09-27).
 */
export const SPARE_INVITE_WARM_AFTER_TAKE_MS = 30_000;
export const SPARE_INVITE_MIN_AGE_MS = 6_000;
/**
 * At start (and back online), writes that can wait go this long after the chats' and groups' first packets: the spare
 * invite's warm-up, a chat's first control envelope, its capability record (once the chat's native endpoints are up).
 * A daemon back with two chats and two groups spent 25 of pkarr.pubky.org's 30 requests a minute on writes in its
 * first 11 s, and read nothing more for the rest of the minute, the others' answers included (bug hunt r7a, 2026-09-29).
 */
export const STARTUP_QUIET_MS = 15_000;
/** At start, how long links start in one task before the page gets the thread back (`startNow`). */
const START_SLICE_MS = 10;
/**
 * How many chats live when this app last ran resume at once (`ResumeTurns`): the relays' per-minute budget
 * (`REQUESTS_PER_MINUTE`) over the requests an offer/answer round costs a chat (a read, an offer or answer, a read for
 * the answer: 3). All 50 of a daemon's chats at once, none got through a round in the first minute; 10 at a time get
 * through it in seconds, and the line moves on. More at once can spend the minute again: 12 at a time had 7 of 50
 * back after 5 min in one run of two, against 40 at 10 (engine test, one relay).
 */
export const RESUMES_AT_ONCE = Math.floor(REQUESTS_PER_MINUTE / 3);
/** How long the wallets' changes gather into one view of them (`walletChanged`). */
const WALLET_CHANGE_MS = 50;
/** How often the shared services' request counts may send a state while contacts use them (`hostedService`). */
const REQUEST_COUNTS_MS = 1_000;
const SPARE_INVITE_MAX_AGE_MS = 15 * 60_000;
/** How far before this clock a warm packet is dated (`warmKey`): further than a contact's clock is ever behind. */
export const WARM_DATED_BACK_MS = 24 * 60 * 60_000;

/** How long a removal waits for a wallet's rail to claim what was already paid to it (tests shorten it). */
export const removalTiming = { claimMs: 30_000 };

/** Why a removal needs the person's confirmation: what it holds, what it still waits for, and what confirming means. */
/** `label`: what goes, as a noun ("Testnet Cashu wallet", "Testnet Lightning card “Home”"). */
function lossRefusal(label: string, removal: WalletRemoval): string {
  const { held, awaiting } = removal;
  const holds = held === "unknown" ? `Ghostly could not read what the ${label} holds.` : held.empty ? "" : `The ${label} holds ${held.text}.`;
  const listed = awaiting.slice(0, 3).map((i) => i.text.charAt(0).toLowerCase() + i.text.slice(1)).join("; ") + (awaiting.length > 3 ? `; and ${awaiting.length - 3} more` : "");
  const waits = awaiting.length ? `${holds ? " It" : `The ${label}`} still waits for money: ${listed}.` : "";
  const lost = holds && awaiting.length
    ? `${held === "unknown" ? "anything in it becomes" : "they become"} unreachable without its backup, and that what is paid to it afterwards is lost,`
    : holds ? `${held === "unknown" ? "anything in it becomes" : "they become"} unreachable without its backup`
    : "what is paid to it after it is removed is lost";
  return `${holds}${waits} Confirm that ${lost} to remove it.`;
}

function newLiveLink(stored: StoredLink, lastMessageAt: number, files = emptyLinkFiles()): LiveLink {
  return {
    stored,
    myPubKeyZ32: identityFromSeedB64(stored.seedB64).pubKeyZ32,
    link: null,
    status: "offline",
    dataLink: "idle",
    presence: { online: false, lastPacketAt: 0, services: null },
    onlineSeenAt: Date.now(),
    lastMessageAt,
    peerAck: 0,
    lastSyncAt: 0,
    poll: { polling: false, nextAt: 0, interval: 0 },
    files,
  };
}

/** What a host may replace. The defaults are what a browser can do on its own. */
const PAYMENT_METHODS: PaymentMethodName[] = ["cashu", "lightning", "arkade", "usdt", "bark", "bitcoin", "fedimint", "spark"];

/** How a host makes a native endpoint for a transport: from a seed, and for Iroh the relays the person chose, if any. */
export type NativeFactory = (seedB64: string, options?: { relays?: string[] }) => Promise<NativeEndpoint>;

export interface NodeOptions {
  /**
   * The native transports this app runs itself (the Desktop: Iroh and HyperDHT over its sidecars). Default: a
   * browser's, which is HyperDHT through the relay in `Settings.hyperdhtRelay`, when one is set.
   */
  nativeTransports?: Partial<Record<NativeTransport, NativeFactory>>;
  /**
   * The host's own Iroh (`nativeTransports["iroh/1"]`, the Desktop's) homes on the Iroh relays it is given: the
   * person's from Settings, Network, which then shows them here as in a browser. Absent: it homes on its own defaults.
   */
  nativeIrohRelays?: boolean;
  /**
   * Run Iroh in the page (web app, extension): the wasm build, relay only, on the relays in the settings
   * (WISP 102). It loads when a chat first starts an endpoint, not with the app.
   */
  irohWeb?: boolean;
  /**
   * The only Iroh relays the in-page Iroh homes on, whatever the settings say: a private network or a test (the CLI's
   * `GHOSTLY_IROH_RELAYS`). Absent: the settings' relays, else the public defaults.
   */
  irohRelays?: readonly string[];
  /**
   * Whether the in-page Iroh may dial a contact through the relay it names, by where that relay's name resolves now
   * (irohWeb.ts `publicRelay`). The CLI passes one that takes public addresses only; a page has no resolver.
   */
  irohPublicRelay?: (relay: string) => Promise<boolean>;
  /** Reactions on 1:1 chats (`react/1`, WISP 401 § Reactions). Default on; off only stands in for an older app in tests. */
  reactions?: boolean;
  /**
   * Mini-apps in 1:1 chats (`apps/1`, WISP 1200 § In a chat): offered on paired sessions, and the `app*` calls. Default:
   * `APPS_ENABLED` (on from release 1.2). A host that runs no mini-app (the CLI, the extension, the Android app) pins it to false
   * whatever the flag says, and its app calls are refused as "not on this client"; tests turn it on. `"wire"` is a host
   * that runs no mini-app and speaks an app's messages itself (a bot, WISP 1200 § A bot on the other side): `apps/1` is
   * offered and the chat calls (`appId`, `appOpen`, `appClose`, `appSend`) answer, whatever the flag says, with no store:
   * no installed app, no store read, no update check and no app storage, and those calls are refused as with false.
   */
  apps?: boolean | "wire";
  /**
   * Held items (WISP 404) are also read from plain HTTP on this machine: the e2e suite's local S3 server. Default off,
   * and off in every shipped app: a contact names those addresses.
   */
  holdLoopback?: boolean;
  /**
   * How a held item or manifest is read from the address the contact chose. Default: `fetch`. The CLI and Desktop pass
   * one that connects only to public addresses, which a page cannot check (it has no resolver).
   */
  holdFetch?: typeof fetch;
  /**
   * How an identity's proof and public data are read (WISP 300, PUBLIC-PROFILES.md) at the addresses a contact's proof
   * names. Default: `fetch`. The CLI and Desktop pass one that connects only to public addresses, which a page cannot check.
   */
  identityFetch?: typeof fetch;
  /**
   * How a group's call node is asked (WISP 602) at the origin the group's admin named. Default: `fetch`. The CLI
   * passes one that connects only to public addresses, which a page cannot check.
   */
  groupCallFetch?: typeof fetch;
  /**
   * A group call's pass may send its LiveKit client to `ws://` on this machine: the e2e suite's LiveKit. Default off,
   * and off in every shipped app: the group's node names that address.
   */
  groupCallLoopback?: boolean;
  /** How to reach Pkarr. Default: HTTP relays, the only way out of a browser. */
  transport?: PkarrTransport;
  pollIntervals?: PollIntervals;
  /** How to reach a shared local web app. Default: `fetch`, which needs the app's or the browser's consent. */
  localFetch?: LocalFetch;
  /**
   * How mini-apps and their stores are read (WISP 1200 § Stores), under the hosts and caps of `appFetch.ts`, which hold
   * whatever is passed here. Default: `fetch`. Tests pass their own.
   */
  appFetch?: typeof fetch;
  /**
   * The bundle this build carries for a built-in mini-app (WISP 1200 § Built-in apps): a file of the client itself.
   * Without it no built-in app is offered. The engine checks what it returns against the digest its list pins.
   */
  builtInApp?: (app: { publisher: string; name: string; digest: string }) => Promise<Uint8Array>;
  /** Create and connect the Ark, Bark, Spark and USDT wallets at start. Default: on; tests without a network turn it off. */
  automaticWallets?: boolean;
  /**
   * A new profile gets its default Mainnet wallets by itself (Cashu, USDT, and Bitcoin on-chain where it runs on
   * Mainnet), in the background, once (see `WalletSetup`). Default: off. The apps turn it on, except under test (the
   * host decides, before the peer starts); the CLI and the unit tests never do.
   */
  defaultWallets?: boolean | (() => boolean | Promise<boolean>);
  /** Where this engine runs, for the wallet providers that only work on some platforms. Default: web. */
  platform?: ProviderPlatform;
  /**
   * The profiles of this storage are never on several devices (WISP 06 § Goals and non-goals): the CLI, whose profiles
   * are always `single`. No device state database is made or read for them. Default: off.
   */
  singleDevice?: boolean;
  /**
   * Start in limited mode (WISP 06 § When a device checks): the device could not read which device is active, and the
   * person chose "Start anyway". It is the profile offline: history can be read and messages written, which wait.
   * Nothing is published, nothing is dialled, nothing is settled in hold storage, no wallet is opened and no admin
   * work is done, until `leaveLimited()` is called after the first good read. Default: off.
   */
  limited?: boolean;
  /**
   * When the read the active device made as a condition of starting said it is the active one (ms): a single-writer
   * wallet opens without another read while it is under 60 seconds old (WISP 06 § When a device checks).
   */
  turnReadAt?: number;
  /**
   * The read the active device of a device set makes as a condition of starting (WISP 06 § When a device checks), still
   * out: the engine starts with it in limited mode (`limited`), so the profile is read and shown at once, and its answer
   * starts the engine properly, keeps it limited, or stops it. Made by `devices/peer.ts`.
   */
  startCheck?: Promise<StartCheck>;
  /**
   * This app stays online, so it offers to be a hub of the private groups past 16 members it is in (WISP 902 · Group
   * Mesh § Hubs). Default: the Desktop app; the CLI says so itself; a browser tab only when the admin pins it.
   */
  staysOnline?: boolean;
  /**
   * Whether this app accepts the group invitations that come over this contact chat by itself (the CLI's `group auto on
   * --from`, `GroupsHost.autoJoins`): one that comes while 32 wait takes the place of another chat's. Default: none.
   */
  autoJoins?: (linkId: string) => boolean;
  /**
   * Whether this run tells its contacts by push that it came online (WISP 401 § Online notices), asked each time it
   * would. Default: yes, as an app does. The CLI says yes only in a daemon that says presence (`daemonPresence`): a
   * headless profile shows no dot, and a notice would tell more than the dot it hides.
   */
  onlineNotices?: () => boolean;
  /** How long a chat reads a contact that left a live session no slower than the idle pace (GhostLink `watchPeerIdleMs`): the CLI's daemon, `DAEMON_WATCH_PEER_IDLE_MS`. */
  watchPeerIdleMs?: number;
  /** How many chats live when this app last ran resume at once after a start (`RESUMES_AT_ONCE`); `Infinity`: all of them. */
  resumesAtOnce?: number;
  /**
   * How often a chat reads a contact that chose DHT only, on screen or not (GhostLink `dht.peerDhtPollMs`): the CLI's
   * daemon, where every chat is open, `ACTIVE_DHT_POLL_MS`. Absent: at the background pace off screen.
   */
  peerDhtPollMs?: number;
  /**
   * Tests only: group links behave as before they could go native (WISP 902 § Transports): WebRTC alone, no `_tr` read
   * or published, no native endpoint. A compatibility test runs this app as one from before against a current one.
   */
  webrtcGroupLinks?: boolean;
  /**
   * This app's WebRTC does not keep to the relay (the CLI's libdatachannel: with `iceTransportPolicy: "relay"` it still
   * checks from this machine's own sockets, and the contact sees its address). While Hide my IP from contacts is on, its
   * chats and group edges run no WebRTC, as an app with none: they go over the relayed transports (`contactRtc`).
   */
  webrtcIgnoresRelayOnly?: boolean;
  /**
   * The most WebRTC connections this app's groups and 1:1 chats hold at once (WISP 902 · Group Mesh § Hubs, Budget):
   * within it, the app is a hub of a private group only while that fits, and a group opens only the edges that fit.
   * Default: none. The Desktop app on a Mac says 40: WKWebView opens about 46 in one page, and the rest stay for calls.
   */
  peerBudget?: number;
  /** The Lightning and on-chain providers on offer. Default: the registry (tests pass their own). */
  providers?: ProviderRegistry;
  /** Desktop: the Tauri commands the providers that need them call (see `ProviderHost.invoke`). */
  invoke?: ProviderHost["invoke"];
  /** The Fedimint client. Default: the browser's (a module worker, the origin-private file system); the CLI passes its Node one, tests a fake. */
  fedimintSdk?: () => Promise<FedimintSdk>;
  /**
   * Whether paired chats offer `services/1`: this app serves granted local web apps and opens a contact's.
   * Default: everywhere but the web app, which can do neither (a tab has no way to reach localhost).
   */
  servicesSupport?: boolean;
  /**
   * Whether paired chats offer `calls/1`. Default: where the page has WebRTC. Ghostly Desktop on Linux says
   * itself: its calls run in GStreamer, and when that is missing, `callsUnavailable` says what to install.
   */
  callsSupport?: boolean;
  callsUnavailable?: string;
  /**
   * Leave the groups' sessions (edges, entry sessions, the admission and community timers) unstarted: a headless
   * one-shot that only talks to one chat, whose relay budget they would spend in seconds. What is stored stays as it is.
   */
  deferGroups?: boolean;
  /**
   * Leave the chats this run finds saved unstarted, and the edges of its groups; a chat made or joined in the run starts
   * as usual, a saved one once the command names it (`startDeferredChat`), a group's edges once the command names that
   * group (`startDeferredGroup`): a headless one-shot about one chat or one group, or that makes or joins a chat, whose
   * records the others' publishes would hold back for the relays' next minute.
   */
  deferChats?: boolean;
  /**
   * This run stays off the network whatever the `online` setting says: no chat or group starts, nothing is published
   * or read. A headless one-shot that only reads the store (`ghostly status`, `chat list`). Default: off.
   */
  offline?: boolean;
  /**
   * Posts a wake-up to a contact's push service (WISP 401 § Wake-up push) and answers its HTTP status. Default:
   * `fetch` from here, and when that is refused (a browser page: push services answer without CORS) the push
   * relay in the settings. Ghostly Desktop posts from Rust; the CLI's `fetch` has no CORS to refuse it.
   */
  pushSend?: (request: PushRequest) => Promise<number>;
  /**
   * How a Lightning address or LNURL service is asked (WISP 205 § Transport). Default: `fetch`, which in a page cannot
   * read where a redirect leads, so a service that redirects is refused there. Ghostly Desktop passes one that asks
   * from Rust when the service redirects, where every hop is checked before it is followed. The CLI passes one that
   * connects only to public addresses.
   */
  lnurlFetch?: typeof fetch;
  /**
   * Persistence backend for links, messages, indexed message queries, groups, services, and settings.
   * Defaults to `idbStoragePort` (IndexedDB); CLI and Desktop runtimes may inject a native SQLite + FTS5 port.
   */
  storage?: StoragePort;
}

export interface NodeEvents {
  onAttention?(event: AttentionEvent): void;
  onState(state: EngineState): void;
  onMessages(linkId: string, messages: StoredMessage[]): void;
  /** Only what changed in a chat's or group's history; without it, `onMessages` gets the whole history on each change. */
  onMessageChanges?(linkId: string, changes: MessageChanges): void;
  onCallSignal(linkId: string, signal: string): void;
  /** A contact's mini-app frame in a 1:1 chat, already checked (`apps/1`, WISP 1200 § In a chat); never stored. */
  onAppFrame?(linkId: string, event: AppFrameEvent): void;
  /** The contact's app asks for a range of a file this side's app serves (`app-ranges/1`): a page answers with `appRangeAnswer`. */
  onAppRange?(linkId: string, range: AppRangeAsk): void;
  /** An update check of the installed mini-apps ran (WISP 1200 § Updates): the pages read them again, and stop those it stopped. */
  onAppsChecked?(): void;
  /**
   * The device state changed so that this engine may no longer run (WISP 06): another device took the turn. The state
   * is written; the pages show the standby screen and start again into the gate.
   */
  onDeviceGate?(gate: DeviceGateView): void;
}

/**
 * The Ghostly peer running in this browser: every link, the services it
 * shares, and the glue to IndexedDB. It owns nothing durable on the network;
 * when it stops, the peer is gone.
 */
/** A waiting file or request that went out: it shows like any other from now on (a file by its transfer). */
/** The contact's typing as the chat shows it: plain typing needs only `peerTyping`. */
/**
 * A 1:1 chat's pin as it is shown: one naming a message deleted for everyone (`removed`, or kept before it was marked,
 * by `removedRefs`) is unpinned (no `id`), its number kept. What an unpin goes by, so a pin shown gone is not removed
 * again.
 */
function linkPinShown(stored: StoredLink): StoredPin | undefined {
  const pin = stored.pin;
  return pin?.id && (pin.removed || stored.removedRefs?.includes(pin.id)) ? { ...pin, id: "", messageId: undefined } : pin;
}

function typingView(activity: TypingActivity | null): Pick<LinkView, "peerTyping" | "peerTypingKind" | "peerTypingStatus"> {
  return {
    peerTyping: true,
    ...(activity && activity.kind !== "typing" ? { peerTypingKind: activity.kind } : {}),
    ...(activity?.status ? { peerTypingStatus: activity.status } : {}),
  };
}

function sentNow(message: StoredMessage): StoredMessage {
  const { delivery: _delivery, deliveryError: _error, resendUntil: _until, ...sent } = message;
  return sent;
}

/** How the active device starts, after its read at start: the whole engine, limited mode, or not at all (`gated`). */
export interface StartCheck { gated?: DeviceGateView; limited?: true; /** When the read that said this device is the active one was made. */ readAt?: number }

/** What a call refused in limited mode is answered with. */
export const LIMITED_MODE_ERROR = "Ghostly could not check which device is active yet. This works once it can.";

/**
 * What the pages may call in limited mode (WISP 06 § When a device checks): reading history, writing messages (they
 * wait), and the settings. Everything else is refused, whatever it would do: every wallet and payment call (no
 * wallet is opened), every group change (no admin work), every new chat, join, call and identity change (nothing is
 * dialled or published). A list of what is allowed, so a method added later is refused until someone decides.
 *
 * Deleting a message and sending one again are not on it: a delete withdraws the message's held item from hold
 * storage and its pending payment request from the payment desk, and limited mode has neither (no storage, no
 * wallet started). Done half, the item would still reach the contact. They work again once limited mode is left.
 */
export const LIMITED_MODE_METHODS: ReadonlySet<string> = new Set<keyof EngineApi>([
  "setActiveLink", "renameLink", "updateSettings", "disconnect",
  "sendMessage", "editMessage", "react", "pinMessage", "forwardMessages", "messageDetails", "messagePage", "chatsFound",
  "sendGroupMessage", "groupMessages", "statusCardIndex", "setTyping", "setGroupTyping", "setFastPoll", "exportLinks", "noteChats", "walletBackupReminder",
  // Presence and a set status: a settings write and a word on live sessions (none in limited mode), as typing.
  "setPresence", "setOwnStatus", "clearOwnStatus", "getOwnStatus",
  // Saved messages are marks on this device only, a settings record (`engine/saved.ts`): nothing is sent. Refused,
  // the Saved page stayed blank with no word and Save did nothing.
  "savedMessages", "saveMessage",
  // A restored copy whose read found a tombstone: only the person can start it as a profile of its own.
  "deviceRestoreStartOwn",
]);

/** Thrown by the transport when something tries to publish in limited mode: a bug in a switch point, never a wait. */
export class LimitedModeError extends Error {
  constructor() {
    super("Nothing is published before the turn was read (limited mode)");
    this.name = "LimitedModeError";
  }
}

/**
 * A transport over `transport` with every publish refused while `limited()` says so. The engine's own switches keep
 * it from trying; this is the one place that cannot be forgotten, since every Pkarr record of a profile goes through
 * it. A transport of its own: the one given is shared by every engine of the app (a profile switch makes a new one
 * on the same transport), and must not keep this engine's refusal.
 */
function refusingWhileLimited(transport: PkarrTransport, limited: () => boolean): PkarrTransport {
  const guarded = withRequestOptions(transport, {});
  guarded.publish = (identity, records, options) => (limited() ? Promise.reject(new LimitedModeError()) : transport.publish(identity, records, options));
  if (transport.publishPayload) guarded.publishPayload = (pubKeyZ32, payload, options) => (limited() ? Promise.reject(new LimitedModeError()) : transport.publishPayload!(pubKeyZ32, payload, options));
  return guarded;
}


/**
 * My key in an active group, and who is in it, from its one view. A received reaction, edit or pin reads it per frame:
 * built from every group's sorted views, a 256-frame catch-up in 10 communities of 256 took 11 s, not 1.1 s.
 */
function membershipOf(group: GroupView | undefined): { me: string; members: ReadonlySet<string> } | undefined {
  return group?.status === "active" && group.myKey ? { me: group.myKey, members: new Set(group.members.map(m => m.key)) } : undefined;
}

/** The wire part of the ids the payment desk gives a contact's payment, request or refusal line (`peer_<this>`). */
const PAYMENT_LINE_ID = /^(?:\d+(?:_refused)?|spent_[0-9a-f]{32})$/;

/**
 * `Settings.blockedContacts` as the engine keeps it: keys in their one spelling, each once. A list stored before
 * `setContactBlocked` checked its input may hold a key twice or words that are no key, which no Unblock could remove.
 */
function blockedKeys(stored: unknown): string[] {
  return [...new Set((Array.isArray(stored) ? stored : []).filter(isZ32Key))];
}

export class GhostlyNode implements EngineImplementation {
  private readonly storage: StoragePort;
  private settings: Settings = DEFAULT_SETTINGS;
  /** Limited mode (`NodeOptions.limited`): on from the start until `leaveLimited()`. */
  private limitedMode = false;
  /** The read at start (`NodeOptions.startCheck`) is still out: limited mode until it answers, and the pages ask nothing. */
  private startChecking = false;
  /** Whether this engine is in limited mode (WISP 06 § When a device checks). */
  get limited(): boolean { return this.limitedMode; }
  /**
   * Whether this engine may use the network for the profile: the person's own switch, and never in limited mode.
   * Everything that publishes, dials, polls or settles asks this, not the stored setting.
   */
  private get networkOn(): boolean { return !!this.settings.online && !this.limitedMode && !this.options.offline; }
  /** The chats found saved at start that this run leaves unstarted (`NodeOptions.deferChats`). */
  private readonly deferredChats = new Set<string>();
  /** The groups whose edges this run leaves unstarted (`NodeOptions.deferChats`): every saved one, until a command names it. */
  private readonly deferredGroups = new Set<string>();
  private readonly transport: PkarrTransport;
  /** The same, for groups' requests: a relay budget keeps a chat's share from them (`CHAT_RESERVE`). */
  private readonly groupTransport: PkarrTransport;
  private readonly relays: RelayTransport | null;
  /** Other profiles of this device, looked at for new messages (WISP 04 § Checking other profiles). */
  private readonly profilePeek: ProfilePeek;
  /** Whether this device's WebRTC attempts say direct connections are blocked on its network (`directPath.ts`). */
  private readonly directPath = new DirectPathWatch(blocked => {
    if (this.shuttingDown) return;
    this.metaChanged();
    // Every group link still on WebRTC goes native: the ones this side answers on fail with no evidence of their own.
    if (blocked) for (const [linkId, live] of this.links) if (live.stored.group && !live.link?.isDataLinkOpen) void this.edgeWithoutRtc(linkId);
  });
  /** Whether this device's clock seems to be off, from what the relays' answers and several contacts' packets say (`clockWatch.ts`). */
  private readonly clock = new ClockWatch(() => { if (!this.shuttingDown) this.metaChanged(); });
  private clockOff: (() => void) | undefined;
  /**
   * Edges of groups whose WebRTC did not connect (`edgeWithoutRtc`): they go on as an app with no WebRTC does, over a
   * native transport, until the member is seen online again after a packet said it was gone (`away`, `edgeRtcPresence`).
   * Not kept: the next start tries WebRTC first again. `held`: it stays native on a return too, until the network changes.
   */
  private readonly edgeRtcOff = new Map<string, { away: boolean; held: boolean }>();
  /** Edges put back on WebRTC by a return (`edgeRtcPresence`) since the network last changed: failing again holds them native. */
  private readonly edgeRtcRetried = new Set<string>();
  /** The pace the app gave (`NodeOptions.pollIntervals`): the Desktop's is the DHT's. */
  private readonly ownPollIntervals: PollIntervals;
  private readonly localFetch: LocalFetch;
  private readonly links = new Map<string, LiveLink>();
  private services: StoredService[] = [];
  /**
   * The chats (link ids) and groups (`group:<id>`) on screen: one per page that shows one (`setOnScreen`), so two tabs
   * of the extension on two chats both count.
   */
  private readonly onScreen = new Set<string>();
  /** When each chat or group (`group:<id>`) was last on screen, for handing native listeners out least recently used first (`lastUsed`). */
  private readonly openedAt = new Map<string, number>();
  /**
   * Native listeners start one at a time per transport (`ensureNativeEndpoints`): their slots are counted per transport.
   * Not one queue for all: a transport slow to start held every other chat's listeners of every kind behind it.
   */
  private readonly nativeQueues = new Map<NativeTransport, Promise<void>>();
  /** Per transport, whether a start is under way, and the starts waiting their turn (`nativeTurn`). */
  private readonly nativeTurns = new Map<NativeTransport, { busy: boolean; waiting: { linkId: string; inUse: boolean; go: () => void }[] }>();
  /** Every listener start asked for so far has ended. */
  private get nativeQueue(): Promise<void> { return Promise.all(this.nativeQueues.values()).then(() => {}); }
  /** Per chat, how many transport choices it was given (`setChatTransport`): one still settling knows a later one came. */
  private readonly transportChoices = new Map<string, number>();
  private shuttingDown = false;
  /** Settles as `shutdown` begins: what is still starting is not waited for past it. */
  private stopBegan!: () => void;
  private readonly stopping = new Promise<null>((resolve) => { this.stopBegan = () => resolve(null); });
  /** `start` has put the kept transfers back (EngineState.transfersRestored). */
  private transfersRestored = false;
  /** `start` has loaded the groups (EngineState.groupsLoaded). */
  private groupsLoaded = false;
  /** Settles as `start` has loaded the groups: a group's history reads as stored from then on (`EngineServer.handle`). */
  private groupsLoadedNow!: () => void;
  readonly groupsRead = new Promise<void>((resolve) => { this.groupsLoadedNow = resolve; });
  private readonly feedbackStartedAt = Date.now();
  private readonly feedbackIds = new Set<string>();
  private walletFeedbackReady = false;
  private readonly walletFeedbackIds = new Set<string>();
  /** `cue`: a finer sound the page plays instead of the event's own when its category is on (apps/ui/src/lib/cues.ts). */
  private feedback(type: AttentionEvent["type"], id: string, linkId?: string, mention = false, cue?: AttentionCue) {
    // Do not disturb (WISP 401 § Presence and status): messages, mentions and reactions come quietly; calls still ring.
    if ((type === "message" || type === "reaction") && this.doNotDisturb) return;
    const key = type + ":" + id;
    if (this.feedbackIds.has(key)) return;
    this.feedbackIds.add(key);
    if (this.feedbackIds.size > FEEDBACK_KEPT) this.feedbackIds.delete(this.feedbackIds.values().next().value!);
    this.events.onAttention?.({type, id:key, at:Date.now(), ...(linkId ? {linkId} : {}), ...(mention ? {mention:true} : {}), ...(cue ? {cue} : {})});
  }
  /** A fact that had no sound before the sound categories: its cue is its only sound (engine/cues.ts). */
  private cueFeedback({ cue, key }: Cue, linkId?: string) {
    this.feedback("cue", cue + ":" + key, linkId, false, cue);
  }
  /** The newest time written in each chat while this engine runs: a message written well before it is a catch-up. */
  private readonly newestAt = new Map<string, number>();
  /**
   * The chats deleted while this engine runs (`removeLink`), with how many times each was: a row that comes for one
   * later is not stored, nor one whose store was under way as it was deleted (`storeNewMessage`), the same invite
   * joined again meanwhile or not.
   */
  private readonly removedChats = new Map<string, number>();
  /** The chats whose contact's joined line came while this engine runs (`firstContactRow`), whatever `stored` says. */
  private readonly contactSpoke = new WeakSet<LiveLink>();
  /** Per group: when the last message written well before it came, came. What comes after it, as old, is its catch-up. */
  private readonly lateAt = new Map<string, number>();
  /** The last place given in each chat while this engine runs (`arrivalKey`). */
  private readonly placedAt = new Map<string, number>();
  /**
   * Each 1:1 chat's contact, and each group's member (`clockOf`): how far the time its latest live messages said was
   * from when they came (`CLOCK_SAMPLES` of them). What tells a clock that is behind from a message that is late (`writtenAt`).
   */
  private readonly clockLeads = new Map<string, number[]>();
  /** Whose clock a row's time is: a 1:1 chat's contact, or the group's member who wrote it. */
  private clockOf(message: StoredMessage): string {
    return message.linkId.startsWith("group:") ? `${message.linkId} ${message.member ?? ""}` : message.linkId;
  }
  /**
   * A contact's row came on the live session of a 1:1 chat, or a member's as it was written (`live`: straight from its
   * author, or in a community handed on at once by a hub that says so; never one caught up): what it says of that clock is kept.
   */
  private clockSample(message: StoredMessage, live = false): void {
    if (message.sender !== "peer" || message.sentAt === undefined || message.event || message.via !== "datalink") return;
    if (message.linkId.startsWith("group:") && !(live && message.member)) return;
    const clock = this.clockOf(message);
    this.clockLeads.set(clock, [...(this.clockLeads.get(clock) ?? []), message.sentAt - message.timestamp].slice(-CLOCK_SAMPLES));
  }
  /** Only a new message, or mine going out, says anything (engine/attention.ts): judged by when it was written. */
  private messageFeedback(type: "message" | "sent", message: StoredMessage, newest = this.newestAt.get(message.linkId)) {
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
  private chatOf(linkId: string | undefined): string | undefined {
    if (!linkId) return undefined;
    const edge = this.links.get(linkId)?.stored;
    if (edge?.group && edge.groupPeer && !edge.groupEntry) return `group:${edge.group}`;
    const pay = parsePayLink(linkId);
    return pay ? `group:${pay.groupId}` : linkId;
  }
  /** The next chat's keys, warmed on the network ahead of time (`takeInvite`). */
  private spare: SpareInvite | null = null;
  private spareTimer: ReturnType<typeof setTimeout> | null = null;
  /** Keys this engine warmed with an empty packet, and when. */
  private readonly warmedKeys = new Map<string, number>();
  private readonly outboxes = new Map<string, Outbox>();
  /** My edits on their way, per 1:1 chat (WISP 400 § Edits). */
  private readonly editQueues = new Map<string, EditQueue>();
  /** Per 1:1 chat, its look for cards to send again (`restoreCardsSoon`): when the last began, and what waits. */
  private readonly cardRestores = new Map<string, { at: number; busy: boolean; again: boolean; timer?: ReturnType<typeof setTimeout> }>();
  /** The contacts' edits of messages not here yet. */
  private readonly editBuffer = new EditBuffer();
  /** Removals of messages, whose quotes are looked for at most once a while per chat (`forgetQuotes`). */
  private readonly quoteSweeps = new QuoteSweeps(async (chat, removed) => {
    const ids = await this.forgetQuotes(chat, removed);
    if (ids.length) await this.messagesChanged(chat, ids);
  });
  /** Purges of messages, whose quotes go before each answers: those that come together share a read (`forgetQuotesOf`). */
  private readonly quotePurges = new QuotePurges(async (chat, removed) => {
    const ids = await this.forgetQuotes(chat, removed);
    if (ids.length) await this.messagesChanged(chat, ids);
  });
  /** Received status card updates, applied at most once a second per message (WISP 405 · Status Cards). */
  private readonly cardEdits = new CardEditPacer();
  /** When each message's buttons were last pressed here (`pressButton`). */
  private readonly pressedAt = new Map<string, number>();
  /**
   * The presses taken on each message of mine with a `once` button (`resolveReply`), by chat and message id: each
   * member's replies that pressed it and the button. Read from the history once, at the message's first press here,
   * then added to as presses are taken (only `resolveReply` gives a row its press). Rows it names are read again
   * before they refuse a press: one deleted since answers nothing.
   */
  private readonly cardPresses = new Map<string, Map<string, { id: string; button: string }[]>>();
  /**
   * Unresolved reply quotes (`replyTo` stored without `messageId` because the quoted original had not arrived yet),
   * mapped as `linkId -> replyTo.id -> Set<replyMessageId>` plus `unresolvedQuoteOrder` (`linkId -> Map<replyId, ref>`,
   * oldest-to-newest, capped at `UNRESOLVED_QUOTES_MAX`) so `forgetQuotes` clears them without scanning full history.
   */
  private readonly unresolvedQuotes = new Map<string, Map<string, Set<string>>>();
  private readonly unresolvedQuoteOrder = new Map<string, Map<string, string>>();
  /** Scopes (`linkId` or `group:<id>`) whose full history of unresolved quotes is known in `unresolvedQuotes`. */
  private readonly quotesIndexed = new Set<string>();
  /** Scopes whose unresolved quote count exceeded `UNRESOLVED_QUOTES_MAX`, evicting older entries. */
  private readonly quotesOverflowed = new Set<string>();
  /** At most one wake-up per contact per `WAKE_INTERVAL_MS` (WISP 401 § Wake-up push). */
  private readonly wakeLimiter = new WakeLimiter();
  /** The push relay's last answer that was not a push service's status, until it forwards one (`EngineState.pushRelayRefused`). */
  private pushRelayRefusal?: PushRelayRefused;
  /** Call wake-ups have their own, shorter limit: a call is rarer than a message and cannot wait five minutes. */
  private readonly callWakeLimiter = new WakeLimiter(WAKE_CALL_INTERVAL_MS);
  /** Mentions in private groups: one per member per 5 minutes, four per group per minute (WISP 902 · Group Mesh § Wake-up push). */
  private readonly groupWakeLimiter = new GroupWakeLimiter();
  /** `group-wake` frames read per edge, a handful a minute. */
  private readonly groupWakeReceived = new Map<string, RateWindow>();
  /** A request only moves a counter: the counts go out with the next state, at most once a `REQUEST_COUNTS_MS`. */
  private readonly requestCounts = new Map<string, number>();
  /** One per service and contact that was served: aborted once that contact may no longer reach it (`servicesChanged`). */
  private readonly serviceGrants = new Map<string, { serviceId: string; peerPubKeyZ32: string; revoke: AbortController }>();
  private readonly transfers = new Map<string, FileTransferView>();
  /**
   * Views that go in the next state sent, and then away (`GroupFilesHost.brief`): dropped once a state carried them,
   * unless another view took their place meanwhile.
   */
  private readonly briefViews = new Map<string, FileTransferView>();
  /** files/3 in every chat: offers, resumable transfers, checked by digest (WISP 501 rev 0.3). */
  private readonly fileDesk = new FileDesk({
    // A blocked contact's chat answers nothing of its files, as if this app were closed (`onFilesFrame`): taken as said.
    send: (linkId, frame): boolean => this.blockedChat(this.links.get(linkId)?.stored) && this.fileDesk.receiverFrame(frame) ? true
      : this.links.get(linkId)?.link?.sendFilesFrame(frame) ?? false,
    sendData: (linkId, id, offset, data) => this.links.get(linkId)?.link?.sendFileData(id, offset, data) ?? false,
    writable: (linkId) => this.links.get(linkId)?.link?.filesWritable(),
    receivedBytes: (linkId) => this.links.get(linkId)?.files.receivedBytes ?? 0,
    wireIds: (linkId) => this.links.get(linkId)?.files.wireIds,
    deleted: (linkId, messageId) => !!this.links.get(linkId)?.stored.deletedIds?.includes(messageId) || this.blockedChat(this.links.get(linkId)?.stored),
    messageExists: (linkId, messageId) => this.storage.hasMessage(linkId, messageId),
    namesMine: (linkId, wireId) => this.namesMine(linkId, wireId),
    storeMessage: (message) => this.storeMessage(message),
    patchMessage: async (linkId, messageId, change) => { if (await this.storage.patchMessage(linkId, messageId, change)) await this.messagesChanged(linkId, [messageId]); },
    place: (linkId) => {
      const place = arrivalKey(Date.now(), this.placedAt.get(linkId));
      this.placedAt.set(linkId, place);
      return place;
    },
    transfers: this.transfers,
    changed: (delayMs) => this.metaChanged(delayMs),
    // A file's progress, 4 states a second, a contact's new file or any other step of one: its chat's view built again
    // (what room its contact said it has), not every chat's.
    changedIn: (linkId, delayMs) => { if (this.links.has(linkId)) this.chatChanged(linkId, delayMs); else this.metaChanged(delayMs); },
    flush: (linkId) => this.flushState(linkId),
    settled: (linkId, fileId, record, seen) => {
      if (seen && record.direction === "in" && record.state === "done") this.cueFeedback({ cue: "downloaded", key: fileId }, this.chatOf(linkId));
      void this.noteFileEnd(linkId, fileId, record.state === "done" ? undefined : record.error ?? record.state, !seen);
    },
    // One room for both: an offer is decided beside the group files still coming, and a group file beside a chat's.
    groupsComing: (): number => this.groups.files?.stillComing() ?? 0,
  });
  private stateTimer: ReturnType<typeof setTimeout> | null = null;
  /** When the snapshot `stateTimer` waits for is due (`emitState`). */
  private stateDue = 0;
  private paymentTimer:ReturnType<typeof setTimeout>|null=null;
  /**
   * The reviews whose outcome is still open (submitted, unknown), by id: what the payment poll asks about, so that it
   * does not read every review ever made every 10 s. `null` until the store was read once. An id is only ever added
   * from a read of the store or a change of a review, and leaves when the poll finds its review ended or gone.
   */
  private openReviews: Set<string> | null = null;
  /**
   * The pace of each submitted payment whose outcome is still open: asked at 10 s while new, then twice as late up to
   * 10 min (as a payee retries a redeem). At the poll's own 10 s, a contact online whose redeems fail cost the mint 12
   * checkstates a minute for each such Cashu payment, and an on-chain payment waiting in the mempool its source 360
   * reads an hour (each with the Ark, Bark, Spark and USDT wallets read again), for as long as it stayed so. The
   * contact taking one says so at once.
   */
  private readonly payAsk = new AskBackoff(10_000, 600_000);
  private noteOpenReviews(reviews: readonly PaymentReview[]): void {
    const open = this.openReviews ??= new Set();
    for (const review of reviews) if (review.state === "submitted" || review.state === "unknown") open.add(review.id);
  }
  /** Every minute, the reviews no Approve can send any more are cancelled (dropStaleReviews). */
  private staleReviewTimer?: ReturnType<typeof setInterval>;
  /** Group links: admins read knocks, joiners knock (WISP 902 § Entry link). */
  private groupEntryTimer: ReturnType<typeof setInterval> | null = null;
  private walletView: WalletView = { mints: [], balance: 0, history: [], feesPaid: 0 };
  /** A new profile's default Mainnet wallets, made once in the background (`NodeOptions.defaultWallets`). */
  private readonly walletSetup = new WalletSetup({
    record: () => this.settings.walletSetup,
    save: async (record) => { this.settings = { ...this.settings, walletSetup: record }; await this.storage.putSettings(this.settings); },
    offer: async (type) => { await this.refreshWallet(); return this.walletView.offers?.find((o) => o.type === type && o.network === SETUP_NETWORK); },
    create: async (type) => { await this.walletCreate({ type, network: SETUP_NETWORK }); },
    changed: () => { this.walletView = { ...this.walletView, setup: this.walletSetup.view() }; this.metaChanged(); },
  });

  /**
   * Every wallet twice, one per network (real money, test coins), both open at once. Nothing is parked: a payment
   * goes through the wallet of its own network, and a wallet of one network never pays for the other.
   */
  // A balance read that found nothing new (`viewChanged` false, every 8-10 s) checks the receipts still waiting, and
  // leaves the wallet view as it is: making it again reads every review ever made. Ark, Bark, Spark and USDT then ask
  // only about the requests and receipts whose turn came (`reconcileArkReceipts(paced)`); a read that found news asks
  // every one.
  // Each kind's class loads with its first saved wallet, or when one is made (lazyWallet.ts): until then it answers empty.
  private readonly usdtWallets = perNetwork((network) => lazyUsdtWallet(network, (viewChanged = true) => { if (viewChanged) this.walletChanged(); void this.desk.reconcileUsdtReceipts(!viewChanged).catch(()=>{}); }));
  private readonly arkWallets = perNetwork((network) => lazyArkWallet(network, (viewChanged = true) => { if (viewChanged) this.walletChanged(); void this.desk.reconcileArkReceipts(!viewChanged).catch(()=>{}); }));
  private readonly barkWallets = perNetwork((network) => lazyBarkWallet(network, (viewChanged = true) => { if (viewChanged) this.walletChanged(); void this.desk.reconcileBarkReceipts(!viewChanged).catch(()=>{}); }));
  private readonly fedimintWallets = perNetwork((network) => lazyFedimintWallet(network, {
    changed: () => this.walletChanged(),
    // An invoice of a chat request was paid into the federation: the request is paid.
    received: (paymentId) => void this.desk.onLightningPaid({ paymentId }),
  }, () => this.options.fedimintSdk));
  private readonly sparkWallets = perNetwork((network) => lazySparkWallet(network, (viewChanged = true) => { if (viewChanged) this.walletChanged(); void this.desk.reconcileSparkReceipts(!viewChanged).catch(()=>{}); }));
  /** What a call naming no network acts on (a caller from before wallets had their own): Mainnet. */
  private net(network?: WalletNetwork): WalletNetwork { return network === "testnet" ? "testnet" : "mainnet"; }
  /** The Fedimint wallet that joined this federation, whichever network it is on. */
  private fedimintOf(federation: string | undefined): FedimintWallet | undefined { return federation ? WALLET_NETWORKS.map((n) => this.fedimintWallets[n]).find((w) => w.federation(federation)) : undefined; }
  /** Fedimint ecash in a chat, through the wallet of the target's network: loaded with the first such payment. */
  private async fedimintAdapter(target: { network: string }) {
    const { FedimintAdapter } = await import("./paymentAdapters/fedimint");
    return new FedimintAdapter(this.fedimintWallets[walletNetworkOf(target.network)], this.desk.fedimintPublisher);
  }
  /**
   * Every way of paying through the wallet of the payment's own network: the target's chain says which. A
   * network with no wallet refuses, so a test wallet never settles a request for real money.
   */
  private readonly paymentCoordinator = new PaymentCoordinator(intentRepository, [{
    method:"usdt",
    prepare:(target,amount,feeCap)=>this.onNetworkOf(this.usdtWallets,"USDT",target).require().prepare(target,amount,feeCap),
    execute:(review,prepared,persist)=>this.onNetworkOf(this.usdtWallets,"USDT",review).require().execute(review,prepared as UsdtPrepared,persist),
    reconcile:(review,prepared)=>this.onNetworkOf(this.usdtWallets,"USDT",review).require().reconcile(review,prepared as UsdtPrepared),
  }, {
    method: "arkade",
    prepare: (target, amount, feeCap) => this.onNetworkOf(this.arkWallets,"Ark",target).require().prepare(target, amount, feeCap),
    execute: (review, prepared, persist) => this.onNetworkOf(this.arkWallets,"Ark",review).require().execute(review, prepared as ArkPrepared, persist),
    reconcile: (review, prepared,persist) => this.onNetworkOf(this.arkWallets,"Ark",review).require().reconcile(review, prepared as ArkPrepared,persist),
  }, {
    method: "bark",
    prepare: (target, amount, feeCap) => this.onNetworkOf(this.barkWallets,"Bark",target).require().prepare(target, amount, feeCap),
    execute: (review, prepared, persist) => this.onNetworkOf(this.barkWallets,"Bark",review).require().execute(review, prepared as BarkPrepared, persist),
    reconcile: (review, prepared) => this.onNetworkOf(this.barkWallets,"Bark",review).require().reconcile(review, prepared as BarkPrepared),
  }, {
    method: "spark",
    prepare: (target, amount, feeCap) => this.onNetworkOf(this.sparkWallets,"Spark",target).require().prepare(target, amount, feeCap),
    execute: (review, prepared, persist) => this.onNetworkOf(this.sparkWallets,"Spark",review).require().execute(review, prepared as SparkPrepared, persist),
    reconcile: (review, prepared) => this.onNetworkOf(this.sparkWallets,"Spark",review).require().reconcile(review, prepared as SparkPrepared),
  }, {
    method:"bitcoin",
    prepare:(target,amount,feeCap)=>this.bitcoins[walletNetworkOf(target.network)].adapter.prepare(target,amount,feeCap),
    execute:(review,prepared,persist)=>this.bitcoins[walletNetworkOf(review.network)].adapter.execute(review,prepared as BitcoinPrepared,persist),
    reconcile:(review,prepared,persist)=>this.bitcoins[walletNetworkOf(review.network)].adapter.reconcile(review,prepared as BitcoinPrepared,persist),
    release:(review,prepared)=>this.bitcoins[walletNetworkOf(review.network)].adapter.release!(review,prepared as BitcoinPrepared),
  }, {
    method:"fedimint",
    prepare:async(target,amount,feeCap)=>(await this.fedimintAdapter(target)).prepare(target,amount,feeCap),
    execute:async(review,prepared,persist)=>(await this.fedimintAdapter(review)).execute(review,prepared as FedimintPrepared,persist),
    reconcile:async(review)=>(await this.fedimintAdapter(review)).reconcile(review),
  }, {
    method:"cashu",
    prepare:(target,amount,feeCap)=>new CashuAdapter(this.wallet,(r,t)=>this.desk.recordCashu(r,t)).prepare(target,amount,feeCap),
    execute:(review,prepared,persist)=>new CashuAdapter(this.wallet,(r,t)=>this.desk.recordCashu(r,t),(id)=>this.desk.takingBack(id)).execute(review,prepared as CashuPrepared,persist),
    // With the intent's own save: a payment that never reached the mint is marked abandoned before its sats come back.
    reconcile:(review,prepared,persist)=>{
      if(!persist)throw new Error("A Cashu payment is reconciled with its intent saved");
      return new CashuAdapter(this.wallet,(r,t)=>this.desk.resendCashu(r,t),(id)=>this.desk.takingBack(id)).reconcile(review,prepared as CashuPrepared,persist);
    },
  }], (review) => {
    if (this.openReviews) this.noteOpenReviews([review]);
    if (review.state === "settled") this.feedback("confirmed", review.id);
    if (review.state === "failed") this.cueFeedback({ cue: "failed", key: review.id }, this.chatOf(review.linkId));
    void this.refreshWallet();
  });
  /**
   * The wallet of a payment's network, or a refusal naming what is missing: "no Testnet Ark wallet". The chain of
   * the target (or of the review, which is its target) decides; nothing else can.
   */
  private onNetworkOf<W>(wallets: PerNetwork<W>, rail: string, target: { network: string }): W {
    const network = walletNetworkOf(target.network), wallet = wallets[network] as W & { configured?: boolean };
    if (wallet.configured === false) throw new Error(`This is a ${networkLabel(network)} payment, and you have no ${networkLabel(network)} ${rail} wallet: create one in Wallet → New`);
    return wallet;
  }
  /** One network's Cashu mints, primary first (the network the legacy page shows when none is named). */
  private networkMints(network?: WalletNetwork): string[] {
    const wanted = this.net(network);
    return this.settings.mints.filter((mint) => mintNetwork(mint) === wanted);
  }
  private readonly wallet = new CashuWallet((network) => this.networkMints(network), {
    onChange: () => this.walletChanged(),
    // The mints settle their own invoices and payments; the Lightning journal learns it from here.
    onQuotePaid: (quote) => void this.lightnings[mintNetwork(quote.mint)].reportInvoicePaid(quote.invoice, { paymentId: quote.paymentId, mint: quote.mint }),
    onMeltResolved: (melt, paid, fee) => void this.lightnings[mintNetwork(melt.mint)].reportPaymentResolved(melt.request, paid, { paymentId: melt.paymentId, mint: melt.mint, fee }),
    onTestMintNeeded: async (mint) => void (await this.walletAddMint({ url: mint })),
    // A redeem finished after its call was over: the chat it belongs to learns of it, and ecash of ours that came
    // back this way ends its review as any ecash taken back does. The wallet waits for this before it lets the swap go.
    onSwapSettled: (swap, done) => this.desk.onSwapSettled(swap, done).then(() => (swap.payment?.direction === "out" ? this.reviewTakenBack(swap.payment.id) : undefined)),
    requestClosed: (paymentId) => this.requestClosed(paymentId),
  }, () => this.settings.mints);
  /** A chat request of ours that nobody is meant to pay any more: its invoice is asked about only once it expired. */
  private requestClosed(paymentId: string): boolean {
    const request = this.desk.payment(paymentId);
    return request?.kind === "request" && request.direction === "out" && request.state !== "pending";
  }
  private registry?: ProviderRegistry;
  private providers(): ProviderRegistry {
    if (this.registry) return this.registry;
    if (this.options.providers) return this.registry = this.options.providers;
    const loaded = loadedProviderRegistry();
    if (loaded) return this.registry = loaded;
    return {
      get lightning() { return [cashuMint, ...registeredLightningProviders()]; },
      get onchain() { return [...registeredOnchainProviders()]; },
    };
  }
  private async ensureProviders(): Promise<ProviderRegistry> {
    if (this.registry) return this.registry;
    if (this.options.providers) return this.registry = this.options.providers;
    this.registry = await loadProviderRegistry();
    for (const network of WALLET_NETWORKS) {
      this.lightnings[network].refreshOffered();
      this.bitcoins[network].refreshOffered();
    }
    return this.registry;
  }
  async loadWalletProviders(): Promise<void> {
    if (this.registry) return;
    await this.ensureProviders();
    if (this.walletsStarted) {
      for (const network of WALLET_NETWORKS) {
        void this.lightnings[network].ensureReady().catch(() => {});
        void this.bitcoins[network].ensureReady().catch(() => {});
      }
    }
    await this.refreshWallet();
  }
  /** A plugin registered or left after start: the pickers show the new list. */
  private stopWatchingAdapters?: () => void;
  /** Read when a source connects, once the constructor has run. */
  private readonly providerHost = (network: WalletNetwork) => ({ platform: this.options.platform ?? "web" as const, cashu: this.wallet, cashuBalance: () => this.walletView.networks?.[network].balance, fedimint: this.fedimintWallets[network], invoke: this.options.invoke });
  /**
   * The Lightning cards of each network, each through its own source (the Cashu mints, a node, a wallet connection).
   * A payment goes through the card picked for it; a request's invoice comes from the network's default for receiving.
   */
  private readonly lightnings: PerNetwork<LightningCards> = perNetwork((network) => new LightningCards(network, {
    descriptors: () => this.providers().lightning,
    host: () => this.providerHost(network),
    hasMints: () => this.networkMints(network).length > 0,
    fetch: (...request) => (this.options.lnurlFetch ?? globalThis.fetch)(...request),
    sparkStorage: () => this.sparkWallets[network].adapter?.storage,
    events: {
      changed: () => this.walletChanged(),
      received: (op) => void this.desk.onLightningPaid(op),
      resolved: (op, paid) => void this.desk.onLightningResolved(op, paid),
      requestClosed: (paymentId) => this.requestClosed(paymentId),
    },
  }));
  /** On-chain Bitcoin of each network, through its active source: none until the person sets one up. */
  private readonly bitcoins: PerNetwork<BitcoinService> = perNetwork((network) => new BitcoinService(network, () => this.providers().onchain, () => this.providerHost(network), () => { this.walletChanged(); void this.desk.reconcileBitcoinReceipts().catch(()=>{}); }));
  private readonly desk: PaymentDesk = new PaymentDesk(this.wallet, {
    onReviewedPaymentResult:async(id)=>{await this.reconcilePayment({id});},
    onReviewedPaymentRefused:async(id,reason,back)=>{
      const intent=await intentRepository.get(id);
      if(intent && ["submitted","unknown"].includes(intent.review.state))await intentRepository.put({...intent,review:{...intent.review,state:"failed",error:refusedLine(reason,back),...(back?{returned:back}:{})}});
      this.metaChanged();
    },
    getLink: (linkId) => this.paymentLink(linkId),
    groupOf: (linkId) => { const stored = this.links.get(linkId)?.stored; return stored?.group && !stored.groupEntry ? stored.group : parsePayLink(linkId)?.groupId; },
    // A community has no edges to its members: one frame the whole group carries.
    groupLinks: (groupId) => this.groups.isCommunityGroup(groupId) ? [groupLinkId(groupId)] : [...this.memberEdges(groupId).values()],
    storeMessage: (message) => this.storeMessage(message),
    heldPaymentMethods: (linkId): PaymentMethodName[] | null => { const live = this.links.get(linkId); return live && this.holdingFor(live) ? this.hold.heldPaymentMethods(linkId) : null; },
    // What the contact allowed at the last session; before any, Cashu and Lightning, as a chat that negotiated nothing.
    acceptsNetwork: (linkId, method, network) => this.acceptsNetwork(this.links.get(linkId)?.stored, method, network),
    waitingPaymentMethods: (linkId): PaymentMethodName[] | null => {
      const live = this.links.get(linkId);
      if (!live?.stored.profile || !live.link || live.link.isDataLinkOpen || live.stored.group || this.chatStopped(live)) return null;
      return (this.hold.lastPeerMethods(linkId) ?? ["cashu", "lightning"]).filter(m => m === "cashu" || m === "lightning");
    },
    holdRequest: (linkId, request, messageId) => this.hold.hold(linkId, { kind: "pay-req", id: request.id, messageId, ref: request.id, bytes: 1024, timestamp: request.timestamp }),
    onChange: () => {
      for (const payment of Object.values(this.desk.views())) {
        if (payment.kind === "payment" && payment.direction === "out" && payment.state === "settled" && payment.createdAt >= this.feedbackStartedAt) {
          this.feedback("confirmed", payment.id);
        }
        const cue = paymentCue(payment, this.feedbackStartedAt);
        if (cue) this.cueFeedback(cue, this.chatOf(payment.group ? `group:${payment.group}` : payment.linkId));
      }
      void this.groupPayments.sync().catch(() => {});
      this.awaitingSoon();
      this.communityPaidMembers();
      this.metaChanged();
    },
    defaultNetwork: () => "mainnet",
  }, this.arkWallets, this.usdtWallets, this.barkWallets, perNetwork((network) => ({
    createInvoice: async (amount: number, paymentId: string, card?: string) => (await this.lightningCard(network, card)).createInvoice(amount, { paymentId }),
    quote: async (invoice: string, card?: string) => { const quote = await (await this.lightningCard(network, card)).quote(invoice); return { ...quote, mint: quote.source === CASHU_MINT_SOURCE ? quote.mint : undefined }; },
    pay: (quote: { quote: string }, note: string, paymentId: string) => this.lightningQuote(network, quote.quote).pay(quote.quote, { note, paymentId }),
    // "I paid": the source and the mints are asked now about this invoice alone (the others keep their pace), and the
    // federations; the request is paid only once one of them saw it. A test mint's invoice waits for that word
    // (StoredQuote `held`): it is let go when the contact named it.
    check: async (invoice: string, named: boolean) => { await Promise.all([this.lightnings[network].check(invoice), this.wallet.vouch(invoice, named), this.fedimintWallets[network].checkReceives()]); },
    // Every card journals a payment before its source is asked to spend: a restart reads what became of it there.
    interrupted: journaledPayment,
  })), this.bitcoins, this.fedimintWallets, perNetwork((network) => ({
    ready: () => !!this.sparkWallets[network].adapter,
    requestTarget: (amount: number, memo?: string) => this.sparkWallets[network].target(amount, memo),
    received: (target: PaymentTarget, amount: number, since: number, claimed: ReadonlySet<string>) => {
      const adapter = this.sparkWallets[network].adapter;
      return adapter && target.network === adapter.network ? adapter.received(target.address, amount, since, claimed) : Promise.resolve(undefined);
    },
    sync: async () => { await this.sparkWallets[network].adapter?.sync(); },
  })));

  /** Store-and-forward for away contacts (WISP 404): items sealed into this device's own storage, picked up from the contact's. */
  private holdStore: { key: string; store: HoldStore } | null = null;
  private readonly hold: HoldEngine = new HoldEngine({
    transport: undefined as unknown as PkarrTransport,
    storage: () => {
      // Limited mode settles nothing in hold storage: with no storage the hold engine puts, reads and deletes nothing.
      if (this.limitedMode) return null;
      const config = this.settings.holdStorage;
      if (!config?.s3 || !/^[a-z2-7]{16}$/.test(config.space ?? "")) return null;
      const key = JSON.stringify(config.s3);
      try { if (this.holdStore?.key !== key) this.holdStore = { key, store: new S3Store(config.s3) }; } catch { return null; }
      return { store: this.holdStore.store, space: config.space };
    },
    link: (linkId) => { const live = this.links.get(linkId); return live ? { stored: live.stored, open: live.link?.isDataLinkOpen ?? false } : undefined; },
    linkIds: () => [...this.links.keys()],
    saveHold: async (linkId, hold) => {
      await this.storage.patchLink(linkId, { hold });
      const live = this.links.get(linkId);
      if (live) live.stored = { ...live.stored, hold };
    },
    delivery: async (linkId, messageId, state, error) => {
      await this.storage.updateDelivery(linkId, messageId, state, error);
      await this.noteHold(linkId, messageId, state, error);
      const message = await this.storage.getMessage(linkId, messageId);
      if (message?.file) {
        const transfer = state === "failed" ? { state: "failed" as const, transferred: 0, size: message.file.size, error } : { state: "done" as const, transferred: message.file.size, size: message.file.size };
        // Its record first: it still says the "transferring" the app wrote when the file was picked, read at the next start.
        await fileStore.updateTransfer(message.file.id, transfer).catch(() => {});
        this.transfers.set(message.file.id, transfer);
        // Done: said in one state, then left to its record, which says so: a view kept for each file sent through
        // storage would go into every state the engine builds until the next start.
        if (transfer.state === "done") this.brief(message.file.id);
      }
      if (message && state !== "failed") this.messageFeedback("sent", message);
      await this.messagesChanged(linkId, [messageId]);
      if (this.links.has(linkId)) this.chatChanged(linkId); else this.metaChanged();
    },
    text: async (linkId, messageId) => (await this.storage.getMessage(linkId, messageId))?.text ?? null,
    reply: async (linkId, messageId) => {
      const message = await this.storage.getMessage(linkId, messageId);
      return message && GhostlyNode.wireReply(message);
    },
    forwarded: async (linkId, messageId) => (await this.storage.getMessage(linkId, messageId))?.forwarded,
    file: async (fileId) => {
      const stored = await fileStore.get(fileId);
      if (!stored?.metadata) return null;
      // A held file is at most 8 MiB: whole in memory while it is sealed.
      return { bytes: await readStored(stored, 0, storedSize(stored)), name: stored.metadata.name, size: stored.metadata.size, mime: stored.metadata.mime, voice: stored.metadata.voice, video: stored.metadata.video, image: stored.metadata.image };
    },
    paymentRequest: (paymentId): PaymentRequest | null => this.desk.requestFor(paymentId),
    receiveText: (linkId, message, held) => this.storeMessage({ linkId, id: `peer_${message.id}`, text: message.text, sender: "peer", timestamp: message.timestamp, via: "hold",
      ...(message.reply && { replyTo: receivedPairedReply(message.reply) }), ...(message.forwarded && { forwarded: message.forwarded }),
      details: { wire: { frame: "GHLD bundle", protocol: "hold/1", plaintextBytes: utf8Encode(message.text).length, ...(held && { wireBytes: held.bytes }) }, ...(held && { hold: held }) } }),
    receiveFile: async (linkId, wire, bytes, digest, held) => {
      if (await this.namesMine(linkId, wire.wireId)) return "duplicate file id";
      const live = this.links.get(linkId);
      if (!live) return "unknown chat";
      // A blocked contact's: taken as a deleted one is, and nothing of it stored.
      if (this.blockedChat(live.stored)) return null;
      if (live.files.wireIds.has(wire.wireId)) return "duplicate file id";
      if (live.files.receivedBytes + wire.size > LIMITS.maxStoredIncomingBytesPerPeer) return "no room for more files";
      // Taken without asking, as files/2 is (`receiveFile`): files/3 files taken that way count too.
      if (live.files.receivedBytes + this.fileDesk.autoTaken(linkId) + wire.size > FILE_LIMITS.autoAcceptBytesPerPeer) return "no room for more files";
      const file: MessageFile = { id: `${linkId}-in-${toBase64Url(randomBytes(12))}`, name: wire.name, size: wire.size, mime: wire.mime, ...(wire.voice && { voice: wire.voice }), ...(wire.video && { video: wire.video }), ...(wire.image && { image: wire.image }) };
      if (live.stored.deletedIds?.includes(`peer_${wire.wireId}`)) return null;
      live.files.wireIds.add(wire.wireId);
      live.files.receivedBytes += wire.size;
      // The bytes first, then the message that shows them: a message never points at a file that is not there. In file
      // storage, as a file that arrived live: a Blob in its record stayed in the CLI's memory and snapshot for good.
      const storage = await fileBytes();
      try {
        await storage.stage(file.id, new Blob([bytes as BlobPart]));
        await fileStore.put({ id: file.id, linkId, bytes: storage.kind, createdAt: Date.now(), direction: "in", wireId: wire.wireId, digest,
          metadata: { name: wire.name, size: wire.size, mime: wire.mime, timestamp: wire.timestamp, voice: wire.voice, video: wire.video, image: wire.image }, transfer: { state: "done", transferred: wire.size, size: wire.size } });
      } catch (error) {
        await storage.remove(file.id).catch(() => {});
        live.files.wireIds.delete(wire.wireId);
        live.files.receivedBytes -= wire.size;
        throw error;
      }
      // Said in one state, then left to its record, which says done (`briefViews`).
      this.transfers.set(file.id, { state: "done", transferred: wire.size, size: wire.size });
      this.brief(file.id);
      await this.storeMessage({ linkId, id: `peer_${wire.wireId}`, text: fileMessageText(file), sender: "peer", timestamp: wire.timestamp, via: "hold", file,
        ...(wire.reply && { replyTo: receivedPairedReply(wire.reply) }), ...(wire.forwarded && { forwarded: wire.forwarded }),
        details: { wire: { frame: "GHLD bundle", protocol: "hold/1", plaintextBytes: wire.size, ...(held && { wireBytes: held.bytes }) }, ...(held && { hold: held }), completedAt: Date.now() } });
      return null;
    },
    // A blocked contact's: no record either, as live (`onPaymentRequest`).
    receivePaymentRequest: async (linkId, request) => { if (!this.blockedChat(this.links.get(linkId)?.stored)) await this.desk.onPaymentRequest(linkId, request, true); },
    taken: (linkId, id) => this.storage.hasMessage(linkId, `peer_${id}`),
    // A chat's hold (the contact's word on each session, a pickup, a read that failed): its chat's view alone is built again.
    changed: (linkId) => { if (!linkId) this.emitState(); else if (this.links.has(linkId)) this.chatChanged(linkId); else this.metaChanged(); },
    fetch: (...request) => (this.options.holdFetch ?? globalThis.fetch)(...request),
    loopbackStorage: () => this.options.holdLoopback === true,
    // Hide my IP from contacts: a pickup reaches only this person's own bucket (no storage is the app's own), never one a
    // contact named, even at the same provider: path-style addresses share the endpoint's host, the bucket is whose.
    hiddenIpPlaces: () => {
      if (this.settings.relayOnly !== true) return null;
      try { return this.settings.holdStorage?.s3 ? [holdStoragePlace(this.settings.holdStorage.s3)] : []; } catch { return []; }
    },
    // Tests shorten the lifetime to watch an item expire, in a test build only; it never lengthens it.
    ttlMs: () => { const raw = testSwitch("ghostly-test-hold-ttl"); const ms = raw ? Number(raw) : NaN; return Number.isFinite(ms) && ms > 0 ? ms : undefined; },
    // The chat's ratchet (WISP 4xx), the same one its DHT floor seals with: one lock over both.
    ratchet: (linkId) => {
      const live = this.links.get(linkId), stored = live?.stored;
      if (!live || !stored?.profile || !stored.participationSeed || !stored.pairedPeerKey || GhostlyNode.testNoRatchet()) return undefined;
      return { box: this.ratchetOf(linkId, live, { seedB64: stored.participationSeed, peerKey: stored.pairedPeerKey }), peerSupports: () => this.peerRatchets(live) };
    },
  });

  /** x401 credentials (WISP 3xx): kept for websites the headless CLI calls, never shared with a contact. */
  private readonly x401 = new X401Credentials();

  /** Identity proofs: this profile's, and those shared in each paired chat (WISP 300). */
  private readonly identities = new IdentityProofs({
    ledger: linkId => { const stored = this.links.get(linkId)?.stored; return stored?.profile ? stored.identities ?? emptyIdentityLedger() : undefined; },
    updateLedger: async (linkId, change) => {
      const before = this.links.get(linkId)?.stored.identities;
      const identities = await this.storage.updateIdentities(linkId, change);
      for (const cue of identityCues(before, identities)) this.cueFeedback(cue, linkId);
      const live = this.links.get(linkId);
      if (live) live.stored = { ...live.stored, identities };
      void this.nostrSocial.ledgerChanged(linkId).catch(() => {});
      return identities;
    },
    channel: linkId => {
      const link = this.links.get(linkId)?.link;
      return link?.identitySupport ? { scope: () => link.identityScope(), send: frame => link.sendIdentityProof(frame) } : undefined;
    },
    keys: linkId => {
      const live = this.links.get(linkId);
      return { mine: live && participationKeyOf(live), theirs: live?.stored.pairedPeerKey };
    },
    linkIds: () => [...this.links.keys()],
    online: () => this.networkOn,
    fetcher: (...request) => (this.options.identityFetch ?? globalThis.fetch)(...request),
    // The profile's own Pkarr relays are read as the chats read them, not under `identityFetch`'s public-address rule.
    relayFetcher: (...request) => globalThis.fetch(...request),
    relayOnly: () => this.settings.relayOnly === true,
    emit: (linkId) => { if (linkId) this.chatChanged(linkId); else this.allChatsChanged(); this.did.changed(); void this.publicProfiles.prune().catch(() => {}); this.publicActivity.prune(); },
    redraw: linkId => this.chatChanged(linkId),
    publicProfile: (provider, subject) => this.publicProfiles.view({ provider, subject }),
    publish: (seed, records) => this.transport.publish(identityFromSeed(seed), records),
    // Revocation lookups of the contacts' proofs are never what a chat waits on: they give way to the chats' reads.
    resolve: async key => (await this.transport.resolve(key, { background: true }))?.records ?? null,
  });

  /** The profile's did:dht: a key of its own, public, never tied to a chat (WISP 310-did-dht). */
  readonly did = new ProfileDid({
    online: () => this.networkOn,
    emit: () => this.metaChanged(),
    listable: () => {
      const now = Date.now() / 1000;
      return new Map(this.identities.views().filter(v => v.publicUri && v.expiresAt > now).map(v => [v.id, v.publicUri!]));
    },
    expiresAt: id => {
      const view = this.identities.views().find(v => v.id === id);
      return view && view.expiresAt * 1000;
    },
    proofIds: () => this.identities.views().map(v => v.id),
    publish: (pubKeyZ32, payload) => {
      if (!this.transport.publishPayload) throw new Error("This app cannot publish a DID");
      // Background: the DID can wait for a chat's signaling.
      return this.transport.publishPayload(pubKeyZ32, payload, { background: true });
    },
  });

  /** The profile's contact link (WISP 8xx): one link that names nobody, its record kept on Pkarr while online. */
  readonly contactLinks = new ContactLinks({
    online: () => this.networkOn,
    emit: () => this.metaChanged(),
    // Background: the link record can wait for a chat's signaling.
    publish: (identity, records) => this.transport.publish(identity, records, { background: true }),
    resolve: async (pubKeyZ32) => (await this.transport.resolve(pubKeyZ32, { background: true }))?.records ?? null,
    // One this profile made or already joined: anyone who saw that invite could put it in a request, and accepting it
    // would name an existing chat as the request says and put the request's text in it.
    ownInvite: (code) => {
      const params = decodeInviteCode(code);
      return !params || inviteOwnership(params, [...this.links.values()].map((l) => l.stored)).kind !== "new";
    },
    // The chat is the requester's invite, joined; its name and first message are the ones the request carried.
    // Never a chat this profile has already: checked again here, since one may have been joined since the request came.
    accept: async (request) => {
      const params = decodeInviteCode(request.invite);
      if (!params || inviteOwnership(params, [...this.links.values()].map((l) => l.stored)).kind !== "new") throw new Error("This request's invite is for a chat you already have.");
      this.accepting = true;
      try {
        const { linkId } = await this.joinLink({ inviteCode: request.invite });
        // The requester chose the name: it is the contact's own, as the one its app says once the chat starts, never a
        // label (a name given on this side, which the CLI's name lookups trust). Cleaned as a label is.
        const peerNick = sanitizeDisplayText(request.name.trim().replace(/\s+/gu, " "), 48)?.replace(/ {2,}/g, " ");
        // The invite is a bearer code: whoever made it may not be who asked. The text is the request's, not confirmed,
        // until the requester's app proves in the chat that it holds the asker key (`contactAskerHeard`).
        const message = `peer_contact_${request.key.slice(0, 32)}`;
        const contactAsker = { link: request.link, key: request.key, message };
        const live = this.links.get(linkId);
        if (live) live.stored = { ...live.stored, peerNick, contactAsker };
        await this.storage.patchLink(linkId, { peerNick, contactAsker });
        this.chatChanged(linkId);
        // Dated by the request, never later than it came: the requester chose that date.
        await this.storeMessage({ linkId, id: message, text: request.text, sender: "peer", timestamp: Math.min(request.issued, request.receivedAt), via: "pkarr", unconfirmed: true });
        // A proof heard while the chat was being joined.
        const heard = this.askerHeard.get(linkId);
        if (heard) await this.contactAskerHeard(linkId, heard.frame, heard.keys);
        return linkId;
      } finally {
        this.accepting = false;
        this.askerHeard.clear();
      }
    },
  });

  /** An accept of a contact request is under way, and the last asker's proof each chat said meanwhile. */
  private accepting = false;
  private readonly askerHeard = new Map<string, { frame: unknown; keys: { mine: string; peer: string } }>();

  /**
   * The contact said it asked through this profile's link (WISP 8xx § Accept). The chat's request text is confirmed
   * when the proof is the asker key's for this chat; anything else changes nothing.
   */
  private async contactAskerHeard(linkId: string, frame: unknown, keys: { mine: string; peer: string }): Promise<void> {
    const live = this.links.get(linkId);
    if (!live) return;
    const expected = live.stored.contactAsker;
    if (!expected) {
      // Heard between the join and the mark: kept for the accept to look at, and only while one runs.
      if (this.accepting) this.askerHeard.set(linkId, { frame, keys });
      return;
    }
    // This side joined the requester's invite: the contact is the inviter.
    if (!contactAskerHolds(frame, expected, { inviter: keys.peer, joiner: keys.mine })) return;
    live.stored = { ...live.stored, contactAsker: undefined };
    await this.storage.patchLink(linkId, { contactAsker: undefined });
    if (await this.storage.patchMessage(linkId, expected.message, m => m.unconfirmed ? { unconfirmed: undefined } : null)) await this.messagesChanged(linkId, [expected.message]);
  }

  /**
   * A chat a request of this profile's started is live: its proof that this side asked goes to the contact, on each
   * session (WISP 8xx § Accept). Nothing for any other chat.
   */
  private sayContactAsker(linkId: string): void {
    const link = this.links.get(linkId)?.link;
    const keys = link?.participationKeys;
    if (!link || !keys) return;
    // This side made the invite the owner joined: the inviter.
    void this.contactAsks.proof(linkId, { inviter: keys.mine, joiner: keys.peer }).then(frame => { if (frame) link.sendContactAsker(frame); }).catch(() => {});
  }

  /** Requests this profile sends through others' contact links (WISP 8xx). */
  readonly contactAsks = new ContactAsks({
    online: () => this.networkOn,
    emit: () => this.metaChanged(),
    publish: (identity, records) => this.transport.publish(identity, records, { background: true }),
    resolve: async (pubKeyZ32) => (await this.transport.resolve(pubKeyZ32, { background: true }))?.records ?? null,
    // The chat waits like an invite nobody joined yet; the text already went in the request, so it is never sent again.
    createChat: async ({ label, text }) => {
      const chat = await this.createLink();
      if (label) this.renameLink({ linkId: chat.linkId, label });
      await this.storeMessage({ linkId: chat.linkId, id: `me_contact_${crypto.randomUUID()}`, text, sender: "me", timestamp: Date.now(), via: "pkarr" });
      return chat;
    },
    ownLink: (linkKeyZ32) => this.contactLinks.owns(linkKeyZ32),
  });

  /** The Nostr social layer (profile, follows, notes, publication) on top of verified Nostr proofs. */
  private readonly nostrSocial = lazyNostrSocial({
    settings: () => this.settings.nostr,
    online: () => this.networkOn,
    emit: (linkId) => linkId ? this.chatChanged(linkId) : this.allChatsChanged(),
    // Asked for each chat's view in every engine state: the proofs' own subjects, not their views (which count every chat).
    ownSubjects: () => this.identities.subjects("nostr"),
    contactSubjects: linkId => {
      const live = this.links.get(linkId), stored = live?.stored;
      if (!stored?.profile || !stored.identities) return [];
      const mine = participationKeyOf(live!);
      const t = Math.floor(Date.now() / 1000);
      return [...new Set(stored.identities.received.filter(r => r.binding.provider === "nostr" && receivedIdentityStatus(r, stored.pairedPeerKey, mine, t) === "verified").map(r => r.verified.subject))];
    },
    linkIds: () => [...this.links.keys()],
    readContacts: linkId => this.links.get(linkId)?.stored.nostrSocial,
    writeContacts: async (linkId, nostrSocial) => {
      const live = this.links.get(linkId);
      if (!live) return;
      await this.storage.patchLink(linkId, { nostrSocial });
      live.stored = { ...live.stored, nostrSocial };
    },
    setDisplay: async (linkId, subject, display) => {
      const identities = await this.storage.updateIdentities(linkId, l => ({ ...l, received: l.received.map(r => r.binding.provider === "nostr" && r.verified.subject === subject ? { ...r, display } : r) }));
      const live = this.links.get(linkId);
      if (live) live.stored = { ...live.stored, identities };
    },
  });

  /** Public profiles of verified identities, read when their cards are on screen (PUBLIC-PROFILES.md). */
  private readonly publicProfiles = new PublicProfiles({
    enabled: () => this.settings.publicProfiles !== false,
    online: () => this.networkOn,
    fetch: boundedIdentityFetch({ online: () => this.networkOn, fetcher: (...request) => (this.options.identityFetch ?? globalThis.fetch)(...request) }),
    emit: () => this.allChatsChanged(),
    eligible: () => this.profileSubjects(),
    nostrRelays: () => effectiveNostrSettings(this.settings.nostr).relays,
    relayOnly: () => this.settings.relayOnly === true,
    own: () => this.ownProfileSubjects(),
  });

  /** A contact's verified identity's posts and follows, asked when its card is chosen (PUBLIC-PROFILES.md, "Posts and follows"). */
  private readonly publicActivity = new PublicActivity({
    enabled: () => this.settings.publicProfiles !== false,
    online: () => this.networkOn,
    fetch: boundedIdentityFetch({ online: () => this.networkOn, fetcher: (...request) => (this.options.identityFetch ?? globalThis.fetch)(...request) }),
    eligible: () => this.profileSubjects(),
    nostrRelays: () => effectiveNostrSettings(this.settings.nostr).relays,
    own: () => this.ownProfileSubjects(),
    relayOnly: () => this.settings.relayOnly === true,
    contacts: () => this.contactSubjects(),
    ownNostrFollows: () => this.nostrSocial.ownFollows(),
    nostrMuted: (note, author) => this.nostrSocial.hides(note, author),
  });

  /** The profile's own identities with a current proof. */
  private ownProfileSubjects(): ProfileSubject[] {
    const t = Math.floor(Date.now() / 1000);
    return this.identities.views().filter(p => p.expiresAt > t).map(p => ({ provider: p.provider, subject: p.verified.subject }));
  }

  /** What contacts shared that verifies now, with the chat it came in (paired chats only). */
  private contactSubjects(): (ProfileSubject & { linkId: string })[] {
    const t = Math.floor(Date.now() / 1000);
    const out: (ProfileSubject & { linkId: string })[] = [];
    for (const live of this.links.values()) {
      const stored = live.stored;
      if (!stored.profile || !stored.identities || stored.group) continue;
      const mine = participationKeyOf(live);
      for (const r of stored.identities.received)
        if (receivedIdentityStatus(r, stored.pairedPeerKey, mine, t) === "verified") out.push({ provider: r.binding.provider, subject: r.verified.subject, linkId: stored.id });
    }
    return out;
  }

  /** Every identity whose public profile may be shown: the profile's own current proofs, and what contacts shared that verifies now. */
  private profileSubjects(): ProfileSubject[] {
    const t = Math.floor(Date.now() / 1000);
    const out: ProfileSubject[] = this.identities.views().filter(p => p.expiresAt > t).map(p => ({ provider: p.provider, subject: p.verified.subject }));
    for (const c of this.contactSubjects()) out.push({ provider: c.provider, subject: c.subject });
    return out;
  }

  /**
   * Reactions to messages (WISP 400 § Reactions), kept on their rows. `reactionNotes`: each chat's latest, for the
   * chat list. `reactionsSent`: when each reaction was said on this session, per link: a flush says only the new ones, and
   * again those not confirmed after a while.
   */
  private readonly reactionNotes = new Map<string, ReactionNote>();
  /** Each chat's notes shown before the one shown now, oldest first, the latest `REACTION_NOTES_KEPT` of this run. */
  private readonly reactionNotesBefore = new Map<string, ReactionNote[]>();
  /**
   * Chats whose history had no reaction standing when last read whole, none of this run's notes having left
   * `reactionNotesBefore` since: every reaction that stands there is among those notes, so the history has nothing older
   * to say. A contact flipping the chat's only reaction on and off read it whole at each take-back, 90 ms at 20,000
   * messages on the CLI's store, up to 15 times per 10 s that the reaction window takes.
   */
  private readonly reactionNotesWhole = new Set<string>();
  private readonly reactionsSent = new Map<string, Map<number, number>>();
  private readonly reactionPace = new Map<string, ReactionWindow>();
  private readonly reactionTimers = new Map<string, ReturnType<typeof setTimeout>>();
  /** A pin said on the live session and not confirmed yet is said again when this fires, per link. */
  private readonly pinTimers = new Map<string, ReturnType<typeof setTimeout>>();
  /** The WebRTC connections of 1:1 chats, kept (with a budget only) until closed: they count against `peerBudget`. */
  private readonly chatPeers = new Set<RTCPeerConnection>();
  private chatPeer(pc: RTCPeerConnection): RTCPeerConnection {
    if (this.options.peerBudget !== undefined) this.chatPeers.add(pc);
    return pc;
  }
  /** The 1:1 chats' connections not closed yet (`close()` fires no event, so this looks at each). */
  private openChatPeers(): number {
    for (const pc of this.chatPeers) if (pc.connectionState === "closed") this.chatPeers.delete(pc);
    return this.chatPeers.size;
  }
  /**
   * Finds the earliest stored row in a 1:1 chat whose `replyRef` equals `ref` via `StoragePort` secondary indexes
   * (`byLinkWire`, `byLinkFile`, `byLinkPayment`), preserving `(timestamp, id)` ordering without a full-chat scan.
   */
  private async findRowByReplyRef(linkId: string, ref: string, excludeId?: string): Promise<StoredMessage | undefined> {
    const [byWire, byFile, byPay, byPayAlias] = await Promise.all([
      this.storage.findByWireId(linkId, ref),
      this.storage.findByFileId(linkId, GhostlyNode.outgoingFileId(linkId, ref)),
      this.storage.findByPaymentId(linkId, ref),
      this.storage.findByPaymentId(linkId, paymentAlias(ref, linkId)),
    ]);
    const seen = new Set<string>();
    const candidates: StoredMessage[] = [];
    for (const row of [...byWire, ...(byFile ? [byFile] : []), ...(byPay ? [byPay] : []), ...(byPayAlias ? [byPayAlias] : [])]) {
      if (row.id === excludeId || seen.has(row.id) || replyRef(row, false) !== ref) continue;
      seen.add(row.id);
      candidates.push(row);
    }
    candidates.sort((a, b) => a.timestamp - b.timestamp || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
    return candidates[0];
  }

  private clearUnresolvedQuotes(linkId: string): void {
    this.unresolvedQuotes.delete(linkId);
    this.unresolvedQuoteOrder.delete(linkId);
  }

  private appendUnresolvedQuote(linkId: string, ref: string, replyId: string): boolean {
    let order = this.unresolvedQuoteOrder.get(linkId);
    if (!order) this.unresolvedQuoteOrder.set(linkId, (order = new Map()));
    const prevRef = order.get(replyId);
    if (prevRef === ref) return false;
    let byRef = this.unresolvedQuotes.get(linkId);
    if (!byRef) this.unresolvedQuotes.set(linkId, (byRef = new Map()));
    if (prevRef !== undefined) {
      order.delete(replyId);
      const prevSet = byRef.get(prevRef);
      if (prevSet) {
        prevSet.delete(replyId);
        if (!prevSet.size) byRef.delete(prevRef);
      }
    }
    order.set(replyId, ref);
    let ids = byRef.get(ref);
    if (!ids) byRef.set(ref, (ids = new Set()));
    ids.add(replyId);
    while (order.size > UNRESOLVED_QUOTES_MAX) {
      const oldest = order.entries().next().value as [string, string] | undefined;
      if (!oldest) break;
      this.quotesOverflowed.add(linkId);
      const [oldId, oldRef] = oldest;
      order.delete(oldId);
      const oldSet = byRef.get(oldRef);
      if (oldSet) {
        oldSet.delete(oldId);
        if (!oldSet.size) byRef.delete(oldRef);
      }
    }
    return true;
  }

  private deleteUnresolvedQuoteId(linkId: string, replyId: string): boolean {
    const order = this.unresolvedQuoteOrder.get(linkId);
    const ref = order?.get(replyId);
    if (ref === undefined || !order) return false;
    order.delete(replyId);
    const byRef = this.unresolvedQuotes.get(linkId);
    const set = byRef?.get(ref);
    if (set) {
      set.delete(replyId);
      if (!set.size) byRef?.delete(ref);
    }
    if (!order.size) this.clearUnresolvedQuotes(linkId);
    return true;
  }

  private hydrateUnresolvedQuotes(linkId: string, saved?: Record<string, string[]>): void {
    if (!saved) return;
    for (const [ref, list] of Object.entries(saved)) {
      for (const id of list) this.appendUnresolvedQuote(linkId, ref, id);
    }
  }

  private serializeUnresolvedQuotes(linkId: string): Record<string, string[]> | undefined {
    const order = this.unresolvedQuoteOrder.get(linkId);
    if (!order?.size) return undefined;
    const out: Record<string, string[]> = {};
    // Keep at most the newest `UNRESOLVED_QUOTES_MAX` unresolved reply ids, in oldest-to-newest insertion order.
    const entries = order.size > UNRESOLVED_QUOTES_MAX ? [...order.entries()].slice(-UNRESOLVED_QUOTES_MAX) : order;
    for (const [id, ref] of entries) {
      let bucket = out[ref];
      if (!bucket) out[ref] = bucket = [];
      bucket.push(id);
    }
    return Object.keys(out).length ? out : undefined;
  }

  private persistUnresolvedQuotes(linkId: string): void {
    const serialized = this.serializeUnresolvedQuotes(linkId);
    const overflowed = this.quotesOverflowed.has(linkId) ? true : undefined;
    if (linkId.startsWith("group:")) {
      const groupId = linkId.slice("group:".length);
      const group = this.groups.record(groupId);
      if (group) {
        if (serialized) group.unresolvedQuotes = serialized;
        else delete group.unresolvedQuotes;
        if (overflowed) group.unresolvedQuotesOverflowed = true;
        else delete group.unresolvedQuotesOverflowed;
        this.groups.saveGroupLight(groupId);
      }
      return;
    }
    const live = this.links.get(linkId);
    if (!live || live.stored.group) return;
    live.stored = { ...live.stored, unresolvedQuotes: serialized, unresolvedQuotesOverflowed: overflowed };
    void this.writeDeletions(linkId, { unresolvedQuotes: serialized, unresolvedQuotesOverflowed: overflowed }, true).catch(() => {});
  }

  private trackUnresolvedQuote(message: StoredMessage, persist = false): void {
    if (!message.replyTo || message.replyTo.messageId !== undefined) return;
    if (this.appendUnresolvedQuote(message.linkId, message.replyTo.id, message.id) && persist) {
      this.persistUnresolvedQuotes(message.linkId);
    }
  }

  /**
   * The rows of a 1:1 chat a wire id may name besides `peer_`/`me_` and that id: a file of mine is `me_<its time>`, a
   * payment is `me_` or `peer_` and its time, and any other row (such as a contact's files/2 file) is resolved via
   * `StoragePort` secondary indexes (`findRowByReplyRef`) without scanning the chat's history.
   */
  private async rowsNamed(chat: string, id: string): Promise<string[]> {
    const file = await fileStore.get(GhostlyNode.outgoingFileId(chat, id)).catch(() => undefined);
    const payment = this.desk.payment(paymentAlias(id, chat)) ?? this.desk.payment(id);
    const fast = [
      ...(file?.linkId === chat && file.metadata ? [`me_${file.metadata.timestamp}`] : []),
      ...(payment?.linkId === chat ? [`me_${payment.createdAt}`, `peer_${payment.createdAt}`] : []),
    ];
    for (const candidate of fast) {
      const row = await this.storage.getMessage(chat, candidate);
      if (row && replyRef(row, false) === id) return [row.id];
    }
    const indexed = await this.findRowByReplyRef(chat, id);
    return indexed ? [indexed.id] : [];
  }
  private static readonly EMPTY_UNKEYED: Promise<ReadonlyMap<string, string>> = Promise.resolve(new Map());
  private readonly pinsHost: PinsHost = {
    messages: chat => this.storage.getMessages(chat),
    message: (chat, id) => this.storage.getMessage(chat, id),
    rows: (chat, id) => this.rowsNamed(chat, id),
    unkeyed: chat => chat.startsWith("group:") ? undefined : GhostlyNode.EMPTY_UNKEYED,
  };
  private readonly reactions = new Reactions({
    messages: chat => this.storage.getMessages(chat),
    message: (chat, id) => this.storage.getMessage(chat, id),
    rows: (chat, id) => this.rowsNamed(chat, id),
    unkeyed: chat => chat.startsWith("group:") ? undefined : GhostlyNode.EMPTY_UNKEYED,
    patch: (chat, id, change) => this.storage.patchMessage(chat, id, change),
    changed: async (chat, id, note) => {
      const shown = this.reactionNotes.get(chat);
      if (note) {
        // The one shown until now is kept, to show again if this one is taken back.
        if (shown && (shown.message !== note.message || shown.by !== note.by)) {
          const before = [...this.reactionNotesBefore.get(chat) ?? [], shown];
          // The oldest one kept leaves: whether it still stands, only the history says now.
          if (before.length > REACTION_NOTES_KEPT) this.reactionNotesWhole.delete(chat);
          this.reactionNotesBefore.set(chat, before.slice(-REACTION_NOTES_KEPT));
        }
        this.reactionNotes.set(chat, note);
      } else if (shown?.message === id) {
        // A reaction to the message the chat list quotes was taken back: the one before it is shown again, or none.
        const before = await this.reactionNoteNow(chat, shown);
        if (before) this.reactionNotes.set(chat, before);
        else this.reactionNotes.delete(chat);
      }
      await this.messagesChanged(chat, [id]);
      // A group's reaction line is that group's view, a chat's its chat's: a 1:1 reaction built every chat's and group's.
      this.historyChanged(chat);
    },
    // Someone reacted to a message of mine: a quiet notice, never a message's sound or an unread count.
    notify: (chat, key) => this.feedback("reaction", `${chat}:${key}`, chat),
    // A contact's reactions to messages not here yet, on the chat's record before they are confirmed: a stop keeps them.
    keep: async (chat, reactionsWaiting) => {
      const live = this.links.get(chat);
      if (live) live.stored = { ...live.stored, reactionsWaiting };
      await this.storage.patchLink(chat, { reactionsWaiting });
    },
    // A group member's reaction that waited for its window: still a member, as `receiveGroupReaction` asked when it came.
    believed: (chat, by) => {
      const membership = this.membership(chat.slice("group:".length));
      return !!membership?.members.has(by) && by !== membership.me;
    },
    memberKey: chat => {
      const groupId = chat.startsWith("group:") ? chat.slice("group:".length) : undefined;
      return groupId && !this.groups.isCommunityGroup(groupId) ? this.membership(groupId)?.me : undefined;
    },
  });

  /**
   * The chat list's reaction once one to its message was taken back: the same one if it still stands, else the latest
   * shown before it that does, each read from its own row. Only past those is the whole history read for an older one,
   * and not when it had none (`reactionNotesWhole`).
   */
  private async reactionNoteNow(chat: string, shown: ReactionNote): Promise<ReactionNote | undefined> {
    const before = this.reactionNotesBefore.get(chat) ?? [];
    for (let note: ReactionNote | undefined = shown; note; note = before.pop()) {
      const row = note.message ? await this.storage.getMessage(chat, note.message) : undefined;
      const standing = row && noteIfStanding(note, row);
      if (standing) return standing;
    }
    if (this.reactionNotesWhole.has(chat)) return undefined;
    return this.noteFromHistory(chat, await this.storage.getMessages(chat));
  }

  /** The chat's latest reaction in its whole history, read now; none there marks the chat `reactionNotesWhole`. */
  private noteFromHistory(chat: string, history: readonly StoredMessage[]): ReactionNote | undefined {
    const note = latestReaction(history);
    if (note) this.reactionNotesWhole.delete(chat);
    else this.reactionNotesWhole.add(chat);
    return note;
  }

  /** Private groups (WISP 900): sessions, admission on contact chats, and the pairwise edges that carry them. */
  private readonly groups: Groups;
  private makeGroups(): Groups {
    return new Groups({
    sendOnLink: (linkId, frame) => {
      const live = this.links.get(linkId);
      if (!live?.link) throw new Error("You are offline");
      // An edge to someone out of the roster carries the commits up to the one that took them out, and nothing else.
      const { group, groupPeer, groupEntry } = live.stored;
      if (group && groupPeer && !groupEntry && !this.groups.edgeAllows(group, groupPeer, frame)) return;
      if (BLOCKED_GROUP_SENDS.has((frame as { t?: unknown }).t as string) && this.blockedChat(live.stored)) return;
      live.link.sendGroupFrame(frame);
    },
    linkReady: (linkId, version = 1) => !!this.links.get(linkId)?.link?.supportsGroupVersion(version),
    linkHandled: linkId => this.links.get(linkId)?.link?.handled() ?? Promise.resolve(false),
    linkWaiting: linkId => this.links.get(linkId)?.link?.framesWaiting() ?? 0,
    linkOpen: linkId => !!this.links.get(linkId)?.link?.isDataLinkOpen,
    loaded: (groupId, history, partial) => {
      const chat = `group:${groupId}`;
      const group = this.groups.record(groupId);
      if (group?.unresolvedQuotesOverflowed) this.quotesOverflowed.add(chat);
      const wasOverflowed = this.quotesOverflowed.has(chat);
      this.hydrateUnresolvedQuotes(chat, group?.unresolvedQuotes);
      for (const m of history) this.trackUnresolvedQuote(m);
      if (!wasOverflowed && this.quotesOverflowed.has(chat)) this.persistUnresolvedQuotes(chat);
      if (!partial || group?.quotesIndexed) this.quotesIndexed.add(chat);
      const note = partial ? latestReaction(history) : this.noteFromHistory(chat, history);
      if (note) {
        this.reactionNotes.set(chat, note);
        this.reactionNotesWhole.delete(chat);
      }
    },
    myNick: () => this.sharedNick,
    // A copy started from older state sends above the copy it replaced, and manages no group until told to (WISP 06).
    seqFloor: () => this.counterFloor,
    adminWork: (groupId) => !this.limitedMode && !this.groupAdminOff.has(groupId),
    // And only behind a good turn read under 60 seconds old: two active devices would fork the group (WISP 06).
    adminTurn: (_groupId, options) => this.confirmTurn({ within: options?.wait === false ? 0 : GhostlyNode.TURN_CONFIRM_WAIT_MS }),
    // An app with no WebRTC (the Linux Desktop) reaches members over native listeners, a few of them
    // (`groupNativeSlots`): it does not offer to be a private group's hub, which keeps an edge with everyone.
    autoJoins: linkId => !!this.options.autoJoins?.(linkId),
    staysOnline: () => this.options.staysOnline ?? (this.options.platform === "desktop" && typeof RTCPeerConnection !== "undefined"),
    peerRoom: groupId => {
      // With no WebRTC, a group's links are native ones, and all the groups together hold what the transport with
      // most listeners free of 1:1 chats gives them (`groupNativeRoom`): a link needs one.
      const native = Object.keys(this.nativeFactories) as NativeTransport[];
      if (!this.contactRtc() && native.length) {
        let held = 0;
        for (const live of this.links.values()) if (live.stored.group && live.stored.group !== groupId && live.link) held++;
        return Math.max(0, Math.max(...native.map(key => this.groupNativeRoom(key))) - held);
      }
      const budget = this.options.peerBudget;
      if (budget === undefined) return undefined;
      // Every other group's edges and entry sessions that run, one connection each, and the 1:1 chats' on WebRTC: a
      // call finds room only in what is left, so chats count in full here, not in the room kept for calls.
      let held = this.openChatPeers();
      for (const live of this.links.values()) if (live.stored.group && live.stored.group !== groupId && live.link) held++;
      return budget - held;
    },
    contactName: linkId => { const stored = this.links.get(linkId)?.stored; return stored?.label || stored?.peerNick || undefined; },
    edges: groupId => this.groupEdges(groupId),
    entries: groupId => {
      const entries = new Map<string, string>();
      for (const live of this.links.values()) if (live.stored.group === groupId && live.stored.groupPeer && live.stored.groupEntry) entries.set(live.stored.groupPeer, live.stored.id);
      return entries;
    },
    openEntry: (link, role, seedB64, peer) => this.openEntry(link, role, seedB64, peer),
    linkSeen: linkId => { const live = this.links.get(linkId); return otherEndSeen(live?.presence, live?.dataLink); },
    // Its packet is newer than the moment the edge was last up (when this device first read it, so both times are this clock's).
    linkBack: linkId => { const live = this.links.get(linkId); return !!live?.lastSyncAt && !!live.presence?.online && presenceSeenAt(live.presence) > live.lastSyncAt; },
    publish: (identity, records, background, door, back) => this.groupTransport.publish(identity, records, { background, door, back }),
    resolve: async (pubKeyZ32, background, door, back) => (await this.groupTransport.resolve(pubKeyZ32, { background, door, back }))?.records ?? null,
    readHeldBackFor: pubKeyZ32 => this.groupTransport.readHeldBackFor?.(pubKeyZ32),
    expectPeer: linkId => this.links.get(linkId)?.link?.expectPeer(),
    signalIn: (linkId, payload, direct) => !!this.links.get(linkId)?.carried?.accept(payload, direct),
    edgeSignal: linkId => this.links.get(linkId)?.carried?.latest() ?? null,
    openEdge: (state, peer, expectPeer) => this.openEdge(state, peer, expectPeer),
    closeEdge: linkId => this.closeGroupLink(linkId),
    entryDone: linkId => {
      const live = this.links.get(linkId);
      if (!live?.stored.groupEntry) return;
      if (live.dataLink === "open") live.entryDone = true;
      else void this.closeGroupLink(linkId).catch(() => {});
    },
    edgeNick: linkId => this.links.get(linkId)?.presence.nick || undefined,
    storeMessage: (message, live, place) => this.storeNewMessage(message, live, place),
    completeMessage: message => this.completeGroupMessage(message),
    // A row of its own, small: written with no disk sync of its own (the frame is a copy others hold too).
    forgetFrame: async (linkId, id) => { await this.storage.patchMessage(linkId, id, stored => stored.frame ? { frame: undefined } : null, true); },
    keepFrame: async (linkId, id, frame) => { await this.storage.patchMessage(linkId, id, () => ({ frame }), true); },
    placeAgain: (linkId, ids) => this.placeAgain(linkId, ids),
    placeAbove: (linkId, id) => this.placeAbove(linkId, id),
    membersChanged: groupId => this.groupMembersChanged(groupId),
    historyGone: groupId => this.groupHistoryGone(groupId),
    emit: (delayMs, groupId) => groupId === undefined ? this.allGroupsChanged(delayMs) : this.groupChanged(groupId, delayMs),
    // A group file's progress is no chat's nor group's, as a 1:1 file's (`fileProgress`): every view stays as it was.
    transfersChanged: (delayMs = 50) => this.scheduleState(delayMs),
    communityApp: (groupId, sender, frame) => frame.t === COMMUNITY_REACTION_FRAME ? this.receiveGroupReaction(groupId, sender, frame)
      : frame.t === COMMUNITY_EDIT_FRAME ? this.receiveCommunityEdit(groupId, sender, frame)
      : frame.t === COMMUNITY_PIN_FRAME ? this.receiveGroupPin(groupId, sender, readPin(frame))
      : this.communityPay.receiveApp(groupId, sender, frame),
    groupEdit: async (groupId, { sender, ...edit }) => { await this.groupEdits.receive(groupId, sender, edit); },
    groupReaction: (groupId, member, reaction) => this.receiveGroupReaction(groupId, member, reaction),
    groupPin: (groupId, from, { member, pin, frame }) => this.receiveGroupPin(groupId, member, pin, { from, frame }),
    // My edits a member has not heard, to its edge that opened: a private group has no catch-up for them. The group's pin too.
    edgeUp: (groupId, peer) => { void this.groupEdits.resend(groupId, peer).catch(() => {}); this.sendGroupPinFrame(groupId, peer); },
    communityPair: (groupId, sender, payload) => this.communityPay.receivePair(groupId, sender, payload),
    // Files in groups (WISP 503): kept where a chat's are, their bytes over the edges' files/3 (as binary with files/4).
    groupFiles: {
      store: storedGroupFiles,
      transfers: this.transfers,
      brief: id => this.brief(id),
      settings: () => ({ autoDownloads: this.settings.autoDownloads !== false, serveFiles: this.settings.serveFiles !== false }),
      sendFiles: (linkId, frame) => this.links.get(linkId)?.link?.sendFilesFrame(frame) ?? false,
      sendData: (linkId, id, offset, data) => this.links.get(linkId)?.link?.sendFileData(id, offset, data) ?? false,
      writable: linkId => this.links.get(linkId)?.link?.filesWritable(),
      chatsComing: (room: number): number => this.fileDesk.chatsComing(room),
      comingChanged: () => this.fileDesk.comingChanged(),
    },
  }, this.storage);
  }

  /**
   * Payments in community groups (WISP 903 · Group Community § Payments): the desk pays and requests over a link
   * per member that sends through the group, sealed to that member; the group request goes to everyone at once.
   */
  private readonly communityPay: CommunityPay = new CommunityPay({
    membership: groupId => this.groups.isCommunityGroup(groupId) ? this.membership(groupId) : undefined,
    sendApp: (groupId, frame) => this.groups.sendCommunityApp(groupId, frame),
    sendPair: (groupId, to, payload) => this.groups.sendCommunityPair(groupId, to, payload),
    enabled: () => ({}),
    onPaymentRequest: (linkId, request) => this.desk.onPaymentRequest(linkId, request),
    onPaymentAsk: (linkId, ask) => this.desk.onPaymentAsk(linkId, ask),
    onPayment: (linkId, payment) => this.desk.onPayment(linkId, payment),
    onPaymentResult: (linkId, result) => this.desk.onPaymentResult(linkId, result),
    onNote: (groupId, author, frame) => this.groupPayments.receive(groupId, author, frame),
    emit: (groupId) => groupId ? this.groupChanged(groupId) : this.allGroupsChanged(),
  });

  /**
   * Edits in groups (WISP 902 § Edits): mine said to the group at the pace allowed, the members' on their messages.
   * Never a new message: no sound, no unread.
   */
  private readonly groupEdits = new GroupEdits({
    // My removals on their way read as rows of mine with the removal as their edit (`engine/removals.ts`).
    messages: async chat => [...await this.storage.getMessages(chat), ...this.groupRemovalRows(chat)],
    history: async chat => [...await this.edgeOpenHistory(chat), ...this.groupRemovalRows(chat)],
    // A removal of mine first: its row is gone from the store, and a flush reads each one that waits, every time.
    message: async (chat, id) => this.groupRemovalRow(chat, id) ?? await this.storage.getMessage(chat, id),
    patch: async (chat, id, change) => {
      const groupId = chat.slice("group:".length), patched = patchRemoval(this.groups.removals(groupId), id, change, chat);
      if (!patched) return this.storage.patchMessage(chat, id, change);
      await this.groups.setRemovals(groupId, patched.list);
      return patched.row;
    },
    changed: (chat, id) => this.messagesChanged(chat, [id]),
    membership: groupId => {
      const view = this.groups.view(groupId), membership = membershipOf(view);
      return membership && { ...membership, community: this.groups.isCommunityGroup(groupId), admin: !!view?.isAdmin };
    },
    // Removed, say: an edit or a removal is refused with the reason the group shows, as a reaction or a pin is.
    notMember: groupId => this.groups.view(groupId)?.statusReason,
    send: (groupId, edit, to) => this.groups.sendEdit(groupId, edit, to),
    remove: (chat, id) => this.forgetGroupMessage(chat, id),
    removeMine: async (chat, message, removal) => {
      const groupId = chat.slice("group:".length);
      await this.groups.setRemovals(groupId, withRemoval(this.groups.removals(groupId), removal));
      await this.forgetGroupMessage(chat, message.id, message);
    },
    // The group's "@" in the list as it is without the mention, as a removal's (`forgetGroupMessage`): the row stays.
    unmentioned: async (chat, row) => {
      const groupId = chat.slice("group:".length);
      await this.groups.unmark(groupId, row, true);
      this.groupChanged(groupId);
    },
    edge: (groupId, member) => {
      const link = this.links.get(this.memberEdges(groupId).get(member) ?? "")?.link;
      return link?.supportsGroupVersion(1) ? link : undefined;
    },
  });

  /**
   * A group's message deleted for everyone, by its author or by me: gone from this device with its file, and noted so a
   * copy that comes again (a catch-up, a member handing it on) is not stored. The replies here that quote it lose its line.
   */
  private async forgetGroupMessage(chat: string, id: string, row?: StoredMessage): Promise<void> {
    const groupId = chat.slice("group:".length);
    // The group's unread, "@" and place in the list as they were without it: read only for a message
    // that moved one of them (`Groups.movedMarks`), as removals go at the pace of edits.
    const moved = row ?? (this.groups.movedMarks(groupId, id) ? await this.storage.getMessage(chat, id) : undefined);
    await this.groups.removed(groupId, id);
    await this.storage.deleteMessage(chat, id);
    // A payment line of mine (`<link>:me_<time>`, `storeNewMessage`): ecash not taken yet is offered back elsewhere.
    if (id.includes(":me_")) this.awaitingSoon();
    if (moved) await this.groups.unmark(groupId, moved);
    // Its quotes cost no read of the group each (`QuoteSweeps`): a member can post and remove at the pace of edits.
    this.quoteSweeps.add(chat, id, id);
    await this.messagesChanged(chat, [id]);
    // Its group's view alone is built again (its last message, its marks, its pin): a removal built every chat's and group's.
    this.groupChanged(groupId);
  }

  private groupRemovalRows(chat: string): StoredMessage[] {
    return this.groups.removals(chat.slice("group:".length)).map(r => removalRow(chat, r));
  }

  /** The row of one removal of mine in a group, by the message's id: none when it is not one. */
  private groupRemovalRow(chat: string, id: string): StoredMessage | undefined {
    const removal = this.groups.removals(chat.slice("group:".length)).find(r => r.id === id);
    return removal && removalRow(chat, removal);
  }

  /** A community member's edit, signed by them: of their own message, and only while they are a member. */
  private async receiveCommunityEdit(groupId: string, sender: string, frame: Record<string, unknown>): Promise<void> {
    const edit = parseCommunityEdit(frame, sender);
    if (edit) await this.groupEdits.receive(groupId, sender, edit);
  }

  /** My key in an active group, and who is in it. */
  private membership(groupId: string): { me: string; members: ReadonlySet<string> } | undefined {
    return membershipOf(this.groups.view(groupId));
  }

  /** The link payments with `linkId` go over: a chat's or an edge's, or a community member's through the group. */
  private paymentLink(linkId: string) { return this.outsideEdge(linkId) ? null : this.links.get(linkId)?.link ?? this.communityPay.link(linkId); }

  /**
   * Payments in groups (WISP 902 § Payments): the money goes over the edge to one member through the desk, like a
   * chat's; what the group sees of it goes to every member as a `group-pay` note.
   */
  private readonly groupPayments = new GroupPayments({
    payments: () => Object.values(this.desk.views()),
    edgeOf: linkId => {
      const stored = this.links.get(linkId)?.stored, pay = parsePayLink(linkId);
      if (pay?.member) return { groupId: pay.groupId, member: pay.member };
      return stored?.group && stored.groupPeer && !stored.groupEntry ? { groupId: stored.group, member: stored.groupPeer } : undefined;
    },
    // In a community, notes go to everyone at once, through the group.
    edges: groupId => this.groups.isCommunityGroup(groupId) ? new Map([["*", groupLinkId(groupId)]]) : this.memberEdges(groupId),
    membership: groupId => paymentsMembership(this.groups.view(groupId)),
    send: (linkId, frame) => {
      const pay = parsePayLink(linkId);
      if (pay) { void this.groups.sendCommunityApp(pay.groupId, frame as Record<string, unknown>).catch(() => {}); return; }
      const link = this.links.get(linkId)?.link;
      if (!link) throw new Error("You are offline");
      link.sendGroupFrame(frame);
    },
    messages: groupId => this.storage.getMessages(`group:${groupId}`),
    putMessage: async message => {
      // A note is written again as its payment moves on: it keeps the place it took when it first came here, and a
      // member's takes that place as any received row does, never the time the member's clock said.
      const kept = await this.storage.getMessage(message.linkId, message.id);
      await this.storage.putMessage(kept ? { ...message, timestamp: kept.timestamp, ...(kept.sentAt !== undefined && { sentAt: kept.sentAt }) } : this.placed(message));
      await this.messagesChanged(message.linkId, [message.id]);
      this.historyChanged(message.linkId);
    },
    federationNetwork: federation => this.fedimintOf(federation)?.federation(federation)?.network,
  });

  /**
   * Member key → edge link id, for the edges of a group that exist (open or not), whoever is at the other end: an edge
   * outlives its member's place in the roster for a moment, or for as long as it is kept to tell it (`StoredGroup.farewells`).
   * For the group engine alone, which opens and closes them. Whatever is said to the group goes over `memberEdges`.
   */
  private groupEdges(groupId: string): Map<string, string> {
    const edges = new Map<string, string>();
    for (const live of this.links.values()) if (live.stored.group === groupId && live.stored.groupPeer && !live.stored.groupEntry) edges.set(live.stored.groupPeer, live.stored.id);
    return edges;
  }

  /** The edges of a private group to its members as the roster has them now: the only ones the group's traffic goes over. */
  private memberEdges(groupId: string): Map<string, string> {
    const edges = this.groupEdges(groupId);
    for (const key of [...edges.keys()]) if (!this.groups.inRoster(groupId, key)) edges.delete(key);
    return edges;
  }

  /** An edge of a private group to someone its roster no longer has: it says no name and no picture of mine. */
  private quietEdge(stored: StoredLink | undefined): boolean {
    return !!stored && this.meshEdge(stored) && this.groups.outsider(stored.group!, stored.groupPeer!);
  }
  /** Edges that said no name while their other end was out of the roster: the name is said again once it is back in. */
  private readonly quietEdges = new Set<string>();
  /** A group's roster changed: an edge kept to someone now out of it (closed, waiting for them) stops carrying my name. */
  private quietOutsideEdges(groupId: string): void {
    for (const live of this.links.values()) {
      if (live.stored.group !== groupId || !live.link || !this.meshEdge(live.stored)) continue;
      const id = live.stored.id;
      if (this.quietEdge(live.stored)) {
        // One still open closes in a moment (its last commit is on its way): nothing more is said on it, not even this.
        if (!this.quietEdges.has(id) && !live.link.isDataLinkOpen) { this.quietEdges.add(id); live.link.setNick(undefined); }
      } else if (this.quietEdges.delete(id)) live.link.setNick(this.sharedNick);
    }
  }

  /** An edge of a private group whose other end is not in its roster: nothing of the group goes over it but what the group engine says. */
  private outsideEdge(linkId: string): boolean {
    const stored = this.links.get(linkId)?.stored;
    return !!stored && this.meshEdge(stored) && !this.groups.inRoster(stored.group!, stored.groupPeer!);
  }

  constructor(
    private readonly events: NodeEvents,
    private readonly options: NodeOptions = {},
  ) {
    this.storage = options.storage ?? idbStoragePort;
    this.groups = this.makeGroups();
    this.chatSearch = new ChatTextSearch(this.storage);
    // Relays are a setting only where relays are the transport.
    this.relays = options.transport ? null : new RelayTransport();
    this.limitedMode = options.limited === true;
    this.startChecking = options.startCheck !== undefined;
    this.turnGoodAt = options.turnReadAt ?? null;
    // An engine that starts properly uses the transport as it is, as before.
    this.transport = this.limitedMode ? refusingWhileLimited(options.transport ?? this.relays!, () => this.limitedMode) : options.transport ?? this.relays!;
    this.groupTransport = withRequestOptions(this.transport, { group: true });
    this.profilePeek = new ProfilePeek({ transport: this.transport, direct: !!this.transport.configure, online: () => this.networkOn,
      // A CLI profile is always `single` (WISP 06 § Goals and non-goals): no device state database is made for it.
      ...(options.singleDevice ? { runsHere: async () => true } : {}),
      readPath: () => readPathOf(this.relays ? { relays: this.relays.describe().relays } : this.settings, !!this.transport.configure) });
    this.ownPollIntervals = options.pollIntervals ?? RELAY_POLL_INTERVALS;
    this.localFetch = options.localFetch ?? webLocalFetch;
    (this.hold as unknown as { host: { transport: PkarrTransport } }).host.transport = this.transport;
    // A relay that trips or recovers shows in the connection panel's Details.
    this.transport.subscribe?.(() => this.metaChanged());
    this.clockOff = this.transport.onServerTime?.(time => this.clock.server(time.source, time.date, time.sent, time.received));
  }

  /**
   * The Desktop reaches the DHT itself: the relays in Settings are written to, and read from only when the person chose
   * so. With Hide my IP from contacts on, it does not reach the DHT at all: reads and writes go through the relays.
   */
  private configureDirect(): void {
    this.transport.configure?.({ relays: this.settings.relays, readRelays: this.settings.readRelays === true, dhtDirect: this.settings.relayOnly !== true });
  }

  /**
   * How often links read Pkarr. The Desktop that keeps to the relays (Hide my IP from contacts) reads every packet from
   * them, background reads too, so it goes at the relays' pace, not the DHT's: at the DHT's, one waiting invite was 45
   * relay reads a minute, against a browser's 30. Links take it as they start; turning the switch restarts them.
   */
  private get pollIntervals(): PollIntervals {
    return this.transport.configure && this.settings.relayOnly === true ? RELAY_POLL_INTERVALS : this.ownPollIntervals;
  }

  /**
   * What each network's wallets still wait for (see `walletAwaiting`): open requests and invoices, paid invoices not
   * claimed yet, ecash sent and not taken. Read from the Cashu quotes, the Lightning journals and the payments.
   */
  /** What each network's wallets still wait for, and each mint on its own (`mints`, only the mints that wait for something). */
  private async readAwaiting(): Promise<{ networks: Record<WalletNetwork, WalletAwaitingView[]>; mints: Map<string, WalletAwaitingView[]> }> {
    const quotes = await this.wallet.quotes(), payments = this.desk.records(), now = Date.now();
    // A chat is known gone only once the chats are loaded (`transfersRestored`): at a start, every chat is missing for a moment.
    const lost = this.transfersRestored ? await this.sentWithoutLine(payments) : undefined;
    const chatGone = lost && ((paymentId: string) => lost.has(paymentId));
    const out = {} as Record<WalletNetwork, WalletAwaitingView[]>;
    const mints = new Map<string, WalletAwaitingView[]>();
    for (const network of WALLET_NETWORKS) {
      const lightning = this.lightnings[network];
      out[network] = walletAwaiting({ network, mints: this.networkMints(network), quotes, lightningOps: await lightning.list(), lightningSource: lightning.view?.providerId, lightningCard: lightning.receivingId, lightningOwner: (op) => lightning.owner(op), payments, now, chatGone });
      for (const url of this.networkMints(network)) {
        const waits = mintAwaiting(url, { network, quotes, payments, now });
        if (waits.length) mints.set(url, waits);
      }
    }
    return { networks: out, mints };
  }

  /**
   * The ecash sent and not taken yet whose chat line, the bubble with its Take it back, is in no chat the person can
   * open (`WalletAwaitingView.chatGone`): its 1:1 chat deleted, or joined again by the same invite (the same id) without
   * its old history, or its group gone. Asked of the line itself, not of the link it went over: a member's edge closes
   * when they leave the group, and the line stays in the group's history.
   *
   * The line's id is the payment's own (`me_<createdAt>`, as `paymentMessage` reads it first); a member's is filed in
   * the group under the edge's id (`storeNewMessage`). An edge closed since says no more which group it was: every
   * group here is asked, one row each. A community's payment link with no member is no chat: never said gone.
   */
  private async sentWithoutLine(payments: readonly StoredPayment[]): Promise<Set<string>> {
    const lost = new Set<string>();
    const sent = payments.filter(sentUntaken);
    if (!sent.length) return lost;
    let groups: string[] | undefined;
    const everyGroup = () => groups ??= this.groups.views().map((g) => g.id);
    const groupHere = (groupId: string) => !!this.groups.view(groupId);
    // Per chat, the rows to read: their ids and the payment each would carry.
    const asked = new Map<string, Map<string, string[]>>();
    const ask = (chat: string, id: string, paymentId: string) => {
      const ids = asked.get(chat) ?? new Map<string, string[]>();
      asked.set(chat, ids.set(id, [...ids.get(id) ?? [], paymentId]));
    };
    for (const p of sent) {
      const line = `me_${p.createdAt}`, stored = this.links.get(p.linkId)?.stored, pay = parsePayLink(p.linkId);
      if (pay && !pay.member) continue;
      lost.add(p.id);
      if (stored && !stored.group) ask(p.linkId, line, p.id);
      else if (stored?.group && stored.groupPeer && !stored.groupEntry) { if (groupHere(stored.group)) ask(`group:${stored.group}`, `${p.linkId}:${line}`, p.id); }
      else if (pay) { if (groupHere(pay.groupId)) ask(`group:${pay.groupId}`, `${p.linkId}:${line}`, p.id); }
      else if (!stored) for (const groupId of everyGroup()) ask(`group:${groupId}`, `${p.linkId}:${line}`, p.id);
    }
    for (const [chat, ids] of asked) {
      const keys = [...ids.keys()];
      const rows = await this.storage.getMessagesById(chat, keys);
      rows.forEach((row, i) => { for (const paymentId of ids.get(keys[i])!) if (row?.sender === "me" && row.paymentId === paymentId) lost.delete(paymentId); });
    }
    return lost;
  }

  /** A mint as the wallet page shows it, with what it still waits for when it does (asked about before it is removed). */
  private withWaits(mints: readonly MintView[], waits: Map<string, WalletAwaitingView[]>): MintView[] {
    return mints.map(({ awaiting: _, ...mint }) => (waits.has(mint.url) ? { ...mint, awaiting: waits.get(mint.url) } : mint));
  }

  private awaitingTimer?: ReturnType<typeof setTimeout>;
  /** A payment changed (a request made, paid or closed): what the wallets wait for is read again, soon. */
  private awaitingSoon(): void {
    if (this.shuttingDown || !this.walletView.networks) return;
    clearTimeout(this.awaitingTimer);
    this.awaitingTimer = setTimeout(() => void this.readAwaiting().then((awaiting) => {
      const networks = this.walletView.networks;
      if (this.shuttingDown || !networks) return;
      // A new object: the page holds the state it was sent (on the web, this very one) and draws the wallets again only
      // when they differ from it; written into it, nothing would differ.
      const next = { ...networks };
      for (const network of WALLET_NETWORKS) next[network] = { ...networks[network], mints: this.withWaits(networks[network].mints, awaiting.mints), awaiting: awaiting.networks[network] };
      this.walletView = { ...this.walletView, networks: next };
      this.metaChanged();
    }).catch(() => {}), 250);
  }

  /** The wallets' view being made, and the one more run asked for while it is (see `refreshWallet`). */
  private walletRefresh: Promise<void> | undefined;
  private walletRefreshAgain: Promise<void> | undefined;
  /**
   * The wallets' view made again. Every wallet that changes asks for it: a start asked 11 times in its first seconds,
   * each run reading every Cashu proof and every payment review ever made. A run in flight may have read
   * before what the caller changed, so callers meanwhile share one more run after it: each still waits for a view made
   * after it asked.
   */
  private refreshWallet(): Promise<void> {
    if (!this.walletRefresh) {
      const run = this.walletRefresh = this.refreshWalletNow().finally(() => { if (this.walletRefresh === run) this.walletRefresh = undefined; });
      return run;
    }
    return this.walletRefreshAgain ??= this.walletRefresh.catch(() => {}).then(() => { this.walletRefreshAgain = undefined; return this.refreshWallet(); });
  }

  /** While `startWallets` opens the wallets: what they say changed is in the view it makes once they are open. */
  private walletsOpening = false;
  private walletChangeTimer: ReturnType<typeof setTimeout> | undefined;
  /**
   * A wallet says what it shows changed, and nobody waits for the view: the changes said within `WALLET_CHANGE_MS`
   * make one view. Opening, the wallets and their sources say so a dozen times within 150 ms.
   */
  private walletChanged(): void {
    if (this.walletsOpening || this.walletChangeTimer) return;
    this.walletChangeTimer = setTimeout(() => { this.walletChangeTimer = undefined; if (!this.shuttingDown) void this.refreshWallet().catch(() => {}); }, WALLET_CHANGE_MS);
  }

  private async refreshWalletNow(): Promise<void> {
    const networks = {} as Record<WalletNetwork, NetworkWalletsView>;
    let everything: WalletTx[] = [];
    const awaiting = await this.readAwaiting();
    const stored = await this.wallet.readStored();
    for (const network of WALLET_NETWORKS) {
      const view = await this.wallet.view(network, stored);
      everything = everything.concat(view.history);
      // A network's own story: test ecash is not mixed into the story of real money, nor the reverse.
      const history = view.history.filter((tx) => !tx.mint || mintNetwork(tx.mint) === network);
      networks[network] = { mints: this.withWaits(view.mints, awaiting.mints), balance: view.balance, setAside: view.setAside, openSwaps: view.openSwaps, swapsAmount: view.swapsAmount, unconfirmed: view.unconfirmed, history, feesPaid: history.reduce((sum, tx) => sum + tx.fee, 0),
        ark: this.arkWallets[network].view, bark: this.barkWallets[network].view, fedimint: this.fedimintWallets[network].view, spark: this.sparkWallets[network].view,
        usdt: this.usdtWallets[network].view, lightning: this.lightnings[network].view, lightnings: this.lightnings[network].views(), bitcoin: this.bitcoins[network].view, awaiting: awaiting.networks[network] };
    }
    const wallets = this.withHomes(walletInstances(networks));
    // The flat fields are Mainnet's, for a caller from before wallets had their own network; `networks` has both.
    const intents = (await intentRepository.list()).map((saved) => saved.review);
    // A review written past the coordinator (a wallet's backup restores its own) reaches the poll and the sweep from here.
    this.noteOpenReviews(intents);
    this.paymentCoordinator.notePending(intents);
    this.walletView = { ...networks.mainnet, networks, wallets, offers: this.walletOffers(networks, wallets), intents, setup: this.walletSetup.view() };
    this.announcePaymentNetworks(wallets);
    for (const tx of everything) {
      const fresh = !this.walletFeedbackIds.has(tx.id);
      this.walletFeedbackIds.add(tx.id);
      if (this.walletFeedbackReady && fresh && tx.amount > 0 && tx.timestamp >= this.feedbackStartedAt) {
        // Get test coins is a Lightning receipt: ecash in carries a contact's memo, which may read the same.
        if (tx.kind === "lightning-in" || tx.kind === "ecash-in") this.feedback("coin", tx.id, undefined, false, tx.kind === "lightning-in" && tx.note === TEST_COINS_NOTE ? "testcoins" : undefined);
        if (tx.kind === "lightning-out") this.feedback("confirmed", tx.id);
      }
    }
    this.walletFeedbackReady = true;
    await this.observeBackups();
    this.metaChanged();
  }

  /** Whether this profile's settings are read: before that, a reminder saved would write the defaults over them. */
  private backupsLoaded = false;
  /** The backup reminders (shared/backupReminder): what the Mainnet balances change in them, saved when they do. */
  private async observeBackups(): Promise<void> {
    if (this.backupsLoaded) {
      const view = this.walletView;
      const { records, changed } = observeBalances(this.settings.backupReminders ?? {}, mainnetBalances(view.wallets ?? [], view.networks?.mainnet), Date.now());
      if (changed) await this.saveBackups(records);
    }
    this.walletView = { ...this.walletView, backupReminders: this.settings.backupReminders ?? {} };
  }
  private async saveBackups(records: BackupReminders): Promise<void> {
    this.settings = { ...this.settings, backupReminders: records };
    this.walletView = { ...this.walletView, backupReminders: records };
    await this.storage.putSettings(this.settings);
  }
  /** A wallet's phrase shown or its backup file made (once it answered): a copy of it exists, its reminder is over. */
  private async copied<T>(type: WalletType, network: WalletNetwork | undefined, work: () => T | Promise<T>): Promise<T> {
    const result = await work();
    const net = this.net(network);
    if (net === "mainnet" && this.backupsLoaded) {
      await this.saveBackups(markBackedUp(this.settings.backupReminders ?? {}, { kind: "phrase", id: `${type}:${net}` }, Date.now()));
      this.metaChanged();
    }
    return result;
  }

  /** The backup reminder's "Later" on one Mainnet wallet, or a profile backup just made (see `EngineApi`). */
  async walletBackupReminder(params: { event: "later"; wallet: string } | { event: "profile" }): Promise<void> {
    const records = this.settings.backupReminders ?? {}, now = Date.now();
    if (params?.event === "profile") await this.saveBackups(markBackedUp(records, { kind: "profile" }, now));
    else if (params?.event === "later" && typeof params.wallet === "string") {
      const view = this.walletView;
      const held = mainnetBalances(view.wallets ?? [], view.networks?.mainnet).find((b) => b.id === params.wallet);
      if (!held) throw new Error("There is no such Mainnet wallet");
      await this.saveBackups(putOff(records, held.id, held.balance, now));
    } else throw new Error("Unknown backup reminder event");
    this.metaChanged();
  }
  private async pollPaymentStatus():Promise<void> {
    if(this.shuttingDown)return;
    try {
      // The whole store once, when nothing has read it yet; after that, the open reviews alone.
      if(!this.openReviews)this.noteOpenReviews((await intentRepository.list()).map((saved)=>saved.review));
      const open=this.openReviews!;
      this.payAsk.keepOnly(open);
      for(const id of [...open]){
        if(!this.payAsk.due(id,Date.now()))continue;
        const saved=await intentRepository.get(id),review=saved?.review;
        if(!review || !["submitted","unknown"].includes(review.state)){open.delete(id);continue;}
        // Each through its own network's wallet, once that one is open.
        const network=walletNetworkOf(review.network);
        // A Cashu payment at a mint that could not be loaded waits for that mint's next try, its own pace untouched: the
        // failure would be its read's only answer, and its mint is then asked at a pace of its own, whatever is due.
        const prepared=saved!.prepared as CashuPrepared;
        if(review.method==="cashu" && !prepared.abandoned && !prepared.spentElsewhere && !this.wallet.mintDue(prepared.mint,Date.now()))continue;
        if((review.method==="arkade" && !this.arkWallets[network].adapter) || (review.method==="bark" && !this.barkWallets[network].adapter) || (review.method==="spark" && !this.sparkWallets[network].adapter) || (review.method==="usdt" && !this.usdtWallets[network].adapter) || (review.method==="bitcoin" && !this.bitcoins[network].sources.active) || (review.method==="fedimint" && !this.fedimintWallets[network].federation(review.provider)))continue;
        const after=await this.reconcilePayment({id:review.id}).catch(()=>review);
        // Any payment, and a token out and not taken yet: new for its first minute. A swap with no token yet (its mint
        // gave no answer): new while it may still land, so the mint's word that it never did is asked at once after that.
        if(["submitted","unknown"].includes(after.state)){
          const sent=review.submittedAt ?? review.createdAt;
          this.payAsk.missed(id,Date.now(),Date.now()<(review.method==="cashu" && !prepared.token?swapSettledAt(review,prepared):sent+60_000));
        }
      }
    } finally {if(!this.shuttingDown)this.paymentTimer=setTimeout(()=>void this.pollPaymentStatus(),10000);}
  }

  /** The start in progress or done, and whether it succeeded: `leaveLimited` waits for it. */
  private starting: Promise<boolean> | null = null;

  start(): Promise<void> {
    const run = this.startNow();
    this.starting = run.then(() => true, () => false);
    return run;
  }

  private async startNow(): Promise<void> {
    // A copy restored from a backup made before the profile had devices, whose turn could not be read at the restore
    // (WISP 06 § A backup restored where a device set exists): limited mode, before anything here reads or publishes,
    // until a read says whether another device runs the profile. Its mark is in this profile's own settings.
    if (!this.options.singleDevice && !this.limitedMode && (knownDeviceGate()?.state ?? "single") === "single" && isRestoreUnchecked(await this.restoreMark())) {
      this.limitedMode = true;
      this.restoreCheck = "checking";
    }
    // A copy of the profile started from older state (a forced takeover, a restored backup) raises its counters once,
    // before anything here reads them or publishes (WISP 06 § Raised counters).
    await this.raiseCounters();
    // A new profile has nothing stored yet. Its wallets come from the first-run setup (where the app runs it), or from
    // New; no mint is added by itself here.
    const stored = await this.storage.getSettings();
    const fresh = Object.keys(stored).length === 0;
    this.settings = { ...DEFAULT_SETTINGS, ...stored };
    const blocked = blockedKeys(this.settings.blockedContacts);
    if (blocked.length) this.settings.blockedContacts = blocked;
    else delete this.settings.blockedContacts;
    this.armOwnStatusEnd();
    // A profile still on an old default list gets today's defaults: a relay added to them reaches everyone.
    this.settings.relays = currentRelays(this.settings.relays);
    this.relays?.setRelays(this.settings.relays);
    this.configureDirect();
    this.services = await this.storage.getServices();
    this.backupsLoaded = true;
    await this.identities.load();
    this.identities.start();
    await this.did.load();
    // The DID provider refuses this profile's own did:dht as an external identity.
    setOwnDidSource(() => this.did.id);
    // A contact's did:dht is read from this profile's Pkarr relays, as every other Pkarr read.
    setPkarrRelaySource(() => this.settings.relays);
    this.did.start();
    await this.contactLinks.load();
    this.contactLinks.start();
    await this.contactAsks.load();
    this.contactAsks.start();
    await this.nostrSocial.load();
    await this.publicProfiles.load();
    // Limited mode opens no wallet: they start when it is left (`leaveLimited`).
    if (!this.limitedMode) await this.startWallets();

    const links = await this.storage.getLinks();
    this.unshareServicesOfGone(links);
    this.lastRunDeparted = await this.takeDepartedMark();
    if (this.options.deferChats) for (const stored of links) {
      if (!stored.group) this.deferredChats.add(stored.id);
      // A group's edges, not the entry sessions of a join that waits for its admin: those go on as they did.
      else if (!stored.groupEntry) this.deferredGroups.add(stored.group);
    }
    // The chat list waits for the groups, and the groups need none of the chats' histories: only their edges, which
    // have none. 50 chats of 1000 messages read first held the list blank 1.3 s at every start (2.8 s at 4x CPU).
    for (const stored of links) if (stored.group) this.links.set(stored.id, newLiveLink(stored, 0, linkFilesFrom(stored.id, [], [])));
    for (const group of await this.storage.getGroups()) await this.settleHistory(`group:${group.id}`);
    // Groups know their edges from the links above, and may add or drop some before anything dials. Each group's latest
    // reaction is noted from the history its load reads (`loaded`). A run whose groups take and send nothing reads each
    // one's newest message alone: an offline one, and one that leaves their sessions unstarted (`deferGroups`), where
    // only an admission over a contact chat touches one, from its chain and secrets.
    await this.groups.load(this.limitedMode, !!this.options.offline || !!this.options.deferGroups);
    // A mute saved for a group no longer held here (an older version kept one asked after the group ended) goes, or
    // the group would start muted when joined again. Not in limited mode, whose copy stays as it was stored.
    if (!this.limitedMode) await this.dropUnheldGroupMutes();
    this.groupsLoaded = true;
    this.groupsLoadedNow();
    this.emitState();
    for (const stored of links) {
      if (stored.group) continue;
      await this.settleHistory(stored.id);
      // A chat this run leaves unstarted reads its newest row alone: the rest of its history waits for the command to
      // name it (`restoreDeferred`). Each read whole cost a one-shot 0.45 s and 80 MB per 50,000 messages in the profile.
      if (this.deferredChats.has(stored.id)) {
        this.links.set(stored.id, newLiveLink(stored, (await this.storage.getMessagePage(stored.id, { limit: 1 })).messages[0]?.timestamp ?? 0));
        this.chatRestores.set(stored.id, null);
        continue;
      }
      await this.restoreChat(stored);
    }
    this.transfersRestored = true;
    // The chats are known now: ecash sent in one deleted before is offered back on the Wallet page.
    this.awaitingSoon();
    // With the chats loaded, profiles of identities no longer verified can be told apart and dropped.
    this.publicProfiles.start();
    // The chats first, most recently live first, then the group edges (`nativeStartOrder`).
    await this.startLinks(links.map(stored => stored.id), linkId => {
      if (!this.links.get(linkId)?.stored.group) void this.refreshPublicProfiles({ linkId }).catch(() => {});
    });
    if (this.shuttingDown) return;
    this.emitState();
    if (this.networkOn) { this.hold.start(); this.startGroupEntries(); this.prepareSpare(STARTUP_QUIET_MS); this.announceOnline(); }
    if (!this.limitedMode) this.openStartedWallets(fresh);
    // Mini-apps (WISP 1200): the default stores preloaded, and the update check, which asks nothing with no app installed.
    if (this.appsOn && !this.appsWireOnly) void this.appStore.start().catch(() => {});
    // The active device of a device set (WISP 06): its links to the other devices, and its turn record put again. A
    // `single` profile never gets here: the gate read no record for it, and nothing more is asked.
    if (!this.options.singleDevice && this.networkOn && knownDeviceGate()?.state === "active") void this.startDeviceSet().catch(() => {});
    // Started in limited mode while the read at start is out: its answer starts the engine properly, keeps it limited, or stops it.
    if (this.options.startCheck) void this.afterStartCheck(this.options.startCheck);
    // Started in limited mode because no source answered the read at start: it reads again every 30 seconds, and the
    // first good read either starts it properly or stops it (WISP 06 § When a device checks).
    else if (!this.options.singleDevice && this.limitedMode && knownDeviceGate()?.state === "active") this.readTurnWhileLimited();
    // A restored copy whose turn was not read at the restore: read now, then every 30 seconds while limited.
    if (this.restoreCheck === "checking" && this.limitedMode) this.checkRestoredTurn(0);
  }

  /**
   * The chats left unstarted at start (`deferChats`) whose history is not read yet: `null` until the command names one
   * (`restoreDeferred`), then that read.
   */
  private readonly chatRestores = new Map<string, Promise<void> | null>();

  /** A deferred chat's restore (`restoreChat`), read once, before it starts or a command reads it. */
  private restoreDeferred(linkId: string): Promise<void> {
    const restore = this.chatRestores.get(linkId);
    if (restore !== null) return restore ?? Promise.resolve();
    const live = this.links.get(linkId);
    const restoring = live ? this.restoreChat(live.stored) : Promise.resolve();
    this.chatRestores.set(linkId, restoring);
    return restoring;
  }

  /**
   * Hydrates a saved 1:1 chat from a bounded `getMessagePage` window plus `byLinkFile` / `byLinkPayment` indexes rather
   * than scanning old history synchronously: its newest message, file transfers, waiting sends, pending edits, clock
   * samples, latest reaction, and outbox rows within the resend window.
   */
  private async readRecentWindow(linkId: string, sinceTimestamp: number): Promise<{ messages: StoredMessage[]; more: boolean }> {
    const firstPage = await this.storage.getMessagePage(linkId, { limit: CHAT_BOOT_WINDOW });
    let messages = firstPage.messages;
    let more = firstPage.more;
    while (more && messages.length < CHAT_BOOT_MAX_ROWS && messages[0] && messages[0].timestamp > sinceTimestamp) {
      const oldest = messages[0];
      const older = await this.storage.getMessagePage(linkId, {
        limit: CHAT_BOOT_WINDOW,
        before: { timestamp: oldest.timestamp, id: oldest.id },
      });
      messages = [...older.messages, ...messages];
      more = older.more;
    }
    return { messages, more };
  }

  private async restoreChat(stored: StoredLink): Promise<void> {
    const firstPage = await this.storage.getMessagePage(stored.id, { limit: CHAT_BOOT_WINDOW });
    const messages = firstPage.messages;
    const more = firstPage.more;

    const olderOutboxById = new Map<string, StoredMessage>();
    const olderEditsById = new Map<string, StoredMessage>();
    const olderCardsDue = new Set<string>();
    const inTip = new Set(messages.map(m => m.id));

    if (more && !stored.bootIndexed) {
      // One-time paged backfill for upgraded profiles or pre-seeded stores: discovers pending edits, undelivered outbox
      // rows, due cards, and the newest `UNRESOLVED_QUOTES_MAX` unresolved quotes without calling `getMessages`, then
      // marks `bootIndexed: 1` so subsequent boots read only the 256-row tip window plus persisted pending ids.
      const newestUnresolved: StoredMessage[] = [];
      let quotesOverflow = !!stored.unresolvedQuotesOverflowed;
      for (let i = messages.length - 1; i >= 0; i--) {
        const m = messages[i]!;
        if (m.replyTo && m.replyTo.messageId === undefined) {
          if (newestUnresolved.length < UNRESOLVED_QUOTES_MAX) newestUnresolved.push(m);
          else quotesOverflow = true;
        }
      }
      for (
        let cursor = messages[0] ? { timestamp: messages[0].timestamp, id: messages[0].id } : undefined;
        cursor;
      ) {
        const page = await this.storage.getMessagePage(stored.id, { limit: CHAT_BOOT_WINDOW, before: cursor });
        for (let i = page.messages.length - 1; i >= 0; i--) {
          const m = page.messages[i]!;
          if (isOutboxPending(m)) olderOutboxById.set(m.id, m);
          if (m.sender === "me" && m.edit?.pending) olderEditsById.set(m.id, m);
          if (cardDue(m)) olderCardsDue.add(m.id);
          if (m.replyTo && m.replyTo.messageId === undefined) {
            if (newestUnresolved.length < UNRESOLVED_QUOTES_MAX) newestUnresolved.push(m);
            else quotesOverflow = true;
          }
        }
        const oldest = page.messages[0];
        cursor = page.more && oldest ? { timestamp: oldest.timestamp, id: oldest.id } : undefined;
      }
      if (quotesOverflow) this.quotesOverflowed.add(stored.id);
      this.hydrateUnresolvedQuotes(stored.id, stored.unresolvedQuotes);
      for (let i = newestUnresolved.length - 1; i >= 0; i--) this.trackUnresolvedQuote(newestUnresolved[i]!);
      const allPendingEditIds = [
        ...new Set([
          ...(stored.pendingEdits ?? []),
          ...[...olderEditsById.values(), ...messages.filter(m => m.sender === "me" && !!m.edit?.pending)].map(m => m.id),
        ]),
      ].slice(-500);
      const allPendingOutboxIds = [
        ...new Set([
          ...(stored.pendingOutbox ?? []),
          ...[...olderOutboxById.values(), ...messages.filter(isOutboxPending)].map(m => m.id),
        ]),
      ].slice(-5_000);
      const allPendingCardIds = [
        ...new Set([
          ...(stored.pendingCardsDue ?? []),
          ...olderCardsDue,
          ...messages.filter(cardDue).map(m => m.id),
        ]),
      ].slice(-500);
      const pendingEdits = allPendingEditIds.length ? allPendingEditIds : undefined;
      const pendingOutbox = allPendingOutboxIds.length ? allPendingOutboxIds : undefined;
      const pendingCardsDue = allPendingCardIds.length ? allPendingCardIds : undefined;
      const unresolvedQuotes = this.serializeUnresolvedQuotes(stored.id);
      const unresolvedQuotesOverflowed = this.quotesOverflowed.has(stored.id) ? true : undefined;
      stored = { ...stored, bootIndexed: 1, pendingEdits, pendingOutbox, pendingCardsDue, unresolvedQuotes, unresolvedQuotesOverflowed };
      await this.storage.patchLink(stored.id, { bootIndexed: 1, pendingEdits, pendingOutbox, pendingCardsDue, unresolvedQuotes, unresolvedQuotesOverflowed }, true);
    } else {
      if (stored.unresolvedQuotesOverflowed) this.quotesOverflowed.add(stored.id);
      const wasOverflowed = this.quotesOverflowed.has(stored.id);
      this.hydrateUnresolvedQuotes(stored.id, stored.unresolvedQuotes);
      for (const message of messages) this.trackUnresolvedQuote(message);
      if (!wasOverflowed && this.quotesOverflowed.has(stored.id)) {
        stored = { ...stored, unresolvedQuotes: this.serializeUnresolvedQuotes(stored.id), unresolvedQuotesOverflowed: true };
        await this.storage.patchLink(stored.id, { unresolvedQuotes: stored.unresolvedQuotes, unresolvedQuotesOverflowed: true }, true);
      }
      if (more) {
        // Steady-state boot: point-read persisted `pendingOutbox`, `pendingEdits`, and `pendingCardsDue` ids outside the 256-row tip window.
        const missingOutbox = (stored.pendingOutbox ?? []).filter(id => !inTip.has(id));
        const missingEdits = (stored.pendingEdits ?? []).filter(id => !inTip.has(id));
        const missingCards = (stored.pendingCardsDue ?? []).filter(id => !inTip.has(id));
        const lookupIds = [...new Set([...missingOutbox, ...missingEdits, ...missingCards])];
        if (lookupIds.length) {
          const outboxSet = new Set(missingOutbox);
          const editsSet = new Set(missingEdits);
          const cardsSet = new Set(missingCards);
          for (const row of await this.storage.getMessagesById(stored.id, lookupIds)) {
            if (!row) continue;
            if (outboxSet.has(row.id) && isOutboxPending(row)) olderOutboxById.set(row.id, row);
            if (editsSet.has(row.id) && row.sender === "me" && row.edit?.pending) olderEditsById.set(row.id, row);
            if (cardsSet.has(row.id) && cardDue(row)) olderCardsDue.add(row.id);
          }
        }
      }
    }
    this.quotesIndexed.add(stored.id);

    stored = await this.settleJoinLine(stored, messages, more);
    const storedFiles = await fileStore.listForLink(stored.id);
    const fileMessages = more ? await this.storage.getFileMessages(stored.id) : messages.filter(m => m.file);
    // A file whose message still waits for the chat to be live never started: it goes then (`sendWaiting`), as it
    // would have without the restart, and shows no transfer until it does. One that storage took for an away contact
    // (held, or picked up since) was not interrupted either: it is sent, whatever its record says (one kept before its
    // delivery wrote the record says "transferring" for good).
    const notInterrupted = new Set(fileMessages.flatMap(m => m.sender === "me" && m.file && (m.delivery === "waiting" || (m.via === "hold" && (m.delivery === "held" || m.delivery === "delivered"))) ? [m.file.id] : []));
    // A finished one shows no transfer (a file with none reads as finished): a view for each would go into every state.
    for (const file of storedFiles) if (file.transfer && file.transfer.state !== "done" && !file.wire3 && !notInterrupted.has(file.id)) this.transfers.set(file.id,
      file.transfer.state === "transferring" ? { ...file.transfer, state: "failed", error: "Transfer interrupted. Retry when connected." } : file.transfer);
    // files/3 transfers go on where they stopped, once the chat is live again. One that ended before is settled in its
    // message, so the chat connecting reads nothing for it; only a sent one whose receipt never came is looked at then.
    const unreceipted = new Set(fileMessages.flatMap(m => m.sender === "me" && m.file && m.delivery !== "delivered" ? [m.file.id] : []));
    this.fileDesk.restore(stored.id, storedFiles, unreceipted);
    const files = linkFilesFrom(stored.id, storedFiles, fileMessages);
    const newest = messages[messages.length - 1]?.timestamp ?? 0;
    // A chat left unstarted at start keeps its live link: what this run did with it since stays.
    const left = this.links.get(stored.id);
    if (left) {
      Object.assign(left, { stored, lastMessageAt: Math.max(left.lastMessageAt, newest), files });
      this.changedChats?.add(stored.id);
    } else this.links.set(stored.id, newLiveLink(stored, newest, files));
    const pendingPayRows = more
      ? await Promise.all(
          this.desk.records()
            .filter(p => p.linkId === stored.id && p.direction === "out" && p.state === "pending")
            .map(p => this.storage.findByPaymentId(stored.id, p.id, { sender: "me" })),
        )
      : [];
    const waitingIds = new Set<string>([
      ...fileMessages.filter(waitsForLive).map(m => m.id),
      ...[...olderOutboxById.values()].filter(waitsForLive).map(m => m.id),
      ...messages.filter(waitsForLive).map(m => m.id),
      ...pendingPayRows.filter((m): m is StoredMessage => !!m && waitsForLive(m)).map(m => m.id),
    ]);
    // What waits for the live link is known from this read: a session that opens reads no history for it (`sendWaiting`).
    this.links.get(stored.id)!.waitingSends = Promise.resolve(waitingIds);
    // So are the cards due to go again: a session that opens reads no history for them when there are none.
    this.links.get(stored.id)!.cardsDue = Promise.resolve(new Set([...olderCardsDue, ...messages.filter(cardDue).map(m => m.id)]));
    // And my edits and removals on their way: the session that opens first reads those rows alone, not the history again.
    this.editsFor(stored.id).learn([...olderEditsById.values(), ...messages, ...(stored.removals ?? []).map(r => removalRow(stored.id, r))]);
    this.links.get(stored.id)!.pkarrSeenAt = pkarrSeenAt(messages);
    // What the contact's clock was when the chat was last live: its first message of this run is read by it.
    for (const message of messages.slice(-4 * CLOCK_SAMPLES)) this.clockSample(message);
    const note = more ? latestReaction(messages) : this.noteFromHistory(stored.id, messages);
    if (note) {
      this.reactionNotes.set(stored.id, note);
      this.reactionNotesWhole.delete(stored.id);
    }
    // The contact's reactions that waited for their message when the engine stopped wait again (or land, if it did).
    if (stored.reactionsWaiting?.length) {
      const extraTargets = more
        ? (await Promise.all(stored.reactionsWaiting.map(async w => {
            for (const rowId of [`peer_${w.reaction.id}`, `me_${w.reaction.id}`, ...await this.rowsNamed(stored.id, w.reaction.id)]) {
              const row = await this.storage.getMessage(stored.id, rowId);
              if (row && replyRef(row, false) === w.reaction.id) return row;
            }
            return undefined;
          }))).filter((m): m is StoredMessage => !!m)
        : [];
      await this.reactions.restore(stored.id, stored.reactionsWaiting, [...extraTargets, ...messages]);
    }
    if (stored.profile) {
      const recoverRows = olderOutboxById.size
        ? [...olderOutboxById.values(), ...messages].sort(byMessageTimeAndId)
        : messages;
      await this.outboxFor(stored.id).recover(recoverRows);
    }
  }

  // -- a restored copy whose turn could not be read (WISP 06 § A backup restored where a device set exists) ----------

  /** Where the check of a restored copy stands: reading every 30 seconds, or a tombstone found (the person decides). */
  private restoreCheck: "checking" | "removed" | null = null;
  private restoreTimer: ReturnType<typeof setTimeout> | null = null;
  static readonly RESTORE_CHECK_EVERY_MS = 30_000;

  /**
   * Reads the turn at the address of the first device-set secret, from the DID key this copy holds: what the restore
   * could not read. No record: a profile of one device, and limited mode ends. A device active: the copy goes on
   * standby as a restored copy (a device signing key of its own in a free slot), and its screen offers Take over. A
   * tombstone: limited until the person starts it as a profile of its own. No answer: again in 30 seconds.
   */
  private checkRestoredTurn(after = GhostlyNode.RESTORE_CHECK_EVERY_MS): void {
    if (this.restoreTimer) clearTimeout(this.restoreTimer);
    if (this.restoreCheck !== "checking") { this.restoreCheck = "checking"; this.emitState(); }
    this.restoreTimer = setTimeout(() => {
      this.restoreTimer = null;
      void this.readRestoredTurn().catch(() => "wait" as const).then((next) => {
        if (next === "wait" && !this.shuttingDown && this.limitedMode && this.restoreCheck === "checking") this.checkRestoredTurn();
      });
    }, after);
  }

  /** The read of a restored copy's turn in flight: one at a time, so two can never both write its standby record. */
  private restoreReading: Promise<"wait" | "done"> | null = null;

  private readRestoredTurn(): Promise<"wait" | "done"> {
    this.restoreReading ??= this.readRestoredTurnNow().finally(() => { this.restoreReading = null; });
    return this.restoreReading;
  }

  private async readRestoredTurnNow(): Promise<"wait" | "done"> {
    if (this.shuttingDown || !this.limitedMode) return "done";
    const mark = await this.restoreMark();
    // The mark went (another page of this profile settled it): what that page decided holds; read the gate again.
    if (!isRestoreUnchecked(mark)) { this.restoreCheck = null; await this.leaveLimited().catch(() => {}); return "done"; }
    const seed = await this.did.deviceSetSeed();
    const peek = await peekTurn(firstDeviceSetSecret(seed), this.turnNetwork()).catch(() => null);
    if (this.shuttingDown) return "done";
    const check = restoreCheckOf(peek);
    if (check === "wait") return "wait";
    if (check === "single") {
      await this.clearRestoreMark();
      this.restoreCheck = null;
      await this.leaveLimited();
      return "done";
    }
    if (check === "removed") { this.restoreCheck = "removed"; this.emitState(); return "done"; }
    // A device runs the profile: this copy is on standby, as a restore that read the turn would have made it.
    const database = databaseName();
    try {
      const key = await createDeviceSigningKey(database);
      const verifier = await this.handoffVerifier().catch(() => null);
      await enrollDevice(database, "standby", { ...restoredStandby(undefined, seed, peek, key.publicKey, mark.name), signingKey: key.kind, ...(verifier ? { verifier } : {}) });
    } catch (error) { await forgetDevice(database).catch(() => {}); throw error; }
    await this.clearRestoreMark();
    const record = await readDeviceRecord(database).catch(() => null);
    await this.stopReplaced({ ...(record ? viewOf(record) : { state: "standby" as const }), reload: true });
    return "done";
  }

  private async restoreMark(): Promise<unknown> {
    return wrap((await store(STORES.settings, "readonly")).get(RESTORE_UNCHECKED_KEY)).catch(() => null);
  }

  private async clearRestoreMark(): Promise<void> {
    await committed((await store(STORES.settings, "readwrite")).delete(RESTORE_UNCHECKED_KEY));
  }

  /**
   * "Start it as a profile of its own" on a restored copy whose read found a tombstone (WISP 06 § A backup restored where
   * a device set exists, case 4): the person typed the profile's name on the page. The mark goes, and limited mode ends.
   */
  async deviceRestoreStartOwn(): Promise<void> {
    if (this.restoreCheck !== "removed") throw new Error("This copy is not waiting for that choice");
    await this.clearRestoreMark();
    this.restoreCheck = null;
    await this.leaveLimited();
  }

  private limitedTimer: ReturnType<typeof setTimeout> | null = null;

  /**
   * The person turned the network on: an active device of a device set reads the turn before anything is dialled or
   * published (WISP 06 § When a device checks), as it does at start. False: it does not go online now (another device
   * took the turn, or no good read: limited mode, read again every 30 seconds).
   */
  private async turnBeforeOnline(): Promise<boolean> {
    if (this.options.singleDevice || knownDeviceGate()?.state !== "active") return true;
    // Limited while the read is out: what the person does in those seconds (a message, a payment) cannot publish
    // before a good read says this device is still the active one. Cleared below on such a read.
    this.limitedMode = true;
    this.emitState();
    const outcome: { kind: string; restricted?: boolean } | null = await (async () => {
      const keeper = await openTurnKeeper(databaseName(), this.turnNetwork());
      return keeper ? keeper.check(true) : null;
    })().catch(() => null);
    if (outcome?.kind === "gated") {
      const record = await readDeviceRecord(databaseName()).catch(() => null);
      if (record) await this.stopReplaced(viewOf(record));
      return false;
    }
    if (outcome?.kind === "single" || outcome?.kind === "start" || (outcome?.kind === "go-on" && !outcome.restricted)) { this.limitedMode = false; this.noteGoodTurn(); return true; }
    this.readTurnWhileLimited();
    this.emitState();
    return false;
  }

  /**
   * The answer of the read at start (`NodeOptions.startCheck`), once the profile is loaded: another device took the turn,
   * and the engine stops having published nothing (the pages start again into the gate, where its device links run); no
   * good read, and it stays limited, reading every 30 seconds; else it starts properly, as it would have without the wait.
   */
  private async afterStartCheck(check: Promise<StartCheck>): Promise<void> {
    const start = await check.catch((): StartCheck => ({ limited: true }));
    this.startChecking = false;
    if (this.shuttingDown) return;
    if (start.gated) { await this.stopReplaced({ ...start.gated, reload: true, keepUnlocked: true }); return; }
    if (start.limited) { this.emitState(); this.readTurnWhileLimited(); return; }
    // What the limited start kept as it was stored: the files of groups this device no longer has go, as at a full start.
    await this.groups.files?.sweep((await this.storage.getGroups()).map((group) => group.id)).catch(() => {});
    await this.leaveLimited(start.readAt ?? null).catch(() => {});
    if (!this.options.singleDevice && !this.limitedMode && this.networkOn && knownDeviceGate()?.state === "active") void this.startDeviceSet({ justRead: start.readAt !== undefined }).catch(() => {});
  }

  private readTurnWhileLimited(after = 30_000): void {
    if (this.limitedTimer) clearTimeout(this.limitedTimer);
    this.limitedTimer = setTimeout(() => {
      this.limitedTimer = null;
      void (async () => {
        if (this.shuttingDown || !this.limitedMode) return;
        const outcome: { kind: string; restricted?: boolean } | null = await (async () => {
          const keeper = await openTurnKeeper(databaseName(), this.turnNetwork());
          return keeper ? keeper.check(true) : null;
        })().catch(() => null);
        if (this.shuttingDown) return;
        if (outcome?.kind === "gated") {
          const record = await readDeviceRecord(databaseName()).catch(() => null);
          if (record) await this.stopReplaced(viewOf(record));
          return;
        }
        if (outcome && (outcome.kind === "start" || (outcome.kind === "go-on" && !outcome.restricted))) {
          await this.leaveLimited().catch(() => {});
          if (!this.limitedMode && this.networkOn) void this.startDeviceSet({ justRead: true }).catch(() => {});
          return;
        }
        this.readTurnWhileLimited();
      })();
    }, after);
  }

  /** Every wallet's stored state, loaded: the first half of what `start()` does for money. */
  private async startWallets(): Promise<void> {
    // Which wallets are at home on another device (WISP 06 § Wallets that stay home): none of them opens here.
    await this.loadWalletHomes();
    // Every single-writer wallet asks before it opens its SDK, its retries included (WISP 06 § Wallets).
    setSingleWriterGate(() => this.singleWriterTurn());
    // Wallets stored the way they were before each had its own network take their network's key first. Nothing
    // is deleted: see walletNetworks.ts. The report names keys only.
    const migrated = await migrateWalletNetworks();
    if (migrated.moved.length || migrated.unreadable.length) console.info("[wallet] wallets moved to their network's key:", migrated.moved.map((m) => m.key).join(", ") || "none", migrated.unreadable.length ? `; left as they were: ${migrated.unreadable.join(", ")}` : "");
    this.walletsOpening = true;
    try {
      if (!this.options.providers && await hasSavedCustomProviders()) {
        await this.ensureProviders().catch((error: unknown) => console.warn("[wallet] wallet providers did not load:", error));
      }
      for (const network of WALLET_NETWORKS) {
        await this.arkWallets[network].start();
        await this.barkWallets[network].start();
        await this.fedimintWallets[network].start();
        await this.sparkWallets[network].start();
        await this.usdtWallets[network].start();
        await this.lightnings[network].start();
        await this.bitcoins[network].start();
      }
      await this.desk.start();
    } finally { this.walletsOpening = false; }
    await this.refreshWallet();
    this.wallet.start();
    void this.dropStaleReviews();
    this.staleReviewTimer ??= setInterval(() => void this.dropStaleReviews(), 60_000);
    this.stopWatchingAdapters ??= onAdaptersChanged(() => { if (!this.shuttingDown) for (const network of WALLET_NETWORKS) { this.lightnings[network].refreshOffered(); this.bitcoins[network].refreshOffered(); } });
    this.walletsStarted = true;
  }

  /** The wallets that exist, opened, and what was in flight looked at again: the second half. */
  private openStartedWallets(fresh: boolean): void {
    void this.pollPaymentStatus().catch(()=>{});
    for (const network of WALLET_NETWORKS) {
      // The Bitcoin source the person set up, and the token wallet: not single-writer wallets.
      void this.bitcoins[network].ensureReady();
      if (this.options.automaticWallets !== false) void this.usdtWallets[network].ensureReady();
    }
    // A wallet with one writer in the world opens only after a good turn read under 60 seconds old (WISP 06 § Wallets).
    void this.openSingleWriters();
    // A new profile (nothing stored, no wallet, no chat) gets its default Mainnet wallets, in the background.
    void this.startWalletSetup(fresh && !this.walletView.wallets?.length && this.links.size === 0).catch(() => {});
  }

  /**
   * Leaves limited mode after the first good turn read that says this device is the active one (WISP 06 § When a
   * device checks: "the first good one either starts the engine properly or stops the device"). What `start()` left
   * out runs now: the wallets, then every chat, the hold storage and the group entries, as when the person goes online.
   * `readAt`: when that read was made; null when it said nothing of the turn (no device set), which notes no good read.
   */
  async leaveLimited(readAt: number | null = Date.now()): Promise<void> {
    if (!this.limitedMode) return;
    // Called while `start()` still loads the chats, it waits: there is nothing to dial before they are loaded.
    if (!this.starting || !(await this.starting)) throw new Error("The engine did not start");
    if (!this.limitedMode) return;
    this.limitedMode = false;
    // Left on a good read that says this device is the active one.
    if (readAt !== null) this.noteGoodTurn(readAt);
    // A wallet that fails to start must not keep the chats from being dialled: the failure is reported after them.
    let failure: unknown = null;
    try {
      // Wallets that started already (the engine went limited when the person turned the network on) start once.
      if (!this.walletsStarted) {
        await this.startWallets();
        this.openStartedWallets(false);
      }
    } catch (error) { failure = error ?? new Error("The wallets did not start"); }
    if (this.networkOn) {
      await this.startLinks([...this.links.keys()]);
      this.hold.start();
      this.startGroupEntries();
      this.prepareSpare(STARTUP_QUIET_MS);
      this.announceOnline();
      void this.did.publishNow().catch(() => {});
      this.identities.networkBack();
    }
    this.emitState();
    if (failure) throw failure;
  }

  /** The first-run wallet setup, where the app runs it (`NodeOptions.defaultWallets`): begun once, then what is left. */
  private async startWalletSetup(fresh: boolean): Promise<void> {
    const option = this.options.defaultWallets;
    const on = typeof option === "function" ? await option() : option === true;
    if (!on || this.shuttingDown) return;
    await this.walletSetup.begin(fresh);
  }

  /** Wallet page: try again to make a default wallet the first-run setup could not make. */
  async walletSetupRetry({ type }: { type: WalletType }): Promise<void> {
    if (!WALLET_TYPES.includes(type)) throw new Error("Unknown kind of wallet");
    await this.walletSetup.run(type);
  }

  /** Wallet page: the person does not want this default wallet made for them; it is not tried again. */
  async walletSetupDismiss({ type }: { type: WalletType }): Promise<void> {
    if (!WALLET_TYPES.includes(type)) throw new Error("Unknown kind of wallet");
    await this.walletSetup.dismiss(type);
  }

  /** Opens the wallets of a network that exist. None is made here: wallets are made one at a time, with New. */
  private openWallets(network: WalletNetwork) {
    if (this.options.automaticWallets === false) return;
    void this.arkWallets[network].ensureReady();
    void this.barkWallets[network].ensureReady();
    void this.sparkWallets[network].ensureReady();
  }

  /** The single-writer wallets wait for a good turn read (`singleWriterTurn`); the next one opens them. */
  private singleWritersWaiting = false;

  /**
   * Opens the wallets whose SDK database has one writer in the world (Fedimint, Spark and the Breez source, Ark, Bark),
   * once a good turn read under 60 seconds old says this device is the active one. Without one they wait, and the next
   * good read opens them.
   */
  private async openSingleWriters(): Promise<void> {
    if (!(await this.singleWriterTurn())) { this.singleWritersWaiting = true; return; }
    if (this.shuttingDown) return;
    this.singleWritersWaiting = false;
    // Federations joined before: opened (and the notes a contact sent that an interruption left unredeemed, redeemed).
    void Promise.all(WALLET_NETWORKS.map((n) => this.fedimintWallets[n].ensureReady())).then(() => this.desk.resumeFedimint());
    for (const network of WALLET_NETWORKS) {
      // The Lightning sources the person set up (the Cashu mints need no network to connect).
      void this.lightnings[network].recover().then(() => this.lightnings[network].ensureReady());
      this.openWallets(network);
    }
  }

  /** When the last good turn read said this device is the active one (ms); null before one. */
  private turnGoodAt: number | null = null;

  /** A good read said this device is the active one: single-writer wallets that waited for one open now. */
  private noteGoodTurn(at = Date.now()): void {
    this.turnGoodAt = at;
    if (this.singleWritersWaiting && this.walletsStarted && !this.limitedMode) void this.openSingleWriters();
  }

  /**
   * Whether a single-writer wallet may open now (WISP 06 § When a device checks: before opening one, a good read under
   * 60 seconds old). A profile on one device has no turn. Otherwise the last good read counts while it is fresh; else
   * the turn is read now, and a read that says another device took over stops this one.
   */
  private singleWriterTurn(): Promise<boolean> {
    // The wallets wait for the read however long it takes: they open on its answer, and nobody waits on them meanwhile.
    return this.confirmTurn({ within: null });
  }

  /** How long an action that needs a fresh turn read waits for one before it is refused (WISP 06 § When a device checks). */
  static readonly TURN_CONFIRM_WAIT_MS = 15_000;
  /** The turn read in flight for `confirmTurn`: callers at the same moment share it. */
  private turnConfirming: Promise<boolean> | null = null;

  /** Whether this device needs no read now: a profile on one device has no turn, and a good read under 60 seconds old counts. */
  private turnFresh(): boolean {
    if (this.options.singleDevice || knownDeviceGate()?.state !== "active") return true;
    return this.turnGoodAt !== null && Date.now() - this.turnGoodAt <= 60_000;
  }

  /**
   * Whether this device may do what needs a good turn read under 60 seconds old (WISP 06 § When a device checks): open a
   * single-writer wallet, sign a group commit, take door duty. A fresh read counts; else the turn is read now (one read
   * for every caller of the moment), and a read that says another device took over stops this one. The answer waits
   * at most `within` ms (`TURN_CONFIRM_WAIT_MS` by default; no answer by then is no; null: as long as the read takes;
   * 0: not at all). A read still out goes on by itself, and a good one counts for the next ask.
   */
  private async confirmTurn({ within = GhostlyNode.TURN_CONFIRM_WAIT_MS }: { within?: number | null } = {}): Promise<boolean> {
    if (this.turnFresh()) return true;
    if (this.limitedMode || !this.networkOn || this.shuttingDown) return false;
    const reading = this.turnConfirming ??= this.readTurnForAction().finally(() => { this.turnConfirming = null; });
    if (within === null) return reading;
    if (within <= 0) return false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<boolean>((resolve) => { timer = setTimeout(() => resolve(false), within); });
    try { return await Promise.race([reading, late]); } finally { clearTimeout(timer); }
  }

  private async readTurnForAction(): Promise<boolean> {
    const outcome = await (async () => {
      const keeper = await (this.deviceLinks?.turnKeeper() ?? openTurnKeeper(databaseName(), this.turnNetwork()));
      return keeper ? keeper.check(false) : null;
    })().catch(() => null);
    if (outcome?.kind === "gated") {
      const record = await readDeviceRecord(databaseName()).catch(() => null);
      if (record) await this.stopReplaced(viewOf(record));
      return false;
    }
    if (outcome?.kind === "single" || outcome?.kind === "start" || (outcome?.kind === "go-on" && !outcome.restricted)) { this.turnGoodAt = Date.now(); return true; }
    return false;
  }

  // -- wallets at home on another device (WISP 06 § Wallets that stay home) -------------------------------------------

  /** The home marks on this profile's wallet records, by wallet id. */
  private walletHomes: Record<string, WalletHome> = {};
  /** The wallets at home on another device: their home's name, and when their coins expire. */
  private awayWallets = new Map<string, { device: string; key: string; expiresAt?: number }>();

  /**
   * Reads the home marks and says which wallets are away from this device. A profile with no device set has no other
   * device: its marks are ignored, and every wallet is here.
   */
  private async loadWalletHomes(): Promise<void> {
    this.walletHomes = await readWalletHomes().catch(() => ({}));
    const away = new Map<string, { device: string; key: string; expiresAt?: number }>();
    if (!this.options.singleDevice) {
      const record = await readDeviceRecord(databaseName()).catch(() => null);
      const own = record?.ownSlot !== undefined ? record.deviceSet[record.ownSlot]?.key : undefined;
      // A mark that names a device the set no longer lists (a removal that stopped before it cleared the marks): taken off.
      const listed = new Set(record?.deviceSet.flatMap((slot) => (slot ? [slot.key] : [])) ?? []);
      if (record?.state === "active" && own && Object.values(this.walletHomes).some((home) => !listed.has(home.key))) {
        if (await clearWalletHomes((key) => !listed.has(key)).catch(() => false)) this.walletHomes = await readWalletHomes().catch(() => ({}));
      }
      if (record && own) for (const [id, home] of Object.entries(this.walletHomes)) {
        if (home.key === own) continue;
        const device = record.deviceSet.find((slot) => slot?.key === home.key)?.name ?? "";
        away.set(id, { device, key: home.key, ...(home.expiresAt !== undefined ? { expiresAt: home.expiresAt } : {}) });
      }
    }
    this.awayWallets = away;
    setAwayWallets(new Map([...away].map(([id, home]) => [id, home.device])));
  }

  /** The wallets as the deck shows them: one at home on another device says where. */
  private withHomes(wallets: WalletInstanceView[]): WalletInstanceView[] {
    return wallets.map((wallet) => {
      const away = this.awayWallets.get(wallet.id);
      return away ? { ...wallet, home: away } : wallet;
    });
  }

  /**
   * Says goodbye on every live session (`paired-bye`): the contacts end theirs now and watch for this app to come back,
   * instead of noticing a minute later. Synchronous: an app closing may have no time for anything after it.
   * `quitting`: the app quits (not a page that may be reloading), so a contact's call still ringing is declined too.
   */
  depart(options: { quitting?: boolean } = {}): void {
    for (const live of this.links.values()) live.link?.depart(options);
    // For the next start (`lastRunDeparted`). Not waited for: a stop takes longer than this write (its links' leave
    // packets go out first), and a page closing may not have the time anyway; that start then takes the contacts for
    // still holding their sessions, and only looks for their answers less often.
    void store(STORES.settings, "readwrite").then((settings) => committed(settings.put({ at: Date.now() }, DEPARTED_KEY))).catch(() => {});
  }

  /**
   * Whether this app's last run said goodbye (`depart`) as it ended. Not (a crash, a kill): a contact live with it then
   * still holds that session, and answers a resume only once it finds it gone (`GhostLinkOptions.resumeUnannounced`).
   * Read at start, and taken away, so a crash in this run is not taken for a goodbye.
   */
  private lastRunDeparted = true;
  private async takeDepartedMark(): Promise<boolean> {
    try {
      const mark = await wrap((await store(STORES.settings, "readonly")).get(DEPARTED_KEY));
      if (mark === undefined) return false;
      await committed((await store(STORES.settings, "readwrite")).delete(DEPARTED_KEY));
      return true;
    } catch {
      return true;
    }
  }

  /**
   * Tells every peer we are leaving. Best effort: the browser may already be closing. `quiet`: says nothing to anyone
   * (no goodbye, no departure in the links' packets), as a device another device replaced must (WISP 06 § When a
   * device finds itself superseded: "Nothing is said to contacts and nothing more is published"). `quitting`: the app
   * itself quits (the Desktop app, a CLI daemon), not a web page that may be reloading (`depart`).
   */
  async shutdown(options: { quiet?: boolean; quitting?: boolean } = {}): Promise<void> {
    const quiet = options.quiet === true || this.gatedOut;
    this.shuttingDown = true;
    this.stopBegan();
    if (this.limitedTimer) { clearTimeout(this.limitedTimer); this.limitedTimer = null; }
    clearTimeout(this.onlineTimer);
    this.appShelf?.stop();
    // First, before anything that waits: every live contact hears this app is going, and watches for it to come back.
    if (!quiet) this.depart({ quitting: options.quitting === true });
    // Then every link stops, its record too, still before anything that waits: the leave packet is the last thing a link
    // publishes. Stopped last, a daemon's link offered and published again 3 s after its goodbye, while the stop waited
    // for a native listener still starting (#1452).
    const linksStopped = Promise.allSettled([...this.links.values()].map(async (live) => {
      live.carried?.stop();
      await Promise.all([live.link?.stop(!quiet), live.caps?.stop()]);
    }));
    this.directPath.close();
    this.clock.close();
    this.clockOff?.();
    if (this.relayRetry) clearTimeout(this.relayRetry);
    if (this.activeSlotRetry) clearTimeout(this.activeSlotRetry);
    for (const timer of this.resumeTimers.values()) clearTimeout(timer);
    this.resumeTimers.clear();
    this.resumeLine?.clear();
    if(this.paymentTimer)clearTimeout(this.paymentTimer);
    clearTimeout(this.awaitingTimer);
    clearTimeout(this.walletChangeTimer);
    clearInterval(this.staleReviewTimer);
    if (this.spareTimer) clearTimeout(this.spareTimer);
    for (const timer of this.reactionTimers.values()) clearTimeout(timer);
    this.reactionTimers.clear();
    for (const timer of this.pinTimers.values()) clearTimeout(timer);
    this.pinTimers.clear();
    for (const timer of [this.idleTimer, this.ownStatusTimer, ...this.peerStatusTimers.values()]) clearTimeout(timer);
    this.peerStatusTimers.clear();
    this.stopGroupEntries();
    this.stopWatchingAdapters?.();
    void this.enrollment?.cancel().catch(() => {});
    this.enrollment = null;
    const links = this.deviceLinks;
    this.deviceLinks = null;
    if (this.tombstoneTimer) clearInterval(this.tombstoneTimer);
    this.tombstoneTimer = null;
    if (this.activeTurnTimer) clearTimeout(this.activeTurnTimer);
    this.activeTurnTimer = null;
    if (this.restoreTimer) clearTimeout(this.restoreTimer);
    this.restoreTimer = null;
    this.identities.stop();
    const didClosed = this.did.close();
    this.contactLinks.stop();
    this.contactAsks.stop();
    this.nostrSocial.stop();
    this.publicProfiles.stop();
    this.publicActivity.clear();
    for (const queue of this.editQueues.values()) queue.stop();
    for (const restore of this.cardRestores.values()) clearTimeout(restore.timer);
    this.cardRestores.clear();
    this.groupEdits.stop();
    this.reactions.stop();
    this.cardEdits.stop();
    // Files are swept while their session is open (`ChatFiles`): a session the stop leaves open sweeps no more.
    this.fileDesk.stop();
    this.groups.files?.stopSweeps();
    // What is still being written is waited for, side by side: the stop takes as long as the slowest, not their sum.
    await Promise.allSettled([
      linksStopped,
      links?.stop(),
      // The quotes of messages removed within the last seconds: swept now, then the groups' due saves flushed after.
      this.quoteSweeps.stop().then(() => this.groups.flush()),
      // A removed proof's revocation still on its way: a CLI one-shot that removed it would otherwise never publish it.
      this.identities.published(),
      // The same for a listing of the public DID changed within the last 2 s (`ProfileDid.close`).
      didClosed,
      ...WALLET_NETWORKS.flatMap((network) => [this.arkWallets, this.barkWallets, this.fedimintWallets, this.sparkWallets, this.usdtWallets, this.lightnings, this.bitcoins]
        .map((wallets) => wallets[network].stop())),
      // The Cashu wallet too: its polls would otherwise go on writing after the stop.
      this.wallet.stop(),
      this.nativeQueue,
      // An outbox stopping may hand a message to the hold: the hold's writes are waited for after it.
      Promise.allSettled([...this.outboxes.values()].map(outbox => outbox.stop())).then(() => this.hold.stop()),
    ]);
    await Promise.allSettled([...this.deletionTail.values()]);
  }

  /**
   * "Clear all data" (WISP 04), the peer's part. First what can be taken back from the network, best effort and within
   * `CLEAR_WITHDRAW_MS` in all: items held in storage for contacts, the DID (a `deactivated` record), the identity
   * proofs (their revocation records, once more). Then the peer stops, so nothing it holds in memory is written back,
   * and its database keeps only the wallets. The host starts a new peer afterwards (the page reloads).
   */
  async clearProfileData(): Promise<void> {
    const withdraw = Promise.allSettled([this.hold.withdrawAll(), this.did.deactivate(), this.contactLinks.withdraw(), this.identities.revokeAll()]);
    await Promise.race([withdraw, new Promise((resolve) => setTimeout(resolve, CLEAR_WITHDRAW_MS))]);
    await this.shutdown();
    await clearProfileStores();
  }

  // ---------- mini-apps: installed apps, stores and app storage (WISP 1200; `apps.ts`) ----------

  private appShelf?: Apps;
  /** The installed apps and stores, refused while the apps feature is off. */
  private get appStore(): Apps {
    if (!this.appsOn || this.appsWireOnly) throw this.appsOff();
    return this.appShelf ??= new Apps({
      fetch: boundedAppFetch({ fetcher: this.options.appFetch, online: () => this.networkOn }),
      isChat: (scope) => { const stored = this.links.get(scope)?.stored; return !!stored && !stored.group && !!stored.profile && !!stored.pairedPeerKey; },
      online: () => this.networkOn && !this.shuttingDown,
      checked: () => this.events.onAppsChecked?.(),
      ...(this.options.builtInApp && { readBuiltIn: this.options.builtInApp }),
    });
  }
  appList(): Promise<InstalledAppView[]> { return this.appStore.list(); }
  appBuiltIns(): Promise<BuiltInAppOffer[]> { return this.appStore.builtIns(); }
  appStoreList(): Promise<AppStoreSummary[]> { return this.appStore.listStores(); }
  appStorePreview(params: { url: string }): Promise<AppStorePreview> { return this.appStore.previewStore(params); }
  appStoreAdd(params: { url: string; key?: string }): Promise<AppStoreSummary> { return this.appStore.addStore(params); }
  appStoreRemove(params: { key: string }): Promise<void> { return this.appStore.removeStore(params); }
  appStoreRefresh(params: { key?: string } = {}): Promise<AppStoreSummary[]> { return this.appStore.refreshStores(params); }
  appPreview(params: AppSource): Promise<AppPreview> { return this.appStore.preview(params); }
  appInstall(params: { stage?: string; digest: string; grant: string[]; asks?: string[] }): Promise<InstalledAppView> { return this.appStore.install(params); }
  /** Installs a waiting update; the pages are told, so another tab's screen drops its Update. */
  async appUpdateAccept(params: { ref: string; sequence?: number; added?: string[] }): Promise<InstalledAppView> {
    const view = await this.appStore.acceptUpdate(params);
    this.events.onAppsChecked?.();
    return view;
  }
  appCheckUpdates(): Promise<AppCheckResult[]> { return this.appStore.checkUpdates(); }
  /** Uninstalls an app. One running then is closed in every chat (the contact hears `close`), and the pages are told, to stop its frames. */
  async appUninstall(params: { ref: string }): Promise<void> {
    await this.appStore.uninstall(params);
    this.appsCloseOf(params.ref);
    this.events.onAppsChecked?.();
  }
  appRunCheck(params: { ref: string }): Promise<AppRunStatus> { return this.appStore.runCheck(params); }
  appFetchFiles(params: { ref: string }): Promise<AppRunStatus> { return this.appStore.fetchFiles(params); }
  appEntry(params: { ref: string; runAnyway?: boolean }): Promise<AppRunEntry> { return this.appStore.entry(params); }
  appFile(params: { ref: string; path: string; digest?: string }): Promise<Uint8Array> { return this.appStore.file(params); }
  appFileAt(params: { ref: string; path: string; digest?: string }): Promise<AppFileAt | null> { return this.appStore.fileAt(params); }
  appStorageGet(params: { ref: string; scope: string; key: string; digest?: string }): Promise<{ value: import("@ghostly/core").JsonValue } | null> { return this.appStore.storageGet(params); }
  appStorageSet(params: { ref: string; scope: string; key: string; value: unknown; digest?: string }): Promise<void> { return this.appStore.storageSet(params); }
  appStorageDelete(params: { ref: string; scope: string; key: string; digest?: string }): Promise<void> { return this.appStore.storageDelete(params); }
  appStorageKeys(params: { ref: string; scope: string; digest?: string }): Promise<string[]> { return this.appStore.storageKeys(params); }
  appDataExport(params: { ref: string }): Promise<AppDataExport[]> { return this.appStore.exportData(params); }
  appDataExportText(params: { ref: string }): Promise<AppDataExportText[]> { return this.appStore.exportDataText(params); }

  /** The settings `getState` gives, without the view of every chat it builds (a host reading one setting). */
  getSettings(): Settings { return this.settings; }
  /** One chat's view as `getState().links` has it (none for a group's edge), without building every chat's. */
  chatView(linkId: string): LinkView | undefined {
    const live = this.links.get(linkId);
    return live && !live.stored.group ? this.viewOf(live) : undefined;
  }

  /** Every chat's view built again: what a caller reads may follow a change no state was asked for. */
  getState(): EngineState {
    this.changedChats = null;
    this.groupViews = null;
    return this.pushedState();
  }

  /**
   * Each chat's view as the last state had it, by its live link (a chat made again is built again), and the chats
   * changed since (`chatChanged`; null: unknown which, all). A state then costs the chats that changed, not every chat.
   */
  private readonly chatViews = new WeakMap<LiveLink, LinkView>();
  private changedChats: Set<string> | null = null;
  /**
   * Each group's view as the last state had it, with the community members payments go to there, in the list's order;
   * and the groups changed since (`groupChanged`). A state whose changes named only chats and groups (a message, a
   * member typing, an edge's change) builds the views of the groups they named again, and keeps every other group's.
   * Dropped by a contact's new name (`contactNamed`: a group's invitation shows it).
   */
  private groupViews: { byId: Map<string, { view: GroupView; pay: LinkView[] }>; groups: GroupView[]; pay: LinkView[] } | null = null;
  private changedGroups = new Set<string>();

  /** The state `emitState` sends: the views of the chats and groups no change named since the last are the same objects. */
  private pushedState(): EngineState {
    const changed = this.changedChats;
    let again: Set<string> | null = this.groupViews ? this.changedGroups : null;
    this.changedChats = new Set();
    this.changedGroups = new Set();
    const viewOf = (live: LiveLink) => {
      let view = changed && !changed.has(live.stored.id) ? this.chatViews.get(live) : undefined;
      if (!view) this.chatViews.set(live, view = this.viewOf(live));
      return view;
    };
    // A group's edge named: its group is built again. A chat gone since: all of them.
    if (again && changed) for (const id of changed) {
      const stored = this.links.get(id)?.stored;
      if (!stored) { again = null; break; }
      if (stored.group) again.add(stored.group);
    }
    if (!again || !this.groupViews) {
      // Every member of every group walked again: 0.7 ms per state at 4 communities of 256, 6x a state's 200 chats.
      const groups = this.groups.views();
      const edges = this.edgesByMember(), wakeTokens = this.wakeTokensByGroup();
      this.groupViews = GhostlyNode.listedGroups(new Map(groups.map(group => [group.id, { view: this.groupStateView(group, edges, wakeTokens), pay: this.communityPayViews([group]) }])));
    } else if (again.size) {
      const { byId } = this.groupViews;
      for (const id of again) {
        const group = this.groups.view(id);
        if (group) byId.set(id, { view: this.groupStateView(group, this.edgesByMember(id), this.wakeTokensByGroup(id)), pay: this.communityPayViews([group]) });
        else byId.delete(id);
      }
      this.groupViews = GhostlyNode.listedGroups(byId, true);
    }
    const { groups, pay } = this.groupViews;
    return {
      settings: this.settings,
      ...(this.limitedMode && { limited: true as const }),
      ...(this.limitedMode && this.restoreCheck && { restoreCheck: this.restoreCheck }),
      ...(this.limitedMode && this.startChecking && { startCheck: true as const }),
      ...(wakeOwnerOf(this.settings.wake, this.ownDeviceKey) && { wakeOwner: wakeOwnerOf(this.settings.wake, this.ownDeviceKey) }),
      ...(this.pushRelayRefusal && this.pushRelayRefusal.url === this.settings.pushRelay && { pushRelayRefused: this.pushRelayRefusal }),
      transport: {
        ...this.transport.describe(), ...(this.options.irohWeb || this.ownIrohRelays ? { iroh: { relays: this.irohRelays, defaults: [...DEFAULT_IROH_RELAYS] } } : {}),
        ...(this.transport.configure && { direct: true }), ...(this.transport.discovery && { discovery: this.transport.discovery() }),
        ...(!this.contactRtc() && { webrtc: false as const }),
        ...(this.directPath.blocked && { directBlocked: true as const }),
        ...(this.clock.offset !== null && { clockOffMs: this.clock.offset }),
        // A group's link goes over WebRTC, or a native transport where one side has none (WISP 902 § Transports).
        ...(!this.contactRtc() && !Object.keys(this.nativeFactories).length && { groupLinks: false as const }),
      },
      // Group edges are links the engine runs, not chats anyone sees.
      links: [...this.links.values()].filter((live) => !live.stored.group).map(viewOf).sort((a, b) => b.createdAt - a.createdAt),
      services: this.services
        .map((s) => ({ ...s, requests: this.requestCounts.get(s.id) ?? 0 }))
        .sort((a, b) => a.createdAt - b.createdAt),
      transfers: Object.fromEntries(this.transfers),
      transfersRestored: this.transfersRestored,
      ...(this.groupsLoaded && { groupsLoaded: true as const }),
      wallet: this.walletView,
      payments: this.desk.views(),
      identityProofs: this.identities.views(),
      did: this.did.view(),
      contactLink: this.contactLinks.view(),
      contactRequests: this.contactLinks.requests(),
      contactAsks: this.contactAsks.views(),
      nostr: this.nostrSocial.state(),
      edges: [...[...this.links.values()].filter(live => live.stored.group && !live.stored.groupEntry).map(viewOf), ...pay],
      groups,
    };
  }

  /** The groups' views as a state lists them; `sort`: in `Groups.views`' order again (the latest message first). */
  private static listedGroups(byId: Map<string, { view: GroupView; pay: LinkView[] }>, sort = false): NonNullable<GhostlyNode["groupViews"]> {
    const listed = [...byId.values()];
    if (sort) listed.sort((a, b) => Math.max(b.view.lastMessageAt, b.view.createdAt) - Math.max(a.view.lastMessageAt, a.view.createdAt));
    return { byId, groups: listed.map(group => group.view), pay: listed.flatMap(group => group.pay) };
  }

  /**
   * One group's view as `getState().groups` has it (its members' edges too), without building every chat's: a bot names
   * a group by the id its events give, and the whole state was built twice per group send (23 ms at 2,000 chats).
   */
  groupView(groupId: string): GroupView | undefined {
    const group = this.groups.view(groupId);
    return group && this.groupStateView(group, this.edgesByMember(groupId), this.wakeTokensByGroup(groupId));
  }

  /** A group's view with what the engine adds to it: its members' edges, its admin switch, wake-up tokens, last reaction. */
  private groupStateView(group: GroupView, edges: Map<string, Map<string, LiveLink>>, wakeTokens: Map<string, string[]>): GroupView {
    return { ...group, ...(this.groupAdminOff.has(group.id) && { adminOff: true as const }), ...(this.reactionNotes.has(`group:${group.id}`) && { lastReaction: this.reactionNotes.get(`group:${group.id}`) }), ...this.groupWakeView(group, wakeTokens), members: group.members.map(member => {
      const edge = member.me ? undefined : this.edgeView(group.id, member.key, edges);
      return edge ? { ...member, edge } : member;
    }) };
  }

  /** A private group's wake-up tokens (the push worker's table) and its mute, as its edges have them. */
  private groupWakeView(group: GroupView, wakeTokens = this.wakeTokensByGroup(group.id)): Pick<GroupView, "wakeTokens" | "wakeMuted"> {
    if (group.profile !== "mesh") return {};
    const tokens = wakeTokens.get(group.id) ?? [];
    return { ...(tokens.length && { wakeTokens: tokens }), ...(this.settings.wakeMutedGroups?.includes(group.id) && { wakeMuted: true }) };
  }

  /**
   * Each private group's wake-up tokens, as its edges hold them (of group `only`, when given), with wake-up push on. In
   * one walk of the links: a walk per group made each state cost groups × links (+1 ms per state at 30 groups of 31 and
   * 2,000 chats, 74% more).
   */
  private wakeTokensByGroup(only?: string): Map<string, string[]> {
    const tokens = new Map<string, string[]>();
    if (!this.settings.wake) return tokens;
    for (const live of this.links.values()) {
      const { group, wakeToken } = live.stored;
      if (!group || !wakeToken || (only !== undefined && group !== only) || !this.meshEdge(live.stored)) continue;
      const list = tokens.get(group);
      if (list) list.push(wakeToken); else tokens.set(group, [wakeToken]);
    }
    return tokens;
  }

  /** Per community, the members a payment here names, as read from one copy of the payments (`PaymentDesk.views`). */
  private communityPaid?: { of: object; members: Map<string, Set<string>> };

  private communityPaidMembers(payments = this.desk.views()): Map<string, Set<string>> {
    // Read from the payments once per change of them, not once per state; a community whose paid members changed rebuilds.
    if (this.communityPaid?.of === payments) return this.communityPaid.members;
    const prev = this.communityPaid?.members;
    const members = new Map<string, Set<string>>();
    for (const p of Object.values(payments)) {
      const at = parsePayLink(p.linkId);
      if (at?.member) { const set = members.get(at.groupId) ?? new Set<string>(); set.add(at.member); members.set(at.groupId, set); }
    }
    this.communityPaid = { of: payments, members };
    if (prev) {
      for (const id of new Set([...prev.keys(), ...members.keys()])) {
        const a = prev.get(id), b = members.get(id);
        if ((a?.size ?? 0) !== (b?.size ?? 0) || (a && [...a].some(m => !b?.has(m)))) this.changedGroups.add(id);
      }
    } else for (const id of members.keys()) this.changedGroups.add(id);
    return members;
  }

  /** Community members payments go to (or came from), as links the payment bubbles and the composer look up by key. */
  private communityPayViews(groups: GroupView[]): LinkView[] {
    const withPayments = this.communityPaidMembers();
    return groups.filter(g => g.profile === "community" && g.status === "active" && g.myKey)
      .flatMap(g => this.communityPay.views(g.id, g.myKey!, g.members.map(m => m.key), withPayments.get(g.id) ?? new Set()));
  }

  /** The payment composer opened on a member of a community: ask what they take, if they did not say lately. */
  async groupPaymentHello({ groupId, member }: { groupId: string; member: string }): Promise<void> {
    if (!this.groups.isCommunityGroup(groupId) || !this.membership(groupId)?.members.has(member)) return;
    await this.communityPay.hello(groupId, member).catch(() => {});
  }

  /**
   * The groups' edges by group, then member: one pass over the links per state, not one per member of every group
   * (communities' members, who have no edge, included).
   */
  private edgesByMember(only?: string): Map<string, Map<string, LiveLink>> {
    const edges = new Map<string, Map<string, LiveLink>>();
    for (const live of this.links.values()) {
      const { group, groupPeer, groupEntry } = live.stored;
      if (!group || !groupPeer || groupEntry || (only !== undefined && group !== only)) continue;
      const members = edges.get(group) ?? new Map<string, LiveLink>();
      if (!members.has(groupPeer)) members.set(groupPeer, live);
      edges.set(group, members);
    }
    return edges;
  }

  /** The edge of a group toward one member, as the group page shows it: what carries it and when the member was last heard. */
  private edgeView(groupId: string, member: string, edges = this.edgesByMember()): GroupEdgeView | undefined {
    const live = edges.get(groupId)?.get(member);
    return live && edgeView(live, Date.now(), this.groupNativeWaiting.has(live.stored.id));
  }

  /** A chat's or a group's history, as a page gets it (`withoutFrame`). */
  async getMessages(linkId: string): Promise<StoredMessage[]> {
    return (await (this?.storage ?? idbStoragePort).getMessages(linkId)).map(withoutFrame);
  }

  /** A chat's or a group's (`group:<id>`) messages that carry a file, by time: read without the rest of its history. */
  async fileMessages(linkId: string): Promise<StoredMessage[]> {
    return (await (this?.storage ?? idbStoragePort).getFileMessages(linkId)).map(withoutFrame);
  }

  /**
   * The 1:1 chats among `linkIds` with a message whose text holds `query`, whatever the case and the accents: the chat
   * list's search, read here so a page that holds each chat's newest page only is not sent every whole history for it.
   */
  async chatsFound(params: { query: string; linkIds: string[] }): Promise<string[]> {
    if (typeof params?.query !== "string") throw new Error("query: the text to search for");
    if (!Array.isArray(params.linkIds)) throw new Error("linkIds: the ids of the chats to search");
    const chats = params.linkIds.filter(linkId => { const link = this.links.get(linkId); return !!link && !link.stored.group; });
    return this.chatSearch.found(chats, params.query);
  }

  /**
   * Bounded, cursor-paginated message search delegating to `StoragePort.searchMessages` (`byLinkTime` cursor on IDB or
   * native FTS5 on SQLite runtimes) without loading full chat histories.
   */
  async searchMessages(params: {
    query: string;
    linkId?: string;
    linkIds?: readonly string[];
    limit?: number;
    cursor?: MessageSearchCursor;
    maxScan?: number;
  }): Promise<MessageSearchPage> {
    if (typeof params?.query !== "string") throw new Error("query: the text to search for");
    const limit = params.limit ?? 50;
    if (!Number.isSafeInteger(limit) || limit < 1) throw new Error("limit: a whole number of messages, at least 1");
    const page = await (this?.storage ?? idbStoragePort).searchMessages(params.query, {
      ...(params.linkId !== undefined && { linkId: params.linkId }),
      ...(params.linkIds !== undefined && { linkIds: params.linkIds }),
      limit,
      ...(params.cursor !== undefined && { cursor: params.cursor }),
      ...(params.maxScan !== undefined && { maxScan: params.maxScan }),
    });
    return { ...page, messages: page.messages.map(withoutFrame) };
  }

  /** The ids of the messages deleted in a chat (`deletedIds`, the newest `MAX_DELETED_IDS`): a whole history goes with them. */
  deletedIdsOf(linkId: string): string[] {
    return this.links.get(linkId)?.stored.deletedIds ?? [];
  }

  /** One message of a chat, read by its id: the whole history costs a read of every row. */
  async getMessage(linkId: string, id: string): Promise<StoredMessage | undefined> {
    const message = await (this?.storage ?? idbStoragePort).getMessage(linkId, id);
    return message && withoutFrame(message);
  }

  /**
   * A 1:1 chat's messages whose wire id (`StoredMessage.wireId`) is `wireId`, by `(timestamp, id)`, via `byLinkWire`.
   * A group's rows carry none (its message id is the same for every member): none.
   */
  async messagesByWireId(linkId: string, wireId: string): Promise<StoredMessage[]> {
    if (linkId.startsWith("group:")) return [];
    const live = this?.links?.get(linkId);
    if (live?.stored.group) return [];
    const rows = await (this?.storage ?? idbStoragePort).findByWireId(linkId, wireId);
    return rows.map(withoutFrame);
  }

  /**
   * A page of a chat's or a group's history: the newest `limit` (before `before`), or with `after` the oldest `limit`
   * after it (and before `before`). Each bound is a time or a message's place; only the page's rows are read.
   */
  async messagePage(asked: { linkId: string; limit?: number; before?: string | number; after?: string | number }): Promise<MessagePage> {
    const page = await this.storedPage(asked);
    return { ...page, messages: page.messages.map(withoutFrame) };
  }
  private async storedPage({ linkId, limit = 50, before, after }: { linkId: string; limit?: number; before?: string | number; after?: string | number }): Promise<MessagePage> {
    if (!Number.isSafeInteger(limit) || limit < 1) throw new Error("limit: a whole number of messages, at least 1");
    const port = this?.storage ?? idbStoragePort;
    const end = before === undefined ? undefined : await this.pagePlace(linkId, before, "before");
    if (after === undefined) return port.getMessagePage(linkId, { limit, before: end });
    return port.getMessagePageAfter(linkId, { limit, before: end, after: await this.pagePlace(linkId, after, "after") });
  }
  /** A page's bound: a time, or the place of a message of the chat. */
  private async pagePlace(linkId: string, bound: string | number, side: "before" | "after"): Promise<{ timestamp: number; id?: string }> {
    if (typeof bound === "number") {
      if (Number.isNaN(bound)) throw new Error(`${side}: a time or a message id`);
      return { timestamp: bound };
    }
    const from = await (this?.storage ?? idbStoragePort).getMessage(linkId, bound);
    if (!from) throw new Error(`No message ${bound}`);
    return from;
  }

  /** Saves a message on this device, or unsaves it (`engine/saved.ts`): nothing is sent. */
  saveMessage(params: { linkId: string; messageId: string; remove?: boolean }): Promise<{ error: string | null; removed?: boolean }> {
    return this.saved.save(params);
  }

  /** This profile's saved messages, the last saved first, each as it is now. */
  savedMessages(): Promise<SavedMessage[]> {
    return this.saved.list();
  }

  async statusCardIndex(): Promise<CardIndexRow[]> {
    const rows: CardIndexRow[] = [];
    for (const m of await (this?.storage ?? idbStoragePort).getCardMessages()) {
      if (m.card?.kind !== "task" && m.card?.kind !== "routine" && m.card?.kind !== "usage") continue;
      rows.push({ linkId: m.linkId, id: m.id, card: m.card, sender: m.sender, ...(m.member && { member: m.member }), timestamp: m.timestamp, ...(m.edit && { editedAt: m.edit.at }) });
    }
    return rows;
  }

  // -- links ---------------------------------------------------------------

  async createLink(): Promise<{ linkId: string; inviteCode: string }> {
    const { mine, inviteCode } = this.takeInvite();
    return { linkId: await this.addLink(mine, inviteCode), inviteCode };
  }

  /**
   * The next chat's keys, made and warmed ahead of time. The first packet under a key nobody has heard of
   * takes the network seconds (the DHT's iterative lookup before the store, on the relays' side too, and
   * a relay refuses to replace a packet it is still putting); a packet under a key it knows lands in
   * under a second. So the engine keeps one invite ready with both its keys warmed with empty packets
   * (`emptyLinkRecords`), and makes the next one the moment this one is taken (warmed a little later,
   * `SPARE_INVITE_WARM_AFTER_TAKE_MS`).
   */
  takeInvite(): { mine: LinkParams; inviteCode: string } {
    // A spare warmed seconds ago is worse than fresh keys: the network is still putting its first packet,
    // and a second one under the key meanwhile is refused by relays and DHT alike (for ~4 s). One not warmed yet is
    // fresh keys like any others.
    const now = Date.now(), warmedAt = this.spare?.warmedAt;
    const spare = this.spare && (warmedAt === undefined || (now - warmedAt >= SPARE_INVITE_MIN_AGE_MS && now - this.spare.madeAt < SPARE_INVITE_MAX_AGE_MS)) ? this.spare : this.makeSpare();
    if (spare === this.spare) { this.spare = null; this.prepareSpare(SPARE_INVITE_WARM_AFTER_TAKE_MS); }
    return { mine: spare.mine, inviteCode: spare.inviteCode };
  }

  /**
   * Warms a key with an empty packet (`emptyLinkRecords`), dated `WARM_DATED_BACK_MS` before this clock. One of the two
   * keys an invite warms is the contact's: its own first packet has to be the later one, or the relays and the DHT keep
   * this empty one in its place. Dated by this clock, it was later than the first packets of every contact whose clock
   * runs behind this one: a joiner two minutes behind stayed unseen for two minutes, one an hour behind for an hour.
   */
  private warmKey(identity: Identity): void {
    const records = emptyLinkRecords();
    const put = this.transport.publishPayload
      ? this.transport.publishPayload(identity.pubKeyZ32, createRelayPayload(identity, records, BigInt(Date.now() - WARM_DATED_BACK_MS) * 1000n))
      : this.transport.publish(identity, records);
    void put.catch(() => {});
  }

  private makeSpare(): SpareInvite {
    // A ghostly1 invite (WISP 801): `mine` keeps the participation seed whose public key the code carries.
    const { mine, invite, inviteCode } = createChatInvite();
    return { mine, inviteKey: identityFromSeedB64(invite.seedB64), inviteCode, madeAt: Date.now() };
  }

  /**
   * One invite warmed and waiting (`after` ms from now), warmed again every so often while it waits (the relays forget).
   * Once too old for `takeInvite` to hand out, it is replaced by a new one, warmed at once: warming it on would spend
   * two puts every few minutes on keys nobody will use, and leave the next invite on cold keys. The timer set for its age
   * says so (`aged`): Node times it from the loop's cached clock, so it often fires a few ms before the age by `Date.now()`.
   */
  private prepareSpare(after = 0, aged = false): void {
    if (this.shuttingDown || !this.networkOn) return;
    if (this.spare && after === 0 && (aged || Date.now() - this.spare.madeAt >= SPARE_INVITE_MAX_AGE_MS)) {
      // Replaced unused, its two keys are nobody's: the transport forgets what it kept for them (one taken is a chat's,
      // `takeInvite`, and never gets here). Kept, they added 8 keys an hour to an idle daemon's relay bookkeeping.
      const keys = [identityFromSeedB64(this.spare.mine.seedB64), this.spare.inviteKey].map((identity) => identity.pubKeyZ32);
      for (const key of keys) this.warmedKeys.delete(key);
      this.transport.forget?.(keys);
      this.spare = null;
    }
    if (!this.spare) this.spare = this.makeSpare();
    const spare = this.spare;
    if (this.spareTimer) clearTimeout(this.spareTimer);
    if (after > 0) {
      this.spareTimer = setTimeout(() => { this.spareTimer = null; if (this.spare === spare) this.prepareSpare(); }, after);
      return;
    }
    spare.warmedAt ??= Date.now();
    for (const identity of [identityFromSeedB64(spare.mine.seedB64), spare.inviteKey]) {
      this.warmedKeys.set(identity.pubKeyZ32, Date.now());
      this.warmKey(identity);
    }
    const untilAged = Math.max(0, spare.madeAt + SPARE_INVITE_MAX_AGE_MS - Date.now());
    const aging = untilAged <= SPARE_INVITE_WARM_EVERY_MS;
    this.spareTimer = setTimeout(() => { this.spareTimer = null; if (this.spare === spare) this.prepareSpare(0, aging); }, aging ? untilAged : SPARE_INVITE_WARM_EVERY_MS);
  }

  async joinLink({ inviteCode }: { inviteCode: string }): Promise<{ linkId: string }> {
    const decoded = decodeInviteCode(inviteCode);
    if (!decoded) throw new Error("That does not look like a Ghostly invite");
    // DHT only is a choice made in a chat, not in its invite (WISP 400): a joined `pair2d/` code starts like any
    // other and upgrades by itself; the inviter's choice reaches this side in its envelopes.
    const { deliveryMode: _mode, ...params } = decoded;
    const existing = [...this.links.values()].find((l) => l.stored.seedB64 === params.seedB64);
    if (existing) {
      if (existing.stored.profile !== params.profile) throw new Error("Invitation profile does not match the stored link");
      // Joined again in a run that left the saved chats unstarted (`deferChats`): this one is the run's chat now.
      await this.startDeferredChat(existing.stored.id);
      return { linkId: await this.existingLink(existing.stored.id) };
    }
    this.refuseOwnInvite(params);
    return { linkId: await this.addLink(params) };
  }

  /**
   * A profile never joins its own invite (WISP 801 Q9): the join would make a second chat, the joiner's
   * side of a link this profile already waits on. The inviter's own side arrives with its code or its
   * participation seed and is never a join. The spare invite counts too, though its code is not out yet.
   */
  private refuseOwnInvite(params: LinkParams): void {
    const own = inviteOwnership(params, [...this.links.values()].map((l) => l.stored));
    if (own.kind === "own") throw new OwnInviteError(own.link.id);
    if (this.spare && identityFromSeedB64(params.seedB64).pubKeyZ32 === this.spare.inviteKey.pubKeyZ32) throw new OwnInviteError(null);
  }

  async ensureLink({ inviteCode, participationSeedB64, ...params }: LinkParams & { inviteCode?: string }): Promise<{ linkId: string }> {
    // The inviter's own participation seed never travels in a code: checked here, then carried past the round trip.
    if (participationSeedB64 !== undefined && !/^[A-Za-z0-9_-]{43}$/.test(participationSeedB64)) throw new Error("Invalid participation seed");
    const checked = decodeInviteCode(encodeInviteCode(params));
    if (!checked) throw new Error("That does not look like a Ghostly invite");
    const existing = [...this.links.values()].find((l) => l.stored.seedB64 === checked.seedB64);
    if (existing) {
      if (existing.stored.profile !== checked.profile) throw new Error("Invitation profile does not match the stored link");
      return { linkId: await this.existingLink(existing.stored.id) };
    }
    if (!inviteCode && !participationSeedB64) this.refuseOwnInvite(checked);
    return { linkId: await this.addLink({ ...checked, ...(participationSeedB64 ? { participationSeedB64 } : {}) }, inviteCode) };
  }

  private profileRequests = new Map<string, Promise<void>>();
  async choosePublicProfile({ linkId, choice }: { linkId: string; choice: ProfileChoice }): Promise<void> {
    if (!EXTERNAL_IDENTITIES_ENABLED) throw new Error('External identities are unavailable in this release');
    if (!['auto','ghostly','nostr','pubky-import','keet-import','pubky-storage'].includes(choice)) throw new Error('Unknown profile choice');
    const live = this.links.get(linkId); if (!live) return;
    await this.storage.patchLink(linkId,{profileChoice:choice}); live.stored={...live.stored,profileChoice:choice};this.chatChanged(linkId);
    if(choice!=='ghostly') void this.refreshPublicProfiles({linkId}).catch(()=>{});
  }
  async refreshPublicProfiles({ linkId, force = false }: { linkId: string; force?: boolean }): Promise<void> {
    if (!EXTERNAL_IDENTITIES_ENABLED) return;
    const existing=this.profileRequests.get(linkId); if(existing)return existing;
    const task=this.loadPublicProfiles(linkId,force).finally(()=>this.profileRequests.delete(linkId));
    this.profileRequests.set(linkId,task); return task;
  }
  private async loadPublicProfiles(linkId: string, force: boolean): Promise<void> {
    if (!EXTERNAL_IDENTITIES_ENABLED) return;
    const live=this.links.get(linkId);if(!live || !this.networkOn || live.stored.profileChoice==='ghostly')return;
    const mine=live.myPubKeyZ32;
    // Participation, not rendezvous, is the proof audience.
    const audience=participationKeyOf(live) ?? mine;
    for(const proof of live.stored.peerProofs?.remote ?? []) {
      if(!currentProfileProof(proof,live.stored.pairedPeerKey,audience))continue;
      const {adapter,externalKey:key}=proof.challenge;
      const old=live.stored.publicProfiles?.find(p=>p.adapter===adapter && p.key===key);
      if(old && Date.now()-(old.checkedAt ?? old.fetchedAt) < (!force && (old.name || old.avatar) ? PROFILE_TTL : PROFILE_RETRY))continue;
      const { lookupPublicProfile } = await import('../profiles/public');
      const result=await lookupPublicProfile(adapter,key);
      if(this.links.get(linkId)!==live || live.stored.profileChoice==='ghostly' || !(live.stored.peerProofs?.remote ?? []).some(r=>r.challenge.adapter===adapter && r.challenge.externalKey===key && currentProfileProof(r,live.stored.pairedPeerKey,audience)))continue;
      // Keep a successful local copy during outages; never replace it with a miss.
      const saved=result.source==='unavailable' && old ? {...old,checkedAt:result.fetchedAt} : result;
      const publicProfiles=[...(live.stored.publicProfiles??[]).filter(p=>p.adapter!==adapter),saved].slice(-4);
      await this.storage.patchLink(linkId,{publicProfiles});live.stored={...live.stored,publicProfiles};this.chatChanged(linkId);
    }
  }

  private async proofsFor(linkId: string): Promise<PeerProofs> {
    if (!EXTERNAL_IDENTITIES_ENABLED) throw new Error("External identities are unavailable in this release");
    const live = this.links.get(linkId);
    if (!live?.link) throw new Error("Peer is offline");
    const scope = await live.link.peerProofScope();
    if (!live.proofs) this.createProofManager(live, scope);
    return live.proofs!;
  }

  private createProofManager(live: LiveLink, initial: ProofScope): void {
    live.proofs = new PeerProofs({
      readStorage: readPubkyProof,
      scope: () => {
        const session = live.link?.proofSession;
        if (!session || live.stored.pairedPeerKey !== initial.audience) throw new Error("Authenticated proof channel unavailable");
        return { ...initial, session };
      },
      supports: adapter => live.link?.peerProofAdapters.includes(adapter) ?? false,
      send: frame => {
        if (!live.link) throw new Error("Peer is offline");
        live.link.sendPeerProof(frame);
      },
      storage: {
        read: () => live.stored.peerProofs ?? emptyProofLedger(),
        update: async change => {
          const peerProofs = await this.storage.updatePeerProofs(live.stored.id, change);
          live.stored = { ...live.stored, peerProofs }; this.chatChanged(live.stored.id);
          void this.refreshPublicProfiles({ linkId: live.stored.id }).catch(() => {});
        },
      },
      onError: error => { live.proofError = error; this.chatChanged(live.stored.id); },
    });
  }

  async preparePeerProof({ linkId, externalKey, adapter }: { linkId: string; externalKey: string; adapter?: ProofAdapter }): Promise<ProofChallenge> {
    return (await this.proofsFor(linkId)).prepare(externalKey, adapter);
  }
  async submitPeerProof({ linkId, challenge, event }: { linkId: string; challenge: ProofChallenge; event: ProofEvidence }): Promise<void> {
    await (await this.proofsFor(linkId)).submit(challenge, event);
    if (challenge.adapter === 'pubky-storage') {
      const deadline = Date.now() + 25_000;
      while (Date.now() < deadline) {
        const record = this.links.get(linkId)?.stored.peerProofs?.local.find(r => r.event.id === event.id);
        if (record?.status === 'accepted') return;
        if (!record || record.status !== 'pending') throw new Error('Pubky proof was cancelled');
        await new Promise(resolve => setTimeout(resolve, 100));
      }
      await (await this.proofsFor(linkId)).withdraw('pubky-storage');
      throw new Error('Contact did not confirm the Pubky file. Reconnect and try again.');
    }
  }
  async withdrawPeerProof({ linkId, adapter }: { linkId: string; adapter?: ProofAdapter }): Promise<void> {
    await (await this.proofsFor(linkId)).withdraw(adapter);
  }

  // -- identity proofs ------------------------------------------------------

  beginIdentityProof(params: { provider: string; subject: string; validityDays?: number }) { return this.identities.begin(params); }
  async completeIdentityProof(params: { draftId: string; evidence: unknown }) {
    const proof = await this.identities.complete(params);
    // Proofs are checked before they are kept: added is verified.
    this.cueFeedback({ cue: "sealed", key: proof.id });
    return proof;
  }
  cancelIdentityProof(params: { draftId: string }): void { this.identities.cancel(params); }
  removeIdentityProof(params: { id: string }): Promise<void> { return this.identities.remove(params); }
  shareIdentityProof(params: { linkId: string; id: string }): Promise<void> { return this.identities.share(params); }
  withdrawIdentityProof(params: { linkId: string; id: string }): Promise<void> { return this.identities.withdraw(params); }
  recheckIdentityProof(params: { linkId: string; id: string }): Promise<void> { return this.identities.recheck(params); }
  newX401HolderKey() { return this.x401.newKey(); }
  addX401Credential(params: { credential: string; label?: string }) { return this.x401.add(params); }
  x401Credentials(params: { values?: boolean } = {}) { return this.x401.list(params); }
  removeX401Credential(params: { id: string }): Promise<boolean> { return this.x401.remove(params); }
  setDidListed(params: { id: string; listed: boolean }): Promise<void> { return this.did.setListed(params); }
  /** A new contact link for the profile; the one before is turned off. */
  createContactLink(): Promise<ContactLinkView> { return this.contactLinks.create(); }
  turnOffContactLink(): Promise<void> { return this.contactLinks.turnOff(); }
  /** The contact link was shown or copied, or Requests opened: look for requests now and often for a while. */
  contactLinkShown(): void { this.contactLinks.shown(); }
  acceptContactRequest({ id }: { id: string }): Promise<{ linkId: string }> { return this.contactLinks.accept(id); }
  declineContactRequest({ id }: { id: string }): Promise<void> { return this.contactLinks.decline(id); }
  /** Sends a request through someone's contact link; the chat made for it. */
  askContactLink(params: { code: string; name: string; text: string; label?: string }): Promise<{ chatId: string }> { return this.contactAsks.ask(params); }
  lookupIdentityDisplay(params: { linkId: string; id: string }): Promise<void> {
    // A Nostr profile comes through the social layer, from the relays the person configured.
    const r = this.links.get(params.linkId)?.stored.identities?.received.find(x => x.id === params.id);
    if (r?.binding.provider === "nostr") return this.nostrSocial.loadContact({ linkId: params.linkId, subject: r.verified.subject, what: "profile" });
    return this.identities.lookupDisplay(params);
  }
  loadPublicProfile(params: { provider: string; subject: string; force?: boolean }): Promise<void> {
    return this.publicProfiles.request({ provider: String(params.provider), subject: String(params.subject), force: params.force === true });
  }
  loadPublicPosts(params: { provider: string; subject: string; more?: boolean; force?: boolean }): Promise<PublicPostsView | null> {
    return this.publicActivity.loadPosts({ provider: String(params.provider), subject: String(params.subject), more: params.more === true, force: params.force === true });
  }
  loadPublicGraph(params: { provider: string; subject: string; force?: boolean }): Promise<PublicGraphView | null> {
    return this.publicActivity.loadGraph({ provider: String(params.provider), subject: String(params.subject), force: params.force === true });
  }
  loadPublicPostImage(params: { provider: string; subject: string; postId: string; index: number }): Promise<PublicPostImageView> {
    return this.publicActivity.loadImage({ provider: String(params.provider), subject: String(params.subject), postId: String(params.postId), index: Number(params.index) });
  }
  nostrLoadContact(params: { linkId: string; subject: string; what: "profile" | "follows" | "notes"; more?: boolean }): Promise<void> { return this.nostrSocial.loadContact(params); }
  nostrForgetContact(params: { linkId: string; subject: string }): Promise<void> { return this.nostrSocial.forgetContact(params); }
  nostrLoadOwn(params: { subject: string }): Promise<void> { return this.nostrSocial.loadOwn(params); }
  nostrOwnFollows(params: { subject: string }): string[] { return this.nostrSocial.ownFollowList({ subject: String(params?.subject) }); }
  nostrContactNotes(params: { linkId: string; subject: string }): NostrNoteView[] { return this.nostrSocial.contactNotes({ linkId: String(params?.linkId), subject: String(params?.subject) }); }
  nostrLookup(params: NostrLookupRequest): Promise<NostrLookupResult> { return this.nostrSocial.lookup(params); }
  nostrDraft(params: NostrDraftRequest): Promise<NostrDraft> { return this.nostrSocial.draft(params); }
  nostrPublish(params: { draftId: string; event: unknown }): Promise<NostrPublishResult> { return this.nostrSocial.publish(params); }

  async confirmPair({ linkId, code }: { linkId: string; code: string }): Promise<void> {
    const link = this.links.get(linkId)?.link;
    if (!link) throw new Error("Peer is offline");
    await link.confirmPair(code);
  }

  pollNow({ linkId }: { linkId: string }): void {
    this.links.get(linkId)?.link?.session.pollNow();
  }

  // ---------- wake-up push (WISP 401 § Wake-up push) ----------

  async setWakeSubscription({ subscription }: { subscription: WakeSubscription | null }): Promise<void> {
    if (subscription) {
      checkPushEndpoint(subscription.endpoint);
      if (!/^[A-Za-z0-9_-]{80,100}$/.test(subscription.p256dh) || !/^[A-Za-z0-9_-]{20,24}$/.test(subscription.auth)) throw new Error("Not a push subscription");
      if (!vapidKeysMatch(subscription.vapid)) throw new Error("The VAPID keys are not a pair");
    }
    const before = this.settings.wake;
    // In a profile on several devices the subscription names this device, whose own it is (WISP 06 § Push and the
    // phone): it moves with the profile, and the other devices are told how to wake this one.
    const wake: WakeSubscription | null = subscription && {
      endpoint: subscription.endpoint, p256dh: subscription.p256dh, auth: subscription.auth, vapid: subscription.vapid, ...(this.ownDeviceKey ? { device: this.ownDeviceKey } : {}),
    };
    this.settings = { ...this.settings, wake: wake ?? undefined };
    if (!wake) delete this.settings.wake;
    void this.deviceLinks?.setOwnPush(subscription && { endpoint: subscription.endpoint, p256dh: subscription.p256dh, auth: subscription.auth, vapid: subscription.vapid }).catch(() => {});
    // Replaced or turned off: whoever held the old subscription can no longer post to it.
    delete this.settings.wakeRotate;
    delete this.settings.wakeHeldBy;
    await this.storage.putSettings(this.settings);
    for (const live of this.links.values()) {
      const edge = this.meshEdge(live.stored);
      if (!edge && (!live.stored.profile || live.stored.group)) continue;
      if (!subscription) {
        // Stopped: every contact told now forgets it; one away still has it, and its push service answers 410.
        if (before && edge) this.sendGroupWake(live, null);
        else if (before && live.link?.supportsWake) live.link.sendWake(null);
        if (live.stored.wakeToken) { live.stored = { ...live.stored, wakeToken: undefined }; void this.storage.patchLink(live.stored.id, { wakeToken: undefined }); }
        continue;
      }
      // A new subscription is a new token everywhere: what anyone kept from before names nothing now.
      live.stored = { ...live.stored, wakeToken: undefined };
      void this.storage.patchLink(live.stored.id, { wakeToken: undefined });
      void (edge ? this.shareGroupWake(live.stored.id) : this.shareWake(live.stored.id));
    }
    this.emitState();
  }

  setContactBlocked(params: { peerPubKeyZ32: string; blocked: boolean }): Promise<void> {
    // One at a time: each reads the list the one before kept. Two at once (a script, the CLI) both read it before the
    // subscription was replaced, and the later one saved over the other's key.
    const run = this.blocking.then(() => this.applyContactBlocked(params));
    this.blocking = run.catch(() => {});
    return run;
  }

  private blocking: Promise<void> = Promise.resolve();

  private async applyContactBlocked({ peerPubKeyZ32, blocked }: { peerPubKeyZ32: string; blocked: boolean }): Promise<void> {
    // Only a key in its one spelling, and only true or false: before, the word "false" blocked, and a word or a key named
    // again went in the list once more each time (which moves to the person's other devices), telling the contact again.
    if (!isZ32Key(peerPubKeyZ32)) throw new Error("Name the contact's key");
    if (typeof blocked !== "boolean") throw new Error("Blocked is true or false");
    const list = blockedKeys(this.settings.blockedContacts);
    if (list.includes(peerPubKeyZ32) === blocked) return;
    const chats = [...this.links.values()].filter(({ stored }) => stored.profile && !stored.group && stored.peerPubKeyZ32 === peerPubKeyZ32);
    // A contact told to forget the subscription may keep it anyway: as for a muted chat, the app replaces it.
    if (blocked && chats.some(({ stored }) => stored.wakeToken)) await this.rotateWake();
    const next = blocked ? [...list, peerPubKeyZ32] : list.filter(key => key !== peerPubKeyZ32);
    this.settings = { ...this.settings, blockedContacts: next };
    if (!next.length) delete this.settings.blockedContacts;
    await this.storage.putSettings(this.settings);
    for (const live of chats) {
      // An offer heard before the block rings no more, and holds no handoff back.
      if (blocked) this.offersWaiting.delete(live.stored.id);
      if (blocked && live.stored.wakeToken) { live.stored = { ...live.stored, wakeToken: undefined }; await this.storage.patchLink(live.stored.id, { wakeToken: undefined }); }
      // Blocked: the contact forgets how to wake this app (now, or on its next session); unblocked: it gets a new token.
      await this.shareWake(live.stored.id);
    }
    for (const live of this.links.values()) {
      if (!live.stored.group && live.stored.peerPubKeyZ32 === peerPubKeyZ32) this.chatChanged(live.stored.id);
    }
    this.metaChanged();
  }

  /** A 1:1 chat whose contact is blocked here (`setContactBlocked`): nothing it sends is taken. */
  private blockedChat(stored: StoredLink | undefined): boolean {
    return !!stored && !stored.group && !!stored.peerPubKeyZ32 && !!this.settings.blockedContacts?.includes(stored.peerPubKeyZ32);
  }

  async setWakeMuted({ linkId, muted }: { linkId: string; muted: boolean }): Promise<void> {
    if (linkId.startsWith("group:")) return this.setGroupWakeMuted(linkId.slice("group:".length), muted);
    const live = this.links.get(linkId);
    if (!live?.stored.profile || live.stored.group || !!live.stored.wakeMuted === muted) return;
    // A contact told to forget the subscription may keep it anyway: the app replaces it.
    if (muted && live.stored.wakeToken) await this.rotateWake();
    live.stored = { ...live.stored, wakeMuted: muted || undefined, ...(muted && { wakeToken: undefined }) };
    await this.storage.patchLink(linkId, { wakeMuted: muted || undefined, ...(muted && { wakeToken: undefined }) });
    // Muted: the contact forgets it now if live, else on the next session; unmuted: a new token goes to it.
    await this.shareWake(linkId);
    this.chatChanged(linkId);
  }

  /**
   * The page found that the profile's subscription is this browser's own (its endpoint is the one the browser holds):
   * in a profile on several devices it names this device from now on, and the other devices learn how to wake it
   * (WISP 06 § Push and the phone). For a subscription made before the profile had a device set. Nothing otherwise.
   */
  async wakeConfirm({ endpoint }: { endpoint: string }): Promise<void> {
    const wake = this.settings.wake;
    if (!wake || wake.endpoint !== endpoint || !this.ownDeviceKey) return;
    if (wake.device !== this.ownDeviceKey) {
      this.settings = { ...this.settings, wake: { ...wake, device: this.ownDeviceKey } };
      await this.storage.putSettings(this.settings);
      this.metaChanged();
    }
    await this.deviceLinks?.setOwnPush(wake).catch(() => {});
  }

  /**
   * Another device of the set shared its push target, or said it has none (`device-wake`): the profile's target follows
   * the rules of `profileWakeAfter`, and contacts get the new one under the tokens they hold, so that device's push
   * worker still knows each chat.
   */
  private async deviceWakeReceived(from: string, target: WakeTarget | null): Promise<void> {
    if (!this.ownDeviceKey || this.shuttingDown) return;
    // Only a device the set lists now: a removed one's subscription must not come back to the contacts.
    const record = await readDeviceRecord(databaseName()).catch(() => null);
    if (!record?.deviceSet.some((slot) => slot?.key === from)) return;
    const before = this.settings.wake;
    // A new subscription asked of `from` (`wakeRenew`) is done once it shares another endpoint than the one to replace.
    const asked = this.settings.wakeRenew?.[from];
    if (asked !== undefined && (!target || target.endpoint !== asked)) {
      const { [from]: _done, ...rest } = this.settings.wakeRenew!;
      this.settings = { ...this.settings, wakeRenew: Object.keys(rest).length ? rest : undefined };
      if (!this.settings.wakeRenew) delete this.settings.wakeRenew;
      this.renewAsked.delete(from);
      await this.storage.putSettings(this.settings);
    }
    const { next, changed } = profileWakeAfter(before, from, target, this.ownDeviceKey);
    // That device replaced (or dropped) the subscription the profile handed out: whoever held the old one reaches nothing.
    if (changed) await this.replaceProfileWake(next, { rotated: before?.device === from && (!target || target.endpoint !== before.endpoint) });
  }

  /** The subscription this device's record keeps as its own becomes the profile's, when the profile has another device's. */
  private async ownWakeWins(): Promise<void> {
    if (!this.ownDeviceKey || this.options.singleDevice) return;
    const own = (await readDeviceRecord(databaseName()))?.push?.own;
    if (!own || this.settings.wake?.device === this.ownDeviceKey) return;
    // A new subscription still asked of that device stays asked (`wakeRenew`): a contact may hold its old one.
    await this.replaceProfileWake({ endpoint: own.e, p256dh: own.p, auth: own.a, vapid: { publicKey: own.vp, privateKey: own.vk }, device: this.ownDeviceKey });
  }

  /**
   * The profile's push target replaced by another device's (or gone), every chat's token kept. `rotated`: the one it
   * replaces no longer exists (its device made a new one, or none), so a new subscription asked for it is done.
   */
  private async replaceProfileWake(next: WakeSubscription | undefined, { rotated = false }: { rotated?: boolean } = {}): Promise<void> {
    this.settings = { ...this.settings, wake: next };
    if (!next) delete this.settings.wake;
    if (rotated || !next) delete this.settings.wakeRotate;
    await this.storage.putSettings(this.settings);
    for (const live of this.links.values()) {
      const edge = this.meshEdge(live.stored);
      if (!edge && (!live.stored.profile || live.stored.group)) continue;
      if (!next) { if (edge) this.sendGroupWake(live, null); else if (live.link?.supportsWake) live.link.sendWake(null); continue; }
      void (edge ? this.shareGroupWake(live.stored.id) : this.shareWake(live.stored.id));
    }
    this.emitState();
  }

  /**
   * Someone who held this profile's subscription should no longer reach it (a contact deleted or muted, a device
   * removed): it is replaced (`wakeRotate`). This device's own, by its page. Another device's (the phone's, handed out
   * while this desktop is active), by that device: it is asked over the device link (`wakeRenew`, said again on each
   * session until it shares a new one), and `wakeRotate` stays until then (WISP 06 § Push and the phone).
   */
  private async rotateWake(): Promise<void> {
    const wake = this.settings.wake;
    if (!wake) return;
    const owner = wake.device && wake.device !== this.ownDeviceKey ? wake.device : undefined;
    const ask = owner !== undefined && this.settings.wakeRenew?.[owner] !== wake.endpoint;
    if (this.settings.wakeRotate && !ask) return;
    this.settings = { ...this.settings, wakeRotate: true, ...(ask ? { wakeRenew: { ...this.settings.wakeRenew, [owner!]: wake.endpoint } } : {}) };
    await this.storage.putSettings(this.settings);
    if (ask) { this.renewAsked.delete(owner!); this.askDeviceRenewals(); }
  }

  /** Devices asked for a new subscription on their link's current session. */
  private readonly renewAsked = new Set<string>();

  /** Asks each device that still owes a new subscription, once per session of its link. */
  private askDeviceRenewals(): void {
    const links = this.deviceLinks;
    if (!links) return;
    for (const key of Object.keys(this.settings.wakeRenew ?? {})) {
      if (!links.live(key)) { this.renewAsked.delete(key); continue; }
      if (this.renewAsked.has(key)) continue;
      // Marked before it goes, so a second call meanwhile asks nothing more; unmarked when it did not go.
      this.renewAsked.add(key);
      void links.askRenew(key).then((sent) => { if (!sent) this.renewAsked.delete(key); }, () => this.renewAsked.delete(key));
    }
  }

  /** What each device was last told of the chats' tokens, by its signing key. */
  private readonly sentTokens = new Map<string, string>();

  /**
   * Tells each other device which chats' tokens the profile hands out (`device-tokens`): the push worker of a standby
   * shows a notice only for those, so a chat deleted or muted here stays quiet there too. Said when it changes, and on
   * each session of a link.
   */
  private syncDeviceTokens(): void {
    const links = this.deviceLinks;
    if (!links || !this.ownDeviceKey) return;
    // A muted group's edges may still hold a token (one the member keeps, an edge stored before the mute): never handed out.
    const mutedGroups = new Set(this.settings.wakeMutedGroups ?? []);
    const tokens = [...new Set([...this.links.values()].flatMap((live) => (live.stored.wakeToken && !live.stored.wakeMuted && !(live.stored.group && mutedGroups.has(live.stored.group)) ? [live.stored.wakeToken] : [])))].sort().slice(0, MAX_ALLOWED_TOKENS);
    const said = JSON.stringify(tokens);
    for (const view of links.views()) {
      if (view.earlier) continue;
      if (view.status !== "live") { this.sentTokens.delete(view.key); continue; }
      if (this.sentTokens.get(view.key) === said) continue;
      // Marked before it goes, as `askDeviceRenewals` does; unmarked when it did not go, unless a newer list took its place.
      const key = view.key;
      this.sentTokens.set(key, said);
      const unsent = () => { if (this.sentTokens.get(key) === said) this.sentTokens.delete(key); };
      void links.sendTokens(key, tokens).then((sent) => { if (!sent) unsent(); }, unsent);
    }
  }

  /**
   * Tells the contact how to wake this app, under this chat's token, once both sides offer `wake/1`; for a muted chat,
   * to forget it (said on every session: the contact may have been away when the chat was muted).
   */
  private async shareWake(linkId: string): Promise<void> {
    const live = this.links.get(linkId);
    const own = this.settings.wake;
    if (!live?.link?.supportsWake) return;
    if (live.stored.wakeMuted || this.blockedChat(live.stored)) { live.link.sendWake(null); return; }
    if (!own) return;
    let token = live.stored.wakeToken;
    if (!token) {
      token = newWakeToken();
      live.stored = { ...live.stored, wakeToken: token };
      await this.storage.patchLink(linkId, { wakeToken: token });
      this.chatChanged(linkId);
    }
    // Unless turned off, the contact is asked to say when it comes online while this app is closed (`o`). Not while
    // the subscription is another device's of this profile (WISP 06 § Push and the phone): that device is on standby
    // and shows no online notice, and a push that shows nothing may cost it the subscription in Safari.
    const online = this.settings.wakeOnline !== false && wakeOwnerOf(own, this.ownDeviceKey) !== "away";
    live.link.sendWake({ ...own, token, ...(online && { online: true as const }) });
  }

  /**
   * Whether paired contacts are asked for an online notice (Settings → Notifications, on by default). Each live one is
   * told again now; one away hears it on its next session, and until then may still send one, which shows.
   */
  async setWakeOnline({ on }: { on: boolean }): Promise<void> {
    if ((this.settings.wakeOnline !== false) === on) return;
    this.settings = { ...this.settings, wakeOnline: false };
    if (on) delete this.settings.wakeOnline;
    await this.storage.putSettings(this.settings);
    for (const live of this.links.values()) if (live.stored.profile && !live.stored.group) await this.shareWake(live.stored.id);
    this.metaChanged();
  }

  private onlineTimer: ReturnType<typeof setTimeout> | undefined;

  /**
   * This app came online (it started, or its network came back): once the chats had `WAKE_ONLINE_DELAY_MS` to go live,
   * the contacts still away that asked are told (`sayOnline`). A contact whose app is open goes live and is not pushed.
   */
  private announceOnline(): void {
    clearTimeout(this.onlineTimer);
    this.onlineTimer = setTimeout(() => { this.onlineTimer = undefined; this.sayOnline(); }, WAKE_ONLINE_DELAY_MS);
  }

  /**
   * An online wake-up (WISP 401 § Wake-up push, revision 2026-10-27) to each paired contact that asked for one, whose
   * chat is not live: at most one per contact per `WAKE_ONLINE_INTERVAL_MS`, counted across restarts, since a restart is
   * what says it. Apart from the message wake-ups' limit, so it never holds one back. A muted chat's contact shared no
   * target; a group's edge is never told. `WAKE_ONLINE_BATCH` at a time, the rest a `WAKE_ONLINE_BATCH_MS` later (those
   * still away then), so a push relay's minute keeps room for the message and call wake-ups. None while this profile does
   * not share when it is online (`sharePresence`), nor while the host says this run is not online to them (`onlineNotices`).
   */
  private sayOnline(now = Date.now()): void {
    if (!this.networkOn || this.shuttingDown || this.settings.sharePresence === false || this.options.onlineNotices?.() === false) return;
    let sent = 0;
    for (const live of this.links.values()) {
      const { id, peerWake: target, profile, group, onlineWokeAt } = live.stored;
      if (!target?.online || !profile || group || live.link?.isDataLinkOpen) continue;
      if (onlineWokeAt !== undefined && onlineWokeAt <= now && now - onlineWokeAt < WAKE_ONLINE_INTERVAL_MS) continue;
      if (sent === WAKE_ONLINE_BATCH) {
        clearTimeout(this.onlineTimer);
        this.onlineTimer = setTimeout(() => { this.onlineTimer = undefined; this.sayOnline(); }, WAKE_ONLINE_BATCH_MS);
        return;
      }
      sent += 1;
      live.stored = { ...live.stored, onlineWokeAt: now };
      void this.storage.patchLink(id, { onlineWokeAt: now });
      this.postWake(id, target, "online");
    }
  }

  // ---------- wake-up push in private groups (WISP 902 · Group Mesh § Wake-up push) ----------

  /** An edge of a private group: where a member shares how to wake it. A community has none between two members. */
  private meshEdge(stored: StoredLink): boolean {
    return !!stored.group && !!stored.groupPeer && !stored.groupEntry && !this.groups.isCommunityGroup(stored.group);
  }

  /**
   * A group's roster changed, or I am out of it: a member that holds this profile's subscription with no edge left
   * (a group on hubs dropped it) and is no longer in the group, or a group I left or forgot, replaces it.
   */
  private groupMembersChanged(groupId: string): void {
    this.quietOutsideEdges(groupId);
    this.groupEdits.membersChanged(groupId);
    const holders = this.settings.wakeHeldBy?.[groupId];
    if (!holders?.length) return;
    const members = this.membership(groupId)?.members;
    if (members && holders.every(key => members.has(key))) return;
    void this.rotateWake().then(() => this.metaChanged());
  }

  /**
   * A group I left or forgot: its history is gone here, and the pages' copy goes too (an empty history, sent in order
   * with what came before). A page hears only what changes in a history it holds: a community left and joined again
   * by its link showed its old history under the new messages until a reload (bug hunt r5b, 2026-09-29).
   */
  private groupHistoryGone(groupId: string): void {
    const linkId = `group:${groupId}`;
    // Every way a group ends here comes by: what its edits kept of each edge goes, as with `forgetGroup`, and what its
    // payment notes kept (a membership under the same id later, by its link or another group's, inherits none).
    this.groupEdits.forget(groupId);
    this.groupPayments.forget(groupId);
    this.newestAt.delete(linkId);
    this.lateAt.delete(linkId);
    for (const clock of this.clockLeads.keys()) if (clock.startsWith(`${linkId} `)) this.clockLeads.delete(clock);
    this.placedAt.delete(linkId);
    this.clearUnresolvedQuotes(linkId);
    this.quotesIndexed.delete(linkId);
    this.quotesOverflowed.delete(linkId);
    this.reactionNotes.delete(linkId);
    this.reactionNotesBefore.delete(linkId);
    this.reactionNotesWhole.delete(linkId);
    this.events.onMessages(linkId, []);
    // Its mute goes too, as the page's does: joined again under the id, it is not muted. Not through
    // `setGroupWakeMuted`, which would hand the members of a group just left a new token. A mute asked for before
    // this, still waiting, is dropped by the count.
    this.groupEnds.set(groupId, (this.groupEnds.get(groupId) ?? 0) + 1);
    const muted = this.settings.wakeMutedGroups;
    if (muted?.includes(groupId)) {
      const next = muted.filter(id => id !== groupId);
      this.settings = { ...this.settings, wakeMutedGroups: next };
      if (!next.length) delete this.settings.wakeMutedGroups;
      void this.storage.putSettings(this.settings);
    }
    // The lines of my payments in it went too: ecash not taken yet is offered back on the Wallet page.
    this.awaitingSoon();
  }

  private setGroupWakeMuted(groupId: string, muted: boolean): Promise<void> {
    // A group no longer held here (left, deleted) is not muted: nothing is saved, and joined again it starts unmuted,
    // as one whose mute went when it ended. An unmute goes on: it clears a mute left over for it.
    if (muted && !this.groups.holds(groupId)) return Promise.resolve();
    // One at a time: each reads the list the one before kept. Two at once both read it before the subscription was
    // replaced, and the later one saved over the other's group.
    // A group that ends before its turn (or during its own wait) is not muted: joined again, it would come back muted.
    const ends = this.groupEnds.get(groupId);
    const run = this.groupMuting.then(() => this.groupEnds.get(groupId) === ends ? this.applyGroupWakeMuted(groupId, muted, ends) : undefined);
    this.groupMuting = run.catch(() => {});
    return run;
  }

  private groupMuting: Promise<void> = Promise.resolve();
  /** How many times each group ended here (`groupHistoryGone`): a mute asked for before its group's end is dropped. */
  private groupEnds = new Map<string, number>();

  /** At start, once the groups are read: the mutes of groups not held here go (`setGroupWakeMuted` saves none now). */
  private async dropUnheldGroupMutes(): Promise<void> {
    const muted = this.settings.wakeMutedGroups ?? [];
    const next = muted.filter(id => this.groups.holds(id));
    if (next.length === muted.length) return;
    this.settings = { ...this.settings, wakeMutedGroups: next };
    if (!next.length) delete this.settings.wakeMutedGroups;
    await this.storage.putSettings(this.settings);
  }

  private async applyGroupWakeMuted(groupId: string, muted: boolean, ends: number | undefined): Promise<void> {
    if ((this.settings.wakeMutedGroups ?? []).includes(groupId) === muted) return;
    // Members told to forget the subscription may keep it anyway: as for a muted chat, the app replaces it.
    // Those whose edges a group on hubs dropped hold it too, with no edge left to tell them.
    if (muted && ([...this.links.values()].some(live => live.stored.group === groupId && this.meshEdge(live.stored) && live.stored.wakeToken) || this.settings.wakeHeldBy?.[groupId]?.length)) await this.rotateWake();
    if (this.groupEnds.get(groupId) !== ends) return;
    // Read after the wait: a muted group that ended meanwhile (`groupHistoryGone`) took its mute with it.
    const list = this.settings.wakeMutedGroups ?? [];
    const next = muted ? [...list.filter(id => id !== groupId), groupId] : list.filter(id => id !== groupId);
    this.settings = { ...this.settings, wakeMutedGroups: next.length ? next : undefined };
    if (!next.length) delete this.settings.wakeMutedGroups;
    await this.storage.putSettings(this.settings);
    for (const live of this.links.values()) {
      if (live.stored.group !== groupId || !this.meshEdge(live.stored)) continue;
      // Muted: every member forgets it (now, or when its edge opens); unmuted: each gets a new token.
      if (live.stored.wakeToken) { live.stored = { ...live.stored, wakeToken: undefined }; await this.storage.patchLink(live.stored.id, { wakeToken: undefined }); }
      await this.shareGroupWake(live.stored.id);
    }
    this.groupChanged(groupId);
  }

  private sendGroupWake(live: LiveLink, target: WakeTarget | null): void {
    if (!live.link?.groupsSupport) return;
    // An older member's app drops a frame it does not know.
    try { live.link.sendGroupFrame(groupWakeFrame(live.stored.group!, target)); } catch { /* the edge closed: said again when it opens */ }
  }

  /**
   * Tells the member at the other end of this edge how to wake this app, under this edge's token; in a muted group, to
   * forget it (said whenever the edge opens: the member may have been away when the group was muted).
   */
  private async shareGroupWake(linkId: string): Promise<void> {
    const live = this.links.get(linkId);
    const own = this.settings.wake;
    if (!live?.link?.groupsSupport || !this.meshEdge(live.stored) || this.outsideEdge(linkId)) return;
    if (this.settings.wakeMutedGroups?.includes(live.stored.group!)) { this.sendGroupWake(live, null); return; }
    if (!own) return;
    let token = live.stored.wakeToken;
    if (!token) {
      token = newWakeToken();
      live.stored = { ...live.stored, wakeToken: token };
      await this.storage.patchLink(linkId, { wakeToken: token });
      this.chatChanged(linkId);
    }
    this.sendGroupWake(live, { ...own, token });
  }

  /** A `group-wake` frame on an edge: the member it is pinned to shares how to wake it, or says to forget it. */
  private receiveGroupWake(linkId: string, frame: Record<string, unknown>): void {
    const live = this.links.get(linkId);
    if (!live || !this.meshEdge(live.stored) || this.outsideEdge(linkId)) return;
    let window = this.groupWakeReceived.get(linkId);
    if (!window) this.groupWakeReceived.set(linkId, window = new RateWindow(GROUP_WAKE_RECEIVE_LIMIT, 60_000));
    if (!window.take()) return;
    const target = parseGroupWakeFrame(frame, live.stored.group!);
    if (target === undefined) return;
    live.stored = { ...live.stored, peerWake: target ?? undefined };
    void this.storage.patchLink(linkId, { peerWake: target ?? undefined });
    this.chatChanged(linkId);
  }

  /**
   * A message of mine in a private group names members: each one it names by key, that shared how and that I cannot
   * reach now, is woken, within the limits. Never waits, never fails the send.
   */
  private wakeMentioned(groupId: string, text: string, mentions: readonly GroupMention[]): void {
    if (!mentions.length || !this.networkOn || this.groups.isCommunityGroup(groupId)) return;
    const edges = this.memberEdges(groupId);
    const wakes = groupWakes({
      group: groupId, mentions, text, limiter: this.groupWakeLimiter,
      target: member => { const id = edges.get(member); return id ? this.links.get(id)?.stored.peerWake && id : undefined; },
      reachable: member => this.groups.reachable(groupId, member),
    });
    for (const { target: linkId } of wakes) this.postWake(linkId, this.links.get(linkId)!.stored.peerWake!, "message");
  }

  /** The contact is away: one wake-up, if it shared how and none went to it lately. Never waits, never fails a send. */
  private wakePeer(live: LiveLink, kind: WakeKind = "message"): void {
    const target = live.stored.peerWake, linkId = live.stored.id;
    if (!target || !live.stored.profile || live.stored.group || !this.networkOn) return;
    const limiter = kind === "call" ? this.callWakeLimiter : this.wakeLimiter, takenAt = Date.now();
    if (!limiter.take(linkId, takenAt)) return;
    // One that did not reach the push service is not the contact's wake-up: the next message's may go a little later.
    this.postWake(linkId, target, kind, () => limiter.missed(linkId, takenAt));
  }

  /**
   * Posts one wake-up to the target a link holds; a subscription gone (404, 410) is forgotten. `missed`: it did not
   * reach the push service (no network, the relay did not forward it, or the service answered 429 or 5xx).
   */
  private postWake(linkId: string, target: WakeTarget, kind: WakeKind, missed?: () => void): void {
    let request: PushRequest;
    try { request = wakeRequest(target, Date.now(), kind); } catch { return; }
    void this.postPush(request).then((status) => {
      if (status === 429 || status >= 500) missed?.();
      // The subscription is gone (the contact turned it off, or its browser dropped it): forget it until it shares a new one.
      if ((status === 404 || status === 410) && this.links.get(linkId)?.stored.peerWake?.endpoint === target.endpoint) {
        const current = this.links.get(linkId)!;
        current.stored = { ...current.stored, peerWake: undefined };
        void this.storage.patchLink(linkId, { peerWake: undefined });
        this.chatChanged(linkId);
      }
    }).catch(() => { missed?.(); /* no network, or refused and no relay: the message still waits for the contact */ });
  }

  /**
   * A call to a contact whose app is closed (WISP 401 § Wake-up push, calls): one "call" wake-up, so its app shows
   * "Incoming call"; the caller waits for the chat to go live and calls then. True when the contact can be woken
   * this way (it shared a target and the chat is not live), whether or not a push went just now (one per 30 s).
   */
  async wakeForCall({ linkId }: { linkId: string }): Promise<boolean> {
    const live = this.links.get(linkId);
    if (!live?.stored.peerWake || !live.stored.profile || live.stored.group || live.link?.isDataLinkOpen || !this.networkOn) return false;
    this.wakePeer(live, "call");
    // It is looked for at once too: the woken app answers on the DHT first.
    live.link?.session.pollNow();
    return true;
  }

  /**
   * Posts a wake-up: the host's way, or `fetch`, then the push relay when a page may not post it itself. A relay that
   * answers but not as a push relay is kept for the pages (`EngineState.pushRelayRefused`) until it forwards one; a
   * relay that cannot be reached at all (offline, timed out) is not, as a page cannot tell that from being offline.
   */
  private async postPush(request: PushRequest): Promise<number> {
    const relay = this.settings.pushRelay;
    try {
      return await postPush(request, {
        pushSend: this.options.pushSend, relay,
        relayed: () => { if (this.pushRelayRefusal?.url === relay) { this.pushRelayRefusal = undefined; this.metaChanged(); } },
      });
    } catch (error) {
      if (error instanceof PushRelayRefusal && relay) {
        this.pushRelayRefusal = { url: relay, at: Date.now(), http: error.http, ...(error.text !== undefined && { text: error.text }) };
        this.metaChanged();
      }
      throw error;
    }
  }

  removeLink({ linkId }: { linkId: string }): void {
    const live = this.links.get(linkId);
    if (!live) return;
    void this.outboxes.get(linkId)?.stop();
    this.outboxes.delete(linkId);
    this.editQueues.get(linkId)?.stop();
    this.editQueues.delete(linkId);
    clearTimeout(this.cardRestores.get(linkId)?.timer);
    this.cardRestores.delete(linkId);
    this.quoteSweeps.forget(linkId);
    this.editBuffer.forget(linkId);
    live.carried?.stop();
    // Its files still moving end on the contact's side too, said on the session before it stops. Closed at once, the
    // channel lost those frames on their way, and the contact's transfers stayed under way for good.
    const filesEnded = this.fileDesk.drop(linkId);
    // Gone before its link stops: the link's closing events find no chat to make an outbox or files for again, and
    // nothing the link hears until it stops is taken (`whileChat`). Nor is a row stored for the chat later on.
    this.links.delete(linkId);
    this.removedChats.set(linkId, (this.removedChats.get(linkId) ?? 0) + 1);
    // Out of the line of chats resuming, its turn to the next (`ResumeTurns`).
    this.resumeLine?.finished(linkId);
    // What this run noted of its history goes with it, as a group's does (`groupHistoryGone`): the same invite joined
    // again (the same id) showed the deleted chat's last reaction, with its message's words, on the chat list.
    this.newestAt.delete(linkId);
    this.clockLeads.delete(linkId);
    this.placedAt.delete(linkId);
    this.clearUnresolvedQuotes(linkId);
    this.quotesIndexed.delete(linkId);
    this.quotesOverflowed.delete(linkId);
    this.reactionNotes.delete(linkId);
    this.reactionNotesBefore.delete(linkId);
    this.reactionNotesWhole.delete(linkId);
    this.chatSearch.forget(linkId);
    if (filesEnded) setTimeout(() => void live.link?.stop(true), FILES_END_MS);
    else void live.link?.stop(true);
    void live.caps?.stop();
    this.unshareServicesOf(live.stored.peerPubKeyZ32);
    this.identities.forget(linkId);
    this.nostrSocial.forgetLink(linkId);
    this.hold.forgetLink(linkId);
    // A chat made for a contact link request: deleting it takes the request back.
    void this.contactAsks.forgetChat(linkId).catch(() => {});
    // Its wake-up target and token go with the row: this chat can no longer wake the contact, nor be woken. The
    // contact still has the subscription, so the app replaces it.
    this.wakeLimiter.reset(linkId);
    this.callWakeLimiter.reset(linkId);
    if (live.stored.wakeToken) void this.rotateWake().then(() => this.metaChanged());
    // Its apps' storage counts go once its rows have: the same invite joined again is a chat of the same id. So do the
    // search's texts once more: that chat joined in the same tick, a search before the rows went read and kept them.
    void this.storage.deleteLink(linkId).finally(() => { this.chatSearch.forget(linkId); this.clearUnresolvedQuotes(linkId); this.quotesIndexed.delete(linkId); this.quotesOverflowed.delete(linkId); this.appShelf?.forgetScope(linkId); });
    void this.desk.forgetLink(linkId);
    // Ecash the contact has not taken is kept: the Wallet page offers it back, now that its bubble is gone.
    this.awaitingSoon();
    this.chatChanged(linkId);
  }

  renameLink({ linkId, label }: { linkId: string; label: string }): void {
    const live = this.links.get(linkId);
    if (!live) return;
    // One line of 48 characters at most, cut between code points (never through an emoji), as `groupName` does.
    const clean = sanitizeDisplayText(label.trim().replace(/\s+/gu, " "), 48)?.replace(/ {2,}/g, " ");
    live.stored = { ...live.stored, label: clean };
    void this.storage.patchLink(linkId, { label: live.stored.label });
    this.contactNamed(linkId);
  }

  /** `linkId`: a chat's, or `group:<id>` for a group on screen, whose edges then take native listeners as a chat on screen does. */
  setActiveLink({ linkId }: { linkId: string | null }): void {
    this.setOnScreen(linkId ? [linkId] : [], linkId);
  }

  /**
   * Every chat and group on screen, in any page (a host serving several pages hands the union of what each shows, and
   * drops a page's with the page). `opened`: the one a page just opened, which wakes as an opened chat does, even when
   * another page showed it already.
   */
  setOnScreen(linkIds: Iterable<string>, opened: string | null = null): void {
    const before = new Set(this.onScreen);
    const next = new Set(linkIds);
    // The ones left were in use until now.
    const now = Date.now();
    for (const id of before) if (!next.has(id)) this.openedAt.set(id, now);
    if (opened) this.openedAt.set(opened, now);
    this.onScreen.clear();
    for (const id of next) this.onScreen.add(id);
    const groupId = opened?.startsWith("group:") ? opened.slice("group:".length) : undefined;
    const chat = groupId === undefined ? opened : null;
    if (groupId !== undefined) this.groupOnScreen(groupId);
    // Opened while it waits for its turn to resume (`ResumeTurns`): it starts now, ahead of the line.
    if (chat) this.resumeTurns.now(chat);
    if (chat) void this.ensureNativeEndpoints(chat);
    // With automatic profiles on, a stale Nostr profile is refreshed when the chat is opened.
    if (chat && this.settings.nostr?.autoLoadProfiles) void this.nostrSocial.ledgerChanged(chat).catch(() => {});
    if (chat) this.hold.wake(chat);
    for (const [id, live] of this.links) live.link?.setChatActive(next.has(id));
    // Opening a chat is someone wanting to talk: reconnect now, not after the wait between attempts.
    if (chat) this.links.get(chat)?.link?.wake();
    // The chat on screen carries its connection story in the state; only chats entering or leaving screen change view.
    for (const id of before) if (!next.has(id) && this.links.has(id)) this.chatChanged(id);
    for (const id of next) if (!before.has(id) && this.links.has(id)) this.chatChanged(id);
    if (chat && this.links.has(chat)) this.chatChanged(chat);
    this.metaChanged();
  }

  /**
   * One look at another profile of this device for messages waiting for it (WISP 04 § Checking other profiles): reads
   * only, over this profile's read path, and only when that profile reads the same way. The UI paces it.
   */
  peekProfile({ profile, dbName }: { profile: string; dbName: string }): Promise<PeekResult> {
    return this.profilePeek.peek(profile, dbName);
  }

  /**
   * The window or tab is back in front: every chat looks now, and dropped ones reconnect at once. Back online
   * (`network`): relays left alone for failing on the old network are asked again at once.
   */
  wake(params: { network?: boolean } = {}): void {
    if (params.network) { this.transport.networkChanged?.(); this.directPath.reset(); }
    // An edge held native on the old network may try WebRTC again on its member's next return.
    if (params.network) { for (const off of this.edgeRtcOff.values()) off.held = false; this.edgeRtcRetried.clear(); }
    // A group link whose native listener failed to start on the old network tries again at the next tick, its wait anew.
    if (params.network) for (const failed of this.nativeFailed.values()) { failed.at = 0; failed.wait = 0; }
    for (const live of this.links.values()) live.link?.wake({ network: params.network });
    this.hold.wake();
    // An Ark, Bark or Spark wallet whose server stopped answering reads (or connects) now, not at the end of its wait;
    // a Fedimint federation waiting to be opened (joined) again is tried now.
    for (const network of WALLET_NETWORKS) for (const wallets of [this.arkWallets, this.barkWallets, this.sparkWallets, this.fedimintWallets]) wallets[network].wake();
    // A wallet source that could not be reached at start-up (no network yet, a server asleep) tries again.
    for (const network of WALLET_NETWORKS) { this.lightnings[network].wake(); this.bitcoins[network].sources.wake(); this.usdtWallets[network].wake(); }
  }

  exportLinks() {
    return [...this.links.values()].filter(({ stored }) => !stored.group).map(({ stored }) => ({
      profile: stored.profile,
      deliveryMode: stored.deliveryMode,
      seedB64: stored.seedB64,
      peerPubKeyZ32: stored.peerPubKeyZ32,
      encKeyB64: stored.encKeyB64,
      createdAt: stored.createdAt,
      inviteCode: stored.inviteCode,
      label: stored.label,
      ...(stored.hasChat && { hasChat: true as const }),
    }));
  }

  /**
   * The page keeps a chat for each of these links: noted on the link's record, which the page reads more surely than
   * its own storage. Its first-run import then never makes a second chat for the link (a restart whose storage read
   * empty listed every chat twice). A group's link has no chat of its own.
   */
  async noteChats({ linkIds }: { linkIds: string[] }): Promise<void> {
    if (!Array.isArray(linkIds)) return;
    for (const linkId of new Set(linkIds)) {
      const live = typeof linkId === "string" ? this.links.get(linkId) : undefined;
      if (!live || live.stored.group || live.stored.hasChat) continue;
      await this.storage.patchLink(linkId, { hasChat: true }, true);
      live.stored = { ...live.stored, hasChat: true };
    }
  }

  /**
   * `card`: a bot's status card (WISP 405 · Status Cards), checked here by the sender's rule; the text is its fallback,
   * written from the card when none is given. Only the headless runtime and SDKs send one: the app never offers it.
   */
  async sendMessage(params: { linkId: string; text: string; timestamp?: number; preview?: LinkPreview; replyTo?: string; card?: unknown; button?: string }): Promise<{ error: string | null; refused?: boolean; messageId?: string }> {
    const { linkId } = params;
    const card = params.card === undefined ? undefined : GhostlyNode.cardToSend(params.card);
    if (typeof card === "string") return { error: card, refused: true };
    const text = card && !(typeof params.text === "string" && params.text.trim()) ? statusCardText(card) : params.text;
    if (typeof text !== "string") return { error: "Nothing to send", refused: true };
    const live = await this.linkWhenAdded(linkId);
    const trimmed = text.trim();
    // What a compatibility chat's DHT cannot carry is refused before it is kept: it must not show as sent. Whatever
    // the link's state: one that has not started yet (a chat just added) has no data link either.
    const bytes = new TextEncoder().encode(trimmed).length;
    if (live && !live.stored.profile && !(live.link?.isDataLinkOpen && trimmed.length <= LIMITS.maxChatMessageBytes / 4) && bytes > MAX_DHT_TEXT_BYTES)
      return { error: `Message too large for DHT (${bytes} bytes, max ${MAX_DHT_TEXT_BYTES}). Try a shorter message or share a link instead.`, refused: true };
    // Limited mode starts no link (it dials nothing): a chat's text waits as it does for a contact away, and goes once
    // the check works (`leaveLimited` starts the links, the live link sends what waits). Refused as "You are offline",
    // it contradicted the banner's "Messages you write wait until then". A compatibility chat, which
    // keeps no waiting text, says the real reason.
    const waitsForCheck = !!live && !live.link && this.limitedMode && !!live.stored.profile;
    if (live && !live.link && this.limitedMode && !live.stored.profile) return { error: LIMITED_MODE_ERROR };
    if (!live || (!live.link && !waitsForCheck)) return { error: "You are offline" };
    if (!trimmed) return { error: null };

    // Picked here (the CLI, a bot): past what just came, so an answer written in the same millisecond goes below it.
    // Taken now, not when its row is stored: that counts a row of mine only up to the clock, so the next text sent in
    // this millisecond took this same place, and the two went out and showed in either order.
    const timestamp = params.timestamp ?? arrivalKey(Date.now(), this.placedAt.get(linkId));
    if (params.timestamp === undefined) this.placedAt.set(linkId, timestamp);
    // Sent: whatever this side was typing is done (the contact clears it on the message too).
    if (live.stored.profile) live.link?.setTyping(false);
    if (live.stored.profile) {
      // A reply names a message of this chat, as both sides know it (WISP 400 § Replies); anything else is refused.
      const found = params.replyTo === undefined ? undefined : await this.replyFor(linkId, params.replyTo);
      if (typeof found === "string") return { error: found, refused: true };
      // A button press (`pressButton`, WISP 406 · Message Buttons) is a reply naming the button, by an id that holds.
      if (params.button !== undefined && !(typeof params.button === "string" && BUTTON_ID.test(params.button) && found)) return { error: "No such button", refused: true };
      const reply = found && params.button !== undefined ? { ...found, button: params.button } : found;
      if (card) return this.sendChatText(live, trimmed, timestamp, undefined, reply, undefined, card);
      return this.sendChatText(live, trimmed, timestamp, params.preview === undefined ? undefined : parseLinkPreview(params.preview, trimmed), reply);
    }
    // A compatibility chat carries text only (WISP 402).
    if (card) return { error: "Status cards need a current chat; this compatibility chat sends text only.", refused: true };
    // A compatibility chat's records have no room for a reply (WISP 402): said, rather than sent without it.
    if (params.replyTo !== undefined) return { error: "Replies need a current chat; this compatibility chat sends text only.", refused: true };
    if (!live.link) return { error: "You are offline" };
    const via = live.link.isDataLinkOpen ? "datalink" : "pkarr";
    await this.storeMessage({ linkId, id: `me_${timestamp}`, text: trimmed, sender: "me", timestamp, via });
    const at = Date.now(), snapshot = pathSnapshot(live, via);
    const error = await live.link.sendMessage(trimmed, timestamp);
    await this.noteTextSend(linkId, { linkId, id: `me_${timestamp}`, text: trimmed, sender: "me", timestamp, via }, snapshot, at, error, live.link);
    if (!error) this.messageFeedback("sent", {linkId, id:`me_${timestamp}`, text:trimmed, sender:"me", timestamp, via});
    // The data link is reliable and ordered: sent means delivered.
    if (!live.stored.profile && !error && via === "datalink" && timestamp > live.peerAck) {
      live.peerAck = timestamp;
      this.chatChanged(linkId);
    }
    return { error, messageId: `me_${timestamp}` };
  }

  /**
   * Text in a chat (WISP 400): over layer 1 while live; on the DHT floor when it fits 256 bytes; held when
   * both sides allow it; otherwise kept as `waiting` ("Sends when live") and sent by itself, in order, once
   * the chat can carry it. Only what must never wait, or a security stop, is refused.
   */
  private async sendChatText(live: LiveLink, trimmed: string, timestamp: number, preview?: LinkPreview, reply?: MessageReply, forwarded?: number, card?: StatusCard): Promise<{ error: string | null; refused?: boolean; messageId?: string }> {
    const { link } = live, linkId = live.stored.id;
    if (!link && !this.limitedMode) return { error: "You are offline" };
    this.chatInUse(live);
    const bytes = new TextEncoder().encode(trimmed).length;
    if (bytes > LIMITS.maxChatMessageBytes) return { error: `Message exceeds ${LIMITS.maxChatMessageBytes} UTF-8 bytes.`, refused: true };
    // Within 16 KiB, but past the contact's frame limit once encoded (control characters): it would never arrive.
    if (!pairedMessageFits(timestamp, trimmed, reply && pairedWireReply(reply), forwarded, card)) return { error: PAIRED_FRAME_TOO_LARGE, refused: true };
    const stop = this.chatStopped(live);
    if (stop) return { error: stop };
    const answers = { ...(reply && { replyTo: reply }), ...(forwarded && { forwarded }), ...(card && { card }) };
    if (!link) {
      // Limited mode: no link yet (`sendMessage`). It waits for the check, then goes as a text waiting for the live link.
      const id = `me_${toBase64Url(randomBytes(16))}`, wireId = id.slice(3), reason = "Sent once Ghostly can check which device is active.";
      await this.storeMessage({ linkId, id, wireId, text: trimmed, sender: "me", timestamp, via: "datalink", delivery: "waiting", deliveryError: reason, ...(preview && { preview }), ...answers });
      await this.outboxFor(linkId).wait(id, reason);
      return { error: null, messageId: id };
    }
    // Someone else used the invite first: the contact reads nothing of this side's, so nothing waits to go either.
    if (!link.isDataLinkOpen && link.dhtDelivery?.inviteTaken) return { error: INVITE_TAKEN, refused: true };
    const wireId = toBase64Url(randomBytes(16)), id = `me_${wireId}`;
    const delivery = link.isDataLinkOpen ? "stream" : link.textDelivery === "dht" ? "dht" : "unavailable";
    // Not live: the contact's app may be closed. Wake it, if it shared how; it then connects and takes this message.
    if (delivery !== "stream") this.wakePeer(live);
    // A card rides with the row; the DHT floor and a hold carry its text alone (WISP 405 · Status Cards).
    let tooBig: string | undefined;
    if (delivery === "stream" || (delivery === "dht" && bytes <= DHT_TEXT_BYTES)) {
      const validationError = link.validateText(trimmed, timestamp, wireId, reply && pairedWireReply(reply));
      if (!validationError) {
        // On its way from the moment its row is being stored: a text sent meanwhile finds it and goes after it.
        await this.outboxFor(linkId).transmit(id, { storing: this.storeMessage({ linkId, id, wireId, text: trimmed, sender: "me", timestamp,
          via: delivery === "dht" ? "pkarr" : "datalink", delivery: "sending", ...(preview && { preview }), ...answers }) });
        // The durable row carries delivery errors and an explicit retry action.
        return { error: null, messageId: id };
      }
      if (/Payment tokens|does not match/.test(validationError)) return { error: validationError, refused: true };
      // Within 256 bytes, but not within the packet once sealed: the floor never carries it, whatever goes before it.
      if (/packet budget/.test(validationError)) tooBig = validationError;
    }
    if (this.holdingFor(live) && bytes <= HOLD_LIMITS.maxTextBytes) {
      // Longer than the DHT carries, and both sides allow held items: it waits in this device's storage, sealed for them.
      await this.storeMessage({ linkId, id, wireId, text: trimmed, sender: "me", timestamp, via: "hold", delivery: "sending", ...(preview && { preview }), ...answers,
        ...(card && { cardRestore: "due" as const }) });
      // The durable row carries the outcome; the promise only says whether it could start.
      void this.hold.hold(linkId, { kind: "text", id: wireId, messageId: id, bytes, timestamp }).catch(() => {});
      return { error: null, messageId: id };
    }
    // Kept in a chat that never goes live (DHT only, on either side), it waited for good as behind an earlier text, and
    // the ones written after it went first: it is shortened. Otherwise it goes once live, as an edit that long does
    // (`editMessage`) and a text past the 256 bytes does: refused, its words were given back while a longer one waited.
    if (tooBig && GhostlyNode.dhtByChoice(live)) return { error: tooBig, refused: true };
    const reason = tooBig ? DHT_TEXT_WAITS : delivery === "dht" && bytes <= DHT_TEXT_BYTES ? "Waits for the text before it to be confirmed."
      : delivery === "dht" ? `Longer than the ${DHT_TEXT_BYTES} bytes the DHT carries: it is sent when you are live.`
      : "Sent when your contact is reachable.";
    await this.storeMessage({ linkId, id, wireId, text: trimmed, sender: "me", timestamp, via: "datalink", delivery: "waiting", deliveryError: reason, ...(preview && { preview }), ...answers });
    await this.outboxFor(linkId).wait(id, reason);
    return { error: null, messageId: id };
  }

  /**
   * Why a reply to `messageId` in this chat or group (`group:<id>`) would be refused, or null: the check `sendFile` and
   * `sendGroupFile` make (`replyFor`), asked by a caller that would copy a file in first. Not a promise: the message
   * may be deleted in between, and the send checks again.
   */
  async replyRefusal(linkId: string, messageId: string): Promise<string | null> {
    const found = await this.replyFor(linkId, messageId);
    return typeof found === "string" ? found : null;
  }

  /**
   * The message of a chat a reply answers, by its id here or the id both sides know it by (`replyRef`): what the
   * reply keeps of it, or why there is nothing to reply to. A group's reply needs the author's member key too.
   * Read alone by its id, or a chat's `peer_`/`me_` row for a wire id, as `resolveReply` does: a group's message goes
   * by its row's id, so a miss there is not here; a chat's file of mine or payment is read alone by its time
   * (`rowsNamed`), and any other row among those that go by another id than their own (`unkeyedRowsOf`, read once in a
   * run): each id no row goes by read the whole chat, 0.8-1.2 s at 100,000 messages. A chat not loaded is read whole.
   */
  private async replyFor(linkId: string, messageId: unknown): Promise<MessageReply | string> {
    if (typeof messageId !== "string" || !messageId) return "No message to reply to";
    const group = linkId.startsWith("group:");
    let original = await this.storage.getMessage(linkId, messageId);
    for (const rowId of group || original ? [] : [`peer_${messageId}`, `me_${messageId}`, ...await this.rowsNamed(linkId, messageId)]) {
      if (original) break;
      const row = await this.storage.getMessage(linkId, rowId);
      if (row && replyRef(row) === messageId) original = row;
    }
    const ref = original && replyRef(original);
    if (!original || !ref) return "That message is not in this chat, or cannot be replied to";
    if (group && !original.member) return "That message cannot be replied to";
    return replyToOriginal(original, ref);
  }

  /**
   * A received reply, or one sent before its original was here, against this chat's own history: the original found
   * here gives the line and the author (and it is then checked); one not found keeps what the wire said, unchecked.
   * Resolved via primary keys and `StoragePort` secondary indexes (`rowsNamed` / `findByReplyTo`), never scanning the
   * chat's whole history.
   */
  private async resolveReply(message: StoredMessage): Promise<StoredMessage> {
    const reply = message.replyTo;
    if (!reply || reply.messageId) return message;
    const group = message.linkId.startsWith("group:");
    // A chat deleted in this run has no history left to look in, and its row is not stored (`storeNewMessage`).
    const gone = () => !group && !this.links.has(message.linkId) && this.removedChats.has(message.linkId);
    if (gone()) return message;
    let original: StoredMessage | undefined;
    for (const rowId of group ? [reply.id] : [`peer_${reply.id}`, `me_${reply.id}`]) {
      if (gone()) return message;
      const row = rowId === message.id ? undefined : await this.storage.getMessage(message.linkId, rowId);
      if (row && replyRef(row, group) === reply.id) { original = row; break; }
    }
    // Deleted for everyone (mine, the contact's or a member's): as the sweep leaves a reply already here, "Original
    // message deleted". A group's message goes by its own id. A chat's keeps its row's id when its reference names it
    // (`peer_`/`me_`), else the reference, which names no row here either (a file of mine, kept by its time).
    if (!original && group && this.groups.isRemoved(message.linkId.slice("group:".length), reply.id)) return { ...message, replyTo: { ...reply, snippet: "", messageId: reply.id } };
    const live = group ? undefined : this.links.get(message.linkId)?.stored;
    if (!original && live?.removedRefs?.includes(reply.id)) {
      const row = [`peer_${reply.id}`, `me_${reply.id}`].find(id => live.deletedIds?.includes(id));
      return { ...message, replyTo: { ...reply, snippet: "", messageId: row ?? reply.id, from: reply.from ?? (row?.startsWith("peer_") ? "peer" : "me") } };
    }
    if (!original && !group && !gone()) {
      for (const rowId of await this.rowsNamed(message.linkId, reply.id)) {
        if (gone()) return message;
        const row = rowId === message.id ? undefined : await this.storage.getMessage(message.linkId, rowId);
        if (row && replyRef(row, false) === reply.id) { original = row; break; }
      }
      if (!original && !gone()) original = await this.findRowByReplyRef(message.linkId, reply.id, message.id);
    }
    if (!original) return message;
    const resolved: StoredMessage = { ...message, replyTo: { ...replyToOriginal(original, reply.id), ...(reply.member && !original.member && { member: reply.member }), ...(reply.button && { button: reply.button }) } };
    // A press on one of my buttons (WISP 406 · Message Buttons), when it is still open for this person. Whether this
    // person already answered with a `once` button is what the presses taken on that message say (`oncePress`): a bot's
    // buttons with no `once` among them take each press as a plain reply costs, however long the chat.
    const pressed = buttonPress(resolved, original, []);
    const press = pressed && messageButtons(original)?.buttons.some(b => b.once) ? await this.oncePress(resolved, original) : pressed;
    return press ? { ...resolved, press } : resolved;
  }

  /**
   * A press on a message of mine with a `once` button: refused when this member's earlier press of it with a `once`
   * button is still here. Seeded at the message's first press via `findByReplyTo` (`byLinkReplyTo`, never scanning the
   * whole chat or group), then kept in `cardPresses`.
   */
  private async oncePress(reply: StoredMessage, original: StoredMessage): Promise<MessagePress | undefined> {
    const key = `${reply.linkId}\n${original.id}`;
    let presses = this.cardPresses.get(key);
    if (!presses) {
      const read = new Map<string, { id: string; button: string }[]>();
      for (const row of await this.storage.findByReplyTo(reply.linkId, original.id)) {
        if (row.sender !== "peer" || row.press?.messageId !== original.id) continue;
        read.set(row.member ?? "", [...(read.get(row.member ?? "") ?? []), { id: row.id, button: row.press.button }]);
      }
      // Two first presses at once both read; the one kept first stays, so no press taken meanwhile is lost.
      presses = this.cardPresses.get(key) ?? read;
      this.cardPresses.set(key, presses);
    }
    const member = reply.member ?? "", card = messageButtons(original);
    const earlier = (presses.get(member) ?? []).filter(p => p.id !== reply.id && card?.buttons.find(b => b.id === p.button)?.once).map(p => p.id);
    const rows = (await this.storage.getMessagesById(reply.linkId, earlier)).filter((row): row is StoredMessage => !!row);
    const press = buttonPress(reply, original, rows);
    if (press) presses.set(member, [...(presses.get(member) ?? []).filter(p => p.id !== reply.id), { id: reply.id, button: press.button }]);
    return press;
  }

  /** A paired row's reply as it goes on the wire again (a resend, a hold). */
  /** `localStorage["ghostly-test-no-edit"]`: this app offers no edit/1, as an older one (the e2e's old contact). A test build only. */
  private static testNoEdit(): boolean {
    return testSwitch("ghostly-test-no-edit") === "1";
  }
  /**
   * Whether the contact's capability record lists `ratchet/1` (WISP 4xx): the record read this run, or else the last one
   * kept with the chat (the run's is cleared while offline and on a restart of the chat's transports).
   */
  private peerRatchets(live: LiveLink): boolean {
    return !!(live.caps?.peer ?? live.stored.capsState?.peer)?.capabilities.includes(RATCHET_CAPABILITY);
  }
  /** An e2e run playing an app from before forward secrecy (WISP 4xx): no ratchet/1, no ratchet, as that app. A release build ignores the key. */
  private static testNoRatchet(): boolean {
    try { return testBuild() && typeof localStorage !== "undefined" && localStorage.getItem("ghostly-test-no-ratchet") === "1"; } catch { return false; }
  }

  private static wireReply(message: StoredMessage): WireReply | undefined {
    return message.replyTo && pairedWireReply(message.replyTo);
  }

  /** The chat is on the DHT by choice: this side's DHT only, or the contact's (its records say so). It goes live for neither. */
  private static dhtByChoice(live: LiveLink | undefined): boolean {
    return live?.stored.deliveryMode === "dht" || live?.link?.dhtDelivery?.peerMode === "dht";
  }

  /**
   * A status card a caller asks to send, by the sender's rule (WISP 405 · Status Cards), or why it cannot go. A removal
   * is only ever an edit of the card's own message (WISP 405 § Removing a card), never a message of its own.
   */
  private static cardToSend(raw: unknown, edit = false): StatusCard | string {
    const checked = checkStatusCard(raw);
    if ("error" in checked) return `Status card: ${checked.error}`;
    if (checked.card.kind === "removed" && !edit) return "Status card: a removal is an edit of the card's message";
    return checked.card;
  }

  /** Whether a removal (WISP 405 § Removing a card) takes back the card this message of mine carries: its kind and id. */
  private static removes(card: StatusCard, message: StoredMessage | undefined): boolean {
    return card.kind !== "removed" || (message?.sender === "me" && message.card?.kind === card.of && message.card.id === card.id);
  }

  /**
   * A chat stopped by a security rejection (a stream authenticated a participation key other than the pinned one):
   * nothing goes until the person acts. Another key on the DHT or the link's signals is ignored instead (WISP 400).
   */
  private chatStopped(live: LiveLink): string | null {
    if (live.pairing?.keyMismatch) return live.pairing.error ?? "This chat stopped: your contact's key changed.";
    return null;
  }

  /**
   * Edits a text of mine in a 1:1 chat (WISP 400 § Edits): the new text shows here at once, and goes to the contact
   * (`editsFor`) once the chat is live and both sides offer edit/1. Only texts, at most `MAX_EDITS_PER_MESSAGE` times each,
   * and never empty (deleting is for that). What an edit says is checked like a message: its length, its preview.
   */
  async editMessage(params: { linkId: string; messageId: string; text: string; preview?: LinkPreview; mentions?: GroupMention[]; card?: unknown }): Promise<{ error: string | null; refused?: boolean; missing?: boolean; messageId?: string; note?: string }> {
    const { linkId } = params;
    // `missing`, once the message was looked for: whether the chat has none by that id or wire id, said with each
    // refusal so the CLI tells a message not there from one it cannot edit without reading for it again.
    const looked: { missing?: boolean } = {};
    const refuse = (error: string) => ({ error, refused: true, ...looked });
    // A card's update (WISP 405 · Status Cards): the whole new card, and its fallback text unless one is given.
    const card = params.card === undefined ? undefined : GhostlyNode.cardToSend(params.card, true);
    if (typeof card === "string") return refuse(card);
    if (card && !(typeof params.text === "string" && params.text.trim())) params = { ...params, text: statusCardText(card) };
    const notRemoved = "Status card: a removal takes back a task or routine of yours with that id, on its own message";
    // A group's (WISP 902 § Edits): said to its members, with the mentions the new text keeps or adds.
    if (typeof linkId === "string" && linkId.startsWith("group:")) {
      if (card && typeof params.messageId === "string" && !GhostlyNode.removes(card, await this.storage.getMessage(linkId, params.messageId))) return refuse(notRemoved);
      const mentions = Array.isArray(params.mentions) ? params.mentions : [];
      return card ? this.groupEdits.edit(linkId.slice("group:".length), params.messageId, params.text, mentions, card) : this.groupEdits.edit(linkId.slice("group:".length), params.messageId, params.text, mentions);
    }
    const live = this.links.get(linkId);
    if (!live) return refuse("No such chat");
    if (!live.stored.profile) return refuse("Editing needs a current chat; this compatibility chat cannot edit.");
    if (live.stored.group) return refuse("No such chat");
    if (typeof params.messageId !== "string" || typeof params.text !== "string") return refuse("No message to edit");
    // By its id here, else by its wire id (what a bot keeps from `send`), each row read alone (`rowsByWireId`).
    const named = await this.storage.getMessage(linkId, params.messageId), wired = named ? [] : await this.rowsByWireId(live, params.messageId);
    const message = named ?? wired.find(m => m.sender === "me");
    looked.missing = !named && !wired.length;
    if (!message || !canEdit(message)) return refuse("Only your own text messages can be edited");
    if (card && !GhostlyNode.removes(card, message)) return refuse(notRemoved);
    const text = params.text.trim();
    if (!text) return refuse("An edit cannot be empty. Delete the message instead.");
    if (isJoinNotice(text)) return refuse("An edit cannot read as a join notice.");
    if (new TextEncoder().encode(text).length > LIMITS.maxChatMessageBytes) return refuse(`Message exceeds ${LIMITS.maxChatMessageBytes} UTF-8 bytes.`);
    const stop = this.chatStopped(live);
    if (stop) return { error: stop };
    const preview = card || params.preview === undefined ? undefined : parseLinkPreview(params.preview, text);
    if (text === message.text && (preview?.u ?? "") === (message.preview?.u ?? "") && JSON.stringify(card ?? null) === JSON.stringify(message.card ?? null)) return { error: null, messageId: message.id };
    // A message with a card takes more edits: a bot updates a long task often (WISP 405 · Status Cards).
    const seq = (message.edit?.seq ?? 0) + 1, most = card ? STATUS_CARD_LIMITS.edits : MAX_EDITS_PER_MESSAGE;
    if (seq > most) return refuse(`This message was edited ${most} times, the most one takes.`);
    // As a send is (`pairedMessageFits`): within 16 KiB, an edit's frame can still pass what the contact's session takes.
    if (!pairedEditFits({ id: "A".repeat(22), e: seq, ts: Date.now(), m: text, ...(card && { sc: card }) })) return refuse(PAIRED_FRAME_TOO_LARGE);
    const at = Date.now();
    // On the DHT floor an edit goes as a text with its element (WISP 403 § Edits), which the packet may not carry: it
    // waited there for good with no reason said, and the contact kept the old text. A chat that never goes live (DHT
    // only, on either side) refuses it as a text is refused; otherwise it goes once live, and the answer says so.
    const tooBig = !card && message.wireId && this.takesDhtEdits(live) ? live.link?.dhtEditTooBig({ id: message.wireId, e: seq, ts: at, m: text }) : null;
    if (tooBig && GhostlyNode.dhtByChoice(live)) return refuse(tooBig);
    const edited = withEdit(message, { seq, at, text, preview, card, pending: true });
    await this.storage.patchMessage(linkId, message.id, () => ({ text: edited.text, edit: edited.edit, preview: edited.preview, card: edited.card }));
    await this.notePendingEdit(linkId, message.id, true);
    await this.messagesChanged(linkId, [message.id]);
    const edits = this.editsFor(linkId);
    edits.edited(message.id);
    void edits.flush().catch(() => {});
    return { error: null, messageId: message.id, ...(tooBig && { note: DHT_EDIT_WAITS }) };
  }

  /**
   * An edit from the contact (WISP 400 § Edits), already checked on the session that authenticated it. It can only
   * change the contact's own messages: the id is looked up among them, never among mine. True: confirm it (shown, not
   * newer than what shows, or its message was deleted here); false: its message is not here yet, and it waits a minute.
   */
  private async receiveEdit(linkId: string, edit: WireEdit): Promise<boolean> {
    const live = this.links.get(linkId);
    if (!live?.stored.profile || live.stored.group) return false;
    // A blocked contact's is confirmed and dropped: what shows of its messages stays as it was.
    if (this.blockedChat(live.stored)) return true;
    const id = `peer_${edit.id}`;
    // A refused payment's line is the app's (`shared/refusals.ts`), under an id the contact's payment gave its time to:
    // no edit or removal of the contact's takes it.
    if (isRefusalId(id)) return true;
    // A removal names the contact's message by its wire id, which a message of mine goes by too: one naming mine takes
    // no reference, or the replies quoting mine would lose its line and its pin would go.
    const ref = edit.rm && !await this.namesMine(linkId, edit.id);
    if (live.stored.deletedIds?.includes(id)) {
      // Deleted here before its author deleted it for everyone: the replies here that quote it still lose its line, and
      // a pin of it goes.
      if (ref) {
        this.quoteSweeps.add(linkId, id, replyRef({ id, linkId }));
        if (!live.stored.removedRefs?.includes(edit.id)) {
          live.stored = { ...live.stored, removedRefs: withRemovedRef(live.stored.removedRefs, edit.id) };
          this.pinRemoved(linkId, edit.id);
          await this.writeDeletions(linkId, { removedRefs: live.stored.removedRefs });
          this.chatChanged(linkId);
        }
      }
      return true;
    }
    // The contact deleted its message for everyone (WISP 400 § Delete for everyone): forgotten as a delete here is, a
    // file and its transfer included, and at once when it is not here yet, so it is taken as gone when it comes.
    if (edit.rm) {
      const message = await this.storage.getMessage(linkId, id);
      // Under an id a payment, request or refusal line takes (`payments.ts`: the frame's time, `_refused` after it,
      // `spent_` and a token's digest): never forgotten, here or not yet, or a contact could hide the line of a payment
      // or request it sends next, or the line that says I refused one, which carries no `paymentId` for `canRemove` to
      // read. A removal never takes those. No text or file has such an id.
      if (PAYMENT_LINE_ID.test(edit.id)) return true;
      if (!message || canRemove(message)) await this.forgetMessage(linkId, id, ref && (message ?? true));
      return true;
    }
    const message = await this.storage.getMessage(linkId, id);
    if (!message) { this.editBuffer.hold(linkId, edit); return false; }
    await this.applyPeerEdit(linkId, message, edit);
    return true;
  }

  /**
   * The contact's edit on its message here, when it is newer than what shows. Not a new message: no sound, no unread, no
   * move. A card's update is paced: at most one applied per message a second, the highest number winning.
   */
  private async applyPeerEdit(linkId: string, message: StoredMessage, edit: WireEdit): Promise<void> {
    if (!takesPeerEdit(message, edit.m) || (message.edit?.seq ?? 0) >= edit.e) return;
    if (edit.sc) return this.cardEdits.take(`${linkId}\n${message.id}`, edit.e, () => this.applyPeerEditNow(linkId, message, edit));
    return this.applyPeerEditNow(linkId, message, edit);
  }

  private async applyPeerEditNow(linkId: string, message: StoredMessage, edit: WireEdit): Promise<void> {
    const updated = await this.storage.patchMessage(linkId, message.id, current => {
      if (!takesPeerEdit(current, edit.m) || (current.edit?.seq ?? 0) >= edit.e) return null;
      const now = Date.now();
      const next = withEdit(current, { seq: edit.e, at: heardTime(edit.ts, now), heardAt: now, text: edit.m, preview: edit.pv, card: edit.sc });
      return { text: next.text, edit: next.edit, preview: next.preview, card: next.card };
    });
    if (updated) await this.messagesChanged(linkId, [message.id]);
  }

  /** The contact's capability record says its app takes edits on the DHT floor too (WISP 403 § Edits). */
  private takesDhtEdits(live: LiveLink | undefined): boolean {
    return !!live?.caps?.peer?.capabilities.includes(EDIT_CAPABILITY);
  }

  /**
   * A card of mine went on the DHT floor or into a hold, which carry its text alone (WISP 405 · Status Cards, WISP 406 ·
   * Message Buttons): the card is due to go again live. Once: a row that had it restored already stays so.
   */
  private async cardWentBare(linkId: string, message: Pick<StoredMessage, "id" | "card" | "cardRestore" | "buttonsRestore">): Promise<void> {
    if (!message.card || message.cardRestore || message.buttonsRestore) return;
    const due = await this.storage.patchMessage(linkId, message.id, current => current.sender === "me" && current.card && !current.cardRestore && !current.buttonsRestore ? { cardRestore: "due" } : null);
    if (due) {
      void this.links.get(linkId)?.cardsDue?.then(known => known.add(message.id), () => {});
      void this.notePendingCardDue(linkId, message.id, true).catch(() => {});
    }
  }

  /** `cardsDue`: a chat loaded at the start has them from that read; any other reads its recent window once in a run. */
  private cardsDueOf(live: LiveLink): Promise<Set<string>> {
    return live.cardsDue ??= this.readRecentWindow(live.stored.id, Date.now() - CARD_RESTORE_MS).then(({ messages }) => new Set(messages.filter(cardDue).map(m => m.id)),
      error => { live.cardsDue = undefined; throw error; });
  }

  /** The session capability a contact's app lists when it shows a card of this kind, so a restore edit reads as a card there. */
  private static cardCapability(card: StatusCard): string {
    return card.kind === "buttons" ? BUTTONS_CAPABILITY : card.kind === "app" ? APPS_CAPABILITY : STATUS_CARD_CAPABILITY;
  }

  /**
   * Cards the contact may not have (WISP 405 · Status Cards, WISP 406 · Message Buttons): a message whose text went on
   * the DHT floor or into a hold reached the contact as text alone, and a copy under the same id that comes live later
   * is taken as the one already there. An app card or a finished task gets no later update to carry its card. So once
   * the chat is live with an app that shows the kind (`buttons/1`, `status-card/1`, `apps/1`) and takes edits, each such
   * message goes again as an edit of its card alone: the same text, so no version and no edit mark. Once per message (the
   * row says so, across restarts); the edit queue carries it (a card's edit goes only live, and a later edit of the
   * author's replaces it, the highest number winning). A contact whose app does not show the kind (it would drop the card
   * and mark the text edited) gets none: the row waits for one that does. Bounded: only the newest message of each card
   * (kind and id: a bot may send a task again as a new message), the newest `CARD_RESTORE_MOST` such cards of the last
   * `CARD_RESTORE_MS`; the others are given up. The edit queue spaces them (`CARD_RESTORE_GAP_MS`), so a reconnect does
   * not burst. The edit is marked `restore`: the bot's own event stream says nothing of it, while its number counts, so a
   * later edit of the bot's takes the next one.
   */
  private async restoreCards(linkId: string): Promise<void> {
    const live = this.links.get(linkId), link = live?.link;
    const offers = link?.sessionOffers.peer;
    if (!live?.stored.profile || live.stored.group || !link?.supportsEdits || !offers) return;
    // None due (nearly every chat): the history is not read. Each session that opened read it, 220 ms at 10,000
    // messages on the CLI's store.
    const due = await this.cardsDueOf(live);
    if (!due.size) return;
    const since = Date.now() - CARD_RESTORE_MS;
    const asked = new Set(due);
    const { messages: recent } = await this.readRecentWindow(linkId, since);
    const byId = new Map(recent.map(m => [m.id, m] as const));
    const missingDue = [...asked].filter(id => !byId.has(id));
    if (missingDue.length) {
      for (const row of await this.storage.getMessagesById(linkId, missingDue)) {
        if (row) byId.set(row.id, row);
      }
    }
    const mine = [...byId.values()].filter(m => m.sender === "me").sort((a, b) => b.timestamp - a.timestamp);
    // What the read found due stays known; an id it did not (deleted, or restored meanwhile) is let go. One due since stays.
    for (const id of asked) due.delete(id);
    for (const message of mine) if (cardDue(message)) due.add(message.id);
    const changed: string[] = [];
    // Only the newest message of each card goes again: an older one of the same card is an older version, given up.
    const cards = new Set<string>();
    let kept = 0;
    for (const message of mine) {
      const key = message.card && `${message.card.kind}\n${message.card.id}`;
      const superseded = !!key && cards.has(key);
      if (key) cards.add(key);
      if ((message.cardRestore ?? message.buttonsRestore) !== "due") continue;
      const stale = superseded || kept++ >= CARD_RESTORE_MOST || message.timestamp < since;
      if (!stale && message.card && !offers.includes(GhostlyNode.cardCapability(message.card))) continue;
      const at = Date.now();
      const patched = await this.storage.patchMessage(linkId, message.id, current => {
        if (current.sender !== "me" || (current.cardRestore ?? current.buttonsRestore) !== "due") return null;
        const done = { cardRestore: "sent" as const, buttonsRestore: undefined };
        const seq = (current.edit?.seq ?? 0) + 1;
        // Too old, its card gone since (an edit that left none), or no edit left to carry it: nothing to restore.
        if (stale || !current.card || !current.wireId || seq > STATUS_CARD_LIMITS.edits) return done;
        // An update of the author's already on its way carries the card.
        if (current.edit?.pending) return done;
        const next = withEdit(current, { seq, at, text: current.text, preview: current.preview, card: current.card, pending: true });
        return { edit: { ...next.edit!, restore: true }, ...done };
      });
      // Restored, given up, or not due any more: none of them is due again.
      due.delete(message.id);
      void this.notePendingCardDue(linkId, message.id, false).catch(() => {});
      if (patched?.edit?.pending) {
        await this.notePendingEdit(linkId, message.id, true);
        changed.push(message.id);
        this.editsFor(linkId).edited(message.id);
      }
    }
    if (changed.length) await this.messagesChanged(linkId, changed);
  }

  /**
   * `restoreCards`, then what waits goes. One look at a time per chat, at most once per `CARD_RESTORE_EVERY_MS`: asked
   * again while one runs or within the gap, one more look goes once it is over, and what waits still goes at once (the
   * edit queue reads the history once a run).
   */
  private restoreCardsSoon(linkId: string): void {
    const flush = () => this.editsFor(linkId).flush().catch(() => {});
    let state = this.cardRestores.get(linkId);
    if (!state) this.cardRestores.set(linkId, state = { at: -Infinity, busy: false, again: false });
    if (state.busy) { state.again = true; return; }
    const wait = state.at + cardRestoreTiming.everyMs - Date.now();
    if (wait > 0) {
      state.timer ??= setTimeout(() => { state.timer = undefined; if (this.cardRestores.get(linkId) === state) this.restoreCardsSoon(linkId); }, wait);
      void flush();
      return;
    }
    state.busy = true;
    state.at = Date.now();
    void this.restoreCards(linkId).catch(() => {}).then(flush).finally(() => {
      state.busy = false;
      if (state.again && this.cardRestores.get(linkId) === state) { state.again = false; this.restoreCardsSoon(linkId); }
    });
  }

  /** My edits in one 1:1 chat on their way to the contact. */
  private editsFor(linkId: string): EditQueue {
    let queue = this.editQueues.get(linkId);
    if (!queue) {
      // My removals on their way read as rows of mine with an edit pending (`engine/removals.ts`).
      const removals = () => this.links.get(linkId)?.stored.removals ?? [];
      queue = new EditQueue({
        read: async () => [...await this.storage.getMessages(linkId), ...removals().map(r => removalRow(linkId, r))],
        rows: async ids => {
          const found = await this.storage.getMessagesById(linkId, ids);
          return found.map((row, i) => { const removal = row ? undefined : removals().find(r => r.id === ids[i]); return row ?? (removal && removalRow(linkId, removal)); });
        },
        ready: () => {
          const live = this.links.get(linkId), link = live?.link;
          return !!link && (link.supportsEdits || (link.textDelivery === "dht" && this.takesDhtEdits(live)));
        },
        send: (edit, message) => {
          const live = this.links.get(linkId), link = live?.link;
          if (!link) return "You are offline";
          // On the DHT floor an edit follows its message's receipt: the contact must have the message to find it.
          if (!link.isDataLinkOpen && message.delivery && message.delivery !== "delivered") return "Waits for its message's receipt";
          return link.sendEdit(edit, { dht: this.takesDhtEdits(live) });
        },
        receiptMs: () => this.links.get(linkId)?.link?.isDataLinkOpen ? 20_000 : DHT_MESSAGE_TTL,
        settle: async (messageId, seq) => {
          // A removal confirmed (or given up on): nothing of it is left to say.
          const live = this.links.get(linkId), removal = live?.stored.removals?.find(r => r.id === messageId);
          if (live && removal) {
            if (removal.e !== seq) return;
            live.stored = { ...live.stored, removals: live.stored.removals!.filter(r => r.id !== messageId) };
            // Relaxed: a confirmation lost to a power cut only says the removal again, which the contact takes once.
            await this.writeDeletions(linkId, { removals: live.stored.removals }, true);
            return;
          }
          const updated = await this.storage.patchMessage(linkId, messageId, current => {
            if (!current.edit?.pending || current.edit.seq !== seq) return null;
            const { pending: _done, ...edit } = current.edit;
            return { edit };
          });
          if (updated) {
            await this.notePendingEdit(linkId, messageId, false);
            await this.messagesChanged(linkId, [messageId]);
          }
        },
      });
      this.editQueues.set(linkId, queue);
    }
    return queue;
  }

  async retryMessage({ linkId, messageId }: { linkId: string; messageId: string }): Promise<void> {
    const live = this.links.get(linkId);
    if (!live?.stored.profile) throw new Error("Retry is only available for paired chat messages");
    const message = await this.storage.getMessage(linkId, messageId);
    if (message?.via === "hold") {
      // Its item again if it is still known; held anew (a fresh sequence, the same message id) if it was dropped.
      if (await this.hold.retry(linkId, messageId)) return;
      if (!this.holdingFor(live)) throw new Error("Held messages need S3 storage (Profile → Backups) and a contact that allows them.");
      await this.storage.updateDelivery(linkId, messageId, "sending");
      await this.messagesChanged(linkId, [messageId]);
      const item = message.file ? { kind: "file" as const, id: message.file.id.slice(`${linkId}-out-`.length), ref: message.file.id, bytes: message.file.size }
        : message.paymentId ? { kind: "pay-req" as const, id: message.paymentId, ref: message.paymentId, bytes: 1024 }
        : { kind: "text" as const, id: message.wireId ?? messageId.replace(/^me_/, ""), bytes: new TextEncoder().encode(message.text).length };
      await this.hold.hold(linkId, { ...item, messageId, timestamp: message.timestamp });
      return;
    }
    await this.outboxFor(linkId).transmit(messageId, { manual: true });
  }

  /** The contact is away, and both sides chose to hold what is sent meanwhile (WISP 404). */
  private holdingFor(live: LiveLink): boolean {
    // Holding dials nobody: it works in DHT only too (WISP 404, revision 0.2).
    return !!live.stored.profile && !!live.link && !live.link.isDataLinkOpen && this.hold.canHold(live.stored.id);
  }

  /** Store-and-forward in one chat: offered in the handshake, told to a connected contact at once. */
  async setChatHold({ linkId, enabled }: { linkId: string; enabled: boolean }): Promise<void> {
    const live = this.links.get(linkId);
    if (!live?.stored.profile || typeof enabled !== "boolean") throw new Error("Held messages need a paired chat");
    await this.hold.setEnabled(linkId, enabled);
    live.link?.setHoldSupport(enabled, live.stored.hold?.outSeq);
    this.capsChanged(linkId);
    this.chatChanged(linkId);
  }

  private outboxFor(linkId: string): Outbox {
    let outbox = this.outboxes.get(linkId);
    if (!outbox) {
      const chat = this.links.get(linkId)?.stored, oneToOne = !!chat?.profile && !chat.group;
      outbox = new Outbox({
        read: () => this.storage.getMessages(linkId),
        get: id => this.storage.getMessage(linkId, id),
        getMany: ids => this.storage.getMessagesById(linkId, ids),
        update: async (id, delivery, error, extra) => {
          // A receipt marks the row and notes its time in one write. As `db.updateDelivery`: a row with no delivery
          // state gets none, and one already delivered keeps its mark and the time of its first receipt.
          if (delivery === "delivered") await this.storage.patchMessage(linkId, id, message => message.delivery === "delivered" ? null
            : { ...(message.delivery && { ...extra, delivery, deliveryError: error }), details: { ...message.details, receiptAt: Date.now() } }, true);
          else await this.storage.updateDelivery(linkId, id, delivery, error, extra);
          if (oneToOne) {
            const stillOutbox = extra?.via !== "hold" && (delivery === "sending" || delivery === "sent" || delivery === "queued" || delivery === "waiting");
            void this.notePendingOutbox(linkId, id, stillOutbox).catch(() => {});
          }
          if (delivery === "sent" || delivery === "delivered") {
            const message = await this.storage.getMessage(linkId, id);
            if (message) this.messageFeedback("sent", message);
          }
          await this.messagesChanged(linkId, [id]);
        },
      }, async message => {
        const live = this.links.get(linkId), link = live?.link;
        if (!link) return "You are offline. It is sent again once you are back.";
        // The path as it is when the message goes: the details keep it, whatever the session does after.
        const at = Date.now(), snapshot = pathSnapshot(live, message.via);
        const reply = GhostlyNode.wireReply(message);
        const error = message.card ? await link.sendMessage(message.text, message.timestamp, message.wireId, message.preview, reply, message.forwarded, message.card)
          : message.forwarded ? await link.sendMessage(message.text, message.timestamp, message.wireId, message.preview, reply, message.forwarded)
          : reply ? await link.sendMessage(message.text, message.timestamp, message.wireId, message.preview, reply)
          : await link.sendMessage(message.text, message.timestamp, message.wireId, ...(message.preview ? [message.preview] : []));
        await this.noteTextSend(linkId, message, snapshot, at, error, link);
        // On the DHT floor a card goes as its text alone: it goes again once live (`restoreCards`).
        if (!error && message.via === "pkarr") await this.cardWentBare(linkId, message);
        // No relay took it and none may hold it: it has not left this device (the outbox lets it wait, cancellable).
        if (error && message.via === "pkarr" && message.wireId && link.dhtWentNowhere(message.wireId)) return new NotSent(error);
        // The contact's windows have no room for it yet: it did not go, and waits in its place for room (`MessagePace`).
        if (error === MESSAGE_PACED) return new NotSent(error, MESSAGE_PACED);
        return error;
      }, message => message.via === "pkarr" ? DHT_MESSAGE_TTL : 20_000, message => {
        const pending = this.links.get(linkId)?.stored.dhtDeliveryState?.pending;
        return message.via === "pkarr" && pending && pending.message[0] === message.wireId ? pending.expires : undefined;
      }, { resender: {
        // Only while the chat can carry it: a live link, or the DHT path with nothing else awaiting a receipt.
        // In a live chat, what already went through the DHT fallback waits for the live link. A chat on the DHT by
        // choice, either side's, has no live link to wait for: there it goes on the DHT again.
        ready: message => {
          const live = this.links.get(linkId), link = live?.link;
          // A file that waits for the live link goes when the link carries text: in its place among the texts. Before
          // that its offer goes on the DHT floor, once, when the contact's app takes it there (WISP 403 § Files).
          if (message.file && !message.wireId) return (!!link?.isDataLinkOpen && link.textDelivery === "stream") || this.fileFloorReady(live, message);
          if (message.via === "pkarr" && !GhostlyNode.dhtByChoice(live) && link?.textDelivery !== "stream") return false;
          return !!link?.canSendText && link.textRoom && !!message.wireId && !link.validateText(message.text, message.timestamp, message.wireId, GhostlyNode.wireReply(message));
        },
        requeueExpired: () => !GhostlyNode.dhtByChoice(this.links.get(linkId)),
        // A 1:1 chat's files that wait for the live link go with its texts; a group edge's go as before (`sendWaiting`).
        ...(oneToOne && { sendFile: (message: StoredMessage, cancelled: () => boolean) => this.sendWaitingFile(linkId, message, cancelled) }),
        via: message => {
          const delivery = this.links.get(linkId)?.link?.textDelivery;
          return delivery === "dht" ? "pkarr" : delivery === "stream" ? "datalink" : message.via;
        },
        // The contact stays away and both sides allow held items: store-and-forward takes it, under the same id.
        divert: async message => {
          const live = this.links.get(linkId), bytes = new TextEncoder().encode(message.text).length;
          if (!live || !this.holdingFor(live) || !message.wireId || message.file || message.paymentId || bytes > HOLD_LIMITS.maxTextBytes) return false;
          await this.storage.updateDelivery(linkId, message.id, "sending", undefined, { via: "hold", resendUntil: undefined });
          if (oneToOne) void this.notePendingOutbox(linkId, message.id, false).catch(() => {});
          await this.cardWentBare(linkId, message);
          await this.messagesChanged(linkId, [message.id]);
          void this.hold.hold(linkId, { kind: "text", id: message.wireId, messageId: message.id, bytes, timestamp: message.timestamp }).catch(() => {});
          return true;
        },
      } });
      this.outboxes.set(linkId, outbox);
    }
    return outbox;
  }

  /**
   * Forgets one message here: its row, the bytes of the file it carried, and
   * its id, so the peer republishing it does not bring it back. Nothing goes
   * out on the wire — the peer keeps its own copy.
   */
  /**
   * One message's details view (WISP 400 § Message details): the row and its record, the chat's public keys and
   * session, the file or payment it stands for. Nothing that opens the chat is in it.
   */
  async messageDetails({ linkId, messageId }: { linkId: string; messageId: string }): Promise<MessageDetailsView | null> {
    if (typeof linkId !== "string" || typeof messageId !== "string") throw new Error("Chat not found");
    const message = await this.storage.getMessage(linkId, messageId);
    if (!message) return null;
    const live = this.links.get(linkId), stored = live?.stored;
    const group = linkId.startsWith("group:") ? (await this.storage.getGroups()).find(g => g.id === linkId.slice("group:".length)) : undefined;
    const file = message.file ? await fileStore.get(message.file.id) : undefined;
    const payment = message.paymentId ? this.desk.views()[message.paymentId] : undefined;
    return composeDetails(message, {
      link: live && stored && {
        // A paired chat's sender key is its participation key; a compatibility chat's is its address on the DHT.
        stored, myKey: participationKeyOf(live) ?? live.myPubKeyZ32,
        verified: !!stored.pairedPeerKey && (stored.peerTrust ? stored.peerTrust.verifiedKey === stored.pairedPeerKey : true),
        transportNow: live.link?.isDataLinkOpen ? live.pairing?.transport : undefined, relayedNow: !!live.link?.relayedPath, rttNowMs: live.link?.rttMs,
      },
      file, payment, group: group && { id: group.id, profile: group.community ? "community" : "mesh" },
    });
  }

  /** Adds to a message's details record, whatever the row's delivery state. Nothing is pushed for it: the view asks. */
  private noteDetails(linkId: string, id: string, change: (details: MessageDetails, message: StoredMessage) => MessageDetails): Promise<void> {
    return this.storage.patchMessage(linkId, id, message => ({ details: change(message.details ?? {}, message) }), true).then(() => {}, () => {});
  }

  /** One send of a text on its details: the path, the frame and its size, and the DHT envelope when that was the way. */
  private noteTextSend(linkId: string, message: StoredMessage, snapshot: PathSnapshot, at: number, error: string | null, link: GhostLink): Promise<void> {
    const plaintextBytes = utf8Encode(message.text).length;
    const send: MessageSend = { at, ...snapshot, result: error ? "failed" : "sent", ...(error && { error }) };
    const published = snapshot.path === "dht" ? link.dhtDelivery?.lastPublished : undefined;
    const dht = published && published.id === message.wireId ? published : undefined;
    const wire: MessageDetails["wire"] = snapshot.path === "dht" ? { frame: "_dm envelope", protocol: "dht-text/1", plaintextBytes, ...(dht && { wireBytes: dht.packetBytes }) }
      : snapshot.path === "legacy-dht" ? { frame: "_msgs record", protocol: "legacy/1", plaintextBytes }
      : snapshot.path === "legacy-datalink" ? { frame: "m", protocol: "legacy/1", plaintextBytes }
      : { frame: "paired-message", protocol: "chat/1", plaintextBytes, wireBytes: utf8Encode(pairedMessageFrame(message.wireId ?? "", message.timestamp, message.text, message.preview, GhostlyNode.wireReply(message), message.forwarded, message.card)).length };
    return this.noteDetails(linkId, message.id, details => ({ ...withSend(details, send), ...(!error && { sentAt: at, wire }),
      ...(dht && { dht: { seq: dht.seq, issued: dht.issued, expires: dht.expires, packetBytes: dht.packetBytes, nonce: dht.nonce, recordKey: dht.recordKey, records: dht.records } }) }));
  }

  /** A received text's frame, and the envelope it came in when the DHT floor carried it. */
  private static receivedTextDetails(paired: boolean, message: IncomingMessage): MessageDetails {
    const plaintextBytes = utf8Encode(message.text).length;
    if (message.via === "pkarr") {
      const p = message.packet, batch = message.batch;
      if (paired) return { wire: { frame: "_dm envelope", protocol: "dht-text/1", plaintextBytes, ...(p && { wireBytes: p.packetBytes }) },
        ...(p && { dht: { seq: p.seq, issued: p.issued, expires: p.expires, packetBytes: p.packetBytes, nonce: p.nonce, recordKey: p.recordKey, records: p.records } }) };
      return { wire: { frame: "_msgs record", protocol: "legacy/1", plaintextBytes, ...(batch && { wireBytes: batch.encryptedPayloadLength }) },
        ...(batch && { dht: { issued: batch.packetTimestamp, records: batch.rawRecordNames } }) };
    }
    if (!paired) return { wire: { frame: "m", protocol: "legacy/1", plaintextBytes } };
    return { wire: { frame: "paired-message", protocol: "chat/1", plaintextBytes, wireBytes: utf8Encode(pairedMessageFrame(message.id ?? "", message.timestamp, message.text, message.preview, undefined, message.forwarded, message.card)).length } };
  }

  /** A held item's fate, on its message: stored for the contact (with the item's place in the mailbox), failed, or picked up. */
  private noteHold(linkId: string, messageId: string, state: "sending" | "held" | "delivered" | "failed", error?: string): Promise<void> {
    const now = Date.now(), entry = this.links.get(linkId)?.stored.hold?.outbox.find(e => e.messageId === messageId);
    const facts = entry && { seq: entry.seq, bytes: entry.bytes, expires: entry.expires };
    if (state === "held") return this.noteDetails(linkId, messageId, details => ({ ...withSend(details, { at: now, path: "hold", result: "sent" }), heldAt: now, sentAt: now,
      wire: { ...details.wire, frame: "GHLD bundle", protocol: "hold/1", ...(facts?.bytes && { wireBytes: facts.bytes }) }, ...(facts && { hold: facts }) }));
    if (state === "failed") return this.noteDetails(linkId, messageId, details => withSend(details, { at: now, path: "hold", result: "failed", ...(error && { error }) }));
    if (state === "delivered") return this.noteDetails(linkId, messageId, details => ({ ...details, receiptAt: now }));
    return Promise.resolve();
  }

  /**
   * The message that carries a file, read by its id: a file of mine is `me_<its time>`, a received one is named by its
   * wire id (files/3, a held file) or by its sender's time (files/2). The chat's history is read only when none of
   * those rows carries it, so a file costs the same in a long chat as in a short one.
   */
  private async fileMessage(linkId: string, fileId: string): Promise<StoredMessage | undefined> {
    const stored = await fileStore.get(fileId).catch(() => undefined);
    const at = stored?.metadata?.timestamp, wireId = stored?.wireId;
    const ids = !stored ? [] : fileId.startsWith(`${linkId}-out-`) ? [`me_${at}`] : [`peer_${wireId}`, `peer_${at}`, `peer_${at}_${wireId}`];
    for (const id of ids) {
      const message = await this.storage.getMessage(linkId, id);
      if (message?.file?.id === fileId) return message;
    }
    return this.storage.findByFileId(linkId, fileId);
  }

  /**
   * A file transfer ended: when, on the message that carries the file. `again`: it ended in an earlier run and is shown
   * again as the chat connects, so what its message says of its end stays (only a receipt it never got is given).
   */
  private async noteFileEnd(linkId: string, fileId: string, error?: string, again = false): Promise<void> {
    const message = await this.fileMessage(linkId, fileId);
    if (!message) return;
    const now = Date.now();
    if (!again) await this.noteDetails(linkId, message.id, details => error
      ? (message.sender === "me" && details.sends?.length ? { ...details, sends: details.sends.map((s, i) => i === details.sends!.length - 1 ? { ...s, result: "failed", error } : s) } : details)
      : { ...details, completedAt: now, ...(message.sender === "me" && { receiptAt: now }) });
    // The contact's last acknowledgement comes once the file is stored there (files/2 after it is written, files/3 once
    // its digest checked out): its receipt. A file that went over the live session carries no delivery state while it
    // goes, so the receipt gives it two ticks, as a text gets from its own (WISP 401).
    if (!error && message.sender === "me" && message.delivery !== "delivered") {
      const marked = await this.storage.patchMessage(linkId, message.id, m => m.delivery === "delivered" ? null : { delivery: "delivered", deliveryError: undefined });
      if (marked) {
        void this.notePendingOutbox(linkId, message.id, false).catch(() => {});
        await this.messagesChanged(linkId, [message.id]);
        this.chatChanged(linkId);
      }
    }
  }

  /**
   * The message of mine that carries a payment or a request, read by its id: `me_<the time the desk keeps for it>`.
   * The chat's history is read only when that row does not carry it, so it costs the same in a long chat as in a short one.
   * A contact's request or payment is never on a message of mine: nothing is read for it (the payee says a paid request
   * is paid again at each reconnect, `PaymentDesk.replay`).
   */
  private async paymentMessage(linkId: string, paymentId: string): Promise<StoredMessage | undefined> {
    const payment = this.desk.payment(paymentId);
    if (payment?.direction === "in") return undefined;
    const at = payment?.createdAt;
    const message = at === undefined ? undefined : await this.storage.getMessage(linkId, `me_${at}`);
    if (message?.sender === "me" && message.paymentId === paymentId) return message;
    return this.storage.findByPaymentId(linkId, paymentId, { sender: "me" });
  }

  /**
   * The contact's app answered for a payment of mine (`pay-res`): its message gets two ticks, as a text gets from its
   * receipt. A payment goes with no delivery state of its own, so its mark read one tick for good. 1:1 chats only: a
   * group's payments live in the group's history, under other ids.
   */
  private async notePaymentReceipt(linkId: string, paymentId: string): Promise<void> {
    const message = await this.paymentMessage(linkId, paymentId);
    if (!message || message.delivery === "delivered") return;
    const marked = await this.storage.patchMessage(linkId, message.id, m => m.delivery === "delivered" ? null : { delivery: "delivered", deliveryError: undefined });
    if (marked) {
      void this.notePendingOutbox(linkId, message.id, false).catch(() => {});
      await this.messagesChanged(linkId, [message.id]);
      this.chatChanged(linkId);
    }
  }

  /** `everyone`: whether it is deleted for everyone, a waiting text the outbox already handed to the link; else only here. */
  deleteMessage({ linkId, messageId }: { linkId: string; messageId: string }): { everyone: boolean } {
    // The chat's outbox never sends it from now on, whatever its retry in progress read (`Outbox.cancel`). Cancel sending
    // that comes once that retry handed the waiting text to the link is too late to stop it: it may be out, so it is
    // deleted for everyone (its removal goes after it), never gone here and kept by the contact.
    if (this.outboxes.get(linkId)?.cancel(messageId)) {
      void this.removeMessage({ linkId, messageId }).then(({ refused }) => refused ? this.forgetMessage(linkId, messageId) : undefined).catch(() => {});
      return { everyone: true };
    }
    void this.forgetMessage(linkId, messageId);
    return { everyone: false };
  }

  /**
   * Deletes a message of mine for everyone (WISP 400 § Delete for everyone): it goes from this device at once, as a delete
   * here does, and its removal goes to the contact as the message's last edit, said again until confirmed, live only.
   * One that never left is only deleted. Never a payment, a request or a notice. A group's goes through `GroupEdits`;
   * its `e` is the removal's edit number, for `groupTaken`.
   */
  async removeMessage({ linkId, messageId }: { linkId: string; messageId: string }): Promise<{ error: string | null; refused?: boolean; e?: number }> {
    const refuse = (error: string) => ({ error, refused: true });
    if (linkId.startsWith("group:")) return this.groupEdits.removeMine(linkId.slice("group:".length), messageId);
    const live = this.links.get(linkId);
    if (!live?.stored.profile || live.stored.group) return refuse("Only a chat with a contact deletes a message for everyone");
    const message = await this.storage.getMessage(linkId, messageId);
    if (!message || message.sender !== "me") return refuse("Only your own messages can be deleted for everyone");
    if (!canRemove(message)) return refuse("A payment, a request or a notice cannot be deleted for everyone");
    const out = `${linkId}-out-`;
    const wireId = message.wireId ?? (message.file?.id.startsWith(out) ? message.file.id.slice(out.length) : undefined);
    // Never left this device: deleting it here is all there is, unless the outbox's retry of it handed it to the link
    // meanwhile (`Outbox.cancel`, which also keeps it from going from now on): then it may be out, and its removal goes.
    const going = this.outboxes.get(linkId)?.cancel(messageId) ?? false;
    // A waiting file of mine whose offer went on the DHT floor may be in the contact's chat (its bubble waits there for
    // the bytes): it left, and its removal goes, or the contact kept it as "Cancelled by the sender". So
    // may one whose offer is being said there now (a relay publication of seconds): its row says so only once it is done.
    const onFloor = !!message.file && (message.fileOnFloor === "sent" || message.fileOnFloor === "seen" || this.floorSaying.has(message.file.id));
    if (!wireId || (message.delivery === "waiting" && !going && !onFloor)) { await this.forgetMessage(linkId, messageId, message); return { error: null }; }
    const removal: Removal = { id: messageId, wireId, e: removalNumber(message.edit?.seq), at: Date.now(), pending: true };
    live.stored = { ...live.stored, removals: withRemoval(live.stored.removals, removal) };
    const written = this.writeDeletions(linkId, { removals: live.stored.removals });
    // Its id to `deletedIds` goes in the same write of the chat's row (forgetMessage adds it before its first await).
    const forgot = this.forgetMessage(linkId, messageId, message);
    await written;
    await forgot;
    const edits = this.editsFor(linkId);
    edits.edited(messageId);
    void edits.flush().catch(() => {});
    return { error: null };
  }

  /** Whether my removal of this message of a 1:1 chat is still on its way to the contact (`removeMessage`). */
  removalPending({ linkId, messageId }: { linkId: string; messageId: string }): boolean {
    return !!this.links.get(linkId)?.stored.removals?.some(r => r.id === messageId);
  }

  /** The messages of a 1:1 chat whose removal of mine is still on its way to the contact, by id (`removeMessage`). */
  removalsPending({ linkId }: { linkId: string }): string[] {
    return (this.links.get(linkId)?.stored.removals ?? []).map(r => r.id);
  }

  /** A chat's row write of its removals and deleted ids waiting to go, by chat (`writeDeletions`). */
  private readonly deletionWrites = new Map<string, { patch: Partial<StoredLink>; relaxed: boolean; done: Promise<void> }>();
  /** The last such write of each chat, which the next one follows. */
  private readonly deletionTail = new Map<string, Promise<void>>();

  /**
   * Writes a chat's `removals` and `deletedIds` to its row, merged with any other change of them not written yet: one
   * write of the row for what a burst changed, not one per change. The row carries up to 500 removals on their way and
   * the last 500 deleted ids, rewritten whole each time: a CLI daemon deleting 300 messages for everyone wrote 19.5 MB of
   * journal and synced it 1,207 times, a removal and its id written apart, then each receipt again. The
   * values are `live.stored`'s at the time of the call, so the newest of each field wins. `relaxed` (no disk sync of its
   * own, `db.patchLink`) holds only while every change merged into the write is.
   */
  private async notePendingEdit(linkId: string, messageId: string, pending: boolean): Promise<void> {
    const live = this.links.get(linkId);
    if (!live || live.stored.group) return;
    const current = live.stored.pendingEdits ?? [];
    const has = current.includes(messageId);
    if (pending === has) return;
    const next = pending ? [...current, messageId].slice(-500) : current.filter(id => id !== messageId);
    const pendingEdits = next.length ? next : undefined;
    live.stored = { ...live.stored, pendingEdits };
    await this.writeDeletions(linkId, { pendingEdits }, !pending);
  }

  private async notePendingOutbox(linkId: string, messageId: string, pending: boolean): Promise<void> {
    const live = this.links.get(linkId);
    if (!live || live.stored.group) return;
    const current = live.stored.pendingOutbox ?? [];
    const has = current.includes(messageId);
    if (pending === has) return;
    const next = pending ? [...current, messageId].slice(-5_000) : current.filter(id => id !== messageId);
    const pendingOutbox = next.length ? next : undefined;
    live.stored = { ...live.stored, pendingOutbox };
    await this.writeDeletions(linkId, { pendingOutbox }, true);
  }

  private async notePendingCardDue(linkId: string, messageId: string, pending: boolean): Promise<void> {
    const live = this.links.get(linkId);
    if (!live || live.stored.group) return;
    const current = live.stored.pendingCardsDue ?? [];
    const has = current.includes(messageId);
    if (pending === has) return;
    const next = pending ? [...current, messageId].slice(-500) : current.filter(id => id !== messageId);
    const pendingCardsDue = next.length ? next : undefined;
    live.stored = { ...live.stored, pendingCardsDue };
    await this.writeDeletions(linkId, { pendingCardsDue }, true);
  }

  private writeDeletions(linkId: string, patch: Pick<Partial<StoredLink>, "removals" | "deletedIds" | "removedRefs" | "pendingEdits" | "pendingOutbox" | "pendingCardsDue" | "unresolvedQuotes" | "unresolvedQuotesOverflowed">, relaxed = false): Promise<void> {
    const waiting = this.deletionWrites.get(linkId);
    if (waiting) { Object.assign(waiting.patch, patch); waiting.relaxed &&= relaxed; return waiting.done; }
    const entry = { patch: { ...patch } as Partial<StoredLink>, relaxed, done: Promise.resolve() };
    this.deletionWrites.set(linkId, entry);
    entry.done = (this.deletionTail.get(linkId) ?? Promise.resolve()).catch(() => {}).then(() => {
      this.deletionWrites.delete(linkId);
      return this.storage.patchLink(linkId, entry.patch, entry.relaxed);
    });
    this.deletionTail.set(linkId, entry.done);
    void entry.done.catch(() => {}).then(() => { if (this.deletionTail.get(linkId) === entry.done) this.deletionTail.delete(linkId); });
    return entry.done;
  }

  /**
   * A 1:1 chat's message `ref` was deleted for everyone: its pin is marked so (`StoredPin.removed`), shown as unpinned
   * however many removals come after and push `ref` out of `removedRefs`. Written at once, not merged with a burst's
   * write: a newer pin taken meanwhile writes after it.
   */
  private pinRemoved(linkId: string, ref: string): void {
    const live = this.links.get(linkId), pin = live?.stored.pin;
    if (!live || pin?.id !== ref || pin.removed) return;
    live.stored = { ...live.stored, pin: { ...pin, removed: true } };
    void this.storage.patchLink(linkId, { pin: live.stored.pin }).catch(() => {});
  }

  /** Whether a 1:1 chat's wire id names a message of mine: here, deleted here, removed, or a file or payment of mine. */
  private async namesMine(linkId: string, wireId: string): Promise<boolean> {
    const stored = this.links.get(linkId)?.stored, row = `me_${wireId}`;
    if (stored?.deletedIds?.includes(row) || stored?.removals?.some(r => r.id === row || r.wireId === wireId)) return true;
    if ((await this.storage.getMessage(linkId, row))?.sender === "me") return true;
    for (const id of await this.rowsNamed(linkId, wireId)) if ((await this.storage.getMessage(linkId, id))?.sender === "me") return true;
    return false;
  }

  /**
   * Forgets one message of a chat on this device, the bytes of its file and any transfer of it, and keeps its id so a
   * copy that comes again is not stored: a delete here, or the contact's own removal (WISP 400 § Delete for everyone),
   * also of a message not here yet. `removed`: deleted for everyone (its row, when the caller read it), so the replies
   * here that quote it lose its line too, and a pin of it goes (`removedRefs`, and marked on the pin for good).
   */
  private async forgetMessage(linkId: string, messageId: string, removed: StoredMessage | boolean = false): Promise<void> {
    const live = this.links.get(linkId);
    if (!live) return;
    const ref = removed ? replyRef(removed === true ? { id: messageId, linkId } : removed) : undefined;
    const hadPendingEdit = !!live.stored.pendingEdits?.includes(messageId);
    const nextPendingEdits = hadPendingEdit ? live.stored.pendingEdits!.filter(id => id !== messageId) : undefined;
    const hadPendingOutbox = !!live.stored.pendingOutbox?.includes(messageId);
    const nextPendingOutbox = hadPendingOutbox ? live.stored.pendingOutbox!.filter(id => id !== messageId) : undefined;
    const hadPendingCardDue = !!live.stored.pendingCardsDue?.includes(messageId);
    const nextPendingCardsDue = hadPendingCardDue ? live.stored.pendingCardsDue!.filter(id => id !== messageId) : undefined;
    const unresolvedChanged = this.deleteUnresolvedQuoteId(linkId, messageId);
    const nextUnresolved = unresolvedChanged ? this.serializeUnresolvedQuotes(linkId) : undefined;
    live.stored = {
      ...live.stored,
      deletedIds: withDeletedId(live.stored.deletedIds, messageId),
      ...(ref && { removedRefs: withRemovedRef(live.stored.removedRefs, ref) }),
      ...(hadPendingEdit && { pendingEdits: nextPendingEdits!.length ? nextPendingEdits : undefined }),
      ...(hadPendingOutbox && { pendingOutbox: nextPendingOutbox!.length ? nextPendingOutbox : undefined }),
      ...(hadPendingCardDue && { pendingCardsDue: nextPendingCardsDue!.length ? nextPendingCardsDue : undefined }),
      ...(unresolvedChanged && { unresolvedQuotes: nextUnresolved }),
    };
    if (ref) this.pinRemoved(linkId, ref);
    void this.writeDeletions(linkId, {
      deletedIds: live.stored.deletedIds,
      ...(ref && { removedRefs: live.stored.removedRefs }),
      ...(hadPendingEdit && { pendingEdits: live.stored.pendingEdits }),
      ...(hadPendingOutbox && { pendingOutbox: live.stored.pendingOutbox }),
      ...(hadPendingCardDue && { pendingCardsDue: live.stored.pendingCardsDue }),
      ...(unresolvedChanged && { unresolvedQuotes: live.stored.unresolvedQuotes }),
    }).catch(() => {});
    void this.hold.forget(linkId, messageId).catch(() => {});

    const message = await this.storage.getMessage(linkId, messageId);
    // A text of mine still on the DHT floor, or an edit of it, leaves it (`withdrawDht`): the floor went on saying it for
    // minutes to a contact whose removal never goes there, and the chat's row kept its words. Awaited last, once the row
    // is gone: the floor's queue may hold a read of the away contact's mailbox (3 to 10 s), which the row waited out.
    const withdrawn = message?.sender === "me" && message.wireId && (!live.link || live.link.dhtHolds(message.wireId)) ? this.withdrawFromFloor(live, message.wireId) : undefined;
    // A row of the contact's in the joined line's words that goes here was stored first: no later one is that line.
    if (message && contactJoinRow(message) && !live.stored.group && !live.stored.peerSpoke) {
      this.contactSpoke.add(live);
      live.stored = { ...live.stored, peerSpoke: true };
      await this.storage.patchLink(linkId, { peerSpoke: true }).catch(() => {});
    }
    // A request not known to have reached the contact (waiting for live, held and not picked up, its hold failed) is
    // withdrawn with its message: the next session must not send it.
    if (message?.paymentId && message.delivery && message.delivery !== "sent" && message.delivery !== "delivered") await this.desk.withdraw(message.paymentId).catch(() => {});
    // A contact's receipt still waiting for its money is dropped with its message: its request can take another.
    if (message?.paymentId && message.sender === "peer") await this.desk.dropReceipt(message.paymentId).catch(() => {});
    // A file whose offer went on the floor, deleted before it went live: the contact's bubble is told on the next session.
    if (message?.sender === "me" && message.file && message.delivery === "waiting" && (message.fileOnFloor === "sent" || message.fileOnFloor === "seen")) {
      await this.withdrawFloorFile(live, message.file.id.slice(`${linkId}-out-`.length));
    }
    if (message?.file) {
      const stored = await fileStore.get(message.file.id);
      // Only what the peer sent counts against the room it has here.
      // (A file only said on the DHT floor brought no byte, and counted none.)
      if (stored && !stored.wire3 && !stored.announced && (stored.direction === "in" || (!stored.direction && message.sender === "peer"))) {
        live.files.receivedBytes = Math.max(0, live.files.receivedBytes - storedSize(stored));
      }
      // A files/3 transfer still going ends on both sides.
      this.fileDesk.forget(linkId, message.file.id);
      await removeStored(message.file.id);
      this.transfers.delete(message.file.id);
    }
    await this.storage.deleteMessage(linkId, messageId);
    // The line of a payment of mine gone: ecash not taken yet is offered back on the Wallet page (`sentWithoutLine`).
    if (message?.sender === "me" && message.paymentId) this.awaitingSoon();
    live.lastMessageAt = (await this.storage.getMessagePage(linkId, { limit: 1 })).messages[0]?.timestamp ?? 0;
    // Its quotes cost no read of the chat each (`QuoteSweeps`): a contact can send and remove, or name ids that never were.
    if (removed) this.quoteSweeps.add(linkId, messageId, replyRef(message ?? { id: messageId, linkId }));
    await this.messagesChanged(linkId, [messageId]);
    // Its chat's view alone is built again (its last message, its pin): a delete built every chat's and group's view.
    this.chatChanged(linkId);
    await withdrawn;
  }

  /**
   * Messages deleted for everyone leave no line of them here (WISP 400 § Delete for everyone): the replies of the chat
   * that quote one keep the quote's id and who wrote it, which say it was deleted, and lose its snippet. Resolved via
   * `byLinkReplyTo` (`findByReplyTo`) plus tracked unresolved quote ids (`unresolvedQuotes`), never scanning full history.
   */
  private async forgetQuotes(linkId: string, removed: RemovedQuotes): Promise<string[]> {
    const byRef = new Map<string, string>();
    for (const [id, ref] of removed) if (ref !== undefined) byRef.set(ref, id);
    // The removed message a reply quotes: by its id here, or by the reference both sides know it by, which a 1:1 chat's
    // message of mine and one of the contact's may share: a quote that says who wrote it takes only that side's.
    const side = (id: string) => id.startsWith("peer_") ? "peer" : id.startsWith("me_") ? "me" : undefined;
    const byReference = (reply: MessageReply) => { const id = byRef.get(reply.id); return id === undefined || !reply.from || !side(id) || side(id) === reply.from ? id : undefined; };
    const quoted = (reply: MessageReply | undefined) => !reply ? undefined : reply.messageId !== undefined && removed.has(reply.messageId) ? reply.messageId : byReference(reply);
    // A member's reply in a group keeps the frame it came in to hand on (`StoredMessage.frame`), the line sealed in it: it
    // goes too, as the epoch's secret that opens it is in this profile. The reply's author still hands it on.
    const framed = (m: StoredMessage) => !!m.frame && m.sender !== "me";
    const removedEntries = [...removed.entries()];
    const indexedBatches = await Promise.all(removedEntries.map(([targetId]) => this.storage.findByReplyTo(linkId, targetId)));
    if (byRef.size && !this.quotesIndexed.has(linkId)) {
      // Unindexed scope (such as a group loaded with a 256-row window before its first quote sweep, or a direct unit call):
      // page backward via `getMessagePage` until `UNRESOLVED_QUOTES_MAX` newest unresolved replies are collected (noting
      // overflow if a 501st unresolved reply exists), never calling `getMessages`.
      this.clearUnresolvedQuotes(linkId);
      const newestUnresolved: StoredMessage[] = [];
      let overflowed = this.quotesOverflowed.has(linkId);
      for (let before: { timestamp: number; id: string } | undefined; ;) {
        const page = await this.storage.getMessagePage(linkId, { limit: CHAT_BOOT_WINDOW, before });
        for (let i = page.messages.length - 1; i >= 0; i--) {
          const m = page.messages[i]!;
          if (m.replyTo && m.replyTo.messageId === undefined) {
            if (newestUnresolved.length < UNRESOLVED_QUOTES_MAX) newestUnresolved.push(m);
            else {
              overflowed = true;
              break;
            }
          }
        }
        const oldest = page.messages[0];
        if (!page.more || !oldest || overflowed) break;
        before = { timestamp: oldest.timestamp, id: oldest.id };
      }
      if (overflowed) this.quotesOverflowed.add(linkId);
      for (let i = newestUnresolved.length - 1; i >= 0; i--) this.trackUnresolvedQuote(newestUnresolved[i]!);
      this.quotesIndexed.add(linkId);
      if (linkId.startsWith("group:")) {
        const groupId = linkId.slice("group:".length);
        const group = this.groups.record(groupId);
        if (group) {
          group.quotesIndexed = true;
          const serialized = this.serializeUnresolvedQuotes(linkId);
          if (serialized) group.unresolvedQuotes = serialized;
          else delete group.unresolvedQuotes;
          if (this.quotesOverflowed.has(linkId)) group.unresolvedQuotesOverflowed = true;
          else delete group.unresolvedQuotesOverflowed;
          this.groups.saveGroupLight(groupId);
        }
      } else {
        this.persistUnresolvedQuotes(linkId);
      }
    }
    const unresolvedMap = this.unresolvedQuotes.get(linkId);
    const unresolvedIds = new Set<string>();
    if (unresolvedMap) {
      for (const ref of byRef.keys()) {
        const set = unresolvedMap.get(ref);
        if (set) for (const id of set) unresolvedIds.add(id);
      }
    }
    const unresolvedRows = unresolvedIds.size
      ? (await this.storage.getMessagesById(linkId, [...unresolvedIds])).filter((m): m is StoredMessage => !!m)
      : [];
    const overflowRows: StoredMessage[] = [];
    const needOverflowScan =
      this.quotesOverflowed.has(linkId) &&
      removedEntries.some(
        ([, ref], idx) =>
          ref !== undefined &&
          !indexedBatches[idx]!.length &&
          (!unresolvedMap?.get(ref)?.size || unresolvedMap.get(ref)!.size >= UNRESOLVED_QUOTES_MAX),
      );
    if (needOverflowScan) {
      for (let before: { timestamp: number; id: string } | undefined; ;) {
        const page = await this.storage.getMessagePage(linkId, { limit: CHAT_BOOT_WINDOW, before });
        for (const m of page.messages) {
          if (m.replyTo && m.replyTo.messageId === undefined && quoted(m.replyTo) !== undefined) {
            overflowRows.push(m);
          }
        }
        const oldest = page.messages[0];
        if (!page.more || !oldest) break;
        before = { timestamp: oldest.timestamp, id: oldest.id };
      }
    }
    const seen = new Set<string>();
    const candidates: StoredMessage[] = [];
    for (const m of [...indexedBatches.flat(), ...unresolvedRows, ...overflowRows]) {
      if (seen.has(m.id)) continue;
      seen.add(m.id);
      candidates.push(m);
    }
    candidates.sort((a, b) => a.timestamp - b.timestamp || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
    const ids = candidates.filter(m => { const id = quoted(m.replyTo); return id !== undefined && (m.replyTo!.snippet || m.replyTo!.messageId !== id || framed(m)); }).map(m => m.id);
    if (!ids.length) return [];
    await this.storage.patchMessages(linkId, ids, m => { const id = quoted(m.replyTo); return id === undefined ? null : { replyTo: { ...m.replyTo!, snippet: "", messageId: id }, ...(framed(m) && { frame: undefined }) }; });
    let pruned = false;
    for (const id of ids) {
      if (this.deleteUnresolvedQuoteId(linkId, id)) pruned = true;
    }
    if (pruned) this.persistUnresolvedQuotes(linkId);
    return ids;
  }

  /**
   * The replies of a chat or a group that quote `message`, gone here, lose its line now, not at the sweep that comes
   * within `QUOTE_SWEEP_MS` (or never, for a delete here): the CLI's `message delete --purge`, before the store folds.
   * Purges of one chat at once share its reads (`QuotePurges`).
   */
  async forgetQuotesOf(message: StoredMessage): Promise<void> {
    await this.quotePurges.purge(message.linkId, message.id, replyRef(message));
    // A group's saved state, without the frame it kept of the message (`Groups.removed`), written now: saved within a
    // second otherwise, after the fold, which kept the state before it.
    if (message.linkId.startsWith("group:")) await this.groups.flush();
  }

  /** Local id of a file we send: the id on the wire is ours too, but lives in its own key space. */
  private static outgoingFileId(linkId: string, wireId: string): string {
    return `${linkId}-out-${wireId}`;
  }

  /**
   * Sends a file, or sends it again (the same `timestamp`). `replyTo` quotes a message of the chat (WISP 401 § Replies),
   * as a text reply does; sent again, the file keeps the reply its message has (`transferFile`). Without a reply, it
   * does what it does before any wait, so a second call for the same file finds it already transferring. `forwarded`:
   * the hop count of a forwarded file (WISP 400 § Forwards), kept with its message and sent with it every time.
   * Refused before anything could start (offline, a stopped chat, a contact whose app takes no files): the transfer
   * says failed, no message is kept, and the call rejects with the reason, so whoever asked can say it.
   */
  async sendFile({ linkId, file, timestamp, replyTo, forwarded: hops }: { linkId: string; file: MessageFile; timestamp: number; replyTo?: string; forwarded?: number }): Promise<void> {
    let reply: MessageReply | undefined;
    if (replyTo !== undefined) {
      const found = await this.replyFor(linkId, replyTo);
      if (typeof found === "string") throw new Error(found);
      reply = found;
    }
    const forwarded = readForwarded(hops);
    const answers = { ...(reply && { replyTo: reply }), ...(forwarded && { forwarded }) };
    const wire = reply && pairedWireReply(reply);
    // Only a chat still being added is waited for: otherwise nothing is awaited here, as said above. One waiting for its
    // turn to resume starts now (`ResumeTurns`).
    this.resumeTurns.now(linkId);
    const live = this.linksAdding.has(linkId) ? await this.linkWhenAdded(linkId) : this.links.get(linkId);
    const fail = (error: string) => {
      const transfer = { state: "failed" as const, transferred: 0, size: file.size, error };
      this.transfers.set(file.id, transfer);
      void fileStore.updateTransfer(file.id, transfer).catch(() => {});
      this.metaChanged();
    };
    const refuse = (error: string): never => { fail(error); throw new Error(error); };
    if (!live?.link) return refuse("You are offline");
    if (this.transfers.get(file.id)?.state === "transferring") return;
    const wireId = file.id.slice(`${linkId}-out-`.length);
    if (file.id !== GhostlyNode.outgoingFileId(linkId, wireId)) return refuse("Invalid file id");
    // Sent, as a text is: whatever this side was typing or recording (a voice note) is done.
    this.setTyping({ linkId, typing: false });
    // A file too large to hold waits for the chat to be live instead, like one sent where nothing holds it.
    const holdable = file.size <= HOLD_LIMITS.maxBundleBytes - 4096;
    if (!live.link.isDataLinkOpen) this.wakePeer(live);
    if (!GhostlyNode.takesFiles(live.link) && this.holdingFor(live) && holdable) {
      // The contact is away: the file waits in this device's storage, sealed for them.
      live.files.wireIds.add(wireId);
      this.transfers.set(file.id, { state: "transferring", transferred: 0, size: file.size });
      void this.storeMessage({ linkId, id: `me_${timestamp}`, text: fileMessageText(file), sender: "me", timestamp, via: "hold", delivery: "sending", file, ...answers })
        .then(() => this.hold.hold(linkId, { kind: "file", id: wireId, messageId: `me_${timestamp}`, ref: file.id, bytes: file.size, timestamp })).catch(() => {});
      return;
    }
    if (!GhostlyNode.takesFiles(live.link) && live.stored.profile && !live.link.isDataLinkOpen) {
      // Not live and nothing holds it: it waits here, with a cancel, and goes when the chat is live (WISP 500).
      if (this.chatStopped(live)) return refuse(this.chatStopped(live)!);
      live.files.wireIds.add(wireId);
      // The chat's outbox sends it among the texts: told of it, so a text written after it looks for it.
      void this.outboxFor(linkId).storing(this.storeMessage({ linkId, id: `me_${timestamp}`, text: fileMessageText(file), sender: "me", timestamp, via: "datalink", file,
        delivery: "waiting", deliveryError: "Sent when you are live.", ...answers }));
      return;
    }
    if (!GhostlyNode.takesFiles(live.link)) return refuse("Connect to an updated peer to send files");
    live.files.wireIds.add(wireId);
    void this.storeMessage({
      linkId,
      id: `me_${timestamp}`,
      text: fileMessageText(file),
      sender: "me",
      timestamp,
      via: "datalink",
      file,
      ...answers,
    });
    void this.transferFile(live, file, wireId, timestamp, fail, wire, forwarded);
  }

  /**
   * The file of a stored message goes over the open session: offered with files/3 when both sides agree it,
   * else whole with files/2, which takes up to 100 MB.
   */
  private transferFile(live: LiveLink, file: MessageFile, wireId: string, timestamp: number, fail: (error: string) => void, reply?: WireReply, forwarded?: number): Promise<void> {
    const { link } = live;
    if (!link) { fail("You are offline"); return Promise.resolve(); }
    this.transfers.set(file.id, { state: "transferring", transferred: 0, size: file.size });
    // Settles once the file is said on the link (its files/3 offer, or the start of a files/2 send), or cannot be:
    // what was written after it may go then. Never with its bytes.
    let said = () => {};
    const offered = new Promise<void>(resolve => { said = resolve; });
    void (async () => {
      // Sent again: the reply its message carries goes with it again, and so does its hop count.
      if (!reply || !forwarded) {
        const message = await this.storage.getMessage(live.stored.id, `me_${timestamp}`);
        reply ??= message && GhostlyNode.wireReply(message);
        forwarded ??= message?.forwarded;
      }
      const large = await GhostlyNode.largeFilesAgreed(link), at = Date.now();
      await this.noteDetails(live.stored.id, `me_${timestamp}`, details => ({ ...withSend(details, { at, ...pathSnapshot(live, "datalink"), result: "sent" }), sentAt: at, wire: fileWire(large ? "files/3" : "files/2", file.size) }));
      if (large) {
        // A transfer that ended for good (cancelled, declined) keeps saying why, rather than a bare failure with Retry.
        await this.fileDesk.offer(live.stored.id, file, wireId, timestamp, reply, forwarded).catch((error) => { if (!this.fileDesk.reshow(live.stored.id, file.id)) throw error; });
        return;
      }
      if (file.size > LIMITS.maxFileBytes) {
        return fail(`Your contact's app takes files up to ${Math.round(LIMITS.maxFileBytes / 1024 / 1024)} MB. Larger ones need an updated Ghostly on their side.`);
      }
      const stored = await fileStore.get(file.id);
      if (!stored) return fail("The file is gone");
      await fileStore.updateTransfer(file.id, { state: "transferring", transferred: 0, size: file.size });
      // Read a step at a time, wherever the bytes are: never the whole file at once.
      const source = streamStored(stored);
      said();
      await link.sendFile(
        { id: wireId, name: file.name, size: file.size, mime: file.mime, timestamp, ...(file.voice && { voice: file.voice }), ...(file.video && { video: file.video }), ...(file.image && { image: file.image }), ...(reply && { reply }), ...(forwarded && { forwarded }) },
        source,
      );
    })().catch((error) => fail(error instanceof Error ? error.message : String(error))).finally(said);
    return offered;
  }

  fileAction({ linkId, fileId, action }: { linkId: string; fileId: string; action: "accept" | "decline" | "pause" | "resume" | "cancel" | "resend" | "request" }): void | Promise<void> {
    // A group's file (WISP 503): asked for (Download), asked for again or gone on with; stopped (Cancel, or Decline
    // for one not asked for yet) or paused. Its transfers are the group's to run.
    if (typeof linkId === "string" && linkId.startsWith("group:")) {
      if (!fileId.startsWith(`group-${linkId.slice("group:".length)}-`)) throw new Error("No such file in this group");
      if (action === "accept" || action === "request" || action === "resume") return this.groups.downloadFile(fileId);
      if (action === "cancel" || action === "decline" || action === "pause") return this.groups.haltFile(fileId, action === "pause");
      throw new Error("A group's file is not sent again from here");
    }
    const live = this.links.get(linkId);
    if (!live) throw new Error("No such chat");
    if (!["accept", "decline", "pause", "resume", "cancel", "resend", "request"].includes(action)) throw new Error("Unknown file action");
    // Taken only when it fits in the room left now (`FileDesk.accept`): one that does not keeps waiting.
    if (action === "accept") return this.fileDesk.accept(linkId, fileId).then(() => {});
    const now = this.fileDesk.act(linkId, fileId, action);
    // Sent again or asked again with no live session: it goes when the chat is live, and the chat tries now. One waiting
    // its turn to resume (`ResumeTurns`) has no link yet: it starts now, ahead of the line.
    const tries = live.link ? !live.link.isDataLinkOpen : this.resumeTurns.waits(linkId);
    if (!now && (action === "resend" || action === "request") && tries) void this.connect({ linkId }).catch(() => {});
  }

  /** The contact can take a file on the open session: files/2 or files/3. */
  private static takesFiles(link: GhostLink): boolean { return link.supportsFiles || !!link.supportsLargeFiles; }

  /**
   * Whether both sides take files/3 on the open session. A session that just opened has not heard the
   * contact's capabilities yet: they come in the first second, so this waits for them a little.
   */
  private static async largeFilesAgreed(link: GhostLink): Promise<boolean> {
    for (let waited = 0; waited < 4_000 && link.isDataLinkOpen && !link.supportsLargeFiles && link.sessionOffers?.peer === null; waited += 100) {
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    return link.supportsLargeFiles;
  }

  /**
   * A file that waited for the chat to be live goes: said on the open session (see `transferFile`), and this returns
   * then, so the chat's outbox sends it in its place among the texts that waited (WISP 400, requirement 10). A file
   * for an app that turns out not to take files fails with that reason instead of waiting forever (WISP 03).
   * `cancelled`: whether it was deleted here since the outbox read it (`Outbox.cancel`); then nothing of it goes.
   */
  private async sendWaitingFile(linkId: string, message: StoredMessage, cancelled: () => boolean): Promise<void> {
    const live = this.links.get(linkId), file = message.file;
    if (live?.link && file && !live.link.isDataLinkOpen) return this.sayFileOnFloor(live, message, cancelled);
    if (!live?.link?.isDataLinkOpen || !file) return;
    // Said on the floor before: it needs no more retries there, it goes live now.
    if (message.fileOnFloor === "sent" || message.fileOnFloor === "seen") void live.link.settleDht(dhtFileId(file.id.slice(`${linkId}-out-`.length))).catch(() => {});
    // A session that just opened has not heard the contact's capabilities yet (files/3 comes in them): asked a little.
    if (!GhostlyNode.takesFiles(live.link)) await GhostlyNode.largeFilesAgreed(live.link);
    // Cancel sending during that wait: it stays deleted here, and nothing of it goes.
    if (cancelled() || !live.link.isDataLinkOpen) return;
    if (!GhostlyNode.takesFiles(live.link)) {
      await this.storage.updateDelivery(linkId, message.id, "failed", "Your contact's app cannot receive files.");
      void this.notePendingOutbox(linkId, message.id, false).catch(() => {});
    } else {
      // Marked on its row as it is now, never written back as read before the wait: a row deleted meanwhile stays gone.
      const sent = await this.storage.patchMessage(linkId, message.id, current => current.delivery !== "waiting" ? null : { delivery: undefined, deliveryError: undefined, resendUntil: undefined });
      if (!sent || cancelled()) return;
      void this.notePendingOutbox(linkId, message.id, false).catch(() => {});
      await this.transferFile(live, file, file.id.slice(`${linkId}-out-`.length), message.timestamp, error => {
        this.transfers.set(file.id, { state: "failed", transferred: 0, size: file.size, error });
        this.metaChanged();
      }, GhostlyNode.wireReply(message));
    }
    await this.messagesChanged(linkId, [message.id]);
  }

  /**
   * What a waiting file says on the DHT floor (WISP 403 § Files): its offer, as the live session would say it, minus
   * a video's poster. The bytes never go there.
   */
  private static floorOffer(linkId: string, file: MessageFile) {
    return { wireId: file.id.slice(`${linkId}-out-`.length), name: file.name, size: file.size, mime: file.mime,
      ...(file.voice && { voice: file.voice }), ...(file.video && { video: file.video }), ...(file.image && { image: file.image }) };
  }

  /**
   * A waiting file's offer can go on the DHT floor now: the chat is not live, the contact's app shows a file before its
   * bytes (`dht-file/1`), it was not said there yet, and the floor has room (one text or offer at a time).
   */
  private fileFloorReady(live: LiveLink | undefined, message: StoredMessage): boolean {
    const link = live?.link, file = message.file;
    if (!link || !file || !live.stored.profile || live.stored.group || message.fileOnFloor || link.isDataLinkOpen) return false;
    return !link.fileAnnounceError(GhostlyNode.floorOffer(live.stored.id, file), message.timestamp, GhostlyNode.wireReply(message), message.forwarded);
  }

  /**
   * Says a waiting file's offer on the DHT floor: the contact's chat shows its bubble in its place, and the bytes go once
   * live (the file stays `waiting`). Once only: an offer that cannot go there (a name too long) waits as before.
   * `cancelled`: whether it was deleted here since the outbox read it (`Outbox.cancel`).
   */
  private async sayFileOnFloor(live: LiveLink, message: StoredMessage, cancelled: () => boolean = () => false): Promise<void> {
    const link = live.link, file = message.file, linkId = live.stored.id;
    if (!link || !file || message.fileOnFloor || !this.fileFloorReady(live, message)) return;
    const offer = GhostlyNode.floorOffer(linkId, file), at = Date.now();
    this.floorSaying.add(file.id);
    let error: string | null;
    try { error = await link.announceFile(offer, message.timestamp, GhostlyNode.wireReply(message), message.forwarded); }
    finally { this.floorSaying.delete(file.id); }
    const said = !error && link.dhtPendingId === dhtFileId(offer.wireId);
    if (!said && error !== DHT_FILE_TOO_LARGE) return;
    const noted = await this.storage.patchMessage(linkId, message.id, current => current.delivery !== "waiting" || current.fileOnFloor ? null
      : { fileOnFloor: said ? "sent" : "unfit", ...(said && { details: withSend(current.details, { at, ...pathSnapshot(live, "pkarr"), result: "sent" }) }) });
    // Cancel sending while it was being said: the delete read no `fileOnFloor` on its row, so it withdrew nothing, and
    // the contact may have its bubble already. Withdrawn here as one cancelled after it was said (`forgetMessage`).
    if (said && cancelled()) await this.withdrawFloorFile(live, offer.wireId);
    // Its receipt finds it by its floor id; a list not read yet reads it from the history (`floorFilesOf`).
    else if (said && noted) await live.floorFiles?.then(known => known.set(dhtFileId(offer.wireId), message.id), () => {});
    await this.messagesChanged(linkId, [message.id]);
  }

  /** The waiting files whose offer is being said on the DHT floor right now (`sayFileOnFloor`), by file id. */
  private readonly floorSaying = new Set<string>();

  /**
   * A text of mine, or a file's offer, deleted here leaves the DHT floor (`withdrawDht`). With no link running (the
   * profile offline, the chat not started yet), the floor's saved state lets go of it instead: kept there, the next
   * start published it again to the away contact, and `--purge` left its words in the chat's row. Its
   * envelope may still be on the relays: the chat's next link puts its first one out at once (`floorReplace`).
   */
  private async withdrawFromFloor(live: LiveLink, floorId: string): Promise<void> {
    if (live.link) { await live.link.withdrawDht(floorId).catch(() => {}); return; }
    const state = live.stored.dhtDeliveryState, pending = state?.pending;
    if (!state || !pending || (pending.message[0] !== floorId && pending.edit?.[0] !== floorId)) return;
    const { pending: _withdrawn, ...kept } = state;
    live.stored = { ...live.stored, dhtDeliveryState: kept };
    if (pending.attempts > 0 && pending.expires > Date.now()) live.floorReplace = true;
    await this.storage.patchLink(live.stored.id, { dhtDeliveryState: kept }).catch(() => {});
  }

  /**
   * A file of mine said on the floor and deleted here before it went live: the floor stops saying it (`withdrawDht`: a
   * new envelope without it takes its place, as for a text; only settled, the relays kept its offer for minutes and a
   * contact who read them then got its bubble), and the next session that carries files/3 tells a bubble the contact
   * already has that it was cancelled (`sayWithdrawnFiles`).
   */
  private async withdrawFloorFile(live: LiveLink, wireId: string): Promise<void> {
    await this.withdrawFromFloor(live, dhtFileId(wireId));
    live.stored = { ...live.stored, withdrawnFiles: [...(live.stored.withdrawnFiles ?? []).filter(id => id !== wireId), wireId].slice(-64) };
    await this.storage.patchLink(live.stored.id, { withdrawnFiles: live.stored.withdrawnFiles });
  }

  /** A receipt on the DHT floor that names a waiting file's offer (`dhtFileId`): its bubble is in place on the contact's side. */
  private async fileSeenOnFloor(linkId: string, id: string): Promise<void> {
    const live = this.links.get(linkId);
    if (!live) return;
    const said = await this.floorFilesOf(live), messageId = said.get(id);
    if (!messageId) return;
    said.delete(id);
    const seen = await this.storage.patchMessage(linkId, messageId, current => current.fileOnFloor !== "sent" ? null
      : { fileOnFloor: "seen", ...(current.delivery === "waiting" && { deliveryError: "Your contact sees it. The file goes when you are live." }) });
    if (seen) await this.messagesChanged(linkId, [messageId]);
  }

  /**
   * The files of mine said on the floor and not seen there yet, their message by their floor id (`dhtFileId`). Read from
   * the chat's history once in a run, then kept as files are said (`sayFileOnFloor`): a receipt that names none of them
   * costs the same in a long chat as in a short one.
   */
  private floorFilesOf(live: LiveLink): Promise<Map<string, string>> {
    const linkId = live.stored.id, prefix = `${linkId}-out-`;
    return live.floorFiles ??= this.storage.getFileMessages(linkId).then(files => new Map(files
      .filter(m => m.sender === "me" && m.file?.id.startsWith(prefix) && m.fileOnFloor === "sent")
      .map(m => [dhtFileId(m.file!.id.slice(prefix.length)), m.id])), error => { live.floorFiles = undefined; throw error; });
  }

  /**
   * A file the contact said on the DHT floor (WISP 403 § Files): its bubble takes its place now, waiting for its bytes,
   * and the offer that comes live takes it over (`FileDesk.announce`). Nothing when this chat knows the file already
   * (its offer came first), or its message was deleted here.
   */
  private async fileAnnounced(linkId: string, said: DhtFileAnnouncement & { timestamp: number; reply?: { i: string }; forwarded?: number }, packet: DhtPacketFacts): Promise<void> {
    // Under the wire id of a message of mine: dropped, as a text is (`storeNewMessage`).
    if (await this.namesMine(linkId, said.wireId)) return;
    const live = this.links.get(linkId);
    if (!live || this.blockedChat(live.stored)) return;
    const id = `peer_${said.wireId}`;
    if (live.stored.deletedIds?.includes(id) || live.files.wireIds.has(said.wireId)) return;
    const local = `${linkId}-in-${toBase64Url(randomBytes(12))}`;
    // Taken now, before anything is awaited: an offer that comes meanwhile finds its bubble, and makes no second one.
    if (!this.fileDesk.announce(linkId, said.wireId, local, said.size)) return;
    if (await this.storage.hasMessage(linkId, id)) { this.fileDesk.takeAnnounced(linkId, said.wireId); return; }
    const file: MessageFile = { id: local, name: said.name, size: said.size, mime: said.mime, ...(said.voice && { voice: said.voice }), ...(said.video && { video: said.video }), ...(said.image && { image: said.image }) };
    this.chatInUse(live);
    await fileStore.put({ id: local, linkId, direction: "in", createdAt: Date.now(), announced: said.wireId,
      metadata: { name: said.name, size: said.size, mime: said.mime, timestamp: said.timestamp, voice: said.voice, video: said.video, image: said.image } });
    await this.storeMessage({ linkId, id, text: fileMessageText(file), sender: "peer", timestamp: said.timestamp, via: "pkarr", file,
      ...(said.reply && { replyTo: receivedPairedReply(said.reply) }), ...(said.forwarded && { forwarded: said.forwarded }),
      details: { wire: { frame: "_dm envelope", protocol: DHT_FILE_CAPABILITY, plaintextBytes: utf8Encode(said.name).length, wireBytes: packet.packetBytes },
        dht: { seq: packet.seq, issued: packet.issued, expires: packet.expires, packetBytes: packet.packetBytes, nonce: packet.nonce, recordKey: packet.recordKey, records: packet.records } } });
  }

  /**
   * Files of mine said on the floor and deleted here before they went live: a session that carries files/3 says each is
   * cancelled, so the contact's bubble stops waiting for it.
   */
  private sayWithdrawnFiles(linkId: string): void {
    const live = this.links.get(linkId), ids = live?.stored.withdrawnFiles;
    if (!live?.link || !ids?.length) return;
    const left = ids.filter(id => !live.link!.sendFilesFrame({ t: "pf-abort", id }));
    live.stored = { ...live.stored, withdrawnFiles: left.length ? left : undefined };
    void this.storage.patchLink(linkId, { withdrawnFiles: live.stored.withdrawnFiles });
  }

  /**
   * The chat is live: what waited for it goes now, in the order it was written. A 1:1 chat's files go with its texts,
   * through its outbox (`sendWaitingFile`); here its payment requests, and everything of any other chat.
   */
  private async sendWaiting(linkId: string): Promise<void> {
    const live = this.links.get(linkId);
    if (!live?.link?.isDataLinkOpen) return;
    const withTexts = this.outboxFor(linkId).sendsFiles;
    const known = await this.waitingSendsOf(live), waiting: StoredMessage[] = [];
    for (const id of [...known]) {
      const message = await this.storage.getMessage(linkId, id);
      // Deleted, or gone since (a 1:1 chat's file goes through its outbox): it waits no more.
      if (!message || !waitsForLive(message)) known.delete(id);
      else if ((message.file && !withTexts) || message.paymentId) waiting.push(message);
    }
    waiting.sort((a, b) => a.timestamp - b.timestamp);
    // A session that just opened has not heard the contact's capabilities yet (files/3 comes in them): asked a little.
    if (waiting.some((m) => m.file) && !GhostlyNode.takesFiles(live.link)) await GhostlyNode.largeFilesAgreed(live.link);
    for (const message of waiting) {
      if (message.file) {
        if (!GhostlyNode.takesFiles(live.link)) {
          await this.storage.updateDelivery(linkId, message.id, "failed", "Your contact's app cannot receive files.");
          void this.notePendingOutbox(linkId, message.id, false).catch(() => {});
          continue;
        }
        const file = message.file, wireId = file.id.slice(`${linkId}-out-`.length);
        // Marked on its row as it is now, never written back as read before the wait: a row deleted meanwhile stays gone.
        const sent = await this.storage.patchMessage(linkId, message.id, current => current.delivery !== "waiting" ? null : { delivery: undefined, deliveryError: undefined, resendUntil: undefined });
        if (!sent) { known.delete(message.id); continue; }
        void this.notePendingOutbox(linkId, message.id, false).catch(() => {});
        void this.transferFile(live, file, wireId, message.timestamp, error => {
          this.transfers.set(file.id, { state: "failed", transferred: 0, size: file.size, error });
          this.metaChanged();
        }, GhostlyNode.wireReply(message));
      } else {
        // The desk's replay has sent every pending request of this chat on the open session.
        if (live.link.supportsPayments) {
          const at = Date.now();
          await this.storage.putMessage({ ...sentNow(message), details: { ...withSend(message.details, { at, ...pathSnapshot(live, "datalink"), result: "sent" }), sentAt: at } });
        } else {
          await this.storage.updateDelivery(linkId, message.id, "failed", "Your contact's app cannot receive payment requests.");
          void this.notePendingOutbox(linkId, message.id, false).catch(() => {});
        }
      }
      known.delete(message.id);
    }
    if (waiting.length) await this.messagesChanged(linkId, waiting.map(m => m.id));
  }

  /**
   * A 1:1 chat's rows whose wire id (`StoredMessage.wireId`) is `wireId`, ordered by `(timestamp, id)` via `byLinkWire`.
   */
  private rowsByWireId(live: LiveLink, wireId: string): Promise<StoredMessage[]> {
    return this.storage.findByWireId(live.stored.id, wireId);
  }

  /**
   * The ids of my messages that wait for the live link (`waitsForLive`). A chat loaded at the start has them from that
   * read; any other reads its recent window plus file/payment indexes once in a run.
   */
  private waitingSendsOf(live: LiveLink): Promise<Set<string>> {
    const linkId = live.stored.id;
    return live.waitingSends ??= Promise.all([
      this.readRecentWindow(linkId, Date.now() - RESEND_POLICY.windowMs),
      this.storage.getFileMessages(linkId),
      Promise.all(
        this.desk.records()
          .filter(p => p.linkId === linkId && p.direction === "out" && p.state === "pending")
          .map(p => this.storage.findByPaymentId(linkId, p.id, { sender: "me" })),
      ),
    ]).then(([{ messages }, files, pays]) => new Set([
      ...files.filter(waitsForLive).map(m => m.id),
      ...messages.filter(waitsForLive).map(m => m.id),
      ...pays.filter((m): m is StoredMessage => !!m && waitsForLive(m)).map(m => m.id),
    ]), error => { live.waitingSends = undefined; throw error; });
  }

  private receiveFile(
    linkId: string,
    wire: { id: string; name: string; size: number; mime: string; timestamp: number; voice?: MessageFile["voice"]; video?: MessageFile["video"]; image?: MessageFile["image"]; reply?: WireReply; forwarded?: number },
  ): FileSink | string {
    const files = this.links.get(linkId)?.files;
    // A blocked contact's: refused as a chat that is gone refuses it (files/2 has no way to leave it unanswered).
    if (!files || this.blockedChat(this.links.get(linkId)?.stored)) return "refused";
    // A known id could only be a replay or an attempt to pass for a file we already have.
    if (files.wireIds.has(wire.id)) return "duplicate file id";
    if (files.receivedBytes + wire.size > LIMITS.maxStoredIncomingBytesPerPeer) return "no room for more files";
    // files/2 cannot ask the person (WISP 501): it takes only what files/3 would take without asking. Every Ghostly app
    // lists files/3, so a larger file here comes from an app that left it out to skip the question.
    if (wire.size > FILE_LIMITS.askAboveBytes) return "file too large without files/3";
    if (files.receivedBytes + this.fileDesk.autoTaken(linkId) + wire.size > FILE_LIMITS.autoAcceptBytesPerPeer) return "no more files without asking";
    // Said on the floor first and sent whole now (files/2 names its message by the sender's time): the bubble that
    // waited for it goes, so the file shows once.
    const said = this.fileDesk.takeAnnounced(linkId, wire.id);
    if (said) void this.storage.deleteMessage(linkId, `peer_${wire.id}`).then(() => fileStore.delete(said)).then(() => this.messagesChanged(linkId, [`peer_${wire.id}`])).catch(() => {});

    // The local id is ours, never the peer's: whatever it announces cannot replace a stored file.
    const { reply: _reply, ...announced } = wire;
    const file: MessageFile = { ...announced, id: `${linkId}-in-${toBase64Url(randomBytes(12))}` };
    files.wireIds.add(wire.id);
    files.receivedBytes += wire.size;
    files.incoming.set(wire.id, { localId: file.id, size: wire.size });
    let cancelled = false;
    // The bytes go to storage as they arrive, in order: never gathered whole in memory.
    const appender = fileBytes().then((bytes) => new FileAppender(bytes, file.id));
    let writing: Promise<void> = appender.then(() => {});
    const discard = () => appender.then((a) => a.bytes.remove(file.id)).catch(() => {});
    this.transfers.set(file.id, { state: "transferring", transferred: 0, size: file.size });
    // The app has its transfer before its message: a file shown with no transfer and no bytes reads as gone, and one
    // that arrived within the state's usual wait said "No longer available" until it was all here.
    this.flushState(linkId);
    // files/2 names a file's message by the sender's time, as the sender's reactions, edits and deletes do. Another
    // file (or a message) already at that time keeps its place, and this one gets an id of its own: its bytes never
    // land without a message. The same file sent again after its transfer failed lands in the message it had.
    const first = `peer_${wire.timestamp}`, own = `${first}_${wire.id}`;
    const messageIds = (files.messageIds ??= new Map());
    const holder = messageIds.get(first);
    if (holder === undefined) messageIds.set(first, wire.id);
    const storeFileMessage = (id: string) => this.storeMessage({
      linkId,
      id,
      // The id both sides know the file by: what a reply to it names (WISP 400 § Replies).
      wireId: wire.id,
      text: fileMessageText(file),
      sender: "peer",
      timestamp: wire.timestamp,
      via: "datalink",
      file: { id: file.id, name: file.name, size: file.size, mime: file.mime, ...(file.voice && { voice: file.voice }), ...(file.video && { video: file.video }), ...(file.image && { image: file.image }) },
      ...(wire.reply && { replyTo: receivedPairedReply(wire.reply) }), ...(wire.forwarded && { forwarded: wire.forwarded }),
      details: { wire: fileWire("files/2", wire.size) },
    });
    const messageStored = (async (): Promise<string> => {
      let id = holder === undefined || holder === wire.id ? first : own;
      if (id === first && (holder === wire.id || await this.storage.hasMessage(linkId, first))) {
        const again = await this.storage.patchMessage(linkId, first, (m) => m.sender === "peer" && m.wireId === wire.id && m.file ? { file: { ...m.file, id: file.id } } : null);
        if (again) { await this.messagesChanged(linkId, [first]); return first; }
        if (holder !== wire.id) id = own;
      }
      await storeFileMessage(id);
      return id;
    })();
    void messageStored.catch(() => {});
    return {
      write: (chunk) => (writing = writing.then(async () => { if (!cancelled) await (await appender).append(chunk); })),
      // The message keeps the announced type for display; the bytes are served as something inert.
      close: async (digest?: string) => {
        const messageId = await messageStored;
        await writing;
        if (cancelled) throw new Error("Transfer cancelled");
        const live = this.links.get(linkId);
        // Deleted while it was still arriving: the bytes have nowhere to land, and give their room back.
        if (live?.stored.deletedIds?.includes(messageId)) {
          await discard();
          throw new Error("The receiving message was deleted");
        }
        const written = await appender;
        await written.close();
        await fileStore.put({
          id: file.id,
          linkId,
          bytes: written.bytes.kind,
          createdAt: Date.now(),
          direction: "in",
          wireId: wire.id,
          digest,
          metadata: { name: wire.name, size: wire.size, mime: wire.mime, timestamp: wire.timestamp, voice: wire.voice, video: wire.video, image: wire.image },
        });
        if (cancelled) { await removeStored(file.id); throw new Error("Transfer cancelled"); }
      },
      abort: () => { cancelled = true; void writing.then(discard, discard); },
    };
  }

  /** Maps a wire id from the data link to the local id; an incoming file that ended is settled here. */
  private localFileId(linkId: string, wireId: string, direction: "in" | "out", settled?: { failed: boolean }): string | undefined {
    if (direction === "out") return GhostlyNode.outgoingFileId(linkId, wireId);
    const files = this.links.get(linkId)?.files;
    const entry = files?.incoming.get(wireId);
    if (!files || !entry) return undefined;
    if (settled) {
      files.incoming.delete(wireId);
      // Only what was not kept gives its room back.
      if (settled.failed) { files.receivedBytes -= entry.size; files.wireIds.delete(wireId); }
    }
    return entry.localId;
  }

  private fileProgress(fileId: string | undefined, transferred: number): void {
    if (!fileId) return;
    const transfer = this.transfers.get(fileId);
    if (!transfer || transfer.state !== "transferring") return;
    transfer.transferred = transferred;
    // A file's progress is no chat's: every chat's view stays as it was.
    this.scheduleState(250);
  }

  private fileSettled(fileId: string | undefined, error?: string, linkId?: string): void {
    if (!fileId) return;
    const transfer = this.transfers.get(fileId);
    if (!transfer) return;
    if (linkId) void this.noteFileEnd(linkId, fileId, error);
    if (linkId && !error && transfer.direction === "in" && transfer.state === "transferring") this.cueFeedback({ cue: "downloaded", key: fileId }, this.chatOf(linkId));
    this.transfers.set(fileId, error ? { ...transfer, state: "failed", error } : { ...transfer, state: "done", transferred: transfer.size });
    const state = this.transfers.get(fileId)!;
    void fileStore.updateTransfer(fileId, state).catch(() => {});
    // Done: said in one state, then left to its record (`briefViews`), as files/3's are (`FileDesk.finished`).
    if (!error) this.brief(fileId);
    this.metaChanged();
  }

  /**
   * DHT only, or back to a live link. Back, it answers once the link has left DHT only: the native listeners start
   * behind it and join the chat as each comes up (`registerEndpoint`). It waited for them before, 10 to 25 s with
   * Iroh's relay or the HyperDHT out of reach, so `chat disconnect --hold 0` blocked that long. A chat waiting for its
   * turn to resume (`ResumeTurns`) starts now: it has no link yet, and was refused until its turn came. Put on DHT
   * only, it starts there: started as it was, it sent its contact a resume offer first, the hold asked for none.
   */
  async setDeliveryMode({ linkId, mode }: { linkId: string; mode: DeliveryMode }): Promise<void> {
    const waiting = this.links.get(linkId);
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
  private async switchDeliveryMode(linkId: string, mode: DeliveryMode, native?: NativeTransport | "all"): Promise<void> {
    const live = this.links.get(linkId);
    if (!live?.stored.profile || !live.link || (mode !== "stream" && mode !== "dht")) throw new Error("Delivery method unavailable.");
    await this.storage.patchLink(linkId, { deliveryMode: mode });
    live.stored = { ...live.stored, deliveryMode: mode };
    await live.link.setDeliveryMode(mode);
    if (mode === "stream") {
      const listening = this.ensureNativeEndpoints(linkId, false, native === "all" ? undefined : native);
      if (native) await listening;
    }
    this.observeTransport(linkId);
    this.chatChanged(linkId);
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
    this.resumeTurns.now(linkId);
    const live = this.links.get(linkId);
    if (!live?.stored.profile || !live.link?.availableTransports.includes(preferred)) throw new Error("Transport unavailable");
    // What Automatic names with either Fallback (`automaticTransport`): the view the switch read names it with the old
    // one, and may be from before the Iroh endpoint came up (WebRTC, as with Fallback off). Another transport is a choice.
    const available = live.link.availableTransports;
    if (chosen === undefined && live.stored.preferredTransport === undefined && [true, false].some(f => preferred === automaticTransport(available, f))) {
      await this.storage.patchLink(linkId, { transportFallback: fallback });
      live.stored = { ...live.stored, transportFallback: fallback }; this.chatChanged(linkId);
      await live.link.setTransportPreference(automaticTransport(available, fallback), fallback, true, false);
      this.capsChanged(linkId);
      return;
    }
    chosen ??= live.stored.preferredTransport !== preferred;
    const patch = { preferredTransport: preferred, transportFallback: fallback };
    await this.storage.patchLink(linkId, patch);
    live.stored = { ...live.stored, ...patch }; this.chatChanged(linkId);
    const log = chosen ? this.transportLogOf(live) : undefined;
    if (log?.chose("you", preferred, Date.now())) this.saveTransportLog(live, log);
    // Not a choice (the Fallback switch): no switch intent on the wire either, or it could beat the contact's.
    await live.link.setTransportPreference(preferred, fallback, false, chosen);
    // The capability record names the chat's choice, for a contact with no session to hear it on.
    this.capsChanged(linkId);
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
    const live = this.links.get(linkId);
    const choice = (this.transportChoices.get(linkId) ?? 0) + 1;
    this.transportChoices.set(linkId, choice);
    if (transport === "dht") { await this.setDeliveryMode({ linkId, mode: "dht" }); return; }
    if (live?.stored.deliveryMode === "dht") {
      // The choice is recorded first, so the line that says the chat left DHT only names it. The native adapters
      // were released with DHT only: the preference reaches the link once they are back. Only a choice that names one
      // waits, for that one's listener alone: WebRTC, or Automatic on an app with WebRTC, goes live without them, and
      // waiting kept the web's Connection panel greyed out 24 to 44 s with Iroh's relay out of reach, the chat live
      // again in a second.
      const preferredTransport = transport === "auto" ? undefined : transport;
      const native = transport === "auto" ? (live.link?.availableTransports.includes("webrtc/1") ? undefined : "all")
        : transport === "webrtc/1" ? undefined : transport;
      live.stored = { ...live.stored, preferredTransport };
      await this.storage.patchLink(linkId, { preferredTransport });
      await this.switchDeliveryMode(linkId, "stream", native);
      if (this.transportChoices.get(linkId) !== choice) {
        // Put back on DHT only meanwhile: this choice is not where the chat is, as it said before (a hold made then,
        // `chat disconnect --hold`, stays).
        if (this.links.get(linkId)?.stored.deliveryMode === "dht") throw new Error("Transport unavailable");
        return;
      }
    } else if (transport !== "auto" && transport !== "webrtc/1" && live?.link && !live.link.availableTransports.includes(transport)
      && transport in this.nativeFactories) {
      // Just started (it waited its turn): its listeners come up behind it, HyperDHT's in 1 to 6 s. The one it names
      // was not there yet, and the choice was refused. Chosen for, the chat is in use: its start goes before every
      // other chat's in the transport's queue, which waited for each one's (83 s with 12 chats, HyperDHT out of reach).
      await this.ensureNativeEndpoints(linkId, true, transport);
      if (this.transportChoices.get(linkId) !== choice) return;
    }
    if (transport !== "auto") {
      // A choice on the wire too; out of DHT only, the log leaves the row to the one that says so (it names it).
      await this.setTransportPreference({ linkId, preferred: transport, fallback: live?.stored.transportFallback ?? true }, true);
      return;
    }
    if (!live?.stored.profile || !live.link) throw new Error("Transport unavailable");
    const patch = { preferredTransport: undefined, transportFallback: undefined };
    await this.storage.patchLink(linkId, patch);
    live.stored = { ...live.stored, ...patch }; this.chatChanged(linkId);
    const log = this.transportLogOf(live);
    if (log?.chose("you", "automatic", Date.now())) this.saveTransportLog(live, log);
    // The app's rule (`automaticTransport`): Iroh first where it runs, then WebRTC, then HyperDHT; fallback on.
    await live.link.setTransportPreference(automaticTransport(live.link.availableTransports), true, true);
    this.capsChanged(linkId);
  }

  /**
   * A group's transport, chosen on this device (WISP 902 § Transports): Iroh or HyperDHT runs that one alone on the
   * group's edges, with no WebRTC, and each edge's `_tr` says so; WebRTC says `["webrtc/1"]`; `auto` is the rule every
   * edge had before. A member that chose otherwise, or whose app has no WebRTC, is met on a native transport, as
   * before. Each of the group's edges starts again on it (no goodbye); its entry sessions keep the rule.
   */
  async setGroupTransport({ groupId, transport }: { groupId: string; transport: PairedTransport | "auto" }): Promise<void> {
    if (!this.groups.view(groupId)) throw new Error("Group not found");
    const runs = transport === "webrtc/1" ? this.contactRtc() : transport !== "auto" && TRANSPORTS.includes(transport) && transport in this.nativeFactories;
    if (transport !== "auto" && !runs) throw new Error("Transport unavailable");
    if ((this.settings.groupTransports?.[groupId] ?? "auto") === transport) return;
    const { [groupId]: _, ...others } = this.settings.groupTransports ?? {};
    const next = transport === "auto" ? others : { ...others, [groupId]: transport };
    this.settings = { ...this.settings, groupTransports: next };
    if (!Object.keys(next).length) delete this.settings.groupTransports;
    await this.storage.putSettings(this.settings);
    const edges = [...this.links.values()].filter(live => live.stored.group === groupId && !live.stored.groupEntry);
    await Promise.all(edges.filter(live => live.link).map(live => this.restartEdge(live.stored.id)));
    for (const live of edges) this.chatChanged(live.stored.id);
    this.groupChanged(groupId);
  }

  /** The chat's connection story, for paired chats (not group edges). */
  /**
   * The chat's ratchet (WISP 4xx), made once per chat: its keys are read from the chat's row when used (each start of
   * the link has credentials of its own), so a contact pinned later is the one it seals to. Saved in the row as
   * `ratchetState`, which no backup or handoff takes along.
   */
  private ratchetOf(linkId: string, live: LiveLink, credentials: PairingCredentials): RatchetBox {
    return live.ratchet ??= new RatchetBox(() => ({
      seed: fromBase64Url(live.stored.participationSeed ?? credentials.seedB64), self: identityFromSeedB64(live.stored.participationSeed ?? credentials.seedB64).pubKeyZ32,
      peer: live.stored.pairedPeerKey ?? credentials.peerKey!,
      rendezvous: [identityFromSeedB64(live.stored.seedB64).pubKeyZ32, live.stored.peerPubKeyZ32], secret: fromBase64Url(live.stored.encKeyB64),
    }), live.stored.ratchetState ?? emptyRatchetState(), async state => {
      await this.storage.patchLink(linkId, { ratchetState: state });
      live.stored = { ...live.stored, ratchetState: state };
    });
  }
  private transportLogOf(live: LiveLink): TransportLog | undefined {
    if (!live.stored.profile || live.stored.group) return undefined;
    if (live.transportLog) return live.transportLog;
    const log = live.transportLog = new TransportLog(live.stored.transportLog, live.stored.transportHistory);
    // Rows an older release stored by its rules (every restart and reconnect): kept by today's, messages untouched.
    if (log.compacted) this.saveTransportLog(live, log);
    return log;
  }

  /** Looks at the chat's link and adds a line to its story when the transport changed. */
  private observeTransport(linkId: string): void {
    const live = this.links.get(linkId), log = live && this.transportLogOf(live);
    if (!live || !log || !live.link || this.shuttingDown) return;
    const pairing = live.pairing, mark = transportMark(log.entries, log.history);
    const changed = log.observe({
      live: live.dataLink === "open" && pairing?.status === "ready" && !!pairing.transport && live.link.isDataLinkOpen,
      transport: pairing?.transport,
      relayed: !!pairing?.transport && live.link.relayedTransports.includes(pairing.transport),
      text: this.holdingFor(live) ? "hold" : live.link.textDelivery,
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
    if (cue) this.cueFeedback(cue, linkId);
  }

  /** `toDisk: false` shows the story and leaves the disk as it is; `relaxed`: written with no disk sync of its own. */
  private saveTransportLog(live: LiveLink, log: TransportLog, { toDisk = true, relaxed = false } = {}): void {
    const transportLog = log.entries.map(e => ({ ...e })), transportHistory = log.history.map(e => ({ ...e }));
    live.stored = { ...live.stored, transportLog, transportHistory };
    if (toDisk) {
      live.rttUnsaved = false;
      void this.storage.patchLink(live.stored.id, { transportLog, transportHistory }, relaxed).catch(() => {});
    }
    // The chat's own story: its view alone is built again.
    this.chatChanged(live.stored.id);
  }

  /** A round trip measured on the chat's transport: in the view at once, on disk at most every `RTT_SAVE_MS`. */
  private noteRtt(live: LiveLink, ms: number): void {
    // A pong comes every few seconds on every live chat: one that shows about the same round trip posts no state, and
    // one that moved builds only its chat's view (a group's edge: its group's).
    const moved = live.rttPosted === undefined || Math.abs(live.rttPosted - ms) >= RTT_STEP_MS;
    const log = this.transportLogOf(live);
    if (!log) { if (moved) this.chatChanged(live.stored.id); return; }
    const changed = log.rtt(ms);
    if (changed) live.rttUnsaved = true;
    const now = Date.now();
    if (live.rttUnsaved && (live.rttSavedAt === undefined || now - live.rttSavedAt >= RTT_SAVE_MS)) {
      live.rttSavedAt = now;
      this.saveTransportLog(live, log, { relaxed: true });
    } else if (changed) this.saveTransportLog(live, log, { toDisk: false });
    else if (moved) this.chatChanged(live.stored.id);
  }

  /** Which ways of paying one chat allows. */
  /** `networks`: for a way of paying, the networks this chat takes it on (the Accept side's cards); the others are kept. */
  async setChatPaymentMethods({ linkId, methods, networks }: { linkId: string; methods: Partial<Record<PaymentMethodName, boolean>>; networks?: Partial<Record<PaymentMethodName, WalletNetwork[]>> }): Promise<void> {
    const live = this.links.get(linkId);
    if (!live || !methods || Object.entries(methods).some(([m, on]) => !PAYMENT_METHODS.includes(m as PaymentMethodName) || typeof on !== "boolean")) throw new Error("Chat not found");
    if (networks && Object.entries(networks).some(([m, list]) => !PAYMENT_METHODS.includes(m as PaymentMethodName) || !Array.isArray(list) || !list.every((n) => n === "mainnet" || n === "testnet"))) throw new Error("Chat not found");
    const paymentMethods = { ...live.stored.paymentMethods, ...methods };
    const paymentNetworks = networks ? { ...live.stored.paymentNetworks, ...Object.fromEntries(Object.entries(networks).map(([m, list]) => [m, [...new Set(list)]])) } : live.stored.paymentNetworks;
    await this.storage.patchLink(linkId, { paymentMethods, ...(networks ? { paymentNetworks } : {}) });
    live.stored = { ...live.stored, paymentMethods, paymentNetworks };
    // A connected contact is told on the open session; nothing reconnects.
    live.link?.setPaymentMethods(paymentMethods);
    live.link?.setPaymentNetworks?.(this.chatNetworks(live.stored));
    this.capsChanged(linkId);
    this.chatChanged(linkId);
  }

  async connect({ linkId }: { linkId: string }): Promise<void> {
    this.resumeTurns.now(linkId);
    const link = this.links.get(linkId)?.link;
    if (!link) throw new Error("You are offline. Go online before reconnecting.");
    const live = this.links.get(linkId)!, native = this.ensureNativeEndpoints(linkId);
    // It dials at once where WebRTC can carry the chat, and each native listener joins the dial as it comes up
    // (`registerEndpoint`): waiting for them all first cost 10 s a reconnect with Iroh's relay out of reach. A chat that
    // goes live only natively, or is set to a native transport with Fallback off, has nothing to dial until they are up.
    const { preferredTransport: preferred, transportFallback: fallback } = live.stored;
    if (this.reachedOnlyNatively(live) || (fallback === false && preferred && preferred !== "webrtc/1")) await native;
    await link.connect();
  }

  disconnect({ linkId }: { linkId: string }): void {
    this.links.get(linkId)?.link?.disconnect();
  }

  // -- private groups --------------------------------------------------------

  async createGroup({ name, profile }: { name: string; profile?: "community" | "mesh" }): Promise<{ groupId: string }> {
    if (typeof name !== "string" || !name.trim()) throw new Error("Give the group a name");
    // The name a rename would give it (`groupName`): one line, a new line read as a space, 64 characters at most. It
    // was cut at 48 code units without a word (through an emoji, at times), and its lines were joined with nothing between.
    const clean = groupName(name);
    if (!clean) throw new Error(`A group's name is 1 to ${MAX_GROUP_NAME_LENGTH} characters on one line`);
    return { groupId: await this.groups.create(clean, profile === "mesh" ? "mesh" : "community") };
  }
  inviteToGroup({ groupId, linkId }: { groupId: string; linkId: string }): Promise<void> {
    if (!this.links.get(linkId)?.stored.profile || this.links.get(linkId)?.stored.group) throw new Error("Invite a paired contact");
    return this.groups.invite(groupId, linkId);
  }
  /** Offline, every chat's link is down: said as this app's state, not as the inviter's (who may well be online). */
  async acceptGroupInvitation({ groupId }: { groupId: string }): Promise<void> {
    if (!this.networkOn) throw new Error("Go online to join a group");
    return this.groups.accept(groupId);
  }
  declineGroupInvitation({ groupId }: { groupId: string }): Promise<void> { return this.groups.decline(groupId); }
  keepGroup({ groupId }: { groupId: string }): Promise<void> { return this.groups.keepGroup(groupId); }
  switchGroup({ groupId, to }: { groupId: string; to: string }): Promise<void> {
    if (typeof to !== "string") throw new Error("No other group under this id");
    return this.groups.switchGroup(groupId, to);
  }
  async enableGroupLink({ groupId, reset }: { groupId: string; reset?: boolean }): Promise<{ link: string }> { return { link: await this.groups.enableLink(groupId, reset === true) }; }
  disableGroupLink({ groupId }: { groupId: string }): Promise<void> { return this.groups.disableLink(groupId); }
  async joinGroupByLink({ link }: { link: string }): Promise<{ groupId: string }> {
    if (typeof link !== "string") throw new Error("This is not a link to a group");
    if (!this.networkOn) throw new Error("Go online to join a group");
    return { groupId: await this.groups.joinByLink(link) };
  }
  async sendGroupMessage({ groupId, text: given, mentions, replyTo, card: raw, button }: { groupId: string; text: string; mentions?: GroupMention[]; replyTo?: string; card?: unknown; button?: string }): Promise<{ error: string | null; messageId?: string; refused?: boolean }> {
    // A bot's status card (WISP 405 · Status Cards), its fallback text written from it unless one is given.
    const card = raw === undefined ? undefined : GhostlyNode.cardToSend(raw);
    if (typeof card === "string") return { error: card };
    const text = card && !(typeof given === "string" && given.trim()) ? statusCardText(card) : given;
    if (typeof text !== "string") return { error: "Nothing to send" };
    // A reply names a message of this group, by its author's member key (WISP 902 § Replies).
    const reply = replyTo === undefined ? undefined : await this.replyFor(`group:${groupId}`, replyTo);
    if (typeof reply === "string") return { error: reply };
    const named = Array.isArray(mentions) ? mentions : [];
    if (button !== undefined && !(typeof button === "string" && BUTTON_ID.test(button) && reply)) return { error: "No such button" };
    const wireReply = reply && { i: reply.id, s: reply.snippet, f: reply.member!, ...(button !== undefined && { b: button }) };
    const sent = card ? await this.groups.send(groupId, text, named, wireReply, undefined, card) : await this.groups.send(groupId, text, named, wireReply);
    // Members it names whose apps are closed are woken (WISP 902 · Group Mesh § Wake-up push).
    if (!sent.error) this.wakeMentioned(groupId, text, named);
    return sent;
  }
  /**
   * Announces a file or voice message in a group (WISP 503 · Group Files): its bytes are in the files store under
   * `file.id` (`group-<group>-out-…`), put there by the caller as a chat's file is (`sendFile`). The message carries its
   * description and the SHA-256 of those bytes; its text is `caption`, or the line apps from before show. This device
   * is its first holder: members fetch it from here, then from each other.
   */
  async sendGroupFile({ groupId, file, caption, replyTo, forwarded: hops }: { groupId: string; file: MessageFile; caption?: string; replyTo?: string; forwarded?: number }): Promise<{ error: string | null; messageId?: string; refused?: boolean }> {
    if (typeof groupId !== "string" || !file || typeof file.id !== "string" || !file.id.startsWith(`group-${groupId}-out-`)) return { error: "Invalid file id", refused: true };
    if (file.size > GROUP_FILE_LIMITS.maxBytes) return { error: `A group takes files of up to ${formatFileSize(GROUP_FILE_LIMITS.maxBytes)}`, refused: true };
    const stored = await fileStore.get(file.id);
    if (!stored?.metadata || stored.linkId !== `group:${groupId}` || stored.direction !== "out") return { error: "The file is gone", refused: true };
    if (storedSize(stored) !== file.size) return { error: "The file is not all here", refused: true };
    // The digest the caller wrote down when it copied the bytes in, or read back now.
    const digest = stored.digest ?? (stored.blob ? await blobDigest(stored.blob) : await (await fileBytesOf(stored.bytes!))!.digest(file.id));
    if (!stored.digest) await fileStore.patch(file.id, { digest });
    const meta = readGroupFileMeta({ name: file.name, mime: file.mime, size: file.size, d: digest, ...(file.voice && { voice: file.voice }), ...(file.video && { video: file.video }), ...(file.image && { image: file.image }) });
    if (!meta) return { error: "That file cannot go to a group", refused: true };
    if (file.voice && !meta.voice) return { error: "That recording cannot be sent as a voice message", refused: true };
    const reply = replyTo === undefined ? undefined : await this.replyFor(`group:${groupId}`, replyTo);
    if (typeof reply === "string") return { error: reply };
    const text = typeof caption === "string" && caption.trim() ? caption : groupFileFallback(meta);
    return this.groups.sendFile(groupId, text, meta, file.id, reply && { i: reply.id, s: reply.snippet, f: reply.member! }, readForwarded(hops));
  }
  /**
   * Whether `sendGroupFile` would take a file of mine for the group now, asked before its bytes are copied in: the
   * error it would answer for the group's pace of files or for not being in it, or null. Not a promise: it may still
   * refuse (the minute's files can fill in between).
   */
  groupFileCheck({ groupId }: { groupId: string }): { error: string | null; refused?: boolean } {
    if (typeof groupId !== "string") return { error: "No such group", refused: true };
    return this.groups.fileCheck(groupId);
  }
  async groupMessages({ groupId }: { groupId: string }): Promise<StoredMessage[]> { return (await this.groups.messages(groupId)).map(withoutFrame); }

  /**
   * Presses a button of a message someone else sent to a chat or a group (`group:<id>`), WISP 406 · Message Buttons:
   * a reply to it whose text is the button's label and whose `r` names the button, so the author learns who pressed
   * what, and an app without buttons reads an ordinary reply. Refused: my own message, a button it does not have,
   * buttons the author closed, a question I already answered with a `once` button, a second press within a second.
   */
  async pressButton(params: { linkId: string; messageId: string; buttonId: string }): Promise<{ error: string | null; refused?: boolean; paced?: true; messageId?: string }> {
    const { linkId, messageId, buttonId } = params ?? {};
    if (typeof linkId !== "string" || typeof messageId !== "string" || typeof buttonId !== "string") return { error: "No button to press", refused: true };
    const message = await this.storage.getMessage(linkId, messageId);
    if (!message) return { error: "That message is not in this chat", refused: true };
    if (message.sender === "me") return { error: "Buttons on your own message do nothing", refused: true };
    // What I answered before closes a question only through a `once` button: any other is read alone, not with its chat.
    const card = messageButtons(message);
    const history = card && !card.closed && card.buttons.some(b => b.once) ? await this.storage.findByReplyTo(linkId, message.id) : [];
    const state = buttonsState(message, replyRef(message), history);
    const button = state?.card.buttons.find(b => b.id === buttonId);
    if (!state || !button) return { error: "That message has no such button", refused: true };
    if (!state.open) return { error: state.card.closed ? "These buttons are closed" : "You already answered", refused: true };
    const key = `${linkId}\n${messageId}`, now = Date.now();
    // `paced`: nothing is wrong, the tap came too soon after the last one; an app says nothing of it.
    if (now - (this.pressedAt.get(key) ?? -Infinity) < BUTTON_PRESS_MS) return { error: "One press a second", refused: true, paced: true };
    if (this.pressedAt.size > 500) this.pressedAt.clear();
    this.pressedAt.set(key, now);
    if (linkId.startsWith("group:")) return this.sendGroupMessage({ groupId: linkId.slice("group:".length), text: button.label, replyTo: messageId, button: button.id });
    return this.sendMessage({ linkId, text: button.label, replyTo: messageId, button: button.id });
  }
  /**
   * Forwards messages of a chat or a group (`group:<id>`) to up to `FORWARD_TARGETS` others (WISP 400 § Forwards): each
   * as a new message of mine, in the order they were written, carrying one more hop than it had and nothing of who wrote
   * it or where. A text goes as written; a file from the bytes on this device (a copy per chat, nothing fetched again),
   * through the chat's own path, so a large one still waits for the contact's consent. A group takes texts only. What one
   * chat refuses does not stop the others, nor the rest of its own: each says what it got, and which of them (`sent`).
   */
  async forwardMessages(params: { linkId: string; messageIds: string[]; to: string[] }): Promise<{ results: ForwardResult[] }> {
    const { linkId } = params;
    if (typeof linkId !== "string" || !linkId) throw new Error("No chat to forward from");
    const ids = Array.isArray(params.messageIds) ? [...new Set(params.messageIds.filter((id): id is string => typeof id === "string"))] : [];
    const targets = Array.isArray(params.to) ? [...new Set(params.to.filter((to): to is string => typeof to === "string" && !!to))] : [];
    if (!ids.length) throw new Error("No message to forward");
    if (ids.length > FORWARD_MESSAGES) throw new Error(`Forward at most ${FORWARD_MESSAGES} messages at once`);
    if (!targets.length) throw new Error("No chat to forward to");
    if (targets.length > FORWARD_TARGETS) throw new Error(`Forward to at most ${FORWARD_TARGETS} chats at once`);
    // A group this device keeps, in it or not: its history is read from here, and one I was removed from still shows it.
    // Sending to a group is what needs being in it.
    if (linkId.startsWith("group:") ? !this.groups.view(linkId.slice("group:".length)) : this.links.get(linkId)?.stored.group !== undefined || !this.links.has(linkId))
      throw new Error("Chat not found");
    // Each one by its id: a long chat or group is not read whole for the few forwarded.
    const chosen = await Promise.all(ids.map(id => this.storage.getMessage(linkId, id)));
    if (chosen.some(m => !m)) throw new Error(FORWARD_MESSAGE_GONE);
    const messages = (chosen as StoredMessage[]).sort((a, b) => a.timestamp - b.timestamp);
    for (const message of messages) {
      const kind = forwardKind(message);
      if (typeof kind !== "string") throw new Error(kind.refused);
    }
    // Each new message its own time, even within one millisecond: a file's row is named after it.
    let last = 0;
    const now = () => (last = Math.max(Date.now(), last + 1));
    const results: ForwardResult[] = [];
    // A file without its metadata is the same bytes for every chat: hashed once (`copyForForward`).
    const digests = new Map<string, string>();
    for (const to of targets) {
      const result: ForwardResult = { to, messageIds: [], sent: [], error: null };
      results.push(result);
      const note = (error: string) => { result.error ??= error; };
      const groupId = to.startsWith("group:") ? to.slice("group:".length) : undefined;
      const live = groupId ? undefined : await this.linkWhenAdded(to);
      if (groupId ? !this.membership(groupId) : !live || live.stored.group !== undefined) { note(groupId ? "You are not in this group" : "Chat not found"); continue; }
      for (const message of messages) {
        const hops = forwardedAgain(message.forwarded);
        const gone = () => this.forwardSourceGone(linkId, message.id);
        try {
          if (forwardKind(message) === "text") {
            const sent = groupId ? await this.groups.send(groupId, message.text, [], undefined, hops)
              // In limited mode a chat's text waits for the check, as one sent there does (`sendMessage`).
              : !live!.link && !(this.limitedMode && live!.stored.profile) ? { error: this.limitedMode ? LIMITED_MODE_ERROR : "You are offline" }
              : live!.stored.profile ? await this.sendChatText(live!, message.text.trim(), now(), message.preview, undefined, hops)
              : await this.sendMessage({ linkId: to, text: message.text, timestamp: now() });
            if (sent.error) { note(sent.error); continue; }
            if (sent.messageId) result.messageIds.push(sent.messageId);
            result.sent.push(message.id);
            continue;
          }
          if (groupId) {
            // Past the group's pace (8 files a minute) the file is refused before its bytes are copied: the rest waits
            // for Send again, which sends only what did not go.
            const check = this.groups.fileCheck(groupId);
            if (check.error) { note(check.error); continue; }
            // A new announcement by me (WISP 503 § Forwards), my own copy its first holder.
            const original = message.file!, picked: MessageFile = { id: groupFileId(groupId, "out"), name: original.name, size: original.size, mime: original.mime,
              ...(original.voice && { voice: original.voice }), ...(original.video && { video: original.video }), ...(original.image && { image: original.image }) };
            // As it goes: a picture without its metadata, its size the copy's.
            const file = await copyForForward(original.id, { linkId: to, wireId: picked.id.slice(`group-${groupId}-out-`.length), timestamp: now(), file: picked }, gone, digests);
            const sent = await this.sendGroupFile({ groupId, file, forwarded: hops });
            if (sent.error) { await removeStored(file.id).catch(() => {}); note(sent.error); continue; }
            if (sent.messageId) result.messageIds.push(sent.messageId);
            result.sent.push(message.id);
            continue;
          }
          if (!live!.link) { note("You are offline"); continue; }
          const original = message.file!, wireId = toBase64Url(randomBytes(12)), timestamp = now();
          const picked: MessageFile = { id: GhostlyNode.outgoingFileId(to, wireId), name: original.name, size: original.size, mime: original.mime,
            ...(original.voice && { voice: original.voice }), ...(original.video && { video: original.video }), ...(original.image && { image: original.image }) };
          const file = await copyForForward(original.id, { linkId: to, wireId, timestamp, file: picked }, gone, digests);
          try {
            await this.sendFile({ linkId: to, file, timestamp, forwarded: hops });
          } catch (error) {
            // Refused before it could start (the contact's app takes no files, a stopped chat): no message was kept, so
            // neither is the copy, and the chat says why.
            this.transfers.delete(file.id);
            await removeStored(file.id).catch(() => {});
            throw error;
          }
          result.messageIds.push(`me_${timestamp}`);
          result.sent.push(message.id);
        } catch (error) {
          note(forwardError(error));
        }
      }
    }
    return { results };
  }
  /**
   * A message being forwarded was deleted meanwhile: here, or for everyone by its author. Its deletion is written down
   * (a chat's `deletedIds`, a group's removals) before its file goes, and its row after: either says so.
   */
  private async forwardSourceGone(linkId: string, messageId: string): Promise<boolean> {
    const noted = linkId.startsWith("group:") ? this.groups.isRemoved(linkId.slice("group:".length), messageId)
      : !!this.links.get(linkId)?.stored.deletedIds?.includes(messageId);
    return noted || !await this.storage.getMessage(linkId, messageId);
  }
  /**
   * How many edges took my message (or its edit number `edit`, or my reaction numbered `reaction`, as `react` gave it,
   * or my pin numbered `pin`, as `pinMessage` gave it) so far: what `group send`, `group react` and `pin --wait sent` wait for.
   */
  groupTaken({ groupId, messageId, edit, reaction, pin }: { groupId: string; messageId: string; edit?: number; reaction?: number; pin?: number }): number {
    return this.groups.taken(groupId, messageId, edit, reaction, pin);
  }
  /** The numbers of my reactions and of my pin in a 1:1 chat that the contact has not confirmed: what `react` and `pin` wait for. */
  chatUnconfirmed({ linkId }: { linkId: string }): { reactions: number[]; pin: number | null } {
    const stored = this.links.get(linkId)?.stored;
    return { reactions: (stored?.reactionsOut ?? []).map((r) => r.n), pin: stored?.pinOut?.n ?? null };
  }

  /**
   * Reacts to a message of a chat or a group (WISP 400 § Reactions): shown here at once; a 1:1 chat keeps it until the
   * contact confirms it (the live session, or DHT envelopes meanwhile), a group sends it to its members. In a group, `n`
   * is its number, for `groupTaken`.
   */
  async react({ linkId, messageId, emoji }: { linkId: string; messageId: string; emoji: string }): Promise<{ error: string | null; refused?: boolean; n?: number }> {
    if (typeof linkId !== "string" || !linkId) return { error: "No chat to react in" };
    if (linkId.startsWith("group:")) {
      const groupId = linkId.slice("group:".length);
      // Not a member (removed, say): refused with the reason the group shows, and nothing is kept here.
      if (!this.membership(groupId)) return { error: this.groups.view(groupId)?.statusReason ?? "You are not in this group", refused: true };
      const result = await this.reactions.mine(linkId, messageId, emoji);
      if ("error" in result) return result;
      const sent = await this.sendGroupReaction(groupId, result.reaction);
      return sent.error ? sent : { error: null, n: result.reaction.n };
    }
    const live = this.links.get(linkId);
    if (!live || live.stored.group) return { error: "No such chat" };
    // A compatibility chat's records have no room for one (WISP 402): said, rather than kept here only.
    if (!live.stored.profile) return { error: "Reactions need a current chat; this compatibility chat sends text only." };
    const result = await this.reactions.mine(linkId, messageId, emoji, live.stored.reactionsOut);
    if ("error" in result) return result;
    const reactionsOut = queueReaction(live.stored.reactionsOut ?? [], result.reaction);
    live.stored = { ...live.stored, reactionsOut };
    await this.storage.patchLink(linkId, { reactionsOut });
    this.flushReactions(linkId);
    return { error: null };
  }

  /**
   * Says this side's reactions the contact has not confirmed: on the live session once both sides say `react/1`, at
   * the pace allowed, and again after a while when no receipt came. Off it, they ride on the DHT envelopes.
   */
  private flushReactions(linkId: string): void {
    const live = this.links.get(linkId), link = live?.link;
    const pending = live?.stored.reactionsOut ?? [];
    clearTimeout(this.reactionTimers.get(linkId));
    this.reactionTimers.delete(linkId);
    if (!link || !pending.length) return;
    if (!link.supportsReactions) { link.reactionsPending(); return; }
    let sent = this.reactionsSent.get(linkId);
    if (!sent) this.reactionsSent.set(linkId, sent = new Map());
    let pace = this.reactionPace.get(linkId);
    if (!pace) this.reactionPace.set(linkId, pace = new ReactionWindow(REACTION_LIMITS.send));
    const now = Date.now();
    let wait = REACTION_RESEND_MS;
    for (const reaction of pending) {
      const at = sent.get(reaction.n);
      if (at !== undefined && now - at < REACTION_RESEND_MS) { wait = Math.min(wait, at + REACTION_RESEND_MS - now); continue; }
      if (!pace.take()) { wait = Math.min(wait, pace.wait()); break; }
      if (link.sendReaction(reaction)) return;
      sent.set(reaction.n, now);
    }
    this.reactionTimers.set(linkId, setTimeout(() => this.flushReactions(linkId), Math.max(wait, 50)));
  }

  /** The contact confirmed this side's reaction `n` (on the DHT: every one up to `n`). */
  private async reactionReceipt(linkId: string, n: number, upTo = false): Promise<void> {
    const live = this.links.get(linkId);
    const before = live?.stored.reactionsOut ?? [];
    const reactionsOut = before.filter(r => upTo ? r.n > n : r.n !== n);
    if (!live || reactionsOut.length === before.length) return;
    live.stored = { ...live.stored, reactionsOut };
    for (const r of before) if (!reactionsOut.includes(r)) this.reactionsSent.get(linkId)?.delete(r.n);
    await this.storage.patchLink(linkId, { reactionsOut });
    if (!reactionsOut.length) { clearTimeout(this.reactionTimers.get(linkId)); this.reactionTimers.delete(linkId); }
    // An envelope carries only so many: once the contact took those, the rest go.
    else if (upTo) this.flushReactions(linkId);
  }

  /**
   * A group reaction goes to every member: over each edge in a private group, through the group in a community. Each
   * edge that takes it counts for `groupTaken` (`reactionKey`), as a message does.
   */
  private async sendGroupReaction(groupId: string, reaction: WireReaction): Promise<{ error: string | null }> {
    if (this.groups.isCommunityGroup(groupId)) {
      try { await this.groups.sendCommunityApp(groupId, { t: COMMUNITY_REACTION_FRAME, ...wireReaction(reaction) }, reactionKey(reaction.n)); return { error: null }; }
      catch (error) { return { error: error instanceof Error ? error.message : String(error) }; }
    }
    // Signed, so that hubs pass it on to members I have no edge with (older apps read the wire fields only).
    const frame = { t: GROUP_REACTION_FRAME, g: groupId, ...wireReaction(reaction), ...this.groups.signReaction(groupId, wireReaction(reaction)) };
    // An edge that is down hears it when it opens (`resendGroupReactions`).
    for (const edge of this.memberEdges(groupId).values()) this.sayGroupReaction(groupId, this.links.get(edge)?.link, frame);
    return { error: null };
  }

  /** My reaction frame on one edge of a private group: whether the edge took it (counted for `groupTaken`). */
  private sayGroupReaction(groupId: string, link: GhostLink | null | undefined, frame: WireReaction & { t: string; g: string }): boolean {
    if (!link) return false;
    try { link.sendGroupFrame(frame); } catch { return false; }
    this.groups.noteTaken(groupId, reactionKey(frame.n));
    return true;
  }

  /** A group's history read in flight for edges that opened, by chat: its callers of the moment share it. */
  private readonly edgeOpenReads = new Map<string, Promise<StoredMessage[]>>();

  /**
   * A group's whole history, for what an edge that opens hears again (my latest edits and reactions): the edges that
   * open together, a member back in a group of 8 opening 7, read it once, not twice each. Ended, the next one reads anew.
   */
  private edgeOpenHistory(chat: string): Promise<StoredMessage[]> {
    let read = this.edgeOpenReads.get(chat);
    if (!read) {
      read = this.storage.getMessages(chat).finally(() => this.edgeOpenReads.delete(chat));
      this.edgeOpenReads.set(chat, read);
    }
    return read;
  }

  /**
   * An edge of a private group opened: the member hears my latest reactions again, in case it missed them. The newest
   * `REACTION_LIMITS.send` go now and the rest a window later, while the edge is the same: the member takes 30 a window
   * from me, and 32 at once lost two of them.
   */
  private async resendGroupReactions(groupId: string, linkId: string): Promise<void> {
    if (this.outsideEdge(linkId)) return;
    // Newest first: what the member is likeliest to have missed lands before anything else of mine in its window.
    const mine = groupReactionsToResend(await this.edgeOpenHistory(`group:${groupId}`), REACTION_LIMITS.pending);
    const link = this.links.get(linkId)?.link;
    const say = (batch: WireReaction[]) => {
      for (const reaction of batch) if (!this.sayGroupReaction(groupId, link, { t: GROUP_REACTION_FRAME, g: groupId, ...reaction, ...this.groups.signReaction(groupId, reaction) })) return;
    };
    say(mine.slice(0, REACTION_LIMITS.send));
    // A second past the window, so the first ones have left it on the member's side whatever the edge's delay.
    for (let start = REACTION_LIMITS.send, turn = 1; start < mine.length; start += REACTION_LIMITS.send, turn++) {
      const batch = mine.slice(start, start + REACTION_LIMITS.send);
      setTimeout(() => { if (link && this.links.get(linkId)?.link === link) say(batch); }, turn * (REACTION_LIMITS.windowMs + 1_000));
    }
  }

  /**
   * A reaction from a member of a group: over the edge pinned to them or signed and passed on by a hub (private, read by
   * `Groups`), or signed by them (community).
   */
  private async receiveGroupReaction(groupId: string, member: string, raw: Record<string, unknown> | WireReaction): Promise<void> {
    const membership = this.membership(groupId);
    if (!membership?.members.has(member) || member === membership.me) return;
    const reaction = readReaction(raw);
    if (reaction) await this.reactions.receive(`group:${groupId}`, member, reaction);
  }

  /**
   * Pins a message of a chat or a group, or unpins (WISP 400 § Pinned message): one per chat, the last pin winning. A
   * 1:1 chat keeps it until the contact confirms it on a live session; a group sends it to its members, where the rule
   * (`mayPin`) allows it. In a group, `n` is the pin's number, for `groupTaken`. The message pinned already is not
   * pinned again: nothing goes, and the pin stays its pinner's (`n` only when that is me).
   */
  async pinMessage({ linkId, messageId, remove }: { linkId: string; messageId?: string; remove?: boolean }): Promise<{ error: string | null; refused?: boolean; n?: number }> {
    if (typeof linkId !== "string" || !linkId) return { error: "No chat to pin in" };
    const host = this.pinsHost;
    if (linkId.startsWith("group:")) {
      const groupId = linkId.slice("group:".length), view = this.groups.view(groupId);
      // Not a member (removed, say): refused with the reason the group shows, as a reaction is.
      if (!view || view.status !== "active") return { error: view?.statusReason ?? "You are not in this group", refused: true };
      if (!mayPinIn(view)) return { error: "Only the admin pins in a community" };
      const current = this.groups.pinShown(groupId), pin = await myPin(host, linkId, messageId, !!remove, current);
      if ("error" in pin) return pin;
      // Pinned already: nothing goes. My own pin's number is still the one its edges take (`groupTaken`).
      if ("already" in pin) return { error: null, ...(current?.by === "me" && { n: current.n }) };
      if (this.groups.isCommunityGroup(groupId)) {
        try { await this.groups.sendCommunityApp(groupId, { t: COMMUNITY_PIN_FRAME, id: pin.id, n: pin.n }, pinKey(pin.n)); } catch (error) { return { error: error instanceof Error ? error.message : String(error) }; }
        await this.groups.setPin(groupId, pin);
        return { error: null, n: pin.n };
      }
      const frame = this.groups.pinFrame(groupId, pin);
      if (!frame) return { error: "You are not in this group" };
      await this.groups.setPin(groupId, { ...pin, k: frame.k, sig: frame.sig });
      // An edge that is down hears it when it opens (`edgeUp`).
      for (const member of this.memberEdges(groupId).keys()) this.sendGroupPinFrame(groupId, member);
      return { error: null, n: pin.n };
    }
    const live = this.links.get(linkId);
    if (!live || live.stored.group) return { error: "No such chat" };
    if (!live.stored.profile) return { error: "Pins need a current chat; this compatibility chat sends text only." };
    const pin = await myPin(host, linkId, messageId, !!remove, linkPinShown(live.stored));
    if ("error" in pin) return pin;
    if ("already" in pin) return { error: null };
    await this.keepLinkPin(linkId, pin, { id: pin.id, n: pin.n });
    this.flushPin(linkId);
    return { error: null };
  }

  /** Mini-apps are on in this build (`APPS_ENABLED`) or for this engine (`apps`). */
  private get appsOn(): boolean { return !!(this.options.apps ?? APPS_ENABLED); }
  /** `apps/1` only (`apps: "wire"`): this host runs no mini-app and keeps no store, so nothing is installed here to check. */
  private get appsWireOnly(): boolean { return this.options.apps === "wire"; }

  /** Why an app call is refused: this client runs no mini-app (`apps: false`, or `"wire"` for the store's), or the build has them off. */
  private appsOff(): Error {
    return new Error(this.options.apps === false || this.appsWireOnly ? "Apps do not run on this client" : "Apps are unavailable in this release");
  }
  /** Before an app's frames go to a contact: a version removed or revoked here says nothing more (WISP 1200 § Takedowns). */
  private async appChatRunnable(ref: string, digest?: string): Promise<void> {
    if (!this.appsWireOnly) await this.appStore.chatRunnable({ ref, digest });
  }

  /** A paired 1:1 chat and the chat app id of `ref` in it, from the two pinned participation keys (WISP 1200 § In a chat). */
  private appChat(linkId: string, ref: string): { live: LiveLink; app: string } {
    if (!this.appsOn) throw this.appsOff();
    const live = typeof linkId === "string" ? this.links.get(linkId) : undefined;
    if (!live || live.stored.group || !live.stored.profile) throw new Error("No such chat");
    if (!isAppRef(ref)) throw new Error("Not an app reference");
    // This side's key as kept for the chat, not derived from its seed at every frame an app sends.
    const mine = participationKeyOf(live), { pairedPeerKey } = live.stored;
    if (!mine || !pairedPeerKey) throw new Error("This chat is not paired yet");
    return { live, app: chatAppId(publicKeyFromZ32(mine), publicKeyFromZ32(pairedPeerKey), ref) };
  }

  /** The chat app id of an app in a paired chat: how the contact's frames name it. */
  appId({ linkId, ref }: { linkId: string; ref: string }): { app: string } {
    return { app: this.appChat(linkId, ref).app };
  }

  /**
   * This side opened an app in a paired chat, or updated it: `open` goes to the contact now when the session is live,
   * and again on every session that comes back while it stays open.
   */
  async appOpen({ linkId, ref, version, digest }: { linkId: string; ref: string; version: string; digest?: string }): Promise<{ app: string }> {
    const { live, app } = this.appChat(linkId, ref);
    if (!isAppVersion(version)) throw new Error("Not an app version");
    // A version removed or revoked since it started says nothing more to the contact (WISP 1200 § Takedowns).
    // The calls run side by side: a close (or a later open) that came while this one read the store wins.
    const turn = this.appTurn(linkId, app);
    await this.appChatRunnable(ref, digest);
    if (this.appTurns.get(`${linkId} ${app}`) !== turn) return { app };
    const open = live.appsOpen ??= new Map();
    if (live.link) live.link.openApp(app, version);
    else open.set(app, version);
    return { app };
  }

  /** The last open or close of each app in each chat, by chat and chat app id: an open still reading the store is not the last. */
  private readonly appTurns = new Map<string, number>();
  private nextAppTurn = 0;
  private appTurn(linkId: string, app: string): number {
    const turn = ++this.nextAppTurn;
    this.appTurns.set(`${linkId} ${app}`, turn);
    return turn;
  }

  /** Closes `app` in a chat, and any open of it still on its way. */
  private appCloseIn(linkId: string, live: LiveLink, app: string): void {
    this.appTurn(linkId, app);
    if (live.link) live.link.closeApp(app);
    else live.appsOpen?.delete(app);
  }

  /** This side closed an app in a paired chat: `close` goes now when the session is live. */
  appClose({ linkId, ref }: { linkId: string; ref: string }): void {
    const { live, app } = this.appChat(linkId, ref);
    this.appCloseIn(linkId, live, app);
  }

  /** One data frame of an app open on both sides, on the live session only; nothing is kept to send later. */
  async appSend({ linkId, ref, data, digest }: { linkId: string; ref: string; data: unknown; digest?: string }): Promise<{ error: AppSendError | null }> {
    const { live, app } = this.appChat(linkId, ref);
    if (!live.appsOpen?.has(app)) return { error: "not-open" };
    await this.appChatRunnable(ref, digest);
    return { error: live.link ? live.link.sendAppData(app, data) : "offline" };
  }

  /** Ranges the contact's apps asked, by chat, app and this engine's number for the ask, until a page answers them. */
  private readonly appRanges = new Map<string, AppRangeTask>();
  /**
   * Asks the session no longer serves (cancelled, the contact's app closed, the session ended) that a page may still be
   * reading: its answer sends nothing, and only gives the place back. At most 4 per chat app, the places they hold.
   */
  private readonly appRangesStopped = new Map<string, AppRangeTask>();
  private nextAppRangeAsk = 0;

  /**
   * Every task stays until a page answers it, live or not: until the link settles it, it holds one of its app's places
   * (WISP 1200: at most 4 in flight), so the contact gets `busy` rather than more reads while a page is still reading.
   * The page answers under a number of the engine's, not the contact's: a number the contact cancelled is free for it to
   * ask again while the page still reads the first ask, whose answer must not go out as the second's.
   */
  private appRangeAsked(linkId: string, task: AppRangeTask): void {
    // The chat's asks its session no longer serves leave this table: an answer to one sends nothing. One that still holds
    // a place waits in `appRangesStopped` for the page's answer to give it back; one that holds none (this side's app
    // closed, the link went) waits for nothing, or a page that never answers it left it here for good.
    const link = this.links.get(linkId)?.link;
    for (const [key, held] of this.appRanges) if (key.startsWith(`${linkId} `) && !(held.live && link?.holdsAppRange(held))) {
      this.appRanges.delete(key);
      if (link?.holdsAppRange(held)) this.appRangesStopped.set(key, held);
    }
    for (const [key, held] of this.appRangesStopped) if (key.startsWith(`${linkId} `) && !link?.holdsAppRange(held)) this.appRangesStopped.delete(key);
    const request = ++this.nextAppRangeAsk;
    this.appRanges.set(`${linkId} ${task.app} ${request}`, task);
    const { app, serve, file, offset, length } = task;
    this.events.onAppRange?.(linkId, { app, request, serve, file, offset, length });
  }

  /** The app reference and running version behind each chat app id that served a file, by chat: what an answer is checked against. */
  private readonly appServing = new Map<string, { ref: string; digest?: string }>();

  /** Lets the contact's app read `file`, one of this side's linked files, while both have the app open on this session. */
  async appServe({ linkId, ref, file, digest }: { linkId: string; ref: string; file: string; digest?: string }): Promise<{ serve: string } | { error: "not-open" | "offline" | "peer-closed" }> {
    const { live, app } = this.appChat(linkId, ref);
    if (typeof file !== "string" || !file) throw new Error("Not a file");
    // A version removed or revoked serves nothing to the contact (WISP 1200 § Takedowns).
    await this.appChatRunnable(ref, digest);
    if (!live.link) return { error: "offline" };
    const served = live.link.serveAppFile(app, file);
    if ("serve" in served) this.appServing.set(`${linkId} ${app}`, { ref, ...(digest !== undefined && { digest }) });
    return served;
  }

  appUnserve({ linkId, serve }: { linkId: string; serve: string }): void {
    if (!this.appsOn) throw this.appsOff();
    this.links.get(linkId)?.link?.unserveAppFile(serve);
  }

  /** A page's answer to an `app-range` it served: the bytes and the file's size go to the contact, or why they cannot. */
  async appRangeAnswer({ linkId, app, request, bytes, size, error }: { linkId: string; app: string; request: number; bytes?: Uint8Array; size?: number; error?: "changed" | "gone" }): Promise<void> {
    if (!this.appsOn) throw this.appsOff();
    const key = `${linkId} ${app} ${request}`, task = this.appRanges.get(key) ?? this.appRangesStopped.get(key);
    this.appRanges.delete(key);
    this.appRangesStopped.delete(key);
    if (!task) return;
    // The version that served it, stopped since (WISP 1200 § Takedowns): no byte goes, and every serve of that app ends.
    const serving = this.appServing.get(`${linkId} ${app}`);
    const stopped = serving && await this.appChatRunnable(serving.ref, serving.digest).then(() => false, () => true);
    const link = this.links.get(linkId)?.link;
    if (!link) return;
    if (stopped) {
      link.failAppRange(task, "gone");
      for (const serve of link.appServes(app)) link.unserveAppFile(serve);
      this.appServing.delete(`${linkId} ${app}`);
      return;
    }
    // A task no longer live goes on too: `sendAppRange` sends nothing for it and frees its place.
    if (error === "changed" || error === "gone") return link.failAppRange(task, error);
    if (!(bytes instanceof Uint8Array) || typeof size !== "number" || !Number.isSafeInteger(size) || size < 0) return link.failAppRange(task, "gone");
    void link.sendAppRange(task, bytes, size);
  }

  /** Reads a range of what the contact's app serves in this chat, or why not. */
  async appRemoteRead({ linkId, ref, serve, offset, length, digest }: { linkId: string; ref: string; serve: string; offset: number; length: number; digest?: string }): Promise<{ bytes: Uint8Array; size: number } | { error: string }> {
    const { live, app } = this.appChat(linkId, ref);
    // A version removed or revoked reads nothing of the contact's either.
    await this.appChatRunnable(ref, digest);
    if (!live.link) return { error: "offline" };
    if (!isServeId(serve)) return { error: "not-served" };
    if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(length) || length < 1 || length > APP_RANGE_LIMITS.requestBytes || !Number.isSafeInteger(offset + length)) throw new Error("Not a range");
    try { return await live.link.readAppRange(app, serve, offset, length); } catch (error) { return { error: error instanceof Error ? error.message : "failed" }; }
  }

  /** Every page went away: no app runs here any more, so each open one is closed (`close` goes where it can). */
  appsCloseAll(): void {
    for (const [linkId, live] of this.links) for (const app of [...live.appsOpen?.keys() ?? []]) this.appCloseIn(linkId, live, app);
    // Opens still reading the store: no page is left to run them.
    for (const key of this.appTurns.keys()) this.appTurns.set(key, ++this.nextAppTurn);
  }

  /** An app that went (uninstalled, or a bot no longer serves it) is closed in every chat it was open in, as `appClose` does. */
  appsCloseOf(ref: string): void {
    for (const [linkId, live] of this.links) {
      if (!live.appsOpen?.size) continue;
      const { app } = this.appChat(linkId, ref);
      if (live.appsOpen.has(app)) this.appCloseIn(linkId, live, app);
    }
  }

  /** Keeps a pin of a 1:1 chat when it is newer than the chat's; `out`: mine, to say until the contact confirms it. */
  private async keepLinkPin(linkId: string, came: StoredPin, out?: WirePin): Promise<void> {
    const live = this.links.get(linkId);
    if (!live || !pinIsNewer(live.stored.pin, came)) return;
    // One of a message deleted for everyone (the pin crossed the removal) is marked so as it is kept.
    const pin = came.id && live.stored.removedRefs?.includes(came.id) ? { ...came, removed: true as const } : came;
    const patch = { pin, ...(out && { pinOut: out }) };
    live.stored = { ...live.stored, ...patch };
    await this.storage.patchLink(linkId, patch);
    this.chatChanged(linkId);
  }

  /** Says my pin the contact has not confirmed, once both sides offer `pin/1`; again after a while with no receipt. */
  private flushPin(linkId: string): void {
    const live = this.links.get(linkId), pin = live?.stored.pinOut;
    clearTimeout(this.pinTimers.get(linkId));
    this.pinTimers.delete(linkId);
    // One whose number is no longer a safe integer (made past a pin no receiver takes now) is never taken: not said again.
    if (pin && !validReactionNumber(pin.n)) { void this.pinReceipt(linkId, pin.n); return; }
    if (!pin || !live.link?.supportsPins || live.link.sendPin(pin)) return;
    this.pinTimers.set(linkId, setTimeout(() => this.flushPin(linkId), PIN_LIMITS.resendMs));
  }

  /** The contact confirmed my pin `n`: it is not said again. */
  private async pinReceipt(linkId: string, n: number): Promise<void> {
    const live = this.links.get(linkId);
    if (live?.stored.pinOut?.n !== n) return;
    clearTimeout(this.pinTimers.get(linkId));
    this.pinTimers.delete(linkId);
    live.stored = { ...live.stored, pinOut: undefined };
    await this.storage.patchLink(linkId, { pinOut: undefined });
  }

  /**
   * A pin that came before its message (pinned while I was away: a 1:1 chat's goes as the session opens, a group's as an
   * edge opens, ahead of what waited) names its row once the row is here. Only the rows that changed are read, and only
   * while such a pin stands.
   */
  private async pinnedRowCame(linkId: string, ids: readonly string[]): Promise<void> {
    if (linkId.startsWith("group:")) {
      const groupId = linkId.slice("group:".length), pin = this.groups.pinOf(groupId);
      // A group's row goes by the pin's own id (`pinnedRow`): only that one is read.
      if (!pin?.id || pin.messageId || pin.removed || !ids.includes(pin.id)) return;
      const row = await this.storage.getMessage(linkId, pin.id);
      if (row && replyRef(row, true) === pin.id) await this.groups.pinRowCame(groupId, pin, row.id);
      return;
    }
    const live = this.links.get(linkId), pin = live?.stored.pin;
    if (!live || live.stored.group || !pin?.id || pin.messageId || pin.removed) return;
    for (const id of new Set(ids)) {
      const row = await this.storage.getMessage(linkId, id);
      if (!row || replyRef(row) !== pin.id) continue;
      // A newer pin (or unpin) taken meanwhile is left as it is.
      if (live.stored.pin !== pin) return;
      live.stored = { ...live.stored, pin: { ...pin, messageId: row.id } };
      await this.storage.patchLink(linkId, { pin: live.stored.pin });
      this.chatChanged(linkId);
      return;
    }
  }

  /** A pin that came, as it is kept: who pinned, and its row when it is here. */
  private async pinCame(chat: string, by: string, pin: WirePin): Promise<StoredPin> {
    const row = await pinnedRow(this.pinsHost, chat, pin.id);
    return { id: pin.id, n: pin.n, by, at: Date.now(), ...(row && { messageId: row.id }) };
  }

  /**
   * A pin in a group: signed by `member` and passed on over the edge to `via.from` (private), or sealed by them to the
   * group (community). Kept when the rule allows that member and it is newer; a private group's goes on to the
   * other edges, so members with no edge to the pinner get it.
   */
  private async receiveGroupPin(groupId: string, member: string, pin: WirePin | null, via?: { from: string; frame: GroupPinFrame }): Promise<void> {
    const view = this.groups.view(groupId);
    if (!pin || !view?.myKey || view.status !== "active" || !view.members.some(m => m.key === member)) return;
    if (!mayPin(view.profile, member, view.members.find(m => m.role === "admin")?.key)) return;
    // One that would not be kept (`setPin`'s rule) reads no row.
    if (!pinIsNewer(this.groups.pinOf(groupId), pin)) return;
    const kept = await this.pinCame(`group:${groupId}`, member === view.myKey ? "me" : member, pin);
    if (!await this.groups.setPin(groupId, { ...kept, ...(via && { k: via.frame.k, sig: via.frame.sig }) }) || !via) return;
    for (const key of this.memberEdges(groupId).keys()) if (key !== via.from && key !== member) this.sendGroupPinFrame(groupId, key);
  }

  /**
   * A private group's pin, as its pinner signed it, over the edge to `member`; nothing when it is down (said when it
   * opens). An edge that took my own pin counts for `groupTaken` (`pinKey`).
   */
  private sendGroupPinFrame(groupId: string, member: string): void {
    const pin = this.groups.pinToSay(groupId), edge = this.memberEdges(groupId).get(member);
    // One whose number does not hold counts as none: no member takes it.
    if (!pin?.k || !pin.sig || !edge || this.groups.isCommunityGroup(groupId) || !pinNumberHolds(pin.n)) return;
    const frame: GroupPinFrame = { t: "group-pin", g: groupId, id: pin.id, n: pin.n, k: pin.k, sig: pin.sig };
    const link = this.links.get(edge)?.link;
    if (!link) return;
    try { link.sendGroupFrame(frame); } catch { return; /* said again when it opens */ }
    if (pin.by === "me") this.groups.noteTaken(groupId, pinKey(pin.n));
  }
  /** `admin`: the member a leaving admin handed the role to. */
  async leaveGroup({ groupId }: { groupId: string }): Promise<{ admin?: string }> { const admin = await this.groups.leave(groupId); return admin ? { admin } : {}; }
  removeGroupMember({ groupId, key }: { groupId: string; key: string }): Promise<void> { return this.groups.remove(groupId, key); }
  makeGroupAdmin({ groupId, key }: { groupId: string; key: string }): Promise<void> { return this.groups.makeAdmin(groupId, key); }
  /** The admin of a private group pins a member as a hub, excludes one, or leaves it to the member's app (`role` null). */
  setGroupHub({ groupId, key, role }: { groupId: string; key: string; role: "pin" | "exclude" | null }): Promise<void> { return this.groups.setHub(groupId, key, role); }
  rotateGroup({ groupId }: { groupId: string }): Promise<void> { return this.groups.rotate(groupId); }
  setGroupPicture({ groupId, picture }: { groupId: string; picture: string | null }): Promise<void> { return this.groups.setPicture(groupId, picture); }
  renameGroup({ groupId, name }: { groupId: string; name: string }): Promise<void> { return this.groups.rename(groupId, name); }
  /** The admin of a community group names the node that forwards its calls, or removes it with null (WISP 602). */
  setGroupCall({ groupId, sfu, e2ee }: { groupId: string; sfu: string | null; e2ee?: boolean }): Promise<void> { return this.groups.setCall(groupId, sfu, e2ee); }
  forgetGroup({ groupId }: { groupId: string }): Promise<void> { this.groupEdits.forget(groupId); return this.groups.forget(groupId); }

  /**
   * A pass into the group's call from the node its admin named (WISP 602 · Group Calls), asked with my member key, a
   * private group's as a community's. Throws an engine error a page says in a line: no call, not a member, refused.
   */
  async groupCallToken({ groupId }: { groupId: string }): Promise<GroupCallPass> {
    const me = typeof groupId === "string" ? this.groups.callMember(groupId) : undefined;
    if (!me) throw engineError("groupCallNotMember");
    const sfu = groupCallSfu(me.meta);
    if (!sfu) throw engineError("groupNoCall");
    return fetchGroupCallToken({ sfu, g: groupId, k: me.key, seed: identityFromSeedB64(me.seedB64).seed, name: this.sharedNick, fetch: (...request) => (this.options.groupCallFetch ?? globalThis.fetch)(...request), loopback: this.options.groupCallLoopback === true });
  }

  /**
   * The group's admin acts on a member in its call (WISP 602 § Moderation): `mute` or `allow` the sources `src` of
   * `target`, `remove` `target` from the call (and ban it), `unban` it, or read the room's `state`. Signed with my
   * member key for the node the group's `call` names. Answers the room's state after the act, or a code: `not_admin`
   * and `unsupported` (no node named) before anything is sent. A request that is not one of these throws.
   */
  async groupCallModerate({ groupId, act, target, src }: { groupId: string; act: GroupCallModerationAct; target?: string; src?: GroupCallSource[] }): Promise<GroupCallModerationResult> {
    if (!(GROUP_CALL_MODERATION_ACTS as readonly unknown[]).includes(act)) throw new Error(`act must be one of ${GROUP_CALL_MODERATION_ACTS.join(", ")}`);
    const me = typeof groupId === "string" ? this.groups.callMember(groupId) : undefined;
    if (act !== "state" && (!isZ32Key(target) || target === me?.key)) throw new Error("target must be the key of another member");
    const takesSources = act === "mute" || act === "allow";
    if (takesSources && (!Array.isArray(src) || !src.length || !src.every(s => (GROUP_CALL_SOURCES as readonly unknown[]).includes(s))))
      throw new Error(`src must list one or more of ${GROUP_CALL_SOURCES.join(", ")}`);
    if (!me?.isAdmin) return { ok: false, code: "not_admin" };
    const sfu = groupCallSfu(me.meta);
    if (!sfu) return { ok: false, code: "unsupported" };
    return sendGroupCallModeration({ sfu, g: groupId, seed: identityFromSeedB64(me.seedB64).seed, act, target: act === "state" ? "" : target, src: takesSources ? src : [], fetch: (...request) => (this.options.groupCallFetch ?? globalThis.fetch)(...request) });
  }

  /** Per group, its `call` (`groupCallStamp`) when its node answered the occupancy route 404 or 405: not asked again until it changes. */
  private readonly occupancyUnsupported = new Map<string, string>();

  /**
   * Whether the group's call is on, from the node its `call` names (WISP 602 § Occupancy): how many members are in the
   * room and since when, or why that is not known. Nothing is sent while Hide my IP is on (`hidden`). A node without the
   * route (404, 405) is not asked again until the group's `call` changes or the engine starts again; a 429 says how
   * long to wait, when it says. Never throws.
   */
  async groupCallOccupancy({ groupId }: { groupId: string }): Promise<GroupCallOccupancyResult> {
    const me = typeof groupId === "string" ? this.groups.callMember(groupId) : undefined;
    if (!me) return { ok: false, code: "not_member" };
    // Hide my IP: the group's node (its admin's choice) would learn this device's address every time the page asks, unasked (WISP 602 § Security and privacy).
    if (this.settings.relayOnly === true) return { ok: false, code: "hidden" };
    const sfu = groupCallSfu(me.meta), stamp = groupCallStamp(me.meta);
    if (!sfu || this.occupancyUnsupported.get(groupId) === stamp) return { ok: false, code: "unsupported" };
    this.occupancyUnsupported.delete(groupId);
    const result = await fetchGroupCallOccupancy({ sfu, g: groupId, seed: identityFromSeedB64(me.seedB64).seed, members: me.members, fetch: (...request) => (this.options.groupCallFetch ?? globalThis.fetch)(...request) });
    if (!result.ok && result.code === "unsupported") this.occupancyUnsupported.set(groupId, stamp);
    return result;
  }

  /**
   * The key that seals the group's call media end to end for its newest epoch (WISP 602 § End-to-end encryption), as
   * base64url of its 32 bytes, with that epoch. Null until the epoch's secret arrives, once I am out of the group, and
   * in a group that is not a community (only a community's epochs give one). A page asks again when the group's
   * `epoch` moves, and sets the new key in its call.
   */
  groupCallKey({ groupId }: { groupId: string }): { epoch: number; key: string } | null {
    const sealed = typeof groupId === "string" ? this.groups.communities.session(groupId)?.callKey() : null;
    return sealed ? { epoch: sealed.epoch, key: toBase64Url(sealed.key) } : null;
  }

  /** Rejects when the signal cannot go now (no live session): it is kept and goes on the next one while fresh. */
  async setCallSignal({ linkId, signal }: { linkId: string; signal: string | null }): Promise<void> {
    // A page answered, declined or called in that chat: the contact's offer is not one waiting to ring any more.
    if (signal !== null) this.offersWaiting.delete(linkId);
    await this.links.get(linkId)?.link?.setCallSignal(signal);
  }

  /**
   * A page kept the contact's offer of `ts` as missed, with no ring (placed faster than a person redials): it is no call
   * waiting here. A contact redialling like that every few seconds kept every move of the profile refused, "A call is on".
   */
  callOfferHeld({ linkId, ts }: { linkId: string; ts: number }): void {
    const waiting = this.offersWaiting.get(linkId);
    if (waiting !== undefined && parseCallSignal(waiting)?.ts === ts) this.offersWaiting.delete(linkId);
  }

  /**
   * WISP 401 § Typing: a `stop` always goes (when a `start` stands); a `start` only while the setting is on, with
   * its kind and status checked here (an unknown kind is plain typing, a status with a link is dropped).
   */
  setTyping({ linkId, typing, kind, status }: { linkId: string; typing: boolean; kind?: TypingKind; status?: string }): void {
    const live = this.links.get(linkId);
    if (!live?.stored.profile || live.stored.group) return;
    if (typing === true && this.settings.sendTyping !== false) live.link?.setTyping(true, typingActivity(kind, status));
    else live.link?.setTyping(false);
  }

  /** WISP 902 · Group Mesh § Typing: the same word in a private group, on its edges; a community says nothing yet. */
  setGroupTyping({ groupId, typing, kind, status }: { groupId: string; typing: boolean; kind?: TypingKind; status?: string }): void {
    if (typeof groupId !== "string") return;
    if (typing === true && this.settings.sendTyping !== false) this.groups.setTyping(groupId, true, typingActivity(kind, status));
    else this.groups.setTyping(groupId, false);
  }

  /** The longest a timer waits (a later end is waited for in steps). */
  private static readonly TIMER_MAX_MS = 2 ** 31 - 1;
  /** This profile's presence as the pages last said it (`setPresence`): none before their first word. */
  private ownPresence: Presence | undefined;
  private idleTimer: ReturnType<typeof setTimeout> | undefined;
  /** Ends this profile's status at its `until`. */
  private ownStatusTimer: ReturnType<typeof setTimeout> | undefined;
  /** Per chat: when the contact's status ends, so its view is drawn again without it. */
  private readonly peerStatusTimers = new Map<string, ReturnType<typeof setTimeout>>();

  /**
   * WISP 401 § Presence and status: `active` at a page's word, `idle` 10 minutes after the last one (or at a page's).
   * `null`: none again, as before the first word (a headless daemon whose `daemonPresence` was turned off).
   */
  setPresence({ presence }: { presence: Presence | null }): void {
    if (presence === null) {
      clearTimeout(this.idleTimer);
      if (this.ownPresence === undefined) return;
      this.ownPresence = undefined;
      this.sayStatus();
      return;
    }
    if (presence !== "active" && presence !== "idle") return;
    clearTimeout(this.idleTimer);
    if (presence === "active") this.idleTimer = setTimeout(() => this.setPresence({ presence: "idle" }), STATUS_IDLE_AFTER_MS);
    if (presence === this.ownPresence) return;
    this.ownPresence = presence;
    this.sayStatus();
  }

  /** A status checked as a contact would read it: one already over is none. Said at once, then saved. */
  async setOwnStatus({ status }: { status: PersonStatus }): Promise<void> {
    const clean = liveStatus(personStatus(status));
    if (!clean) return this.clearOwnStatus();
    this.settings = { ...this.settings, ownStatus: clean };
    this.ownStatusChanged();
    await this.storage.putSettings(this.settings);
  }

  async clearOwnStatus(): Promise<void> {
    if (!this.settings.ownStatus) return;
    const { ownStatus: _cleared, ...settings } = this.settings;
    this.settings = settings;
    this.ownStatusChanged();
    await this.storage.putSettings(this.settings);
  }

  getOwnStatus(): { presence?: Presence; status?: PersonStatus; sharePresence: boolean } {
    const status = liveStatus(this.settings.ownStatus);
    return { ...(this.ownPresence ? { presence: this.ownPresence } : {}), ...(status ? { status } : {}), sharePresence: this.settings.sharePresence !== false };
  }

  /** While this profile's status says Do not disturb: messages make no sound and no notice here. */
  private get doNotDisturb(): boolean { return liveStatus(this.settings.ownStatus)?.availability === "dnd"; }

  /** What this side says: presence only while shared, the status while it lasts. */
  private statusToSay(): StatusState {
    const status = liveStatus(this.settings.ownStatus);
    return { ...(this.ownPresence && this.settings.sharePresence !== false ? { presence: this.ownPresence } : {}), ...(status ? { status } : {}) };
  }

  /** Every 1:1 chat's link keeps it and says it where both sides offer `status/1` (a group edge never). */
  private sayStatus(): void {
    const state = this.statusToSay();
    for (const live of this.links.values()) if (live.stored.profile && !live.stored.group) live.link?.setStatus(state);
  }

  private ownStatusChanged(): void {
    this.armOwnStatusEnd();
    this.sayStatus();
    this.metaChanged();
  }

  private armOwnStatusEnd(): void {
    clearTimeout(this.ownStatusTimer);
    const until = this.settings.ownStatus?.until;
    if (until === undefined) return;
    this.ownStatusTimer = setTimeout(() => {
      if (liveStatus(this.settings.ownStatus)) this.armOwnStatusEnd();
      else void this.clearOwnStatus().catch(() => {});
    }, Math.min(Math.max(until - Date.now(), 0), GhostlyNode.TIMER_MAX_MS));
  }

  private redrawAtStatusEnd(linkId: string, until: number | undefined): void {
    clearTimeout(this.peerStatusTimers.get(linkId));
    this.peerStatusTimers.delete(linkId);
    if (until === undefined || until <= Date.now()) return;
    this.peerStatusTimers.set(linkId, setTimeout(() => {
      this.peerStatusTimers.delete(linkId);
      if (until > Date.now()) this.redrawAtStatusEnd(linkId, until);
      else this.chatChanged(linkId);
    }, Math.min(until - Date.now() + 1, GhostlyNode.TIMER_MAX_MS)));
  }

  /**
   * A call's signaling: read the contact's record fast, for its `_call`. A compatibility chat's only: a paired chat's
   * signals go only over its live session (WISP 601), so a read finds nothing for the call, and its data link keeps
   * its own fast reads (an offer's look would be cut short by a call's `fast: false`).
   */
  setFastPoll({ linkId, fast }: { linkId: string; fast: boolean }): void {
    const live = this.links.get(linkId);
    if (live?.stored.profile) return;
    live?.link?.session.setFastPoll(fast);
  }

  /** Used by the viewer: a request to a service some peer shares with us. */
  async request(peerPubKeyZ32: string, serviceId: string, request: ClientRequest): Promise<ClientResponse> {
    const live = [...this.links.values()].find((l) => l.stored.peerPubKeyZ32 === peerPubKeyZ32);
    if (!live) throw new GhostlyHttpError("unknown-peer", "You have no link to this peer");
    if (!live.link) throw new GhostlyHttpError("offline", "Ghostly is offline");
    return live.link.request(serviceId, request);
  }

  // -- wallet and payments --------------------------------------------------

  /**
   * `network`: the Cashu wallet it is added from. A mint's network is its own (a test mint is Testnet's, any other
   * Mainnet's): one of the other network is refused, never filed into that network's wallet (which it would make,
   * unseen from the wallet it was added from). A test mint or one on this machine is known by its address, and is
   * refused from Mainnet before it is contacted. Any other address is Mainnet's only by default: from Testnet it is
   * contacted first, so a typo or a server that is not a mint is named as such, and it is called a mint of real sats
   * only once it answered as a mint.
   */
  async walletAddMint({ url, primary, network }: { url: string; primary?: boolean; network?: WalletNetwork }): Promise<{ url: string; name: string }> {
    const other = !!network && mintNetwork(normalizeMintUrl(url)) !== network;
    if (other && network === "mainnet") throw engineError("testMintOnMainnet");
    const mint = await this.wallet.checkMint(url);
    if (other) throw engineError("realMintOnTestnet");
    const others = this.settings.mints.filter((m) => m !== mint.url);
    const known = others.length !== this.settings.mints.length;
    if (primary) await this.updateSettings({ settings: { mints: [mint.url, ...others] } });
    else if (!known) await this.updateSettings({ settings: { mints: [...others, mint.url] } });
    await this.refreshWallet();
    return mint;
  }

  /**
   * New → a type → a network: the wallet is made in one click, with the known-good defaults of that network, and
   * checked before its card appears: the server answers, the mint says who it is, the chain is the right one. On
   * failure nothing is saved and the error says what to try again. Types that need one thing (a Fedimint invite,
   * a Lightning or on-chain source's form) take it in `invite` or `providerId` + `values`.
   */
  async walletCreate(params: WalletCreate): Promise<WalletInstanceView> {
    const { type, network } = params;
    if (!WALLET_TYPES.includes(type)) throw new Error("Unknown kind of wallet");
    if (network !== "mainnet" && network !== "testnet") throw new Error("Choose Mainnet or Testnet");
    // A wallet at home on another device is neither made again nor joined to here.
    if (type !== "lightning" && type !== "cashu") refuseAway(`${type}:${network}`, WALLET_NAMES[type]);
    if (type === "lightning" || type === "bitcoin") await this.ensureProviders();
    await this.refreshWallet();
    const offer = this.walletView.offers?.find((o) => o.type === type && o.network === network);
    if (offer && !offer.available) throw new Error(offer.reason ?? "This wallet cannot be made here");
    if (offer?.exists && type !== "lightning" && type !== "fedimint") throw new Error(`You already have a ${networkLabel(network)} ${WALLET_NAMES[type]} wallet`);
    const label = `${networkLabel(network)} ${WALLET_NAMES[type]}`;
    let card: string | undefined;
    try {
      if (type === "cashu") await this.createCashu(network);
      else if (type === "arkade") await this.creating(this.arkWallets[network], () => this.arkWallets[network].createDefaultNow());
      else if (type === "usdt") await this.creating(this.usdtWallets[network], () => this.usdtWallets[network].createDefaultNow());
      else if (type === "bark") await this.creating(this.barkWallets[network], () => this.barkWallets[network].createDefaultNow());
      else if (type === "spark") await this.creating(this.sparkWallets[network], () => this.sparkWallets[network].create({ network: sparkNetworkFor(network), apiKey: params.apiKey }));
      else if (type === "fedimint") {
        if (!params.invite?.trim()) throw new Error("Paste the federation's invite code (fed11…)");
        await this.creating(this.fedimintWallets[network], () => this.fedimintWallets[network].join(params.invite!));
        void this.lightnings[network].ensureReady();
      } else {
        const sources = type === "lightning" ? (await this.lightningCard(network, undefined, true)).sources : this.bitcoins[network].sources;
        const providerId = params.providerId ?? "";
        const descriptor = sources.view.offered.find((d) => d.id === providerId);
        if (!descriptor) throw new Error(`Choose a ${type === "lightning" ? "Lightning" : "Bitcoin"} source that runs on ${networkLabel(network)}`);
        // What the person left blank takes the network's default (a BDK wallet's chain), the rest as typed.
        const values = { ...Object.fromEntries(descriptor.fields.flatMap((f) => f.defaults?.[network] ? [[f.name, f.defaults[network]!]] : [])), ...(params.values ?? {}) };
        if (type === "lightning" && providerId === BREEZ_SOURCE) await this.refuseAwayBreez(network, values.mnemonic);
        // Lightning: one more card, next to the network's others (the same source may be added again, not the same wallet).
        if (type === "lightning") card = await this.creating(this.lightnings[network], () => this.lightnings[network].add(providerId, values));
        else await this.creating(sources, () => sources.set(providerId, values));
      }
    } catch (error) {
      await this.refreshWallet();
      throw Object.assign(new Error(createFailure(label, error)), { cause: error });
    }
    await this.refreshWallet();
    const made = this.walletView.wallets?.find((w) => w.type === type && w.network === network && (card === undefined || w.card === card));
    if (!made) throw new Error(`The ${label} wallet did not come up. Nothing was lost: try again.`);
    // Made, by the first-run setup or by hand: the setup has nothing left to make of it (and never makes it again).
    await this.walletSetup.made(type, network);
    this.walletView = { ...this.walletView, setup: this.walletSetup.view() };
    return made;
  }

  /**
   * A creation that waits on the network gets `createTiming.timeoutMs`; then its waits are cut short, and what it did
   * decides (a wait cut short saves nothing). It is never raced: a wallet saved just in time is reported as made.
   */
  private async creating<T>(wallet: { cutShort(): void; resume(): void }, work: () => Promise<T>): Promise<T> {
    let late = false;
    const timer = setTimeout(() => { late = true; wallet.cutShort(); }, createTiming.timeoutMs);
    try { return await work(); }
    catch (error) { throw late && error instanceof ModeChanged ? new Error("It did not answer in time") : error; }
    finally { clearTimeout(timer); wallet.resume(); }
  }

  /** A network's `limit` newest Cashu movements, as its wallet view's history, which keeps only the newest 100 (`wallet history --limit`). */
  walletHistory({ network, limit }: { network: WalletNetwork; limit: number }): Promise<WalletTx[]> {
    return this.wallet.history(network, limit);
  }

  /**
   * "Get test coins", pressed by the person on a Testnet wallet: a small fixed amount from that wallet's own faucet.
   * Cashu, and Lightning through the mints: the test mint pays an invoice asked of it on purpose. USDT: Aave's Sepolia
   * faucet, paid with the wallet's own test ETH. Never Mainnet; nothing else asks a faucet, Receive included.
   */
  async walletTestCoins({ type, network, card }: WalletTestCoins): Promise<TestCoinsResult> {
    if (network !== "testnet") throw new Error("Test coins are for Testnet wallets only");
    if (type === "cashu" || (type === "lightning" && ((await this.lightningCard("testnet", card)).view.providerId ?? CASHU_MINT_SOURCE) === CASHU_MINT_SOURCE)) {
      let got: { amount: number };
      try { got = await this.wallet.testCoins(TEST_COINS_SATS, "testnet"); }
      catch (error) { throw faucetError(error); }
      await this.refreshWallet();
      return { amount: got.amount, unit: "test sats" };
    }
    if (type === "usdt") {
      try { await this.usdtWallets.testnet.getTestTokens(); }
      catch (error) { throw faucetError(error); }
      // Aave's test USDT has 6 decimals, like USDT.
      return { amount: TEST_USDT_FAUCET_AMOUNT / 1e6, unit: "TEST-USDT", pending: true };
    }
    throw new Error("Ghostly cannot ask this wallet's faucet by itself: open it instead");
  }

  /**
   * Removes the `type` wallet of `network`, asked for by the person: its keys, its ecash and its config go, and so does
   * what every chat keeps about it (the network's place in its accepted ways of paying); every other wallet stays.
   * What was already paid to it is claimed first, then what it holds and what it still waits for are checked here
   * again, whatever the page showed: money on this device (or a balance that could not be read), and open requests or
   * invoices whose money would come to this device, are removed only with `acceptLoss`, the person's own confirmation
   * that it becomes unreachable. A payment through it that has not finished stops the removal. Its open requests are
   * closed, and their contacts told, so nobody pays them afterwards. Never logs a seed or a key.
   */
  async walletRemove({ type, network, acceptLoss, card: asked }: WalletRemove): Promise<void> {
    if (!WALLET_TYPES.includes(type)) throw new Error("Unknown kind of wallet");
    if (network !== "mainnet" && network !== "testnet") throw new Error("Choose Mainnet or Testnet");
    await this.lightnings[network].start();
    // A Cashu swap its mint can settle now is settled first: what the removal says is then what is still open.
    if (type === "cashu") {
      let timer: ReturnType<typeof setTimeout> | undefined;
      await Promise.race([this.wallet.settleSwaps(this.networkMints(network)).catch(() => {}), new Promise((resolve) => { timer = setTimeout(resolve, removalTiming.claimMs); })]);
      clearTimeout(timer);
    }
    await this.refreshWallet();
    // A Lightning card: the one named, else the network's default for receiving (a caller from before cards).
    const card = type === "lightning" ? asked ?? this.lightnings[network].receivingId : undefined;
    const lightningName = card !== undefined ? this.walletView.networks?.[network].lightnings?.find((c) => c.card === card)?.name : undefined;
    // What goes, as a noun: a card is a card, not "the … card wallet".
    const label = lightningName ? `${networkLabel(network)} Lightning card “${lightningName}”` : `${networkLabel(network)} ${WALLET_NAMES[type]} wallet`;
    if (!this.walletView.wallets?.some((w) => w.type === type && w.network === network && (card === undefined || w.card === card))) throw new Error(`There is no ${label} to remove`);
    // Its database is on its home device: removed there, never from here.
    refuseAway(type === "lightning" ? `lightning:${network}:${card}` : `${type}:${network}`, lightningName ?? WALLET_NAMES[type]);
    const first = walletRemoval(type, network, this.walletView.networks?.[network], this.walletView.intents, card);
    if (first.comesWith) throw new Error(`Lightning through the Cashu mints comes with your ${networkLabel(network)} Cashu wallet: remove that wallet to remove it`);
    // Ecash minted now is counted in what it holds, not deleted with its invoice.
    if (first.awaiting.length) { await this.claimPaid(type, network, card); await this.refreshWallet(); }
    const removal = first.awaiting.length ? walletRemoval(type, network, this.walletView.networks?.[network], this.walletView.intents, card) : first;
    if (removal.pending) throw new Error(`A payment through this wallet is not finished yet (${removal.pending}). Cancel it or wait for it to settle, then remove the wallet.`);
    if (removalRisksFunds(removal) && acceptLoss !== true) throw new Error(lossRefusal(label, removal));
    // Its open requests close first, while the chats still carry payment frames: once its last wallet goes, a chat
    // may have no way of paying left, and the contact would never hear of it.
    for (const item of removal.awaiting) if (item.kind === "request" && item.paymentId) await this.closeRequest(item.paymentId, `you removed the ${label} it was paid to`).catch(() => {});
    try {
      if (type === "cashu") {
        const mints = this.networkMints(network);
        // An open swap was named in what the person agreed to lose (`walletRemoval`'s `swap` item).
        await this.wallet.forget(mints, acceptLoss === true);
        await this.updateSettings({ settings: { mints: this.settings.mints.filter((m) => !mints.includes(m)) } });
      }
      else if (type === "arkade") await this.arkWallets[network].remove();
      else if (type === "bark") await this.barkWallets[network].remove();
      else if (type === "spark") await this.sparkWallets[network].remove();
      else if (type === "usdt") await this.usdtWallets[network].remove();
      else if (type === "fedimint") await this.fedimintWallets[network].remove();
      else if (type === "lightning") await this.lightnings[network].remove(card!);
      else await this.bitcoins[network].sources.clear();
    } finally {
      await this.refreshWallet();
    }
    // Another Lightning card of the network still takes what the chats accept on it.
    if (!this.walletView.wallets?.some((w) => w.type === type && w.network === network)) await this.forgetChatNetwork(type as PaymentMethodName, network);
    // Its backup reminder goes with it: another wallet of the kind has its own phrase, and asks again.
    const reminders = this.settings.backupReminders;
    if (reminders && type !== "lightning" && `${type}:${network}` in reminders) { await this.saveBackups(forgetWallet(reminders, `${type}:${network}`)); this.metaChanged(); }
  }

  /**
   * Before a wallet goes: its own rail is asked about what was paid to it (the mints about its quotes, the source about
   * its invoices, the chain or server about its requests), so money already there is claimed. Bounded: a mint or a
   * server that does not answer leaves what it holds as it was, still counted as awaited.
   */
  private async claimPaid(type: WalletType, network: WalletNetwork, card?: string): Promise<void> {
    const work = type === "cashu" ? this.wallet.checkQuotes(this.networkMints(network))
      : type === "lightning" ? this.lightnings[network].card(card).reconcile()
      : type === "fedimint" ? this.fedimintWallets[network].checkReceives()
      : type === "bitcoin" ? this.desk.reconcileBitcoinReceipts()
      : type === "arkade" ? this.desk.reconcileArkReceipts()
      : type === "bark" ? this.desk.reconcileBarkReceipts()
      : type === "spark" ? this.desk.reconcileSparkReceipts()
      : this.desk.reconcileUsdtReceipts();
    let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([work.catch(() => {}), new Promise((resolve) => { timer = setTimeout(resolve, removalTiming.claimMs); })]);
    clearTimeout(timer);
  }

  /** A request of ours closes for good (its wallet was removed): never sent again, taken back from the contact's storage too. */
  private async closeRequest(paymentId: string, reason: string): Promise<void> {
    const request = this.desk.payment(paymentId);
    if (!request || !(await this.desk.close(paymentId, reason))) return;
    const message = await this.paymentMessage(request.linkId, paymentId);
    if (message) await this.hold.forget(request.linkId, message.id).catch(() => {});
  }

  /**
   * What the chats keep about a way of paying on a network whose wallet was removed goes back to the default: a chat
   * that had that network off takes it again if a wallet of it is made later, and a way with no wallet left on any
   * network loses its on/off too. The choices about the other network stay. The contacts hear of it from the
   * paired-payments offer, which already names only the ways with a wallet.
   */
  private async forgetChatNetwork(method: PaymentMethodName, network: WalletNetwork) {
    const left = (this.walletView.wallets ?? []).some((w) => w.type === method);
    for (const live of this.links.values()) {
      const stored = live.stored, list = stored.paymentNetworks?.[method];
      const paymentMethods = { ...stored.paymentMethods }, paymentNetworks = { ...stored.paymentNetworks };
      if (!left) { delete paymentMethods[method]; delete paymentNetworks[method]; }
      else if (list && !list.includes(network)) {
        const next = [...list, network];
        if (WALLET_NETWORKS.every((n) => next.includes(n))) delete paymentNetworks[method]; else paymentNetworks[method] = WALLET_NETWORKS.filter((n) => next.includes(n));
      }
      if (JSON.stringify([paymentMethods, paymentNetworks]) === JSON.stringify([{ ...stored.paymentMethods }, { ...stored.paymentNetworks }])) continue;
      await this.storage.patchLink(stored.id, { paymentMethods, paymentNetworks });
      live.stored = { ...stored, paymentMethods, paymentNetworks };
      live.link?.setPaymentMethods(paymentMethods);
      live.link?.setPaymentNetworks?.(this.chatNetworks(live.stored));
      this.capsChanged(stored.id);
      this.chatChanged(stored.id);
    }
    this.metaChanged();
  }

  /** Cashu of one network: its default mints, only those that answer. None answering is a failure, nothing added. */
  private async createCashu(network: WalletNetwork) {
    if (this.networkMints(network).length) throw new Error(`You already have a ${networkLabel(network)} Cashu wallet`);
    const defaults = network === "testnet" ? [TEST_MINT] : DEFAULT_MINTS;
    const answered: string[] = [];
    let last: unknown;
    for (const url of defaults) {
      try { answered.push((await this.wallet.checkMint(url)).url); } catch (error) {
        // The app chose this mint: nobody typed its address, so there is none to check. It did not answer, as any server.
        const unreachable = error instanceof Error ? parseEngineError(error.message) : null;
        last = unreachable?.code === "mintUnreachable" ? Object.assign(engineError("hostUnreachable", unreachable.values), { cause: error }) : error;
      }
    }
    if (!answered.length) throw last instanceof Error ? last : new Error("No mint answered");
    // A mint of the other network stays where it is; these become this network's, the first one primary.
    await this.updateSettings({ settings: { mints: [...this.settings.mints.filter((m) => !answered.includes(m)), ...answered], mintsInitialized: true } });
  }

  /** What New can make on each network, and what is already there. */
  private walletOffers(networks: Record<WalletNetwork, NetworkWalletsView>, wallets: WalletInstanceView[]): WalletOffer[] {
    const has = (type: WalletType, network: WalletNetwork) => wallets.some((w) => w.type === type && w.network === network);
    const offers: WalletOffer[] = [];
    for (const type of WALLET_TYPES) for (const network of WALLET_NETWORKS) {
      const view = networks[network];
      const base = { type, network, exists: has(type, network) };
      // Spark on Mainnet runs on the person's own Breez API key: New asks for it.
      if (type === "spark" && network === "mainnet") offers.push({ ...base, available: true, needs: "apiKey" });
      else if (type === "fedimint") offers.push({ ...base, available: true, needs: "invite" });
      else if (type === "lightning") {
        // A network takes several Lightning cards. The Cashu mints' one comes with a Cashu wallet, and is offered again
        // only to a network that has mints and no such card.
        const cards = this.lightnings[network], cashuCard = !cards.has(CASHU_CARD) && this.networkMints(network).length > 0;
        const providers = view.lightning?.offered.filter((d) => d.id !== CASHU_MINT_SOURCE || cashuCard) ?? [];
        const custom = (view.lightnings ?? []).some((c) => c.providerId !== CASHU_MINT_SOURCE);
        offers.push(providers.length ? { ...base, exists: custom, several: true, available: true, needs: "provider", providers } : { ...base, exists: custom, several: true, available: false, reason: `No Lightning source runs on ${networkLabel(network)} here yet` });
      } else if (type === "bitcoin") {
        const providers = view.bitcoin?.offered ?? [];
        offers.push(providers.length ? { ...base, available: true, needs: "provider", providers } : { ...base, available: false, reason: `No on-chain wallet runs on ${networkLabel(network)} here yet` });
      } else offers.push({ ...base, available: true });
    }
    return offers;
  }

  /** The networks of this profile's wallets, per way of paying: every chat tells its contact (paired-payments). */
  private announcePaymentNetworks(wallets: WalletInstanceView[]) {
    // A wallet at home on another device takes no payment here: it is not offered to contacts.
    const key = JSON.stringify(paymentNetworksOf(wallets.filter((w) => !w.home)));
    if (key === this.announcedNetworks) return;
    this.announcedNetworks = key;
    for (const live of this.links.values()) live.link?.setPaymentNetworks?.(this.chatNetworks(live.stored));
  }
  private announcedNetworks = "";
  /** What a chat announces: the networks of this profile's wallets, per way of paying, that the chat accepts. */
  private chatNetworks(stored: StoredLink): PaymentNetworks {
    const mine = paymentNetworksOf((this.walletView.wallets ?? []).filter((w) => !w.home));
    return Object.fromEntries(Object.entries(mine).map(([method, networks]) => [method, networks!.filter((n) => this.acceptsNetwork(stored, method as PaymentMethodName, n))]));
  }
  /** This chat takes this way of paying on this network (a card on its Accept side). */
  private acceptsNetwork(stored: StoredLink | undefined, method: PaymentMethodName, network: WalletNetwork): boolean {
    return stored?.paymentNetworks?.[method]?.includes(network) ?? true;
  }

  async walletSetPrimaryMint({ url }: { url: string }): Promise<void> {
    if (!this.settings.mints.includes(url)) return;
    await this.updateSettings({ settings: { mints: [url, ...this.settings.mints.filter((m) => m !== url)] } });
    await this.refreshWallet();
  }

  /**
   * Removes one mint of a Cashu wallet. Never one that holds sats, nor a network's last mint (that removes the Cashu
   * wallet: `walletRemove`). One that still waits for money (an invoice not paid yet, paid ecash not claimed) goes
   * only with `acceptLoss`: what is paid to it afterwards is claimed, but shows only once the mint is added again.
   */
  async walletRemoveMint({ url, acceptLoss }: { url: string; acceptLoss?: boolean }): Promise<void> {
    const network = mintNetwork(url);
    const mints = this.networkMints(network);
    if (mints.length === 1 && mints[0] === url) throw engineError("lastMint", { network: networkLabel(network) });
    if ((await this.wallet.balanceAt(url)) > 0) throw engineError("mintHoldsSats");
    const waits = async () => mintAwaiting(url, { network, quotes: await this.wallet.quotes(), payments: this.desk.records(), now: Date.now() });
    if ((await waits()).length) {
      // What was already paid to it is claimed first, even when the person agreed: sats that came in meanwhile are
      // what it holds now, and it is never removed holding them.
      let timer: ReturnType<typeof setTimeout> | undefined;
      await Promise.race([this.wallet.checkQuotes([url]).catch(() => {}), new Promise((resolve) => { timer = setTimeout(resolve, removalTiming.claimMs); })]);
      clearTimeout(timer);
      if ((await this.wallet.balanceAt(url)) > 0) { await this.refreshWallet(); throw engineError("mintHoldsSats"); }
      const awaiting = await waits();
      if (awaiting.length && acceptLoss !== true) {
        const listed = awaiting.map((a) => { const text = ENGLISH_REMOVAL.item(a.kind, ENGLISH_REMOVAL.sats(a.amount, network)); return text.charAt(0).toLowerCase() + text.slice(1); }).join("; ");
        throw new Error(`This mint still waits for money: ${listed}. Confirm that what is paid to it afterwards shows only once you add the mint again to remove it.`);
      }
    }
    await this.updateSettings({ settings: { mints: this.settings.mints.filter((m) => m !== url) } });
    await this.refreshWallet();
  }

  /**
   * `via: "cashu"`: ecash straight from the network's mints (the Cashu card). Otherwise the Lightning card named, or the
   * network's default for receiving.
   */
  async walletReceiveLightning({ amount, via, network, card }: { amount: number; via?: "cashu"; network?: WalletNetwork; card?: string }) {
    const n = this.net(network);
    // A new invoice is money the wallet now waits for: removing it must say so at once, not after something else changed.
    if (via === "cashu") {
      const quote = await this.wallet.receiveLightning(amount, undefined, n);
      this.awaitingSoon();
      return { quote: quote.quote, invoice: quote.invoice, expiresAt: quote.expiresAt, source: CASHU_MINT_SOURCE };
    }
    const created = await (await this.lightningCard(n, card)).createInvoice(amount);
    this.awaitingSoon();
    return { quote: created.paymentHash, invoice: created.invoice, expiresAt: created.expiresAt, paymentHash: created.paymentHash, source: created.source };
  }

  /**
   * The screen shows this invoice of ours (Receive): its mint or its Lightning card asks about it at the fast pace for a
   * while (`INVOICE_PACE.watchMs`), so a payment shows within seconds. The screen says it again while it shows it.
   */
  async walletWatchInvoice({ invoice, network }: { invoice: string; network?: WalletNetwork }) {
    if (typeof invoice !== "string" || !invoice.trim()) throw new Error("invoice is required");
    if (await this.wallet.watch(invoice)) return;
    await this.lightnings[this.net(network)].watch(invoice);
  }

  /**
   * `card`: the Lightning card that will pay; absent, the network's default one. `amount`: the sats chosen for an
   * invoice with no amount, which only the mints pay (`via: "cashu"`); a Lightning source refuses one.
   */
  walletQuoteInvoice({ invoice, via, network, card, amount }: { invoice: string; via?: "cashu"; network?: WalletNetwork; card?: string; amount?: number }) {
    const n = this.net(network);
    return via === "cashu" ? this.wallet.quoteInvoice(invoice, n, amount) : this.lightningCard(n, card).then((c) => c.quote(invoice));
  }

  /**
   * `confirmedReal`: the person confirmed a Mainnet payment as real money; without it one is refused. `linkId` +
   * `invoice`: the chat whose message held the invoice. Paid on Testnet, its contact is told (`sayInvoicePaid`): a test
   * mint's invoice counts only on the payer's word. Still pending, it is told once the payment settles.
   */
  async walletPayQuote({ quote, mint, note, confirmedReal, linkId, invoice }: { quote: string; mint: string; note?: string; confirmedReal?: boolean; linkId?: string; invoice?: string }) {
    // A quote of a Lightning card (each knows its own), or a melt quote the Cashu card asked the mints for.
    const network = WALLET_NETWORKS.find((n) => this.lightnings[n].withQuote(quote));
    const lightning = network && this.lightnings[network].withQuote(quote);
    assertConfirmedReal(network ?? mintNetwork(mint), confirmedReal);
    const paid = lightning ? await lightning.pay(quote, { note }) : await this.wallet.payQuote(quote, mint, note);
    if (linkId && invoice && (network ?? mintNetwork(mint)) === "testnet") this.desk.sayInvoicePaid(linkId, invoice, { pending: !paid });
    return { paid };
  }

  /** A Lightning address or LNURL (LUD-16, LUD-06): resolved here, in the engine, so every platform fetches the same way. */
  lnurlResolve({ text, network }: { text: string; network?: WalletNetwork }) { return this.lightnings[this.net(network)].resolveDestination(text); }
  lnurlInvoice({ id, amount, comment, network }: { id: string; amount: number; comment?: string; network?: WalletNetwork }) { return this.lightnings[this.net(network)].destinationInvoice(id, amount, comment); }
  /** A Lightning card of a network (the default for receiving without `card`), once the network's cards are open. */
  /**
   * A Lightning card of the network (the default for receiving without `card`). One at home on another device is
   * refused (WISP 06 § Wallets that stay home): its source is never connected, paid through or changed here.
   * `anyCard`: only the network's list of sources is wanted (New), not a card to use.
   */
  private async lightningCard(network: WalletNetwork, card?: string, anyCard = false) {
    const cards = this.lightnings[network];
    await cards.start();
    const id = card ?? cards.receivingId;
    if (!anyCard) refuseAway(`lightning:${network}:${id}`, this.walletView.networks?.[network].lightnings?.find((c) => c.card === id)?.name || WALLET_NAMES.lightning);
    return cards.card(card);
  }

  /**
   * A Breez Lightning card from this phrase would open the Breez wallet of a Spark wallet or Breez card at home on
   * another device (one phrase, one database in a profile, `breezDatabaseInUse`): two writers. Refused.
   */
  private async refuseAwayBreez(network: WalletNetwork, mnemonic: string | undefined): Promise<void> {
    if (!mnemonic) return;
    const name = await breezDatabaseInUse(network === "mainnet" ? "bitcoin" : "regtest", normalizePhrase(mnemonic));
    if (awayFrom(`spark:${network}`) !== undefined && (await this.sparkWallets[network].breezDatabase().catch(() => undefined)) === name) refuseAway(`spark:${network}`, WALLET_NAMES.spark);
    for (const [id, other] of (await this.lightnings[network].handoffFacts().catch(() => null))?.breez ?? []) if (other === name) refuseAway(id, WALLET_NAMES.lightning);
  }
  /** The Lightning card that holds this quote, or a refusal: nothing is paid without one. */
  private lightningQuote(network: WalletNetwork, quote: string) {
    const card = this.lightnings[network].withQuote(quote);
    if (!card) throw new Error("This quote is no longer valid: check the invoice again");
    return card;
  }

  checkPayment(params: { linkId: string; paymentId: string }) { return this.desk.checkPayment(params); }

  /**
   * A card's source with new values of its form (secrets are sealed): the same provider only, a card keeps its source.
   * Without `card` (a caller from before cards), "this network's Lightning goes through `providerId`": the card of
   * that very wallet, or a new one, becomes the default for receiving.
   */
  async lightningSetSource({ providerId, values, network, card }: { providerId: string; values: Record<string, string>; network?: WalletNetwork; card?: string }) {
    if (providerId !== CASHU_MINT_SOURCE) await this.ensureProviders();
    const cards = this.lightnings[this.net(network)];
    if (providerId === BREEZ_SOURCE) await this.refuseAwayBreez(this.net(network), values?.mnemonic);
    const target = await this.lightningCard(this.net(network), card, card === undefined);
    if (card !== undefined) {
      if (target.view.providerId !== providerId || providerId === CASHU_MINT_SOURCE) throw new Error("A card keeps its source: add another card with New");
      await target.sources.set(providerId, values);
    } else if (providerId === CASHU_MINT_SOURCE) await this.lightningClearSource({ network });
    else {
      const same = await cards.findSame(providerId, values);
      // A card at home on another device is never this device's default for receiving (as in lightningSetReceive).
      if (same) refuseAway(`lightning:${this.net(network)}:${same}`, this.walletView.networks?.[this.net(network)].lightnings?.find((c) => c.card === same)?.name || WALLET_NAMES.lightning);
      await cards.setReceive(same ?? (await cards.add(providerId, values)));
    }
    await this.refreshWallet();
  }
  /**
   * Back to the Cashu mints (a caller from before cards): the card named, else the default for receiving, is removed,
   * and the Cashu card becomes the default for receiving. A card at home on another device is removed there, never
   * from here (as `walletRemove`).
   */
  async lightningClearSource(params?: { network?: WalletNetwork; card?: string }) {
    const network = this.net(params?.network), cards = this.lightnings[network];
    await cards.start();
    const id = params?.card ?? cards.receivingId;
    refuseAway(`lightning:${network}:${id}`, this.walletView.networks?.[network].lightnings?.find((c) => c.card === id)?.name || WALLET_NAMES.lightning);
    if (id !== CASHU_CARD) await cards.remove(id);
    if (!cards.has(CASHU_CARD) && this.networkMints(network).length) await cards.add(CASHU_MINT_SOURCE, {});
    if (cards.has(CASHU_CARD) && this.networkMints(network).length) await cards.setReceive(CASHU_CARD);
    await this.refreshWallet();
  }
  async lightningRetrySource(params?: { network?: WalletNetwork; card?: string }) { await this.ensureProviders(); await (await this.lightningCard(this.net(params?.network), params?.card)).sources.retryNow(); await this.refreshWallet(); }
  async lightningReconfigureSource({ values, network, card }: { values: Record<string, string>; network?: WalletNetwork; card?: string }) { await this.ensureProviders(); await (await this.lightningCard(this.net(network), card)).sources.reconfigure(values); await this.refreshWallet(); }
  async lightningRefresh(params?: { network?: WalletNetwork; card?: string }) { const lightning = await this.lightningCard(this.net(params?.network), params?.card); await lightning.sources.refresh(); await lightning.reconcile(); }
  /** Makes a card its network's default for receiving: chat requests and Receive use it unless another is picked. */
  async lightningSetReceive({ network, card }: { network: WalletNetwork; card: string }) {
    // A card at home on another device cannot receive here, so it is never this device's default for receiving.
    refuseAway(`lightning:${this.net(network)}:${card}`, this.walletView.networks?.[this.net(network)].lightnings?.find((c) => c.card === card)?.name || WALLET_NAMES.lightning);
    await this.lightnings[this.net(network)].setReceive(card); await this.refreshWallet();
  }
  async lightningRename({ network, card, name }: { network: WalletNetwork; card: string; name: string }) { await this.lightnings[this.net(network)].rename(card, name); await this.refreshWallet(); }
  /**
   * The on-chain source of a network at home on another device (a Bitcoin Core wallet stays home, WISP 06 § Wallets
   * that stay home) is never set, cleared, retried or reconfigured here: each would write over the record its home
   * device runs from, or connect to a wallet only that device may use.
   */
  private refuseAwayBitcoin(network: WalletNetwork): void {
    refuseAway(`bitcoin:${network}`, WALLET_NAMES.bitcoin);
  }
  async bitcoinSetSource({ providerId, values, network }: { providerId: string; values: Record<string, string>; network?: WalletNetwork }) { this.refuseAwayBitcoin(this.net(network)); await this.ensureProviders(); await this.bitcoins[this.net(network)].sources.set(providerId, values); await this.refreshWallet(); }
  async bitcoinClearSource(params?: { network?: WalletNetwork }) { this.refuseAwayBitcoin(this.net(params?.network)); await this.bitcoins[this.net(params?.network)].sources.clear(); await this.refreshWallet(); }
  async bitcoinRetrySource(params?: { network?: WalletNetwork }) { this.refuseAwayBitcoin(this.net(params?.network)); await this.ensureProviders(); await this.bitcoins[this.net(params?.network)].sources.retryNow(); await this.refreshWallet(); }
  async bitcoinReconfigureSource({ values, network }: { values: Record<string, string>; network?: WalletNetwork }) { this.refuseAwayBitcoin(this.net(network)); await this.ensureProviders(); await this.bitcoins[this.net(network)].sources.reconfigure(values); await this.refreshWallet(); }
  async bitcoinReceiveAddress(params?: { network?: WalletNetwork }) { const address = await this.bitcoins[this.net(params?.network)].receiveAddress(); await this.refreshWallet(); return address; }
  bitcoinRefresh(params?: { network?: WalletNetwork }) { return this.bitcoins[this.net(params?.network)].sources.refresh(); }

  async walletInspectCashu({ text }: { text: string }) {
    return { inspection: await this.wallet.inspect(text) };
  }

  async walletReceiveToken({ token }: { token: string }) {
    const { amount, fee } = await this.wallet.receiveToken(token.trim());
    return { amount, fee };
  }

  /** `network`: only that network's Cashu wallet (its mints). */
  walletExport(params?: { network?: WalletNetwork }) {
    return this.wallet.exportTokens(params?.network ? this.networkMints(params.network) : undefined);
  }

  /**
   * A backup goes into the wallet of its own network, whichever was asked: the file says which, and a wallet of the
   * other network refuses it untouched (WrongNetworkError) before this hands it on.
   */
  private async restoreInto<W, R>(wallets: PerNetwork<W>, network: WalletNetwork | undefined, restore: (wallet: W) => Promise<R>): Promise<{ wallet: W; result: R }> {
    const kind = wallets === (this.arkWallets as unknown) ? "arkade" : wallets === (this.barkWallets as unknown) ? "bark" : wallets === (this.sparkWallets as unknown) ? "spark" : wallets === (this.usdtWallets as unknown) ? "usdt" : wallets === (this.fedimintWallets as unknown) ? "fedimint" : null;
    if (kind) refuseAway(`${kind}:${this.net(network)}`, WALLET_NAMES[kind]);
    const first = wallets[this.net(network)];
    try { return { wallet: first, result: await restore(first) }; }
    catch (error) {
      if (!(error instanceof WrongNetworkError)) throw error;
      const wallet = wallets[error.network];
      return { wallet, result: await restore(wallet) };
    }
  }

  // Each wallet call acts on one network's wallet: the one named, else the legacy page's. A create names its chain,
  // and so its network.
  usdtCreate(params: Parameters<EngineApi["usdtCreate"]>[0]) { return this.usdtWallets[usdtMode(params.network)].create(params); }
  usdtUnlock(params: { password: string; network?: WalletNetwork }) { return this.usdtWallets[this.net(params.network)].unlock(params.password); }
  usdtReveal(params: { password?: string; network?: WalletNetwork }) { return this.copied("usdt", params?.network, () => this.usdtWallets[this.net(params?.network)].reveal(params?.password)); }
  usdtLock(params?: { network?: WalletNetwork }) { return this.usdtWallets[this.net(params?.network)].lock(); }
  usdtRefresh(params?: { network?: WalletNetwork }) { return this.usdtWallets[this.net(params?.network)].refresh(); }
  usdtExportBackup(params: { password: string; network?: WalletNetwork }) { return this.copied("usdt", params.network, () => this.usdtWallets[this.net(params.network)].exportBackup(params.password)); }
  async usdtRestoreBackup(params: { text: string; password: string; network?: WalletNetwork }) { const { wallet } = await this.restoreInto(this.usdtWallets, params.network, (w) => w.restoreBackup(params.text, params.password)); await wallet.ensureReady(); }
  arkCreate(params: Parameters<EngineApi["arkCreate"]>[0]) { return this.arkWallets[arkMode(params.network)].create(params); }
  arkUnlock(params: { password: string; network?: WalletNetwork }) { return this.arkWallets[this.net(params.network)].unlock(params.password); }
  arkLock(params?: { network?: WalletNetwork }) { return this.arkWallets[this.net(params?.network)].lock(); }
  arkBackup(params: { password?: string; network?: WalletNetwork }) { return this.copied("arkade", params?.network, () => this.arkWallets[this.net(params?.network)].backup(params?.password)); }
  arkExportBackup(params: { password: string; network?: WalletNetwork }) { return this.copied("arkade", params.network, () => this.arkWallets[this.net(params.network)].exportBackup(params.password)); }
  async arkRestoreBackup(params: { text: string; password: string; network?: WalletNetwork }) { const { wallet } = await this.restoreInto(this.arkWallets, params.network, (w) => w.restoreBackup(params.text, params.password)); await wallet.ensureReady(); }
  arkRefresh(params?: { network?: WalletNetwork }) { return this.arkWallets[this.net(params?.network)].refresh(); }
  arkRecover(params?: { network?: WalletNetwork }) { return this.arkWallets[this.net(params?.network)].recover(); }
  barkCreate(params: Parameters<EngineApi["barkCreate"]>[0]) { return this.barkWallets[barkMode(params.network)].create(params); }
  barkBackup(params?: { network?: WalletNetwork }) { return this.copied("bark", params?.network, () => this.barkWallets[this.net(params?.network)].backup()); }
  barkExportBackup(params: { password: string; network?: WalletNetwork }) { return this.copied("bark", params.network, () => this.barkWallets[this.net(params.network)].exportBackup(params.password)); }
  async barkRestoreBackup(params: { text: string; password: string; network?: WalletNetwork }) { const { wallet } = await this.restoreInto(this.barkWallets, params.network, (w) => w.restoreBackup(params.text, params.password)); await wallet.ensureReady(); }
  barkRefresh(params?: { network?: WalletNetwork }) { return this.barkWallets[this.net(params?.network)].refresh(); }
  barkBoard(params?: { network?: WalletNetwork }) { return this.barkWallets[this.net(params?.network)].board(); }
  /** An invite's federation is on one network: the wallet of that network previews and joins it. */
  async fedimintPreview(params: { invite: string; network?: WalletNetwork }) { return (await this.restoreInto(this.fedimintWallets, params.network, (w) => w.preview(params.invite))).result; }
  async fedimintJoin(params: { invite: string; recover?: boolean; network?: WalletNetwork }) {
    const { wallet, result } = await this.restoreInto(this.fedimintWallets, params.network, (w) => w.join(params.invite, { recover: !!params.recover }));
    void this.lightnings[wallet.network].ensureReady();
    return result;
  }
  fedimintLeave(params: { federation: string }) { return (this.fedimintOf(params.federation) ?? this.fedimintWallets.mainnet).leave(params.federation); }
  /** Asked to read again: a federation waiting to be opened again is tried now too. */
  async fedimintRefresh(params?: { network?: WalletNetwork }) { for (const network of params?.network ? [params.network] : WALLET_NETWORKS) { this.fedimintWallets[network].wake(); await this.fedimintWallets[network].refresh(); } }
  /** `confirmedReal`: notes of a Mainnet federation are real money, handed over as text; without it they are refused. */
  async fedimintSpendNotes(params: { federation: string; amount: number; confirmedReal?: boolean }) {
    const wallet = this.fedimintOf(params.federation) ?? this.fedimintWallets.mainnet;
    // Mainnet when the wallet is, or when the federation itself says Bitcoin: either one is real money.
    const network = wallet.network === "mainnet" || wallet.federation(params.federation)?.network === "bitcoin" ? "mainnet" : wallet.network;
    assertConfirmedReal(network, params.confirmedReal);
    const { notes, operationId } = await wallet.spendNotes(params.federation, params.amount);
    return { notes, operation: operationId };
  }
  /** Pasted notes go to the wallet that joined their federation, whichever network it is on. */
  async fedimintReceiveNotes(params: { notes: string; network?: WalletNetwork }) {
    for (const network of WALLET_NETWORKS) {
      const wallet = this.fedimintWallets[network];
      if (await wallet.inspectNotes(params.notes).catch(() => null)) return wallet.receiveNotes(params.notes);
    }
    return this.fedimintWallets[this.net(params.network)].receiveNotes(params.notes);
  }
  fedimintInvoice(params: { federation: string; amount: number; memo?: string }) { return (this.fedimintOf(params.federation) ?? this.fedimintWallets.mainnet).createInvoice(params.federation, params.amount, params.memo ?? "").then(({ invoice }) => ({ invoice })); }
  fedimintTakeBack(params: { federation: string; operation: string }) { return (this.fedimintOf(params.federation) ?? this.fedimintWallets.mainnet).takeBack(params.federation, params.operation); }
  fedimintBackup(params?: { network?: WalletNetwork }) { return this.copied("fedimint", params?.network, () => this.fedimintWallets[this.net(params?.network)].backup()); }
  fedimintExportBackup(params: { password: string; network?: WalletNetwork }) { return this.copied("fedimint", params.network, () => this.fedimintWallets[this.net(params.network)].exportBackup(params.password)); }
  async fedimintRestoreBackup(params: { text: string; password: string; network?: WalletNetwork }) { return (await this.restoreInto(this.fedimintWallets, params.network, (w) => w.restoreBackup(params.text, params.password))).result; }
  fedimintRestorePhrase(params: { mnemonic: string; invites: string[]; network?: WalletNetwork }) { return this.fedimintWallets[this.net(params.network)].restorePhrase(params.mnemonic, params.invites); }
  /** A Spark wallet on the chain named (Mainnet with a Breez API key), or one restored from a phrase. */
  async sparkCreate(params: Parameters<EngineApi["sparkCreate"]>[0]) { await this.sparkWallets[sparkMode(params.network)].create(params); }
  async sparkBackup(params?: { network?: WalletNetwork }) { const { mnemonic, network } = await this.copied("spark", params?.network, () => this.sparkWallets[this.net(params?.network)].backup()); return { mnemonic, network }; }
  sparkExportBackup(params: { password: string; network?: WalletNetwork }) { return this.copied("spark", params.network, () => this.sparkWallets[this.net(params.network)].exportBackup(params.password)); }
  async sparkRestoreBackup(params: { text: string; password: string; apiKey?: string; network?: WalletNetwork }) { const { wallet } = await this.restoreInto(this.sparkWallets, params.network, (w) => w.restoreBackup(params.text, params.password, params.apiKey)); await wallet.ensureReady(); }
  sparkRefresh(params?: { network?: WalletNetwork }) { return this.sparkWallets[this.net(params?.network)].refresh(); }
  /**
   * One seed for both: the Spark wallet of a network becomes that network's Breez Lightning source too. The SDK is
   * shared (same seed, same storage), so there is one wallet and one balance behind the Spark and Lightning cards.
   */
  async sparkUseForLightning(params?: { network?: WalletNetwork }) {
    const network = this.net(params?.network);
    // A Spark wallet at home on another device: its Breez wallet is opened there only.
    refuseAway(`spark:${network}`, WALLET_NAMES.spark);
    const { mnemonic, apiKey } = await this.sparkWallets[network].backup();
    await this.lightningSetSource({ providerId: BREEZ_SOURCE, values: { mnemonic, ...(apiKey ? { apiKey } : {}) }, network });
  }
  async preparePayment(params: Parameters<EngineApi["preparePayment"]>[0]) {
    // The card chosen and what it pays are on one network, or nothing is prepared: test coins never pay for real money.
    const paying = params.target.method === "cashu" ? mintNetwork(params.target.provider) : walletNetworkOf(params.target.network);
    if (params.network && params.network !== paying) throw new Error(crossNetwork(params.network, paying));
    if (params.linkId) {
      await this.linkWhenAdded(params.linkId);
      const link=this.paymentLink(params.linkId); if(!link)throw new Error("The peer is offline");
      // Whom the link pays: the chat's contact, or the community member it names.
      const payee=this.links.get(params.linkId)?.stored.peerPubKeyZ32 ?? parsePayLink(params.linkId)?.member ?? "";
      await link.requirePaymentSupport();
      if(params.target.method==="cashu" && !link.allowsPayment("cashu"))throw new Error("Cashu is off in this chat");
      if(params.target.method==="usdt" && !link.supportsUsdtPayments)throw new Error("This peer does not support USDT payments");
      if(params.target.method==="arkade" && !link.supportsArkPayments)throw new Error("This peer does not support Ark payments");
      if(params.target.method==="bark" && !link.supportsBarkPayments)throw new Error("This peer does not support Bark payments");
      if(params.target.method==="bitcoin" && !link.supportsBitcoinPayments)throw new Error("This peer does not take on-chain Bitcoin in this chat");
      if(params.target.method==="fedimint" && !link.supportsFedimintPayments)throw new Error("This peer does not take Fedimint in this chat");
      if(params.target.method==="spark" && !link.supportsSparkPayments)throw new Error("This peer does not take Spark in this chat");
      // A way this chat has off on that network (its Accept side) pays nothing here, as it takes nothing.
      if(!this.acceptsNetwork(this.links.get(params.linkId)?.stored, params.target.method, paying))throw new Error(`${networkLabel(paying)} ${WALLET_NAMES[params.target.method]} is off in this chat`);
      const request=params.requestId ? this.desk.payment(params.requestId) : undefined;
      if(params.requestId){
        if(!request || request.linkId!==params.linkId || request.direction!=="in" || request.state!=="pending" || request.amount!==params.amount)throw new Error("Payment review does not match the authenticated request");
        if(params.target.method!=="cashu" ? JSON.stringify(request.target)!==JSON.stringify(params.target) : !!request.target || params.target.address!==request.id || !request.mints?.includes(params.target.provider))throw new Error("Selected method or mint does not match the authenticated request");
        // A failed payment still holding its token was not taken back yet: the contact may still redeem it.
        if(request.lightningPending || this.requestPaidHere(request.id, params.linkId))throw engineError("requestPaymentInFlight");
        const asked=paymentNetwork(request);
        if(asked!==paying)throw new Error(crossNetwork(paying, asked));
      } else if(params.target.method!=="cashu" || !payee || params.target.address!==payee)throw new Error("Destination does not match the authenticated peer");
      params={...params,payee};
    }
    if(params.target.method==="cashu" && !params.linkId)throw new Error("Select a Cashu chat request first");
    if(params.target.method==="fedimint" && !params.requestId)throw new Error("Fedimint ecash is paid on a contact's request in a chat");
    const memo=typeof params.memo==="string" ? params.memo.trim().slice(0,140) || undefined : undefined;
    return this.paymentCoordinator.prepare(params.target,params.amount,params.feeCap,{payee:params.payee,linkId:params.linkId,requestId:params.requestId,memo});
  }
  /**
   * A payment of mine for this request is out, or failed with its ecash not taken back yet (the contact may still
   * redeem it): paying the request again would pay it twice.
   */
  private requestPaidHere(requestId: string, linkId: string): boolean {
    return this.desk.records().some(p=>p.kind==="payment" && p.requestId===requestId && p.linkId===linkId && p.state!=="reclaimed" && (p.state!=="failed" || !!p.token));
  }
  /** The wallets of a review's network read again after it moved money. */
  private async refreshNetwork(review: PaymentReview) {
    const network = review.method === "cashu" ? mintNetwork(review.provider) : walletNetworkOf(review.network);
    await this.arkWallets[network].refresh(); await this.barkWallets[network].refresh(); await this.sparkWallets[network].refresh(); await this.usdtWallets[network].refresh();
  }
  /** `confirmedReal`: the person confirmed a Mainnet payment as real money; without it one is refused. */
  async approvePayment(params: {id:string;confirmedReal?:boolean}) {
    const intent=await intentRepository.get(params.id);
    if(intent)assertConfirmedReal(intent.review.method==="cashu" ? mintNetwork(intent.review.provider) : walletNetworkOf(intent.review.network), params.confirmedReal);
    if(intent?.review.linkId) {
      const link=this.paymentLink(intent.review.linkId);
      if(!link || (intent.review.method==="arkade" && !link.supportsArkPayments))throw engineError("reconnectBeforeApprove");
      // A request closed or paid meanwhile says so first: the contact may have turned that way of paying off because of it.
      if (intent.review.requestId) {
        const request = this.desk.payment(intent.review.requestId);
        if (!request || request.state !== "pending" || request.lightningPending) throw engineError("requestNotAwaiting");
        // Paid since this review was made (`chat pay-request`, ecash waiting on the contact's answer): it would pay twice.
        if (this.requestPaidHere(request.id, intent.review.linkId)) throw engineError("requestPaymentInFlight");
      }
      // Reach the contact first, as preparing does: until the chat is live again (after a restart, say), its ways of
      // paying are not known, and Cashu would read as off.
      await link.requirePaymentSupport();
      if(intent.review.method==="usdt" && !link.supportsUsdtPayments)throw new Error("Reconnect a peer supporting USDT before approving");
      if(intent.review.method==="bark" && !link.supportsBarkPayments)throw new Error("Reconnect a peer supporting Bark before approving");
      if(intent.review.method==="bitcoin" && !link.supportsBitcoinPayments)throw new Error("Reconnect a peer taking on-chain Bitcoin before approving");
      if(intent.review.method==="fedimint" && !link.supportsFedimintPayments)throw new Error("Reconnect a peer taking Fedimint before approving");
      if(intent.review.method==="spark" && !link.supportsSparkPayments)throw new Error("Reconnect a peer taking Spark before approving");
      if(intent.review.method==="cashu" && !link.allowsPayment("cashu"))throw new Error("Cashu is off in this chat");
    }
    const review=await this.paymentCoordinator.approve(params.id);
    await this.desk.confirmReviewedCashu(review);
    if(review.state==="settled")await this.desk.recordArk(review).catch(()=>{});
    await this.desk.recordBark(review).catch(()=>{});
    await this.desk.recordBitcoin(review).catch(()=>{});
    await this.desk.recordSpark(review).catch(()=>{});
    await this.desk.recordUsdt(review).catch(()=>{});
    await this.refreshNetwork(review);return review;
  }
  async reconcilePayment(params: {id:string}) {
    const review=await this.paymentCoordinator.reconcile(params.id);
    await this.desk.confirmReviewedCashu(review);
    if(review.state==="settled")await this.desk.recordArk(review).catch(()=>{});
    await this.desk.recordBark(review).catch(()=>{});
    await this.desk.recordBitcoin(review).catch(()=>{});
    await this.desk.recordSpark(review).catch(()=>{});
    await this.desk.recordUsdt(review).catch(()=>{});
    await this.refreshNetwork(review);return review;
  }
  cancelPayment(params: {id:string}) { return this.paymentCoordinator.cancel(params.id); }
  /**
   * Reviews left pending that no Approve can send: past their expiry (a direct send reviewed and never approved, say),
   * or for a request paid some other way or closed meanwhile. Cancelled as Cancel does, so nothing they reserved stays
   * held and they leave the wallet's list of payments to finish; each stays in the store as cancelled. A review
   * approved, submitted or of unknown outcome is never touched.
   */
  async dropStaleReviews(now = Date.now()): Promise<PaymentReview[]> {
    if (this.shuttingDown) return [];
    return this.paymentCoordinator.dropStale(now, (review) => {
      const request = review.requestId ? this.desk.payment(review.requestId) : undefined;
      return !!request && request.linkId === review.linkId && (request.state === "settled" || !!request.closed);
    }).catch(() => []);
  }

  /** `network`: the Cashu card of that network sends (its mints). `confirmedReal`: required on Mainnet. */
  async sendPayment(params: { linkId: string; amount: number; memo?: string; timestamp: number; network?: WalletNetwork; confirmedReal?: boolean }) {
    const live = await this.linkWhenAdded(params.linkId);
    // Ecash is a bearer token: it is never held for an away contact, only a request for it is.
    if (live && this.holdingFor(live)) throw new Error("Ecash is not held for an away contact. Send a request instead, or wait until they are back.");
    const sent = await this.desk.send({ ...params, network: this.net(params.network) });
    // Sent, as a text is: whatever this side was typing is done.
    this.setTyping({ linkId: params.linkId, typing: false });
    return sent;
  }

  /** `network`: the card's network; the request is paid only by a wallet of that network. */
  /** `card`: the Lightning card the request's invoice comes from; absent, the network's default for receiving. */
  async requestPayment(params: { linkId: string; amount: number; memo?: string; timestamp: number; method?: "cashu" | "arkade" | "usdt" | "bark" | "bitcoin" | "fedimint" | "spark"; rail?: "cashu" | "lightning"; network?: WalletNetwork; card?: string }) {
    await this.linkWhenAdded(params.linkId);
    return this.desk.request({ linkId: params.linkId, amount: params.amount, memo: params.memo, timestamp: params.timestamp, method: params.method, network: this.net(params.network), card: params.card,
      ...(params.rail === "cashu" || params.rail === "lightning" ? { rail: params.rail } : {}) });
  }

  /** A request any member of a group may pay, once (WISP 902 § Payments). */
  requestGroupPayment(params: { groupId: string; amount: number; memo?: string; timestamp: number; rail: "cashu" | "lightning"; network?: WalletNetwork; card?: string }) {
    const group = this.groups.view(params.groupId);
    if (group?.status !== "active") throw new Error("You are not in this group");
    if (group.members.length < 2) throw new Error("Nobody else is in the group yet");
    return this.desk.requestFromGroup({ ...params, network: this.net(params.network) });
  }

  /** Paying on a card without a request (Ark, Bark, Spark, USDT, on-chain): the contact's app answers with one, on this card's network. */
  async askToPay(params: { linkId: string; amount: number; method: "arkade" | "usdt" | "bark" | "bitcoin" | "spark" | "fedimint"; memo?: string; timestamp: number; network?: WalletNetwork }) {
    if (params.method !== "arkade" && params.method !== "usdt" && params.method !== "bark" && params.method !== "bitcoin" && params.method !== "fedimint" && params.method !== "spark") throw new Error("Only Ark, Bark, Spark, USDT, on-chain Bitcoin and Fedimint are paid this way");
    await this.linkWhenAdded(params.linkId);
    return this.desk.ask({ ...params, network: this.net(params.network) });
  }

  /**
   * `network`: the card chosen to pay; a request of the other network is refused, nothing spent. `card`: the Lightning card
   * that pays; absent, the network's default one. `confirmedReal`: required on Mainnet.
   */
  async payRequest(params: { linkId: string; paymentId: string; via?: "lightning"; maxFee?: number; network?: WalletNetwork; confirmedReal?: boolean; card?: string }) {
    // A review made for this open request could still be approved once this paid it, and pay it twice (a Cashu review
    // reserves no ecash). One still pending is cancelled first, so no Approve sends it; one approved or sent may
    // hold money, and nothing is paid here. A request that names where to pay (`target`) is paid only through its
    // review, and the desk refuses it below: its review is left alone.
    const request = this.desk.payment(params.paymentId);
    if (request?.kind === "request" && request.direction === "in" && request.linkId === params.linkId && request.state === "pending" && !request.target) {
      for (const { review } of await intentRepository.list()) {
        if (review.requestId !== request.id || review.linkId !== params.linkId || review.state === "failed" || review.state === "cancelled") continue;
        if (review.state === "pending" && await this.paymentCoordinator.cancel(review.id).then(() => true, () => false)) continue;
        throw engineError("requestHasPayment");
      }
    }
    return this.desk.payRequest(params);
  }

  async reclaimPayment({ paymentId }: { paymentId: string }): Promise<void> {
    await this.desk.reclaim(paymentId);
    await this.reviewTakenBack(paymentId);
  }

  /**
   * A reviewed payment whose ecash this wallet took back: its review ends failed, at once. The mint reads that ecash
   * spent (this wallet redeemed it), which the review would otherwise take for the contact being paid, and a request
   * whose review reads paid can never be reviewed again. Only when the ecash is back for certain (`reclaimed`).
   */
  private async reviewTakenBack(id: string): Promise<void> {
    if (this.desk.payment(id)?.state !== "reclaimed") return;
    const intent = await intentRepository.get(id);
    if (!intent || intent.review.method !== "cashu" || !["submitted", "unknown", "settled"].includes(intent.review.state)) return;
    await intentRepository.put({ ...intent, review: { ...intent.review, state: "failed", error: engineText("paymentTakenBack") } });
    this.metaChanged();
  }

  // -- services ------------------------------------------------------------

  addService({ name, target }: { name: string; target: string }): { serviceId: string } {
    const cleanName = name.trim().slice(0, 48);
    if (!cleanName) throw new Error("Give the service a name");
    const normalized = formatLocalTarget(parseLocalTarget(target));
    const service: StoredService = {
      id: serviceIdFromName(
        cleanName,
        this.services.map((s) => s.id),
      ),
      name: cleanName,
      target: normalized,
      enabled: true,
      createdAt: Date.now(),
    };
    this.services.push(service);
    void this.storage.putService(service);
    this.servicesChanged();
    return { serviceId: service.id };
  }

  removeService({ serviceId }: { serviceId: string }): void {
    this.services = this.services.filter((s) => s.id !== serviceId);
    // An app added again under the same name gets the same id: it starts with no requests of its own.
    this.requestCounts.delete(serviceId);
    void this.storage.deleteService(serviceId);
    this.servicesChanged();
  }

  setServiceShared({ serviceId, peerPubKeyZ32, shared }: { serviceId: string; peerPubKeyZ32: string; shared: boolean }): void {
    const service = this.services.find((s) => s.id === serviceId);
    if (!service) return;
    // Counted stopped or running: one turned on again later would push another off the contact's list.
    if (shared && !service.sharedWith?.includes(peerPubKeyZ32)
      && this.services.filter((s) => s.sharedWith?.includes(peerPubKeyZ32)).length >= MAX_SHARED_APPS) throw engineError("serviceShareFull", { max: MAX_SHARED_APPS });
    const granted = new Set(service.sharedWith ?? []);
    if (shared) granted.add(peerPubKeyZ32); else granted.delete(peerPubKeyZ32);
    if (granted.size === (service.sharedWith?.length ?? 0) && [...granted].every(k => service.sharedWith?.includes(k))) return;
    service.sharedWith = [...granted];
    void this.storage.putService(service);
    this.servicesChanged();
  }

  /**
   * A deleted chat's contact loses the services shared with it, unless another chat with the same key is left. Kept,
   * the grant had no chat to be turned off from, and the same invite joined again (the same key) was served again.
   */
  private unshareServicesOf(peerPubKeyZ32: string): void {
    if (!peerPubKeyZ32 || [...this.links.values()].some(({ stored }) => !stored.group && stored.peerPubKeyZ32 === peerPubKeyZ32)) return;
    const granted = this.services.filter((s) => s.sharedWith?.includes(peerPubKeyZ32));
    for (const service of granted) {
      service.sharedWith = service.sharedWith!.filter((k) => k !== peerPubKeyZ32);
      void this.storage.putService(service);
    }
    if (granted.length) this.servicesChanged();
  }

  /**
   * At start, the same rule for contacts whose chats are already gone: a chat deleted on a release that kept its
   * contact's grants left that key shared for good, with no chat to turn it off from. Before any link runs, so no
   * session or answer has it yet.
   */
  private unshareServicesOfGone(links: StoredLink[]): void {
    const contacts = new Set(links.filter((l) => !l.group && l.peerPubKeyZ32).map((l) => l.peerPubKeyZ32));
    for (const service of this.services) {
      const kept = service.sharedWith?.filter((k) => contacts.has(k));
      if (!kept || kept.length === service.sharedWith!.length) continue;
      service.sharedWith = kept;
      void this.storage.putService(service);
    }
  }

  setServiceEnabled({ serviceId, enabled }: { serviceId: string; enabled: boolean }): void {
    const service = this.services.find((s) => s.id === serviceId);
    if (!service || service.enabled === enabled) return;
    service.enabled = enabled;
    void this.storage.putService(service);
    this.servicesChanged();
  }

  // -- settings ------------------------------------------------------------

  /** The name contacts are told: none while this profile does not share it. */
  private get sharedNick(): string | undefined { return this.settings.shareProfile === false ? undefined : this.settings.nick || undefined; }
  private get sharedAvatar(): string | undefined { return this.settings.shareProfile === false ? undefined : this.settings.avatar || undefined; }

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
    for (const server of settings.iceServers ?? []) { const problem = iceServerProblem(server); if (problem) throw new Error(problem); }
    // "Hide my IP from contacts" needs the TURN server every connection to a contact then goes through: it is not
    // turned on without one, and the one it has is not taken away while it is on.
    if (settings.relayOnly !== undefined && typeof settings.relayOnly !== "boolean") throw new Error("relayOnly is on or off");
    const relayOnlyBefore = this.settings.relayOnly === true;
    if ((settings.relayOnly ?? relayOnlyBefore) && relayOnlyProblem(settings.iceServers ?? this.settings.iceServers)) {
      throw new Error(settings.relayOnly ? "Add a TURN server first" : "Hide my IP from contacts needs a TURN server. Turn it off first");
    }
    if (settings.avatar !== undefined && settings.avatar !== "" && typeof sanitizeAvatar(settings.avatar) !== "string") throw new Error("Use a small JPEG picture");
    if (settings.relays && (this.relays || this.transport.configure) && !settings.relays.some((relay) => normalizeRelayUrl(relay))) throw new Error("Enter at least one relay address (https://…)");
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
      const problem = settings.pushRelay && pushRelayProblem(settings.pushRelay);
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
    if (irohRelaysChanged && !this.options.irohRelays?.length) void this.rehomeIroh();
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
      this.sayStatus();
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
      if (settings.publicProfiles === false) { await this.publicProfiles.clear(); this.publicActivity.clear(); }
    }
    // Contacts connected now are told at once, the others on their next session.
    if (settings.avatar !== undefined || settings.shareProfile !== undefined) {
      for (const live of this.links.values()) if (!this.quietEdge(live.stored)) live.link?.setAvatar(this.sharedAvatar);
    }
    if (settings.nick !== undefined || settings.shareProfile !== undefined) {
      // GhostLink tells a paired peer directly; a legacy one still reads the record.
      for (const live of this.links.values()) if (!this.quietEdge(live.stored)) live.link?.setNick(this.sharedNick);
      // A chat that is not live learns the name from the capability record.
      this.capsChanged();
    }
    if (settings.hyperdhtRelay !== undefined) {
      // The default is kept as no setting at all, so a later default reaches whoever never chose.
      if (settings.hyperdhtRelay === DEFAULT_HYPERDHT_RELAY) delete this.settings.hyperdhtRelay;
      await this.storage.putSettings(this.settings);
      if (this.hyperdhtRelay !== relayBefore && this.networkOn) await this.relayChanged();
    }
    if (settings.pushRelay !== undefined) {
      if (!this.settings.pushRelay) delete this.settings.pushRelay;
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
      this.resumeLine?.clear();
      await Promise.allSettled(
        [...this.links.values()].map(async (live) => {
          live.carried?.stop();
          await live.link?.stop(true); await live.caps?.stop(); live.caps = undefined;
          live.link = null;
          live.status = "offline";
          live.dataLink = "idle";
        }),
      );
      await this.stopDeviceSet();
    } else if (!wasOnline && this.networkOn && await this.turnBeforeOnline()) {
      await this.startLinks([...this.links.keys()]);
      this.hold.start();
      this.startGroupEntries();
      this.prepareSpare(STARTUP_QUIET_MS);
      this.announceOnline();
      void this.did.publishNow().catch(() => {});
      this.identities.networkBack();
      // As at a start online: the links to the other devices, on the good read just made.
      if (!this.options.singleDevice && knownDeviceGate()?.state === "active") void this.startDeviceSet({ justRead: true }).catch(() => {});
    } else if (wasOnline && this.networkOn && relayOnlyChanged) await this.restartLinksForRelayOnly();
    // Off: what contacts held and was left waiting on their storage is picked up now.
    if (relayOnlyChanged && this.settings.relayOnly !== true) this.hold.wake();
    if (wasOnline && !this.networkOn) this.stopGroupEntries();
    if (wasOnline && !this.networkOn) await this.hold.stop();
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

  /** The floor of the group send counters (WISP 06 § Raised counters): 0 until a copy from older state raised it. */
  private counterFloor = 0;
  /** Groups whose admin work is off on this device since a forced takeover or a restore. */
  private groupAdminOff = new Set<string>();
  private readonly saved = new SavedMessages(() => this.metaChanged());
  /** The chat list's search over the chats' histories (`chatsFound`), delegating to `StoragePort.searchMessages`. */
  private readonly chatSearch: ChatTextSearch;

  /**
   * Raises the counters a copy from older state must raise, once (`devices/raise.ts`): the raise a forced takeover wrote
   * into the device record with `active`, or the one a restore wrote into the profile's settings. Then reads the floor
   * and the groups whose admin work is off. A profile that never took over or was restored raises nothing.
   */
  private async raiseCounters(): Promise<void> {
    let fromRecord: PendingRaise | null = null;
    if (!this.options.singleDevice && typeof indexedDB !== "undefined") {
      const record = await readDeviceRecord(databaseName()).catch(() => null);
      if (record?.raise && isPendingRaise(record.raise)) fromRecord = record.raise;
    }
    const settings = await store(STORES.settings, "readonly");
    const [pendingRow, raiseRow, offRow] = await Promise.all([PENDING_RAISE_KEY, COUNTER_RAISE_KEY, GROUP_ADMIN_OFF_KEY].map((key) => wrap(settings.get(key))));
    const pending = fromRecord ?? (isPendingRaise(pendingRow) ? pendingRow : null);
    let floor = isCounterRaise(raiseRow) ? raiseRow.floor : 0;
    let off = isGroupAdminOff(offRow) ? offRow.groups : [];
    if (pending) {
      const result = await applyCounterRaise(await openDb(), pending);
      console.info(`[devices] counters raised after a ${pending.why}: floor ${result.floor}, ${result.links} chats, ${result.parked} payments parked`);
      floor = result.floor;
      const after = await wrap((await store(STORES.settings, "readonly")).get(GROUP_ADMIN_OFF_KEY));
      off = isGroupAdminOff(after) ? after.groups : off;
      // Raised: the record's note goes. A crash before this write finds the raise done (its id is stored) and only clears it.
      if (fromRecord) await amendDevice(databaseName(), { raise: undefined });
    }
    this.counterFloor = floor;
    this.groupAdminOff = new Set(off);
  }

  /**
   * "Manage groups from this device" (WISP 06 § Forced takeover): turns admin work on again in one group after a forced
   * takeover or a restore, or off. The person accepts, by turning it on, that a change the device it replaced made to
   * the group after this copy's state is not here.
   */
  async setGroupManage({ groupId, on }: { groupId: string; on: boolean }): Promise<void> {
    if (typeof groupId !== "string" || !groupId) throw new Error("Name the group");
    const next = new Set(this.groupAdminOff);
    if (on) next.delete(groupId); else next.add(groupId);
    await committed((await store(STORES.settings, "readwrite")).put({ at: Date.now(), groups: [...next].sort() }, GROUP_ADMIN_OFF_KEY));
    this.groupAdminOff = next;
    this.groupChanged(groupId);
  }

  /** The password proof's verifier, copied beside the device state, where a standby checks a forced takeover with it. */
  private async syncDeviceVerifier(): Promise<void> {
    if (this.options.singleDevice) return;
    const record = await readDeviceRecord(databaseName()).catch(() => null);
    if (!record || record.state !== "active") return;
    // The record holds what the settings hold, and nothing once they hold none: a verifier left here would go on
    // checking a password the person changed. Settings that cannot be read change nothing (the caller drops the error).
    const verifier = await this.handoffVerifier();
    if (verifier ? JSON.stringify(verifier) !== JSON.stringify(record.verifier) : record.verifier) await amendDevice(databaseName(), { verifier: verifier ?? undefined });
  }

  /**
   * Copies the network settings into the device record (WISP 06, `devices/network.ts`), where device-link-only mode
   * reads them. Nothing for a profile with no device set, or a CLI profile. Called on every change of one, and by
   * whatever makes or joins a device set.
   */
  async syncDeviceNetwork(): Promise<void> {
    if (this.options.singleDevice) return;
    await saveDeviceNetwork(databaseName(), this.settings);
  }

  // -- one profile on several devices: adding a device (WISP 06 § Adding a device) -----------------------------------

  /** The enrollment in progress on this device, either side: one at a time. */
  private enrollment: EnrollInviter | EnrollJoiner | null = null;
  /** The device links of the active device of a device set (WISP 06 § Terms). None for a `single` profile. */
  private deviceLinks: DeviceLinks | null = null;
  /** This device's signing key in the profile's device set (base64url); null for a `single` profile. */
  private ownDeviceKey: string | null = null;
  /** Another device took the turn while this engine ran: it stops, and tells the pages nothing more. */
  private gatedOut = false;

  /** The turn record's sources: the transport as given (the limited-mode guard does not apply to the turn's own path). */
  private turnNetwork(): TurnNetwork {
    const transport: PkarrTransport = this.options.transport ?? this.relays!;
    if (!transport.turnRead || !transport.turnPut) throw new Error("This app cannot read which device is active");
    return { turnRead: transport.turnRead.bind(transport), turnPut: transport.turnPut.bind(transport), ...(transport.turnWarm ? { turnWarm: transport.turnWarm.bind(transport) } : {}) };
  }

  /**
   * The WebRTC configuration of a connection to a contact (a chat's data link, a group's edge): the profile's ICE
   * servers, and only its TURN server while "Hide my IP from contacts" is on. The ICE servers a browser refuses are
   * left out, as they always were.
   */
  private contactRtcConfig(): RTCConfiguration {
    return contactRtcConfig({ iceServers: this.settings.iceServers.filter((server) => !iceServerProblem(server)), relayOnly: this.settings.relayOnly });
  }

  /** WebRTC with the person's ICE servers, where this engine has WebRTC. */
  private devicePeerConnection(): (() => RTCPeerConnection) | undefined {
    if (typeof RTCPeerConnection === "undefined") return undefined;
    return () => new RTCPeerConnection({ iceServers: [...(RTC_CONFIG.iceServers ?? []), ...this.settings.iceServers.filter((server) => !iceServerProblem(server))] });
  }

  /** The one-time session of an enrollment, over the transports a chat uses. */
  private enrollLink(): OpenEnrollChannel {
    return ghostLinkEnrollChannel({ transport: this.transport, createPeerConnection: this.devicePeerConnection(), nativeTransports: this.deviceNativeFactories, pollIntervals: this.pollIntervals });
  }

  /** What an enrollment may not start without: a profile on several devices, an engine that may use the network. */
  private enrollAllowed(): void {
    if (this.options.singleDevice) throw new Error("enroll-single: A profile of the command line is on one device only");
    if (this.limitedMode) throw new Error(LIMITED_MODE_ERROR);
    if (!this.networkOn) throw new Error("enroll-offline: You are offline");
    // One change of the set at a time, as `setMoveAllowed` keeps it the other way.
    if (this.settingMove) throw new Error("enroll-busy: The device set is already changing. Try again after it.");
    const handoff = this.handoffGiver?.view();
    if (handoff && handoff.step !== "failed") throw new Error("enroll-busy: The profile is moving. Try again after it.");
  }

  /**
   * The active device's links to the other devices, and its stored turn record put again (WISP 06 § Publishing and
   * reading: "The active device puts its stored bytes at start"). This is also what completes an enrollment that a
   * crash stopped after the record with the new device was stored and before it was put. `justRead`: it starts on a good
   * turn read made a moment before (the read at start, or limited mode's), which counts while it is fresh. `added`: the
   * signing key of a device an enrollment just added, whose link awaits it (`DeviceLinks.expectDevice`).
   */
  private async startDeviceSet({ justRead = false, added }: { justRead?: boolean; added?: string } = {}): Promise<void> {
    // An enrollment that finished with the network off (past its point of no return): the links wait for it to come back.
    if (this.shuttingDown || !this.networkOn) return;
    // This device's signing key, as its record names it: whose the profile's push subscription is (WISP 06 § Push and the phone).
    const own = await readDeviceRecord(databaseName()).catch(() => null);
    this.ownDeviceKey = own?.ownSlot !== undefined ? own.deviceSet[own.ownSlot]?.key ?? null : null;
    if (!this.deviceLinks) {
      this.deviceLinks = new DeviceLinks({
        profile: databaseName(), transport: this.transport, turn: this.turnNetwork(), pollIntervals: this.pollIntervals,
        // Asked each time a link starts its endpoints: a HyperDHT relay set later is used (enrollment gets it fresh too).
        createPeerConnection: this.devicePeerConnection(), nativeTransports: () => this.deviceNativeFactories, offline: !this.networkOn,
        onChange: () => { this.metaChanged(); this.askDeviceRenewals(); this.syncDeviceTokens(); },
        onDeviceWake: (from, target) => this.deviceWakeReceived(from, target),
        pushSend: (request) => this.postPush(request),
        onActiveHint: () => void this.readActiveTurn().catch(() => {}),
      });
      if (added) this.deviceLinks.expectDevice(added);
      await this.deviceLinks.start();
      await this.startHandoff().catch(() => {});
    } else {
      if (added) this.deviceLinks.expectDevice(added);
      await this.deviceLinks.refresh();
    }
    // The profile's subscription is this device's own: the record holds it too, so a standby here can still share it.
    if (this.settings.wake?.device && this.settings.wake.device === this.ownDeviceKey) await this.deviceLinks.setOwnPush(this.settings.wake).catch(() => {});
    // This device has a subscription of its own and the profile gives contacts another device's (it came back active
    // after that device held the profile): its own wins, every chat's token kept (WISP 06 § Push and the phone).
    else await this.ownWakeWins().catch(() => {});
    this.metaChanged();
    // An enrollment whose own record was put and whose write of it was lost takes that record back first: the read
    // below would take it for a clone of this device and stop it.
    await recoverEnrollment(databaseName(), this.turnNetwork()).catch(() => false);
    await this.syncDeviceVerifier().catch(() => {});
    const keeper = await this.deviceLinks.turnKeeper();
    // The start's read wrote, put and read back this device's record a moment ago: it is not read again (WISP 06 § When
    // a device checks: one read at start; each one is a DHT look-up, and a `NetworkOnly` request per relay).
    if (justRead && this.turnFresh()) await keeper?.stateVerifier().catch(() => null);
    else {
      const outcome = await keeper?.check(false);
      if (outcome?.kind === "go-on" && !outcome.restricted) { this.noteGoodTurn(); await keeper?.stateVerifier().catch(() => null); }
      // Another device took the turn: the keeper wrote this device's new state. The pages start again into the gate.
      if (outcome?.kind === "gated" && !this.shuttingDown) {
        const record = await readDeviceRecord(databaseName());
        if (record) await this.stopReplaced(viewOf(record));
        return;
      }
    }
    // From now on the turn is read every 10 minutes while this device runs, and at once on another device's hint.
    this.watchActiveTurn();
    // Earlier device sets (a removal, a new secret): their tombstones put again now and every hour, and their frames
    // delivered over the old links, as a removal that a crash cut short resumes from the record alone.
    this.watchTombstones();
    // A removal cut short after its write: the removed device's wake subscription and wallet marks are cleared now.
    await this.finishRemovals().catch(() => {});
    // A device was given the secret and never finished its enrollment: the set moves to a new one by itself.
    await this.rotateIfDue().catch(() => {});
  }

  /**
   * The network turned off: the links to the other devices stop as every other link does, and ask nothing more of a
   * relay or the DHT. `startDeviceSet` makes them again when it comes back, with the handoff (which resumes a stopped move).
   */
  private async stopDeviceSet(): Promise<void> {
    const links = this.deviceLinks;
    if (!links) return;
    this.deviceLinks = null;
    this.handoffGiver = null;
    if (this.activeTurnTimer) clearTimeout(this.activeTurnTimer);
    this.activeTurnTimer = null;
    // Said again on each new session, as after a start.
    this.sentTokens.clear(); this.renewAsked.clear();
    await links.stop().catch(() => {});
  }

  /** How often a running active device reads the turn (WISP 06 § When a device checks: every 10 minutes, with jitter). */
  static readonly ACTIVE_TURN_EVERY_MS = 10 * 60_000;
  private static readonly ACTIVE_TURN_JITTER_MS = 60_000;
  private activeTurnTimer: ReturnType<typeof setTimeout> | null = null;

  private watchActiveTurn(): void {
    if (this.activeTurnTimer) clearTimeout(this.activeTurnTimer);
    this.activeTurnTimer = null;
    if (this.shuttingDown || this.gatedOut || this.options.singleDevice) return;
    this.activeTurnTimer = setTimeout(() => {
      this.activeTurnTimer = null;
      void this.readActiveTurn().catch(() => {}).finally(() => { if (!this.shuttingDown && !this.gatedOut && this.deviceLinks) this.watchActiveTurn(); });
    }, GhostlyNode.ACTIVE_TURN_EVERY_MS + Math.floor(Math.random() * GhostlyNode.ACTIVE_TURN_JITTER_MS));
  }

  /**
   * The running active device reads the turn (its timer, or another device's hint): a read that says another device
   * took over stops this one, as at start; a good one is noted. Nothing while it is limited (its own 30-second read runs
   * then), offline, or not the active device.
   */
  private async readActiveTurn(): Promise<void> {
    const links = this.deviceLinks;
    if (!links || this.shuttingDown || this.gatedOut || this.limitedMode || !this.networkOn || this.options.singleDevice) return;
    if (knownDeviceGate()?.state !== "active") return;
    const outcome = await links.checkTurn(false).catch(() => null);
    if (this.shuttingDown || this.gatedOut) return;
    if (outcome?.kind === "go-on" && !outcome.restricted) { this.noteGoodTurn(); await this.stateDeviceVerifier(); }
    if (outcome?.kind === "gated") {
      const record = await readDeviceRecord(databaseName()).catch(() => null);
      if (record) await this.stopReplaced(viewOf(record));
    }
  }

  // -- one profile on several devices: removing a device, a new device secret (WISP 06 § Removing a device) ---------

  /** The hourly put of the earlier sets' tombstones. */
  private tombstoneTimer: ReturnType<typeof setInterval> | null = null;
  /** A move of the device set in progress: one at a time. */
  private settingMove: Promise<unknown> | null = null;
  /** How often the tombstones are put again (WISP 06: every hour while the profile exists). */
  static TOMBSTONE_EVERY_MS = 60 * 60_000;

  /** What a move of the device set needs of this engine. Null when this device cannot sign for its set. */
  private async setMovePorts(): Promise<SetMovePorts | null> {
    const profile = databaseName();
    const identity = await deviceIdentity(profile).catch(() => null);
    if (!identity) return null;
    return {
      read: () => readDeviceRecord(profile),
      amend: (patch) => amendDevice(profile, patch),
      signer: identity.key,
      network: this.networkOn ? this.turnNetwork() : null,
      refresh: async () => { await this.deviceLinks?.refresh(); await this.deviceLinks?.deliverPending(); this.metaChanged(); },
    };
  }

  /** Puts the earlier sets' tombstones now and every hour (and the current record, and the frames), while this device is active. */
  private watchTombstones(): void {
    const run = async () => {
      if (this.shuttingDown || this.limitedMode || !this.networkOn || this.settingMove) return;
      const record = await readDeviceRecord(databaseName()).catch(() => null);
      if (record?.state !== "active" || !record.earlierSets.length) return;
      const ports = await this.setMovePorts();
      if (ports) await resumeSetMove(ports, record).catch(() => {});
    };
    void run();
    this.tombstoneTimer ??= setInterval(() => void run(), GhostlyNode.TOMBSTONE_EVERY_MS);
  }

  /**
   * Whether a move of the set (or a rename, `prefix` "rename") may begin now: this device is active, online, and nothing
   * else changes the set.
   */
  private setMoveAllowed(prefix: "remove" | "rename" = "remove"): void {
    if (this.options.singleDevice) throw new Error(`${prefix}-state: A profile of the command line is on one device only`);
    if (this.limitedMode) throw new Error(LIMITED_MODE_ERROR);
    if (!this.networkOn) throw new Error(`${prefix}-offline: You are offline`);
    const view = this.enrollment?.current();
    if (view && view.step !== "done" && view.step !== "failed") throw new Error(`${prefix}-busy: A device is being added. Try again after it.`);
    const handoff = this.handoffGiver?.view();
    if (handoff && handoff.step !== "failed") throw new Error(`${prefix}-busy: The profile is moving. Try again after it.`);
  }

  /**
   * A device being added or a move of the set in progress: the handoff waits for it (`GiverPorts.setChanging`). A move
   * that cancelled an Add after its grant went out would leave the note of that grant on a device no longer active.
   */
  private deviceSetChanging(): boolean {
    const view = this.enrollment?.current();
    return this.settingMove !== null || (!!view && view.step !== "done" && view.step !== "failed");
  }

  private async moveDeviceSet(remove?: string): Promise<DeviceSetView> {
    this.setMoveAllowed();
    if (this.settingMove) throw new Error("remove-busy: The device set is already changing.");
    // Taken before the first await: a second move that came during the record's read would plan from the same record.
    const work = (async () => {
      // Removed already, by a move cut short after its write (Remove pressed again): that removal is finished, not refused.
      const record = remove === undefined ? null : await readDeviceRecord(databaseName()).catch(() => null);
      if (record?.state === "active" && record.earlierSets.some((set) => set.removed === remove) && !record.deviceSet.some((slot) => slot?.key === remove)) return false;
      const ports = await this.setMovePorts();
      if (!ports) throw new Error("remove-state: This device cannot sign for its device set.");
      await moveSet(ports, remove === undefined ? {} : { remove });
      return true;
    })();
    this.settingMove = work;
    let moved: boolean;
    try { moved = await work; } finally { this.settingMove = null; }
    if (!moved) {
      await this.finishRemovals().catch(() => {});
      this.watchTombstones();
      return this.deviceSet();
    }
    if (remove !== undefined) await this.finishRemovals().catch(() => {});
    // The giver signs releases over the turn address, which moved with the secret: it is made again for the new one.
    if (this.handoffGiver) { this.deviceLinks?.setHandoff(null); this.handoffGiver = null; await this.startHandoff().catch(() => {}); }
    this.watchTombstones();
    return this.deviceSet();
  }

  /**
   * What a removed device leaves behind in the profile: its push subscription, which contacts would go on waking (they
   * are told to forget it), and the home marks of wallets that stayed on it (WISP 06 § Wallets that stay home). The
   * marks go: that device can no longer take the profile back, and a wallet marked as at home there could never be
   * opened anywhere again. Unmarked, it opens here, from what this copy holds (its phrase, its backup), as the away
   * panel promised.
   */
  private async afterDeviceRemoved(key: string): Promise<void> {
    const { next, changed } = profileWakeOnRemoval(this.settings.wake, key);
    if (changed) await this.replaceProfileWake(next, { rotated: true });
    // The removed device knew the subscription the profile hands out, and its key pair: a new one is made (its owner
    // asked over the link when that is not this device). The devices that stay renew their own (`pushForSet`).
    else await this.rotateWake();
    if (this.settings.wakeRenew?.[key] !== undefined) {
      const { [key]: _gone, ...rest } = this.settings.wakeRenew;
      this.settings = { ...this.settings, wakeRenew: Object.keys(rest).length ? rest : undefined };
      if (!this.settings.wakeRenew) delete this.settings.wakeRenew;
      await this.storage.putSettings(this.settings);
    }
    if (await clearWalletHomes(key)) {
      await this.loadWalletHomes();
      await this.refreshWallet().catch(() => {});
    }
  }

  /**
   * What each removal left in the profile (`afterDeviceRemoved`), for every earlier set that still names the device it
   * removed: after the move, and at start for one a reload, a crash or a stop cut short after its write. The name is
   * dropped once its device's leftovers are cleared.
   */
  private async finishRemovals(): Promise<void> {
    const profile = databaseName();
    const record = await readDeviceRecord(profile);
    if (record?.state !== "active") return;
    const done = new Set<string>();
    for (const set of record.earlierSets) {
      if (set.removed === undefined || done.has(set.removed)) continue;
      // One that fails keeps its name: it is tried again at the next start.
      if (await this.afterDeviceRemoved(set.removed).then(() => true, () => false)) done.add(set.removed);
    }
    if (!done.size) return;
    const now = await readDeviceRecord(profile);
    if (now?.state !== "active") return;
    await amendDevice(profile, { earlierSets: now.earlierSets.map(({ removed, ...set }) => (removed === undefined || done.has(removed) ? set : { ...set, removed })) });
  }

  /**
   * Remove: the device with this signing key can no longer take the profile (WISP 06 § Removing a device). The set
   * moves to a new secret, which the other devices get over their old links; the removed one gets nothing, and reads
   * its removal from the tombstone. Only the active device removes.
   */
  async deviceRemove({ key }: { key: string }): Promise<DeviceSetView> {
    if (typeof key !== "string" || !key) throw new Error("remove-device: Name the device to remove.");
    return this.moveDeviceSet(key);
  }

  /**
   * Rename (WISP 06 § User experience, the row menu): the active device writes its next record with the new name in
   * that device's slot (`devices/rename.ts`), and tells the devices on a live link to read it now. Only the active
   * device renames, any device of the set, itself included. Errors start with `rename-<reason>:`.
   */
  async deviceRename({ key, name }: { key: string; name: string }): Promise<DeviceSetView> {
    if (typeof key !== "string" || !key) throw new Error("rename-device: Name the device to rename.");
    const clean = renamedDeviceName(name);
    this.setMoveAllowed("rename");
    if (this.settingMove) throw new Error("rename-busy: The device set is already changing.");
    const work = (async () => {
      const keeper = await this.deviceLinks?.turnKeeper();
      if (!keeper) throw new Error("rename-state: This device cannot sign for its device set.");
      return renameDevice({ profile: databaseName(), keeper, key, name: clean });
    })();
    this.settingMove = work;
    let renamed: boolean;
    try { renamed = await work; } finally { this.settingMove = null; }
    if (renamed) this.deviceLinks?.hintTurn();
    return this.deviceSet();
  }

  /** "New device secret": the set moves to a new secret with nobody removed. */
  async deviceNewSecret(): Promise<DeviceSetView> {
    return this.moveDeviceSet();
  }

  /** The offer of a new device secret after a takeover, answered without making one. */
  async deviceSecretOfferDismiss(): Promise<void> {
    const record = await readDeviceRecord(databaseName());
    if (record?.state === "active" && record.secretOffer) await amendDevice(databaseName(), { secretOffer: undefined });
  }

  /** The device list after an accepted `set-update` is a standby's (`DeviceLinks`): the active device has none to show. */
  async deviceSetNoticeSeen(): Promise<void> {}

  /** A standby's screen asks for a turn read when it comes back (`DeviceLinks`); the active device reads on its own schedule. */
  async deviceTurnCheck(): Promise<null> { return null; }

  /** A standby keeps its subscription in its device record (`DeviceLinks`); the active device's is the profile's (`setWakeSubscription`). */
  async devicePushState(): Promise<null> { return null; }
  async devicePushSet(): Promise<void> {}

  /**
   * A grant that never finished leaves a device that may hold the secret (`rotate.ts`): the set moves to a new one by
   * itself, once no enrollment or handoff runs. Quiet when it cannot run now: it is tried again at the next start.
   */
  private async rotateIfDue(): Promise<void> {
    if (this.shuttingDown || this.options.singleDevice) return;
    if (newDeviceSecretDue(await readDeviceRecord(databaseName()))?.why !== "unfinished-grant") return;
    try { this.setMoveAllowed(); } catch { return; }
    await this.moveDeviceSet();
  }

  /**
   * Another device took the turn while this engine ran: it stops without a word to any contact and publishes nothing
   * more, and the pages show the standby screen.
   */
  private async stopReplaced(view: DeviceGateView): Promise<void> {
    this.gatedOut = true;
    // A state asked for before this (the turn read's own change) would reach the pages after the gate and take it away.
    if (this.stateTimer) { clearTimeout(this.stateTimer); this.stateTimer = null; }
    this.events.onDeviceGate?.(view);
    await this.shutdown({ quiet: true });
  }

  /**
   * Add a device: the code for the new device, good for ten minutes. The lock password was checked by the page (it is
   * a screen gate, which only the page knows). `name`: what this device is called in the set, when it gets its first one.
   */
  async deviceEnrollInvite({ name }: { name: string }): Promise<EnrollView> {
    this.enrollAllowed();
    // Not while the profile moves (this device may freeze between the grant and its done, and the note that would move
    // the set to a new secret stays here, on a standby) or while the set moves (the code would carry the old secret).
    const handoff = this.handoffGiver?.view();
    if (handoff && handoff.step !== "failed") throw new Error("enroll-busy: The profile is moving. Try again after it.");
    if (this.settingMove) throw new Error("enroll-busy: The device set is already changing.");
    await this.enrollment?.cancel().catch(() => {});
    const inviter = new EnrollInviter({
      profile: databaseName(), network: this.turnNetwork(), open: this.enrollLink(), name,
      didSeed: () => this.did.deviceSetSeed(),
      // The new standby reaches the other devices through the person's relays and servers (`devices/network.ts`).
      networkSettings: () => deviceNetworkOf(this.settings),
      // The record now lists the new device: the network settings go into it, and the links start.
      afterWrite: async (added) => { await this.syncDeviceNetwork(); await this.startDeviceSet({ added }); },
      // An enrollment that ended after its grant went out and before the new device said it stored it: that device
      // may hold the secret, so the set moves to a new one (once this enrollment is over). Any end tries it: one that
      // a second Add cancelled was refused while that one ran, and is due once it is over, done included.
      onChange: (view) => { if (view.step === "failed" || view.step === "done") setTimeout(() => void this.rotateIfDue().catch(() => {}), 0); },
    });
    this.enrollment = inviter;
    try { return await inviter.start(); } catch (error) {
      if (this.enrollment === inviter) this.enrollment = null;
      if (error instanceof EnrollRefusal) throw Object.assign(new Error(`enroll-${error.reason}: ${error.message}`), { cause: error });
      throw error;
    }
  }

  /** The person compared the digits on this device (the active one). */
  async deviceEnrollConfirm({ match }: { match: boolean }): Promise<EnrollView> {
    if (!(this.enrollment instanceof EnrollInviter)) throw new Error("There are no digits to confirm");
    return this.enrollment.confirm(match);
  }

  /** Stops the enrollment in progress, either side. Nothing it did not finish stays. */
  async deviceEnrollCancel(): Promise<void> {
    await this.enrollment?.cancel();
  }

  /** The enrollment in progress, or the last one, as the page shows it. */
  deviceEnrollView(): EnrollView | null {
    return this.enrollment?.current() ?? null;
  }

  /**
   * This device joins the profile of the code (the new device's side). It becomes a standby of that profile here, in
   * place of the profile it runs now, which must be new: nothing in it is lost (no chat, no group, no money).
   */
  async deviceEnrollJoin({ code, name, kind, app }: { code: string; name: string; kind?: DeviceKind; app?: string }): Promise<EnrollView> {
    this.enrollAllowed();
    // What the profile holds is known once it started: its chats and wallets are read by then.
    if (this.starting) await this.starting;
    const held = this.inUse();
    if (held === "loading") throw new Error("enroll-loading: The wallets of this profile have not loaded yet. Check your connection and try again.");
    if (held) throw new Error("enroll-in-use: This profile is in use here. Add a new profile first, and add the device from there.");
    await this.enrollment?.cancel().catch(() => {});
    const joiner = new EnrollJoiner({
      profile: databaseName(), network: this.turnNetwork(), open: this.enrollLink(),
      about: { name, kind: kind ?? (this.options.platform === "desktop" ? "desktop" : this.options.platform === "extension" ? "extension" : "web"), app: app ?? "" },
      // A standby keeps the network settings beside its state: its links go through them (`devices/network.ts`).
      afterWrite: () => this.syncDeviceNetwork(),
    });
    this.enrollment = joiner;
    try { return await joiner.start(code); } catch (error) {
      if (this.enrollment === joiner) this.enrollment = null;
      if (error instanceof EnrollCodeError) throw Object.assign(new Error(`enroll-${error.reason}: ${error.message}`), { cause: error });
      throw error;
    }
  }

  /**
   * Whether a device code may be used in this profile now, asked before the person presses Add (WISP 06 § User
   * experience): `ready`, or why not: `set` (this profile is already on several devices), `in-use` (it holds something,
   * `inUse`), `loading` (what it holds is not known yet). The page says up front that a new profile is made for the
   * code; `deviceEnrollJoin` still decides, and refuses as before.
   */
  async deviceEnrollReady(): Promise<"ready" | "set" | "in-use" | "loading"> {
    if (this.starting) await this.starting;
    if (await readDeviceRecord(databaseName()).catch(() => null)) return "set";
    return this.inUse() ?? "ready";
  }

  /**
   * Whether this profile holds anything a person would lose if it became a standby here: a chat, a group, an identity,
   * money or a payment, or a wallet with keys of its own. The wallets a new profile gets by itself (Mainnet Cashu, with
   * the Cashu mints' Lightning card, and USDT, `walletSetup.ts`) count only once they hold, wait for or have moved
   * money: otherwise no new install could join. `loading`: what they hold is not known yet (the engine is starting, or the USDT balance was not read).
   */
  private inUse(): "in-use" | "loading" | null {
    if (this.links.size > 0 || this.groups.views().length > 0 || this.identities.views().length > 0) return "in-use";
    // Before the wallets were read the view says nothing about them.
    if (!this.walletsStarted) return "loading";
    if ((this.walletView.intents ?? []).length > 0) return "in-use";
    const networks = [this.walletView, ...Object.values(this.walletView.networks ?? {})];
    // Any money a network's wallets hold or wait for: ecash, sats a payment or a swap set aside, a paid quote not
    // claimed yet, and the first-run USDT wallet's tokens and gas.
    const holds = (network: NetworkWalletsView | undefined) => !!network && (
      money(network.balance) || (network.history?.length ?? 0) > 0 || (network.awaiting?.length ?? 0) > 0
      || money(network.setAside) || money(network.openSwaps) || money(network.swapsAmount) || money(network.unconfirmed)
      || (!!network.usdt?.configured && (money(network.usdt.balance) || money(network.usdt.gasBalance))));
    if (networks.some(holds)) return "in-use";
    // The Cashu wallet brings the Cashu mints' Lightning card with it: Lightning through those mints, no keys of its own.
    // Without it here every profile that ran its first-run setup counted as in use, and no new install could join.
    const firstRun = (wallet: { type: string; network: string; card?: string }) => wallet.network === "mainnet"
      && (wallet.type === "cashu" || wallet.type === "usdt" || (wallet.type === "lightning" && wallet.card === CASHU_CARD));
    if ((this.walletView.wallets ?? []).some((wallet) => !firstRun(wallet))) return "in-use";
    // A USDT balance not read yet says 0 for tokens it never read.
    return networks.some((network) => !!network?.usdt?.configured && (network.usdt.locked || !network.usdt.read)) ? "loading" : null;
  }

  /** The device set of this profile as the Devices section shows it; `single` with none. */
  async deviceSet(): Promise<DeviceSetView> {
    if (this.options.singleDevice) return { state: "single", devices: [] };
    return deviceSetView(await readDeviceRecord(databaseName()), this.deviceLinks?.views() ?? []);
  }

  // -- one profile on several devices: the handoff, the active device's side (WISP 06 § The handoff) ----------------

  /** The giver of this active device: answers a pull, makes a push, runs pass 1 while this engine goes on. */
  private handoffGiver: HandoffGiver | null = null;

  /** A call is on in one of the pages (`setCallOn`, told by the host for all of them): a handoff waits for it to end. */
  private callOn = false;

  setCallOn({ on }: { on: boolean }): void {
    this.callOn = on === true;
  }

  /**
   * Per chat, the contact's call offer nothing here answered yet. A page rings it only once it heard it (a page that is
   * opening, a ring not drawn yet), and tells `setCallOn` after that: a handoff in between moved the profile, and the
   * call was lost with no Missed call line.
   */
  private readonly offersWaiting = new Map<string, string>();

  private callSignalHeard(linkId: string, signal: string): void {
    if (parseCallSignal(signal)?.t === "o") this.offersWaiting.set(linkId, signal);
    else this.offersWaiting.delete(linkId);
  }

  /** A call on in a page, or a contact's offer still fresh enough to ring (one too old is forgotten). */
  private callHere(): boolean {
    if (this.callOn) return true;    for (const [linkId, signal] of this.offersWaiting) {
      if (parseCallSignal(signal)?.t === "o") return true;
      this.offersWaiting.delete(linkId);
    }
    return false;
  }

  private async startHandoff(): Promise<void> {
    const host = handoffProfileHost(), links = this.deviceLinks;
    if (!host || !links || this.handoffGiver || this.options.singleDevice) return;
    const profile = databaseName();
    const identity = await deviceIdentity(profile);
    if (!identity || this.shuttingDown) return;
    const giver = new HandoffGiver({
      ownKey: identity.key.publicKey, sign: async (bytes) => identity.key.sign(bytes), turnAddress: turnKeys(identity.d).address,
      links: handoffLinks(links), records: profileRecords(profile), self: () => handoffSelf(host),
      source: host.source(profile),
      verifier: () => this.handoffVerifier(),
      busy: (taker) => this.handoffBusy(taker),
      setChanging: () => this.deviceSetChanging(),
      staying: (taker) => this.handoffStaying(taker),
      quiesce: (patch, taker, cancel) => this.quiesceForHandoff(patch, taker, cancel),
    });
    this.handoffGiver = giver;
    // The files a move on mobile data left on the device it came from: fetched over its link once this device is off
    // mobile data, or at once when the person asks (Remove offers it).
    const fetcher = new LeftFilesFetcher({ links: handoffLinks(links), records: profileRecords(profile), store: this.leftFilesStore(), metered: meteredConnection });
    this.leftFiles = fetcher;
    const unwatch = onConnectionChange(() => void fetcher.kick());
    links.setHandoff({
      receive: (from, frame) => void (fetcher.takes(frame) ? fetcher.receive(from, frame) : giver.receive(from, frame)),
      linkChanged: (key, live) => { giver.linkChanged(key, live); fetcher.linkChanged(key, live); },
      stop: () => { giver.stop(); fetcher.stop(); unwatch(); },
    });
    // Back to active after a move whose copy stopped: the Devices section says so (WISP 06 § Handoff progress, Failures).
    await giver.resume().catch(() => {});
    void fetcher.kick();
  }

  /** Fetches the files left for later (`LeftFilesFetcher`). */
  private leftFiles: LeftFilesFetcher | null = null;

  /**
   * "Get them now" (Remove of a device that still holds files a move left for later): they come over its link while it
   * is on, on mobile data too. The set as it is now, with what is left to fetch.
   */
  async deviceFetchLeftFiles({ key }: { key: string }): Promise<DeviceSetView> {
    if (typeof key !== "string" || !key) throw new Error("handoff-refused: Name the device to fetch from.");
    await this.leftFiles?.fetchNow(key);
    return this.deviceSet();
  }

  /** Where a fetched file is written: this profile's file storage, its records pointed at it once its digest holds. */
  private leftFilesStore(): LeftFilesStore {
    return {
      size: async (id) => (await fileBytes()).size(id),
      append: async (id, offset, bytes) => (await fileBytes()).append(id, offset, bytes),
      discard: async (id) => (await fileBytes()).remove(id),
      finish: async (file) => {
        const storage = await fileBytes();
        const [first, ...others] = file.ids;
        await storage.close(first!);
        if ((await storage.size(first!)) !== file.size || (await storage.digest(first!)) !== file.sha256) return false;
        // A record of the file the person deleted meanwhile gets no copy.
        const kept = (await Promise.all(file.ids.map(async (id) => ((await fileStore.get(id)) ? id : null)))).filter((id): id is string => !!id);
        for (const id of others.filter((other) => kept.includes(other))) {
          await storage.remove(id).catch(() => {});
          for (let done = 0; done < file.size;) {
            const part = await storage.read(first!, done, Math.min(FILE_BYTES_STEP, file.size - done));
            if (!part.length) throw new Error("The file is shorter than it says");
            await storage.append(id, done, part);
            done += part.length;
          }
          await storage.close(id);
        }
        for (const id of kept) await fileStore.patch(id, { bytes: storage.kind, digest: file.sha256 });
        if (!kept.includes(first!)) await storage.remove(first!).catch(() => {});
        return true;
      },
    };
  }

  private static readonly HANDOFF_VERIFIER = "handoffVerifier";

  /** The profile's password proof verifier (WISP 06 § Authorizing a handoff): in its settings, so it moves with it. */
  private async handoffVerifier(): Promise<HandoffVerifier | null> {
    const value = await wrap((await store(STORES.settings, "readonly")).get(GhostlyNode.HANDOFF_VERIFIER));
    return isHandoffVerifier(value) ? value : null;
  }

  /**
   * Makes the verifier from the lock password, which the page has in hand only when the person types it (Add a device,
   * a password set or changed). The password itself is not kept.
   */
  async deviceHandoffVerifier({ password, current }: { password: string; current?: string }): Promise<void> {
    if (this.options.singleDevice) return;
    if (typeof password !== "string" || !password) throw new Error("A password is needed");
    const stored = await this.handoffVerifier();
    const active = knownDeviceGate()?.state === "active";
    // Whether the proof can be made or checked at all now: when it cannot, "wrong password" and "could not check" must
    // not be taken for one another.
    const ready = await handoffPakeReady().then(() => true, () => false);
    if (stored && !ready) {
      // A password that changes while nothing can check or make its proof: the old verifier must not go on checking
      // the old one. The password typed again unchanged (Add a device): the verifier that checks it stays.
      if (password !== current) await this.dropHandoffVerifier();
      throw new Error("The password proof could not be loaded");
    }
    // A verifier is replaced only by someone who knows the password it checks: proven here, the same way a pull does.
    // Only a profile on several devices has pulls to protect; one on a single device (Add a device not done yet) may set it afresh.
    if (stored && active && !(await provesHandoffPassword(stored, typeof current === "string" ? current : ""))) throw new Error("handoff-password: The current password is wrong.");
    // The password the stored verifier already checks (Add a device asks for the lock password again): kept as it is.
    // A new one for the same password would be another verifier to every standby, which then could not check this
    // password for a forced takeover (WISP 06 § Forced takeover).
    if (stored && await provesHandoffPassword(stored, password)) {
      await this.syncDeviceVerifier().catch(() => {});
      await this.stateDeviceVerifier();
      return;
    }
    try {
      const verifier = await makeHandoffVerifier(password);
      await committed((await store(STORES.settings, "readwrite")).put(verifier, GhostlyNode.HANDOFF_VERIFIER));
      await this.syncDeviceVerifier().catch(() => {});
      await this.stateDeviceVerifier();
    } catch (error) {
      // The old verifier must not go on checking a password the person changed: none, until one is made (a pull is
      // refused meanwhile; a push still works).
      await this.dropHandoffVerifier();
      throw error;
    }
  }

  /** The profile has no verifier any more: its settings, the device state, and what the turn record states. */
  private async dropHandoffVerifier(): Promise<void> {
    await committed((await store(STORES.settings, "readwrite")).delete(GhostlyNode.HANDOFF_VERIFIER)).catch(() => {});
    await this.syncDeviceVerifier().catch(() => {});
    await this.stateDeviceVerifier();
  }

  /**
   * The turn record states which verifier the profile has now (WISP 06 § Record, the verifier mark), so a standby that
   * keeps an older one does not take over with the password it checks. Asked after the device state took the
   * verifier: at start, at each change, and after a good read of the turn (a change made offline is stated then).
   */
  private async stateDeviceVerifier(): Promise<void> {
    if (this.options.singleDevice || this.shuttingDown || this.gatedOut) return;
    try { await (await this.deviceLinks?.turnKeeper())?.stateVerifier(); } catch { /* stated at the next good read, or at the next start */ }
  }

  /**
   * The wallets in a handoff to `taker` (WISP 06 § Wallets, `planHandoffWallets`): what moves, what stays home, and
   * what keeps the profile here now. `view`: the wallets as they are now, read fresh by default.
   */
  private async handoffPlan(taker: HandoffTakerFacts | undefined, options: { view?: WalletView; final?: boolean; pinned?: string[] } = {}): Promise<HandoffWalletPlan> {
    const record = await readDeviceRecord(databaseName()).catch(() => null);
    const ownKey = record?.ownSlot !== undefined ? record.deviceSet[record.ownSlot]?.key : undefined;
    if (!ownKey) return { refusal: { why: "wallet", at: "this device holds no key of its set" }, wallets: [] };
    const pinned = options.pinned ?? (await this.cardFacts()).pinned;
    this.walletHomes = await readWalletHomes().catch(() => this.walletHomes);
    return planHandoffWallets({
      view: options.view ?? this.walletView, read: this.walletsStarted, ownKey, ownPins: { ...WALLET_SDK_PINS }, ...(taker ? { taker } : {}),
      homes: this.walletHomes, now: Date.now(), pinned: new Set(pinned), final: options.final === true,
      executing: this.paymentCoordinator.running > 0 || this.wallet.swapping || lightningPaying() > 0,
    });
  }

  /**
   * Why this device cannot hand over to `taker` now (WISP 06 § Wallets): Mainnet money in a wallet that does not move
   * on Mainnet yet, coins that expire soon away from their home, a wallet that cannot be read, a payment going through,
   * or anything this build cannot judge. Null: the wallets move or stay home by their plan.
   */
  private async handoffBusy(taker?: HandoffTakerFacts): Promise<BusyReport | null> {
    // A call is on here: moving the profile would cut it (WISP 06 § States and events, "A request while a call is on").
    if (this.callHere()) return { why: "call" };
    // Limited mode opened no wallet, and wallets not started yet say nothing: what they hold is not known.
    if (this.limitedMode || !this.walletsStarted) return { why: "loading" };
    // Read now, not the view of the last change: a wallet that changed since is counted as it is.
    await this.refreshWallet().catch(() => {});
    const { refusal } = await this.handoffPlan(taker);
    if (!refusal) return null;
    console.info(`[handoff] not now: ${refusal.why} (${refusal.at})`);
    return { why: refusal.why, ...(refusal.wallet ? { wallet: refusal.wallet } : {}), ...(refusal.expiresAt !== undefined ? { expiresAt: refusal.expiresAt } : {}) };
  }

  /** What a handoff reads of the Lightning cards' sealed settings, every network's (`LightningCards.handoffFacts`). */
  private async cardFacts(): Promise<{ pinned: string[]; breez: Map<string, string> }> {
    const pinned: string[] = [], breez = new Map<string, string>();
    for (const network of WALLET_NETWORKS) {
      const facts = await this.lightnings[network].handoffFacts().catch(() => null);
      pinned.push(...(facts?.pinned ?? []));
      for (const [id, name] of facts?.breez ?? []) breez.set(id, name);
    }
    return { pinned, breez };
  }

  /** The wallets that stay on this device in a handoff to `taker`, for this device's screen. */
  private async handoffStaying(taker: HandoffTakerFacts): Promise<HandoffStay[]> {
    const { wallets } = await this.handoffPlan(taker);
    return wallets.filter((w) => w.route === "home" && w.home?.key !== taker.key).map((w) => ({ type: w.type, network: w.network, ...(w.home?.expiresAt !== undefined ? { expiresAt: w.home.expiresAt } : {}) }));
  }
  /** Every wallet's stored state was loaded (`startWallets`): before that, a wallet view says nothing of what it holds. */
  private walletsStarted = false;

  /**
   * Quiesce (WISP 06 § Shape, step 4): this engine stops without a word to any contact (they see an app that went
   * away, and the new active device dials them as a restarted one does), `releasing` is written with the handoff's
   * note, and the pages start again into the gate, where pass 2 reads the frozen database.
   */
  private async quiesceForHandoff(patch: Parameters<typeof moveDevice>[2], taker?: HandoffTakerFacts, cancel?: QuiesceCancel): Promise<BusyReport | null> {
    const profile = databaseName();
    // Reviews not yet approved are cancelled, and what they reserved goes back (WISP 06 § Shape, step 4): nothing
    // `pending` moves, and an on-chain review, signed when it was made, never reaches a frozen copy.
    await this.cancelPendingReviews();
    // The wallets as they are just before the stop, and what is read of their sealed settings while they are open:
    // the Breez databases of the wallets that move, deleted here once the release is written.
    await this.refreshWallet().catch(() => {});
    const before = this.walletView;
    const { pinned, breez } = await this.cardFacts();
    for (const network of WALLET_NETWORKS) {
      const spark = await this.sparkWallets[network].breezDatabase().catch(() => undefined);
      if (spark) breez.set(`spark:${network}`, spark);
    }
    // The giver's last check was before the awaits above: a call that started ringing meanwhile keeps the profile here,
    // and nothing is stopped (WISP 06 § States and events).
    if (this.callHere()) return { why: "call" };
    // Cancel pressed on the giver's Ready step during the reads above: nothing stops, and the device goes on as it was.
    if (cancel?.asked()) return null;
    this.gatedOut = true;
    await this.shutdown({ quiet: true });
    // The plan once more, now that nothing can arrive any more: Mainnet ecash that landed between the last look and the
    // stop would otherwise move. A refusal releases nothing: this device writes nothing and starts again as active, and
    // the taker, told so when it asks, stops.
    const plan = await this.refreshWallet().then(() => this.handoffPlan(taker, { view: afterStop(before, this.walletView), final: true, pinned }), () => null);
    if (!plan || plan.refusal) {
      const why = plan?.refusal?.why ?? "loading";
      console.info(`[handoff] not released: ${why} (${plan?.refusal?.at ?? "the wallets could not be read"}) after the stop`);
      this.events.onDeviceGate?.({ state: "releasing", reload: true });
      throw new Error(`handoff-${why}: The wallets changed while the profile was moving.`);
    }
    // Each wallet's record says where it lives from here: a wallet that stays home is marked with this device (or the
    // home it already had), one that moves loses any mark. The marks move with the profile, in pass 2.
    await writeWalletHomes(plan.wallets);
    // This list replaces any earlier one: after the release, only what moves in this handoff is deleted.
    const breezDatabases = [...new Set(plan.wallets.flatMap((w) => (w.route === "moves" && w.breez && breez.has(w.id) ? [breez.get(w.id)!] : [])))];
    // The password proof's verifier goes beside the state: a standby checks a forced takeover's password with it,
    // without opening its frozen copy (WISP 06 § Forced takeover).
    // A profile with none leaves none: what the record held before is not the profile's any more.
    const verifier = await this.handoffVerifier().then((value) => ({ verifier: value ?? undefined }), () => ({}));
    await moveDevice(profile, "releasing", { ...patch, ...verifier, breezDatabases: breezDatabases.length ? breezDatabases : undefined });
    // A Cancel pressed while it stopped: the record is `active` again before the pages start again, so the reload starts
    // this device as the active one and no pass 2 follows.
    await cancel?.undo().catch(() => {});
    this.events.onDeviceGate?.({ state: "releasing", reload: true });
    return null;
  }

  /** Cancels every review not yet approved, as Cancel does (its reserved coins go back). */
  private async cancelPendingReviews(): Promise<void> {
    for (const { review } of await intentRepository.list().catch(() => [])) {
      if (review.state === "pending") await this.paymentCoordinator.cancel(review.id).catch(() => {});
    }
  }

  /** "Move to <device>" (a push). */
  async deviceHandoffPush({ key }: { key: string }): Promise<HandoffView | null> {
    if (this.limitedMode) throw new Error(LIMITED_MODE_ERROR);
    if (!this.handoffGiver) await this.startHandoff();
    if (!this.handoffGiver) throw new Error("handoff-refused: This device cannot move the profile.");
    return this.handoffGiver.push(key);
  }

  /** The handoff in progress on this device, as the screens show it. */
  async deviceHandoffView(): Promise<HandoffView | null> {
    return this.handoffGiver?.view() ?? null;
  }

  async deviceHandoffCancel(): Promise<void> {
    await this.handoffGiver?.cancel();
  }

  /** A pull is a standby's: the active device answers one, it never makes one. */
  async deviceHandoffPull(): Promise<HandoffView | null> {
    throw new Error("handoff-refused: This device is the active one.");
  }

  async deviceHandoffAccept(): Promise<HandoffView | null> {
    throw new Error("handoff-refused: This device is the active one.");
  }

  async deviceHandoffSettle(): Promise<HandoffView | null> {
    throw new Error("handoff-refused: This device is the active one.");
  }

  /** A forced takeover is a standby's: the active device offers none. */
  deviceTakeoverInfo(): { offered: boolean } {
    return { offered: false };
  }

  async deviceTakeover(): Promise<{ kind: string }> {
    throw new Error("takeover-state: This device is the active one.");
  }

  /** The turn at a bundle's address, for the restore guard (`devices/restoreGuard.ts`). */
  /** Discards a fork this device keeps (`DeviceSetView.forks`): only one the record lists, never the profile's own storage. */
  async deviceForkDiscard({ database }: { database: string }): Promise<void> {
    const record = await readDeviceRecord(databaseName());
    if (!record || record.state !== "active" || typeof database !== "string" || !record.forks?.includes(database) || database === databaseName()) throw new Error("There is no such copy on this device");
    const host = handoffProfileHost();
    if (!host) throw new Error("This app cannot discard it");
    await host.staging.drop(database);
    // Its time goes with it (`forkKeptAt`), and any an older build left behind of a fork it discarded.
    const forks = record.forks.filter((name) => name !== database);
    const kept = forkTimes({ forks, forkKeptAt: record.forkKeptAt });
    await amendDevice(databaseName(), { forks, forkKeptAt: Object.keys(kept).length ? kept : undefined });
    this.metaChanged();
  }

  async deviceTurnPeek({ d }: { d: string }): Promise<TurnPeek> {
    if (this.options.singleDevice) throw new Error("A profile of the command line is on one device only");
    const secret = typeof d === "string" ? fromBase64Url(d) : new Uint8Array();
    if (secret.length !== 32) throw new Error("Not a device-set secret");
    return peekTurn(secret, this.turnNetwork());
  }

  /** "Let <device> try again" after the wrong passwords that refused it. */
  async deviceHandoffAllow({ key }: { key: string }): Promise<void> {
    await this.handoffGiver?.allowAgain(key);
  }

  /** A ping over the device link to the device with this signing key, and how long its echo took. */
  async devicePing({ key }: { key: string }): Promise<{ ms: number }> {
    if (!this.deviceLinks) throw new Error("This device has no link to that device");
    return { ms: await this.deviceLinks.ping(key) };
  }

  /** On the active device the enrollment it holds is finished: only a standby finishes one. */
  async deviceEnrollFinish(): Promise<{ finished: boolean }> {
    return { finished: true };
  }

  /** Only a standby whose enrollment did not finish removes it (`DeviceLinks`). */
  async deviceEnrollRemove(): Promise<void> {
    throw new Error("Only an enrollment that did not finish is removed here");
  }

  // -- internals -----------------------------------------------------------

  /**
   * A chat is in `links` the moment it is being added, before it is saved and started. Another ensureLink or
   * joinLink for it meanwhile (a sync, the automatic "joined" message) waits for that here, rather than taking
   * an id whose chat cannot send yet ("You are offline"), and fails with it if it fails.
   */
  private linksAdding = new Map<string, Promise<string>>();
  private async existingLink(id: string): Promise<string> {
    return (await this.linksAdding.get(id)) ?? id;
  }
  /**
   * The chat by its id, once it has started if it is still being added: the app may send to it by that id (a message,
   * a file, a forward, a payment) right after a reload, and that send waits for the chat rather than say "You are
   * offline" for that moment. A chat not being added is returned at once, offline or not; one whose adding failed is gone.
   * One waiting for its turn to resume after a restart (`ResumeTurns`) starts now, ahead of the line.
   */
  private async linkWhenAdded(linkId: string): Promise<LiveLink | undefined> {
    await this.linksAdding.get(linkId)?.catch(() => {});
    this.resumeTurns.now(linkId);
    return this.links.get(linkId);
  }

  private addLink(params: LinkParams, inviteCode?: string): Promise<string> {
    const id = identityFromSeedB64(params.seedB64).pubKeyZ32.slice(0, 16);
    const adding = this.addLinkNow(params, inviteCode).finally(() => { if (this.linksAdding.get(id) === adding) this.linksAdding.delete(id); });
    this.linksAdding.set(id, adding);
    return adding;
  }

  private async addLinkNow({ participationSeedB64, ...params }: LinkParams, inviteCode?: string): Promise<string> {
    const stored: StoredLink = {
      id: identityFromSeedB64(params.seedB64).pubKeyZ32.slice(0, 16),
      ...params,
      // The inviter's key is the one its ghostly1 code carries; the joiner's is fresh.
      ...(params.profile ? { participationSeed: participationSeedB64 ?? createIdentity().seedB64 } : {}),
      createdAt: Date.now(),
      inviteCode,
    };
    this.links.set(stored.id, newLiveLink(stored, 0));
    try { await this.storage.putLink(stored); }
    catch (error) { this.links.delete(stored.id); throw error; }
    if (this.networkOn) this.startLink(stored.id);
    // The other side is due any moment: the joiner's inviter is polling for this very moment and its offer
    // (or its answer) is a poll away; an inviter's contact is reading the invite right now more often than
    // not. Both look fast for a while, as a group's entry session does.
    if (params.profile) this.links.get(stored.id)?.link?.expectPeer();
    if (params.profile && inviteCode && this.networkOn) this.warmInviteKey(inviteCode);
    this.chatChanged(stored.id);
    return stored.id;
  }

  /**
   * The first packet under a key nobody has heard of takes the network seconds (the DHT's iterative
   * lookup before the store, on every relay's side too); the next one under a known key lands in under a
   * second. The invite holds the contact's link key, so the inviter puts an empty packet there now: when
   * the contact joins, minutes later, their first packet replaces a known one. The packet says nothing
   * (no services, no messages) and the link session reads it as no packet at all.
   */
  private warmInviteKey(inviteCode: string): void {
    const invite = decodeInviteCode(inviteCode);
    if (!invite) return;
    try {
      const identity = identityFromSeedB64(invite.seedB64);
      // Warmed ahead of time (`takeInvite`): another empty packet now would only be one the relays queue.
      if (Date.now() - (this.warmedKeys.get(identity.pubKeyZ32) ?? 0) < SPARE_INVITE_MAX_AGE_MS) return;
      this.warmedKeys.set(identity.pubKeyZ32, Date.now());
      this.warmKey(identity);
    } catch { /* a malformed invite warms nothing */ }
  }

  /** What this peer advertises. Chat, voice and video are what Ghostly always offered. */
  /** A contact is only told about the services it was granted. */
  private advertisedServices(peerPubKeyZ32: string): ServiceAd[] {
    return [
      ...LEGACY_SERVICES,
      ...this.services
        .filter((s) => mayReach(s, peerPubKeyZ32))
        .map((s): ServiceAd => ({ id: s.id, type: "http", name: s.name, proto: HTTP_SERVICE_PROTO })),
    ];
  }

  /** The only place a service id turns into a URL. Disabled or unknown ids do not resolve. */
  /**
   * The authorization, on the side that serves. Filtering the advertisement is
   * not enough: a contact that saw an id once, or guessed one, would still be
   * served. This is the check that decides.
   */
  private hostedService(id: string, peerPubKeyZ32: string): HostedHttpService | undefined {
    const service = this.services.find((s) => s.id === id);
    if (!service || !mayReach(service, peerPubKeyZ32)) return undefined;
    try {
      const target = parseLocalTarget(service.target);
      this.requestCounts.set(id, (this.requestCounts.get(id) ?? 0) + 1);
      // A page loading its assets asks many times a second: one state a second carries the counts, not one per request.
      // The counts are no chat's nor group's (`services`, read fresh in every state): every view stays as it was.
      this.scheduleState(REQUEST_COUNTS_MS);
      const key = `${id} ${peerPubKeyZ32}`;
      let grant = this.serviceGrants.get(key);
      if (!grant) this.serviceGrants.set(key, grant = { serviceId: id, peerPubKeyZ32, revoke: new AbortController() });
      return { id, target, revoked: grant.revoke.signal };
    } catch {
      return undefined;
    }
  }

  private async closeGroupLink(linkId: string): Promise<void> {
    const live = this.links.get(linkId);
    if (!live?.stored.group) return;
    this.links.delete(linkId);
    if (!live.stored.groupEntry) this.changedGroups.add(live.stored.group);
    this.edgeRtcOff.delete(linkId);
    this.edgeRtcRetried.delete(linkId);
    this.groupWakeReceived.delete(linkId);
    this.quietEdges.delete(linkId);
    // Its native slot, if it held one, is free: a group link waiting for one tries at the next tick.
    this.groupNativeWaiting.delete(linkId);
    this.nativeFailed.delete(linkId);
    this.anchorPassedOver.delete(linkId);
    this.groupNativeRetryAt = 0;
    // A member who held the subscription and is no longer in the group (removed, or I left): the app replaces it.
    // An edge a group on hubs no longer keeps is still a member's: nothing to replace.
    // An edge a group on hubs no longer keeps is still a member's: it is remembered as holding the subscription, which
    // is replaced once that member leaves the roster (`groupMembersChanged`).
    if (live.stored.wakeToken && this.meshEdge(live.stored)) {
      const group = live.stored.group, peer = live.stored.groupPeer!;
      if (!this.membership(group)?.members.has(peer)) void this.rotateWake().then(() => this.metaChanged());
      else if (this.settings.wake && !this.settings.wakeHeldBy?.[group]?.includes(peer)) {
        this.settings = { ...this.settings, wakeHeldBy: { ...this.settings.wakeHeldBy, [group]: [...this.settings.wakeHeldBy?.[group] ?? [], peer] } };
        await this.storage.putSettings(this.settings);
      }
    }
    // An entry session is over once the admission is (or was given up): nobody waits on it, so it goes
    // without a last packet saying so, which would only spend two of the relays' requests at a busy moment.
    live.carried?.stop();
    await live.link?.stop(!live.stored.groupEntry); await live.caps?.stop();
    await this.storage.deleteLink(linkId);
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
  private noteEdgeLive(linkId: string, up: boolean): void {
    const live = this.links.get(linkId);
    if (!live || this.shuttingDown || (up ? live.edgeSessionNoted : !live.stored.edgeLive)) return;
    live.edgeSessionNoted = up;
    const since = up ? Date.now() : undefined;
    live.stored = { ...live.stored, edgeLive: up || undefined, edgeLiveSince: since };
    void this.storage.patchLink(linkId, { edgeLive: up || undefined, edgeLiveSince: since }).catch(() => {});
  }

  /** The edge of a group toward one member: a paired link pinned to that member's key, carrying group frames and nothing else. */
  private async openEdge(state: { id: string; seedB64: string }, peer: string, expectPeer = false): Promise<string> {
    const me = identityFromSeedB64(state.seedB64);
    const params = edgeParams(state.id, me.seed, me.pubKeyZ32, peer);
    const id = identityFromSeedB64(params.seedB64).pubKeyZ32.slice(0, 16);
    if (this.links.has(id)) return id;
    const stored: StoredLink = { id, ...params, participationSeed: state.seedB64, pairedPeerKey: peer, requireSignedSignals: true,
      peerTrust: { version: 1, verifiedKey: peer }, group: state.id, groupPeer: peer, createdAt: Date.now() };
    this.links.set(id, newLiveLink(stored, 0));
    try { await this.storage.putLink(stored); }
    catch (error) { this.links.delete(id); throw error; }
    if (this.networkOn) this.startLink(id);
    // A member a hub just let in, or the hub that let it in: nothing reaches it until this edge is up.
    if (expectPeer) this.links.get(id)?.link?.expectPeer(true);
    return id;
  }

  /**
   * An entry session of a group's link: a paired link derived like an edge, from the entry key and
   * the joiner's member key, pinned to the other one in advance. It carries the admission and nothing else.
   */
  private async openEntry(link: GroupEntryLink, role: "host" | "guest", seedB64: string, peer: string): Promise<string> {
    const me = identityFromSeedB64(seedB64);
    const params = entryParams(link, me.seed, me.pubKeyZ32, peer);
    const id = identityFromSeedB64(params.seedB64).pubKeyZ32.slice(0, 16);
    if (this.links.has(id)) return id;
    const stored: StoredLink = { id, ...params, participationSeed: seedB64, pairedPeerKey: peer, requireSignedSignals: true,
      peerTrust: { version: 1, verifiedKey: peer }, group: link.g, groupPeer: peer, groupEntry: role, createdAt: Date.now() };
    this.links.set(id, newLiveLink(stored, 0));
    try { await this.storage.putLink(stored); }
    catch (error) { this.links.delete(id); throw error; }
    if (this.networkOn) this.startLink(id);
    // The other side is due any moment (the admin's app answers a knock in seconds): look fast meanwhile.
    this.links.get(id)?.link?.expectPeer();
    return id;
  }

  private startGroupEntries(): void {
    if (this.groupEntryTimer || this.shuttingDown || this.options.deferGroups) return;
    this.groupEntryTimer = setInterval(() => { void this.groups.tick().catch(() => {}); this.retryNative(); }, 1_000);
  }
  private stopGroupEntries(): void {
    if (this.groupEntryTimer) clearInterval(this.groupEntryTimer);
    this.groupEntryTimer = null;
  }

  private startEdge(linkId: string): void {
    const live = this.links.get(linkId);
    if (!live || live.link || this.options.deferGroups || (!live.stored.groupEntry && this.deferredGroups.has(live.stored.group!))) return;
    const { stored } = live;
    const group = stored.group!, peer = stored.groupPeer!, entry = !!stored.groupEntry;
    const role = stored.groupEntry ?? "edge";
    // A private group's edge to someone out of its roster (a member removed while away, kept to tell it so:
    // `StoredGroup.farewells`) carries the group's own frames only, which `Groups` answers: no payment, no note about
    // one, no reaction said again, no way to wake this app.
    const member = () => entry || this.groups.isCommunityGroup(group) || this.groups.inRoster(group, peer);
    let seen = false;
    // Native where one side has no WebRTC (WISP 902 § Transports): an edge back after a restart resumes on a native transport both run.
    const native = this.keepsGroupNative(stored);
    // A transport chosen for the group (`setGroupTransport`): that one, with no WebRTC.
    const natives = this.groupNatives(stored), chosen = this.groupChoice(stored);
    const resumeOn: PairedTransport | undefined = native
      ? TRANSPORTS.find(t => t !== "webrtc/1" && natives.includes(t) && !!stored.peerTransports?.includes(t)) : "webrtc/1";
    live.pairing = { status: "connecting" };
    live.edgeStartedAt = Date.now();
    // A private group's edge signals through members that reach both ends, beside the relays (WISP 902 § Signaling through members).
    live.carried?.stop();
    live.carried = entry || this.groups.isCommunityGroup(group) ? undefined : new CarriedTransport(this.groupTransport, live.myPubKeyZ32, stored.peerPubKeyZ32, {
      carry: payload => this.groups.carrySignal(group, peer, payload),
      canCarry: () => this.groups.canCarrySignal(group, peer),
      open: () => !!live.link?.isDataLinkOpen,
      look: () => live.link?.look(),
      direct: payload => this.groups.directSignal(group, peer, linkId, payload),
      // Started again (`restartEdge`): its packets are dated past the last one the edge signed before.
      after: live.carried?.lastDated(),
    });
    const waiting = live.carried && this.groups.takeSignal(group, peer);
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
      rtcAvailable: this.contactRtc() && !this.edgeRtcOff.has(linkId) && !this.groupNativeChoice(stored),
      // Live when this app last ran: the member likely watches for this app to come back, and is dialled at once,
      // whichever end's turn it is, rather than left to its offer and a read at the background pace (WISP 100).
      // WebRTC, unless one side has none: then the native transport both run.
      resume: !entry && stored.edgeLive ? resumeOn : undefined,
      // How the member's app said to dial it, where one side has no WebRTC (`_tr`, `onPacketTransports`).
      native: { peerDescriptors: stored.peerDescriptors, peerTransports: stored.peerTransports, peerFallback: stored.peerFallback, automatic: true },
      packetTransports: !this.options.webrtcGroupLinks,
      // It ran a native endpoint on this link in some run (its seed is kept), so it said a `_tr` there: it says what it
      // runs now, WebRTC alone too, and the member's app stops dialling what an earlier run said. So does an edge of a
      // group whose transport this device chose: WebRTC chosen says `["webrtc/1"]` from its first packet.
      packetTransportsSaid: (!!stored.transportSeeds && Object.keys(stored.transportSeeds).length > 0) || !!chosen,
      // An offer from before that session began is not answered after a restart (a relay that missed its clearing).
      resumeFloor: !entry && stored.edgeLive ? stored.edgeLiveSince : undefined,
      // Pinned in advance to the member the roster names: there is nothing to trust on first use.
      pairing: { credentials: { seedB64: stored.participationSeed!, peerKey: peer, requireSignedSignals: true, verifiedPeerKey: peer },
        pinPeer: async key => { if (key !== peer) throw new Error("Not the member this edge belongs to"); }, trustOnFirstUse: false },
      transport: live.carried ?? this.groupTransport,
      nick: !entry && this.quietEdge(stored) ? undefined : this.sharedNick,
      // A private group's edges look at Pkarr more slowly as it grows: one edge per member (WISP 902 § Cost per member). A
      // community's connected edges, as this app holds more of them there: a hub's, one per member it carries.
      pollIntervals: entry ? this.pollIntervals
        : this.groups.isCommunityGroup(group) ? communityEdgeIntervals(this.pollIntervals, () => this.groupEdges(group).size)
        : meshEdgeIntervals(this.pollIntervals, () => this.groups.meshSize(group)),
      // A member never seen is awaited from when the edge was made, as a chat's contact is: from each start, every edge
      // to a member away for a day was read every 4 s for ten minutes of every start, as an invite just sent.
      madeAt: stored.createdAt,
      autoConnect: true,
      // An entry session carries one admission and closes. The member's side always dials (the joiner's key is
      // drawn so), and the joiner's packet is already there: its offer goes in its first packet.
      ...(entry ? { oneShot: true, firstPublish: stored.groupEntry === "host" ? "after-first-poll" as const : "at-start" as const } : {}),
      createPeerConnection: () => this.contactPeerConnection(),
      localFetch: this.localFetch,
      getServices: () => [{ id: "chat", type: "chat" }],
      getHostedHttpService: () => undefined,
      groupsSupport: true,
      events: {
        // An entry session carries the admission frames a contact chat would; an edge, the group's own, and what the group sees of payments.
        onGroupFrame: frame => entry ? this.groups.handleContactFrame(linkId, frame)
          : !member() ? this.groups.handleEdgeFrame(group, peer, frame)
          : (frame as { t?: unknown }).t === "group-pay" ? this.groupPayments.receive(group, peer, frame)
          : (frame as { t?: unknown }).t === GROUP_WAKE_FRAME ? this.receiveGroupWake(linkId, frame as Record<string, unknown>)
          : this.groups.handleEdgeFrame(group, peer, frame),
        onGroupsSupport: supported => {
          if (supported) traceJoin(group, "link.ready", { role });
          if (!entry) this.noteEdgeLive(linkId, supported);
          if (supported) live.carried?.linkReady();
          if (supported) {
            if (entry) this.groups.entryReady(group, linkId, peer);
            else if (!member()) this.groups.edgeReady(group, peer, linkId);
            else {
              this.groups.edgeReady(group, peer, linkId); void this.groupPayments.edgeReady(group, linkId).catch(() => {});
              if (!this.groups.isCommunityGroup(group)) void this.resendGroupReactions(group, linkId).catch(() => {});
              // Live again: the next mention while it is away may wake it at once; and it learns how to wake me.
              this.groupWakeLimiter.reset(peer);
              void this.shareGroupWake(linkId).catch(() => {});
            }
          }
          // The edge's own change: its group's view alone is built again (`pushedState`), not every chat's and group's.
          this.chatChanged(linkId);
        },
        // The member's packet says what its app runs here: one with no WebRTC is reached over a native transport, and
        // this side starts its endpoints for it (and says how to dial them in its own packet). Kept for the next start.
        onPacketTransports: (peerTransports, peerDescriptors) => {
          const patch = { peerTransports, peerDescriptors, peerFallback: true };
          live.stored = { ...live.stored, ...patch };
          live.peerSaidAt = Date.now();
          void this.storage.patchLink(linkId, patch).catch(() => {});
          // It holds a listener here: this edge is one the member keeps, which this side answers (`chosenByPeer`).
          if (this.chosenByPeer(live)) this.anchorPassedOver.delete(linkId);
          if (this.keepsGroupNative(live.stored)) void this.ensureNativeEndpoints(linkId);
          // It has WebRTC (again): this link waits for no native slot any more.
          else if (this.groupNativeWaiting.delete(linkId)) this.chatChanged(linkId);
        },
        // The member's app publishes no `_tr` (any more): what an earlier packet said is not kept for the next start,
        // or an app that said it had no WebRTC once (its attempt failed, `edgeWithoutRtc` there) would stay so here.
        onPacketTransportsGone: () => {
          const patch = { peerTransports: undefined, peerDescriptors: undefined, peerFallback: undefined };
          live.stored = { ...live.stored, ...patch };
          live.peerSaidAt = undefined;
          void this.storage.patchLink(linkId, patch).catch(() => {});
          if (!this.keepsGroupNative(live.stored)) this.groupNativeWaiting.delete(linkId);
          this.chatChanged(linkId);
        },
        ...(entry ? {} : {
          onPaymentRequest: (request: PaymentRequest) => member() ? this.desk.onPaymentRequest(linkId, request) : undefined,
          onPaymentAsk: (ask: PaymentAsk) => member() ? this.desk.onPaymentAsk(linkId, ask) : undefined,
          onPayment: (payment: Payment) => member() ? this.desk.onPayment(linkId, payment) : undefined,
          onPaymentResult: (result: PaymentResult) => member() ? this.desk.onPaymentResult(linkId, result) : undefined,
          // The member says its name on every session over the edge, and an empty one when it removed it.
          onPeerNick: (nick: string | null) => this.groups.edgeNick(group, peer, nick ?? undefined),
          // A group file's bytes (WISP 503): they belong to the group's message, never to the edge as a chat.
          onFilesFrame: (frame: Record<string, unknown>) => member() ? this.groups.filesFrame(group, peer, linkId, frame) : undefined,
          onFilesSession: (open: boolean) => this.groups.fileSession(group, peer, linkId, open),
        }),
        onPresence: presence => {
          if (presence.online && !seen) { seen = true; traceJoin(group, "link.presence", { role }); }
          if (presence.lastPacketAt !== live.presence.lastPacketAt) traceJoin(group, "link.packet", { role, packetAt: presence.lastPacketAt });
          const same = samePresence(live.presence, presence);
          live.presence = presence;
          // An open edge's name comes from `onPeerNick`. A closed one keeps the last name: an edge going down says no
          // name, and taking that would drop the member's name and set it again on every drop and reopen.
          if (!entry && presence.nick && !live.link?.isDataLinkOpen) this.groups.edgeNick(group, peer, presence.nick);
          if (!entry) this.edgeRtcPresence(linkId, presence);
          // Every member's packet, read again at each of its republishes: only its own group's view is built again.
          if (!same) this.chatChanged(linkId); },
        onPairingState: state => { live.pairing = state; this.chatChanged(linkId); },
        onDirectEvidence: evidence => {
          this.directPath.note(peer, evidence);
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
          if (state === "open" && !entry) this.groups.edgeOpen(group, peer);
          // Answered: the group may keep this edge again (`groupAnchorsAnswered`).
          if (state === "open") this.anchorPassedOver.delete(linkId);
          // Live over a native transport after WebRTC failed: the member is reachable and WebRTC is not. A return no
          // longer says the failure was its app going (`edgeRtcPresence`).
          if (state === "open") { const off = this.edgeRtcOff.get(linkId); if (off) off.held = true; }
          // Payments with this member that did not get through go again, never twice.
          if (state === "open" && !entry && member()) void this.desk.replay(linkId).catch(() => {});
          live.dataLink = state;
          // The joiner closed its side on the welcome: the session goes now. Left to itself, it would dial
          // the joiner again (its packet still looks online), spending an offer and fast polls on nobody.
          if (entry && state !== "open" && live.entryDone) void this.closeGroupLink(linkId).catch(() => {});
          if (state !== "open" && live.pairing?.status !== "error") live.pairing = { status: "connecting" };
          this.chatChanged(linkId);
        },
        // Said on every read: the pages hear only of a change.
        onStatus: status => { if (status !== live.status) { live.status = status; this.chatChanged(linkId); } },
        onDiscoveryError: error => { if ((error ?? undefined) !== live.discoveryError) { live.discoveryError = error ?? undefined; this.chatChanged(linkId); } },
      },
    });
    traceJoin(group, "link.start", { role });
    live.link.start();
    if (!entry) this.chatChanged(linkId);
    if (native) void this.ensureNativeEndpoints(linkId);
  }

  /**
   * Whether a group's link (an edge, an entry session) runs native endpoints (WISP 902 § Transports): where this app has
   * no WebRTC (the Linux Desktop), and where the member's has none, as its packet said. Between two apps that have
   * WebRTC it runs none, as before: a group of eight would otherwise hold seven listeners per transport for nothing.
   */
  private keepsGroupNative(stored: StoredLink): boolean {
    if (this.options.webrtcGroupLinks) return false;
    return !this.contactRtc() || this.edgeRtcOff.has(stored.id) || (!!stored.peerTransports && !stored.peerTransports.includes("webrtc/1"))
      || this.groupNativeChoice(stored) !== undefined;
  }

  /** What this device chose for the group of an edge (`setGroupTransport`); undefined on Automatic, and for an entry session. */
  private groupChoice(stored: StoredLink): PairedTransport | undefined {
    return stored.group && !stored.groupEntry ? this.settings.groupTransports?.[stored.group] : undefined;
  }
  /** The native transport chosen for the group of an edge, where this app runs it. */
  private groupNativeChoice(stored: StoredLink): NativeTransport | undefined {
    const chosen = this.groupChoice(stored);
    return chosen && chosen !== "webrtc/1" && chosen in this.nativeFactories ? chosen : undefined;
  }

  /**
   * The native transports a group's link may listen on (WISP 902 § Transports): every one this app runs, or the one
   * chosen for its group. A member whose `_tr` lists neither WebRTC nor that one (it chose another, or its app runs only
   * that other) is met on its own too: the two would have nothing in common.
   */
  private groupNatives(stored: StoredLink): NativeTransport[] {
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
  private async edgeWithoutRtc(linkId: string): Promise<void> {
    const live = this.links.get(linkId);
    if (!live?.link || !live.stored.group || this.shuttingDown || this.options.webrtcGroupLinks) return;
    if (this.edgeRtcOff.has(linkId) || this.keepsGroupNative(live.stored) || !Object.keys(this.nativeFactories).length) return;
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
  private edgeRtcPresence(linkId: string, presence: PeerPresence): void {
    const off = this.edgeRtcOff.get(linkId);
    if (!off) return;
    if (!presence.online) { off.away = true; return; }
    if (!off.away || off.held || this.directPath.blocked) return;
    const live = this.links.get(linkId);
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
  private async restartEdge(linkId: string): Promise<void> {
    const live = this.links.get(linkId), link = live?.link;
    if (!live || !link) return;
    live.link = null;
    // No goodbye: the edge is back in a moment, and the member must not take this for a leave.
    await link.stop(false).catch(() => {});
    if (this.links.get(linkId) !== live || live.link || this.shuttingDown || !this.networkOn) {
      if (this.links.get(linkId) === live && !live.stored.groupEntry && !this.shuttingDown) this.chatChanged(linkId);
      return;
    }
    this.startEdge(linkId);
    // An entry session's other side is there now: its packet, with the transports it starts for this one, is looked for fast.
    if (live.stored.groupEntry) this.links.get(linkId)?.link?.expectPeer();
  }

  /**
   * "Hide my IP from contacts" was turned on or off: every chat and group edge starts over, so no connection made
   * before keeps a direct path (a WebRTC one gathered with STUN, an Iroh or HyperDHT endpoint of this app's own) and
   * the next ones follow the setting. No goodbye: the contacts see the chat back in a moment.
   */
  private async restartLinksForRelayOnly(): Promise<void> {
    this.resumeLine?.clear();
    await Promise.allSettled([...this.links.values()].map(async (live) => {
      const link = live.link;
      live.carried?.stop();
      live.link = null;
      await link?.stop(false); await live.caps?.stop(); live.caps = undefined;
      live.status = "offline";
      live.dataLink = "idle";
    }));
    await this.startLinks([...this.links.keys()]);
  }

  /**
   * Starts these chats' and groups' links, the chats most recently live first (`nativeStartOrder`), in slices that let
   * the page go: each link derives its keys and seals its capability record as it starts, and 50 chats and 20 groups in
   * one task held the page for 575-762 ms at 4x CPU, right as the chat list appeared. A chat not started yet reads as
   * offline until its turn. The chats live when this app last ran resume a few at a time, in that order
   * (`ResumeTurns`). `started`: after each link started or took its place in that line. Gone offline or shut down
   * meanwhile: the links left start with the network, if ever.
   */
  private async startLinks(linkIds: string[], started?: (linkId: string) => void): Promise<void> {
    const pause = pacer(START_SLICE_MS);
    for (const linkId of this.nativeStartOrder(linkIds)) {
      if (!this.networkOn || this.shuttingDown) break;
      const live = this.links.get(linkId);
      if (!live) continue;
      if (!live.link && !this.deferredChats.has(linkId) && this.resumesAtStart(live).resume) this.resumeTurns.add(linkId);
      else this.startLink(linkId);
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
    if (!this.deferredChats.has(linkId)) return;
    await this.restoreDeferred(linkId);
    if (!this.deferredChats.delete(linkId)) return;
    if (this.networkOn && !this.shuttingDown) this.startLink(linkId);
  }

  /**
   * Starts every chat and group this run left unstarted (`NodeOptions.deferChats`), as a run that left none does: each
   * chat's history read first, then the links in `startLinks`' order and turns. A one-shot whose call names its thing by
   * an id of no chat (a proof, a service, a payment) looks it up first and starts them only when it names something.
   */
  async startDeferredChats(): Promise<void> {
    const chats = [...this.deferredChats];
    for (const linkId of chats) await this.restoreDeferred(linkId);
    if (this.shuttingDown) return;
    const groups = new Set(this.deferredGroups);
    this.deferredChats.clear();
    this.deferredGroups.clear();
    const edges = [...this.links.values()].flatMap(({ stored }) => (stored.group && !stored.groupEntry && groups.has(stored.group) ? [stored.id] : []));
    this.awaitingSoon();
    await this.startLinks([...chats, ...edges], linkId => {
      if (!this.links.get(linkId)?.stored.group) void this.refreshPublicProfiles({ linkId }).catch(() => {});
    });
  }

  /**
   * Reads the history of a chat this run left unstarted (`restoreDeferred`) and leaves it unstarted: what a read the
   * one-shot makes beside its call (a pin's notice reads its chat) needs, with nothing put on the relays for it.
   */
  async readDeferredChat(linkId: string): Promise<void> {
    if (this.deferredChats.has(linkId)) await this.restoreDeferred(linkId);
  }

  /**
   * Starts the edges of a group this run left unstarted (`NodeOptions.deferChats`): the one a one-shot names. Each
   * group's edges put their records and read their members' on the relays: started, six groups shared with one member
   * asked the relays about three times what the named group alone does, and a `group react` behind them waited out its
   * 60 s with no edge up. Any other group, or one already started, is left as it is.
   */
  startDeferredGroup(groupId: string): void {
    if (!this.deferredGroups.delete(groupId) || !this.networkOn || this.shuttingDown) return;
    for (const [linkId, live] of this.links) if (live.stored.group === groupId) this.startEdge(linkId);
  }

  private startLink(linkId: string): void {
    const live = this.links.get(linkId);
    if (!live || live.link || this.deferredChats.has(linkId)) return;
    const { stored } = live;
    if (stored.group) return this.startEdge(linkId);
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
      paymentNetworks: this.chatNetworks(stored),
      holdSupport: !!stored.hold?.enabled,
      arkPaymentsSupport: true,
      usdtPaymentsSupport: true,
      barkPaymentsSupport: true,
      params: stored,
      rtcAvailable: this.contactRtc(),
      // Call media is a WebRTC connection of its own, whatever carries the chat: the page's, or the host's own
      // (Ghostly Desktop on Linux, where WebKitGTK has none, brings GStreamer's).
      callsSupport: this.options.callsSupport ?? typeof RTCPeerConnection !== "undefined",
      callsMissing: this.options.callsUnavailable,
      largeFilesSupport: true,
      binaryFilesSupport: true,
      // 1:1 chats only: group edges (startEdge) never offer it.
      typingSupport: true,
      statusSupport: !stored.group,
      reactionsSupport: this.options.reactions !== false,
      // 1:1 chats only, as typing. `ghostly-test-no-edit` makes this app an older one for the e2e.
      editSupport: !GhostlyNode.testNoEdit(),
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
      appsSupport: this.appsOn,
      // A store's wire-only engine runs no app, so it has no file to serve: it offers apps/1 alone.
      appRangesSupport: this.appsOn && !this.appsWireOnly,
      appsOpen: this.appsOn ? (live.appsOpen ??= new Map()) : undefined,
      servicesSupport: this.options.servicesSupport ?? (this.options.platform ?? "web") !== "web",
      dht: stored.profile ? { state: stored.dhtDeliveryState, save: async state => {
        await this.storage.patchLink(linkId, { dhtDeliveryState: state });
        live.stored = { ...live.stored, dhtDeliveryState: state };
      },
        // Started again: the first control envelope goes after the links' first packets (a text or a receipt at once),
        // or at once in the place of one the relays may still hold with something withdrawn meanwhile (`floorReplace`).
        firstControlAfterMs: live.floorReplace ? 0 : STARTUP_QUIET_MS,
        ...(this.options.peerDhtPollMs ? { peerDhtPollMs: this.options.peerDhtPollMs } : {}),
        // The capability record's revision rides every envelope; a newer one from the contact is read (WISP 03).
        capsRev: () => live.caps?.rev, peerCapsRev: rev => live.caps?.peerRev(rev),
        // A contact whose record lacks dht-text/1 gets nothing on the DHT: what would go there waits for live.
        peerAcceptsText: () => { const peer = live.caps?.peer; return !peer || peer.capabilities.includes(DHT_TEXT_CAPABILITY); },
        // A file's offer goes on the floor only to an app that says it shows one (WISP 403 § Files): an older one would
        // show its name as a text.
        peerAcceptsFile: () => !!live.caps?.peer?.capabilities.includes(DHT_FILE_CAPABILITY),
        reactions: () => live.stored.reactionsOut ?? [],
        ratchet: credentials && !GhostlyNode.testNoRatchet() ? { box: this.ratchetOf(linkId, live, credentials), peerSupports: () => this.peerRatchets(live) } : undefined,
      } : undefined,
      native: { peerDescriptors: stored.peerDescriptors, peerTransports: stored.peerTransports,
        peerFallback: stored.peerFallback, preferred: stored.preferredTransport, fallback: stored.transportFallback,
        automatic: stored.preferredTransport === undefined },
      // Live when this app last ran: the contact may still hold that session, and is reached again at once (WISP 100).
      resume: resumed.resume,
      // That run ended with no goodbye: the contact answers only once it finds the session gone.
      resumeUnannounced: !!resumed.resume && !this.lastRunDeparted,
      // An offer from before that live stretch began is not answered after a restart (a relay that missed its clearing).
      resumeFloor: resumed.floor,
      pairing: credentials ? {
        credentials,
        verifyPeer: async key => {
          await this.storage.verifyPeer(stored.id, key);
          live.stored = { ...live.stored, peerTrust: { version: 1, verifiedKey: key, verifiedAt: Date.now() } };
          this.chatChanged(stored.id);
        },
        pinPeer: async (key, signedSignals) => {
          if (live.stored.pairedPeerKey && live.stored.pairedPeerKey !== key) throw new Error("Already paired");
          // A ghostly1 invite named the inviter: anyone else holding a copy of it cannot answer as them.
          if (live.stored.peerParticipationKeyZ32 && live.stored.peerParticipationKeyZ32 !== key) throw new Error("Not the key this invite named");
          const previous = live.stored;
          live.stored = { ...live.stored, peerTrust: live.stored.peerTrust ?? { version: 1, verifiedKey: live.stored.pairedPeerKey }, pairedPeerKey: key, requireSignedSignals: live.stored.requireSignedSignals || signedSignals, inviteCode: undefined };
          try { await this.storage.pinPeer(stored.id, key, signedSignals); }
          catch (error) { live.stored = previous; throw error; }
          // Pinned just now (not a later session or envelope confirming the same key): the record is sealed
          // anew for the contact alone, and the contact's is read. The chat is a contact's now and takes its native
          // listeners, as at start (`keepsNativeEndpoints`): an invite from before a restart had none, and a joiner
          // with no WebRTC found nothing to dial until someone wrote in the chat.
          if (!previous.pairedPeerKey) {
            if (!live.stored.group) live.pairedAt = Date.now();
            if (!live.stored.group && live.stored.deliveryMode !== "dht") void this.ensureNativeEndpoints(stored.id);
            void live.caps?.update().catch(() => {}); live.caps?.refresh(true);
          }
        },
      } : undefined,
      // A chat never paired: the one who made the invite still holds it; the one who joined does not.
      pairingProgress: stored.profile && stored.participationSeed && !stored.pairedPeerKey
        ? { role: stored.inviteCode ? "inviter" : "joiner", startedAt: stored.createdAt } : undefined,
      // An invite sent ten minutes ago or more is no longer awaited at the active pace, however often the app starts.
      madeAt: stored.createdAt,
      transport: this.transport,
      nick: this.sharedNick,
      avatar: this.sharedAvatar,
      lastSeenTimestamp,
      pollIntervals: this.pollIntervals,
      ...(this.options.watchPeerIdleMs ? { watchPeerIdleMs: this.options.watchPeerIdleMs } : {}),
      autoConnect: true,
      createPeerConnection: () => this.chatPeer(this.contactPeerConnection()),
      localFetch: this.localFetch,
      getServices: () => stored.profile ? [{ id: "chat", type: "chat" }] : this.advertisedServices(stored.peerPubKeyZ32),
      // A paired contact learns only the apps granted to it, on the open session; nothing is published.
      getPairedServices: () => this.advertisedServices(stored.peerPubKeyZ32).filter((service) => service.type === "http"),
      getHostedHttpService: (id) => this.hostedService(id, stored.peerPubKeyZ32),
      // Private groups are announced on paired chats; their admission frames arrive here.
      groupsSupport: !!stored.profile,
      // Heard only while this is the chat's link: once the chat is deleted, nothing it hears is acted on.
      events: whileChat({
        // Its chat's view alone is built again: with the relays out of reach, each waiting invite's publish fails every 4 s,
        // and 40 of them built every chat's and group's view about 40 times a minute on an idle daemon (bug hunt, 2026-11-25).
        onPairingProgress: progress => {
          if (knockCue(live.pairingProgress, progress)) this.cueFeedback({ cue: "knock", key: `${linkId}:${progress.startedAt}` }, linkId);
          live.pairingProgress = progress;
          this.chatChanged(linkId);
        },
        // A blocked contact's group invitation is dropped, and so is its accept of one made before the block (it would let
        // the contact into the group); the signaling of groups we are both in still goes through.
        onGroupFrame: stored.profile ? frame => BLOCKED_GROUP_FRAMES.has(frame.t as string) && this.blockedChat(live.stored) ? undefined : this.groups.handleContactFrame(linkId, frame) : undefined,
        onGroupsSupport: () => this.chatChanged(linkId),
        // The contact takes texts again: those paced out wait for no backoff check (minutes after the contact was away).
        onTextRoom: () => void this.outboxes.get(linkId)?.flush().catch(() => {}),
        onDhtDelivery: view => {
          // Every read of the mailbox says so, whatever it found: the outbox looks again only when the view changed (a
          // receipt cleared `pendingUntil`, the contact's mode, an error gone). Looked at on each read, waiting texts read
          // the chat's whole history every 4-30 s for up to their 7 days: 11.7% of a core for 30 away contacts.
          // Their own backoff timers and a receipt (`Outbox.received`) still look.
          const viewed = JSON.stringify(view);
          if (stored.profile && !stored.group && viewed !== dhtFlushed) {
            dhtFlushed = viewed;
            void this.outboxes.get(linkId)?.flush().catch(() => {}).then(() => this.editQueues.get(linkId)?.flush()).catch(() => {});
          }
          this.observeTransport(linkId);
          // The invite was not taken after all: the chat takes back the listeners it gave up (`takenFromUs`).
          const taken = !!live.link?.takenFromUs;
          if (taken !== wasTaken) {
            wasTaken = taken;
            if (!taken && live.stored.deliveryMode !== "dht" && this.keepsNativeEndpoints(linkId, live.stored)) void this.ensureNativeEndpoints(linkId);
          }
          // Every read of the mailbox says so: the pages hear only of one that changed what the chat shows.
          const shown = JSON.stringify(view);
          if (shown !== dhtShown) { dhtShown = shown; this.chatChanged(linkId); }
        },
        onHold: (state) => this.hold.peerSaid(linkId, state),
        // A blocked contact's proofs are not taken: nothing of the contact changes while it is blocked.
        onPeerProof: EXTERNAL_IDENTITIES_ENABLED ? async frame => { if (!this.blockedChat(live.stored)) await (await this.proofsFor(linkId)).receive(frame); } : undefined,
        onIdentityProof: stored.profile ? async frame => { if (!this.blockedChat(live.stored)) await this.identities.frame(linkId, frame); } : undefined,
        onContactAsker: stored.profile ? (frame, keys) => { void this.contactAskerHeard(linkId, frame, keys).catch(() => {}); } : undefined,
        onTransportsChanged: () => {
          if (live.link && !live.link.availableTransports.includes("hyperdht/1")) this.retryRelayLater();
          // How to dial this side changed (an endpoint went, or homed on a relay): the capability record says so.
          this.capsChanged(linkId);
          this.chatChanged(linkId);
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
            this.editsFor(linkId).reopened();
            void this.outboxFor(linkId).flush({ reopened: true }).catch(() => {}).then(() => this.editsFor(linkId).flush()).catch(() => {});
          }
          void this.desk.replay(linkId).catch(() => {});
          this.observeTransport(linkId);
        },
        onTransportSwitchFailed: (target, reason) => {
          const log = this.transportLogOf(live);
          if (log?.switchFailed(target, reason ?? "It did not connect", Date.now())) this.saveTransportLog(live, log);
        },
        // Waiting for a chosen transport (WISP 100): the header, the panel and the menu say so; the history keeps attempts.
        // Each failed attempt says it again (its count, its next retry): its chat's view alone is built again.
        onTransportWait: () => { this.observeTransport(linkId); this.chatChanged(linkId); },
        // Why the chat is not live: what the last attempt tried (WISP 100), never a silent retry loop. A contact that looks
        // online but is not reached ends one every 20 s to 3 min: its chat's view alone is built again (an edge: its group's).
        onLiveAttempt: () => this.chatChanged(linkId),
        onRtt: ms => this.noteRtt(live, ms),
        // Said on every read (no error is `null`): the pages hear only of a change.
        onDiscoveryError: error => {
          if ((error ?? undefined) === live.discoveryError) return;
          live.discoveryError = error ?? undefined;
          // The contact's packet cannot be read: the listener let go while it was away listens again (`contactGone`).
          if (live.goneListener && this.contactUnread(live)) this.listenAgain(live);
          this.chatChanged(linkId);
        },
        // Said with the contact's policy on every session's start (`TransportSwitch.begin`): one that says what is kept
        // writes nothing, and a change builds this chat's view alone. A reconnect wave at 2,000 chats wrote each row and
        // built every chat's and group's view once per chat (9.8 s of state builds in 15 s; bug hunt, 2026-11-27).
        onTransportDiscovery: async (peerDescriptors, peerTransports, peerFallback) => {
          const patch = { peerDescriptors, peerTransports, peerFallback };
          const kept = live.stored;
          if (kept.peerFallback === peerFallback && JSON.stringify(kept.peerTransports) === JSON.stringify(peerTransports)
            && JSON.stringify(kept.peerDescriptors) === JSON.stringify(peerDescriptors)) return;
          await this.storage.patchLink(linkId, patch);
          live.stored = { ...live.stored, ...patch }; this.chatChanged(linkId);
        },
        onPairingState: state => {
          live.pairing = state;
          if (state.status === "ready") { this.identities.ready(linkId); this.sayContactAsker(linkId); } else this.identities.closed(linkId);
          // What the contact allows is remembered for requests held while it is away, or waiting for live: its choice,
          // not whether it had a wallet then (it may make one meanwhile), as its capability record says too.
          if (state.status === "ready" && live.link) void this.hold.rememberPeerMethods(linkId, PAYMENT_METHODS.filter(m => live.link!.peerChoosesPayment(m))).catch(() => {});
          if (EXTERNAL_IDENTITIES_ENABLED && state.status === "ready") void this.proofsFor(linkId).then(p => p.resendWithdrawals()).catch(() => {});
          else live.proofs?.stop();
          this.observeTransport(linkId);
          this.chatChanged(linkId);
        },
        onStatus: (status) => {
          const was = live.status, synced = live.lastSyncAt;
          live.status = status;
          if (status === "online") live.lastSyncAt = Date.now();
          // A read like the one before changes no row: only the open chat's panel shows its time, and a group's
          // members when they were last seen. A failed read of a chat that never synced is like the one before too.
          if (status !== was || (!synced && status === "online") || stored.group || this.onScreen.has(linkId)) this.chatChanged(linkId);
        },
        onPoll: ({ polling, nextInMs }) => {
          const was = live.poll.polling, first = !live.lastSyncAt && !live.firstReadDone;
          live.poll = { polling, nextAt: Date.now() + nextInMs, interval: nextInMs || live.poll.interval };
          if (was && !polling) live.firstReadDone = true;
          // Back after a restart, a read that found the contact away ends the chat's turn: the next in line takes it.
          if (was && !polling && !live.presence.online && this.transport.readAnsweredAt?.(stored.peerPubKeyZ32) !== undefined) this.resumeTurns.finished(linkId);
          // Shown in the open chat's panel, and in the list only as a chat's first sync under way: its first read, not
          // every read of a chat whose reads fail (no network), which was a state a read for each such chat.
          if (this.onScreen.has(linkId) || (first && polling !== was)) this.chatChanged(linkId);
        },
        onMessageReceipt: async id => {
          const oneToOne = !!stored.profile && !stored.group;
          // The receipt of one of my messages (the usual case) names neither a floor file nor a floor edit: those looks
          // read the chat's whole history, so they are left for the ids no message of mine has.
          const mine = oneToOne ? await this.storage.getMessage(linkId, `me_${id}`) : undefined;
          // A file's offer said on the floor: its bubble is in place on the contact's side, and the floor is free.
          if (oneToOne && !mine) await this.fileSeenOnFloor(linkId, id);
          await this.outboxFor(linkId).received(id);
          // An edit that went on the DHT floor under an id of its own; and a message that waited went: its edit may follow.
          if (oneToOne && !mine) await this.editsFor(linkId).receivedOnDht(id).catch(() => {});
          if (oneToOne && (!mine || mine.edit?.pending)) void this.editsFor(linkId).flush().catch(() => {});
        },
        onMessageEdit: stored.profile && !stored.group ? edit => this.receiveEdit(linkId, edit) : undefined,
        onEditReceipt: stored.profile && !stored.group ? (id, e) => this.editsFor(linkId).received(id, e) : undefined,
        // Edits agreed on a new session: questions whose buttons went on the floor or into a hold get them now, then what waits goes.
        onEditSupport: supported => {
          if (supported && stored.profile && !stored.group) this.restoreCardsSoon(linkId);
        },
        onWakeSupport: supported => { if (supported && stored.profile && !stored.group) void this.shareWake(linkId); },
        onPeerWake: target => {
          if (!stored.profile || stored.group) return;
          live.stored = { ...live.stored, peerWake: target ?? undefined };
          void this.storage.patchLink(linkId, { peerWake: target ?? undefined });
          this.chatChanged(linkId);
        },
        onPeerAck: (ack) => {
          if (stored.profile) return;
          // Never back: the contact's record keeps an older ack than a text that reached it over the data link (sendMessage).
          if (ack <= live.peerAck) return;
          live.peerAck = ack;
          this.chatChanged(linkId);
        },
        onDirectEvidence: evidence => this.directPath.note(stored.peerPubKeyZ32, evidence),
        // A pinned contact only, by the key that is the person: a group's edges and a contact's other chats are the same device again.
        onPeerClock: (packetAt, readBefore, readAt) => { const peer = live.stored.pairedPeerKey; if (peer && !live.stored.group) this.clock.peer(peer, packetAt, readBefore, readAt); },
        onDataLinkState: (state) => {
          // A removed chat's link closes as it stops: nothing of the chat is made again for it.
          if (this.links.get(linkId) !== live) return;
          const was = live.dataLink;
          live.dataLink = state;
          if (state === "open") {
            live.pairedAt = undefined;
            // Live again: done resuming, and the next chat in line takes the turn (`ResumeTurns`).
            this.resumeTurns.finished(linkId);
            // Live again: the next time it is away, the first message may wake it at once.
            this.wakeLimiter.reset(linkId);
            void this.desk.replay(linkId).catch(() => {}).then(() => this.sendWaiting(linkId)).catch(() => {});
            this.identities.ready(linkId);
            this.sayContactAsker(linkId);
          }
          if (state !== "open") { live.proofs?.stop(); this.identities.closed(linkId); }
          if (stored.profile && live.stored.deliveryMode !== "dht" && state !== "open") void this.outboxFor(linkId).disconnected().catch(() => {});
          // Dropped to the DHT: what the contact's app accepts there is read again (WISP 03).
          if (state !== "open" && was === "open") live.caps?.refresh();
          // Back live: what the contact has not confirmed goes again at once, under the same ids.
          // Edits after the messages they change: the contact knows the message first.
          // The edit queue starts over now, before edits are agreed on this session and anything goes (`reopened`).
          if (stored.profile && !stored.group && state === "open") {
            this.editsFor(linkId).reopened();
            void this.outboxFor(linkId).flush({ reopened: true }).catch(() => {}).then(() => this.editsFor(linkId).flush()).catch(() => {});
          }
          if (stored.profile && state !== "open" && live.pairing?.status !== "error") live.pairing = { status: "connecting" };
          this.observeTransport(linkId);
          // Its chat's view alone is built again: a daemon back, or the relays, plays this and the pairing state on every
          // chat, and each built every chat's and group's view (119 states, 9.4 s of a core in 15 s at 2,000 chats).
          this.chatChanged(linkId);
        },
        // A blocked contact keeps the name and picture it had here.
        onPeerAvatar: (avatar) => {
          if ((avatar ?? undefined) === live.stored.peerAvatar || this.blockedChat(live.stored)) return;
          live.stored = { ...live.stored, peerAvatar: avatar ?? undefined };
          void this.storage.patchLink(linkId, { peerAvatar: avatar ?? undefined });
          this.chatChanged(linkId);
        },
        // A paired contact says its name on every session, and an empty one when it has none to show.
        onPeerNick: (nick) => {
          if ((nick ?? "") === live.stored.peerNick || this.blockedChat(live.stored)) return;
          live.stored = { ...live.stored, peerNick: nick ?? "" };
          void this.storage.patchLink(linkId, { peerNick: nick ?? "" });
          this.contactNamed(linkId);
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
            void this.storage.patchLink(linkId, { peerNick: presence.nick });
            this.groupViews = null;
            same = false;
          }
          if (!same) this.chatChanged(linkId);
        },
        onMessage: (message) => {
          if (live.stored.inviteCode) {
            live.stored = { ...live.stored, inviteCode: undefined };
            void this.storage.patchLink(linkId, { inviteCode: undefined });
          }
          // A text over the DHT: the chat is in use, and takes a listener to go live as the chat on screen would. Not a
          // blocked contact's, which is dropped: it took another chat's listener each time it wrote.
          if (message.via !== "datalink" && !this.blockedChat(live.stored)) this.chatInUse(live);
          return this.storeMessage({
            linkId,
            id: `peer_${message.id ?? message.timestamp}`,
            text: message.text,
            sender: "peer",
            timestamp: message.timestamp,
            via: message.via,
            nick: message.nick,
            details: GhostlyNode.receivedTextDetails(!!stored.profile, message),
            ...(message.preview && { preview: message.preview }),
            ...(stored.profile && message.reply && { replyTo: receivedPairedReply(message.reply) }),
            ...(stored.profile && message.forwarded && { forwarded: message.forwarded }),
            ...(stored.profile && message.card && { card: message.card }),
          });
        },
        // A blocked contact's never rings: no page, host or CLI hears it, and nothing answers it.
        onCallSignal: (signal) => {
          if (this.blockedChat(live.stored)) return;
          this.callSignalHeard(linkId, signal); this.events.onCallSignal(linkId, signal);
        },
        // Presence, not a message: only the state shows it, nothing is stored or counted.
        onPeerTyping: () => this.chatChanged(linkId),
        // So are presence and a set status; a status that ends leaves the view when it does.
        onPeerStatus: state => { this.chatChanged(linkId); this.redrawAtStatusEnd(linkId, state.status?.until); },
        // Taken (shown, older than what is shown, or waiting for its message) is confirmed; no room left is not.
        // A blocked contact's is confirmed and dropped, so it is not said again.
        onReaction: async reaction => this.blockedChat(live.stored) || (await this.reactions.receive(linkId, "peer", reaction)) !== "dropped",
        onReactionReceipt: n => this.reactionReceipt(linkId, n),
        onReactionsTaken: n => this.reactionReceipt(linkId, n, true),
        // A new session: everything not confirmed is said again on it.
        onReactionsSupport: supported => { this.reactionsSent.delete(linkId); if (supported) this.flushReactions(linkId); },
        // A pin is always taken (shown, or older than the one shown), so always confirmed.
        // One that would not be kept (`keepLinkPin`'s rule) reads no row; confirmed all the same, so it is not said again.
        onPin: async pin => {
          if (this.blockedChat(live.stored)) return true;
          if (pinIsNewer(this.links.get(linkId)?.stored.pin, pin)) await this.keepLinkPin(linkId, await this.pinCame(linkId, "peer", pin));
          return true;
        },
        onPinReceipt: n => this.pinReceipt(linkId, n),
        onPinSupport: supported => { if (supported) this.flushPin(linkId); },
        // A blocked contact's shared apps reach no page and no app.
        onAppFrame: this.appsOn ? event => { if (!this.blockedChat(live.stored)) this.events.onAppFrame?.(linkId, event); } : undefined,
        onAppRangeTask: this.appsOn ? task => this.blockedChat(live.stored) ? undefined : this.appRangeAsked(linkId, task) : undefined,
        // Each way of paying is checked where it is used: what this chat does not allow is dropped or refused.
        // A blocked contact's request, ask or payment is not answered: its ecash stays its own to take back.
        onPaymentRequest: (request) => this.blockedChat(live.stored) ? undefined : this.desk.onPaymentRequest(linkId, request),
        onPaymentAsk: (ask) => this.blockedChat(live.stored) ? undefined : this.desk.onPaymentAsk(linkId, ask),
        onPayment: (payment) => this.blockedChat(live.stored) ? undefined : this.desk.onPayment(linkId, payment),
        onPaymentResult: async (result) => {
          await this.desk.onPaymentResult(linkId, result);
          // Its receipt, whatever the answer (the bubble says taken or refused): the contact's app has the payment.
          void this.notePaymentReceipt(linkId, result.id).catch(() => {});
        },
        onFileStored: async wire => {
          // A file this chat never took, as nearly every one asked about is: the chat knows the wire id of each file
          // it stores (`linkFilesFrom`, `receiveFile`), so none of its file records is read for it. A group's edge
          // keeps no such list of what the group stores: it reads, as before.
          if (!stored.group && !this.links.get(linkId)?.files.wireIds.has(wire.id)) return undefined;
          const held = (await fileStore.listForLink(linkId)).find(file => file.direction === "in" && file.wireId === wire.id);
          if (!held?.digest || !held.metadata) return undefined;
          if (held.metadata.name !== wire.name || held.metadata.size !== wire.size || held.metadata.mime !== wire.mime || held.metadata.timestamp !== wire.timestamp) return undefined;
          return held.digest;
        },
        onFileIncoming: (file) => this.receiveFile(linkId, file),
        onFileRoom: async () => (await fileBytes()).room(),
        onFileProgress: (id, transferred, direction) =>
          this.fileProgress(this.localFileId(linkId, id, direction), transferred),
        onFileComplete: (id, direction) =>
          this.fileSettled(this.localFileId(linkId, id, direction, { failed: false }), undefined, linkId),
        // A deleted chat's link, still up while the ends of its files get out (`removeLink`), makes it no files again.
        // A blocked contact's files frames go unanswered, as if this app were closed: an offer is neither taken nor
        // declined (a decline would tell the contact), and nothing of it is written. Its answers about a file I send there
        // still come in: dropped, each file sent to it stayed "transferring" for good, the contact waiting for its bytes.
        onFilesFrame: (frame) => this.links.get(linkId) !== live || (this.blockedChat(live.stored) && !this.fileDesk.answersMine(linkId, frame))
          ? Promise.resolve() : this.fileDesk.handle(linkId, frame),
        onFilesSession: (open) => { if (this.links.get(linkId) !== live) return; this.fileDesk.session(linkId, open); if (open) this.sayWithdrawnFiles(linkId); },
        onFileAnnounced: stored.profile && !stored.group ? (file, packet) => this.fileAnnounced(linkId, file, packet) : undefined,
        onFileFailed: (id, reason, direction) =>
          this.fileSettled(this.localFileId(linkId, id, direction, { failed: true }), reason, linkId),
      }, () => this.links.get(linkId) === live),
    });
    const link = live.link;
    // Said once: this link's first envelope takes the place of the one a withdrawal while no link ran left (`floorReplace`).
    live.floorReplace = undefined;
    // Kept by the link across its sessions: said on each one whose contact offers status/1 (a new link says none).
    const said = stored.profile && !stored.group ? this.statusToSay() : {};
    if (said.presence || said.status) link.setStatus(said);
    // The chat may be on screen already: a new chat's page opens it while the engine is still saving it, before this
    // link exists, so `setActiveLink` found none to tell (the inviter read its contact every 30 s in the background).
    if (this.onScreen.has(linkId)) link.setChatActive(true);
    link.start(); this.chatChanged(linkId);
    if (resumed.resume) {
      const last = this.transportLogOf(live)?.liveAtLastRun;
      traceLink(live.myPubKeyZ32, "resume", { transport: resumed.resume, ...(last !== resumed.resume ? { last } : {}) });
      this.watchResume(linkId, link);
    }
    // Unused invites need discovery, not two native listeners (`keepsNativeEndpoints`). Saved contacts
    // retain background listeners within the real native capacity.
    const nativeUp = stored.deliveryMode !== "dht" && this.keepsNativeEndpoints(linkId, stored) ? this.ensureNativeEndpoints(linkId) : undefined;
    if (credentials && !stored.group) {
      const caps = live.caps = new CapsExchange({
        params: stored, credentials, transport: this.transport, state: stored.capsState,
        local: () => this.capsContent(linkId),
        save: async state => { await this.storage.patchLink(linkId, { capsState: state }); live.stored = { ...live.stored, capsState: state }; },
        changed: record => this.peerCapsChanged(linkId, record),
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
      if (!this.shuttingDown && live.link === link && stored.peerTransports && stored.preferredTransport !== "webrtc/1" && live.myPubKeyZ32 < stored.peerPubKeyZ32)
        void link.connect().catch(() => {});
    });
  }

  /**
   * What this side's capability record says in a chat (WISP 03): the layer-0 capabilities (`dht-text/1`,
   * `hold/1` when Hold messages is on), what layer 1 would carry as this chat allows it, and the shared name.
   * Only what the other side needs to decide what to send, hold or queue: the whole offer does not fit 1,000 bytes.
   */
  private capsContent(linkId: string): CapsContent {
    const live = this.links.get(linkId);
    const methods = live?.stored.paymentMethods ?? {};
    const cashu = methods.cashu !== false, lightning = methods.lightning !== false;
    const name = cutToUtf8Bytes(this.sharedNick ?? "", CAPS_LIMITS.nameBytes);
    return {
      versions: [1],
      transports: this.runnableTransports(live),
      capabilities: ["chat/1", DHT_TEXT_CAPABILITY, DHT_FILE_CAPABILITY, ...(GhostlyNode.testNoRatchet() ? [] : [RATCHET_CAPABILITY]), ...(live?.stored.hold?.enabled ? [HOLD_CAPABILITY] : []), "files/2",
        // A session live on a relay moves to a direct path (WISP 100): the contact knocks there at once.
        UPGRADE_CAPABILITY,
        // Edits on the DHT floor too (WISP 403 § Edits): an app from before would show one as a new message.
        ...(GhostlyNode.testNoEdit() ? [] : [EDIT_CAPABILITY]),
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
  private runnableTransports(live: LiveLink | undefined): PairedTransport[] {
    const started = live?.link?.availableTransports ?? [];
    const can = this.transportsHere();
    return [...started, ...TRANSPORTS.filter(t => can.includes(t) && !started.includes(t))];
  }

  /** The layer-1 transports this app can run at all: WebRTC where the page has it, then its native adapters. */
  private transportsHere(): PairedTransport[] {
    return [...(this.contactRtc() ? ["webrtc/1" as const] : []), ...Object.keys(this.nativeFactories) as NativeTransport[]];
  }

  /**
   * Whether chats and group edges run WebRTC: where the page has it, but not while Hide my IP from contacts is on where
   * that WebRTC does not keep to the relay (`webrtcIgnoresRelayOnly`, the CLI). Calls are refused there on their own.
   */
  private contactRtc(): boolean {
    return typeof RTCPeerConnection !== "undefined" && !(this.options.webrtcIgnoresRelayOnly && this.settings.relayOnly === true);
  }

  /** A chat's or group edge's WebRTC connection; none (an offer is neither made nor answered) where `contactRtc` says so. */
  private contactPeerConnection(): RTCPeerConnection {
    if (!this.contactRtc()) throw new Error("No WebRTC for contacts here");
    return new RTCPeerConnection(this.contactRtcConfig());
  }

  /** Something the capability record carries changed here: every chat publishes its record anew if it differs. */
  private capsChanged(linkId?: string): void {
    for (const live of linkId ? [this.links.get(linkId)] : this.links.values()) void live?.caps?.update().catch(() => {});
  }

  /**
   * The contact's capability record changed. While no session is open it is the contact's latest word on its
   * name, on held items and on the ways of paying it takes: a chat that never went live still shows a name,
   * can hold, and can have requests wait for it. An open session's own word stays authoritative.
   */
  private peerCapsChanged(linkId: string, record: CapsRecord): void {
    const live = this.links.get(linkId);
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
      void this.storage.patchLink(linkId, { peerNick: record.name });
    }
    void this.hold.peerSaid(linkId, { peerAllows: record.capabilities.includes(HOLD_CAPABILITY) });
    const methods = (["cashu", "lightning"] as const).filter(m => record.capabilities.includes(`payments-${m}/1`));
    void this.hold.rememberPeerMethods(linkId, methods).catch(() => {});
    if (named) this.contactNamed(linkId);
    else this.chatChanged(linkId);
  }

  /**
   * The native transports this engine runs for its contacts: the host's, Iroh's browser build where it runs in the
   * page, and HyperDHT through a relay where one is set and the host has no HyperDHT of its own. While "Hide my IP from
   * contacts" is on, not the host's own: its endpoints tell a contact this device's addresses (an Iroh descriptor lists
   * them, HyperDHT connects directly); HyperDHT then goes through the relay, as in a browser. Iroh's browser build stays,
   * dialling a contact only on one of the person's own Iroh relays: through the relay the contact names, a contact who
   * runs it would see this device's address.
   */
  private get nativeFactories(): Partial<Record<NativeTransport, (seedB64: string) => Promise<NativeEndpoint>>> {
    return this.nativeFactoriesFor(this.settings.relayOnly === true);
  }
  /** The native transports of this profile's own devices' links: "Hide my IP from contacts" is not about them. */
  private get deviceNativeFactories(): Partial<Record<NativeTransport, (seedB64: string) => Promise<NativeEndpoint>>> {
    return this.nativeFactoriesFor(false);
  }
  private nativeFactoriesFor(relayOnly: boolean): Partial<Record<NativeTransport, (seedB64: string) => Promise<NativeEndpoint>>> {
    const relay = relayOnly || this.relaysHyperdhtNatively ? this.hyperdhtRelay : "";
    return {
      // Loaded only now: a browser that never uses a relay never downloads the HyperDHT client.
      ...(relay ? { "hyperdht/1": async (seedB64: string) => (await import("../platform/hyperdhtRelay")).createRelayedHyperEndpoint(seedB64, relay) } : {}),
      ...(relayOnly ? {} : this.options.nativeTransports),
      // The host's own Iroh on the person's Iroh relays, read when the endpoint starts; on its own defaults without.
      ...(this.ownIrohRelays && !relayOnly ? { "iroh/1": (seedB64: string) => this.options.nativeTransports!["iroh/1"]!(seedB64, this.settings.irohRelays?.length ? { relays: [...this.settings.irohRelays] } : {}) } : {}),
      ...(this.options.irohWeb ? { "iroh/1": (seedB64: string) => createIrohWebEndpoint(seedB64, { relays: this.irohRelays, ...(relayOnly && { ownRelaysOnly: true }),
        ...(this.options.irohPublicRelay && { publicRelay: this.options.irohPublicRelay }) }) } : {}),
    };
  }
  /** The host runs Iroh itself and homes it on the relays it is given (the Desktop). */
  private get ownIrohRelays(): boolean { return !!this.options.nativeIrohRelays && !!this.options.nativeTransports?.["iroh/1"]; }
  private get irohRelays(): string[] {
    if (this.options.irohRelays?.length) return [...this.options.irohRelays];
    return this.settings.irohRelays?.length ? this.settings.irohRelays : [...DEFAULT_IROH_RELAYS];
  }

  /** New Iroh relays: idle endpoints move now; one carrying a chat keeps its relay until that session ends (`moveNative`). */
  private async rehomeIroh(): Promise<void> {
    if (!this.options.irohWeb && !this.ownIrohRelays) return;
    this.deviceLinks?.nativeChanged(["iroh/1"]);
    for (const [linkId, live] of this.links) {
      const link = live.link;
      if (!link?.availableTransports.includes("iroh/1")) continue;
      if (!link.canReleaseEndpoint("iroh/1")) { this.nativeMoved(linkId).add("iroh/1"); continue; }
      await link.releaseEndpoint("iroh/1");
      void this.ensureNativeEndpoints(linkId);
    }
  }

  /**
   * Chats and group links whose listener of a transport is on a relay the person changed or removed, kept while a
   * session ran on it (or a dial or a switch was under way), by link id. Before, it stayed there until the app restarted:
   * its record went on naming the old relay, and a contact dialled it there.
   */
  private readonly movedNative = new Map<string, Set<NativeTransport>>();
  private nativeMoved(linkId: string): Set<NativeTransport> {
    let moved = this.movedNative.get(linkId);
    if (!moved) this.movedNative.set(linkId, moved = new Set());
    return moved;
  }
  /** Each second: those whose session ended let the old relay go, and start again on the new one (none where it was removed). */
  private moveNative(): void {
    for (const [linkId, moved] of this.movedNative) {
      const link = this.links.get(linkId)?.link;
      for (const key of [...moved]) {
        if (!link?.availableTransports.includes(key)) { moved.delete(key); continue; }
        if (!link.canReleaseEndpoint(key)) continue;
        moved.delete(key);
        void link.releaseEndpoint(key).then(() => {
          const live = this.links.get(linkId);
          if (this.shuttingDown || live?.link !== link) return;
          if (key === "iroh/1") { void this.ensureNativeEndpoints(linkId); return; }
          if (live.transportErrors) delete live.transportErrors[key];
          if (this.hyperdhtRelay) void this.ensureNativeEndpoints(linkId);
          this.chatChanged(linkId);
        }, () => {});
      }
      if (!moved.size) this.movedNative.delete(linkId);
    }
  }

  /** The HyperDHT relay a browser reaches the HyperDHT through; empty when none is set. */
  private get hyperdhtRelay(): string { return (this.settings.hyperdhtRelay ?? DEFAULT_HYPERDHT_RELAY).trim(); }
  /** HyperDHT goes through the relay here: the host runs none of its own (the Desktop does). */
  private get relaysHyperdhtNatively(): boolean { return !this.options.nativeTransports?.["hyperdht/1"]; }
  /** HyperDHT goes through the relay for contacts: the host runs none of its own, or "Hide my IP from contacts" is on. */
  private get relaysHyperdht(): boolean { return this.relaysHyperdhtNatively || this.settings.relayOnly === true; }

  /**
   * Whether a chat keeps native listeners: a contact's, the chat on screen, and one this side joined from a `ghostly1`
   * invite that is still pairing. The joiner dials, and without an endpoint of its own an app with no WebRTC (the Linux
   * Desktop) offered nothing the inviter could take: someone who went back to the chat list right after joining waited
   * out the connect (90 s) before the chat went live. An invite of this side's that nobody used yet keeps none.
   */
  private keepsNativeEndpoints(linkId: string, stored: StoredLink): boolean {
    return !!stored.pairedPeerKey || !!stored.peerParticipationKeyZ32 || this.onScreen.has(linkId);
  }

  /**
   * A relayed endpoint went away (the relay restarted, the network dropped): try again in a while, for every
   * chat that keeps native listeners, as opening a chat would.
   */
  private relayRetry: ReturnType<typeof setTimeout> | null = null;
  private retryRelayLater(): void {
    if (!this.relaysHyperdht || !this.hyperdhtRelay || this.relayRetry || this.shuttingDown) return;
    this.relayRetry = setTimeout(() => {
      this.relayRetry = null;
      // The chats whose listener went with the relay connection first (`relayHolds`): they start first in the queue.
      const held = (linkId: string) => this.relayHeld(linkId, Date.now());
      const ids = [...this.links.keys()].sort((a, b) => Number(held(b)) - Number(held(a)));
      for (const linkId of ids) {
        const live = this.links.get(linkId)!;
        if (live.link && live.stored.profile && (!live.stored.group || this.keepsGroupNative(live.stored)) && live.stored.deliveryMode !== "dht" && !live.link.availableTransports.includes("hyperdht/1")
          && this.keepsNativeEndpoints(linkId, live.stored)) void this.ensureNativeEndpoints(linkId);
      }
    }, RELAY_RETRY_MS / 2 + Math.random() * RELAY_RETRY_MS);
  }

  /** Chats whose relayed HyperDHT listener went with the relay connection, by link id: until when they keep first claim on a slot. */
  private readonly relayHolds = new Map<string, number>();
  private relayHeld(linkId: string, now: number): boolean {
    const until = this.relayHolds.get(linkId);
    if (until !== undefined && now >= until) this.relayHolds.delete(linkId);
    return until !== undefined && now < until;
  }

  /** A new relay (or none): chats give up their endpoints on the old one, as soon as none of them carries a session. */
  private async relayChanged(): Promise<void> {
    if (!this.relaysHyperdht) return;
    // A device link moves its HyperDHT to the new relay too (or lets it go), where it runs native endpoints.
    this.deviceLinks?.nativeChanged(["hyperdht/1"]);
    for (const [linkId, live] of this.links) {
      const link = live.link;
      if (!link?.availableTransports.includes("hyperdht/1")) {
        // Its error was the old relay's ("unreachable" and its next step, Settings): not said of the new one, nor of none.
        if (live.transportErrors) delete live.transportErrors["hyperdht/1"];
        if (this.hyperdhtRelay && link && this.keepsNativeEndpoints(linkId, live.stored)) void this.ensureNativeEndpoints(linkId);
        continue;
      }
      if (!link.canReleaseEndpoint("hyperdht/1")) { this.nativeMoved(linkId).add("hyperdht/1"); continue; }
      await link.releaseEndpoint("hyperdht/1");
      if (live.transportErrors) delete live.transportErrors["hyperdht/1"];
      if (this.hyperdhtRelay) void this.ensureNativeEndpoints(linkId);
    }
    this.emitState();
  }

  /**
   * A text going or coming in a 1:1 chat with no live session: the chat is in use, and takes the native listeners it
   * lacks as the chat on screen would (a bot answering its ninth contact has no chat on screen).
   */
  private chatInUse(live: LiveLink): void {
    const link = live.link;
    if (live.stored.group || !link || link.isDataLinkOpen || !this.keepsNativeEndpoints(live.stored.id, live.stored)) return;
    if (Object.keys(this.nativeFactories).every(t => link.availableTransports.includes(t as NativeTransport))) return;
    void this.ensureNativeEndpoints(live.stored.id, true);
  }

  /**
   * Whether the chat goes live only over a native transport: this app has no WebRTC, or its contact has none (its record
   * lists no `webrtc/1`). Not known yet (no record read) counts as only natively, as a chat before its first record must.
   * So does every chat while this device's own attempts say its network blocks direct connections (`directPath`, a VPN
   * that drops UDP): WebRTC carries none there, and a chat with a contact that has WebRTC was left with no listener
   * behind eight chats with contacts that have none, down for as long as the VPN was on.
   */
  private reachedOnlyNatively(live: LiveLink): boolean {
    const theirs = live.stored.capsState?.peer?.transports ?? live.stored.peerTransports;
    return !this.contactRtc() || !theirs || !theirs.includes("webrtc/1") || this.directPath.blocked;
  }

  /**
   * When a chat or a group (for one of its edges) was last in use, for handing native listeners out least recently used
   * first: now while on screen, else the later of when it was last on screen and its newest message.
   */
  private lastUsed(live: LiveLink, viewOf: (groupId: string) => GroupView | undefined): number {
    const group = live.stored.group, key = group ? `group:${group}` : live.stored.id;
    if (this.onScreen.has(key)) return Date.now();
    return Math.max(this.openedAt.get(key) ?? 0, group ? viewOf(group)?.lastMessageAt ?? 0 : live.lastMessageAt);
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
  private groupEdgesByRank(groupId: string, view: GroupView | undefined): LiveLink[] {
    const native = Object.keys(this.nativeFactories) as NativeTransport[], now = Date.now();
    const mesh = this.groups.meshOrder(groupId);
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
    const edges = [...this.links.values()].filter(live => live.stored.group === groupId && !live.stored.groupEntry && live.link && this.keepsGroupNative(live.stored));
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
  private chosenByPeer(live: LiveLink, key?: NativeTransport): boolean {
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
  private readonly anchorPassedOver = new Map<string, number>();
  private anchorPassed(live: LiveLink, now: number): boolean {
    return now - (this.anchorPassedOver.get(live.stored.id) ?? -Infinity) < GROUP_ANCHOR_PASSED_MS;
  }
  private anchorCheckAt = 0;

  /**
   * A group's edge whose native listener has been up `GROUP_ANCHOR_ANSWER_MS` with no session, and whose member is there
   * and says in its packet it holds none for it: nobody answers it. Not one whose member is away: no other edge would
   * be answered either, and the one passed over gave its listener up and asked for none again once its member came
   * back, whose texts then came only through another member (a hub with no WebRTC, 2026-10-20); nor did passing stop
   * while every member was away, a listener moving from edge to edge every few minutes for nothing.
   */
  private unanswered(live: LiveLink, now: number): boolean {
    const link = live.link;
    if (!link || link.isDataLinkOpen || !live.presence.online) return false;
    const up = (Object.keys(this.nativeFactories) as NativeTransport[]).filter(t => link.availableTransports.includes(t)).map(t => live.nativeUpAt?.[t] ?? now);
    if (!up.length || now - Math.min(...up) < GROUP_ANCHOR_ANSWER_MS) return false;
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
  private groupAnchorsAnswered(): void {
    const native = Object.keys(this.nativeFactories) as NativeTransport[], now = Date.now();
    if (!native.length || now < this.anchorCheckAt) return;
    this.anchorCheckAt = now + GROUP_ANCHOR_CHECK_MS;
    const groups = new Set<string>();
    for (const live of this.links.values()) {
      const group = live.stored.group;
      if (group && !live.stored.groupEntry && live.link && !this.onScreen.has(`group:${group}`) && this.keepsGroupNative(live.stored)) groups.add(group);
    }
    if (!groups.size) return;
    for (const groupId of groups) {
      const edges = this.groupEdgesByRank(groupId, this.groups.view(groupId));
      if (!edges.length || edges.some(live => live.link!.isDataLinkOpen)) continue;
      const [anchor, next] = edges;
      if (next && !this.anchorPassed(next, now) && this.unanswered(anchor, now)) {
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
        void this.ensureNativeEndpoints(id);
      }
    }
  }

  /** The edge passed over gives its listeners up (its member holds none for it), and the next one takes one now. */
  private async passAnchor(passed: LiveLink, nextId: string): Promise<void> {
    const link = passed.link;
    for (const key of Object.keys(this.nativeFactories) as NativeTransport[]) {
      if (!link || !link.availableTransports.includes(key) || !link.canReleaseEndpoint(key)) continue;
      await link.releaseEndpoint(key).catch(() => {});
    }
    if (this.shuttingDown) return;
    this.groupNativeWaiting.add(nextId);
    await this.ensureNativeEndpoints(nextId);
  }

  /** A group opened on screen: its edges with no native listener take one as a chat on screen does, the one it keeps first. */
  private groupOnScreen(groupId: string): void {
    const native = Object.keys(this.nativeFactories) as NativeTransport[];
    for (const live of this.groupEdgesByRank(groupId, this.groups.view(groupId))) {
      if (native.every(t => live.link!.availableTransports.includes(t))) continue;
      void this.ensureNativeEndpoints(live.stored.id);
    }
  }

  /**
   * `inUse`: a text is going or coming in the chat now, which counts as the chat on screen does for taking a listener.
   * `only`: what it answers on is that transport's start alone (each still starts); otherwise every one's.
   */
  private ensureNativeEndpoints(linkId: string, inUse = false, only?: NativeTransport): Promise<void> {
    const expected = this.links.get(linkId)?.link;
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
      const live = this.links.get(linkId), link = live?.link;
      if (this.shuttingDown || !live || !link || link !== expected) return;
      // A group's link with no native endpoint because none was free: its member's row says so, and it is tried
      // again as slots free up (`retryNative`).
      const group = !!live.stored.group;
      if (group && this.keepsGroupNative(live.stored)) {
        const waiting = full.includes("no-slot") && !link.availableTransports.some(t => t !== "webrtc/1");
        if (waiting) this.groupNativeWaiting.add(linkId); else this.groupNativeWaiting.delete(linkId);
      }
      // A chat or a group's link whose listener failed to start (Iroh's relay out of reach while the network was down)
      // tries again later. Started once, it stayed without it for as long as the app ran, unless its chat was opened
      // on screen: a CLI daemon's chats never were, and a contact with no WebRTC could not dial them any more.
      if ((group ? this.keepsGroupNative(live.stored) : this.keepsNativeEndpoints(linkId, live.stored)) && full.includes("failed")) {
        // One whose listener went with the relay connection tries every few seconds while it keeps its claim: the relay
        // lets its key go any time within that.
        const wait = this.relayHeld(linkId, Date.now()) ? RELAY_HOLD_RETRY_MS
          : Math.min(Math.max(NATIVE_RETRY_MS, (this.nativeFailed.get(linkId)?.wait ?? 0) * 2), NATIVE_FAILED_MAX_MS);
        this.nativeFailed.set(linkId, { at: Date.now() + wait, wait });
      } else this.nativeFailed.delete(linkId);
      this.chatChanged(linkId);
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
  private nativeTurn(key: NativeTransport, linkId: string, inUse: boolean): Promise<void> {
    let lane = this.nativeTurns.get(key);
    if (!lane) this.nativeTurns.set(key, lane = { busy: false, waiting: [] });
    const turn = new Promise<void>(go => lane.waiting.push({ linkId, inUse, go }));
    this.nextNativeTurn(key);
    return turn;
  }
  /** `ended`: the start under way ended. The next one waiting starts: the first in use, or else the first asked. */
  private nextNativeTurn(key: NativeTransport, ended = false): void {
    const lane = this.nativeTurns.get(key);
    if (!lane) return;
    if (ended) lane.busy = false;
    if (lane.busy || !lane.waiting.length) return;
    const onScreen = (linkId: string) => {
      const stored = this.links.get(linkId)?.stored;
      return !!stored && this.onScreen.has(stored.group ? `group:${stored.group}` : stored.id);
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
  private nativeSlots(key: NativeTransport): number {
    if (key !== "iroh/1" || !this.options.irohWeb) return NATIVE_SLOTS;
    return onPublicIrohRelay(this.irohRelays) ? IROH_WEB_SLOTS : IROH_WEB_OWN_RELAY_SLOTS;
  }
  /** Of those, the most 1:1 chats hold: eight, or half of them where there are more. */
  private chatNativeSlots(key: NativeTransport): number {
    return Math.max(NATIVE_SLOTS, this.nativeSlots(key) / 2);
  }
  /** Of those, what its groups' links may hold, all groups together. */
  private groupNativeSlots(key: NativeTransport): number {
    return this.nativeSlots(key) - CHAT_NATIVE_SLOTS;
  }
  /**
   * The links its groups may have on an app with no WebRTC (`peerRoom`): the transport's listeners that 1:1 chats do
   * not hold, and what is kept for groups (`groupNativeSlots`) at least. Capped at that alone, a Desktop with no chats
   * opened four edges in a private group of seven, and the two members left out were never reached, even on screen
   * with half its listeners free: an edge of the group on screen takes a free listener, or a held one (WISP 902 § Transports).
   */
  private groupNativeRoom(key: NativeTransport): number {
    let chats = 0;
    for (const live of this.links.values()) if (!live.stored.group && live.link?.availableTransports.includes(key)) chats++;
    return Math.max(this.groupNativeSlots(key), this.nativeSlots(key) - chats);
  }

  /**
   * One transport's listener for one chat, in that transport's queue. "no-slot" when a group's link found no slot free,
   * "failed" when the listener could not start.
   */
  private async startNativeEndpoint(linkId: string, expected: GhostLink | null | undefined, key: NativeTransport,
    factory: (seedB64: string) => Promise<NativeEndpoint>, inUse: boolean): Promise<"no-slot" | "failed" | false> {
    const live = this.links.get(linkId), link = live?.link;
    // Nor a chat whose invite someone else used first: its listener is on the joiner's key every copy derives (`takenFromUs`).
    if (this.shuttingDown || !live?.stored.profile || live.stored.deliveryMode === "dht" || !link || link !== expected || link.takenFromUs) return false;
    // A group's link runs them only where one side has no WebRTC (`keepsGroupNative`).
    const group = !!live.stored.group;
    if (group && !this.keepsGroupNative(live.stored)) return false;
    // Nor one other than the transport chosen for its group (`groupNatives`).
    if (group && !this.groupNatives(live.stored).includes(key)) return false;
    if (link.availableTransports.includes(key)) return false;
    // Nor a HyperDHT listener for a contact who is gone (`releaseGoneListeners`), unless the chat is in use.
    if (key === GONE_TRANSPORT && !inUse && this.contactGone(live, Date.now())) { live.goneListener = true; return false; }
    live.transportErrors ??= {};
    try {
      // The native SDKs each allow eight listeners, Iroh's browser build sixteen (`nativeSlots`). They go to the chats
      // and groups in use, least recently used first out (WISP 902 § Transports).
      const owners = [...this.links.values()].filter(other => other.link?.availableTransports.includes(key));
      const slots = this.nativeSlots(key), groups = owners.filter(other => other.stored.group).length;
      const now = Date.now();
      // Each group's view (newest message, hubs, admins), read once for this decision and only if needed: that one
      // group's, not every group's per edge.
      const views = new Map<string, GroupView | undefined>();
      const viewOf = (groupId: string) => {
        if (!views.has(groupId)) views.set(groupId, this.groups.view(groupId));
        return views.get(groupId);
      };
      const anchors = new Map<string, LiveLink | undefined>();
      const anchorOf = (groupId: string) => {
        if (!anchors.has(groupId)) anchors.set(groupId, this.groupEdgesByRank(groupId, viewOf(groupId))[0]);
        return anchors.get(groupId);
      };
      const onScreen = (other: LiveLink) => this.onScreen.has(other.stored.group ? `group:${other.stored.group}` : other.stored.id);
      const used = (other: LiveLink) => this.lastUsed(other, viewOf);
      // A group's edge past the one its group keeps while it is not on screen (`groupEdgesByRank`), and not one its
      // member keeps (`chosenByPeer`): that one this side answers as its own, past its own edges of other groups.
      const extra = (other: LiveLink) => !!other.stored.group && !other.stored.groupEntry && !onScreen(other) && anchorOf(other.stored.group) !== other
        && !this.chosenByPeer(other, key);
      const full = owners.length >= slots, entry = !!live.stored.groupEntry;
      // The slots of chats whose listener went with the relay connection stay theirs for a while (`relayHolds`): another
      // chat takes a free one only past them, unless it is in use, which may take a held one anyway.
      const claiming = key === "hyperdht/1" && this.relayHeld(linkId, now);
      const reserved = key !== "hyperdht/1" || inUse || this.onScreen.has(linkId) ? 0 : [...this.relayHolds.keys()].filter(id => {
        const other = this.links.get(id)?.link;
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
        const paired = !group && live.pairedAt !== undefined && now - live.pairedAt < PAIRED_TAKES_MS ? live.pairedAt : undefined;
        const taking = group || this.onScreen.has(linkId) || inUse || paired !== undefined;
        const mine = taking && (inUse || onScreen(live)) ? now : Math.max(paired ?? 0, used(live));
        // First a group's edge past its group's one that carries no session, any chat taking it: the group stays
        // reachable through the one it keeps (mesh catch-up), and the edge waits for another.
        const groupVictim = !full ? undefined : owners.filter(other => other !== live && extra(other) && other.link?.canReleaseEndpoint(key))
          .sort((a, b) => (a.link?.isDataLinkOpen ? 1 : 0) - (b.link?.isDataLinkOpen ? 1 : 0) || used(a) - used(b))[0];
        // Then, for one that may take, from the chat or group unused longest, once that is NATIVE_HOLD_MS and longer
        // than the one taking: not on screen, no text in it, nor its listener taken moments ago. Two used within that
        // time never take each other's (no ping-pong); one that lost its listener takes one again once it is in use.
        // Past the chats' eight of Iroh's sixteen in a browser, only a chat's helps.
        const quiet = (other: LiveLink) => other !== live && (full || !other.stored.group) && !other.stored.groupEntry && !onScreen(other)
          && now - (other.nativeTakenAt?.[key] ?? 0) >= NATIVE_HOLD_MS && used(other) <= now - NATIVE_HOLD_MS && used(other) < mine;
        // One that carries no session first.
        const victim = groupVictim ?? (taking ? owners.filter(other => quiet(other) && other.link?.canReleaseEndpoint(key))
          .sort((a, b) => used(a) - used(b))[0] : undefined);
        // Every one carrying a session: the one unused longest (its session too, NATIVE_HOLD_MS at least), a group's
        // edge past its one first, and never one with a call on or a file moving. Only for a chat that can go live no
        // other way: one whose contact has WebRTC, on an app with WebRTC, ends nobody's session. A group's edge runs
        // a native transport only where it can go live no other way (`keepsGroupNative`).
        const idle = victim || !taking || (!group && !this.reachedOnlyNatively(live)) ? undefined : owners
          .filter(other => quiet(other) && !this.fileDesk.moving(other.stored.id) && other.link?.canYieldEndpoint(key, NATIVE_HOLD_MS))
          .sort((a, b) => Number(extra(b)) - Number(extra(a)) || Math.max(used(a), a.link!.lastActivityAt) - Math.max(used(b), b.link!.lastActivityAt))[0];
        const idleFor = idle ? now - idle.link!.lastActivityAt : 0;
        if (idle && await idle.link!.yieldEndpoint(key, NATIVE_HOLD_MS)) {
          traceLink(live.myPubKeyZ32, "native-take", { transport: key, idle: idleFor, active: this.onScreen.has(linkId), group });
          idle.transportErrors ??= {};
          idle.transportErrors[key] = "Listener given to a chat in use: this one was quiet. Open this chat to take one back; your messages and transport identity are saved.";
          if (idle.stored.group) this.groupNativeWaiting.add(idle.stored.id);
          this.chatChanged(idle.stored.id);
        } else if (!victim) {
          traceLink(live.myPubKeyZ32, "native-no-slot", { transport: key, active: this.onScreen.has(linkId), group });
          if (group) return "no-slot";
          // Only waiting to get back the listener that went with the relay connection: it tries again in a moment,
          // and keeps saying why it went (the relay's answer), not that the slots are in use.
          if (claiming) return "failed";
          // Each busy for now (dialling, switching, carrying a session): the chat on screen asks again in a moment.
          if (this.onScreen.has(linkId)) this.retryActiveSlot(linkId);
          throw new Error("All native connection slots are in use. This chat takes one once a chat live over one has been quiet for 2 minutes. Disconnect a native connection in another chat to free one now.");
        } else {
          await victim.link!.releaseEndpoint(key);
          victim.transportErrors ??= {};
          victim.transportErrors[key] = "Listener released for another chat. Open this chat to restore it; your messages and transport identity are saved.";
          if (victim.stored.group) this.groupNativeWaiting.add(victim.stored.id);
          this.chatChanged(victim.stored.id);
        }
        // Not taken straight back (no ping-pong).
        live.nativeTakenAt = { ...live.nativeTakenAt, [key]: Date.now() };
      }
      if (this.shuttingDown || live.link !== link) return false;
      const stored = live.stored.transportSeeds?.[key];
      const seed = stored ?? createIdentity().seedB64;
      // Kept before anything is awaited: another transport's listener for this chat starts beside this one, and
      // each must write the seeds the other already drew. One already stored is not written again: with Iroh's relay
      // out of reach, the failed starts' retries wrote a chat's row back unchanged every 10 s (bug hunt, 2026-11-08).
      if (!stored) {
        const transportSeeds = { ...live.stored.transportSeeds, [key]: seed };
        live.stored = { ...live.stored, transportSeeds };
        await this.storage.patchLink(linkId, { transportSeeds });
      }
      // A stop does not wait for a listener still starting (HyperDHT takes seconds to listen on a busy machine, and a
      // daemon stopped soon after it started waited 3 to 5 s for it): it is closed once it is up, its seed already saved.
      const starting = factory(seed);
      const endpoint = await Promise.race([starting, this.stopping]);
      if (!endpoint) { void starting.then((late) => late.close(), () => {}); return false; }
      if (this.shuttingDown || live.stored.deliveryMode === "dht" || live.link !== link || !this.links.has(linkId) || link.takenFromUs) { await endpoint.close(); return false; }
      link.registerEndpoint(endpoint);
      this.relayHolds.delete(linkId);
      // A relayed listener that goes with the relay connection (not one let go here, whose close says nothing): the chat
      // keeps first claim on a slot while the relay may still hold its key on the old connection.
      if (key === "hyperdht/1" && this.relaysHyperdht) {
        const gone = endpoint.onUnavailable;
        endpoint.onUnavailable = () => {
          if (this.links.get(linkId)?.link === link) this.relayHolds.set(linkId, Date.now() + RELAY_HOLD_MS);
          gone?.();
        };
      }
      // Back after it was let go for a contact who was gone: the contact is dialled now (`knockOnReturn`).
      if (key === GONE_TRANSPORT && live.goneListener) { live.goneListener = false; link.knockOnReturn(key); }
      if (group) live.nativeUpAt = { ...live.nativeUpAt, [key]: Date.now() };
      delete live.transportErrors[key];
      // The record says how to dial it, so a contact whose WebRTC never connects can try it (WISP 03).
      this.capsChanged(linkId);
      // Told now: the chat need not wait for a slower transport's listener to say it runs this one.
      this.chatChanged(linkId);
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
  private nativeStartOrder(linkIds: string[]): string[] {
    const isChat = (id: string) => { const stored = this.links.get(id)?.stored; return !!stored && !stored.group; };
    const rtc = this.contactRtc();
    const rank = new Map(linkIds.filter(isChat).map(id => {
      const live = this.links.get(id)!;
      const theirs = live.stored.capsState?.peer?.transports ?? live.stored.peerTransports;
      return [id, { recent: Math.max(live.lastMessageAt, this.transportLogOf(live)?.lastLiveAt ?? 0),
        nativeOnly: rtc && !!theirs && !theirs.includes("webrtc/1") }] as const;
    }));
    const chats = [...rank.keys()].sort((a, b) => {
      const x = rank.get(a)!, y = rank.get(b)!;
      return Number(y.nativeOnly) - Number(x.nativeOnly) || y.recent - x.recent || (a < b ? -1 : a > b ? 1 : 0);
    });
    chats.forEach((id, place) => traceLink(this.links.get(id)!.myPubKeyZ32, "native-order", { place, ...rank.get(id) }));
    return [...chats, ...linkIds.filter(id => !rank.has(id))];
  }

  /**
   * A chat started as "live when this app last ran" (it resumes, and knocks): if this run is not live in it within
   * `RESUME_SPENT_MS`, its history says that stretch is over, so the next start does not resume it again.
   */
  private readonly resumeTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private watchResume(linkId: string, link: GhostLink): void {
    const before = this.resumeTimers.get(linkId);
    if (before) clearTimeout(before);
    this.resumeTimers.set(linkId, setTimeout(() => {
      this.resumeTimers.delete(linkId);
      const live = this.links.get(linkId);
      // Only this link's window: one stopped since (the network went and came back) left the chat waiting its turn
      // again, and taking it out of the line then left it never started, offline until opened or written to.
      if (!live || live.link !== link) return;
      // Its window is over, live or not: the next chat in line takes its turn.
      this.resumeTurns.finished(linkId);
      const log = this.transportLogOf(live);
      if (this.shuttingDown || !log) return;
      if (!log.notBackAfterRestart(Date.now())) return;
      traceLink(live.myPubKeyZ32, "resume-spent", {});
      this.saveTransportLog(live, log);
    }, RESUME_SPENT_MS));
  }

  /** The chats back after a restart, resuming a few at a time (`RESUMES_AT_ONCE`). */
  private resumeLine?: ResumeTurns;
  private get resumeTurns(): ResumeTurns {
    return this.resumeLine ??= new ResumeTurns(this.options.resumesAtOnce ?? RESUMES_AT_ONCE, (linkId) => {
      const live = this.links.get(linkId);
      if (!live || live.link || !this.networkOn || this.shuttingDown) return false;
      this.startLink(linkId);
      return !!live.link;
    });
  }
  /** A chat that resumes when it starts: it was live when this app last ran (`resumeHere`). */
  private resumesAtStart(live: LiveLink): { resume?: PairedTransport; floor?: number } {
    const { stored } = live;
    return stored.pairedPeerKey && stored.deliveryMode !== "dht" && !stored.group
      ? resumeHere(this.transportLogOf(live), this.transportsHere(), stored.peerTransports ?? live.caps?.peer?.transports) : {};
  }

  /** The chat on screen found every native slot busy: it tries again in a moment, while it stays on screen. */
  private activeSlotRetry: ReturnType<typeof setTimeout> | null = null;
  private retryActiveSlot(linkId: string): void {
    if (this.activeSlotRetry) clearTimeout(this.activeSlotRetry);
    if (this.shuttingDown) return;
    this.activeSlotRetry = setTimeout(() => {
      this.activeSlotRetry = null;
      if (this.onScreen.has(linkId) && !this.shuttingDown) void this.ensureNativeEndpoints(linkId);
    }, ACTIVE_SLOT_RETRY_MS);
  }

  /** Group links waiting for a free native slot (`ensureNativeEndpoints`), by link id. */
  private readonly groupNativeWaiting = new Set<string>();
  /**
   * Whether a 1:1 chat's contact is gone: no packet read in this run that says it is online for `NATIVE_GONE_MS` (since
   * the chat started, before the first), and the chat neither live, nor on screen, nor used in that time (a text either
   * way, opened), nor paired in this run and not live yet. Nor while its packet cannot be read (`contactUnread`): the
   * contact may be back and only out of sight. With the Pkarr relays down, a contact back on the HyperDHT dialled a
   * listener let go here, and no read said it was online: the chat stayed offline for the whole outage, both apps up.
   */
  private contactGone(live: LiveLink, now: number): boolean {
    if (live.stored.group || live.presence.online || live.link?.isDataLinkOpen || live.pairedAt !== undefined) return false;
    if (this.contactUnread(live)) return false;
    if (this.onScreen.has(live.stored.id)) return false;
    const seen = Math.max(live.onlineSeenAt ?? 0, this.openedAt.get(live.stored.id) ?? 0, live.lastMessageAt);
    return now - seen >= NATIVE_GONE_MS;
  }
  /** The last read of the contact's packet failed (the Pkarr relays out of reach), as its link says (`onDiscoveryError`). */
  private contactUnread(live: LiveLink): boolean {
    return !!live.discoveryError?.includes("Could not read discovery");
  }
  private goneCheckAt = 0;
  /**
   * Every `NATIVE_GONE_CHECK_MS`, the 1:1 chats whose contact is gone (`contactGone`) let their HyperDHT listener go, as
   * one whose slot another chat takes does (its record then says it runs none). Not one dialling or switching
   * (`canReleaseEndpoint`).
   */
  private releaseGoneListeners(): void {
    const now = Date.now();
    if (!this.nativeFactories[GONE_TRANSPORT] || now < this.goneCheckAt) return;
    this.goneCheckAt = now + NATIVE_GONE_CHECK_MS;
    for (const live of this.links.values()) {
      const link = live.link;
      if (!link || !link.availableTransports.includes(GONE_TRANSPORT) || !this.contactGone(live, now) || !link.canReleaseEndpoint(GONE_TRANSPORT)) continue;
      live.goneListener = true;
      traceLink(live.myPubKeyZ32, "native-gone", { transport: GONE_TRANSPORT, seen: now - (live.onlineSeenAt ?? 0) });
      void link.releaseEndpoint(GONE_TRANSPORT).then(() => this.chatChanged(live.stored.id), () => {});
    }
  }
  /**
   * The contact of a chat whose HyperDHT listener was let go is back (`releaseGoneListeners`): it listens again (and
   * dials the contact once it does, `startNativeEndpoint`).
   */
  private listenAgain(live: LiveLink): void {
    const link = live.link;
    if (this.shuttingDown || !link || link.availableTransports.includes(GONE_TRANSPORT) || !this.keepsNativeEndpoints(live.stored.id, live.stored)) return;
    void this.ensureNativeEndpoints(live.stored.id);
  }

  private groupNativeRetryAt = 0;
  /** Chats and group links whose native listener failed to start, by link id: when each tries again, and how long it waited last. */
  private readonly nativeFailed = new Map<string, { at: number; wait: number }>();
  /** Of those, the ones whose start is queued or under way: a transport's starts go one after another. */
  private readonly nativeRetrying = new Set<string>();
  /**
   * Now and then, the group links that found no free native slot try again: a chat or another group may have let one go.
   * Chats and group links whose listener failed to start try again once their wait is over.
   */
  private retryNative(): void {
    this.groupAnchorsAnswered();
    this.moveNative();
    this.releaseGoneListeners();
    const now = Date.now();
    for (const [linkId, failed] of this.nativeFailed) {
      if (now < failed.at || this.nativeRetrying.has(linkId)) continue;
      if (!this.links.get(linkId)?.link) { this.nativeFailed.delete(linkId); continue; }
      // Not again while this start waits or is under way: with its relay out of reach each start takes 10 s to fail
      // (Iroh's online wait, the HyperDHT relay's open wait), and with 20 chats a start queued again every 15 s kept
      // the queue growing for as long as the relay stayed away.
      failed.at = now + failed.wait;
      this.nativeRetrying.add(linkId);
      void this.ensureNativeEndpoints(linkId).finally(() => this.nativeRetrying.delete(linkId));
    }
    if (!this.groupNativeWaiting.size || Date.now() < this.groupNativeRetryAt) return;
    this.groupNativeRetryAt = Date.now() + NATIVE_RETRY_MS;
    for (const linkId of [...this.groupNativeWaiting]) {
      if (!this.links.get(linkId)?.link) { this.groupNativeWaiting.delete(linkId); continue; }
      void this.ensureNativeEndpoints(linkId);
    }
  }

  /**
   * A group message first stored from a copy a member handed on without its author's whole signature: what the whole
   * copy adds (mentions, a reply, a hop count) joins the stored row; the text and time stay as they were.
   */
  private async completeGroupMessage(message: StoredMessage): Promise<void> {
    if (!(await this.storage.hasMessage(message.linkId, message.id))) return this.storeMessage(message);
    const whole = await this.resolveReply(message);
    // A file it announces (WISP 503) comes only with the whole copy, which also says what the row shows for it.
    const added: Partial<StoredMessage> = { ...(whole.mentions && { mentions: whole.mentions }), ...(whole.mentioned && { mentioned: true }),
      ...(whole.replyTo && { replyTo: whole.replyTo }), ...(whole.forwarded && { forwarded: whole.forwarded }), ...(whole.card && { card: whole.card }), ...(whole.press && { press: whole.press }),
      ...(whole.file && { file: whole.file, text: whole.text }), ...(whole.frame && { frame: whole.frame }) };
    if (!Object.keys(added).length) return;
    // A card belongs to its version: an edit taken meanwhile keeps its own. Its mentions too: the original's are places in
    // a text no longer shown, and would mark the row for an "@" the edit took out.
    const patched = await this.storage.patchMessage(message.linkId, message.id, stored => {
      if (stored.member !== message.member || stored.sender !== message.sender) return null;
      const { card: _card, text: _text, mentions: _mentions, mentioned: _mentioned, ...rest } = added;
      return stored.edit ? rest : added;
    });
    if (!patched) return;
    if (patched.replyTo && patched.replyTo.messageId === undefined) this.trackUnresolvedQuote(patched, true);
    await this.messagesChanged(message.linkId, [message.id]);
    // Its "@" or its file is its group's view alone: a whole copy built every chat's and group's.
    this.historyChanged(message.linkId);
  }

  /**
   * The pages hear what changed in a chat or group: these rows as stored now (one not there any more is deleted), never
   * the whole history. A host that takes whole histories only (no `onMessageChanges`) gets the whole history, as before.
   */
  private async messagesChanged(linkId: string, ids: readonly string[]): Promise<void> {
    this.chatSearch.changed(linkId, ids);
    await this.pinnedRowCame(linkId, ids);
    // The chat list's reaction line quotes its message: an edit of that message changes the quote too, and a delete (here
    // or for everyone) takes the line back to the reaction before it that still stands.
    const reacted = this.reactionNotes.get(linkId);
    if (reacted?.message && ids.includes(reacted.message)) {
      const row = await this.storage.getMessage(linkId, reacted.message);
      if (!row) {
        const before = await this.reactionNoteNow(linkId, reacted);
        if (this.reactionNotes.get(linkId) === reacted) {
          if (before) this.reactionNotes.set(linkId, before);
          else this.reactionNotes.delete(linkId);
          this.historyChanged(linkId);
        }
      } else {
        const fresh = noteAfterChange(reacted, row);
        if (fresh) { this.reactionNotes.set(linkId, fresh); this.historyChanged(linkId); }
      }
    }
    const onChanges = this.events.onMessageChanges;
    if (!onChanges) return this.events.onMessages(linkId, await this.getMessages(linkId));
    const unique = [...new Set(ids)];
    if (!unique.length) return;
    const rows = await Promise.all(unique.map(id => this.storage.getMessage(linkId, id)));
    onChanges.call(this.events, linkId, { messages: rows.filter((row): row is StoredMessage => !!row).map(withoutFrame), deleted: unique.filter((_, i) => !rows[i]) });
  }

  /**
   * At the start, before anything reads a history: received rows an earlier version stored under a time that has not
   * come yet take a place before now (`settleAhead`). One row is read when nothing is ahead, which is every start but
   * the first after the update.
   */
  private async settleHistory(linkId: string): Promise<void> {
    const now = Date.now();
    const newest = (await this.storage.getMessagePage(linkId, { limit: 1 })).messages[0];
    if (!newest || newest.timestamp <= now) return;
    for (const row of settleAhead(await this.storage.getMessages(linkId), now)) await this.storage.putMessage(row);
  }

  /**
   * A new row with its place in its history. A received row takes it here and now, past the last place given in its
   * chat: the time its sender says is kept beside it (`sentAt`) and shown, and orders nothing (WISP 400, requirement
   * 10). A sender's clock ahead or behind then moves no message past another, and what I send next goes below what I
   * just received. A row of mine keeps its own time; one placed already (it has `sentAt`) is left as it is. A line
   * of a group's history (a membership change, a rename) is not a message: it stays at its commit's time, but never
   * ahead of this clock nor above a row placed here since the app started. The admin's clock picks that time: two
   * minutes ahead, "X joined" sat under everything said in the next two minutes; behind, it went above what the
   * members had just read. Read late with nothing newer here (a member back after a while), it keeps its moment, and
   * `heardAt` says when it came here.
   * `place`: a received row's place given already (`placeAbove`): it takes it, and the next row still goes past the last.
   */
  private placed(message: StoredMessage, place?: number): StoredMessage {
    const now = Date.now(), last = this.placedAt.get(message.linkId) ?? 0;
    if (message.event) {
      if (message.sender !== "peer") return message;
      const timestamp = Math.max(Math.min(receivedTimestamp(message.timestamp, now), now), last + 1);
      this.placedAt.set(message.linkId, timestamp);
      return { ...message, timestamp, heardAt: now };
    }
    if (message.sender === "peer" && message.sentAt === undefined) {
      const sentAt = claimedTime(message.timestamp);
      message = { ...message, timestamp: place ?? arrivalKey(now, last), ...(sentAt !== undefined && { sentAt }) };
      if (place === undefined) this.placedAt.set(message.linkId, message.timestamp);
    }
    // Mine count too, up to now: a message that comes in the millisecond I sent one goes below it.
    else this.placedAt.set(message.linkId, Math.max(last, Math.min(message.timestamp, now)));
    return message;
  }

  /**
   * These rows, in this order, placed again below everything in their history, as if they came now: a group member's
   * messages that came above an older one of theirs (WISP 400, requirement 10), and the lines that came after them. The
   * places are taken before anything is awaited, so a row that comes meanwhile goes below them. Each still shows the
   * time it showed. All of them in one write: one disk sync, not one a row.
   */
  private async placeAgain(linkId: string, ids: readonly string[]): Promise<void> {
    const places = new Map(ids.map(id => {
      const timestamp = arrivalKey(Date.now(), this.placedAt.get(linkId));
      this.placedAt.set(linkId, timestamp);
      return [id, timestamp];
    }));
    const moved = await this.storage.patchMessages(linkId, [...places.keys()], m => ({ timestamp: places.get(m.id)!, sentAt: shownTime(m) }));
    if (moved.length) await this.messagesChanged(linkId, moved.map(m => m.id));
  }

  /**
   * A place just above this row of its history, below the one before it: where a group member's message that comes
   * after a later one of theirs is stored, so nothing has to move once the rest comes (WISP 400, requirement 10). At
   * most `AUTHOR_ORDER_ROOM` below the row, so the next older page finds room above it too; none when the two rows are
   * less than two milliseconds apart (it goes at the end, and is placed again).
   */
  private async placeAbove(linkId: string, id: string): Promise<number | undefined> {
    const row = await this.storage.getMessage(linkId, id);
    if (!row) return undefined;
    const before = (await this.storage.getMessagePage(linkId, { limit: 1, before: { timestamp: row.timestamp, id: row.id } })).messages[0];
    const floor = before?.timestamp ?? -Infinity;
    return row.timestamp - floor < 2 ? undefined : Math.max(floor + 1, row.timestamp - AUTHOR_ORDER_ROOM);
  }

  private async storeMessage(message: StoredMessage): Promise<void> { await this.storeNewMessage(message); }

  /**
   * Whether this row is the contact's first in a 1:1 chat in the joined line's words, the only one of theirs that may be
   * drawn as that line (`StoredMessage.joinLine`). Not their first row: they say it once the chat first goes live (WISP
   * 1100), and what they wrote before that may come first. False at once for any later row in those words: the chat is
   * marked (`peerSpoke`) as the first one comes, before anything is awaited, so of two stored together only the first
   * is. A chat not marked yet is looked at once, for rows of the contact's this engine did not see come (a history
   * brought in while it runs).
   */
  private firstContactRow(live: LiveLink, message: StoredMessage): Promise<boolean> | false {
    const { stored } = live;
    if (stored.group || message.linkId !== stored.id || message.linkId.startsWith("group:") || !contactJoinRow(message)) return false;
    if (stored.peerSpoke || this.contactSpoke.has(live)) return false;
    this.contactSpoke.add(live);
    live.stored = { ...stored, peerSpoke: true };
    const marked = this.storage.patchLink(stored.id, { peerSpoke: true }).catch(() => {});
    // One in those words deleted here marked the chat as it went (`forgetMessage`); any other row of theirs counts not.
    return Promise.all([contactJoinRowStored(this.storage, stored.id, message.id), marked]).then(([had]) => !had, () => false);
  }

  /**
   * A chat stored before `peerSpoke` was kept, as the engine starts: the contact's oldest row left there in the joined
   * line's words is that line (as it was drawn before), and no later row of theirs is. Done once: the chat is marked.
   * When `more` is true (older history precedes `messages`), walks oldest-first via `getMessagePageAfter`.
   */
  private async settleJoinLine(stored: StoredLink, messages: StoredMessage[], more = false): Promise<StoredLink> {
    if (stored.peerSpoke || stored.group) return stored;
    let first: StoredMessage | undefined;
    if (!more) {
      const at = messages.findIndex(contactJoinRow);
      if (at >= 0) first = messages[at];
    } else {
      for (let after: { timestamp: number; id?: string } = { timestamp: -Infinity }; ;) {
        const page = await this.storage.getMessagePageAfter(stored.id, { limit: 64, after });
        first = page.messages.find(contactJoinRow);
        const last = page.messages[page.messages.length - 1];
        if (first || !page.more || !last) break;
        after = { timestamp: last.timestamp, id: last.id };
      }
    }
    if (!first) return stored;
    if (!first.joinLine) {
      await this.storage.patchMessage(stored.id, first.id, () => ({ joinLine: true }));
      const inWindow = messages.findIndex(m => m.id === first!.id);
      if (inWindow >= 0) messages[inWindow] = { ...messages[inWindow]!, joinLine: true };
    }
    await this.storage.patchLink(stored.id, { peerSpoke: true });
    return { ...stored, peerSpoke: true };
  }

  /**
   * Stores a message; false when it was there already (or deleted here): nothing new came. `straight`: a group's,
   * straight from its author (`clockSample`). `place`: as `placed`.
   */
  private async storeNewMessage(message: StoredMessage, straight = false, place?: number): Promise<boolean> {
    // The ids of a refused payment's line are the app's own (`shared/refusals.ts`): a row of the contact's under one is a
    // frame that named it, never that line, which comes with the values no frame carries (`notice`).
    if (message.sender === "peer" && !message.notice && isRefusalId(message.id)) return false;
    // A payment with a member lands in the group's history, from that member, under an id of the edge's own.
    const edge = this.links.get(message.linkId)?.stored;
    if (edge?.group && edge.groupPeer && !edge.groupEntry)
      message = { ...message, linkId: `group:${edge.group}`, id: `${edge.id}:${message.id}`, ...(message.sender === "peer" ? { member: edge.groupPeer } : {}) };
    // …and one with a member of a community, which has no edge: its link through the group names them.
    const pay = parsePayLink(message.linkId);
    if (pay?.member) message = { ...message, linkId: `group:${pay.groupId}`, id: `${message.linkId}:${message.id}`, ...(message.sender === "peer" ? { member: pay.member } : {}) };
    // Its place, in the order rows come (before anything is awaited).
    message = this.placed(message, place);
    const live = this.links.get(message.linkId);
    // A blocked contact's: dropped with nothing shown, counted or notified; the chat keeps what it had.
    if (message.sender === "peer" && this.blockedChat(live?.stored)) return false;
    // A chat deleted in this run takes no row again: none would ever be shown, nor deleted with it. Nor does one deleted
    // while this store is under way (its reply looked for, its row written), even when the same invite was joined again
    // meanwhile under the same id: checked after every wait below (`kept`).
    const deletes = this.removedChats.get(message.linkId);
    if (!live && deletes !== undefined) return false;
    const chat = message.linkId, id = message.id;
    // The peer republishes what it sent for a few minutes: what was deleted here stays deleted. So does one deleted
    // while it is being stored: a removal that came meanwhile (live, while this came from the hold or the DHT) found
    // no row to take and was confirmed, so it never comes again. A member's message its author deleted for everyone,
    // coming again with a catch-up or handed on, or deleted while it is being stored: it stays gone. So is a contact's
    // that is blocked while it is being stored.
    const group = chat.startsWith("group:") ? chat.slice("group:".length) : undefined, theirs = message.sender === "peer";
    const kept = () => this.removedChats.get(chat) === deletes && !live?.stored.deletedIds?.includes(id) && !(group && this.groups.isRemoved(group, id))
      && !(theirs && this.blockedChat(live?.stored));
    if (!kept()) return false;
    // Whether it may be the chat's joined line, decided before anything is awaited: rows are taken in the order they come.
    const first = live ? this.firstContactRow(live, message) : false;
    // A paired contact knows my wire ids, and what names one (a pin, a quote, a reaction) looks for their row first: a
    // text of theirs under one is never stored, as a removal naming one does nothing (`namesMine`). Files: by their offer
    // (`FileDesk.weigh`), the hold (`receiveFile`) and the DHT floor (`fileAnnounced`).
    const mine = live?.stored.profile && !live.stored.group && message.sender === "peer" && !message.file && message.id.startsWith("peer_")
      ? this.namesMine(chat, message.id.slice("peer_".length)).catch(() => false) : false;
    // A reply's original, looked for in this chat only: one named from elsewhere is simply not found here.
    message = await this.resolveReply(message);
    if (await mine) return false;
    if (first && isJoinNotice(message.text) && await first) message = { ...message, joinLine: true };
    // Its details begin here: the path a received message came over, or the one a payment goes over right now.
    if (message.sender === "peer" && live && !message.details?.received) message = { ...message, details: { ...message.details, received: { at: Date.now(), ...pathSnapshot(live, message.via) } } };
    else if (message.sender === "me" && message.paymentId && !message.delivery && live && !message.details?.sends) {
      const at = Date.now();
      message = { ...message, details: { ...withSend(message.details, { at, ...pathSnapshot(live, message.via), result: "sent" }), sentAt: at } };
    }
    if (!(await this.addRowWhile(message, kept))) return false;
    this.trackUnresolvedQuote(message, true);
    if (live && !live.stored.group && isOutboxPending(message)) void this.notePendingOutbox(message.linkId, message.id, true).catch(() => {});
    // The line of a payment of mine: ecash sent and not taken yet has its Take it back here now (`sentWithoutLine`).
    if (message.sender === "me" && message.paymentId) this.awaitingSoon();
    // It waits for the live link: `sendWaiting` finds it by its id (a list not read yet reads it from the history).
    if (live && waitsForLive(message)) void live.waitingSends?.then(known => known.add(message.id), () => {});
    // A card held as its text alone: `restoreCards` finds it by its id.
    if (live && cardDue(message)) {
      void live.cardsDue?.then(due => due.add(message.id), () => {});
      if (!live.stored.group) void this.notePendingCardDue(message.linkId, message.id, true).catch(() => {});
    }
    this.clockSample(message, straight);
    const newest = this.newestAt.get(message.linkId);
    if (!message.event) this.newestAt.set(message.linkId, Math.max(newest ?? 0, writtenAt(message, this.clockLeads.get(this.clockOf(message)))));
    if (message.sender === "peer") this.messageFeedback("message", message, newest);
    if (live) live.lastMessageAt = Math.max(live.lastMessageAt, message.timestamp);
    if (live && message.sender === "peer" && message.via === "pkarr") live.pkarrSeenAt = Math.max(live.pkarrSeenAt ?? 0, pkarrSeenAt([message]));
    // An edit that came before its message is shown now, and confirmed.
    const early = message.sender === "peer" && message.id.startsWith("peer_") ? this.editBuffer.take(message.linkId, message.id.slice(5)) : undefined;
    if (early) {
      await this.applyPeerEdit(message.linkId, message, early);
      if (!kept()) return false;
      live?.link?.confirmEdit(early.id, early.e);
    }
    await this.messagesChanged(message.linkId, [message.id]);
    if (!kept()) return false;
    // A chat's message changes that chat's view only; a group's, that group's.
    this.historyChanged(message.linkId);
    // Reactions that came before it are shown now, and a member's edit.
    await this.reactions.stored(message);
    await this.groupEdits.stored(message);
    return true;
  }

  /**
   * Writes a new message's row while `kept` says its chat is still the one its store began for, checked right before
   * the write and again once it is done: a chat deleted while the row was being written loses it again, as the
   * chat's other rows went (`db.deleteLink`). False when it was there already, or its chat went.
   */
  private async addRowWhile(message: StoredMessage, kept: () => boolean): Promise<boolean> {
    if (!kept()) return false;
    if (!(await this.storage.addMessage(message))) return false;
    if (kept()) return true;
    await this.storage.deleteMessage(message.linkId, message.id).catch(() => {});
    return false;
  }

  private servicesChanged(): void {
    // Stopped, removed or unshared: the answers still on their way to that contact are not sent.
    for (const [key, grant] of this.serviceGrants) {
      const service = this.services.find((s) => s.id === grant.serviceId);
      if (service && mayReach(service, grant.peerPubKeyZ32)) continue;
      this.serviceGrants.delete(key);
      grant.revoke.abort();
    }
    for (const live of this.links.values()) void live.link?.refreshServices();
    this.metaChanged();
  }

  private viewOf(live: LiveLink): LinkView {
    const { stored, presence } = live;
    return {
      id: stored.id,
      identities: this.identities.linkView(stored.id, live.link?.identitySupport ?? false),
      nostr: this.nostrSocial.linkView(stored.id),
      profile: stored.profile,
      pairing: live.pairing,
      pairingProgress: live.pairingProgress ?? live.link?.pairingProgress,
      discoveryError: live.discoveryError,
      peerVerified: !!stored.pairedPeerKey && (stored.peerTrust ? stored.peerTrust.verifiedKey === stored.pairedPeerKey : true),
      capabilities: this.capabilitiesOf(live),
      peerFileRoom: stored.profile ? this.fileDesk.status(stored.id).peerRoom : undefined,
      hold: this.hold.view(stored.id),
      paymentMethods: Object.fromEntries(PAYMENT_METHODS.map(m => [m, stored.paymentMethods?.[m] !== false])) as Record<PaymentMethodName, boolean>,
      paymentNetworks: Object.fromEntries(PAYMENT_METHODS.map(m => [m, WALLET_NETWORKS.filter((n) => this.acceptsNetwork(stored, m, n))])) as Record<PaymentMethodName, WalletNetwork[]>,
      groups: live.link?.groupsSupport ?? false,
      sessionOffers: stored.profile ? live.link?.sessionOffers : undefined,
      // A blocked contact's answer is dropped (`onCallSignal`): a call placed would ring its app and never connect.
      callsUnavailable: !stored.profile ? undefined : this.blockedChat(stored) ? "You blocked this contact. Unblock them to call" : live.link ? live.link.callsUnavailable : "Calls need a live connection",
      // A blocked contact's typing, presence and status show nothing either (whether its app is reachable still does:
      // that is this side's connection).
      ...(stored.profile && !stored.group && live.link?.peerTyping && !this.blockedChat(stored) ? typingView(live.link.peerTypingActivity) : {}),
      ...(stored.profile && !stored.group && live.link?.peerStatus?.presence && !this.blockedChat(stored) ? { peerPresence: live.link.peerStatus.presence } : {}),
      ...(stored.profile && !stored.group && live.link?.peerStatus?.status && !this.blockedChat(stored) ? { peerStatus: live.link.peerStatus.status } : {}),
      ...(stored.profile && !stored.group && { wakeToken: this.settings.wake ? stored.wakeToken : undefined, peerWakes: !!stored.peerWake, ...(stored.wakeMuted && { wakeMuted: true }) }),
      ...(this.blockedChat(stored) && { blocked: true as const }),
      ...(this.reactionNotes.has(stored.id) && { lastReaction: this.reactionNotes.get(stored.id) }),
      // The pinned message was deleted for everyone: nothing of it stays, its pin neither, as in a group (`Groups.pinned`).
      // The pin is kept as it came, so the same pin said again is no newer; one kept before it was marked, by `removedRefs`.
      ...(stored.pin && { pin: pinView(linkPinShown(stored)) }),
      participationKey: participationKeyOf(live),
      peerParticipationKey: stored.pairedPeerKey,
      publicProfiles: EXTERNAL_IDENTITIES_ENABLED ? stored.publicProfiles : undefined,
      profileChoice: EXTERNAL_IDENTITIES_ENABLED ? stored.profileChoice : undefined,
      peerProofSupport: EXTERNAL_IDENTITIES_ENABLED && (live.link?.peerProofSupport ?? false),
      peerProofAdapters: EXTERNAL_IDENTITIES_ENABLED ? live.link?.peerProofAdapters ?? [] : [],
      peerProofs: EXTERNAL_IDENTITIES_ENABLED && stored.peerProofs ? { local: stored.peerProofs.local, remote: stored.peerProofs.remote } : undefined,
      proofError: EXTERNAL_IDENTITIES_ENABLED ? live.proofError : undefined,
      availableTransports: live.link?.availableTransports,
      runnableTransports: live.link ? this.runnableTransports(live) : undefined,
      relayedTransports: live.link?.relayedTransports,
      deliveryMode: live.stored.deliveryMode ?? "stream",
      dhtDelivery: live.link?.dhtDelivery,
      canSendText: (live.link?.canSendText ?? false) || this.holdingFor(live),
      textDelivery: this.holdingFor(live) ? "hold" : live.link?.textDelivery ?? "unavailable",
      transportErrors: live.transportErrors,
      // Automatic: what the app's rule prefers here, so the Fallback switch sends a transport this app has.
      preferredTransport: live.stored.preferredTransport ?? automaticTransport(live.link?.availableTransports ?? [], live.stored.transportFallback ?? true),
      transportFallback: live.stored.transportFallback ?? true,
      transportAutomatic: live.stored.preferredTransport === undefined,
      peerTransports: live.link?.peerAvailableTransports,
      transportWait: live.link?.transportWait,
      liveAttempt: live.link?.liveAttempt,
      liveDialer: live.stored.profile && !live.stored.group ? live.link?.dialer : undefined,
      transportRttMs: live.rttPosted = live.link?.rttMs,
      transportRelayed: live.link?.relayedPath,
      transportLive: live.transportLog?.liveNow(),
      // The whole story only for the chat on screen: every state push carries every link.
      transportLog: this.onScreen.has(stored.id) && stored.profile && !stored.group ? stored.transportLog ?? [] : undefined,
      transportHistory: this.onScreen.has(stored.id) && stored.profile && !stored.group ? stored.transportHistory ?? [] : undefined,
      identityTimeline: this.onScreen.has(stored.id) && stored.profile && !stored.group ? stored.identities?.timeline ?? [] : undefined,
      identitySharedAt: stored.profile && !stored.group ? lastSharedWithMe(stored.identities?.timeline) || undefined : undefined,
      myPubKeyZ32: live.myPubKeyZ32,
      peerPubKeyZ32: stored.peerPubKeyZ32,
      label: stored.label,
      peerNick: stored.peerNick,
      peerAvatar: stored.peerAvatar,
      inviteCode: stored.inviteCode,
      createdAt: stored.createdAt,
      status: live.status,
      dataLink: live.dataLink,
      peerOnline: presence.online,
      peerLastSeenAt: presenceSeenAt(presence),
      // A blocked contact's services are not offered (nor what its presence says of them later).
      peerServices: this.blockedChat(stored) ? null : presence.services,
      lastMessageAt: live.lastMessageAt,
      peerAck: live.peerAck,
      lastSyncAt: live.lastSyncAt,
      // Past its first read a chat that never synced shows no sync under way in the list (`onPoll` says none either).
      poll: live.firstReadDone && !live.lastSyncAt && !this.onScreen.has(stored.id) ? { ...live.poll, polling: false } : live.poll,
    };
  }

  /** What this chat can do right now: on the open session, or held for an away contact (text, files and requests only). */
  private capabilitiesOf(live: LiveLink): NonNullable<LinkView["capabilities"]> {
    const link = live.link;
    if (!this.holdingFor(live)) return { files: !!link && GhostlyNode.takesFiles(link), payments: link?.supportsPayments ?? false,
      calls: link?.supportsCalls ?? false, services: link?.supportsServices ?? false, largeFiles: link?.supportsLargeFiles ?? false,
      methods: Object.fromEntries(PAYMENT_METHODS.map(m => [m, link?.allowsPayment(m) ?? false])) as Record<PaymentMethodName, boolean>,
      ...(link?.peerWalletNetworks?.() ? { networks: link.peerWalletNetworks() } : {}) };
    const held = this.hold.heldPaymentMethods(live.stored.id) ?? [];
    const methods = Object.fromEntries(PAYMENT_METHODS.map(m => [m, held.includes(m) && (link?.paymentEnabled(m) ?? false)])) as Record<PaymentMethodName, boolean>;
    return { files: true, payments: Object.values(methods).some(Boolean), methods, calls: false, services: false };
  }

  /**
   * State changes arrive in bursts; the UI gets one snapshot per tick. `delayMs`: how long this change may wait. One
   * that may not wait as long as the snapshot already due (a new file behind another's progress) brings it forward.
   */
  private emitState(delayMs = 50): void {
    // What changed is not said: every chat's and group's view is built again.
    this.changedChats = null;
    this.groupViews = null;
    this.scheduleState(delayMs);
  }

  /** A change outside every chat's and group's view (wallets, payments, relays, status, settings): every cached view stays. */
  private metaChanged(delayMs = 50): void {
    this.scheduleState(delayMs);
  }

  /** A change that may touch any 1:1 chat's view (a cross-chat identity or profile update): every group's view stays. */
  private allChatsChanged(delayMs = 50): void {
    this.changedChats = null;
    this.scheduleState(delayMs);
  }

  /** A change that may touch any group's view, leaving every 1:1 chat's view as it was. */
  private allGroupsChanged(delayMs = 50): void {
    this.groupViews = null;
    this.scheduleState(delayMs);
  }

  /** A change of one chat's own (its link's word, its name): the next state builds this chat's view again, and reuses the others'. */
  private chatChanged(linkId: string, delayMs = 50): void {
    this.changedChats?.add(linkId);
    const stored = this.links.get(linkId)?.stored;
    if (!stored) this.groupViews = null;
    else if (stored.group) this.changedGroups.add(stored.group);
    this.scheduleState(delayMs);
  }

  /** A change of one group's own (a message, a member typing): the next state builds this group's view again, and keeps the others'. */
  private groupChanged(groupId: string, delayMs = 50): void {
    this.changedGroups.add(groupId);
    this.scheduleState(delayMs);
  }

  /** A change of a chat's own or a group's (`group:<id>`): as `chatChanged` or `groupChanged`. */
  private historyChanged(linkId: string): void {
    if (linkId.startsWith("group:")) this.groupChanged(linkId.slice("group:".length));
    else if (this.links.has(linkId)) this.chatChanged(linkId);
    else this.metaChanged();
  }

  /** A chat's name or its contact's changed: a group's invitation or another group under its id shows it too. */
  private contactNamed(linkId: string): void {
    this.groupViews = null;
    this.chatChanged(linkId);
  }

  private scheduleState(delayMs: number): void {
    // Another device took the turn (WISP 06): the pages show the standby screen, and hear nothing more of this engine.
    if (this.gatedOut) return;
    const due = Date.now() + delayMs;
    if (this.stateTimer) {
      if (due >= this.stateDue) return;
      clearTimeout(this.stateTimer);
    }
    this.stateDue = due;
    this.stateTimer = setTimeout(() => {
      this.stateTimer = null;
      // Asked for just before another device's turn stopped this engine: the pages keep the standby screen.
      if (this.gatedOut) return;
      this.events.onState(this.pushedState());
      this.dropBriefViews();
      // A chat deleted or muted, a token made: the other devices learn which tokens the profile hands out.
      if (this.deviceLinks) this.syncDeviceTokens();
    }, delayMs);
  }

  /**
   * The state now, not after `emitState`'s wait: for what the app must have before what follows it. It builds the views
   * the state waiting would have, and `linkId`'s: each file a contact offers sends one, and building every chat's and
   * group's view for it (`getState`) cost 45 ms at 2,000 chats, and each extension tab a whole copy of every view.
   */
  private flushState(linkId: string): void {
    if (this.stateTimer) { clearTimeout(this.stateTimer); this.stateTimer = null; }
    if (this.gatedOut) return;
    this.changedChats?.add(linkId);
    const stored = this.links.get(linkId)?.stored;
    if (!stored) this.groupViews = null;
    else if (stored.group) this.changedGroups.add(stored.group);
    this.events.onState(this.pushedState());
    this.dropBriefViews();
  }

  /** `id`'s view goes in the next state sent, and then away (`briefViews`). */
  private brief(id: string): void {
    const view = this.transfers.get(id);
    if (view) this.briefViews.set(id, view);
  }

  /** A state went with the brief views: they go, so the next states do not carry them (`briefViews`). */
  private dropBriefViews(): void {
    for (const [id, view] of this.briefViews) if (this.transfers.get(id) === view) this.transfers.delete(id);
    this.briefViews.clear();
  }
}
