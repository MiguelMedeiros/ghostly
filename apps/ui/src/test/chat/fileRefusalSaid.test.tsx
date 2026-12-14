// covers: files.large.resume, files.video.play
import { fireEvent, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AudioBubble } from "../../components/audio/AudioBubble";
import { FileBubble } from "../../components/FileBubble";
import { VideoBubble } from "../../components/video/VideoBubble";
import { VoiceBubble } from "../../components/voice/VoiceBubble";
import type { FileTransferState } from "../../lib/platform";
import type { ChatFile } from "../../lib/types";
import { fakeEngine, linkView } from "../fakeEngine";
import { renderApp } from "../render";

/**
 * A file action the engine refuses (no connection, no room) only turned the bubble's ⓘ red, its name still "More info":
 * a screen reader heard nothing, and the focus stayed on a button that seemed to work. And a video's ring was named
 * "Arriving" on a video being sent from here, with no words for paused or waiting.
 */
const MB = 1024 ** 2;
const REFUSED = "Not connected to your contact";
let n = 0;
const moving = (file: ChatFile, patch: Partial<FileTransferState> = {}): FileTransferState =>
  ({ state: "transferring", direction: "in", transferred: 14 * MB, size: file.size, ...patch });

function engine(file: ChatFile, transfer: FileTransferState, refuse = true) {
  fakeEngine.update({ links: [linkView({ id: "chat1" })], transfers: { [file.id]: transfer } });
  fakeEngine.on("fileAction", () => { if (refuse) throw new Error(REFUSED); });
}

async function saidOnce(prefix: string, press: string) {
  const said = screen.getByTestId(`${prefix}-refusal-said`);
  expect(said).toHaveAttribute("role", "status");
  expect(said).toHaveTextContent(/^$/);
  fireEvent.click(screen.getByTestId(press));
  await waitFor(() => expect(said).not.toHaveTextContent(/^$/));
  // The same words the ⓘ opens.
  fireEvent.click(screen.getByTestId(`${prefix}-why`));
  expect(said.textContent).toBe(screen.getByTestId(`${prefix}-why-text`).textContent);
  // Pressed again, it is cleared first: the same refusal is said again.
  fireEvent.click(screen.getByTestId(press));
  expect(said).toHaveTextContent(/^$/);
  await waitFor(() => expect(said).not.toHaveTextContent(/^$/));
}

afterEach(() => vi.restoreAllMocks());

describe("a refused file action is said", () => {
  it("in a file's bubble (Pause)", async () => {
    const file: ChatFile = { id: `chat1-in-f${++n}`, name: "movie.mkv", size: 400 * MB, mime: "video/x-matroska" };
    engine(file, moving(file));
    renderApp(<FileBubble file={file} peerName="Ana" />);
    await saidOnce("file", "file-pause");
  });

  it("in an audio file's bubble (Cancel)", async () => {
    const file: ChatFile = { id: `chat1-in-a${++n}`, name: "Ghost Town.mp3", size: 40 * MB, mime: "audio/mpeg" };
    engine(file, moving(file));
    renderApp(<AudioBubble file={file} sender="peer" peerName="Ana" />);
    await saidOnce("audio", "audio-cancel");
  });

  it("in a voice note's bubble (Pause)", async () => {
    const file: ChatFile = { id: `chat1-in-v${++n}`, name: "Voice message.webm", size: 40 * MB, mime: "audio/webm", voice: { duration: 4_200, peaks: [] } };
    engine(file, moving(file));
    renderApp(<VoiceBubble file={{ ...file, voice: file.voice! }} sender="peer" peerName="Ana" timestamp={1_700_000_000_000} />);
    await saidOnce("voice", "voice-pause-transfer");
  });

  it("in a video's bubble (Pause), once: not again by its foot's alert, which shows only without a status", async () => {
    const file: ChatFile = { id: `chat1-in-m${++n}`, name: "ghosts.mp4", size: 35 * MB, mime: "video/mp4" };
    engine(file, moving(file));
    renderApp(<VideoBubble file={file} sender="peer" peerName="Ana" />);
    await saidOnce("video", "video-pause-transfer");
    expect(screen.queryByRole("alert")).toBeNull();
  });
});

describe("a video's ring", () => {
  /** The line under the video, as it reads ("40% of 35.0 MB", the size's space unbreakable). */
  const status = () => screen.getByTestId("video-status").textContent ?? "";
  const clip = (direction: "in" | "out"): ChatFile => ({ id: `chat1-${direction}-r${++n}`, name: "ghosts.mp4", size: 35 * MB, mime: "video/mp4" });

  it("is named by the video and read as arriving", () => {
    const file = clip("in");
    engine(file, moving(file), false);
    renderApp(<VideoBubble file={file} sender="peer" peerName="Ana" />);
    const ring = screen.getByRole("progressbar", { name: "ghosts.mp4" });
    expect(status()).toMatch(/^40% of 35\.0.MB$/);
    expect(ring).toHaveAttribute("aria-valuetext", `Arriving, ${status()}`);
  });

  it("on one sent from here that this device can't play, is read as sending", () => {
    vi.spyOn(HTMLMediaElement.prototype, "canPlayType").mockReturnValue("");
    const file = clip("out");
    engine(file, moving(file, { direction: "out" }), false);
    renderApp(<VideoBubble file={file} sender="me" peerName="Ana" />);
    expect(screen.getByRole("progressbar", { name: "ghosts.mp4" })).toHaveAttribute("aria-valuetext", `Sending, ${status()}`);
  });

  it("says it is paused, not only by its opacity", () => {
    const file = clip("in");
    engine(file, moving(file, { stage: "paused" }), false);
    renderApp(<VideoBubble file={file} sender="peer" peerName="Ana" />);
    expect(status()).toMatch(/^Paused · 40% of 35\.0.MB$/);
    expect(screen.getByRole("progressbar", { name: "ghosts.mp4" })).toHaveAttribute("aria-valuetext", status());
  });
});
