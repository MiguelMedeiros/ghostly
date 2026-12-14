import { Suspense, lazy, type RefObject } from "react";
import { useEngineValue } from "../../lib/engineState";
import { loadSettings } from "../../lib/settings";

// With the app language's card strings (a chunk per language), so the bar's first frame is in them, not in English.
const LazyActiveEscrowBar = lazy(async () => {
  const [m] = await Promise.all([
    import("../ActiveEscrowBar"),
    import("../escrowCard/i18n").then((i18n) => i18n.loadEscrowCardLocale(loadSettings().language)),
  ]);
  return { default: m.ActiveEscrowBar };
});

/**
 * Zero-overhead lazy mount gate for `ActiveEscrowBar`:
 * subscribes only to a primitive boolean for `linkId`, keeping `index.html`
 * first-load JS free of `@ghostly/core/plsEscrow`, QR, and escrow locale bundles.
 */
export function EscrowBarSlot({
  linkId,
  returnFocus,
}: {
  linkId?: string;
  returnFocus?: RefObject<HTMLElement | null>;
}) {
  const hasEscrow = useEngineValue((state) =>
    Boolean(linkId && state?.escrows?.some((item) => item.linkId === linkId)),
  );
  if (!linkId || !hasEscrow) return null;
  return (
    <Suspense fallback={null}>
      <LazyActiveEscrowBar linkId={linkId} returnFocus={returnFocus} />
    </Suspense>
  );
}
