# Pkarr relay proxy (batch + push)

A self-hostable Node.js proxy for Pkarr relays that preserves standard single-key `GET /:z32` and `PUT /:z32` compatibility while adding:

- **Batch GET** (`POST /batch` and `GET /batch?keys=...`) to resolve up to 64 z-base32 public keys in one HTTP call.
- **Batch PUT** (`PUT /batch`) to publish multiple verified signed Pkarr packets in one HTTP call.
- **Push subscriptions** over WebSocket (`GET /subscribe` with `Upgrade: websocket`) and Server-Sent Events (`GET /subscribe?keys=...`) so clients receive updates immediately without polling.
- **Strict verification and abuse controls**: every packet is verified for canonical 52-character z-base32 key encoding, BEP44 size (84 to 1,072 bytes), Ed25519 signature, and monotonic timestamp before caching, forwarding, or fanning out.

The relay holds no user accounts, no private keys, and never decrypts DNS TXT payloads. Logs contain counts and refusal reasons only, never public keys, IP addresses, or packet bytes. An upstream's `5xx` is logged with the reason in the first 200 bytes of its answer (`upstream put_http_500 <reason>`), cut to one line of printable ASCII with anything shaped like an address, a key or a packet taken out.

## Quick start

Requires Node.js 20 or later (the Docker image runs Node 22 LTS).

A standalone relay (no `GHOSTLY_PKARR_UPSTREAMS`) keeps packets in its own memory and never writes them to the Mainline DHT: clients that read the DHT, or other relays, don't see a packet put only there, and a restart forgets every packet. To reach the DHT, put it in front of upstream Pkarr relays that write through to it.

```bash
# Standalone local relay (in-memory LRU cache + push fan-out)
npm ci --omit=dev
node server.mjs

# Proxy in front of one or more upstream Pkarr relays
GHOSTLY_PKARR_UPSTREAMS=https://relay-a.example,https://relay-b.example node server.mjs

# Health check
curl -s http://127.0.0.1:49490/healthz
```

### Docker Compose

```bash
GHOSTLY_PKARR_UPSTREAMS=https://relay-a.example \
GHOSTLY_RELAY_ORIGINS=https://app.example \
docker compose up -d --build
```

The compose file binds to `127.0.0.1:49490` by default (override with `PKARR_RELAY_BIND`), runs as a non-root user on a read-only root filesystem, drops new privileges, and bounds CPU, memory, and PIDs. Put it behind HTTPS (nginx, Caddy, or a tunnel).

## Endpoints and wire schemas

All responses include `X-Content-Type-Options: nosniff`, `Referrer-Policy: no-referrer`, and `Cache-Control: no-store`. Browser CORS is enabled (restricted to `GHOSTLY_RELAY_ORIGINS` when configured) and exposes `Date`, `Retry-After`, and `pkarr-invalid-signed-packet-seq` (passed through from the upstream's `404` when it names the sequence of an item under the key that is no signed packet).

### `GET /healthz` and `HEAD /healthz`

Returns `200` while running and `503` while shutting down. Does not expose live connection or user counts.

```json
{
  "ok": true,
  "capabilities": {
    "batchGet": true,
    "batchPut": true,
    "pushWs": true,
    "pushSse": true,
    "maxBatchKeys": 64,
    "maxSubscribeKeys": 256
  }
}
```

### Single-key pass-through: `GET /:z32` and `PUT /:z32`

Compatible with standard Pkarr relays:

- `GET /:z32` (optional `?policy=NetworkOnly` to bypass the local cache): returns `200 application/octet-stream` with raw signed Pkarr bytes (`<64B signature><8B big-endian timestamp><DNS packet>`), `404` when absent, `400` for an invalid z32 key, `502`/`503` when all upstreams fail or have open circuit breakers.
- `PUT /:z32`: accepts raw signed Pkarr bytes (84 to 1,072 bytes). Validates key, size, Ed25519 signature, and monotonic timestamp (using a 10-minute future skew cap; a sequence below 2020-01-01 in microseconds is a counter, not a time, and is ordered by plain sequence). Returns `204` on success, `400`/`413` on invalid or oversize input, `409` on stale timestamp, `502`/`503` on upstream failure. Newer packets are cached and fanned out immediately to active push subscribers.

### Batch GET: `POST /batch` and `GET /batch?keys=...`

Resolves 1 to `maxBatchKeys` (default 64) canonical 52-character z-base32 public keys in one call using the local LRU cache plus bounded concurrent upstream lookups.

- `POST /batch` request body:
  ```json
  {
    "keys": ["<z32-key-1>", "<z32-key-2>"],
    "policy": "CacheFirst"
  }
  ```
  (`policy` is optional; set `"NetworkOnly"` to bypass the local cache.)
- `GET /batch?keys=<z32-key-1>,<z32-key-2>` (optional `&policy=NetworkOnly`).
- Response (`200 application/json`, bounded by `4096 + 2048 * keyCount` bytes):
  ```json
  {
    "packets": {
      "<z32-key-1>": "<standard base64 raw Pkarr bytes>",
      "<z32-key-2>": null
    }
  }
  ```
  Keys genuinely missing on upstream (`404`) are returned as `null` in `packets`. When some keys resolve and others hit a transient upstream failure (queue overload, open circuit breaker, or corrupt/unavailable upstream), the failed keys are omitted from `packets` and reported in an optional `"errors": { "<z32>": "upstream_overloaded" | "upstream_circuit_open" | "upstream_unavailable" }` map instead of being misreported as `null`. If every requested key fails upstream, the endpoint returns `502` or `503`. Concurrent cold misses for the same key are coalesced into a single upstream fetch, and each batch pulls missed keys through a per-request worker pool bounded by `upstreamConcurrency` so one batch never monopolizes `upstreamQueueMax`.

### Batch PUT: `PUT /batch`

Publishes 1 to `maxBatchKeys` (default 64) signed Pkarr packets in one call. Each entry is validated independently (canonical z32 key, base64/base64url bytes, size, Ed25519 signature, monotonic timestamp) before forwarding upstream through a bounded per-request worker pool (capped at `upstreamConcurrency` total upstream calls across all configured upstreams), caching, and fanning out to subscribers. Invalid items never affect valid siblings.

- Request body (`application/json`, max 128 KiB by default):
  ```json
  {
    "packets": {
      "<z32-key-1>": "<base64 or base64url raw Pkarr bytes>"
    }
  }
  ```
- Response (`200 application/json`):
  ```json
  {
    "results": {
      "<z32-key-1>": { "status": "ok", "seq": "1732800000000000" },
      "<z32-key-2>": { "status": "stale" },
      "<z32-key-3>": { "status": "invalid_signature", "error": "Invalid signature" }
    }
  }
  ```

### WebSocket Push: `GET /subscribe` (`Upgrade: websocket`)

Accepts optional initial keys via `?keys=<z32>,<z32>` (and `?initial=0` to suppress immediate cached snapshots).

Client messages (JSON text frames):

- Subscribe: `{"op":"subscribe","keys":["<z32>",...],"initial":true}` -> replies `{"op":"subscribed","keys":[...],"count":N}` and sends cached snapshots for newly subscribed keys unless `initial` is `false`.
- Unsubscribe: `{"op":"unsubscribe","keys":["<z32>",...]}` -> replies `{"op":"unsubscribed","keys":[...],"count":N}`.
- Ping: `{"op":"ping"}` -> replies `{"op":"pong"}`.

Server push events (sent only to clients subscribed to that exact key):

```json
{"op":"update","key":"<z32>","seq":"1732800000000000","packet":"<base64>"}
```

Server errors: `{"op":"error","code":"...","error":"..."}`. On graceful shutdown, all WebSockets close with code `1001` (`The relay is stopping`).

Cached snapshots (WebSocket and SSE alike) are written with backpressure: frames go out while the connection has less than 64 KiB (at most half of `GHOSTLY_RELAY_WS_QUEUED_BYTES`) buffered, then wait until the client has read them, so a full snapshot (up to `GHOSTLY_RELAY_MAX_KEYS_PER_CONNECTION` records) never counts against the slow-consumer limit. A live update for a key whose snapshot frame has not gone out yet replaces that frame, so a key never receives an older record after a newer one. A subscriber whose snapshot waits a whole ping interval with nothing read is dropped as a slow consumer (a WebSocket is terminated, an SSE response destroyed).

### SSE Push: `GET /subscribe?keys=<z32>,<z32>`

Streams Server-Sent Events (`text/event-stream`) with `X-Accel-Buffering: no`. Add `&initial=0` to skip immediate cached snapshots.

- Initial acknowledgement:
  ```text
  event: subscribed
  data: {"keys":["<z32>"],"count":1}
  ```
- Packet update:
  ```text
  event: update
  id: 1732800000000000
  data: {"key":"<z32>","seq":"1732800000000000","packet":"<base64>"}
  ```
- Periodic keepalive comment: `: ping`, at least every 30 s whatever `GHOSTLY_RELAY_PING_MS` (the app reopens an SSE stream silent for longer)

## Configuration

All environment variables are optional. Invalid or empty numeric/flag/URL settings stop startup with a single error line naming the variable. Misspelled `GHOSTLY_RELAY_*` or `GHOSTLY_PKARR_*` variables are logged at startup with suggestions.

| Variable | Default | Description |
|---|---|---|
| `PORT` | `49490` | Listening TCP port (`1` to `65535`). |
| `HOST` | `0.0.0.0` (`127.0.0.1` behind proxy/Cloudflare) | Bind address. Defaults to loopback when `GHOSTLY_RELAY_PROXIES` or `GHOSTLY_RELAY_CLOUDFLARE` is set. |
| `GHOSTLY_PKARR_UPSTREAMS` | empty (standalone) | Comma-separated upstream HTTP/HTTPS Pkarr relay URLs. |
| `GHOSTLY_RELAY_ORIGINS` | empty (any origin) | Comma-separated allowed browser origins (`scheme://host[:port]`): the web app's, and the extension's (`chrome-extension://<id>`). A page of another origin gets 403. A request without an `Origin` header always gets in: the Desktop and Android (Rust) and the CLI send none. It keeps other websites from using the relay; it is no defence against other programs. |
| `GHOSTLY_RELAY_PROXIES` | `0` | Number of trusted reverse proxies writing `X-Forwarded-For`. Cannot be combined with `GHOSTLY_RELAY_CLOUDFLARE=1`. |
| `GHOSTLY_RELAY_CLOUDFLARE` | `0` | Set `1` behind Cloudflare to count clients by `CF-Connecting-IP`. Cannot be combined with `GHOSTLY_RELAY_PROXIES`. |

### Limits (`GHOSTLY_RELAY_<LIMIT>`)

Every limit in `DEFAULT_LIMITS` can be overridden with `GHOSTLY_RELAY_<SCREAMING_SNAKE_CASE>`:

| Variable | Default | Purpose |
|---|---|---|
| `GHOSTLY_RELAY_MAX_BATCH_KEYS` | `64` | Max keys per Batch GET or Batch PUT. |
| `GHOSTLY_RELAY_MAX_BATCH_BODY_BYTES` | `131072` (128 KiB) | Max HTTP body bytes for batch requests. |
| `GHOSTLY_RELAY_REQUESTS_PER_MINUTE` | `120` | Max HTTP requests per minute per IP (IPv6 counted by `/64`). |
| `GHOSTLY_RELAY_CONNECTS_PER_MINUTE_PER_IP` | `30` | Max WS/SSE subscribe opens per minute per IP. |
| `GHOSTLY_RELAY_MAX_CONNECTIONS` | `1024` | Max concurrent push connections (WS + SSE) globally; when full, an address with fewer connections than the heaviest holder evicts that holder's oldest connection to get a fair share. |
| `GHOSTLY_RELAY_MAX_CONNECTIONS_PER_IP` | `16` | Max concurrent push connections per IP. |
| `GHOSTLY_RELAY_MAX_KEYS_PER_CONNECTION` | `256` | Max subscribed keys per connection. |
| `GHOSTLY_RELAY_MAX_KEYS_PER_IP` | `512` | Max subscribed keys across all connections from one IP. |
| `GHOSTLY_RELAY_BYTES_PER_SECOND_PER_IP` | `131072` (128 KiB/s) | Sustained per-IP byte budget for inbound traffic and (separately) outbound GET/batch/snapshot traffic (persists across reconnects). |
| `GHOSTLY_RELAY_BURST_BYTES_PER_IP` | `262144` (256 KiB) | Burst per-IP byte budget for inbound and outbound traffic (never reset on reconnect). A single request or answer heavier than the burst (a 64-key batch weighs up to about 87 KB) still passes once the budget is full and leaves it below zero: the address then waits until `GHOSTLY_RELAY_BYTES_PER_SECOND_PER_IP` has paid it off, and the `Retry-After` of a refused request says how long that takes. |
| `GHOSTLY_RELAY_NEW_KEYS_PER_MINUTE_PER_IP` | `128` | Max unseen (new) keys one IP may introduce per minute via `PUT` or `PUT /batch`. |
| `GHOSTLY_RELAY_KEY_CHECKS_PER_MINUTE_PER_IP` | `1024` | Max uncached Ed25519 curve checks one IP may trigger per minute across HTTP, WS, and SSE (syntax and key-count caps run before curve math). |
| `GHOSTLY_RELAY_KEY_CHECKS_PER_MINUTE` | `8192` | Max uncached Ed25519 curve checks per minute over all addresses (about 1 s of one core); past it, uncached keys get `503` + `Retry-After` (a WS `subscribe` gets `rate_limited`) while held and cached keys keep being served. |
| `GHOSTLY_RELAY_MAX_CACHE_ENTRIES` | `10000` | Max cached packets held in Segmented LRU memory (20% one-shot probation, 80% established protected). |
| `GHOSTLY_RELAY_MAX_HIGH_WATER_ENTRIES` | `160000` | Max per-key monotonic high-water marks held in Segmented LRU memory (scales to `16x` `maxCacheEntries` when only cache size is overridden). |
| `GHOSTLY_RELAY_CACHE_TTL_MS` | `300000` (5 min) | Cache TTL before refreshing from upstream (unused in standalone mode, where records stay until SLRU eviction). |
| `GHOSTLY_RELAY_NEGATIVE_CACHE_TTL_MS` | `15000` (15 s) | TTL for caching upstream 404 misses (`0` disables negative caching). |
| `GHOSTLY_RELAY_SNAPSHOT_COOLDOWN_MS` | `30000` (30 s) | Minimum interval before resending an unchanged cached snapshot for the same key on one connection (`0` disables). |
| `GHOSTLY_RELAY_WS_OPS_PER_MINUTE` | `120` | Max `subscribe` operations per minute on one WebSocket connection (`unsubscribe` and `ping` are never limited). |
| `GHOSTLY_RELAY_TRACKED_IPS` | `10000` | Max IPs kept in rate and byte-budget tables. |
| `GHOSTLY_RELAY_REQUEST_MS` | `15000` | HTTP header/body read timeout. |
| `GHOSTLY_RELAY_PING_MS` | `30000` | WS ping and SSE keepalive interval (also how long an unread cached snapshot may wait before the subscriber is dropped). Above 30000, SSE streams still get a keepalive every 30 s. |
| `GHOSTLY_RELAY_UNSUBSCRIBED_IDLE_MS` | `15000` | Grace window before closing a WebSocket connection that holds zero subscribed keys, including after a refused `subscribe` behind a shared NAT (`0` disables). |
| `GHOSTLY_RELAY_WS_MAX_PAYLOAD_BYTES` | `32768` (32 KiB) | Max incoming WebSocket message size; a client past it is closed (1009) and logged as `refused ws message size`. |
| `GHOSTLY_RELAY_WS_MAX_FRAGMENTS` | `16` | Max fragments one incoming WebSocket message may arrive in (the app sends each whole); a client past it is closed (1008) and logged as `refused ws message fragments`. |
| `GHOSTLY_RELAY_WS_QUEUED_BYTES` | `262144` (256 KiB) | Max buffered outbound bytes per subscriber before dropping slow consumers (live updates; cached snapshots are written with backpressure). |
| `GHOSTLY_RELAY_UPSTREAM_TIMEOUT_MS` | `5000` | Timeout per upstream HTTP call. |
| `GHOSTLY_RELAY_UPSTREAM_PUT_RETRY_MS` | `1500` | Wait before putting a packet once more on an upstream that answered its `PUT` with `500` (a Pkarr relay's answer when no DHT node confirmed the store); `0` disables. Only `500` is retried: a `409`, another `4xx`, a `429` or a `502`/`503`/`504` never is. The retry sends the same bytes, and is dropped when another upstream took the packet during the wait or a newer packet for the key came in (that `PUT` then gets `409`). |
| `GHOSTLY_RELAY_UPSTREAM_PUT_BUDGET_MS` | `9000` | Time one client `PUT` (or `PUT /batch`) may spend on upstream writes, counted from when its body arrived, so the answer comes within the app's 10 s request timeout. The first upstream `PUT` keeps the whole `GHOSTLY_RELAY_UPSTREAM_TIMEOUT_MS`; the retry runs only when, after its wait, at least `GHOSTLY_RELAY_UPSTREAM_PUT_RETRY_MIN_MS` of this budget is left, and it is aborted where the budget ends (or at `GHOSTLY_RELAY_UPSTREAM_TIMEOUT_MS`, if sooner), the client then getting `502`. With the defaults, an upstream `500` that took more than 3.5 s is not retried, whatever the upstream timeout. |
| `GHOSTLY_RELAY_UPSTREAM_PUT_RETRY_MIN_MS` | `4000` | Least time a `PUT` retry must still have in `GHOSTLY_RELAY_UPSTREAM_PUT_BUDGET_MS` after its wait (never more than `GHOSTLY_RELAY_UPSTREAM_TIMEOUT_MS`); with less left, the upstream's `500` reaches the client as `502` without a retry. |
| `GHOSTLY_RELAY_UPSTREAM_CONCURRENCY` | `8` | Max concurrent in-flight upstream requests. |
| `GHOSTLY_RELAY_UPSTREAM_QUEUE_MAX` | `64` | Max queued upstream requests waiting for a slot (`503` + `Retry-After` past this). |
| `GHOSTLY_RELAY_UPSTREAM_FETCHES_PER_MINUTE_PER_IP` | `120` | Max interactive cache-miss / `NetworkOnly` upstream lookups or writes per minute per IP. |
| `GHOSTLY_RELAY_UPSTREAM_REFRESH_PER_MINUTE_PER_IP` | `512` | Max background upstream refreshes per minute charged to one subscriber IP (separate from interactive HTTP budget). |
| `GHOSTLY_RELAY_UPSTREAM_BREAKER_THRESHOLD` | `5` | Consecutive upstream health failures (`5xx`, `408`, `429`, timeouts, network errors; never client `4xx` refusals) to open circuit breaker. |
| `GHOSTLY_RELAY_UPSTREAM_BREAKER_COOLDOWN_MS` | `30000` | Circuit breaker cooldown before half-open probe. |
| `GHOSTLY_RELAY_UPSTREAM_REFRESH_MS` | `30000` | Background upstream refresh interval for subscribed keys (`0` disables). |
| `GHOSTLY_RELAY_UPSTREAM_REFRESH_MAX_KEYS_PER_CYCLE` | `1024` | Max due subscribed keys refreshed per `upstreamRefreshMs` cycle (fair per-IP round-robin, bounded by `upstreamConcurrency` and per-IP refresh budgets). |

## Abuse protection notes

- IPv4 addresses are counted individually (including IPv4-mapped IPv6 forms like `::ffff:192.0.2.1`), and IPv6 addresses are grouped by `/64`.
- Per-IP inbound and outbound byte budgets are shared across all concurrent connections from the same address and persist across disconnects/reconnects. Outbound HTTP responses (`GET`, `GET /batch`, `POST /batch`) return `429` past budget; outbound cached snapshots (WebSocket and SSE) pace smoothly on the outbound byte bucket without dropping pending keys or emitting unsolicited errors, unchanged snapshot resends on the same connection are suppressed for `snapshotCooldownMs`, and WebSocket `subscribe` ops are capped by `wsOpsPerMinute` (`unsubscribe` and `ping` always apply immediately). Every HTTP request and WebSocket frame incurs a minimum 64-byte charge.
- Cache hits (including brief 404 negative-cache hits) cost zero upstream budget; every key that misses the cache or uses `NetworkOnly` charges the caller's per-IP `upstreamFetchesPerMinutePerIp` budget before entering the bounded `upstreamQueueMax` queue, and the circuit breaker is re-checked after taking a concurrency slot.
- New unseen keys on `PUT /:z32` and `PUT /batch` charge per-IP `newKeysPerMinutePerIp`. Both `cache` (`maxCacheEntries`) and `highWater` (`maxHighWaterEntries`) use Segmented LRU (20% probation for one-shot unseen keys, 80% protected for keys updated to a newer sequence or actively subscribed). Eviction always takes from probation first, so one-shot fresh-key floods churn only probation without evicting established (`writes >= 2` or subscribed) records or rollback floors while honest new keys always succeed without a global capacity lockout; multi-write key floods remain throttled by `newKeysPerMinutePerIp`. In proxy mode, upstream reads returning a packet older than `highWater` are never served: the proxy continues trying remaining upstreams and falls back to the retained accepted payload (or returns a transient `502`/`503` once evicted from `cache`) instead of rolling back. In standalone mode, packet records do not expire by `cacheTtlMs`.
- Background upstream refresh selects up to `upstreamRefreshMaxKeysPerCycle` (default `1,024`) due subscribed keys per `upstreamRefreshMs` cycle in per-IP fair round-robin order, charges each refresh against a dedicated per-IP `upstreamRefreshPerMinutePerIp` counter (separate from interactive `upstreamFetchesPerMinutePerIp` so subscribing to hundreds of keys never blocks a client's own `PUT` or `GET`), and runs through a bounded `upstreamConcurrency` worker pool.
- When rate tables reach `trackedIps`, idle and under-limit entries are evicted first so newcomers cannot reset an at-limit address.
- All rate windows, cache TTLs, and circuit-breaker cooldowns read a monotonic clock (`performance.now()`), remaining unaffected by NTP clock steps.
- The `PUT` rule's 10-minute future skew cap reads the host's wall clock. After the host clock is set back, the relay carries the latest wall time it read forward on the monotonic clock for up to 10 minutes (`WALL_CLOCK_CARRY_MAX_MS`), so a packet dated by a right clock still replaces an older one while the host's clock is corrected; after that it reads the host's clock again, so a host that ran ahead and was set right is followed again too. Keep the relay's host clock right (NTP): a clock behind at start, or set back by more than 10 minutes and left there, counts packets dated now as far ahead.
