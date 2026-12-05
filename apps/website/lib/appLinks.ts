import type { StoreApp } from "./storeRead";

/**
 * An app page's outside links (components/apps/AppPage.tsx). Source is the repository the store's listing names, the
 * one its maintainers reviewed; the manifest's homepage is the publisher's own page, under Website, and only when it
 * goes elsewhere. Read as `homepage ?? repo`, a publisher's homepage took the place of the reviewed repository under
 * Source whenever the manifest named one.
 */
export function appLinks(app: Pick<StoreApp, "homepage" | "repo">): { source?: string; website?: string } {
  return { source: app.repo, website: app.homepage !== app.repo ? app.homepage : undefined };
}
