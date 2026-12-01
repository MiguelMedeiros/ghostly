// covers: wallet.cashu.onchain-swap.engine
import { beforeEach, describe, expect, it, vi } from "vitest";
import { Amount } from "@cashu/cashu-ts";
import { CashuWallet } from "../src/engine/wallet";
import type { CashuWalletOnchainHost } from "../src/engine/cashuOnchain";
import type { PendingMelt } from "../src/shared/types";
import { mint, resetDb, rows, seed } from "./fakes";

// The engine asks the wallet where a Boltz withdrawal's melt stands (`reconcileBoltzMelt`). A melt the mint still has
// pending moved nothing, so the wallet is not read again (`onChange` refreshes every network's view, stored rows and
// history); a melt that settled is.

vi.mock("../src/shared/idb", async () => (await import("./fakes")).idbModule);
vi.mock("@cashu/cashu-ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@cashu/cashu-ts")>()),
  Wallet: (await import("./fakes")).FakeWallet,
}));

const MINT = "https://mint.example";
const KEYSET = "009a1f293253e41e";
const C = `02${"ab".repeat(32)}`;

const melt: PendingMelt = {
  quote: "b1",
  mint: MINT,
  request: "lnbc1boltz",
  amount: 90,
  secrets: ["a"],
  outlay: 100,
  outputs: [],
  createdAt: Date.now(),
  onchainSwapId: "boltz-swap1",
};

const quote = (state: string) => ({
  quote: "b1",
  request: melt.request,
  amount: Amount.from(90),
  fee_reserve: Amount.from(10),
  state,
  expiry: Math.floor(Date.now() / 1000) + 600,
  change: [],
});

function setup() {
  const events = { onChange: vi.fn(), onTestMintNeeded: vi.fn(), onQuotePaid: vi.fn(), onMeltResolved: vi.fn() };
  const wallet = new CashuWallet(() => [MINT], events);
  const host = (wallet as unknown as { createOnchainHost(): CashuWalletOnchainHost }).createOnchainHost();
  return { host, events };
}

beforeEach(() => {
  resetDb();
  vi.clearAllMocks();
  seed("proofs", [{ mint: MINT, id: KEYSET, amount: 100, secret: "a", C, reserved: true }]);
  seed("melts", [melt as unknown as Record<string, unknown>]);
});

describe("the wallet's answer to a Boltz withdrawal's melt check", () => {
  it("does not refresh the wallet while the mint has the melt pending", async () => {
    mint.checkMeltQuoteBolt11.mockResolvedValue(quote("PENDING"));
    const { host, events } = setup();

    for (let i = 0; i < 3; i++) {
      await expect(host.reconcileBoltzMelt({ mint: MINT, meltQuoteId: "b1" })).resolves.toMatchObject({ outcome: "pending" });
    }
    expect(mint.checkMeltQuoteBolt11).toHaveBeenCalledTimes(3);
    expect(events.onChange).not.toHaveBeenCalled();
    expect(rows("melts")).toHaveLength(1);
  });

  it("refreshes it once when the melt settles", async () => {
    mint.checkMeltQuoteBolt11.mockResolvedValue(quote("PAID"));
    const { host, events } = setup();

    await expect(host.reconcileBoltzMelt({ mint: MINT, meltQuoteId: "b1" })).resolves.toMatchObject({ outcome: "paid" });
    expect(events.onChange).toHaveBeenCalledTimes(1);
    expect(rows("melts")).toHaveLength(0);
  });
});
