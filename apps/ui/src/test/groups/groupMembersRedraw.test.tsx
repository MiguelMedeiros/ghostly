// The engine sends its whole state anew on every change (up to 20 a second while a file moves). An open members panel
// draws again only when what it shows changes, as the open group does (groupStateRedraw.test.tsx): with a community's
// 256 members, a state that changes none of them worked out every row again. Who is typing and who is in the group's
// call are not shown by it either: each start and stop, each mic toggled drew it whole, with every contact to invite.
import { Profiler } from "react";
import { act, screen, within } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import type { GroupMemberView, GroupP2PCallView, GroupTypingView } from "@ghostly/browser/shared/types";
import { GroupMembersDialog } from "../../components/GroupMembersDialog";
import { fakeEngine, groupView, linkView } from "../fakeEngine";
import { renderApp } from "../render";

// covers: groups.connection

const key = (i: number) => `m${i}`.padEnd(52, "y");
const member = (i: number, nick = `Member ${i}`): GroupMemberView => ({ key: key(i), role: i === 1 ? "admin" : "member", me: i === 0, online: true, missing: 0, nick });
type Live = { nick?: string; typing?: GroupTypingView[]; p2pCall?: GroupP2PCallView };
/** Who is typing and who is in the call, as the engine's group has them while they last. */
const live = ({ typing, p2pCall }: Live) => ({ ...(typing && { typing }), ...(p2pCall && { p2pCall }) });
/** A community of 40, its contact's chat and another, and a file moving: each a new object, as every state of the engine brings them. */
const state = (patch: Live & { transfer?: number } = {}) => ({
  groups: [groupView({ id: "group-1", status: "active", epoch: 1, profile: "community", isAdmin: true, myKey: key(0), memberLinks: { "link-2": key(2) },
    members: Array.from({ length: 40 }, (_, i) => member(i, i === 3 && patch.nick ? patch.nick : undefined)), ...live(patch) })],
  links: [linkView({ id: "link-2", peerPubKeyZ32: key(2), profile: "paired-chat/1" } as never), linkView({ id: "link-cy", peerPubKeyZ32: "cy".padEnd(52, "y"), profile: "paired-chat/1" } as never)],
  ...(patch.transfer !== undefined && { transfers: { [`t${patch.transfer}`]: { bytes: patch.transfer } } }),
});

/** The group's call: member 4 with the mic on or off, and member 5 too once `two`. */
const call = (mic: boolean, two = false): GroupP2PCallView => ({
  full: false,
  occupants: [{ key: key(4), sessionId: "s4", mic, camera: false, screen: false }, ...(two ? [{ key: key(5), sessionId: "s5", mic: true, camera: false, screen: false }] : [])],
});

/** A private group of 30 I am the admin of (two seats left), and 200 contacts to invite to it: the panel draws its invite list. */
const contact = (i: number) => linkView({ id: `link-c${i}`, peerPubKeyZ32: `c${i}`.padEnd(52, "z"), label: `Contact ${i}`, profile: "paired-chat/1", groups: true } as never);
const meshState = (patch: Live = {}) => ({
  groups: [groupView({ id: "group-1", status: "active", epoch: 1, profile: "mesh", isAdmin: true, myKey: key(0), memberLinks: {},
    members: Array.from({ length: 30 }, (_, i) => member(i, i === 3 && patch.nick ? patch.nick : undefined)), ...live(patch) })],
  links: Array.from({ length: 200 }, (_, i) => contact(i)),
});

/** Opens the panel on the engine's group: its draws, counted from once its rows are there. */
async function openPanel(rows: number) {
  const panel = { draws: 0 };
  renderApp(
    <Profiler id="members" onRender={() => { panel.draws++; }}>
      <GroupMembersDialog group={fakeEngine.state.groups[0]} onClose={() => {}} />
    </Profiler>,
  );
  expect(await screen.findAllByTestId("group-member")).toHaveLength(rows);
  panel.draws = 0;
  return panel;
}

describe("an engine state that changes nothing of an open members panel", () => {
  it("draws it not at all", async () => {
    fakeEngine.update(state() as never);
    const panel = await openPanel(40);

    for (let i = 0; i < 20; i++) act(() => fakeEngine.update(state({ transfer: i }) as never));
    expect(panel.draws).toBe(0);

    // Members starting and stopping to type: the chat's header says so, not this panel.
    for (let i = 0; i < 20; i++) act(() => fakeEngine.update(state(i % 2 ? {} : { typing: [{ key: key(2 + (i % 5)) }] }) as never));
    expect(panel.draws).toBe(0);

    // Who is in the group's call, and with the mic on or not: the call's button says so, not this panel.
    for (let i = 0; i < 20; i++) act(() => fakeEngine.update(state({ p2pCall: call(i % 2 === 0, i % 4 === 0) }) as never));
    expect(panel.draws).toBe(0);

    // A member's name changing still draws it, and their row says the new name.
    act(() => fakeEngine.update(state({ nick: "Ana Lima" }) as never));
    expect(panel.draws).toBeGreaterThan(0);
    expect(within(screen.getByTestId("group-member-list")).getByText("Ana Lima")).toBeInTheDocument();
  });

  it("with 200 contacts to invite, draws it not at all as members type or the call changes", async () => {
    fakeEngine.update(meshState() as never);
    const panel = await openPanel(30);
    const invites = () => within(screen.getByTestId("group-invite-list"));
    expect(invites().getAllByTestId("group-invite-contact")).toHaveLength(200);

    for (let i = 0; i < 20; i++) act(() => fakeEngine.update(meshState(i % 2 ? {} : { typing: [{ key: key(2) }, { key: key(7), kind: "recording" }] }) as never));
    expect(panel.draws).toBe(0);
    for (let i = 0; i < 20; i++) act(() => fakeEngine.update(meshState({ typing: [{ key: key(2) }], p2pCall: call(i % 2 === 0) }) as never));
    expect(panel.draws).toBe(0);

    // A member's name still draws it, typing or not, and every contact is still there to invite.
    act(() => fakeEngine.update(meshState({ nick: "Ana Lima", typing: [{ key: key(9) }] }) as never));
    expect(panel.draws).toBeGreaterThan(0);
    expect(within(screen.getByTestId("group-member-list")).getByText("Ana Lima")).toBeInTheDocument();
    expect(invites().getAllByTestId("group-invite-contact")).toHaveLength(200);
    expect(invites().getByRole("button", { name: /Contact 199/ })).toBeEnabled();
  });
});
