import "fake-indexeddb/auto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { db } from "@ghostly/browser/engine/db";
import type { StoredMessage } from "@ghostly/browser/shared/types";
import { openSqliteMessageStore, type SqliteMessageStore } from "../src/runtime/messageStoreSqlite";
// covers: headless.storage

/**
 * A row whose `timestamp` is NaN or ±Infinity (a legacy row, a local bug) reads in the SQLite store as it does in the
 * IndexedDB one (`db`): NaN is not in the time index, so pages, summaries and searches leave it out; ±Infinity sorts
 * at its ends. The same rows go to both stores and the answers are compared.
 */
const dirs: string[] = [];
const stores: SqliteMessageStore[] = [];

afterEach(() => {
  for (const s of stores.splice(0)) s.close();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

async function openStore(sealed = false): Promise<SqliteMessageStore> {
  const dir = mkdtempSync(join(tmpdir(), "ghostly-msg-ts-"));
  dirs.push(dir);
  const store = await openSqliteMessageStore(join(dir, "messages.db"), sealed ? { sealed: true, key: new Uint8Array(32).fill(7) } : {});
  stores.push(store);
  return store;
}

const msg = (linkId: string, id: string, timestamp: number, extra: Partial<StoredMessage> = {}): StoredMessage =>
  ({ linkId, id, timestamp, text: `text ${id}`, sender: "me", via: "datalink", ...extra });

const putBoth = async (store: SqliteMessageStore, rows: readonly StoredMessage[]) => {
  for (const row of rows) await db.putMessage(row);
  store.putMessages(rows);
};

const ids = (rows: readonly StoredMessage[]) => rows.map((m) => m.id);

describe("SqliteMessageStore rows with a NaN or Infinity timestamp", () => {
  it.each([false, true])("pages them as the IndexedDB store does (sealed: %s)", async (sealed) => {
    const linkId = `ts-page-${sealed}`;
    const store = await openStore(sealed);
    await putBoth(store, [msg(linkId, "a", 100), msg(linkId, "b", NaN), msg(linkId, "c", 300), msg(linkId, "d", Infinity)]);

    const want = await db.getMessagePage(linkId, { limit: 10 });
    expect(ids(want.messages)).toEqual(["a", "c", "d"]);
    expect(ids(store.getMessagePage(linkId, { limit: 10 }).messages)).toEqual(ids(want.messages));

    // Walking back one row at a time from the Infinity row reaches the oldest and stops.
    const walk = async (read: (before?: { timestamp: number; id: string }) => Promise<{ messages: StoredMessage[]; more: boolean }>) => {
      const seen: string[] = [];
      let before: { timestamp: number; id: string } | undefined;
      for (let i = 0; i < 10; i++) {
        const page = await read(before);
        seen.push(...ids(page.messages));
        if (!page.more) break;
        before = { timestamp: page.messages[0]!.timestamp, id: page.messages[0]!.id };
      }
      return seen;
    };
    const wantWalk = await walk((before) => db.getMessagePage(linkId, { limit: 1, before }));
    expect(wantWalk).toEqual(["d", "c", "a"]);
    expect(await walk(async (before) => store.getMessagePage(linkId, { limit: 1, before }))).toEqual(wantWalk);
  });

  it("reads the newest page off the time index, NaN rows left out, with no sort", async () => {
    const store = await openStore();
    const plan = (store.db.prepare(
      "EXPLAIN QUERY PLAN SELECT id, payload FROM messages WHERE link_id = ? AND sort_ts IS NOT NULL ORDER BY sort_ts DESC, id DESC LIMIT ?",
    ).all("c1", 10) as { detail: string }[]).map((r) => r.detail).join("\n");
    expect(plan).toContain("idx_messages_link_time");
    expect(plan).not.toContain("TEMP B-TREE");
  });

  it.each([false, true])("lets a summary walk past a page that ends at a NaN row (sealed: %s)", async (sealed) => {
    const linkId = `ts-summary-${sealed}`;
    const store = await openStore(sealed);
    // 63 newer rows and the NaN row fill the summary's 64-row first page when NaN reads as time 0 (id "nan" > "a-peer").
    await putBoth(store, [
      msg(linkId, "a-peer", 0, { sender: "peer" }),
      msg(linkId, "nan", NaN),
      ...Array.from({ length: 63 }, (_, i) => msg(linkId, `me-${String(i).padStart(2, "0")}`, 1_000 + i)),
    ]);

    const want = await db.getMessageSummary(linkId, { scanLimit: 200 });
    expect(want.lastPeerMessage?.id).toBe("a-peer");
    const got = store.getMessageSummary(linkId, { scanLimit: 200 });
    expect(got.lastPeerMessage?.id).toBe(want.lastPeerMessage?.id);
    expect(got.truncated).toBe(want.truncated);
  });

  it.each([false, true])("leaves a NaN row out of a search, as the IndexedDB store does (sealed: %s)", async (sealed) => {
    const linkId = `ts-search-${sealed}`;
    const store = await openStore(sealed);
    await putBoth(store, [
      msg(linkId, "a", 100, { text: "needle a" }), msg(linkId, "b", NaN, { text: "needle b" }), msg(linkId, "c", Infinity, { text: "needle c" }),
    ]);

    for (const query of ["needle", "ne"]) {
      const want = await db.searchMessages(query, { linkId, limit: 10 });
      expect(ids(want.messages)).toEqual(["c", "a"]);
      expect(ids(store.searchMessages(query, { linkId, limit: 10 }).messages)).toEqual(ids(want.messages));
    }
  });
});
