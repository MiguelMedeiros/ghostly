// covers: profiles.delete
import "fake-indexeddb/auto";
import { screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it } from "vitest";
import { toZ32 } from "@ghostly/core";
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

/** OTHER's peer database with these chat and group records, as its own engine left them (both keyed by id), and these settings rows. */
async function withRecords(links: object[], groups: object[] = [], settings: [string, object][] = []): Promise<void> {
  const db = await new Promise<IDBDatabase>((resolve, reject) => {
    const r = indexedDB.open(`ghostly_${namespaceOf(OTHER)}`, 1);
    r.onupgradeneeded = () => { r.result.createObjectStore("settings"); r.result.createObjectStore("links", { keyPath: "id" }); r.result.createObjectStore("groups", { keyPath: "id" }); };
    r.onsuccess = () => resolve(r.result);
    r.onerror = () => reject(r.error);
  });
  await new Promise<void>((resolve, reject) => {
    const tx = db.transaction(["links", "groups", "settings"], "readwrite");
    for (const link of links) tx.objectStore("links").put(link);
    for (const group of groups) tx.objectStore("groups").put(group);
    for (const [key, row] of settings) tx.objectStore("settings").put(row, key);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
  db.close();
}

const removal = (id: string, extra: object = {}) => ({ id, e: 1, at: 1, ...extra });

const ME = toZ32(new Uint8Array(32).fill(1)), BOB = toZ32(new Uint8Array(32).fill(2));
/** My message `n` of epoch `e` in a private group. */
const mine = (e: number, n: number) => `${ME}:${e}:${n}`;
/** A private group's state, its chain one commit per roster given (epochs 0, 1, …), each epoch's key held. */
const meshState = (id: string, rosters: string[][], extra: object = {}) => ({
  id, status: "active", seq: 4, seqEpoch: rosters.length - 1, sent: [], seen: {}, nicks: {},
  chain: rosters.map((keys, e) => ({ v: 1, g: id, e, m: keys.map((k) => [k, k === ME ? "admin" : "member"]), sig: `${id}-${e}` })),
  secrets: Object.fromEntries(rosters.map((_, e) => [e, "key"])), ...extra,
});
/** A private group's record written whole at seq 4, and its small row since (`engine/groupRows.ts`). */
const meshRecord = (id: string, rosters: string[][], extra: object = {}, live: object = {}): { group: object; live: [string, object] } => ({
  group: { id, state: meshState(id, rosters), seqReserved: { e: rosters.length - 1, n: 4 }, ...extra },
  live: [`groupLive:${id}`, { top: `${id}-${rosters.length - 1}`, state: { seq: 2, seqEpoch: rosters.length - 1, sent: [], seen: {}, nicks: {}, ...live } }],
});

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
      { id: "g1", state: meshState("g1", [[ME, BOB]]), removals: [removal(mine(0, 1), { pending: true }), removal(mine(0, 2), { reached: false }), removal(mine(0, 3))] },
      { id: "g2", community: { status: "active" }, removals: [removal("g2:1", { reached: false, frame: "f" })] },
      // Out of a group, nobody is left to take them.
      { id: "g3", state: { status: "removed" }, removals: [removal("g3:1", { pending: true })] },
      { id: "g4", invitation: { name: "x" } },
    ]);
    expect((await profileSummary(OTHER)).removalsPending).toBe(5);
    await openDialog();
    expect(screen.getByTestId("delete-profile-removals")).toHaveTextContent("5 messages you deleted for everyone haven’t reached the others in their chats yet: delete the profile now and they keep them.");
  });

  it("reads a private group's removals from its GroupLight row while its record is behind", async () => {
    // g1: deleted for everyone since the record was written whole, the row alone holds it. g2: the record still holds a
    // removal Bob took since, the row holds none.
    const g1 = meshRecord("g1", [[ME, BOB]]), g2 = meshRecord("g2", [[ME, BOB]], { removals: [removal(mine(0, 1), { reached: false })] });
    await withRecords([], [g1.group, g2.group], [
      g1.live, ["groupLight:g1", { removedIds: [mine(0, 1), mine(0, 2)], removals: [removal(mine(0, 1), { reached: false }), removal(mine(0, 2), { pending: true })] }],
      g2.live, ["groupLight:g2", { removedIds: [mine(0, 1)], removals: [] }],
    ]);
    expect((await profileSummary(OTHER)).removalsPending).toBe(2);
    await openDialog();
    expect(screen.getByTestId("delete-profile-removals")).toHaveTextContent("2 messages you deleted for everyone haven’t reached the others in their chats yet");
  });

  it("counts no removal of a private group nobody left in it can take, as the engine does", async () => {
    // g1: sent and deleted while I was alone in the group. g2: Bob, its only reader, left since.
    const g1 = meshRecord("g1", [[ME]], { removals: [removal(mine(0, 1), { pending: true })] });
    const g2 = meshRecord("g2", [[ME, BOB], [ME]], { removals: [removal(mine(0, 1), { reached: false })] });
    await withRecords([], [g1.group, g2.group], [g1.live, g2.live]);
    expect((await profileSummary(OTHER)).removalsPending).toBe(0);
    await openDialog();
    expect(screen.queryByTestId("delete-profile-removals")).toBeNull();
  });

  it("counts one a member can take through a copy said again since, and with the epoch secrets sealed", async () => {
    // g1: sent alone, then said again under epoch 1 for Bob (the copy in the small row alone). g2: an encrypted profile's
    // record, its secrets one sealed field.
    const g1 = meshRecord("g1", [[ME], [ME, BOB]], { removals: [removal(mine(0, 1), { reached: false })] }, { sent: [{ t: "group-msg", g: "g1", e: 1, s: ME, n: 1, o: { e: 0, n: 1 } }] });
    const g2 = meshRecord("g2", [[ME, BOB]], { removals: [removal(mine(0, 1), { pending: true })] });
    (g2.group as { state: { secrets: object } }).state.secrets = { v: 2, iv: "iv", ct: "ct" };
    await withRecords([], [g1.group, g2.group], [g1.live, g2.live]);
    expect((await profileSummary(OTHER)).removalsPending).toBe(2);
  });

  it("says nothing when every removal was taken", async () => {
    await withRecords([{ id: "l1", removals: [] }], [{ id: "g1", state: meshState("g1", [[ME, BOB]]), removals: [removal(mine(0, 1))] }]);
    await openDialog();
    expect(screen.queryByTestId("delete-profile-removals")).toBeNull();
    expect((await profileSummary(OTHER)).removalsPending).toBe(0);
  });
});
