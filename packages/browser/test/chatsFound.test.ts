import "fake-indexeddb/auto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createIdentity, type PkarrTransport } from "@ghostly/core";
import { ChatTextSearch, SEARCH_KEPT_MS, type SearchPortSource } from "../src/engine/chatSearch";
import { messageMatchesSearch, normalizeSearchQuery } from "../src/engine/storagePort";
import { GhostlyNode } from "../src/engine/node";
import { db } from "../src/engine/db";
import { STORES, transact } from "../src/shared/idb";
import { refusedRow } from "../src/shared/refusals";
import type { StoredLink, StoredMessage } from "../src/shared/types";
// covers: chats.list.search

/*
 * The chat list's search over the chats' whole histories, in the engine (`chatsFound`): the extension's pages hold each
 * chat's newest page only, and the first letter typed in the search asked for every 1:1 chat's whole history over the
 * port, as JSON. The engine answers which chats, reading each chat's texts once while the search lasts, and again after
 * the chat changed.
 */

const row = (linkId: string, id: string, text: string, sender: "me" | "peer" = "peer"): StoredMessage =>
  ({ linkId, id, wireId: id, text, sender, timestamp: 1_700_000_000_000 + Number(id.replace(/\D/g, "") || 0), via: "datalink" });
/** The rows of `stored` by their ids, as the store reads them again after a change. */
const rowsOf = (stored: Record<string, StoredMessage[]>) => async (linkId: string, ids: readonly string[]) =>
  ids.map((id) => stored[linkId]?.find((m) => m.id === id));

describe("the chats' texts searched in the engine", () => {
  afterEach(() => vi.useRealTimers());

  it("finds the chats with the query in any message, whatever the case and the accents, reading each once", async () => {
    const stored: Record<string, StoredMessage[]> = {
      a: [row("a", "1", "See you at the Café"), row("a", "2", "ok")],
      b: [row("b", "1", "nothing here")],
      c: [row("c", "1", "CAFE AU LAIT")],
    };
    const reads: string[] = [];
    const search = new ChatTextSearch(async (linkId) => { reads.push(linkId); return stored[linkId] ?? []; }, rowsOf(stored));
    expect(await search.found(["a", "b", "c"], "cafe")).toEqual(["a", "c"]);
    expect(await search.found(["a", "b", "c"], "café a")).toEqual(["c"]);
    expect(await search.found(["c", "a"], "c")).toEqual(["c", "a"]);
    expect(await search.found(["a", "b"], "")).toEqual([]);
    expect(reads).toEqual(["a", "b", "c"]);
  });

  it("reads a chat again after it changed, and lets every text go a while after the last search", async () => {
    vi.useFakeTimers();
    const stored: Record<string, StoredMessage[]> = { a: [row("a", "1", "first")], b: [row("b", "1", "other")] };
    const reads: string[] = [];
    const search = new ChatTextSearch(async (linkId) => { reads.push(linkId); return stored[linkId]; }, rowsOf(stored));
    expect(await search.found(["a", "b"], "second")).toEqual([]);
    stored.a = [...stored.a, row("a", "2", "second")];
    search.changed("a", ["2"]);
    expect(await search.found(["a", "b"], "second")).toEqual(["a"]);
    expect(reads).toEqual(["a", "b"]);
    await vi.advanceTimersByTimeAsync(SEARCH_KEPT_MS - 1);
    expect(await search.found(["a", "b"], "first")).toEqual(["a"]);
    expect(reads).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(SEARCH_KEPT_MS);
    expect(await search.found(["a", "b"], "first")).toEqual(["a"]);
    expect(reads).toEqual(["a", "b", "a", "b"]);
  });

  it("reads again only the rows that changed, not the chat's whole history, however often it changes", async () => {
    const stored = new Map(Array.from({ length: 1_000 }, (_, i) => [`m${i}`, row("a", `m${i}`, `line ${i}.`)]));
    const whole: string[] = [];
    const rows: string[][] = [];
    const search = new ChatTextSearch(
      async (linkId) => { whole.push(linkId); return [...stored.values()]; },
      async (_linkId, ids) => { rows.push([...ids]); return ids.map((id) => stored.get(id)); },
    );
    expect(await search.found(["a"], "line 7.")).toEqual(["a"]);
    // A chat catching up, a message at a time, with the search typed: each answer reads the new rows only.
    for (let i = 1_000; i < 1_010; i++) {
      stored.set(`m${i}`, row("a", `m${i}`, `catching up ${i}`));
      search.changed("a", [`m${i}`]);
      expect(await search.found(["a"], `catching up ${i}`)).toEqual(["a"]);
    }
    // An edit finds the chat by its new words only, a delete by none of its words.
    stored.set("m3", row("a", "m3", "the old soup"));
    stored.delete("m1009");
    search.changed("a", ["m3", "m1009"]);
    expect(await search.found(["a"], "soup")).toEqual(["a"]);
    expect(await search.found(["a"], "line 3.")).toEqual([]);
    expect(await search.found(["a"], "catching up 1009")).toEqual([]);
    expect(whole).toEqual(["a"]);
    expect(rows.flat()).toHaveLength(12);
  });

  it("reads again a row that changed while the chat's history was still being read", async () => {
    const stored = new Map([["m1", row("a", "m1", "first")]]);
    let readWhole: (() => void) | undefined;
    const search = new ChatTextSearch(
      async () => {
        const before = [...stored.values()];
        // The first read is slow; any later one is quick.
        if (!readWhole) await new Promise<void>((resolve) => { readWhole = resolve; });
        return before;
      },
      async (_linkId, ids) => ids.map((id) => stored.get(id)),
    );
    const first = search.found(["a"], "second");
    await vi.waitFor(() => expect(readWhole).toBeTypeOf("function"));
    stored.set("m2", row("a", "m2", "second"));
    search.changed("a", ["m2"]);
    readWhole!();
    // The answer asked before the change may miss it; the next one has it.
    await first;
    expect(await search.found(["a"], "second")).toEqual(["a"]);
  });

  it("reads a text with its formatting's marks left out, a file by its name, and no payment lines", async () => {
    const stored: Record<string, StoredMessage[]> = {
      a: [row("a", "1", "*hello* world"), row("a", "2", "read [the plan](https://ghostly.tools/p) now"), row("a", "3", "run ||npm ci|| first")],
      b: [{ ...row("b", "1", "Payment of 21 sats"), paymentId: "p1" }, { ...row("b", "2", "here is the plan"), file: { id: "f", name: "report.pdf", size: 1, mime: "application/pdf" } as never }],
      c: [row("c", "1", "my_snake_case var")],
    };
    const search = new ChatTextSearch(async (linkId) => stored[linkId] ?? [], rowsOf(stored));
    const found = (query: string) => search.found(["a", "b", "c"], query);
    expect(await found("hello world")).toEqual(["a"]);
    expect(await found("the plan now")).toEqual(["a"]);
    expect(await found("ghostly.tools/p")).toEqual(["a"]);
    expect(await found("npm ci first")).toEqual(["a"]);
    expect(await found("snake_case")).toEqual(["c"]);
    expect(await found("Payment of")).toEqual([]);
    expect(await found("report.pdf")).toEqual(["b"]);
    expect(await found("here is")).toEqual([]);
  });

  it("does not keep a read that failed", async () => {
    let fail = true;
    const search = new ChatTextSearch(async () => { if (fail) throw new Error("store closed"); return [row("a", "1", "hello")]; }, async () => []);
    await expect(search.found(["a"], "hello")).rejects.toThrow("store closed");
    fail = false;
    expect(await search.found(["a"], "hello")).toEqual(["a"]);
  });

  it("finds no chat by a line the pages draw as the app's own: a joined line, a refused payment's", async () => {
    const reason = "Ecash from 127.0.0.1 is not accepted";
    const stored: Record<string, StoredMessage[]> = {
      // Every paired chat has its joined line: theirs (as the engine took it) and mine.
      joined: [{ ...row("joined", "1", "👋 Alice joined"), joinLine: true }, row("joined", "2", "👋 joined", "me")],
      refused: [{ ...row("refused", "peer_7_refused", ""), ...refusedRow({ amount: 21, network: "mainnet", reason }) }],
      // A line an older version stored in English, without its values.
      older: [row("older", "peer_8_refused", "Could not receive 1,000 sats: This ecash was already spent somewhere else")],
      // The same words written by a person are their messages.
      texts: [row("texts", "peer_9", "We joined the club"), row("texts", "peer_10", "Could not receive 5 sats: try again", "peer")],
    };
    const search = new ChatTextSearch(async (linkId) => stored[linkId] ?? [], rowsOf(stored));
    const found = (query: string) => search.found(Object.keys(stored), query);
    expect(await found("joined")).toEqual(["texts"]);
    expect(await found("alice")).toEqual([]);
    expect(await found("sats")).toEqual(["texts"]);
    expect(await found("could not receive")).toEqual(["texts"]);
    expect(await found(reason)).toEqual([]);
    expect(await found("already spent")).toEqual([]);
    expect(await found("the club")).toEqual(["texts"]);
  });
});

/**
 * The store's bounded search (`StoragePort.searchMessages`), newest row first, as IndexedDB walks `byLinkTime`: it counts
 * the rows it reads per chat.
 */
function countingPort(stored: Record<string, StoredMessage[]>) {
  const scanned: Record<string, number> = {};
  const port: SearchPortSource = {
    async searchMessages(query, { linkId, limit, cursor, maxScan }) {
      const normalized = normalizeSearchQuery(query);
      const rows = [...stored[linkId!] ?? []].sort((a, b) => b.timestamp - a.timestamp || (a.id < b.id ? 1 : -1));
      let at = cursor ? rows.findIndex((m) => m.id === cursor.id) + 1 : 0;
      const messages: StoredMessage[] = [];
      for (let read = 0; at < rows.length; at++, read++) {
        if (messages.length >= limit || (maxScan !== undefined && read >= maxScan)) {
          const last = rows[at - 1]!;
          return { messages, nextCursor: { linkId: linkId!, timestamp: last.timestamp, id: last.id } };
        }
        scanned[linkId!] = (scanned[linkId!] ?? 0) + 1;
        if (messageMatchesSearch(rows[at]!, normalized)) messages.push(rows[at]!);
      }
      await Promise.resolve();
      return { messages };
    },
  };
  return { port, scanned };
}

describe("the chats' texts searched through the store", () => {
  /*
   * Each letter typed in the chat list's search is a new query. A long chat with none of it was read whole again at each
   * letter, in IndexedDB, beside the reads the letters before it still ran: about 6.5 s a letter for 100,000 rows in the
   * extension's peer. A query holding a shorter one that found nothing in a chat finds nothing there either.
   */
  const long = (linkId: string, count: number) => Array.from({ length: count }, (_, i) => row(linkId, String(i + 1), `lorem ipsum dolor sit amet ${i}`));

  it("reads a long chat with none of the word once while it is typed, not once per letter", async () => {
    const { port, scanned } = countingPort({ quiet: long("quiet", 3_000), other: [...long("other", 10), row("other", "99", "a needle here")] });
    const search = new ChatTextSearch(port);
    for (const typed of ["n", "ne", "nee", "need", "needl", "needle"]) expect(await search.found(["quiet", "other"], typed)).toEqual(["other"]);
    expect(scanned.quiet).toBe(3_000);
  });

  it("reads it once too when the letters come before the first answer, as a page sends them", async () => {
    const { port, scanned } = countingPort({ quiet: long("quiet", 3_000), other: [row("other", "1", "a needle here")] });
    const search = new ChatTextSearch(port);
    const answers = await Promise.all(["n", "ne", "nee", "need"].map((typed) => search.found(["quiet", "other"], typed)));
    expect(answers).toEqual([["other"], ["other"], ["other"], ["other"]]);
    expect(scanned.quiet).toBe(3_000);
  });

  it("reads a chat again for a longer word once it changed, and where the shorter one was found", async () => {
    const stored = { quiet: long("quiet", 600) };
    const { port, scanned } = countingPort(stored);
    const search = new ChatTextSearch(port);
    expect(await search.found(["quiet"], "nee")).toEqual([]);
    stored.quiet = [...stored.quiet, row("quiet", "700", "the needle came")];
    search.changed("quiet", ["700"]);
    expect(await search.found(["quiet"], "need")).toEqual(["quiet"]);
    // "lo" is found on the row below the needle; "lor" on that same row with nothing read, and "lorx" reads only what is
    // older than it.
    expect(await search.found(["quiet"], "lo")).toEqual(["quiet"]);
    expect(await search.found(["quiet"], "lor")).toEqual(["quiet"]);
    expect(await search.found(["quiet"], "lorx")).toEqual([]);
    expect(scanned.quiet).toBe(600 + 1 + 2 + 0 + 599);
  });

  it("reads a long chat once while a word found only far back is typed, not down to it again at each letter", async () => {
    const far = long("far", 3_000);
    far[0] = row("far", "1", "a xylophone");
    const { port, scanned } = countingPort({ far });
    const search = new ChatTextSearch(port);
    for (const typed of ["x", "xy", "xyl", "xylo"]) expect(await search.found(["far"], typed)).toEqual(["far"]);
    expect(await search.found(["far"], "xylos")).toEqual([]);
    expect(scanned.far).toBe(3_000);
  });

  it("keeps the newest 16 queries of a chat, and reads the chat again for one asked before them", async () => {
    const { port, scanned } = countingPort({ quiet: long("quiet", 100) });
    const search = new ChatTextSearch(port);
    const words = Array.from({ length: 17 }, (_, i) => `zz${i}q`);
    for (const word of words) expect(await search.found(["quiet"], word)).toEqual([]);
    expect(scanned.quiet).toBe(17 * 100);
    expect(await search.found(["quiet"], words[16]!)).toEqual([]);
    expect(scanned.quiet).toBe(17 * 100);
    expect(await search.found(["quiet"], words[0]!)).toEqual([]);
    expect(scanned.quiet).toBe(18 * 100);
  });

  it("reads a chat for a longer word when the shorter one's read failed", async () => {
    const { port, scanned } = countingPort({ found: [row("found", "1", "a needle here")] });
    let fail = true;
    const search = new ChatTextSearch({ searchMessages: async (query, options) => { if (fail) throw new Error("store closed"); return port.searchMessages(query, options); } });
    const failed = search.found(["found"], "ne");
    fail = false;
    const longer = search.found(["found"], "nee");
    await expect(failed).rejects.toThrow("store closed");
    expect(await longer).toEqual(["found"]);
    expect(scanned.found).toBe(1);
  });
});

/** A transport that sends nothing: the node runs in limited mode, and nothing it does here needs the network. */
const transport: PkarrTransport = {
  publish: async () => {}, publishPayload: async () => {}, resolve: async () => null,
  describe: () => ({ protocol: "none", relays: [] }), turnRead: async () => [], turnPut: async () => [],
};
const chat = (): StoredLink => ({ id: `chat-${crypto.randomUUID().slice(0, 8)}`, profile: "paired-chat/1", createdAt: 1, seedB64: createIdentity().seedB64,
  encKeyB64: createIdentity().seedB64, peerPubKeyZ32: createIdentity().pubKeyZ32, participationSeed: createIdentity().seedB64 });
const nodes: GhostlyNode[] = [];

describe("chatsFound", () => {
  beforeEach(async () => {
    const stores = [STORES.settings, STORES.links, STORES.messages];
    await transact(stores, (s) => { for (const name of stores) s[name].clear(); });
  });
  afterEach(async () => { for (const node of nodes.splice(0)) await node.shutdown().catch(() => {}); });

  it("answers the 1:1 chats whose stored history holds the query, and what an edit changed", async () => {
    const [a, b] = [chat(), chat()];
    for (const link of [a, b]) await db.putLink(link);
    for (let i = 0; i < 500; i++) await db.putMessage(row(a.id, `m${i}`, i === 3 ? "the old Recipe" : `line ${i}`, "me"));
    await db.putMessage(row(b.id, "m1", "recipe for bread"));
    const node = new GhostlyNode({ onState: () => {}, onMessages: () => {}, onMessageChanges: () => {}, onCallSignal: () => {} }, { transport, limited: true, automaticWallets: false });
    nodes.push(node);
    await node.start();
    expect(await node.chatsFound({ query: "recipe", linkIds: [a.id, b.id] })).toEqual([a.id, b.id]);
    // Only the chats asked about, and only chats: no other id is read.
    expect(await node.chatsFound({ query: "recipe", linkIds: [b.id, "group:nope", "nobody"] })).toEqual([b.id]);
    // An edit is a change the pages hear: the next search reads the chat again.
    expect((await node.editMessage({ linkId: a.id, messageId: "m3", text: "the old soup" })).error).toBeNull();
    expect(await node.chatsFound({ query: "recipe", linkIds: [a.id, b.id] })).toEqual([b.id]);
    expect(await node.chatsFound({ query: "SOUP", linkIds: [a.id, b.id] })).toEqual([a.id]);
    await expect(node.chatsFound({ query: "soup" } as never)).rejects.toThrow("linkIds");
    await expect(node.chatsFound({ linkIds: [a.id] } as never)).rejects.toThrow("query");
  });
});
