// covers: devices.enroll
import { useEffect } from "react";
import { act, configure, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { HashRouter, Route, Routes, useNavigate } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { DeviceSetView } from "@ghostly/browser/devices/links";
import type { EnrollView } from "@ghostly/browser/devices/enroll";
import { AddDeviceHost } from "../../components/devices/AddDeviceHost";
import { DevicesSection } from "../../components/devices/DevicesSection";
import { useAppNavigation } from "../../hooks/useAppNavigation";
import { I18nProvider } from "../../contexts/I18nContext";
import { SettingsProvider } from "../../contexts/SettingsContext";
import { hashPassword } from "../../lib/settings";
import { chatPath } from "../../lib/url";
import { fakeEngine } from "../fakeEngine";
import { renderApp } from "../render";

/*
 * Add a device is pressed on Profile, but the person may be taken to another page while it runs: a click on a
 * message's notification opens its chat, a call answered opens the call's chat, the extension's notification changes
 * the tab's address. None of that is the person closing Add a device. The pairing goes on, with the dialog over the
 * page it led to: from They match on, where × and Escape are refused because closing would cancel a grant that may
 * have gone out ("Not finished" on both devices), and before it too, where the other device would hear "cancelled"
 * and this one would say nothing.
 */

configure({ asyncUtilTimeout: 10_000 });

/** happy-dom has no <dialog> modal; the dialog only needs to open. */
HTMLDialogElement.prototype.showModal ??= function (this: HTMLDialogElement) { this.open = true; };

const waiting: EnrollView = { role: "inviter", step: "waiting", code: "ghostly1zexample", expires: Math.floor(Date.now() / 1000) + 600 };
const confirm: EnrollView = { role: "inviter", step: "confirm", digits: "482913", device: "Pixel", kind: "web" };
const adding: EnrollView = { role: "inviter", step: "adding", device: "Pixel" };
const cancelled: EnrollView = { role: "inviter", step: "failed", reason: "cancelled" };
const NOTIFICATION_CLICK = "test-notification-click";
const CALL_ANSWERED = "test-call-answered";

/** What a click on a message's notification does (AttentionFeedback): the app goes to that chat. */
function NotificationClicks() {
  const navigate = useNavigate();
  useEffect(() => {
    const open = () => navigate(chatPath("casper"));
    window.addEventListener(NOTIFICATION_CLICK, open);
    return () => window.removeEventListener(NOTIFICATION_CLICK, open);
  }, [navigate]);
  return null;
}

/** What answering a call does when its chat is not on screen (Chat.tsx's Accept): the app's own move to that chat. */
function AppMoves() {
  const nav = useAppNavigation();
  useEffect(() => {
    const open = () => nav.conversation(chatPath("casper"));
    window.addEventListener(CALL_ANSWERED, open);
    return () => window.removeEventListener(CALL_ANSWERED, open);
  }, [nav]);
  return null;
}

/** Profile and a chat as sibling routes, with what sits outside the routes beside them (Root.tsx). */
function App() {
  return <>
    <Routes>
      <Route path="/profile" element={<DevicesSection />} />
      <Route path="/chat/:id" element={<p data-testid="chat">chat</p>} />
    </Routes>
    <NotificationClicks />
    <AppMoves />
    <AddDeviceHost />
  </>;
}

/** The engine's enrollment: `now` is what it says, and a cancel turns it to failed, as the engine does. */
function enrollment() {
  const state = { now: waiting };
  fakeEngine.on("deviceSet", () => ({ state: "active", devices: [{ key: "0".repeat(43), name: "MacBook", slot: 0, self: true, active: true, status: "live" }] }) as DeviceSetView);
  fakeEngine.on("deviceHandoffView", () => null);
  fakeEngine.on("deviceEnrollInvite", () => waiting);
  fakeEngine.on("deviceHandoffVerifier", () => undefined);
  fakeEngine.on("deviceEnrollCancel", () => { state.now = cancelled; });
  fakeEngine.on("deviceEnrollView", () => state.now);
  return state;
}

async function toCode(user: ReturnType<typeof userEvent.setup>) {
  const open = await screen.findByTestId("device-add-open");
  await waitFor(() => expect(open).toBeEnabled());
  await user.click(open);
  await user.type(await screen.findByTestId("device-add-password"), "a long password");
  await user.click(screen.getByTestId("device-add-next"));
  await screen.findByTestId("device-add-code");
}

const clickNotification = () => act(async () => { window.dispatchEvent(new Event(NOTIFICATION_CLICK)); });
const cancels = () => fakeEngine.callsTo("deviceEnrollCancel").length;

beforeEach(async () => {
  localStorage.setItem("ghostly_app_settings", JSON.stringify({ lockScreen: { enabled: true, passwordHash: await hashPassword("a long password"), timeoutMinutes: 5 } }));
});

describe("Add a device while the app goes to another page", () => {
  it("a notification's chat at the code: the dialog stays over the chat with its code, and the pairing goes on; × still ends it", async () => {
    const engine = enrollment();
    const { user } = renderApp(<App />, { route: "/profile" });
    await toCode(user);

    await clickNotification();
    await screen.findByTestId("chat");
    expect(screen.queryByTestId("profile-devices")).toBeNull();
    expect(screen.getByTestId("device-add-code")).toHaveAttribute("data-code", waiting.code);
    // A few of the dialog's reads later, still the same code, still waiting.
    await act(() => new Promise((resolve) => setTimeout(resolve, 1_200)));
    expect(cancels()).toBe(0);
    expect(engine.now).toBe(waiting);
    expect(screen.getByTestId("device-add-status")).toHaveAttribute("data-step", "waiting");

    // The person's own close still ends it, as on Profile.
    await user.click(screen.getByRole("button", { name: "Close" }));
    await waitFor(() => expect(screen.queryByTestId("device-add")).toBeNull());
    expect(cancels()).toBe(1);
  });

  it("They match pressed, its answer still on the way: a notification's chat cancels nothing, and the dialog shows the device being added", async () => {
    const engine = enrollment();
    let answer!: (view: EnrollView) => void;
    fakeEngine.on("deviceEnrollConfirm", () => new Promise<EnrollView>((resolve) => { answer = resolve; }));
    const { user } = renderApp(<App />, { route: "/profile" });
    await toCode(user);
    engine.now = confirm;
    await user.click(await screen.findByTestId("device-add-match", {}, { timeout: 3_000 }));
    // × is refused while the grant may be going out.
    await user.click(screen.getByRole("button", { name: "Close" }));
    expect(screen.getByTestId("device-add")).toBeInTheDocument();

    await clickNotification();
    await screen.findByTestId("chat");
    expect(cancels()).toBe(0);
    engine.now = adding;
    await act(async () => { answer(adding); });
    expect(await screen.findByTestId("device-add-adding")).toHaveTextContent("Pixel");
    expect(cancels()).toBe(0);
  });

  it("Adding: × and Escape do nothing, a notification's chat cancels nothing either, and the dialog ends on the device added", async () => {
    const engine = enrollment();
    fakeEngine.on("deviceEnrollConfirm", () => { engine.now = adding; return adding; });
    const { user } = renderApp(<App />, { route: "/profile" });
    await toCode(user);
    engine.now = confirm;
    await user.click(await screen.findByTestId("device-add-match", {}, { timeout: 3_000 }));
    await screen.findByTestId("device-add-adding");

    await user.click(screen.getByRole("button", { name: "Close" }));
    await user.keyboard("{Escape}");
    expect(screen.getByTestId("device-add-adding")).toBeInTheDocument();
    expect(cancels()).toBe(0);

    await clickNotification();
    await screen.findByTestId("chat");
    expect(screen.getByTestId("device-add-adding")).toBeInTheDocument();
    expect(cancels()).toBe(0);
    // The engine ends the step on its own: the person sees the device added, over the chat.
    engine.now = { role: "inviter", step: "done", device: "Pixel", published: true };
    expect(await screen.findByTestId("device-add-done", {}, { timeout: 3_000 })).toHaveTextContent("Pixel");
    await user.click(screen.getByRole("button", { name: "Done" }));
    await waitFor(() => expect(screen.queryByTestId("device-add")).toBeNull());
    expect(cancels()).toBe(0);
  });
});

describe("Add a device while another address reaches the page", () => {
  afterEach(() => { history.replaceState(null, "", "#/"); });

  // The extension's notification opens its chat by changing the app tab's fragment (`showApp(route)`), as a link put in
  // the address does: a popstate onto an entry with no layer on it, which closes the open layers. That is no answer.
  it("a chat's address at the code leaves the dialog open over the chat, nothing cancelled; × still ends it", async () => {
    history.replaceState(null, "", "#/profile");
    const engine = enrollment();
    const user = userEvent.setup();
    render(<HashRouter><SettingsProvider><I18nProvider><App /></I18nProvider></SettingsProvider></HashRouter>);
    await toCode(user);
    await waitFor(() => expect(typeof (history.state as Record<string, unknown> | null)?.ghostlyLayer).toBe("number"));

    // `location.hash = ...` as a browser does it (happy-dom fires no popstate for it): a new entry, then a popstate.
    await act(async () => {
      history.pushState(null, "", `#${chatPath("casper")}`);
      dispatchEvent(new PopStateEvent("popstate", { state: null }));
      await new Promise((resolve) => setTimeout(resolve, 100));
    });
    await screen.findByTestId("chat");
    expect(screen.getByTestId("device-add-code")).toHaveAttribute("data-code", waiting.code);
    expect(cancels()).toBe(0);
    expect(engine.now).toBe(waiting);

    await user.click(screen.getByRole("button", { name: "Close" }));
    await waitFor(() => expect(screen.queryByTestId("device-add")).toBeNull());
    expect(cancels()).toBe(1);
  });

  // A call answered while its chat is not on screen moves to it (Chat.tsx's Accept): the app's own move, which first
  // goes back off the open layers' entries. Add a device is only on Profile, so the ringing chat is never the one shown.
  it("a call answered at Adding: the app moves to the call's chat, the dialog stays on Adding over it, nothing cancelled", async () => {
    history.replaceState(null, "", "#/profile");
    const engine = enrollment();
    fakeEngine.on("deviceEnrollConfirm", () => { engine.now = adding; return adding; });
    const user = userEvent.setup();
    render(<HashRouter><SettingsProvider><I18nProvider><App /></I18nProvider></SettingsProvider></HashRouter>);
    await toCode(user);
    engine.now = confirm;
    await user.click(await screen.findByTestId("device-add-match", {}, { timeout: 3_000 }));
    await screen.findByTestId("device-add-adding");
    await waitFor(() => expect(typeof (history.state as Record<string, unknown> | null)?.ghostlyLayer).toBe("number"));

    await act(async () => { window.dispatchEvent(new Event(CALL_ANSWERED)); await new Promise((resolve) => setTimeout(resolve, 200)); });
    await screen.findByTestId("chat");
    expect(location.hash).toBe(`#${chatPath("casper")}`);
    expect(screen.getByTestId("device-add-adding")).toBeInTheDocument();
    expect(cancels()).toBe(0);
    engine.now = { role: "inviter", step: "done", device: "Pixel", published: true };
    await screen.findByTestId("device-add-done", {}, { timeout: 3_000 });
    expect(cancels()).toBe(0);
  });
});
