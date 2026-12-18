// covers: devices.screens, devices.enroll
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, configure, screen, waitFor } from "@testing-library/react";
import type { DeviceSetView } from "@ghostly/browser/devices/links";
import type { EnrollView } from "@ghostly/browser/devices/enroll";
import { DevicesSection } from "../../components/devices/DevicesSection";
import { AddDeviceHost } from "../../components/devices/AddDeviceHost";
import { DEVICE_SET_EVERY_MS } from "../../lib/devices";
import { hashPassword } from "../../lib/settings";
import { renderApp } from "../render";

/*
 * Add a device from the keys, the device added, the set now at its four: the dialog gives the keyboard focus back to
 * Add a device, which is off from then on. Off with `aria-disabled`, not `disabled`: a browser does not focus a
 * disabled button, and the focus ended on the page.
 */

// The lock password's hash runs before the code (about 200 ms idle, over a second on a busy runner).
configure({ asyncUtilTimeout: 10_000 });
vi.setConfig({ testTimeout: 30_000 });

/** happy-dom has no <dialog> modal; the dialog only needs to open. Like a browser, it gives a disabled button no focus. */
HTMLDialogElement.prototype.showModal ??= function (this: HTMLDialogElement) { this.open = true; };

const device = (name: string, slot: number) => ({ key: String(slot).repeat(43), name, slot, self: slot === 0, active: slot === 0, status: "live" as const });
const waiting: EnrollView = { role: "inviter", step: "waiting", code: "ghostly1zexample", expires: Math.floor(Date.now() / 1000) + 600 };

/** Add a device pressed from the keys on a set of `from` devices, the device added (the set then one more), the dialog open on Done. */
async function enrolled(from: number) {
  localStorage.setItem("ghostly_app_settings", JSON.stringify({ lockScreen: { enabled: true, passwordHash: await hashPassword("a long password"), timeoutMinutes: 5 } }));
  const names = ["MacBook", "iPhone", "iPad", "Linux"];
  let count = from;
  let view: EnrollView = waiting;
  const { user, engine } = renderApp(<><DevicesSection /><AddDeviceHost /></>);
  engine.on("deviceSet", () => ({ state: "active", devices: names.slice(0, count).map(device) }) as DeviceSetView);
  engine.on("deviceHandoffView", () => null);
  engine.on("deviceEnrollInvite", () => waiting);
  engine.on("deviceHandoffVerifier", () => undefined);
  engine.on("deviceEnrollView", () => view);
  const add = await screen.findByTestId("device-add-open");
  await waitFor(() => expect(add).toBeEnabled());
  add.focus();
  await user.keyboard("{Enter}");
  await user.type(await screen.findByTestId("device-add-password"), "a long password");
  await user.click(screen.getByTestId("device-add-next"));
  await screen.findByTestId("device-add-code");
  view = { role: "inviter", step: "done", device: names[from], published: true };
  count = from + 1;
  // The enrollment's and the set's next reads, now rather than up to 3 s of the test's time later.
  await act(() => vi.advanceTimersByTimeAsync(DEVICE_SET_EVERY_MS));
  await screen.findByTestId("device-add-done");
  await waitFor(() => expect(screen.getAllByTestId("device-row")).toHaveLength(from + 1));
  return { user, engine };
}

describe("Add a device once the set is full", () => {
  // The polls' intervals only: the password's hash, the dialog and the test's own waits keep the real clock.
  beforeEach(() => { vi.useFakeTimers({ shouldAdvanceTime: true, toFake: ["setInterval", "clearInterval"] }); });
  afterEach(() => { vi.useRealTimers(); });
  const closes = {
    Done: async (user: Awaited<ReturnType<typeof enrolled>>["user"]) => user.click(screen.getByRole("button", { name: "Done" })),
    "×": async (user: Awaited<ReturnType<typeof enrolled>>["user"]) => user.click(screen.getByRole("button", { name: "Close" })),
    Escape: async (user: Awaited<ReturnType<typeof enrolled>>["user"]) => user.keyboard("{Escape}"),
  };
  for (const [how, close] of Object.entries(closes)) {
    it(`the 4th device added, ${how} gives the focus back to Add a device, off, and pressing it opens nothing`, async () => {
      const { user, engine } = await enrolled(3);
      await close(user);
      await waitFor(() => expect(screen.queryByTestId("device-add")).toBeNull());
      const add = screen.getByTestId("device-add-open");
      expect(add).toHaveFocus();
      expect(add).toHaveAttribute("aria-disabled", "true");
      // Why it is off: the row's line, read with it.
      expect(add).toHaveAccessibleDescription("This profile has 4 devices, the most it can have.");
      const invites = engine.callsTo("deviceEnrollInvite").length;
      await user.keyboard("{Enter}");
      await user.click(add);
      expect(screen.queryByTestId("device-add")).toBeNull();
      expect(engine.callsTo("deviceEnrollInvite")).toHaveLength(invites);
      expect(add).toHaveFocus();
    });
  }

  it("the 3rd device added: Done gives the focus back to Add a device, still on, and it opens the dialog again", async () => {
    const { user } = await enrolled(2);
    await user.click(screen.getByRole("button", { name: "Done" }));
    await waitFor(() => expect(screen.queryByTestId("device-add")).toBeNull());
    const add = screen.getByTestId("device-add-open");
    expect(add).toHaveFocus();
    expect(add).not.toHaveAttribute("aria-disabled");
    expect(add).not.toHaveAccessibleDescription();
    await user.keyboard("{Enter}");
    expect(await screen.findByTestId("device-add")).toBeInTheDocument();
  });
});
