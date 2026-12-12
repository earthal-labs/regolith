import { ButtonLink, CopyField, EmptyState, Loader, Notice, SitePage } from "@earthal-labs/regolith-ui";
import { DatabaseZap, Plus } from "lucide-react";
import { useEffect, useState, type ReactNode } from "react";
import { useBackends } from "./backends";
import { checkCatalog, loadConfig, pushCommand, type CatalogState, type ViewerConfig } from "./config";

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
  const command = pushCommand(config);
  const cli = (
    <>
      <ol className="regolith-start__steps">
        <li>
          Make a catalog on your computer:
          <pre>
            <code>portolan init --title "My catalog" --license CC-BY-4.0</code>
          </pre>
        </li>
        <li>
          Add files to it:
          <pre>
            <code>portolan add roads/roads.parquet</code>
          </pre>
        </li>
        <li>Publish it to this stack, with AWS credentials for the account the stack runs in:</li>
      </ol>
      {command ? (
        <CopyField label="Publish command" value={command} />
      ) : (
        <p>
          Run <code>portolan push s3://&lt;catalog bucket&gt;/catalog</code>. The bucket name is in the stack's outputs.
        </p>
      )}
      <p className="rgl-muted">Reload this page when the push finishes. The catalog can take up to a minute to appear.</p>
    </>
  );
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
      <div className="regolith-start">
        {state === "empty" ? (
          <>
            <h1 className="rgl-visually-hidden">{config.title ?? "Regolith"}</h1>
            <EmptyState
              icon={<DatabaseZap size={32} aria-hidden="true" />}
              heading="Nothing here yet"
              headingLevel={2}
              action={
                auth ? (
                  <ButtonLink variant="primary" href="./add.html" icon={<Plus size={16} aria-hidden="true" />}>
                    Add data
                  </ButtonLink>
                ) : undefined
              }
            >
              <p>
                This site is running, and its catalog is empty.{" "}
                {auth ? "Sign in and add the first dataset: a file, a folder of files or a link." : "Publish the first dataset with Portolan CLI."}
              </p>
            </EmptyState>
            {auth ? (
              <details className="regolith-start__cli">
                <summary>Or publish from your computer with Portolan CLI</summary>
                {cli}
              </details>
            ) : (
              <section className="regolith-start__cli" aria-label="Publish with Portolan CLI">
                {cli}
              </section>
            )}
          </>
        ) : (
          <>
            <h1 className="rgl-visually-hidden">{config.title ?? "Regolith"}</h1>
            <Notice kind="error" title="The catalog couldn't be reached">
              <p>
                The site couldn't load <code>{config.catalogUrl}</code>. Check your connection and reload. If it keeps happening, check the stack's CloudFront
                distribution in the AWS console.
              </p>
            </Notice>
          </>
        )}
        {config.version ? <p className="regolith-start__version">Regolith {config.version}</p> : null}
      </div>
    </SitePage>
  );
}
