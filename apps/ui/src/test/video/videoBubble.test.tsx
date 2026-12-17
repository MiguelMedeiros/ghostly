import { act, cleanup, fireEvent, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NO_ROOM_TO_PLAY } from "@ghostly/browser/shared/fileBytes";
import { CallOverlay } from "../../components/CallOverlay";
import { IncomingCallNotification } from "../../components/IncomingCallNotification";
import { MessageBubble } from "../../components/MessageBubble";
import { VideoBubble } from "../../components/video/VideoBubble";
import { videoBox } from "../../lib/videoPlayer";
import { servicesPlatform, type FileTransferState } from "../../lib/platform";
import type { ChatFile, ChatMessage } from "../../lib/types";
import { fakeEngine, linkView } from "../fakeEngine";
import { renderApp } from "../render";

// covers: files.video.play

const MB = 1024 ** 2;
// A JPEG's first bytes, base64url: enough to be shown as the poster.
const POSTER = "_9j_4AAQSkZJRg";
let n = 0;
const last = <T,>(list: T[]): T | undefined => list[list.length - 1];

const video = (patch: Partial<ChatFile> = {}): ChatFile => ({
  id: `chat1-in-video${++n}`, name: "ghosts.mp4", size: 35 * MB, mime: "video/mp4",
  video: { duration: 12_000, width: 1280, height: 720, poster: POSTER }, ...patch,
});

function show(file: ChatFile, transfer: FileTransferState | null = null, sender: "me" | "peer" = "peer") {
  fakeEngine.update({ links: [linkView({ id: "chat1" })], transfers: transfer ? { [file.id]: transfer } : {} });
  return renderApp(<VideoBubble file={file} sender={sender} peerName="Ana" />);
}

const flush = () => act(() => new Promise<void>((resolve) => setTimeout(resolve, 0)));

let canPlay: (type: string) => CanPlayTypeResult;
let play: ReturnType<typeof vi.fn>;
let pause: ReturnType<typeof vi.fn>;
let getFile: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  canPlay = () => "maybe";
  vi.spyOn(HTMLMediaElement.prototype, "canPlayType").mockImplementation((type: string) => canPlay(type));
  play = vi.fn(function (this: HTMLMediaElement) {
    Object.defineProperty(this, "paused", { configurable: true, value: false });
    return Promise.resolve();
  });
  pause = vi.fn(function (this: HTMLMediaElement) { Object.defineProperty(this, "paused", { configurable: true, value: true }); });
  vi.spyOn(HTMLMediaElement.prototype, "play").mockImplementation(play as unknown as () => Promise<void>);
  vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(pause as unknown as () => void);
  getFile = vi.spyOn(servicesPlatform!, "getFile").mockResolvedValue(new Blob(["mp4"], { type: "video/mp4" }));
  fakeEngine.on("fileAction", () => undefined);
});

afterEach(() => vi.restoreAllMocks());

describe("a video in the chat", () => {
  it("is routed to the video bubble by its type, with or without a description", () => {
    const message = (file: ChatFile): ChatMessage => ({ id: `peer_${file.id}`, text: "🎬 Video (0:12)", sender: "peer", timestamp: 1_700_000_000_000, file });
    fakeEngine.update({ links: [linkView({ id: "chat1" })], transfers: {} });
    const view = renderApp(<MessageBubble message={message(video())} peerPubKey="peer" />);
    expect(screen.getByTestId("video-bubble")).toBeInTheDocument();
    expect(screen.queryByTestId("file-bubble")).toBeNull();
    view.unmount();
    // From an app that sends no description: still a video, with its size where the length would be.
    const other = renderApp(<MessageBubble message={message(video({ video: undefined }))} peerPubKey="peer" />);
    expect(screen.getByTestId("video-bubble")).toBeInTheDocument();
    expect(screen.getByTestId("video-duration")).toHaveTextContent("35.0 MB");
    other.unmount();
  });

  it("a video type no player here is handed (Matroska) stays a file, to save", () => {
    const message: ChatMessage = { id: "peer_mkv", text: "📎 film.mkv", sender: "peer", timestamp: 1_700_000_000_000, file: video({ name: "film.mkv", mime: "video/x-matroska", video: undefined }) };
    fakeEngine.update({ links: [linkView({ id: "chat1" })], transfers: {} });
    renderApp(<MessageBubble message={message} peerPubKey="peer" />);
    expect(screen.getByTestId("file-bubble")).toBeInTheDocument();
    expect(screen.queryByTestId("video-bubble")).toBeNull();
  });

  it("shows the sender's poster, its length and a big play button before it plays", () => {
    show(video());
    expect(screen.getByTestId("video-poster").getAttribute("src")).toBe("data:image/jpeg;base64,/9j/4AAQSkZJRg==");
    expect(screen.getByTestId("video-duration")).toHaveTextContent("0:12");
    expect(screen.getByRole("button", { name: "Play video" })).toBeInTheDocument();
    expect(screen.getByRole("group", { name: "Video, 0:12" })).toBeInTheDocument();
    // Nothing was read to show it.
    expect(getFile).not.toHaveBeenCalled();
    expect(screen.queryByTestId("video-player")).toBeNull();
  });

  it("is named for a screen reader in the app's language, with its length or its size", () => {
    fakeEngine.update({ links: [linkView({ id: "chat1" })], transfers: {} });
    const view = renderApp(<VideoBubble file={video()} sender="peer" peerName="Ana" />, { language: "pt" });
    expect(screen.getByRole("group", { name: "Vídeo, 0:12" })).toBeInTheDocument();
    view.unmount();
    renderApp(<VideoBubble file={video({ video: undefined })} sender="peer" peerName="Ana" />, { language: "pt" });
    expect(screen.getByRole("group", { name: "Vídeo, 35,0 MB" })).toBeInTheDocument();
  });

  it("plays in place when tapped, from its bytes, with the browser's controls", async () => {
    show(video());
    fireEvent.click(screen.getByTestId("video-play"));
    await flush();
    const player = screen.getByTestId("video-player") as HTMLVideoElement;
    expect(player.getAttribute("src")).toMatch(/^blob:/);
    expect(player.controls).toBe(true);
    expect(player).toHaveAttribute("playsinline");
    expect(play).toHaveBeenCalled();
    expect(screen.getByTestId("video-bubble")).toHaveAttribute("data-phase", "playing");
  });

  it("Space and Enter on the video toggle it", async () => {
    show(video());
    fireEvent.click(screen.getByTestId("video-play"));
    await flush();
    const frame = screen.getByTestId("video-frame");
    expect(frame).toHaveAttribute("tabindex", "0");
    const plays = play.mock.calls.length;
    fireEvent.keyDown(frame, { key: " " });
    expect(pause).toHaveBeenCalledTimes(1);
    fireEvent.keyDown(frame, { key: "Enter" });
    expect(play.mock.calls.length).toBe(plays + 1);
  });

  it("one plays at a time: starting another pauses the first", async () => {
    const first = video(), second = video();
    fakeEngine.update({ links: [linkView({ id: "chat1" })], transfers: {} });
    renderApp(<><VideoBubble file={first} sender="peer" /><VideoBubble file={second} sender="peer" /></>);
    const [a, b] = screen.getAllByTestId("video-play");
    fireEvent.click(a!);
    await flush();
    const firstPlayer = screen.getByTestId("video-player");
    fireEvent.play(firstPlayer);
    fireEvent.click(b!);
    await flush();
    expect(pause.mock.contexts).toContain(firstPlayer);
    // The first let go of its bytes: only the second is loaded.
    expect(screen.getAllByTestId("video-player")).toHaveLength(1);
    expect(firstPlayer.isConnected).toBe(false);
  });

  it("when it ends, it goes back to its poster and lets go of its bytes", async () => {
    const revoke = vi.spyOn(URL, "revokeObjectURL");
    show(video());
    fireEvent.click(screen.getByTestId("video-play"));
    await flush();
    const url = screen.getByTestId("video-player").getAttribute("src");
    fireEvent.ended(screen.getByTestId("video-player"));
    expect(screen.queryByTestId("video-player")).toBeNull();
    expect(screen.getByTestId("video-poster")).toBeInTheDocument();
    expect(revoke).toHaveBeenCalledWith(url);
  });

  it("its poster is made 200 px before it scrolls into the chat list's view, not only once it shows", () => {
    const inits: (IntersectionObserverInit | undefined)[] = [];
    vi.stubGlobal("IntersectionObserver", class {
      constructor(_callback: IntersectionObserverCallback, init?: IntersectionObserverInit) { inits.push(init); }
      observe() {}
      disconnect() {}
    });
    fakeEngine.update({ links: [linkView({ id: "chat1" })], transfers: {} });
    renderApp(<div data-testid="list" data-message-list><VideoBubble file={video()} sender="peer" peerName="Ana" /></div>);
    expect(inits).toEqual([{ root: screen.getByTestId("list"), rootMargin: "200px 0px" }]);
    vi.unstubAllGlobals();
  });

  it("with no poster from its sender, one scrolled past before its turn to have one made reads nothing; back on screen, it gets one", async () => {
    const seen: ((entries: { isIntersecting: boolean }[]) => void)[] = [];
    vi.stubGlobal("IntersectionObserver", class {
      constructor(callback: (entries: { isIntersecting: boolean }[]) => void) { seen.push(callback); }
      observe() {}
      disconnect() {}
    });
    // The first one's read is held until the others have left the screen.
    const reads: string[] = [];
    let first: (blob: Blob | null) => void = () => {};
    getFile.mockImplementation((id: string) => {
      reads.push(id);
      return reads.length === 1 ? new Promise<Blob | null>((resolve) => { first = resolve; }) : Promise.resolve(null);
    });
    const files = [1, 2, 3].map(() => video({ video: { duration: 12_000, width: 1280, height: 720 } }));
    fakeEngine.update({ links: [linkView({ id: "chat1" })], transfers: {} });
    renderApp(<div data-message-list>{files.map((file) => <VideoBubble key={file.id} file={file} sender="peer" peerName="Ana" />)}</div>);
    act(() => { for (const callback of seen) callback([{ isIntersecting: true }]); });
    await flush();
    expect(reads).toEqual([files[0]!.id]);
    // Flung past: the second and third leave the screen while the first is still being read.
    act(() => { seen[1]!([{ isIntersecting: false }]); seen[2]!([{ isIntersecting: false }]); });
    first(null);
    await flush();
    await flush();
    expect(reads).toEqual([files[0]!.id]);
    // Back on screen, the second one's poster is made after all.
    act(() => seen[1]!([{ isIntersecting: true }]));
    await flush();
    await flush();
    expect(reads).toEqual([files[0]!.id, files[1]!.id]);
    vi.unstubAllGlobals();
  });

  it("scrolled out of view it stops and lets go of its bytes; played again, it goes on from there", async () => {
    let seen: ((entries: { isIntersecting: boolean }[]) => void) | null = null;
    vi.stubGlobal("IntersectionObserver", class {
      constructor(callback: (entries: { isIntersecting: boolean }[]) => void) { seen = callback; }
      observe() {}
      disconnect() {}
    });
    const revoke = vi.spyOn(URL, "revokeObjectURL");
    show(video());
    act(() => seen!([{ isIntersecting: true }]));
    fireEvent.click(screen.getByTestId("video-play"));
    await flush();
    const player = screen.getByTestId("video-player") as HTMLVideoElement;
    const url = player.getAttribute("src");
    player.currentTime = 7;
    act(() => seen!([{ isIntersecting: false }]));
    // Out of view for a moment (a phone turned on its side): it goes on playing.
    expect(screen.getByTestId("video-player")).toBe(player);
    // Out of view for good: it stops.
    await act(() => new Promise<void>((resolve) => setTimeout(resolve, 1600)));
    expect(screen.queryByTestId("video-player")).toBeNull();
    expect(pause.mock.contexts).toContain(player);
    expect(revoke).toHaveBeenCalledWith(url);
    act(() => seen!([{ isIntersecting: true }]));
    fireEvent.click(screen.getByTestId("video-play"));
    await flush();
    expect((screen.getByTestId("video-player") as HTMLVideoElement).currentTime).toBe(7);
    vi.unstubAllGlobals();
  });

  it("a type this device does not play offers Download instead of play", async () => {
    canPlay = (type) => (type === "video/webm" ? "" : "maybe");
    const saveFile = vi.spyOn(servicesPlatform!, "saveFile").mockResolvedValue(true);
    const file = video({ name: "clip.webm", mime: "video/webm" });
    show(file);
    expect(screen.queryByTestId("video-play")).toBeNull();
    expect(screen.getByTestId("video-problem")).toHaveTextContent("This device can't play this video (WebM). Download it to watch.");
    fireEvent.click(screen.getByTestId("video-download"));
    await waitFor(() => expect(saveFile).toHaveBeenCalledWith(file.id, "clip.webm"));
  });

  it("on a phone the Download after \"can't play\" takes taps on 44 × 44 px, not a 16 px word, and the sentence's line stays as it was", () => {
    canPlay = (type) => (type === "video/webm" ? "" : "maybe");
    show(video({ name: "clip.webm", mime: "video/webm" }));
    expect(screen.getByTestId("video-download")).toHaveClass("tap-target");
    expect(screen.getByTestId("video-download").className).not.toMatch(/min-h/);
  });

  it("a .mov is tried where an MP4 plays (Chromium says no to QuickTime, yet plays an H.264 one); with no MP4 either, Download", () => {
    canPlay = (type) => (type === "video/quicktime" ? "" : "maybe");
    const view = show(video({ name: "IMG_0001.MOV", mime: "video/quicktime" }));
    expect(screen.getByTestId("video-play")).toBeInTheDocument();
    expect(screen.queryByTestId("video-problem")).toBeNull();
    view.unmount();
    canPlay = () => "";
    show(video({ name: "IMG_0001.MOV", mime: "video/quicktime" }));
    expect(screen.getByTestId("video-problem")).toHaveTextContent("This device can't play this video (MOV). Download it to watch.");
  });

  it("a Download the system refuses (Desktop) says so in the language, not in the system's English", async () => {
    canPlay = (type) => (type === "video/webm" ? "" : "maybe");
    vi.spyOn(servicesPlatform!, "saveFile").mockRejectedValue(new Error("Permission denied (os error 13)"));
    fakeEngine.update({ links: [linkView({ id: "chat1" })], transfers: {} });
    renderApp(<VideoBubble file={video({ name: "clip.webm", mime: "video/webm" })} sender="peer" peerName="Ana" />, { language: "pt" });
    fireEvent.click(screen.getByTestId("video-download"));
    await waitFor(() => expect(screen.getAllByRole("alert")).toHaveLength(2));
    expect(screen.getAllByRole("alert")[1]).toHaveTextContent(/^Não foi possível salvar o arquivo ali\. Tente de novo e escolha outra pasta\.$/);
  });

  it("a type never served as itself (Matroska) is not handed to the player", () => {
    show(video({ name: "film.mkv", mime: "video/x-matroska" }));
    expect(screen.getByTestId("video-bubble")).toHaveAttribute("data-playable", "false");
    expect(screen.getByTestId("video-problem")).toHaveTextContent("(MKV)");
  });

  it("refused by the player once started, it says so and offers Download", async () => {
    play.mockImplementationOnce(() => Promise.reject(new DOMException("no decoder", "NotSupportedError")));
    show(video());
    fireEvent.click(screen.getByTestId("video-play"));
    await flush();
    await flush();
    expect(screen.queryByTestId("video-player")).toBeNull();
    expect(screen.getByTestId("video-problem")).toHaveTextContent("This device can't play this video (MP4). Download it to watch.");
    expect(screen.getByTestId("video-download")).toBeInTheDocument();
  });

  it("a picture the player cannot decode (HEVC in Chromium: sound over black, no error) says so and offers Download", async () => {
    show(video({ name: "IMG_0042.mov", mime: "video/quicktime" }));
    fireEvent.click(screen.getByTestId("video-play"));
    await flush();
    const player = screen.getByTestId("video-player") as HTMLVideoElement;
    // Chromium loads the file and plays its sound: the picture is 0 × 0 and no frame is ever drawn.
    Object.defineProperty(player, "videoWidth", { configurable: true, value: 0 });
    fireEvent.loadedData(player);
    expect(screen.queryByTestId("video-player")).toBeNull();
    expect(screen.getByTestId("video-problem")).toHaveTextContent("This device can't play this video (MOV). Download it to watch.");
    expect(screen.getByTestId("video-download")).toBeInTheDocument();
  });

  it("a picture the player decodes goes on playing", async () => {
    show(video());
    fireEvent.click(screen.getByTestId("video-play"));
    await flush();
    const player = screen.getByTestId("video-player") as HTMLVideoElement;
    Object.defineProperty(player, "videoWidth", { configurable: true, value: 1280 });
    fireEvent.loadedData(player);
    expect(screen.getByTestId("video-player")).toBe(player);
    expect(screen.queryByTestId("video-problem")).toBeNull();
  });

  // covers: files.video.stream
  it("too large to hand out as bytes (Desktop over 64 MiB): it plays from the platform's stream, and lets go of it", async () => {
    getFile.mockResolvedValue(null);
    const release = vi.fn();
    const streamFile = vi.spyOn(servicesPlatform!, "streamFile").mockResolvedValue({ url: "ghostly-file://localhost/token-1", release });
    const revoke = vi.spyOn(URL, "revokeObjectURL");
    const file = video({ size: 700 * MB });
    show(file);
    fireEvent.click(screen.getByTestId("video-play"));
    await flush();
    expect(streamFile).toHaveBeenCalledWith(file.id);
    const player = screen.getByTestId("video-player") as HTMLVideoElement;
    expect(player.getAttribute("src")).toBe("ghostly-file://localhost/token-1");
    expect(play).toHaveBeenCalled();
    expect(screen.queryByTestId("video-problem")).toBeNull();
    fireEvent.ended(player);
    expect(release).toHaveBeenCalledTimes(1);
    expect(revoke).not.toHaveBeenCalledWith("ghostly-file://localhost/token-1");
    // Again: a new stream, and leaving the chat lets go of it too.
    streamFile.mockResolvedValue({ url: "ghostly-file://localhost/token-2", release });
    fireEvent.click(screen.getByTestId("video-play"));
    await flush();
    expect(screen.getByTestId("video-player").getAttribute("src")).toBe("ghostly-file://localhost/token-2");
    cleanup();
    expect(release).toHaveBeenCalledTimes(2);
  });

  it("gone while its stream is being opened (the chat closed), it lets go of the stream once it comes", async () => {
    getFile.mockResolvedValue(null);
    const release = vi.fn();
    let answer: (source: { url: string; release: () => void }) => void = () => {};
    vi.spyOn(servicesPlatform!, "streamFile").mockImplementation(() => new Promise((resolve) => { answer = resolve; }));
    const view = show(video({ size: 700 * MB }));
    fireEvent.click(screen.getByTestId("video-play"));
    await flush();
    view.unmount();
    answer({ url: "ghostly-file://localhost/token-late", release });
    await flush();
    expect(release).toHaveBeenCalledTimes(1);
  });

  it("a streamed one stops being served when another video starts", async () => {
    const big = video({ size: 700 * MB }), small = video();
    getFile.mockImplementation(async (id: string) => (id === big.id ? null : new Blob(["mp4"], { type: "video/mp4" })));
    const release = vi.fn();
    vi.spyOn(servicesPlatform!, "streamFile").mockImplementation(async (id: string) => (id === big.id ? { url: "ghostly-file://localhost/token-3", release } : null));
    fakeEngine.update({ links: [linkView({ id: "chat1" })], transfers: {} });
    renderApp(<><VideoBubble file={big} sender="peer" /><VideoBubble file={small} sender="peer" /></>);
    const [a, b] = screen.getAllByTestId("video-play");
    fireEvent.click(a!);
    await flush();
    fireEvent.play(screen.getByTestId("video-player"));
    fireEvent.click(b!);
    await flush();
    expect(release).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId("video-player").getAttribute("src")).toMatch(/^blob:/);
  });

  it("on Desktop even a small one streams, and a stream the player refuses plays again from its bytes, once", async () => {
    const release = vi.fn();
    vi.spyOn(servicesPlatform!, "streamFile").mockResolvedValue({ url: "ghostly-file://localhost/token-4", release });
    show(video({ size: 20 * MB }));
    fireEvent.click(screen.getByTestId("video-play"));
    await flush();
    const streamed = screen.getByTestId("video-player") as HTMLVideoElement;
    expect(streamed.getAttribute("src")).toBe("ghostly-file://localhost/token-4");
    expect(getFile).not.toHaveBeenCalled();
    streamed.currentTime = 5;
    fireEvent.error(streamed);
    await flush();
    await flush();
    expect(release).toHaveBeenCalledTimes(1);
    const fromBytes = screen.getByTestId("video-player") as HTMLVideoElement;
    expect(fromBytes.getAttribute("src")).toMatch(/^blob:/);
    expect(fromBytes.currentTime).toBe(5);
    expect(screen.queryByTestId("video-problem")).toBeNull();
    fireEvent.error(fromBytes);
    expect(screen.getByTestId("video-problem")).toHaveTextContent("This device can't play this video (MP4).");
  });

  it("a right-click on the playing video opens no engine menu, so its stream's address is never offered to copy", async () => {
    vi.spyOn(servicesPlatform!, "streamFile").mockResolvedValue({ url: "http://127.0.0.1:4100/token-5", release: vi.fn() });
    show(video({ size: 20 * MB }));
    fireEvent.click(screen.getByTestId("video-play"));
    await flush();
    const streamed = screen.getByTestId("video-player");
    expect(streamed.getAttribute("src")).toBe("http://127.0.0.1:4100/token-5");
    // fireEvent returns false when the default (the engine's own menu) was prevented.
    expect(fireEvent.contextMenu(streamed)).toBe(false);
  });

  it("a refused stream fires error and rejects its play: it plays from its bytes, with no \"can't play\"", async () => {
    const release = vi.fn();
    vi.spyOn(servicesPlatform!, "streamFile").mockResolvedValue({ url: "ghostly-file://localhost/token-5", release });
    let reject: (error: Error) => void = () => {};
    play.mockImplementationOnce(() => new Promise<void>((_, no) => { reject = no; }));
    show(video({ size: 20 * MB }));
    fireEvent.click(screen.getByTestId("video-play"));
    await flush();
    const streamed = screen.getByTestId("video-player") as HTMLVideoElement;
    expect(streamed.getAttribute("src")).toBe("ghostly-file://localhost/token-5");
    // The element's source failed: it fires error, and its pending play() is rejected too.
    fireEvent.error(streamed);
    await act(async () => reject(new DOMException("unsupported source", "NotSupportedError")));
    await flush();
    await flush();
    expect(release).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId("video-player").getAttribute("src")).toMatch(/^blob:/);
    expect(screen.queryByTestId("video-problem")).toBeNull();
  });

  // covers: files.video.play
  it("where the engine has no full screen (Desktop on Linux), its own button fills the window with it", async () => {
    const fullscreenWindow = vi.fn(async (_on: boolean) => {});
    fakeEngine.fullscreenWindow = fullscreenWindow;
    const view = show(video());
    const enter = async () => {
      fireEvent.click(screen.getByTestId("video-play"));
      await flush();
      fireEvent.click(screen.getByRole("button", { name: "Full screen" }));
      expect(screen.getByTestId("video-frame")).toHaveAttribute("data-theater", "true");
    };
    await enter();
    expect(fullscreenWindow).toHaveBeenLastCalledWith(true);
    // Named for what it does next, never a toggle too: "Exit full screen, pressed" read as left already.
    expect(screen.getByRole("button", { name: "Exit full screen" })).not.toHaveAttribute("aria-pressed");
    // Escape leaves it, the window with it; the video goes on. The Escape is spent (false: its default prevented), so
    // a notice at the top that also answers Escape stays.
    expect(fireEvent.keyDown(document, { key: "Escape" })).toBe(false);
    expect(screen.getByTestId("video-frame")).not.toHaveAttribute("data-theater");
    expect(fullscreenWindow).toHaveBeenLastCalledWith(false);
    expect(screen.getByTestId("video-player")).toBeInTheDocument();
    // The exit button, and the video ending, leave it too.
    fireEvent.click(screen.getByRole("button", { name: "Full screen" }));
    fireEvent.click(screen.getByRole("button", { name: "Exit full screen" }));
    expect(fullscreenWindow).toHaveBeenLastCalledWith(false);
    fireEvent.click(screen.getByRole("button", { name: "Full screen" }));
    fireEvent.ended(screen.getByTestId("video-player"));
    expect(fullscreenWindow).toHaveBeenLastCalledWith(false);
    // Leaving the chat in full screen gives the window back.
    await enter();
    view.unmount();
    expect(fullscreenWindow).toHaveBeenLastCalledWith(false);
    expect(fullscreenWindow.mock.calls.filter(([on]) => on)).toHaveLength(4);
  });

  // Drawn over everything else, the video hid a call that rang meanwhile: its Accept and Decline under it, and the
  // keys in a card nobody could see.
  it("filling the window (Desktop on Linux), it makes way for a call that rings: the card is not under it", async () => {
    const fullscreenWindow = vi.fn(async (_on: boolean) => {});
    fakeEngine.fullscreenWindow = fullscreenWindow;
    show(video());
    fireEvent.click(screen.getByTestId("video-play"));
    await flush();
    fireEvent.click(screen.getByRole("button", { name: "Full screen" }));
    expect(screen.getByTestId("video-frame")).toHaveAttribute("data-theater", "true");
    const ring = renderApp(<IncomingCallNotification peerName="Ana" hasVideo={false} onAcceptAudio={vi.fn()} onAcceptVideo={vi.fn()} onReject={vi.fn()} />);
    expect(screen.getByTestId("video-frame")).not.toHaveAttribute("data-theater");
    expect(fullscreenWindow).toHaveBeenLastCalledWith(false);
    // The video goes on, in its place in the chat.
    expect(screen.getByTestId("video-player")).toBeInTheDocument();
    ring.unmount();
  });

  // A call already in its small window was drawn under it: Mute, End call and the contact's picture all under the video,
  // and nothing on screen said a call was on.
  it("filling the window (Desktop on Linux), a call already in its small window stays over it, and its whole one too", async () => {
    fakeEngine.fullscreenWindow = vi.fn(async () => {});
    const z = (element: Element) => Number(element.className.match(/\bz-\[?(\d+)\]?/)?.[1] ?? 0);
    const call = (pinned: boolean) => (
      <CallOverlay callState="connected" pinned={pinned} localStream={null} remoteStream={null} isMuted={false} isVideoOff remoteHasVideo={false}
        callStartedAt={Date.now()} peerName="Ana" onHangUp={vi.fn()} onToggleMute={vi.fn()} onToggleVideo={vi.fn()} />
    );
    const callView = renderApp(call(true));
    show(video());
    fireEvent.click(screen.getByTestId("video-play"));
    await flush();
    fireEvent.click(screen.getByRole("button", { name: "Full screen" }));
    const frame = screen.getByTestId("video-frame");
    expect(frame).toHaveAttribute("data-theater", "true");
    expect(z(screen.getByTestId("call-window"))).toBeGreaterThan(z(frame));
    // Its Back to full screen, now in reach: the whole call window is over the video too.
    callView.rerender(call(false));
    expect(screen.getByTestId("call-window")).toHaveAttribute("data-mini", "false");
    expect(z(screen.getByTestId("call-window"))).toBeGreaterThan(z(frame));
    // Out of full screen, the call is back in its usual place, under dialogs and menus.
    fireEvent.keyDown(document, { key: "Escape" });
    expect(frame).not.toHaveAttribute("data-theater");
    expect(z(screen.getByTestId("call-window"))).toBe(50);
    callView.unmount();
  });

  // Hung on the page's body at the menus' usual height, the call's Devices menu opened under the video and the call:
  // its rows out of sight, the keys in it.
  it("filling the window (Desktop on Linux), the Devices menu of a call over it opens over it too", async () => {
    fakeEngine.fullscreenWindow = vi.fn(async () => {});
    const z = (element: Element) => Number(element.className.match(/\bz-\[?(\d+)\]?/)?.[1] ?? 0);
    const devices = { list: { audioinput: [{ id: "usb", label: "USB mic" }], videoinput: [], audiooutput: [], defaults: {}, named: true },
      current: { audioinput: "", videoinput: "", audiooutput: "" }, speaker: "", speakers: false, choose: vi.fn(), notice: null,
      dismiss: vi.fn(), switchBack: vi.fn(), hold: vi.fn() };
    const call = (pinned: boolean) => (
      <CallOverlay callState="connected" pinned={pinned} localStream={null} remoteStream={null} isMuted={false} isVideoOff remoteHasVideo={false}
        callStartedAt={Date.now()} peerName="Ana" onHangUp={vi.fn()} onToggleMute={vi.fn()} onToggleVideo={vi.fn()} devices={devices} />
    );
    const callView = renderApp(call(true));
    show(video());
    fireEvent.click(screen.getByTestId("video-play"));
    await flush();
    fireEvent.click(screen.getByRole("button", { name: "Full screen" }));
    const frame = screen.getByTestId("video-frame");
    expect(frame).toHaveAttribute("data-theater", "true");
    for (const pinned of [true, false]) {
      callView.rerender(call(pinned));
      fireEvent.click(screen.getByTestId("call-devices"));
      const menu = screen.getByTestId("call-devices-menu");
      expect(z(menu)).toBeGreaterThan(z(frame));
      expect(z(menu)).toBeGreaterThan(z(screen.getByTestId("call-window")));
      fireEvent.keyDown(menu, { key: "Escape" });
      expect(screen.queryByTestId("call-devices-menu")).toBeNull();
      expect(frame).toHaveAttribute("data-theater", "true");
    }
    // Out of full screen, it is a menu like the others again.
    fireEvent.keyDown(document, { key: "Escape" });
    expect(frame).not.toHaveAttribute("data-theater");
    fireEvent.click(screen.getByTestId("call-devices"));
    expect(z(screen.getByTestId("call-devices-menu"))).toBe(50);
    callView.unmount();
  });

  // Fixed over the whole window, it left Tab to the page: from Exit full screen on to the message's ⋮, the composer, the
  // chat list, each under the video, and keys typed into a composer nobody saw.
  it("filling the window (Desktop on Linux), Tab goes round its own controls, not to the chat under it", async () => {
    fakeEngine.fullscreenWindow = vi.fn(async () => {});
    renderApp(<button type="button">Message options</button>);
    show(video());
    fireEvent.click(screen.getByTestId("video-play"));
    await flush();
    const exit = screen.getByRole("button", { name: "Full screen" });
    fireEvent.click(exit);
    exit.focus();
    const player = screen.getByTestId("video-player");
    // The last of its controls: Tab goes back to the player (false: the browser's own move to the page is prevented).
    expect(fireEvent.keyDown(exit, { key: "Tab" })).toBe(false);
    expect(document.activeElement).toBe(player);
    expect(fireEvent.keyDown(player, { key: "Tab", shiftKey: true })).toBe(false);
    expect(document.activeElement).toBe(exit);
    // Escape leaves it with the focus still on the video.
    fireEvent.keyDown(exit, { key: "Escape" });
    expect(screen.getByTestId("video-frame")).not.toHaveAttribute("data-theater");
    expect(screen.getByTestId("video-frame")).toContainElement(document.activeElement as HTMLElement);
    // In the chat again, Tab goes on to the page as before.
    expect(fireEvent.keyDown(exit, { key: "Tab" })).toBe(true);
  });

  // WebKitGTK takes the focus off the player once it is no longer a stop of its own (its tabIndex goes with the full
  // window): Escape left the keyboard on the page body, and the next Tab started from the top of the app.
  it("filling the window (Desktop on Linux), Escape from the player gives the focus back to Full screen, not the page", async () => {
    fakeEngine.fullscreenWindow = vi.fn(async () => {});
    show(video());
    fireEvent.click(screen.getByTestId("video-play"));
    await flush();
    fireEvent.click(screen.getByRole("button", { name: "Full screen" }));
    const player = screen.getByTestId("video-player");
    // WebKit's focus fixup, after the render: a focused element that lost its tabindex is blurred.
    const fixup = new MutationObserver(() => { if (!player.hasAttribute("tabindex") && document.activeElement === player) player.blur(); });
    fixup.observe(player, { attributes: true, attributeFilter: ["tabindex"] });
    player.focus();
    expect(document.activeElement).toBe(player);
    fireEvent.keyDown(player, { key: "Escape" });
    await flush();
    fixup.disconnect();
    expect(screen.getByTestId("video-frame")).not.toHaveAttribute("data-theater");
    expect(document.activeElement).toBe(screen.getByRole("button", { name: "Full screen" }));
  });

  it("filling the window (Desktop on Linux), it goes on playing though the chat list no longer sees it", async () => {
    let seen: ((entries: { isIntersecting: boolean }[]) => void) | null = null;
    vi.stubGlobal("IntersectionObserver", class {
      constructor(callback: (entries: { isIntersecting: boolean }[]) => void) { seen = callback; }
      observe() {}
      disconnect() {}
    });
    fakeEngine.fullscreenWindow = vi.fn(async () => {});
    show(video());
    act(() => seen!([{ isIntersecting: true }]));
    fireEvent.click(screen.getByTestId("video-play"));
    await flush();
    const player = screen.getByTestId("video-player");
    fireEvent.click(screen.getByRole("button", { name: "Full screen" }));
    // Fixed over the window, it is out of the list's containing blocks: WebKitGTK reports it out of the list's view.
    act(() => seen!([{ isIntersecting: false }]));
    await act(() => new Promise<void>((resolve) => setTimeout(resolve, 1600)));
    expect(screen.getByTestId("video-player")).toBe(player);
    expect(screen.getByTestId("video-frame")).toHaveAttribute("data-theater", "true");
    expect(fakeEngine.fullscreenWindow).not.toHaveBeenLastCalledWith(false);
    // Back in the chat, where the list sees it again: it plays on.
    fireEvent.click(screen.getByRole("button", { name: "Exit full screen" }));
    act(() => seen!([{ isIntersecting: true }]));
    await act(() => new Promise<void>((resolve) => setTimeout(resolve, 1600)));
    expect(screen.getByTestId("video-player")).toBe(player);
    vi.unstubAllGlobals();
  });

  it("where the engine has full screen (macOS, Windows, the web), the player's own button does it", async () => {
    fakeEngine.fullscreenWindow = vi.fn(async () => {});
    Object.defineProperty(document, "fullscreenEnabled", { configurable: true, value: true });
    try {
      show(video());
      fireEvent.click(screen.getByTestId("video-play"));
      await flush();
      expect(screen.getByTestId("video-player")).toBeInTheDocument();
      expect(screen.queryByTestId("video-fullscreen")).toBeNull();
    } finally {
      Reflect.deleteProperty(document, "fullscreenEnabled");
    }
  });

  it("too large to hand out, and nothing streams it here: Download to watch", async () => {
    getFile.mockResolvedValue(null);
    vi.spyOn(servicesPlatform!, "streamFile").mockResolvedValue(null);
    vi.spyOn(servicesPlatform!, "saveFile").mockResolvedValue(true);
    show(video());
    fireEvent.click(screen.getByTestId("video-play"));
    await flush();
    expect(screen.getByTestId("video-problem")).toHaveTextContent("Too large to play here. Download it to watch.");
  });

  it("no room on the disk for the player's copy of it: it is saved instead of played", async () => {
    const streamFile = vi.spyOn(servicesPlatform!, "streamFile").mockRejectedValue(new Error(NO_ROOM_TO_PLAY));
    const saveFile = vi.spyOn(servicesPlatform!, "saveFile").mockResolvedValue(true);
    const file = video();
    show(file);
    fireEvent.click(screen.getByTestId("video-play"));
    await flush();
    expect(streamFile).toHaveBeenCalledWith(file.id);
    // Not read into the page instead: the player would copy that too.
    expect(getFile).not.toHaveBeenCalled();
    expect(screen.queryByTestId("video-player")).toBeNull();
    expect(screen.getByTestId("video-problem")).toHaveTextContent("Not enough free disk space to play it here. Download it instead.");
    fireEvent.click(screen.getByTestId("video-download"));
    await waitFor(() => expect(saveFile).toHaveBeenCalledWith(file.id, file.name));
  });
});

describe("a video not here yet", () => {
  it("a large one the person has to accept shows Download <size>, and answers through the engine", async () => {
    const file = video();
    show(file, { state: "transferring", stage: "asking", direction: "in", transferred: 0, size: file.size, room: 12 * 1024 * MB });
    expect(screen.getByTestId("video-accept")).toHaveTextContent("Download 35.0 MB");
    expect(screen.getByTestId("video-room")).toHaveTextContent("Ana wants to send it · 12.0 GB left");
    expect(screen.queryByTestId("video-play")).toBeNull();
    // The poster and length are there before a byte is.
    expect(screen.getByTestId("video-poster")).toBeInTheDocument();
    fireEvent.click(screen.getByTestId("video-accept"));
    await waitFor(() => expect(fakeEngine.callsTo("fileAction")).toEqual([{ linkId: "chat1", fileId: file.id, action: "accept" }]));
    fireEvent.click(screen.getByTestId("video-decline"));
    await waitFor(() => expect(last(fakeEngine.callsTo("fileAction"))?.action).toBe("decline"));
  });

  // Decline was a bare 12 px word: a phone's tap landed on 16 px of height, under a file's 44 px Decline.
  it("Download and Decline take a thumb's tap on a phone, as a file's do", () => {
    const file = video();
    show(file, { state: "transferring", stage: "asking", direction: "in", transferred: 0, size: file.size });
    expect(screen.getByTestId("video-accept")).toHaveClass("touch:min-h-11");
    expect(screen.getByTestId("video-decline")).toHaveClass("touch:min-h-11");
    // Its padding and its 12 px word are classes of their own: run together, Tailwind made neither.
    expect(screen.getByTestId("video-decline")).toHaveClass("touch:px-3", "text-[12px]");
    // Both fit the shortest frame only with no gap between them on a touch screen.
    expect(screen.getByTestId("video-accept").parentElement).toHaveClass("touch:gap-0");
  });

  it("Download keeps its size on one line, inside the frame", () => {
    const file = video();
    show(file, { state: "transferring", stage: "asking", direction: "in", transferred: 0, size: file.size, room: 12 * 1024 * MB });
    const accept = screen.getByTestId("video-accept");
    // A portrait video in Japanese broke between the number and its unit.
    expect(accept.textContent).toContain("35.0 MB");
    expect(accept.className).toContain("max-w-[calc(100%-8px)]");
  });

  it("an offer larger than the room shown says so, and still takes Download: the engine reads the room again", async () => {
    const file = video();
    show(file, { state: "transferring", stage: "asking", direction: "in", transferred: 0, size: file.size, room: 10 * MB });
    expect(screen.getByTestId("video-room")).toHaveTextContent("Not enough space: 10.0 MB left");
    fireEvent.click(screen.getByTestId("video-accept"));
    await waitFor(() => expect(last(fakeEngine.callsTo("fileAction"))).toEqual({ linkId: "chat1", fileId: file.id, action: "accept" }));
  });

  it("while it arrives: the ring with how much is here, the status, and pause/cancel", async () => {
    const file = video();
    show(file, { state: "transferring", direction: "in", transferred: 14 * MB, size: file.size });
    expect(screen.getByTestId("video-progress")).toHaveTextContent("40%");
    expect(screen.getByTestId("video-status")).toHaveTextContent("40% of 35.0 MB");
    expect(screen.queryByTestId("video-play")).toBeNull();
    expect(screen.queryByTestId("video-save")).toBeNull();
    fireEvent.click(screen.getByTestId("video-pause-transfer"));
    await waitFor(() => expect(last(fakeEngine.callsTo("fileAction"))?.action).toBe("pause"));
    fireEvent.click(screen.getByTestId("video-cancel"));
    await waitFor(() => expect(last(fakeEngine.callsTo("fileAction"))?.action).toBe("cancel"));
  });

  it("one sent from here that arrived whole, the contact checking it, has no Cancel: too late", () => {
    const file = video({ id: "chat1-out-late" });
    show(file, { state: "transferring", stage: "verifying", direction: "out", transferred: file.size, size: file.size });
    expect(screen.queryByTestId("video-cancel")).toBeNull();
  });

  it("one sent from here that arrived whole, offered again, has no Pause or Cancel: paused, it could be cancelled", () => {
    const file = video({ id: "chat1-out-again" });
    show(file, { state: "transferring", direction: "out", transferred: file.size, size: file.size });
    expect(screen.queryByTestId("video-pause-transfer")).toBeNull();
    expect(screen.queryByTestId("video-cancel")).toBeNull();
  });

  it("once in, it plays", () => {
    const file = video();
    const view = show(file, { state: "transferring", direction: "in", transferred: 14 * MB, size: file.size });
    act(() => fakeEngine.update({ transfers: { [file.id]: { state: "done", direction: "in", transferred: file.size, size: file.size } } }));
    view.rerender(<VideoBubble file={file} sender="peer" peerName="Ana" />);
    expect(screen.getByTestId("video-play")).toBeInTheDocument();
    expect(screen.queryByTestId("video-progress")).toBeNull();
  });

  it("right after a start, one whose transfer is not restored yet is not offered to play or save", () => {
    const file = video();
    fakeEngine.update({ links: [linkView({ id: "chat1" })], transfers: {}, transfersRestored: false });
    renderApp(<VideoBubble file={file} sender="peer" peerName="Ana" />);
    expect(screen.getByTestId("video-bubble")).toHaveAttribute("data-stage", "restoring");
    expect(screen.queryByTestId("video-play")).toBeNull();
    expect(screen.queryByTestId("video-save")).toBeNull();
    // Restored: it is still arriving.
    act(() => fakeEngine.update({ transfersRestored: true, transfers: { [file.id]: { state: "transferring", direction: "in", transferred: 14 * MB, size: file.size } } }));
    expect(screen.getByTestId("video-progress")).toHaveTextContent("40%");
    expect(screen.queryByTestId("video-play")).toBeNull();
    expect(screen.queryByTestId("video-save")).toBeNull();
  });

  it("one from history plays once the transfers are restored with none for it", () => {
    fakeEngine.update({ links: [linkView({ id: "chat1" })], transfers: {}, transfersRestored: false });
    renderApp(<VideoBubble file={video()} sender="peer" peerName="Ana" />);
    expect(screen.queryByTestId("video-play")).toBeNull();
    act(() => fakeEngine.update({ transfersRestored: true }));
    expect(screen.getByTestId("video-play")).toBeInTheDocument();
    expect(screen.getByTestId("video-save")).toBeInTheDocument();
  });

  it("one sent from here can be watched while it goes", () => {
    const file = video({ id: "chat1-out-video" });
    show(file, { state: "transferring", direction: "out", transferred: 14 * MB, size: file.size }, "me");
    expect(screen.getByTestId("video-play")).toBeInTheDocument();
    expect(screen.getByTestId("video-status")).toHaveTextContent("40% of 35.0 MB");
  });

  // WebKitGTK (Desktop on Linux) stops a large video from a blob URL partway with a decode error; from the stream it plays.
  it("one sent from here plays from the platform's stream while it goes, where there is one", async () => {
    const file = video({ id: "chat1-out-video-streamed" });
    const release = vi.fn();
    const streamFile = vi.spyOn(servicesPlatform!, "streamFile").mockResolvedValue({ url: "http://127.0.0.1:40000/token-7", release });
    show(file, { state: "transferring", direction: "out", transferred: 14 * MB, size: file.size }, "me");
    fireEvent.click(screen.getByTestId("video-play"));
    await flush();
    expect(streamFile).toHaveBeenCalledWith(file.id);
    expect(getFile).not.toHaveBeenCalled();
    expect(screen.getByTestId("video-player").getAttribute("src")).toBe("http://127.0.0.1:40000/token-7");
  });

  it("one sent from here whose bytes cannot be read yet says so, and plays once it has gone", async () => {
    const file = video({ id: "chat1-out-video-early" });
    getFile.mockResolvedValue(null);
    const view = show(file, { state: "transferring", direction: "out", transferred: 14 * MB, size: file.size }, "me");
    fireEvent.click(screen.getByTestId("video-play"));
    await flush();
    expect(screen.getByTestId("video-problem")).toHaveTextContent("It plays once it has been sent.");
    expect(screen.queryByTestId("video-play")).toBeNull();
    act(() => fakeEngine.update({ transfers: { [file.id]: { state: "done", direction: "out", transferred: file.size, size: file.size } } }));
    view.rerender(<VideoBubble file={file} sender="me" peerName="Ana" />);
    expect(screen.queryByTestId("video-problem")).toBeNull();
    expect(screen.getByTestId("video-play")).toBeInTheDocument();
  });
});

describe("a video that did not go", () => {
  it("offers the round Send again, says Not sent, and keeps the reason behind its ⓘ", async () => {
    const retryFile = vi.spyOn(servicesPlatform!, "retryFile").mockResolvedValue();
    const file = video({ id: "chat1-out-failed" });
    show(file, { state: "failed", direction: "out", transferred: 0, size: file.size, error: "The connection dropped", retry: true }, "me");
    expect(screen.getByTestId("video-status")).toHaveTextContent("Not sent");
    expect(screen.queryByText("The connection dropped")).toBeNull();
    fireEvent.click(screen.getByTestId("video-why"));
    expect(screen.getByTestId("video-why-text")).toHaveTextContent("The connection dropped");
    fireEvent.click(screen.getByTestId("video-retry"));
    expect(retryFile).toHaveBeenCalledWith("chat1-out-failed");
  });

  it("a stuck one offers Ask again", async () => {
    const file = video();
    show(file, { state: "transferring", direction: "in", transferred: 14 * MB, size: file.size, stalled: true });
    fireEvent.click(screen.getByTestId("video-request"));
    await waitFor(() => expect(last(fakeEngine.callsTo("fileAction"))?.action).toBe("request"));
  });
});

describe("the video's box", () => {
  it("is as wide as a picture, a tall one capped in height", () => {
    expect(videoBox(1920, 1080)).toEqual({ width: 300, height: 169 });
    expect(videoBox(1080, 1920)).toEqual({ width: 186, height: 330 });
    // Very tall: not narrower than a thumb, shown letterboxed.
    expect(videoBox(100, 1000)).toEqual({ width: 140, height: 330 });
    // Nothing known: 16:9.
    expect(videoBox(undefined, undefined)).toEqual({ width: 300, height: 169 });
  });

  it("a very wide one keeps room for what is shown over it, letterboxed", () => {
    // Download, Decline and the gap between take 63 px; a phone's bubble shrinks the box to about 230 px of its 300.
    expect(videoBox(1600, 200)).toEqual({ width: 300, height: 96 });
    expect(videoBox(4000, 100)).toEqual({ width: 300, height: 96 });
    expect(videoBox(1280, 540)).toEqual({ width: 300, height: 127 });
  });
});
