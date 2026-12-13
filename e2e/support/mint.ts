import type { BrowserContext } from "@playwright/test";
import { execFileSync } from "node:child_process";
import { createHash, createPublicKey } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer } from "node:https";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

/**
 * The public Cashu test mint — or a mint of our own answering in its place.
 *
 * These tests need a real mint: worthless sats, and invoices that settle by
 * themselves. `testnut.cashu.space` is one, but it is a single volunteer's
 * server, and GitHub's runners cannot reach it: the wallet tests failed every
 * attempt of every run while the other mints on the same page loaded, and the
 * release ships nothing unless they pass. A release gate cannot depend on one
 * machine nobody here owns.
 *
 * So CI runs its own and points `E2E_MINT_URL` at it: `cashubtc/mintd` with
 * the fake Lightning backend, which is what the public test mint is (it
 * answers `cdk-mintd/0.17`). The implementation matters — a mint that refuses
 * to quote an invoice whose mint quote was already issued cannot stand in for
 * it, and Nutshell refuses.
 *
 * Requests to the public mint are then answered from there, the way
 * support/relay.ts answers the Pkarr relays. The app is never told: it still
 * adds, spends and quotes `testnut.cashu.space`, so what these tests exercise
 * is exactly what they exercised before. Without `E2E_MINT_URL` the public
 * mint answers for itself, as it always did.
 */

/** What the app knows as its test mint, and what a token minted for it says. */
export const TEST_MINT = "https://testnut.cashu.space";

const requests = /^https:\/\/testnut\.cashu\.space(\/|$)/;

/**
 * Where the bytes actually go. The test process talks to this; the browser
 * goes on addressing `TEST_MINT` and is redirected under it.
 */
export const mintEndpoint = (): string => (process.env.E2E_MINT_URL || TEST_MINT).replace(/\/+$/, "");

/** A read of the suite's mint whose answer is the same for the whole run. */
interface FixedRead { status: number; headers: Record<string, string>; body: Buffer }

/** The mint's description, keysets and keys: its mnemonic is fixed and nothing here rotates a keyset. */
const FIXED = /^\/v1\/(info|keysets|keys(\/[^/]+)?)$/;
const fixedReads = new Map<string, Promise<FixedRead | null>>();
let warmed: Promise<unknown> | undefined;

/**
 * A fixed read, asked of the mint once per worker and answered from memory after. Under load mintd takes seconds for
 * any request (2 ms idle, p95 2 s and up to 20 s with two workers of three peers each), and the app gives a mint's
 * load 12 s (MINT_TIMEOUT_MS) before it says "did not answer": a test failed on the description of a mint that never
 * changes. Swaps, quotes and proof checks still go to the mint each time. Null when the mint did not answer with 200:
 * the request then goes to the mint as before, and the next one asks again.
 */
function fixedRead(path: string): Promise<FixedRead | null> {
  let read = fixedReads.get(path);
  if (read) return read;
  read = fetch(`${mintEndpoint()}${path}`, { signal: AbortSignal.timeout(60_000) }).then(async (answer) => {
    if (answer.status !== 200) return null;
    const headers: Record<string, string> = {};
    answer.headers.forEach((value, name) => { if (!["content-encoding", "content-length", "transfer-encoding", "connection"].includes(name)) headers[name] = value; });
    return { status: answer.status, headers, body: Buffer.from(await answer.arrayBuffer()) };
  }).catch(() => null);
  fixedReads.set(path, read);
  const asked = read;
  void asked.then((answer) => { if (!answer && fixedReads.get(path) === asked) fixedReads.delete(path); });
  return read;
}

/** The fixed read a request to the mint asks for, if it is one and the suite's own mint gave it (never the public one). */
const fixedAnswer = (method: string, pathname: string, search: string): Promise<FixedRead | null> =>
  mintEndpoint() !== TEST_MINT && method === "GET" && !search && FIXED.test(pathname) ? fixedRead(pathname) : Promise.resolve(null);

/** Reads the fixed answers before the first page asks: once per worker, whether the mint answers or not. */
const warm = (): Promise<unknown> => mintEndpoint() === TEST_MINT ? Promise.resolve() : (warmed ??= Promise.all(["/v1/info", "/v1/keysets", "/v1/keys"].map(fixedRead)));

/** The mints a Mainnet Cashu wallet starts with (packages/browser/src/shared/mints.ts DEFAULT_MINTS). */
export const MAINNET_MINTS = ["https://mint.minibits.cash/Bitcoin", "https://21mint.me", "https://mint.mountainlake.io"];

/**
 * Mainnet creation without Mainnet: the default mints are answered by the suite's own mint (fake Lightning,
 * worthless sats), so a Mainnet Cashu wallet can be made and shown with no real mint, and no real money, reached.
 * The first one answers; the others are refused, as mints that are down.
 */
export async function mockMainnetMints(context: BrowserContext): Promise<void> {
  const endpoint = mintEndpoint();
  const [first, ...others] = MAINNET_MINTS;
  const base = new URL(first);
  await warm();
  await context.route((url) => url.origin === base.origin && url.pathname.startsWith(base.pathname), async (route) => {
    const { pathname, search } = new URL(route.request().url());
    const fixed = await fixedAnswer(route.request().method(), pathname.slice(base.pathname.length), search);
    if (fixed) return route.fulfill(fixed).catch(() => {});
    const response = await route.fetch({ url: `${endpoint}${pathname.slice(base.pathname.length)}${search}`, timeout: 60_000 }).catch(() => null);
    if (response) await route.fulfill({ response }).catch(() => {});
    else await route.abort("timedout").catch(() => {});
  });
  for (const mint of others) await context.route((url) => url.origin === new URL(mint).origin, (route) => route.abort("connectionrefused"));
}

/** Answers this context's requests to the public test mint, when one of ours is running. */
export async function attachMint(context: BrowserContext): Promise<void> {
  const endpoint = mintEndpoint();
  if (endpoint === TEST_MINT) return;
  await warm();
  await context.route(requests, async (route) => {
    const { pathname, search } = new URL(route.request().url());
    const fixed = await fixedAnswer(route.request().method(), pathname, search);
    if (fixed) return route.fulfill(fixed).catch(() => {});
    // A mint slow to answer (mintd under load takes seconds for /v1/info now and then) is a slow mint to the
    // app, which retries: not an error of the test that happened to be running while the app polled it.
    const response = await route.fetch({ url: `${endpoint}${pathname}${search}`, timeout: 60_000 }).catch(() => null);
    if (response) await route.fulfill({ response }).catch(() => {});
    else await route.abort("timedout").catch(() => {});
  });
}

/**
 * A stand-in for the public test mint that a whole browser reaches: its host resolver rules (for
 * `--host-resolver-rules`, which takes one list for the whole browser), its other Chromium flags, and how to stop it.
 */
export interface MintStandIn { rules: string[]; args: string[]; close: () => Promise<void> }

/**
 * `attachMint` for a browser whose requests `context.route` never sees: the extension's engine runs in an offscreen
 * document, and its requests to the public test mint went out to the real one. Here the browser itself is told that
 * `testnut.cashu.space` is an HTTPS server on this machine, which passes every request on to `E2E_MINT_URL`, and it
 * trusts that server's certificate alone (by its key, not every certificate). The app is never told, as with
 * `attachMint`; nothing reaches the public mint. Without `E2E_MINT_URL`, no stand-in: the public mint answers.
 */
export async function mintStandIn(): Promise<MintStandIn | undefined> {
  const endpoint = mintEndpoint();
  if (endpoint === TEST_MINT) return undefined;
  const host = new URL(TEST_MINT).hostname;
  const work = mkdtempSync(join(tmpdir(), "ghostly-mint-"));
  const [key, cert] = [join(work, "key.pem"), join(work, "cert.pem")];
  execFileSync("openssl", ["req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1", "-nodes", "-days", "1",
    "-subj", `/CN=${host}`, "-addext", `subjectAltName=DNS:${host}`, "-keyout", key, "-out", cert], { stdio: "ignore" });
  const pem = { key: readFileSync(key), cert: readFileSync(cert) };
  rmSync(work, { recursive: true, force: true });
  const spki = createHash("sha256").update(createPublicKey(pem.cert).export({ type: "spki", format: "der" })).digest("base64");
  await warm();
  const server = createServer(pem, async (request, response) => {
    const { pathname, search } = new URL(request.url ?? "/", TEST_MINT);
    const fixed = await fixedAnswer(request.method ?? "GET", pathname, search);
    if (fixed) { response.writeHead(fixed.status, fixed.headers).end(fixed.body); return; }
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(chunk as Buffer);
    // No accept-encoding: Chromium accepts zstd, which mintd sends and Node's fetch passes on undecoded.
    const headers = Object.fromEntries(Object.entries(request.headers).filter(([name, value]) => typeof value === "string" && !["host", "connection", "content-length", "accept-encoding"].includes(name))) as Record<string, string>;
    const hasBody = request.method !== "GET" && request.method !== "HEAD";
    // Slow like attachMint allows: mintd under load takes seconds for /v1/info now and then.
    const answer = await fetch(`${endpoint}${request.url}`, { method: request.method, headers, body: hasBody ? Buffer.concat(chunks) : undefined, signal: AbortSignal.timeout(60_000) }).catch(() => null);
    if (!answer) { response.destroy(); return; }
    const body = Buffer.from(await answer.arrayBuffer());
    answer.headers.forEach((value, name) => { if (!["content-encoding", "content-length", "transfer-encoding", "connection"].includes(name)) response.setHeader(name, value); });
    response.writeHead(answer.status).end(body);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  return {
    rules: [`MAP ${host} 127.0.0.1:${port}`],
    args: [`--ignore-certificate-errors-spki-list=${spki}`],
    close: () => new Promise((resolve) => { server.closeAllConnections(); server.close(() => resolve()); }),
  };
}
