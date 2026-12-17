import "fake-indexeddb/auto";
import { act, configure, screen, waitFor, within } from "@testing-library/react";
import { useCallback, useEffect, useState } from "react";
import { useLocation } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { setCallOn } from "@ghostly/react";
import { engine } from "@ghostly/browser/platform/engine";
import { installWebRTCFakes, remote, type FakeMediaDevices } from "../../../../../packages/react/test/fakes";
import { AddDeviceHost } from "../../components/devices/AddDeviceHost";
import type { LockedCall } from "../../contexts/LockScreenContext";
import { openAddDevice } from "../../lib/devices";
import { offerSession } from "../../lib/lockedRing";
import { hashPassword } from "../../lib/settings";
import { saveSession } from "../../lib/storage";
import { Chat } from "../../pages/Chat";
import { fakeEngine, linkView } from "../fakeEngine";
import { renderApp } from "../render";

// covers: calls.audio

configure({ asyncUtilTimeout: 10_000 });
vi.setConfig({ testTimeout: 30_000 });
HTMLDialogElement.prototype.showModal ??= function (this: HTMLDialogElement) { this.open = true; };

vi.mock("../../lib/sounds", () => ({ playSound: vi.fn(() => () => {}), startRinging: vi.fn(() => () => {}), installAudioGestures: () => () => {}, warmSound: () => {} }));

/** The lock screen as the chat sees it: whether it is up, and the call it was handed to show (`useRingOnLockScreen`). */
const lock = vi.hoisted(() => ({ locked: false, ringing: null as LockedCall | null }));
vi.mock("../../contexts/LockScreenContext", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../contexts/LockScreenContext")>()),
  useIsLocked: () => lock.locked,
  useRingOnLockScreen: (call: LockedCall | null) => { lock.ringing = call; },
}));

/** Each test's chat is a contact of its own: what a chat remembers of its contact's last call outlives its page. */
let contact = 0;
let PEER = "";
let ID = "";
let ts = 0;
const offer = (video: boolean) => {
  ts = Math.max(ts + 1, Date.now());
  act(() => fakeEngine.emit({ kind: "call-signal", linkId: "link-1", signal: remote.offer(ts, video) }));
};

const waiting = { role: "inviter" as const, step: "waiting" as const, code: "ghostly1zexample", expires: Math.floor(Date.now() / 1000) + 600 };

/** The path on screen. */
function Where() {
  return <p data-testid="where">{useLocation().pathname}</p>;
}

/**
 * The Profile page, Add a device where Root opens it (`AddDeviceHost`, outside the pages), the lock screen's own
 * `<dialog>` when `lockDialog` (it is open the whole time the app is locked), and the chat as `App` loads it while
 * another page is on screen (App.tsx, `useLoadedChats`): from the contact's offer until its call ends.
 */
function Host({ lockDialog = false }: { lockDialog?: boolean }) {
  const [ringing, setRinging] = useState(false);
  const [onCall, setOnCall] = useState(false);
  useEffect(() => engine.onCallSignal((linkId, value) => { if (offerSession(linkId, value)) setRinging(true); }), []);
  const onCallChange = useCallback((_: string, on: boolean) => {
    setOnCall(on);
    if (on) setRinging(false);
  }, []);
  return <>
    <Where />
    <AddDeviceHost />
    {lockDialog && <dialog open data-lock-screen="">Locked</dialog>}
    {(ringing || onCall) && <Chat sessionId={ID} visible={false} onCallChange={onCallChange} callLayer={null} />}
  </>;
}

let devices: FakeMediaDevices;
let uninstall: () => void;

/**
 * Add a device is opened from the Profile page, so the chat that rings is not on screen: its Accept opens the chat,
 * unless the card was raised over a dialog still open. Then the page the dialog was opened from stays under it, and
 * the enrollment keeps running either way.
 */
describe("a call answered while a device is being added, the chat off screen", () => {
  beforeEach(async () => {
    ({ devices, uninstall } = installWebRTCFakes());
    contact++;
    PEER = `peer${contact}`.padEnd(52, "p");
    ID = `chat-over-add-${contact}`;
    lock.locked = false;
    lock.ringing = null;
    localStorage.setItem("ghostly_app_settings", JSON.stringify({ lockScreen: { enabled: true, passwordHash: await hashPassword("a long password"), timeoutMinutes: 5 } }));
    await saveSession({ id: ID, profile: "paired-chat/1", mySeedB64: "c2VlZA", peerPubKeyB64: PEER, encKeyB64: "a2V5", label: "Ana", messages: [], createdAt: 1_700_000_000_000 });
    fakeEngine.setState({ links: [linkView({ id: "link-1", peerPubKeyZ32: PEER })] });
  });
  afterEach(() => uninstall());

  /** Profile with Add a device open, as its button on the page opens it. */
  async function addDeviceOpen() {
    const view = renderApp(<Host />, { route: "/profile" });
    act(() => openAddDevice());
    await screen.findByTestId("device-add-password");
    return view;
  }

  /** Profile with Add a device showing its code. */
  async function codeShown() {
    const view = await addDeviceOpen();
    view.engine.on("deviceEnrollInvite", () => waiting);
    view.engine.on("deviceHandoffVerifier", () => undefined);
    view.engine.on("deviceEnrollCancel", () => undefined);
    view.engine.on("deviceEnrollView", () => waiting);
    await view.user.type(screen.getByTestId("device-add-password"), "a long password");
    await view.user.click(screen.getByTestId("device-add-next"));
    await screen.findByTestId("device-add-code");
    return view;
  }

  const answered = async () => {
    devices.userMedia[0].grant();
    await screen.findByTestId("call-status");
  };

  for (const video of [false, true]) {
    it(`Accept ${video ? "video" : "audio"} over the code stays on Profile: the code and the enrollment keep running`, async () => {
      const view = await codeShown();
      offer(video);
      const card = await screen.findByRole("alertdialog");
      await view.user.click(within(card).getByRole("button", { name: video ? "Accept video call" : "Accept audio call" }));
      await answered();

      expect(screen.getByTestId("where")).toHaveTextContent(/^\/profile$/);
      expect(screen.queryByTestId("device-add-code")).not.toBeNull();
      expect(view.engine.callsTo("deviceEnrollCancel")).toEqual([]);
    });

    it(`Accept ${video ? "video" : "audio"} with no dialog open opens the chat, as before`, async () => {
      const view = renderApp(<Host />, { route: "/profile" });
      offer(video);
      const card = await screen.findByRole("alertdialog");
      await view.user.click(within(card).getByRole("button", { name: video ? "Accept video call" : "Accept audio call" }));
      await waitFor(() => expect(screen.getByTestId("where")).toHaveTextContent(`/chat/${ID}`));
    });
  }

  // `raisedOver` reads whether the dialogs under the card are open still, not that there were some as it rang.
  it("Add a device closed while the card still rings: Accept opens the chat", async () => {
    const view = await addDeviceOpen();
    view.engine.on("deviceEnrollCancel", () => undefined);
    offer(false);
    const card = await screen.findByRole("alertdialog");
    // The card makes the dialog inert for the person: its × is pressed from here.
    const close = document.querySelector<HTMLButtonElement>("dialog[open]:not([data-testid='incoming-call']) button[aria-label='Close']");
    act(() => close!.click());
    expect(screen.queryByTestId("device-add-password")).toBeNull();
    await view.user.click(within(card).getByRole("button", { name: "Accept audio call" }));
    await waitFor(() => expect(screen.getByTestId("where")).toHaveTextContent(`/chat/${ID}`));
  });

  // End and answer hands the card's flag on, not its click: the click event is truthy, read as "over a dialog".
  describe("on a call in another chat, End and answer", () => {
    const other = Symbol("other chat's call");
    const end = vi.fn();
    beforeEach(() => { end.mockClear(); act(() => setCallOn(other, end)); });
    afterEach(() => { act(() => setCallOn(other, null)); });

    it("with no dialog open ends that call and opens this chat", async () => {
      const view = renderApp(<Host />, { route: "/profile" });
      offer(false);
      await view.user.click(await screen.findByTestId("end-and-answer"));
      expect(end).toHaveBeenCalledOnce();
      await waitFor(() => expect(screen.getByTestId("where")).toHaveTextContent(`/chat/${ID}`));
    });

    it("over the code stays on Profile, and the enrollment keeps running", async () => {
      const view = await codeShown();
      offer(false);
      await view.user.click(await screen.findByTestId("end-and-answer"));
      expect(end).toHaveBeenCalledOnce();
      await answered();
      expect(screen.getByTestId("where")).toHaveTextContent(/^\/profile$/);
      expect(view.engine.callsTo("deviceEnrollCancel")).toEqual([]);
    });
  });

  // The lock screen's Answer looks at every dialog open as it is pressed, the lock screen's own aside: no card was
  // raised to record what was under it (the card is not drawn while locked). Under the lock it comes to the same thing.
  describe("answered on the lock screen", () => {
    it("over the code stays on Profile, and the enrollment keeps running", async () => {
      const view = await codeShown();
      lock.locked = true;
      offer(false);
      await waitFor(() => expect(lock.ringing).not.toBeNull());
      expect(screen.queryByRole("alertdialog")).toBeNull();
      act(() => lock.ringing!.answer());
      await answered();
      expect(screen.getByTestId("where")).toHaveTextContent(/^\/profile$/);
      expect(screen.queryByTestId("device-add-code")).not.toBeNull();
      expect(view.engine.callsTo("deviceEnrollCancel")).toEqual([]);
    });

    // The lock screen is a `<dialog>` open the whole time: it is not one left open under the lock.
    it("with no dialog open but the lock screen's own, opens the chat", async () => {
      renderApp(<Host lockDialog />, { route: "/profile" });
      lock.locked = true;
      offer(false);
      await waitFor(() => expect(lock.ringing).not.toBeNull());
      act(() => lock.ringing!.answer());
      await waitFor(() => expect(screen.getByTestId("where")).toHaveTextContent(`/chat/${ID}`));
    });
  });
});
