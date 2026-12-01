import type { Page } from "@playwright/test";
import { serveBoltzMutinynet, serveHoldInvoiceMint, segwitAddress, type BoltzDouble, type MintDouble } from "../support/cashuL1Doubles";
import { createWallet, expect, getTestCoins, openApp, openWallet, test, TEST_COINS, type Peer } from "../support/fixtures";
import { mockMainnetMints } from "../support/mint";

/**
 * Cashu -> Bitcoin Layer 1 through Boltz v2 (WISP 201), driven from the Cashu card's Send as a person does, against
 * local doubles of the mint, Boltz and Esplora (support/cashuL1Doubles.ts): the claim the app signs spends the Taproot
 * lockup to the pasted address, a page reload in the middle of a swap does not lose it, a swap Boltz lets expire gives
 * the ecash back, and an address of the other network is refused before any mint or Boltz is asked.
 */

/** The card's spendable balance: its first figure (a "set aside" line may follow). */
const balance = (page: Page) => page.getByTestId("wallet-balance").innerText().then((t) => Number(/[\d,]+/.exec(t)?.[0].replace(/,/g, "")));
const setAside = (page: Page) => page.getByTestId("wallet-set-aside").innerText().then((t) => Number(/[\d,]+/.exec(t)?.[0].replace(/,/g, "")), () => 0);

async function withdrawSetup(p: Peer): Promise<{ mint: MintDouble; boltz: BoltzDouble; destination: string }> {
  const destination = segwitAddress("testnet");
  const mint = await serveHoldInvoiceMint(p.context);
  const boltz = await serveBoltzMutinynet(p.context, destination, mint);
  await createWallet(p, "cashu", "testnet");
  await getTestCoins(p);
  await expect.poll(() => balance(p.page)).toBe(TEST_COINS);
  return { mint, boltz, destination };
}

/** Send → the address → an amount → its quote (the Boltz route) → Withdraw. */
async function startWithdrawal(page: Page, destination: string, sats: number): Promise<void> {
  await page.getByTestId("wallet-send").click();
  await page.getByTestId("wallet-pay-input").fill(destination);
  await expect(page.getByTestId("cashu-onchain-panel")).toBeVisible();
  await page.getByTestId("cashu-onchain-amount").fill(String(sats));
  await page.getByTestId("cashu-onchain-quote-btn").click();
  await expect(page.getByTestId("cashu-onchain-route-badge")).toContainText("Boltz");
  await expect(page.getByTestId("cashu-onchain-resolved-address")).toContainText(destination);
  await page.getByTestId("cashu-onchain-submit").click();
}

test(
  "a Boltz withdrawal to a pasted tb1 address claims the Taproot lockup to that address and shows its txid",
  { tag: ["@feature:wallet.cashu.onchain-swap.engine", "@feature:wallet.cashu.onchain-swap.ui"] },
  async ({ peer }) => {
  test.setTimeout(3 * 60_000);
  const alice = await peer("cashu-l1-boltz");
  const page = alice.page;
  const { mint, boltz, destination } = await withdrawSetup(alice);

  await startWithdrawal(page, destination, 4_000);
  // Boltz locks up once the mint holds its invoice: the melt is in, the hold is on.
  await expect.poll(() => [...mint.melts.values()].map((m) => m.state)).toEqual(["PENDING"]);
  boltz.lockupVisible = true;

  await expect(page.getByTestId("cashu-onchain-settled")).toBeVisible({ timeout: 60_000 });
  expect(boltz.claims).toHaveLength(1);
  const [claim] = boltz.claims;
  expect(claim!.destination).toBe(destination);
  expect(claim!.payoutSats).toBeGreaterThanOrEqual(4_000);
  await expect(page.getByTestId("cashu-onchain-settled-notice")).toContainText("Withdrawal broadcast to Bitcoin Layer 1.");
  await expect(page.getByTestId("cashu-onchain-settled-explorer")).toHaveAttribute("href", `https://mutinynet.com/tx/${claim!.txid}`);

  // The claim revealed the preimage: the mint's hold settles, its fee reserve comes back as change.
  const swap = boltz.swaps[0]!;
  await expect.poll(() => balance(page), { timeout: 30_000 }).toBe(TEST_COINS - swap.invoiceAmount);
  await page.getByTestId("cashu-onchain-done").click();
  await page.getByTestId("wallet-history").click();
  const row = page.getByTestId("wallet-tx").first();
  await expect(row).toContainText("Withdrawn to Bitcoin");
  await expect(row.getByTestId("wallet-tx-txid")).toContainText(claim!.txid.slice(0, 10));
  expect(boltz.refused).toEqual([]);
  expect(boltz.unknown).toEqual([]);
});

test(
  "a page reload in the middle of a Boltz swap keeps it, and the app claims the lockup by itself once it appears",
  { tag: ["@feature:wallet.cashu.onchain-swap.engine", "@feature:wallet.cashu.onchain-swap.ui"] },
  async ({ peer }) => {
  test.setTimeout(4 * 60_000);
  const alice = await peer("cashu-l1-reload");
  const page = alice.page;
  const { mint, boltz, destination } = await withdrawSetup(alice);

  await startWithdrawal(page, destination, 3_000);
  await expect.poll(() => mint.meltCalls).toBe(1);
  // The app goes away while it waits for Boltz's lockup: its in-memory watch is gone with it.
  await openApp(page, alice.name, () => page.reload());
  await openWallet(alice, "cashu-testnet");
  await page.getByTestId("wallet-send").click();
  const row = page.getByTestId("cashu-onchain-swap-row");
  await expect(row).toHaveAttribute("data-swap-state", "melting");
  await expect(row).toContainText(destination);
  // Held while it waits: not spendable, not lost.
  await expect.poll(async () => (await balance(page)) + (await setAside(page))).toBe(TEST_COINS);
  expect(await balance(page)).toBeLessThan(TEST_COINS);
  expect(boltz.claims).toEqual([]);

  // Boltz locks up now. Nobody presses Retry / Recover: the swap read back from IndexedDB is claimed on its own.
  boltz.lockupVisible = true;
  await expect.poll(() => boltz.claims.length, { timeout: 60_000 }).toBe(1);
  expect(boltz.claims[0]!.destination).toBe(destination);
  await expect.poll(() => balance(page), { timeout: 30_000 }).toBe(TEST_COINS - boltz.swaps[0]!.invoiceAmount);
  await page.getByTestId("wallet-history").click();
  await expect(page.getByTestId("wallet-tx").first()).toContainText("Withdrawn to Bitcoin");
  await expect(page.getByTestId("wallet-tx").first().getByTestId("wallet-tx-txid")).toContainText(boltz.claims[0]!.txid.slice(0, 10));
  expect(boltz.swaps).toHaveLength(1);
  expect(boltz.refused).toEqual([]);
  expect(boltz.unknown).toEqual([]);
});

test(
  "a Boltz swap that expires before its lockup gives the ecash back, and a reload keeps it back",
  { tag: ["@feature:wallet.cashu.onchain-swap.engine", "@feature:wallet.cashu.onchain-swap.ui"] },
  async ({ peer }) => {
  test.setTimeout(3 * 60_000);
  const alice = await peer("cashu-l1-expired");
  const page = alice.page;
  const { mint, boltz, destination } = await withdrawSetup(alice);

  await startWithdrawal(page, destination, 2_500);
  await expect.poll(() => mint.meltCalls).toBe(1);
  // Boltz never locks up and lets the swap expire: its hold invoice is cancelled, the mint's melt ends unpaid.
  boltz.expired = true;

  await expect(page.getByTestId("cashu-onchain-error")).toBeVisible({ timeout: 60_000 });
  await expect.poll(() => [...mint.melts.values()].map((m) => m.state)).toEqual(["UNPAID"]);
  await expect.poll(() => balance(page), { timeout: 30_000 }).toBe(TEST_COINS);
  expect(boltz.claims).toEqual([]);

  await openApp(page, alice.name, () => page.reload());
  await openWallet(alice, "cashu-testnet");
  await expect.poll(() => balance(page)).toBe(TEST_COINS);
  await page.getByTestId("wallet-send").click();
  await expect(page.getByTestId("cashu-onchain-swap-row")).toHaveCount(0);
  await page.getByTestId("wallet-history").click();
  await expect(page.getByTestId("wallet-history-list")).not.toContainText("Withdrawn to Bitcoin");
  expect(boltz.unknown).toEqual([]);
});

test(
  "an address of the other network is refused on the Cashu card's Send before any mint or Boltz is asked",
  { tag: ["@feature:wallet.cashu.onchain-swap.ui"] },
  async ({ peer }) => {
  test.setTimeout(3 * 60_000);
  const alice = await peer("cashu-l1-networks");
  const page = alice.page;
  const { mint, boltz } = await withdrawSetup(alice);
  const mismatch = page.getByTestId("cashu-onchain-network-mismatch");

  // Testnet card: a Mainnet address, bare or in a BIP-21 link, opens no withdrawal.
  await page.getByTestId("wallet-send").click();
  for (const text of [segwitAddress("mainnet"), `bitcoin:${segwitAddress("mainnet")}?amount=0.0001`]) {
    await page.getByTestId("wallet-pay-input").fill(text);
    await expect(mismatch).toHaveText("This is a Mainnet Bitcoin address. Switch to your Mainnet Cashu wallet to pay it.");
    await expect(page.getByTestId("cashu-onchain-panel")).toHaveCount(0);
  }

  // Mainnet card: a Testnet address is refused the same way.
  await mockMainnetMints(alice.context);
  await createWallet(alice, "cashu", "mainnet");
  await openWallet(alice, "cashu-mainnet");
  await page.getByTestId("wallet-send").click();
  await page.getByTestId("wallet-pay-input").fill(segwitAddress("testnet"));
  await expect(mismatch).toHaveText("This is a Testnet Bitcoin address. Switch to your Testnet Cashu wallet to pay it.");
  await expect(page.getByTestId("cashu-onchain-panel")).toHaveCount(0);

  expect(mint.melts.size).toBe(0);
  expect(boltz.swaps).toEqual([]);
  expect(boltz.unknown).toEqual([]);
});
