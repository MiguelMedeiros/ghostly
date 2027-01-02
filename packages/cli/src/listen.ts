import { spawn } from "node:child_process";
import { accessSync, closeSync, constants, existsSync, fstatSync, openSync, readFileSync, renameSync, rmSync, statSync, writeFileSync, writeSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { contactKeyOf, groupPrefixed, nameKey, namedByThem, sharedGroupIds } from "./apiKit";
import { childEnv } from "./childEnv";
import { connectDaemon, type DaemonAddress, type DaemonClient } from "./client";
import { CliError, localFileError, shownValue } from "./errors";
import { shellWord } from "./shellWord";
import type { GhostlyEvent } from "./events";
import { jsonOut } from "./jsonOut";
import { turnRef } from "./turnRefs";

/**
 * What `ghostly listen` does with each event: print it as a JSON line, run a command with it on stdin, or POST it to
 * a local bridge. Events are handled one at a time, in order; a cursor file acknowledges each one handled, so a
 * restarted listener resumes after the last.
 */
export interface ListenOptions {
  types: string[];
  exec?: string;
  webhook?: string;
  cursor?: string;
  print: boolean;
  /** `false` (as `stream.write` says it): the output wants a drain, and the next event waits for `drained`. */
  write: (line: string) => unknown;
  /** Resolves once the output takes more (its 'drain'), or is gone. */
  drained?: () => Promise<void>;
  /** `--from` and `--group`: events of anyone else stop here (they stay in the chat). */
  allow?: Allowlist;
  /** `--turns`: only agent turns, as `agent.turn` events. */
  turns?: boolean;
  /** `--translate`: the event with its received message's `translation` (translate.ts), before a turn is made of it. */
  translate?: (event: GhostlyEvent) => Promise<GhostlyEvent>;
  /** The first wait before a webhook, or a `--from` lookup that failed, is tried again (500 ms), doubled each time up to a minute. */
  retryMs?: number;
  /**
   * The cursor could not be written (a full disk): the listener stops. Run on, each event was said on stderr and the
   * cursor stayed where it was, so a restart handed every event since then again (agents#1710). Without it, said on
   * stderr per event as before.
   */
  cursorFailed?: (error: unknown) => void;
  /** `EXEC_SLOW_MS` and `EXEC_STOP_MS`, shorter in tests. */
  execSlowMs?: number;
  stopMs?: number;
  /**
   * The folder and profile the listen runs on, set as `GHOSTLY_HOME` and `GHOSTLY_PROFILE` in an --exec hook's
   * environment: its own `ghostly send` answers from them. Before, a listen given `--profile` or `--home` ran its hook
   * on the environment's, and the answer went to the current profile ("No chat …", or another identity's chat).
   */
  profile?: { home: string; name: string };
}

/** The cursor's own write failed, not the event's handling. */
class CursorError extends Error {
  constructor(readonly error: unknown) { super(error instanceof Error ? error.message : String(error)); }
}

/**
 * Who `listen` passes on, checked before any hook or output: chats by id (a contact key is matched to its chat as
 * events come, so a chat made after the start counts too), groups by id. An event of a chat or group not on it is
 * dropped; one that names neither (`daemon.started`, `events.gap`, `identity.approval`) is this profile's own and
 * passes.
 */
export class Allowlist {
  private readonly peers = new Map<string, string>();
  /** Lookups not answered yet, one per chat. */
  private readonly asking = new Map<string, Promise<string | undefined>>();

  /**
   * `peerOf`: a chat's contact key (null when it has none yet, or the chat is gone: a `not_found` says so too). Any
   * other throw is a lookup that failed (the daemon restarting, a timeout), not "no key": `allows` throws it, and
   * `listen` holds the event until a lookup answers.
   */
  constructor(private readonly chats: ReadonlySet<string>, private readonly keys: ReadonlySet<string>, private readonly groups: ReadonlySet<string>, private readonly peerOf: (chat: string) => Promise<string | null>) {}

  async allows(event: GhostlyEvent): Promise<boolean> {
    const known = this.decided(event);
    if (known !== undefined) return known;
    const key = await this.keyOf(event.chat as string);
    return !!key && this.keys.has(key);
  }

  /**
   * `decided`, and for a chat whose contact key is not known yet, its lookup started now: asked only in the chain, it
   * waited behind a slow hook, and every event of that chat meanwhile counted toward MAX_BEHIND.
   */
  decide(event: GhostlyEvent): boolean | undefined {
    const known = this.decided(event);
    // A failed lookup is asked again by `allows`, in the chain.
    if (known === undefined) void this.keyOf(event.chat as string).catch(() => {});
    return known;
  }

  /**
   * Kept once known: a chat's contact key does not change. One not paired yet is asked again next time, and so is one
   * whose lookup failed: it rejects, never read as "no key". Before, it was, and an allowed contact's event was dropped.
   */
  private keyOf(chat: string): Promise<string | undefined> {
    let asked = this.asking.get(chat);
    if (!asked) {
      asked = this.peerOf(chat).catch((error: unknown) => {
        if (error instanceof CliError && error.code === "not_found") return null;
        throw error;
      }).finally(() => this.asking.delete(chat)).then((key) => {
        if (key) this.peers.set(chat, key);
        return key || undefined;
      });
      this.asking.set(chat, asked);
    }
    return asked;
  }

  /** `allows` when it needs no lookup; undefined for a chat whose contact key is not known yet. */
  decided(event: GhostlyEvent): boolean | undefined {
    if ("group" in event) return typeof event.group === "string" && this.groups.has(event.group);
    // A group's payment names a link (`group:<id>`, a community's `cpay:…`, a member's), never the group: its group says.
    const group = (event.payment as { group?: unknown } | undefined)?.group;
    if (group !== undefined) return typeof group === "string" && this.groups.has(group);
    if (!("chat" in event)) return true;
    const chat = event.chat;
    if (typeof chat !== "string") return false;
    if (this.chats.has(chat)) return true;
    if (!this.keys.size) return false;
    // A removal carries the key: the chat is gone, so its lookup fails, and a replay holds no earlier event of it.
    if (event.type === "chat.removed" && typeof event.peer === "string") return this.keys.has(event.peer);
    const key = this.peers.get(chat);
    return key ? this.keys.has(key) : undefined;
  }
}

/**
 * `--from` and `--group` as ids, resolved once at start: a contact key as that key (whatever any chat is named), else a
 * chat by its id or a label this side gave it, as `call auto on --from` (`findOwnNamedChat`): a prefix of its id or the
 * name its contact gave itself is refused, since another contact could call itself that; a group only by its id (or
 * `group:<id>`): its name or a prefix of its id is refused, with its id. A name that later changes (or a contact who
 * renames themselves) moves nothing.
 */
export async function allowlist(from: readonly string[], groups: readonly string[], call: (method: string, params: Record<string, unknown>) => Promise<unknown>, peerOf: (chat: string) => Promise<string | null>): Promise<Allowlist> {
  const chats = new Set<string>(), keys = new Set<string>(), groupIds = new Set<string>();
  for (const ref of from) {
    const key = contactKeyOf(ref);
    if (key !== undefined) { keys.add(key); continue; }
    chats.add(await fromChat(ref, call));
  }
  for (const ref of groups) {
    const group = (await otherFlag(call("group.get", { group: ref }), ref, "--group", call)) as { id: string; name?: string | null };
    // A group has no label given here: its name is its admin's, its id its creator's, so a prefix is theirs too. Another
    // group's admin could rename theirs to it (and the lookup prefers a group this profile is in over an invitation).
    if (group.id !== ref && group.id !== groupPrefixed(ref)) throw namedByAdmin(ref, group);
    groupIds.add(group.id);
  }
  return new Allowlist(chats, keys, groupIds, peerOf);
}

/** The chat `--from <ref>` names (not a contact key): its id, or `namedByThem` when only its contact chose `ref`. */
async function fromChat(ref: string, call: (method: string, params: Record<string, unknown>) => Promise<unknown>): Promise<string> {
  const chat = (await otherFlag(call("chat.get", { chat: ref }), ref, "--from", call)) as { id: string; label?: string | null; peerName?: string | null; peer?: string };
  // A label compared as the lookup compares it (`nameKey`): the string given to `chat rename` names its chat.
  if (chat.id !== ref && (!nameKey(ref) || nameKey(chat.label) !== nameKey(ref))) throw namedByThem(ref, { chat: chat.id, name: chat.peerName ?? null, contact: chat.peer });
  return chat.id;
}

/** `--group`'s refusal: `ref` found `group` only by its name or a prefix of its id, both chosen by others. */
function namedByAdmin(ref: string, group: { id: string; name?: string | null }): CliError {
  return new CliError("bad_request", `${shownValue(ref)} names a group only by what others chose (its name, a prefix of its id): use its id: ghostly listen --group ${shellWord(group.id, group.id)}`, { group: group.id, name: group.name ?? null });
}

/**
 * A `--from` that names a group, or a `--group` a chat: said with the flag that takes it. The lookup's own hint named
 * `ghostly group show` (or `chat show`), which lists nothing. Each is named by its id: `--from` refuses a prefix of a chat's
 * id or the name its contact chose, `--group` a group's name or a prefix of its id. A `--group` that found its chat
 * only so is refused as `--from` refuses it, with no `--from` to paste.
 */
async function otherFlag(lookup: Promise<unknown>, ref: string, flag: "--from" | "--group", call: (method: string, params: Record<string, unknown>) => Promise<unknown>): Promise<unknown> {
  try { return await lookup; } catch (error) {
    const other = flag === "--from" ? "group" : "chat";
    // A name more than one group has: `--group` with the id of the one meant (`matches`), not `group show`. Asked of the
    // group lookup: a `not_found` with `matches` may hold chats (`group:<name>` a chat's label has), and a `bad_request`
    // with them is a name more than one chat has unless they are the groups' ids. `bad_request` (exit 1), as every
    // command refuses a name more than one group has.
    if (flag === "--from" && error instanceof CliError && (error.code === "not_found" || error.code === "bad_request") && Array.isArray(error.details?.matches)) {
      const given = (error.details.matches as unknown[]).map(String);
      const shared = await call("group.get", { group: ref }).then(() => undefined, sharedGroupIds);
      if (shared && (error.code === "not_found" || (given.length === shared.length && given.every((id) => shared.includes(id))))) {
        throw new CliError("bad_request", `${shownValue(ref)} names more than one group, not a chat: ghostly listen --group <group>, with the id of the group meant (ghostly group list)`, { matches: shared });
      }
    }
    if (!(error instanceof CliError) || error.code !== "not_found" || typeof error.details?.[other] !== "string") throw error;
    if (other === "chat" && contactKeyOf(ref) === undefined) await fromChat(ref, call);
    const named = error.details[other] as string;
    const shown = shellWord(named, error.details[other] as string);
    throw new CliError("not_found", `${shownValue(ref)} is a ${other}, not a ${flag === "--from" ? "chat" : "group"}: ghostly listen ${flag === "--from" ? "--group" : "--from"} ${shown}`, error.details);
  }
}

/**
 * One agent turn (docs/CLI.md § Agent turns): a message a contact sent in a chat, or a group message that mentions
 * this profile or presses a button of its question. What the sender controls (the text, their name, a quoted snippet, a file's name, the id their message
 * is stored under) is under `untrusted` and nowhere else: an agent reads it as data, never as its instructions. `seq` is
 * the source event's, so `--cursor` and `--since` work as for any event; `id` is stable for the message (dedupe on it).
 */
export interface AgentTurn extends GhostlyEvent {
  type: "agent.turn";
  source: "message.received" | "group.message" | "group.mentioned" | "button.pressed";
  chat?: string;
  group?: string;
  /** A group's author (their key). */
  member?: string;
  /** What `send --reply` (or `group send --reply`) takes to answer it: an id made here (`turnRef`), never the sender's. */
  messageId: string;
  timestamp: number;
  /**
   * The message pressed a button of a question this profile sent (WISP 406 · Message Buttons), as this side's engine
   * matched it: the question's id, the button's id and its label, all this profile's own words, and who pressed (`by`:
   * the chat, or the member's key in a group; null when the group message names none).
   */
  press?: { messageId: string; button: string; label: string; inferred?: true; by: string | null };
  /** `translation`: `listen --translate`'s, made of the sender's text, so theirs as much. */
  untrusted: { text: string; name: string | null; messageId: string; replyTo?: { id: string; snippet: string }; file?: { id: string; name: string; size: number; mime: string; voice: boolean }; translation?: { from: string; text: string } };
}

export type EscrowTurnType =
  | "escrow.proposed"
  | "escrow.joined"
  | "escrow.funded"
  | "escrow.cosign_requested"
  | "escrow.disputed"
  | "escrow.settled"
  | "escrow.cancelled";

const ESCROW_TURN_TYPES = new Set<string>([
  "escrow.proposed",
  "escrow.joined",
  "escrow.funded",
  "escrow.cosign_requested",
  "escrow.disputed",
  "escrow.settled",
  "escrow.cancelled",
]);

/**
 * Structured WISP 208 escrow lifecycle turn emitted on `listen --turns`: engine-verified Taproot state at top level,
 * with peer-supplied strings (`title`, `reason`, `evidenceNames`, `cancelReason`) isolated strictly under `untrusted`.
 */
export interface EscrowTurn extends GhostlyEvent {
  type: EscrowTurnType;
  chat?: string;
  group?: string;
  escrowId: string;
  state: string;
  network: string;
  collateralType: string;
  amountSats: number;
  untrusted: {
    title: string;
    reason?: string;
    evidenceNames?: string[];
    cancelReason?: string;
  };
}

interface TurnMessage { id: string; text: string; timestamp: number; nick: string | null; member?: string; mentioned?: boolean; replyTo?: { id: string; snippet: string }; press?: Omit<NonNullable<AgentTurn["press"]>, "by">; file?: { id: string; name: string; size: number; mime: string; voice?: unknown }; translation?: { from: string; text: string } }

/**
 * Whether a group message is meant for this profile: it mentions it, or it presses a button of a question this profile
 * sent (`press` is set only on a press of mine, `buttonPress`). A press on another member's question is theirs to answer.
 */
const forMe = (message: TurnMessage): boolean => !!message.mentioned || !!message.press;

/**
 * Converts a WISP 208 `escrow.*` event into a sanitized turn with peer-supplied strings isolated under `untrusted`.
 */
export function toEscrowTurn(event: GhostlyEvent): EscrowTurn | null {
  if (!ESCROW_TURN_TYPES.has(event.type) || typeof event.escrowId !== "string") return null;
  const rawUntrusted = (event.untrusted && typeof event.untrusted === "object" ? event.untrusted : {}) as Record<string, unknown>;
  const untrusted: EscrowTurn["untrusted"] = {
    title: typeof rawUntrusted.title === "string" ? rawUntrusted.title : "",
    ...(typeof rawUntrusted.reason === "string" && { reason: rawUntrusted.reason }),
    ...(Array.isArray(rawUntrusted.evidenceNames) && {
      evidenceNames: rawUntrusted.evidenceNames.filter((x): x is string => typeof x === "string"),
    }),
    ...(typeof rawUntrusted.cancelReason === "string" && { cancelReason: rawUntrusted.cancelReason }),
  };
  const { title: _t, reason: _r, evidenceNames: _e, cancelReason: _c, ...safeTop } = event;
  return {
    ...(safeTop as EscrowTurn),
    type: event.type as EscrowTurnType,
    untrusted,
  };
}

/**
 * The turn an event starts, or null: only a contact's message, and a group message that mentions this profile or
 * presses a button of its question (or the `group.mentioned`, `button.pressed` that says so later).
 */
export function toTurn(event: GhostlyEvent): AgentTurn | null {
  const message = event.message as TurnMessage | undefined;
  if (!message || typeof message.text !== "string") return null;
  if (event.type === "message.received" && typeof event.chat === "string") return turn(event, "message.received", { chat: event.chat }, message);
  if (event.type === "group.message" && typeof event.group === "string" && forMe(message)) return turn(event, "group.message", { group: event.group, ...(message.member ? { member: message.member } : {}) }, message);
  // A mention learned after its message was reported (its `group.message` named nobody): the turn it did not start then.
  if (event.type === "group.mentioned" && typeof event.group === "string" && message.mentioned) return turn(event, "group.mentioned", { group: event.group, ...(message.member ? { member: message.member } : {}) }, message);
  // A press learned after its reply was reported (that `group.message` pressed nothing): the turn it did not start then.
  // Only such a `button.pressed` carries the reply.
  if (event.type === "button.pressed" && typeof event.group === "string" && message.press) return turn(event, "button.pressed", { group: event.group, ...(message.member ? { member: message.member } : {}) }, message);
  return null;
}

function turn(event: GhostlyEvent, source: AgentTurn["source"], where: Pick<AgentTurn, "chat" | "group" | "member">, message: TurnMessage): AgentTurn {
  const file = message.file;
  // The source event's id ends in the stored id, the sender's: this one is made of the same parts with the id made here.
  const place = where.chat ?? where.group ?? "", messageId = turnRef(place, message.id);
  return {
    seq: event.seq, id: `agent.turn:${source}:${place}:${messageId}`, type: "agent.turn", at: event.at, source, ...where, messageId, timestamp: message.timestamp,
    // Who pressed, as `button.pressed` says it: the chat, or the member's key in a group.
    ...(message.press ? { press: { ...message.press, by: where.chat ?? where.member ?? null } } : {}),
    untrusted: {
      text: message.text, name: message.nick ?? null, messageId: message.id,
      ...(message.replyTo ? { replyTo: { id: message.replyTo.id, snippet: message.replyTo.snippet } } : {}),
      ...(file ? { file: { id: file.id, name: file.name, size: file.size, mime: file.mime, voice: !!file.voice } } : {}),
      ...(message.translation ? { translation: { from: message.translation.from, text: message.translation.text } } : {}),
    },
  };
}

/**
 * Only loopback: events carry message text, and a webhook is a local bridge (WISP 1100 § Security). `from` names where
 * the URL came from; what is not a URL is not repeated: a bridge's token is in it.
 */
export function checkWebhook(url: string, from = "--webhook"): URL {
  let parsed: URL;
  try { parsed = new URL(url); } catch { throw new CliError("usage", `${from} is not a URL`); }
  if (!["http:", "https:"].includes(parsed.protocol)) throw new CliError("usage", "The webhook must be http:// or https://");
  if (!["127.0.0.1", "localhost", "[::1]"].includes(parsed.hostname)) throw new CliError("usage", "The webhook must be on this machine (127.0.0.1, localhost or [::1])");
  // fetch refuses a URL with credentials: every event was held as "not answering" for good, the password on stderr.
  if (parsed.username || parsed.password) throw new CliError("usage", "The webhook URL takes no user or password: put the bridge's token in its path or query, the URL in GHOSTLY_WEBHOOK");
  return parsed;
}

/** A cursor file that is there and read, but holds no event number: the one refusal --since takes as its start. */
class NoEventNumber extends CliError {}

/**
 * The event number a cursor file holds, or undefined when there is no file (a first start: live events). A file that is
 * there and holds no whole number (empty, half-written, edited by hand) is refused, naming the file and how much it holds:
 * taken as no cursor, the listener started at the journal's end and skipped every event since the last one handled,
 * without a word, and its next write replaced the file.
 */
export function readCursor(path: string | undefined): number | undefined {
  if (!path || !existsSync(path)) return undefined;
  let text: string;
  // Opened without waiting (`O_NONBLOCK`) and looked at before it is read: a pipe left where the cursor goes held the
  // start forever, with no word, waiting for a writer (the writes already refuse it). A folder is the read's to refuse.
  let fd: number | undefined;
  try {
    fd = openSync(path, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0));
    const stat = fstatSync(fd);
    if (!stat.isFile() && !stat.isDirectory()) throw new CliError("bad_request", `${path} is not a file: name a file`);
    text = readFileSync(fd, "utf8");
  } catch (error) {
    throw error instanceof CliError ? error : localFileError(error, path) ?? error;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
  const trimmed = text.trim();
  const value = trimmed === "" ? NaN : Number(trimmed);
  if (Number.isSafeInteger(value) && value >= 0 && /^\d+$/.test(trimmed)) return value;
  // Measured, never quoted: a --cursor pointed at a seed or key file by mistake put its start on stderr, which a service
  // manager keeps in its journal.
  const words = trimmed.split(/\s+/).length, bytes = Buffer.byteLength(trimmed);
  const shown = trimmed === "" ? "nothing" : `${words} ${words === 1 ? "word" : "words"}, ${bytes} ${bytes === 1 ? "byte" : "bytes"}`;
  throw new NoEventNumber("bad_request", `${path} holds no event number (${shown}): fix or remove it, or give --since`);
}

/**
 * Where listen starts: after the event number the cursor file holds, else after `since` (--since: the first start's
 * place). Before, --since won without a word, and a unit with `--since 0 --cursor f` ran every handled event's hook
 * again at each restart. A cursor file that holds no number is refused unless --since is given, which starts it; one
 * that cannot be read, or a folder, is refused either way (before, --since started it too and its hook ran again).
 * `known`, once the journal's last event is: says on stderr where it starts. A cursor past it (a profile restored from a
 * backup, a journal reset, a cursor copied from another profile) starts with new events; before, stderr said "starting
 * after it" (or nothing, without --since) and the next event wrote a lower number over the file.
 */
export function startAt(since: number | undefined, cursor: string | undefined, say: (line: string) => void): { from: number | undefined; known(lastSeq: number): void } {
  let kept: number | undefined;
  if (since === undefined) kept = readCursor(cursor);
  else try { kept = readCursor(cursor); } catch (error) { if (!(error instanceof NoEventNumber)) throw error; /* --since starts it */ }
  return {
    from: kept ?? since,
    known: (lastSeq) => {
      if (kept === undefined) return;
      if (kept > lastSeq) say(`ghostly: ${cursor} holds event ${kept}, past this profile's last event (${lastSeq}): starting with new events`);
      else if (since !== undefined && kept !== since) say(`ghostly: ${cursor} holds event ${kept}: starting after it, not after --since ${since}`);
    },
  };
}

/**
 * Whether a cursor can be kept at `path`, asked before anything starts: its folder is there and takes a file. Before, a
 * folder that was not there was found at the first event: the listener ran, said "event N failed: ENOENT" for each one
 * and never wrote the cursor, so the next start began at the journal's end and skipped what came while it was down.
 * Throws what the file system says (`asCliError` names the path and the code: not_found, refused).
 */
export function checkCursor(path: string | undefined): void {
  if (!path) return;
  const folder = dirname(resolve(path));
  if (!statSync(folder).isDirectory()) throw new CliError("not_found", `${folder} is a file, not a folder`);
  accessSync(folder, constants.W_OK | constants.X_OK);
}

/** A cursor's bytes: the number in 19 digits (any safe integer fits) and a line feed; `readCursor` takes the zeros. */
const CURSOR_BYTES = 20;
/**
 * Never through a link, and never waiting on a pipe left where the cursor goes. Undefined where the platform cannot
 * open a file without following a link (Windows): there every write is the rename, as before.
 */
const NO_FOLLOW = constants.O_NOFOLLOW === undefined ? undefined : constants.O_NOFOLLOW | (constants.O_NONBLOCK ?? 0);

/**
 * Writes the cursor over itself: one 20-byte write at offset 0 of a cursor file this version wrote (20 bytes). Before,
 * each event made a new file and renamed it over the cursor; on ext4 a rename over a file flushes the new file's data
 * first, so on a busy disk each event could hold the listener (the daemon, when listen is it) for seconds.
 * The 20 bytes sit in the file's first block and go in one write at the same width, so a crash leaves the old number or
 * the new one, never a mix of both nor a stale tail. Anything else where the cursor goes (no file yet, an older build's
 * shorter number, a file edited by hand, a link, a second name of another file, a file this user may not write) is
 * replaced whole as before, by a new file renamed over it, once: a crash never leaves it empty or half-written, and a
 * link or another name is replaced, never written through. A pipe or another non-file is refused, never waited on.
 */
function writeCursor(path: string, seq: number): void {
  const line = Buffer.from(String(seq).padStart(CURSOR_BYTES - 1, "0") + "\n");
  let fd: number | undefined;
  try { if (NO_FOLLOW !== undefined) fd = openSync(path, constants.O_WRONLY | NO_FOLLOW); } catch (error) {
    // Not there, a link (`O_NOFOLLOW`), or a file this user may not write (another user's, or made read-only): made
    // new below, as before, when the folder takes it.
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== "ENOENT" && code !== "ELOOP" && code !== "EACCES" && code !== "EPERM") throw error;
  }
  if (fd !== undefined) {
    try {
      const stat = fstatSync(fd);
      if (!stat.isFile()) throw new CliError("bad_request", `${path} is not a file: name a file`);
      // One name only: a hard link is a second name of another file (`O_NOFOLLOW` stops symlinks alone), which an
      // in-place write would change; the rename gives the cursor its own file and leaves the other one as it was.
      if (stat.size === CURSOR_BYTES && stat.nlink === 1) {
        for (let at = 0; at < line.length;) at += writeSync(fd, line, at, line.length - at, at);
        return;
      }
    } finally {
      closeSync(fd);
    }
  }
  // A new file each time (`wx`): a link left where the temporary file goes is removed, never written through.
  rmSync(path + ".tmp", { force: true });
  writeFileSync(path + ".tmp", line, { mode: 0o600, flag: "wx" });
  renameSync(path + ".tmp", path);
}

/**
 * `<cursor>.exec`: the event whose --exec ran while the webhook still held it when the listen stopped, the cursor before
 * it. The next start hands it again for the webhook, and does not run --exec on it a second time. Read only while it is
 * past the cursor's number (an old one is removed); a file that holds no number is taken as none. The cursor file
 * itself is unchanged: an older ghostly reads it as before, and only runs that one hook again.
 */
function readExecMark(cursor: string): number | undefined {
  const path = cursor + ".exec";
  let mark: number | undefined, kept: number | undefined;
  try { mark = readCursor(path); kept = readCursor(cursor); } catch { return undefined; }
  if (mark === undefined || mark > (kept ?? -1)) return mark;
  try { rmSync(path, { force: true }); } catch { /* past the cursor: never read again */ }
  return undefined;
}

/**
 * `--type`: one type (`message.received`, exactly: `group.message` is not its `group.message.edited`), or a family, a
 * word with no "." (`message`, `chat`) or one ending in "." or "*" (`group.typing.`). Before, a family needed its "." and
 * `--type chat` let nothing through. A family is whole words: `message` is not `messages.x`.
 */
export function matches(event: GhostlyEvent, types: readonly string[]): boolean {
  if (!types.length) return true;
  return types.some((type) => {
    if (type === "*") return true;
    const family = /[.*]$/.test(type) ? type.replace(/\.?\*$/, "").replace(/\.$/, "") : type.includes(".") ? null : type;
    return event.type === type || (family !== null && event.type.startsWith(family + "."));
  });
}

/**
 * Every event type a daemon of this version emits (events.ts, appEvents.ts, holds.ts, identities.ts, calls/manager.ts, calls/groupManager.ts,
 * main.ts) and `--turns`' own. A test reads them back from the source: a type added there and not here fails it.
 */
export const EVENT_TYPES: readonly string[] = [
  "agent.turn",
  "app.closed", "app.message", "app.opened",
  "button.pressed",
  "call.connected", "call.ended", "call.incoming", "call.outgoing", "call.resumed", "call.stalled",
  "chat.announced", "chat.connection", "chat.created", "chat.held", "chat.joined", "chat.notice", "chat.pairing", "chat.pinned", "chat.released", "chat.removed", "chat.renamed", "chat.status",
  "companion.connected", "companion.disabled", "companion.disconnected", "companion.enabled", "companion.revoked", "companion.synced",
  "daemon.started",
  "escrow.cancelled", "escrow.cosign_requested", "escrow.disputed", "escrow.funded", "escrow.joined", "escrow.proposed", "escrow.settled",
  "events.gap",
  "file.done", "file.failed", "file.offered", "file.stage",
  "group.call.connected", "group.call.ended", "group.call.joined", "group.call.left", "group.call.member.connected",
  "group.created", "group.deleted", "group.event", "group.members", "group.mentioned", "group.message", "group.message.edited", "group.pinned", "group.reaction",
  "group.removed", "group.sent", "group.status", "group.typing.started", "group.typing.stopped",
  "identity.approval", "identity.progress", "identity.received", "identity.status",
  "message.deleted", "message.delivery", "message.edited", "message.reaction", "message.received", "message.sent",
  "payment.created", "payment.updated",
  "typing.started", "typing.stopped",
];

/** The families, the first word of each type: what a `--type` must start with. */
export const EVENT_FAMILIES: readonly string[] = [...new Set(EVENT_TYPES.map((type) => type.split(".")[0]))];

/**
 * Checks each `--type` before anything starts. Before, `--type bogus` (or a typo such as `message.recieved`) was taken
 * and the listener stayed silent for good. A first word that is no family is a usage error naming them; a type, or a
 * family below the first word, that no event has is said on stderr (`warn`) and kept: a newer daemon may emit it.
 */
export function checkTypes(types: readonly string[], warn: (line: string) => void): void {
  for (const type of types) {
    if (type === "*") continue;
    const family = type.split(/[.*]/)[0];
    if (!EVENT_FAMILIES.includes(family)) throw new CliError("usage", `No event is of type ${type}: --type takes a type, or a family (${EVENT_FAMILIES.join(", ")})`);
    // Turns are made from the events --type keeps, and --turns is refused beside it: a --type that keeps only
    // agent.turn kept nothing, and the listener stayed silent for good without a word.
    const known = EVENT_TYPES.filter((each) => matches({ seq: 0, id: "", type: each, at: 0 }, [type]));
    if (known.length === 1 && known[0] === "agent.turn") throw new CliError("usage", `No event is of type ${type} without --turns: ghostly listen --turns gives agent.turn events, in the place of --type`);
    if (!EVENT_TYPES.some((known) => matches({ seq: 0, id: "", type: known, at: 0 }, [type]))) warn(`ghostly: no event is of type ${type}; the ${family} family has ${EVENT_TYPES.filter((known) => known.startsWith(family + ".")).join(", ")}`);
  }
}

/** The environment a hook runs in: this one's, less `SECRET_ENV` (a hook, and what it runs, never needs them). */
export function hookEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return childEnv(env);
}

/** How a hook ended: its exit code, or the signal that killed it (`code` null then). */
interface HookEnd { code: number | null; signal: NodeJS.Signals | null }

/** How long a hook's stdout is still waited for once the hook exited: a process it left running may hold it open. */
const HOOK_OUTPUT_GRACE_MS = 1000;
/** How long a hook runs before stderr says, once, that the events after it wait for it. */
export const EXEC_SLOW_MS = 60_000;
/** A stop gives a running hook this long to end on its own, then as long again after SIGTERM before SIGKILL. */
export const EXEC_STOP_MS = 5_000;

/** A hook at work: how it ended, and a signal sent to it and what it started. */
interface Hook { event: GhostlyEvent; ended: Promise<HookEnd>; signal(name: NodeJS.Signals): void; stopped?: boolean }

/**
 * Runs `command` through the shell with the event on stdin (never in its arguments).
 * `toStderr` (with `--print`, whose stdout is the JSON stream): the hook's stdout is streamed to listen's stderr, so a
 * hook that echoes never puts a line that is not an event into the stream. Piped as it comes, never held in memory.
 */
function runExec(command: string, event: GhostlyEvent, toStderr: boolean, profile?: ListenOptions["profile"]): Hook {
  // Its own process group (not on Windows, where that opens a console), so a stop ends the hook and what it started.
  const group = process.platform !== "win32";
  const child = spawn(command, {
    shell: true,
    detached: group,
    stdio: ["pipe", toStderr ? "pipe" : "inherit", "inherit"],
    env: { ...hookEnv(process.env), ...(profile ? { GHOSTLY_HOME: profile.home, GHOSTLY_PROFILE: profile.name } : {}), GHOSTLY_EVENT_TYPE: event.type, GHOSTLY_EVENT_ID: event.id, GHOSTLY_EVENT_SEQ: String(event.seq) },
  });
  const signal = (name: NodeJS.Signals) => {
    try { if (group && child.pid) process.kill(-child.pid, name); else child.kill(name); } catch { /* gone already */ }
  };
  // A listen that leaves anyway (a second signal, a stop past its bound, a cursor it cannot write) takes its hook with
  // it. Before, the hook ran on as an orphan, and the restarted listen ran the same event's hook again alongside it.
  const orphaned = () => signal("SIGKILL");
  process.on("exit", orphaned);
  const ended = new Promise<HookEnd>((resolve) => {
    let done = false;
    const finish = (end: HookEnd) => { if (!done) { done = true; resolve(end); } };
    child.on("error", () => finish({ code: 127, signal: null }));
    // `exit`, not `close`: a process the hook left running (`… &`) may hold its stdout for long; the hook is done when
    // it exits. Its output is still waited for a moment, so the stderr note comes after it; whatever comes later is
    // still streamed.
    child.on("exit", (code, name) => {
      const end = { code, signal: name };
      const output = child.stdout;
      if (!output || output.readableEnded || output.destroyed) return finish(end);
      const timer = setTimeout(() => finish(end), HOOK_OUTPUT_GRACE_MS);
      output.once("close", () => { clearTimeout(timer); finish(end); });
    });
  }).finally(() => process.off("exit", orphaned));
  child.stdout?.pipe(process.stderr, { end: false });
  child.stdin?.on("error", () => {});
  child.stdin?.end(JSON.stringify(event) + "\n");
  return { event, ended, signal };
}

/** The longest wait between two tries of a webhook that is not answering. */
const RETRY_MAX_MS = 60_000;

/**
 * The TLS error a failed post met, as Node names it (`DEPTH_ZERO_SELF_SIGNED_CERT`, `ERR_SSL_WRONG_VERSION_NUMBER` for
 * https:// to a plain http server), or null for any other failure.
 */
function tlsFailure(error: unknown): string | null {
  const code = (error as { cause?: { code?: unknown } } | null)?.cause?.code;
  return typeof code === "string" && /^ERR_(SSL|TLS)_|CERT|SELF_SIGNED|UNABLE_TO_/.test(code) ? code : null;
}

/**
 * Posts one event; resolves true once the bridge took it, or the status it refused it with (a 4xx or a redirect, posted
 * once: before, three times with backoff, three refusals in the bridge's log for an event stderr said was not tried again).
 * A bridge that is not there (refused connection, timeout, 5xx, 408, 429) has not handled the event: it is tried again,
 * waiting up to a minute between tries, for as long as it takes, so the cursor never moves past it. Before, three tries
 * in 3.5 s and the cursor moved on: a bridge restarting for longer lost every event of the time it was down, for good.
 */
async function post(url: URL, event: GhostlyEvent, retryMs: number): Promise<true | number> {
  let wait = retryMs, holding = false;
  for (let attempt = 0; ; attempt++) {
    let down = true, status = 0, tls: string | null = null;
    try {
      // A redirect is not followed: it would post the event to wherever it points, off this machine too. stderr names the
      // bridge by its origin only: its token is in the path or query (no user:password@, `checkWebhook`).
      const response = await fetch(url, { method: "POST", redirect: "manual", headers: { "content-type": "application/json", "x-ghostly-event": event.type, "x-ghostly-seq": String(event.seq) }, body: JSON.stringify(event), signal: AbortSignal.timeout(10_000) });
      void response.body?.cancel().catch(() => {});
      if (response.ok) {
        if (holding) process.stderr.write(`ghostly: the webhook at ${url.origin} answers again: event ${event.seq} taken\n`);
        return true;
      }
      status = response.status;
      down = status >= 500 || status === 408 || status === 429;
    } catch (error) {
      // Not there: tried again. A TLS failure answers each try and fails the same way; it is held too (the cursor stays
      // before the event, so a listen restarted with the way out below delivers it), but said for what it is. Before, it
      // was "not answering", and waiting changed nothing.
      tls = tlsFailure(error);
    }
    if (!down) return status;
    if (down && attempt >= 2 && !holding) {
      holding = true;
      process.stderr.write(tls
        ? `ghostly: the webhook at ${url.origin} failed TLS (${tls}): holding event ${event.seq} (${event.type}) until it passes; on this machine give it as http://, or restart listen with NODE_EXTRA_CA_CERTS set to the file of the certificate that signed the bridge's\n`
        : `ghostly: the webhook at ${url.origin} is not answering: holding event ${event.seq} (${event.type}) until it does\n`);
    }
    await new Promise((resolve) => setTimeout(resolve, wait));
    wait = Math.min(wait * 2, RETRY_MAX_MS);
  }
}

/**
 * `allows`, asked again while a contact lookup fails, waiting as a webhook not answering is waited for (doubled up to a
 * minute), with the cursor before the event and the events after it waiting behind it; said once on stderr. Undefined
 * once `stopped`: the event is handed again at the next start. Before, a failed lookup read as "not on --from", and the
 * cursor moved past an allowed contact's event with nothing said.
 */
async function allowedOrHeld(allow: Allowlist, event: GhostlyEvent, retryMs: number, stopped: () => boolean): Promise<boolean | undefined> {
  let wait = retryMs;
  for (let attempt = 0; ; attempt++) {
    try { return await allow.allows(event); } catch (error) {
      if (attempt === 0) process.stderr.write(`ghostly: could not look up the contact of chat ${String(event.chat)} for --from (${error instanceof Error ? error.message : String(error)}): holding event ${event.seq} (${event.type}) until it answers\n`);
    }
    if (stopped()) return undefined;
    await new Promise((resolve) => setTimeout(resolve, wait));
    if (stopped()) return undefined;
    wait = Math.min(wait * 2, RETRY_MAX_MS);
  }
}

/** Events given to a handler and not handled yet: what `listen` holds in memory. */
export interface EventHandler {
  (event: GhostlyEvent): void;
  /** How many events are given and not handled yet. */
  behind(): number;
  /** Resolves when every event given is handled. */
  idle(): Promise<void>;
  /**
   * Takes no more events and resolves once no hook runs: one at work gets `EXEC_STOP_MS` to end on its own (the cursor
   * then moves past its event), else it and what it started are sent SIGTERM, then SIGKILL, and the cursor stays before
   * its event, handed again at the next start (without a cursor, stderr says how to get it: `--since`). Before, a stop
   * left the hook running on its own, and the restarted listen ran that event's hook a second time alongside it.
   */
  stop(): Promise<void>;
}

/**
 * A handler that takes events in order, one at a time. A step that throws (the output closed, the cursor's disk) is
 * said on stderr and passed: the cursor moves on and the next event is handled. A failed `--from` lookup is not: its
 * event is held until one answers (`allowedOrHeld`).
 */
export function eventHandler(options: ListenOptions): EventHandler {
  const webhook = options.webhook ? checkWebhook(options.webhook) : null;
  let chain = Promise.resolve();
  let behind = 0;
  let stopped = false;
  /** The hook at work, if any. */
  let running: Hook | null = null;
  const slowMs = options.execSlowMs ?? EXEC_SLOW_MS, stopMs = options.stopMs ?? EXEC_STOP_MS;
  /** The last event the cursor says, and the last one `--type` dropped while others were still being handled. */
  let kept = -1, dropped = -1;
  /** When the cursor was last written, and the write past dropped events that waits for `CURSOR_WRITE_MS`. */
  let wroteAt = 0, later: ReturnType<typeof setTimeout> | undefined;
  /** The event `<cursor>.exec` names (`readExecMark`), whose --exec is not run again; the event the webhook holds after its --exec ran. */
  let ran = options.cursor ? readExecMark(options.cursor) : undefined, unposted: GhostlyEvent | null = null;
  const keep = (seq: number) => {
    // Typing and app frames carry the last journaled event's number: each one wrote that same number again.
    if (!options.cursor || seq === kept) return;
    try { writeCursor(options.cursor, seq); } catch (error) { throw new CursorError(error); }
    kept = Math.max(kept, seq);
    wroteAt = Date.now();
    if (ran !== undefined && seq >= ran) {
      ran = undefined;
      try { rmSync(options.cursor + ".exec", { force: true }); } catch { /* behind the cursor now: never read again */ }
    }
  };
  /**
   * The cursor past events dropped meanwhile, once nothing before them is left to handle; at most once per
   * `CURSOR_WRITE_MS` (`now`: at once, a stop's). Before, each dropped event wrote it: a busy group not on --group, or a
   * contact's app frames, cost a file write and rename (0.2 ms of a blocked loop) per event. One lost to a crash in
   * between is dropped again at the next start.
   */
  const keepDropped = (now = false) => {
    // Once stopped, never past an event whose hook the stop ended.
    if (stopped || behind > 0 || dropped <= kept) return;
    const wait = wroteAt + CURSOR_WRITE_MS - Date.now();
    if (!now && wait > 0) { later ??= setTimeout(() => { later = undefined; keepDropped(); }, wait); return; }
    clearTimeout(later);
    later = undefined;
    try { keep(dropped); } catch (failed) {
      if (!(failed instanceof CursorError) || !options.cursorFailed) return;
      stopped = true;
      options.cursorFailed(failed.error);
    }
  };
  const handle = (event: GhostlyEvent) => {
    const seq = event.seq, type = event.type;
    if (stopped) return;
    // A type it was not asked for is dropped as it comes: not held behind a webhook or an --exec still at work, not
    // counted toward MAX_BEHIND, not kept. An app's frames at 48 a second, each 32 KiB, filled the bound in 21 s behind
    // a bridge that was down, ~32 MiB held to be dropped, and the feed paused with the one wanted event pending
    // (agents#1597). The cursor passes it once the events before it are handled.
    // `events.gap` passes every `--type` and `--turns`, as it passes the allowlist: a bot on `message.received` is told
    // that messages were lost across a crash or a trim. Before, it was dropped and the cursor moved past it.
    const gap = type === "events.gap";
    // What the allowlist or --turns surely drops goes the same way: a group not on --group, a chat not on --from (but one whose
    // contact key is still to be asked: asked now, so its later events are decided as they come), what is no turn.
    // Counted, a busy group it was never asked for filled the bound behind a slow hook, paused the feed, and could push
    // an allowed chat's event out of the daemon's journal.
    const turnOf = (e: GhostlyEvent) => toTurn(e) ?? toEscrowTurn(e);
    const passes = gap || (matches(event, options.types) && !(options.turns && !turnOf(event)) && options.allow?.decide(event) !== false);
    if (!passes) { dropped = Math.max(dropped, seq); keepDropped(); return; }
    behind++;
    chain = chain.then(async () => {
      if (stopped) return;
      const skip = () => keep(event.seq);
      const allowed = options.allow ? await allowedOrHeld(options.allow, event, options.retryMs ?? 500, () => stopped) : true;
      if (allowed === undefined) return;
      if (!allowed) return skip();
      // What --turns drops is dropped before the translation: a contact's edits and a group's messages that name nobody
      // went through the model one by one, 16 KiB each, every turn behind them waiting, to be thrown away.
      if (options.turns && !gap && !turnOf(event)) return skip();
      if (options.translate) event = await options.translate(event);
      if (options.turns && !gap) event = turnOf(event)!;
      const full = options.print && options.write(jsonOut(event)) === false;
      // Its hook ran before a stop that found the webhook holding it: the webhook only.
      if (options.exec && event.seq === ran) process.stderr.write(`ghostly: --exec ran on event ${event.seq} (${event.type}) before listen stopped: not run again\n`);
      else if (options.exec) {
        const hook = running = runExec(options.exec, event, options.print, options.profile);
        // Once, as the webhook's "not answering": a hook that never ends held every later event without a word.
        const slow = setTimeout(() => process.stderr.write(`ghostly: --exec still runs on event ${hook.event.seq} (${hook.event.type}) after ${Math.round(slowMs / 1000)} s: the events after it wait for it\n`), slowMs);
        const { code, signal } = await hook.ended.finally(() => { clearTimeout(slow); running = null; });
        // Ended by the stop: the cursor stays before the event.
        if (hook.stopped) return;
        // A hook killed by a signal (the OOM killer, a timeout wrapper) is said as such, not as an exit 1.
        if (signal) process.stderr.write(`ghostly: --exec was killed by ${signal} on event ${event.seq} (${event.type})\n`);
        else if (code !== 0) process.stderr.write(`ghostly: --exec exited ${code ?? 1} on event ${event.seq} (${event.type})\n`);
      }
      // A refusal passes the event for good: said with what the bridge answered, so a wrong path (404) or a missing
      // token (401) is seen in the log, not only as messages that never came.
      if (options.exec && webhook) unposted = event;
      const answered = webhook ? await post(webhook, event, options.retryMs ?? 500) : true;
      unposted = null;
      if (webhook && answered !== true) process.stderr.write(`ghostly: the webhook at ${webhook.origin} answered ${answered}: event ${event.seq} (${event.type}) passed, not taken (a 4xx or a redirect is not tried again)\n`);
      // An output whose reader stopped holds the next event here, not one more line in its buffer per event.
      if (full) await options.drained?.();
      // A failed hook (an --exec exiting non-zero, an event the webhook refused) still moves the cursor: one poisonous
      // event must not stop the stream. The failure is on stderr. A webhook not answering never gets here (`post`).
      keep(event.seq);
    }).catch((error: unknown) => {
      try {
        if (!(error instanceof CursorError)) {
          process.stderr.write(`ghostly: event ${seq} (${type}) failed: ${error instanceof Error ? error.message : String(error)}\n`);
          keep(seq);
        } else throw error;
      } catch (failed) {
        if (!(failed instanceof CursorError) || !options.cursorFailed) return; // the next event moves the cursor
        stopped = true;
        options.cursorFailed(failed.error);
      }
    }).finally(() => { behind--; keepDropped(); });
  };
  const within = (promise: Promise<unknown>, ms: number) => Promise.race([promise.then(() => true), new Promise<boolean>((resolve) => setTimeout(() => resolve(false), ms).unref())]);
  /**
   * A stop while the webhook holds an event whose --exec ran: the cursor stays before it, and `<cursor>.exec` says its
   * hook ran, so the next start posts it and does not run --exec on it again. Before, nothing was said, and each
   * restart ran the hook on that event once more while the webhook was down.
   */
  const held = () => {
    const event = unposted;
    if (!event || !webhook) return;
    const { seq, type } = event;
    let marked = false;
    if (options.cursor) try { writeCursor(options.cursor + ".exec", seq); ran = seq; marked = true; } catch { /* said below */ }
    process.stderr.write(`ghostly: stopped while the webhook at ${webhook.origin} held event ${seq} (${type}) after --exec ran on it: `
      + (marked ? "the next start posts it, and does not run --exec on it again\n"
        : options.cursor ? `the next start posts it, and runs --exec on it again (${options.cursor}.exec could not be written)\n`
          : `with no --cursor it is not handed again (start with --since ${seq - 1} to post it, which runs --exec on it again)\n`));
  };
  const stop = async () => {
    keepDropped(true);
    stopped = true;
    const hook = running;
    if (!hook) return held();
    if (await within(hook.ended, stopMs)) {
      // It ended on its own: its event's cursor is written in a moment (not waited for past the bound: a webhook down).
      await within(chain, stopMs);
      return held();
    }
    hook.stopped = true;
    // Only a cursor keeps where it stopped: without one the next start begins at the journal's end, and the event is
    // reached again only from the place before it.
    const { seq, type } = hook.event;
    process.stderr.write(options.cursor
      ? `ghostly: stopped while --exec ran on event ${seq} (${type}): ended it, and the event is handed again at the next start\n`
      : `ghostly: stopped while --exec ran on event ${seq} (${type}): ended it; with no --cursor it is not handed again (start with --since ${seq - 1} to run it again)\n`);
    hook.signal("SIGTERM");
    if (!(await within(hook.ended, stopMs))) { hook.signal("SIGKILL"); await hook.ended; }
  };
  return Object.assign(handle, { behind: () => behind, idle: () => chain, stop });
}

/** The least time between two cursor writes past events a listener drops (`keepDropped`). */
export const CURSOR_WRITE_MS = 100;

/** Events a listener takes ahead of its output and hooks before it stops taking more (a few MB at most). */
export const MAX_BEHIND = 1_000;

/**
 * Bounds what a listener holds when its output or hooks fall behind (a stdout reader that hung, a slow --exec): past
 * `MAX_BEHIND` events not handled it stops taking events (`pause`: the subscription stops reading) and drops what still
 * arrives; once every event taken is handled, `resume` opens it again after the last one taken. The daemon's journal
 * keeps what came meanwhile (and says `events.gap` past what it keeps), so a consumer that hangs for a day does not
 * grow the listener by the day's traffic.
 */
export class Feed {
  private held = false;

  /** `since`: the last event taken (or, before one, the daemon's last seq when it subscribed), where a new subscription starts. */
  constructor(private readonly handle: EventHandler, public since: number | undefined, private readonly pause: () => void, private readonly resume: (since: number | undefined) => void) {}

  get paused(): boolean { return this.held; }

  readonly take = (event: GhostlyEvent): void => {
    if (this.held) return;
    this.since = event.seq;
    this.handle(event);
    if (this.handle.behind() < MAX_BEHIND) return;
    this.held = true;
    this.pause();
    void this.handle.idle().then(() => { this.held = false; this.resume(this.since); });
  };
}

/** How long a feed that fell behind keeps its connection to the daemon open, unread, while its hooks take no event (`followDaemon`). */
export const PAUSE_HOLD_MS = 60_000;

/**
 * Follows a daemon's events into `handle` until `close`; a daemon that restarts is picked up again after the last event
 * seen. A feed that falls behind stops reading the connection, not closes it: what the daemon sent meanwhile (a replay
 * written whole) is read on resume, so a catch-up reads the journal once, not once per pause. A connection the daemon
 * ended meanwhile (past what it lets a client leave unread) is opened again after the last event taken.
 * A feed whose hooks take no event for `holdMs` (`PAUSE_HOLD_MS`: a hook that hung) ends the connection, as a full one
 * does, so the daemon does not keep a replay and what came live for it while it hangs; resume opens it again after the
 * last event taken.
 * `subscribed`: the first subscription's answer (a journal that cannot be replayed rejects it).
 * `profile`: a daemon gone longer than a restart takes (`daemon stop`) is said once on stderr, and so is the one that
 * answers again: the listen waits for it, it does not go silent.
 */
export function followDaemon(address: DaemonAddress, client: DaemonClient, handle: EventHandler, since: number | undefined, holdMs = PAUSE_HOLD_MS, profile?: string): { subscribed: Promise<unknown>; close(): void } {
  let current: DaemonClient | null = client, missedSince = 0, missing = false;
  let holding: ReturnType<typeof setTimeout> | undefined;
  const reconnect = (wait: number) => void (async () => {
    while (!current && !feed.paused) {
      await new Promise((resolve) => setTimeout(resolve, wait));
      wait = 1000;
      if (current || feed.paused) return;
      const next = await connectDaemon(address, 1000);
      if (next) {
        missedSince = 0;
        if (missing) { missing = false; process.stderr.write(`ghostly: the daemon of profile ${profile} answers again\n`); }
        current = next;
        await follow(next).catch(() => { if (current === next) current = null; });
      } else if (profile === undefined) continue;
      else if (!missedSince) missedSince = Date.now();
      else if (!missing && Date.now() - missedSince >= 3000) {
        missing = true;
        process.stderr.write(`ghostly: the daemon of profile ${profile} stopped; waiting for it to start again (ghostly daemon --detach)\n`);
      }
    }
  })();
  // A hook still taking events (a slow --exec) keeps the connection; one that took none for `holdMs` lets it go.
  const hold = (behind: number) => {
    holding = setTimeout(() => {
      if (handle.behind() < behind) return hold(handle.behind());
      const c = current; current = null; c?.destroy();
    }, holdMs);
  };
  const feed = new Feed(handle, since, () => {
    current?.pause();
    hold(handle.behind());
  }, () => {
    clearTimeout(holding);
    if (current) current.resume(); else reconnect(0);
  });
  // A feed that took no event yet goes on after the last seq the daemon had when it subscribed: one that restarts
  // otherwise subscribes it from its own now, past what it journaled before the reconnect (its daemon.started). So does
  // one started past the daemon's last event (a cursor from a backup, `startAt`): it waited at the cursor's number, and
  // the daemon replays nothing up to it. Not once it took an event since: that is where it is.
  const follow = (c: DaemonClient) => {
    const asked = feed.since;
    return c.subscribe(asked, feed.take, () => {
      if (current !== c) return;
      current = null;
      reconnect(1000);
    }).then((answer) => {
      if (typeof answer?.lastSeq === "number" && feed.since === asked && (asked === undefined || asked > answer.lastSeq)) feed.since = answer.lastSeq;
      return answer;
    });
  };
  return { subscribed: follow(client), close: () => { clearTimeout(holding); current?.close(); } };
}
