import Link from "next/link";
import { Shell } from "@/components/site/Shell";
import { APP_URL, NO_INTERNET, PERMISSIONS, VIEWS, apps, clientLabel } from "@/content/apps";
import { descriptionParagraphs } from "@/lib/appDescription";
import { ICON_DRAWN } from "@/lib/appIcon";
import { appLinks } from "@/lib/appLinks";
import { linkText } from "@/lib/linkText";
import type { StoreApp } from "@/lib/storeRead";
import { AppIcon } from "./AppIcon";
import "@/app/apps.css";

const ExternalLink = ({ href }: { href: string }) => (
  <a className="link-arrow ap-url" href={href} rel="noopener noreferrer nofollow">
    {linkText(href)} ↗
  </a>
);

/** /apps/<slug>: one app of the store, as the build verified it, and how to install it in Ghostly. */
export function AppPage({ app, store }: { app: StoreApp; store: string }) {
  const t = apps.app;
  // Every permission it asks for, in the order the reader keeps them (lib/storeRead.ts: the internet last).
  const permissions = [PERMISSIONS.storage, ...app.permissions.map((p) => PERMISSIONS[p])];
  const meta = [
    app.developer && { label: t.by, value: app.developer },
    { label: t.version, value: app.version },
    app.category && { label: t.category, value: app.category },
  ].filter((m): m is { label: string; value: string } => Boolean(m));
  const { source, website } = appLinks(app);
  const description = descriptionParagraphs(app.description ?? "");

  return (
    <Shell>
      <section className="ap-hero ap-hero--app">
        <div className="wrap">
          <Link className="link-arrow ap-back" href="/apps">
            ← {t.back}
          </Link>
          <div className="ap-head">
            <AppIcon app={app} size={ICON_DRAWN.page} />
            <div className="ap-head-copy">
              <h1 className="h-section ap-app-title" dir="auto">
                {app.title}
              </h1>
              <p className="lead" dir="auto">
                {app.tagline}
              </p>
              <dl className="ap-meta">
                {meta.map((m) => (
                  <div key={m.label}>
                    <dt>{m.label}</dt>
                    <dd dir="auto">{m.value}</dd>
                  </div>
                ))}
              </dl>
            </div>
          </div>
        </div>
      </section>

      <div className="wrap ap-body">
        <div className="ap-main">
          <section className="ap-block" aria-labelledby="ap-can">
            <h2 id="ap-can" className="h-card">
              {t.can}
            </h2>
            <ul className="ap-perms">
              {permissions.map((p) => (
                <li key={p.label}>
                  <span>{p.label}</span>
                  {p.info && <span className="note">{p.info}</span>}
                </li>
              ))}
            </ul>
            {!app.permissions.includes("internet") && <p className="note">{NO_INTERNET}</p>}
          </section>

          <section className="ap-block" aria-labelledby="ap-runs">
            <h2 id="ap-runs" className="h-card">
              {t.runs}
            </h2>
            <p className="muted">{VIEWS[app.view]}</p>
            <p className="note">
              {t.madeFor}: {app.clients.map(clientLabel).join(", ")}. {apps.where}
            </p>
          </section>

          <section className="ap-block" aria-labelledby="ap-install">
            <h2 id="ap-install" className="h-card">
              {t.install.title}
            </h2>
            <ol className="ap-steps">
              {t.install.steps(app.title, app.fingerprint, app.release, app.view).map((step) => (
                <li key={step}>{step}</li>
              ))}
            </ol>
            <p className="ap-actions">
              <a className="btn btn--primary" href={APP_URL}>
                {t.install.open}
              </a>
            </p>
            {/* Only a link Apps, Add reads as pasted (lib/storeRead.ts `link`); with none, the button above is the way in. */}
            {app.link && (
              <>
                <p className="note">{t.install.link}</p>
                <pre className="ap-code" tabIndex={0}>
                  <code>{app.link}</code>
                </pre>
              </>
            )}
          </section>

          {/* The publisher's own words, after Ghostly's (what it can do, the key to check), under a heading that says whose
              they are: first, a line like "✓ Verified by Ghostly, no internet" read as the site's, and 2000 characters of
              lines pushed the permissions far down. As the install screen draws it (apps/ui AppDescription). */}
          {description.length > 0 && (
            <section className="ap-block ap-description" aria-labelledby="ap-from">
              <h2 id="ap-from" className="h-card">
                {t.fromPublisher}
              </h2>
              {description.map((paragraph, i) => (
                <p key={i} dir="auto">
                  {paragraph}
                </p>
              ))}
            </section>
          )}
        </div>

        <aside className="ap-side">
          <section className="ap-block" aria-labelledby="ap-publisher">
            <h2 id="ap-publisher" className="h-card">
              {t.publisher.title}
            </h2>
            <p className="note">{t.publisher.lead}</p>
            <dl className="ap-facts">
              <div>
                <dt>{t.publisher.key}</dt>
                <dd>
                  <span className="ap-fingerprint mono">{app.fingerprint}</span>
                  <code className="ap-key">{app.publisher}</code>
                </dd>
              </div>
              <div>
                <dt>{t.publisher.digest}</dt>
                <dd>
                  <code className="ap-key">{app.digest}</code>
                </dd>
              </div>
            </dl>
          </section>

          <section className="ap-block" aria-labelledby="ap-details">
            <h2 id="ap-details" className="h-card">
              {t.details}
            </h2>
            <dl className="ap-facts">
              <div>
                <dt>{t.license}</dt>
                <dd>{app.license}</dd>
              </div>
              {source && (
                <div>
                  <dt>{t.source}</dt>
                  <dd>
                    <ExternalLink href={source} />
                  </dd>
                </div>
              )}
              {website && (
                <div>
                  <dt>{t.website}</dt>
                  <dd>
                    <ExternalLink href={website} />
                  </dd>
                </div>
              )}
              {app.support && (
                <div>
                  <dt>{t.support}</dt>
                  <dd>
                    <ExternalLink href={app.support} />
                  </dd>
                </div>
              )}
              {app.releaseNotes && (
                <div>
                  <dt>{t.notes}</dt>
                  <dd dir="auto">{app.releaseNotes}</dd>
                </div>
              )}
            </dl>
            <p className="note">{t.listed(store)}</p>
          </section>
        </aside>
      </div>
    </Shell>
  );
}
