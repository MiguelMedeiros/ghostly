import { screen, within } from "@testing-library/react";
import { Route, Routes } from "react-router-dom";
import { describe, expect, it, vi } from "vitest";
import type { GroupMemberView, GroupView, StoredMessage } from "@ghostly/browser/shared/types";
import { GroupChat } from "../../pages/GroupChat";
import { fakeEngine, groupView } from "../fakeEngine";
import { renderApp } from "../render";

// covers: groups.edit, groups.remove-member, groups.protocol.reactions

/*
 * Removed from a private group and invited back, I come in with a new member key: the group knows my lines from
 * before by the old one, and refuses their edits and deletions. Their ⋮ offers neither, and ↑ in an empty composer
 * edits my last line under the key I hold now. Before, both showed and looked done here while nobody got them.
 */

vi.mock("../../lib/sounds", () => ({ playSound: vi.fn(() => () => {}), startRinging: vi.fn(() => () => {}), installAudioGestures: () => () => {}, warmSound: () => {} }));

const BEFORE = "before".padEnd(52, "y"), ME = "me".padEnd(52, "y"), ALICE = "alice".padEnd(52, "y");
const member = (patch: Partial<GroupMemberView>): GroupMemberView => ({ key: ME, role: "member", me: false, online: true, missing: 0, ...patch });
const group = (): GroupView => groupView({ status: "active", epoch: 3, myKey: ME, members: [member({ key: ME, me: true }), member({ key: ALICE, nick: "Alice", role: "admin" })] });
const stored = (patch: Partial<StoredMessage>): StoredMessage => ({ linkId: "group:group-1", id: "g1", text: "", sender: "me", timestamp: 1_700_000_000_000, via: "datalink", ...patch });

const OLD = `${BEFORE}:1:0`, NOW = `${ME}:3:0`;
const old = stored({ id: OLD, text: "heron note 8812" });
const now = stored({ id: NOW, text: "egret note 4471", timestamp: 1_700_000_001_000 });

function openGroup(rows: StoredMessage[], patch: Partial<GroupView> = {}) {
  fakeEngine.on("groupMessages", () => rows).on("updateSettings", () => undefined);
  fakeEngine.update({ groups: [{ ...group(), ...patch }] });
  return renderApp(<Routes>
    <Route path="/" element={<p>Chat list</p>} />
    <Route path="/group/:groupId" element={<GroupChat />} />
  </Routes>, { route: "/group/group-1" });
}
const row = (id: string) => document.querySelector<HTMLElement>(`[data-message-id="${id}"]`);

describe("my lines in a private group written under the key I had before I was invited back", () => {
  it("offer no Edit or Delete for everyone; my lines under the key I hold now still do", async () => {
    const { user } = openGroup([old, now]);
    await screen.findByText("heron note 8812");
    await user.click(within(row(OLD)!).getByTestId("message-options"));
    expect(screen.getByTestId("message-reply")).toBeInTheDocument();
    expect(screen.queryByTestId("message-edit")).not.toBeInTheDocument();
    expect(screen.queryByTestId("message-delete-everyone")).not.toBeInTheDocument();
    await user.keyboard("{Escape}");
    await user.click(within(row(NOW)!).getByTestId("message-options"));
    expect(screen.getByTestId("message-edit")).toBeInTheDocument();
    expect(screen.getByTestId("message-delete-everyone")).toBeInTheDocument();
  });

  it("offer no reaction on a member's line I reacted to before I was invited back; one I reacted to since still does", async () => {
    // The group keeps my reaction from before under my old key: changed or taken back here, it stayed for everyone else.
    const joined = stored({ id: "event:3:joined:1700000000500", sender: "peer", event: "joined", text: "You joined again", timestamp: 1_700_000_000_500 });
    const alices = (id: string, text: string, timestamp: number, at: number) =>
      stored({ id, text, sender: "peer", member: ALICE, timestamp, reactions: { me: { e: "👍", n: at, at } } });
    const before = alices(`${ALICE}:1:0`, "kestrel note 3390", 1_700_000_000_100, 1_700_000_000_200);
    const since = alices(`${ALICE}:3:0`, "plover note 5521", 1_700_000_000_600, 1_700_000_000_700);
    const { user } = openGroup([before, joined, since]);
    await screen.findByText("kestrel note 3390");
    await user.click(within(row(before.id)!).getByTestId("message-options"));
    expect(screen.getByTestId("message-reply")).toBeInTheDocument();
    expect(screen.queryByTestId("message-react")).not.toBeInTheDocument();
    await user.keyboard("{Escape}");
    await user.click(within(row(since.id)!).getByTestId("message-options"));
    expect(screen.getByTestId("message-react")).toBeInTheDocument();
  });

  it("↑ in an empty composer edits nothing when my only lines are from before", async () => {
    const { user } = openGroup([old]);
    await screen.findByText("heron note 8812");
    await user.click(screen.getByRole("textbox"));
    await user.keyboard("{ArrowUp}");
    expect(screen.queryByTestId("composer-edit")).not.toBeInTheDocument();
    expect(screen.getByRole("textbox")).toHaveValue("");
  });

  it("in a community, let back in by a replaced link under a new key: offer no Edit or Delete for everyone either", async () => {
    // Every member drops an edit of a line whose id names another key than the signer's: it showed as done here alone.
    const oldLine = stored({ id: `${BEFORE}:1:00000000000000aa:0`, text: "heron note 8812" });
    const nowLine = stored({ id: `${ME}:3:00000000000000bb:0`, text: "egret note 4471", timestamp: 1_700_000_001_000 });
    const { user } = openGroup([oldLine, nowLine], { profile: "community" });
    await screen.findByText("heron note 8812");
    await user.click(within(row(oldLine.id)!).getByTestId("message-options"));
    expect(screen.getByTestId("message-reply")).toBeInTheDocument();
    expect(screen.queryByTestId("message-edit")).not.toBeInTheDocument();
    expect(screen.queryByTestId("message-delete-everyone")).not.toBeInTheDocument();
    await user.keyboard("{Escape}");
    await user.click(within(row(nowLine.id)!).getByTestId("message-options"));
    expect(screen.getByTestId("message-edit")).toBeInTheDocument();
    expect(screen.getByTestId("message-delete-everyone")).toBeInTheDocument();
  });

  it("in a community, let back in under a new key: offer no reaction on a line I reacted to before; under the same key, still one", async () => {
    // The group keeps my reaction from before under my old key: changed here, it showed twice to everyone else.
    const joined = (at: number) => stored({ id: `event:3:joined:${at}`, sender: "peer", event: "joined", text: "You joined again", timestamp: at });
    const alices = (id: string, text: string, timestamp: number, at: number) =>
      stored({ id, text, sender: "peer", member: ALICE, timestamp, reactions: { me: { e: "👍", n: at, at } } });
    const before = alices(`${ALICE}:1:00000000000000aa:0`, "kestrel note 3390", 1_700_000_000_100, 1_700_000_000_200);
    const between = alices(`${ALICE}:3:00000000000000bb:0`, "dunlin note 7710", 1_700_000_000_600, 1_700_000_000_700);
    const since = alices(`${ALICE}:5:00000000000000cc:0`, "plover note 5521", 1_700_000_001_100, 1_700_000_001_200);
    // The second "joined again" came by the link I knew, under the same key: no cut.
    const { user } = openGroup([before, joined(1_700_000_000_500), between, joined(1_700_000_001_000), since], { profile: "community", myKeySince: 1_700_000_000_500 });
    await screen.findByText("kestrel note 3390");
    await user.click(within(row(before.id)!).getByTestId("message-options"));
    expect(screen.getByTestId("message-reply")).toBeInTheDocument();
    expect(screen.queryByTestId("message-react")).not.toBeInTheDocument();
    for (const id of [between.id, since.id]) {
      await user.keyboard("{Escape}");
      await user.click(within(row(id)!).getByTestId("message-options"));
      expect(screen.getByTestId("message-react")).toBeInTheDocument();
    }
  });
});
