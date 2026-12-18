import { ButtonLink, CopyField, EmptyState, Loader, Notice, SitePage } from "@earthal-labs/regolith-ui";
import { DatabaseZap, Plus } from "lucide-react";
import { useEffect, useState, type ReactNode } from "react";
import { useBackends } from "./backends";
import { checkCatalog, loadConfig, pushCommand, type CatalogState, type ViewerConfig } from "./config";
import { useText, ViewerText, withParts } from "./i18n/text";

type State = { phase: "loading" } | { phase: "done"; config: ViewerConfig; catalog: CatalogState };

/** Loads the stack's config, checks the catalog exists, then hands over to `render`. */
export function Boot({ render }: { render: (config: ViewerConfig) => ReactNode }) {
  const [state, setState] = useState<State>({ phase: "loading" });
  useEffect(() => {
    let live = true;
    void (async () => {
      const config = await loadConfig(document.baseURI);
      const catalog = await checkCatalog(config.catalogUrl);
      if (live) setState({ phase: "done", config, catalog });
    })();
    return () => {
      live = false;
    };
  }, []);

  // i18n: shown before the site's settings, and so its language, are known.
  if (state.phase === "loading") return <Loader label="Loading the catalog" />;
  if (state.catalog === "ready") return <>{render(state.config)}</>;
  return <GettingStarted config={state.config} state={state.catalog} />;
}

/**
 * Regolith-only screen: what a fresh stack shows until its first dataset is published. It sits under the same site bar
 * as every other page (sign-in, the organization's banner), offers Add data in the browser, and keeps the command-line
 * way one click away.
 */
export function GettingStarted({ config, state }: { config: ViewerConfig; state: CatalogState }) {
  const { auth, portal, catalogFetch } = useBackends(config);
  return (
    <SitePage
      catalogUrl={config.catalogUrl}
      title={config.title ?? "Regolith"}
      fetch={catalogFetch}
      auth={auth}
      portal={portal}
      portalHref="./portal.html"
      home
      mapHref="./"
      current="datasets"
    >
      <ViewerText>
        <StartBody config={config} state={state} signIn={!!auth} />
      </ViewerText>
    </SitePage>
  );
}

function StartBody({ config, state, signIn }: { config: ViewerConfig; state: CatalogState; signIn: boolean }) {
  const t = useText();
  const command = pushCommand(config);
  const cli = (
    <>
      <ol className="regolith-start__steps">
        <li>
          {t("start.cli.make")}
          <pre>
            <code>portolan init --title "My catalog" --license CC-BY-4.0</code>
          </pre>
        </li>
        <li>
          {t("start.cli.add")}
          <pre>
            <code>portolan add roads/roads.parquet</code>
          </pre>
        </li>
        <li>{t("start.cli.publish")}</li>
      </ol>
      {command ? (
        <CopyField label={t("start.cli.command")} value={command} />
      ) : (
        <p>{withParts(t("start.cli.run"), { command: <code>portolan push s3://&lt;catalog bucket&gt;/catalog</code> })}</p>
      )}
      <p className="rgl-muted">{t("start.cli.reload")}</p>
    </>
  );
  return (
    <div className="regolith-start">
      <h1 className="rgl-visually-hidden">{config.title ?? "Regolith"}</h1>
      {state === "empty" ? (
        <>
          <EmptyState
            icon={<DatabaseZap size={32} aria-hidden="true" />}
            heading={t("start.empty")}
            headingLevel={2}
            action={
              signIn ? (
                <ButtonLink variant="primary" href="./add.html" icon={<Plus size={16} aria-hidden="true" />}>
                  {t("add.title")}
                </ButtonLink>
              ) : undefined
            }
          >
            <p>{t(signIn ? "start.empty.signIn" : "start.empty.cli")}</p>
          </EmptyState>
          {signIn ? (
            <details className="regolith-start__cli">
              <summary>{t("start.cli.or")}</summary>
              {cli}
            </details>
          ) : (
            <section className="regolith-start__cli" aria-label={t("start.cli.label")}>
              {cli}
            </section>
          )}
        </>
      ) : (
        <Notice kind="error" title={t("start.unreachable")}>
          <p>{withParts(t("start.unreachable.body"), { url: <code>{config.catalogUrl}</code> })}</p>
        </Notice>
      )}
      {config.version ? <p className="regolith-start__version">Regolith {config.version}</p> : null}
    </div>
  );
}
