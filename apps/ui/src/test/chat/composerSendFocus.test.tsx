// covers: chat.paired.send
import { act, screen, waitFor } from "@testing-library/react";
import { useState } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MessageInput } from "../../components/MessageInput";
import { LockScreenProvider } from "../../contexts/LockScreenContext";
import { setStorageProfile as setProfile } from "../../lib/storage";
import { renderApp } from "../render";
import { installFakeMedia, removeFakeMedia } from "../voice/fakeMedia";

// Send pressed from the keyboard: the field empties, so Send gives its place to the mic (or is disabled where nothing
// records). The focus went to the page with it, and the next Tab started from the top. It goes back to the field, as
// a click on Send never takes it from there.

const onSend = vi.fn<(text: string) => Promise<string | null>>();
const onSendFile = vi.fn<(file: File) => Promise<string | null>>();

type Props = Partial<Parameters<typeof MessageInput>[0]>;
function composer(props: Props = {}) {
  return renderApp(<LockScreenProvider><MessageInput draftId="send-focus" onSend={onSend} onSendFile={onSendFile} {...props} /></LockScreenProvider>);
}
const field = () => screen.getByPlaceholderText<HTMLTextAreaElement>("Message…");
const send = () => screen.getByRole("button", { name: "Send message" });

/** Types `words` in the field and moves to Send with Tab. */
async function toSend(user: ReturnType<typeof composer>["user"], words = "hello") {
  await user.click(field());
  await user.keyboard(words);
  await user.tab();
  expect(send()).toHaveFocus();
}

/** A touch screen with no mouse (`any-pointer` coarse, never fine). */
function touchOnly() {
  const matchMedia = window.matchMedia.bind(window);
  vi.spyOn(window, "matchMedia").mockImplementation((query: string) =>
    query === "(any-pointer: coarse)" || query === "(any-pointer: fine)"
      ? ({ ...matchMedia(query), matches: query === "(any-pointer: coarse)" } as MediaQueryList)
      : matchMedia(query));
}

beforeEach(() => {
  onSend.mockReset().mockResolvedValue(null);
  onSendFile.mockReset().mockResolvedValue(null);
});
afterEach(() => {
  removeFakeMedia();
  vi.restoreAllMocks();
  localStorage.clear();
  sessionStorage.clear();
  setProfile("");
});

describe("Send pressed from the keyboard, with the mic taking its place", () => {
  beforeEach(() => installFakeMedia());

  it.each([["Enter", "{Enter}"], ["Space", " "]])("%s on Send: the message goes and the focus is in the field, not on the page", async (_, key) => {
    const { user } = composer();
    await toSend(user);
    await user.keyboard(key);
    expect(onSend).toHaveBeenCalledWith("hello");
    expect(field()).toHaveValue("");
    expect(screen.getByTestId("voice-record")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Send message" })).not.toBeInTheDocument();
    expect(field()).toHaveFocus();
    expect(document.activeElement).not.toBe(document.body);
  });

  it("a send refused with its words kept leaves Send there, with the focus", async () => {
    const { user } = composer({ textBytes: 5 });
    await toSend(user, "too many words");
    await user.keyboard("{Enter}");
    expect(await screen.findByRole("alert")).toHaveTextContent(/too long to send/);
    expect(onSend).not.toHaveBeenCalled();
    expect(field()).toHaveValue("too many words");
    expect(send()).toHaveFocus();
  });

  it("a send that fails gives its words back to the field, which has the focus", async () => {
    onSend.mockResolvedValue("Not connected");
    const { user } = composer();
    await toSend(user);
    await user.keyboard("{Enter}");
    expect(await screen.findByText("Not connected")).toBeInTheDocument();
    expect(field()).toHaveValue("hello");
    expect(field()).toHaveFocus();
  });

  it("Enter in the field sends and leaves the focus there, as before", async () => {
    const { user } = composer();
    await user.click(field());
    await user.keyboard("hello{Enter}");
    expect(onSend).toHaveBeenCalledWith("hello");
    expect(field()).toHaveFocus();
  });

  it("a composer disabled while the message goes gives the field the focus once it is enabled again", async () => {
    let finish: (error: string | null) => void = () => {};
    function Chat() {
      const [busy, setBusy] = useState(false);
      const slowSend = (text: string) => { setBusy(true); return new Promise<string | null>((resolve) => { finish = (error) => { setBusy(false); resolve(error); }; void onSend(text); }); };
      return <MessageInput draftId="send-focus" onSend={slowSend} onSendFile={onSendFile} disabled={busy} />;
    }
    const { user } = renderApp(<LockScreenProvider><Chat /></LockScreenProvider>);
    await toSend(user);
    await user.keyboard("{Enter}");
    expect(field()).toBeDisabled();
    await act(async () => finish(null));
    await waitFor(() => expect(field()).toHaveFocus());
  });

  it("on a touch screen the + takes the focus, so the keyboard does not come up over the chat", async () => {
    touchOnly();
    const { user } = composer();
    await toSend(user);
    await user.keyboard("{Enter}");
    expect(field()).toHaveValue("");
    expect(screen.getByTestId("composer-more")).toHaveFocus();
  });
});

describe("Send pressed from the keyboard where nothing records", () => {
  it("Send stays, disabled with nothing to send, and the focus goes to the field rather than stay on a disabled button", async () => {
    const { user } = composer();
    await toSend(user);
    await user.keyboard("{Enter}");
    expect(onSend).toHaveBeenCalledWith("hello");
    expect(screen.queryByTestId("voice-record")).not.toBeInTheDocument();
    expect(send()).toBeDisabled();
    expect(field()).toHaveFocus();
  });

  it("a send refused with its words kept leaves the focus on Send", async () => {
    const { user } = composer({ textBytes: 5 });
    await toSend(user, "too many words");
    await user.keyboard("{Enter}");
    expect(await screen.findByRole("alert")).toHaveTextContent(/too long to send/);
    expect(send()).toBeEnabled();
    expect(send()).toHaveFocus();
  });
});
