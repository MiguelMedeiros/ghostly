// covers: profiles.delete
import "fake-indexeddb/auto";
import { screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it } from "vitest";
import { DeleteProfileDialog } from "../../components/DeleteProfileDialog";
import { profileSummary } from "../../lib/profileData";
import { namespaceOf, registerProfile } from "../../lib/profiles";
import { renderApp } from "../render";

/*
 * A message deleted for everyone waits in its chat's record until the contact (or a member of the group) takes the
 * removal. Deleting the profile drops that record, and they keep the message: Delete chat and Leave group say so,
 * Delete profile said nothing.
 */

const OTHER = "abcdefghij";

/** OTHER's peer database with these chat and group records, as its own engine left them (both keyed by id). */
async function withRecords(links: object[], groups: object[] = []): Promise<void> {
  const db = await new Promise<IDBDatabase>((resolve, reject) => {
    const r = indexedDB.open(`ghostly_${namespaceOf(OTHER)}`, 1);
    r.onupgradeneeded = () => { r.result.createObjectStore("settings"); r.result.createObjectStore("links", { keyPath: "id" }); r.result.createObjectStore("groups", { keyPath: "id" }); };
    r.onsuccess = () => resolve(r.result);
    r.onerror = () => reject(r.error);
  });
  await new Promise<void>((resolve, reject) => {
    const tx = db.transaction(["links", "groups"], "readwrite");
    for (const link of links) tx.objectStore("links").put(link);
    for (const group of groups) tx.objectStore("groups").put(group);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
  db.close();
}

const removal = (id: string, extra: object = {}) => ({ id, e: 1, at: 1, ...extra });

async function openDialog(): Promise<void> {
  renderApp(<DeleteProfileDialog entry={{ id: OTHER, name: "Other", createdAt: 0 }} onClose={() => {}} />);
  await waitFor(() => expect(screen.getByTestId("delete-profile-summary").textContent).not.toMatch(/Reading/));
}

beforeEach(async () => {
  localStorage.clear();
  for (const { name } of await indexedDB.databases()) if (name) await new Promise<void>((resolve) => { const r = indexedDB.deleteDatabase(name); r.onsuccess = r.onerror = r.onblocked = () => resolve(); });
  registerProfile(OTHER, "Other");
});

describe("Delete profile says a delete for everyone has not reached the others yet", () => {
  it("says it of a 1:1 chat's removal still on its way", async () => {
    await withRecords([{ id: "l1", removals: [removal("m1")] }]);
    await openDialog();
    expect(screen.getByTestId("delete-profile-removals")).toHaveTextContent("A message you deleted for everyone hasn’t reached the others in its chat yet: delete the profile now and they keep it.");
  });

  it("counts the chats' removals and those no member of a group I am in took yet", async () => {
    await withRecords([{ id: "l1", removals: [removal("m1"), removal("m2", { pending: true })] }, { id: "l2" }], [
      // A private group: one not said yet, one said with nobody online, one a member took.
      { id: "g1", state: { status: "active" }, removals: [removal("g1:1", { pending: true }), removal("g1:2", { reached: false }), removal("g1:3")] },
      { id: "g2", community: { status: "active" }, removals: [removal("g2:1", { reached: false, frame: "f" })] },
      // Out of a group, nobody is left to take them.
      { id: "g3", state: { status: "removed" }, removals: [removal("g3:1", { pending: true })] },
      { id: "g4", invitation: { name: "x" } },
    ]);
    expect((await profileSummary(OTHER)).removalsPending).toBe(5);
    await openDialog();
    expect(screen.getByTestId("delete-profile-removals")).toHaveTextContent("5 messages you deleted for everyone haven’t reached the others in their chats yet: delete the profile now and they keep them.");
  });

  it("says nothing when every removal was taken", async () => {
    await withRecords([{ id: "l1", removals: [] }], [{ id: "g1", state: { status: "active" }, removals: [removal("g1:1")] }]);
    await openDialog();
    expect(screen.queryByTestId("delete-profile-removals")).toBeNull();
    expect((await profileSummary(OTHER)).removalsPending).toBe(0);
  });
});
