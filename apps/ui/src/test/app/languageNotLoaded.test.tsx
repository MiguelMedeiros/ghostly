import { act, screen, waitFor, within } from "@testing-library/react";
import { Route, Routes } from "react-router-dom";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { BrowserHost } from "@ghostly/browser/host";
import type { FoundUpdate } from "../../lib/updates";

// covers: app.i18n

/**
 * A language is a file of its own, fetched when it is chosen: one that does not arrive (the network dropped, a deploy
 * replaced the files) is said on the Language row, and asked for again.
 */

/**
 * Settings on Appearance, in a fresh copy of the app whose Portuguese fails to load `failures` times. `found`: the
 * update the host's check answers (a deploy replaced this build), put in place by `install`.
 */
async function appWhosePortugueseFails(failures: number, found: FoundUpdate | null = null, install = vi.fn(() => Promise.resolve())) {
  // A fresh copy of the modules: the test setup loads every language into the shared one.
  vi.resetModules();
  const real = await vi.importActual<{ default: Record<string, unknown> }>("../../locales/pt/index.ts");
  let left = failures;
  vi.doMock("../../locales/pt/index.ts", () => {
    if (left-- > 0) throw new Error("Failed to fetch dynamically imported module");
    return real;
  });
  const [{ renderApp }, { Settings }, { LockScreenProvider }, { UpdateProvider }, { installFakeEngine, fakeEngine }, { loadSettings, saveSettings }] = await Promise.all([
    import("../render"), import("../../pages/Settings"), import("../../contexts/LockScreenContext"), import("../../contexts/UpdateContext"),
    import("../fakeEngine"), import("../../lib/settings"),
  ]);
  installFakeEngine();
  if (found) {
    (fakeEngine as BrowserHost).updates = { downloadUrl: "https://github.com/MiguelMedeiros/ghostly/releases", check: () => Promise.resolve(found), install };
    saveSettings({ ...loadSettings(), checkForUpdates: true });
  }
  return renderApp(
    <LockScreenProvider><UpdateProvider><Routes><Route path="/settings/:section?" element={<Settings />} /></Routes></UpdateProvider></LockScreenProvider>,
    { route: "/settings/appearance" },
  );
}

const choosePortuguese = async (user: Awaited<ReturnType<typeof appWhosePortugueseFails>>["user"]) => {
  await user.click(screen.getByTestId("settings-language"));
  await user.click(await screen.findByRole("option", { name: /Português/ }));
};

afterEach(() => {
  vi.doUnmock("../../locales/pt/index.ts");
  vi.restoreAllMocks();
});

describe("a language whose file does not load", () => {
  it("is said on the Language row, and Try again shows it", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const { user } = await appWhosePortugueseFails(1);
    await choosePortuguese(user);
    // Said in the language still on screen.
    const notice = await screen.findByTestId("settings-language-not-loaded");
    expect(notice).toHaveTextContent("Português could not be loaded");
    expect(screen.getByRole("heading", { name: "Appearance" })).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "Try again" }));
    expect(await screen.findByRole("heading", { name: "Aparência" })).toBeInTheDocument();
    expect(screen.queryByTestId("settings-language-not-loaded")).not.toBeInTheDocument();
  });

  it("gives the focus to the Language select when Try again brings it, not to the page", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const { user } = await appWhosePortugueseFails(1);
    await choosePortuguese(user);
    const retry = within(await screen.findByTestId("settings-language-not-loaded")).getByRole("button", { name: "Try again" });
    retry.focus();
    await user.keyboard("{Enter}");
    expect(await screen.findByRole("heading", { name: "Aparência" })).toBeInTheDocument();
    expect(screen.queryByTestId("settings-language-not-loaded")).not.toBeInTheDocument();
    expect(screen.getByTestId("settings-language")).toHaveFocus();
  });

  it("gives the focus to the Language select when it comes by itself while Reload has it", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const { user } = await appWhosePortugueseFails(2);
    await choosePortuguese(user);
    const notice = await screen.findByTestId("settings-language-not-loaded");
    await user.click(within(notice).getByRole("button", { name: "Try again" }));
    within(notice).getByRole("button", { name: "Reload" }).focus();
    act(() => { window.dispatchEvent(new Event("online")); });
    expect(await screen.findByRole("heading", { name: "Aparência" })).toBeInTheDocument();
    await waitFor(() => expect(screen.getByTestId("settings-language")).toHaveFocus());
  });

  it("leaves the focus where the person put it when the language comes by itself", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const { user } = await appWhosePortugueseFails(1);
    await choosePortuguese(user);
    const notice = await screen.findByTestId("settings-language-not-loaded");
    within(notice).getByRole("button", { name: "Try again" }).focus();
    // Tabbed out of the line onto the next control before the network came back.
    const motion = screen.getByTestId("settings-reduce-motion");
    motion.focus();
    act(() => { window.dispatchEvent(new Event("online")); });
    expect(await screen.findByRole("heading", { name: "Aparência" })).toBeInTheDocument();
    expect(motion).toHaveFocus();
  });

  it("is asked for again when the network is back", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const { user } = await appWhosePortugueseFails(1);
    await choosePortuguese(user);
    await screen.findByTestId("settings-language-not-loaded");

    act(() => { window.dispatchEvent(new Event("online")); });
    expect(await screen.findByRole("heading", { name: "Aparência" })).toBeInTheDocument();
    await waitFor(() => expect(screen.queryByTestId("settings-language-not-loaded")).not.toBeInTheDocument());
  });

  it("is asked for again when the window is shown again", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const { user } = await appWhosePortugueseFails(1);
    await choosePortuguese(user);
    await screen.findByTestId("settings-language-not-loaded");

    act(() => { document.dispatchEvent(new Event("visibilitychange")); });
    expect(await screen.findByRole("heading", { name: "Aparência" })).toBeInTheDocument();
  });

  it("once Try again has failed, offers Reload beside it, and reloads only into a page the server answers for", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const reload = vi.spyOn(window.location, "reload").mockImplementation(() => {});
    const fetched = vi.spyOn(globalThis, "fetch").mockImplementation(() => Promise.reject(new TypeError("Failed to fetch")));
    // Older Chromium keeps a failed import for as long as the page lives: asking again fails however good the connection is.
    const { user } = await appWhosePortugueseFails(Infinity);
    await choosePortuguese(user);
    const notice = await screen.findByTestId("settings-language-not-loaded");
    expect(within(notice).queryByRole("button", { name: "Reload" })).not.toBeInTheDocument();

    await user.click(within(notice).getByRole("button", { name: "Try again" }));
    const button = await within(notice).findByRole("button", { name: "Reload" });
    expect(within(notice).getByRole("button", { name: "Try again" })).toBeInTheDocument();

    // No connection: a reload would leave the browser's own error page, so the app stays and says why.
    await user.click(button);
    expect(await within(notice).findByText("Can't reach Ghostly's server. Check your connection, then reload.")).toHaveAttribute("role", "status");
    expect(fetched).toHaveBeenCalledWith(location.pathname, { method: "HEAD", cache: "no-store" });
    expect(reload).not.toHaveBeenCalled();
    expect(button).toHaveFocus();

    // A second press while the server is still asked sends no second request.
    let answer!: (response: Response) => void;
    fetched.mockImplementation(() => new Promise((resolve) => { answer = resolve; }));
    fetched.mockClear();
    await user.click(button);
    expect(button).toHaveAttribute("aria-disabled", "true");
    await user.click(button);
    expect(fetched).toHaveBeenCalledOnce();
    answer(new Response(null, { status: 200 }));
    await waitFor(() => expect(reload).toHaveBeenCalledOnce());
    expect(within(notice).queryByText("Can't reach Ghostly's server. Check your connection, then reload.")).not.toBeInTheDocument();
  });

  it("after a deploy, offers the new version's Reload on the row: this build's file is gone, so Try again never brings it", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const install = vi.fn(() => Promise.resolve());
    const { user } = await appWhosePortugueseFails(Infinity, { version: "1.2.0", build: "b2", apply: "reload" }, install);
    await choosePortuguese(user);
    const notice = await screen.findByTestId("settings-language-not-loaded");
    await waitFor(() => expect(notice).toHaveTextContent("Português needs the new version of Ghostly. Updating ends your calls and connections."));
    expect(within(notice).queryByRole("button", { name: "Try again" })).not.toBeInTheDocument();

    await user.click(within(notice).getByRole("button", { name: "Reload" }));
    expect(install).toHaveBeenCalledOnce();
  });

  it("says nothing when the language loads", async () => {
    const { user } = await appWhosePortugueseFails(0);
    await choosePortuguese(user);
    expect(await screen.findByRole("heading", { name: "Aparência" })).toBeInTheDocument();
    expect(screen.queryByTestId("settings-language-not-loaded")).not.toBeInTheDocument();
  });
});
