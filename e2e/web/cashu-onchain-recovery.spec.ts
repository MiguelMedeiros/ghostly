import type { Page } from "@playwright/test";
import { serveBoltzMutinynet, serveHoldInvoiceMint, segwitAddress, type BoltzDouble, type MintDouble } from "../support/cashuL1Doubles";
import { createWallet, expect, getTestCoins, openWallet, test, TEST_COINS, type Peer } from "../support/fixtures";
import { mockMainnetMints } from "../support/mint";

/**
 * Cashu -> Bitcoin Layer 1 (WISP 201) from the Cashu card's Send, as a person does, against local doubles of the mint
 * and of Boltz and Esplora on mutinynet (support/cashuL1Doubles.ts). Boltz turned its swaps off, so no public network
 * has a default swap service: a mint without NUT-05 `onchain` is refused with words that say so, and no Boltz host is
 * asked. An address of the other network is refused before any mint or Boltz is asked. Recovery of a Boltz withdrawal
 * already started (claim, refund, the watcher) is covered by the engine's unit tests with an explicit Boltz URL.
 */

/** The card's spendable balance: its first figure (a "set aside" line may follow). */
const balance = (page: Page) => page.getByTestId("wallet-balance").innerText().then((t) => Number(/[\d,]+/.exec(t)?.[0].replace(/,/g, "")));

async function withdrawSetup(p: Peer): Promise<{ mint: MintDouble; boltz: BoltzDouble; destination: string }> {
  const destination = segwitAddress("testnet");
  const mint = await serveHoldInvoiceMint(p.context);
  const boltz = await serveBoltzMutinynet(p.context, destination, mint);
  await createWallet(p, "cashu", "testnet");
  await getTestCoins(p);
  await expect.poll(() => balance(p.page)).toBe(TEST_COINS);
  return { mint, boltz, destination };
}

test(
  "a mint without NUT-05 onchain is refused for a pasted tb1 address, and no Boltz host is asked",
  { tag: ["@feature:wallet.cashu.onchain-swap.engine", "@feature:wallet.cashu.onchain-swap.ui"] },
  async ({ peer }) => {
  test.setTimeout(3 * 60_000);
  const alice = await peer("cashu-l1-no-swap");
  const page = alice.page;
  const boltzAsked: string[] = [];
  alice.context.on("request", (req) => {
    if (/boltz/i.test(new URL(req.url()).hostname)) boltzAsked.push(`${req.method()} ${req.url()}`);
  });
  const { mint, boltz, destination } = await withdrawSetup(alice);

  await page.getByTestId("wallet-send").click();
  await page.getByTestId("wallet-pay-input").fill(destination);
  await expect(page.getByTestId("cashu-onchain-panel")).toBeVisible();
  await page.getByTestId("cashu-onchain-amount").fill("4000");
  await page.getByTestId("cashu-onchain-quote-btn").click();
  const notice = page.getByTestId("cashu-onchain-error");
  await expect(notice).toContainText("This mint can't pay out to Bitcoin directly.");
  await expect(notice).toContainText("Use a mint that pays out on-chain, or send over Lightning.");
  await expect(page.getByTestId("cashu-onchain-quote")).toHaveCount(0);
  await expect(page.getByTestId("cashu-onchain-submit")).toHaveCount(0);

  // Nothing was spent or set aside, and neither the mint's melt nor any Boltz was asked.
  expect(await balance(page)).toBe(TEST_COINS);
  expect(mint.melts.size).toBe(0);
  expect(mint.meltCalls).toBe(0);
  expect(boltz.swaps).toEqual([]);
  expect(boltz.unknown).toEqual([]);
  expect(boltzAsked).toEqual([]);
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
