import { act, screen } from "@testing-library/react";
import type { ReactElement } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { CallOverlay } from "../../components/CallOverlay";
import { GroupCallView, type GroupCallParticipant } from "../../components/GroupCallView";
import { renderApp } from "../render";

// covers: calls.mini-window, calls.group, calls.group.p2p

/**
 * A call in its small window while another chat is open, ended from that window by keyboard. What opened the call is
 * still in the page, only hidden: a private group's call button moved into the app's hidden holder
 * (`P2PGroupCallHost`), a 1:1 call's chat kept mounted under the one on screen (`Chat`'s `pinned={!visible}`). The
 * window gave the focus back to it, which takes nothing, so it fell to the page body and the next Tab started from
 * the top of the page. It goes back where it came into the window from: the open chat's message field.
 */

afterEach(() => {
  for (const key of ["ghostly_call_window_box", "ghostly_group_call_window_box", "ghostly_call_mini", "ghostly_group_call_mini"]) localStorage.removeItem(key);
});

const person = (identity: string): GroupCallParticipant => ({ identity, name: identity, mic: true, camera: false, screen: false, speaking: false, tracks: {} });

const oneToOne = () => (
  <CallOverlay callState="connected" localStream={null} remoteStream={null} isMuted={false} isVideoOff remoteHasVideo={false}
    callStartedAt={Date.now()} peerName="Ana" onHangUp={vi.fn()} onToggleMute={vi.fn()} onToggleVideo={vi.fn()} pinned />
);
const group = () => (
  <GroupCallView call={{ local: person("me"), participants: [person("ana")], activeSpeaker: null }} groupName="Thursday"
    onToggleMic={vi.fn()} onToggleCamera={vi.fn()} onToggleScreen={vi.fn()} onLeave={vi.fn()} pinned />
);

/** The page: the call's chat (hidden once `away`) with the button that started the call, the chat open now, and the call. */
function Page({ call, away, on }: { call: () => ReactElement; away: boolean; on: boolean }) {
  return (
    <>
      <div hidden={away} data-testid="call-chat"><button type="button">Start call</button></div>
      <div data-testid="open-chat"><textarea aria-label="Message" /></div>
      {on && call()}
    </>
  );
}

describe.each([
  { what: "the 1:1 call's small window", call: oneToOne, end: "End call" },
  { what: "the group call's small window", call: group, end: "Leave call" },
])("$what, ended by keyboard while another chat is open", ({ call, end }) => {
  it("gives the focus back to the open chat's message field, not to the hidden button that started the call", async () => {
    const start = () => screen.getByRole("button", { name: "Start call" });
    // The call starts from its chat's button; then another chat opens and the first one is hidden with that button in it.
    const { rerender, user } = renderApp(<Page call={call} away={false} on={false} />);
    start().focus();
    rerender(<Page call={call} away={false} on />);
    rerender(<Page call={call} away on />);
    const field = screen.getByRole("textbox", { name: "Message" });
    await user.click(field);
    expect(field).toHaveFocus();

    // Tab into the small window, to its End call / Leave call.
    const button = screen.getByRole("button", { name: end });
    for (let i = 0; i < 20 && document.activeElement !== button; i++) await user.tab();
    expect(button).toHaveFocus();

    // Pressed: the call ends and its window goes with the focus in it.
    await act(async () => { rerender(<Page call={call} away on={false} />); });
    expect(field).toHaveFocus();
  });

  it("still gives the focus back to the button that started the call while that one is on screen", async () => {
    const start = () => screen.getByRole("button", { name: "Start call" });
    const { rerender, user } = renderApp(<Page call={call} away={false} on={false} />);
    start().focus();
    rerender(<Page call={call} away={false} on />);
    const field = screen.getByRole("textbox", { name: "Message" });
    await user.click(field);
    const button = screen.getByRole("button", { name: end });
    for (let i = 0; i < 20 && document.activeElement !== button; i++) await user.tab();
    expect(button).toHaveFocus();
    await act(async () => { rerender(<Page call={call} away={false} on={false} />); });
    expect(start()).toHaveFocus();
  });
});
