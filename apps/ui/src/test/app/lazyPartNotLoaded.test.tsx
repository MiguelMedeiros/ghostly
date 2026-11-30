import { screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

// covers: app.pwa.offline, app.navigation

async function setupFreshApp() {
  vi.resetModules();
  const [{ renderApp }, { ErrorBoundary }, { installFakeEngine, fakeEngine, registerDeferredTestPlatformHost, walletView }, { loadLocale }, { loadIdentityProviders }, { servicesPlatform }] =
    await Promise.all([
      import("../render"),
      import("../../components/ErrorBoundary"),
      import("../fakeEngine"),
      import("../../locales"),
      import("@ghostly/browser/proofs/load"),
      import("../../lib/platform"),
    ]);
  await Promise.all([loadLocale("en"), loadLocale("pt"), loadIdentityProviders()]);
  registerDeferredTestPlatformHost();
  installFakeEngine();
  const { servicesPlatform: freshPlatform } = await import("../../lib/platform");
  return { renderApp, ErrorBoundary, fakeEngine, walletView, servicesPlatform: freshPlatform ?? servicesPlatform };
}

afterEach(() => {
  vi.doUnmock("../../components/devices/CompanionSyncSection");
  vi.doUnmock("../../components/identities/AddIdentityDialog");
  vi.doUnmock("../../components/identities/ComposerIdentities");
  vi.doUnmock("../../components/wallet/LightningAddressPay");
  vi.doUnmock("../../components/identities/ContactIdentitiesPanel");
  vi.restoreAllMocks();
  localStorage.clear();
});

describe("lazy sub-surfaces whose chunk fails to load", () => {
  it("Profile's Companion Sync shows a local alert instead of crashing to app-error, and Try again loads it once online", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const warned = vi.spyOn(console, "warn").mockImplementation(() => {});

    let online = false;
    const loadAttempts = vi.fn();
    vi.doMock("../../components/devices/CompanionSyncSection", () => {
      loadAttempts();
      if (!online) throw new TypeError("Failed to fetch dynamically imported module");
      return {
        CompanionSyncSection: () => <section data-testid="companion-loaded">Companion ready</section>,
      };
    });

    const { renderApp, ErrorBoundary } = await setupFreshApp();
    const { Profile } = await import("../../pages/Profile");

    const { user } = renderApp(
      <ErrorBoundary>
        <Profile />
      </ErrorBoundary>,
      { route: "/profile" },
    );

    await user.click(screen.getByTestId("companion-open"));

    const notice = await screen.findByTestId("part-not-loaded");
    expect(notice).toHaveAttribute("role", "alert");
    expect(notice).toHaveTextContent("Part of Ghostly did not load.");
    expect(notice).toHaveTextContent("Check your connection, then try again.");
    expect(screen.queryByTestId("app-error")).not.toBeInTheDocument();
    expect(screen.getByTestId("profile-page")).toBeInTheDocument();
    expect(warned).toHaveBeenCalled();

    // Still offline: Try again keeps focus on the retry button and offers Reload alongside it.
    const retry = within(notice).getByTestId("part-not-loaded-retry");
    await user.click(retry);
    await waitFor(() => expect(loadAttempts).toHaveBeenCalledTimes(2));
    expect(within(notice).getByTestId("part-not-loaded-retry")).toHaveFocus();
    expect(within(notice).getByTestId("part-not-loaded-reload")).toBeInTheDocument();

    // Back online: Try again loads CompanionSyncSection in place without reloading the app.
    online = true;
    await user.keyboard("{Enter}");
    expect(await screen.findByTestId("companion-loaded")).toBeInTheDocument();
    expect(screen.queryByTestId("part-not-loaded")).not.toBeInTheDocument();
    expect(screen.queryByTestId("app-error")).not.toBeInTheDocument();
  });

  it("Reload checks reachability first, speaks the profile's language, and Close returns to Set up", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const reload = vi.spyOn(window.location, "reload").mockImplementation(() => {});
    let reachable = false;
    vi.spyOn(globalThis, "fetch").mockImplementation(() =>
      reachable ? Promise.resolve(new Response(null, { status: 200 })) : Promise.reject(new TypeError("Failed to fetch")),
    );

    vi.doMock("../../components/devices/CompanionSyncSection", () => {
      throw new TypeError("Failed to fetch dynamically imported module");
    });

    const { renderApp, ErrorBoundary } = await setupFreshApp();
    const { Profile } = await import("../../pages/Profile");

    const { user } = renderApp(
      <ErrorBoundary>
        <Profile />
      </ErrorBoundary>,
      { route: "/profile", language: "pt" },
    );

    await user.click(screen.getByTestId("companion-open"));
    const notice = await screen.findByTestId("part-not-loaded");
    expect(notice).toHaveTextContent("Uma parte do Ghostly não carregou.");

    await user.click(within(notice).getByTestId("part-not-loaded-retry"));
    const reloadBtn = await within(notice).findByTestId("part-not-loaded-reload");
    await user.click(reloadBtn);
    await waitFor(() => expect(reloadBtn).not.toHaveAttribute("aria-busy"));
    expect(reload).not.toHaveBeenCalled();

    // Close dismisses the failed Companion panel back to the Set up row.
    await user.click(within(notice).getByTestId("part-not-loaded-close"));
    expect(screen.queryByTestId("part-not-loaded")).not.toBeInTheDocument();
    expect(screen.getByTestId("companion-open")).toBeInTheDocument();

    // Reopening and pressing Reload once reachable reloads cleanly.
    reachable = true;
    await user.click(screen.getByTestId("companion-open"));
    const reopened = await screen.findByTestId("part-not-loaded");
    await user.click(within(reopened).getByTestId("part-not-loaded-reload"));
    await waitFor(() => expect(reload).toHaveBeenCalledOnce());
  });

  it("ComposerIdentities AddIdentityDialog chunk failure stays inside a dismissible dialog instead of crashing", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(console, "warn").mockImplementation(() => {});

    let online = false;
    vi.doMock("../../components/identities/AddIdentityDialog", () => {
      if (!online) throw new TypeError("Failed to fetch dynamically imported module");
      return {
        AddIdentityDialog: ({ onClose }: { onClose: () => void }) => (
          <div role="dialog" data-testid="add-identity-loaded">
            <button type="button" onClick={onClose}>Done</button>
          </div>
        ),
      };
    });

    const { renderApp, ErrorBoundary, fakeEngine } = await setupFreshApp();
    const { ComposerIdentityPicker } = await import("../../components/identities/ComposerIdentities");

    const peerKey = "p".repeat(52);
    fakeEngine.setState({
      links: [
        {
          id: "link-1",
          peerPubKeyZ32: peerKey,
          myPubKeyZ32: "m".repeat(52),
          dataLink: "open",
          pairing: { status: "ready" },
        } as never,
      ],
    });

    const { user } = renderApp(
      <ErrorBoundary>
        <ComposerIdentityPicker peerKey={peerKey} contact="Ana" onClose={() => {}} />
      </ErrorBoundary>,
    );

    const radios = screen.getAllByRole("radio");
    await user.click(radios[radios.length - 1]!);
    if (screen.queryByTestId("composer-identities-add")) {
      await user.click(screen.getByTestId("composer-identities-add"));
    }

    const dialog = await screen.findByTestId("part-not-loaded-dialog");
    expect(dialog).toHaveAttribute("role", "dialog");
    expect(screen.queryByTestId("app-error")).not.toBeInTheDocument();

    // Escape closes the failed dialog back to the identity deck.
    await user.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByTestId("part-not-loaded-dialog")).not.toBeInTheDocument());
    expect(screen.getByTestId("composer-identities")).toBeInTheDocument();

    // Reopening once online loads AddIdentityDialog directly.
    online = true;
    await user.click(screen.getByTestId("composer-identities-add"));
    expect(await screen.findByTestId("add-identity-loaded")).toBeInTheDocument();
  });

  it("InvoiceBubble LightningAddressPay chunk failure keeps the chat bubble intact and restores focus to Pay on Close", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(console, "warn").mockImplementation(() => {});

    vi.doMock("../../components/wallet/LightningAddressPay", () => {
      throw new TypeError("Failed to fetch dynamically imported module");
    });

    const { renderApp, ErrorBoundary, walletView, servicesPlatform } = await setupFreshApp();
    const [{ InvoiceBubble }, { findMoney }, { TEST_MINTS }, { mint }] = await Promise.all([
      import("../../components/InvoiceBubble"),
      import("../../lib/money"),
      import("@ghostly/browser/shared/mints"),
      import("../payments/fixtures"),
    ]);

    vi.spyOn(servicesPlatform!.wallet!, "getState").mockReturnValue(
      walletView({
        mode: "testnet",
        mints: [mint(TEST_MINTS[0], 5_000)],
        balance: 5_000,
      }) as never,
    );

    const money = findMoney("ana@example.com")!;
    const { user } = renderApp(
      <ErrorBoundary>
        <InvoiceBubble money={money} mine={false} />
      </ErrorBoundary>,
    );

    const payBtn = screen.getByTestId("lnurl-pay-open");
    await user.click(payBtn);

    const notice = await screen.findByTestId("part-not-loaded");
    expect(screen.queryByTestId("app-error")).not.toBeInTheDocument();
    expect(screen.getByTestId("lnurl-bubble")).toBeInTheDocument();

    await user.click(within(notice).getByTestId("part-not-loaded-close"));
    expect(screen.queryByTestId("part-not-loaded")).not.toBeInTheDocument();
    expect(screen.getByTestId("lnurl-pay-open")).toHaveFocus();
  });

  it("MessageInput ComposerIdentityPicker chunk failure opens as a modal dialog instead of squeezing the composer row, and Escape returns focus to +", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(console, "warn").mockImplementation(() => {});

    let online = false;
    vi.doMock("../../components/identities/ComposerIdentities", () => {
      if (!online) throw new TypeError("Failed to fetch dynamically imported module");
      return {
        ComposerIdentityPicker: ({ onClose }: { onClose: () => void }) => (
          <div role="dialog" data-testid="composer-identities-loaded">
            <button type="button" onClick={onClose}>Close identities</button>
          </div>
        ),
      };
    });

    const { renderApp, ErrorBoundary } = await setupFreshApp();
    const { MessageInput } = await import("../../components/MessageInput");

    const { user } = renderApp(
      <ErrorBoundary>
        <MessageInput
          onSend={async () => null}
          identities={{ peerKey: "p".repeat(52), contact: "Ana" }}
        />
      </ErrorBoundary>,
    );

    await user.click(screen.getByTestId("composer-more"));
    await user.click(await screen.findByTestId("composer-identities-button"));

    const dialog = await screen.findByTestId("part-not-loaded-dialog");
    expect(dialog).toHaveAttribute("role", "dialog");
    expect(dialog.closest(".composer-row")).toBeNull();
    expect(screen.queryByTestId("app-error")).not.toBeInTheDocument();

    // Escape dismisses the modal notice and restores focus to the + button.
    await user.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByTestId("part-not-loaded-dialog")).not.toBeInTheDocument());
    expect(screen.getByTestId("composer-more")).toHaveFocus();

    // Reopening from + once online loads ComposerIdentityPicker cleanly.
    online = true;
    await user.click(screen.getByTestId("composer-more"));
    await user.click(await screen.findByTestId("composer-identities-button"));
    expect(await screen.findByTestId("composer-identities-loaded")).toBeInTheDocument();
  });

  it("a chat's contact identities panel whose chunk fails keeps the chat, closes back to the header's marks, and loads on the next open", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(console, "warn").mockImplementation(() => {});

    let online = false;
    vi.doMock("../../components/identities/ContactIdentitiesPanel", () => {
      if (!online) throw new TypeError("Failed to fetch dynamically imported module");
      return {
        ContactIdentitiesPanel: ({ onClose }: { onClose: () => void }) => (
          <div role="dialog" data-testid="contact-identities-loaded">
            <button type="button" onClick={onClose}>Close identities</button>
          </div>
        ),
      };
    });

    const { renderApp, ErrorBoundary } = await setupFreshApp();
    const [{ Chat }, { saveSession }, { linkView }] = await Promise.all([
      import("../../pages/Chat"),
      import("../../lib/storage"),
      import("../fakeEngine"),
    ]);

    const peer = "peer".padEnd(52, "p");
    saveSession({ id: "chat-1", profile: "paired-chat/1", mySeedB64: "c2VlZA", peerPubKeyB64: peer, encKeyB64: "a2V5", label: "Ana", messages: [], createdAt: 1_700_000_000_000 });
    const { user, engine } = renderApp(
      <ErrorBoundary>
        <Chat sessionId="chat-1" visible onCallChange={() => {}} callLayer={null} />
      </ErrorBoundary>,
    );
    engine.on("ensureLink", () => ({ linkId: "link-1" })).on("setActiveLink", () => undefined).on("sendMessage", () => ({ error: null }));
    engine.update({ links: [linkView({ peerPubKeyZ32: peer, profile: "paired-chat/1", pairing: { status: "ready" } } as never)] });

    const marks = await screen.findByTestId("chat-identity-badges");
    await user.click(marks);

    const dialog = await screen.findByTestId("part-not-loaded-dialog");
    expect(dialog).toHaveAttribute("role", "dialog");
    expect(screen.queryByTestId("app-error")).not.toBeInTheDocument();
    expect(screen.getByTestId("chat-name")).toBeInTheDocument();

    // Escape closes the notice, the panel with it, and the keys are back on the header's marks.
    await user.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByTestId("part-not-loaded-dialog")).not.toBeInTheDocument());
    expect(screen.getByTestId("chat-identity-badges")).toHaveAttribute("aria-expanded", "false");
    expect(screen.getByTestId("chat-identity-badges")).toHaveFocus();

    // Online again, the next open loads the panel in place.
    online = true;
    await user.click(screen.getByTestId("chat-identity-badges"));
    expect(await screen.findByTestId("contact-identities-loaded")).toBeInTheDocument();
  }, 20_000);
});
