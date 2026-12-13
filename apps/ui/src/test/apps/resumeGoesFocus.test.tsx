import { act, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ChatAppPanel, ChatAppResume } from "../../components/apps/ChatAppPanel";
import { stopAppsIn, stopRunningApps } from "../../lib/apps/open";
import { webOpener } from "../../lib/apps/webOpener";
import type { AppEntry, AppsPlatform } from "../../lib/platform";
import { fakeEngine, linkView } from "../fakeEngine";
import { renderApp } from "../render";
import { windowIs } from "../viewport";

// covers: apps.view

// On a phone the person went Back from Notes: the focus is on "Back to Notes". The app then goes while it is hidden
// (uninstalled in another tab, the contact blocked on another device): the way back goes, and its focus went to the
// page with it. It goes to the chat's message field, where the person is.
vi.mock("../../lib/apps/runnerCheck", () => ({ runnerAvailable: vi.fn(async () => true), runnerPolicy: vi.fn(async () => true), forgetRunnerCheck: () => {}, isRunnerPolicy: () => true }));
vi.mock("../../lib/apps/broker", async (actual) => ({
  ...(await actual<typeof import("../../lib/apps/broker")>()),
  startApp: ({ container, onStop }: { container: HTMLElement; onStop?: (reason: string) => void }) => {
    const frame = document.createElement("iframe");
    container.appendChild(frame);
    let done = false;
    const stop = () => { if (done) return; done = true; frame.remove(); onStop?.("stopped"); };
    return { frame, phase: "running", stop };
  },
}));

const LINK = "link-1";
const NOTES = "pubkeyalpha/notes";
const entry: AppEntry = { ref: NOTES, digest: "n", version: "1.0.0", title: "Notes", permissions: ["chat"], entry: "<p>notes</p>" };
const host = { runnerUrl: "/app-frame.html", entry: async () => entry } as unknown as AppsPlatform;

afterEach(() => stopRunningApps());

async function backFromNotes() {
  windowIs(true);
  const view = renderApp(<div className="chat-pane"><div className="chat-column"><ChatAppResume linkId={LINK} /><textarea aria-label="Message" /></div>
    <ChatAppPanel linkId={LINK} sessionId="s1" contact={{ name: "Ana", named: true }} peerKey="peer" /></div>);
  act(() => fakeEngine.update({ links: [linkView({ id: LINK, peerPubKeyZ32: "peer", profile: "paired-chat/1" })] }));
  await act(() => webOpener({ apps: () => host, nameIn: () => undefined, closeLabel: () => "Close" })(NOTES, LINK));
  await view.user.click(within(screen.getByTestId("mini-app")).getByTestId("mini-app-back"));
  expect(screen.getByTestId("mini-app-resume")).toHaveFocus();
  return view;
}

describe("Back to <app> going while it has the focus (web, phone)", () => {
  it("the app goes while hidden: the focus goes to the message field, not the page", async () => {
    await backFromNotes();
    act(() => stopAppsIn(LINK));
    expect(screen.queryByTestId("mini-app-resume")).toBeNull();
    expect(screen.getByRole("textbox", { name: "Message" })).toHaveFocus();
  });

  it("the focus elsewhere stays where the person went", async () => {
    await backFromNotes();
    const other = document.createElement("button");
    document.body.appendChild(other);
    other.focus();
    act(() => stopAppsIn(LINK));
    expect(other).toHaveFocus();
    other.remove();
  });

  it("tapped, the app shows again and has the focus: the message field does not take it", async () => {
    const { user } = await backFromNotes();
    await user.click(screen.getByTestId("mini-app-resume"));
    expect(screen.getByRole("textbox", { name: "Message" })).not.toHaveFocus();
    expect(screen.getByTestId("mini-app").contains(document.activeElement)).toBe(true);
  });
});
