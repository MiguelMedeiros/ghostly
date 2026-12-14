import {
  ESCROW_NETWORKS,
  PlsEscrowError,
  isEscrowMainnetAllowed,
  type EscrowNetwork,
  type EscrowPolicyOptions,
  type EscrowUtxo,
} from "@ghostly/core";
const DEFAULT_TIMEOUT_MS = 15_000;
const DEFAULT_STICKY_TTL_MS = 5 * 60_000;
const MAX_RESPONSE_BYTES = 256 * 1024;
const HEX64_RE = /^[0-9a-fA-F]{64}$/;

/**
 * Public explorers per network, in fallback order. Every one must serve that network's chain: a fallback on another
 * chain (Mutinynet is its own Signet, not the public one) answers "no UTXOs, not spent" for everything.
 * `blockstream.info` comes ahead of `mempool.space` because `mempool.space` does not answer from every network.
 */
export const DEFAULT_ESCROW_ESPLORA_URLS: Readonly<Record<Exclude<EscrowNetwork, "regtest">, readonly string[]>> = {
  bitcoin: ["https://blockstream.info/api", "https://mempool.space/api"],
  mutinynet: ["https://mutinynet.com/api"],
  signet: ["https://blockstream.info/signet/api", "https://mempool.space/signet/api"],
  testnet4: ["https://blockstream.info/testnet4/api", "https://mempool.space/testnet4/api"],
  testnet: ["https://blockstream.info/testnet/api", "https://mempool.space/testnet/api"],
};

export interface EsploraOutspend {
  spent: boolean;
  txid?: string;
  vout?: number;
  confirmations: number;
}

export interface EscrowEsploraOptions {
  fetch?: typeof fetch;
  timeoutMs?: number;
  maxConcurrent?: number;
  /** Explicit per-profile opt-in allowing Mainnet (`bitcoin`) Esplora queries (`false` by default). */
  allowMainnet?: boolean;
  /** How long a healthy fallback base URL stays ahead of an unhealthy primary before re-probing (ms). */
  stickyTtlMs?: number;
  /** Clock source for deterministic sticky-failover tests. */
  now?: () => number;
  /** Optional per-network endpoint overrides (for regtest or custom Signet/Testnet/Mainnet explorers). */
  urlsByNetwork?: Partial<Record<EscrowNetwork, readonly string[]>>;
}

class EsploraHttpError extends Error {
  readonly status: number;

  constructor(status: number, message: string) {
    super(message);
    this.name = "EsploraHttpError";
    this.status = status;
  }
}

/** A try left for later because its explorer failed while this read waited for a slot: it costs no request. */
class EsploraPassedOverError extends Error {}

function isUnhealthyStatus(status: number): boolean {
  return status === 408 || status === 429 || status >= 500;
}

function isUpstreamUnhealthyError(err: unknown): boolean {
  if (err instanceof EsploraHttpError) {
    return isUnhealthyStatus(err.status);
  }
  return true;
}

function isLocalhostHost(hostname: string): boolean {
  const h = hostname.toLowerCase();
  return h === "127.0.0.1" || h === "localhost" || h === "[::1]" || h === "::1";
}

/** Validates and normalizes an Esplora base URL for a Testnet/Signet/Regtest escrow network. */
export function normalizeEscrowEsploraUrl(rawUrl: string, network: EscrowNetwork): string {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    throw new PlsEscrowError("invalid_frame", `Invalid Esplora URL: ${rawUrl}`);
  }
  if (parsed.username || parsed.password) {
    throw new PlsEscrowError("invalid_frame", "Esplora URL must not embed credentials");
  }
  if (parsed.search || parsed.hash) {
    throw new PlsEscrowError("invalid_frame", "Esplora URL must not contain query parameters or fragments");
  }
  const local = isLocalhostHost(parsed.hostname);
  if (parsed.protocol !== "https:" && !(parsed.protocol === "http:" && local)) {
    throw new PlsEscrowError("invalid_frame", "Esplora URL must use https:// (or http:// on localhost)");
  }
  if (network === "regtest" && !local) {
    throw new PlsEscrowError("invalid_frame", "Regtest Esplora URL must point to localhost or 127.0.0.1");
  }
  const cleanPath = parsed.pathname.replace(/\/+$/u, "");
  return `${parsed.origin}${cleanPath}`;
}

/** Asserts that `network` is an allowed WISP 208 network and refuses Mainnet unless `options?.allowMainnet` is `true`. */
export function assertAllowedEscrowNetwork(network: unknown, options?: EscrowPolicyOptions): EscrowNetwork {
  // Read trimmed and in lowercase before the Mainnet check too, as the test networks below are: `Mainnet` or ` mainnet `
  // was an unknown network (bad_request) while `mainnet` was mainnet_disabled (refused). Every spelling is that refusal.
  const lower = typeof network === "string" ? network.trim().toLowerCase() : undefined;
  if (lower === "bitcoin" || lower === "mainnet" || lower === "bitcoin_mainnet") {
    if (!isEscrowMainnetAllowed(options)) {
      throw new PlsEscrowError(
        "mainnet_disabled",
        "Mainnet escrow is disabled by policy; enable Mainnet (Beta) in Settings or use mutinynet, signet, or testnet4",
      );
    }
    return "bitcoin";
  }
  if (lower !== undefined) {
    if (lower === "bitcoin_signet") return "signet";
    if (lower === "bitcoin_testnet") return "testnet";
    if (lower === "bitcoin_regtest") return "regtest";
    if ((ESCROW_NETWORKS as readonly string[]).includes(lower)) {
      return lower as EscrowNetwork;
    }
  }
  throw new PlsEscrowError("unknown_network", `Unsupported escrow network: ${String(network)}`);
}

/** Explorer transaction link for display on `kind: "escrow"` status cards. */
export function escrowExplorerTxUrl(network: EscrowNetwork, txid: string, customBaseUrl?: string): string | undefined {
  const cleanTxid = txid.trim().toLowerCase();
  if (!HEX64_RE.test(cleanTxid)) return undefined;
  if (customBaseUrl !== undefined && customBaseUrl.trim() !== "") {
    try {
      const normalized = normalizeEscrowEsploraUrl(customBaseUrl, network);
      const parsed = new URL(normalized);
      if (parsed.protocol !== "https:") return undefined;
      const basePath = parsed.pathname.replace(/\/api\/?$/u, "").replace(/\/+$/u, "");
      return `${parsed.origin}${basePath}/tx/${cleanTxid}`;
    } catch {
      return undefined;
    }
  }
  switch (network) {
    case "bitcoin":
      return `https://mempool.space/tx/${cleanTxid}`;
    case "mutinynet":
      return `https://mutinynet.com/tx/${cleanTxid}`;
    case "signet":
      return `https://blockstream.info/signet/tx/${cleanTxid}`;
    case "testnet4":
      return `https://blockstream.info/testnet4/tx/${cleanTxid}`;
    case "testnet":
      return `https://blockstream.info/testnet/tx/${cleanTxid}`;
    case "regtest":
      return undefined;
  }
}

interface RawEsploraUtxo {
  txid?: unknown;
  vout?: unknown;
  value?: unknown;
  status?: {
    confirmed?: unknown;
    block_height?: unknown;
  };
}

interface RawEsploraOutspend {
  spent?: unknown;
  txid?: unknown;
  vin?: unknown;
  status?: {
    confirmed?: unknown;
    block_height?: unknown;
  };
}

/**
 * An explorer that could not tell what is on chain: `explorer_unreachable` when it did not answer (connection refused,
 * no route, a name that does not resolve, or longer than the client's timeout), `explorer_error` when it answered with
 * an error. `explorer` is the base URL asked, so whoever reads the error knows which explorer to check.
 */
export class EscrowExplorerError extends Error {
  constructor(
    readonly code: "explorer_unreachable" | "explorer_error",
    readonly explorer: string | undefined,
    message: string,
  ) {
    super(message);
    this.name = "EscrowExplorerError";
  }
}

/** Why a request got no answer: fetch's own words, with the system's code under them (`fetch failed: ECONNREFUSED`). */
function unreachableReason(err: unknown): string {
  const message = err instanceof Error ? err.message : String(err);
  const code = (err as { cause?: { code?: unknown } } | null)?.cause?.code;
  return typeof code === "string" && !message.includes(code) ? `${message}: ${code}` : message;
}

/**
 * Multi-endpoint Esplora client for Signet, Mutinynet, Testnet4, Testnet3, and local Regtest.
 * Enforces bounded concurrency, bounded response sizes, AbortSignal cancellation, and automatic endpoint fallback.
 */
export class EscrowEsploraClient {
  private readonly fetcher: typeof fetch;
  private readonly timeoutMs: number;
  private readonly maxConcurrent: number;
  private readonly stickyTtlMs: number;
  private readonly now: () => number;
  private allowMainnet: boolean;
  private activeCount = 0;
  private readonly queue: (() => void)[] = [];
  private urlsByNetwork: Partial<Record<EscrowNetwork, string[]>> = {};
  private readonly preferredByNetwork = new Map<EscrowNetwork, { baseUrl: string; expiresAt: number }>();
  /** Base URLs that last timed out, did not connect or answered 408/429/5xx, until when (cleared by a 2xx). */
  private readonly unhealthyUntil = new Map<string, number>();

  constructor(options: EscrowEsploraOptions = {}) {
    this.fetcher = (options.fetch ?? globalThis.fetch) as typeof fetch;
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.maxConcurrent = Math.max(1, options.maxConcurrent ?? 2);
    this.stickyTtlMs = Math.max(0, options.stickyTtlMs ?? DEFAULT_STICKY_TTL_MS);
    this.now = options.now ?? Date.now;
    this.allowMainnet = options.allowMainnet === true;
    if (options.urlsByNetwork) {
      this.setUrlsByNetwork(options.urlsByNetwork);
    }
  }

  setAllowMainnet(allowMainnet: boolean): void {
    this.allowMainnet = allowMainnet === true;
  }

  setUrlsByNetwork(urlsByNetwork: Partial<Record<EscrowNetwork, readonly string[]>>): void {
    const next: Partial<Record<EscrowNetwork, string[]>> = {};
    for (const net of ESCROW_NETWORKS) {
      const list = urlsByNetwork[net];
      if (list && list.length > 0) {
        next[net] = list.map((u) => normalizeEscrowEsploraUrl(u, net));
      }
    }
    this.urlsByNetwork = next;
    this.preferredByNetwork.clear();
    this.unhealthyUntil.clear();
  }

  resolveEndpoints(networkInput: unknown, overrideUrl?: string, options?: EscrowPolicyOptions): string[] {
    const policy: EscrowPolicyOptions = { allowMainnet: options?.allowMainnet ?? this.allowMainnet };
    const network = assertAllowedEscrowNetwork(networkInput, policy);
    if (overrideUrl !== undefined && overrideUrl.trim() !== "") {
      return [normalizeEscrowEsploraUrl(overrideUrl, network)];
    }
    const configured = this.urlsByNetwork[network];
    if (configured && configured.length > 0) return [...configured];
    if (network === "regtest") {
      throw new PlsEscrowError(
        "invalid_frame",
        "Regtest escrow requires an explicit localhost Esplora URL (--esplora http://127.0.0.1:30000)",
      );
    }
    return [...DEFAULT_ESCROW_ESPLORA_URLS[network]];
  }

  private async withSlot<T>(signal: AbortSignal | undefined, fn: () => Promise<T>): Promise<T> {
    if (signal?.aborted) throw new Error("Esplora request aborted");
    if (this.activeCount >= this.maxConcurrent) {
      await new Promise<void>((resolve, reject) => {
        const onAbort = () => {
          const idx = this.queue.indexOf(wake);
          if (idx >= 0) this.queue.splice(idx, 1);
          reject(new Error("Esplora request aborted"));
        };
        const wake = () => {
          signal?.removeEventListener("abort", onAbort);
          resolve();
        };
        signal?.addEventListener("abort", onAbort, { once: true });
        this.queue.push(wake);
      });
    }
    this.activeCount++;
    try {
      return await fn();
    } finally {
      this.activeCount--;
      const next = this.queue.shift();
      if (next) next();
    }
  }

  private async requestSingle(
    baseUrl: string,
    path: string,
    init: RequestInit,
    outerSignal?: AbortSignal,
    canPassOver = false,
  ): Promise<{ status: number; body: string }> {
    return this.withSlot(outerSignal, async () => {
      // Checked once the slot is ours: a read that waited behind ones that just found this explorer down tries the
      // next one first instead of spending its own timeout here.
      if (canPassOver && (this.unhealthyUntil.get(baseUrl) ?? 0) > this.now()) throw new EsploraPassedOverError();
      let timedOut = false;
      const controller = new AbortController();
      const abort = () => controller.abort();
      const timer = setTimeout(() => {
        timedOut = true;
        abort();
      }, this.timeoutMs);
      timer.unref?.();
      outerSignal?.addEventListener("abort", abort, { once: true });
      if (outerSignal?.aborted) abort();

      try {
        let response: Response;
        try {
          response = await this.fetcher(`${baseUrl}${path}`, {
            ...init,
            signal: controller.signal,
          });
        } catch (err) {
          if (outerSignal?.aborted) throw Object.assign(new Error("Esplora request aborted"), { cause: err });
          this.noteHealth(baseUrl, false);
          // Either way the explorer is named: a refused connection said only "fetch failed".
          const message = timedOut
            ? `Esplora endpoint ${baseUrl} timed out`
            : `Esplora endpoint ${baseUrl} could not be reached (${unreachableReason(err)})`;
          throw Object.assign(new EscrowExplorerError("explorer_unreachable", baseUrl, message), { cause: err });
        }
        if (isUnhealthyStatus(response.status)) this.noteHealth(baseUrl, false);
        else if (response.status >= 200 && response.status < 300) this.noteHealth(baseUrl, true);
        const reader = response.body?.getReader();
        let body = "";
        if (reader) {
          const decoder = new TextDecoder();
          let total = 0;
          for (;;) {
            const { done, value } = await reader.read();
            if (done) break;
            total += value.byteLength;
            if (total > MAX_RESPONSE_BYTES) {
              await reader.cancel().catch(() => {});
              throw new Error(`Esplora response from ${baseUrl} exceeded ${MAX_RESPONSE_BYTES} bytes`);
            }
            body += decoder.decode(value, { stream: true });
          }
          body += decoder.decode();
        } else {
          body = await response.text();
          if (body.length > MAX_RESPONSE_BYTES) {
            throw new Error(`Esplora response from ${baseUrl} exceeded ${MAX_RESPONSE_BYTES} bytes`);
          }
        }
        return { status: response.status, body };
      } finally {
        clearTimeout(timer);
        outerSignal?.removeEventListener("abort", abort);
      }
    });
  }

  private noteHealth(baseUrl: string, healthy: boolean): void {
    if (healthy) this.unhealthyUntil.delete(baseUrl);
    else if (this.stickyTtlMs > 0) this.unhealthyUntil.set(baseUrl, this.now() + this.stickyTtlMs);
  }

  private async requestWithFallback<T>(
    networkInput: unknown,
    overrideUrl: string | undefined,
    outerSignal: AbortSignal | undefined,
    step: (baseUrl: string, canPassOver: boolean) => Promise<T>,
    options?: EscrowPolicyOptions,
  ): Promise<{ result: T; baseUrl: string }> {
    const policy: EscrowPolicyOptions = { allowMainnet: options?.allowMainnet ?? this.allowMainnet };
    const network = assertAllowedEscrowNetwork(networkInput, policy);
    const hasOverride = overrideUrl !== undefined && overrideUrl.trim() !== "";
    const canonical = this.resolveEndpoints(network, overrideUrl, policy);
    let ordered = canonical;
    if (!hasOverride && canonical.length > 1 && this.stickyTtlMs > 0) {
      const pref = this.preferredByNetwork.get(network);
      if (pref) {
        if (this.now() < pref.expiresAt && canonical.includes(pref.baseUrl)) {
          ordered = [pref.baseUrl, ...canonical.filter((u) => u !== pref.baseUrl)];
        } else {
          this.preferredByNetwork.delete(network);
        }
      }
    }

    let lastError: unknown;
    let sawUnhealthyEarlier = false;
    const pending = [...ordered];
    const passedOver = new Set<string>();
    for (let baseUrl = pending.shift(); baseUrl !== undefined; baseUrl = pending.shift()) {
      if (outerSignal?.aborted) throw new Error("Esplora request aborted");
      // Only with another explorer left to try, and once: one passed over still gets its turn after the others.
      const canPassOver = !hasOverride && pending.length > 0 && !passedOver.has(baseUrl);
      try {
        const result = await step(baseUrl, canPassOver);
        if (!hasOverride && canonical.length > 1 && this.stickyTtlMs > 0) {
          if (baseUrl === canonical[0]) {
            this.preferredByNetwork.delete(network);
          } else if (sawUnhealthyEarlier) {
            this.preferredByNetwork.set(network, {
              baseUrl,
              expiresAt: this.now() + this.stickyTtlMs,
            });
          }
        }
        return { result, baseUrl };
      } catch (err) {
        if (outerSignal?.aborted) throw err;
        if (err instanceof EsploraPassedOverError) {
          passedOver.add(baseUrl);
          pending.push(baseUrl);
          continue;
        }
        if (isUpstreamUnhealthyError(err)) {
          sawUnhealthyEarlier = true;
        }
        lastError = err;
      }
    }
    throw lastError instanceof Error ? lastError : new Error("All Esplora endpoints failed");
  }

  private async fetchTipHeight(baseUrl: string, signal?: AbortSignal): Promise<number> {
    const res = await this.requestSingle(baseUrl, "/blocks/tip/height", { method: "GET" }, signal);
    if (res.status < 200 || res.status >= 300) {
      throw new EsploraHttpError(res.status, `Esplora ${baseUrl}/blocks/tip/height HTTP ${res.status}`);
    }
    const height = Number(res.body.trim());
    if (!Number.isSafeInteger(height) || height < 0) {
      throw new Error(`Invalid tip height from ${baseUrl}`);
    }
    return height;
  }

  /** Queries UTXOs and confirmation counts for `address` across ordered Esplora fallback endpoints. */
  async fetchAddressUtxos(params: {
    network: EscrowNetwork;
    address: string;
    esploraUrl?: string;
    signal?: AbortSignal;
    allowMainnet?: boolean;
  }): Promise<{ utxos: EscrowUtxo[]; baseUrl: string }> {
    const { result, baseUrl } = await this.requestWithFallback(
      params.network,
      params.esploraUrl,
      params.signal,
      async (endpoint, canPassOver) => {
        const utxoRes = await this.requestSingle(
          endpoint,
          `/address/${encodeURIComponent(params.address)}/utxo`,
          { method: "GET" },
          params.signal,
          canPassOver,
        );
        if (utxoRes.status < 200 || utxoRes.status >= 300) {
          throw new EsploraHttpError(utxoRes.status, `Esplora ${endpoint} utxo HTTP ${utxoRes.status}`);
        }
        let rawList: unknown;
        try {
          rawList = JSON.parse(utxoRes.body);
        } catch {
          throw new Error(`Esplora ${endpoint} returned invalid UTXO JSON`);
        }
        if (!Array.isArray(rawList)) {
          throw new Error(`Esplora ${endpoint} UTXO payload is not an array`);
        }
        const anyConfirmed = rawList.some(
          (item) => Boolean((item as RawEsploraUtxo | null)?.status?.confirmed),
        );
        const tipHeight = anyConfirmed ? await this.fetchTipHeight(endpoint, params.signal) : 0;
        const utxos: EscrowUtxo[] = [];
        for (const entry of rawList as RawEsploraUtxo[]) {
          if (
            !entry ||
            typeof entry.txid !== "string" ||
            !HEX64_RE.test(entry.txid) ||
            typeof entry.vout !== "number" ||
            !Number.isSafeInteger(entry.vout) ||
            entry.vout < 0 ||
            typeof entry.value !== "number" ||
            !Number.isSafeInteger(entry.value) ||
            entry.value <= 0
          ) {
            continue;
          }
          const confirmed = entry.status?.confirmed === true;
          const blockHeight =
            typeof entry.status?.block_height === "number" && Number.isSafeInteger(entry.status.block_height)
              ? entry.status.block_height
              : undefined;
          const confirmations =
            confirmed && blockHeight !== undefined && tipHeight >= blockHeight
              ? Math.max(1, tipHeight - blockHeight + 1)
              : confirmed
                ? 1
                : 0;
          utxos.push({
            txid: entry.txid.toLowerCase(),
            vout: entry.vout,
            sats: entry.value,
            confirmations,
          });
        }
        utxos.sort((a, b) => (a.txid < b.txid ? -1 : a.txid > b.txid ? 1 : a.vout - b.vout));
        return utxos;
      },
      { allowMainnet: params.allowMainnet },
    );
    return { utxos: result, baseUrl };
  }

  /** Queries live Esplora confirmation-target fee rates (`GET /fee-estimates`) in sat/vB. */
  async fetchFeeEstimates(params: {
    network: EscrowNetwork;
    esploraUrl?: string;
    signal?: AbortSignal;
    allowMainnet?: boolean;
  }): Promise<{ feeEstimates: Record<string, number>; baseUrl: string }> {
    const { result, baseUrl } = await this.requestWithFallback(
      params.network,
      params.esploraUrl,
      params.signal,
      async (endpoint, canPassOver) => {
        const res = await this.requestSingle(
          endpoint,
          "/fee-estimates",
          { method: "GET" },
          params.signal,
          canPassOver,
        );
        if (res.status < 200 || res.status >= 300) {
          throw new EsploraHttpError(res.status, `Esplora ${endpoint}/fee-estimates HTTP ${res.status}`);
        }
        let raw: unknown;
        try {
          raw = JSON.parse(res.body);
        } catch {
          throw new Error(`Esplora ${endpoint} returned invalid fee-estimates JSON`);
        }
        if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
          throw new Error(`Esplora ${endpoint} fee-estimates payload is not an object`);
        }
        const out: Record<string, number> = {};
        for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
          if (/^\d{1,4}$/.test(k) && typeof v === "number" && Number.isFinite(v) && v > 0) {
            out[k] = v;
          }
        }
        return out;
      },
      { allowMainnet: params.allowMainnet },
    );
    return { feeEstimates: result, baseUrl };
  }

  /** Queries whether collateral outpoint `txid:vout` has been spent on-chain (`GET /tx/:txid/outspend/:vout`). */
  async fetchOutspend(params: {
    network: EscrowNetwork;
    txid: string;
    vout: number;
    esploraUrl?: string;
    signal?: AbortSignal;
    allowMainnet?: boolean;
  }): Promise<{ outspend: EsploraOutspend; baseUrl: string }> {
    if (!HEX64_RE.test(params.txid) || !Number.isSafeInteger(params.vout) || params.vout < 0) {
      throw new PlsEscrowError("invalid_psbt_or_tx", "Invalid outpoint for Esplora outspend check");
    }
    const cleanTxid = params.txid.toLowerCase();
    const { result, baseUrl } = await this.requestWithFallback(
      params.network,
      params.esploraUrl,
      params.signal,
      async (endpoint, canPassOver) => {
        const res = await this.requestSingle(
          endpoint,
          `/tx/${cleanTxid}/outspend/${params.vout}`,
          { method: "GET" },
          params.signal,
          canPassOver,
        );
        if (res.status < 200 || res.status >= 300) {
          throw new EsploraHttpError(res.status, `Esplora ${endpoint} outspend HTTP ${res.status}`);
        }
        let parsed: RawEsploraOutspend;
        try {
          parsed = JSON.parse(res.body) as RawEsploraOutspend;
        } catch {
          throw new Error(`Esplora ${endpoint} returned invalid outspend JSON`);
        }
        if (parsed?.spent !== true) {
          return { spent: false, confirmations: 0 } satisfies EsploraOutspend;
        }
        const spendTxid =
          typeof parsed.txid === "string" && HEX64_RE.test(parsed.txid)
            ? parsed.txid.toLowerCase()
            : undefined;
        let confirmations = 0;
        if (parsed.status?.confirmed === true) {
          const bh = parsed.status.block_height;
          if (typeof bh === "number" && Number.isSafeInteger(bh) && bh >= 0) {
            const tip = await this.fetchTipHeight(endpoint, params.signal);
            confirmations = tip >= bh ? Math.max(1, tip - bh + 1) : 1;
          } else {
            confirmations = 1;
          }
        }
        return {
          spent: true,
          ...(spendTxid && { txid: spendTxid }),
          confirmations,
        } satisfies EsploraOutspend;
      },
      { allowMainnet: params.allowMainnet },
    );
    return { outspend: result, baseUrl };
  }

  /** The value in sats of output `vout` of `txid` (`GET /tx/:txid`), or `undefined` when Esplora can't say. */
  async fetchTxOutputSats(params: {
    network: EscrowNetwork;
    txid: string;
    vout: number;
    esploraUrl?: string;
    signal?: AbortSignal;
    allowMainnet?: boolean;
  }): Promise<number | undefined> {
    if (!HEX64_RE.test(params.txid) || !Number.isSafeInteger(params.vout) || params.vout < 0) return undefined;
    const cleanTxid = params.txid.toLowerCase();
    try {
      const { result } = await this.requestWithFallback(
        params.network,
        params.esploraUrl,
        params.signal,
        async (endpoint, canPassOver) => {
          const res = await this.requestSingle(
            endpoint,
            `/tx/${cleanTxid}`,
            { method: "GET" },
            params.signal,
            canPassOver,
          );
          if (res.status < 200 || res.status >= 300) {
            throw new EsploraHttpError(res.status, `Esplora ${endpoint}/tx HTTP ${res.status}`);
          }
          const parsed = JSON.parse(res.body) as { vout?: { value?: unknown }[] };
          const value = Array.isArray(parsed?.vout) ? parsed.vout[params.vout]?.value : undefined;
          return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
        },
        { allowMainnet: params.allowMainnet },
      );
      return result;
    } catch (err) {
      if (err instanceof EscrowExplorerError) throw err;
      return undefined;
    }
  }

  /** Verifies via `GET /tx/:txid` that `txid` exists on-chain and spends the specified `(prevTxid, prevVout)`. */
  async verifyTxSpendsOutpoint(params: {
    network: EscrowNetwork;
    txid: string;
    prevTxid: string;
    prevVout: number;
    esploraUrl?: string;
    signal?: AbortSignal;
    allowMainnet?: boolean;
  }): Promise<boolean> {
    if (!HEX64_RE.test(params.txid) || !HEX64_RE.test(params.prevTxid)) return false;
    const cleanTxid = params.txid.toLowerCase();
    const cleanPrev = params.prevTxid.toLowerCase();
    try {
      const { result } = await this.requestWithFallback(
        params.network,
        params.esploraUrl,
        params.signal,
        async (endpoint, canPassOver) => {
          const res = await this.requestSingle(
            endpoint,
            `/tx/${cleanTxid}`,
            { method: "GET" },
            params.signal,
            canPassOver,
          );
          if (res.status < 200 || res.status >= 300) {
            throw new EsploraHttpError(res.status, `Esplora ${endpoint}/tx HTTP ${res.status}`);
          }
          const parsed = JSON.parse(res.body) as { vin?: { txid?: unknown; vout?: unknown }[] };
          if (!Array.isArray(parsed?.vin)) return false;
          return parsed.vin.some(
            (inp) =>
              typeof inp?.txid === "string" &&
              inp.txid.toLowerCase() === cleanPrev &&
              inp.vout === params.prevVout,
          );
        },
        { allowMainnet: params.allowMainnet },
      );
      return result;
    } catch {
      return false;
    }
  }

  /** Broadcasts a raw hex transaction on the selected escrow network (`POST /tx`). */
  async broadcastTx(params: {
    network: EscrowNetwork;
    txHex: string;
    esploraUrl?: string;
    signal?: AbortSignal;
    allowMainnet?: boolean;
  }): Promise<{ txid: string; explorerUrl?: string; baseUrl: string }> {
    const cleanHex = params.txHex.trim().toLowerCase();
    if (cleanHex.length < 20 || cleanHex.length % 2 !== 0 || !/^[0-9a-f]+$/.test(cleanHex)) {
      throw new PlsEscrowError("invalid_psbt_or_tx", "Raw transaction must be valid hexadecimal");
    }
    const { result: txid, baseUrl } = await this.requestWithFallback(
      params.network,
      params.esploraUrl,
      params.signal,
      async (endpoint, canPassOver) => {
        const res = await this.requestSingle(
          endpoint,
          "/tx",
          {
            method: "POST",
            headers: { "content-type": "text/plain" },
            body: cleanHex,
          },
          params.signal,
          canPassOver,
        );
        if (res.status < 200 || res.status >= 300) {
          throw new EsploraHttpError(
            res.status,
            `Esplora broadcast rejected (HTTP ${res.status}): ${res.body.slice(0, 240).trim()}`,
          );
        }
        const returned = res.body.trim().toLowerCase();
        if (!HEX64_RE.test(returned)) {
          throw new Error(`Esplora broadcast returned unexpected txid: ${returned.slice(0, 80)}`);
        }
        return returned;
      },
      { allowMainnet: params.allowMainnet },
    );
    const explorerOverride =
      params.esploraUrl ??
      (params.network !== "regtest" &&
      (DEFAULT_ESCROW_ESPLORA_URLS[params.network] as readonly string[]).includes(baseUrl)
        ? baseUrl
        : undefined);
    return {
      txid,
      explorerUrl: escrowExplorerTxUrl(params.network, txid, explorerOverride),
      baseUrl,
    };
  }
}
