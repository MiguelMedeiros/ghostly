import { act, fireEvent, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { VideoBubble } from "../../components/video/VideoBubble";
import { servicesPlatform } from "../../lib/platform";
import type { ChatFile } from "../../lib/types";
import { fakeEngine, linkView } from "../fakeEngine";
import { renderApp } from "../render";

// covers: files.video.play

const lock = vi.hoisted(() => ({ on: false }));
vi.mock("../../contexts/LockScreenContext", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../contexts/LockScreenContext")>()),
  useIsLocked: () => lock.on,
}));

/**
 * A video in the chat under the lock screen: its player goes, paused or not. A paused one is no longer the one playing,
 * so the lock's pause left it, and a browser's own picture-in-picture window (Firefox's, which the page cannot close)
 * stayed over the lock with a play button that played it. It closes only when the element goes or loses its source.
 */

let n = 0;
const video = (): ChatFile => ({
  id: `chat1-in-locked${++n}`, name: "ghosts.mp4", size: 1024, mime: "video/mp4",
  video: { duration: 12_000, width: 1280, height: 720 },
});

const flush = () => act(() => new Promise<void>((resolve) => setTimeout(resolve, 0)));

function show(file: ChatFile) {
  fakeEngine.update({ links: [linkView({ id: "chat1" })], transfers: {} });
  const view = () => <VideoBubble file={file} sender="peer" peerName="Ana" />;
  const { rerender } = renderApp(view());
  return { relock: (on: boolean) => { lock.on = on; rerender(view()); } };
}

beforeEach(() => {
  vi.spyOn(HTMLMediaElement.prototype, "canPlayType").mockReturnValue("maybe");
  vi.spyOn(HTMLMediaElement.prototype, "play").mockResolvedValue(undefined);
  vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(() => {});
  vi.spyOn(servicesPlatform!, "getFile").mockResolvedValue(new Blob(["mp4"], { type: "video/mp4" }));
});

afterEach(() => {
  lock.on = false;
  vi.restoreAllMocks();
});

describe("a video in the chat under the lock screen", () => {
  it("lets go of its player when it locks, even paused, and offers it to play again at the unlock", async () => {
    const { relock } = show(video());
    fireEvent.click(screen.getByTestId("video-play"));
    await flush();
    const player = screen.getByTestId("video-player");
    // Paused from its own controls (or its picture-in-picture window): no longer the one playing.
    fireEvent.pause(player);

    relock(true);
    expect(screen.queryByTestId("video-player")).toBeNull();
    expect(document.querySelector("video")).toBeNull();

    relock(false);
    expect(screen.queryByTestId("video-player")).toBeNull();
    expect(screen.getByTestId("video-play")).toBeInTheDocument();
  });

  it("does not put a player up for a video whose bytes arrive after it locked", async () => {
    const { relock } = show(video());
    fireEvent.click(screen.getByTestId("video-play"));
    relock(true);
    await flush();
    expect(document.querySelector("video")).toBeNull();
  });
});
