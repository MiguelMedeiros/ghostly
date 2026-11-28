import { act, fireEvent, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NO_ROOM_TO_PLAY } from "@ghostly/browser/shared/fileBytes";
import { AudioBubble } from "../../components/audio/AudioBubble";
import { MessageBubble } from "../../components/MessageBubble";
import { VoiceBubble } from "../../components/voice/VoiceBubble";
import { servicesPlatform, type FileTransferState } from "../../lib/platform";
import type { ChatFile, ChatMessage } from "../../lib/types";
import { fakeEngine, linkView } from "../fakeEngine";
import { renderApp } from "../render";

// covers: files.audio.play, files.voice.media-session, backup.light

const MB = 1024 ** 2;
let n = 0;
const last = <T,>(list: T[]): T | undefined => list[list.length - 1];

const song = (patch: Partial<ChatFile> = {}): ChatFile => ({ id: `chat1-in-song${++n}`, name: "Ghost Town.mp3", size: 4.2 * MB, mime: "audio/mpeg", ...patch });

function show(file: ChatFile, transfer: FileTransferState | null = null, sender: "me" | "peer" = "peer") {
  fakeEngine.update({ links: [linkView({ id: "chat1" })], transfers: transfer ? { [file.id]: transfer } : {} });
  return renderApp(<AudioBubble file={file} sender={sender} peerName="Ana" />);
}

const flush = () => act(() => new Promise<void>((resolve) => setTimeout(resolve, 0)));
/** The element reports what a real one would once it has read the file's header. */
function loaded(duration: number) {
  const audio = screen.getByTestId("audio-element") as HTMLAudioElement;
  Object.defineProperty(audio, "duration", { configurable: true, value: duration });
  fireEvent.loadedMetadata(audio);
  return audio;
}

let canPlay: (type: string) => CanPlayTypeResult;
let play: ReturnType<typeof vi.fn>;
let pause: ReturnType<typeof vi.fn>;
let getFile: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  canPlay = () => "maybe";
  vi.spyOn(HTMLMediaElement.prototype, "canPlayType").mockImplementation((type: string) => canPlay(type));
  play = vi.fn(function (this: HTMLMediaElement) { this.dispatchEvent(new Event("play")); return Promise.resolve(); });
  pause = vi.fn(function (this: HTMLMediaElement) { this.dispatchEvent(new Event("pause")); });
  vi.spyOn(HTMLMediaElement.prototype, "play").mockImplementation(play as unknown as () => Promise<void>);
  vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(pause as unknown as () => void);
  getFile = vi.spyOn(servicesPlatform!, "getFile").mockResolvedValue(new Blob(["mp3"], { type: "audio/mpeg" }));
  fakeEngine.on("fileAction", () => undefined);
  try { localStorage.removeItem("ghostly-voice-rate"); } catch { /* none */ }
});

afterEach(() => vi.restoreAllMocks());

describe("an audio file in the chat", () => {
  it("playing, it shows on the lock screen and the system's buttons pause it; it lets go when it ends", async () => {
    const handlers = new Map<string, ((details: { seekTime?: number }) => void) | null>();
    const session = { metadata: null as unknown, playbackState: "none", setActionHandler: (action: string, handler: ((details: { seekTime?: number }) => void) | null) => { handlers.set(action, handler); }, setPositionState: vi.fn() };
    Object.defineProperty(navigator, "mediaSession", { configurable: true, value: session });
    vi.stubGlobal("MediaMetadata", class { constructor(public init: object) {} });
    try {
      show(song());
      fireEvent.click(screen.getByTestId("audio-play"));
      await flush();
      expect(session.metadata).toMatchObject({ init: { title: "Audio", artist: "Ghostly" } });
      expect(session.playbackState).toBe("playing");
      const audio = loaded(10);
      act(() => handlers.get("pause")!({}));
      expect(pause).toHaveBeenCalled();
      expect(session.playbackState).toBe("paused");
      fireEvent.ended(audio);
      expect(session.playbackState).toBe("none");
      expect(handlers.get("play")).toBeNull();
    } finally {
      Reflect.deleteProperty(navigator, "mediaSession");
      vi.unstubAllGlobals();
    }
  });

  it("names neither the file nor who sent it to the system's media controls, in the app's language", async () => {
    const session = { metadata: null as unknown, playbackState: "none", setActionHandler: vi.fn(), setPositionState: vi.fn() };
    Object.defineProperty(navigator, "mediaSession", { configurable: true, value: session });
    vi.stubGlobal("MediaMetadata", class { constructor(public init: object) {} });
    try {
      fakeEngine.update({ links: [linkView({ id: "chat1" })], transfers: {} });
      renderApp(<AudioBubble file={song()} sender="me" peerName="Ana" />, { language: "pt" });
      fireEvent.click(screen.getByTestId("audio-play"));
      await flush();
      expect(session.metadata).toMatchObject({ init: { title: "Áudio", artist: "Ghostly" } });
    } finally {
      Reflect.deleteProperty(navigator, "mediaSession");
      vi.unstubAllGlobals();
    }
  });

  it("is routed to the audio bubble by its type; a voice message keeps its own; MIDI stays a file", () => {
    const message = (file: ChatFile): ChatMessage => ({ id: `peer_${file.id}`, text: `📎 ${file.name}`, sender: "peer", timestamp: 1_700_000_000_000, file });
    fakeEngine.update({ links: [linkView({ id: "chat1" })], transfers: {} });
    const a = renderApp(<MessageBubble message={message(song())} peerPubKey="peer" />);
    expect(screen.getByTestId("audio-bubble")).toBeInTheDocument();
    a.unmount();
    const b = renderApp(<MessageBubble message={message(song({ name: "Voice message.webm", mime: "audio/webm", voice: { duration: 3000, peaks: [1, 2, 3] } }))} peerPubKey="peer" />);
    expect(screen.getByTestId("voice-bubble")).toBeInTheDocument();
    expect(screen.queryByTestId("audio-bubble")).toBeNull();
    b.unmount();
    renderApp(<MessageBubble message={message(song({ name: "tune.mid", mime: "audio/midi" }))} peerPubKey="peer" />);
    expect(screen.getByTestId("file-bubble")).toBeInTheDocument();
  });

  it("shows its name, a play button and its size before it plays, having read nothing", () => {
    show(song());
    expect(screen.getByTestId("audio-name")).toHaveTextContent("Ghost Town.mp3");
    expect(screen.getByRole("button", { name: "Play audio" })).toBeEnabled();
    expect(screen.getByTestId("audio-time")).toHaveTextContent("4.2 MB");
    expect(screen.getByTestId("audio-seek")).toBeDisabled();
    expect(screen.queryByTestId("audio-speed")).toBeNull();
    expect(getFile).not.toHaveBeenCalled();
  });

  it("a name in the other direction than the app's starts at its start", () => {
    // A <bdi> inside the truncating line took the line's (the page's) direction for the cut: "…g about the release plan.wav".
    show(song({ name: "تسجيل اجتماع الفريق الأسبوعي.wav" }));
    const name = screen.getByTestId("audio-name");
    expect(name).toHaveAttribute("dir", "auto");
  });

  it("plays from its bytes; the seek bar moves it; the time reads position of length", async () => {
    show(song());
    fireEvent.click(screen.getByTestId("audio-play"));
    await flush();
    const audio = loaded(225);
    expect(audio.getAttribute("src")).toMatch(/^blob:/);
    expect(play).toHaveBeenCalled();
    expect(screen.getByTestId("audio-bubble")).toHaveAttribute("data-state", "playing");
    expect(screen.getByRole("button", { name: "Pause audio" })).toBeInTheDocument();
    expect(screen.getByTestId("audio-time")).toHaveTextContent("0:00 / 3:45");
    fireEvent.change(screen.getByTestId("audio-seek"), { target: { value: "90" } });
    expect(audio.currentTime).toBe(90);
    expect(screen.getByTestId("audio-time")).toHaveTextContent("1:30 / 3:45");
    fireEvent.click(screen.getByTestId("audio-play"));
    expect(pause).toHaveBeenCalled();
    expect(screen.getByTestId("audio-bubble")).toHaveAttribute("data-state", "paused");
  });

  it("from the keyboard, its play button keeps the focus while the file loads", async () => {
    // A focused button that turns disabled loses the focus to the page in a browser: Space then scrolled the chat.
    let give: (blob: Blob) => void = () => {};
    getFile.mockImplementation(() => new Promise((resolve) => { give = resolve; }));
    show(song());
    const button = screen.getByTestId("audio-play");
    button.focus();
    fireEvent.click(button);
    await flush();
    expect(screen.getByTestId("audio-bubble")).toHaveAttribute("data-state", "loading");
    expect(button).toBeEnabled();
    expect(button).toHaveAttribute("aria-disabled", "true");
    fireEvent.click(button);
    expect(getFile).toHaveBeenCalledTimes(1);
    give(new Blob(["mp3"], { type: "audio/mpeg" }));
    await flush();
    expect(screen.getByTestId("audio-bubble")).toHaveAttribute("data-state", "playing");
    expect(button).not.toHaveAttribute("aria-disabled");
    expect(button).toHaveFocus();
  });

  it("its seek bar says where it is in the app's language", async () => {
    fakeEngine.update({ links: [linkView({ id: "chat1" })], transfers: {} });
    renderApp(<AudioBubble file={song()} sender="peer" peerName="Ana" />, { language: "pt" });
    fireEvent.click(screen.getByTestId("audio-play"));
    await flush();
    loaded(225);
    expect(screen.getByTestId("audio-seek")).toHaveAttribute("aria-valuetext", "0:00 de 3:45");
  });

  it("has the speed voice messages share: the pill turns it, for voice messages too", async () => {
    show(song());
    fireEvent.click(screen.getByTestId("audio-play"));
    await flush();
    const audio = loaded(60);
    const speed = screen.getByTestId("voice-speed");
    expect(speed).toHaveAttribute("data-rate", "1");
    fireEvent.click(speed);
    expect(screen.getByTestId("voice-speed")).toHaveAttribute("data-rate", "1.5");
    expect(audio.playbackRate).toBe(1.5);
    expect(localStorage.getItem("ghostly-voice-rate")).toBe("1.5");
  });

  it("one plays at a time: a voice message starting stops it, and it lets go of its bytes", async () => {
    const revoke = vi.spyOn(URL, "revokeObjectURL");
    fakeEngine.update({ links: [linkView({ id: "chat1" })], transfers: {} });
    const voice: ChatFile & { voice: { duration: number; peaks: number[] } } = { id: "chat1-in-voice1", name: "Voice message.webm", size: 900, mime: "audio/webm", voice: { duration: 3000, peaks: [1, 2, 3] } };
    renderApp(<><AudioBubble file={song()} sender="peer" /><VoiceBubble file={voice} sender="peer" timestamp={1_700_000_000_000} /></>);
    fireEvent.click(screen.getByTestId("audio-play"));
    await flush();
    const url = screen.getByTestId("audio-element").getAttribute("src");
    fireEvent.click(screen.getByTestId("voice-play"));
    await flush();
    expect(screen.queryByTestId("audio-element")).toBeNull();
    expect(revoke).toHaveBeenCalledWith(url);
  });

  it("a type this device does not play offers Download instead", async () => {
    canPlay = (type) => (type === "audio/flac" ? "" : "maybe");
    const saveFile = vi.spyOn(servicesPlatform!, "saveFile").mockResolvedValue(true);
    const file = song({ name: "live.flac", mime: "audio/flac" });
    show(file);
    expect(screen.getByTestId("audio-play")).toBeDisabled();
    expect(screen.getByTestId("audio-problem")).toHaveTextContent("This device can't play this audio (FLAC). Download it to listen.");
    fireEvent.click(screen.getByTestId("audio-download"));
    await waitFor(() => expect(saveFile).toHaveBeenCalledWith(file.id, "live.flac"));
  });

  it("on a phone its seek bar and the Download after \"can't play\" take taps on 44 px, not 12 and 16, and the bubble keeps its height", () => {
    // happy-dom lays nothing out: these pin the classes; e2e/web/phone-touch-targets.spec.ts measures them in Chromium.
    canPlay = (type) => (type === "audio/flac" ? "" : "maybe");
    show(song({ name: "live.flac", mime: "audio/flac" }));
    // 44 px tall under a thumb (a phone, or a touch screen of any width, as `tap-target`), 16 of them in the column as
    // before (12 + 2 × 2).
    expect(screen.getByTestId("audio-seek")).toHaveClass("h-3", "my-0.5", "touch:h-[44px]", "touch:-my-3.5");
    expect(screen.getByTestId("audio-seek").className).not.toMatch(/max-md:/);
    // 44 × 44 around the word, whatever the language's word for it, and the sentence's line as it was.
    expect(screen.getByTestId("audio-download")).toHaveClass("tap-target");
    expect(screen.getByTestId("audio-download").className).not.toMatch(/min-h/);
  });

  it("a Download the system refuses (Desktop) says so behind the ⓘ in the language, not in the system's English", async () => {
    canPlay = (type) => (type === "audio/flac" ? "" : "maybe");
    vi.spyOn(servicesPlatform!, "saveFile").mockRejectedValue(new Error("No space left on device (os error 28)"));
    fakeEngine.update({ links: [linkView({ id: "chat1" })], transfers: {} });
    renderApp(<AudioBubble file={song({ name: "live.flac", mime: "audio/flac" })} sender="peer" peerName="Ana" />, { language: "fr" });
    fireEvent.click(screen.getByTestId("audio-download"));
    fireEvent.click(await screen.findByTestId("audio-why"));
    expect(screen.getByTestId("audio-why-text")).toHaveTextContent(/^Impossible d'enregistrer le fichier à cet endroit\. Réessayez et choisissez un autre dossier\.$/);
  });

  it("refused by the player once started, it says so and offers Download", async () => {
    play.mockImplementationOnce(() => Promise.reject(new DOMException("no decoder", "NotSupportedError")));
    show(song());
    fireEvent.click(screen.getByTestId("audio-play"));
    await flush();
    await flush();
    expect(screen.queryByTestId("audio-element")).toBeNull();
    expect(screen.getByTestId("audio-problem")).toHaveTextContent("(MP3)");
    expect(screen.getByTestId("audio-download")).toBeInTheDocument();
  });

  // covers: files.video.stream
  it("on Desktop it plays from the platform's stream, even a large one, and lets go of it", async () => {
    getFile.mockResolvedValue(null);
    const release = vi.fn();
    const streamFile = vi.spyOn(servicesPlatform!, "streamFile").mockResolvedValue({ url: "ghostly-file://localhost/song-1", release });
    const file = song({ size: 300 * MB });
    show(file);
    fireEvent.click(screen.getByTestId("audio-play"));
    await flush();
    expect(streamFile).toHaveBeenCalledWith(file.id);
    const audio = screen.getByTestId("audio-element") as HTMLAudioElement;
    expect(audio.getAttribute("src")).toBe("ghostly-file://localhost/song-1");
    expect(screen.queryByTestId("audio-problem")).toBeNull();
    fireEvent.ended(audio);
    expect(release).toHaveBeenCalledTimes(1);
  });

  it("gone while its stream is being opened (the chat closed), it lets go of the stream once it comes", async () => {
    getFile.mockResolvedValue(null);
    const release = vi.fn();
    let answer: (source: { url: string; release: () => void }) => void = () => {};
    vi.spyOn(servicesPlatform!, "streamFile").mockImplementation(() => new Promise((resolve) => { answer = resolve; }));
    const view = show(song());
    fireEvent.click(screen.getByTestId("audio-play"));
    await flush();
    view.unmount();
    answer({ url: "ghostly-file://localhost/song-late", release });
    await flush();
    expect(release).toHaveBeenCalledTimes(1);
  });

  it("a stream the player refuses is played again from the file's bytes, once, from where it was", async () => {
    const release = vi.fn();
    vi.spyOn(servicesPlatform!, "streamFile").mockResolvedValue({ url: "ghostly-file://localhost/song-2", release });
    show(song());
    fireEvent.click(screen.getByTestId("audio-play"));
    await flush();
    const streamed = screen.getByTestId("audio-element") as HTMLAudioElement;
    streamed.currentTime = 3;
    fireEvent.error(streamed);
    await flush();
    expect(release).toHaveBeenCalledTimes(1);
    const fromBytes = screen.getByTestId("audio-element") as HTMLAudioElement;
    expect(fromBytes.getAttribute("src")).toMatch(/^blob:/);
    expect(fromBytes.currentTime).toBe(3);
    expect(screen.queryByTestId("audio-problem")).toBeNull();
    // The bytes refused too: nothing more to try.
    fireEvent.error(fromBytes);
    await flush();
    expect(screen.getByTestId("audio-problem")).toHaveTextContent("(MP3)");
  });

  it("a refused stream fires error and rejects its play: it plays from its bytes, with no \"can't play\"", async () => {
    const release = vi.fn();
    vi.spyOn(servicesPlatform!, "streamFile").mockResolvedValue({ url: "ghostly-file://localhost/song-3", release });
    let reject: (error: Error) => void = () => {};
    // As a real element: "play" fires at once, and the promise waits for the source.
    play.mockImplementationOnce(function (this: HTMLMediaElement) { this.dispatchEvent(new Event("play")); return new Promise<void>((_, no) => { reject = no; }); });
    show(song());
    fireEvent.click(screen.getByTestId("audio-play"));
    await flush();
    const streamed = screen.getByTestId("audio-element") as HTMLAudioElement;
    expect(streamed.getAttribute("src")).toBe("ghostly-file://localhost/song-3");
    // The element's source failed: it fires error, and its pending play() is rejected too.
    fireEvent.error(streamed);
    await act(async () => reject(new DOMException("unsupported source", "NotSupportedError")));
    await flush();
    await flush();
    expect(release).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId("audio-element").getAttribute("src")).toMatch(/^blob:/);
    expect(screen.queryByTestId("audio-problem")).toBeNull();
    expect(screen.getByTestId("audio-play")).toBeEnabled();
  });

  it("too large to hand out here, and nothing streams it: Download to listen", async () => {
    getFile.mockResolvedValue(null);
    vi.spyOn(servicesPlatform!, "streamFile").mockResolvedValue(null);
    vi.spyOn(servicesPlatform!, "saveFile").mockResolvedValue(true);
    show(song());
    fireEvent.click(screen.getByTestId("audio-play"));
    await flush();
    expect(screen.getByTestId("audio-problem")).toHaveTextContent("Too large to play here. Download it to listen.");
  });

  it("no room on the disk for the player's copy of it: it is saved instead of played", async () => {
    vi.spyOn(servicesPlatform!, "streamFile").mockRejectedValue(new Error(NO_ROOM_TO_PLAY));
    const saveFile = vi.spyOn(servicesPlatform!, "saveFile").mockResolvedValue(true);
    const file = song();
    show(file);
    fireEvent.click(screen.getByTestId("audio-play"));
    await flush();
    expect(getFile).not.toHaveBeenCalled();
    expect(screen.getByTestId("audio-bubble")).toHaveAttribute("data-state", "idle");
    expect(screen.getByTestId("audio-problem")).toHaveTextContent("Not enough free disk space to play it here. Download it instead.");
    fireEvent.click(screen.getByTestId("audio-download"));
    await waitFor(() => expect(saveFile).toHaveBeenCalledWith(file.id, file.name));
  });

  it("its bytes left out of a light backup, or gone: it says so, not that it is too large", async () => {
    getFile.mockResolvedValue(null);
    vi.spyOn(servicesPlatform!, "streamFile").mockResolvedValue(null);
    vi.spyOn(servicesPlatform!, "saveFile").mockResolvedValue(true);
    const fileHeld = vi.fn(async (): Promise<"here" | "gone" | "left-out"> => "left-out");
    Object.assign(servicesPlatform!, { fileHeld });
    try {
      const { unmount } = show(song());
      fireEvent.click(screen.getByTestId("audio-play"));
      await waitFor(() => expect(screen.getByTestId("audio-problem")).toHaveTextContent("Not in this backup"));
      unmount();
      fileHeld.mockResolvedValue("gone");
      show(song());
      fireEvent.click(screen.getByTestId("audio-play"));
      await waitFor(() => expect(screen.getByTestId("audio-problem")).toHaveTextContent("No longer available"));
    } finally { delete (servicesPlatform as { fileHeld?: unknown }).fileHeld; }
  });
});

describe("an audio file not here yet", () => {
  it("a large one the person has to accept shows Download <size>, and answers through the engine", async () => {
    const file = song({ size: 40 * MB });
    show(file, { state: "transferring", stage: "asking", direction: "in", transferred: 0, size: file.size, room: 12 * 1024 * MB });
    expect(screen.getByTestId("audio-accept")).toHaveTextContent("Download 40.0 MB");
    expect(screen.getByTestId("audio-room")).toHaveTextContent("Ana wants to send it · 12.0 GB left");
    expect(screen.getByTestId("audio-play")).toBeDisabled();
    fireEvent.click(screen.getByTestId("audio-accept"));
    await waitFor(() => expect(fakeEngine.callsTo("fileAction")).toEqual([{ linkId: "chat1", fileId: file.id, action: "accept" }]));
    fireEvent.click(screen.getByTestId("audio-decline"));
    await waitFor(() => expect(last(fakeEngine.callsTo("fileAction"))?.action).toBe("decline"));
  });

  it("Download pressed from the keyboard keeps the focus in the bubble once the offer is answered", async () => {
    const file = song({ size: 40 * MB });
    const { user } = show(file, { state: "transferring", stage: "asking", direction: "in", transferred: 0, size: file.size, room: 12 * 1024 * MB });
    screen.getByTestId("audio-accept").focus();
    await user.keyboard("{Enter}");
    act(() => fakeEngine.update({ transfers: { [file.id]: { state: "transferring", direction: "in", transferred: 0, size: file.size } } }));
    expect(screen.queryByTestId("audio-accept")).toBeNull();
    expect(document.activeElement).toBe(screen.getByTestId("audio-bubble"));
  });

  it("an offer larger than the room shown still takes Download: the engine reads the room again", async () => {
    const file = song({ size: 40 * MB });
    show(file, { state: "transferring", stage: "asking", direction: "in", transferred: 0, size: file.size, room: 10 * MB });
    fireEvent.click(screen.getByTestId("audio-accept"));
    await waitFor(() => expect(last(fakeEngine.callsTo("fileAction"))).toEqual({ linkId: "chat1", fileId: file.id, action: "accept" }));
  });

  it("while it arrives: a ring round the play button, the status, and pause/cancel", async () => {
    const file = song({ size: 10 * MB });
    show(file, { state: "transferring", direction: "in", transferred: 4 * MB, size: file.size });
    expect(screen.getByTestId("audio-progress")).toBeInTheDocument();
    expect(screen.getByTestId("audio-status")).toHaveTextContent("40% of 10.0 MB");
    expect(screen.getByTestId("audio-play")).toBeDisabled();
    expect(screen.queryByTestId("audio-save")).toBeNull();
    fireEvent.click(screen.getByTestId("audio-pause-transfer"));
    await waitFor(() => expect(last(fakeEngine.callsTo("fileAction"))?.action).toBe("pause"));
    fireEvent.click(screen.getByTestId("audio-cancel"));
    await waitFor(() => expect(last(fakeEngine.callsTo("fileAction"))?.action).toBe("cancel"));
  });

  // They took taps on 20-24 px of height on a phone, under a file's and a voice message's 44 px.
  it("Download, Decline, Pause, Resume and Cancel are a thumb's height on a phone, as a file's are", () => {
    const offered = song({ size: 40 * MB }), moving = song({ size: 10 * MB }), paused = song({ size: 10 * MB });
    fakeEngine.update({
      links: [linkView({ id: "chat1" })],
      transfers: {
        [offered.id]: { state: "transferring", stage: "asking", direction: "in", transferred: 0, size: offered.size },
        [moving.id]: { state: "transferring", direction: "in", transferred: 4 * MB, size: moving.size },
        [paused.id]: { state: "transferring", stage: "paused", pausedBy: "me", direction: "in", transferred: 4 * MB, size: paused.size },
      },
    });
    renderApp(<>{[offered, moving, paused].map((file) => <AudioBubble key={file.id} file={file} sender="peer" peerName="Ana" />)}</>);
    for (const id of ["audio-accept", "audio-decline", "audio-pause-transfer", "audio-resume-transfer"]) expect(screen.getByTestId(id), id).toHaveClass("max-md:min-h-11", "max-md:px-4");
    for (const cancel of screen.getAllByTestId("audio-cancel")) expect(cancel).toHaveClass("max-md:min-h-11", "max-md:px-4");
  });

  it("one sent from here that arrived whole, the contact checking it, has no Cancel: too late", () => {
    const file = song({ id: "chat1-out-song-late", size: 10 * MB });
    show(file, { state: "transferring", stage: "verifying", direction: "out", transferred: file.size, size: file.size });
    expect(screen.queryByTestId("audio-cancel")).toBeNull();
  });

  it("one sent from here that arrived whole, offered again, has no Pause or Cancel: paused, it could be cancelled", () => {
    const file = song({ id: "chat1-out-song-again", size: 10 * MB });
    show(file, { state: "transferring", direction: "out", transferred: file.size, size: file.size });
    expect(screen.queryByTestId("audio-pause-transfer")).toBeNull();
    expect(screen.queryByTestId("audio-cancel")).toBeNull();
  });

  it("one sent from here whose bytes cannot be read yet says so, and plays once it has gone", async () => {
    const file = song({ id: "chat1-out-song-early", size: 10 * MB });
    getFile.mockResolvedValue(null);
    const view = show(file, { state: "transferring", direction: "out", transferred: 4 * MB, size: file.size }, "me");
    fireEvent.click(screen.getByTestId("audio-play"));
    await flush();
    expect(screen.getByTestId("audio-problem")).toHaveTextContent("It plays once it has been sent.");
    expect(screen.getByTestId("audio-play")).toBeDisabled();
    act(() => fakeEngine.update({ transfers: { [file.id]: { state: "done", direction: "out", transferred: file.size, size: file.size } } }));
    view.rerender(<AudioBubble file={file} sender="me" peerName="Ana" />);
    expect(screen.queryByTestId("audio-problem")).toBeNull();
    expect(screen.getByTestId("audio-play")).toBeEnabled();
  });

  it("right after a start, one whose transfer is not restored yet is not offered to play or save", () => {
    const file = song({ size: 10 * MB });
    fakeEngine.update({ links: [linkView({ id: "chat1" })], transfers: {}, transfersRestored: false });
    renderApp(<AudioBubble file={file} sender="peer" peerName="Ana" />);
    expect(screen.getByTestId("audio-bubble")).toHaveAttribute("data-stage", "restoring");
    expect(screen.getByTestId("audio-play")).toBeDisabled();
    expect(screen.queryByTestId("audio-save")).toBeNull();
    // Restored: it is still arriving.
    act(() => fakeEngine.update({ transfersRestored: true, transfers: { [file.id]: { state: "transferring", direction: "in", transferred: 4 * MB, size: file.size } } }));
    expect(screen.getByTestId("audio-progress")).toBeInTheDocument();
    expect(screen.getByTestId("audio-play")).toBeDisabled();
    expect(screen.queryByTestId("audio-save")).toBeNull();
  });

  it("one from history plays once the transfers are restored with none for it", () => {
    fakeEngine.update({ links: [linkView({ id: "chat1" })], transfers: {}, transfersRestored: false });
    renderApp(<AudioBubble file={song()} sender="peer" peerName="Ana" />);
    expect(screen.getByTestId("audio-play")).toBeDisabled();
    act(() => fakeEngine.update({ transfersRestored: true }));
    expect(screen.getByTestId("audio-play")).toBeEnabled();
    expect(screen.getByTestId("audio-save")).toBeInTheDocument();
  });

  it("one that did not go offers the round Send again, with the reason behind its ⓘ", () => {
    const retryFile = vi.spyOn(servicesPlatform!, "retryFile").mockResolvedValue();
    const file = song({ id: "chat1-out-song" });
    show(file, { state: "failed", direction: "out", transferred: 0, size: file.size, error: "The connection dropped", retry: true }, "me");
    expect(screen.getByTestId("audio-status")).toHaveTextContent("Not sent");
    fireEvent.click(screen.getByTestId("audio-why"));
    expect(screen.getByTestId("audio-why-text")).toHaveTextContent("The connection dropped");
    fireEvent.click(screen.getByTestId("audio-retry"));
    expect(retryFile).toHaveBeenCalledWith("chat1-out-song");
  });
});

// A long name cut with … at its end hid what the file is on a phone: it wraps, its end kept.
describe("a long audio file name", () => {
  it("wraps onto more lines and keeps its extension in sight", () => {
    show(song({ name: "Voice memo from the bank about your account (listen).mp3.exe" }));
    const name = screen.getByTestId("audio-name");
    expect(name).toHaveTextContent("Voice memo from the bank about your account (listen).mp3.exe");
    expect(name).not.toHaveClass("truncate");
    expect(name.className).toContain("[overflow-wrap:anywhere]");
  });
});
