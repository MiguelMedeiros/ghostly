import { AsyncLocalStorage } from "node:async_hooks";
import { GROUP_ID, groupName, INVITE_TAKEN, isZ32Key, MAX_GROUP_NAME_BYTES, MAX_GROUP_NAME_LENGTH, sanitizeDisplayText, type PairedTransport } from "@ghostly/core";
import type { GhostlyNode } from "@ghostly/browser/engine/node";
import { replyRef } from "@ghostly/browser/shared/replies";
import type { EngineState, GroupView, LinkView, PaymentView, Settings, StoredMessage } from "@ghostly/browser/shared/types";
import { CliError, shownValue } from "./errors";
import { shellWord } from "./shellWord";
import type { GroupCallManager } from "./calls/groupManager";
import type { CallManager } from "./calls/manager";
import type { CompanionManager } from "./companion";
import type { EventHub } from "./events";
import type { GroupAutoJoin } from "./groupAuto";
import type { Runtime } from "./runtime/engine";

/**
 * The methods of the local control API (WISP 1100): the daemon answers them over its socket, and a one-shot
 * command calls them in its own process. Parameters come from JSON: every one is checked here.
 */
export interface ApiContext {
  runtime: Runtime;
  hub: EventHub;
  /** Voice calls (WISP 1100 § Calls). */
  calls: CallManager;
  /** Group calls without a call node this daemon is in (WISP 603). */
  groupCalls: GroupCallManager;
  /** Group invitations accepted by themselves (`group auto`). */
  groupAuto: GroupAutoJoin;
  /** 24/7 E2E companion peer sync (`companion-sync/1`, WISP 07). */
  companion: CompanionManager;
  /** How the host runs: a daemon stays; a one-shot leaves when its command is done. */
  mode: "daemon" | "one-shot";
  version: string;
  /** The daemon asks to stop (answered first). */
  stop?: () => void;
  /**
   * Aborted when the daemon stops (`serve().close`): a wait still open answers with what it knows (`waits.ts`), as a
   * timeout with `details.reason: "daemon-stopped"`, before the connections end.
   */
  stopping?: AbortSignal;
  /** The daemon is a `listen` that found none and runs the profile itself: a stop ends that listen too. */
  listen?: true;
}

export type Params = Record<string, unknown>;
/** What a call knows of who asked it. */
export interface CallScope {
  /**
   * Aborted when the daemon's connection the call came on closes (Ctrl-C on the command, its process gone): nobody
   * reads the answer any more. A call that leaves something behind for its answer (`profile.backup`) stops on it.
   */
  gone?: AbortSignal;
}

export type Method = (ctx: ApiContext, params: Params, call?: CallScope) => Promise<unknown>;
/** A method's own lookup of the thing its params name, as its handler makes it first: throws what the handler would. */
export type Lookup = (ctx: ApiContext, params: Params) => unknown;

/**
 * The scope of the call running now (`callApi`), however deep: a wait still open when its client's connection closes
 * ends at once (`waits.ts`, `waitForState`), where it kept its listener or its reads to its own timeout, up to a day,
 * with nobody to answer. Not a context per connection: the CLI keeps state per daemon keyed by its one `ApiContext`
 * (card pacing, the invite's mark, holds), which one per connection split.
 */
const calls = new AsyncLocalStorage<CallScope>();
export const inCall = <T>(call: CallScope | undefined, run: () => T): T => (call ? calls.run(call, run) : run());
/** The connection of the call running now went away (`CallScope.gone`): its wait only stops. */
export const callGone = (): AbortSignal | undefined => calls.getStore()?.gone;

export const node = (ctx: ApiContext): GhostlyNode => ctx.runtime.server.node;
export const state = (ctx: ApiContext): EngineState => node(ctx).getState();
/** The engine's settings, without building `state` (a view of every chat). */
export const settingsOf = (ctx: ApiContext): Settings => node(ctx).getSettings();

/**
 * The time of a send the engine names its row after (`me_<timestamp>`: a file, a payment, a request), its own even
 * within one millisecond (a bot paying or sending several times at once over the socket, `file send` run in
 * parallel), or the chat keeps only one. One clock for all of them: they share the row names. A file's resend after a
 * drop finds its row by it, as a forward does.
 */
let lastSentAt = 0;
export const sentAt = () => (lastSentAt = Math.max(Date.now(), lastSentAt + 1));

// ---------- parameters ----------

export function str(params: Params, name: string, required: true): string;
export function str(params: Params, name: string, required?: false): string | undefined;
export function str(params: Params, name: string, required = false): string | undefined {
  const value = params[name];
  if (value === undefined || value === null || value === "") {
    if (required) throw new CliError("bad_request", `${name} is required`);
    return undefined;
  }
  if (typeof value !== "string") throw new CliError("bad_request", `${name} must be a string`);
  return value;
}
/**
 * An optional choice or filter whose absence means the widest default (every device, every chat, every type, a new
 * secret): `undefined` when left out. Given as "" or blank (an unset variable in a script), it is refused naming the
 * key, as the command line refuses the empty flag: `str` reads "" as left out, so the call went on with that default.
 */
export function optStr(params: Params, name: string): string | undefined {
  const value = params[name];
  if (typeof value === "string" && !value.trim()) throw new CliError("bad_request", `${name} is empty: give one, or leave ${name} out`);
  return str(params, name);
}
/** A number in `[min, max]`; `whole` takes only whole ones (a count of messages), as the engine needs them. */
export function num(params: Params, name: string, fallback: number, { min = 0, max = Number.MAX_SAFE_INTEGER, whole = false } = {}): number {
  const value = params[name];
  if (value === undefined || value === null) return fallback;
  if (typeof value !== "number" || !Number.isFinite(value) || value < min || value > max) throw new CliError("bad_request", `${name} must be a ${whole ? "whole " : ""}number from ${min} to ${max}`);
  if (whole && !Number.isSafeInteger(value)) throw new CliError("bad_request", `${name} must be a whole number from ${min} to ${max}`);
  return value;
}
/**
 * The seq `events.replay` and `events.subscribe` start after: whole, from 0; `fallback` when left out. A cursor sent as
 * text ("412") was a stream from now on the socket with no error, and a negative one a gap of seqs that never were.
 */
export function sinceSeq(params: Params, fallback: number): number {
  return num(params, "since", fallback, { whole: true });
}
/**
 * Whether a param is given: JSON's null is left out, as `str`, `num` and `bool` read it. A guard that checked `undefined`
 * alone let a null through to them, read as 0 or false: `{"on":null}` wiped call and group auto's chats where a left-out
 * `on` only reads them, `{"shareProfile":null}` stopped sharing the profile, a null `hold` lifted a hold instead of
 * disconnecting, a null `maxFee` refused any fee (an escrow's became a cap of 0), a null fee rate went to the engine as
 * 0 sat/vB and a null `chat` was looked up as a chat. A switch that is on when left out (`group.link`, `chat.accept`)
 * keeps reading null as off, and `app.send`'s `data` takes a null as the app's message.
 */
export function given(params: Params, name: string): boolean {
  return params[name] !== undefined && params[name] !== null;
}
export function bool(params: Params, name: string): boolean {
  const value = params[name];
  if (value === undefined || value === null) return false;
  if (typeof value !== "boolean") throw new CliError("bad_request", `${name} must be true or false`);
  return value;
}
export function list(params: Params, name: string): string[] {
  const value = params[name];
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value) || value.some((item) => typeof item !== "string")) throw new CliError("bad_request", `${name} must be a list of strings`);
  return value as string[];
}
/**
 * Refuses a key `method` does not take, naming it and the ones it takes. A setting whose list left out means every
 * contact (`call.auto`'s `from`) read a misspelt key (`From`) as left out: the widest setting, with no word.
 */
export function onlyKeys(params: Params, method: string, takes: readonly string[]): void {
  const unknown = Object.keys(params).filter((key) => !takes.includes(key));
  if (unknown.length) throw new CliError("bad_request", `${method} takes no ${unknown.map((key) => JSON.stringify(key)).join(", ")}: it takes ${takes.join(", ")}`, { unknown, takes: [...takes] });
}
/**
 * One of `values`; `fallback` when it was left out. Given empty (an unset variable in a script: `wallet remove ""`), it
 * is refused like any other wrong choice, never read as left out: that acted on the default (the Cashu wallet).
 */
export function oneOf<T extends string>(params: Params, name: string, values: readonly T[], fallback: T): T {
  const value = params[name] === "" ? "" : str(params, name) ?? fallback;
  if (!values.includes(value as T)) throw new CliError("bad_request", `${name} must be one of ${values.join(", ")}`);
  return value as T;
}

// ---------- finding things ----------

const KEY_SHAPED = /^[ybndrfg8ejkmcpqxot1uwisza345h769]{52}$/;
/**
 * A chat's id as the engine makes it (the first 16 characters of a z-base-32 key) and the CLI prints it as `chat`. A ref
 * so shaped is only ever an id: tested on its `nameKey`, so that a case, a space or an invisible character more is too.
 */
const CHAT_ID_SHAPED = /^[ybndrfg8ejkmcpqxot1uwisza345h769]{16}$/;
/**
 * A contact key as chats show it (`peer`): 52 characters of z-base-32, in its one canonical spelling. The same 52
 * characters with the last one respelled decode to the same bytes but are no key (WISP 02): refused here, so that
 * they never fall through to a chat's name, which its contact chooses.
 */
export const CONTACT_KEY = {
  test(ref: string): boolean {
    if (isZ32Key(ref)) return true;
    if (KEY_SHAPED.test(ref)) throw new CliError("bad_request", `${JSON.stringify(ref)} is not a contact key: a key has one spelling, and its last character is not this one`);
    return false;
  },
};

/**
 * The contact key `ref` is once read as a name is (`nameKey`: trimmed, invisible characters dropped, one case), or
 * undefined for a ref not shaped as one. A key a script or a paste left a line break, a space or capitals on is still
 * that key, and only ever names by key: never a chat, a group or a member by a name someone else chose. Every ref that
 * may be a key is read here, so no caller tests the raw string.
 */
export function contactKeyOf(ref: string): string | undefined {
  const key = nameKey(ref);
  return CONTACT_KEY.test(key) ? key : undefined;
}

/**
 * A chat's label, its contact's name or a group's name as a ref is compared with it: cleaned as the engine cleans a name
 * it stores (`renameLink`, `groupName`: any run of whitespace one space, invisible and direction-changing characters
 * dropped, trimmed), in one Unicode form (NFC) and one case. The string given to `chat rename` or `group create` finds
 * what it named, though what was stored is the cleaned one. Empty when nothing visible is left: that names nothing.
 */
export function nameKey(name: string | null | undefined): string {
  if (!name) return "";
  return (sanitizeDisplayText(name.replace(/\s+/gu, " "), Infinity)?.replace(/ {2,}/g, " ") ?? "").normalize("NFC").toLowerCase();
}

/**
 * A name this side writes (a chat's label, the profile's name, a group's name) cleaned as the engine stores a name
 * (`renameLink`, `groupName`): any run of whitespace (a tab, a line break) one space, invisible and direction-changing
 * characters dropped, trimmed, in NFC: `nameKey` without the case. Counted after that, in code points as the engine
 * counts: undefined past `max`, "" when nothing visible is left. Every command that writes a name checks it here, so a
 * tab is a space and not a second line, and a name is never refused at a length it does not have once stored.
 */
export function cleanName(name: string, max: number): string | undefined {
  const clean = (sanitizeDisplayText(name.replace(/\s+/gu, " "), Infinity)?.replace(/ {2,}/g, " ") ?? "").normalize("NFC");
  return [...clean].length > max ? undefined : clean;
}

/**
 * UTF-16 units of a name as given, per character of its bound, past which nothing of it is read: what cleaning drops
 * (spaces, invisible characters) never takes that many, so a 64-character name is refused past 4096 units.
 */
export const RAW_PER_CHARACTER = 64;

/**
 * `name` as `cleanName` stores it, or the one refusal every name kind gives (`bad_request`), so a chat's, the profile's
 * and a group's name read alike. `subject` starts the sentence ("A chat's name", "nick"); `empty` follows "needs a
 * character that shows" (what an empty name does instead, when it does something). Too long says the count as stored,
 * in code points as the engine counts, and the largest character of several code points in it (a joined emoji or a
 * flag counts as several): the person sees what to cut, and a bot reads `details.length` and `details.max`. A name
 * far past `max` as given (`RAW_PER_CHARACTER` UTF-16 units a character) is refused before it is cleaned, counted as
 * given: a 10 MiB name was cleaned whole first, seconds the daemon answered no one else.
 */
export function shownName(name: string, max: number, subject: string, empty = ""): string {
  if (name.length > max * RAW_PER_CHARACTER) {
    throw new CliError("bad_request", `${subject} is up to ${max} characters as stored (this one is ${name.length} as given)`, { given: name.length, max });
  }
  const clean = cleanName(name, Infinity) ?? "";
  const length = [...clean].length;
  if (length > max) {
    const widest = [...new Intl.Segmenter(undefined, { granularity: "grapheme" }).segment(clean)]
      .map(({ segment }) => segment).reduce((a, b) => ([...b].length > [...a].length ? b : a), "");
    const several = [...widest].length > 1 ? `: ${widest} counts as ${[...widest].length}` : "";
    throw new CliError("bad_request", `${subject} is up to ${max} characters as stored (this one is ${length}${several})`, { length, max });
  }
  if (!clean) throw new CliError("bad_request", `${subject} needs a character that shows${empty}`);
  return clean;
}

/**
 * The `name` param of `group create` and `group rename`, refused as a chat's or the profile's name is (`shownName`),
 * then as the engine takes it (`groupName`: the same cleaning, 64 code points, 256 bytes; 64 code points never pass
 * 256 bytes, so its refusal is only a guard). Said here, before anything is made.
 */
export function groupNameOf(params: Params): string {
  const name = groupName(shownName(str(params, "name", true), MAX_GROUP_NAME_LENGTH, "A group's name"));
  if (!name) throw new CliError("bad_request", `A group's name is up to ${MAX_GROUP_NAME_BYTES} bytes as stored`);
  return name;
}

/** Whether `name` is the one `key` (a ref's `nameKey`) names. */
const namedAs = (key: string, name: string | null | undefined) => key !== "" && nameKey(name) === key;

/**
 * A chat by its id; by its contact's key (only by the key: a name is never taken for one); by the label this side gave
 * it; and only when no label matches, by a unique prefix of its id or the name the contact gave itself. The contact
 * controls both of those (a joiner's chat id is made from the inviter's code), so neither wins over a label, and a ref
 * that fits one chat's prefix and another's name is refused. A ref shaped as a chat's id is only ever an id, or a label
 * given here. `group:<ref>` is never a chat (a group, as everywhere). A ref
 * that names no chat but one of `groups` says it is a group (see `noChat`, with `onlyChat`).
 */
export function findChat(links: readonly LinkView[], ref: string, groups: readonly GroupView[] = [], onlyChat?: string): LinkView {
  return chatBy(links, ref, groups, onlyChat).link;
}

/**
 * No chat by `ref`. A group's id, prefix or name (or `group:<id>`) says it is a group, as `groupOf` says a chat is one:
 * `chat connect`, `identity share`, `call start` and the other commands that take only a 1:1 chat read `No chat "Crew"`,
 * as if nothing had that name. `onlyChat`: why the command takes only a chat ("only a chat has a code to compare"), said
 * after a name more than one group has. No group command takes the group in their place, so none is named: "a group
 * command takes one by its id" named none, and `group auto on --from` takes chats.
 */
function noChat(ref: string, groups: readonly GroupView[], onlyChat?: string): CliError {
  // A name two groups share is still a group's: it read `No chat "Crew"`, as if nothing had it. Their ids too, as
  // `findGroup`'s refusal carries them, for a script that reads them. `bad_request` (exit 1), as `findGroup` refuses it
  // for every group command: a name to make precise, not a thing missing (docs/CLI.md).
  const shared = groupsSharing(ref, groups);
  if (shared) {
    const refusal = new CliError("bad_request", `${shownValue(ref)} names more than one group, not a chat${onlyChat ? `: ${onlyChat}` : ""} (ghostly chat list)`, { matches: shared });
    sharedNameRefusals.add(refusal);
    return refusal;
  }
  const group = groupNamed(ref, groups);
  if (group) return new CliError("not_found", `${shownValue(ref)} is a group, not a chat (ghostly chat list)`, { group: group.id });
  return new CliError("not_found", `No chat ${shownValue(ref)} (ghostly chat list)`);
}

/**
 * `noChat`'s refusals of a name more than one group has. A name more than one chat has is refused with the same code
 * and a `details.matches` too (`chatBy`, with the chats' ids), so a chat command with a group twin (`notAGroup`) tells
 * the two apart here, and answers only the first with its twin.
 */
const sharedNameRefusals = new WeakSet<CliError>();

/** Whether `error` is `noChat`'s refusal of a name more than one group has (no chat has it). */
export const groupsNotChat = (error: unknown): boolean => error instanceof CliError && sharedNameRefusals.has(error);

/** A chat or group ref as a next step shows it: as given, quoted only when it holds more than a word (see `shellWord`). */
const shownRef = (place: RefPlace) => shellWord(place.ref, place.group ? "<group>" : "<chat>");

/** The chat or the group a message or a file was looked for in, as the command was given it (`ref`). */
export type RefPlace = { group: boolean; ref: string };

/**
 * No message by `id` in a chat or a group, said one way by every command that takes one, as `noChat` says a chat: the id
 * quoted as given, and where the ids are. `whose` ("of yours", "from someone else") is what it had to be; `tail` what
 * else it may have failed for (", or it takes no reaction", ": only your own messages are sent again").
 */
export function noMessage(id: string, place: RefPlace, { whose, tail }: { whose?: string; tail?: string } = {}): CliError {
  const history = `ghostly ${place.group ? "group" : "chat"} history ${shownRef(place)}`;
  return new CliError("not_found", `No message ${shownValue(id)}${whose ? ` ${whose}` : ""} in this ${place.group ? "group" : "chat"}${tail ?? ""} (${history})`);
}

/** No file by `id`, as `noMessage` says a message: in the chat or group named (`place`), or in none when none was. */
export function noFile(id: string, place?: RefPlace): CliError {
  const where = place ? ` in this ${place.group ? "group" : "chat"}` : "";
  return new CliError("not_found", `No file ${shownValue(id)}${where} (ghostly file list ${place ? shownRef(place) : "<chat|group>"})`);
}

/** The one group `ref` names, if any (none, or more than one: undefined). */
function groupNamed(ref: string, groups: readonly GroupView[]): GroupView | undefined {
  try { return findGroup(groups, ref); } catch { return undefined; }
}

/** The ids of the groups `ref` names when it names more than one (`findGroup` refuses it, with them); else undefined. */
function groupsSharing(ref: string, groups: readonly GroupView[]): string[] | undefined {
  try { findGroup(groups, ref); } catch (error) { return sharedGroupIds(error); }
  return undefined;
}

/** The ids in `findGroup`'s refusal of a name more than one group has, if `error` is that refusal. */
export function sharedGroupIds(error: unknown): string[] | undefined {
  const matches = error instanceof CliError && error.code === "bad_request" ? error.details?.matches : undefined;
  return Array.isArray(matches) ? matches.map(String) : undefined;
}

/** `findChat`, and whether only what the contact controls (`theirName`: a prefix of the id, its own name) found the chat. */
function chatBy(links: readonly LinkView[], ref: string, groups: readonly GroupView[] = [], onlyChat?: string): { link: LinkView; theirName: boolean } {
  // "" (an unset variable in a script) is a prefix of every id: it took the only chat.
  if (!ref.trim()) throw new CliError("bad_request", `${shownValue(ref)} names no chat`);
  const exact = links.find((link) => link.id === ref);
  if (exact) return { link: exact, theirName: false };
  const contact = contactKeyOf(ref);
  if (contact !== undefined) {
    const byKey = links.filter((link) => link.peerPubKeyZ32 === contact);
    if (byKey.length === 1) return { link: byKey[0], theirName: false };
    // A contact key is public: said whole, though longer than `shownValue` prints.
    if (byKey.length > 1) throw new CliError("bad_request", `${JSON.stringify(ref)} names more than one chat: use its id`, { matches: byKey.map((link) => link.id) });
    throw new CliError("not_found", `No chat with ${JSON.stringify(ref)} (ghostly chat list)`);
  }
  const key = nameKey(ref);
  const named = (name: string | null | undefined) => namedAs(key, name);
  const byLabel = links.filter((link) => named(link.label));
  // `group:<ref>` names a group (`groupPrefixed`), never a chat: not by a name its contact chose, nor by a label given
  // here (a chat labelled `group:Crew` was that chat for `chat show` and the group Crew for `send`). A chat labelled so
  // before labels were refused (`chatName`) is named by its id.
  if (groupPrefixed(ref) !== null) {
    if (byLabel.length && !groupNamed(ref, groups)) throw new CliError("not_found", `${shownValue(ref)} names a group, never a chat: name the chat labelled so by its id, and give it another name (ghostly chat rename <chat> <name>)`, { matches: byLabel.map((link) => link.id) });
    throw noChat(ref, groups, onlyChat);
  }
  // A chat's id no chat has (one removed since: a bot kept it from an event) is no chat. Its contact and whoever saw its
  // invite know it, so another contact could call itself that and take every later command sent by it. A label given
  // here still names the chat: only this side chooses it.
  if (!byLabel.length && CHAT_ID_SHAPED.test(key)) throw noChat(ref, groups, onlyChat);
  const found = byLabel.length ? byLabel : [...new Set([...links.filter((link) => link.id.startsWith(ref)), ...links.filter((link) => named(link.peerNick))])];
  if (found.length === 1) return { link: found[0], theirName: !byLabel.length };
  if (found.length > 1) throw new CliError("bad_request", `${shownValue(ref)} names more than one chat: use its id`, { matches: found.map((link) => link.id) });
  throw noChat(ref, groups, onlyChat);
}

/**
 * `findChat` for a grant the daemon keeps acting on (`call auto on --from`): only the chat's id, its contact's key or the
 * label this side gave it name the chat. A prefix of its id or the name its contact gave itself is refused, with the
 * chat it found: the contact chose those, so another contact could take the grant by calling itself that name.
 */
export function findOwnNamedChat(links: readonly LinkView[], ref: string, groups: readonly GroupView[] = [], onlyChat?: string): LinkView {
  const chat = chatBy(links, ref, groups, onlyChat);
  if (chat.theirName) throw namedByThem(ref, { chat: chat.link.id, name: chat.link.peerNick ?? null, contact: chat.link.peerPubKeyZ32 });
  return chat.link;
}

/** The most distinct refs `call auto on --from` and `group auto on --from` (`call.auto`, `group.auto`) take at once. */
export const AUTO_FROM_CHATS = 256;

/**
 * `findOwnNamedChat` for each chat a grant names (`call auto` / `group auto on --from`), each chat once: a ref given twice
 * is read once, and a chat named by its id and its label too is kept once: 50,000 copies of one ref from a script were
 * each resolved (8 s of the daemon's thread), and `call auto` kept them all. More than `AUTO_FROM_CHATS` distinct refs
 * are refused before any is read: each is a lookup over every chat.
 */
export function findOwnNamedChats(links: readonly LinkView[], refs: readonly string[], groups: readonly GroupView[] = [], onlyChat?: string): LinkView[] {
  const unique = new Set(refs);
  if (unique.size > AUTO_FROM_CHATS) throw new CliError("bad_request", `At most ${AUTO_FROM_CHATS} chats in --from; got ${unique.size}.`);
  const chats = new Map<string, LinkView>();
  for (const ref of unique) {
    const link = findOwnNamedChat(links, ref, groups, onlyChat);
    if (!chats.has(link.id)) chats.set(link.id, link);
  }
  return [...chats.values()];
}

/** `findOwnNamedChat`'s refusal: `ref` found `chat` only by what its contact chose. */
export function namedByThem(ref: string, chat: { chat: string; name: string | null; contact: string | undefined }): CliError {
  return new CliError("bad_request", `${shownValue(ref)} names a chat only by what its contact chose (a prefix of its id, its own name): use the chat's id, its contact's key or a label given here (ghostly chat rename <chat> <name>)`, chat);
}

/**
 * `group:<ref>`, the form that names a group wherever a group is taken (docs/CLI.md § What it does): `<ref>`, read as any
 * other ref (`findGroup`: an id, a prefix of it or a name). Null for a ref without it. `findGroup` and `findChatOrGroup`
 * both read the prefix here, so a group command and a command that takes a chat or a group never read it apart.
 */
export const groupPrefixed = (ref: string): string | null => (ref.startsWith("group:") ? ref.slice("group:".length) : null);

/** Only an invitation so far: this profile is not in the group (yet), and whoever invited chose its name. */
const invitedOnly = (group: GroupView) => group.status === undefined && !!group.invitation;

/**
 * A group by its id, by its name, or by a unique prefix of its id. Whoever created a group chose its id and its admin
 * chooses its name, so neither wins over the other: a ref that is one group's name and another's prefix is refused,
 * with both ids, as `chatBy` does for chats. A group this profile is in wins over an invitation with the same name or
 * prefix (the one who invites chooses those); an invitation is still found by its id, and by name or prefix where no
 * group of this profile has it. `group:<ref>` is `<ref>` (`groupPrefixed`); before, only the commands that take a chat
 * or a group read it, and every group command and `listen --group` answered it `No group`.
 */
export function findGroup(groups: readonly GroupView[], given: string): GroupView {
  const ref = groupPrefixed(given) ?? given;
  // Each refusal echoes the ref as given (`"group:k86q"`), not the part after `group:`: what the person typed.
  if (!ref.trim()) throw new CliError("bad_request", `${shownValue(given)} names no group`);
  const exact = groups.find((group) => group.id === ref);
  if (exact) return exact;
  // A group's id no group has (one left or forgotten since: a bot kept it from an event) is no group. Its former members
  // know it, so one could name another group so and take every later command sent by it. Tested as names are read
  // (cleaned, any case), so a space or an invisible character more is still only an id.
  if (GROUP_ID.test(cleanName(ref, Infinity) ?? "")) throw new CliError("not_found", `No group ${shownValue(given)} (ghostly group list)`);
  const key = nameKey(ref);
  for (const among of [groups.filter((group) => !invitedOnly(group)), groups.filter(invitedOnly)]) {
    const found = among.filter((group) => namedAs(key, group.name) || group.id.startsWith(ref));
    if (found.length === 1) return found[0];
    if (found.length > 1) throw new CliError("bad_request", `${shownValue(given)} names more than one group: use its id`, { matches: found.map((group) => group.id) });
  }
  throw new CliError("not_found", `No group ${shownValue(given)} (ghostly group list)`);
}

/**
 * A chat or a group, where a command takes either: `group:<id>` is a group; anything else a chat first (`findChat`),
 * then a group. A chat found only by what its contact chose (a prefix of its id, its own name) never takes what also
 * names a group: a group's
 * own id is that group, and a prefix or the name of a group this profile is in is refused, with both ids. With neither,
 * one `not_found` names both and where to look (a contact's key: no chat with it); a name that matches more than one
 * chat or group stays that error.
 */
export function findChatOrGroup(links: readonly LinkView[], groups: readonly GroupView[], ref: string): { link: LinkView } | { group: GroupView } {
  if (groupPrefixed(ref) !== null) return { group: findGroup(groups, ref) };
  let chat: ReturnType<typeof chatBy>;
  try {
    chat = chatBy(links, ref);
  } catch (error) {
    if (!(error instanceof CliError) || error.code !== "not_found") throw error;
    // Nor is it a group's name or a prefix of a group's id (its admin and its creator chose those; a group's own id is
    // longer), nor is a contact's key with no chat: `group:<ref>` names a group.
    if (CHAT_ID_SHAPED.test(nameKey(ref)) || contactKeyOf(ref) !== undefined) throw error;
    try { return { group: findGroup(groups, ref) }; } catch (inner) {
      if (!(inner instanceof CliError) || inner.code !== "not_found") throw inner;
      throw new CliError("not_found", `No chat or group ${shownValue(ref)} (ghostly chat list, ghostly group list)`);
    }
  }
  if (!chat.theirName) return { link: chat.link };
  const exact = groups.find((group) => group.id === ref);
  if (exact) return { group: exact };
  const key = nameKey(ref);
  const also = groups.filter((group) => !invitedOnly(group) && (group.id.startsWith(ref) || namedAs(key, group.name)));
  if (also.length) throw new CliError("bad_request", `${shownValue(ref)} names a chat (by what its contact chose) and a group: use the chat's id or group:<id>`, { chat: chat.link.id, groups: also.map((group) => group.id) });
  return { link: chat.link };
}

/** The calls on one message (`message`) of the chat they name. */
const ON_A_MESSAGE: ReadonlySet<string> = new Set(["chat.react", "chat.pin", "chat.edit", "chat.delete", "chat.retry"]);

/**
 * Whether the chat may have the message `ref` names: by its row's id, or by an id both sides know it by (its wire id,
 * the one a reaction or a pin names), as each call of `ON_A_MESSAGE` looks for it. A text and a contact's file are kept
 * under their wire id (`me_<wire id>`, `peer_<wire id>`), so those rows are read alone first, as the engine's own
 * lookup by wire id does. The chat is read whole only when none of them is the message (a payment, a file of mine, a
 * mistyped id): a wire id read it whole here and again as the chat started, 0.45 s more at 100,000 messages.
 */
async function mayHaveMessage(ctx: ApiContext, linkId: string, ref: string): Promise<boolean> {
  if (await node(ctx).getMessage(linkId, ref)) return true;
  const named = (m: StoredMessage | undefined) => !!m && (m.wireId === ref || replyRef(m, false) === ref);
  for (const id of [`me_${ref}`, `peer_${ref}`]) if (named(await node(ctx).getMessage(linkId, id))) return true;
  return (await node(ctx).getMessages(linkId)).some(named);
}

/**
 * Starts the chats and groups a call names (its `chat`, a forward's `to`, its `group`) in a runtime that left the saved
 * chats and the groups' edges unstarted (`RuntimeOptions.deferChats`). A ref that names nothing starts nothing: the
 * call says so itself. Nor does a call on a message the chat does not have (`ON_A_MESSAGE`): its history is read, and
 * the call refused `not_found` with nothing sent. Started, the chat put its records on the relays and the one-shot's
 * close waited for its leave packet there: a mistyped message id took 4 to 10 s to say "No message". `read`: a call
 * that only reads (main.ts `READS`; a pin's notice reads its chat beside it) reads the chat's history, starts nothing.
 */
export async function startNamedChats(ctx: ApiContext, method: string, params: Params, read = false): Promise<void> {
  const { links, groups } = state(ctx);
  const message = ON_A_MESSAGE.has(method) && typeof params.message === "string" ? params.message : undefined;
  for (const ref of [params.chat, ...(Array.isArray(params.to) ? params.to : [])]) {
    if (typeof ref !== "string") continue;
    let found: ReturnType<typeof findChatOrGroup>;
    try { found = findChatOrGroup(links, groups, ref); } catch { continue; }
    if (!("link" in found)) { if (!read) node(ctx).startDeferredGroup(found.group.id); continue; }
    if (read || (message !== undefined && !await mayHaveMessage(ctx, found.link.id, message))) await node(ctx).readDeferredChat(found.link.id);
    else await node(ctx).startDeferredChat(found.link.id);
  }
  // A 1:1 chat's file named by its id alone (main.ts `chatFileOnly`): the chat whose id it starts with.
  const file = !given(params, "chat") && typeof params.file === "string" ? params.file : undefined;
  const ofFile = file === undefined ? undefined : links.find((l) => file.startsWith(`${l.id}-in-`) || file.startsWith(`${l.id}-out-`));
  if (ofFile) await (read ? node(ctx).readDeferredChat(ofFile.id) : node(ctx).startDeferredChat(ofFile.id));
  if (read) return;
  // A group's file named by its id alone (main.ts `groupFileOnly`): the group whose id it starts with.
  const ofGroup = file === undefined ? undefined : groups.find((g) => file.startsWith(`group-${g.id}-in-`) || file.startsWith(`group-${g.id}-out-`));
  if (ofGroup) node(ctx).startDeferredGroup(ofGroup.id);
  if (typeof params.group === "string") {
    try { node(ctx).startDeferredGroup(findGroup(groups, params.group).id); } catch { /* the call says so itself */ }
  }
}

/**
 * The chat a call names. `s`: a state the call built already. Each build is a view of every chat (about 15-20 µs a
 * chat, on the daemon's one thread): one lookup builds one, never one per list it reads. `onlyChat`: as `findChat`.
 */
export function chatOf(ctx: ApiContext, params: Params, s?: EngineState, onlyChat?: string): LinkView {
  const ref = str(params, "chat", true);
  if (!s) { const chat = byId(ctx, ref); if (chat) return chat; }
  const { links, groups } = s ?? state(ctx);
  return findChat(links, ref, groups, onlyChat);
}
/** `findOwnNamedChat` for the chat a call names, as `chatOf`. */
export function ownChatOf(ctx: ApiContext, params: Params, s?: EngineState): LinkView {
  const ref = str(params, "chat", true);
  if (!s) { const chat = byId(ctx, ref); if (chat) return chat; }
  const { links, groups } = s ?? state(ctx);
  return findOwnNamedChat(links, ref, groups);
}
/**
 * The chat whose id `ref` is, built alone: a chat's own id names it before anything else does (`chatBy`), and a bot
 * names its chats by the ids its events give. Undefined for any other ref, which the whole list is read for.
 */
const byId = (ctx: ApiContext, ref: string): LinkView | undefined => node(ctx).chatView(ref);

/**
 * The chat whose id `id` is, as it is now: what a command that changed it answers with (`chat rename`, `connect`,
 * `disconnect`, `transport`). Its view alone (`byId`): each built every chat's view for one, 30-80 ms at 2,000 chats on
 * a daemon. A chat gone meanwhile is read from the whole list, as before, for `findChat`'s answer.
 */
export const chatNow = (ctx: ApiContext, id: string): LinkView => byId(ctx, id) ?? findChat(state(ctx).links, id);

/**
 * Every payment as the state lists it (`payments`), the same record, without building every chat's view: `payment
 * list --chat` and `chat request` read one chat's or one payment.
 */
export const paymentsOf = (ctx: ApiContext): Readonly<Record<string, PaymentView>> => node(ctx).desk.views();

/** A chat of mine whose invite nobody took yet: no contact's key, so nothing goes out until they join. */
export const nobodyJoined = (link: LinkView): boolean => !!(link.profile && link.inviteCode && !link.peerParticipationKey);

/**
 * `nobodyJoined` by the chat's id: a group's (`group:<id>`) is never one. That chat's view alone: every card send or
 * update, `file send` and unconfirmed edit asks it, and built every chat for it (once in a daemon, up to three times
 * in a one-shot `usage send`).
 */
export const nobodyJoinedChat = (ctx: ApiContext, chat: string): boolean => {
  const link = byId(ctx, chat);
  return !!link && nobodyJoined(link);
};

/**
 * Whether a one-shot waits by default on what it did in a 1:1 chat: it leaves with its process, so it stays until that
 * went out or the contact confirmed it. Not on a chat nobody joined yet: there is no one to wait for, and `edit`, `react`,
 * `pin`, a card or a file sat their whole wait (a file 300 s), then failed `timeout`, exit 4, which a bot retries: one
 * more card or file each time. What was done is kept and goes once they join; the answer says so (`keptForJoin`).
 */
export const oneShotWaits = (ctx: ApiContext, chat: string): boolean => ctx.mode === "one-shot" && !nobodyJoinedChat(ctx, chat);

/** An answer's `note` on a chat nobody joined yet: `what` is kept and goes once they join. Nothing on any other chat. */
export const keptForJoin = (ctx: ApiContext, chat: string, what: string): { note?: string } => nobodyJoinedChat(ctx, chat)
  ? { note: `Nobody joined this chat yet: ${what} goes once they join${ctx.mode === "one-shot" ? " while this profile is online (`ghostly daemon --detach`)" : ""}` }
  : {};

/**
 * A chat whose invite nobody took yet has no session to close either: `chat disconnect` answered done with the chat at
 * `connecting`, and `--hold` put the waiting invite on DHT only (a one-shot answered `pairing: error`).
 */
export function somebodyJoined(link: LinkView): void {
  if (nobodyJoined(link)) throw new CliError("unavailable", "Nobody joined this chat yet: its invite is still waiting to be taken");
}

/**
 * A chat whose invite nobody took yet: nobody is there to pay or to dial, and its stage says so. Before, `chat pay`
 * waited 15 s and `chat connect` 25 s for the contact, then answered `engine`. A chat whose invite someone else used
 * first is refused too, with the sentence `send` gives: its contact seals everything to them (`connect` waited 120 s,
 * then answered `timeout`, a code a bot retries).
 */
export function inviteTaken(link: LinkView): void {
  somebodyJoined(link);
  if (link.dhtDelivery?.inviteTaken && link.textDelivery !== "stream") throw new CliError("refused", INVITE_TAKEN);
}

/**
 * A chat on DHT only opens no live session: the engine refused `chat connect` as `engine`, "Both peers must choose a
 * live method first", which read as if this side had to change something. Refused instead, naming whose choice it is
 * (`details.reason`): the contact's (`peer-dht-only`, nothing to do here but wait), or this side's (`dht-only`).
 */
export function dhtOnly(link: LinkView): void {
  if (link.deliveryMode === "dht") throw new CliError("refused", "This chat is on DHT only on this side: choose a live method first (chat transport auto)", { reason: "dht-only" });
  if (link.dhtDelivery?.peerMode === "dht") throw new CliError("refused", "Your contact keeps this chat on DHT only: it goes live once they choose a live method. Short texts still go on the DHT", { reason: "peer-dht-only" });
}

const TRANSPORT_TITLES: Record<PairedTransport, string> = { "webrtc/1": "WebRTC", "iroh/1": "Iroh", "hyperdht/1": "HyperDHT" };

/**
 * A transport the chat's Connection menu offers: one this app runs (on DHT only, one it can start), and the contact's
 * app too, by its last word. `chat transport` took any: toward a contact with no WebRTC (`GHOSTLY_WEBRTC=0`) the choice
 * was kept and the chat stayed where it was, saying nothing; for one this app lacks, the engine answered `engine`,
 * "Transport unavailable". Refused instead, saying whose app lacks it (`details.reason`, as a chat's wait says it).
 * This app's lack names the way out, as the contact's does: the transports both apps run, `auto`, and for an Iroh
 * whose relays did not answer, where they are set. It read "This app has no Iroh running", with no next step.
 * One this app runs whose listener has not started yet, and has not failed to, is offered: the engine starts it for
 * the choice (`setChatTransport`). A one-shot has just opened the chat, its HyperDHT listening 1 to 6 s later, and
 * `chat transport <chat> hyperdht` was refused there every time as one this app has no HyperDHT for.
 */
export function transportOffered(link: LinkView, transport: PairedTransport): void {
  const title = TRANSPORT_TITLES[transport], error = link.transportErrors?.[transport];
  const starts = !error && !!link.runnableTransports?.includes(transport);
  const mine = (link.deliveryMode === "dht" || starts ? link.runnableTransports : undefined) ?? link.availableTransports;
  if (mine && !mine.includes(transport)) {
    const both = mine.filter((t) => !link.peerTransports?.length || link.peerTransports.includes(t)).map((t) => t.split("/")[0]);
    const choose = both.length ? `choose another (${both.join(", ")}), or auto` : "choose auto";
    // `GHOSTLY_IROH_RELAYS` pins the relays of this process: the setting is not read then (runtime/engine.ts `irohRelays`).
    const relays = transport === "iroh/1" && error && /relay/i.test(error)
      ? `check its relays (${process.env.GHOSTLY_IROH_RELAYS?.trim() ? "GHOSTLY_IROH_RELAYS" : "irohRelays in ghostly settings get"}), or ` : "";
    throw new CliError("refused", `This app has no ${title} running${error ? ` (${error})` : ""}: ${relays}${choose}`, { reason: "app-lacks", transport });
  }
  if (link.peerTransports?.length && !link.peerTransports.includes(transport)) throw new CliError("refused", `Your contact's app doesn't have ${title}: choose another, or auto`, { reason: "contact-lacks", transport });
}

/**
 * A chat or a group as `findChatOrGroup` reads it. `linkId` is what the engine calls it. A chat's id, or a group's as
 * `group:<id>`, is built alone (`byId`, `groupById`); any other ref reads the whole list, from `listed`: a call naming
 * several (`chat forward`) builds it once for all of them, and none when each is named by its id.
 */
export function chatOrGroup(ctx: ApiContext, ref: string, listed: () => EngineState = () => state(ctx)): { id: string; linkId: string; group: boolean } {
  const chat = byId(ctx, ref);
  if (chat) return { id: chat.id, linkId: chat.id, group: false };
  const groupRef = groupPrefixed(ref);
  const group = groupRef ? groupById(ctx, groupRef) : undefined;
  if (group) return { id: group.id, linkId: `group:${group.id}`, group: true };
  const { links, groups } = listed();
  const found = findChatOrGroup(links, groups, ref);
  return "group" in found ? { id: found.group.id, linkId: `group:${found.group.id}`, group: true } : { id: found.link.id, linkId: found.link.id, group: false };
}

/**
 * The group a group command names. A chat's id, key or name says it is a chat, with `twin`, the chat command that takes
 * it (`group send` on a chat, where `send` is meant; `<chat>` stands for the ref), else where the groups are listed.
 * It read "No group" before. A name nothing has stays that error.
 */
export function groupOf(ctx: ApiContext, params: Params, twin?: string): GroupView {
  const ref = str(params, "group", true);
  const byId = groupById(ctx, groupPrefixed(ref) ?? ref);
  if (byId) return byId;
  const { links, groups } = state(ctx);
  try { return findGroup(groups, ref); } catch (error) {
    // `group:<ref>` names a group only: never a chat, as in `findChatOrGroup`.
    if (!(error instanceof CliError) || error.code !== "not_found" || groupPrefixed(ref) !== null) throw error;
    let chat: LinkView;
    try { chat = findChat(links, ref); } catch { throw error; }
    const shown = shellWord(ref, chat.id);
    throw new CliError("not_found", `${shownValue(ref)} is a chat, not a group${twin ? `: ghostly ${twin.replace("<chat>", shown)}` : " (ghostly group list)"}`, { chat: chat.id });
  }
}

/** A group as a sentence names it: one joined by its link has no name until a member's app lets this profile in. */
export const groupCalled = (group: GroupView) => group.name || "this group";

/**
 * A group this profile is not in yet (only its invitation, or a knock at its link), said with what the person can do,
 * the same sentence for every command; undefined for any other group. `ref`: the group as the command named it.
 * `decline`: the step out of it (`group leave`), not into it. An invitation its admin took back (left, forgot the group
 * or handed the role on) has no way in: `group accept` answers "This invitation was taken back", so it names
 * `group decline`, which drops it from the list.
 */
export function notInYet(group: GroupView, ref: string, decline = false): string | undefined {
  if (group.status || !group.invitation) return undefined;
  const shown = shellWord(ref, group.id);
  const { accepted, viaLink, takenBack, stage, unanswered } = group.invitation;
  if (takenBack && !decline) return `Its invitation to ${groupCalled(group)} was taken back: ghostly group decline ${shown} drops it`;
  if (viaLink && stage === "replaced" && !decline) {
    return `This link to ${groupCalled(group)} was replaced or turned off: ask someone in the group for the current link, then ghostly group join <link>, or ghostly group decline ${shown} drops it`;
  }
  const why = decline ? `ghostly group decline ${shown} turns it down`
    : !accepted ? `ghostly group accept ${shown} joins it`
    : viaLink ? (unanswered
      ? `you opened its link, and nobody let you in (ghostly group accept ${shown} knocks again)`
      : "you opened its link, and no member's app has let you in")
    : "you accepted its invitation, and its admin has not let you in";
  return `You are not in ${groupCalled(group)} yet: ${why}`;
}

/**
 * The engine's refusal of a group this profile is not in yet ("You are not in this group", "Group not found"), said as
 * `notInYet` says it, `refused` as the admin commands say it (`group send` said `unavailable`); any other error as it is.
 */
export function notInYetError(group: GroupView, ref: string, error: CliError, decline = false): CliError {
  const said = /^(You are not in this group( yet)?|Group not found)$/.test(error.message) ? notInYet(group, ref, decline) : undefined;
  return said ? new CliError("refused", said, error.details) : error;
}

/**
 * The group whose id `id` is, built alone with its members' edges, as `byId` builds a chat: a group's own id names it
 * before anything else does (`findGroup`), and a bot names a group by the id its events give. Undefined for any other
 * ref, which the whole list is read for.
 */
export const groupById = (ctx: ApiContext, id: string): GroupView | undefined => node(ctx).groupView(id);

/**
 * A message of a chat or a group (`group:<id>`) named by its id here, read as one row, else by the id both sides know
 * (`wireId`), read by rows alone too (`messagesByWireId`). `keep`: only a message it accepts (mine, or someone else's).
 * A wire id, an id the chat lacks or another's message read the whole history before: 0.7-0.8 s held on the daemon's
 * one thread at 100,000 messages.
 */
export async function messageOf(ctx: ApiContext, linkId: string, ref: string, keep: (message: StoredMessage) => boolean = () => true): Promise<StoredMessage | undefined> {
  const found = await node(ctx).getMessage(linkId, ref);
  if (found && keep(found)) return found;
  return (await node(ctx).messagesByWireId(linkId, ref)).find(keep);
}

// ---------- waiting ----------

/**
 * Resolves with `check`'s first defined answer: now, or on a later state; `timeout` error after `ms`. A check that
 * throws on a later state (`chat wait`'s chat removed) ends the wait with its error: the hub swallows what its
 * listeners throw, and the wait went on to its timeout.
 *
 * `stopping` (a daemon's `ctx.stopping`): the daemon's stop ends it too, as a timeout with `details.reason:
 * "daemon-stopped"`, for a wait whose command did something (`file send --wait`) and answers with what it knows. A
 * wait that changes nothing is left to its connection's end, and its client asks it again (main.ts `READ_WAITS`).
 *
 * `first`: the check made now, before any state comes; by default on a state built for it. A wait that reads one
 * thing of the engine reads it there and builds no state: a file's transfer, or `waitForChat`'s one chat's view.
 */
export function waitForState<T>(ctx: ApiContext, check: (state: EngineState) => T | undefined, ms: number, what: string, stopping?: AbortSignal, first: () => T | undefined = () => check(state(ctx))): Promise<T> {
  const now = first();
  if (now !== undefined) return Promise.resolve(now);
  const closed = callGone();
  return new Promise<T>((resolve, reject) => {
    const end = (error: unknown) => {
      clearTimeout(timer); off(); stopping?.removeEventListener("abort", stopped); closed?.removeEventListener("abort", gone);
      if (error) reject(error);
    };
    const stopped = () => end(new CliError("timeout", `The daemon stopped before the wait ended, waiting for ${what}`, { reason: "daemon-stopped" }));
    const gone = () => end(connectionClosed());
    const timer = setTimeout(() => end(new CliError("timeout", `Timed out after ${Math.round(ms / 1000)} s waiting for ${what}`)), ms);
    const off = ctx.hub.onState((next) => {
      let value: T | undefined;
      try { value = check(next); } catch (error) { end(error); return; }
      if (value === undefined) return;
      end(null);
      resolve(value);
    });
    if (closed?.aborted) gone();
    else if (stopping?.aborted) stopped();
    else {
      stopping?.addEventListener("abort", stopped, { once: true });
      closed?.addEventListener("abort", gone, { once: true });
    }
  });
}

/** How a wait ends whose client's connection closed (`callGone`): nobody reads it, the wait only stops. */
export const connectionClosed = () => new CliError("interrupted", "The connection closed before the wait ended");

/**
 * `waitForState` on the chat whose id `linkId` is: `check` reads its view (undefined: none, removed). The first look
 * builds that chat's view alone (`byId`): it built every chat's (30-80 ms at 2,000 chats, `chat wait`); a later look
 * reads the chat in the state the engine pushed.
 */
export function waitForChat<T>(ctx: ApiContext, linkId: string, check: (link: LinkView | undefined) => T | undefined, ms: number, what: string, stopping?: AbortSignal): Promise<T> {
  return waitForState(ctx, (s) => check(s.links.find((l) => l.id === linkId)), ms, what, stopping, () => check(byId(ctx, linkId)));
}
