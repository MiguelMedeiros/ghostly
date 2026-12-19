import { createServer, type Server, type Socket } from "node:net";
import { chmodSync, existsSync, rmSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { createInterface } from "node:readline";
import { fileStore } from "@ghostly/browser/shared/idb";
import type { StoredMessage } from "@ghostly/browser/shared/types";
import { announceJoins } from "./announce";
import { reportAppFrames } from "./appEvents";
import { callApi, type ApiContext } from "./api";
import { sinceSeq, type Params } from "./apiKit";
import { callSocketDir } from "./calls/audioSocket";
import { GroupCallManager } from "./calls/groupManager";
import { CallManager } from "./calls/manager";
import { CompanionManager } from "./companion";
import { MAX_LINE } from "./client";
import { greeting, HELLO, newDaemonSecret, proof, removeDaemonSecret } from "./daemonProof";
import { DaemonPresence } from "./daemonPresence";
import { asCliError, CliError } from "./errors";
import { EventHub, JOURNAL_MAX_BYTES, type GhostlyEvent } from "./events";
import { GroupAutoJoin } from "./groupAuto";
import { resumeHolds } from "./holds";
import { dropRuntimeFolder, ownFolder, ownProfile, privateFolder } from "./privateFolder";
import { acquireLock, startingPath, type ProfilePaths } from "./profiles";
import { startRuntime, type RuntimeOptions } from "./runtime/engine";
import { flushCardUpdates } from "./statusCards";

/**
 * The most a connection may leave unread (answers and events the daemon wrote that its client has not taken): past
 * it, the connection ends. A `listen` stopped with Ctrl+Z, or a client that stops reading, kept every later event in
 * the daemon's memory until it read again (155 MB after 6,000 long texts); `listen` reconnects after the last seq it
 * took, and the journal still has the rest. A replay is the journal's size at most and does not count against it.
 */
export const MAX_UNREAD = 8 * 1024 * 1024;

/**
 * The most every connection together may leave unread of the replays they asked for: past it, a new replay cuts the
 * oldest connection still holding one. Each subscriber that asked `since: 0` and did not read held a whole journal (30
 * clients: 1.3 GB, and 1.9 s without an answer). Cut, not ended: an ended connection keeps what it has not read until
 * it reads, and `listen` reconnects after the last whole event it took. Two whole journals, so a replay never cuts itself.
 */
export const MAX_REPLAYS_UNREAD = 2 * JOURNAL_MAX_BYTES;

/**
 * How many of a chat's newest messages the start reads to see whether the events are in step with its history: the
 * whole history of every chat and group, read at every start, took a daemon's start and its memory with every message
 * the profile ever stored (1 s and 70 MB at 100,000).
 */
export const BASELINE_NEWEST = 100;

export interface Host {
  ctx: ApiContext;
  close(): Promise<void>;
}

/**
 * Runs a profile in this process: takes its lock, starts the engine, and derives events from it. A daemon then
 * serves the socket (`serve`); a one-shot command calls the API directly and closes. A one-shot for one chat passes
 * `deferGroups`: the groups' sessions would spend the relays' budget its message needs.
 */
export async function openHost(paths: ProfilePaths, mode: ApiContext["mode"], version: string, options: RuntimeOptions = {}): Promise<Host> {
  // Before the lock, the store and the events journal are written there (WISP 1100 § Profiles and files).
  ownProfile(paths.dir);
  // GHOSTLY_CALL_SOCKET_DIR: a wrong one is refused before the engine starts (the folder itself with the calls).
  const socketDir = mode === "daemon" ? callSocketDir() : undefined;
  const locked = acquireLock(paths);
  // A daemon says it is starting until its socket listens (`serve`): a command that finds the profile held tells it
  // from a one-shot command (`startingDaemon`). Without it, `daemon status` said no daemon ran and `daemon stop` missed it.
  const unmark = mode === "daemon" ? markStarting(paths) : () => {};
  const release = () => { unmark(); locked(); };
  let runtime;
  // Made once the engine runs (it needs the engine), and asked by the engine from then on: an invitation over a chat it
  // names finds room when 32 others wait (`GroupAutoJoin.autoJoins`).
  let groupAuto: GroupAutoJoin | undefined;
  const autoJoins = (chat: string): boolean => !!groupAuto?.autoJoins(chat);
  // Online notices only from a daemon that says presence (`DaemonPresence.saysOnline`); a one-shot never says it.
  let presence: DaemonPresence | undefined;
  const onlineNotices = (): boolean => !!presence?.saysOnline();
  try {
    runtime = await startRuntime(paths, { ...options, ...(mode === "daemon" ? { logJoins: true } : {}), autoJoins, onlineNotices, keepNewest: BASELINE_NEWEST });
  } catch (error) {
    release();
    throw error;
  }
  const hub = new EventHub(paths.events, undefined, undefined, runtime.eventsKey);
  let calls!: CallManager;
  let groupCalls!: GroupCallManager;
  let companion!: CompanionManager;
  try {
    const { server, store } = runtime, node = server.node;
    companion = new CompanionManager({ engine: node, hub, runtime, profileDir: paths.dir, live: mode === "daemon" });
    // A store that was closed holds every note the hub made, and a history the engine has not touched since is as it
    // was closed: its newest messages say whether the hub is in step with it. Otherwise the whole history is read.
    // Those newest messages come from the whole histories the engine's start read, where it kept them unwritten since.
    const closed = !store.recovered;
    // A one-shot hears a few chats at most (an offline one, only the ones it changes itself): each one's notes are read,
    // and it is caught up, when its history's first event comes (`EventHub.perChat`). Not after a crash, which reads
    // every history whole.
    const oneByOne = mode === "one-shot" && closed;
    await hub.open({ seen: !oneByOne });
    const perChat = oneByOne && await hub.loadOwnNotes();
    if (oneByOne && !perChat) await hub.loadSeen();
    const kept = server.takeStartNewest();
    const whole = (id: string) => (id.startsWith("group:") ? node.groupMessages({ groupId: id.slice(6) }) : node.getMessages(id));
    const baseline = async () => {
      const now = node.getState();
      // The histories read here are the attach's too: one that changes before the hub is attached is read again then.
      const mark = server.historyMark;
      const histories = new Map<string, readonly StoredMessage[]>(), newest = new Map<string, readonly StoredMessage[]>();
      for (const id of [...now.links.map((link) => link.id), ...now.groups.map((group) => `group:${group.id}`)]) {
        const page = closed && !server.historyChanged(id) ? kept.get(id) ?? await node.messagePage({ linkId: id, limit: BASELINE_NEWEST }) : null;
        if (page && !page.more) histories.set(id, page.messages);
        else if (page && hub.inStep(id, page.messages)) newest.set(id, page.messages);
        else histories.set(id, await whole(id));
      }
      hub.baseline(now, histories, { newest, files: (id) => node.fileMessages(id) });
      // A transfer that ended while the last run stopped has no transfer in the engine any more: its record tells its end.
      await hub.ended((id) => fileStore.get(id));
      announceJoins(hub, node);
      return { mark, ids: [...histories.keys(), ...newest.keys()] };
    };
    let read: { mark: number; ids: string[] };
    if (perChat) {
      const now = node.getState();
      const ids = [...now.links.map((link) => link.id), ...now.groups.map((group) => `group:${group.id}`)];
      // Each history read when it is caught up, from the attach on: one changed before it is read whole then.
      read = { mark: server.historyMark, ids };
      const untouched = new Set(ids.filter((id) => !server.historyChanged(id)));
      hub.perChat(now, {
        newest: async (id) => (untouched.has(id) ? kept.get(id) ?? await node.messagePage({ linkId: id, limit: BASELINE_NEWEST }) : null),
        whole,
        files: (id) => node.fileMessages(id),
      });
      await hub.ended((id) => fileStore.get(id));
      announceJoins(hub, node);
    } else read = await baseline();
    // Calls (WISP 1100 § Calls): only a daemon answers and places them; a one-shot still reports one that rings.
    calls = new CallManager({ engine: node, emit: (type, id, fields) => hub.emit(type, id, fields), profileDir: paths.dir, socketDir, answers: mode === "daemon" });
    const manager = calls;
    hub.onCallSignal((chat, signal) => manager.onSignal(chat, signal));
    // A group's call without a call node (WISP 603): a daemon joins one when told to (`call join`), and says who comes into one.
    groupCalls = new GroupCallManager({ engine: node, emit: (type, id, fields) => hub.emit(type, id, fields), profileDir: paths.dir, socketDir, answers: mode === "daemon" });
    const groupManager = groupCalls;
    hub.onGroupCallSignal((group, signal) => groupManager.onSignal(group, signal));
    hub.onState((s) => groupManager.onState(s));
    reportAppFrames(hub, node, paths.dir);
    // Group invitations over the chats `group auto on --from` names: only a daemon accepts them, those that came while it was down too.
    const joiner = new GroupAutoJoin({ engine: node, profileDir: paths.dir, joins: mode === "daemon" });
    groupAuto = joiner;
    hub.onState((s) => joiner.check(s));
    server.attach(hub.sink, read);
    joiner.check(node.getState());
    await companion.startLive();
    // Presence (`settings set daemonPresence true`): only a daemon says it, while it runs.
    if (mode === "daemon") {
      const said = new DaemonPresence(node);
      presence = said;
      hub.onState((s) => said.check(s));
      said.check(node.getState());
    }
  } catch (error) {
    await companion?.close().catch(() => {});
    hub.release();
    await runtime.close().catch(() => {});
    release();
    throw error;
  }
  const ctx: ApiContext = { runtime, hub, mode, version, calls, groupCalls, groupAuto, companion };
  resumeHolds(ctx);
  let closing: Promise<void> | null = null;
  return {
    ctx,
    close: () => (closing ??= (async () => {
      // Every call is hung up, and every card update still waiting for its time sent, while the engine can still tell the contact.
      await Promise.all([calls.stopAll(), groupCalls.stopAll(), flushCardUpdates(ctx)]).catch(() => {});
      // The engine hands its state over 50 ms after a change: a one-shot's `chat rename` or `chat remove` returned
      // before that, and its event was never said (nor by the next start, which takes the chats as they are).
      // Before presence stops: it reads every state, and one after its stop said `active` again with a new timer.
      hub.sink.post({ kind: "state", state: runtime.server.node.getState() });
      presence?.stop();
      runtime.server.detach(hub.sink);
      // The chats still being caught up (`EventHub.perChat`) read their histories: before the engine closes.
      await hub.caughtUp();
      await companion.close().catch(() => {});
      // The seqs reserved past the last event go back, so the next start numbers on from it (`EventHub.release`).
      hub.release();
      await runtime.close().catch(() => {});
      release();
    })()),
  };
}

interface Request { id?: unknown; method?: unknown; params?: unknown }

/**
 * The local control API over the profile's Unix socket (0600 in the 0700 profile folder): one JSON object per line
 * each way. `events.subscribe` turns a connection into a stream of `{"event": …}` lines. The first line of every
 * connection is the daemon's `{"greeting": …}`, written before it reads anything, and `daemon.hello` answers a
 * client's nonce with the proof that this is the profile's daemon (`daemonProof.ts`).
 */
export interface Served {
  server: Server;
  /** Stops listening and ends every connection (subscribers too: they reconnect to the next daemon). */
  close(): Promise<void>;
}

export async function serve(host: Host): Promise<Served> {
  const { ctx } = host;
  const path = ctx.runtime.paths.socket;
  // The folder is owner-only before the socket is in it: nobody else can reach the socket in the moment before its chmod.
  if (process.platform !== "win32") {
    if (dirname(path) !== ctx.runtime.paths.dir) privateFolder(dirname(path), "the daemon will not put its socket there");
    else ownFolder(ctx.runtime.paths.dir, "the daemon will not put its socket there");
  }
  // A socket file left by a daemon that died: the lock says nobody holds the profile, so it is stale.
  if (existsSync(path)) rmSync(path, { force: true });
  // Written before the socket listens: a client reads it once something answered its hello.
  const secret = newDaemonSecret(ctx.runtime.paths.dir);
  const sockets = new Set<Socket>();
  const answering = new Set<Promise<void>>();
  const replays = new Set<Socket>();
  const stopping = new AbortController();
  ctx.stopping = stopping.signal;
  const server = createServer((socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
    connection(ctx, socket, secret, answering, replays);
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    // The socket file is made owner-only (the bind happens within listen), then chmod'ed below as well.
    const umask = ownerOnlyUmask();
    try { server.listen(path, () => { server.off("error", reject); resolve(); }); } finally { umask?.(); }
  });
  if (process.platform !== "win32") chmodSync(path, 0o600);
  unmarkStarting(ctx.runtime.paths);
  let closing: Promise<void> | null = null;
  return {
    server,
    close: () => (closing ??= new Promise<void>((resolve) => {
      // The socket first (its file goes at once), then the secret: a greeting copied from this daemon proves nothing once
      // it has stopped. The other way round, a client that found the secret gone in between (a read whose hello's
      // answer came just before) asked again on the socket still listening, and the close ended that connection as well:
      // "The daemon went away before it answered chat.list, twice".
      // The socket's file goes as the server closes; the folder made for it outside the profile goes once it has, when
      // empty: before the profile's lock is let go, so no next daemon of the profile has a socket in it yet.
      server.close(() => { dropRuntimeFolder(path); resolve(); });
      removeDaemonSecret(ctx.runtime.paths.dir);
      // The waits still open answer with what they know (`waits.ts`) before their connections end: a `send --wait`
      // ended by a restart has its `messageId`, and its message goes on, where it failed as "The daemon went away".
      stopping.abort();
      void within(Promise.all(answering), STOP_ANSWERS_MS).then(() => {
        for (const socket of sockets) socket.end();
        setTimeout(() => { for (const socket of sockets) socket.destroy(); }, 500).unref();
      });
    })),
  };
}

/** How long a stopping daemon gives the calls still open to answer before it ends their connections. */
export const STOP_ANSWERS_MS = 1_000;

/** Settles once `promise` has, or after `ms`. */
function within(promise: Promise<unknown>, ms: number): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    timer.unref();
    void promise.then(() => { clearTimeout(timer); resolve(); });
  });
}

/** Writes the daemon's start mark (`startingDaemon`); the function it returns removes it. A mark it cannot write is none. */
function markStarting(paths: ProfilePaths): () => void {
  try { writeFileSync(startingPath(paths.dir), String(process.pid), { mode: 0o600 }); } catch { /* read as a one-shot's hold */ }
  return () => unmarkStarting(paths);
}

function unmarkStarting(paths: ProfilePaths): void {
  try { rmSync(startingPath(paths.dir), { force: true }); } catch { /* gone already */ }
}

let guarded = false;

/**
 * A daemon says an error nobody caught (with its stack, on stderr: the daemon's log when detached) and keeps serving:
 * one request gone wrong must not take the profile offline. One-shot commands do not call this; they still fail loudly.
 *
 * `outputs`: what it writes to. A write there that fails (a pipe whose reader is gone: the process that started the
 * daemon died) is dropped, not an error nobody caught: saying it would be one more failed write, and the next, with
 * no turn left for anything else (a full core, and no stop on SIGTERM).
 */
export function keepServing(
  proc: Pick<NodeJS.Process, "on"> = process,
  write: (text: string) => void = (text) => { process.stderr.write(text); },
  outputs: Pick<NodeJS.WriteStream, "on">[] = proc === process ? [process.stdout, process.stderr] : [],
): void {
  if (proc === process) { if (guarded) return; guarded = true; }
  const log = (what: string) => (error: unknown) => {
    try { write(`ghostly: ${what}, the daemon keeps serving: ${error instanceof Error ? error.stack ?? error.message : String(error)}\n`); } catch { /* stderr is gone */ }
  };
  for (const output of outputs) output.on("error", () => { /* nobody reads it any more */ });
  proc.on("unhandledRejection", log("unhandled rejection"));
  proc.on("uncaughtException", log("uncaught exception"));
}

/** Sets a 077 umask; the function it returns puts the old one back. Null where there is none (Windows, a worker). */
function ownerOnlyUmask(): (() => void) | null {
  if (process.platform === "win32") return null;
  try {
    const old = process.umask(0o077);
    return () => { process.umask(old); };
  } catch { return null; }
}

/** A client's nonce: 16 to 64 bytes as lowercase hex, so the proof is over nothing but a nonce. */
const NONCE = /^(?:[0-9a-f]{2}){16,64}$/;

/**
 * `answering`: the calls of every connection still open, which a stopping daemon answers before it ends them.
 * `replays`: the connections whose replay is not read yet, oldest first (`MAX_REPLAYS_UNREAD`).
 */
function connection(ctx: ApiContext, socket: Socket, secret: Buffer, answering: Set<Promise<void>>, replays: Set<Socket>): void {
  const unsubscribes: (() => void)[] = [];
  // A replay raises the limit by what it wrote; once the client has read everything, it is MAX_UNREAD again.
  let limit = MAX_UNREAD;
  const unsubscribe = () => { for (const off of unsubscribes.splice(0)) off(); };
  // The client that asked the calls still open went away (Ctrl-C on the command): `CallScope.gone`.
  const gone = new AbortController();
  socket.on("close", () => gone.abort());
  // Ended, not destroyed: the client still reads whole lines up to the last one written, then the end.
  const write = (value: unknown, replayed = false) => {
    if (socket.destroyed || socket.writableEnded) return;
    if (!replayed && socket.writableLength > limit) { unsubscribe(); socket.end(); return; }
    socket.write(JSON.stringify(value) + "\n");
  };
  socket.on("drain", () => { limit = MAX_UNREAD; replays.delete(socket); });
  socket.on("close", () => { replays.delete(socket); unsubscribe(); });
  socket.on("error", () => {});
  // Before anything is read: a client writes nothing until this proves the daemon (`provesGreeting`).
  write(greeting(secret));
  const lines = createInterface({ input: socket, crlfDelay: Infinity });
  // readline passes on its input's errors: a client that went away with lines still unread (ECONNRESET) is no error.
  lines.on("error", () => {});
  let buffered = 0;
  socket.on("data", (chunk) => { buffered += chunk.length; if (buffered > MAX_LINE) socket.destroy(); });
  lines.on("line", (line) => {
    buffered = 0;
    if (!line.trim()) return;
    let request: Request;
    try { request = JSON.parse(line) as Request; } catch { write({ id: null, error: new CliError("bad_request", "Not JSON").toJSON() }); return; }
    // `null` threw below (an uncaught exception), and the lines that came with it in one chunk went unanswered; a list
    // or a number was told "method is required".
    if (typeof request !== "object" || request === null || Array.isArray(request)) { write({ id: null, error: new CliError("bad_request", 'A request is a JSON object: {"id", "method", "params"}').toJSON() }); return; }
    const id = typeof request.id === "number" || typeof request.id === "string" ? request.id : null;
    if (typeof request.method !== "string") { write({ id, error: new CliError("bad_request", "method is required").toJSON() }); return; }
    if (request.method === HELLO) {
      const nonce = (request.params as { nonce?: unknown } | undefined)?.nonce;
      if (typeof nonce !== "string" || !NONCE.test(nonce)) { write({ id, error: new CliError("bad_request", "daemon.hello takes a nonce: 16 to 64 bytes as lowercase hex").toJSON() }); return; }
      // Its release too: a command's version check reads it here (main.ts `warnVersion`). It asked `status` ahead of
      // every command, which built every chat's and group's view: ~11 ms of this thread per command at 500 chats.
      write({ id, result: { proof: proof(secret, "daemon", nonce), version: ctx.version } });
      return;
    }
    if (request.method === "events.subscribe") {
      // One stream per connection: a second would get every event again, and its replay would pass the bound once more.
      if (unsubscribes.length) { write({ id, error: new CliError("bad_request", "This connection is subscribed already: open another one for a new stream").toJSON() }); return; }
      // A since that is wrong, or a journal that cannot be replayed, is the answer, never a subscription that then says nothing.
      let since: number;
      let replay: GhostlyEvent[];
      try {
        since = sinceSeq((request.params ?? {}) as Params, ctx.hub.lastSeq);
        replay = ctx.hub.replay(since);
      } catch (error) { write({ id, error: asCliError(error).toJSON() }); return; }
      // Live events queue while the journal replays, so none falls between the two.
      const queued: GhostlyEvent[] = [];
      let replaying = true;
      unsubscribes.push(ctx.hub.onEvent((event) => { if (replaying) queued.push(event); else write({ event }); }));
      write({ id, result: { subscribed: true, lastSeq: ctx.hub.lastSeq } });
      let last = since;
      for (const event of replay) { write({ event }, true); last = event.seq; }
      limit = Math.max(limit, socket.writableLength + MAX_UNREAD);
      // Unread until it drains (a replay that fit in the socket's own buffer never waited); past the bound, the oldest
      // others are cut, this one never.
      if (socket.writableNeedDrain) {
        replays.add(socket);
        let held = 0;
        for (const other of replays) held += other.writableLength;
        for (const other of replays) {
          if (held <= MAX_REPLAYS_UNREAD) break;
          if (other === socket) continue;
          held -= other.writableLength;
          replays.delete(other);
          other.destroy();
        }
      }
      replaying = false;
      for (const event of queued) if (event.seq > last) write({ event });
      return;
    }
    const answered = callApi(ctx, request.method, request.params ?? {}, { gone: gone.signal }).then(
      (result) => write({ id, result: result ?? null }),
      (error) => write({ id, error: asCliError(error).toJSON() }),
    );
    answering.add(answered);
    void answered.then(() => answering.delete(answered));
  });
}
