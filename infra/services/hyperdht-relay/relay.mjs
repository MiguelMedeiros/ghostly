import { randomBytes } from 'node:crypto'
import http from 'node:http'
import { createRequire } from 'node:module'
import { BlockList, isIP, isIPv6 } from 'node:net'
import { dirname, join } from 'node:path'
import DHT from 'hyperdht'
import { relay } from '@hyperswarm/dht-relay'
import WsStream from '@hyperswarm/dht-relay/ws'
import { WebSocketServer } from 'ws'

const require = createRequire(import.meta.url)

// Every span of time the relay measures reads a monotonic clock, as the push relay's counts do: a host clock set back
// (an NTP step, an operator fixing a clock that ran ahead) read as a refill an hour negative stopped reading each client
// for that hour, so its pongs went unread and it was dropped, and kept the listens before the step in their minute.
const monotonicNow = () => performance.now()

/**
 * HyperDHT spaces the random-NAT holepunches of the relay's node, one per `randomPunchInterval` (20 s): it stamps
 * `_lastRandomPunch` with Date.now() when one ends, and both holepunch paths refuse the next while Date.now() is
 * within the interval of that stamp. A host clock set back kept them refusing for the whole step, and with no relay
 * token they give up at once (an incoming punch is answered TRY_LATER, a dial throws HOLEPUNCH_ABORTED), so browsers
 * on this relay reached no contact behind a random NAT for that long. The stamp is held as the monotonic time it was
 * taken at and read back relative to Date.now(): what they compare is monotonic time. tools/patches/hyperdht does
 * the same in the repository's copies; the image installs hyperdht without the repository's patches.
 */
Object.defineProperty(DHT.prototype, '_lastRandomPunch', {
  configurable: true,
  get() { return this._lastRandomPunchAt === null ? 0 : Date.now() - (monotonicNow() - this._lastRandomPunchAt) },
  set(stamp) { this._lastRandomPunchAt = stamp === 0 ? null : monotonicNow() - (Date.now() - stamp) }
})

/**
 * What one relay accepts. A Ghostly browser holds one WebSocket, listens once per saved chat or group link (at most
 * eight native listeners per app, and one per linked device) and dials a contact now and then; everything above that
 * is someone else's traffic.
 */
export const DEFAULT_LIMITS = Object.freeze({
  /**
   * WebSockets at once, over all clients. A full relay still lets in an address holding fewer than another one would
   * after it: the oldest client of the address holding the most is dropped for it (see makeRoom).
   */
  clients: 512,
  /** WebSockets at once from one address (an IPv6 /64 counts as one, see addressKey). */
  clientsPerAddress: 16,
  /** Largest relay protocol message a client may send. */
  payloadBytes: 256 * 1024,
  /** Fragments one message may arrive in: the browsers send each message whole (ws's default is 16,384). */
  messageFragments: 16,
  /**
   * Bytes one address may send per second, on average, and in one burst, over all its clients, the ones it has closed
   * too (see sendable). The relay pauses the address's sockets past that.
   */
  bytesPerSecond: 512 * 1024,
  burstBytes: 4 * 1024 * 1024,
  /** Keys one client may listen on at once. */
  listens: 16,
  /**
   * Listens one client may start per minute, refused ones too. Each is an announcement on the DHT and its close an
   * unannouncement. A browser starts at most eight on start and eight again when it reconnects (measured, 30 chats).
   */
  listensPerMinute: 60,
  /** Dials one client may start per minute. */
  connectsPerMinute: 60,
  /** HyperDHT streams one client may hold open at once: its dials and the connections its servers get. */
  streams: 64,
  /** How long a client may hold its WebSocket with no listen open and no dial started (a browser listens within seconds). */
  idleMs: 30_000,
  /** How often the relay pings each client; one that has not answered the last ping by the next is dropped. */
  pingMs: 30_000,
  /** How long a connection may take to send its request (headers included) before it upgrades. */
  requestMs: 15_000,
  /** How long the relay waits for a client's part of a handshake (a browser answers in one round trip). */
  handshakeMs: 15_000,
  /**
   * Handshakes that may wait on one client's answer at once: its dials and the connections its servers get. One server's
   * incoming ones take at most a quarter of it, and all of them together leave that quarter to the dials (see crowded).
   */
  handshakes: 64,
  /**
   * Bytes the relay may hold for one client that the client has not read yet, and that its far peers have not taken yet
   * of what it sent them (a chat's files have at most 2 MiB out). One stream holding more than half of it toward its far
   * peer is closed; a client holding more than all of it, both ways together, is dropped.
   */
  queuedBytes: 8 * 1024 * 1024,
  /**
   * Bytes the relay may hold over all clients that they have not read yet or their far peers have not taken yet (see
   * `queuedBytes`); past it, the client holding the most is
   * dropped. `clients` times `queuedBytes` is far more than the 512 MiB docker-compose.yml gives the process, and each
   * byte counted costs about three in the process while clients come and go (every ~1.4 KiB message is a Buffer of its
   * own, with its objects): at 96 MiB, 256 clients that stop reading keep it near 400 MiB.
   */
  queuedTotalBytes: 96 * 1024 * 1024,
})

/**
 * The congestion window of the relay's one HyperDHT node: requests it may have out per 750 ms tick before the rest wait
 * in its queue, for every client together. dht-rpc's default (80) is sized for one app, and each listen's announcer pings
 * its 3 nodes every 3 s, about one request a second per listen, all at once after a restart. Measured on loopback with
 * the relay full (its own testnet, 20 s idle): listens / 12 left 400 to 900 pings waiting at 1,024 listens, and at 4,096
 * and 8,192 a queue of 20,000 to 42,000 that kept growing, its timeouts bringing refreshes that queue more; listens / 2
 * kept it empty (1,024 listens) or emptied it within seconds (8,192 at 2048). Never below dht-rpc's 80; at most 2048,
 * which the defaults reach (512 × 16 / 2 is past it) and which keeps their 8,192 listens moving: a relay set for more
 * is better split in two.
 */
export const relayWindow = ({ clients, listens }) => Math.min(2048, Math.max(80, Math.ceil(clients * listens / 2)))

/**
 * dht-relay 0.4.3 (its latest release) hands a browser the announce record where the browser expects the
 * record's relay addresses, so signing an announcement throws and nobody can reach a browser that listens.
 * The browser signs `{ publicKey, relayAddresses }` itself; this gives it the list it signs.
 */
/**
 * The browser signs its announcements, so a relay waiting for a signature from a browser that has gone
 * would wait forever (the server it closes on that browser's behalf never finishes unannouncing, and holds
 * on). A signature comes within `SIGN_MS` or while the browser is there, or not at all. `onLeave(fail)` calls `fail`
 * when the browser leaves (at once if it has) and returns what forgets it: a wait on the client's `gone` itself stayed
 * there for every signature after it came, until the browser left.
 * hyperdht's announcer also asks for one for a node whose answer had no token (seen with a few thousand listens through
 * one relay): dht-relay cannot encode that request, and a client whose message cannot be sent is dropped (guardProtocol),
 * every listen and dial with it. It is refused here, which fails that node's announcement only, as on a native node.
 */
const SIGN_MS = 10_000
const fixSign = (sign, onLeave) => sign && ((target, token, id, ann, keyPair) => {
  if (token?.byteLength !== 32 || id?.byteLength !== 32) return Promise.reject(new Error('No token'))
  let timer
  let forget = () => {}
  return Promise.race([
    sign(target, token, id, { peer: ann.peer.relayAddresses }, keyPair),
    new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error('No signature')), SIGN_MS)
      forget = onLeave(() => reject(new Error('The browser left')))
    }),
  ]).finally(() => { clearTimeout(timer); forget() })
})
const fixOptions = (options = {}, onLeave) => ({ ...options, signAnnounce: fixSign(options.signAnnounce, onLeave), signUnannounce: fixSign(options.signUnannounce, onLeave) })

/**
 * Whether the client holds the secret key of the key it asks to listen on. HyperDHT's own node does not check it: its
 * announcer sends every signature it is given and goes on when the nodes it announces to turn them all down, so a
 * listen on a key whose secret the client does not hold would still resolve, and hold the key on this relay's node.
 * Before that, the client signs an announcement over a token and a node id the relay draws at random (dht-relay's own
 * `signAnnounce`, no message of its own), checked as a HyperDHT node checks one. No node issued that token, so the
 * signature announces nothing anywhere; no node needs to answer, and the key is not held while the client signs.
 * A custodial client hands the relay its secret key, which signs the same way.
 */
const hyperdht = createRequire(require.resolve('hyperdht'))
const sodium = hyperdht('sodium-universal')
const { encode } = hyperdht('compact-encoding')
const { NS } = hyperdht('./lib/constants.js')
const { peer: peerEncoding } = hyperdht('./lib/messages.js')
const Persistent = hyperdht('./lib/persistent.js')
async function holdsKey(keyPair, options, onLeave) {
  const publicKey = keyPair?.publicKey
  if (!publicKey || publicKey.byteLength !== 32) return false
  const target = Buffer.alloc(32)
  sodium.crypto_generichash(target, publicKey)
  const token = randomBytes(32)
  const id = randomBytes(32)
  const ann = { peer: { publicKey, relayAddresses: [] }, refresh: null, signature: null }
  const sign = fixSign(options?.signAnnounce, onLeave) ?? Persistent.signAnnounce
  let signature
  try { signature = await sign(target, token, id, ann, keyPair) } catch { return false }
  if (!signature || signature.byteLength !== 64) return false
  const signable = Buffer.alloc(64)
  signable.set(NS.ANNOUNCE, 0)
  sodium.crypto_generichash_batch(signable.subarray(32), [target, id, token, encode(peerEncoding, ann.peer)])
  return sodium.crypto_sign_verify_detached(signature, signable, publicKey)
}
/**
 * Where a dial's stream goes. A far server that says it is open has HyperDHT connect the dial's UDX stream to the first
 * public address it names, whatever that is, and send it everything the client writes: through the relay, anyone could
 * have its node send UDP to any public host and port, from the relay's address. The public addresses a far server names
 * are dropped from its reply to a dial here, so HyperDHT connects to the address the DHT node that relayed the handshake
 * saw it at (an open server names that one itself). Its private ones stay: HyperDHT tries them only on a LAN, by a ping.
 * Every other way a dial connects follows a packet from the far peer. The relays a far server names go too: HyperDHT
 * keeps them for the next dial to that key and sends its handshake and lookup there first, wherever they are; without
 * them it keeps the DHT nodes it reached the far server through itself.
 *
 * The address "the DHT node saw it at" is only that node's word, though: a reply relayed by a DHT node carries the far
 * server's address as that node writes it, and a node run by whoever owns the dialled key writes any it likes, loopback
 * and LAN addresses of the relay's own host too. HyperDHT connects the stream there at once when the far server says it
 * is open or names no relays to holepunch through. A relayed reply has neither here: an open far server is taken as one
 * to wait for, which HyperDHT does when the relay's node names its own address (the far server connects to it, and the
 * stream goes where that packet came from), and holepunches otherwise. One that names no relays is passed on only to a
 * relay's node that names its address, with the DHT node that relayed it as its relay so HyperDHT waits there too: a
 * relay's node that names none could only send the stream to the address it was told, so that reply is dropped. A
 * reply that comes straight from the node that answered (unrelayed) has HyperDHT connect to that node, where it came from.
 */
const { isBogon } = hyperdht('bogon')
const { FIREWALL } = hyperdht('./lib/constants.js')
const Router = hyperdht('./lib/router.js')
const NoiseWrap = hyperdht('./lib/noise-wrap.js')
const noiseWrap = (keyPair, remotePublicKey) => new NoiseWrap(keyPair, remotePublicKey)
// A relayed reply's Noise message → the DHT node that relayed it, as HyperDHT's router hands it on.
const relayedReplies = new WeakMap()
const peerHandshake = Router.prototype.peerHandshake
Router.prototype.peerHandshake = async function (target, request, to) {
  const reply = await peerHandshake.call(this, target, request, to)
  if (reply.relayed) relayedReplies.set(reply.noise, to)
  return reply
}
const reached = (payload, relayedBy, open) => {
  if (!payload) return payload
  const own = {
    ...payload,
    ...(payload.addresses4?.length && { addresses4: payload.addresses4.filter(address => isBogon(address.host)) }),
    relayAddresses: null
  }
  if (!relayedBy) return own
  if (own.holepunch?.relays?.length) return { ...own, firewall: own.firewall === FIREWALL.OPEN ? FIREWALL.CONSISTENT : own.firewall }
  if (!open) return null
  return { ...own, firewall: FIREWALL.CONSISTENT, holepunch: { id: own.holepunch?.id ?? 0, relays: [{ relayAddress: relayedBy, peerAddress: relayedBy }] } }
}
const reachedOnly = create => (...args) => {
  const handshake = create(...args)
  // Whether the relay's node named its own address in the dial's request (HyperDHT's `c.firewall`).
  let open = false
  const send = handshake.send.bind(handshake)
  handshake.send = (payload, ...rest) => {
    open = payload?.firewall === FIREWALL.OPEN
    return send(payload, ...rest)
  }
  const recv = handshake.recv.bind(handshake)
  // NoiseWrap answers at once, the client's handshake (HandshakeProxy) in a promise.
  handshake.recv = (noise, ...rest) => {
    const relayedBy = relayedReplies.get(noise)
    const payload = recv(noise, ...rest)
    const pass = answer => reached(answer, relayedBy, open)
    return typeof payload?.then === 'function' ? payload.then(pass) : pass(payload)
  }
  return handshake
}

/**
 * hyperdht 6.36.0 refuses a listen on a key its node already listens on by comparing that key with every listening
 * server's: after a restart at the default limits, 8,192 listens at once made 33 million comparisons, a fifth of the
 * relay's CPU, its thread pegged while most listens missed a browser's 20 s. Each node now keeps its servers by key as
 * each takes one, and a listen looks its own up. A server holds its key, as hyperdht's walk read it, while it is in the
 * node's list and has the key: the list is checked on each look, so a server left in the map past that holds nothing.
 * `_listen` is hyperdht's own, the walk aside.
 */
const Server = hyperdht('./lib/server.js')
const Announcer = hyperdht('./lib/announcer.js')
const { unslabbedHash } = hyperdht('./lib/crypto.js')
const { NODE_DESTROYED, KEYPAIR_ALREADY_USED } = hyperdht('./lib/errors.js')
const safetyCatch = hyperdht('safety-catch')
const b4a = hyperdht('b4a')
// Node → hex public key → the server that took it last.
const keyHolders = new WeakMap()
const holdersOf = dht => {
  let holders = keyHolders.get(dht)
  if (!holders) keyHolders.set(dht, holders = new Map())
  return holders
}
const holderOf = (dht, publicKey) => {
  const server = keyHolders.get(dht)?.get(b4a.toString(publicKey, 'hex'))
  return server && server._keyPair && dht.listening.has(server) ? server : null
}
Server.prototype._listen = async function (keyPair, opts) {
  this.dht.listening.add(this)
  try {
    await this.dht.bind()
    if (this._closing) return
    if (holderOf(this.dht, keyPair.publicKey)) throw KEYPAIR_ALREADY_USED()
    this.target = unslabbedHash(keyPair.publicKey)
    this._keyPair = keyPair
    this._heldKey = b4a.toString(keyPair.publicKey, 'hex')
    holdersOf(this.dht).set(this._heldKey, this)
    this._announcer = new Announcer(this.dht, keyPair, this.target, opts)
    this.dht._router.set(this.target, {
      relay: null,
      record: this._announcer.record,
      onpeerhandshake: this._onpeerhandshake.bind(this),
      onpeerholepunch: this._onpeerholepunch.bind(this),
    })
    this._localAddresses().catch(safetyCatch)
    if (this.suspended) await this._announcer.suspend()
    await this._announcer.start()
  } catch (err) {
    await this._stopListening()
    this._gc()
    throw err
  }
  if (this._closing) return
  if (this.dht.destroyed) throw NODE_DESTROYED()
  if (this.pool) this.pool._attachServer(this)
  this.emit('listening')
}
// Out of the node's list, out of the map (unless another server has taken the key since).
const gc = Server.prototype._gc
Server.prototype._gc = function () {
  const holders = keyHolders.get(this.dht)
  if (this._heldKey && holders?.get(this._heldKey) === this) holders.delete(this._heldKey)
  return gc.call(this)
}
const listensOn = (dht, keyPair) => keyPair?.publicKey?.byteLength === 32 && holderOf(dht, keyPair.publicKey) !== null

/**
 * The DHT one client's relay session sees: listen and dial within its budget, nothing else. Topic lookups
 * and announcements are refused (Ghostly never uses them), so the relay is no open crawler. Past a limit
 * the client is dropped, and so is one that holds its slot with no listen open and no dial for `idleMs`.
 *
 * Every client shares the relay's one HyperDHT node, which refuses a second listen on a key it already listens
 * on (`KEYPAIR_ALREADY_USED`, whoever asked first). dht-relay 0.4.3 does not catch that rejection, so it would end
 * the process and every client with it. A listen the node refuses closes that server only: the client that holds
 * the key, and the asking client's other listens, go on. The asking client is told: dht-relay has no message for a
 * refusal and its client drops a `closed` for a server that has had no `listening`, so the server says `listening` at
 * no address (0.0.0.0:0, the browser's sign of a refusal), then `closed`. A listen by a client that does not sign for
 * the key (holdsKey) is refused the same way, before the node holds the key. Each listen and dial is also counted for
 * the client's address (`fromAddress`, see startRelay), over all its clients, closed ones too.
 */
function clientDht(dht, limits, drop, gone, log, wrote, fromAddress) {
  let listening = 0
  let listens = []
  let dials = []
  let idle = null
  // Once the client has gone, its servers still close one by one: none of them may arm the idle timer again.
  let left = false
  const watchIdle = () => {
    clearTimeout(idle)
    idle = left || listening > 0 ? null : setTimeout(() => drop('idle'), limits.idleMs)
  }
  watchIdle()
  // Every HyperDHT stream the relay holds for this client: its dials and the connections its servers get, taken or
  // not. dht-relay forgets some of them (a dial whose alias the client reuses, an incoming one the client never
  // takes) and would leave them open after the client has gone, outside every limit; they all close with it. While
  // it stays, it holds at most `streams` of them: a dial past that drops it, an incoming one past that is closed.
  // dht-relay writes each of them what the client sends and never looks at what it returns: after each write, `wrote`
  // weighs what the stream holds (see unsent).
  const streams = new Set()
  const hold = stream => {
    if (left || streams.size >= limits.streams) { stream.destroy(); return stream }
    streams.add(stream)
    stream.once('close', () => streams.delete(stream))
    const write = stream.write
    stream.write = function (...args) {
      const ok = write.apply(this, args)
      wrote(stream)
      return ok
    }
    return stream
  }
  // The signatures waiting on this client (fixSign): each fails when it leaves.
  const signing = new Set()
  const onLeave = fail => {
    if (left) { fail(); return () => {} }
    signing.add(fail)
    return () => signing.delete(fail)
  }
  void gone.then(() => {
    clearTimeout(idle)
    left = true
    for (const stream of streams) stream.destroy()
    streams.clear()
    for (const fail of signing) fail()
    signing.clear()
  })
  return new Proxy(dht, {
    get(target, prop) {
      if (prop === 'createServer') return (options, onconnection) => {
        const now = monotonicNow()
        listens = listens.filter(at => now - at < 60_000)
        if (listens.push(now) > limits.listensPerMinute) { drop('listen rate'); throw new Error('Listen rate reached') }
        if (!fromAddress('listens', now)) { drop('address listen rate'); throw new Error('Listen rate reached') }
        if (++listening > limits.listens) { drop('listen limit'); throw new Error('Listen limit reached') }
        watchIdle()
        const server = target.createServer({ ...options, createHandshake: untracked(options?.createHandshake) }, onconnection)
        const listen = server.listen.bind(server)
        server.listen = async (keyPair, listenOptions) => {
          try {
            // A key the node already listens on is refused by the node itself (KEYPAIR_ALREADY_USED), at once: no signature asked.
            const held = listensOn(target, keyPair) || await holdsKey(keyPair, listenOptions, onLeave)
            // Closed while it signed (the client let go of it, or left): a listen now would stay in the node's list.
            if (server._closing || left) return
            if (!held) throw Object.assign(new Error('The client did not sign for this key'), { code: 'unsigned' })
            return await listen(keyPair, fixOptions(listenOptions, onLeave))
          } catch (error) {
            log('refused listen', error?.code ?? 'error')
            server.address = () => ({ publicKey: keyPair?.publicKey, host: '0.0.0.0', port: 0 })
            server.emit('listening')
            void server.close().catch(() => {})
          }
        }
        server.once('close', () => { listening--; watchIdle() })
        server.on('connection', hold)
        return server
      }
      if (prop === 'connect') return (publicKey, options) => {
        const now = monotonicNow()
        dials = dials.filter(at => now - at < 60_000)
        if (dials.push(now) > limits.connectsPerMinute) { drop('dial limit'); throw new Error('Dial limit reached') }
        if (!fromAddress('dials', now)) { drop('address dial limit'); throw new Error('Dial limit reached') }
        if (streams.size >= limits.streams) { drop('stream limit'); throw new Error('Stream limit reached') }
        watchIdle()
        return hold(target.connect(publicKey, { ...options, createHandshake: reachedOnly(untracked(options?.createHandshake) ?? noiseWrap) }))
      }
      if (prop === 'lookup' || prop === 'announce' || prop === 'lookupAndUnannounce' || prop === 'unannounce') return () => {
        drop('topic query'); throw new Error('Topic queries are not relayed')
      }
      const value = Reflect.get(target, prop)
      return typeof value === 'function' ? value.bind(target) : value
    },
  })
}

/**
 * Bytes a HyperDHT stream holds toward its far peer that the far peer has not taken yet: what waits in the stream itself
 * (all of it while a dial has not opened), in its UDX stream, and in the writes that UDX stream has handed to its native
 * side, each held until the far end acks it (udx-native's `_wreqs`; its buffers are not copied). That far end sets the
 * pace, and dht-relay 0.4.3 writes on whatever the stream says: unbounded, a far peer that stops acking has the relay
 * hold everything its client sends. A stream is weighed after every write, so this costs the same however much it holds.
 */
const unsent = stream => {
  let bytes = stream._writableState?.buffered ?? 0
  const raw = stream.rawStream
  if (!raw) return bytes
  return bytes + (raw._writableState?.buffered ?? 0) + (raw._unacked ?? 0)
}

/**
 * What each UDX stream has handed to its native side and not had acked yet (`_unacked`), counted as each write goes down
 * and as its ack comes: going over its writes after each one cost the relay the square of them. UDX batches small writes
 * while its far end does not ack, and 100,000 writes of 16 bytes had it look at 747 million buffers, the whole relay
 * stalled for 0.4 s. udx-native hands its native side `_onack` as each stream is made, so the prototype's is replaced
 * here, before the relay's node makes any. An ack frees exactly what its write held (its `buffer` or `buffers`, which
 * udx-native drops then); a write the native side refuses (not connected) throws before it is counted.
 */
const dhtRpc = createRequire(hyperdht.resolve('dht-rpc'))
const UDXStream = dhtRpc('udx-native/lib/stream.js')
const writeBytes = write => {
  if (write.buffer) return write.buffer.byteLength
  let bytes = 0
  if (write.buffers) for (const buffer of write.buffers) bytes += buffer.byteLength
  return bytes
}
const handDown = UDXStream.prototype._writev
UDXStream.prototype._writev = function (buffers, cb) {
  let bytes = 0
  for (const buffer of buffers) bytes += buffer.byteLength
  this._unacked = (this._unacked ?? 0) + bytes
  try { return handDown.call(this, buffers, cb) } catch (error) { this._unacked -= bytes; throw error }
}
const acked = UDXStream.prototype._onack
UDXStream.prototype._onack = function (id) {
  const write = this._wreqs[id]
  if (write) this._unacked = Math.max(0, (this._unacked ?? 0) - writeBytes(write))
  return acked.call(this, id)
}

/**
 * dht-rpc 6.28.0 hands each reply to its request by walking `inflight`, every request the node has out or waiting in its
 * queue, and finds a request it destroys (its last timeout) with indexOf over the same list. A relay full to its limits
 * has thousands there (each listen's keep-alives, a restart's lookups and announcements): after a restart the two walks
 * took a third of the relay's CPU, its thread pegged while most listens missed a browser's 20 s. `inflight` now keeps
 * each request's slot and the requests of each tid (tids wrap at 65,536, so two may share one), and a reply goes to the
 * request of its tid sent to the node that answers, a destroy to its slot, at once. Everything else dht-rpc does with the
 * list is unchanged.
 *
 * A full relay has about as many requests in flight as there are tids, most waiting in the queue, so a new request nearly
 * always shares its tid with an older one sent to another node. dht-rpc hands a reply to the first request of its tid it
 * finds: after a restart at the default limits, one reply in six went to a request sent elsewhere, that lookup taking
 * another target's closest nodes while the request the reply was for timed out and went again. A reply from a node none
 * of its tid's requests went to (a server answers a handshake from its own socket) still goes to the oldest.
 */
class Inflight extends Array {
  // tid → its requests in flight, oldest first.
  tids = new Map()
  push(request) {
    if (!requestPatched) patchRequest(Object.getPrototypeOf(request))
    request._slot = this.length
    super.push(request)
    const same = this.tids.get(request.tid)
    if (same) same.push(request)
    else this.tids.set(request.tid, [request])
    return this.length
  }
  pop() {
    if (!this.length) return undefined
    const request = super.pop()
    request._slot = -1
    const same = this.tids.get(request.tid)
    if (same.length === 1) this.tids.delete(request.tid)
    else same.splice(same.indexOf(request), 1)
    return request
  }
  indexOf(request) {
    return request?._slot >= 0 && this[request._slot] === request ? request._slot : -1
  }
  // The request into the last slot, the last one into its: dht-rpc then pops it.
  toLast(request) {
    const i = this.indexOf(request)
    const last = this.length - 1
    if (i === -1 || i === last) return
    this[i] = this[last]
    this[i]._slot = i
    this[last] = request
    request._slot = last
  }
  // The request of `tid` sent to `from`, or the oldest of that tid.
  first(tid, from) {
    const same = this.tids.get(tid)
    if (!same || same.length === 1) return same?.[0]
    return same.find(request => request.to.port === from.port && request.to.host === from.host) ?? same[0]
  }
}
const IO = dhtRpc('./lib/io.js')
// dht-rpc sets an empty list in the constructor; this keeps an Inflight in its place.
Object.defineProperty(IO.prototype, 'inflight', {
  set(list) {
    const inflight = new Inflight()
    for (const request of list) inflight.push(request)
    Object.defineProperty(this, 'inflight', { value: inflight, writable: true, enumerable: true, configurable: true })
  },
})
let requestPatched = false
// dht-rpc's Request is not exported: patched from the first one made.
function patchRequest(proto) {
  requestPatched = true
  const destroy = proto.destroy
  proto.destroy = function (error) {
    if (!this.destroyed && this._io.inflight instanceof Inflight) this._io.inflight.toLast(this)
    return destroy.call(this, error)
  }
}
const c = dhtRpc('compact-encoding')
const peer = dhtRpc('./lib/peer.js')
const RESPONSE_ID = (0b0001 << 4) | 0b11
// dht-rpc's own decodeReply and validateId.
function decodeReply(from, state) {
  try {
    const flags = c.uint.decode(state)
    const tid = c.uint16.decode(state)
    const to = peer.ipv4.decode(state)
    const id = flags & 1 ? c.fixed32.decode(state) : null
    const token = flags & 2 ? c.fixed32.decode(state) : null
    const closerNodes = flags & 4 ? peer.ipv4Array.decode(state) : null
    const error = flags & 8 ? c.uint.decode(state) : 0
    const value = flags & 16 ? c.buffer.decode(state) : null
    if (id !== null) {
      const expected = peer.id(from.host, from.port)
      from.id = b4a.equals(expected, id) ? expected : null
    }
    return { tid, rtt: 0, from, to, token, closerNodes, error, value }
  } catch {
    return null
  }
}
const onmessage = IO.prototype.onmessage
// A request goes to dht-rpc's own; a reply as dht-rpc 6.28.0 handles it, found by its tid.
IO.prototype.onmessage = function (socket, buffer, { host, port }) {
  if (buffer[0] !== RESPONSE_ID || !(this.inflight instanceof Inflight)) return onmessage.call(this, socket, buffer, { host, port })
  if (buffer.byteLength < 2 || !(port > 0 && port < 65536) || this.suspended === true) return
  const from = { id: null, host, port }
  const res = decodeReply(from, { start: 1, end: buffer.byteLength, buffer })
  if (res === null) return
  const req = this.inflight.first(res.tid, from)
  if (!req) return
  const external = socket !== (this.firewalled ? this.clientSocket : this.serverSocket)
  res.rtt = Date.now() - req._timestamp
  if (this._adt && req.sent <= 2) this._adt.put(`${req.to.host}:${req.to.port}`, res.rtt)
  this.inflight.toLast(req)
  this.inflight.pop()
  if (req.session) req.session._detach(req)
  if (req._timeout) {
    clearTimeout(req._timeout)
    req._timeout = null
  }
  this.congestion.recv()
  if (req.internal && req.command < this.stats.commands.length) this.stats.commands[req.command].rx++
  this.stats.requests.active--
  this.stats.requests.responses++
  this.onresponse(res, external)
  req.onresponse(res, req)
}

/**
 * dht-relay 0.4.3 tells a browser that one of its incoming streams failed with a message it cannot encode
 * (no `paired`, so it encodes a missing alias), and the throw comes out of an event handler: one browser
 * closing a stream with an error would take the whole relay down. The browser keys incoming streams by the
 * relay's alias, so the message is a paired one. Any other message that cannot be sent drops that client,
 * never the process.
 */
function guardProtocol(protocol, drop) {
  for (const [name, message] of Object.entries(protocol)) {
    if (!message || typeof message.send !== 'function') continue
    const send = message.send.bind(message)
    message.send = m => {
      if (name === 'destroy' && m && m.paired === undefined && m.remoteAlias === undefined) m = { ...m, paired: true }
      try { return send(m) } catch { drop(`unsendable ${name}`) }
    }
  }
}

/**
 * protomux hands every error a client's messages raise (one it cannot decode, a throw in dht-relay's handler for it) to
 * safety-catch, which throws a TypeError or a RangeError again where nothing catches it: one client's message would end
 * the process and every client with it. The client's own mux now drops that client only.
 *
 * A client opens one session, dht-relay's, and protomux keeps a slot for every session a client opens (a rejected one
 * too) until it leaves: one that opens a second is dropped, the rest of what it sent read as nothing.
 */
function guardMux(mux, drop) {
  const fail = error => {
    drop('protocol error')
    mux._destroying = true
    mux.stream.destroy(error)
  }
  mux._safeDestroy = fail
  mux._safeDestroyBound = fail
  mux._warn = error => mux.stream.emit('warning', error)
  const onopensession = mux._onopensession.bind(mux)
  let opened = false
  mux._onopensession = state => {
    if (!opened) {
      opened = true
      return onopensession(state)
    }
    if (!mux._destroying) {
      drop('sessions')
      mux._destroying = true
      mux.stream.destroy()
    }
    return null
  }
}

// Not in the package's exports: loaded by path, the same module dht-relay itself uses (0.4.3 is pinned).
const { HandshakeProxy } = require(join(dirname(require.resolve('@hyperswarm/dht-relay')), 'lib', 'handshake-proxy.js'))

/**
 * dht-relay 0.4.3 keeps every handshake it makes for a client (each dial, each connection one of its servers gets) in
 * a map it frees only when the handshake is denied, and every signature it asks the client for in another it never
 * frees: both grow for as long as the client's WebSocket stays open. A handshake is now in its map only while it
 * waits for the client's answer, for at most `handshakeMs` and `handshakes` at once, and a signature only until it
 * comes or `SIGN_MS` has passed. The map is there only to route those answers back.
 */
const untracked = create => create && ((...args) => {
  const handshake = create(...args)
  handshake._node._handshakes.delete(handshake._id)
  return handshake
})
/**
 * Why a handshake may not wait on its client now (a word for the log), or null. The connections a client's servers
 * get are started by whoever knows the key, so one contact dialling its own chat over and over would fill the client's
 * whole `handshakes` and leave its other chats unreachable and its dials refused. A server's incoming handshakes take at
 * most a quarter of it, and all servers' together leave that quarter to the client's dials.
 */
function crowded(handshake, handshakes, limits) {
  if (handshakes.size >= limits.handshakes) return 'limit'
  // A dial's handshake has no server.
  if (handshake._serverAlias == null) return null
  const quarter = Math.floor(limits.handshakes / 4)
  let incoming = 0
  let server = 0
  for (const other of handshakes.values()) {
    if (other._serverAlias == null) continue
    incoming++
    if (other._serverAlias === handshake._serverAlias) server++
  }
  if (server >= Math.max(1, quarter)) return 'listen share'
  if (incoming >= limits.handshakes - quarter) return 'incoming'
  return null
}
const roundTrip = original => function (payload) {
  const handshakes = this._node._handshakes
  const limits = this._node._limits ?? DEFAULT_LIMITS
  const why = crowded(this, handshakes, limits)
  if (why) {
    this._node._refused?.('refused handshake', why)
    return Promise.reject(new Error('Too many handshakes'))
  }
  handshakes.set(this._id, this)
  // Out of the map as the answer comes (or the wait ends), not once the race settles a few microtasks later: dht-relay
  // hands every answer with this id to a handshake in the map, and the same answer twice in one batch from the client
  // reached a handshake whose answer slot the first had emptied.
  const forget = () => { if (handshakes.get(this._id) === this) handshakes.delete(this._id) }
  const answer = original.call(this, payload)
  const onAnswer = this._onNoiseReply
  this._onNoiseReply = message => { forget(); onAnswer(message) }
  let timer
  return Promise.race([
    answer,
    new Promise((_, reject) => {
      timer = setTimeout(() => { forget(); this._onNoiseReply = null; reject(new Error('No handshake answer')) }, limits.handshakeMs)
    }),
  ]).finally(() => {
    clearTimeout(timer)
    forget()
  })
}
HandshakeProxy.prototype.send = roundTrip(HandshakeProxy.prototype.send)
class Signatures extends Map {
  set(id, { resolve }) {
    const timer = setTimeout(() => this.delete(id), SIGN_MS)
    timer.unref?.()
    return super.set(id, { timer, resolve: signature => { this.delete(id); resolve(signature) } })
  }
  delete(id) {
    clearTimeout(super.get(id)?.timer)
    return super.delete(id)
  }
  clear() {
    for (const id of [...this.keys()]) this.delete(id)
  }
}
/**
 * Each server dht-relay 0.4.3 runs for a client waits for the client's stream to close (to close itself) and never
 * stops waiting once it has closed: every server the client had ever opened stayed in memory, 3 to 6 KiB each, until
 * the client left. A server now stops waiting when it closes.
 */
class Servers extends Map {
  set(alias, proxy) {
    proxy._server.once('close', () => proxy._protocol._stream.off('close', proxy._onStreamClose))
    return super.set(alias, proxy)
  }
}
function bound(node, limits, gone, refused) {
  node._limits = limits
  node._refused = refused
  const signatures = new Signatures()
  for (const [id, signature] of node._signatures) signatures.set(id, signature)
  node._signatures = signatures
  const servers = new Servers()
  for (const [alias, proxy] of node._servers) servers.set(alias, proxy)
  node._servers = servers
  void gone.then(() => { signatures.clear(); node._handshakes.clear() })
}

/**
 * A dial sends its handshake through several DHT nodes at once (hyperdht's `findPeer` runs two in parallel, three
 * when it remembers the nodes of an earlier connection to that key), and each one brings back the server's reply.
 * hyperdht reads only the first, but its check comes after `recv`, and a browser's `recv` is a round trip: every
 * reply reaches the browser. dht-relay 0.4.3 keeps one reply slot per handshake, and the browser's Noise state
 * throws on a second message, so the dial hangs until the browser gives up. It happened on every dial after the
 * first to the same key through one relay (a contact reached again, or after a reload). A dialling handshake now
 * passes on its first reply only; the others get `null`, which hyperdht takes as "nothing to do".
 */
const recvHandshake = roundTrip(HandshakeProxy.prototype.recv)
HandshakeProxy.prototype.recv = function (payload) {
  if (!this._isInitiator) return recvHandshake.call(this, payload)
  if (this._received) return Promise.resolve(null)
  this._received = true
  return recvHandshake.call(this, payload)
}

/**
 * A custodial client (it hands the relay its secret key) runs no handshake of its own: HyperDHT runs it on the relay and
 * asks the client's firewall whether to take each connection, and dht-relay 0.4.3 waits for that answer with no end.
 * HyperDHT holds the handshake, its Noise state and the far peer's request until it comes, so a client that never
 * answers would have the relay hold every handshake anyone sent its key. Its answer now counts as the handshakes above
 * do: denied after `handshakeMs`, and one asked for only within the client's share of `handshakes` (a server's quarter,
 * all servers' together leaving a quarter to its dials), else denied without asking.
 */
const { FirewallProxy } = require(join(dirname(require.resolve('@hyperswarm/dht-relay')), 'lib', 'firewall-proxy.js'))
function firewallCrowded(firewall, limits) {
  // As crowded: a server gets at least one, and the dials keep a whole quarter only (none of 1 to 3, so one comes in).
  const quarter = Math.floor(limits.handshakes / 4)
  if (firewall._requests.size >= Math.max(1, quarter)) return 'listen share'
  let waiting = 0
  for (const server of firewall._node._servers.values()) waiting += server._firewall?._requests.size ?? 0
  return waiting >= limits.handshakes - quarter ? 'incoming' : null
}
Object.defineProperty(FirewallProxy.prototype, '_deny', {
  // dht-relay sets its own `_deny` in the constructor; this keeps a bounded one in its place.
  set(deny) {
    Object.defineProperty(this, '_deny', {
      value: (...args) => {
        const limits = this._node._limits ?? DEFAULT_LIMITS
        const why = firewallCrowded(this, limits)
        if (why) {
          this._node._refused?.('refused handshake', why)
          return Promise.resolve(true)
        }
        const answer = deny(...args)
        // deny() has just put its request last in the map: answered as a deny once the wait is over.
        const id = [...this._requests.keys()].at(-1)
        const timer = setTimeout(() => this._requests.get(id)?.(true), limits.handshakeMs)
        return answer.finally(() => clearTimeout(timer))
      },
    })
  },
})

/**
 * The address a client counts against. Behind Cloudflare (`cloudflare`), `CF-Connecting-IP`, which its edge writes
 * over the client's. Behind `proxies` reverse proxies (a tunnel, nginx), the entry that many from the end of
 * `X-Forwarded-For` (the ones before it are the client's to write). Otherwise, or without the header, the socket's.
 */
export function addressOf(request, options = {}) {
  return forwardedAddress(request, options) ?? request.socket.remoteAddress ?? 'unknown'
}

/**
 * Whether an address is loopback, private or link-local: where a reverse proxy on the same host or network connects
 * from. Clients refused at their address's limit from one of these, with no proxy setting, are likely one proxy's.
 */
const NEARBY = new BlockList()
for (const [network, prefix, type] of [['127.0.0.0', 8, 'ipv4'], ['10.0.0.0', 8, 'ipv4'], ['172.16.0.0', 12, 'ipv4'], ['192.168.0.0', 16, 'ipv4'], ['169.254.0.0', 16, 'ipv4'], ['100.64.0.0', 10, 'ipv4'], ['::1', 128, 'ipv6'], ['fc00::', 7, 'ipv6'], ['fe80::', 10, 'ipv6']]) NEARBY.addSubnet(network, prefix, type)
export const nearbyAddress = address => isIP(address ?? '') > 0 && NEARBY.check(address, isIPv6(address) ? 'ipv6' : 'ipv4')

/** The client's address from the header `proxies` or `cloudflare` says to read (see addressOf), or null without it. */
export function forwardedAddress(request, { proxies = 0, cloudflare = false } = {}) {
  if (cloudflare) {
    const header = request.headers['cf-connecting-ip']
    const connecting = String(Array.isArray(header) ? header[0] : header ?? '').trim()
    if (connecting) return connecting
  }
  if (!proxies) return null
  const hops = forwardedHops(request)
  return hops.length >= proxies ? hops[hops.length - proxies] : null
}

/** The entries of a request's `X-Forwarded-For`, in order (none without the header). */
export function forwardedHops(request) {
  const header = request.headers['x-forwarded-for']
  return (Array.isArray(header) ? header.join(',') : header ?? '').split(',').map(item => item.trim()).filter(Boolean)
}

/**
 * The line for a request with `entries` X-Forwarded-For entries, fewer than GHOSTLY_RELAY_PROXIES (`proxies`) or than
 * any request before: the setting names more proxies than write the header. Until then a client writing the header
 * itself could choose the address it counted as; from then on the relay reads only as deep as `entries`. The push relay's.
 */
export function fewerHops(entries, proxies) {
  const before = 'until now a client writing the header itself could choose the address it counts as'
  if (!entries) return `requests arrive without X-Forwarded-For though GHOSTLY_RELAY_PROXIES is set: ${before}; from now on the header is ignored and each counts as the proxy, so have the proxy write it or leave the setting out`
  return `requests carry ${entries} X-Forwarded-For ${entries === 1 ? 'entry' : 'entries'} though GHOSTLY_RELAY_PROXIES is ${proxies}: ${before}; from now on each counts by entry ${entries} from the end, so set it to the number of proxies that write the header`
}

/**
 * What `clientsPerAddress` counts: an IPv4 address as it is (an IPv4-mapped IPv6 one too), an IPv6 address by its
 * /64, the block one subscriber usually holds whole. A port some proxies write with it (`203.0.113.7:51234`,
 * `[2001:db8::1]:51234`) and IPv6 brackets are dropped first: each connection has a new port, so keyed with it the
 * limit never applies. The push relay's `rateKey`; the two services ship separately.
 */
export function addressKey(address) {
  address = /^\[([^\]]+)\](?::\d+)?$/.exec(address)?.[1] ?? /^(\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3}):\d{1,5}$/.exec(address)?.[1] ?? address
  if (!address.includes(':')) return address
  // The eight groups, whichever way the address is written: zone dropped, a dotted IPv4 tail as its two groups, `::`
  // filled with zeros. An IPv4-mapped one (`::ffff:192.0.2.1`, `::ffff:c000:201`, `0:0:0:0:0:ffff:...`) is its IPv4.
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

/**
 * The /`bits` prefix (48 or 56) holding an addressKey's IPv6 /64: one subscriber is often given a whole /48 or /56, so
 * many /64s cost no more than one. Any other key (an IPv4 address) is its own.
 */
export function prefixKey(key, bits) {
  const groups = /^([0-9a-f]{1,4}):([0-9a-f]{1,4}):([0-9a-f]{1,4}):([0-9a-f]{1,4})::\/64$/.exec(key)?.slice(1)
  if (!groups || bits >= 64) return key
  if (bits <= 48) return `${groups.slice(0, 3).join(':')}::/48`
  return `${groups.slice(0, 3).join(':')}:${(parseInt(groups[3], 16) & 0xff00).toString(16)}::/56`
}

/** An addressKey's /48, its /56 and itself (prefixKey), widest first: an IPv4 address is its own at each. */
export const prefixesOf = key => [prefixKey(key, 48), prefixKey(key, 56), key]

/**
 * The clients each /48 holds, by its /56s and theirs by their /64s (prefixesOf), counted as clients come and go: a full
 * relay looks for the heaviest prefix on every upgrade it is sent, refused ones too, so grouping every holder anew there
 * would let a client that already holds its share keep the relay busy at a fraction of the upgrades.
 */
export function prefixShares () {
  // /48 → { size, inner: /56 → { size, inner: /64 → its clients } }. A /64's clients are the Map the relay keeps for
  // it (oldest first), so its size is read from there.
  const wide = new Map()
  const most = groups => {
    let heaviest = null
    for (const group of groups) if (!heaviest || group.size > heaviest.size) heaviest = group
    return heaviest
  }
  // A prefix's /64 holding the most, in plain loops: a /48 holding the relay is 512 /64s to look through on an upgrade.
  const mostSixtyFour = group => {
    if (!group.inner) return group
    let heaviest = null
    for (const middle of group.inner.values()) {
      if (!middle.inner) { if (!heaviest || middle.size > heaviest.size) heaviest = middle; continue }
      for (const held of middle.inner.values()) if (!heaviest || held.size > heaviest.size) heaviest = held
    }
    return heaviest
  }
  return {
    /** One more client from `prefixes`, whose /64's clients are `held`. */
    gain ([p48, p56, p64], held) {
      let outer = wide.get(p48)
      if (!outer) wide.set(p48, outer = { size: 0, inner: new Map() })
      let middle = outer.inner.get(p56)
      if (!middle) outer.inner.set(p56, middle = { size: 0, inner: new Map() })
      outer.size++; middle.size++
      middle.inner.set(p64, held)
    },
    /** One client fewer from `prefixes`, already gone from its /64's clients. */
    lose ([p48, p56, p64]) {
      const outer = wide.get(p48)
      const middle = outer.inner.get(p56)
      outer.size--; middle.size--
      if (!middle.inner.get(p64).size) middle.inner.delete(p64)
      if (!middle.size) outer.inner.delete(p56)
      if (!outer.size) wide.delete(p48)
    },
    /**
     * The clients (of one /64) to take one from for a newcomer from `prefixes`, or null: at each width, from the widest
     * in, the prefix holding the most, if it would still hold more than the newcomer's own after; else the same within
     * the newcomer's own prefix. Of the prefix found, its /64 holding the most.
     */
    heaviest (prefixes) {
      let level = wide
      for (const prefix of prefixes) {
        const own = level.get(prefix)
        const found = most(level.values())
        if (found && found.size > (own?.size ?? 0) + 1) return mostSixtyFour(found)
        if (!own?.inner) return null
        level = own.inner
      }
      return null
    },
  }
}

/**
 * The relay's lines about refusals and drops (`refused address`, `refused listen KEYPAIR_ALREADY_USED`, `dropped idle`):
 * the first `most` of each kind in a minute, then, once a minute while it goes on, one line with how many were left out
 * (`refused address (812 more this minute, not logged)`). A client repeating what it is refused for would otherwise write
 * a line per attempt, thousands a second, and rotate the whole log away. The push relay's refusalLog, with a few lines.
 * `explain` names what a kind means (limitReasons): it goes on the kind's first line only, the short ones follow it.
 */
export function refusalLines (log, { most = 5, explain = new Map() } = {}) {
  // Kind → lines written and lines left out since the last flush. Present: the kind has had a line in this minute.
  const kinds = new Map()
  return {
    line: (...words) => {
      const kind = words.join(' ')
      const seen = kinds.get(kind) ?? { shown: 0, more: 0 }
      kinds.set(kind, seen)
      if (seen.shown < most) {
        const reason = seen.shown++ === 0 ? explain.get(kind) : undefined
        if (reason) log(`${kind}:`, reason)
        else log(...words)
      } else seen.more++
    },
    flush: () => {
      for (const [kind, seen] of kinds) {
        // A kind still going on keeps its lines spent: one line a minute from it while it lasts.
        if (seen.more) { log(kind, `(${seen.more} more this minute, not logged)`); seen.more = 0; seen.shown = most } else kinds.delete(kind)
      }
    },
  }
}

const seconds = ms => ms % 1000 ? `${ms} ms` : `${ms / 1000} s`
const counted = (count, word) => `${count} ${count === 1 ? word : `${word}s`}`
const mebibytes = bytes => bytes % (1024 * 1024) ? `${bytes} bytes` : `${bytes / 1024 / 1024} MiB`

/**
 * Each limit's log kind (`refused address`, `dropped idle`), with the limit it reached and the setting that moves it,
 * for its first line: `refused address: 16 clients from one address (GHOSTLY_RELAY_CLIENTS_PER_ADDRESS)`. An operator
 * whose users cannot connect reads the setting to change there, not in this file.
 */
export function limitReasons (limits) {
  // As crowded counts them: a key's share at least one, the dials' a whole quarter only.
  const quarter = Math.floor(limits.handshakes / 4)
  return new Map([
    ['refused full', `${counted(limits.clients, 'client')} (${limitVariable('clients')})`],
    ['refused address', `${counted(limits.clientsPerAddress, 'client')} from one address (${limitVariable('clientsPerAddress')})`],
    ['dropped room', `the oldest client of the address holding the most, for a newcomer on a relay full at ${counted(limits.clients, 'client')} (${limitVariable('clients')})`],
    ['dropped idle', `no listen and no dial for ${seconds(limits.idleMs)} (${limitVariable('idleMs')})`],
    ['dropped no pong', `no answer to the last ping by the next, ${seconds(limits.pingMs)} later (${limitVariable('pingMs')})`],
    ['dropped listen rate', `${counted(limits.listensPerMinute, 'listen')} a minute (${limitVariable('listensPerMinute')})`],
    ['dropped listen limit', `${counted(limits.listens, 'key')} listened on at once (${limitVariable('listens')})`],
    ['dropped dial limit', `${counted(limits.connectsPerMinute, 'dial')} a minute (${limitVariable('connectsPerMinute')})`],
    ['dropped address listen rate', `${counted(limits.listensPerMinute * limits.clientsPerAddress, 'listen')} a minute from one address (${limitVariable('listensPerMinute')} × ${limitVariable('clientsPerAddress')})`],
    ['dropped address dial limit', `${counted(limits.connectsPerMinute * limits.clientsPerAddress, 'dial')} a minute from one address (${limitVariable('connectsPerMinute')} × ${limitVariable('clientsPerAddress')})`],
    ['dropped stream limit', `${counted(limits.streams, 'stream')} open at once (${limitVariable('streams')})`],
    ['dropped queue', `${mebibytes(limits.queuedBytes)} waiting for the client and its far peers (${limitVariable('queuedBytes')})`],
    ['closed far queue', `a far peer leaving half of ${mebibytes(limits.queuedBytes)} untaken on one stream (${limitVariable('queuedBytes')})`],
    ['dropped queue total', `${mebibytes(limits.queuedTotalBytes)} waiting over all clients, the one holding the most dropped (${limitVariable('queuedTotalBytes')})`],
    ['refused handshake limit', `${counted(limits.handshakes, 'handshake')} waiting on one client (${limitVariable('handshakes')})`],
    ['refused handshake listen share', `${counted(Math.max(1, quarter), 'incoming handshake')} waiting on one key, a quarter of ${limitVariable('handshakes')}`],
    ['refused handshake incoming', `${counted(limits.handshakes - quarter, 'incoming handshake')} waiting on one client, the rest of ${limitVariable('handshakes')} kept for its dials`],
    ['dropped message size', `${counted(limits.payloadBytes, 'byte')} in one message (${limitVariable('payloadBytes')})`],
    ['dropped message fragments', `${counted(limits.messageFragments, 'fragment')} of one message (${limitVariable('messageFragments')})`],
  ])
}

/**
 * The limit ws closed a client's socket for, as its drop's kind (limitReasons): a message past `payloadBytes` (1009),
 * or in more than `messageFragments` pieces (1008). Undefined for any other error, a broken connection.
 */
const MESSAGE_LIMITS = { WS_ERR_UNSUPPORTED_MESSAGE_LENGTH: 'message size', WS_ERR_TOO_MANY_BUFFERED_PARTS: 'message fragments' }
const messageLimit = error => Object.hasOwn(MESSAGE_LIMITS, error?.code) ? MESSAGE_LIMITS[error.code] : undefined

/** How often one address may have a client dropped to make room for its own on a full relay (see makeRoom). */
const ROOM_MS = 10_000

/**
 * Connections one address (an IPv6 /64, see addressKey) may hold that have not sent a whole request's headers yet. A
 * browser sends its upgrade as it connects; a proxy in front sends each one's at once too.
 */
export const WAITING_PER_ADDRESS = 64

/**
 * Closes a connection of `server` that has not sent a whole request's headers within `requestMs` of connecting, and
 * one past WAITING_PER_ADDRESS from an address when `capped`: Node's own timeouts start only once a request line is
 * in, so a connection that sent nothing was held for ever, and enough of them took every file descriptor the process
 * had. Behind a proxy each connection comes from the proxy, which reads a request before it connects: not capped.
 * The push and Pkarr relays have the same; the services ship separately.
 */
function awaitFirstRequest(server, requestMs, capped) {
  // address -> its connections with no request yet; socket -> what counts it out of there
  const waiting = new Map()
  const settles = new WeakMap()
  server.on('connection', socket => {
    const key = addressKey(socket.remoteAddress ?? 'unknown')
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

/**
 * Starts a relay: an HTTP server whose WebSocket upgrades each carry one browser's HyperDHT (dht-relay,
 * non-custodial: the browser keeps its keys and runs the Noise handshake and the encrypted stream itself;
 * the relay moves handshake messages and ciphertext). `GET /healthz` answers with the node's state, never a count,
 * 503 while its routing table is empty; `stats()` has the counts.
 *
 * options: port, host, bootstrap (host:port list), testnet (size of an in-process HyperDHT network, for tests
 * and e2e), limits, origins (allowed `Origin` values, see originOf; empty allows any), proxies, cloudflare (see addressOf), log.
 */
export async function startRelay(options = {}) {
  const limits = { ...DEFAULT_LIMITS, ...options.limits }
  // Each message waiting for a client is a small Buffer, and Node cuts small Buffers out of shared slabs (8 KiB, 64 KiB
  // from Node 26): one waiting message keeps its whole slab, with the other clients' messages in it, so dropping a
  // client freed almost nothing and `queuedTotalBytes` bounded only a part of what the process held. Unpooled, a
  // dropped client's messages are freed with it.
  Buffer.poolSize = 0
  const log = options.log ?? (() => {})
  let testnet = null
  let bootstrap = options.bootstrap ?? []
  if (options.testnet) {
    const { default: createTestnet } = await import('hyperdht/testnet.js')
    testnet = await createTestnet(options.testnet, { host: '127.0.0.1' })
    bootstrap = testnet.bootstrap.map(node => `${node.host}:${node.port}`)
  }
  const loopback = bootstrap.length > 0 && bootstrap.every(node => /^(127\.0\.0\.1|localhost):\d+$/.test(String(node)))
  // A new node counts itself firewalled until its first network check, about 20 minutes in (dht-rpc's STABLE_TICKS).
  // Until then two browsers on this relay reach each other only by holepunching the relay's own socket, which on
  // loopback often fails. On loopback nothing stands between the nodes, so the relay says so from the start.
  const dht = options.dht ?? new DHT({ maxWindow: relayWindow(limits), ...(bootstrap.length ? { bootstrap, ...(loopback ? { host: '127.0.0.1', firewalled: false } : {}) } : {}) })
  // When another node last answered this one. With no outgoing UDP (a firewall, a tunnel, a container network) none
  // ever does: the node is up, its routing table stays empty, and a browser's listen through it still resolves.
  let answeredAt = null
  const onresponse = dht.io.onresponse
  dht.io.onresponse = (...args) => { answeredAt = monotonicNow(); return onresponse(...args) }
  await dht.ready()
  // With its next step: the operator reading it has no other line that says what to check.
  if (dht.toArray().length === 0) log(`bootstrap reached no node: check that this host can send UDP out (a tunnel, a firewall or a container network may not)${bootstrap.length ? ' and that GHOSTLY_HYPERDHT_BOOTSTRAP names running nodes' : ''}; /healthz answers 503 until a node answers`)

  const clients = new Set()
  // Each client's dht-relay session, for what it holds (`stats().held`).
  const nodes = new Set()
  // Address → its clients, oldest first, each with what drops it to make room.
  const perAddress = new Map()
  const stats = { accepted: 0, refused: 0, dropped: 0 }
  // What each client had waiting, unread by it or untaken by its far peers, when the relay last wrote to it or for it,
  // and their sum. A count grows only on a write and shrinks as the client reads and its far peers take, so the sum is
  // never below what the relay holds: past `queuedTotalBytes` every client is counted again, and while the sum is still
  // past it the client holding the most is dropped.
  const queued = new Map()
  let queuedTotal = 0
  const recount = (ws, fresh = false) => {
    const entry = queued.get(ws)
    if (!entry) return
    const bytes = entry.held(fresh)
    queuedTotal += bytes - entry.bytes
    entry.bytes = bytes
  }
  const unqueue = ws => {
    queuedTotal -= queued.get(ws)?.bytes ?? 0
    queued.delete(ws)
  }
  const holdQueued = ws => {
    recount(ws)
    if (queuedTotal <= limits.queuedTotalBytes) return
    for (const client of queued.keys()) recount(client, true)
    while (queuedTotal > limits.queuedTotalBytes) {
      let most = null
      for (const [client, entry] of queued) if (!most || entry.bytes > most[1].bytes) most = [client, entry]
      most[1].drop('queue total')
    }
  }
  // Compared as a browser writes them: `https://app.example/` in the settings still lets https://app.example in.
  const origins = new Set((options.origins ?? []).map(origin => originOf(origin) ?? origin))
  const refusedOrigin = originRefusals(log)
  const refusals = refusalLines(log, { explain: limitReasons(limits) })
  const flushing = setInterval(refusals.flush, 60_000)
  flushing.unref?.()
  // Once per start each: a proxy in front the relay was not told about, or one it was told about that does not write
  // the header, makes every client count as that proxy.
  const hinted = new Set()
  const hint = (header, line) => {
    if (hinted.has(header)) return
    hinted.add(header)
    log(line)
  }
  const unset = (header, setting) => hint(header, `requests carry ${header} but ${setting} is not set: every client counts as the proxy`)
  const missing = (header, setting) => hint(header, `requests arrive without ${header} though ${setting} is set: each counts as the proxy, so have the proxy write it or leave the setting out`)
  // The fewest `X-Forwarded-For` entries a request has come with, from GHOSTLY_RELAY_PROXIES down: each proxy in front
  // adds one and a client can only add more, so no more proxies than that write the header. Read deeper, the counted
  // entry would be one the client wrote (a new address per upgrade if it likes, past clientsPerAddress and makeRoom's
  // once per ROOM_MS), so the relay reads no deeper than that from then on.
  let trusted = options.proxies ?? 0

  /**
   * On a full relay, what makes room for a client from `address` (null: none is made). A client holding one listen and
   * answering pings is never idle, so the first `clients / clientsPerAddress` addresses would hold the relay for as long
   * as they stay. An address that would then hold fewer than the one holding the most gets in, in place of that one's
   * oldest client: every address that comes gets a share, down to an even split, and a household behind one address
   * still gets in. An address makes room once per `ROOM_MS`, so one that closes each client it opens bounces nobody
   * faster than that.
   *
   * The share is held across an IPv6 /48 first (prefixKey), then within the newcomer's own /48 across /56s, then within
   * its /56 across /64s: a /48 is 65,536 /64s, so counted only per /64, one subscriber's prefix could take every slot.
   * A newcomer whose /48 already holds as many as any other takes only from its own /48. The `ROOM_MS` wait is per /48
   * for the same reason.
   */
  const madeRoom = new Map()
  // perAddress's clients counted by their /48 and /56 too.
  const shares = prefixShares()
  const makeRoom = prefixes => {
    const [widest] = prefixes
    if (monotonicNow() - (madeRoom.get(widest) ?? -Infinity) < ROOM_MS) return null
    const heaviest = shares.heaviest(prefixes)
    if (!heaviest) return null
    // Its oldest client.
    const [[, evict]] = heaviest
    return () => { madeRoom.set(widest, monotonicNow()); evict() }
  }
  /**
   * The listens and dials each address has started in the last minute, over all its clients, the ones it has closed too:
   * a client's own budgets start over with each WebSocket, so an address that closes each one and opens another would
   * have the relay's node announce as fast as it reconnects. An address gets its clients' budgets times
   * `clientsPerAddress`, what it could start with all of them open; one past that is refused and not counted.
   */
  const spent = new Map()
  const perMinute = { listens: limits.listensPerMinute * limits.clientsPerAddress, dials: limits.connectsPerMinute * limits.clientsPerAddress }
  const fromAddress = address => (kind, now) => {
    let entry = spent.get(address)
    if (!entry) spent.set(address, entry = { listens: [], dials: [] })
    entry[kind] = entry[kind].filter(at => now - at < 60_000)
    if (entry[kind].length >= perMinute[kind]) return false
    entry[kind].push(now)
    return true
  }
  /**
   * The byte budget each address has left (a token bucket of `bytesPerSecond` and `burstBytes`), shared by all its
   * clients: the relay's work grows with each message it reads, so a budget per WebSocket let one address cost the relay
   * `clientsPerAddress` times what one client may, and one that closed each WebSocket and opened another start each
   * with a full burst. An address's next client starts from what is left; it is forgotten once full again and unused.
   */
  const sendable = new Map()
  const budgetOf = (address, now) => {
    let budget = sendable.get(address)
    if (!budget) sendable.set(address, budget = { tokens: limits.burstBytes, last: now })
    budget.tokens = Math.min(limits.burstBytes, budget.tokens + (now - budget.last) * limits.bytesPerSecond / 1000)
    budget.last = now
    return budget
  }
  const forgetRoom = setInterval(() => {
    for (const [address, at] of madeRoom) if (monotonicNow() - at >= ROOM_MS) madeRoom.delete(address)
    const now = monotonicNow()
    for (const [address, entry] of spent) if ([...entry.listens, ...entry.dials].every(at => now - at >= 60_000)) spent.delete(address)
    for (const address of sendable.keys()) if (!perAddress.has(address) && budgetOf(address, now).tokens >= limits.burstBytes) sendable.delete(address)
  }, 60_000)
  forgetRoom.unref?.()

  // Set as close() starts: while it waits for its clients, a client that redials on its 1001 would be let in again and
  // cut with 1006 at the end of the wait, and a health check would keep sending new ones.
  let stopping = false
  // Node's defaults (60 s for the headers, 300 s for the request) let a connection that never upgrades sit for minutes.
  const server = http.createServer({ requestTimeout: limits.requestMs, headersTimeout: limits.requestMs, connectionsCheckingInterval: Math.min(1000, limits.requestMs) }, (request, response) => {
    // A GET or a monitor's HEAD (Node sends no body for it), with or without a query string, as the push relay reads it.
    const health = (request.method === 'GET' || request.method === 'HEAD') && request.url.split('?')[0] === '/healthz'
    if (health && stopping) {
      response.writeHead(503, { 'content-type': 'application/json', 'cache-control': 'no-store' })
      response.end(JSON.stringify({ ok: false, stopping: true }))
      return
    }
    if (health) {
      // Healthy while the node's routing table holds another node: with none, nobody reaches what it announces.
      // Anyone may read it (behind a proxy every caller is on loopback), so only the node's state: the client counts
      // and the time of the last answer move with each browser, and on a small relay would tell when one opens the app.
      const reached = dht.toArray().length
      response.writeHead(reached > 0 ? 200 : 503, { 'content-type': 'application/json', 'cache-control': 'no-store' })
      response.end(JSON.stringify({ ok: reached > 0, firewalled: dht.firewalled, nodes: reached }))
      return
    }
    response.writeHead(426, { 'content-type': 'text/plain' }); response.end('Ghostly HyperDHT relay: connect with a WebSocket\n')
  })
  awaitFirstRequest(server, limits.requestMs, !options.proxies && !options.cloudflare)
  // A client's pings are answered by accept(), within its budget: ws's own answer (autoPong) read them past the budget
  // and queued a pong for each, unbounded until the relay next wrote to that client.
  const wss = new WebSocketServer({ noServer: true, maxPayload: limits.payloadBytes, maxFragments: limits.messageFragments, perMessageDeflate: false, autoPong: false })

  server.on('upgrade', (request, socket, head) => {
    // Cloudflare writes both headers: its own setting is the one to name.
    if (!options.cloudflare && !options.proxies) {
      if (request.headers['cf-connecting-ip'] !== undefined) unset('CF-Connecting-IP', 'GHOSTLY_RELAY_CLOUDFLARE')
      else if (request.headers['x-forwarded-for'] !== undefined) unset('X-Forwarded-For', 'GHOSTLY_RELAY_PROXIES')
    } else if (options.proxies) {
      const entries = forwardedHops(request).length
      if (entries < trusted) { trusted = entries; log(fewerHops(entries, options.proxies)) }
    }
    const forwarded = forwardedAddress(request, { proxies: trusted, cloudflare: options.cloudflare })
    const address = addressKey(forwarded ?? request.socket.remoteAddress ?? 'unknown')
    if (options.cloudflare && forwarded === null) missing('CF-Connecting-IP', 'GHOSTLY_RELAY_CLOUDFLARE')
    const origin = request.headers.origin
    // A refusal goes straight to the raw socket, which nothing else listens on: a client that has already reset it
    // would make the write fail with an error nobody catches, and that ends the relay for every other client.
    const refuse = (status, why, headers = '') => {
      stats.refused++
      // The origin is logged by refusedOrigin, once per value: a crawler would otherwise write a line per attempt.
      if (why) refusals.line('refused', why)
      socket.on('error', () => {})
      socket.end(`HTTP/1.1 ${status}\r\n${headers}Connection: close\r\n\r\n`)
    }
    if (stopping) return refuse('503 Service Unavailable', 'stopping', 'Retry-After: 1\r\n')
    if (origins.size && !origins.has(origin)) { refusedOrigin(origin); return refuse('403 Forbidden') }
    const prefixes = prefixesOf(address)
    const room = clients.size >= limits.clients ? makeRoom(prefixes) : undefined
    if (room === null) return refuse('503 Service Unavailable', 'full')
    if ((perAddress.get(address)?.size ?? 0) >= limits.clientsPerAddress) {
      // A proxy that writes no header and was not named: every browser behind it is this one address, and the hints
      // above, which wait for a header, never fire. Said once, naming no address.
      if (!options.cloudflare && !options.proxies && request.headers['x-forwarded-for'] === undefined && request.headers['cf-connecting-ip'] === undefined && nearbyAddress(request.socket.remoteAddress)) {
        hint('nearby', `clients refused at ${limitVariable('clientsPerAddress')} (${limits.clientsPerAddress}) come from a loopback or private address: if they come through a proxy, have it write X-Forwarded-For and set GHOSTLY_RELAY_PROXIES (GHOSTLY_RELAY_CLOUDFLARE behind Cloudflare), or every client counts as the proxy`)
      }
      return refuse('429 Too Many Requests', 'address')
    }
    // Room is made once the upgrade is through (ws calls back at once then, or never): one it refuses drops nobody.
    wss.handleUpgrade(request, socket, head, ws => { room?.(); accept(ws, address, prefixes) })
  })

  function accept(ws, address, prefixes) {
    stats.accepted++
    clients.add(ws)
    let dropped = false
    const drop = why => {
      if (dropped) return
      dropped = true; stats.dropped++; refusals.line('dropped', why)
      unqueue(ws)
      ws.terminate()
    }
    // Its slot is free as it is dropped to make room, not once its socket has closed: the next upgrade counts it gone.
    const release = () => {
      if (!clients.delete(ws)) return
      const held = perAddress.get(address)
      held.delete(ws)
      if (!held.size) perAddress.delete(address)
      shares.lose(prefixes)
    }
    if (!perAddress.has(address)) perAddress.set(address, new Map())
    perAddress.get(address).set(ws, () => { drop('room'); release() })
    shares.gain(prefixes, perAddress.get(address))
    // What each of the client's HyperDHT streams held toward its far peer when last weighed (see unsent), and their sum.
    // A stream is weighed as the client writes to it, so a weight only grows then; one past a bound is weighed again
    // with all the others before anyone is closed or dropped for it.
    const far = new Map()
    let farTotal = 0
    const weigh = stream => {
      const bytes = stream.destroying ? 0 : unsent(stream)
      farTotal += bytes - far.get(stream)
      far.set(stream, bytes)
    }
    // What the relay holds for the client: unread by it, and untaken by its far peers (`fresh`: every stream weighed now).
    const held = (fresh = false) => {
      if (fresh) for (const stream of far.keys()) weigh(stream)
      return ws.bufferedAmount + farTotal
    }
    const over = () => held() > limits.queuedBytes && held(true) > limits.queuedBytes
    queued.set(ws, { bytes: 0, drop, held })
    // After each write of what the client sends to one of its streams: a stream whose far peer has more than half of
    // `queuedBytes` untaken is closed (with an error, which tells the client), and the client is weighed as below.
    const wrote = stream => {
      if (dropped || stream.destroyed) return
      if (!far.has(stream)) {
        far.set(stream, 0)
        stream.once('close', () => { farTotal -= far.get(stream); far.delete(stream) })
      }
      weigh(stream)
      if (far.get(stream) > limits.queuedBytes / 2) {
        refusals.line('closed', 'far queue')
        stream.destroy(new Error('The far peer is not taking what is sent'))
        weigh(stream)
      }
      if (over()) drop('queue')
      else holdQueued(ws)
    }
    // What the client sends, its pings and pongs too, spends its address's budget: past it, the relay stops reading its
    // socket until the budget is back above zero (each of the address's sockets as it next sends). The wait is weighed
    // again as it ends: the rest of the read that went past zero, and the address's other sockets, spend meanwhile.
    let paused = false
    // Paused since the relay last pinged the client (see ping below).
    let throttled = false
    const hold = () => {
      if (dropped) return
      const { tokens } = budgetOf(address, monotonicNow())
      if (tokens < 0) return setTimeout(hold, Math.ceil(-tokens / limits.bytesPerSecond * 1000))
      paused = false
      ws._socket?.resume()
    }
    const spend = bytes => {
      const budget = budgetOf(address, monotonicNow())
      budget.tokens -= bytes
      if (budget.tokens < 0 && !paused && ws._socket) {
        paused = true
        throttled = true
        ws._socket.pause()
        hold()
      }
    }
    // Each frame from a client costs its payload and 64 bytes: the relay's work on a frame (parsing it, and for a message
    // the protocol's decode and answer) does not shrink with its payload, so tiny ones are bounded as bytes are.
    const FRAME_BYTES = 64
    ws.on('message', data => spend((data.length ?? data.byteLength ?? 0) + FRAME_BYTES))
    // At most one pong waits to be written: a ping that comes meanwhile is kept, the last one only, and answered once
    // it is (RFC 6455 5.5.3 lets a pong answer only the most recent ping). Each pong waiting cost the process about
    // 700 bytes, and one client sent a million pings a second. The payload is copied: it is a view into the chunk the
    // socket read, which a kept ping would hold whole.
    let ponging = false
    let nextPing = null
    const pong = data => {
      ponging = true
      ws.pong(data, false, () => {
        ponging = false
        const next = nextPing
        nextPing = null
        if (next && ws.readyState === ws.OPEN) pong(next)
      })
    }
    ws.on('ping', data => {
      spend(data.length + FRAME_BYTES)
      if (dropped) return
      if (ponging) nextPing = Buffer.from(data)
      else pong(Buffer.from(data))
    })
    // A peer that has gone without closing (a sleeping laptop, a dead route) still holds its slot: one that has not
    // answered the last ping by the next is dropped. One the relay has stopped reading since (its byte budget) is not:
    // its pong waits unread behind what it sent before, seconds late at a low `bytesPerSecond` behind a proxy.
    let answered = true
    ws.on('pong', data => { spend(data.length + FRAME_BYTES); answered = true })
    const ping = setInterval(() => {
      if (!answered && !throttled) return drop('no pong')
      answered = false
      throttled = paused
      ws.ping()
    }, limits.pingMs)
    let leave
    const gone = new Promise(resolve => { leave = resolve })
    ws.once('close', () => {
      // A client that has closed is no longer dropped, counted or logged.
      dropped = true
      unqueue(ws)
      clearInterval(ping)
      leave()
      release()
    })
    ws.on('error', error => drop(messageLimit(error) ?? 'socket error'))
    const stream = new WsStream(false, ws)
    stream.on('error', () => drop('stream error'))
    // A client that resets right after its upgrade has a closed socket by the time the stream opens: dht-relay's open
    // failed then with an error its handshake also rejected with, where nothing catches it (one `unhandled` line per
    // client). The stream ends without an error instead; the socket's close has let the client go.
    stream._open = cb => {
      if (ws.readyState !== ws.OPEN) stream.destroy()
      cb(null)
    }
    // dht-relay 0.4.3 hands the WebSocket every chunk a HyperDHT stream brings, however slowly the client reads, and
    // a UDX stream has no receive window to slow its far end: a client that reads slowly or not at all would have the
    // relay hold everything its far peers send. Past `queuedBytes` waiting for it (with what waits for its far peers), it
    // is dropped, and past `queuedTotalBytes` over all clients, the one holding the most.
    stream._write = (data, cb) => {
      ws.send(data)
      if (over()) drop('queue')
      else holdQueued(ws)
      cb(null)
    }
    // protomux keeps itself on a stream whose userData is null (a WsStream has none), and relay() makes the client's
    // mux at once: guardMux gets it there.
    stream.userData = null
    const session = relay(clientDht(dht, limits, drop, gone, refusals.line, wrote, fromAddress(address)), stream)
    guardMux(stream.userData, drop)
    void session.then(node => {
      guardProtocol(node._protocol, drop)
      bound(node, limits, gone, refusals.line)
      nodes.add(node)
      void gone.then(() => nodes.delete(node))
    })
  }

  await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(options.port ?? 0, options.host ?? '127.0.0.1', resolve)
  }).catch(async error => {
    // The node (and a testnet) are up by now: a relay that cannot listen leaves none of them running.
    if (!options.dht) await dht.destroy()
    if (testnet) await testnet.destroy()
    throw error
  })
  const { port } = server.address()
  const host = options.host && options.host !== '0.0.0.0' ? options.host : '127.0.0.1'
  return {
    url: `ws://${host}:${port}`,
    port,
    bootstrap,
    dht,
    stats: () => ({
      clients: clients.size,
      ...stats,
      sinceAnswerMs: answeredAt === null ? null : monotonicNow() - answeredAt,
      held: [...nodes].reduce((held, node) => ({ handshakes: held.handshakes + node._handshakes.size, signatures: held.signatures + node._signatures.size }), { handshakes: 0, signatures: 0 }),
    }),
    // Each client is told the relay is going away (1001), so it reconnects as it would after a restart, not a crash;
    // one that has not closed within `stopMs` is cut. Meanwhile a new client is refused (503) and /healthz reads 503.
    async close({ stopMs = 1000 } = {}) {
      stopping = true
      for (const ws of clients) ws.close(1001, 'The relay is stopping')
      if (clients.size) {
        let timer
        await Promise.race([
          Promise.all([...clients].map(ws => new Promise(resolve => ws.once('close', resolve)))),
          new Promise(resolve => { timer = setTimeout(resolve, stopMs) }),
        ])
        clearTimeout(timer)
      }
      for (const ws of clients) ws.terminate()
      // What the last minute left out is said before the relay stops.
      clearInterval(flushing)
      clearInterval(forgetRoom)
      refusals.flush()
      await new Promise(resolve => { wss.close(); server.close(() => resolve()); server.closeAllConnections() })
      if (!options.dht) await dht.destroy()
      if (testnet) await testnet.destroy()
    },
  }
}

/**
 * An entry of GHOSTLY_RELAY_ORIGINS as a browser writes it in `Origin`: scheme and host in lower case, a default port
 * left out, no trailing `/` (`HTTPS://App.Example:443/` is `https://app.example`). An extension's or an app's own
 * scheme (`chrome-extension://<id>`, `tauri://localhost`) keeps its host as written. Null for an entry that is no
 * origin (not a URL, no host, a user, a path past `/`, a query, a fragment, `file:`): a browser never sends one, so
 * such an entry would turn every browser away.
 */
export function originOf (entry) {
  let url
  try { url = new URL(entry) } catch { return null }
  if (url.protocol === 'file:' || !url.host || url.username || url.password || !['', '/'].includes(url.pathname) || /[?#]/.test(entry)) return null
  return url.origin !== 'null' ? url.origin : `${url.protocol}//${url.host}`
}

/**
 * Logs a refused `Origin` (`refused origin "https://app.example"`, `(none)` for a request without one), each value
 * once an hour and at most `most` values an hour, so a misspelt GHOSTLY_RELAY_ORIGINS shows in the log and a client
 * sending a new value each time cannot flood it.
 */
export function originRefusals (log, { most = 16, now = monotonicNow } = {}) {
  let seen = new Set()
  let since = now()
  let full = false
  return origin => {
    if (now() - since >= 3_600_000) { seen = new Set(); since = now(); full = false }
    const shown = origin === undefined ? '(none)' : JSON.stringify(String(origin).slice(0, 200))
    if (seen.has(shown)) return
    if (seen.size >= most) {
      if (!full) log('refused', 'origin', `(more than ${most} values this hour, not logged)`)
      full = true
      return
    }
    seen.add(shown)
    log('refused', 'origin', shown)
  }
}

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

/**
 * One setting from the environment: absent gives `fallback`; present, it must read as `kind` says, or the start stops
 * with one line naming it (an empty `PORT=` in an env file, `GHOSTLY_RELAY_PROXIES=one`), never a quiet default.
 */
function setting (env, name, fallback, kind) {
  const raw = env[name]
  if (raw === undefined) return fallback
  const value = raw.trim()
  const shown = kind === 'origins' ? withoutSecrets(raw) : raw
  const fail = expected => { throw new Error(`${name}=${JSON.stringify(shown)}: expected ${expected}`) }
  if (kind === 'port') return /^\d+$/.test(value) && Number(value) >= 1 && Number(value) <= 65535 ? Number(value) : fail('a port from 1 to 65535')
  if (kind === 'count') return /^\d+$/.test(value) && Number.isSafeInteger(Number(value)) ? Number(value) : fail('a whole number of 0 or more')
  if (kind === 'positive') return /^\d+$/.test(value) && Number(value) > 0 && Number.isSafeInteger(Number(value)) ? Number(value) : fail('a whole number above 0')
  // Node runs a timer past 2^31-1 ms after 1 ms: "about 35 days" would drop every client as it connects.
  if (kind === 'ms') return /^\d+$/.test(value) && Number(value) > 0 && Number(value) <= TIMER_MAX_MS ? Number(value) : fail(`a whole number above 0, at most ${TIMER_MAX_MS} (about 24 days)`)
  if (kind === 'flag') return value === '1' ? true : value === '0' ? false : fail('1 or 0')
  if (kind === 'text') return value || fail('a value (leave it out for the default)')
  if (kind === 'origins') {
    const entries = list(value)
    const wrong = entries.find(entry => !originOf(entry))
    if (wrong !== undefined) fail(`origins like https://app.example, comma-separated: a scheme, a host and a port only (${JSON.stringify(withoutSecrets(wrong))} is not one)`)
    return [...new Set(entries.map(originOf))]
  }
  return value
}

const TIMER_MAX_MS = 2 ** 31 - 1

const list = value => (value ?? '').split(',').map(item => item.trim()).filter(Boolean)

/**
 * The GHOSTLY_RELAY_* and GHOSTLY_HYPERDHT_* variables in `env` that are none of `known`, sorted, each with the known
 * name at most 3 edits away when there is one (`GHOSTLY_RELAY_ORIGIN (GHOSTLY_RELAY_ORIGINS?)`): a misspelt name was the
 * default without a word, often the less safe one. Not a refusal: one env file may serve both relays.
 */
function ignoredSettings (env, known) {
  return Object.keys(env).filter(name => /^GHOSTLY_(RELAY|HYPERDHT)_/.test(name) && !known.includes(name)).sort().map(name => {
    const [closest] = known.map(other => ({ other, edits: editDistance(name, other) })).sort((a, b) => a.edits - b.edits)
    return closest && closest.edits <= 3 ? `${name} (${closest.other}?)` : name
  })
}

/** Levenshtein distance: the fewest characters to add, drop or change to turn `a` into `b`. */
function editDistance (a, b) {
  let row = Array.from({ length: b.length + 1 }, (_, j) => j)
  for (let i = 1; i <= a.length; i++) {
    const next = [i]
    for (let j = 1; j <= b.length; j++) next[j] = Math.min(row[j] + 1, next[j - 1] + 1, row[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1))
    row = next
  }
  return row[b.length]
}

/** `GHOSTLY_RELAY_<LIMIT>` for a limit's name in DEFAULT_LIMITS: `clientsPerAddress` is GHOSTLY_RELAY_CLIENTS_PER_ADDRESS. */
export const limitVariable = name => `GHOSTLY_RELAY_${name.replace(/[A-Z]/g, c => `_${c}`).toUpperCase()}`

const nodeCount = count => `${count} ${count === 1 ? 'node' : 'nodes'}`

/** The HyperDHT network the relay's settings put it on, as the start line says it. */
export const networkOf = ({ testnet, bootstrap }) =>
  testnet ? `(own testnet of ${nodeCount(testnet)})` : bootstrap.length ? `(bootstrap ${nodeCount(bootstrap.length)})` : '(public HyperDHT)'

/**
 * The relay's settings from its environment (server.mjs): PORT (49443), HOST (0.0.0.0; 127.0.0.1 behind proxies
 * or Cloudflare), GHOSTLY_HYPERDHT_BOOTSTRAP,
 * GHOSTLY_HYPERDHT_TESTNET, GHOSTLY_RELAY_ORIGINS, GHOSTLY_RELAY_CLOUDFLARE (1 or 0), GHOSTLY_RELAY_PROXIES (0) and
 * GHOSTLY_RELAY_<LIMIT>. Throws on one present but not of its kind, on a testnet with bootstrap nodes, and on
 * GHOSTLY_RELAY_CLOUDFLARE with GHOSTLY_RELAY_PROXIES. `ignored`
 * names the other GHOSTLY_RELAY_* and GHOSTLY_HYPERDHT_* variables (see ignoredSettings), for server.mjs to print.
 */
export function readSettings (env) {
  const limits = {}
  for (const name of Object.keys(DEFAULT_LIMITS)) {
    const value = setting(env, limitVariable(name), undefined, name.endsWith('Ms') ? 'ms' : 'positive')
    if (value !== undefined) limits[name] = value
  }
  const bootstrap = bootstrapSetting(env)
  const testnet = setting(env, 'GHOSTLY_HYPERDHT_TESTNET', 0, 'count') || undefined
  // startRelay drops the bootstrap nodes for the testnet: both set is one of them meant for another start.
  if (testnet && bootstrap.length) throw new Error(`GHOSTLY_HYPERDHT_TESTNET=${JSON.stringify(env.GHOSTLY_HYPERDHT_TESTNET)}: expected no GHOSTLY_HYPERDHT_BOOTSTRAP with it (the testnet is a network of its own)`)
  const proxies = setting(env, 'GHOSTLY_RELAY_PROXIES', 0, 'count')
  const cloudflare = setting(env, 'GHOSTLY_RELAY_CLOUDFLARE', false, 'flag')
  // forwardedAddress reads CF-Connecting-IP before X-Forwarded-For: behind nginx or Caddy a client writes its own.
  if (proxies && cloudflare) throw new Error(`GHOSTLY_RELAY_PROXIES=${JSON.stringify(env.GHOSTLY_RELAY_PROXIES)}: expected no GHOSTLY_RELAY_CLOUDFLARE=1 with it (behind Cloudflare set GHOSTLY_RELAY_CLOUDFLARE alone; behind nginx or Caddy set GHOSTLY_RELAY_CLOUDFLARE=0)`)
  return {
    port: setting(env, 'PORT', 49443, 'port'),
    // Behind a proxy only the proxy should reach it: anyone else could write the header a client is counted by.
    host: setting(env, 'HOST', proxies || cloudflare ? '127.0.0.1' : '0.0.0.0', 'text'),
    bootstrap,
    testnet,
    origins: setting(env, 'GHOSTLY_RELAY_ORIGINS', [], 'origins'),
    proxies,
    cloudflare,
    limits,
    ignored: ignoredSettings(env, [
      ...Object.keys(DEFAULT_LIMITS).map(limitVariable), 'GHOSTLY_HYPERDHT_BOOTSTRAP', 'GHOSTLY_HYPERDHT_TESTNET',
      'GHOSTLY_RELAY_ORIGINS', 'GHOSTLY_RELAY_CLOUDFLARE', 'GHOSTLY_RELAY_PROXIES',
    ]),
  }
}

/**
 * GHOSTLY_HYPERDHT_BOOTSTRAP: `host:port` entries (`ip@host:port` too, as HyperDHT's own list), comma-separated, each
 * port from 1 to 65535. Left out, the public HyperDHT. One without a port (`127.0.0.1`) or with a word for one stops the
 * start here, by name, rather than as a stack out of dht-rpc; an empty one too, which would quietly be the public one.
 */
function bootstrapSetting (env) {
  const raw = env.GHOSTLY_HYPERDHT_BOOTSTRAP
  if (raw === undefined) return []
  const entries = list(raw)
  const wrong = entries.find(entry => {
    const match = /^[^\s:]+:(\d+)$/.exec(entry)
    return !match || Number(match[1]) < 1 || Number(match[1]) > 65535
  })
  if (entries.length && wrong === undefined) return entries
  throw new Error(`GHOSTLY_HYPERDHT_BOOTSTRAP=${JSON.stringify(raw)}: expected host:port nodes, comma-separated, each port from 1 to 65535 (leave it out for the public HyperDHT)${wrong === undefined ? '' : `; ${JSON.stringify(wrong)} is not one`}`)
}

/**
 * Why the relay could not listen, as one line naming the setting to change, for server.mjs to print instead of Node's
 * stack: a port another program holds, a port below 1024 for a user without the right, a HOST that is no address of
 * this machine or no name at all. Null for any other error, which keeps its stack.
 */
export function listenProblem (error, { port, host }) {
  switch (error?.code) {
    case 'EADDRINUSE': return `port ${port} on ${host} is already in use (PORT)`
    case 'EACCES': return `port ${port} on ${host} needs more rights than this user has (PORT): below 1024, root or the cap_net_bind_service capability`
    case 'EADDRNOTAVAIL': return `cannot listen on ${host}: it is no address of this machine (HOST)`
    case 'ENOTFOUND': case 'EAI_AGAIN': case 'EAI_FAIL': case 'EAI_NONAME': return `cannot listen on ${JSON.stringify(host)}: no such host (HOST)`
    default: return null
  }
}
