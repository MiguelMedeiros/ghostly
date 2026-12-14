import { act, screen } from "@testing-library/react";
import { Route, Routes } from "react-router-dom";
import { describe, expect, it } from "vitest";
import type { GroupMemberView, GroupTypingView, GroupView } from "@ghostly/browser/shared/types";
import { GroupChat } from "../../pages/GroupChat";
import { fakeEngine, groupView } from "../fakeEngine";
import { renderApp } from "../render";

// covers: groups.typing

const ANA = "ana".padEnd(52, "y"), BO = "bo".padEnd(52, "y"), CY = "cy".padEnd(52, "y"), ME = "me".padEnd(52, "y");
const member = (patch: Partial<GroupMemberView>): GroupMemberView => ({ key: ME, role: "member", me: false, online: true, missing: 0, ...patch });
const members = [member({ key: ME, me: true }), member({ key: ANA, nick: "Ana", role: "admin" }), member({ key: BO, nick: "Bo" }), member({ key: CY, nick: "Cy" })];
const active = (typing?: GroupTypingView[], patch: Partial<GroupView> = {}) => groupView({ status: "active", epoch: 1, members, ...(typing ? { typing } : {}), ...patch });

function openGroup(group: GroupView) {
  fakeEngine.on("groupMessages", () => []).on("updateSettings", () => undefined).on("setGroupTyping", () => undefined);
  fakeEngine.update({ groups: [group] });
  return renderApp(<Routes><Route path="/group/:groupId" element={<GroupChat />} /></Routes>, { route: "/group/group-1" });
}
const line = () => screen.getByTestId("group-typing");

describe("GroupChat: who is typing", () => {
  it("names one, two, or counts them, in the header's place of the member count", async () => {
    openGroup(active());
    expect(await screen.findByTestId("group-members")).toHaveTextContent("4 members");
    expect(screen.queryByTestId("group-typing")).not.toBeInTheDocument();
    act(() => fakeEngine.update({ groups: [active([{ key: ANA }])] }));
    expect(line()).toHaveTextContent("Ana is typing…");
    // The count stays the button's name, out of sight under the typing line.
    expect(screen.getByTestId("group-members").firstElementChild).toHaveClass("invisible");
    act(() => fakeEngine.update({ groups: [active([{ key: ANA }, { key: BO }])] }));
    expect(line()).toHaveTextContent("Ana and Bo are typing…");
    act(() => fakeEngine.update({ groups: [active([{ key: ANA }, { key: BO }, { key: CY }])] }));
    expect(line()).toHaveTextContent("3 people are typing…");
    act(() => fakeEngine.update({ groups: [active()] }));
    expect(screen.queryByTestId("group-typing")).not.toBeInTheDocument();
    expect(screen.getByTestId("group-members")).toHaveTextContent("4 members");
    expect(screen.getByTestId("group-members").firstElementChild).not.toHaveClass("invisible");
  });

  it("a screen reader is told who is typing, never the member count again each time they stop", async () => {
    openGroup(active());
    const button = await screen.findByTestId("group-members");
    // The count is there the whole time: outside the line's live region, which is empty while nobody types.
    const live = button.parentElement!.querySelector("[aria-live]")!;
    expect(button).not.toContainElement(live as HTMLElement);
    expect(live).toHaveAttribute("role", "status");
    expect(live).toHaveTextContent("");
    expect(button).toHaveTextContent("4 members");
    act(() => fakeEngine.update({ groups: [active([{ key: ANA }])] }));
    expect(live).toHaveTextContent("Ana is typing…");
    act(() => fakeEngine.update({ groups: [active()] }));
    expect(live).toHaveTextContent("");
    expect(button).toHaveTextContent("4 members");
  });

  it("the members button keeps its name while someone types, and the live region is beside it, not inside it", async () => {
    openGroup(active());
    const button = await screen.findByRole("button", { name: "4 members · 3 of 3 reachable" });
    act(() => fakeEngine.update({ groups: [active([{ key: ANA }])] }));
    // A button's children are presentational: a live region in it may never be spoken, and its name was the typing line.
    expect(screen.getByRole("button", { name: "4 members · 3 of 3 reachable" })).toBe(button);
    // jsdom has no CSS, so it still counts the hidden count: in a browser only the label names the button now.
    expect(button).toHaveAttribute("aria-label", "4 members · 3 of 3 reachable");
    const live = line().closest("[aria-live]");
    expect(live).toHaveAttribute("role", "status");
    expect(button).not.toContainElement(live as HTMLElement);
    // It lies over the button: taps go through it.
    expect(live).toHaveClass("pointer-events-none");
    // As wide as its text, not the name above it.
    expect(button.parentElement).toHaveClass("w-fit");
  });

  it("says recording and thinking the same way, plain typing when they differ, and a bot's status after its name", async () => {
    openGroup(active([{ key: ANA, kind: "recording" }]));
    expect(await screen.findByTestId("group-typing")).toHaveTextContent("Ana is recording audio…");
    act(() => fakeEngine.update({ groups: [active([{ key: ANA, kind: "thinking" }, { key: BO, kind: "thinking" }])] }));
    expect(line()).toHaveTextContent("Ana and Bo are thinking…");
    expect(line()).toHaveAttribute("data-kind", "thinking");
    act(() => fakeEngine.update({ groups: [active([{ key: ANA, kind: "thinking" }, { key: BO }])] }));
    expect(line()).toHaveTextContent("Ana and Bo are typing…");
    act(() => fakeEngine.update({ groups: [active([{ key: BO, kind: "thinking", status: "Reading the thread" }])] }));
    expect(line()).toHaveTextContent("Bo: Reading the thread");
    expect(screen.getByTestId("group-typing-status").tagName).toBe("BDI");
  });

  it("names someone the roster does not know by their key", async () => {
    openGroup(active([{ key: "zed".padEnd(52, "y") }]));
    expect(await screen.findByTestId("group-typing")).toHaveTextContent("Member zedyyyyy is typing…");
  });

  it("speaks the app's language", async () => {
    fakeEngine.on("groupMessages", () => []).on("updateSettings", () => undefined).on("setGroupTyping", () => undefined);
    fakeEngine.update({ groups: [active([{ key: ANA }, { key: BO }])] });
    renderApp(<Routes><Route path="/group/:groupId" element={<GroupChat />} /></Routes>, { route: "/group/group-1", language: "pt" });
    expect(await screen.findByTestId("group-typing")).toHaveTextContent("Ana e Bo estão digitando…");
  });

  it("quotes a member named as the app calls me, as their messages do: never my own typing", async () => {
    const you = [...members, member({ key: "you".padEnd(52, "y"), nick: "You" })];
    openGroup(active([{ key: "you".padEnd(52, "y") }], { members: you }));
    expect(await screen.findByTestId("group-typing")).toHaveTextContent("“You” is typing…");
  });

  it("tells the engine while this side types, and stops when the message goes", async () => {
    const { user, engine } = openGroup(active());
    engine.on("sendGroupMessage", () => ({ error: null }));
    await user.type(screen.getByRole("textbox"), "hi");
    expect(engine.callsTo("setGroupTyping")[0]).toEqual({ groupId: "group-1", typing: true });
    await user.type(screen.getByRole("textbox"), "{Enter}");
    expect(engine.callsTo("setGroupTyping").slice(-1)[0]).toEqual({ groupId: "group-1", typing: false });
  });

  it("a community says nothing yet", async () => {
    const { user, engine } = openGroup(active(undefined, { profile: "community", community: { hub: false, hubs: 1, connected: 1 } }));
    await user.type(screen.getByRole("textbox"), "hi");
    expect(engine.callsTo("setGroupTyping")).toEqual([]);
  });
});
