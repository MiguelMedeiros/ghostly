import {
  DEFAULT_RELAYS,
  GROUP_FILE_LIMITS,
  LIMITS,
  formatFileSize,
  parseLocalTarget,
  safeBlobType,
  sanitizeFileName,
  sanitizeMime,
  parseVideoMeta,
  readImageMeta,
  NO_PICTURE_METADATA,
  NO_VIDEO_METADATA,
  NO_AUDIO_METADATA,
  withoutPictureMetadata,
  withoutVideoMetadata,
  withoutAudioMetadata,
  parseVoiceMeta,
  toBase64Url,
  randomBytes,
  viewerTag,
} from "@ghostly/core";
import type { ServicesPlatform, WalletPlatform } from "../../../../apps/ui/src/lib/platform";
import type { WalletNetwork } from "@ghostly/core";
import type { PaymentView } from "../shared/types";
import { fileStore } from "../shared/idb";
import { SMALL_FILE_BYTES, blobDigest, fileBytes, fileBytesOf, removeFileBytes } from "../shared/fileBytes";
import { endedFileTransfer, removeStored, storedBlob, waitingGroupFile } from "../shared/storedFiles";
import type { FileTransferState } from "../../../../apps/ui/src/lib/platform";
import { getPrefix } from "../../../../apps/ui/src/lib/storage";
import { DEFAULT_HYPERDHT_RELAY } from "../shared/hyperdhtRelay";
import { TEST_MINT, TEST_MINTS } from "../shared/mints";
import { getBrowserHost, localAccessPattern } from "../host";
import { engine, MAYBE_SENT } from "./engine";
import { engineApps } from "./apps";

/**
 * Large files being copied into file storage before they are offered (this page does it): the bubble shows
 * how far the copy got. Gone once the peer has the file, or with the reason the copy failed.
 */
const preparing = new Map<string, FileTransferState>();
/**
 * Large files sent from here whose copy into this device failed (`retry: false`), kept in this profile's localStorage:
 * nothing of them reached the engine, so after a reload their row, the chat's own, showed as sent. The last few only.
 */
const UNSENT_MAX = 20;
let unsent: { key: string; files: Record<string, FileTransferState> } | null = null;
function unsentFiles(): Record<string, FileTransferState> {
  const key = `${getPrefix()}unsent_files`;
  if (unsent?.key === key) return unsent.files;
  let files: Record<string, FileTransferState> = {};
  try { files = JSON.parse(localStorage.getItem(key) ?? "{}") as Record<string, FileTransferState>; } catch { /* no storage here */ }
  unsent = { key, files };
  return files;
}
function keepUnsent(fileId: string, transfer: FileTransferState): void {
  const files = { ...unsentFiles(), [fileId]: transfer };
  const ids = Object.keys(files);
  for (const id of ids.slice(0, Math.max(0, ids.length - UNSENT_MAX))) delete files[id];
  unsent = { key: unsent!.key, files };
  try { localStorage.setItem(unsent.key, JSON.stringify(files)); } catch { /* no room: it is said while this page lives */ }
}
/**
 * Large files a page of this profile is copying in before they are sent, by id with their size, kept in localStorage
 * until their record is written. A page that went meanwhile (a reload, a closed tab, a phone ending the app) left the
 * copy so far with no record naming it, kept until the chat was deleted, and its row read as sent. Each copy holds its
 * lock while it runs (`whileCopying`), so another page's copy under way is told from one cut off (`settleCutCopies`).
 */
const CUT_COPY = "The app closed before the file was copied";
const copyLock = (id: string) => `ghostly-copy:${id}`;
const copyingKey = () => `${getPrefix()}copying_files`;
function copyingFiles(): Record<string, number> {
  try {
    const files = JSON.parse(localStorage.getItem(copyingKey()) ?? "{}") as unknown;
    return files && typeof files === "object" ? files as Record<string, number> : {};
  } catch { return {}; }
}
function markCopying(id: string, size?: number): void {
  const files = copyingFiles();
  if (size === undefined) delete files[id]; else files[id] = size;
  try { localStorage.setItem(copyingKey(), JSON.stringify(files)); } catch { /* no storage here: nothing to settle later */ }
}
/** Runs a copy in and the write of its record under the file's lock, marked until it ends either way. */
async function whileCopying<T>(id: string, size: number, run: () => Promise<T>): Promise<T> {
  const locks = globalThis.navigator?.locks;
  const marked = async () => {
    markCopying(id, size);
    try { return await run(); } finally { markCopying(id); }
  };
  return locks ? locks.request(copyLock(id), marked) : marked();
}
/** The profiles whose cut copies were looked at by this page. */
const settled = new Set<string>();
/**
 * Once a page: the copies a page of this profile left marked, not under way in any page (their lock is free), whose
 * record was never written: their bytes go, and a chat's row of one says it was not sent, with nothing to send again.
 */
async function settleCutCopies(): Promise<void> {
  const locks = globalThis.navigator?.locks;
  if (!locks || settled.has(getPrefix())) return;
  settled.add(getPrefix());
  let cut = false;
  for (const [id, size] of Object.entries(copyingFiles())) {
    await locks.request(copyLock(id), { ifAvailable: true }, async (lock) => {
      if (!lock) return;
      if (!(await fileStore.get(id).catch(() => undefined))) {
        await removeFileBytes(id).catch(() => {});
        if (!id.startsWith("group-")) keepUnsent(id, { state: "failed", transferred: 0, size: Number(size) || 0, direction: "out", retry: false, error: CUT_COPY });
        cut = true;
      }
      markCopying(id);
    });
  }
  if (cut) preparingChanged(true);
}
/**
 * The last few pictures and voice notes sent from this page, as they were handed over (a recording, a paste, a pick):
 * their bubble shows them at once from these bytes, without reading the stored copy back. Small files only (each
 * under `JUST_SENT_BYTES`), at most that much together; gone on a reload. They are copies in memory (`detached`), so any
 * other file, whose bubble never reads its bytes, is not kept: 8 files of 15 MiB held 120 MiB for the page's life.
 */
const justSent = new Map<string, Blob>();
const JUST_SENT_MAX = 8;
const JUST_SENT_BYTES = 32 * 1024 * 1024;
function keepJustSent(id: string, blob: Blob, file: { image?: unknown; voice?: unknown }): void {
  if (!file.image && !file.voice) return;
  justSent.set(id, blob);
  let bytes = 0;
  for (const kept of justSent.values()) bytes += kept.size;
  for (const [oldest, kept] of justSent) {
    if (justSent.size <= JUST_SENT_MAX && bytes <= JUST_SENT_BYTES) break;
    justSent.delete(oldest);
    bytes -= kept.size;
  }
}
/** A stored service target's origin (`http://localhost:3400`), or null for one that no longer parses. */
function originOf(target: string | undefined): string | null {
  if (!target) return null;
  try { return parseLocalTarget(target).origin; } catch { return null; }
}

/** Asks the host for `target`'s address where it asks the person (Chrome's prompt), from the click: a no throws. */
async function askLocalAccess(target: string): Promise<void> {
  const { origin } = parseLocalTarget(target);
  if (!(await getBrowserHost().requestLocalAccess(localAccessPattern(origin), origin))) throw new Error("Ghostly needs your permission to reach that local address");
}

const preparingListeners = new Set<() => void>();
let preparingTold = 0;
function preparingChanged(force = false): void {
  const now = Date.now();
  if (!force && now - preparingTold < 250) return;
  preparingTold = now;
  for (const listener of preparingListeners) listener();
}

/** A copy that stopped for want of room: the origin's quota, the OPFS worker's, or the disk's (Desktop). */
function noRoom(error: unknown): boolean {
  return (error as { name?: string })?.name === "QuotaExceededError" || /quota|space|full/i.test(error instanceof Error ? error.message : String(error));
}
/**
 * A file being sent copied into this device, its failure said in the app's words (lib/errorText.ts): no room, or the
 * file could not be read (changed on disk after the pick, gone, a storage that stopped), the system's reason kept.
 */
async function copying<T>(copy: Promise<T>): Promise<T> {
  try { return await copy; } catch (error) {
    throw Object.assign(
      new Error(noRoom(error) ? "Not enough space on this device to send it" : `Could not read the file: ${error instanceof Error ? error.message : String(error)}`),
      { cause: error },
    );
  }
}
/**
 * A file as it is sent: a picture, an MP4 or QuickTime video or an audio file without its metadata (where it was taken
 * or recorded, the device, the time, an audio file's tags), under the name and type it was picked with, before its
 * size is read and its digest computed. One whose metadata cannot be removed is refused (`NO_PICTURE_METADATA`,
 * `NO_VIDEO_METADATA`, `NO_AUDIO_METADATA`), never sent as it was. A voice note recorded here goes as it is: the
 * recorder writes no tags.
 */
async function sendable(source: File): Promise<File> {
  let stripped: Blob | undefined;
  try {
    const mime = sanitizeMime(source.type);
    stripped = await withoutPictureMetadata(source, mime) ?? await withoutVideoMetadata(source, mime) ?? await withoutAudioMetadata(source, mime);
  } catch (error) {
    if (error instanceof Error && [NO_PICTURE_METADATA, NO_VIDEO_METADATA, NO_AUDIO_METADATA].includes(error.message)) throw error;
    return copying(Promise.reject(error));
  }
  return stripped ? new File([stripped], source.name, { type: source.type, lastModified: source.lastModified }) : source;
}

/**
 * A small file's bytes as a File of their own, read once into memory, under the name, type and date it was picked
 * with: what is kept in IndexedDB and digested. In WebKit (the macOS app) a File dropped or pasted in, and a Blob made
 * from it or sliced off it, still points at the path it came from (`/var/folders/…/WebKitDropDestination-…/x.pdf`), a
 * temporary folder that goes away; a record kept with it then reaches for that path when it is read. Only for files up
 * to `SMALL_FILE_BYTES`: a larger one is copied into file storage a piece at a time (`FileBytes.stage`).
 */
async function detached(source: File): Promise<File> {
  const bytes = await source.arrayBuffer();
  if (bytes.byteLength !== source.size) throw new Error("The file is shorter than it says");
  return new File([bytes], source.name, { type: source.type, lastModified: source.lastModified });
}

/**
 * Saves bytes kept in memory (a small received file, a voice message made MP3 here) through the system's save
 * dialog where files are real files (Desktop): a copy staged next to them, saved, and removed only once the save
 * has finished (the command answers after the dialog and the copy). Null where there is no such dialog. A dialog that
 * never answers keeps the copy until the app next starts, which removes every `save-` copy
 * (`remove_staged_saves` in apps/desktop/src/file_store.rs).
 */
async function saveStaged(blob: Blob, name: string): Promise<boolean | null> {
  const native = await fileBytesOf("native");
  if (!native?.save) return null;
  const copy = `save-${crypto.randomUUID()}`;
  try {
    await native.stage(copy, blob);
    return await native.save(copy, name);
  } finally {
    await native.remove(copy).catch(() => {});
  }
}

/** A state's payments by what they answer: the contact's request by the ask it answers, their payment on its way by our request. */
interface PaymentAnswers { toAsk: Map<string | undefined, PaymentView>; onItsWay: Map<string | undefined, PaymentView> }

/** Per payments object of a state (kept as it was while no payment changed), made once for it, not per lookup. */
const answersOf = new WeakMap<Record<string, PaymentView>, PaymentAnswers>();

/**
 * The payments answering an ask or a request of ours, in one pass over `payments`: each of our expired requests looks
 * for the contact's payment on its way on every engine state, and a pass over every stored payment for each cost
 * N requests x M payments. The first that matches, as `find` over `Object.values` gave.
 */
function paymentAnswers(payments: Record<string, PaymentView> | undefined): PaymentAnswers | undefined {
  if (!payments) return undefined;
  let answers = answersOf.get(payments);
  if (answers) return answers;
  answers = { toAsk: new Map(), onItsWay: new Map() };
  for (const p of Object.values(payments)) {
    if (p.direction !== "in") continue;
    if (p.kind === "request" && !answers.toAsk.has(p.ask)) answers.toAsk.set(p.ask, p);
    else if (p.kind === "payment" && p.state === "pending" && !answers.onItsWay.has(p.requestId)) answers.onItsWay.set(p.requestId, p);
  }
  answersOf.set(payments, answers);
  return answers;
}

/** Ephemeral services for the shared UI, backed by the browser peer. */
/**
 * The wallet calls, acting on one network's wallets when bound to it (the card they are made on), else on the
 * network older pages showed. A payment still goes through the wallet of its own network either way.
 */
function walletPlatform(network?: WalletNetwork, card?: string): WalletPlatform {
  const on = network ? { network } : undefined;
  // The Lightning calls of a platform bound to one card go through it; unbound, through the network's default.
  const ln = { ...on, ...(card ? { card } : {}) };
  const bound = () => { if (!network || !card) throw new Error("Pick a Lightning card first"); return { network, card }; };
  return {
    network,
    lightningCard: card,
    forNetwork: (next) => walletPlatform(next),
    forLightning: (next) => walletPlatform(network, next),
    lightningSetReceive: () => engine.call("lightningSetReceive", bound()),
    lightningRename: (name) => engine.call("lightningRename", { ...bound(), name }),
    create: (params) => engine.call("walletCreate", params),
    remove: (params) => engine.call("walletRemove", params),
    testCoins: (params) => engine.call("walletTestCoins", params),
    setupRetry: (type) => engine.call("walletSetupRetry", { type }),
    setupDismiss: (type) => engine.call("walletSetupDismiss", { type }),
    usdtCreate:params=>engine.call("usdtCreate",params),
    usdtUnlock:password=>engine.call("usdtUnlock",{password,...(network?{network}:{})}),
    usdtReveal:password=>engine.call("usdtReveal",{password,...(network?{network}:{})}),
    usdtLock:()=>engine.call("usdtLock",on),
    usdtRefresh:()=>engine.call("usdtRefresh",on),
    usdtExportBackup:password=>engine.call("usdtExportBackup",{password,...(network?{network}:{})}),
    usdtRestoreBackup:(text,password)=>engine.call("usdtRestoreBackup",{text,password,...(network?{network}:{})}),
    arkCreate: (params) => engine.call("arkCreate",params),
    arkUnlock: (password) => engine.call("arkUnlock",{password,...(network?{network}:{})}),
    arkLock: () => engine.call("arkLock",on),
    arkBackup: (password) => engine.call("arkBackup",{password,...(network?{network}:{})}),
    arkExportBackup:(password)=>engine.call("arkExportBackup",{password,...(network?{network}:{})}),
    arkRestoreBackup:(text,password)=>engine.call("arkRestoreBackup",{text,password,...(network?{network}:{})}),
    arkRefresh: () => engine.call("arkRefresh",on),
    arkRecover: () => engine.call("arkRecover",on),
    barkCreate: (params) => engine.call("barkCreate",params),
    barkBackup: () => engine.call("barkBackup",on),
    barkExportBackup: (password) => engine.call("barkExportBackup",{password,...(network?{network}:{})}),
    barkRestoreBackup: (text,password) => engine.call("barkRestoreBackup",{text,password,...(network?{network}:{})}),
    barkRefresh: () => engine.call("barkRefresh",on),
    barkBoard: () => engine.call("barkBoard",on),
    fedimintPreview: (invite) => engine.call("fedimintPreview", { invite, ...(network?{network}:{}) }),
    fedimintJoin: (invite, recover) => engine.call("fedimintJoin", { invite, recover, ...(network?{network}:{}) }),
    fedimintLeave: (federation) => engine.call("fedimintLeave", { federation }),
    fedimintRefresh: () => engine.call("fedimintRefresh", on),
    fedimintSpendNotes: (federation, amount, confirmedReal) => engine.call("fedimintSpendNotes", { federation, amount, ...(confirmedReal ? { confirmedReal: true as const } : {}) }),
    fedimintReceiveNotes: (notes) => engine.call("fedimintReceiveNotes", { notes, ...(network?{network}:{}) }),
    fedimintInvoice: (federation, amount, memo) => engine.call("fedimintInvoice", { federation, amount, memo }),
    fedimintTakeBack: (federation, operation) => engine.call("fedimintTakeBack", { federation, operation }),
    fedimintBackup: () => engine.call("fedimintBackup", on),
    fedimintExportBackup: (password) => engine.call("fedimintExportBackup", { password, ...(network?{network}:{}) }),
    fedimintRestoreBackup: (text, password) => engine.call("fedimintRestoreBackup", { text, password, ...(network?{network}:{}) }),
    fedimintRestorePhrase: (mnemonic, invites) => engine.call("fedimintRestorePhrase", { mnemonic, invites, ...(network?{network}:{}) }),
    sparkCreate: (params) => engine.call("sparkCreate",params),
    sparkBackup: () => engine.call("sparkBackup",on),
    sparkExportBackup: (password) => engine.call("sparkExportBackup",{password,...(network?{network}:{})}),
    sparkRestoreBackup: (text,password,apiKey) => engine.call("sparkRestoreBackup",{text,password,apiKey,...(network?{network}:{})}),
    sparkRefresh: () => engine.call("sparkRefresh",on),
    sparkUseForLightning: () => engine.call("sparkUseForLightning",on),
    preparePayment: (params) => engine.call("preparePayment",{...params,...(network?{network}:{})}),
    approvePayment: (id,confirmedReal) => engine.call("approvePayment",{id,...(confirmedReal?{confirmedReal:true as const}:{})}),
    reconcilePayment: (id) => engine.call("reconcilePayment",{id}),
    cancelPayment: (id) => engine.call("cancelPayment",{id}),

    testMintUrl: TEST_MINT,
    testMintUrls: TEST_MINTS,
    getState: () => {
      const state = engine.state?.wallet;
      if (!state || !network) return state ?? null;
      // One network's wallets, in the shape every panel reads; what the profile has and can make stays whole. Bound to
      // a Lightning card, `lightning` is that card's.
      const here = state.networks?.[network];
      const lightning = card ? here?.lightnings?.find((c) => c.card === card) ?? here?.lightning : here?.lightning;
      return { ...state, ...here, lightning, mode: network };
    },
    // The test mint is for trying things out right away, so it takes over as primary.
    addMint: async (url) => void (await engine.call("walletAddMint", { url, primary: TEST_MINTS.includes(url), ...on })),
    setPrimaryMint: (url) => engine.call("walletSetPrimaryMint", { url }),
    removeMint: (url, acceptLoss) => engine.call("walletRemoveMint", { url, ...(acceptLoss ? { acceptLoss } : {}) }),
    receiveLightning: (amount, via) => engine.call("walletReceiveLightning", { amount, via, ...ln }),
    watchInvoice: (invoice) => engine.call("walletWatchInvoice", { invoice, ...on }),
    quoteInvoice: (invoice, via, amount) => engine.call("walletQuoteInvoice", { invoice, via, amount, ...ln }),
    loadProviders: () => engine.call("loadWalletProviders"),
    walletPage: (open, wallet) => engine.call("walletPage", { open, ...(wallet ? { wallet } : {}) }),
    lightningSetSource: (providerId, values) => engine.call("lightningSetSource", { providerId, values, ...ln }),
    lightningClearSource: () => engine.call("lightningClearSource", ln),
    lightningRetrySource: () => engine.call("lightningRetrySource", ln),
    lightningReconfigureSource: (values) => engine.call("lightningReconfigureSource", { values, ...ln }),
    bitcoinSetSource: (providerId, values) => engine.call("bitcoinSetSource", { providerId, values, ...(network?{network}:{}) }),
    bitcoinClearSource: () => engine.call("bitcoinClearSource", on),
    bitcoinRetrySource: () => engine.call("bitcoinRetrySource", on),
    bitcoinReconfigureSource: (values) => engine.call("bitcoinReconfigureSource", { values, ...(network?{network}:{}) }),
    bitcoinReceiveAddress: () => engine.call("bitcoinReceiveAddress", on),
    bitcoinRefresh: () => engine.call("bitcoinRefresh", on),
    payQuote: async (quote, mint, note, confirmedReal, chat) => {
      const linkId = chat && engine.linkByPeer(chat.peerPubKey)?.id;
      return (await engine.call("walletPayQuote", { quote, mint, note, ...(confirmedReal ? { confirmedReal: true as const } : {}), ...(chat && linkId ? { linkId, invoice: chat.invoice } : {}) })).paid;
    },
    resolveLightningAddress: (text) => engine.call("lnurlResolve", { text, ...(network?{network}:{}) }),
    lightningAddressInvoice: (id, amount, comment) => engine.call("lnurlInvoice", { id, amount, comment, ...(network?{network}:{}) }),
    async checkPayment(peerPubKeyZ32, paymentId) {
      const link = engine.linkByPeer(peerPubKeyZ32);
      if (!link) throw new Error("Ghostly is still starting. Try again in a moment.");
      await engine.call("checkPayment", { linkId: link.id, paymentId });
    },
    receiveToken: async (token) => { const { amount, fee } = await engine.call("walletReceiveToken", { token }); return { amount, fee: fee ?? 0 }; },
    inspectCashu: async (text) => (await engine.call("walletInspectCashu", { text })).inspection,
    exportTokens: () => engine.call("walletExport", on),
    quoteCashuToOnchain: (params) => engine.call("quoteCashuToOnchain", { ...params, ...(network ? { network } : {}) }),
    withdrawCashuToOnchain: (params) => engine.call("withdrawCashuToOnchain", { ...params, ...(network ? { network } : {}) }),
    listPendingOnchainSwaps: (includeTerminal) => engine.call("listPendingOnchainSwaps", { ...(network ? { network } : {}), ...(includeTerminal !== undefined ? { includeTerminal } : {}) }),
    recoverPendingOnchainSwaps: () => engine.call("recoverPendingOnchainSwaps", on),
    backupReminder: (event) => engine.call("walletBackupReminder", event),
    async send(peerPubKeyZ32, amount, memo, confirmedReal) {
      const link = engine.linkByPeer(peerPubKeyZ32);
      if (!link) throw new Error("Ghostly is still starting. Try again in a moment.");
      const timestamp = Date.now();
      const { paymentId } = await engine.call("sendPayment", { linkId: link.id, amount, memo, timestamp, ...(network?{network}:{}), ...(confirmedReal ? { confirmedReal: true as const } : {}) });
      return { timestamp, paymentId };
    },
    async request(peerPubKeyZ32, amount, memo, method, rail) {
      const link = engine.linkByPeer(peerPubKeyZ32);
      if (!link) throw new Error("Ghostly is still starting. Try again in a moment.");
      const timestamp = Date.now();
      const { paymentId } = await engine.call("requestPayment", { linkId: link.id, amount, memo, timestamp, method, rail, ...ln });
      return { timestamp, paymentId };
    },
    async payRequest(peerPubKeyZ32, paymentId, options) {
      const link = engine.linkByPeer(peerPubKeyZ32);
      if (!link) throw new Error("Ghostly is still starting. Try again in a moment.");
      const { confirmedReal, ...rest } = options ?? {};
      await engine.call("payRequest", { linkId: link.id, paymentId, ...rest, ...ln, ...(confirmedReal ? { confirmedReal: true as const } : {}) });
    },
    reclaim: (paymentId) => engine.call("reclaimPayment", { paymentId }),
    getPayment: (paymentId) => engine.state?.payments[paymentId] ?? null,
    async askToPay(peerPubKeyZ32, amount, method, memo) {
      const link = engine.linkByPeer(peerPubKeyZ32);
      if (!link) throw new Error("Ghostly is still starting. Try again in a moment.");
      return engine.call("askToPay", { linkId: link.id, amount, method, memo, timestamp: Date.now(), ...(network?{network}:{}) });
    },
    answerTo: (askId) => paymentAnswers(engine.state?.payments)?.toAsk.get(askId) ?? null,
    paymentOnItsWay: (requestId) => paymentAnswers(engine.state?.payments)?.onItsWay.get(requestId) ?? null,
  };
}

export const servicesPlatform: ServicesPlatform | null = {
  // Mini-apps (WISP 1200) where the host frames them: the web app. Nothing reaches this while the feature is off.
  get apps() {
    const { appRunner, appNetRunner, appRunnerServed } = getBrowserHost();
    return appRunner ? engineApps(appRunner, appNetRunner, appRunnerServed) : null;
  },

  subscribe: (listener) => {
    preparingListeners.add(listener);
    const stop = engine.subscribe(listener);
    return () => { preparingListeners.delete(listener); stop(); };
  },

  isOnline: () => engine.state?.settings.online ?? false,
  setOnline: (online) => engine.call("updateSettings", { settings: { online } }),

  getSharedServices: () => engine.state?.services ?? [],

  async shareService(name, target) {
    const { origin } = parseLocalTarget(target);
    const pattern = localAccessPattern(origin);
    const host = getBrowserHost();
    const add = async () => { await engine.call("addService", { name, target }); };
    // A second round only when another tab gave the access back between the yes and the app's row (the extension).
    for (let round = 0; round < 2; round++) {
      // Where the platform asks the user, it only does so from a user gesture: this has to come first.
      const granted = await host.requestLocalAccess(pattern, origin);
      if (!granted) break;
      if (!host.withLocalAccess) return add();
      if (await host.withLocalAccess(pattern, origin, add)) return;
    }
    throw new Error("Ghostly needs your permission to reach that local address");
  },
  async localAccessNeeded(target) {
    const host = getBrowserHost();
    if (!host.localAccessAllowed) return false;
    try { return !(await host.localAccessAllowed(parseLocalTarget(target).origin)); } catch { return false; }
  },
  async allowLocalAccess(target) {
    // From the click, as when it was shared.
    await askLocalAccess(target);
  },
  async removeService(serviceId) {
    // Read before the call: the state after it may not have caught up yet.
    const services = engine.state?.services ?? [];
    const origin = originOf(services.find((s) => s.id === serviceId)?.target);
    await engine.call("removeService", { serviceId });
    // The last app at that address: the host may stop reaching it (desktop: Rust's list; the extension first checks
    // the host's other ports and its other profiles, which share one permission for it).
    if (origin && !services.some((s) => s.id !== serviceId && originOf(s.target) === origin)) {
      await getBrowserHost().forgetLocalAccess?.(origin).catch(() => {});
    }
  },
  async setServiceEnabled(serviceId, enabled) {
    // On again, it asks for its address as Allow does: the extension turns an app off when Chrome's site access to its
    // host is taken back, and turned on without it its contacts were refused until a second click on Allow.
    const target = enabled ? engine.state?.services.find((s) => s.id === serviceId)?.target : undefined;
    if (target) await askLocalAccess(target);
    await engine.call("setServiceEnabled", { serviceId, enabled });
  },
  setServiceShared: (serviceId, peerPubKeyZ32, shared) => engine.call("setServiceShared", { serviceId, peerPubKeyZ32, shared }),

  getPeer(peerPubKeyZ32) {
    const link = engine.linkByPeer(peerPubKeyZ32);
    return link ? { id: link.id, deliveryMode: link.deliveryMode, textDelivery: link.textDelivery, canSendText: link.canSendText, dhtDelivery: link.dhtDelivery, hold: link.hold, capabilities: link.capabilities, sessionOffers: link.sessionOffers, callsUnavailable: link.callsUnavailable, ...(link.blocked && { blocked: true as const }), paymentMethods: link.paymentMethods, paymentNetworks: link.paymentNetworks, pairing: link.pairing, transportWait: link.transportWait, dataLink: link.dataLink, online: link.peerOnline, services: link.peerServices } : null;
  },
  async setChatPaymentMethods(peerPubKeyZ32, methods, networks) {
    const link = engine.linkByPeer(peerPubKeyZ32);
    if (!link) throw new Error("Ghostly is still starting. Try again in a moment.");
    await engine.call("setChatPaymentMethods", { linkId: link.id, methods, ...(networks ? { networks } : {}) });
  },
  async setChatHold(peerPubKeyZ32, enabled) {
    const link = engine.linkByPeer(peerPubKeyZ32);
    if (!link) throw new Error("Ghostly is still starting. Try again in a moment.");
    await engine.call("setChatHold", { linkId: link.id, enabled });
  },
  setHoldStorage: (holdStorage) => engine.call("updateSettings", { settings: { holdStorage } }),
  connect(peerPubKeyZ32) {
    const link = engine.linkByPeer(peerPubKeyZ32);
    if (link) void engine.call("connect", { linkId: link.id }).catch(() => {});
  },
  async openService(peerPubKeyZ32, serviceId) {
    const link = engine.linkByPeer(peerPubKeyZ32);
    if (!link) throw new Error("Ghostly is still starting. Try again in a moment.");
    // Hide my IP from contacts as it is now: while it is on, the app loads nothing but its own origin.
    await getBrowserHost().openService(peerPubKeyZ32, serviceId, viewerTag(link.myPubKeyZ32), engine.state?.settings.relayOnly === true);
  },
  openPaymentLink(uri) {
    const open = getBrowserHost().openPaymentLink;
    return open ? open(uri) : null;
  },
  get fullscreenWindow() {
    const fullscreen = getBrowserHost().fullscreenWindow;
    return fullscreen ? (on: boolean) => fullscreen(on) : null;
  },
  shareText(text, anchor) {
    const share = getBrowserHost().shareText;
    return share ? share(text, anchor) : null;
  },
  readClipboardText() {
    const read = getBrowserHost().readClipboardText;
    return read ? read() : null;
  },
  readClipboardFiles() {
    const read = getBrowserHost().readClipboardFiles;
    return read ? read() : null;
  },
  callMedia: () => getBrowserHost().callMedia ?? null,
  get features() {
    return getBrowserHost().features;
  },
  get notice() {
    return getBrowserHost().notice;
  },

  maxFileBytes: LIMITS.maxFileBytes,

  fileTooLarge(peerPubKeyZ32, size) {
    const link = engine.linkByPeer(peerPubKeyZ32);
    // files/3: the contact's device said how much it can take; otherwise it is asked when the file is offered.
    if (link?.capabilities?.largeFiles) {
      const room = link.peerFileRoom;
      return typeof room === "number" && size > room ? `Not enough space on your contact's device for this file (${formatFileSize(room)} free).` : null;
    }
    if (!link?.profile || link.capabilities?.files) {
      if (size <= LIMITS.maxFileBytes) return null;
      return link?.profile
        ? `That file is too large for your contact's app (max ${formatFileSize(LIMITS.maxFileBytes)}). Larger files need an updated Ghostly on their side.`
        : `That file is too large (max ${formatFileSize(LIMITS.maxFileBytes)}).`;
    }
    // Not live: whatever the contact takes is known when the file goes.
    return null;
  },

  async sendFile(peerPubKeyZ32, picked, options) {
    const link = engine.linkByPeer(peerPubKeyZ32);
    if (!link) throw new Error("Ghostly is still starting. Try again in a moment.");
    // Refused only by a live contact that takes no files: while not live, the peer keeps it and sends it when live.
    if (link.profile && !link.capabilities?.files && link.dataLink === "open") throw new Error("Connect to an updated peer to send files");
    const tooLarge = servicesPlatform!.fileTooLarge!(peerPubKeyZ32, picked.size);
    if (tooLarge) throw new Error(tooLarge);
    const source = options?.voice ? picked : await sendable(picked);

    const wireId = toBase64Url(randomBytes(12));
    // A reply (WISP 400 § Replies) goes with the file as it goes with a text: the engine keeps it and sends it along.
    const replyTo = options?.replyTo;
    // A picture goes with its size, read from its first bytes, so the contact's chat keeps its place while it loads.
    const image = options?.voice || options?.video ? undefined : await readImageMeta(source, sanitizeMime(source.type));
    const file = {
      // Its own key space: nothing a peer sends can land on this id.
      id: `${link.id}-out-${wireId}`,
      name: sanitizeFileName(source.name),
      size: source.size,
      mime: sanitizeMime(source.type),
      ...(options?.voice && { voice: parseVoiceMeta(options.voice, sanitizeMime(source.type)) }),
      // A description that does not check out is left off: the video still goes, without a poster.
      ...(!options?.voice && options?.video && { video: parseVideoMeta(options.video, sanitizeMime(source.type)) }),
      ...(image && { image }),
    };
    if (options?.voice && !file.voice) throw new Error("That recording cannot be sent as a voice message");
    // The page and the peer share this database and the file storage; the bytes never go through a message.
    // A small file is kept whole; a larger one is copied into file storage a step at a time.
    const timestamp = Date.now();
    const metadata = { name: file.name, size: file.size, mime: file.mime, timestamp, voice: file.voice, video: file.video, image: file.image };
    const transfer = { state: "transferring" as const, transferred: 0, size: file.size };
    if (source.size <= SMALL_FILE_BYTES) {
      // Kept as a copy of its bytes, never the picked File (`detached`), and digested from that copy: sending never has
      // to read the stored copy back whole, and what is kept is what was digested.
      const kept = await copying(detached(source));
      const digest = await copying(blobDigest(kept));
      keepJustSent(file.id, new Blob([kept], { type: file.mime }), file);
      await copying(fileStore.put({ id: file.id, linkId: link.id, blob: kept, digest, createdAt: timestamp, direction: "out", wireId, metadata, transfer }));
      try {
        await engine.call("sendFile", { linkId: link.id, file, timestamp, ...(replyTo && { replyTo }) });
      } catch (error) {
        // Refused before it started (the contact's app takes no files, a stopped chat, offline): nothing is in the chat,
        // so the copy goes too, and the composer says why. Not one that may have gone (the peer went away before it
        // answered): its row may be in the chat, and the next peer sends this copy.
        if ((error as Error)?.message !== MAYBE_SENT) {
          justSent.delete(file.id);
          await fileStore.delete(file.id).catch(() => {});
        }
        throw error;
      }
      return { timestamp, file };
    }
    // Copied first, which takes a while for a large file: the bubble shows the copy, then the transfer.
    preparing.set(file.id, { state: "transferring", stage: "preparing", transferred: 0, size: file.size });
    preparingChanged(true);
    let staged = false;
    void (async () => {
      const bytes = await fileBytes();
      await whileCopying(file.id, file.size, async () => {
        const digest = await bytes.stage(file.id, source, (copied) => {
          preparing.set(file.id, { state: "transferring", stage: "preparing", transferred: copied, size: file.size });
          preparingChanged();
        });
        await fileStore.put({ id: file.id, linkId: link.id, bytes: bytes.kind, digest, createdAt: timestamp, direction: "out", wireId, metadata, transfer });
      });
      // Copied: from here a refusal is the chat's, said as it is (its bubble keeps Retry), not a failed copy.
      staged = true;
      await engine.call("sendFile", { linkId: link.id, file, timestamp, ...(replyTo && { replyTo }) });
      preparing.delete(file.id);
      preparingChanged(true);
    })().catch((error: unknown) => {
      const reason = error instanceof Error ? error.message : String(error);
      const full = /quota|space|full/i.test(reason) || (error as { name?: string })?.name === "QuotaExceededError";
      // A copy that failed left nothing stored to send again: no Retry (`retry: false`), the file is picked again. Said
      // as core says a copy it could not read (chatFiles.ts), so the app has words for it in every language.
      const failed: FileTransferState = staged ? { state: "failed", transferred: 0, size: file.size, error: reason }
        : { state: "failed", transferred: 0, size: file.size, direction: "out", retry: false, error: full ? "Not enough space on this device to send it" : `Could not read the file: ${reason}` };
      preparing.set(file.id, failed);
      if (!staged) keepUnsent(file.id, failed);
      preparingChanged(true);
    });
    return { timestamp, file };
  },
  async sendGroupFile(groupId, picked, options) {
    if (picked.size > GROUP_FILE_LIMITS.maxBytes) throw new Error(`A group takes files of up to ${formatFileSize(GROUP_FILE_LIMITS.maxBytes)}`);
    if (!picked.size) throw new Error("An empty file cannot go to a group");
    // A file the group would refuse anyway (its files of the minute are taken, or this profile is not in it) is refused
    // before any of it is read or kept: up to 100 MiB would be copied in and hashed, then deleted. The announcement
    // checks again.
    const check = await engine.call("groupFileCheck", { groupId });
    if (check.error) throw new Error(check.error);
    const source = options?.voice ? picked : await sendable(picked);
    const mime = sanitizeMime(source.type);
    const image = options?.voice || options?.video ? undefined : await readImageMeta(source, mime);
    const file = {
      // The group's own key space, as the engine names a file it announces (`groupFileId` in engine/groupFiles.ts).
      id: `group-${groupId}-out-${toBase64Url(randomBytes(12))}`,
      name: sanitizeFileName(source.name),
      size: source.size,
      mime,
      ...(options?.voice && { voice: parseVoiceMeta(options.voice, mime) }),
      ...(!options?.voice && options?.video && { video: parseVideoMeta(options.video, mime) }),
      ...(image && { image }),
    };
    if (options?.voice && !file.voice) throw new Error("That recording cannot be sent as a voice message");
    // Its bytes and their digest first, as a chat's file: the announcement carries the digest, and members fetch the
    // bytes from here. A large file is copied a step at a time; nothing shows in the group until it is announced.
    const timestamp = Date.now();
    const metadata = { name: file.name, size: file.size, mime, timestamp, voice: file.voice, video: file.video, image: file.image };
    const record = { id: file.id, linkId: `group:${groupId}`, createdAt: timestamp, direction: "out" as const, metadata, transfer: { state: "transferring" as const, transferred: 0, size: file.size } };
    await copying((async () => {
      if (source.size <= SMALL_FILE_BYTES) {
        // A copy of its bytes, never the picked File (`detached`).
        const kept = await detached(source);
        keepJustSent(file.id, new Blob([kept], { type: mime }), file);
        await fileStore.put({ ...record, blob: kept, digest: await blobDigest(kept) });
      } else {
        const bytes = await fileBytes();
        await whileCopying(file.id, file.size, async () => fileStore.put({ ...record, bytes: bytes.kind, digest: await bytes.stage(file.id, source) }));
      }
    })());
    const result = await engine.call("sendGroupFile", { groupId, file, ...(options?.replyTo && { replyTo: options.replyTo }) })
      .catch((error: unknown) => ({ error: error instanceof Error ? error.message : String(error), messageId: undefined }));
    if (result.error) {
      // Not announced: nothing is in the group, so the copy goes too, and the composer says why. Not one that may have
      // been (the peer went away before it answered): members may fetch this copy.
      if (result.error !== MAYBE_SENT) {
        justSent.delete(file.id);
        await removeStored(file.id).catch(() => {});
      }
      throw new Error(result.error);
    }
    return { file, ...(result.messageId && { messageId: result.messageId }) };
  },
  async retryFile(fileId) {
    const stored = await fileStore.get(fileId);
    if (!stored?.metadata || stored.direction !== "out") throw new Error("This file cannot be retried");
    const link = engine.state?.links.find(link => link.id === stored.linkId);
    if (!link || (link.profile && !link.capabilities?.files)) throw new Error("Connect to an updated peer first");
    await engine.call("sendFile", { linkId: stored.linkId, file: { id: fileId, ...stored.metadata }, timestamp: stored.metadata.timestamp });
  },
  async deleteMessage(peerPubKeyZ32, messageId) {
    // A deleted file is not shown again from memory either.
    justSent.clear();
    const link = engine.linkByPeer(peerPubKeyZ32);
    if (link) await engine.call("deleteMessage", { linkId: link.id, messageId });
  },
  getTransfer: (fileId) => {
    // The first bubble drawn: a copy a page cut off before this one says so, and its bytes go.
    void settleCutCopies();
    return preparing.get(fileId) ?? engine.state?.transfers[fileId] ?? unsentFiles()[fileId] ?? null;
  },
  transfersRestored: () => engine.state?.transfersRestored ?? false,
  // What the engine keeps no view of in its states, read from the file's record: a group's file waiting for its
  // Download, a 1:1 file that ended failed, declined or cancelled (`endedFileTransfer`).
  storedTransfer: async (fileId) => {
    const stored = await fileStore.get(fileId).catch(() => undefined);
    return waitingGroupFile(stored) ?? endedFileTransfer(stored);
  },
  async fileAction(fileId, action) {
    // A file's local id starts with its chat's.
    const linkId = engine.state?.links.find((link) => fileId.startsWith(`${link.id}-in-`) || fileId.startsWith(`${link.id}-out-`))?.id
      // A group's file, `group-<group>-in-…`: the group's `group:<id>` (WISP 503).
      ?? (() => { const group = engine.state?.groups.find((g) => fileId.startsWith(`group-${g.id}-`)); return group && `group:${group.id}`; })()
      ?? (await fileStore.get(fileId).catch(() => undefined))?.linkId;
    if (!linkId) throw new Error("This file is no longer here");
    await engine.call("fileAction", { linkId, fileId, action });
  },
  async getFile(fileId) {
    const held = justSent.get(fileId);
    if (held) return held.slice(0, held.size, safeBlobType(held.type));
    const stored = await fileStore.get(fileId);
    if (!stored) return null;
    // Files stored before received types were cleaned up may still carry the peer's type.
    return storedBlob(stored, safeBlobType(stored.blob?.type || stored.metadata?.mime || ""));
  },
  async fileHeld(fileId) {
    if (justSent.has(fileId)) return "here";
    const stored = await fileStore.get(fileId);
    if (!stored) return "gone";
    if (stored.leftOut) return "left-out";
    if (stored.blob) return "here";
    const bytes = stored.bytes && await fileBytesOf(stored.bytes);
    return bytes && (await bytes.size(fileId).catch(() => null)) !== null ? "here" : "gone";
  },
  async streamFile(fileId) {
    const stored = await fileStore.get(fileId);
    const bytes = stored?.bytes && await fileBytesOf(stored.bytes);
    if (!stored || !bytes?.stream) return null;
    return bytes.stream(fileId, safeBlobType(stored.metadata?.mime || ""));
  },
  async saveFile(fileId, name) {
    const stored = await fileStore.get(fileId);
    const saveAs = name ?? stored?.metadata?.name;
    if (!stored || !saveAs) return null;
    const bytes = stored.bytes && await fileBytesOf(stored.bytes);
    if (bytes?.save) return bytes.save(fileId, saveAs);
    // A small file (a voice message, most pictures) is kept as a Blob, saved like any bytes made here.
    return stored.blob ? saveStaged(stored.blob, saveAs) : null;
  },
  saveBlob: (blob, name) => saveStaged(blob, name),

  wallet: walletPlatform(),

  getNetwork() {
    const state = engine.state;
    if (!state) return null;
    const refusingOrigin = state.transport.discovery?.relays.filter((health) => health.refused === "origin").map((health) => health.relay) ?? [];
    return {
      protocol: state.transport.protocol,
      kind: state.transport.direct ? "direct" as const : "relays" as const,
      relays: state.settings.relays,
      defaultRelays: DEFAULT_RELAYS,
      turn: state.settings.iceServers[0] ?? null,
      ...(state.transport.iroh ? { iroh: { relays: state.settings.irohRelays ?? [], defaultRelays: state.transport.iroh.defaults } } : {}),
      hyperdhtRelay: state.settings.hyperdhtRelay ?? DEFAULT_HYPERDHT_RELAY,
      pushRelay: state.settings.pushRelay ?? "",
      ...(state.pushRelayRefused ? { pushRelayRefused: { http: state.pushRelayRefused.http, ...(state.pushRelayRefused.text !== undefined ? { text: state.pushRelayRefused.text } : {}) } } : {}),
      ...(refusingOrigin.length ? { relaysRefusingOrigin: refusingOrigin } : {}),
      relayOnly: state.settings.relayOnly === true,
      ...(state.transport.direct ? { readRelays: state.settings.readRelays === true } : {}),
      ...(state.transport.directBlocked ? { directBlocked: true } : {}),
      ...(state.transport.clockOffMs !== undefined ? { clockOffMs: state.transport.clockOffMs } : {}),
    };
  },
  setNetwork: ({ relays, turn, irohRelays, hyperdhtRelay, readRelays, pushRelay, relayOnly }) =>
    // `turn` left out leaves the TURN server as it is (a switch saved on its own, say).
    engine.call("updateSettings", { settings: { relays, ...(turn !== undefined ? { iceServers: turn?.urls ? [turn] : [] } : {}), ...(irohRelays ? { irohRelays } : {}), ...(hyperdhtRelay !== undefined ? { hyperdhtRelay } : {}), ...(readRelays !== undefined ? { readRelays } : {}), ...(pushRelay !== undefined ? { pushRelay } : {}), ...(relayOnly !== undefined ? { relayOnly } : {}) } }),
};
