// The regtest chain every Bitcoin service of e2e/infra runs on, as the support scripts drive it: `docker exec`
// into the environment's containers, a "miner" wallet in bitcoind that pays for everything. Worthless coins.
import { execFileSync } from "node:child_process";
import { container, endpoints } from "./env.mjs";
import { docker, remote } from "./remote.mjs";

/**
 * How long one `docker exec` (or `docker restart`) may take before it is killed. The slowest calls the support
 * scripts make (an `lncli payinvoice`, a CLN `xpay`) give up on their own within a minute; a call that never
 * returns (a `bark board` waiting on a captaind that stopped answering) held a seeding for 68 minutes, until the
 * job's own timeout. Killed, it throws, and the seed's retry starts.
 */
export const DOCKER_TIMEOUT_MS = 120_000;

/** A secret's value in a logged command line: what follows a password flag, or its `=value`. */
const SECRET = /pass(word)?|secret|mnemonic|seed|macaroon|token|key$/i;
const shown = (args) => args.map((arg, i) => {
  if (i > 0 && /^--?[\w-]+$/.test(args[i - 1]) && SECRET.test(args[i - 1])) return "***";
  const flag = /^(--?[\w-]+)=/.exec(arg);
  return flag && SECRET.test(flag[1]) ? `${flag[1]}=***` : arg;
}).join(" ");

/**
 * Runs `docker <args>` against the environment's Docker and returns its trimmed output; throws, naming the command
 * (secrets masked), when it has not returned within `timeoutMs`. `exec` is the docker CLI itself, but in tests.
 */
export function dockerRun(args, { timeoutMs = DOCKER_TIMEOUT_MS, exec = remote ? docker : (a, o) => execFileSync("docker", a, o) } = {}) {
  const options = { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], maxBuffer: 1 << 22, timeout: timeoutMs, killSignal: "SIGKILL" };
  // On another host (E2E_INFRA_HOST): over the environment's SSH connection, by that host's docker (remote.mjs).
  try { return exec(args, options).trim(); } catch (error) {
    if (error?.code !== "ETIMEDOUT") throw error;
    throw Object.assign(new Error(`docker ${shown(args)} did not return within ${timeoutMs / 1000}s: killed`), { code: "ETIMEDOUT" });
  }
}

/** Runs a command in one of the environment's containers (by service name) and returns its trimmed output. */
export const run = (service, args, options) => dockerRun(["exec", container(service), ...args], options);

/** Restarts one of the environment's containers (by service name): its stop grace and its start, so more time. */
export const restart = (service) => { dockerRun(["restart", container(service)], { timeoutMs: 3 * 60_000 }); };

export const cli = (...args) => run("bitcoind", ["bitcoin-cli", "-regtest", `-rpcuser=${endpoints.bitcoind.user}`, `-rpcpassword=${endpoints.bitcoind.password}`, ...args]);
export const miner = (...args) => cli("-rpcwallet=miner", ...args);
export const height = () => Number(cli("getblockcount"));
export const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export function mine(blocks = 1) { miner("generatetoaddress", String(blocks), miner("getnewaddress")); }

/**
 * The miner wallet, loaded and able to pay: made on first use, and given mature coinbases whenever it runs low.
 * Several suites pay from it at once, so it keeps many coins rather than one large one.
 */
export function ensureMiner() {
  if (!JSON.parse(cli("listwallets")).includes("miner")) {
    try { cli("loadwallet", "miner"); } catch { try { cli("createwallet", "miner"); } catch { cli("loadwallet", "miner"); } }
  }
  if (Number(miner("getbalance")) < 50) mine(height() < 200 ? 200 : 101);
  freshTip();
}

/** How old the tip may be before `freshTip` mines: under LND's two hours (btcwallet's `isCurrentDelta`). */
export const TIP_MAX_AGE_S = 60 * 60;

/**
 * A chain nobody mined on for a while has an old tip, and a Lightning node (LND) then reports `synced_to_chain: false`
 * until a new block lands: every suite waiting for it to sync before mining anything timed out. One block, only when
 * the tip is older than `TIP_MAX_AGE_S`: other sessions share the chain, and one block moves nothing of theirs.
 */
export function freshTip(now = Date.now(), tip = tipTime, mineOne = () => mine(1)) {
  if (now / 1000 - tip() > TIP_MAX_AGE_S) { mineOne(); return true; }
  return false;
}

/** The tip's block time, in seconds. */
export const tipTime = () => Number(JSON.parse(cli("getblockheader", cli("getbestblockhash"))).time);

/** Pays `sats` to an address from the miner; returns the txid (unconfirmed: mine to confirm it). */
export const pay = (address, sats) => miner("sendtoaddress", address, (sats / 1e8).toFixed(8));

/** Resolves once the environment's Esplora has indexed at least bitcoind's current tip. */
export async function esploraSynced(esplora = endpoints.esplora) {
  const target = height();
  for (let i = 0; i < 120; i++) {
    const tip = await fetch(`${esplora}/blocks/tip/height`).then((r) => r.text()).catch(() => "");
    // Other suites mine on the same chain: at least the height asked for, not exactly it.
    if (tip && Number(tip) >= target) return Number(tip);
    await wait(500);
  }
  throw new Error(`Esplora did not reach height ${target}`);
}

/** Polls `check` once a second until it returns something truthy (errors count as "not yet"). */
export async function until(what, check, { tries = 90, every = 1000 } = {}) {
  for (let i = 0; i < tries; i++) {
    try { const value = await check(); if (value) return value; } catch { /* not yet */ }
    await wait(every);
  }
  throw new Error(`Timed out waiting for ${what}`);
}

/**
 * Runs `work` until it succeeds, `before` first each time: opening a channel fails while either side is still
 * catching up with blocks another suite just mined, and succeeds once both are synced.
 */
export async function retry(what, work, { tries = 10, before = async () => {} } = {}) {
  for (let attempt = 1; ; attempt++) {
    await before();
    try { return await work(); } catch (error) {
      if (attempt >= tries) throw new Error(`${what} failed ${tries} times: ${String(error.stderr || error.message).trim()}`);
      await wait(2000);
    }
  }
}
