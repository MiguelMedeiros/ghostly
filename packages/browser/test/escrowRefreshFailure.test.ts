// covers: payments.escrow.engine
import "fake-indexeddb/auto";
import { createServer } from "node:net";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { EscrowMachineState } from "@ghostly/core";
import { EscrowEsploraClient, EscrowExplorerError } from "../src/engine/escrowEsplora";
import { EscrowOps, type EscrowStoredRecord } from "../src/engine/escrowOps";
import type { GhostlyNode } from "../src/engine/node";
import { STORES, transact } from "../src/shared/idb";

/*
 * `escrowStatus({ refresh: true })` answered the stored state as if it were fresh when no explorer answered: the poll's
 * error was swallowed. It now keeps the stored state and adds `refreshError` naming the explorer, and an explorer that
 * refuses the connection is named in the error instead of a bare "fetch failed".
 */

const ADDRESS = "bcrt1pexplorerdownescrowaddress";

function joinedMachine(): EscrowMachineState {
  const role = (peer: string) => ({ peer });
  return {
    id: "esc_down",
    state: "joined",
    title: "Explorer down",
    network: "regtest",
    collateralType: "taproot-v0",
    amountSats: 10_000,
    sellerBondSats: 0,
    totalCollateralSats: 10_000,
    minConfirmations: 1,
    timelockBlocks: 0,
    termsHash: "00".repeat(32),
    quorum: 1,
    roles: { buyer: role("buyer"), seller: role("seller"), arbitrator: role("arbitrator") },
    recomputedAddress: ADDRESS,
    verifiedUtxos: [],
    confirmations: 0,
    updatedAt: Date.now(),
  } as unknown as EscrowMachineState;
}

let ops: EscrowOps | undefined;

async function opsWith(esploraUrl: string, fetcher: typeof fetch): Promise<EscrowOps> {
  const record: EscrowStoredRecord = {
    id: "esc_down",
    linkId: "chat_1",
    machine: joinedMachine(),
    cardOwnerIsMe: false,
    addressMismatch: false,
    esploraUrl,
    explorerUrls: [],
    rejectedFrames: 0,
    pollFailures: 0,
  };
  await transact([STORES.settings], (s) => {
    s[STORES.settings].put([record], "escrowRecords");
  });
  // Network off: the background watcher stays still, only the refresh asked for polls.
  const node = { options: {}, settings: {}, networkOn: false, links: new Map(), metaChanged: () => {} };
  ops = new EscrowOps(node as unknown as GhostlyNode);
  ops.setEsploraClient(new EscrowEsploraClient({ fetch: fetcher }));
  await ops.start();
  return ops;
}

/** A loopback port nothing listens on: a connection to it is refused, as an Esplora that is stopped. */
async function closedPort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as { port: number };
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return port;
}

/** An Esplora that answers: no UTXO at the escrow's address yet. */
const answering = (async () => new Response("[]", { status: 200 })) as unknown as typeof fetch;

beforeEach(async () => {
  await transact([STORES.settings], (s) => s[STORES.settings].clear());
});

afterEach(() => {
  ops?.stop();
  ops = undefined;
  vi.useRealTimers();
});

it("an explorer that refuses the connection: the refresh keeps the stored state and names it in refreshError", async () => {
  const explorer = `http://127.0.0.1:${await closedPort()}`;
  const escrows = await opsWith(explorer, ((input: RequestInfo | URL, init?: RequestInit) => fetch(input, init)) as typeof fetch);

  const refreshed = await escrows.escrowStatus({ id: "esc_down", refresh: true });
  expect(refreshed.state).toBe("joined");
  expect(refreshed.refreshError).toMatchObject({ code: "explorer_unreachable", explorer });
  expect(refreshed.refreshError!.message).toContain(explorer);
  expect(refreshed.refreshError!.message).toMatch(/could not be reached/);
  // Never answered for this escrow here: no time to give.
  expect(refreshed.refreshError).not.toHaveProperty("lastRefreshedAt");

  // A status that did not ask for a refresh says nothing of one.
  expect(await escrows.escrowStatus({ id: "esc_down" })).not.toHaveProperty("refreshError");

  // The explorer answers again: the refresh is clean, and a later outage says when it last answered.
  escrows.setEsploraClient(new EscrowEsploraClient({ fetch: answering }));
  expect(await escrows.escrowStatus({ id: "esc_down", refresh: true })).not.toHaveProperty("refreshError");
  escrows.setEsploraClient(
    new EscrowEsploraClient({ fetch: ((input: RequestInfo | URL, init?: RequestInit) => fetch(input, init)) as typeof fetch }),
  );
  const again = await escrows.escrowStatus({ id: "esc_down", refresh: true });
  expect(again.refreshError).toMatchObject({ code: "explorer_unreachable", explorer });
  expect(again.refreshError!.lastRefreshedAt).toEqual(expect.any(Number));

  // An escrow that is no longer watched (cancelled) is not polled: its refresh reports no earlier failure as its own.
  escrows["records"].get("esc_down")!.machine.state = "cancelled";
  expect(await escrows.escrowStatus({ id: "esc_down", refresh: true })).not.toHaveProperty("refreshError");
});

it("an explorer that never answers: the refresh ends at the client's timeout with refreshError, not a silent wait", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
  const explorer = "http://127.0.0.1:4912";
  let asked = 0;
  const hanging = ((_input: RequestInfo | URL, init?: RequestInit) => {
    asked++;
    return new Promise<Response>((_resolve, reject) => {
      init?.signal?.addEventListener("abort", () => reject(new DOMException("The operation was aborted", "AbortError")));
    });
  }) as typeof fetch;
  const escrows = await opsWith(explorer, hanging);

  let settled = false;
  const refresh = escrows.escrowStatus({ id: "esc_down", refresh: true }).finally(() => {
    settled = true;
  });
  await vi.advanceTimersByTimeAsync(14_000);
  expect(settled).toBe(false);
  await vi.advanceTimersByTimeAsync(1_000);
  const refreshed = await refresh;
  expect(asked).toBe(1);
  expect(refreshed.state).toBe("joined");
  expect(refreshed.refreshError).toMatchObject({ code: "explorer_unreachable", explorer });
  expect(refreshed.refreshError!.message).toMatch(/timed out/);
});

it("an explorer that answers an error: refreshError says explorer_error and names it", async () => {
  const explorer = "http://127.0.0.1:4913";
  const failing = (async () => new Response("upstream down", { status: 503 })) as unknown as typeof fetch;
  const escrows = await opsWith(explorer, failing);

  const refreshed = await escrows.escrowStatus({ id: "esc_down", refresh: true });
  expect(refreshed.state).toBe("joined");
  expect(refreshed.refreshError).toMatchObject({ code: "explorer_error", explorer });
  expect(refreshed.refreshError!.message).toMatch(/HTTP 503/);
});

it("the Esplora client names the explorer whose connection was refused", async () => {
  const explorer = `http://127.0.0.1:${await closedPort()}`;
  const client = new EscrowEsploraClient({ fetch: ((input: RequestInfo | URL, init?: RequestInit) => fetch(input, init)) as typeof fetch });
  const failure = await client.broadcastTx({ network: "regtest", txHex: "02000000000100000000", esploraUrl: explorer }).catch((err: unknown) => err);
  expect(failure).toBeInstanceOf(EscrowExplorerError);
  expect(failure).toMatchObject({ code: "explorer_unreachable", explorer, name: "EscrowExplorerError" });
  expect((failure as Error).message).toContain(explorer);
  expect((failure as Error).message).not.toBe("fetch failed");
});
