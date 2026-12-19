import type { BrowserContext, Route } from "@playwright/test";

/**
 * The Mainnet Ark server's answer to /v1/info, as a test server gives it: Mutinynet's (mutinynet.arkade.sh, a public
 * test network), recorded, and made to read as Bitcoin's: `network` is "bitcoin", the forfeit address is the same
 * key's bc1 one, and the delays meet the SDK's Mainnet floors (a checkpoint exit of 169 x 512 s, the Mainnet
 * unilateral exit of 605184 s). Worthless: its keys are a test server's, and nothing is ever paid to it.
 */
export const RECORDED_ARK_INFO = {
  version: "", signerPubkey: "03301078808e4f7bc0dadfe29e34b1df8eaf0108ef06b1722274075ebc107a127a", forfeitPubkey: "02dfcaec558c7e78cf3e38b898ba8a43cfb5727266bae32c5c5b3aeb32c558aa0b",
  forfeitAddress: "bc1qz5zgustrxzztljhfr5pm8s4m0a4v0pzqg7sk5l", checkpointTapscript: "03a90040b27520dfcaec558c7e78cf3e38b898ba8a43cfb5727266bae32c5c5b3aeb32c558aa0bac",
  network: "bitcoin", sessionDuration: "60", unilateralExitDelay: "605184", boardingExitDelay: "604672", utxoMinAmount: "330", utxoMaxAmount: "-1", vtxoMinAmount: "1", vtxoMaxAmount: "-1", dust: "330",
  fees: { intentFee: { offchainInput: "0.0", offchainOutput: "0.0", onchainInput: "0.0", onchainOutput: "0.0" }, txFeeRate: "0" },
  scheduledSession: null, deprecatedSigners: [], serviceStatus: {}, digest: "2e14a884689aba877ecdf423a61862f01b9627927e65cccf119c2aee48fdf4d9", maxTxWeight: "40000", maxOpReturnOutputs: "3",
};

const json = (body: unknown) => ({ status: 200, contentType: "application/json", headers: { "access-control-allow-origin": "*" }, body: JSON.stringify(body) });

/**
 * Mainnet Ark without Mainnet: arkade.computer (the server a Mainnet Ark wallet is made with) is answered here and
 * never reached. /v1/info is the recorded answer, the indexer knows nothing of the wallet (no coins, a subscription
 * whose stream never says anything), and anything else is refused. `seen` collects the calls, ids masked. The
 * explorer (mempool.space) is the test's own to route.
 */
export async function mockMainnetArk(context: BrowserContext, seen?: Set<string>): Promise<void> {
  await context.route(/^https:\/\/arkade\.computer\//, (route) => answerArk(route, RECORDED_ARK_INFO, "e2e-mainnet", seen));
}

/** An Ark server with nothing of this wallet: its info, no coins, a subscription that never says anything. */
async function answerArk(route: Route, info: object, subscriptionId: string, seen?: Set<string>): Promise<void> {
  const url = new URL(route.request().url());
  seen?.add(`${route.request().method()} ${url.pathname.replace(/[0-9a-f]{16,}/g, ":id")}`);
  if (url.pathname === "/v1/info") return route.fulfill(json(info));
  if (url.pathname === "/v1/indexer/vtxos") return route.fulfill(json({ vtxos: [], page: { current: 0, next: 0, total: 0 } }));
  if (url.pathname === "/v1/indexer/script/subscribe") return route.fulfill(json({ subscriptionId }));
  if (url.pathname.startsWith("/v1/indexer/script/subscription/")) return new Promise<void>(() => {});
  return route.abort("connectionrefused");
}

/** Mutinynet's own answer to /v1/info (mutinynet.arkade.sh), recorded: what RECORDED_ARK_INFO was made from. */
export const RECORDED_MUTINYNET_INFO = {
  ...RECORDED_ARK_INFO, forfeitAddress: "tb1qz5zgustrxzztljhfr5pm8s4m0a4v0pzqzct90v", checkpointTapscript: "03080040b27520dfcaec558c7e78cf3e38b898ba8a43cfb5727266bae32c5c5b3aeb32c558aa0bac",
  network: "mutinynet", unilateralExitDelay: "2048", deprecatedSigners: [{ pubkey: "03fa73c6e4876ffb2dfc961d763cca9abc73d4b88efcb8f5e7ff92dc55e9aa553d", cutoffDate: "1782000000" }],
};

/**
 * Testnet Ark without Mutinynet: New makes a Testnet Ark wallet there first, and a test about another network (the
 * local regtest server) must not fail on a public server's slow day. mutinynet.arkade.sh is answered as
 * `mockMainnetArk` answers arkade.computer, and its explorer (mutinynet.com) as an empty one. Neither is reached.
 */
export async function mockMutinynetArk(context: BrowserContext): Promise<void> {
  await context.route(/^https:\/\/mutinynet\.arkade\.sh\//, (route) => answerArk(route, RECORDED_MUTINYNET_INFO, "e2e-mutinynet"));
  await context.route(/^https:\/\/mutinynet\.com\//, (route) => route.fulfill(json(/fee/.test(new URL(route.request().url()).pathname) ? { fastestFee: 1, halfHourFee: 1, hourFee: 1, economyFee: 1, minimumFee: 1 } : [])));
}

/** mempool.space, as an empty explorer that answers at once: no coins at any address, the lowest fees. */
export async function emptyMainnetExplorer(context: BrowserContext): Promise<void> {
  await context.route(/^https:\/\/mempool\.space\//, (route) => route.fulfill(json(/fee/.test(new URL(route.request().url()).pathname) ? { fastestFee: 1, halfHourFee: 1, hourFee: 1, economyFee: 1, minimumFee: 1 } : [])));
}

/**
 * The two Ark wallets every profile gets by itself on Mainnet, without Mainnet: Arkade's server is the recorded one
 * and its explorer an empty one, so the Ark wallet is made (holding nothing); Second's Ark server and Esplora refuse,
 * so the Bark wallet is not made and says why. Neither real server is reached.
 */
export async function defaultMainnetArks(context: BrowserContext): Promise<void> {
  await mockMainnetArk(context);
  await emptyMainnetExplorer(context);
  await context.route(/^https:\/\/(ark|mempool)\.second\.tech\//, (route) => route.abort("connectionrefused"));
}

/**
 * The same two on Testnet, as Start on Testnet makes them, without a public server: Mutinynet's Ark server is the
 * recorded one (the Ark wallet is made, empty), Second's signet servers refuse (the Bark wallet is not made).
 */
export async function defaultTestnetArks(context: BrowserContext): Promise<void> {
  await mockMutinynetArk(context);
  await context.route(/^https:\/\/(ark|esplora)\.signet\.2nd\.dev\//, (route) => route.abort("connectionrefused"));
}

/** Second's server refused: the Bark wallet's SDK takes a while to give up (bark-wallet.spec.ts allows this long). */
export const BARK_GIVES_UP = 90_000;
