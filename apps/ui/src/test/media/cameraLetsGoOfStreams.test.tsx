import { screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MediaSettings } from "../../components/MediaSettings";
import { JoinDialog } from "../../components/JoinDialog";
import { CameraCapture } from "../../components/composer/CameraCapture";
import { SendScan } from "../../components/wallet/SendScan";
import { setDeviceSource, type DeviceSource } from "../../lib/mediaDevices";
import { renderApp } from "../render";

// covers: settings.media, calls.linux-native

/**
 * The camera's pictures outside a call (Settings → Audio & video's Preview, the composer's photo, the QR scanners of
 * Join and a wallet's Send) give their stream back from the <video> as the picture stops, as a call's window does
 * (`useMediaRef`). Kept, WebKitGTK held each player for as long as the page lived: on the Linux Desktop every Preview
 * and Stop, photo or scan left its GStreamer threads and sockets in the web process.
 */

HTMLDialogElement.prototype.showModal ??= function (this: HTMLDialogElement) { this.open = true; };

vi.mock("../../lib/qrReader", async (original) => ({
  ...await original<typeof import("../../lib/qrReader")>(),
  qrFrameReader: () => Object.assign(async () => null, { ready: Promise.resolve(), close: () => {} }),
  // The scan goes on until it is stopped.
  scanQrFrames: () => new Promise<void>(() => {}),
}));

const camera = () => ({ getTracks: () => [{ stop: vi.fn() }] }) as unknown as MediaStream;

describe("the camera's pictures outside a call", () => {
  // happy-dom's srcObject takes its own MediaStream only: each element keeps what it is given.
  const kept = new WeakMap<HTMLMediaElement, MediaProvider | null>();
  const own = Object.getOwnPropertyDescriptor(HTMLMediaElement.prototype, "srcObject");
  let stream: MediaStream;
  beforeEach(() => {
    stream = camera();
    Object.defineProperty(HTMLMediaElement.prototype, "srcObject", {
      configurable: true,
      get(this: HTMLMediaElement) { return kept.get(this) ?? null; },
      set(this: HTMLMediaElement, value: MediaProvider | null) { kept.set(this, value); },
    });
    vi.spyOn(HTMLMediaElement.prototype, "play").mockResolvedValue(undefined);
    // The Linux Desktop's cameras, which the page's own never reaches there.
    const source: DeviceSource = {
      list: async () => ({ audioinput: [], videoinput: [{ id: "Cam", label: "Cam" }], audiooutput: [], defaults: {}, named: true }),
      watch: () => () => {},
      getUserMedia: vi.fn(async () => stream),
      playCallOn: vi.fn(),
    };
    setDeviceSource(source);
  });
  afterEach(() => {
    setDeviceSource(null);
    if (own) Object.defineProperty(HTMLMediaElement.prototype, "srcObject", own);
    vi.restoreAllMocks();
  });

  const playing = async (testId?: string) => {
    const video = testId ? await screen.findByTestId(testId) as HTMLVideoElement : document.querySelector("video")!;
    await waitFor(() => expect(video.srcObject).toBe(stream));
    return video;
  };

  it("Settings' camera Preview gives it back on Stop", async () => {
    const { user } = renderApp(<MediaSettings />);
    await user.click(await screen.findByTestId("settings-camera-preview"));
    const video = await playing("settings-camera-video");

    await user.click(screen.getByTestId("settings-camera-preview"));
    expect(screen.queryByTestId("settings-camera-video")).toBeNull();
    expect(video.srcObject).toBeNull();
  });

  it("the composer's camera gives it back when the dialog closes", async () => {
    const { unmount } = renderApp(<CameraCapture onSend={vi.fn()} onClose={vi.fn()} />);
    const video = await playing("camera-video");

    unmount();
    expect(video.srcObject).toBeNull();
  });

  it("Join's scan gives it back on Cancel, and when the dialog closes", async () => {
    const { user, unmount } = renderApp(<JoinDialog onJoin={() => {}} onClose={() => {}} />);
    await user.click(screen.getByRole("button", { name: "Scan QR", hidden: true }));
    const video = await playing();

    await user.click(await screen.findByRole("button", { name: "Cancel", hidden: true }));
    expect(video.srcObject).toBeNull();

    await user.click(screen.getByRole("button", { name: "Scan QR", hidden: true }));
    await playing();
    unmount();
    expect(video.srcObject).toBeNull();
  });

  it("a wallet Send's scan gives it back on Cancel, and as Send closes", async () => {
    const { user, unmount } = renderApp(<SendScan onText={vi.fn()} />);
    await user.click(screen.getByTestId("wallet-send-camera"));
    const video = await playing();

    await user.click(await screen.findByTestId("wallet-send-scan-stop"));
    expect(video.srcObject).toBeNull();

    await user.click(screen.getByTestId("wallet-send-camera"));
    await playing();
    unmount();
    expect(video.srcObject).toBeNull();
  });
});
