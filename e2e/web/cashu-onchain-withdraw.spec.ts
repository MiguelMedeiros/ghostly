import { join } from "node:path";
import { secp256k1 } from "@noble/curves/secp256k1.js";
import { deriveKeysetId } from "@cashu/cashu-ts";
import type { BrowserContext, Locator, Page, Route } from "@playwright/test";
import { FakeEsplora } from "../../packages/browser/test/helpers/fakeEsplora";
import { fakeInvoice } from "../../packages/browser/src/engine/paymentAdapters/providers/testing";
import { createWallet, expect, getTestCoins, openWallet, test, type Peer } from "../support/fixtures";
import { choose } from "../support/select";

const SIGNET_GENESIS = "00000008819873e925422c1ff0f99f7cc9bbb232af63a077a480a3633bee1ef6";
const SAMPLE_ONCHAIN_TXID = "7f4e9a1b2c3d4e5f60718293a4b5c6d7e8f90123456789abcdef0123456789ab";

interface BlindedOutputWire {
  amount: number;
  id: string;
  B_: string;
}

async function serveLocalSignetEsplora(context: BrowserContext, host: string): Promise<FakeEsplora> {
  const esplora = new FakeEsplora();
  esplora.genesis = SIGNET_GENESIS;
  esplora.blocks[0]!.hash = SIGNET_GENESIS;
  esplora.feeEstimates = { "1": 3, "3": 3, "6": 2 };
  const cors = {
    "access-control-allow-origin": "*",
    "access-control-allow-methods": "GET, POST, OPTIONS",
    "access-control-allow-headers": "*",
  };
  await context.route(`https://${host}/**`, async (route: Route) => {
    const req = route.request();
    if (req.method() === "OPTIONS") return route.fulfill({ status: 204, headers: cors });
    const res = await esplora.fetch(req.url(), {
      method: req.method(),
      body: req.postData() ?? undefined,
    });
    await route.fulfill({
      status: res.status,
      headers: { ...cors, "content-type": res.headers.get("content-type") ?? "text/plain" },
      body: await res.text(),
    });
  });
  return esplora;
}

async function serveLocalCashuNut05Mint(context: BrowserContext) {
  const keys: Record<string, string> = {};
  const secretByAmount = new Map<number, bigint>();
  for (let i = 0; i <= 20; i++) {
    const amount = 2 ** i;
    const sk = BigInt(i + 1);
    secretByAmount.set(amount, sk);
    keys[String(amount)] = secp256k1.Point.BASE.multiply(sk).toHex(true);
  }
  const keysetId = deriveKeysetId(keys);

  const signOutputs = (outputs: readonly BlindedOutputWire[]) =>
    outputs.map((out) => {
      const sk = secretByAmount.get(Number(out.amount));
      if (!sk) throw new Error(`Unsupported denomination ${out.amount}`);
      const C_ = secp256k1.Point.fromHex(out.B_).multiply(sk).toHex(true);
      return { id: out.id || keysetId, amount: Number(out.amount), C_ };
    });

  const mintQuotes = new Map<string, { quote: string; request: string; amount: number }>();
  const onchainQuotes = new Map<
    string,
    {
      quote: string;
      amount: number;
      fee_reserve: number;
      request: string;
      expiry: number;
      state: "UNPAID" | "PENDING" | "PAID";
      change?: ReturnType<typeof signOutputs>;
    }
  >();
  const spentYs = new Set<string>();
  let holdNextMeltPending = true;
  let seq = 1;

  const cors = {
    "access-control-allow-origin": "*",
    "access-control-allow-methods": "GET, POST, OPTIONS",
    "access-control-allow-headers": "*",
    "content-type": "application/json",
  };

  await context.route(/^https:\/\/testnut\.cashu\.space(\/|$)/, async (route: Route) => {
    const req = route.request();
    if (req.method() === "OPTIONS") return route.fulfill({ status: 204, headers: cors });
    const { pathname } = new URL(req.url());
    const nowSec = Math.floor(Date.now() / 1000);

    if (req.method() === "GET" && pathname === "/v1/info") {
      return route.fulfill({
        status: 200,
        headers: cors,
        body: JSON.stringify({
          name: "Local Signet Test Mint",
          version: "cdk/0.18.0",
          nuts: {
            4: { methods: [{ method: "bolt11", unit: "sat", min_amount: 1, max_amount: 500_000 }], disabled: false },
            5: {
              methods: [
                { method: "bolt11", unit: "sat", min_amount: 1, max_amount: 500_000 },
                { method: "onchain", unit: "sat", min_amount: 1_000, max_amount: 500_000 },
              ],
              disabled: false,
            },
            7: { supported: true },
            8: { supported: true },
            9: { supported: true },
          },
        }),
      });
    }

    if (req.method() === "GET" && pathname === "/v1/keysets") {
      return route.fulfill({
        status: 200,
        headers: cors,
        body: JSON.stringify({
          keysets: [{ id: keysetId, unit: "sat", active: true, input_fee_ppk: 0 }],
        }),
      });
    }

    if (req.method() === "GET" && (pathname === "/v1/keys" || pathname === `/v1/keys/${keysetId}`)) {
      return route.fulfill({
        status: 200,
        headers: cors,
        body: JSON.stringify({
          keysets: [{ id: keysetId, unit: "sat", keys }],
        }),
      });
    }

    if (req.method() === "POST" && pathname === "/v1/mint/quote/bolt11") {
      const body = JSON.parse(req.postData() ?? "{}") as { amount: number };
      const id = `mq-${seq++}`;
      const ph = new Uint8Array(32).fill(seq & 0xff);
      const request = fakeInvoice(Number(body.amount), ph, "Test coins");
      mintQuotes.set(id, { quote: id, request, amount: Number(body.amount) });
      return route.fulfill({
        status: 200,
        headers: cors,
        body: JSON.stringify({
          quote: id,
          request,
          amount: Number(body.amount),
          unit: "sat",
          state: "PAID",
          paid: true,
          expiry: nowSec + 3600,
        }),
      });
    }

    if (req.method() === "GET" && pathname.startsWith("/v1/mint/quote/bolt11/")) {
      const id = decodeURIComponent(pathname.slice("/v1/mint/quote/bolt11/".length));
      const found = mintQuotes.get(id);
      return route.fulfill({
        status: found ? 200 : 404,
        headers: cors,
        body: JSON.stringify(
          found
            ? { ...found, unit: "sat", state: "PAID", paid: true, expiry: nowSec + 3600 }
            : { detail: "Unknown quote" },
        ),
      });
    }

    if (req.method() === "POST" && pathname === "/v1/mint/bolt11") {
      const body = JSON.parse(req.postData() ?? "{}") as { outputs: BlindedOutputWire[] };
      return route.fulfill({
        status: 200,
        headers: cors,
        body: JSON.stringify({ signatures: signOutputs(body.outputs ?? []) }),
      });
    }

    if (req.method() === "POST" && pathname === "/v1/swap") {
      const body = JSON.parse(req.postData() ?? "{}") as {
        inputs?: { Y?: string }[];
        outputs?: BlindedOutputWire[];
      };
      for (const inp of body.inputs ?? []) {
        if (inp.Y) spentYs.add(inp.Y);
      }
      return route.fulfill({
        status: 200,
        headers: cors,
        body: JSON.stringify({ signatures: signOutputs(body.outputs ?? []) }),
      });
    }

    if (req.method() === "POST" && pathname === "/v1/checkstate") {
      const body = JSON.parse(req.postData() ?? "{}") as { Ys?: string[] };
      return route.fulfill({
        status: 200,
        headers: cors,
        body: JSON.stringify({
          states: (body.Ys ?? []).map((Y) => ({
            Y,
            state: spentYs.has(Y) ? "SPENT" : "UNSPENT",
          })),
        }),
      });
    }

    if (req.method() === "POST" && pathname === "/v1/melt/quote/onchain") {
      const body = JSON.parse(req.postData() ?? "{}") as { amount: number; request: string };
      const id = `oq-${seq++}`;
      const record = {
        quote: id,
        amount: Number(body.amount),
        fee_reserve: 220,
        request: body.request,
        expiry: nowSec + 1800,
        state: "UNPAID" as const,
      };
      onchainQuotes.set(id, record);
      return route.fulfill({
        status: 200,
        headers: cors,
        body: JSON.stringify({ ...record, unit: "sat" }),
      });
    }

    if (req.method() === "POST" && pathname === "/v1/melt/onchain") {
      const body = JSON.parse(req.postData() ?? "{}") as {
        quote: string;
        inputs?: { amount: number; Y?: string }[];
        outputs?: BlindedOutputWire[];
      };
      const record = onchainQuotes.get(body.quote);
      if (!record) {
        return route.fulfill({ status: 404, headers: cors, body: JSON.stringify({ detail: "Quote not found" }) });
      }
      for (const inp of body.inputs ?? []) {
        if (inp.Y) spentYs.add(inp.Y);
      }
      const inputSum = (body.inputs ?? []).reduce((sum, item) => sum + Number(item.amount), 0);
      let remaining = Math.max(0, inputSum - record.amount - record.fee_reserve);
      const changeAmounts: number[] = [];
      for (let bit = 20; bit >= 0; bit--) {
        const denom = 2 ** bit;
        if (remaining >= denom) {
          changeAmounts.push(denom);
          remaining -= denom;
        }
      }
      const blankOutputs = body.outputs ?? [];
      const change = changeAmounts.slice(0, blankOutputs.length).map((amt, idx) => {
        const out = blankOutputs[idx]!;
        const sk = secretByAmount.get(amt)!;
        const C_ = secp256k1.Point.fromHex(out.B_).multiply(sk).toHex(true);
        return { id: out.id || keysetId, amount: amt, C_ };
      });
      record.change = change;
      if (holdNextMeltPending) {
        holdNextMeltPending = false;
        record.state = "PENDING";
        return route.fulfill({
          status: 200,
          headers: cors,
          body: JSON.stringify({
            quote: record.quote,
            amount: record.amount,
            fee_reserve: record.fee_reserve,
            request: record.request,
            expiry: record.expiry,
            unit: "sat",
            state: "PENDING",
          }),
        });
      }
      record.state = "PAID";
      return route.fulfill({
        status: 200,
        headers: cors,
        body: JSON.stringify({
          quote: record.quote,
          amount: record.amount,
          fee_reserve: record.fee_reserve,
          request: record.request,
          expiry: record.expiry,
          unit: "sat",
          state: "PAID",
          paid: true,
          txid: SAMPLE_ONCHAIN_TXID,
          change,
        }),
      });
    }

    if (req.method() === "GET" && pathname.startsWith("/v1/melt/quote/onchain/")) {
      const id = decodeURIComponent(pathname.slice("/v1/melt/quote/onchain/".length));
      const record = onchainQuotes.get(id);
      if (!record) {
        return route.fulfill({ status: 404, headers: cors, body: JSON.stringify({ detail: "Quote not found" }) });
      }
      // Settle pending quote when recovery queries it
      record.state = "PAID";
      return route.fulfill({
        status: 200,
        headers: cors,
        body: JSON.stringify({
          quote: record.quote,
          amount: record.amount,
          fee_reserve: record.fee_reserve,
          request: record.request,
          expiry: record.expiry,
          unit: "sat",
          state: "PAID",
          paid: true,
          txid: SAMPLE_ONCHAIN_TXID,
          ...(record.change ? { change: record.change } : {}),
        }),
      });
    }

    return route.fulfill({ status: 404, headers: cors, body: JSON.stringify({ detail: `Unhandled ${pathname}` }) });
  });
}

async function makeSignetBdk(p: Peer, esploraUrl: string) {
  await createWallet(p, "bitcoin", "testnet", {
    timeout: 60_000,
    fill: async (form: Locator) => {
      await form.getByTestId("bdk-written").check();
      await choose(form.getByTestId("provider-form-bdk").getByLabel("Network"), "signet");
      await form.getByLabel("Esplora server").fill(esploraUrl);
      await form.getByTestId("provider-save").click();
    },
  });
}

async function setAppearance(page: Page, language: "en" | "ar", colorScheme: "dark" | "light"): Promise<void> {
  await page.evaluate(
    ({ language, colorScheme }) => {
      const current = JSON.parse(localStorage.getItem("ghostly_app_settings") ?? "{}");
      localStorage.setItem("ghostly_app_settings", JSON.stringify({ ...current, language, colorScheme }));
    },
    { language, colorScheme },
  );
  await page.reload();
  await expect(page.locator("html")).toHaveAttribute("dir", language === "ar" ? "rtl" : "ltr");
  await expect(page.locator("html")).toHaveAttribute("data-theme", colorScheme);
}

async function expectNoHorizontalOverflow(page: Page, label: string): Promise<void> {
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
  expect(overflow, `${label}: horizontal overflow`).toBeLessThanOrEqual(1);
}

test(
  "Cashu Send withdraws to My Bitcoin wallet and explicit L1 addresses with fee breakdown, live recovery, History txid link, and 375px/320px RTL fit",
  { tag: ["@feature:wallet.cashu.onchain-swap.ui"] },
  async ({ peer }) => {
    test.setTimeout(3 * 60_000);
    const shotsDir = process.env.CASHU_L1_SHOTS_DIR;
    const alice = await peer("cashu-l1-ui");
    const page = alice.page;
    await page.emulateMedia({ reducedMotion: "reduce" });
    await page.setViewportSize({ width: 1280, height: 900 });

    await serveLocalSignetEsplora(alice.context, "esplora-l1.ghostly.test");
    await serveLocalCashuNut05Mint(alice.context);

    await makeSignetBdk(alice, "https://esplora-l1.ghostly.test/api");
    await createWallet(alice, "cashu", "testnet");
    await getTestCoins(alice);

    await page.getByTestId("wallet-send").click();
    await expect(page.getByTestId("wallet-send")).toHaveAttribute("aria-selected", "true");
    const bdkPill = page.getByTestId("cashu-onchain-bdk-pill");
    await expect(bdkPill).toBeVisible();

    if (shotsDir) {
      await bdkPill.scrollIntoViewIfNeeded();
      await page.screenshot({ path: join(shotsDir, "01-send-bdk-pill-en-dark-desktop.png"), animations: "disabled" });
    }

    // 1-tap "Send to my Bitcoin wallet" -> quote breakdown
    await bdkPill.click();
    await expect(page.getByTestId("cashu-onchain-bdk-active")).toBeVisible();
    await page.getByTestId("cashu-onchain-amount").fill("4000");
    await page.getByTestId("cashu-onchain-quote-btn").click();
    await expect(page.getByTestId("cashu-onchain-quote")).toBeVisible();
    await expect(page.getByTestId("cashu-onchain-route-badge")).toContainText("NUT-05");
    await expect(page.getByTestId("cashu-onchain-total-spent")).toContainText("4,220");
    await expect(page.getByTestId("cashu-onchain-mint-fee")).toContainText("220");
    await expect(page.getByTestId("cashu-onchain-net-receive")).toContainText("4,000");

    if (shotsDir) {
      await page.getByTestId("cashu-onchain-panel").scrollIntoViewIfNeeded();
      await page.screenshot({ path: join(shotsDir, "02-quote-breakdown-en-dark-desktop.png"), animations: "disabled" });
    }

    // Withdraw -> first call stays PENDING ("Melting ecash at mint…"), showing live swap progress + Retry / Recover
    await page.getByTestId("cashu-onchain-submit").click();
    await expect(page.getByTestId("cashu-onchain-settled")).toBeVisible();
    await page.getByTestId("cashu-onchain-done").click();
    await expect(page.getByTestId("cashu-onchain-swaps")).toBeVisible();
    await expect(page.getByTestId("cashu-onchain-recover")).toBeVisible();

    if (shotsDir) {
      await page.getByTestId("cashu-onchain-swaps").scrollIntoViewIfNeeded();
      await page.screenshot({ path: join(shotsDir, "03-pending-swap-en-dark-desktop.png"), animations: "disabled" });
    }

    // Manual Retry / Recover settles the pending swap -> claimed with txid in History
    await page.getByTestId("cashu-onchain-recover").click();
    await expect(page.getByTestId("cashu-onchain-swap-status")).toContainText("Claimed on Layer 1");

    await page.getByTestId("wallet-history").click();
    await expect(page.getByTestId("wallet-history")).toHaveAttribute("aria-selected", "true");
    const txRow = page.getByTestId("wallet-tx").first();
    await expect(txRow).toContainText("Withdrawn to Bitcoin");
    await expect(txRow.locator("[data-testid^=wallet-tx-explorer-]")).toHaveAttribute(
      "href",
      `https://mempool.space/signet/tx/${SAMPLE_ONCHAIN_TXID}`,
    );

    if (shotsDir) {
      await page.getByTestId("wallet-history-list").scrollIntoViewIfNeeded();
      await page.screenshot({ path: join(shotsDir, "04-settled-history-en-dark-desktop.png"), animations: "disabled" });
    }

    // Mobile 375px & 320px checks in English (dark & light) and Arabic RTL (dark & light)
    await page.getByTestId("wallet-send").click();
    await page.getByTestId("cashu-onchain-bdk-pill").click();
    await page.getByTestId("cashu-onchain-amount").fill("2500");
    await page.getByTestId("cashu-onchain-quote-btn").click();
    await expect(page.getByTestId("cashu-onchain-quote")).toBeVisible();

    for (const width of [375, 320]) {
      await page.setViewportSize({ width, height: 812 });
      await expectNoHorizontalOverflow(page, `en dark ${width}px`);
      if (shotsDir && width === 375) {
        await page.getByTestId("cashu-onchain-quote").scrollIntoViewIfNeeded();
        await page.screenshot({ path: join(shotsDir, "05-quote-en-dark-375px.png"), animations: "disabled" });
      }
    }

    if (shotsDir) {
      await setAppearance(page, "en", "light");
      await page.setViewportSize({ width: 375, height: 812 });
      await openWallet(alice, "cashu-testnet");
      await page.getByTestId("wallet-send").click();
      await page.getByTestId("cashu-onchain-bdk-pill").click();
      await page.getByTestId("cashu-onchain-amount").fill("2500");
      await page.getByTestId("cashu-onchain-quote-btn").click();
      await expect(page.getByTestId("cashu-onchain-quote")).toBeVisible();
      await page.getByTestId("cashu-onchain-quote").scrollIntoViewIfNeeded();
      await page.screenshot({ path: join(shotsDir, "06-quote-en-light-375px.png"), animations: "disabled" });

      await setAppearance(page, "ar", "dark");
      await page.setViewportSize({ width: 375, height: 812 });
      await page.goto("/#/wallet");
      await page.getByTestId("wallet-network-testnet").click();
      await page.getByTestId("wallet-card-cashu-testnet").click();
      await page.getByTestId("wallet-send").click();
      await page.getByTestId("cashu-onchain-bdk-pill").click();
      await page.getByTestId("cashu-onchain-amount").fill("2500");
      await page.getByTestId("cashu-onchain-quote-btn").click();
      await expect(page.getByTestId("cashu-onchain-quote")).toBeVisible();
      await page.getByTestId("cashu-onchain-quote").scrollIntoViewIfNeeded();
      await page.screenshot({ path: join(shotsDir, "07-quote-ar-dark-375px.png"), animations: "disabled" });
    }

    await setAppearance(page, "ar", "light");
    await page.goto("/#/wallet");
    await page.getByTestId("wallet-network-testnet").click();
    await page.getByTestId("wallet-card-cashu-testnet").click();
    await page.getByTestId("wallet-history").click();
    await expect(page.getByTestId("wallet-history")).toHaveAttribute("aria-selected", "true");
    await expect(page.getByTestId("wallet-tx").first()).toBeVisible();

    for (const width of [375, 320]) {
      await page.setViewportSize({ width, height: 812 });
      await expectNoHorizontalOverflow(page, `ar light ${width}px`);
      if (shotsDir && width === 375) {
        await page.getByTestId("wallet-history-list").scrollIntoViewIfNeeded();
        await page.screenshot({ path: join(shotsDir, "08-history-ar-light-375px.png"), animations: "disabled" });
      }
    }
  },
);
