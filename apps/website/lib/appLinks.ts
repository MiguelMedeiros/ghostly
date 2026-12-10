import type { StoreApp } from "./storeRead";

/**
 * An app page's outside links (components/apps/AppPage.tsx). Source is the repository the store's listing names, the
 * one its maintainers reviewed; the manifest's homepage is the publisher's own page, under Website, and only when it
 * goes elsewhere. Read as `homepage ?? repo`, a publisher's homepage took the place of the reviewed repository under
 * Source whenever the manifest named one. The two are compared as the browser parses them, so the repository written
 * another way (`https://GitHub.com/maker/app/`, `:443`) doesn't show again under Website.
 */
export function appLinks(app: Pick<StoreApp, "homepage" | "repo">): { source?: string; website?: string } {
  const same = app.homepage !== undefined && app.repo !== undefined && samePage(app.homepage, app.repo);
  return { source: app.repo, website: same ? undefined : app.homepage };
}

/** One page: equal once parsed, a trailing slash on the path ignored. Text that isn't a URL is only itself. */
function samePage(a: string, b: string): boolean {
  return a === b || (page(a) !== undefined && page(a) === page(b));
}

function page(value: string): string | undefined {
  let url: URL;
  try { url = new URL(value); } catch { return undefined; }
  if (url.pathname.length > 1 && url.pathname.endsWith("/")) url.pathname = url.pathname.slice(0, -1);
  return url.href;
}
