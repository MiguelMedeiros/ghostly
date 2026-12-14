import { useEffect, useRef, useState, type ComponentProps } from "react";
import { useT } from "../../contexts/I18nContext";
import { Button } from "../../components/wallet/ui";

/**
 * A Studio Copy whose own label says Copied, or Not copied, for a moment once the copy is done or refused. The
 * Studio's status line and its error, which a screen reader hears, sit above the tabs: a Copy at the end of a long
 * panel has them scrolled out of sight, and a click there showed nothing. `onCopy` resolves to whether the text is on
 * the clipboard.
 */
export function CopyButton({ onCopy, children, ...props }: Omit<ComponentProps<typeof Button>, "onClick"> & { onCopy: () => Promise<boolean> }) {
  const t = useT();
  const [shown, setShown] = useState<"idle" | "copied" | "failed">("idle");
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(() => () => clearTimeout(timer.current), []);
  const copy = () => {
    clearTimeout(timer.current);
    setShown("idle");
    void onCopy().then((copied) => {
      setShown(copied ? "copied" : "failed");
      timer.current = setTimeout(() => setShown("idle"), copied ? 1500 : 4000);
    });
  };
  return (
    <Button {...props} onClick={copy}>
      {shown === "copied" ? t("common.copied") : shown === "failed" ? t("common.notCopied") : children}
    </Button>
  );
}
