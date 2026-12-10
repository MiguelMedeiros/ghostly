#!/usr/bin/env node
// Drives the Bark (Second's Ark) part of e2e/infra: captaind and a funder wallet on the regtest chain, worthless coins only.
//   node e2e/support/bark-regtest/regtest.mjs ready        fund the server and a funder wallet, board it
//   node e2e/support/bark-regtest/regtest.mjs pay <addr> <sats>   the funder pays an Ark address
//   node e2e/support/bark-regtest/regtest.mjs send-onchain <addr> <sats>   bitcoind pays an on-chain address
//   node e2e/support/bark-regtest/regtest.mjs mine [blocks]
//   node e2e/support/bark-regtest/regtest.mjs balance      the funder's balance
import { endpoints } from "../../infra/env.mjs";
import { ensureMiner, height, mine, miner, restart, retry, run, until, wait } from "../../infra/chain.mjs";

export { mine };
export const BARK_REGTEST = { server: endpoints.bark.server, esplora: endpoints.bark.esplora };
const bark = (...args) => run("bark-funder", ["bark", "--no-logfile", "-q", ...args]);
const json = (text) => JSON.parse(text);
/** captaind's view of the chain: the highest block it has indexed, in its own Postgres. */
const captaindTip = () => Number(run("bark-captaind", ["psql", "-U", "postgres", "-d", "bark-server-db", "-tAc", "select max(height) from captaind_block"]));

/**
 * Resolves with captaind's tip once it is at most a block behind bitcoind's. A board asks for its VTXOs to expire
 * at bitcoind's tip (the funder's view) plus the server's lifetime, and captaind refuses one more than 3 blocks past
 * its own tip plus that lifetime: a captaind whose chain sync stalled refused every board ("requested VTXO
 * lifetime 4433 is too high"). One still behind after `stuck` tries in a row is restarted, once, with a full wait
 * after it; a timeout says how far behind it stayed.
 */
export async function captaindSynced({ tip = captaindTip, chain = height, restart: restartIt = () => restart("bark-captaind"), tries = 60, stuck = 20, every = 1000 } = {}) {
  let last, behind = 0, restarted = false;
  for (let i = 0; i < tries; i++) {
    // A captaind (and its Postgres) still starting does not answer: not yet.
    const now = await (async () => [await tip(), await chain()])().catch(() => null);
    if (now) {
      last = now;
      if (now[1] - now[0] <= 1) return now[0];
      behind++;
      if (behind >= stuck && !restarted) { restarted = true; behind = 0; i = -1; await restartIt(); }
    }
    await wait(every);
  }
  const why = last ? `at block ${last[0]}, bitcoind at ${last[1]}` : "it never answered";
  throw new Error(`Timed out waiting for captaind to follow the chain: ${why}${restarted ? ", even after a restart" : ""}`);
}

export async function ready() {
  ensureMiner();
  // The server needs on-chain funds for rounds and its VTXO pool.
  // captaind listens before its wallet answers (it syncs first): ask until it does.
  const server = (await until("captaind's wallet", () => json(run("bark-captaind", ["captaind", "rpc", "wallet"])), { tries: 180 })).rounds;
  if (server.total_balance < 100_000_000) { miner("sendtoaddress", server.address, "5"); mine(1); }
  // The funder: a bark CLI wallet on the same server, boarded, so it can pay test addresses over Ark.
  await retry("the funder wallet", () => {
    try { bark("config"); } catch {
      bark("create", "--regtest", "--ark", "http://bark-captaind:3535", "--bitcoind", "http://bitcoind:18443",
        "--bitcoind-user", endpoints.bitcoind.user, "--bitcoind-pass", endpoints.bitcoind.password);
    }
  }, { tries: 30 });
  const balance = () => json(bark("balance"));
  if (balance().spendable_sat < 200_000) {
    miner("sendtoaddress", json(bark("onchain", "address")).address, "0.01");
    mine(1);
    await captaindSynced();
    bark("board", "900000sat");
    for (let i = 0; i < 60 && balance().spendable_sat < 200_000; i++) { mine(1); await wait(1000); try { bark("maintain"); } catch { /* next block */ } }
  }
  if (balance().spendable_sat < 200_000) throw new Error("The funder did not board");
  return balance();
}

/** The funder pays an Ark address; returns that movement (status, VTXO ids) as evidence. */
export function pay(address, sats) {
  bark("send", address, `${sats}sat`);
  const last = json(bark("history")).at(-1);
  return { status: last.status, kind: last.subsystem.kind, sat: last.intended_balance_sat, vtxos: last.output_vtxos };
}

const [command, ...args] = process.argv.slice(2);
if (import.meta.url === `file://${process.argv[1]}`) {
  if (command === "ready") console.log(JSON.stringify({ ...BARK_REGTEST, funder: await ready() }));
  else if (command === "pay") console.log(JSON.stringify(pay(args[0], Number(args[1]))));
  else if (command === "send-onchain") { ensureMiner(); console.log(miner("sendtoaddress", args[0], (Number(args[1]) / 1e8).toFixed(8))); mine(1); }
  else if (command === "mine") mine(Number(args[0] ?? 1));
  else if (command === "balance") console.log(bark("balance"));
  else { console.error("usage: regtest.mjs ready | pay <address> <sats> | send-onchain <address> <sats> | mine [n] | balance"); process.exit(2); }
}
