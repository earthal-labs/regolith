// The Add Data page (add.html): sign in, then the wizard, under the same site bar as the portal and the map. Sign-in is
// whatever OIDC provider the stack names.
import { Button, EmptyState, Loader, Notice, SitePage } from "@earthal-labs/regolith-ui";
import { LogIn, ShieldAlert } from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import { useBackends, type Backends } from "../backends";
import type { ViewerConfig } from "../config";
import { useText, ViewerText } from "../i18n/text";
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
      <ViewerText>
        <AddDataBody config={config} api={injected} auth={auth} />
      </ViewerText>
    </SitePage>
  );
}

/** The page's own part, under the site bar: its heading, then sign-in, a refusal or the wizard. */
function AddDataBody({ config, api: injected, auth }: { config: ViewerConfig; api?: Api; auth: Backends["auth"] }) {
  const t = useText();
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
      <EmptyState icon={<ShieldAlert size={32} aria-hidden="true" />} heading={t("add.off.heading")}>
        <p>{t("add.off.body")}</p>
      </EmptyState>
    );
  } else if (auth && auth.status === "loading") {
    body = <Loader label={t("common.checkingSignIn")} />;
  } else if (!signedIn) {
    body = (
      <EmptyState
        icon={<LogIn size={32} aria-hidden="true" />}
        heading={t("add.signIn.heading")}
        action={
          <Button variant="primary" onClick={() => void auth?.signIn?.()}>
            {t("common.signIn")}
          </Button>
        }
      >
        {auth?.error ? (
          <Notice kind="error" title={t("add.signIn.failed")}>
            {auth.error}
          </Notice>
        ) : (
          <p>{t("add.signIn.body")}</p>
        )}
      </EmptyState>
    );
  } else if (admin === null) {
    body = <Loader label={t("add.checkingAccess")} />;
  } else if (!admin) {
    body = (
      <EmptyState icon={<ShieldAlert size={32} aria-hidden="true" />} heading={t(member ? "add.noRole.heading" : "add.notMember.heading")}>
        <p>{t(member ? "add.noRole.body" : "add.notMember.body")}</p>
      </EmptyState>
    );
  } else {
    body = <AddDataWizard api={api} datasets={datasets} datasetHref={datasetHref} update={update} />;
  }

  return (
    <div className="regolith-addmain">
      <h1 className="regolith-addmain__h1">{t(update ? "add.newVersion" : "add.title")}</h1>
      {body}
    </div>
  );
}
