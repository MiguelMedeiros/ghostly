import { createHash, createPublicKey, verify } from 'node:crypto'
import { createServer } from 'node:http'
import { BlockList, isIP, isIPv6 } from 'node:net'
import { WebSocketServer } from 'ws'

// Every span of time the relay measures reads a monotonic clock so an NTP step or VM resume never stretches or shrinks
// rate windows, cache TTLs, or circuit-breaker cooldowns.
const monotonicNow = () => performance.now()

/**
 * How long `forwardWallClock` carries its latest reading past a host clock that is now behind it. A step back that the
 * host keeps longer reads the host's time again, and so does a host that ran ahead and was set right.
 */
export const WALL_CLOCK_CARRY_MAX_MS = 10 * 60_000

/**
 * A wall clock (ms) for packet dates that does not run back for up to `maxCarryMs` after the host's clock does: the
 * host's clock, or the latest time it read carried forward by the monotonic clock while the host's is behind that.
 * The far-ahead rule (`comparePacketSeq`) needs wall time, and a host clock set back (by hand, a restored VM, a step
 * after a resume) would make every packet dated by a right clock look far ahead and lose to the older one the relay
 * holds. The carry lasts at most `maxCarryMs` after the host fell behind: a host that ran ahead and was set right never
 * catches up with a carried reading, so without that bound the far-ahead rule would stay out by the whole step until a
 * restart.
 */
export function forwardWallClock (wallNow = () => Date.now(), monoNow = monotonicNow, maxCarryMs = WALL_CLOCK_CARRY_MAX_MS) {
  let wall = wallNow()
  let mono = monoNow()
  // The monotonic time of the first reading that found the host stepped back behind the carried one, or -1 while it
  // is not. A lag under a second is not a step: Date.now() counts whole milliseconds while the monotonic clock has a
  // fraction, so a second reading in the same millisecond is always a little behind the carried one.
  let behindSince = -1
  return () => {
    const nowWall = wallNow()
    const nowMono = monoNow()
    const carried = wall + Math.max(0, nowMono - mono)
    if (nowWall >= carried - 1_000) behindSince = -1
    else if (behindSince < 0) behindSince = nowMono
    if (nowWall >= carried || (behindSince >= 0 && nowMono - behindSince >= maxCarryMs)) {
      wall = nowWall
      mono = nowMono
      behindSince = -1
      return nowWall
    }
    return Math.floor(carried)
  }
}

/** Mainline DHT (BEP44) caps the value of a mutable item at 1000 bytes. */
export const MAX_DNS_PACKET_BYTES = 1000
/** Minimum valid DNS header length (12 bytes). */
export const MIN_DNS_PACKET_BYTES = 12
export const SIGNATURE_LENGTH = 64
export const TIMESTAMP_LENGTH = 8
/** Smallest valid Pkarr relay payload: 64B signature + 8B timestamp + 12B DNS header (84 bytes). */
export const RELAY_PAYLOAD_MIN_BYTES = SIGNATURE_LENGTH + TIMESTAMP_LENGTH + MIN_DNS_PACKET_BYTES
/** Largest valid Pkarr relay payload: 64B signature + 8B timestamp + 1000B DNS packet (1072 bytes). */
export const RELAY_PAYLOAD_MAX_BYTES = SIGNATURE_LENGTH + TIMESTAMP_LENGTH + MAX_DNS_PACKET_BYTES
/** Batch GET response envelope budget matching @ghostly/core (`4096 + 2048 * keyCount`). */
export const BATCH_RESPONSE_OVERHEAD_BYTES = 4096
export const BATCH_PER_KEY_MAX_BYTES = 2048
export const batchResponseMaxBytes = keyCount => BATCH_RESPONSE_OVERHEAD_BYTES + Math.max(1, keyCount) * BATCH_PER_KEY_MAX_BYTES
/** How far ahead of wall-clock time a packet timestamp may be before a current-time packet may replace it. */
export const PKARR_FUTURE_SKEW_MS = 10 * 60_000
/**
 * 2020-01-01 in microseconds: a sequence below it is no packet time but a counter (the device-set turn record's
 * `turn * 2^20 + rev * 4 + slot`), and such a sequence never takes a far-ahead packet's place.
 */
export const PKARR_DATED_SEQ_FLOOR = 1_577_836_800_000_000n
/**
 * The header a Pkarr relay sets on a 404 for an item under the key that is no signed packet, naming its sequence. Same
 * name as `INVALID_PACKET_SEQ_HEADER` in packages/core/src/relay.ts (this service ships alone and cannot import it).
 */
const INVALID_PACKET_SEQ_HEADER = 'pkarr-invalid-signed-packet-seq'
/** Minimum byte charge per HTTP request or WS frame in the per-IP byte bucket so tiny-frame floods cannot bypass it. */
const FRAME_COST_BYTES = 64
const TIMER_MAX_MS = 2 ** 31 - 1
/**
 * Outbound bytes a subscriber may have buffered before its initial snapshot waits for the client to read (capped at
 * half of `wsQueuedBytes`, so live updates written meanwhile stay under the slow-consumer limit).
 */
const SNAPSHOT_HIGH_WATER_BYTES = 64 * 1024
/** Minimum interval (ms) before one address may make room at the global push connection cap again. */
const ROOM_MS = 10_000
/**
 * Longest gap (ms) between SSE keepalive comments, whatever `pingMs`: the app takes an SSE stream with no byte past this
 * (core `PUSH_SSE_KEEPALIVE_MS`) as dead at a return to the app, and past its 75 s idle timeout at any time.
 */
const SSE_KEEPALIVE_MAX_MS = 30_000
/**
 * Connections one address (an IPv6 /64, see rateKey) may hold that have not sent a whole request's headers yet. A
 * client sends its request as it connects; a proxy in front sends each one's at once too.
 */
export const WAITING_PER_ADDRESS = 64

export const DEFAULT_LIMITS = Object.freeze({
  /** Maximum keys allowed in a single Batch GET or Batch PUT request. */
  maxBatchKeys: 64,
  /** Maximum HTTP request body size (bytes) for batch JSON requests. */
  maxBatchBodyBytes: 128 * 1024,
  /** Maximum HTTP requests per minute from one IP (IPv6 counted by /64). */
  requestsPerMinute: 120,
  /** Maximum WebSocket/SSE push connections opened per minute from one IP. */
  connectsPerMinutePerIp: 30,
  /** Maximum concurrent push (WebSocket + SSE) connections across all clients. */
  maxConnections: 1024,
  /** Maximum concurrent push (WebSocket + SSE) connections from one IP. */
  maxConnectionsPerIp: 16,
  /** Maximum z32 keys one push connection may subscribe to at once. */
  maxKeysPerConnection: 256,
  /** Maximum z32 keys all push connections from one IP may subscribe to together. */
  maxKeysPerIp: 512,
  /** Sustained byte budget per second shared across all requests and sockets of one IP (persists across reconnects). */
  bytesPerSecondPerIp: 128 * 1024,
  /** Burst byte budget shared across all requests and sockets of one IP (persists across reconnects). */
  burstBytesPerIp: 256 * 1024,
  /** Maximum unseen (new) keys one IP may introduce per minute via PUT or Batch PUT. */
  newKeysPerMinutePerIp: 128,
  /** Maximum uncached Ed25519 curve checks one IP may trigger per minute across HTTP, WS, and SSE. */
  keyChecksPerMinutePerIp: 1024,
  /** Maximum uncached Ed25519 curve checks per minute over all addresses (about 1 s of one core; 503 past it). */
  keyChecksPerMinute: 8192,
  /** Maximum cached Pkarr packets held in memory (Segmented LRU: one-shot probation vs established protected). */
  maxCacheEntries: 10_000,
  /** Maximum per-key monotonic high-water marks held in memory (defaults to 16x maxCacheEntries when scaled). */
  maxHighWaterEntries: 160_000,
  /** How long a cached packet is served before refreshing from upstream (ms; unused in standalone mode). */
  cacheTtlMs: 300_000,
  /** How long a 404 miss from upstream is cached before re-querying (ms; 0 disables negative caching). */
  negativeCacheTtlMs: 15_000,
  /** Minimum interval (ms) before resending an unchanged cached snapshot for the same key on one connection (0 disables). */
  snapshotCooldownMs: 30_000,
  /** Maximum subscribe control operations per minute on one WebSocket connection (unsubscribe and ping are never limited). */
  wsOpsPerMinute: 120,
  /** Maximum distinct IPs tracked in rate-limit and byte-bucket tables. */
  trackedIps: 10_000,
  /** Maximum time a client has to send HTTP headers and body (ms). */
  requestMs: 15_000,
  /** Interval for WebSocket ping and SSE keepalive comments (ms). */
  pingMs: 30_000,
  /** Grace period (ms) before closing a WebSocket connection that holds zero subscribed keys (0 disables). */
  unsubscribedIdleMs: 15_000,
  /** Maximum incoming WebSocket frame payload size (bytes). */
  wsMaxPayloadBytes: 32 * 1024,
  /** Fragments one incoming WebSocket message may arrive in: the app's clients send each message whole (ws's default is 16,384). */
  wsMaxFragments: 16,
  /** Maximum buffered outbound bytes per push subscriber before dropping as slow consumer (cached snapshots wait for the client instead). */
  wsQueuedBytes: 256 * 1024,
  /** Per-request timeout when talking to an upstream Pkarr relay (ms). */
  upstreamTimeoutMs: 5_000,
  /**
   * Wait (ms) before putting a packet again on an upstream that answered its PUT with 500 (0 disables). A Pkarr relay
   * answers 500 when no DHT node confirmed the store; the next try, a moment later, asks the DHT afresh.
   */
  upstreamPutRetryMs: 1_500,
  /**
   * Time (ms) one client PUT may spend on upstream writes, retry included, counted from when its body arrived: the retry
   * is cut at its end, so the answer comes inside the app's request timeout (10 s, `RelayTransport`'s `timeoutMs`).
   */
  upstreamPutBudgetMs: 9_000,
  /**
   * Least time (ms) a PUT retry must still have in upstreamPutBudgetMs after its wait (capped at upstreamTimeoutMs); with
   * less left, the upstream's 500 goes to the client as it is.
   */
  upstreamPutRetryMinMs: 4_000,
  /** Maximum concurrent in-flight HTTP requests to upstream Pkarr relays. */
  upstreamConcurrency: 8,
  /** Maximum queued upstream fetches waiting for a concurrency slot (503 + Retry-After past this). */
  upstreamQueueMax: 64,
  /** Maximum cache-miss / NetworkOnly upstream key fetches or writes per minute from one IP (interactive HTTP). */
  upstreamFetchesPerMinutePerIp: 120,
  /** Maximum background upstream refreshes per minute charged to one subscriber IP (separate from interactive HTTP). */
  upstreamRefreshPerMinutePerIp: 512,
  /** Consecutive upstream failures before opening that upstream's circuit breaker. */
  upstreamBreakerThreshold: 5,
  /** Cooldown before half-open probing an open upstream circuit breaker (ms). */
  upstreamBreakerCooldownMs: 30_000,
  /** Interval for refreshing actively subscribed keys from upstream (ms; 0 disables background refresh). */
  upstreamRefreshMs: 30_000,
  /** Maximum due subscribed keys refreshed per upstreamRefreshMs cycle across all subscribers. */
  upstreamRefreshMaxKeysPerCycle: 1024,
})

const ZERO_ALLOWED_LIMITS = new Set(['upstreamRefreshMs', 'negativeCacheTtlMs', 'snapshotCooldownMs', 'unsubscribedIdleMs', 'upstreamPutRetryMs'])

/** Bytes of an upstream 5xx answer read for its reason; the rest is cancelled. */
const UPSTREAM_REASON_READ_BYTES = 200
/** Longest upstream reason written to the log. */
const UPSTREAM_REASON_LOG_CHARS = 80
/** Distinct upstream reasons logged on a line of their own between two log flushes; past it they count under the status. */
const UPSTREAM_REASON_KINDS_MAX = 8

const Z32_ALPHABET = 'ybndrfg8ejkmcpqxot1uwisza345h769'
const Z32_LOOKUP = new Int8Array(128).fill(-1)
for (let i = 0; i < Z32_ALPHABET.length; i++) Z32_LOOKUP[Z32_ALPHABET.charCodeAt(i)] = i

/** SubjectPublicKeyInfo prefix for an Ed25519 public key (RFC 8410). */
const ED25519_SPKI_PREFIX = Buffer.from('302a300506032b6570032100', 'hex')
/** Ed25519 curve constants (RFC 8032 section 5.1.3) for canonical on-curve point validation. */
const ED25519_P = (1n << 255n) - 19n
const ED25519_D = 37095705934669439343138083508754565189542113879843219016388785533085940283555n
const ED25519_SQRT_M1 = 19681161376707505956807079304988542015446066515923890162744021073123829784752n
const ED25519_EXP = (ED25519_P - 5n) >> 3n
const modP = a => { const r = a % ED25519_P; return r < 0n ? r + ED25519_P : r }
function modPowP (base, exp) {
  let result = 1n
  let b = modP(base)
  let e = exp
  while (e > 0n) {
    if (e & 1n) result = (result * b) % ED25519_P
    b = (b * b) % ED25519_P
    e >>= 1n
  }
  return result
}
/** Canonical encodings of the 8 small-order Ed25519 points (rejected as public keys). */
const ED25519_SMALL_ORDER = new Set([
  '0000000000000000000000000000000000000000000000000000000000000000',
  '0100000000000000000000000000000000000000000000000000000000000000',
  '26e8958fc2b227b045c3f489f2ef98f0d5dfac05d3c63339b13802886d53fc05',
  'c7176a703d4dd84fba3c0b760d10670f2a2053fa2c39ccc64ec7fd7792ac037a',
  'ecffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff7f',
  'c7176a703d4dd84fba3c0b760d10670f2a2053fa2c39ccc64ec7fd7792ac03fa',
  '26e8958fc2b227b045c3f489f2ef98f0d5dfac05d3c63339b13802886d53fc85',
  '0000000000000000000000000000000000000000000000000000000000000080',
])

export function encodeZ32 (bytes) {
  let out = ''
  let bits = 0
  let value = 0
  for (const byte of bytes) {
    value = (value << 8) | byte
    bits += 8
    while (bits >= 5) {
      out += Z32_ALPHABET[(value >>> (bits - 5)) & 31]
      bits -= 5
    }
    value &= (1 << bits) - 1
  }
  if (bits > 0) out += Z32_ALPHABET[(value << (5 - bits)) & 31]
  return out
}

/** Decodes a canonical 52-char z-base32 Ed25519 public key into 32 bytes, or returns null if invalid. */
export function decodeZ32PublicKey (z32) {
  if (typeof z32 !== 'string' || z32.length !== 52) return null
  const out = Buffer.allocUnsafe(32)
  let bits = 0
  let value = 0
  let index = 0
  for (let i = 0; i < 52; i++) {
    const code = z32.charCodeAt(i)
    const v = code < 128 ? Z32_LOOKUP[code] : -1
    if (v < 0) return null
    value = (value << 5) | v
    bits += 5
    if (bits >= 8) {
      out[index++] = (value >>> (bits - 8)) & 0xff
      bits -= 8
    }
    value &= (1 << bits) - 1
  }
  // Trailing 4 padding bits must be zero so every 32-byte key has one canonical 52-char z32 spelling.
  if (value !== 0) return null
  return out
}

/** Fast syntax check: true iff `z32` is a canonical 52-char z-base32 string (without running curve math). */
export function isValidZ32Spelling (z32) {
  return decodeZ32PublicKey(z32) !== null
}

const VALID_Z32_CACHE_MAX = 4096
const validZ32Cache = new Set()

/** True iff `z32` is a canonical 52-char z-base32 encoding of a valid non-small-order Ed25519 curve point. */
export function isValidZ32 (z32) {
  if (typeof z32 !== 'string' || z32.length !== 52) return false
  if (validZ32Cache.has(z32)) return true
  const bytes = decodeZ32PublicKey(z32)
  if (!bytes || !isCanonicalNonSmallOrderEd25519Key(bytes)) return false
  if (validZ32Cache.size >= VALID_Z32_CACHE_MAX) {
    validZ32Cache.delete(validZ32Cache.values().next().value)
  }
  validZ32Cache.add(z32)
  return true
}

function isCanonicalNonSmallOrderEd25519Key (pubBytes) {
  if (pubBytes.length !== 32) return false
  if (ED25519_SMALL_ORDER.has(pubBytes.toString('hex'))) return false
  // Little-endian 255-bit y coordinate (clear sign bit in top byte) and RFC 8032 section 5.1.3 decompression check.
  const sign = (pubBytes[31] >> 7) & 1
  let y = 0n
  for (let i = 31; i >= 0; i--) {
    const byte = i === 31 ? pubBytes[i] & 0x7f : pubBytes[i]
    y = (y << 8n) | BigInt(byte)
  }
  if (y >= ED25519_P) return false
  const y2 = (y * y) % ED25519_P
  const u = modP(y2 - 1n)
  const v = modP(ED25519_D * y2 + 1n)
  const v2 = (v * v) % ED25519_P
  const v3 = (v2 * v) % ED25519_P
  const v7 = (((v3 * v3) % ED25519_P) * v) % ED25519_P
  let x = (((u * v3) % ED25519_P) * modPowP((u * v7) % ED25519_P, ED25519_EXP)) % ED25519_P
  const vx2 = (v * ((x * x) % ED25519_P)) % ED25519_P
  if (vx2 !== u) {
    if (vx2 !== modP(-u)) return false
    x = (x * ED25519_SQRT_M1) % ED25519_P
  }
  if (x === 0n && sign === 1) return false
  return true
}

// Bounded cache of parsed Ed25519 KeyObjects (keyed by z32) to keep verification fast under load.
const KEY_OBJECT_CACHE_MAX = 2048
const keyObjectCache = new Map()

function getEd25519KeyObject (z32, pubBytes) {
  let keyObj = keyObjectCache.get(z32)
  if (keyObj) {
    keyObjectCache.delete(z32)
    keyObjectCache.set(z32, keyObj)
    return keyObj
  }
  try {
    keyObj = createPublicKey({
      key: Buffer.concat([ED25519_SPKI_PREFIX, pubBytes]),
      format: 'der',
      type: 'spki',
    })
  } catch {
    return null
  }
  if (keyObjectCache.size >= KEY_OBJECT_CACHE_MAX) {
    keyObjectCache.delete(keyObjectCache.keys().next().value)
  }
  keyObjectCache.set(z32, keyObj)
  return keyObj
}

/**
 * Validates a raw Pkarr relay payload for `pubKeyZ32`:
 * - Canonical 52-char z-base32 public key (non-small-order, canonical curve encoding)
 * - Size between 84 and 1072 bytes (64B signature + 8B big-endian timestamp + 12..1000B DNS packet)
 * - Valid Ed25519 signature over `3:seqi<seq>e1:v<len>:<dnsPacket>`
 */
export function verifyPkarrPacket (pubKeyZ32, payload) {
  const pubBytes = decodeZ32PublicKey(pubKeyZ32)
  if (!pubBytes || (!keyObjectCache.has(pubKeyZ32) && !isCanonicalNonSmallOrderEd25519Key(pubBytes))) {
    return { ok: false, code: 'invalid_key', error: 'Invalid public key' }
  }
  const buf = Buffer.isBuffer(payload) ? payload : Buffer.from(payload)
  if (buf.length < RELAY_PAYLOAD_MIN_BYTES) {
    return { ok: false, code: 'packet_too_short', error: 'Packet too short' }
  }
  if (buf.length > RELAY_PAYLOAD_MAX_BYTES) {
    return { ok: false, code: 'packet_too_large', error: 'Packet too large' }
  }
  const signature = buf.subarray(0, SIGNATURE_LENGTH)
  const seq = buf.readBigUInt64BE(SIGNATURE_LENGTH)
  const dnsPacket = buf.subarray(SIGNATURE_LENGTH + TIMESTAMP_LENGTH)
  const prefix = Buffer.from(`3:seqi${seq}e1:v${dnsPacket.length}:`, 'utf8')
  const signable = Buffer.concat([prefix, dnsPacket])
  const keyObj = getEd25519KeyObject(pubKeyZ32, pubBytes)
  if (!keyObj) return { ok: false, code: 'invalid_key', error: 'Invalid public key' }
  let valid = false
  try {
    valid = verify(null, signable, keyObj, signature)
  } catch {
    valid = false
  }
  if (!valid) return { ok: false, code: 'invalid_signature', error: 'Invalid signature' }
  return { ok: true, seq, payload: buf }
}

const sha256 = buf => createHash('sha256').update(buf).digest()

function samePayload (a, b) {
  if (a.payload && b.payload) return a.payload.equals(b.payload)
  const ha = a.payloadHash ?? (a.payload ? sha256(a.payload) : null)
  const hb = b.payloadHash ?? (b.payload ? sha256(b.payload) : null)
  return Boolean(ha && hb && ha.equals(hb))
}

/**
 * Compares a newly verified packet against an existing cached packet or high-water mark using Ghostly's
 * monotonic + future-skew rule. Returns 'newer', 'same', or 'stale'. The far-ahead packet loses only to a dated one
 * (at or above `PKARR_DATED_SEQ_FLOOR`); against a counter sequence the larger sequence wins, as on any Pkarr relay.
 */
export function comparePacketSeq (existing, incoming, nowMs = Date.now()) {
  if (!existing) return 'newer'
  if (existing.seq === incoming.seq && samePayload(existing, incoming)) return 'same'
  const limit = BigInt(nowMs + PKARR_FUTURE_SKEW_MS) * 1000n
  const existingAhead = existing.seq > limit
  const incomingAhead = incoming.seq > limit
  if (existingAhead !== incomingAhead && (existingAhead ? incoming : existing).seq >= PKARR_DATED_SEQ_FLOOR) {
    return existingAhead ? 'newer' : 'stale'
  }
  return incoming.seq > existing.seq ? 'newer' : 'stale'
}

const MAX_UINT64 = 0xffffffffffffffffn

/**
 * Parses an HTTP `If-Match` header for Pkarr compare-and-swap puts:
 * absent -> `{ ok: true, kind: 'none' }`, `*` -> `{ ok: true, kind: 'any', header: '*' }`,
 * unquoted or double-quoted unsigned 64-bit decimal sequence -> `{ ok: true, kind: 'seq', seq, header }`.
 */
export function parseIfMatchHeader (raw) {
  if (raw === undefined || raw === null) return { ok: true, kind: 'none' }
  if (typeof raw !== 'string') return { ok: false, error: 'Invalid If-Match header' }
  const trimmed = raw.trim()
  if (trimmed === '*') return { ok: true, kind: 'any', header: '*' }
  const unquoted = trimmed.startsWith('"') && trimmed.endsWith('"') && trimmed.length >= 2
    ? trimmed.slice(1, -1)
    : trimmed
  if (!/^\d{1,20}$/.test(unquoted)) return { ok: false, error: 'Invalid If-Match header' }
  const seq = BigInt(unquoted)
  if (seq > MAX_UINT64) return { ok: false, error: 'Invalid If-Match header' }
  return { ok: true, kind: 'seq', seq, header: seq.toString() }
}

/** Evaluates a parsed `If-Match` precondition against the relay's currently held record (`null` if absent). */
function checkIfMatch (ifMatch, held) {
  if (!ifMatch || ifMatch.kind === 'none') return true
  if (ifMatch.kind === 'any') return Boolean(held)
  return Boolean(held && held.seq === ifMatch.seq)
}

/** Decodes strict base64 or base64url into a Buffer, or returns null on invalid input. */
function decodeBase64Any (str) {
  if (typeof str !== 'string' || !str.length) return null
  if (!/^[A-Za-z0-9+/_-]+={0,2}$/.test(str)) return null
  // Standard base64 with URL-safe characters normalized.
  let normalized = str.replace(/-/g, '+').replace(/_/g, '/')
  const rem = normalized.length % 4
  if (rem === 1) return null
  if (rem > 0) normalized += '='.repeat(4 - rem)
  const buf = Buffer.from(normalized, 'base64')
  if (buf.toString('base64') !== normalized) return null
  return buf
}

/**
 * Address trust and rate-key normalization, matching infra/services/push-relay and hyperdht-relay.
 */
const NEARBY = new BlockList()
for (const [network, prefix, type] of [
  ['127.0.0.0', 8, 'ipv4'], ['10.0.0.0', 8, 'ipv4'], ['172.16.0.0', 12, 'ipv4'],
  ['192.168.0.0', 16, 'ipv4'], ['169.254.0.0', 16, 'ipv4'], ['100.64.0.0', 10, 'ipv4'],
  ['::1', 128, 'ipv6'], ['fc00::', 7, 'ipv6'], ['fe80::', 10, 'ipv6'],
]) NEARBY.addSubnet(network, prefix, type)

export const nearbyAddress = address => isIP(address ?? '') > 0 && NEARBY.check(address, isIPv6(address) ? 'ipv6' : 'ipv4')

export function forwardedHops (req) {
  const header = req.headers['x-forwarded-for']
  return (Array.isArray(header) ? header.join(',') : header ?? '').split(',').map(item => item.trim()).filter(Boolean)
}

export function forwardedAddress (req, proxies = 0, cloudflare = false) {
  if (cloudflare) {
    const cf = req.headers['cf-connecting-ip']
    const value = (Array.isArray(cf) ? cf[0] : cf ?? '').trim()
    return value || null
  }
  if (!proxies) return null
  const hops = forwardedHops(req)
  return hops.length >= proxies ? hops[hops.length - proxies] : null
}

export function clientAddress (req, proxies = 0, cloudflare = false) {
  return forwardedAddress(req, proxies, cloudflare) ?? req.socket.remoteAddress ?? ''
}

export function fewerHops (entries, proxies) {
  const before = 'until now a client writing the header itself could choose the address it counts as'
  if (!entries) return `requests arrive without X-Forwarded-For though GHOSTLY_RELAY_PROXIES is set: ${before}; from now on the header is ignored and each counts as the proxy, so have the proxy write it or leave the setting out`
  return `requests carry ${entries} X-Forwarded-For ${entries === 1 ? 'entry' : 'entries'} though GHOSTLY_RELAY_PROXIES is ${proxies}: ${before}; from now on each counts by entry ${entries} from the end, so set it to the number of proxies that write the header`
}

/** Normalizes IPv4, IPv4-mapped IPv6, bracketed/port-suffixed addresses, and groups IPv6 by /64. */
export function rateKey (address) {
  address = /^\[([^\]]+)\](?::\d+)?$/.exec(address)?.[1] ?? /^(\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3}):\d{1,5}$/.exec(address)?.[1] ?? address
  if (!address.includes(':')) return address
  const [head, tail] = address.split('%')[0].replace(/(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/, (dotted, ...octets) =>
    octets.slice(0, 4).every(octet => octet <= 255) ? `${(octets[0] * 256 + +octets[1]).toString(16)}:${(octets[2] * 256 + +octets[3]).toString(16)}` : dotted).split('::')
  const before = head ? head.split(':') : []
  const after = tail ? tail.split(':') : []
  const groups = tail === undefined ? before : [...before, ...Array(Math.max(0, 8 - before.length - after.length)).fill('0'), ...after]
  const words = groups.map(group => /^[0-9a-f]{1,4}$/i.test(group) ? parseInt(group, 16) : NaN)
  if (words.length === 8 && words.slice(0, 5).every(word => word === 0) && words[5] === 0xffff && words.every(word => word >= 0)) {
    return [words[6] >> 8, words[6] & 255, words[7] >> 8, words[7] & 255].join('.')
  }
  const prefix = groups.slice(0, 4).map(group => parseInt(group, 16))
  return prefix.length === 4 && prefix.every(n => n >= 0 && n <= 0xffff) ? `${prefix.map(n => n.toString(16)).join(':')}::/64` : address
}

/** Counted log aggregator: logs the first occurrence immediately, then once-a-minute counts. */
export function countedLog (log, word) {
  const pending = new Map()
  let total = 0
  return {
    total: () => total,
    count: (kind, detail) => {
      total++
      if (pending.has(kind)) pending.set(kind, pending.get(kind) + 1)
      else { pending.set(kind, 0); log(word, kind, ...(detail === undefined ? [] : [detail])) }
    },
    flush: () => {
      for (const [kind, more] of pending) {
        if (more) { log(word, kind, `${more} more`); pending.set(kind, 0) } else pending.delete(kind)
      }
    },
  }
}

export function refusalLog (log) {
  const { total, count, flush } = countedLog(log, 'refused')
  return { total, refuse: count, flush }
}

/** Monotonic sliding-minute counter per key with idle/under-limit eviction. */
function minuteCounts (perMinute, tracked) {
  const recent = new Map()
  let pruned = 0
  const prune = now => {
    pruned = now
    for (const [key, times] of recent) {
      if (!times.some(t => now - t < 60_000)) recent.delete(key)
    }
  }
  const atLimit = (times, now) => times.length >= perMinute && now - times[times.length - perMinute] < 60_000
  const dropped = now => {
    for (const [key, times] of recent) if (!atLimit(times, now)) return key
    return recent.keys().next().value
  }
  const takeMany = (key, count, now) => {
    if (count <= 0) return { ok: true, retryAfterSec: 0 }
    if (count > perMinute) return { ok: false, retryAfterSec: 60 }
    if (recent.size >= tracked && !recent.has(key) && now - pruned >= 1000) prune(now)
    if (recent.size >= tracked && !recent.has(key)) recent.delete(dropped(now))
    const times = (recent.get(key) ?? []).filter(t => now - t < 60_000)
    if (times.length + count > perMinute) {
      recent.set(key, times)
      const neededIndex = Math.max(0, times.length + count - perMinute - 1)
      const oldestBlocking = times[neededIndex] ?? now
      const waitMs = Math.max(1000, 60_000 - (now - oldestBlocking))
      return { ok: false, retryAfterSec: Math.ceil(waitMs / 1000) }
    }
    for (let i = 0; i < count; i++) times.push(now)
    recent.delete(key)
    recent.set(key, times)
    return { ok: true, retryAfterSec: 0 }
  }
  return {
    size: () => recent.size,
    prune,
    take: (key, now) => takeMany(key, 1, now),
    takeMany,
  }
}

/** Monotonic sliding-minute counter of one total, kept as `[time, count]` per take (at most `perMinute` held). */
function minuteTotal (perMinute) {
  const entries = []
  let head = 0
  let total = 0
  const expire = now => {
    while (head < entries.length && now - entries[head][0] >= 60_000) total -= entries[head++][1]
    if (head > 1024 && head * 2 > entries.length) { entries.splice(0, head); head = 0 }
  }
  return {
    check (count, now) {
      expire(now)
      if (total + count <= perMinute) return { ok: true, retryAfterSec: 0 }
      let freed = 0
      let i = head
      while (i < entries.length && total - freed + count > perMinute) freed += entries[i++][1]
      const oldestBlocking = entries[i - 1]?.[0] ?? now
      return { ok: false, retryAfterSec: Math.max(1, Math.ceil((60_000 - (now - oldestBlocking)) / 1000)) }
    },
    take (count, now) {
      entries.push([now, count])
      total += count
    },
  }
}

/**
 * Shared per-IP byte token bucket that persists across all requests, concurrent sockets, and reconnects.
 * Prevents both multi-socket amplification and disconnect/reconnect burst resets.
 */
function addressByteBuckets (bytesPerSecond, burstBytes, tracked) {
  const buckets = new Map()
  let pruned = 0
  const refilled = (entry, now) => {
    const elapsedSec = Math.max(0, (now - entry.at) / 1000)
    return Math.min(burstBytes, entry.tokens + elapsedSec * bytesPerSecond)
  }
  const prune = now => {
    pruned = now
    for (const [key, entry] of buckets) {
      if (refilled(entry, now) >= burstBytes) buckets.delete(key)
    }
  }
  const dropCandidate = now => {
    for (const [key, entry] of buckets) {
      if (refilled(entry, now) >= burstBytes * 0.5) return key
    }
    return buckets.keys().next().value
  }
  return {
    size: () => buckets.size,
    prune,
    spend: (key, rawBytes, now) => {
      const cost = Math.max(FRAME_COST_BYTES, rawBytes)
      if (buckets.size >= tracked && !buckets.has(key) && now - pruned >= 1000) prune(now)
      if (buckets.size >= tracked && !buckets.has(key)) buckets.delete(dropCandidate(now))
      const prev = buckets.get(key)
      const tokens = prev ? refilled(prev, now) : burstBytes
      // A cost above the burst (a big batch under a small GHOSTLY_RELAY_BURST_BYTES_PER_IP) passes once the bucket is
      // full and leaves it below zero, as the HyperDHT relay's byte budget does: the address pays the excess off at
      // bytesPerSecond before its next spend, instead of a cost that never fits and a Retry-After that never comes true.
      const need = Math.min(cost, burstBytes)
      if (tokens < need) {
        const deficit = need - tokens
        const rate = Math.max(1, bytesPerSecond)
        const retryAfterMs = Math.max(10, Math.ceil((deficit / rate) * 1000))
        const retryAfterSec = Math.max(1, Math.ceil(deficit / rate))
        buckets.delete(key)
        buckets.set(key, { tokens, at: now })
        return { ok: false, retryAfterSec, retryAfterMs }
      }
      buckets.delete(key)
      buckets.set(key, { tokens: tokens - cost, at: now })
      return { ok: true, retryAfterSec: 0, retryAfterMs: 0 }
    },
  }
}

/**
 * Segmented LRU (SLRU): splits capacity into a probation queue (20%) for unseen one-shot keys and a protected queue
 * (80%) for established keys (updated to a newer sequence or actively subscribed). Eviction always takes from
 * probation first so one-shot key floods cannot evict established records or monotonic high-water floors while honest
 * new keys always find room without a global 503 lockout.
 */
function createSegmentedLru (maxEntries, { ttlMs = 0, expire = false } = {}) {
  const probation = new Map()
  const protectedMap = new Map()
  const probationCap = Math.max(1, Math.floor(maxEntries * 0.2))
  const protectedCap = Math.max(0, maxEntries - probationCap)

  const totalSize = () => probation.size + protectedMap.size

  const evictOne = () => {
    if (probation.size > 0) {
      probation.delete(probation.keys().next().value)
    } else if (protectedMap.size > 0) {
      protectedMap.delete(protectedMap.keys().next().value)
    }
  }

  const demoteOldestProtected = () => {
    const oldest = protectedMap.entries().next().value
    if (!oldest) return
    protectedMap.delete(oldest[0])
    if (totalSize() >= maxEntries) evictOne()
    probation.set(oldest[0], oldest[1])
  }

  return {
    size: totalSize,
    has: (key) => protectedMap.has(key) || probation.has(key),
    peek: (key) => protectedMap.get(key) ?? probation.get(key) ?? null,
    delete: (key) => protectedMap.delete(key) || probation.delete(key),
    get: (key, now) => {
      if (protectedMap.has(key)) {
        const entry = protectedMap.get(key)
        if (expire && now - entry.fetchedAt > ttlMs) return null
        protectedMap.delete(key)
        protectedMap.set(key, entry)
        return entry
      }
      if (probation.has(key)) {
        const entry = probation.get(key)
        if (expire && now - entry.fetchedAt > ttlMs) return null
        probation.delete(key)
        probation.set(key, entry)
        return entry
      }
      return null
    },
    promote: (key) => {
      if (protectedCap <= 0) return
      if (protectedMap.has(key)) {
        const entry = protectedMap.get(key)
        protectedMap.delete(key)
        protectedMap.set(key, entry)
        return
      }
      if (!probation.has(key)) return
      const entry = probation.get(key)
      probation.delete(key)
      if (protectedMap.size >= protectedCap) demoteOldestProtected()
      protectedMap.set(key, entry)
    },
    set: (key, value, { promote = false } = {}) => {
      if (protectedMap.has(key)) {
        protectedMap.delete(key)
        protectedMap.set(key, value)
        return
      }
      if (probation.has(key)) {
        probation.delete(key)
        if (promote && protectedCap > 0) {
          if (protectedMap.size >= protectedCap) demoteOldestProtected()
          protectedMap.set(key, value)
        } else {
          probation.set(key, value)
        }
        return
      }
      if (totalSize() >= maxEntries) evictOne()
      if (promote && protectedCap > 0) {
        if (protectedMap.size >= protectedCap) demoteOldestProtected()
        protectedMap.set(key, value)
      } else {
        probation.set(key, value)
      }
    },
    prune: (now) => {
      if (!expire) return
      for (const [key, entry] of probation) {
        if (now - entry.fetchedAt > ttlMs) probation.delete(key)
      }
      for (const [key, entry] of protectedMap) {
        if (now - entry.fetchedAt > ttlMs) protectedMap.delete(key)
      }
    },
  }
}

/** Bounded LRU cache for short-lived 404 misses from upstream relays. */
function createNegativeCache (maxEntries, ttlMs) {
  const map = new Map()
  return {
    size: () => map.size,
    get: (key, now) => {
      if (ttlMs <= 0) return null
      const entry = map.get(key)
      if (!entry) return null
      if (now - entry.fetchedAt > ttlMs) {
        map.delete(key)
        return null
      }
      map.delete(key)
      map.set(key, entry)
      return entry
    },
    set: (key, entry) => {
      if (ttlMs <= 0) return
      if (map.has(key)) map.delete(key)
      else if (map.size >= maxEntries) map.delete(map.keys().next().value)
      map.set(key, entry)
    },
    delete: (key) => { map.delete(key) },
    prune: (now) => {
      if (ttlMs <= 0) { map.clear(); return }
      for (const [key, entry] of map) {
        if (now - entry.fetchedAt > ttlMs) map.delete(key)
      }
    },
  }
}

/** Bounded-queue async semaphore to cap concurrent and queued upstream requests. */
function createSemaphore (max, maxQueue) {
  let active = 0
  const waiters = []
  return {
    queued: () => waiters.length,
    run: async (fn) => {
      if (active >= max) {
        if (waiters.length >= maxQueue) return { queuedOut: true }
        await new Promise(resolve => waiters.push(resolve))
      }
      active++
      try {
        return { queuedOut: false, value: await fn() }
      } finally {
        active--
        const next = waiters.shift()
        if (next) next()
      }
    },
  }
}

/**
 * Holds a stream's writes until the current tick ends, so the frames written in one synchronous stretch reach the
 * socket in one system call rather than one each (a 256-key WebSocket snapshot was 256 writes). An SSE response
 * needs none: Node's HTTP response already joins the writes of one tick, and corking it undoes that in Node 22.
 */
function corkForTick (stream) {
  if (!stream || stream.writableCorked) return
  stream.cork()
  process.nextTick(() => stream.uncork())
}

/** Reads an HTTP response body up to `maxBytes` strictly, cancelling the stream if exceeded. */
async function readBoundedResponse (response, maxBytes) {
  const cl = Number(response.headers.get('content-length'))
  if (Number.isFinite(cl) && cl > maxBytes) {
    response.body?.cancel().catch(() => {})
    return null
  }
  if (!response.body) return Buffer.alloc(0)
  const reader = response.body.getReader()
  const chunks = []
  let total = 0
  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      total += value.byteLength
      if (total > maxBytes) {
        reader.cancel().catch(() => {})
        return null
      }
      chunks.push(Buffer.from(value.buffer, value.byteOffset, value.byteLength))
    }
  } catch {
    return null
  }
  return Buffer.concat(chunks, total)
}

/**
 * The first bytes of an answer's body, the rest cancelled: `{ head, cut }`, `cut` when the answer went on past
 * UPSTREAM_REASON_READ_BYTES or broke off (a timeout) after `head`.
 */
async function readResponseHead (response) {
  if (!response.body) return { head: Buffer.alloc(0), cut: false }
  const reader = response.body.getReader()
  const chunks = []
  let total = 0
  let cut = false
  try {
    while (total <= UPSTREAM_REASON_READ_BYTES) {
      const { done, value } = await reader.read()
      if (done) break
      chunks.push(Buffer.from(value.buffer, value.byteOffset, value.byteLength))
      total += value.byteLength
    }
    cut = total > UPSTREAM_REASON_READ_BYTES
  } catch {
    cut = true
  } finally {
    reader.cancel().catch(() => {})
  }
  return { head: Buffer.concat(chunks).subarray(0, UPSTREAM_REASON_READ_BYTES), cut }
}

/** A long run kept in an upstream reason: an error's CamelCase or snake_case name, which no key, hash or base64 takes. */
const REASON_NAME = /^(?:(?:[A-Z][a-z]+){2,}|[a-z]+(?:_[a-z]+)+)$/
/** Characters of a key, hash, packet (base64) or address: a run of them that the read cut is dropped whole. */
const REASON_RUN_CHAR = /[A-Za-z0-9+/=_.:[\]-]/

/**
 * The reason an upstream gave in the first bytes of a 5xx answer (pkarr-relay: `DHT query timed out` style), fit for the
 * log: one line of printable ASCII, at most UPSTREAM_REASON_LOG_CHARS, with anything shaped like an IP address or a
 * key, hash or packet (a run of 16 or more key or base64 characters) taken out, since the log never carries those.
 * When the answer went on past `bytes` (`cut`), the run the cut split is dropped too, so no short piece of a key slips
 * under the 16. '' when nothing readable is left.
 */
export function upstreamReason (bytes, cut = false) {
  let head = Buffer.from(bytes).subarray(0, UPSTREAM_REASON_READ_BYTES).toString('latin1')
  if (cut || bytes.length > UPSTREAM_REASON_READ_BYTES) {
    let end = head.length
    while (end > 0 && REASON_RUN_CHAR.test(head[end - 1])) end--
    head = head.slice(0, end)
  }
  const text = head
    .replace(/[^\x20-\x7e]+/g, ' ')
    .replace(/\d{1,3}(?:\.\d{1,3}){3}/g, ' ')
    .replace(/\[?(?:[0-9a-f]{0,4}:){2,}[0-9a-f]*\]?/gi, ' ')
    .replace(/[A-Za-z0-9+/=_-]{16,}/g, run => (run.length <= 40 && REASON_NAME.test(run) ? run : ' '))
  return text.replace(/ {2,}/g, ' ').trim().slice(0, UPSTREAM_REASON_LOG_CHARS).trim()
}

/** Reads an IncomingMessage body up to `maxBytes`. Resolves `{ ok: true, body }` or `{ ok: false, reason }`. */
function readRequestBody (req, maxBytes) {
  return new Promise(resolve => {
    const cl = Number(req.headers['content-length'])
    if (Number.isFinite(cl) && cl > maxBytes) {
      resolve({ ok: false, reason: 'size' })
      return
    }
    const chunks = []
    let size = 0
    let done = false
    const finish = result => {
      if (done) return
      done = true
      resolve(result)
    }
    req.on('data', chunk => {
      size += chunk.length
      if (size > maxBytes) {
        finish({ ok: false, reason: 'size' })
        if (!req.destroyed) req.destroy()
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => finish({ ok: true, body: Buffer.concat(chunks, size) }))
    req.on('error', () => finish({ ok: false, reason: 'aborted' }))
    req.on('aborted', () => finish({ ok: false, reason: 'aborted' }))
  })
}

const SECURITY_HEADERS = Object.freeze({
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
})

const originShown = origin => (origin === undefined ? '(none)' : JSON.stringify(String(origin).slice(0, 200)))

function stripTrailingSlashes (str) {
  let end = str.length
  while (end > 0 && str.charCodeAt(end - 1) === 47) end--
  return str.slice(0, end)
}

function upstreamKeyUrl (upstream, key, networkOnly = false) {
  const bytes = decodeZ32PublicKey(key)
  if (!bytes) throw new Error('Invalid public key')
  const safeKey = encodeZ32(bytes)
  const target = new URL(upstream.url)
  target.pathname = `${upstream.basePath}/${encodeURIComponent(safeKey)}`
  if (networkOnly) target.search = '?policy=NetworkOnly'
  return target.href
}

/**
 * Closes a connection of `server` that has not sent a whole request's headers within `requestMs` of connecting, and
 * one past WAITING_PER_ADDRESS from an address when `capped`: Node's own timeouts start only once a request line is
 * in, so a connection that sent nothing was held for ever, and enough of them took every file descriptor the process
 * had. Behind a proxy each connection comes from the proxy, which reads a request before it connects: not capped.
 * The push and HyperDHT relays have the same; the services ship separately.
 */
function awaitFirstRequest (server, requestMs, capped) {
  // address -> its connections with no request yet; socket -> what counts it out of there
  const waiting = new Map()
  const settles = new WeakMap()
  server.on('connection', socket => {
    const key = rateKey(socket.remoteAddress ?? '')
    const count = waiting.get(key) ?? 0
    if (capped && count >= WAITING_PER_ADDRESS) { socket.destroy(); return }
    waiting.set(key, count + 1)
    // Answered as Node answers a request past its headersTimeout, ahead of Node's own listener, which only closes it.
    const expire = () => { if (socket.writable) socket.write('HTTP/1.1 408 Request Timeout\r\nConnection: close\r\n\r\n'); socket.destroy() }
    const settle = () => {
      if (!settles.delete(socket)) return
      socket.off('timeout', expire)
      const left = waiting.get(key) - 1
      if (left > 0) waiting.set(key, left)
      else waiting.delete(key)
    }
    settles.set(socket, settle)
    socket.setTimeout(requestMs)
    socket.prependListener('timeout', expire)
    socket.once('close', settle)
  })
  // Ahead of the relay's own listeners: Node sets a kept-alive connection's idle timeout once its response ends.
  const first = request => {
    const settle = settles.get(request.socket)
    if (!settle) return
    request.socket.setTimeout(0)
    settle()
  }
  server.prependListener('request', first)
  server.prependListener('upgrade', first)
}

export function startRelay ({
  port = 0,
  host = '127.0.0.1',
  upstreams = [],
  origins = [],
  limits: customLimits = {},
  proxies = 0,
  cloudflare = false,
  fetchFn = globalThis.fetch,
  // The wait before a PUT retry (`upstreamPutRetryMs`); tests pass one they release themselves.
  sleepFn = ms => new Promise(resolve => setTimeout(resolve, ms).unref()),
  // The clock of a PUT's upstream budget (`upstreamPutBudgetMs`); tests pass one they move themselves.
  putClock = monotonicNow,
  // The abort signal of one upstream PUT that may take `ms`; tests pass one that records `ms` and aborts on cue.
  timeoutSignal = ms => AbortSignal.timeout(ms),
  log = () => {},
} = {}) {
  const limits = { ...DEFAULT_LIMITS, ...customLimits }
  const upstreamEntries = upstreams.map(u => {
    const normalized = upstreamOf(u)
    if (!normalized) throw new Error(`Invalid upstream Pkarr relay URL: ${JSON.stringify(u)}`)
    const parsed = new URL(normalized)
    return { url: normalized, basePath: stripTrailingSlashes(parsed.pathname) }
  })
  const hasUpstreams = upstreamEntries.length > 0
  // In standalone mode (no upstreams), records stay in the SLRU cache until evicted rather than expiring by TTL.
  const cache = createSegmentedLru(limits.maxCacheEntries, { ttlMs: limits.cacheTtlMs, expire: hasUpstreams })
  // Per-key monotonic high-water mark (seq + payload SHA-256) in SLRU so one-shot floods only churn probation.
  const highWaterMax = customLimits.maxHighWaterEntries !== undefined
    ? limits.maxHighWaterEntries
    : customLimits.maxCacheEntries !== undefined
      ? Math.max(limits.maxCacheEntries * 16, limits.maxCacheEntries)
      : Math.max(limits.maxHighWaterEntries, limits.maxCacheEntries)
  const highWater = createSegmentedLru(highWaterMax)
  // The wall time every packet-order check reads (forwardWallClock): a host clock set back never turns this relay's
  // packets dated now into far-ahead ones for the first WALL_CLOCK_CARRY_MAX_MS.
  const wallNow = forwardWallClock()
  const validKeys = createSegmentedLru(VALID_Z32_CACHE_MAX)
  const negativeCache = createNegativeCache(limits.maxCacheEntries, limits.negativeCacheTtlMs)
  const reqCounts = minuteCounts(limits.requestsPerMinute, limits.trackedIps)
  const newKeyCounts = minuteCounts(limits.newKeysPerMinutePerIp, limits.trackedIps)
  const curveCheckCounts = minuteCounts(limits.keyChecksPerMinutePerIp, limits.trackedIps)
  const curveCheckTotal = minuteTotal(limits.keyChecksPerMinute)
  const upstreamCounts = minuteCounts(limits.upstreamFetchesPerMinutePerIp, limits.trackedIps)
  const upstreamRefreshCounts = minuteCounts(limits.upstreamRefreshPerMinutePerIp, limits.trackedIps)
  const connectCounts = minuteCounts(limits.connectsPerMinutePerIp, limits.trackedIps)
  const byteBuckets = addressByteBuckets(limits.bytesPerSecondPerIp, limits.burstBytesPerIp, limits.trackedIps)
  const egressBuckets = addressByteBuckets(limits.bytesPerSecondPerIp, limits.burstBytesPerIp, limits.trackedIps)
  const upstreamSem = createSemaphore(limits.upstreamConcurrency, limits.upstreamQueueMax)

  // Per-upstream circuit breaker state.
  const breakers = upstreamEntries.map(({ url, basePath }) => ({
    url,
    basePath,
    failures: 0,
    openUntil: 0,
    halfOpen: false,
  }))

  const refusals = refusalLog(log)
  const upstreamErrors = countedLog(log, 'upstream')
  // Upstream 5xx reasons logged under their own kind since the last flush (UPSTREAM_REASON_KINDS_MAX at most).
  const reasonKinds = new Set()
  const flush = () => { refusals.flush(); upstreamErrors.flush(); reasonKinds.clear() }

  // Subscription state shared across WebSocket and SSE clients.
  // key (z32) -> Set<subscriber>
  const keySubscribers = new Map()
  // All active subscribers (WS and SSE).
  const subscribers = new Set()
  // ip -> Set<subscriber> in connection arrival order (oldest first)
  const subscribersByIp = new Map()
  // ip -> total subscribed keys across all active push connections of that IP
  const keysByIp = new Map()
  // ip -> monotonic timestamp when that address last made room at maxConnections
  const madeRoom = new Map()

  let stopping = false
  let hintedProxy = false
  let hintedCloudflare = false
  let nearbyHinted = false
  let hintedMissing = false
  let trusted = proxies
  const allowedOrigins = new Set(origins.map(o => originOf(o) ?? o))

  const statsCounters = {
    gets: 0,
    puts: 0,
    batchGets: 0,
    batchPuts: 0,
    cacheHits: 0,
    upstreamFetches: 0,
    pushEventsSent: 0,
    curveChecks: 0,
  }

  /**
   * Charges `count` uncached curve checks to `ip` (`keyChecksPerMinutePerIp`, code `rate_limited`) and to the relay
   * (`keyChecksPerMinute` over all addresses, code `busy`), so no number of addresses can spend more than the total.
   */
  function takeKeyChecks (ip, count, now) {
    const total = curveCheckTotal.check(count, now)
    if (!total.ok) return { ok: false, code: 'busy', retryAfterSec: total.retryAfterSec }
    const rate = curveCheckCounts.takeMany(ip, count, now)
    if (!rate.ok) return { ok: false, code: 'rate_limited', retryAfterSec: rate.retryAfterSec }
    curveCheckTotal.take(count, now)
    return { ok: true }
  }

  /** Answers an HTTP request refused by `takeKeyChecks`: 429 past the address's budget, 503 past the relay's. */
  function refuseKeyChecks (refuse, curve) {
    const retry = { 'Retry-After': String(curve.retryAfterSec) }
    if (curve.code === 'busy') {
      return refuse('key check total', 503, { error: 'Too many uncached keys on this relay' }, `(${limits.keyChecksPerMinute} uncached key checks a minute over all addresses)`, retry)
    }
    return refuse('key check rate', 429, { error: 'Too many uncached keys' }, `(${limits.keyChecksPerMinutePerIp} uncached key checks a minute from one address)`, retry)
  }

  /**
   * Validates canonical Ed25519 curve points for keys that already passed cheap z32 spelling.
   * Known or cached keys cost zero curve math; uncached keys are bounded by `takeKeyChecks` before running BigInt
   * modular exponentiation, and valid keys enter the SLRU cache only once all keys pass.
   */
  function validateKeysOnCurve (ip, keys, now) {
    const uncached = []
    for (const key of keys) {
      if (highWater.has(key) || cache.has(key)) continue
      if (validKeys.get(key, now)) {
        validKeys.promote(key)
        continue
      }
      uncached.push(key)
    }
    if (uncached.length === 0) return { ok: true }
    const rate = takeKeyChecks(ip, uncached.length, now)
    if (!rate.ok) return rate
    const passed = []
    for (const key of uncached) {
      const bytes = decodeZ32PublicKey(key)
      statsCounters.curveChecks++
      if (!bytes || !isCanonicalNonSmallOrderEd25519Key(bytes)) {
        return { ok: false, code: 'invalid_key' }
      }
      passed.push(key)
    }
    for (const key of passed) {
      validKeys.set(key, true)
    }
    return { ok: true }
  }

  function corsHeadersFor (req) {
    const origin = req.headers.origin
    if (origin === undefined) return {}
    return {
      'Access-Control-Allow-Origin': allowedOrigins.size ? origin : '*',
      'Access-Control-Allow-Methods': 'GET, PUT, POST, OPTIONS, HEAD',
      'Access-Control-Allow-Headers': 'Content-Type, If-Match, Last-Event-ID',
      'Access-Control-Expose-Headers': `Date, Retry-After, ${INVALID_PACKET_SEQ_HEADER}`,
      Vary: 'Origin',
    }
  }

  /**
   * A page whose origin is not in `origins`. A request without `Origin` is no page's: the Desktop and Android (Rust)
   * and the CLI (Node's fetch) send none, and any other program may send whatever it likes, so it is let through.
   */
  function originRefused (req) {
    const origin = req.headers.origin
    return allowedOrigins.size > 0 && origin !== undefined && !allowedOrigins.has(origin)
  }

  function resolveIp (req) {
    if (!proxies && !cloudflare && !hintedProxy && req.headers['x-forwarded-for'] !== undefined) {
      hintedProxy = true
      log('requests carry X-Forwarded-For but GHOSTLY_RELAY_PROXIES is not set: every client counts as the proxy')
    } else if (!proxies && !cloudflare && !hintedCloudflare && req.headers['cf-connecting-ip'] !== undefined) {
      // Not behind GHOSTLY_RELAY_PROXIES: there each client counts by X-Forwarded-For, and a client writes this header
      // itself (nginx or Caddy pass it on), so the line would be wrong and its advice would let clients choose their address.
      hintedCloudflare = true
      log('requests carry CF-Connecting-IP but GHOSTLY_RELAY_CLOUDFLARE is not set: every client counts as the proxy')
    } else if (proxies) {
      const entries = forwardedHops(req).length
      if (entries < trusted) {
        trusted = entries
        log(fewerHops(entries, proxies))
      }
    }
    const forwarded = forwardedAddress(req, trusted, cloudflare)
    // Told of Cloudflare but the header is not there (a tunnel or proxy that does not write it, or the relay reached
    // directly): every such client counts as the socket's address and shares its limits. Said once, naming no address.
    if (cloudflare && forwarded === null && !hintedMissing) {
      hintedMissing = true
      log('requests arrive without CF-Connecting-IP though GHOSTLY_RELAY_CLOUDFLARE is set: each counts as the proxy, so have the proxy write it or leave the setting out')
    }
    return rateKey(forwarded ?? req.socket.remoteAddress ?? '')
  }

  function maybeHintNearby (req) {
    if (!proxies && !cloudflare && !nearbyHinted && req.headers['x-forwarded-for'] === undefined && nearbyAddress(req.socket.remoteAddress)) {
      nearbyHinted = true
      log(`requests refused at the rate of ${limits.requestsPerMinute} a minute from one address come from a loopback or private address: if they come through a proxy, set GHOSTLY_RELAY_PROXIES or GHOSTLY_RELAY_CLOUDFLARE, or every client shares that rate`)
    }
  }

  // --- Upstream circuit breaker & proxy ---

  /** Read-only check before waiting in the semaphore queue (never mutates halfOpen). */
  function breakerReady (b, now) {
    if (b.openUntil === 0) return true
    if (now < b.openUntil) return false
    return !b.halfOpen
  }

  /** Re-checked after acquiring a semaphore slot; atomically claims the single half-open probe when cooldown expired. */
  function breakerClaim (b, now) {
    if (b.openUntil === 0) return true
    if (now < b.openUntil) return false
    if (b.halfOpen) return false
    b.halfOpen = true
    return true
  }

  function breakerSuccess (b) {
    b.failures = 0
    b.openUntil = 0
    b.halfOpen = false
  }

  function breakerFail (b, now, reason) {
    b.halfOpen = false
    b.failures++
    upstreamErrors.count(reason)
    if (b.failures >= limits.upstreamBreakerThreshold) {
      b.openUntil = now + limits.upstreamBreakerCooldownMs
    }
  }

  function classifyFetchError (error) {
    if (error?.name === 'TimeoutError' || error?.name === 'AbortError') return 'timeout'
    const code = error?.cause?.code ?? error?.code
    if (typeof code === 'string' && /^[A-Z][A-Z0-9_]{1,63}$/.test(code)) return code
    return error?.cause?.message === 'unexpected redirect' ? 'redirect' : 'error'
  }

  /**
   * The log kind of an upstream answer that failed: `base` (`put_http_500`), and for a 5xx the reason in its first bytes
   * (`put_http_500 DHT query timed out`). Consumes the body either way.
   */
  async function failureKind (base, response) {
    if (response.status < 500) {
      response.body?.cancel().catch(() => {})
      return base
    }
    const { head, cut } = await readResponseHead(response)
    const reason = upstreamReason(head, cut)
    if (!reason) return base
    const kind = `${base} ${reason}`
    if (!reasonKinds.has(kind) && reasonKinds.size >= UPSTREAM_REASON_KINDS_MAX) return base
    reasonKinds.add(kind)
    return kind
  }

  /** Returns the monotonic guard state (high-water mark outliving TTL/eviction, or cached packet). */
  function knownGuard (key) {
    return highWater.get(key) ?? cache.peek(key)
  }

  function recordSnapshotted (sub, key, seq, nowMono) {
    if (!sub.snapshotted) return
    const cap = Math.max(limits.maxKeysPerConnection * 2, 64)
    if (sub.snapshotted.has(key)) sub.snapshotted.delete(key)
    else if (sub.snapshotted.size >= cap) sub.snapshotted.delete(sub.snapshotted.keys().next().value)
    sub.snapshotted.set(key, { seq, at: nowMono })
  }

  /**
   * Stores a verified packet in cache if newer than existing (checked against the high-water mark), promotes
   * established keys (updated to a newer sequence or actively subscribed) into the SLRU protected segment, clears
   * any negative 404 cache entry, and fans out to subscribers when newer.
   * Returns `{ status: 'newer' | 'same' | 'stale', seq }`.
   */
  function storeAndFanout (key, verified, nowMono = monotonicNow(), nowWall = wallNow()) {
    const existing = knownGuard(key)
    const cmp = comparePacketSeq(existing, verified, nowWall)
    if (cmp === 'stale') return { status: 'stale', seq: existing.seq }
    negativeCache.delete(key)
    const prevWrites = existing?.writes ?? 0
    const writes = cmp === 'newer' ? prevWrites + 1 : Math.max(1, prevWrites)
    const promote = writes >= 2 || keySubscribers.has(key)
    highWater.set(key, { seq: verified.seq, payloadHash: sha256(verified.payload), writes }, { promote })
    const entry = {
      payload: verified.payload,
      seq: verified.seq,
      writes,
      storedAt: nowMono,
      fetchedAt: nowMono,
    }
    cache.set(key, entry, { promote })
    if (cmp === 'newer') {
      fanoutUpdate(key, entry)
    }
    return { status: cmp, seq: verified.seq }
  }

  // cache entry -> { ws, sse }: the update frames of one cached record (see updateFrame).
  const entryFrames = new WeakMap()

  /**
   * The update frame of a cached record in the form one subscriber reads (`kind` 'ws' or 'sse'). It is built the
   * first time a subscriber of that form needs it, then reused for every other subscriber of the key, by the cached
   * snapshot and the live fan-out alike, so a reconnect burst does not encode the same record once per subscriber.
   * The frames hang off the cache entry object, which storeAndFanout replaces for every stored packet: a frame never
   * outlives its record nor carries an older one.
   */
  function updateFrame (key, entry, kind) {
    let frames = entryFrames.get(entry)
    if (!frames) {
      frames = { ws: null, sse: null }
      entryFrames.set(entry, frames)
    }
    if (frames[kind] === null) {
      const seq = entry.seq.toString()
      const packet = entry.payload.toString('base64')
      frames[kind] = kind === 'ws'
        ? JSON.stringify({ op: 'update', key, seq, packet })
        : `event: update\nid: ${seq}\ndata: ${JSON.stringify({ key, seq, packet })}\n\n`
    }
    return frames[kind]
  }

  function fanoutUpdate (key, entry) {
    const subs = keySubscribers.get(key)
    if (!subs || subs.size === 0) return
    const nowMono = monotonicNow()
    for (const sub of [...subs]) {
      // This frame carries the newest record, so a snapshot frame still queued for the key would only repeat it.
      sub.snapshot?.pending.delete(key)
      recordSnapshotted(sub, key, entry.seq, nowMono)
      sub.sendUpdate(updateFrame(key, entry, sub.kind))
      statsCounters.pushEventsSent++
    }
  }

  const inflightGets = new Map()

  function retainedFallback (key) {
    const retained = cache.peek(key)
    const guard = highWater.get(key)
    if (retained && (!guard || comparePacketSeq(guard, retained, wallNow()) !== 'stale')) {
      return { status: 'ok', payload: retained.payload, seq: retained.seq }
    }
    return null
  }

  function fetchFromUpstreams (key, { networkOnly = false } = {}) {
    if (breakers.length === 0) return Promise.resolve({ status: 'not_found' })
    const netKey = `net:${key}`
    // Apply retained-cache fallback per caller so a plain GET joining an in-flight NetworkOnly read
    // or background refresh still gets the retained accepted packet while NetworkOnly callers get 502/503.
    const resolveForCaller = promise => (networkOnly ? promise : promise.then(r => (r.stale ? retainedFallback(key) : null) ?? r))
    if (networkOnly) {
      const existing = inflightGets.get(netKey)
      if (existing) return existing
    } else {
      const existing = inflightGets.get(key) ?? inflightGets.get(netKey)
      if (existing) return resolveForCaller(existing)
    }
    const mapKey = networkOnly ? netKey : key
    const promise = fetchFromUpstreamsUncoalesced(key, { networkOnly }).finally(() => {
      if (inflightGets.get(mapKey) === promise) inflightGets.delete(mapKey)
    })
    inflightGets.set(mapKey, promise)
    return resolveForCaller(promise)
  }

  async function fetchFromUpstreamsUncoalesced (key, { networkOnly = false } = {}) {
    if (breakers.length === 0) return { status: 'not_found' }
    let saw404 = false
    let sawStale = false
    let invalidSeqHeader = null
    let hadUpstreamError = false
    let hadOverload = false
    let hadCircuitOpen = false
    let allOpen = true
    for (const b of breakers) {
      if (!breakerReady(b, monotonicNow())) { hadCircuitOpen = true; continue }
      const semResult = await upstreamSem.run(async () => {
        // Re-check circuit breaker after waiting in the queue so queued calls do not fire into a tripped upstream.
        if (!breakerClaim(b, monotonicNow())) return { kind: 'circuit_open' }
        statsCounters.upstreamFetches++
        try {
          let response = await fetchFn(upstreamKeyUrl(b, key, networkOnly), {
            method: 'GET',
            redirect: 'error',
            cache: 'no-store',
            signal: AbortSignal.timeout(limits.upstreamTimeoutMs),
          })
          // Older Pkarr relays reject ?policy=NetworkOnly with 400; retry plainly once.
          if (networkOnly && response.status === 400) {
            response.body?.cancel().catch(() => {})
            response = await fetchFn(upstreamKeyUrl(b, key, false), {
              method: 'GET',
              redirect: 'error',
              cache: 'no-store',
              signal: AbortSignal.timeout(limits.upstreamTimeoutMs),
            })
          }
          if (response.status === 404) {
            const inv = response.headers.get(INVALID_PACKET_SEQ_HEADER)
            response.body?.cancel().catch(() => {})
            breakerSuccess(b)
            return { kind: 'not_found', invalidSeq: inv && /^\d{1,19}$/.test(inv) ? inv : null }
          }
          if (response.status === 200) {
            const raw = await readBoundedResponse(response, RELAY_PAYLOAD_MAX_BYTES)
            if (!raw) {
              breakerFail(b, monotonicNow(), 'oversize')
              return { kind: 'error' }
            }
            const verified = verifyPkarrPacket(key, raw)
            if (!verified.ok) {
              breakerFail(b, monotonicNow(), 'invalid_upstream_packet')
              return { kind: 'error' }
            }
            breakerSuccess(b)
            return { kind: 'ok', verified }
          }
          if (!(response.status >= 400 && response.status < 500 && response.status !== 408 && response.status !== 429)) {
            breakerFail(b, monotonicNow(), await failureKind(`http_${response.status}`, response))
          } else {
            response.body?.cancel().catch(() => {})
          }
          return { kind: 'error' }
        } catch (error) {
          breakerFail(b, monotonicNow(), classifyFetchError(error))
          return { kind: 'error' }
        } finally {
          b.halfOpen = false
        }
      })
      if (semResult.queuedOut) {
        allOpen = false
        hadOverload = true
        refusals.refuse('upstream queue full')
        continue
      }
      const result = semResult.value
      if (result.kind === 'circuit_open') { hadCircuitOpen = true; continue }
      allOpen = false
      if (result.kind === 'ok') {
        const stored = storeAndFanout(key, result.verified)
        if (stored.status === 'stale') {
          // Never serve or cache an upstream packet older than the proxy's accepted high-water mark;
          // continue trying remaining upstreams for a fresh copy.
          sawStale = true
          continue
        }
        return { status: 'ok', payload: result.verified.payload, seq: result.verified.seq }
      }
      if (result.kind === 'not_found') {
        saw404 = true
        if (result.invalidSeq && !invalidSeqHeader) invalidSeqHeader = result.invalidSeq
      } else {
        hadUpstreamError = true
      }
    }
    if (sawStale) {
      // No upstream returned a packet at or above highWater. Return a marked refusal so
      // fetchFromUpstreams can apply retained-cache fallback per caller without leaking stale N-1 or caching 404.
      if (hadOverload && !hadUpstreamError) return { status: 'overloaded', stale: true }
      if (hadCircuitOpen && !hadUpstreamError) return { status: 'circuit_open', stale: true }
      return { status: 'upstream_error', stale: true }
    }
    if (saw404) {
      cache.delete(key)
      negativeCache.set(key, { fetchedAt: monotonicNow(), invalidSeq: invalidSeqHeader })
      return { status: 'not_found', invalidSeq: invalidSeqHeader }
    }
    if (hadOverload && !hadUpstreamError) return { status: 'overloaded' }
    if (allOpen) return { status: 'circuit_open' }
    return { status: hadUpstreamError ? 'upstream_error' : 'not_found' }
  }

  // key -> seqs of the PUTs being forwarded upstream now: a retry yields to a newer packet for the same key.
  const putsForwarding = new Map()

  /** Whether `key` has a packet newer than `verified`, held here or being forwarded (a retry of it would be stale). */
  function putSuperseded (key, verified) {
    const guard = knownGuard(key)
    if (guard && comparePacketSeq(guard, verified, wallNow()) === 'stale') return true
    return (putsForwarding.get(key) ?? []).some(seq => seq > verified.seq)
  }

  /**
   * Puts `verified` on every upstream. An upstream that answers 500 (a Pkarr relay's answer when no DHT node confirmed
   * the store) gets the same bytes once more after `upstreamPutRetryMs`, when `upstreamPutBudgetMs` (counted on
   * `putClock` from `startedAt`) still holds `upstreamPutRetryMinMs` after the wait. The retry is aborted where the budget
   * ends (or at `upstreamTimeoutMs`, if sooner), so the client hears within its own request timeout; the first PUT keeps
   * the whole `upstreamTimeoutMs`. No retry once another upstream took the packet, or a newer packet for the key came in
   * (then the answer is `stale`, as the upstream's own 409 would be). Other statuses are never retried.
   */
  async function forwardPutToUpstreams (key, verified, ifMatch = null, startedAt = putClock()) {
    if (breakers.length === 0) return { status: 'ok' }
    const payload = verified.payload
    let accepted = false
    let sawConflict = false
    let sawPreconditionFailed = false
    let sawPreconditionRequired = false
    let hadOverload = false
    let attempted = 0
    const headers = { 'Content-Type': 'application/octet-stream' }
    if (ifMatch && ifMatch.kind !== 'none') {
      headers['If-Match'] = ifMatch.header
    }
    // One PUT to upstream `b`, aborted after `timeoutMs`; true when it answered 500.
    const putOnce = async (b, timeoutMs = () => limits.upstreamTimeoutMs) => {
      if (!breakerReady(b, monotonicNow())) return false
      const semResult = await upstreamSem.run(async () => {
        // Taken after the wait for a slot: a retry gets what is left of the budget then.
        const ms = timeoutMs()
        if (ms <= 0) return false
        if (!breakerClaim(b, monotonicNow())) return false
        attempted++
        try {
          const response = await fetchFn(upstreamKeyUrl(b, key, false), {
            method: 'PUT',
            headers,
            body: payload,
            redirect: 'error',
            signal: timeoutSignal(ms),
          })
          if (response.status >= 200 && response.status < 300) {
            response.body?.cancel().catch(() => {})
            breakerSuccess(b)
            accepted = true
          } else if (response.status === 409) {
            response.body?.cancel().catch(() => {})
            breakerSuccess(b)
            sawConflict = true
          } else if (response.status === 412) {
            response.body?.cancel().catch(() => {})
            breakerSuccess(b)
            sawPreconditionFailed = true
          } else if (response.status === 428) {
            response.body?.cancel().catch(() => {})
            breakerSuccess(b)
            sawPreconditionRequired = true
          } else if (!(response.status >= 400 && response.status < 500 && response.status !== 408 && response.status !== 429)) {
            breakerFail(b, monotonicNow(), await failureKind(`put_http_${response.status}`, response))
            return response.status === 500
          } else {
            response.body?.cancel().catch(() => {})
          }
        } catch (error) {
          breakerFail(b, monotonicNow(), `put_${classifyFetchError(error)}`)
        } finally {
          b.halfOpen = false
        }
        return false
      })
      if (semResult.queuedOut) {
        hadOverload = true
        refusals.refuse('upstream queue full')
        return false
      }
      return semResult.value
    }
    // Budget left after waiting `wait` more; a retry runs only while it holds retryMinMs.
    const budgetLeft = (wait = 0) => limits.upstreamPutBudgetMs - (putClock() - startedAt) - wait
    const retryMinMs = Math.min(limits.upstreamPutRetryMinMs, limits.upstreamTimeoutMs)
    const retryFits = wait => limits.upstreamPutRetryMs > 0 && budgetLeft(wait) >= retryMinMs
    const retryTimeoutMs = () => Math.min(limits.upstreamTimeoutMs, budgetLeft())
    const forwarding = putsForwarding.get(key) ?? []
    forwarding.push(verified.seq)
    putsForwarding.set(key, forwarding)
    try {
      await Promise.all(breakers.map(async b => {
        if (!await putOnce(b)) return
        if (accepted || !retryFits(limits.upstreamPutRetryMs)) return
        await sleepFn(limits.upstreamPutRetryMs)
        if (stopping || accepted || !retryFits(0)) return
        if (putSuperseded(key, verified)) {
          sawConflict = true
          return
        }
        await putOnce(b, retryTimeoutMs)
      }))
    } finally {
      forwarding.splice(forwarding.indexOf(verified.seq), 1)
      if (forwarding.length === 0) putsForwarding.delete(key)
    }
    if (accepted) return { status: 'ok' }
    if (sawConflict) return { status: 'stale' }
    if (sawPreconditionFailed) return { status: 'precondition_failed' }
    if (sawPreconditionRequired) return { status: 'precondition_required' }
    if (hadOverload && attempted === 0) return { status: 'overloaded' }
    if (attempted === 0) return { status: 'circuit_open' }
    return { status: 'upstream_error' }
  }

  function resolveLocal (key, { networkOnly = false } = {}) {
    const now = monotonicNow()
    // In standalone mode (no upstreams), the local store is authoritative, so NetworkOnly reads from it too.
    if (!networkOnly || breakers.length === 0) {
      const hit = cache.get(key, now)
      if (hit) {
        statsCounters.cacheHits++
        return { status: 'ok', payload: hit.payload, seq: hit.seq, cached: true }
      }
      if (!networkOnly) {
        const neg = negativeCache.get(key, now)
        if (neg) {
          statsCounters.cacheHits++
          return { status: 'not_found', invalidSeq: neg.invalidSeq, cached: true }
        }
      }
    }
    if (breakers.length === 0) return { status: 'not_found', cached: false }
    return null
  }

  // --- Subscriber lifecycle & isolation ---

  function clearUnsubscribedIdleTimer (sub) {
    if (sub.idleTimer) {
      clearTimeout(sub.idleTimer)
      sub.idleTimer = null
    }
  }

  function armUnsubscribedIdleTimer (sub) {
    clearUnsubscribedIdleTimer(sub)
    if (sub.kind !== 'ws' || !subscribers.has(sub) || limits.unsubscribedIdleMs <= 0 || sub.keys.size > 0) return
    sub.idleTimer = setTimeout(() => {
      sub.idleTimer = null
      if (!subscribers.has(sub) || sub.keys.size > 0) return
      refusals.refuse('unsubscribed idle')
      unregisterSubscriber(sub)
      if (sub.ws.readyState === 1) sub.ws.close(1000, 'Idle without subscriptions')
      else sub.ws.terminate()
    }, limits.unsubscribedIdleMs)
    sub.idleTimer.unref?.()
  }

  function registerSubscriber (sub) {
    subscribers.add(sub)
    let held = subscribersByIp.get(sub.ip)
    if (!held) { held = new Set(); subscribersByIp.set(sub.ip, held) }
    held.add(sub)
  }

  function unregisterSubscriber (sub) {
    clearUnsubscribedIdleTimer(sub)
    if (!subscribers.delete(sub)) return
    stopSnapshot(sub)
    const held = subscribersByIp.get(sub.ip)
    if (held) {
      held.delete(sub)
      if (held.size === 0) subscribersByIp.delete(sub.ip)
    }

    let removed = 0
    for (const key of sub.keys) {
      const set = keySubscribers.get(key)
      if (set) {
        set.delete(sub)
        if (set.size === 0) keySubscribers.delete(key)
      }
      removed++
    }
    sub.keys.clear()
    if (removed > 0) {
      const prevKeys = keysByIp.get(sub.ip) ?? 0
      if (prevKeys <= removed) keysByIp.delete(sub.ip)
      else keysByIp.set(sub.ip, prevKeys - removed)
    }
  }

  function addSubscriberKeys (sub, rawKeys) {
    if (!Array.isArray(rawKeys)) return { ok: false, code: 'invalid_request', error: 'keys must be an array' }
    // Run cheap z32 spelling and key-count caps before any Ed25519 curve math.
    const uniqueNew = []
    const seen = new Set()
    for (const k of rawKeys) {
      if (!isValidZ32Spelling(k)) return { ok: false, code: 'invalid_key', error: 'Invalid public key' }
      if (!sub.keys.has(k) && !seen.has(k)) {
        seen.add(k)
        uniqueNew.push(k)
      }
    }
    if (sub.keys.size + uniqueNew.length > limits.maxKeysPerConnection) {
      refusals.refuse('subscribe keys per connection', `(${limits.maxKeysPerConnection} keys per connection)`)
      return { ok: false, code: 'max_keys_per_connection', error: `At most ${limits.maxKeysPerConnection} keys per connection` }
    }
    const ipTotal = keysByIp.get(sub.ip) ?? 0
    if (ipTotal + uniqueNew.length > limits.maxKeysPerIp) {
      refusals.refuse('subscribe keys per IP', `(${limits.maxKeysPerIp} keys per address)`)
      return { ok: false, code: 'max_keys_per_ip', error: `At most ${limits.maxKeysPerIp} keys per address` }
    }
    if (uniqueNew.length > 0) {
      const curve = validateKeysOnCurve(sub.ip, uniqueNew, monotonicNow())
      if (!curve.ok) {
        if (curve.code === 'busy') {
          refusals.refuse('key check total', `(${limits.keyChecksPerMinute} uncached key checks a minute over all addresses)`)
          return { ok: false, code: 'rate_limited', error: 'Too many uncached keys on this relay', retryAfterSec: curve.retryAfterSec }
        }
        if (curve.code === 'rate_limited') {
          refusals.refuse('key check rate', `(${limits.keyChecksPerMinutePerIp} uncached key checks a minute from one address)`)
          return { ok: false, code: 'rate_limited', error: 'Too many uncached keys', retryAfterSec: curve.retryAfterSec }
        }
        return { ok: false, code: 'invalid_key', error: 'Invalid public key' }
      }
    }
    for (const key of uniqueNew) {
      sub.keys.add(key)
      let set = keySubscribers.get(key)
      if (!set) { set = new Set(); keySubscribers.set(key, set) }
      set.add(sub)
      cache.promote(key)
      highWater.promote(key)
    }
    if (uniqueNew.length > 0) keysByIp.set(sub.ip, ipTotal + uniqueNew.length)
    if (sub.keys.size > 0) clearUnsubscribedIdleTimer(sub)
    return { ok: true, added: uniqueNew }
  }

  function removeSubscriberKeys (sub, rawKeys) {
    if (!Array.isArray(rawKeys)) return { ok: false, code: 'invalid_request', error: 'keys must be an array' }
    const removed = []
    for (const k of rawKeys) {
      if (typeof k !== 'string') continue
      if (sub.keys.delete(k)) {
        removed.push(k)
        sub.snapshot?.pending.delete(k)
        const set = keySubscribers.get(k)
        if (set) {
          set.delete(sub)
          if (set.size === 0) keySubscribers.delete(k)
        }
      }
    }
    if (removed.length > 0) {
      const prevKeys = keysByIp.get(sub.ip) ?? 0
      if (prevKeys <= removed.length) keysByIp.delete(sub.ip)
      else keysByIp.set(sub.ip, prevKeys - removed.length)
    }
    if (sub.keys.size === 0) armUnsubscribedIdleTimer(sub)
    return { ok: true, removed }
  }

  /**
   * Sends the cached records of newly subscribed keys with backpressure. All of them at once (up to
   * maxKeysPerConnection frames of about 1.6 KB) would overrun `wsQueuedBytes` before the client read a byte, and
   * the live slow-consumer check would drop it on every reconnect. Frames go out while the connection's outbound
   * buffer is under the snapshot high-water mark; then the loop waits until the client has read what it was sent.
   * Each record is read from the cache when its frame is written, and a live update for a queued key takes the key out
   * of the queue (fanoutUpdate), so no snapshot frame follows a newer update for its key and no key is sent twice.
   * A snapshot that waits a whole ping interval with nothing read drops the subscriber (snapshotStalled).
   */
  function sendCachedSnapshot (sub, keys) {
    if (keys.length === 0) return
    sub.snapshot ??= { pending: new Set(), running: false, unflushed: 0, flushes: 0, wake: null, paceTimer: null, pacing: false, stallMark: -1 }
    for (const key of keys) sub.snapshot.pending.add(key)
    if (!sub.snapshot.running) void writeSnapshot(sub, sub.snapshot)
  }

  async function writeSnapshot (sub, snap) {
    snap.running = true
    const highWaterBytes = Math.min(SNAPSHOT_HIGH_WATER_BYTES, Math.max(1, Math.floor(limits.wsQueuedBytes / 2)))
    const flushed = () => {
      snap.unflushed--
      snap.flushes++
      if (snap.unflushed === 0 && !snap.pacing) snap.wake?.()
    }
    try {
      while (snap.pending.size > 0 && subscribers.has(sub) && sub.open()) {
        if (snap.unflushed > 0 && sub.buffered() >= highWaterBytes) {
          await new Promise(resolve => { snap.wake = resolve })
          snap.wake = null
          continue
        }
        const [key] = snap.pending
        if (!sub.keys.has(key)) { snap.pending.delete(key); continue }
        const nowMono = monotonicNow()
        const hit = cache.get(key, nowMono)
        if (!hit) { snap.pending.delete(key); continue }
        // Skip resending an unchanged cached snapshot for a key already sent recently on this connection.
        if (limits.snapshotCooldownMs > 0 && sub.snapshotted) {
          const prev = sub.snapshotted.get(key)
          if (prev && prev.seq === hit.seq && nowMono - prev.at < limits.snapshotCooldownMs) {
            snap.pending.delete(key)
            continue
          }
        }
        const frame = updateFrame(key, hit, sub.kind)
        const outBytes = Buffer.byteLength(frame, 'utf8')
        const spend = egressBuckets.spend(sub.ip, outBytes, nowMono)
        if (!spend.ok) {
          // Pace on the per-IP byte bucket instead of dropping pending keys or emitting unsolicited errors.
          snap.pacing = true
          await new Promise(resolve => {
            snap.wake = resolve
            snap.paceTimer = setTimeout(() => {
              snap.paceTimer = null
              resolve()
            }, spend.retryAfterMs)
            snap.paceTimer.unref?.()
          })
          if (snap.paceTimer) { clearTimeout(snap.paceTimer); snap.paceTimer = null }
          snap.pacing = false
          snap.wake = null
          continue
        }
        snap.pending.delete(key)
        recordSnapshotted(sub, key, hit.seq, nowMono)
        snap.unflushed++
        sub.write(frame, flushed)
        statsCounters.pushEventsSent++
      }
    } finally {
      if (snap.paceTimer) { clearTimeout(snap.paceTimer); snap.paceTimer = null }
      snap.pacing = false
      snap.running = false
      snap.wake = null
    }
  }

  function stopSnapshot (sub) {
    if (!sub.snapshot) return
    sub.snapshot.pending.clear()
    if (sub.snapshot.paceTimer) {
      clearTimeout(sub.snapshot.paceTimer)
      sub.snapshot.paceTimer = null
    }
    sub.snapshot.pacing = false
    sub.snapshot.wake?.()
  }

  /** True once a snapshot has waited on the client across a whole ping interval with no frame read meanwhile. */
  function snapshotStalled (sub) {
    const snap = sub.snapshot
    if (!snap) return false
    if (!snap.wake || snap.pacing) {
      snap.stallMark = -1
      return false
    }
    if (snap.stallMark === snap.flushes) return true
    snap.stallMark = snap.flushes
    return false
  }

  /**
   * Finds a subscriber to evict when total connections reach `maxConnections`: an incoming address holding fewer
   * connections than the heaviest holder (`most.size > own + 1`) gets a fair share by evicting the oldest unsubscribed
   * socket (or oldest socket overall) of the heaviest holder.
   */
  function findRoomVictim (ip) {
    const own = subscribersByIp.get(ip)?.size ?? 0
    let most = null
    for (const held of subscribersByIp.values()) {
      if (!most || held.size > most.size) most = held
    }
    if (!most || most.size <= own + 1) return null
    for (const sub of most) {
      if (sub.keys.size === 0) return sub
    }
    return most.values().next().value ?? null
  }

  function makeRoom (ip, now) {
    if (now - (madeRoom.get(ip) ?? -Infinity) < ROOM_MS) return null
    if (!findRoomVictim(ip)) return null
    return () => {
      if (subscribers.size < limits.maxConnections) return true
      const victim = findRoomVictim(ip)
      if (!victim) return false
      if (madeRoom.size >= limits.trackedIps && !madeRoom.has(ip)) {
        madeRoom.delete(madeRoom.keys().next().value)
      }
      madeRoom.set(ip, monotonicNow())
      victim.evict()
      return true
    }
  }

  function checkConnectionLimits (ip, now) {
    if (stopping) return { blocked: { status: 503, why: 'stopping', error: 'Relay is stopping' }, room: null }
    const connRate = connectCounts.take(ip, now)
    if (!connRate.ok) {
      return {
        blocked: {
          status: 429,
          why: 'connect rate',
          detail: `(${limits.connectsPerMinutePerIp} connects a minute from one address)`,
          error: 'Too many connections',
          headers: { 'Retry-After': String(connRate.retryAfterSec) },
        },
        room: null,
      }
    }
    if ((subscribersByIp.get(ip)?.size ?? 0) >= limits.maxConnectionsPerIp) {
      return {
        blocked: {
          status: 429,
          why: 'connections per IP',
          detail: `(${limits.maxConnectionsPerIp} connections from one address)`,
          error: 'Too many concurrent connections',
        },
        room: null,
      }
    }
    let room = null
    if (subscribers.size >= limits.maxConnections) {
      room = makeRoom(ip, now)
      if (!room) {
        return { blocked: { status: 503, why: 'max connections', error: 'Relay at connection capacity' }, room: null }
      }
    }
    return { blocked: null, room }
  }

  // --- HTTP & WebSocket Server ---

  const capabilities = Object.freeze({
    batchGet: true,
    batchPut: true,
    pushWs: true,
    pushSse: true,
    maxBatchKeys: limits.maxBatchKeys,
    maxSubscribeKeys: limits.maxKeysPerConnection,
  })

  const wss = new WebSocketServer({ noServer: true, maxPayload: limits.wsMaxPayloadBytes, maxFragments: limits.wsMaxFragments })

  const server = createServer(
    {
      requestTimeout: limits.requestMs,
      headersTimeout: limits.requestMs,
      connectionsCheckingInterval: Math.min(1000, limits.requestMs),
    },
    (req, res) => {
      void handleHttp(req, res)
    },
  )
  awaitFirstRequest(server, limits.requestMs, !proxies && !cloudflare)

  function writeJson (res, status, value, extraHeaders = {}) {
    if (res.writableEnded || res.destroyed) return
    res.writeHead(status, {
      ...SECURITY_HEADERS,
      'Cache-Control': 'no-store',
      'Content-Type': 'application/json',
      ...extraHeaders,
    })
    res.end(JSON.stringify(value))
  }

  async function handleHttp (req, res) {
    const cors = corsHeadersFor(req)
    const answerJson = (status, value, extra = {}) => writeJson(res, status, value, { ...cors, ...extra })
    const refuse = (why, status, value, detail, extra = {}) => {
      refusals.refuse(why, detail)
      answerJson(status, value, extra)
    }

    let url
    try {
      url = new URL(req.url ?? '/', 'http://relay')
    } catch {
      return refuse('bad url', 400, { error: 'Bad URL' })
    }
    const pathname = url.pathname

    // Health check: no counts, no rate limit, works with GET/HEAD and query string.
    if ((req.method === 'GET' || req.method === 'HEAD') && pathname === '/healthz') {
      const status = stopping ? 503 : 200
      res.writeHead(status, {
        ...SECURITY_HEADERS,
        'Content-Type': 'application/json',
        'Cache-Control': 'no-store',
      })
      res.end(JSON.stringify(stopping ? { ok: false } : { ok: true, capabilities }))
      return
    }

    if (req.method === 'OPTIONS') {
      res.writeHead(204, { ...SECURITY_HEADERS, ...cors })
      res.end()
      return
    }

    if (stopping) {
      return refuse('stopping', 503, { error: 'Relay is stopping' })
    }

    if (originRefused(req)) {
      return refuse('origin', 403, { error: 'Origin not allowed' }, originShown(req.headers.origin))
    }

    // Root info endpoint (human/operator check).
    if ((req.method === 'GET' || req.method === 'HEAD') && pathname === '/') {
      return answerJson(200, { service: 'ghostly-pkarr-relay', capabilities })
    }

    if (!['GET', 'PUT', 'POST', 'HEAD'].includes(req.method ?? '')) {
      return refuse('method', 405, { error: 'Method not allowed' }, undefined, { Allow: 'GET, PUT, POST, OPTIONS, HEAD' })
    }

    const ip = resolveIp(req)
    const now = monotonicNow()

    // SSE Push endpoint: GET /subscribe?keys=...
    if (req.method === 'GET' && pathname === '/subscribe') {
      return handleSseSubscribe(req, res, url, ip, cors, refuse)
    }

    // Per-IP request rate limit for all HTTP API endpoints.
    const rate = reqCounts.take(ip, now)
    if (!rate.ok) {
      maybeHintNearby(req)
      return refuse(
        'rate',
        429,
        { error: 'Too many requests' },
        `(${limits.requestsPerMinute} requests a minute from one address)`,
        { 'Retry-After': String(rate.retryAfterSec) },
      )
    }

    // Batch GET: GET /batch?keys=... or POST /batch
    if (pathname === '/batch' && (req.method === 'GET' || req.method === 'POST')) {
      return handleBatchGet(req, res, url, ip, answerJson, refuse)
    }

    // Batch PUT: PUT /batch
    if (pathname === '/batch' && req.method === 'PUT') {
      return handleBatchPut(req, res, ip, answerJson, refuse)
    }

    // Legacy single-key endpoints: GET /:z32 and PUT /:z32
    const segments = pathname.split('/').filter(Boolean)
    if (segments.length === 1) {
      const key = segments[0]
      if (req.method === 'GET' || req.method === 'HEAD') {
        return handleSingleGet(req, res, url, key, ip, cors, answerJson, refuse)
      }
      if (req.method === 'PUT') {
        return handleSinglePut(req, res, key, ip, answerJson, refuse)
      }
      return refuse('method', 405, { error: 'Method not allowed' }, undefined, { Allow: 'GET, PUT, OPTIONS, HEAD' })
    }

    return refuse('not found', 404, { error: 'Not found' })
  }

  async function handleSingleGet (req, res, url, key, ip, cors, answerJson, refuse) {
    if (!isValidZ32Spelling(key)) return refuse('invalid key', 400, { error: 'Invalid public key' })
    const nowGet = monotonicNow()
    const budget = byteBuckets.spend(ip, FRAME_COST_BYTES, nowGet)
    if (!budget.ok) {
      return refuse('byte rate', 429, { error: 'Bandwidth limit exceeded' }, undefined, { 'Retry-After': String(budget.retryAfterSec) })
    }
    const curve = validateKeysOnCurve(ip, [key], nowGet)
    if (!curve.ok) {
      if (curve.code !== 'invalid_key') return refuseKeyChecks(refuse, curve)
      return refuse('invalid key', 400, { error: 'Invalid public key' })
    }
    statsCounters.gets++
    const networkOnly = url.searchParams.get('policy') === 'NetworkOnly'
    let result = resolveLocal(key, { networkOnly })
    if (!result) {
      const upRate = upstreamCounts.take(ip, monotonicNow())
      if (!upRate.ok) {
        return refuse(
          'upstream rate',
          429,
          { error: 'Too many upstream lookups' },
          `(${limits.upstreamFetchesPerMinutePerIp} upstream fetches a minute from one address)`,
          { 'Retry-After': String(upRate.retryAfterSec) },
        )
      }
      result = await fetchFromUpstreams(key, { networkOnly })
    }
    if (res.writableEnded || res.destroyed) return
    if (result.status === 'ok') {
      if (req.method !== 'HEAD') {
        const outBudget = egressBuckets.spend(ip, result.payload.length, monotonicNow())
        if (!outBudget.ok) {
          return refuse('byte rate', 429, { error: 'Bandwidth limit exceeded' }, undefined, { 'Retry-After': String(outBudget.retryAfterSec) })
        }
      }
      res.writeHead(200, {
        ...SECURITY_HEADERS,
        ...cors,
        'Content-Type': 'application/octet-stream',
        'Content-Length': String(result.payload.length),
        'Cache-Control': 'no-store',
      })
      res.end(req.method === 'HEAD' ? undefined : result.payload)
      return
    }
    if (result.status === 'not_found') {
      const extra = result.invalidSeq ? { [INVALID_PACKET_SEQ_HEADER]: result.invalidSeq } : {}
      return answerJson(404, { error: 'Not found' }, extra)
    }
    if (result.status === 'overloaded') {
      return answerJson(503, { error: 'Upstream queue overloaded' }, { 'Retry-After': '1' })
    }
    if (result.status === 'circuit_open') {
      return answerJson(503, { error: 'Upstream relay circuit open' })
    }
    return answerJson(502, { error: 'Upstream relay unavailable' })
  }

  async function handleSinglePut (req, res, key, ip, answerJson, refuse) {
    if (!isValidZ32Spelling(key)) return refuse('invalid key', 400, { error: 'Invalid public key' })
    const ifMatch = parseIfMatchHeader(req.headers['if-match'])
    if (!ifMatch.ok) return refuse('invalid if-match', 400, { error: ifMatch.error })
    const read = await readRequestBody(req, RELAY_PAYLOAD_MAX_BYTES)
    if (!read.ok) {
      if (read.reason === 'size') return refuse('size', 413, { error: 'Packet too large' })
      return
    }
    const nowPutBudget = monotonicNow()
    const startedAt = putClock()
    const budget = byteBuckets.spend(ip, read.body.length, nowPutBudget)
    if (!budget.ok) {
      return refuse('byte rate', 429, { error: 'Bandwidth limit exceeded' }, undefined, { 'Retry-After': String(budget.retryAfterSec) })
    }
    const curve = validateKeysOnCurve(ip, [key], nowPutBudget)
    if (!curve.ok) {
      if (curve.code !== 'invalid_key') return refuseKeyChecks(refuse, curve)
      return refuse('invalid key', 400, { error: 'Invalid public key' })
    }
    statsCounters.puts++
    const verified = verifyPkarrPacket(key, read.body)
    if (!verified.ok) {
      const status = verified.code === 'packet_too_large' ? 413 : 400
      return refuse(verified.code, status, { error: verified.error })
    }
    const existing = knownGuard(key)
    // In standalone mode (no upstreams), enforce If-Match locally against the currently held record.
    if (breakers.length === 0 && !checkIfMatch(ifMatch, cache.peek(key))) {
      return refuse('precondition', 412, { error: 'Precondition failed' })
    }
    const cmp = comparePacketSeq(existing, verified, wallNow())
    if (cmp === 'stale') {
      return refuse('stale', 409, { error: 'Stale packet' })
    }
    const nowPut = monotonicNow()
    if (!highWater.has(key)) {
      const newRate = newKeyCounts.take(ip, nowPut)
      if (!newRate.ok) {
        return refuse(
          'new key rate',
          429,
          { error: 'Too many new keys' },
          `(${limits.newKeysPerMinutePerIp} new keys a minute from one address)`,
          { 'Retry-After': String(newRate.retryAfterSec) },
        )
      }
    }
    if (breakers.length > 0) {
      const upRate = upstreamCounts.take(ip, monotonicNow())
      if (!upRate.ok) {
        return refuse(
          'upstream rate',
          429,
          { error: 'Too many upstream writes' },
          `(${limits.upstreamFetchesPerMinutePerIp} upstream operations a minute from one address)`,
          { 'Retry-After': String(upRate.retryAfterSec) },
        )
      }
    }
    const upstream = await forwardPutToUpstreams(key, verified, ifMatch, startedAt)
    if (upstream.status === 'stale') {
      return refuse('stale', 409, { error: 'Stale packet' })
    }
    if (upstream.status === 'precondition_failed') {
      return refuse('precondition', 412, { error: 'Precondition failed' })
    }
    if (upstream.status === 'precondition_required') {
      return refuse('precondition required', 428, { error: 'Precondition required' })
    }
    if (upstream.status === 'overloaded') {
      return answerJson(503, { error: 'Upstream queue overloaded' }, { 'Retry-After': '1' })
    }
    if (upstream.status === 'circuit_open') {
      return answerJson(503, { error: 'Upstream relay circuit open' })
    }
    if (upstream.status === 'upstream_error') {
      return answerJson(502, { error: 'Upstream relay unavailable' })
    }
    storeAndFanout(key, verified)
    res.writeHead(204, { ...SECURITY_HEADERS, ...corsHeadersFor(req), 'Cache-Control': 'no-store' })
    res.end()
  }

  async function handleBatchGet (req, res, url, ip, answerJson, refuse) {
    let rawKeys
    let networkOnly = url.searchParams.get('policy') === 'NetworkOnly'
    if (req.method === 'GET') {
      const param = url.searchParams.get('keys') ?? ''
      rawKeys = param.split(',').map(k => k.trim()).filter(Boolean)
      const budget = byteBuckets.spend(ip, Math.max(FRAME_COST_BYTES, param.length), monotonicNow())
      if (!budget.ok) {
        return refuse('byte rate', 429, { error: 'Bandwidth limit exceeded' }, undefined, { 'Retry-After': String(budget.retryAfterSec) })
      }
    } else {
      const read = await readRequestBody(req, limits.maxBatchBodyBytes)
      if (!read.ok) {
        if (read.reason === 'size') return refuse('size', 413, { error: 'Request too large' })
        return
      }
      const budget = byteBuckets.spend(ip, read.body.length, monotonicNow())
      if (!budget.ok) {
        return refuse('byte rate', 429, { error: 'Bandwidth limit exceeded' }, undefined, { 'Retry-After': String(budget.retryAfterSec) })
      }
      let parsed
      try { parsed = JSON.parse(read.body.toString('utf8')) } catch {
        return refuse('not json', 400, { error: 'Invalid JSON' })
      }
      if (!parsed || typeof parsed !== 'object' || !Array.isArray(parsed.keys)) {
        return refuse('bad batch', 400, { error: 'Expected JSON object with keys array' })
      }
      rawKeys = parsed.keys
      if (parsed.policy === 'NetworkOnly') networkOnly = true
    }

    if (rawKeys.length === 0 || rawKeys.length > limits.maxBatchKeys) {
      return refuse('batch size', 400, { error: `Batch size must be between 1 and ${limits.maxBatchKeys}` })
    }
    const keys = []
    const seen = new Set()
    for (const k of rawKeys) {
      if (!isValidZ32Spelling(k)) return refuse('invalid key', 400, { error: 'Invalid public key' })
      if (!seen.has(k)) { seen.add(k); keys.push(k) }
    }
    const curve = validateKeysOnCurve(ip, keys, monotonicNow())
    if (!curve.ok) {
      if (curve.code !== 'invalid_key') return refuseKeyChecks(refuse, curve)
      return refuse('invalid key', 400, { error: 'Invalid public key' })
    }

    statsCounters.batchGets++
    const packets = Object.create(null)
    const errors = Object.create(null)
    let resolvedCount = 0
    let errorCount = 0
    let circuitOpenCount = 0
    let overloadedCount = 0
    const misses = []

    // Serve positive and negative cache hits locally with zero upstream budget charge.
    for (const key of keys) {
      const local = resolveLocal(key, { networkOnly })
      if (local) {
        resolvedCount++
        packets[key] = local.status === 'ok' ? local.payload.toString('base64') : null
      } else {
        misses.push(key)
      }
    }

    // Charge per missed key against the IP's upstream fetch budget before starting fan-out.
    if (misses.length > 0) {
      const upRate = upstreamCounts.takeMany(ip, misses.length, monotonicNow())
      if (!upRate.ok) {
        return refuse(
          'upstream rate',
          429,
          { error: 'Too many upstream lookups' },
          `(${limits.upstreamFetchesPerMinutePerIp} upstream fetches a minute from one address)`,
          { 'Retry-After': String(upRate.retryAfterSec) },
        )
      }
      // Pull missed keys through a per-request worker pool bounded by `upstreamConcurrency` so one
      // 64-key batch never monopolizes the global `upstreamQueueMax` queue ahead of other clients.
      let cursor = 0
      const workers = Math.min(limits.upstreamConcurrency, misses.length)
      await Promise.all(Array.from({ length: workers }, async () => {
        while (!stopping && !res.destroyed && !res.writableEnded) {
          const idx = cursor++
          if (idx >= misses.length) break
          const key = misses[idx]
          // Re-check local cache in case a sibling request populated it while this batch waited.
          const cached = resolveLocal(key, { networkOnly })
          if (cached) {
            resolvedCount++
            packets[key] = cached.status === 'ok' ? cached.payload.toString('base64') : null
            continue
          }
          const r = await fetchFromUpstreams(key, { networkOnly })
          if (r.status === 'ok') {
            resolvedCount++
            packets[key] = r.payload.toString('base64')
          } else if (r.status === 'not_found') {
            resolvedCount++
            packets[key] = null
          } else if (r.status === 'overloaded') {
            errorCount++
            overloadedCount++
            errors[key] = 'upstream_overloaded'
          } else if (r.status === 'circuit_open') {
            errorCount++
            circuitOpenCount++
            errors[key] = 'upstream_circuit_open'
          } else {
            errorCount++
            errors[key] = 'upstream_unavailable'
          }
        }
      }))
    }

    if (res.writableEnded || res.destroyed) return
    // If shutdown interrupted the worker pool, mark every unfilled miss as unavailable
    // instead of omitting it (which clients read as missing).
    for (const key of misses) {
      if (!(key in packets) && !(key in errors)) {
        errorCount++
        errors[key] = 'upstream_unavailable'
      }
    }
    if (resolvedCount === 0 && errorCount > 0) {
      if (overloadedCount > 0 && overloadedCount + circuitOpenCount === errorCount) {
        return answerJson(503, { error: 'Upstream queue overloaded' }, { 'Retry-After': '1' })
      }
      if (circuitOpenCount === errorCount) {
        return answerJson(503, { error: 'Upstream relay circuit open' })
      }
      return answerJson(502, { error: 'Upstream relay unavailable' })
    }
    const payloadStr = JSON.stringify(errorCount > 0 ? { packets, errors } : { packets })
    const outBudget = egressBuckets.spend(ip, Buffer.byteLength(payloadStr, 'utf8'), monotonicNow())
    if (!outBudget.ok) {
      return refuse('byte rate', 429, { error: 'Bandwidth limit exceeded' }, undefined, { 'Retry-After': String(outBudget.retryAfterSec) })
    }
    if (res.writableEnded || res.destroyed) return
    res.writeHead(200, {
      ...SECURITY_HEADERS,
      ...corsHeadersFor(req),
      'Cache-Control': 'no-store',
      'Content-Type': 'application/json',
    })
    res.end(payloadStr)
  }

  async function handleBatchPut (req, res, ip, answerJson, refuse) {
    const read = await readRequestBody(req, limits.maxBatchBodyBytes)
    if (!read.ok) {
      if (read.reason === 'size') return refuse('size', 413, { error: 'Request too large' })
      return
    }
    const startedAt = putClock()
    const budget = byteBuckets.spend(ip, read.body.length, monotonicNow())
    if (!budget.ok) {
      return refuse('byte rate', 429, { error: 'Bandwidth limit exceeded' }, undefined, { 'Retry-After': String(budget.retryAfterSec) })
    }
    let parsed
    try { parsed = JSON.parse(read.body.toString('utf8')) } catch {
      return refuse('not json', 400, { error: 'Invalid JSON' })
    }
    if (!parsed || typeof parsed !== 'object' || !parsed.packets || typeof parsed.packets !== 'object' || Array.isArray(parsed.packets)) {
      return refuse('bad batch', 400, { error: 'Expected JSON object with packets map' })
    }
    if (parsed.conditions !== undefined && (!parsed.conditions || typeof parsed.conditions !== 'object' || Array.isArray(parsed.conditions))) {
      return refuse('bad batch', 400, { error: 'Expected conditions to be an object map' })
    }
    const conditions = parsed.conditions ?? null
    const entries = Object.entries(parsed.packets)
    if (entries.length === 0 || entries.length > limits.maxBatchKeys) {
      return refuse('batch size', 400, { error: `Batch size must be between 1 and ${limits.maxBatchKeys}` })
    }

    statsCounters.batchPuts++
    const results = Object.create(null)
    const candidates = []
    for (const [key, encoded] of entries) {
      if (!isValidZ32Spelling(key)) {
        results[key] = { status: 'invalid_key', error: 'Invalid public key' }
        continue
      }
      const rawCond = conditions && Object.prototype.hasOwnProperty.call(conditions, key) ? conditions[key] : undefined
      const ifMatch = parseIfMatchHeader(rawCond)
      if (!ifMatch.ok) {
        results[key] = { status: 'invalid_condition', error: ifMatch.error }
        continue
      }
      const bytes = decodeBase64Any(encoded)
      if (!bytes) {
        results[key] = { status: 'invalid_packet', error: 'Invalid base64 packet' }
        continue
      }
      if (bytes.length < RELAY_PAYLOAD_MIN_BYTES) {
        results[key] = { status: 'packet_too_short', error: 'Packet too short' }
        continue
      }
      if (bytes.length > RELAY_PAYLOAD_MAX_BYTES) {
        results[key] = { status: 'packet_too_large', error: 'Packet too large' }
        continue
      }
      candidates.push({ key, bytes, ifMatch })
    }

    const nowPut = monotonicNow()
    const uncachedKeys = []
    for (const { key } of candidates) {
      if (highWater.has(key) || cache.has(key)) continue
      if (validKeys.get(key, nowPut)) {
        validKeys.promote(key)
        continue
      }
      uncachedKeys.push(key)
    }
    if (uncachedKeys.length > 0) {
      const curveRate = takeKeyChecks(ip, uncachedKeys.length, nowPut)
      if (!curveRate.ok) return refuseKeyChecks(refuse, curveRate)
    }

    const validEntries = []
    for (const { key, bytes, ifMatch } of candidates) {
      const cachedValid = highWater.has(key) || cache.has(key) || validKeys.has(key)
      if (!cachedValid) {
        const pubBytes = decodeZ32PublicKey(key)
        statsCounters.curveChecks++
        if (!pubBytes || !isCanonicalNonSmallOrderEd25519Key(pubBytes)) {
          results[key] = { status: 'invalid_key', error: 'Invalid public key' }
          continue
        }
        validKeys.set(key, true)
      }
      const verified = verifyPkarrPacket(key, bytes)
      if (!verified.ok) {
        results[key] = { status: verified.code, error: verified.error }
        continue
      }
      const existing = knownGuard(key)
      if (breakers.length === 0 && !checkIfMatch(ifMatch, cache.peek(key))) {
        results[key] = { status: 'precondition_failed' }
        continue
      }
      const cmp = comparePacketSeq(existing, verified, wallNow())
      if (cmp === 'stale') {
        results[key] = { status: 'stale' }
        continue
      }
      validEntries.push({ key, verified, ifMatch })
    }

    const unseenCandidates = validEntries.filter(({ key }) => !highWater.has(key))
    if (unseenCandidates.length > 0) {
      const newRate = newKeyCounts.takeMany(ip, unseenCandidates.length, nowPut)
      if (!newRate.ok) {
        return refuse(
          'new key rate',
          429,
          { error: 'Too many new keys' },
          `(${limits.newKeysPerMinutePerIp} new keys a minute from one address)`,
          { 'Retry-After': String(newRate.retryAfterSec) },
        )
      }
    }

    if (breakers.length > 0 && validEntries.length > 0) {
      const upRate = upstreamCounts.takeMany(ip, validEntries.length, monotonicNow())
      if (!upRate.ok) {
        return refuse(
          'upstream rate',
          429,
          { error: 'Too many upstream writes' },
          `(${limits.upstreamFetchesPerMinutePerIp} upstream operations a minute from one address)`,
          { 'Retry-After': String(upRate.retryAfterSec) },
        )
      }
    }

    if (breakers.length === 0) {
      for (const { key, verified } of validEntries) {
        storeAndFanout(key, verified)
        results[key] = { status: 'ok', seq: verified.seq.toString() }
      }
    } else if (validEntries.length > 0) {
      // Bound per-request upstream calls to at most `upstreamConcurrency` across all configured upstreams
      // so a 64-entry PUT /batch with multiple upstreams never overflows `upstreamQueueMax`.
      let cursor = 0
      const maxKeyWorkers = Math.max(1, Math.floor(limits.upstreamConcurrency / breakers.length))
      const workers = Math.min(maxKeyWorkers, validEntries.length)
      await Promise.all(Array.from({ length: workers }, async () => {
        while (!stopping) {
          const idx = cursor++
          if (idx >= validEntries.length) break
          const { key, verified, ifMatch } = validEntries[idx]
          const upstream = await forwardPutToUpstreams(key, verified, ifMatch, startedAt)
          if (upstream.status === 'stale') {
            results[key] = { status: 'stale' }
            continue
          }
          if (upstream.status === 'precondition_failed' || upstream.status === 'precondition_required') {
            results[key] = { status: upstream.status }
            continue
          }
          if (upstream.status === 'overloaded' || upstream.status === 'circuit_open' || upstream.status === 'upstream_error') {
            const errCode = upstream.status === 'overloaded'
              ? 'upstream_overloaded'
              : upstream.status === 'circuit_open'
                ? 'upstream_circuit_open'
                : 'upstream_unavailable'
            results[key] = { status: 'error', error: errCode }
            continue
          }
          storeAndFanout(key, verified)
          results[key] = { status: 'ok', seq: verified.seq.toString() }
        }
      }))
      for (const { key } of validEntries) {
        if (!(key in results)) {
          results[key] = { status: 'error', error: 'upstream_unavailable' }
        }
      }
    }
    return answerJson(200, { results })
  }

  function handleSseSubscribe (req, res, url, ip, cors, refuse) {
    const now = monotonicNow()
    const { blocked, room } = checkConnectionLimits(ip, now)
    if (blocked) {
      return refuse(blocked.why, blocked.status, { error: blocked.error }, blocked.detail, blocked.headers)
    }
    const param = url.searchParams.get('keys') ?? ''
    const keys = param.split(',').map(k => k.trim()).filter(Boolean)
    if (keys.length === 0) {
      return refuse('invalid request', 400, { error: 'At least one key is required' })
    }
    const budget = byteBuckets.spend(ip, Math.max(FRAME_COST_BYTES, param.length), now)
    if (!budget.ok) {
      return refuse('byte rate', 429, { error: 'Bandwidth limit exceeded' }, undefined, { 'Retry-After': String(budget.retryAfterSec) })
    }

    const sub = {
      kind: 'sse',
      ip,
      keys: new Set(),
      snapshot: null,
      snapshotted: new Map(),
      idleTimer: null,
      open: () => !res.writableEnded && !res.destroyed,
      buffered: () => res.writableLength,
      write: (frame, flushed) => { res.write(frame, flushed) },
      dropSlow: () => {
        refusals.refuse('slow consumer')
        cleanup()
        res.destroy()
      },
      evict: () => {
        refusals.refuse('evicted for capacity')
        cleanup()
        if (!res.writableEnded && !res.destroyed) res.end()
      },
      sendUpdate: (frame) => {
        if (!sub.open()) { cleanup(); return }
        if (res.writableLength > limits.wsQueuedBytes) {
          sub.dropSlow()
          return
        }
        res.write(frame)
      },
      ping: () => {
        if (!sub.open()) { cleanup(); return }
        if (res.writableLength > limits.wsQueuedBytes || snapshotStalled(sub)) {
          sub.dropSlow()
          return
        }
        res.write(': ping\n\n')
      },
      keepalive: () => {
        if (sub.open() && res.writableLength <= limits.wsQueuedBytes) res.write(': ping\n\n')
      },
      close: () => {
        cleanup()
        if (!res.writableEnded && !res.destroyed) res.end()
      },
    }

    const cleanup = () => unregisterSubscriber(sub)

    // Validate and register keys before evicting any existing subscriber to make room.
    const added = addSubscriberKeys(sub, keys)
    if (!added.ok) {
      const status = added.code === 'invalid_key' ? 400 : 429
      const extra = added.retryAfterSec ? { ...cors, 'Retry-After': String(added.retryAfterSec) } : cors
      return writeJson(res, status, { error: added.error, code: added.code }, extra)
    }
    if (room && !room()) {
      removeSubscriberKeys(sub, added.added)
      return refuse('max connections', 503, { error: 'Relay at connection capacity' })
    }
    registerSubscriber(sub)

    // SSE connections live longer than requestMs.
    req.setTimeout(0)
    res.setTimeout(0)
    res.writeHead(200, {
      ...SECURITY_HEADERS,
      ...cors,
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-store',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    })
    res.write(`event: subscribed\ndata: ${JSON.stringify({ keys: added.added, count: sub.keys.size })}\n\n`)
    req.on('close', cleanup)
    res.on('close', cleanup)
    res.on('error', cleanup)
    if (url.searchParams.get('initial') !== '0') {
      sendCachedSnapshot(sub, added.added)
    }
  }

  // WebSocket upgrade handler: /subscribe (or /)
  server.on('upgrade', (req, socket, head) => {
    const rejectUpgrade = (status, text, why, detail, extraHeaders = {}) => {
      if (why) refusals.refuse(why, detail)
      const headers = Object.entries(extraHeaders).map(([k, v]) => `${k}: ${v}`).join('\r\n')
      socket.write(`HTTP/1.1 ${status} ${text}\r\nConnection: close\r\n${headers ? `${headers}\r\n` : ''}\r\n`)
      socket.destroy()
    }

    let url
    try { url = new URL(req.url ?? '/', 'http://relay') } catch {
      return rejectUpgrade(400, 'Bad Request', 'bad url')
    }
    if (url.pathname !== '/subscribe' && url.pathname !== '/') {
      return rejectUpgrade(404, 'Not Found', 'not found')
    }
    if (stopping) return rejectUpgrade(503, 'Service Unavailable', 'stopping')
    if (originRefused(req)) return rejectUpgrade(403, 'Forbidden', 'origin', originShown(req.headers.origin))

    const ip = resolveIp(req)
    const now = monotonicNow()
    const { blocked, room } = checkConnectionLimits(ip, now)
    if (blocked) {
      return rejectUpgrade(blocked.status, blocked.status === 429 ? 'Too Many Requests' : 'Service Unavailable', blocked.why, blocked.detail, blocked.headers)
    }
    const budget = byteBuckets.spend(ip, FRAME_COST_BYTES, now)
    if (!budget.ok) {
      return rejectUpgrade(429, 'Too Many Requests', 'byte rate', undefined, { 'Retry-After': String(budget.retryAfterSec) })
    }

    // Validate optional initial keys in query string before upgrading (cheap spelling + caps first, then bounded curve check).
    const param = url.searchParams.get('keys') ?? ''
    const initialKeys = param ? param.split(',').map(k => k.trim()).filter(Boolean) : []
    const uniqueInitial = []
    const seenInitial = new Set()
    for (const k of initialKeys) {
      if (!isValidZ32Spelling(k)) return rejectUpgrade(400, 'Bad Request', 'invalid key')
      if (!seenInitial.has(k)) { seenInitial.add(k); uniqueInitial.push(k) }
    }
    if (
      uniqueInitial.length > 0 &&
      uniqueInitial.length <= limits.maxKeysPerConnection &&
      (keysByIp.get(ip) ?? 0) + uniqueInitial.length <= limits.maxKeysPerIp
    ) {
      const curve = validateKeysOnCurve(ip, uniqueInitial, now)
      if (!curve.ok) {
        if (curve.code === 'busy') {
          return rejectUpgrade(503, 'Service Unavailable', 'key check total', `(${limits.keyChecksPerMinute} uncached key checks a minute over all addresses)`, { 'Retry-After': String(curve.retryAfterSec) })
        }
        if (curve.code === 'rate_limited') {
          return rejectUpgrade(429, 'Too Many Requests', 'key check rate', `(${limits.keyChecksPerMinutePerIp} uncached key checks a minute from one address)`, { 'Retry-After': String(curve.retryAfterSec) })
        }
        return rejectUpgrade(400, 'Bad Request', 'invalid key')
      }
    }

    wss.handleUpgrade(req, socket, head, ws => {
      let alive = true
      const wsOpTimes = []
      const takeWsOp = nowMono => {
        while (wsOpTimes.length > 0 && nowMono - wsOpTimes[0] >= 60_000) wsOpTimes.shift()
        if (wsOpTimes.length >= limits.wsOpsPerMinute) return false
        wsOpTimes.push(nowMono)
        return true
      }
      const sub = {
        kind: 'ws',
        ip,
        keys: new Set(),
        snapshot: null,
        snapshotted: new Map(),
        idleTimer: null,
        open: () => ws.readyState === 1,
        buffered: () => ws.bufferedAmount,
        write: (frame, flushed) => {
          corkForTick(ws._socket)
          ws.send(frame, flushed)
        },
        dropSlow: () => {
          refusals.refuse('slow consumer')
          ws.close(1008, 'Slow consumer')
          stopSnapshot(sub)
        },
        evict: () => {
          refusals.refuse('evicted for capacity')
          unregisterSubscriber(sub)
          if (ws.readyState === 1) ws.close(1013, 'Connection capacity')
          else ws.terminate()
        },
        sendUpdate: (frame) => {
          if (ws.readyState !== 1) return
          if (ws.bufferedAmount > limits.wsQueuedBytes) {
            sub.dropSlow()
            return
          }
          ws.send(frame)
        },
        ping: () => {
          if (ws.readyState !== 1) return
          if (snapshotStalled(sub)) {
            // Nothing read for a whole ping interval: a close frame queued behind the snapshot would not be read either.
            refusals.refuse('slow consumer')
            stopSnapshot(sub)
            ws.terminate()
            return
          }
          if (!alive) {
            ws.terminate()
            return
          }
          alive = false
          ws.ping()
        },
        close: () => {
          if (ws.readyState === 1) ws.close(1001, 'The relay is stopping')
          else ws.terminate()
        },
        ws,
      }

      const sendWs = obj => {
        if (ws.readyState !== 1) return
        if (ws.bufferedAmount > limits.wsQueuedBytes) {
          refusals.refuse('slow consumer')
          ws.close(1008, 'Slow consumer')
          return
        }
        ws.send(JSON.stringify(obj))
      }

      let initialAdded = null
      if (initialKeys.length > 0) {
        const added = addSubscriberKeys(sub, initialKeys)
        if (!added.ok) {
          sendWs({ op: 'error', code: added.code, error: added.error })
          ws.close(1008, added.error)
          return
        }
        initialAdded = added.added
      }

      if (room && !room()) {
        if (initialAdded) removeSubscriberKeys(sub, initialAdded)
        refusals.refuse('max connections')
        ws.close(1013, 'Relay at connection capacity')
        return
      }

      registerSubscriber(sub)

      if (initialAdded) {
        sendWs({ op: 'subscribed', keys: initialAdded, count: sub.keys.size })
        if (url.searchParams.get('initial') !== '0') {
          sendCachedSnapshot(sub, initialAdded)
        }
      } else {
        armUnsubscribedIdleTimer(sub)
      }

      ws.on('pong', () => { alive = true })
      ws.on('close', () => unregisterSubscriber(sub))
      // ws closes a message past `wsMaxPayloadBytes` (1009) or in more than `wsMaxFragments` pieces (1008) with an error:
      // counted as the other limits are, so an operator whose clients are cut reads which. Any other error says nothing.
      ws.on('error', error => {
        if (subscribers.has(sub) && error?.code === 'WS_ERR_UNSUPPORTED_MESSAGE_LENGTH') refusals.refuse('ws message size', `(${limits.wsMaxPayloadBytes} bytes a message)`)
        if (subscribers.has(sub) && error?.code === 'WS_ERR_TOO_MANY_BUFFERED_PARTS') refusals.refuse('ws message fragments', `(${limits.wsMaxFragments} fragments a message)`)
        unregisterSubscriber(sub)
      })
      ws.on('message', (data, isBinary) => {
        // A socket the relay already let go (idle, evicted, no room) is closing: a subscribe read now would hold keys
        // for its address that no close ever releases.
        if (!subscribers.has(sub)) return
        alive = true
        const size = typeof data === 'string' ? Buffer.byteLength(data) : data.byteLength
        const spend = byteBuckets.spend(ip, size, monotonicNow())
        if (!spend.ok) {
          // Let go at once: a peer that never answers a close would keep its slot and have every later frame read.
          refusals.refuse('ws byte rate')
          unregisterSubscriber(sub)
          sendWs({ op: 'error', code: 'rate_limited', error: 'Rate limit exceeded' })
          ws.terminate()
          return
        }
        if (isBinary) {
          sendWs({ op: 'error', code: 'invalid_message', error: 'Expected JSON text frame' })
          return
        }
        let msg
        try { msg = JSON.parse(data.toString('utf8')) } catch {
          sendWs({ op: 'error', code: 'invalid_json', error: 'Invalid JSON' })
          return
        }
        if (!msg || typeof msg !== 'object') {
          sendWs({ op: 'error', code: 'invalid_message', error: 'Expected JSON object' })
          return
        }
        if (msg.op === 'ping') {
          sendWs({ op: 'pong' })
          return
        }
        if (msg.op === 'subscribe') {
          if (!takeWsOp(monotonicNow())) {
            refusals.refuse('ws op rate', `(${limits.wsOpsPerMinute} control ops a minute per connection)`)
            sendWs({ op: 'error', code: 'rate_limited', error: 'Too many control operations' })
            return
          }
          const added = addSubscriberKeys(sub, msg.keys)
          if (!added.ok) {
            sendWs({ op: 'error', code: added.code, error: added.error })
            return
          }
          sendWs({ op: 'subscribed', keys: added.added, count: sub.keys.size })
          if (msg.initial !== false) {
            sendCachedSnapshot(sub, added.added)
          }
          return
        }
        if (msg.op === 'unsubscribe') {
          // Always apply unsubscribe regardless of wsOpsPerMinute so the relay never leaks ghost subscriptions.
          const removed = removeSubscriberKeys(sub, msg.keys)
          if (!removed.ok) {
            sendWs({ op: 'error', code: removed.code, error: removed.error })
            return
          }
          sendWs({ op: 'unsubscribed', keys: removed.removed, count: sub.keys.size })
          return
        }
        sendWs({ op: 'error', code: 'unknown_op', error: 'Unknown op' })
      })
    })
  })

  // Periodic maintenance: prune rate/byte/cache tables and flush counted logs.
  const maintenanceTimer = setInterval(() => {
    const now = monotonicNow()
    reqCounts.prune(now)
    newKeyCounts.prune(now)
    curveCheckCounts.prune(now)
    upstreamCounts.prune(now)
    upstreamRefreshCounts.prune(now)
    connectCounts.prune(now)
    byteBuckets.prune(now)
    egressBuckets.prune(now)
    cache.prune(now)
    negativeCache.prune(now)
    for (const [addr, at] of madeRoom) {
      if (now - at >= ROOM_MS) madeRoom.delete(addr)
    }
    flush()
  }, 60_000)
  maintenanceTimer.unref?.()

  // Periodic ping / keepalive for active push subscribers.
  const pingTimer = setInterval(() => {
    for (const sub of [...subscribers]) sub.ping()
  }, limits.pingMs)
  pingTimer.unref?.()
  // A `pingMs` longer than the app waits for an SSE byte: keepalive comments in between (only `ping` drops the slow).
  const keepaliveTimer = limits.pingMs > SSE_KEEPALIVE_MAX_MS
    ? setInterval(() => {
      for (const sub of subscribers) sub.keepalive?.()
    }, SSE_KEEPALIVE_MAX_MS)
    : null
  keepaliveTimer?.unref?.()

  // Periodic upstream refresh of actively subscribed keys (when upstreams are configured).
  // Selects up to `upstreamRefreshMaxKeysPerCycle` due keys using per-IP fair round-robin so one IP subscribing to
  // hundreds of keys cannot starve other IPs, and runs through a bounded worker pool of `upstreamConcurrency` so a
  // large refresh cycle never overflows `upstreamQueueMax`.
  let refreshing = false
  let refreshIpCursor = 0
  const refreshKeyCursors = new Map()
  let refreshTimer = null

  function selectDueRefreshKeys (now) {
    const byIp = new Map()
    for (const sub of subscribers) {
      let list = byIp.get(sub.ip)
      for (const key of sub.keys) {
        const entry = cache.peek(key)
        if (entry && now - entry.fetchedAt < limits.upstreamRefreshMs) continue
        if (!list) { list = new Set(); byIp.set(sub.ip, list) }
        list.add(key)
      }
    }
    // Prune cursors for IPs with no active due keys.
    for (const ip of refreshKeyCursors.keys()) {
      if (!byIp.has(ip)) refreshKeyCursors.delete(ip)
    }
    const ips = [...byIp.keys()]
    if (ips.length === 0) return []
    const queues = ips.map(ip => {
      const arr = [...byIp.get(ip)]
      const start = (refreshKeyCursors.get(ip) ?? 0) % arr.length
      return { ip, arr, offset: start, taken: 0, done: false }
    })
    const due = []
    const seen = new Set()
    const cap = limits.upstreamRefreshMaxKeysPerCycle
    let activeCount = queues.length
    const startIp = refreshIpCursor % queues.length
    while (due.length < cap && activeCount > 0) {
      let progressed = false
      for (let step = 0; step < queues.length && due.length < cap; step++) {
        const q = queues[(startIp + step) % queues.length]
        if (q.done) continue
        while (q.taken < q.arr.length) {
          const key = q.arr[(q.offset + q.taken) % q.arr.length]
          q.taken++
          if (!seen.has(key)) {
            seen.add(key)
            due.push(key)
            progressed = true
            break
          }
        }
        if (q.taken >= q.arr.length) {
          q.done = true
          activeCount--
        }
      }
      if (!progressed) break
    }
    refreshIpCursor = (startIp + 1) % queues.length
    for (const q of queues) {
      refreshKeyCursors.set(q.ip, (q.offset + q.taken) % q.arr.length)
    }
    return due
  }

  /** Charges one background upstream refresh against a dedicated per-IP refresh counter (never touches interactive HTTP). */
  function chargeSubscriberUpstreamBudget (key, now) {
    const subs = keySubscribers.get(key)
    if (!subs || subs.size === 0) return false
    const triedIps = new Set()
    for (const sub of subs) {
      if (triedIps.has(sub.ip)) continue
      triedIps.add(sub.ip)
      if (upstreamRefreshCounts.take(sub.ip, now).ok) return true
    }
    return false
  }

  if (breakers.length > 0 && limits.upstreamRefreshMs > 0) {
    refreshTimer = setInterval(async () => {
      if (stopping || refreshing || keySubscribers.size === 0) return
      refreshing = true
      try {
        const due = selectDueRefreshKeys(monotonicNow())
        if (due.length === 0) return
        let cursor = 0
        const workers = Math.min(limits.upstreamConcurrency, due.length)
        await Promise.all(Array.from({ length: workers }, async () => {
          while (!stopping) {
            const idx = cursor++
            if (idx >= due.length) break
            const key = due[idx]
            const now = monotonicNow()
            if (!keySubscribers.has(key)) continue
            if (!breakers.some(b => breakerReady(b, now))) break
            if (!chargeSubscriberUpstreamBudget(key, now)) continue
            await fetchFromUpstreams(key, { networkOnly: true })
          }
        }))
      } finally {
        refreshing = false
      }
    }, limits.upstreamRefreshMs)
    refreshTimer.unref?.()
  }

  return new Promise((resolve, reject) => {
    server.once('error', error => {
      clearInterval(maintenanceTimer)
      clearInterval(pingTimer)
      if (keepaliveTimer) clearInterval(keepaliveTimer)
      if (refreshTimer) clearInterval(refreshTimer)
      reject(error)
    })
    server.listen(port, host, () => {
      const boundPort = server.address().port
      resolve({
        port: boundPort,
        stats: () => ({
          ...statsCounters,
          refused: refusals.total(),
          upstreamErrors: upstreamErrors.total(),
          cached: cache.size(),
          subscribers: subscribers.size,
          subscribedKeys: keySubscribers.size,
          trackedIps: reqCounts.size(),
        }),
        clients: () => new Promise(done => server.getConnections((_, count) => done(count ?? 0))),
        async close ({ stopMs = 2000 } = {}) {
          stopping = true
          clearInterval(maintenanceTimer)
          clearInterval(pingTimer)
          if (keepaliveTimer) clearInterval(keepaliveTimer)
          if (refreshTimer) clearInterval(refreshTimer)

          const wsClosers = []
          for (const sub of [...subscribers]) {
            if (sub.kind === 'ws' && sub.ws) {
              wsClosers.push(new Promise(done => {
                if (sub.ws.readyState === 3) { done(); return }
                sub.ws.once('close', done)
              }))
            }
            sub.close()
          }
          if (wsClosers.length) {
            let timer
            await Promise.race([
              Promise.all(wsClosers),
              new Promise(done => { timer = setTimeout(done, Math.min(stopMs, 1000)) }),
            ])
            clearTimeout(timer)
          }
          for (const sub of [...subscribers]) {
            if (sub.kind === 'ws' && sub.ws) sub.ws.terminate()
            unregisterSubscriber(sub)
          }
          await new Promise(done => {
            const cut = setTimeout(() => server.closeAllConnections(), stopMs)
            wss.close()
            server.close(() => {
              clearTimeout(cut)
              flush()
              done()
            })
            server.closeIdleConnections?.()
          })
        },
      })
    })
  })
}

/**
 * Parses a browser origin (scheme + host + optional port, no path/query/fragment).
 */
export function originOf (entry) {
  let url
  try { url = new URL(entry) } catch { return null }
  if (url.protocol === 'file:' || !url.host || url.username || url.password || !['', '/'].includes(url.pathname) || /[?#]/.test(entry)) return null
  return url.origin !== 'null' ? url.origin : `${url.protocol}//${url.host}`
}

/** Validates an upstream Pkarr relay URL (http or https, host, no credentials/query/fragment). */
export function upstreamOf (entry) {
  let url
  try { url = new URL(entry) } catch { return null }
  if ((url.protocol !== 'http:' && url.protocol !== 'https:') || !url.host || url.username || url.password || url.search || url.hash) return null
  return `${url.origin}${stripTrailingSlashes(url.pathname)}`
}

const list = value => (value ?? '').split(',').map(item => item.trim()).filter(Boolean)

/** URLs with the parts that can hold a secret (user and password, query, fragment) as `***`: the refusal goes to the log. */
const withoutSecrets = text => {
  const ws = /^\s$/
  let s1 = '', start = 0
  for (let i = 0; i <= text.length; i++) {
    const end = i === text.length, c = end ? '' : text[i]
    if (end || ws.test(c) || c === '/' || c === '?' || c === '#') {
      const seg = text.slice(start, i), at = seg.lastIndexOf('@')
      s1 += (at === -1 ? seg : '***@' + seg.slice(at + 1)) + c
      start = i + 1
    }
  }
  let s2 = ''
  for (let i = 0; i < s1.length;) {
    if (s1[i] === '?' && i + 1 < s1.length && !ws.test(s1[i + 1]) && s1[i + 1] !== ',' && s1[i + 1] !== '#') {
      let j = i + 2
      while (j < s1.length && !ws.test(s1[j]) && s1[j] !== ',' && s1[j] !== '#') j++
      s2 += '?***'; i = j
    } else { s2 += s1[i]; i++ }
  }
  let s3 = ''
  for (let i = 0; i < s2.length;) {
    if (s2[i] === '#' && i + 1 < s2.length && !ws.test(s2[i + 1]) && s2[i + 1] !== ',') {
      let j = i + 2
      while (j < s2.length && !ws.test(s2[j]) && s2[j] !== ',') j++
      s3 += '#***'; i = j
    } else { s3 += s2[i]; i++ }
  }
  return s3
}

function setting (env, name, fallback, kind) {
  const raw = env[name]
  if (raw === undefined) return fallback
  const value = raw.trim()
  const shown = kind === 'origins' || kind === 'upstreams' ? withoutSecrets(raw) : raw
  const fail = expected => { throw new Error(`${name}=${JSON.stringify(shown)}: expected ${expected}`) }
  if (kind === 'port') return /^\d+$/.test(value) && Number(value) >= 1 && Number(value) <= 65535 ? Number(value) : fail('a port from 1 to 65535')
  if (kind === 'count') return /^\d+$/.test(value) && Number.isSafeInteger(Number(value)) ? Number(value) : fail('a whole number of 0 or more')
  if (kind === 'positive') return /^\d+$/.test(value) && Number(value) > 0 && Number.isSafeInteger(Number(value)) ? Number(value) : fail('a whole number above 0')
  if (kind === 'ms') return /^\d+$/.test(value) && Number(value) > 0 && Number(value) <= TIMER_MAX_MS ? Number(value) : fail(`a whole number above 0, at most ${TIMER_MAX_MS} (about 24 days)`)
  if (kind === 'msOrZero') return /^\d+$/.test(value) && Number(value) >= 0 && Number(value) <= TIMER_MAX_MS ? Number(value) : fail(`a whole number from 0 to ${TIMER_MAX_MS}`)
  if (kind === 'flag') return value === '1' ? true : value === '0' ? false : fail('1 or 0')
  if (kind === 'text') return value || fail('a value (leave it out for the default)')
  if (kind === 'origins') {
    const entries = list(value)
    const wrong = entries.find(entry => !originOf(entry))
    if (wrong !== undefined) fail(`origins like https://app.example, comma-separated: a scheme, a host and a port only (${JSON.stringify(withoutSecrets(wrong))} is not one)`)
    return [...new Set(entries.map(originOf))]
  }
  if (kind === 'upstreams') {
    const entries = list(value)
    const wrong = entries.find(entry => !upstreamOf(entry))
    if (wrong !== undefined) fail(`HTTP(S) upstream Pkarr relay URLs, comma-separated, with no user, password, query or fragment (${JSON.stringify(withoutSecrets(wrong))} is not one)`)
    return [...new Set(entries.map(upstreamOf))]
  }
  return value
}

function editDistance (a, b) {
  let row = Array.from({ length: b.length + 1 }, (_, j) => j)
  for (let i = 1; i <= a.length; i++) {
    const next = [i]
    for (let j = 1; j <= b.length; j++) next[j] = Math.min(row[j] + 1, next[j - 1] + 1, row[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1))
    row = next
  }
  return row[b.length]
}

function ignoredSettings (env, known) {
  return Object.keys(env).filter(name => /^GHOSTLY_(RELAY|PKARR)_/.test(name) && !known.includes(name)).sort().map(name => {
    const [closest] = known.map(other => ({ other, edits: editDistance(name, other) })).sort((a, b) => a.edits - b.edits)
    return closest && closest.edits <= 3 ? `${name} (${closest.other}?)` : name
  })
}

/** `GHOSTLY_RELAY_<LIMIT>` for a limit's name in DEFAULT_LIMITS. */
export const limitVariable = name => `GHOSTLY_RELAY_${name.replace(/[A-Z]/g, c => `_${c}`).toUpperCase()}`

export function readSettings (env) {
  const limits = {}
  for (const name of Object.keys(DEFAULT_LIMITS)) {
    const kind = ZERO_ALLOWED_LIMITS.has(name) ? 'msOrZero' : name.endsWith('Ms') ? 'ms' : 'positive'
    const value = setting(env, limitVariable(name), undefined, kind)
    if (value !== undefined) limits[name] = value
  }
  const proxies = setting(env, 'GHOSTLY_RELAY_PROXIES', 0, 'count')
  const cloudflare = setting(env, 'GHOSTLY_RELAY_CLOUDFLARE', false, 'flag')
  if (proxies && cloudflare) {
    throw new Error(`GHOSTLY_RELAY_PROXIES=${JSON.stringify(env.GHOSTLY_RELAY_PROXIES)}: expected no GHOSTLY_RELAY_CLOUDFLARE=1 with it (behind Cloudflare set GHOSTLY_RELAY_CLOUDFLARE alone; behind nginx or Caddy set GHOSTLY_RELAY_CLOUDFLARE=0)`)
  }
  return {
    port: setting(env, 'PORT', 49490, 'port'),
    host: setting(env, 'HOST', proxies || cloudflare ? '127.0.0.1' : '0.0.0.0', 'text'),
    upstreams: setting(env, 'GHOSTLY_PKARR_UPSTREAMS', [], 'upstreams'),
    origins: setting(env, 'GHOSTLY_RELAY_ORIGINS', [], 'origins'),
    proxies,
    cloudflare,
    limits,
    ignored: ignoredSettings(env, [
      ...Object.keys(DEFAULT_LIMITS).map(limitVariable),
      'GHOSTLY_PKARR_UPSTREAMS',
      'GHOSTLY_RELAY_ORIGINS',
      'GHOSTLY_RELAY_CLOUDFLARE',
      'GHOSTLY_RELAY_PROXIES',
    ]),
  }
}

export function listenProblem (error, { port, host }) {
  switch (error?.code) {
    case 'EADDRINUSE': return `port ${port} on ${host} is already in use (PORT)`
    case 'EACCES': return `port ${port} on ${host} needs more rights than this user has (PORT): below 1024, root or the cap_net_bind_service capability`
    case 'EADDRNOTAVAIL': return `cannot listen on ${host}: it is no address of this machine (HOST)`
    case 'ENOTFOUND': case 'EAI_AGAIN': case 'EAI_FAIL': case 'EAI_NONAME': return `cannot listen on ${JSON.stringify(host)}: no such host (HOST)`
    default: return null
  }
}
