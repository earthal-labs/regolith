import "./setup";
import { CatalogExplorerApp } from "@earthal-labs/regolith-ui";
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { useBackends } from "./backends";
import { Boot } from "./Boot";
import type { ViewerConfig } from "./config";

/** The Map tab: the map viewer. It opens ?webmap=<id> (a saved or catalog map) or a new map, and saves to the stack. */
function MapPage({ config }: { config: ViewerConfig }) {
  const { auth, portal, webMaps, catalogFetch } = useBackends(config);
  return (
    <CatalogExplorerApp
      catalogUrl={config.catalogUrl}
      title={config.title}
      fetch={catalogFetch}
      auth={auth}
      portal={portal}
      webMaps={webMaps}
      links={[
        { label: "Datasets", href: "./portal.html" },
        { label: "Map", href: "./", current: true },
      ]}
    />
  );
}

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <Boot render={(config) => <MapPage config={config} />} />
  </StrictMode>,
);
