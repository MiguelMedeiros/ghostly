import { screen, waitFor } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { useSettings } from "../../contexts/SettingsContext";
import { PlsEscrowStudioHost } from "../../miniapps/PlsEscrowStudioHost";
import { loadedStudioLocale } from "../../miniapps/plsEscrowStudio/i18n";
import ar from "../../miniapps/plsEscrowStudio/i18n/ar.json";
import en from "../../miniapps/plsEscrowStudio/i18n/en.json";
import ja from "../../miniapps/plsEscrowStudio/i18n/ja.json";
import pt from "../../miniapps/plsEscrowStudio/i18n/pt.json";
import { renderApp } from "../render";

// covers: apps.pls-escrow-studio, app.i18n

function SwitchLanguage() {
  const { updateLanguage } = useSettings();
  return (
    <button type="button" data-testid="switch-to-ja" onClick={() => updateLanguage("ja")}>
      ja
    </button>
  );
}

describe("PLS Escrow Studio strings, one language at a time", () => {
  it("opens in Arabic once its strings arrive, never in English first, and loads Japanese when the app switches to it while open", async () => {
    // Nothing but English comes with the Studio: each other language is fetched when it is needed.
    expect(loadedStudioLocale("en")).toBeDefined();
    expect(loadedStudioLocale("ar")).toBeUndefined();
    expect(loadedStudioLocale("ja")).toBeUndefined();

    const { user } = renderApp(
      <>
        <SwitchLanguage />
        <PlsEscrowStudioHost initialMode="advanced" onClose={() => {}} />
      </>,
      { language: "ar" },
    );
    expect(screen.getByTestId("pls-escrow-studio-loading")).toBeInTheDocument();

    // The first frame of the Studio is already in Arabic: the host waited for the strings with the chunk.
    const banner = await screen.findByTestId("pls-testnet-banner");
    expect(banner).toHaveTextContent(ar.policyBannerTitle);
    expect(screen.getByRole("heading", { level: 2 })).toHaveTextContent(ar.title);
    expect(loadedStudioLocale("ar")).toBeDefined();
    expect(loadedStudioLocale("ja")).toBeUndefined();

    // Japanese is chosen with the Studio open: Arabic stays (no English, no raw keys) until Japanese is here.
    await user.click(screen.getByTestId("switch-to-ja"));
    expect(screen.getByTestId("pls-testnet-banner")).not.toHaveTextContent(en.policyBannerTitle);
    expect(screen.getByTestId("pls-testnet-banner")).not.toHaveTextContent("policyBannerTitle");
    await waitFor(() => expect(screen.getByTestId("pls-testnet-banner")).toHaveTextContent(ja.policyBannerTitle));
    expect(loadedStudioLocale("ja")).toBeDefined();
    expect(screen.getByTestId("pls-escrow-studio")).toBeInTheDocument();
  });

  it("opened again after the app's language changed, waits for that language's strings as the first open does", async () => {
    // The Studio's chunk came with the test above, shown last in Japanese; Portuguese was never asked for.
    expect(loadedStudioLocale("pt")).toBeUndefined();
    renderApp(<PlsEscrowStudioHost initialMode="advanced" onClose={() => {}} />, { language: "pt" });

    // No frame in Japanese (or English) before Portuguese is here: the loading view, then the Studio in Portuguese.
    expect(screen.queryByTestId("pls-testnet-banner")).not.toBeInTheDocument();
    expect(screen.getByTestId("pls-escrow-studio-loading")).toBeInTheDocument();
    const banner = await screen.findByTestId("pls-testnet-banner");
    expect(banner).toHaveTextContent(pt.policyBannerTitle);
    // The tab the focus lands on says its name in Portuguese.
    await waitFor(() => expect(document.activeElement).toHaveAttribute("role", "tab"));
    expect(document.activeElement).not.toHaveTextContent(ja.tabBuilder);
    expect(document.activeElement).toHaveTextContent(pt.tabBuilder);
  });
});
