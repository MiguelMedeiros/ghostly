import { COMPANION_SYNC_META_KEY, STORES, store, wrap } from "../shared/idb";
import type {
  CompanionPairParams,
  CompanionStatusView,
  CompanionSummaryView,
  CompanionSyncResultView,
  EngineState,
  StoredMessage,
} from "../shared/types";
import type { CompanionPeerHost, CompanionPeerManager } from "./companionPeer";

const STORE_KEY = "companionSync";

const EMPTY_STATUS: CompanionStatusView = {
  enabled: false,
  running: false,
  role: "client",
  deviceId: null,
  deviceKey: null,
  deviceSetSecret: null,
  pairingCode: null,
  cliEnrollCommand: null,
  scopes: {},
  scopeCounts: {},
  bufferedDeltas: 0,
  readCursors: {},
  companions: [],
  devices: [],
};

async function hasSavedState(): Promise<boolean> {
  try {
    const s = await store(STORES.settings, "readonly");
    // The small row of the per-scope layout, or the single record of earlier versions (converted at the first save).
    const [meta, legacy] = await Promise.all([wrap<unknown>(s.get(COMPANION_SYNC_META_KEY)), wrap<unknown>(s.get(STORE_KEY))]);
    return [meta, legacy].some((saved) => Boolean(saved && typeof saved === "object"));
  } catch {
    // Unknown is not "none": the manager's own read then reports the failure instead of an empty, switched-off view.
    return true;
  }
}

/**
 * Lazy wrapper around `CompanionPeerManager` (`./companionPeer`): keeps the `companion-sync/1` runtime
 * and `@ghostly/core`'s `companionSync` engine out of the web first-load bundle until a profile has
 * companion sync configured or invokes a companion RPC.
 */
export function lazyCompanionPeer(host: CompanionPeerHost) {
  let instance: CompanionPeerManager | undefined;
  let loading: Promise<CompanionPeerManager> | undefined;
  let started = false;
  let stopped = false;

  const make = async (): Promise<CompanionPeerManager> => {
    const { CompanionPeerManager: Manager } = await import("./companionPeer");
    const made = new Manager(host);
    if (stopped) {
      await made.stop();
      instance = made;
      return made;
    }
    try {
      // Not started (a limited engine): read the stored record anyway, so status, pair and turning it on act on the
      // stored pairing; a manager that never read it would make a new identity and save it over the stored one.
      // `started` is read again after the read: a start (leaving limited mode) that lands while it runs only awaits
      // this same `ensure()`, so it has to start the manager here or its companions are never dialled.
      await made.load();
      if (started && !stopped) await made.start();
    } catch (error) {
      await made.stop();
      throw error;
    }
    if (stopped) await made.stop();
    instance = made;
    host.emitState();
    return made;
  };

  const ensure = (): Promise<CompanionPeerManager> => {
    if (instance) return Promise.resolve(instance);
    return (loading ??= make().catch((error: unknown) => {
      loading = undefined;
      throw error;
    }));
  };

  return {
    async start(): Promise<void> {
      // Once: a start after limited mode (`DeviceOps.leaveLimited`) must not load the stored state over the live one.
      if (started || stopped) return;
      started = true;
      if (instance) {
        await instance.start();
        return;
      }
      if (loading || (await hasSavedState())) {
        await ensure();
      }
    },
    summary(): CompanionSummaryView | undefined {
      return instance?.summary();
    },
    isActive(): boolean {
      return Boolean(instance?.summary()?.enabled);
    },
    async status(params?: { showSecret?: boolean }): Promise<CompanionStatusView> {
      if (instance) return instance.status(params);
      if (loading || (await hasSavedState())) return (await ensure()).status(params);
      return { ...EMPTY_STATUS, companions: [], devices: [] };
    },
    async pair(params: CompanionPairParams): Promise<CompanionStatusView> {
      return (await ensure()).pair(params);
    },
    async revoke(params: { device: string; rotateSecret?: boolean }): Promise<CompanionStatusView> {
      return (await ensure()).revoke(params);
    },
    async rotateIdentity(): Promise<void> {
      if (!instance && !loading && !(await hasSavedState())) return;
      return (await ensure()).rotateIdentity();
    },
    async setEnabled(enabled: boolean): Promise<CompanionStatusView> {
      if (!enabled && !instance && !loading && !(await hasSavedState())) {
        return { ...EMPTY_STATUS, companions: [], devices: [] };
      }
      return (await ensure()).setEnabled(enabled);
    },
    async syncNow(options?: {
      device?: string;
      scopes?: readonly string[];
      timeoutSeconds?: number;
    }): Promise<CompanionSyncResultView> {
      if (!instance && !loading && !(await hasSavedState()) && !options?.scopes?.length && !options?.device) {
        return {
          enabled: false,
          role: "client",
          deviceId: null,
          scopes: {},
          scopeCounts: {},
          bufferedDeltas: 0,
          readCursors: {},
          syncedDevices: 0,
          companions: [],
          devices: [],
        };
      }
      return (await ensure()).syncNow(options);
    },
    async markRead(params: { scope: string; upToTimestamp: number; messageId?: string }): Promise<void> {
      return (await ensure()).markRead(params);
    },
    onMessagesChanged(linkId: string, messages: readonly StoredMessage[], deletedIds: readonly string[], removal?: boolean): void {
      instance?.onMessagesChanged(linkId, messages, deletedIds, removal);
    },
    onStateEmitted(state: EngineState): void {
      instance?.onStateEmitted(state);
    },
    onScreenChanged(linkId: string | null): void {
      instance?.onScreenChanged(linkId);
    },
    onScopeAdded(scope: string): void {
      instance?.onScopeAdded(scope);
    },
    async onlineChanged(online: boolean): Promise<void> {
      await instance?.onlineChanged(online);
    },
    wake(network = false): void {
      instance?.wake(network);
    },
    async stop(): Promise<void> {
      stopped = true;
      await instance?.stop();
    },
  };
}
