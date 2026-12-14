// covers: headless.cli
import { readdirSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import { callApi, type ApiContext } from "../src/api";
import { error, ghostly, home, ok } from "./support/cli";

const STATES = "proposed, joined, funded_mempool, funded_confirmed, settling, disputed, settled or cancelled";

/**
 * `escrow list --state` takes a lifecycle state only. Before, a typo (`--state funded`, `--state Settled`) answered
 * `{"escrows":[]}` with exit 0: "no escrows" for a filter that matched none by its spelling.
 */
describe("escrow list --state", { timeout: 120_000 }, () => {
  it("refuses a word that is no state, naming the states, before the profile opens", async () => {
    const dir = home("escrow-list-state");
    for (const state of ["funded", "Settled", ""]) {
      expect(error(await ghostly(["--home", dir, "escrow", "list", "--state", state]), "usage", 2).message, state).toBe(`--state takes ${STATES}, not ${JSON.stringify(state)}`);
    }
    expect(readdirSync(dir)).toEqual([]);
    expect(ok(await ghostly(["--home", dir, "escrow", "list", "--state", "settled"]))).toEqual({ escrows: [] });
  });

  it("over the socket, a word that is no state is refused before the engine is asked", async () => {
    const escrowList = vi.fn(async () => []);
    const ctx = { mode: "daemon", runtime: { server: { node: { escrowList } }, paths: { name: "default" } }, hub: { onEvent: () => () => {}, onState: () => () => {} } } as unknown as ApiContext;
    await expect(callApi(ctx, "escrow.list", { state: "funded" })).rejects.toMatchObject({ code: "bad_request", message: `state takes ${STATES}, not "funded"` });
    expect(escrowList).not.toHaveBeenCalled();
    await expect(callApi(ctx, "escrow.list", { state: "settled" })).resolves.toEqual({ escrows: [] });
    expect(escrowList).toHaveBeenCalledWith({ linkId: undefined, state: "settled" });
  });
});
