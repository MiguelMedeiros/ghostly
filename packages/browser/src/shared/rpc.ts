import type { UsdtCreate } from "../engine/paymentAdapters/usdtWallet";
import type { GroupMention, LnurlSuccessAction, PaymentReview, PaymentTarget, PersonStatus, Presence, StatusCard, TypingKind } from "@ghostly/core";
import type { LnurlView } from "../engine/paymentAdapters/providers/lightningService";
import type { ArkConfig } from "../engine/paymentAdapters/arkade";
import type { ArkCreate } from "../engine/paymentAdapters/arkWallet";
import type { BarkCreate } from "../engine/paymentAdapters/barkWallet";
import type { BarkConfig } from "../engine/paymentAdapters/bark";
import type { FedimintFederationView } from "../engine/paymentAdapters/fedimintWallet";
import type { FederationInfo } from "../engine/paymentAdapters/fedimintSdk";
import type { SparkCreate } from "../engine/paymentAdapters/sparkWallet";
import type { SparkNetwork, WalletNetwork } from "@ghostly/core";
import type { ProfileChoice } from '../profiles/public';
import type { ProofChallenge, ProofEvidence, ProofAdapter } from "@ghostly/core";
import type { LinkParams, LinkPreview, PairedTransport, DeliveryMode } from "@ghostly/core";
import type { CardIndexRow, CashuInspection, CashuOnchainQuoteRequest, CashuOnchainQuoteView, CashuOnchainSwapView, CashuOnchainWithdrawRequest, CompanionPairParams, CompanionStatusView, CompanionSyncResultView, EngineState, GroupP2PCallPresence, GroupP2PCallSignal, GroupP2PCallSignalIn, MessageDetailsView, MessageFile, MessagePage, PendingOnchainSwapView, PublicGraphView, PublicPostImageView, PublicPostsView, SavedMessage, SettingsPatch, StoredMessage, WalletCreate, WalletInstanceView, WalletRemove, WalletTestCoins, WalletType, TestCoinsResult, WakeSubscription } from "./types";
import type { NostrDraft, NostrDraftRequest, NostrLookupRequest, NostrLookupResult, NostrNoteView, NostrPublishResult } from "../nostr/types";
import type { MessageChanges } from "./messageChanges";
import type { GroupCallModerationAct, GroupCallSource, PlsMarketListingFrame, PlsMarketListingType } from "@ghostly/core";
import type { GroupCallModerationResult, GroupCallOccupancyResult } from "../engine/groupCall";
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
} from "../engine/escrowOps";

/** UI → engine calls. The extension carries them over a runtime port, the web app calls the peer in the same page. */
export interface EngineApi {
  usdtCreate(params:UsdtCreate):void;
  usdtUnlock(params:{password:string;network?:WalletNetwork}):void;
  usdtReveal(params:{password?:string;network?:WalletNetwork}):string;
  usdtLock(params?:{network?:WalletNetwork}):void;
  usdtRefresh(params?:{network?:WalletNetwork}):void;
  usdtExportBackup(params:{password:string;network?:WalletNetwork}):string;
  usdtRestoreBackup(params:{text:string;password:string;network?:WalletNetwork}):void;
  arkCreate(params: ArkCreate): void;
  arkUnlock(params: {password:string;network?:WalletNetwork}): void;
  arkLock(params?: {network?:WalletNetwork}): void;
  arkBackup(params: {password?:string;network?:WalletNetwork}): {mnemonic:string;config:ArkConfig};
  arkExportBackup(params:{password:string;network?:WalletNetwork}):string;
  arkRestoreBackup(params:{text:string;password:string;network?:WalletNetwork}):void;
  arkRefresh(params?: {network?:WalletNetwork}): void;
  /** Expired Ark outputs back into the balance; returns the settlement txid. */
  arkRecover(params?: {network?:WalletNetwork}): string;
  barkCreate(params: BarkCreate): void;
  barkBackup(params?: {network?:WalletNetwork}): {mnemonic:string;config:BarkConfig};
  barkExportBackup(params:{password:string;network?:WalletNetwork}):string;
  barkRestoreBackup(params:{text:string;password:string;network?:WalletNetwork}):void;
  barkRefresh(params?: {network?:WalletNetwork}): void;
  /** On-chain coins of the Bark wallet into Ark; returns the board txid. */
  barkBoard(params?: {network?:WalletNetwork}): string;
  /** What an invite code leads to, before joining: the federation's name, guardians, version, network, modules. */
  fedimintPreview(params: { invite: string; network?:WalletNetwork }): FederationInfo;
  fedimintJoin(params: { invite: string; recover?: boolean; network?:WalletNetwork }): FedimintFederationView;
  fedimintLeave(params: { federation: string }): void;
  fedimintRefresh(params?: { network?:WalletNetwork }): void;
  /** Out-of-band notes of that federation, to hand over. They come back by themselves if nobody redeems them in a week. */
  fedimintSpendNotes(params: { federation: string; amount: number; confirmedReal?: boolean }): { notes: string; operation: string };
  fedimintReceiveNotes(params: { notes: string; network?:WalletNetwork }): { federation: string; amount: number };
  fedimintInvoice(params: { federation: string; amount: number; memo?: string }): { invoice: string };
  fedimintTakeBack(params: { federation: string; operation: string }): "canceled" | "taken" | "pending";
  fedimintBackup(params?: { network?:WalletNetwork }): { mnemonic: string; federations: { id: string; name?: string; invite: string }[] };
  fedimintExportBackup(params: { password: string; network?:WalletNetwork }): string;
  fedimintRestoreBackup(params: { text: string; password: string; network?:WalletNetwork }): { joined: number; failed: string[] };
  fedimintRestorePhrase(params: { mnemonic: string; invites: string[]; network?:WalletNetwork }): { joined: number; failed: string[] };
  /** A Spark wallet on the chain named (Mainnet with a Breez API key), or a wallet restored from a phrase. */
  sparkCreate(params: SparkCreate): void;
  sparkBackup(params?: { network?:WalletNetwork }): { mnemonic: string; network: SparkNetwork };
  sparkExportBackup(params: { password: string; network?:WalletNetwork }): string;
  /** `apiKey`: Mainnet's Breez key, not in the file. */
  sparkRestoreBackup(params: { text: string; password: string; apiKey?: string; network?:WalletNetwork }): void;
  sparkRefresh(params?: { network?:WalletNetwork }): void;
  /** A network's Spark wallet becomes its Breez Lightning source too: one seed, one wallet, one balance. */
  sparkUseForLightning(params?: { network?:WalletNetwork }): void;
  /** `network`: the card chosen; a target of the other network is refused before anything is prepared. */
  preparePayment(params: {target:PaymentTarget;amount:number;feeCap:number;payee:string;linkId?:string;requestId?:string;memo?:string;network?:WalletNetwork}): PaymentReview;
  /** `confirmedReal`: a Mainnet review is approved only once the person confirmed it as real money. */
  approvePayment(params: {id:string;confirmedReal?:true}): PaymentReview;
  reconcilePayment(params: {id:string}): PaymentReview;
  cancelPayment(params: {id:string}): PaymentReview;

  refreshPublicProfiles(params: { linkId: string; force?: boolean }): void;
  choosePublicProfile(params: { linkId: string; choice: ProfileChoice }): void;
  preparePeerProof(params: { linkId: string; externalKey: string; adapter?: ProofAdapter }): ProofChallenge;
  submitPeerProof(params: { linkId: string; challenge: ProofChallenge; event: ProofEvidence }): void;
  withdrawPeerProof(params: { linkId: string; adapter?: ProofAdapter }): void;
  /** Identities: a fresh proof key and the statement to sign. */
  beginIdentityProof(params: { provider: string; subject: string; validityDays?: number }): { draftId: string; binding: import("@ghostly/core").IdentityBinding };
  /** Verifies the evidence (as a contact would) and saves the proof. */
  completeIdentityProof(params: { draftId: string; evidence: unknown }): import("./types").IdentityProofView;
  cancelIdentityProof(params: { draftId: string }): void;
  /** Removes it from the profile and withdraws it from every chat. */
  removeIdentityProof(params: { id: string }): void;
  /** Shares it with this contact (now, or when it next connects). */
  shareIdentityProof(params: { linkId: string; id: string }): void;
  withdrawIdentityProof(params: { linkId: string; id: string }): void;
  /** Runs the provider's check again on what the contact shared. */
  recheckIdentityProof(params: { linkId: string; id: string }): void;
  /** Only on request: the public name/picture of what the contact shared. */
  lookupIdentityDisplay(params: { linkId: string; id: string }): void;
  /**
   * The public profile of one verified identity (the person's own or a contact's), asked for when its card is on
   * screen. Does nothing unless the proof is current and verified, Settings → Load public profiles is on and the
   * network is on; a copy younger than a day is not asked again (`force`: after five minutes).
   */
  loadPublicProfile(params: { provider: string; subject: string; force?: boolean }): void;
  /**
   * A contact's verified identity's recent posts, when its card is chosen in the chat's identities panel; `more` adds the
   * next page. Null when the proof is not current and verified, the provider has none, or Load public profiles is off.
   * Kept in memory for a few minutes, never on disk.
   */
  loadPublicPosts(params: { provider: string; subject: string; more?: boolean; force?: boolean }): PublicPostsView | null;
  /** Who that identity follows and who follows it, as far as it touches the reader's identities and contacts (compared on this device). */
  loadPublicGraph(params: { provider: string; subject: string; force?: boolean }): PublicGraphView | null;
  /** One picture of a post already loaded, on the reader's tap. */
  loadPublicPostImage(params: { provider: string; subject: string; postId: string; index: number }): PublicPostImageView;
  /**
   * "Clear all data", the peer's part: takes back what it can from the network (held items, the DID, identity
   * proofs), stops, and empties its database but for the wallets. The peer is stopped afterwards: the host starts a new one.
   */
  clearProfileData(): void;
  /** Lists one of the profile's identities in its public DID document (`alsoKnownAs`), or takes it out. */
  setDidListed(params: { id: string; listed: boolean }): void;
  /** Nostr social layer, per contact: their profile (kind 0), follows (kind 3) or notes (kind 1), from the person's relays. Refused without a verified Nostr proof from that contact. */
  nostrLoadContact(params: { linkId: string; subject: string; what: "profile" | "follows" | "notes"; more?: boolean }): void;
  /** Forgets what was loaded about a contact's key. */
  nostrForgetContact(params: { linkId: string; subject: string }): void;
  /** The person's own profile, follows and mute list for one of their proven keys. */
  nostrLoadOwn(params: { subject: string }): void;
  /** The keys one of the person's own Nostr follow lists names, as last loaded; the engine state carries only their count. Empty for a key not theirs or a list not loaded. */
  nostrOwnFollows(params: { subject: string }): string[];
  /** The posts a contact's Nostr card shows, newest first, past the person's mute lists; the chat's view carries only their count. Empty for a key the contact has not proved there or before any are loaded. */
  nostrContactNotes(params: { linkId: string; subject: string }): NostrNoteView[];
  /** A key's profile or a note that a message names, on the person's tap, from the person's relays. Not stored. */
  nostrLookup(params: NostrLookupRequest): NostrLookupResult;
  /** Publication, step 1: the unsigned event and the notice to confirm. Refused unless publication is on. */
  nostrDraft(params: NostrDraftRequest): NostrDraft;
  /** Publication, step 2: the draft, signed by the person's own signer, sent to their relays. */
  nostrPublish(params: { draftId: string; event: unknown }): NostrPublishResult;
  createLink(): { linkId: string; inviteCode: string };
  /**
   * The keys for a new chat, warmed on the network ahead of time when the engine could (see `GhostlyNode.
   * takeInvite`): the UI keeps `mine` as its side and hands `inviteCode` over, then `ensureLink`s it.
   */
  takeInvite(): { mine: LinkParams; inviteCode: string };
  joinLink(params: { inviteCode: string }): { linkId: string };
  /** Makes sure a link with these parameters runs; used by UIs that keep their own session list. */
  /** `inviteCode`: the invite this side made and holds (the inviter); absent on the side that joined. */
  ensureLink(params: LinkParams & { inviteCode?: string }): { linkId: string };
  confirmPair(params: { linkId: string; code: string }): void;
  pollNow(params: { linkId: string }): void;
  removeLink(params: { linkId: string }): void;
  renameLink(params: { linkId: string; label: string }): void;
  /** The chat on screen, or `group:<id>` for a group: it takes native connections first (WISP 902 § Transports). */
  setActiveLink(params: { linkId: string | null }): void;
  /** `refused`: the text was not kept (it cannot be sent this way); any other error leaves it to be sent later. */
  /** `preview`: a link preview made by this app (WISP 401 § Link previews); checked against the text, dropped if off. */
  /** `messageId`: the message kept in the chat (absent when nothing was kept). */
  /** `replyTo`: the id of a message of this chat the text answers (WISP 400 § Replies). */
  sendMessage(params: { linkId: string; text: string; timestamp?: number; preview?: LinkPreview; replyTo?: string; card?: StatusCard }): { error: string | null; refused?: boolean; messageId?: string };
  /**
   * Edits a text of mine (WISP 400 § Edits): the new text here at once, and to the contact once both sides offer edit/1
   * on a live session. `messageId`: the row's id, or its wire id. `refused`: not something to edit; `missing` with it,
   * once the message was looked for: whether no message goes by that id. In a group
   * (`group:<id>`, WISP 902 § Edits) it goes to the members; `mentions`: members named by the new text beyond those the
   * message already named. `held`: this side's DHT only is a hold that ends by itself (the CLI's `chat disconnect
   * --hold`), so an edit too long for the DHT packet waits for the live session instead of being refused.
   */
  editMessage(params: { linkId: string; messageId: string; text: string; preview?: LinkPreview; mentions?: GroupMention[]; card?: StatusCard; held?: boolean }): { error: string | null; refused?: boolean; missing?: boolean; messageId?: string; note?: string };
  retryMessage(params: { linkId: string; messageId: string }): void;
  /**
   * Reacts to a message (WISP 400 § Reactions): `linkId` a chat's link or `group:<id>`, `messageId` the message's id
   * here or the id both sides know it by, `emoji` one emoji, or "" to take this side's reaction back. One reaction per
   * person per message: a new one replaces the old.
   */
  react(params: { linkId: string; messageId: string; emoji: string }): { error: string | null; refused?: boolean; n?: number };
  /**
   * Pins a message (WISP 400 § Pinned message), or unpins with `remove`: `linkId` a chat's link or `group:<id>`,
   * `messageId` the message's id here or the id both sides know it by. One per chat: a new pin replaces the old. In a
   * community only the admin pins. In a group, `n` is the pin's number, for `groupTaken`.
   */
  pinMessage(params: { linkId: string; messageId?: string; remove?: boolean }): { error: string | null; refused?: boolean; n?: number };
  /**
   * Mini-apps in a paired 1:1 chat (`apps/1`, WISP 1200 § In a chat), refused while the apps feature is off. `ref` is
   * the app reference `<publisher key in z-base32>/<name>`; the contact's frames (`app-frame` events) name the app by
   * its chat app id, which `appId` gives.
   */
  appId(params: { linkId: string; ref: string }): { app: string };
  /**
   * This side opened the app in the chat (or updated it to `version`): `open` goes now and on every session that comes
   * back. `digest`, here and in `appSend`, `appServe`, `appRemoteRead`, `appFile` and `appStorage*`: the version the frame runs (what `appEntry` gave
   * it), judged in place of the installed one when an update came while it ran. Absent: the installed version.
   */
  appOpen(params: { linkId: string; ref: string; version: string; digest?: string }): { app: string };
  /** This side closed the app in the chat. */
  appClose(params: { linkId: string; ref: string }): void;
  /**
   * One data frame to the same app on the contact's side, live only: `offline` while the session is not live (nothing is
   * kept), `too-large` past 32 KiB as JSON, `not-open`, `peer-closed` (the contact's app is not open, or cannot run
   * apps), `too-fast` (over 48 a second for this app, or the session's channel still holds a quarter of what it may
   * queue).
   */
  appSend(params: { linkId: string; ref: string; data: unknown; digest?: string }): { error: import("@ghostly/core").AppSendError | null };
  /**
   * The read lane (`app-ranges/1`, WISP 1200 § A read lane to the contact): lets the contact's app read `file` (this
   * side's linked file id) while both have the app open, across a reconnect. The serve id, or why not (`not-open`,
   * `offline`, `peer-closed`). Each range the contact asks comes as an `app-range` event, answered by `appRangeAnswer`.
   */
  appServe(params: { linkId: string; ref: string; file: string; digest?: string }): { serve: string } | { error: "not-open" | "offline" | "peer-closed" };
  /** Ends a serve. */
  appUnserve(params: { linkId: string; serve: string }): void;
  /** The bytes of an `app-range` event's request and the file's size, or why it cannot be read. */
  appRangeAnswer(params: { linkId: string; app: string; request: number; bytes?: Uint8Array; size?: number; error?: "changed" | "gone" }): void;
  /**
   * Reads a range of what the contact's app serves: at most 1 MiB, fewer at the end of the file, with the file's size;
   * or why not (`not-open`, `not-served`, `changed`, `gone`, `offline`, `peer-closed`, `failed`).
   */
  appRemoteRead(params: { linkId: string; ref: string; serve: string; offset: number; length: number; digest?: string }): { bytes: Uint8Array; size: number } | { error: string };
  /** One message's details view (WISP 400 § Message details): how it travelled, as stored, plus what the engine knows around it now. */
  messageDetails(params: { linkId: string; messageId: string }): MessageDetailsView | null;
  /**
   * Forgets one message and the bytes of the file it carried. Nothing is sent: the peer keeps its copy. A waiting text
   * of mine is cancelled (Cancel sending); one the outbox's retry already handed to the link is deleted for everyone
   * instead, and `everyone` says so.
   */
  deleteMessage(params: { linkId: string; messageId: string }): { everyone: boolean };
  /**
   * Deletes a message of mine for everyone (WISP 400 § Delete for everyone): gone here at once, and from every member's
   * device as its last edit. A chat's or a group's (`group:<id>`); refused for someone else's, a payment or a notice.
   * In a group, `e` is the removal's edit number, for `groupTaken`.
   */
  removeMessage(params: { linkId: string; messageId: string }): { error: string | null; refused?: boolean; e?: number };
  /**
   * Link secrets, for a UI that keeps its own session list in the same profile. `hasChat`: the UI said it keeps a chat
   * for the link (`noteChats`).
   */
  exportLinks(): { deliveryMode?: DeliveryMode; profile?: "paired-chat/1"; seedB64: string; peerPubKeyZ32: string; encKeyB64: string; createdAt: number; inviteCode?: string; label?: string; hasChat?: true }[];
  /** The UI keeps a chat for each of these links (`StoredLink.hasChat`): kept on each link's record. Unknown ids are skipped. */
  noteChats(params: { linkIds: string[] }): void;
  /** Sends a file whose bytes the caller already put in the `files` store. Progress shows up in `transfers`. */
  sendFile(params: { linkId: string; file: MessageFile; timestamp: number; replyTo?: string; forwarded?: number }): Promise<void>;
  /**
   * Announces a file or voice message in a group (WISP 503) whose bytes the caller already put in the `files` store under
   * `file.id` (`group-<group>-out-…`, its `linkId` `group:<group>`). `caption`: the text under it. Members fetch the
   * bytes from this device and from each other.
   */
  sendGroupFile(params: { groupId: string; file: MessageFile; caption?: string; replyTo?: string; forwarded?: number }): { error: string | null; messageId?: string; refused?: boolean };
  /**
   * Whether `sendGroupFile` would take a file of mine for the group now (its pace of files, being in it), asked before
   * the bytes are copied into the `files` store: the error it would answer, or null.
   */
  groupFileCheck(params: { groupId: string }): { error: string | null; refused?: boolean };
  /**
   * Forwards messages of a chat (or `group:<id>`) to up to 5 chats and groups (WISP 400 § Forwards): new messages of
   * mine with a hop count, files from the bytes here. Each target says which messages it got and its first problem.
   */
  forwardMessages(params: { linkId: string; messageIds: string[]; to: string[] }): { results: { to: string; messageIds: string[]; sent?: string[]; error: string | null }[] };
  /**
   * files/3: answers an offer (`accept`, `decline`), or pauses, resumes or cancels a transfer, either way. A group's file
   * (`linkId` `group:<id>`) takes `accept` and `request`: it is asked for (Download), or asked for again.
   */
  fileAction(params: { linkId: string; fileId: string; action: "accept" | "decline" | "pause" | "resume" | "cancel" | "resend" | "request" }): void;
  setDeliveryMode(params: { linkId: string; mode: DeliveryMode }): void;
  setTransportPreference(params: { linkId: string; preferred: PairedTransport; fallback: boolean }): void;
  /** One chat's connection from its menu: a transport both sides can use, `auto` for the app's rule, or `dht` for DHT only. */
  setChatTransport(params: { linkId: string; transport: PairedTransport | "auto" | "dht" }): void;
  setChatPaymentMethods(params: { linkId: string; methods: Partial<Record<import("@ghostly/core").PaymentMethodName, boolean>>; networks?: Partial<Record<import("@ghostly/core").PaymentMethodName, WalletNetwork[]>> }): void;
  /** Store-and-forward in one chat (WISP 404): accept held items from this contact, and hold items for it while it is away. */
  setChatHold(params: { linkId: string; enabled: boolean }): void;
  connect(params: { linkId: string }): void;
  walletAddMint(params: { url: string; primary?: boolean; network?: WalletNetwork }): { url: string; name: string };
  /** New → a type → a network: made in one click and checked before its card appears; nothing saved on failure. */
  walletCreate(params: WalletCreate): WalletInstanceView;
  /** Removes one wallet, its keys and config; refused while it holds money on this device and `acceptLoss` is not set. */
  walletRemove(params: WalletRemove): void;
  /** Testnet only: a small fixed amount from the wallet's own test faucet (the test mint, Sepolia's USDT faucet). */
  walletTestCoins(params: WalletTestCoins): TestCoinsResult;
  /** The first-run setup tries again to make this default Mainnet wallet (one it could not make). */
  walletSetupRetry(params: { type: WalletType }): void;
  /** The first-run setup leaves this default Mainnet wallet unmade from now on. */
  walletSetupDismiss(params: { type: WalletType }): void;
  /**
   * The app is in front again: chats look now, and dropped ones reconnect at once (`returned`: back from hidden or sleep,
   * so relays that failed in the background are asked again). `network`: the device is back online (another network, a
   * VPN), so what this run learnt about direct paths and failing relays on the old network is forgotten too.
   */
  wake(params?: { network?: boolean; returned?: boolean }): void;
  /** Looks once at another profile of this device for messages waiting for it (WISP 04 § Checking other profiles): reads only. */
  peekProfile(params: { profile: string; dbName: string }): import("../engine/profilePeek").PeekResult;
  /** The primary mint is where Lightning invoices are created. */
  walletSetPrimaryMint(params: { url: string }): void;
  /** Never a mint that holds sats, nor a network's last one; one that still waits for money only with `acceptLoss`. */
  walletRemoveMint(params: { url: string; acceptLoss?: boolean }): void;
  /** A Lightning invoice from the active source (`via: "cashu"`: from the mints, landing as ecash). */
  walletReceiveLightning(params: { amount: number; via?: "cashu"; network?:WalletNetwork; card?: string }): { quote: string; invoice: string; expiresAt: number | null; paymentHash?: string; source: string };
  /** The screen shows this invoice of ours: it is asked about every few seconds for a while (agents#2447). Say it again while it shows. */
  walletWatchInvoice(params: { invoice: string; network?: WalletNetwork }): void;
  walletQuoteInvoice(params: { invoice: string; via?: "cashu"; network?:WalletNetwork; card?: string; amount?: number }): { quote: string; mint: string; amount: number; feeReserve: number; source?: string };
  /** `note`: what the payment was for, kept with the wallet's own record of it (a Lightning address, for one). */
  /** `confirmedReal`: required to pay a quote of a Mainnet wallet (real money), refused without it. */
  walletPayQuote(params: { quote: string; mint: string; note?: string; confirmedReal?: true; linkId?: string; invoice?: string }): { paid: boolean };
  /** Reads a Lightning address or LNURL and fetches what it asks for. Its domain learns of the request. */
  lnurlResolve(params: { text: string; network?:WalletNetwork }): LnurlView;
  /** The invoice for `amount` sats from a resolved address, checked before it is quoted. */
  lnurlInvoice(params: { id: string; amount: number; comment?: string; network?:WalletNetwork }): { invoice: string; successAction?: LnurlSuccessAction; note: string };
  /** "I paid it from another wallet": the contact's app looks now. Only its wallet marks the request paid. */
  checkPayment(params: { linkId: string; paymentId: string }): void;
  /** Loads the optional wallet provider descriptors so Wallet pickers list every built-in source. */
  loadWalletProviders(): void;
  /**
   * The Wallet page opened, showing the card `wallet` (a wallet's id), or closed (`open` false): a default wallet that
   * is empty and was never opened is read only while it is open, and the one whose card it shows is opened for good.
   */
  walletPage(params: { open: boolean; wallet?: string }): void;
  /** Makes a provider a network's Lightning source. `values`: its form; secret fields are sealed, never returned. */
  /** `card`: a Lightning card of the network (its id); absent, the network's default for receiving. */
  lightningSetSource(params: { providerId: string; values: Record<string, string>; network?:WalletNetwork; card?: string }): void;
  lightningClearSource(params?: { network?:WalletNetwork; card?: string }): void;
  /** Tries a network's Lightning source again now, instead of after the wait between attempts. */
  lightningRetrySource(params?: { network?:WalletNetwork; card?: string }): void;
  /** Changes the server of the saved Lightning source (its `changeable` fields), keeping its secrets. */
  lightningReconfigureSource(params: { values: Record<string, string>; network?:WalletNetwork; card?: string }): void;
  lightningRefresh(params?: { network?:WalletNetwork; card?: string }): void;
  /** Makes a Lightning card its network's default for receiving. */
  lightningSetReceive(params: { network: WalletNetwork; card: string }): void;
  lightningRename(params: { network: WalletNetwork; card: string; name: string }): void;
  bitcoinSetSource(params: { providerId: string; values: Record<string, string>; network?:WalletNetwork }): void;
  bitcoinClearSource(params?: { network?:WalletNetwork }): void;
  bitcoinRetrySource(params?: { network?:WalletNetwork }): void;
  /** Changes the server of the saved Bitcoin source (a BDK wallet's Esplora), keeping the wallet. */
  bitcoinReconfigureSource(params: { values: Record<string, string>; network?:WalletNetwork }): void;
  bitcoinReceiveAddress(params?: { network?:WalletNetwork }): string;
  bitcoinRefresh(params?: { network?:WalletNetwork }): void;
  /**
   * Redeems a token pasted by the user. Only mints the user added are accepted. `amount`: what arrived; `fee`: what the
   * mint kept of the token's face value to take it in (absent from an engine older than agents#2255: none said).
   */
  walletReceiveToken(params: { token: string }): { amount: number; fee?: number };
  walletInspectCashu(params: { text: string }): { inspection: CashuInspection | null };
  /**Everything held, as tokens: the only backup there is for now. */
  walletExport(params?: { network?: WalletNetwork }): { mint: string; token: string; amount: number }[];
  quoteCashuToOnchain(params: CashuOnchainQuoteRequest): CashuOnchainQuoteView;
  withdrawCashuToOnchain(params: CashuOnchainWithdrawRequest): CashuOnchainSwapView;
  listPendingOnchainSwaps(params?: { network?: WalletNetwork; includeTerminal?: boolean }): PendingOnchainSwapView[];
  recoverPendingOnchainSwaps(params?: { network?: WalletNetwork }): PendingOnchainSwapView[];
  /**
   * The backup reminder (shared/backupReminder): `later` puts one Mainnet wallet's off (`wallet`: its id); `profile`
   * says a profile backup of this profile was just made. A phrase shown or a backup file made is seen by the engine.
   */
  walletBackupReminder(params: { event: "later"; wallet: string } | { event: "profile" }): void;
  /** `confirmedReal`: required on Mainnet (real money), refused without it. */
  sendPayment(params: { linkId: string; amount: number; memo?: string; timestamp: number; network?:WalletNetwork; confirmedReal?: true }): { paymentId: string };
  requestPayment(params: { linkId: string; amount: number; memo?: string; timestamp: number; method?: "cashu" | "arkade" | "usdt" | "bark" | "bitcoin" | "fedimint" | "spark"; rail?: "cashu" | "lightning"; network?:WalletNetwork; card?: string }): { paymentId: string };
  /** A request any member of a group may pay, once (WISP 902 § Payments). */
  requestGroupPayment(params: { groupId: string; amount: number; memo?: string; timestamp: number; rail: "cashu" | "lightning"; network?:WalletNetwork; card?: string }): { paymentId: string };
  /** The payment composer opened on a member of a community group: their app is asked what ways of paying it takes. */
  groupPaymentHello(params: { groupId: string; member: string }): void;
  /** Asks the contact for a way to pay it (Ark, USDT); its answer is a request carrying `askId`. */
  askToPay(params: { linkId: string; amount: number; method: "arkade" | "usdt" | "bark" | "bitcoin" | "fedimint" | "spark"; memo?: string; timestamp: number; network?:WalletNetwork }): { askId: string };
  /**
   * `via: "lightning"`: the Lightning payment the person reviewed, never ecash instead, within `maxFee`.
   * `confirmedReal`: required for a Mainnet request (real money), refused without it.
   */
  payRequest(params: { linkId: string; paymentId: string; via?: "lightning"; maxFee?: number; network?:WalletNetwork; confirmedReal?: true; card?: string }): void;
  reclaimPayment(params: { paymentId: string }): void;
  disconnect(params: { linkId: string }): void;
  addService(params: { name: string; target: string }): { serviceId: string };
  removeService(params: { serviceId: string }): void;
  setServiceEnabled(params: { serviceId: string; enabled: boolean }): void;
  setServiceShared(params: { serviceId: string; peerPubKeyZ32: string; shared: boolean }): void;
  updateSettings(params: { settings: SettingsPatch }): void;
  setCallSignal(params: { linkId: string; signal: string | null }): Promise<void>;
  /** This page kept the contact's offer of `ts` as missed, with no ring (`useWebRTC`, QUICK_REDIAL_MS): a handoff need not wait for it. */
  callOfferHeld(params: { linkId: string; ts: number }): void;
  /**
   * This side is typing in a paired chat (true), or stopped: cleared the text, sent it, left the chat (false). Said
   * on the live session only, throttled there; nothing is said while Settings `sendTyping` is off. `kind`: what this
   * side is doing (default typing; recording a voice note; thinking); `status`: a bot's short line (40 characters,
   * sanitized, a link or markup dropped). A new kind or status goes at once.
   */
  setTyping(params: { linkId: string; typing: boolean; kind?: TypingKind; status?: string }): void;
  /**
   * The same in a private group: said sealed on its open edges, throttled the same way, nothing while `sendTyping` is
   * off. Nothing in a community (it does not carry typing yet).
   */
  setGroupTyping(params: { groupId: string; typing: boolean; kind?: TypingKind; status?: string }): void;
  /**
   * This side came into a group's call without a call node, is still there (every 10 s, and whenever what it
   * sends changes), or left it (WISP 603): said sealed on the group's open edges, never stored. False when a join finds
   * the call full, or the group cannot carry it (a community, not active).
   */
  sendGroupP2PCallPresence(params: { groupId: string; presence: GroupP2PCallPresence }): boolean;
  /**
   * A WebRTC signal for one member in that call, on the edge to it alone; its SDP and candidates checked first (relay
   * candidates alone with Hide my IP). False when it did not go. The members' signals for this side come as
   * `group-call-p2p-signal` events.
   */
  sendGroupP2PCallSignal(params: { groupId: string; signal: GroupP2PCallSignal }): boolean;
  /**
   * The person is using the app (`active`, on input: a key, a click, a touch), or a page knows they left (`idle`). The
   * engine says `idle` by itself 10 minutes after the last `active` (WISP 401 § Presence and status). Nothing is said
   * before a page's first word, nor while Settings `sharePresence` is off. `null` takes it back: frames say no
   * presence again (a headless daemon whose `daemonPresence` was turned off).
   */
  setPresence(params: { presence: Presence | null }): void;
  /**
   * This profile's status (availability, one emoji, a text of 60 characters, `until` in Unix ms), checked, kept and said
   * to every paired 1:1 contact whose app offers `status/1`, now or on its next session. While its availability is
   * `dnd` (until its end) messages make no sound and no notice here; calls still ring. Ends by itself at `until`.
   */
  setOwnStatus(params: { status: PersonStatus }): Promise<void>;
  /** No status any more: every contact is told. */
  clearOwnStatus(): Promise<void>;
  /** What this profile says now: its presence (as a page last said), its status while it lasts, and the switch. */
  getOwnStatus(): { presence?: Presence; status?: PersonStatus; sharePresence: boolean };
  /**
   * This profile's push subscription (the installed web app, WISP 401 § Wake-up push), or null to stop being woken:
   * shared with every paired contact whose app offers `wake/1`, under a new token per chat each time it changes.
   */
  setWakeSubscription(params: { subscription: WakeSubscription | null }): Promise<void>;
  /**
   * The page found the profile's subscription is this browser's own (WISP 06 § Push and the phone): in a profile on
   * several devices it names this device, and the other devices learn how to wake it. Nothing for any other endpoint.
   */
  wakeConfirm(params: { endpoint: string }): Promise<void>;
  /**
   * A chat muted here (#250) is not woken: its contact is told to forget this side's subscription until it is unmuted,
   * so no push for it reaches the browser at all (a push that shows nothing counts against the app with some browsers).
   * A private group's `group:<id>` does the same for every member of it (WISP 902 · Group Mesh § Wake-up push).
   */
  setWakeMuted(params: { linkId: string; muted: boolean }): Promise<void>;
  /**
   * Blocks or unblocks a contact, by its key: a blocked contact's 1:1 chats keep what they have, take nothing new
   * from it (messages, files, reactions, pins, edits, call offers: dropped, nothing shown or rung) and it is told not to
   * wake this app. Its chats in groups are not touched.
   */
  setContactBlocked(params: { peerPubKeyZ32: string; blocked: boolean }): Promise<void>;
  /** Whether paired contacts are asked to say when they come online while this app is closed (on by default): each live one is told again. */
  setWakeOnline(params: { on: boolean }): Promise<void>;
  /** A call to a contact whose app is closed: a "call" wake-up; true when it can be woken this way (the caller then waits). */
  wakeForCall(params: { linkId: string }): Promise<boolean>;
  /**
   * A call is on in this page, or no longer (`@ghostly/react`, `callRegistry`: placed, answered or ringing in, until it ends).
   * While one is on in any page, this device answers a handoff with `handoff-busy` and its Move to says why (WISP 06
   * § States and events). A page that goes away counts as off.
   */
  setCallOn(params: { on: boolean }): void;
  setFastPoll(params: { linkId: string; fast: boolean }): void;

  // Private groups (WISP 900, `group-mesh/1`). Group messages arrive as `messages` events under `group:<id>`.
  /** `profile`: a community (the default: the link is the way in, hundreds of members) or a private mesh of up to 32 contacts. */
  createGroup(params: { name: string; profile?: "community" | "mesh" }): { groupId: string };
  /** Invites a contact (a paired chat whose app announced groups) to a group I administer. */
  inviteToGroup(params: { groupId: string; linkId: string }): void;
  acceptGroupInvitation(params: { groupId: string }): void;
  declineGroupInvitation(params: { groupId: string }): void;
  /** Another group came under this one's id (`GroupView.others`): the one held is the real one; the others' inviters are told no. */
  keepGroup(params: { groupId: string }): void;
  /** Another group under this one's id is the real one (`to`: its `linkId`, or its `link`): the one held goes, as Delete takes it. */
  switchGroup(params: { groupId: string; to: string }): void;
  /** Turns the group's link on (or replaces it with a new one: the old one stops working). Admin only. */
  enableGroupLink(params: { groupId: string; reset?: boolean }): { link: string };
  disableGroupLink(params: { groupId: string }): void;
  /** Joins through a group's link (`group1/…`, or an address carrying it); resolves at once, admission follows. */
  joinGroupByLink(params: { link: string }): { groupId: string };
  /** `mentions`: places of the text that name members (WISP 902 § Mentions); the session keeps only what holds. */
  /** `replyTo`: the id of a message of this group the text answers (WISP 902 § Replies). */
  /** `refused`: not a member of the group (removed from it, say), so nothing was sent and trying again will not help. */
  sendGroupMessage(params: { groupId: string; text: string; mentions?: GroupMention[]; replyTo?: string; card?: StatusCard }): { error: string | null; messageId?: string; refused?: boolean };
  /** A press on a button of someone else's message in a chat or a group (`group:<id>`), WISP 406 · Message Buttons. */
  pressButton(params: { linkId: string; messageId: string; buttonId: string }): { error: string | null; refused?: boolean; paced?: true; messageId?: string };
  /**
   * How many edges took my message `messageId` (or its edit number `edit`, or my reaction numbered `reaction`, the `n`
   * of `react`, or my pin numbered `pin`, the `n` of `pinMessage`): members' edges in a private group, hubs' in a community.
   */
  groupTaken(params: { groupId: string; messageId: string; edit?: number; reaction?: number; pin?: number }): number;
  /** How many edges of a private group took my newest statement of its metadata (`meta`: a rename): 0 while none did, or in a community. */
  groupChangeTaken(params: { groupId: string; change: "meta" }): number;
  /** The numbers of my reactions and of my pin in a 1:1 chat that the contact has not confirmed yet. */
  chatUnconfirmed(params: { linkId: string }): { reactions: number[]; pin: number | null };
  groupMessages(params: { groupId: string }): StoredMessage[];
  /**
   * A page of a chat's or a group's (`group:<id>`) history, oldest first: the latest `limit` (50 by default) messages,
   * or those before `before` (the id of a message in it, or a time); with `after` (the same), the oldest `limit` after
   * it. Reads that page only, however long the chat is.
   */
  messagePage(params: { linkId: string; limit?: number; before?: string | number; after?: string | number }): MessagePage;
  /**
   * The 1:1 chats among `linkIds` with a message whose text holds `query`, folded as the pages fold (`shared/fold.ts`):
   * the chat list's search over histories a page holds only the newest page of (the extension's), read in the engine.
   */
  chatsFound(params: { query: string; linkIds: string[] }): string[];
  /**
   * Every task and routine card of this profile, from all its chats and groups, oldest first (WISP 405 · Status Cards
   * § The Tasks board): one row per message with a card. Read from the store's card index, never from the histories.
   */
  statusCardIndex(): CardIndexRow[];
  /**
   * Saves a message on this device, or unsaves it with `remove`: `linkId` a chat's link or `group:<id>`, `messageId` the
   * message's id here or, in a 1:1 chat, the id both sides know. Nothing is sent: the mark stays in this profile here.
   */
  saveMessage(params: { linkId: string; messageId: string; remove?: boolean }): { error: string | null; removed?: boolean };
  /** This profile's saved messages from all its chats and groups, the last saved first, each as it is now. */
  savedMessages(): SavedMessage[];
  /** `admin`: the member a leaving admin handed the role to. */
  leaveGroup(params: { groupId: string }): { admin?: string };
  removeGroupMember(params: { groupId: string; key: string }): void;
  makeGroupAdmin(params: { groupId: string; key: string }): void;
  setGroupHub(params: { groupId: string; key: string; role: "pin" | "exclude" | null }): void;
  /** A fresh epoch secret without a membership change. */
  rotateGroup(params: { groupId: string }): void;
  /** The admin sets the group's picture (a data URL as `avatarFromFile` makes it), or removes it with null. */
  setGroupPicture(params: { groupId: string; picture: string | null }): void;
  /** The admin renames the group (1 to 64 characters, one line); the picture stays. */
  renameGroup(params: { groupId: string; name: string }): void;
  /**
   * The admin of a community group names the node that forwards its calls (an https origin, WISP 602), or removes it with
   * null. `e2ee` turns sealed call media on or off; left out, the group keeps what it had.
   */
  setGroupCall(params: { groupId: string; sfu: string | null; e2ee?: boolean }): void;
  /**
   * A pass into the group's call from the node its admin named in the group's `call` (WISP 602 · Group Calls), asked
   * with my member key; a 403 is asked again for ~10 s, as a node may not have taken my admission yet. Rejects with an
   * engine error a page says in one line: no call, not a member, refused, busy, unreachable, timed out.
   */
  groupCallToken(params: { groupId: string }): { url: string; token: string; room: string; identity: string; expiresIn: number; iceServers?: RTCIceServer[] };
  /**
   * The group's admin acts on a member in its call, through the node its `call` names (WISP 602 § Moderation): `mute`
   * or `allow` the sources `src` of `target`, `remove` `target` from the call and ban it, `unban` it, or read the
   * room's `state`. Answers the room's state after the act, or why nothing happened: `not_admin` and `unsupported`
   * (no node named, or one older than the route) before anything is sent, `refused`, `rate_limited` (with
   * `retryAfter` seconds), `unreachable`.
   */
  groupCallModerate(params: { groupId: string; act: GroupCallModerationAct; target?: string; src?: GroupCallSource[] }): GroupCallModerationResult;
  /**
   * Whether the group's call is on, asked of the node its `call` names (WISP 602 § Occupancy): `count` members in the
   * room, and `since` (unix seconds) the room opened once one is; or why that is not known, which says nothing about
   * the call: `not_member`, `hidden` (nothing sent while Hide my IP is on) and `unsupported` (no node named, or one without the route, not asked again until the
   * group's `call` changes) before anything is sent, `refused` (403), `rate_limited` (429, with `retryAfter` seconds,
   * or null when it said none it could read), `no_answer` (no status at all, as from a node that refuses the preflight),
   * `bad_reply` (any other status, a 200 that is not an occupancy, or a count above the group's roster).
   */
  groupCallOccupancy(params: { groupId: string }): GroupCallOccupancyResult;
  /**
   * The key that seals the group's call media for its newest epoch (WISP 602 § End-to-end encryption): base64url of
   * 32 bytes, and that epoch. Null until the epoch's secret arrives, once out of the group, or in a private group.
   */
  groupCallKey(params: { groupId: string }): { epoch: number; key: string } | null;
  /** Forgets the group and its history on this device (leaving first when still in it). */
  forgetGroup(params: { groupId: string }): void;
  /**
   * "Manage groups from this device" (WISP 06 § Forced takeover): admin work in this group, off on this device after a
   * forced takeover or a restore, turned on again (or off).
   */
  setGroupManage(params: { groupId: string; on: boolean }): void;
  /**
   * One profile on several devices (WISP 06 § Adding a device). Every method below starts with `device`, so a device
   * that is not the active one (device-link-only mode) answers the ones it has. Errors of an enrollment start with
   * `enroll-<reason>:`.
   *
   * The active device's side: the code for a new device, good for ten minutes; `name` is this device's name in the
   * set when it gets its first one.
   */
  deviceEnrollInvite(params: { name: string }): import("../devices/enroll").EnrollView;
  /** The person compared the digits on the active device. */
  deviceEnrollConfirm(params: { match: boolean }): import("../devices/enroll").EnrollView;
  deviceEnrollCancel(): void;
  /** The enrollment in progress (or the last one), either side. */
  deviceEnrollView(): import("../devices/enroll").EnrollView | null;
  /** The new device's side: joins the profile of the code, as a standby, in place of the new profile it runs. */
  deviceEnrollJoin(params: { code: string; name: string; kind?: import("@ghostly/core").DeviceKind; app?: string }): import("../devices/enroll").EnrollView;
  /** Whether a device code may be used in this profile now, or why not (`set`, `in-use`, `loading`): asked before Add. */
  deviceEnrollReady(): "ready" | "set" | "in-use" | "loading";
  /** A standby whose enrollment did not finish looks for the record that lists it again. */
  deviceEnrollFinish(): { finished: boolean };
  /** A standby whose enrollment did not finish takes the device set off this device ("Not finished", Remove). */
  deviceEnrollRemove(): void;
  /** The device set of this profile, as the Devices section and the standby screen show it. */
  deviceSet(): import("../devices/links").DeviceSetView;
  /** A ping over the device link to the device with this signing key: how long its echo took. */
  devicePing(params: { key: string }): { ms: number };
  /**
   * A standby's own push subscription as its device record holds it (WISP 06 § Push and the phone): the endpoint, and
   * the public half of the VAPID pair to subscribe again with. Null when this device has none. Device-link-only mode.
   */
  devicePushState(): { endpoint: string; vapidPublic: string; renew?: true } | null;
  /** A standby's browser replaced its subscription, or it has none any more: the record follows, the other devices are told. */
  devicePushSet(params: { subscription: { endpoint: string; p256dh: string; auth: string; vapid?: import("@ghostly/core").VapidKeys } | null }): void;
  /**
   * The handoff (WISP 06 § The handoff). Errors start with `handoff-<reason>:`. The verifier of the password proof,
   * made from the lock password the person just typed (Add a device, a password set or changed).
   */
  deviceHandoffVerifier(params: { password: string; current?: string }): void;
  /** "Move to <device>" on the active device (a push). */
  deviceHandoffPush(params: { key: string }): import("../devices/handoff").HandoffView | null;
  /** "Use here" on a standby (a pull), with the lock password. `later`: files over this many bytes stay behind. */
  deviceHandoffPull(params: { password: string; later?: number }): import("../devices/handoff").HandoffView | null;
  /** "Use here" on an offer from the active device. */
  deviceHandoffAccept(params: { later?: number }): import("../devices/handoff").HandoffView | null;
  /** Try again on a device that took the profile and could not check which device is active within 2 minutes. */
  deviceHandoffSettle(): import("../devices/handoff").HandoffView | null;
  /** Cancel, or "Not now" on an offer. Nothing changes until the last step. */
  deviceHandoffCancel(): void;
  /** The handoff in progress on this device, or the last one that failed. */
  deviceHandoffView(): import("../devices/handoff").HandoffView | null;
  /** "Let <device> try again" after too many wrong passwords. */
  deviceHandoffAllow(params: { key: string }): void;
  /**
   * A forced takeover (WISP 06 § Forced takeover): whether this device offers one, which device it stops, and whether the
   * lock password is asked. Only a standby or a replaced device that holds a copy of the profile offers one.
   */
  deviceTakeoverInfo(): { offered: boolean; device?: string; copy?: "frozen" | "restored"; password?: boolean; /** A `moving` device: a device set of its own (WISP 06 § Removing a device). */ ownSet?: true };
  /**
   * "My other device is lost or broken" (and "It wasn't me"), with the lock password and the name of the device that
   * stops. Errors start with `takeover-<reason>:`; nothing is written to the turn on one. `kind` is `start` when this
   * device is the active one now (the pages start again into the gate). Otherwise `screen` is a standby's screen
   * (`cannot-check`: the turn read got no good answer, nothing was written), `result` the read's result, `state` the
   * device's state after a `gated`, and `exhausted` marks an address that takes no further record.
   */
  deviceTakeover(params: { password: string; name: string; lost?: boolean }): { kind: string; screen?: string; result?: string; state?: string; exhausted?: true };
  /**
   * Reads the turn at the address of a device-set secret, as a device that holds no record of it (WISP 06 § A backup
   * restored where a device set exists): what a restore asks before it registers a bundle's profile. `d` is base64url.
   */
  deviceTurnPeek(params: { d: string }): import("../devices/restoreGuard").TurnPeek;
  /**
   * Discards a fork this device keeps ("Only on this device", WISP 06 § Installing the staged state): the old namespace
   * of a replaced device that took the profile back. Its database, files, local keys and wallet storage go for good.
   */
  deviceForkDiscard(params: { database: string }): void;
  /**
   * A restored copy in limited mode whose turn read found a tombstone (`EngineState.restoreCheck` is `removed`): the
   * person typed the profile's name, and it starts as a profile of its own (WISP 06 § A backup restored where a device
   * set exists).
   */
  deviceRestoreStartOwn(): void;
  /**
   * Remove (WISP 06 § Removing a device), on the active device: the device with this signing key can no longer take the
   * profile. The set moves to a new device-set secret, which the devices that stay get over their old links. Errors
   * start with `remove-<reason>:`.
   */
  deviceRemove(params: { key: string }): import("../devices/links").DeviceSetView;
  /**
   * "Get them now", on the active device: the files a move left for later on the device with this signing key come over
   * its link while it is on, on mobile data too (without it they wait for a connection that is not metered).
   */
  deviceFetchLeftFiles(params: { key: string }): import("../devices/links").DeviceSetView;
  /**
   * Rename (WISP 06 § User experience), on the active device: the device with this signing key gets this name in the
   * set's next record, which every device reads. The name is trimmed; one the record would change (empty, over 16 bytes,
   * a control, invisible or direction-changing character) is refused. Errors start with `rename-<reason>:`.
   */
  deviceRename(params: { key: string; name: string }): import("../devices/links").DeviceSetView;
  /** "New device secret": the set moves to a new device-set secret with nobody removed. */
  deviceNewSecret(): import("../devices/links").DeviceSetView;
  /** The offer of a new device secret after a takeover, answered without making one. */
  deviceSecretOfferDismiss(): void;
  /**
   * A device that is not the active one reads the turn now (its screen came back to the front) and the pages follow what
   * it found. What a page may know of it: the kind of outcome and what to show, never a packet or a key. `again`: Try
   * again on a forced takeover that could not check which device is active (`DeviceGateView.unsettled`).
   */
  deviceTurnCheck(params?: { again?: boolean }): { kind: string; screen?: string; device?: string; state?: string; result?: string } | null;
  /** "Your devices are now: ..." answered on a device that took a new secret: OK, or "This is wrong" (`wrong`), which keeps it out. */
  deviceSetNoticeSeen(params: { wrong?: boolean }): void;
  /** Companion peer sync (`companion-sync/1`, WISP 07): enrolled companion peers, cursors, and connection status. */
  companionStatus(params: { showSecret?: boolean }): CompanionStatusView;
  /** Enrolls/pairs a `ghostly companion` peer (or initializes this profile's companion identity) under `companion-sync/1`. */
  pairCompanion(params: CompanionPairParams): CompanionStatusView;
  /** Revokes an enrolled companion peer immediately (`deviceRevoked`), closing active channels and optionally rotating `D`. */
  revokeCompanion(params: { device: string; rotateSecret?: boolean }): CompanionStatusView;
  /** Enables or pauses 24/7 companion sync on this device while preserving buffered deltas and cursors. */
  companionSetEnabled(params: { enabled: boolean }): CompanionStatusView;
  /** Triggers an immediate encrypted catch-up exchange with enrolled companion peers across `scopes` (or all scopes). */
  syncCompanionNow(params: { device?: string; scopes?: string[]; timeoutSeconds?: number }): CompanionSyncResultView;
  /** Records and pushes a monotonic read cursor (`chat.read` / `group.read`) for `scope`. */
  companionMarkRead(params: { scope: string; upToTimestamp: number; messageId?: string }): void;
  /*
   * Mini-apps (WISP 1200 § Updates and rollback, § Stores, § Permissions; `engine/apps.ts`), refused while the apps
   * feature is off. Errors start with their code (`<code>: words`). `ref` is an app reference `<publisher key>/<name>`;
   * a storage `scope` is a 1:1 chat's link id, or `alone`. Reads go only to raw.githubusercontent.com and to
   * cdn.jsdelivr.net at a commit, and none goes out while no app is installed but those the person asks for here.
   */
  /** The installed apps, each with whether it may run now. No request. */
  appList(): import("../engine/apps").InstalledAppView[];
  /**
   * The built-in apps this profile is offered (WISP 1200 § Built-in apps): the ones it has neither installed nor removed.
   * Nothing of them is stored or granted; `appPreview({ builtIn: ref })` reads one from the build, with no request.
   */
  appBuiltIns(): import("../engine/apps").BuiltInAppOffer[];
  /**
   * The stores the person has, with the last index read of each. No request. `held`: the `lists` the page holds; a store
   * whose lists are still those comes without them (`listsHeld`). An engine from before answers every store whole.
   */
  appStoreList(params?: { held?: string[] }): import("../engine/apps").AppStoreSummary[];
  /** Reads a store at a URL (a GitHub repository, or a URL of `ghostly-store.json`) for the person to see. Nothing is kept. */
  appStorePreview(params: { url: string }): import("../engine/apps").AppStorePreview;
  /** Adds a store, pinned to its key (`key`: the one the person saw; another is refused). */
  appStoreAdd(params: { url: string; key?: string }): import("../engine/apps").AppStoreSummary;
  /** Removes a store. A default store removed stays removed. */
  appStoreRemove(params: { key: string }): void;
  /** Reads one store again, or every one. */
  appStoreRefresh(params?: { key?: string }): import("../engine/apps").AppStoreSummary[];
  /** Fetches and checks an app for its install screen: a pasted URL, a store's listing or a chat card's pointer. Nothing is stored. */
  appPreview(params: import("../engine/apps").AppSource): import("../engine/apps").AppPreview;
  /**
   * Installs (or updates to) the app `appPreview` fetched, by its digest; `grant` holds every permission it asks for,
   * `asks` what the screen listed (`AppPreview.asks`): an install that adds more now is refused with `permissions-changed`.
   */
  appInstall(params: { stage?: string; digest: string; grant: string[]; asks?: string[] }): import("../engine/apps").InstalledAppView;
  /**
   * Installs the waiting update whose new permissions the person accepted; `sequence` and `added` what the screen listed
   * (`InstalledAppView.pending`): another update waiting now, or one that adds more, is refused with `permissions-changed`.
   */
  appUpdateAccept(params: { ref: string; sequence?: number; added?: string[] }): import("../engine/apps").InstalledAppView;
  /** The update check, now (the Apps page opened). Nothing is asked for with no app installed. */
  appCheckUpdates(): import("../engine/apps").AppCheckResult[];
  /** Uninstalls an app: its files, its record and its storage in every chat. */
  appUninstall(params: { ref: string }): void;
  /** Whether an installed app may run: `revoked` stops it, `removed` warns, `needs-files` waits for its files. No request. */
  appRunCheck(params: { ref: string }): import("../engine/apps").AppRunStatus;
  /**
   * Fetches an installed app's files again when they are not on this device (a restored profile), by its digest, checked
   * whole; `needs-files` when no source answers. `appEntry` does it by itself on the first open.
   */
  appFetchFiles(params: { ref: string }): import("../engine/apps").AppRunStatus;
  /** The runner's entry, from the bundle checked again; refused when revoked, and when removed unless `runAnyway`. */
  appEntry(params: { ref: string; runAnyway?: boolean }): import("../engine/apps").AppRunEntry;
  /** Refused with `stopped` once the version a frame runs (`digest`) is revoked, or removed unless run anyway: as its storage is. */
  appRunnable(params: { ref: string; digest?: string }): void;
  /** One file of an installed app (`ghostly.file(path)`). */
  appFile(params: { ref: string; path: string; digest?: string }): Uint8Array;
  /** Where that file lies in this device's file storage, for a client that hands its bytes over itself; null where it cannot. */
  appFileAt(params: { ref: string; path: string; digest?: string }): import("../engine/apps").AppFileAt | null;
  /** An app's storage in one scope: keys of up to 256 bytes, JSON values of up to 64 KiB, 5 MiB in all. `null`: no such key. */
  appStorageGet(params: { ref: string; scope: string; key: string; digest?: string }): { value: import("@ghostly/core").JsonValue } | null;
  appStorageSet(params: { ref: string; scope: string; key: string; value: unknown; digest?: string }): void;
  appStorageDelete(params: { ref: string; scope: string; key: string; digest?: string }): void;
  appStorageKeys(params: { ref: string; scope: string; digest?: string }): string[];
  /** An app's storage in every scope, as export files, offered before an uninstall. */
  appDataExport(params: { ref: string }): import("../engine/apps").AppDataExport[];
  /** `appDataExport` with each value as its stored JSON text, for a file written as is. */
  appDataExportText(params: { ref: string }): import("../engine/apps").AppDataExportText[];
  escrowPropose(params: EscrowProposeRequest): EscrowCommandResult;
  escrowJoin(params: EscrowJoinRequest): EscrowCommandResult;
  escrowStatus(params: { id: string; linkId?: string; refresh?: boolean; esploraUrl?: string }): EscrowView;
  escrowList(params?: { linkId?: string; state?: string }): EscrowView[];
  escrowFund(params: EscrowFundRequest): EscrowActionResult;
  escrowRelease(params: EscrowSettleRequest): EscrowActionResult;
  escrowRefund(params: EscrowSettleRequest): EscrowActionResult;
  escrowDispute(params: EscrowDisputeRequest): EscrowCommandResult;
  escrowArbitrate(params: EscrowArbitrateRequest): EscrowActionResult;
  escrowCancel(params: { id: string; linkId?: string; reason?: string }): EscrowCommandResult;
  escrowSweepPayout(params: EscrowSweepRequest): EscrowActionResult;
  escrowMarketPost(params: EscrowMarketPostRequest): EscrowMarketPostResult;
  escrowMarketList(params?: { linkId?: string; listingType?: PlsMarketListingType; search?: string }): PlsMarketListingFrame[];
  escrowMarketClose(params: { linkId: string; id: string }): EscrowMarketPostResult;
}

/** What the engine implements: any call may be answered asynchronously. */
export type EngineImplementation = {
  [M in keyof EngineApi]: EngineApi[M] extends (...args: infer A) => infer R ? (...args: A) => R | Promise<R> : never;
};

export type EngineMethod = keyof EngineApi;

/**
 * A range the contact's app asks of a served file (`app-range`): answered with `appRangeAnswer` under its `request`, the
 * engine's own number for this ask (not the contact's on the wire, which it may ask again under once cancelled).
 */
export interface AppRangeAsk { app: string; request: number; serve: string; file: string; offset: number; length: number }
type Params<M extends EngineMethod> = Parameters<EngineApi[M]> extends [infer P] ? P : undefined;

export interface RpcRequest<M extends EngineMethod = EngineMethod> {
  kind: "request";
  id: number;
  method: M;
  params: Params<M>;
}

/**
 * A client asks for a chat's or group's whole history: the host hands it to `EngineServer.history`, which sends it to
 * that client alone as a `messages` event, in order with what changes in it. Not an engine call: nothing answers it but
 * that event.
 */
export interface HistoryRequest {
  kind: "history";
  linkId: string;
}

/** What a client sends the server. */
export type ClientMessage = RpcRequest | HistoryRequest;

/**
 * A point in one engine's history changes (`EngineServer.historyMark`), as a `mark` event told it: `epoch` names the
 * engine, since another one (the extension's offscreen document, replaced) counts from nothing again.
 */
export interface AttachMark {
  epoch: string;
  mark: number;
}

export interface RpcResponse {
  kind: "response";
  id: number;
  result?: unknown;
  error?: string;
  code?: string;
}

/**
 * The finer sounds the engine can name (apps/ui/src/lib/cues.ts plays them, each in its category of Settings > Notifications
 * and sounds). On a "cue" event, the only sound of that event; on another event, the sound played instead of the
 * event's own when its category is on (a mention instead of a message, test coins instead of a coin).
 */
export type AttentionCue =
  | "request" | "failed" | "testcoins"
  | "shared" | "checked" | "sealed"
  | "knock" | "switched" | "back"
  | "downloaded" | "group";
/** Ephemeral UI feedback, never part of history or the initial snapshot. No private content. */
export interface AttentionEvent {
  id: string;
  /**
   * "cue": an event that had no sound before the categories; `cue` names it. "reaction": someone reacted to a message
   * of mine: a quiet notice at most, no sound, no unread count.
   */
  type: "message" | "sent" | "coin" | "confirmed" | "cue" | "reaction";
  at: number;
  /** The chat the event belongs to (its link id, `group:<id>` for a group), so a page can mute one chat. */
  linkId?: string;
  /** A group message that names me (or everyone): it may still notify in a muted group. */
  mention?: true;
  cue?: AttentionCue;
}
export type EngineEvent =
  | { kind: "attention"; event: AttentionEvent }
  | { kind: "state"; state: EngineState }
  /**
   * A chat's or group's history, whole; with `more`, only its newest page (a client attached with `newest`), the older
   * rows not sent: the client asks for them (`HistoryRequest`). `deleted`: the ids the engine deleted in a chat (its
   * `deletedIds`), when it has any: a list does not say a row went, and a removal no page heard (the extension's engine
   * runs with none open) would stay in a page's copy.
   */
  | { kind: "messages"; linkId: string; messages: StoredMessage[]; more?: true; deleted?: string[] }
  /** What changed in a history the client was sent whole already (`applyMessageChanges`): only those rows. */
  | ({ kind: "message-changes"; linkId: string } & MessageChanges)
  | { kind: "call-signal"; linkId: string; signal: string }
  /** A member's WebRTC signal for this side's session in a group's call without a call node (WISP 603), checked; never stored. */
  | { kind: "group-call-p2p-signal"; groupId: string; signal: GroupP2PCallSignalIn }
  /** Another page on this engine answered or declined the contact's call ringing in that chat: it rings here no more. */
  | { kind: "call-handled"; linkId: string }
  /** A contact's mini-app frame in a 1:1 chat (`apps/1`, WISP 1200 § In a chat), already checked; never stored. */
  | { kind: "app-frame"; linkId: string; event: import("@ghostly/core").AppFrameEvent }
  /** The contact's app asks for a range of a file this side's app serves (`appServe`): the page that served it answers. */
  | { kind: "app-range"; linkId: string; range: AppRangeAsk }
  /**
   * An update check of the installed mini-apps ran (WISP 1200 § Updates, § Takedowns), or one changed: read them again.
   * `stores`: whether the stores changed too (read them again then). Absent, from an engine before it: they may have.
   */
  | { kind: "apps-checked"; stores?: boolean }
  /**
   * To a client that attached for marks: every history change up to `mark` was sent to it, after its attach and as
   * changes settle. `skipped`, once after its attach: the chats it was sent nothing of, as unchanged since its `since`; each
   * one's newest page comes with its first change.
   */
  | ({ kind: "mark"; skipped?: string[] } & AttachMark)
  /**
   * The peer did not start: the profile's database did not open (`shared/idb.ts`). Sent to every client in place of
   * its first state; no state follows, and every call fails with the same words.
   */
  | { kind: "start-failed"; failure: import("./idb").ProfileOpenFailure }
  /**
   * This device is not the active one for the profile (WISP 06 § The gate): no engine runs, only device-link-only
   * mode. Sent to every client in place of its first state, and again when what the standby screen shows changes;
   * every engine call fails.
   */
  | { kind: "device-gate"; gate: import("../devices/gate").DeviceGateView };

/**
 * The pictures a posted state left out, as the ones that client was sent last: the profile's own (`settings.avatar`), and
 * by id each chat's and group edge's contact's (`peerAvatar`) and each group's (`picture`). The public profile pictures:
 * this profile's identities' by proof id (`identityProofs`) and its Nostr keys' by key (`nostrOwn`), and by chat id a
 * contact's identities' (`received`) and Nostr keys' (`nostr`), the same way (`shared/keptPictures`).
 */
export interface KeptPictures {
  avatar?: true; links?: string[]; edges?: string[]; groups?: string[];
  identityProofs?: string[]; nostrOwn?: string[]; received?: Record<string, string[]>; nostr?: Record<string, string[]>;
}

/**
 * The chats (`links`), group edges (`edges`) and groups a posted state left out as the ones that client was sent last:
 * each list here is every id of the state's list, in its order, and the state's list holds only the views that changed
 * or are new. An id the state's list lacks is the page's view from the state before (its pictures with it); an id no
 * longer here is gone. `members`: the groups the state's list holds without their member list, the one that client was
 * sent last (a message in a community changes its view, not its members): the page keeps it from the state before.
 */
export interface KeptViews { links?: string[]; edges?: string[]; groups?: string[]; members?: string[] }

/**
 * The payments a posted state left out as the ones that client was sent last: the state's `payments` holds only the
 * payments that changed or are new since, in the engine's order after the ones the page has; `gone` names the ones no
 * longer kept. The page keeps the rest from the state before. A state whose payments are in another order goes whole.
 */
export interface KeptPayments { gone: string[] }

/**
 * A state as a client across a copying boundary gets it (`copyingSink`, the extension's port): `payments` and `wallet`
 * are left out when they are the ones that client was sent last, and so is each payment that is (`keptPayments`), each
 * picture (`keptPictures`) and each chat's, group edge's and group's view (`keptViews`); the page keeps those. So are
 * the escrows when they are the ones that client was sent last (`keptEscrows`: an absent `escrows` alone means none).
 */
export type PostedState = Omit<EngineState, "payments" | "wallet"> & Partial<Pick<EngineState, "payments" | "wallet">> & { keptPictures?: KeptPictures; keptViews?: KeptViews; keptPayments?: KeptPayments; keptEscrows?: true };
/** What a page hears from the peer: an event, a state that may leave out what it already has, or an answer. */
export type PostedEvent = Exclude<EngineEvent, { kind: "state" }> | { kind: "state"; state: PostedState } | RpcResponse;
