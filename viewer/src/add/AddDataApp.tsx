// The Add Data page (add.html): sign in, then the wizard, under the same site bar as the portal and the map. Sign-in is
// whatever OIDC provider the stack names.
import { EmptyState, Loader, Notice, SitePage } from "@earthal-labs/regolith-ui";
import { LogIn, ShieldAlert } from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import { useBackends } from "../backends";
import type { ViewerConfig } from "../config";
import { AddDataWizard, type CatalogDataset } from "./AddDataWizard";
import { httpApi, type Api } from "./api";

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
  const backends = useBackends(config);
  const auth = injected ? undefined : backends.auth;
  const portal = injected ? undefined : backends.portal;
  const getToken = auth?.getToken;
  const api = useMemo(
    () => injected ?? httpApi(new URL(config.api ?? "api", document.baseURI).href, getToken ?? (async () => null)),
    [injected, config.api, getToken],
  );
  const [admin, setAdmin] = useState<boolean | null>(injected ? true : null);
  const [member, setMember] = useState(true);
  const [datasets, setDatasets] = useState<CatalogDataset[]>([]);
  const signedIn = injected ? true : auth?.status === "signed-in";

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

  const datasetHref = (id: string) => `./portal.html#item=${encodeURIComponent(id)}`;
  // Upload new version, from a dataset's More menu.
  const update = useMemo(() => new URLSearchParams(location.search).get("update")?.trim() || undefined, []);

  let body;
  if (!auth && !injected) {
    body = (
      <EmptyState icon={<ShieldAlert size={32} aria-hidden="true" />} heading="Adding data from the browser is off">
        <p>
          This stack has no sign-in (its SignIn parameter is None). Publish with Portolan CLI, or update the stack to use Cognito or your own OpenID Connect
          provider.
        </p>
      </EmptyState>
    );
  } else if (auth && auth.status === "loading") {
    body = <Loader label="Checking your sign-in" />;
  } else if (!signedIn) {
    body = (
      <EmptyState
        icon={<LogIn size={32} aria-hidden="true" />}
        heading="Sign in to add data"
        action={
          <button type="button" className="rgl-button rgl-button--primary" onClick={() => void auth?.signIn?.()}>
            Sign in
          </button>
        }
      >
        {auth?.error ? (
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
    body = <AddDataWizard api={api} datasets={datasets} datasetHref={datasetHref} update={update} />;
  }

  return (
    <SitePage
      catalogUrl={config.catalogUrl}
      title={config.title}
      fetch={backends.catalogFetch}
      auth={auth}
      portal={portal}
      portalHref="./portal.html"
      home
      mapHref="./"
      current="datasets"
      inside
    >
      <div className="regolith-addmain">
        <h1 className="regolith-addmain__h1">{update ? "Upload new version" : "Add data"}</h1>
        {body}
      </div>
    </SitePage>
  );
}
