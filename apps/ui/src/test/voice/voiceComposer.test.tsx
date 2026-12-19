import { act, fireEvent, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { VOICE_LIMITS, type VoiceMeta } from "@ghostly/core";
import { MessageInput } from "../../components/MessageInput";
import { chooseDevice } from "../../lib/mediaDevices";
import { MICROPHONE_MESSAGES } from "../../lib/voiceRecorder";
import { renderApp } from "../render";
import { audio, installFakeAudio, installFakeMedia, media, recordableTypes, removeFakeMedia } from "./fakeMedia";

// covers: files.voice.record, settings.media

const onSend = vi.fn<(text: string) => Promise<string | null>>();
const onSendFile = vi.fn<(file: File, voice?: VoiceMeta) => Promise<string | null>>();

function composer(props: Partial<Parameters<typeof MessageInput>[0]> = {}) {
  return renderApp(<MessageInput onSend={onSend} onSendFile={onSendFile} {...props} />);
}

const mic = () => screen.getByTestId("voice-record");
const wait = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms));
const touch = { pointerId: 1, pointerType: "touch", button: 0, clientX: 300, clientY: 500 };
const mouse = { ...touch, pointerType: "mouse" };

async function press(init = touch) {
  fireEvent.pointerDown(mic(), init);
  // The microphone answers.
  await wait(0);
}

beforeEach(() => {
  vi.useFakeTimers();
  installFakeMedia();
  installFakeAudio();
  onSend.mockReset().mockResolvedValue(null);
  onSendFile.mockReset().mockResolvedValue(null);
});

afterEach(() => {
  vi.useRealTimers();
  removeFakeMedia();
  vi.restoreAllMocks();
});

describe("the mic in the composer", () => {
  it("takes the send button's place while there is nothing to send", () => {
    composer();
    expect(mic()).toHaveAccessibleName("Record a voice message");
    expect(screen.queryByRole("button", { name: "Send message" })).not.toBeInTheDocument();

    fireEvent.change(screen.getByPlaceholderText("Message…"), { target: { value: "hi" } });
    expect(screen.getByRole("button", { name: "Send message" })).toBeInTheDocument();
    expect(screen.queryByTestId("voice-record")).not.toBeInTheDocument();
  });

  it("is not offered where nothing can record, nor where files cannot be sent", () => {
    removeFakeMedia();
    composer();
    expect(screen.queryByTestId("voice-record")).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Send message" })).toBeInTheDocument();
  });

  it("is not offered without a way to send files (a group)", () => {
    renderApp(<MessageInput onSend={onSend} />);
    expect(screen.queryByTestId("voice-record")).not.toBeInTheDocument();
  });

  it("says why when a voice message cannot be sent in this chat, without touching the microphone", async () => {
    composer({ fileUnavailable: "Update both peers to send files" });
    await press();
    expect(screen.getByRole("alert")).toHaveTextContent("Update both peers to send files");
    expect(media.getUserMedia).not.toHaveBeenCalled();
    expect(screen.queryByTestId("voice-bar")).not.toBeInTheDocument();
  });
});

describe("hold to record", () => {
  it("records from the microphone chosen in Settings → Audio & video, or the default when none is", async () => {
    chooseDevice("audioinput", { id: "mic-headset", label: "AirPods" });
    composer();
    await press();
    expect(media.getUserMedia).toHaveBeenCalledWith({ audio: expect.objectContaining({ echoCancellation: true, deviceId: { ideal: "mic-headset" } }) });
    fireEvent.pointerUp(mic(), touch);
    await wait(0);

    chooseDevice("audioinput", null);
    await press();
    expect(media.getUserMedia).toHaveBeenLastCalledWith({ audio: expect.objectContaining({ deviceId: undefined }) });
  });

  it("records while held and sends on release: a WebM file with its length and waveform", async () => {
    composer();
    await press();
    const bar = screen.getByTestId("voice-bar");
    expect(bar).toHaveAttribute("data-mode", "hold");
    expect(screen.getByTestId("voice-slide")).toHaveTextContent("Slide to cancel");
    expect(screen.getByTestId("voice-lock-hint")).toBeInTheDocument();
    expect(media.getUserMedia).toHaveBeenCalledWith({ audio: expect.objectContaining({ echoCancellation: true }) });
    expect(media.recorders[0]!.options).toEqual({ mimeType: "audio/webm;codecs=opus", audioBitsPerSecond: VOICE_LIMITS.audioBitsPerSecond });

    await wait(3_000);
    expect(screen.getByTestId("voice-timer")).toHaveTextContent("0:03");
    fireEvent.pointerUp(mic(), touch);
    await wait(0);

    expect(onSendFile).toHaveBeenCalledOnce();
    const [file, voice] = onSendFile.mock.calls[0]!;
    expect(file.type).toBe("audio/webm");
    expect(file.name).toMatch(/^Voice message \d{4}-\d\d-\d\d \d\d\.\d\d\.\d\d\.webm$/);
    expect(voice!.duration).toBeGreaterThanOrEqual(2_900);
    expect(voice!.duration).toBeLessThanOrEqual(3_100);
    expect(voice!.peaks).toHaveLength(VOICE_LIMITS.bars);
    // A steady tone: every bar at full height.
    expect(new Set(voice!.peaks)).toEqual(new Set([255]));
    // The microphone is given back as soon as the recording ends.
    expect(media.released()).toBe(true);
    expect(screen.queryByTestId("voice-bar")).not.toBeInTheDocument();
  });

  it("records AAC in MP4 where that is all the engine has (older WKWebView)", async () => {
    recordableTypes("audio/mp4");
    composer();
    await press();
    await wait(1_000);
    fireEvent.pointerUp(mic(), touch);
    await wait(0);
    const [file] = onSendFile.mock.calls[0]!;
    expect(file.type).toBe("audio/mp4");
    expect(file.name).toMatch(/\.m4a$/);
  });

  it("cancels when the finger slides away sideways and lets go", async () => {
    composer();
    await press();
    await wait(1_000);
    fireEvent.pointerMove(mic(), { ...touch, clientX: 240 });
    expect(screen.getByTestId("voice-bar")).toBeInTheDocument();
    fireEvent.pointerMove(mic(), { ...touch, clientX: 150 });
    fireEvent.pointerUp(mic(), { ...touch, clientX: 150 });
    expect(screen.queryByTestId("voice-bar")).not.toBeInTheDocument();
    await wait(0);
    expect(onSendFile).not.toHaveBeenCalled();
    expect(media.released()).toBe(true);
  });

  it("locks when the finger slides up, and keeps recording after it lets go", async () => {
    composer();
    await press();
    const button = mic();
    fireEvent.pointerMove(button, { ...touch, clientY: 400 });
    // Locked: the same button, now the one that sends.
    expect(button).toHaveAttribute("data-testid", "voice-send");
    fireEvent.pointerUp(button, { ...touch, clientY: 400 });
    await wait(2_000);
    expect(screen.getByTestId("voice-bar")).toHaveAttribute("data-mode", "locked");
    expect(onSendFile).not.toHaveBeenCalled();
    expect(screen.getByTestId("voice-send")).toHaveAccessibleName("Send");
    expect(media.released()).toBe(false);
  });

  it("answers a tap with how it works, and records nothing", async () => {
    composer();
    await press();
    await wait(100);
    fireEvent.pointerUp(mic(), touch);
    await wait(0);
    expect(screen.getByTestId("voice-hint")).toHaveTextContent("Hold to record, release to send");
    expect(onSendFile).not.toHaveBeenCalled();
    expect(media.released()).toBe(true);
    await wait(3_000);
    expect(screen.queryByTestId("voice-hint")).not.toBeInTheDocument();
  });

  it("gives the microphone back when the system takes the gesture", async () => {
    composer();
    await press();
    fireEvent.pointerCancel(mic(), touch);
    expect(screen.queryByTestId("voice-bar")).not.toBeInTheDocument();
    expect(media.released()).toBe(true);
  });
});

// A slide that was meant to cancel went out as ~3 s of silence, and the slide itself showed a block sliding over the field.
describe("slide to cancel", () => {
  it("the mic follows the finger, the hint fades, and past the threshold it turns into the bin: letting go there cancels", async () => {
    const vibrate = vi.fn();
    Object.defineProperty(navigator, "vibrate", { configurable: true, value: vibrate });
    composer();
    await press();
    await wait(1_000);
    fireEvent.pointerMove(mic(), { ...touch, clientX: 250 });
    expect(mic().style.getPropertyValue("--voice-drag")).toBe("-50px");
    expect(screen.getByTestId("voice-slide")).toHaveTextContent("Slide to cancel");
    expect(screen.getByTestId("voice-bar")).not.toHaveAttribute("data-cancel");
    expect(vibrate).not.toHaveBeenCalled();

    fireEvent.pointerMove(mic(), { ...touch, clientX: 150 });
    // Still recording: nothing is thrown away until the finger lets go.
    expect(screen.getByTestId("voice-bar")).toHaveAttribute("data-cancel", "armed");
    expect(screen.getByTestId("voice-slide")).toHaveTextContent("Release to cancel");
    expect(mic()).toHaveAttribute("data-cancel", "armed");
    expect(vibrate).toHaveBeenCalledOnce();
    expect(media.released()).toBe(false);

    fireEvent.pointerUp(mic(), { ...touch, clientX: 150 });
    await wait(0);
    expect(onSendFile).not.toHaveBeenCalled();
    expect(screen.queryByTestId("voice-bar")).not.toBeInTheDocument();
    expect(screen.getByTestId("voice-binned")).toBeInTheDocument();
    expect(vibrate).toHaveBeenCalledTimes(2);
    expect(media.released()).toBe(true);
    Reflect.deleteProperty(navigator, "vibrate");
  });

  it("slid past the threshold and back, letting go sends", async () => {
    composer();
    await press();
    await wait(1_000);
    fireEvent.pointerMove(mic(), { ...touch, clientX: 150 });
    fireEvent.pointerMove(mic(), { ...touch, clientX: 290 });
    expect(screen.getByTestId("voice-bar")).not.toHaveAttribute("data-cancel");
    expect(screen.getByTestId("voice-slide")).toHaveTextContent("Slide to cancel");
    fireEvent.pointerUp(mic(), { ...touch, clientX: 290 });
    await wait(0);
    expect(onSendFile).toHaveBeenCalledOnce();
  });

  it("a quick flick whose last stretch only shows in the release still cancels, never sends", async () => {
    composer();
    await press();
    await wait(1_000);
    fireEvent.pointerMove(mic(), { ...touch, clientX: 260 });
    fireEvent.pointerUp(mic(), { ...touch, clientX: 120 });
    await wait(0);
    expect(onSendFile).not.toHaveBeenCalled();
    expect(screen.queryByTestId("voice-bar")).not.toBeInTheDocument();
    expect(media.released()).toBe(true);
  });

  it("in a right-to-left language the slide goes the other way", async () => {
    composer();
    await press();
    const button = mic();
    button.style.direction = "rtl";
    await wait(1_000);
    fireEvent.pointerMove(button, { ...touch, clientX: 150 });
    expect(screen.getByTestId("voice-bar")).not.toHaveAttribute("data-cancel");
    fireEvent.pointerMove(button, { ...touch, clientX: 450 });
    expect(screen.getByTestId("voice-bar")).toHaveAttribute("data-cancel", "armed");
    expect(button.style.getPropertyValue("--voice-drag")).toMatch(/^\d+px$/);
  });
});

describe("what is not sent", () => {
  it("a hold shorter than half a second is not sent, and says so", async () => {
    composer();
    await press();
    await wait(450);
    fireEvent.pointerUp(mic(), touch);
    await wait(0);
    expect(onSendFile).not.toHaveBeenCalled();
    expect(screen.getByTestId("voice-hint")).toHaveTextContent("Too short. Hold to record, release to send");
    expect(media.released()).toBe(true);
  });

  it("a recording in which the microphone heard nothing at all is not sent, and says so", async () => {
    media.level = 0;
    composer();
    await press();
    await wait(3_000);
    fireEvent.pointerUp(mic(), touch);
    await wait(0);
    expect(onSendFile).not.toHaveBeenCalled();
    expect(screen.getByTestId("voice-hint")).toHaveTextContent("No sound reached the microphone, so nothing was sent");
    expect(media.released()).toBe(true);
  });

  it("a recording whose meter could not listen (an AudioContext left suspended) is still sent", async () => {
    media.level = 0;
    media.contextState = "suspended";
    composer();
    await press();
    await wait(2_000);
    fireEvent.pointerUp(mic(), touch);
    await wait(0);
    expect(onSendFile).toHaveBeenCalledOnce();
  });

  it("a quiet recording is still sent", async () => {
    media.level = 0.001;
    composer();
    await press();
    await wait(2_000);
    fireEvent.pointerUp(mic(), touch);
    await wait(0);
    expect(onSendFile).toHaveBeenCalledOnce();
  });
});

describe("hands-free (locked) recording", () => {
  async function locked() {
    composer();
    await press(mouse);
    fireEvent.pointerUp(mic(), mouse);
    fireEvent.click(screen.getByTestId("voice-send"));
    await wait(0);
    return screen.getByTestId("voice-bar");
  }

  it("starts with a mouse click, and the click itself sends nothing", async () => {
    const bar = await locked();
    expect(bar).toHaveAttribute("data-mode", "locked");
    expect(onSendFile).not.toHaveBeenCalled();
    for (const id of ["voice-delete", "voice-pause", "voice-send"]) expect(screen.getByTestId(id)).toBeInTheDocument();
  });

  it("sends with the send button", async () => {
    await locked();
    await wait(2_000);
    fireEvent.click(screen.getByTestId("voice-send"));
    await wait(0);
    expect(onSendFile).toHaveBeenCalledOnce();
    expect(media.released()).toBe(true);
  });

  it("sends with Enter, once, wherever the focus is", async () => {
    await locked();
    await wait(2_000);
    const send = screen.getByTestId("voice-send");
    expect(send).toHaveFocus();
    fireEvent.keyDown(send, { key: "Enter" });
    await wait(0);
    expect(onSendFile).toHaveBeenCalledOnce();
  });

  it("leaves Enter on the bar's own buttons to them: the bin, Pause and Play send nothing", async () => {
    // Enter on the bin sent the recording the person was throwing away.
    await locked();
    await wait(2_000);
    for (const id of ["voice-delete", "voice-pause"]) {
      const button = screen.getByTestId(id);
      button.focus();
      // Not taken: the browser presses the focused button, as it does for Space.
      expect(fireEvent.keyDown(button, { key: "Enter" })).toBe(true);
    }
    fireEvent.click(screen.getByTestId("voice-pause"));
    const play = screen.getByTestId("voice-preview");
    play.focus();
    expect(fireEvent.keyDown(play, { key: "Enter" })).toBe(true);
    await wait(0);
    expect(onSendFile).not.toHaveBeenCalled();
    expect(screen.getByTestId("voice-bar")).toHaveAttribute("data-phase", "paused");

    // Elsewhere it still sends.
    fireEvent.keyDown(document.body, { key: "Enter" });
    await wait(0);
    expect(onSendFile).toHaveBeenCalledOnce();
  });

  it("still sends with Enter on the button a click left the focus on (Resume)", async () => {
    await locked();
    await wait(2_000);
    const pause = screen.getByTestId("voice-pause");
    fireEvent.click(pause);
    // Resume, with the mouse: the press gives it the focus.
    fireEvent.pointerDown(pause, mouse);
    pause.focus();
    fireEvent.click(pause);
    expect(fireEvent.keyDown(pause, { key: "Enter" })).toBe(false);
    await wait(0);
    expect(onSendFile).toHaveBeenCalledOnce();
  });

  it("leaves Enter to Resume reached with Tab after a click that gave it no focus (Safari, WKWebView, iOS)", async () => {
    // Where a click does not focus a button, no blur ever cleared "pressed by a pointer", and Enter sent.
    await locked();
    await wait(2_000);
    const pause = screen.getByTestId("voice-pause");
    fireEvent.pointerDown(pause, mouse);
    fireEvent.pointerUp(pause, mouse);
    fireEvent.click(pause);
    expect(screen.getByTestId("voice-bar")).toHaveAttribute("data-phase", "paused");
    // Shift+Tab to Resume, then Enter: the browser presses the focused button.
    pause.focus();
    expect(fireEvent.keyDown(pause, { key: "Enter" })).toBe(true);
    await wait(0);
    expect(onSendFile).not.toHaveBeenCalled();

    // The bin, after a click that gave it no focus either, does not send.
    const bin = screen.getByTestId("voice-delete");
    fireEvent.pointerDown(bin, mouse);
    fireEvent.pointerUp(bin, mouse);
    bin.focus();
    expect(fireEvent.keyDown(bin, { key: "Enter" })).toBe(true);
    await wait(0);
    expect(onSendFile).not.toHaveBeenCalled();
  });

  it("leaves Enter and Esc to an input method composing in a field: a candidate picked or dropped sends and deletes nothing", async () => {
    await locked();
    await wait(2_000);
    const search = document.createElement("input");
    document.body.append(search);
    search.focus();
    fireEvent.keyDown(search, { key: "Enter", isComposing: true });
    fireEvent.keyDown(search, { key: "Escape", isComposing: true });
    // WebKit: compositionend first, then the Enter that confirmed the candidate, no longer composing.
    fireEvent.compositionEnd(search, { data: "日本" });
    fireEvent.keyDown(search, { key: "Enter" });
    await wait(0);
    expect(onSendFile).not.toHaveBeenCalled();
    expect(screen.getByTestId("voice-bar")).toBeInTheDocument();
    expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument();
    // The next Enter is the person's.
    await wait(500);
    fireEvent.keyDown(search, { key: "Enter" });
    await wait(0);
    expect(onSendFile).toHaveBeenCalledOnce();
    search.remove();
  });

  it("deletes with Esc or the bin, and gives the microphone back", async () => {
    await locked();
    await wait(1_000);
    fireEvent.keyDown(document.body, { key: "Escape" });
    expect(screen.queryByTestId("voice-bar")).not.toBeInTheDocument();
    expect(media.released()).toBe(true);

    await press(mouse);
    fireEvent.pointerUp(mic(), mouse);
    await wait(500);
    fireEvent.click(screen.getByTestId("voice-delete"));
    await wait(0);
    expect(screen.queryByTestId("voice-bar")).not.toBeInTheDocument();
    expect(media.released()).toBe(true);
    expect(onSendFile).not.toHaveBeenCalled();
  });

  it("keeps recording when an edit fills the field meanwhile, and the contact stops seeing \"recording\" once it is sent", async () => {
    const onTyping = vi.fn();
    const edit = { key: "m1", text: "fixed words", snippet: "fixed words", onSave: vi.fn(async () => null), onClose: vi.fn() };
    const view = composer({ onTyping });
    await press(mouse);
    fireEvent.pointerUp(mic(), mouse);
    fireEvent.click(screen.getByTestId("voice-send"));
    await wait(2_000);
    expect(onTyping).toHaveBeenLastCalledWith(true, "recording");

    view.rerender(<MessageInput onSend={onSend} onSendFile={onSendFile} onTyping={onTyping} edit={edit} />);
    await wait(0);
    expect(screen.getByTestId("voice-bar")).toBeInTheDocument();
    expect(media.released()).toBe(false);

    fireEvent.click(screen.getByTestId("voice-send"));
    await wait(0);
    expect(onSendFile).toHaveBeenCalledOnce();
    expect(onTyping).toHaveBeenLastCalledWith(false, "recording");
    // The edit's words wait in the field, with its Send.
    expect(screen.getByPlaceholderText("Message…")).toHaveValue("fixed words");
  });

  it("tells the contact the recording stopped when the composer goes away mid-recording", async () => {
    const onTyping = vi.fn();
    const view = composer({ onTyping });
    await press(mouse);
    fireEvent.pointerUp(mic(), mouse);
    fireEvent.click(screen.getByTestId("voice-send"));
    await wait(1_000);
    expect(onTyping).toHaveBeenLastCalledWith(true, "recording");
    view.unmount();
    expect(media.released()).toBe(true);
    expect(onTyping).toHaveBeenLastCalledWith(false, "recording");
  });

  it("stops telling the contact \"recording\" while the recording is paused, and tells it again on Resume", async () => {
    const onTyping = vi.fn();
    composer({ onTyping });
    await press(mouse);
    fireEvent.pointerUp(mic(), mouse);
    fireEvent.click(screen.getByTestId("voice-send"));
    await wait(1_000);
    expect(onTyping).toHaveBeenLastCalledWith(true, "recording");

    fireEvent.click(screen.getByRole("button", { name: "Pause" }));
    await wait(0);
    expect(onTyping).toHaveBeenLastCalledWith(false, "recording");
    expect(screen.getByTestId("voice-bar")).toHaveAttribute("data-phase", "paused");

    fireEvent.click(screen.getByRole("button", { name: "Resume" }));
    await wait(0);
    expect(onTyping).toHaveBeenLastCalledWith(true, "recording");
  });

  it("pauses without counting the pause, plays what is recorded so far, and resumes", async () => {
    await locked();
    await wait(2_000);
    fireEvent.click(screen.getByRole("button", { name: "Pause" }));
    expect(screen.getByTestId("voice-bar")).toHaveAttribute("data-phase", "paused");
    expect(media.recorders[0]!.state).toBe("paused");
    expect(screen.getByTestId("voice-preview-wave")).toBeInTheDocument();

    fireEvent.click(screen.getByTestId("voice-preview"));
    await wait(500);
    expect(screen.getByRole("button", { name: "Pause playback" })).toBeInTheDocument();

    await wait(10_000);
    fireEvent.click(screen.getByRole("button", { name: "Resume" }));
    expect(media.recorders[0]!.state).toBe("recording");
    await wait(1_000);
    fireEvent.click(screen.getByTestId("voice-send"));
    await wait(0);
    // One recording throughout: paused and resumed, never restarted.
    expect(media.recorders).toHaveLength(1);
    expect(onSendFile).toHaveBeenCalledOnce();
    const [, voice] = onSendFile.mock.calls[0]!;
    // Two seconds, a pause of ten, one more second.
    expect(voice!.duration).toBeGreaterThanOrEqual(2_900);
    expect(voice!.duration).toBeLessThan(4_000);
  });

  it("plays what is recorded once for a double tap on play, and the one player stops with the preview", async () => {
    const created = vi.spyOn(URL, "createObjectURL");
    const revoked = vi.spyOn(URL, "revokeObjectURL");
    await locked();
    await wait(2_000);
    fireEvent.click(screen.getByRole("button", { name: "Pause" }));
    const previews = () => created.mock.calls.length;
    const before = previews();
    // Two taps before the recording so far is ready.
    fireEvent.click(screen.getByTestId("voice-preview"));
    fireEvent.click(screen.getByTestId("voice-preview"));
    await wait(500);
    expect(previews() - before).toBe(1);
    expect(audio.players).toHaveLength(1);

    fireEvent.click(screen.getByRole("button", { name: "Resume" }));
    expect(audio.players.every((player) => player.paused)).toBe(true);
    expect(revoked).toHaveBeenCalledWith(created.mock.results[created.mock.results.length - 1]!.value);
  });

  it("moves the preview's waveform with the sound a few times a second rather than every frame", async () => {
    await locked();
    await wait(4_000);
    fireEvent.click(screen.getByRole("button", { name: "Pause" }));
    fireEvent.click(screen.getByTestId("voice-preview"));
    await wait(0);
    const player = audio.players[0]!;
    const wave = screen.getByTestId("voice-preview-wave");
    const writes = vi.spyOn(wave.style, "setProperty");
    for (let ms = 0; ms < 2_000; ms += 16) {
      player.currentTime = ms / 1000;
      await wait(16);
    }
    const progress = writes.mock.calls.filter(([name]) => name === "--voice-progress");
    // Each write is a style recalc of the page: 60 a second was about 90 ms of main thread per second.
    expect(progress.length).toBeLessThanOrEqual(10);
    expect(progress.length).toBeGreaterThanOrEqual(6);
    expect(Number(wave.style.getPropertyValue("--voice-progress"))).toBeCloseTo(0.5, 1);

    // Paused, it stops following.
    fireEvent.click(screen.getByRole("button", { name: "Pause playback" }));
    writes.mockClear();
    await wait(2_000);
    expect(writes.mock.calls.filter(([name]) => name === "--voice-progress")).toHaveLength(0);
  });

  it("does not start the preview once Send was pressed while it was getting ready", async () => {
    await locked();
    await wait(2_000);
    fireEvent.click(screen.getByRole("button", { name: "Pause" }));
    fireEvent.click(screen.getByTestId("voice-preview"));
    fireEvent.click(screen.getByTestId("voice-send"));
    await wait(500);
    expect(onSendFile).toHaveBeenCalledOnce();
    expect(audio.players.filter((player) => !player.paused)).toHaveLength(0);
  });

  it("tells a screen reader it records in the app's language", async () => {
    renderApp(<MessageInput onSend={onSend} onSendFile={onSendFile} />, { language: "pt" });
    await press();
    expect(document.querySelector(".sr-only[aria-live='polite']")).toHaveTextContent("Gravando");
  });

  // A name on a plain span is no name: screen readers read the bare "0:03", recording or paused.
  it("reads its clock to a screen reader as how long is recorded, recording and paused", async () => {
    await locked();
    await wait(3_000);
    const bar = screen.getByTestId("voice-bar");
    expect(within(bar).getByText("Recorded 0:03")).toHaveClass("sr-only");
    expect(screen.getByTestId("voice-timer")).toHaveAttribute("aria-hidden", "true");
    expect(bar.querySelector("span[aria-label]:not([role])")).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "Pause" }));
    expect(within(bar).getByText("Recorded 0:03")).toHaveClass("sr-only");
    expect(screen.getByTestId("voice-timer")).toHaveAttribute("aria-hidden", "true");
  });

  it("starts from the keyboard, since there is nothing to hold", async () => {
    composer();
    // A key press on a button is a click with no pointer before it.
    fireEvent.click(mic());
    await wait(1_000);
    expect(screen.getByTestId("voice-bar")).toHaveAttribute("data-mode", "locked");
    fireEvent.keyDown(document.body, { key: "Enter" });
    await wait(0);
    expect(onSendFile).toHaveBeenCalledOnce();
  });

  it(`stops at ${VOICE_LIMITS.maxDurationMs / 60_000} minutes and sends what it has`, async () => {
    await locked();
    await wait(VOICE_LIMITS.maxDurationMs + 200);
    expect(onSendFile).toHaveBeenCalledOnce();
    const [, voice] = onSendFile.mock.calls[0]!;
    expect(voice!.duration).toBeLessThanOrEqual(VOICE_LIMITS.maxDurationMs);
    expect(voice!.duration).toBeGreaterThan(VOICE_LIMITS.maxDurationMs - 1_000);
    expect(media.released()).toBe(true);
  });
});

/** A real mouse click on the send button: press, let go, then the click the engine adds. */
async function clickSend() {
  const button = screen.getByTestId("voice-send");
  fireEvent.pointerDown(button, mouse);
  fireEvent.pointerUp(button, mouse);
  fireEvent.click(button);
  await wait(0);
}

describe("one press sends (Miguel: \"I have to click send twice\")", () => {
  it("click locks, then one click sends exactly one message", async () => {
    composer();
    await press(mouse);
    fireEvent.pointerUp(mic(), mouse);
    fireEvent.click(screen.getByTestId("voice-send"));
    await wait(2_000);
    expect(onSendFile).not.toHaveBeenCalled();
    await clickSend();
    expect(onSendFile).toHaveBeenCalledOnce();
    expect(screen.queryByTestId("voice-bar")).not.toBeInTheDocument();
    expect(mic()).toHaveAccessibleName("Record a voice message");
  });

  it("a slide-up lock whose click never comes does not swallow the first click on send", async () => {
    composer();
    await press(mouse);
    const button = mic();
    fireEvent.pointerMove(button, { ...mouse, clientY: 400 });
    // Let go far above the button: no click follows the gesture.
    fireEvent.pointerUp(button, { ...mouse, clientY: 400 });
    await wait(2_000);
    await clickSend();
    expect(onSendFile).toHaveBeenCalledOnce();
  });

  it("Space sends after a slide-up lock too", async () => {
    composer();
    await press(mouse);
    const button = mic();
    fireEvent.pointerMove(button, { ...mouse, clientY: 400 });
    fireEvent.pointerUp(button, { ...mouse, clientY: 400 });
    await wait(2_000);
    const send = screen.getByTestId("voice-send");
    // A key press on a button: keydown, then the click, with no pointer.
    fireEvent.keyDown(send, { key: " " });
    fireEvent.click(send);
    await wait(0);
    expect(onSendFile).toHaveBeenCalledOnce();
  });

  it("sends as the press ends even if the click is lost, and never twice", async () => {
    composer();
    await press(mouse);
    fireEvent.pointerUp(mic(), mouse);
    fireEvent.click(screen.getByTestId("voice-send"));
    await wait(2_000);
    const send = screen.getByTestId("voice-send");
    fireEvent.pointerDown(send, mouse);
    fireEvent.pointerUp(send, mouse);
    // A second, impatient click while the first is being sent.
    fireEvent.click(send);
    fireEvent.pointerDown(send, mouse);
    fireEvent.pointerUp(send, mouse);
    fireEvent.click(send);
    await wait(0);
    expect(onSendFile).toHaveBeenCalledOnce();
    // Nothing was started by the extra click either.
    expect(screen.queryByTestId("voice-bar")).not.toBeInTheDocument();
  });

  it("a press that leaves the send button and comes back later sends nothing; the next click does", async () => {
    composer();
    fireEvent.click(mic());
    await wait(2_000);
    const send = screen.getByTestId("voice-send");
    fireEvent.pointerDown(send, mouse);
    fireEvent.pointerLeave(send, mouse);
    fireEvent.pointerUp(send, mouse);
    await wait(0);
    expect(onSendFile).not.toHaveBeenCalled();
    expect(screen.getByTestId("voice-bar")).toHaveAttribute("data-mode", "locked");
    await clickSend();
    expect(onSendFile).toHaveBeenCalledOnce();
  });

  it("a slow click while the microphone is still waking up records hands-free instead of throwing it away", async () => {
    let answer!: () => void;
    const ready = new Promise<void>((resolve) => { answer = resolve; });
    const real = media.getUserMedia.getMockImplementation()!;
    media.getUserMedia.mockImplementation(async (constraints) => { await ready; return real(constraints); });
    composer();
    const button = mic();
    fireEvent.pointerDown(button, mouse);
    await wait(350);
    fireEvent.pointerUp(button, mouse);
    fireEvent.click(button);
    expect(screen.getByTestId("voice-bar")).toHaveAttribute("data-mode", "locked");
    answer();
    await wait(2_000);
    expect(screen.getByTestId("voice-bar")).toHaveAttribute("data-phase", "recording");
    await clickSend();
    expect(onSendFile).toHaveBeenCalledOnce();
  });

  it("a send pressed before the microphone answers is kept, not a silent discard", async () => {
    let answer!: () => void;
    const ready = new Promise<void>((resolve) => { answer = resolve; });
    const real = media.getUserMedia.getMockImplementation()!;
    media.getUserMedia.mockImplementation(async (constraints) => { await ready; return real(constraints); });
    composer();
    fireEvent.click(mic());
    await wait(0);
    await clickSend();
    expect(screen.getByTestId("voice-send")).toHaveAttribute("aria-busy", "true");
    answer();
    await wait(0);
    // Nothing had been recorded yet: it says so rather than vanishing.
    expect(screen.getByTestId("voice-hint")).toHaveTextContent("Too short to send");
    expect(screen.queryByTestId("voice-bar")).not.toBeInTheDocument();
    expect(media.released()).toBe(true);
  });

  it("a held mouse still sends on release, once", async () => {
    composer();
    await press(mouse);
    await wait(2_000);
    fireEvent.pointerUp(mic(), mouse);
    fireEvent.click(mic());
    await wait(0);
    expect(onSendFile).toHaveBeenCalledOnce();
    expect(screen.queryByTestId("voice-bar")).not.toBeInTheDocument();
  });
});

describe("what each state shows", () => {
  it("hold: the lock handle opens, and shuts as the finger nears it", async () => {
    composer();
    await press();
    const hint = screen.getByTestId("voice-lock-hint");
    expect(hint).toHaveAttribute("data-near", "false");
    fireEvent.pointerMove(mic(), { ...touch, clientY: 450 });
    expect(hint).toHaveAttribute("data-near", "true");
  });

  it("locked: the mic is the send button at once, with Discard and Pause beside it, each with a tooltip", async () => {
    composer();
    fireEvent.click(mic());
    const send = screen.getByTestId("voice-send");
    expect(send).toHaveAccessibleName("Send");
    expect(send).toHaveAttribute("title", "Send");
    await wait(1_000);
    for (const name of ["Discard", "Pause", "Send"]) expect(screen.getByRole("button", { name })).toHaveAttribute("title", name);
    fireEvent.click(screen.getByRole("button", { name: "Pause" }));
    for (const name of ["Discard", "Play", "Resume", "Send"]) expect(screen.getByRole("button", { name })).toHaveAttribute("title", name);
  });

  it("a slide to cancel ends in the bin, which then goes", async () => {
    composer();
    await press();
    await wait(1_000);
    fireEvent.pointerMove(mic(), { ...touch, clientX: 150 });
    fireEvent.pointerUp(mic(), { ...touch, clientX: 150 });
    expect(screen.getByTestId("voice-binned")).toBeInTheDocument();
    await wait(1_000);
    expect(screen.queryByTestId("voice-binned")).not.toBeInTheDocument();
  });
});

// In a right-to-left language the composer is mirrored (Send at the left): an arrow still pointing right pointed back
// into the screen's edge. Send points where the message goes, the way the app's Back arrows and chevrons mirror.
describe("Send's arrow in a right-to-left language", () => {
  const mirrored = (button: HTMLElement) => button.querySelector("svg")?.classList.contains("rtl:-scale-x-100");

  it("the composer's Send and the voice bar's Send are mirrored; the mic is not", async () => {
    composer();
    expect(mirrored(mic())).toBe(false);
    fireEvent.click(mic());
    await wait(0);
    expect(mirrored(screen.getByTestId("voice-send"))).toBe(true);
    fireEvent.keyDown(document.body, { key: "Escape" });

    fireEvent.change(screen.getByPlaceholderText("Message…"), { target: { value: "hi" } });
    expect(mirrored(screen.getByRole("button", { name: "Send message" }))).toBe(true);
  });
});

describe("Esc", () => {
  async function lockedFor(ms: number) {
    composer();
    fireEvent.click(mic());
    await wait(ms);
  }

  it("discards a short recording at once", async () => {
    await lockedFor(2_000);
    fireEvent.keyDown(document.body, { key: "Escape" });
    expect(screen.queryByTestId("voice-bar")).not.toBeInTheDocument();
    expect(media.released()).toBe(true);
  });

  it("asks first after a few seconds, paused meanwhile; Keep (or Esc again) carries on recording", async () => {
    await lockedFor(4_000);
    fireEvent.keyDown(document.body, { key: "Escape" });
    const dialog = screen.getByRole("alertdialog", { name: "Discard voice message?" });
    expect(dialog).toBeInTheDocument();
    expect(media.recorders[0]!.state).toBe("paused");
    expect(screen.getByTestId("voice-confirm-keep")).toHaveFocus();
    // Enter does not send from behind the question.
    fireEvent.keyDown(document.body, { key: "Enter" });
    expect(onSendFile).not.toHaveBeenCalled();

    fireEvent.keyDown(document.body, { key: "Escape" });
    expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument();
    expect(media.recorders[0]!.state).toBe("recording");

    fireEvent.keyDown(document.body, { key: "Escape" });
    fireEvent.click(screen.getByTestId("voice-confirm-keep"));
    expect(media.recorders[0]!.state).toBe("recording");
    await wait(1_000);
    await clickSend();
    expect(onSendFile).toHaveBeenCalledOnce();
    expect(media.recorders).toHaveLength(1);
  });

  it("Discard in the question throws it away", async () => {
    await lockedFor(4_000);
    fireEvent.keyDown(document.body, { key: "Escape" });
    fireEvent.click(screen.getByTestId("voice-confirm-discard"));
    expect(screen.queryByTestId("voice-bar")).not.toBeInTheDocument();
    expect(media.released()).toBe(true);
    expect(onSendFile).not.toHaveBeenCalled();
  });

  it("gives the focus to the mic when the bar closes under it, not to the page", async () => {
    // The bin, Esc from Pause and the question's Discard each removed the focused button: the focus fell to <body>.
    await lockedFor(1_000);
    screen.getByTestId("voice-delete").focus();
    fireEvent.click(screen.getByTestId("voice-delete"));
    expect(screen.queryByTestId("voice-bar")).not.toBeInTheDocument();
    expect(mic()).toHaveFocus();

    fireEvent.click(mic());
    await wait(1_000);
    screen.getByTestId("voice-pause").focus();
    fireEvent.keyDown(screen.getByTestId("voice-pause"), { key: "Escape" });
    expect(screen.queryByTestId("voice-bar")).not.toBeInTheDocument();
    expect(mic()).toHaveFocus();

    fireEvent.click(mic());
    await wait(4_000);
    fireEvent.keyDown(document.body, { key: "Escape" });
    screen.getByTestId("voice-confirm-discard").focus();
    fireEvent.click(screen.getByTestId("voice-confirm-discard"));
    expect(screen.queryByTestId("voice-bar")).not.toBeInTheDocument();
    expect(mic()).toHaveFocus();
    expect(onSendFile).not.toHaveBeenCalled();
  });

  it("gives the focus to the send button when Enter sends from Resume, which turns disabled", async () => {
    await lockedFor(2_000);
    const pause = screen.getByTestId("voice-pause");
    fireEvent.click(pause);
    fireEvent.pointerDown(pause, mouse);
    pause.focus();
    fireEvent.click(pause);
    fireEvent.keyDown(pause, { key: "Enter" });
    expect(screen.getByTestId("voice-send")).toHaveFocus();
    await wait(0);
    expect(onSendFile).toHaveBeenCalledOnce();
    expect(mic()).toHaveFocus();
  });

  it("stays paused after Keep when it was paused before", async () => {
    await lockedFor(4_000);
    fireEvent.click(screen.getByRole("button", { name: "Pause" }));
    fireEvent.keyDown(document.body, { key: "Escape" });
    fireEvent.click(screen.getByTestId("voice-confirm-keep"));
    expect(media.recorders[0]!.state).toBe("paused");
    expect(screen.getByRole("button", { name: "Resume" })).toBeInTheDocument();
  });
});

describe("the microphone refused", () => {
  it("explains how to allow it", async () => {
    media.deny();
    composer();
    await press();
    expect(screen.getByRole("alert")).toHaveTextContent(MICROPHONE_MESSAGES.denied);
    expect(screen.queryByTestId("voice-bar")).not.toBeInTheDocument();
  });

  it("says when there is no microphone to use", async () => {
    media.deny("NotFoundError");
    composer();
    await press();
    expect(screen.getByRole("alert")).toHaveTextContent(MICROPHONE_MESSAGES.unavailable);
  });

  it("gives the microphone back if it answers after the finger has already let go", async () => {
    let answer!: (stream: MediaStream) => void;
    media.getUserMedia.mockImplementation(() => new Promise((resolve) => { answer = resolve; }));
    composer();
    fireEvent.pointerDown(mic(), touch);
    await wait(500);
    fireEvent.pointerUp(mic(), touch);
    await wait(0);
    const track = { readyState: "live", stop: vi.fn() };
    answer({ getTracks: () => [track] } as unknown as MediaStream);
    await wait(0);
    expect(track.stop).toHaveBeenCalled();
    expect(onSendFile).not.toHaveBeenCalled();
  });
});
