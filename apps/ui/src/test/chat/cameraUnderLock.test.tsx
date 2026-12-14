// covers: app.composer.attach, settings.media, settings.lock.now
import { act, screen, waitFor } from "@testing-library/react";
import { useEffect } from "react";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { device, installWebRTCFakes, type FakeMediaDevices } from "../../../../../packages/react/test/fakes";
import { LockScreen } from "../../components/LockScreen";
import { MediaSettings } from "../../components/MediaSettings";
import { MessageInput } from "../../components/MessageInput";
import { LockScreenProvider, useLockScreen } from "../../contexts/LockScreenContext";
import { handOverUnlock } from "../../lib/lockHandover";
import { activeProfileId } from "../../lib/profiles";
import { hashPassword } from "../../lib/settings";
import { renderApp } from "../render";

/*
 * The app stays mounted under the lock screen (Root.tsx: a call goes on), so a camera opened before the lock stayed on
 * under it: the composer's Camera dialog went on drawing the camera, its light lit, until the unlock, and Settings →
 * Audio & video's preview and microphone test the same. They now stand down at the lock, as the voice recorder does.
 */

// The password is checked for real elsewhere (PBKDF2, slow): here only whether the lock comes off.
vi.mock("../../lib/lockAttempts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../lib/lockAttempts")>()),
  tryLockPassword: async (_profile: string, password: string) => ({ ok: password === "right", retryAt: null }),
}));

const onSend = vi.fn<(text: string) => Promise<string | null>>();
const onSendFile = vi.fn<(file: File) => Promise<string | null>>();
const held: { control?: ReturnType<typeof useLockScreen> } = {};

/** As Root.tsx: the app stays mounted, inert, under the lock screen. */
function App({ settings }: { settings?: boolean }) {
  const control = useLockScreen();
  useEffect(() => { held.control = control; });
  return (
    <div style={{ display: "contents" }} inert={control.isLocked} aria-hidden={control.isLocked || undefined}>
      {settings ? <MediaSettings /> : <MessageInput onSend={onSend} onSendFile={onSendFile} />}
    </div>
  );
}

let devices: FakeMediaDevices;
let uninstall: () => void;
let hash: string;
const srcObject = Object.getOwnPropertyDescriptor(HTMLMediaElement.prototype, "srcObject");
const { showModal, close } = HTMLDialogElement.prototype;

beforeAll(async () => { hash = await hashPassword("right"); });

beforeEach(() => {
  ({ devices, uninstall } = installWebRTCFakes());
  devices.devices = [device("audioinput", "mic-builtin", "MacBook Pro Microphone"), device("videoinput", "cam-builtin", "FaceTime HD Camera")];
  // happy-dom takes only its own MediaStream there; the fakes are not one.
  Object.defineProperty(HTMLMediaElement.prototype, "srcObject", { configurable: true, get() { return this._src ?? null; }, set(value) { this._src = value; } });
  HTMLDialogElement.prototype.showModal = function (this: HTMLDialogElement) { this.open = true; };
  HTMLDialogElement.prototype.close = function (this: HTMLDialogElement) {
    if (!this.open) return;
    this.open = false;
    this.dispatchEvent(new Event("close"));
  };
  localStorage.setItem("ghostly_app_settings", JSON.stringify({ lockScreen: { enabled: true, passwordHash: hash, timeoutMinutes: 5 } }));
  handOverUnlock(activeProfileId(), hash);
  onSend.mockReset().mockResolvedValue(null);
  onSendFile.mockReset().mockResolvedValue(null);
});

afterEach(() => {
  uninstall();
  Object.defineProperty(HTMLMediaElement.prototype, "srcObject", srcObject!);
  Object.assign(HTMLDialogElement.prototype, { showModal, close });
  localStorage.clear(); sessionStorage.clear();
});

const lockField = () => screen.getByLabelText("Ghostly is locked").querySelector<HTMLInputElement>("input[type=password]")!;
const lock = () => act(() => held.control!.lock());
const unlock = () => act(async () => { expect(await held.control!.unlock("right")).toBe(true); });

/** The composer, + → Camera, the camera asked for and not answered yet. */
async function cameraOpen() {
  const { user } = renderApp(<LockScreenProvider><LockScreen /><App /></LockScreenProvider>);
  await user.click(screen.getByTestId("composer-more"));
  await user.click(await screen.findByTestId("composer-camera"));
  expect(await screen.findByTestId("camera-capture")).toBeInTheDocument();
  await waitFor(() => expect(devices.userMedia).toHaveLength(1));
  return devices.userMedia[0];
}

describe("the composer's Camera when the app locks", () => {
  it("closes, the camera let go at once; the unlock leaves it closed and the focus on the +", async () => {
    const stream = (await cameraOpen()).grant();
    await waitFor(() => expect(screen.getByTestId<HTMLVideoElement>("camera-video").srcObject).toBe(stream));
    expect(devices.liveTracks()).toHaveLength(1);

    await lock();
    expect(screen.queryByTestId("camera-capture")).toBeNull();
    expect(devices.liveTracks()).toEqual([]);
    expect(stream.getTracks()[0].stop).toHaveBeenCalled();
    expect(lockField()).toHaveFocus();

    await unlock();
    expect(screen.queryByLabelText("Ghostly is locked")).toBeNull();
    // Not opened again by itself: the camera is the person's to turn back on.
    expect(screen.queryByTestId("camera-capture")).toBeNull();
    expect(devices.getUserMedia).toHaveBeenCalledTimes(1);
    expect(devices.liveTracks()).toEqual([]);
    expect(screen.getByTestId("composer-more")).toHaveFocus();
  });

  it("lets go of a camera the browser hands over only after the lock (its prompt answered under it)", async () => {
    const request = await cameraOpen();
    await lock();
    expect(screen.queryByTestId("camera-capture")).toBeNull();

    const late = request.grant();
    await waitFor(() => expect(late.getTracks()[0].stop).toHaveBeenCalled());
    expect(devices.liveTracks()).toEqual([]);
  });

  it("stays open with the camera on while the app is unlocked", async () => {
    const stream = (await cameraOpen()).grant();
    await waitFor(() => expect(screen.getByTestId<HTMLVideoElement>("camera-video").srcObject).toBe(stream));
    await act(() => new Promise((resolve) => setTimeout(resolve, 50)));
    expect(screen.getByTestId("camera-capture")).toBeInTheDocument();
    expect(stream.getTracks()[0].stop).not.toHaveBeenCalled();
    expect(devices.liveTracks()).toHaveLength(1);
  });
});

describe("Settings → Audio & video when the app locks", () => {
  it("stops the camera's preview and the microphone's test; the unlock leaves them off", async () => {
    const { user } = renderApp(<LockScreenProvider><LockScreen /><App settings /></LockScreenProvider>);
    await user.click(await screen.findByTestId("settings-microphone-test"));
    await waitFor(() => expect(devices.userMedia).toHaveLength(1));
    const microphone = devices.userMedia[0].grant();
    expect(await screen.findByTestId("settings-microphone-level")).toBeInTheDocument();
    await user.click(screen.getByTestId("settings-camera-preview"));
    await waitFor(() => expect(devices.userMedia).toHaveLength(2));
    const camera = devices.userMedia[1].grant();
    await waitFor(() => expect(screen.getByTestId<HTMLVideoElement>("settings-camera-video").srcObject).toBe(camera));
    expect(devices.liveTracks()).toHaveLength(2);

    await lock();
    expect(devices.liveTracks()).toEqual([]);
    expect(microphone.getTracks()[0].stop).toHaveBeenCalled();
    expect(camera.getTracks()[0].stop).toHaveBeenCalled();
    expect(screen.queryByTestId("settings-camera-video")).toBeNull();
    expect(screen.queryByTestId("settings-microphone-level")).toBeNull();

    await unlock();
    expect(screen.getByTestId("settings-camera-preview")).toHaveAccessibleName("Preview");
    expect(screen.getByTestId("settings-microphone-test")).toHaveAccessibleName("Test");
    expect(devices.getUserMedia).toHaveBeenCalledTimes(2);
    expect(devices.liveTracks()).toEqual([]);
  });
});
