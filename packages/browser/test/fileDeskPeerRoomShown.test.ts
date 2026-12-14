import "fake-indexeddb/auto";
import { afterEach, expect, it, vi } from "vitest";
import { FileDesk } from "../src/engine/fileDesk";
import { resetFileBytes } from "../src/shared/fileBytes";
import { fileStore } from "../src/shared/idb";
import type { FileTransferView } from "../src/shared/types";
// covers: files.large.offer

afterEach(async () => {
  vi.restoreAllMocks();
  await fileStore.deleteForLink("chat-a");
  resetFileBytes();
});

/**
 * The room the contact's device has for files (`pf-room`) comes after the session opened, from its own `sayRoom()`, and
 * the chat's view (`peerFileRoom`) is built from it. The desk stored it and asked for no new view, so the chat kept the
 * null of when the session opened until something else in it changed: "Not enough space on your contact's device" never
 * showed before a file too big for it was sent. Each new room the contact says builds that chat's view again; the same
 * room said again builds nothing.
 */
it("a room the contact says after the session opened reaches the chat's view, and the same room again changes nothing", async () => {
  resetFileBytes(["idb"]);
  const changedIn = vi.fn();
  const files = new FileDesk({
    send: () => true,
    receivedBytes: () => 0,
    wireIds: () => new Set(),
    deleted: () => false,
    messageExists: async () => false,
    storeMessage: async () => {},
    transfers: new Map<string, FileTransferView>(),
    changed: () => {},
    changedIn,
  });
  files.session("chat-a", true);
  expect(files.status("chat-a").peerRoom).toBeNull();
  changedIn.mockClear();
  await files.handle("chat-a", { t: "pf-room", max: 1_000_000 });
  expect(files.status("chat-a").peerRoom).toBe(1_000_000);
  expect(changedIn).toHaveBeenCalledWith("chat-a");
  changedIn.mockClear();
  await files.handle("chat-a", { t: "pf-room", max: 1_000_000 });
  expect(changedIn).not.toHaveBeenCalled();
  await files.handle("chat-a", { t: "pf-room", max: 2_000_000 });
  expect(changedIn).toHaveBeenCalledWith("chat-a");
  files.drop("chat-a");
});
