import { screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

// covers: apps.pls-escrow-studio, app.mobile-layout, app.accessibility

async function setupFreshStudioHost() {
  vi.resetModules();
  const [{ renderApp }, { ErrorBoundary }, { installFakeEngine, registerDeferredTestPlatformHost }, { loadLocale }] =
    await Promise.all([
      import("../render"),
      import("../../components/ErrorBoundary"),
      import("../fakeEngine"),
      import("../../locales"),
    ]);
  await Promise.all([loadLocale("en"), loadLocale("ar"), loadLocale("pt")]);
  registerDeferredTestPlatformHost();
  installFakeEngine();
  return { renderApp, ErrorBoundary };
}

afterEach(() => {
  vi.doUnmock("../../miniapps/studioRegistry");
  vi.restoreAllMocks();
  localStorage.clear();
});

describe("PLS Escrow Studio modal host focus and chunk-load resilience", () => {
  it("moves initial focus onto the active Studio tab once the lazy Studio chunk finishes loading, and restores focus to opener on Escape", async () => {
    let resolveChunk!: (mod: typeof import("../../miniapps/plsEscrowStudio/PlsEscrowStudio")) => void;
    vi.doMock("../../miniapps/studioRegistry", async (importOriginal) => ({
      ...(await importOriginal<typeof import("../../miniapps/studioRegistry")>()),
      loadPlsEscrowStudio: () =>
        new Promise<typeof import("../../miniapps/plsEscrowStudio/PlsEscrowStudio")>((resolve) => {
          resolveChunk = resolve;
        }),
    }));

    const { renderApp, ErrorBoundary } = await setupFreshStudioHost();
    const realStudio = await import("../../miniapps/plsEscrowStudio/PlsEscrowStudio");
    const { PlsEscrowStudioHost } = await import("../../miniapps/PlsEscrowStudioHost");
    const { useState } = await import("react");

    function Launcher() {
      const [open, setOpen] = useState(false);
      return (
        <ErrorBoundary>
          <button type="button" data-testid="open-studio" onClick={() => setOpen(true)}>
            Open Studio
          </button>
          {open && <PlsEscrowStudioHost initialTab="market" onClose={() => setOpen(false)} />}
        </ErrorBoundary>
      );
    }

    const { user } = renderApp(<Launcher />);
    const opener = screen.getByTestId("open-studio");
    opener.focus();
    await user.keyboard("{Enter}");

    expect(screen.getByTestId("pls-escrow-studio-loading")).toBeInTheDocument();
    expect(screen.getByRole("dialog")).toHaveFocus();

    resolveChunk(realStudio);
    const activeTab = await screen.findByTestId("pls-tab-market");
    await waitFor(() => expect(activeTab).toHaveFocus());

    await user.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByTestId("pls-escrow-studio")).not.toBeInTheDocument());
    expect(opener).toHaveFocus();
  });

  it("shows a local retry alert inside the modal when loadPlsEscrowStudio fails instead of crashing the app to app-error", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const warned = vi.spyOn(console, "warn").mockImplementation(() => {});

    let online = false;
    const attempts = vi.fn();
    vi.doMock("../../miniapps/studioRegistry", async (importOriginal) => ({
      ...(await importOriginal<typeof import("../../miniapps/studioRegistry")>()),
      loadPlsEscrowStudio: async () => {
        attempts();
        if (!online) throw new TypeError("Failed to fetch dynamically imported module");
        return import("../../miniapps/plsEscrowStudio/PlsEscrowStudio");
      },
    }));

    const { renderApp, ErrorBoundary } = await setupFreshStudioHost();
    const { PlsEscrowStudioHost } = await import("../../miniapps/PlsEscrowStudioHost");
    const onClose = vi.fn();

    const { user } = renderApp(
      <ErrorBoundary>
        <div data-testid="behind-studio">Apps list</div>
        <PlsEscrowStudioHost onClose={onClose} />
      </ErrorBoundary>,
      { language: "pt" },
    );

    const alert = await screen.findByTestId("pls-studio-not-loaded");
    // Why, as an alert of its own; its Try again, Reload and Close are next to it, not read out as part of it.
    expect(within(alert).getByRole("alert")).toHaveTextContent("Uma parte do Ghostly não carregou.");
    expect(alert).toHaveTextContent("Uma parte do Ghostly não carregou.");
    expect(screen.queryByTestId("app-error")).not.toBeInTheDocument();
    expect(screen.getByTestId("behind-studio")).toBeInTheDocument();
    expect(warned).toHaveBeenCalled();

    // First retry while still offline keeps focus on Try again and reveals Reload.
    const retry = within(alert).getByTestId("pls-studio-retry");
    await user.click(retry);
    await waitFor(() => expect(attempts).toHaveBeenCalledTimes(2));
    expect(retry).toHaveFocus();
    expect(within(alert).getByTestId("pls-studio-reload")).toBeInTheDocument();

    // Safe-area padding guards iOS Dynamic Island / home indicator on both backdrop and dialog sheet.
    expect(screen.getByTestId("pls-escrow-studio-backdrop")).toHaveClass(
      "pt-[max(0.75rem,env(safe-area-inset-top))]",
    );
    expect(screen.getByRole("dialog")).toHaveClass(
      "pb-[max(0.75rem,env(safe-area-inset-bottom))]",
    );

    // Second retry once online mounts Protected Payment cleanly and focuses Close inside the modal.
    online = true;
    await user.keyboard("{Enter}");
    expect(await screen.findByTestId("pls-escrow-studio")).toBeInTheDocument();
    expect(screen.getByTestId("pls-protected-payment")).toBeInTheDocument();
    await waitFor(() => expect(screen.getByTestId("pls-studio-close")).toHaveFocus());
    expect(screen.queryByTestId("pls-studio-not-loaded")).not.toBeInTheDocument();
  });

  it("says each Try again that fails again as a new alert, the focus kept on Try again", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const attempts = vi.fn();
    vi.doMock("../../miniapps/studioRegistry", async (importOriginal) => ({
      ...(await importOriginal<typeof import("../../miniapps/studioRegistry")>()),
      loadPlsEscrowStudio: async () => {
        attempts();
        throw new TypeError("Failed to fetch dynamically imported module");
      },
    }));

    const { renderApp } = await setupFreshStudioHost();
    const { PlsEscrowStudioHost } = await import("../../miniapps/PlsEscrowStudioHost");
    const { user } = renderApp(<PlsEscrowStudioHost onClose={() => {}} />);

    const notLoaded = await screen.findByTestId("pls-studio-not-loaded");
    const retry = within(notLoaded).getByTestId("pls-studio-retry");
    let said = screen.getByRole("alert");
    expect(notLoaded).toContainElement(said);
    const words = said.textContent;
    expect(words).toContain("Part of Ghostly did not load.");
    // Each later try fails as the 1st did: the same words, each time a new alert, as the Apps page's Try again.
    for (let i = 2; i <= 4; i++) {
      await user.click(retry);
      await waitFor(() => expect(attempts).toHaveBeenCalledTimes(i));
      await waitFor(() => expect(screen.getByRole("alert")).not.toBe(said));
      const now = screen.getByRole("alert");
      expect(now.textContent).toBe(words);
      expect(retry).not.toHaveAttribute("aria-busy");
      expect(retry).toHaveFocus();
      said = now;
    }
    expect(screen.getByTestId("pls-studio-not-loaded")).toBe(notLoaded);
  });
});
