import { useEffect, useRef, type RefObject } from "react";

/**
 * The last place outside `box` that had the focus while `box` is in the page: where a person Tabbed into a call's small
 * window from (the message field of the chat open beside it). The window gives the focus back there when it goes with
 * the focus in it and what opened it is out of sight.
 */
export function useFocusCameFrom(box: RefObject<HTMLElement | null>): RefObject<HTMLElement | null> {
  const cameFrom = useRef<HTMLElement | null>(null);
  useEffect(() => {
    const onIn = (event: FocusEvent) => {
      if (event.target instanceof HTMLElement && !box.current?.contains(event.target)) cameFrom.current = event.target;
    };
    document.addEventListener("focusin", onIn);
    return () => document.removeEventListener("focusin", onIn);
  }, [box]);
  return cameFrom;
}
