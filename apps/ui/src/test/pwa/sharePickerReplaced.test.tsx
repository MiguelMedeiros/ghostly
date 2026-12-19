import { act, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Route, Routes, useLocation } from "react-router-dom";
import { SharePicker } from "../../pages/SharePicker";
import { SEARCH_STATUS_SETTLE_MS } from "../../components/ui/SearchStatus";
import { incomingShare, receiveShare, resetIncomingShare, takeShareFor, type IncomingShare } from "../../lib/incomingShare";
import { saveSession } from "../../lib/storage";
import type { ChatSession } from "../../lib/types";
import { engineState, fakeEngine, groupView } from "../fakeEngine";
import { renderApp } from "../render";

// covers: app.pwa.share-target, app.accessibility
describe("SharePicker when a waiting share or notice is replaced", () => {
  const share = (patch: Partial<IncomingShare> = {}): IncomingShare => ({ title: "", text: "", url: "", files: [], ...patch });
  const file = (name = "photo.jpg") => new File(["pic"], name, { type: "image/jpeg" });

  function Where() {
    return <p data-testid="where">{useLocation().pathname}</p>;
  }
  const picker = () => renderApp(<Routes><Route path="/shared" element={<SharePicker />} /><Route path="*" element={<Where />} /></Routes>, { route: "/shared" });
  // The picker counts its settle on performance.now (a clock that only goes forward): moved with the wall clock.
  let ahead = 0;
  const settled = () => {
    vi.setSystemTime(Date.now() + SEARCH_STATUS_SETTLE_MS);
    ahead += SEARCH_STATUS_SETTLE_MS;
  };

  beforeEach(() => {
    ahead = 0;
    const realPerf = performance.now.bind(performance);
    vi.spyOn(performance, "now").mockImplementation(() => realPerf() + ahead);
    resetIncomingShare();
    saveSession({ id: "chat1", mySeedB64: "s", peerPubKeyB64: "peerkey", encKeyB64: "e", nick: "Ana", createdAt: 1, messages: [] } as unknown as ChatSession);
    fakeEngine.setState(engineState({ groups: [groupView({ id: "g1", name: "Friends" })] }));
  });
  afterEach(() => {
    resetIncomingShare();
    vi.useRealTimers();
  });

  it("a share arriving after a left-out notice gets its own settle pause, moves focus to the heading, and is said to a screen reader", async () => {
    vi.setSystemTime(Date.now());
    receiveShare(share({ leftOut: ["VID_1.mp4"] }));
    const { user } = picker();
    expect(screen.getByTestId("share-left-out-title")).toHaveTextContent("Too large to share here: \u2068VID_1.mp4\u2069");
    expect(screen.queryByTestId("share-chat")).toBeNull();
    screen.getByTestId("share-cancel").focus();
    settled();

    act(() => receiveShare(share({ text: "hello", files: [file("photo.jpg")] })));
    expect(screen.getByTestId("share-left-out-title")).toHaveTextContent("Too large to share here: \u2068VID_1.mp4\u2069");
    expect(screen.getByTestId("share-files")).toHaveTextContent("photo.jpg");
    expect(screen.getByTestId("share-text")).toHaveTextContent("hello");
    expect(document.activeElement).toBe(within(screen.getByTestId("share-picker")).getByRole("heading", { level: 1 }));

    // A tap meant for Cancel before the chat list popped in neither sends nor drops the newly arrived share.
    await user.click(screen.getByTestId("share-chat"));
    await user.click(screen.getByTestId("share-cancel"));
    expect(screen.queryByTestId("where")).toBeNull();
    expect(incomingShare()?.text).toBe("hello");
    expect(takeShareFor("chat1")).toBeNull();

    await waitFor(() => expect(screen.getByTestId("share-next")).toHaveTextContent(
      "From another app or website. Nothing is sent until you send it. photo.jpg hello",
    ));
    settled();
    await user.click(screen.getByTestId("share-chat"));
    expect(screen.getByTestId("where")).toHaveTextContent("/chat/chat1");
    expect(takeShareFor("chat1")?.text).toBe("hello");
  });

  it("a newer share replacing one on screen clears the search, pauses before acting, and announces the new share", async () => {
    vi.setSystemTime(Date.now());
    receiveShare(share({ text: "older share" }));
    const { user } = picker();
    await waitFor(() => expect(screen.getByTestId("share-next")).toHaveTextContent(
      "From another app or website. Nothing is sent until you send it. older share",
    ));
    settled();
    const search = screen.getByTestId("share-search");
    await user.click(search);
    await user.keyboard("zz");
    expect(screen.getByTestId("share-no-match")).toBeInTheDocument();

    act(() => receiveShare(share({ text: "newer share" })));
    expect(screen.getByTestId("share-text")).toHaveTextContent("newer share");
    expect(screen.getByTestId("share-search")).toHaveValue("");
    expect(screen.getByTestId("share-chat")).toHaveTextContent("Ana");
    expect(document.activeElement).toBe(within(screen.getByTestId("share-picker")).getByRole("heading", { level: 1 }));

    await user.click(screen.getByTestId("share-chat"));
    expect(screen.queryByTestId("where")).toBeNull();
    expect(takeShareFor("chat1")).toBeNull();

    await waitFor(() => expect(screen.getByTestId("share-next")).toHaveTextContent(
      "From another app or website. Nothing is sent until you send it. newer share",
    ));
    settled();
    await user.click(screen.getByTestId("share-chat"));
    expect(screen.getByTestId("where")).toHaveTextContent("/chat/chat1");
    expect(takeShareFor("chat1")?.text).toBe("newer share");
  });

  it("a later notice or dropped count joining the same waiting share leaves the search and focus where they are", async () => {
    vi.setSystemTime(Date.now());
    receiveShare(share({ text: "still here" }), { queue: true });
    const { user } = picker();
    settled();
    const search = screen.getByTestId("share-search");
    await user.click(search);
    await user.keyboard("Ana");
    expect(search).toHaveFocus();

    act(() => {
      receiveShare(share({ text: "two" }), { queue: true });
      receiveShare(share({ text: "three" }), { queue: true });
      receiveShare(share({ text: "four" }), { queue: true });
    });
    expect(screen.getByTestId("share-dropped-title")).toHaveTextContent("1 more share couldn't be kept: 3 were already waiting.");
    expect(search).toHaveValue("Ana");
    expect(search).toHaveFocus();
    await user.click(screen.getByTestId("share-chat"));
    expect(takeShareFor("chat1")?.text).toBe("still here");
  });
});
