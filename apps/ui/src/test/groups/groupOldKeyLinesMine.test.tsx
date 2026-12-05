// covers: groups.rename, groups.admin-change, groups.remove-member
import { screen, within } from "@testing-library/react";
import { Route, Routes } from "react-router-dom";
import { describe, expect, it, vi } from "vitest";
import type { GroupMemberView, GroupView, StoredMessage } from "@ghostly/browser/shared/types";
import { GroupChat } from "../../pages/GroupChat";
import { myGroupKeys } from "../../lib/groups";
import { fakeEngine, groupView } from "../fakeEngine";
import { renderApp } from "../render";

/*
 * Removed from a private group and invited back, I come in with a new member key. The lines the history kept from
 * before name me by the key I held then: they still say what I did in my words ("You renamed the group…"), not in a
 * third person's ("Miguel renamed…", "Member beforeyy renamed…"). Only what they say: what I wrote then stays out of
 * Edit and Delete (groupOldKeyLines.test.tsx).
 */

vi.mock("../../lib/sounds", () => ({ playSound: vi.fn(() => () => {}), startRinging: vi.fn(() => () => {}), installAudioGestures: () => () => {}, warmSound: () => {} }));

const BEFORE = "before".padEnd(52, "y"), FIRST = "first".padEnd(52, "y"), ME = "me".padEnd(52, "y");
const BOB = "bob".padEnd(52, "y"), CAROL = "carol".padEnd(52, "y"), DAVE = "dave".padEnd(52, "y");
const member = (patch: Partial<GroupMemberView>): GroupMemberView => ({ key: ME, role: "member", me: false, online: true, missing: 0, ...patch });
const group = (patch: Partial<GroupView> = {}): GroupView => groupView({ status: "active", epoch: 6, myKey: ME,
  members: [member({ key: ME, me: true }), member({ key: BOB, nick: "Bob", role: "admin" })], formerNames: { [CAROL]: "Carol" }, ...patch });
let at = 1_700_000_000_000;
const line = (patch: Partial<StoredMessage>): StoredMessage => ({ linkId: "group:group-1", id: `event:1:${patch.event}:${++at}`, text: "", sender: "peer", timestamp: at, via: "datalink", ...patch });

// What the engine wrote while I held a former key (in its words, "You …"), then my return.
const mineBefore = (key: string) => [
  line({ event: "renamed", member: key, text: "You renamed the group to “Trip”" }),
  line({ event: "gone", member: CAROL, by: key, text: "You removed Carol" }),
  line({ event: "admin", member: key, text: "You are now the admin" }),
];
const daves = [
  line({ event: "renamed", member: DAVE, text: "Dave renamed the group to “Hike”" }),
  line({ event: "gone", member: CAROL, by: DAVE, text: "Dave removed Carol" }),
];
const joinedAgain = line({ event: "joined", text: "You joined again" });

async function linesOf(view: GroupView, rows: StoredMessage[]) {
  fakeEngine.on("groupMessages", () => rows).on("updateSettings", () => undefined);
  fakeEngine.update({ groups: [view] });
  const app = renderApp(<Routes><Route path="/group/:groupId" element={<GroupChat />} /></Routes>, { route: "/group/group-1" });
  await screen.findByText("You joined again.");
  return { ...app, lines: screen.getAllByTestId("group-event").map(l => l.textContent) };
}

describe("my lines from before I was invited back to a private group", () => {
  it("say what I did in my words, under the key the engine kept for me, a former name for it or not", async () => {
    const { lines } = await linesOf(group({ myFormerKeys: [BEFORE], formerNames: { [BEFORE]: "Miguel", [DAVE]: "Dave", [CAROL]: "Carol" } }), [...mineBefore(BEFORE), ...daves, joinedAgain]);
    expect(lines).toEqual([
      "You renamed the group to “Trip”", "You removed Carol", "You are now the admin",
      // A member gone since is still named, as before.
      "Dave renamed the group to “Hike”", "Dave removed Carol",
      "You joined again.",
    ]);
  });

  it("under every key I held, invited back more than once", async () => {
    const { lines } = await linesOf(group({ myFormerKeys: [FIRST, BEFORE] }), [...mineBefore(FIRST), ...mineBefore(BEFORE), joinedAgain]);
    expect(lines).toEqual([...Array(2)].flatMap(() => ["You renamed the group to “Trip”", "You removed Carol", "You are now the admin"]).concat("You joined again."));
  });

  it("back before the engine kept my keys: a key my own messages are under is mine too, and those messages still offer no Edit", async () => {
    const mineThen: StoredMessage = { linkId: "group:group-1", id: `${BEFORE}:1:0`, text: "heron note 8812", sender: "me", member: BEFORE, timestamp: ++at, via: "datalink" };
    const { lines, user } = await linesOf(group(), [...mineBefore(BEFORE), mineThen, joinedAgain]);
    expect(lines).toEqual(["You renamed the group to “Trip”", "You removed Carol", "You are now the admin", "You joined again."]);
    await user.click(within(document.querySelector<HTMLElement>(`[data-message-id="${mineThen.id}"]`)!).getByTestId("message-options"));
    expect(screen.getByTestId("message-reply")).toBeInTheDocument();
    expect(screen.queryByTestId("message-edit")).not.toBeInTheDocument();
    expect(screen.queryByTestId("message-delete-everyone")).not.toBeInTheDocument();
  });
});

describe("myGroupKeys", () => {
  const rows = (...keys: [string, "me" | "peer"][]) => keys.map(([key, sender]) => ({ sender, member: key }));

  it("the key I hold now and the ones the engine kept", () => {
    expect([...myGroupKeys(group({ myFormerKeys: [FIRST, BEFORE] }), [])].sort()).toEqual([BEFORE, FIRST, ME].sort());
    expect([...myGroupKeys(group({ myKey: undefined }), [])]).toEqual([]);
  });

  it("the keys of my own messages, never one a member of the roster holds or another member's", () => {
    expect([...myGroupKeys(group(), rows([BEFORE, "me"], [DAVE, "peer"], [BOB, "me"]))].sort()).toEqual([BEFORE, ME].sort());
  });

  it("reads the roster once, however long my part of the history (it runs on each draw of the page)", () => {
    let reads = 0;
    const counted = (m: GroupMemberView): GroupMemberView => Object.defineProperty({ ...m }, "key", { get: () => { reads++; return m.key; }, enumerable: true });
    const roster = [member({ key: ME, me: true }), ...Array.from({ length: 31 }, (_, i) => member({ key: `m${i}`.padEnd(52, "y") }))].map(counted);
    const history = [...Array.from({ length: 500 }, () => [ME, "me"] as [string, "me"]), ...Array.from({ length: 500 }, () => [BEFORE, "me"] as [string, "me"]), [BOB, "peer"] as [string, "peer"]];
    expect([...myGroupKeys(group({ members: roster }), rows(...history))].sort()).toEqual([BEFORE, ME].sort());
    expect(reads).toBeLessThanOrEqual(roster.length);
  });
});
