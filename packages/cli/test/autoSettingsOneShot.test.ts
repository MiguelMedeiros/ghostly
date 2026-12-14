// covers: headless.one-shot, headless.calls, headless.group-auto
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createIdentity } from "@ghostly/core";
import type { StoredLink } from "@ghostly/browser/shared/types";
import { error, ghostly, home, localRelay, ok, type LocalRelay } from "./support/cli";
import { profilePaths } from "../src/profiles";

/**
 * A one-shot `call auto on|off` and `group auto on|off` (no daemon) leave every saved 1:1 chat unstarted, as the read
 * form with no on|off does (`readsNoHistory`): each only writes a setting of the profile (calls.json, groups.json), and
 * `--from` finds the chats it names in the chat list, where an unstarted chat is too. Each read every 1:1 chat's history
 * at start first (twice its 300 rows here): with 10 chats and 50,000 messages, 0.38 s and 185 MB instead of 0.28 s and
 * 156 MB.
 *
 * What is counted is the message rows the CLI's SQLite statements hand back per chat (a preload wraps `node:sqlite`).
 */
const HISTORY = 300;
const CHATS = ["chat-alice", "chat-bob"];

const chat = (id: string, label: string, peer: string, peerNick?: string) => ({ id, profile: "paired-chat/1", createdAt: 1, label, seedB64: createIdentity().seedB64,
  encKeyB64: createIdentity().seedB64, peerPubKeyZ32: peer, participationSeed: createIdentity().seedB64,
  pairedPeerKey: peer, peerTrust: { version: 1 }, ...(peerNick !== undefined && { peerNick }) }) as StoredLink;

/** Counts, per chat, the message rows each `ghostly` process read from messages.sqlite; one JSON line per process. */
const COUNTER = `
const { appendFileSync } = require("node:fs");
const emit = process.emitWarning;
process.emitWarning = () => {};
let sqlite;
try { sqlite = require("node:sqlite"); } finally { process.emitWarning = emit; }
const reads = {};
for (const name of ["all", "get"]) {
  const own = sqlite.StatementSync.prototype[name];
  sqlite.StatementSync.prototype[name] = function (...args) {
    const out = own.apply(this, args);
    if (/FROM messages WHERE link_id = \\?/.test(this.sourceSQL) && typeof args[0] === "string") {
      reads[args[0]] = (reads[args[0]] ?? 0) + (Array.isArray(out) ? out.length : out ? 1 : 0);
    }
    return out;
  };
}
process.on("exit", () => appendFileSync(process.env.GHOSTLY_TEST_READS, JSON.stringify(reads) + "\\n"));
`;

describe("one-shot call auto and group auto on|off", { timeout: 180_000 }, () => {
  const dir = home("auto-settings-one-shot");
  const paths = profilePaths(dir, "default");
  const counter = join(dir, "count-reads.cjs"), readsFile = join(dir, "reads.jsonl");
  const alice = createIdentity().pubKeyZ32, bob = createIdentity().pubKeyZ32;
  let relay: LocalRelay;
  let env: NodeJS.ProcessEnv;

  beforeAll(async () => {
    relay = await localRelay();
    env = { GHOSTLY_PKARR_RELAYS: relay.url };
    ok(await ghostly(["--home", dir, "status"], { env }));
    ok(await ghostly(["--home", dir, "group", "create", "Crew"], { env }));
    const { openPersistentIndexedDb } = await import("../src/runtime/storage");
    const store = await openPersistentIndexedDb(paths.db);
    const { db } = await import("@ghostly/browser/engine/db");
    await db.putLink(chat("chat-alice", "Alice", alice, "Alice Liddell"));
    await db.putLink(chat("chat-bob", "Bob", bob));
    for (const linkId of CHATS) {
      for (let i = 0; i < HISTORY; i++) {
        await db.putMessage({ linkId, id: `peer_${linkId}_${i}`, text: `text ${i}`, sender: "peer", timestamp: 1_000 + i, via: "datalink" });
      }
    }
    await store.close();
    writeFileSync(counter, COUNTER);
  }, 120_000);
  afterAll(() => {
    relay?.close();
    rmSync(dir, { recursive: true, force: true });
  });

  /** `args` as a one-shot, and the message rows it read of each 1:1 chat. */
  const counted = async (args: string[]) => {
    writeFileSync(readsFile, "");
    const result = await ghostly(["--home", dir, ...args], { env: { ...env, NODE_OPTIONS: `--require "${counter}"`, GHOSTLY_TEST_READS: readsFile } });
    const rows = Object.fromEntries(CHATS.map((id) => [id, 0]));
    for (const line of readFileSync(readsFile, "utf8").split("\n").filter(Boolean)) {
      for (const [id, n] of Object.entries(JSON.parse(line) as Record<string, number>)) if (id in rows) rows[id] += n;
    }
    return { result, rows };
  };

  it("resolves --from to a saved chat and writes the setting, with no chat's history read", async () => {
    // The read form, which leaves the chats unstarted already: what reading no history costs.
    const read = await counted(["call", "auto"]);
    expect(ok(read.result)).toMatchObject({ autoAnswer: { on: false, from: [] } });
    for (const id of CHATS) expect(read.rows[id], id).toBeLessThan(HISTORY / 10);

    const callOn = await counted(["call", "auto", "on", "--from", "Alice"]);
    expect(ok(callOn.result)).toEqual({ autoAnswer: { on: true, from: ["chat-alice"], rate: 48000 } });
    expect(JSON.parse(readFileSync(join(paths.dir, "calls.json"), "utf8"))).toMatchObject({ autoAnswer: { on: true, from: ["chat-alice"] } });
    expect(callOn.rows).toEqual(read.rows);

    const groupOn = await counted(["group", "auto", "on", "--from", "Bob"]);
    expect(ok(groupOn.result)).toEqual({ autoJoin: { on: true, from: ["chat-bob"] } });
    expect(JSON.parse(readFileSync(join(paths.dir, "groups.json"), "utf8"))).toEqual({ autoJoin: { from: [{ chat: "chat-bob", contact: bob }] } });
    expect(groupOn.rows).toEqual(read.rows);

    for (const args of [["call", "auto", "off"], ["group", "auto", "off"]]) {
      const off = await counted(args);
      expect(ok(off.result), args.join(" ")).toMatchObject(args[0] === "call" ? { autoAnswer: { on: false, from: [] } } : { autoJoin: { on: false, from: [] } });
      expect(off.rows, args.join(" ")).toEqual(read.rows);
    }
    expect(JSON.parse(readFileSync(join(paths.dir, "calls.json"), "utf8"))).toMatchObject({ autoAnswer: { on: false, from: [] } });
    expect(JSON.parse(readFileSync(join(paths.dir, "groups.json"), "utf8"))).toEqual({ autoJoin: { from: [] } });
  });

  it("refuses a group's name and a name a contact chose, as with every chat started", async () => {
    // The saved group is listed with the chats unstarted: its name is said to be a group's, with its id.
    const group = await counted(["group", "auto", "on", "--from", "Crew"]);
    expect(error(group.result, "not_found", 3).message).toBe("\"Crew\" is a group, not a chat (ghostly chat list)");
    // The name Alice gave herself is the unstarted chat's too: refused, never a grant.
    const theirs = await counted(["call", "auto", "on", "--from", "Alice Liddell"]);
    expect(error(theirs.result, "bad_request", 1).message).toContain("names a chat only by what its contact chose");
    for (const run of [group, theirs]) for (const id of CHATS) expect(run.rows[id], id).toBeLessThan(HISTORY / 10);
    expect(existsSync(join(paths.dir, "groups.json")) ? JSON.parse(readFileSync(join(paths.dir, "groups.json"), "utf8")) : { autoJoin: { from: [] } }).toEqual({ autoJoin: { from: [] } });
  });
});
