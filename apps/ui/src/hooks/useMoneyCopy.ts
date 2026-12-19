import { createElement, useEffect, useRef, useState } from "react";
import { CopiedStatus } from "../components/ui/CopiedStatus";
import { copySecret, copyText } from "../lib/shareLink";

/**
 * Copy on money in a message (an invoice, an address, a token). What is copied is pasted into another wallet, so
 * "Copied" is said only once it is: a refused copy leaves the clipboard as it was, maybe holding another address.
 * `failed` shows `MoneyCopyRefused` (components/MoneyCopy.tsx) on the card. `secret`: the value is the money itself (a
 * Cashu token, which whoever reads it can spend), copied as `copySecret`.
 * `status` says Copied to a screen reader, which does not say a focused button's new label: the caller keeps it
 * mounted beside the Copy from before the first click. It empties at every click, so a second Copied is said again.
 * A refusal is said by `MoneyCopyRefused`'s alert.
 */
export function useMoneyCopy(value: string, secret = false) {
  const [state, setState] = useState<"idle" | "copied" | "failed">("idle");
  const [said, setSaid] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(() => () => clearTimeout(timer.current), []);
  return {
    copied: state === "copied",
    failed: state === "failed",
    status: createElement(CopiedStatus, { copied: said }),
    copy: async () => {
      clearTimeout(timer.current);
      setSaid(false);
      try {
        await (secret ? copySecret : copyText)(value);
      } catch {
        setState("failed");
        return;
      }
      setState("copied"); setSaid(true);
      timer.current = setTimeout(() => { setState("idle"); setSaid(false); }, 1500);
    },
  };
}
