import { getPlatformHost } from "../lib/platformHost";

export interface BackgroundPollerState {
  syncingSessions: Set<string>;
  initialSyncComplete: boolean;
}

export type UseBackgroundPollerHook = (activeSessionId: string | null) => BackgroundPollerState;

export function useBackgroundPoller(activeSessionId: string | null): BackgroundPollerState {
  const { useBackgroundPoller: usePlatformPoller } = getPlatformHost();
  return usePlatformPoller(activeSessionId);
}
