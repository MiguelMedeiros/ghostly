import { useT } from "../../contexts/I18nContext";

/**
 * Says Copied once, beside a Copy: the button keeps its label as its name, and going back to it is not said again.
 * Always there, so the first Copied is heard. `failed`: says Not copied too, for a Copy whose refusal shows only on
 * its own label (one shown in an alert is said by that alert). Placed before the Copy, not as a list's last child: a
 * `space-y` keeps its spacing.
 */
export function CopiedStatus({ copied, failed = false }: { copied: boolean; failed?: boolean }) {
  const t = useT();
  return <span role="status" className="sr-only">{copied ? t("common.copied") : failed ? t("common.notCopied") : ""}</span>;
}
