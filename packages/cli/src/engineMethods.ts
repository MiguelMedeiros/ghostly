import { isZ32Key } from "@ghostly/core";

/**
 * What each call of the app's `EngineApi` (packages/browser/src/shared/rpc.ts) takes, as `engine --list --verbose`
 * shows it: `{ linkId, label }` an object with these keys (`?` an optional one), a type's name for an object of that
 * type, "" nothing; a trailing `?` when the object may be left out. `engineMethods.test.ts` reads it out of rpc.ts and
 * keeps the two equal. The device calls (WISP 06): a CLI profile is always on one device, so they answer or refuse
 * (`SINGLE_DEVICE_REFUSED`, `SINGLE_DEVICE_ANSWERS`).
 */
export const ENGINE_PARAMS: Readonly<Record<string, string>> = {
  // A CLI engine never waits for it: the CLI opens an encrypted profile before the engine starts (profileKey.ts).
  unlockProfile: "{ passphrase }",
  usdtCreate: "UsdtCreate",
  usdtUnlock: "{ password, network? }",
  usdtReveal: "{ password?, network? }",
  usdtLock: "{ network? }?",
  usdtRefresh: "{ network? }?",
  usdtExportBackup: "{ password, network? }",
  usdtRestoreBackup: "{ text, password, network? }",
  arkCreate: "ArkCreate",
  arkUnlock: "{ password, network? }",
  arkLock: "{ network? }?",
  arkBackup: "{ password?, network? }",
  arkExportBackup: "{ password, network? }",
  arkRestoreBackup: "{ text, password, network? }",
  arkRefresh: "{ network? }?",
  arkRecover: "{ network? }?",
  barkCreate: "BarkCreate",
  barkBackup: "{ network? }?",
  barkExportBackup: "{ password, network? }",
  barkRestoreBackup: "{ text, password, network? }",
  barkRefresh: "{ network? }?",
  barkBoard: "{ network? }?",
  fedimintPreview: "{ invite, network? }",
  fedimintJoin: "{ invite, recover?, network? }",
  fedimintLeave: "{ federation }",
  fedimintRefresh: "{ network? }?",
  fedimintSpendNotes: "{ federation, amount, confirmedReal? }",
  fedimintReceiveNotes: "{ notes, network? }",
  fedimintInvoice: "{ federation, amount, memo? }",
  fedimintTakeBack: "{ federation, operation }",
  fedimintBackup: "{ network? }?",
  fedimintExportBackup: "{ password, network? }",
  fedimintRestoreBackup: "{ text, password, network? }",
  fedimintRestorePhrase: "{ mnemonic, invites, network? }",
  sparkCreate: "SparkCreate",
  sparkBackup: "{ network? }?",
  sparkExportBackup: "{ password, network? }",
  sparkRestoreBackup: "{ text, password, apiKey?, network? }",
  sparkRefresh: "{ network? }?",
  sparkUseForLightning: "{ network? }?",
  preparePayment: "{ target, amount, feeCap, payee, linkId?, requestId?, memo?, network? }",
  approvePayment: "{ id, confirmedReal? }",
  reconcilePayment: "{ id }",
  cancelPayment: "{ id }",
  refreshPublicProfiles: "{ linkId, force? }",
  choosePublicProfile: "{ linkId, choice }",
  preparePeerProof: "{ linkId, externalKey, adapter? }",
  submitPeerProof: "{ linkId, challenge, event }",
  withdrawPeerProof: "{ linkId, adapter? }",
  beginIdentityProof: "{ provider, subject, validityDays? }",
  completeIdentityProof: "{ draftId, evidence }",
  cancelIdentityProof: "{ draftId }",
  removeIdentityProof: "{ id }",
  shareIdentityProof: "{ linkId, id }",
  withdrawIdentityProof: "{ linkId, id }",
  recheckIdentityProof: "{ linkId, id }",
  lookupIdentityDisplay: "{ linkId, id }",
  loadPublicProfile: "{ provider, subject, force? }",
  loadPublicPosts: "{ provider, subject, more?, force? }",
  loadPublicGraph: "{ provider, subject, force? }",
  loadPublicPostImage: "{ provider, subject, postId, index }",
  clearProfileData: "",
  setDidListed: "{ id, listed }",
  nostrLoadContact: "{ linkId, subject, what, more? }",
  nostrForgetContact: "{ linkId, subject }",
  nostrLoadOwn: "{ subject }",
  nostrOwnFollows: "{ subject }",
  nostrContactNotes: "{ linkId, subject }",
  nostrLookup: "NostrLookupRequest",
  nostrDraft: "NostrDraftRequest",
  nostrPublish: "{ draftId, event }",
  createLink: "",
  takeInvite: "",
  joinLink: "{ inviteCode }",
  ensureLink: "LinkParams & { inviteCode?: string }",
  confirmPair: "{ linkId, code }",
  pollNow: "{ linkId }",
  removeLink: "{ linkId }",
  renameLink: "{ linkId, label }",
  setActiveLink: "{ linkId }",
  sendMessage: "{ linkId, text, timestamp?, preview?, replyTo?, card? }",
  editMessage: "{ linkId, messageId, text, preview?, mentions?, card?, held? }",
  retryMessage: "{ linkId, messageId }",
  react: "{ linkId, messageId, emoji }",
  pinMessage: "{ linkId, messageId?, remove? }",
  appId: "{ linkId, ref }",
  appOpen: "{ linkId, ref, version, digest? }",
  appClose: "{ linkId, ref }",
  appSend: "{ linkId, ref, data, digest? }",
  appServe: "{ linkId, ref, file, digest? }",
  appUnserve: "{ linkId, serve }",
  appRangeAnswer: "{ linkId, app, request, bytes?, size?, error? }",
  appRemoteRead: "{ linkId, ref, serve, offset, length, digest? }",
  messageDetails: "{ linkId, messageId }",
  deleteMessage: "{ linkId, messageId }",
  removeMessage: "{ linkId, messageId }",
  exportLinks: "",
  noteChats: "{ linkIds }",
  sendFile: "{ linkId, file, timestamp, replyTo?, forwarded? }",
  sendGroupFile: "{ groupId, file, caption?, replyTo?, forwarded? }",
  groupFileCheck: "{ groupId }",
  forwardMessages: "{ linkId, messageIds, to }",
  fileAction: "{ linkId, fileId, action }",
  setDeliveryMode: "{ linkId, mode }",
  setTransportPreference: "{ linkId, preferred, fallback }",
  setChatTransport: "{ linkId, transport }",
  setChatPaymentMethods: "{ linkId, methods, networks? }",
  setChatHold: "{ linkId, enabled }",
  connect: "{ linkId }",
  walletAddMint: "{ url, primary?, network? }",
  walletCreate: "WalletCreate",
  walletRemove: "WalletRemove",
  walletTestCoins: "WalletTestCoins",
  walletSetupRetry: "{ type }",
  walletSetupDismiss: "{ type }",
  wake: "{ network?, returned? }?",
  peekProfile: "{ profile, dbName }",
  walletSetPrimaryMint: "{ url }",
  walletRemoveMint: "{ url, acceptLoss? }",
  walletReceiveLightning: "{ amount, via?, network?, card? }",
  walletWatchInvoice: "{ invoice, network? }",
  walletQuoteInvoice: "{ invoice, via?, network?, card?, amount? }",
  walletPayQuote: "{ quote, mint, note?, confirmedReal?, linkId?, invoice? }",
  lnurlResolve: "{ text, network? }",
  lnurlInvoice: "{ id, amount, comment?, network? }",
  checkPayment: "{ linkId, paymentId }",
  loadWalletProviders: "",
  walletPage: "{ open, wallet? }",
  lightningSetSource: "{ providerId, values, network?, card? }",
  lightningClearSource: "{ network?, card? }?",
  lightningRetrySource: "{ network?, card? }?",
  lightningReconfigureSource: "{ values, network?, card? }",
  lightningRefresh: "{ network?, card? }?",
  lightningSetReceive: "{ network, card }",
  lightningRename: "{ network, card, name }",
  bitcoinSetSource: "{ providerId, values, network? }",
  bitcoinClearSource: "{ network? }?",
  bitcoinRetrySource: "{ network? }?",
  bitcoinReconfigureSource: "{ values, network? }",
  bitcoinReceiveAddress: "{ network? }?",
  bitcoinRefresh: "{ network? }?",
  walletReceiveToken: "{ token }",
  walletInspectCashu: "{ text }",
  walletExport: "{ network? }?",
  quoteCashuToOnchain: "CashuOnchainQuoteRequest",
  withdrawCashuToOnchain: "CashuOnchainWithdrawRequest",
  listPendingOnchainSwaps: "{ network?, includeTerminal? }?",
  recoverPendingOnchainSwaps: "{ network? }?",
  walletBackupReminder: "{ event: \"later\"; wallet: string } | { event: \"profile\" }",
  sendPayment: "{ linkId, amount, memo?, timestamp, network?, confirmedReal? }",
  requestPayment: "{ linkId, amount, memo?, timestamp, method?, rail?, network?, card? }",
  requestGroupPayment: "{ groupId, amount, memo?, timestamp, rail, network?, card? }",
  groupPaymentHello: "{ groupId, member }",
  askToPay: "{ linkId, amount, method, memo?, timestamp, network? }",
  payRequest: "{ linkId, paymentId, via?, maxFee?, network?, confirmedReal?, card? }",
  reclaimPayment: "{ paymentId }",
  disconnect: "{ linkId }",
  addService: "{ name, target }",
  removeService: "{ serviceId }",
  setServiceEnabled: "{ serviceId, enabled }",
  setServiceShared: "{ serviceId, peerPubKeyZ32, shared }",
  updateSettings: "{ settings }",
  setCallSignal: "{ linkId, signal }",
  callOfferHeld: "{ linkId, ts }",
  setTyping: "{ linkId, typing, kind?, status? }",
  setGroupTyping: "{ groupId, typing, kind?, status? }",
  sendGroupP2PCallPresence: "{ groupId, presence }",
  sendGroupP2PCallSignal: "{ groupId, signal }",
  setPresence: "{ presence }",
  setOwnStatus: "{ status }",
  clearOwnStatus: "",
  getOwnStatus: "",
  setWakeSubscription: "{ subscription }",
  wakeConfirm: "{ endpoint }",
  setWakeMuted: "{ linkId, muted }",
  setContactBlocked: "{ peerPubKeyZ32, blocked }",
  setWakeOnline: "{ on }",
  wakeForCall: "{ linkId }",
  setCallOn: "{ on }",
  setFastPoll: "{ linkId, fast }",
  createGroup: "{ name, profile? }",
  inviteToGroup: "{ groupId, linkId }",
  acceptGroupInvitation: "{ groupId }",
  declineGroupInvitation: "{ groupId }",
  keepGroup: "{ groupId }",
  switchGroup: "{ groupId, to }",
  enableGroupLink: "{ groupId, reset? }",
  disableGroupLink: "{ groupId }",
  joinGroupByLink: "{ link }",
  sendGroupMessage: "{ groupId, text, mentions?, replyTo?, card? }",
  pressButton: "{ linkId, messageId, buttonId }",
  groupTaken: "{ groupId, messageId, edit?, reaction?, pin? }",
  groupChangeTaken: "{ groupId, change }",
  chatUnconfirmed: "{ linkId }",
  groupMessages: "{ groupId }",
  messagePage: "{ linkId, limit?, before?, after? }",
  chatsFound: "{ query, linkIds }",
  statusCardIndex: "",
  saveMessage: "{ linkId, messageId, remove? }",
  savedMessages: "",
  leaveGroup: "{ groupId }",
  removeGroupMember: "{ groupId, key }",
  makeGroupAdmin: "{ groupId, key }",
  setGroupHub: "{ groupId, key, role }",
  rotateGroup: "{ groupId }",
  setGroupPicture: "{ groupId, picture }",
  renameGroup: "{ groupId, name }",
  setGroupCall: "{ groupId, sfu, e2ee? }",
  groupCallToken: "{ groupId }",
  groupCallKey: "{ groupId }",
  groupCallModerate: "{ groupId, act, target?, src? }",
  groupCallOccupancy: "{ groupId }",
  forgetGroup: "{ groupId }",
  setGroupManage: "{ groupId, on }",
  deviceEnrollInvite: "{ name }",
  deviceEnrollConfirm: "{ match }",
  deviceEnrollCancel: "",
  deviceEnrollView: "",
  deviceEnrollJoin: "{ code, name, kind?, app? }",
  deviceEnrollReady: "",
  deviceEnrollFinish: "",
  deviceEnrollRemove: "",
  deviceSet: "",
  devicePing: "{ key }",
  devicePushState: "",
  devicePushSet: "{ subscription }",
  deviceHandoffVerifier: "{ password, current? }",
  deviceHandoffPush: "{ key }",
  deviceHandoffPull: "{ password, later? }",
  deviceHandoffAccept: "{ later? }",
  deviceHandoffSettle: "",
  deviceHandoffCancel: "",
  deviceHandoffView: "",
  deviceHandoffAllow: "{ key }",
  deviceTakeoverInfo: "",
  deviceTakeover: "{ password, name, lost? }",
  deviceTurnPeek: "{ d }",
  deviceForkDiscard: "{ database }",
  deviceRestoreStartOwn: "",
  deviceRemove: "{ key }",
  deviceFetchLeftFiles: "{ key }",
  deviceRename: "{ key, name }",
  deviceNewSecret: "",
  deviceSecretOfferDismiss: "",
  deviceTurnCheck: "{ again? }?",
  deviceSetNoticeSeen: "{ wrong? }",
  companionStatus: "{ showSecret? }",
  pairCompanion: "CompanionPairParams",
  revokeCompanion: "{ device, rotateSecret? }",
  companionSetEnabled: "{ enabled }",
  syncCompanionNow: "{ device?, scopes?, timeoutSeconds? }",
  companionMarkRead: "{ scope, upToTimestamp, messageId? }",
  appList: "",
  appBuiltIns: "",
  appStoreList: "",
  appStorePreview: "{ url }",
  appStoreAdd: "{ url, key? }",
  appStoreRemove: "{ key }",
  appStoreRefresh: "{ key? }?",
  appPreview: "AppSource",
  appInstall: "{ stage?, digest, grant, asks? }",
  appUpdateAccept: "{ ref, sequence?, added? }",
  appCheckUpdates: "",
  appUninstall: "{ ref }",
  appRunCheck: "{ ref }",
  appFetchFiles: "{ ref }",
  appEntry: "{ ref, runAnyway? }",
  appRunnable: "{ ref, digest? }",
  appFile: "{ ref, path, digest? }",
  appFileAt: "{ ref, path, digest? }",
  appStorageGet: "{ ref, scope, key, digest? }",
  appStorageSet: "{ ref, scope, key, value, digest? }",
  appStorageDelete: "{ ref, scope, key, digest? }",
  appStorageKeys: "{ ref, scope, digest? }",
  appDataExport: "{ ref }",
  appDataExportText: "{ ref }",
  escrowPropose: "EscrowProposeRequest",
  escrowJoin: "EscrowJoinRequest",
  escrowStatus: "{ id, linkId?, refresh?, esploraUrl? }",
  escrowList: "{ linkId?, state? }?",
  escrowFund: "EscrowFundRequest",
  escrowRelease: "EscrowSettleRequest",
  escrowRefund: "EscrowSettleRequest",
  escrowDispute: "EscrowDisputeRequest",
  escrowArbitrate: "EscrowArbitrateRequest",
  escrowCancel: "{ id, linkId?, reason? }",
  escrowSweepPayout: "EscrowSweepRequest",
  escrowMarketPost: "EscrowMarketPostRequest",
  escrowMarketList: "{ linkId?, listingType?, search? }?",
  escrowMarketClose: "{ linkId, id }",
};

/**
 * The engine's calls the daemon passes through as `engine.<method>` (WISP 1100 § Local control API): exactly the
 * app's `EngineApi`, plus two reads every host has. Nothing else on the engine object is reachable.
 */
export const ENGINE_METHODS: readonly string[] = Object.keys(ENGINE_PARAMS);

/** Reads the hosts use outside `EngineApi`: the whole state, one chat's stored messages, and bounded message search. */
export const ENGINE_READS: readonly string[] = ["getState", "getMessages", "searchMessages"];

/** What the reads take, in `ENGINE_PARAMS`' words. */
export const READ_PARAMS: Readonly<Record<string, string>> = {
  getState: "",
  getMessages: "{ linkId }",
  searchMessages: "{ query, linkId?, linkIds?, limit?, cursor?, maxScan? }",
};

/**
 * Keys whose kind is checked here too, for calls whose engine refuses any other: the CLI answers `bad_request` naming
 * the key, as for one missing, not `engine`. `key`: a contact's key in its one spelling (`isZ32Key`).
 */
const PARAM_KINDS: Readonly<Record<string, Readonly<Record<string, "boolean" | "key">>>> = {
  setContactBlocked: { peerPubKeyZ32: "key", blocked: "boolean" },
  companionSetEnabled: { enabled: "boolean" },
};

/**
 * Why `params` is not what `method` takes: missing when it takes some, or a key it needs not there (a key holding
 * null is there: `setActiveLink { linkId: null }`), or one of `PARAM_KINDS` of another kind. Undefined when it is, or
 * when the shape names a type, which is not looked into here.
 */
export function engineParamsProblem(method: string, params: Record<string, unknown> | undefined): string | undefined {
  const takes = ENGINE_PARAMS[method] ?? READ_PARAMS[method];
  if (!takes) return undefined;
  if (params === undefined) return takes.endsWith("?") ? undefined : "no parameters given";
  const keys = /^\{ ([\w?, ]*) \}\??$/.exec(takes)?.[1].split(", ") ?? [];
  const missing = keys.filter((key) => !key.endsWith("?") && params[key] === undefined);
  if (missing.length) return `${missing.join(", ")} missing`;
  for (const [key, kind] of Object.entries(PARAM_KINDS[method] ?? {})) {
    if (kind === "boolean" && typeof params[key] !== "boolean") return `${key} must be true or false`;
    if (kind === "key" && !isZ32Key(params[key])) return `${key} must be a contact's key`;
  }
  return undefined;
}

/** What a call given what it does not take is told: what it takes, why not, and where every call's shape is listed. */
export const engineTakesLine = (method: string, why: string): string =>
  `${method} takes ${(ENGINE_PARAMS[method] ?? READ_PARAMS[method]) || "no parameters"}: ${why} (ghostly engine --list --verbose)`;

/**
 * Calls that delete what this device holds, by what they delete: they go only with `--yes` (`yes: true` over the
 * socket), as `chat remove`, `group leave` and `group forget` ask for it.
 */
export const DESTRUCTIVE_CALLS: ReadonlyMap<string, string> = new Map([
  ["clearProfileData", "deletes every chat and group on this device (the wallets stay)"],
  ["removeLink", "deletes a chat's keys and history on this device"],
  ["leaveGroup", "deletes a group's history and files on this device"],
  ["forgetGroup", "deletes a group's history on this device"],
  ["switchGroup", "leaves the group held under this id and deletes its history on this device"],
  ["revokeCompanion", "revokes a companion peer on this profile"],
]);

/**
 * The device calls a CLI profile cannot make, being on this one device only (WISP 06, `singleDevice`): adding a device
 * or joining one, removing, renaming or re-keying the set, moving the profile, taking it over, and reading or pinging
 * a set it has none of. Each is refused with one answer (`singleDeviceRefusal`, `refused`), before any `--yes` or
 * parameter check: `deviceRemove` asked for `--yes`, then refused. Before, each came in the engine's own words.
 */
export const SINGLE_DEVICE_REFUSED: ReadonlySet<string> = new Set([
  "deviceEnrollInvite", "deviceEnrollConfirm", "deviceEnrollJoin", "deviceEnrollRemove",
  "deviceRemove", "deviceRename", "deviceNewSecret",
  "deviceHandoffPush", "deviceHandoffPull", "deviceHandoffAccept", "deviceHandoffSettle",
  "deviceTakeover", "deviceTurnPeek", "devicePing", "deviceForkDiscard", "deviceRestoreStartOwn",
]);

/**
 * The device calls a CLI profile answers as the engine does (nothing in progress, nothing to show), and
 * `deviceEnrollReady`, which the CLI answers `single` (no device code can be used in this profile) where the engine
 * said `ready`. `engineMethods.test.ts` keeps every `device*` call in one of the two lists.
 */
export const SINGLE_DEVICE_ANSWERS: ReadonlySet<string> = new Set([
  "deviceEnrollCancel", "deviceEnrollView", "deviceEnrollReady", "deviceEnrollFinish", "deviceSet",
  "devicePushState", "devicePushSet", "deviceHandoffVerifier", "deviceHandoffCancel", "deviceHandoffView",
  "deviceHandoffAllow", "deviceTakeoverInfo", "deviceSecretOfferDismiss", "deviceTurnCheck", "deviceSetNoticeSeen",
  "deviceFetchLeftFiles",
]);

/**
 * Calls whose answer holds a secret (chat seeds, wallet phrases and keys, ecash, backups): the CLI prints their
 * result only with `--show-secret`.
 */
export const SECRET_RESULTS: ReadonlySet<string> = new Set([
  "exportLinks", "takeInvite", "walletExport", "usdtReveal",
  "arkBackup", "barkBackup", "sparkBackup", "fedimintBackup",
  "usdtExportBackup", "arkExportBackup", "barkExportBackup", "sparkExportBackup", "fedimintExportBackup",
  "fedimintSpendNotes",
]);

/**
 * Calls whose answer holds one secret among what a script needs: the CLI prints it `<hidden>` unless `--show-secret`,
 * as `wallet receive` leaves it out. A Cashu mint quote's id is not locked to a key: whoever holds it can mint the
 * ecash its invoice pays for. A group call's pass (`token`) lets whoever holds it into the call as this member until
 * it expires, and the node's TURN servers come with their passwords, as `settings get` hides them. A group's call key
 * (`groupCallKey`) opens the group's sealed call media. `a[].b` is the `b` of each entry in the list `a`.
 */
const SECRET_FIELDS: Readonly<Record<string, readonly string[]>> = {
  walletReceiveLightning: ["quote"],
  groupCallToken: ["token", "iceServers[].credential"],
  groupCallKey: ["key"],
  companionStatus: ["deviceSetSecret", "pairingCode"],
  pairCompanion: ["deviceSetSecret", "pairingCode"],
};

export function hideSecretFields(method: string, result: unknown, showSecret = false): unknown {
  const fields = SECRET_FIELDS[method];
  if (!fields || showSecret || !result || typeof result !== "object") return result;
  const shown = { ...(result as Record<string, unknown>) };
  for (const field of fields) {
    const [list, inner] = field.split("[].");
    if (inner === undefined) { if (shown[field] !== undefined) shown[field] = "<hidden>"; continue; }
    const entries = shown[list];
    if (Array.isArray(entries)) shown[list] = entries.map((entry: unknown) => entry && typeof entry === "object" && (entry as Record<string, unknown>)[inner] !== undefined ? { ...entry, [inner]: "<hidden>" } : entry);
  }
  return shown;
}
