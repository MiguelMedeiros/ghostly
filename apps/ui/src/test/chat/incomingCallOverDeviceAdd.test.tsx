import { act, configure, screen, waitFor, within } from "@testing-library/react";
import { useState } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createDeviceInvite } from "@ghostly/core";
import { AddDeviceDialog } from "../../components/devices/AddDeviceDialog";
import { AddDeviceHost } from "../../components/devices/AddDeviceHost";
import { JoinProfileDialog } from "../../components/devices/JoinProfileDialog";
import { IncomingCallNotification } from "../../components/IncomingCallNotification";
import { openAddDevice } from "../../lib/devices";
import { hashPassword } from "../../lib/settings";
import { renderApp } from "../render";

// covers: calls.audio

configure({ asyncUtilTimeout: 10_000 });
vi.setConfig({ testTimeout: 30_000 });
HTMLDialogElement.prototype.showModal ??= function (this: HTMLDialogElement) { this.open = true; };

const waiting = { role: "inviter" as const, step: "waiting" as const, code: "ghostly1zexample", expires: Math.floor(Date.now() / 1000) + 600 };

/** Settings with Add a device open, and a chat that may ring. */
function Host({ ringing }: { ringing: boolean }) {
  const [open, setOpen] = useState(true);
  return <>
    {open && <AddDeviceDialog onClose={() => setOpen(false)} />}
    {ringing && <IncomingCallNotification peerName="Casper" hasVideo={false} onAcceptAudio={vi.fn()} onAcceptVideo={vi.fn()} onReject={vi.fn()} />}
  </>;
}

/**
 * A ring is no Close: the card opens as a modal layer of its own over Add a device, and the code on screen and the
 * enrollment behind it stay. Once the ringing stops, the focus goes back into the dialog.
 */
describe("a call that rings while a device is being added", () => {
  it("leaves the code and the enrollment running, and the focus goes back into the dialog after", async () => {
    localStorage.setItem("ghostly_app_settings", JSON.stringify({ lockScreen: { enabled: true, passwordHash: await hashPassword("a long password"), timeoutMinutes: 5 } }));
    const view = renderApp(<Host ringing={false} />);
    view.engine.on("deviceEnrollInvite", () => waiting);
    view.engine.on("deviceHandoffVerifier", () => undefined);
    view.engine.on("deviceEnrollCancel", () => undefined);
    view.engine.on("deviceEnrollView", () => waiting);
    await view.user.type(screen.getByTestId("device-add-password"), "a long password");
    await view.user.click(screen.getByTestId("device-add-next"));
    await screen.findByTestId("device-add-code");
    // The code step takes the focus in an effect, which may run a task after the code is drawn: the focus to come back
    // to is read once it is in the dialog, never the page's while that effect is still to run.
    const dialog = screen.getByTestId("device-add");
    await waitFor(() => expect(dialog).toContainElement(document.activeElement as HTMLElement | null));
    const before = document.activeElement;

    await act(async () => view.rerender(<Host ringing />));
    await act(async () => { await new Promise((done) => setTimeout(done, 50)); });

    await waitFor(() => expect(screen.getByRole("alertdialog")).toHaveFocus());
    expect(view.engine.callsTo("deviceEnrollCancel")).toEqual([]);
    expect(screen.queryByTestId("device-add-code")).not.toBeNull();

    await act(async () => view.rerender(<Host ringing={false} />));
    expect(view.engine.callsTo("deviceEnrollCancel")).toEqual([]);
    expect(screen.queryByTestId("device-add-code")).not.toBeNull();
    expect(document.activeElement).toBe(before);
  });

  // Answered over the dialog, the card says so: the chat that rings then leaves the page under it (pages/Chat.tsx;
  // the real chat is in incomingCallOverDeviceAddChat.test.tsx).
  for (const video of [false, true]) {
    it(`answered (${video ? "video" : "audio"}) over the code, says it was over a dialog: the code and the enrollment keep running`, async () => {
      localStorage.setItem("ghostly_app_settings", JSON.stringify({ lockScreen: { enabled: true, passwordHash: await hashPassword("a long password"), timeoutMinutes: 5 } }));
      const accept = vi.fn();
      const view = renderApp(<Opened ringing={false} video={video} accept={accept} />);
      view.engine.on("deviceEnrollInvite", () => waiting);
      view.engine.on("deviceHandoffVerifier", () => undefined);
      view.engine.on("deviceEnrollCancel", () => undefined);
      view.engine.on("deviceEnrollView", () => waiting);
      act(() => openAddDevice());
      await view.user.type(await screen.findByTestId("device-add-password"), "a long password");
      await view.user.click(screen.getByTestId("device-add-next"));
      await screen.findByTestId("device-add-code");

      await act(async () => view.rerender(<Opened ringing video={video} accept={accept} />));
      const card = await screen.findByRole("alertdialog");
      await view.user.click(within(card).getByRole("button", { name: video ? "Accept video call" : "Accept audio call" }));
      await act(async () => view.rerender(<Opened ringing={false} video={video} accept={accept} />));

      expect(view.engine.callsTo("deviceEnrollCancel")).toEqual([]);
      expect(screen.queryByTestId("device-add-code")).not.toBeNull();
      expect(accept).toHaveBeenCalledWith(true);
    });
  }

  it("answered with no dialog under the card, says so: the chat opens as before", async () => {
    const accept = vi.fn();
    const view = renderApp(<IncomingCallNotification peerName="Casper" hasVideo={false} onAcceptAudio={accept} onAcceptVideo={vi.fn()} onReject={vi.fn()} />);
    await view.user.click(within(await screen.findByRole("alertdialog")).getByRole("button", { name: "Accept audio call" }));
    expect(accept).toHaveBeenCalledWith(false);
  });
});

/** Add a device where Root opens it (`AddDeviceHost`, outside the pages), and a chat that may ring. */
function Opened({ ringing, video, accept }: { ringing: boolean; video: boolean; accept: (overDialog: boolean) => void }) {
  return <>
    <AddDeviceHost />
    {ringing && <IncomingCallNotification peerName="Casper" hasVideo={video} onAcceptAudio={accept} onAcceptVideo={accept} onReject={vi.fn()} />}
  </>;
}

describe("a call that rings while this device joins a profile", () => {
  afterEach(() => { Reflect.deleteProperty(navigator, "userAgent"); });

  it("leaves the digits and the enrollment running", async () => {
    Object.defineProperty(navigator, "userAgent", { configurable: true, value: PIXEL });
    const view = renderApp(<Joining ringing={false} />);
    view.engine.on("deviceEnrollReady", () => "ready");
    view.engine.on("deviceEnrollJoin", () => ({ role: "joiner", step: "connecting" }));
    view.engine.on("deviceEnrollView", () => ({ role: "joiner", step: "confirm", digits: "482913" }));
    view.engine.on("deviceEnrollCancel", () => undefined);
    await view.user.click(await screen.findByTestId("device-join-next"));
    await screen.findByTestId("device-join-digits");

    await act(async () => view.rerender(<Joining ringing />));
    await act(async () => { await new Promise((done) => setTimeout(done, 50)); });

    await waitFor(() => expect(screen.getByRole("alertdialog")).toHaveFocus());
    expect(view.engine.callsTo("deviceEnrollCancel")).toEqual([]);
    expect(screen.queryByTestId("device-join-digits")).not.toBeNull();
  });
});

const PIXEL = "Mozilla/5.0 (Linux; Android 14; Pixel 7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Mobile Safari/537.36";
const joinCode = createDeviceInvite(new Uint8Array(32).fill(7)).code;

/** The new device with Join profile open on a code, and a chat that may ring. */
function Joining({ ringing }: { ringing: boolean }) {
  const [open, setOpen] = useState(true);
  return <>
    {open && <JoinProfileDialog request={{ code: joinCode }} onClose={() => setOpen(false)} onRestore={() => {}} />}
    {ringing && <IncomingCallNotification peerName="Casper" hasVideo={false} onAcceptAudio={vi.fn()} onAcceptVideo={vi.fn()} onReject={vi.fn()} />}
  </>;
}
