import { useEffect, useState } from "react";
import { ADD_DEVICE_OPEN_EVENT } from "../../lib/devices";
import { AddDeviceDialog } from "./AddDeviceDialog";

/**
 * Where Add a device opens (WISP 06 § Adding a device): outside the pages, as Join is (`JoinHost`). It is pressed on
 * Profile (`openAddDevice`), but a move to another page while it runs (a notification's chat, a call answered, a link)
 * is not the person closing it: with the dialog on Profile, the page going took the dialog with it and cancelled the
 * pairing, even from They match on, where × and Escape are refused. Here only its own close ends it.
 */
export function AddDeviceHost() {
  const [open, setOpen] = useState(false);
  useEffect(() => {
    const show = () => setOpen(true);
    window.addEventListener(ADD_DEVICE_OPEN_EVENT, show);
    return () => window.removeEventListener(ADD_DEVICE_OPEN_EVENT, show);
  }, []);
  return open ? <AddDeviceDialog onClose={() => setOpen(false)} /> : null;
}
