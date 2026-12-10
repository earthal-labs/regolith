import "./setup";
import { CatalogPortalApp } from "@earthal-labs/regolith-ui";
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { useBackends } from "./backends";
import { Boot } from "./Boot";
import type { ViewerConfig } from "./config";

/** The Datasets tab: datasets and web maps, each with an item page. A map opens in the Map tab. */
function PortalPage({ config }: { config: ViewerConfig }) {
  const { auth, portal, webMaps, catalogFetch } = useBackends(config);
  return (
    <CatalogPortalApp
      catalogUrl={config.catalogUrl}
      title={config.title}
      fetch={catalogFetch}
      auth={auth}
      portal={portal}
      webMaps={webMaps}
      addHref="./add.html"
      mapViewerHref={(id) => `./?webmap=${encodeURIComponent(id)}`}
      links={[{ label: "Map", href: "./" }]}
    />
  );
}

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <Boot render={(config) => <PortalPage config={config} />} />
  </StrictMode>,
);
