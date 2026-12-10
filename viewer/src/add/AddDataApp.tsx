// The Add Data page (add.html): sign in, then the wizard. Sign-in is whatever OIDC provider the stack names.
import { Avatar, EmptyState, Loader, Notice } from "@earthal-labs/regolith-ui";
import { LogIn, LogOut, ShieldAlert } from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import { catalogTitle, type ViewerConfig } from "../config";
import { AddDataWizard, type CatalogDataset } from "./AddDataWizard";
import { httpApi, type Api } from "./api";
import { useOidcAdapter, type OidcSettings } from "@earthal-labs/regolith-ui/oidc";

/** Reads the datasets already in the catalog: its child links and their titles. */
export async function catalogDatasets(catalogUrl: string): Promise<CatalogDataset[]> {
  try {
    const res = await fetch(catalogUrl, { cache: "no-store" });
    if (!res.ok) return [];
    const cat = (await res.json()) as { links?: { rel?: string; href?: string; title?: string }[] };
    return (cat.links ?? [])
      .filter((l) => l.rel === "child" && l.href)
      .map((l) => {
        const id = new URL(l.href!, catalogUrl).pathname.split("/").slice(-2, -1)[0] ?? "";
        return { id, title: l.title || id };
      })
      .filter((d) => d.id)
      .sort((a, b) => a.title.localeCompare(b.title));
  } catch {
    return [];
  }
}

export function AddDataApp({ config, api: injected }: { config: ViewerConfig; api?: Api }) {
  const settings = useMemo<OidcSettings | null>(() => (config.auth?.issuer && config.auth.clientId ? { ...config.auth } : null), [config.auth]);
  const auth = useOidcAdapter(injected ? null : settings);
  const api = useMemo(() => injected ?? httpApi(new URL(config.api ?? "api", document.baseURI).href, auth.getToken!), [injected, config.api, auth.getToken]);
  const [admin, setAdmin] = useState<boolean | null>(injected ? true : null);
  const [member, setMember] = useState(true);
  const [datasets, setDatasets] = useState<CatalogDataset[]>([]);
  const [rootTitle, setRootTitle] = useState<string>();
  const signedIn = injected ? true : auth.status === "signed-in";

  useEffect(() => {
    if (config.title) return;
    let live = true;
    void catalogTitle(config.catalogUrl).then((t) => live && setRootTitle(t));
    return () => {
      live = false;
    };
  }, [config.title, config.catalogUrl]);

  useEffect(() => {
    if (!signedIn) return;
    let live = true;
    if (!injected)
      api
        .session()
        .then((s) => {
          if (!live) return;
          setMember(s.member !== false);
          setAdmin(s.admin);
        })
        .catch(() => live && setAdmin(false));
    void catalogDatasets(config.catalogUrl).then((d) => live && setDatasets(d));
    return () => {
      live = false;
    };
  }, [signedIn, api, injected, config.catalogUrl]);

  const title = config.title ?? rootTitle ?? "Regolith";
  const portal = (id: string) => `./portal.html#item=${encodeURIComponent(id)}`;

  let body;
  if (!settings && !injected) {
    body = (
      <EmptyState icon={<ShieldAlert size={32} aria-hidden="true" />} heading="Adding data from the browser is off">
        <p>
          This stack has no sign-in (its SignIn parameter is None). Publish with Portolan CLI, or update the stack to use Cognito or your own OpenID Connect
          provider.
        </p>
      </EmptyState>
    );
  } else if (!injected && auth.status === "loading") {
    body = <Loader label="Checking your sign-in" />;
  } else if (!signedIn) {
    body = (
      <EmptyState
        icon={<LogIn size={32} aria-hidden="true" />}
        heading="Sign in to add data"
        action={
          <button type="button" className="rgl-button rgl-button--primary" onClick={auth.signIn}>
            Sign in
          </button>
        }
      >
        {auth.error ? (
          <Notice kind="error" title="Sign-in didn't finish">
            {auth.error}
          </Notice>
        ) : (
          <p>Only members whose role allows adding content can add data.</p>
        )}
      </EmptyState>
    );
  } else if (admin === null) {
    body = <Loader label="Checking your access" />;
  } else if (!admin) {
    body = (
      <EmptyState icon={<ShieldAlert size={32} aria-hidden="true" />} heading={member ? "Your role can't add data" : "You're not a member yet"}>
        <p>
          {member
            ? "Ask an administrator for a role that can add content, such as Publisher."
            : "You're signed in, but this organization hasn't invited you. Ask an administrator to invite your email address."}
        </p>
      </EmptyState>
    );
  } else {
    body = <AddDataWizard api={api} datasets={datasets} datasetHref={portal} />;
  }

  return (
    <div className="regolith-addpage">
      <header className="regolith-addbar">
        <div className="regolith-addbar__inner">
          <a className="regolith-addbar__title" href="./portal.html">
            {title}
          </a>
          <nav className="regolith-addbar__links" aria-label="Pages">
            <a href="./portal.html">Datasets</a>
            <a href="./">Map</a>
            <a href="./add.html" aria-current="page">
              Add data
            </a>
          </nav>
          {auth.user ? (
            <div className="regolith-addbar__user">
              <Avatar name={auth.user.name ?? auth.user.email ?? "You"} src={auth.user.imageUrl} size="sm" decorative />
              <span className="regolith-addbar__name">{auth.user.name ?? auth.user.email}</span>
              <button type="button" className="rgl-button rgl-button--quiet" onClick={auth.signOut} aria-label="Sign out">
                <LogOut size={16} aria-hidden="true" />
              </button>
            </div>
          ) : null}
        </div>
      </header>
      <main className="regolith-addmain">
        <h1 className="regolith-addmain__h1">Add data</h1>
        {body}
      </main>
    </div>
  );
}
