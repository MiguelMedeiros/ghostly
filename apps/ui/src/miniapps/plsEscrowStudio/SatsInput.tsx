import type { useAmountText } from "../../hooks/useAmountText";
import { input } from "../../components/wallet/ui";

/**
 * A field of whole sats (or blocks, or confirmations), written and read the app language's way (`useAmountText`):
 * "12.000" is twelve thousand in Portuguese, and refused with its hint in English, never read as 12. The hint, when
 * there is one, sits under it.
 */
export function SatsInput({ id, testId, field }: { id: string; testId: string; field: ReturnType<typeof useAmountText> }) {
  const hintId = `${id}-hint`;
  return (
    <>
      <input
        id={id}
        data-testid={testId}
        type="text"
        inputMode="numeric"
        dir="ltr"
        autoComplete="off"
        spellCheck={false}
        value={field.text}
        aria-invalid={field.hint ? true : undefined}
        aria-describedby={field.hint ? hintId : undefined}
        onChange={(e) => field.change(e.target.value)}
        className={input}
      />
      {field.hint && (
        <p id={hintId} data-testid={`${testId}-hint`} className="text-xs text-danger-ink [overflow-wrap:anywhere]">
          {field.hint}
        </p>
      )}
    </>
  );
}
