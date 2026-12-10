#!/usr/bin/env node
// Drives the NWC part of e2e/infra (two LND nodes, an Alby Hub on each, a strfry relay): worthless coins only.
//   node e2e/support/nwc-regtest/regtest.mjs ready                 mine, fund both LND nodes, open alice -> bob, start both hubs
//   node e2e/support/nwc-regtest/regtest.mjs balances              channel balances of both nodes, in sats
//   node e2e/support/nwc-regtest/regtest.mjs mine [blocks]
//   node e2e/support/nwc-regtest/regtest.mjs invoice <alice|bob> <sats> [memo]   an invoice straight from that LND node
//   node e2e/support/nwc-regtest/regtest.mjs pay <alice|bob> <bolt11>            that LND node pays it directly
// Pairing URIs come only from the module (`nwcUri`), never from the CLI: they carry a spending secret.
import { endpoints } from "../../infra/env.mjs";
import { ensureMiner, mine, miner, restart, retry, run, wait } from "../../infra/chain.mjs";

export { mine };
export const NWC_REGTEST = {
  /** The relay as the host (browser, Node test) reaches it; the hubs reach it as ws://nwc-relay:7777. */
  relay: endpoints.nwc.relay,
  bitcoindRpc: endpoints.bitcoind.url,
  lndRest: endpoints.nwc.lnd,
  hub: endpoints.nwc.hub,
  channel: { capacity: 1_000_000, push: 400_000 },
};
const INNER_RELAY = "ws://nwc-relay:7777";
// Test-only, guards worthless regtest coins; it matches AUTO_UNLOCK_PASSWORD in e2e/infra/docker-compose.yml.
const HUB_PASSWORD = "ghostly-nwc-regtest";
const SCOPES = ["pay_invoice", "make_invoice", "lookup_invoice", "get_balance", "get_info"];
const WHO = ["alice", "bob"];

const lncli = (who, ...args) => JSON.parse(run(`nwc-lnd-${side(who)}`, ["lncli", "--network", "regtest", ...args]));
const json = (text) => JSON.parse(text);

function side(who) {
  if (!WHO.includes(who)) throw new Error(`who must be "alice" or "bob", not ${JSON.stringify(who)}`);
  return who;
}

async function until(what, check, { tries = 60, every = 1000 } = {}) {
  for (let i = 0; i < tries; i++) {
    try { const value = await check(); if (value) return value; } catch { /* not yet */ }
    await wait(every);
  }
  throw new Error(`Timed out waiting for ${what}`);
}

const synced = (who) => until(`${who} to sync`, () => lncli(who, "getinfo").synced_to_chain, { tries: 90 });

async function fund(who) {
  const confirmed = () => Number(lncli(who, "walletbalance").confirmed_balance);
  if (confirmed() >= 50_000_000) return;
  miner("sendtoaddress", lncli(who, "newaddress", "p2wkh").address, "1");
  mine(6);
  await until(`${who}'s coins to confirm`, () => confirmed() >= 50_000_000, { tries: 60 });
}

function aliceChannel(bobKey) {
  return lncli("alice", "listchannels", "--peer", bobKey).channels[0];
}

// Alice's peer link to bob. A channel stays inactive while the two are not connected, however many blocks are mined.
function connect(bobKey) {
  try { lncli("alice", "connect", `${bobKey}@nwc-lnd-bob:9735`); } catch (e) { if (!/already connected/.test(String(e.stderr))) throw e; }
}

async function ensureChannel(bobKey) {
  const pending = () => lncli("alice", "pendingchannels").pending_open_channels.some((p) => p.channel.remote_node_pub === bobKey);
  if (!aliceChannel(bobKey) && !pending()) {
    connect(bobKey);
    const { capacity, push } = NWC_REGTEST.channel;
    const bothSynced = async () => { await synced("alice"); await synced("bob"); };
    await retry("opening alice's channel", () => lncli("alice", "openchannel", "--node_key", bobKey, "--local_amt", String(capacity), "--push_amt", String(push)), { before: bothSynced });
  }
  await until("the channel to open", () => {
    const channel = aliceChannel(bobKey);
    if (channel?.active) return true;
    // Confirmed but inactive: the peers lost each other (a busy host, a restart), so dial bob again.
    if (channel) connect(bobKey);
    mine(1);
    return false;
  }, { tries: 60 });
  await synced("alice"); await synced("bob");
  // Bob's side must see it active too, or bob -> alice fails.
  await until("bob to see the channel active", () => lncli("bob", "listchannels").channels.some((c) => c.active));
  return aliceChannel(bobKey);
}

// --- Alby Hub, over its own HTTP API (not NWC) ------------------------------------------------------------------
const tokens = {};

async function hub(who, method, path, body, token) {
  for (let attempt = 0; ; attempt++) {
    const res = await fetch(`${NWC_REGTEST.hub[side(who)]}${path}`, {
      method,
      headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    // Unlock, start and app creation share one slow rate limiter (1/s).
    if (res.status === 429 && attempt < 10) { await wait(1100); continue; }
    const text = await res.text();
    if (!res.ok) throw new Error(`${who}'s hub ${method} ${path}: ${res.status} ${text.slice(0, 200)}`);
    return text ? json(text) : null;
  }
}

async function ensureHub(who) {
  const info = () => hub(who, "GET", "/api/info");
  const first = await until(`${who}'s hub to answer`, info, { tries: 60 });
  if (!first.setupCompleted) await hub(who, "POST", "/api/setup", { unlockPassword: HUB_PASSWORD });
  else if (!first.running) {
    // A set-up hub starts itself (AUTO_UNLOCK_PASSWORD) shortly after boot; give it that chance first.
    await until(`${who}'s hub to start itself`, async () => { const now = await info(); return now.running || now.startupState; }, { tries: 8 }).catch(() => {});
  }
  const now = await info();
  if (!now.running && !now.startupState) tokens[who] = (await hub(who, "POST", "/api/start", { unlockPassword: HUB_PASSWORD })).token;
  const running = await hubRunning(who, { info, restart: () => restart(`nwc-hub-${who}`) });
  return { network: running.network, backend: running.backendType, version: running.version, relays: running.relays.map((r) => r.url) };
}

/**
 * Resolves with `who`'s hub info once it runs with every relay online. Alby Hub dials its relay once when it starts,
 * and afterwards only for its app connections: a hub with none yet stays offline for good once the relay drops
 * (strfry restarted after a crash). So a hub that runs with a relay offline for `stuck` tries in a row is restarted,
 * once (AUTO_UNLOCK_PASSWORD starts it again), and a timeout says what it was still waiting for.
 */
export async function hubRunning(who, { info, restart, tries = 60, stuck = 25, every = 1000 }) {
  let last, offline = 0, restarted = false;
  for (let i = 0; i < tries; i++) {
    const state = await info().catch(() => null);
    if (state) {
      last = state;
      // The hub reports its relays every 10 s, and none in its first seconds.
      if (state.running && state.relays?.length && state.relays.every((r) => r.online)) return state;
      offline = state.running && state.relays?.length ? offline + 1 : 0;
      // A full wait again after it, for the hub to boot and dial.
      if (offline >= stuck && !restarted) { restarted = true; offline = 0; i = -1; await restart(); }
    }
    await wait(every);
  }
  const off = last?.relays?.filter((r) => !r.online).map((r) => r.url) ?? [];
  const why = last?.startupError || (!last ? "it never answered" : !last.running ? `not running (${last.startupState || "no startup state"})`
    : off.length ? `relay offline: ${off.join(", ")}${restarted ? ", even after a restart" : ""}` : "no relay reported");
  throw new Error(`Timed out waiting for ${who}'s hub to run: ${why}`);
}

async function hubToken(who) {
  tokens[who] ??= (await hub(who, "POST", "/api/unlock", { unlockPassword: HUB_PASSWORD, permission: "full" })).token;
  return tokens[who];
}

export async function ready() {
  ensureMiner();
  await synced("alice"); await synced("bob");
  await fund("alice"); await fund("bob");
  const bobKey = lncli("bob", "getinfo").identity_pubkey;
  const channel = await ensureChannel(bobKey);
  const hubs = { alice: await ensureHub("alice"), bob: await ensureHub("bob") };
  return {
    ...NWC_REGTEST,
    nodes: { alice: lncli("alice", "getinfo").identity_pubkey, bob: bobKey },
    channel: { capacity: Number(channel.capacity), active: channel.active, point: channel.channel_point },
    balances: balances(),
    hubs,
  };
}

const uris = {};
const NWC_INFO = 13194;

/**
 * A NIP-47 pairing URI for `who`'s wallet, relay rewritten to the host's view. Reused within this process unless
 * `fresh` or given a `budgetSat` (0 = no budget; default 1,000,000, never renewed); a new app connection otherwise.
 * Keep it in memory: its secret spends that wallet.
 */
export async function nwcUri(who, { fresh = false, name, budgetSat } = {}) {
  side(who);
  return pairingUri(who, { fresh, budgetSat }, {
    create: async () => {
      await ensureHub(who);
      const created = await hub(who, "POST", "/api/apps", {
        name: name ?? `ghostly-e2e-${who}-${Date.now()}`,
        scopes: SCOPES,
        maxAmountSat: budgetSat ?? 1_000_000,
        budgetRenewal: "never",
        isolated: false,
      }, await hubToken(who));
      const uri = new URL(created.pairingUri);
      const relays = uri.searchParams.getAll("relay").map((r) => (r === INNER_RELAY ? NWC_REGTEST.relay : r));
      uri.searchParams.delete("relay");
      const rest = [...uri.searchParams];
      const params = new URLSearchParams([...relays.map((r) => ["relay", r]), ...rest]);
      return `nostr+walletconnect://${uri.host}?${params}`;
    },
  });
}

/**
 * `nwcUri` once the hub is reached through `create`: a URI is handed out only while its wallet's NIP-47 info event
 * (kind 13194) is on its relay. Alby Hub publishes that event once, when the app is made; a strfry that crashed and
 * came back with an empty database has lost it, and a client of that URI waits for it in vain. So a cached URI whose
 * info is gone is replaced by one new app connection, a new one whose info never shows is made once more, and a
 * timeout names the relay.
 * @param {string} who
 * @param {{ fresh?: boolean, budgetSat?: number }} wanted
 * @param {{ create: () => Promise<string>, cache?: Record<string, string>, ms?: number, WebSocket?: typeof globalThis.WebSocket }} hub
 */
export async function pairingUri(who, { fresh = false, budgetSat } = {}, { create, cache = uris, ms = 10_000, WebSocket = globalThis.WebSocket }) {
  let tries = 2;
  if (cache[who] && !fresh && budgetSat === undefined) {
    if (await nwcInfoOn(cache[who], { ms, WebSocket })) return cache[who];
    delete cache[who];
    tries = 1;
  }
  let pairing;
  for (let i = 0; i < tries; i++) {
    pairing = await create();
    // The hub may publish it a moment after answering: listen past the stored events.
    if (await nwcInfoOn(pairing, { ms, live: true, WebSocket })) {
      if (budgetSat === undefined) cache[who] = pairing;
      return pairing;
    }
  }
  const relay = new URL(pairing).searchParams.get("relay");
  throw new Error(`${who}'s hub made an app connection, but its NWC info (kind ${NWC_INFO}) never reached ${relay} within ${ms / 1000}s: is that relay up and the hub online on it?`);
}

/**
 * Whether the relay of pairing URI `uri` holds its wallet's info event: one REQ, its socket closed on the answer, on
 * the end of the stored events (unless `live`, which listens on until one arrives), on an error, or after `ms`.
 */
export function nwcInfoOn(uri, { ms = 10_000, live = false, WebSocket = globalThis.WebSocket } = {}) {
  const url = new URL(uri);
  const wallet = url.host, relay = url.searchParams.get("relay");
  return new Promise((resolve) => {
    let socket, done = false;
    const finish = (found) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      try { socket?.close(); } catch { /* already closed */ }
      resolve(found);
    };
    const timer = setTimeout(() => finish(false), ms);
    if (!relay) return finish(false);
    const sub = `info-${Math.random().toString(36).slice(2, 10)}`;
    try { socket = new WebSocket(relay); } catch { return finish(false); }
    socket.onopen = () => socket.send(JSON.stringify(["REQ", sub, { kinds: [NWC_INFO], authors: [wallet], limit: 1 }]));
    socket.onmessage = ({ data }) => {
      let message;
      try { message = JSON.parse(String(data)); } catch { return; }
      if (!Array.isArray(message) || message[1] !== sub) return;
      if (message[0] === "EVENT" && message[2]?.kind === NWC_INFO && message[2]?.pubkey === wallet) finish(true);
      else if ((message[0] === "EOSE" && !live) || message[0] === "CLOSED") finish(false);
    };
    socket.onerror = () => finish(false);
    socket.onclose = () => finish(false);
  });
}

/** A BOLT11 invoice straight from `who`'s LND node. */
export function invoice(who, sats, memo = "ghostly e2e") {
  const made = lncli(who, "addinvoice", "--amt", String(sats), "--memo", memo);
  return { invoice: made.payment_request, paymentHash: made.r_hash };
}

/** `who`'s LND node pays `bolt11` directly (not through NWC). */
export function pay(who, bolt11) {
  try {
    const paid = lncli(who, "payinvoice", "--force", "--json", "--timeout", "30s", bolt11);
    return { status: paid.status, paymentHash: paid.payment_hash, preimage: paid.payment_preimage, feeSat: Number(paid.fee_sat ?? 0), failure: paid.failure_reason };
  } catch (e) {
    const out = String(e.stdout ?? "");
    try { const paid = json(out); return { status: paid.status, paymentHash: paid.payment_hash, failure: paid.failure_reason }; } catch { /* not JSON */ }
    return { status: "FAILED", failure: String(e.stderr || e.message).trim().split("\n").at(-1) };
  }
}

/** The channel balances of both nodes, in sats. */
export function balances() {
  const of = (who) => {
    const b = lncli(who, "channelbalance");
    return { local: Number(b.local_balance?.sat ?? 0), remote: Number(b.remote_balance?.sat ?? 0) };
  };
  return { alice: of("alice"), bob: of("bob") };
}

const [command, ...args] = process.argv.slice(2);
if (import.meta.url === `file://${process.argv[1]}`) {
  if (command === "ready") console.log(JSON.stringify(await ready(), null, 2));
  else if (command === "balances") console.log(JSON.stringify(balances()));
  else if (command === "mine") { ensureMiner(); mine(Number(args[0] ?? 1)); }
  else if (command === "invoice") console.log(JSON.stringify(invoice(args[0], Number(args[1]), args[2])));
  else if (command === "pay") console.log(JSON.stringify(pay(args[0], args[1])));
  else { console.error("usage: regtest.mjs ready | balances | mine [n] | invoice <alice|bob> <sats> [memo] | pay <alice|bob> <bolt11>"); process.exit(2); }
}
