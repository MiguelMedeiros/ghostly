import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { connect } from "node:net";
import { closeSync, existsSync, fstatSync, openSync, readFileSync, readSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, sep } from "node:path";
import packageJson from "../package.json" with { type: "json" };
import { checkSettingKey, checkSettingValue, GLOBAL_OPTIONS, globalOption, liftGlobals, nearest, parseArgs, shownWord, unknownGlobalOption, type OptionSpec, type Parsed } from "./args";
import { connectDaemon, DaemonClient, endedUnanswered, endedUnsent, isNotTheDaemon, notTheDaemon } from "./client";
import { childEnv, dropSecretEnv } from "./childEnv";
import { COMMANDS, idSlot, noMoreThan, numberSlot, positionals, takesText, TEXT_COMMANDS } from "./commands";
import { callRef } from "./commands/calls";
import { fileHere, here, inRange,INPUT_BYTES, listAtMost, localStat, noteTerminalRead, readInput, since as sinceOf, STDIN_TOO_BIG, timeout, translate } from "./commands/shared";
import { ENGINE_METHODS, ENGINE_PARAMS, ENGINE_READS, READ_PARAMS, SECRET_RESULTS, engineParamsProblem, engineTakesLine, hideSecretFields } from "./engineMethods";
import { asCliError, CliError, type ErrorCode, EXIT, localFileError, secretFileError, SINGLE_DEVICE } from "./errors";
import type { GhostlyEvent } from "./events";
import type { Host } from "./host";
import { identityWaitLines } from "./identityWait";
import { jsonOut } from "./jsonOut";
import { ownProfile } from "./privateFolder";
import { shellWord } from "./shellWord";
import { dhtOnlyChat, dhtOnlyNotice, waitNotice, waitsFor, type WaitNotice } from "./waitNotice";
import type { RuntimeOptions } from "./runtime/engine";
import { allowlist, checkCursor, checkTypes, checkWebhook, eventHandler, Feed, followDaemon, PAUSE_HOLD_MS, startAt } from "./listen";
import { format } from "node:util";
import { completeWithPipedEvidence, credentialFromStdin, evidenceFromStdin, identityFields, identitySecretFields, secretsFromStdin, secretValuesWarning, settingValue, textFromStdin } from "./secretInput";
import type { Translator } from "./translate";
import {
  checkProfileName, checkShownNameOption, createProfile, currentProfile, currentProfileOrNone, DEFAULT_PROFILE, ghostlyHome, listProfiles, lockOwner, noProfile, profileExists, profilePaths, selectProfile,
  claimForDaemon, daemonClaim, startingDaemon,
  type ProfilePaths,
} from "./profiles";

const VERSION = packageJson.version;

/**
 * The engine's modules (the API, the host, the backup, the buttons) are loaded only where a command needs them here: a
 * command a running daemon answers loads none of them, and starts about as fast as Node does. Statically imported, they
 * cost every command ~100 ms before its socket was opened.
 */
const engineApi = () => import("./api");
const engineHost = () => import("./host");

/**
 * `--translate <lang>`'s translator, or null (not asked; or the runtime is not there, said on stderr). Loaded only when
 * asked: the app's message parser it reads costs every other command nothing.
 */
async function translatorFor(value: unknown, home: string): Promise<Translator | null> {
  if (value === undefined) return null;
  const { loadDetector, openTranslator, translateTarget } = await import("./translate");
  const to = translateTarget(value)!;
  return openTranslator({ home, to, detect: await loadDetector(), warn: (line) => process.stderr.write(line + "\n") });
}

interface Globals { home: string; profile: string; paths: ProfilePaths; pretty: boolean }

let pretty = false;
function print(value: unknown): void {
  process.stdout.write(jsonOut(value, pretty ? 2 : undefined) + "\n");
}

/**
 * Where `run` writes a failure: stdout, unless stdout is the call's audio (`call pipe`). There the error was played as
 * a click (`call pipe | aplay …`) and the terminal said nothing.
 */
let failures: NodeJS.WriteStream = process.stdout;

/** Done, with something to know (a voice note sent without its waveform): said on stderr, the JSON stays the answer. */
function printAnswer(result: Record<string, unknown>): void {
  if (typeof result?.warning === "string") {
    process.stderr.write(`ghostly: ${result.warning}\n`);
    delete result.warning;
  }
  print(result);
}

/** `ownProfile`: the command names its profile, or none (`profile create`, `use`): a bad `<home>/current` is not read. */
function globals(parsed: Parsed, { ownProfile = false } = {}): Globals {
  const home = ghostlyHome(parsed.options.home as string | undefined);
  const option = parsed.options.profile as string | undefined;
  const profile = ownProfile ? currentProfileOrNone(home, option) ?? DEFAULT_PROFILE : currentProfile(home, option);
  return { home, profile, paths: profilePaths(home, profile), pretty: parsed.options.pretty === true };
}

/** The profile must exist; `default` is made on first use, any other with `profile create`. */
function requireProfile(g: Globals): void {
  if (profileExists(g.home, g.profile)) return;
  if (g.profile === DEFAULT_PROFILE) { createProfile(g.home, g.profile); return; }
  throw noProfile(g.profile);
}

/** For a command that only reads: a mistyped profile is named as one, and `default` is not made by asking about it. */
function knownProfile(g: Globals): void {
  if (g.profile !== DEFAULT_PROFILE && !profileExists(g.home, g.profile)) throw noProfile(g.profile);
}

/**
 * A way to call the API: the daemon's socket when one runs the profile, else the profile in this process. `abort` is
 * Ctrl-C's way out: the daemon's connection dropped at once, a one-shot's profile closed (its lock released).
 */
interface Session { mode: "daemon" | "one-shot"; call(method: string, params?: unknown): Promise<unknown>; close(): Promise<void>; abort(): Promise<void> }

/** `1.2.3`, with an optional `v`, an optional `-beta.1` prerelease and an optional `+build` that never orders. */
const RELEASE = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/;

/** Semver order: negative when `a` is the older release, positive when it is the newer, 0 the same; null when either is not one. */
export function compareReleases(a: string, b: string): number | null {
  const left = RELEASE.exec(a.trim()), right = RELEASE.exec(b.trim());
  if (!left || !right) return null;
  for (let i = 1; i <= 3; i++) {
    const order = Number(left[i]) - Number(right[i]);
    if (order !== 0) return order;
  }
  // A prerelease is older than its release; two of one release go field by field, numbers by value and before words.
  if (left[4] === undefined || right[4] === undefined) return (left[4] === undefined ? 1 : 0) - (right[4] === undefined ? 1 : 0);
  const l = left[4].split("."), r = right[4].split(".");
  for (let i = 0; i < Math.min(l.length, r.length); i++) {
    if (l[i] === r[i]) continue;
    const ln = /^\d+$/.test(l[i]), rn = /^\d+$/.test(r[i]);
    if (ln && rn) return Number(l[i]) - Number(r[i]);
    if (ln !== rn) return ln ? -1 : 1;
    return l[i] < r[i] ? -1 : 1;
  }
  return l.length - r.length;
}

/**
 * Said on stderr when the daemon runs another release than this command. An older daemon started before an upgrade:
 * `daemon restart` runs this release. A newer one means this command is the old one (a second install, a project's
 * pinned copy): a restart from it would start the older release, so it is told to upgrade instead.
 */
export function versionWarning(daemon: unknown, cli: string): string | null {
  if (typeof daemon !== "string" || daemon === cli) return null;
  const order = compareReleases(daemon, cli);
  if (order === 0) return null;
  const both = `ghostly: the daemon runs ${daemon} and this command is ${cli}`;
  if (order === null) return `${both}: \`ghostly daemon restart\` runs this command's release`;
  if (order > 0) return `${both}, older than the daemon: upgrade the CLI (\`npm install -g @ghostlytools/cli\`)`;
  return `${both}: \`ghostly daemon restart\` runs the new code`;
}

/** Said on stderr when `daemon restart` stopped a newer release than the one it started (an older CLI ran it). */
export function restartWarning(before: unknown, version: string): string | null {
  if (typeof before !== "string" || !((compareReleases(before, version) ?? 0) > 0)) return null;
  return `ghostly: the daemon ran ${before} and this restart started ${version}, an older release: upgrade the CLI (\`npm install -g @ghostlytools/cli\`) and run \`ghostly daemon restart\` again to go back`;
}

/**
 * Never fails, and has no deadline of its own: a daemon that does not answer is the command's own call to find out,
 * at the command's deadline, which closes the connection and ends this check with it. A deadline here ended every
 * command on a wedged daemon at 15 s with `unavailable` ("The daemon went away"), whatever its own `--timeout` said.
 * A command with no deadline of its own waits for this check instead (15 s, session()), before it is sent.
 *
 * The version comes with the hello's answer. Only a daemon whose answer does not say it (a release before it did) is
 * asked `status`, which builds every chat's and group's view on its thread: ahead of every command, that was ~11 ms of
 * it at 500 chats and ~38 ms at 2,000, and a send waited for it.
 */
async function warnVersion(client: DaemonClient): Promise<void> {
  let version: unknown;
  try { version = await client.version(); } catch { return; }
  if (version === undefined) version = (await client.call("status").catch(() => null) as { version?: unknown } | null)?.version;
  const warning = versionWarning(version, VERSION);
  if (warning) process.stderr.write(warning + "\n");
}

/** Whether `promise` settles within `ms` (the timer keeps no process alive). */
function settlesWithin(promise: Promise<unknown>, ms: number): Promise<boolean> {
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(false), ms);
    timer.unref?.();
    const settled = () => { clearTimeout(timer); resolve(true); };
    promise.then(settled, settled);
  });
}

/**
 * A command about one 1:1 chat: a one-shot for it leaves the groups' sessions unstarted. A fresh process starts an edge
 * per group member, and their first polls spent the relays' 30 requests a minute in seconds: the chat's message then
 * waited for the next minute (60 s and more instead of 3 to 5).
 */
export function chatOnly(method: string, params: Record<string, unknown>): boolean {
  // A usage report to every 1:1 chat (`--all`) needs no group.
  if (method === "usage.send") return params.all === true;
  if (chatOrGroup(method, params)) return false;
  return method.startsWith("chat.") || chatFileOnly(method, params) || (params.chat !== undefined && params.group === undefined && !method.startsWith("group."));
}

/**
 * A 1:1 chat's file named by its id alone (`file save <file>`, `file wait`, `file accept`…): the id starts with its chat's
 * (`<chat>-in-`, `<chat>-out-`), so the call is about that chat, as with `<chat>` given, and `startNamedChats` starts it.
 * Read as about none, a one-shot started every saved chat and group: with 20 chats, 20 relay requests and 0.6-2 s more.
 */
function chatFileOnly(method: string, params: Record<string, unknown>): boolean {
  return method.startsWith("file.") && params.chat === undefined && typeof params.file === "string" && !params.file.startsWith("group-");
}

/**
 * A group's file named by its id alone (`file wait group-<id>-in-…`, `file accept`…): it comes over that group's edges
 * only, so a one-shot for it leaves the saved 1:1 chats and the other groups' edges unstarted (`deferChats`), and
 * `startNamedChats` starts the group the id names, as with the group given. Read as about none, it started every saved
 * chat and group: with 13 chats and seven groups saved, one `file wait` asked the relay about 33 keys instead of 3.
 */
export function groupFileOnly(method: string, params: Record<string, unknown>): boolean {
  return method.startsWith("file.") && params.chat === undefined && typeof params.file === "string" && params.file.startsWith("group-");
}

/** A command whose `chat` may name a group as well: a one-shot for it starts the groups' sessions. */
function chatOrGroup(method: string, params: Record<string, unknown>): boolean {
  if (method.startsWith("escrow.")) return true;
  // A status card's or a button's (WISP 405 · Status Cards), and a usage report's to a named chat.
  if (method.startsWith("task.") || method.startsWith("routine.") || method.startsWith("button.") || method === "usage.send") return true;
  // So may `message delete --everyone`'s: a group's removal goes over its members' edges, which a one-shot that left
  // the groups unstarted never opened (it waited its whole timeout, and the members kept the message).
  if (method === "chat.delete" && params.everyone === true) return true;
  // So may a group's file's `file wait`, `save --wait`, `accept` and `request` (its id starts `group-`, groupFiles.ts):
  // it comes over the group's edges only, and with the groups unstarted the wait ran out with no byte here.
  if (method.startsWith("file.") && typeof params.file === "string" && params.file.startsWith("group-")) return true;
  // And `pin`'s and `forward --to`'s: a group's pin or forwarded copy goes over the same edges (the pin never went,
  // and a forward's wait could only time out). So does `file send`'s: a group's file is announced over them (its
  // message never left the device, and the answer, exit 0, said nothing of it).
  return method === "chat.pin" || method === "chat.forward" || method === "file.send";
}

/**
 * A command that makes a new chat and needs no other: a one-shot for it leaves the saved chats and the groups unstarted.
 * Started, each saved chat put its records and its leave packet on the relays: from about ten that was the relays' 30
 * requests a minute, and the new chat's waited behind them. A new invite took 21 s instead of under one, unpublished;
 * a join waited its whole 60 s and left unpaired. A join of a saved chat starts that chat (the engine's `joinLink`).
 */
export function newChatOnly(method: string): boolean {
  return method === "invite.create" || method === "invite.join";
}

/**
 * A command about the 1:1 chat it names, or one that makes or joins a new chat (`newChatOnly`): a one-shot for it leaves
 * the other saved chats unstarted too, and starts only the chat a call names (`startNamedChats`). Started, each saved
 * chat put its records and its leave packet on the relays: with 12 invites saved one `send` took the relays' 30
 * requests a minute, and a text to a contact who is away, or the next one-shot, waited behind them. So does a command
 * whose chat may name a group (`chatOrGroup`: a bot's `task send`): the groups start for it, the other 1:1 chats do not.
 */
export function oneChatOnly(method: string, params: Record<string, unknown>): boolean {
  return newChatOnly(method) || chatFileOnly(method, params) || ((chatOnly(method, params) || chatOrGroup(method, params)) && typeof params.chat === "string");
}

/**
 * What a member says in one group, over that group's own edges: no 1:1 chat carries any of it. The admin's name,
 * picture, call node, hubs and fresh secret too (the group's metadata or a commit). Not `group.remove` (the one removed hears it
 * over the chat that invited them) nor `group.admin` (the new admin takes back the invitations still out).
 */
const GROUP_EDGES_ONLY: ReadonlySet<string> = new Set(["group.send", "group.edit", "group.react", "group.typing", "group.rename", "group.picture", "group.call", "group.hub", "group.rotate"]);

/**
 * A command that makes a new group or joins one by its link: a one-shot for it leaves the saved 1:1 chats and the saved
 * groups' edges unstarted (`deferChats`). The groups' ticks still run (not `deferGroups`): a join knocks at the link's
 * entry on them. Started, each saved chat put its records and its leave packet on the relays, and each group's edges
 * theirs: with 12 invites and seven groups saved, a `group join` asked the relay about 41 keys (6 to 9 alone) and its
 * knock, behind them, never got in, and `group create` 34 keys (none alone); with 500 chats and 50,000 messages
 * `group create` took 1.8 to 3.5 s and 280 MB instead of 0.4 to 0.6 s and 190 MB.
 */
export function newGroupOnly(method: string): boolean {
  return method === "group.create" || method === "group.join";
}

/**
 * A command about one group that goes over its edges only (`GROUP_EDGES_ONLY`): a one-shot for it leaves the saved 1:1
 * chats and the other groups' edges unstarted (`deferChats`), and starts the group's own (`startNamedChats`). Started,
 * each saved chat put its records and its leave packet on the relays: with 12 invites saved, one `group send` asked the
 * relay 32 times (3 with none), its whole minute, and a text to an away contact, or the next one-shot, waited behind
 * them. Each other group's edges did the same: with six more groups shared with one member, 31 to 47 times.
 *
 * So does `group forget`: its leave goes over the group's edges (a community's admin nobody is connected to is refused
 * either way), and what a 1:1 chat carries for it waits for that chat's next session (the leave to the admin's contact
 * chat, beside the tombstone that says it again; a decline its inviter's chat was down for, `StoredGroup.declined`).
 * It started every saved chat and group first: with 500 chats and 50,000 messages, 1.43-3.31 s and 266-282 MB.
 *
 * So do `group leave`, the same leave, and `group link`, whose entry is kept in the group's own row (a community's goes
 * over its own edges). Each started every saved chat and group, a refusal too: with 12 invites and seven groups saved,
 * 33 keys asked of the relay instead of none.
 */
export function oneGroupOnly(method: string): boolean {
  return GROUP_EDGES_ONLY.has(method) || method === "group.forget" || method === "group.leave" || method === "group.link";
}

/**
 * Reads that need nothing of a chat's history: a one-shot for one leaves every saved chat unstarted too (`deferChats`),
 * so its start reads each chat's newest row (its place in `chat list`) and no history. It read every 1:1 chat whole:
 * `profile show` took 0.8 s and 243 MB instead of 0.45 s and 162 MB with 53,800 messages in the profile, and
 * `group list` 0.89 s and 220 MB instead of 0.42 s and 154 MB with 50,000. A group's own reads need its history only,
 * which its start reads whatever this says. The wallet's reads come from its own stores (proofs, wallet history,
 * payments), none from a chat's history: `wallet list` took 1.3 s and 239 MB instead of 0.48 s and 146 MB with 50,000
 * messages; `payment list --chat` starts the chat it names. `identity providers` reads nothing of the profile, and
 * `call auto` and `group auto` with no on|off what it keeps: each took 1.6 s and 211 MB instead of 0.8 s and 152 MB
 * with 50,000. `saved list` reads each saved row by its key, a quoted original by its id and the contact's name from
 * the chat's record: 1.2 s instead of 0.7 s with 30,000 messages, nothing saved. The escrow reads (`escrow list`,
 * `escrow market list`, `escrow status` with no `--refresh`) read the escrow blocks from the store themselves, every
 * chat an unstarted one too: each chat's history was read whole at start and again for its blocks. `events` reads the
 * event journal only (`EventHub.replay`): 0.6 to 1.1 s and 213 MB instead of 0.42 s and 180 MB with 500 chats and
 * 50,000 messages.
 */
const NO_HISTORY_READS: ReadonlySet<string> = new Set([
  "status", "profile.get", "settings.get", "status.get", "companion.status", "chat.list", "group.list", "group.get", "group.history",
  "call.list", "service.list", "identity.list", "x401.credential.list", "app.served", "wallet.list", "wallet.history",
  "payment.list", "identity.providers", "saved.list", "escrow.list", "escrow.market.list", "events.replay",
]);

/**
 * Changes kept outside any chat (this profile's status, which each chat says on its next session; x401 keys and
 * credentials; a service; a draft; a served app), and `call answer` and `call flush`, which a one-shot refuses whatever
 * the chats say: a one-shot for one leaves every saved chat unstarted too. Each read every 1:1 chat whole first: with
 * 30,000 messages in the profile, about 0.95 s and 200 MB instead of 0.45 s and 140 MB. The wallet's own stores too (an
 * address, a Lightning card's name or default, a wallet removed): each started every chat, 20 relay requests and 0.35 s
 * more with 10 chats and 30,000 messages, a refusal too. A removal tells a contact of a request it closes only on a chat
 * that is open; one away hears when their chat opens. So do a wallet made, a mint added, an invoice asked for, test
 * coins, ecash taken and a payment of no chat's (`pay --chat` starts the chat it names): the wallet and its mint only,
 * nothing a chat is told. Each started every chat: with 10 saved, 32 relay requests, a refusal too. So do `call auto`
 * and `group auto` with on|off: each writes calls.json or groups.json only, and `--from` finds its chats in the chat
 * list, where an unstarted chat is too. Each read every 1:1 chat's history first: with 10 chats and 50,000 messages,
 * 0.38 s and 185 MB instead of 0.28 s and 156 MB; with 5,000, 0.30 s and 170 MB instead of 0.27 s and 155 MB.
 */
const NO_HISTORY_WRITES: ReadonlySet<string> = new Set([
  "status.set", "status.clear", "companion.off", "x401.key.new", "x401.credential.add", "x401.credential.remove", "service.add", "identity.complete", "identity.cancel",
  "app.serve", "app.unserve", "call.answer", "call.flush", "wallet.address", "lightning.rename", "lightning.default", "wallet.remove", "wallet.withdrawOnchain",
  "wallet.create", "wallet.mint.add", "wallet.receive", "wallet.faucet", "wallet.redeem", "pay", "call.auto", "group.auto",
]);

/**
 * Calls that name their thing by an id of no chat (a proof, a service, a payment, a call) and need the chats once it is
 * found (a proof is withdrawn from each; a call may ring in any): a one-shot for one leaves every saved chat and group
 * unstarted, looks the id up, and starts them only when it names something (api.ts `startOnceFound`). Each started every
 * saved chat first, then said not_found for a typo: with 20 chats, 20 relay requests and 0.4-0.7 s more. So do the
 * escrow actions that name an escrow (its contract is found in the store's escrow blocks, an unstarted chat's too): an
 * unknown id took 1.5 s and 31 relay requests with 500 chats, 0.4 s and 27 with 10. So do the group commands that talk
 * over a 1:1 chat as well as the group (not `oneGroupOnly`): their group, and the member or chat they name, are looked
 * up first. With 12 invites and 7 groups saved, a group, member or chat that was none, an accept of a group this
 * profile is in, or an invitation over a chat nobody joined, each asked the relay 34 times (33 keys) to be refused.
 */
const LOOKED_UP_FIRST: ReadonlySet<string> = new Set([
  "identity.remove", "service.enable", "service.remove", "payment.reclaim", "call.hangup",
  "escrow.fund", "escrow.release", "escrow.refund", "escrow.dispute", "escrow.arbitrate", "escrow.cancel", "escrow.sweep",
  "group.accept", "group.decline", "group.invite", "group.remove", "group.admin",
]);

/** Whether a one-shot for this call looks the id it names up before any saved chat or group starts (`LOOKED_UP_FIRST`). */
export function looksUpFirst(method: string): boolean {
  return LOOKED_UP_FIRST.has(method);
}

/** Whether a one-shot for this call leaves every saved chat unstarted, its history unread (`NO_HISTORY_READS`, `NO_HISTORY_WRITES`). */
export function readsNoHistory(method: string, params: Record<string, unknown> = {}): boolean {
  if (method === "escrow.status") return params.refresh !== true;
  // A setting of this device only (`LOCAL_SETTINGS`): no chat hears of it. Each read every 1:1 chat whole first: with
  // 30,000 messages in the profile, 0.54 s and 193 MB instead of 0.35 s and 145 MB.
  if (method === "settings.set") return Object.keys(params).every((key) => key === "force" || key === "confirm" || key === "confirmReal" || LOCAL_SETTINGS.has(key));
  return NO_HISTORY_READS.has(method) || NO_HISTORY_WRITES.has(method);
}

/**
 * Calls that only read what the profile stores: a one-shot for one opens it offline (`RuntimeOptions.offline`).
 * Opened online, `status` or `chat list` started every chat, put the profile's records on the relays again and waited
 * for its leave packet to be taken: 0.25 s became 3.3 s with a relay that takes 1.5 s, and 10 s with one that does not
 * answer, and each read spent ~5 relay requests per chat of the relays' per-address budget.
 */
const READS: ReadonlySet<string> = new Set([
  "status", "profile.get", "settings.get", "events.replay", "companion.status", "chat.list", "chat.get", "chat.history", "chat.details",
  "group.list", "group.get", "group.history", "file.list", "wallet.list", "wallet.history", "payment.list", "identity.list", "identity.providers",
  "identity.contact", "service.list", "service.peer", "call.list", "app.served", "x401.credential.list", "saved.list", "status.get",
  "contact.blocked", "escrow.list", "escrow.market.list",
]);

/** Whether a one-shot for this call opens the profile offline; test/readOnlyCommands.test.ts names every table command. */
export function readOnly(method: string, params: Record<string, unknown>): boolean {
  if (method === "engine.call") return typeof params.method === "string" && ENGINE_READS.includes(params.method);
  if (method === "escrow.status") return params.refresh !== true;
  // `call auto` with no on|off says what auto-answer is.
  if (method === "call.auto") return params.on === undefined || params.on === null;
  // `group auto` with no on|off says what auto-join is.
  if (method === "group.auto") return params.on === undefined || params.on === null;
  // `chat accept <chat>` with no method says what the chat takes.
  if (method === "chat.accept") return params.method === undefined || params.method === null;
  return READS.has(method);
}

/**
 * Calls whose change stays on this device: a chat's name here, a chat removed (nothing goes to the contact), auto-answer
 * (calls.json), auto-join (groups.json: a one-shot accepts nothing itself, the daemon does), a proof dropped, a web app added (shared with no one yet), a message saved or unsaved, an x401 key or credential (WISP 3xx: never
 * shared with a contact), an app served or unserved (served.json: an engine reads it as it starts). Opened online, each put the profile's records on the relays and waited for them (6 PUT + 4
 * GET, 3.3 s with a relay that takes 1.5 s), and the contacts' apps saw this device come online. `message delete` stays
 * online: it settles a file offer already on the DHT.
 */
const LOCAL_WRITES: ReadonlySet<string> = new Set([
  "chat.rename", "chat.remove", "call.auto", "group.auto", "companion.on", "companion.off", "identity.cancel", "service.add", "x401.key.new", "x401.credential.add", "x401.credential.remove",
  "saved.add", "saved.remove", "app.serve", "app.unserve",
  // A Lightning card's name and its network's default for receiving: this device's settings store only.
  "lightning.rename", "lightning.default",
  // This profile's status: kept here, and said only on a live session (WISP 401 § Presence and status), never on a
  // relay. A one-shot waits for no session, so online it would only show this device to the contacts for a moment; the
  // daemon says it at once, and any process that runs the profile online says it on each chat's next session.
  "status.set", "status.clear",
  // A block is this profile's settings: each blocked contact is told not to wake the app on its next session.
  "contact.block", "contact.unblock",
]);

/**
 * Settings of this device only: no contact and no relay hears of them (nick, avatar and the relays' do). A one-shot
 * says no presence (`daemonPresence`): only a daemon does, from its start or at once when it is the one that sets it.
 */
export const LOCAL_SETTINGS: ReadonlySet<string> = new Set(["sendTyping", "autoDownloads", "serveFiles", "daemonPresence", "escrowAutoApproveSats", "escrowOwnerChat", "escrowMainnetBeta"]);

/**
 * Said on a live session only (WISP 401 § Typing, WISP 902 · Group Mesh § Typing). A one-shot starts the chat or group
 * as it says it, so nothing is live yet and it reached nobody; online it then waited for the link's records on the
 * relays (3.4 s with a relay that takes 1.5 s, 10 s with one that does not answer). With `--for` it waits for the chat
 * to be live (`keepOneShot`), so that one stays online.
 */
const LIVE_ONLY: ReadonlySet<string> = new Set(["chat.typing", "group.typing"]);

/**
 * Done only by a daemon (a call placed, a contact's app opened on a port, a served app open in a chat): a one-shot
 * refuses them whatever the network says. Online, it said "start `ghostly daemon --detach`" only once its leave packet
 * was taken: 3.4 s with a relay that takes 1.5 s, 10 s with one that does not answer. A one-shot answers no call, queues
 * no audio to flush and has no service open to close: those said "not found" after 6-12 s online. `call hangup` stays
 * online: a call may ring while a one-shot runs, and be declined (with none, it names the daemon too).
 */
const DAEMON_ONLY: ReadonlySet<string> = new Set(["call.start", "call.answer", "call.flush", "identity.complete", "service.open", "service.close", "app.open", "app.close", "app.send"]);

/** Whether a one-shot for this call opens the profile offline: a read, a change that stays on this device, typing, or what only a daemon does. */
export function offlineCall(method: string, params: Record<string, unknown>): boolean {
  return readOnly(method, params) || LOCAL_WRITES.has(method) || DAEMON_ONLY.has(method) || (LIVE_ONLY.has(method) && params.for === undefined);
}

/** How long a daemon gets to answer before a command gives up: a read is in memory (15 s); a call that waits for the
 *  contact carries its own `--timeout` (or the daemon's default for it), plus a margin (a file send, plus the time to
 *  copy the file in); anything else may take as long as it takes, once the daemon has answered the version check sent
 *  ahead of it (session()). */
const ANSWER_MS = 15_000;
export function answerWithin(method: string, params: Record<string, unknown>): number | undefined {
  // A `--timeout` outside the daemon's range (1 to 3600 s, 86 400 for `chat wait` and `file wait`) is refused by the
  // daemon at once (bad_request); the deadline only has to be a timer Node takes (-10 s fired at once, 1e12 after 1 ms).
  const waits = typeof params.timeout === "number" ? Math.min(Math.max(params.timeout, 1), 86_400) : waitsFor(method, params);
  if (waits !== undefined) return (waits + 10 + stagingSeconds(method, params)) * 1000;
  if (readOnly(method, params)) return ANSWER_MS;
  return undefined;
}

/**
 * A `file send` copies the file into the profile before its wait starts (files.ts `stageWhileAsked`), 6-30 s for 1 GiB:
 * its deadline adds a second per `STAGED_BYTES_PER_SECOND` of the file, well past that. Counted against the wait's
 * own, a large file with a short `--timeout` failed as "The daemon did not answer" (exit 4) while it was still copied
 * in, and the copy then stopped with the command gone: nothing was sent. A file it cannot read adds nothing (the
 * daemon refuses it at once).
 */
const STAGED_BYTES_PER_SECOND = 8 * 1024 * 1024;
function stagingSeconds(method: string, params: Record<string, unknown>): number {
  if (method !== "file.send" || typeof params.path !== "string") return 0;
  try { return Math.ceil(statSync(params.path).size / STAGED_BYTES_PER_SECOND); } catch { return 0; }
}

/**
 * `again`: whether a read the daemon left unanswered as it stopped is asked once more (`throughDaemon`). `first`: the
 * call a one-shot makes, whose own words are checked before the profile opens (api.ts `refuseBeforeStart`): a malformed
 * one opened it online and started every saved chat to be refused (with 10 chats, 20 relay requests and 0.4 s more).
 */
async function session(g: Globals, options: RuntimeOptions, again = true, first?: { method: string; params: Record<string, unknown> }): Promise<Session> {
  requireProfile(g);
  const anew = again ? () => session(g, options, false) : undefined;
  const client = await connectDaemon(g.paths);
  if (client) return throughDaemon(client, anew);
  const [, { callApi, refuseBeforeStart, startNamedChats, startOnceFound }] = await Promise.all([engineHost(), engineApi()]);
  if (first) await refuseBeforeStart(first.method, first.params);
  // A call that already starts only the chat it names (`escrow cancel <escrow> --chat Sam`, `oneChatOnly`) is looked up
  // by its handler: found first, it started every saved chat.
  const lookup = first && !options.deferChats && LOOKED_UP_FIRST.has(first.method) ? first.method : undefined;
  const host = await openOneShot(g, lookup ? { ...options, deferChats: true } : options);
  if (host instanceof DaemonClient) return throughDaemon(host, anew);
  let looked = false;
  const call = async (m: string, p?: unknown) => {
    if (m === lookup && !looked && p && typeof p === "object") { await startOnceFound(host.ctx, m, p as Record<string, unknown>); looked = true; }
    else if (options.deferChats && p && typeof p === "object") return callApi(host.ctx, m, await startNamedChats(host.ctx, m, p as Record<string, unknown>, READS.has(m)));
    return callApi(host.ctx, m, p ?? {});
  };
  return { mode: "one-shot", call, close: () => host.close(), abort: () => host.close() };
}

/**
 * Waits that change nothing (`chat wait`, `file wait`): one a daemon that stopped left unanswered is asked once more,
 * as a read is (`throughDaemon`), for the time it had left. They failed as a timeout told to check `ghostly chat
 * history` for a message (exit 4) when a restart came while they waited.
 */
const READ_WAITS: ReadonlySet<string> = new Set(["chat.wait", "file.wait"]);

/** `params` with the `timeout` (its own, or the daemon's default for `method`) less the `spentMs` already waited. */
function waitLeft(method: string, params: Record<string, unknown>, spentMs: number): Record<string, unknown> {
  const seconds = typeof params.timeout === "number" ? params.timeout : waitsFor(method, params);
  return seconds === undefined ? params : { ...params, timeout: Math.max(1, Math.ceil(seconds - spentMs / 1000)) };
}

/**
 * `again`: a session of its own, for a read (`readOnly`, or one of `READ_WAITS`) whose connection ended unanswered
 * (`endedUnanswered`): the daemon stopped or restarted under it. The read is asked once more there, through the daemon
 * that answers now or on the profile itself, and so is every call after it. It failed as a timeout told to check
 * `ghostly chat history` for a message that was never sent (exit 4), as "The daemon went away" (exit 1), or refused as
 * a daemon of an older release (exit 1), while a command started a moment later answered. So is any call whose
 * connection ended before it was written (`endedUnsent`): nothing reached the daemon, and a bot's `typing` or `send`
 * that met a `daemon restart` failed as "The daemon went away" while the new daemon came up.
 */
function throughDaemon(client: DaemonClient, again?: () => Promise<Session>): Session {
  // The version check goes on the same connection as the command, ahead of it, not before it, and with no deadline
  // of its own: a daemon that does not answer costs the command its own deadline and nothing else (a read gave up
  // after 30 s, not 15; then every command gave up at the check's 15 s, whatever its own). `close` waits for the
  // check's answer: a daemon that answered the command answered the check sent before it.
  const warned = warnVersion(client);
  let next: Promise<Session> | null = null, aborted = false;
  const first = async (m: string, p?: unknown): Promise<unknown> => {
    const timeoutMs = answerWithin(m, (p ?? {}) as Record<string, unknown>);
    // A call with no deadline of its own (a send, a rename, an invite) goes only once the check is answered: a daemon
    // that has not answered the hello (or `status`) in 15 s does not answer, and the call, never written, cannot happen when it
    // wakes (a daemon stopped with Ctrl+Z reads its socket again on SIGCONT). It used to wait for ever with no word.
    if (timeoutMs === undefined && !await settlesWithin(warned, ANSWER_MS)) {
      client.destroy();
      throw new CliError("timeout", `The daemon did not answer in ${ANSWER_MS / 1000} s; nothing was done: \`ghostly daemon restart\` starts a fresh one`, { method: m });
    }
    return client.call(m, p, { timeoutMs });
  };
  const call = async (m: string, p?: unknown): Promise<unknown> => {
    if (next) return (await next).call(m, p);
    const from = performance.now();
    try { return await first(m, p); }
    catch (error) {
      const params = (p ?? {}) as Record<string, unknown>, read = readOnly(m, params) || READ_WAITS.has(m);
      if (!again || aborted || !endedUnanswered(error) || !(read || endedUnsent(error))) throw error;
      next ??= again();
      try { return await (await next).call(m, READ_WAITS.has(m) ? waitLeft(m, params, performance.now() - from) : p); }
      catch (failure) {
        // The daemon asked once more went away as well: a read changed nothing, so it says so, and not to check a chat.
        // A listener refused again is one that does not prove itself, and is named so.
        if (read && endedUnanswered(failure) && !isNotTheDaemon(failure)) throw new CliError("unavailable", `The daemon went away before it answered ${m}, twice; a read changes nothing: run it again`, { method: m });
        throw failure;
      }
    }
  };
  const settled = async (then: (s: Session) => Promise<void>) => { if (next) await next.then(then, () => {}); };
  return {
    mode: "daemon",
    call,
    close: async () => { await warned; client.close(); await settled((s) => s.close()); },
    abort: async () => { aborted = true; client.destroy(); await settled((s) => s.abort()); },
  };
}

/**
 * How long a one-shot waits for another process to let go of the profile: a one-shot leaves in well under a second.
 * GHOSTLY_TEST_HOLDER_WAIT_MS: a test of one-shots at once, whose holders on a loaded CI runner kept it past 5 s.
 */
const HOLDER_WAIT_MS = Number(process.env.GHOSTLY_TEST_HOLDER_WAIT_MS) || 5_000;
/** How long it waits for the profile's daemon that is starting (`startingDaemon`): its engine takes seconds on a large profile. */
const STARTING_WAIT_MS = 30_000;
/**
 * The longest a one-shot waits for the profile in all, while it passes from one process to the next (each holder is
 * waited for on its own, above): commands that keep taking it in turn do not keep this one waiting for ever.
 */
const TURNS_WAIT_MS = 60_000;

/**
 * Opens the profile in this process for a one-shot command. Another one that holds it (a script's `&`, a second
 * terminal) is waited for: both used to fail at once, and a backgrounded send was lost unless the script checked its
 * exit code. One still holding it after HOLDER_WAIT_MS is answered with the next step. Each process that takes the
 * profile in turn is waited for that long of its own, up to TURNS_WAIT_MS in all: counted from the first look, the
 * wait failed busy while the profile was only passing from one process to the next (the last of six reads started at
 * once, behind five others that each held it for a second on a busy machine). A daemon takes the profile before its
 * socket listens (its engine starts in between, seconds on a large profile): once one answers there, the command
 * goes through it, its client the answer. Only the lock was looked at again, and a command run while the daemon started
 * failed busy, told to start the daemon that was running. A daemon that marked its start is waited for up to
 * STARTING_WAIT_MS, and named as the holder. So is a profile a `daemon restart` or `daemon --detach` keeps for the daemon
 * it starts (`daemonClaim`): the commands that took the profile in turn in the gap kept that daemon from ever starting.
 * A `listen` with no daemon opens it the same way, as the daemon (`mode`). A wait that goes on past WAIT_NOTICE_MS says
 * on a terminal what it waits for, once per kind of holder: it said nothing for up to 30 s (60 s behind commands in turn).
 */
async function openOneShot(g: Globals, options: RuntimeOptions = {}, mode: Host["ctx"]["mode"] = "one-shot"): Promise<Host | DaemonClient> {
  const { openHost } = await engineHost();
  const from = performance.now();
  // The process that holds the profile, as last seen, and since when; the kind of holder the terminal was told of.
  let holder: unknown, since = from, told: string | undefined;
  for (;;) {
    try {
      const host = await openHost(g.paths, mode, VERSION, options);
      delete process.env.GHOSTLY_PROFILE_PASSPHRASE;
      return host;
    }
    catch (error) {
      if (!(error instanceof CliError) || error.code !== "busy") throw error;
      // Read before the socket is tried: a daemon whose socket listens in between is found by the try.
      const starting = startingDaemon(g.paths), claimed = starting === null ? daemonClaim(g.paths) : null;
      const client = await connectDaemon(g.paths);
      if (client) return client;
      const pid = error.details?.pid;
      if (pid !== holder) { holder = pid; since = performance.now(); }
      const now = performance.now();
      const left = Math.min(since + (starting === null && claimed === null ? HOLDER_WAIT_MS : STARTING_WAIT_MS), from + TURNS_WAIT_MS) - now;
      if (left <= 0) {
        if (claimed !== null) throw new CliError("busy", `Profile ${g.profile} is kept for the daemon that process ${claimed} (ghostly daemon) starts, still not up after ${Math.round((now - since) / 1000)} s: ghostly daemon status shows when it is up`, { pid: claimed });
        if (starting !== null) throw new CliError("busy", `Profile ${g.profile} is in use by its daemon (process ${starting}), which was still starting after ${Math.round((now - since) / 1000)} s: ghostly daemon status shows when it is up`, { pid: starting });
        const held = now - since >= HOLDER_WAIT_MS ? `was not free after ${HOLDER_WAIT_MS / 1000} s` : `was taken by one process after another for ${TURNS_WAIT_MS / 1000} s`;
        throw new CliError("busy", `Profile ${g.profile} is in use by ${pid ? `process ${pid}, another ghostly command,` : "another ghostly command"} and ${held}: run the commands one after another, or start \`ghostly daemon --detach\` so they can run at once`, error.details);
      }
      const kind = claimed !== null ? "claimed" : starting !== null ? "starting" : "command";
      if (process.stderr.isTTY && now - from >= WAIT_NOTICE_MS && told !== kind) {
        told = kind;
        const line = claimed !== null ? `profile ${g.profile} is kept for the daemon that process ${claimed} (ghostly daemon) starts: waiting for it (up to ${STARTING_WAIT_MS / 1000} s`
          : starting !== null ? `profile ${g.profile}'s daemon (process ${starting}) is starting: waiting for it (up to ${STARTING_WAIT_MS / 1000} s`
          : `profile ${g.profile} is in use by ${pid ? `process ${pid}, another ghostly command` : "another ghostly command"}: waiting for it to let go (up to ${HOLDER_WAIT_MS / 1000} s`;
        process.stderr.write(`ghostly: ${line}; Ctrl-C stops waiting)\n`);
      }
      await new Promise((resolve) => setTimeout(resolve, Math.min(50 + Math.random() * 50, left)));
    }
  }
}

/**
 * How a one-shot opens the profile: `deferGroups` when the command is about one 1:1 chat (`chatOnly`) and needs
 * nothing of the groups, `deferChats` too when it names that chat or makes or joins a new one (`oneChatOnly`), `offline`
 * when it only reads or changes only this device (`offlineCall`).
 */
async function withSession<T>(g: Globals, work: (s: Session) => Promise<T>, options: RuntimeOptions = {}, first?: { method: string; params: Record<string, unknown> }): Promise<T> {
  const s = await session(g, options, true, first);
  const stops = interruptible(s);
  try { return await stops.run(work); } finally { await s.close(); stops.off(); }
}

/** How long a wait goes on before a terminal is told what it waits for: a command done by then says nothing. */
export const WAIT_NOTICE_MS = 1_000;
/** How long Ctrl-C gives the profile to close before the command leaves anyway (a second Ctrl-C leaves at once). */
const INTERRUPT_CLOSE_MS = 10_000;

/**
 * Ctrl-C while a session's command runs (agents#2354): the command stops where it is, a one-shot's profile closes (its
 * lock released, as `daemon` does in `stopper`), one line on stderr says what became of what it waited on, stdout has
 * the `interrupted` error, and the exit is 130. Killed by SIGINT, it said nothing, left `daemon.lock` behind, and the
 * person did not learn that the message still goes (and sent it again). Ctrl-C once the work is done (the profile
 * closing) only lets the answer out. A wait that goes on past WAIT_NOTICE_MS says what it waits for, on a terminal only:
 * stderr of a bot's pipe stays clean. SIGTERM (`timeout 30 ghostly send …`, a service manager's stop) and SIGHUP (the
 * terminal or SSH session closing) stop it the same way, named in its words, with the exit a shell read when the
 * signal ended it (128 + the signal): they ended it on the spot with nothing said and the lock left behind.
 */
const STOP_SIGNALS = { SIGINT: { said: "Ctrl-C", exit: EXIT.interrupted }, SIGTERM: { said: "SIGTERM", exit: 143 }, SIGHUP: { said: "SIGHUP", exit: 129 } } as const;

function interruptible(s: Session): { run<T>(work: (s: Session) => Promise<T>): Promise<T>; off(): void } {
  let interrupted = false, done = false, left = false;
  const pending = new Set<{ method: string; notice: WaitNotice | null }>();
  const onSignal = (signal: NodeJS.Signals) => {
    const { said, exit: code } = STOP_SIGNALS[signal as keyof typeof STOP_SIGNALS];
    if (interrupted) process.exit(code);
    interrupted = true;
    if (done) return;
    const [first] = pending, waiting = [...pending].find((call) => call.notice)?.notice;
    const words = waiting ? `stopped waiting (${said}): ${waiting.stopped}` : `stopped (${said}) before the command answered`;
    const leave = () => {
      if (left) return;
      left = true;
      process.stderr.write(`ghostly: ${words}\n`);
      print({ error: new CliError("interrupted", words[0].toUpperCase() + words.slice(1), first ? { method: first.method } : undefined).toJSON() });
      exit(code);
    };
    setTimeout(leave, INTERRUPT_CLOSE_MS).unref();
    void s.abort().catch(() => {}).then(leave);
  };
  for (const signal of Object.keys(STOP_SIGNALS)) process.on(signal, onSignal);
  // Once interrupted, what the work answers late is nobody's: the command leaves with its own answer.
  const held = <T>(promise: Promise<T>): Promise<T> => new Promise<T>((resolve, reject) => {
    promise.then((value) => { if (!interrupted || done) resolve(value); }, (error: unknown) => { if (!interrupted || done) reject(error); });
  });
  const call = (method: string, params?: unknown): Promise<unknown> => {
    const given = (params ?? {}) as Record<string, unknown>;
    const entry = { method, notice: waitNotice(method, given, s.mode) };
    pending.add(entry);
    // A long text's chat, a pin's or a file's, read beside the call: on the DHT only, the notice and Ctrl-C say why it waits, not that it goes.
    const chat = entry.notice && dhtOnlyChat(method, given);
    if (chat) void s.call("chat.get", { chat }).then((view) => { if (entry.notice) entry.notice = dhtOnlyNotice(entry.notice, method, given, view as Record<string, unknown>, s.mode); }, () => {});
    const timer = entry.notice && process.stderr.isTTY ? setTimeout(() => process.stderr.write(`ghostly: ${entry.notice!.waiting}\n`), WAIT_NOTICE_MS) : undefined;
    return held(s.call(method, params).finally(() => { clearTimeout(timer); pending.delete(entry); }));
  };
  return {
    run: (work) => held(work({ ...s, call }).finally(() => { if (!interrupted) done = true; })),
    off: () => { for (const signal of Object.keys(STOP_SIGNALS)) process.off(signal, onSignal); },
  };
}

/**
 * A one-shot join waits up to 60 s for the inviter (api.ts `invite.join`, which answers whether the chat paired and at
 * what stage it is). One not paired yet comes with the next step, since nothing pairs once the command has left.
 */
export async function oneShotJoinWait(s: Pick<Session, "call">, result: Record<string, unknown>, label?: string): Promise<{ answer: Record<string, unknown>; note?: string }> {
  // `stage` is the engine's (api.ts reads `pairingProgress`), not the chat summary's, which is null once paired: it says `live` then.
  const answer = { ...result, paired: result.paired === true, stage: result.stage ?? null };
  if (answer.paired) return { answer };
  // The label only when a shell reads it as typed: `O'Brien` waited for a closing quote, `$work` named no chat. And only
  // when it names this chat alone: a second join with the same `--label` was told a name that names two chats.
  const typed = label?.trim();
  const named = !!typed && shellWord(typed, "") === typed
    && await s.call("chat.get", { chat: typed }).then((chat) => (chat as { id?: unknown } | null)?.id === result.chat, () => false);
  const ref = named ? typed : String(result.chat);
  return { answer, note: `Not paired yet: the inviter's app is offline. It pairs when both are online: keep this profile running (ghostly daemon --detach), then ghostly chat wait ${ref} --until paired` };
}

/**
 * Stdin up to `INPUT_BYTES` (commands/shared.ts, as `readInput` reads it where a command reads it at once); more is refused as it comes. It was read to its end first: `send bob --stdin < big.log`
 * with 1 GiB took 3 GB and answered V8's "Cannot create a string longer than 0x1fffffe8 characters", 128 MiB to
 * `settings set nick -` ran the CLI out of memory, an endless pipe never ended, and past 16 MiB a daemon cut the line,
 * answered "The daemon went away".
 */
async function readStdin(onData?: () => void): Promise<string> {
  // A reader that refuses a terminal says so before it gets here; the others say how to end what is typed.
  noteTerminalRead();
  const chunks: Buffer[] = [];
  let bytes = 0;
  for await (const chunk of process.stdin) {
    onData?.();
    bytes += (chunk as Buffer).length;
    if (bytes > INPUT_BYTES) throw new CliError("bad_request", STDIN_TOO_BIG);
    chunks.push(chunk as Buffer);
  }
  return Buffer.concat(chunks).toString("utf8");
}

// ---------- help ----------

const o = (type: OptionSpec["type"], description: string): OptionSpec => ({ type, description });

/** Commands with their own flow (main.ts), as help shows them. */
export const SPECIAL: [usage: string, summary: string, options?: Record<string, OptionSpec>][] = [
  ["profile create <name> [--use] [--name <shown name>] [--force]", "Make a profile (its own keys, chats and wallets)", { use: o("boolean", "Make it the current profile"), name: o("string", "The name contacts see"), force: o("boolean", "Use --name even if it looks like a seed, a key or ecash") }],
  ["profile list", "Profiles, and which one is current"],
  ["profile use <name>", "Make a profile the current one"],
  ["profile show", "The name contacts see, and whether it is shared"],
  ["profile set [--name <name>] [--share-profile | --no-share-profile] [--force]", "Change the name contacts see", { name: o("string", "The name contacts see"), "share-profile": o("boolean", "Share the name and picture with contacts (--no-share-profile: do not)"), force: o("boolean", "Use --name even if it looks like a seed, a key or ecash") }],
  ["profile backup --out <file> [--passphrase-file f | --no-passphrase] [--light]", "A backup of the profile, encrypted with a passphrase (from a file or GHOSTLY_BACKUP_PASSPHRASE); --no-passphrase makes one anyone can read", { out: o("string", "The backup file to write"), "passphrase-file": o("string", "The passphrase, from this file, or stdin for - (else GHOSTLY_BACKUP_PASSPHRASE). One line break at its end is left out; any other space or line break at an end is refused"), passphrase: { ...o("boolean", "Do not encrypt. The file then holds the profile's keys and wallet secrets in the clear"), negatedOnly: true }, light: o("boolean", "Leave out files over 1 MB (voice messages over 4 MB); their messages stay") }],
  ["profile restore <file> <new profile> [--passphrase-file f] [--use] [--copy]", "A backup into a new profile (a backup made with --no-passphrase needs none)", { "passphrase-file": o("string", "The passphrase, from this file, or stdin for - (else GHOSTLY_BACKUP_PASSPHRASE). One line break at its end is left out"), use: o("boolean", "Make it the current profile"), copy: o("boolean", "Restore it even when a profile here is the same person (both would act as one to contacts)") }],
  // No device commands: `ghostly device …` says why (usage, exit 2), and the engine's device calls are refused alike.
  ["device", SINGLE_DEVICE],
  ["daemon [--detach] [--timeout s]", "Keep the profile online (foreground; --detach runs it in the background)", { detach: o("boolean", "Run in the background (log in the profile folder)"), timeout: o("number", "Seconds it waits for a command that holds the profile, and --detach for it to start (default 60)") }],
  ["daemon status [--timeout s]", "Whether a daemon runs the profile, its version, and its socket (for the socket API)", { timeout: o("number", "Seconds to wait for its answer (default 15)") }],
  ["daemon stop [--timeout s]", "Stop the profile's daemon", { timeout: o("number", "Seconds to wait for it to stop (default 20)") }],
  ["daemon restart [--timeout s]", "Stop the profile's daemon and start it again in the background (after an upgrade: the new code)", { timeout: o("number", "Seconds to wait for each step") }],
  ["listen [--since seq] [--cursor file] [--type t]... [--turns] [--from <chat|key>]... [--group <group>]... [--exec cmd] [--webhook url] [--print] [--translate lang]", "Stream events as JSON lines (starts the profile here if no daemon runs it)", {
    since: o("number", "Replay events after this seq first (with --cursor: only while its file holds no seq yet)"), cursor: o("string", "A file that keeps the last seq handled (read at start, written after each event); its seq wins over --since"),
    type: o("list", "Only events of this type (message.received) or family (message, or group.typing.); repeat for more"),
    turns: o("boolean", "Only agent turns: each message received, and each group message that mentions you, as one agent.turn event"),
    from: o("list", "Only this chat's events (id, a label given here or the contact's key; again for more)"),
    group: o("list", "Only this group's events (again for more); with --from or --group, nobody else's event gets through"),
    exec: o("string", "Run this command per event, the event as JSON on stdin"),
    webhook: o("string", "POST each event to this URL (else GHOSTLY_WEBHOOK, which ps does not show)"), print: o("boolean", "Print events too when --exec or --webhook handles them"),
    translate,
  }],
  ["settings get [--show-secret]", "The profile's settings: each key settings set takes with its value in effect (unset: the default)", { "show-secret": o("boolean", "Show credentials too") }],
  ["settings set <key> <json-value> [--force] [--confirm] [--confirm-real]", "Change one: relays, irohRelays, hyperdhtRelay, iceServers, publicProfiles, online, shareProfile, sendTyping, autoDownloads, serveFiles, daemonPresence, nick, escrowAutoApproveSats, escrowOwnerChat, escrowMainnetBeta. daemonPresence true: contacts see this profile online while a daemon runs it (off by default). hyperdhtRelay is kept for the apps: this CLI's own HyperDHT does not dial through it. <json-value> - (or none, piped) reads it from stdin: a TURN password stays out of ps; pipe it, a terminal is refused", { force: o("boolean", "Set a nick even if it looks like a seed, a key or ecash"), confirm: o("boolean", "Raise escrowAutoApproveSats, or clear or change escrowOwnerChat: the owner loosens the escrow approval gate"), "confirm-real": o("boolean", "With --confirm, while Mainnet (Beta) escrow is on: real bitcoin is at stake") }],
  ["engine <method> [json-params | -] [--confirm] [--confirm-real] [--show-secret] [--yes] [--force]", "Any call of the app's engine, with its own parameters (engine --list --verbose names them)", { confirm: o("boolean", "updateSettings: loosen the escrow approval gate, as settings set --confirm"), "confirm-real": o("boolean", "Confirm a Mainnet (real money) spend, or loosen the escrow approval gate while Mainnet (Beta) escrow is on"), "show-secret": o("boolean", "Print a call's secrets"), yes: o("boolean", "Confirm a call that deletes chats or groups"), force: o("boolean", "Send a text that looks like a secret, or remove a chat (or clear the profile) while a delete for everyone has not reached the contact, or leave or forget a group while one has not reached the members") }],
  // --list names the row, in its usage: no text, so it is no line of the Options.
  ["engine --list [--verbose]", "The engine's calls", { list: o("boolean", ""), verbose: o("boolean", "With what each call takes: { linkId, label }, ? for an optional one") }],
  ["call pipe [<chat|call>]", "A call's audio on stdin/stdout: raw s16le mono PCM at the call's rate (e.g. with sox or ffmpeg)"],
  ["identity add <provider> [subject] [--signer id] [--field name=value]... [--stdin] [--days n] [--timeout s]", "Make an identity proof (a tool's or a published one finishes with identity complete)", {
    signer: o("string", "Which signer makes the proof (identity providers lists them)"), field: o("list", "A field of the provider's form, name=value"),
    stdin: o("boolean", "Take the fields as name=value lines on stdin (a signer's link: out of ps and the shell's history)"),
    days: o("number", "Days the proof holds (default 90, 1 to 365; oidc default 7, at most 14)"), timeout: o("number", "Seconds to wait for an approval (default 300, 5 to 3600; Pubky at most 300)"),
  }],
  ["version", "This CLI's version (also ghostly --version)"],
];

/** A command's words before its arguments: "group send", "send", "engine". */
const wordsOf = (usage: string) => usage.split(" ").filter((w) => /^[a-z][\w-]*$/.test(w)).slice(0, 2);

/**
 * `rows`, then each of `more` beside the rows of its first word: after the last of them (`group send` with the group
 * commands, `identity add` with the identity ones), or at the end when none has that word. They were all appended after
 * the table: `group send` 106 lines below the group block, `identity add` 60 below its own (agents#1606).
 */
function beside(rows: [string, string][], more: [string, string][]): [string, string][] {
  const out = [...rows];
  for (const row of more) {
    const [first, second] = wordsOf(row[0]);
    let at = -1;
    if (second !== undefined) for (let i = out.length - 1; i >= 0; i--) if (wordsOf(out[i][0])[0] === first && wordsOf(out[i][0]).length > 1) { at = i; break; }
    out.splice(at < 0 ? out.length : at + 1, 0, row);
  }
  return out;
}

/**
 * The width the help is laid out to: $COLUMNS, else the terminal's when stdout is one (80 when it says nothing), else
 * none: piped, each row stays one line for grep. At a fixed 58-column usage, 170 of the 195 lines of `ghostly help` passed
 * 80 columns, and an 80-column terminal broke every summary mid-word into column 0.
 */
function helpColumns(): number | undefined {
  const given = Number(process.env.COLUMNS);
  if (Number.isInteger(given) && given > 0) return given;
  return process.stdout.isTTY ? process.stdout.columns || 80 : undefined;
}

/** `prefix`, then `text`'s words in lines of at most `columns` (a longer word alone), each after the first `indent` in. */
function wrap(prefix: string, text: string, columns: number, indent: number): string[] {
  const lines: string[] = [];
  let line = prefix, started = false;
  for (const word of text.trim().match(/\S+ */g) ?? []) {
    if (started && (line + word.trimEnd()).length > columns) { lines.push(line.trimEnd()); line = " ".repeat(indent); }
    line += word;
    started = true;
  }
  return [...lines, line.trimEnd()];
}

/** Lines of text as written, or, laid out to `columns` and one of them wider, as one paragraph wrapped at their indent. */
function paragraph(lines: string[], columns: number | undefined): string[] {
  if (columns === undefined || lines.every((line) => line.length <= columns)) return lines;
  const indent = lines[0].length - lines[0].trimStart().length;
  return wrap(" ".repeat(indent), lines.join(" "), columns, indent);
}

/**
 * A help row: `label` (a usage or an option, with its indent), its `text` from column `at`, or under the label when the
 * label takes that room. Laid out to `columns`, the text wraps at its column; with under 40 columns left for it (an
 * 80-column terminal beside the 58 of a usage), it goes under its label, 2 further in.
 */
function helpRow(label: string, text: string, at: number, columns: number | undefined): string[] {
  const long = label.length > at - 2;
  if (columns === undefined) return [long ? `${label}\n${" ".repeat(at)}${text}` : label.padEnd(at) + text];
  const indent = label.length - label.trimStart().length;
  const labelLines = wrap(" ".repeat(indent), label, columns, indent + 4);
  if (columns - at < 40) return [...labelLines, ...wrap(" ".repeat(indent + 2), text, columns, indent + 2)];
  if (long) return [...labelLines, ...wrap(" ".repeat(at), text, columns, at)];
  return wrap(label.padEnd(at), text, columns, at);
}

/**
 * What `ghostly` says first in a Ghostly folder with no profile yet: where to start, as the README's "Five minutes"
 * does, before the whole list. `$ ` keeps the lines apart from the list's commands. The join pipes the invite in, as
 * docs/CLI.md does: `invite join -` waits for stdin a pipe gives, and a terminal is refused it.
 */
const FIRST_STEPS = [
  "First steps:",
  "  $ ghostly invite create --label alice             make an invite for a contact",
  "  $ printf '%s' \"$INVITE\" | ghostly invite join     join one, from stdin",
  "  $ ghostly daemon --detach                         keep the profile online",
  "  $ ghostly help <command>                          one command and its options",
];

function help(firstSteps = false): string {
  const columns = helpColumns();
  const rows: [string, string][] = [
    ...beside([
      ...SPECIAL.slice(0, 7).map(([usage, summary]) => [usage, summary] as [string, string]),
      ...Object.values(COMMANDS).filter((c) => c.method !== "events.replay").map((c) => [c.usage, c.summary] as [string, string]),
    ], [
      ...Object.values(TEXT_COMMANDS).map((c) => [c.usage, c.summary] as [string, string]),
      ...SPECIAL.slice(7).map(([usage, summary]) => [usage, summary] as [string, string]),
    ]),
    [COMMANDS.events.usage, COMMANDS.events.summary],
  ];
  const width = 58;
  return [
    ...paragraph([`ghostly ${VERSION}: Ghostly for bots and terminals, the app's own engine without a screen.`], columns),
    "",
    ...(firstSteps ? [...FIRST_STEPS, ""] : []),
    ...paragraph(["Usage: ghostly <command> [options]   (JSON on stdout; errors as {\"error\":{code,message}} with an exit code)"], columns),
    "",
    ...rows.flatMap(([usage, summary]) => helpRow(`  ${usage}`, summary, width + 4, columns)),
    "",
    "Options for every command:",
    ...Object.entries(GLOBAL_OPTIONS).flatMap(([name, o]) => helpRow(`  --${name}${o.short ? `, -${o.short}` : ""}`, o.description, 24, columns)),
    "",
    ...paragraph([
      "A <chat> is its id, a unique prefix of it, or its name; a <group> the same. Exit codes: 0 done, 1 failed,",
      "2 usage, 3 not found, 4 timed out, 5 needs --force/--yes/--confirm-real, 130 stopped with Ctrl-C.",
    ], columns),
    ...paragraph(["More: https://ghostly.tools/cli, or the README.md beside this CLI."], columns),
  ].join("\n");
}

const EVERY_COMMAND = "Options for every command: --profile, -p <name>  --home <dir>  --pretty  --help, -h";

/** What `ghostly help help` answers. */
const helpUsage = (columns: number | undefined) => [
  "Usage: ghostly help [<command>...]", "",
  ...paragraph(["  Help for every command, or for one command or a group of them (also ghostly <command> --help)"], columns), "",
  ...paragraph([EVERY_COMMAND], columns),
].join("\n");

/** Every command's help row: usage, summary and, for the table and text commands, their options. */
function helpRows(): { usage: string; summary: string; options?: Record<string, OptionSpec> }[] {
  return [
    ...SPECIAL.map(([usage, summary, options]) => ({ usage, summary, options })),
    ...Object.values(COMMANDS),
    ...Object.values(TEXT_COMMANDS),
  ];
}

/** The words that name a command in its usage line: up to the first argument or option. */
function commandWords(usage: string): string[] {
  const words: string[] = [];
  for (const word of usage.split(" ")) {
    if (!/^[a-z][a-z0-9-]*$/.test(word)) break;
    words.push(word);
  }
  return words;
}

/**
 * A command that takes no argument and is also a group (`status`, with `status set`; `daemon`, with `daemon stop`): a
 * word after it that names none of its commands is a typo of one (`status shwo`). Before, the line said "Too many
 * arguments: ghostly status" and `help status shwo` answered status's help with exit 0.
 */
function groupWithNoArguments(usage: string): boolean {
  const words = commandWords(usage), rest = usage.split(" ").slice(words.length);
  return !rest.some((word) => /^[<[](?!-)/.test(word)) && helpRows().some((row) => { const own = commandWords(row.usage); return own.length > words.length && words.every((word, i) => own[i] === word); });
}

/**
 * Help for one command (`ghostly help file send`, `ghostly file send --help`): its usage, what it does and its
 * options; for a group (`ghostly help file`), the group's commands.
 */
export function commandHelp(words: readonly string[]): string {
  // `help` is no command of the tables: its own usage, rather than "Unknown command: help".
  const columns = helpColumns();
  if (words[0] === "help") return helpUsage(columns);
  const named = (list: readonly string[]) => helpRows().filter((row) => { const own = commandWords(row.usage); return list.every((word, i) => own[i] === word); });
  // Arguments after the command's words (`ghostly send bob hi --help`) are not part of its name.
  const given = words;
  let rows = named(words);
  while (!rows.length && words.length > 1) rows = named(words = words.slice(0, -1));
  const asked = words.join(" ");
  if (!rows.length) throw unknownCommand(given[0], given[1], given[2]);
  const exact = rows.filter((row) => commandWords(row.usage).join(" ") === asked);
  // Words dropped down to a group, not a command (`help chat histroy`): a word the group does not take, as `chat histroy`
  // says, not the group's list with exit 0.
  if (words.length < given.length && (!exact.length || exact.every((row) => groupWithNoArguments(row.usage)))) throw unknownCommand(given[0], given[1], given[2]);
  const lines: string[] = [];
  // The command asked for first, also when others extend its words (`daemon`, then `daemon stop`…): before, `daemon`'s
  // own options were shown nowhere.
  for (const row of exact) {
    lines.push(...(columns === undefined ? [`Usage: ghostly ${row.usage}`] : wrap("Usage: ghostly ", row.usage, columns, 4)), "", ...paragraph([`  ${row.summary}`], columns));
    const options = Object.entries(row.options ?? {}).filter(([, o]) => o.description);
    if (options.length) {
      lines.push("", "Options:");
      const labels = options.map(([name, o]) => `  --${o.negatedOnly ? "no-" : ""}${name}${o.type === "boolean" ? "" : ` <${o.type === "number" ? "n" : "value"}>`}`);
      // At least two spaces between an option and its text, however long the option.
      const width = Math.max(26, ...labels.map((label) => label.length + 2));
      options.forEach(([, o], i) => lines.push(...helpRow(labels[i], o.description, width, columns)));
    }
    // A text that starts with a dash goes after `--`, and so does everything else on the line.
    if (Object.values(TEXT_COMMANDS).includes(row as (typeof TEXT_COMMANDS)[string]))
      lines.push("", ...paragraph(["  -- ends the options: everything after it is the text, options included (\"-- -1 --wait sent\" sends", "  all of it). Put options before --."], columns));
    lines.push("");
  }
  const rest = rows.filter((row) => !exact.includes(row));
  if (rest.length) {
    const width = Math.min(58, Math.max(...rest.map((row) => row.usage.length)));
    const count = `${rest.length}${exact.length ? " more" : ""} command${rest.length === 1 ? "" : "s"}`;
    lines.push(...paragraph([`ghostly ${asked}: ${count} (ghostly help ${asked} <command> for one)`], columns), "");
    for (const row of rest) lines.push(...helpRow(`  ${row.usage}`, row.summary, width + 4, columns));
    lines.push("");
  }
  lines.push(...paragraph([EVERY_COMMAND], columns));
  return lines.join("\n");
}

// ---------- commands with their own flow ----------

async function profileCommand(sub: string | undefined, argv: string[]): Promise<void> {
  const specs: Record<string, Record<string, OptionSpec>> = {
    create: { use: { type: "boolean", description: "" }, name: { type: "string", description: "" }, force: { type: "boolean", description: "" } },
    backup: { out: { type: "string", description: "" }, "passphrase-file": { type: "string", description: "" }, passphrase: { type: "boolean", description: "" }, light: { type: "boolean", description: "" } },
    restore: { "passphrase-file": { type: "string", description: "" }, use: { type: "boolean", description: "" }, copy: { type: "boolean", description: "" } },
    set: { name: { type: "string", description: "" }, "share-profile": { type: "boolean", description: "", eitherWay: true }, force: { type: "boolean", description: "" } },
  };
  let parsed: Parsed;
  try {
    parsed = parseArgs(argv, specs[sub ?? ""] ?? {}, undefined, { command: commandOf("profile", sub) });
  } catch (e) {
    // A passphrase on the line gets the words for it whichever way it comes. Before, `--passphrase=<secret>` was
    // "--passphrase takes no value" on backup (as if it took one) and restore's every form "Unknown option --passphrase".
    if ((sub === "backup" || sub === "restore") && passphraseOnLine(argv)) throw new CliError("usage", PASSPHRASE_ON_LINE);
    throw e;
  }
  // These replace or list `<home>/current`: a name there that is no profile's does not stop them, they are the way out.
  const g = globals(parsed, { ownProfile: ["create", "list", "use", "restore"].includes(sub ?? "") });
  pretty = g.pretty;
  switch (sub) {
    case "create": {
      const [name] = parsed.positionals;
      if (!name) throw new CliError("usage", "Missing <name>: ghostly profile create <name> [--use] [--name <shown name>] [--force]");
      noMoreThan(1, parsed.positionals, "profile create <name> [--use] [--name <shown name>] [--force]");
      // A command that fails changes nothing: the name is checked before the folder is made, and the profile is made
      // current only once it holds it. Before, the retry with a good name was refused "Profile <name> exists".
      const shownName = parsed.options.name === undefined ? undefined : checkShownNameOption(parsed.options.name as string);
      const force = parsed.options.force === true;
      if (shownName) (await import("./secretGuard")).guardText(shownName, force, "name", "set it");
      const paths = createProfile(g.home, name);
      let shown: unknown = null;
      if (shownName !== undefined) {
        try {
          shown = await withSession({ ...g, profile: name, paths }, (s) => s.call("profile.set", { name: shownName, force }));
        } catch (e) {
          rmSync(paths.dir, { recursive: true, force: true });
          throw e;
        }
      }
      if (parsed.options.use) selectProfile(g.home, name);
      print({ created: name, folder: paths.dir, current: currentProfileOrNone(g.home) === name, ...(shown ? { profile: shown } : {}) });
      return;
    }
    case "list": {
      noMoreThan(0, parsed.positionals, "profile list");
      const current = currentProfileOrNone(g.home);
      print({ profiles: listProfiles(g.home).map((name) => ({ name, current: name === current, running: lockOwner(profilePaths(g.home, name)) !== null })), home: g.home });
      return;
    }
    case "use": {
      const [name] = parsed.positionals;
      if (!name) throw new CliError("usage", "Missing <name>: ghostly profile use <name>");
      noMoreThan(1, parsed.positionals, "profile use <name>");
      selectProfile(g.home, name);
      // The profile the next commands run on, as `profile create --use` says it: GHOSTLY_PROFILE still picks another.
      const current = currentProfile(g.home);
      if (current !== name) process.stderr.write(`ghostly: GHOSTLY_PROFILE=${current} still picks the profile in this shell: unset it to use ${name}.\n`);
      print({ current });
      return;
    }
    case "show":
      noMoreThan(0, parsed.positionals, "profile show");
      print(await withSession(g, (s) => s.call("profile.get"), { offline: true, deferChats: readsNoHistory("profile.get") }));
      return;
    case "set": {
      noMoreThan(0, parsed.positionals, "profile set [--name <name>] [--share-profile | --no-share-profile] [--force]");
      const params: Record<string, unknown> = {};
      // Checked before the profile opens, so a bad --name is a usage error naming it; the engine takes it as given.
      if (parsed.options.name !== undefined) {
        checkShownNameOption(parsed.options.name as string);
        params.name = parsed.options.name;
      }
      if (parsed.options["share-profile"] !== undefined) params.shareProfile = parsed.options["share-profile"];
      if (!Object.keys(params).length) throw new CliError("usage", "Nothing to change: ghostly profile set [--name <name>] [--share-profile | --no-share-profile] [--force]");
      if (parsed.options.force === true) params.force = true;
      print(await withSession(g, (s) => s.call("profile.set", params)));
      return;
    }
    case "backup": {
      // Before the positionals are counted: `--passphrase <secret>` was "Too many arguments", the secret read as one.
      if (parsed.options.passphrase === true) throw new CliError("usage", PASSPHRASE_ON_LINE);
      noMoreThan(0, parsed.positionals, "profile backup --out <file> [--passphrase-file f | --no-passphrase] [--light]");
      const out = parsed.options.out;
      if (typeof out !== "string") throw new CliError("usage", "Missing --out: ghostly profile backup --out <file> [--passphrase-file f | --no-passphrase] [--light]");
      // Encrypted unless --no-passphrase says otherwise, and never a guess: a passphrase and --no-passphrase together are refused.
      const unsealed = parsed.options.passphrase === false;
      if (unsealed && (parsed.options["passphrase-file"] !== undefined || process.env.GHOSTLY_BACKUP_PASSPHRASE)) throw new CliError("usage", "A passphrase is set (--passphrase-file or GHOSTLY_BACKUP_PASSPHRASE) and --no-passphrase was given: choose one");
      const light = parsed.options.light === true ? { light: true } : {};
      // The passphrase is read before the profile opens, and the backup only reads the store: offline.
      // A separator at its end names a folder: kept for the backup to refuse, as resolving the path drops it. Before,
      // "--out backups/" with no backups folder wrote the backup as a file named backups.
      const resolved = here(out) as string, path = (out.endsWith("/") || out.endsWith(sep)) && !resolved.endsWith(sep) ? `${resolved}${sep}` : resolved;
      // The folder it goes in, as the backup checks it (backup.ts): a missing one, or a file in its place, is named before the profile opens.
      if (!path.endsWith(sep) && !localStat(dirname(path)).isDirectory()) throw new CliError("not_found", `${dirname(path)} is a file, not a folder`);
      const passphrase = unsealed ? undefined : cleanEnds(await backupPassphrase(parsed.options["passphrase-file"]), parsed.options["passphrase-file"]);
      const params = passphrase === undefined ? { path, noPassphrase: true, ...light } : { path, passphrase, ...light };
      const made = await withSession(g, (s) => s.call("profile.backup", params), { offline: true });
      if (unsealed) process.stderr.write("ghostly: Not encrypted: this file holds the profile's keys, chats and wallet secrets in the clear. Anyone who gets it gets everything in it, including any money in its wallets.\n");
      print(made);
      return;
    }
    case "restore": {
      const [given, name] = parsed.positionals;
      if (!given || !name) throw new CliError("usage", `Missing <${given ? "new profile" : "file"}>: ghostly profile restore <file> <new profile> [--passphrase-file f] [--use] [--copy]`);
      noMoreThan(2, parsed.positionals, "profile restore <file> <new profile> [--passphrase-file f] [--use] [--copy]");
      // A backup made without a passphrase says so in its header: none is asked for, and the answer says it was not protected.
      const file = here(given) as string;
      const { backupFileProtection, restoreProfile, servicesTurnedOff } = await import("./backup");
      const protection = await backupFileProtection(file);
      const passphrase = protection === "none" ? undefined : await backupPassphrase(parsed.options["passphrase-file"], RESTORE_PASSPHRASE);
      // Ctrl-C, a service manager's stop or the terminal closing ends the restore at its next record, its folder (the
      // profile in the clear) removed: killed by the signal, the process left it behind. A second signal leaves at once,
      // the folder still removed on the way out.
      const stop = new AbortController();
      let words = "";
      const onSignal = (signal: NodeJS.Signals) => {
        if (stop.signal.aborted) process.exit(EXIT.interrupted);
        words = `stopped (${signal === "SIGINT" ? "Ctrl-C" : signal}) before the restore finished: no profile was made`;
        stop.abort(new CliError("interrupted", words[0].toUpperCase() + words.slice(1)));
      };
      const signals = ["SIGINT", "SIGTERM", "SIGHUP"] as const;
      for (const signal of signals) process.on(signal, onSignal);
      let paths: Awaited<ReturnType<typeof restoreProfile>>;
      try { paths = await restoreProfile(g.home, checkProfileName(name), file, passphrase, stop.signal, parsed.options.copy === true); } catch (error) {
        // Said only when the stop is what ended it: one that came after the profile took its name restored it all the same.
        if (error === stop.signal.reason) process.stderr.write(`ghostly: ${words}\n`);
        throw error;
      } finally { for (const signal of signals) process.off(signal, onSignal); }
      if (parsed.options.use) selectProfile(g.home, name);
      // Whether --use made it the current profile, as profile create says it.
      // The services that were on come back off (its first start turns them off): their targets are addresses of
      // the machine the backup came from. Each is named with the command that turns it back on here.
      print({ restored: name, folder: paths.dir, protection, current: currentProfileOrNone(g.home) === name, servicesOff: servicesTurnedOff(paths.db) });
      return;
    }
    default:
      throw unknownCommand("profile", sub);
  }
}

/**
 * A clean stop (peers told goodbye, the store folded), once; a second signal, or a stop that takes longer than
 * 20 s, leaves at once. The store's journal makes that safe.
 */
function stopper(work: () => Promise<void>): () => void {
  let started = false;
  return () => {
    if (started) process.exit(1);
    started = true;
    setTimeout(() => process.exit(1), 20_000).unref();
    void work().then(() => process.exit(0), () => process.exit(1));
  };
}

/**
 * Ctrl-C, a service manager's stop, and the terminal or SSH session it ran in closing (SIGHUP, which would otherwise
 * end it on the spot): each a clean stop.
 */
function onStopSignals(stop: () => void): void {
  for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const) process.on(signal, stop);
}

const BACKUP_PASSPHRASE = "The backup passphrase comes from --passphrase-file or GHOSTLY_BACKUP_PASSPHRASE (at least 12 characters). For a backup that is not encrypted, say so with --no-passphrase";
/** Restore takes no --no-passphrase: a backup made without one says so itself. */
const RESTORE_PASSPHRASE = "This backup is encrypted: its passphrase comes from --passphrase-file or GHOSTLY_BACKUP_PASSPHRASE";
const PASSPHRASE_ON_LINE = "The passphrase comes from --passphrase-file or GHOSTLY_BACKUP_PASSPHRASE, never the command line";
/**
 * `--passphrase` or `--passphrase=<value>` before any `--` (after it, words are positionals), or a typo of it
 * (`--pasphrase=<value>`): before, that was "did you mean --passphrase?", the one form refused here.
 */
const passphraseOnLine = (argv: readonly string[]): boolean => {
  const end = argv.indexOf("--");
  return (end === -1 ? argv : argv.slice(0, end)).some((arg) => arg.startsWith("--") && nearest(arg.slice(2).split("=")[0], ["passphrase"]) === "passphrase");
};

/**
 * The backup passphrase: from a file or the environment, never the command line (it would sit in shell history). The
 * file is said as every other file the CLI reads: "" names none, a folder is named, and an empty one is called that,
 * not "comes from --passphrase-file" to someone who gave it. "-" is stdin, as for every other secret the CLI takes (a
 * pipe from a password manager); a terminal is refused, as it would show the passphrase as it is typed.
 */
async function backupPassphrase(file: unknown, missing = BACKUP_PASSPHRASE): Promise<string> {
  if (typeof file !== "string") {
    const value = process.env.GHOSTLY_BACKUP_PASSPHRASE;
    if (!value) throw new CliError("usage", missing);
    return value;
  }
  if (file === "-" && process.stdin.isTTY) throw new CliError("usage", "--passphrase-file - reads stdin: pipe the passphrase in (… | ghostly profile …), or name a file");
  let value: string;
  if (file === "-") value = (await readStdin()).replace(/\r?\n$/, "");
  else try { value = readFileSync(here(file) as string, "utf8").replace(/\r?\n$/, ""); } catch (error) { throw secretFileError(error, file, "--passphrase-file", "the passphrase") ?? error; }
  if (!value) throw new CliError("bad_request", `${file === "-" ? "Stdin" : file} is empty: it holds the backup's passphrase`);
  return value;
}

const END_NAMES: Record<string, string> = { " ": "a space", "\t": "a tab", "\r": "a carriage return", "\n": "a line break", "\uFEFF": "a byte order mark" };
const endName = (char: string) => END_NAMES[char] ?? `U+${char.codePointAt(0)!.toString(16).toUpperCase().padStart(4, "0")} (a space)`;

/**
 * A new backup's passphrase, refused when it starts or ends with whitespace or a byte order mark, holds a NUL (a file
 * saved as UTF-16), or holds a line break inside (`pass show x | ...`: the password, then notes on the next lines):
 * only the one line break at a file's end is left out, so the same passphrase typed, pasted or held by a password
 * manager would open nothing ("Wrong passphrase"). Restore takes any passphrase: old backups open.
 */
function cleanEnds(passphrase: string, file: unknown): string {
  const source = typeof file !== "string" ? "GHOSTLY_BACKUP_PASSPHRASE" : file === "-" ? "stdin" : file;
  if (passphrase.includes("\0")) throw new CliError("bad_request", `${source} holds a NUL: a file saved as UTF-16? Save the passphrase as UTF-8 text`);
  const trimmed = passphrase.trim();
  if (trimmed !== passphrase) {
    const at = trimmed && passphrase.startsWith(trimmed) ? "ends" : "starts";
    const char = at === "ends" ? passphrase.at(-1)! : passphrase[0]!;
    const fileRule = typeof file === "string" ? " (one line break at its end is left out already)" : "";
    throw new CliError("bad_request", `The passphrase in ${source} ${at} with ${endName(char)}${fileRule}: the same passphrase typed or pasted would not open the backup. Take it out`);
  }
  const lines = passphrase.split(/\r\n|\r|\n/).length;
  if (lines > 1) throw new CliError("bad_request", `The passphrase in ${source} has ${lines} lines: a restore would need all ${lines}, and the first line alone would not open the backup. Keep it to one line (e.g. pass show x | head -1)`);
  return passphrase;
}

/** Set on `startDetached`'s child: its parent waits for the profile and starts it again, so the child does not wait too. */
const DETACHED_CHILD = "GHOSTLY_DAEMON_DETACHED";

/**
 * The daemon in this process. A one-shot command that holds the profile for a moment (a bot's `send` in the gap of a
 * service manager's restart) is waited for until `seconds`, as `daemon --detach` waits for it: the first look used to be
 * the answer, and the profile was left with no daemon. A daemon that comes up meanwhile is the answer instead.
 */
async function runDaemon(g: Globals, seconds: number): Promise<void> {
  requireProfile(g);
  const detached = process.env[DETACHED_CHILD] === "1";
  delete process.env[DETACHED_CHILD]; // not handed to the hooks it runs
  const passphrase = process.env.GHOSTLY_PROFILE_PASSPHRASE || undefined;
  dropSecretEnv(); // backup passphrase, profile passphrase and webhook URL: nothing the daemon runs gets them
  const { keepServing, openHost, serve } = await engineHost();
  const until = performance.now() + seconds * 1000;
  let host: Host;
  for (;;) {
    await noDaemonAnswers(g, detached);
    try { host = await openHost(g.paths, "daemon", VERSION, { passphrase }); break; }
    catch (error) {
      if (detached) throw childAnswer(detached, error);
      if (!(error instanceof CliError) || error.code !== "busy" || performance.now() >= until) throw error;
      await new Promise((resolve) => setTimeout(resolve, Math.max(0, Math.min(100, until - performance.now()))));
    }
  }
  let served: Awaited<ReturnType<typeof serve>>;
  try { served = await serve(host); } catch (error) { await host.close(); throw childAnswer(detached, error); }
  keepServing();
  const stop = stopper(async () => { await served.close(); await host.close(); });
  host.ctx.stop = stop;
  onStopSignals(stop);
  host.ctx.hub.emit("daemon.started", `daemon.started:${process.pid}:${Date.now()}`, { pid: process.pid, version: VERSION });
  print({ daemon: "ready", profile: g.profile, pid: process.pid, socket: g.paths.socket, lastSeq: host.ctx.hub.lastSeq });
}

/**
 * Throws busy when something answers on the profile's socket while a process holds the profile (a daemon starts only
 * then). With nobody holding it, what answers is no daemon: the start said one ran, and the refusal names the way out.
 * A `listen` started with no daemon runs the profile as one (its `status` says `listen`): that refusal said "A daemon
 * already runs" of a daemon nobody started, with no pid. It names the listen, and the restart that puts a daemon in its
 * place (`restartDaemon` ends the listen, as its answer says).
 */
async function noDaemonAnswers(g: Globals, detached = false): Promise<void> {
  const client = await connectDaemon(g.paths);
  if (!client) return;
  if (lockOwner(g.paths) === null) { client.close(); throw childAnswer(detached, notTheDaemon(g.paths, false)); }
  const running = await client.call("status", {}, { timeoutMs: 5_000 }).catch(() => null) as { pid?: unknown; listen?: unknown } | null;
  client.close();
  throw childAnswer(detached, running?.listen === true && typeof running.pid === "number"
    ? new CliError("busy", `Profile ${g.profile} is run by a ghostly listen (process ${running.pid}) as its daemon, not by a daemon: ghostly daemon restart starts one in its place and ends that listen; then listen again, through the daemon`, { pid: running.pid, listen: true })
    : new CliError("busy", `A daemon already runs profile ${g.profile}`));
}

/**
 * A detached child's answer carries its own pid (`child`): its parent reads it in `daemon.log`, where every daemon of
 * the profile writes, and another detach's child that lost the profile, or refused to start, writes there too.
 */
function childAnswer(detached: boolean, error: unknown): unknown {
  if (!detached) return error;
  const failure = asCliError(error);
  return new CliError(failure.code, failure.message, { ...failure.details, child: process.pid });
}

async function daemonCommand(argv: string[]): Promise<void> {
  const sub = argv[0] && !argv[0].startsWith("-") ? argv[0] : undefined;
  // `--detach` is the start's alone: `daemon stop --detach` took it and did nothing with it.
  const timeout: OptionSpec = { type: "number", description: "" };
  const own = sub !== undefined && ["status", "stop", "restart"].includes(sub);
  const parsed = parseArgs(sub ? argv.slice(1) : argv, own ? { timeout } : { detach: { type: "boolean", description: "" }, timeout }, undefined, { command: commandOf("daemon", sub) });
  const g = globals(parsed);
  pretty = g.pretty;
  if (!sub || own) noMoreThan(0, parsed.positionals, sub ? `daemon ${sub} [--timeout s]` : "daemon [--detach] [--timeout s]");
  if (sub === "status") {
    knownProfile(g);
    // Checked whether a daemon runs or not: it was a usage error only once one ran.
    const statusFor = seconds(parsed, 15);
    const client = await connectDaemon(g.paths);
    // The socket, running or not: a program on the socket API (examples/*.mjs) finds it here. It is in the profile's
    // folder, or in /tmp/ghostly-<hash>/ when that path is too long for a socket, so a program cannot guess it.
    // A daemon still starting (its engine, before its socket listens) holds the profile already: it is no one-shot's.
    if (!client) {
      const starting = startingDaemon(g.paths);
      print({ running: false, ...(starting === null ? {} : { starting: true, pid: starting }), profile: g.profile, socket: g.paths.socket });
      return;
    }
    try { printAnswer({ running: true, ...(await client.call("status", {}, { timeoutMs: statusFor * 1000 }) as object), socket: g.paths.socket }); } finally { client.close(); }
    return;
  }
  if (sub === "stop") {
    knownProfile(g);
    const stopFor = seconds(parsed, 20);
    // A daemon of an older release never greets: what does not prove itself is stopped as the process that holds the
    // profile (`stopDaemon`), as the stop asked. One of this release that greets late is busy: the stop's deadline waits.
    const client = await connectDaemon(g.paths) ?? await startedDaemon(g, stopFor);
    if (!client) throw new CliError("not_found", `No daemon runs profile ${g.profile}`);
    const { pid, listen } = await stopDaemon(g, client, stopFor);
    if (listen) process.stderr.write(listenEnded(pid));
    print({ stopped: true, pid, ...(listen && { listen: true }) });
    return;
  }
  if (sub === "restart") {
    // The running one stops (if one runs), and this command's own code starts in the background. The profile is kept
    // for it from before the stop until it holds the profile (`claimForDaemon`): one-shot commands taking it in turn in
    // between left it never starting, and the profile with no daemon until someone started one by hand.
    const stopFor = seconds(parsed, 20), startFor = seconds(parsed, 60);
    requireProfile(g);
    ownProfile(g.paths.dir);
    await testGate("restart");
    const until = performance.now() + (stopFor + startFor) * 1000;
    for (;;) {
      const unclaim = claimForDaemon(g.paths);
      let kept: Kept | null;
      try { kept = await restartDaemon(g, stopFor, startFor); } finally { unclaim(); }
      if (kept === null || await startedByKeeper(g, kept, until)) return;
    }
  }
  if (sub) throw unknownCommand("daemon", sub);
  const startFor = seconds(parsed, 60);
  if (!parsed.options.detach) { await runDaemon(g, startFor); return; }
  print(await startDetached(g, startFor));
}

/** The daemon that held the profile when this restart found it, while another start kept the profile (`daemonClaim`). */
interface Kept { found: number | null }

/**
 * `daemon restart`, while the profile is kept for the daemon it starts. Null once it answered; what keeps the profile
 * when another start does and this one stopped nothing (`startedByKeeper` goes on from there).
 */
async function restartDaemon(g: Globals, stopFor: number, startFor: number): Promise<Kept | null> {
  const client = await connectDaemon(g.paths) ?? await startedDaemon(g, stopFor);
  // Another start keeps the profile (two `daemon restart` at once, the other one's claim stood): the daemon found is
  // the one that start stops, or the one it started and has not seen answer yet. Stopping it here failed that start:
  // "went away", or "was stopped: start it again" while this one's daemon came up. Nothing is stopped then.
  const claim = client ? daemonClaim(g.paths) : null;
  if (client && claim !== null && claim !== process.pid) {
    const found = lockOwner(g.paths);
    client.close();
    return { found };
  }
  if (client) await testGate("stop");
  // The version it ran is asked ahead of the stop, on the same connection, with no deadline of its own: cosmetic,
  // and the stop's deadline ends it (a deadline here, 15 s, closed the connection under a longer stop, which then
  // failed as `unavailable` and never reached the signals).
  const probe = client ? client.call("status").catch(() => null) as Promise<{ version?: string } | null> : null;
  const ended = client ? await stopDaemon(g, client, stopFor) : null;
  const stopped = ended?.pid ?? null;
  // A listen that ran the profile ended with it: the daemon started below has no reader until one listens again.
  if (ended?.listen) process.stderr.write(listenEnded(ended.pid));
  const before = (await probe)?.version ?? null;
  let started: Awaited<ReturnType<typeof startDetached>>;
  try { started = await startDetached(g, startFor); }
  catch (error) {
    // Another restart (or a `daemon --detach`) run at the same time brought up this release's daemon: its claim stood,
    // so this one's child was refused and the start failed busy. That daemon is the answer: "start it again" was wrong
    // advice, and following it only answered busy again.
    const meanwhile = error instanceof CliError && error.code === "busy" && error.details?.listen !== true ? await daemonStartedMeanwhile(g, startFor) : null;
    if (meanwhile !== null) {
      const older = restartWarning(before, VERSION);
      if (older) process.stderr.write(older + "\n");
      print(concurrentAnswer(g, meanwhile, stopped, before, ended?.listen));
      return null;
    }
    // A start that failed after the stop leaves the profile with no daemon: the answer says so, and how to start one.
    if (stopped === null || !(error instanceof CliError) || error.code === "timeout") throw error;
    throw new CliError(error.code, `${error.message}. The daemon (process ${stopped}) was stopped: start it again with ghostly daemon --detach`, { ...error.details, stopped });
  }
  const older = restartWarning(before, VERSION);
  if (older) process.stderr.write(older + "\n");
  print({ restarted: true, stopped, ...(ended?.listen && { listen: true }), before, version: VERSION, ...started });
  return null;
}

/** A restart's answer when the daemon that runs was started by another start at the same time: `concurrent`. */
function concurrentAnswer(g: Globals, pid: number, stopped: number | null, before: string | null, listen = false) {
  return { restarted: true, stopped, ...(listen && { listen: true }), before, version: VERSION, daemon: "started", profile: g.profile, pid, socket: g.paths.socket, log: g.paths.log, concurrent: true };
}

/**
 * Once the start that kept the profile (`restartDaemon` stopped nothing under it) ends, up to `until`: the daemon of
 * this release it brought up is this restart's answer, `concurrent`, `stopped` null. False when what runs then is the
 * daemon this restart found (that start brought none up: a `daemon --detach` that found it running, or a start that
 * failed), or no daemon of this release runs: this restart then goes on as one alone.
 */
async function startedByKeeper(g: Globals, kept: Kept, until: number): Promise<boolean> {
  await testGate("kept");
  for (let claim = daemonClaim(g.paths); claim !== null; claim = daemonClaim(g.paths)) {
    const left = until - performance.now();
    if (left <= 0) throw new CliError("busy", `Profile ${g.profile} is kept for the daemon that process ${claim} (ghostly daemon) starts, still not up: ghostly daemon status shows when it is up`, { pid: claim });
    await new Promise((resolve) => setTimeout(resolve, Math.min(100, left)));
  }
  const pid = await daemonStartedMeanwhile(g, Math.max(0, until - performance.now()) / 1000);
  if (pid === null || pid === kept.found) return false;
  print(concurrentAnswer(g, pid, null, null));
  return true;
}

/**
 * The pid of this release's daemon that another start brought up while this restart's own start failed busy (two
 * `daemon restart` at once: the first one's claim stood, `claimForDaemon`, and the second one's child was refused).
 * Its socket is waited for, up to `seconds`, while another live start keeps the profile or a daemon is starting. Null
 * when none comes up, or what answers is not a daemon of this release holding the profile (an older release's, a
 * listen): the start's failure is the answer then.
 */
async function daemonStartedMeanwhile(g: Globals, seconds: number): Promise<number | null> {
  const until = performance.now() + seconds * 1000;
  for (;;) {
    // Read before the socket is tried: a daemon whose socket listens in between is found by the try.
    const claim = daemonClaim(g.paths), waiting = startingDaemon(g.paths) !== null || (claim !== null && claim !== process.pid);
    const client = await connectDaemon(g.paths);
    if (client) {
      const running = await client.call("status", {}, { timeoutMs: 5_000 }).catch(() => null) as { pid?: unknown; version?: unknown; mode?: unknown; listen?: unknown } | null;
      client.close();
      const ours = running?.version === VERSION && running.mode === "daemon" && running.listen !== true && typeof running.pid === "number" && lockOwner(g.paths) === running.pid;
      return ours ? running.pid as number : null;
    }
    const left = until - performance.now();
    if (!waiting || left <= 0) return null;
    await new Promise((resolve) => setTimeout(resolve, Math.min(100, left)));
  }
}

/**
 * The profile's daemon that is starting (`startingDaemon`: it holds the profile, its socket does not listen yet), once
 * its socket answers, waited for up to `seconds`; null when none is starting. One still starting then is the answer,
 * `timeout` with its pid. `daemon stop` said no daemon ran, and the daemon came up a moment later; `daemon restart`
 * failed busy and left the old code running.
 */
async function startedDaemon(g: Globals, seconds: number): Promise<DaemonClient | null> {
  const from = performance.now(), until = from + seconds * 1000;
  let told = false;
  for (;;) {
    // Read before the socket is tried: a daemon whose socket listens in between is found by the try.
    const pid = startingDaemon(g.paths);
    const client = await connectDaemon(g.paths);
    if (client) return client;
    if (pid === null) return null;
    const now = performance.now(), left = until - now;
    if (left <= 0) throw new CliError("timeout", `The daemon (process ${pid}) is still starting after ${seconds} s; ghostly daemon status shows when it is up`, { pid });
    if (!told && now - from >= WAIT_NOTICE_MS) { told = true; startNotice(pid, "waiting for it to be up to stop it", seconds); }
    await new Promise((resolve) => setTimeout(resolve, Math.min(100, left)));
  }
}

/**
 * On a terminal, what a daemon command waits for while the daemon `pid` starts: its engine takes seconds on a large
 * profile (12-14 s at 2,000 chats), and `daemon --detach`, `restart` and `stop` said nothing for all of it, where a
 * one-shot waiting on the same start says so (`openOneShot`). A pipe's stderr stays clean. The daemon is not this
 * command's to stop: Ctrl-C ends the wait, not the start.
 */
function startNotice(pid: number, waiting: string, seconds: number): void {
  if (process.stderr.isTTY) process.stderr.write(`ghostly: the daemon (process ${pid}) is starting: ${waiting} (up to ${seconds} s; Ctrl-C stops waiting, the daemon goes on starting)\n`);
}

/**
 * Tests only, with GHOSTLY_TEST_GATE=<path>: this process stops at the step `name` until the file `<path>.<name>`
 * exists, having written `<path>.<name>.reached`. Two `daemon restart` at once take their steps in an order a test
 * picks, rather than in whichever order the machine's load gives them. Nothing without the variable.
 */
async function testGate(name: string): Promise<void> {
  const base = process.env.GHOSTLY_TEST_GATE;
  if (!base) return;
  writeFileSync(`${base}.${name}.reached`, String(process.pid));
  while (!existsSync(`${base}.${name}`)) await new Promise((resolve) => setTimeout(resolve, 20));
}

/**
 * `--timeout <s>`, or `fallback` without one: seconds above 0 (0 or less would not wait at all), at most a day, as the
 * socket calls' waits (`answerWithin`): past about 24.8 days a Node timer fires after 1 ms, and `daemon stop` sent a
 * healthy daemon SIGTERM at once.
 */
function seconds(parsed: Parsed, fallback: number): number {
  const value = parsed.options.timeout;
  if (value === undefined) return fallback;
  if (typeof value !== "number" || !(value > 0)) throw new CliError("usage", "--timeout takes a number of seconds above 0");
  if (value > 86_400) throw new CliError("usage", `--timeout takes at most 86400 seconds (a day), not ${value}`);
  return value;
}

/**
 * Asks the daemon to stop and waits until its process is gone, not only until it let go of the profile (it releases
 * the lock a moment before it exits); its pid. One that does not answer the ask in `seconds` (its event loop wedged)
 * is sent SIGTERM, and SIGKILL when that did not end it either in as long: `daemon restart` then starts a fresh one,
 * as the timeout error promises. The pid is the profile lock's holder, which a daemon writes itself. On Windows
 * `process.kill` with either name is TerminateProcess: the first signal ends it, there is no second.
 */
async function stopDaemon(g: Globals, client: DaemonClient, seconds: number): Promise<{ pid: number; listen: boolean }> {
  let pid: number, answered = true, listen = false;
  try { ({ pid, listen = false } = await client.call("daemon.stop", {}, { timeoutMs: seconds * 1000 }) as { pid: number; listen?: boolean }); }
  catch (error) {
    // What answers on the socket and does not prove it is the profile's daemon is told nothing: a daemon of an older
    // release (it cannot prove it) is stopped as the process that holds the profile's lock, which only this user
    // can write. With nobody holding it, what answers is not the daemon, and the refusal stands, saying what to do.
    const refused = isNotTheDaemon(error);
    if (!(error instanceof CliError && error.code === "timeout") && !refused) throw error;
    const holder = lockOwner(g.paths);
    if (holder === null) throw refused ? notTheDaemon(g.paths, false) : error;
    process.stderr.write(refused
      ? `ghostly: what answers on the socket did not prove it is this profile's daemon (an older release's cannot): stopping the process that holds the profile (${holder}) with SIGTERM\n`
      : `ghostly: the daemon (process ${holder}) did not answer daemon.stop in ${seconds} s: stopping it with SIGTERM\n`);
    pid = holder;
    answered = false;
    signal(pid, "SIGTERM");
  }
  client.close();
  const running = () => lockOwner(g.paths) === pid || processAlive(pid);
  const gone = async () => {
    const until = performance.now() + seconds * 1000;
    while (running()) {
      const left = until - performance.now();
      if (left <= 0) break;
      await new Promise((resolve) => setTimeout(resolve, Math.min(100, left)));
    }
    return !running();
  };
  if (await gone()) return { pid, listen };
  // A wedged event loop runs no SIGTERM handler either.
  if (!answered) {
    process.stderr.write(`ghostly: the daemon (process ${pid}) did not stop on SIGTERM in ${seconds} s: killing it\n`);
    signal(pid, "SIGKILL");
    if (await gone()) return { pid, listen };
  }
  throw new CliError("timeout", `The daemon (process ${pid}) has not stopped yet`, { pid });
}

/** What `daemon stop` and `restart` say of a daemon that was a `listen` running the profile: that listen is over. */
function listenEnded(pid: number): string {
  return `ghostly: the daemon (process ${pid}) was a ghostly listen running the profile: it ended with it. Start ghostly daemon --detach, then listen through it, so that a restart does not end the listen\n`;
}

/** Throws busy, with its pid, when a process other than `except` holds the profile. */
function heldBy(g: Globals, except?: number): void {
  const owner = lockOwner(g.paths);
  if (owner !== null && owner !== except) throw new CliError("busy", `Profile ${g.profile} is in use by process ${owner}`, { pid: owner });
}

/** Gone already, or not ours to signal: the wait that follows says so. */
function signal(pid: number, name: "SIGTERM" | "SIGKILL"): void {
  try { process.kill(pid, name); } catch { /* ESRCH, EPERM */ }
}

function processAlive(pid: number): boolean {
  try { process.kill(pid, 0); return true; } catch (error) { return (error as NodeJS.ErrnoException).code === "EPERM"; }
}

/**
 * A daemon in the background, running this command's code, once its socket answers. A one-shot command (or a listen)
 * that opened the profile in process holds it: the child would only log that. One that ends in a moment (a bot's
 * `send` every 200 ms, which takes the profile in the gap of a restart) is waited for, and so is one that took it
 * between the look and the child's start; one that still holds it at `seconds` is the answer, busy with its pid.
 */
async function startDetached(g: Globals, seconds: number) {
  requireProfile(g);
  // Before the log is opened in the profile's folder; the child checks again before it takes the profile (`openHost`).
  ownProfile(g.paths.dir);
  // Kept for the child until it holds the profile (`claimForDaemon`; `daemon restart` claimed it before its stop).
  const unclaim = claimForDaemon(g.paths);
  try {
    const until = performance.now() + seconds * 1000;
    for (;;) {
      await noDaemonAnswers(g);
      if (lockOwner(g.paths) === null) {
        const started = await spawnDaemon(g, until, seconds);
        if (started) return started;
      }
      if (performance.now() >= until) { heldBy(g); throw new CliError("engine", `The daemon did not start; see ${g.paths.log}`); }
      await new Promise((resolve) => setTimeout(resolve, Math.max(0, Math.min(100, until - performance.now()))));
    }
  } finally { unclaim(); }
}

/**
 * `startDetached`'s child, or null when another process took the profile ahead of it and there is time to try again.
 * `seconds`: the start's whole bound, as a terminal is told of it.
 */
async function spawnDaemon(g: Globals, until: number, seconds: number) {
  await testGate("spawn");
  const log = openSync(g.paths.log, "a", 0o600), logFrom = fstatSync(log).size;
  const passphrase = process.env.GHOSTLY_PROFILE_PASSPHRASE;
  const env: NodeJS.ProcessEnv = {
    ...childEnv(process.env),
    ...(passphrase !== undefined && existsSync(join(g.paths.dir, "profile-key.json")) ? { GHOSTLY_PROFILE_PASSPHRASE: passphrase } : {}),
    [DETACHED_CHILD]: "1",
  };
  const child = spawn(process.execPath, [...process.execArgv, process.argv[1], "daemon", "--home", g.home, "--profile", g.profile], { detached: true, stdio: ["ignore", log, log], env });
  closeSync(log); // the child has its own
  child.unref();
  const spawned = { error: null as Error | null };
  // A spawn that fails outright (EAGAIN, EMFILE) sets `exitCode` to the errno before the "error" event, so the loop below
  // ends on its own; the listener swallows the otherwise uncaught event and keeps the cause for the message.
  child.once("error", (error) => { spawned.error = error; });
  await testGate("spawned");
  let client: DaemonClient | null = null;
  const from = performance.now();
  let told = false;
  // Try at once, then every 200 ms, never past `until`: a small `--timeout` gives up near-immediately instead of always
  // waiting one 200 ms poll first (the first try finds no socket yet and returns at once). A child that exited or was
  // killed (SIGABRT on a V8 out-of-memory, the OOM killer) ends the wait too, instead of polling to the deadline.
  while (child.exitCode === null && child.signalCode === null && !spawned.error) {
    const left = until - performance.now();
    if (left <= 0) break;
    client = await connectDaemon(g.paths, Math.min(500, left));
    if (client) break;
    // Said once the child holds the profile (its start mark): one that lost it to another process is no start to wait for.
    if (!told && child.pid !== undefined && performance.now() - from >= WAIT_NOTICE_MS && startingDaemon(g.paths) === child.pid) {
      told = true;
      startNotice(child.pid, "waiting for its socket to answer", seconds);
    }
    await new Promise((resolve) => setTimeout(resolve, Math.max(0, Math.min(200, until - performance.now()))));
  }
  if (!client) {
    // Another process took the profile between the look and the child's start: it holds it still, or the child's
    // answer in the log says so (a one-shot that already ended). Tried again while there is time. Only a child that
    // ended busy lost it: one that exited 0 or by a signal had it and was stopped (`daemon stop`), and stays stopped.
    const answer = !spawned.error && child.exitCode !== null && child.pid !== undefined ? childAnswerIn(g.paths.log, logFrom, child.pid) : null;
    const lost = !spawned.error && child.exitCode === EXIT.busy && child.pid !== undefined
      && (![null, child.pid].includes(lockOwner(g.paths)) || answer?.code === "busy");
    if (lost && performance.now() < until) return null;
    heldBy(g, child.pid);
    // Alive still: it is starting (a large profile takes seconds), not failed, and the profile is its own now.
    if (child.exitCode === null && child.signalCode === null && child.pid !== undefined && processAlive(child.pid)) {
      throw new CliError("timeout", `The daemon (process ${child.pid}) is still starting; ghostly daemon status shows when it is up`, { pid: child.pid, log: g.paths.log });
    }
    // It refused to start (a mistyped GHOSTLY_* value is `usage`, exit 2, as in the foreground): its own answer.
    if (answer) {
      const details: Record<string, unknown> = { ...answer.details, log: g.paths.log };
      delete details.child;
      throw new CliError(answer.code, answer.message, details);
    }
    throw new CliError("engine", spawned.error ? `The daemon could not be spawned: ${spawned.error.message}` : `The daemon did not start; see ${g.paths.log}`);
  }
  client.close();
  return { daemon: "started", profile: g.profile, pid: child.pid, socket: g.paths.socket, log: g.paths.log };
}

/**
 * The error the detached child `pid` answered with, as it wrote it to the log from byte `from` on: `busy` when it found
 * the profile taken, its refusal when it did not start. Another child's line (a detach started at the same time) is
 * not its own. Null when it wrote none (a crash, a signal).
 */
function childAnswerIn(log: string, from: number, pid: number): CliError | null {
  let fd: number;
  try { fd = openSync(log, "r"); } catch { return null; }
  try {
    const buffer = Buffer.alloc(64 * 1024);
    const text = buffer.subarray(0, readSync(fd, buffer, 0, buffer.length, from)).toString("utf8");
    for (const line of text.split("\n")) {
      try {
        const { error } = JSON.parse(line) as { error?: { code?: unknown; message?: unknown; details?: Record<string, unknown> } };
        if (error?.details?.child !== pid || typeof error.code !== "string" || !Object.hasOwn(EXIT, error.code) || typeof error.message !== "string") continue;
        return new CliError(error.code as ErrorCode, error.message, error.details);
      } catch { /* not JSON: the engine's notes */ }
    }
    return null;
  } finally { closeSync(fd); }
}

/**
 * Nobody reads `listen`'s output any more (`listen | head -n 1`, a `grep -m1` that found its line): it stops as on
 * SIGTERM, exit 0. Through a daemon it died on an 'error' nobody handled; on its own profile it served on with nobody
 * to tell, holding the profile until `daemon stop`. Any other failure of the output is still an error.
 */
function onReaderGone(stop: () => void): void {
  let gone = false;
  process.stdout.on("error", (error: NodeJS.ErrnoException) => {
    if (gone) return;
    if (error.code !== "EPIPE") throw error;
    gone = true;
    stop();
  });
}

async function listenCommand(argv: string[]): Promise<void> {
  const parsed = parseArgs(argv, {
    since: { type: "number", description: "" }, cursor: { type: "string", description: "" }, type: { type: "list", description: "" },
    exec: { type: "string", description: "" }, webhook: { type: "string", description: "" }, print: { type: "boolean", description: "" },
    from: { type: "list", description: "" }, group: { type: "list", description: "" }, turns: { type: "boolean", description: "" },
    translate: { type: "string", description: "" },
  }, undefined, { command: "listen" });
  // Before the profile opens: `listen bob` (meant as `--from bob`) streams nobody's events instead of everybody's.
  noMoreThan(0, parsed.positionals, SPECIAL.find(([usage]) => usage.startsWith("listen "))![0]);
  // Before the profile opens: a unit file's `--webhook "$URL"` with URL unset ran a plain listen, no hook and no word.
  const blank = (value: unknown) => typeof value === "string" && value.trim() === "";
  if (blank(parsed.options.webhook)) throw new CliError("usage", "--webhook needs a URL");
  // GHOSTLY_WEBHOOK: the URL out of `ps`, where a long-running listen's arguments (a bridge's token in the URL) are
  // every local account's to read. Read once, here; no hook or other child gets it (SECRET_ENV).
  const envWebhook = process.env.GHOSTLY_WEBHOOK;
  delete process.env.GHOSTLY_WEBHOOK;
  const passphrase = process.env.GHOSTLY_PROFILE_PASSPHRASE || undefined;
  delete process.env.GHOSTLY_PROFILE_PASSPHRASE;
  if (envWebhook !== undefined && parsed.options.webhook !== undefined) throw new CliError("usage", "A webhook is set in GHOSTLY_WEBHOOK and --webhook was given: choose one");
  if (blank(envWebhook)) throw new CliError("usage", "GHOSTLY_WEBHOOK is empty: it holds the webhook's URL");
  const webhook = (parsed.options.webhook as string | undefined) ?? envWebhook;
  if (blank(parsed.options.exec)) throw new CliError("usage", "--exec needs a command");
  if (parsed.options.cursor === "") throw new CliError("usage", "--cursor needs a file");
  if ((parsed.options.from as string[] | undefined)?.some(blank)) throw new CliError("usage", "--from needs a chat or a contact key");
  if ((parsed.options.group as string[] | undefined)?.some(blank)) throw new CliError("usage", "--group needs a group");
  const g = globals(parsed);
  pretty = false; // one event per line
  if (webhook !== undefined) {
    const url = checkWebhook(webhook, envWebhook !== undefined ? "GHOSTLY_WEBHOOK" : "--webhook");
    if (envWebhook === undefined && (url.search || url.pathname !== "/")) process.stderr.write("ghostly: --webhook's URL shows in ps to every account on this machine while listen runs, a token in it too: give it in GHOSTLY_WEBHOOK instead\n");
  }
  const types = (parsed.options.type as string[] | undefined) ?? [];
  const turns = parsed.options.turns === true;
  if (turns && types.length) throw new CliError("usage", "--turns takes the place of --type: a turn is a message received, or a group message that mentions you");
  checkTypes(types, (line) => process.stderr.write(line + "\n"));
  const from = (parsed.options.from as string[] | undefined) ?? [], groups = (parsed.options.group as string[] | undefined) ?? [];
  const cursor = fileHere(parsed.options.cursor);
  // Before the profile opens: a cursor that cannot be written is no per-event warning.
  checkCursor(cursor);
  const starting = startAt(sinceOf(parsed.options), cursor, (line) => process.stderr.write(line + "\n")), since = starting.from;
  // Kept for the whole listen (a model loads once); its process ends with this one.
  const translator = await translatorFor(parsed.options.translate, g.home);
  // A cursor that can no longer be written (a full disk) stops the listener, with the error and its exit code: run on,
  // a restart would hand every event since again (agents#1710). How it stops is the branch's below.
  let quit = (code: number): void => { process.exit(code); };
  const cursorFailed = (error: unknown) => {
    const failure = localFileError(error, cursor) ?? asCliError(error);
    process.stderr.write(`ghostly: could not write the cursor ${cursor}: ${failure.message}. Stopped, so that no event is handed twice\n`);
    print({ error: failure.toJSON() });
    quit(EXIT[failure.code]);
  };
  const start = async (call: (method: string, params: Record<string, unknown>) => Promise<unknown>, peerOf: (chat: string) => Promise<string | null>) => {
    return eventHandler({
      types, turns,
      translate: translator?.event,
      exec: parsed.options.exec as string | undefined,
      profile: { home: g.home, name: g.profile },
      webhook,
      cursor,
      cursorFailed,
      // With a hook, events go to the hook; --print shows them too.
      print: parsed.options.print === true || (!parsed.options.exec && !webhook),
      write: (line) => process.stdout.write(line + "\n"),
      drained: () => new Promise<void>((resolve) => {
        const done = () => { process.stdout.off("drain", done); process.stdout.off("close", done); resolve(); };
        process.stdout.on("drain", done);
        process.stdout.on("close", done);
      }),
      allow: from.length || groups.length ? await allowlist(from, groups, call, peerOf) : undefined,
    });
  };
  requireProfile(g);
  // With no daemon, this process becomes it (the socket too, so hooks can answer with `ghostly send`). A profile held
  // is waited for as a one-shot waits (`openOneShot`): a daemon starting answers on its socket in a moment, and is
  // followed. A listen started a second too early used to die busy, while one started after followed it for good.
  const opened = await connectDaemon(g.paths) ?? await openOneShot(g, { passphrase }, "daemon");
  if (opened instanceof DaemonClient) {
    const client = opened;
    await warnVersion(client);
    // The subscription takes the connection: a chat's contact key is asked on a connection of its own.
    const handle = await start((m, p) => client.call(m, p), async (chat) => {
      const c = await connectDaemon(g.paths, 1000);
      // No daemon answering (one restarting) is a lookup that failed, not a chat with no contact: its event is held.
      if (!c) throw new CliError("unavailable", "the daemon did not answer");
      try { return ((await c.call("chat.get", { chat }, { timeoutMs: ANSWER_MS })) as { peer?: string }).peer || null; } finally { c.close(); }
    }).catch((error) => { client.close(); throw error; });
    // Followed until stopped, past a daemon restart and past a feed that fell behind (`followDaemon`); a daemon gone
    // longer than a restart takes (`daemon stop`) is said once on stderr, and so is the one that answers again.
    const following = followDaemon(g.paths, client, handle, since, PAUSE_HOLD_MS, g.profile);
    // A hook at work is given its time, then ended (`EventHandler.stop`): it never runs on after the listen.
    const stop = stopper(async () => { following.close(); await handle.stop(); });
    quit = (code) => { following.close(); process.exit(code); };
    onReaderGone(stop);
    // Before the subscription's answer is awaited: the events it replays can come in the same read, and the first one's
    // hook started before the await went on. A SIGTERM then ended the listen on the spot and left the hook running.
    onStopSignals(stop);
    const answer = await following.subscribed as { lastSeq?: unknown } | null;
    if (typeof answer?.lastSeq === "number") starting.known(answer.lastSeq);
    return;
  }
  const [{ keepServing, serve }, { callApi }] = await Promise.all([engineHost(), engineApi()]);
  const host = opened;
  const call = (m: string, p: Record<string, unknown>) => callApi(host.ctx, m, p);
  const handle = await start(call, async (chat) => ((await call("chat.get", { chat })) as { peer?: string }).peer || null).catch(async (error) => { await host.close(); throw error; });
  const served = await serve(host).catch(async (error) => { await host.close(); throw error; });
  keepServing();
  // The hook first: one at work may still answer through this socket (`ghostly send`).
  const stop = stopper(async () => { await handle.stop(); await served.close(); await host.close(); });
  quit = (code) => {
    setTimeout(() => process.exit(code), 20_000).unref();
    void handle.stop().then(() => served.close()).then(() => host.close()).finally(() => process.exit(code));
  };
  // Asked to stop over the socket (`daemon stop`, `daemon restart`, the profile cleared): the events stop with it, so
  // the listen says so and fails. An exit 0 read as "done": a service manager restarted nothing, and no line said why.
  host.ctx.listen = true;
  host.ctx.stop = () => {
    const message = `This listen ran profile ${g.profile} as its daemon, and was stopped over the socket (ghostly daemon stop or restart, or the profile was cleared)`;
    process.stderr.write(`ghostly: ${message}. Start ghostly daemon --detach first, then listen through it: a restart then does not end the listen\n`);
    print({ error: new CliError("unavailable", message).toJSON() });
    quit(EXIT.unavailable);
  };
  onStopSignals(stop);
  onReaderGone(stop);
  // The hub's listener comes off while the feed is paused, and back after a replay from the last event taken. What a
  // replay gave and the feed did not take yet waits for the resume: one read of the journal per catch-up, not one per
  // pause; the journal is read again only for what came meanwhile.
  // A gap is numbered as the event before it, so a replay after the one that ended on it gives it again: the last one
  // taken is not taken twice. Before, after a crash (seqs reserved past the journal's end) every replay was that gap
  // alone, and the loop handed it on ~1,000 times, until the feed paused.
  let off: (() => void) | null = null, left: GhostlyEvent[] = [], gap: string | undefined;
  const open = (from: number | undefined) => {
    for (;;) {
      const events = (left.length ? left : host.ctx.hub.replay(from ?? host.ctx.hub.lastSeq)).filter((e) => e.type !== "events.gap" || e.id !== gap);
      left = [];
      if (!events.length) break;
      for (let i = 0; i < events.length; i++) {
        if (events[i].type === "events.gap") gap = events[i].id;
        feed.take(events[i]);
        if (feed.paused) { left = events.slice(i + 1); return; }
      }
      from = feed.since;
    }
    off = host.ctx.hub.onEvent(feed.take);
  };
  const feed = new Feed(handle, since, () => { off?.(); off = null; }, open);
  starting.known(host.ctx.hub.lastSeq);
  open(since);
  host.ctx.hub.emit("daemon.started", `daemon.started:${process.pid}:${Date.now()}`, { pid: process.pid, version: VERSION, listen: true });
}

async function engineCommand(argv: string[]): Promise<void> {
  const flag: OptionSpec = { type: "boolean", description: "" };
  const call = { "confirm-real": flag, confirm: flag, "show-secret": flag, yes: flag, force: flag, list: flag };
  // Read again with the flags of the form `--list` picks: `engine getState --verbose` and `engine --list --yes` took a
  // flag of the other form and did nothing with it.
  // A flag neither form reads is refused here, by its own name: read as the other form, a valid one was named instead.
  const listing = parseArgs(argv, { ...call, verbose: flag }, undefined, { command: "engine" }).options.list === true;
  const parsed = parseArgs(argv, listing ? { list: flag, verbose: flag } : call, undefined, { command: "engine" });
  const g = globals(parsed);
  pretty = g.pretty;
  if (parsed.options.list) {
    noMoreThan(0, parsed.positionals, "engine --list [--verbose]");
    const methods = [...ENGINE_METHODS, ...ENGINE_READS].sort();
    // `takes`: what each call takes, in ENGINE_PARAMS' words.
    print(parsed.options.verbose ? { methods, takes: Object.fromEntries(methods.map((m) => [m, ENGINE_PARAMS[m] ?? READ_PARAMS[m]])) } : { methods });
    return;
  }
  const [method, raw] = parsed.positionals;
  if (!method) throw new CliError("usage", "Missing <method>: ghostly engine <method> [json-params | -] [--confirm] [--confirm-real] [--show-secret] [--yes] [--force]");
  noMoreThan(2, parsed.positionals, "engine <method> [json-params | -] [--confirm] [--confirm-real] [--show-secret] [--yes] [--force]");
  if (!ENGINE_METHODS.includes(method) && !ENGINE_READS.includes(method)) throw new CliError("not_found", `The engine has no call ${method} (ghostly engine --list)`);
  const showSecret = parsed.options["show-secret"] === true;
  if (SECRET_RESULTS.has(method) && !showSecret) throw new CliError("confirm", `${method} answers with secrets: add --show-secret to print them`);
  let params: unknown;
  const text = raw === "-" ? await readStdin() : raw;
  if (text !== undefined && text.trim()) {
    try { params = JSON.parse(text); } catch { throw new CliError("usage", "The parameters must be JSON (an object)"); }
    // JSON of another kind too, before the profile opens: the API refused it once a one-shot was online, exit 1.
    if (params === null || typeof params !== "object" || Array.isArray(params)) {
      const kind = params === null ? "null" : Array.isArray(params) ? "a list" : typeof params === "number" ? "a number" : typeof params === "string" ? "a text" : "true or false";
      throw new CliError("usage", `The parameters must be JSON (an object), not ${kind}`);
    }
  }
  // What the call takes is the command line's to get right, so it is said here, before the profile opens and before
  // --yes or --confirm-real is asked: before, `engine switchGroup` asked for --yes (exit 5), and only then said its
  // parameters were missing (bad_request, exit 1).
  const problem = engineParamsProblem(method, params as Record<string, unknown> | undefined);
  if (problem) throw new CliError("usage", engineTakesLine(method, problem), { takes: ENGINE_PARAMS[method] ?? READ_PARAMS[method] });
  const confirmReal = parsed.options["confirm-real"] === true;
  if (confirmReal && params && typeof params === "object") (params as Record<string, unknown>).confirmedReal = true;
  const yes = parsed.options.yes === true;
  let result = await withSession(g, (s) => s.call("engine.call", { method, params, confirmReal, yes, showSecret, force: parsed.options.force === true, ...(parsed.options.confirm === true && { confirm: true }) }), { offline: ENGINE_READS.includes(method) });
  if (method === "getState" && !showSecret && result && typeof result === "object") {
    const { hideStateSecrets } = await engineApi();
    result = hideStateSecrets(result as Parameters<typeof hideStateSecrets>[0]);
  }
  print(hideSecretFields(method, result, showSecret));
}

async function settingsCommand(sub: string | undefined, argv: string[]): Promise<void> {
  // A JSON value may start with a dash (`settings set k -- -1`).
  // Each its own flag: `settings get --force` and `settings set ... --show-secret` took the other's and did nothing.
  const showSecret: OptionSpec = { type: "boolean", description: "" }, force: OptionSpec = { type: "boolean", description: "" };
  const specs: Record<string, Record<string, OptionSpec>> = { get: { "show-secret": showSecret }, set: { force, confirm: force, "confirm-real": force } };
  const parsed = parseArgs(argv, Object.hasOwn(specs, sub ?? "") ? specs[sub!] : { "show-secret": showSecret, force }, undefined, { command: commandOf("settings", sub), text: sub === "set" });
  const g = globals(parsed);
  pretty = g.pretty;
  if (sub === "get") { noMoreThan(0, parsed.positionals, "settings get [--show-secret]"); print(await withSession(g, (s) => s.call("settings.get", { showSecret: parsed.options["show-secret"] === true }), { offline: true, deferChats: readsNoHistory("settings.get") })); return; }
  if (sub === "set") {
    const [key, given] = parsed.positionals;
    if (!key) throw new CliError("usage", "Missing <key>: ghostly settings set <key> <json-value> [--force] [--confirm] [--confirm-real]");
    noMoreThan(2, parsed.positionals, "settings set <key> <json-value> [--force] [--confirm] [--confirm-real]");
    // readRelays stays the API's to refuse: it says why the CLI does not follow it.
    const api = key === "readRelays" ? undefined : await engineApi();
    const kind = api && checkSettingKey(key, api.SETTABLE);
    // `-`, or no value on a pipe: the value from stdin, out of ps and the shell's history (a TURN password).
    const { value, warning } = await settingValue(key, given, readStdin, process.stdin.isTTY === true, (note) => process.stderr.write(`ghostly: ${note}\n`));
    if (warning) process.stderr.write(`ghostly: ${warning}\n`);
    let parsedValue: unknown;
    try { parsedValue = JSON.parse(value); } catch { parsedValue = value; }
    // A text setting (nick) keeps the word as given when it reads as JSON of another kind (2024, true, null).
    if (kind === "string" && typeof parsedValue !== "string") parsedValue = value;
    if (kind) checkSettingValue(key, kind, parsedValue, value, api && Object.hasOwn(api.SETTING_MAX, key) ? api.SETTING_MAX[key] : undefined);
    const force = parsed.options.force === true ? { force: true } : {};
    // Loosening the escrow owner gate (escrowGate.ts): --confirm, and --confirm-real while Mainnet (Beta) escrow is on.
    const confirm = { ...(parsed.options.confirm === true && { confirm: true }), ...(parsed.options["confirm-real"] === true && { confirmReal: true }) };
    const params = { [key]: parsedValue, ...force, ...confirm };
    printAnswer(await withSession(g, (s) => s.call("settings.set", params), { offline: LOCAL_SETTINGS.has(key), deferChats: readsNoHistory("settings.set", params) }) as Record<string, unknown>);
    return;
  }
  throw unknownCommand("settings", sub);
}

async function textCommand(name: string, argv: string[]): Promise<void> {
  const spec = TEXT_COMMANDS[name];
  const parsed = parseArgs(argv, spec.options, idSlot(spec), { command: name, text: true });
  const g = globals(parsed);
  pretty = g.pretty;
  const [target, ...rest] = parsed.positionals;
  // `edit` names the message before the text.
  const [message, ...words] = spec.message ? rest : [undefined, ...rest];
  if (!target || (spec.message && !message)) throw new CliError("usage", `Missing <${target ? "message" : spec.target}>: ghostly ${spec.usage}`);
  // Before stdin is read and the profile opens: the API's own check answered once a one-shot was online (exit 1).
  timeout(parsed.options);
  if (spec.target === "group") listAtMost(parsed.options, "mention");
  // Empty (an unset variable in a script), it sent a plain message: an id the chat lacks is exit 3.
  if (parsed.options.reply === "") throw new CliError("usage", "--reply needs a message id");
  // Stdin only when no text word was given at all: `send bob "$line"` with an empty line is no text, not the rest of stdin.
  let text = words.join(" ");
  if (parsed.options.text !== undefined) {
    if (text || parsed.options.stdin) throw new CliError("usage", "Give the text once: as arguments, --text or stdin");
    text = String(parsed.options.text);
  } else if (parsed.options.stdin || (words.length === 0 && !process.stdin.isTTY)) {
    if (text) throw new CliError("usage", "Give the text as arguments or on stdin, not both");
    // What the note and the give-up name: the command as typed (a name with a space, quoted).
    const typed = [name, ...[target, ...(message !== undefined ? [message] : [])].map((word) => /^[\w@.:+-]+$/.test(word) ? word : `'${word.replaceAll("'", "'\\''")}'`)].join(" ");
    text = await textFromStdin(readStdin, typed, parsed.options.stdin === true, (note) => process.stderr.write(`ghostly: ${note}\n`));
  }
  if (!text.trim()) throw new CliError("usage", `No text: ghostly ${spec.usage}`);
  const params: Record<string, unknown> = { [spec.target]: target, text, force: parsed.options.force === true, ...(message !== undefined && { message }) };
  if (spec.target === "group") params.mentions = parsed.options.mention ?? [];
  if (parsed.options.reply !== undefined) params.reply = parsed.options.reply;
  if (!spec.message) Object.assign(params, (await import("./buttons")).buttonsOf(parsed.options));
  print(await withSession(g, (s) => {
    // The wait is the API's own when none is given: a one-shot's in a chat stays until the message went out or the edit
    // was confirmed, but not on a chat nobody joined yet. A group has no receipts: `--wait sent` waits until an edge took
    // it. None by default.
    if (parsed.options.wait !== undefined) params.wait = parsed.options.wait;
    if (parsed.options.timeout !== undefined) params.timeout = parsed.options.timeout;
    return s.call(spec.method, params);
  }, { deferGroups: spec.target === "chat", deferChats: spec.target === "chat" || oneGroupOnly(spec.method) }));
}

/**
 * `identity add`: a proof. An in-app signer finishes in this one command (what it waits on is printed to stderr as it
 * comes); a tool or a published record answers with the statement, and `identity complete` finishes it later, in the
 * same daemon.
 */
async function identityAddCommand(argv: string[]): Promise<void> {
  const parsed = parseArgs(argv, {
    signer: { type: "string", description: "" }, field: { type: "list", description: "" }, stdin: { type: "boolean", description: "" }, days: { type: "number", description: "" }, timeout: { type: "number", description: "" },
  }, undefined, { command: "identity add" });
  const g = globals(parsed);
  pretty = g.pretty;
  const [provider, ...subject] = parsed.positionals;
  if (!provider) throw new CliError("usage", "Missing <provider>: ghostly identity add <provider> [subject] [--signer id] [--field name=value]... [--stdin] [--days n] [--timeout s]");
  // Before the profile opens, as a usage error that names the flag: the API's own check answered once it had opened, in
  // its parameter's words ("days must be a number from 1 to 365"), and `--days 1.5` got past it to the engine's.
  inRange(parsed.options, "timeout", "a number of seconds", 5, 3600);
  const items = (parsed.options.field as string[] | undefined) ?? [];
  const known = parsed.options.days !== undefined || items.length
    ? (await import("@ghostly/browser/proofs/registry")).IDENTITY_PROVIDERS.find((p) => p.id === provider)
    : undefined;
  // The most days are the provider's; an unknown provider is the API's to name.
  if (known && parsed.options.days !== undefined) inRange(parsed.options, "days", "a whole number", 1, known.validity.maxDays, true);
  // A signer's secret (a bunker:// link) on the command line shows in ps for as long as the approval is waited for.
  const { fields, warning } = await identityFields(items, parsed.options.stdin === true, identitySecretFields(known, parsed.options.signer as string | undefined), readStdin, process.stdin.isTTY === true);
  if (warning) process.stderr.write(`ghostly: ${warning}\n`);
  // A name the signer does not take (`--field nope=1` to ssh-keygen, a misspelt `bunkr`), or no subject for a proof made
  // in two steps (`identity add ssh`), refused before the profile opens.
  if (Object.keys(fields).length || !subject.length) (await import("./identities")).checkIdentityAdd(provider, parsed.options.signer as string | undefined, subject.join(" ") || undefined, fields);
  // This call's own id: the daemon's watcher hears every proof's wait, and prints only this one's.
  const request = randomUUID();
  const params ={ provider, subject: subject.join(" ") || undefined, signer: parsed.options.signer, fields, days: parsed.options.days, timeout: parsed.options.timeout, request };
  const tell = (event: GhostlyEvent) => {
    const lines = identityWaitLines(event, request, process.stderr.isTTY === true);
    if (lines) process.stderr.write(lines);
  };
  const addThroughDaemon = async (client: DaemonClient) => {
    await warnVersion(client);
    const watcher = await connectDaemon(g.paths);
    await watcher?.subscribe(undefined, tell);
    try { print(await client.call("identity.add", params)); } finally { client.close(); watcher?.close(); }
  };
  requireProfile(g);
  const client = await connectDaemon(g.paths);
  if (client) { await addThroughDaemon(client); return; }
  const [, { callApi, checkOneShotIdentityAdd }] = await Promise.all([engineHost(), engineApi()]);
  // Every refusal `identity.add` gives before a signer runs, checked before the profile opens: an app-only or unknown
  // signer, a missing or malformed bunker link, a bad subject or Pubky's timeout started every saved chat first. A
  // two-step proof needs a daemon, so it opens offline only to hand off if one is starting; an in-app proof leaves
  // every saved chat and group unstarted.
  const { inApp } = checkOneShotIdentityAdd(params);
  const host = await openOneShot(g, { deferChats: true, deferGroups: true, ...(!inApp ? { offline: true } : {}) });
  if (host instanceof DaemonClient) { await addThroughDaemon(host); return; }
  if (!inApp) {
    await host.close();
    throw new CliError("unavailable", "A proof made in two steps waits in the daemon between them: start `ghostly daemon --detach`, then run this again");
  }
  const off = host.ctx.hub.onEvent(tell);
  try {
    print(await callApi(host.ctx, "identity.add", params));
  } finally { off(); await host.close(); }
}

async function tableCommand(name: string, argv: string[]): Promise<void> {
  const command = COMMANDS[name];
  const parsed = parseArgs(argv, command.options ?? {}, idSlot(command), { command: name, text: takesText(command), number: numberSlot(command) });
  const g = globals(parsed);
  pretty = g.pretty;
  const args = positionals(command, parsed.positionals);
  if (command.run) {
    printAnswer(await command.run(parsed, args));
    return;
  }
  const params = command.params?.(parsed, args) ?? {};
  for (const key of Object.keys(params)) if (params[key] === undefined) delete params[key];
  // `events` and `chat history --translate`: added here, where the runtime is, to the answer the daemon gave.
  const translator = await translatorFor(parsed.options.translate, g.home);
  // Evidence is read here, where the file is: the daemon runs elsewhere.
  const pipedEvidence = command.method === "identity.complete" && !params.evidenceFile && !params.stdin && process.stdin.isTTY !== true;
  if (command.method === "identity.complete") {
    if (params.evidenceFile) {
      try { params.evidence = readInput(params.evidenceFile as string); } catch (error) { throw localFileError(error, params.evidenceFile as string) ?? error; }
    }
    else if (params.stdin) params.evidence = await evidenceFromStdin(readStdin, String(params.draft), process.stdin.isTTY === true);
    delete params.evidenceFile; delete params.stdin;
  }
  if (command.method === "x401.credential.add") {
    // Nothing read is said of the file or stdin given, not as the API's missing `credential`; nothing on stdin (or a
    // terminal) as a join or a redeem says it, a usage error.
    try { params.credential = params.file === "-" ? await credentialFromStdin(readStdin, process.stdin.isTTY === true) : readInput(params.file as string); }
    // A file not there, a folder, one not allowed: said as every other file the CLI reads.
    catch (error) { throw (error instanceof CliError && error) || secretFileError(error, params.file as string, "<file>", "the SD-JWT VC the issuer sent, or - to read it from stdin") || new CliError("usage", `Cannot read the credential: ${error instanceof Error ? error.message : String(error)}`); }
    if (!params.credential) throw new CliError("bad_request", `${params.file as string} is empty: it holds the SD-JWT VC the issuer sent`);
    delete params.file;
  }
  if (command.method === "companion.on" && params.secretFile !== undefined) {
    const file = params.secretFile as string;
    let rawSecret: string;
    try {
      if (file === "-") {
        if (process.stdin.isTTY === true) throw new CliError("usage", "Missing device-set secret: pipe it in (… | ghostly companion on --secret-file -) or give a file path");
        rawSecret = await readStdin();
      } else {
        rawSecret = readInput(file);
      }
    } catch (error) {
      throw (error instanceof CliError && error) || secretFileError(error, file, "--secret-file", "the 32-byte device-set secret, or - to read it from stdin") || new CliError("usage", `Cannot read --secret-file: ${error instanceof Error ? error.message : String(error)}`);
    }
    const cleanedSecret = rawSecret.trim();
    if (!cleanedSecret) throw new CliError("bad_request", `${file === "-" ? "stdin" : file} is empty: expected a 32-byte base64url or hex secret`);
    params.deviceSetSecret = cleanedSecret;
    delete params.secretFile;
  }
  if (command.method === "escrow.propose") {
    if (params.termsFile !== undefined) {
      if (params.terms !== undefined || params.stdin) throw new CliError("usage", "Give contract terms once: --terms, --terms-file or --stdin");
      try { params.terms = readInput(params.termsFile as string); } catch (error) { throw localFileError(error, params.termsFile as string) ?? error; }
      delete params.termsFile;
    } else if (params.stdin) {
      if (params.terms !== undefined) throw new CliError("usage", "Give contract terms once: --terms or --stdin");
      params.terms = await readStdin();
      delete params.stdin;
    }
  } else if (command.method === "escrow.fund" && params.stdin) {
    if (params.txHex !== undefined) throw new CliError("usage", "Give raw transaction hex once: --tx-hex or --stdin");
    params.txHex = (await readStdin()).trim();
    delete params.stdin;
  } else if ((command.method === "escrow.dispute" || command.method === "escrow.cancel") && params.stdin) {
    if (params.reason !== undefined) throw new CliError("usage", "Give --reason or --stdin, not both");
    params.reason = (await readStdin()).trim();
    // A dispute needs its reason: nothing on stdin was the API's "reason is required" (exit 1) after the profile opened.
    if (!params.reason && command.method === "escrow.dispute") throw new CliError("usage", `Missing --reason: nothing came on stdin; give the reason there (… | ghostly escrow dispute ${String(params.escrow)} --stdin) or as --reason <text>`);
    delete params.stdin;
  } else if (command.method === "escrow.market.post" && params.stdin) {
    if (params.description !== undefined) throw new CliError("usage", "Give --description or --stdin, not both");
    params.description = (await readStdin()).trim();
    delete params.stdin;
  }
  // Before stdin adds its own: only the --value names came on the command line.
  const lineValues = command.method === "wallet.create" ? Object.keys((params.values as Record<string, string> | undefined) ?? {}) : [];
  const secretWarning = await secretsFromStdin(command.method, params, readStdin, process.stdin.isTTY === true, (note) => process.stderr.write(`ghostly: ${note}\n`));
  if (secretWarning) process.stderr.write(`ghostly: ${secretWarning}\n`);
  const result = await withSession(g, async (s) => {
    if (lineValues.length) {
      // Which fields are secret is the source's form, in the engine.
      const list = await s.call("wallet.list", { network: params.network ?? "testnet" }).catch(() => undefined);
      const warning = secretValuesWarning(list, params.type, params.provider, lineValues);
      if (warning) process.stderr.write(`ghostly: ${warning}\n`);
    }
    const result = await (pipedEvidence
      ? completeWithPipedEvidence((p) => s.call(command.method, p), params, readStdin, (note) => process.stderr.write(`ghostly: ${note}\n`))
      : s.call(command.method, params)) as Record<string, unknown>;
    // A one-shot join leaves once the contact can be reached: its answer has to be out first.
    if (command.method === "invite.join" && s.mode === "one-shot") {
      const joined = await oneShotJoinWait(s, result, typeof params.label === "string" ? params.label : undefined);
      if (joined.note) process.stderr.write(`ghostly: ${joined.note}\n`);
      return joined.answer;
    }
    return result;
  }, { deferGroups: chatOnly(command.method, params) || newChatOnly(command.method), deferChats: oneChatOnly(command.method, params) || oneGroupOnly(command.method) || groupFileOnly(command.method, params) || newGroupOnly(command.method) || readsNoHistory(command.method, params), offline: offlineCall(command.method, params) }, { method: command.method, params });
  if (translator) {
    try { printAnswer(await (await import("./translate")).translateAnswer(result, translator)); } finally { translator.close(); }
    return;
  }
  printAnswer(result);
}

/**
 * `call pipe`: a call's audio socket bridged to stdin and stdout, for shell pipelines. stdout carries audio only (the
 * contact's, raw PCM); what the command says goes to stderr. It ends when the call does.
 */
async function callPipeCommand(argv: string[]): Promise<void> {
  failures = process.stderr;
  const parsed = parseArgs(argv, {}, idSlot({ args: ["call...?"] }), { command: "call pipe" });
  const g = globals(parsed);
  const ref = callRef(parsed.positionals.length ? parsed.positionals.join(" ") : undefined, "call pipe [<chat|call>]");
  const client = await connectDaemon(g.paths);
  if (!client) throw new CliError("unavailable", `No daemon runs profile ${g.profile}: calls need one (ghostly daemon --detach)`);
  let call: { call: string; audio: { socket: string; token: string; rate: number } | null };
  // The connection stays: the call's end comes on it with its reason, so the pipe says why it leaves (the call ended,
  // or another program took its audio). It left with exit 0 and no word for either.
  // The daemon gone (it stopped or died): it ends its connections before its calls, so no reason comes after it.
  let reason: string | null = null, heard: (() => void) | null = null, daemonGone = false;
  try {
    call = await client.call("call.get", ref ? { call: ref } : {}, { timeoutMs: ANSWER_MS }) as typeof call;
    if (!call.audio) throw new CliError("unavailable", "That call has no audio yet: answer it first");
    const id = call.call;
    // A close of the pipe's own (its `call.get` in `whyClosed` timed out on a daemon that is busy) is no daemon gone.
    await client.subscribe(undefined, (event) => {
      if (event.type !== "call.ended" || event.call !== id) return;
      reason = String(event.reason);
      heard?.();
    }, (ownClose) => { if (!ownClose) daemonGone = true; heard?.(); });
  } catch (error) {
    client.close();
    throw error;
  }
  const audio = call.audio;
  const socket = connect(audio.socket);
  // The call ended between `call.get` and here: its socket is gone, or a file stays where nothing listens. It said
  // "No such file or folder: the path", or Node's raw "connect ECONNREFUSED …".
  await new Promise<void>((resolve, reject) => { socket.once("connect", resolve); socket.once("error", reject); }).catch((error: unknown) => {
    client.close();
    const code = (error as { code?: unknown }).code;
    throw code === "ENOENT" || code === "ECONNREFUSED" ? new CliError("not_found", `No call ${call.call}: it ended (ghostly call list)`) : error;
  });
  // The call's token first: until it comes, the socket is nobody's (WISP 1100 § Calls).
  socket.write(`${audio.token}\n`);
  process.stderr.write(`ghostly: call ${call.call}: s16le mono ${audio.rate} Hz on stdin/stdout\n`);
  // A clip that ends (`ffmpeg -t 3 … | ghostly call pipe`) is queued and played, and the contact's audio goes on
  // coming: the end of stdin never closes the socket, whose daemon side would close the call's audio with it.
  process.stdin.pipe(socket, { end: false });
  // Nobody reads the contact's audio any more (`call pipe | head -c …`, a player closed): the pipe leaves, exit 0, and
  // the call goes on (another program may take its audio). It died on an EPIPE nobody handled, with a stack trace.
  let readerGone = false;
  onReaderGone(() => {
    readerGone = true;
    process.stderr.write(`ghostly: call ${call.call}: nothing reads its audio any more; the call goes on\n`);
    socket.destroy();
  });
  // Ctrl-C stops the pipe, not the call: it says so, with how to end the call, and leaves with 130 as a command stopped
  // with Ctrl-C does. It died by the signal with no word, and the contact went on hearing silence.
  let stopped = false;
  process.once("SIGINT", () => {
    stopped = true;
    const words = `stopped (Ctrl-C); the call goes on (ghostly call hangup ${call.call} ends it)`;
    process.stderr.write(`ghostly: call ${call.call}: ${words}\n`);
    failures.write(jsonOut({ error: new CliError("interrupted", words[0].toUpperCase() + words.slice(1)).toJSON() }, pretty ? 2 : undefined) + "\n");
    socket.destroy();
    client.close();
    exit(EXIT.interrupted);
  });
  socket.pipe(process.stdout);
  socket.on("close", () => void (async () => {
    if (stopped) return;
    if (!readerGone) process.stderr.write(`ghostly: call ${call.call}: ${await whyClosed()}\n`);
    client.close();
    exit(0);
  })());
  socket.on("error", () => exit(1));

  /** Why the daemon closed the call's socket: a call still on gave it to another program; one gone ended. */
  async function whyClosed(): Promise<string> {
    if (reason === null) {
      // The call leaves the daemon's calls before its socket closes, and call.ended comes once the contact is told.
      const on = await client!.call("call.get", { call: call.call }, { timeoutMs: 5000 }).then(() => true, () => false);
      if (on && reason === null) return "another program took its audio; the call goes on";
      // Not once the daemon is gone: nothing would come, and the timer alone held nothing open (it left with no word).
      if (reason === null && !daemonGone) await new Promise<void>((resolve) => { heard = resolve; setTimeout(resolve, 3000).unref(); });
    }
    if (reason === null && daemonGone) return "the call ended: its daemon stopped (ghostly daemon --detach starts it again)";
    return reason === null ? "the call ended" : `the call ended (${reason})`;
  }
}

// ---------- entry ----------

/**
 * The command's words when the line asks for help (`help <words>`, or `--help`/`--help=true`/`-h` before any `--`), else
 * null. `--help=false` asks for none: the command runs. A `-h` or `--help` that is an option's value, as the parser
 * reads it (`profile set --name --help`, `edit … --text "$NEW"`), asks for none either: it printed the help with exit 0
 * and changed nothing. A `help` line takes the global options and its topic's own: any other option, or a global one
 * with no value or an empty one, is a usage error (thrown).
 */
function helpAsked(argv: readonly string[]): string[] | null {
  const end = argv.indexOf("--");
  const head = end === -1 ? argv : argv.slice(0, end);
  const words = (list: readonly string[]) => { const out: string[] = []; for (const word of list) { if (word.startsWith("-")) break; out.push(word); } return out; };
  if (head[0] === "help") {
    // A global option (and its value) between help and its words ends none of them: `help -p bot chat` is chat's help.
    const rest: string[] = [];
    for (let i = 1; i < head.length; i++) {
      const option = globalOption(head[i]);
      if (!option) rest.push(head[i]);
      else if (option.type !== "boolean" && !head[i].includes("=")) i++;
    }
    const topic = words(rest);
    // The rest of the line is parsed as every command's is: a global option with no value (`help -p`) or an unknown
    // one (`help --jsn chat`) is a usage error, not the whole command list. The topic's own options stay its words:
    // `help send --wait` is send's help, as `send --wait --help` is, and they name the option an unknown one meant.
    const own = Object.fromEntries(Object.entries(optionsOf(topic)).filter(([name]) => !Object.hasOwn(GLOBAL_OPTIONS, name)));
    const ownOption = (word: string) => {
      if (globalOption(word)) return false;
      if (/^-[^-]$/.test(word)) return Object.values(own).some((o) => o.short === word[1]);
      const name = word.startsWith("--") ? word.slice(2).split("=")[0] : undefined;
      return name !== undefined && (Object.hasOwn(own, name) || (name.startsWith("no-") && own[name.slice(3)]?.type === "boolean"));
    };
    // An own option's value is left out with it, taken as is even when it starts with `-` (`help send --reply -p` is
    // send's help, as `send --reply -p --help` is), as the branch below skips it. A global option keeps its value the
    // same way, as the topic loop above reads it: `help send -p --wait` is send's help for profile `--wait`.
    const line: string[] = [];
    for (let i = 1; i < head.length; i++) {
      const word = head[i];
      const global = globalOption(word);
      if (global) {
        line.push(word);
        if (global.type !== "boolean" && !word.includes("=") && i + 1 < head.length) line.push(head[++i]);
        continue;
      }
      if (!ownOption(word)) { line.push(word); continue; }
      const option = word.startsWith("--") ? own[word.slice(2)] : Object.values(own).find((o) => o.short === word[1]);
      if (!option || option.type === "boolean") continue;
      if (option.optionalValue && !(i + 1 < head.length && head[i + 1] !== "" && Number.isFinite(Number(head[i + 1])))) continue;
      i++;
    }
    const { options } = parseArgs(line, own, undefined, { command: "help" });
    // An empty one (`--profile="$P"`, P unset) too, in the words every command refuses it with (`globals`): help
    // answered with exit 0.
    if (options.home === "") ghostlyHome("");
    if (options.profile === "") currentProfile("", "");
    return topic;
  }
  const options = optionsOf(words(head));
  for (let i = 0; i < head.length; i++) {
    const word = head[i];
    if (word === "--help" || word === "--help=true" || word === "-h") return words(head);
    const option = word.startsWith("--") ? (word.includes("=") ? undefined : options[word.slice(2)]) : word.length === 2 && word.startsWith("-") ? Object.values(options).find((o) => o.short === word.slice(1)) : undefined;
    if (!option || option.type === "boolean") continue;
    if (option.optionalValue && !(i + 1 < head.length && head[i + 1] !== "" && Number.isFinite(Number(head[i + 1])))) continue;
    i++;
  }
  return null;
}

/**
 * The options of the command `words` name (its longest command), with the global ones: what takes a value on its line.
 * Every row with those words counts: `engine --list [--verbose]` is a row of its own beside `engine <method>`, and
 * `help engine --list --verbose` blamed --list.
 */
function optionsOf(words: readonly string[]): Record<string, OptionSpec> {
  for (let n = words.length; n > 0; n--) {
    const asked = words.slice(0, n).join(" ");
    const rows = helpRows().filter((r) => commandWords(r.usage).join(" ") === asked);
    if (rows.length) return Object.assign({ ...GLOBAL_OPTIONS }, ...rows.map((row) => row.options));
  }
  return GLOBAL_OPTIONS;
}

/** No profile yet in the Ghostly folder these global options name: `ghostly`'s first run there. */
function newHome(argv: readonly string[]): boolean {
  try {
    return listProfiles(ghostlyHome(parseArgs([...argv], {}).options.home as string | undefined)).length === 0;
  } catch {
    return false;
  }
}

export async function main(input: string[]): Promise<number> {
  const argv = liftGlobals(input);
  // Global options alone (`ghostly --pretty`, `ghostly -p bot`) name no command: lifted, one of them comes first.
  const helpFor = argv.length === 0 || globalOption(argv[0]) ? [] : helpAsked(argv);
  if (helpFor) { process.stdout.write((helpFor.length ? commandHelp(helpFor) : help(argv[0] !== "help" && newHome(argv))) + "\n"); return 0; }
  if (argv[0] === "--version" || argv[0] === "version") {
    // Global options come after the command once lifted: `--pretty` indents this answer too. Anything else is refused,
    // as every command refuses it: `version --json` (a typo) answered the version.
    const parsed = parseArgs(argv.slice(1), {}, undefined, { command: "version" });
    noMoreThan(0, parsed.positionals, "version");
    pretty = parsed.options.pretty === true;
    print({ version: VERSION });
    return 0;
  }
  const [first, second, third] = argv;
  const two = second && !second.startsWith("-") ? `${first} ${second}` : "";
  const three = two && third && !third.startsWith("-") ? `${two} ${third}` : "";
  // A command is one its table lists itself: every object has `constructor` and `toString`, which are no commands.
  const text = (name: string) => Object.hasOwn(TEXT_COMMANDS, name), table = (name: string) => Object.hasOwn(COMMANDS, name);
  // The word after `profile` or `settings` names its command unless it is an option (`ghostly --home x profile`, lifted
  // after it): that was "Unknown command: profile --home".
  const sub = two ? second : undefined, after = argv.slice(sub === undefined ? 1 : 2);
  if (first === "profile" && !table(two)) { await profileCommand(sub, after); return 0; }
  if (first === "daemon") { await daemonCommand(argv.slice(1)); return -1; }
  if (first === "listen") { await listenCommand(argv.slice(1)); return -1; }
  if (first === "engine") { await engineCommand(argv.slice(1)); return 0; }
  // A CLI profile is on this one device only: whatever follows `device`, the answer is why, and what to do instead.
  if (first === "device") throw new CliError("usage", `${SINGLE_DEVICE} (ghostly help device)`);
  if (first === "settings") { await settingsCommand(sub, after); return 0; }
  if (two === "identity add") { await identityAddCommand(argv.slice(2)); return 0; }
  if (two === "call pipe") { await callPipeCommand(argv.slice(2)); return -1; }
  if (three && table(three)) { await tableCommand(three, argv.slice(3)); return 0; }
  if (two && text(two)) { await textCommand(two, argv.slice(2)); return 0; }
  if (two && table(two)) { await tableCommand(two, argv.slice(2)); return 0; }
  if (text(first)) { await textCommand(first, argv.slice(1)); return 0; }
  if (table(first) && two && groupWithNoArguments(COMMANDS[first].usage)) throw unknownCommand(first, second);
  if (table(first)) { await tableCommand(first, argv.slice(1)); return 0; }
  // Lifting stopped at it: a word with a dash there is a mistyped global option, not a command (`-` and `--` are none).
  if (first.startsWith("-") && first !== "-" && first !== "--") throw unknownGlobalOption(first);
  throw unknownCommand(first, two ? second : undefined, three ? third : undefined);
}

/**
 * The app's words for a message action, and the command that does it here: someone coming from the app types `reply`
 * or `unpin` first, and "did you mean react?" for `unreact` added a reaction instead of taking one back.
 */
export const APP_WORDS: Readonly<Record<string, string>> = {
  "reply": "send <chat> --reply <message>",
  "unpin": "pin <chat> --remove",
  "unreact": "react <chat> <message> --remove",
  "delete": "message delete <chat> <message>",
  "history": "chat history <chat>",
  "message edit": "edit <chat> <message>",
  "message react": "react <chat> <message> <emoji>",
  "message pin": "pin <chat> <message>",
  "message forward": "forward <chat> <message> --to <chat>",
  // A group's pins are `pin <group>`, as a chat's are, and its members are in `group show`.
  "group pin": "pin <group> <message>",
  "group unpin": "pin <group> --remove",
  "group members": "group show <group>",
  // `group send` and its kin are under `group`; a chat's are top-level, so `chat send` names them.
  "chat send": "send <chat> [text...]",
  "chat edit": "edit <chat> <message>",
  "chat react": "react <chat> <message> <emoji>",
  "chat typing": "typing <chat>",
  "chat pin": "pin <chat> <message>",
  "chat forward": "forward <chat> <message> --to <chat>",
  "chat file": "file send <chat> <path>",
  "chat delete": "chat remove <chat> --yes",
  "group delete": "group forget <group> --yes",
  "group file": "file send <group> <path>",
  "chat unpin": "pin <chat> --remove",
  "chat reply": "send <chat> --reply <message>",
  "group forward": "forward <group> <message> --to <chat|group>",
  "group reply": "group send <group> --reply <message>",
};

/** The app's search (in a chat and in the chat list), which the CLI does not have: `chat history` and jq do it. */
const SEARCH = ["search", "chat search"];

/**
 * A command line that names no command. The words of a group (`ghostly chat`, `ghostly wallet frob`, `ghostly x401
 * credential`) are answered with the group's commands, as `ghostly help chat` lists them; before, it was only "Unknown
 * command: chat". The longest group the words name answers: `x401 credential frob` lists add, list and remove.
 * A word near one of them is a typo: `chat lst` and `sned hi` say the command meant (`chat list`, `send`) and its help.
 * A word another command does the work of (`group pin`, `DONE_ELSEWHERE`) names that command.
 */
export function unknownCommand(first: string | undefined, second?: string, third?: string): CliError {
  const asked = [first, second, third].filter((word): word is string => !!word);
  // The app's word for a message action (`unpin`, `message edit`) is no typo: the command that does it, with its options.
  const said = [asked.slice(0, 2).join(" "), asked[0]].find((words) => words !== undefined && (Object.hasOwn(APP_WORDS, words) || SEARCH.includes(words)));
  if (said && SEARCH.includes(said)) return new CliError("usage", `Unknown command: ${said} (the CLI has no search yet: ghostly chat history <chat> --limit n | jq …; ghostly help chat history)`);
  if (said) return new CliError("usage", `Unknown command: ${said} (ghostly ${APP_WORDS[said]}; ghostly help ${commandWords(APP_WORDS[said]).join(" ")})`);
  const all = helpRows().map((row) => commandWords(row.usage));
  const takes = (group: readonly string[]) => [...new Set(all.filter((words) => words.length > group.length && group.every((word, i) => words[i] === word)).map((words) => words[group.length]))];
  const meant = (typed: readonly string[], words: readonly string[]) => new CliError("usage", `Unknown command: ${typed.map(shownWord).join(" ")} (did you mean ${words.join(" ")}? ghostly help ${words.join(" ")})`);
  for (let depth = Math.min(asked.length, 2); depth >= 1; depth--) {
    const group = asked.slice(0, depth), name = group.join(" "), extra = asked[depth];
    const subs = takes(group);
    if (!subs.length) continue;
    const near = extra === undefined ? undefined : nearest(extra, subs);
    if (near) return meant([...group, extra!], [...group, near]);
    const list = `${subs.slice(0, -1).join(", ")}${subs.length > 1 ? " or " : ""}${subs.at(-1)}`;
    return new CliError("usage", extra ? `Unknown command: ${name} ${shownWord(extra)}: ghostly ${name} takes ${list} (ghostly help ${name})` : `ghostly ${name} takes a command: ${list} (ghostly help ${name})`);
  }
  // A first word that names no command: the words after it are its arguments (`sned hi`), unless they are a command
  // word of the one it meant (`chta list`).
  const near = asked[0] === undefined ? undefined : nearest(asked[0], takes([]));
  if (!near) return new CliError("usage", `Unknown command: ${asked[0] === undefined ? '""' : shownWord(asked[0])} (ghostly help)`);
  return asked[1] !== undefined && takes([near]).includes(asked[1]) ? meant(asked.slice(0, 2), [near, asked[1]]) : meant([asked[0]], [near]);
}

/** The command a group's word names (`profile set`), for its usage errors; the group itself for a word it does not take. */
function commandOf(group: string, sub: string | undefined): string {
  return sub !== undefined && helpRows().some((row) => commandWords(row.usage).join(" ") === `${group} ${sub}`) ? `${group} ${sub}` : group;
}

/** Leaves once what was printed reached stdout (a pipe drains asynchronously). */
function exit(code: number): void {
  process.stdout.write("", () => process.exit(code));
}

/**
 * Stdout is the command's answer and nothing else: one JSON object, or a stream of JSON lines. What the engine notes
 * as it works (a relay left alone for a minute, a wallet moved to its network's key) is written with `console.info`
 * and the like, which Node sends to stdout: a script reading the answer (`ghostly wallet list | jq`) then failed on a
 * line that is not JSON. Those notes go to stderr, where a daemon's log and a terminal still show them.
 */
export function notesToStderr(): void {
  for (const level of ["log", "info", "debug"] as const) console[level] = (...args: unknown[]) => { process.stderr.write(`${format(...args)}\n`); };
}

/** Runs the command line; `-1` from `main` means the process stays (a daemon, a listener). */
export async function run(argv: string[]): Promise<void> {
  notesToStderr();
  try {
    const code = await main(argv);
    if (code >= 0) exit(code);
  } catch (error) {
    const failure = asCliError(error);
    failures.write(jsonOut({ error: failure.toJSON() }, pretty ? 2 : undefined) + "\n");
    exit(EXIT[failure.code]);
  }
}
