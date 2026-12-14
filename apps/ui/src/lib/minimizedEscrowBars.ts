/**
 * The escrow bars the person minimized in this page, by `"<linkId>\n<escrowId>"`, each with the turn it was minimized
 * on. Kept in memory only: the restore pill is a convenience of the page, and the tab's session outlives Clear all data
 * and a profile switch (WISP 04), so a chat's and an escrow's ids written there would outlive their profile here.
 */
const minimized = new Map<string, string>();

/** Where an older version kept them, for every profile of the tab. */
const OLD_STORAGE_KEY = "ghostly_minimized_escrow_bars_v1";

export function minimizedToken(scopeKey: string): string | undefined {
  return minimized.get(scopeKey);
}

export function setMinimizedToken(scopeKey: string, token: string | null): void {
  if (token === null) minimized.delete(scopeKey);
  else minimized.set(scopeKey, token);
}

/** Forgets this page's minimized bars (Clear all data), and what an older version kept of them in the tab's session. */
export function forgetMinimizedEscrowBars(): void {
  minimized.clear();
  forgetStoredMinimizedEscrowBars();
}

/**
 * Drops only what an older version kept in the tab's session (Delete profile): it names other profiles' chats and
 * escrows too, and the page's own bars are the running profile's.
 */
export function forgetStoredMinimizedEscrowBars(): void {
  try { sessionStorage.removeItem(OLD_STORAGE_KEY); } catch { /* nothing kept */ }
}

// A tab that ran an older version keeps it until it closes: the first page of this one drops it.
forgetStoredMinimizedEscrowBars();
