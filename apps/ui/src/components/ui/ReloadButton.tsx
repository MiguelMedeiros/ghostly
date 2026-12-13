import { useState } from "react";
import { useT } from "../../contexts/I18nContext";
import { reloadIfServed } from "../../lib/reloadIfServed";

/**
 * Reload, offered where a part of the app failed to load again (`reloadIfServed`: only into a page the server
 * answers for; with no connection yet it stays, and a line under it says so). `to`: the address the app comes back on.
 * `inline`: the line is a `<span>`, for a button inside a line of text (a Settings row's hint), where a `<p>` can't go.
 */
export function ReloadButton({ className, noteClassName, testId, to, inline }: { className: string; noteClassName?: string; testId?: string; to?: string; inline?: boolean }) {
  const t = useT();
  const [busy, setBusy] = useState(false);
  const [unreachable, setUnreachable] = useState(false);
  const reload = async () => {
    if (busy) return;
    setBusy(true);
    // Cleared first, so a press that fails again says so again.
    setUnreachable(false);
    setUnreachable(!(await reloadIfServed(to)));
    setBusy(false);
  };
  const Note = inline ? "span" : "p";
  // `aria-disabled`, not `disabled`: a disabled button gives up the keyboard focus while the server is asked.
  return <>
    <button type="button" data-testid={testId} aria-disabled={busy || undefined} onClick={() => void reload()} className={className}>{t("boot.reload")}</button>
    {unreachable && <Note role="status" data-testid={testId && `${testId}-unreachable`} className={noteClassName}>{t("boot.reloadUnreachable")}</Note>}
  </>;
}
