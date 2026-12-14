import { act, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { voiceDownloadName } from "@ghostly/core";
import { MessageBubble } from "../../components/MessageBubble";
import { servicesPlatform } from "../../lib/platform";
import type { ChatMessage } from "../../lib/types";
import { fakeEngine, linkView } from "../fakeEngine";
import { renderApp } from "../render";
import { audio, decoder, endPlayback, installFakeAudio, installFakeDecoder, recording } from "./fakeMedia";

// covers: files.voice.play

/**
 * The voice bubble when playing goes wrong, and how it is laid out. Miguel's report (after #194): on Desktop
 * every voice message said "Could not play this recording." — the CSP refused the blob — and a round mic badge
 * hung off the bubble's right edge in a narrow window.
 */
const peaks = Array.from({ length: 64 }, (_, i) => (i * 29) % 256);
let n = 0;

function voice(patch: Partial<ChatMessage> = {}, mime = "audio/webm"): ChatMessage {
  const id = `link-1-in-bubble${++n}`;
  return {
    id: `peer_b${n}`, text: "🎤 Voice message (0:04)", sender: "peer", timestamp: 1_700_000_100_000 + n,
    file: { id, name: `Voice message.${mime === "audio/mp4" ? "m4a" : "webm"}`, size: 2048, mime, voice: { duration: 4_200, peaks } },
    ...patch,
  };
}

const show = (message: ChatMessage) => renderApp(<MessageBubble message={message} peerPubKey="peer" />);
const flush = () => act(() => new Promise<void>((resolve) => setTimeout(resolve, 0)));
const refusal = (name: string) => new DOMException("The operation is not supported.", name);

async function clickPlay() {
  fireEvent.click(screen.getByTestId("voice-play"));
  for (let i = 0; i < 4; i++) await flush();
}

beforeEach(() => {
  installFakeAudio();
  installFakeDecoder();
  vi.spyOn(servicesPlatform!, "getFile").mockImplementation(async () => new Blob([recording("chromium.webm")], { type: "audio/webm" }));
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("a voice message that will not play as it is", () => {
  it("plays from a WAV Web Audio decoded when <audio> refuses the recording", async () => {
    // The first source is the recording itself; only the decoded WAV plays.
    audio.refuse = () => (decoder.decoded.length === 0 ? refusal("NotSupportedError") : null);
    show(voice());
    await clickPlay();
    const bubble = screen.getByTestId("voice-bubble");
    expect(bubble).toHaveAttribute("data-state", "playing");
    expect(decoder.decoded).toHaveLength(1);
    expect(audio.players[0]!.src).toMatch(/^blob:/);
    expect(screen.queryByTestId("voice-problem")).not.toBeInTheDocument();
  });

  it("decodes straight away when the device has no player for the type at all", async () => {
    audio.canPlay = (type) => (type === "audio/mp4" ? "" : "maybe");
    show(voice({}, "audio/mp4"));
    await clickPlay();
    expect(decoder.decoded).toHaveLength(1);
    expect(screen.getByTestId("voice-bubble")).toHaveAttribute("data-state", "playing");
  });

  it("says this device can't play it, names the format, offers it to save, and keeps the reason", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    audio.refuse = () => refusal("NotSupportedError");
    decoder.decodes = false;
    const message = voice();
    show(message);
    await clickPlay();
    const problem = screen.getByTestId("voice-problem");
    expect(problem).toHaveTextContent("This device can't play WebM recordings. Save it to play elsewhere.");
    expect(screen.getByTestId("voice-save")).toHaveAttribute("download", voiceDownloadName("audio/webm", message.timestamp));
    expect(screen.getByTestId("voice-save").getAttribute("href")).toMatch(/^blob:/);
    // The real reason, for whoever debugs it: on the element always, in the console in dev builds.
    expect(problem.getAttribute("data-error")).toMatch(/decode/);
    const logged = warn.mock.calls.map((call) => String(call[0]));
    expect(logged.some((line) => line.startsWith("[voice] play(): NotSupportedError"))).toBe(true);
    expect(logged.some((line) => line.startsWith("[voice] decode"))).toBe(true);
    expect(screen.getByTestId("voice-bubble")).toHaveAttribute("data-state", "idle");
  });

  it("saves one this device has no player for through the save dialog, not the link the desktop WebView cancels", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const saveFile = vi.spyOn(servicesPlatform!, "saveFile").mockResolvedValue(true);
    audio.canPlay = () => "";
    decoder.decodes = false;
    const message = voice({}, "audio/mp4");
    show(message);
    await clickPlay();
    const save = screen.getByTestId("voice-save");
    // The click's own download is stopped: on Linux Desktop it is cancelled without a word.
    expect(fireEvent.click(save)).toBe(false);
    await waitFor(() => expect(saveFile).toHaveBeenCalledWith(message.file!.id, voiceDownloadName("audio/mp4", message.timestamp)));
  });

  it("saves one under the name Ghostly makes for it, never the name the sender gave it", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const saveFile = vi.spyOn(servicesPlatform!, "saveFile").mockResolvedValue(true);
    audio.canPlay = () => "";
    decoder.decodes = false;
    const message = voice({}, "audio/webm");
    message.file = { ...message.file!, name: "Setup.exe" };
    show(message);
    await clickPlay();
    const save = screen.getByTestId("voice-save");
    const name = voiceDownloadName("audio/webm", message.timestamp);
    expect(name).toMatch(/^Ghostly voice .+\.webm$/);
    // The web's fallback link names the same file as the save dialog.
    expect(save).toHaveAttribute("download", name);
    fireEvent.click(save);
    await waitFor(() => expect(saveFile).toHaveBeenCalledWith(message.file!.id, name));
    expect(saveFile).not.toHaveBeenCalledWith(expect.anything(), expect.stringContaining("Setup"));
  });

  it("says why when the save dialog could not write the voice message", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.spyOn(servicesPlatform!, "saveFile").mockRejectedValue(new Error("No space left on device (os error 28)"));
    audio.canPlay = () => "";
    decoder.decodes = false;
    show(voice({}, "audio/mp4"));
    await clickPlay();
    fireEvent.click(screen.getByTestId("voice-save"));
    await waitFor(() => expect(screen.getByTestId("voice-problem")).toHaveTextContent("Couldn't save the file there. Try again and choose another folder. Save"));
  });

  it("does not try the decoder twice: a WAV that fails too is a plain failure", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    audio.refuse = () => refusal("NotSupportedError");
    show(voice());
    await clickPlay();
    expect(decoder.decoded).toHaveLength(1);
    expect(screen.getByTestId("voice-problem")).toHaveTextContent("Could not play this recording.");
    expect(screen.getByTestId("voice-save")).toBeInTheDocument();
  });

  it("reports a recording that breaks off while playing", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    show(voice());
    await clickPlay();
    const player = audio.players[0]!;
    Object.defineProperty(player, "error", { configurable: true, value: { code: 3, message: "PIPELINE_ERROR_DECODE" } });
    act(() => { player.dispatchEvent(new Event("error")); });
    expect(screen.getByTestId("voice-bubble")).toHaveAttribute("data-state", "idle");
    expect(screen.getByTestId("voice-problem")).toHaveTextContent("Could not play this recording.");
  });

  it("stays quiet when the engine only wants a tap (autoplay) or the play was cut short", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    audio.refuse = () => refusal("NotAllowedError");
    show(voice());
    await clickPlay();
    expect(screen.queryByTestId("voice-problem")).not.toBeInTheDocument();
    expect(decoder.decoded).toHaveLength(0);
    expect(screen.getByTestId("voice-bubble")).toHaveAttribute("data-state", "idle");

    audio.refuse = () => refusal("AbortError");
    await clickPlay();
    expect(screen.queryByTestId("voice-problem")).not.toBeInTheDocument();
  });
});

describe("the voice bubble's layout", () => {
  it("keeps everything on two lines inside the bubble: play and waveform, then mic, time and speed", async () => {
    show(voice());
    const bubble = screen.getByTestId("voice-bubble");
    // Sized by the message bubble, not the window.
    expect(bubble.className).toContain("max-w-full");
    expect(bubble.className).not.toMatch(/vw/);
    const meta = within(bubble).getByTestId("voice-meta");
    expect(within(meta).getByTestId("voice-unplayed")).toBeInTheDocument();
    expect(within(meta).getByTestId("voice-time")).toHaveTextContent("0:04");
    // No badge beside the waveform: the row holds the play button and the waveform's column only.
    // The play button sits in the slot its progress ring (or a ↻) shares.
    const row = within(bubble).getByTestId("voice-play").parentElement!.parentElement!;
    expect(row.children).toHaveLength(2);

    await clickPlay();
    expect(within(meta).getByTestId("voice-speed")).toHaveTextContent("1×");
    // As tall as its line, drawn; on a touch screen a tap lands on 44 px of height around it (18 + 2 × 13), and from its
    // start past its end (its 34 px + 12): not back over the play button's own area. The measure is a browser's
    // (e2e/web/phone-touch-targets.spec.ts).
    expect(within(meta).getByTestId("voice-speed")).toHaveClass("touch:before:-inset-y-[13px]", "touch:before:start-0", "touch:before:-end-3");
    expect(row.children).toHaveLength(2);
  });

  it("wraps a long status under its time instead of cutting it with …", () => {
    // On a 375 px phone "Paused by your contact · 0% of 44.8 KB" was cut before its progress (in French before its 0%).
    const message = voice({ sender: "me" });
    const id = message.file!.id;
    fakeEngine.update({ links: [linkView({ id: "link-1" })], transfers: { [id]: { state: "transferring", direction: "out", stage: "paused", pausedBy: "peer", transferred: 0, size: 2048 } } });
    show(message);
    const status = screen.getByTestId("voice-status");
    expect(status).toHaveTextContent("Paused by your contact · 0% of 2.0 KB");
    expect(status).not.toHaveClass("truncate");
    expect(status).toHaveClass("min-w-0", "[overflow-wrap:anywhere]");
    // The time stays whole beside it, and the line grows to hold the wrapped status.
    expect(screen.getByTestId("voice-time")).toHaveClass("shrink-0", "whitespace-nowrap");
    expect(screen.getByTestId("voice-meta")).toHaveClass("min-h-[18px]");
  });

  it("marks the mic until a received one is played; a sent one has a plain mic", async () => {
    show(voice());
    const meta = screen.getByTestId("voice-meta");
    expect(within(meta).getByRole("img", { name: "Voice message, not played yet" })).toHaveAttribute("data-testid", "voice-unplayed");
    await clickPlay();
    endPlayback(audio.players[0]!);
    await flush();
    expect(within(meta).getByRole("img", { name: "Voice message" })).toHaveAttribute("data-testid", "voice-mic");
    expect(within(meta).queryByTestId("voice-speed")).not.toBeInTheDocument();
  });

  it("a sent one never shows the unplayed mark", () => {
    show(voice({ sender: "me", id: "me_b1" }));
    expect(screen.getByTestId("voice-mic")).toBeInTheDocument();
    expect(screen.queryByTestId("voice-unplayed")).not.toBeInTheDocument();
  });
});

describe("a voice message played from the keyboard", () => {
  it("its play button keeps the focus while the recording loads", async () => {
    // A focused button that turns disabled loses the focus to the page in a browser: Space then scrolled the chat.
    let give: (blob: Blob) => void = () => {};
    vi.mocked(servicesPlatform!.getFile).mockImplementation(() => new Promise((resolve) => { give = resolve; }));
    show(voice());
    const button = screen.getByTestId("voice-play");
    button.focus();
    fireEvent.click(button);
    await flush();
    expect(screen.getByTestId("voice-bubble")).toHaveAttribute("data-state", "loading");
    expect(button).toBeEnabled();
    expect(button).toHaveAttribute("aria-disabled", "true");
    // Pressed again meanwhile, it reads nothing more.
    fireEvent.click(button);
    expect(servicesPlatform!.getFile).toHaveBeenCalledTimes(1);
    give(new Blob([recording("chromium.webm")], { type: "audio/webm" }));
    for (let i = 0; i < 4; i++) await flush();
    expect(screen.getByTestId("voice-bubble")).toHaveAttribute("data-state", "playing");
    expect(button).not.toHaveAttribute("aria-disabled");
    expect(button).toHaveFocus();
  });
});

describe("a voice message's position slider", () => {
  it("says where it is in the app's language", () => {
    renderApp(<MessageBubble message={voice()} peerPubKey="peer" />, { language: "pt" });
    expect(screen.getByTestId("voice-waveform")).toHaveAttribute("aria-valuetext", "0:00 de 0:04");
  });
});

describe("a voice message right after a start", () => {
  it("does not play until the engine has put its transfers back, then shows where its own stands", async () => {
    const message = voice();
    const id = message.file!.id;
    fakeEngine.update({ links: [linkView({ id: "link-1" })], transfers: {}, transfersRestored: false });
    show(message);
    // Not known yet whether it is all here: no play, no seeking.
    expect(screen.getByTestId("voice-play")).toBeDisabled();
    expect(screen.getByTestId("voice-waveform")).toHaveAttribute("tabindex", "-1");
    await clickPlay();
    expect(audio.players).toHaveLength(0);
    // Restored: it had stopped arriving, and says so.
    act(() => fakeEngine.update({ transfersRestored: true, transfers: { [id]: { state: "failed", direction: "in", transferred: 1024, size: 2048, error: "Transfer interrupted. Retry when connected." } } }));
    expect(screen.getByTestId("voice-status")).toHaveTextContent("Did not arrive");
    const play = screen.queryByTestId("voice-play");
    if (play) expect(play).toBeDisabled();
  });

  it("one from history plays once the transfers are restored with none for it", async () => {
    fakeEngine.update({ links: [linkView({ id: "link-1" })], transfers: {}, transfersRestored: false });
    show(voice());
    expect(screen.getByTestId("voice-play")).toBeDisabled();
    act(() => fakeEngine.update({ transfersRestored: true }));
    expect(screen.getByTestId("voice-play")).toBeEnabled();
    await clickPlay();
    expect(screen.getByTestId("voice-bubble")).toHaveAttribute("data-state", "playing");
  });
});
