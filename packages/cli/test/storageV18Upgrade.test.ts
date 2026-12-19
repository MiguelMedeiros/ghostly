import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { StoredMessage } from "@ghostly/browser/shared/types";
import { openPersistentIndexedDb, type PersistentIndexedDb } from "../src/runtime/storage";
// covers: headless.storage

const dirs: string[] = [];
const opened: PersistentIndexedDb[] = [];

afterEach(async () => {
  await Promise.all(opened.splice(0).map((s) => s.close()));
  vi.unstubAllGlobals();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("CLI persistent IndexedDB upgrade to DB_VERSION 18", () => {
  it("upgrades an existing v17 on-disk profile to v18, populates rows.db index trees and survives restart", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ghostly-cli-v18-"));
    dirs.push(dir);

    // 1. Seed a v17 profile with messages kept in rows.db (`ON_DISK` includes "messages").
    const first = await openPersistentIndexedDb(dir);
    opened.push(first);
    const seedRows: StoredMessage[] = [
      {
        linkId: "chat-1",
        id: "me_f1",
        text: "",
        sender: "me",
        timestamp: 100,
        via: "datalink",
        file: { id: "chat-1-out-f1", name: "notes.txt", size: 12, mime: "text/plain" },
      },
      {
        linkId: "chat-1",
        id: "me_p1",
        text: "42 sats",
        sender: "me",
        timestamp: 200,
        via: "datalink",
        paymentId: "pay-cli-1",
      },
      {
        linkId: "chat-1",
        id: "peer_w1",
        text: "hello from v17",
        sender: "peer",
        timestamp: 300,
        via: "datalink",
        wireId: "wire-cli-1",
      },
      {
        linkId: "chat-1",
        id: "me_r1",
        text: "replying to v17",
        sender: "me",
        timestamp: 400,
        via: "datalink",
        wireId: "wire-cli-2",
        replyTo: { id: "wire-cli-1", snippet: "hello from v17", from: "peer", messageId: "peer_w1" },
      },
    ];
    await new Promise<void>((resolve, reject) => {
      const req = first.factory.open("ghostly", 17);
      req.onupgradeneeded = () => {
        const d = req.result;
        d.createObjectStore("links", { keyPath: "id" });
        const messages = d.createObjectStore("messages", { keyPath: ["linkId", "id"] });
        messages.createIndex("byLink", "linkId");
        messages.createIndex("byLinkTime", ["linkId", "timestamp"]);
        messages.createIndex("byCardKind", "card.kind");
        messages.createIndex("byLinkFile", ["linkId", "file.id"]);
        messages.createIndex("byLinkFrame", ["linkId", "frame.t"]);
        for (const row of seedRows) messages.put(row);
      };
      req.onsuccess = () => { req.result.close(); resolve(); };
      req.onerror = () => reject(req.error);
    });
    await first.close();
    opened.length = 0;

    // 2. Reopen persistent storage and let @ghostly/browser upgrade "ghostly" from v17 to DB_VERSION (18 or later).
    const second = await openPersistentIndexedDb(dir);
    opened.push(second);
    vi.resetModules();
    const idb = await import("@ghostly/browser/shared/idb");
    const { idbStoragePort } = await import("@ghostly/browser/engine/db");
    const upgraded = await idb.openDb();
    expect(upgraded.version).toBe(idb.DB_VERSION);
    expect(idb.DB_VERSION).toBeGreaterThanOrEqual(18);

    expect((await idbStoragePort.findByFileId("chat-1", "chat-1-out-f1"))?.id).toBe("me_f1");
    expect((await idbStoragePort.findByPaymentId("chat-1", "pay-cli-1"))?.id).toBe("me_p1");
    expect((await idbStoragePort.findByWireId("chat-1", "wire-cli-1")).map((m) => m.id)).toEqual(["peer_w1"]);
    expect((await idbStoragePort.findByReplyTo("chat-1", "peer_w1")).map((m) => m.id)).toEqual(["me_r1"]);
    upgraded.close();
    await second.close();
    opened.length = 0;

    // 3. Reopen once more after snapshot write to verify the v18 SqlTree indexes persist across restarts.
    const third = await openPersistentIndexedDb(dir);
    opened.push(third);
    vi.resetModules();
    const idbAgain = await import("@ghostly/browser/shared/idb");
    const { idbStoragePort: portAgain } = await import("@ghostly/browser/engine/db");
    expect((await portAgain.findByPaymentId("chat-1", "pay-cli-1"))?.id).toBe("me_p1");
    expect((await portAgain.findByWireId("chat-1", "wire-cli-1")).map((m) => m.id)).toEqual(["peer_w1"]);
    expect((await portAgain.findByReplyTo("chat-1", "peer_w1")).map((m) => m.id)).toEqual(["me_r1"]);
    const search = await portAgain.searchMessages("v17", { limit: 10 });
    expect(search.messages.map((m) => m.id)).toEqual(["me_r1", "peer_w1"]);
    (await idbAgain.openDb()).close();
  });
});
