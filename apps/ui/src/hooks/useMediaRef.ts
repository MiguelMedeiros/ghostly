import { useCallback, type RefObject } from "react";

/**
 * A ref for a call's <video> or <audio> that takes the stream back from the element as it leaves the page: the call
 * ends, the camera is turned off, someone leaves a group call or stops sharing their screen. Left holding the stream,
 * WebKitGTK kept its player for as long as the page lived, with its GStreamer threads and sockets: two threads and nine
 * sockets more after each video call on Linux, and one such player per tile and per voice in a group call.
 */
export function useMediaRef<T extends HTMLMediaElement>(ref: RefObject<T | null>): (element: T | null) => (() => void) | undefined {
  return useCallback((element: T | null) => {
    ref.current = element;
    if (!element) return undefined;
    return () => {
      element.srcObject = null;
      if (ref.current === element) ref.current = null;
    };
  }, [ref]);
}
