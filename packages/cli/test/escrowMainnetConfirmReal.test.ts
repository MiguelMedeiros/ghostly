// covers: payments.escrow.cli, headless.payments
import { describe, expect, it, vi } from "vitest";
import { callApi, type ApiContext } from "../src/api";
import { asCliError } from "../src/errors";

/**
 * `--confirm` approves an escrow spend in place of the owner's tap. On a Mainnet escrow (`escrowMainnetBeta`) it signed
 * and broadcast real bitcoin with no `--confirm-real`, the same flag a Testnet script passes, where every other
 * Mainnet spend of the CLI asks for `--confirm-real` (WISP 1100 § Mainnet).
 */

const SPENDS = [
  ["escrow.fund", "escrowFund", {}],
  ["escrow.release", "escrowRelease", {}],
  ["escrow.refund", "escrowRefund", {}],
  ["escrow.arbitrate", "escrowArbitrate", { award: "seller" }],
  ["escrow.sweep", "escrowSweepPayout", { toAddress: "bc1p0nhum0qksu4ryzq7z03vgvf3hth0j4r8yhtgpcmma8ms704f97wq74qx9k" }],
] as const;

function escrowEngine(network: string) {
  const spends = new Map<string, ReturnType<typeof vi.fn>>();
  for (const [, engine] of SPENDS) spends.set(engine, vi.fn(async () => ({ status: "broadcast" })));
  const node = new Proxy({}, {
    get(_, prop) {
      if (prop === "escrowStatus") return async ({ id }: { id: string }) => ({ id, network });
      if (prop === "getState") return () => ({ links: [], groups: [], settings: {} });
      return typeof prop === "string" ? spends.get(prop) : undefined;
    },
  });
  const ctx = { mode: "daemon", runtime: { server: { node }, paths: { name: "default" } }, hub: { onEvent: () => () => {}, onState: () => () => {} } } as unknown as ApiContext;
  return { ctx, spends };
}

describe("an escrow spend confirmed in place of the owner's tap", () => {
  it.each(SPENDS)("%s on a Mainnet escrow: --confirm alone is refused and nothing is signed; with --confirm-real it goes", async (method, engine, extra) => {
    const { ctx, spends } = escrowEngine("bitcoin");
    const err = await callApi(ctx, method, { escrow: "esc_main00001", confirm: true, ...extra }).catch((e: unknown) => asCliError(e));
    expect(err).toMatchObject({ code: "confirm", message: expect.stringContaining("--confirm-real") });
    expect(spends.get(engine)).not.toHaveBeenCalled();

    await callApi(ctx, method, { escrow: "esc_main00001", confirm: true, confirmReal: true, ...extra });
    expect(spends.get(engine)).toHaveBeenCalledWith(expect.objectContaining({ id: "esc_main00001", confirmedOwner: true }));
  });

  it.each(SPENDS)("%s on a Testnet escrow: --confirm alone still goes", async (method, engine, extra) => {
    const { ctx, spends } = escrowEngine("mutinynet");
    await callApi(ctx, method, { escrow: "esc_test00001", confirm: true, ...extra });
    expect(spends.get(engine)).toHaveBeenCalledWith(expect.objectContaining({ confirmedOwner: true }));
  });

  it("without --confirm (the owner's tap decides) a Mainnet escrow asks nothing more", async () => {
    const { ctx, spends } = escrowEngine("bitcoin");
    await callApi(ctx, "escrow.fund", { escrow: "esc_main00001", waitApproval: true });
    expect(spends.get("escrowFund")).toHaveBeenCalledWith(expect.objectContaining({ confirmedOwner: false }));
  });

  it.each(SPENDS)("the engine call behind %s, with confirmedOwner on a Mainnet escrow, needs --confirm-real too", async (_method, engine) => {
    const { ctx, spends } = escrowEngine("bitcoin");
    const call = (confirmReal: boolean) => callApi(ctx, "engine.call", { method: engine, params: { id: "esc_main00001", confirmedOwner: true }, confirmReal });
    const err = await call(false).catch((e: unknown) => asCliError(e));
    expect(err).toMatchObject({ code: "confirm", message: expect.stringContaining("--confirm-real") });
    expect(spends.get(engine)).not.toHaveBeenCalled();
    await call(true);
    expect(spends.get(engine)).toHaveBeenCalledTimes(1);
  });
});
