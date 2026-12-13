// covers: profiles.delete
import "fake-indexeddb/auto";
import { screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it } from "vitest";
import { DeleteProfileDialog } from "../../components/DeleteProfileDialog";
import { profileSummary } from "../../lib/profileData";
import { namespaceOf, registerProfile } from "../../lib/profiles";
import { renderApp } from "../render";

/*
 * Delete profile's dialog lists what goes with the profile. Sats a Cashu -> Bitcoin Layer 1 withdrawal has taken and not
 * yet paid out are in neither the proofs nor a wallet's key, and an escrow's coins are spent with keys from this
 * profile's escrow seed: deleting the profile took both while the dialog named neither.
 */

const OTHER = "abcdefghij";

/** A withdrawal row as the engine stores it (`cashuOnchainSwap-<id>` in settings), in `state`. */
const swap = (id: string, state: string, totalCashuSats: number) => ({
  id, route: "boltz_reverse_swap", state, network: "testnet", bitcoinNetwork: "testnet", mint: "https://mint.test",
  destinationAddress: "tb1qexample", destinationSource: "explicit", invoiceAmountSats: totalCashuSats - 100,
  expectedOnchainAmountSats: totalCashuSats - 600, totalCashuSats, feeRateSatPerVb: 2, meltQuoteId: `q-${id}`,
  createdAt: 1, updatedAt: 2,
});

/** An escrow record (`escrowRecords` in settings) whose machine is in `state`. */
const escrow = (id: string, state: string, extra: Record<string, unknown> = {}, machine: Record<string, unknown> = {}) => ({
  id, linkId: "l1", cardOwnerIsMe: true, addressMismatch: false, explorerUrls: [], rejectedFrames: 0, pollFailures: 0,
  machine: { id, state, amountSats: 40_000, sellerBondSats: 0, totalCollateralSats: 40_000, roles: {}, ...machine },
  ...extra,
});

/** OTHER's peer database with these settings rows (value, key), as its own engine left them. */
async function withSettings(rows: [unknown, string][]): Promise<void> {
  const db = await new Promise<IDBDatabase>((resolve, reject) => {
    const r = indexedDB.open(`ghostly_${namespaceOf(OTHER)}`, 1);
    r.onupgradeneeded = () => { r.result.createObjectStore("settings"); r.result.createObjectStore("proofs", { keyPath: "secret" }); };
    r.onsuccess = () => resolve(r.result);
    r.onerror = () => reject(r.error);
  });
  await new Promise<void>((resolve, reject) => {
    const tx = db.transaction("settings", "readwrite");
    for (const [value, key] of rows) tx.objectStore("settings").put(value, key);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
  db.close();
}

const SEED: [unknown, string] = [{ v: 1, sealed: "x" }, "escrowMasterSeed"];

async function summaryLine(language?: "ar"): Promise<string> {
  renderApp(<DeleteProfileDialog entry={{ id: OTHER, name: "Other", createdAt: 0 }} onClose={() => {}} />, language ? { language } : undefined);
  const line = screen.getByTestId("delete-profile-summary");
  await waitFor(() => expect(line.textContent).not.toMatch(/Reading|القراءة/));
  return line.textContent ?? "";
}

beforeEach(async () => {
  localStorage.clear();
  for (const { name } of await indexedDB.databases()) if (name) await new Promise<void>((resolve) => { const r = indexedDB.deleteDatabase(name); r.onsuccess = r.onerror = r.onblocked = () => resolve(); });
  registerProfile(OTHER, "Other");
});

describe("Delete profile names the sats a withdrawal or an escrow holds", () => {
  it("names a withdrawal not yet paid out and a funded escrow", async () => {
    await withSettings([[swap("s1", "lockup_seen", 50_000), "cashuOnchainSwap-s1"], [[escrow("e1", "funded_confirmed")], "escrowRecords"], SEED]);
    expect(await summaryLine()).toBe("0 chats · 50,000 sats being withdrawn to Bitcoin Layer 1 · 1 open escrow");
  });

  it("sums every open withdrawal and counts every escrow its keys still spend", async () => {
    await withSettings([
      [swap("s1", "melting", 1_000), "cashuOnchainSwap-s1"], [swap("s2", "claim_pending", 2_500), "cashuOnchainSwap-s2"],
      [swap("s3", "claimed", 9_000), "cashuOnchainSwap-s3"],
      [[
        escrow("e1", "joined"), escrow("e2", "disputed"),
        // Cancelled after joining, its address stays live; settled to a fallback payout not swept yet.
        escrow("e3", "cancelled", {}, { recomputedAddress: "tb1pescrow" }), escrow("e4", "settled", { usesFallbackPayout: true }),
        escrow("e5", "settled", { payoutSweptTxid: "ab".repeat(32), usesFallbackPayout: true }),
      ], "escrowRecords"],
      SEED,
    ]);
    expect(await summaryLine()).toBe("0 chats · 3,500 sats being withdrawn to Bitcoin Layer 1 · 4 open escrows");
    expect(await profileSummary(OTHER)).toMatchObject({ withdrawalSats: 3_500, escrows: 4 });
  });

  it("says it in Arabic, the escrows in their dual form", async () => {
    await withSettings([[swap("s1", "lockup_seen", 1), "cashuOnchainSwap-s1"], [[escrow("e1", "funded_mempool"), escrow("e2", "settling")], "escrowRecords"], SEED]);
    const line = await summaryLine("ar");
    expect(line).toContain("1 ساتوشي قيد السحب إلى الطبقة الأولى من بيتكوين");
    expect(line).toContain("ضمانان مفتوحان");
  });

  it("names no settled withdrawal and no settled, swept or closed escrow", async () => {
    await withSettings([
      [swap("s1", "claimed", 50_000), "cashuOnchainSwap-s1"], [swap("s2", "refunded", 7_000), "cashuOnchainSwap-s2"],
      [swap("s3", "failed", 3_000), "cashuOnchainSwap-s3"],
      [[
        escrow("e1", "settled", { payoutSweptTxid: "cd".repeat(32), usesFallbackPayout: true }), escrow("e2", "settled", { usesFallbackPayout: false }),
        escrow("e3", "cancelled"), escrow("e4", "proposed"),
      ], "escrowRecords"],
      SEED,
    ]);
    expect(await summaryLine()).toBe("0 chats");
  });

  it("names no escrow when the profile holds no escrow seed: no key of it goes with the profile", async () => {
    await withSettings([[[escrow("e1", "funded_confirmed")], "escrowRecords"]]);
    expect(await summaryLine()).toBe("0 chats");
  });

  it("adds nothing for a profile with neither", async () => {
    await withSettings([[{ config: { walletId: "a" } }, "arkWallet-mode-testnet"]]);
    expect(await summaryLine()).toBe("0 chats · Ark wallet");
    expect(await profileSummary(OTHER)).toMatchObject({ withdrawalSats: 0, escrows: 0 });
  });
});
