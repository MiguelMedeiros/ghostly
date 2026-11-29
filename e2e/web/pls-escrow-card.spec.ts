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

  async attach(context: BrowserContext): Promise<void> {
    await context.addInitScript(() => {
      try {
        localStorage.setItem("ghostly-test-escrow", "1");
        localStorage.setItem("ghostly-test-pace", "desktop");
      } catch {
        // Ignore opaque origin frames.
      }
    });

    await context.route(
      /^https:\/\/(mempool\.space\/signet\/api|mutinynet\.com\/api)\//u,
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

function cardById(peer: Peer, escrowId: string): Locator {
  return chat(peer)
    .locator(`[data-testid="escrow-card"][data-card-id="${escrowId}"]`)
    .first();
}

async function centerCard(card: Locator): Promise<void> {
  await expect(card).toBeVisible({ timeout: 60_000 });
  await card.evaluate((el) => {
    el.scrollIntoView({ block: "center", behavior: "instant" });
  });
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
  const metrics = await page.evaluate((id) => {
    const docOverflow = document.documentElement.scrollWidth - window.innerWidth;
    const card = document.querySelector<HTMLElement>(
      `[data-testid="escrow-card"][data-card-id="${id}"]`,
    );
    const cardOverflow = card ? card.scrollWidth - card.clientWidth : 0;
    return { docOverflow, cardOverflow };
  }, escrowId);
  expect(metrics.docOverflow, `${label}: document overflow`).toBeLessThanOrEqual(1);
  expect(metrics.cardOverflow, `${label}: card overflow`).toBeLessThanOrEqual(1);
}

test(
  "3-peer Taproot EscrowCard walks propose -> join -> address verify -> fund -> SHA-256 dispute -> arbitrator award -> settled, cooperative release, and tampered address shield",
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

    await say(seller, "Seller online");
    await say(arbitrator, "Arbitrator online");
    await expect(chat(buyer).getByText("Seller online")).toBeVisible({ timeout: 90_000 });
    await expect(chat(buyer).getByText("Arbitrator online")).toBeVisible({
      timeout: 90_000,
    });

    await Promise.all([
      waitGroupMemberCount(buyer, groupId, 3),
      waitGroupMemberCount(seller, groupId, 3),
      waitGroupMemberCount(arbitrator, groupId, 3),
    ]);

    // -------------------------------------------------------------------------
    // Scenario A: Full Dispute + SHA-256 Evidence + Arbitrator Award -> Settled
    // -------------------------------------------------------------------------
    const escrowDisputeId = "esc_e2edispute01";
    await callTestBridge(buyer, "escrowPropose", {
      linkId: groupLinkId,
      id: escrowDisputeId,
      title: "Signet SVG Design & Audit Milestone",
      network: "signet",
      amountSats: 85_000,
      minConfirmations: 1,
      terms: "Deliver responsive dark/light SVG bundle with SHA-256 manifest.",
      role: "buyer",
    });

    // Live card appears on all 3 peers in `proposed`
    for (const p of [buyer, seller, arbitrator]) {
      await expect(cardById(p, escrowDisputeId)).toHaveAttribute(
        "data-state",
        "proposed",
        { timeout: 60_000 },
      );
    }

    // Seller joins via UI sheet
    await cardById(seller, escrowDisputeId)
      .getByTestId("escrow-action-join-seller")
      .click();
    await seller.page
      .getByTestId("escrow-join-modal")
      .getByTestId("escrow-join-submit")
      .click();
    await expect(seller.page.getByTestId("escrow-join-modal")).toHaveCount(0);

    // Arbitrator joins via UI sheet
    await cardById(arbitrator, escrowDisputeId)
      .getByTestId("escrow-action-join-arbitrator")
      .click();
    await arbitrator.page
      .getByTestId("escrow-join-modal")
      .getByTestId("escrow-join-submit")
      .click();
    await expect(arbitrator.page.getByTestId("escrow-join-modal")).toHaveCount(0);

    // All 3 peers independently verify the 2-of-3 Signet Taproot address!
    for (const p of [buyer, seller, arbitrator]) {
      await expect(cardById(p, escrowDisputeId)).toHaveAttribute(
        "data-state",
        "joined",
        { timeout: 60_000 },
      );
      await expect(
        cardById(p, escrowDisputeId).getByTestId("escrow-verified-shield"),
      ).toBeVisible({ timeout: 30_000 });
    }

    const derivedAddr = (
      await cardById(buyer, escrowDisputeId)
        .getByTestId("escrow-verified-address")
        .innerText()
    ).trim();
    expect(derivedAddr).toMatch(/^tb1p[0-9a-z]{58}$/u);
    await expect(
      cardById(seller, escrowDisputeId).getByTestId("escrow-verified-address"),
    ).toHaveText(derivedAddr);
    await expect(
      cardById(arbitrator, escrowDisputeId).getByTestId("escrow-verified-address"),
    ).toHaveText(derivedAddr);

    if (shotsDir) {
      await centerCard(cardById(buyer, escrowDisputeId));
      await buyer.page.screenshot({
        path: join(shotsDir, "01-escrow-joined-verified-en-dark-desktop.png"),
      });
    }

    // Buyer opens Fund Signet Escrow sheet (QR + address + faucet + WISP 406 confirm)
    await cardById(buyer, escrowDisputeId).getByTestId("escrow-action-fund").click();
    const fundModal = buyer.page.getByTestId("escrow-fund-modal");
    await expect(fundModal.getByTestId("escrow-fund-qr")).toBeVisible();
    await expect(fundModal.getByTestId("escrow-fund-address")).toHaveText(derivedAddr);

    if (shotsDir) {
      await buyer.page.screenshot({
        path: join(shotsDir, "02-escrow-fund-qr-sheet-en-dark-desktop.png"),
      });
    }

    const { txHex: fundingHex } = buildSignetFundingTxHex(derivedAddr, 85_000, 0x31);
    await fundModal.getByTestId("escrow-fund-raw-tx").fill(fundingHex);
    await fundModal.getByTestId("escrow-fund-raw-btn").click();
    await expect(fundModal.getByTestId("escrow-wisp406-confirm")).toBeVisible();
    await fundModal.getByTestId("escrow-wisp406-approve").click();
    await expect(fundModal).toHaveCount(0);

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
      await expect(cardById(p, escrowDisputeId)).toHaveAttribute(
        "data-state",
        "funded_confirmed",
        { timeout: 60_000 },
      );
    }

    // Buyer opens Dispute with WISP 501/503 SHA-256 evidence
    await cardById(buyer, escrowDisputeId).getByTestId("escrow-action-dispute").click();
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

    // All 3 peers show Disputed state + SHA-256 evidence hash pill
    for (const p of [buyer, seller, arbitrator]) {
      await expect(cardById(p, escrowDisputeId)).toHaveAttribute(
        "data-state",
        "disputed",
        { timeout: 60_000 },
      );
      await expect(
        cardById(p, escrowDisputeId).getByTestId("escrow-evidence-hash-0"),
      ).toBeVisible({ timeout: 30_000 });
    }

    if (shotsDir) {
      await expect(
        chat(arbitrator).getByText(`Opened dispute on Taproot escrow ${escrowDisputeId}`),
      ).toBeVisible({ timeout: 30_000 });
      await centerCard(cardById(arbitrator, escrowDisputeId));
      await arbitrator.page.screenshot({
        path: join(shotsDir, "03-escrow-disputed-arbitrator-en-dark-desktop.png"),
      });
    }

    // Arbitrator awards collateral to Seller (1st signature of 2-of-3 dispute leaf)
    await cardById(arbitrator, escrowDisputeId)
      .getByTestId("escrow-action-award-seller")
      .click();
    const arbConfirm = arbitrator.page.getByTestId("escrow-action-modal");
    await expect(arbConfirm.getByTestId("escrow-confirm-outputs")).toBeVisible();
    await expect(arbConfirm.getByTestId("escrow-confirm-fee")).toBeVisible();
    await arbConfirm.getByTestId("escrow-confirm-submit").click();
    await expect(arbConfirm).toHaveCount(0);

    // Seller sees Pending 1-of-2 Co-sign Proposal with output breakdown & co-signs!
    const sellerCosignBanner = cardById(seller, escrowDisputeId).getByTestId(
      "escrow-cosign-banner",
    );
    await expect(sellerCosignBanner).toBeVisible({ timeout: 60_000 });
    await expect(
      sellerCosignBanner.getByTestId("escrow-cosign-output-0"),
    ).toBeVisible();

    if (shotsDir) {
      await centerCard(cardById(seller, escrowDisputeId));
      await seller.page.screenshot({
        path: join(shotsDir, "04-escrow-cosign-breakdown-en-dark-desktop.png"),
      });
    }

    await sellerCosignBanner.getByTestId("escrow-action-cosign").click();
    const sellerConfirm = seller.page.getByTestId("escrow-action-modal");
    await expect(sellerConfirm.getByTestId("escrow-confirm-outputs")).toBeVisible();
    await sellerConfirm.getByTestId("escrow-confirm-submit").click();
    await expect(sellerConfirm).toHaveCount(0);

    // Refresh Esplora outspend check across Buyer & Arbitrator -> all 3 reach `settled`!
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
      await expect(cardById(p, escrowDisputeId)).toHaveAttribute(
        "data-state",
        "settled",
        { timeout: 60_000 },
      );
      await expect(
        cardById(p, escrowDisputeId).getByTestId("escrow-settlement-txid"),
      ).toHaveText(/^[0-9a-f]{64}$/u);
    }

    // -------------------------------------------------------------------------
    // Scenario B: Cooperative Release (Buyer proposes -> Seller co-signs -> Settled)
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

    await expect(cardById(seller, escrowCoopId)).toHaveAttribute(
      "data-state",
      "proposed",
      { timeout: 60_000 },
    );
    await cardById(seller, escrowCoopId).getByTestId("escrow-action-join-seller").click();
    await seller.page
      .getByTestId("escrow-join-modal")
      .getByTestId("escrow-join-submit")
      .click();

    await expect(cardById(arbitrator, escrowCoopId)).toBeVisible({ timeout: 60_000 });
    await cardById(arbitrator, escrowCoopId)
      .getByTestId("escrow-action-join-arbitrator")
      .click();
    await arbitrator.page
      .getByTestId("escrow-join-modal")
      .getByTestId("escrow-join-submit")
      .click();

    await expect(cardById(buyer, escrowCoopId)).toHaveAttribute("data-state", "joined", {
      timeout: 60_000,
    });
    const coopAddr = (
      await cardById(buyer, escrowCoopId)
        .getByTestId("escrow-verified-address")
        .innerText()
    ).trim();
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
    await expect(cardById(buyer, escrowCoopId)).toHaveAttribute(
      "data-state",
      "funded_confirmed",
      { timeout: 60_000 },
    );
    await expect(cardById(seller, escrowCoopId)).toHaveAttribute(
      "data-state",
      "funded_confirmed",
      { timeout: 60_000 },
    );

    // Buyer clicks Release to Seller
    await cardById(buyer, escrowCoopId).getByTestId("escrow-action-release").click();
    const buyerReleaseModal = buyer.page.getByTestId("escrow-action-modal");
    await expect(buyerReleaseModal.getByTestId("escrow-confirm-outputs")).toBeVisible();
    await buyerReleaseModal.getByTestId("escrow-confirm-submit").click();
    await expect(buyerReleaseModal).toHaveCount(0);

    // Seller co-signs cooperative release -> settled!
    const coopCosign = cardById(seller, escrowCoopId).getByTestId(
      "escrow-cosign-banner",
    );
    await expect(coopCosign).toBeVisible({ timeout: 60_000 });
    await coopCosign.getByTestId("escrow-action-cosign").click();
    await seller.page
      .getByTestId("escrow-action-modal")
      .getByTestId("escrow-confirm-submit")
      .click();
    await callTestBridge(buyer, "escrowStatus", {
      id: escrowCoopId,
      linkId: groupLinkId,
      refresh: true,
    });
    await expect(cardById(buyer, escrowCoopId)).toHaveAttribute(
      "data-state",
      "settled",
      { timeout: 60_000 },
    );

    // -------------------------------------------------------------------------
    // Scenario C: Tampered card.address triggers hard red Security Block Shield!
    // -------------------------------------------------------------------------
    const escrowTamperId = "esc_e2etamper03a";
    await callTestBridge(buyer, "escrowPropose", {
      linkId: groupLinkId,
      id: escrowTamperId,
      title: "Tampered Taproot Address Shield Check",
      network: "signet",
      amountSats: 42_000,
      minConfirmations: 1,
      terms: "Verify UI blocks funding when peer card carries a spoofed tb1p address.",
      role: "buyer",
    });

    await expect(cardById(seller, escrowTamperId)).toHaveAttribute(
      "data-state",
      "proposed",
      { timeout: 60_000 },
    );
    await cardById(seller, escrowTamperId).getByTestId("escrow-action-join-seller").click();
    await seller.page
      .getByTestId("escrow-join-modal")
      .getByTestId("escrow-join-submit")
      .click();

    await expect(cardById(arbitrator, escrowTamperId)).toBeVisible({ timeout: 60_000 });
    await cardById(arbitrator, escrowTamperId)
      .getByTestId("escrow-action-join-arbitrator")
      .click();
    await arbitrator.page
      .getByTestId("escrow-join-modal")
      .getByTestId("escrow-join-submit")
      .click();

    await expect(cardById(buyer, escrowTamperId)).toHaveAttribute(
      "data-state",
      "joined",
      { timeout: 60_000 },
    );
    await expect(
      cardById(buyer, escrowTamperId).getByTestId("escrow-action-fund"),
    ).toBeVisible();

    // Forge a valid Signet P2TR address derived from attacker keys !== contract's 3 bound keys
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

    await callTestBridge(seller, "sendGroupMessage", {
      groupId,
      text: "Spoofed card injection",
      card: spoofedCard,
    });

    // Buyer's card immediately latches the hard red Security Block Banner and hides Fund!
    await expect(
      cardById(buyer, escrowTamperId).getByTestId("escrow-mismatch-banner"),
    ).toBeVisible({ timeout: 60_000 });
    await expect(cardById(buyer, escrowTamperId)).toHaveAttribute(
      "data-blocked",
      "true",
    );
    await expect(
      cardById(buyer, escrowTamperId).getByTestId("escrow-action-fund"),
    ).toHaveCount(0);

    if (shotsDir) {
      await cardById(buyer, escrowTamperId).scrollIntoViewIfNeeded();
      await buyer.page.screenshot({
        path: join(shotsDir, "05-escrow-mismatch-shield-en-dark-desktop.png"),
      });
    }

    // -------------------------------------------------------------------------
    // Scenario D: 375px & 320px Mobile + English LTR & Arabic RTL + Light/Dark
    // -------------------------------------------------------------------------
    for (const width of [375, 320]) {
      await buyer.page.setViewportSize({ width, height: 812 });
      await cardById(buyer, escrowDisputeId).scrollIntoViewIfNeeded();
      await expectZeroOverflow(buyer.page, escrowDisputeId, `en dark ${width}px settled`);
      await cardById(buyer, escrowTamperId).scrollIntoViewIfNeeded();
      await expectZeroOverflow(buyer.page, escrowTamperId, `en dark ${width}px mismatch`);
      if (shotsDir && width === 375) {
        await buyer.page.screenshot({
          path: join(shotsDir, "06-escrow-cards-en-dark-375px.png"),
        });
      }
    }

    await setAppearance(buyer.page, "en", "light");
    await buyer.page.setViewportSize({ width: 375, height: 812 });
    await buyer.page.goto(`/#/group/${groupId}`);
    await expect(cardById(buyer, escrowTamperId)).toBeVisible({ timeout: 60_000 });
    await cardById(buyer, escrowTamperId).scrollIntoViewIfNeeded();
    await expectZeroOverflow(buyer.page, escrowTamperId, "en light 375px");
    if (shotsDir) {
      await buyer.page.screenshot({
        path: join(shotsDir, "07-escrow-cards-en-light-375px.png"),
      });
    }

    await setAppearance(buyer.page, "ar", "dark");
    await buyer.page.setViewportSize({ width: 375, height: 812 });
    await buyer.page.goto(`/#/group/${groupId}`);
    await centerCard(cardById(buyer, escrowCoopId));
    await expectZeroOverflow(buyer.page, escrowCoopId, "ar dark 375px");
    if (shotsDir) {
      await buyer.page.screenshot({
        path: join(shotsDir, "08-escrow-cards-ar-dark-375px.png"),
      });
    }

    await setAppearance(buyer.page, "ar", "light");
    for (const width of [375, 320]) {
      await buyer.page.setViewportSize({ width, height: 812 });
      await buyer.page.goto(`/#/group/${groupId}`);
      await expect(cardById(buyer, escrowTamperId)).toBeVisible({ timeout: 60_000 });
      await cardById(buyer, escrowTamperId).scrollIntoViewIfNeeded();
      await expectZeroOverflow(buyer.page, escrowTamperId, `ar light ${width}px`);
      if (shotsDir && width === 375) {
        await buyer.page.screenshot({
          path: join(shotsDir, "09-escrow-cards-ar-light-375px.png"),
        });
      }
    }
  },
);
