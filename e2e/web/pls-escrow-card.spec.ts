import { join } from "node:path";
import { bytesToHex, hexToBytes } from "@noble/curves/utils.js";
import { bech32m } from "@scure/base";
import type { BrowserContext, Locator, Page } from "@playwright/test";
import {
  decodeBitcoinAddress,
  decodeTx,
  derivePlsEscrowTaproot,
  encodeTx,
  escrowXonlyPubkeyFromSecret,
  txHash,
  type EscrowCard,
} from "@ghostly/core";
import { DEFAULT_ESCROW_ESPLORA_URLS } from "../../packages/browser/src/engine/escrowEsplora";
import { chat, expect, openProfilePage, say, test, type Peer } from "../support/fixtures";

interface ChainUtxo {
  txid: string;
  vout: number;
  sats: number;
  confirmations: number;
}

interface ChainOutspend {
  spent: boolean;
  txid?: string;
  vin?: number;
  confirmations: number;
}

class MockSignetChain {
  tipHeight = 210_000;
  readonly utxosByAddress = new Map<string, ChainUtxo[]>();
  readonly outspends = new Map<string, ChainOutspend>();
  readonly txsById = new Map<string, { vin: { txid: string; vout: number }[]; vout: { value: number; scriptpubkey: string }[] }>([
    ["31".repeat(32), { vin: [], vout: [{ value: 85_350, scriptpubkey: "5120" + "11".repeat(32) }] }],
    ["52".repeat(32), { vin: [], vout: [{ value: 50_350, scriptpubkey: "5120" + "22".repeat(32) }] }],
  ]);

  async attach(context: BrowserContext): Promise<void> {
    await context.addInitScript(() => {
      try {
        localStorage.setItem("ghostly-test-escrow", "1");
        localStorage.setItem("ghostly-test-pace", "desktop");
      } catch {
        // Ignore opaque origin frames.
      }
    });

    // Every explorer the app reads a Signet or Mutinynet escrow from, in any order: none of them is reached.
    const explorers = [...DEFAULT_ESCROW_ESPLORA_URLS.signet, ...DEFAULT_ESCROW_ESPLORA_URLS.mutinynet];
    await context.route(
      (url) => explorers.some((base) => url.href.startsWith(`${base}/`)),
      async (route) => {
        const req = route.request();
        const url = req.url();
        const cors = {
          "access-control-allow-origin": "*",
          "access-control-allow-methods": "GET, POST, OPTIONS",
          "access-control-allow-headers": "*",
        };

        if (req.method() === "OPTIONS") {
          return route.fulfill({ status: 204, headers: cors, body: "" });
        }

        if (url.endsWith("/blocks/tip/height")) {
          return route.fulfill({
            status: 200,
            contentType: "text/plain",
            headers: cors,
            body: String(this.tipHeight),
          });
        }

        const utxoMatch = /\/address\/([^/?#]+)\/utxo$/u.exec(url);
        if (utxoMatch) {
          const addr = decodeURIComponent(utxoMatch[1]!).toLowerCase();
          const list = this.utxosByAddress.get(addr) ?? [];
          const wire = list.map((u) => ({
            txid: u.txid,
            vout: u.vout,
            value: u.sats,
            status:
              u.confirmations > 0
                ? {
                    confirmed: true,
                    block_height: this.tipHeight - u.confirmations + 1,
                  }
                : { confirmed: false },
          }));
          return route.fulfill({
            status: 200,
            contentType: "application/json",
            headers: cors,
            body: JSON.stringify(wire),
          });
        }

        const outspendMatch = /\/tx\/([0-9a-f]{64})\/outspend\/(\d+)$/iu.exec(url);
        if (outspendMatch) {
          const key = `${outspendMatch[1]!.toLowerCase()}:${outspendMatch[2]!}`;
          const os = this.outspends.get(key) ?? { spent: false, confirmations: 0 };
          const wire = os.spent
            ? {
                spent: true,
                txid: os.txid,
                vin: os.vin ?? 0,
                status: {
                  confirmed: true,
                  block_height: this.tipHeight,
                },
              }
            : { spent: false };
          return route.fulfill({
            status: 200,
            contentType: "application/json",
            headers: cors,
            body: JSON.stringify(wire),
          });
        }

        if (url.endsWith("/tx") && req.method() === "POST") {
          const rawHex = (req.postData() ?? "").trim().toLowerCase();
          const decoded = decodeTx(hexToBytes(rawHex));
          const txid = bytesToHex(Uint8Array.from(txHash(decoded)).reverse());
          this.txsById.set(txid, {
            vin: decoded.inputs.map((inp) => ({
              txid: bytesToHex(Uint8Array.from(inp.txid).reverse()),
              vout: inp.vout,
            })),
            vout: decoded.outputs.map((out) => ({
              value: Number(out.value),
              scriptpubkey: bytesToHex(out.script),
            })),
          });

          // Mark spent inputs so settlement verification (`outspend`) succeeds immediately.
          decoded.inputs.forEach((inp, vinIdx) => {
            const prevTxid = bytesToHex(Uint8Array.from(inp.txid).reverse());
            this.outspends.set(`${prevTxid}:${inp.vout}`, {
              spent: true,
              txid,
              vin: vinIdx,
              confirmations: 1,
            });
            for (const [addr, list] of this.utxosByAddress.entries()) {
              this.utxosByAddress.set(
                addr,
                list.filter((u) => !(u.txid === prevTxid && u.vout === inp.vout)),
              );
            }
          });

          // Index P2TR outputs (`0x51 0x20 <32-byte key>`) by Signet `tb1p...` address.
          decoded.outputs.forEach((out, voutIdx) => {
            if (out.script.length === 34 && out.script[0] === 0x51 && out.script[1] === 0x20) {
              const addr = bech32m
                .encode("tb", [1, ...bech32m.toWords(out.script.slice(2))])
                .toLowerCase();
              const prev = this.utxosByAddress.get(addr) ?? [];
              this.utxosByAddress.set(addr, [
                ...prev,
                {
                  txid,
                  vout: voutIdx,
                  sats: Number(out.value),
                  confirmations: 2,
                },
              ]);
            }
          });

          return route.fulfill({
            status: 200,
            contentType: "text/plain",
            headers: cors,
            body: txid,
          });
        }

        const txMatch = /\/tx\/([0-9a-f]{64})$/iu.exec(url);
        if (txMatch && req.method() === "GET") {
          const found = this.txsById.get(txMatch[1]!.toLowerCase());
          if (found) {
            return route.fulfill({
              status: 200,
              contentType: "application/json",
              headers: cors,
              body: JSON.stringify({
                txid: txMatch[1]!.toLowerCase(),
                ...found,
                status: { confirmed: true, block_height: this.tipHeight },
              }),
            });
          }
        }

        return route.fulfill({ status: 404, headers: cors, body: "Not found" });
      },
    );
  }
}

function buildSignetFundingTxHex(
  address: string,
  sats: number,
  markerByte: number,
): { txHex: string; txid: string } {
  const spk = decodeBitcoinAddress(address, "testnet").scriptPubKey;
  const tx = {
    version: 2,
    inputs: [
      {
        txid: new Uint8Array(32).fill(markerByte),
        vout: 0,
        scriptSig: new Uint8Array(0),
        sequence: 0xfffffffd,
        witness: [new Uint8Array(64).fill(0x21)],
      },
    ],
    outputs: [{ value: BigInt(sats), script: spk }],
    lockTime: 0,
  };
  const raw = encodeTx(tx);
  return {
    txHex: bytesToHex(raw),
    txid: bytesToHex(Uint8Array.from(txHash(tx)).reverse()),
  };
}

async function setName(peer: Peer, name: string): Promise<void> {
  await openProfilePage(peer.page);
  await peer.page.getByTestId("account-nickname").fill(name);
  await expect(peer.page.getByTestId("account-nickname")).toHaveValue(name);
  await peer.page.goBack();
  await expect(peer.page.getByTitle("New Chat")).toBeVisible();
}

async function callTestBridge<T = unknown>(
  peer: Peer,
  method: string,
  params?: unknown,
): Promise<T> {
  return peer.page.evaluate(
    async ({ method, params }) => {
      const bridge = (
        window as unknown as {
          __ghostlyTestEscrow?: {
            call: (m: string, p?: unknown) => Promise<unknown>;
          };
        }
      ).__ghostlyTestEscrow;
      if (!bridge) throw new Error("__ghostlyTestEscrow bridge is not enabled");
      return (await bridge.call(method, params)) as T;
    },
    { method, params },
  );
}

async function waitGroupMemberCount(
  peer: Peer,
  groupId: string,
  expected: number,
): Promise<void> {
  await expect
    .poll(
      async () =>
        peer.page.evaluate((gid) => {
          const bridge = (
            window as unknown as {
              __ghostlyTestEscrow?: {
                state: () => { groups?: { id: string; members?: unknown[] }[] } | null;
              };
            }
          ).__ghostlyTestEscrow;
          const grp = bridge?.state()?.groups?.find((g) => g.id === gid);
          return grp?.members?.length ?? 0;
        }, groupId),
      { timeout: 120_000 },
    )
    .toBe(expected);
}

function barById(peer: Peer, escrowId: string): Locator {
  return peer.page.locator(
    `[data-testid="active-escrow-bar"][data-card-id="${escrowId}"]`,
  );
}

async function ensureDropdownOpen(peer: Peer, escrowId: string): Promise<Locator> {
  const bar = barById(peer, escrowId);
  await expect(bar).toBeVisible({ timeout: 60_000 });
  const expanded = await bar.getAttribute("data-expanded");
  if (expanded !== "true") {
    await bar.getByTestId("active-escrow-toggle").click();
  }
  const card = bar
    .getByTestId("active-escrow-dropdown")
    .locator(`[data-testid="escrow-card"][data-card-id="${escrowId}"]`);
  await expect(card).toBeVisible({ timeout: 30_000 });
  return card;
}

async function ensureDropdownClosed(peer: Peer, escrowId: string): Promise<void> {
  const bar = barById(peer, escrowId);
  await expect(bar).toBeVisible({ timeout: 60_000 });
  const expanded = await bar.getAttribute("data-expanded");
  if (expanded === "true") {
    await bar.getByTestId("active-escrow-toggle").click();
  }
  await expect(bar.getByTestId("active-escrow-dropdown")).toHaveCount(0);
}

async function assertCleanTimelineNoProtocolSpam(peer: Peer): Promise<void> {
  const list = chat(peer);
  await expect(list.locator('[data-testid="escrow-card"]')).toHaveCount(0);
  const text = await list.innerText();
  expect(text).not.toContain("pls-escrow");
  expect(text).not.toContain('"op":');
}

async function setAppearance(
  page: Page,
  language: "en" | "ar",
  colorScheme: "dark" | "light",
): Promise<void> {
  await page.evaluate(
    ({ language, colorScheme }) => {
      const current = JSON.parse(localStorage.getItem("ghostly_app_settings") ?? "{}");
      localStorage.setItem(
        "ghostly_app_settings",
        JSON.stringify({ ...current, language, colorScheme }),
      );
    },
    { language, colorScheme },
  );
  await page.reload();
  await expect(page.locator("html")).toHaveAttribute(
    "dir",
    language === "ar" ? "rtl" : "ltr",
  );
  await expect(page.locator("html")).toHaveAttribute("data-theme", colorScheme);
}

async function expectZeroOverflow(page: Page, escrowId: string, label: string): Promise<void> {
  await expect
    .poll(
      async () =>
        page.evaluate(
          (id) =>
            new Promise<{
              docOverflow: number;
              barOverflow: number;
              cardOverflow: number;
            }>((resolve) => {
              requestAnimationFrame(() => {
                const docOverflow =
                  document.documentElement.scrollWidth - window.innerWidth;
                const bar = document.querySelector<HTMLElement>(
                  `[data-testid="active-escrow-bar"][data-card-id="${id}"]`,
                );
                const barOverflow = bar ? bar.scrollWidth - bar.clientWidth : 0;
                const card = document.querySelector<HTMLElement>(
                  `[data-testid="escrow-card"][data-card-id="${id}"]`,
                );
                const cardOverflow = card ? card.scrollWidth - card.clientWidth : 0;
                resolve({
                  docOverflow: Math.max(0, docOverflow),
                  barOverflow: Math.max(0, barOverflow),
                  cardOverflow: Math.max(0, cardOverflow),
                });
              });
            }),
          escrowId,
        ),
      { message: label, timeout: 10_000 },
    )
    .toEqual({ docOverflow: 0, barOverflow: 0, cardOverflow: 0 });
}

test(
  "3-peer sticky ActiveEscrowBar hides WISP 208 protocol spam, runs 1-click Join with auto P2TR payout, minimizes/restores, verifies Taproot, funds, arbitrates SHA-256 dispute, co-signs release, and blocks spoofed addresses",
  { tag: ["@feature:payments.escrow.card"] },
  async ({ peer }) => {
    test.setTimeout(8 * 60_000);
    const shotsDir = process.env.PLS_CARD_SHOTS_DIR;
    const chain = new MockSignetChain();

    const [buyer, seller, arbitrator] = await Promise.all(
      (["buyer", "seller", "arbitrator"] as const).map((role) =>
        peer(`escrow-${role}`, {
          viewport: { width: 1280, height: 880 },
          offlineMainnet: true,
          beforeOpen: (ctx) => chain.attach(ctx),
        }),
      ),
    );

    await Promise.all([
      setName(buyer, "Buyer"),
      setName(seller, "Seller"),
      setName(arbitrator, "Arbitrator"),
    ]);

    // 1. Buyer creates a 3-peer group chat and Seller + Arbitrator join
    await buyer.page.getByTestId("sidebar-new-more").click();
    await buyer.page.getByTestId("new-group").click();
    await buyer.page.getByTestId("new-group-name").fill("PLS Escrow Desk");
    await buyer.page.getByTestId("new-group-create").click();

    const share = buyer.page.getByTestId("group-share-dialog");
    const groupInviteUrl = await share.getByTestId("group-link-url").inputValue();
    await share.getByTestId("group-share-done").click();

    const groupHashMatch = /\/group\/([^/?#]+)/u.exec(buyer.page.url());
    expect(groupHashMatch).not.toBeNull();
    const groupId = groupHashMatch![1]!;
    const groupLinkId = `group:${groupId}`;

    await Promise.all([
      seller.page.goto(groupInviteUrl),
      arbitrator.page.goto(groupInviteUrl),
    ]);
    await expect(seller.page.getByTestId("group-chat")).toHaveAttribute(
      "data-status",
      "active",
      { timeout: 180_000 },
    );
    await expect(arbitrator.page.getByTestId("group-chat")).toHaveAttribute(
      "data-status",
      "active",
      { timeout: 180_000 },
    );

    await say(seller, "Seller online and ready for the SVG milestone.");
    await say(arbitrator, "Arbitrator online for neutral 2-of-3 review.");
    await expect(
      chat(buyer).getByText("Seller online and ready for the SVG milestone."),
    ).toBeVisible({ timeout: 90_000 });
    await expect(
      chat(buyer).getByText("Arbitrator online for neutral 2-of-3 review."),
    ).toBeVisible({ timeout: 90_000 });

    await Promise.all([
      waitGroupMemberCount(buyer, groupId, 3),
      waitGroupMemberCount(seller, groupId, 3),
      waitGroupMemberCount(arbitrator, groupId, 3),
    ]);

    // -------------------------------------------------------------------------
    // Scenario A: Human `+` -> `Escrow Contract` Modal + Sticky Bar + 1-Click Join + Minimize/Restore + Dispute -> Settled
    // -------------------------------------------------------------------------
    await buyer.page.getByTestId("composer-more").click();
    await buyer.page.getByTestId("composer-escrow").click();
    const createModal = buyer.page.getByTestId("create-escrow-modal");
    await expect(createModal).toBeVisible();
    await expect(
      createModal.getByTestId("create-escrow-mode-taproot-csv-v1"),
    ).toContainText("2-of-3 + CSV Timeout");
    await createModal.getByTestId("create-escrow-amount").fill("85000");
    await expect(createModal.getByTestId("create-escrow-chip-21000")).toHaveAttribute(
      "aria-pressed",
      "false",
    );
    await createModal
      .getByTestId("create-escrow-terms")
      .fill(
        "Signet SVG Design & Audit Milestone\nDeliver responsive dark/light SVG bundle with SHA-256 manifest.",
      );
    if (shotsDir) {
      await buyer.page.screenshot({
        path: join(shotsDir, "10-create-escrow-modal-en-dark-desktop.png"),
        animations: "disabled",
      });
      await buyer.page.setViewportSize({ width: 375, height: 812 });
      await expect(createModal).toBeVisible();
      await buyer.page.screenshot({
        path: join(shotsDir, "11-create-escrow-modal-en-dark-mobile-375.png"),
        animations: "disabled",
      });
      await buyer.page.setViewportSize({ width: 1280, height: 880 });
    }
    await createModal.getByTestId("create-escrow-submit").click();
    await expect(createModal).toHaveCount(0);

    const buyerFirstBar = buyer.page.getByTestId("active-escrow-bar");
    await expect(buyerFirstBar).toHaveAttribute("data-state", "proposed", {
      timeout: 60_000,
    });
    const escrowDisputeId = (await buyerFirstBar.getAttribute("data-card-id")) ?? "";
    expect(escrowDisputeId).toMatch(/^esc_[a-z0-9]{8,48}$/);

    // Single sticky bar appears on all 3 peers at `1/3 Keys` with zero timeline spam!
    for (const p of [buyer, seller, arbitrator]) {
      await expect(barById(p, escrowDisputeId)).toHaveAttribute(
        "data-state",
        "proposed",
        { timeout: 60_000 },
      );
      await expect(
        barById(p, escrowDisputeId).getByTestId("active-escrow-step"),
      ).toHaveText("1/3 Keys");
      await assertCleanTimelineNoProtocolSpam(p);
    }

    // Verify mobile < 480px shows single `Join ▾` (`active-escrow-choose-role`) when both Seller & Arbitrator slots are open!
    await arbitrator.page.setViewportSize({ width: 375, height: 812 });
    await expect(
      barById(arbitrator, escrowDisputeId).getByTestId("active-escrow-choose-role"),
    ).toBeVisible();
    await arbitrator.page.setViewportSize({ width: 1280, height: 880 });

    // Seller clicks `Join as Seller` directly in the docked sticky bar (1 click, no payout input needed!)
    await barById(seller, escrowDisputeId)
      .getByTestId("active-escrow-join-seller")
      .click();
    await expect(
      barById(arbitrator, escrowDisputeId).getByTestId("active-escrow-step"),
    ).toHaveText("2/3 Keys", { timeout: 60_000 });

    // Arbitrator clicks `Join as Arbitrator` in 1 click -> all 3 contractSigs complete -> `Ready to Fund`!
    await barById(arbitrator, escrowDisputeId)
      .getByTestId("active-escrow-join-arbitrator")
      .click();

    for (const p of [buyer, seller, arbitrator]) {
      await expect(barById(p, escrowDisputeId)).toHaveAttribute(
        "data-state",
        "joined",
        { timeout: 60_000 },
      );
      await expect(
        barById(p, escrowDisputeId).getByTestId("active-escrow-step"),
      ).toHaveText("Ready to Fund");
      await assertCleanTimelineNoProtocolSpam(p);
    }

    // Verify `✕` Minimize collapses to compact `🔒 Escrow` pill and 1-tap restores!
    await barById(seller, escrowDisputeId)
      .getByTestId("active-escrow-minimize")
      .click();
    await expect(barById(seller, escrowDisputeId)).toHaveCount(0);
    const sellerRestorePill = seller.page.getByTestId("active-escrow-restore-pill");
    await expect(sellerRestorePill).toBeVisible();
    await sellerRestorePill.click();
    await expect(barById(seller, escrowDisputeId)).toBeVisible();

    // Expand `▾` on all 3 peers to verify identical derived `tb1p...` Signet Taproot address
    const buyerJoinedCard = await ensureDropdownOpen(buyer, escrowDisputeId);
    const sellerJoinedCard = await ensureDropdownOpen(seller, escrowDisputeId);
    const arbJoinedCard = await ensureDropdownOpen(arbitrator, escrowDisputeId);

    await expect(buyerJoinedCard.getByTestId("escrow-verified-shield")).toBeVisible({
      timeout: 30_000,
    });
    const derivedAddr = (
      await buyerJoinedCard.getByTestId("escrow-verified-address").innerText()
    ).trim();
    expect(derivedAddr).toMatch(/^tb1p[0-9a-z]{58}$/u);
    await expect(sellerJoinedCard.getByTestId("escrow-verified-address")).toHaveText(
      derivedAddr,
    );
    await expect(arbJoinedCard.getByTestId("escrow-verified-address")).toHaveText(
      derivedAddr,
    );

    if (shotsDir) {
      await buyer.page.screenshot({
        path: join(shotsDir, "01-sticky-bar-expanded-verified-en-dark-desktop.png"),
      });
    }

    // Fold dropdown back (`▴`) and verify human conversation stays crisp underneath the compact sticky bar!
    await ensureDropdownClosed(buyer, escrowDisputeId);
    await ensureDropdownClosed(seller, escrowDisputeId);
    await ensureDropdownClosed(arbitrator, escrowDisputeId);

    await say(buyer, "All 3 Taproot keys verified! Locking 85,000 test sats now.");
    await expect(
      chat(seller).getByText("All 3 Taproot keys verified! Locking 85,000 test sats now."),
    ).toBeVisible({ timeout: 60_000 });
    await assertCleanTimelineNoProtocolSpam(buyer);

    if (shotsDir) {
      await buyer.page.screenshot({
        path: join(shotsDir, "02-sticky-bar-docked-clean-chat-en-dark-desktop.png"),
      });
    }

    // Buyer clicks `Fund` CTA directly in the sticky bar -> opens QR funding sheet + WISP 406 confirm
    await barById(buyer, escrowDisputeId).getByTestId("active-escrow-cta-fund").click();
    const fundModal = buyer.page.getByTestId("escrow-fund-modal");
    await expect(fundModal.getByTestId("escrow-fund-qr")).toBeVisible();
    await expect(fundModal.getByTestId("escrow-fund-address")).toHaveText(derivedAddr);

    if (shotsDir) {
      await buyer.page.screenshot({
        path: join(shotsDir, "03-sticky-bar-fund-qr-sheet-en-dark-desktop.png"),
      });
    }

    const { txHex: fundingHex } = buildSignetFundingTxHex(derivedAddr, 85_000, 0x31);
    await fundModal.getByTestId("escrow-fund-raw-tx").fill(fundingHex);
    await fundModal.getByTestId("escrow-fund-raw-btn").click();
    await expect(fundModal.getByTestId("escrow-wisp406-confirm")).toBeVisible();
    await fundModal.getByTestId("escrow-wisp406-approve").click();
    await expect(fundModal).toHaveCount(0);
    await ensureDropdownClosed(buyer, escrowDisputeId);

    // Trigger Esplora refresh on Seller & Arbitrator so we don't wait 15s for background timer
    await Promise.all([
      callTestBridge(seller, "escrowStatus", {
        id: escrowDisputeId,
        linkId: groupLinkId,
        refresh: true,
      }),
      callTestBridge(arbitrator, "escrowStatus", {
        id: escrowDisputeId,
        linkId: groupLinkId,
        refresh: true,
      }),
    ]);

    for (const p of [buyer, seller, arbitrator]) {
      await expect(barById(p, escrowDisputeId)).toHaveAttribute(
        "data-state",
        "funded_confirmed",
        { timeout: 60_000 },
      );
    }

    // Buyer opens Dispute with WISP 501/503 SHA-256 evidence via dropdown card
    const buyerFundedCard = await ensureDropdownOpen(buyer, escrowDisputeId);
    await buyerFundedCard.getByTestId("escrow-action-dispute").click();
    const disputeModal = buyer.page.getByTestId("escrow-dispute-modal");
    await disputeModal
      .getByTestId("escrow-dispute-reason")
      .fill("Mobile SVG export missing RTL icon variants; milestone audit attached.");
    await disputeModal
      .getByTestId("escrow-dispute-statement-input")
      .fill("SHA-256 evidence manifest: seller delivered revised RTL icons in v2.");
    await disputeModal.getByTestId("escrow-dispute-statement-add").click();
    await expect(disputeModal.getByTestId("escrow-dispute-staged-0")).toBeVisible();
    await disputeModal.getByTestId("escrow-dispute-submit").click();
    await expect(disputeModal).toHaveCount(0);
    await ensureDropdownClosed(buyer, escrowDisputeId);

    // All 3 peers show Disputed state on the sticky bar, and Arbitrator sees `Arbitrate` CTA!
    for (const p of [buyer, seller, arbitrator]) {
      await expect(barById(p, escrowDisputeId)).toHaveAttribute(
        "data-state",
        "disputed",
        { timeout: 60_000 },
      );
    }
    await barById(arbitrator, escrowDisputeId)
      .getByTestId("active-escrow-cta-arbitrate")
      .click();
    const arbDisputeCard = barById(arbitrator, escrowDisputeId)
      .getByTestId("active-escrow-dropdown")
      .getByTestId("escrow-card");
    await expect(arbDisputeCard.getByTestId("escrow-evidence-hash-0")).toBeVisible({
      timeout: 30_000,
    });

    if (shotsDir) {
      await arbitrator.page.screenshot({
        path: join(shotsDir, "04-sticky-bar-disputed-arbitrator-en-dark-desktop.png"),
      });
    }

    // Arbitrator awards collateral to Seller (1st signature of 2-of-3 dispute leaf)
    await arbDisputeCard.getByTestId("escrow-action-award-seller").click();
    const arbConfirm = arbitrator.page.getByTestId("escrow-action-modal");
    await expect(arbConfirm.getByTestId("escrow-confirm-outputs")).toBeVisible();
    await expect(arbConfirm.getByTestId("escrow-confirm-fee")).toBeVisible();
    await arbConfirm.getByTestId("escrow-confirm-submit").click();
    await expect(arbConfirm).toHaveCount(0);
    await ensureDropdownClosed(arbitrator, escrowDisputeId);

    // Seller sees `Co-sign` CTA directly in the sticky bar -> clicks it -> reviews outputs & co-signs!
    await expect(
      barById(seller, escrowDisputeId).getByTestId("active-escrow-cta-cosign"),
    ).toBeVisible({ timeout: 60_000 });
    await barById(seller, escrowDisputeId)
      .getByTestId("active-escrow-cta-cosign")
      .click();

    const sellerConfirm = seller.page.getByTestId("escrow-action-modal");
    await expect(sellerConfirm.getByTestId("escrow-confirm-outputs")).toBeVisible();
    await sellerConfirm.getByTestId("escrow-confirm-submit").click();
    await expect(sellerConfirm).toHaveCount(0);
    await ensureDropdownClosed(seller, escrowDisputeId);

    // Refresh Esplora outspend check across Buyer & Arbitrator -> all 3 reach `settled` (`Settled ✓`)!
    await Promise.all([
      callTestBridge(buyer, "escrowStatus", {
        id: escrowDisputeId,
        linkId: groupLinkId,
        refresh: true,
      }),
      callTestBridge(arbitrator, "escrowStatus", {
        id: escrowDisputeId,
        linkId: groupLinkId,
        refresh: true,
      }),
    ]);

    for (const p of [buyer, seller, arbitrator]) {
      await expect(barById(p, escrowDisputeId)).toHaveAttribute(
        "data-state",
        "settled",
        { timeout: 60_000 },
      );
      await expect(
        barById(p, escrowDisputeId).getByTestId("active-escrow-step"),
      ).toHaveText("Settled ✓");
      await assertCleanTimelineNoProtocolSpam(p);
    }

    // -------------------------------------------------------------------------
    // Scenario B: Cooperative Release (Smart Selection replaces settled contract!)
    // -------------------------------------------------------------------------
    const escrowCoopId = "esc_e2ecoop02abc";
    await callTestBridge(buyer, "escrowPropose", {
      linkId: groupLinkId,
      id: escrowCoopId,
      title: "Mutinynet API Integration Milestone",
      network: "mutinynet",
      amountSats: 50_000,
      minConfirmations: 1,
      terms: "Ship verified Mutinynet Esplora adapter and unit tests.",
      role: "buyer",
    });

    await expect(barById(seller, escrowCoopId)).toHaveAttribute(
      "data-state",
      "proposed",
      { timeout: 60_000 },
    );
    await barById(seller, escrowCoopId)
      .getByTestId("active-escrow-join-seller")
      .click();

    await expect(
      barById(arbitrator, escrowCoopId).getByTestId("active-escrow-join-arbitrator"),
    ).toBeVisible({ timeout: 60_000 });
    await barById(arbitrator, escrowCoopId)
      .getByTestId("active-escrow-join-arbitrator")
      .click();

    await expect(barById(buyer, escrowCoopId)).toHaveAttribute("data-state", "joined", {
      timeout: 60_000,
    });
    const buyerCoopCard = await ensureDropdownOpen(buyer, escrowCoopId);
    const coopAddr = (
      await buyerCoopCard.getByTestId("escrow-verified-address").innerText()
    ).trim();
    await ensureDropdownClosed(buyer, escrowCoopId);

    const { txHex: coopFundHex } = buildSignetFundingTxHex(coopAddr, 50_000, 0x52);
    await callTestBridge(buyer, "escrowFund", {
      id: escrowCoopId,
      linkId: groupLinkId,
      txHex: coopFundHex,
      confirmedOwner: true,
    });
    await callTestBridge(seller, "escrowStatus", {
      id: escrowCoopId,
      linkId: groupLinkId,
      refresh: true,
    });
    await expect(barById(buyer, escrowCoopId)).toHaveAttribute(
      "data-state",
      "funded_confirmed",
      { timeout: 60_000 },
    );
    await expect(barById(seller, escrowCoopId)).toHaveAttribute(
      "data-state",
      "funded_confirmed",
      { timeout: 60_000 },
    );

    // Buyer clicks `Release` right in the sticky bar -> confirms
    await barById(buyer, escrowCoopId).getByTestId("active-escrow-cta-release").click();
    const buyerReleaseModal = buyer.page.getByTestId("escrow-action-modal");
    await expect(buyerReleaseModal.getByTestId("escrow-confirm-outputs")).toBeVisible();
    await buyerReleaseModal.getByTestId("escrow-confirm-submit").click();
    await expect(buyerReleaseModal).toHaveCount(0);
    await ensureDropdownClosed(buyer, escrowCoopId);

    // Seller clicks `Co-sign` right in the sticky bar -> cooperative release settles!
    await expect(
      barById(seller, escrowCoopId).getByTestId("active-escrow-cta-cosign"),
    ).toBeVisible({ timeout: 60_000 });
    await barById(seller, escrowCoopId)
      .getByTestId("active-escrow-cta-cosign")
      .click();
    const sellerCoopModal = seller.page.getByTestId("escrow-action-modal");
    await sellerCoopModal.getByTestId("escrow-confirm-submit").click();
    await expect(sellerCoopModal).toHaveCount(0);
    await ensureDropdownClosed(seller, escrowCoopId);

    await callTestBridge(buyer, "escrowStatus", {
      id: escrowCoopId,
      linkId: groupLinkId,
      refresh: true,
    });
    await expect(barById(buyer, escrowCoopId)).toHaveAttribute(
      "data-state",
      "settled",
      { timeout: 60_000 },
    );

    // -------------------------------------------------------------------------
    // Scenario C: 375px & 320px Mobile + English LTR & Arabic RTL + Light/Dark
    // -------------------------------------------------------------------------
    for (const width of [375, 320]) {
      await buyer.page.setViewportSize({ width, height: 812 });
      await expectZeroOverflow(buyer.page, escrowCoopId, `en dark ${width}px bar`);
      await ensureDropdownOpen(buyer, escrowCoopId);
      await expectZeroOverflow(buyer.page, escrowCoopId, `en dark ${width}px expanded`);
      if (shotsDir && width === 375) {
        await buyer.page.screenshot({
          path: join(shotsDir, "06-sticky-bar-en-dark-375px.png"),
        });
      }
      await ensureDropdownClosed(buyer, escrowCoopId);
    }

    await setAppearance(buyer.page, "en", "light");
    await buyer.page.setViewportSize({ width: 375, height: 812 });
    await buyer.page.goto(`/#/group/${groupId}`);
    await expect(barById(buyer, escrowCoopId)).toBeVisible({ timeout: 60_000 });
    await ensureDropdownOpen(buyer, escrowCoopId);
    await expectZeroOverflow(buyer.page, escrowCoopId, "en light 375px");
    if (shotsDir) {
      await buyer.page.screenshot({
        path: join(shotsDir, "07-sticky-bar-en-light-375px.png"),
      });
    }

    await setAppearance(buyer.page, "ar", "dark");
    await buyer.page.setViewportSize({ width: 375, height: 812 });
    await buyer.page.goto(`/#/group/${groupId}`);
    await expect(barById(buyer, escrowCoopId)).toBeVisible({ timeout: 60_000 });
    await ensureDropdownOpen(buyer, escrowCoopId);
    await expectZeroOverflow(buyer.page, escrowCoopId, "ar dark 375px");
    if (shotsDir) {
      await buyer.page.screenshot({
        path: join(shotsDir, "08-sticky-bar-ar-dark-375px.png"),
      });
    }

    await setAppearance(buyer.page, "ar", "light");
    for (const width of [375, 320]) {
      await buyer.page.setViewportSize({ width, height: 812 });
      await buyer.page.goto(`/#/group/${groupId}`);
      await expect(barById(buyer, escrowCoopId)).toBeVisible({ timeout: 60_000 });
      await ensureDropdownOpen(buyer, escrowCoopId);
      await expectZeroOverflow(buyer.page, escrowCoopId, `ar light ${width}px`);
      if (shotsDir && width === 375) {
        await buyer.page.screenshot({
          path: join(shotsDir, "09-sticky-bar-ar-light-375px.png"),
        });
      }
    }

    // Restore Buyer to English dark desktop for Scenario D tamper shield check
    await setAppearance(buyer.page, "en", "dark");
    await buyer.page.setViewportSize({ width: 1280, height: 880 });
    await buyer.page.goto(`/#/group/${groupId}`);
    await expect(barById(buyer, escrowCoopId)).toBeVisible({ timeout: 60_000 });

    // The bar above is the Buyer's own state: the four reloads left its group links to come back. A line both
    // members see proves the Buyer reaches them again before the tamper proposal's 60 s waits start.
    await say(buyer, "Back after the appearance checks, proposing the tamper test.");
    for (const p of [seller, arbitrator]) {
      await expect(
        chat(p).getByText("Back after the appearance checks, proposing the tamper test."),
      ).toBeVisible({ timeout: 120_000 });
    }

    // -------------------------------------------------------------------------
    // Scenario D: Tampered card.address auto-expands hard red Security Block Shield!
    // -------------------------------------------------------------------------
    const escrowTamperId = "esc_e2etamper03a";
    await callTestBridge(buyer, "escrowPropose", {
      linkId: groupLinkId,
      id: escrowTamperId,
      title: "Tampered Taproot Address Shield Check",
      network: "signet",
      amountSats: 42_000,
      minConfirmations: 1,
      terms: "Verify UI blocks when proposer card carries a spoofed tb1p address while ignoring non-proposer card DoS.",
      role: "buyer",
    });

    await expect(barById(seller, escrowTamperId)).toHaveAttribute(
      "data-state",
      "proposed",
      { timeout: 60_000 },
    );
    await expect(
      barById(seller, escrowTamperId).getByTestId("active-escrow-position"),
    ).toHaveText("1/3");
    await barById(seller, escrowTamperId)
      .getByTestId("active-escrow-join-seller")
      .click();

    await expect(
      barById(arbitrator, escrowTamperId).getByTestId("active-escrow-join-arbitrator"),
    ).toBeVisible({ timeout: 60_000 });
    await barById(arbitrator, escrowTamperId)
      .getByTestId("active-escrow-join-arbitrator")
      .click();

    await expect(barById(buyer, escrowTamperId)).toHaveAttribute(
      "data-state",
      "joined",
      { timeout: 60_000 },
    );
    await expect(
      barById(buyer, escrowTamperId).getByTestId("active-escrow-cta-fund"),
    ).toBeVisible();

    const attackerAddress = derivePlsEscrowTaproot({
      buyerXonly: escrowXonlyPubkeyFromSecret(new Uint8Array(32).fill(0x71)),
      sellerXonly: escrowXonlyPubkeyFromSecret(new Uint8Array(32).fill(0x72)),
      arbitratorXonly: escrowXonlyPubkeyFromSecret(new Uint8Array(32).fill(0x73)),
      quorum: 1,
      termsHash: "ab".repeat(32),
      amountSats: 42_000,
      network: "signet",
    }).address;

    const spoofedCard: EscrowCard = {
      kind: "escrow",
      id: escrowTamperId,
      title: "Tampered Taproot Address Shield Check",
      state: "joined",
      network: "signet",
      collateralType: "taproot-v0",
      amountSats: 42_000,
      termsHash: "ab".repeat(32),
      address: attackerAddress,
      roles: {
        buyer: { label: "Buyer", signed: true },
        seller: { label: "Seller", signed: true },
        arbitrator: { label: "Arbitrator", signed: true },
      },
      confirmations: 0,
      minConfirmations: 1,
    };

    // Non-proposer spoofed card cannot DoS-block the buyer from funding.
    await callTestBridge(seller, "sendGroupMessage", {
      groupId,
      text: "Non-proposer spoofed card injection",
      card: spoofedCard,
    });
    await expect(
      barById(buyer, escrowTamperId).getByTestId("active-escrow-cta-fund"),
    ).toBeVisible();

    // Proposer's spoofed card latches data-blocked="true" and auto-expands the red mismatch banner on peers!
    await callTestBridge(buyer, "sendGroupMessage", {
      groupId,
      text: "Proposer spoofed card injection",
      card: spoofedCard,
    });

    await expect(barById(seller, escrowTamperId)).toHaveAttribute(
      "data-blocked",
      "true",
      { timeout: 60_000 },
    );
    await expect(
      barById(seller, escrowTamperId)
        .getByTestId("active-escrow-dropdown")
        .getByTestId("escrow-mismatch-banner"),
    ).toBeVisible({ timeout: 30_000 });
    await assertCleanTimelineNoProtocolSpam(seller);

    if (shotsDir) {
      await seller.page.screenshot({
        path: join(shotsDir, "05-sticky-bar-mismatch-shield-en-dark-desktop.png"),
      });
    }

    // Also verify 320px zero-overflow on the blocked banner
    await seller.page.setViewportSize({ width: 320, height: 812 });
    await expectZeroOverflow(seller.page, escrowTamperId, "en dark 320px mismatch");
  },
);
