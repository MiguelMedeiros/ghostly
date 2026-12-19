/** Whether this device's keyboard names its modifier keys as a Mac's does (⌥ ⇧ ⌘), for the shortcut labels shown. */
export const isMacKeyboard = () => typeof navigator !== "undefined" && /Mac|iPhone|iPad/.test(navigator.platform || navigator.userAgent);

/** Alt as the keyboard prints it, ahead of the key pressed with it: "⌥" on a Mac (⌥⇧P), "Alt+" elsewhere (Alt+Shift+P). */
export const altKeyPrefix = () => (isMacKeyboard() ? "⌥" : "Alt+");
