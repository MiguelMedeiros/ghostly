import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { act, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { toZ32 } from "@ghostly/core";
import { Apps } from "../../pages/Apps";
import { ChatAppsDialog } from "../../components/apps/ChatAppsDialog";
import { forgetAppsAvailable } from "../../lib/apps/flag";
import { forgetInstalledApps } from "../../lib/apps/installed";
import { setAppOpener } from "../../lib/apps/open";
import { BUILT_IN_STUDIO_MINIAPPS, PLS_ESCROW_STUDIO_ID, studioLauncherCopy } from "../../miniapps/studioRegistry";
import { PlsEscrowStudio } from "../../miniapps/plsEscrowStudio/PlsEscrowStudio";
import {
  WISP208_GOLDEN_VECTOR,
  buildStudioDisputePreview,
  buildStudioEvidenceFromBytes,
  demoTestSecretKey,
  escrowXonlyPubkeyFromSecret,
  extractPlsMarketBlocksFromText,
  formatPlsContractFile,
  formatPlsEscrowBlock,
  formatPlsMarketBlock,
  parsePlsEscrowBlock,
  reducePlsMarketListings,
  sha256HexUtf8,
  signPlsMarketListing,
  validateStudioPayoutInput,
  verifyEscrowRoleBind,
  verifyStudioDisputeSig,
  verifyStudioPayoutBind,
  type PlsMarketSourcedEntry,
} from "../../miniapps/plsEscrowStudio/codec";
import {
  loadStudioLocale,
  loadedStudioLocale,
  studioTranslatorFor,
  type StudioDict,
} from "../../miniapps/plsEscrowStudio/i18n";
import { formatAmount } from "../../lib/amount";
import type { Language } from "../../lib/settings";
import { fakeEngine } from "../fakeEngine";
import { LANGUAGES, flatten } from "../i18n/locales";
import { renderApp } from "../render";

// covers: apps.pls-escrow-studio, payments.escrow.protocol

// Every language's Studio strings, loaded the way the host loads the app language's before it shows the Studio: these
// tests render the Studio, and check its strings, in each.
await Promise.all(LANGUAGES.map(loadStudioLocale));
const STUDIO_LOCALES = Object.fromEntries(LANGUAGES.map((lang) => [lang, loadedStudioLocale(lang)])) as Record<Language, StudioDict>;

vi.mock("../../lib/apps/runnerCheck", () => ({
  runnerAvailable: vi.fn(async () => true),
  runnerPolicy: vi.fn(async () => true),
  forgetRunnerCheck: () => {},
  isRunnerPolicy: () => true,
}));

const STUDIO_I18N_DIR = join(
  fileURLToPath(import.meta.url),
  "../../../miniapps/plsEscrowStudio/i18n",
);

describe("PLS Escrow Studio lazy registration & i18n invariants", () => {
  it("registers PLS Escrow Studio in studioRegistry.ts without eagerly importing @ghostly/core/plsEscrow", () => {
    expect(BUILT_IN_STUDIO_MINIAPPS).toEqual([
      { id: PLS_ESCROW_STUDIO_ID, wisp: "208", version: "1.0.0" },
    ]);
    const registrySource = readFileSync(
      join(fileURLToPath(import.meta.url), "../../../miniapps/studioRegistry.ts"),
      "utf8",
    );
    expect(registrySource).not.toMatch(/from\s+["']@ghostly\/core/);
    expect(registrySource).toContain('import("./plsEscrowStudio/PlsEscrowStudio")');

    // Chat.tsx lazy-loads ChatAppsDialog so studioRegistry.ts stays out of first-load JS
    const chatSource = readFileSync(
      join(fileURLToPath(import.meta.url), "../../../pages/Chat.tsx"),
      "utf8",
    );
    expect(chatSource).toMatch(/lazyPart\(\(\)\s*=>\s*import\(["']\.\.\/components\/apps\/ChatAppsDialog["']\)/);
    expect(chatSource).not.toMatch(/^import\s+.*ChatAppsDialog/m);
    expect(chatSource).not.toContain("studioRegistry");
  });

  it("wires complete, placeholder-aligned, dash-clean translations across all 8 UI locales", () => {
    const enMap = flatten(STUDIO_LOCALES.en);
    expect(enMap.size).toBeGreaterThan(80);
    const placeholders = (text: string) => [...new Set(text.match(/\{\{\w+\}\}/g) ?? [])].sort();
    const pluralBase = (key: string) => /^(.+)_(zero|one|two|few|many|other)$/.exec(key)?.[1];

    for (const lang of LANGUAGES) {
      expect(studioLauncherCopy(lang).title.trim().length, lang).toBeGreaterThan(0);
      expect(STUDIO_LOCALES[lang], `${lang} Studio strings loaded`).toBeDefined();
      const map = flatten(STUDIO_LOCALES[lang]);
      const missing = [...enMap.keys()].filter((k) => {
        const val = map.get(k);
        return typeof val !== "string" || val.trim().length === 0;
      });
      expect(missing, `missing in ${lang}`).toEqual([]);

      const extra = [...map.keys()].filter((k) => !enMap.has(k) && !enMap.has(pluralBase(k) ?? ""));
      expect(extra, `extra in ${lang}`).toEqual([]);

      for (const [k, enVal] of enMap.entries()) {
        // A plural form is checked against its key below, as every language's forms are: Arabic's one reads "كتلة واحدة"
        // without the English "{{blocks}} block"'s number.
        if (enMap.has(pluralBase(k) ?? "")) continue;
        const locVal = String(map.get(k) ?? "");
        expect(placeholders(locVal), `${lang}.${k} placeholders`).toEqual(placeholders(String(enVal)));
        expect(locVal, `${lang}.${k} em/en dash`).not.toMatch(/[\u2014\u2013]/);
      }
      for (const [k, locVal] of map.entries()) {
        const base = pluralBase(k);
        if (!base || !enMap.has(base)) continue;
        const known = placeholders(String(enMap.get(base)));
        expect(placeholders(String(locVal)).filter((p) => !known.includes(p)), `${lang}.${k} placeholders its key does not fill`).toEqual([]);
        expect(String(locVal), `${lang}.${k} em/en dash`).not.toMatch(/[\u2014\u2013]/);
      }
    }

    // French NBSP rule before ? ! ; : »
    const frenchBreakable = /\s(?<![\u00a0\u202f])[?!;:»](?=$|[\s"'),.?!…»])|«\s(?<![\u00a0\u202f])/;
    const badFrench = [...flatten(STUDIO_LOCALES.fr)]
      .filter(([, val]) => typeof val === "string" && frenchBreakable.test(val))
      .map(([k]) => k);
    expect(badFrench).toEqual([]);

    // Raw invisible directional marks escaped in JSON files on disk
    const rawInvisible = readdirSync(STUDIO_I18N_DIR)
      .filter((f) => f.endsWith(".json"))
      .filter((f) => /[\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/.test(readFileSync(join(STUDIO_I18N_DIR, f), "utf8")));
    expect(rawInvisible).toEqual([]);
  });
});

describe("PLS Escrow Studio views, validation, Taproot derivation, market & evidence", () => {
  beforeEach(() => {
    forgetAppsAvailable();
    forgetInstalledApps();
    vi.stubEnv("VITE_APPS_TEST", "1");
    fakeEngine.appRunner = "/app-frame.html";
    setAppOpener(vi.fn(async () => {}));
    vi.spyOn(navigator, "userAgent", "get").mockReturnValue(
      "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/129.0 Safari/537.36",
    );
    fakeEngine.on("appList", () => []);
    fakeEngine.on("appBuiltIns", () => []);
    fakeEngine.on("appStoreList", () => []);
    fakeEngine.on("appCheckUpdates", () => []);
  });

  afterEach(() => {
    setAppOpener(null);
    forgetAppsAvailable();
    forgetInstalledApps();
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  it("opens lazily from the Apps page onto Protected Payment by default and toggles Developer tools", async () => {
    const { user } = renderApp(<Apps />);
    expect(await screen.findByTestId("apps-none")).toBeInTheDocument();
    expect(screen.getByTestId("studio-app-pls-escrow")).toBeInTheDocument();

    await user.click(screen.getByTestId("studio-app-pls-escrow-open"));
    expect(await screen.findByTestId("pls-escrow-studio")).toBeInTheDocument();
    const simpleView = screen.getByTestId("pls-protected-payment");
    expect(simpleView).toBeInTheDocument();
    expect(within(screen.getByTestId("pls-escrow-studio")).getByRole("heading", { level: 2 })).toHaveTextContent(
      "Protected Payment",
    );
    expect(simpleView.textContent).not.toMatch(/Taproot|2-of-3|CSV|x-only|Mutinynet|PSBT|WISP/i);

    await user.click(screen.getByTestId("pls-studio-dev-toggle"));
    expect(screen.getByTestId("pls-testnet-banner")).toHaveTextContent("Test networks only");

    await user.click(screen.getByTestId("pls-studio-close"));
    await waitFor(() => expect(screen.queryByTestId("pls-escrow-studio")).toBeNull());
  });

  it("derives the exact WISP 208 golden vector and blocks Mainnet bc1 / 1... / 3... payout addresses", async () => {
    const { user } = renderApp(<PlsEscrowStudio initialMode="advanced" onClose={() => {}} />);

    await user.click(screen.getByTestId("pls-load-golden"));
    expect(screen.getByTestId("pls-derived-address")).toHaveTextContent(WISP208_GOLDEN_VECTOR.expectedAddress);
    expect(screen.getByTestId("pls-derived-digest")).toHaveTextContent(WISP208_GOLDEN_VECTOR.expectedDigest);

    // Hard Mainnet rejection in both codec helper and live UI
    expect(validateStudioPayoutInput("bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t4", "signet")).toMatchObject({
      ok: false,
      code: "mainnet_disabled",
    });
    expect(validateStudioPayoutInput("1BoatSLRHtKNngkdXEeobR76b53LETtpyT", "signet")).toMatchObject({
      ok: false,
      code: "mainnet_disabled",
    });
    expect(validateStudioPayoutInput("3J98t1WpEZ73CNmQviecrnyiWrnqRhWNLy", "signet")).toMatchObject({
      ok: false,
      code: "mainnet_disabled",
    });

    fireEvent.change(screen.getByTestId("pls-input-buyer-address"), {
      target: { value: "bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t4" },
    });
    const alert = await screen.findByTestId("pls-builder-error");
    expect(alert).toHaveAttribute("data-error-code", "mainnet_disabled");
    expect(alert).toHaveTextContent("Mainnet addresses are blocked");
    // Raw error code + reason sit behind Notice's info button
    expect(screen.queryByTestId("pls-builder-error-notice-details")).toBeNull();
    await user.click(screen.getByTestId("pls-builder-error-notice-info"));
    expect(screen.getByTestId("pls-builder-error-notice-details")).toHaveTextContent("mainnet_disabled");
    expect(screen.queryByTestId("pls-derived-address")).toBeNull();

    // Clearing Mainnet address restores valid Signet derivation; CSV template switches to 4-leaf Taproot tree
    fireEvent.change(screen.getByTestId("pls-input-buyer-address"), { target: { value: "" } });
    expect(await screen.findByTestId("pls-derived-address")).toHaveTextContent(WISP208_GOLDEN_VECTOR.expectedAddress);

    await user.click(screen.getByTestId("pls-template-csv_split"));
    await user.click(screen.getByTestId("pls-tab-inspector"));
    expect(await screen.findByTestId("pls-leaf-cooperative")).toBeInTheDocument();
    expect(screen.getByTestId("pls-leaf-buyer_dispute")).toBeInTheDocument();
    expect(screen.getByTestId("pls-leaf-seller_dispute")).toBeInTheDocument();
    expect(screen.getByTestId("pls-leaf-csv_recovery")).toBeInTheDocument();
  });

  it("gives the keyboard focus to the tab a panel's button opens, not to the page's body", async () => {
    const { user } = renderApp(<PlsEscrowStudio initialMode="advanced" onClose={() => {}} />);

    // Builder → Open in Inspector: the button is hidden with the Builder's panel.
    screen.getByTestId("pls-jump-inspector").focus();
    await user.keyboard("{Enter}");
    expect(screen.getByTestId("pls-tab-inspector")).toHaveAttribute("aria-selected", "true");
    expect(screen.getByTestId("pls-tab-inspector")).toHaveFocus();

    // Market → an arbitrator's Select: back on the Builder, its tab has the focus.
    await user.click(screen.getByTestId("pls-tab-market"));
    await user.click(screen.getByTestId("pls-pub-sign"));
    const select = await screen.findByTestId("pls-select-arbitrator-pls-arb-signet-custom");
    select.focus();
    await user.keyboard("{Enter}");
    expect(screen.getByTestId("pls-tab-builder")).toHaveAttribute("aria-selected", "true");
    expect(screen.getByTestId("pls-tab-builder")).toHaveFocus();
  });

  it("names each evidence Remove after its item and keeps the keyboard focus in the list, not on the page's body", async () => {
    const { user } = renderApp(<PlsEscrowStudio initialTab="evidence" onClose={() => {}} />);
    const addStatement = async (name: string, text: string) => {
      fireEvent.change(screen.getByTestId("pls-evidence-stmt-name"), { target: { value: name } });
      fireEvent.change(screen.getByTestId("pls-evidence-stmt-text"), { target: { value: text } });
      await user.click(screen.getByTestId("pls-evidence-add-stmt"));
    };
    await addStatement("delivery.txt", "Delivered on time");
    await addStatement("receipt.txt", "Paid in full");
    expect(screen.getAllByTestId("pls-evidence-item")).toHaveLength(2);

    // Two Removes, each named with its item: not two identical "Remove" buttons.
    expect(screen.getByTestId("pls-evidence-remove-0")).toHaveAccessibleName(/^Remove .*delivery\.txt/);
    expect(screen.getByTestId("pls-evidence-remove-1")).toHaveAccessibleName(/^Remove .*receipt\.txt/);

    // Removing the first: the focus is on the next item's Remove, which now names the second statement.
    screen.getByTestId("pls-evidence-remove-0").focus();
    await user.keyboard("{Enter}");
    expect(screen.getAllByTestId("pls-evidence-item")).toHaveLength(1);
    expect(screen.getByTestId("pls-evidence-remove-0")).toHaveFocus();
    expect(screen.getByTestId("pls-evidence-remove-0")).toHaveAccessibleName(/^Remove .*receipt\.txt/);

    // Removing the last: the list is gone, the focus is on the control that adds files to it.
    await user.keyboard("{Enter}");
    expect(screen.getByTestId("pls-evidence-empty")).toBeInTheDocument();
    expect(screen.getByTestId("pls-evidence-file-input")).toHaveFocus();
    expect(document.activeElement).not.toBe(document.body);
  });

  it("verifies valid pls-escrow blocks and rejects tampered addresses in the Paste-to-Verify shield", async () => {
    const valid = formatPlsEscrowBlock({
      title: WISP208_GOLDEN_VECTOR.title,
      network: "signet",
      collateralType: "taproot-v0",
      amountSats: WISP208_GOLDEN_VECTOR.amountSats,
      termsHash: WISP208_GOLDEN_VECTOR.termsHash,
      buyerXonly: WISP208_GOLDEN_VECTOR.buyerXonly,
      sellerXonly: WISP208_GOLDEN_VECTOR.sellerXonly,
      arbitratorXonly: WISP208_GOLDEN_VECTOR.arbitratorXonly,
    });
    expect(parsePlsEscrowBlock(valid.block)).toMatchObject({
      ok: true,
      claimedAddress: WISP208_GOLDEN_VECTOR.expectedAddress,
      unsignedContractDigest: WISP208_GOLDEN_VECTOR.expectedDigest,
    });
    // minConfirmations is 1 to 144 (`ESCROW_LIMITS`), refused in the same words as before the constant
    const goldenParams = {
      title: WISP208_GOLDEN_VECTOR.title,
      network: "signet" as const,
      collateralType: "taproot-v0" as const,
      amountSats: WISP208_GOLDEN_VECTOR.amountSats,
      termsHash: WISP208_GOLDEN_VECTOR.termsHash,
      buyerXonly: WISP208_GOLDEN_VECTOR.buyerXonly,
      sellerXonly: WISP208_GOLDEN_VECTOR.sellerXonly,
      arbitratorXonly: WISP208_GOLDEN_VECTOR.arbitratorXonly,
    };
    expect(formatPlsEscrowBlock({ ...goldenParams, minConfirmations: 144 }).block).toContain('"minConfirmations": 144');
    for (const minConfirmations of [0, 145]) {
      expect(() => formatPlsEscrowBlock({ ...goldenParams, minConfirmations })).toThrow(/^minConfirmations must be 1\.\.144$/);
    }
    // Case 2: raw PLS version-0 contract JSON (Copy Contract JSON output) verifies cleanly including communication
    const contractFileJson = formatPlsContractFile({ ...valid.contract, signatures: {} });
    expect(parsePlsEscrowBlock(contractFileJson)).toMatchObject({
      ok: true,
      claimedAddress: WISP208_GOLDEN_VECTOR.expectedAddress,
      unsignedContractDigest: WISP208_GOLDEN_VECTOR.expectedDigest,
    });
    expect(
      parsePlsEscrowBlock(JSON.stringify({ ...JSON.parse(contractFileJson), communication: "bad" })),
    ).toMatchObject({
      ok: false,
      code: "invalid_frame",
    });

    // Tamper the claimed address to another valid bech32m Signet P2TR address (e.g. swapped buyer/seller order)
    const other = formatPlsEscrowBlock({
      title: WISP208_GOLDEN_VECTOR.title,
      network: "signet",
      collateralType: "taproot-v0",
      amountSats: WISP208_GOLDEN_VECTOR.amountSats,
      termsHash: WISP208_GOLDEN_VECTOR.termsHash,
      buyerXonly: WISP208_GOLDEN_VECTOR.sellerXonly,
      sellerXonly: WISP208_GOLDEN_VECTOR.buyerXonly,
      arbitratorXonly: WISP208_GOLDEN_VECTOR.arbitratorXonly,
    });
    const tamperedBlock = valid.block.replace(valid.derived.address, other.derived.address);

    // Block made from three foreign keys unrelated to the Builder draft
    const foreignBuyer = escrowXonlyPubkeyFromSecret(new Uint8Array(32).fill(0x41));
    const foreignSeller = escrowXonlyPubkeyFromSecret(new Uint8Array(32).fill(0x42));
    const foreignArb = escrowXonlyPubkeyFromSecret(new Uint8Array(32).fill(0x43));
    const foreignBlock = formatPlsEscrowBlock({
      title: "Foreign Keys Block",
      network: "signet",
      collateralType: "taproot-v0",
      amountSats: 60_000,
      termsHash: WISP208_GOLDEN_VECTOR.termsHash,
      buyerXonly: foreignBuyer,
      sellerXonly: foreignSeller,
      arbitratorXonly: foreignArb,
    });

    const { user } = renderApp(<PlsEscrowStudio initialMode="advanced" onClose={() => {}} />);
    await user.click(screen.getByTestId("pls-load-golden"));
    await user.click(screen.getByTestId("pls-tab-inspector"));
    await user.click(screen.getByTestId("pls-verify-load-current"));
    expect(screen.getByTestId("pls-verify-result")).toHaveAttribute("data-verified", "true");
    expect(screen.getByTestId("pls-verify-key-buyer")).toHaveTextContent(WISP208_GOLDEN_VECTOR.buyerXonly);
    expect(screen.getByTestId("pls-verify-key-status-buyer")).toHaveAttribute("data-matched", "true");
    expect(screen.getByTestId("pls-verify-key-status-seller")).toHaveAttribute("data-matched", "true");
    expect(screen.getByTestId("pls-verify-key-status-arbitrator")).toHaveAttribute("data-matched", "true");
    expect(screen.getByTestId("pls-verify-check-keys-note")).toBeInTheDocument();

    // Pasting a block of foreign keys shows all three role keys, marks them unmatched against Builder, and warns to check keys before funding
    fireEvent.change(screen.getByTestId("pls-verify-textarea"), { target: { value: foreignBlock.block } });
    await user.click(screen.getByTestId("pls-verify-submit"));
    expect(screen.getByTestId("pls-verify-result")).toHaveAttribute("data-verified", "true");
    expect(screen.getByTestId("pls-verify-key-buyer")).toHaveTextContent(foreignBuyer);
    expect(screen.getByTestId("pls-verify-key-seller")).toHaveTextContent(foreignSeller);
    expect(screen.getByTestId("pls-verify-key-arbitrator")).toHaveTextContent(foreignArb);
    expect(screen.getByTestId("pls-verify-key-status-buyer")).toHaveAttribute("data-matched", "false");
    expect(screen.getByTestId("pls-verify-key-status-seller")).toHaveAttribute("data-matched", "false");
    expect(screen.getByTestId("pls-verify-key-status-arbitrator")).toHaveAttribute("data-matched", "false");
    expect(screen.getByTestId("pls-verify-check-keys-note")).toHaveTextContent(
      "Check that your own key and the arbitrator you agreed on are listed before you fund.",
    );

    fireEvent.change(screen.getByTestId("pls-verify-textarea"), { target: { value: tamperedBlock } });
    await user.click(screen.getByTestId("pls-verify-submit"));
    const failed = screen.getByTestId("pls-verify-result");
    expect(failed).toHaveAttribute("data-verified", "false");
    expect(failed).toHaveAttribute("data-error-code", "address_mismatch");
    expect(failed).toHaveTextContent("Address verification failed. Do not fund this address.");

    // A recognised contract or envelope, two blocks in one paste, or any paste naming an address keeps the warning on `invalid_frame`.
    const badCommunication = JSON.stringify({ ...JSON.parse(contractFileJson), communication: "bad" });
    const noDocument = JSON.stringify({ ...valid.envelope, contract: { ...valid.envelope.contract, document: undefined } });
    const protoKey = JSON.stringify(valid.envelope).replace(/^\{/, '{"__proto__":{},');
    for (const paste of [
      badCommunication,
      `${valid.block}\n${other.block}`,
      noDocument,
      protoKey,
      `Fund ${other.derived.address} today`,
    ]) {
      fireEvent.change(screen.getByTestId("pls-verify-textarea"), { target: { value: paste } });
      await user.click(screen.getByTestId("pls-verify-submit"));
      const refused = screen.getByTestId("pls-verify-result");
      expect(refused).toHaveAttribute("data-error-code", "invalid_frame");
      expect(refused).toHaveTextContent("Address verification failed. Do not fund this address.");
    }
  });

  it("tells a paste that is not a pls-escrow block to paste the whole block, not that an address failed, and keeps Verify off while the paste is blank", async () => {
    const { user } = renderApp(<PlsEscrowStudio initialMode="advanced" onClose={() => {}} />);
    await user.click(screen.getByTestId("pls-tab-inspector"));

    const verify = screen.getByTestId("pls-verify-submit");
    expect(verify).toBeDisabled();
    fireEvent.change(screen.getByTestId("pls-verify-textarea"), { target: { value: " \n " } });
    expect(verify).toBeDisabled();

    for (const paste of ["hello", "```pls-market\n{}\n```", "```pls-escrow\n```"]) {
      fireEvent.change(screen.getByTestId("pls-verify-textarea"), { target: { value: paste } });
      await user.click(verify);
      const failed = screen.getByTestId("pls-verify-result");
      expect(failed).toHaveAttribute("data-error-code", "invalid_frame");
      expect(failed).toHaveTextContent("This is not a complete pls-escrow block.");
      expect(failed).not.toHaveTextContent("Do not fund");
    }
    // The code and the reason stay behind the ⓘ.
    await user.click(screen.getByTestId("pls-verify-error-notice-info"));
    expect(screen.getByTestId("pls-verify-error-notice-details")).toHaveTextContent("invalid_frame:");
  });

  it("refuses a ~6 MiB run of bech32 characters as invalid_frame without throwing, and clears an earlier verified result", async () => {
    // One long `tb1qqq…` run must not overflow the regex stack while the paste is scanned for an address.
    const huge = "tb1" + "q".repeat(6 * 1024 * 1024);
    let parsed: ReturnType<typeof parsePlsEscrowBlock> | undefined;
    expect(() => {
      parsed = parsePlsEscrowBlock(huge);
    }).not.toThrow();
    expect(parsed).toMatchObject({ ok: false, code: "invalid_frame" });
    expect(parsed).not.toHaveProperty("noBlock");

    const { user } = renderApp(<PlsEscrowStudio initialMode="advanced" onClose={() => {}} />);
    await user.click(screen.getByTestId("pls-load-golden"));
    await user.click(screen.getByTestId("pls-tab-inspector"));
    await user.click(screen.getByTestId("pls-verify-load-current"));
    expect(screen.getByTestId("pls-verify-result")).toHaveAttribute("data-verified", "true");

    fireEvent.change(screen.getByTestId("pls-verify-textarea"), { target: { value: huge } });
    fireEvent.click(screen.getByTestId("pls-verify-submit"));
    const refused = screen.getByTestId("pls-verify-result");
    expect(refused).toHaveAttribute("data-verified", "false");
    expect(refused).toHaveAttribute("data-error-code", "invalid_frame");
    expect(refused).toHaveTextContent("Address verification failed. Do not fund this address.");
  }, 20_000);

  it("names a payout field without its hint when it refuses a Mainnet address", async () => {
    renderApp(<PlsEscrowStudio initialMode="advanced" onClose={() => {}} />);
    fireEvent.change(screen.getByTestId("pls-input-seller-address"), {
      target: { value: "bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t4" },
    });
    const alert = await screen.findByTestId("pls-builder-error");
    expect(alert).toHaveTextContent("Mainnet addresses are blocked in Seller Payout Address.");
    expect(alert).not.toHaveTextContent("optional");
  });

  it("blocks Copy/Send on empty or sample keys, defers messagePage until Market opens, hides Select on demo arbitrators, and sends once 3 fresh keys are entered", async () => {
    const sent = vi.fn((_params: { linkId: string; text: string }) => ({ error: null }));
    fakeEngine.on("sendMessage", sent);
    const myPeerKey = toZ32(new Uint8Array(32).fill(31));
    const anaPeerKey = toZ32(new Uint8Array(32).fill(32));
    fakeEngine.setState({
      links: [
        {
          id: "link-1",
          peerPubKey: anaPeerKey,
          participationKey: myPeerKey,
          peerParticipationKey: anaPeerKey,
          dataLink: "ready",
        } as never,
      ],
      groups: [{ id: "group-1", name: "Builders", members: [] } as never],
    });
    const customSk = sha256HexUtf8("fresh-non-demo-arb-seed");
    const customSkBytes = new Uint8Array(32);
    for (let i = 0; i < 32; i++) customSkBytes[i] = Number.parseInt(customSk.slice(i * 2, i * 2 + 2), 16);
    const customSigned = signPlsMarketListing(customSkBytes, {
      id: "pls-demo-spoofed-prefix-99",
      listingType: "arbitrator",
      status: "active",
      title: "Mutinynet Rust Security Arbitrator",
      summary: "Fast deterministic Cargo & Tapscript review",
      description: "Testnet only.",
      priceSats: 2_200,
      ghostlyPeer: anaPeerKey,
      createdAt: 1_770_000_000,
    });
    fakeEngine.on("messagePage", () => ({
      messages: [{ id: "m1", linkId: "link-1", via: "datalink", text: formatPlsMarketBlock(customSigned), sender: "peer", timestamp: 1 }],
      more: false,
    }));

    const { user } = renderApp(<ChatAppsDialog linkId="link-1" name="Ana" onClose={() => {}} />);
    await user.click(await screen.findByTestId("chat-studio-pls-escrow-open"));
    expect(await screen.findByTestId("pls-escrow-studio")).toBeInTheDocument();

    // 1. Opens in Protected Payment mode with zero messagePage calls; switching to Developer tools -> Contract Builder also keeps messagePage deferred
    expect(fakeEngine.callsTo("messagePage")).toEqual([]);
    await user.click(screen.getByTestId("pls-studio-dev-toggle"));
    expect(fakeEngine.callsTo("messagePage")).toEqual([]);

    // 2. Right after opening (empty keys): Send and Copy are disabled
    expect(screen.getByTestId("pls-enter-keys-prompt")).toBeInTheDocument();
    expect(screen.getByTestId("pls-send-escrow-chat")).toBeDisabled();
    expect(screen.getByTestId("pls-copy-escrow-block")).toBeDisabled();
    expect(screen.getByTestId("pls-copy-contract-json")).toBeDisabled();

    // 3. After "Fill Sample Test Keys": warning shown, Send and Copy remain disabled
    await user.click(screen.getByTestId("pls-fill-demo-keys"));
    expect(screen.getByTestId("pls-sample-key-warning")).toBeInTheDocument();
    expect(screen.getByTestId("pls-send-escrow-chat")).toBeDisabled();
    expect(screen.getByTestId("pls-copy-escrow-block")).toBeDisabled();

    // 4. After "Load WISP 208 Golden Vector": warning shown, Send and Copy remain disabled
    await user.click(screen.getByTestId("pls-load-golden"));
    expect(screen.getByTestId("pls-sample-key-warning")).toBeInTheDocument();
    expect(screen.getByTestId("pls-send-escrow-chat")).toBeDisabled();
    expect(screen.getByTestId("pls-copy-escrow-block")).toBeDisabled();

    // 5. Enter two fresh non-sample client keys + a seeded demo arbitrator pubkey -> Send still disabled
    const freshBuyer = escrowXonlyPubkeyFromSecret(new Uint8Array(32).fill(0x11));
    const freshSeller = escrowXonlyPubkeyFromSecret(new Uint8Array(32).fill(0x22));
    const demoArbPub = escrowXonlyPubkeyFromSecret(demoTestSecretKey("arb-civic-desk"));
    fireEvent.change(screen.getByTestId("pls-input-buyer-key"), { target: { value: freshBuyer } });
    fireEvent.change(screen.getByTestId("pls-input-seller-key"), { target: { value: freshSeller } });
    fireEvent.change(screen.getByTestId("pls-input-arbitrator-key"), { target: { value: demoArbPub } });
    expect(screen.getByTestId("pls-sample-key-warning")).toBeInTheDocument();
    expect(screen.getByTestId("pls-send-escrow-chat")).toBeDisabled();
    expect(screen.getByTestId("pls-copy-escrow-block")).toBeDisabled();

    // 6. Opening Market triggers messagePage; seeded demo arbitrators have NO Select button, while real peer arbitrator (even with pls-demo- id prefix) is selectable & has no Demo badge
    await user.click(screen.getByTestId("pls-tab-market"));
    const pickBtn = await screen.findByTestId("pls-select-arbitrator-pls-demo-spoofed-prefix-99");
    expect(fakeEngine.callsTo("messagePage").length).toBeGreaterThan(0);
    expect(screen.queryByTestId("pls-select-arbitrator-pls-demo-arb-signet-1")).toBeNull();
    expect(screen.queryByTestId("pls-select-arbitrator-pls-demo-arb-agents-2")).toBeNull();
    expect(screen.getAllByTestId("pls-market-verified-badge").length).toBeGreaterThanOrEqual(4);

    // 7. Selecting the real non-demo arbitrator completes 3 fresh non-sample keys -> Send & Copy become enabled!
    await user.click(pickBtn);
    expect(await screen.findByTestId("pls-input-arbitrator-key")).toHaveValue(customSigned.authorXonly);
    expect(screen.getByTestId("pls-input-arbitrator-fee")).toHaveValue("2200");
    expect(screen.queryByTestId("pls-sample-key-warning")).toBeNull();
    expect(screen.getByTestId("pls-send-escrow-chat")).toBeEnabled();
    expect(screen.getByTestId("pls-copy-escrow-block")).toBeEnabled();

    await user.click(screen.getByTestId("pls-send-escrow-chat"));
    await waitFor(() => expect(sent).toHaveBeenCalledTimes(1));
    const sentBlock = sent.mock.calls[0]![0].text;
    const sentParsed = parsePlsEscrowBlock(sentBlock);
    expect(sentParsed.ok).toBe(true);
    // Built from pubkeys without a user secret key: propose is omitted (never forged with sample keys)
    if (sentParsed.ok) {
      expect(sentParsed.propose).toBeUndefined();
    }

    // 8. Secret-key input in Market composer is masked password with reveal toggle, autocomplete off & CSPRNG-seeded
    await user.click(screen.getByTestId("pls-tab-market"));
    const skInput = screen.getByTestId("pls-pub-secret") as HTMLInputElement;
    expect(skInput.type).toBe("password");
    expect(skInput.getAttribute("autocomplete")).toBe("off");
    expect(skInput.value).toMatch(/^[0-9a-f]{64}$/);
    await user.click(screen.getByTestId("pls-pub-secret-toggle"));
    expect(skInput.type).toBe("text");
    await user.click(screen.getByTestId("pls-pub-secret-toggle"));
    expect(skInput.type).toBe("password");
    const initialSkVal = skInput.value;
    await user.click(screen.getByTestId("pls-pub-gen-key"));
    expect(skInput.value).toMatch(/^[0-9a-f]{64}$/);
    expect(skInput.value).not.toBe(initialSkVal);

    // Sign a listing, verify save-key warning + Copy Key button, switch tabs and return: key & signed block persist
    const signedSecretBeforeSwitch = skInput.value;
    await user.click(screen.getByTestId("pls-pub-sign"));
    expect(await screen.findByTestId("pls-select-arbitrator-pls-arb-signet-custom")).toBeInTheDocument();
    expect(screen.getByTestId("pls-pub-save-key-warning")).toBeInTheDocument();
    expect(screen.getByTestId("pls-pub-copy-secret")).toBeInTheDocument();
    const signedBlockBeforeSwitch = screen.getByTestId("pls-pub-preview").textContent;
    await user.click(screen.getByTestId("pls-tab-builder"));
    await user.click(screen.getByTestId("pls-tab-market"));
    expect((screen.getByTestId("pls-pub-secret") as HTMLInputElement).value).toBe(signedSecretBeforeSwitch);
    expect(screen.getByTestId("pls-pub-preview").textContent).toBe(signedBlockBeforeSwitch);

    // Clipboard failure reports an error Notice with details behind info button instead of claiming "Copied to clipboard."
    await user.click(screen.getByTestId("pls-tab-builder"));
    const writeTextMock = vi.fn().mockRejectedValueOnce(new Error("Write permission denied")).mockResolvedValueOnce(undefined);
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText: writeTextMock },
    });
    await user.click(screen.getByTestId("pls-copy-escrow-block"));
    expect(await screen.findByTestId("pls-studio-copy-error")).toHaveTextContent("Could not copy to clipboard.");
    // The status line stays, mounted for what comes next, and says nothing.
    expect(screen.getByTestId("pls-studio-status")).toBeEmptyDOMElement();
    await user.click(screen.getByTestId("pls-studio-copy-error-info"));
    expect(screen.getByTestId("pls-studio-copy-error-details")).toHaveTextContent("Write permission denied");

    await user.click(screen.getByTestId("pls-copy-escrow-block"));
    expect(await screen.findByTestId("pls-studio-status")).toHaveTextContent("Copied to clipboard.");
    expect(screen.queryByTestId("pls-studio-copy-error")).toBeNull();

    await user.click(screen.getByTestId("pls-tab-market"));
    const closeRadio = within(screen.getByRole("radiogroup", { name: "Listing Action" })).getByRole("radio", {
      name: /Close Listing/,
    });
    await user.click(closeRadio);
    await user.click(screen.getByTestId("pls-pub-sign"));
    await waitFor(() => expect(screen.queryByTestId("pls-select-arbitrator-pls-arb-signet-custom")).toBeNull());
  });

  it("reads the sats fields the app language's way: 12.000 typed in Portuguese is twelve thousand, never 12 sats", async () => {
    const pt = renderApp(<PlsEscrowStudio initialMode="advanced" onClose={() => {}} />, { language: "pt" });
    await pt.user.click(screen.getByTestId("pls-load-golden"));
    fireEvent.change(screen.getByTestId("pls-input-amount"), { target: { value: "12.000" } });
    expect(screen.queryByTestId("pls-input-amount-hint")).toBeNull();
    expect(screen.getByTestId("pls-builder-derived")).toHaveTextContent(formatAmount(12_000, "pt"));

    // A market listing's price is signed as the amount meant, 1.500 is fifteen hundred.
    await pt.user.click(screen.getByTestId("pls-tab-market"));
    fireEvent.change(screen.getByTestId("pls-pub-price"), { target: { value: "1.500" } });
    await pt.user.click(screen.getByTestId("pls-pub-sign"));
    const listing = extractPlsMarketBlocksFromText(screen.getByTestId("pls-pub-preview").textContent ?? "").valid[0];
    expect(listing?.priceSats).toBe(1500);
    pt.unmount();

    // In English the same text has a decimal point in a field of whole sats: refused with the hint, nothing built.
    const en = renderApp(<PlsEscrowStudio initialMode="advanced" onClose={() => {}} />, { language: "en" });
    await en.user.click(screen.getByTestId("pls-load-golden"));
    fireEvent.change(screen.getByTestId("pls-input-amount"), { target: { value: "12.000" } });
    expect(screen.getByTestId("pls-input-amount-hint")).toHaveTextContent("Whole numbers only");
    expect(screen.getByTestId("pls-input-amount")).toHaveAttribute("aria-invalid", "true");
    expect(screen.queryByTestId("pls-builder-derived")).toBeNull();
    expect(screen.getByTestId("pls-copy-escrow-block")).toBeDisabled();
    fireEvent.change(screen.getByTestId("pls-input-amount"), { target: { value: "12000" } });
    expect(screen.getByTestId("pls-builder-derived")).toHaveTextContent(formatAmount(12_000, "en"));

    // An arbitrator fee or seller bond that cannot be read is never left out of the contract instead.
    fireEvent.change(screen.getByTestId("pls-input-arbitrator-fee"), { target: { value: "1.500" } });
    expect(screen.getByTestId("pls-input-arbitrator-fee-hint")).toBeInTheDocument();
    expect(screen.queryByTestId("pls-builder-derived")).toBeNull();
    fireEvent.change(screen.getByTestId("pls-input-arbitrator-fee"), { target: { value: "1500" } });
    fireEvent.change(screen.getByTestId("pls-input-bond"), { target: { value: "2.000" } });
    expect(screen.getByTestId("pls-input-bond-hint")).toBeInTheDocument();
    expect(screen.queryByTestId("pls-builder-derived")).toBeNull();

    await en.user.click(screen.getByTestId("pls-tab-market"));
    fireEvent.change(screen.getByTestId("pls-pub-price"), { target: { value: "1.500" } });
    expect(screen.getByTestId("pls-pub-price-hint")).toBeInTheDocument();
    expect(screen.getByTestId("pls-pub-sign")).toBeDisabled();

    // A dispute's split is offered only once it reads as the amount meant.
    await en.user.click(screen.getByTestId("pls-tab-evidence"));
    expect(screen.getByTestId("pls-copy-dispute-frame")).toBeInTheDocument();
    fireEvent.change(screen.getByTestId("pls-dispute-buyer-split"), { target: { value: "2.000" } });
    expect(screen.getByTestId("pls-dispute-buyer-split-hint")).toBeInTheDocument();
    expect(screen.queryByTestId("pls-copy-dispute-frame")).toBeNull();
    fireEvent.change(screen.getByTestId("pls-dispute-buyer-split"), { target: { value: "2000" } });
    expect(screen.getByTestId("pls-copy-dispute-frame")).toBeInTheDocument();
  });

  it("hashes local files and statements with SHA-256 without network fetches and renders localized Arabic UI", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    const { user, unmount } = renderApp(<PlsEscrowStudio initialTab="evidence" onClose={() => {}} />);

    const sampleStatement = "Milestone 1 SVG bundle delivered cleanly";
    const expectedSha = sha256HexUtf8(sampleStatement);

    fireEvent.change(screen.getByTestId("pls-evidence-expected-hash"), { target: { value: expectedSha } });
    fireEvent.change(screen.getByTestId("pls-evidence-stmt-text"), { target: { value: sampleStatement } });
    await user.click(screen.getByTestId("pls-evidence-add-stmt"));

    expect(await screen.findByTestId("pls-evidence-sha256-0")).toHaveTextContent(expectedSha);
    expect(screen.getByTestId("pls-evidence-hash-check")).toHaveAttribute("data-matched", "true");
    expect(screen.getByTestId("pls-timeline-evidence-digest")).toBeInTheDocument();

    // Switching tabs to Contract Builder and back preserves Evidence state and hashed items
    await user.click(screen.getByTestId("pls-tab-builder"));
    await user.click(screen.getByTestId("pls-tab-evidence"));
    expect(screen.getAllByTestId("pls-evidence-item")).toHaveLength(1);
    expect(screen.getByTestId("pls-evidence-sha256-0")).toHaveTextContent(expectedSha);

    const fileBytes = new TextEncoder().encode("raw-binary-artifact-payload");
    const file = new File([fileBytes], "patch.diff", { type: "text/plain" });
    fireEvent.change(screen.getByTestId("pls-evidence-file-input"), { target: { files: [file] } });
    await waitFor(() => expect(screen.getAllByTestId("pls-evidence-item")).toHaveLength(2));

    // Rejects 0-byte and >100 MiB files BEFORE calling arrayBuffer()
    expect(() => buildStudioEvidenceFromBytes("empty.bin", new Uint8Array(0), 0)).toThrow();
    const emptyFile = new File([], "empty.txt", { type: "text/plain" });
    const emptyBufSpy = vi.spyOn(emptyFile, "arrayBuffer");
    fireEvent.change(screen.getByTestId("pls-evidence-file-input"), { target: { files: [emptyFile] } });
    expect(await screen.findByTestId("pls-evidence-file-error")).toBeInTheDocument();
    expect(emptyBufSpy).not.toHaveBeenCalled();

    const hugeFile = new File(["x"], "huge.bin", { type: "application/octet-stream" });
    Object.defineProperty(hugeFile, "size", { value: 105 * 1024 * 1024 });
    const hugeBufSpy = vi.spyOn(hugeFile, "arrayBuffer");
    fireEvent.change(screen.getByTestId("pls-evidence-file-input"), { target: { files: [hugeFile] } });
    expect(await screen.findByTestId("pls-evidence-file-error")).toBeInTheDocument();
    expect(hugeBufSpy).not.toHaveBeenCalled();
    expect(screen.getAllByTestId("pls-evidence-item")).toHaveLength(2);

    // Selecting more files than remaining slots (6 remaining out of 8) slices BEFORE reading extras & shows notice
    const batchFiles = Array.from({ length: 8 }, (_, idx) => new File([`item-${idx}`], `ev-${idx}.txt`, { type: "text/plain" }));
    const skippedSliceSpy = vi.spyOn(batchFiles[7]!, "slice");
    fireEvent.change(screen.getByTestId("pls-evidence-file-input"), { target: { files: batchFiles } });
    expect(await screen.findByTestId("pls-evidence-dropped-notice")).toBeInTheDocument();
    await waitFor(() => expect(screen.getAllByTestId("pls-evidence-item")).toHaveLength(8));
    expect(skippedSliceSpy).not.toHaveBeenCalled();
    expect(fetchSpy).not.toHaveBeenCalled();

    unmount();

    // Verify Arabic RTL rendering translates both default Protected Payment and Developer Studio headings cleanly without raw code constants
    const ar = studioTranslatorFor("ar");
    const arView = renderApp(<PlsEscrowStudio onClose={() => {}} />, { language: "ar" });
    expect(screen.getByRole("heading", { level: 2 })).toHaveTextContent(ar("simple.title"));
    await arView.user.click(screen.getByTestId("pls-studio-dev-toggle"));
    expect(screen.getByRole("heading", { level: 2 })).toHaveTextContent(ar("title"));
    expect(screen.getByTestId("pls-testnet-banner")).toHaveTextContent(ar("policyBannerTitle"));
    expect(screen.getByTestId("pls-testnet-banner").textContent).not.toContain("ESCROW_MAINNET_ENABLED");
  });

  it("ignores pls-escrow and pls-market fences nested inside outer markdown code blocks", () => {
    const { block } = formatPlsEscrowBlock({
      buyerXonly: WISP208_GOLDEN_VECTOR.buyerXonly,
      sellerXonly: WISP208_GOLDEN_VECTOR.sellerXonly,
      arbitratorXonly: WISP208_GOLDEN_VECTOR.arbitratorXonly,
      termsHash: WISP208_GOLDEN_VECTOR.termsHash,
      amountSats: 25_000,
      timelockBlocks: 0,
      collateralType: "taproot-v0",
      network: "signet",
      title: "Nested Fence Check",
    });
    const nestedEscrow = `\`\`\`\`markdown\n${block}\n\`\`\`\``;
    expect(parsePlsEscrowBlock(nestedEscrow).ok).toBe(false);

    const signed = signPlsMarketListing(demoTestSecretKey("nested-check"), {
      id: "pls-nested-arb",
      listingType: "arbitrator",
      title: "Nested Market Fence",
      summary: "Should not be extracted from inside outer 4-backtick block.",
      description: "Nested markdown block test.",
      priceSats: 500,
      status: "active",
      createdAt: 1_760_000_500,
    });
    const nestedMarket = `\`\`\`\`markdown\n${formatPlsMarketBlock(signed)}\n\`\`\`\``;
    const extracted = extractPlsMarketBlocksFromText(nestedMarket);
    expect(extracted.valid).toEqual([]);
  });

  it("enforces roleBindSig, payoutBindSig, open slots, contract JSON digest integrity, signed dispute frames, and PlsMarketSourcedEntry senderPeer binding", () => {
    const buyerSk = demoTestSecretKey("studio-default-buyer");
    const buyerXonly = escrowXonlyPubkeyFromSecret(buyerSk);
    const buyerPayout = "tb1qw508d6qejxtdg4y5r3zarvary0c5xw7kxpjzsx";
    const { block, envelope } = formatPlsEscrowBlock({
      buyerXonly,
      sellerXonly: WISP208_GOLDEN_VECTOR.sellerXonly,
      arbitratorXonly: WISP208_GOLDEN_VECTOR.arbitratorXonly,
      termsHash: WISP208_GOLDEN_VECTOR.termsHash,
      amountSats: 50_000,
      timelockBlocks: 0,
      collateralType: "taproot-v0",
      network: "signet",
      title: "Hardened Propose Check",
      buyerPayoutAddress: buyerPayout,
      sellerPayoutAddress: "tb1qw508d6qejxtdg4y5r3zarvary0c5xw7kxpjzsx",
      proposerSecretKey: buyerSk,
    });
    expect(envelope.propose).toBeDefined();
    const p = envelope.propose!;
    expect(p.roles.buyer.roleBindSig).toMatch(/^[0-9a-f]{128}$/);
    expect(p.roles.buyer.payoutBindSig).toMatch(/^[0-9a-f]{128}$/);
    expect(p.roles.seller.peer).toBe("open:seller");
    expect(p.roles.arbitrator.peer).toBe("open:arbitrator");
    expect(
      verifyEscrowRoleBind({
        xonly: buyerXonly,
        roleBindSig: p.roles.buyer.roleBindSig!,
        contractId: p.id,
        role: "buyer",
        ghostlyPeerKey: p.roles.buyer.peer,
        termsHash: p.termsHash,
      }),
    ).toBe(true);
    expect(
      verifyStudioPayoutBind({
        xonly: buyerXonly,
        payoutBindSig: p.roles.buyer.payoutBindSig!,
        contractId: p.id,
        role: "buyer",
        payoutAddress: buyerPayout,
        termsHash: p.termsHash,
      }),
    ).toBe(true);
    // Proposer slot isolation: seller and arbitrator slots on propose carry neither xonly nor payoutAddress
    expect(p.roles.seller.xonly).toBeUndefined();
    expect(p.roles.seller.payoutAddress).toBeUndefined();
    expect(p.roles.arbitrator.xonly).toBeUndefined();
    expect(p.roles.arbitrator.payoutAddress).toBeUndefined();
    expect(parsePlsEscrowBlock(block).ok).toBe(true);

    // Tampering embedded contract.document.fileHash while keeping spec.termsHash & unsignedContractDigest intact is rejected
    const tamperedDoc = structuredClone(envelope);
    tamperedDoc.contract.document.fileHash = "f".repeat(64);
    expect(parsePlsEscrowBlock(JSON.stringify(tamperedDoc))).toMatchObject({
      ok: false,
      code: "invalid_terms_hash",
    });

    // Unknown collateralType is rejected with invalid_collateral_type, never coerced to taproot-v0
    const badColType = structuredClone(envelope) as unknown as { spec: { collateralType: string } };
    badColType.spec.collateralType = "taproot-unknown-v9";
    expect(parsePlsEscrowBlock(JSON.stringify(badColType))).toMatchObject({
      ok: false,
      code: "invalid_collateral_type",
    });

    // Mismatched buyerPayoutAddress between spec and propose or missing payoutBindSig is rejected
    const mismatchedPayout = structuredClone(envelope);
    mismatchedPayout.spec.buyerPayoutAddress = undefined;
    expect(parsePlsEscrowBlock(JSON.stringify(mismatchedPayout)).ok).toBe(false);

    const missingPayoutSig = structuredClone(envelope);
    delete missingPayoutSig.propose!.roles.buyer.payoutBindSig;
    expect(parsePlsEscrowBlock(JSON.stringify(missingPayoutSig))).toMatchObject({
      ok: false,
      code: "invalid_signature",
    });

    // Injecting seller.payoutAddress or MAX_SAFE_INTEGER future timestamp onto propose is rejected
    const tamperedEnvelope = structuredClone(envelope);
    tamperedEnvelope.propose!.roles.seller.payoutAddress = "tb1qw508d6qejxtdg4y5r3zarvary0c5xw7kxpjzsx";
    expect(parsePlsEscrowBlock(JSON.stringify(tamperedEnvelope)).ok).toBe(false);

    const futureTsEnvelope = structuredClone(envelope);
    futureTsEnvelope.propose!.ts = Number.MAX_SAFE_INTEGER;
    expect(parsePlsEscrowBlock(JSON.stringify(futureTsEnvelope)).ok).toBe(false);

    // Sample keys without proposerSecretKey emit NO propose frame
    const unsignedSampleBlock = formatPlsEscrowBlock({
      buyerXonly,
      sellerXonly: WISP208_GOLDEN_VECTOR.sellerXonly,
      arbitratorXonly: WISP208_GOLDEN_VECTOR.arbitratorXonly,
      termsHash: WISP208_GOLDEN_VECTOR.termsHash,
      amountSats: 50_000,
      timelockBlocks: 0,
      collateralType: "taproot-v0",
      network: "signet",
      title: "Unsigned Sample Check",
    });
    expect(unsignedSampleBlock.envelope.propose).toBeUndefined();

    // Unsigned dispute preview (no signerSecretKey) omits sig; signed dispute preview carries `by` and valid BIP-340 `sig`
    const evItem = buildStudioEvidenceFromBytes("log.txt", new TextEncoder().encode("build ok"), 0);
    const unsignedDispute = buildStudioDisputePreview({
      contractId: p.id,
      openedBy: "buyer",
      reason: "Checksum mismatch",
      evidence: [evItem],
    });
    expect(unsignedDispute.ok).toBe(true);
    if (unsignedDispute.ok) {
      expect(unsignedDispute.frame.sig).toBeUndefined();
    }
    const dispute = buildStudioDisputePreview({
      contractId: p.id,
      openedBy: "buyer",
      reason: "Checksum mismatch",
      evidence: [evItem],
      signerSecretKey: buyerSk,
    });
    expect(dispute.ok).toBe(true);
    if (dispute.ok) {
      expect(dispute.frame.by).toBe("buyer");
      expect(dispute.frame.sig).toMatch(/^[0-9a-f]{128}$/);
      expect(
        verifyStudioDisputeSig({
          xonly: buyerXonly,
          sig: dispute.frame.sig!,
          id: dispute.frame.id,
          ts: dispute.frame.ts,
          openedBy: dispute.frame.openedBy,
          reason: dispute.frame.reason,
          evidence: dispute.frame.evidence,
        }),
      ).toBe(true);
    }

    // PlsMarketSourcedEntry senderPeer binding & unauthenticated paste rejection
    const realPeer = toZ32(new Uint8Array(32).fill(11));
    const otherPeer = toZ32(new Uint8Array(32).fill(22));
    const peerBound = signPlsMarketListing(demoTestSecretKey("sourced-arb"), {
      id: "pls-sourced-arb-1",
      listingType: "arbitrator",
      title: "Peer-Bound Arbitrator",
      summary: "Bound to authenticated z32 senderPeer.",
      description: "Verifies PlsMarketSourcedEntry senderPeer enforcement.",
      priceSats: 900,
      status: "active",
      ghostlyPeer: realPeer,
      createdAt: 1_760_000_600,
    });
    const peerBoundBlock = formatPlsMarketBlock(peerBound);
    expect(extractPlsMarketBlocksFromText(peerBoundBlock).valid).toEqual([]);
    expect(extractPlsMarketBlocksFromText(peerBoundBlock).errors[0]?.code).toBe("invalid_signature");
    const spoofedEntry: PlsMarketSourcedEntry = { senderPeer: otherPeer, content: peerBoundBlock };
    const authenticEntry: PlsMarketSourcedEntry = { senderPeer: realPeer, content: peerBoundBlock };
    expect(reducePlsMarketListings([spoofedEntry], { requireSenderPeer: true })).toEqual([]);
    expect(reducePlsMarketListings([authenticEntry], { requireSenderPeer: true }).map((x) => x.id)).toEqual(["pls-sourced-arb-1"]);
  });

  it("proposes a Protected Payment directly in a 3+ member group with connected avatars, auto arbitrator, dust guard, and omitted payoutAddress", async () => {
    const meKey = toZ32(new Uint8Array(32).fill(1));
    const cerebroKey = toZ32(new Uint8Array(32).fill(2));
    const omarchyKey = toZ32(new Uint8Array(32).fill(3));
    const zeroKey = toZ32(new Uint8Array(32).fill(4));

    const proposeSpy = vi.fn(async () => ({
      escrow: { id: "esc-grp-1" },
      messageId: "m-esc-1",
      cardMessageId: "m-card-1",
    }));
    fakeEngine.on("escrowPropose", proposeSpy as never);
    fakeEngine.setState({
      settings: { nick: "Miguel" } as never,
      links: [],
      groups: [
        {
          id: "grp-sala",
          name: "Sala de Maquinas",
          profile: "mesh",
          status: "active",
          canSend: true,
          isAdmin: true,
          createdAt: 1,
          lastMessageAt: 1,
          invited: [],
          memberLinks: {},
          members: [
            { key: meKey, role: "admin", me: true, nick: "Miguel", online: true, missing: 0 },
            { key: cerebroKey, role: "member", me: false, nick: "Cerebro", online: true, missing: 0 },
            { key: omarchyKey, role: "member", me: false, nick: "Omarchy", online: true, missing: 0 },
            { key: zeroKey, role: "member", me: false, nick: "Zero", online: true, missing: 0 },
          ],
        } as never,
      ],
    });

    const onClose = vi.fn();
    await loadStudioLocale("pt");
    const { user } = renderApp(
      <PlsEscrowStudio
        chat={{ linkId: "group:grp-sala", contactName: "Sala de Maquinas" }}
        onClose={onClose}
      />,
      { route: "/group/grp-sala", language: "pt" },
    );

    expect(screen.getByRole("heading", { level: 2 })).toHaveTextContent("Pagamento Protegido");
    expect(screen.getByTestId("pls-protected-seller-name")).toHaveTextContent("Cerebro");
    expect(screen.getByTestId("pls-protected-arb-pill")).toHaveTextContent("Omarchy");
    expect(screen.getByTestId("pls-protected-test-money")).toHaveTextContent("Moedas de teste");
    expect(screen.getByTestId("pls-protected-amount-unit")).toHaveTextContent("sats de teste");

    // Zero technical jargon on Protected Payment view, and dev toggle uses switched accessible name without aria-pressed
    expect(screen.getByTestId("pls-protected-payment").textContent).not.toMatch(
      /Taproot|2-of-3|2-de-3|CSV|x-only|Mutinynet|Signet|PSBT|WISP/i,
    );
    expect(screen.getByTestId("pls-studio-dev-toggle")).not.toHaveAttribute("aria-pressed");

    // Decimal paste ("500,00" in PT) is refused by useAmountText rather than silently multiplied by 100
    fireEvent.change(screen.getByTestId("pls-protected-amount"), { target: { value: "500,00" } });
    fireEvent.change(screen.getByTestId("pls-protected-description"), {
      target: { value: "\u200EEntrega\u202A do pacote de icones\uFEFF" },
    });
    expect(screen.getByTestId("pls-protected-amount-hint")).toBeInTheDocument();
    expect(screen.getByTestId("pls-protected-amount")).toHaveAttribute("aria-invalid", "true");
    expect(screen.getByTestId("pls-protected-submit")).toBeDisabled();

    // Arabic-Indic digits ("٥٠٠٠٠") are accepted by useAmountText as 50,000 sats
    fireEvent.change(screen.getByTestId("pls-protected-amount"), { target: { value: "٥٠٠٠٠" } });
    expect(screen.queryByTestId("pls-protected-amount-hint")).toBeNull();
    expect(screen.getByTestId("pls-protected-amount")).not.toHaveAttribute("aria-invalid");
    expect(screen.getByTestId("pls-protected-amount")).not.toHaveAttribute("aria-describedby");
    expect(screen.getByTestId("pls-protected-submit")).toBeEnabled();

    // Dust check (< 546 sats) disables submit and shows human minimum hint in test sats, tied to the input
    fireEvent.change(screen.getByTestId("pls-protected-amount"), { target: { value: "400" } });
    expect(screen.getByTestId("pls-protected-amount-hint")).toHaveTextContent("546 sats de teste");
    expect(screen.getByTestId("pls-protected-amount")).toHaveAttribute("aria-invalid", "true");
    expect(screen.getByTestId("pls-protected-amount")).toHaveAccessibleDescription(
      screen.getByTestId("pls-protected-amount-hint").textContent ?? "",
    );
    expect(screen.getByTestId("pls-protected-submit")).toBeDisabled();

    // Above the 21M BTC ceiling names the maximum in test sats, not the minimum
    fireEvent.change(screen.getByTestId("pls-protected-amount"), { target: { value: "9000000000000000" } });
    expect(screen.getByTestId("pls-protected-amount-hint")).toHaveTextContent("2.100.000.000.000.000 sats de teste");
    expect(screen.getByTestId("pls-protected-amount-hint")).not.toHaveTextContent("546");
    expect(screen.getByTestId("pls-protected-amount")).toHaveAttribute("aria-invalid", "true");
    expect(screen.getByTestId("pls-protected-submit")).toBeDisabled();

    // Quick chip selects 100.000 sats and radiogroup roving tabIndex + click switches arbitrator to Zero
    await user.click(screen.getByTestId("pls-protected-chip-100000"));
    expect((screen.getByTestId("pls-protected-amount") as HTMLInputElement).value).toBe("100.000");
    await user.click(screen.getByTestId("pls-protected-arb-pill"));
    const arbRadios = screen.getAllByTestId("pls-protected-arb-option");
    expect(arbRadios.filter((r) => r.tabIndex === 0)).toHaveLength(1);
    const zeroOpt = arbRadios.find((el) => el.getAttribute("data-value") === `member:${zeroKey}`)!;
    await user.click(zeroOpt);
    expect(screen.getByTestId("pls-protected-arb-pill")).toHaveTextContent("Zero");

    await user.click(screen.getByTestId("pls-protected-submit"));
    await waitFor(() => expect(proposeSpy).toHaveBeenCalledTimes(1));
    expect(proposeSpy).toHaveBeenCalledWith({
      linkId: "group:grp-sala",
      amountSats: 100_000,
      title: "Entrega do pacote de icones",
      terms: "Entrega do pacote de icones",
      collateralType: "taproot-csv-v1",
      timelockBlocks: 144,
      network: "mutinynet",
      sellerPeer: cerebroKey,
      arbitratorPeer: zeroKey,
    });
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("handles 1:1 chat Protected Payment seamlessly by reusing a shared 3-member group or auto-creating one", async () => {
    const cerebroPub = toZ32(new Uint8Array(32).fill(12));
    const omarchyPub = toZ32(new Uint8Array(32).fill(13));
    const createGroupSpy = vi.fn(async () => ({ groupId: "grp-auto-99" }));
    const enableLinkSpy = vi.fn(async () => ({ link: "group1/grp-auto-99/k" }));
    const inviteSpy = vi.fn(async () => undefined);
    const proposeSpy = vi.fn(async () => ({
      escrow: { id: "esc-auto-1" },
      messageId: "m-1",
      cardMessageId: "c-1",
    }));

    fakeEngine.on("createGroup", createGroupSpy);
    fakeEngine.on("enableGroupLink", enableLinkSpy);
    fakeEngine.on("inviteToGroup", inviteSpy);
    fakeEngine.on("escrowPropose", proposeSpy as never);
    fakeEngine.setState({
      settings: { nick: "Miguel" } as never,
      links: [
        {
          id: "link-cerebro",
          peerPubKeyZ32: cerebroPub,
          label: "Cerebro",
          profile: "paired-chat/1",
          dataLink: "open",
        } as never,
        {
          id: "link-omarchy",
          peerPubKeyZ32: omarchyPub,
          label: "Omarchy",
          profile: "paired-chat/1",
          dataLink: "open",
        } as never,
      ],
      groups: [],
    });

    const onClose = vi.fn();
    const { user, unmount } = renderApp(
      <PlsEscrowStudio
        chat={{ linkId: "link-cerebro", contactName: "Cerebro" }}
        onClose={onClose}
      />,
      { route: "/chat/link-cerebro" },
    );

    expect(screen.getByTestId("pls-protected-seller-name")).toHaveTextContent("Cerebro");
    expect(screen.getByTestId("pls-protected-arb-pill")).toHaveTextContent(/Invite mediator:.*Omarchy/);
    expect(screen.getByTestId("pls-protected-open-roles-note")).toHaveTextContent(
      /first members to join take recipient and arbitrator/i,
    );
    expect(screen.getByTestId("pls-protected-test-money")).toHaveTextContent("Test coins · No real money");
    expect(screen.getByTestId("pls-protected-amount-unit")).toHaveTextContent("test sats");

    // Pasted decimal "21,000.5" in English is refused rather than silently rewritten to 210,005
    fireEvent.change(screen.getByTestId("pls-protected-amount"), { target: { value: "21,000.5" } });
    expect((screen.getByTestId("pls-protected-amount") as HTMLInputElement).value).toBe("21,000.5");
    expect(screen.getByTestId("pls-protected-amount-hint")).toBeInTheDocument();
    fireEvent.change(screen.getByTestId("pls-protected-amount"), { target: { value: "50,000" } });

    fireEvent.change(screen.getByTestId("pls-protected-description"), {
      target: { value: "Delivery of icon pack" },
    });
    await user.click(screen.getByTestId("pls-protected-submit"));

    // The invitees are not members until they accept, and a new member gets no history: nothing is posted yet
    await waitFor(() => expect(screen.getByTestId("pls-protected-waiting")).toHaveTextContent(/Cerebro.*Omarchy/));
    expect(createGroupSpy).toHaveBeenCalledWith({
      name: "Delivery of icon pack",
      profile: "mesh",
    });
    expect(enableLinkSpy).not.toHaveBeenCalled();
    expect(inviteSpy).toHaveBeenCalledWith({ groupId: "grp-auto-99", linkId: "link-cerebro" });
    expect(inviteSpy).toHaveBeenCalledWith({ groupId: "grp-auto-99", linkId: "link-omarchy" });
    expect(proposeSpy).not.toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();

    // Both join: the request goes out in the new group, pinned to them
    const autoMe = toZ32(new Uint8Array(32).fill(14));
    const autoCer = toZ32(new Uint8Array(32).fill(15));
    const autoOma = toZ32(new Uint8Array(32).fill(16));
    const autoGroup = (joined: [string, string, string][], invited: string[]) => ({
      id: "grp-auto-99",
      name: "Delivery of icon pack",
      profile: "mesh",
      status: "active",
      canSend: true,
      isAdmin: true,
      createdAt: 1,
      lastMessageAt: 1,
      invited,
      memberLinks: Object.fromEntries(joined.map(([linkId, key]) => [linkId, key])),
      members: [
        { key: autoMe, role: "admin", me: true, nick: "Miguel", online: true, missing: 0 },
        ...joined.map(([, key, nick]) => ({ key, role: "member", me: false, nick, online: true, missing: 0 })),
      ],
    }) as never;
    act(() => fakeEngine.update({ groups: [autoGroup([["link-cerebro", autoCer, "Cerebro"]], ["link-omarchy"])] }));
    await waitFor(() => expect(screen.getByTestId("pls-protected-waiting")).not.toHaveTextContent("Cerebro"));
    expect(screen.getByTestId("pls-protected-waiting")).toHaveTextContent("Omarchy");
    expect(proposeSpy).not.toHaveBeenCalled();
    act(() =>
      fakeEngine.update({
        groups: [autoGroup([["link-cerebro", autoCer, "Cerebro"], ["link-omarchy", autoOma, "Omarchy"]], [])],
      }),
    );
    await waitFor(() => expect(proposeSpy).toHaveBeenCalledTimes(1));
    expect(proposeSpy).toHaveBeenCalledWith({
      linkId: "group:grp-auto-99",
      amountSats: 50_000,
      title: "Delivery of icon pack",
      terms: "Delivery of icon pack",
      collateralType: "taproot-csv-v1",
      timelockBlocks: 144,
      network: "mutinynet",
      sellerPeer: autoCer,
      arbitratorPeer: autoOma,
    });
    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
    unmount();

    // Case 2: When an active 3-member group already shares {me, link-cerebro, link-omarchy}, reuse it without createGroup
    createGroupSpy.mockClear();
    proposeSpy.mockClear();
    const meMem = toZ32(new Uint8Array(32).fill(21));
    const cerMem = toZ32(new Uint8Array(32).fill(22));
    const omaMem = toZ32(new Uint8Array(32).fill(23));
    fakeEngine.setState({
      settings: { nick: "Miguel" } as never,
      links: [
        { id: "link-cerebro", peerPubKeyZ32: cerebroPub, label: "Cerebro", profile: "paired-chat/1", dataLink: "open" } as never,
        { id: "link-omarchy", peerPubKeyZ32: omarchyPub, label: "Omarchy", profile: "paired-chat/1", dataLink: "open" } as never,
      ],
      groups: [
        {
          id: "grp-existing",
          name: "Existing Deal Room",
          profile: "mesh",
          status: "active",
          canSend: true,
          isAdmin: true,
          createdAt: 1,
          lastMessageAt: 1,
          invited: [],
          memberLinks: { "link-cerebro": cerMem, "link-omarchy": omaMem },
          members: [
            { key: meMem, role: "admin", me: true, nick: "Miguel", online: true, missing: 0 },
            { key: cerMem, role: "member", me: false, nick: "Cerebro", online: true, missing: 0 },
            { key: omaMem, role: "member", me: false, nick: "Omarchy", online: true, missing: 0 },
          ],
        } as never,
      ],
    });

    const view2 = renderApp(
      <PlsEscrowStudio chat={{ linkId: "link-cerebro", contactName: "Cerebro" }} onClose={() => {}} />,
      { route: "/chat/link-cerebro" },
    );
    expect(screen.getByTestId("pls-protected-arb-pill")).toHaveTextContent(/Auto arbitrator:.*Omarchy/);
    expect(screen.queryByTestId("pls-protected-open-roles-note")).toBeNull();
    fireEvent.change(screen.getByTestId("pls-protected-description"), { target: { value: "Logo V2" } });
    await view2.user.click(screen.getByTestId("pls-protected-submit"));
    await waitFor(() => expect(proposeSpy).toHaveBeenCalledTimes(1));
    expect(createGroupSpy).not.toHaveBeenCalled();
    expect(proposeSpy).toHaveBeenCalledWith({
      linkId: "group:grp-existing",
      amountSats: 50_000,
      title: "Logo V2",
      terms: "Logo V2",
      collateralType: "taproot-csv-v1",
      timelockBlocks: 144,
      network: "mutinynet",
      sellerPeer: cerMem,
      arbitratorPeer: omaMem,
    });
  });

  it("sends nothing in a 1:1 chat stopped on a key change, and offers no such contact as a mediator", async () => {
    const cerebroPub = toZ32(new Uint8Array(32).fill(12));
    const omarchyPub = toZ32(new Uint8Array(32).fill(13));
    const inviteSpy = vi.fn(async () => undefined);
    fakeEngine.on("inviteToGroup", inviteSpy);
    const stopped = { status: "error", keyMismatch: true, error: "This chat stopped: your contact's key changed." };
    fakeEngine.setState({
      settings: { nick: "Miguel" } as never,
      links: [
        { id: "link-cerebro", peerPubKeyZ32: cerebroPub, label: "Cerebro", profile: "paired-chat/1", dataLink: "idle", pairing: stopped } as never,
        { id: "link-omarchy", peerPubKeyZ32: omarchyPub, label: "Omarchy", profile: "paired-chat/1", dataLink: "open" } as never,
      ],
      groups: [],
    });
    const { unmount } = renderApp(
      <PlsEscrowStudio chat={{ linkId: "link-cerebro", contactName: "Cerebro" }} onClose={() => {}} />,
      { route: "/chat/link-cerebro" },
    );
    fireEvent.change(screen.getByTestId("pls-protected-amount"), { target: { value: "50,000" } });
    fireEvent.change(screen.getByTestId("pls-protected-description"), { target: { value: "Delivery of icon pack" } });
    expect(screen.getByTestId("pls-protected-submit")).toBeDisabled();
    unmount();

    renderApp(
      <PlsEscrowStudio chat={{ linkId: "link-omarchy", contactName: "Omarchy" }} onClose={() => {}} />,
      { route: "/chat/link-omarchy" },
    );
    expect(screen.getByTestId("pls-protected-seller-name")).toHaveTextContent("Omarchy");
    expect(screen.queryByTestId("pls-protected-arb-pill")?.textContent ?? "").not.toContain("Cerebro");
    expect(inviteSpy).not.toHaveBeenCalled();
  });

  it("names the group on a mediator shared in two groups from a 1:1 chat, and in the pill, so the request's group is known", async () => {
    const bobPub = toZ32(new Uint8Array(32).fill(31));
    const carolPub = toZ32(new Uint8Array(32).fill(32));
    const proposeSpy = vi.fn(async () => ({ escrow: { id: "esc-w" }, messageId: "m-w", cardMessageId: "c-w" }));
    fakeEngine.on("escrowPropose", proposeSpy as never);
    const room = (id: string, name: string, fill: number) => {
      const me = toZ32(new Uint8Array(32).fill(fill));
      const bob = toZ32(new Uint8Array(32).fill(fill + 1));
      const carol = toZ32(new Uint8Array(32).fill(fill + 2));
      return {
        id,
        name,
        profile: "mesh",
        status: "active",
        canSend: true,
        isAdmin: true,
        createdAt: 1,
        lastMessageAt: 1,
        invited: [],
        memberLinks: { "link-bob": bob, "link-carol": carol },
        members: [
          { key: me, role: "admin", me: true, nick: "Ana", online: true, missing: 0 },
          { key: bob, role: "member", me: false, nick: "Bob", online: true, missing: 0 },
          { key: carol, role: "member", me: false, nick: "Carol", online: true, missing: 0 },
        ],
      } as never;
    };
    fakeEngine.setState({
      settings: { nick: "Ana" } as never,
      links: [
        { id: "link-bob", peerPubKeyZ32: bobPub, label: "Bob", profile: "paired-chat/1", dataLink: "open" } as never,
        { id: "link-carol", peerPubKeyZ32: carolPub, label: "Carol", profile: "paired-chat/1", dataLink: "open" } as never,
      ],
      groups: [room("g-family", "Family", 41), room("g-work", "Work", 51)],
    });

    const { user } = renderApp(
      <PlsEscrowStudio chat={{ linkId: "link-bob", contactName: "Bob" }} onClose={() => {}} />,
      { route: "/chat/link-bob" },
    );
    const plain = (el: HTMLElement) => (el.textContent ?? "").replace(/[⁦-⁩]/g, "");

    expect(plain(screen.getByTestId("pls-protected-arb-pill"))).toContain("Auto arbitrator: Carol · Family");
    await user.click(screen.getByTestId("pls-protected-arb-pill"));
    expect(screen.getAllByTestId("pls-protected-arb-option").map(plain)).toEqual([
      "Carol · Family",
      "Carol · Work",
      "Invite later",
    ]);
    await user.click(screen.getAllByTestId("pls-protected-arb-option")[1]!);
    expect(plain(screen.getByTestId("pls-protected-arb-pill"))).toContain("Auto arbitrator: Carol · Work");

    fireEvent.change(screen.getByTestId("pls-protected-description"), { target: { value: "Logo" } });
    await user.click(screen.getByTestId("pls-protected-submit"));
    await waitFor(() => expect(proposeSpy).toHaveBeenCalledTimes(1));
    expect(proposeSpy).toHaveBeenCalledWith(expect.objectContaining({ linkId: "group:g-work" }));
  });

  it("never offers or defaults to a blocked contact as mediator from a 1:1 chat, even as a member of a shared group", async () => {
    const proposeSpy = vi.fn(async () => ({ escrow: { id: "esc-b" }, messageId: "m-b", cardMessageId: "c-b" }));
    fakeEngine.on("escrowPropose", proposeSpy as never);
    const [meKey, bobKey, malKey, carolKey] = [61, 62, 63, 64].map((n) => toZ32(new Uint8Array(32).fill(n)));
    fakeEngine.setState({
      settings: { nick: "Ana" } as never,
      links: [
        { id: "link-bob", peerPubKeyZ32: toZ32(new Uint8Array(32).fill(71)), label: "Bob", profile: "paired-chat/1", dataLink: "open" } as never,
        { id: "link-mal", peerPubKeyZ32: toZ32(new Uint8Array(32).fill(72)), label: "Mal", profile: "paired-chat/1", dataLink: "open", blocked: true } as never,
        { id: "link-carol", peerPubKeyZ32: toZ32(new Uint8Array(32).fill(73)), label: "Carol", profile: "paired-chat/1", dataLink: "open" } as never,
      ],
      groups: [
        {
          id: "grp-1",
          name: "Old group",
          profile: "mesh",
          status: "active",
          canSend: true,
          isAdmin: true,
          createdAt: 1,
          lastMessageAt: 1,
          invited: [],
          memberLinks: { "link-bob": bobKey, "link-mal": malKey, "link-carol": carolKey },
          members: [
            { key: meKey, role: "admin", me: true, nick: "Ana", online: true, missing: 0 },
            { key: bobKey, role: "member", me: false, nick: "Bob", online: true, missing: 0 },
            { key: malKey, role: "member", me: false, nick: "Mal", online: true, missing: 0 },
            { key: carolKey, role: "member", me: false, nick: "Carol", online: true, missing: 0 },
          ],
        } as never,
      ],
    });

    const { user } = renderApp(
      <PlsEscrowStudio chat={{ linkId: "link-bob", contactName: "Bob" }} onClose={() => {}} />,
      { route: "/chat/link-bob" },
    );
    const plain = (el: HTMLElement) => (el.textContent ?? "").replace(/[⁦-⁩]/g, "");

    expect(plain(screen.getByTestId("pls-protected-arb-pill"))).toContain("Auto arbitrator: Carol · Old group");
    await user.click(screen.getByTestId("pls-protected-arb-pill"));
    expect(screen.getAllByTestId("pls-protected-arb-option").map(plain)).toEqual(["Carol", "Invite later"]);
    await user.click(screen.getAllByTestId("pls-protected-arb-option")[0]!);

    fireEvent.change(screen.getByTestId("pls-protected-description"), { target: { value: "Logo" } });
    await user.click(screen.getByTestId("pls-protected-submit"));
    await waitFor(() => expect(proposeSpy).toHaveBeenCalledTimes(1));
    expect(proposeSpy).toHaveBeenCalledWith(
      expect.objectContaining({ linkId: "group:grp-1", sellerPeer: bobKey, arbitratorPeer: carolKey }),
    );
  });

  it("in a group, leaves a blocked member out of the mediators and lets no self-signed market listing pick the default", async () => {
    const proposeSpy = vi.fn(async () => ({ escrow: { id: "esc-g" }, messageId: "m-g", cardMessageId: "c-g" }));
    fakeEngine.on("escrowPropose", proposeSpy as never);
    const [meKey, cerebroKey, malKey, omarchyKey, zeroKey] = [81, 82, 83, 84, 85].map((n) => toZ32(new Uint8Array(32).fill(n)));
    // Zero posts an arbitrator listing it signed itself: "verified" says only that its own sender signed it.
    const zeroSk = new Uint8Array(32).fill(9);
    const listing = signPlsMarketListing(zeroSk, {
      id: "pls-arb-zero-1",
      listingType: "arbitrator",
      status: "active",
      title: "Zero arbitrates",
      summary: "Pick me",
      description: "Testnet only.",
      priceSats: 1_000,
      ghostlyPeer: zeroKey,
      createdAt: 1_770_000_000,
    });
    fakeEngine.on("messagePage", ({ linkId }: { linkId: string }) => ({
      messages:
        linkId === "group:grp-r"
          ? [{ id: "ml", linkId, via: "datalink", text: formatPlsMarketBlock(listing), sender: "peer", member: zeroKey, timestamp: 1 }]
          : [],
      more: false,
    }));
    fakeEngine.setState({
      settings: { nick: "Ana" } as never,
      links: [
        { id: "link-mal", peerPubKeyZ32: toZ32(new Uint8Array(32).fill(91)), label: "Mal", profile: "paired-chat/1", dataLink: "open", blocked: true } as never,
      ],
      groups: [
        {
          id: "grp-r",
          name: "Room",
          profile: "mesh",
          status: "active",
          canSend: true,
          isAdmin: true,
          createdAt: 1,
          lastMessageAt: 1,
          invited: [],
          memberLinks: { "link-mal": malKey },
          members: [
            { key: meKey, role: "admin", me: true, nick: "Ana", online: true, missing: 0 },
            { key: cerebroKey, role: "member", me: false, nick: "Cerebro", online: true, missing: 0 },
            { key: malKey, role: "member", me: false, nick: "Mal", online: true, missing: 0 },
            { key: omarchyKey, role: "member", me: false, nick: "Omarchy", online: true, missing: 0 },
            { key: zeroKey, role: "member", me: false, nick: "Zero", online: true, missing: 0 },
          ],
        } as never,
      ],
    });

    const { user } = renderApp(
      <PlsEscrowStudio chat={{ linkId: "group:grp-r", contactName: "Room" }} onClose={() => {}} />,
      { route: "/group/grp-r" },
    );
    const plain = (el: HTMLElement) => (el.textContent ?? "").replace(/[⁦-⁩]/g, "");

    expect(screen.getByTestId("pls-protected-seller-name")).toHaveTextContent("Cerebro");
    expect(plain(screen.getByTestId("pls-protected-arb-pill"))).toContain("Omarchy");

    // Opening the Market reads Zero's listing; back on Protected Payment the default stays the roster's.
    await user.click(screen.getByTestId("pls-studio-dev-toggle"));
    await user.click(screen.getByTestId("pls-tab-market"));
    await waitFor(() => expect(fakeEngine.callsTo("messagePage").length).toBeGreaterThan(0));
    expect(await screen.findByTestId("pls-select-arbitrator-pls-arb-zero-1")).toBeInTheDocument();
    await user.click(screen.getByTestId("pls-studio-dev-toggle"));
    expect(plain(screen.getByTestId("pls-protected-arb-pill"))).toContain("Omarchy");

    await user.click(screen.getByTestId("pls-protected-arb-pill"));
    expect(screen.getAllByTestId("pls-protected-arb-option").map((o) => o.getAttribute("data-value"))).toEqual([
      `member:${omarchyKey}`,
      `member:${zeroKey}`,
      "open",
    ]);
    await user.keyboard("{Escape}");

    fireEvent.change(screen.getByTestId("pls-protected-description"), { target: { value: "Logo" } });
    await user.click(screen.getByTestId("pls-protected-submit"));
    await waitFor(() => expect(proposeSpy).toHaveBeenCalledTimes(1));
    expect(proposeSpy).toHaveBeenCalledWith(
      expect.objectContaining({ linkId: "group:grp-r", sellerPeer: cerebroKey, arbitratorPeer: omarchyKey }),
    );
  });

  it("tells apart two contacts that show the same name by the end of their key in the payee and mediator pickers", async () => {
    const bob1 = toZ32(new Uint8Array(32).fill(101));
    const bob2 = toZ32(new Uint8Array(32).fill(102));
    fakeEngine.setState({
      settings: { nick: "Ana" } as never,
      links: [
        { id: "link-b1", peerPubKeyZ32: bob1, peerNick: "Bob", profile: "paired-chat/1", dataLink: "open" } as never,
        { id: "link-b2", peerPubKeyZ32: bob2, peerNick: "Bob", profile: "paired-chat/1", dataLink: "open" } as never,
      ],
      groups: [],
    });

    const { user } = renderApp(<PlsEscrowStudio onClose={() => {}} />, { route: "/apps" });
    const plain = (el: HTMLElement) => (el.textContent ?? "").replace(/[⁦-⁩]/g, "");

    await user.click(screen.getByTestId("pls-protected-seller-toggle"));
    expect(screen.getAllByTestId("pls-protected-seller-option").map(plain)).toEqual([
      `Bob (…${bob1.slice(-6)})`,
      `Bob (…${bob2.slice(-6)})`,
    ]);
    await user.keyboard("{Escape}");
    await user.click(screen.getByTestId("pls-protected-arb-pill"));
    expect(screen.getAllByTestId("pls-protected-arb-option").map(plain)).toContain(`Bob (…${bob2.slice(-6)})`);
  });

  it("keeps the description to the 120 characters the recipient and mediator see, counts them, and never sends hidden terms", async () => {
    const meKey = toZ32(new Uint8Array(32).fill(41));
    const bobKey = toZ32(new Uint8Array(32).fill(42));
    const proposeSpy = vi.fn(async () => ({ escrow: { id: "esc-long-1" }, messageId: "m-long-1", cardMessageId: "c-long-1" }));
    fakeEngine.on("escrowPropose", proposeSpy as never);
    fakeEngine.setState({
      settings: { nick: "Ana" } as never,
      groups: [
        {
          id: "grp-long",
          name: "Long",
          profile: "mesh",
          status: "active",
          canSend: true,
          isAdmin: true,
          createdAt: 1,
          lastMessageAt: 1,
          invited: [],
          memberLinks: {},
          members: [
            { key: meKey, role: "admin", me: true, nick: "Ana", online: true, missing: 0 },
            { key: bobKey, role: "member", me: false, nick: "Bob", online: true, missing: 0 },
          ],
        } as never,
      ],
    });

    const { user } = renderApp(
      <PlsEscrowStudio chat={{ linkId: "group:grp-long", contactName: "Long" }} onClose={() => {}} />,
      { route: "/group/grp-long", language: "en" },
    );
    const input = screen.getByTestId("pls-protected-description");
    const count = screen.getByTestId("pls-protected-description-count");
    expect(input).not.toHaveAttribute("maxLength");
    expect(input).toHaveAccessibleDescription("0 / 120 characters");

    // A pasted 173-character agreement: 119 characters, then an emoji, the 120th, then what the card has no room for.
    const visible = "Logo, icons and banner for the shop, ".repeat(4).slice(0, 119);
    await user.click(input);
    await user.paste(`${visible}\u{1F600} and the delivery deadline is Friday; refund if late`);
    expect(count).toHaveTextContent("120 / 120 characters");
    await user.click(screen.getByTestId("pls-protected-submit"));
    await waitFor(() => expect(proposeSpy).toHaveBeenCalledTimes(1));
    expect(proposeSpy).toHaveBeenCalledWith(expect.objectContaining({ title: `${visible}\u{1F600}`, terms: `${visible}\u{1F600}` }));
  });

  it("pins the group member in a 2-person group without falling back to unrelated contacts, and accepts Arabic-Indic digits in ar", async () => {
    await loadStudioLocale("ar");
    const meKey = toZ32(new Uint8Array(32).fill(31));
    const bobKey = toZ32(new Uint8Array(32).fill(32));
    const carolPub = toZ32(new Uint8Array(32).fill(33));
    const createGroupSpy = vi.fn(async () => ({ groupId: "grp-wrong" }));
    const proposeSpy = vi.fn(async () => ({
      escrow: { id: "esc-duo-1" },
      messageId: "m-duo-1",
      cardMessageId: "c-duo-1",
    }));
    fakeEngine.on("createGroup", createGroupSpy);
    fakeEngine.on("escrowPropose", proposeSpy as never);
    fakeEngine.setState({
      settings: { nick: "Ana" } as never,
      links: [
        {
          id: "link-carol",
          peerPubKeyZ32: carolPub,
          label: "Carol",
          profile: "paired-chat/1",
          dataLink: "open",
        } as never,
      ],
      groups: [
        {
          id: "grp-duo",
          name: "Duo",
          profile: "mesh",
          status: "active",
          canSend: true,
          isAdmin: true,
          createdAt: 1,
          lastMessageAt: 1,
          invited: [],
          memberLinks: {},
          members: [
            { key: meKey, role: "admin", me: true, nick: "Ana", online: true, missing: 0 },
            { key: bobKey, role: "member", me: false, nick: "Bob", online: true, missing: 0 },
          ],
        } as never,
      ],
    });

    const { user, unmount } = renderApp(
      <PlsEscrowStudio chat={{ linkId: "group:grp-duo", contactName: "Duo" }} onClose={() => {}} />,
      { route: "/group/grp-duo", language: "en" },
    );

    expect(screen.getByTestId("pls-protected-seller-name")).toHaveTextContent("Bob");
    expect(screen.getByTestId("pls-protected-seller-name")).not.toHaveTextContent("Carol");
    expect(screen.getByTestId("pls-protected-arb-pill")).toHaveTextContent("Any group member");

    fireEvent.change(screen.getByTestId("pls-protected-description"), { target: { value: "Duo milestone" } });
    await user.click(screen.getByTestId("pls-protected-submit"));
    await waitFor(() => expect(proposeSpy).toHaveBeenCalledTimes(1));
    expect(createGroupSpy).not.toHaveBeenCalled();
    expect(proposeSpy).toHaveBeenCalledWith({
      linkId: "group:grp-duo",
      amountSats: 50_000,
      title: "Duo milestone",
      terms: "Duo milestone",
      collateralType: "taproot-csv-v1",
      timelockBlocks: 144,
      network: "mutinynet",
      sellerPeer: bobKey,
    });
    unmount();

    // Arabic locale accepts Arabic-Indic digits ("٥٠٠٠") cleanly as 5,000 sats
    proposeSpy.mockClear();
    const arView = renderApp(
      <PlsEscrowStudio chat={{ linkId: "group:grp-duo", contactName: "Duo" }} onClose={() => {}} />,
      { route: "/group/grp-duo", language: "ar" },
    );
    fireEvent.change(screen.getByTestId("pls-protected-amount"), { target: { value: "٥٠٠٠" } });
    expect(screen.queryByTestId("pls-protected-amount-hint")).toBeNull();
    fireEvent.change(screen.getByTestId("pls-protected-description"), { target: { value: "دفعة ثنائية" } });
    await arView.user.click(screen.getByTestId("pls-protected-submit"));
    await waitFor(() => expect(proposeSpy).toHaveBeenCalledTimes(1));
    expect(proposeSpy).toHaveBeenCalledWith(expect.objectContaining({ amountSats: 5_000, sellerPeer: bobKey }));
  });

  it("guards pasted secrets with SecretGuardDialog, keeps secrets out of group names, and reuses createdGroupRef on retry", async () => {
    const bobPub = toZ32(new Uint8Array(32).fill(41));
    const createGroupSpy = vi.fn(async () => ({ groupId: "grp-retry-1" }));
    const enableLinkSpy = vi.fn(async () => ({ link: "group1/grp-retry-1/k" }));
    // Bob accepts at once: a member of grp-retry-1 by the time the invitation call returns
    const bobMem = toZ32(new Uint8Array(32).fill(42));
    const inviteSpy = vi.fn(async () => {
      fakeEngine.update({
        groups: [
          {
            id: "grp-retry-1",
            name: "Protected Payment",
            profile: "mesh",
            status: "active",
            canSend: true,
            isAdmin: true,
            createdAt: 1,
            lastMessageAt: 1,
            invited: [],
            memberLinks: { "link-bob": bobMem },
            members: [
              { key: toZ32(new Uint8Array(32).fill(43)), role: "admin", me: true, nick: "Ana", online: true, missing: 0 },
              { key: bobMem, role: "member", me: false, nick: "Bob", online: true, missing: 0 },
            ],
          } as never,
        ],
      });
    });
    let attempts = 0;
    const proposeSpy = vi.fn(async () => {
      attempts += 1;
      if (attempts === 1) throw new Error("Temporary relay timeout");
      return { escrow: { id: "esc-retry-1" }, messageId: "m-r1", cardMessageId: "c-r1" };
    });

    fakeEngine.on("createGroup", createGroupSpy);
    fakeEngine.on("enableGroupLink", enableLinkSpy);
    fakeEngine.on("inviteToGroup", inviteSpy);
    fakeEngine.on("escrowPropose", proposeSpy as never);
    fakeEngine.setState({
      settings: { nick: "Ana" } as never,
      links: [
        {
          id: "link-bob",
          peerPubKeyZ32: bobPub,
          label: "Bob",
          profile: "paired-chat/1",
          dataLink: "open",
        } as never,
      ],
      groups: [],
    });

    const mnemonic = "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about";
    const { user } = renderApp(
      <PlsEscrowStudio chat={{ linkId: "link-bob", contactName: "Bob" }} onClose={() => {}} />,
      { route: "/chat/link-bob" },
    );

    fireEvent.change(screen.getByTestId("pls-protected-description"), { target: { value: mnemonic } });
    await user.click(screen.getByTestId("pls-protected-submit"));

    // SecretGuardDialog intercepts before createGroup or escrowPropose runs
    expect(screen.getByTestId("secret-guard")).toBeInTheDocument();
    expect(createGroupSpy).not.toHaveBeenCalled();
    expect(proposeSpy).not.toHaveBeenCalled();

    // Confirming "Send anyway" falls back to neutral "Protected Payment" group name (never exposing the mnemonic in group title),
    // enables group link for "invite-later", and fails once on escrowPropose
    await user.click(screen.getByTestId("secret-guard-send"));
    await waitFor(() => expect(screen.getByTestId("pls-protected-error")).toBeInTheDocument());
    expect(createGroupSpy).toHaveBeenCalledTimes(1);
    expect(createGroupSpy).toHaveBeenCalledWith({ name: "Protected Payment", profile: "mesh" });
    expect(enableLinkSpy).toHaveBeenCalledTimes(1);
    expect(proposeSpy).toHaveBeenCalledTimes(1);

    // Retrying reuses grp-retry-1 instead of creating a duplicate group
    await user.click(screen.getByTestId("pls-protected-submit"));
    await user.click(screen.getByTestId("secret-guard-send"));
    await waitFor(() => expect(proposeSpy).toHaveBeenCalledTimes(2));
    expect(createGroupSpy).toHaveBeenCalledTimes(1);
    expect(inviteSpy).toHaveBeenCalledTimes(1);
  });

  it("from a 1:1 chat, posts nothing into a new group when an invitation fails or is turned down, and says so", async () => {
    const bobPub = toZ32(new Uint8Array(32).fill(51));
    const carolPub = toZ32(new Uint8Array(32).fill(52));
    const createGroupSpy = vi.fn(async () => ({ groupId: "grp-fail-1" }));
    let inviteFails = true;
    const inviteSpy = vi.fn(async ({ linkId }: { linkId: string }) => {
      if (inviteFails && linkId === "link-bob") throw new Error("Bob is offline");
    });
    const proposeSpy = vi.fn(async () => ({ escrow: { id: "esc-fail-1" }, messageId: "m-f1", cardMessageId: "c-f1" }));
    fakeEngine.on("createGroup", createGroupSpy);
    fakeEngine.on("inviteToGroup", inviteSpy as never);
    fakeEngine.on("escrowPropose", proposeSpy as never);
    const links = [
      { id: "link-bob", peerPubKeyZ32: bobPub, label: "Bob", profile: "paired-chat/1", dataLink: "open" } as never,
      { id: "link-carol", peerPubKeyZ32: carolPub, label: "Carol", profile: "paired-chat/1", dataLink: "open" } as never,
    ];
    fakeEngine.setState({ settings: { nick: "Ana" } as never, links, groups: [] });

    const onClose = vi.fn();
    const { user } = renderApp(
      <PlsEscrowStudio chat={{ linkId: "link-bob", contactName: "Bob" }} onClose={onClose} />,
      { route: "/chat/link-bob" },
    );
    fireEvent.change(screen.getByTestId("pls-protected-description"), { target: { value: "Logo files" } });

    // The recipient's invitation fails: said, the view stays, and no request goes into a group with only me
    await user.click(screen.getByTestId("pls-protected-submit"));
    await waitFor(() => expect(screen.getByTestId("pls-protected-error")).toHaveTextContent(/Could not invite.*Bob/));
    await user.click(screen.getByTestId("pls-protected-error-info"));
    expect(screen.getByTestId("pls-protected-error-details")).toHaveTextContent("Bob is offline");
    expect(proposeSpy).not.toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();

    // Again, in the same group: both invitations go out, and it waits for them
    inviteFails = false;
    const group = (invited: string[]) => ({
      id: "grp-fail-1",
      name: "Logo files",
      profile: "mesh",
      status: "active",
      canSend: true,
      isAdmin: true,
      createdAt: 1,
      lastMessageAt: 1,
      invited,
      memberLinks: {},
      members: [{ key: toZ32(new Uint8Array(32).fill(53)), role: "admin", me: true, nick: "Ana", online: true, missing: 0 }],
    }) as never;
    act(() => fakeEngine.update({ groups: [group(["link-carol"])] }));
    // The wait is said in a polite status region that is there before it, so a screen reader reads it out
    const status = screen.getByTestId("pls-protected-waiting-status");
    expect(status).toHaveAttribute("role", "status");
    expect(status).toHaveAttribute("aria-live", "polite");
    expect(status).toBeEmptyDOMElement();
    await user.click(screen.getByTestId("pls-protected-submit"));
    await waitFor(() => expect(screen.getByTestId("pls-protected-waiting")).toHaveTextContent("Bob"));
    expect(screen.getByTestId("pls-protected-waiting").closest('[role="status"]')).toBe(status);
    expect(createGroupSpy).toHaveBeenCalledTimes(1);
    expect(inviteSpy.mock.calls.map(([p]) => p.linkId)).toEqual(["link-bob", "link-bob"]);
    act(() => fakeEngine.update({ groups: [group(["link-bob", "link-carol"])] }));

    // Bob turns it down: said, and nothing is sent
    act(() => fakeEngine.update({ groups: [group(["link-carol"])] }));
    await waitFor(() => expect(screen.getByTestId("pls-protected-error")).toHaveTextContent(/Bob.*not joining/));
    expect(screen.queryByTestId("pls-protected-waiting")).toBeNull();
    expect(screen.getByTestId("pls-protected-submit")).toBeEnabled();
    expect(proposeSpy).not.toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();
  });
});
