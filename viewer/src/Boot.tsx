import { CopyField, Loader, Notice } from "@earthal-labs/regolith-ui";
import { useEffect, useState, type ReactNode } from "react";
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

/** Regolith-only screen: what a fresh stack shows until the first `portolan push`. */
export function GettingStarted({ config, state }: { config: ViewerConfig; state: CatalogState }) {
  const command = pushCommand(config);
  return (
    <main className="regolith-start">
      <h1>{config.title ?? "Regolith"}</h1>
      {state === "empty" ? (
        <>
          <p>Your stack is running. It doesn't have a catalog yet.</p>
          <h2>Add data with Portolan CLI</h2>
          <ol>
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
          <p>Reload this page when the push finishes. New files can take up to five minutes to appear.</p>
        </>
      ) : (
        <Notice kind="error" title="The catalog couldn't be reached">
          <p>
            The viewer couldn't load <code>{config.catalogUrl}</code>. Check your connection and reload. If it keeps happening, check the stack's CloudFront
            distribution in the AWS console.
          </p>
        </Notice>
      )}
      {config.version ? <p className="regolith-start__version">Regolith {config.version}</p> : null}
    </main>
  );
}
