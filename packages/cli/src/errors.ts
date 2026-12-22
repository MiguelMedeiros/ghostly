import { shownAddress } from "@ghostly/browser/shared/shownAddress";

/**
 * Errors that reach a bot: a stable `code` to branch on, a message for people, and the exit status the CLI
 * leaves with (WISP 1100 § Exit codes). The daemon sends `{code, message}` over the socket; the CLI prints
 * `{"error": {code, message}}` on stdout and exits with `exit`.
 */
export type ErrorCode =
  | "bad_request" | "usage" | "not_found" | "refused" | "unavailable" | "confirm" | "timeout"
  | "engine" | "busy" | "internal" | "interrupted";

/** `interrupted`: Ctrl-C (SIGINT) ended the command, 128 + 2 as a shell says of a command its signal ended. */
export const EXIT: Record<ErrorCode, number> = {
  engine: 1, refused: 1, unavailable: 1, bad_request: 1, busy: 1, internal: 1,
  usage: 2, not_found: 3, timeout: 4, confirm: 5, interrupted: 130,
};

export class CliError extends Error {
  constructor(readonly code: ErrorCode, message: string, readonly details?: Record<string, unknown>) {
    super(message);
    this.name = "CliError";
  }
  toJSON(): { code: ErrorCode; message: string; details?: Record<string, unknown> } {
    return { code: this.code, message: this.message, ...(this.details ? { details: this.details } : {}) };
  }
}

/**
 * What a CLI profile's device calls and `ghostly device` say (WISP 06): the engine runs it on one device only
 * (`singleDevice`), and the app's devices cannot take it. Before, the same fact came in three wordings with the engine's
 * own prefixes (`enroll-single:`, `remove-state:`, `takeover-state:`), and `ghostly device` suggested `service`.
 */
export const SINGLE_DEVICE = "A CLI profile is on this one device only: it cannot be added to another device, moved to one or taken over from one, and the app's Add a device cannot add it. To run it on another machine, back it up here (ghostly profile backup --out <file>), restore it there (ghostly profile restore <file> <name>) and stop using it here";

/** A device call a CLI profile cannot make: `refused` (exit 1), in one wording, `details.reason` `single_device`. */
export const singleDeviceRefusal = (): CliError => new CliError("refused", SINGLE_DEVICE, { reason: "single_device" });

/** The engine's own words for it, behind any of its prefixes (`enroll-single:`, `remove-state:`, `rename-state:`). */
const ENGINE_SINGLE_DEVICE = /^(?:[a-z]+-[a-z]+: )?A profile of the command line is on one device only$/;

/**
 * A value as a refusal quotes it (`--limit takes a number, not "x"`): a word with a line break or longer than 40
 * characters is described, not printed, as an unknown option is (docs/CLI.md "Secrets stay hidden"). A Cashu token, a
 * wallet connection link, an nsec, a seed or a hex key typed in the wrong place is that long, and bots keep the output.
 */
export function shownValue(value: unknown): string {
  if (typeof value !== "string") return JSON.stringify(value);
  return secretValue(value) ?? JSON.stringify(value);
}

/**
 * A relay address as a refusal quotes it: without its `user:password@`, `?query` or `#fragment` (a relay's credentials
 * or token), parsed or not, as the browser's TURN refusal does (`shownAddress`). The rest is said as given, so the
 * person sees which one was refused; with a `?` or `#` before the last `@`, only the scheme.
 */
export function shownRelay(value: string): string {
  return shownAddress(value);
}

/** What `shownValue` says in place of a long or secret-looking word, else undefined (the word may be printed). */
export function secretValue(value: string): string | undefined {
  if (/^cashu[AB]/.test(value)) return "(a Cashu token)";
  if (/^nostr\+walletconnect:/i.test(value)) return "(a wallet connection link)";
  if (/^nsec1/.test(value)) return "(a private key)";
  return value.length > 40 || /[\r\n]/.test(value) ? `(a ${value.length}-character word)` : undefined;
}

/** Anything thrown, as the error a bot sees: the engine's own refusals keep their words. */
export function asCliError(error: unknown): CliError {
  if (error instanceof CliError) return error;
  if (error && typeof error === "object" && "code" in error && "message" in error && typeof (error as { code: unknown }).code === "string"
    && Object.hasOwn(EXIT, (error as { code: string }).code)) return new CliError((error as { code: ErrorCode }).code, String((error as { message: unknown }).message));
  // A contact the chat's link could not reach (its `GhostlyHttpError` "unreachable"): not there now, not the engine failing.
  if (error instanceof Error && (error as { code?: unknown }).code === "unreachable") return new CliError("unavailable", error.message);
  const known = engineKnown(error) ?? contactNoRail(error);
  if (known) return known;
  // An identity check that could not run (core's IdentityCheckUnavailable: a forge, a resolver, a server not answering,
  // no network) says nothing of the proof: try again later. Read by its name, as `profileOpenError`. Before, `engine`.
  if (error instanceof Error && error.name === "IdentityCheckUnavailable") return new CliError("unavailable", error.message);
  const full = noRoomError(error);
  if (full) return full;
  const local = localFileError(error);
  if (local) return local;
  const unopened = profileOpenError(error);
  if (unopened) return unopened;
  const message = error instanceof Error ? error.message : String(error);
  if (ENGINE_SINGLE_DEVICE.test(message)) return singleDeviceRefusal();
  if (/real money|confirmedReal|Mainnet/i.test(message) && /confirm/i.test(message)) return new CliError("confirm", message);
  if (/other network|cross-network|network does not match/i.test(message)) return new CliError("refused", message);
  // A member asking for a group's admin-only change, one removed from the group (or gone) asking for any, an invitation
  // already answered, the admin given to a member who has left: not allowed, not the engine failing.
  if (/^Only the admin |^You are no longer in this group$|^No invitation to (accept|decline)$|^This invitation was taken back$|^This member has left the group\. Make someone else the admin\.$/.test(message)) return new CliError("refused", message);
  // `group invite` to a contact whose app is closed: try again once they are online.
  if (message === "This contact is not connected right now. Invite them when they are online.") return new CliError("unavailable", message);
  // A community's engine says why the profile is out of the group in its own words (removed, left, not counted when two
  // members let people in at once): not allowed, as the mesh's words above. A removal learned between the CLI's own
  // check and the engine call was `engine`, which a bot retries.
  if (/^You were removed from this group$|^You left this group$|^You are not in this group$|^Two members let people in at the same moment /.test(message)) return new CliError("refused", message);
  // `group invite` the group or the contact's app cannot take: one already in, a full group, an app too old for it.
  if (/^This contact is already a member$|^A group holds \d+ members at most$|^A group grows past \d+ only when |^Their app (does not take part in groups|takes groups of \d+ at most)|^This group runs through hubs, which their app /.test(message)) return new CliError("refused", message);
  // `group invite` into a community: it has no invitations, its link is how people join.
  if (message === "Share the group's link with them: anyone who opens it joins") return new CliError("bad_request", message);
  // `engine groupCallModerate` given an act, a target or sources the engine does not take (node.ts `groupCallModerate`
  // throws these words, and nothing is sent): the values given, not the engine failing. Before, `engine`.
  if (/^act must be one of [a-z_, ]+$|^target must be the key of another member$|^src must list one or more of [a-z_, ]+$/.test(message)) return new CliError("bad_request", message);
  return new CliError("engine", message);
}

/**
 * The engine's known errors (`EngineError`, packages/core engineErrors.ts) a bot branches on, by their `engineCode`: a
 * host or the network not answering is `unavailable` (try again later), one too slow `timeout`, a value the person gave
 * `bad_request`, money that is not there `refused`, a contact that offers no way of paying `refused` with its reason in
 * `details.reason`. A group call's pass (`groupCallToken`): not a member, no call node, or the node not letting me in
 * (its 403 after the retries) `refused`, asking again does not help; the node busy (429) or answering no pass
 * `unavailable`, try again later. A group invitation over a blocked contact's chat, sent (`group invite`) or accepted
 * (`group accept`): `refused` with `contact_blocked`, until the contact is unblocked. Any other keeps `engine`. Read by
 * its shape, as `profileOpenError`.
 */
const ENGINE_CODES: Record<string, ErrorCode> = {
  mintUnreachable: "unavailable", lnurlUnreachable: "unavailable", hostUnreachable: "unavailable", networkUnreachable: "unavailable", usdtRpcUnavailable: "unavailable", mintFailedInvoice: "unavailable",
  // A mint that failed `pay`'s quote or `wallet faucet` (a 500, no answer): try again later, as `wallet receive`'s.
  mintFailedQuote: "unavailable", mintFailedFaucet: "unavailable",
  groupCallBusy: "unavailable", groupCallFailed: "unavailable",
  groupCallNotMember: "refused", groupNoCall: "refused", groupCallRefused: "refused",
  hostTimedOut: "timeout", networkTimedOut: "timeout",
  invalidMintUrl: "bad_request", mintNotHttps: "bad_request", invalidMaxFee: "bad_request",
  notEnoughSats: "refused", notEnoughForFee: "refused", mintsNoAnyAmount: "refused", ecashAlreadySpent: "refused", ecashFeeTakesAll: "refused", lightningRefused: "refused", contactNoWallet: "refused", contactNoPayments: "refused",
  serviceShareFull: "refused",
  groupContactBlocked: "refused", groupInviterBlocked: "refused",
  // A request that already has a payment of mine (a review approved or sent, ecash on its way) is not paid twice.
  requestHasPayment: "refused", requestPaymentInFlight: "refused",
};
/** `details.reason` of an engine error a bot tells apart from others of its code. */
const ENGINE_REASONS: Record<string, string> = { contactNoWallet: "contact_no_wallet", contactNoPayments: "contact_payments_off", groupContactBlocked: "contact_blocked", groupInviterBlocked: "contact_blocked" };

function engineKnown(error: unknown): CliError | undefined {
  if (!(error instanceof Error)) return undefined;
  const { engineCode, values } = error as { engineCode?: unknown; values?: { host?: unknown } };
  if (typeof engineCode !== "string" || !Object.hasOwn(ENGINE_CODES, engineCode)) return undefined;
  // The app's reason for a Lightning address it could not read (a browser's CORS) is no reason in a terminal.
  if (engineCode === "lnurlUnreachable" && typeof values?.host === "string") return new CliError("unavailable", `Could not reach ${values.host}`);
  const details = Object.hasOwn(ENGINE_REASONS, engineCode) ? { reason: ENGINE_REASONS[engineCode] } : undefined;
  // The contact's next step, for a contact that is a bot too.
  if (engineCode === "contactNoWallet") return new CliError("refused", `${error.message} (on a CLI: ghostly wallet create cashu)`, details);
  return new CliError(ENGINE_CODES[engineCode], error.message, details);
}

/** The engine's names of the ways of paying (payments.ts `METHOD_NAME`), as `wallet create` takes them; Bark is the app's only. */
const RAILS: Record<string, string | null> = { Cashu: "cashu", Lightning: "lightning", Ark: "arkade", USDT: "usdt", Bark: null, "on-chain Bitcoin": "bitcoin", Fedimint: "fedimint", Spark: "spark" };

/**
 * A contact with no wallet of the way of paying or the network asked (`chat request --method arkade`, a Mainnet `chat
 * pay` to a contact with Testnet Cashu only): the engine says it in words alone. `refused` with `contact_no_wallet` and
 * the contact's next step, as a contact with no wallet at all is said. Before, `engine`, which a bot may retry.
 */
function contactNoRail(error: unknown): CliError | undefined {
  const said = error instanceof Error ? /^Your contact has no (Mainnet|Testnet) (.+) wallet$/.exec(error.message) : null;
  if (!said || !Object.hasOwn(RAILS, said[2])) return undefined;
  const type = RAILS[said[2]];
  const step = type ? ` (on a CLI: ghostly wallet create ${type}${said[1] === "Mainnet" ? " --network mainnet" : ""})` : "";
  return new CliError("refused", `${said[0]}${step}`, { reason: "contact_no_wallet" });
}

/**
 * A change the profile's store could not put on disk (`storage.ts` refuses its transaction with a QuotaExceededError;
 * the engine's `committed` wraps it in its own words, the store's as the cause): `unavailable`, try again once there is
 * room, in the store's words, which name the profile's folder. Before, a daemon on a full disk answered done.
 */
function noRoomError(error: unknown): CliError | undefined {
  let said: string | undefined, found = false;
  for (let at = error, depth = 0; at && typeof at === "object" && depth < 4; at = (at as { cause?: unknown }).cause, depth++) {
    if ((at as { name?: unknown }).name !== "QuotaExceededError") continue;
    found = true;
    const message = (at as { message?: unknown }).message;
    if (typeof message === "string" && message.startsWith("No room left")) said = message;
  }
  return found ? new CliError("unavailable", said ?? "No room left on the disk: free some space, then try again") : undefined;
}

/**
 * The profile's database did not open (the engine's `ProfileOpenError`, packages/browser/src/shared/idb.ts): `engine`
 * (exit 1) with the engine's own words, which name the versions when a newer ghostly stored it, and the reason and
 * the versions in `details` for a bot. Read by its shape: this module is also the thin client's, which loads no engine.
 */
function profileOpenError(error: unknown): CliError | undefined {
  if (!(error instanceof Error) || error.name !== "ProfileOpenError") return undefined;
  const failure = (error as { failure?: { reason?: unknown; storedVersion?: unknown; supportedVersion?: unknown } }).failure;
  if (!failure || typeof failure.reason !== "string") return undefined;
  return new CliError("engine", error.message, {
    reason: failure.reason === "newer" ? "newer_profile" : `profile_${failure.reason}`,
    ...(typeof failure.storedVersion === "number" ? { storedVersion: failure.storedVersion } : {}),
    ...(typeof failure.supportedVersion === "number" ? { supportedVersion: failure.supportedVersion } : {}),
  });
}

/**
 * A file or folder on this machine the command could not open (`file save --dir`, `profile backup --out`): the
 * person's path, not the engine refusing, so it says so with the code a bot branches on. Before, a folder that did
 * not exist was `engine` (exit 1) with Node's `ENOENT: no such file or directory, open '…'`. `file`: the path read, for
 * an error that names none (a folder read as a file).
 */
export function localFileError(error: unknown, file?: string): CliError | undefined {
  if (!error || typeof error !== "object" || typeof (error as { syscall?: unknown }).syscall !== "string") return undefined;
  const { code, path } = error as { code?: unknown; path?: unknown };
  const where = typeof path === "string" ? path : file ?? "the path";
  if (code === "ENOENT" || code === "ENOTDIR") return new CliError("not_found", `No such file or folder: ${where}`);
  // A symbolic link to itself (or a ring of them) leads nowhere: before, Node's raw "ELOOP: …, stat" as `engine`.
  if (code === "ELOOP") return new CliError("not_found", `No such file or folder: ${where} (its symbolic links go round in a loop)`);
  if (code === "EACCES" || code === "EPERM" || code === "EROFS") return new CliError("refused", `Not allowed to write or read ${where}`);
  if (code === "EISDIR") return new CliError("bad_request", `${where} is a folder: name a file`);
  // A file where a folder is to be made (`store sign --out`, `app publish --key`/`--out`): Node's "EEXIST: file already
  // exists, mkdir '…'" was `engine`. Named as `file save --dir` names one.
  if (code === "EEXIST" && (error as { syscall: string }).syscall === "mkdir") return new CliError("not_found", `${where} is a file, not a folder`);
  if (code === "ENAMETOOLONG") return new CliError("bad_request", `A name in ${where} is too long for this file system (at most 255 bytes)`);
  // A full disk (or a quota) answered Node's raw "ENOSPC: no space left on device, write" as `engine`, naming nothing
  // (agents#1710). `unavailable`: it works again once there is room, with nothing lost.
  if (code === "ENOSPC" || code === "EDQUOT") {
    const at = typeof path === "string" ? path : file;
    return new CliError("unavailable", at ? `No room left for ${at}: free some space, then try again` : "No room left on the disk: free some space, then try again", { reason: "no_space", errno: code, ...(at && { path: at }) });
  }
  return undefined;
}

/**
 * `localFileError` for a file that holds a secret (`--passphrase-file`, `x401 credential add <file>`): one not there
 * is not named, as the word given may be the secret itself typed in its place, and no length tells a short passphrase
 * from a path. `flag`: what the command calls the file; `holds`: what is in it. A file there (a folder, one not
 * allowed) is named as `localFileError` names it.
 */
export function secretFileError(error: unknown, file: string, flag: string, holds: string): CliError | undefined {
  const local = localFileError(error, file);
  const code = local && (error as { code?: unknown }).code;
  if (code === "ENOENT" || code === "ENOTDIR" || code === "ELOOP" || code === "ENAMETOOLONG") return new CliError(local!.code, `${flag} names no file: give the path of the file that holds ${holds}`);
  return local;
}

/**
 * A received file this device had no room for, as the engine's record says it: core's `storeFailure` writes "Could not
 * store the file: QuotaExceededError…" (a write's ENOSPC, or the profile store's own refusal), the name kept on
 * purpose for the app's matcher (errorText.ts), so the stored text stays as it is and only the CLI says it otherwise.
 */
const STORED_NO_ROOM = /^Could not store the file: QuotaExceededError\b/;
/**
 * The CLI's no-room words for such a file: nothing here goes on with it. A chat's comes again only when the contact
 * sends it again (`file request` of it is refused: it ended); a group's when asked for again (`file request`).
 */
export const FILE_NO_ROOM = "No room left on the disk for this file: free some space, then ask the contact to send it again";
export const GROUP_FILE_NO_ROOM = "No room left on the disk for this file: free some space, then ask for it again (file request)";

/**
 * A failed transfer's error as the CLI says it: a received file the disk had no room for in the CLI's words with
 * `reason: "no_space"`, as every other full disk (`localFileError`); any other in its own words. Before, `file wait`,
 * `file list` and `file.failed` showed Node's raw "ENOSPC: no space left on device, write" or the DOM class name.
 * `group`: the file is a group's, whose way on is `file request`.
 */
export function transferFailure(error: string | undefined, group: boolean): { error: string | undefined; reason?: "no_space" } {
  return error !== undefined && STORED_NO_ROOM.test(error) ? { error: group ? GROUP_FILE_NO_ROOM : FILE_NO_ROOM, reason: "no_space" } : { error };
}
