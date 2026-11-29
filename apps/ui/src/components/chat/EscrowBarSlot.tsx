import { Suspense, lazy, type RefObject } from "react";
import { useEngineValue } from "../../lib/engineState";

const LazyActiveEscrowBar = lazy(() =>
  import("../ActiveEscrowBar").then((m) => ({ default: m.ActiveEscrowBar })),
);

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
