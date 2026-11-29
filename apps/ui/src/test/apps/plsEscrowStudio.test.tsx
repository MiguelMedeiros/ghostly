import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { fireEvent, screen, waitFor, within } from "@testing-library/react";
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
  demoTestSecretKey,
  escrowXonlyPubkeyFromSecret,
  extractPlsMarketBlocksFromText,
  formatPlsEscrowBlock,
  formatPlsMarketBlock,
  parsePlsEscrowBlock,
  reducePlsMarketListings,
  sha256HexUtf8,
  signPlsMarketListing,
  validateStudioPayoutInput,
  verifyEscrowRoleBind,
  type PlsMarketSourcedEntry,
} from "../../miniapps/plsEscrowStudio/codec";
import { STUDIO_LOCALES, studioTranslatorFor } from "../../miniapps/plsEscrowStudio/i18n";
import { fakeEngine } from "../fakeEngine";
import { LANGUAGES, flatten } from "../i18n/locales";
import { renderApp } from "../render";

// covers: apps.pls-escrow-studio, payments.escrow.protocol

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
  });

  it("wires complete, placeholder-aligned, dash-clean translations across all 8 UI locales", () => {
    const enMap = flatten(STUDIO_LOCALES.en);
    expect(enMap.size).toBeGreaterThan(80);
    const placeholders = (text: string) => [...new Set(text.match(/\{\{\w+\}\}/g) ?? [])].sort();
    const pluralBase = (key: string) => /^(.+)_(zero|one|two|few|many|other)$/.exec(key)?.[1];

    for (const lang of LANGUAGES) {
      expect(studioLauncherCopy(lang).title.trim().length, lang).toBeGreaterThan(0);
      const map = flatten(STUDIO_LOCALES[lang]);
      const missing = [...enMap.keys()].filter((k) => {
        const val = map.get(k);
        return typeof val !== "string" || val.trim().length === 0;
      });
      expect(missing, `missing in ${lang}`).toEqual([]);

      const extra = [...map.keys()].filter((k) => !enMap.has(k) && !enMap.has(pluralBase(k) ?? ""));
      expect(extra, `extra in ${lang}`).toEqual([]);

      for (const [k, enVal] of enMap.entries()) {
        const locVal = String(map.get(k) ?? "");
        expect(placeholders(locVal), `${lang}.${k} placeholders`).toEqual(placeholders(String(enVal)));
        expect(locVal, `${lang}.${k} em/en dash`).not.toMatch(/[\u2014\u2013]/);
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

  it("opens lazily from the Apps page while keeping apps-none intact", async () => {
    const { user } = renderApp(<Apps />);
    expect(await screen.findByTestId("apps-none")).toBeInTheDocument();
    expect(screen.getByTestId("studio-app-pls-escrow")).toBeInTheDocument();

    await user.click(screen.getByTestId("studio-app-pls-escrow-open"));
    expect(await screen.findByTestId("pls-escrow-studio")).toBeInTheDocument();
    expect(screen.getByTestId("pls-testnet-banner")).toHaveTextContent("ESCROW_MAINNET_ENABLED = false");

    await user.click(screen.getByTestId("pls-studio-close"));
    await waitFor(() => expect(screen.queryByTestId("pls-escrow-studio")).toBeNull());
  });

  it("derives the exact WISP 208 golden vector and blocks Mainnet bc1 / 1... / 3... payout addresses", async () => {
    const { user } = renderApp(<PlsEscrowStudio onClose={() => {}} />);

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
    expect(alert).toHaveTextContent("mainnet_disabled");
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

    const { user } = renderApp(<PlsEscrowStudio initialTab="inspector" onClose={() => {}} />);
    await user.click(screen.getByTestId("pls-verify-load-current"));
    expect(screen.getByTestId("pls-verify-result")).toHaveAttribute("data-verified", "true");

    fireEvent.change(screen.getByTestId("pls-verify-textarea"), { target: { value: tamperedBlock } });
    await user.click(screen.getByTestId("pls-verify-submit"));
    const failed = screen.getByTestId("pls-verify-result");
    expect(failed).toHaveAttribute("data-verified", "false");
    expect(failed).toHaveAttribute("data-error-code", "address_mismatch");
  });

  it("verifies BIP-340 pls-market/1 listings, selects an arbitrator into Builder, and closes listings cleanly", async () => {
    const sent = vi.fn(() => ({ error: null }));
    fakeEngine.on("sendMessage", sent);
    const customSk = demoTestSecretKey("unit-test-arb");
    const customSigned = signPlsMarketListing(customSk, {
      id: "pls-unit-arb-99",
      listingType: "arbitrator",
      status: "active",
      title: "Mutinynet Rust Security Arbitrator",
      summary: "Fast deterministic Cargo & Tapscript review",
      description: "Testnet only.",
      priceSats: 2_200,
      createdAt: 1_770_000_000,
    });
    fakeEngine.on("messagePage", () => ({
      messages: [{ id: "m1", linkId: "link-1", via: "datalink", text: formatPlsMarketBlock(customSigned), sender: "peer", timestamp: 1 }],
      more: false,
    }));

    const { user } = renderApp(<ChatAppsDialog linkId="link-1" name="Ana" onClose={() => {}} />);
    await user.click(await screen.findByTestId("chat-studio-pls-escrow-open"));
    await user.click(await screen.findByTestId("pls-tab-market"));

    // Discovers the signed listing from chat messages alongside seeded Signet sample listings
    const pickBtn = await screen.findByTestId("pls-select-arbitrator-pls-unit-arb-99");
    expect(screen.getAllByTestId("pls-market-verified-badge").length).toBeGreaterThanOrEqual(4);

    // 1-click Select Arbitrator switches to Builder with xonly pubkey + fee populated
    await user.click(pickBtn);
    expect(await screen.findByTestId("pls-input-arbitrator-key")).toHaveValue(customSigned.authorXonly);
    expect(screen.getByTestId("pls-input-arbitrator-fee")).toHaveValue(2200);

    // Send formatted pls-escrow block directly to the active 1:1 chat
    await user.click(screen.getByTestId("pls-send-escrow-chat"));
    await waitFor(() => expect(sent).toHaveBeenCalledTimes(1));

    // Sign and then close a listing in the Market composer
    await user.click(screen.getByTestId("pls-tab-market"));
    await user.click(screen.getByTestId("pls-pub-sign"));
    expect(await screen.findByTestId("pls-select-arbitrator-pls-arb-signet-custom")).toBeInTheDocument();

    const closeRadio = within(screen.getByRole("radiogroup", { name: "Listing Action" })).getByRole("radio", {
      name: /Close Listing/,
    });
    await user.click(closeRadio);
    await user.click(screen.getByTestId("pls-pub-sign"));
    await waitFor(() => expect(screen.queryByTestId("pls-select-arbitrator-pls-arb-signet-custom")).toBeNull());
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

    const fileBytes = new TextEncoder().encode("raw-binary-artifact-payload");
    const file = new File([fileBytes], "patch.diff", { type: "text/plain" });
    fireEvent.change(screen.getByTestId("pls-evidence-file-input"), { target: { files: [file] } });
    await waitFor(() => expect(screen.getAllByTestId("pls-evidence-item")).toHaveLength(2));
    expect(fetchSpy).not.toHaveBeenCalled();

    unmount();

    // Verify Arabic RTL rendering translates Studio headings cleanly
    const ar = studioTranslatorFor("ar");
    renderApp(<PlsEscrowStudio onClose={() => {}} />, { language: "ar" });
    expect(screen.getByRole("heading", { level: 2 })).toHaveTextContent(ar("title"));
    expect(screen.getByTestId("pls-testnet-banner")).toHaveTextContent("ESCROW_MAINNET_ENABLED = false");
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

  it("enforces roleBindSig, proposer slot isolation, and PlsMarketSourcedEntry senderPeer binding", () => {
    const buyerSk = demoTestSecretKey("studio-default-buyer");
    const buyerXonly = escrowXonlyPubkeyFromSecret(buyerSk);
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
      sellerPayoutAddress: "tb1qw508d6qejxtdg4y5r3zarvary0c5xw7kxpjzsx",
      proposerSecretKey: buyerSk,
    });
    expect(envelope.propose).toBeDefined();
    const p = envelope.propose!;
    expect(p.roles.buyer.roleBindSig).toMatch(/^[0-9a-f]{128}$/);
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
    // Proposer slot isolation: seller and arbitrator slots on propose carry neither xonly nor payoutAddress
    expect(p.roles.seller.xonly).toBeUndefined();
    expect(p.roles.seller.payoutAddress).toBeUndefined();
    expect(p.roles.arbitrator.xonly).toBeUndefined();
    expect(p.roles.arbitrator.payoutAddress).toBeUndefined();
    expect(parsePlsEscrowBlock(block).ok).toBe(true);

    // Injecting seller.payoutAddress or MAX_SAFE_INTEGER future timestamp onto propose is rejected
    const tamperedEnvelope = structuredClone(envelope);
    tamperedEnvelope.propose!.roles.seller.payoutAddress = "tb1qw508d6qejxtdg4y5r3zarvary0c5xw7kxpjzsx";
    expect(parsePlsEscrowBlock(JSON.stringify(tamperedEnvelope)).ok).toBe(false);

    const futureTsEnvelope = structuredClone(envelope);
    futureTsEnvelope.propose!.ts = Number.MAX_SAFE_INTEGER;
    expect(parsePlsEscrowBlock(JSON.stringify(futureTsEnvelope)).ok).toBe(false);

    // PlsMarketSourcedEntry senderPeer binding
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
    const spoofedEntry: PlsMarketSourcedEntry = { senderPeer: otherPeer, content: formatPlsMarketBlock(peerBound) };
    const authenticEntry: PlsMarketSourcedEntry = { senderPeer: realPeer, content: formatPlsMarketBlock(peerBound) };
    expect(reducePlsMarketListings([spoofedEntry])).toEqual([]);
    expect(reducePlsMarketListings([authenticEntry]).map((x) => x.id)).toEqual(["pls-sourced-arb-1"]);
  });
});
