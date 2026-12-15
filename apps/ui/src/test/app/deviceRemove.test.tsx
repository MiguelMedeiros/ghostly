import { describe, expect, it, vi } from "vitest";
import { act, screen, waitFor, within } from "@testing-library/react";
import type { DeviceSetView } from "@ghostly/browser/devices/links";
import type { WalletView } from "@ghostly/browser/shared/types";
import { DevicesSection } from "../../components/devices/DevicesSection";
import { LostChecklist } from "../../components/devices/RemoveDeviceDialog";
import { DeviceStandby } from "../../components/DeviceStandby";
import { listNames, lostWalletLines, reenrollHere } from "../../lib/devices";
import { removeProfileHere } from "../../lib/profileData";
import { renderApp } from "../render";
// covers: devices.remove, devices.remove.own-set

/** happy-dom has no <dialog> modal; the dialog only needs to open. */
HTMLDialogElement.prototype.showModal ??= function (this: HTMLDialogElement) { this.open = true; };

vi.mock("../../lib/devices", async (original) => ({ ...(await original<typeof import("../../lib/devices")>()), reenrollHere: vi.fn() }));
vi.mock("../../lib/profileData", async (original) => ({ ...(await original<typeof import("../../lib/profileData")>()), removeProfileHere: vi.fn() }));

const DESKTOP = "D".repeat(43), PHONE = "P".repeat(43), TABLET = "T".repeat(43);
const activeSet = (patch: Partial<DeviceSetView> = {}): DeviceSetView => ({
  state: "active",
  devices: [
    { key: DESKTOP, name: "Desktop", slot: 0, self: true, active: true },
    { key: PHONE, name: "Phone", slot: 1, self: false, active: false, status: "connecting" },
    { key: TABLET, name: "Tablet", slot: 2, self: false, active: false, status: "live" },
  ],
  ...patch,
});

describe("Remove, on the active device", () => {
  it("asks first, says what it means, and removes the device by its key", async () => {
    const { user, engine } = renderApp(<DevicesSection />);
    engine.on("deviceSet", () => activeSet());
    engine.on("deviceRemove", () => activeSet({ devices: activeSet().devices.slice(0, 2), waiting: [{ key: PHONE, name: "Phone" }] }));
    // Every other device has Remove in its menu, live or not.
    expect(await screen.findAllByTestId("device-menu")).toHaveLength(2);
    await user.click(screen.getAllByTestId("device-menu")[1]);
    await user.click(screen.getByTestId("device-remove-open"));
    const dialog = screen.getByTestId("device-remove");
    expect(dialog).toHaveTextContent("Remove Tablet?");
    expect(dialog).toHaveTextContent("It can no longer take this profile.");
    await user.click(screen.getByTestId("device-remove-go"));
    await waitFor(() => expect(engine.callsTo("deviceRemove")).toEqual([{ key: TABLET }]));
    const removed = await screen.findByTestId("device-removed");
    expect(removed).toHaveTextContent("Tablet");
    expect(removed).toHaveTextContent("Removed");
  });

  it("a device that still holds files a move left for later says so, and Get them now fetches them before the remove", async () => {
    const { user, engine } = renderApp(<DevicesSection />);
    let devices = activeSet().devices.map((device) => (device.key === TABLET ? { ...device, later: { count: 1, bytes: 70 * 1024 * 1024 } } : device));
    engine.on("deviceSet", () => activeSet({ devices }));
    engine.on("deviceFetchLeftFiles", () => activeSet({ devices }));
    await user.click((await screen.findAllByTestId("device-menu"))[1]);
    await user.click(screen.getByTestId("device-remove-open"));
    const later = screen.getByTestId("device-remove-later");
    expect(later).toHaveTextContent("70 MB of large files are still only on Tablet.");
    expect(later).toHaveTextContent("If you remove it first, they're lost.");
    await user.click(within(later).getByTestId("device-remove-fetch"));
    await waitFor(() => expect(engine.callsTo("deviceFetchLeftFiles")).toEqual([{ key: TABLET }]));
    expect(await screen.findByTestId("device-remove-fetching")).toHaveTextContent("Keep Ghostly open on both devices.");
    // Fetched: the next read of the set no longer lists them, and the warning goes. Remove was there all along.
    devices = activeSet().devices;
    await waitFor(() => expect(screen.queryByTestId("device-remove-later")).toBeNull(), { timeout: 5_000 });
    expect(engine.callsTo("deviceRemove")).toEqual([]);
    expect(screen.getByTestId("device-remove-go")).toBeEnabled();
  });

  it("a device with nothing left for later shows no such warning", async () => {
    const { user, engine } = renderApp(<DevicesSection />);
    engine.on("deviceSet", () => activeSet());
    await user.click((await screen.findAllByTestId("device-menu"))[1]);
    await user.click(screen.getByTestId("device-remove-open"));
    expect(screen.getByTestId("device-remove")).toBeInTheDocument();
    expect(screen.queryByTestId("device-remove-later")).toBeNull();
  });

  it("once the device is removed, the keyboard focus is on its Removed row, not on the page", async () => {
    const { user, engine } = renderApp(<DevicesSection />);
    let devices = activeSet().devices;
    engine.on("deviceSet", () => activeSet({ devices }));
    engine.on("deviceRemove", () => { devices = devices.slice(0, 2); return activeSet({ devices }); });
    await user.click((await screen.findAllByTestId("device-menu"))[1]);
    await user.click(screen.getByTestId("device-remove-open"));
    await user.click(screen.getByTestId("device-remove-go"));
    const removed = await screen.findByTestId("device-removed");
    // The ⋮ that opened the dialog went with the Tablet's row.
    await waitFor(() => expect(screen.getAllByTestId("device-row")).toHaveLength(2), { timeout: 3_000 });
    await waitFor(() => expect(removed).toHaveFocus());
    expect(removed).toHaveTextContent("Tablet");
  });

  it("the removed device's row goes in the same render as its Removed row comes, not at the next read of the set", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "setTimeout"] });
    try {
      const { engine } = renderApp(<DevicesSection />);
      let devices = activeSet().devices;
      engine.on("deviceSet", () => activeSet({ devices }));
      engine.on("deviceRemove", () => { devices = devices.slice(0, 2); return activeSet({ devices }); });
      const later = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
      await later(0);
      const tablet = screen.getAllByTestId("device-row")[2];
      expect(within(tablet).getByTestId("device-move")).toHaveTextContent("Move to Tablet");
      act(() => within(tablet).getByTestId("device-menu").click());
      act(() => screen.getByTestId("device-remove-open").click());
      act(() => screen.getByTestId("device-remove-go").click());
      // deviceRemove answered; the 3-second read of the set has not come yet.
      await later(0);
      expect(screen.getByTestId("device-removed")).toHaveTextContent("Tablet");
      expect(screen.getAllByTestId("device-row").map((row) => row.textContent)).not.toContainEqual(expect.stringContaining("Tablet"));
      expect(screen.queryAllByTestId("device-move")).toHaveLength(0);
      expect(screen.getAllByTestId("device-menu")).toHaveLength(1);
      // The next read says the same: still one Removed row and no Tablet row.
      await later(3_000);
      expect(screen.getAllByTestId("device-row")).toHaveLength(2);
      expect(screen.getAllByTestId("device-removed")).toHaveLength(1);
    } finally { vi.useRealTimers(); }
  });

  it("says why it could not, and changes nothing", async () => {
    const { user, engine } = renderApp(<DevicesSection />);
    engine.on("deviceSet", () => activeSet());
    engine.on("deviceRemove", () => { throw new Error("remove-busy: The profile is moving. Try again after it."); });
    await user.click((await screen.findAllByTestId("device-menu"))[0]);
    await user.click(screen.getByTestId("device-remove-open"));
    await user.click(screen.getByTestId("device-remove-go"));
    expect(await screen.findByTestId("device-remove-error")).toHaveTextContent("Something else is changing your devices.");
  });

  it("Remove keeps the keyboard focus while it goes, takes no second press, and keeps it when refused", async () => {
    let refuse!: (error: Error) => void;
    const { user, engine } = renderApp(<DevicesSection />);
    engine.on("deviceSet", () => activeSet());
    engine.on("deviceRemove", () => new Promise((_, reject) => { refuse = reject; }));
    await user.click((await screen.findAllByTestId("device-menu"))[0]);
    await user.click(screen.getByTestId("device-remove-open"));
    const go = screen.getByTestId("device-remove-go");
    const lost = screen.getByTestId("device-remove-lost");
    act(() => go.focus());
    await user.keyboard("{Enter}");
    expect(engine.callsTo("deviceRemove")).toHaveLength(1);
    // Busy, not disabled: a disabled button would drop the focus to the page, and leave it there on a refusal.
    expect(go).toHaveFocus();
    expect(go).toBeEnabled();
    expect(go).toHaveAttribute("aria-busy", "true");
    expect(lost).toBeEnabled();
    expect(lost).toHaveAttribute("aria-disabled", "true");
    await user.keyboard("{Enter}");
    await user.click(lost);
    expect(engine.callsTo("deviceRemove")).toHaveLength(1);
    expect(screen.queryByTestId("device-lost")).toBeNull();
    act(() => go.focus());
    await act(async () => { refuse(new Error("remove-busy: The profile is moving. Try again after it.")); });
    expect(await screen.findByTestId("device-remove-error")).toHaveTextContent("Something else is changing your devices.");
    expect(go).not.toHaveAttribute("aria-busy");
    expect(lost).not.toHaveAttribute("aria-disabled");
    expect(go).toHaveFocus();
  });

  /** Remove of the Tablet, which holds 70 MB left for later; Get them now answers as `fetch` says. */
  const toLater = async (fetch: () => Promise<DeviceSetView>) => {
    const rendered = renderApp(<DevicesSection />);
    const devices = activeSet().devices.map((device) => (device.key === TABLET ? { ...device, later: { count: 1, bytes: 70 * 1024 * 1024 } } : device));
    rendered.engine.on("deviceSet", () => activeSet({ devices }));
    rendered.engine.on("deviceFetchLeftFiles", fetch);
    await rendered.user.click((await screen.findAllByTestId("device-menu"))[1]);
    await rendered.user.click(screen.getByTestId("device-remove-open"));
    const dialog = screen.getByTestId("device-remove");
    const live = () => [...dialog.querySelectorAll<HTMLElement>("[role=status], [aria-live]")];
    return { ...rendered, dialog, live, button: within(dialog).getByTestId("device-remove-fetch") };
  };

  it("Get them now keeps the keyboard focus while it fetches, and its line is said from a live line there before the press", async () => {
    const { user, engine, live, button } = await toLater(() => new Promise(() => {}));
    const before = live();
    act(() => button.focus());
    await user.keyboard("{Enter}");
    expect(engine.callsTo("deviceFetchLeftFiles")).toEqual([{ key: TABLET }]);
    // Busy, not swapped for its line: gone, it would drop the focus to the page.
    expect(button).toBeInTheDocument();
    expect(button).toHaveFocus();
    expect(button).toHaveAttribute("aria-disabled", "true");
    const fetching = await screen.findByTestId("device-remove-fetching");
    expect(fetching).toHaveTextContent("Getting them. Keep Ghostly open on both devices.");
    const saying = live().filter((region) => region.contains(fetching));
    expect(saying).toHaveLength(1);
    expect(before).toContain(saying[0]);
    // A second press while it fetches does nothing.
    await user.keyboard("{Enter}");
    expect(engine.callsTo("deviceFetchLeftFiles")).toHaveLength(1);
  });

  it("Get them now refused: the button is usable again with the focus still on it, and the refusal is said once", async () => {
    let refuse!: (error: Error) => void;
    const { user, engine, dialog, live, button } = await toLater(() => new Promise((_, reject) => { refuse = reject; }));
    act(() => button.focus());
    await user.keyboard("{Enter}");
    await screen.findByTestId("device-remove-fetching");
    await act(async () => { refuse(new Error("Tablet is not on.")); });
    const notice = await screen.findByTestId("device-remove-fetch-error");
    expect(notice).toHaveTextContent("Tablet is not on.");
    expect(screen.queryByTestId("device-remove-fetching")).toBeNull();
    expect(button).toHaveFocus();
    expect(button).not.toHaveAttribute("aria-disabled");
    expect(button).not.toHaveAttribute("aria-busy");
    // Its own alert says it; no live line says it a second time.
    expect(within(dialog).getAllByRole("alert")).toEqual([notice]);
    expect(live().filter((region) => region.textContent?.includes("Tablet is not on."))).toEqual([]);
    await user.keyboard("{Enter}");
    expect(engine.callsTo("deviceFetchLeftFiles")).toHaveLength(2);
  });

  it("Get them now that has to wait says so from the live line, as no alert does", async () => {
    let refuse!: (error: Error) => void;
    const { user, dialog, live, button } = await toLater(() => new Promise((_, reject) => { refuse = reject; }));
    const before = live();
    await user.click(button);
    await screen.findByTestId("device-remove-fetching");
    await act(async () => { refuse(new Error("Timed out connecting to the peer")); });
    const notice = await screen.findByTestId("device-remove-fetch-error");
    expect(notice).toHaveAttribute("data-tone", "wait");
    expect(within(dialog).queryByRole("alert")).toBeNull();
    const saying = live().filter((region) => region.contains(notice));
    expect(saying).toHaveLength(1);
    expect(before).toContain(saying[0]);
    expect(button).not.toHaveAttribute("aria-disabled");
  });

  it("Lost or stolen shows the checklist first, then removes the device", async () => {
    const { user, engine } = renderApp(<DevicesSection />);
    engine.on("deviceSet", () => activeSet());
    engine.on("deviceRemove", () => activeSet());
    await user.click((await screen.findAllByTestId("device-menu"))[0]);
    await user.click(screen.getByTestId("device-remove-open"));
    await user.click(screen.getByTestId("device-remove-lost"));
    expect(screen.getByTestId("device-lost")).toHaveTextContent("Lost or stolen?");
    expect(screen.getByTestId("device-lost-chats")).toHaveTextContent("Pair each chat again");
    await user.click(screen.getByTestId("device-lost-remove"));
    await waitFor(() => expect(engine.callsTo("deviceRemove")).toEqual([{ key: PHONE }]));
  });

  it("the checklist before a removal has Back to Remove, not a Done that ends with the device still in the set", async () => {
    const { user, engine } = renderApp(<DevicesSection />);
    engine.on("deviceSet", () => activeSet());
    await user.click((await screen.findAllByTestId("device-menu"))[0]);
    await user.click(screen.getByTestId("device-remove-open"));
    await user.click(screen.getByTestId("device-remove-lost"));
    expect(screen.queryByTestId("device-lost-done")).toBeNull();
    await user.click(screen.getByTestId("device-lost-back"));
    expect(screen.getByTestId("device-remove")).toHaveTextContent("Remove Phone?");
    expect(engine.callsTo("deviceRemove")).toEqual([]);
  });

  it("while Removing… runs, × and Escape do nothing, and a refusal is said in the dialog", async () => {
    const { user, engine } = renderApp(<DevicesSection />);
    engine.on("deviceSet", () => activeSet());
    let refuse!: () => void;
    engine.on("deviceRemove", () => new Promise((_, reject) => { refuse = () => reject(new Error("remove-busy: The profile is moving. Try again after it.")); }));
    await user.click((await screen.findAllByTestId("device-menu"))[0]);
    await user.click(screen.getByTestId("device-remove-open"));
    await user.click(screen.getByTestId("device-remove-go"));
    await screen.findByTestId("device-remove-busy");
    const dialog = screen.getByTestId("device-remove");
    await user.click(within(dialog).getByRole("button", { name: "Close" }));
    act(() => { dialog.dispatchEvent(new Event("cancel", { cancelable: true })); });
    expect(screen.getByTestId("device-remove")).toBe(dialog);
    act(() => refuse());
    expect(await screen.findByTestId("device-remove-error")).toHaveTextContent("Something else is changing your devices.");
  });

  it("while Removing… runs, Escape pressed again does not close it either, as a browser would close a modal dialog", async () => {
    // A browser's Escape on a modal <dialog> (HTML § close requests): its `cancel` may be prevented once; the next Escape
    // with no click between is not cancelable, and the dialog closes, whatever the page wants. Chromium 158, Firefox 159
    // and WebKit 27 all do this. Before, the second Escape closed it under the person while React still held it open.
    let prevented = false;
    const escape = (event: KeyboardEvent) => {
      const open = document.querySelector<HTMLDialogElement>("dialog[open]");
      if (event.key !== "Escape" || event.defaultPrevented || !open) return;
      if (!open.dispatchEvent(new Event("cancel", { cancelable: !prevented }))) { prevented = true; return; }
      open.close();
    };
    window.addEventListener("keydown", escape);
    try {
      const { user, engine } = renderApp(<DevicesSection />);
      engine.on("deviceSet", () => activeSet());
      let refuse!: () => void;
      engine.on("deviceRemove", () => new Promise((_, reject) => { refuse = () => reject(new Error("remove-busy: The profile is moving. Try again after it.")); }));
      await user.click((await screen.findAllByTestId("device-menu"))[0]);
      await user.click(screen.getByTestId("device-remove-open"));
      await user.click(screen.getByTestId("device-remove-go"));
      await screen.findByTestId("device-remove-busy");
      const dialog = screen.getByTestId<HTMLDialogElement>("device-remove");
      await user.keyboard("{Escape}{Escape}{Escape}");
      expect(dialog.open).toBe(true);
      act(() => refuse());
      expect(await screen.findByTestId("device-remove-error")).toHaveTextContent("Something else is changing your devices.");
      expect(dialog.open).toBe(true);
      // Once it answered, Escape closes it.
      await user.keyboard("{Escape}");
      await waitFor(() => expect(screen.queryByTestId("device-remove")).toBeNull());
    } finally { window.removeEventListener("keydown", escape); }
  });

  it("shows who has not taken the new secret yet, and makes a new device secret on request", async () => {
    const { user, engine } = renderApp(<DevicesSection />);
    engine.on("deviceSet", () => activeSet({ waiting: [{ key: PHONE, name: "Phone" }] }));
    engine.on("deviceNewSecret", () => activeSet());
    expect(await screen.findByTestId("device-waiting")).toHaveTextContent("Waiting for Phone to open Ghostly");
    await user.click(screen.getByTestId("device-secret-new"));
    await waitFor(() => expect(engine.callsTo("deviceNewSecret")).toHaveLength(1));
    expect(await screen.findByTestId("device-secret-done")).toHaveTextContent("New device secret made.");
  });

  it("after a takeover offers to remove the device that stopped, the checklist when it was lost, or not now", async () => {
    const { user, engine } = renderApp(<DevicesSection />);
    engine.on("deviceSet", () => activeSet({ secretOffer: { key: PHONE, device: "Phone", lost: true } }));
    engine.on("deviceSecretOfferDismiss", () => undefined);
    expect(await screen.findByTestId("device-secret-offer")).toHaveTextContent("You took over from Phone.");
    expect(screen.getByTestId("device-secret-offer-remove")).toHaveTextContent("Remove Phone");
    await user.click(screen.getByTestId("device-secret-offer-lost"));
    expect(screen.getByTestId("device-lost-remove")).toHaveTextContent("Remove Phone");
    await user.click(screen.getByTestId("device-lost-done"));
    await user.click(screen.getByTestId("device-secret-offer-dismiss"));
    await waitFor(() => expect(engine.callsTo("deviceSecretOfferDismiss")).toHaveLength(1));
  });

  it("once Not now takes the takeover's offer away, the keyboard focus goes to the stopped device's row, not to the page", async () => {
    let secretOffer: DeviceSetView["secretOffer"] = { key: PHONE, device: "Phone", lost: true };
    const { user, engine } = renderApp(<DevicesSection />);
    engine.on("deviceSet", () => activeSet({ ...(secretOffer && { secretOffer }) }));
    engine.on("deviceSecretOfferDismiss", () => { secretOffer = undefined; });
    await user.click(await screen.findByTestId("device-secret-offer-dismiss"));
    await waitFor(() => expect(screen.queryByTestId("device-secret-offer")).toBeNull(), { timeout: 5_000 });
    // The Phone is not connected: no Move to, so its ⋮.
    await waitFor(() => expect(within(screen.getAllByTestId("device-row")[1]).getByTestId("device-menu")).toHaveFocus());
  });

  it("once a new secret takes an unnamed offer away, the keyboard focus goes to Add a device", async () => {
    let secretOffer: DeviceSetView["secretOffer"] = { key: "X".repeat(43), device: "Old" };
    const { user, engine } = renderApp(<DevicesSection />);
    engine.on("deviceSet", () => activeSet({ ...(secretOffer && { secretOffer }) }));
    engine.on("deviceNewSecret", () => { secretOffer = undefined; return activeSet(); });
    await user.click(await screen.findByTestId("device-secret-offer-new"));
    await waitFor(() => expect(screen.queryByTestId("device-secret-offer")).toBeNull(), { timeout: 5_000 });
    expect(await screen.findByTestId("device-secret-done")).toHaveTextContent("New device secret made.");
    await waitFor(() => expect(screen.getByTestId("device-add-open")).toHaveFocus());
  });

  it("a Not now the engine refuses keeps the offer and the focus on Not now", async () => {
    const { user, engine } = renderApp(<DevicesSection />);
    engine.on("deviceSet", () => activeSet({ secretOffer: { key: PHONE, device: "Phone" } }));
    engine.on("deviceSecretOfferDismiss", () => { throw new Error("The device record could not be written"); });
    await user.click(await screen.findByTestId("device-secret-offer-dismiss"));
    await screen.findByTestId("device-secret-offer-error");
    expect(screen.getByTestId("device-secret-offer-dismiss")).toHaveFocus();
  });

  it("after a takeover, Remove and the checklist's Remove take out the device that stopped by its key, whatever the names", async () => {
    // A lost "Phone" (stopped) and another "Phone" listed before it.
    const OTHER = "O".repeat(43);
    const devices = [activeSet().devices[0], { key: OTHER, name: "Phone", slot: 1, self: false, active: false, status: "live" as const }, { ...activeSet().devices[1], slot: 2 }];
    for (const [i, via] of [["device-secret-offer-remove"], ["device-secret-offer-lost", "device-lost-remove"]].entries()) {
      const { user, engine, unmount } = renderApp(<DevicesSection />);
      engine.on("deviceSet", () => activeSet({ devices, secretOffer: { key: PHONE, device: "Phone", lost: true } }));
      engine.on("deviceRemove", () => activeSet({ devices }));
      await screen.findByTestId("device-secret-offer-remove");
      for (const testId of via) await user.click(screen.getByTestId(testId));
      await user.click(screen.getByTestId("device-remove-go"));
      await waitFor(() => expect(engine.callsTo("deviceRemove")).toEqual(Array(i + 1).fill({ key: PHONE })));
      unmount();
    }
  });

  it("removing the device a takeover stopped takes the offer away at once, with no New device secret until the next read", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "setTimeout"] });
    try {
      const { engine } = renderApp(<DevicesSection />);
      let devices = activeSet().devices;
      let secretOffer: DeviceSetView["secretOffer"] = { key: PHONE, device: "Phone", lost: true };
      engine.on("deviceSet", () => activeSet({ devices, ...(secretOffer && { secretOffer }) }));
      // The removal moves the set to a new secret, and that answers the offer (remove.ts).
      engine.on("deviceRemove", () => { devices = devices.filter((device) => device.key !== PHONE); secretOffer = undefined; return activeSet({ devices }); });
      const later = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
      await later(0);
      act(() => screen.getByTestId("device-secret-offer-remove").click());
      act(() => screen.getByTestId("device-remove-go").click());
      // deviceRemove answered; the 3-second read of the set has not come yet.
      await later(0);
      expect(screen.getByTestId("device-removed")).toHaveTextContent("Phone");
      expect(screen.queryByTestId("device-secret-offer")).toBeNull();
      expect(screen.queryByTestId("device-secret-offer-new")).toBeNull();
      await later(3_000);
      expect(screen.queryByTestId("device-secret-offer")).toBeNull();
      expect(engine.callsTo("deviceNewSecret")).toEqual([]);
    } finally { vi.useRealTimers(); }
  });

  it("after a takeover whose stopped device is not known, offers a new device secret and removes nothing by name", async () => {
    const { engine } = renderApp(<DevicesSection />);
    engine.on("deviceSet", () => activeSet({ secretOffer: { device: "Phone" } }));
    expect(await screen.findByTestId("device-secret-offer")).toHaveTextContent("You took over from another device.");
    expect(screen.queryByTestId("device-secret-offer-remove")).toBeNull();
    expect(screen.getByTestId("device-secret-offer-new")).toBeInTheDocument();
  });

  it("on a standby offers no Remove and no new secret", async () => {
    const { engine } = renderApp(<DevicesSection />);
    engine.on("deviceSet", () => ({ ...activeSet(), state: "standby", devices: activeSet().devices.map((d) => ({ ...d, self: d.key === PHONE, active: d.key === DESKTOP })) }));
    await waitFor(() => expect(screen.getAllByTestId("device-row")).toHaveLength(3));
    expect(screen.queryByTestId("device-remove-open")).toBeNull();
    expect(screen.queryByTestId("device-secret")).toBeNull();
  });

  it("Get them now pressed from the keyboard: fetched, its warning goes and the keyboard focus goes to Remove, not to the page", async () => {
    let fetched!: (set: DeviceSetView) => void;
    const { user, engine, dialog, button } = await toLater(() => new Promise((resolve) => { fetched = resolve; }));
    act(() => button.focus());
    await user.keyboard("{Enter}");
    await screen.findByTestId("device-remove-fetching");
    expect(button).toHaveFocus();
    // The focus as the warning leaves the page: moved later, by an effect after the commit, a check in between (a
    // loaded test run, a screen reader) found it on the page.
    const went = new Promise<Element | null>((resolve) => {
      const watch = new MutationObserver(() => {
        if (screen.queryByTestId("device-remove-later")) return;
        watch.disconnect();
        resolve(document.activeElement);
      });
      watch.observe(dialog, { childList: true, subtree: true });
    });
    // Fetched: the next read of the set no longer lists them, and the warning goes with the focused button.
    engine.on("deviceSet", () => activeSet());
    await act(async () => { fetched(activeSet()); });
    expect(await went).toBe(screen.getByTestId("device-remove-go"));
    expect(screen.getByTestId("device-remove-go")).toHaveFocus();
  });

  it("Get them now clicked with the focus elsewhere: fetched, the focus is not moved to Remove", async () => {
    const { engine, button } = await toLater(async () => activeSet());
    // A click that leaves the focus where it was, as a button's in Safari.
    act(() => (document.activeElement as HTMLElement | null)?.blur());
    act(() => button.click());
    await waitFor(() => expect(engine.callsTo("deviceFetchLeftFiles")).toEqual([{ key: TABLET }]));
    engine.on("deviceSet", () => activeSet());
    await waitFor(() => expect(screen.queryByTestId("device-remove-later")).toBeNull(), { timeout: 5_000 });
    expect(screen.getByTestId("device-remove-go")).not.toHaveFocus();
    expect(document.body).toHaveFocus();
  });
});

describe("the money checklist", () => {
  it("names each wallet the lost device could spend from, by kind", () => {
    const wallet = {
      wallets: [{ type: "cashu" }, { type: "arkade" }, { type: "usdt" }, { type: "lightning" }].map((w, i) => ({ id: String(i), network: "mainnet", config: {}, ...w })),
      networks: { mainnet: { lightnings: [
        { card: "cashu", name: "Cashu mints", providerId: "cashu-mint", isDefault: true },
        { card: "a", name: "My node", providerId: "lnd" },
        { card: "b", name: "Breez", providerId: "breez" },
        { card: "c", name: "Alby", providerId: "webln" },
      ] } },
    } as unknown as WalletView;
    expect(lostWalletLines(wallet)).toEqual({ cashu: true, phrase: ["Ark", "USDT", "Breez"], remote: ["My node"] });
    expect(lostWalletLines(undefined)).toEqual({ cashu: false, phrase: [], remote: [] });
  });

  it("asks to revoke Bitcoin Core's connection, not for a new wallet; BDK stays a phrase wallet", () => {
    const onchain = (networks: Partial<Record<"mainnet" | "testnet", string>>) => ({
      wallets: Object.keys(networks).map((network, i) => ({ id: String(i), type: "bitcoin", network, config: {} })),
      networks: Object.fromEntries(Object.entries(networks).map(([network, providerId]) => [network, { bitcoin: { providerId } }])),
    } as unknown as WalletView);
    expect(lostWalletLines(onchain({ mainnet: "bitcoind" }))).toEqual({ cashu: false, phrase: [], remote: ["Bitcoin"] });
    expect(lostWalletLines(onchain({ testnet: "bdk" }))).toEqual({ cashu: false, phrase: ["Bitcoin"], remote: [] });
    expect(lostWalletLines(onchain({ mainnet: "bitcoind", testnet: "bdk" }))).toEqual({ cashu: false, phrase: ["Bitcoin"], remote: ["Bitcoin"] });
  });

  it("starts with the storage keys only when storage is set up", async () => {
    const { engine } = renderApp(<LostChecklist onClose={() => {}} />);
    expect(screen.queryByTestId("device-lost-storage")).toBeNull();
    engine.update({ settings: { ...engine.state!.settings, holdStorage: { s3: { endpoint: "https://s3.test", region: "us-east-1", bucket: "b", accessKeyId: "k", secretAccessKey: "s" }, space: "x" } } as never });
    expect(await screen.findByTestId("device-lost-storage")).toHaveTextContent("Change your storage keys");
    expect(screen.getByTestId("device-lost-lines").firstElementChild).toBe(screen.getByTestId("device-lost-storage"));
    expect(screen.queryByTestId("device-lost-remove")).toBeNull();
  });

  it("Remove <device> keeps its space: the sentence is one inline piece inside the flex button", () => {
    renderApp(<LostChecklist device="Hunt Phone" onClose={() => {}} onRemove={() => {}} />);
    const button = screen.getByTestId("device-lost-remove");
    // In a flex box "Remove " and the name's <bdi> would be two flex items, and the item's trailing space is not drawn.
    expect([...button.childNodes].map((node) => node.nodeName)).toEqual(["SPAN"]);
    expect(button).toHaveTextContent("Remove Hunt Phone");
  });

  it("isolates the names given to Lightning cards: \"Alby (old)\" keeps its brackets in an Arabic line", async () => {
    const { engine } = renderApp(<LostChecklist onClose={() => {}} />);
    engine.update({ wallet: { wallets: [], networks: { mainnet: { lightnings: [
      { card: "a", name: "Alby (old)", providerId: "lnd" },
      { card: "b", name: "Breez (new)", providerId: "breez" },
    ] }, testnet: {} } } as unknown as WalletView });
    const remote = await screen.findByTestId("device-lost-lightning");
    expect(remote).toHaveTextContent("Alby (old): revoke the connection at your node");
    expect(remote.querySelector("bdi")).toHaveTextContent(/^Alby \(old\)$/);
    expect(screen.getAllByTestId("device-lost-phrase").map((line) => line.querySelector("bdi")?.textContent)).toEqual(["Breez (new)"]);
  });
});

describe("the standby screen after a removal", () => {
  it("a device that took the new secret shows the list once; OK and This is wrong go to the engine", async () => {
    const { user, engine } = renderApp(<DeviceStandby gate={{ state: "standby", activeDevice: "Desktop", notice: ["Desktop", "Phone"] }} />);
    engine.on("deviceSetNoticeSeen", () => undefined);
    engine.on("deviceTakeoverInfo", () => ({ offered: false }));
    expect(screen.getByTestId("device-set-notice-title")).toHaveTextContent("Your devices are now: Desktop and Phone");
    expect(screen.getByTestId("device-set-notice")).toHaveTextContent("If this list looks wrong, do not use this device.");
    await user.click(screen.getByTestId("device-set-notice-ok"));
    await user.click(screen.getByTestId("device-set-notice-wrong"));
    await waitFor(() => expect(engine.callsTo("deviceSetNoticeSeen")).toEqual([{ wrong: false }, { wrong: true }]));
  });

  it("reads the turn again when the screen comes back to the front, at most every 30 seconds", async () => {
    const { engine } = renderApp(<DeviceStandby gate={{ state: "standby", activeDevice: "Desktop" }} />);
    engine.on("deviceTurnCheck", () => null);
    engine.on("deviceTakeoverInfo", () => ({ offered: false }));
    const now = Date.now();
    const clock = vi.spyOn(Date, "now").mockReturnValue(now + 5_000);
    window.dispatchEvent(new Event("focus"));
    expect(engine.callsTo("deviceTurnCheck")).toHaveLength(0);
    clock.mockReturnValue(now + 31_000);
    window.dispatchEvent(new Event("focus"));
    window.dispatchEvent(new Event("focus"));
    await waitFor(() => expect(engine.callsTo("deviceTurnCheck")).toHaveLength(1));
    clock.mockRestore();
  });

  it("reads the turn when the screen comes back to the front after the device clock went back, and keeps the 30 seconds after", async () => {
    const { engine } = renderApp(<DeviceStandby gate={{ state: "standby", activeDevice: "Desktop" }} />);
    engine.on("deviceTurnCheck", () => null);
    engine.on("deviceTakeoverInfo", () => ({ offered: false }));
    const now = Date.now() - 10 * 60_000 + 31_000;
    const clock = vi.spyOn(Date, "now").mockReturnValue(now);
    window.dispatchEvent(new Event("focus"));
    await waitFor(() => expect(engine.callsTo("deviceTurnCheck")).toHaveLength(1));
    clock.mockReturnValue(now + 5_000);
    window.dispatchEvent(new Event("focus"));
    expect(engine.callsTo("deviceTurnCheck")).toHaveLength(1);
    clock.mockReturnValue(now + 31_000);
    window.dispatchEvent(new Event("focus"));
    await waitFor(() => expect(engine.callsTo("deviceTurnCheck")).toHaveLength(2));
    clock.mockRestore();
  });

  it("a moving device names the device that finishes it", () => {
    renderApp(<DeviceStandby gate={{ state: "moving", activeDevice: "Desktop" }} />);
    expect(screen.getByTestId("device-standby-title")).toHaveTextContent("Almost there");
    expect(screen.getByTestId("device-standby")).toHaveTextContent("Open Ghostly on Desktop to finish.");
    expect(screen.queryByTestId("device-standby-reenroll")).toBeNull();
  });

  it("a moving device whose remover is gone: My other device is lost or broken makes a set of its own, and says the others are added again", async () => {
    const { user, engine } = renderApp(<DeviceStandby gate={{ state: "moving", activeDevice: "Desktop" }} />);
    engine.on("deviceTakeoverInfo", () => ({ offered: true, ownSet: true, device: "Desktop", copy: "frozen", password: true }));
    engine.on("deviceTakeover", () => ({ kind: "removed" }));
    await user.click(await screen.findByTestId("takeover-open"));
    expect(screen.getByTestId("takeover-open")).toHaveTextContent("My other device is lost or broken");
    expect(screen.getByTestId("takeover-own-set")).toHaveTextContent("Add your other devices again afterwards.");
    // Its devices are not lost by this: the question is not asked.
    expect(screen.queryByTestId("takeover-lost")).toBeNull();
    await user.type(screen.getByTestId("takeover-password"), "a long lock password");
    await user.type(screen.getByTestId("takeover-name"), "Desktop");
    await user.click(screen.getByTestId("takeover-go"));
    await waitFor(() => expect(engine.callsTo("deviceTakeover")).toEqual([{ password: "a long lock password", name: "Desktop", lost: false }]));
    expect(await screen.findByTestId("takeover-error")).toHaveTextContent("Another of your devices started over first.");
  });

  it("one that can accept nothing, and one removed, are added again from a new profile here", async () => {
    const first = renderApp(<DeviceStandby gate={{ state: "moving", activeDevice: "Tablet", reenroll: true }} />);
    expect(screen.getByTestId("device-standby-title")).toHaveTextContent("Your devices changed while this one was off");
    await first.user.click(screen.getByTestId("device-standby-reenroll"));
    expect(reenrollHere).toHaveBeenCalledOnce();
    first.unmount();
    renderApp(<DeviceStandby gate={{ state: "removed", activeDevice: "Desktop" }} />);
    expect(screen.getByTestId("device-standby-title")).toHaveTextContent("This device was removed");
    expect(screen.getByTestId("device-standby")).toHaveTextContent("Add it again from Desktop.");
    expect(screen.getByTestId("device-standby-reenroll")).toHaveTextContent("Add this device to my profile");
  });

  it("out of the set for good: the old set is not listed, its Active device is not the one in use now", async () => {
    const old = (): DeviceSetView => ({ state: "standby", devices: [
      { key: DESKTOP, name: "Desktop", slot: 0, self: false, active: true, status: "connecting" },
      { key: PHONE, name: "Phone", slot: 1, self: false, active: false, status: "connecting" },
      { key: TABLET, name: "Tablet", slot: 2, self: true, active: false },
    ] });
    const first = renderApp(<DeviceStandby gate={{ state: "moving", activeDevice: "Desktop" }} />);
    first.engine.on("deviceSet", old);
    // A move that goes on lists the set it belongs to.
    expect(await screen.findAllByTestId("device-standby-link")).toHaveLength(2);
    first.unmount();
    const { engine } = renderApp(<DeviceStandby gate={{ state: "moving", activeDevice: "Desktop", reenroll: true }} />);
    engine.on("deviceSet", old);
    await act(() => new Promise((resolve) => setTimeout(resolve, 50)));
    expect(screen.getByTestId("device-standby-reenroll")).toBeInTheDocument();
    expect(screen.queryByTestId("device-standby-links")).toBeNull();
  });

  it("removed while its screen is open: the keyboard focus on Use here goes to Add this device, not to the page", async () => {
    const { rerender } = renderApp(<DeviceStandby gate={{ state: "standby", activeDevice: "Desktop" }} />);
    act(() => screen.getByTestId("handoff-use-here").focus());
    rerender(<DeviceStandby gate={{ state: "removed", activeDevice: "Desktop" }} />);
    expect(screen.queryByTestId("handoff-use-here")).toBeNull();
    await waitFor(() => expect(screen.getByTestId("device-standby-reenroll")).toHaveFocus());
  });

  it("removed while the Use here dialog is open: the focus in its password goes to Add this device", async () => {
    const { user, rerender } = renderApp(<DeviceStandby gate={{ state: "standby", activeDevice: "Desktop" }} />);
    await user.click(screen.getByTestId("handoff-use-here"));
    const dialog = screen.getByTestId("handoff-use-here-dialog");
    const field = dialog.querySelector<HTMLElement>("input") ?? within(dialog).getAllByRole("button")[0]!;
    act(() => field.focus());
    rerender(<DeviceStandby gate={{ state: "removed", activeDevice: "Desktop" }} />);
    expect(screen.queryByTestId("handoff-use-here-dialog")).toBeNull();
    await waitFor(() => expect(screen.getByTestId("device-standby-reenroll")).toHaveFocus());
  });

  it("a screen that opens already removed leaves the focus where it is", async () => {
    renderApp(<DeviceStandby gate={{ state: "removed", activeDevice: "Desktop" }} />);
    await act(async () => {});
    expect(screen.getByTestId("device-standby-reenroll")).not.toHaveFocus();
  });

  it("removed, or out of the set for good: Remove this profile here takes the copy off this device, once the profile's name is typed", async () => {
    vi.mocked(removeProfileHere).mockReset().mockReturnValue(new Promise<void>(() => {}));
    const first = renderApp(<DeviceStandby gate={{ state: "moving", activeDevice: "Tablet", reenroll: true }} />);
    expect(screen.getByTestId("device-standby-remove-here")).toHaveTextContent("Remove this profile here");
    first.unmount();
    const { user } = renderApp(<DeviceStandby gate={{ state: "removed", activeDevice: "Desktop" }} />);
    await user.click(screen.getByTestId("device-standby-remove-here"));
    const dialog = screen.getByTestId("device-remove-here");
    expect(dialog).toHaveTextContent("Remove Personal from this device?");
    expect(dialog).toHaveTextContent("Your other devices keep the profile.");
    // The first profile stays on the list, empty.
    expect(dialog).toHaveTextContent("An empty profile takes its place here.");
    const go = within(dialog).getByTestId("device-remove-here-go");
    expect(go).toBeDisabled();
    await user.type(within(dialog).getByTestId("device-remove-here-name"), "Persona");
    expect(go).toBeDisabled();
    await user.click(go);
    expect(removeProfileHere).not.toHaveBeenCalled();
    await user.type(within(dialog).getByTestId("device-remove-here-name"), "l");
    await user.click(go);
    expect(removeProfileHere).toHaveBeenCalledOnce();
    expect(go).toHaveTextContent("Removing…");
  });

  it("Remove this profile here that fails says why, and the screen stays", async () => {
    vi.mocked(removeProfileHere).mockReset().mockRejectedValue(new Error("This profile is open in another window. Close it, then try again."));
    const { user } = renderApp(<DeviceStandby gate={{ state: "removed", activeDevice: "Desktop" }} />);
    await user.click(screen.getByTestId("device-standby-remove-here"));
    await user.type(screen.getByTestId("device-remove-here-name"), "Personal");
    await user.click(screen.getByTestId("device-remove-here-go"));
    expect(await screen.findByTestId("device-remove-here-error")).toBeInTheDocument();
    expect(screen.getByTestId("device-remove-here-go")).toHaveTextContent("Remove");
  });

  it("Escape and the × do nothing while Remove this profile here runs, so a failure that comes later is still said", async () => {
    let refuse = () => {};
    vi.mocked(removeProfileHere).mockReset().mockReturnValue(new Promise<void>((_, reject) => { refuse = () => reject(new Error("This profile is open in another window. Close it, then try again.")); }));
    const { user } = renderApp(<DeviceStandby gate={{ state: "removed", activeDevice: "Desktop" }} />);
    await user.click(screen.getByTestId("device-standby-remove-here"));
    await user.type(screen.getByTestId("device-remove-here-name"), "Personal");
    await user.click(screen.getByTestId("device-remove-here-go"));
    expect(screen.getByTestId("device-remove-here-go")).toHaveTextContent("Removing…");
    screen.getByTestId("device-remove-here").dispatchEvent(new Event("cancel", { cancelable: true }));
    await user.click(screen.getByRole("button", { name: "Close" }));
    expect(screen.getByTestId("device-remove-here")).toBeInTheDocument();
    act(() => refuse());
    expect(await screen.findByTestId("device-remove-here-error")).toBeInTheDocument();
  });

  it("a device still in the set, or one that may get back in, has no Remove this profile here", () => {
    for (const gate of [{ state: "standby" as const, activeDevice: "Desktop" }, { state: "moving" as const, activeDevice: "Desktop" }, { state: "superseded" as const, activeDevice: "Desktop" }]) {
      const view = renderApp(<DeviceStandby gate={gate} />);
      expect(screen.queryByTestId("device-standby-remove-here")).toBeNull();
      view.unmount();
    }
  });
});

describe("the forced takeover asks Lost or stolen?", () => {
  it("and says so to the engine", async () => {
    const { user, engine } = renderApp(<DeviceStandby gate={{ state: "standby", activeDevice: "Phone" }} />);
    engine.on("deviceTakeoverInfo", () => ({ offered: true, device: "Phone", copy: "frozen", password: true }));
    engine.on("deviceTakeover", () => ({ kind: "gated" }));
    await user.click(await screen.findByTestId("takeover-open"));
    await user.type(screen.getByTestId("takeover-password"), "a long lock password");
    await user.type(screen.getByTestId("takeover-name"), "Phone");
    await user.click(screen.getByTestId("takeover-lost-yes"));
    await user.click(screen.getByTestId("takeover-go"));
    await waitFor(() => expect(engine.callsTo("deviceTakeover")).toEqual([{ password: "a long lock password", name: "Phone", lost: true }]));
  });
});

describe("a list of names", () => {
  it("reads in the person's language", () => {
    expect(listNames(["Desktop", "Phone", "Tablet"], "en")).toBe("Desktop, Phone, and Tablet");
    expect(listNames(["Desktop"], "en")).toBe("Desktop");
  });
});
