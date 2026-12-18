import type { BunkerPointer, BunkerSigner } from 'nostr-tools/nip46';
import type { AbstractSimplePool } from 'nostr-tools/pool';
import { generateSecretKey, verifyEvent } from 'nostr-tools/pure';
import type { NostrProofEvent } from '@ghostly/core';
import { SignerTimeout } from './contract';

export interface NostrSigner {
  getPublicKey(): Promise<string>;
  signEvent(event: { kind: number; created_at: number; tags: string[][]; content: string }): Promise<NostrProofEvent>;
}
export function extensionSigner(): NostrSigner | undefined {
  return (globalThis as typeof globalThis & { nostr?: NostrSigner }).nostr;
}
/** No NIP-05 lookup, arbitrary fetch, private key import or automatic relay switching. */
export function parseProofBunker(input: string): BunkerPointer {
  if (input.length > 4096) throw new Error('Bunker URL too long');
  let uri: URL;
  try { uri = new URL(input); } catch { throw new Error('Enter a bunker:// connection URL from your signer'); }
  const relays = uri.searchParams.getAll('relay');
  if (uri.protocol !== 'bunker:' || !/^[a-f0-9]{64}$/.test(uri.hostname) || uri.username || uri.password || uri.port || uri.hash || (uri.pathname && uri.pathname !== '/') ||
    relays.length < 1 || relays.length > 3) throw new Error('Invalid bunker connection URL');
  for (const address of relays) {
    const relay = new URL(address);
    if (relay.username || relay.password || relay.hash || !(relay.protocol === 'wss:' ||
      (relay.protocol === 'ws:' && ['127.0.0.1', 'localhost', '[::1]'].includes(relay.hostname))))
      throw new Error('Use secure wss:// relays (ws:// is allowed only on loopback for local testing)');
  }
  return { pubkey: uri.hostname, relays, secret: uri.searchParams.get('secret') };
}
/**
 * The WebSocket a bunker's relays are opened with, closed at most once. Node's WebSocket fires `error` again from a
 * `close()` made while it still connects, and nostr-tools' relay closes from its `error` handler: a relay that refuses
 * the connection recursed to "Maximum call stack size exceeded", thrown out of the event as an uncaught exception.
 * A browser's WebSocket closes as before.
 */
let onceClosing: typeof WebSocket | undefined;
function closingOnce(): typeof WebSocket {
  return onceClosing ??= class extends WebSocket {
    #closing = false;
    override close(...args: Parameters<WebSocket['close']>): void {
      if (this.#closing) return;
      this.#closing = true;
      super.close(...args);
    }
  };
}
/**
 * Runs `work` with the person's Nostr signer: the page's NIP-07 extension, or a NIP-46 bunker. `permissions`
 * is what the bunker is asked for (NIP-46 `connect`): the identity proof's `sign_event:30078` by default;
 * the social layer asks for the kinds it publishes. `timeoutMs`: how long the person has to approve, 2 minutes by default
 * (the CLI waits its --timeout).
 */
export async function withNostrSigner<T>(options: { bunker?: string; signal: AbortSignal; onAuth(url: string): void; permissions?: string; appName?: string; timeoutMs?: number }, work: (signer: NostrSigner) => Promise<T>): Promise<T> {
  options.signal.throwIfAborted();
  let signer: BunkerSigner | undefined;
  let pool: AbstractSimplePool | undefined;
  let clientKey: Uint8Array | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let abort: (() => void) | undefined;
  let closed = false;
  let active: NostrSigner | undefined;
  try {
    const timeout = new Promise<never>((_, reject) => {
      abort = () => { closed = true; reject(new Error('Signing cancelled')); };
      options.signal.addEventListener('abort', abort, { once: true });
      timer = setTimeout(() => { closed = true; reject(new SignerTimeout('Signer timed out. Your Ghostly identity is unchanged.')); }, options.timeoutMs ?? 120_000);
    });
    // Ending once no signer step waits on it: nothing more to cut short.
    timeout.catch(() => {});
    /**
     * Only the signer's own steps (connecting, its key, a signature) are ended by the two minutes or the cancel. What
     * `work` does with an answer, such as the engine checking and saving the proof (a NIP-05 lookup takes up to 30 s),
     * runs to its end: cut short, the person read "unchanged" of a proof that was saved (agents#6035).
     */
    const step = async <R>(asked: () => Promise<R>): Promise<R> => {
      if (closed) throw new Error('Signer request cancelled');
      return Promise.race([asked(), timeout]);
    };
    const guard: NostrSigner = {
      getPublicKey: () => step(() => active!.getPublicKey()),
      signEvent: event => step(() => active!.signEvent(event)),
    };
    const connect = async () => {
      if (options.bunker) {
        const bp = parseProofBunker(options.bunker);
        // Loaded here, not with the app: the NIP-46 signer and its relay pool are only for a bunker.
        const [{ BunkerSigner }, { AbstractSimplePool }] = await Promise.all([import('nostr-tools/nip46'), import('nostr-tools/pool')]);
        if (closed) throw new Error('Signer request cancelled');
        // SimplePool's own settings, with the WebSocket closed once (above).
        pool = new AbstractSimplePool({ verifyEvent, websocketImplementation: closingOnce(), maxWaitForConnection: 3_000 }); clientKey = generateSecretKey();
        // No timeout of nostr-tools' own (30 s since 2.26, 5 minutes once the signer sends an approval page): the person
        // approves on their phone or that page, within the wait above (the CLI's --timeout, up to an hour).
        signer = BunkerSigner.fromBunker(clientKey, bp, { pool, skipSwitchRelays: true, timeout: 0, authTimeout: 0, onauth: url => {
          try { const u = new URL(url); if (!closed && u.protocol === 'https:' && !u.username && !u.password) options.onAuth(u.href); } catch { /* Invalid signer URL: never navigate. */ }
        } });
        await signer.sendRequest('connect', [bp.pubkey, bp.secret ?? '', options.permissions ?? 'sign_event:30078', JSON.stringify({ name: options.appName ?? 'Ghostly — optional conversation proof' })]);
        active = signer;
      } else {
        active = extensionSigner();
        if (!active) throw new Error('No NIP-07 signer in this window. Use a bunker connection from your Nostr signer.');
      }
    };
    await Promise.race([connect(), timeout]);
    if (closed) throw new Error('Signer request cancelled');
    return await work(guard);
  } finally {
    closed = true;
    if (timer) clearTimeout(timer);
    if (abort) options.signal.removeEventListener('abort', abort);
    await signer?.close(); pool?.destroy(); clientKey?.fill(0);
  }
}
