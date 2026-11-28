import type { BackgroundPollerState, UseBackgroundPollerHook } from "../hooks/useBackgroundPoller";
import type { ChatSessionView, UseChatHook } from "../hooks/useChat";
import type { CryptoPlatform } from "./crypto";
import type { PkarrPlatform } from "./pkarr";
import type { ServicesPlatform } from "./platform";
import type { UpdatePlatform } from "./updates";

export const UNREGISTERED_PLATFORM_HOST_ERROR =
  "No platform host registered: call registerPlatformHost() before mounting the UI";

/**
 * Explicit dependency injection contract between the shared UI (`apps/ui/src/`)
 * and the client entrypoint (`apps/web`, `apps/extension`, `apps/ui` Desktop, or UI tests).
 *
 * Every client registers its `UiPlatformAdapter` at bootstrap via `registerPlatformHost()`,
 * verified at compile time by TypeScript and guarded at runtime before `Root` mounts.
 */
export interface UiPlatformAdapter {
  readonly name: string;
  readonly services: ServicesPlatform | null;
  readonly updates: UpdatePlatform | null;
  readonly useChat: UseChatHook;
  readonly useBackgroundPoller: UseBackgroundPollerHook;
  readonly pkarr: PkarrPlatform;
  readonly crypto: CryptoPlatform;
}

export type PlatformBridge = UiPlatformAdapter;

function unregistered(): never {
  throw new Error(UNREGISTERED_PLATFORM_HOST_ERROR);
}

/**
 * Default boot-guard adapter active before an entrypoint calls `registerPlatformHost()`.
 * Optional ambient capabilities (`services`, `updates`) stay `null` so isolated utility
 * tests can import helpers cleanly, while active hooks and key/crypto calls fail loudly.
 */
export const defaultUiPlatformHost: UiPlatformAdapter = {
  name: "unconfigured",
  services: null,
  updates: null,
  useChat: unregistered,
  useBackgroundPoller: unregistered,
  pkarr: {
    createKeypair: async () => unregistered(),
    getPublicKeyFromSeed: async () => unregistered(),
    publishMessages: async () => unregistered(),
    resolveMessages: async () => unregistered(),
  },
  crypto: {
    generateEncryptionKey: async () => unregistered(),
    encrypt: async () => unregistered(),
    decrypt: async () => unregistered(),
    toBase64Url: async () => unregistered(),
    fromBase64Url: () => unregistered(),
  },
};

const EMPTY_SYNCING = new Set<string>();

/**
 * Builds a complete, typed in-memory `UiPlatformAdapter` for standalone UI tests
 * that want to override individual capabilities without booting a peer host.
 */
export function createMockPlatformHost(overrides: Partial<UiPlatformAdapter> = {}): UiPlatformAdapter {
  const emptyChat: ChatSessionView = {
    messages: [],
    loaded: false,
    status: "offline",
    lastSync: null,
    isSending: false,
    sendMessage: async () => null,
    burn: () => {},
    setNick: () => {},
    isBurned: false,
    techInfo: {
      sessionId: "",
      myPubKey: "",
      peerPubKey: "",
      encKeyPreview: "",
      currentPollInterval: 0,
      republishInterval: 0,
      messageTtl: 300,
      protocol: "mock",
      peerToPeer: false,
      encryption: "mock",
      relays: [],
      createdAt: 0,
      peerAck: 0,
    },
    peerAck: 0,
    forceRefresh: () => {},
    incomingCallSignal: null,
    callHandledElsewhere: 0,
    setCallSignal: async () => {},
    callOfferHeld: undefined,
    setChatFastPoll: () => {},
    addSystemMessage: () => {},
    addMissedCallMessage: () => undefined,
    uncountMissedCall: () => {},
    deleteMessage: () => {},
    pollCountdown: { remaining: 0, total: 1, isPolling: false },
  };
  const emptyPoller: BackgroundPollerState = {
    syncingSessions: EMPTY_SYNCING,
    initialSyncComplete: true,
  };
  return {
    name: overrides.name ?? "mock",
    services: overrides.services ?? null,
    updates: overrides.updates ?? null,
    useChat: overrides.useChat ?? (() => emptyChat),
    useBackgroundPoller: overrides.useBackgroundPoller ?? (() => emptyPoller),
    pkarr: overrides.pkarr ?? {
      createKeypair: async () => ({ seedB64: "", pubKeyZ32: "" }),
      getPublicKeyFromSeed: async () => "",
      publishMessages: async () => 0,
      resolveMessages: async () => null,
    },
    crypto: overrides.crypto ?? {
      generateEncryptionKey: async () => "",
      encrypt: async (plaintext) => plaintext,
      decrypt: async (encoded) => encoded,
      toBase64Url: async (bytes) => {
        const std = btoa(String.fromCharCode(...bytes));
        return std.replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
      },
      fromBase64Url: (str) => {
        let b = str.replace(/-/g, "+").replace(/_/g, "/");
        while (b.length % 4) b += "=";
        const binary = atob(b);
        const bytes = new Uint8Array(binary.length);
        for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
        return bytes;
      },
    },
  };
}

let currentHost: UiPlatformAdapter = defaultUiPlatformHost;
let registered = false;

export let servicesPlatform: ServicesPlatform | null = defaultUiPlatformHost.services;
export let updatePlatform: UpdatePlatform | null = defaultUiPlatformHost.updates;

export function registerPlatformHost(host: UiPlatformAdapter): void {
  currentHost = host;
  registered = true;
  servicesPlatform = host.services;
  updatePlatform = host.updates;
}

export function getPlatformHost(): UiPlatformAdapter {
  return currentHost;
}

export function isPlatformHostRegistered(): boolean {
  return registered;
}

export function assertPlatformHostRegistered(): void {
  if (!registered) throw new Error(UNREGISTERED_PLATFORM_HOST_ERROR);
}

export function resetPlatformHost(): void {
  currentHost = defaultUiPlatformHost;
  registered = false;
  servicesPlatform = defaultUiPlatformHost.services;
  updatePlatform = defaultUiPlatformHost.updates;
}
