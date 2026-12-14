import type { Translate } from "../../contexts/I18nContext";
import { storeName } from "../../lib/apps/storeName";

/**
 * "Removed by <store>: <reason>" (a store's listing, an app's screens) in the page's direction, the store's name and its
 * reason each isolated in their own (an Arabic reason in an English app). The line's `dir="auto"` took a Hebrew store's
 * direction where the language starts with its name (Japanese), and a Hebrew name and reason, not isolated, drew the
 * reason first. `key`: the store's, on a line away from the store's own block (an app's screens): every store but the
 * official one is then named with its fingerprint (`storeName`), as another may take the official store's name.
 */
export const removedLine = (store: string, reason: string, t: Translate, key?: string) =>
  t("apps.install.removed", { store: key === undefined ? `\u2068${store}\u2069` : storeName(key, store), reason: `\u2068${reason}\u2069` });
