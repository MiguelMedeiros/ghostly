import { hasForbiddenKey, isPlainObject } from "./plsEscrowFrame";

/**
 * Whether a Cashu mint pays out on Bitcoin Layer 1 (NUT-05 / NUT-30 `method: "onchain"`), as its `/v1/info` says.
 *
 * Kept apart from `cashuOnchainSwap.ts` (the swap and melt codecs, which bring the escrow's Taproot helpers along) so the
 * wallet can read it for every mint it adds without bringing either into an app's first load: `cashuOnchainSwap.ts`
 * passes it on.
 */

/** 21,000,000 BTC in satoshis, as `CASHU_ONCHAIN_LIMITS.maxSats`. */
const MAX_SATS = 2_100_000_000_000_000;

export interface CashuMintOnchainMeltSupport {
  supported: true;
  method: "onchain";
  unit: string;
  minAmountSats: number | null;
  maxAmountSats: number | null;
  confirmations?: number;
}

export function parseOptionalBoundSats(raw: unknown): { valid: true; value: number | null } | { valid: false } {
  if (raw === undefined || raw === null) return { valid: true, value: null };
  if (typeof raw === "number") {
    if (!Number.isSafeInteger(raw) || raw < 0 || raw > MAX_SATS) return { valid: false };
    return { valid: true, value: raw };
  }
  if (typeof raw === "bigint") {
    if (raw < 0n || raw > BigInt(MAX_SATS)) return { valid: false };
    return { valid: true, value: Number(raw) };
  }
  if (typeof raw === "object" && raw !== null && typeof (raw as { toNumber?: unknown }).toNumber === "function") {
    try {
      const num = (raw as { toNumber: () => unknown }).toNumber();
      if (typeof num === "number" && Number.isSafeInteger(num) && num >= 0 && num <= MAX_SATS) {
        return { valid: true, value: num };
      }
    } catch {
      return { valid: false };
    }
  }
  return { valid: false };
}

/**
 * Inspects a Cashu `/v1/info` (`GetInfoResponse`) payload for NUT-05 / NUT-30 `method: "onchain"` melt support.
 * Defensively handles malformed, prototype-polluted, or hostile mint JSON without throwing.
 */
export function detectMintOnchainMeltSupport(
  mintInfo: unknown,
  unit = "sat",
): { supported: false } | CashuMintOnchainMeltSupport {
  if (!isPlainObject(mintInfo) || hasForbiddenKey(mintInfo)) return { supported: false };
  const nuts = mintInfo.nuts;
  if (!isPlainObject(nuts) || hasForbiddenKey(nuts)) return { supported: false };
  const nut5 = nuts["5"];
  if (!isPlainObject(nut5) || hasForbiddenKey(nut5)) return { supported: false };
  if (nut5.disabled === true) return { supported: false };
  if (!Array.isArray(nut5.methods) || nut5.methods.length > 64) return { supported: false };

  const targetUnit = typeof unit === "string" && unit.trim() ? unit.trim().toLowerCase() : "sat";

  for (let i = 0; i < nut5.methods.length; i++) {
    if (!(i in nut5.methods)) continue;
    const entry = nut5.methods[i];
    if (!isPlainObject(entry) || hasForbiddenKey(entry)) continue;
    if (typeof entry.method !== "string" || entry.method.trim().toLowerCase() !== "onchain") continue;
    if (typeof entry.unit !== "string" || entry.unit.trim().toLowerCase() !== targetUnit) continue;

    const minRes = parseOptionalBoundSats(entry.min_amount);
    const maxRes = parseOptionalBoundSats(entry.max_amount);
    if (!minRes.valid || !maxRes.valid) continue;
    if (minRes.value !== null && maxRes.value !== null && minRes.value > maxRes.value) continue;

    let confirmations: number | undefined;
    if (entry.options !== undefined) {
      if (!isPlainObject(entry.options) || hasForbiddenKey(entry.options)) continue;
      if (entry.options.confirmations !== undefined) {
        if (
          typeof entry.options.confirmations !== "number" ||
          !Number.isSafeInteger(entry.options.confirmations) ||
          entry.options.confirmations < 0 ||
          entry.options.confirmations > 10_000
        ) {
          continue;
        }
        confirmations = entry.options.confirmations;
      }
    }

    return {
      supported: true,
      method: "onchain",
      unit: targetUnit,
      minAmountSats: minRes.value,
      maxAmountSats: maxRes.value,
      ...(confirmations !== undefined && { confirmations }),
    };
  }

  return { supported: false };
}
