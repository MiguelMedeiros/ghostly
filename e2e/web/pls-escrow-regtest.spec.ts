import type { Locator } from "@playwright/test";
import { endpoints } from "../infra/env.mjs";
import { chat, expect, openProfilePage, say, test, type Peer } from "../support/fixtures";

/**
 * Protected Payment (WISP 208, 2-of-3 Taproot) between three browsers on e2e/infra's regtest chain: bitcoind and its
 * Esplora (electrs), no mock in between. GHOSTLY_BDK_REGTEST=1 with e2e/infra up (npm run e2e:infra:up).
 *
 * The New Escrow sheet offers the public test networks only, so each escrow is proposed on regtest through the test
 * bridge, with the chain's Esplora; everything after is the app's own UI: Join from the bar, Fund with a pasted
 * deposit the regtest miner's wallet signed (broadcast through Esplora), Release and Co-sign, Dispute, Award and
 * Co-sign, and a reload at each stage in between. Each payout is checked in bitcoind: confirmed, spending the deposit.
 */

const ESPLORA = endpoints.esplora;
const { url: RPC, user: USER, password: PASSWORD } = endpoints.bitcoind;
const run = Math.random().toString(36).slice(2, 10);
const minerWallet = `ghostly-escrow-e2e-${run}`;

async function rpc<T = unknown>(method: string, params: unknown[] = [], wallet = ""): Promise<T> {
  const response = await fetch(wallet ? `${RPC}/wallet/${wallet}` : RPC, {
    method: "POST",
    signal: AbortSignal.timeout(30_000),
    headers: { authorization: `Basic ${btoa(`${USER}:${PASSWORD}`)}`, "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "1.0", id: "ghostly", method, params }),
  });
  const reply = (await response.json()) as { result: T; error: { message: string } | null };
  if (reply.error) throw new Error(`${method}: ${reply.error.message}`);
  return reply.result;
}

const mine = async (blocks = 1) => rpc("generatetoaddress", [blocks, await rpc<string>("getnewaddress", [], minerWallet)]);

/** Resolves once Esplora has indexed bitcoind's tip. */
async function esploraSynced(): Promise<void> {
  const target = await rpc<number>("getblockcount");
  await expect.poll(async () => Number(await (await fetch(`${ESPLORA}/blocks/tip/height`)).text()), { timeout: 60_000 }).toBeGreaterThanOrEqual(target);
}

/** A deposit from the miner's wallet paying `sats` to `address`, signed and not broadcast: what a user pastes. */
async function depositHex(address: string, sats: number): Promise<string> {
  const raw = await rpc<string>("createrawtransaction", [[], [{ [address]: (sats / 1e8).toFixed(8) }]]);
  const funded = await rpc<{ hex: string }>("fundrawtransaction", [raw, { fee_rate: 2 }], minerWallet);
  return (await rpc<{ hex: string }>("signrawtransactionwithwallet", [funded.hex], minerWallet)).hex;
}

interface ChainTx { confirmations?: number; vin: { txid: string }[]; vout: { value: number; scriptPubKey: { address?: string } }[] }

async function setName(peer: Peer, name: string): Promise<void> {
  await openProfilePage(peer.page);
  await peer.page.getByTestId("account-nickname").fill(name);
  await expect(peer.page.getByTestId("account-nickname")).toHaveValue(name);
  await peer.page.goBack();
  await expect(peer.page.getByTitle("New Chat")).toBeVisible();
}

async function bridge<T = unknown>(peer: Peer, method: string, params?: unknown): Promise<T> {
  return peer.page.evaluate(async ({ method, params }) => {
    const b = (window as unknown as { __ghostlyTestEscrow?: { call: (m: string, p?: unknown) => Promise<unknown> } }).__ghostlyTestEscrow;
    if (!b) throw new Error("__ghostlyTestEscrow bridge is not enabled");
    return (await b.call(method, params)) as T;
  }, { method, params });
}

const bar = (peer: Peer, id: string): Locator => peer.page.locator(`[data-testid="active-escrow-bar"][data-card-id="${id}"]`);

async function openCard(peer: Peer, id: string): Promise<Locator> {
  await expect(bar(peer, id)).toBeVisible({ timeout: 60_000 });
  if ((await bar(peer, id).getAttribute("data-expanded")) !== "true") await bar(peer, id).getByTestId("active-escrow-toggle").click();
  const card = bar(peer, id).getByTestId("active-escrow-dropdown").locator(`[data-testid="escrow-card"][data-card-id="${id}"]`);
  await expect(card).toBeVisible({ timeout: 30_000 });
  return card;
}

async function closeCard(peer: Peer, id: string): Promise<void> {
  await expect(bar(peer, id)).toBeVisible({ timeout: 60_000 });
  if ((await bar(peer, id).getAttribute("data-expanded")) === "true") await bar(peer, id).getByTestId("active-escrow-toggle").click();
  await expect(bar(peer, id).getByTestId("active-escrow-dropdown")).toHaveCount(0);
}

test("Protected Payment on regtest: three browsers join, fund, release and arbitrate a dispute, with bitcoind confirming each payout and a reload at every stage", { tag: ["@gated", "@feature:payments.escrow.card"] }, async ({ peer }) => {
  test.skip(process.env.GHOSTLY_BDK_REGTEST !== "1", "Requires e2e/infra (npm run e2e:infra:up) and GHOSTLY_BDK_REGTEST=1");
  test.setTimeout(10 * 60_000);
  await rpc("createwallet", [minerWallet]);
  await mine(101);
  await esploraSynced();

  const [buyer, seller, arbitrator] = await Promise.all((["buyer", "seller", "arbitrator"] as const).map((role) =>
    peer(`escrow-regtest-${role}`, {
      viewport: { width: 1280, height: 880 },
      offlineMainnet: true,
      beforeOpen: async (context) => { await context.addInitScript(() => { try { localStorage.setItem("ghostly-test-escrow", "1"); } catch { /* opaque origin */ } }); },
    })));
  const all = [buyer, seller, arbitrator];
  await Promise.all([setName(buyer, "Buyer"), setName(seller, "Seller"), setName(arbitrator, "Arbitrator")]);

  // A group of the three.
  await buyer.page.getByTestId("sidebar-new-more").click();
  await buyer.page.getByTestId("new-group").click();
  await buyer.page.getByTestId("new-group-name").fill("Regtest desk");
  await buyer.page.getByTestId("new-group-create").click();
  const share = buyer.page.getByTestId("group-share-dialog");
  const invite = await share.getByTestId("group-link-url").inputValue();
  await share.getByTestId("group-share-done").click();
  const groupId = /\/group\/([^/?#]+)/u.exec(buyer.page.url())![1]!;
  const linkId = `group:${groupId}`;
  await Promise.all([seller.page.goto(invite), arbitrator.page.goto(invite)]);
  for (const p of [seller, arbitrator]) await expect(p.page.getByTestId("group-chat")).toHaveAttribute("data-status", "active", { timeout: 180_000 });
  await say(seller, "Seller here.");
  await say(arbitrator, "Arbitrator here.");
  await expect(chat(buyer).getByText("Arbitrator here.")).toBeVisible({ timeout: 90_000 });

  /** Every browser reads the regtest Esplora until its bar shows `state`. */
  async function allAt(id: string, state: string) {
    await esploraSynced();
    for (const p of all) {
      await expect.poll(async () => {
        await bridge(p, "escrowStatus", { id, linkId, refresh: true, esploraUrl: ESPLORA });
        return bar(p, id).getAttribute("data-state");
      }, { timeout: 60_000, intervals: [1_000] }).toBe(state);
    }
  }

  /** Proposed on regtest by the buyer; Join as Seller and Join as Arbitrator from the bar; the lockbox address. */
  async function proposeAndJoin(id: string, amountSats: number): Promise<string> {
    await bridge(buyer, "escrowPropose", { linkId, id, title: `Regtest ${id}`, network: "regtest", amountSats, minConfirmations: 1, terms: "Deliver the regtest milestone.", role: "buyer", esploraUrl: ESPLORA });
    await expect(bar(seller, id)).toHaveAttribute("data-state", "proposed", { timeout: 60_000 });
    await bar(seller, id).getByTestId("active-escrow-join-seller").click();
    await expect(bar(arbitrator, id).getByTestId("active-escrow-join-arbitrator")).toBeVisible({ timeout: 60_000 });
    await bar(arbitrator, id).getByTestId("active-escrow-join-arbitrator").click();
    for (const p of all) await expect(bar(p, id)).toHaveAttribute("data-state", "joined", { timeout: 60_000 });
    const address = (await (await openCard(buyer, id)).getByTestId("escrow-verified-address").innerText()).trim();
    expect(address).toMatch(/^bcrt1p[0-9a-z]{58}$/u);
    for (const p of [seller, arbitrator]) await expect((await openCard(p, id)).getByTestId("escrow-verified-address")).toHaveText(address);
    for (const p of all) await closeCard(p, id);
    return address;
  }

  /** Fund from the bar: the deposit pasted, the approval shown and approved, one block; every bar Funded. */
  async function fund(id: string, address: string, amountSats: number): Promise<string> {
    await bar(buyer, id).getByTestId("active-escrow-cta-fund").click();
    const sheet = buyer.page.getByTestId("escrow-fund-modal");
    await expect(sheet.getByTestId("escrow-fund-address")).toHaveText(address);
    await sheet.getByTestId("escrow-fund-raw-tx").fill(await depositHex(address, amountSats));
    await sheet.getByTestId("escrow-fund-raw-btn").click();
    await expect(sheet.getByTestId("escrow-wisp406-confirm")).toBeVisible({ timeout: 30_000 });
    await sheet.getByTestId("escrow-wisp406-approve").click();
    await expect(sheet).toHaveCount(0, { timeout: 30_000 });
    await expect(bar(buyer, id)).toHaveAttribute("data-state", /funded_mempool|funded_confirmed/u, { timeout: 60_000 });
    const deposit = (await bridge<{ fundingTxid?: string }>(buyer, "escrowStatus", { id, linkId })).fundingTxid!;
    expect(await rpc<{ vsize: number }>("getmempoolentry", [deposit])).toHaveProperty("vsize");
    await mine(1);
    await allAt(id, "funded_confirmed");
    return deposit;
  }

  /** Confirm from the action sheet that is open on `p`. */
  async function confirmAction(p: Peer) {
    const sheet = p.page.getByTestId("escrow-action-modal");
    await expect(sheet.getByTestId("escrow-confirm-outputs")).toBeVisible();
    await sheet.getByTestId("escrow-confirm-submit").click();
    await expect(sheet).toHaveCount(0, { timeout: 60_000 });
  }

  /** The payout bitcoind confirmed: it spends the deposit and pays one address almost all of it. */
  async function paidOnChain(id: string, deposit: string, amountSats: number): Promise<string> {
    const { settlementTxid } = await bridge<{ settlementTxid?: string }>(seller, "escrowStatus", { id, linkId, refresh: true, esploraUrl: ESPLORA });
    const txid = settlementTxid ?? (await bridge<{ settlementTxid?: string }>(buyer, "escrowStatus", { id, linkId, refresh: true, esploraUrl: ESPLORA })).settlementTxid!;
    expect(txid).toMatch(/^[0-9a-f]{64}$/u);
    await mine(1);
    const tx = await rpc<ChainTx>("getrawtransaction", [txid, true]);
    expect(tx.confirmations).toBeGreaterThan(0);
    expect(tx.vin.map((i) => i.txid)).toEqual([deposit]);
    expect(tx.vout).toHaveLength(1);
    const paid = Math.round(tx.vout[0]!.value * 1e8);
    expect(amountSats - paid).toBeGreaterThan(0);
    expect(amountSats - paid).toBeLessThan(2_000);
    await allAt(id, "settled");
    for (const p of all) await expect(bar(p, id).getByTestId("active-escrow-step")).toHaveText("Settled ✓");
    return tx.vout[0]!.scriptPubKey.address!;
  }

  // --- A cooperative release: Release by the buyer, Co-sign by the seller. -----------------------------------------
  const release = `esc_rt${run}a`;
  const releaseAddress = await proposeAndJoin(release, 85_000);
  // Every browser reads this escrow from the chain's Esplora (a regtest one has no public default).
  await allAt(release, "joined");
  // A reload once joined: the bar comes back where it was.
  await buyer.page.reload();
  await expect(bar(buyer, release)).toHaveAttribute("data-state", "joined", { timeout: 60_000 });
  const releaseDeposit = await fund(release, releaseAddress, 85_000);
  // And once funded, on another member.
  await seller.page.reload();
  await expect(bar(seller, release)).toHaveAttribute("data-state", "funded_confirmed", { timeout: 60_000 });

  await bar(buyer, release).getByTestId("active-escrow-cta-release").click();
  await confirmAction(buyer);
  await expect(bar(seller, release).getByTestId("active-escrow-cta-cosign")).toBeVisible({ timeout: 60_000 });
  // The seller reloads with the buyer's half-signed release waiting: it is still there to co-sign.
  await seller.page.reload();
  await expect(bar(seller, release).getByTestId("active-escrow-cta-cosign")).toBeVisible({ timeout: 60_000 });
  await bar(seller, release).getByTestId("active-escrow-cta-cosign").click();
  await confirmAction(seller);
  const sellerPayout = await paidOnChain(release, releaseDeposit, 85_000);
  expect((await bridge<{ roles: { seller: { payoutAddress?: string } } }>(seller, "escrowStatus", { id: release, linkId })).roles.seller.payoutAddress).toBe(sellerPayout);

  // --- A dispute: the buyer disputes, the arbitrator awards the seller, the seller co-signs. -------------------------
  const dispute = `esc_rt${run}b`;
  const disputeAddress = await proposeAndJoin(dispute, 60_000);
  await allAt(dispute, "joined");
  const disputeDeposit = await fund(dispute, disputeAddress, 60_000);
  await (await openCard(buyer, dispute)).getByTestId("escrow-action-dispute").click();
  const disputeSheet = buyer.page.getByTestId("escrow-dispute-modal");
  await disputeSheet.getByTestId("escrow-dispute-reason").fill("The milestone was not delivered.");
  await disputeSheet.getByTestId("escrow-dispute-statement-input").fill("Delivery log attached.");
  await disputeSheet.getByTestId("escrow-dispute-statement-add").click();
  await disputeSheet.getByTestId("escrow-dispute-submit").click();
  await expect(disputeSheet).toHaveCount(0);
  await closeCard(buyer, dispute);
  for (const p of all) await expect(bar(p, dispute)).toHaveAttribute("data-state", "disputed", { timeout: 60_000 });
  // The arbitrator reloads while it is disputed: the evidence is still there to judge.
  await arbitrator.page.reload();
  await expect(bar(arbitrator, dispute)).toHaveAttribute("data-state", "disputed", { timeout: 60_000 });
  await bar(arbitrator, dispute).getByTestId("active-escrow-cta-arbitrate").click();
  const judged = bar(arbitrator, dispute).getByTestId("active-escrow-dropdown").getByTestId("escrow-card");
  await expect(judged.getByTestId("escrow-evidence-hash-0")).toBeVisible({ timeout: 30_000 });
  await judged.getByTestId("escrow-action-award-seller").click();
  await confirmAction(arbitrator);
  await closeCard(arbitrator, dispute);
  await expect(bar(seller, dispute).getByTestId("active-escrow-cta-cosign")).toBeVisible({ timeout: 60_000 });
  await bar(seller, dispute).getByTestId("active-escrow-cta-cosign").click();
  await confirmAction(seller);
  await paidOnChain(dispute, disputeDeposit, 60_000);
});
