import { act, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Route, Routes, useLocation } from "react-router-dom";
import { SharePicker } from "../../pages/SharePicker";
import { SEARCH_STATUS_SETTLE_MS } from "../../components/ui/SearchStatus";
import { receiveShare, resetIncomingShare, takeShareFor, type IncomingShare } from "../../lib/incomingShare";
import { saveSession } from "../../lib/storage";
import type { ChatSession } from "../../lib/types";
import { engineState, fakeEngine } from "../fakeEngine";
import { renderApp } from "../render";

// covers: app.pwa.share-target

/*
 * A share shown on the Share to… picker is not acted on for a short settle after it lands. That settle is counted on a
 * clock that only goes forward: counted on the wall clock, one set back right after the share came in (time put right by
 * the network, a person changing it) held Enter and every pick for the whole step instead of 600 ms.
 */
const MINUTE = 60_000;

describe("the Share to… picker with the clock set back after a share comes in", () => {
  function Where() {
    return <p data-testid="where">{useLocation().pathname}</p>;
  }
  const picker = () => renderApp(<Routes><Route path="/shared" element={<SharePicker />} /><Route path="*" element={<Where />} /></Routes>, { route: "/shared" });
  const share = (patch: Partial<IncomingShare> = {}): IncomingShare => ({ title: "", text: "", url: "", files: [], ...patch });

  beforeEach(() => {
    resetIncomingShare();
    saveSession({ id: "chat1", mySeedB64: "s", peerPubKeyB64: "peerkey", encKeyB64: "e", nick: "Ana", createdAt: 1, messages: [] } as unknown as ChatSession);
    fakeEngine.setState(engineState({ groups: [] }));
    vi.useFakeTimers({ toFake: ["Date", "performance"] });
  });
  afterEach(() => {
    vi.useRealTimers();
    resetIncomingShare();
  });

  it("Enter does nothing until the share has settled, and picks the chat once it has, though the clock went 10 minutes back", async () => {
    receiveShare(share({ text: "hello" }));
    const { user } = picker();
    // 599 ms go by, and the wall clock is set back 10 minutes meanwhile.
    act(() => {
      vi.advanceTimersByTime(SEARCH_STATUS_SETTLE_MS - 1);
      vi.setSystemTime(Date.now() - 10 * MINUTE);
    });
    screen.getByTestId("share-chat").focus();
    await user.keyboard("{Enter}");
    expect(screen.queryByTestId("where")).toBeNull();
    expect(takeShareFor("chat1")).toBeNull();

    act(() => { vi.advanceTimersByTime(1); });
    await user.keyboard("{Enter}");
    expect(screen.getByTestId("where")).toHaveTextContent("/chat/chat1");
    expect(takeShareFor("chat1")?.text).toBe("hello");
  });
});
