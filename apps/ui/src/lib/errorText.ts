import { parseEngineError, type EngineErrorCode } from "@ghostly/core";
import type { Translate, TranslationKey } from "../contexts/I18nContext";
import { formatAmount } from "./amount";
import { english } from "./english";
import type { WalletNetwork } from "./platform";
import { SERVICE_LOCKED } from "./serviceWindows";
import { satsIn } from "../components/NetworkTag";

/*
 * An error said in the app's language. The engine, the platform layer and the extension throw plain English (they
 * run outside the page, or in a CLI, and their messages go to logs and bots as they are), and the page used to show
 * that English as it came. Here the known ones are matched and said with the page's `t()`; one this table does not
 * know is shown as it came, so nothing is hidden. The English stays in the thrown error for logs and details.
 */

type Params = Record<string, string | number>;
interface Rule {
  match: RegExp;
  /** The title: what happened, in a few words. */
  key: TranslationKey;
  /**
   * What goes into the translation, from the match's named groups (all of them, as they are, by default). `{{unit}}` is
   * there too: the sats of the network the error is shown for (NetworkTag `satsIn`), "test sats" on Testnet.
   */
  params?: (groups: Record<string, string>, t: Translate) => Params;
  /** The next line under the title: what to do, or what is safe ("Nothing was sent"). */
  next?: TranslationKey;
  /**
   * Where a nested `reason` group goes: the next line ("next"), or the title when it is known ("title"; `key` is then
   * the title when it is not). Said in the language when known, as it came when a person can read it, else only in
   * the detail behind the ⓘ: never English engine text inside a translated sentence.
   */
  reason?: "next" | "title";
  /** The error as it was thrown goes to the detail behind the ⓘ too: what it names (a member, an epoch) is for whoever debugs. */
  detail?: true;
  /** Why, in the language, behind the ⓘ: the line stays short (a rule with no `reason` only). */
  info?: TranslationKey;
}

/**
 * An error in parts: a title, maybe a next line, and behind the ⓘ the why in the language (`info`) and the English when
 * part of it is not said (`detail`).
 */
export interface ErrorParts { title: string; next?: string; detail?: string; info?: string }

const exact = (text: string, key: TranslationKey, next?: TranslationKey): Rule => ({ match: new RegExp(`^${text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`), key, ...(next && { next }) });

/** A payment method as the engine names it ("on-chain Bitcoin", "USDT support", ...): a name, but for the words. */
const railName = (rail: string, t: Translate) =>
  rail === "on-chain Bitcoin" ? t("errors.pay.onchain")
    : rail === "USDT support" ? "USDT"
      : rail === "the Ark payment capability" ? "Ark"
        : rail;

/** An amount of sats as the engine wrote it (digits, maybe with its own separators), written the app's way. */
const sats = (value: string, t: Translate) => formatAmount(Number(value.replace(/\D/g, "")), t.language ?? "en");

/** The words a "Could not read the …" line lists (arkWallet.ts, barkWallet.ts, sparkWallet.ts): each said in the language when known. */
const PARTS: Record<string, TranslationKey> = {
  address: "errors.wallet.part.address", balance: "errors.wallet.part.balance", "boarding address": "errors.wallet.part.boardingAddress",
  "coin expiry": "errors.wallet.part.coinExpiry", history: "errors.wallet.part.history", incoming: "errors.wallet.part.incoming",
  recoverable: "errors.wallet.part.recoverable", sync: "errors.wallet.part.sync",
};
const readParts = (parts: string, t: Translate) => parts.split(", ").map((part) => (PARTS[part] ? t(PARTS[part]) : part)).join(", ");

/**
 * The members a group waits on, as engine/groups.ts `growthBlocked` lists them ("Ana, Member q5zt8m3x and 2 more"), in
 * the app's language: an unnamed member as the app names one, "2 more" in its words, and the language's own list
 * (Intl.ListFormat). They were pasted whole, English commas and "and 2 more" in every language (agents#1593).
 */
function behindNames(text: string, t: Translate): string {
  const tail = text.match(/^([\s\S]+) and (\d+) more$/);
  const names = (tail ? tail[1] : text).split(", ").map((name) => {
    const key = name.match(/^Member ([a-z0-9]{8})$/)?.[1];
    return key ? t("group.member.unnamed", { key }) : name;
  });
  if (tail) names.push(t("errors.group.growMore", { count: Number(tail[2]) }));
  // Not in this build's TypeScript library, but in every browser the app runs in.
  const ListFormat = (Intl as unknown as { ListFormat?: new (locale: string, options: object) => { format(list: readonly string[]): string } }).ListFormat;
  try { if (ListFormat) return new ListFormat(t.language ?? "en", { style: "long", type: "conjunction" }).format(names); } catch { /* below */ }
  return names.join(", ");
}

/** A transport as the engine names it ("iroh/1"), as people call it: a name, the same in every language. */
const TRANSPORT_WORDS: Record<string, string> = { "webrtc/1": "WebRTC", "iroh/1": "Iroh", "hyperdht/1": "HyperDHT" };
const transportWord = (transport: string) => TRANSPORT_WORDS[transport] ?? transport;

/** How far a clock is off, as the engine words it ("6 minutes", "3 hours", "2 days"), in the app's durations. */
const DURATIONS: Record<string, TranslationKey> = { minutes: "connection.duration.minutes", hours: "connection.duration.hours", days: "connection.duration.days" };
const clockOff = ({ n, unit }: Record<string, string>, t: Translate): Params => ({ off: t(DURATIONS[unit]!, { n: Number(n) }) });

/** A copy the app could not save where the person chose (Android's document picker, apps/desktop android.rs). */
export const SAVE_REFUSED = /^(?:The file could not be saved there|Unreadable file path)$/;
/**
 * The same on Desktop (apps/desktop file_store.rs): the system's own English ("Permission denied (os error 13)", "No
 * space left on device (os error 28)"), or a place without a file name. Not a rule of its own: an io error is a save's
 * only where a save threw it (problemText.ts saveProblemLine).
 */
export const DESKTOP_SAVE_REFUSED = /^(?:.+ \(os error \d+\)|The chosen place has no file name)$/;

/**
 * A part that loads on demand (a wallet's library, the identity providers) whose file did not come: offline before the
 * worker kept it, or a deploy replaced it under an open tab. Each browser says it its own way (Chromium, WebKit, Firefox).
 */
export const PART_NOT_LOADED = /^(?:Failed to fetch dynamically imported module|error loading dynamically imported module)(?::[\s\S]*)?$|^Importing a module script failed\.?$/;

/** No room left in the storage that holds items for an away contact (WISP 404, engine/hold.ts): it sends once some are picked up. */
const HOLD_FULL_ITEMS = /^At most (?<max>\d+) items can wait for this contact\. Wait until some are picked up\.$/;
const HOLD_FULL_BYTES = /^Items waiting for this contact would exceed (?<max>\d+) MB\. Wait until some are picked up\.$/;
export const holdFull = (cause: unknown) => [HOLD_FULL_ITEMS, HOLD_FULL_BYTES].some((full) => full.test(rawError(cause)));

const NETWORK = "(?<network>Mainnet|Testnet)";
const HOST = "(?<host>[^\\s:/]+(?::\\d+)?)";

const RULES: readonly Rule[] = [
  // The extension's service worker and page (apps/extension/src).
  exact("The Ghostly peer did not start. Reopen the extension to retry.", "errors.extension.peerNotStarted"),
  exact("The Ghostly peer is unavailable. Reopen the extension to retry.", "errors.extension.peerUnavailable"),
  exact("Switching profiles…", "errors.extension.switchingProfiles"),
  exact("Ghostly needs the sign-in permission for this.", "errors.extension.signInPermission"),
  { match: /^Sign-in (?:was )?cancelled\.?$/, key: "errors.extension.signInCancelled" },
  exact("Could not open a wallet", "errors.extension.openWallet"),
  exact("Could not open the service", "errors.extension.openService"),
  exact("Could not open a tab", "errors.extension.openTab"),
  exact("Not a payment link", "errors.extension.notPaymentLink"),
  // The OIDC wait, the web popup's (proofs/oidc/popup.ts) and the app's (apps/desktop/src/oidc.rs).
  exact("Sign-in timed out. Try again.", "errors.extension.signInTimedOut", "errors.extension.signInTimedOutNext"),

  // The app's opener, its file saving and its Android host (apps/desktop: commands.rs, android.rs,
  // GhostlyHostPlugin.kt). Their reasons stay English, behind the ⓘ.
  { match: /^No app on this phone opens this link$/, key: "errors.host.noApp", next: "errors.host.noAppNext", detail: true },
  { match: /^Not a (?:web|Ghostly project) link$/, key: "errors.host.openFailed", next: "errors.host.openFailedNext", detail: true },
  { match: SAVE_REFUSED, key: "errors.host.saveFailed", next: "errors.host.saveFailedNext", detail: true },
  { match: /^(?:The Android host is not ready|Not from Android's main thread)$/, key: "errors.app.stillStarting", detail: true },

  // The page's way to the peer and its services (packages/browser/src/platform).
  exact("Ghostly is starting…", "errors.app.starting"),
  exact("Ghostly is still starting. Try again in a moment.", "errors.app.stillStarting"),
  // A call the peer was answering when it went away (an extension's offscreen restart, Clear all data or a profile
  // switch in another tab): the old peer may have done it before it went, so it says to look before trying again.
  exact("Lost the Ghostly peer", "errors.app.lostPeer", "errors.app.lostPeerNext"),
  // One that keeps what it does before it answers (a file, a forward, an edit…), which the next peer may send: never said
  // lost, it says to look in the chat before doing it again.
  exact("Ghostly went away before this was confirmed", "errors.app.maybeSent", "errors.app.maybeSentNext"),
  { match: PART_NOT_LOADED, key: "errors.app.partNotLoaded", next: "app.pageNotLoaded.hint", detail: true },
  // A call whose storage write the browser refused for want of space (engine/server.ts): a group made, a text sent. A
  // forward's copy that found no room (engine/forwards.ts forwardError) says Desktop's io error the same way.
  { match: /^Not enough space on this device \((?:QuotaExceededError(?:: [\s\S]*)?|No space left on device[\s\S]*)\)$/, key: "errors.app.noRoom", next: "errors.app.noRoomNext", detail: true },
  // A write the browser threw away for want of room (packages/browser/src/shared/idb.ts `committed`).
  exact("This device has no room left to save this", "errors.app.noRoomToSave", "errors.app.noRoomToSaveNext"),
  // A call refused in limited mode (packages/browser/src/engine/node.ts LIMITED_MODE_ERROR): the banner's own words, and what to do.
  exact("Ghostly could not check which device is active yet. This works once it can.", "devices.limited.title", "errors.app.limitedNext"),
  // A no in the host's question (Chrome's prompt, Desktop's dialog), from Share or a card's Allow: it can be asked again.
  exact("Ghostly needs your permission to reach that local address", "errors.app.localAddress", "errors.app.localAddressNext"),
  // The Share form's address checks (packages/core http.ts parseLocalTarget; the CLI matches the English) and its name
  // check (engine/node.ts addService): what is wrong, then what to type.
  exact("Not a valid URL", "errors.services.badAddress", "errors.services.addressNext"),
  exact("Only http and https targets are supported", "errors.services.webOnly", "errors.services.addressNext"),
  exact("Credentials in the target URL are not supported", "errors.services.noCredentials", "errors.services.addressNext"),
  exact("Only services on this machine can be shared (localhost, 127.0.0.1 or [::1])", "errors.services.thisComputer", "errors.services.addressNext"),
  exact("The target cannot contain a query or fragment", "errors.services.noQuery", "errors.services.addressNext"),
  exact("Port 0 is not a port a web app can listen on", "errors.services.portZero", "errors.services.addressNext"),
  exact("Give the service a name", "errors.services.name"),
  exact("Pick a Lightning card first", "errors.app.pickCard"),
  exact("This client cannot install updates", "errors.app.installUpdates"),
  exact("That update is no longer available", "errors.app.updateGone"),
  exact("This browser cannot wake Ghostly while it is closed.", "errors.app.wakeUnsupported"),
  exact("Your signer holds a different key than this identity. Nothing was published.", "errors.app.signerKey"),
  exact("Connect to an updated peer to send files", "errors.files.updatedPeerToSend"),
  exact("Connect to an updated peer first", "errors.files.updatedPeerFirst"),
  exact("That recording cannot be sent as a voice message", "errors.files.notVoice"),
  // A picture whose metadata could not be removed, refused before it is sent (packages/core pictureMetadata.ts).
  exact("This picture cannot be sent: Ghostly could not remove the details saved in it, like where it was taken", "errors.files.pictureMetadata", "errors.files.pictureMetadataNext"),
  // A video whose metadata could not be removed, refused before it is sent (packages/core videoMetadata.ts).
  exact("This video cannot be sent: Ghostly could not remove the details saved in it, like where it was recorded", "errors.files.videoMetadata", "errors.files.videoMetadataNext"),
  // An audio file whose tags could not be removed, refused before it is sent (packages/core audioMetadata.ts).
  exact("This audio cannot be sent: Ghostly could not remove the details saved in it, like where it was recorded", "errors.files.audioMetadata", "errors.files.audioMetadataNext"),
  exact("This file cannot be retried", "errors.files.cannotRetry"),
  exact("This file is no longer here", "errors.files.gone"),
  { match: /^Not enough space on your contact's device for this file \((?<free>.+) free\)\.$/, key: "errors.files.noRoom", next: "errors.files.noRoomNext" },
  // A sent file the contact's app refused (packages/core chatFiles.ts `refusalText`): it can be sent again.
  { match: /^Not enough space on your contact's device \((?<free>.+) free\)$/, key: "errors.files.noRoom", next: "errors.files.refused.noRoomFree" },
  exact("Not enough space on your contact's device", "errors.files.noRoom", "errors.files.refused.makeRoom"),
  exact("Your contact has too many files waiting. Try again later.", "errors.files.refused.tooMany", "errors.files.refused.tryLater"),
  exact("The file arrived damaged and was deleted. Send it again.", "errors.files.refused.damaged", "errors.files.refused.sendAgain"),
  exact("Not accepted in time", "errors.files.refused.expired", "errors.files.refused.sendAgain"),
  // One the contact had accepted that then got no byte there for a week: it was answered, it did not arrive.
  exact("Not delivered in time. Send it again.", "errors.files.notDelivered", "errors.files.refused.sendAgain"),
  exact("Your contact could not take this file", "errors.files.refused.other", "errors.files.refused.sendAgain"),
  // A file that ended without arriving here, and a sent one never delivered (packages/core chatFiles.ts): why as the
  // status, the next step behind the ⓘ. The system's reason for a file not stored stays English, as the detail.
  exact("The file arrived damaged and was deleted. Ask for it again.", "errors.files.refused.damaged", "errors.files.askAgain"),
  exact("The offer expired", "errors.files.offerExpired", "errors.files.askAgain"),
  exact("Cancelled by the sender", "chat.file.cancelled", "errors.files.askAgain"),
  // A 1:1 file declined or cancelled, by the contact (chatFiles.ts `refusalText`) or here: the status says what, the ⓘ who.
  exact("Declined by your contact", "chat.file.declined", "errors.files.declinedThere"),
  exact("Cancelled by your contact", "chat.file.cancelled", "errors.files.cancelledThere"),
  exact("You declined it", "chat.file.declined", "errors.files.declinedHere"),
  exact("You cancelled it", "chat.file.cancelled", "errors.files.cancelledHere"),
  // A file said on the DHT floor that ended here before it came (packages/browser engine/fileDesk.ts): why this device
  // refused its offer, or its week ran out. Its sender still has it, and its next offer takes the bubble over.
  exact("No room on this device for this file", "errors.files.noRoomHere", "errors.files.floor.noRoomNext"),
  exact("Too many files are waiting here", "errors.files.floor.tooMany", "errors.files.floor.tooManyNext"),
  exact("It was refused here", "errors.files.floor.refused", "errors.files.askAgain"),
  exact("It did not come within a week", "errors.files.floor.notInAWeek", "errors.files.askAgain"),
  // Accept on an offer larger than the room left now (engine/fileDesk.ts `accept`): it keeps waiting, its room shown.
  // One that fits the free space but not beside the files still coming: waiting for them, or cancelling one, makes room.
  { match: /^No room on this device for this file beside the files still coming \((?<left>.+) left of (?<free>.+) free\)$/, key: "errors.files.noRoomBesideComing", next: "errors.files.noRoomBesideComingNext" },
  { match: /^No room on this device for this file \((?<free>.+) free\)$/, key: "errors.files.noRoomHere", next: "errors.app.noRoomNext" },
  // A group's file every holder served damaged (packages/browser groupFiles.ts DAMAGED): the group is asked, not a contact.
  exact("Every copy of this file arrived damaged and was deleted. Ask for it again later.", "errors.files.refused.damaged", "errors.files.askGroupAgain"),
  // A received file this device had no room for (packages/core chatFiles.ts `storeFailure`): named QuotaExceededError
  // by the engine, whatever the storage said; the older lines as each storage worded it (OPFS, IndexedDB, Desktop).
  { match: /^Could not store the file: (?:This device has no space left for the file|This device has no room left to save this|QuotaExceededError[\s\S]*|[\s\S]*No space left on device[\s\S]*)$/, key: "errors.files.noRoomHere", next: "errors.files.noRoomHereNext", detail: true },
  { match: /^Could not store the file: [\s\S]+$/, key: "errors.files.storeFailed", next: "errors.files.askAgain", detail: true },
  exact("Not delivered in time", "errors.files.notDelivered", "errors.files.sendWhenBack"),
  exact("Your contact asked for the same part of this file too many times", "errors.files.askedTooOften", "errors.files.refused.sendAgain"),
  { match: /^That file is too large for your contact's app \(max (?<max>.+)\)\. Larger files need an updated Ghostly on their side\.$/, key: "errors.files.tooLargeForContact", next: "errors.files.tooLargeForContactNext" },
  { match: /^That file is too large \(max (?<size>.+)\)\.$/, key: "chat.fileTooLarge" },
  exact("That is too large to paste. Send it with + → Document.", "errors.files.pasteTooLarge"),
  // A paste the app's clipboard commands refused (apps/desktop/src/clipboard.rs). The system's reason stays English, behind the ⓘ.
  exact("That picture is too large to paste", "errors.files.pasteTooLarge"),
  exact("The clipboard's picture is damaged", "errors.files.pasteDamaged", "errors.files.pasteDamagedNext"),
  exact("Clipboard unavailable", "errors.files.clipboardUnavailable", "errors.files.clipboardUnavailableNext"),
  exact("That paste is gone. Paste it again.", "errors.files.pasteGone", "errors.files.pasteGoneNext"),
  // Another app's drop the platform held (Linux Desktop), refused as a paste would be (lib/pastedFiles.ts).
  exact("That is too large to drop. Send it with + → Document.", "errors.files.dropTooLarge"),
  exact("That drop is gone. Drop it again.", "errors.files.dropGone", "errors.files.dropGoneNext"),
  { match: /^Could not read the pasted file: [\s\S]+$/, key: "errors.files.pasteFileUnreadable", next: "errors.files.pasteFileUnreadableNext", detail: true },
  // A file being sent whose copy could not be read (packages/core chatFiles.ts): picked with + or dropped, not pasted.
  { match: /^Could not read the file: [\s\S]+$/, key: "errors.files.unreadable", next: "errors.files.unreadableNext", detail: true },
  // A large file this device had no room to copy before sending it (platform/services.ts): nothing was kept to send again.
  exact("Not enough space on this device to send it", "errors.files.noRoomToSend", "errors.files.noRoomToSendNext"),
  // A large file whose page went while it was copied in (platform/services.ts `settleCutCopies`): nothing kept to send again.
  exact("The app closed before the file was copied", "errors.files.copyCut", "errors.files.copyCutNext"),
  // A file forwarded that is still arriving here, or whose bytes are gone (engine/forwards.ts `copyForForward`).
  exact("The file has not arrived yet", "errors.files.notArrived", "errors.files.notArrivedNext"),
  exact("The file is not on this device any more", "errors.files.notHere", "errors.files.notHereNext"),
  // A stored file with fewer bytes here than its size says: a forward's copy of one cut short (engine/forwards.ts), a
  // file read for a backup or a move to another device (lib/backupFile.ts, lib/handoffProfile.ts, shared/storedFiles.ts).
  exact("The file is shorter than it says", "errors.files.incomplete"),
  exact("This device cannot decode the recording", "errors.files.cannotDecodeRecording"),
  exact("The video took too long", "errors.files.videoTooSlow"),
  { match: HOLD_FULL_ITEMS, key: "errors.hold.fullItems", next: "errors.hold.fullNext" },
  { match: HOLD_FULL_BYTES, key: "errors.hold.fullBytes", next: "errors.hold.fullNext" },
  // A held message sent again with no storage to hold it, or a contact that stopped allowing it (engine/node.ts, hold.ts).
  exact("Held messages need S3 storage (Profile → Backups) and a contact that allows them.", "errors.hold.needsStorage", "errors.hold.needsStorageNext"),

  // A chat's native transport (packages/browser/src/engine/node.ts): its listener lent to another chat, or not started.
  exact("Listener given to a chat in use: this one was quiet. Open this chat to take one back; your messages and transport identity are saved.", "errors.transport.listenerGiven"),
  exact("Listener released for another chat. Open this chat to restore it; your messages and transport identity are saved.", "errors.transport.listenerReleased"),
  exact("Native adapter could not start. Reopen this chat to retry.", "errors.transport.adapterFailed"),
  // A chat's or group's transport choice the engine refuses (packages/browser/src/engine/transportOps.ts): one this app
  // does not run, or one whose listener is not up (Iroh's relay out of reach). It showed in English in every language.
  // The chat's link refuses one in longer words (packages/core ghostlink.ts `setTransportPreference`): the same refusal.
  { match: /^Transport unavailable(?: in this runtime)?$/, key: "errors.transport.unavailable", next: "errors.transport.unavailableNext" },
  // A chat's dial (packages/core ghostlink.ts), the connection panel's line: no transport in common, or none that
  // connected, or a contact whose app cannot switch. The engine's sentence stays behind the ⓘ.
  { match: /^No transport both apps allow is available yet$/, key: "errors.transport.noneInCommon", next: "errors.transport.allowAnotherNext", detail: true },
  { match: /^(?:No permitted transport could connect|no permitted transport connected)$/, key: "errors.transport.noneConnected", next: "errors.transport.allowAnotherNext", detail: true },
  // A transport change that did not land (packages/core ghostlink.ts `prepareSwitch`, transportSwitch.ts): why, as the
  // dial it tried said it, and the next step. lib/transportEvents.ts takes the switch's own words off for a short line.
  { match: /^Transport change failed: (?<reason>[\s\S]+?)\.? Retry or choose another transport\.$/, key: "errors.transport.switchFailed", reason: "title" },
  { match: /^(?<transport>webrtc\/1|iroh\/1|hyperdht\/1|WebRTC|Iroh|HyperDHT) did not connect in time$/, key: "errors.transport.switchSlow", next: "errors.transport.switchRetryNext", detail: true, params: ({ transport }) => ({ transport: transportWord(transport) }) },
  { match: /^Transport change timed out(?:\. Your previous connection is kept when available; retry or choose another transport\.)?$/, key: "errors.transport.switchTimedOut", next: "errors.transport.switchRetryNext", detail: true },
  exact("Transport change cancelled", "errors.transport.switchCancelled"),
  { ...exact("Transport preferences do not overlap. Enable fallback or choose the same supported transport on both sides.", "errors.transport.noOverlap", "errors.transport.noOverlapNext"), detail: true },
  { match: /^Peer native address unavailable(?:; reconnect WebRTC once to exchange endpoints)?$/, key: "errors.transport.noAddress", next: "errors.transport.noAddressNext", detail: true },
  // No WebRTC between the two apps: the contact's app says it once it uses the chat; no WebRTC session can ask for it.
  { match: /^Peer native address unavailable; the contact's app has not given it yet$/, key: "errors.transport.noAddress", next: "errors.transport.noAddressWait", detail: true },
  // A native dial that failed (native/transports/hyperdht/endpoint.mjs, apps/desktop paired_transport.rs).
  { match: /^Native connection limit reached$/, key: "errors.transport.slotsFull", next: "errors.transport.slotsFullNext", detail: true },
  { match: /^HyperDHT handshake timed out$/, key: "errors.transport.handshakeTimedOut", detail: true },
  { match: /^Noise handshake failed$/, key: "errors.transport.handshakeFailed", detail: true },
  // The same dial as its own runtime fails it on this side (native/transports iroh_transport.rs, iroh-web; apps/desktop
  // hyperdht.rs, paired_transport.rs; endpoint.mjs; desktop/nativeTransports.ts; hyperdht's own errors and its stream's).
  { match: /^(?<transport>Iroh|HyperDHT) connection timed out$/, key: "errors.transport.switchSlow", next: "errors.transport.dialSlowNext", detail: true },
  { match: /^Native stream timed out$/, key: "errors.transport.streamSlow", next: "errors.transport.dialSlowNext", detail: true },
  // The contact's endpoint destroys a dial past its two channels (endpoint.mjs `attach`): the dialer reads a reset.
  { match: /^connection reset by peer$/, key: "errors.transport.dialRefused", next: "errors.transport.dialRefusedNext", detail: true },
  { match: /^Native channel closed$/, key: "errors.transport.dialClosed", next: "errors.transport.dialRefusedNext", detail: true },
  { match: /^PEER_NOT_FOUND: [\s\S]*$/, key: "errors.transport.peerNotFound", next: "errors.transport.peerNotFoundNext", detail: true },
  // Seen but not answering (HyperDHT's own errors): a frozen or asleep app keeps its record fresh, and is still dialled.
  { match: /^(?:PEER_CONNECTION_FAILED|BAD_HOLEPUNCH_REPLY|HOLEPUNCH_[A-Z_]+): [\s\S]*$/, key: "errors.transport.peerNotAnswering", next: "errors.transport.peerNotAnsweringNext", detail: true },
  // The Desktop's HyperDHT runtime (apps/desktop/src/hyperdht.rs): a dial while its own redial runs, the runtime gone.
  { match: /^A native connection attempt is already running$/, key: "errors.transport.dialInFlight", next: "errors.transport.dialInFlightNext", detail: true },
  { match: /^(?:HyperDHT endpoint closed|HyperDHT runtime stopped|Native runtime stopped)$/, key: "errors.transport.runtimeStopped", next: "errors.transport.runtimeStoppedNext", detail: true },
  { match: /^HyperDHT failed$/, key: "errors.transport.runtimeFailed", next: "errors.transport.switchRetryNext", detail: true },
  { match: /^Native channel did not reach the application$/, key: "errors.transport.notReachedApp", next: "errors.transport.switchRetryNext", detail: true },
  // What the engine stores when a switch failed with no reason (engine/node.ts, transportLog.ts).
  exact("It did not connect", "errors.transport.didNotConnect"),
  { match: /^The peer closed this connection\. Check that both transport preferences allow a common transport, then reconnect\.$/, key: "errors.transport.peerClosed", next: "errors.transport.peerClosedNext", detail: true },
  { match: /^Your contact needs an updated app to negotiate a transport change\.$/, key: "errors.transport.cannotSwitch", next: "errors.transport.cannotSwitchNext", detail: true },
  // Why a chat cannot call right now (packages/core ghostlink.ts `callsUnavailable`): the title of its call buttons.
  exact("Calls need a live connection", "calls.needLive"),
  exact("Your contact's app cannot take calls", "calls.contactCannot"),
  exact("Your contact needs an updated Ghostly for calls", "calls.contactOutdated"),
  exact("Calls are not available in this app", "calls.unavailableHere"),
  // engine/node.ts `viewOf`: a blocked contact's chat (`setContactBlocked`).
  exact("You blocked this contact. Unblock them to call", "calls.contactBlocked", "calls.contactBlockedNext"),
  // engine/fileDesk.ts `BLOCKED_FILE`: Ask again, Resume or Accept on a file still coming from a blocked contact.
  exact("You blocked this contact. Unblock them to receive it", "calls.contactBlocked", "chat.file.blockedNext"),
  // In a call: why a screen share failed (packages/react useWebRTC.ts `screenShareErrorMessage`), the call window's
  // alert, and why the share button is off (`screenShareUnavailable`; apps/ui/src/desktop/nativeCalls.ts on Linux).
  exact("Screen sharing is blocked. Allow screen recording for this app in your system's privacy settings.", "calls.share.blocked", "calls.share.blockedNext"),
  exact("There is no screen to share", "calls.share.noScreen"),
  exact("Screen sharing is not available here", "calls.share.notHere"),
  exact("Could not share the screen. Try again.", "calls.share.failed", "calls.share.failedNext"),
  exact("Your contact's app cannot show a screen in this call", "calls.share.contactCannot"),
  exact("Screen sharing is not available on Linux yet", "calls.share.notOnLinux"),
  // Why a group's call button is off on the Linux Desktop (apps/ui/src/desktop/groupCallSupport.ts).
  exact("Group calls aren't on Linux yet: join from app.ghostly.tools in a browser", "calls.noGroupOnLinux"),
  exact("All native connection slots are in use. This chat takes one once a chat live over one has been quiet for 2 minutes. Disconnect a native connection in another chat to free one now.", "errors.transport.slotsFull", "errors.transport.slotsFullNext"),
  // Its listener, which did not start or stopped (packages/browser/src/platform: hyperdhtRelay.ts, irohWeb.ts; the
  // Iroh WASM's own, native/transports/iroh-web/src/lib.rs). A browser sees no status on a refused WebSocket, so a
  // relay that leaves this app's origin out reads "unreachable" too.
  exact("Could not reach the HyperDHT relay", "errors.transport.hyperdhtUnreachable", "errors.transport.hyperdhtUnreachableNext"),
  exact("The HyperDHT relay did not answer", "errors.transport.hyperdhtSilent", "errors.transport.hyperdhtCheckNext"),
  exact("The HyperDHT relay closed the connection", "errors.transport.hyperdhtClosed", "errors.transport.hyperdhtCheckNext"),
  exact("The HyperDHT relay did not let this chat listen", "errors.transport.hyperdhtRefused", "errors.transport.hyperdhtRefusedNext"),
  exact("Iroh endpoint is stopped", "errors.transport.irohStopped"),
  exact("Iroh relay unreachable", "errors.transport.irohUnreachable", "errors.transport.irohUnreachableNext"),
  // A contact's Iroh relay this device does not dial (irohWeb.ts, apps/desktop paired_transport.rs): not a public https
  // one nor one of the person's own, or, with Hide my IP from contacts on, not one of theirs.
  exact("The contact's Iroh relay is not one this device dials", "errors.transport.irohRelayNotDialled", "errors.transport.irohRelayNotDialledNext"),
  exact("The contact is not on one of this profile's Iroh relays", "errors.transport.irohNotOwnRelay", "errors.transport.irohNotOwnRelayNext"),
  // "The codes match" refused: the connection changed or closed after the code was shown (packages/core pairedSession.ts,
  // ghostlink.ts `confirmPair`).
  { match: /^(?:The connection changed\. )?Compare the current code again\.$/, key: "errors.verify.codeChanged", next: "errors.verify.codeChangedNext" },
  exact("The connection closed. Compare again after reconnecting.", "errors.verify.closed", "errors.verify.closedNext"),

  // A send or an edit a chat refused (engine/node.ts sendMessage, editMessage, replyRef; platform/useChat.ts).
  { match: /^Message exceeds (?<max>\d+) UTF-8 bytes\.$/, key: "errors.chat.tooLong", next: "errors.chat.tooLongNext" },
  exact("Message too long once encoded. Shorten it or send it as a file.", "errors.chat.tooLong", "errors.chat.tooLongNext"),
  // A text within the DHT's 256 bytes that its envelope, ratchet and receipt still do not fit (core dhtDelivery.ts).
  exact("Text and authentication exceed the DHT packet budget. Shorten the message.", "errors.chat.dhtTooLong", "errors.chat.dhtTooLongNext"),
  { match: /^This message was edited (?<max>\d+) times, the most one takes\.$/, key: "errors.chat.editTooMany", next: "errors.chat.editTooManyNext" },
  { match: /^That message (?:is not in this chat, or )?cannot be replied to$/, key: "errors.chat.replyGone", next: "errors.chat.replyGoneNext" },
  // A forward of a message deleted meanwhile, or of none (engine/node.ts forwardMessages).
  exact("That message is not in this chat", "errors.chat.messageGone", "errors.chat.messageGoneNext"),
  exact("No message to forward", "errors.chat.forwardNone", "errors.chat.forwardNoneNext"),
  // A chat made or joined that the storage had no room for (lib/storage.ts ensureSession).
  exact("There is no room left on this device for a new chat", "errors.chat.noRoom", "errors.chat.noRoomNext"),
  // An invite whose own seed is another contact's chat here (lib/storage.ts ensureSession): no real invite reuses one.
  exact("This invite's keys belong to another chat on this device", "join.invalid"),
  exact("Someone else joined with this invite first. Ask your contact for a new one.", "pairing.reason.taken"),
  exact("Chat has been burned", "chat.compat.burned"),

  // Cashu and Lightning in the wallet (packages/browser/src/engine/wallet.ts).
  exact("That is not a valid mint URL", "errors.cashu.badMintUrl"),
  exact("Mints must use https", "errors.cashu.mintHttps"),
  exact("Enter an amount in sats", "errors.cashu.enterAmount"),
  { match: /^Amounts above (?<max>[\d.,\s\u00a0\u202f]+) sats are not supported$/, key: "errors.cashu.amountTooHigh", params: ({ max }, t) => ({ max: sats(max, t) }) },
  { match: new RegExp(`^Could not reach ${HOST}\\. Check the address: it should be a Cashu mint\\.$`), key: "errors.cashu.unreachable", next: "errors.cashu.unreachableNext" },
  { match: new RegExp(`^${HOST} has not paid its test coins yet: they show up here once it does$`), key: "errors.cashu.testCoinsPending", next: "errors.cashu.testCoinsPendingNext" },
  { match: new RegExp(`^Ecash from ${HOST} is not accepted$`), key: "errors.cashu.mintNotAccepted" },
  { match: new RegExp(`^${HOST} did not answer$`), key: "errors.cashu.noAnswer" },
  exact("No mint configured", "errors.cashu.noMint"),
  { match: /^No mint could create an invoice: (?<reason>[\s\S]+)$/, key: "errors.cashu.noInvoice", reason: "next" },
  exact("This wallet has no test mint to ask for test coins", "errors.cashu.noTestMint"),
  exact("Select a configured mint", "errors.cashu.selectMint"),
  exact("That is not a valid ecash token", "errors.cashu.badToken"),
  // Redeeming a token whose keyset its mint does not have (cashu-ts): a crafted token, or one of a keyset the mint dropped.
  { match: /^Keyset '[^']*' is not a keyset of this mint$/, key: "errors.cashu.unknownKeyset", next: "errors.cashu.unknownKeysetNext" },
  exact("Add a mint in Settings first", "errors.cashu.addMint"),
  exact("Not enough sats in your wallet", "errors.cashu.notEnough"),
  { match: /^Not enough sats in your wallet: (?<amount>\d[\d.,\s']*?) sats leave room for the fee$/, key: "errors.cashu.notEnoughForFee", params: ({ amount }, t) => ({ room: sats(amount, t) }) },
  exact("None of your mints can pay an invoice with no amount", "errors.cashu.mintsNoAnyAmount", "errors.cashu.mintsNoAnyAmountNext"),
  exact("This invoice is already being paid", "errors.cashu.alreadyPaying"),
  exact("The mint quoted another amount than this invoice's. Nothing was paid.", "errors.cashu.quoteMismatch", "errors.cashu.quoteMismatchNext"),
  // Also a browser wallet's (paymentAdapters/providers/webln.ts).
  exact("That is not an invoice this wallet can pay", "errors.cashu.cannotPayInvoice"),
  exact("A Lightning payment from this wallet is still in flight: wait for it to settle, then remove the wallet.", "errors.cashu.inFlight", "errors.cashu.inFlightNext"),
  // A failed payment and what came back: "<why> The sats are back in your wallet[, less N sats the mint kept as its fee]."
  { match: /^(?<reason>[\s\S]+?) The sats are back in your wallet, less (?<fee>\d+) sats? the mint kept as its fee\.$/, key: "errors.cashu.notPaid", reason: "title", next: "errors.cashu.backInWalletLessFee" },
  { match: /^(?<reason>[\s\S]+?) The sats are back in your wallet\.$/, key: "errors.cashu.notPaid", reason: "title", next: "errors.cashu.backInWallet" },
  // With its period on its own (wallet.ts), without it as a chat request's line (payments.ts).
  { match: /^The Lightning payment did not go through\.?$/, key: "errors.cashu.lightningFailed" },

  // Payments in a chat (packages/browser/src/engine/payments.ts, paymentAdapters/walletInstances.ts).
  exact("Cashu is off in this chat", "errors.pay.cashuOff"),
  { match: /^Both peers need (?<rail>USDT support|the Ark payment capability|Bark|Fedimint|Spark|on-chain Bitcoin) on a connected data link$/, key: "errors.pay.bothNeed", params: ({ rail }, t) => ({ rail: railName(rail, t) }) },
  { match: new RegExp(`^Join a federation first \\(Wallet → New → ${NETWORK} Fedimint\\)$`), key: "errors.pay.joinFederation" },
  { match: new RegExp(`^You have no ${NETWORK} (?<method>.+) wallet: create one in Wallet → New$`), key: "errors.pay.youHaveNone", params: ({ network, method }, t) => ({ network, method: railName(method, t) }) },
  // A payment of a network this profile has no wallet of, as node.ts names it: said as the line above.
  { match: new RegExp(`^This is a ${NETWORK} payment, and you have no (?:Mainnet|Testnet) (?<method>.+) wallet: create one in Wallet → New$`), key: "errors.pay.youHaveNone", params: ({ network, method }, t) => ({ network, method: railName(method, t) }) },
  { match: new RegExp(`^Your contact has no ${NETWORK} (?<method>.+) wallet$`), key: "errors.pay.contactHasNone", params: ({ network, method }, t) => ({ network, method: railName(method, t) }) },
  { match: new RegExp(`^${NETWORK} (?<method>.+) is off in this chat$`), key: "errors.pay.offHere", params: ({ network, method }, t) => ({ network, method: railName(method, t) }) },
  { match: /^(?<method>Cashu|Lightning) is not allowed by both of you here$/, key: "errors.pay.notBoth" },
  exact("Your contact allowed neither Cashu nor Lightning in this chat", "errors.pay.contactAllowsNeither"),
  exact("Your contact took no Cashu or Lightning last time. Try again once the chat is live", "errors.pay.contactTookNone", "errors.pay.contactTookNoneNext"),
  exact("Your contact is offline. Nothing was sent: pay once the chat is live.", "errors.pay.contactAway", "errors.pay.contactAwayNext"),
  exact("Cashu and Lightning are off in this chat", "errors.pay.bothOff"),
  exact("A request to the group is paid in Cashu or over Lightning", "errors.pay.groupRails"),
  exact("Unknown payment request", "errors.pay.unknownRequest"),
  exact("Review and explicitly approve this payment before sending", "errors.pay.reviewFirst"),
  exact("This request is no longer open", "errors.pay.requestClosed"),
  exact("A Lightning payment for this request is still pending", "errors.pay.lightningPending"),
  exact("You already paid this request", "errors.pay.alreadyPaid"),
  exact("Already paid by another member of the group", "errors.pay.paidByOther"),
  exact("Another member of the group is paying it", "errors.pay.payingByOther"),
  exact("The payment was refused", "errors.pay.refused"),
  // A refused send whose ecash came back (payments.ts refusedLine): why, and what came back, less the mint's fee.
  { match: /^Refused: (?<reason>[\s\S]+?)\. (?<amount>\d+) sats? came back; the mint kept (?<fee>\d+) as its fee\.$/, key: "errors.pay.refused", reason: "next", next: "errors.pay.refusedLessFee", params: ({ amount, fee }, t) => ({ amount: formatAmount(Number(amount), t.language ?? "en"), fee: formatAmount(Number(fee), t.language ?? "en") }) },
  { match: /^Refused: (?<reason>[\s\S]+?)\. All (?<amount>\d+) sats? came back\.$/, key: "errors.pay.refused", reason: "next", next: "errors.pay.refusedAllBack", params: ({ amount }, t) => ({ amount: formatAmount(Number(amount), t.language ?? "en") }) },
  { match: /^Refused: (?<reason>[\s\S]+?)\. The sats came back\.$/, key: "errors.pay.refused", reason: "next", next: "errors.pay.refusedBack" },
  exact("This request cannot be paid over Lightning in this chat", "errors.pay.noLightningHere"),
  exact("No way of paying this request is allowed in this chat", "errors.pay.noWayHere"),
  exact("The invoice does not match the requested amount", "errors.pay.invoiceMismatch"),
  { match: /^The Lightning fee \((?<fee>\d+) sats\) is too high$/, key: "errors.pay.feeTooHigh" },
  exact("Nothing to take back", "errors.pay.nothingToTakeBack"),
  exact("The federation has not answered yet: try again in a moment", "errors.pay.federationSilent"),
  // The Cashu side of Take it back: said in the button's words, as the Fedimint side above.
  exact("Nothing to reclaim", "errors.pay.nothingToTakeBack"),
  { match: /^Your contact does not accept (?<method>.+) in this chat$/, key: "errors.pay.contactRefuses", params: ({ method }, t) => ({ method: railName(method, t) }) },
  exact("This request cannot be paid from another wallet", "errors.pay.notFromOtherWallet"),
  exact("You are offline", "errors.pay.offline"),
  // What a payee's app sends back for a payment it did not take, on the payer's bubble; a USDT receipt's, on the payee's.
  exact("Too many payments at once: send it again in a minute", "errors.pay.busy", "errors.pay.busyNext"),
  exact("This ecash does not pay the request: the amount or the mint differs", "errors.pay.ecashMismatch", "errors.pay.ecashMismatchNext"),
  exact("This transaction already paid another request", "errors.pay.txUsed"),
  exact("Too many open USDT requests of this amount: wait for one to be paid", "errors.pay.usdtTooMany", "errors.pay.usdtTooManyNext"),
  // A group's pay to one member the engine refused, its member list stale (engine/communityPay.ts): the list's own words.
  exact("Payments are turned off in this group.", "errors.group.paymentsOff"),
  exact("They are no longer in this group", "errors.group.memberGone"),
  exact("They take no way of paying this device allows.", "payments.group.why.noWay"),
  exact("This is a Mainnet payment (real money): a Testnet wallet never pays it. Use a Mainnet wallet.", "errors.pay.wrongNetworkMainnet", "errors.pay.wrongNetworkMainnetNext"),
  exact("This is a Testnet payment (test coins): a Mainnet wallet never pays it. Use a Testnet wallet.", "errors.pay.wrongNetworkTestnet", "errors.pay.wrongNetworkTestnetNext"),
  { match: /^This pays with real money: confirm it with Send real money first\. Nothing was sent\.$/, key: "errors.pay.confirmRealFirst", next: "errors.pay.confirmRealFirstNext", params: (_, t) => ({ button: t("payments.confirmReal.send") }) },
  { match: /^Could not create the (?<label>.+?) wallet: (?<reason>[\s\S]+)\. Nothing was saved; try again\.$/, key: "errors.pay.createFailed", reason: "next", next: "errors.pay.createFailedNext", params: ({ label }, t) => ({ label: railName(label, t) }) },

  // What a Lightning source, another rail or a Lightning address answered when a payment failed (paymentAdapters/**, core/lnurl.ts), and what a chat payment was refused or closed with.
  exact("No route to the recipient within the fee limit", "errors.lightning.noRoute"),
  exact("Not enough outbound liquidity in the node's channels", "errors.lightning.noLiquidity"),
  exact("The node gave up finding a route", "errors.lightning.gaveUp"),
  exact("The recipient refused the payment (unknown or already paid invoice)", "errors.lightning.recipientRefused"),
  exact("The payment failed", "errors.lightning.failed"),
  { match: /^The payment failed: (?<reason>[\s\S]+)$/, key: "errors.lightning.failedBecause", reason: "next" },
  exact("The payment was canceled", "errors.lightning.canceled"),
  exact("The node did not answer in time", "errors.lightning.nodeTimedOut"),
  exact("The payment did not go through", "errors.lightning.didNotGoThrough"),
  exact("No answer from the source. It is being checked; nothing is paid again.", "errors.lightning.noAnswerChecking"),
  exact("No answer from the source, and it cannot be asked: check this payment in the wallet itself. It is never paid again.", "errors.lightning.noAnswerUnaskable", "errors.lightning.noAnswerUnaskableNext"),
  exact("Interrupted. It is being checked; nothing is paid again.", "errors.lightning.interrupted"),
  exact("This invoice is already paid", "errors.lightning.alreadyPaid"),
  { match: /^That invoice is for (?<network>\S+), a test network: pay it from a Testnet wallet$/, key: "errors.lightning.testInvoiceOnMainnet", next: "errors.lightning.testInvoiceOnMainnetNext" },
  exact("This is a Bitcoin invoice (real money): test sats pay one only through the public test mint. Nothing was sent.", "errors.lightning.realInvoiceOnTestnet", "errors.lightning.realInvoiceOnTestnetNext"),
  exact("This quote is no longer valid: check the invoice again", "errors.lightning.quoteGone"),
  exact("The Lightning source changed: check the invoice again", "errors.lightning.sourceChanged"),
  exact("That is not a Lightning invoice", "errors.lightning.notInvoice"),
  exact("Invoices without an amount are not supported", "errors.lightning.noAmount"),
  { match: /^The wallet refused the payment: (?<reason>[\s\S]+)$/, key: "errors.lightning.walletRefused", reason: "next" },
  { match: /^The payment did not reach the wallet: (?<reason>[\s\S]+)$/, key: "errors.lightning.notReached", reason: "next" },
  { match: /^The wallet said the payment failed \((?<reason>[\s\S]+)\), and cannot confirm it yet$/, key: "errors.lightning.failedUnconfirmed", reason: "next", next: "errors.lightning.failedUnconfirmedNext" },
  exact("Could not reach the wallet's relay", "errors.lightning.relayUnreachable"),
  exact("The wallet's relay did not answer", "errors.lightning.relaySilent"),
  exact("The wallet's relay closed the connection", "errors.lightning.relayClosed"),
  { match: /^The browser wallet did not pay: (?<reason>[\s\S]+)$/, key: "errors.lightning.browserDidNotPay", reason: "next" },
  { match: /^Not enough in the browser wallet \((?<amount>\d+) sats\)$/, key: "errors.lightning.browserNotEnough", params: ({ amount }, t) => ({ amount: sats(amount, t) }) },
  { match: /^The Lightning fee \((?<fee>\d+) sats\) is above your limit \((?<max>\d+)\)$/, key: "errors.lightning.feeAboveLimit", params: ({ fee, max }, t) => ({ fee: sats(fee, t), max: sats(max, t) }) },
  { match: /^Not enough sats in the Breez wallet \((?<have>\d+); (?<need>\d+) needed\)$/, key: "errors.lightning.breezNotEnough", params: ({ have, need }, t) => ({ have: sats(have, t), need: sats(need, t) }) },
  exact("This federation has no Lightning gateway online", "errors.lightning.noGateway"),
  { match: /^The gateway's fee \((?<fee>\d+) sats\) is above your maximum$/, key: "errors.lightning.gatewayFee", params: ({ fee }, t) => ({ fee: sats(fee, t) }) },
  { match: /^Not enough in this federation \((?<have>[\d.,\s\u00a0\u202f]+) sats; (?<need>[\d.,\s\u00a0\u202f]+) needed\)$/, key: "errors.lightning.federationNotEnough", params: ({ have, need }, t) => ({ have: sats(have, t), need: sats(need, t) }) },
  { match: /^Insufficient (?<rail>Ark|Bark|Spark) balance$/, key: "errors.rails.notEnough" },
  exact("Could not prepare this Ark payment. Check funds, address and provider.", "errors.rails.arkPrepare"),
  { match: /^The (?<rail>Bark|Spark) fee exceeds your limit$/, key: "errors.rails.feeAboveLimit" },
  { match: /^(?<rail>Bark|Spark) payment outcome unknown$/, key: "errors.rails.outcomeUnknown" },
  { match: /^The (?<rail>Bark|Spark) fee changed\. Create a new review$/, key: "errors.rails.feeChanged" },
  { match: /^(?<rail>Bark|Spark) balance changed\. Create a new review$/, key: "errors.rails.balanceChanged" },
  exact("The Bark server did not take this payment. Nothing was sent.", "errors.rails.barkNotTaken"),
  exact("Spark did not take this payment. Nothing was sent.", "errors.rails.sparkNotTaken"),
  exact("The Spark invoice has expired", "errors.rails.sparkInvoiceExpired"),
  exact("USDT RPC rejected the operation", "errors.rails.usdtRejected"),
  exact("Token or gas balance changed. Create a new review", "errors.rails.usdtBalanceChanged"),
  exact("Account nonce changed. Create a new review", "errors.rails.usdtNonceChanged"),
  exact("No signed transaction was submitted. Create a new review.", "errors.rails.usdtNotSubmitted", "errors.rails.usdtNotSubmittedNext"),
  exact("Transaction reverted. Tokens were not sent; gas was spent.", "errors.rails.usdtReverted", "errors.rails.usdtRevertedNext"),
  { match: /^Not enough confirmed sats: (?<available>\d+) available, (?<needed>\d+) needed with the fee$/, key: "errors.rails.bitcoinNotEnough", next: "errors.rails.bitcoinNotEnoughNext", params: ({ available, needed }, t) => ({ available: sats(available, t), needed: sats(needed, t) }) },
  { match: /^The fee \((?<fee>\d+) sats\) is above your limit of (?<max>\d+)$/, key: "errors.rails.bitcoinFeeAboveLimit", params: ({ fee, max }, t) => ({ fee: sats(fee, t), max: sats(max, t) }) },
  { match: /^The node refused the transaction: (?<reason>[\s\S]+)$/, key: "errors.rails.nodeRefusedTx", reason: "next" },
  exact("Your node cannot estimate a fee yet. Nothing was sent.", "errors.rails.noFeeEstimate"),
  { match: /^Your node did not send it: (?<reason>[\s\S]+)$/, key: "errors.rails.nodeDidNotSend", reason: "next" },
  exact("Another transaction spent these coins: this payment can never confirm", "errors.rails.conflicted"),
  exact("The Bitcoin source that prepared this payment is not connected. Nothing was sent.", "errors.rails.sourceGone", "errors.rails.sourceGoneNext"),
  exact("This payment was never approved: nothing was sent", "errors.rails.neverApproved"),
  { match: /^Not enough in this federation: (?<have>[\d.,\s\u00a0\u202f]+) sats$/, key: "errors.rails.federationHas", params: ({ have }, t) => ({ have: sats(have, t) }) },
  exact("Not enough in this federation any more", "errors.rails.federationNotEnoughNow"),
  exact("Taken back: the sats are in your wallet again", "errors.rails.takenBack"),
  exact("Nothing was spent", "errors.rails.nothingSpent"),
  exact("Interrupted before it reached your contact: the sats came back", "errors.rails.interruptedBack"),
  exact("Canceled before it was funded", "errors.rails.canceledUnfunded"),
  // A Cashu payment whose swap the mint proved never happened (paymentAdapters/cashu.ts NEVER_REACHED_MINT).
  exact("The payment never reached the mint: nothing was sent, and the sats are back in your wallet. You can pay again.", "errors.rails.cashuNeverReached", "errors.rails.cashuNeverReachedNext"),
  exact("Only whole amounts in sats are supported", "errors.pay.wholeSats"),
  exact("Unknown payment", "errors.pay.unknownPayment"),
  exact("The mint did not confirm the ecash", "errors.pay.mintDidNotConfirm"),
  exact("your contact closed it", "errors.pay.contactClosed"),
  exact("your contact removed the wallet it was paid to", "errors.pay.contactRemovedWallet"),
  exact("Fedimint is off in this chat", "errors.pay.fedimintOff"),
  exact("This app has no Fedimint wallet", "errors.pay.noFedimint"),
  exact("Unsupported amount", "errors.pay.unsupportedAmount"),
  exact("These notes are from a federation I have not joined", "errors.pay.notesUnknownFederation"),
  exact("These notes are worth less than a sat", "errors.pay.notesTooSmall"),
  exact("These notes were already redeemed", "errors.pay.notesRedeemed"),
  exact("These notes were already received", "errors.pay.notesReceived"),
  exact("The server took too long to answer", "errors.lnurl.tooSlow"),
  exact("No way to reach the network here", "errors.lnurl.noNetwork"),
  { match: /^(?<host>[^\s:/]+\.[^\s:/]+(?::\d+)?) refused: (?<reason>[\s\S]+)$/, key: "errors.lnurl.refused", reason: "next" },
  { match: /^(?<host>[^\s:/]+\.[^\s:/]+(?::\d+)?) answered HTTP (?<status>\d+)$/, key: "errors.lnurl.http" },
  { match: /^(?<host>[^\s:/]+\.[^\s:/]+(?::\d+)?) did not answer with JSON$/, key: "errors.lnurl.noJson" },
  { match: /^(?<host>[^\s:/]+\.[^\s:/]+(?::\d+)?) did not answer with JSON \(HTTP (?<status>\d+)\)$/, key: "errors.lnurl.noJsonStatus" },
  { match: /^(?<domain>\S+) did not answer with a pay request$/, key: "errors.lnurl.noPayRequest" },
  { match: /^(?<domain>\S+) did not answer with an invoice$/, key: "errors.lnurl.noInvoice" },
  exact("The invoice the service answered with has already expired", "errors.lnurl.invoiceExpired"),
  // An invoice for another amount than the one chosen, or for any amount (lnurl.ts parseInvoiceCallback): nothing was
  // paid; the amounts the service and the person named go behind the ⓘ.
  { match: /^The invoice asks for (?:any amount|[\d,]+ sats), not the [\d,]+ sats you chose$/, key: "wallet.lightning.mismatch", next: "errors.lnurl.mismatchNext", detail: true },

  // Groups (packages/core/src/groupSession.ts and groupCommunity.ts, packages/browser/src/engine/groups.ts and
  // community.ts): why a group stopped (its notice, the line under its name, its row in the list), what a send or an
  // edit was refused for, and what the members panel, the leave dialog and a group's link answer.
  exact("You were removed from this group", "errors.group.removed"),
  // A name, picture or hub setting the group's meta refuses (packages/core/src/groupMeta.ts, engine/node.ts).
  { match: /^A group's name is 1 to (?<max>\d+) characters( on one line)?$/, key: "errors.group.name", next: "errors.group.nameNext" },
  exact("This picture cannot be used", "errors.group.picture", "errors.group.pictureNext"),
  exact("This hub setting cannot be used", "errors.group.hubSetting"),
  exact("You left this group", "errors.group.left"),
  { match: /^Member (?<member>\S+) holds a different membership history for epoch (?<epoch>\d+)\. Membership changes are halted; the admin must re-form the group\.$/, key: "errors.group.forkedMember", next: "errors.group.forkedNext", detail: true },
  { match: /^The admin signed two different changes after epoch (?<epoch>\d+)\. Membership changes are halted; the admin must re-form the group\.$/, key: "errors.group.forkedAdminChanges", next: "errors.group.forkedNext", detail: true },
  { match: /^The admin signed changes on two branches after epoch (?<epoch>\d+)\. Membership changes are halted; the admin must re-form the group\.$/, key: "errors.group.forkedAdminBranches", next: "errors.group.forkedNext", detail: true },
  // Any other fork the session names, and the engine's word for one it did not name.
  { match: /^(?<reason>[\s\S]+?)\. Membership changes are halted; the admin must re-form the group\.$/, key: "errors.group.forked", next: "errors.group.forkedNext", detail: true },
  { match: /^The membership history forked$/, key: "errors.group.forked", next: "errors.group.forkedNext" },
  exact("Two members let people in at the same moment and yours did not count. Asking to be let in again…", "errors.group.lost", "errors.group.lostNext"),
  exact("You are no longer in this group", "errors.group.noLonger"),
  exact("You are not in this group yet", "errors.group.notYet"),
  exact("You are not in this group", "errors.group.notIn"),
  exact("Nothing to send", "errors.group.nothingToSend"),
  exact("Message exceeds 16 KiB", "errors.group.tooLong"),
  exact("This epoch's key has not arrived yet. Wait for a member to catch you up.", "errors.group.keyNotHere", "errors.group.keyNotHereNext"),
  exact("Only your own messages can be edited", "errors.group.editOwnOnly"),
  exact("This message was edited too many times", "errors.group.editTooMany"),
  exact("This message is too old to edit: its epoch's key is gone", "errors.group.editTooOld"),
  exact("An edit cannot be empty", "errors.group.editEmpty"),
  exact("Too long to edit in this group", "errors.group.editTooLong"),
  // An edit or a delete for everyone the engine refuses (engine/groupEdits.ts; a 1:1 chat's chatOps.ts says the same):
  // a text that reads as a join notice, or a message deleted, or under a key held before a removal, while its edit or menu was open.
  exact("Only your own text messages can be edited", "errors.group.editOwnOnly"),
  exact("An edit cannot be empty. Delete the message instead.", "errors.group.editEmpty", "errors.group.editEmptyNext"),
  exact("An edit cannot read as a join notice.", "errors.group.editJoinNotice", "errors.group.editJoinNoticeNext"),
  exact("This message is from before you were removed and invited back, and can't be edited now", "errors.group.editOldKey", "errors.group.oldKeyNext"),
  exact("Only your own messages can be deleted for everyone", "errors.group.removeOwnOnly"),
  exact("This message is from before you were removed and invited back, and can't be deleted for everyone now", "errors.group.removeOldKey", "errors.group.oldKeyNext"),
  // An admin's edit adding @everyone to a message sent before it was the admin (engine/groupEdits.ts).
  exact("This message was sent before you were the group's admin: an edit of it cannot mention everyone. Send a new message to mention everyone.", "errors.group.editEveryoneBeforeAdmin", "errors.group.editEveryoneBeforeAdminNext"),
  exact("Only the admin can invite", "errors.group.adminInvites"),
  // An Invite, Remove, Hand over or Rotate on a device where managing the group is off (packages/core/src/groupCommits.ts).
  exact("Managing this group is off on this device. Turn on Manage groups from this device first.", "errors.group.adminOff", "errors.group.adminOffNext"),
  exact("This contact is already a member", "errors.group.alreadyMember"),
  { match: /^A group holds (?<max>\d+) members at most$/, key: "errors.group.full" },
  exact("This contact is not connected right now. Invite them when they are online.", "errors.group.contactAway", "errors.group.contactAwayNext"),
  exact("Their app does not take part in groups: they need an updated Ghostly first.", "errors.group.hubsNeedUpdate", "errors.group.needsGroupsNext"),
  exact("The contact who invited you is not connected. Try again when they are.", "errors.group.inviterAway", "errors.group.inviterAwayNext"),
  exact("You are the admin and nobody else in the group is online to take over. Try again when a member is, or make someone the admin first.", "errors.group.adminAlone", "errors.group.adminAloneNext"),
  exact("Nobody in the group is connected right now to take your leave. Try again in a moment.", "errors.group.nobodyForLeave", "errors.group.nobodyForLeaveNext"),
  exact("Nobody in the group is connected right now to take the hand-over. Try again in a moment.", "errors.group.nobodyForAdmin", "errors.group.nobodyForLeaveNext"),
  exact("Only the admin can share a link to the group", "errors.group.adminShares"),
  exact("This is not a link to a group", "errors.group.notALink", "errors.group.notALinkNext"),
  exact("This group is joined with its current link", "errors.group.currentLink"),
  // A group's link the engine refuses for a group already here (engine/groups.ts joinGroupByLink).
  exact("You have an invitation to this group. Answer it first.", "errors.group.invitedFirst", "errors.group.invitedFirstNext"),
  exact("You are out of this group and its history is still here. Delete it from this device to join with a link.", "errors.group.noLonger", "errors.group.outKeptNext"),
  exact("This link names a private group of yours, not a community", "errors.group.privateNotCommunity", "errors.group.privateNotCommunityNext"),
  // A group's link pasted or opened while Ghostly is set offline (engine/node.ts joinGroupByLink).
  exact("Go online to join a group", "errors.group.offline", "errors.group.offlineNext"),
  exact("Only the admin can change the members of this group", "errors.group.adminMembers"),
  exact("Only the admin can renew the group's secret", "errors.group.adminRotate"),
  exact("Only the admin can hand the admin role over", "errors.group.adminHandOver"),
  exact("Only the admin can do that", "errors.group.adminOnly"),
  exact("Make someone else the admin before leaving", "errors.group.adminFirst"),
  exact("This member has left the group. Make someone else the admin.", "errors.group.heirLeft", "errors.group.heirLeftNext"),
  // Hand over admin, Remove or a hub choice confirmed for a member whose leave or removal came in meanwhile (core groupSession/groupCommunity).
  exact("Not a member", "errors.group.memberGone"),
  exact("Only the admin can change the group's picture", "errors.group.adminPicture"),
  exact("Only the admin can rename the group", "errors.group.adminRename"),
  exact("Only the admin can choose the group's hubs", "errors.group.adminHubs"),
  exact("Only the admin can replace or turn off the group's link", "errors.group.adminLink"),
  exact("This group has reached its membership history limit. Create a new group.", "errors.group.chainFull", "errors.group.chainFullNext"),
  exact("This group runs through hubs, which their app does not take part in: they need an updated Ghostly first.", "errors.group.hubsNeedUpdate", "errors.group.hubsNeedUpdateNext"),
  { match: /^Their app takes groups of (?<max>\d+) at most: they need an updated Ghostly first\.$/, key: "errors.group.legacyApp", next: "errors.group.legacyAppNext" },
  { match: /^A group grows past (?<max>\d+) only when everyone is on an updated Ghostly\. Not seen updated yet: (?<names>[\s\S]+)\.$/, key: "errors.group.growNeedsUpdates", next: "errors.group.growNeedsUpdatesNext", params: ({ max, names }, t) => ({ max, names: behindNames(names, t) }) },
  exact("Share the group's link with them: anyone who opens it joins", "errors.group.shareLinkInstead"),
  { match: /^At most (?<max>\d+) members can be pinned as hubs$/, key: "errors.group.hubsPinned" },
  exact("A community group chooses its hubs by itself", "errors.group.communityHubs"),
  // Files in groups (packages/browser/src/engine/groupFiles.ts, node.ts `sendGroupFile`, platform/services.ts).
  // The wait is a minute (a minute's pace) or the minutes left of the longer window (`mayAnnounce`).
  { match: /^You sent many files to this group just now\. Wait a minute\.$/, key: "errors.group.filesPaced", next: "errors.group.filesPacedNext" },
  { match: /^You sent many files to this group just now\. Wait (?<minutes>\d+) minutes\.$/, key: "errors.group.filesPaced", next: "errors.group.filesPacedNextMinutes" },
  exact("Not enough space on this device for this file", "errors.group.fileNoRoom", "errors.group.fileNoRoomNext"),
  exact("An empty file cannot go to a group", "errors.group.fileEmpty"),
  exact("This app takes no group files", "errors.group.filesUnsupported", "errors.group.filesUnsupportedNext"),
  { match: /^A group takes files of up to (?<size>[\d.]+ [KMGT]?B)$/, key: "errors.group.fileTooLarge" },

  // Held items for an away contact (packages/browser/src/engine/hold.ts, WISP 404): a message's line, and the chat's hold
  // line and dialog. What the storage or the network answered goes behind the ⓘ: it is English, and often a status code.
  // No storage, a contact that stopped allowing it and no room left are above, with the files' (`HOLD_FULL_ITEMS`).
  exact("Held messages need S3 storage (Profile → Backups) and a pinned contact.", "errors.hold.needPinned", "errors.hold.needStorageNext"),
  { match: /^An item held for an away contact is at most (?<mb>\d+) MB\.$/, key: "errors.hold.tooLarge" },
  exact("The message is gone", "errors.hold.messageGone"),
  exact("The file is gone", "errors.hold.fileGone"),
  exact("The payment request is gone", "errors.hold.requestGone"),
  { match: /^Could not store the item: [\s\S]+$/, key: "errors.hold.storeFailed", next: "errors.hold.storeFailedNext", detail: true },
  { match: /^Stored, but could not tell the contact where: [\s\S]+$/, key: "errors.hold.pointerFailed", next: "errors.hold.retryNext", detail: true },
  exact("Held for its whole lifetime without being picked up. Retry to hold it again.", "errors.hold.expired", "errors.hold.retryNext"),
  exact("Your contact's app refused this item: it could not be verified as yours, or was too large for it. Retry to hold it again.", "errors.hold.contactRefused", "errors.hold.contactRefusedNext"),
  { match: /^Could not read the contact's pointer: [\s\S]+$/, key: "errors.hold.readFailed", next: "errors.hold.retryingNext", detail: true },
  exact("The contact holds items for you, but their address expired. They are handed out again when the contact is next online.", "errors.hold.addressExpired", "errors.hold.addressExpiredNext"),
  exact("Hide my IP from contacts is on: what your contact held for you waits on their storage until you turn it off.", "errors.hold.hiddenIp", "errors.hold.hiddenIpNext"),
  { match: /^Refused what the contact's storage offered: [\s\S]+$/, key: "errors.hold.refusedOffer", detail: true },
  // Sealed in the ratchet session the device this profile was on before shares with the contact (WISP 4xx § Held items): it
  // waits for the contact's app to seal it again, not for anything this device retries. Before the general pick-up rule.
  exact("Could not pick up held items: the contact's app sealed them for the device this profile was on before. They come once it seals them again for this one.", "errors.hold.sealedBefore", "errors.hold.sealedBeforeNext"),
  { match: /^Could not pick up held items: [\s\S]+$/, key: "errors.hold.pickUpFailed", next: "errors.hold.retryingNext", detail: true },
  { match: /^Refused a held item from the contact: [\s\S]+$/, key: "errors.hold.refusedItem", detail: true },
  { match: /^Picked up, but could not acknowledge: [\s\S]+$/, key: "errors.hold.ackFailed", detail: true },

  // Making a wallet, connecting its source and reading it (engine/node.ts, paymentAdapters/**): why a kind could not be made or offered, and what a card says while it connects.
  { match: /^(?:You already have a|There is already a) (?<network>Mainnet|Testnet) (?<kind>Cashu|Lightning|Ark|Bark|Spark|Bitcoin|Fedimint|USDT) wallet$/, key: "errors.wallet.alreadyHave" },
  { match: /^The (?<label>.+?) wallet did not come up\. Nothing was lost: try again\.$/, key: "errors.wallet.didNotComeUp" },
  exact("It did not answer in time", "errors.wallet.didNotAnswer"),
  exact("No mint answered", "errors.wallet.noMintAnswered"),
  // A mint that took a swap and has not answered (engine/wallet.ts SwapUnsettledError): nothing failed, and the next
  // line says what comes back. Three sentences, so it read as "Something went wrong" (or in English) without these.
  { match: new RegExp(`^${HOST} has not answered yet\\. The payment was not made\\. The sats set aside for it return to your wallet a few minutes after the mint answers\\.$`), key: "errors.wallet.mintSilent", next: "errors.wallet.mintSilentPayNext" },
  { match: new RegExp(`^${HOST} has not answered yet\\. The ecash is added to your wallet as soon as it does\\.$`), key: "errors.wallet.mintSilent", next: "errors.wallet.mintSilentRedeemNext" },
  exact("Paste the federation's invite code (fed11…)", "errors.wallet.pasteInvite"),
  { match: /^Choose a (?<kind>Lightning|Bitcoin) source that runs on (?<network>Mainnet|Testnet)$/, key: "errors.wallet.chooseSource" },
  exact("This wallet cannot be made here", "errors.wallet.cannotBeMade"),
  { match: /^No Lightning source runs on (?<network>Mainnet|Testnet) here yet$/, key: "errors.wallet.noLightningSource" },
  { match: /^No on-chain wallet runs on (?<network>Mainnet|Testnet) here yet$/, key: "errors.wallet.noOnchain" },
  exact("The Bark server is not answering", "errors.wallet.barkSilent"),
  exact("Could not join the federation: its guardians did not answer, or the invite code is not valid", "errors.wallet.joinFederation", "errors.wallet.joinFederationNext"),
  { match: /^That Ark provider runs on (?<actual>\S+), not (?<expected>\S+)$/, key: "errors.wallet.arkProviderNetwork" },
  { match: /^That Bark server does not run on (?<network>\S+)$/, key: "errors.wallet.barkServerNetwork" },
  { match: /^(?<chain>\S+) is a (?<network>Mainnet|Testnet) network: this is the (?<wallet>Mainnet|Testnet) (?<kind>Ark|Bark|Spark|USDT) wallet$/, key: "errors.wallet.wrongChain" },
  { match: /^Could not connect to (?<label>[^:]+): (?<reason>[\s\S]+)$/, key: "errors.wallet.couldNotConnect", reason: "next" },
  { match: /^Could not read the balance: (?<reason>[\s\S]+)$/, key: "errors.wallet.couldNotReadBalance", reason: "next" },
  // A Receive, or a chat request, on a Lightning card connected without invoice lookup (paymentAdapters/providers/lightningService.ts).
  { match: /^(?<label>.+?) cannot look up its invoices, so a payment to it would never be seen: receive with another Lightning card, or connect it with invoice lookup allowed$/, key: "errors.wallet.noLookup", next: "errors.wallet.noLookupNext" },
  { match: /^(?<id>\S+) is not available in this version of Ghostly$/, key: "errors.wallet.notInThisVersion" },
  { match: /^the Esplora server at (?<host>\S+) did not answer in (?<seconds>\d+) s$/, key: "errors.wallet.esploraSlow" },
  { match: /^the Esplora server at (?<host>\S+) did not answer \((?<reason>[\s\S]+)\)$/, key: "errors.wallet.esploraSilent", reason: "next" },
  { match: /^nothing answers at (?<host>\S+): the local Esplora server is not running$/, key: "errors.wallet.esploraLocal" },
  { match: /^the Esplora server at (?<host>\S+) answered (?<status>\d+): it is down or busy$/, key: "errors.wallet.esploraBusy" },
  { match: /^no public (?<network>\S+) Esplora server answered \((?<hosts>[^)]*)\): (?<reason>[\s\S]+)$/, key: "errors.wallet.esploraNonePublic", reason: "next" },
  { match: /^wrong network: the Esplora server at (?<host>\S+) is on (?<actual>.+), not (?<network>\S+)$/, key: "errors.wallet.esploraWrongNetwork" },
  { match: /^Connecting to (?<what>Ark|Bark|Spark|Ethereum)…$/, key: "errors.wallet.connecting" },
  { match: /^Connecting to (?<what>Ark|Bark|Spark|Ethereum)… (?<reason>[\s\S]+)$/, key: "errors.wallet.connectingBecause", reason: "next" },
  { match: /^Could not read the (?<parts>.+) from the Ark provider\. Last values may be stale\.$/, key: "errors.wallet.readFailedArk", next: "errors.wallet.readFailedNext", params: ({ parts }, t) => ({ parts: readParts(parts, t) }) },
  { match: /^Could not read the (?<parts>.+) from the Bark server\. Last values may be stale\.$/, key: "errors.wallet.readFailedBark", next: "errors.wallet.readFailedNext", params: ({ parts }, t) => ({ parts: readParts(parts, t) }) },
  { match: /^Could not read the (?<parts>.+) from Spark\. Last values may be stale\.$/, key: "errors.wallet.readFailedSpark", next: "errors.wallet.readFailedNext", params: ({ parts }, t) => ({ parts: readParts(parts, t) }) },
  exact("RPC unavailable. Balance may be stale.", "errors.wallet.rpcStale"),
  exact("Rate limited: the faucet is busy. Try again in a minute.", "errors.wallet.faucetBusy"),
  { match: /^The faucet did not answer: (?<reason>[\s\S]+)$/, key: "errors.wallet.faucetSilent", reason: "next" },
  { match: /^The faucet did not pay: (?<reason>[\s\S]+)$/, key: "errors.wallet.faucetDidNotPay", reason: "next" },

  // Profiles, backups and pictures (apps/ui/src/lib).
  // Add a device's They match after the enrollment ended, and Remove on a device that finished joining (engine/node.ts, devices/).
  exact("There are no digits to confirm", "errors.devices.digitsEnded", "errors.devices.digitsEndedNext"),
  exact("Only an enrollment that did not finish is removed here", "errors.devices.onlyUnfinished"),
  // Companion sync's Save companion (engine/companionPeer.ts): the code, key, secret or name pasted. They showed as thrown,
  // code first, in English in every language; which part was wrong stays behind the ⓘ.
  { match: /^companion-bad-key: [\s\S]+$/, key: "errors.devices.companionBadKey", next: "errors.devices.companionBadKeyNext", detail: true },
  { match: /^companion-bad-code: [\s\S]+$/, key: "errors.devices.companionBadCode", next: "errors.devices.companionBadCodeNext", detail: true },
  { match: /^companion-bad-secret: [\s\S]+$/, key: "errors.devices.companionBadSecret", next: "errors.devices.companionBadSecretNext", detail: true },
  { match: /^companion-secret-hidden: [\s\S]+$/, key: "errors.devices.companionBadSecret", next: "errors.devices.companionHiddenSecretNext", detail: true },
  exact("companion-bad-name: Enter a non-empty device name after ':'.", "errors.devices.companionEmptyName", "errors.devices.companionEmptyNameNext"),
  exact("companion-bad-name: Device name must be 64 characters or fewer.", "errors.devices.companionLongName"),
  exact("companion-self-key: Cannot pair this device with its own companion key.", "errors.devices.companionSelfKey", "errors.devices.companionBadKeyNext"),
  { match: /^companion-roster-full: A companion roster holds at most (?<max>\d+) devices\.$/, key: "errors.devices.companionFull", next: "errors.devices.companionFullNext" },
  // Its other codes (engine/companionPeer.ts): the saved settings and a device no longer paired; any code not read here
  // goes behind the ⓘ, not shown as thrown.
  { match: /^companion-not-initialized: /, key: "errors.devices.companionNotSetUp", next: "errors.devices.companionNotSetUpNext" },
  { match: /^companion-(?:not-found|deviceRevoked): /, key: "errors.devices.companionNotPaired" },
  { match: /^companion-(?:storeUnavailable|notLoaded): /, key: "errors.devices.companionStoreUnread", next: "errors.devices.companionStoreUnreadNext" },
  { match: /^companion-corrupt: /, key: "errors.devices.companionStoreDamaged", detail: true },
  { match: /^companion-unsupportedVersion: /, key: "errors.devices.companionStoreNewer", next: "errors.devices.companionStoreNewerNext" },
  { match: /^companion-[A-Za-z-]+: /, key: "errors.devices.companionRefused", detail: true },
  exact("Give the profile a name", "errors.profile.giveName"),
  exact("That profile already exists", "errors.profile.exists"),
  { match: /^The first profile cannot be (?:removed|deleted)$/, key: "errors.profile.firstStays" },
  exact("Switch to another profile first", "errors.profile.switchFirst"),
  exact("Unknown profile", "errors.profile.unknown"),
  exact("This profile is open in another window. Close it, then try again.", "errors.profile.openElsewhere"),
  exact("Could not delete this profile's data", "errors.profile.notDeleted", "errors.profile.notDeletedNext"),
  exact("Wrong lock password for that profile", "errors.profile.wrongPassword"),
  { match: /^Too many attempts\. Try again in (?<seconds>\d+) s$/, key: "lockScreen.tooManyAttempts" },
  exact("This backup does not hold a profile", "errors.profile.notABackup"),
  exact("Wrong passphrase, or the backup was changed", "errors.profile.wrongPassphrase", "errors.profile.wrongPassphraseNext"),
  exact("This is not a Ghostly backup", "errors.profile.notGhostlyBackup"),
  { match: /^This backup(?: is damaged: it was changed or cut short|'s database is malformed)$/, key: "errors.profile.damagedBackup", next: "errors.profile.damagedBackupNext" },
  exact("This backup is too large to restore", "errors.profile.backupTooLarge"),
  exact("A record of this profile is too large for a backup", "errors.profile.backupRecordTooLarge"),
  exact("This profile's data is too dense for a backup", "errors.profile.backupTooDense"),
  exact("This backup comes from a newer Ghostly; update to restore it", "errors.profile.newerBackup"),
  { match: /^Unsupported backup (?:encryption|format)$/, key: "errors.profile.unsupportedBackup" },
  exact("Use at least 12 characters for the backup passphrase", "errors.profile.shortPassphrase"),
  exact("This device has no storage for files", "errors.profile.noFileStorage", "errors.profile.noFileStorageNext"),
  exact("This device has no room left for this backup. Free some space, then try again.", "errors.profile.noRoom", "errors.profile.noRoomNext"),
  { match: /^Could not read the Ark wallet for the backup: (?<reason>[\s\S]+)$/, key: "errors.profile.arkBackup", reason: "next" },
  exact("This wallet has no recovery phrase to show", "errors.profile.noPhrase"),
  exact("This wallet has no backup file", "errors.profile.noBackupFile"),
  // Identity proofs (packages/browser/src/proofs): what failed, in a few words; the record, file or key it names behind
  // the ⓘ. "Made by another key" stays in the line: it is why the proof is refused.
  { match: /^This signature was made by another key(?: \([0-9A-F]+\))?, not the public key given\.$/, key: "errors.proof.otherKey", next: "errors.proof.otherKeyPgpNext", detail: true },
  { match: /^That signature was made by \S+, not the key you entered \([^)]*\)$/, key: "errors.proof.otherKey", next: "errors.proof.otherKeySshNext", detail: true },
  exact("The statement file was saved as UTF-16 or with a byte order mark: save it as UTF-8 and sign it again", "errors.proof.fileEncoding", "errors.proof.fileEncodingNext"),
  { match: /^No Ghostly TXT record at \S+(?: \(DNS changes can take a few minutes\))?$/, key: "errors.proof.noDnsRecord", next: "errors.proof.noDnsRecordNext", detail: true },
  { match: /^https:\/\/\S+ was not found$/, key: "errors.proof.fileNotFound", detail: true },
  { match: /^https:\/\/\S+ was not found: it was deleted, or not uploaded yet$/, key: "errors.proof.fileNotFound", next: "errors.proof.fileNotFoundNext", detail: true },
  { match: /^https:\/\/\S+ names no Ghostly proof$/, key: "errors.proof.fileNoProof", detail: true },
  // A domain proof's record or file that names something else, and the resolver or host that could not be asked
  // (packages/browser/src/proofs/domain.ts). A resolver line is thrown only once none answered, and a lookup that ran
  // out of time names the last one tried: the line says that none answered, its name goes behind the ⓘ.
  { match: /^The TXT record at \S+ is for another proof of this key$/, key: "errors.proof.dnsOtherProof", next: "errors.proof.dnsValueNext", detail: true },
  { match: /^The TXT record at \S+ names another Ghostly key: this proof was replaced or removed$/, key: "errors.proof.dnsOtherKey", next: "errors.proof.dnsValueNext", detail: true },
  { match: /^https:\/\/\S+ is for another proof of this key$/, key: "errors.proof.fileOtherProof", next: "errors.proof.fileValueNext", detail: true },
  { match: /^https:\/\/\S+ names another Ghostly key: this proof was replaced or removed$/, key: "errors.proof.fileOtherKey", next: "errors.proof.fileValueNext", detail: true },
  { match: /^https:\/\/\S+ is not a valid (?<kind>Ghostly|NIP-05) file$/, key: "errors.proof.fileInvalid", next: "errors.proof.fileInvalidNext", detail: true },
  { match: /^(?<domain>\S+) could not be reached\. The file must be served at exactly this address, without a redirect, with the header Access-Control-Allow-Origin: \*$/, key: "errors.proof.hostUnreachable", next: "errors.proof.hostUnreachableNext", detail: true },
  { match: /^(?:Quad9|Cloudflare|Google) could not be reached$/, key: "errors.proof.resolverUnreachable", next: "errors.proof.resolverNext", detail: true },
  { match: /^(?:Quad9|Cloudflare|Google) refused the lookup$/, key: "errors.proof.resolverRefused", next: "errors.proof.resolverNext", detail: true },
  { match: /^(?<domain>\S+) has no address$/, key: "errors.proof.noAddress", next: "errors.proof.noAddressNext", detail: true },
  { match: /^(?<domain>\S+) points to a private network address, so it was not contacted$/, key: "errors.proof.privateAddress", next: "errors.proof.privateAddressNext", detail: true },
  { match: /^[^:]+: (?<login>\S+) does not list the key that signed \([^)]*\)$/, key: "errors.proof.keyNotListed", detail: true },
  // Add's refusals for an SSH key proof (providers/ssh.ts, core sshsig.ts): what is wrong with the key, the account or the
  // pasted signature, then what to do. They read as they came, in English, in every language until 2026-11-15.
  exact("Paste your public key (the one line in ~/.ssh/id_ed25519.pub) or its SHA256: fingerprint", "errors.proof.sshNotKey", "errors.proof.sshNotKeyNext"),
  { match: /^Unsupported SSH key type(?: "[^"]*")?$/, key: "errors.proof.sshKeyType", next: "errors.proof.sshKeyTypeNext" },
  { match: /^RSA keys must be (?<min>\d+)-(?<max>\d+) bits$/, key: "errors.proof.sshRsaSize", next: "errors.proof.sshRsaSizeNext" },
  { match: /^Enter a (?<forge>GitHub|GitLab) username$/, key: "errors.proof.sshForgeLogin" },
  exact("Paste the whole signature, from -----BEGIN SSH SIGNATURE----- to -----END SSH SIGNATURE-----", "errors.proof.sshWholeSignature", "errors.proof.sshWholeSignatureNext"),
  { match: /^That signature is for "(?<namespace>[^"]*)", not "ghostly": run the command with -n ghostly$/, key: "errors.proof.sshNamespace", next: "errors.proof.sshNamespaceNext" },
  exact("The signature is not over this statement: copy the command again and sign exactly what it shows", "errors.proof.sshNotStatement", "errors.proof.sshNotStatementNext"),
  // Why a contact's proof failed this app's check, the first time or on the daily re-check (verify.ts, the providers'
  // verify(), core identityProofs.ts onPresent), and the refusals a contact's app sends back for mine. The account,
  // host or domain stays a value; an address or status code goes behind the ⓘ.
  { match: /^(?<forge>GitHub|GitLab) has no account (?<login>\S+)$/, key: "errors.proof.noAccount", next: "errors.proof.noAccountNext" },
  { match: /^(?<host>\S+) is limiting lookups; check again later$/, key: "errors.proof.hostLimiting", next: "errors.proof.laterNext" },
  { match: /^(?<domain>\S+) answered \d{3}$/, key: "errors.proof.hostAnswered", next: "errors.proof.laterNext", detail: true },
  { match: /^(?<domain>\S+) answered with a redirect; the file must be served at exactly https:\/\/\S+$/, key: "errors.proof.hostRedirect", next: "errors.proof.redirectNext", detail: true },
  exact("The record is no longer in the account's repository", "errors.proof.recordGone"),
  exact("The account is no longer on its server", "errors.proof.accountGone"),
  exact("The account's DID is not registered, or was deactivated", "errors.proof.didGone"),
  { match: /^The account's DID no longer resolves: .+$/, key: "errors.proof.didNoResolve", detail: true },
  exact("The account's DID could not be resolved", "errors.proof.didUnresolved", "errors.proof.laterNext"),
  exact("This DID is deactivated: its owner retired it", "errors.proof.didDeactivated"),
  // A DID's lookup that found no document it can use (proofs/did.ts, providers/did.ts previewOf): a DID card in a
  // message and the Add dialog's preview. The document's address stays a value.
  { match: /^No DID document at (?<url>https:\/\/\S+)$/, key: "errors.proof.didNoDocument" },
  { match: /^(?<url>https:\/\/\S+\/did\.json) is not JSON$/, key: "errors.proof.didNotJson" },
  exact("This DID lists no Ed25519, secp256k1 or P-256 key for authentication or assertionMethod, so it cannot sign", "errors.proof.didNoSigningKey"),
  exact("The proof file is not on the homeserver", "errors.proof.pubkyFileGone"),
  exact("The file on the homeserver is not this proof", "errors.proof.pubkyFileOther"),
  exact("This Pubky key has no records on the Pkarr relays", "errors.proof.pubkyNoRecords"),
  exact("The homeserver of this Pubky key has no records on the Pkarr relays", "errors.proof.pubkyHomeserverNoRecords"),
  exact("This Pubky key names no homeserver", "errors.proof.pubkyNoHomeserver"),
  // Add's field (core pubkyProofs.ts normalizePubkyKey).
  exact("That is not a Pubky key: 52 characters, like the one Pubky Ring shows", "errors.proof.pubkyNotKey", "errors.proof.pubkyNotKeyNext"),
  { match: /^Signed by another (?:Nostr|SSH) key$/, key: "errors.proof.otherKey" },
  exact("Invalid Nostr signature", "errors.proof.badSignature"),
  exact("The evidence is for another identity", "errors.proof.otherIdentity"),
  exact("This app cannot verify this kind of identity", "errors.proof.unsupportedKind"),
  exact("The proof lasts longer than this kind of identity allows", "errors.proof.tooLong"),
  exact("Offline: this identity cannot be checked now", "errors.proof.offline"),
  exact("The proof is dated in the future", "errors.proof.future"),
  exact("The proof key did not sign this conversation's challenge", "errors.proof.challenge"),
  exact("Its owner revoked this proof", "errors.proof.revoked"),
  exact("The proof has expired", "errors.proof.expired"),
  exact("Your contact's app cannot verify this kind of identity yet", "errors.proof.contactUnsupported"),
  exact("Your contact's app could not check it. Try again later.", "errors.proof.contactUnavailable", "errors.proof.laterNext"),
  exact("Your contact keeps too many identities from you already", "errors.proof.contactTooMany"),
  exact("Your contact keeps a newer proof of this identity from you", "errors.proof.contactNewer"),
  exact("That identity is no longer in your profile", "errors.proof.notInProfile"),
  exact("Your contact could not verify it", "errors.proof.contactRefused"),
  // The identity engine's own refusals (engine/identities.ts; the offline line also publicActivity.ts, nostrSocial.ts):
  // Check again or Show profile with the network off, a provider with no public profile, a 33rd identity, a share
  // racing the proof's expiry, a proof whose draft was dropped (too old, cancelled, a fifth begun).
  exact("Offline: turn the network on to check again", "errors.proof.offlineRecheck"),
  exact("Offline: turn the network on first", "errors.proof.offlineFirst"),
  exact("No public profile for this identity", "errors.proof.noPublicProfile"),
  exact("No public profile found", "errors.proof.publicProfileNotFound"),
  exact("Remove an identity first", "errors.proof.profileFull", "errors.proof.profileFullNext"),
  exact("This identity has expired. Make a new proof in your profile.", "errors.proof.identityExpired", "errors.proof.identityExpiredNext"),
  exact("This proof was started too long ago. Start again.", "errors.proof.draftGone", "errors.proof.draftGoneNext"),
  exact("Identities can be shared in paired chats only", "errors.proof.pairedOnly"),
  exact("Connect to this contact first", "errors.proof.connectFirst"),
  exact("This profile's data was cleared", "errors.proof.profileCleared"),
  exact("Unknown kind of identity", "errors.proof.unsupportedKind"),
  { match: /^Choose between 1 and (?<max>\d+) days$/, key: "errors.proof.validityDays" },
  // The Nostr cards' own refusals (engine/nostrSocial.ts, nostr/social.ts): Post, Update profile, Follow and Unfollow in
  // the publish dialog, and a load that failed, on the card and as the engine keeps it (`view.error`).
  exact("Publishing on Nostr is off. Turn it on in Identities → Nostr first.", "errors.nostr.publishOff", "errors.nostr.publishOffNext"),
  exact("No Nostr identity with this key in your profile", "errors.nostr.notOwn"),
  exact("This contact has not shared a verified Nostr identity with this key", "errors.nostr.notShared"),
  exact("No relay answered; publishing now could replace what you published elsewhere", "errors.relays.noneAnswered", "errors.nostr.noneAnsweredPublishNext"),
  exact("That is your own key", "errors.nostr.ownKey"),
  exact("That is not a Nostr public key", "errors.nostr.notKey"),
  exact("That is not a Nostr note", "errors.nostr.notNote"),
  exact("This draft is too old. Start again.", "errors.nostr.draftOld", "errors.proof.draftGoneNext"),
  exact("The signer did not return a valid signed event", "errors.nostr.signerInvalid"),
  exact("Your signer holds a different key than this identity", "errors.app.signerKey"),
  exact("The signer changed the event; nothing was published", "errors.nostr.signerChanged", "errors.nostr.nothingPublished"),
  { match: /^No relay accepted it: [\s\S]*$/, key: "errors.nostr.noneAccepted", next: "errors.nostr.nothingPublished", detail: true },
  exact("Write something to post", "errors.nostr.emptyNote"),
  { match: /^A note is at most (?<max>\d+) characters$/, key: "errors.nostr.noteTooLong" },
  exact("Already followed", "errors.nostr.alreadyFollowed"),
  exact("Not followed", "errors.nostr.notFollowed"),
  { match: /^At most (?<max>\d+) follows$/, key: "errors.nostr.followsFull" },
  exact("The handle is not valid", "errors.nostr.badHandle"),
  exact("The name is not valid", "errors.nostr.badName"),
  exact("The bio is not valid", "errors.nostr.badBio"),
  exact("The picture address (https://…) is not valid", "errors.nostr.badPicture"),
  exact("The NIP-05 address (name@domain) is not valid", "errors.nostr.badNip05"),
  exact("The website (https://…) is not valid", "errors.nostr.badWebsite"),
  exact("The profile is too long", "errors.nostr.profileTooLong"),
  // A check that could not run (IdentityCheckUnavailable: sshForges.ts, providers/atproto.ts, atproto/resolve.ts, pubky.ts,
  // did.ts, domain.ts, core didDht.ts, engine/identities.ts): a host, resolver or relay down says nothing about the proof,
  // so it reads as that and "try again later", never as the proof fallback's "couldn't be verified" (agents#3781). The
  // host stays a value; an address the contact chose, a status code or a resolver's name goes behind the ⓘ.
  { match: /^(?<domain>\S+) could not be reached: [\s\S]+$/, key: "errors.proof.hostUnreachable", next: "errors.proof.laterNext", detail: true },
  { match: /^The (?:account's server|homeserver) \(?(?<domain>[^\s()]+)\)? could not be reached$/, key: "errors.proof.hostUnreachable", next: "errors.proof.laterNext" },
  { match: /^The (?:account's server|homeserver) (?<domain>\S+) was not contacted: [\s\S]+$/, key: "errors.proof.hostUnreachable", next: "errors.proof.laterNext", detail: true },
  { match: /^The homeserver (?<domain>\S+) answered \d{3}$/, key: "errors.proof.hostAnswered", next: "errors.proof.laterNext", detail: true },
  { match: /^The homeserver (?<host>\S+) answers on port \d+; only port 443 is contacted$/, key: "errors.proof.homeserverPort", detail: true },
  { match: /^The account's server \((?<host>\S+)\) did not send the record$/, key: "errors.proof.serverNoRecord", next: "errors.proof.laterNext" },
  { match: /^Unexpected answer from (?<host>\S+)$/, key: "errors.proof.hostBadAnswer", next: "errors.proof.laterNext" },
  { match: /^(?<domain>\S+) could not be reached\. It must serve https:\/\/\S+ over HTTPS, without a redirect, with the header Access-Control-Allow-Origin: \*$/, key: "errors.proof.hostUnreachable", next: "errors.proof.hostUnreachableNext", detail: true },
  { match: /^(?<domain>\S+) answered with a redirect; it must serve exactly https:\/\/\S+$/, key: "errors.proof.hostRedirect", next: "errors.proof.redirectNext", detail: true },
  { match: /^(?<domain>\S+) answered \d{3} for https:\/\/\S+$/, key: "errors.proof.hostAnswered", next: "errors.proof.laterNext", detail: true },
  { match: /^(?:Quad9|Cloudflare|Google) (?:could not resolve \S+|sent an unusable answer|sent an answer that is too large)$/, key: "errors.proof.resolverFailed", next: "errors.proof.resolverNext", detail: true },
  { match: /^No Pkarr relay (?:answered for this did:dht|to ask)$/, key: "errors.relays.noneAnswered", next: "errors.relays.noneAnsweredNext", detail: true },
  { match: /^Hide my IP from contacts is on: \S+, a server your contact chose, was not contacted$/, key: "errors.proof.hiddenIpNotContacted", detail: true },
  // An OpenPGP key of a kind or size Ghostly does not accept (proofs/openpgp.ts): the kind it is stays a value.
  { match: /^This key uses (?<kind>.+), which Ghostly does not accept\. Use Ed25519, ECDSA \(P-256, P-384, P-521, brainpool\) or RSA with 2048 to (?<max>\d+) bits\.$/, key: "errors.proof.pgpKeyKind", next: "errors.proof.pgpKeyKindNext" },
  { match: /^This key uses RSA with a (?<bits>\d+)-bit public exponent, which Ghostly does not accept\. Use a key made by GnuPG \(exponent 65537\)\.$/, key: "errors.proof.pgpExponent", next: "errors.proof.pgpExponentNext" },
  { match: /^This is an OpenPGP v(?<version>\d) key, which Ghostly does not accept\. Use a v4 key \(gpg makes Ed25519 ones\) or a v6 key\.$/, key: "errors.proof.pgpKeyVersion", next: "errors.proof.pgpKeyVersionNext" },
  // A key from keys.openpgp.org that its owner has not confirmed an email for: served without the user IDs it is checked by.
  exact("This copy of the key has no user IDs (keys.openpgp.org leaves them out until you confirm an email there), so it cannot be checked. Paste your public key instead.", "errors.proof.pgpNoUserIds", "errors.proof.pgpNoUserIdsNext"),
  // What the Add dialog's field refuses before anything is signed (a domain, a Bitcoin address and signature, a DID:
  // packages/core domainProofs.ts, bip322.ts, did.ts and proofs/providers/bitcoin.ts). The names they quote stay as values.
  exact("Enter a domain name, like example.com", "errors.proof.domainEnter"),
  exact("Enter only the domain name, without a path or port", "errors.proof.domainOnly"),
  exact("That is not a valid domain name", "errors.proof.domainInvalid"),
  exact("That domain name is too long", "errors.proof.domainTooLong"),
  exact("Use a full domain name, like example.com", "errors.proof.domainFull"),
  exact("Use a domain name, not an IP address", "errors.proof.domainNotIp"),
  exact("That name only works on private networks", "errors.proof.domainPrivate"),
  exact("Enter a Bitcoin address", "errors.proof.btcEnterAddress"),
  // The address decoder's own refusal (core bitcoinScript.ts), which the provider passes on.
  { match: /^Not a Bitcoin address(?: \(bad checksum\?\))?$/, key: "errors.proof.btcNotAddress", next: "errors.proof.btcNotAddressNext" },
  { match: /^Ghostly can check proofs for single-key addresses only \(.+\), not multisig or script addresses$/, key: "errors.proof.btcSingleKey" },
  exact("Paste the signature your wallet made", "errors.proof.btcPaste"),
  exact("That is not a Bitcoin message signature: paste the whole signature, as the wallet shows it", "errors.proof.btcNotSignature", "errors.proof.btcNotSignatureNext"),
  exact("That is not a Bitcoin message signature", "errors.proof.btcNotSignature"),
  exact("The signature is not valid base64", "errors.proof.btcBase64"),
  exact("Enter a DID, like did:key:z6Mk… or did:web:example.com", "errors.proof.didEnter"),
  { match: /^That DID is too long \(at most (?<max>\d+) characters\)$/, key: "errors.proof.didTooLong" },
  exact("Enter the DID alone, without a #fragment, ?query or /path", "errors.proof.didAlone"),
  exact("That is not a DID: it looks like did:<method>:<identifier>", "errors.proof.didNotDid"),
  { match: /^Write the method in lowercase: (?<example>did:[a-z0-9]+:…)$/, key: "errors.proof.didLowercase" },
  { match: /^did:(?<method>\S+) is not supported yet\. Ghostly checks (?<list>[^.]+)\.$/, key: "errors.proof.didUnsupported" },
  exact("A DID has no spaces or other special characters", "errors.proof.didSpecial"),
  exact("A did:dht identifier is 52 z-base-32 characters", "errors.proof.didDhtLength"),
  exact("That did:key is not an Ed25519, secp256k1 or P-256 key Ghostly can read", "errors.proof.didKeyUnknown"),
  exact("That did:key is an X25519 encryption key: it cannot sign", "errors.proof.didKeyX25519"),
  exact("That did:jwk does not hold a JSON Web Key", "errors.proof.didJwkNone"),
  exact("That did:jwk contains a private key. Never share it: make a new key", "errors.proof.didJwkPrivate", "errors.proof.didJwkPrivateNext"),
  exact("That did:jwk is not an Ed25519, secp256k1 or P-256 key", "errors.proof.didJwkUnknown"),
  // What the Add dialog (or a proof's delete) refuses for the other kinds (proofs/providers: nostr.ts, openpgp.ts, did.ts,
  // pubky.ts, atproto.ts, oidc.ts). A line also read on a contact's proof (the Nostr event, the did.json) has no next step.
  exact("Enter a Nostr public key: npub1… or 64 hex characters", "errors.proof.nostrEnterKey", "errors.proof.nostrEnterKeyNext"),
  exact("That is not a signed Nostr event", "errors.proof.nostrNotEvent"),
  exact("The signer did not sign the exact Ghostly statement", "errors.proof.nostrOtherStatement"),
  exact("Use the full fingerprint, not a key ID: gpg --fingerprint shows it.", "errors.proof.pgpKeyId", "errors.proof.pgpKeyIdNext"),
  exact("Enter your key's fingerprint: 40 hex characters (gpg --fingerprint).", "errors.proof.pgpEnterFingerprint", "errors.proof.pgpEnterFingerprintNext"),
  exact("Paste your public key too: the second command prints it (-----BEGIN PGP PUBLIC KEY BLOCK-----).", "errors.proof.pgpPastePublicKey", "errors.proof.pgpPastePublicKeyNext"),
  exact("That is this profile's own Ghostly DID: your contacts already see your Ghostly identity. Add another DID.", "errors.proof.didOwn", "errors.proof.didOwnNext"),
  exact("Publishing works for did:web only: sign the statement instead", "errors.proof.didWebOnly", "errors.proof.didWebOnlyNext"),
  exact("The did.json has no Ghostly service for this proof: it was removed, or not added yet", "errors.proof.didNoService", "errors.proof.didNoServiceNext"),
  exact("That is another Pubky identity: approve with the one this proof is for", "errors.proof.pubkyOtherIdentity", "errors.proof.pubkyOtherIdentityNext"),
  exact("Not an AT Protocol account (did:plc or did:web)", "errors.proof.atprotoNotAccount", "errors.proof.atprotoNotAccountNext"),
  exact("Your server only offers full access to your account. Try again to approve that; Ghostly only deletes this one record.", "errors.proof.atprotoFullAccess", "errors.proof.atprotoFullAccessNext"),
  exact("This provider is not set up in this Ghostly build.", "errors.proof.oidcNotSetUp", "errors.proof.oidcNotSetUpNext"),
  // What the OpenPGP signers say of what was pasted, the key and its signature (proofs/openpgp.ts): in English in every
  // language until 2026-12. A date or a keyserver's status stays a value; a parser's own reason or a fingerprint goes
  // behind the ⓘ. "When it signed" is the key's state at the signature's time, not now.
  exact("Paste only what gpg printed: one signature and your public key.", "errors.proof.pgpOnlyGpgOutput", "errors.proof.pgpOnlyGpgOutputNext"),
  { match: /^This is a PRIVATE key\. (?:Never paste it anywhere: )?Ghostly only needs your public key \(gpg --armor --export\)\.$/, key: "errors.proof.pgpPrivateKey", next: "errors.proof.pgpPrivateKeyNext" },
  exact("Paste an armored public key: it starts with -----BEGIN PGP PUBLIC KEY BLOCK-----.", "errors.proof.pgpPasteArmoredKey", "errors.proof.pgpPasteArmoredKeyNext"),
  exact("Paste the whole signed text: it starts with -----BEGIN PGP SIGNED MESSAGE----- (or -----BEGIN PGP SIGNATURE----- for a detached signature).", "errors.proof.pgpPasteSignedText", "errors.proof.pgpPasteSignedTextNext"),
  exact("Paste only one public key.", "errors.proof.pgpOneKey"),
  exact("Paste only one signature.", "errors.proof.pgpOneSignature"),
  exact("Paste one public key, not a key ring.", "errors.proof.pgpKeyRing"),
  exact("This is too large. Paste only what gpg printed.", "errors.proof.pgpTooLarge", "errors.proof.pgpTooLargeNext"),
  exact("Paste the signed statement too: it starts with -----BEGIN PGP SIGNED MESSAGE-----.", "errors.proof.pgpPasteStatement", "errors.proof.pgpPasteStatementNext"),
  exact("This key has been revoked. A revoked key proves nothing.", "errors.proof.pgpRevoked", "errors.proof.pgpRevokedNext"),
  exact("This key has been revoked when it signed. A revoked key proves nothing.", "errors.proof.pgpRevokedSigning", "errors.proof.pgpRevokedNext"),
  { match: /^This key expired on (?<date>\d{4}-\d{2}-\d{2})\. Extend its expiry \(gpg --quick-set-expire\) and export it again\.$/, key: "errors.proof.pgpExpired", next: "errors.proof.pgpExpiredNext" },
  { match: /^This key expired on (?<date>\d{4}-\d{2}-\d{2}) when it signed\. Extend its expiry \(gpg --quick-set-expire\) and export it again\.$/, key: "errors.proof.pgpExpiredSigning", next: "errors.proof.pgpExpiredNext" },
  { match: /^This key is not valid: [\s\S]+$/, key: "errors.proof.pgpInvalid", detail: true },
  { match: /^This key is not valid when it signed: [\s\S]+$/, key: "errors.proof.pgpInvalidSigning", detail: true },
  { match: /^The subkey that signed \([0-9A-F]+\) has been revoked\.$/, key: "errors.proof.pgpSubkeyRevoked", detail: true },
  { match: /^The subkey that signed \([0-9A-F]+\) has been revoked when it signed\.$/, key: "errors.proof.pgpSubkeyRevokedSigning", detail: true },
  { match: /^The subkey that signed expired on (?<date>\d{4}-\d{2}-\d{2})\.$/, key: "errors.proof.pgpSubkeyExpired" },
  { match: /^The subkey that signed expired on (?<date>\d{4}-\d{2}-\d{2}) when it signed\.$/, key: "errors.proof.pgpSubkeyExpiredSigning" },
  { match: /^This signature expired on (?<date>\d{4}-\d{2}-\d{2})\. Sign the statement again\.$/, key: "errors.proof.pgpSignatureExpired", next: "errors.proof.pgpSignatureExpiredNext" },
  exact("The subkey that signed is not a valid signing subkey.", "errors.proof.pgpSubkeyInvalid"),
  exact("The subkey that signed is not a valid signing subkey when it signed.", "errors.proof.pgpSubkeyInvalidSigning"),
  exact("The key that signed is not a valid signing key.", "errors.proof.pgpSignerInvalid"),
  exact("The key that signed is not a valid signing key when it signed.", "errors.proof.pgpSignerInvalidSigning"),
  { match: /^Could not read this public key: [\s\S]+$/, key: "errors.proof.pgpUnreadableKey", detail: true },
  { match: /^Could not read this signature: [\s\S]+$/, key: "errors.proof.pgpUnreadableSignature", detail: true },
  { match: /^Could not read this signed text: [\s\S]+$/, key: "errors.proof.pgpUnreadableSigned", detail: true },
  exact("Invalid OpenPGP proof", "errors.proof.pgpInvalidProof"),
  exact("Invalid OpenPGP proof encoding", "errors.proof.pgpInvalidEncoding"),
  exact("This key is too large to share, even without third-party certifications. Remove old user IDs or use a smaller key.", "errors.proof.pgpKeyTooLargeToShare", "errors.proof.pgpKeyTooLargeToShareNext"),
  exact("This public key is too large. Export it with --export-options export-minimal.", "errors.proof.pgpPublicKeyTooLarge", "errors.proof.pgpPublicKeyTooLargeNext"),
  exact("Paste a public key block (gpg --armor --export).", "errors.proof.pgpPasteKeyBlock"),
  exact("Sign with one key only: this signature has several signers.", "errors.proof.pgpSeveralSigners", "errors.proof.pgpSeveralSignersNext"),
  exact("This is not a signature over a text or a file.", "errors.proof.pgpNotTextSignature"),
  exact("This signature uses a weak hash (SHA-1 or older). Sign again with gpg's default (SHA-256 or stronger): --digest-algo SHA256.", "errors.proof.pgpWeakHash", "errors.proof.pgpWeakHashNext"),
  exact("This signature has no creation time.", "errors.proof.pgpNoCreationTime"),
  exact("This signature is dated in the future. Check the clock of the machine that signed.", "errors.proof.pgpFuture", "errors.proof.pgpFutureNext"),
  exact("This key is not the one the statement names.", "errors.proof.pgpOtherSubject"),
  exact("This signature is older than the statement it should sign.", "errors.proof.pgpOlder"),
  exact("This signature is not over the Ghostly statement (it signs other text, or it was changed).", "errors.proof.pgpNotStatement", "errors.proof.pgpNotStatementNext"),
  exact("This signature is too large. Paste only the output of gpg --clearsign.", "errors.proof.pgpSignatureTooLarge", "errors.proof.pgpSignatureTooLargeNext"),
  exact("This is a signed message (gpg --sign). Use gpg --clearsign, or --detach-sign --armor.", "errors.proof.pgpSignedMessage", "errors.proof.pgpSignedMessageNext"),
  exact("This is a public key; paste it in the public key field and the signature here.", "errors.proof.pgpKeyInSignature", "errors.proof.pgpKeyInSignatureNext"),
  exact("This signs different text. Sign exactly the statement shown, without editing it.", "errors.proof.pgpDifferentText", "errors.proof.pgpDifferentTextNext"),
  exact("Paste the output of gpg --clearsign (or gpg --detach-sign --armor).", "errors.proof.pgpPasteClearsign"),
  exact("This signature is too large to share.", "errors.proof.pgpSignatureTooLargeToShare"),
  exact("Enter a full fingerprint (40 hex characters) or an email address.", "errors.proof.pgpEnterFingerprintOrEmail"),
  exact("keys.openpgp.org has no key for this. Paste your public key instead.", "errors.proof.pgpKeyserverNoKey", "errors.proof.pgpKeyserverNext"),
  { match: /^keys\.openpgp\.org answered (?<status>\d{3})\. Paste your public key instead\.$/, key: "errors.proof.pgpKeyserverAnswered", next: "errors.proof.pgpKeyserverNext" },
  exact("The key from keys.openpgp.org is too large.", "errors.proof.pgpKeyserverTooLarge", "errors.proof.pgpKeyserverNext"),
  exact("keys.openpgp.org returned a different key.", "errors.proof.pgpKeyserverOtherKey"),
  // An in-app signer nobody answered in time (proofs/nostr.ts, proofs/pubky.ts: SignerTimeout), the AT Protocol server
  // that refused the record's write or delete (atproto/oauth.ts), a sign-in provider's keys that could not be read
  // (oidc/jwks.ts: its reason or status behind the ⓘ).
  exact("Signer timed out. Your Ghostly identity is unchanged.", "errors.proof.signerTimeout", "errors.proof.signerTimeoutNext"),
  exact("Nobody approved the request in time. Start again for a new one.", "errors.proof.pubkyTimeout", "errors.proof.pubkyTimeoutNext"),
  exact("Your server did not let Ghostly write its record. Choose \"Your server, full access\" to try again.", "errors.proof.atprotoWrite", "errors.proof.atprotoWriteNext"),
  exact("Your server did not let Ghostly delete its record.", "errors.proof.atprotoDelete"),
  { match: /^Provider keys (?:could not be fetched: [\s\S]+|unavailable \(\d{3}\))$/, key: "errors.proof.oidcKeys", next: "errors.proof.laterNext", detail: true },
  // The person's own sign-in refused for its time while this device's clock is that far off (providers/oidc.ts
  // clockOff): by about how much, in the app's own durations, and to set the clock right.
  { match: /^This device's clock is about (?<n>\d+) (?<unit>minutes|hours|days) fast\. Set its date and time right, then sign in again\.$/, key: "errors.proof.oidcClockFast", next: "errors.proof.oidcClockNext", params: clockOff },
  { match: /^This device's clock is about (?<n>\d+) (?<unit>minutes|hours|days) slow\. Set its date and time right, then sign in again\.$/, key: "errors.proof.oidcClockSlow", next: "errors.proof.oidcClockNext", params: clockOff },
  // Add's sign-in and signer steps (proofs/atproto/oauth.ts, atproto/popup.ts, oidc/popup.ts, oidc/flow.ts, nostr.ts,
  // pubky.ts) and the public DID's listing (engine/did.ts): a blocked pop-up, another account signed in, a mistyped
  // bunker:// link. They read in English in every language until 2026-12. A cancel is the person's own and never shown.
  exact("Allow pop-ups for Ghostly to sign in.", "errors.proof.signInPopupBlocked", "errors.proof.signInPopupBlockedNext"),
  exact("Sign-in returned to an unexpected address.", "errors.proof.signInWrongAddress", "errors.proof.draftGoneNext"),
  exact("The sign-in could not start.", "errors.proof.signInNotStarted", "errors.proof.laterNext"),
  exact("The sign-in could not be completed. Nothing was published.", "errors.proof.signInNotCompleted", "errors.proof.nothingPublished"),
  exact("Sign-in answer does not belong to this request.", "errors.proof.signInOtherRequest", "errors.proof.draftGoneNext"),
  exact("Invalid sign-in nonce", "errors.proof.signInBadNonce", "errors.proof.draftGoneNext"),
  exact("You logged in to another account than the one you typed. Nothing was published.", "errors.proof.atprotoOtherAccount", "errors.proof.nothingPublished"),
  exact("That is not a handle (like alice.bsky.social)", "errors.proof.atprotoNotHandle", "errors.proof.atprotoNotHandleNext"),
  exact("The account could not be resolved", "errors.proof.atprotoUnresolved", "errors.proof.atprotoUnresolvedNext"),
  exact("This Ghostly build cannot sign in to an AT Protocol server here (its return address is not registered).", "errors.proof.atprotoNoReturnAddress", "errors.proof.atprotoNoReturnAddressNext"),
  exact("This provider cannot finish sign-in here.", "errors.proof.oidcCannotFinish", "errors.proof.oidcNotSetUpNext"),
  exact("Enter a bunker:// connection URL from your signer", "errors.proof.nostrBunkerEnter"),
  exact("Invalid bunker connection URL", "errors.proof.nostrBunkerInvalid", "errors.proof.nostrBunkerCopyNext"),
  exact("Bunker URL too long", "errors.proof.nostrBunkerTooLong", "errors.proof.nostrBunkerCopyNext"),
  exact("Use secure wss:// relays (ws:// is allowed only on loopback for local testing)", "errors.proof.nostrBunkerWss", "errors.proof.nostrBunkerWssNext"),
  exact("No NIP-07 signer in this window. Use a bunker connection from your Nostr signer.", "errors.proof.nostrNoNip07", "errors.proof.nostrNoNip07Next"),
  exact("The signer granted different permissions than Ghostly asked for (one proof folder). Nothing was written.", "errors.proof.pubkyOtherPermissions", "errors.proof.nothingWritten"),
  exact("The homeserver of this Pubky key publishes no address a browser can reach", "errors.proof.pubkyNoBrowserAddress"),
  exact("Your DID has no room for another identity (1000 bytes). Take one out first.", "errors.proof.didFull", "errors.proof.profileFullNext"),
  exact("This identity cannot be listed in your DID", "errors.proof.didNotListable"),
  { match: /^Enter at least one relay address \((?:https|wss):\/\/…\)$/, key: "errors.relays.atLeastOne" },
  // "Hide my IP from contacts" without the TURN server it needs (packages/browser/src/engine/node.ts, updateSettings).
  { match: /^Add a TURN server first$/, key: "errors.relayOnly.needsTurn", next: "errors.relayOnly.needsTurnNext" },
  { match: /^Hide my IP from contacts needs a TURN server\. Turn it off first$/, key: "errors.relayOnly.keepsTurn", next: "errors.relayOnly.keepsTurnNext" },
  // A contact's app the extension and the web app do not open while it is on (apps/extension/src/background.ts and
  // apps/web/src/host.ts, RELAY_ONLY_REFUSED): one short line, and why, with the desktop app that opens it, behind the ⓘ.
  { match: /^A contact's app does not open in the browser extension while Hide my IP from contacts is on$/, key: "errors.relayOnly.appInExtension", info: "errors.relayOnly.appInBrowserInfo" },
  { match: /^A contact's app does not open in the web app while Hide my IP from contacts is on$/, key: "errors.relayOnly.appInWeb", info: "errors.relayOnly.appInBrowserInfo" },
  // A contact's app the profile's lock overtook while it opened on the web (apps/web/src/host.ts): it showed nothing.
  exact(SERVICE_LOCKED, "errors.services.lockedBeforeOpen", "errors.services.lockedBeforeOpenNext"),
  // An Iroh, push, Pkarr or Nostr relay refused (packages/browser/src/platform/irohWeb.ts, shared/pushRelay.ts,
  // packages/core/src/relay.ts, nostr/relay.ts): the address typed stays in the line, which has no ⓘ. A Pkarr relay
  // list's line may hold spaces ("relay .example.org").
  { match: /^Use an https:\/\/ relay address: (?<address>\S+)$/, key: "errors.relays.useHttps" },
  { match: /^Not a relay address: (?<address>.+)$/, key: "errors.relays.notAddress" },
  // An Iroh or HyperDHT relay past what a contact reads (`relayUrlTooLong`): a relay address, one too long.
  { match: /^Use a shorter relay address: (?<address>\S+)$/, key: "errors.relays.useShorter" },
  // The rest of what Settings, Network refuses before or on Save (packages/browser/src/shared: hyperdhtRelay.ts,
  // pushRelay.ts, ice.ts; engine/node.ts updateSettings). The field it is about is marked there, so no line names it.
  { match: /^Enter a relay address \((?<example>(?:https|wss):\/\/)…\)$/, key: "errors.relays.enterAddress" },
  exact("Use a wss:// relay address", "errors.relays.useWss"),
  exact("Leave the user and password out of the address", "errors.relays.noLogin"),
  exact("Use at most five Iroh relays", "errors.relays.irohAtMost"),
  // More Pkarr relays than the device record's copy of the settings holds (`MAX_PKARR_RELAYS`).
  { match: /^Use at most (?<max>\d+) Pkarr relays$/, key: "errors.relays.pkarrAtMost" },
  exact("Enter the TURN server address", "errors.turn.enterAddress"),
  { match: /^“(?<address>\S+)” is not a TURN or STUN address \(turn:host:port\)$/, key: "errors.turn.notAddress" },
  exact("A TURN server needs its username and credential", "errors.turn.needsLogin"),
  // Addresses longer than the device record's copy of the settings holds (`MAX_NETWORK_ADDRESS_LENGTH`).
  exact("Use a shorter TURN server address", "errors.turn.useShorter"),
  // A read that no Nostr relay answered: offline, or the relays blocked (engine/nostrSocial.ts, profiles/activity.ts, readers.ts).
  exact("No relay answered", "errors.relays.noneAnswered", "errors.relays.noneAnsweredNext"),
  exact("Choose a picture", "errors.picture.choose"),
  exact("That picture is too large (max 20 MB)", "errors.picture.tooLarge"),
  exact("This picture cannot be read here. Try a JPEG or PNG.", "errors.picture.unreadableTryJpeg"),
  exact("This picture cannot be read here", "errors.picture.unreadable"),
  exact("This picture could not be made small enough", "errors.picture.cannotShrink"),
];

/**
 * The engine's known errors (@ghostly/core ENGINE_ERRORS) that no rule above says: read back into their code and
 * values, and said with `errors.engine.<code>`. A code a rule above already says is not here: the rule goes first.
 */
const ENGINE: Partial<Record<EngineErrorCode, TranslationKey>> = {
  lnurlUnreachable: "errors.engine.lnurlUnreachable",
  hostUnreachable: "errors.engine.hostUnreachable",
  networkUnreachable: "errors.engine.networkUnreachable",
  hostTimedOut: "errors.engine.hostTimedOut",
  networkTimedOut: "errors.engine.networkTimedOut",
  testMintOnMainnet: "errors.engine.testMintOnMainnet",
  realMintOnTestnet: "errors.engine.realMintOnTestnet",
  mintHoldsSats: "errors.engine.mintHoldsSats",
  mintFailedQuote: "errors.engine.mintFailedQuote",
  mintFailedFaucet: "errors.engine.mintFailedFaucet",
  mintFailedInvoice: "errors.engine.mintFailedInvoice",
  lastMint: "errors.engine.lastMint",
  noSharedMint: "errors.engine.noSharedMint",
  reviewedSatsGone: "errors.engine.reviewedSatsGone",
  invoiceExpired: "errors.engine.invoiceExpired",
  feeAboveLimit: "errors.engine.feeAboveLimit",
  cashuFeeAboveLimit: "errors.engine.cashuFeeAboveLimit",
  invalidMaxFee: "errors.engine.invalidMaxFee",
  methodUnavailable: "errors.engine.methodUnavailable",
  unknownPaymentIntent: "errors.engine.unknownPaymentIntent",
  paymentExpired: "errors.engine.paymentExpired",
  requestHasPayment: "errors.engine.requestHasPayment",
  requestPaymentInFlight: "errors.engine.requestPaymentInFlight",
  requestNotAwaiting: "errors.engine.requestNotAwaiting",
  reconnectBeforeApprove: "errors.engine.reconnectBeforeApprove",
  cannotSubmitAgain: "errors.engine.cannotSubmitAgain",
  alreadySubmitted: "errors.engine.alreadySubmitted",
  sentAfterReview: "errors.engine.sentAfterReview",
  cannotCancelSubmitted: "errors.engine.cannotCancelSubmitted",
  outcomeUnknown: "errors.engine.outcomeUnknown",
  notYetConfirmed: "errors.engine.notYetConfirmed",
  couldNotVerify: "errors.engine.couldNotVerify",
  paymentTakenBack: "errors.engine.paymentTakenBack",
  parkedSigned: "errors.engine.parkedSigned",
  ecashAlreadySpent: "errors.engine.ecashAlreadySpent",
  ecashBeingReceived: "errors.engine.ecashBeingReceived",
  ecashFeeTakesAll: "errors.engine.ecashFeeTakesAll",
  lightningRefused: "errors.engine.lightningRefused",
  ecashOtherUnit: "errors.engine.ecashOtherUnit",
  ecashUnnamedUnit: "errors.engine.ecashUnnamedUnit",
  reviewedEcashSpent: "errors.engine.reviewedEcashSpent",
  lnurlExactly: "errors.engine.lnurlExactly",
  lnurlRange: "errors.engine.lnurlRange",
  usdtRpcUnavailable: "errors.engine.usdtRpcUnavailable",
  usdtNotEnoughTokens: "errors.engine.usdtNotEnoughTokens",
  usdtNotEnoughGas: "errors.engine.usdtNotEnoughGas",
  usdtGasAboveLimit: "errors.engine.usdtGasAboveLimit",
  usdtNeedsSepoliaGas: "errors.engine.usdtNeedsSepoliaGas",
  fedimintNotInvite: "errors.engine.fedimintNotInvite",
  fedimintAlreadyJoined: "errors.engine.fedimintAlreadyJoined",
  fedimintConnecting: "errors.engine.fedimintConnecting",
  fedimintNotEnough: "errors.engine.fedimintNotEnough",
  fedimintRedeemUnheard: "errors.engine.fedimintRedeemUnheard",
  fedimintRealOnTestnet: "errors.engine.fedimintRealOnTestnet",
  fedimintTestOnMainnet: "errors.engine.fedimintTestOnMainnet",
  walletAway: "errors.engine.walletAway",
  walletAwayUnnamed: "errors.engine.walletAwayUnnamed",
  groupTurnUnconfirmed: "errors.engine.groupTurnUnconfirmed",
  groupContactBlocked: "errors.engine.groupContactBlocked",
  groupInviterBlocked: "errors.engine.groupInviterBlocked",
  groupNoCall: "errors.engine.groupNoCall",
  groupCallNotMember: "errors.engine.groupCallNotMember",
  groupCallRefused: "errors.engine.groupCallRefused",
  groupCallBusy: "errors.engine.groupCallBusy",
  groupCallFailed: "errors.engine.groupCallFailed",
  serviceShareFull: "errors.engine.serviceShareFull",
  // As the chat's payment line says them (Chat.tsx).
  contactNoWallet: "chat.payments.noWallet",
  contactNoPayments: "chat.payments.offOrOld",
};
/** The next line of an engine error that has one: what to do, or what is safe. */
const ENGINE_NEXT: Partial<Record<EngineErrorCode, TranslationKey>> = {
  cannotSubmitAgain: "errors.engine.cannotSubmitAgainNext",
  fedimintRealOnTestnet: "errors.engine.fedimintRealOnTestnetNext",
  fedimintRedeemUnheard: "errors.engine.fedimintRedeemUnheardNext",
  fedimintTestOnMainnet: "errors.engine.fedimintTestOnMainnetNext",
  groupCallBusy: "errors.engine.groupCallBusyNext",
  groupCallFailed: "errors.engine.groupCallFailedNext",
  groupCallNotMember: "errors.engine.groupCallNotMemberNext",
  groupCallRefused: "errors.engine.groupCallRefusedNext",
  groupContactBlocked: "errors.engine.groupContactBlockedNext",
  groupInviterBlocked: "errors.engine.groupInviterBlockedNext",
  groupNoCall: "errors.engine.groupNoCallNext",
  groupTurnUnconfirmed: "errors.engine.groupTurnUnconfirmedNext",
  lastMint: "errors.engine.lastMintNext",
  lightningRefused: "errors.engine.lightningRefusedNext",
  lnurlUnreachable: "errors.engine.lnurlUnreachableNext",
  mintFailedFaucet: "errors.engine.mintFailedFaucetNext",
  mintFailedInvoice: "errors.engine.mintFailedInvoiceNext",
  mintFailedQuote: "errors.engine.mintFailedQuoteNext",
  parkedSigned: "errors.engine.parkedSignedNext",
  requestNotAwaiting: "errors.engine.requestNotAwaitingNext",
  reviewedEcashSpent: "errors.engine.reviewedEcashSpentNext",
  reviewedSatsGone: "errors.engine.reviewedSatsGoneNext",
  sentAfterReview: "errors.engine.sentAfterReviewNext",
  serviceShareFull: "errors.engine.serviceShareFullNext",
  testMintOnMainnet: "errors.engine.testMintOnMainnetNext",
};
/** The engine errors whose English goes behind the ⓘ too: a server's own reason in it is not said in the line. */
const ENGINE_DETAIL: ReadonlySet<EngineErrorCode> = new Set(["lightningRefused", "mintFailedQuote", "mintFailedFaucet", "mintFailedInvoice"]);
/** The values that are amounts: written again the app's way (the engine wrote them its own way). */
const AMOUNTS = new Set(["amount", "fee", "min", "max"]);

/**
 * The English of an error as it was thrown. `String(error)` on the way through the extension's messages adds
 * "Error: " in front ("Error: The Ghostly peer did not start…"): that goes.
 */
export function rawError(cause: unknown): string {
  const text = cause instanceof Error ? cause.message : typeof cause === "string" ? cause : String(cause);
  return text.replace(/^(?:(?:[A-Z][A-Za-z]*)?Error: )+/, "").trim();
}

/**
 * `cause` said in `t`'s language when it is a known error, else as it came (see above). `network`: the money's, where
 * the place showing the error knows it: the sats it names are "test sats" on Testnet (the engine's English says "sats").
 */
export function errorText(cause: unknown, t: Translate = english, network?: WalletNetwork): string {
  return knownErrorText(cause, t, network) ?? rawError(cause);
}

/** `cause` said in `t`'s language, its title and next line as one, when it is a known error; else null. */
export function knownErrorText(cause: unknown, t: Translate = english, network?: WalletNetwork): string | null {
  const parts = knownErrorParts(cause, t, network);
  return parts ? sentences(parts.title, parts.next, t) : null;
}

/** A title and its next line as one text: a stop between them when the title has none. */
function sentences(title: string, next: string | undefined, t: Translate): string {
  if (!next) return title;
  if (/[.!?…。！？]$/.test(title)) return `${title} ${next}`;
  return t.language === "ja" || t.language === "zh" ? `${title}。${next}` : `${title}. ${next}`;
}

/**
 * An English line a person can read as it is ("The code changed", "Relay refused"): short, one sentence, no address,
 * no error name, no chain of causes, no code ("insufficient_balance", "INTERNAL", "402 Payment Required").
 */
export function readable(raw: string): boolean {
  const words = raw.replace(/\b(?:USDT|LNURL|BOLT|BIP\d*|HTTPS?|DHT|RPC|CORS|TURN|STUN)\b/g, "");
  // One plain word reads too ("refused", "timeout"); a code does not ("insufficient_balance", "INTERNAL").
  return raw.length <= 120 && (/\s/.test(raw.trim()) || /^[a-z]{3,20}$/.test(raw.trim()))
    && !/(?:https?|wss?):\/\/|\b[A-Z]\w*Error\b|Error:|[{}[\]<>_]|\b[0-9a-f]{16,}\b|\b[a-z0-9]{32,}\b|^\s*\d{3}\b/i.test(words)
    // A code in capitals leads it ("INTERNAL: ...") or joins words ("ERR_TIMEOUT"); a word in capitals inside a sentence
    // ("from -----BEGIN SSH SIGNATURE-----") is no code.
    && !/^\s*[A-Z]{4,}\b|\b[A-Z]+_[A-Z_]+\b|\bE[A-Z]{4,}\b|\b\d{1,3}(?:\.\d{1,3}){3}\b/.test(words)
    && (raw.match(/:\s/g)?.length ?? 0) <= 1 && raw.split(/[.;]\s+\S/).length <= 2;
}

/** A nested reason as a line: in the language when known, as it came when readable (first letter up), else none. */
function reasonLine(reason: string, t: Translate, network?: WalletNetwork): string | undefined {
  const line = knownNested(reason, t, network) ?? (readable(reason) ? reason : undefined);
  // Its first letter up, as a line of its own: not a host's ("mint.example did not answer").
  return line && (/^[^\s]*[.:]\S/.test(line) ? line : line.charAt(0).toUpperCase() + line.slice(1));
}

/** `reason` known, with or without the final period the message around it may have taken (see nestedError). */
function knownNested(reason: string, t: Translate, network?: WalletNetwork): string | null {
  return knownErrorText(reason, t, network) ?? (reason.endsWith(".") ? null : knownErrorText(`${reason}.`, t, network));
}

/**
 * `cause` in three parts when it is a known error (see ErrorParts), else null (lib/problemText.ts gives it a generic
 * title). `network`: see errorText; Mainnet's plain "sats" when not given.
 */
export function knownErrorParts(cause: unknown, t: Translate = english, network?: WalletNetwork): ErrorParts | null {
  const raw = rawError(cause);
  for (const rule of RULES) {
    const found = raw.match(rule.match);
    if (!found) continue;
    const groups = { ...found.groups };
    const params = { unit: satsIn(t, network ?? "mainnet"), ...(rule.params ? rule.params(groups, t) : groups) };
    const fixed = rule.next ? t(rule.next, params) : undefined;
    if (!rule.reason) return { title: t(rule.key, params), ...(fixed && { next: fixed }), ...(rule.detail && { detail: raw }), ...(rule.info && { info: t(rule.info, params) }) };
    const reason = reasonLine(groups.reason ?? "", t, network);
    const detail = reason === undefined ? { detail: raw } : {};
    if (rule.reason === "title" && reason) return { title: reason, ...(fixed && { next: fixed }) };
    const said = rule.reason === "next" ? reason : undefined;
    const next = said && fixed ? sentences(said, fixed, t) : said ?? fixed;
    return { title: t(rule.key, params), ...(next && { next }), ...detail };
  }
  const known = parseEngineError(raw);
  const key = known && ENGINE[known.code];
  if (known && key) {
    const amount = (value: string) => { const digits = value.replace(/\D/g, ""); return digits ? formatAmount(Number(digits), t.language ?? "en") : value; };
    const values = { unit: satsIn(t, network ?? "mainnet"), ...Object.fromEntries(Object.entries(known.values).map(([name, value]) => [name, AMOUNTS.has(name) ? amount(value) : value])) };
    const next = ENGINE_NEXT[known.code];
    return { title: t(key, values), ...(next && { next: t(next, values) }), ...(ENGINE_DETAIL.has(known.code) && { detail: raw }) };
  }
  return null;
}

/**
 * A reason nested in another message, said in `t`'s language when known. The message around it may have taken the
 * reason's final period (createFailure: "Could not create the … wallet: <reason>. Nothing was saved"), so a reason
 * known only with its period ("Could not reach x. Check the address: it should be a Cashu mint.") is found too.
 */
export function nestedError(reason: string, t: Translate = english): string {
  const said = errorText(reason, t);
  if (said !== reason || reason.endsWith(".")) return said;
  const dotted = errorText(`${reason}.`, t);
  return dotted !== `${reason}.` ? dotted : said;
}

/** Every rule's pattern, for the test that each still matches what its source throws. */
export const ERROR_RULES: readonly { match: RegExp; key: string }[] = RULES;
