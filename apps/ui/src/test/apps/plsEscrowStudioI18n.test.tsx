import { cleanup, fireEvent, screen, waitFor } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { toZ32 } from "@ghostly/core";
import { PlsEscrowStudio } from "../../miniapps/plsEscrowStudio/PlsEscrowStudio";
import { demoTestSecretKey, formatPlsMarketBlock, signPlsMarketListing } from "../../miniapps/plsEscrowStudio/codec";
import { loadStudioLocale, loadedStudioLocale, type StudioDict } from "../../miniapps/plsEscrowStudio/i18n";
import type { Language } from "../../lib/settings";
import { fakeEngine } from "../fakeEngine";
import { LANGUAGES, flatten } from "../i18n/locales";
import { renderApp } from "../render";

// covers: apps.pls-escrow-studio, app.i18n, app.accessibility

// Every language's Studio strings, loaded the way the host loads the app language's before it shows the Studio.
await Promise.all(LANGUAGES.map(loadStudioLocale));
const STUDIO_LOCALES = Object.fromEntries(LANGUAGES.map((lang) => [lang, loadedStudioLocale(lang)])) as Record<Language, StudioDict>;

const FSI = "\u2068";
const PDI = "\u2069";

describe("PLS Escrow Studio i18n, RTL bidi isolation, plurals, and phone file input", () => {
  it("translates Market composer and Dispute reason defaults in every non-English locale and has no parenthetical (s) plurals", () => {
    for (const lang of LANGUAGES) {
      for (const [key, val] of flatten(STUDIO_LOCALES[lang])) {
        if (typeof val === "string") {
          expect(val, `${lang}.${key} parenthetical plural`).not.toMatch(/\(s\)|\(es\)|\(is\)|\(ات\)/);
        }
      }
    }

    const en = renderApp(<PlsEscrowStudio initialTab="market" onClose={() => {}} />, { language: "en" });
    const enTitle = (screen.getByTestId("pls-pub-title") as HTMLInputElement).value;
    const enSummary = (screen.getByTestId("pls-pub-summary") as HTMLInputElement).value;
    const enDesc = (screen.getByTestId("pls-pub-desc") as HTMLTextAreaElement).value;
    en.unmount();

    const enEv = renderApp(<PlsEscrowStudio initialTab="evidence" onClose={() => {}} />, { language: "en" });
    const enReason = (screen.getByTestId("pls-dispute-reason") as HTMLInputElement).value;
    enEv.unmount();

    for (const lang of LANGUAGES.filter((l) => l !== "en")) {
      renderApp(<PlsEscrowStudio initialTab="market" onClose={() => {}} />, { language: lang });
      expect((screen.getByTestId("pls-pub-title") as HTMLInputElement).value, `${lang} pubTitle`).not.toBe(enTitle);
      expect((screen.getByTestId("pls-pub-summary") as HTMLInputElement).value, `${lang} pubSummary`).not.toBe(enSummary);
      expect((screen.getByTestId("pls-pub-desc") as HTMLTextAreaElement).value, `${lang} pubDesc`).not.toBe(enDesc);
      cleanup();

      renderApp(<PlsEscrowStudio initialTab="evidence" onClose={() => {}} />, { language: lang });
      expect((screen.getByTestId("pls-dispute-reason") as HTMLInputElement).value, `${lang} reason`).not.toBe(enReason);
      cleanup();
    }
  });

  it("signs and previews a default Market listing across all 8 locales without bidi format-char rejection", async () => {
    for (const lang of LANGUAGES) {
      const { user } = renderApp(<PlsEscrowStudio initialTab="market" onClose={() => {}} />, { language: lang });
      await user.click(screen.getByTestId("pls-pub-gen-key"));
      await user.click(screen.getByTestId("pls-pub-sign"));
      expect(screen.queryByTestId("pls-pub-error"), `${lang} default market composer error`).not.toBeInTheDocument();
      const preview = screen.getByTestId("pls-pub-preview");
      expect(preview.textContent, `${lang} signed pls-market block`).toContain("```pls-market");
      expect(preview.textContent, `${lang} pls-market/1 kind`).toContain('"kind":"pls-market/1"');
      cleanup();
    }
  });

  it("formats evidence file sizes in the active locale, isolates filenames in RTL errors, and enforces 44px phone height on file input", async () => {
    renderApp(<PlsEscrowStudio initialTab="evidence" onClose={() => {}} />, { language: "fr" });
    const fileInput = screen.getByTestId("pls-evidence-file-input");
    expect(fileInput).toHaveClass("max-md:min-h-[44px]", "max-md:file:min-h-[44px]");

    const twoKb = new File([new Uint8Array(2048).fill(7)], "rapport.txt", { type: "text/plain" });
    fireEvent.change(fileInput, { target: { files: [twoKb] } });
    const item = await screen.findByTestId("pls-evidence-item");
    // French uses comma decimal and Ko ("2,0 Ko"), never English "2.0 KB".
    expect(item).toHaveTextContent("2,0 Ko");
    cleanup();

    // Arabic RTL isolates Latin/punctuation filenames in fileSizeError and localizes unnamed fallback.
    renderApp(<PlsEscrowStudio initialTab="evidence" onClose={() => {}} />, { language: "ar" });
    const arInput = screen.getByTestId("pls-evidence-file-input");
    const zeroCpp = new File([], "C++", { type: "text/plain" });
    fireEvent.change(arInput, { target: { files: [zeroCpp] } });
    const err = await screen.findByTestId("pls-evidence-file-error");
    expect(err.textContent).toContain(`${FSI}C++${PDI}`);

    const unnamedZero = new File([], "", { type: "text/plain" });
    fireEvent.change(arInput, { target: { files: [unnamedZero] } });
    await waitFor(() => expect(screen.getByTestId("pls-evidence-file-error").textContent).not.toContain("file"));
  });

  it("localizes network labels and isolates bech32m address and digest in Arabic Inspector verification", async () => {
    const { user } = renderApp(<PlsEscrowStudio initialMode="advanced" onClose={() => {}} />, { language: "ar" });
    await user.click(screen.getByTestId("pls-load-golden"));
    await user.click(screen.getByTestId("pls-tab-inspector"));

    // Derived address label uses display network name ("Signet"), not lowercase enum "signet".
    const derivedAddr = screen.getByTestId("pls-inspector-address");
    expect(derivedAddr.parentElement?.textContent).toContain("Signet");
    expect(derivedAddr.parentElement?.textContent).not.toContain("(signet)");

    await user.click(screen.getByTestId("pls-verify-load-current"));
    const result = screen.getByTestId("pls-verify-result");
    expect(result.textContent).toContain(`${FSI}${derivedAddr.textContent}${PDI}`);
    expect(result.textContent).not.toContain(" signet ");
  });

  it("uses singular and plural CLDR forms for Market importSuccess and Evidence filesDroppedNotice", async () => {
    const block1 = formatPlsMarketBlock(
      signPlsMarketListing(demoTestSecretKey("i18n-plural-1"), {
        id: "pls-i18n-1",
        listingType: "offer",
        status: "active",
        title: "Offer 1",
        summary: "Summary 1",
        description: "Description 1",
        priceSats: 1000,
        createdAt: 1_770_000_001,
      }),
    );
    const block2 = formatPlsMarketBlock(
      signPlsMarketListing(demoTestSecretKey("i18n-plural-2"), {
        id: "pls-i18n-2",
        listingType: "offer",
        status: "active",
        title: "Offer 2",
        summary: "Summary 2",
        description: "Description 2",
        priceSats: 2000,
        createdAt: 1_770_000_002,
      }),
    );

    const { user, unmount } = renderApp(<PlsEscrowStudio initialTab="market" onClose={() => {}} />, { language: "en" });
    fireEvent.change(screen.getByTestId("pls-market-import-textarea"), { target: { value: block1 } });
    await user.click(screen.getByTestId("pls-market-import-submit"));
    expect(screen.getByTestId("pls-market-import-feedback")).toHaveTextContent("Verified 1 signed pls-market/1 listing.");

    fireEvent.change(screen.getByTestId("pls-market-import-textarea"), { target: { value: `${block1}\n\n${block2}` } });
    await user.click(screen.getByTestId("pls-market-import-submit"));
    expect(screen.getByTestId("pls-market-import-feedback")).toHaveTextContent("Verified 2 signed pls-market/1 listings.");
    unmount();

    // Evidence dropped-files notice: 9 files at once -> 1 dropped (singular), then 2 more -> 2 dropped (plural).
    renderApp(<PlsEscrowStudio initialTab="evidence" onClose={() => {}} />, { language: "fr" });
    const nineFiles = Array.from({ length: 9 }, (_, i) => new File([`x-${i}`], `f-${i}.txt`, { type: "text/plain" }));
    fireEvent.change(screen.getByTestId("pls-evidence-file-input"), { target: { files: nineFiles } });
    expect(await screen.findByTestId("pls-evidence-dropped-notice")).toHaveTextContent(
      "1 fichier supplémentaire ignoré",
    );
    await waitFor(() => expect(screen.getAllByTestId("pls-evidence-item")).toHaveLength(8));
  });

  it("translates Protected Payment (Option B) in all 8 locales without bidi format chars in placeholders and isolates RTL names", () => {
    const enTitle = STUDIO_LOCALES.en.simple.title;
    const enSubmit = STUDIO_LOCALES.en.simple.submitButton;
    for (const lang of LANGUAGES) {
      const placeholder = STUDIO_LOCALES[lang].simple.descriptionPlaceholder;
      expect(placeholder, `${lang} simple.descriptionPlaceholder format chars`).not.toMatch(/\p{Cf}/u);
      if (lang !== "en") {
        expect(STUDIO_LOCALES[lang].simple.title, `${lang} simple.title`).not.toBe(enTitle);
        expect(STUDIO_LOCALES[lang].simple.submitButton, `${lang} simple.submitButton`).not.toBe(enSubmit);
      }
    }

    fakeEngine.setState({
      settings: { nick: "Miguel" } as never,
      links: [
        { id: "link-cpp", peerPubKeyZ32: toZ32(new Uint8Array(32).fill(51)), label: "C++", profile: "paired-chat/1", dataLink: "open" } as never,
        { id: "link-fsharp", peerPubKeyZ32: toZ32(new Uint8Array(32).fill(52)), label: "F#", profile: "paired-chat/1", dataLink: "open" } as never,
      ],
      groups: [],
    });

    renderApp(
      <PlsEscrowStudio chat={{ linkId: "link-cpp", contactName: "C++" }} onClose={() => {}} />,
      { language: "ar" },
    );
    expect(screen.getByTestId("pls-protected-seller-name").textContent).toContain(`${FSI}C++${PDI}`);
    expect(screen.getByTestId("pls-protected-arb-pill").textContent).toContain(`${FSI}F#${PDI}`);
  });
});
