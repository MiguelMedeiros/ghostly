import { useBackCloses } from "../../hooks/useDismiss";

/**
 * The PLS Escrow Studio while its code loads (its first open; a fetch on the web), as a Suspense fallback: nothing of it
 * is open yet, and Back closes it there as it does once it shows. Without it that Back left the chat or the Apps page.
 */
export function StudioLoading({ onClose }: { onClose: () => void }) {
  useBackCloses(onClose);
  return null;
}
