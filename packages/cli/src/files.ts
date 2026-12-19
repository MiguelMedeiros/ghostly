import { execFile } from "node:child_process";
import { openAsBlob } from "node:fs";
import { access, constants, copyFile, link, open, rename, rm, stat, writeFile, type FileHandle } from "node:fs/promises";
import { basename, dirname, extname, join, resolve, sep } from "node:path";
import { GROUP_FILE_LIMITS, LIMITS, NO_PICTURE_METADATA, NO_AUDIO_METADATA, NO_VIDEO_METADATA, PLAYABLE_AUDIO, VOICE_LIMITS, baseMime, claimedTime, holdsFile, parseVoiceMeta, randomBytes, readImageMeta, sanitizeFileName, sanitizeMime, toBase64Url, voiceDownloadName, withoutAudioMetadata, withoutPictureMetadata, withoutVideoMetadata, type VoiceMeta } from "@ghostly/core";
import { FILE_BYTES_STEP, fileBytes, fileBytesOf, type FileBytes } from "@ghostly/browser/shared/fileBytes";
import { fileStore, type StoredFile } from "@ghostly/browser/shared/idb";
import { endedFileTransfer, removeStored, waitingGroupFile } from "@ghostly/browser/shared/storedFiles";
import type { EngineState, FileTransferView, GroupView, LinkView, MessageFile, StoredMessage } from "@ghostly/browser/shared/types";
import { groupFileId } from "@ghostly/browser/engine/groupFiles";
import { BLOCKED_FILE } from "@ghostly/browser/engine/fileDesk";
import { childEnv } from "./childEnv";
import { bool, chatOf, chatOrGroup, findChatOrGroup, groupById, groupPrefixed, keptForJoin, list, noFile, nobodyJoined, node, num, oneOf, oneShotWaits, sentAt, state, str, waitForState, type ApiContext, type Method, type Params } from "./apiKit";
import { dhtOnlyOf, groupSendRefused, notHere } from "./api";
import { writeAll } from "./backup";
import { CliError, transferFailure } from "./errors";
import { finished, underWay } from "./leftOnExit";
import { shellWord } from "./shellWord";
import { guardText } from "./secretGuard";
import { endTyping } from "./typing";
import { measureVoice } from "./voicePeaks";
import { fileWaitsNote } from "./waitNotice";
import { goesOn, reachesNobody, waitForGroupFrame } from "./waits";

/**
 * Files and voice notes in a chat (WISP 1100, phase 3), as the app's composer sends them (packages/browser
 * platform/services.ts `sendFile`): the bytes go into the profile's file store first, then the engine offers them.
 * Large files follow files/3: the receiving side's person (here, a command) accepts or declines each offer.
 *
 * In a group (WISP 503 · Group Files) the file is announced as a group message, and each member's app fetches the
 * bytes from whoever holds them: by itself up to the automatic limits, on `file accept` past them.
 */

const TYPES: Record<string, string> = {
  ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".gif": "image/gif", ".webp": "image/webp",
  ".pdf": "application/pdf", ".txt": "text/plain", ".md": "text/markdown", ".json": "application/json", ".csv": "text/csv",
  ".zip": "application/zip", ".mp3": "audio/mpeg", ".m4a": "audio/mp4", ".ogg": "audio/ogg", ".opus": "audio/ogg", ".wav": "audio/wav",
  ".aac": "audio/aac", ".flac": "audio/flac", ".oga": "audio/ogg", ".weba": "audio/webm",
  ".webm": "audio/webm", ".mp4": "video/mp4", ".mov": "video/quicktime",
  // As a browser's file picker types them: an .m4v or .ogv plays in the contact's app, not a file to download, and a
  // WMA's refusal (its tags are not removed) is an audio file's, not a video's.
  ".m4v": "video/x-m4v", ".ogv": "video/ogg", ".wma": "audio/x-ms-wma",
};

/** A voice note in an .mp4 is its sound in an MP4 box, as an .m4a: sent as audio/mp4, not as a video. */
export function mimeOf(path: string, given?: string, voice = false): string {
  const known = TYPES[extname(path).toLowerCase()];
  return sanitizeMime(given ?? (voice && known === "video/mp4" ? "audio/mp4" : known) ?? "application/octet-stream");
}

/**
 * The time a saved voice message is named from: its message's in the chat, as the apps' Download names it. The file's
 * own time is what its sender says (any safe integer, past Date's end too), taken only when no message is there and
 * a date can hold it; else when it was stored here.
 */
async function voiceTime(ctx: ApiContext, stored: { id: string; linkId: string; createdAt: number; metadata?: { timestamp: number } }): Promise<number> {
  // Past the newest, among the history's file rows only (the messages store's file index): the whole history, read for
  // each old voice message saved, held the daemon 0.8 s at 100,000 messages.
  const older = (linkId: string) => node(ctx).fileMessages(linkId);
  return (await findMessage(ctx, stored.linkId, (m) => m.file?.id === stored.id, older))?.timestamp ?? claimedTime(stored.metadata?.timestamp) ?? stored.createdAt;
}

/**
 * The message of a chat or a group (`group:<id>`) that `test` picks: looked for among its newest first, where the one a
 * command names almost always is, then among `older` (fewer rows than the whole history, where the message is known to
 * be among them) only when there are more.
 */
async function findMessage(ctx: ApiContext, linkId: string, test: (m: StoredMessage) => boolean, older: (linkId: string) => Promise<StoredMessage[]>): Promise<StoredMessage | undefined> {
  const page = await node(ctx).messagePage({ linkId, limit: 200 });
  const newest = page.messages.find(test);
  if (newest || !page.more) return newest;
  return (await older(linkId)).find(test);
}

/** A chat's files as the timeline shows them, with where each transfer stands (`transferOf`, by file id). */
export function filesOf(messages: { id: string; file?: MessageFile; sender: string; timestamp: number }[], transferOf: (fileId: string, file: MessageFile) => unknown) {
  return messages.filter((m) => m.file).map((m) => ({
    messageId: m.id, from: m.sender, timestamp: m.timestamp,
    file: { id: m.file!.id, name: m.file!.name, size: m.file!.size, mime: m.file!.mime, ...(m.file!.voice ? { voice: m.file!.voice } : {}), ...(m.file!.image ? { image: m.file!.image } : {}) },
    transfer: transferOf(m.file!.id, m.file!) ?? null,
  }));
}

/**
 * A file's size as a person reads it: "40 MB", "26.2 MB"; under a megabyte "49 KB" or "512 B", as a nearly full disk's
 * room is met (`noRoomWords`): "0 MB free" beside "(0.1 MB)" said neither. `round` is the way to the step: up for
 * what a file needs and down for the room, so a file that does not fit never reads as if it did. The unit is chosen
 * after it, so 999_001 B needed reads "1 MB", not "1000 KB".
 */
const megabytes = (size: number, round = Math.round) => {
  if (size < 1000) return `${size} B`;
  const kb = round(size / 1000);
  return kb < 1000 ? `${kb} KB` : `${round(size / 100_000) / 10} MB`;
};

/**
 * Where an unfinished transfer stands, in words, for a person reading a timeout: the stage's id ("asking", "waiting")
 * stays in `details.stage` for a bot. A group's file says why it waits (`note`), as the app does.
 */
function stageWords(transfer: FileTransferView, dhtOnly?: string): string {
  switch (transfer.stage) {
    case "preparing": return "getting it ready to send";
    case "waiting": return transfer.note ?? dhtOnly ?? "waiting for a connection to the contact";
    case "asking": return transfer.direction === "in" ? "waiting for you to take it (file accept)" : "waiting for the contact to take it";
    case "queued": return "waiting its turn";
    case "paused": return transfer.blocked ? "held: you blocked this contact (unblock them to receive it)" : transfer.pausedBy === "peer" ? "paused by the contact" : "paused here (file resume)";
    case "verifying": return "every byte here, checking it";
    default: return String(transfer.stage);
  }
}

/**
 * A transfer that waits for a person's decision (`asking`), with whose: `me` (`file accept` takes it here) or `contact`
 * (theirs). A received file's `transferring` alone read as if it were moving. One that waits in a chat on the DHT only
 * (`dhtOnly`, `fileWaitsLive`) waits for whoever keeps it there (`me` when this side does), said in its `note`. One that
 * failed for want of room here says so in the CLI's words, with `reason: "no_space"` (`transferFailure`).
 */
function withWaitingFor<T extends FileTransferView>(transfer: T | undefined, group: boolean, dhtOnly?: { note: string; mine: boolean }): (T & { waitingFor?: "me" | "contact"; reason?: "no_space" }) | undefined {
  if (transfer?.state === "failed") { const said = transferFailure(transfer.error, group); return said.reason ? { ...transfer, ...said } : transfer; }
  if (transfer?.state !== "transferring") return transfer;
  if (transfer.stage === "waiting" && dhtOnly) return { ...transfer, waitingFor: dhtOnly.mine ? "me" : "contact", note: transfer.note ?? dhtOnly.note };
  if (transfer.stage !== "asking") return transfer;
  return { ...transfer, waitingFor: transfer.direction === "in" ? "me" : "contact" };
}

/**
 * Why a file in a 1:1 chat waits however long a command waits for it (waitNotice.ts `fileWaitsNote`), or undefined: the
 * chat is on the DHT only, and a file goes on a live session only. Read as the chat is now. `ref`: how the commands it
 * names call the chat. A chat nobody joined says that instead (`keptForJoin`). One that holds the file for the contact
 * (WISP 404, on the DHT only too) sends it without a live session, as fileOps.ts `sendFile` decides by the same rule
 * (`holdsFile`, a video's poster counted): nothing said.
 */
function fileWaitsLive(ctx: ApiContext, linkId: string, ref: string, file: { size: number; video?: { poster?: string } }): string | undefined {
  const link = node(ctx).chatView(linkId);
  if (link?.textDelivery === "hold" && holdsFile(file)) return undefined;
  return link && !nobodyJoined(link) ? fileWaitsNote(dhtOnlyOf(link, ctx), ref) : undefined;
}

/**
 * A wait for a file of mine in a 1:1 chat that ended short (`file send --wait sent`, a forwarded file's copy): the file
 * is kept in the chat, going on as a text does (waits.ts), said so with its ids. In a chat on the DHT only it does not go
 * by itself: said why, and what ends it (`fileWaitsLive`), in its words and in `details.note` for a bot. Anything else is
 * the error as it was.
 */
export function fileKept(ctx: ApiContext, error: unknown, at: { linkId: string; ref: string; messageId: string; file: { id: string; size: number; video?: { poster?: string } } }): unknown {
  if (!(error instanceof CliError) || error.code !== "timeout") return error;
  const note = fileWaitsLive(ctx, at.linkId, at.ref, at.file);
  // Said already where the transfer stands (`file wait`'s timeout), it is not said twice.
  const why = !note ? ` and ${goesOn(ctx, at.linkId)}` : error.message.includes(note) ? "" : `. ${note}`;
  return new CliError("timeout", `${error.message}. It is kept here${why}`, { ...error.details, chat: at.linkId, messageId: at.messageId, file: at.file.id, ...(note && { note }) });
}

/**
 * The chat or the group a file command names (`findChatOrGroup`). A chat's id, or a group's as `group:<id>`, is built
 * alone, as `chatOrGroup` finds them; any other ref reads the whole list. `file send` built every chat's view for each
 * file a bot sent by the id its events give (~10 ms at 1,000 chats).
 */
function chatOrGroupOf(ctx: ApiContext, params: Params): { link: LinkView } | { group: GroupView } {
  const ref = str(params, "chat", true);
  const link = node(ctx).chatView(ref);
  if (link) return { link };
  const groupRef = groupPrefixed(ref);
  const group = groupRef === null ? undefined : groupById(ctx, groupRef);
  if (group) return { group };
  const { links, groups } = state(ctx);
  return findChatOrGroup(links, groups, ref);
}

/** A file's transfer as the engine holds it (what a state copies as `transfers`), without building every chat's view. */
const transferOf = (ctx: ApiContext, fileId: string): FileTransferView | undefined => node(ctx).transfers.get(fileId);
/** A file record's transfer (from before this run, or a restart's), read as a view: it has no stage or direction. */
const recordView = (stored: StoredFile | undefined): FileTransferView | undefined => stored?.transfer as FileTransferView | undefined;

/**
 * A file a light backup left out (WISP 05 § Light backups): its record is marked, and its bytes are not here. It is not
 * in this backup for every file command, never a file all here to save, list as done, or ask for again. One coming to
 * this device that the engine has under way again (still coming when the backup was made) is not: it comes whole, and
 * the mark goes then. A sent one stays left out: its bytes were only here, and nothing brings them back.
 */
const leftOutOf = (ctx: ApiContext, stored: StoredFile | undefined): boolean =>
  !!stored?.leftOut && (stored.direction === "out" || transferOf(ctx, stored.id)?.state !== "transferring");
const notInBackup = () => new CliError("not_found", "Not in this backup: the light backup this profile was restored from left the file out");

/**
 * What a file id may start with as its chat's or group's: the id before each `-in-` or `-out-` in it, shortest first
 * (an id may hold a dash, and so may the file id's random end).
 */
const ownerIds = (fileId: string): string[] => [...fileId.matchAll(/-(?=(?:in|out)-)/g)].map((m) => fileId.slice(0, m.index));

/**
 * The chat or group a file belongs to: a file id starts with its chat's id (a group's file with `group-<id>-`), so it
 * may be left out; given, it must be the file's own. `where` is what the answer names it by. Found by that id, its view
 * alone: every chat's and group's was built for it (`file accept`, `wait`, `save <chat>`), 30-80 ms at 2,000 chats.
 */
function fileChat(ctx: ApiContext, params: Params, fileId: string): { linkId: string; where: { chat: string } | { group: string } } {
  const ids = ownerIds(fileId);
  const groupId = ids.filter((id) => id.startsWith("group-")).map((id) => id.slice("group-".length)).find((id) => !!groupById(ctx, id));
  if (groupId) {
    const named = params.chat === undefined ? undefined : chatOrGroup(ctx, str(params, "chat", true));
    if (named && !(named.group && named.id === groupId)) throw noFile(fileId, { group: named.group, ref: str(params, "chat", true) });
    return { linkId: `group:${groupId}`, where: { group: groupId } };
  }
  // A group named here is one the file is not of: it may name a group's file (`help file`), so the file is what is
  // wrong, not the group (it read "is a group, not a chat", the 1:1 commands' refusal).
  let link: LinkView | undefined;
  if (params.chat === undefined) link = ids.map((id) => node(ctx).chatView(id)).find((view) => view !== undefined);
  else try { link = chatOf(ctx, params); } catch (error) {
    if (error instanceof CliError && error.code === "not_found" && typeof error.details?.group === "string") throw noFile(fileId, { group: true, ref: str(params, "chat", true) });
    throw error;
  }
  if (!link) throw noFile(fileId);
  if (!fileId.startsWith(`${link.id}-`)) throw noFile(fileId, { group: false, ref: str(params, "chat", true) });
  return { linkId: link.id, where: { chat: link.id } };
}

const VOICE_MINUTES = VOICE_LIMITS.maxDurationMs / 60_000;

/**
 * `--voice [ms] [--peaks …]`: the voice description, its length and waveform measured from the sound when not given.
 * A file that is not a voice note is refused naming what is wrong with it: empty, not audio, too long.
 */
async function voiceOf(params: Params, path: string, mime: string, size: number): Promise<{ voice?: VoiceMeta; warning?: string }> {
  if (params.voice === undefined) return {};
  const name = basename(path);
  if (!size) throw new CliError("bad_request", `${name} is empty: a voice note is audio`);
  if (!PLAYABLE_AUDIO.test(baseMime(mime))) throw new CliError("bad_request", `${name} is ${mime}, not audio (webm, ogg, opus, mp4, m4a, mpeg, aac, wav or flac)`);
  // Without a length or a waveform, both are measured from the sound, as the apps measure their recordings.
  const given = params.voice === true ? undefined : num(params, "voice", 0, { min: 1 });
  let duration = given;
  let peaks = list(params, "peaks").map(Number);
  let warning: string | undefined;
  if (duration === undefined || !peaks.length) {
    const measured = await measureVoice(path);
    if ("voice" in measured) {
      duration ??= measured.voice.duration;
      if (!peaks.length) peaks = measured.voice.peaks;
    } else if (measured.notSound) {
      // A length given for it would send a voice note that cannot play.
      throw new CliError("bad_request", `${name} is not audio (${measured.problem})`);
    } else if (duration === undefined) {
      throw new CliError("bad_request", `Could not measure the voice note (${measured.problem}): give its length as --voice <ms>`);
    } else warning = `Sent without a waveform: could not read the sound (${measured.problem})`;
  }
  const voice = parseVoiceMeta({ duration, peaks: peaks.length ? peaks : new Array(VOICE_LIMITS.bars).fill(0) }, mime);
  if (voice) return { voice, ...(warning ? { warning } : {}) };
  // A length past the limit (with the moment a recorder takes to stop), or else a waveform the voice note does not take.
  if (duration! > VOICE_LIMITS.maxDurationMs + 5_000) {
    throw new CliError("bad_request", given === undefined
      ? `${name} is longer than ${VOICE_MINUTES} minutes: a voice note is at most ${VOICE_MINUTES}`
      : `A voice note is at most ${VOICE_MINUTES} minutes (${VOICE_LIMITS.maxDurationMs} ms), not ${given} ms`);
  }
  throw new CliError("bad_request", `A voice note's waveform is 1 to ${VOICE_LIMITS.maxBars} peaks from 0 to 255`);
}

/**
 * The file at `path` as it is sent, as the apps send it (platform/services.ts `sendable`): a picture, an MP4 or
 * QuickTime video or an audio file without its metadata (where it was taken or recorded, the device, the time, an
 * audio file's tags), before its size is read and its digest computed. One whose metadata cannot be removed is
 * refused, never sent as it was. A voice note is a file made anywhere, so its tags go too.
 */
async function sendable(path: string, mime: string): Promise<Blob> {
  const source = await openAsBlob(path, { type: mime });
  try {
    return await withoutPictureMetadata(source, mime) ?? await withoutVideoMetadata(source, mime) ?? await withoutAudioMetadata(source, mime) ?? source;
  } catch (error) {
    if (error instanceof Error && [NO_PICTURE_METADATA, NO_VIDEO_METADATA, NO_AUDIO_METADATA].includes(error.message)) throw new CliError("refused", error.message);
    throw error;
  }
}

/**
 * A read of the file at `path` through the Blob `openAsBlob` gave it. Node refuses every read of that Blob once the file
 * changed on disk (it grew, shrank or was written again: a log still written to, a file being saved), with a bare
 * DOMException "The blob could not be read" that named neither the file nor why, as `engine`. Said with its path, as
 * `unavailable`: sent again once nothing writes to it, it goes, and nothing of this try was kept (`stage` removes its copy).
 */
async function whileUnchanged<T>(path: string, read: () => Promise<T>): Promise<T> {
  try { return await read(); } catch (error) {
    if (error && typeof error === "object" && (error as { name?: unknown }).name === "NotReadableError") {
      throw new CliError("unavailable", `${path} changed while it was being sent: send it again once nothing is writing to it`, { reason: "file_changed", path });
    }
    throw error;
  }
}

/**
 * The file copied into the profile (`stage`) for a send whose client is still there to hear of it (`CallScope.gone`).
 * Ctrl-C on `file send` through a daemon, while a large file was copied in (seconds per GiB), said "stopped before the
 * command answered"; the daemon went on, and the file went to the contact a moment later. Sent again, it went twice.
 * The copy stops at its next step, and what was copied is removed: nothing is in the chat, nothing goes.
 */
async function stageWhileAsked(bytes: FileBytes, id: string, path: string, source: Blob, gone: AbortSignal | undefined): Promise<string> {
  const stillAsked = () => {
    if (gone?.aborted) throw new CliError("interrupted", "The file was not sent: the command that sent it went away before it was copied in");
  };
  const digest = await whileUnchanged(path, () => bytes.stage(id, source, stillAsked));
  // Gone after the last step: the whole copy is there, and goes too.
  if (gone?.aborted) await bytes.remove(id).catch(() => {});
  stillAsked();
  return digest;
}

/**
 * A reply's refusal by the engine (`said`), as `not_found` only for a message that is not there: one that is but cannot
 * be replied to (an old app's text with no wire id, a group's event or payment note) keeps the engine's words, said by
 * the caller. Only a row named by its own id can be refused while there (one found by its wire id has a reply ref), so
 * one row is read, only on this path.
 */
async function replyRefused(ctx: ApiContext, params: Params, linkId: string, replyTo: string, said: string): Promise<CliError | undefined> {
  if (await node(ctx).getMessage(linkId, replyTo)) return undefined;
  return notHere(said, replyTo, { group: linkId.startsWith("group:"), ref: str(params, "chat", true) });
}

/**
 * A file announced in a group (WISP 503): its bytes staged under a group file id with their digest, as a chat's are, then
 * the announcement. This device is its first holder and serves the members who ask. A group has no receipts: `waitMs`
 * (`wait: sent`) waits until a member's edge took the announcement, and `edges` and `sent` say how many did, as for
 * `group send`.
 */
async function sendToGroup(ctx: ApiContext, params: Params, group: GroupView, path: string, name: string, picked: number, gone: AbortSignal | undefined, waitMs?: number) {
  // Said as `help file send` says the cap, with the file and its size: a 1:1 chat has no cap, which is the way out.
  if (picked > GROUP_FILE_LIMITS.maxBytes) {
    throw new CliError("refused", `Too large for a group: ${name} is ${megabytes(picked)}, a group takes up to ${GROUP_FILE_LIMITS.maxBytes / 1_048_576} MiB (send it in a 1:1 chat)`, { reason: "too_large", size: picked, max: GROUP_FILE_LIMITS.maxBytes });
  }
  if (!picked) throw new CliError("refused", "An empty file cannot go to a group");
  const mime = mimeOf(path, str(params, "mime"), params.voice !== undefined);
  // A reply names a message of this group: the engine checks it (`replyFor`, by its row), as `send --reply`'s does,
  // before a byte is copied in, and the announcement again.
  const replyTo = str(params, "reply");
  const refusal = replyTo ? await node(ctx).replyRefusal(`group:${group.id}`, replyTo) : null;
  if (refusal) throw await replyRefused(ctx, params, `group:${group.id}`, replyTo!, refusal) ?? groupSendRefused(refusal);
  // A send the group would refuse anyway (its files of the minute are taken, or this device is not in it) is refused
  // before a byte is copied in: a retry loop writes nothing. The announcement checks again.
  const check = await node(ctx).groupFileCheck({ groupId: group.id });
  if (check.error) throw check.refused ? new CliError("refused", check.error) : groupSendRefused(check.error);
  const { voice, warning } = await voiceOf(params, path, mime, picked);
  const source = await whileUnchanged(path, () => sendable(path, mime));
  const size = source.size;
  const image = voice ? undefined : await whileUnchanged(path, () => readImageMeta(source, mime));
  const fileId = groupFileId(group.id, "out");
  const file: MessageFile = { id: fileId, name, size, mime, ...(voice ? { voice } : {}), ...(image ? { image } : {}) };
  const timestamp = Date.now();
  const bytes = await fileBytes();
  const digest = await stageWhileAsked(bytes, fileId, path, source, gone);
  await fileStore.put({
    id: fileId, linkId: `group:${group.id}`, bytes: bytes.kind, digest, createdAt: timestamp, direction: "out",
    metadata: { name: file.name, size, mime, timestamp, ...(voice ? { voice } : {}), ...(image ? { image } : {}) },
    transfer: { state: "transferring", transferred: 0, size },
  });
  endTyping(ctx, { groupId: group.id }, false);
  const result = await node(ctx).sendGroupFile({ groupId: group.id, file, ...(replyTo ? { replyTo } : {}) });
  if (result.error) {
    // Not announced: nothing is in the group, so the staged copy goes too.
    await removeStored(fileId).catch(() => {});
    const missing = replyTo ? await replyRefused(ctx, params, `group:${group.id}`, replyTo, result.error) : undefined;
    throw missing || (result.refused ? new CliError("refused", result.error) : groupSendRefused(result.error));
  }
  const messageId = result.messageId ?? null;
  // A timeout names the file as the 1:1 chat's does: a bot that retries finds it there instead of sending a second copy.
  const edges = !messageId ? 0 : waitMs !== undefined ? await waitForGroupFrame(ctx, group.id, messageId, undefined, waitMs).catch((error: unknown) => {
    if (error instanceof CliError && error.code === "timeout") throw new CliError("timeout", error.message, { ...error.details, group: group.id, messageId, file: fileId });
    throw error;
  }) : node(ctx).groupTaken({ groupId: group.id, messageId });
  // A one-shot leaves now. What no edge took leaves with it: the members hear of the file once this profile is online
  // again. What an edge took, they fetch from here, its only holder: a file larger than the moment before the one-shot
  // closed waits for this profile to be online too (a 4 MB file stayed at 0 bytes on the member's side). With nobody
  // else in the group, nobody gets it, as `group send` says of a message: it answered `sent: false` and nothing more.
  const fetched = "Members fetch the file from this device: they get it while this profile is online (`ghostly daemon --detach`)";
  const note = !messageId ? undefined : reachesNobody(ctx, group.id, "this file").note
    ?? (ctx.mode !== "one-shot" ? undefined : edges ? fetched : `No member's edge took it yet: it ${goesOn(ctx)}`);
  return {
    group: group.id, messageId, sent: edges > 0, edges, file: { id: fileId, name: file.name, size, mime, ...(voice ? { voice: true } : {}), ...(image ? { image } : {}) }, ...(warning ? { warning } : {}),
    ...(note ? { note } : {}),
  };
}

/** Bytes a file system takes in one name: 255 on ext4, btrfs, APFS (NTFS counts 255 UTF-16 units, within this too). */
const NAME_BYTES = 255;

/**
 * `name` as an entry of a folder: an app's name may have 200 characters, which in UTF-8 can be 800 bytes. The end of
 * its stem goes until it fits, its extension stays (as `sanitizeFileName` shortens it), so "文…文.txt" is saved as a text.
 * A `mark` (" (2)") goes between them and is kept too.
 */
export function fitName(name: string, mark = ""): string {
  const fits = (candidate: string) => Buffer.byteLength(candidate) <= NAME_BYTES;
  if (!mark && fits(name)) return name;
  const extension = /\.[^.\s]{1,15}$/u.exec(name)?.[0] ?? "";
  const stem = [...name.slice(0, name.length - extension.length)];
  // A cut that ends the name in a dot loses it too, as `sanitizeFileName` drops them: Windows would name the file without it.
  const end = (chars: string[]) => chars.join("").replace(/[\s.]+$/u, "");
  while (stem.length && !fits(end(stem) + mark + extension)) stem.pop();
  return (end(stem) || "file") + mark + extension;
}

/**
 * The name `file save --dir` writes a file under. Its sender chose it, and the folder is one scripts and people run
 * tools in: a name that starts with a dash is an option to the tool a `*` hands it to ("-rf", "--checkpoint-action=…"),
 * so it gets a `_` first, as a Windows device name does in `sanitizeFileName`.
 */
export function saveName(name: string): string {
  const clean = sanitizeFileName(name);
  return fitName(clean.startsWith("-") ? `_${clean}` : clean);
}

/**
 * Gives the whole file at `partial` the name `target`: over a file there when `force`, else never (EEXIST). Where the
 * file system has no hard links (exFAT, some network shares), it is copied under the name, still never over a file.
 */
async function place(partial: string, target: string, force: boolean): Promise<void> {
  if (force) return rename(partial, target);
  try { await link(partial, target); } catch (error) {
    if (!["EPERM", "ENOTSUP", "EOPNOTSUPP", "ENOSYS"].includes((error as NodeJS.ErrnoException).code ?? "")) throw error;
    await copyFile(partial, target, constants.COPYFILE_EXCL);
  }
}

/**
 * Marks a saved copy of a contact's file as downloaded, as a browser and Ghostly Desktop (`file_store.rs`
 * `mark_downloaded`) do, so the system checks it when it is opened: Gatekeeper's "downloaded from the internet" on
 * macOS, SmartScreen and Office's Protected View on Windows. Node has no extended attributes, so macOS's own `xattr`
 * writes `com.apple.quarantine`; on Windows it is the file's `Zone.Identifier` stream. Best effort: a file system that
 * cannot hold the mark still gets the file.
 */
async function markDownloaded(path: string): Promise<void> {
  if (process.platform === "darwin") {
    // Flags 0x0001 (downloaded) and 0x0080, as browsers write them; then time and agent.
    const value = `0081;${Math.floor(Date.now() / 1000).toString(16).padStart(8, "0")};Ghostly;`;
    await new Promise<void>((done) => execFile("/usr/bin/xattr", ["-w", "com.apple.quarantine", value, path], { timeout: 10_000, env: childEnv() }, () => done()));
  } else if (process.platform === "win32") {
    await writeFile(`${path}:Zone.Identifier`, "[ZoneTransfer]\r\nZoneId=3\r\n").catch(() => {});
  }
}

const ACTIONS = ["accept", "decline", "pause", "resume", "cancel", "resend", "request"] as const;

/**
 * Who ended a transfer, and how, from the engine's words for it (core's `chatFiles.ts`): its view says only `failed`,
 * and a script could not tell "the contact said no" from "I already did it" without reading the English.
 */
const ENDS: Record<string, { reason: "cancelled" | "declined"; by: "me" | "contact" }> = {
  "You cancelled it": { reason: "cancelled", by: "me" },
  "You declined it": { reason: "declined", by: "me" },
  "Cancelled by your contact": { reason: "cancelled", by: "contact" },
  "Declined by your contact": { reason: "declined", by: "contact" },
  "Cancelled by the sender": { reason: "cancelled", by: "contact" },
};
/** A received file this device had no room for ends with `reason: "no_space"` (`transferFailure`), any other with `failed`. */
const endOf = (transfer: Pick<FileTransferView, "error">) => ENDS[transfer.error ?? ""] ?? { reason: transferFailure(transfer.error, false).reason ?? ("failed" as const), by: null };

/**
 * A transfer that ended, refused with its words and the way out: the sender still has the bytes and sends them again
 * (`file resend` goes on from what the contact holds, while it may); the receiver asks the contact for them.
 */
function endedFile(fileId: string, where: { chat: string } | { group: string } | undefined, transfer: Pick<FileTransferView, "error" | "retry">, outgoing: boolean): CliError {
  const way = where && "chat" in where
    ? outgoing ? transfer.retry ? " (file resend sends it again)" : ` (send it again: ghostly file send ${where.chat} <path>)` : " (ask the contact to send it again)"
    : "";
  // A received file this device had no room for: the CLI's no-room words, which name the way out themselves.
  const said = transferFailure(transfer.error, !!where && "group" in where);
  return new CliError("refused", `It ended: ${said.error ?? "failed"}${said.reason ? "" : way}`, { file: fileId, ...where, ...endOf(transfer) });
}

/**
 * `file wait`: until a transfer ends: done answers, failed is an `engine` error with the transfer's words (and whether
 * `file resend` can go on). A file whose transfer this run has not seen answers from the file store. `stopping`: the
 * daemon's stop ends it as well (`waitForState`), for `file send --wait`, which answers with what it knows then. A
 * transfer that waits in a chat on the DHT only says why, naming the chat as `ref` does (`fileWaitsLive`).
 */
export async function waitForFile(ctx: ApiContext, params: Params, stopping?: AbortSignal, ref = str(params, "chat")) {
  const fileId = str(params, "file", true);
  const { linkId, where } = fileChat(ctx, params, fileId);
  const stored = await fileStore.get(fileId);
  if (!stored && !transferOf(ctx, fileId)) throw noFile(fileId);
  // One a light backup left out never comes: it answered done at once, as if it were here to save.
  if (leftOutOf(ctx, stored)) throw notInBackup();
  const ms = num(params, "timeout", 300, { min: 1, max: 86_400 }) * 1000;
  // A received file that waits for this person's `file accept` (over 25 MiB, or a group's file that did not come by
  // itself) does not move however long this waits: said at once, naming the command. Before, it waited out its
  // timeout and answered "0 of 40000000 bytes, asking", as if the contact were slow. A group's file has no transfer in
  // the engine's state until its Download: its record says it waits (`waitingGroupFile`), as `file save` reads it. Nor
  // has a 1:1 file that ended before this run (or long enough ago in it): its record says how (`endedFileTransfer`).
  // Checked now on the engine's transfer, then on each state that comes.
  const ended = (view: FileTransferView | undefined) => {
    const now = view ?? waitingGroupFile(stored) ?? endedFileTransfer(stored) ?? recordView(stored);
    return now && (now.state === "done" || now.state === "failed" || (now.stage === "asking" && now.direction === "in")) ? now : undefined;
  };
  const transfer = await waitForState(ctx, (s) => ended(s.transfers[fileId]), ms, `file ${fileId} to arrive`, stopping, () => ended(transferOf(ctx, fileId))).catch((error: unknown) => {
    const now = transferOf(ctx, fileId);
    // Held or not as the engine chose it: the transfer has only the size, the file's record its video's poster.
    const note = now?.stage === "waiting" && "chat" in where ? fileWaitsLive(ctx, linkId, ref ?? linkId, { size: now.size, video: stored?.metadata?.video }) : undefined;
    if (error instanceof CliError && error.code === "timeout" && now) throw new CliError("timeout", `${error.message} (${now.transferred} of ${now.size} bytes${now.stage ? `, ${stageWords(now, note)}` : ""})`, { file: fileId, transferred: now.transferred, size: now.size, stage: now.stage ?? null, ...(error.details?.reason ? { reason: error.details.reason } : {}), ...(note && { note }) });
    throw error;
  });
  // A received file this device had no room for is `unavailable` with the CLI's no-room words and `reason: "no_space"`,
  // as every other full disk; before, it was `engine` with Node's raw ENOSPC text.
  if (transfer.state === "failed") {
    const said = transferFailure(transfer.error, "group" in where);
    throw new CliError(said.reason ? "unavailable" : "engine", said.error ?? "The transfer failed", { file: fileId, ...where, retry: !!transfer.retry, ...endOf(transfer) });
  }
  if (transfer.state !== "done") throw waitsForYou((stored ?? await fileStore.get(fileId).catch(() => undefined))?.metadata?.name, fileId, where, transfer.size);
  return { ...where, file: fileId, state: "done", size: transfer.size };
}

/** At most this many of the files still coming are named in a refusal; the rest are counted. */
const HOLDERS_NAMED = 3;

/**
 * The files still coming that hold this device's room, as the engine counts them (`ChatFiles.stillToCome`): received in
 * a 1:1 chat, taken (not one still asked about), not ended, largest first; each with its name and its chat's. A group's
 * file is not counted there.
 */
async function roomHolders(s: EngineState, except: string): Promise<{ id: string; name?: string; chat: string; left: number }[]> {
  const holders: { id: string; linkId: string; left: number }[] = [];
  for (const [id, view] of Object.entries(s.transfers ?? {})) {
    if (id === except || view.direction !== "in" || view.state !== "transferring" || view.stage === "asking") continue;
    const link = s.links.find((l) => id.startsWith(`${l.id}-in-`));
    const left = Math.max(0, view.size - view.transferred);
    if (link && left > 0) holders.push({ id, linkId: link.id, left });
  }
  holders.sort((a, b) => b.left - a.left || a.id.localeCompare(b.id));
  return Promise.all(holders.map(async ({ id, linkId, left }) => {
    const link = s.links.find((l) => l.id === linkId);
    return { id, left, name: (await fileStore.get(id).catch(() => undefined))?.metadata?.name, chat: link?.label || link?.peerNick || linkId };
  }));
}

/**
 * `file accept` of a file that does not fit the room left beside the files still coming (`FileDesk.accept`), in this
 * CLI's MB: the engine's line gave the room in binary MB beside a size in decimal ones, and neither the files still
 * coming that take the rest nor the way out. The files still coming are named with their chat and how to cancel each:
 * "wait for them, or cancel one" said neither which nor where. Only this side reads it; nothing goes to the contact.
 */
function noRoomWords(fileId: string, name: string | undefined, size: number, room: number, coming: number, holders: Awaited<ReturnType<typeof roomHolders>> = []): string {
  const named = holders.slice(0, HOLDERS_NAMED).map((h) => `${h.name ?? "a file"} from ${h.chat} (${megabytes(h.left)} to come: ghostly file cancel ${shellWord(h.id, "<file>")})`);
  const more = holders.length > HOLDERS_NAMED ? ` and ${holders.length - HOLDERS_NAMED} more` : "";
  const which = named.length ? `: ${named.join(", ")}${more}` : "";
  const rest = coming > 0 ? `, and ${megabytes(coming, Math.ceil)} of files still coming need it first${which}` : "";
  const out = coming > 0 && named.length ? "Free some space or cancel one of them" : "Free some space";
  return `${name ?? "The file"} (${megabytes(size, Math.ceil)}) does not fit: ${megabytes(room, Math.floor)} free${rest}. ${out}, then ghostly file accept ${fileId} again (or file decline)`;
}

/** A received file that waits for this person's `file accept` (`file wait`, `file save`): said naming the command. */
function waitsForYou(name: string | undefined, fileId: string, where: { chat: string } | { group: string } | undefined, size: number): CliError {
  return new CliError("confirm", `${name ?? "The file"} (${megabytes(size)}) waits for you to take it: ghostly file accept ${fileId} (or file decline)`, { file: fileId, ...where, size, stage: "asking" });
}

export const FILE_METHODS: Record<string, Method> = {
  async "file.send"(ctx, params, call) {
    const path = resolve(str(params, "path", true));
    // The contact (or every member) reads its name as a message's text (docs/CLI.md § Safety): the name that goes out,
    // the file's own without --name, read once cleaned (a key split by a `:` or a line break the cleaning drops is whole).
    const name = sanitizeFileName(str(params, "name") ?? basename(path));
    guardText(name, bool(params, "force"), "file's name", "send it");
    // Its type too, which the contact's app shows, as it goes out (`sendFile` reads `file.mime`).
    guardText(mimeOf(path, str(params, "mime"), params.voice !== undefined), bool(params, "force"), "file's type", "send it");
    const target = chatOrGroupOf(ctx, params);
    let info;
    try { info = await stat(path); } catch { throw new CliError("not_found", `No file ${path}`); }
    if (!info.isFile()) throw new CliError("bad_request", `${path} is not a file`);
    // A file this user may not read: refused with its path (errors.ts), not the engine's "The blob could not be read" later.
    await access(path, constants.R_OK);
    // A one-shot leaves once its command is done, and the transfer with it: in a chat it stays until the contact has the
    // whole file, as `send` stays until its message went out. Before, it left in under a second with nothing sent, and
    // the contact saw the file only with a later command that stayed online long enough. A group's stays until a member's
    // edge took its message, as `group send --wait sent` does (it left with no word that nothing went). A chat nobody
    // joined yet: none.
    const wait = oneOf(params, "wait", ["none", "sent"] as const, "group" in target ? (ctx.mode === "one-shot" ? "sent" : "none") : oneShotWaits(ctx, target.link.id) ? "sent" : "none");
    // A group's waits for an edge, as `group send --wait sent` does, and as long (30 s); a chat's for the whole file.
    const seconds = num(params, "timeout", "group" in target ? 30 : 300, { min: 1, max: 86_400 });
    if ("group" in target) return sendToGroup(ctx, params, target.group, path, name, info.size, call?.gone, wait === "sent" ? seconds * 1000 : undefined);
    const { link } = target;
    if (link.profile && link.dataLink === "open" && !link.capabilities?.files) throw new CliError("unavailable", "The contact's app takes no files");
    // Only a session open now says what the contact's app takes: with none (the contact away), the file waits and goes
    // as files/3 on the next one (the engine's `sendWaitingFile`), as the app's composer sends it.
    if (link.dataLink === "open" && !link.capabilities?.largeFiles && info.size > LIMITS.maxFileBytes) throw new CliError("refused", `Too large for the contact's app (at most ${LIMITS.maxFileBytes} bytes)`);
    if (typeof link.peerFileRoom === "number" && info.size > link.peerFileRoom) throw new CliError("refused", `Not enough space on the contact's device (${link.peerFileRoom} bytes free)`);
    const mime = mimeOf(path, str(params, "mime"), params.voice !== undefined);
    // A reply names a message of this chat, as `send --reply` does: the engine checks it (`replyFor`, by single rows)
    // before a byte is copied in, and `sendFile` again. Looked for here, the newest 200 then the whole chat were read for
    // an older message or one the chat lacks, 0.8-1 s held at 100,000 messages on each send.
    const replyTo = str(params, "reply");
    const refusal = replyTo ? await node(ctx).replyRefusal(link.id, replyTo) : null;
    if (refusal) throw await replyRefused(ctx, params, link.id, replyTo!, refusal) ?? new CliError("refused", refusal);
    const { voice, warning } = await voiceOf(params, path, mime, info.size);
    const source = await whileUnchanged(path, () => sendable(path, mime));
    // A picture goes with its size, read from its first bytes as the apps read it (PNG, JPEG, GIF, WebP).
    const image = voice ? undefined : await whileUnchanged(path, () => readImageMeta(source, mime));
    const wireId = toBase64Url(randomBytes(12));
    const file: MessageFile = { id: `${link.id}-out-${wireId}`, name, size: source.size, mime, ...(voice ? { voice } : {}), ...(image ? { image } : {}) };
    const timestamp = sentAt();
    const bytes = await fileBytes();
    const digest = await stageWhileAsked(bytes, file.id, path, source, call?.gone);
    await fileStore.put({
      id: file.id, linkId: link.id, bytes: bytes.kind, digest, createdAt: timestamp, direction: "out", wireId,
      metadata: { name: file.name, size: file.size, mime: file.mime, timestamp, ...(voice ? { voice } : {}), ...(image ? { image } : {}) },
      transfer: { state: "transferring", transferred: 0, size: file.size },
    });
    endTyping(ctx, { linkId: link.id }, true);
    try {
      await node(ctx).sendFile({ linkId: link.id, file, timestamp, ...(replyTo ? { replyTo } : {}) });
    } catch (error) {
      // Refused before it started (offline, a stopped chat, a contact whose app takes no files): nothing is in the chat,
      // so the staged copy goes too.
      await removeStored(file.id).catch(() => {});
      const said = error instanceof Error ? error.message : String(error);
      const missing = replyTo ? await replyRefused(ctx, params, link.id, replyTo, said) : undefined;
      throw missing || new CliError("refused", said);
    }
    // The message's id, as a group's file and `send` answer it: what `message delete`, `react`, `pin` and `--reply` take.
    // The engine names a sent file's row after its time (node.ts `sendFile`), the one given here.
    const messageId = `me_${timestamp}`;
    // A wait that ends short (its time, or the daemon's stop: a restart) leaves the file in the chat (`fileKept`). A stop
    // ended the connection under it before, with no id to look for.
    const ref = str(params, "chat", true);
    if (wait === "sent") await waitForFile(ctx, { chat: link.id, file: file.id, timeout: seconds }, ctx.stopping, ref).catch((error: unknown) => {
      throw fileKept(ctx, error, { linkId: link.id, ref, messageId, file });
    });
    // A chat nobody joined says that; one on the DHT only says the file waits for a live session (`fileWaitsLive`).
    const note = keptForJoin(ctx, link.id, "the file").note ?? fileWaitsLive(ctx, link.id, ref, file);
    return {
      chat: link.id, messageId, file: { id: file.id, name: file.name, size: file.size, mime: file.mime, ...(voice ? { voice: true } : {}), ...(image ? { image } : {}) }, ...(warning ? { warning } : {}),
      ...(note && { note }),
    };
  },

  async "file.list"(ctx, params) {
    // A bot polls this by the id its events give: that chat's or group's view alone, and the engine's transfers (what
    // a state copies), not every chat's view twice (~140 ms at 2,000 chats).
    const found = chatOrGroup(ctx, str(params, "chat", true));
    const target: { group: { id: string } } | { link: { id: string } } = found.group ? { group: { id: found.id } } : { link: { id: found.id } };
    const views = node(ctx).transfers;
    // A file that finished before this run has no transfer in the engine's state: its record says it is done. Nor has a
    // group's file waiting for a Download: its record says it is not here. Nor has a chat's file sent to a contact who is
    // away, until they are back: its record says how far it went, and it waits for them. Nor has one that ended failed,
    // declined or cancelled before this run (or long enough ago in it): its record says how (`endedFileTransfer`). One a
    // light backup left out (`leftOutOf`) is none of these: its row says `leftOut: true` and no transfer, never done.
    const leftOut = new Set<string>();
    const keptOf = async (linkId: string) => new Map((await fileStore.listForLink(linkId).catch(() => [])).flatMap((f) => {
      if (leftOutOf(ctx, f)) { leftOut.add(f.id); return []; }
      const kept = endedFileTransfer(f) ?? (f.transfer?.state === "done" ? { ...f.transfer, direction: f.direction }
        : !("group" in target) && f.transfer?.state === "transferring" && f.direction === "out" ? { ...f.transfer, direction: f.direction, stage: "waiting" as const, waitingFor: "contact" as const }
        : waitingGroupFile(f));
      return kept ? [[f.id, kept] as const] : [];
    }));
    // The history's file rows only (the messages store's file index): a bot polling this in a chat of 9,000 texts read
    // every one of them each time (75 ms), with the daemon's other calls waiting behind it.
    const linkId = "group" in target ? `group:${target.group.id}` : target.link.id;
    const kept = await keptOf(linkId);
    // A chat on the DHT only: a file that waits there waits for whoever keeps it so, not for the contact to be back.
    const chat = "group" in target ? undefined : node(ctx).chatView(linkId);
    const ref = str(params, "chat", true);
    // Held or not as the engine chose it: the transfer's size, the message's file its video's poster.
    const dhtOnly = (file: { size: number; video?: { poster?: string } }) => {
      const note = chat ? fileWaitsLive(ctx, linkId, ref, file) : undefined;
      return note === undefined ? undefined : { note, mine: chat?.deliveryMode === "dht" };
    };
    const files = filesOf(await node(ctx).fileMessages(linkId), (id, file) => {
      if (leftOut.has(id)) return undefined;
      const transfer = views.get(id) ?? kept.get(id);
      return withWaitingFor(transfer, "group" in target, transfer?.stage === "waiting" ? dhtOnly({ size: transfer.size, video: file.video }) : undefined);
    }).map((row) => leftOut.has(row.file.id) ? { ...row, leftOut: true } : row);
    return "group" in target ? { group: target.group.id, files } : { chat: target.link.id, files };
  },

  /**
   * files/3: answer an offer, or pause, resume or cancel a transfer, either way; `resend` a file sent from here that
   * stopped moving (or failed), `request` again one that stopped arriving. Without a chat, the file's id names it.
   * A group's file (WISP 503) takes `accept` (download one this device did not fetch by itself), `request`, and `cancel`,
   * `decline`, `pause` and `resume` for one that is coming.
   */
  async "file.action"(ctx, params) {
    const fileId = str(params, "file", true);
    const { linkId, where } = fileChat(ctx, params, fileId);
    const action = oneOf(params, "action", ACTIONS, "accept");
    // One all here has no transfer in the engine's state, only its record; the engine takes any action on it and does nothing.
    // One a light backup left out read as all here too: it is not in this backup, and its sender is not asked again.
    const refuseAllHere = async () => {
      const stored = await fileStore.get(fileId).catch(() => undefined);
      if (leftOutOf(ctx, stored)) throw notInBackup();
      if ((transferOf(ctx, fileId) ?? stored?.transfer)?.state === "done") throw new CliError("refused", action === "accept" || action === "request" || action === "resume" ? "Nothing to ask for: the file is all here" : "Nothing to stop: the file is all here");
    };
    if ("group" in where) {
      if (action === "resend") throw new CliError("bad_request", "A group's file is downloaded (file accept) or asked for again (file request)");
      // Sent from here: its record is done (staged whole at send), and the members fetch it from whoever holds it, this
      // device among them (WISP 503). Nothing here stops that; its message deleted for everyone does (`Groups.removed`).
      if (fileId.startsWith(`group-${where.group}-out-`) && (action === "cancel" || action === "pause" || action === "decline")) {
        const messageId = (await node(ctx).fileMessages(linkId).catch(() => [])).find((m) => m.file?.id === fileId)?.id;
        const ref = typeof params.chat === "string" ? params.chat : `group:${where.group}`;
        throw new CliError("refused", `A file sent to a group is fetched by the members from whoever holds it: it is not stopped from here (ghostly message delete ${shellWord(ref, "<group>")} ${messageId ? shellWord(messageId, "<message>") : "<message>"} takes it back from everyone)`,
          { reason: "sent_to_group", group: where.group, ...(messageId ? { messageId } : {}) });
      }
      await refuseAllHere();
      try { await node(ctx).fileAction({ linkId, fileId, action }); } catch (error) { throw new CliError("refused", error instanceof Error ? error.message : String(error)); }
      return { ...where, file: fileId, action, transfer: transferOf(ctx, fileId) ?? null };
    }
    // No longer here (its sender deleted it for everyone, its message was deleted here) or never was: no transfer and
    // no record. Said as `file save` and `file wait` say it; `request` read the missing transfer as "all here" before,
    // and the other actions answered the engine's "No such file transfer".
    if (!transferOf(ctx, fileId) && !(await fileStore.get(fileId).catch(() => undefined))) throw noFile(fileId);
    // A sent file a light backup left out keeps the record it had, `transferring` too if it still waited for the contact,
    // but its bytes are not here, so it will not go: not in this backup, rather than "not sent yet" below.
    if (fileId.startsWith(`${linkId}-out-`) && action !== "accept" && action !== "decline" && action !== "request"
      && leftOutOf(ctx, await fileStore.get(fileId).catch(() => undefined))) throw notInBackup();
    // Sent while the contact was away and nothing holds it: it waits in the chat's outbox (WISP 500), not as a transfer,
    // so the engine has none to act on. Its Cancel sending is the message's delete. Before, cancel and pause answered the
    // engine's "No such file transfer", and resend "it arrived whole" of a file that never left.
    // One this profile's storage is taking for the away contact (`via: "hold"`) is no transfer either, though the engine
    // shows it under way (with no direction) until storage has it: the same engine error came back, so it is said too.
    const shown = transferOf(ctx, fileId);
    const message = fileId.startsWith(`${linkId}-out-`) && action !== "accept" && action !== "decline" && action !== "request" && (!shown || (shown.state === "transferring" && !shown.direction))
      && (await fileStore.get(fileId).catch(() => undefined))?.transfer?.state === "transferring"
      ? (await node(ctx).fileMessages(linkId).catch(() => [])).find((m) => m.file?.id === fileId) ?? null : undefined;
    // Only while storage is still taking it: one it holds, or the contact picked up, can keep a `transferring` record.
    const held = message?.via === "hold" && message.delivery === "sending";
    if (message !== undefined && (message?.via === "hold" ? held : !shown)) {
      const messageId = message?.id;
      const cancels = `ghostly message delete ${shellWord(typeof params.chat === "string" ? params.chat : linkId, linkId)} ${messageId ? shellWord(messageId, "<message>") : "<message>"}`;
      const why = held ? "your storage is taking it for the contact" : "it waits for the contact";
      throw new CliError("refused", action === "cancel"
        ? `Not sent yet: ${why}. Deleting its message cancels it (${cancels})`
        : `Not sent yet: ${why}${held ? ", who gets it from there" : " and goes when the chat is live"} (${cancels} cancels it)`,
      { reason: held ? "held" : "waiting", chat: linkId, ...(messageId ? { messageId } : {}) });
    }
    if (action === "resend" || action === "request") {
      const outgoing = fileId.startsWith(`${linkId}-out-`);
      if (outgoing !== (action === "resend")) throw new CliError("bad_request", outgoing ? "A file sent from here is sent again: file resend" : "A received file is asked for again: file request");
      const stored = await fileStore.get(fileId).catch(() => undefined);
      if (leftOutOf(ctx, stored)) throw notInBackup();
      // One that ended long ago has no transfer in the engine's state: its record says how (`endedFileTransfer`).
      const transfer = transferOf(ctx, fileId) ?? endedFileTransfer(stored);
      if (!transfer || transfer.state === "done") throw new CliError("refused", outgoing ? "Nothing to send again: it arrived whole" : "Nothing to ask for: the file is all here");
      if (transfer.state === "failed" && (!outgoing || !transfer.retry)) throw endedFile(fileId, where, transfer, outgoing);
    } else {
      const outgoing = fileId.startsWith(`${linkId}-out-`);
      if (outgoing && (action === "accept" || action === "decline")) throw new CliError("bad_request", "A file sent from here is not accepted or declined: file cancel stops it");
      await refuseAllHere();
      // One that ended (cancelled, declined, failed): the engine takes the action and does nothing, as for one all here.
      // Long ago (or before this run), only its record says how (`endedFileTransfer`, with whether it goes again).
      const transfer = transferOf(ctx, fileId) ?? await fileStore.get(fileId).catch(() => undefined).then((stored) => endedFileTransfer(stored) ?? recordView(stored));
      // Being checked (sent: the contact checks it; received: its digest here): the engine takes no pause and it ends done.
      if (action === "pause" && transfer?.stage === "verifying") throw new CliError("refused", "Too late to pause: it is being checked");
      if (transfer?.state === "failed") {
        // A second cancel (or decline) of what this side ended answers as the first did, not as an error.
        if ((action === "cancel" || action === "decline") && endOf(transfer).by === "me") return { ...where, file: fileId, action, transfer: transferOf(ctx, fileId) ?? transfer };
        throw endedFile(fileId, where, transfer, outgoing);
      }
      // Sent whole (the engine's `sentWhole`): the engine takes no cancel or pause and it ends done, so it is refused, not echoed.
      const whole = outgoing && transfer?.state === "transferring" && (transfer.stage === "verifying"
        || (transfer.size > 0 && transfer.transferred >= transfer.size && transfer.stage !== "asking" && transfer.stage !== "queued" && transfer.stage !== "paused"));
      if (whole && action === "cancel") throw new CliError("refused", "Too late to cancel: it arrived whole, and the contact keeps it");
      if (whole && action === "pause") throw new CliError("refused", "Too late to pause: it arrived whole, and the contact keeps it");
    }
    // Paused by the contact: only their resume moves it. The engine takes these and does nothing, and it stays paused.
    const view = transferOf(ctx, fileId);
    // Still coming from a contact blocked here: held where it stands, nothing of it is said to them (the engine refuses
    // these too). Before, it answered as if the file went on (exit 0), and it stayed under way for good.
    if ((action === "accept" || action === "resume" || action === "request") && view?.blocked && view.direction === "in") {
      throw new CliError("refused", BLOCKED_FILE, { reason: "blocked" });
    }
    if ((action === "resume" || action === "request" || action === "resend") && view?.stage === "paused" && view.pausedBy === "peer") {
      throw new CliError("refused", "Paused by the contact: it goes on when they resume it");
    }
    // Offered here and not taken yet: the engine takes these and does nothing, and it still waits for the answer.
    if ((action === "pause" || action === "resume" || action === "request") && view?.stage === "asking" && view.direction === "in") {
      throw new CliError("refused", "Not taken yet: it waits for you to take it (file accept, or file decline)");
    }
    // Larger than the room this device has left now (`FileDesk.accept`): not started, it keeps waiting for the answer.
    try {
      await node(ctx).fileAction({ linkId, fileId, action });
    } catch (error) {
      const { room, size, coming } = (error ?? {}) as { room?: unknown; size?: unknown; coming?: unknown };
      if (action === "accept" && error instanceof Error && typeof room === "number" && error.message.startsWith("No room on this device")) {
        const comes = typeof coming === "number" ? coming : 0;
        const holders = comes > 0 ? await roomHolders(state(ctx), fileId) : [];
        throw new CliError("refused", noRoomWords(fileId, (await fileStore.get(fileId).catch(() => undefined))?.metadata?.name, typeof size === "number" ? size : view?.size ?? 0, room, comes, holders), { reason: "no_room", room });
      }
      throw error;
    }
    return { ...where, file: fileId, action, transfer: transferOf(ctx, fileId) ?? endedFileTransfer(await fileStore.get(fileId).catch(() => undefined)) ?? null };
  },

  async "file.wait"(ctx, params) {
    return waitForFile(ctx, params);
  },

  /**
   * Writes a received (or sent) file to disk: into `dir` under its own name (`saveName`), a voice message under the one
   * Ghostly makes for it as the apps' Download does (`voiceDownloadName`, never the sender's; "<name> (2)" when taken),
   * or to `path`. Never over a file unless `force`.
   */
  async "file.save"(ctx, params) {
    const fileId = str(params, "file", true);
    if (params.chat !== undefined) fileChat(ctx, params, fileId);
    // A sent file is all here (below): --wait waited for the contact's download, and failed with their decline.
    if (bool(params, "wait") && (await fileStore.get(fileId))?.direction !== "out") await FILE_METHODS["file.wait"](ctx, { file: fileId, timeout: params.timeout });
    const stored = await fileStore.get(fileId);
    if (!stored?.metadata) throw noFile(fileId);
    if (leftOutOf(ctx, stored)) throw notInBackup();
    // A sent file's bytes were staged whole at send: its transfer is the contact's download, not bytes missing here.
    // A group's file waiting for a Download has no transfer in the engine's state: its record says it waits. Nor has a
    // 1:1 file that ended long ago: its record says how (`endedFileTransfer`).
    const transfer = stored.direction === "out" ? undefined : transferOf(ctx, fileId) ?? waitingGroupFile(stored) ?? endedFileTransfer(stored) ?? recordView(stored);
    // One that ended will not come: its partial bytes were dropped, so "not all here yet" would have a script wait for good.
    if (transfer?.state === "failed") throw endedFile(fileId, stored.linkId.startsWith("group:") ? { group: stored.linkId.slice(6) } : { chat: stored.linkId }, transfer, false);
    // Nor will one that waits for `file accept`: said naming it, as --wait does. It answered "not all here yet (0 of N
    // bytes)" before, and a script retried it for good.
    if (transfer?.state === "transferring" && transfer.stage === "asking" && transfer.direction === "in") {
      let where;
      try { where = fileChat(ctx, params, fileId).where; } catch { /* a chat no longer here: the file's id names it */ }
      throw waitsForYou(stored.metadata.name, fileId, where, transfer.size);
    }
    if (transfer && transfer.state !== "done") throw new CliError("unavailable", `The file is not all here yet (${transfer.transferred} of ${transfer.size} bytes)`);
    const named = str(params, "path") ? resolve(str(params, "path", true)) : join(resolve(str(params, "dir") ?? "."), saveName(stored.metadata.voice ? voiceDownloadName(stored.metadata.mime, await voiceTime(ctx, stored)) : stored.metadata.name));
    const force = bool(params, "force");
    // A --path that ends in a separator names a folder: resolve() dropped the slash, and "--path downloads/" with no
    // downloads folder left a file named downloads. A folder that is there is answered below, as without the slash. One
    // that is not hints no --dir: before, it hinted --dir <that folder>, and that failed "No such file or folder".
    const path = str(params, "path");
    if (path && (path.endsWith("/") || path.endsWith(sep))) {
      const there = await stat(named).catch(() => undefined);
      if (!there) throw new CliError("not_found", `No such folder: ${named} (make it first, or name a file in a folder that is there)`);
      if (!there.isDirectory()) throw new CliError("not_found", `${named} is a file, not a folder: name a file in a folder that is there`);
    }
    // A voice message's name is Ghostly's, down to the second its sender claims: two of one second took one name, and
    // the --force the confirm hinted at replaced the first recording with the other. In --dir it steps to a free
    // "<name> (2)", as a browser's Download does; a --path the user named is never renamed.
    const free = !force && !str(params, "path") && !!stored.metadata.voice;
    const ext = extname(named), stem = named.slice(0, named.length - ext.length);
    // "<name> (n)", its stem shortened when the mark takes it past a name's bytes. Before, a long name (`fitName`) went
    // past them: its stat failed ENAMETOOLONG, read as free, and the save there failed "too long for this file system".
    const numbered = (n: number) => {
      const plain = `${stem} (${n})${ext}`;
      return Buffer.byteLength(basename(plain)) <= NAME_BYTES ? plain : join(dirname(named), fitName(basename(named), ` (${n})`));
    };
    // The next "<name> (n)" a voice message steps to.
    let next = 2;
    // What is at `target` that the save may not go over, as the error that says so; nothing when it may.
    const taken = async (target: string, code?: string): Promise<CliError | undefined> => {
      const there = await stat(target).catch(() => undefined);
      // A folder there is no file to replace: before, it asked for --force, and the --force then failed "is a folder".
      // A voice message in --dir steps past it as past a file: before, it stopped there and named that folder for --dir.
      if (there?.isDirectory() && free && next <= 1000) return new CliError("confirm", `${target} is a folder`);
      if (there?.isDirectory()) return new CliError("bad_request", `${target} is a folder: name a file, or use --dir ${shellWord(target, "<the one in details.dir>")} (dir over the socket)`, { dir: target });
      if (!((there && !force) || code === "EEXIST")) return;
      const replace = `${target} exists: pass --force (force: true over the socket) to replace it`;
      if (path) return new CliError("confirm", replace);
      // A voice message steps on to the next name: no hint is shown. Before, each step looked for one from "(2)" anyway,
      // ~k²/2 stats at k copies of its name (12-16 s at 999).
      if (free && next <= 1000) return new CliError("confirm", replace);
      // In --dir the name is its sender's: two files of one name are two files. Before, --force was the one way out
      // named, and it replaced the other. The next free "<name> (2)" is offered, never taken unasked.
      let n = 2;
      while (n <= 1000 && (await stat(numbered(n)).catch(() => undefined))) n += 1;
      const other = numbered(n);
      return new CliError("confirm", `${replace}, or --path ${shellWord(other, "<the one in details.path>")} (path over the socket) to keep both`, { path: other });
    };
    let target = named;
    for (let refused = await taken(target); refused; refused = await taken(target)) {
      if (!free || refused.code !== "confirm" || next > 1000) throw refused;
      target = numbered(next);
      next += 1;
    }
    // The bytes go beside it first and take its name only once whole: a save that fails (the bytes not on this device, a
    // full disk) leaves no file, and with --force the one it was to replace as it was. Before, --force emptied that file
    // as it opened it, and the failure removed it.
    const partial = join(dirname(target), `.ghostly-save-${process.pid}-${toBase64Url(randomBytes(6))}.partial`);
    // That name is the save's own: never typed, new on every try, gone after. An error on it (a folder it may not write,
    // a full disk) names `where` instead, the folder or the file asked for. Before, the answer and its `details.path`
    // named the hidden file.
    const asked = (error: unknown, where: string): unknown => {
      const failed = error as NodeJS.ErrnoException;
      if (failed instanceof Error && failed.path === partial) {
        failed.path = where;
        failed.message = failed.message.replaceAll(partial, where);
      }
      return error;
    };
    // Gone however the save ends, the process leaving first too (Ctrl-C, SIGTERM, SIGHUP on a one-shot; a daemon's
    // stop), from before it is made: a signal may come while the open is answered. Before, those left the hidden part
    // of the file in the folder for good: nothing else removes it.
    underWay(partial);
    let out: FileHandle | null;
    try { out = await open(partial, "wx", 0o600); } catch (error) {
      finished(partial);
      const code = (error as NodeJS.ErrnoException).code;
      // The folder it goes in is what is missing (or a file): named alone, as `listen --cursor` names its own. Before,
      // Node's whole path ("No such file or folder: <folder>/<name>") read as if the received file were gone.
      if (code === "ENOENT" || code === "ENOTDIR") {
        const folder = dirname(target), there = await stat(folder).catch(() => undefined);
        if (!there) throw new CliError("not_found", `No such file or folder: ${folder}`);
        if (!there.isDirectory()) throw new CliError("not_found", `${folder} is a file, not a folder`);
      }
      // Not made at all: the folder refused it.
      throw asked(error, dirname(target));
    }
    let written = 0, complete = false;
    try {
      const backend = stored.bytes ? await fileBytesOf(stored.bytes) : null;
      if (backend) {
        const size = await backend.size(fileId);
        if (size === null) throw new CliError("not_found", "The file's bytes are not on this device");
        for (let offset = 0; offset < size; offset += FILE_BYTES_STEP) {
          const chunk = await backend.read(fileId, offset, FILE_BYTES_STEP);
          // Each chunk written whole (`writeAll`), as a backup's are: one write taking part of it (the disk filling) left
          // the file cut short, or the next chunk after the cut, while the answer said its whole size.
          await writeAll(out, chunk, undefined, target);
          written += chunk.length;
        }
      } else if (stored.blob) {
        const chunk = new Uint8Array(await stored.blob.arrayBuffer());
        await writeAll(out, chunk, undefined, target);
        written = chunk.length;
      } else throw new CliError("not_found", "The file's bytes are not on this device");
      // On the disk before it takes the name, as a backup's are: with --force a crash or power loss just after the
      // rename could leave the file it replaced empty or cut short (the name moved, the bytes still in memory).
      await out.sync();
      await out.close();
      out = null;
      // --force over what is there. Else never over a file that appeared meanwhile: a voice message steps on to a free name.
      // It steps on from where the names above left it, never back to "(2)".
      while (!complete) try { await place(partial, target, force); complete = true; } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        const refused = code === "EEXIST" || code === "EISDIR" || code === "ENOTEMPTY" ? await taken(target, code) : undefined;
        if (free && refused?.code === "confirm" && next <= 1000) { target = numbered(next); next += 1; continue; }
        throw refused ?? error;
      }
      // A contact chose its bytes and its name (`.command`, `.lnk`): marked as downloaded. Every save is, as Desktop's:
      // one sent from here may be a contact's forwarded (`copyForForward`), its record "out" with nothing of where it came from.
      await markDownloaded(target);
    } catch (error) {
      throw asked(error, target);
    } finally {
      await out?.close();
      await rm(partial, { force: true });
      finished(partial);
    }
    return { file: fileId, path: target, size: written, name: stored.metadata.name, mime: stored.metadata.mime };
  },
};
